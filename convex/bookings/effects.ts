// Booking side-effect handlers scheduled transactionally by booking mutations.
// Each handler is idempotent via deterministic idempotency keys and webhook ids.
import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { ensureEntityConversation, postSystemMessage } from "../comms/helpers";
import {
  getOccurrenceById,
  getRegistrationStatusForBooking,
} from "../events/helpers";
import { getOrganizationById, getProfileById } from "../identity/helpers";
import type { ModerationStatus } from "../lib/moderationState";
import { idempotencyKey as buildIdempotencyKey } from "../lib/notifications";
import {
  cancelPendingNotificationsForAggregate,
  cancelRemindersForAggregate,
  cancelScheduledRemindersForAggregate,
  enqueueNotification,
  scheduleReminders,
} from "../notify/helpers";
import { enqueueWebhookDeliveriesForEvent } from "../webhooks/helpers";
import { listBookingLinesByBooking } from "./bookingLines";
import { getPaymentById } from "./bookingPayments";
import { getBookingById } from "./bookingsManage";

const ARCHIVAL_DELAY_MS = 24 * 60 * 60 * 1000;
const MODERATION_RETRY_DELAY_MS = 30_000;
const STALE_REACTIVATION_TEMPLATES = [
  "booking.cancelled",
  "booking.statusChanged",
] as const;

function effectKey(token: string, ...parts: string[]) {
  return buildIdempotencyKey(["booking-effect", token, ...parts]);
}

async function loadBookingContext(ctx: MutationCtx, bookingId: Id<"bookings">) {
  const booking = await getBookingById(ctx, bookingId);
  if (!booking) return null;
  const organization = await getOrganizationById(ctx, booking.organizationId);
  if (organization?.status !== "active") return null;
  const participant = await getProfileById(ctx, booking.participantProfileId);
  return {
    booking,
    participantName: participant?.name ?? "Participant",
  };
}

function bookingContentModerationStatus(
  booking: Doc<"bookings">,
): ModerationStatus | null {
  return booking.moderationStatus === "clean" ? "clean" : null;
}

function isPendingModeration(booking: Doc<"bookings">): boolean {
  return (
    booking.moderationStatus === "pending" ||
    booking.moderationStatus === undefined
  );
}

type LoadedBooking = NonNullable<
  Awaited<ReturnType<typeof loadBookingContext>>
>;

async function runBookingEffect(
  ctx: MutationCtx,
  bookingId: Id<"bookings">,
  moderationAttempt: number | undefined,
  spec: {
    beforeEffects?: (loaded: LoadedBooking) => Promise<boolean>;
    alwaysEmitWebhook?: boolean;
    emitWebhooks: (loaded: LoadedBooking) => Promise<void>;
    afterWebhooks?: (loaded: LoadedBooking) => Promise<boolean> | boolean;
    retry: (attempt: number) => Promise<unknown>;
    onClean: (
      loaded: LoadedBooking,
      moderationStatus: ModerationStatus,
    ) => Promise<void>;
  },
): Promise<void> {
  const loaded = await loadBookingContext(ctx, bookingId);
  if (!loaded) return;
  if (spec.beforeEffects && !(await spec.beforeEffects(loaded))) return;
  if (spec.alwaysEmitWebhook || !isPendingModeration(loaded.booking)) {
    await spec.emitWebhooks(loaded);
  }
  if (spec.afterWebhooks && !(await spec.afterWebhooks(loaded))) {
    return;
  }
  if (isPendingModeration(loaded.booking)) {
    await spec.retry((moderationAttempt ?? 0) + 1);
    return;
  }
  const moderationStatus = bookingContentModerationStatus(loaded.booking);
  if (moderationStatus === null) return;
  await spec.onClean(loaded, moderationStatus);
}

async function enqueueWebhook(
  ctx: MutationCtx,
  args: {
    organizationId: Id<"organizations">;
    eventId: string;
    eventType: string;
    payload: Record<string, unknown>;
  },
): Promise<void> {
  await enqueueWebhookDeliveriesForEvent(ctx, {
    organizationId: args.organizationId,
    eventId: args.eventId,
    eventType: args.eventType,
    payload: JSON.stringify(args.payload),
    now: Date.now(),
  });
}

async function bookingThread(ctx: MutationCtx, booking: Doc<"bookings">) {
  const memberProfileIds = [booking.participantProfileId];
  if (booking.assignedStaffProfileId) {
    memberProfileIds.push(booking.assignedStaffProfileId);
  }
  return await ensureEntityConversation(ctx, {
    organizationId: booking.organizationId,
    linkedType: "booking",
    linkedId: booking._id,
    title: `Booking: ${booking.title}`,
    memberProfileIds,
  });
}

async function postBookingSystemMessage(
  ctx: MutationCtx,
  booking: Doc<"bookings">,
  message: {
    content: string;
    moderationStatus: ModerationStatus;
    idempotencyKey: string;
  },
): Promise<void> {
  const { conversationId, threadId } = await bookingThread(ctx, booking);
  await postSystemMessage(ctx, {
    organizationId: booking.organizationId,
    conversationId,
    threadId,
    content: message.content,
    moderationStatus: message.moderationStatus,
    idempotencyKey: message.idempotencyKey,
  });
}

async function enqueueBookingEmail(
  ctx: MutationCtx,
  booking: Doc<"bookings">,
  email: {
    eventType: string;
    templateKey: string;
    payload: Record<string, string | number | boolean>;
    idempotencyKey: string;
  },
): Promise<void> {
  await enqueueNotification(ctx, {
    organizationId: booking.organizationId,
    recipientProfileId: booking.participantProfileId,
    channel: "email",
    templateKey: email.templateKey,
    eventType: email.eventType,
    aggregateType: "booking",
    aggregateId: booking._id,
    payload: email.payload,
    idempotencyKey: email.idempotencyKey,
  });
}

async function emitBookingContent(
  ctx: MutationCtx,
  booking: Doc<"bookings">,
  args: {
    moderationStatus: ModerationStatus;
    content: string;
    messageKey: string;
    email?: {
      eventType: string;
      templateKey: string;
      payload: Record<string, string | number | boolean>;
      idempotencyKey: string;
    };
  },
): Promise<void> {
  await postBookingSystemMessage(ctx, booking, {
    content: args.content,
    moderationStatus: args.moderationStatus,
    idempotencyKey: args.messageKey,
  });
  if (args.email) {
    await enqueueBookingEmail(ctx, booking, args.email);
  }
}

async function cancelBookingReminders(
  ctx: MutationCtx,
  booking: Doc<"bookings">,
): Promise<void> {
  await cancelRemindersForAggregate(ctx, {
    organizationId: booking.organizationId,
    aggregateType: "booking",
    aggregateId: booking._id,
  });
}

async function bookingReferenceTime(
  ctx: MutationCtx,
  booking: Doc<"bookings">,
): Promise<number | null> {
  if (booking.occurrenceId) {
    const occurrence = await getOccurrenceById(ctx, {
      organizationId: booking.organizationId,
      occurrenceId: booking.occurrenceId,
    });
    if (occurrence) return occurrence.startsAt;
  }
  const lines = await listBookingLinesByBooking(ctx, {
    organizationId: booking.organizationId,
    bookingId: booking._id,
  });
  const starts = lines
    .map((line) => line.startsAt)
    .filter((start) => Number.isSafeInteger(start))
    .sort((a, b) => a - b);
  return starts[0] ?? null;
}

async function maybeScheduleBookingReminders(
  ctx: MutationCtx,
  booking: Doc<"bookings">,
  participantName: string,
): Promise<void> {
  const referenceTime = await bookingReferenceTime(ctx, booking);
  if (referenceTime === null) return;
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

export const onBookingCreated = internalMutation({
  args: {
    bookingId: v.id("bookings"),
    registrationStatus: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, args) => {
    const loaded = await loadBookingContext(ctx, args.bookingId);
    if (!loaded) return;
    const { booking, participantName } = loaded;
    if (isPendingModeration(booking)) return;
    const registrationStatus =
      args.registrationStatus !== undefined
        ? args.registrationStatus
        : await getRegistrationStatusForBooking(ctx, {
            bookingId: booking._id,
            organizationId: booking.organizationId,
          });
    const token = `booking-created:${args.bookingId}`;
    await enqueueWebhook(ctx, {
      organizationId: booking.organizationId,
      eventId: token,
      eventType: "booking.created",
      payload: {
        bookingId: booking._id,
        kind: booking.kind,
        totalCents: booking.totalCents,
        registrationStatus,
      },
    });
    if (booking.status !== "pending" && booking.status !== "approved") return;
    const moderationStatus = bookingContentModerationStatus(booking);
    if (moderationStatus === null) return;
    await emitBookingContent(ctx, booking, {
      moderationStatus,
      content: `Booking created: ${booking.title}.`,
      messageKey: effectKey(token, "system-message"),
      email: {
        eventType: "booking.created",
        templateKey: "booking.created",
        payload: {
          bookingTitle: booking.title,
          participantName,
          totalCents: booking.totalCents,
          kind: booking.kind,
        },
        idempotencyKey: effectKey(token, "notification:booking.created"),
      },
    });
    await maybeScheduleBookingReminders(ctx, booking, participantName);
  },
});

export const onBookingStatusChanged = internalMutation({
  args: {
    moderationAttempt: v.optional(v.number()),
    bookingId: v.id("bookings"),
    from: v.string(),
    to: v.string(),
    token: v.string(),
  },
  handler: async (ctx, args) => {
    await runBookingEffect(ctx, args.bookingId, args.moderationAttempt, {
      emitWebhooks: async ({ booking }) => {
        await enqueueWebhook(ctx, {
          organizationId: booking.organizationId,
          eventId: args.token,
          eventType: "booking.statusChanged",
          payload: {
            bookingId: booking._id,
            from: args.from,
            to: args.to,
            kind: booking.kind,
          },
        });
        if (args.to === "cancelled") {
          await enqueueWebhook(ctx, {
            organizationId: booking.organizationId,
            eventId: `${args.token}:cancelled`,
            eventType: "booking.cancelled",
            payload: { bookingId: booking._id, from: args.from },
          });
        }
      },
      afterWebhooks: async ({ booking }) => {
        if (booking.status !== args.to) return false;
        if (args.to === "cancelled" || args.to === "rejected") {
          await cancelBookingReminders(ctx, booking);
        } else if (
          args.to === "completed" ||
          args.to === "paid" ||
          args.to === "claimed"
        ) {
          await cancelScheduledRemindersForAggregate(ctx, {
            organizationId: booking.organizationId,
            aggregateType: "booking",
            aggregateId: booking._id,
            reason: "Booking status is terminal",
            limit: 500,
          });
        }
        if (
          args.to === "pending" &&
          (args.from === "cancelled" || args.from === "rejected")
        ) {
          await cancelPendingNotificationsForAggregate(ctx, {
            organizationId: booking.organizationId,
            aggregateType: "booking",
            aggregateId: booking._id,
            reason: "Booking reactivated",
            templateKeys: STALE_REACTIVATION_TEMPLATES,
            limit: 500,
          });
        }
        if (
          args.moderationAttempt === undefined &&
          (args.to === "cancelled" ||
            args.to === "rejected" ||
            args.to === "claimed")
        ) {
          const deadline = booking.archivalDeadline;
          const delay =
            deadline !== undefined
              ? Math.max(0, deadline - Date.now())
              : ARCHIVAL_DELAY_MS;
          await ctx.scheduler.runAfter(
            delay,
            internal.comms.mutations.archiveConversationForBooking,
            { bookingId: booking._id },
          );
        }
        return true;
      },
      retry: (attempt) =>
        ctx.scheduler.runAfter(
          MODERATION_RETRY_DELAY_MS,
          internal.bookings.effects.onBookingStatusChanged,
          { ...args, moderationAttempt: attempt },
        ),
      onClean: async ({ booking, participantName }, moderationStatus) => {
        if (args.to === "cancelled") {
          await emitBookingContent(ctx, booking, {
            moderationStatus,
            content: `Booking cancelled: ${booking.title}.`,
            messageKey: effectKey(args.token, "system-message"),
            email: {
              eventType: "booking.cancelled",
              templateKey: "booking.cancelled",
              payload: { bookingTitle: booking.title, participantName },
              idempotencyKey: effectKey(
                args.token,
                "notification:booking.cancelled",
              ),
            },
          });
          return;
        }
        await emitBookingContent(ctx, booking, {
          moderationStatus,
          content: `Booking status changed: ${args.from} -> ${args.to}.`,
          messageKey: effectKey(args.token, "system-message"),
          email: {
            eventType: "booking.statusChanged",
            templateKey: "booking.statusChanged",
            payload: {
              bookingTitle: booking.title,
              participantName,
              from: args.from,
              to: args.to,
            },
            idempotencyKey: effectKey(
              args.token,
              "notification:booking.statusChanged",
            ),
          },
        });
        if (args.to === "pending" || args.to === "approved") {
          await maybeScheduleBookingReminders(ctx, booking, participantName);
        }
      },
    });
  },
});

export const onBookingUpdated = internalMutation({
  args: {
    moderationAttempt: v.optional(v.number()),
    bookingId: v.id("bookings"),
    changed: v.array(v.string()),
    actorProfileId: v.id("userProfile"),
    token: v.string(),
  },
  handler: async (ctx, args) => {
    await runBookingEffect(ctx, args.bookingId, args.moderationAttempt, {
      alwaysEmitWebhook: true,
      emitWebhooks: async ({ booking }) => {
        await enqueueWebhook(ctx, {
          organizationId: booking.organizationId,
          eventId: args.token,
          eventType: "booking.updated",
          payload: {
            bookingId: booking._id,
            changed: args.changed,
            actorProfileId: args.actorProfileId,
          },
        });
      },
      afterWebhooks: ({ booking }) =>
        booking.status !== "cancelled" &&
        booking.status !== "rejected" &&
        booking.status !== "claimed",
      retry: (attempt) =>
        ctx.scheduler.runAfter(
          MODERATION_RETRY_DELAY_MS,
          internal.bookings.effects.onBookingUpdated,
          { ...args, moderationAttempt: attempt },
        ),
      onClean: async ({ booking }, moderationStatus) => {
        await emitBookingContent(ctx, booking, {
          moderationStatus,
          content: "Booking details updated.",
          messageKey: effectKey(args.token, "system-message"),
        });
      },
    });
  },
});

export const onPaymentRecorded = internalMutation({
  args: {
    moderationAttempt: v.optional(v.number()),
    bookingId: v.id("bookings"),
    paymentId: v.id("payments"),
    verified: v.boolean(),
    token: v.string(),
  },
  handler: async (ctx, args) => {
    let payment: Doc<"payments"> | null = null;
    await runBookingEffect(ctx, args.bookingId, args.moderationAttempt, {
      beforeEffects: async ({ booking }) => {
        payment = await getPaymentById(ctx, {
          organizationId: booking.organizationId,
          paymentId: args.paymentId,
        });
        return (
          payment !== null &&
          payment.bookingId === booking._id &&
          payment.kind === "payment" &&
          payment.status !== "void" &&
          (!args.verified || payment.status === "recorded")
        );
      },
      emitWebhooks: async ({ booking }) => {
        if (!payment) return;
        await enqueueWebhook(ctx, {
          organizationId: booking.organizationId,
          eventId: args.token,
          eventType: "payment.recorded",
          payload: {
            bookingId: booking._id,
            paymentId: args.paymentId,
            amountCents: payment.amountCents,
            reference: payment.reference,
            verified: args.verified,
          },
        });
      },
      retry: (attempt) =>
        ctx.scheduler.runAfter(
          MODERATION_RETRY_DELAY_MS,
          internal.bookings.effects.onPaymentRecorded,
          { ...args, moderationAttempt: attempt },
        ),
      onClean: async ({ booking, participantName }, moderationStatus) => {
        if (!payment) return;
        const templateKey = args.verified
          ? "payment.recorded"
          : "payment.submitted";
        const content = args.verified
          ? `Payment recorded: ${payment.amountCents} minor units (ref ${payment.reference}).`
          : `Payment submitted for verification: ${payment.amountCents} minor units (ref ${payment.reference}).`;
        await emitBookingContent(ctx, booking, {
          moderationStatus,
          content,
          messageKey: effectKey(args.token, templateKey),
          email: {
            eventType: "payment.recorded",
            templateKey,
            payload: {
              bookingTitle: booking.title,
              participantName,
              amountCents: payment.amountCents,
              reference: payment.reference,
              verified: args.verified,
            },
            idempotencyKey: effectKey(
              args.token,
              `notification:${templateKey}`,
            ),
          },
        });
      },
    });
  },
});

export const onPaymentRefunded = internalMutation({
  args: {
    moderationAttempt: v.optional(v.number()),
    bookingId: v.id("bookings"),
    refundId: v.id("payments"),
    token: v.string(),
  },
  handler: async (ctx, args) => {
    let refund: Doc<"payments"> | null = null;
    await runBookingEffect(ctx, args.bookingId, args.moderationAttempt, {
      beforeEffects: async ({ booking }) => {
        refund = await getPaymentById(ctx, {
          organizationId: booking.organizationId,
          paymentId: args.refundId,
        });
        return (
          refund !== null &&
          refund.bookingId === booking._id &&
          refund.kind === "refund" &&
          refund.status === "recorded"
        );
      },
      emitWebhooks: async ({ booking }) => {
        if (!refund) return;
        await enqueueWebhook(ctx, {
          organizationId: booking.organizationId,
          eventId: args.token,
          eventType: "payment.refunded",
          payload: {
            bookingId: booking._id,
            refundId: args.refundId,
            amountCents: refund.amountCents,
          },
        });
      },
      retry: (attempt) =>
        ctx.scheduler.runAfter(
          MODERATION_RETRY_DELAY_MS,
          internal.bookings.effects.onPaymentRefunded,
          { ...args, moderationAttempt: attempt },
        ),
      onClean: async ({ booking, participantName }, moderationStatus) => {
        if (!refund) return;
        await emitBookingContent(ctx, booking, {
          moderationStatus,
          content: `Refund issued: ${refund.amountCents} minor units.`,
          messageKey: effectKey(args.token, "system-message"),
          email: {
            eventType: "payment.refunded",
            templateKey: "payment.refunded",
            payload: {
              bookingTitle: booking.title,
              participantName,
              amountCents: refund.amountCents,
            },
            idempotencyKey: effectKey(
              args.token,
              "notification:payment.refunded",
            ),
          },
        });
      },
    });
  },
});
