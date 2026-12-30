// Cross-domain service provider bundle for outbox handlers; only
// `domainEvents` is accessed directly by the outbox implementation.
import {
  getBookingById,
  getPaymentById,
  listBookingDocsByOccurrence,
  listBookingLineDocsByBooking,
  moveBookingLinesForOccurrenceReschedule,
  transitionBooking,
} from "../../bookings/service";
import {
  ensureEntityConversation,
  postSystemMessage,
} from "../../comms/service";
import {
  getEventTypeById,
  getOccurrenceById,
  isSeatHoldingStatus,
  listRegistrationDocsByOccurrence,
} from "../../events/service";
import {
  getMembershipForOrgUser,
  getOrganizationById,
  getProfileById,
} from "../../identity/service";
import {
  cancelPendingNotificationsForAggregate,
  cancelRemindersForAggregate,
  cancelScheduledRemindersForAggregate,
  enqueueNotification,
  scheduleReminders,
} from "../../notify/service";
import { enqueueWebhookDeliveriesForEvent } from "../../webhooks/service";

export function createOutboxProviders() {
  return {
    bookings: {
      getBookingById,
      listBookingDocsByOccurrence,
      listBookingLineDocsByBooking,
      moveBookingLinesForOccurrenceReschedule,
      transitionBooking,
    },
    payments: { getPaymentById },
    events: {
      getEventTypeById,
      getOccurrenceById,
      isSeatHoldingStatus,
      listRegistrationDocsByOccurrence,
    },
    comms: { ensureEntityConversation, postSystemMessage },
    notify: {
      cancelPendingNotificationsForAggregate,
      cancelRemindersForAggregate,
      cancelScheduledRemindersForAggregate,
      enqueueNotification,
      scheduleReminders,
    },
    webhooks: { enqueueWebhookDeliveriesForEvent },
    identity: {
      getMembershipForOrgUser,
      getOrganizationById,
      getProfileById,
    },
  };
}

export type OutboxProviders = ReturnType<typeof createOutboxProviders>;
