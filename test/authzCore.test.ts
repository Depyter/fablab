import { readFileSync } from "node:fs";
import path from "node:path";
import type { UserIdentity } from "convex/server";
import { describe, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import {
  type Actor,
  activeMembershipOrgRole,
  actorCan,
  actorCanViewEmails,
  actorEffectiveOrgRole,
  actorHasPlatformPrivilege,
  actorIsOrgAdmin,
  actorIsOwner,
  actorIsPlatformAdmin,
  actorIsStaffTier,
  loadActor,
  orgActorKindForRole,
  requireOrgAdmin,
  requirePolicy,
  requireStaffTier,
} from "../convex/lib/authz";
import {
  type DisplayLegacyRole,
  displayLegacyRoleFor,
  displayLegacyRoleForActor,
} from "../convex/lib/displayRole";
import {
  evaluatePolicy,
  isAdminRole,
  isOwnerRole,
  isStaffRole,
  isStaffTierRole,
  ORG_ROLES,
  type OrgRole,
  POLICY_ACTIONS,
  type Relationship,
} from "../shared/policy";
import { setupUsers } from "./helper";
import { withEnv } from "./testEnv";

const ROLES: ReadonlyArray<OrgRole | null> = [null, ...ORG_ROLES];
const RELATIONSHIPS: ReadonlyArray<Relationship> = [
  "owner",
  "assignee",
  "member",
  "none",
];

function fakeActor(
  orgRole: OrgRole | null,
  platformAdmin = false,
  extraPrivileges: ReadonlyArray<string> = [],
): Actor {
  const privileges: ReadonlyArray<string> = [
    ...(platformAdmin ? ["platform.admin"] : []),
    ...extraPrivileges,
  ];
  const profile = {
    _id: "userProfile:test",
    _creationTime: 0,
    userId: "subject-test",
    name: "Test User",
    email: "test@example.test",
    privileges,
    accountStatus: "active",
  } as unknown as Doc<"userProfile">;
  const membership =
    orgRole === null
      ? null
      : ({
          _id: "memberships:test",
          _creationTime: 0,
          organizationId: "organizations:test",
          userProfileId: profile._id,
          role: orgRole,
          status: "active",
        } as unknown as Doc<"memberships">);
  const organization =
    orgRole === null
      ? null
      : ({
          _id: "organizations:test",
          _creationTime: 0,
          name: "Test Org",
          slug: "test-org",
          timeZone: "UTC",
          currency: "PHP",
          status: "active",
        } as unknown as Doc<"organizations">);
  const user = {
    subject: "subject-test",
    issuer: "https://convex.test",
    tokenIdentifier: "https://convex.test|subject-test",
    name: "Test User",
  } as unknown as UserIdentity;
  return {
    user,
    profile,
    membership,
    orgRole,
    effectiveOrgRole: orgRole,
    platformAdmin,
    organization,
  };
}

describe("shared policy role predicates", () => {
  test("isStaffRole / isStaffTierRole / isAdminRole / isOwnerRole", () => {
    const expected: Record<
      OrgRole,
      { staff: boolean; admin: boolean; owner: boolean }
    > = {
      owner: { staff: true, admin: true, owner: true },
      admin: { staff: true, admin: true, owner: false },
      staff: { staff: true, admin: false, owner: false },
      member: { staff: false, admin: false, owner: false },
    };
    for (const role of ORG_ROLES) {
      expect(isStaffRole(role), role).toBe(expected[role].staff);
      expect(isStaffTierRole(role), role).toBe(expected[role].staff);
      expect(isAdminRole(role), role).toBe(expected[role].admin);
      expect(isOwnerRole(role), role).toBe(expected[role].owner);
    }
    expect(isStaffRole("member")).toBe(false);
    expect(isAdminRole("staff")).toBe(false);
    expect(isOwnerRole("admin")).toBe(false);
  });
});

describe("convex/lib/authz core helpers", () => {
  test("actorCan delegates to evaluatePolicy across role x platformAdmin x relationship x action", () => {
    let checked = 0;
    for (const orgRole of ROLES) {
      for (const platformAdmin of [false, true]) {
        const actor = fakeActor(orgRole, platformAdmin);
        expect(actorIsPlatformAdmin(actor)).toBe(platformAdmin);
        for (const relationship of RELATIONSHIPS) {
          for (const action of POLICY_ACTIONS) {
            checked++;
            const expected = evaluatePolicy(
              {
                actorStatus: "active",
                orgRole,
                relationship,
                platformAdmin,
              },
              action,
            ).allowed;
            expect(
              actorCan(actor, action, relationship),
              `${String(orgRole)}/${platformAdmin}/${relationship}/${action}`,
            ).toBe(expected);
          }
        }
        for (const action of POLICY_ACTIONS) {
          expect(actorCan(actor, action)).toBe(actorCan(actor, action, "none"));
        }
      }
    }
    expect(checked).toBe(
      ROLES.length * 2 * RELATIONSHIPS.length * POLICY_ACTIONS.length,
    );
  });

  test("policy input derivation falls back when legacy actor snapshots are missing fields", () => {
    const legacyStaff = {
      ...fakeActor("staff", false),
      effectiveOrgRole: undefined,
      platformAdmin: undefined,
    } as unknown as Actor;
    expect(actorIsPlatformAdmin(legacyStaff)).toBe(false);
    expect(actorIsStaffTier(legacyStaff)).toBe(true);
    expect(actorIsOrgAdmin(legacyStaff)).toBe(false);

    const legacyPlatformAdmin = {
      ...fakeActor("member", true),
      effectiveOrgRole: undefined,
      platformAdmin: undefined,
    } as unknown as Actor;
    expect(actorIsPlatformAdmin(legacyPlatformAdmin)).toBe(true);
    expect(actorCan(legacyPlatformAdmin, "webhooks.manage")).toBe(true);
    expect(() =>
      requirePolicy(legacyPlatformAdmin, "org.update"),
    ).not.toThrow();

    const legacyOwner = {
      profile: { privileges: [] },
      membership: { role: "owner", status: "active" },
      orgRole: null,
      effectiveOrgRole: undefined,
      platformAdmin: undefined,
    } as unknown as Actor;
    expect(actorIsPlatformAdmin(legacyOwner)).toBe(false);
    expect(actorIsOrgAdmin(legacyOwner)).toBe(true);
    expect(actorCanViewEmails(legacyOwner)).toBe(true);
    expect(() => requireOrgAdmin(legacyOwner)).not.toThrow();
  });

  test("requirePolicy allows matching decisions and preserves denial reasons", () => {
    const owner = fakeActor("owner");
    const member = fakeActor("member");
    const platformAdminMember = fakeActor("member", true);
    const platformAdminNonMember = fakeActor(null, true);

    expect(() => requirePolicy(owner, "org.update")).not.toThrow();
    expect(() =>
      requirePolicy(platformAdminMember, "webhooks.manage"),
    ).not.toThrow();
    expect(() => requirePolicy(member, "booking.read", "owner")).not.toThrow();
    expect(() =>
      requirePolicy(member, "booking.manage", "owner"),
    ).not.toThrow();
    expect(() =>
      requirePolicy(member, "chat.participate", "member"),
    ).not.toThrow();

    expect(() => requirePolicy(member, "org.update")).toThrow(
      "Forbidden: insufficient-role",
    );
    expect(() => requirePolicy(fakeActor("staff"), "org.archive")).toThrow(
      "Forbidden: insufficient-role",
    );
    expect(() => requirePolicy(member, "booking.read", "none")).toThrow(
      "Forbidden: not-owner-or-assignee",
    );
    expect(() => requirePolicy(member, "booking.manage", "assignee")).toThrow(
      "Forbidden: not-owner-or-assignee",
    );
    expect(() => requirePolicy(member, "chat.participate", "none")).toThrow(
      "Forbidden: not-a-room-member",
    );
    expect(() => requirePolicy(fakeActor(null), "org.read")).toThrow(
      "Forbidden: not-a-member",
    );
    expect(() => requirePolicy(platformAdminNonMember, "org.read")).toThrow(
      "Forbidden: not-a-member",
    );

    // Every action/role/platformAdmin combo agrees with actorCan and throws a
    // policy reason when denied.
    for (const orgRole of ROLES) {
      for (const platformAdmin of [false, true]) {
        const actor = fakeActor(orgRole, platformAdmin);
        for (const action of POLICY_ACTIONS) {
          const allowed = actorCan(actor, action);
          if (allowed) {
            expect(() => requirePolicy(actor, action)).not.toThrow();
            continue;
          }
          const decision = evaluatePolicy(
            {
              actorStatus: "active",
              orgRole,
              relationship: "none",
              platformAdmin,
            },
            action,
          );
          expect(decision.allowed).toBe(false);
          expect(() => requirePolicy(actor, action)).toThrow(
            `Forbidden: ${decision.reason}`,
          );
        }
      }
    }
  });

  test("anonymous and suspended statuses deny even platform admins (active-only Actor invariant)", () => {
    for (const actorStatus of ["anonymous", "suspended"] as const) {
      for (const action of POLICY_ACTIONS) {
        expect(
          evaluatePolicy(
            { actorStatus, orgRole: "owner", platformAdmin: true },
            action,
          ),
        ).toEqual({ allowed: false, reason: actorStatus });
      }
    }
  });

  test("canonical role/privilege helpers preserve platform-admin separation", () => {
    for (const orgRole of ROLES) {
      for (const platformAdmin of [false, true]) {
        const actor = fakeActor(orgRole, platformAdmin);
        const label = `${String(orgRole)}/${platformAdmin}`;
        expect(actorEffectiveOrgRole(actor), label).toBe(orgRole);
        expect(actorIsOwner(actor), label).toBe(orgRole === "owner");
        expect(actorIsPlatformAdmin(actor), label).toBe(platformAdmin);
        expect(actorHasPlatformPrivilege(actor, "org.create"), label).toBe(
          platformAdmin,
        );
        expect(actorHasPlatformPrivilege(actor, "platform.admin"), label).toBe(
          platformAdmin,
        );
      }
    }

    // org.create alone gates creation but never grants owner/platform-admin.
    const creatorMember = fakeActor("member", false, ["org.create"]);
    expect(actorIsOwner(creatorMember)).toBe(false);
    expect(actorIsPlatformAdmin(creatorMember)).toBe(false);
    expect(actorHasPlatformPrivilege(creatorMember, "org.create")).toBe(true);
    expect(actorHasPlatformPrivilege(creatorMember, "platform.admin")).toBe(
      false,
    );

    // platform.admin implies org.create; owner-only role checks stay separate
    // so callers explicitly combine actorIsOwner || actorIsPlatformAdmin.
    const platformAdminMember = fakeActor("member", true);
    expect(actorHasPlatformPrivilege(platformAdminMember, "org.create")).toBe(
      true,
    );
    expect(actorIsOwner(platformAdminMember)).toBe(false);
    expect(actorIsPlatformAdmin(platformAdminMember)).toBe(true);

    // Legacy/partial snapshots use stamped effectiveOrgRole first, then
    // membership.role and the compatibility orgRole alias, then profile
    // privileges for platform-admin derivation.
    expect(
      actorEffectiveOrgRole({
        effectiveOrgRole: undefined,
        orgRole: null,
        membership: { role: "staff" },
      }),
    ).toBe("staff");
    expect(
      actorEffectiveOrgRole({
        effectiveOrgRole: "admin",
        orgRole: "member",
        membership: { role: "member" },
      }),
    ).toBe("admin");
    expect(actorEffectiveOrgRole({ orgRole: "owner" })).toBe("owner");
    expect(actorEffectiveOrgRole({})).toBeNull();
    expect(actorIsOwner({ orgRole: null, membership: { role: "owner" } })).toBe(
      true,
    );
    expect(actorIsOwner({ orgRole: null, membership: { role: "staff" } })).toBe(
      false,
    );
    expect(
      actorIsPlatformAdmin({ profile: { privileges: ["platform.admin"] } }),
    ).toBe(true);
    expect(
      actorHasPlatformPrivilege(
        { platformAdmin: true, profile: { privileges: [] } },
        "org.create",
      ),
    ).toBe(true);
  });

  test("membership role and workflow actor-kind helpers use shared policy mapping", () => {
    const expectedKinds: Record<
      OrgRole,
      ReturnType<typeof orgActorKindForRole>
    > = {
      owner: "owner",
      admin: "admin",
      staff: "staff",
      member: "participant",
    };
    expect(orgActorKindForRole(null)).toBe("participant");
    for (const role of ORG_ROLES) {
      expect(orgActorKindForRole(role), role).toBe(expectedKinds[role]);
      expect(activeMembershipOrgRole({ role, status: "active" }), role).toBe(
        role,
      );
      expect(
        activeMembershipOrgRole({ role, status: "suspended" }),
        role,
      ).toBeNull();
    }
    expect(activeMembershipOrgRole(null)).toBeNull();
    expect(activeMembershipOrgRole(undefined)).toBeNull();
  });

  test("staff-tier and org-admin gates match policy, including platformAdmin and org.create", () => {
    const cases: Array<{
      role: OrgRole | null;
      platformAdmin: boolean;
      staffTier: boolean;
      orgAdmin: boolean;
    }> = [
      { role: null, platformAdmin: false, staffTier: false, orgAdmin: false },
      { role: null, platformAdmin: true, staffTier: false, orgAdmin: false },
      {
        role: "member",
        platformAdmin: false,
        staffTier: false,
        orgAdmin: false,
      },
      { role: "member", platformAdmin: true, staffTier: true, orgAdmin: true },
      { role: "staff", platformAdmin: false, staffTier: true, orgAdmin: false },
      { role: "staff", platformAdmin: true, staffTier: true, orgAdmin: true },
      { role: "admin", platformAdmin: false, staffTier: true, orgAdmin: true },
      { role: "admin", platformAdmin: true, staffTier: true, orgAdmin: true },
      { role: "owner", platformAdmin: false, staffTier: true, orgAdmin: true },
      { role: "owner", platformAdmin: true, staffTier: true, orgAdmin: true },
    ];
    for (const entry of cases) {
      const actor = fakeActor(entry.role, entry.platformAdmin);
      const label = `${String(entry.role)}/${entry.platformAdmin}`;
      expect(actorIsStaffTier(actor), label).toBe(entry.staffTier);
      expect(actorCanViewEmails(actor), label).toBe(entry.staffTier);
      expect(actorIsOrgAdmin(actor), label).toBe(entry.orgAdmin);
      expect(actorIsStaffTier(actor)).toBe(actorCan(actor, "session.manage"));
      expect(actorIsOrgAdmin(actor)).toBe(actorCan(actor, "org.update"));
      if (entry.staffTier) {
        expect(() => requireStaffTier(actor), label).not.toThrow();
      } else {
        expect(() => requireStaffTier(actor), label).toThrow(
          "Forbidden: insufficient-role",
        );
      }
      if (entry.orgAdmin) {
        expect(() => requireOrgAdmin(actor), label).not.toThrow();
      } else {
        expect(() => requireOrgAdmin(actor), label).toThrow(
          "Forbidden: insufficient-role",
        );
      }
    }

    // org.create is a creation/display privilege, never staff-tier access.
    const makerPrivilegeOnly = fakeActor("member", false, ["org.create"]);
    expect(actorIsStaffTier(makerPrivilegeOnly)).toBe(false);
    expect(actorCanViewEmails(makerPrivilegeOnly)).toBe(false);
    expect(actorIsOrgAdmin(makerPrivilegeOnly)).toBe(false);
    expect(() => requireStaffTier(makerPrivilegeOnly)).toThrow(
      "Forbidden: insufficient-role",
    );
    expect(() => requireOrgAdmin(makerPrivilegeOnly)).toThrow(
      "Forbidden: insufficient-role",
    );
  });
});

describe("convex/lib/displayRole (display-only legacy mapping)", () => {
  const expectedByPrivileges: Array<{
    privileges: ReadonlyArray<string> | undefined;
    roles: Record<string, DisplayLegacyRole>;
  }> = [
    {
      privileges: undefined,
      roles: {
        null: "client",
        member: "client",
        staff: "maker",
        admin: "admin",
        owner: "admin",
      },
    },
    {
      privileges: [],
      roles: {
        null: "client",
        member: "client",
        staff: "maker",
        admin: "admin",
        owner: "admin",
      },
    },
    {
      privileges: ["org.create"],
      roles: {
        null: "maker",
        member: "maker",
        staff: "maker",
        admin: "admin",
        owner: "admin",
      },
    },
    {
      privileges: ["platform.admin"],
      roles: {
        null: "admin",
        member: "admin",
        staff: "admin",
        admin: "admin",
        owner: "admin",
      },
    },
    {
      privileges: ["platform.admin", "org.create"],
      roles: {
        null: "admin",
        member: "admin",
        staff: "admin",
        admin: "admin",
        owner: "admin",
      },
    },
  ];

  test("matches booking/chat/profiles legacyRoleFor semantics for every role and privilege case", () => {
    for (const table of expectedByPrivileges) {
      for (const orgRole of ROLES) {
        const key = orgRole === null ? "null" : orgRole;
        expect(
          displayLegacyRoleFor(orgRole, table.privileges),
          `${key}/${JSON.stringify(table.privileges)}`,
        ).toBe(table.roles[key]);
      }
    }
  });

  test("actor-shaped helper matches getMyProfile derived legacy role", () => {
    const actorCases: Array<{
      actor: {
        orgRole: OrgRole | null;
        platformAdmin?: boolean;
        profile: { privileges?: ReadonlyArray<string> };
      };
      expected: DisplayLegacyRole;
    }> = [
      {
        actor: { orgRole: "owner", profile: { privileges: [] } },
        expected: "admin",
      },
      {
        actor: { orgRole: "admin", profile: { privileges: [] } },
        expected: "admin",
      },
      {
        actor: { orgRole: "staff", profile: { privileges: [] } },
        expected: "maker",
      },
      {
        actor: {
          orgRole: "member",
          profile: { privileges: ["org.create"] },
        },
        expected: "maker",
      },
      {
        actor: {
          orgRole: "member",
          platformAdmin: true,
          profile: { privileges: [] },
        },
        expected: "admin",
      },
      {
        actor: {
          orgRole: null,
          profile: { privileges: ["platform.admin"] },
        },
        expected: "admin",
      },
      {
        actor: { orgRole: null, profile: { privileges: undefined } },
        expected: "client",
      },
      { actor: { orgRole: "member", profile: {} }, expected: "client" },
    ];
    for (const entry of actorCases) {
      expect(displayLegacyRoleForActor(entry.actor)).toBe(entry.expected);
    }
    for (const orgRole of ROLES) {
      for (const platformAdmin of [false, true]) {
        const actor = fakeActor(orgRole, platformAdmin);
        expect(displayLegacyRoleForActor(actor)).toBe(
          displayLegacyRoleFor(orgRole, actor.profile.privileges),
        );
      }
    }
  });

  test("display mapping never grants authorization or widens policy", () => {
    const orgCreateMember = fakeActor("member", false, ["org.create"]);
    expect(displayLegacyRoleForActor(orgCreateMember)).toBe("maker");
    expect(actorIsStaffTier(orgCreateMember)).toBe(false);
    expect(actorCanViewEmails(orgCreateMember)).toBe(false);
    expect(() => requireStaffTier(orgCreateMember)).toThrow(
      "Forbidden: insufficient-role",
    );

    const platformAdminNoMembership = fakeActor(null, true);
    expect(displayLegacyRoleForActor(platformAdminNoMembership)).toBe("admin");
    expect(actorIsOrgAdmin(platformAdminNoMembership)).toBe(false);
    expect(actorIsStaffTier(platformAdminNoMembership)).toBe(false);
    expect(actorCanViewEmails(platformAdminNoMembership)).toBe(false);
    expect(() => requireOrgAdmin(platformAdminNoMembership)).toThrow(
      "Forbidden: insufficient-role",
    );
  });

  test("authz core has no dependency on display-only role helpers", () => {
    const authzSource = readFileSync(
      path.resolve("convex/lib/authz.ts"),
      "utf8",
    );
    const policySource = readFileSync(path.resolve("shared/policy.ts"), "utf8");
    expect(authzSource).not.toMatch(
      /displayRole|displayLegacyRoleFor|legacyRoleFor|deriveLegacyRole/,
    );
    expect(policySource).not.toMatch(/displayRole|displayLegacyRoleFor/);
  });
});

describe("convex-test authz wrappers populate enriched actor fields", () => {
  test("loadActor resolves effectiveOrgRole/platformAdmin and rejects anon/suspended callers", async () => {
    const ctx = await setupUsers();
    const { organizationId } = await ctx.tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name: "Authz Core Lab", slug: "authz-core-lab" },
    );

    // Owner via org.create (not platform admin).
    const makerActor = await ctx.tMaker.run((c) =>
      loadActor(c, organizationId),
    );
    expect(makerActor.user.subject).toBe(ctx.makerAuthId);
    expect(makerActor.profile._id).toBe(ctx.makerId);
    expect(makerActor.membership?.organizationId).toBe(organizationId);
    expect(makerActor.membership?.role).toBe("owner");
    expect(makerActor.membership?.status).toBe("active");
    expect(makerActor.organization?._id).toBe(organizationId);
    expect(makerActor.organization?.status).toBe("active");
    expect(makerActor.orgRole).toBe("owner");
    expect(makerActor.effectiveOrgRole).toBe("owner");
    expect(makerActor.platformAdmin).toBe(false);
    expect(actorIsPlatformAdmin(makerActor)).toBe(false);
    expect(actorIsStaffTier(makerActor)).toBe(true);
    expect(actorIsOrgAdmin(makerActor)).toBe(true);
    expect(actorCanViewEmails(makerActor)).toBe(true);

    // Default-org resolution follows the same actor enrichment.
    const makerDefaultActor = await ctx.tMaker.run((c) => loadActor(c));
    expect(makerDefaultActor.organization?._id).toBe(organizationId);
    expect(makerDefaultActor.effectiveOrgRole).toBe("owner");
    expect(makerDefaultActor.platformAdmin).toBe(false);

    // Seeded platform admin invited as a plain member.
    await ctx.t.run((c) =>
      c.db.insert("memberships", {
        organizationId,
        userProfileId: ctx.aeraId,
        role: "member",
        status: "active",
      }),
    );
    const aeraActor = await ctx.tAera.run((c) => loadActor(c, organizationId));
    expect(aeraActor.orgRole).toBe("member");
    expect(aeraActor.effectiveOrgRole).toBe("member");
    expect(aeraActor.platformAdmin).toBe(true);
    expect(actorIsPlatformAdmin(aeraActor)).toBe(true);
    expect(actorIsStaffTier(aeraActor)).toBe(true);
    expect(actorIsOrgAdmin(aeraActor)).toBe(true);
    expect(actorCanViewEmails(aeraActor)).toBe(true);
    expect(() => requireStaffTier(aeraActor)).not.toThrow();
    expect(() => requireOrgAdmin(aeraActor)).not.toThrow();
    expect(() => requirePolicy(aeraActor, "webhooks.manage")).not.toThrow();

    // getMyProfile display role matches displayLegacyRoleForActor for both.
    const makerProfile = await ctx.tMaker.query(
      api.identity.profiles.getMyProfile,
      {},
    );
    expect(makerProfile.role).toBe("admin");
    expect(makerProfile.role).toBe(displayLegacyRoleForActor(makerActor));
    const aeraProfile = await ctx.tAera.query(
      api.identity.profiles.getMyProfile,
      {},
    );
    expect(aeraProfile.role).toBe("admin");
    expect(aeraProfile.role).toBe(displayLegacyRoleForActor(aeraActor));

    // No membership: actor fields stay null/false and gates deny.
    const harleyActor = await ctx.tHarley.run((c) => loadActor(c));
    expect(harleyActor.membership).toBeNull();
    expect(harleyActor.organization).toBeNull();
    expect(harleyActor.orgRole).toBeNull();
    expect(harleyActor.effectiveOrgRole).toBeNull();
    expect(harleyActor.platformAdmin).toBe(false);
    expect(actorIsStaffTier(harleyActor)).toBe(false);

    // Anonymous and suspended callers are rejected by wrappers pre-handler.
    await expect(ctx.t.run((c) => loadActor(c))).rejects.toThrow(
      /Unauthenticated/,
    );
    await expect(
      ctx.t.mutation(api.identity.profiles.updateMyProfile, {}),
    ).rejects.toThrow(/Unauthenticated/);
    await expect(
      ctx.t.action(api.content.moderation.validateTextContent, {
        texts: ["hello"],
      }),
    ).rejects.toThrow(/Unauthenticated/);

    await ctx.t.run((c) =>
      c.db.patch("userProfile", ctx.aeraId, { accountStatus: "suspended" }),
    );
    await expect(ctx.tAera.run((c) => loadActor(c))).rejects.toThrow(
      /Account suspended/,
    );
    await expect(
      ctx.tAera.query(api.identity.profiles.getMyProfile, {}),
    ).rejects.toThrow(/Account suspended/);
    await expect(
      ctx.tAera.mutation(api.identity.profiles.updateMyProfile, {}),
    ).rejects.toThrow(/Account suspended/);
    await expect(
      ctx.tAera.action(api.content.moderation.validateTextContent, {
        texts: ["hello"],
      }),
    ).rejects.toThrow(/Account suspended/);

    // Expired bans lift via isSuspendedProfile and do not block actor load.
    await ctx.t.run((c) =>
      c.db.patch("userProfile", ctx.makerId, {
        accountStatus: "suspended",
        banExpiresAt: Date.now() - 60_000,
      }),
    );
    const liftedActor = await ctx.tMaker.run((c) =>
      loadActor(c, organizationId),
    );
    expect(liftedActor.effectiveOrgRole).toBe("owner");
    expect(liftedActor.platformAdmin).toBe(false);
  });
});

describe("convex-test authz wrapper parity", () => {
  async function createOrg(
    ctx: Awaited<ReturnType<typeof setupUsers>>,
    name: string,
    slug: string,
  ): Promise<Id<"organizations">> {
    const { organizationId } = await ctx.tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name, slug },
    );
    return organizationId;
  }

  test("query/mutation/action share org and membership resolution semantics", async () => {
    const ctx = await setupUsers();
    const activeOrg = await createOrg(ctx, "Parity Active", "parity-active");
    const suspendedOrg = await createOrg(
      ctx,
      "Parity Suspended",
      "parity-suspended",
    );
    const archivedOrg = await createOrg(
      ctx,
      "Parity Archived",
      "parity-archived",
    );
    await ctx.t.run((c) =>
      c.db.patch("organizations", archivedOrg, { status: "archived" }),
    );

    const expectAllReject = async (
      actor: typeof ctx.tHarley,
      organizationId: Id<"organizations">,
      pattern: RegExp,
    ) => {
      await expect(
        actor.query(api.identity.profiles.getMyProfile, { organizationId }),
      ).rejects.toThrow(pattern);
      await expect(
        actor.mutation(api.identity.profiles.updateMyProfile, {
          organizationId,
        }),
      ).rejects.toThrow(pattern);
      await expect(
        actor.action(api.content.moderation.validateTextContent, {
          organizationId,
          texts: ["hello"],
        }),
      ).rejects.toThrow(pattern);
    };

    // Non-member (including a platform admin) cannot cross org boundaries.
    await expectAllReject(
      ctx.tHarley,
      activeOrg,
      /Not a member of this organization/,
    );
    await expectAllReject(
      ctx.tAera,
      activeOrg,
      /Not a member of this organization/,
    );

    // Build harley's memberships: archived active (skipped for default),
    // suspended (rejected explicitly + skipped for default), then active.
    await ctx.t.run((c) =>
      c.db.insert("memberships", {
        organizationId: archivedOrg,
        userProfileId: ctx.harleyId,
        role: "staff",
        status: "active",
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    await ctx.t.run((c) =>
      c.db.insert("memberships", {
        organizationId: suspendedOrg,
        userProfileId: ctx.harleyId,
        role: "admin",
        status: "suspended",
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    await ctx.t.run((c) =>
      c.db.insert("memberships", {
        organizationId: activeOrg,
        userProfileId: ctx.harleyId,
        role: "member",
        status: "active",
      }),
    );

    // Explicit archived org and suspended membership reject identically.
    await expectAllReject(ctx.tHarley, archivedOrg, /Organization archived/);
    await expectAllReject(ctx.tHarley, suspendedOrg, /Account suspended/);

    // Default-org fallback skips archived orgs and suspended memberships for
    // all wrappers and lands on the active membership.
    const defaultProfile = await ctx.tHarley.query(
      api.identity.profiles.getMyProfile,
      {},
    );
    expect(defaultProfile.organization?._id).toBe(activeOrg);
    expect(defaultProfile.defaultOrganizationId).toBe(activeOrg);
    expect(defaultProfile.orgRole).toBe("member");
    await expect(
      ctx.tHarley.mutation(api.identity.profiles.updateMyProfile, {}),
    ).resolves.toBeNull();
    await withEnv({ ALLOW_UNMODERATED_TEXT: "true" }, async () => {
      await expect(
        ctx.tHarley.action(api.content.moderation.validateTextContent, {
          texts: ["default org parity"],
        }),
      ).resolves.toEqual({ flagged: false, categories: "" });
    });

    // Explicit active org still resolves for all wrappers.
    const explicitProfile = await ctx.tHarley.query(
      api.identity.profiles.getMyProfile,
      { organizationId: activeOrg },
    );
    expect(explicitProfile.organization?._id).toBe(activeOrg);
    await expect(
      ctx.tHarley.mutation(api.identity.profiles.updateMyProfile, {
        organizationId: activeOrg,
      }),
    ).resolves.toBeNull();
    await withEnv({ ALLOW_UNMODERATED_TEXT: "true" }, async () => {
      await expect(
        ctx.tHarley.action(api.content.moderation.validateTextContent, {
          organizationId: activeOrg,
          texts: ["explicit org parity"],
        }),
      ).resolves.toEqual({ flagged: false, categories: "" });
    });
  });

  test("banExpiresAt === now boundary and authzAction suspension/org parity", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Parity Ban", "parity-ban");
    // Future time keeps convex-test's monotonic transaction clock unclamped
    // when we step from banExpiresAt - 1 to the exact boundary.
    const fixedNow = Date.now() + 3_600_000;

    // authzAction rejects anonymous callers before profile/org resolution.
    await expect(
      ctx.t.action(api.content.moderation.validateTextContent, {
        organizationId: org,
        texts: ["anon"],
      }),
    ).rejects.toThrow(/Unauthenticated call/);

    await ctx.t.run((c) =>
      c.db.patch("userProfile", ctx.makerId, {
        accountStatus: "suspended",
        banReason: "temp",
        banExpiresAt: fixedNow,
      }),
    );
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(fixedNow - 1);
    try {
      // One millisecond before expiry: suspended across query/mutation/action.
      await expect(
        ctx.tMaker.query(api.identity.organizations.getOrganization, {
          organizationId: org,
        }),
      ).rejects.toThrow(/Account suspended/);
      await expect(
        ctx.tMaker.mutation(api.identity.profiles.updateMyProfile, {
          organizationId: org,
        }),
      ).rejects.toThrow(/Account suspended/);
      await expect(
        ctx.tMaker.action(api.content.moderation.validateTextContent, {
          organizationId: org,
          texts: ["still banned"],
        }),
      ).rejects.toThrow(/Account suspended/);

      // Exact boundary: banExpiresAt === now is lifted for every wrapper.
      nowSpy.mockReturnValue(fixedNow);
      await expect(
        ctx.tMaker.query(api.identity.organizations.getOrganization, {
          organizationId: org,
        }),
      ).resolves.toMatchObject({ _id: org });
      await expect(
        ctx.tMaker.mutation(api.identity.profiles.updateMyProfile, {
          organizationId: org,
        }),
      ).resolves.toBeNull();
      await withEnv({ ALLOW_UNMODERATED_TEXT: "true" }, async () => {
        await expect(
          ctx.tMaker.action(api.content.moderation.validateTextContent, {
            organizationId: org,
            texts: ["boundary lifted"],
          }),
        ).resolves.toEqual({ flagged: false, categories: "" });
      });
    } finally {
      nowSpy.mockRestore();
    }

    // Expired ban lifts for authzAction with an explicit org.
    const expiredCtx = await setupUsers();
    const expiredOrg = await createOrg(
      expiredCtx,
      "Parity Expired",
      "parity-expired",
    );
    await expiredCtx.t.run((c) =>
      c.db.patch("userProfile", expiredCtx.makerId, {
        accountStatus: "suspended",
        banReason: "expired",
        banExpiresAt: Date.now() - 1_000,
      }),
    );
    await withEnv({ ALLOW_UNMODERATED_TEXT: "true" }, async () => {
      await expect(
        expiredCtx.tMaker.action(api.content.moderation.validateTextContent, {
          organizationId: expiredOrg,
          texts: ["expired ban lifted"],
        }),
      ).resolves.toEqual({ flagged: false, categories: "" });
    });
  });

  test("wrapper rate limits run after actor/org resolution (invalid org does not consume quota)", async () => {
    const ctx = await setupUsers();
    const activeOrg = await createOrg(
      ctx,
      "Rate Order Active",
      "rate-order-active",
    );
    const archivedOrg = await createOrg(
      ctx,
      "Rate Order Archived",
      "rate-order-archived",
    );
    await ctx.t.run((c) =>
      c.db.patch("organizations", archivedOrg, { status: "archived" }),
    );

    // memberManagement bucket capacity is 10. More invalid-org calls than the
    // capacity must all report the org resolution error rather than
    // RateLimited, and must not burn quota for a valid call afterward.
    for (let i = 0; i < 12; i++) {
      await expect(
        ctx.tMaker.mutation(api.identity.memberships.inviteMember, {
          organizationId: archivedOrg,
          email: `archived-invite-${i}@example.test`,
          role: "member",
        }),
      ).rejects.toThrow(/Organization archived/);
    }
    await expect(
      ctx.tMaker.mutation(api.identity.memberships.inviteMember, {
        organizationId: activeOrg,
        email: "valid-after-invalid@example.test",
        role: "member",
      }),
    ).resolves.toMatchObject({ invitationId: expect.any(String) });
  });
});
