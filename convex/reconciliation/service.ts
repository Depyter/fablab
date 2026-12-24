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
import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import {
  getBookingById,
  getPaymentById,
  listBookingDocsByOrg,
  listPaymentDocsPageByBooking,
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
import {
  countSeatHoldingWithStats,
  getEventTypeById,
  getOccurrenceById,
  listOccurrenceDocsByOrgWindow,
  MAX_REGISTRATION_SCAN,
  repairOccurrenceRegisteredCount,
  SEAT_HOLDING,
} from "../events/service";
import {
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
 * Kept well below Convex's 16 MiB transaction read limit; once exhausted the
 * current stage/page returns a cursor and fix runs schedule a continuation so
 * a single transaction cannot read unbounded ledger/registration pages.
 */
export const MAX_RECONCILIATION_DOC_READS_PER_RUN = 10_000;

const MAX_MATERIAL_LEDGER_READS = MAX_STOCK_MOVEMENT_SCAN + 1;
// One extra read covers loading a queued material/occurrence doc by id.
const MAX_MATERIAL_ITEM_READS = MAX_MATERIAL_LEDGER_READS + 1;
const MAX_SEAT_LEDGER_READS = SEAT_HOLDING.length * (MAX_REGISTRATION_SCAN + 1);
const MAX_OCCURRENCE_ITEM_READS = MAX_SEAT_LEDGER_READS + 1;
const CLAIMS_READ_RESERVE_PER_ROW = 5;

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
}

const MATERIAL_STAGE_CURSOR_KIND = "reconciliation.materials.v1";
const OCCURRENCE_STAGE_CURSOR_KIND = "reconciliation.occurrences.v1";

function decodeQueueStageCursor<T extends string>(
  raw: string | undefined,
  kind: string,
  label: string,
): { queue: T[]; pageCursor?: string } {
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
        queue: [...obj.queue] as T[],
        ...(typeof obj.pageCursor === "string"
          ? { pageCursor: obj.pageCursor }
          : {}),
      };
    }
  } catch (error) {
    if (error instanceof ConvexError) throw error;
    // Not our envelope; let the domain page helper validate the raw cursor.
  }
  return { queue: [], pageCursor: raw };
}

function encodeQueueStageCursor<T extends string>(
  kind: string,
  state: { queue: ReadonlyArray<T>; pageCursor?: string },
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
  return decodeQueueStageCursor<Id<"catalogMaterials">>(
    raw,
    MATERIAL_STAGE_CURSOR_KIND,
    "material",
  );
}

function encodeMaterialStageCursor(state: MaterialStageCursorState): string {
  return encodeQueueStageCursor(MATERIAL_STAGE_CURSOR_KIND, state);
}

function decodeOccurrenceStageCursor(
  raw: string | undefined,
): OccurrenceStageCursorState {
  return decodeQueueStageCursor<Id<"occurrences">>(
    raw,
    OCCURRENCE_STAGE_CURSOR_KIND,
    "occurrence",
  );
}

function encodeOccurrenceStageCursor(
  state: OccurrenceStageCursorState,
): string {
  return encodeQueueStageCursor(OCCURRENCE_STAGE_CURSOR_KIND, state);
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
    ? `${raw.slice(0, MAX_ERROR_MESSAGE_LENGTH)}...`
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
    cursor.claimsCursor !== undefined
  );
}

const runReconciliationRef = makeFunctionReference<
  "mutation",
  {
    organizationId?: Id<"organizations">;
    now?: number;
    fix?: boolean;
    limit?: number;
    cursor?: ReconciliationCursor;
  },
  unknown
>("reconciliation:runReconciliation");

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
    const scan = await listMaterialDocsPage(ctx, {
      organizationId,
      limit: pageLimit,
      ...(state.pageCursor !== undefined ? { cursor: state.pageCursor } : {}),
    });
    spendReads(budget, scan.rows.length + (scan.truncated ? 1 : 0));
    if (scan.truncated) markTruncated(report, "materials");
    state.pageCursor = scan.nextCursor;
    state.queue = scan.rows.map((material) => material._id);
    for (const material of scan.rows) prefetched.set(material._id, material);
  }

  let processed = 0;
  while (processed < state.queue.length) {
    if (!canAffordReads(budget, MAX_MATERIAL_ITEM_READS)) {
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
      const loaded = await getMaterialById(ctx, {
        organizationId,
        materialId,
      });
      spendReads(budget, 1);
      if (loaded === null) continue;
      material = loaded;
    }

    report.materialsChecked += 1;
    let expected: number;
    try {
      const stats = await sumStockMovementsForMaterialWithStats(ctx, {
        materialId: material._id,
        organizationId,
        onScanned: (scanned) => spendReads(budget, scanned),
      });
      expected = stats.total;
    } catch (error) {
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
      if (options.fix) {
        await recordAudit(ctx, report, {
          organizationId,
          action: "reconciliation.stockUnresolved",
          targetType: "catalogMaterial",
          targetId: material._id,
          details: `${message} actual=${actual} expected=${expected} at=${options.now}`,
        });
      }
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

  if (state.queue.length === 0) {
    const pageLimit = Math.min(
      options.limit,
      MAX_RECONCILIATION_OCCURRENCE_PAGE_SIZE,
    );
    if (!canAffordReads(budget, pageLimit + 1 + MAX_OCCURRENCE_ITEM_READS)) {
      markTruncated(report, "workBudget");
      return { status: "deferred" };
    }
    const scan = await listOccurrenceDocsByOrgWindow(ctx, {
      organizationId,
      limit: pageLimit,
      ...(state.pageCursor !== undefined ? { cursor: state.pageCursor } : {}),
    });
    spendReads(budget, scan.rows.length + (scan.truncated ? 1 : 0));
    if (scan.truncated) markTruncated(report, "occurrences");
    state.pageCursor = scan.nextCursor;
    state.queue = scan.rows.map((occurrence) => occurrence._id);
    for (const occurrence of scan.rows) {
      prefetched.set(occurrence._id, occurrence);
    }
  }

  let processed = 0;
  while (processed < state.queue.length) {
    if (!canAffordReads(budget, MAX_OCCURRENCE_ITEM_READS)) {
      markTruncated(report, "workBudget");
      return {
        status: "continue",
        nextCursor: encodeOccurrenceStageCursor({
          ...(state.pageCursor !== undefined
            ? { pageCursor: state.pageCursor }
            : {}),
          queue: state.queue.slice(processed),
        }),
      };
    }
    const occurrenceId = state.queue[processed];
    processed += 1;
    if (occurrenceId === undefined) continue;
    let occurrence = prefetched.get(occurrenceId);
    if (occurrence === undefined) {
      const loaded = await getOccurrenceById(ctx, {
        organizationId,
        occurrenceId,
      });
      spendReads(budget, 1);
      if (loaded === null) continue;
      occurrence = loaded;
    }

    report.occurrencesChecked += 1;
    let expected: number;
    try {
      const stats = await countSeatHoldingWithStats(
        ctx,
        occurrence._id,
        (scanned) => spendReads(budget, scanned),
      );
      expected = stats.total;
    } catch (error) {
      const message = errorMessage(error);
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
      continue;
    }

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
      continue;
    }

    const actual = occurrence.registeredCount;
    if (actual === expected) continue;

    report.seatDrift += 1;
    if (!options.fix) continue;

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
      if (options.fix) {
        await recordAudit(ctx, report, {
          organizationId,
          action: "reconciliation.seatsUnresolved",
          targetType: "occurrence",
          targetId: occurrence._id,
          details: `${message} actual=${actual} expected=${expected} at=${options.now}`,
        });
      }
    }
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
    if (!canAffordReads(budget, pageLimit + 1)) {
      markTruncated(report, "workBudget");
      return "stop";
    }
    budget.pagesRemaining -= 1;
    const scan = await listBookingDocsByOrg(ctx, {
      organizationId,
      limit: pageLimit,
      ...(cursor.stageCursor !== undefined
        ? { cursor: cursor.stageCursor }
        : {}),
    });
    spendReads(budget, scan.rows.length + (scan.truncated ? 1 : 0));
    if (scan.truncated) {
      markTruncated(report, "bookings");
      if (scan.nextCursor !== undefined) {
        cursor.stageCursor = scan.nextCursor;
      } else {
        throw new Error("Reconciliation bookings pagination missing cursor");
      }
    } else {
      delete cursor.stageCursor;
    }
    cursor.bookingQueue = scan.rows.map((booking) => booking._id);
    if (cursor.bookingQueue.length === 0) {
      delete cursor.bookingQueue;
      if (cursor.stageCursor !== undefined) return "stop";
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
      if (!canAffordReads(budget, 1)) {
        markTruncated(report, "workBudget");
        return "stop";
      }
      const nextBookingId = queue.shift();
      if (nextBookingId === undefined) break;
      if (queue.length === 0) delete cursor.bookingQueue;
      cursor.paymentBookingId = nextBookingId;
      delete cursor.paymentCursor;
      cursor.paymentSum = 0;
    }

    const bookingId = cursor.paymentBookingId;
    if (bookingId === undefined) break;
    if (!canAffordReads(budget, 1)) {
      markTruncated(report, "workBudget");
      return "stop";
    }
    spendReads(budget, 1);
    const booking = await getBookingById(ctx, { bookingId, organizationId });
    if (!booking) {
      clearPaymentState(cursor);
      continue;
    }

    let accumulated = cursor.paymentSum ?? 0;
    let paymentCursor = cursor.paymentCursor;
    let fetchError: unknown = null;
    for (;;) {
      if (budget.pagesRemaining <= 0) {
        markTruncated(report, "workBudget");
        cursor.paymentBookingId = bookingId;
        if (paymentCursor !== undefined) {
          cursor.paymentCursor = paymentCursor;
        } else {
          delete cursor.paymentCursor;
        }
        cursor.paymentSum = accumulated;
        return "stop";
      }
      const paymentPageLimit = Math.min(
        options.limit,
        MAX_RECONCILIATION_BOOKING_PAGE_SIZE,
      );
      if (!canAffordReads(budget, paymentPageLimit + 1)) {
        markTruncated(report, "workBudget");
        cursor.paymentBookingId = bookingId;
        if (paymentCursor !== undefined) {
          cursor.paymentCursor = paymentCursor;
        } else {
          delete cursor.paymentCursor;
        }
        cursor.paymentSum = accumulated;
        return "stop";
      }
      budget.pagesRemaining -= 1;
      spendReads(budget, paymentPageLimit + 1);
      try {
        const page = await listPaymentDocsPageByBooking(ctx, {
          organizationId,
          bookingId,
          limit: paymentPageLimit,
          ...(paymentCursor !== undefined ? { cursor: paymentCursor } : {}),
        });
        accumulated += sumRecordedPayments(page.rows);
        if (page.truncated) {
          if (page.nextCursor === undefined) {
            throw new ConvexError("Payment pagination missing next cursor");
          }
          paymentCursor = page.nextCursor;
          continue;
        }
        break;
      } catch (error) {
        fetchError = error;
        break;
      }
    }

    report.bookingsChecked += 1;
    if (fetchError !== null) {
      const message = errorMessage(fetchError);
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
      continue;
    }

    const expected = accumulated;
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
      continue;
    }

    const actual = booking.totalPaidCents;
    if (actual === expected) {
      clearPaymentState(cursor);
      continue;
    }

    report.paidDrift += 1;
    if (!options.fix) {
      clearPaymentState(cursor);
      continue;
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
      if (options.fix) {
        await recordAudit(ctx, report, {
          organizationId,
          action: "reconciliation.paidUnresolved",
          targetType: "booking",
          targetId: bookingId,
          details: `${message} actual=${actual} expected=${expected} at=${options.now}`,
        });
      }
    }
    clearPaymentState(cursor);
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
  claim: Doc<"fileClaims">,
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
  const pageLimit = Math.min(
    options.limit,
    MAX_RECONCILIATION_CLAIMS_PAGE_SIZE,
  );
  const requiredReads = (pageLimit + 1) * CLAIMS_READ_RESERVE_PER_ROW;
  if (!canAffordReads(budget, requiredReads)) {
    markTruncated(report, "workBudget");
    return { deferred: true };
  }
  spendReads(budget, requiredReads);

  const state: ClaimLivenessState = {
    unknown: 0,
    errors: [],
    unknownByOrg: new Map(),
  };
  const isEntityAlive = async (claim: Doc<"fileClaims">): Promise<boolean> => {
    if (
      targetOrganizationId !== undefined &&
      claim.organizationId !== targetOrganizationId
    ) {
      // Org-scoped runs do not release claims outside the target org.
      return true;
    }
    return await isClaimEntityAlive(ctx, claim, state);
  };

  let result: ReconcileFileClaimsResult;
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
  } catch (error) {
    const message = errorMessage(error);
    addError(report, `claims: ${message}`);
    if (options.fix) {
      await recordAudit(ctx, report, {
        ...(targetOrganizationId !== undefined
          ? { organizationId: targetOrganizationId }
          : {}),
        action: "reconciliation.claimsUnresolved",
        targetType: "fileClaims",
        targetId: targetOrganizationId ?? "global",
        details: `unresolved ${message} at=${options.now}`,
      });
    }
    return {};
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
  };
  let stopped = false;

  if (args.organizationId !== undefined) {
    const organization = await getOrganizationById(ctx, args.organizationId);
    if (!organization) throw new ConvexError("Organization not found");
  }

  if (cursor.phase === undefined) {
    cursor.phase = "organizations";
  }

  while (!stopped && cursor.phase === "organizations") {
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
          budget.pagesRemaining -= 1;
          const orgLimit = Math.min(
            options.limit,
            MAX_ACTIVE_ORGANIZATIONS_LIST,
          );
          const scan = await listActiveOrganizations(ctx, {
            limit: orgLimit,
            ...(cursor.organizationsCursor !== undefined
              ? { cursor: cursor.organizationsCursor }
              : {}),
          });
          if (scan.truncated) {
            markTruncated(report, "organizations");
            if (scan.nextCursor === undefined) {
              throw new Error(
                "Reconciliation organization pagination missing cursor",
              );
            }
            cursor.organizationsCursor = scan.nextCursor;
            delete cursor.organizationsDone;
          } else {
            cursor.organizationsDone = true;
            delete cursor.organizationsCursor;
          }
          cursor.organizationQueue = scan.organizations.map(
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
    if (organizationId === undefined) break;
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
      await ctx.scheduler.runAfter(0, runReconciliationRef, {
        ...(args.organizationId !== undefined
          ? { organizationId: args.organizationId }
          : {}),
        now: options.now,
        fix: true,
        limit: options.limit,
        cursor: report.nextCursor,
      });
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
