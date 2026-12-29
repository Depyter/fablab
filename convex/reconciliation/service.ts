// Periodic reconciliation domain service: repairs derived caches from their
// authoritative ledgers while keeping every scan bounded, cursor-paginated,
// and audited.
//
// Invariants:
// - catalogMaterials.currentStockMilli = sum(stockMovements.deltaMilli)
// - occurrences.registeredCount = count of seat-holding registrations
// - bookings.totalPaidCents = sum(recorded payments) - sum(recorded refunds)
// - fileClaims point to live entities (filesGateway reconcileFileClaims)
//
// Cross-domain reads/writes route exclusively through provider domain service
// barrels; this module never reads or writes another domain's tables directly.
// Audit rows use `reconciliation.*` actions. Dry-run (`fix: false`) runs
// report drift without mutating domain rows or writing audits.
//
// Pagination/continuation: each invocation processes bounded pages per scan
// plus a per-invocation page budget. When more work remains, the report
// carries `nextCursor`/`hasMore`; fix-mode runs schedule a continuation of the
// same mutation with that cursor in its args (no cursor table is persisted).
import { ConvexError } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import {
  getBookingById,
  getPaymentById,
  listBookingDocsByOrgWithStats,
  listPaymentDocsPageByBookingWithStats,
  repairBookingTotalPaidCents,
  sumRecordedPayments,
} from "../bookings/service";
import {
  getMaterialById,
  getResourceById,
  listMaterialDocsPage,
  MAX_STOCK_MOVEMENT_SCAN,
  repairMaterialStockCache,
  sumStockMovementsForMaterialWithStats,
} from "../catalog/service";
import { getMessageInternal } from "../comms/service";
import { getDueModerationTasks } from "../content/service";
import {
  getEventTypeById,
  getOccurrenceById,
  listOccurrenceDocsByOrgWindow,
  listRegistrationDocsPageByOccurrenceStatus,
  repairOccurrenceRegisteredCount,
  SEAT_HOLDING,
} from "../events/service";
import {
  type FileClaimLivenessTarget,
  type ReconcileFileClaimsResult,
  reconcileFileClaims,
} from "../filesGateway/service";
import {
  getOrganizationById,
  getProfileById,
  listActiveOrganizations,
  MAX_ACTIVE_ORGANIZATIONS_LIST,
} from "../identity/service";
import { writeAudit } from "../lib/audit";
import { truncateUtf16SafeWithSuffix } from "../lib/text";
import { hasDueNotifications, hasDueReminders } from "../notify/service";
import { listDueDomainEventIdsService } from "../outbox/service";
import { hasDueWebhookDeliveries } from "../webhooks/service";

export const DEFAULT_RECONCILIATION_LIMIT = 500;
export const MAX_RECONCILIATION_LIMIT = 500;
/** Safety cap on paginated scans performed by one invocation. */
export const MAX_RECONCILIATION_PAGES_PER_RUN = 25;
/**
 * Internal per-page row caps for nested-scan stages. `limit` still bounds
 * each scan in [1, 500], but these caps keep one reconciliation page's nested
 * ledger work small enough to continue safely via cursor/scheduled chunks.
 */
export const MAX_RECONCILIATION_MATERIAL_PAGE_SIZE = 50;
export const MAX_RECONCILIATION_OCCURRENCE_PAGE_SIZE = 50;
export const MAX_RECONCILIATION_BOOKING_PAGE_SIZE = 50;
export const MAX_RECONCILIATION_CLAIMS_PAGE_SIZE = 50;
/**
 * Document-read budget shared by all nested scans in one mutation invocation.
 * Kept well below Convex's 16 MiB transaction read limit and 32,000 scanned
 * document limit; once exhausted the current stage/page returns a cursor and
 * fix runs schedule a continuation so a single transaction cannot read
 * unbounded ledger/registration pages.
 */
export const MAX_RECONCILIATION_DOC_READS_PER_RUN = 16_000;
/**
 * Conservative transaction read-byte budget. Convex limits a transaction to
 * 16 MiB of data read (including filtered/scanned documents); keep headroom
 * for unmeasured document/index overhead and audit/setup reads so the budget
 * always stops with a resumable continuation before the hard limit.
 */
const CONVEX_TRANSACTION_READ_LIMIT_BYTES = 16 * 1024 * 1024;
const CONVEX_MAX_DOCUMENT_BYTES = 1 * 1024 * 1024;
const DOCUMENT_READ_OVERHEAD_BYTES = 1024;
const RECONCILIATION_READ_HEADROOM_BYTES = 2 * 1024 * 1024;
export const MAX_RECONCILIATION_READ_BYTES_PER_RUN =
  CONVEX_TRANSACTION_READ_LIMIT_BYTES - RECONCILIATION_READ_HEADROOM_BYTES;
const MAX_RECONCILIATION_SINGLE_DOC_READ_BYTES =
  CONVEX_MAX_DOCUMENT_BYTES + DOCUMENT_READ_OVERHEAD_BYTES;
// Conservative unmeasured fallback for nested ledger rows (document fields +
// index metadata) when ctx.meta transaction metrics are unavailable.
const NESTED_SCAN_ROW_FALLBACK_BYTES = 2_048;
const PAYMENT_CURSOR_ENVELOPE_KIND = "reconciliation.payments.v1";

const MAX_MATERIAL_LEDGER_READS = MAX_STOCK_MOVEMENT_SCAN + 1;
// One extra read covers loading a queued material/occurrence doc by id.
const MAX_MATERIAL_ITEM_READS = MAX_MATERIAL_LEDGER_READS + 1;
const CLAIMS_READ_RESERVE_PER_ROW = 5;
// Domain-bounded registration doc ceiling (10k-char formResponses plus fields)
// used to size byte-safe reconciliation chunks; 64 KiB gives generous UTF-8
// headroom while keeping progress reasonably fast.
const MAX_REGISTRATION_DOC_READ_BYTES_ESTIMATE = 64 * 1024;
const MAX_RECONCILIATION_SEAT_CHUNK_ROWS = 200;
// Worst-case documents loaded per claim (claim row + fileRecord + target doc)
// plus one lookahead row are reserved before any claims chunk executes.
const CLAIMS_DOCS_PER_CLAIM = 3;

const MAX_DATE_MS = 8_640_000_000_000_000;
const MAX_ERRORS = 100;
const MAX_ERROR_MESSAGE_LENGTH = 300;
const MAX_TRUNCATED_SCANS = 50;

/** Stages scanned per organization in order. */
export type ReconciliationStage = "materials" | "occurrences" | "bookings";

/**
 * Serializable continuation state passed back via scheduled args or callers.
 * No database table stores cursors; every field is optional and additive.
 */
export interface ReconciliationCursor {
  phase?: "organizations" | "claims";
  /** Active-organization index cursor for the next org page. */
  organizationsCursor?: string;
  /** True once active-organization pagination is exhausted. */
  organizationsDone?: boolean;
  /** Organization ids queued from the current active-org page. */
  organizationQueue?: Array<Id<"organizations">>;
  /** Organization currently being scanned across chunks. */
  organizationId?: Id<"organizations">;
  /** Per-org stages still pending for `organizationId`. */
  stages?: ReconciliationStage[];
  /** Continuation cursor for the current org stage scan. */
  stageCursor?: string;
  /** Remaining booking ids from the current bookings page. */
  bookingQueue?: Array<Id<"bookings">>;
  /** Pending multi-page payments scan for one booking. */
  paymentBookingId?: Id<"bookings">;
  paymentCursor?: string;
  paymentSum?: number;
  /** Booking `totalPaidCents` observed when chunk 1 started scanning it. */
  paymentSnapshotTotalPaid?: number;
  /** Continuation cursor for paginated fileClaims reconciliation. */
  claimsCursor?: string;
}

/** Arguments for `runReconciliation`. */
export interface RunReconciliationArgs {
  /** Restrict scans and audits to one organization; omitted scans all active orgs. */
  organizationId?: Id<"organizations">;
  /** Deterministic reference timestamp recorded in audit details. */
  now?: number;
  /** Repair drift when true (default); false is a no-write dry run. */
  fix?: boolean;
  /**
   * Requested per-scan row cap in [1, MAX_RECONCILIATION_LIMIT] (default 500).
   * Nested-scan stages additionally apply the smaller internal page caps and
   * document-read budget above, returning a continuation cursor when reached.
   */
  limit?: number;
  /** Continuation cursor from a previous chunk's report `nextCursor`. */
  cursor?: ReconciliationCursor;
}

/** Bounded reconciliation report. */
export interface ReconciliationReport {
  organizationsChecked: number;
  materialsChecked: number;
  stockDrift: number;
  stockRepaired: number;
  stockUnresolved: number;
  occurrencesChecked: number;
  seatDrift: number;
  seatsRepaired: number;
  seatUnresolved: number;
  bookingsChecked: number;
  paidDrift: number;
  paidRepaired: number;
  paidUnresolved: number;
  claimsChecked: number;
  orphanClaimsReleased: number;
  /** Claims detected as orphaned/invalid/dead (pre-repair; dry-run friendly). */
  orphanClaimsDetected: number;
  claimsAdopted: number;
  claimsDeduped: number;
  claimsRecordsUpdated: number;
  /** Total claim drift detected (orphans, dead, invalid, duplicates, adopt/projection). */
  claimsDrift: number;
  claimsLivenessUnknown: number;
  truncated: boolean;
  truncatedScans: string[];
  errors: string[];
  auditsWritten: number;
  /** True when more pages remain and `nextCursor` should be continued. */
  hasMore: boolean;
  /** Continuation state for the next chunk (absent when complete). */
  nextCursor?: ReconciliationCursor;
}

interface ReconciliationOptions {
  fix: boolean;
  limit: number;
  now: number;
}

interface ReconciliationBudget {
  pagesRemaining: number;
  readsRemaining: number;
  bytesRemaining: number;
}

interface TransactionReadSnapshot {
  bytesUsed: number;
  docsUsed: number;
}

interface ClaimLivenessState {
  unknown: number;
  errors: string[];
  unknownByOrg: Map<string, number>;
}

function canAffordReads(budget: ReconciliationBudget, reads: number): boolean {
  return budget.readsRemaining >= reads;
}

function spendReads(budget: ReconciliationBudget, reads: number): void {
  if (reads <= 0) return;
  budget.readsRemaining = Math.max(0, budget.readsRemaining - reads);
}

function canAffordBytes(budget: ReconciliationBudget, bytes: number): boolean {
  return budget.bytesRemaining >= bytes;
}

function spendBytes(budget: ReconciliationBudget, bytes: number): void {
  if (bytes <= 0) return;
  budget.bytesRemaining = Math.max(0, budget.bytesRemaining - bytes);
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      index += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function estimateConvexValueBytes(value: unknown): number {
  if (value === undefined) return 0;
  if (value === null) return 1;
  if (typeof value === "boolean") return 1;
  if (typeof value === "number" || typeof value === "bigint") return 9;
  if (typeof value === "string") return 2 + utf8ByteLength(value);
  if (Array.isArray(value)) {
    let size = 2;
    for (const item of value) size += estimateConvexValueBytes(item);
    return size;
  }
  if (typeof value === "object") {
    let size = 2;
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) {
        size += utf8ByteLength(key) + 1 + estimateConvexValueBytes(entry);
      }
    }
    return size;
  }
  return 9;
}

function estimateDocumentReadBytes(value: unknown): number {
  return estimateConvexValueBytes(value) + DOCUMENT_READ_OVERHEAD_BYTES;
}

function estimateRowsReadBytes(rows: ReadonlyArray<unknown>): number {
  let total = 0;
  for (const row of rows) total += estimateDocumentReadBytes(row);
  return total;
}

/**
 * Maximum rows a single pagination query may request while reserving one
 * additional lookahead row and the worst-case 1 MiB document size + overhead
 * for each row. Returns 0 when no safe chunk fits in the remaining byte budget.
 */
function maxRowsAffordableForChunk(
  budget: ReconciliationBudget,
  maxRows: number,
): number {
  const affordableDocs = Math.floor(
    budget.bytesRemaining / MAX_RECONCILIATION_SINGLE_DOC_READ_BYTES,
  );
  const maxWithLookahead = affordableDocs - 1;
  if (maxWithLookahead < 1) return 0;
  return Math.min(maxRows, maxWithLookahead);
}

async function snapshotTransactionReads(
  ctx: MutationCtx,
): Promise<TransactionReadSnapshot | null> {
  try {
    const metrics = await ctx.meta.getTransactionMetrics();
    return {
      bytesUsed: metrics.bytesRead.used,
      docsUsed: metrics.documentsRead.used,
    };
  } catch {
    return null;
  }
}

interface BudgetedReadFallback {
  reads: number;
  bytes: number;
  /** Extra-conservative byte fallback when transaction metrics unavailable. */
  bytesWhenUnmeasured: number;
}

async function settleBudgetedRead(
  ctx: MutationCtx,
  before: TransactionReadSnapshot | null,
  budget: ReconciliationBudget,
  fallback: BudgetedReadFallback,
): Promise<void> {
  const after = await snapshotTransactionReads(ctx);
  if (before !== null && after !== null) {
    const measuredDocs = Math.max(0, after.docsUsed - before.docsUsed);
    const measuredBytes = Math.max(0, after.bytesUsed - before.bytesUsed);
    spendReads(budget, Math.max(fallback.reads, measuredDocs));
    spendBytes(budget, Math.max(fallback.bytes, measuredBytes));
    return;
  }
  spendReads(budget, fallback.reads);
  spendBytes(budget, fallback.bytesWhenUnmeasured);
}

async function chargeMeasuredByteDelta(
  ctx: MutationCtx,
  before: TransactionReadSnapshot | null,
  budget: ReconciliationBudget,
  fallbackRows: number,
  fallbackBytes?: number,
): Promise<void> {
  const after = await snapshotTransactionReads(ctx);
  if (before !== null && after !== null) {
    spendBytes(
      budget,
      Math.max(
        fallbackBytes ?? 0,
        Math.max(0, after.bytesUsed - before.bytesUsed),
      ),
    );
    return;
  }
  spendBytes(
    budget,
    fallbackBytes ?? fallbackRows * NESTED_SCAN_ROW_FALLBACK_BYTES,
  );
}

interface BudgetedPageChunk<Row> {
  rows: Array<Row>;
  truncated: boolean;
  nextCursor?: string;
  rawScanned?: number;
  rawBytes?: number;
}

interface BoundedPageCollection<Row> {
  rows: Array<Row>;
  cursor?: string;
  truncated: boolean;
  budgetExhausted: boolean;
}

async function fetchChunkWithinBudget<Row>(
  ctx: MutationCtx,
  budget: ReconciliationBudget,
  chunkLimit: number,
  fetchChunk: (limit: number) => Promise<BudgetedPageChunk<Row>>,
): Promise<BudgetedPageChunk<Row> | null> {
  if (
    chunkLimit < 1 ||
    !canAffordReads(budget, chunkLimit + 1) ||
    !canAffordBytes(
      budget,
      (chunkLimit + 1) * MAX_RECONCILIATION_SINGLE_DOC_READ_BYTES,
    )
  ) {
    return null;
  }
  const before = await snapshotTransactionReads(ctx);
  try {
    const chunk = await fetchChunk(chunkLimit);
    const fallbackReads =
      chunk.rawScanned ?? chunk.rows.length + (chunk.truncated ? 1 : 0);
    const fallbackBytes = chunk.rawBytes ?? estimateRowsReadBytes(chunk.rows);
    const bytesWhenUnmeasured =
      chunk.rawBytes ??
      fallbackBytes +
        (chunk.truncated ? MAX_RECONCILIATION_SINGLE_DOC_READ_BYTES : 0);
    await settleBudgetedRead(ctx, before, budget, {
      reads: fallbackReads,
      bytes: fallbackBytes,
      bytesWhenUnmeasured,
    });
    return chunk;
  } catch (error) {
    await settleBudgetedRead(ctx, before, budget, {
      reads: chunkLimit + 1,
      bytes: 0,
      bytesWhenUnmeasured: 0,
    });
    throw error;
  }
}

/**
 * Fetch up to `pageLimit` rows by issuing byte-budgeted sub-chunks (each
 * query requests at most what the remaining byte budget can reserve at the
 * 1 MiB document ceiling). Any rows fetched before budget exhaustion are
 * returned together with the continuation cursor after the last fetched row,
 * so callers can preserve progress instead of aborting on an oversized page.
 */
async function fetchAccumulatedPageRows<Row>(
  ctx: MutationCtx,
  budget: ReconciliationBudget,
  args: {
    pageLimit: number;
    initialCursor?: string;
    fetchChunk: (args: {
      limit: number;
      cursor?: string;
    }) => Promise<BudgetedPageChunk<Row>>;
  },
): Promise<BoundedPageCollection<Row>> {
  const rows: Array<Row> = [];
  let cursor = args.initialCursor;
  let truncated = false;
  let budgetExhausted = false;
  while (rows.length < args.pageLimit) {
    const chunkLimit = maxRowsAffordableForChunk(
      budget,
      args.pageLimit - rows.length,
    );
    if (chunkLimit < 1 || !canAffordReads(budget, chunkLimit + 1)) {
      budgetExhausted = true;
      break;
    }
    const chunk = await fetchChunkWithinBudget(
      ctx,
      budget,
      chunkLimit,
      (limit) =>
        args.fetchChunk({
          limit,
          ...(cursor !== undefined ? { cursor } : {}),
        }),
    );
    if (chunk === null) {
      budgetExhausted = true;
      break;
    }
    rows.push(...chunk.rows);
    if (chunk.truncated) {
      if (chunk.nextCursor === undefined) {
        throw new ConvexError("Pagination missing next cursor");
      }
      cursor = chunk.nextCursor;
      truncated = true;
    } else {
      cursor = undefined;
      truncated = false;
      break;
    }
  }
  return {
    rows,
    ...(cursor !== undefined ? { cursor } : {}),
    truncated,
    budgetExhausted,
  };
}

type StagePageOutcome =
  | { status: "done" }
  | { status: "continue"; nextCursor: string }
  | { status: "deferred" };

interface MaterialStageCursorState {
  queue: Array<Id<"catalogMaterials">>;
  pageCursor?: string;
}

interface OccurrenceStageCursorState {
  queue: Array<Id<"occurrences">>;
  pageCursor?: string;
  /** In-progress chunked seat scan for the first queued occurrence. */
  seatOccurrenceId?: Id<"occurrences">;
  seatStatusIndex?: number;
  seatCursor?: string;
  seatCount?: number;
  /** Cached registeredCount at scan start to detect cross-chunk mutations. */
  seatSnapshotRegisteredCount?: number;
}

const MATERIAL_STAGE_CURSOR_KIND = "reconciliation.materials.v1";
const OCCURRENCE_STAGE_CURSOR_KIND = "reconciliation.occurrences.v1";

function decodeQueueStageCursor(
  raw: string | undefined,
  kind: string,
  label: string,
): { queue: string[]; pageCursor?: string; record?: Record<string, unknown> } {
  if (raw === undefined) return { queue: [] };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).kind === kind
    ) {
      const obj = parsed as Record<string, unknown>;
      if (
        !Array.isArray(obj.queue) ||
        !obj.queue.every((id) => typeof id === "string")
      ) {
        throw new ConvexError(`Invalid ${label} stage cursor`);
      }
      if (obj.pageCursor !== undefined && typeof obj.pageCursor !== "string") {
        throw new ConvexError(`Invalid ${label} stage cursor`);
      }
      return {
        queue: [...obj.queue],
        ...(typeof obj.pageCursor === "string"
          ? { pageCursor: obj.pageCursor }
          : {}),
        record: obj,
      };
    }
  } catch (error) {
    if (error instanceof ConvexError) throw error;
    // Not our envelope; let the domain page helper validate the raw cursor.
  }
  return { queue: [], pageCursor: raw };
}

function encodeQueueStageCursor(
  kind: string,
  state: { queue: ReadonlyArray<string>; pageCursor?: string },
): string {
  return JSON.stringify({
    kind,
    queue: [...state.queue],
    ...(state.pageCursor !== undefined ? { pageCursor: state.pageCursor } : {}),
  });
}

function decodeMaterialStageCursor(
  raw: string | undefined,
): MaterialStageCursorState {
  const decoded = decodeQueueStageCursor(
    raw,
    MATERIAL_STAGE_CURSOR_KIND,
    "material",
  );
  return {
    queue: decoded.queue as Array<Id<"catalogMaterials">>,
    ...(decoded.pageCursor !== undefined
      ? { pageCursor: decoded.pageCursor }
      : {}),
  };
}

function encodeMaterialStageCursor(state: MaterialStageCursorState): string {
  return encodeQueueStageCursor(MATERIAL_STAGE_CURSOR_KIND, state);
}

function decodeOccurrenceStageCursor(
  raw: string | undefined,
): OccurrenceStageCursorState {
  const decoded = decodeQueueStageCursor(
    raw,
    OCCURRENCE_STAGE_CURSOR_KIND,
    "occurrence",
  );
  const record = decoded.record;
  const rawSeatOccurrenceId = record?.seatOccurrenceId;
  const rawSeatStatusIndex = record?.seatStatusIndex;
  const rawSeatCursor = record?.seatCursor;
  const rawSeatCount = record?.seatCount;
  const rawSeatSnapshot = record?.seatSnapshotRegisteredCount;
  let seatOccurrenceId: Id<"occurrences"> | undefined;
  let seatStatusIndex: number | undefined;
  let seatCursor: string | undefined;
  let seatCount: number | undefined;
  let seatSnapshotRegisteredCount: number | undefined;
  if (record !== undefined) {
    const invalid = () => new ConvexError("Invalid occurrence stage cursor");
    if (
      rawSeatOccurrenceId !== undefined &&
      typeof rawSeatOccurrenceId !== "string"
    ) {
      throw invalid();
    }
    if (
      rawSeatStatusIndex !== undefined &&
      (typeof rawSeatStatusIndex !== "number" ||
        !Number.isSafeInteger(rawSeatStatusIndex) ||
        rawSeatStatusIndex < 0 ||
        rawSeatStatusIndex > SEAT_HOLDING.length)
    ) {
      throw invalid();
    }
    if (rawSeatCursor !== undefined && typeof rawSeatCursor !== "string") {
      throw invalid();
    }
    if (
      rawSeatCount !== undefined &&
      (typeof rawSeatCount !== "number" ||
        !Number.isSafeInteger(rawSeatCount) ||
        rawSeatCount < 0)
    ) {
      throw invalid();
    }
    if (
      rawSeatSnapshot !== undefined &&
      (typeof rawSeatSnapshot !== "number" ||
        !Number.isSafeInteger(rawSeatSnapshot) ||
        rawSeatSnapshot < 0)
    ) {
      throw invalid();
    }
    if (typeof rawSeatOccurrenceId === "string") {
      seatOccurrenceId = rawSeatOccurrenceId as Id<"occurrences">;
    }
    if (typeof rawSeatStatusIndex === "number") {
      seatStatusIndex = rawSeatStatusIndex;
    }
    if (typeof rawSeatCursor === "string") {
      seatCursor = rawSeatCursor;
    }
    if (typeof rawSeatCount === "number") {
      seatCount = rawSeatCount;
    }
    if (typeof rawSeatSnapshot === "number") {
      seatSnapshotRegisteredCount = rawSeatSnapshot;
    }
  }
  return {
    queue: decoded.queue as Array<Id<"occurrences">>,
    ...(decoded.pageCursor !== undefined
      ? { pageCursor: decoded.pageCursor }
      : {}),
    ...(seatOccurrenceId !== undefined ? { seatOccurrenceId } : {}),
    ...(seatStatusIndex !== undefined ? { seatStatusIndex } : {}),
    ...(seatCursor !== undefined ? { seatCursor } : {}),
    ...(seatCount !== undefined ? { seatCount } : {}),
    ...(seatSnapshotRegisteredCount !== undefined
      ? { seatSnapshotRegisteredCount }
      : {}),
  };
}

function encodeOccurrenceStageCursor(
  state: OccurrenceStageCursorState,
): string {
  return JSON.stringify({
    kind: OCCURRENCE_STAGE_CURSOR_KIND,
    queue: [...state.queue],
    ...(state.pageCursor !== undefined ? { pageCursor: state.pageCursor } : {}),
    ...(state.seatOccurrenceId !== undefined
      ? { seatOccurrenceId: state.seatOccurrenceId }
      : {}),
    ...(state.seatStatusIndex !== undefined
      ? { seatStatusIndex: state.seatStatusIndex }
      : {}),
    ...(state.seatCursor !== undefined ? { seatCursor: state.seatCursor } : {}),
    ...(state.seatCount !== undefined ? { seatCount: state.seatCount } : {}),
    ...(state.seatSnapshotRegisteredCount !== undefined
      ? { seatSnapshotRegisteredCount: state.seatSnapshotRegisteredCount }
      : {}),
  });
}

interface PaymentCursorState {
  cursor?: string;
  reverify: boolean;
}

/**
 * Decode the reconciliation payment-cursor envelope. Normal scans store the
 * raw payment page cursor (legacy-compatible) while a budgeted re-verification
 * pass is encoded as a JSON envelope carrying `reverify: true` plus the inner
 * cursor (absent while the pass is pending its first chunk). Kept inside the
 * existing `paymentCursor` string field so the cursor validator and public
 * cursor shape stay unchanged.
 */
function decodePaymentCursorState(raw: string | undefined): PaymentCursorState {
  if (raw === undefined) return { reverify: false };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).kind === PAYMENT_CURSOR_ENVELOPE_KIND
    ) {
      const obj = parsed as Record<string, unknown>;
      if (obj.cursor !== undefined && typeof obj.cursor !== "string") {
        throw new ConvexError("Invalid reconciliation payment cursor");
      }
      if (obj.reverify !== undefined && typeof obj.reverify !== "boolean") {
        throw new ConvexError("Invalid reconciliation payment cursor");
      }
      return {
        ...(typeof obj.cursor === "string" ? { cursor: obj.cursor } : {}),
        reverify: obj.reverify === true,
      };
    }
  } catch (error) {
    if (error instanceof ConvexError) throw error;
    // Not our envelope; fall through to raw legacy payment cursor.
  }
  return { cursor: raw, reverify: false };
}

function encodePaymentCursorState(
  state: PaymentCursorState,
): string | undefined {
  if (state.reverify) {
    return JSON.stringify({
      kind: PAYMENT_CURSOR_ENVELOPE_KIND,
      ...(state.cursor !== undefined ? { cursor: state.cursor } : {}),
      reverify: true,
    });
  }
  return state.cursor;
}

function emptyReport(): ReconciliationReport {
  return {
    organizationsChecked: 0,
    materialsChecked: 0,
    stockDrift: 0,
    stockRepaired: 0,
    stockUnresolved: 0,
    occurrencesChecked: 0,
    seatDrift: 0,
    seatsRepaired: 0,
    seatUnresolved: 0,
    bookingsChecked: 0,
    paidDrift: 0,
    paidRepaired: 0,
    paidUnresolved: 0,
    claimsChecked: 0,
    orphanClaimsReleased: 0,
    orphanClaimsDetected: 0,
    claimsAdopted: 0,
    claimsDeduped: 0,
    claimsRecordsUpdated: 0,
    claimsDrift: 0,
    claimsLivenessUnknown: 0,
    truncated: false,
    truncatedScans: [],
    errors: [],
    auditsWritten: 0,
    hasMore: false,
  };
}

function resolveLimit(limit: number | undefined): number {
  const resolved = limit ?? DEFAULT_RECONCILIATION_LIMIT;
  if (
    !Number.isSafeInteger(resolved) ||
    resolved < 1 ||
    resolved > MAX_RECONCILIATION_LIMIT
  ) {
    throw new ConvexError(
      `limit must be an integer in [1, ${MAX_RECONCILIATION_LIMIT}]`,
    );
  }
  return resolved;
}

function resolveNow(now: number | undefined): number {
  if (now === undefined) return Date.now();
  if (!Number.isSafeInteger(now) || Math.abs(now) > MAX_DATE_MS) {
    throw new ConvexError(
      "now must be a safe-integer epoch-ms timestamp within Date range",
    );
  }
  return now;
}

function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.length > MAX_ERROR_MESSAGE_LENGTH
    ? truncateUtf16SafeWithSuffix(raw, MAX_ERROR_MESSAGE_LENGTH, "...")
    : raw;
}

function markTruncated(report: ReconciliationReport, scan: string): void {
  report.truncated = true;
  if (
    report.truncatedScans.length < MAX_TRUNCATED_SCANS &&
    !report.truncatedScans.includes(scan)
  ) {
    report.truncatedScans.push(scan);
  }
}

function addError(report: ReconciliationReport, message: string): void {
  if (report.errors.length < MAX_ERRORS) {
    report.errors.push(message);
    return;
  }
  markTruncated(report, "errors");
}

async function recordAudit(
  ctx: Pick<MutationCtx, "db">,
  report: ReconciliationReport,
  record: {
    organizationId?: Id<"organizations">;
    action: string;
    targetType: string;
    targetId: string;
    details?: string;
  },
): Promise<void> {
  await writeAudit(ctx, record);
  report.auditsWritten += 1;
}

function clearPaymentState(cursor: ReconciliationCursor): void {
  delete cursor.paymentBookingId;
  delete cursor.paymentCursor;
  delete cursor.paymentSum;
  delete cursor.paymentSnapshotTotalPaid;
}

function cloneCursor(
  cursor: ReconciliationCursor | undefined,
): ReconciliationCursor {
  if (cursor === undefined) return {};
  return {
    ...cursor,
    ...(cursor.organizationQueue !== undefined
      ? { organizationQueue: [...cursor.organizationQueue] }
      : {}),
    ...(cursor.stages !== undefined ? { stages: [...cursor.stages] } : {}),
    ...(cursor.bookingQueue !== undefined
      ? { bookingQueue: [...cursor.bookingQueue] }
      : {}),
  };
}

function cursorHasPendingWork(cursor: ReconciliationCursor): boolean {
  return (
    cursor.phase !== undefined ||
    cursor.organizationsCursor !== undefined ||
    cursor.organizationsDone !== undefined ||
    (cursor.organizationQueue !== undefined &&
      cursor.organizationQueue.length > 0) ||
    cursor.organizationId !== undefined ||
    (cursor.stages !== undefined && cursor.stages.length > 0) ||
    cursor.stageCursor !== undefined ||
    (cursor.bookingQueue !== undefined && cursor.bookingQueue.length > 0) ||
    cursor.paymentBookingId !== undefined ||
    cursor.paymentCursor !== undefined ||
    cursor.paymentSum !== undefined ||
    cursor.paymentSnapshotTotalPaid !== undefined ||
    cursor.claimsCursor !== undefined
  );
}

async function reconcileMaterialsPage(
  ctx: MutationCtx,
  organizationId: Id<"organizations">,
  report: ReconciliationReport,
  options: ReconciliationOptions,
  cursor: string | undefined,
  budget: ReconciliationBudget,
): Promise<StagePageOutcome> {
  const state = decodeMaterialStageCursor(cursor);
  const prefetched = new Map<Id<"catalogMaterials">, Doc<"catalogMaterials">>();

  if (state.queue.length === 0) {
    const pageLimit = Math.min(
      options.limit,
      MAX_RECONCILIATION_MATERIAL_PAGE_SIZE,
    );
    if (!canAffordReads(budget, pageLimit + 1 + MAX_MATERIAL_ITEM_READS)) {
      markTruncated(report, "workBudget");
      return { status: "deferred" };
    }
    const fetched = await fetchAccumulatedPageRows(ctx, budget, {
      pageLimit,
      ...(state.pageCursor !== undefined
        ? { initialCursor: state.pageCursor }
        : {}),
      fetchChunk: ({ limit, cursor }) =>
        listMaterialDocsPage(ctx, {
          organizationId,
          limit,
          ...(cursor !== undefined ? { cursor } : {}),
        }),
    });
    if (fetched.budgetExhausted) markTruncated(report, "workBudget");
    if (fetched.truncated) markTruncated(report, "materials");
    state.pageCursor = fetched.cursor;
    state.queue = fetched.rows.map((material) => material._id);
    for (const material of fetched.rows) prefetched.set(material._id, material);
    if (state.queue.length === 0) {
      if (fetched.budgetExhausted) return { status: "deferred" };
      if (state.pageCursor !== undefined) {
        return {
          status: "continue",
          nextCursor: encodeMaterialStageCursor({
            queue: [],
            pageCursor: state.pageCursor,
          }),
        };
      }
      return { status: "done" };
    }
  }

  let processed = 0;
  while (processed < state.queue.length) {
    if (
      !canAffordReads(budget, MAX_MATERIAL_ITEM_READS) ||
      !canAffordBytes(budget, MAX_RECONCILIATION_SINGLE_DOC_READ_BYTES)
    ) {
      markTruncated(report, "workBudget");
      return {
        status: "continue",
        nextCursor: encodeMaterialStageCursor({
          ...(state.pageCursor !== undefined
            ? { pageCursor: state.pageCursor }
            : {}),
          queue: state.queue.slice(processed),
        }),
      };
    }
    const materialId = state.queue[processed];
    processed += 1;
    if (materialId === undefined) continue;
    let material = prefetched.get(materialId);
    if (material === undefined) {
      const beforeLoad = await snapshotTransactionReads(ctx);
      const loaded = await getMaterialById(ctx, {
        organizationId,
        materialId,
      });
      await settleBudgetedRead(ctx, beforeLoad, budget, {
        reads: 1,
        bytes: loaded !== null ? estimateDocumentReadBytes(loaded) : 0,
        bytesWhenUnmeasured:
          loaded !== null ? MAX_RECONCILIATION_SINGLE_DOC_READ_BYTES : 0,
      });
      if (loaded === null) continue;
      material = loaded;
    }

    report.materialsChecked += 1;
    let expected: number;
    let scannedRows = 0;
    const beforeLedger = await snapshotTransactionReads(ctx);
    try {
      const stats = await sumStockMovementsForMaterialWithStats(ctx, {
        materialId: material._id,
        organizationId,
        onScanned: (scanned) => {
          scannedRows += scanned;
          spendReads(budget, scanned);
        },
      });
      await chargeMeasuredByteDelta(ctx, beforeLedger, budget, scannedRows);
      expected = stats.total;
    } catch (error) {
      await chargeMeasuredByteDelta(ctx, beforeLedger, budget, scannedRows);
      const message = errorMessage(error);
      report.stockDrift += 1;
      report.stockUnresolved += 1;
      if (message.includes("Too many stock movements")) {
        markTruncated(report, "stockLedger");
      }
      addError(report, `material ${material._id}: ${message}`);
      if (options.fix) {
        await recordAudit(ctx, report, {
          organizationId,
          action: "reconciliation.stockUnresolved",
          targetType: "catalogMaterial",
          targetId: material._id,
          details: `unresolved ${message} at=${options.now}`,
        });
      }
      continue;
    }

    if (!Number.isSafeInteger(expected) || expected < 0) {
      const reason = !Number.isSafeInteger(expected)
        ? "expected stock is not a safe integer"
        : `expected stock is negative (${expected})`;
      report.stockDrift += 1;
      report.stockUnresolved += 1;
      addError(report, `material ${material._id}: ${reason}`);
      if (options.fix) {
        await recordAudit(ctx, report, {
          organizationId,
          action: "reconciliation.stockUnresolved",
          targetType: "catalogMaterial",
          targetId: material._id,
          details: `${reason} actual=${material.currentStockMilli} at=${options.now}`,
        });
      }
      continue;
    }

    const actual = material.currentStockMilli;
    if (actual === expected) continue;

    report.stockDrift += 1;
    if (!options.fix) continue;

    try {
      const repaired = await repairMaterialStockCache(ctx, {
        organizationId,
        materialId: material._id,
        expectedStockMilli: expected,
      });
      if (repaired.repaired) {
        report.stockRepaired += 1;
        await recordAudit(ctx, report, {
          organizationId,
          action: "reconciliation.stockRepaired",
          targetType: "catalogMaterial",
          targetId: material._id,
          details: `actual=${actual} expected=${expected} at=${options.now}`,
        });
      }
    } catch (error) {
      const message = errorMessage(error);
      report.stockUnresolved += 1;
      addError(report, `material ${material._id}: ${message}`);
      await recordAudit(ctx, report, {
        organizationId,
        action: "reconciliation.stockUnresolved",
        targetType: "catalogMaterial",
        targetId: material._id,
        details: `${message} actual=${actual} expected=${expected} at=${options.now}`,
      });
    }
  }

  if (state.pageCursor !== undefined) {
    return {
      status: "continue",
      nextCursor: encodeMaterialStageCursor({
        queue: [],
        pageCursor: state.pageCursor,
      }),
    };
  }
  return { status: "done" };
}

async function reconcileOccurrencesPage(
  ctx: MutationCtx,
  organizationId: Id<"organizations">,
  report: ReconciliationReport,
  options: ReconciliationOptions,
  cursor: string | undefined,
  budget: ReconciliationBudget,
): Promise<StagePageOutcome> {
  const state = decodeOccurrenceStageCursor(cursor);
  const prefetched = new Map<Id<"occurrences">, Doc<"occurrences">>();

  const clearSeatState = (): void => {
    delete state.seatOccurrenceId;
    delete state.seatStatusIndex;
    delete state.seatCursor;
    delete state.seatCount;
    delete state.seatSnapshotRegisteredCount;
  };

  if (state.queue.length === 0) {
    const pageLimit = Math.min(
      options.limit,
      MAX_RECONCILIATION_OCCURRENCE_PAGE_SIZE,
    );
    if (
      !canAffordReads(budget, 1) ||
      !canAffordBytes(budget, MAX_RECONCILIATION_SINGLE_DOC_READ_BYTES)
    ) {
      markTruncated(report, "workBudget");
      return { status: "deferred" };
    }
    const fetched = await fetchAccumulatedPageRows(ctx, budget, {
      pageLimit,
      ...(state.pageCursor !== undefined
        ? { initialCursor: state.pageCursor }
        : {}),
      fetchChunk: ({ limit, cursor }) =>
        listOccurrenceDocsByOrgWindow(ctx, {
          organizationId,
          limit,
          ...(cursor !== undefined ? { cursor } : {}),
        }),
    });
    if (fetched.budgetExhausted) markTruncated(report, "workBudget");
    if (fetched.truncated) markTruncated(report, "occurrences");
    state.pageCursor = fetched.cursor;
    state.queue = fetched.rows.map((occurrence) => occurrence._id);
    for (const occurrence of fetched.rows) {
      prefetched.set(occurrence._id, occurrence);
    }
    if (state.queue.length === 0) {
      if (fetched.budgetExhausted) return { status: "deferred" };
      if (state.pageCursor !== undefined) {
        return {
          status: "continue",
          nextCursor: encodeOccurrenceStageCursor({
            queue: [],
            pageCursor: state.pageCursor,
          }),
        };
      }
      return { status: "done" };
    }
  }

  let processed = 0;
  while (processed < state.queue.length) {
    const occurrenceId = state.queue[processed];
    if (occurrenceId === undefined) {
      processed += 1;
      continue;
    }
    const resumingSeat = state.seatOccurrenceId === occurrenceId;
    let statusIndex = resumingSeat
      ? Math.min(state.seatStatusIndex ?? 0, SEAT_HOLDING.length)
      : 0;
    let seatCursor = resumingSeat ? state.seatCursor : undefined;
    let seatCount = resumingSeat ? (state.seatCount ?? 0) : 0;
    let seatSnapshot = resumingSeat
      ? state.seatSnapshotRegisteredCount
      : undefined;
    let occurrence = prefetched.get(occurrenceId);
    if (occurrence === undefined) {
      if (
        !canAffordReads(budget, 1) ||
        !canAffordBytes(budget, MAX_RECONCILIATION_SINGLE_DOC_READ_BYTES)
      ) {
        markTruncated(report, "workBudget");
        return {
          status: "continue",
          nextCursor: encodeOccurrenceStageCursor({
            queue: state.queue.slice(processed),
            ...(state.pageCursor !== undefined
              ? { pageCursor: state.pageCursor }
              : {}),
            seatOccurrenceId: occurrenceId,
            seatStatusIndex: statusIndex,
            ...(seatCursor !== undefined ? { seatCursor } : {}),
            seatCount,
          }),
        };
      }
      const beforeLoad = await snapshotTransactionReads(ctx);
      const loaded = await getOccurrenceById(ctx, {
        organizationId,
        occurrenceId,
      });
      await settleBudgetedRead(ctx, beforeLoad, budget, {
        reads: 1,
        bytes: loaded !== null ? estimateDocumentReadBytes(loaded) : 0,
        bytesWhenUnmeasured:
          loaded !== null ? MAX_RECONCILIATION_SINGLE_DOC_READ_BYTES : 0,
      });
      if (loaded === null) {
        clearSeatState();
        processed += 1;
        continue;
      }
      occurrence = loaded;
    }
    if (
      resumingSeat &&
      seatSnapshot !== undefined &&
      occurrence.registeredCount !== seatSnapshot
    ) {
      // The occurrence changed across chunk transactions; discard the mixed
      // partial count and restart cleanly from the current snapshot.
      clearSeatState();
      prefetched.set(occurrenceId, occurrence);
      continue;
    }
    if (!resumingSeat || seatSnapshot === undefined) {
      seatSnapshot = occurrence.registeredCount;
    }

    const pauseSeatScan = (): StagePageOutcome => {
      markTruncated(report, "workBudget");
      return {
        status: "continue",
        nextCursor: encodeOccurrenceStageCursor({
          queue: state.queue.slice(processed),
          ...(state.pageCursor !== undefined
            ? { pageCursor: state.pageCursor }
            : {}),
          seatOccurrenceId: occurrenceId,
          seatStatusIndex: statusIndex,
          ...(seatCursor !== undefined ? { seatCursor } : {}),
          seatCount,
          seatSnapshotRegisteredCount: seatSnapshot,
        }),
      };
    };

    let scanError: unknown = null;
    try {
      while (statusIndex < SEAT_HOLDING.length) {
        const affordableDocs =
          Math.floor(
            budget.bytesRemaining / MAX_REGISTRATION_DOC_READ_BYTES_ESTIMATE,
          ) - 1;
        if (affordableDocs < 1 || !canAffordReads(budget, 1)) {
          return pauseSeatScan();
        }
        const status = SEAT_HOLDING[statusIndex];
        if (status === undefined) break;
        const chunkLimit = Math.min(
          affordableDocs,
          MAX_RECONCILIATION_SEAT_CHUNK_ROWS,
        );
        const beforeChunk = await snapshotTransactionReads(ctx);
        const page = await listRegistrationDocsPageByOccurrenceStatus(ctx, {
          occurrenceId: occurrence._id,
          status,
          limit: chunkLimit,
          ...(seatCursor !== undefined ? { cursor: seatCursor } : {}),
        });
        const scanned = Math.max(
          1,
          page.rows.length + (page.truncated ? 1 : 0),
        );
        // Returned rows are estimated from actual payload; the single
        // look-ahead row not returned is covered by the 2 MiB transaction
        // headroom and charged on the next page.
        const fallbackBytes =
          estimateRowsReadBytes(page.rows) +
          (page.truncated ? NESTED_SCAN_ROW_FALLBACK_BYTES : 0);
        await settleBudgetedRead(ctx, beforeChunk, budget, {
          reads: scanned,
          bytes: fallbackBytes,
          bytesWhenUnmeasured: fallbackBytes,
        });
        seatCount += page.rows.length;
        if (page.truncated) {
          if (page.nextCursor === undefined) {
            throw new ConvexError(
              "Registration pagination missing next cursor",
            );
          }
          seatCursor = page.nextCursor;
        } else {
          statusIndex += 1;
          seatCursor = undefined;
        }
      }
    } catch (error) {
      scanError = error;
    }
    if (scanError !== null) {
      const message = errorMessage(scanError);
      report.occurrencesChecked += 1;
      report.seatDrift += 1;
      report.seatUnresolved += 1;
      if (message.includes("Too many registrations")) {
        markTruncated(report, "registrations");
      }
      addError(report, `occurrence ${occurrence._id}: ${message}`);
      if (options.fix) {
        await recordAudit(ctx, report, {
          organizationId,
          action: "reconciliation.seatsUnresolved",
          targetType: "occurrence",
          targetId: occurrence._id,
          details: `unresolved ${message} at=${options.now}`,
        });
      }
      clearSeatState();
      processed += 1;
      continue;
    }
    if (statusIndex < SEAT_HOLDING.length) return pauseSeatScan();

    clearSeatState();
    report.occurrencesChecked += 1;
    const expected = seatCount;
    if (!Number.isSafeInteger(expected) || expected < 0) {
      const reason = !Number.isSafeInteger(expected)
        ? "expected seat count is not a safe integer"
        : `expected seat count is negative (${expected})`;
      report.seatDrift += 1;
      report.seatUnresolved += 1;
      addError(report, `occurrence ${occurrence._id}: ${reason}`);
      if (options.fix) {
        await recordAudit(ctx, report, {
          organizationId,
          action: "reconciliation.seatsUnresolved",
          targetType: "occurrence",
          targetId: occurrence._id,
          details: `${reason} actual=${occurrence.registeredCount} at=${options.now}`,
        });
      }
      processed += 1;
      continue;
    }

    const actual = occurrence.registeredCount;
    if (actual === expected) {
      processed += 1;
      continue;
    }

    report.seatDrift += 1;
    if (!options.fix) {
      processed += 1;
      continue;
    }

    try {
      const repaired = await repairOccurrenceRegisteredCount(ctx, {
        organizationId,
        occurrenceId: occurrence._id,
        expectedRegisteredCount: expected,
      });
      if (repaired.repaired) {
        report.seatsRepaired += 1;
        await recordAudit(ctx, report, {
          organizationId,
          action: "reconciliation.seatsRepaired",
          targetType: "occurrence",
          targetId: occurrence._id,
          details: `actual=${actual} expected=${expected} at=${options.now}`,
        });
      }
    } catch (error) {
      const message = errorMessage(error);
      report.seatUnresolved += 1;
      addError(report, `occurrence ${occurrence._id}: ${message}`);
      await recordAudit(ctx, report, {
        organizationId,
        action: "reconciliation.seatsUnresolved",
        targetType: "occurrence",
        targetId: occurrence._id,
        details: `${message} actual=${actual} expected=${expected} at=${options.now}`,
      });
    }
    processed += 1;
  }

  if (state.pageCursor !== undefined) {
    return {
      status: "continue",
      nextCursor: encodeOccurrenceStageCursor({
        queue: [],
        pageCursor: state.pageCursor,
      }),
    };
  }
  return { status: "done" };
}

interface PaymentScanInitialState {
  cursor?: string;
  sum: number;
  reverify: boolean;
}

type PaymentScanOutcome =
  | { status: "complete"; sum: number; reverify: boolean }
  | {
      status: "paused";
      cursor?: string;
      sum: number;
      reverify: boolean;
    }
  | {
      status: "error";
      error: unknown;
      cursor?: string;
      sum: number;
      reverify: boolean;
    };

function persistPaymentScanState(
  cursor: ReconciliationCursor,
  bookingId: Id<"bookings">,
  bookingTotalPaidCents: number,
  state: PaymentScanInitialState,
): void {
  cursor.paymentBookingId = bookingId;
  const encoded = encodePaymentCursorState({
    ...(state.cursor !== undefined ? { cursor: state.cursor } : {}),
    reverify: state.reverify,
  });
  if (encoded !== undefined) {
    cursor.paymentCursor = encoded;
  } else {
    delete cursor.paymentCursor;
  }
  cursor.paymentSum = state.sum;
  cursor.paymentSnapshotTotalPaid = bookingTotalPaidCents;
}

/**
 * Budgeted paginated payment-ledger scan for one booking. Logical pages keep
 * the configured row cap, while each underlying query is additionally chunked
 * to the remaining byte budget using the 1 MiB document ceiling reservation.
 * Raw scanned rows include foreign-organization rows and lookahead rows.
 * Returns a resumable paused state (cursor + partial sum + reverify flag)
 * whenever the page/row/byte budget is exhausted, or a complete sum only once
 * every page has been read inside the budget.
 */
async function scanBookingPaymentsWithBudget(
  ctx: MutationCtx,
  budget: ReconciliationBudget,
  options: ReconciliationOptions,
  organizationId: Id<"organizations">,
  bookingId: Id<"bookings">,
  initial: PaymentScanInitialState,
): Promise<PaymentScanOutcome> {
  const paymentPageLimit = Math.min(
    options.limit,
    MAX_RECONCILIATION_BOOKING_PAGE_SIZE,
  );
  let paymentCursor = initial.cursor;
  let accumulated = initial.sum;
  const reverify = initial.reverify;
  let rawConsumedInLogicalPage = 0;
  for (;;) {
    if (rawConsumedInLogicalPage === 0 && budget.pagesRemaining <= 0) {
      return {
        status: "paused",
        ...(paymentCursor !== undefined ? { cursor: paymentCursor } : {}),
        sum: accumulated,
        reverify,
      };
    }
    const chunkLimit = maxRowsAffordableForChunk(
      budget,
      paymentPageLimit - rawConsumedInLogicalPage,
    );
    if (chunkLimit < 1 || !canAffordReads(budget, chunkLimit + 1)) {
      return {
        status: "paused",
        ...(paymentCursor !== undefined ? { cursor: paymentCursor } : {}),
        sum: accumulated,
        reverify,
      };
    }
    if (rawConsumedInLogicalPage === 0) {
      budget.pagesRemaining -= 1;
    }
    try {
      const page = await fetchChunkWithinBudget(
        ctx,
        budget,
        chunkLimit,
        (limit) =>
          listPaymentDocsPageByBookingWithStats(ctx, {
            organizationId,
            bookingId,
            limit,
            ...(paymentCursor !== undefined ? { cursor: paymentCursor } : {}),
          }),
      );
      if (page === null) {
        return {
          status: "paused",
          ...(paymentCursor !== undefined ? { cursor: paymentCursor } : {}),
          sum: accumulated,
          reverify,
        };
      }
      accumulated += sumRecordedPayments(page.rows);
      if (page.truncated) {
        if (page.nextCursor === undefined) {
          return {
            status: "error",
            error: new ConvexError("Payment pagination missing next cursor"),
            ...(paymentCursor !== undefined ? { cursor: paymentCursor } : {}),
            sum: accumulated,
            reverify,
          };
        }
        paymentCursor = page.nextCursor;
        rawConsumedInLogicalPage += chunkLimit;
        if (rawConsumedInLogicalPage >= paymentPageLimit) {
          rawConsumedInLogicalPage = 0;
        }
        continue;
      }
      return { status: "complete", sum: accumulated, reverify };
    } catch (error) {
      return {
        status: "error",
        error,
        ...(paymentCursor !== undefined ? { cursor: paymentCursor } : {}),
        sum: accumulated,
        reverify,
      };
    }
  }
}

async function reconcileBookingsStagePage(
  ctx: MutationCtx,
  organizationId: Id<"organizations">,
  report: ReconciliationReport,
  options: ReconciliationOptions,
  cursor: ReconciliationCursor,
  budget: ReconciliationBudget,
): Promise<"done" | "stop"> {
  if (
    cursor.paymentBookingId === undefined &&
    (cursor.bookingQueue === undefined || cursor.bookingQueue.length === 0)
  ) {
    if (budget.pagesRemaining <= 0) {
      markTruncated(report, "workBudget");
      return "stop";
    }
    const pageLimit = Math.min(
      options.limit,
      MAX_RECONCILIATION_BOOKING_PAGE_SIZE,
    );
    const firstChunkLimit = maxRowsAffordableForChunk(budget, pageLimit);
    if (firstChunkLimit < 1 || !canAffordReads(budget, firstChunkLimit + 1)) {
      markTruncated(report, "workBudget");
      return "stop";
    }
    budget.pagesRemaining -= 1;
    const fetched = await fetchAccumulatedPageRows(ctx, budget, {
      pageLimit,
      ...(cursor.stageCursor !== undefined
        ? { initialCursor: cursor.stageCursor }
        : {}),
      fetchChunk: ({ limit, cursor: pageCursor }) =>
        listBookingDocsByOrgWithStats(ctx, {
          organizationId,
          limit,
          ...(pageCursor !== undefined ? { cursor: pageCursor } : {}),
        }),
    });
    if (fetched.budgetExhausted) markTruncated(report, "workBudget");
    if (fetched.truncated) {
      markTruncated(report, "bookings");
      if (fetched.cursor !== undefined) {
        cursor.stageCursor = fetched.cursor;
      } else {
        throw new Error("Reconciliation bookings pagination missing cursor");
      }
    } else {
      delete cursor.stageCursor;
    }
    cursor.bookingQueue = fetched.rows.map((booking) => booking._id);
    if (cursor.bookingQueue.length === 0) {
      delete cursor.bookingQueue;
      if (cursor.stageCursor !== undefined || fetched.budgetExhausted) {
        return "stop";
      }
      return "done";
    }
  }

  for (;;) {
    if (cursor.paymentBookingId === undefined) {
      const queue = cursor.bookingQueue;
      if (queue === undefined || queue.length === 0) {
        delete cursor.bookingQueue;
        break;
      }
      if (
        !canAffordReads(budget, 1) ||
        !canAffordBytes(budget, MAX_RECONCILIATION_SINGLE_DOC_READ_BYTES)
      ) {
        markTruncated(report, "workBudget");
        return "stop";
      }
      const nextBookingId = queue.shift();
      if (nextBookingId === undefined) break;
      if (queue.length === 0) delete cursor.bookingQueue;
      cursor.paymentBookingId = nextBookingId;
      delete cursor.paymentCursor;
      cursor.paymentSum = 0;
      delete cursor.paymentSnapshotTotalPaid;
    }

    const bookingId = cursor.paymentBookingId;
    if (
      !canAffordReads(budget, 1) ||
      !canAffordBytes(budget, MAX_RECONCILIATION_SINGLE_DOC_READ_BYTES)
    ) {
      markTruncated(report, "workBudget");
      return "stop";
    }
    const beforeBooking = await snapshotTransactionReads(ctx);
    let booking: Doc<"bookings"> | null;
    try {
      booking = await getBookingById(ctx, { bookingId, organizationId });
    } catch (error) {
      await settleBudgetedRead(ctx, beforeBooking, budget, {
        reads: 1,
        bytes: 0,
        bytesWhenUnmeasured: 0,
      });
      throw error;
    }
    await settleBudgetedRead(ctx, beforeBooking, budget, {
      reads: 1,
      bytes: booking !== null ? estimateDocumentReadBytes(booking) : 0,
      bytesWhenUnmeasured:
        booking !== null ? MAX_RECONCILIATION_SINGLE_DOC_READ_BYTES : 0,
    });
    if (!booking) {
      clearPaymentState(cursor);
      continue;
    }

    const decodedPaymentState = decodePaymentCursorState(cursor.paymentCursor);
    let paymentCursor = decodedPaymentState.cursor;
    let reverify = decodedPaymentState.reverify;
    let accumulated = cursor.paymentSum ?? 0;
    let startedFromContinuation = cursor.paymentCursor !== undefined;
    if (cursor.paymentSnapshotTotalPaid === undefined) {
      cursor.paymentSnapshotTotalPaid = booking.totalPaidCents;
    } else if (
      startedFromContinuation &&
      cursor.paymentSnapshotTotalPaid !== booking.totalPaidCents
    ) {
      // A live confirmPayment/voidPayment/refundPayment mutated this booking
      // between chunks; discard the stale partial sum and restart cleanly.
      delete cursor.paymentCursor;
      delete cursor.paymentSum;
      paymentCursor = undefined;
      accumulated = 0;
      cursor.paymentSnapshotTotalPaid = booking.totalPaidCents;
      startedFromContinuation = false;
      reverify = false;
    }

    for (;;) {
      const outcome = await scanBookingPaymentsWithBudget(
        ctx,
        budget,
        options,
        organizationId,
        bookingId,
        {
          ...(paymentCursor !== undefined ? { cursor: paymentCursor } : {}),
          sum: accumulated,
          reverify,
        },
      );
      if (outcome.status === "paused") {
        markTruncated(report, "workBudget");
        persistPaymentScanState(cursor, bookingId, booking.totalPaidCents, {
          ...(outcome.cursor !== undefined ? { cursor: outcome.cursor } : {}),
          sum: outcome.sum,
          reverify: outcome.reverify,
        });
        return "stop";
      }
      if (outcome.status === "error") {
        report.bookingsChecked += 1;
        const message = errorMessage(outcome.error);
        report.paidDrift += 1;
        report.paidUnresolved += 1;
        addError(report, `booking ${bookingId}: ${message}`);
        if (options.fix) {
          await recordAudit(ctx, report, {
            organizationId,
            action: "reconciliation.paidUnresolved",
            targetType: "booking",
            targetId: bookingId,
            details: `unresolved ${message} at=${options.now}`,
          });
        }
        clearPaymentState(cursor);
        break;
      }

      const actual = booking.totalPaidCents;
      if (
        !outcome.reverify &&
        startedFromContinuation &&
        actual !== outcome.sum
      ) {
        // Never trust a sum accumulated across separate Convex transactions
        // to report or patch drift: an earlier page could have been mutated in
        // place between chunks. Restart a budgeted full re-verification scan
        // instead of streaming the whole ledger outside the budget; if the
        // budget runs out the pass stays resumable and never patches partial
        // totals.
        paymentCursor = undefined;
        accumulated = 0;
        reverify = true;
        startedFromContinuation = false;
        delete cursor.paymentCursor;
        delete cursor.paymentSum;
        continue;
      }

      report.bookingsChecked += 1;
      const expected = outcome.sum;
      if (!Number.isSafeInteger(expected) || expected < 0) {
        const reason = !Number.isSafeInteger(expected)
          ? "expected paid total is not a safe integer"
          : `expected paid total is negative (${expected})`;
        report.paidDrift += 1;
        report.paidUnresolved += 1;
        addError(report, `booking ${bookingId}: ${reason}`);
        if (options.fix) {
          await recordAudit(ctx, report, {
            organizationId,
            action: "reconciliation.paidUnresolved",
            targetType: "booking",
            targetId: bookingId,
            details: `${reason} actual=${booking.totalPaidCents} at=${options.now}`,
          });
        }
        clearPaymentState(cursor);
        break;
      }

      if (actual === expected) {
        clearPaymentState(cursor);
        break;
      }

      report.paidDrift += 1;
      if (!options.fix) {
        clearPaymentState(cursor);
        break;
      }

      try {
        const repaired = await repairBookingTotalPaidCents(ctx, {
          organizationId,
          bookingId,
          expectedTotalPaidCents: expected,
        });
        if (repaired.repaired) {
          report.paidRepaired += 1;
          await recordAudit(ctx, report, {
            organizationId,
            action: "reconciliation.paidRepaired",
            targetType: "booking",
            targetId: bookingId,
            details: `actual=${actual} expected=${expected} at=${options.now}`,
          });
        }
      } catch (error) {
        const message = errorMessage(error);
        report.paidUnresolved += 1;
        addError(report, `booking ${bookingId}: ${message}`);
        await recordAudit(ctx, report, {
          organizationId,
          action: "reconciliation.paidUnresolved",
          targetType: "booking",
          targetId: bookingId,
          details: `${message} actual=${actual} expected=${expected} at=${options.now}`,
        });
      }
      clearPaymentState(cursor);
      break;
    }
  }

  if (cursor.stageCursor !== undefined) {
    markTruncated(report, "bookings");
    return "stop";
  }
  return "done";
}

const UNSCOPED_CLAIM_ORG_KEY = "\u0000unscoped";

async function isClaimEntityAlive(
  ctx: MutationCtx,
  claim: FileClaimLivenessTarget,
  state: ClaimLivenessState,
): Promise<boolean> {
  const markUnknown = (): boolean => {
    state.unknown += 1;
    const key = claim.organizationId ?? UNSCOPED_CLAIM_ORG_KEY;
    state.unknownByOrg.set(key, (state.unknownByOrg.get(key) ?? 0) + 1);
    return true;
  };

  try {
    switch (claim.claimedByType) {
      case "eventType": {
        if (!claim.organizationId) return markUnknown();
        const id = ctx.db.normalizeId("eventTypes", claim.claimedById);
        if (!id) return false;
        return (
          (await getEventTypeById(ctx, {
            organizationId: claim.organizationId,
            eventTypeId: id,
          })) !== null
        );
      }
      case "catalogResource": {
        if (!claim.organizationId) return markUnknown();
        const id = ctx.db.normalizeId("catalogResources", claim.claimedById);
        if (!id) return false;
        return (
          (await getResourceById(ctx, {
            organizationId: claim.organizationId,
            resourceId: id,
          })) !== null
        );
      }
      case "catalogMaterial": {
        if (!claim.organizationId) return markUnknown();
        const id = ctx.db.normalizeId("catalogMaterials", claim.claimedById);
        if (!id) return false;
        return (
          (await getMaterialById(ctx, {
            organizationId: claim.organizationId,
            materialId: id,
          })) !== null
        );
      }
      case "booking": {
        const id = ctx.db.normalizeId("bookings", claim.claimedById);
        if (!id) return false;
        const bookingArgs: {
          bookingId: Id<"bookings">;
          organizationId?: Id<"organizations">;
        } = { bookingId: id };
        if (claim.organizationId !== undefined) {
          bookingArgs.organizationId = claim.organizationId;
        }
        return (await getBookingById(ctx, bookingArgs)) !== null;
      }
      case "userProfile": {
        const id = ctx.db.normalizeId("userProfile", claim.claimedById);
        if (!id) return false;
        const profile = await getProfileById(ctx, id);
        if (!profile) return false;
        // Tombstoned profiles (accountDeletedAt set) are dead entities.
        return profile.accountDeletedAt === undefined;
      }
      case "commsMessage": {
        const id = ctx.db.normalizeId("commsMessages", claim.claimedById);
        if (!id) return false;
        const message = await getMessageInternal(ctx, { messageId: id });
        if (!message) return false;
        if (
          claim.organizationId !== undefined &&
          message.organizationId !== claim.organizationId
        ) {
          return false;
        }
        return true;
      }
      case "payment": {
        if (!claim.organizationId) return markUnknown();
        const id = ctx.db.normalizeId("payments", claim.claimedById);
        if (!id) return false;
        return (
          (await getPaymentById(ctx, {
            organizationId: claim.organizationId,
            paymentId: id,
          })) !== null
        );
      }
      default:
        return markUnknown();
    }
  } catch (error) {
    state.unknown += 1;
    const key = claim.organizationId ?? UNSCOPED_CLAIM_ORG_KEY;
    state.unknownByOrg.set(key, (state.unknownByOrg.get(key) ?? 0) + 1);
    state.errors.push(
      `claim ${claim._id} (${claim.claimedByType}): ${errorMessage(error)}`,
    );
    // Liveness could not be established; keep the claim and report it.
    return true;
  }
}

async function reconcileClaimsChunk(
  ctx: MutationCtx,
  report: ReconciliationReport,
  options: ReconciliationOptions,
  targetOrganizationId: Id<"organizations"> | undefined,
  claimsCursor: string | undefined,
  budget: ReconciliationBudget,
): Promise<{ nextCursor?: string; deferred?: boolean }> {
  const maxByBytes = Math.floor(
    (budget.bytesRemaining - MAX_RECONCILIATION_SINGLE_DOC_READ_BYTES) /
      (CLAIMS_DOCS_PER_CLAIM * MAX_RECONCILIATION_SINGLE_DOC_READ_BYTES),
  );
  const pageLimit = Math.min(
    options.limit,
    MAX_RECONCILIATION_CLAIMS_PAGE_SIZE,
    Math.max(0, maxByBytes),
  );
  if (pageLimit < 1) {
    markTruncated(report, "workBudget");
    return { deferred: true };
  }
  const requiredReads = (pageLimit + 1) * CLAIMS_READ_RESERVE_PER_ROW;
  const reserveBytes =
    (pageLimit * CLAIMS_DOCS_PER_CLAIM + 1) *
    MAX_RECONCILIATION_SINGLE_DOC_READ_BYTES;
  if (
    !canAffordReads(budget, requiredReads) ||
    !canAffordBytes(budget, reserveBytes)
  ) {
    markTruncated(report, "workBudget");
    return { deferred: true };
  }
  spendReads(budget, requiredReads);

  const state: ClaimLivenessState = {
    unknown: 0,
    errors: [],
    unknownByOrg: new Map(),
  };
  const isEntityAlive = async (
    claim: FileClaimLivenessTarget,
  ): Promise<boolean> => {
    if (
      targetOrganizationId !== undefined &&
      claim.organizationId !== targetOrganizationId
    ) {
      // Org-scoped runs do not release claims outside the target org.
      return true;
    }
    return await isClaimEntityAlive(ctx, claim, state);
  };

  const settleClaimBytes = async (
    before: TransactionReadSnapshot | null,
  ): Promise<void> => {
    const after = await snapshotTransactionReads(ctx);
    if (before !== null && after !== null) {
      const measuredDocs = Math.max(0, after.docsUsed - before.docsUsed);
      // requiredReads was pre-spent; charge any excess measured documents.
      spendReads(budget, Math.max(0, measuredDocs - requiredReads));
      spendBytes(budget, Math.max(0, after.bytesUsed - before.bytesUsed));
      return;
    }
    spendBytes(budget, reserveBytes);
  };

  let result: ReconcileFileClaimsResult;
  const beforeClaims = await snapshotTransactionReads(ctx);
  try {
    result = await reconcileFileClaims(ctx, {
      isEntityAlive,
      ...(targetOrganizationId !== undefined
        ? { organizationId: targetOrganizationId }
        : {}),
      limit: pageLimit,
      ...(claimsCursor !== undefined ? { cursor: claimsCursor } : {}),
      fix: options.fix,
      includeStats: true,
      includeOrgBreakdown: true,
    });
    await settleClaimBytes(beforeClaims);
  } catch (error) {
    await settleClaimBytes(beforeClaims);
    // Rethrow so the whole claims page rolls back atomically rather than
    // committing partial repairs and clearing the continuation cursor.
    throw error;
  }

  for (const error of state.errors) addError(report, error);
  report.claimsLivenessUnknown += state.unknown;
  if (result.truncated) markTruncated(report, "claims");
  report.claimsChecked += result.scannedClaims ?? 0;

  const detected = result.detected;
  if (detected !== undefined) {
    const orphanedDetected =
      detected.orphaned + detected.deadEntities + detected.invalid;
    report.orphanClaimsDetected += orphanedDetected;
    report.claimsDrift +=
      orphanedDetected +
      detected.duplicates +
      detected.adoptable +
      detected.recordsUpdated;
  }

  if (options.fix) {
    report.orphanClaimsReleased +=
      result.removedDeadEntities +
      result.removedOrphaned +
      result.removedInvalid;
    report.claimsAdopted += result.adopted;
    report.claimsDeduped += result.deduped;
    report.claimsRecordsUpdated += result.recordsUpdated;

    const changed =
      result.adopted +
      result.removedOrphaned +
      result.removedDeadEntities +
      result.removedInvalid +
      result.deduped +
      result.recordsUpdated;
    if (targetOrganizationId !== undefined) {
      if (changed > 0) {
        await recordAudit(ctx, report, {
          organizationId: targetOrganizationId,
          action: "reconciliation.claimsRepaired",
          targetType: "fileClaims",
          targetId: targetOrganizationId,
          details: `adopted=${result.adopted} deduped=${result.deduped} removedDead=${result.removedDeadEntities} removedInvalid=${result.removedInvalid} removedOrphaned=${result.removedOrphaned} recordsUpdated=${result.recordsUpdated} livenessUnknown=${state.unknown} at=${options.now}`,
        });
      }
    } else {
      // Global runs attribute every claim/record repair bucket to its owning
      // organization so org-scoped audit queries observe all repairs, not
      // just dead-claim removals. Unscoped changes remain a global audit row.
      const buckets = result.changesByOrg ?? [];
      if (buckets.length > 0) {
        for (const bucket of buckets) {
          const orgId = bucket.organizationId;
          const key = orgId ?? UNSCOPED_CLAIM_ORG_KEY;
          const livenessUnknown = state.unknownByOrg.get(key) ?? 0;
          await recordAudit(ctx, report, {
            ...(orgId !== undefined ? { organizationId: orgId } : {}),
            action: "reconciliation.claimsRepaired",
            targetType: "fileClaims",
            targetId: orgId ?? "global",
            details: `adopted=${bucket.adopted} deduped=${bucket.deduped} removedDead=${bucket.removedDeadEntities} removedInvalid=${bucket.removedInvalid} removedOrphaned=${bucket.removedOrphaned} recordsUpdated=${bucket.recordsUpdated} livenessUnknown=${livenessUnknown} at=${options.now}`,
          });
        }
      } else if (changed > 0) {
        // Fallback for callers without a per-org breakdown; keeps repairs
        // auditable rather than silently dropping a global aggregate change.
        await recordAudit(ctx, report, {
          action: "reconciliation.claimsRepaired",
          targetType: "fileClaims",
          targetId: "global",
          details: `adopted=${result.adopted} deduped=${result.deduped} removedDead=${result.removedDeadEntities} removedInvalid=${result.removedInvalid} removedOrphaned=${result.removedOrphaned} recordsUpdated=${result.recordsUpdated} livenessUnknown=${state.unknown} at=${options.now}`,
        });
      }
    }
  }

  if (result.truncated) {
    if (result.nextCursor === undefined) {
      throw new Error("Reconciliation claims pagination missing next cursor");
    }
    return { nextCursor: result.nextCursor };
  }
  return {};
}

/**
 * Run bounded, cursor-paginated reconciliation for one organization or all
 * active organizations. Each page scan is capped by `limit` and the smaller
 * internal material/occurrence/booking/claims caps, while a per-invocation
 * page budget and nested document-read budget prevent unbounded work. When
 * more work remains, the report sets `hasMore` and `nextCursor`; fix runs
 * schedule a continuation mutation with that cursor in its args. When `fix`
 * is true (default), safe drift is repaired through domain service helpers and
 * audited with `reconciliation.*` rows; corrupt/negative/unsafe data is
 * reported in `errors` and `*Unresolved` counters without patching caches.
 */
export async function runReconciliation(
  ctx: MutationCtx,
  args: RunReconciliationArgs = {},
): Promise<ReconciliationReport> {
  const options: ReconciliationOptions = {
    fix: args.fix ?? true,
    limit: resolveLimit(args.limit),
    now: resolveNow(args.now),
  };
  const report = emptyReport();
  const cursor = cloneCursor(args.cursor);
  const budget: ReconciliationBudget = {
    pagesRemaining: MAX_RECONCILIATION_PAGES_PER_RUN,
    readsRemaining: MAX_RECONCILIATION_DOC_READS_PER_RUN,
    bytesRemaining: MAX_RECONCILIATION_READ_BYTES_PER_RUN,
  };
  let stopped = false;

  if (args.organizationId !== undefined) {
    const beforeOrg = await snapshotTransactionReads(ctx);
    const organization = await getOrganizationById(ctx, args.organizationId);
    await settleBudgetedRead(ctx, beforeOrg, budget, {
      reads: 1,
      bytes:
        organization !== null ? estimateDocumentReadBytes(organization) : 0,
      bytesWhenUnmeasured:
        organization !== null ? MAX_RECONCILIATION_SINGLE_DOC_READ_BYTES : 0,
    });
    if (!organization) throw new ConvexError("Organization not found");
  }

  if (cursor.phase === undefined) {
    cursor.phase = "organizations";
  }

  while (cursor.phase === "organizations") {
    if (cursor.organizationId === undefined) {
      if (args.organizationId !== undefined) {
        cursor.organizationId = args.organizationId;
        cursor.stages = ["materials", "occurrences", "bookings"];
        delete cursor.stageCursor;
        delete cursor.bookingQueue;
        clearPaymentState(cursor);
        report.organizationsChecked += 1;
      } else {
        const queue = cursor.organizationQueue;
        if (queue !== undefined && queue.length > 0) {
          const nextOrganizationId = queue.shift();
          if (queue.length === 0) delete cursor.organizationQueue;
          if (nextOrganizationId === undefined) break;
          cursor.organizationId = nextOrganizationId;
          cursor.stages = ["materials", "occurrences", "bookings"];
          delete cursor.stageCursor;
          delete cursor.bookingQueue;
          clearPaymentState(cursor);
          report.organizationsChecked += 1;
        } else {
          delete cursor.organizationQueue;
          if (cursor.organizationsDone === true) {
            cursor.phase = "claims";
            break;
          }
          if (budget.pagesRemaining <= 0) {
            markTruncated(report, "workBudget");
            stopped = true;
            break;
          }
          const orgLimit = Math.min(
            options.limit,
            MAX_ACTIVE_ORGANIZATIONS_LIST,
          );
          const firstChunkLimit = maxRowsAffordableForChunk(budget, orgLimit);
          if (
            firstChunkLimit < 1 ||
            !canAffordReads(budget, firstChunkLimit + 1)
          ) {
            markTruncated(report, "workBudget");
            stopped = true;
            break;
          }
          budget.pagesRemaining -= 1;
          const fetched = await fetchAccumulatedPageRows(ctx, budget, {
            pageLimit: orgLimit,
            ...(cursor.organizationsCursor !== undefined
              ? { initialCursor: cursor.organizationsCursor }
              : {}),
            fetchChunk: async ({ limit, cursor: orgCursor }) => {
              const scan = await listActiveOrganizations(ctx, {
                limit,
                ...(orgCursor !== undefined ? { cursor: orgCursor } : {}),
              });
              return {
                rows: scan.organizations,
                truncated: scan.truncated,
                ...(scan.nextCursor !== undefined
                  ? { nextCursor: scan.nextCursor }
                  : {}),
              };
            },
          });
          if (fetched.truncated) {
            markTruncated(report, "organizations");
            if (fetched.cursor === undefined) {
              throw new Error(
                "Reconciliation organization pagination missing cursor",
              );
            }
            cursor.organizationsCursor = fetched.cursor;
            delete cursor.organizationsDone;
          } else {
            cursor.organizationsDone = true;
            delete cursor.organizationsCursor;
          }
          if (fetched.budgetExhausted) markTruncated(report, "workBudget");
          cursor.organizationQueue = fetched.rows.map(
            (organization) => organization._id,
          );
          if (cursor.organizationQueue.length === 0) {
            delete cursor.organizationQueue;
            if (cursor.organizationsDone === true) {
              cursor.phase = "claims";
              break;
            }
            stopped = true;
            break;
          }
          continue;
        }
      }
    }

    const organizationId = cursor.organizationId;
    const stages = cursor.stages ?? ["materials", "occurrences", "bookings"];
    cursor.stages = stages;

    while (stages.length > 0 && !stopped) {
      const stage = stages[0];
      if (stage === undefined) break;
      if (budget.pagesRemaining <= 0) {
        markTruncated(report, "workBudget");
        stopped = true;
        break;
      }
      if (stage === "materials") {
        budget.pagesRemaining -= 1;
        const outcome = await reconcileMaterialsPage(
          ctx,
          organizationId,
          report,
          options,
          cursor.stageCursor,
          budget,
        );
        if (outcome.status === "continue") {
          cursor.stageCursor = outcome.nextCursor;
          stopped = true;
        } else if (outcome.status === "deferred") {
          stopped = true;
        } else {
          delete cursor.stageCursor;
          stages.shift();
        }
      } else if (stage === "occurrences") {
        budget.pagesRemaining -= 1;
        const outcome = await reconcileOccurrencesPage(
          ctx,
          organizationId,
          report,
          options,
          cursor.stageCursor,
          budget,
        );
        if (outcome.status === "continue") {
          cursor.stageCursor = outcome.nextCursor;
          stopped = true;
        } else if (outcome.status === "deferred") {
          stopped = true;
        } else {
          delete cursor.stageCursor;
          stages.shift();
        }
      } else {
        const outcome = await reconcileBookingsStagePage(
          ctx,
          organizationId,
          report,
          options,
          cursor,
          budget,
        );
        if (outcome === "stop") {
          stopped = true;
        } else {
          delete cursor.stageCursor;
          stages.shift();
        }
      }
    }

    if (stopped) break;
    if (stages.length > 0) {
      stopped = true;
      break;
    }

    delete cursor.organizationId;
    delete cursor.stages;
    delete cursor.stageCursor;
    delete cursor.bookingQueue;
    clearPaymentState(cursor);

    if (args.organizationId !== undefined) {
      cursor.phase = "claims";
      break;
    }
    if (
      cursor.organizationQueue !== undefined &&
      cursor.organizationQueue.length > 0
    ) {
      if (budget.pagesRemaining <= 0) {
        markTruncated(report, "workBudget");
        stopped = true;
        break;
      }
      continue;
    }
    delete cursor.organizationQueue;
    if (cursor.organizationsDone === true) {
      cursor.phase = "claims";
      break;
    }
    // More active organizations remain beyond this org page; continue in the
    // next chunk.
    stopped = true;
    break;
  }

  if (!stopped && cursor.phase === "claims") {
    if (budget.pagesRemaining <= 0) {
      markTruncated(report, "workBudget");
      stopped = true;
    } else {
      budget.pagesRemaining -= 1;
      const outcome = await reconcileClaimsChunk(
        ctx,
        report,
        options,
        args.organizationId,
        cursor.claimsCursor,
        budget,
      );
      if (outcome.deferred === true) {
        stopped = true;
      } else if (outcome.nextCursor !== undefined) {
        cursor.claimsCursor = outcome.nextCursor;
        stopped = true;
      } else {
        delete cursor.claimsCursor;
        delete cursor.phase;
        delete cursor.organizationsCursor;
        delete cursor.organizationsDone;
        delete cursor.organizationQueue;
        delete cursor.organizationId;
        delete cursor.stages;
        delete cursor.stageCursor;
        delete cursor.bookingQueue;
        clearPaymentState(cursor);
      }
    }
  }

  if (cursorHasPendingWork(cursor)) {
    report.hasMore = true;
    report.nextCursor = cloneCursor(cursor);
    if (options.fix) {
      await ctx.scheduler.runAfter(
        0,
        internal.reconciliation.runReconciliation,
        {
          ...(args.organizationId !== undefined
            ? { organizationId: args.organizationId }
            : {}),
          now: options.now,
          fix: true,
          limit: options.limit,
          cursor: report.nextCursor,
        },
      );
    }
  }

  if (report.truncated && options.fix) {
    await recordAudit(ctx, report, {
      ...(args.organizationId !== undefined
        ? { organizationId: args.organizationId }
        : {}),
      action: "reconciliation.truncated",
      targetType: "reconciliation",
      targetId: args.organizationId ?? "global",
      details: `limit=${options.limit} scans=${report.truncatedScans.join(",")} at=${options.now}`,
    });
  }

  return report;
}

/** Result of one hourly async-queue recovery sweep. */
export interface SweepDueQueuesReport {
  outbox: boolean;
  notifications: boolean;
  reminders: boolean;
  webhooks: boolean;
  moderation: boolean;
}

/**
 * Hourly safety-net recovery sweep for event-driven queues.
 *
 * Primary delivery is scheduled directly by producers/retries via
 * `ctx.scheduler.runAfter`/`runAt`. This lightweight mutation runs O(1)
 * single-row index probes per queue and only schedules a worker when overdue
 * rows exist — eliminating idle sub-hourly polling crons (~99.8% fewer idle
 * function calls) while guaranteeing eventual recovery after any missed wake-up.
 */
export async function sweepDueQueues(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  args: { now?: number } = {},
): Promise<SweepDueQueuesReport> {
  const now = args.now ?? Date.now();
  if (!Number.isSafeInteger(now) || Math.abs(now) > MAX_DATE_MS) {
    throw new ConvexError(
      "now must be a safe integer epoch-ms timestamp within Date range",
    );
  }
  const [outboxDue, notifications, reminders, webhooks, moderationDue] =
    await Promise.all([
      listDueDomainEventIdsService(ctx, { limit: 1, now }),
      hasDueNotifications(ctx, now),
      hasDueReminders(ctx, now),
      hasDueWebhookDeliveries(ctx, now),
      getDueModerationTasks(ctx, { limit: 1, now }),
    ]);
  const outbox = outboxDue.length > 0;
  const moderation = moderationDue.length > 0;
  if (outbox) {
    await ctx.scheduler.runAfter(
      0,
      internal.bookings.outbox.processDomainEvents,
      {},
    );
  }
  if (notifications) {
    await ctx.scheduler.runAfter(
      0,
      internal.notify.queue.deliverDueNotifications,
      {},
    );
  }
  if (reminders) {
    await ctx.scheduler.runAfter(
      0,
      internal.notify.reminders.dispatchDueReminders,
      {},
    );
  }
  if (webhooks) {
    await ctx.scheduler.runAfter(
      0,
      internal.webhooks.delivery.dispatchDueWebhookDeliveries,
      {},
    );
  }
  if (moderation) {
    await ctx.scheduler.runAfter(
      0,
      internal.content.moderationQueue.processDueModerationTasks,
      {},
    );
  }
  return { outbox, notifications, reminders, webhooks, moderation };
}
