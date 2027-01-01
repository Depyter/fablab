// Domain-event handlers for the outbox service. State handlers perform
// essential state projection only; effect handlers perform best-effort side
// effects. Legacy rows without a lane run the combined handler sequentially.
import { idempotencyKey as buildIdempotencyKey } from "../../../shared/notifications";
import { isRecord } from "../../../shared/primitives";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { activeMembershipOrgRole, orgActorKindForRole } from "../../lib/authz";
import type { ModerationStatus } from "../../lib/moderationState";
import type { OutboxProviders } from "./providers";

const ARCHIVAL_DELAY_MS = 24 * 60 * 60 * 1000;
const MAX_BOOKING_LINES_SCAN = 2000;
const MAX_LINKED_BOOKINGS_SCAN = 2000;
const MAX_OCCURRENCE_REGISTRATIONS_SCAN = 2000;
const CLOSED_BOOKING_STATUSES = new Set(["cancelled", "rejected", "claimed"]);
const BOOKING_STATUSES = new Set([
  "pending",
  "approved",
  "rejected",
  "completed",
  "cancelled",
  "paid",
  "claimed",
]);
const STALE_REACTIVATION_TEMPLATES = [
  "booking.cancelled",
  "booking.statusChanged",
] as const;

type HandlerCtx = Pick<
  MutationCtx,
  "db" | "scheduler" | "runQuery" | "runMutation"
>;
type HandlerArgs = {
  payload: Record<string, unknown>;
  ctx: HandlerCtx;
  event: Doc<"domainEvents">;
  providers: OutboxProviders;
};
type DomainEventHandler = (args: HandlerArgs) => Promise<void>;

function eventKey(
  event: Pick<Doc<"domainEvents">, "_id">,
  suffix: string,
): string {
  return buildIdempotencyKey(["outbox", String(event._id), suffix]);
}

function asString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new Error(`Event payload missing string field: ${field}`);
  }
  return value;
}

function asNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Event payload missing numeric field: ${field}`);
  }
  return value;
}

function asBookingStatus(value: unknown, field: string): string {
  const status = asString(value, field);
  if (!BOOKING_STATUSES.has(status)) {
    throw new Error(`Invalid booking status in payload.${field}: ${status}`);
  }
  return status;
}

function snapshotVerifiedFlag(snapshot: string | undefined): boolean | null {
  if (!snapshot) return null;
  try {
    const parsed: unknown = JSON.parse(snapshot);
    if (isRecord(parsed) && typeof parsed.verified === "boolean") {
      return parsed.verified;
    }
  } catch {
    // fall back to persisted payment status
  }
  return null;
}

async function loadBoundedScan<Row>(
  scan: Promise<{ rows: Row[]; truncated: boolean }>,
  overflowMessage: string,
): Promise<Array<Row>> {
  const result = await scan;
  if (result.truncated) throw new Error(overflowMessage);
  return result.rows;
}

async function loadBookingForEventSafe(args: HandlerArgs) {
  const { ctx, providers, payload, event } = args;
  const bookingIdRaw = asString(payload.bookingId, "bookingId");
  if (bookingIdRaw !== event.aggregateId) {
    throw new Error(
      `Event payload bookingId does not match aggregateId (${event.aggregateId})`,
    );
  }
  const bookingId = ctx.db.normalizeId("bookings", bookingIdRaw);
  if (!bookingId) throw new Error(`Invalid bookingId: ${bookingIdRaw}`);
  const booking = await providers.bookings.getBookingById(ctx, bookingId);
  if (!booking) return null;
  if (event.organizationId !== booking.organizationId) {
    throw new Error(
      "Event organizationId does not match booking organizationId",
    );
  }
  const participant = await providers.identity.getProfileById(
    ctx,
    booking.participantProfileId,
  );
  return {
    booking,
    participantName: participant?.name ?? "Participant",
  };
}

/**
 * Gate booking-derived effects on the booking's moderation verdict: clean
 * returns "clean"; flagged/failed returns null (skip content effects);
 * pending/legacy throws to defer/retry until moderation resolves.
 */
function bookingEffectModerationStatus(
  booking: Doc<"bookings">,
): ModerationStatus | null {
  if (booking.moderationStatus === "clean") return "clean";
  if (
    booking.moderationStatus === "flagged" ||
    booking.moderationStatus === "failed"
  ) {
    return null;
  }
  throw new Error(
    "Booking moderation pending: deferring booking-derived effects until moderation resolves",
  );
}

async function bookingThreadForEvent(
  args: HandlerArgs,
  booking: Doc<"bookings">,
) {
  const { ctx, providers } = args;
  const memberProfileIds = [booking.participantProfileId];
  if (booking.assignedStaffProfileId) {
    memberProfileIds.push(booking.assignedStaffProfileId);
  }
  return await providers.comms.ensureEntityConversation(ctx, {
    organizationId: booking.organizationId,
    linkedType: "booking",
    linkedId: booking._id,
    title: `Booking: ${booking.title}`,
    memberProfileIds,
  });
}

async function postBookingSystemMessage(
  handlerArgs: HandlerArgs,
  booking: Doc<"bookings">,
  message: {
    content: string;
    moderationStatus: ModerationStatus;
    idempotencyKey: string;
  },
): Promise<void> {
  const { ctx, providers } = handlerArgs;
  const { conversationId, threadId } = await bookingThreadForEvent(
    handlerArgs,
    booking,
  );
  await providers.comms.postSystemMessage(ctx, {
    organizationId: booking.organizationId,
    conversationId,
    threadId,
    content: message.content,
    moderationStatus: message.moderationStatus,
    idempotencyKey: message.idempotencyKey,
  });
}

async function enqueueBookingEmail(
  handlerArgs: HandlerArgs,
  booking: Doc<"bookings">,
  email: {
    templateKey: string;
    payload: Record<string, string | number | boolean>;
    idempotencyKey: string;
  },
): Promise<void> {
  const { ctx, providers, event } = handlerArgs;
  await providers.notify.enqueueNotification(ctx, {
    organizationId: booking.organizationId,
    recipientProfileId: booking.participantProfileId,
    channel: "email",
    templateKey: email.templateKey,
    eventType: event.eventType,
    aggregateType: "booking",
    aggregateId: booking._id,
    payload: email.payload,
    idempotencyKey: email.idempotencyKey,
  });
}

async function emitBookingContent(
  args: HandlerArgs,
  booking: Doc<"bookings">,
  content: {
    moderationStatus: ModerationStatus;
    content: string;
    messageKey: string;
    email?: {
      templateKey: string;
      payload: Record<string, string | number | boolean>;
      idempotencyKey: string;
    };
  },
): Promise<void> {
  await postBookingSystemMessage(args, booking, {
    content: content.content,
    moderationStatus: content.moderationStatus,
    idempotencyKey: content.messageKey,
  });
  if (content.email) {
    await enqueueBookingEmail(args, booking, content.email);
  }
}

async function cancelBookingReminders(
  args: HandlerArgs,
  booking: Doc<"bookings">,
): Promise<void> {
  const { ctx, providers } = args;
  await providers.notify.cancelRemindersForAggregate(ctx, {
    organizationId: booking.organizationId,
    aggregateType: "booking",
    aggregateId: booking._id,
  });
}

async function loadBookingLines(args: HandlerArgs, bookingId: Id<"bookings">) {
  const { ctx, providers } = args;
  return await loadBoundedScan(
    providers.bookings.listBookingLineDocsByBooking(ctx, {
      bookingId,
      limit: MAX_BOOKING_LINES_SCAN,
    }),
    "Too many booking lines for outbox event handling",
  );
}

async function bookingReferenceTime(
  args: HandlerArgs,
  booking: Doc<"bookings">,
): Promise<number | null> {
  const { ctx, providers } = args;
  if (booking.occurrenceId) {
    const occurrence = await providers.events.getOccurrenceById(ctx, {
      organizationId: booking.organizationId,
      occurrenceId: booking.occurrenceId,
    });
    if (occurrence) {
      return occurrence.startsAt;
    }
  }
  const lines = await loadBookingLines(args, booking._id);
  const starts = lines
    .map((line) => line.startsAt)
    .filter((start) => Number.isSafeInteger(start))
    .sort((a, b) => a - b);
  return starts[0] ?? null;
}

async function scheduleBookingReminders(
  args: HandlerArgs,
  booking: Doc<"bookings">,
  participantName: string,
  referenceTime: number,
): Promise<void> {
  const { ctx, providers } = args;
  await providers.notify.scheduleReminders(ctx, {
    organizationId: booking.organizationId,
    recipientProfileId: booking.participantProfileId,
    aggregateType: "booking",
    aggregateId: booking._id,
    reminderKey: "booking.upcoming",
    referenceTime,
    context: {
      bookingTitle: booking.title,
      participantName,
      startsAt: new Date(referenceTime).toISOString(),
    },
  });
}

async function maybeScheduleBookingReminders(
  args: HandlerArgs,
  booking: Doc<"bookings">,
  participantName: string,
): Promise<void> {
  const referenceTime = await bookingReferenceTime(args, booking);
  if (referenceTime !== null) {
    await scheduleBookingReminders(
      args,
      booking,
      participantName,
      referenceTime,
    );
  }
}

async function loadOccurrenceForEvent(args: HandlerArgs) {
  const { ctx, providers, payload, event } = args;
  const occurrenceIdRaw = asString(payload.occurrenceId, "occurrenceId");
  if (occurrenceIdRaw !== event.aggregateId) {
    throw new Error(
      `Event payload occurrenceId does not match aggregateId (${event.aggregateId})`,
    );
  }
  const occurrenceId = ctx.db.normalizeId("occurrences", occurrenceIdRaw);
  if (!occurrenceId) {
    throw new Error(`Invalid occurrenceId: ${occurrenceIdRaw}`);
  }
  const occurrence =
    event.organizationId === undefined
      ? null
      : await providers.events.getOccurrenceById(ctx, {
          organizationId: event.organizationId,
          occurrenceId,
        });
  if (!occurrence) {
    throw new Error(
      `Occurrence not found: ${occurrenceIdRaw} (or organizationId does not match occurrence organizationId)`,
    );
  }
  const eventType = await providers.events.getEventTypeById(ctx, {
    organizationId: occurrence.organizationId,
    eventTypeId: occurrence.eventTypeId,
  });
  if (!eventType) {
    throw new Error(`Event type not found for occurrence ${occurrenceIdRaw}`);
  }
  return { occurrence, eventType };
}

async function loadTrustedPayment(
  args: HandlerArgs,
  booking: Doc<"bookings">,
): Promise<Doc<"payments">> {
  const { ctx, providers, payload } = args;
  const paymentIdRaw = asString(payload.paymentId, "paymentId");
  const paymentId = ctx.db.normalizeId("payments", paymentIdRaw);
  if (!paymentId) throw new Error(`Invalid paymentId: ${paymentIdRaw}`);
  const payment = await providers.payments.getPaymentById(ctx, {
    organizationId: booking.organizationId,
    paymentId,
  });
  if (!payment) throw new Error(`Payment not found: ${paymentIdRaw}`);
  if (payment.bookingId !== booking._id) {
    throw new Error("Payment does not belong to this booking");
  }
  if (payment.kind !== "payment") {
    throw new Error("Referenced payment row is not a payment");
  }
  return payment;
}

async function listLinkedBookings(
  args: HandlerArgs,
  occurrence: Doc<"occurrences">,
): Promise<Array<Doc<"bookings">>> {
  const { ctx, providers } = args;
  return (
    await loadBoundedScan(
      providers.bookings.listBookingDocsByOccurrence(ctx, {
        occurrenceId: occurrence._id,
        limit: MAX_LINKED_BOOKINGS_SCAN,
      }),
      "Too many linked bookings for outbox event handling",
    )
  ).filter((booking) => booking.organizationId === occurrence.organizationId);
}

async function handleBookingCreated(args: HandlerArgs): Promise<void> {
  const { event } = args;
  const loaded = await loadBookingForEventSafe(args);
  if (!loaded) return;
  const { booking, participantName } = loaded;
  if (booking.status !== "pending" && booking.status !== "approved") return;
  const moderationStatus = bookingEffectModerationStatus(booking);
  if (moderationStatus === null) return;
  await emitBookingContent(args, booking, {
    moderationStatus,
    content: `Booking created: ${booking.title}.`,
    messageKey: eventKey(event, "system-message"),
    email: {
      templateKey: "booking.created",
      payload: {
        bookingTitle: booking.title,
        participantName,
        totalCents: booking.totalCents,
        kind: booking.kind,
      },
      idempotencyKey: eventKey(event, "notification:booking.created"),
    },
  });
  await maybeScheduleBookingReminders(args, booking, participantName);
}

async function handleBookingStatusChanged(args: HandlerArgs): Promise<void> {
  const { payload, ctx, event, providers } = args;
  const loaded = await loadBookingForEventSafe(args);
  if (!loaded) return;
  const { booking, participantName } = loaded;
  const from = asBookingStatus(payload.from, "from");
  const to = asBookingStatus(payload.to, "to");
  if (booking.status !== to) return;
  if (to === "rejected") {
    await cancelBookingReminders(args, booking);
  } else if (to === "completed" || to === "paid" || to === "claimed") {
    await providers.notify.cancelScheduledRemindersForAggregate(ctx, {
      organizationId: booking.organizationId,
      aggregateType: "booking",
      aggregateId: booking._id,
      reason: "Booking status is terminal",
      limit: 500,
    });
  }
  if (to === "pending" && (from === "cancelled" || from === "rejected")) {
    await providers.notify.cancelPendingNotificationsForAggregate(ctx, {
      organizationId: booking.organizationId,
      aggregateType: "booking",
      aggregateId: booking._id,
      reason: "Booking reactivated",
      templateKeys: STALE_REACTIVATION_TEMPLATES,
      limit: 500,
    });
  }
  const moderationStatus = bookingEffectModerationStatus(booking);
  if (moderationStatus === null) return;
  await emitBookingContent(args, booking, {
    moderationStatus,
    content: `Booking status changed: ${from} -> ${to}.`,
    messageKey: eventKey(event, "system-message"),
    ...(to !== "cancelled" && {
      email: {
        templateKey: "booking.statusChanged",
        payload: { bookingTitle: booking.title, participantName, from, to },
        idempotencyKey: eventKey(event, "notification:booking.statusChanged"),
      },
    }),
  });
  if (to === "pending" || to === "approved") {
    await maybeScheduleBookingReminders(args, booking, participantName);
  }
  if (to === "cancelled" || to === "rejected" || to === "claimed") {
    const deadline = booking.archivalDeadline;
    const delay =
      deadline !== undefined
        ? Math.max(0, deadline - Date.now())
        : ARCHIVAL_DELAY_MS;
    await ctx.scheduler.runAfter(
      delay,
      internal.comms.chat.archiveConversationForBooking,
      { bookingId: booking._id },
    );
  }
}

async function handleBookingCancelled(args: HandlerArgs): Promise<void> {
  const { event } = args;
  const loaded = await loadBookingForEventSafe(args);
  if (!loaded) return;
  const { booking, participantName } = loaded;
  if (booking.status !== "cancelled") return;
  await cancelBookingReminders(args, booking);
  const moderationStatus = bookingEffectModerationStatus(booking);
  if (moderationStatus === null) return;
  await emitBookingContent(args, booking, {
    moderationStatus,
    content: `Booking cancelled: ${booking.title}.`,
    messageKey: eventKey(event, "system-message"),
    email: {
      templateKey: "booking.cancelled",
      payload: { bookingTitle: booking.title, participantName },
      idempotencyKey: eventKey(event, "notification:booking.cancelled"),
    },
  });
}

async function handlePaymentRecorded(args: HandlerArgs): Promise<void> {
  const { event } = args;
  const loaded = await loadBookingForEventSafe(args);
  if (!loaded) return;
  const { booking, participantName } = loaded;
  const payment = await loadTrustedPayment(args, booking);
  if (payment.status === "void") return;
  const amountCents = payment.amountCents;
  const reference = payment.reference;
  const verified =
    snapshotVerifiedFlag(event.snapshot) ?? payment.status === "recorded";
  if (verified && payment.status !== "recorded") return;
  const templateKey = verified ? "payment.recorded" : "payment.submitted";
  const dedupeKey = eventKey(event, templateKey);
  const moderationStatus = bookingEffectModerationStatus(booking);
  if (moderationStatus === null) return;
  await emitBookingContent(args, booking, {
    moderationStatus,
    content: verified
      ? `Payment recorded: ${amountCents} minor units (ref ${reference}).`
      : `Payment submitted for verification: ${amountCents} minor units (ref ${reference}).`,
    messageKey: dedupeKey,
    email: {
      templateKey,
      payload: {
        bookingTitle: booking.title,
        participantName,
        amountCents,
        reference,
        verified,
      },
      idempotencyKey: dedupeKey,
    },
  });
}

async function handlePaymentRefunded(args: HandlerArgs): Promise<void> {
  const { payload, ctx, event, providers } = args;
  const loaded = await loadBookingForEventSafe(args);
  if (!loaded) return;
  const { booking, participantName } = loaded;
  let amountCents = asNumber(payload.amountCents, "amountCents");
  if (payload.refundId !== undefined) {
    const refundIdRaw = asString(payload.refundId, "refundId");
    const refundId = ctx.db.normalizeId("payments", refundIdRaw);
    if (!refundId) throw new Error(`Invalid refundId: ${refundIdRaw}`);
    const refund = await providers.payments.getPaymentById(ctx, {
      organizationId: booking.organizationId,
      paymentId: refundId,
    });
    if (!refund) throw new Error(`Refund not found: ${refundIdRaw}`);
    if (refund.bookingId !== booking._id || refund.kind !== "refund") {
      throw new Error("Refund does not belong to this booking/organization");
    }
    if (refund.status !== "recorded") return;
    amountCents = refund.amountCents;
  }
  if (!Number.isInteger(amountCents) || amountCents < 0) {
    throw new Error("Refund amountCents must be a non-negative integer");
  }
  const moderationStatus = bookingEffectModerationStatus(booking);
  if (moderationStatus === null) return;
  await emitBookingContent(args, booking, {
    moderationStatus,
    content: `Refund issued: ${amountCents} minor units.`,
    messageKey: eventKey(event, "system-message"),
    email: {
      templateKey: "payment.refunded",
      payload: { bookingTitle: booking.title, participantName, amountCents },
      idempotencyKey: eventKey(event, "notification:payment.refunded"),
    },
  });
}

async function collectSeatHoldingRegistrationRecipients(
  args: HandlerArgs,
  occurrence: Doc<"occurrences">,
  excludedProfileIds: ReadonlySet<Id<"userProfile">>,
) {
  const { ctx, providers } = args;
  const registrations = await loadBoundedScan(
    providers.events.listRegistrationDocsByOccurrence(ctx, {
      occurrenceId: occurrence._id,
      limit: MAX_OCCURRENCE_REGISTRATIONS_SCAN,
    }),
    "Too many registrations for outbox event handling",
  );
  return registrations
    .filter(
      (registration) =>
        registration.organizationId === occurrence.organizationId &&
        providers.events.isSeatHoldingStatus(registration.status) &&
        !excludedProfileIds.has(registration.participantProfileId),
    )
    .map((registration) => ({
      registrationId: registration._id,
      participantProfileId: registration.participantProfileId,
    }));
}

interface OccurrenceRescheduleSchedule {
  startsAt: number;
  endsAt: number;
  previousStartsAt: number;
  previousEndsAt: number;
  startsAtIso: string;
  endsAtIso: string;
}

async function notifyRescheduledBookings(
  args: HandlerArgs,
  occurrence: Doc<"occurrences">,
  schedule: OccurrenceRescheduleSchedule,
): Promise<Set<Id<"userProfile">>> {
  const { ctx, providers, event } = args;
  const linkedBookings = (await listLinkedBookings(args, occurrence)).filter(
    (booking) =>
      booking.status !== "cancelled" && booking.status !== "rejected",
  );
  const linkedParticipantIds = new Set<Id<"userProfile">>();
  const newDurationMinutes = (schedule.endsAt - schedule.startsAt) / 60_000;
  for (const booking of linkedBookings) {
    const moderationStatus = bookingEffectModerationStatus(booking);
    if (moderationStatus === null) continue;
    linkedParticipantIds.add(booking.participantProfileId);
    const lines = await loadBookingLines(args, booking._id);
    const movingLines = lines.filter(
      (line) =>
        line.organizationId === booking.organizationId &&
        line.startsAt === schedule.previousStartsAt &&
        line.endsAt === schedule.previousEndsAt &&
        !(
          line.startsAt === schedule.startsAt &&
          line.endsAt === schedule.endsAt &&
          line.durationMinutes === newDurationMinutes
        ),
    );
    if (movingLines.length > 0) {
      await providers.bookings.moveBookingLinesForOccurrenceReschedule(ctx, {
        organizationId: booking.organizationId,
        startsAt: schedule.startsAt,
        endsAt: schedule.endsAt,
        movingLines,
      });
    }
    await postBookingSystemMessage(args, booking, {
      content: `Occurrence rescheduled to ${schedule.startsAtIso}.`,
      moderationStatus,
      idempotencyKey: eventKey(event, `system-message:${booking._id}`),
    });
    const participant = await providers.identity.getProfileById(
      ctx,
      booking.participantProfileId,
    );
    await cancelBookingReminders(args, booking);
    await scheduleBookingReminders(
      args,
      booking,
      participant?.name ?? "Participant",
      schedule.startsAt,
    );
    await enqueueBookingEmail(args, booking, {
      templateKey: "booking.rescheduled",
      payload: {
        title: booking.title,
        startsAt: schedule.startsAtIso,
        endsAt: schedule.endsAtIso,
      },
      idempotencyKey: eventKey(
        event,
        `notification:booking.rescheduled:${booking._id}`,
      ),
    });
  }
  return linkedParticipantIds;
}

async function notifyRescheduledRegistrations(
  args: HandlerArgs,
  occurrence: Doc<"occurrences">,
  eventType: Doc<"eventTypes">,
  schedule: OccurrenceRescheduleSchedule,
  excludedProfileIds: ReadonlySet<Id<"userProfile">>,
): Promise<void> {
  const { ctx, providers, event } = args;
  const recipients = await collectSeatHoldingRegistrationRecipients(
    args,
    occurrence,
    excludedProfileIds,
  );
  for (const recipient of recipients) {
    await providers.notify.enqueueNotification(ctx, {
      organizationId: occurrence.organizationId,
      recipientProfileId: recipient.participantProfileId,
      channel: "email",
      templateKey: "occurrence.rescheduled",
      eventType: event.eventType,
      aggregateType: "occurrence",
      aggregateId: occurrence._id,
      payload: {
        eventTypeName: eventType.name,
        startsAt: schedule.startsAtIso,
        endsAt: schedule.endsAtIso,
      },
      idempotencyKey: eventKey(
        event,
        `notification:occurrence.rescheduled:${recipient.registrationId}`,
      ),
    });
  }
}

async function handleOccurrenceRescheduled(args: HandlerArgs): Promise<void> {
  const { payload } = args;
  const { occurrence, eventType } = await loadOccurrenceForEvent(args);
  const startsAt =
    payload.startsAt !== undefined
      ? asNumber(payload.startsAt, "startsAt")
      : occurrence.startsAt;
  const endsAt =
    payload.endsAt !== undefined
      ? asNumber(payload.endsAt, "endsAt")
      : occurrence.endsAt;
  const previousStartsAt =
    payload.previousStartsAt !== undefined
      ? asNumber(payload.previousStartsAt, "previousStartsAt")
      : startsAt;
  const previousEndsAt =
    payload.previousEndsAt !== undefined
      ? asNumber(payload.previousEndsAt, "previousEndsAt")
      : endsAt;
  const changed = Array.isArray(payload.changed)
    ? payload.changed.filter(
        (value): value is string => typeof value === "string",
      )
    : [];
  const scheduleChanged =
    startsAt !== previousStartsAt ||
    endsAt !== previousEndsAt ||
    changed.includes("startsAt") ||
    changed.includes("endsAt");
  if (!scheduleChanged) return;
  if (occurrence.status !== "scheduled") return;
  if (occurrence.startsAt !== startsAt || occurrence.endsAt !== endsAt) return;
  const schedule: OccurrenceRescheduleSchedule = {
    startsAt,
    endsAt,
    previousStartsAt,
    previousEndsAt,
    startsAtIso: new Date(startsAt).toISOString(),
    endsAtIso: new Date(endsAt).toISOString(),
  };
  const linkedParticipantIds = await notifyRescheduledBookings(
    args,
    occurrence,
    schedule,
  );
  await notifyRescheduledRegistrations(
    args,
    occurrence,
    eventType,
    schedule,
    linkedParticipantIds,
  );
}

async function handleOccurrenceCancelledState(
  args: HandlerArgs,
): Promise<void> {
  const { payload, ctx, providers } = args;
  const { occurrence } = await loadOccurrenceForEvent(args);
  if (occurrence.status !== "cancelled") return;
  const actorProfileRaw = asString(payload.actorProfileId, "actorProfileId");
  const actorProfileId = ctx.db.normalizeId("userProfile", actorProfileRaw);
  if (!actorProfileId) {
    throw new Error(`Invalid actorProfileId: ${actorProfileRaw}`);
  }
  const membership = await providers.identity.getMembershipForOrgUser(
    ctx,
    occurrence.organizationId,
    actorProfileId,
  );
  const roleKind = orgActorKindForRole(activeMembershipOrgRole(membership));
  const actorKind: "owner" | "admin" | "staff" =
    roleKind === "owner" || roleKind === "admin" ? roleKind : "staff";
  const activeLinkedBookings = (
    await listLinkedBookings(args, occurrence)
  ).filter(
    (booking) =>
      booking.status !== "cancelled" && booking.status !== "rejected",
  );
  for (const booking of activeLinkedBookings) {
    if (booking.status !== "pending" && booking.status !== "approved") {
      continue;
    }
    const fresh = await providers.bookings.getBookingById(ctx, booking._id);
    if (!fresh || (fresh.status !== "pending" && fresh.status !== "approved")) {
      continue;
    }
    await providers.bookings.transitionBooking(ctx, {
      booking: fresh,
      to: "cancelled",
      actorKind,
      actorProfileId,
    });
  }
}

async function handleOccurrenceCancelledEffect(
  args: HandlerArgs,
): Promise<void> {
  const { payload, ctx, event, providers } = args;
  const { occurrence, eventType } = await loadOccurrenceForEvent(args);
  if (occurrence.status !== "cancelled") return;
  const linkedBookings = await listLinkedBookings(args, occurrence);
  const linkedParticipantIds = new Set<Id<"userProfile">>();
  const recipientIds = new Set<Id<"userProfile">>();
  for (const booking of linkedBookings) {
    if (booking.status !== "rejected") {
      linkedParticipantIds.add(booking.participantProfileId);
    }
    if (
      booking.status !== "pending" &&
      booking.status !== "approved" &&
      booking.status !== "cancelled" &&
      booking.status !== "rejected"
    ) {
      recipientIds.add(booking.participantProfileId);
    }
  }
  if (Array.isArray(payload.notifyProfileIds)) {
    for (const value of payload.notifyProfileIds) {
      if (typeof value !== "string") continue;
      const profileId = ctx.db.normalizeId("userProfile", value);
      if (!profileId || linkedParticipantIds.has(profileId)) continue;
      recipientIds.add(profileId);
    }
  } else {
    const registrations = await collectSeatHoldingRegistrationRecipients(
      args,
      occurrence,
      linkedParticipantIds,
    );
    for (const registration of registrations) {
      recipientIds.add(registration.participantProfileId);
    }
  }
  const startsAtIso = new Date(occurrence.startsAt).toISOString();
  for (const recipientProfileId of recipientIds) {
    await providers.notify.enqueueNotification(ctx, {
      organizationId: occurrence.organizationId,
      recipientProfileId,
      channel: "email",
      templateKey: "occurrence.cancelled",
      eventType: event.eventType,
      aggregateType: "occurrence",
      aggregateId: occurrence._id,
      payload: { eventTypeName: eventType.name, startsAt: startsAtIso },
      idempotencyKey: eventKey(
        event,
        `notification:occurrence.cancelled:${recipientProfileId}`,
      ),
    });
  }
}

async function handleOccurrenceCancelledLegacy(args: HandlerArgs) {
  await handleOccurrenceCancelledState(args);
  await handleOccurrenceCancelledEffect(args);
}

async function handleBookingUpdated(args: HandlerArgs): Promise<void> {
  const { event } = args;
  const loaded = await loadBookingForEventSafe(args);
  if (!loaded) return;
  const { booking } = loaded;
  if (CLOSED_BOOKING_STATUSES.has(booking.status)) return;
  const moderationStatus = bookingEffectModerationStatus(booking);
  if (moderationStatus === null) return;
  await emitBookingContent(args, booking, {
    moderationStatus,
    content: "Booking details updated.",
    messageKey: eventKey(event, "system-message"),
  });
}

export const EFFECT_HANDLERS: Record<string, DomainEventHandler> = {
  "booking.created": handleBookingCreated,
  "booking.statusChanged": handleBookingStatusChanged,
  "booking.cancelled": handleBookingCancelled,
  "payment.recorded": handlePaymentRecorded,
  "payment.refunded": handlePaymentRefunded,
  "occurrence.rescheduled": handleOccurrenceRescheduled,
  "occurrence.cancelled": handleOccurrenceCancelledEffect,
  "booking.updated": handleBookingUpdated,
};

export const STATE_HANDLERS: Record<string, DomainEventHandler> = {
  "occurrence.cancelled": handleOccurrenceCancelledState,
};

function lookupHandler(
  handlers: Record<string, DomainEventHandler>,
  eventType: string,
): DomainEventHandler | undefined {
  return Object.hasOwn(handlers, eventType) ? handlers[eventType] : undefined;
}

export function getEffectHandler(
  eventType: string,
): DomainEventHandler | undefined {
  return lookupHandler(EFFECT_HANDLERS, eventType);
}

export function getStateHandler(
  eventType: string,
): DomainEventHandler | undefined {
  return lookupHandler(STATE_HANDLERS, eventType);
}

export function getLegacyHandler(
  eventType: string,
): DomainEventHandler | undefined {
  if (eventType === "occurrence.cancelled") {
    return handleOccurrenceCancelledLegacy;
  }
  return getEffectHandler(eventType);
}
