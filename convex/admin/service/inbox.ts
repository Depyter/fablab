// Staff inbox read-model/projection service: composes bounded, org-scoped
// provider domain service reads (bookings, events, files gateway, identity,
// notify, webhooks, outbox) into the admin inbox aggregate. This module owns
// section ordering, joins, caps/truncation flags, visibility/dead-letter
// semantics via provider projections, and the allowlist DTO builder; Convex
// endpoint in ../inbox.ts stays a thin authz/validator wrapper over
// getStaffInbox.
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
import { compareStrings, sliceLookaheadPage } from "../../lib/invariants";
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

type ProfileNameResolver = (profileId: Id<"userProfile">) => Promise<string>;

function createProfileNameResolver(ctx: ReadCtx): ProfileNameResolver {
  const profileNames = new Map<Id<"userProfile">, string>();
  return async (profileId) => {
    const cached = profileNames.get(profileId);
    if (cached !== undefined) return cached;
    const name = await getProfileDisplayName(ctx, profileId, "Unknown");
    profileNames.set(profileId, name);
    return name;
  };
}

async function loadDecisions(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    profileName: ProfileNameResolver;
  },
): Promise<{ items: StaffInboxDecisionDto[]; truncated: boolean }> {
  const scan = await listBookingDocsByOrg(ctx, {
    organizationId: args.organizationId,
    status: "pending",
    order: "asc",
    limit: SECTION_LIMIT,
  });
  const items: StaffInboxDecisionDto[] = [];
  for (const booking of scan.rows) {
    items.push(
      buildDecisionDto(
        booking,
        await args.profileName(booking.participantProfileId),
      ),
    );
  }
  return { items, truncated: scan.truncated };
}

async function loadMoneyToVerify(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    profileName: ProfileNameResolver;
  },
): Promise<{ items: StaffInboxMoneyToVerifyDto[]; truncated: boolean }> {
  const scan = await listUnverifiedPaymentDocsForOrg(ctx, {
    organizationId: args.organizationId,
    order: "desc",
    limit: SECTION_LIMIT + 1,
  });
  const { rows: unverifiedPayments, truncated } = sliceLookaheadPage(
    scan,
    SECTION_LIMIT,
  );
  const items: StaffInboxMoneyToVerifyDto[] = [];
  for (const payment of unverifiedPayments) {
    const booking = await getBookingById(ctx, {
      bookingId: payment.bookingId,
      organizationId: args.organizationId,
    });
    if (!booking) continue;
    items.push(
      buildMoneyToVerifyDto(
        payment,
        booking,
        await args.profileName(booking.participantProfileId),
      ),
    );
  }
  return { items, truncated };
}

async function loadPendingApprovals(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    profileName: ProfileNameResolver;
  },
): Promise<{ items: StaffInboxPendingApprovalDto[]; truncated: boolean }> {
  const scan = await listRegistrationDocsByOrgStatus(ctx, {
    organizationId: args.organizationId,
    status: "pendingApproval",
    order: "asc",
    limit: SECTION_LIMIT,
  });
  const items: StaffInboxPendingApprovalDto[] = [];
  for (const registration of scan.rows) {
    const eventType = await getEventTypeById(ctx, {
      organizationId: args.organizationId,
      eventTypeId: registration.eventTypeId,
    });
    const occurrence = await getOccurrenceById(ctx, {
      organizationId: args.organizationId,
      occurrenceId: registration.occurrenceId,
    });
    items.push(
      buildPendingApprovalDto(
        registration,
        eventType,
        occurrence,
        await args.profileName(registration.participantProfileId),
      ),
    );
  }
  return { items, truncated: scan.truncated };
}

async function loadExpiringIntents(
  ctx: ReadCtx,
  args: { organizationId: Id<"organizations">; now: number },
): Promise<{ items: StaffInboxExpiringIntentDto[]; truncated: boolean }> {
  const scan = await listOpenPaymentIntentsForOrg(ctx, {
    organizationId: args.organizationId,
    limit: EXPIRING_SCAN_LIMIT + 1,
  });
  const { rows: openIntents, truncated: expiringScanCapped } =
    sliceLookaheadPage(scan, EXPIRING_SCAN_LIMIT);
  const soonExpiringCandidates = openIntents
    .filter((intent) => intent.expiresAt <= args.now + EXPIRING_WINDOW_MS)
    .sort((a, b) => a.expiresAt - b.expiresAt);
  const { rows: soonExpiring, truncated: expiringCandidatesTruncated } =
    sliceLookaheadPage(soonExpiringCandidates, SECTION_LIMIT);
  const items: StaffInboxExpiringIntentDto[] = [];
  for (const intent of soonExpiring) {
    const booking = await getBookingById(ctx, {
      bookingId: intent.bookingId,
      organizationId: args.organizationId,
    });
    const bookingTitle = booking?.title ?? "Unknown booking";
    items.push(buildExpiringIntentDto(intent, bookingTitle));
  }
  return {
    items,
    truncated: expiringScanCapped || expiringCandidatesTruncated,
  };
}

async function loadTodaySchedule(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    timeZone: string;
    now: number;
    profileName: ProfileNameResolver;
  },
): Promise<{ todaySchedule: StaffInboxTodayScheduleDto; truncated: boolean }> {
  const todayBounds = zonedDayBounds(args.timeZone, args.now);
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
  const todayLines = await listBookingLineDocsByOrgWindow(ctx, {
    organizationId: args.organizationId,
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
    organizationId: args.organizationId,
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
      organizationId: args.organizationId,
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
    (a, b) => a[1].startsAt - b[1].startsAt || compareStrings(a[0], b[0]),
  );
  const items: StaffInboxTodayScheduleItemDto[] = [];
  let todayScheduleCutByLimit = false;
  for (const [bookingId, window] of sortedSchedule) {
    const booking = await getBookingById(ctx, {
      bookingId,
      organizationId: args.organizationId,
    });
    if (!booking) continue;
    if (booking.status === "cancelled" || booking.status === "rejected") {
      continue;
    }
    if (items.length >= SECTION_LIMIT) {
      // Only an actual visible row beyond the cap counts as cut; hidden
      // cancelled/rejected/missing joins must not report truncation.
      todayScheduleCutByLimit = true;
      break;
    }
    const participantName = await args.profileName(
      booking.participantProfileId,
    );
    const assignedStaffName = booking.assignedStaffProfileId
      ? await args.profileName(booking.assignedStaffProfileId)
      : null;
    items.push(
      buildTodayScheduleItemDto(
        booking,
        window,
        participantName,
        assignedStaffName,
      ),
    );
  }
  return {
    todaySchedule: {
      timeZone: args.timeZone,
      dayStart: todayBounds.startMs,
      dayEnd: todayBounds.endMs,
      items,
    },
    truncated: todayScheduleScanCapped || todayScheduleCutByLimit,
  };
}

async function loadDeliveryFailures(
  ctx: ReadCtx,
  args: { organizationId: Id<"organizations"> },
): Promise<{
  deliveryFailures: StaffInboxDeliveryFailuresDto;
  truncated: boolean;
}> {
  const domainEventFailures = await listDomainEventFailureProjectionForOrg(
    ctx,
    {
      organizationId: args.organizationId,
      scanLimit: SCAN_LIMIT,
      recentLimit: DOMAIN_EVENT_RECENT_LIMIT,
    },
  );
  const webhookFailures = await getWebhookDeliveryFailureProjection(ctx, {
    organizationId: args.organizationId,
    scanLimit: SCAN_LIMIT,
    recentLimit: WEBHOOK_RECENT_LIMIT,
  });
  const notificationFailures = await listNotificationFailureProjectionForOrg(
    ctx,
    {
      organizationId: args.organizationId,
      limit: NOTIFICATION_SCAN_LIMIT,
      recentLimit: NOTIFICATION_RECENT_LIMIT,
    },
  );
  // Trust provider look-ahead truncation flags; the notification provider
  // exposes scan truncation only, so its recent cut stays `count > recentLimit`.
  const countsCapped =
    domainEventFailures.countsCapped ||
    webhookFailures.truncated ||
    notificationFailures.truncated;
  const truncated =
    domainEventFailures.truncated ||
    webhookFailures.truncated ||
    webhookFailures.recentTruncated ||
    notificationFailures.truncated ||
    notificationFailures.count > NOTIFICATION_RECENT_LIMIT;
  return {
    deliveryFailures: {
      countsCapped,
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
    truncated,
  };
}

async function loadFilesAttention(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
  },
): Promise<{
  filesAttention: StaffInboxFilesAttentionDto;
  truncated: boolean;
}> {
  const projection = await getStaffInboxFilesAttentionProjection(ctx, {
    organizationId: args.organizationId,
    scanLimit: SCAN_LIMIT,
    recentLimit: FLAGGED_RECENT_LIMIT,
  });
  return {
    filesAttention: {
      flagged: projection.flagged,
      flaggedCount: projection.flaggedCount,
      pendingCount: projection.pendingCount,
      countsCapped: projection.countsCapped,
    },
    truncated: projection.truncated,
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
  const { organizationId, timeZone, now } = args;
  const profileName = createProfileNameResolver(ctx);
  const decisions = await loadDecisions(ctx, { organizationId, profileName });
  const moneyToVerify = await loadMoneyToVerify(ctx, {
    organizationId,
    profileName,
  });
  const pendingApprovals = await loadPendingApprovals(ctx, {
    organizationId,
    profileName,
  });
  const expiringIntents = await loadExpiringIntents(ctx, {
    organizationId,
    now,
  });
  const todaySchedule = await loadTodaySchedule(ctx, {
    organizationId,
    timeZone,
    now,
    profileName,
  });
  const deliveryFailures = await loadDeliveryFailures(ctx, {
    organizationId,
  });
  const filesAttention = await loadFilesAttention(ctx, {
    organizationId,
  });
  return {
    decisions: decisions.items,
    moneyToVerify: moneyToVerify.items,
    pendingApprovals: pendingApprovals.items,
    expiringIntents: expiringIntents.items,
    deliveryFailures: deliveryFailures.deliveryFailures,
    filesAttention: filesAttention.filesAttention,
    todaySchedule: todaySchedule.todaySchedule,
    truncated: {
      decisions: decisions.truncated,
      moneyToVerify: moneyToVerify.truncated,
      pendingApprovals: pendingApprovals.truncated,
      expiringIntents: expiringIntents.truncated,
      todaySchedule: todaySchedule.truncated,
      deliveryFailures: deliveryFailures.truncated,
      filesAttention: filesAttention.truncated,
    },
    generatedAt: now,
  };
}
