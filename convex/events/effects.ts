// Occurrence side-effect handlers scheduled transactionally by occurrence mutations.
import { v } from "convex/values";
import { idempotencyKey as buildIdempotencyKey } from "../../shared/notifications";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import {
  getBookingById,
  listBookingDocsByOccurrence,
  listBookingLinesByBooking,
  moveBookingLinesForOccurrenceReschedule,
  transitionBooking,
} from "../bookings/service";
import { ensureEntityConversation, postSystemMessage } from "../comms/service";
import {
  getMembershipForOrgUser,
  getOrganizationById,
  getProfileById,
} from "../identity/service";
import { activeMembershipOrgRole, orgActorKindForRole } from "../lib/authz";
import {
  cancelRemindersForAggregate,
  enqueueNotification,
  scheduleReminders,
} from "../notify/service";
import { enqueueWebhookDeliveriesForEvent } from "../webhooks/service";
import {
  getEventTypeById,
  getOccurrenceById,
  isSeatHoldingStatus,
  listRegistrationDocsByOccurrence,
} from "./service";

const MAX_LINKED_BOOKINGS_SCAN = 2000;
const MAX_OCCURRENCE_REGISTRATIONS_SCAN = 2000;

function effectKey(token: string, ...parts: string[]) {
  return buildIdempotencyKey(["event-effect", token, ...parts]);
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

async function loadLinkedBookings(
  ctx: MutationCtx,
  organizationId: Id<"organizations">,
  occurrenceId: Id<"occurrences">,
) {
  const result = await listBookingDocsByOccurrence(ctx, {
    occurrenceId,
    organizationId,
    limit: MAX_LINKED_BOOKINGS_SCAN,
  });
  if (result.truncated) {
    throw new Error("Too many linked bookings for occurrence effect");
  }
  return result.rows.filter(
    (booking) => booking.organizationId === organizationId,
  );
}

async function seatHoldingRegistrations(
  ctx: MutationCtx,
  occurrence: Doc<"occurrences">,
) {
  const result = await listRegistrationDocsByOccurrence(ctx, {
    occurrenceId: occurrence._id,
    limit: MAX_OCCURRENCE_REGISTRATIONS_SCAN,
  });
  if (result.truncated) {
    throw new Error("Too many registrations for occurrence effect");
  }
  return result.rows.filter(
    (registration) =>
      registration.organizationId === occurrence.organizationId &&
      isSeatHoldingStatus(registration.status),
  );
}

async function postBookingMessage(
  ctx: MutationCtx,
  booking: Doc<"bookings">,
  content: string,
  idempotencyKey: string,
): Promise<void> {
  const memberProfileIds = [booking.participantProfileId];
  if (booking.assignedStaffProfileId) {
    memberProfileIds.push(booking.assignedStaffProfileId);
  }
  const { conversationId, threadId } = await ensureEntityConversation(ctx, {
    organizationId: booking.organizationId,
    linkedType: "booking",
    linkedId: booking._id,
    title: `Booking: ${booking.title}`,
    memberProfileIds,
  });
  await postSystemMessage(ctx, {
    organizationId: booking.organizationId,
    conversationId,
    threadId,
    content,
    moderationStatus: "clean",
    idempotencyKey,
  });
}

export const onOccurrenceRescheduled = internalMutation({
  args: {
    organizationId: v.id("organizations"),
    occurrenceId: v.id("occurrences"),
    eventTypeId: v.id("eventTypes"),
    actorProfileId: v.id("userProfile"),
    startsAt: v.number(),
    endsAt: v.number(),
    previousStartsAt: v.number(),
    previousEndsAt: v.number(),
    capacity: v.number(),
    changed: v.array(v.string()),
    token: v.string(),
  },
  handler: async (ctx, args) => {
    const organization = await getOrganizationById(ctx, args.organizationId);
    if (organization?.status !== "active") return;
    const payload = {
      occurrenceId: args.occurrenceId,
      eventTypeId: args.eventTypeId,
      startsAt: args.startsAt,
      endsAt: args.endsAt,
      previousStartsAt: args.previousStartsAt,
      previousEndsAt: args.previousEndsAt,
      capacity: args.capacity,
      changed: args.changed,
      actorProfileId: args.actorProfileId,
    };
    const occurrence = await getOccurrenceById(ctx, {
      organizationId: args.organizationId,
      occurrenceId: args.occurrenceId,
    });
    if (!occurrence) return;
    await enqueueWebhook(ctx, {
      organizationId: args.organizationId,
      eventId: args.token,
      eventType: "occurrence.rescheduled",
      payload,
    });
    const scheduleChanged =
      args.startsAt !== args.previousStartsAt ||
      args.endsAt !== args.previousEndsAt ||
      args.changed.includes("startsAt") ||
      args.changed.includes("endsAt");
    if (!scheduleChanged) return;
    if (
      occurrence.status !== "scheduled" ||
      occurrence.startsAt !== args.startsAt ||
      occurrence.endsAt !== args.endsAt
    ) {
      return;
    }
    const eventType = await getEventTypeById(ctx, {
      organizationId: occurrence.organizationId,
      eventTypeId: occurrence.eventTypeId,
    });
    if (!eventType) return;
    const startsAtIso = new Date(args.startsAt).toISOString();
    const endsAtIso = new Date(args.endsAt).toISOString();
    const newDurationMinutes = (args.endsAt - args.startsAt) / 60_000;
    const linkedBookings = await loadLinkedBookings(
      ctx,
      occurrence.organizationId,
      occurrence._id,
    );
    const linkedParticipantIds = new Set<Id<"userProfile">>();
    for (const booking of linkedBookings) {
      if (booking.status === "cancelled" || booking.status === "rejected") {
        continue;
      }
      if (booking.moderationStatus !== "clean") continue;
      linkedParticipantIds.add(booking.participantProfileId);
      const lines = await listBookingLinesByBooking(ctx, {
        organizationId: booking.organizationId,
        bookingId: booking._id,
      });
      const movingLines = lines.filter(
        (line) =>
          line.organizationId === booking.organizationId &&
          line.startsAt === args.previousStartsAt &&
          line.endsAt === args.previousEndsAt &&
          !(
            line.startsAt === args.startsAt &&
            line.endsAt === args.endsAt &&
            line.durationMinutes === newDurationMinutes
          ),
      );
      if (movingLines.length > 0) {
        await moveBookingLinesForOccurrenceReschedule(ctx, {
          organizationId: booking.organizationId,
          startsAt: args.startsAt,
          endsAt: args.endsAt,
          movingLines,
        });
      }
      await postBookingMessage(
        ctx,
        booking,
        `Occurrence rescheduled to ${startsAtIso}.`,
        effectKey(args.token, `system-message:${booking._id}`),
      );
      const participant = await getProfileById(
        ctx,
        booking.participantProfileId,
      );
      const participantName = participant?.name ?? "Participant";
      await cancelRemindersForAggregate(ctx, {
        organizationId: booking.organizationId,
        aggregateType: "booking",
        aggregateId: booking._id,
      });
      await scheduleReminders(ctx, {
        organizationId: booking.organizationId,
        recipientProfileId: booking.participantProfileId,
        aggregateType: "booking",
        aggregateId: booking._id,
        reminderKey: "booking.upcoming",
        referenceTime: args.startsAt,
        context: {
          bookingTitle: booking.title,
          participantName,
          startsAt: startsAtIso,
        },
      });
      await enqueueNotification(ctx, {
        organizationId: booking.organizationId,
        recipientProfileId: booking.participantProfileId,
        channel: "email",
        templateKey: "booking.rescheduled",
        eventType: "occurrence.rescheduled",
        aggregateType: "booking",
        aggregateId: booking._id,
        payload: {
          title: booking.title,
          startsAt: startsAtIso,
          endsAt: endsAtIso,
        },
        idempotencyKey: effectKey(
          args.token,
          `notification:booking.rescheduled:${booking._id}`,
        ),
        deferDelivery: true,
      });
    }
    const registrations = await seatHoldingRegistrations(ctx, occurrence);
    for (const registration of registrations) {
      if (linkedParticipantIds.has(registration.participantProfileId)) continue;
      await enqueueNotification(ctx, {
        organizationId: occurrence.organizationId,
        recipientProfileId: registration.participantProfileId,
        channel: "email",
        templateKey: "occurrence.rescheduled",
        eventType: "occurrence.rescheduled",
        aggregateType: "occurrence",
        aggregateId: occurrence._id,
        payload: {
          eventTypeName: eventType.name,
          startsAt: startsAtIso,
          endsAt: endsAtIso,
        },
        idempotencyKey: effectKey(
          args.token,
          `notification:occurrence.rescheduled:${registration._id}`,
        ),
        deferDelivery: true,
      });
    }
  },
});

export const onOccurrenceCancelled = internalMutation({
  args: {
    organizationId: v.id("organizations"),
    occurrenceId: v.id("occurrences"),
    eventTypeId: v.id("eventTypes"),
    actorProfileId: v.id("userProfile"),
    notifyProfileIds: v.optional(v.array(v.id("userProfile"))),
    token: v.string(),
  },
  handler: async (ctx, args) => {
    const organization = await getOrganizationById(ctx, args.organizationId);
    if (organization?.status !== "active") return;
    const occurrence = await getOccurrenceById(ctx, {
      organizationId: args.organizationId,
      occurrenceId: args.occurrenceId,
    });
    if (occurrence?.status !== "cancelled") return;
    await enqueueWebhook(ctx, {
      organizationId: args.organizationId,
      eventId: args.token,
      eventType: "occurrence.cancelled",
      payload: {
        occurrenceId: args.occurrenceId,
        eventTypeId: args.eventTypeId,
        actorProfileId: args.actorProfileId,
        ...(args.notifyProfileIds !== undefined
          ? { notifyProfileIds: args.notifyProfileIds }
          : {}),
      },
    });
    const membership = await getMembershipForOrgUser(
      ctx,
      occurrence.organizationId,
      args.actorProfileId,
    );
    const roleKind = orgActorKindForRole(activeMembershipOrgRole(membership));
    const actorKind =
      roleKind === "owner" || roleKind === "admin" ? roleKind : "staff";
    const activeLinkedBookings = (
      await loadLinkedBookings(ctx, occurrence.organizationId, occurrence._id)
    ).filter(
      (booking) =>
        booking.status !== "cancelled" && booking.status !== "rejected",
    );
    for (const booking of activeLinkedBookings) {
      if (booking.status !== "pending" && booking.status !== "approved") {
        continue;
      }
      const fresh = await getBookingById(ctx, {
        bookingId: booking._id,
        organizationId: occurrence.organizationId,
      });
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
        actorProfileId: args.actorProfileId,
      });
    }
    const linkedBookings = await loadLinkedBookings(
      ctx,
      occurrence.organizationId,
      occurrence._id,
    );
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
    if (args.notifyProfileIds !== undefined) {
      for (const profileId of args.notifyProfileIds) {
        if (linkedParticipantIds.has(profileId)) continue;
        recipientIds.add(profileId);
      }
    } else {
      const registrations = await seatHoldingRegistrations(ctx, occurrence);
      for (const registration of registrations) {
        if (linkedParticipantIds.has(registration.participantProfileId)) {
          continue;
        }
        recipientIds.add(registration.participantProfileId);
      }
    }
    const eventType = await getEventTypeById(ctx, {
      organizationId: occurrence.organizationId,
      eventTypeId: occurrence.eventTypeId,
    });
    if (!eventType) return;
    const startsAtIso = new Date(occurrence.startsAt).toISOString();
    for (const recipientProfileId of recipientIds) {
      await enqueueNotification(ctx, {
        organizationId: occurrence.organizationId,
        recipientProfileId,
        channel: "email",
        templateKey: "occurrence.cancelled",
        eventType: "occurrence.cancelled",
        aggregateType: "occurrence",
        aggregateId: occurrence._id,
        payload: {
          eventTypeName: eventType.name,
          startsAt: startsAtIso,
        },
        idempotencyKey: effectKey(
          args.token,
          `notification:occurrence.cancelled:${recipientProfileId}`,
        ),
        deferDelivery: true,
      });
    }
  },
});
