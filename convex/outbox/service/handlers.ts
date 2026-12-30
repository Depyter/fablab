// Domain-event handlers for the outbox service.
//
// Handlers are organized by lane:
// - `STATE_HANDLERS` run essential business-state projection only (no
//   notifications/webhook fanout); failures retry and block dependent effects.
// - `EFFECT_HANDLERS` run best-effort side effects (conversation messages,
//   email notifications, reminders, archival scheduling). Webhook fanout is
//   applied by the processor after effect handlers.
// - Legacy rows without a lane run the combined handler sequentially so
//   existing pending rows preserve their prior behavior.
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
// Matches `MAX_OCCURRENCE_BOOKING_SCAN` (2000) in `bookingsManage.ts` and
// `MAX_REGISTRATION_SCAN` (2000) in `registrations.ts` so occurrences allowed by
// cancel/update mutations never exceed outbox handler scan bounds.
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

type HandlerCtx = Pick<MutationCtx, "db" | "scheduler">;
export type DomainEventHandler = (
  payload: Record<string, unknown>,
  ctx: HandlerCtx,
  event: Doc<"domainEvents">,
  providers: OutboxProviders,
) => Promise<void>;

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

async function loadBookingForEventSafe(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  providers: OutboxProviders,
  payload: Record<string, unknown>,
  event: Doc<"domainEvents">,
): Promise<{
  booking: Doc<"bookings">;
  participantName: string;
} | null> {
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
 * Gate booking-derived effects on the booking's text-moderation verdict.
 * Booking titles and payment references are user-derived content: they must
 * never reach system messages, conversation titles, email payloads, or
 * reminder contexts while moderation is unresolved. Returns the explicit
 * `"clean"` status for the caller to pass to `postSystemMessage` when the
 * booking is clean; returns `null` for flagged/failed bookings so the caller
 * skips content-bearing effects entirely (non-content cleanup already done
 * by the handler still commits); throws a retryable error for pending
 * bookings (and legacy rows with no stored verdict, which the strict
 * moderation gate also treats as not visible) so the outbox backoff retries
 * the effect until moderation resolves to clean (emit) or flagged/failed
 * (skip) instead of leaking or dead-lettering on the first attempt.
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
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  providers: OutboxProviders,
  booking: Doc<"bookings">,
): Promise<{
  conversationId: Id<"commsConversations">;
  threadId: Id<"commsThreads">;
}> {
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
  ctx: HandlerCtx,
  providers: OutboxProviders,
  booking: Doc<"bookings">,
  args: {
    content: string;
    moderationStatus: ModerationStatus;
    idempotencyKey: string;
  },
): Promise<void> {
  const { conversationId, threadId } = await bookingThreadForEvent(
    ctx,
    providers,
    booking,
  );
  await providers.comms.postSystemMessage(ctx, {
    organizationId: booking.organizationId,
    conversationId,
    threadId,
    content: args.content,
    moderationStatus: args.moderationStatus,
    idempotencyKey: args.idempotencyKey,
  });
}

async function enqueueBookingEmail(
  ctx: HandlerCtx,
  providers: OutboxProviders,
  booking: Doc<"bookings">,
  args: {
    templateKey: string;
    eventType: string;
    payload: Record<string, string | number | boolean>;
    idempotencyKey: string;
  },
): Promise<void> {
  await providers.notify.enqueueNotification(ctx, {
    organizationId: booking.organizationId,
    recipientProfileId: booking.participantProfileId,
    channel: "email",
    templateKey: args.templateKey,
    eventType: args.eventType,
    aggregateType: "booking",
    aggregateId: booking._id,
    payload: args.payload,
    idempotencyKey: args.idempotencyKey,
  });
}

async function bookingReferenceTime(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  providers: OutboxProviders,
  booking: Doc<"bookings">,
): Promise<number | null> {
  if (booking.occurrenceId) {
    const occurrence = await providers.events.getOccurrenceById(ctx, {
      organizationId: booking.organizationId,
      occurrenceId: booking.occurrenceId,
    });
    if (occurrence) {
      return occurrence.startsAt;
    }
  }
  const lines = await loadBoundedScan(
    providers.bookings.listBookingLineDocsByBooking(ctx, {
      bookingId: booking._id,
      limit: MAX_BOOKING_LINES_SCAN,
    }),
    "Too many booking lines for outbox event handling",
  );
  const starts = lines
    .map((line) => line.startsAt)
    .filter((start) => Number.isSafeInteger(start))
    .sort((a, b) => a - b);
  // Deterministic: earliest line start (never Date.now()), so replays and
  // reschedules derive identical reminder keys.
  return starts[0] ?? null;
}

async function scheduleBookingReminders(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  providers: OutboxProviders,
  booking: Doc<"bookings">,
  participantName: string,
  referenceTime: number,
): Promise<void> {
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

/**
 * Drop stale pending cancellation/status notifications when a booking is
 * reactivated. Other pending notifications (booking.created, payment receipts)
 * remain deliverable. Delegates the bounded scan/patch/audit to the notify
 * service's selective aggregate cancellation helper.
 */
async function cancelStaleBookingNotifications(
  ctx: Pick<MutationCtx, "db">,
  providers: OutboxProviders,
  args: { organizationId: Id<"organizations">; bookingId: Id<"bookings"> },
): Promise<number> {
  return await providers.notify.cancelPendingNotificationsForAggregate(ctx, {
    organizationId: args.organizationId,
    aggregateType: "booking",
    aggregateId: args.bookingId,
    reason: "Booking reactivated",
    templateKeys: STALE_REACTIVATION_TEMPLATES,
    limit: 500,
  });
}

/**
 * Cancel only scheduled reminders for an aggregate (leave pending
 * notifications alone). Delegates to the notify service's selective helper.
 */
async function cancelScheduledRemindersOnly(
  ctx: Pick<MutationCtx, "db">,
  providers: OutboxProviders,
  args: {
    organizationId: Id<"organizations">;
    aggregateType: string;
    aggregateId: string;
  },
): Promise<number> {
  return await providers.notify.cancelScheduledRemindersForAggregate(ctx, {
    organizationId: args.organizationId,
    aggregateType: args.aggregateType,
    aggregateId: args.aggregateId,
    reason: "Booking status is terminal",
    limit: 500,
  });
}

async function loadOccurrenceForEvent(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  providers: OutboxProviders,
  payload: Record<string, unknown>,
  event: Doc<"domainEvents">,
): Promise<{
  occurrence: Doc<"occurrences">;
  eventType: Doc<"eventTypes">;
}> {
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
  // `getOccurrenceById` is organization-scoped; the combined message keeps
  // the historical "not found" / org-mismatch diagnostics distinguishable by
  // existing callers while routing through the events service boundary.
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
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  providers: OutboxProviders,
  booking: Doc<"bookings">,
  payload: Record<string, unknown>,
): Promise<Doc<"payments">> {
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

async function handleBookingCreated(
  payload: Record<string, unknown>,
  ctx: HandlerCtx,
  event: Doc<"domainEvents">,
  providers: OutboxProviders,
): Promise<void> {
  const loaded = await loadBookingForEventSafe(ctx, providers, payload, event);
  if (!loaded) return;
  const { booking, participantName } = loaded;
  // Stale created event after the booking already moved to a terminal state:
  // do not send the created email or re-schedule reminders.
  if (booking.status !== "pending" && booking.status !== "approved") return;
  const moderationStatus = bookingEffectModerationStatus(booking);
  if (moderationStatus === null) return;
  await postBookingSystemMessage(ctx, providers, booking, {
    content: `Booking created: ${booking.title}.`,
    moderationStatus,
    idempotencyKey: eventKey(event, "system-message"),
  });
  await enqueueBookingEmail(ctx, providers, booking, {
    templateKey: "booking.created",
    eventType: event.eventType,
    payload: {
      bookingTitle: booking.title,
      participantName,
      totalCents: booking.totalCents,
      kind: booking.kind,
    },
    idempotencyKey: eventKey(event, "notification:booking.created"),
  });
  const referenceTime = await bookingReferenceTime(ctx, providers, booking);
  if (referenceTime !== null) {
    await scheduleBookingReminders(
      ctx,
      providers,
      booking,
      participantName,
      referenceTime,
    );
  }
}

async function handleBookingStatusChanged(
  payload: Record<string, unknown>,
  ctx: HandlerCtx,
  event: Doc<"domainEvents">,
  providers: OutboxProviders,
): Promise<void> {
  const loaded = await loadBookingForEventSafe(ctx, providers, payload, event);
  if (!loaded) return;
  const { booking, participantName } = loaded;
  const from = asString(payload.from, "from");
  const to = asString(payload.to, "to");
  if (!BOOKING_STATUSES.has(from)) {
    throw new Error(`Invalid booking status in payload.from: ${from}`);
  }
  if (!BOOKING_STATUSES.has(to)) {
    throw new Error(`Invalid booking status in payload.to: ${to}`);
  }
  // Stale status event (e.g. cancellation followed by reactivation before
  // the worker ran): never apply old terminal side effects to live state.
  if (booking.status !== to) return;
  if (to === "rejected") {
    // Rejected has no twin event; cancel reminders + pending notifications
    // before enqueueing the rejected status notification.
    await providers.notify.cancelRemindersForAggregate(ctx, {
      organizationId: booking.organizationId,
      aggregateType: "booking",
      aggregateId: booking._id,
    });
  } else if (to === "completed" || to === "paid" || to === "claimed") {
    // Terminal reminder cleanup without cancelling pending payment/receipt
    // notifications.
    await cancelScheduledRemindersOnly(ctx, providers, {
      organizationId: booking.organizationId,
      aggregateType: "booking",
      aggregateId: booking._id,
    });
  }
  // Twin-event contract: booking.cancelled owns cancellation of reminders
  // and pending notifications for to==="cancelled" (avoid cancelling the
  // cancellation notification in either event order).
  if (to === "pending" && (from === "cancelled" || from === "rejected")) {
    // Drop stale pending cancellation/status notifications before the
    // reactivated status notification is enqueued.
    await cancelStaleBookingNotifications(ctx, providers, {
      organizationId: booking.organizationId,
      bookingId: booking._id,
    });
  }
  // Non-content cleanup above (reminder/notification cancellation) commits
  // even for flagged bookings; content-bearing effects below are gated on
  // the booking moderation verdict (title-bearing conversation, system
  // message, email payload, reminder contexts, archival scheduling).
  const moderationStatus = bookingEffectModerationStatus(booking);
  if (moderationStatus === null) return;
  await postBookingSystemMessage(ctx, providers, booking, {
    content: `Booking status changed: ${from} -> ${to}.`,
    moderationStatus,
    idempotencyKey: eventKey(event, "system-message"),
  });
  if (to !== "cancelled") {
    await enqueueBookingEmail(ctx, providers, booking, {
      templateKey: "booking.statusChanged",
      eventType: event.eventType,
      payload: {
        bookingTitle: booking.title,
        participantName,
        from,
        to,
      },
      idempotencyKey: eventKey(event, "notification:booking.statusChanged"),
    });
  }
  if (to === "pending" || to === "approved") {
    const referenceTime = await bookingReferenceTime(ctx, providers, booking);
    if (referenceTime !== null) {
      await scheduleBookingReminders(
        ctx,
        providers,
        booking,
        participantName,
        referenceTime,
      );
    }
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

async function handleBookingCancelled(
  payload: Record<string, unknown>,
  ctx: HandlerCtx,
  event: Doc<"domainEvents">,
  providers: OutboxProviders,
): Promise<void> {
  const loaded = await loadBookingForEventSafe(ctx, providers, payload, event);
  if (!loaded) return;
  const { booking } = loaded;
  // If the booking was reactivated (or otherwise moved) before this event
  // ran, do not cancel newer reminders/notifications or notify stale state.
  if (booking.status !== "cancelled") return;
  await providers.notify.cancelRemindersForAggregate(ctx, {
    organizationId: booking.organizationId,
    aggregateType: "booking",
    aggregateId: booking._id,
  });
  const moderationStatus = bookingEffectModerationStatus(booking);
  if (moderationStatus === null) return;
  await postBookingSystemMessage(ctx, providers, booking, {
    content: `Booking cancelled: ${booking.title}.`,
    moderationStatus,
    idempotencyKey: eventKey(event, "system-message"),
  });
  await enqueueBookingEmail(ctx, providers, booking, {
    templateKey: "booking.cancelled",
    eventType: event.eventType,
    payload: {
      bookingTitle: booking.title,
      participantName: loaded.participantName,
    },
    idempotencyKey: eventKey(event, "notification:booking.cancelled"),
  });
}

async function handlePaymentRecorded(
  payload: Record<string, unknown>,
  ctx: HandlerCtx,
  event: Doc<"domainEvents">,
  providers: OutboxProviders,
): Promise<void> {
  const loaded = await loadBookingForEventSafe(ctx, providers, payload, event);
  if (!loaded) return;
  const { booking, participantName } = loaded;
  const payment = await loadTrustedPayment(ctx, providers, booking, payload);
  // Voided payments never produce submission/recorded notifications.
  if (payment.status === "void") return;
  // Amounts/references always come from the persisted payment. Verification
  // uses the immutable event-time snapshot so a submission event queued
  // before staff confirmation still renders payment.submitted, while the
  // subsequent confirmation event renders payment.recorded.
  const amountCents = payment.amountCents;
  const reference = payment.reference;
  let verified = payment.status === "recorded";
  const snapshotVerified = snapshotVerifiedFlag(event.snapshot);
  if (snapshotVerified !== null) verified = snapshotVerified;
  // Live-state validation: cannot announce a verified payment that is no
  // longer recorded (e.g. legacy stale snapshot).
  if (verified && payment.status !== "recorded") return;
  const templateKey = verified ? "payment.recorded" : "payment.submitted";
  const dedupeKey = eventKey(event, templateKey);
  // The system message and email relay the user-supplied payment reference
  // and booking title: gate on the booking moderation verdict first.
  const moderationStatus = bookingEffectModerationStatus(booking);
  if (moderationStatus === null) return;
  await postBookingSystemMessage(ctx, providers, booking, {
    content: verified
      ? `Payment recorded: ${amountCents} minor units (ref ${reference}).`
      : `Payment submitted for verification: ${amountCents} minor units (ref ${reference}).`,
    moderationStatus,
    idempotencyKey: dedupeKey,
  });
  await enqueueBookingEmail(ctx, providers, booking, {
    templateKey,
    eventType: event.eventType,
    payload: {
      bookingTitle: booking.title,
      participantName,
      amountCents,
      reference,
      verified,
    },
    idempotencyKey: dedupeKey,
  });
}

async function handlePaymentRefunded(
  payload: Record<string, unknown>,
  ctx: HandlerCtx,
  event: Doc<"domainEvents">,
  providers: OutboxProviders,
): Promise<void> {
  const loaded = await loadBookingForEventSafe(ctx, providers, payload, event);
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
  await postBookingSystemMessage(ctx, providers, booking, {
    content: `Refund issued: ${amountCents} minor units.`,
    moderationStatus,
    idempotencyKey: eventKey(event, "system-message"),
  });
  await enqueueBookingEmail(ctx, providers, booking, {
    templateKey: "payment.refunded",
    eventType: event.eventType,
    payload: {
      bookingTitle: booking.title,
      participantName,
      amountCents,
    },
    idempotencyKey: eventKey(event, "notification:payment.refunded"),
  });
}

interface SeatHoldingRegistrationRecipient {
  registrationId: Id<"registrations">;
  participantProfileId: Id<"userProfile">;
}

async function collectSeatHoldingRegistrationRecipients(
  ctx: HandlerCtx,
  providers: OutboxProviders,
  occurrence: Doc<"occurrences">,
  excludedProfileIds: ReadonlySet<Id<"userProfile">>,
): Promise<Array<SeatHoldingRegistrationRecipient>> {
  const registrations = await loadBoundedScan(
    providers.events.listRegistrationDocsByOccurrence(ctx, {
      occurrenceId: occurrence._id,
      limit: MAX_OCCURRENCE_REGISTRATIONS_SCAN,
    }),
    "Too many registrations for outbox event handling",
  );
  const recipients: Array<SeatHoldingRegistrationRecipient> = [];
  for (const registration of registrations) {
    if (registration.organizationId !== occurrence.organizationId) continue;
    if (!providers.events.isSeatHoldingStatus(registration.status)) continue;
    if (excludedProfileIds.has(registration.participantProfileId)) continue;
    recipients.push({
      registrationId: registration._id,
      participantProfileId: registration.participantProfileId,
    });
  }
  return recipients;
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
  ctx: HandlerCtx,
  providers: OutboxProviders,
  event: Doc<"domainEvents">,
  occurrence: Doc<"occurrences">,
  schedule: OccurrenceRescheduleSchedule,
): Promise<Set<Id<"userProfile">>> {
  const linkedBookings = (
    await loadBoundedScan(
      providers.bookings.listBookingDocsByOccurrence(ctx, {
        occurrenceId: occurrence._id,
        limit: MAX_LINKED_BOOKINGS_SCAN,
      }),
      "Too many linked bookings for outbox event handling",
    )
  ).filter(
    (booking) =>
      booking.organizationId === occurrence.organizationId &&
      booking.status !== "cancelled" &&
      booking.status !== "rejected",
  );
  const linkedParticipantIds = new Set<Id<"userProfile">>();
  const newDurationMinutes = (schedule.endsAt - schedule.startsAt) / 60_000;
  for (const booking of linkedBookings) {
    // Per-booking gate: a flagged/failed booking's reschedule effects (line
    // moves relayed with its title, system message, reminder contexts,
    // title-bearing email) are skipped without affecting other bookings; a
    // pending booking throws so the whole effect retries after moderation
    // resolves. The participant is deliberately not added to
    // linkedParticipantIds for skipped bookings, so a seat-holding
    // registration holder still gets the booking-title-free occurrence email.
    const moderationStatus = bookingEffectModerationStatus(booking);
    if (moderationStatus === null) continue;
    linkedParticipantIds.add(booking.participantProfileId);
    const lines = await loadBoundedScan(
      providers.bookings.listBookingLineDocsByBooking(ctx, {
        bookingId: booking._id,
        limit: MAX_BOOKING_LINES_SCAN,
      }),
      "Too many booking lines for outbox event handling",
    );
    const movingLines = lines.filter(
      (line) =>
        line.organizationId === booking.organizationId &&
        line.startsAt === schedule.previousStartsAt &&
        line.endsAt === schedule.previousEndsAt &&
        // Only update lines still tracking the previous occurrence window;
        // intentionally different booking lines stay untouched.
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
    await postBookingSystemMessage(ctx, providers, booking, {
      content: `Occurrence rescheduled to ${schedule.startsAtIso}.`,
      moderationStatus,
      idempotencyKey: eventKey(event, `system-message:${booking._id}`),
    });
    const participant = await providers.identity.getProfileById(
      ctx,
      booking.participantProfileId,
    );
    await providers.notify.cancelRemindersForAggregate(ctx, {
      organizationId: booking.organizationId,
      aggregateType: "booking",
      aggregateId: booking._id,
    });
    await scheduleBookingReminders(
      ctx,
      providers,
      booking,
      participant?.name ?? "Participant",
      schedule.startsAt,
    );
    await enqueueBookingEmail(ctx, providers, booking, {
      templateKey: "booking.rescheduled",
      eventType: event.eventType,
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
  ctx: HandlerCtx,
  providers: OutboxProviders,
  event: Doc<"domainEvents">,
  occurrence: Doc<"occurrences">,
  eventType: Doc<"eventTypes">,
  schedule: OccurrenceRescheduleSchedule,
  excludedProfileIds: ReadonlySet<Id<"userProfile">>,
): Promise<void> {
  const recipients = await collectSeatHoldingRegistrationRecipients(
    ctx,
    providers,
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

async function handleOccurrenceRescheduled(
  payload: Record<string, unknown>,
  ctx: HandlerCtx,
  event: Doc<"domainEvents">,
  providers: OutboxProviders,
): Promise<void> {
  const { occurrence, eventType } = await loadOccurrenceForEvent(
    ctx,
    providers,
    payload,
    event,
  );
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
  // Stale reschedule events (a later reschedule already moved the live
  // occurrence, or it was cancelled/completed) must not patch lines or
  // notify a window that is no longer current.
  if (occurrence.status !== "scheduled") return;
  if (occurrence.startsAt !== startsAt || occurrence.endsAt !== endsAt) {
    return;
  }
  const schedule: OccurrenceRescheduleSchedule = {
    startsAt,
    endsAt,
    previousStartsAt,
    previousEndsAt,
    startsAtIso: new Date(startsAt).toISOString(),
    endsAtIso: new Date(endsAt).toISOString(),
  };
  const linkedParticipantIds = await notifyRescheduledBookings(
    ctx,
    providers,
    event,
    occurrence,
    schedule,
  );
  await notifyRescheduledRegistrations(
    ctx,
    providers,
    event,
    occurrence,
    eventType,
    schedule,
    linkedParticipantIds,
  );
}

/**
 * State projection for occurrence cancellation: cascade linked pending or
 * approved bookings to `cancelled` using the live occurrence/booking state.
 * Kept separate from notifications so an effect failure cannot strand the
 * cancellation cascade (and vice versa).
 */
async function handleOccurrenceCancelledState(
  payload: Record<string, unknown>,
  ctx: HandlerCtx,
  event: Doc<"domainEvents">,
  providers: OutboxProviders,
): Promise<void> {
  const { occurrence } = await loadOccurrenceForEvent(
    ctx,
    providers,
    payload,
    event,
  );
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
  // Missing/inactive/member memberships keep the historical "staff" fallback.
  const roleKind = orgActorKindForRole(activeMembershipOrgRole(membership));
  const actorKind: "owner" | "admin" | "staff" =
    roleKind === "owner" || roleKind === "admin" ? roleKind : "staff";
  const linkedBookings = (
    await loadBoundedScan(
      providers.bookings.listBookingDocsByOccurrence(ctx, {
        occurrenceId: occurrence._id,
        limit: MAX_LINKED_BOOKINGS_SCAN,
      }),
      "Too many linked bookings for outbox event handling",
    )
  ).filter((booking) => booking.organizationId === occurrence.organizationId);
  const activeLinkedBookings = linkedBookings.filter(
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

/**
 * Effect projection for occurrence cancellation: cancel occurrence pending
 * notifications before enqueueing participant/registration cancellation
 * notifications. Webhook fanout happens in the processor after this handler.
 */
async function handleOccurrenceCancelledEffect(
  payload: Record<string, unknown>,
  ctx: HandlerCtx,
  event: Doc<"domainEvents">,
  providers: OutboxProviders,
): Promise<void> {
  const { occurrence, eventType } = await loadOccurrenceForEvent(
    ctx,
    providers,
    payload,
    event,
  );
  if (occurrence.status !== "cancelled") return;
  const linkedBookings = (
    await loadBoundedScan(
      providers.bookings.listBookingDocsByOccurrence(ctx, {
        occurrenceId: occurrence._id,
        limit: MAX_LINKED_BOOKINGS_SCAN,
      }),
      "Too many linked bookings for outbox event handling",
    )
  ).filter((booking) => booking.organizationId === occurrence.organizationId);
  // After the state lane cancels linked pending/approved bookings, their
  // participants are excluded here (they receive their booking cancellation
  // notifications), while linked bookings that were already past pending/
  // approval (completed/paid/claimed) are notified directly because they have
  // no cancellation event of their own.
  const linkedParticipantIds = new Set<Id<"userProfile">>();
  for (const booking of linkedBookings) {
    if (booking.status === "rejected") continue;
    linkedParticipantIds.add(booking.participantProfileId);
  }
  const recipientIds: Array<Id<"userProfile">> = [];
  const seenRecipients = new Set<Id<"userProfile">>();
  const addRecipient = (profileId: Id<"userProfile">) => {
    if (seenRecipients.has(profileId)) return;
    seenRecipients.add(profileId);
    recipientIds.push(profileId);
  };
  for (const booking of linkedBookings) {
    if (
      booking.status === "pending" ||
      booking.status === "approved" ||
      booking.status === "cancelled" ||
      booking.status === "rejected"
    ) {
      continue;
    }
    addRecipient(booking.participantProfileId);
  }
  if (Array.isArray(payload.notifyProfileIds)) {
    for (const value of payload.notifyProfileIds) {
      if (typeof value !== "string") continue;
      const profileId = ctx.db.normalizeId("userProfile", value);
      if (!profileId) continue;
      if (
        seenRecipients.has(profileId) ||
        linkedParticipantIds.has(profileId)
      ) {
        continue;
      }
      addRecipient(profileId);
    }
  } else {
    const registrations = await collectSeatHoldingRegistrationRecipients(
      ctx,
      providers,
      occurrence,
      linkedParticipantIds,
    );
    for (const registration of registrations) {
      if (seenRecipients.has(registration.participantProfileId)) continue;
      addRecipient(registration.participantProfileId);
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
      payload: {
        eventTypeName: eventType.name,
        startsAt: startsAtIso,
      },
      idempotencyKey: eventKey(
        event,
        `notification:occurrence.cancelled:${recipientProfileId}`,
      ),
    });
  }
}

async function handleOccurrenceCancelledLegacy(
  payload: Record<string, unknown>,
  ctx: HandlerCtx,
  event: Doc<"domainEvents">,
  providers: OutboxProviders,
): Promise<void> {
  await handleOccurrenceCancelledState(payload, ctx, event, providers);
  await handleOccurrenceCancelledEffect(payload, ctx, event, providers);
}

async function handleBookingUpdated(
  payload: Record<string, unknown>,
  ctx: HandlerCtx,
  event: Doc<"domainEvents">,
  providers: OutboxProviders,
): Promise<void> {
  const loaded = await loadBookingForEventSafe(ctx, providers, payload, event);
  if (!loaded) return;
  const { booking } = loaded;
  if (CLOSED_BOOKING_STATUSES.has(booking.status)) return;
  const moderationStatus = bookingEffectModerationStatus(booking);
  if (moderationStatus === null) return;
  await postBookingSystemMessage(ctx, providers, booking, {
    content: "Booking details updated.",
    moderationStatus,
    idempotencyKey: eventKey(event, "system-message"),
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

export function getEffectHandler(
  eventType: string,
): DomainEventHandler | undefined {
  if (!Object.hasOwn(EFFECT_HANDLERS, eventType)) return undefined;
  return EFFECT_HANDLERS[eventType];
}

export function getStateHandler(
  eventType: string,
): DomainEventHandler | undefined {
  if (!Object.hasOwn(STATE_HANDLERS, eventType)) return undefined;
  return STATE_HANDLERS[eventType];
}

export function getLegacyHandler(
  eventType: string,
): DomainEventHandler | undefined {
  if (eventType === "occurrence.cancelled") {
    return handleOccurrenceCancelledLegacy;
  }
  return getEffectHandler(eventType);
}
