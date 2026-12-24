// Phase 3 domain-event outbox: mutations emit events in the same
// transaction; processDomainEvents (internalAction) dispatches them to
// consumers one event per mutation so a failing handler rolls back all of its
// writes. Phase 4 consumers: comms system messages (booking conversation),
// notification queue enqueue, and reminder scheduling/cancellation.
// Handlers are awaited, idempotent per event id, retried with exponential
// backoff, and dead-letter after 5 failed attempts (consumedAt set + audited).
import { ConvexError, v } from "convex/values";
import {
  idempotencyKey as buildIdempotencyKey,
  retryBackoffSeconds,
} from "../../shared/notifications";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
} from "../_generated/server";
import { ensureEntityConversation, postSystemMessage } from "../comms/chat";
import { SEAT_HOLDING } from "../events/registrations";
import { writeAudit } from "../lib/audit";
import {
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import { enqueueNotification } from "../notify/queue";
import {
  cancelRemindersForAggregate,
  scheduleReminders,
} from "../notify/reminders";
import { transitionBooking } from "./lifecycle";

export { emitDomainEvent } from "./events";

const MAX_EVENT_ATTEMPTS = 5;
const ARCHIVAL_DELAY_MS = 24 * 60 * 60 * 1000;
const MAX_BOOKING_LINES_SCAN = 500;
const MAX_LINKED_BOOKINGS_SCAN = 500;
const MAX_OCCURRENCE_REGISTRATIONS_SCAN = 1000;
const MAX_AGGREGATE_ORDER_SCAN = 500;
const MAX_DUE_COUNT_SCAN = 200;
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

function assertLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
    throw new ConvexError("limit must be an integer in [1, 200]");
  }
}

async function loadBookingLinesBounded(
  ctx: MutationCtx,
  bookingId: Id<"bookings">,
): Promise<Array<Doc<"bookingLines">>> {
  const rows = await ctx.db
    .query("bookingLines")
    .withIndex("by_booking", (q) => q.eq("bookingId", bookingId))
    .take(MAX_BOOKING_LINES_SCAN + 1);
  if (rows.length > MAX_BOOKING_LINES_SCAN) {
    throw new ConvexError("Too many booking lines for outbox event handling");
  }
  return rows;
}

async function loadLinkedBookingsBounded(
  ctx: MutationCtx,
  occurrenceId: Id<"occurrences">,
): Promise<Array<Doc<"bookings">>> {
  const rows = await ctx.db
    .query("bookings")
    .withIndex("by_occurrence", (q) => q.eq("occurrenceId", occurrenceId))
    .take(MAX_LINKED_BOOKINGS_SCAN + 1);
  if (rows.length > MAX_LINKED_BOOKINGS_SCAN) {
    throw new ConvexError("Too many linked bookings for outbox event handling");
  }
  return rows;
}

async function loadOccurrenceRegistrationsBounded(
  ctx: MutationCtx,
  occurrenceId: Id<"occurrences">,
): Promise<Array<Doc<"registrations">>> {
  const rows = await ctx.db
    .query("registrations")
    .withIndex("by_occurrence_status", (q) =>
      q.eq("occurrenceId", occurrenceId),
    )
    .take(MAX_OCCURRENCE_REGISTRATIONS_SCAN + 1);
  if (rows.length > MAX_OCCURRENCE_REGISTRATIONS_SCAN) {
    throw new ConvexError("Too many registrations for outbox event handling");
  }
  return rows;
}

/**
 * Cancel only scheduled reminders for an aggregate (leave pending
 * notifications alone). cancelRemindersForAggregate also cancels pending
 * notifications, which is wrong for paid/completed/claimed bookings where
 * payment/receipt emails must still deliver.
 */
const STALE_REACTIVATION_TEMPLATES = new Set([
  "booking.cancelled",
  "booking.statusChanged",
]);

/**
 * Drop stale pending cancellation/status notifications when a booking is
 * reactivated. Other pending notifications (booking.created, payment receipts)
 * remain deliverable. Bounded scan with explicit overflow error.
 */
async function cancelStaleBookingNotifications(
  ctx: MutationCtx,
  args: { organizationId: Id<"organizations">; bookingId: Id<"bookings"> },
): Promise<number> {
  const rows = await ctx.db
    .query("notifications")
    .withIndex("by_org_aggregate", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("aggregateType", "booking")
        .eq("aggregateId", args.bookingId),
    )
    .take(501);
  if (rows.length > 500) {
    throw new ConvexError(
      "Too many notifications for booking outbox event handling",
    );
  }
  let cancelled = 0;
  for (const row of rows) {
    if (row.status !== "pending") continue;
    if (!STALE_REACTIVATION_TEMPLATES.has(row.templateKey)) continue;
    await ctx.db.patch("notifications", row._id, {
      status: "cancelled",
      lastError: "Booking reactivated",
    });
    cancelled++;
  }
  if (cancelled > 0) {
    await writeAudit(ctx, {
      organizationId: args.organizationId,
      action: "notifications.cancelledForAggregate",
      targetType: "notificationBatch",
      targetId: args.bookingId,
      details: `cancelled=${cancelled} reason=Booking reactivated`,
    });
  }
  return cancelled;
}

async function cancelScheduledRemindersOnly(
  ctx: MutationCtx,
  args: {
    organizationId: Id<"organizations">;
    aggregateType: string;
    aggregateId: string;
  },
): Promise<number> {
  const rows = await ctx.db
    .query("reminders")
    .withIndex("by_aggregate", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("aggregateType", args.aggregateType)
        .eq("aggregateId", args.aggregateId),
    )
    .take(500);
  let cancelled = 0;
  for (const row of rows) {
    if (row.status !== "scheduled") continue;
    await ctx.db.patch("reminders", row._id, {
      status: "cancelled",
      lastError: "Booking status is terminal",
    });
    cancelled++;
  }
  return cancelled;
}

type DomainEventRecord = Pick<
  Doc<"domainEvents">,
  | "_id"
  | "organizationId"
  | "aggregateType"
  | "aggregateId"
  | "eventType"
  | "snapshot"
>;

type DomainEventHandler = (
  payload: Record<string, unknown>,
  ctx: MutationCtx,
  event: DomainEventRecord,
) => Promise<void>;

function eventKey(event: DomainEventRecord, suffix: string): string {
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

async function loadBookingForEventSafe(
  ctx: MutationCtx,
  payload: Record<string, unknown>,
  event: DomainEventRecord,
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
  const booking = await ctx.db.get("bookings", bookingId);
  if (!booking) return null;
  if (event.organizationId !== booking.organizationId) {
    throw new Error(
      "Event organizationId does not match booking organizationId",
    );
  }
  const participant = await ctx.db.get(
    "userProfile",
    booking.participantProfileId,
  );
  return {
    booking,
    participantName: participant?.name ?? "Participant",
  };
}

async function bookingThreadForEvent(
  ctx: MutationCtx,
  booking: Doc<"bookings">,
): Promise<{
  conversationId: Id<"commsConversations">;
  threadId: Id<"commsThreads">;
}> {
  const memberProfileIds = [booking.participantProfileId];
  if (booking.assignedStaffProfileId) {
    memberProfileIds.push(booking.assignedStaffProfileId);
  }
  return ensureEntityConversation(ctx, {
    organizationId: booking.organizationId,
    linkedType: "booking",
    linkedId: booking._id,
    title: `Booking: ${booking.title}`,
    memberProfileIds,
  });
}

async function bookingReferenceTime(
  ctx: MutationCtx,
  booking: Doc<"bookings">,
): Promise<number | null> {
  if (booking.occurrenceId) {
    const occurrence = await ctx.db.get("occurrences", booking.occurrenceId);
    if (occurrence && occurrence.organizationId === booking.organizationId) {
      return occurrence.startsAt;
    }
  }
  const lines = await loadBookingLinesBounded(ctx, booking._id);
  const starts = lines
    .map((line) => line.startsAt)
    .filter((start) => Number.isSafeInteger(start))
    .sort((a, b) => a - b);
  // Deterministic: earliest line start (never Date.now()), so replays and
  // reschedules derive identical reminder keys.
  return starts[0] ?? null;
}

async function scheduleBookingReminders(
  ctx: MutationCtx,
  booking: Doc<"bookings">,
  participantName: string,
  referenceTime: number,
): Promise<void> {
  await scheduleReminders(ctx, {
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

async function loadOccurrenceForEvent(
  ctx: MutationCtx,
  payload: Record<string, unknown>,
  event: DomainEventRecord,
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
  const occurrence = await ctx.db.get("occurrences", occurrenceId);
  if (!occurrence) {
    throw new Error(`Occurrence not found: ${occurrenceIdRaw}`);
  }
  if (
    event.organizationId !== undefined &&
    event.organizationId !== occurrence.organizationId
  ) {
    throw new Error(
      "Event organizationId does not match occurrence organizationId",
    );
  }
  const eventType = await ctx.db.get("eventTypes", occurrence.eventTypeId);
  if (!eventType || eventType.organizationId !== occurrence.organizationId) {
    throw new Error(`Event type not found for occurrence ${occurrenceIdRaw}`);
  }
  return { occurrence, eventType };
}

function isSeatHoldingStatus(status: string): boolean {
  return (SEAT_HOLDING as ReadonlyArray<string>).includes(status);
}

async function loadTrustedPayment(
  ctx: MutationCtx,
  booking: Doc<"bookings">,
  payload: Record<string, unknown>,
): Promise<Doc<"payments">> {
  const paymentIdRaw = asString(payload.paymentId, "paymentId");
  const paymentId = ctx.db.normalizeId("payments", paymentIdRaw);
  if (!paymentId) throw new Error(`Invalid paymentId: ${paymentIdRaw}`);
  const payment = await ctx.db.get("payments", paymentId);
  if (!payment) throw new Error(`Payment not found: ${paymentIdRaw}`);
  if (payment.organizationId !== booking.organizationId) {
    throw new Error("Payment does not belong to the booking organization");
  }
  if (payment.bookingId !== booking._id) {
    throw new Error("Payment does not belong to this booking");
  }
  if (payment.kind !== "payment") {
    throw new Error("Referenced payment row is not a payment");
  }
  return payment;
}

const HANDLERS: Record<string, DomainEventHandler> = {
  "booking.created": async (payload, ctx, event) => {
    const loaded = await loadBookingForEventSafe(ctx, payload, event);
    if (!loaded) return;
    const { booking, participantName } = loaded;
    // Stale created event after the booking already moved to a terminal state:
    // do not send the created email or re-schedule reminders.
    if (booking.status !== "pending" && booking.status !== "approved") return;
    const { conversationId, threadId } = await bookingThreadForEvent(
      ctx,
      booking,
    );
    await postSystemMessage(ctx, {
      organizationId: booking.organizationId,
      conversationId,
      threadId,
      content: `Booking created: ${booking.title}.`,
      idempotencyKey: eventKey(event, "system-message"),
    });
    await enqueueNotification(ctx, {
      organizationId: booking.organizationId,
      recipientProfileId: booking.participantProfileId,
      channel: "email",
      templateKey: "booking.created",
      eventType: event.eventType,
      aggregateType: "booking",
      aggregateId: booking._id,
      payload: {
        bookingTitle: booking.title,
        participantName,
        totalCents: booking.totalCents,
        kind: booking.kind,
      },
      idempotencyKey: eventKey(event, "notification:booking.created"),
    });
    const referenceTime = await bookingReferenceTime(ctx, booking);
    if (referenceTime !== null) {
      await scheduleBookingReminders(
        ctx,
        booking,
        participantName,
        referenceTime,
      );
    }
  },
  "booking.statusChanged": async (payload, ctx, event) => {
    const loaded = await loadBookingForEventSafe(ctx, payload, event);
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
      await cancelRemindersForAggregate(ctx, {
        organizationId: booking.organizationId,
        aggregateType: "booking",
        aggregateId: booking._id,
      });
    } else if (to === "completed" || to === "paid" || to === "claimed") {
      // Terminal reminder cleanup without cancelling pending payment/receipt
      // notifications.
      await cancelScheduledRemindersOnly(ctx, {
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
      await cancelStaleBookingNotifications(ctx, {
        organizationId: booking.organizationId,
        bookingId: booking._id,
      });
    }
    const { conversationId, threadId } = await bookingThreadForEvent(
      ctx,
      booking,
    );
    await postSystemMessage(ctx, {
      organizationId: booking.organizationId,
      conversationId,
      threadId,
      content: `Booking status changed: ${from} -> ${to}.`,
      idempotencyKey: eventKey(event, "system-message"),
    });
    if (to !== "cancelled") {
      await enqueueNotification(ctx, {
        organizationId: booking.organizationId,
        recipientProfileId: booking.participantProfileId,
        channel: "email",
        templateKey: "booking.statusChanged",
        eventType: event.eventType,
        aggregateType: "booking",
        aggregateId: booking._id,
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
      const referenceTime = await bookingReferenceTime(ctx, booking);
      if (referenceTime !== null) {
        await scheduleBookingReminders(
          ctx,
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
  },
  "booking.cancelled": async (payload, ctx, event) => {
    const loaded = await loadBookingForEventSafe(ctx, payload, event);
    if (!loaded) return;
    const { booking, participantName } = loaded;
    // If the booking was reactivated (or otherwise moved) before this event
    // ran, do not cancel newer reminders/notifications or notify stale state.
    if (booking.status !== "cancelled") return;
    await cancelRemindersForAggregate(ctx, {
      organizationId: booking.organizationId,
      aggregateType: "booking",
      aggregateId: booking._id,
    });
    const { conversationId, threadId } = await bookingThreadForEvent(
      ctx,
      booking,
    );
    await postSystemMessage(ctx, {
      organizationId: booking.organizationId,
      conversationId,
      threadId,
      content: `Booking cancelled: ${booking.title}.`,
      idempotencyKey: eventKey(event, "system-message"),
    });
    await enqueueNotification(ctx, {
      organizationId: booking.organizationId,
      recipientProfileId: booking.participantProfileId,
      channel: "email",
      templateKey: "booking.cancelled",
      eventType: event.eventType,
      aggregateType: "booking",
      aggregateId: booking._id,
      payload: {
        bookingTitle: booking.title,
        participantName,
      },
      idempotencyKey: eventKey(event, "notification:booking.cancelled"),
    });
  },
  "payment.recorded": async (payload, ctx, event) => {
    const loaded = await loadBookingForEventSafe(ctx, payload, event);
    if (!loaded) return;
    const { booking, participantName } = loaded;
    const payment = await loadTrustedPayment(ctx, booking, payload);
    // Voided payments never produce submission/recorded notifications.
    if (payment.status === "void") return;
    // Amounts/references always come from the persisted payment. Verification
    // uses the immutable event-time snapshot so a submission event queued
    // before staff confirmation still renders payment.submitted, while the
    // subsequent confirmation event renders payment.recorded.
    const amountCents = payment.amountCents;
    const reference = payment.reference;
    let verified = payment.status === "recorded";
    if (event.snapshot) {
      try {
        const parsed: unknown = JSON.parse(event.snapshot);
        if (
          parsed &&
          typeof parsed === "object" &&
          "verified" in parsed &&
          typeof (parsed as { verified?: unknown }).verified === "boolean"
        ) {
          verified = (parsed as { verified: boolean }).verified;
        }
      } catch {
        // fall back to persisted payment status
      }
    }
    // Live-state validation: cannot announce a verified payment that is no
    // longer recorded (e.g. legacy stale snapshot).
    if (verified && payment.status !== "recorded") return;
    const templateKey = verified ? "payment.recorded" : "payment.submitted";
    const dedupeKey = eventKey(event, templateKey);
    const { conversationId, threadId } = await bookingThreadForEvent(
      ctx,
      booking,
    );
    await postSystemMessage(ctx, {
      organizationId: booking.organizationId,
      conversationId,
      threadId,
      content: verified
        ? `Payment recorded: ${amountCents} minor units (ref ${reference}).`
        : `Payment submitted for verification: ${amountCents} minor units (ref ${reference}).`,
      idempotencyKey: dedupeKey,
    });
    await enqueueNotification(ctx, {
      organizationId: booking.organizationId,
      recipientProfileId: booking.participantProfileId,
      channel: "email",
      templateKey,
      eventType: event.eventType,
      aggregateType: "booking",
      aggregateId: booking._id,
      payload: {
        bookingTitle: booking.title,
        participantName,
        amountCents,
        reference,
        verified,
      },
      idempotencyKey: dedupeKey,
    });
  },
  "payment.refunded": async (payload, ctx, event) => {
    const loaded = await loadBookingForEventSafe(ctx, payload, event);
    if (!loaded) return;
    const { booking, participantName } = loaded;
    let amountCents = asNumber(payload.amountCents, "amountCents");
    if (payload.refundId !== undefined) {
      const refundIdRaw = asString(payload.refundId, "refundId");
      const refundId = ctx.db.normalizeId("payments", refundIdRaw);
      if (!refundId) throw new Error(`Invalid refundId: ${refundIdRaw}`);
      const refund = await ctx.db.get("payments", refundId);
      if (!refund) throw new Error(`Refund not found: ${refundIdRaw}`);
      if (
        refund.organizationId !== booking.organizationId ||
        refund.bookingId !== booking._id ||
        refund.kind !== "refund"
      ) {
        throw new Error("Refund does not belong to this booking/organization");
      }
      if (refund.status !== "recorded") return;
      amountCents = refund.amountCents;
    }
    if (!Number.isInteger(amountCents) || amountCents < 0) {
      throw new Error("Refund amountCents must be a non-negative integer");
    }
    const { conversationId, threadId } = await bookingThreadForEvent(
      ctx,
      booking,
    );
    await postSystemMessage(ctx, {
      organizationId: booking.organizationId,
      conversationId,
      threadId,
      content: `Refund issued: ${amountCents} minor units.`,
      idempotencyKey: eventKey(event, "system-message"),
    });
    await enqueueNotification(ctx, {
      organizationId: booking.organizationId,
      recipientProfileId: booking.participantProfileId,
      channel: "email",
      templateKey: "payment.refunded",
      eventType: event.eventType,
      aggregateType: "booking",
      aggregateId: booking._id,
      payload: {
        bookingTitle: booking.title,
        participantName,
        amountCents,
      },
      idempotencyKey: eventKey(event, "notification:payment.refunded"),
    });
  },
  "occurrence.rescheduled": async (payload, ctx, event) => {
    const { occurrence, eventType } = await loadOccurrenceForEvent(
      ctx,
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
    const startsAtIso = new Date(startsAt).toISOString();
    const endsAtIso = new Date(endsAt).toISOString();
    const linkedBookings = (
      await loadLinkedBookingsBounded(ctx, occurrence._id)
    ).filter(
      (booking) =>
        booking.organizationId === occurrence.organizationId &&
        booking.status !== "cancelled" &&
        booking.status !== "rejected",
    );
    const linkedParticipantIds = new Set<Id<"userProfile">>();
    const newDurationMinutes = (endsAt - startsAt) / 60_000;
    for (const booking of linkedBookings) {
      linkedParticipantIds.add(booking.participantProfileId);
      const lines = await loadBookingLinesBounded(ctx, booking._id);
      for (const line of lines) {
        if (line.organizationId !== booking.organizationId) continue;
        // Only update lines still tracking the previous occurrence window;
        // intentionally different booking lines stay untouched.
        if (
          line.startsAt !== previousStartsAt ||
          line.endsAt !== previousEndsAt
        ) {
          continue;
        }
        if (
          line.startsAt === startsAt &&
          line.endsAt === endsAt &&
          line.durationMinutes === newDurationMinutes
        ) {
          continue;
        }
        await ctx.db.patch("bookingLines", line._id, {
          startsAt,
          endsAt,
          durationMinutes: newDurationMinutes,
        });
      }
      const { conversationId, threadId } = await bookingThreadForEvent(
        ctx,
        booking,
      );
      await postSystemMessage(ctx, {
        organizationId: booking.organizationId,
        conversationId,
        threadId,
        content: `Occurrence rescheduled to ${startsAtIso}.`,
        idempotencyKey: eventKey(event, `system-message:${booking._id}`),
      });
      const participant = await ctx.db.get(
        "userProfile",
        booking.participantProfileId,
      );
      await cancelRemindersForAggregate(ctx, {
        organizationId: booking.organizationId,
        aggregateType: "booking",
        aggregateId: booking._id,
      });
      await scheduleBookingReminders(
        ctx,
        booking,
        participant?.name ?? "Participant",
        startsAt,
      );
      await enqueueNotification(ctx, {
        organizationId: booking.organizationId,
        recipientProfileId: booking.participantProfileId,
        channel: "email",
        templateKey: "booking.rescheduled",
        eventType: event.eventType,
        aggregateType: "booking",
        aggregateId: booking._id,
        payload: {
          title: booking.title,
          startsAt: startsAtIso,
          endsAt: endsAtIso,
        },
        idempotencyKey: eventKey(
          event,
          `notification:booking.rescheduled:${booking._id}`,
        ),
      });
    }
    const registrations = await loadOccurrenceRegistrationsBounded(
      ctx,
      occurrence._id,
    );
    for (const registration of registrations) {
      if (registration.organizationId !== occurrence.organizationId) {
        continue;
      }
      if (!isSeatHoldingStatus(registration.status)) continue;
      if (linkedParticipantIds.has(registration.participantProfileId)) {
        continue;
      }
      await enqueueNotification(ctx, {
        organizationId: occurrence.organizationId,
        recipientProfileId: registration.participantProfileId,
        channel: "email",
        templateKey: "occurrence.rescheduled",
        eventType: event.eventType,
        aggregateType: "occurrence",
        aggregateId: occurrence._id,
        payload: {
          eventTypeName: eventType.name,
          startsAt: startsAtIso,
          endsAt: endsAtIso,
        },
        idempotencyKey: eventKey(
          event,
          `notification:occurrence.rescheduled:${registration._id}`,
        ),
      });
    }
  },
  "occurrence.cancelled": async (payload, ctx, event) => {
    const { occurrence, eventType } = await loadOccurrenceForEvent(
      ctx,
      payload,
      event,
    );
    if (occurrence.status !== "cancelled") return;
    const actorProfileRaw = asString(payload.actorProfileId, "actorProfileId");
    const actorProfileId = ctx.db.normalizeId("userProfile", actorProfileRaw);
    if (!actorProfileId) {
      throw new Error(`Invalid actorProfileId: ${actorProfileRaw}`);
    }
    const membership = await ctx.db
      .query("memberships")
      .withIndex("by_org_user", (q) =>
        q
          .eq("organizationId", occurrence.organizationId)
          .eq("userProfileId", actorProfileId),
      )
      .first();
    let actorKind: "owner" | "admin" | "staff" = "staff";
    if (
      membership?.status === "active" &&
      (membership.role === "owner" ||
        membership.role === "admin" ||
        membership.role === "staff")
    ) {
      actorKind = membership.role;
    }
    const linkedBookings = (
      await loadLinkedBookingsBounded(ctx, occurrence._id)
    ).filter((booking) => booking.organizationId === occurrence.organizationId);
    const activeLinkedBookings = linkedBookings.filter(
      (booking) =>
        booking.status !== "cancelled" && booking.status !== "rejected",
    );
    const linkedParticipantIds = new Set<Id<"userProfile">>(
      activeLinkedBookings.map((booking) => booking.participantProfileId),
    );
    for (const booking of activeLinkedBookings) {
      if (booking.status !== "pending" && booking.status !== "approved") {
        continue;
      }
      const fresh = await ctx.db.get("bookings", booking._id);
      if (
        !fresh ||
        (fresh.status !== "pending" && fresh.status !== "approved")
      ) {
        continue;
      }
      await transitionBooking(ctx, {
        booking: fresh,
        to: "cancelled",
        actorKind,
        actorProfileId,
      });
    }
    const recipientIds: Array<Id<"userProfile">> = [];
    const seenRecipients = new Set<Id<"userProfile">>();
    const addRecipient = (profileId: Id<"userProfile">) => {
      if (seenRecipients.has(profileId)) return;
      seenRecipients.add(profileId);
      recipientIds.push(profileId);
    };
    // Linked bookings that were not transitioned (completed/paid/claimed)
    // have no booking.cancelled event of their own; notify their participants
    // directly from the occurrence cancellation.
    for (const booking of activeLinkedBookings) {
      if (booking.status === "pending" || booking.status === "approved") {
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
      const registrations = await loadOccurrenceRegistrationsBounded(
        ctx,
        occurrence._id,
      );
      for (const registration of registrations) {
        if (registration.organizationId !== occurrence.organizationId) {
          continue;
        }
        if (!isSeatHoldingStatus(registration.status)) continue;
        if (
          seenRecipients.has(registration.participantProfileId) ||
          linkedParticipantIds.has(registration.participantProfileId)
        ) {
          continue;
        }
        addRecipient(registration.participantProfileId);
      }
    }
    const startsAtIso = new Date(occurrence.startsAt).toISOString();
    for (const recipientProfileId of recipientIds) {
      await enqueueNotification(ctx, {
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
  },
  "booking.updated": async (payload, ctx, event) => {
    const loaded = await loadBookingForEventSafe(ctx, payload, event);
    if (!loaded) return;
    const { booking } = loaded;
    if (CLOSED_BOOKING_STATUSES.has(booking.status)) return;
    const { conversationId, threadId } = await bookingThreadForEvent(
      ctx,
      booking,
    );
    await postSystemMessage(ctx, {
      organizationId: booking.organizationId,
      conversationId,
      threadId,
      content: "Booking details updated.",
      idempotencyKey: eventKey(event, "system-message"),
    });
  },
};

function getHandler(eventType: string): DomainEventHandler | undefined {
  if (!Object.hasOwn(HANDLERS, eventType)) return undefined;
  return HANDLERS[eventType];
}

export const listDueDomainEventIds = internalQuery({
  args: { limit: v.number(), now: v.number() },
  handler: async (ctx, args): Promise<Array<Id<"domainEvents">>> => {
    assertLimit(args.limit);
    if (!Number.isSafeInteger(args.now)) {
      throw new ConvexError("now must be an epoch-ms safe integer");
    }
    const rows = await ctx.db
      .query("domainEvents")
      .withIndex("by_due", (q) =>
        q.eq("consumedAt", 0).lte("nextAttemptAt", args.now),
      )
      .order("asc")
      .take(args.limit);
    // Deterministic per-aggregate creation order (stable id tie-break) so an
    // older pending event is attempted before a newer one for same aggregate.
    rows.sort(
      (a, b) =>
        a._creationTime - b._creationTime ||
        (a._id < b._id ? -1 : a._id > b._id ? 1 : 0),
    );
    return rows.map((row) => row._id);
  },
});

export const countDueDomainEvents = internalQuery({
  args: { now: v.number() },
  handler: async (ctx, args): Promise<number> => {
    if (!Number.isSafeInteger(args.now)) {
      throw new ConvexError("now must be an epoch-ms safe integer");
    }
    const rows = await ctx.db
      .query("domainEvents")
      .withIndex("by_due", (q) =>
        q.eq("consumedAt", 0).lte("nextAttemptAt", args.now),
      )
      .take(MAX_DUE_COUNT_SCAN + 1);
    return rows.length;
  },
});

async function enqueueWebhookDeliveriesForEvent(
  ctx: Pick<MutationCtx, "db">,
  event: Pick<
    Doc<"domainEvents">,
    "_id" | "organizationId" | "eventType" | "payload"
  >,
  now: number,
): Promise<number> {
  const organizationId = event.organizationId;
  if (!organizationId) return 0;
  const endpoints = await ctx.db
    .query("webhookEndpoints")
    .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
    .take(200);
  const eventId = String(event._id);
  let webhookPayload = event.payload;
  if (event.eventType === "occurrence.cancelled") {
    // notifyProfileIds is an internal outbox routing hint; never expose it to
    // webhook consumers (payload contract stays occurrenceId/eventTypeId/actor).
    try {
      const parsed: unknown = JSON.parse(event.payload);
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        !Array.isArray(parsed)
      ) {
        const sanitized = { ...(parsed as Record<string, unknown>) };
        delete sanitized.notifyProfileIds;
        webhookPayload = JSON.stringify(sanitized);
      }
    } catch {
      webhookPayload = event.payload;
    }
  }
  let enqueued = 0;
  for (const endpoint of endpoints) {
    if (!endpoint.active) continue;
    if (
      !endpoint.events.includes("*") &&
      !endpoint.events.includes(event.eventType)
    ) {
      continue;
    }
    const existing = await ctx.db
      .query("webhookDeliveries")
      .withIndex("by_event_endpoint", (q) =>
        q.eq("eventId", eventId).eq("endpointId", endpoint._id),
      )
      .first();
    if (existing) continue;
    await ctx.db.insert("webhookDeliveries", {
      organizationId,
      endpointId: endpoint._id,
      eventId,
      eventType: event.eventType,
      payload: webhookPayload,
      status: "pending",
      attempts: 0,
      nextAttemptAt: now,
    });
    enqueued++;
  }
  return enqueued;
}

export const applyDomainEventInternal = internalMutation({
  args: {
    eventId: v.id("domainEvents"),
    now: v.optional(v.number()),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{ status: "processed" | "skipped" | "missing" }> => {
    const event = await ctx.db.get("domainEvents", args.eventId);
    if (!event) return { status: "missing" };
    if (event.consumedAt !== 0) return { status: "skipped" };
    const now = args.now ?? Date.now();
    if (!Number.isSafeInteger(now)) {
      throw new ConvexError("now must be an epoch-ms safe integer");
    }
    if (args.now !== undefined && (event.nextAttemptAt ?? 0) > args.now) {
      return { status: "skipped" };
    }
    // Archived/deleted organization: never run handlers or enqueue webhooks;
    // consume the event with an auditable skip marker.
    if (event.organizationId !== undefined) {
      const organization = await ctx.db.get(
        "organizations",
        event.organizationId,
      );
      if (!organization || organization.status === "archived") {
        await ctx.db.patch("domainEvents", event._id, {
          consumedAt: now,
          nextAttemptAt: 0,
          lastError: "organization archived (skipped)",
        });
        if (organization) {
          await writeAudit(ctx, {
            organizationId: event.organizationId,
            action: "domainEvent.skipped",
            targetType: "domainEvent",
            targetId: event._id,
            details: `${event.eventType}: organization archived (skipped)`,
          });
        }
        return { status: "skipped" };
      }
    }
    // Per-aggregate ordering: if an older unconsumed event exists for the same
    // organization/aggregate/type/id, defer this event without burning an
    // attempt so handlers never observe newer state before older transitions.
    const olderEvents = await ctx.db
      .query("domainEvents")
      .withIndex("by_aggregate", (q) =>
        q
          .eq("aggregateType", event.aggregateType)
          .eq("aggregateId", event.aggregateId)
          .lt("_creationTime", event._creationTime),
      )
      .order("asc")
      .take(MAX_AGGREGATE_ORDER_SCAN);
    if (
      olderEvents.some(
        (older) =>
          older._id !== event._id &&
          older.consumedAt === 0 &&
          older.organizationId === event.organizationId,
      )
    ) {
      return { status: "skipped" };
    }
    const handler = getHandler(event.eventType);
    if (!handler) {
      throw new Error(`No handler registered for ${event.eventType}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(event.payload);
    } catch {
      throw new Error("Event payload is not valid JSON");
    }
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      throw new Error("Event payload must be a JSON object");
    }
    // Handler runs inside this single mutation transaction: any throw rolls
    // back every write the handler performed before failing.
    await handler(parsed as Record<string, unknown>, ctx, event);
    await enqueueWebhookDeliveriesForEvent(ctx, event, now);
    await ctx.db.patch("domainEvents", event._id, {
      consumedAt: now,
      attempts: (event.attempts ?? 0) + 1,
      nextAttemptAt: 0,
      lastError: undefined,
      deadLetteredAt: undefined,
    });
    return { status: "processed" };
  },
});

export const recordDomainEventFailure = internalMutation({
  args: {
    eventId: v.id("domainEvents"),
    error: v.string(),
    now: v.number(),
  },
  handler: async (
    ctx,
    args,
  ): Promise<{
    recorded: boolean;
    attempts: number;
    deadLettered: boolean;
  }> => {
    if (!Number.isSafeInteger(args.now)) {
      throw new ConvexError("now must be an epoch-ms safe integer");
    }
    const event = await ctx.db.get("domainEvents", args.eventId);
    if (event?.consumedAt !== 0) {
      return {
        recorded: false,
        attempts: event?.attempts ?? 0,
        deadLettered: false,
      };
    }
    const attempts = (event.attempts ?? 0) + 1;
    const dead = attempts >= MAX_EVENT_ATTEMPTS;
    const lastError = dead
      ? `dead-lettered after ${attempts} attempts: ${args.error}`
      : args.error;
    await ctx.db.patch("domainEvents", event._id, {
      consumedAt: dead ? args.now : 0,
      attempts,
      nextAttemptAt: dead
        ? args.now
        : args.now + retryBackoffSeconds(attempts - 1) * 1000,
      lastError,
      ...(dead ? { deadLetteredAt: args.now } : {}),
    });
    if (dead) {
      await writeAudit(ctx, {
        organizationId: event.organizationId,
        action: "domainEvent.deadLettered",
        targetType: "domainEvent",
        targetId: event._id,
        details: `${event.eventType}: ${args.error}`.slice(0, 500),
      });
      console.error(
        `Domain event ${event._id} (${event.eventType}) dead-lettered after ${attempts} attempts: ${args.error}`,
      );
    }
    return { recorded: true, attempts, deadLettered: dead };
  },
});

export const requeueDeadLetterEvent = authzMutation({
  args: { eventId: v.id("domainEvents") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    const event = await ctx.db.get("domainEvents", args.eventId);
    if (!event || event.organizationId !== org._id) {
      throw new ConvexError("Domain event not found in this organization");
    }
    const isDeadLettered =
      event.consumedAt !== 0 &&
      (event.deadLetteredAt !== undefined ||
        (event.attempts >= MAX_EVENT_ATTEMPTS && Boolean(event.lastError)));
    if (!isDeadLettered) {
      throw new ConvexError("Domain event is not dead-lettered");
    }
    await ctx.db.patch("domainEvents", event._id, {
      consumedAt: 0,
      attempts: 0,
      nextAttemptAt: 0,
      lastError: undefined,
      deadLetteredAt: undefined,
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "domainEvent.requeued",
      targetType: "domainEvent",
      targetId: event._id,
      details: event.eventType,
    });
    return { eventId: event._id, requeued: true as const };
  },
});

export const processDomainEvents = internalAction({
  args: { limit: v.optional(v.number()), now: v.optional(v.number()) },
  handler: async (
    ctx,
    args,
  ): Promise<{
    processed: number;
    failed: number;
    deadLettered: number;
    pending: number;
  }> => {
    const limit = args.limit ?? 50;
    assertLimit(limit);
    const now = args.now ?? Date.now();
    if (!Number.isSafeInteger(now)) {
      throw new ConvexError("now must be an epoch-ms safe integer");
    }
    const dueIds: Array<Id<"domainEvents">> = await ctx.runQuery(
      internal.bookings.outbox.listDueDomainEventIds,
      { limit, now },
    );
    let processed = 0;
    let failed = 0;
    let deadLettered = 0;
    for (const eventId of dueIds) {
      try {
        const result: { status: "processed" | "skipped" | "missing" } =
          await ctx.runMutation(
            internal.bookings.outbox.applyDomainEventInternal,
            { eventId, now },
          );
        if (result.status === "processed") processed++;
      } catch (e) {
        failed++;
        const message = e instanceof Error ? e.message : String(e);
        const recorded: {
          recorded: boolean;
          attempts: number;
          deadLettered: boolean;
        } = await ctx.runMutation(
          internal.bookings.outbox.recordDomainEventFailure,
          { eventId, error: message, now },
        );
        if (recorded.deadLettered) deadLettered++;
      }
    }
    const pending: number = await ctx.runQuery(
      internal.bookings.outbox.countDueDomainEvents,
      { now },
    );
    return { processed, failed, deadLettered, pending };
  },
});

export const listDomainEvents = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    const isStaffTier =
      ctx.actor.orgRole === "owner" ||
      ctx.actor.orgRole === "admin" ||
      ctx.actor.orgRole === "staff";
    if (!isStaffTier) throw new ConvexError("Forbidden: insufficient-role");
    return ctx.db
      .query("domainEvents")
      .withIndex("by_org", (q) => q.eq("organizationId", org._id))
      .order("desc")
      .take(100);
  },
});
