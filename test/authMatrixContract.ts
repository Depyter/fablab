// Curated auth-matrix contract for every client-callable Convex endpoint.
//
// This is the human-reviewed source of truth for per-endpoint authorization:
// tier, platform-admin bypass behavior, runtime-matrix coverage and a note
// explaining the effective gate. test/generatedAuthMatrix.test.ts asserts the
// scanned convex/**/*.ts wrapper inventory matches these entries exactly.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { expect } from "vitest";
import {
  AUTH_MATRIX_TEST_RELATIVE_PATH,
  compareCodePoints,
  GENERATED_TEST_RELATIVE_PATH,
  renderGeneratedAuthMatrix,
  resolveRepoRoot,
  scanClientEndpoints,
  stripComments,
  stripCommentsAndStrings,
} from "../scripts/generate-auth-matrix.mjs";

export type ClientWrapper =
  "authzQuery" | "authzMutation" | "authzAction" | "publicQuery";

// Tier meanings:
// - public: publicQuery, unauthenticated.
// - authenticated: authz wrapper only; any active, unsuspended profile.
// - member: any active org member (handlers may narrow to own resources).
// - staff: owner/admin/staff or platform.admin org member.
// - admin: owner/admin or platform.admin org member.
// - owner: owner only (platform.admin org member allowed).
// - platform-admin: platform.admin profile privilege required.
// - org-create: org.create profile privilege (platform.admin implies it).
export type AuthTier =
  | "public"
  | "authenticated"
  | "member"
  | "staff"
  | "admin"
  | "owner"
  | "platform-admin"
  | "org-create";

export const AUTH_TIERS: ReadonlyArray<AuthTier> = [
  "public",
  "authenticated",
  "member",
  "staff",
  "admin",
  "owner",
  "platform-admin",
  "org-create",
];

export interface GeneratedAuthMatrixEndpoint {
  readonly ref: string;
  readonly module: string;
  readonly file: string;
  readonly exportName: string;
  readonly wrapper: ClientWrapper;
  readonly public: boolean;
}

export interface AuthMatrixContractEntry {
  readonly ref: string;
  readonly module: string;
  readonly file: string;
  readonly exportName: string;
  readonly wrapper: ClientWrapper;
  readonly tier: AuthTier;
  /**
   * True when an active org member with platform.admin passes the endpoint's
   * role gate (subject to resource scoping and payload validation). False
   * where the handler check is role-only and ignores platform.admin.
   */
  readonly platformAdminAllowed: boolean;
  readonly runtimeCovered: boolean;
  readonly note: string;
}

type ContractRow = [
  ref: string,
  module: string,
  exportName: string,
  wrapper: ClientWrapper,
  tier: AuthTier,
  platformAdminAllowed: boolean,
  runtimeCovered: boolean,
  note: string,
];

// Explicit one-row-per-endpoint contract. Keep sorted by ref.
const CONTRACT_ROWS: ReadonlyArray<ContractRow> = [
  [
    "api.admin.dummyData.clearDummyData",
    "admin.dummyData",
    "clearDummyData",
    "authzMutation",
    "owner",
    true,
    true,
    "Dev-only seeder wipe gated by VITE_ENV=development, ENABLE_DUMMY_SEEDER=true, non-prod deployment; owner or platform.admin only.",
  ],
  [
    "api.admin.dummyData.seedDummyData",
    "admin.dummyData",
    "seedDummyData",
    "authzMutation",
    "owner",
    true,
    false,
    "Dev-only full dummy seeder gated by VITE_ENV=development, ENABLE_DUMMY_SEEDER=true, non-prod deployment; owner or platform.admin only.",
  ],
  [
    "api.admin.inbox.getStaffInbox",
    "admin.inbox",
    "getStaffInbox",
    "authzQuery",
    "staff",
    true,
    true,
    "Org-scoped staff inbox; requireStaffTier (owner/admin/staff or platform.admin) only; bounded sections and capped counts.",
  ],
  [
    "api.auth.getCurrentUser",
    "auth",
    "getCurrentUser",
    "authzQuery",
    "authenticated",
    true,
    true,
    "authzQuery wrapper only: returns the identity for any active, unsuspended profile; no organization membership required.",
  ],
  [
    "api.bookings.availability.getBookedTimeSlots",
    "bookings.availability",
    "getBookedTimeSlots",
    "publicQuery",
    "public",
    true,
    true,
    "publicQuery; active org + active non-private (public/unlisted) moderation-visible event type; returns only opaque usageId/time windows, never customer data.",
  ],
  [
    "api.bookings.bookings.assignStaff",
    "bookings.bookings",
    "assignStaff",
    "authzMutation",
    "staff",
    true,
    false,
    "booking.manage with relationship none: staff tier or platform.admin org member only.",
  ],
  [
    "api.bookings.bookings.createBooking",
    "bookings.bookings",
    "createBooking",
    "authzMutation",
    "member",
    true,
    true,
    "booking.create: active member may book for self; staff tier/platform.admin may book for others; private event types require staff tier (owner/admin/staff or platform.admin org member).",
  ],
  [
    "api.bookings.bookings.createBookingFromService",
    "bookings.bookings",
    "createBookingFromService",
    "authzMutation",
    "member",
    true,
    false,
    "booking.create: active member creates a priced service booking as themselves (no participant arg; participantProfileId and createdBy are the caller); private event-type gate uses actorIsStaffTier (owner/admin/staff or platform.admin org member).",
  ],
  [
    "api.bookings.bookings.getBooking",
    "bookings.bookings",
    "getBooking",
    "authzQuery",
    "member",
    true,
    true,
    "booking.read with handler relationship owner when caller is the booking participant, otherwise none (no assignee relationship here): participant owner, staff-tier role, or platform.admin; non-staff material cost fields stripped and moderation metadata stripped for non-moderation staff.",
  ],
  [
    "api.bookings.bookings.listBookings",
    "bookings.bookings",
    "listBookings",
    "authzQuery",
    "member",
    true,
    false,
    "org.read: members see only their own bookings; staff tier sees all org statuses (moderation metadata staff-only).",
  ],
  [
    "api.bookings.bookings.transitionBookingStatus",
    "bookings.bookings",
    "transitionBookingStatus",
    "authzMutation",
    "member",
    true,
    false,
    "booking.manage with owner relationship: own booking participant or staff tier; transition rules still apply.",
  ],
  [
    "api.bookings.bookings.updateBookingDetails",
    "bookings.bookings",
    "updateBookingDetails",
    "authzMutation",
    "member",
    true,
    true,
    "Own booking participant while pending, or staff tier (owner/admin/staff or platform.admin org member) via actorIsStaffTier policy.",
  ],
  [
    "api.bookings.bookings.updateBookingStatus",
    "bookings.bookings",
    "updateBookingStatus",
    "authzMutation",
    "staff",
    true,
    false,
    "booking.manage with relationship none: staff tier or platform.admin org member only.",
  ],
  [
    "api.bookings.lines.addBookingLine",
    "bookings.lines",
    "addBookingLine",
    "authzMutation",
    "staff",
    true,
    false,
    "catalog.manage: staff tier or platform.admin org member.",
  ],
  [
    "api.bookings.lines.deleteBookingLine",
    "bookings.lines",
    "deleteBookingLine",
    "authzMutation",
    "staff",
    true,
    false,
    "catalog.manage: staff tier or platform.admin org member.",
  ],
  [
    "api.bookings.lines.updateBookingLine",
    "bookings.lines",
    "updateBookingLine",
    "authzMutation",
    "staff",
    true,
    true,
    "catalog.manage: staff tier or platform.admin org member.",
  ],
  [
    "api.bookings.lines.updateBookingLinePricing",
    "bookings.lines",
    "updateBookingLinePricing",
    "authzMutation",
    "staff",
    true,
    false,
    "catalog.manage: staff tier or platform.admin org member; invoice totals stay sum of frozen lines.",
  ],
  [
    "api.bookings.outbox.listDomainEvents",
    "bookings.outbox",
    "listDomainEvents",
    "authzQuery",
    "staff",
    true,
    true,
    "Org-scoped requireStaffTier policy gate (owner/admin/staff or platform.admin org member); returns allowlisted event metadata DTO (no payload/snapshot), capped at newest 100 events.",
  ],
  [
    "api.bookings.outbox.requeueDeadLetterEvent",
    "bookings.outbox",
    "requeueDeadLetterEvent",
    "authzMutation",
    "staff",
    true,
    false,
    "session.manage: staff tier or platform.admin org member; requeues only dead-lettered org events.",
  ],
  [
    "api.bookings.paymentIntents.cancelPaymentIntent",
    "bookings.paymentIntents",
    "cancelPaymentIntent",
    "authzMutation",
    "member",
    true,
    false,
    "Booking participant/intent creator may cancel own intent, otherwise payment.record staff tier/platform.admin.",
  ],
  [
    "api.bookings.paymentIntents.createPaymentIntent",
    "bookings.paymentIntents",
    "createPaymentIntent",
    "authzMutation",
    "member",
    true,
    true,
    "Booking participant self-service intent, otherwise payment.record staff tier/platform.admin; bounded by remaining balance.",
  ],
  [
    "api.bookings.payments.amendPaymentMetadata",
    "bookings.payments",
    "amendPaymentMetadata",
    "authzMutation",
    "staff",
    true,
    false,
    "payment.record: staff tier or platform.admin org member; recorded payments only.",
  ],
  [
    "api.bookings.payments.confirmPayment",
    "bookings.payments",
    "confirmPayment",
    "authzMutation",
    "staff",
    true,
    false,
    "payment.record: staff tier or platform.admin org member; confirms unverified participant payment.",
  ],
  [
    "api.bookings.payments.listPayments",
    "bookings.payments",
    "listPayments",
    "authzQuery",
    "member",
    true,
    true,
    "booking.read with owner/assignee relationship: booking participant, assigned staff, or staff tier.",
  ],
  [
    "api.bookings.payments.markBookingPaid",
    "bookings.payments",
    "markBookingPaid",
    "authzMutation",
    "staff",
    true,
    false,
    "payment.record: staff tier or platform.admin org member; legacy paid marker.",
  ],
  [
    "api.bookings.payments.recordPayment",
    "bookings.payments",
    "recordPayment",
    "authzMutation",
    "member",
    true,
    false,
    "Booking participant self-records an unverified payment; staff tier/platform.admin records a trusted payment (payment.record).",
  ],
  [
    "api.bookings.payments.refundPayment",
    "bookings.payments",
    "refundPayment",
    "authzMutation",
    "staff",
    true,
    false,
    "payment.record: staff tier or platform.admin org member; bounded by refundable balance.",
  ],
  [
    "api.bookings.payments.voidPayment",
    "bookings.payments",
    "voidPayment",
    "authzMutation",
    "staff",
    true,
    false,
    "payment.record: staff tier or platform.admin org member; unverified payments only.",
  ],
  [
    "api.bookings.queries.getBookingConversation",
    "bookings.queries",
    "getBookingConversation",
    "authzQuery",
    "member",
    true,
    false,
    "booking.read with owner/assignee relationship; participant/assignee or staff tier.",
  ],
  [
    "api.bookings.queries.getBookingDetails",
    "bookings.queries",
    "getBookingDetails",
    "authzQuery",
    "member",
    true,
    true,
    "booking.read with owner/assignee relationship; participant/assignee or staff tier; DTO privacy by role.",
  ],
  [
    "api.bookings.queries.listAssignedBookingIds",
    "bookings.queries",
    "listAssignedBookingIds",
    "authzQuery",
    "member",
    true,
    false,
    "org.read: any active member; returns only bookings assigned to the caller (empty for non-assigned members).",
  ],
  [
    "api.calendar.booking.getCalendarBookings",
    "calendar.booking",
    "getCalendarBookings",
    "authzQuery",
    "member",
    true,
    false,
    "org.read: any active member; staff tier sees all org bookings, members see own/redacted resource slots.",
  ],
  [
    "api.calendar.booking.getCalendarFrame",
    "calendar.booking",
    "getCalendarFrame",
    "authzQuery",
    "member",
    true,
    true,
    "org.read: any active member; frame metadata filtered to member-visible event types unless staff tier.",
  ],
  [
    "api.catalog.materials.adjustStock",
    "catalog.materials",
    "adjustStock",
    "authzMutation",
    "staff",
    true,
    true,
    "catalog.manage: staff tier or platform.admin org member; ledger-checked stock adjustment.",
  ],
  [
    "api.catalog.materials.createMaterial",
    "catalog.materials",
    "createMaterial",
    "authzMutation",
    "staff",
    true,
    false,
    "catalog.manage: staff tier or platform.admin org member; free text queued for moderation.",
  ],
  [
    "api.catalog.materials.deleteMaterial",
    "catalog.materials",
    "deleteMaterial",
    "authzMutation",
    "staff",
    true,
    false,
    "catalog.manage: staff tier or platform.admin org member; reference guards and claim cleanup.",
  ],
  [
    "api.catalog.materials.getMaterial",
    "catalog.materials",
    "getMaterial",
    "authzQuery",
    "member",
    true,
    false,
    "org.read: any active member; moderation-hidden materials unavailable unless staff tier.",
  ],
  [
    "api.catalog.materials.listMaterials",
    "catalog.materials",
    "listMaterials",
    "authzQuery",
    "member",
    true,
    true,
    "org.read: any active member; moderation-hidden rows and staff fields filtered unless staff tier.",
  ],
  [
    "api.catalog.materials.listStockMovements",
    "catalog.materials",
    "listStockMovements",
    "authzQuery",
    "staff",
    true,
    false,
    "catalog.manage: staff tier or platform.admin org member; bounded ledger read.",
  ],
  [
    "api.catalog.materials.updateMaterial",
    "catalog.materials",
    "updateMaterial",
    "authzMutation",
    "staff",
    true,
    false,
    "catalog.manage: staff tier or platform.admin org member; free text requeued for moderation.",
  ],
  [
    "api.catalog.priceBooks.addPriceItem",
    "catalog.priceBooks",
    "addPriceItem",
    "authzMutation",
    "staff",
    true,
    false,
    "catalog.manage: staff tier or platform.admin org member.",
  ],
  [
    "api.catalog.priceBooks.archivePriceBook",
    "catalog.priceBooks",
    "archivePriceBook",
    "authzMutation",
    "staff",
    true,
    false,
    "catalog.manage: staff tier or platform.admin org member; blocked while referenced by event types.",
  ],
  [
    "api.catalog.priceBooks.createPriceBook",
    "catalog.priceBooks",
    "createPriceBook",
    "authzMutation",
    "staff",
    true,
    false,
    "catalog.manage: staff tier or platform.admin org member.",
  ],
  [
    "api.catalog.priceBooks.createPriceBookWithItem",
    "catalog.priceBooks",
    "createPriceBookWithItem",
    "authzMutation",
    "staff",
    true,
    false,
    "catalog.manage: staff tier or platform.admin org member.",
  ],
  [
    "api.catalog.priceBooks.deletePriceItem",
    "catalog.priceBooks",
    "deletePriceItem",
    "authzMutation",
    "staff",
    true,
    false,
    "catalog.manage: staff tier or platform.admin org member.",
  ],
  [
    "api.catalog.priceBooks.listPriceBooks",
    "catalog.priceBooks",
    "listPriceBooks",
    "authzQuery",
    "member",
    true,
    true,
    "org.read: any active member; explicit book/item projection.",
  ],
  [
    "api.catalog.priceBooks.quote",
    "catalog.priceBooks",
    "quote",
    "authzQuery",
    "member",
    true,
    false,
    "org.read: members may quote base prices; commercial terms (discount/tax/coupons/materials) require staff tier or platform.admin.",
  ],
  [
    "api.catalog.priceBooks.updatePriceItem",
    "catalog.priceBooks",
    "updatePriceItem",
    "authzMutation",
    "staff",
    true,
    false,
    "catalog.manage: staff tier or platform.admin org member.",
  ],
  [
    "api.catalog.resources.createResource",
    "catalog.resources",
    "createResource",
    "authzMutation",
    "staff",
    true,
    true,
    "catalog.manage: staff tier or platform.admin org member; free text queued for moderation.",
  ],
  [
    "api.catalog.resources.deleteResource",
    "catalog.resources",
    "deleteResource",
    "authzMutation",
    "staff",
    true,
    false,
    "catalog.manage: staff tier or platform.admin org member; reference guards and claim cleanup.",
  ],
  [
    "api.catalog.resources.getResource",
    "catalog.resources",
    "getResource",
    "authzQuery",
    "member",
    true,
    false,
    "org.read: any active member; moderation-hidden resources unavailable unless staff tier.",
  ],
  [
    "api.catalog.resources.listResources",
    "catalog.resources",
    "listResources",
    "authzQuery",
    "member",
    true,
    true,
    "org.read: any active member; moderation-hidden rows filtered unless staff tier.",
  ],
  [
    "api.catalog.resources.setResourceImages",
    "catalog.resources",
    "setResourceImages",
    "authzMutation",
    "staff",
    true,
    false,
    "catalog.manage: staff tier or platform.admin org member; claims images through files gateway.",
  ],
  [
    "api.catalog.resources.updateResource",
    "catalog.resources",
    "updateResource",
    "authzMutation",
    "staff",
    true,
    false,
    "catalog.manage: staff tier or platform.admin org member.",
  ],
  [
    "api.comms.chat.addConversationMember",
    "comms.chat",
    "addConversationMember",
    "authzMutation",
    "member",
    true,
    false,
    "Conversation participant pass chat.participate, then requireConversationManagement allows conversation creator or staff tier (owner/admin/staff or platform.admin org member).",
  ],
  [
    "api.comms.chat.createConversation",
    "comms.chat",
    "createConversation",
    "authzMutation",
    "member",
    true,
    true,
    "chat.participate with member relationship: any active org member may create a channel.",
  ],
  [
    "api.comms.chat.createThread",
    "comms.chat",
    "createThread",
    "authzMutation",
    "member",
    true,
    false,
    "Conversation participant (chat.participate member relationship) or staff tier; conversation must be writable.",
  ],
  [
    "api.comms.chat.getMessagesPaginated",
    "comms.chat",
    "getMessagesPaginated",
    "authzQuery",
    "member",
    true,
    false,
    "org.read plus conversation access (participant or staff tier); bounded pagination.",
  ],
  [
    "api.comms.chat.getThreadStatus",
    "comms.chat",
    "getThreadStatus",
    "authzQuery",
    "member",
    true,
    false,
    "org.read plus conversation access (participant or staff tier).",
  ],
  [
    "api.comms.chat.listAddableMembers",
    "comms.chat",
    "listAddableMembers",
    "authzQuery",
    "member",
    true,
    false,
    "Conversation access plus management: conversation creator or staff tier via actorIsStaffTier (owner/admin/staff or platform.admin org member).",
  ],
  [
    "api.comms.chat.listConversationMembers",
    "comms.chat",
    "listConversationMembers",
    "authzQuery",
    "member",
    true,
    false,
    "org.read plus conversation access (participant or staff tier); emails shown only to staff-tier viewers via actorCanViewEmails (owner/admin/staff or platform.admin org member).",
  ],
  [
    "api.comms.chat.listConversations",
    "comms.chat",
    "listConversations",
    "authzQuery",
    "member",
    true,
    false,
    "org.read: any active member; non-staff filtered to accessible conversations.",
  ],
  [
    "api.comms.chat.listMessages",
    "comms.chat",
    "listMessages",
    "authzQuery",
    "member",
    true,
    false,
    "org.read plus conversation access (participant or staff tier).",
  ],
  [
    "api.comms.chat.listThreads",
    "comms.chat",
    "listThreads",
    "authzQuery",
    "member",
    true,
    false,
    "org.read plus conversation access (participant or staff tier).",
  ],
  [
    "api.comms.chat.markThreadRead",
    "comms.chat",
    "markThreadRead",
    "authzMutation",
    "member",
    true,
    false,
    "Conversation access (participant or staff tier); own read cursor only.",
  ],
  [
    "api.comms.chat.removeConversationMember",
    "comms.chat",
    "removeConversationMember",
    "authzMutation",
    "member",
    true,
    false,
    "Conversation access then creator or staff-tier management via actorIsStaffTier (owner/admin/staff or platform.admin org member); last member cannot be removed.",
  ],
  [
    "api.comms.chat.sendMessage",
    "comms.chat",
    "sendMessage",
    "authzMutation",
    "member",
    true,
    true,
    "Conversation participant or staff tier; text moderation fail-closed/queued; idempotent clientRequestId.",
  ],
  [
    "api.comms.chat.updateConversationTitle",
    "comms.chat",
    "updateConversationTitle",
    "authzMutation",
    "member",
    true,
    false,
    "Conversation access then creator or staff-tier management via actorIsStaffTier (owner/admin/staff or platform.admin org member); title bounded.",
  ],
  [
    "api.comms.presence.heartbeat",
    "comms.presence",
    "heartbeat",
    "authzMutation",
    "member",
    true,
    true,
    "Conversation access (participant or staff tier); bounded TTL, own presence row only.",
  ],
  [
    "api.comms.presence.listPresence",
    "comms.presence",
    "listPresence",
    "authzQuery",
    "member",
    true,
    false,
    "Conversation participant or staff tier; lists online conversation members only.",
  ],
  [
    "api.content.moderation.validateTextContent",
    "content.moderation",
    "validateTextContent",
    "authzAction",
    "member",
    true,
    true,
    "authzAction; org.read plus org membership, rate-limited; fail-closed when provider key missing unless explicit text bypass.",
  ],
  [
    "api.content.moderationQueue.retryTargetModeration",
    "content.moderationQueue",
    "retryTargetModeration",
    "authzMutation",
    "staff",
    true,
    true,
    "session.manage, or platform.admin privilege bypass; pending/failed target only; audited retry.",
  ],
  [
    "api.events.eventTypes.archiveEventType",
    "events.eventTypes",
    "archiveEventType",
    "authzMutation",
    "staff",
    true,
    false,
    "session.manage: staff tier or platform.admin org member.",
  ],
  [
    "api.events.eventTypes.createEventType",
    "events.eventTypes",
    "createEventType",
    "authzMutation",
    "staff",
    true,
    false,
    "session.manage: staff tier or platform.admin org member; text queued for moderation.",
  ],
  [
    "api.events.eventTypes.getEventType",
    "events.eventTypes",
    "getEventType",
    "authzQuery",
    "member",
    true,
    false,
    "org.read: any active member; non-staff throws Forbidden for private event types and unavailable for moderation-hidden/non-public moderation status; moderation staff tier via actorIsStaffTier (owner/admin/staff or platform.admin org member) sees the unstripped record (storage ids still stripped).",
  ],
  [
    "api.events.eventTypes.getEventTypeBySlug",
    "events.eventTypes",
    "getEventTypeBySlug",
    "authzQuery",
    "staff",
    true,
    true,
    "Staff tier only via requireStaffTier policy (owner/admin/staff or platform.admin org member); non-staff throw Forbidden: insufficient-role; resolves full event type by slug including price book, resource/material ids and file DTOs (raw storage ids stripped).",
  ],
  [
    "api.events.eventTypes.listEventTypes",
    "events.eventTypes",
    "listEventTypes",
    "authzQuery",
    "member",
    true,
    true,
    "org.read: any active member; moderation-hidden rows filtered unless staff tier.",
  ],
  [
    "api.events.eventTypes.setEventTypeMaterials",
    "events.eventTypes",
    "setEventTypeMaterials",
    "authzMutation",
    "staff",
    true,
    false,
    "catalog.manage: staff tier or platform.admin org member.",
  ],
  [
    "api.events.eventTypes.setEventTypeResources",
    "events.eventTypes",
    "setEventTypeResources",
    "authzMutation",
    "staff",
    true,
    false,
    "catalog.manage: staff tier or platform.admin org member.",
  ],
  [
    "api.events.eventTypes.updateEventType",
    "events.eventTypes",
    "updateEventType",
    "authzMutation",
    "staff",
    true,
    false,
    "session.manage: staff tier or platform.admin org member; text requeued for moderation.",
  ],
  [
    "api.events.feedback.getMyFeedback",
    "events.feedback",
    "getMyFeedback",
    "authzQuery",
    "member",
    true,
    true,
    "org.read: any active member; returns only caller's own feedback.",
  ],
  [
    "api.events.feedback.listFeedback",
    "events.feedback",
    "listFeedback",
    "authzQuery",
    "staff",
    true,
    false,
    "session.manage: staff tier or platform.admin org member.",
  ],
  [
    "api.events.feedback.submitFeedback",
    "events.feedback",
    "submitFeedback",
    "authzMutation",
    "member",
    true,
    false,
    "org.read: checked-in/attended participant of an ended occurrence; one feedback per participant.",
  ],
  [
    "api.events.occurrences.cancelOccurrence",
    "events.occurrences",
    "cancelOccurrence",
    "authzMutation",
    "staff",
    true,
    false,
    "session.manage: staff tier or platform.admin org member; cascades bookings/registrations.",
  ],
  [
    "api.events.occurrences.completeOccurrence",
    "events.occurrences",
    "completeOccurrence",
    "authzMutation",
    "staff",
    true,
    false,
    "session.manage: staff tier or platform.admin org member.",
  ],
  [
    "api.events.occurrences.createEventSeries",
    "events.occurrences",
    "createEventSeries",
    "authzMutation",
    "staff",
    true,
    false,
    "session.manage: staff tier or platform.admin org member.",
  ],
  [
    "api.events.occurrences.createOccurrence",
    "events.occurrences",
    "createOccurrence",
    "authzMutation",
    "staff",
    true,
    false,
    "session.manage: staff tier or platform.admin org member.",
  ],
  [
    "api.events.occurrences.listOccurrencesBySeries",
    "events.occurrences",
    "listOccurrencesBySeries",
    "authzQuery",
    "member",
    true,
    false,
    "org.read: any active member; private/moderation-hidden occurrences filtered unless staff tier.",
  ],
  [
    "api.events.occurrences.listUpcomingOccurrences",
    "events.occurrences",
    "listUpcomingOccurrences",
    "authzQuery",
    "member",
    true,
    true,
    "org.read: any active member; private/moderation-hidden occurrences filtered unless staff tier.",
  ],
  [
    "api.events.occurrences.materializeOccurrences",
    "events.occurrences",
    "materializeOccurrences",
    "authzMutation",
    "staff",
    true,
    false,
    "session.manage: staff tier or platform.admin org member.",
  ],
  [
    "api.events.occurrences.updateOccurrence",
    "events.occurrences",
    "updateOccurrence",
    "authzMutation",
    "staff",
    true,
    false,
    "session.manage: staff tier or platform.admin org member.",
  ],
  [
    "api.events.registrations.approveRegistration",
    "events.registrations",
    "approveRegistration",
    "authzMutation",
    "staff",
    true,
    false,
    "session.manage: staff tier or platform.admin org member.",
  ],
  [
    "api.events.registrations.cancelRegistration",
    "events.registrations",
    "cancelRegistration",
    "authzMutation",
    "member",
    true,
    false,
    "Own registration (booking.manage owner) or staff tier (relationship none); not booking-managed.",
  ],
  [
    "api.events.registrations.checkInByCode",
    "events.registrations",
    "checkInByCode",
    "authzMutation",
    "staff",
    true,
    false,
    "session.manage: staff tier or platform.admin org member; org-scoped code lookup.",
  ],
  [
    "api.events.registrations.checkInRegistration",
    "events.registrations",
    "checkInRegistration",
    "authzMutation",
    "staff",
    true,
    false,
    "session.manage: staff tier or platform.admin org member.",
  ],
  [
    "api.events.registrations.confirmRegistration",
    "events.registrations",
    "confirmRegistration",
    "authzMutation",
    "staff",
    true,
    false,
    "session.manage: staff tier or platform.admin org member.",
  ],
  [
    "api.events.registrations.exportOccurrenceCsv",
    "events.registrations",
    "exportOccurrenceCsv",
    "authzQuery",
    "staff",
    true,
    true,
    "session.manage: staff tier or platform.admin org member; formula-safe CSV.",
  ],
  [
    "api.events.registrations.getMyRegistrations",
    "events.registrations",
    "getMyRegistrations",
    "authzQuery",
    "member",
    true,
    false,
    "org.read: any active member; returns caller's own registrations only.",
  ],
  [
    "api.events.registrations.listRegistrationsForOccurrence",
    "events.registrations",
    "listRegistrationsForOccurrence",
    "authzQuery",
    "member",
    true,
    false,
    "org.read: any active member; members see only own registrations and never emails; staff-tier viewer via actorIsStaffTier (owner/admin/staff or platform.admin org member) sees all and emails.",
  ],
  [
    "api.events.registrations.markAttendedRegistration",
    "events.registrations",
    "markAttendedRegistration",
    "authzMutation",
    "staff",
    true,
    false,
    "session.manage: staff tier or platform.admin org member.",
  ],
  [
    "api.events.registrations.markNoShowRegistration",
    "events.registrations",
    "markNoShowRegistration",
    "authzMutation",
    "staff",
    true,
    false,
    "session.manage: staff tier or platform.admin org member.",
  ],
  [
    "api.events.registrations.registerForOccurrence",
    "events.registrations",
    "registerForOccurrence",
    "authzMutation",
    "member",
    true,
    true,
    "booking.create: active member registers self; private event types require staff tier (owner/admin/staff or platform.admin org member); seat-holding capacity checked transactionally.",
  ],
  [
    "api.events.registrations.rejectRegistration",
    "events.registrations",
    "rejectRegistration",
    "authzMutation",
    "staff",
    true,
    false,
    "session.manage: staff tier or platform.admin org member.",
  ],
  [
    "api.events.registrations.transferRegistration",
    "events.registrations",
    "transferRegistration",
    "authzMutation",
    "member",
    true,
    false,
    "Own registration (booking.manage owner) or staff tier; private event types require staff tier (owner/admin/staff or platform.admin org member); target eligibility checked.",
  ],
  [
    "api.events.workshopEvents.listWorkshopEvents",
    "events.workshopEvents",
    "listWorkshopEvents",
    "authzQuery",
    "member",
    true,
    true,
    "org.read: any active member; staff tier sees all org occurrences/attendees, members see own rows and public types.",
  ],
  [
    "api.filesGateway.admin.listModeratableFiles",
    "filesGateway.admin",
    "listModeratableFiles",
    "authzQuery",
    "staff",
    true,
    true,
    "requireStaffTier (owner/admin/staff or platform.admin) plus org.read; untagged visibility pinned to uploader default org.",
  ],
  [
    "api.filesGateway.admin.retryFileModeration",
    "filesGateway.admin",
    "retryFileModeration",
    "authzMutation",
    "staff",
    true,
    false,
    "requireStaffTier (owner/admin/staff or platform.admin) plus org.read; flagged/clean finals rejected; schedules moderation retry.",
  ],
  [
    "api.filesGateway.files.generateUploadUrl",
    "filesGateway.files",
    "generateUploadUrl",
    "authzMutation",
    "authenticated",
    true,
    true,
    "authzMutation wrapper only: any active, unsuspended profile; org context optional; rate-limited.",
  ],
  [
    "api.filesGateway.files.getFileStatuses",
    "filesGateway.files",
    "getFileStatuses",
    "authzQuery",
    "authenticated",
    true,
    false,
    "Active profile; only records the caller uploaded or can access as org staff/platform.admin are returned.",
  ],
  [
    "api.filesGateway.files.getFileUrl",
    "filesGateway.files",
    "getFileUrl",
    "authzQuery",
    "authenticated",
    true,
    true,
    "Active profile; uploader, org staff tier, or platform.admin only; record must be moderation-eligible clean.",
  ],
  [
    "api.filesGateway.files.trackUpload",
    "filesGateway.files",
    "trackUpload",
    "authzMutation",
    "authenticated",
    true,
    true,
    "Active profile; deduplicates own pending upload; org context optional (adopts caller/args org); text/name bounds enforced.",
  ],
  [
    "api.identity.memberships.acceptInvitation",
    "identity.memberships",
    "acceptInvitation",
    "authzMutation",
    "authenticated",
    true,
    false,
    "Active profile with matching verified Better Auth invitation email; no existing org membership required.",
  ],
  [
    "api.identity.memberships.inviteMember",
    "identity.memberships",
    "inviteMember",
    "authzMutation",
    "admin",
    true,
    true,
    "member.invite: owner/admin or platform.admin org member; org creation/email uniqueness guards.",
  ],
  [
    "api.identity.memberships.listAssignableStaff",
    "identity.memberships",
    "listAssignableStaff",
    "authzQuery",
    "staff",
    true,
    true,
    "org.read plus requireStaffTier (owner/admin/staff or platform.admin org member); returns active staff-tier members.",
  ],
  [
    "api.identity.memberships.listMembers",
    "identity.memberships",
    "listMembers",
    "authzQuery",
    "member",
    true,
    true,
    "org.read: any active member; emails shown only to staff tier or platform.admin.",
  ],
  [
    "api.identity.memberships.removeMember",
    "identity.memberships",
    "removeMember",
    "authzMutation",
    "admin",
    true,
    false,
    "member.remove: owner/admin or platform.admin; owner-target removal/last-owner guard requires owner or platform.admin.",
  ],
  [
    "api.identity.memberships.revokeInvitation",
    "identity.memberships",
    "revokeInvitation",
    "authzMutation",
    "admin",
    true,
    false,
    "member.invite: owner/admin or platform.admin org member.",
  ],
  [
    "api.identity.memberships.suspendMember",
    "identity.memberships",
    "suspendMember",
    "authzMutation",
    "admin",
    true,
    true,
    "member.suspend: owner/admin or platform.admin; self-suspend and last-owner/target-owner guards.",
  ],
  [
    "api.identity.memberships.unsuspendMember",
    "identity.memberships",
    "unsuspendMember",
    "authzMutation",
    "admin",
    true,
    false,
    "member.unsuspend: owner/admin or platform.admin; owner target requires owner or platform.admin.",
  ],
  [
    "api.identity.memberships.updateMemberRole",
    "identity.memberships",
    "updateMemberRole",
    "authzMutation",
    "admin",
    true,
    false,
    "member.role: owner/admin or platform.admin; granting/demoting owner and last-owner guard require owner or platform.admin.",
  ],
  [
    "api.identity.organizations.archiveOrganization",
    "identity.organizations",
    "archiveOrganization",
    "authzMutation",
    "owner",
    true,
    true,
    "org.archive: owner only (platform.admin org member allowed); archives org, expires pending invitations, audited.",
  ],
  [
    "api.identity.organizations.createOrganization",
    "identity.organizations",
    "createOrganization",
    "authzMutation",
    "org-create",
    true,
    true,
    "Profile privilege org.create (platform.admin implies it); no existing org membership required; creator becomes owner.",
  ],
  [
    "api.identity.organizations.getOrganization",
    "identity.organizations",
    "getOrganization",
    "authzQuery",
    "member",
    true,
    true,
    "requireOrganization: any active org member; org-scoped wrapper enforces membership/status.",
  ],
  [
    "api.identity.organizations.listMyOrganizations",
    "identity.organizations",
    "listMyOrganizations",
    "authzQuery",
    "authenticated",
    true,
    false,
    "Active profile only; lists the caller's memberships, no organization context required.",
  ],
  [
    "api.identity.organizations.updateOrganization",
    "identity.organizations",
    "updateOrganization",
    "authzMutation",
    "admin",
    true,
    true,
    "org.update: owner/admin or platform.admin org member; validated fields and audit.",
  ],
  [
    "api.identity.profiles.getMyProfile",
    "identity.profiles",
    "getMyProfile",
    "authzQuery",
    "authenticated",
    true,
    true,
    "Active profile only; returns own profile/memberships/default org, org membership optional.",
  ],
  [
    "api.identity.profiles.getMyRole",
    "identity.profiles",
    "getMyRole",
    "authzQuery",
    "authenticated",
    true,
    false,
    "Active profile only; derived legacy display role for any profile, org optional.",
  ],
  [
    "api.identity.profiles.requestBanUser",
    "identity.profiles",
    "requestBanUser",
    "authzMutation",
    "platform-admin",
    true,
    true,
    "platform.admin privilege required; self/last-platform-admin guards; mirrors ban to Better Auth and revokes sessions.",
  ],
  [
    "api.identity.profiles.requestUnbanUser",
    "identity.profiles",
    "requestUnbanUser",
    "authzMutation",
    "platform-admin",
    true,
    true,
    "platform.admin privilege required; deleted tombstone cannot be unbanned; mirrors unban to Better Auth.",
  ],
  [
    "api.identity.profiles.updateMyProfile",
    "identity.profiles",
    "updateMyProfile",
    "authzMutation",
    "authenticated",
    true,
    false,
    "Active profile only; edits own name/avatar via gateway claims; audit; org optional.",
  ],
  [
    "api.notify.announcements.sendAnnouncement",
    "notify.announcements",
    "sendAnnouncement",
    "authzMutation",
    "staff",
    true,
    true,
    "session.manage: staff tier or platform.admin org member; occurrence org-checked, bounded fanout.",
  ],
  [
    "api.notify.preferences.getMyNotificationPreferences",
    "notify.preferences",
    "getMyNotificationPreferences",
    "authzQuery",
    "member",
    true,
    true,
    "org.read: any active member; own per-org preferences only.",
  ],
  [
    "api.notify.preferences.setMyNotificationPreferences",
    "notify.preferences",
    "setMyNotificationPreferences",
    "authzMutation",
    "member",
    true,
    true,
    "org.read: any active member; updates own per-org preferences with audit.",
  ],
  [
    "api.notify.queue.listMyNotifications",
    "notify.queue",
    "listMyNotifications",
    "authzQuery",
    "member",
    true,
    true,
    "org.read: any active member; own notifications only, bounded limit.",
  ],
  [
    "api.notify.queue.listNotificationDeliveries",
    "notify.queue",
    "listNotificationDeliveries",
    "authzQuery",
    "staff",
    true,
    false,
    "Org-scoped requireStaffTier check (owner/admin/staff or platform.admin org member); bounded notification delivery read.",
  ],
  [
    "api.notify.queue.listNotifications",
    "notify.queue",
    "listNotifications",
    "authzQuery",
    "staff",
    true,
    true,
    "Org-scoped requireStaffTier check (owner/admin/staff or platform.admin org member); bounded notification read.",
  ],
  [
    "api.notify.reminders.listReminders",
    "notify.reminders",
    "listReminders",
    "authzQuery",
    "staff",
    true,
    true,
    "Org-scoped requireStaffTier check (owner/admin/staff or platform.admin org member); bounded reminder read.",
  ],
  [
    "api.notify.settings.getNotificationSettings",
    "notify.settings",
    "getNotificationSettings",
    "authzQuery",
    "staff",
    true,
    true,
    "org.read plus requireStaffTier (owner/admin/staff or platform.admin org member); org-scoped settings/defaults.",
  ],
  [
    "api.notify.settings.upsertNotificationSettings",
    "notify.settings",
    "upsertNotificationSettings",
    "authzMutation",
    "admin",
    true,
    true,
    "org.update: owner/admin or platform.admin org member; validates quiet hours and reminder offsets.",
  ],
  [
    "api.notify.templates.archiveNotificationTemplate",
    "notify.templates",
    "archiveNotificationTemplate",
    "authzMutation",
    "admin",
    true,
    false,
    "org.update: owner/admin or platform.admin org member; org-scoped template only.",
  ],
  [
    "api.notify.templates.listNotificationTemplates",
    "notify.templates",
    "listNotificationTemplates",
    "authzQuery",
    "staff",
    true,
    true,
    "org.read plus requireStaffTier (owner/admin/staff or platform.admin org member); org-scoped templates/defaults.",
  ],
  [
    "api.notify.templates.upsertNotificationTemplate",
    "notify.templates",
    "upsertNotificationTemplate",
    "authzMutation",
    "admin",
    true,
    true,
    "org.update: owner/admin or platform.admin org member; default key/placeholder validation.",
  ],
  [
    "api.publishing.discovery.getPublicEventIcal",
    "publishing.discovery",
    "getPublicEventIcal",
    "publicQuery",
    "public",
    true,
    true,
    "publicQuery; active org; explicit slug allows active public/unlisted moderation-visible types while all-types feed scans public types only; RFC5545 feed without private fields.",
  ],
  [
    "api.publishing.discovery.getPublicEventType",
    "publishing.discovery",
    "getPublicEventType",
    "publicQuery",
    "public",
    true,
    true,
    "publicQuery; active org + active public/unlisted moderation-visible event type; upcoming occurrences, public DTO only.",
  ],
  [
    "api.publishing.discovery.getPublicOrganization",
    "publishing.discovery",
    "getPublicOrganization",
    "publicQuery",
    "public",
    true,
    true,
    "publicQuery; active org only; public org fields + public event type count.",
  ],
  [
    "api.publishing.discovery.listPublicEventTypes",
    "publishing.discovery",
    "listPublicEventTypes",
    "publicQuery",
    "public",
    true,
    true,
    "publicQuery; active org; public active moderation-visible event types, filtered/limit-bounded.",
  ],
  [
    "api.publishing.discovery.listPublicOccurrences",
    "publishing.discovery",
    "listPublicOccurrences",
    "publicQuery",
    "public",
    true,
    true,
    "publicQuery; active org; public listing or explicit public/unlisted type filter; public occurrence fields only.",
  ],
  [
    "api.reporting.exports.exportBookingsCsv",
    "reporting.exports",
    "exportBookingsCsv",
    "authzQuery",
    "staff",
    true,
    true,
    "session.manage + requireStaffTier (platform.admin allowed); org-scoped formula-safe CSV.",
  ],
  [
    "api.reporting.exports.exportPaymentsCsv",
    "reporting.exports",
    "exportPaymentsCsv",
    "authzQuery",
    "staff",
    true,
    false,
    "session.manage + requireStaffTier (platform.admin allowed); org-scoped formula-safe CSV.",
  ],
  [
    "api.reporting.exports.getOrgAnalyticsSummary",
    "reporting.exports",
    "getOrgAnalyticsSummary",
    "authzQuery",
    "staff",
    true,
    true,
    "org.read + requireStaffTier (platform.admin allowed); bounded/capped aggregate counts.",
  ],
  [
    "api.webhooks.endpoints.createWebhookEndpoint",
    "webhooks.endpoints",
    "createWebhookEndpoint",
    "authzMutation",
    "admin",
    true,
    true,
    "webhooks.manage: owner/admin or platform.admin org member; secret returned once, URL SSRF-validated.",
  ],
  [
    "api.webhooks.endpoints.deleteWebhookEndpoint",
    "webhooks.endpoints",
    "deleteWebhookEndpoint",
    "authzMutation",
    "admin",
    true,
    false,
    "webhooks.manage: owner/admin or platform.admin org member; org-scoped cleanup.",
  ],
  [
    "api.webhooks.endpoints.listWebhookDeliveries",
    "webhooks.endpoints",
    "listWebhookDeliveries",
    "authzQuery",
    "admin",
    true,
    false,
    "webhooks.manage: owner/admin or platform.admin org member; bounded org-scoped read.",
  ],
  [
    "api.webhooks.endpoints.listWebhookEndpoints",
    "webhooks.endpoints",
    "listWebhookEndpoints",
    "authzQuery",
    "admin",
    true,
    true,
    "webhooks.manage: owner/admin or platform.admin org member; secrets never listed.",
  ],
  [
    "api.webhooks.endpoints.rotateWebhookSecret",
    "webhooks.endpoints",
    "rotateWebhookSecret",
    "authzMutation",
    "admin",
    true,
    false,
    "webhooks.manage: owner/admin or platform.admin org member; new secret returned once.",
  ],
  [
    "api.webhooks.endpoints.updateWebhookEndpoint",
    "webhooks.endpoints",
    "updateWebhookEndpoint",
    "authzMutation",
    "admin",
    true,
    false,
    "webhooks.manage: owner/admin or platform.admin org member; URL/event validation.",
  ],
];

export const AUTH_MATRIX_CONTRACT: Readonly<
  Record<string, AuthMatrixContractEntry>
> = Object.fromEntries(
  CONTRACT_ROWS.map(
    ([
      ref,
      module,
      exportName,
      wrapper,
      tier,
      platformAdminAllowed,
      runtimeCovered,
      note,
    ]) => [
      ref,
      {
        ref,
        module,
        file: `convex/${module.replaceAll(".", "/")}.ts`,
        exportName,
        wrapper,
        tier,
        platformAdminAllowed,
        runtimeCovered,
        note,
      },
    ],
  ),
);

/**
 * Exact reviewed publicQuery endpoint allowlist. Adding a public endpoint
 * requires deliberately editing both the contract row and this explicit list
 * (plus its runtime privacy assertions). Public status is never inferred from
 * the contract tier alone.
 */
export const PUBLIC_ENDPOINT_ALLOWLIST: ReadonlyArray<string> = Object.freeze([
  "api.bookings.availability.getBookedTimeSlots",
  "api.publishing.discovery.getPublicEventIcal",
  "api.publishing.discovery.getPublicEventType",
  "api.publishing.discovery.getPublicOrganization",
  "api.publishing.discovery.listPublicEventTypes",
  "api.publishing.discovery.listPublicOccurrences",
]);

function isClientWrapperKind(value: string): value is ClientWrapper {
  return (
    value === "authzQuery" ||
    value === "authzMutation" ||
    value === "authzAction" ||
    value === "publicQuery"
  );
}

function isAuthTierValue(value: string): value is AuthTier {
  return (AUTH_TIERS as ReadonlyArray<string>).includes(value);
}

/**
 * Validate the hand-curated table itself: unique rows, deterministic codepoint
 * ordering, ref/module/file consistency, tier/wrapper/platform-admin invariants
 * and an exact match with the explicit public allowlist.
 */
export function validateAuthMatrixContract(): void {
  const refs = CONTRACT_ROWS.map(([ref]) => ref);
  expect(new Set(refs).size, "contract row refs must be unique").toBe(
    refs.length,
  );
  expect(refs, "contract rows must be sorted by codepoint ref").toEqual(
    [...refs].sort(compareCodePoints),
  );
  expect(
    Object.keys(AUTH_MATRIX_CONTRACT).length,
    "contract map must contain every row exactly once",
  ).toBe(CONTRACT_ROWS.length);

  for (const [
    ref,
    module,
    exportName,
    wrapper,
    tier,
    platformAdminAllowed,
    runtimeCovered,
    note,
  ] of CONTRACT_ROWS) {
    expect(ref, `${ref} ref shape`).toBe(`api.${module}.${exportName}`);
    const entry = AUTH_MATRIX_CONTRACT[ref];
    expect(entry, `${ref} map entry`).toBeDefined();
    if (!entry) continue;
    expect(entry.file, `${ref} file`).toBe(
      `convex/${module.replaceAll(".", "/")}.ts`,
    );
    expect(isClientWrapperKind(wrapper), `${ref} wrapper`).toBe(true);
    expect(isAuthTierValue(tier), `${ref} tier`).toBe(true);
    expect(typeof platformAdminAllowed, `${ref} platformAdminAllowed`).toBe(
      "boolean",
    );
    expect(typeof runtimeCovered, `${ref} runtimeCovered`).toBe("boolean");
    expect(note.trim().length, `${ref} note`).toBeGreaterThan(0);
    expect(
      tier === "public",
      `${ref} public tier must match publicQuery wrapper`,
    ).toBe(wrapper === "publicQuery");
    if (wrapper === "publicQuery") {
      expect(tier, `${ref} publicQuery tier`).toBe("public");
      expect(runtimeCovered, `${ref} public runtimeCovered`).toBe(true);
    }
    if (tier !== "staff") {
      expect(
        platformAdminAllowed,
        `${ref} non-staff tier must allow platform.admin`,
      ).toBe(true);
    }
    if (tier === "staff" && !platformAdminAllowed) {
      expect(note, `${ref} role-only denial note`).toMatch(/role-only/i);
    }
  }

  const allowlistRefs = [...PUBLIC_ENDPOINT_ALLOWLIST];
  expect(
    new Set(allowlistRefs).size,
    "public allowlist refs must be unique",
  ).toBe(allowlistRefs.length);
  expect(
    allowlistRefs,
    "public allowlist must be sorted by codepoint ref",
  ).toEqual([...allowlistRefs].sort(compareCodePoints));
  const contractPublicRefs = Object.values(AUTH_MATRIX_CONTRACT)
    .filter((entry) => entry.tier === "public")
    .map((entry) => entry.ref)
    .sort(compareCodePoints);
  expect(
    contractPublicRefs,
    "contract public rows must match explicit public allowlist",
  ).toEqual(allowlistRefs);
}

let cachedCorpus: string | undefined;

function walkTsFiles(dir: string): string[] {
  const entries = readdirSyncSafe(dir);
  const sorted = [...entries].sort((a, b) => compareCodePoints(a.name, b.name));
  const files: string[] = [];
  for (const entry of sorted) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkTsFiles(fullPath));
    } else if (
      entry.isFile() &&
      (fullPath.endsWith(".ts") || fullPath.endsWith(".tsx"))
    ) {
      files.push(fullPath);
    }
  }
  return files;
}

function readdirSyncSafe(dir: string): Array<{
  name: string;
  isDirectory: () => boolean;
  isFile: () => boolean;
}> {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function staticReferenceCorpus(): string {
  if (cachedCorpus !== undefined) return cachedCorpus;
  const root = resolveRepoRoot();
  const generatedPath = path.resolve(root, GENERATED_TEST_RELATIVE_PATH);
  const files = [
    ...walkTsFiles(path.join(root, "test")).filter(
      (file) =>
        path.resolve(file) !== generatedPath && file.endsWith(".test.ts"),
    ),
    ...walkTsFiles(path.join(root, "shared")),
    ...walkTsFiles(path.join(root, "src")),
  ];
  // Strip comments and string literals so a reference embedded in prose or a
  // string cannot mask a missing real endpoint call.
  cachedCorpus = files
    .map((file) => stripCommentsAndStrings(readFileSync(file, "utf8")))
    .join("\n");
  return cachedCorpus;
}

let cachedRuntimeSource: string | undefined;

function runtimeMatrixSource(): string {
  if (cachedRuntimeSource !== undefined) return cachedRuntimeSource;
  cachedRuntimeSource = stripComments(
    readFileSync(
      path.resolve(resolveRepoRoot(), AUTH_MATRIX_TEST_RELATIVE_PATH),
      "utf8",
    ),
  );
  return cachedRuntimeSource;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isStaticallyReferenced(ref: string): boolean {
  const refRe = new RegExp(`(?<![\\w$])${escapeRegExp(ref)}(?![\\w$])`);
  return refRe.test(staticReferenceCorpus());
}

export function isRuntimeMatrixEntry(ref: string): boolean {
  const refRe = new RegExp(`\\bref:\\s*"${escapeRegExp(ref)}"`);
  return refRe.test(runtimeMatrixSource());
}

/**
 * Every explicit public endpoint must be runtimeCovered and have a real
 * runtime matrix entry in test/authMatrix.test.ts.
 */
export function assertPublicEndpointContract(): void {
  for (const ref of PUBLIC_ENDPOINT_ALLOWLIST) {
    const contract = AUTH_MATRIX_CONTRACT[ref];
    expect(contract, `allowlisted public endpoint ${ref}`).toBeDefined();
    if (!contract) continue;
    expect(contract.wrapper, `${ref} wrapper`).toBe("publicQuery");
    expect(contract.tier, `${ref} tier`).toBe("public");
    expect(contract.runtimeCovered, `${ref} runtimeCovered`).toBe(true);
    expect(
      isRuntimeMatrixEntry(ref),
      `${ref} must be present in the runtime matrix`,
    ).toBe(true);
  }
  const contractPublicRefs = Object.values(AUTH_MATRIX_CONTRACT)
    .filter((entry) => entry.tier === "public")
    .map((entry) => entry.ref)
    .sort(compareCodePoints);
  expect(contractPublicRefs).toEqual([...PUBLIC_ENDPOINT_ALLOWLIST]);
}

/**
 * Every curated module needs at least one runtime-covered endpoint case, and
 * the runtimeCovered flag must match the actual runtime matrix source.
 */
export function assertModuleRuntimeRepresentatives(): void {
  const byModule = new Map<string, AuthMatrixContractEntry[]>();
  for (const entry of Object.values(AUTH_MATRIX_CONTRACT)) {
    const group = byModule.get(entry.module) ?? [];
    group.push(entry);
    byModule.set(entry.module, group);
  }
  const entriesByModule = [...byModule.entries()].sort(([a], [b]) =>
    compareCodePoints(a, b),
  );
  for (const [moduleName, entries] of entriesByModule) {
    const covered = entries.filter((entry) => entry.runtimeCovered);
    expect(
      covered.length,
      `module ${moduleName} must have a runtime-matrix representative`,
    ).toBeGreaterThan(0);
    for (const entry of covered) {
      expect(
        isRuntimeMatrixEntry(entry.ref),
        `${entry.ref} runtimeCovered must have a runtime matrix entry`,
      ).toBe(true);
    }
  }
  for (const entry of Object.values(AUTH_MATRIX_CONTRACT)) {
    expect(
      entry.runtimeCovered,
      `${entry.ref} runtimeCovered must match runtime matrix membership`,
    ).toBe(isRuntimeMatrixEntry(entry.ref));
  }
}

export function assertEndpointContract(
  endpoint: GeneratedAuthMatrixEndpoint | undefined,
): void {
  expect(endpoint, "generated endpoint metadata exists").toBeDefined();
  if (!endpoint) return;
  const contract = AUTH_MATRIX_CONTRACT[endpoint.ref];
  expect(contract, `contract entry for ${endpoint.ref}`).toBeDefined();
  if (!contract) return;

  expect(contract.ref).toBe(endpoint.ref);
  expect(contract.module).toBe(endpoint.module);
  expect(contract.file).toBe(endpoint.file);
  expect(contract.exportName).toBe(endpoint.exportName);
  expect(contract.wrapper).toBe(endpoint.wrapper);
  expect(endpoint.public).toBe(endpoint.wrapper === "publicQuery");
  expect(AUTH_TIERS).toContain(contract.tier);
  expect(contract.note.trim().length).toBeGreaterThan(0);
  expect(typeof contract.platformAdminAllowed).toBe("boolean");
  expect(typeof contract.runtimeCovered).toBe("boolean");
  expect(
    contract.tier === "public",
    `${endpoint.ref} tier/wrapper mismatch`,
  ).toBe(endpoint.wrapper === "publicQuery");
  if (contract.tier !== "staff") {
    expect(
      contract.platformAdminAllowed,
      `${endpoint.ref} non-staff tier must allow platform.admin`,
    ).toBe(true);
  }
  if (contract.tier === "staff" && !contract.platformAdminAllowed) {
    expect(contract.note, `${endpoint.ref} role-only denial note`).toMatch(
      /role-only/i,
    );
  }

  if (endpoint.wrapper === "publicQuery") {
    expect(contract.tier).toBe("public");
    expect(
      contract.runtimeCovered,
      `${endpoint.ref} public endpoint must be runtimeCovered`,
    ).toBe(true);
    expect(
      isRuntimeMatrixEntry(endpoint.ref),
      `${endpoint.ref} public endpoint must have a runtime matrix entry`,
    ).toBe(true);
    expect(PUBLIC_ENDPOINT_ALLOWLIST).toContain(endpoint.ref);
  } else {
    expect(contract.tier).not.toBe("public");
    expect(PUBLIC_ENDPOINT_ALLOWLIST).not.toContain(endpoint.ref);
  }

  expect(
    isStaticallyReferenced(endpoint.ref),
    `${endpoint.ref} must be referenced by test/shared/src code`,
  ).toBe(true);
  expect(
    contract.runtimeCovered,
    `${endpoint.ref} runtimeCovered must match ${AUTH_MATRIX_TEST_RELATIVE_PATH} matrix`,
  ).toBe(isRuntimeMatrixEntry(endpoint.ref));
}

export function assertGeneratedInventoryFresh(
  generated: ReadonlyArray<GeneratedAuthMatrixEndpoint>,
): void {
  validateAuthMatrixContract();
  const root = resolveRepoRoot();
  const fresh = scanClientEndpoints(root);
  expect(generated).toEqual(fresh);

  const actualFile = readFileSync(
    path.resolve(root, GENERATED_TEST_RELATIVE_PATH),
    "utf8",
  );
  expect(actualFile).toBe(renderGeneratedAuthMatrix(fresh));

  const freshRefs = fresh.map((endpoint) => endpoint.ref);
  expect(freshRefs, "scanned inventory must be sorted").toEqual(
    [...freshRefs].sort(compareCodePoints),
  );
  const contractRefs =
    Object.keys(AUTH_MATRIX_CONTRACT).sort(compareCodePoints);
  expect(contractRefs).toEqual([...freshRefs].sort(compareCodePoints));

  for (const endpoint of fresh) {
    const contract = AUTH_MATRIX_CONTRACT[endpoint.ref];
    expect(contract, `contract entry for ${endpoint.ref}`).toBeDefined();
    if (!contract) continue;
    expect(contract.module).toBe(endpoint.module);
    expect(contract.file).toBe(endpoint.file);
    expect(contract.exportName).toBe(endpoint.exportName);
    expect(contract.wrapper).toBe(endpoint.wrapper);
    expect(contract.tier === "public").toBe(endpoint.wrapper === "publicQuery");
    if (endpoint.wrapper === "publicQuery") {
      expect(contract.runtimeCovered).toBe(true);
      expect(isRuntimeMatrixEntry(endpoint.ref)).toBe(true);
    }
  }

  const freshPublic = fresh
    .filter((endpoint) => endpoint.wrapper === "publicQuery")
    .map((endpoint) => endpoint.ref)
    .sort(compareCodePoints);
  expect(freshPublic).toEqual([...PUBLIC_ENDPOINT_ALLOWLIST]);
  assertPublicEndpointContract();
  assertModuleRuntimeRepresentatives();
}
