// Phase 6 reporting read-model/projection service: owns org-scoped analytics
// aggregates, bounded scans/caps with explicit truncation/error contracts,
// allowlist CSV row DTO builders, deterministic creation-order sorting,
// formula-safe CSV serialization, and CSV export projections. Convex
// endpoints in ../exports.ts stay thin authz/validator wrappers over these
// functions; other domains should call the exported helpers instead of
// reading these tables for reporting directly.
//
// Cross-domain reads route through provider context service APIs: bookings,
// payments, and payment intents via the bookings service; occurrences,
// registrations, and feedback via the events service; notification status
// counts via the notify service; participant display names via the identity
// service. This module performs no direct table access.
import { ConvexError } from "convex/values";
import { toCsv } from "../../../shared/csv";
import { assertSafeMoney, safeAddMoney } from "../../../shared/money";
import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import {
  listBookingDocsByOrg,
  listOpenPaymentIntentsForOrg,
  listPaymentDocsByOrg,
} from "../../bookings/service";
import {
  countScheduledFutureOccurrencesForOrg,
  isSeatHoldingStatus,
  listRegistrationDocsByOrgStatus,
  summarizeFeedbackForOrg,
} from "../../events/service";
import { getProfileDisplayName } from "../../identity/service";
import { assertEpochMs, compareByCreationAsc } from "../../lib/invariants";
import { getNotificationStatusCountsForOrg } from "../../notify/service";

type ReadCtx = Pick<QueryCtx, "db">;

/** Per-table row cap for analytics aggregates; exceeding it sets `truncated`. */
export const MAX_ANALYTICS_ROWS = 2000;
/** Maximum rows a CSV export will serialize; exceeding it throws. */
export const MAX_EXPORT_ROWS = 5000;
/**
 * Maximum unique participant profile lookups in a single booking CSV export.
 * Keeps `db.get` calls safely below Convex's 4,096 per-query index/get limit.
 */
export const MAX_EXPORT_UNIQUE_PROFILES = 3500;
const PROFILE_LOOKUP_BATCH_SIZE = 100;

const UNKNOWN_PARTICIPANT_NAME = "Unknown";

/** Deterministic column allowlist for booking CSV exports. */
export const BOOKING_CSV_COLUMNS = [
  "bookingId",
  "title",
  "kind",
  "status",
  "totalCents",
  "totalPaidCents",
  "participantName",
  "createdAt",
];

/** Deterministic column allowlist for payment CSV exports. */
export const PAYMENT_CSV_COLUMNS = [
  "paymentId",
  "bookingId",
  "kind",
  "relatedPaymentId",
  "amountCents",
  "mode",
  "reference",
  "status",
  "recordedBy",
  "createdAt",
];

/** Exact source fields used by the booking CSV projection. */
export type BookingExportSource = Pick<
  Doc<"bookings">,
  | "_id"
  | "_creationTime"
  | "title"
  | "kind"
  | "status"
  | "totalCents"
  | "totalPaidCents"
>;

/** Strict allowlist DTO for one booking CSV row. */
export type BookingCsvRow = {
  bookingId: Id<"bookings">;
  title: string;
  kind: Doc<"bookings">["kind"];
  status: Doc<"bookings">["status"];
  totalCents: number;
  totalPaidCents: number;
  participantName: string;
  createdAt: string;
};

/** Exact source fields used by the payment CSV projection. */
export type PaymentExportSource = Pick<
  Doc<"payments">,
  | "_id"
  | "_creationTime"
  | "bookingId"
  | "kind"
  | "relatedPaymentId"
  | "amountCents"
  | "mode"
  | "reference"
  | "status"
  | "recordedBy"
>;

/** Strict allowlist DTO for one payment CSV row. */
export type PaymentCsvRow = {
  paymentId: Id<"payments">;
  bookingId: Id<"bookings">;
  kind: Doc<"payments">["kind"];
  relatedPaymentId: string;
  amountCents: number;
  mode: Doc<"payments">["mode"];
  reference: string;
  status: Doc<"payments">["status"];
  recordedBy: Id<"userProfile">;
  createdAt: string;
};

/** Serialized CSV download payload returned by the export endpoints. */
export interface CsvExportResult {
  filename: string;
  csv: string;
}

/** Staff-only organization analytics summary projection. */
export interface OrgAnalyticsSummary {
  bookingsByStatus: Record<Doc<"bookings">["status"], number>;
  totalBookings: number;
  totalRevenueCents: number;
  recordedPaymentsCents: number;
  refundsCents: number;
  upcomingScheduledOccurrences: number;
  activeRegistrations: number;
  feedbackCount: number;
  averageFeedbackRating: number | null;
  notificationsByStatus: Record<Doc<"notifications">["status"], number>;
  openPaymentIntents: number;
  truncated: boolean;
}

/**
 * Accumulate one money amount with checked safe-integer arithmetic. Overflow
 * (or an unsafe individual amount) fails closed as a `ConvexError` instead of
 * silently rounding through float addition, so `{recorded,refunds,total}`
 * sums are never unsafe integers.
 */
function addMoneyCents(
  current: number,
  amountCents: number,
  label: string,
): number {
  try {
    const amount = assertSafeMoney(amountCents, `${label} amountCents`);
    return safeAddMoney(current, amount, label);
  } catch (error) {
    throw new ConvexError(
      error instanceof Error
        ? error.message
        : `${label} exceeds safe integer range`,
    );
  }
}

function boundRows<T>(
  rows: T[],
  maxRows: number,
): { rows: T[]; truncated: boolean } {
  if (rows.length > maxRows) {
    return { rows: rows.slice(0, maxRows), truncated: true };
  }
  return { rows, truncated: false };
}

/**
 * Project one booking doc to the allowlisted booking CSV row. Only the
 * explicit columns listed in `BOOKING_CSV_COLUMNS` are read/written; notes,
 * form responses, client request ids, moderation fields, and internal costs
 * are never copied. Participant name is passed separately because it comes
 * from the identity projection.
 */
export function buildBookingCsvRow(
  booking: BookingExportSource,
  participantName: string,
): BookingCsvRow {
  return {
    bookingId: booking._id,
    title: booking.title,
    kind: booking.kind,
    status: booking.status,
    totalCents: booking.totalCents,
    totalPaidCents: booking.totalPaidCents,
    participantName,
    createdAt: new Date(booking._creationTime).toISOString(),
  };
}

/**
 * Project one payment doc to the allowlisted payment CSV row. Only the
 * explicit columns listed in `PAYMENT_CSV_COLUMNS` are read/written; proof
 * file ids, proof notes, intent links, and provider metadata are never copied.
 */
export function buildPaymentCsvRow(
  payment: PaymentExportSource,
): PaymentCsvRow {
  return {
    paymentId: payment._id,
    bookingId: payment.bookingId,
    kind: payment.kind,
    relatedPaymentId: payment.relatedPaymentId ?? "",
    amountCents: payment.amountCents,
    mode: payment.mode,
    reference: payment.reference,
    status: payment.status,
    recordedBy: payment.recordedBy,
    createdAt: new Date(payment._creationTime).toISOString(),
  };
}

/**
 * Bounded organization analytics summary.
 *
 * Reads each source through its provider service helper with an org-scoped,
 * bounded scan (at most `MAX_ANALYTICS_ROWS + 1` rows); any source exceeding
 * the cap is sliced to `MAX_ANALYTICS_ROWS` and sets `truncated: true` (never
 * silently claims exact totals). Revenue sums use checked safe-integer money
 * addition and throw `ConvexError` on overflow rather than returning a
 * rounded float total. Revenue is recorded payments minus recorded refunds
 * only;
 * unverified/void rows are ignored. Active registrations are seat-holding
 * statuses (registered/confirmed/checkedIn/attended). Feedback average is
 * `null` for an empty sample. Occurrences count future scheduled rows only
 * (`startsAt > now`). Open payment intents count `requiresAction` rows.
 */
export async function getOrgAnalyticsSummaryForOrg(
  ctx: ReadCtx,
  args: { organizationId: Id<"organizations">; now: number },
): Promise<OrgAnalyticsSummary> {
  assertEpochMs(args.now, "now");
  const organizationId = args.organizationId;
  let truncated = false;
  const bounded = <T>(rows: T[]): T[] => {
    const result = boundRows(rows, MAX_ANALYTICS_ROWS);
    if (result.truncated) truncated = true;
    return result.rows;
  };

  const bookingScan = await listBookingDocsByOrg(ctx, {
    organizationId,
    limit: MAX_ANALYTICS_ROWS,
  });
  if (bookingScan.truncated) truncated = true;
  const bookings = bookingScan.rows;
  const bookingsByStatus: Record<Doc<"bookings">["status"], number> = {
    pending: 0,
    approved: 0,
    rejected: 0,
    completed: 0,
    cancelled: 0,
    paid: 0,
    claimed: 0,
  };
  for (const booking of bookings) {
    bookingsByStatus[booking.status]++;
  }

  const payments = bounded(
    await listPaymentDocsByOrg(ctx, {
      organizationId,
      limit: MAX_ANALYTICS_ROWS + 1,
    }),
  );
  let recordedPaymentsCents = 0;
  let refundsCents = 0;
  for (const payment of payments) {
    if (payment.status !== "recorded") continue;
    if (payment.kind === "payment") {
      recordedPaymentsCents = addMoneyCents(
        recordedPaymentsCents,
        payment.amountCents,
        "recordedPaymentsCents total",
      );
    } else {
      refundsCents = addMoneyCents(
        refundsCents,
        payment.amountCents,
        "refundsCents total",
      );
    }
  }
  const totalRevenueCents = recordedPaymentsCents - refundsCents;
  if (!Number.isSafeInteger(totalRevenueCents)) {
    throw new ConvexError("totalRevenueCents exceeds safe integer range");
  }

  const futureOccurrenceSummary = await countScheduledFutureOccurrencesForOrg(
    ctx,
    {
      organizationId,
      now: args.now,
      limit: MAX_ANALYTICS_ROWS,
    },
  );
  if (futureOccurrenceSummary.truncated) truncated = true;
  const upcomingScheduledOccurrences = futureOccurrenceSummary.count;

  const registrationScan = await listRegistrationDocsByOrgStatus(ctx, {
    organizationId,
    limit: MAX_ANALYTICS_ROWS,
  });
  if (registrationScan.truncated) truncated = true;
  const activeRegistrations = registrationScan.rows.filter((registration) =>
    isSeatHoldingStatus(registration.status),
  ).length;

  const feedbackSummary = await summarizeFeedbackForOrg(ctx, {
    organizationId,
    maxRows: MAX_ANALYTICS_ROWS,
  });
  if (feedbackSummary.truncated) truncated = true;
  const feedbackCount = feedbackSummary.count;
  const averageFeedbackRating = feedbackSummary.averageRating;

  const notificationCounts = await getNotificationStatusCountsForOrg(ctx, {
    organizationId,
    limit: MAX_ANALYTICS_ROWS,
  });
  if (notificationCounts.truncated) truncated = true;
  const notificationsByStatus = notificationCounts.counts;

  const openIntents = bounded(
    await listOpenPaymentIntentsForOrg(ctx, {
      organizationId,
      limit: MAX_ANALYTICS_ROWS + 1,
    }),
  );

  return {
    bookingsByStatus,
    totalBookings: bookings.length,
    totalRevenueCents,
    recordedPaymentsCents,
    refundsCents,
    upcomingScheduledOccurrences,
    activeRegistrations,
    feedbackCount,
    averageFeedbackRating,
    notificationsByStatus,
    openPaymentIntents: openIntents.length,
    truncated,
  };
}

/**
 * Build the org-scoped bookings CSV export (max `MAX_EXPORT_ROWS` rows).
 *
 * Rows are read through the bookings service (same `by_org_status` ordering)
 * and sorted deterministically by creation time then id ascending. Participant
 * display names are resolved through the identity service with a per-export
 * cache and fall back to "Unknown" when the profile is missing. More than
 * `MAX_EXPORT_ROWS` rows throws
 * `Booking export exceeds the maximum of 5000 rows`. CSV cells go through the
 * shared RFC 4180/formula-injection-safe serializer.
 */
export async function exportBookingsCsvForOrg(
  ctx: ReadCtx,
  args: { organizationId: Id<"organizations"> },
): Promise<CsvExportResult> {
  const organizationId = args.organizationId;
  const bookingScan = await listBookingDocsByOrg(ctx, {
    organizationId,
    limit: MAX_EXPORT_ROWS,
  });
  if (bookingScan.truncated) {
    throw new ConvexError(
      `Booking export exceeds the maximum of ${MAX_EXPORT_ROWS} rows`,
    );
  }
  const sorted = [...bookingScan.rows].sort(compareByCreationAsc);
  const uniqueProfileIds: Array<Id<"userProfile">> = [];
  const seenProfileIds = new Set<Id<"userProfile">>();
  for (const booking of sorted) {
    if (!seenProfileIds.has(booking.participantProfileId)) {
      seenProfileIds.add(booking.participantProfileId);
      uniqueProfileIds.push(booking.participantProfileId);
    }
  }
  if (uniqueProfileIds.length > MAX_EXPORT_UNIQUE_PROFILES) {
    throw new ConvexError(
      `Booking export exceeds the maximum of ${MAX_EXPORT_UNIQUE_PROFILES} unique participants`,
    );
  }
  const participantNames = new Map<Id<"userProfile">, string>();
  for (
    let offset = 0;
    offset < uniqueProfileIds.length;
    offset += PROFILE_LOOKUP_BATCH_SIZE
  ) {
    const batch = uniqueProfileIds.slice(
      offset,
      offset + PROFILE_LOOKUP_BATCH_SIZE,
    );
    const resolved = await Promise.all(
      batch.map((profileId) =>
        getProfileDisplayName(ctx, profileId, UNKNOWN_PARTICIPANT_NAME),
      ),
    );
    for (let i = 0; i < batch.length; i += 1) {
      const profileId = batch[i];
      if (profileId !== undefined) {
        participantNames.set(
          profileId,
          resolved[i] ?? UNKNOWN_PARTICIPANT_NAME,
        );
      }
    }
  }
  const csvRows: BookingCsvRow[] = sorted.map((booking) =>
    buildBookingCsvRow(
      booking,
      participantNames.get(booking.participantProfileId) ??
        UNKNOWN_PARTICIPANT_NAME,
    ),
  );
  const csv = toCsv(csvRows, BOOKING_CSV_COLUMNS);
  return { filename: `bookings-${organizationId}.csv`, csv };
}

/**
 * Build the org-scoped payments CSV export (max `MAX_EXPORT_ROWS` rows).
 *
 * Rows are read through the bookings service (same `by_org` ordering) and
 * sorted deterministically by creation time then id ascending. More than
 * `MAX_EXPORT_ROWS` rows throws
 * `Payment export exceeds the maximum of 5000 rows`. CSV cells go through the
 * shared RFC 4180/formula-injection-safe serializer.
 */
export async function exportPaymentsCsvForOrg(
  ctx: ReadCtx,
  args: { organizationId: Id<"organizations"> },
): Promise<CsvExportResult> {
  const organizationId = args.organizationId;
  const rows = await listPaymentDocsByOrg(ctx, {
    organizationId,
    limit: MAX_EXPORT_ROWS + 1,
  });
  if (rows.length > MAX_EXPORT_ROWS) {
    throw new ConvexError(
      `Payment export exceeds the maximum of ${MAX_EXPORT_ROWS} rows`,
    );
  }
  const sorted = [...rows].sort(compareByCreationAsc);
  const csvRows: PaymentCsvRow[] = sorted.map(buildPaymentCsvRow);
  const csv = toCsv(csvRows, PAYMENT_CSV_COLUMNS);
  return { filename: `payments-${organizationId}.csv`, csv };
}
