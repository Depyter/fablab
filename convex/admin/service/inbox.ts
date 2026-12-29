// Staff inbox read-model/projection service: composes bounded, org-scoped
// provider domain service reads (bookings, events, files gateway, identity,
// notify, webhooks, outbox) into the admin inbox aggregate. This module owns
// section ordering, joins, caps/truncation flags, visibility/dead-letter
// semantics via provider projections, and the allowlist DTO builder; Convex
// endpoint in ../inbox.ts stays a thin authz/validator wrapper over
// getStaffInbox.
//
// Bounded snapshot contract: every section scans an explicit window and
// reports truncation (`truncated` flags per section, plus the legacy
// `countsCapped` flags on delivery/files counts) rather than silently
// truncating. No continuation cursor is exposed by this aggregate yet.
//
// Cross-domain reads route through the owning domain service barrels:
// bookings/bookingLines/payments/paymentIntents via bookings; eventTypes/
// occurrences/registrations via events; fileRecords via the files-gateway
// attention projection; userProfile via identity; notifications via notify;
// webhookDeliveries via webhooks; domainEvents via outbox's bounded failure
// projection. This module performs no direct table access and delegates
// untagged upload visibility to the files gateway helper.
import { zonedDayBounds } from "../../../shared/zonedTime";
import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import {
  getBookingById,
  listBookingDocsByOccurrence,
  listBookingDocsByOrg,
  listBookingLineDocsByOrgWindow,
  listOpenPaymentIntentsForOrg,
  listUnverifiedPaymentDocsForOrg,
} from "../../bookings/service";
import {
  getEventTypeById,
  getOccurrenceById,
  listOccurrenceDocsByOrgWindow,
  listRegistrationDocsByOrgStatus,
} from "../../events/service";
import { getStaffInboxFilesAttentionProjection } from "../../filesGateway/service";
import { getProfileDisplayName } from "../../identity/service";
import { compareStrings } from "../../lib/invariants";
import { listNotificationFailureProjectionForOrg } from "../../notify/service";
import { listDomainEventFailureProjectionForOrg } from "../../outbox/service";
import { getWebhookDeliveryFailureProjection } from "../../webhooks/service";

type ReadCtx = Pick<QueryCtx, "db">;

const SECTION_LIMIT = 25;
const EXPIRING_WINDOW_MS = 10 * 60 * 1000;
const EXPIRING_SCAN_LIMIT = 500;
const SCAN_LIMIT = 200;
const NOTIFICATION_SCAN_LIMIT = 100;
/**
 * Lookback before todayStart for span-over-midnight rows. Booking lines and
 * occurrences may each span up to 31 days, so the scan window must cover the
 * maximum target duration rather than only the previous day.
 */
const TODAY_SPAN_LOOKBACK_MS = 31 * 24 * 60 * 60 * 1000;
const TODAY_LINE_SCAN_LIMIT = 200;
const TODAY_OCCURRENCE_SCAN_LIMIT = 50;
const TODAY_OCCURRENCE_BOOKINGS_LIMIT = 25;
const FLAGGED_RECENT_LIMIT = 10;
const DOMAIN_EVENT_RECENT_LIMIT = 10;
const WEBHOOK_RECENT_LIMIT = 10;
const NOTIFICATION_RECENT_LIMIT = 5;

const compareIds = compareStrings;

interface ScheduleWindow {
  startsAt: number;
  endsAt: number;
}

/** Privacy-safe pending-booking decision row. */
export interface StaffInboxDecisionDto {
  bookingId: Id<"bookings">;
  title: string;
  kind: Doc<"bookings">["kind"];
  participantName: string;
  waitingSince: number;
}

/** Privacy-safe participant-submitted payment awaiting staff verification. */
export interface StaffInboxMoneyToVerifyDto {
  participantName: string;
  paymentId: Id<"payments">;
  bookingId: Id<"bookings">;
  title: string;
  amountCents: number;
  reference: string;
  mode: Doc<"payments">["mode"];
  kind: Doc<"payments">["kind"];
  bookingStatus: Doc<"bookings">["status"];
  createdAt: number;
}

/** Pending registration approval with org-checked event/occurrence joins. */
export interface StaffInboxPendingApprovalDto {
  registrationId: Id<"registrations">;
  occurrenceId: Id<"occurrences">;
  eventTypeName: string;
  participantId: Id<"userProfile">;
  participantName: string;
  occurrenceStatus: Doc<"occurrences">["status"] | null;
  occurrenceStartsAt: number | null;
  eventTypeStatus: Doc<"eventTypes">["status"] | null;
  createdAt: number;
}

/** Open payment hold expiring within the inbox window. */
export interface StaffInboxExpiringIntentDto {
  intentId: Id<"paymentIntents">;
  bookingId: Id<"bookings">;
  bookingTitle: string;
  amountCents: number;
  expiresAt: number;
  provider: Doc<"paymentIntents">["provider"];
}

/** Today-schedule row with the merged booking window and next-step state. */
export interface StaffInboxTodayScheduleItemDto {
  bookingId: Id<"bookings">;
  title: string;
  kind: Doc<"bookings">["kind"];
  participantName: string;
  startsAt: number;
  endsAt: number;
  status: Doc<"bookings">["status"];
  totalCents: number;
  totalPaidCents: number;
  assignedStaffProfileId: Id<"userProfile"> | null;
  assignedStaffName: string | null;
}

/** Recent dead-lettered domain event DTO. */
export interface StaffInboxDomainEventFailureDto {
  eventId: Id<"domainEvents">;
  eventType: string;
  attempts: number;
  lastError: string | null;
  createdAt: number;
}

/** Recent failed/dead-lettered webhook delivery DTO. */
export interface StaffInboxWebhookFailureDto {
  deliveryId: Id<"webhookDeliveries">;
  eventId: string;
  eventType: string;
  status: Doc<"webhookDeliveries">["status"];
  attempts: number;
  lastError: string | null;
  createdAt: number;
}

/** Recent dead-lettered notification DTO. */
export interface StaffInboxNotificationFailureDto {
  notificationId: Id<"notifications">;
  templateKey: string;
  channel: Doc<"notifications">["channel"];
  attempts: number;
  lastError: string | null;
  createdAt: number;
}

/** Bounded delivery-failure counts and recent rows. */
export interface StaffInboxDeliveryFailuresDto {
  countsCapped: boolean;
  domainEvents: {
    count: number;
    recent: StaffInboxDomainEventFailureDto[];
  };
  webhooks: {
    count: number;
    recent: StaffInboxWebhookFailureDto[];
  };
  notifications: {
    count: number;
    recent: StaffInboxNotificationFailureDto[];
  };
}

/** Privacy-safe flagged upload row (never storage ids). */
export interface StaffInboxFlaggedFileDto {
  fileId: Id<"fileRecords">;
  originalName: string;
  mimeType: string;
  uploadedByName: string;
  createdAt: number;
}

/** Bounded files-attention counts and recent flagged uploads. */
export interface StaffInboxFilesAttentionDto {
  flagged: StaffInboxFlaggedFileDto[];
  flaggedCount: number;
  pendingCount: number;
  countsCapped: boolean;
}

/** Today's schedule projection in the organization timezone. */
export interface StaffInboxTodayScheduleDto {
  timeZone: string;
  dayStart: number;
  dayEnd: number;
  items: StaffInboxTodayScheduleItemDto[];
}

/** Explicit per-section truncation flags for the bounded snapshot sections. */
export interface StaffInboxTruncationDto {
  decisions: boolean;
  moneyToVerify: boolean;
  pendingApprovals: boolean;
  expiringIntents: boolean;
  todaySchedule: boolean;
  deliveryFailures: boolean;
  filesAttention: boolean;
}

/** Full staff inbox aggregate returned by the read model. */
export interface StaffInboxResult {
  decisions: StaffInboxDecisionDto[];
  moneyToVerify: StaffInboxMoneyToVerifyDto[];
  pendingApprovals: StaffInboxPendingApprovalDto[];
  expiringIntents: StaffInboxExpiringIntentDto[];
  deliveryFailures: StaffInboxDeliveryFailuresDto;
  filesAttention: StaffInboxFilesAttentionDto;
  todaySchedule: StaffInboxTodayScheduleDto;
  truncated: StaffInboxTruncationDto;
  generatedAt: number;
}

/** Authorized read-model arguments supplied by the endpoint wrapper. */
export interface GetStaffInboxArgs {
  organizationId: Id<"organizations">;
  timeZone: string;
  actorIsPlatformAdmin: boolean;
  now: number;
}

function buildDecisionDto(
  booking: Pick<
    Doc<"bookings">,
    "_id" | "title" | "kind" | "participantProfileId" | "_creationTime"
  >,
  participantName: string,
): StaffInboxDecisionDto {
  return {
    bookingId: booking._id,
    title: booking.title,
    kind: booking.kind,
    participantName,
    waitingSince: booking._creationTime,
  };
}

function buildMoneyToVerifyDto(
  payment: Pick<
    Doc<"payments">,
    | "_id"
    | "bookingId"
    | "amountCents"
    | "reference"
    | "mode"
    | "kind"
    | "_creationTime"
  >,
  booking: Pick<Doc<"bookings">, "_id" | "title" | "status">,
  participantName: string,
): StaffInboxMoneyToVerifyDto {
  return {
    participantName,
    paymentId: payment._id,
    bookingId: payment.bookingId,
    title: booking.title,
    amountCents: payment.amountCents,
    reference: payment.reference,
    mode: payment.mode,
    kind: payment.kind,
    bookingStatus: booking.status,
    createdAt: payment._creationTime,
  };
}

function buildPendingApprovalDto(
  registration: Pick<
    Doc<"registrations">,
    "_id" | "occurrenceId" | "participantProfileId" | "_creationTime"
  >,
  eventType: Pick<Doc<"eventTypes">, "name" | "status"> | null,
  occurrence: Pick<Doc<"occurrences">, "status" | "startsAt"> | null,
  participantName: string,
): StaffInboxPendingApprovalDto {
  return {
    registrationId: registration._id,
    occurrenceId: registration.occurrenceId,
    eventTypeName: eventType?.name ?? "Unknown event",
    participantId: registration.participantProfileId,
    participantName,
    occurrenceStatus: occurrence?.status ?? null,
    occurrenceStartsAt: occurrence?.startsAt ?? null,
    eventTypeStatus: eventType?.status ?? null,
    createdAt: registration._creationTime,
  };
}

function buildExpiringIntentDto(
  intent: Pick<
    Doc<"paymentIntents">,
    "_id" | "bookingId" | "amountCents" | "expiresAt" | "provider"
  >,
  bookingTitle: string,
): StaffInboxExpiringIntentDto {
  return {
    intentId: intent._id,
    bookingId: intent.bookingId,
    bookingTitle,
    amountCents: intent.amountCents,
    expiresAt: intent.expiresAt,
    provider: intent.provider,
  };
}

function buildTodayScheduleItemDto(
  booking: Pick<
    Doc<"bookings">,
    | "_id"
    | "title"
    | "kind"
    | "participantProfileId"
    | "status"
    | "totalCents"
    | "totalPaidCents"
    | "assignedStaffProfileId"
  >,
  window: ScheduleWindow,
  participantName: string,
  assignedStaffName: string | null,
): StaffInboxTodayScheduleItemDto {
  return {
    bookingId: booking._id,
    title: booking.title,
    kind: booking.kind,
    participantName,
    startsAt: window.startsAt,
    endsAt: window.endsAt,
    status: booking.status,
    totalCents: booking.totalCents,
    totalPaidCents: booking.totalPaidCents,
    assignedStaffProfileId: booking.assignedStaffProfileId ?? null,
    assignedStaffName,
  };
}

/**
 * Build the bounded, org-scoped staff inbox aggregate. The caller must have
 * already resolved an active organization membership and staff-tier
 * authorization; this service only reads and projects rows for that org via
 * the owning domain service APIs.
 */
export async function getStaffInbox(
  ctx: ReadCtx,
  args: GetStaffInboxArgs,
): Promise<StaffInboxResult> {
  const { organizationId, timeZone, actorIsPlatformAdmin, now } = args;

  const profileNames = new Map<Id<"userProfile">, string>();
  const profileName = async (profileId: Id<"userProfile">): Promise<string> => {
    const cached = profileNames.get(profileId);
    if (cached !== undefined) return cached;
    const name = await getProfileDisplayName(ctx, profileId, "Unknown");
    profileNames.set(profileId, name);
    return name;
  };

  // Decisions: pending bookings, oldest first (longest waiting wins).
  const pendingBookingScan = await listBookingDocsByOrg(ctx, {
    organizationId,
    status: "pending",
    order: "asc",
    limit: SECTION_LIMIT,
  });
  const decisionsTruncated = pendingBookingScan.truncated;
  const pendingBookings = pendingBookingScan.rows;
  const decisions: StaffInboxDecisionDto[] = [];
  for (const booking of pendingBookings) {
    decisions.push(
      buildDecisionDto(
        booking,
        await profileName(booking.participantProfileId),
      ),
    );
  }

  // Money to verify: participant-submitted payments awaiting staff
  // confirmation, newest first, via the bounded org+status+kind index.
  // Refund-kind rows are excluded by the index predicate: they are
  // staff-issued, never participant-submitted money to verify. The candidate
  // window is 25 rows; invalid org/booking joins are skipped but still mark
  // the candidate scan truncated when a 26th row exists.
  const unverifiedPaymentScan = await listUnverifiedPaymentDocsForOrg(ctx, {
    organizationId,
    order: "desc",
    limit: SECTION_LIMIT + 1,
  });
  const moneyToVerifyTruncated = unverifiedPaymentScan.length > SECTION_LIMIT;
  const unverifiedPayments = unverifiedPaymentScan.slice(0, SECTION_LIMIT);
  const moneyToVerify: StaffInboxMoneyToVerifyDto[] = [];
  for (const payment of unverifiedPayments) {
    const booking = await getBookingById(ctx, {
      bookingId: payment.bookingId,
      organizationId,
    });
    if (!booking) continue;
    moneyToVerify.push(
      buildMoneyToVerifyDto(
        payment,
        booking,
        await profileName(booking.participantProfileId),
      ),
    );
  }

  // Pending approvals: registrations waiting on staff approval. The
  // occurrence/eventType joins are org-checked and fall back to null so the UI
  // can disable Approve with an honest reason instead of acting on a session
  // that has passed or an event that is no longer active.
  const pendingRegistrationScan = await listRegistrationDocsByOrgStatus(ctx, {
    organizationId,
    status: "pendingApproval",
    order: "asc",
    limit: SECTION_LIMIT,
  });
  const pendingApprovalsTruncated = pendingRegistrationScan.truncated;
  const pendingRegistrations = pendingRegistrationScan.rows;
  const pendingApprovals: StaffInboxPendingApprovalDto[] = [];
  for (const registration of pendingRegistrations) {
    const eventType = await getEventTypeById(ctx, {
      organizationId,
      eventTypeId: registration.eventTypeId,
    });
    const occurrence = await getOccurrenceById(ctx, {
      organizationId,
      occurrenceId: registration.occurrenceId,
    });
    pendingApprovals.push(
      buildPendingApprovalDto(
        registration,
        eventType,
        occurrence,
        await profileName(registration.participantProfileId),
      ),
    );
  }

  // Expiring intents: open payment holds expiring within 10 minutes
  // (already-expired holds included), soonest expiry first. The scan walks
  // newest-created-first so a long tail of old requiresAction rows cannot
  // crowd out recently-created holds about to expire.
  const openIntentsScan = await listOpenPaymentIntentsForOrg(ctx, {
    organizationId,
    limit: EXPIRING_SCAN_LIMIT + 1,
  });
  const expiringScanCapped = openIntentsScan.length > EXPIRING_SCAN_LIMIT;
  const openIntents = openIntentsScan.slice(0, EXPIRING_SCAN_LIMIT);
  const soonExpiringCandidates = openIntents
    .filter((intent) => intent.expiresAt <= now + EXPIRING_WINDOW_MS)
    .sort((a, b) => a.expiresAt - b.expiresAt);
  const expiringIntentsTruncated =
    expiringScanCapped || soonExpiringCandidates.length > SECTION_LIMIT;
  const soonExpiring = soonExpiringCandidates.slice(0, SECTION_LIMIT);
  const expiringIntents: StaffInboxExpiringIntentDto[] = [];
  for (const intent of soonExpiring) {
    const booking = await getBookingById(ctx, {
      bookingId: intent.bookingId,
      organizationId,
    });
    const bookingTitle = booking?.title ?? "Unknown booking";
    expiringIntents.push(buildExpiringIntentDto(intent, bookingTitle));
  }

  // Happening today: bookings whose lines (or linked occurrence) overlap
  // today in the org timezone (endsAt > dayStart && startsAt < dayEnd),
  // including long span-over-midnight rows that started up to 31 days
  // earlier. The scan window therefore starts 31 days before dayStart
  // (lookback, existing caps and truncation flags preserved); rows ending
  // at/before dayStart or starting at/after dayEnd are filtered out below.
  // Deduped per booking and sorted by start. Cancelled / rejected bookings
  // are dropped; completion/payment state rides along so the UI can derive
  // the single next step per row.
  const todayBounds = zonedDayBounds(timeZone, now);
  const todayScanStart = todayBounds.startMs - TODAY_SPAN_LOOKBACK_MS;
  const overlapsToday = (startsAt: number, endsAt: number): boolean =>
    endsAt > todayBounds.startMs && startsAt < todayBounds.endMs;
  const scheduleByBooking = new Map<Id<"bookings">, ScheduleWindow>();
  const mergeScheduleWindow = (
    bookingId: Id<"bookings">,
    startsAt: number,
    endsAt: number,
  ) => {
    const existing = scheduleByBooking.get(bookingId);
    if (!existing) {
      scheduleByBooking.set(bookingId, { startsAt, endsAt });
      return;
    }
    existing.startsAt = Math.min(existing.startsAt, startsAt);
    existing.endsAt = Math.max(existing.endsAt, endsAt);
  };
  // Scan newest-first inside the 31-day overlap window so historical rows at
  // the start of the lookback cannot consume the cap and starve today's rows.
  const todayLines = await listBookingLineDocsByOrgWindow(ctx, {
    organizationId,
    rangeStart: todayScanStart,
    rangeEndExclusive: todayBounds.endMs,
    order: "desc",
    limit: TODAY_LINE_SCAN_LIMIT,
  });
  let todayScheduleScanCapped = todayLines.truncated;
  for (const line of todayLines.rows) {
    if (!overlapsToday(line.startsAt, line.endsAt)) continue;
    mergeScheduleWindow(line.bookingId, line.startsAt, line.endsAt);
  }
  const todayOccurrences = await listOccurrenceDocsByOrgWindow(ctx, {
    organizationId,
    rangeStart: todayScanStart,
    rangeEndExclusive: todayBounds.endMs,
    order: "desc",
    limit: TODAY_OCCURRENCE_SCAN_LIMIT,
  });
  if (todayOccurrences.truncated) {
    todayScheduleScanCapped = true;
  }
  for (const occurrence of todayOccurrences.rows) {
    if (occurrence.status === "cancelled") continue;
    if (!overlapsToday(occurrence.startsAt, occurrence.endsAt)) continue;
    const occurrenceBookings = await listBookingDocsByOccurrence(ctx, {
      occurrenceId: occurrence._id,
      organizationId,
      order: "asc",
      limit: TODAY_OCCURRENCE_BOOKINGS_LIMIT,
    });
    if (occurrenceBookings.truncated) {
      todayScheduleScanCapped = true;
    }
    for (const booking of occurrenceBookings.rows) {
      mergeScheduleWindow(booking._id, occurrence.startsAt, occurrence.endsAt);
    }
  }
  const sortedSchedule = [...scheduleByBooking.entries()].sort(
    (a, b) => a[1].startsAt - b[1].startsAt || compareIds(a[0], b[0]),
  );
  const todayScheduleItems: StaffInboxTodayScheduleItemDto[] = [];
  let todayScheduleCutByLimit = false;
  for (const [bookingId, window] of sortedSchedule) {
    const booking = await getBookingById(ctx, {
      bookingId,
      organizationId,
    });
    if (!booking) continue;
    if (booking.status === "cancelled" || booking.status === "rejected") {
      continue;
    }
    if (todayScheduleItems.length >= SECTION_LIMIT) {
      // Only an actual visible row beyond the cap counts as cut; hidden
      // cancelled/rejected/missing joins must not report truncation.
      todayScheduleCutByLimit = true;
      break;
    }
    const participantName = await profileName(booking.participantProfileId);
    const assignedStaffName = booking.assignedStaffProfileId
      ? await profileName(booking.assignedStaffProfileId)
      : null;
    todayScheduleItems.push(
      buildTodayScheduleItemDto(
        booking,
        window,
        participantName,
        assignedStaffName,
      ),
    );
  }
  const todayScheduleTruncated =
    todayScheduleScanCapped || todayScheduleCutByLimit;

  // Delivery failures: dead-lettered domain events (explicit marker plus the
  // legacy fallback), failed/dead webhook deliveries, and dead-lettered
  // notifications, each delegated to its owning domain's bounded failure
  // projection. Counts are bounded by the scan window: countsCapped is true
  // when any candidate scan hit its take cap, in which case the counts
  // describe only the recent window scanned; truncated also accounts for the
  // capped recent arrays below.
  const domainEventFailures = await listDomainEventFailureProjectionForOrg(
    ctx,
    {
      organizationId,
      scanLimit: SCAN_LIMIT,
      recentLimit: DOMAIN_EVENT_RECENT_LIMIT,
    },
  );
  const webhookFailures = await getWebhookDeliveryFailureProjection(ctx, {
    organizationId,
    scanLimit: SCAN_LIMIT,
    recentLimit: WEBHOOK_RECENT_LIMIT,
  });
  const notificationFailures = await listNotificationFailureProjectionForOrg(
    ctx,
    {
      organizationId,
      limit: NOTIFICATION_SCAN_LIMIT,
      recentLimit: NOTIFICATION_RECENT_LIMIT,
    },
  );
  // Use each provider's own look-ahead truncated/countsCapped flags instead
  // of re-deriving caps from row counts: an exact-cap scan (e.g. exactly 200
  // webhook deliveries scanned, no 201st) is not capped, and `>=` derivations
  // reported false positives there. The notification provider exposes scan
  // truncation but no recent-truncated flag, so its recent cut remains the
  // honest `count > recentLimit` check.
  const deliveryCountsCapped =
    domainEventFailures.countsCapped ||
    webhookFailures.truncated ||
    notificationFailures.truncated;
  const deliveryFailuresTruncated =
    domainEventFailures.truncated ||
    webhookFailures.truncated ||
    webhookFailures.recentTruncated ||
    notificationFailures.truncated ||
    notificationFailures.count > NOTIFICATION_RECENT_LIMIT;

  // Files attention: flagged uploads (never claimable/servable) plus a
  // pending-moderation count so the queue size stays visible. The files
  // gateway projection owns the bounded scans, untagged default-org/platform-
  // admin visibility rules, countsCapped flag, and recent truncation.
  const filesAttentionProjection = await getStaffInboxFilesAttentionProjection(
    ctx,
    {
      organizationId,
      actorIsPlatformAdmin,
      scanLimit: SCAN_LIMIT,
      recentLimit: FLAGGED_RECENT_LIMIT,
    },
  );

  return {
    decisions,
    moneyToVerify,
    pendingApprovals,
    expiringIntents,
    deliveryFailures: {
      countsCapped: deliveryCountsCapped,
      domainEvents: {
        count: domainEventFailures.count,
        recent: domainEventFailures.recent,
      },
      webhooks: {
        count: webhookFailures.count,
        recent: webhookFailures.recent,
      },
      notifications: {
        count: notificationFailures.count,
        recent: notificationFailures.recent,
      },
    },
    filesAttention: {
      flagged: filesAttentionProjection.flagged,
      flaggedCount: filesAttentionProjection.flaggedCount,
      pendingCount: filesAttentionProjection.pendingCount,
      countsCapped: filesAttentionProjection.countsCapped,
    },
    todaySchedule: {
      timeZone,
      dayStart: todayBounds.startMs,
      dayEnd: todayBounds.endMs,
      items: todayScheduleItems,
    },
    truncated: {
      decisions: decisionsTruncated,
      moneyToVerify: moneyToVerifyTruncated,
      pendingApprovals: pendingApprovalsTruncated,
      expiringIntents: expiringIntentsTruncated,
      todaySchedule: todayScheduleTruncated,
      deliveryFailures: deliveryFailuresTruncated,
      filesAttention: filesAttentionProjection.truncated,
    },
    generatedAt: now,
  };
}
