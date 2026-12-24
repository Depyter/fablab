// AUTO-GENERATED FILE. DO NOT EDIT BY HAND.
// Regenerate with: node scripts/generate-auth-matrix.mjs
//
// Per-endpoint auth-matrix contract tests. The inventory is scanned from
// convex/**/*.ts wrappers; curated auth tiers live in test/authMatrixContract.ts.

import { describe, expect, test } from "vitest";
import {
  assertEndpointContract,
  assertGeneratedInventoryFresh,
  assertModuleRuntimeRepresentatives,
  assertPublicEndpointContract,
  type GeneratedAuthMatrixEndpoint,
  PUBLIC_ENDPOINT_ALLOWLIST,
  validateAuthMatrixContract,
} from "./authMatrixContract";

const GENERATED_AUTH_MATRIX: ReadonlyArray<GeneratedAuthMatrixEndpoint> = [
  {
    ref: "api.admin.dummyData.clearDummyData",
    module: "admin.dummyData",
    file: "convex/admin/dummyData.ts",
    exportName: "clearDummyData",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.admin.dummyData.seedDummyData",
    module: "admin.dummyData",
    file: "convex/admin/dummyData.ts",
    exportName: "seedDummyData",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.admin.inbox.getStaffInbox",
    module: "admin.inbox",
    file: "convex/admin/inbox.ts",
    exportName: "getStaffInbox",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.auth.getCurrentUser",
    module: "auth",
    file: "convex/auth.ts",
    exportName: "getCurrentUser",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.bookings.availability.getBookedTimeSlots",
    module: "bookings.availability",
    file: "convex/bookings/availability.ts",
    exportName: "getBookedTimeSlots",
    wrapper: "publicQuery",
    public: true,
  },
  {
    ref: "api.bookings.bookings.assignStaff",
    module: "bookings.bookings",
    file: "convex/bookings/bookings.ts",
    exportName: "assignStaff",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.bookings.bookings.createBooking",
    module: "bookings.bookings",
    file: "convex/bookings/bookings.ts",
    exportName: "createBooking",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.bookings.bookings.createBookingFromService",
    module: "bookings.bookings",
    file: "convex/bookings/bookings.ts",
    exportName: "createBookingFromService",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.bookings.bookings.getBooking",
    module: "bookings.bookings",
    file: "convex/bookings/bookings.ts",
    exportName: "getBooking",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.bookings.bookings.listBookings",
    module: "bookings.bookings",
    file: "convex/bookings/bookings.ts",
    exportName: "listBookings",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.bookings.bookings.transitionBookingStatus",
    module: "bookings.bookings",
    file: "convex/bookings/bookings.ts",
    exportName: "transitionBookingStatus",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.bookings.bookings.updateBookingDetails",
    module: "bookings.bookings",
    file: "convex/bookings/bookings.ts",
    exportName: "updateBookingDetails",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.bookings.bookings.updateBookingStatus",
    module: "bookings.bookings",
    file: "convex/bookings/bookings.ts",
    exportName: "updateBookingStatus",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.bookings.lines.addBookingLine",
    module: "bookings.lines",
    file: "convex/bookings/lines.ts",
    exportName: "addBookingLine",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.bookings.lines.deleteBookingLine",
    module: "bookings.lines",
    file: "convex/bookings/lines.ts",
    exportName: "deleteBookingLine",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.bookings.lines.updateBookingLine",
    module: "bookings.lines",
    file: "convex/bookings/lines.ts",
    exportName: "updateBookingLine",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.bookings.lines.updateBookingLinePricing",
    module: "bookings.lines",
    file: "convex/bookings/lines.ts",
    exportName: "updateBookingLinePricing",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.bookings.outbox.listDomainEvents",
    module: "bookings.outbox",
    file: "convex/bookings/outbox.ts",
    exportName: "listDomainEvents",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.bookings.outbox.requeueDeadLetterEvent",
    module: "bookings.outbox",
    file: "convex/bookings/outbox.ts",
    exportName: "requeueDeadLetterEvent",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.bookings.paymentIntents.cancelPaymentIntent",
    module: "bookings.paymentIntents",
    file: "convex/bookings/paymentIntents.ts",
    exportName: "cancelPaymentIntent",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.bookings.paymentIntents.createPaymentIntent",
    module: "bookings.paymentIntents",
    file: "convex/bookings/paymentIntents.ts",
    exportName: "createPaymentIntent",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.bookings.payments.amendPaymentMetadata",
    module: "bookings.payments",
    file: "convex/bookings/payments.ts",
    exportName: "amendPaymentMetadata",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.bookings.payments.confirmPayment",
    module: "bookings.payments",
    file: "convex/bookings/payments.ts",
    exportName: "confirmPayment",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.bookings.payments.listPayments",
    module: "bookings.payments",
    file: "convex/bookings/payments.ts",
    exportName: "listPayments",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.bookings.payments.markBookingPaid",
    module: "bookings.payments",
    file: "convex/bookings/payments.ts",
    exportName: "markBookingPaid",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.bookings.payments.recordPayment",
    module: "bookings.payments",
    file: "convex/bookings/payments.ts",
    exportName: "recordPayment",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.bookings.payments.refundPayment",
    module: "bookings.payments",
    file: "convex/bookings/payments.ts",
    exportName: "refundPayment",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.bookings.payments.voidPayment",
    module: "bookings.payments",
    file: "convex/bookings/payments.ts",
    exportName: "voidPayment",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.bookings.queries.getBookingConversation",
    module: "bookings.queries",
    file: "convex/bookings/queries.ts",
    exportName: "getBookingConversation",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.bookings.queries.getBookingDetails",
    module: "bookings.queries",
    file: "convex/bookings/queries.ts",
    exportName: "getBookingDetails",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.bookings.queries.listAssignedBookingIds",
    module: "bookings.queries",
    file: "convex/bookings/queries.ts",
    exportName: "listAssignedBookingIds",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.calendar.booking.getCalendarBookings",
    module: "calendar.booking",
    file: "convex/calendar/booking.ts",
    exportName: "getCalendarBookings",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.calendar.booking.getCalendarFrame",
    module: "calendar.booking",
    file: "convex/calendar/booking.ts",
    exportName: "getCalendarFrame",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.catalog.materials.adjustStock",
    module: "catalog.materials",
    file: "convex/catalog/materials.ts",
    exportName: "adjustStock",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.catalog.materials.createMaterial",
    module: "catalog.materials",
    file: "convex/catalog/materials.ts",
    exportName: "createMaterial",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.catalog.materials.deleteMaterial",
    module: "catalog.materials",
    file: "convex/catalog/materials.ts",
    exportName: "deleteMaterial",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.catalog.materials.getMaterial",
    module: "catalog.materials",
    file: "convex/catalog/materials.ts",
    exportName: "getMaterial",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.catalog.materials.listMaterials",
    module: "catalog.materials",
    file: "convex/catalog/materials.ts",
    exportName: "listMaterials",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.catalog.materials.listStockMovements",
    module: "catalog.materials",
    file: "convex/catalog/materials.ts",
    exportName: "listStockMovements",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.catalog.materials.updateMaterial",
    module: "catalog.materials",
    file: "convex/catalog/materials.ts",
    exportName: "updateMaterial",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.catalog.priceBooks.addPriceItem",
    module: "catalog.priceBooks",
    file: "convex/catalog/priceBooks.ts",
    exportName: "addPriceItem",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.catalog.priceBooks.archivePriceBook",
    module: "catalog.priceBooks",
    file: "convex/catalog/priceBooks.ts",
    exportName: "archivePriceBook",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.catalog.priceBooks.createPriceBook",
    module: "catalog.priceBooks",
    file: "convex/catalog/priceBooks.ts",
    exportName: "createPriceBook",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.catalog.priceBooks.createPriceBookWithItem",
    module: "catalog.priceBooks",
    file: "convex/catalog/priceBooks.ts",
    exportName: "createPriceBookWithItem",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.catalog.priceBooks.deletePriceItem",
    module: "catalog.priceBooks",
    file: "convex/catalog/priceBooks.ts",
    exportName: "deletePriceItem",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.catalog.priceBooks.listPriceBooks",
    module: "catalog.priceBooks",
    file: "convex/catalog/priceBooks.ts",
    exportName: "listPriceBooks",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.catalog.priceBooks.quote",
    module: "catalog.priceBooks",
    file: "convex/catalog/priceBooks.ts",
    exportName: "quote",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.catalog.priceBooks.updatePriceItem",
    module: "catalog.priceBooks",
    file: "convex/catalog/priceBooks.ts",
    exportName: "updatePriceItem",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.catalog.resources.createResource",
    module: "catalog.resources",
    file: "convex/catalog/resources.ts",
    exportName: "createResource",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.catalog.resources.deleteResource",
    module: "catalog.resources",
    file: "convex/catalog/resources.ts",
    exportName: "deleteResource",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.catalog.resources.getResource",
    module: "catalog.resources",
    file: "convex/catalog/resources.ts",
    exportName: "getResource",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.catalog.resources.listResources",
    module: "catalog.resources",
    file: "convex/catalog/resources.ts",
    exportName: "listResources",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.catalog.resources.setResourceImages",
    module: "catalog.resources",
    file: "convex/catalog/resources.ts",
    exportName: "setResourceImages",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.catalog.resources.updateResource",
    module: "catalog.resources",
    file: "convex/catalog/resources.ts",
    exportName: "updateResource",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.comms.chat.addConversationMember",
    module: "comms.chat",
    file: "convex/comms/chat.ts",
    exportName: "addConversationMember",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.comms.chat.createConversation",
    module: "comms.chat",
    file: "convex/comms/chat.ts",
    exportName: "createConversation",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.comms.chat.createThread",
    module: "comms.chat",
    file: "convex/comms/chat.ts",
    exportName: "createThread",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.comms.chat.getMessagesPaginated",
    module: "comms.chat",
    file: "convex/comms/chat.ts",
    exportName: "getMessagesPaginated",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.comms.chat.getThreadStatus",
    module: "comms.chat",
    file: "convex/comms/chat.ts",
    exportName: "getThreadStatus",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.comms.chat.listAddableMembers",
    module: "comms.chat",
    file: "convex/comms/chat.ts",
    exportName: "listAddableMembers",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.comms.chat.listConversationMembers",
    module: "comms.chat",
    file: "convex/comms/chat.ts",
    exportName: "listConversationMembers",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.comms.chat.listConversations",
    module: "comms.chat",
    file: "convex/comms/chat.ts",
    exportName: "listConversations",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.comms.chat.listMessages",
    module: "comms.chat",
    file: "convex/comms/chat.ts",
    exportName: "listMessages",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.comms.chat.listThreads",
    module: "comms.chat",
    file: "convex/comms/chat.ts",
    exportName: "listThreads",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.comms.chat.markThreadRead",
    module: "comms.chat",
    file: "convex/comms/chat.ts",
    exportName: "markThreadRead",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.comms.chat.removeConversationMember",
    module: "comms.chat",
    file: "convex/comms/chat.ts",
    exportName: "removeConversationMember",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.comms.chat.sendMessage",
    module: "comms.chat",
    file: "convex/comms/chat.ts",
    exportName: "sendMessage",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.comms.chat.updateConversationTitle",
    module: "comms.chat",
    file: "convex/comms/chat.ts",
    exportName: "updateConversationTitle",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.comms.presence.heartbeat",
    module: "comms.presence",
    file: "convex/comms/presence.ts",
    exportName: "heartbeat",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.comms.presence.listPresence",
    module: "comms.presence",
    file: "convex/comms/presence.ts",
    exportName: "listPresence",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.content.moderation.validateTextContent",
    module: "content.moderation",
    file: "convex/content/moderation.ts",
    exportName: "validateTextContent",
    wrapper: "authzAction",
    public: false,
  },
  {
    ref: "api.content.moderationQueue.retryTargetModeration",
    module: "content.moderationQueue",
    file: "convex/content/moderationQueue.ts",
    exportName: "retryTargetModeration",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.events.eventTypes.archiveEventType",
    module: "events.eventTypes",
    file: "convex/events/eventTypes.ts",
    exportName: "archiveEventType",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.events.eventTypes.createEventType",
    module: "events.eventTypes",
    file: "convex/events/eventTypes.ts",
    exportName: "createEventType",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.events.eventTypes.getEventType",
    module: "events.eventTypes",
    file: "convex/events/eventTypes.ts",
    exportName: "getEventType",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.events.eventTypes.getEventTypeBySlug",
    module: "events.eventTypes",
    file: "convex/events/eventTypes.ts",
    exportName: "getEventTypeBySlug",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.events.eventTypes.listEventTypes",
    module: "events.eventTypes",
    file: "convex/events/eventTypes.ts",
    exportName: "listEventTypes",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.events.eventTypes.setEventTypeMaterials",
    module: "events.eventTypes",
    file: "convex/events/eventTypes.ts",
    exportName: "setEventTypeMaterials",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.events.eventTypes.setEventTypeResources",
    module: "events.eventTypes",
    file: "convex/events/eventTypes.ts",
    exportName: "setEventTypeResources",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.events.eventTypes.updateEventType",
    module: "events.eventTypes",
    file: "convex/events/eventTypes.ts",
    exportName: "updateEventType",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.events.feedback.getMyFeedback",
    module: "events.feedback",
    file: "convex/events/feedback.ts",
    exportName: "getMyFeedback",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.events.feedback.listFeedback",
    module: "events.feedback",
    file: "convex/events/feedback.ts",
    exportName: "listFeedback",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.events.feedback.submitFeedback",
    module: "events.feedback",
    file: "convex/events/feedback.ts",
    exportName: "submitFeedback",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.events.occurrences.cancelOccurrence",
    module: "events.occurrences",
    file: "convex/events/occurrences.ts",
    exportName: "cancelOccurrence",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.events.occurrences.completeOccurrence",
    module: "events.occurrences",
    file: "convex/events/occurrences.ts",
    exportName: "completeOccurrence",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.events.occurrences.createEventSeries",
    module: "events.occurrences",
    file: "convex/events/occurrences.ts",
    exportName: "createEventSeries",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.events.occurrences.createOccurrence",
    module: "events.occurrences",
    file: "convex/events/occurrences.ts",
    exportName: "createOccurrence",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.events.occurrences.listOccurrencesBySeries",
    module: "events.occurrences",
    file: "convex/events/occurrences.ts",
    exportName: "listOccurrencesBySeries",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.events.occurrences.listUpcomingOccurrences",
    module: "events.occurrences",
    file: "convex/events/occurrences.ts",
    exportName: "listUpcomingOccurrences",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.events.occurrences.materializeOccurrences",
    module: "events.occurrences",
    file: "convex/events/occurrences.ts",
    exportName: "materializeOccurrences",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.events.occurrences.updateOccurrence",
    module: "events.occurrences",
    file: "convex/events/occurrences.ts",
    exportName: "updateOccurrence",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.events.registrations.approveRegistration",
    module: "events.registrations",
    file: "convex/events/registrations.ts",
    exportName: "approveRegistration",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.events.registrations.cancelRegistration",
    module: "events.registrations",
    file: "convex/events/registrations.ts",
    exportName: "cancelRegistration",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.events.registrations.checkInByCode",
    module: "events.registrations",
    file: "convex/events/registrations.ts",
    exportName: "checkInByCode",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.events.registrations.checkInRegistration",
    module: "events.registrations",
    file: "convex/events/registrations.ts",
    exportName: "checkInRegistration",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.events.registrations.confirmRegistration",
    module: "events.registrations",
    file: "convex/events/registrations.ts",
    exportName: "confirmRegistration",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.events.registrations.exportOccurrenceCsv",
    module: "events.registrations",
    file: "convex/events/registrations.ts",
    exportName: "exportOccurrenceCsv",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.events.registrations.getMyRegistrations",
    module: "events.registrations",
    file: "convex/events/registrations.ts",
    exportName: "getMyRegistrations",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.events.registrations.listRegistrationsForOccurrence",
    module: "events.registrations",
    file: "convex/events/registrations.ts",
    exportName: "listRegistrationsForOccurrence",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.events.registrations.markAttendedRegistration",
    module: "events.registrations",
    file: "convex/events/registrations.ts",
    exportName: "markAttendedRegistration",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.events.registrations.markNoShowRegistration",
    module: "events.registrations",
    file: "convex/events/registrations.ts",
    exportName: "markNoShowRegistration",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.events.registrations.registerForOccurrence",
    module: "events.registrations",
    file: "convex/events/registrations.ts",
    exportName: "registerForOccurrence",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.events.registrations.rejectRegistration",
    module: "events.registrations",
    file: "convex/events/registrations.ts",
    exportName: "rejectRegistration",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.events.registrations.transferRegistration",
    module: "events.registrations",
    file: "convex/events/registrations.ts",
    exportName: "transferRegistration",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.events.workshopEvents.listWorkshopEvents",
    module: "events.workshopEvents",
    file: "convex/events/workshopEvents.ts",
    exportName: "listWorkshopEvents",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.filesGateway.admin.listModeratableFiles",
    module: "filesGateway.admin",
    file: "convex/filesGateway/admin.ts",
    exportName: "listModeratableFiles",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.filesGateway.admin.retryFileModeration",
    module: "filesGateway.admin",
    file: "convex/filesGateway/admin.ts",
    exportName: "retryFileModeration",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.filesGateway.files.generateUploadUrl",
    module: "filesGateway.files",
    file: "convex/filesGateway/files.ts",
    exportName: "generateUploadUrl",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.filesGateway.files.getFileStatuses",
    module: "filesGateway.files",
    file: "convex/filesGateway/files.ts",
    exportName: "getFileStatuses",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.filesGateway.files.getFileUrl",
    module: "filesGateway.files",
    file: "convex/filesGateway/files.ts",
    exportName: "getFileUrl",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.filesGateway.files.trackUpload",
    module: "filesGateway.files",
    file: "convex/filesGateway/files.ts",
    exportName: "trackUpload",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.identity.memberships.acceptInvitation",
    module: "identity.memberships",
    file: "convex/identity/memberships.ts",
    exportName: "acceptInvitation",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.identity.memberships.inviteMember",
    module: "identity.memberships",
    file: "convex/identity/memberships.ts",
    exportName: "inviteMember",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.identity.memberships.listAssignableStaff",
    module: "identity.memberships",
    file: "convex/identity/memberships.ts",
    exportName: "listAssignableStaff",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.identity.memberships.listMembers",
    module: "identity.memberships",
    file: "convex/identity/memberships.ts",
    exportName: "listMembers",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.identity.memberships.removeMember",
    module: "identity.memberships",
    file: "convex/identity/memberships.ts",
    exportName: "removeMember",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.identity.memberships.revokeInvitation",
    module: "identity.memberships",
    file: "convex/identity/memberships.ts",
    exportName: "revokeInvitation",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.identity.memberships.suspendMember",
    module: "identity.memberships",
    file: "convex/identity/memberships.ts",
    exportName: "suspendMember",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.identity.memberships.unsuspendMember",
    module: "identity.memberships",
    file: "convex/identity/memberships.ts",
    exportName: "unsuspendMember",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.identity.memberships.updateMemberRole",
    module: "identity.memberships",
    file: "convex/identity/memberships.ts",
    exportName: "updateMemberRole",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.identity.organizations.archiveOrganization",
    module: "identity.organizations",
    file: "convex/identity/organizations.ts",
    exportName: "archiveOrganization",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.identity.organizations.createOrganization",
    module: "identity.organizations",
    file: "convex/identity/organizations.ts",
    exportName: "createOrganization",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.identity.organizations.getOrganization",
    module: "identity.organizations",
    file: "convex/identity/organizations.ts",
    exportName: "getOrganization",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.identity.organizations.listMyOrganizations",
    module: "identity.organizations",
    file: "convex/identity/organizations.ts",
    exportName: "listMyOrganizations",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.identity.organizations.updateOrganization",
    module: "identity.organizations",
    file: "convex/identity/organizations.ts",
    exportName: "updateOrganization",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.identity.profiles.getMyProfile",
    module: "identity.profiles",
    file: "convex/identity/profiles.ts",
    exportName: "getMyProfile",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.identity.profiles.getMyRole",
    module: "identity.profiles",
    file: "convex/identity/profiles.ts",
    exportName: "getMyRole",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.identity.profiles.requestBanUser",
    module: "identity.profiles",
    file: "convex/identity/profiles.ts",
    exportName: "requestBanUser",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.identity.profiles.requestUnbanUser",
    module: "identity.profiles",
    file: "convex/identity/profiles.ts",
    exportName: "requestUnbanUser",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.identity.profiles.updateMyProfile",
    module: "identity.profiles",
    file: "convex/identity/profiles.ts",
    exportName: "updateMyProfile",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.notify.announcements.sendAnnouncement",
    module: "notify.announcements",
    file: "convex/notify/announcements.ts",
    exportName: "sendAnnouncement",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.notify.preferences.getMyNotificationPreferences",
    module: "notify.preferences",
    file: "convex/notify/preferences.ts",
    exportName: "getMyNotificationPreferences",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.notify.preferences.setMyNotificationPreferences",
    module: "notify.preferences",
    file: "convex/notify/preferences.ts",
    exportName: "setMyNotificationPreferences",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.notify.queue.listMyNotifications",
    module: "notify.queue",
    file: "convex/notify/queue.ts",
    exportName: "listMyNotifications",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.notify.queue.listNotificationDeliveries",
    module: "notify.queue",
    file: "convex/notify/queue.ts",
    exportName: "listNotificationDeliveries",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.notify.queue.listNotifications",
    module: "notify.queue",
    file: "convex/notify/queue.ts",
    exportName: "listNotifications",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.notify.reminders.listReminders",
    module: "notify.reminders",
    file: "convex/notify/reminders.ts",
    exportName: "listReminders",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.notify.settings.getNotificationSettings",
    module: "notify.settings",
    file: "convex/notify/settings.ts",
    exportName: "getNotificationSettings",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.notify.settings.upsertNotificationSettings",
    module: "notify.settings",
    file: "convex/notify/settings.ts",
    exportName: "upsertNotificationSettings",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.notify.templates.archiveNotificationTemplate",
    module: "notify.templates",
    file: "convex/notify/templates.ts",
    exportName: "archiveNotificationTemplate",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.notify.templates.listNotificationTemplates",
    module: "notify.templates",
    file: "convex/notify/templates.ts",
    exportName: "listNotificationTemplates",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.notify.templates.upsertNotificationTemplate",
    module: "notify.templates",
    file: "convex/notify/templates.ts",
    exportName: "upsertNotificationTemplate",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.publishing.discovery.getPublicEventIcal",
    module: "publishing.discovery",
    file: "convex/publishing/discovery.ts",
    exportName: "getPublicEventIcal",
    wrapper: "publicQuery",
    public: true,
  },
  {
    ref: "api.publishing.discovery.getPublicEventType",
    module: "publishing.discovery",
    file: "convex/publishing/discovery.ts",
    exportName: "getPublicEventType",
    wrapper: "publicQuery",
    public: true,
  },
  {
    ref: "api.publishing.discovery.getPublicOrganization",
    module: "publishing.discovery",
    file: "convex/publishing/discovery.ts",
    exportName: "getPublicOrganization",
    wrapper: "publicQuery",
    public: true,
  },
  {
    ref: "api.publishing.discovery.listPublicEventTypes",
    module: "publishing.discovery",
    file: "convex/publishing/discovery.ts",
    exportName: "listPublicEventTypes",
    wrapper: "publicQuery",
    public: true,
  },
  {
    ref: "api.publishing.discovery.listPublicOccurrences",
    module: "publishing.discovery",
    file: "convex/publishing/discovery.ts",
    exportName: "listPublicOccurrences",
    wrapper: "publicQuery",
    public: true,
  },
  {
    ref: "api.reporting.exports.exportBookingsCsv",
    module: "reporting.exports",
    file: "convex/reporting/exports.ts",
    exportName: "exportBookingsCsv",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.reporting.exports.exportPaymentsCsv",
    module: "reporting.exports",
    file: "convex/reporting/exports.ts",
    exportName: "exportPaymentsCsv",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.reporting.exports.getOrgAnalyticsSummary",
    module: "reporting.exports",
    file: "convex/reporting/exports.ts",
    exportName: "getOrgAnalyticsSummary",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.webhooks.endpoints.createWebhookEndpoint",
    module: "webhooks.endpoints",
    file: "convex/webhooks/endpoints.ts",
    exportName: "createWebhookEndpoint",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.webhooks.endpoints.deleteWebhookEndpoint",
    module: "webhooks.endpoints",
    file: "convex/webhooks/endpoints.ts",
    exportName: "deleteWebhookEndpoint",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.webhooks.endpoints.listWebhookDeliveries",
    module: "webhooks.endpoints",
    file: "convex/webhooks/endpoints.ts",
    exportName: "listWebhookDeliveries",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.webhooks.endpoints.listWebhookEndpoints",
    module: "webhooks.endpoints",
    file: "convex/webhooks/endpoints.ts",
    exportName: "listWebhookEndpoints",
    wrapper: "authzQuery",
    public: false,
  },
  {
    ref: "api.webhooks.endpoints.rotateWebhookSecret",
    module: "webhooks.endpoints",
    file: "convex/webhooks/endpoints.ts",
    exportName: "rotateWebhookSecret",
    wrapper: "authzMutation",
    public: false,
  },
  {
    ref: "api.webhooks.endpoints.updateWebhookEndpoint",
    module: "webhooks.endpoints",
    file: "convex/webhooks/endpoints.ts",
    exportName: "updateWebhookEndpoint",
    wrapper: "authzMutation",
    public: false,
  },
];

const BY_REF: Readonly<Record<string, GeneratedAuthMatrixEndpoint>> =
  Object.fromEntries(
    GENERATED_AUTH_MATRIX.map((endpoint) => [endpoint.ref, endpoint]),
  );

describe("generated auth matrix inventory contract", () => {
  test("contract rows are unique, ordered, and internally consistent", () => {
    validateAuthMatrixContract();
  });

  test("public endpoints are explicit, runtimeCovered, and in runtime matrix", () => {
    assertPublicEndpointContract();
  });

  test("every contract module has a runtime-matrix representative", () => {
    assertModuleRuntimeRepresentatives();
  });

  test("publicQuery endpoints match the exact reviewed allowlist", () => {
    expect(
      GENERATED_AUTH_MATRIX.filter(
        (endpoint) => endpoint.wrapper === "publicQuery",
      ).map((endpoint) => endpoint.ref),
    ).toEqual([...PUBLIC_ENDPOINT_ALLOWLIST]);
  });

  test("inventory and contract are fresh vs convex wrappers", () => {
    assertGeneratedInventoryFresh(GENERATED_AUTH_MATRIX);
  });
});

describe("admin.dummyData", () => {
  test("clearDummyData matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.admin.dummyData.clearDummyData"]);
  });
  test("seedDummyData matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.admin.dummyData.seedDummyData"]);
  });
});

describe("admin.inbox", () => {
  test("getStaffInbox matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.admin.inbox.getStaffInbox"]);
  });
});

describe("auth", () => {
  test("getCurrentUser matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.auth.getCurrentUser"]);
  });
});

describe("bookings.availability", () => {
  test("getBookedTimeSlots matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.bookings.availability.getBookedTimeSlots"],
    );
  });
});

describe("bookings.bookings", () => {
  test("assignStaff matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.bookings.bookings.assignStaff"]);
  });
  test("createBooking matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.bookings.bookings.createBooking"]);
  });
  test("createBookingFromService matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.bookings.bookings.createBookingFromService"],
    );
  });
  test("getBooking matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.bookings.bookings.getBooking"]);
  });
  test("listBookings matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.bookings.bookings.listBookings"]);
  });
  test("transitionBookingStatus matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.bookings.bookings.transitionBookingStatus"],
    );
  });
  test("updateBookingDetails matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.bookings.bookings.updateBookingDetails"],
    );
  });
  test("updateBookingStatus matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.bookings.bookings.updateBookingStatus"]);
  });
});

describe("bookings.lines", () => {
  test("addBookingLine matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.bookings.lines.addBookingLine"]);
  });
  test("deleteBookingLine matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.bookings.lines.deleteBookingLine"]);
  });
  test("updateBookingLine matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.bookings.lines.updateBookingLine"]);
  });
  test("updateBookingLinePricing matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.bookings.lines.updateBookingLinePricing"],
    );
  });
});

describe("bookings.outbox", () => {
  test("listDomainEvents matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.bookings.outbox.listDomainEvents"]);
  });
  test("requeueDeadLetterEvent matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.bookings.outbox.requeueDeadLetterEvent"],
    );
  });
});

describe("bookings.paymentIntents", () => {
  test("cancelPaymentIntent matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.bookings.paymentIntents.cancelPaymentIntent"],
    );
  });
  test("createPaymentIntent matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.bookings.paymentIntents.createPaymentIntent"],
    );
  });
});

describe("bookings.payments", () => {
  test("amendPaymentMetadata matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.bookings.payments.amendPaymentMetadata"],
    );
  });
  test("confirmPayment matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.bookings.payments.confirmPayment"]);
  });
  test("listPayments matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.bookings.payments.listPayments"]);
  });
  test("markBookingPaid matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.bookings.payments.markBookingPaid"]);
  });
  test("recordPayment matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.bookings.payments.recordPayment"]);
  });
  test("refundPayment matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.bookings.payments.refundPayment"]);
  });
  test("voidPayment matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.bookings.payments.voidPayment"]);
  });
});

describe("bookings.queries", () => {
  test("getBookingConversation matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.bookings.queries.getBookingConversation"],
    );
  });
  test("getBookingDetails matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.bookings.queries.getBookingDetails"]);
  });
  test("listAssignedBookingIds matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.bookings.queries.listAssignedBookingIds"],
    );
  });
});

describe("calendar.booking", () => {
  test("getCalendarBookings matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.calendar.booking.getCalendarBookings"]);
  });
  test("getCalendarFrame matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.calendar.booking.getCalendarFrame"]);
  });
});

describe("catalog.materials", () => {
  test("adjustStock matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.catalog.materials.adjustStock"]);
  });
  test("createMaterial matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.catalog.materials.createMaterial"]);
  });
  test("deleteMaterial matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.catalog.materials.deleteMaterial"]);
  });
  test("getMaterial matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.catalog.materials.getMaterial"]);
  });
  test("listMaterials matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.catalog.materials.listMaterials"]);
  });
  test("listStockMovements matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.catalog.materials.listStockMovements"]);
  });
  test("updateMaterial matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.catalog.materials.updateMaterial"]);
  });
});

describe("catalog.priceBooks", () => {
  test("addPriceItem matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.catalog.priceBooks.addPriceItem"]);
  });
  test("archivePriceBook matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.catalog.priceBooks.archivePriceBook"]);
  });
  test("createPriceBook matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.catalog.priceBooks.createPriceBook"]);
  });
  test("createPriceBookWithItem matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.catalog.priceBooks.createPriceBookWithItem"],
    );
  });
  test("deletePriceItem matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.catalog.priceBooks.deletePriceItem"]);
  });
  test("listPriceBooks matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.catalog.priceBooks.listPriceBooks"]);
  });
  test("quote matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.catalog.priceBooks.quote"]);
  });
  test("updatePriceItem matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.catalog.priceBooks.updatePriceItem"]);
  });
});

describe("catalog.resources", () => {
  test("createResource matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.catalog.resources.createResource"]);
  });
  test("deleteResource matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.catalog.resources.deleteResource"]);
  });
  test("getResource matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.catalog.resources.getResource"]);
  });
  test("listResources matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.catalog.resources.listResources"]);
  });
  test("setResourceImages matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.catalog.resources.setResourceImages"]);
  });
  test("updateResource matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.catalog.resources.updateResource"]);
  });
});

describe("comms.chat", () => {
  test("addConversationMember matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.comms.chat.addConversationMember"]);
  });
  test("createConversation matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.comms.chat.createConversation"]);
  });
  test("createThread matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.comms.chat.createThread"]);
  });
  test("getMessagesPaginated matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.comms.chat.getMessagesPaginated"]);
  });
  test("getThreadStatus matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.comms.chat.getThreadStatus"]);
  });
  test("listAddableMembers matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.comms.chat.listAddableMembers"]);
  });
  test("listConversationMembers matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.comms.chat.listConversationMembers"]);
  });
  test("listConversations matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.comms.chat.listConversations"]);
  });
  test("listMessages matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.comms.chat.listMessages"]);
  });
  test("listThreads matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.comms.chat.listThreads"]);
  });
  test("markThreadRead matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.comms.chat.markThreadRead"]);
  });
  test("removeConversationMember matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.comms.chat.removeConversationMember"]);
  });
  test("sendMessage matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.comms.chat.sendMessage"]);
  });
  test("updateConversationTitle matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.comms.chat.updateConversationTitle"]);
  });
});

describe("comms.presence", () => {
  test("heartbeat matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.comms.presence.heartbeat"]);
  });
  test("listPresence matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.comms.presence.listPresence"]);
  });
});

describe("content.moderation", () => {
  test("validateTextContent matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.content.moderation.validateTextContent"],
    );
  });
});

describe("content.moderationQueue", () => {
  test("retryTargetModeration matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.content.moderationQueue.retryTargetModeration"],
    );
  });
});

describe("events.eventTypes", () => {
  test("archiveEventType matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.events.eventTypes.archiveEventType"]);
  });
  test("createEventType matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.events.eventTypes.createEventType"]);
  });
  test("getEventType matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.events.eventTypes.getEventType"]);
  });
  test("getEventTypeBySlug matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.events.eventTypes.getEventTypeBySlug"]);
  });
  test("listEventTypes matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.events.eventTypes.listEventTypes"]);
  });
  test("setEventTypeMaterials matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.events.eventTypes.setEventTypeMaterials"],
    );
  });
  test("setEventTypeResources matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.events.eventTypes.setEventTypeResources"],
    );
  });
  test("updateEventType matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.events.eventTypes.updateEventType"]);
  });
});

describe("events.feedback", () => {
  test("getMyFeedback matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.events.feedback.getMyFeedback"]);
  });
  test("listFeedback matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.events.feedback.listFeedback"]);
  });
  test("submitFeedback matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.events.feedback.submitFeedback"]);
  });
});

describe("events.occurrences", () => {
  test("cancelOccurrence matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.events.occurrences.cancelOccurrence"]);
  });
  test("completeOccurrence matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.events.occurrences.completeOccurrence"]);
  });
  test("createEventSeries matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.events.occurrences.createEventSeries"]);
  });
  test("createOccurrence matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.events.occurrences.createOccurrence"]);
  });
  test("listOccurrencesBySeries matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.events.occurrences.listOccurrencesBySeries"],
    );
  });
  test("listUpcomingOccurrences matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.events.occurrences.listUpcomingOccurrences"],
    );
  });
  test("materializeOccurrences matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.events.occurrences.materializeOccurrences"],
    );
  });
  test("updateOccurrence matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.events.occurrences.updateOccurrence"]);
  });
});

describe("events.registrations", () => {
  test("approveRegistration matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.events.registrations.approveRegistration"],
    );
  });
  test("cancelRegistration matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.events.registrations.cancelRegistration"],
    );
  });
  test("checkInByCode matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.events.registrations.checkInByCode"]);
  });
  test("checkInRegistration matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.events.registrations.checkInRegistration"],
    );
  });
  test("confirmRegistration matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.events.registrations.confirmRegistration"],
    );
  });
  test("exportOccurrenceCsv matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.events.registrations.exportOccurrenceCsv"],
    );
  });
  test("getMyRegistrations matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.events.registrations.getMyRegistrations"],
    );
  });
  test("listRegistrationsForOccurrence matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.events.registrations.listRegistrationsForOccurrence"],
    );
  });
  test("markAttendedRegistration matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.events.registrations.markAttendedRegistration"],
    );
  });
  test("markNoShowRegistration matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.events.registrations.markNoShowRegistration"],
    );
  });
  test("registerForOccurrence matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.events.registrations.registerForOccurrence"],
    );
  });
  test("rejectRegistration matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.events.registrations.rejectRegistration"],
    );
  });
  test("transferRegistration matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.events.registrations.transferRegistration"],
    );
  });
});

describe("events.workshopEvents", () => {
  test("listWorkshopEvents matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.events.workshopEvents.listWorkshopEvents"],
    );
  });
});

describe("filesGateway.admin", () => {
  test("listModeratableFiles matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.filesGateway.admin.listModeratableFiles"],
    );
  });
  test("retryFileModeration matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.filesGateway.admin.retryFileModeration"],
    );
  });
});

describe("filesGateway.files", () => {
  test("generateUploadUrl matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.filesGateway.files.generateUploadUrl"]);
  });
  test("getFileStatuses matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.filesGateway.files.getFileStatuses"]);
  });
  test("getFileUrl matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.filesGateway.files.getFileUrl"]);
  });
  test("trackUpload matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.filesGateway.files.trackUpload"]);
  });
});

describe("identity.memberships", () => {
  test("acceptInvitation matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.identity.memberships.acceptInvitation"]);
  });
  test("inviteMember matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.identity.memberships.inviteMember"]);
  });
  test("listAssignableStaff matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.identity.memberships.listAssignableStaff"],
    );
  });
  test("listMembers matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.identity.memberships.listMembers"]);
  });
  test("removeMember matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.identity.memberships.removeMember"]);
  });
  test("revokeInvitation matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.identity.memberships.revokeInvitation"]);
  });
  test("suspendMember matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.identity.memberships.suspendMember"]);
  });
  test("unsuspendMember matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.identity.memberships.unsuspendMember"]);
  });
  test("updateMemberRole matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.identity.memberships.updateMemberRole"]);
  });
});

describe("identity.organizations", () => {
  test("archiveOrganization matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.identity.organizations.archiveOrganization"],
    );
  });
  test("createOrganization matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.identity.organizations.createOrganization"],
    );
  });
  test("getOrganization matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.identity.organizations.getOrganization"],
    );
  });
  test("listMyOrganizations matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.identity.organizations.listMyOrganizations"],
    );
  });
  test("updateOrganization matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.identity.organizations.updateOrganization"],
    );
  });
});

describe("identity.profiles", () => {
  test("getMyProfile matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.identity.profiles.getMyProfile"]);
  });
  test("getMyRole matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.identity.profiles.getMyRole"]);
  });
  test("requestBanUser matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.identity.profiles.requestBanUser"]);
  });
  test("requestUnbanUser matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.identity.profiles.requestUnbanUser"]);
  });
  test("updateMyProfile matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.identity.profiles.updateMyProfile"]);
  });
});

describe("notify.announcements", () => {
  test("sendAnnouncement matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.notify.announcements.sendAnnouncement"]);
  });
});

describe("notify.preferences", () => {
  test("getMyNotificationPreferences matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.notify.preferences.getMyNotificationPreferences"],
    );
  });
  test("setMyNotificationPreferences matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.notify.preferences.setMyNotificationPreferences"],
    );
  });
});

describe("notify.queue", () => {
  test("listMyNotifications matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.notify.queue.listMyNotifications"]);
  });
  test("listNotificationDeliveries matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.notify.queue.listNotificationDeliveries"],
    );
  });
  test("listNotifications matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.notify.queue.listNotifications"]);
  });
});

describe("notify.reminders", () => {
  test("listReminders matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.notify.reminders.listReminders"]);
  });
});

describe("notify.settings", () => {
  test("getNotificationSettings matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.notify.settings.getNotificationSettings"],
    );
  });
  test("upsertNotificationSettings matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.notify.settings.upsertNotificationSettings"],
    );
  });
});

describe("notify.templates", () => {
  test("archiveNotificationTemplate matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.notify.templates.archiveNotificationTemplate"],
    );
  });
  test("listNotificationTemplates matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.notify.templates.listNotificationTemplates"],
    );
  });
  test("upsertNotificationTemplate matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.notify.templates.upsertNotificationTemplate"],
    );
  });
});

describe("publishing.discovery", () => {
  test("getPublicEventIcal matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.publishing.discovery.getPublicEventIcal"],
    );
  });
  test("getPublicEventType matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.publishing.discovery.getPublicEventType"],
    );
  });
  test("getPublicOrganization matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.publishing.discovery.getPublicOrganization"],
    );
  });
  test("listPublicEventTypes matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.publishing.discovery.listPublicEventTypes"],
    );
  });
  test("listPublicOccurrences matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.publishing.discovery.listPublicOccurrences"],
    );
  });
});

describe("reporting.exports", () => {
  test("exportBookingsCsv matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.reporting.exports.exportBookingsCsv"]);
  });
  test("exportPaymentsCsv matches the auth-matrix contract", () => {
    assertEndpointContract(BY_REF["api.reporting.exports.exportPaymentsCsv"]);
  });
  test("getOrgAnalyticsSummary matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.reporting.exports.getOrgAnalyticsSummary"],
    );
  });
});

describe("webhooks.endpoints", () => {
  test("createWebhookEndpoint matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.webhooks.endpoints.createWebhookEndpoint"],
    );
  });
  test("deleteWebhookEndpoint matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.webhooks.endpoints.deleteWebhookEndpoint"],
    );
  });
  test("listWebhookDeliveries matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.webhooks.endpoints.listWebhookDeliveries"],
    );
  });
  test("listWebhookEndpoints matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.webhooks.endpoints.listWebhookEndpoints"],
    );
  });
  test("rotateWebhookSecret matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.webhooks.endpoints.rotateWebhookSecret"],
    );
  });
  test("updateWebhookEndpoint matches the auth-matrix contract", () => {
    assertEndpointContract(
      BY_REF["api.webhooks.endpoints.updateWebhookEndpoint"],
    );
  });
});
