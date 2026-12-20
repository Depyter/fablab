// Pure authorization policy engine for organizations.
// evaluatePolicy is a total function over a finite abstraction
// (actor status x org role x relationship x action), so its behaviour is
// exhaustively testable — see shared/policy.test.ts (900 combinations).
// Handlers supply the relationship (owner/assignee/member/none) computed
// from the actual resource; this module owns the role rules.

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

export type ActorStatus = "anonymous" | "active" | "suspended";
export type Relationship = "owner" | "assignee" | "member" | "none";

export interface PolicyInput {
  actorStatus: ActorStatus;
  orgRole: OrgRole | null;
  relationship?: Relationship;
}

export type PolicyAction =
  | "org.read"
  | "org.update"
  | "org.archive"
  | "member.invite"
  | "member.role"
  | "member.remove"
  | "catalog.manage"
  | "session.manage"
  | "booking.create"
  | "booking.read"
  | "booking.manage"
  | "payment.record"
  | "chat.participate"
  | "profile.readSelf"
  | "profile.ban";

export const POLICY_ACTIONS: ReadonlyArray<PolicyAction> = [
  "org.read",
  "org.update",
  "org.archive",
  "member.invite",
  "member.role",
  "member.remove",
  "catalog.manage",
  "session.manage",
  "booking.create",
  "booking.read",
  "booking.manage",
  "payment.record",
  "chat.participate",
  "profile.readSelf",
  "profile.ban",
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

export function evaluatePolicy(
  input: PolicyInput,
  action: PolicyAction,
): PolicyDecision {
  if (input.actorStatus === "anonymous") return deny("anonymous");
  if (input.actorStatus === "suspended") return deny("suspended");
  if (action === "profile.readSelf") return allow;
  if (input.orgRole === null) return deny("not-a-member");

  const role = input.orgRole;
  const relationship = input.relationship ?? "none";
  const isStaffTier = role === "owner" || role === "admin" || role === "staff";

  switch (action) {
    case "org.read":
      return allow;
    case "org.update":
      return role === "owner" || role === "admin"
        ? allow
        : deny("insufficient-role");
    case "org.archive":
      return role === "owner" ? allow : deny("insufficient-role");
    case "member.invite":
    case "member.role":
    case "member.remove":
      return role === "owner" || role === "admin"
        ? allow
        : deny("insufficient-role");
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
    case "profile.ban":
      // Org-scoped ban authority. Platform (legacy) admins are checked
      // separately by handlers before consulting this policy.
      return role === "owner" ? allow : deny("insufficient-role");
  }
}

/** Convenience boolean form. */
export function isAllowed(input: PolicyInput, action: PolicyAction): boolean {
  return evaluatePolicy(input, action).allowed;
}
