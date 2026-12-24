// Provider context for the outbox domain service.
//
// Outbox handlers never touch other domains' tables directly; every
// cross-domain read/write goes through the owning context's public service
// barrel as composed here (bookings, payments, events, comms, notify,
// webhooks, identity). Direct `ctx.db` usage in the outbox implementation is
// limited to the `domainEvents` table it owns.
import {
  getBooking,
  getBookingById,
  getPaymentById,
  listBookingDocsByOccurrence,
  listBookingLineDocsByBooking,
  listPaymentsByBooking,
  loadBooking,
  moveBookingLinesForOccurrenceReschedule,
  transitionBooking,
} from "../../bookings/service";
import {
  archiveConversationForBooking,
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
  listOrgMemberships,
} from "../../identity/service";
import {
  cancelPendingNotificationsForAggregate,
  cancelRemindersForAggregate,
  cancelScheduledRemindersForAggregate,
  enqueueNotification,
  scheduleReminders,
} from "../../notify/service";
import {
  enqueueWebhookDeliveriesForEvent,
  listActiveWebhookEndpointsForOrg,
  sanitizeWebhookEventPayload,
} from "../../webhooks/service";

/** Build the cross-domain service provider context used by outbox handlers. */
export function createOutboxProviders() {
  return {
    bookings: {
      getBooking,
      getBookingById,
      loadBooking,
      listBookingDocsByOccurrence,
      listBookingLineDocsByBooking,
      moveBookingLinesForOccurrenceReschedule,
      transitionBooking,
    },
    payments: {
      getPaymentById,
      listPaymentsByBooking,
    },
    events: {
      getEventTypeById,
      getOccurrenceById,
      isSeatHoldingStatus,
      listRegistrationDocsByOccurrence,
    },
    comms: {
      archiveConversationForBooking,
      ensureEntityConversation,
      postSystemMessage,
    },
    notify: {
      cancelPendingNotificationsForAggregate,
      cancelRemindersForAggregate,
      cancelScheduledRemindersForAggregate,
      enqueueNotification,
      scheduleReminders,
    },
    webhooks: {
      enqueueWebhookDeliveriesForEvent,
      listActiveWebhookEndpointsForOrg,
      sanitizeWebhookEventPayload,
    },
    identity: {
      getMembershipForOrgUser,
      getOrganizationById,
      getProfileById,
      listOrgMemberships,
    },
  };
}

/** Cross-domain provider context bundle for outbox handlers. */
export type OutboxProviders = ReturnType<typeof createOutboxProviders>;
