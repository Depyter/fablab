// Pure authorization policy engine for organizations.
// evaluatePolicy is a total function over a finite abstraction
// (actor status x org role x relationship x action x platform admin), so its
// behaviour is exhaustively testable. Handlers supply the actual resource
// relationship; unknown inputs throw (fail closed).
import { isOneOf } from "./primitives";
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
    default: {
      const unknown: never = legacy;
      throw new Error(`Unknown legacy role: ${String(unknown)}`);
    }
  }
}
/**
 * Platform privileges (deployment-wide capabilities on the profile).
 * `platform.admin` implies every other privilege.
 */
export const PLATFORM_PRIVILEGES = ["platform.admin", "org.create"] as const;
export type PlatformPrivilege = (typeof PLATFORM_PRIVILEGES)[number];
export function hasPlatformPrivilege(
  privileges: ReadonlyArray<string> | undefined,
  privilege: PlatformPrivilege,
): boolean {
  return (
    privileges?.includes("platform.admin") === true ||
    privileges?.includes(privilege) === true
  );
}
export function isStaffRole(role: OrgRole): boolean {
  return role === "owner" || role === "admin" || role === "staff";
}
export function isStaffTierRole(role: OrgRole): boolean {
  return isStaffRole(role);
}
export function isAdminRole(role: OrgRole): boolean {
  return role === "owner" || role === "admin";
}
export function isOwnerRole(role: OrgRole): boolean {
  return role === "owner";
}
const ACTOR_STATUSES = ["anonymous", "active", "suspended"] as const;
export type ActorStatus = (typeof ACTOR_STATUSES)[number];
const RELATIONSHIPS = ["owner", "assignee", "member", "none"] as const;
export type Relationship = (typeof RELATIONSHIPS)[number];
export type PolicyInput = {
  actorStatus: ActorStatus;
  orgRole: OrgRole | null;
  relationship?: Relationship;
  platformAdmin?: boolean;
};
export const POLICY_ACTIONS = [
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
] as const;
export type PolicyAction = (typeof POLICY_ACTIONS)[number];
export type DenyReason =
  | "anonymous"
  | "suspended"
  | "not-a-member"
  | "insufficient-role"
  | "not-owner-or-assignee"
  | "not-a-room-member";
export type PolicyDecision = { allowed: boolean; reason: "ok" | DenyReason };
const ALLOW: PolicyDecision = Object.freeze({ allowed: true, reason: "ok" });
const deny = (reason: DenyReason): PolicyDecision => ({
  allowed: false,
  reason,
});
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
  if (action === "profile.readSelf") return ALLOW;
  if (input.orgRole === null) return deny("not-a-member");
  // Platform admins keep all privileges inside orgs they belong to, but the
  // membership check above still applies (no cross-org bypass).
  if (input.platformAdmin === true) return ALLOW;
  const role = input.orgRole;
  const relationship = input.relationship ?? "none";
  const staff = isStaffRole(role);
  switch (action) {
    case "org.read":
    case "booking.create":
      return ALLOW;
    case "org.update":
    case "member.invite":
    case "member.role":
    case "member.remove":
    case "member.suspend":
    case "member.unsuspend":
    case "webhooks.manage":
      return isAdminRole(role) ? ALLOW : deny("insufficient-role");
    case "org.archive":
      return isOwnerRole(role) ? ALLOW : deny("insufficient-role");
    case "catalog.manage":
    case "session.manage":
    case "payment.record":
      return staff ? ALLOW : deny("insufficient-role");
    case "booking.read":
      if (staff || relationship === "owner" || relationship === "assignee") {
        return ALLOW;
      }
      return deny("not-owner-or-assignee");
    case "booking.manage":
      if (staff || relationship === "owner") return ALLOW;
      return deny("not-owner-or-assignee");
    case "chat.participate":
      if (staff || relationship === "member") return ALLOW;
      return deny("not-a-room-member");
    default:
      return invalidField("action", action);
  }
}
export function isAllowed(input: PolicyInput, action: PolicyAction): boolean {
  return evaluatePolicy(input, action).allowed;
}
