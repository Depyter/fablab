import { describe, expect, it } from "vitest";
import {
  type ActorStatus,
  evaluatePolicy,
  isAllowed,
  legacyToOrgRole,
  ORG_ROLES,
  POLICY_ACTIONS,
  type PolicyAction,
  type Relationship,
} from "./policy";

const STATUSES: ActorStatus[] = ["anonymous", "active", "suspended"];
const ROLES = [null, ...ORG_ROLES] as const;
const RELATIONSHIPS: Relationship[] = ["owner", "assignee", "member", "none"];

describe("policy engine (exhaustive finite space)", () => {
  it("legacy role mapping", () => {
    expect(legacyToOrgRole("admin")).toBe("admin");
    expect(legacyToOrgRole("maker")).toBe("staff");
    expect(legacyToOrgRole("client")).toBe("member");
  });

  it("invariants hold over all combinations", () => {
    let checked = 0;
    for (const actorStatus of STATUSES) {
      for (const orgRole of ROLES) {
        for (const relationship of RELATIONSHIPS) {
          for (const action of POLICY_ACTIONS) {
            checked++;
            const input = { actorStatus, orgRole, relationship };
            const decision = evaluatePolicy(input, action);
            const label = `${actorStatus}/${orgRole}/${relationship}/${action}`;

            // Anonymous and suspended actors can do nothing, ever.
            if (actorStatus !== "active") {
              expect(decision.allowed, label).toBe(false);
              expect(decision.reason, label).toBe(actorStatus);
              continue;
            }
            // Authenticated but not a member: only reading own profile.
            if (orgRole === null) {
              expect(decision.allowed, label).toBe(
                action === "profile.readSelf",
              );
              continue;
            }
            // Org owner can do everything in org scope.
            if (orgRole === "owner") {
              expect(decision.allowed, label).toBe(true);
              continue;
            }
            if (
              action === "profile.readSelf" ||
              action === "org.read" ||
              action === "booking.create"
            ) {
              expect(decision.allowed, label).toBe(true);
            }
            if (orgRole === "staff") {
              for (const a of [
                "catalog.manage",
                "session.manage",
                "payment.record",
                "booking.read",
                "booking.manage",
                "chat.participate",
              ] as PolicyAction[]) {
                expect(isAllowed(input, a), label).toBe(true);
              }
              for (const a of [
                "org.update",
                "org.archive",
                "member.invite",
                "member.role",
                "member.remove",
                "webhooks.manage",
              ] as PolicyAction[]) {
                expect(isAllowed(input, a), label).toBe(false);
              }
            }
            if (orgRole === "admin") {
              expect(isAllowed(input, "org.update"), label).toBe(true);
              expect(isAllowed(input, "org.archive"), label).toBe(false);
              expect(isAllowed(input, "member.role"), label).toBe(true);
              expect(isAllowed(input, "catalog.manage"), label).toBe(true);
              expect(isAllowed(input, "webhooks.manage"), label).toBe(true);
            }
            if (orgRole === "member") {
              expect(isAllowed(input, "booking.manage"), label).toBe(
                relationship === "owner",
              );
              expect(isAllowed(input, "booking.read"), label).toBe(
                relationship === "owner" || relationship === "assignee",
              );
              expect(isAllowed(input, "chat.participate"), label).toBe(
                relationship === "member",
              );
              for (const a of [
                "org.update",
                "catalog.manage",
                "session.manage",
                "payment.record",
                "webhooks.manage",
                "member.invite",
              ] as PolicyAction[]) {
                expect(isAllowed(input, a), label).toBe(false);
              }
            }
          }
        }
      }
    }
    expect(checked).toBe(3 * 5 * 4 * POLICY_ACTIONS.length);
  });

  it("denial reasons are specific", () => {
    expect(
      evaluatePolicy({ actorStatus: "anonymous", orgRole: "owner" }, "org.read")
        .reason,
    ).toBe("anonymous");
    expect(
      evaluatePolicy({ actorStatus: "suspended", orgRole: "owner" }, "org.read")
        .reason,
    ).toBe("suspended");
    expect(
      evaluatePolicy({ actorStatus: "active", orgRole: null }, "org.read")
        .reason,
    ).toBe("not-a-member");
    expect(
      evaluatePolicy(
        { actorStatus: "active", orgRole: "member", relationship: "none" },
        "booking.read",
      ).reason,
    ).toBe("not-owner-or-assignee");
    expect(
      evaluatePolicy(
        { actorStatus: "active", orgRole: "member", relationship: "none" },
        "chat.participate",
      ).reason,
    ).toBe("not-a-room-member");
    expect(
      evaluatePolicy({ actorStatus: "active", orgRole: "staff" }, "org.archive")
        .reason,
    ).toBe("insufficient-role");
    expect(
      evaluatePolicy(
        { actorStatus: "active", orgRole: "staff" },
        "webhooks.manage",
      ),
    ).toEqual({ allowed: false, reason: "insufficient-role" });
    expect(
      isAllowed({ actorStatus: "active", orgRole: "owner" }, "webhooks.manage"),
    ).toBe(true);
  });
});
