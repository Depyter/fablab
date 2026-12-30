// Periodic reconciliation: bounded cursor pages within Convex's 16 MiB / 32k-doc limits.
import { ConvexError } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id, TableNames } from "../_generated/dataModel";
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
import { assertEpochMs, resolveScanLimit } from "../lib/invariants";
import {
  decodeEnvelopeCursor,
  decodeJsonCursorObject,
  encodeEnvelopeCursor,
} from "../lib/pagination";
import {
  DOCUMENT_READ_OVERHEAD_BYTES,
  estimateDocumentReadBytes,
  estimateRowsReadBytes,
} from "../lib/readBudget";
import { truncateUtf16SafeWithSuffix } from "../lib/text";
import { hasDueNotifications, hasDueReminders } from "../notify/service";
import { listDueDomainEventIdsService } from "../outbox/service";
import { hasDueWebhookDeliveries } from "../webhooks/service";
export const DEFAULT_RECONCILIATION_LIMIT = 500;
export const MAX_RECONCILIATION_LIMIT = 500;
export const MAX_RECONCILIATION_PAGES_PER_RUN = 25;
export const MAX_RECONCILIATION_MATERIAL_PAGE_SIZE = 50;
export const MAX_RECONCILIATION_OCCURRENCE_PAGE_SIZE = 50;
export const MAX_RECONCILIATION_BOOKING_PAGE_SIZE = 50;
export const MAX_RECONCILIATION_CLAIMS_PAGE_SIZE = 50;
export const MAX_RECONCILIATION_DOC_READS_PER_RUN = 16_000;
export const MAX_RECONCILIATION_READ_BYTES_PER_RUN = 14 * 1024 * 1024;
const MAX_DOC_BYTES = 1 * 1024 * 1024 + DOCUMENT_READ_OVERHEAD_BYTES;
const NESTED_ROW_BYTES = 2_048;
const PAY_KIND = "reconciliation.payments.v1";
const MAX_MATERIAL_ITEM_READS = MAX_STOCK_MOVEMENT_SCAN + 2;
const CLAIMS_READ_RESERVE_PER_ROW = 5;
const MAX_REG_BYTES = 64 * 1024;
const MAX_SEAT_CHUNK_ROWS = 200;
const CLAIMS_DOCS_PER_CLAIM = 3;
const MAX_ERRORS = 100;
const MAX_ERROR_MESSAGE_LENGTH = 300;
const MAX_TRUNCATED_SCANS = 50;
const MAT_KIND = "reconciliation.materials.v1";
const OCC_KIND = "reconciliation.occurrences.v1";
const UNSCOPED_KEY = "\u0000unscoped";
export type ReconciliationStage = "materials" | "occurrences" | "bookings";
export interface ReconciliationCursor {
  phase?: "organizations" | "claims";
  organizationsCursor?: string;
  organizationsDone?: boolean;
  organizationQueue?: Array<Id<"organizations">>;
  organizationId?: Id<"organizations">;
  stages?: ReconciliationStage[];
  stageCursor?: string;
  bookingQueue?: Array<Id<"bookings">>;
  paymentBookingId?: Id<"bookings">;
  paymentCursor?: string;
  paymentSum?: number;
  paymentSnapshotTotalPaid?: number;
  claimsCursor?: string;
}
export interface RunReconciliationArgs {
  organizationId?: Id<"organizations">;
  now?: number;
  fix?: boolean;
  limit?: number;
  cursor?: ReconciliationCursor;
}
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
  orphanClaimsDetected: number;
  claimsAdopted: number;
  claimsDeduped: number;
  claimsRecordsUpdated: number;
  claimsDrift: number;
  claimsLivenessUnknown: number;
  truncated: boolean;
  truncatedScans: string[];
  errors: string[];
  auditsWritten: number;
  hasMore: boolean;
  nextCursor?: ReconciliationCursor;
}
type Report = ReconciliationReport;
type Cursor = ReconciliationCursor;
type Opts = { fix: boolean; limit: number; now: number };
type Bud = { pages: number; reads: number; bytes: number };
type Snap = { bytes: number; docs: number };
type Claims = { unknown: number; errors: string[]; byOrg: Map<string, number> };
type Chunk<Row> = {
  rows: Array<Row>;
  truncated: boolean;
  nextCursor?: string;
  rawScanned?: number;
  rawBytes?: number;
};
type PageRows<Row> = {
  rows: Array<Row>;
  cursor?: string;
  truncated: boolean;
  exhausted: boolean;
};
type Outcome =
  | { status: "done" }
  | { status: "continue"; nextCursor: string }
  | { status: "deferred" };
type ExpectedKind = "stock" | "seat" | "paid";
type MatState = { queue: Array<Id<"catalogMaterials">>; pageCursor?: string };
type OccState = {
  queue: Array<Id<"occurrences">>;
  pageCursor?: string;
  seatOccurrenceId?: Id<"occurrences">;
  seatStatusIndex?: number;
  seatCursor?: string;
  seatCount?: number;
  seatSnapshotRegisteredCount?: number;
};
type ClaimCounts = Pick<
  ReconcileFileClaimsResult,
  | "adopted"
  | "deduped"
  | "removedDeadEntities"
  | "removedInvalid"
  | "removedOrphaned"
  | "recordsUpdated"
>;
const canR = (b: Bud, n: number): boolean => b.reads >= n;
const canB = (b: Bud, n: number): boolean => b.bytes >= n;
const spendR = (b: Bud, n: number): void => {
  if (n > 0) b.reads = Math.max(0, b.reads - n);
};
const spendB = (b: Bud, n: number): void => {
  if (n > 0) b.bytes = Math.max(0, b.bytes - n);
};
function maxRows(b: Bud, max: number): number {
  const fit = Math.floor(b.bytes / MAX_DOC_BYTES) - 1;
  return fit < 1 ? 0 : Math.min(max, fit);
}
async function snap(ctx: MutationCtx): Promise<Snap | null> {
  try {
    const m = await ctx.meta.getTransactionMetrics();
    return { bytes: m.bytesRead.used, docs: m.documentsRead.used };
  } catch {
    return null;
  }
}
async function delta(
  ctx: MutationCtx,
  before: Snap | null,
): Promise<Snap | null> {
  const after = await snap(ctx);
  if (before === null || after === null) return null;
  return {
    bytes: Math.max(0, after.bytes - before.bytes),
    docs: Math.max(0, after.docs - before.docs),
  };
}
async function settleRead(
  ctx: MutationCtx,
  before: Snap | null,
  b: Bud,
  reads: number,
  bytes: number,
  unmeasured: number,
): Promise<void> {
  const d = await delta(ctx, before);
  spendR(b, d === null ? reads : Math.max(reads, d.docs));
  spendB(b, d === null ? unmeasured : Math.max(bytes, d.bytes));
}
async function chargeBytes(
  ctx: MutationCtx,
  before: Snap | null,
  b: Bud,
  rows: number,
  bytes?: number,
): Promise<void> {
  const d = await delta(ctx, before);
  spendB(
    b,
    d === null
      ? (bytes ?? rows * NESTED_ROW_BYTES)
      : Math.max(bytes ?? 0, d.bytes),
  );
}
async function fetchChunk<Row>(
  ctx: MutationCtx,
  b: Bud,
  limit: number,
  fetch: (limit: number) => Promise<Chunk<Row>>,
): Promise<Chunk<Row> | null> {
  if (
    limit < 1 ||
    !canR(b, limit + 1) ||
    !canB(b, (limit + 1) * MAX_DOC_BYTES)
  ) {
    return null;
  }
  const before = await snap(ctx);
  try {
    const c = await fetch(limit);
    const bytes = c.rawBytes ?? estimateRowsReadBytes(c.rows);
    await settleRead(
      ctx,
      before,
      b,
      c.rawScanned ?? c.rows.length + (c.truncated ? 1 : 0),
      bytes,
      c.rawBytes ?? bytes + (c.truncated ? MAX_DOC_BYTES : 0),
    );
    return c;
  } catch (error) {
    await settleRead(ctx, before, b, limit + 1, 0, 0);
    throw error;
  }
}
async function fetchRows<Row>(
  ctx: MutationCtx,
  b: Bud,
  args: {
    limit: number;
    cursor?: string;
    fetch: (a: { limit: number; cursor?: string }) => Promise<Chunk<Row>>;
  },
): Promise<PageRows<Row>> {
  const rows: Array<Row> = [];
  let cursor = args.cursor;
  let truncated = false;
  let exhausted = false;
  while (rows.length < args.limit) {
    const lim = maxRows(b, args.limit - rows.length);
    if (lim < 1 || !canR(b, lim + 1)) {
      exhausted = true;
      break;
    }
    const c = await fetchChunk(ctx, b, lim, (l) =>
      args.fetch({ limit: l, ...(cursor !== undefined ? { cursor } : {}) }),
    );
    if (c === null) {
      exhausted = true;
      break;
    }
    rows.push(...c.rows);
    if (!c.truncated) {
      cursor = undefined;
      truncated = false;
      break;
    }
    if (c.nextCursor === undefined) {
      throw new ConvexError("Pagination missing next cursor");
    }
    cursor = c.nextCursor;
    truncated = true;
  }
  return {
    rows,
    ...(cursor !== undefined ? { cursor } : {}),
    truncated,
    exhausted,
  };
}
const optStr = (
  r: Record<string, unknown>,
  key: string,
  invalid: () => Error,
): string | undefined => {
  const v = r[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string") throw invalid();
  return v;
};
const optInt = (
  r: Record<string, unknown>,
  key: string,
  invalid: () => Error,
  max: number = Number.MAX_SAFE_INTEGER,
): number | undefined => {
  const v = r[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0 || v > max) {
    throw invalid();
  }
  return v;
};
function decodeQueue<TableName extends TableNames>(
  ctx: Pick<MutationCtx, "db">,
  raw: string | undefined,
  kind: string,
  label: string,
  table: TableName,
): {
  q: Array<Id<TableName>>;
  pc?: string;
  rec?: Record<string, unknown>;
} {
  if (raw === undefined) return { q: [] };
  const rec = decodeEnvelopeCursor(raw, kind);
  if (rec === null) return { q: [], pc: raw };
  const invalid = () => new ConvexError(`Invalid ${label} stage cursor`);
  if (!Array.isArray(rec.queue)) throw invalid();
  const q: Array<Id<TableName>> = [];
  for (const v of rec.queue) {
    if (typeof v !== "string") throw invalid();
    const id = ctx.db.normalizeId(table, v);
    if (id === null) throw invalid();
    q.push(id);
  }
  return { q, pc: optStr(rec, "pageCursor", invalid), rec };
}
const encodeQueue = (
  kind: string,
  q: ReadonlyArray<string>,
  pc?: string,
): string => encodeEnvelopeCursor(kind, { queue: [...q], pageCursor: pc });
function decodeOccurrenceCursor(
  ctx: Pick<MutationCtx, "db">,
  raw: string | undefined,
): OccState {
  const d = decodeQueue(ctx, raw, OCC_KIND, "occurrence", "occurrences");
  const state: OccState = { queue: d.q, pageCursor: d.pc };
  if (d.rec === undefined) return state;
  const invalid = () => new ConvexError("Invalid occurrence stage cursor");
  const rawSeat = optStr(d.rec, "seatOccurrenceId", invalid);
  if (rawSeat !== undefined) {
    const id = ctx.db.normalizeId("occurrences", rawSeat);
    if (id === null) throw invalid();
    state.seatOccurrenceId = id;
  }
  state.seatStatusIndex = optInt(
    d.rec,
    "seatStatusIndex",
    invalid,
    SEAT_HOLDING.length,
  );
  state.seatCursor = optStr(d.rec, "seatCursor", invalid);
  state.seatCount = optInt(d.rec, "seatCount", invalid);
  state.seatSnapshotRegisteredCount = optInt(
    d.rec,
    "seatSnapshotRegisteredCount",
    invalid,
  );
  return state;
}
const encodeOccurrenceCursor = (s: OccState): string =>
  encodeEnvelopeCursor(OCC_KIND, { ...s, queue: [...s.queue] });
function decodePaymentCursor(raw: string | undefined): {
  cursor?: string;
  reverify: boolean;
} {
  if (raw === undefined) return { reverify: false };
  let rec: Record<string, unknown>;
  try {
    rec = decodeJsonCursorObject(raw, "Invalid reconciliation payment cursor");
  } catch {
    return { cursor: raw, reverify: false };
  }
  if (rec.kind !== PAY_KIND) return { cursor: raw, reverify: false };
  const invalid = () =>
    new ConvexError("Invalid reconciliation payment cursor");
  const cursor = optStr(rec, "cursor", invalid);
  const reverify = rec.reverify;
  if (reverify !== undefined && typeof reverify !== "boolean") throw invalid();
  return { cursor, reverify: reverify === true };
}
const encodePaymentCursor = (
  cursor: string | undefined,
  reverify: boolean,
): string | undefined =>
  !reverify
    ? cursor
    : encodeEnvelopeCursor(PAY_KIND, { cursor, reverify: true });
function emptyReport(): Report {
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
const errMsg = (error: unknown): string =>
  truncateUtf16SafeWithSuffix(
    error instanceof Error ? error.message : String(error),
    MAX_ERROR_MESSAGE_LENGTH,
    "...",
  );
const ACTION = { stock: "stock", seat: "seats", paid: "paid" } as const;
const labelOf = (kind: ExpectedKind): string =>
  kind === "stock" ? "material" : kind === "seat" ? "occurrence" : "booking";
const targetOf = (kind: ExpectedKind): string =>
  kind === "stock" ? "catalogMaterial" : labelOf(kind);
function markTruncated(rep: Report, scan: string): void {
  rep.truncated = true;
  if (
    rep.truncatedScans.length < MAX_TRUNCATED_SCANS &&
    !rep.truncatedScans.includes(scan)
  ) {
    rep.truncatedScans.push(scan);
  }
}
function addError(rep: Report, message: string): void {
  if (rep.errors.length < MAX_ERRORS) rep.errors.push(message);
  else markTruncated(rep, "errors");
}
async function recordAudit(
  ctx: Pick<MutationCtx, "db">,
  rep: Report,
  record: {
    organizationId?: Id<"organizations">;
    action: string;
    targetType: string;
    targetId: string;
    details?: string;
  },
): Promise<void> {
  await writeAudit(ctx, record);
  rep.auditsWritten += 1;
}
async function auditTarget(
  ctx: Pick<MutationCtx, "db">,
  rep: Report,
  opts: Opts,
  kind: ExpectedKind,
  orgId: Id<"organizations">,
  targetId: string,
  repaired: boolean,
  details: string,
): Promise<void> {
  if (!opts.fix) return;
  await recordAudit(ctx, rep, {
    organizationId: orgId,
    action: `reconciliation.${ACTION[kind]}${repaired ? "Repaired" : "Unresolved"}`,
    targetType: targetOf(kind),
    targetId,
    details,
  });
}
async function settleExpected(
  ctx: Pick<MutationCtx, "db">,
  rep: Report,
  opts: Opts,
  kind: ExpectedKind,
  orgId: Id<"organizations">,
  targetId: string,
  actual: number,
  expected: number,
  label: string,
  repair: () => Promise<{ repaired: boolean }>,
): Promise<void> {
  const driftKey = `${kind}Drift` as const;
  const unresolvedKey = `${kind}Unresolved` as const;
  const tag = labelOf(kind);
  const invalid = !Number.isSafeInteger(expected)
    ? `expected ${label} is not a safe integer`
    : expected < 0
      ? `expected ${label} is negative (${expected})`
      : null;
  if (invalid !== null) {
    rep[driftKey] += 1;
    rep[unresolvedKey] += 1;
    addError(rep, `${tag} ${targetId}: ${invalid}`);
    await auditTarget(
      ctx,
      rep,
      opts,
      kind,
      orgId,
      targetId,
      false,
      `${invalid} actual=${actual} at=${opts.now}`,
    );
    return;
  }
  if (actual === expected) return;
  rep[driftKey] += 1;
  if (!opts.fix) return;
  try {
    const r = await repair();
    if (!r.repaired) return;
    rep[`${ACTION[kind]}Repaired`] += 1;
    await auditTarget(
      ctx,
      rep,
      opts,
      kind,
      orgId,
      targetId,
      true,
      `actual=${actual} expected=${expected} at=${opts.now}`,
    );
  } catch (error) {
    const message = errMsg(error);
    rep[unresolvedKey] += 1;
    addError(rep, `${tag} ${targetId}: ${message}`);
    await auditTarget(
      ctx,
      rep,
      opts,
      kind,
      orgId,
      targetId,
      false,
      `${message} actual=${actual} expected=${expected} at=${opts.now}`,
    );
  }
}
async function recordFailure(
  ctx: Pick<MutationCtx, "db">,
  rep: Report,
  opts: Opts,
  kind: ExpectedKind,
  orgId: Id<"organizations">,
  targetId: string,
  error: unknown,
  truncScan?: string,
  truncMatch?: string,
): Promise<void> {
  const message = errMsg(error);
  rep[`${kind}Drift`] += 1;
  rep[`${kind}Unresolved`] += 1;
  if (truncScan !== undefined && message.includes(truncMatch ?? "")) {
    markTruncated(rep, truncScan);
  }
  addError(rep, `${labelOf(kind)} ${targetId}: ${message}`);
  await auditTarget(
    ctx,
    rep,
    opts,
    kind,
    orgId,
    targetId,
    false,
    `unresolved ${message} at=${opts.now}`,
  );
}
function clearPayment(c: Cursor): void {
  delete c.paymentBookingId;
  delete c.paymentCursor;
  delete c.paymentSum;
  delete c.paymentSnapshotTotalPaid;
}
function clearOrg(c: Cursor): void {
  delete c.organizationId;
  delete c.stages;
  delete c.stageCursor;
  delete c.bookingQueue;
  clearPayment(c);
}
function cloneCursor(c: Cursor | undefined): Cursor {
  if (c === undefined) return {};
  return {
    ...c,
    ...(c.organizationQueue && {
      organizationQueue: [...c.organizationQueue],
    }),
    ...(c.stages && { stages: [...c.stages] }),
    ...(c.bookingQueue && { bookingQueue: [...c.bookingQueue] }),
  };
}
const cursorPending = (c: Cursor): boolean =>
  Object.values(c).some(
    (v) => v !== undefined && (!Array.isArray(v) || v.length > 0),
  );
async function loadQueue<Row extends { _id: string }>(
  ctx: MutationCtx,
  rep: Report,
  b: Bud,
  state: { queue: Array<Row["_id"]>; pageCursor?: string },
  args: {
    limit: number;
    marker: string;
    fetch: (a: { limit: number; cursor?: string }) => Promise<Chunk<Row>>;
    encode: (q: Array<Row["_id"]>, pc?: string) => string;
  },
): Promise<{ map: Map<Row["_id"], Row>; outcome?: Outcome }> {
  const fetched = await fetchRows(ctx, b, {
    limit: args.limit,
    ...(state.pageCursor !== undefined ? { cursor: state.pageCursor } : {}),
    fetch: args.fetch,
  });
  if (fetched.exhausted) markTruncated(rep, "workBudget");
  if (fetched.truncated) markTruncated(rep, args.marker);
  state.pageCursor = fetched.cursor;
  state.queue = fetched.rows.map((r) => r._id);
  const map = new Map<Row["_id"], Row>(
    fetched.rows.map((r) => [r._id, r] as const),
  );
  if (state.queue.length > 0) return { map };
  if (fetched.exhausted) return { map, outcome: { status: "deferred" } };
  if (state.pageCursor !== undefined) {
    return {
      map,
      outcome: {
        status: "continue",
        nextCursor: args.encode([], state.pageCursor),
      },
    };
  }
  return { map, outcome: { status: "done" } };
}
async function reconcileMaterialsPage(
  ctx: MutationCtx,
  orgId: Id<"organizations">,
  rep: Report,
  opts: Opts,
  rawCursor: string | undefined,
  b: Bud,
): Promise<Outcome> {
  const decoded = decodeQueue(
    ctx,
    rawCursor,
    MAT_KIND,
    "material",
    "catalogMaterials",
  );
  const state: MatState = { queue: decoded.q, pageCursor: decoded.pc };
  let map = new Map<Id<"catalogMaterials">, Doc<"catalogMaterials">>();
  if (state.queue.length === 0) {
    const limit = Math.min(opts.limit, MAX_RECONCILIATION_MATERIAL_PAGE_SIZE);
    if (!canR(b, limit + 1 + MAX_MATERIAL_ITEM_READS)) {
      markTruncated(rep, "workBudget");
      return { status: "deferred" };
    }
    const loaded = await loadQueue<Doc<"catalogMaterials">>(
      ctx,
      rep,
      b,
      state,
      {
        limit,
        marker: "materials",
        fetch: ({ limit: l, cursor }) =>
          listMaterialDocsPage(ctx, {
            organizationId: orgId,
            limit: l,
            ...(cursor !== undefined ? { cursor } : {}),
          }),
        encode: (q, pc) => encodeQueue(MAT_KIND, q, pc),
      },
    );
    map = loaded.map;
    if (loaded.outcome !== undefined) return loaded.outcome;
  }
  while (state.queue.length > 0) {
    if (!canR(b, MAX_MATERIAL_ITEM_READS) || !canB(b, MAX_DOC_BYTES)) {
      markTruncated(rep, "workBudget");
      return {
        status: "continue",
        nextCursor: encodeQueue(MAT_KIND, state.queue, state.pageCursor),
      };
    }
    const id = state.queue.shift();
    if (id === undefined) continue;
    let mat = map.get(id);
    if (mat === undefined) {
      const before = await snap(ctx);
      const loaded = await getMaterialById(ctx, {
        organizationId: orgId,
        materialId: id,
      });
      await settleRead(
        ctx,
        before,
        b,
        1,
        loaded !== null ? estimateDocumentReadBytes(loaded) : 0,
        loaded !== null ? MAX_DOC_BYTES : 0,
      );
      if (loaded === null) continue;
      mat = loaded;
    }
    rep.materialsChecked += 1;
    let scanned = 0;
    let expected: number;
    const before = await snap(ctx);
    try {
      const stats = await sumStockMovementsForMaterialWithStats(ctx, {
        materialId: mat._id,
        organizationId: orgId,
        onScanned: (n) => {
          scanned += n;
          spendR(b, n);
        },
      });
      expected = stats.total;
    } catch (error) {
      await chargeBytes(ctx, before, b, scanned);
      await recordFailure(
        ctx,
        rep,
        opts,
        "stock",
        orgId,
        mat._id,
        error,
        "stockLedger",
        "Too many stock movements",
      );
      continue;
    }
    await chargeBytes(ctx, before, b, scanned);
    await settleExpected(
      ctx,
      rep,
      opts,
      "stock",
      orgId,
      mat._id,
      mat.currentStockMilli,
      expected,
      "stock",
      () =>
        repairMaterialStockCache(ctx, {
          organizationId: orgId,
          materialId: mat._id,
          expectedStockMilli: expected,
        }),
    );
  }
  if (state.pageCursor !== undefined) {
    return {
      status: "continue",
      nextCursor: encodeQueue(MAT_KIND, [], state.pageCursor),
    };
  }
  return { status: "done" };
}
type SeatOutcome = {
  status: "complete" | "paused" | "error";
  index: number;
  cursor?: string;
  count: number;
  error?: unknown;
};
async function scanSeats(
  ctx: MutationCtx,
  b: Bud,
  occurrenceId: Id<"occurrences">,
  initial: { index: number; cursor?: string; count: number },
): Promise<SeatOutcome> {
  let index = initial.index;
  let cursor = initial.cursor;
  let count = initial.count;
  try {
    while (index < SEAT_HOLDING.length) {
      const fit = Math.floor(b.bytes / MAX_REG_BYTES) - 1;
      if (fit < 1 || !canR(b, 1)) {
        return { status: "paused", index, cursor, count };
      }
      const status = SEAT_HOLDING[index];
      if (status === undefined) break;
      const limit = Math.min(fit, MAX_SEAT_CHUNK_ROWS);
      const before = await snap(ctx);
      const page = await listRegistrationDocsPageByOccurrenceStatus(ctx, {
        occurrenceId,
        status,
        limit,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      const bytes =
        estimateRowsReadBytes(page.rows) +
        (page.truncated ? NESTED_ROW_BYTES : 0);
      await settleRead(
        ctx,
        before,
        b,
        Math.max(1, page.rows.length + (page.truncated ? 1 : 0)),
        bytes,
        bytes,
      );
      count += page.rows.length;
      if (!page.truncated) {
        index += 1;
        cursor = undefined;
        continue;
      }
      if (page.nextCursor === undefined) {
        throw new ConvexError("Registration pagination missing next cursor");
      }
      cursor = page.nextCursor;
    }
  } catch (error) {
    return { status: "error", index, cursor, count, error };
  }
  if (index < SEAT_HOLDING.length) {
    return { status: "paused", index, cursor, count };
  }
  return { status: "complete", index, cursor, count };
}
async function reconcileOccurrencesPage(
  ctx: MutationCtx,
  orgId: Id<"organizations">,
  rep: Report,
  opts: Opts,
  rawCursor: string | undefined,
  b: Bud,
): Promise<Outcome> {
  const state = decodeOccurrenceCursor(ctx, rawCursor);
  let map = new Map<Id<"occurrences">, Doc<"occurrences">>();
  const clearSeat = (): void => {
    delete state.seatOccurrenceId;
    delete state.seatStatusIndex;
    delete state.seatCursor;
    delete state.seatCount;
    delete state.seatSnapshotRegisteredCount;
  };
  if (state.queue.length === 0) {
    const limit = Math.min(opts.limit, MAX_RECONCILIATION_OCCURRENCE_PAGE_SIZE);
    if (!canR(b, 1) || !canB(b, MAX_DOC_BYTES)) {
      markTruncated(rep, "workBudget");
      return { status: "deferred" };
    }
    const loaded = await loadQueue<Doc<"occurrences">>(ctx, rep, b, state, {
      limit,
      marker: "occurrences",
      fetch: ({ limit: l, cursor }) =>
        listOccurrenceDocsByOrgWindow(ctx, {
          organizationId: orgId,
          limit: l,
          ...(cursor !== undefined ? { cursor } : {}),
        }),
      encode: (q, pc) => encodeOccurrenceCursor({ queue: q, pageCursor: pc }),
    });
    map = loaded.map;
    if (loaded.outcome !== undefined) return loaded.outcome;
  }
  const pause = (
    occurrenceId: Id<"occurrences">,
    o: { index: number; cursor?: string; count: number },
    snapshot?: number,
  ): Outcome => {
    state.seatOccurrenceId = occurrenceId;
    state.seatStatusIndex = o.index;
    state.seatCursor = o.cursor;
    state.seatCount = o.count;
    if (snapshot === undefined) delete state.seatSnapshotRegisteredCount;
    else state.seatSnapshotRegisteredCount = snapshot;
    markTruncated(rep, "workBudget");
    return { status: "continue", nextCursor: encodeOccurrenceCursor(state) };
  };
  while (state.queue.length > 0) {
    const occurrenceId = state.queue[0];
    if (occurrenceId === undefined) {
      state.queue.shift();
      continue;
    }
    const resuming = state.seatOccurrenceId === occurrenceId;
    const seat = {
      index: resuming
        ? Math.min(state.seatStatusIndex ?? 0, SEAT_HOLDING.length)
        : 0,
      cursor: resuming ? state.seatCursor : undefined,
      count: resuming ? (state.seatCount ?? 0) : 0,
    };
    let snapshot = resuming ? state.seatSnapshotRegisteredCount : undefined;
    let occ = map.get(occurrenceId);
    if (occ === undefined) {
      if (!canR(b, 1) || !canB(b, MAX_DOC_BYTES)) {
        return pause(occurrenceId, seat);
      }
      const before = await snap(ctx);
      const loaded = await getOccurrenceById(ctx, {
        organizationId: orgId,
        occurrenceId,
      });
      await settleRead(
        ctx,
        before,
        b,
        1,
        loaded !== null ? estimateDocumentReadBytes(loaded) : 0,
        loaded !== null ? MAX_DOC_BYTES : 0,
      );
      if (loaded === null) {
        clearSeat();
        state.queue.shift();
        continue;
      }
      occ = loaded;
    }
    if (
      resuming &&
      snapshot !== undefined &&
      occ.registeredCount !== snapshot
    ) {
      clearSeat();
      map.set(occurrenceId, occ);
      continue;
    }
    if (!resuming || snapshot === undefined) snapshot = occ.registeredCount;
    const outcome = await scanSeats(ctx, b, occurrenceId, seat);
    if (outcome.status === "paused") {
      return pause(occurrenceId, outcome, snapshot);
    }
    if (outcome.status === "error") {
      rep.occurrencesChecked += 1;
      await recordFailure(
        ctx,
        rep,
        opts,
        "seat",
        orgId,
        occurrenceId,
        outcome.error,
        "registrations",
        "Too many registrations",
      );
      clearSeat();
      state.queue.shift();
      continue;
    }
    clearSeat();
    rep.occurrencesChecked += 1;
    const expected = outcome.count;
    await settleExpected(
      ctx,
      rep,
      opts,
      "seat",
      orgId,
      occurrenceId,
      occ.registeredCount,
      expected,
      "seat count",
      () =>
        repairOccurrenceRegisteredCount(ctx, {
          organizationId: orgId,
          occurrenceId,
          expectedRegisteredCount: expected,
        }),
    );
    state.queue.shift();
  }
  if (state.pageCursor !== undefined) {
    return { status: "continue", nextCursor: encodeOccurrenceCursor(state) };
  }
  return { status: "done" };
}
function persistPayment(
  c: Cursor,
  bookingId: Id<"bookings">,
  snapshotTotal: number,
  cursor: string | undefined,
  sum: number,
  reverify: boolean,
): void {
  c.paymentBookingId = bookingId;
  const encoded = encodePaymentCursor(cursor, reverify);
  if (encoded !== undefined) c.paymentCursor = encoded;
  else delete c.paymentCursor;
  c.paymentSum = sum;
  c.paymentSnapshotTotalPaid = snapshotTotal;
}
type PayResult = {
  status: "complete" | "paused" | "error";
  cursor?: string;
  sum: number;
  reverify: boolean;
  error?: unknown;
};
async function scanPayments(
  ctx: MutationCtx,
  b: Bud,
  opts: Opts,
  orgId: Id<"organizations">,
  bookingId: Id<"bookings">,
  initial: { cursor?: string; sum: number; reverify: boolean },
): Promise<PayResult> {
  const limit = Math.min(opts.limit, MAX_RECONCILIATION_BOOKING_PAGE_SIZE);
  let cursor = initial.cursor;
  let sum = initial.sum;
  const reverify = initial.reverify;
  let consumed = 0;
  const paused = (): PayResult => ({
    status: "paused",
    cursor,
    sum,
    reverify,
  });
  const failed = (error: unknown): PayResult => ({
    status: "error",
    error,
    cursor,
    sum,
    reverify,
  });
  for (;;) {
    if (consumed === 0 && b.pages <= 0) return paused();
    const lim = maxRows(b, limit - consumed);
    if (lim < 1 || !canR(b, lim + 1)) return paused();
    if (consumed === 0) b.pages -= 1;
    try {
      const page = await fetchChunk(ctx, b, lim, (l) =>
        listPaymentDocsPageByBookingWithStats(ctx, {
          organizationId: orgId,
          bookingId,
          limit: l,
          ...(cursor !== undefined ? { cursor } : {}),
        }),
      );
      if (page === null) return paused();
      sum += sumRecordedPayments(page.rows);
      if (!page.truncated) return { status: "complete", sum, reverify };
      if (page.nextCursor === undefined) {
        return failed(
          new ConvexError("Payment pagination missing next cursor"),
        );
      }
      cursor = page.nextCursor;
      consumed += lim;
      if (consumed >= limit) consumed = 0;
    } catch (error) {
      return failed(error);
    }
  }
}
async function reconcileBookingsPage(
  ctx: MutationCtx,
  orgId: Id<"organizations">,
  rep: Report,
  opts: Opts,
  c: Cursor,
  b: Bud,
): Promise<Outcome> {
  if (
    c.paymentBookingId === undefined &&
    (c.bookingQueue === undefined || c.bookingQueue.length === 0)
  ) {
    if (b.pages <= 0) {
      markTruncated(rep, "workBudget");
      return { status: "deferred" };
    }
    const limit = Math.min(opts.limit, MAX_RECONCILIATION_BOOKING_PAGE_SIZE);
    const first = maxRows(b, limit);
    if (first < 1 || !canR(b, first + 1)) {
      markTruncated(rep, "workBudget");
      return { status: "deferred" };
    }
    b.pages -= 1;
    const fetched = await fetchRows(ctx, b, {
      limit,
      ...(c.stageCursor !== undefined ? { cursor: c.stageCursor } : {}),
      fetch: ({ limit: l, cursor }) =>
        listBookingDocsByOrgWithStats(ctx, {
          organizationId: orgId,
          limit: l,
          ...(cursor !== undefined ? { cursor } : {}),
        }),
    });
    if (fetched.exhausted) markTruncated(rep, "workBudget");
    if (fetched.truncated) {
      markTruncated(rep, "bookings");
      if (fetched.cursor === undefined) {
        throw new Error("Reconciliation bookings pagination missing cursor");
      }
      c.stageCursor = fetched.cursor;
    } else {
      delete c.stageCursor;
    }
    c.bookingQueue = fetched.rows.map((r) => r._id);
    if (c.bookingQueue.length === 0) {
      delete c.bookingQueue;
      if (c.stageCursor !== undefined) {
        return { status: "continue", nextCursor: c.stageCursor };
      }
      return fetched.exhausted ? { status: "deferred" } : { status: "done" };
    }
  }
  for (;;) {
    if (c.paymentBookingId === undefined) {
      const queue = c.bookingQueue;
      if (queue === undefined || queue.length === 0) {
        delete c.bookingQueue;
        break;
      }
      if (!canR(b, 1) || !canB(b, MAX_DOC_BYTES)) {
        markTruncated(rep, "workBudget");
        return { status: "deferred" };
      }
      const next = queue.shift();
      if (next === undefined) break;
      if (queue.length === 0) delete c.bookingQueue;
      c.paymentBookingId = next;
      delete c.paymentCursor;
      c.paymentSum = 0;
      delete c.paymentSnapshotTotalPaid;
    }
    const bookingId = c.paymentBookingId;
    if (!canR(b, 1) || !canB(b, MAX_DOC_BYTES)) {
      markTruncated(rep, "workBudget");
      return { status: "deferred" };
    }
    const before = await snap(ctx);
    let booking: Doc<"bookings"> | null;
    try {
      booking = await getBookingById(ctx, { bookingId, organizationId: orgId });
    } catch (error) {
      await settleRead(ctx, before, b, 1, 0, 0);
      throw error;
    }
    await settleRead(
      ctx,
      before,
      b,
      1,
      booking !== null ? estimateDocumentReadBytes(booking) : 0,
      booking !== null ? MAX_DOC_BYTES : 0,
    );
    if (!booking) {
      clearPayment(c);
      continue;
    }
    const decoded = decodePaymentCursor(c.paymentCursor);
    let cursor = decoded.cursor;
    let reverify = decoded.reverify;
    let sum = c.paymentSum ?? 0;
    let continued = c.paymentCursor !== undefined;
    if (c.paymentSnapshotTotalPaid === undefined) {
      c.paymentSnapshotTotalPaid = booking.totalPaidCents;
    } else if (
      continued &&
      c.paymentSnapshotTotalPaid !== booking.totalPaidCents
    ) {
      // Live payment mutation between chunks: discard stale partial sum.
      delete c.paymentCursor;
      delete c.paymentSum;
      cursor = undefined;
      sum = 0;
      c.paymentSnapshotTotalPaid = booking.totalPaidCents;
      continued = false;
      reverify = false;
    }
    for (;;) {
      const outcome = await scanPayments(ctx, b, opts, orgId, bookingId, {
        cursor,
        sum,
        reverify,
      });
      if (outcome.status === "paused") {
        markTruncated(rep, "workBudget");
        persistPayment(
          c,
          bookingId,
          booking.totalPaidCents,
          outcome.cursor,
          outcome.sum,
          outcome.reverify,
        );
        return { status: "deferred" };
      }
      if (outcome.status === "error") {
        rep.bookingsChecked += 1;
        await recordFailure(
          ctx,
          rep,
          opts,
          "paid",
          orgId,
          bookingId,
          outcome.error,
        );
        clearPayment(c);
        break;
      }
      const actual = booking.totalPaidCents;
      if (!outcome.reverify && continued && actual !== outcome.sum) {
        // Never trust a sum accumulated across transactions; re-verify.
        cursor = undefined;
        sum = 0;
        reverify = true;
        continued = false;
        delete c.paymentCursor;
        delete c.paymentSum;
        continue;
      }
      rep.bookingsChecked += 1;
      const expected = outcome.sum;
      await settleExpected(
        ctx,
        rep,
        opts,
        "paid",
        orgId,
        bookingId,
        actual,
        expected,
        "paid total",
        () =>
          repairBookingTotalPaidCents(ctx, {
            organizationId: orgId,
            bookingId,
            expectedTotalPaidCents: expected,
          }),
      );
      clearPayment(c);
      break;
    }
  }
  if (c.stageCursor !== undefined) {
    markTruncated(rep, "bookings");
    return { status: "continue", nextCursor: c.stageCursor };
  }
  return { status: "done" };
}
function claimUnknown(
  state: Claims,
  claim: FileClaimLivenessTarget,
  error?: unknown,
): true {
  state.unknown += 1;
  const key = claim.organizationId ?? UNSCOPED_KEY;
  state.byOrg.set(key, (state.byOrg.get(key) ?? 0) + 1);
  if (error !== undefined) {
    state.errors.push(
      `claim ${claim._id} (${claim.claimedByType}): ${errMsg(error)}`,
    );
  }
  return true;
}
async function isClaimEntityAlive(
  ctx: MutationCtx,
  claim: FileClaimLivenessTarget,
  state: Claims,
): Promise<boolean> {
  const unknown = (): true => claimUnknown(state, claim);
  const org = claim.organizationId;
  const byId = claim.claimedById;
  try {
    switch (claim.claimedByType) {
      case "eventType": {
        if (!org) return unknown();
        const id = ctx.db.normalizeId("eventTypes", byId);
        if (id === null) return false;
        return (
          (await getEventTypeById(ctx, {
            organizationId: org,
            eventTypeId: id,
          })) !== null
        );
      }
      case "catalogResource": {
        if (!org) return unknown();
        const id = ctx.db.normalizeId("catalogResources", byId);
        if (id === null) return false;
        return (
          (await getResourceById(ctx, {
            organizationId: org,
            resourceId: id,
          })) !== null
        );
      }
      case "catalogMaterial": {
        if (!org) return unknown();
        const id = ctx.db.normalizeId("catalogMaterials", byId);
        if (id === null) return false;
        return (
          (await getMaterialById(ctx, {
            organizationId: org,
            materialId: id,
          })) !== null
        );
      }
      case "booking": {
        const id = ctx.db.normalizeId("bookings", byId);
        if (id === null) return false;
        return (
          (await getBookingById(ctx, {
            bookingId: id,
            ...(org !== undefined ? { organizationId: org } : {}),
          })) !== null
        );
      }
      case "userProfile": {
        const id = ctx.db.normalizeId("userProfile", byId);
        if (id === null) return false;
        const profile = await getProfileById(ctx, id);
        return profile !== null && profile.accountDeletedAt === undefined;
      }
      case "commsMessage": {
        const id = ctx.db.normalizeId("commsMessages", byId);
        if (id === null) return false;
        const message = await getMessageInternal(ctx, { messageId: id });
        return (
          message !== null &&
          (org === undefined || message.organizationId === org)
        );
      }
      case "payment": {
        if (!org) return unknown();
        const id = ctx.db.normalizeId("payments", byId);
        if (id === null) return false;
        return (
          (await getPaymentById(ctx, {
            organizationId: org,
            paymentId: id,
          })) !== null
        );
      }
      default:
        return unknown();
    }
  } catch (error) {
    return claimUnknown(state, claim, error);
  }
}
const claimChanges = (c: ClaimCounts): number =>
  c.adopted +
  c.removedOrphaned +
  c.removedDeadEntities +
  c.removedInvalid +
  c.deduped +
  c.recordsUpdated;
async function recordClaimRepair(
  ctx: Pick<MutationCtx, "db">,
  rep: Report,
  opts: Opts,
  orgId: Id<"organizations"> | undefined,
  targetId: string,
  c: ClaimCounts,
  unknown: number,
): Promise<void> {
  await recordAudit(ctx, rep, {
    ...(orgId !== undefined ? { organizationId: orgId } : {}),
    action: "reconciliation.claimsRepaired",
    targetType: "fileClaims",
    targetId,
    details: `adopted=${c.adopted} deduped=${c.deduped} removedDead=${c.removedDeadEntities} removedInvalid=${c.removedInvalid} removedOrphaned=${c.removedOrphaned} recordsUpdated=${c.recordsUpdated} livenessUnknown=${unknown} at=${opts.now}`,
  });
}
async function reconcileClaimsChunk(
  ctx: MutationCtx,
  rep: Report,
  opts: Opts,
  targetOrg: Id<"organizations"> | undefined,
  rawCursor: string | undefined,
  b: Bud,
): Promise<{ nextCursor?: string; deferred?: boolean }> {
  const fit = Math.floor(
    (b.bytes - MAX_DOC_BYTES) / (CLAIMS_DOCS_PER_CLAIM * MAX_DOC_BYTES),
  );
  const limit = Math.min(
    opts.limit,
    MAX_RECONCILIATION_CLAIMS_PAGE_SIZE,
    Math.max(0, fit),
  );
  if (limit < 1) {
    markTruncated(rep, "workBudget");
    return { deferred: true };
  }
  const required = (limit + 1) * CLAIMS_READ_RESERVE_PER_ROW;
  const reserve = (limit * CLAIMS_DOCS_PER_CLAIM + 1) * MAX_DOC_BYTES;
  if (!canR(b, required) || !canB(b, reserve)) {
    markTruncated(rep, "workBudget");
    return { deferred: true };
  }
  spendR(b, required);
  const state: Claims = { unknown: 0, errors: [], byOrg: new Map() };
  const isEntityAlive = async (
    claim: FileClaimLivenessTarget,
  ): Promise<boolean> =>
    targetOrg !== undefined && claim.organizationId !== targetOrg
      ? true
      : await isClaimEntityAlive(ctx, claim, state);
  const settleBytes = async (before: Snap | null): Promise<void> => {
    const d = await delta(ctx, before);
    if (d === null) spendB(b, reserve);
    else {
      // required was pre-spent; charge any excess measured documents.
      spendR(b, Math.max(0, d.docs - required));
      spendB(b, d.bytes);
    }
  };
  let result: ReconcileFileClaimsResult;
  const before = await snap(ctx);
  try {
    result = await reconcileFileClaims(ctx, {
      isEntityAlive,
      ...(targetOrg !== undefined ? { organizationId: targetOrg } : {}),
      limit,
      ...(rawCursor !== undefined ? { cursor: rawCursor } : {}),
      fix: opts.fix,
      includeStats: true,
      includeOrgBreakdown: true,
    });
    await settleBytes(before);
  } catch (error) {
    await settleBytes(before);
    throw error;
  }
  for (const error of state.errors) addError(rep, error);
  rep.claimsLivenessUnknown += state.unknown;
  if (result.truncated) markTruncated(rep, "claims");
  rep.claimsChecked += result.scannedClaims ?? 0;
  const detected = result.detected;
  if (detected !== undefined) {
    const orphaned =
      detected.orphaned + detected.deadEntities + detected.invalid;
    rep.orphanClaimsDetected += orphaned;
    rep.claimsDrift +=
      orphaned +
      detected.duplicates +
      detected.adoptable +
      detected.recordsUpdated;
  }
  if (opts.fix) {
    rep.orphanClaimsReleased +=
      result.removedDeadEntities +
      result.removedOrphaned +
      result.removedInvalid;
    rep.claimsAdopted += result.adopted;
    rep.claimsDeduped += result.deduped;
    rep.claimsRecordsUpdated += result.recordsUpdated;
    const changed = claimChanges(result);
    if (targetOrg !== undefined) {
      if (changed > 0) {
        await recordClaimRepair(
          ctx,
          rep,
          opts,
          targetOrg,
          targetOrg,
          result,
          state.unknown,
        );
      }
    } else {
      const buckets = result.changesByOrg ?? [];
      if (buckets.length > 0) {
        for (const bucket of buckets) {
          const orgId = bucket.organizationId;
          await recordClaimRepair(
            ctx,
            rep,
            opts,
            orgId,
            orgId ?? "global",
            bucket,
            state.byOrg.get(orgId ?? UNSCOPED_KEY) ?? 0,
          );
        }
      } else if (changed > 0) {
        await recordClaimRepair(
          ctx,
          rep,
          opts,
          undefined,
          "global",
          result,
          state.unknown,
        );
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
const STAGES: ReadonlyArray<ReconciliationStage> = [
  "materials",
  "occurrences",
  "bookings",
];
function beginOrg(c: Cursor, orgId: Id<"organizations">, rep: Report): void {
  c.organizationId = orgId;
  c.stages = [...STAGES];
  delete c.stageCursor;
  delete c.bookingQueue;
  clearPayment(c);
  rep.organizationsChecked += 1;
}
async function runStage(
  ctx: MutationCtx,
  stage: ReconciliationStage,
  orgId: Id<"organizations">,
  rep: Report,
  opts: Opts,
  c: Cursor,
  b: Bud,
): Promise<Outcome> {
  if (stage === "bookings")
    return await reconcileBookingsPage(ctx, orgId, rep, opts, c, b);
  b.pages -= 1;
  return stage === "materials"
    ? await reconcileMaterialsPage(ctx, orgId, rep, opts, c.stageCursor, b)
    : await reconcileOccurrencesPage(ctx, orgId, rep, opts, c.stageCursor, b);
}
async function runOrgStages(
  ctx: MutationCtx,
  orgId: Id<"organizations">,
  rep: Report,
  opts: Opts,
  c: Cursor,
  b: Bud,
): Promise<"done" | "stopped"> {
  const stages = c.stages ?? [...STAGES];
  c.stages = stages;
  while (stages.length > 0) {
    const stage = stages[0];
    if (stage === undefined) break;
    if (b.pages <= 0) {
      markTruncated(rep, "workBudget");
      return "stopped";
    }
    const outcome = await runStage(ctx, stage, orgId, rep, opts, c, b);
    if (outcome.status === "continue") {
      c.stageCursor = outcome.nextCursor;
      return "stopped";
    }
    if (outcome.status === "deferred") return "stopped";
    delete c.stageCursor;
    stages.shift();
  }
  if (stages.length > 0) return "stopped";
  clearOrg(c);
  return "done";
}
async function loadOrgPage(
  ctx: MutationCtx,
  rep: Report,
  c: Cursor,
  opts: Opts,
  b: Bud,
): Promise<"loaded" | "stopped" | "claims"> {
  if (b.pages <= 0) {
    markTruncated(rep, "workBudget");
    return "stopped";
  }
  const limit = Math.min(opts.limit, MAX_ACTIVE_ORGANIZATIONS_LIST);
  const first = maxRows(b, limit);
  if (first < 1 || !canR(b, first + 1)) {
    markTruncated(rep, "workBudget");
    return "stopped";
  }
  b.pages -= 1;
  const fetched = await fetchRows(ctx, b, {
    limit,
    ...(c.organizationsCursor !== undefined
      ? { cursor: c.organizationsCursor }
      : {}),
    fetch: async ({ limit: l, cursor }) => {
      const scan = await listActiveOrganizations(ctx, {
        limit: l,
        ...(cursor !== undefined ? { cursor } : {}),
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
    markTruncated(rep, "organizations");
    if (fetched.cursor === undefined) {
      throw new Error("Reconciliation organization pagination missing cursor");
    }
    c.organizationsCursor = fetched.cursor;
    delete c.organizationsDone;
  } else {
    c.organizationsDone = true;
    delete c.organizationsCursor;
  }
  if (fetched.exhausted) markTruncated(rep, "workBudget");
  c.organizationQueue = fetched.rows.map((org) => org._id);
  if (c.organizationQueue.length === 0) {
    delete c.organizationQueue;
    if (c.organizationsDone === true) {
      c.phase = "claims";
      return "claims";
    }
    return "stopped";
  }
  return "loaded";
}
/** Run bounded, cursor-paginated reconciliation across active organizations. */
export async function runReconciliation(
  ctx: MutationCtx,
  args: RunReconciliationArgs = {},
): Promise<Report> {
  const opts: Opts = {
    fix: args.fix ?? true,
    limit: resolveScanLimit(args.limit, MAX_RECONCILIATION_LIMIT, {
      defaultLimit: DEFAULT_RECONCILIATION_LIMIT,
    }),
    now: args.now === undefined ? Date.now() : assertEpochMs(args.now),
  };
  const rep = emptyReport();
  const c = cloneCursor(args.cursor);
  const b: Bud = {
    pages: MAX_RECONCILIATION_PAGES_PER_RUN,
    reads: MAX_RECONCILIATION_DOC_READS_PER_RUN,
    bytes: MAX_RECONCILIATION_READ_BYTES_PER_RUN,
  };
  let stopped = false;
  if (args.organizationId !== undefined) {
    const before = await snap(ctx);
    const org = await getOrganizationById(ctx, args.organizationId);
    await settleRead(
      ctx,
      before,
      b,
      1,
      org !== null ? estimateDocumentReadBytes(org) : 0,
      org !== null ? MAX_DOC_BYTES : 0,
    );
    if (!org) throw new ConvexError("Organization not found");
  }
  if (c.phase === undefined) c.phase = "organizations";
  while (c.phase === "organizations") {
    if (c.organizationId === undefined) {
      if (args.organizationId !== undefined) {
        beginOrg(c, args.organizationId, rep);
      } else {
        const queue = c.organizationQueue;
        if (queue !== undefined && queue.length > 0) {
          const next = queue.shift();
          if (queue.length === 0) delete c.organizationQueue;
          if (next === undefined) break;
          beginOrg(c, next, rep);
        } else {
          delete c.organizationQueue;
          if (c.organizationsDone === true) {
            c.phase = "claims";
            break;
          }
          const loaded = await loadOrgPage(ctx, rep, c, opts, b);
          if (loaded === "claims") break;
          if (loaded === "stopped") {
            stopped = true;
            break;
          }
          continue;
        }
      }
    }
    const orgId = c.organizationId;
    if (orgId === undefined) break;
    if ((await runOrgStages(ctx, orgId, rep, opts, c, b)) === "stopped") {
      stopped = true;
      break;
    }
    if (args.organizationId !== undefined) {
      c.phase = "claims";
      break;
    }
    if (c.organizationQueue !== undefined && c.organizationQueue.length > 0) {
      if (b.pages <= 0) {
        markTruncated(rep, "workBudget");
        stopped = true;
        break;
      }
      continue;
    }
    delete c.organizationQueue;
    if (c.organizationsDone === true) {
      c.phase = "claims";
      break;
    }
    stopped = true;
    break;
  }
  if (!stopped && c.phase === "claims") {
    if (b.pages <= 0) {
      markTruncated(rep, "workBudget");
      stopped = true;
    } else {
      b.pages -= 1;
      const outcome = await reconcileClaimsChunk(
        ctx,
        rep,
        opts,
        args.organizationId,
        c.claimsCursor,
        b,
      );
      if (outcome.deferred === true) stopped = true;
      else if (outcome.nextCursor !== undefined) {
        c.claimsCursor = outcome.nextCursor;
        stopped = true;
      } else {
        delete c.claimsCursor;
        delete c.phase;
        delete c.organizationsCursor;
        delete c.organizationsDone;
        delete c.organizationQueue;
        clearOrg(c);
      }
    }
  }
  if (cursorPending(c)) {
    rep.hasMore = true;
    rep.nextCursor = cloneCursor(c);
    if (opts.fix) {
      await ctx.scheduler.runAfter(
        0,
        internal.reconciliation.runReconciliation,
        {
          ...(args.organizationId !== undefined
            ? { organizationId: args.organizationId }
            : {}),
          now: opts.now,
          fix: true,
          limit: opts.limit,
          cursor: rep.nextCursor,
        },
      );
    }
  }
  if (rep.truncated && opts.fix) {
    await recordAudit(ctx, rep, {
      ...(args.organizationId !== undefined
        ? { organizationId: args.organizationId }
        : {}),
      action: "reconciliation.truncated",
      targetType: "reconciliation",
      targetId: args.organizationId ?? "global",
      details: `limit=${opts.limit} scans=${rep.truncatedScans.join(",")} at=${opts.now}`,
    });
  }
  return rep;
}
export interface SweepDueQueuesReport {
  outbox: boolean;
  notifications: boolean;
  reminders: boolean;
  webhooks: boolean;
  moderation: boolean;
}
/** Hourly O(1) safety-net probe per queue; schedules only overdue workers. */
export async function sweepDueQueues(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  args: { now?: number } = {},
): Promise<SweepDueQueuesReport> {
  const now = args.now === undefined ? Date.now() : assertEpochMs(args.now);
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
