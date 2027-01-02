// Curated runtime auth-matrix contract.
//
// Holds the per-endpoint invariants TypeScript and ESLint cannot enforce for
// endpoints exercised by test/authMatrix.test.ts: the expected authorization
// tier and whether an org-member platform.admin passes the role gate. Every
// client-callable endpoint's wrapper parity with convex/_generated/api.d.ts is
// verified by `bun run verify:endpoints` (scripts/verify-endpoints.mjs).

export function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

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

export interface AuthMatrixContractEntry {
  readonly ref: string;
  readonly tier: AuthTier;
  /**
   * True when an active org member with platform.admin passes the endpoint's
   * role gate (subject to resource scoping and payload validation). False
   * where the handler check is role-only and ignores platform.admin.
   */
  readonly platformAdminAllowed: boolean;
}

type ContractRow = readonly [
  ref: string,
  tier: AuthTier,
  platformAdminAllowed: boolean,
];

// Explicit one-row-per-runtime-covered-endpoint contract. Sorted by ref.
const CONTRACT_ROWS: ReadonlyArray<ContractRow> = [
  ["api.admin.dummyData.clearDummyData", "owner", true],
  ["api.admin.queries.getStaffInbox", "staff", true],
  ["api.auth.getCurrentUser", "authenticated", true],
  ["api.bookings.mutations.createBooking", "member", true],
  ["api.bookings.mutations.updateBookingDetails", "member", true],
  ["api.bookings.mutations.updateBookingLine", "staff", true],
  ["api.bookings.queries.getBookedTimeSlots", "public", true],
  ["api.bookings.queries.getBooking", "member", true],
  ["api.bookings.queries.getBookingDetails", "member", true],
  ["api.bookings.queries.listBookingAuditEvents", "staff", true],
  ["api.bookings.queries.listPayments", "member", true],
  ["api.calendar.queries.getCalendarFrame", "member", true],
  ["api.catalog.mutations.adjustStock", "staff", true],
  ["api.catalog.mutations.createResource", "staff", true],
  ["api.catalog.queries.listMaterials", "member", true],
  ["api.catalog.queries.listPriceBooks", "member", true],
  ["api.catalog.queries.listResources", "member", true],
  ["api.comms.mutations.createConversation", "member", true],
  ["api.comms.mutations.disconnect", "authenticated", true],
  ["api.comms.mutations.heartbeat", "member", true],
  ["api.comms.mutations.sendMessage", "member", true],
  ["api.comms.queries.listConversations", "member", true],
  ["api.content.mutations.retryTargetModeration", "staff", true],
  ["api.events.mutations.registerForOccurrence", "member", true],
  ["api.events.queries.exportOccurrenceCsv", "staff", true],
  ["api.events.queries.getEventTypeBySlug", "staff", true],
  ["api.events.queries.getMyFeedback", "member", true],
  ["api.events.queries.listEventTypes", "member", true],
  ["api.events.queries.listUpcomingOccurrences", "member", true],
  ["api.events.queries.listWorkshopEvents", "member", true],
  ["api.filesGateway.actions.trackUpload", "authenticated", true],
  ["api.filesGateway.mutations.generateUploadUrl", "authenticated", true],
  ["api.filesGateway.queries.getFileUrl", "authenticated", true],
  ["api.filesGateway.queries.listModeratableFiles", "staff", true],
  ["api.identity.mutations.archiveOrganization", "owner", true],
  ["api.identity.mutations.createOrganization", "org-create", true],
  ["api.identity.mutations.inviteMember", "admin", true],
  ["api.identity.mutations.requestBanUser", "platform-admin", true],
  ["api.identity.mutations.requestUnbanUser", "platform-admin", true],
  ["api.identity.mutations.suspendMember", "admin", true],
  ["api.identity.mutations.updateOrganization", "admin", true],
  ["api.identity.queries.getMyProfile", "authenticated", true],
  ["api.identity.queries.getOrganization", "member", true],
  ["api.identity.queries.listAssignableStaff", "staff", true],
  ["api.identity.queries.listMembers", "member", true],
  ["api.notify.mutations.sendAnnouncement", "staff", true],
  ["api.notify.mutations.setMyNotificationPreferences", "member", true],
  ["api.notify.mutations.upsertNotificationSettings", "admin", true],
  ["api.notify.mutations.upsertNotificationTemplate", "admin", true],
  ["api.notify.queries.getMyNotificationPreferences", "member", true],
  ["api.notify.queries.getNotificationSettings", "staff", true],
  ["api.notify.queries.listNotificationTemplates", "staff", true],
  ["api.publishing.queries.getPublicEventIcal", "public", true],
  ["api.publishing.queries.getPublicEventType", "public", true],
  ["api.publishing.queries.getPublicOrganization", "public", true],
  ["api.publishing.queries.listPublicEventTypes", "public", true],
  ["api.publishing.queries.listPublicOccurrences", "public", true],
  ["api.reporting.queries.exportBookingsCsv", "staff", true],
  ["api.reporting.queries.getOrgAnalyticsSummary", "staff", true],
  ["api.webhooks.mutations.createWebhookEndpoint", "admin", true],
  ["api.webhooks.queries.listWebhookEndpoints", "admin", true],
];

export const AUTH_MATRIX_CONTRACT: Readonly<
  Record<string, AuthMatrixContractEntry>
> = Object.fromEntries(
  CONTRACT_ROWS.map(([ref, tier, platformAdminAllowed]) => [
    ref,
    { ref, tier, platformAdminAllowed },
  ]),
);

/**
 * Exact reviewed publicQuery endpoint allowlist. Adding a public endpoint
 * requires deliberately editing both the contract row and this explicit list
 * (plus its runtime privacy assertions). Public status is never inferred from
 * the contract tier alone.
 */
export const PUBLIC_ENDPOINT_ALLOWLIST: ReadonlyArray<string> = Object.freeze([
  "api.bookings.queries.getBookedTimeSlots",
  "api.publishing.queries.getPublicEventIcal",
  "api.publishing.queries.getPublicEventType",
  "api.publishing.queries.getPublicOrganization",
  "api.publishing.queries.listPublicEventTypes",
  "api.publishing.queries.listPublicOccurrences",
]);
