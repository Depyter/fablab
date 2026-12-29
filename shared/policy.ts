// Pure authorization policy engine for organizations.
// evaluatePolicy is a total function over a finite abstraction
// (actor status x org role x relationship x action x platform admin),
// so its behaviour is exhaustively testable — see shared/policy.test.ts
// (all combinations). Handlers supply the relationship (owner/assignee/
// member/none) computed from the actual resource; this module owns the
// role rules. Unknown inputs throw (fail closed) rather than guessing.

export const ORG_ROLES = ["owner", "admin", "staff", "member"] as const;
export type OrgRole = (typeof ORG_ROLES)[number];

/** Legacy global roles (userProfile.role) mapped into org roles. */
export type LegacyRole = "admin" | "maker" | "client";

export function legacyToOrgRole(legacy: LegacyRole): OrgRole {
  switch (legacy) {
    case "admin":
      return "admin";
    case "maker":
      return "staff";
    case "client":
      return "member";
  }
}

/**
 * Platform privileges (deployment-wide capabilities on the profile).
 * `platform.admin` implies every other privilege. Granting/revoking is a
 * platform-admin action; `org.create` gates organization creation so
 * tenancy is privilege-based rather than open to every account by default.
 */
export const PLATFORM_PRIVILEGES = ["platform.admin", "org.create"] as const;
export type PlatformPrivilege = (typeof PLATFORM_PRIVILEGES)[number];

export function hasPlatformPrivilege(
  privileges: ReadonlyArray<string> | undefined,
  privilege: PlatformPrivilege,
): boolean {
  if (!privileges) return false;
  return (
    privileges.includes("platform.admin") || privileges.includes(privilege)
  );
}

/**
 * Roles with staff-tier operational privileges inside an organization.
 * Convenience predicate for role classification; authorization decisions
 * must still go through evaluatePolicy so platform-admin/membership rules
 * stay in one place.
 */
export function isStaffRole(role: OrgRole): boolean {
  return role === "owner" || role === "admin" || role === "staff";
}

/** Backwards-compatible name for isStaffRole. */
export function isStaffTierRole(role: OrgRole): boolean {
  return isStaffRole(role);
}

/** Roles with organization-admin privileges (owner or admin). */
export function isAdminRole(role: OrgRole): boolean {
  return role === "owner" || role === "admin";
}

/** True only for the organization owner role. */
export function isOwnerRole(role: OrgRole): boolean {
  return role === "owner";
}

export type ActorStatus = "anonymous" | "active" | "suspended";
export type Relationship = "owner" | "assignee" | "member" | "none";

const ACTOR_STATUSES: ReadonlyArray<ActorStatus> = [
  "anonymous",
  "active",
  "suspended",
];
const RELATIONSHIPS: ReadonlyArray<Relationship> = [
  "owner",
  "assignee",
  "member",
  "none",
];

export interface PolicyInput {
  actorStatus: ActorStatus;
  orgRole: OrgRole | null;
  relationship?: Relationship;
  platformAdmin?: boolean;
}

export type PolicyAction =
  | "org.read"
  | "org.update"
  | "org.archive"
  | "member.invite"
  | "member.role"
  | "member.remove"
  | "member.suspend"
  | "member.unsuspend"
  | "catalog.manage"
  | "session.manage"
  | "booking.create"
  | "booking.read"
  | "booking.manage"
  | "payment.record"
  | "webhooks.manage"
  | "chat.participate"
  | "profile.readSelf";

export const POLICY_ACTIONS: ReadonlyArray<PolicyAction> = [
  "org.read",
  "org.update",
  "org.archive",
  "member.invite",
  "member.role",
  "member.remove",
  "member.suspend",
  "member.unsuspend",
  "catalog.manage",
  "session.manage",
  "booking.create",
  "booking.read",
  "booking.manage",
  "payment.record",
  "webhooks.manage",
  "chat.participate",
  "profile.readSelf",
];

export type DenyReason =
  | "anonymous"
  | "suspended"
  | "not-a-member"
  | "insufficient-role"
  | "not-owner-or-assignee"
  | "not-a-room-member";

export interface PolicyDecision {
  allowed: boolean;
  reason: "ok" | DenyReason;
}

const allow: PolicyDecision = { allowed: true, reason: "ok" };
const deny = (reason: DenyReason): PolicyDecision => ({
  allowed: false,
  reason,
});

function isOneOf<T extends string>(
  value: unknown,
  allowedValues: ReadonlyArray<T>,
): value is T {
  return (
    typeof value === "string" &&
    (allowedValues as ReadonlyArray<string>).includes(value)
  );
}

function invalidField(name: string, value: unknown): never {
  throw new Error(`Unknown ${name} in policy input: ${String(value)}`);
}

export function evaluatePolicy(
  input: PolicyInput,
  action: PolicyAction,
): PolicyDecision {
  const rawInput: unknown = input;
  if (typeof rawInput !== "object" || rawInput === null) {
    throw new Error("Policy input must be an object");
  }
  if (!isOneOf(input.actorStatus, ACTOR_STATUSES)) {
    invalidField("actorStatus", input.actorStatus);
  }
  if (input.orgRole !== null && !isOneOf(input.orgRole, ORG_ROLES)) {
    invalidField("orgRole", input.orgRole);
  }
  if (
    input.relationship !== undefined &&
    !isOneOf(input.relationship, RELATIONSHIPS)
  ) {
    invalidField("relationship", input.relationship);
  }
  if (
    input.platformAdmin !== undefined &&
    typeof input.platformAdmin !== "boolean"
  ) {
    invalidField("platformAdmin", input.platformAdmin);
  }
  if (!isOneOf(action, POLICY_ACTIONS)) {
    invalidField("action", action);
  }

  if (input.actorStatus === "anonymous") return deny("anonymous");
  if (input.actorStatus === "suspended") return deny("suspended");
  if (action === "profile.readSelf") return allow;
  if (input.orgRole === null) return deny("not-a-member");

  // Platform admins keep all privileges inside organizations they belong to,
  // but the org-membership check above still applies (no cross-org bypass).
  if (input.platformAdmin === true) return allow;

  const role = input.orgRole;
  const relationship = input.relationship ?? "none";
  const isStaffTier = isStaffRole(role);

  switch (action) {
    case "org.read":
      return allow;
    case "org.update":
      return isAdminRole(role) ? allow : deny("insufficient-role");
    case "org.archive":
      return isOwnerRole(role) ? allow : deny("insufficient-role");
    case "member.invite":
    case "member.role":
    case "member.remove":
    case "member.suspend":
    case "member.unsuspend":
    case "webhooks.manage":
      return isAdminRole(role) ? allow : deny("insufficient-role");
    case "catalog.manage":
    case "session.manage":
    case "payment.record":
      return isStaffTier ? allow : deny("insufficient-role");
    case "booking.create":
      return allow;
    case "booking.read":
      if (isStaffTier) return allow;
      return relationship === "owner" || relationship === "assignee"
        ? allow
        : deny("not-owner-or-assignee");
    case "booking.manage":
      if (isStaffTier) return allow;
      return relationship === "owner" ? allow : deny("not-owner-or-assignee");
    case "chat.participate":
      if (isStaffTier) return allow;
      return relationship === "member" ? allow : deny("not-a-room-member");
    default:
      return invalidField("action", action);
  }
}

/** Convenience boolean form. */
export function isAllowed(input: PolicyInput, action: PolicyAction): boolean {
  return evaluatePolicy(input, action).allowed;
}
