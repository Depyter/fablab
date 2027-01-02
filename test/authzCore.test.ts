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
import { storeBlob } from "./fixtures";
import { setupUsers, type TestActor, type TestSetup } from "./helper";

type OId = Id<"organizations">;
const ROLES: ReadonlyArray<OrgRole | null> = [null, ...ORG_ROLES];
const RELS: ReadonlyArray<Relationship> = [
  "owner",
  "assignee",
  "member",
  "none",
];
const meta = (_id: string) => ({ _id, _creationTime: 0 });

function fakeActor(
  orgRole: OrgRole | null,
  platformAdmin = false,
  extraPrivileges: ReadonlyArray<string> = [],
): Actor {
  const privileges = [
    ...(platformAdmin ? ["platform.admin"] : []),
    ...extraPrivileges,
  ];
  const profile = {
    ...meta("userProfile:test"),
    userId: "subject-test",
    name: "Test User",
    email: "test@example.test",
    privileges,
    accountStatus: "active",
  } as unknown as Doc<"userProfile">;
  const membership = orgRole
    ? ({
        ...meta("memberships:test"),
        organizationId: "organizations:test",
        userProfileId: profile._id,
        role: orgRole,
        status: "active",
      } as unknown as Doc<"memberships">)
    : null;
  const organization = orgRole
    ? ({
        ...meta("organizations:test"),
        name: "Test Org",
        slug: "test-org",
        timeZone: "UTC",
        currency: "PHP",
        status: "active",
      } as unknown as Doc<"organizations">)
    : null;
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

function expectGates(
  actor: Actor,
  staff: boolean,
  admin: boolean,
  label?: string,
) {
  expect(actorIsStaffTier(actor), label).toBe(staff);
  expect(actorCanViewEmails(actor), label).toBe(staff);
  expect(actorIsOrgAdmin(actor), label).toBe(admin);
  if (staff) expect(() => requireStaffTier(actor), label).not.toThrow();
  else
    expect(() => requireStaffTier(actor), label).toThrow(
      "Forbidden: insufficient-role",
    );
  if (admin) expect(() => requireOrgAdmin(actor), label).not.toThrow();
  else
    expect(() => requireOrgAdmin(actor), label).toThrow(
      "Forbidden: insufficient-role",
    );
}

describe("shared policy role predicates", () => {
  test("isStaffRole / isStaffTierRole / isAdminRole / isOwnerRole", () => {
    const expectedRoles: Record<OrgRole, [boolean, boolean, boolean]> = {
      owner: [true, true, true],
      admin: [true, true, false],
      staff: [true, false, false],
      member: [false, false, false],
    };
    for (const role of ORG_ROLES) {
      const [staff, admin, owner] = expectedRoles[role];
      expect(isStaffRole(role), role).toBe(staff);
      expect(isStaffTierRole(role), role).toBe(staff);
      expect(isAdminRole(role), role).toBe(admin);
      expect(isOwnerRole(role), role).toBe(owner);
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
        for (const rel of RELS) {
          for (const action of POLICY_ACTIONS) {
            checked++;
            const expectedAllowed = evaluatePolicy(
              {
                actorStatus: "active",
                orgRole,
                relationship: rel,
                platformAdmin,
              },
              action,
            ).allowed;
            expect(
              actorCan(actor, action, rel),
              `${String(orgRole)}/${platformAdmin}/${rel}/${action}`,
            ).toBe(expectedAllowed);
          }
        }
        for (const action of POLICY_ACTIONS)
          expect(actorCan(actor, action)).toBe(actorCan(actor, action, "none"));
      }
    }
    expect(checked).toBe(
      ROLES.length * 2 * RELS.length * POLICY_ACTIONS.length,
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

    const legacyAdmin = {
      ...fakeActor("member", true),
      effectiveOrgRole: undefined,
      platformAdmin: undefined,
    } as unknown as Actor;
    expect(actorIsPlatformAdmin(legacyAdmin)).toBe(true);
    expect(actorCan(legacyAdmin, "webhooks.manage")).toBe(true);
    expect(() => requirePolicy(legacyAdmin, "org.update")).not.toThrow();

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
    expect(() => requirePolicy(owner, "org.update")).not.toThrow();
    expect(() =>
      requirePolicy(fakeActor("member", true), "webhooks.manage"),
    ).not.toThrow();
    expect(() => requirePolicy(member, "booking.read", "owner")).not.toThrow();
    expect(() =>
      requirePolicy(member, "booking.manage", "owner"),
    ).not.toThrow();
    expect(() =>
      requirePolicy(member, "chat.participate", "member"),
    ).not.toThrow();

    for (const [actor, action, rel, reason] of [
      [member, "org.update", undefined, "Forbidden: insufficient-role"],
      [
        fakeActor("staff"),
        "org.archive",
        undefined,
        "Forbidden: insufficient-role",
      ],
      [member, "booking.read", "none", "Forbidden: not-owner-or-assignee"],
      [
        member,
        "booking.manage",
        "assignee",
        "Forbidden: not-owner-or-assignee",
      ],
      [member, "chat.participate", "none", "Forbidden: not-a-room-member"],
      [fakeActor(null), "org.read", undefined, "Forbidden: not-a-member"],
      [fakeActor(null, true), "org.read", undefined, "Forbidden: not-a-member"],
    ] as const) {
      expect(() => requirePolicy(actor, action, rel)).toThrow(reason);
    }

    for (const orgRole of ROLES) {
      for (const platformAdmin of [false, true]) {
        const actor = fakeActor(orgRole, platformAdmin);
        for (const action of POLICY_ACTIONS) {
          if (actorCan(actor, action)) {
            expect(() => requirePolicy(actor, action)).not.toThrow();
            continue;
          }
          const dec = evaluatePolicy(
            {
              actorStatus: "active",
              orgRole,
              relationship: "none",
              platformAdmin,
            },
            action,
          );
          expect(dec.allowed).toBe(false);
          expect(() => requirePolicy(actor, action)).toThrow(
            `Forbidden: ${dec.reason}`,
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
        ).toEqual({
          allowed: false,
          reason: actorStatus,
        });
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

    const creator = fakeActor("member", false, ["org.create"]);
    expect(actorIsOwner(creator)).toBe(false);
    expect(actorIsPlatformAdmin(creator)).toBe(false);
    expect(actorHasPlatformPrivilege(creator, "org.create")).toBe(true);
    expect(actorHasPlatformPrivilege(creator, "platform.admin")).toBe(false);

    const adminMember = fakeActor("member", true);
    expect(actorHasPlatformPrivilege(adminMember, "org.create")).toBe(true);
    expect(actorIsOwner(adminMember)).toBe(false);
    expect(actorIsPlatformAdmin(adminMember)).toBe(true);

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
    const kinds: Record<OrgRole, ReturnType<typeof orgActorKindForRole>> = {
      owner: "owner",
      admin: "admin",
      staff: "staff",
      member: "participant",
    };
    expect(orgActorKindForRole(null)).toBe("participant");
    for (const role of ORG_ROLES) {
      expect(orgActorKindForRole(role), role).toBe(kinds[role]);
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
    for (const [role, platformAdmin, staff, admin] of [
      [null, false, false, false],
      [null, true, false, false],
      ["member", false, false, false],
      ["member", true, true, true],
      ["staff", false, true, false],
      ["staff", true, true, true],
      ["admin", false, true, true],
      ["admin", true, true, true],
      ["owner", false, true, true],
      ["owner", true, true, true],
    ] as const) {
      const actor = fakeActor(role, platformAdmin);
      expectGates(actor, staff, admin, `${String(role)}/${platformAdmin}`);
      expect(actorIsStaffTier(actor)).toBe(actorCan(actor, "session.manage"));
      expect(actorIsOrgAdmin(actor)).toBe(actorCan(actor, "org.update"));
    }
    expectGates(fakeActor("member", false, ["org.create"]), false, false);
  });
});

const getProf = (a: TestActor | TestSetup["t"], oId?: OId) =>
  a.query(
    api.identity.profiles.getMyProfile,
    oId ? { organizationId: oId } : {},
  );
const updProf = (a: TestActor | TestSetup["t"], oId?: OId) =>
  a.mutation(
    api.identity.profiles.updateMyProfile,
    oId ? { organizationId: oId } : {},
  );
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
]);
const trackAction = async (
  ctx: TestSetup,
  a: TestActor | TestSetup["t"],
  name: string,
  oId?: OId,
) => {
  const storageId = await storeBlob(ctx, PNG_BYTES, "image/png");
  return await a.action(api.filesGateway.files.trackUpload, {
    ...(oId ? { organizationId: oId } : {}),
    upload: storageId,
    originalName: `${name}.png`,
    type: "image/png",
    size: PNG_BYTES.byteLength,
  });
};
const getOrg = (a: TestActor, oId: OId) =>
  a.query(api.identity.organizations.getOrganization, { organizationId: oId });
const makeOrg = async (ctx: TestSetup, name: string, slug: string) =>
  (
    await ctx.tMaker.mutation(api.identity.organizations.createOrganization, {
      name,
      slug,
    })
  ).organizationId;

describe("convex-test authz wrappers populate enriched actor fields", () => {
  test("loadActor resolves effectiveOrgRole/platformAdmin and rejects anon/suspended callers", async () => {
    const ctx = await setupUsers();
    const orgId = await makeOrg(ctx, "Authz Core Lab", "authz-core-lab");

    const makerActor = await ctx.tMaker.run((c) => loadActor(c, orgId));
    expect(makerActor.user.subject).toBe(ctx.makerAuthId);
    expect(makerActor.profile._id).toBe(ctx.makerId);
    expect(makerActor.membership).toMatchObject({
      organizationId: orgId,
      role: "owner",
      status: "active",
    });
    expect(makerActor.organization).toMatchObject({
      _id: orgId,
      status: "active",
    });
    expect(makerActor).toMatchObject({
      orgRole: "owner",
      effectiveOrgRole: "owner",
      platformAdmin: false,
    });
    expect(actorIsPlatformAdmin(makerActor)).toBe(false);
    expectGates(makerActor, true, true);

    const defActor = await ctx.tMaker.run((c) => loadActor(c));
    expect(defActor.organization?._id).toBe(orgId);
    expect(defActor).toMatchObject({
      effectiveOrgRole: "owner",
      platformAdmin: false,
    });

    await ctx.t.run((c) =>
      c.db.insert("memberships", {
        organizationId: orgId,
        userProfileId: ctx.aeraId,
        role: "member",
        status: "active",
      }),
    );
    const aeraActor = await ctx.tAera.run((c) => loadActor(c, orgId));
    expect(aeraActor).toMatchObject({
      orgRole: "member",
      effectiveOrgRole: "member",
      platformAdmin: true,
    });
    expect(actorIsPlatformAdmin(aeraActor)).toBe(true);
    expectGates(aeraActor, true, true);
    expect(() => requirePolicy(aeraActor, "webhooks.manage")).not.toThrow();

    expect((await getProf(ctx.tMaker)).orgRole).toBe("owner");
    expect((await getProf(ctx.tAera)).orgRole).toBe("member");

    const harleyActor = await ctx.tHarley.run((c) => loadActor(c));
    expect(harleyActor).toMatchObject({
      membership: null,
      organization: null,
      orgRole: null,
      effectiveOrgRole: null,
      platformAdmin: false,
    });
    expect(actorIsStaffTier(harleyActor)).toBe(false);

    await expect(ctx.t.run((c) => loadActor(c))).rejects.toThrow(
      /Unauthenticated/,
    );
    await expect(updProf(ctx.t)).rejects.toThrow(/Unauthenticated/);
    await expect(trackAction(ctx, ctx.t, "unauth")).rejects.toThrow(
      /Unauthenticated/,
    );

    await ctx.t.run((c) =>
      c.db.patch("userProfile", ctx.aeraId, { accountStatus: "suspended" }),
    );
    await expect(ctx.tAera.run((c) => loadActor(c))).rejects.toThrow(
      /Account suspended/,
    );
    await expect(getProf(ctx.tAera)).rejects.toThrow(/Account suspended/);
    await expect(updProf(ctx.tAera)).rejects.toThrow(/Account suspended/);
    await expect(trackAction(ctx, ctx.tAera, "susp")).rejects.toThrow(
      /Account suspended/,
    );

    await ctx.t.run((c) =>
      c.db.patch("userProfile", ctx.makerId, {
        accountStatus: "suspended",
        banExpiresAt: Date.now() - 60_000,
      }),
    );
    expect(await ctx.tMaker.run((c) => loadActor(c, orgId))).toMatchObject({
      effectiveOrgRole: "owner",
      platformAdmin: false,
    });
  });
});

describe("convex-test authz wrapper parity", () => {
  const expectAllReject = async (
    ctx: TestSetup,
    actor: TestActor,
    orgId: OId,
    pat: RegExp,
    name = "reject",
  ) => {
    await expect(getProf(actor, orgId)).rejects.toThrow(pat);
    await expect(updProf(actor, orgId)).rejects.toThrow(pat);
    await expect(trackAction(ctx, actor, name, orgId)).rejects.toThrow(pat);
  };

  const expectActionOk = (
    ctx: TestSetup,
    actor: TestActor,
    name: string,
    orgId?: OId,
  ) =>
    expect(trackAction(ctx, actor, name, orgId)).resolves.toMatchObject({
      fileId: expect.any(String),
    });

  test("query/mutation/action share org and membership resolution semantics", async () => {
    const ctx = await setupUsers();
    const activeOrg = await makeOrg(ctx, "Parity Active", "parity-active");
    const suspOrg = await makeOrg(ctx, "Parity Suspended", "parity-suspended");
    const archOrg = await makeOrg(ctx, "Parity Archived", "parity-archived");
    await ctx.t.run((c) =>
      c.db.patch("organizations", archOrg, { status: "archived" }),
    );

    await expectAllReject(
      ctx,
      ctx.tHarley,
      activeOrg,
      /Not a member of this organization/,
    );
    await expectAllReject(
      ctx,
      ctx.tAera,
      activeOrg,
      /Not a member of this organization/,
    );

    for (const [orgId, role, status] of [
      [archOrg, "staff", "active"],
      [suspOrg, "admin", "suspended"],
      [activeOrg, "member", "active"],
    ] as const) {
      await ctx.t.run((c) =>
        c.db.insert("memberships", {
          organizationId: orgId,
          userProfileId: ctx.harleyId,
          role,
          status,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    await expectAllReject(ctx, ctx.tHarley, archOrg, /Organization archived/);
    await expectAllReject(ctx, ctx.tHarley, suspOrg, /Account suspended/);

    for (const [orgArg, label] of [
      [undefined, "default-org-parity"],
      [activeOrg, "explicit-org-parity"],
    ] as const) {
      const profile = await getProf(ctx.tHarley, orgArg);
      expect(profile.organization?._id).toBe(activeOrg);
      if (!orgArg)
        expect(profile).toMatchObject({
          defaultOrganizationId: activeOrg,
          orgRole: "member",
        });
      await expect(updProf(ctx.tHarley, orgArg)).resolves.toBeNull();
      await expectActionOk(ctx, ctx.tHarley, label, orgArg);
    }
  });

  test("banExpiresAt === now boundary and authzAction suspension/org parity", async () => {
    const ctx = await setupUsers();
    const org = await makeOrg(ctx, "Parity Ban", "parity-ban");
    const fixedNow = Date.now() + 3_600_000;

    await expect(trackAction(ctx, ctx.t, "anon", org)).rejects.toThrow(
      /Unauthenticated call/,
    );

    await ctx.t.run((c) =>
      c.db.patch("userProfile", ctx.makerId, {
        accountStatus: "suspended",
        banReason: "temp",
        banExpiresAt: fixedNow,
      }),
    );
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(fixedNow - 1);
    try {
      await expect(getOrg(ctx.tMaker, org)).rejects.toThrow(
        /Account suspended/,
      );
      await expect(updProf(ctx.tMaker, org)).rejects.toThrow(
        /Account suspended/,
      );
      await expect(
        trackAction(ctx, ctx.tMaker, "still-banned", org),
      ).rejects.toThrow(/Account suspended/);

      nowSpy.mockReturnValue(fixedNow);
      await expect(getOrg(ctx.tMaker, org)).resolves.toMatchObject({
        _id: org,
      });
      await expect(updProf(ctx.tMaker, org)).resolves.toBeNull();
      await expectActionOk(ctx, ctx.tMaker, "boundary-lifted", org);
    } finally {
      nowSpy.mockRestore();
    }

    const expCtx = await setupUsers();
    const expOrg = await makeOrg(expCtx, "Parity Expired", "parity-expired");
    await expCtx.t.run((c) =>
      c.db.patch("userProfile", expCtx.makerId, {
        accountStatus: "suspended",
        banReason: "expired",
        banExpiresAt: Date.now() - 1_000,
      }),
    );
    await expectActionOk(expCtx, expCtx.tMaker, "expired-ban-lifted", expOrg);
  });

  test("wrapper rate limits run after actor/org resolution (invalid org does not consume quota)", async () => {
    const ctx = await setupUsers();
    const activeOrg = await makeOrg(
      ctx,
      "Rate Order Active",
      "rate-order-active",
    );
    const archivedOrg = await makeOrg(
      ctx,
      "Rate Order Archived",
      "rate-order-archived",
    );
    await ctx.t.run((c) =>
      c.db.patch("organizations", archivedOrg, { status: "archived" }),
    );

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
