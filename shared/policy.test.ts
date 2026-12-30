import { describe, expect, it } from "vitest";
import {
  type ActorStatus,
  type DenyReason,
  evaluatePolicy,
  hasPlatformPrivilege,
  isAdminRole,
  isAllowed,
  isOwnerRole,
  isStaffRole,
  isStaffTierRole,
  legacyToOrgRole,
  ORG_ROLES,
  type OrgRole,
  POLICY_ACTIONS,
  type PolicyAction,
  type PolicyInput,
  type Relationship,
} from "./policy";

const STATUSES: ActorStatus[] = ["anonymous", "active", "suspended"];
const ROLES: ReadonlyArray<OrgRole | null> = [null, ...ORG_ROLES];
const RELATIONSHIPS: Array<Relationship | undefined> = [
  "owner",
  "assignee",
  "member",
  "none",
  undefined,
];
const PLATFORM_ADMIN_FLAGS = [false, true] as const;
type Expected = { allowed: boolean; reason: "ok" | DenyReason };
const OK: Expected = { allowed: true, reason: "ok" };
const NO = (reason: DenyReason): Expected => ({ allowed: false, reason });
type RoleGate = "anyMember" | "staffTier" | "ownerAdmin" | "ownerOnly";
const ROLE_GATES: Record<RoleGate, Record<OrgRole, boolean>> = {
  anyMember: { owner: true, admin: true, staff: true, member: true },
  staffTier: { owner: true, admin: true, staff: true, member: false },
  ownerAdmin: { owner: true, admin: true, staff: false, member: false },
  ownerOnly: { owner: true, admin: false, staff: false, member: false },
};
type ActionSpec =
  | { kind: "profileSelf" }
  | { kind: "gate"; gate: RoleGate }
  | { kind: "bookingRead" }
  | { kind: "bookingManage" }
  | { kind: "chatParticipate" };
const EXPECTED_ACTION_SPEC: Record<PolicyAction, ActionSpec> = {
  "org.read": { kind: "gate", gate: "anyMember" },
  "org.update": { kind: "gate", gate: "ownerAdmin" },
  "org.archive": { kind: "gate", gate: "ownerOnly" },
  "member.invite": { kind: "gate", gate: "ownerAdmin" },
  "member.role": { kind: "gate", gate: "ownerAdmin" },
  "member.remove": { kind: "gate", gate: "ownerAdmin" },
  "member.suspend": { kind: "gate", gate: "ownerAdmin" },
  "member.unsuspend": { kind: "gate", gate: "ownerAdmin" },
  "catalog.manage": { kind: "gate", gate: "staffTier" },
  "session.manage": { kind: "gate", gate: "staffTier" },
  "booking.create": { kind: "gate", gate: "anyMember" },
  "booking.read": { kind: "bookingRead" },
  "booking.manage": { kind: "bookingManage" },
  "payment.record": { kind: "gate", gate: "staffTier" },
  "webhooks.manage": { kind: "gate", gate: "ownerAdmin" },
  "chat.participate": { kind: "chatParticipate" },
  "profile.readSelf": { kind: "profileSelf" },
};
function expectedDecision(
  actorStatus: ActorStatus,
  orgRole: OrgRole | null,
  relationshipInput: Relationship | undefined,
  action: PolicyAction,
  platformAdmin: boolean,
): Expected {
  if (actorStatus === "anonymous") return NO("anonymous");
  if (actorStatus === "suspended") return NO("suspended");
  const relationship = relationshipInput ?? "none";
  const spec = EXPECTED_ACTION_SPEC[action];
  if (spec.kind === "profileSelf") return OK;
  if (orgRole === null) return NO("not-a-member");
  if (platformAdmin) return OK;
  const isStaffTier = ROLE_GATES.staffTier[orgRole];
  switch (spec.kind) {
    case "gate":
      return ROLE_GATES[spec.gate][orgRole] ? OK : NO("insufficient-role");
    case "bookingRead":
      if (isStaffTier) return OK;
      return relationship === "owner" || relationship === "assignee"
        ? OK
        : NO("not-owner-or-assignee");
    case "bookingManage":
      if (isStaffTier) return OK;
      return relationship === "owner" ? OK : NO("not-owner-or-assignee");
    case "chatParticipate":
      if (isStaffTier) return OK;
      return relationship === "member" ? OK : NO("not-a-room-member");
  }
}
describe("policy engine (exhaustive finite space)", () => {
  it("legacy role mapping", () => {
    expect(legacyToOrgRole("admin")).toBe("admin");
    expect(legacyToOrgRole("maker")).toBe("staff");
    expect(legacyToOrgRole("client")).toBe("member");
  });
  it("rejects unknown or missing legacy roles instead of falling back to member", () => {
    for (const bad of ["bogus", "", null, undefined, 1]) {
      expect(() => legacyToOrgRole(bad as never)).toThrow(
        /Unknown legacy role/,
      );
    }
  });
  it("matches the independent expectation table for every combination", () => {
    let checked = 0;
    for (const actorStatus of STATUSES) {
      for (const orgRole of ROLES) {
        for (const relationship of RELATIONSHIPS) {
          for (const action of POLICY_ACTIONS) {
            for (const platformAdmin of PLATFORM_ADMIN_FLAGS) {
              checked++;
              const input: PolicyInput = {
                actorStatus,
                orgRole,
                relationship,
                platformAdmin,
              };
              const label =
                `${actorStatus}/${String(orgRole)}/${String(relationship)}/${action}` +
                `/${platformAdmin ? "platformAdmin" : "noPlatformAdmin"}`;
              const expected = expectedDecision(
                actorStatus,
                orgRole,
                relationship,
                action,
                platformAdmin,
              );
              expect(evaluatePolicy(input, action), label).toEqual(expected);
              expect(isAllowed(input, action), label).toBe(expected.allowed);
            }
          }
        }
      }
    }
    expect(checked).toBe(3 * 5 * 5 * POLICY_ACTIONS.length * 2);
    expect(checked).toBe(2550);
  });
  it("new member suspension actions are owner/admin gated", () => {
    for (const action of ["member.suspend", "member.unsuspend"] as const) {
      const cases: Array<[PolicyInput, Expected]> = [
        [{ actorStatus: "active", orgRole: "owner" }, OK],
        [{ actorStatus: "active", orgRole: "admin" }, OK],
        [{ actorStatus: "active", orgRole: "staff" }, NO("insufficient-role")],
        [{ actorStatus: "active", orgRole: "member" }, NO("insufficient-role")],
        [{ actorStatus: "active", orgRole: "member", platformAdmin: true }, OK],
        [{ actorStatus: "active", orgRole: null }, NO("not-a-member")],
      ];
      for (const [input, expected] of cases) {
        expect(evaluatePolicy(input, action)).toEqual(expected);
      }
    }
  });
  it("platformAdmin implies all privileges inside an org but never bypasses membership or suspension", () => {
    for (const action of POLICY_ACTIONS) {
      expect(
        evaluatePolicy(
          {
            actorStatus: "active",
            orgRole: "member",
            relationship: "none",
            platformAdmin: true,
          },
          action,
        ),
      ).toEqual(OK);
      expect(
        evaluatePolicy(
          { actorStatus: "active", orgRole: null, platformAdmin: true },
          action,
        ),
      ).toEqual(action === "profile.readSelf" ? OK : NO("not-a-member"));
      expect(
        evaluatePolicy(
          { actorStatus: "anonymous", orgRole: "owner", platformAdmin: true },
          action,
        ),
      ).toEqual(NO("anonymous"));
      expect(
        evaluatePolicy(
          { actorStatus: "suspended", orgRole: "owner", platformAdmin: true },
          action,
        ),
      ).toEqual(NO("suspended"));
    }
  });
  it("denial reasons are specific", () => {
    const cases: Array<[PolicyInput, PolicyAction, "ok" | DenyReason]> = [
      [{ actorStatus: "anonymous", orgRole: "owner" }, "org.read", "anonymous"],
      [{ actorStatus: "suspended", orgRole: "owner" }, "org.read", "suspended"],
      [{ actorStatus: "active", orgRole: null }, "org.read", "not-a-member"],
      [
        { actorStatus: "active", orgRole: "member", relationship: "none" },
        "booking.read",
        "not-owner-or-assignee",
      ],
      [
        { actorStatus: "active", orgRole: "member", relationship: "none" },
        "chat.participate",
        "not-a-room-member",
      ],
      [
        { actorStatus: "active", orgRole: "staff" },
        "org.archive",
        "insufficient-role",
      ],
    ];
    for (const [input, action, reason] of cases) {
      expect(evaluatePolicy(input, action).reason).toBe(reason);
    }
    expect(
      evaluatePolicy(
        { actorStatus: "active", orgRole: "staff" },
        "webhooks.manage",
      ),
    ).toEqual(NO("insufficient-role"));
    expect(
      isAllowed({ actorStatus: "active", orgRole: "owner" }, "webhooks.manage"),
    ).toBe(true);
  });
  it("fails closed by throwing on unknown or malformed inputs", () => {
    const valid = { actorStatus: "active", orgRole: "owner" } as const;
    for (const bad of ["bogus", "", null, 1, undefined]) {
      expect(() =>
        evaluatePolicy(
          { ...valid, actorStatus: bad as ActorStatus },
          "org.read",
        ),
      ).toThrow(/actorStatus/);
    }
    for (const bad of ["superadmin", "", 2, undefined]) {
      expect(() =>
        evaluatePolicy({ ...valid, orgRole: bad as never }, "org.read"),
      ).toThrow(/orgRole/);
    }
    for (const bad of ["friend", "", 3]) {
      expect(() =>
        evaluatePolicy({ ...valid, relationship: bad as never }, "org.read"),
      ).toThrow(/relationship/);
    }
    expect(() =>
      evaluatePolicy({ ...valid, platformAdmin: "yes" as never }, "org.read"),
    ).toThrow(/platformAdmin/);
    expect(() => evaluatePolicy(valid, "org.delete" as never)).toThrow(
      /action/,
    );
    expect(() => evaluatePolicy(null as never, "org.read")).toThrow(/object/);
  });
  it("role and privilege helpers", () => {
    for (const role of ORG_ROLES) {
      expect(isStaffTierRole(role)).toBe(role !== "member");
      expect(isStaffRole(role)).toBe(role !== "member");
      expect(isAdminRole(role)).toBe(role === "owner" || role === "admin");
      expect(isOwnerRole(role)).toBe(role === "owner");
    }
    expect(hasPlatformPrivilege(undefined, "platform.admin")).toBe(false);
    expect(hasPlatformPrivilege([], "platform.admin")).toBe(false);
    for (const [privileges, privilege, expected] of [
      [["platform.admin", "org.create"], "org.create", true],
      [["platform.admin"], "org.create", true],
      [["org.create"], "org.create", true],
      [["org.create"], "platform.admin", false],
    ] as const) {
      expect(hasPlatformPrivilege(privileges, privilege)).toBe(expected);
    }
  });
});
