// Staff inbox read model: composes bounded, org-scoped provider service reads
// into the admin inbox aggregate. No direct table access.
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
// Booking lines and occurrences can span 31 days; scan that far back so
// today-spanning rows are not missed.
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

type ProfileNameResolver = (profileId: Id<"userProfile">) => Promise<string>;

async function mapSequential<T, R>(
  items: ReadonlyArray<T>,
  project: (item: T) => Promise<R | null>,
): Promise<R[]> {
  const out: R[] = [];
  for (const item of items) {
    const value = await project(item);
    if (value !== null) out.push(value);
  }
  return out;
}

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

async function toTodayScheduleItem(
  profileName: ProfileNameResolver,
  booking: Doc<"bookings">,
  window: ScheduleWindow,
) {
  return {
    bookingId: booking._id,
    title: booking.title,
    kind: booking.kind,
    participantName: await profileName(booking.participantProfileId),
    startsAt: window.startsAt,
    endsAt: window.endsAt,
    status: booking.status,
    totalCents: booking.totalCents,
    totalPaidCents: booking.totalPaidCents,
    assignedStaffProfileId: booking.assignedStaffProfileId ?? null,
    assignedStaffName: booking.assignedStaffProfileId
      ? await profileName(booking.assignedStaffProfileId)
      : null,
  };
}

async function loadDecisions(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  profileName: ProfileNameResolver,
) {
  const scan = await listBookingDocsByOrg(ctx, {
    organizationId,
    status: "pending",
    order: "asc",
    limit: SECTION_LIMIT,
  });
  const items = await mapSequential(scan.rows, async (booking) => ({
    bookingId: booking._id,
    title: booking.title,
    kind: booking.kind,
    participantName: await profileName(booking.participantProfileId),
    waitingSince: booking._creationTime,
  }));
  return { items, truncated: scan.truncated };
}

async function loadMoneyToVerify(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  profileName: ProfileNameResolver,
) {
  const scan = await listUnverifiedPaymentDocsForOrg(ctx, {
    organizationId,
    order: "desc",
    limit: SECTION_LIMIT + 1,
  });
  const { rows: unverifiedPayments, truncated } = sliceLookaheadPage(
    scan,
    SECTION_LIMIT,
  );
  const items = await mapSequential(unverifiedPayments, async (payment) => {
    const booking = await getBookingById(ctx, {
      bookingId: payment.bookingId,
      organizationId,
    });
    if (!booking) return null;
    return {
      participantName: await profileName(booking.participantProfileId),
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
  });
  return { items, truncated };
}

async function loadPendingApprovals(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  profileName: ProfileNameResolver,
) {
  const scan = await listRegistrationDocsByOrgStatus(ctx, {
    organizationId,
    status: "pendingApproval",
    order: "asc",
    limit: SECTION_LIMIT,
  });
  const items = await mapSequential(scan.rows, async (registration) => {
    const eventType = await getEventTypeById(ctx, {
      organizationId,
      eventTypeId: registration.eventTypeId,
    });
    const occurrence = await getOccurrenceById(ctx, {
      organizationId,
      occurrenceId: registration.occurrenceId,
    });
    return {
      registrationId: registration._id,
      occurrenceId: registration.occurrenceId,
      eventTypeName: eventType?.name ?? "Unknown event",
      participantId: registration.participantProfileId,
      participantName: await profileName(registration.participantProfileId),
      occurrenceStatus: occurrence?.status ?? null,
      occurrenceStartsAt: occurrence?.startsAt ?? null,
      eventTypeStatus: eventType?.status ?? null,
      createdAt: registration._creationTime,
    };
  });
  return { items, truncated: scan.truncated };
}

async function loadExpiringIntents(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  now: number,
) {
  const scan = await listOpenPaymentIntentsForOrg(ctx, {
    organizationId,
    limit: EXPIRING_SCAN_LIMIT + 1,
  });
  const { rows: openIntents, truncated: expiringScanCapped } =
    sliceLookaheadPage(scan, EXPIRING_SCAN_LIMIT);
  const soonExpiringCandidates = openIntents
    .filter((intent) => intent.expiresAt <= now + EXPIRING_WINDOW_MS)
    .sort((a, b) => a.expiresAt - b.expiresAt);
  const { rows: soonExpiring, truncated: expiringCandidatesTruncated } =
    sliceLookaheadPage(soonExpiringCandidates, SECTION_LIMIT);
  const items = await mapSequential(soonExpiring, async (intent) => {
    const booking = await getBookingById(ctx, {
      bookingId: intent.bookingId,
      organizationId,
    });
    return {
      intentId: intent._id,
      bookingId: intent.bookingId,
      bookingTitle: booking?.title ?? "Unknown booking",
      amountCents: intent.amountCents,
      expiresAt: intent.expiresAt,
      provider: intent.provider,
    };
  });
  return {
    items,
    truncated: expiringScanCapped || expiringCandidatesTruncated,
  };
}

async function loadTodaySchedule(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
  timeZone: string,
  now: number,
  profileName: ProfileNameResolver,
) {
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
  if (todayOccurrences.truncated) todayScheduleScanCapped = true;
  for (const occurrence of todayOccurrences.rows) {
    if (occurrence.status === "cancelled") continue;
    if (!overlapsToday(occurrence.startsAt, occurrence.endsAt)) continue;
    const occurrenceBookings = await listBookingDocsByOccurrence(ctx, {
      occurrenceId: occurrence._id,
      organizationId,
      order: "asc",
      limit: TODAY_OCCURRENCE_BOOKINGS_LIMIT,
    });
    if (occurrenceBookings.truncated) todayScheduleScanCapped = true;
    for (const booking of occurrenceBookings.rows) {
      mergeScheduleWindow(booking._id, occurrence.startsAt, occurrence.endsAt);
    }
  }
  const sortedSchedule = [...scheduleByBooking.entries()].sort(
    (a, b) => a[1].startsAt - b[1].startsAt || compareStrings(a[0], b[0]),
  );
  const items: Array<Awaited<ReturnType<typeof toTodayScheduleItem>>> = [];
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
    if (items.length >= SECTION_LIMIT) {
      todayScheduleCutByLimit = true;
      break;
    }
    items.push(await toTodayScheduleItem(profileName, booking, window));
  }
  return {
    todaySchedule: {
      timeZone,
      dayStart: todayBounds.startMs,
      dayEnd: todayBounds.endMs,
      items,
    },
    truncated: todayScheduleScanCapped || todayScheduleCutByLimit,
  };
}

async function loadDeliveryFailures(
  ctx: ReadCtx,
  organizationId: Id<"organizations">,
) {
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
  organizationId: Id<"organizations">,
) {
  const projection = await getStaffInboxFilesAttentionProjection(ctx, {
    organizationId,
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

/** Caller must have resolved an active org membership and staff-tier authz. */
export async function getStaffInbox(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    timeZone: string;
    now: number;
  },
) {
  const { organizationId, timeZone, now } = args;
  const profileName = createProfileNameResolver(ctx);
  const decisions = await loadDecisions(ctx, organizationId, profileName);
  const moneyToVerify = await loadMoneyToVerify(
    ctx,
    organizationId,
    profileName,
  );
  const pendingApprovals = await loadPendingApprovals(
    ctx,
    organizationId,
    profileName,
  );
  const expiringIntents = await loadExpiringIntents(ctx, organizationId, now);
  const todaySchedule = await loadTodaySchedule(
    ctx,
    organizationId,
    timeZone,
    now,
    profileName,
  );
  const deliveryFailures = await loadDeliveryFailures(ctx, organizationId);
  const filesAttention = await loadFilesAttention(ctx, organizationId);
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
