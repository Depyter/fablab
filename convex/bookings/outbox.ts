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
import { writeAudit } from "../lib/audit";
import { authzQuery, requireOrganization } from "../lib/authz";
import { enqueueNotification } from "../notify/queue";
import {
  cancelRemindersForAggregate,
  scheduleReminders,
} from "../notify/reminders";

const MAX_EVENT_ATTEMPTS = 5;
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

export async function emitDomainEvent(
  ctx: Pick<MutationCtx, "db">,
  event: {
    organizationId?: Id<"organizations">;
    aggregateType: string;
    aggregateId: string;
    eventType: string;
    payload: unknown;
  },
): Promise<void> {
  await ctx.db.insert("domainEvents", {
    organizationId: event.organizationId,
    aggregateType: event.aggregateType,
    aggregateId: event.aggregateId,
    eventType: event.eventType,
    payload: JSON.stringify(event.payload),
    consumedAt: 0,
    attempts: 0,
    nextAttemptAt: 0,
  });
}

type DomainEventRecord = Pick<
  Doc<"domainEvents">,
  "_id" | "organizationId" | "aggregateType" | "aggregateId" | "eventType"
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

async function loadBookingForEvent(
  ctx: MutationCtx,
  payload: Record<string, unknown>,
  event: DomainEventRecord,
): Promise<{ booking: Doc<"bookings">; participantName: string }> {
  const bookingIdRaw = asString(payload.bookingId, "bookingId");
  if (bookingIdRaw !== event.aggregateId) {
    throw new Error(
      `Event payload bookingId does not match aggregateId (${event.aggregateId})`,
    );
  }
  const bookingId = ctx.db.normalizeId("bookings", bookingIdRaw);
  if (!bookingId) throw new Error(`Invalid bookingId: ${bookingIdRaw}`);
  const booking = await ctx.db.get("bookings", bookingId);
  if (!booking) throw new Error(`Booking not found: ${bookingIdRaw}`);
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
  const lines = await ctx.db
    .query("bookingLines")
    .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
    .collect();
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
    const { booking, participantName } = await loadBookingForEvent(
      ctx,
      payload,
      event,
    );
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
    const { booking, participantName } = await loadBookingForEvent(
      ctx,
      payload,
      event,
    );
    const from = asString(payload.from, "from");
    const to = asString(payload.to, "to");
    if (!BOOKING_STATUSES.has(from)) {
      throw new Error(`Invalid booking status in payload.from: ${from}`);
    }
    if (!BOOKING_STATUSES.has(to)) {
      throw new Error(`Invalid booking status in payload.to: ${to}`);
    }
    const cancelling = to === "cancelled" || to === "rejected";
    if (cancelling) {
      // Cancel previously pending reminders/notifications BEFORE enqueueing
      // the terminal status notification.
      await cancelRemindersForAggregate(ctx, {
        organizationId: booking.organizationId,
        aggregateType: "booking",
        aggregateId: booking._id,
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
    if (to === "pending" && (from === "cancelled" || from === "rejected")) {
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
  },
  "booking.cancelled": async (payload, ctx, event) => {
    const { booking, participantName } = await loadBookingForEvent(
      ctx,
      payload,
      event,
    );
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
    const { booking, participantName } = await loadBookingForEvent(
      ctx,
      payload,
      event,
    );
    const payment = await loadTrustedPayment(ctx, booking, payload);
    const amountCents = payment.amountCents;
    const reference = payment.reference;
    const verified = payment.status === "recorded";
    const templateKey = verified ? "payment.recorded" : "payment.submitted";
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
      idempotencyKey: eventKey(event, "system-message"),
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
      idempotencyKey: eventKey(event, `notification:${templateKey}`),
    });
  },
  "payment.refunded": async (payload, ctx, event) => {
    const { booking, participantName } = await loadBookingForEvent(
      ctx,
      payload,
      event,
    );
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
      .collect();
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
      payload: event.payload,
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
