// Org-scoped reporting read model: bounded analytics aggregates and
// allowlisted, formula-safe CSV exports. No direct table access.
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
import {
  assertEpochMs,
  compareByCreationAsc,
  sliceLookaheadPage,
} from "../../lib/invariants";
import { getNotificationStatusCountsForOrg } from "../../notify/service";

type ReadCtx = Pick<QueryCtx, "db">;

/** Per-table row cap for analytics aggregates; exceeding it sets `truncated`. */
export const MAX_ANALYTICS_ROWS = 2000;
/** Maximum rows a CSV export will serialize; exceeding it throws. */
export const MAX_EXPORT_ROWS = 5000;
/** Keeps `db.get` lookups safely below Convex's 4,096 per-query limit. */
export const MAX_EXPORT_UNIQUE_PROFILES = 3500;
const PROFILE_LOOKUP_BATCH_SIZE = 100;
const UNKNOWN_PARTICIPANT_NAME = "Unknown";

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

export interface CsvExportResult {
  filename: string;
  csv: string;
}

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

function addMoneyCents(
  current: number,
  amountCents: number,
  label: string,
): number {
  try {
    return safeAddMoney(
      current,
      assertSafeMoney(amountCents, `${label} amountCents`),
      label,
    );
  } catch (error) {
    throw new ConvexError(
      error instanceof Error
        ? error.message
        : `${label} exceeds safe integer range`,
    );
  }
}

/** Project one booking to the explicit CSV column allowlist. */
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

/** Project one payment to the explicit CSV column allowlist. */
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

function throwExportCap(label: string): never {
  throw new ConvexError(
    `${label} export exceeds the maximum of ${MAX_EXPORT_ROWS} rows`,
  );
}

/**
 * Bounded analytics summary: every source scans at most
 * `MAX_ANALYTICS_ROWS + 1` rows and sets `truncated` on overflow. Money sums
 * fail closed on overflow; revenue is recorded payments minus refunds.
 */
export async function getOrgAnalyticsSummaryForOrg(
  ctx: ReadCtx,
  args: { organizationId: Id<"organizations">; now: number },
): Promise<OrgAnalyticsSummary> {
  assertEpochMs(args.now, "now");
  const organizationId = args.organizationId;
  let truncated = false;
  const bounded = <T>(rows: T[]): T[] => {
    const result = sliceLookaheadPage(rows, MAX_ANALYTICS_ROWS);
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
  for (const booking of bookings) bookingsByStatus[booking.status]++;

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
    { organizationId, now: args.now, limit: MAX_ANALYTICS_ROWS },
  );
  if (futureOccurrenceSummary.truncated) truncated = true;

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

  const notificationCounts = await getNotificationStatusCountsForOrg(ctx, {
    organizationId,
    limit: MAX_ANALYTICS_ROWS,
  });
  if (notificationCounts.truncated) truncated = true;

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
    upcomingScheduledOccurrences: futureOccurrenceSummary.count,
    activeRegistrations,
    feedbackCount: feedbackSummary.count,
    averageFeedbackRating: feedbackSummary.averageRating,
    notificationsByStatus: notificationCounts.counts,
    openPaymentIntents: openIntents.length,
    truncated,
  };
}

/** Org-scoped bookings CSV export (fails closed past `MAX_EXPORT_ROWS`). */
export async function exportBookingsCsvForOrg(
  ctx: ReadCtx,
  args: { organizationId: Id<"organizations"> },
): Promise<CsvExportResult> {
  const organizationId = args.organizationId;
  const bookingScan = await listBookingDocsByOrg(ctx, {
    organizationId,
    limit: MAX_EXPORT_ROWS,
  });
  if (bookingScan.truncated) throwExportCap("Booking");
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
    for (const [i, profileId] of batch.entries()) {
      const name = resolved[i];
      if (name !== undefined) participantNames.set(profileId, name);
    }
  }
  const csvRows = sorted.map((booking) =>
    buildBookingCsvRow(
      booking,
      participantNames.get(booking.participantProfileId) ??
        UNKNOWN_PARTICIPANT_NAME,
    ),
  );
  return {
    filename: `bookings-${organizationId}.csv`,
    csv: toCsv(csvRows, BOOKING_CSV_COLUMNS),
  };
}

/** Org-scoped payments CSV export (fails closed past `MAX_EXPORT_ROWS`). */
export async function exportPaymentsCsvForOrg(
  ctx: ReadCtx,
  args: { organizationId: Id<"organizations"> },
): Promise<CsvExportResult> {
  const organizationId = args.organizationId;
  const rows = await listPaymentDocsByOrg(ctx, {
    organizationId,
    limit: MAX_EXPORT_ROWS + 1,
  });
  if (rows.length > MAX_EXPORT_ROWS) throwExportCap("Payment");
  const csvRows = [...rows].sort(compareByCreationAsc).map(buildPaymentCsvRow);
  return {
    filename: `payments-${organizationId}.csv`,
    csv: toCsv(csvRows, PAYMENT_CSV_COLUMNS),
  };
}
