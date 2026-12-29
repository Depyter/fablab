import { convexTest } from "convex-test";
import { describe, expect, test, vi } from "vitest";
import { api, components, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import type { MutationCtx } from "../convex/_generated/server";
import { createAuthOptions, createAuthSchemaOptions } from "../convex/auth";
import betterAuthSchema from "../convex/betterAuth/schema";
import {
  BAN_LIFT_RETRY_DELAY_MS,
  liftExpiredBan,
  MAX_BAN_LIFT_ATTEMPTS,
  MAX_PLATFORM_ADMIN_ROWS,
} from "../convex/identity/service/profiles";
import { MAX_DATE_MS } from "../convex/lib/invariants";
import schema from "../convex/schema";
import {
  flushScheduledFunctions,
  resolveTestSubject,
  setupUsers,
  withFakeClock,
} from "./helper";
import { withEnv } from "./testEnv";

const betterAuthModules = import.meta.glob(
  "../convex/betterAuth/**/*.{ts,tsx}",
);

async function profileIdBySubject(
  t: Awaited<ReturnType<typeof setupUsers>>["t"],
  subject: string,
): Promise<Id<"userProfile">> {
  const id = await t.run(async (ctx) => {
    const profile = await ctx.db
      .query("userProfile")
      .withIndex("by_userId", (q) =>
        q.eq("userId", resolveTestSubject(t, subject)),
      )
      .first();
    return profile?._id;
  });
  if (!id) throw new Error(`no profile for subject ${subject}`);
  return id;
}

type TestConvex = Awaited<ReturnType<typeof setupUsers>>["t"];

async function createBetterAuthUser(
  t: TestConvex,
  data: {
    name: string;
    email: string;
    emailVerified?: boolean;
    role?: string;
  },
): Promise<string> {
  return await t.run(async (ctx) => {
    const user = await ctx.runMutation(components.betterAuth.adapter.create, {
      input: {
        model: "user",
        data: {
          name: data.name,
          email: data.email,
          emailVerified: data.emailVerified ?? true,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          ...(data.role ? { role: data.role } : {}),
        },
      },
    });
    return (user as { _id: string })._id;
  });
}

async function bindSetupUser(
  t: TestConvex,
  subject: string,
  name: string,
  _email: string,
): Promise<ReturnType<TestConvex["withIdentity"]>> {
  return t.withIdentity({
    subject: resolveTestSubject(t, subject),
    name,
  });
}

async function getBetterAuthUser(t: TestConvex, id: string) {
  return await t.run(async (ctx) => {
    const user = await ctx.runQuery(components.betterAuth.adapter.findOne, {
      model: "user",
      where: [{ field: "_id", value: id }],
    });
    return user as {
      _id: string;
      name?: string;
      role?: string | null;
      banned?: boolean | null;
      banReason?: string | null;
      banExpires?: number | null;
    } | null;
  });
}

async function updateBetterAuthUser(
  t: TestConvex,
  id: string,
  update: Record<string, unknown>,
) {
  await t.run(async (ctx) => {
    await ctx.runMutation(components.betterAuth.adapter.updateOne, {
      input: {
        model: "user",
        where: [{ field: "_id", value: id }],
        update,
      },
    });
  });
}

async function createBetterAuthSession(
  t: TestConvex,
  userId: string,
  token: string,
) {
  await t.run(async (ctx) => {
    await ctx.runMutation(components.betterAuth.adapter.create, {
      input: {
        model: "session",
        data: {
          userId,
          token,
          expiresAt: Date.now() + 3600_000,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      },
    });
  });
}

async function countBetterAuthSessions(
  t: TestConvex,
  userId: string,
): Promise<number> {
  return await t.run(async (ctx) => {
    const result = await ctx.runQuery(components.betterAuth.adapter.findMany, {
      model: "session",
      where: [{ field: "userId", value: userId }],
      paginationOpts: { cursor: null, numItems: 100 },
    });
    return (result as { page: unknown[] }).page.length;
  });
}

async function insertProfileForSubject(
  t: TestConvex,
  data: {
    userId: string;
    name: string;
    email: string;
    privileges?: Array<"platform.admin" | "org.create">;
  },
): Promise<Id<"userProfile">> {
  return await t.run(async (ctx) => {
    const privileges = data.privileges ?? [];
    return await ctx.db.insert("userProfile", {
      userId: data.userId,
      name: data.name,
      email: data.email,
      privileges,
      platformAdmin: privileges.includes("platform.admin"),
      accountStatus: "active",
    });
  });
}

describe("Phase 1 identity: organizations, memberships, suspension", () => {
  test("org creation is privilege-gated; slug uniqueness enforced", async () => {
    const { tHarley, tMaker } = await setupUsers();

    await expect(
      tHarley.mutation(api.identity.organizations.createOrganization, {
        name: "Harley Org",
      }),
    ).rejects.toThrow(/org.create/);

    const { organizationId } = await tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name: "Maker Lab" },
    );
    expect(organizationId).toBeDefined();

    await expect(
      tMaker.mutation(api.identity.organizations.createOrganization, {
        name: "Maker Lab",
      }),
    ).rejects.toThrow(/slug already taken/);

    const mine = await tMaker.query(
      api.identity.organizations.listMyOrganizations,
      {},
    );
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ slug: "maker-lab", role: "owner" });
  });

  test("invite -> accept -> staff permissions; owner manages org", async () => {
    const { t, tMaker } = await setupUsers();
    const tHarley = await bindSetupUser(
      t,
      "1",
      "Harley",
      "delivered+harley@resend.dev",
    );
    const { organizationId } = await tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name: "Invite Lab" },
    );

    const { invitationId } = await tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId,
        email: "delivered+harley@resend.dev",
        role: "staff",
      },
    );
    const accepted = await tHarley.mutation(
      api.identity.memberships.acceptInvitation,
      { invitationId },
    );
    expect(accepted.alreadyMember).toBe(false);

    const harleyOrgs = await tHarley.query(
      api.identity.organizations.listMyOrganizations,
      {},
    );
    expect(harleyOrgs[0]?.role).toBe("staff");

    // Staff cannot update the organization; owner can.
    await expect(
      tHarley.mutation(api.identity.organizations.updateOrganization, {
        organizationId,
        name: "Hijacked",
      }),
    ).rejects.toThrow(/Forbidden/);
    await tMaker.mutation(api.identity.organizations.updateOrganization, {
      organizationId,
      name: "Renamed Lab",
    });
    const org = await tMaker.query(api.identity.organizations.getOrganization, {
      organizationId,
    });
    expect(org.name).toBe("Renamed Lab");

    const members = await tMaker.query(api.identity.memberships.listMembers, {
      organizationId,
    });
    expect(members).toHaveLength(2);
    expect(members.some((m) => m.email === "delivered+harley@resend.dev")).toBe(
      true,
    );

    const myProfile = await tHarley.query(
      api.identity.profiles.getMyProfile,
      {},
    );
    expect(myProfile.memberships).toHaveLength(1);
    expect(myProfile.memberships[0]?.organizationName).toBe("Renamed Lab");
  });

  test("last-owner guards on demote and remove", async () => {
    const { t, tMaker } = await setupUsers();
    const tHarley = await bindSetupUser(
      t,
      "1",
      "Harley",
      "delivered+harley@resend.dev",
    );
    const { organizationId } = await tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name: "Guard Lab" },
    );
    const { invitationId } = await tMaker.mutation(
      api.identity.memberships.inviteMember,
      { organizationId, email: "delivered+harley@resend.dev", role: "member" },
    );
    await tHarley.mutation(api.identity.memberships.acceptInvitation, {
      invitationId,
    });

    const members = await tMaker.query(api.identity.memberships.listMembers, {
      organizationId,
    });
    const ownerMembership = members.find((m) => m.role === "owner");
    const memberMembership = members.find((m) => m.role === "member");
    if (!ownerMembership || !memberMembership)
      throw new Error("memberships missing");

    await expect(
      tMaker.mutation(api.identity.memberships.updateMemberRole, {
        organizationId,
        membershipId: ownerMembership.membershipId,
        role: "member",
      }),
    ).rejects.toThrow(/last owner/);

    // Promote member to owner; now the original owner can be demoted by the new owner.
    await tMaker.mutation(api.identity.memberships.updateMemberRole, {
      organizationId,
      membershipId: memberMembership.membershipId,
      role: "owner",
    });
    await tHarley.mutation(api.identity.memberships.updateMemberRole, {
      organizationId,
      membershipId: ownerMembership.membershipId,
      role: "member",
    });
    const after = await tHarley.query(api.identity.memberships.listMembers, {
      organizationId,
    });
    expect(after.find((m) => m.role === "owner")?.email).toBe(
      "delivered+harley@resend.dev",
    );
  });

  test("global suspension blocks everything; expired suspension lifts", async () => {
    const { t, tMaker, makerId } = await setupUsers();
    await tMaker.mutation(api.identity.organizations.createOrganization, {
      name: "Suspend Lab",
    });

    await t.mutation(internal.identity.profiles.setProfileBanState, {
      profileId: makerId,
      suspended: true,
      reason: "abuse",
    });
    await expect(
      tMaker.query(api.identity.organizations.listMyOrganizations, {}),
    ).rejects.toThrow(/suspended/);

    await t.mutation(internal.identity.profiles.setProfileBanState, {
      profileId: makerId,
      suspended: true,
      expiresAt: Date.now() - 1000,
    });
    const orgs = await tMaker.query(
      api.identity.organizations.listMyOrganizations,
      {},
    );
    expect(orgs).toHaveLength(1);
  });

  test("org-scoped member suspension blocks org access only", async () => {
    const { t, tMaker } = await setupUsers();
    const tHarley = await bindSetupUser(
      t,
      "1",
      "Harley",
      "delivered+harley@resend.dev",
    );
    const { organizationId } = await tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name: "Member Suspend Lab" },
    );
    const { invitationId } = await tMaker.mutation(
      api.identity.memberships.inviteMember,
      { organizationId, email: "delivered+harley@resend.dev", role: "member" },
    );
    await tHarley.mutation(api.identity.memberships.acceptInvitation, {
      invitationId,
    });
    const members = await tMaker.query(api.identity.memberships.listMembers, {
      organizationId,
    });
    const harleyMembership = members.find((m) => m.role === "member");
    if (!harleyMembership) throw new Error("harley membership missing");

    await tMaker.mutation(api.identity.memberships.suspendMember, {
      organizationId,
      membershipId: harleyMembership.membershipId,
    });
    await expect(
      tHarley.query(api.identity.organizations.getOrganization, {
        organizationId,
      }),
    ).rejects.toThrow(/suspended/);
    // Still authenticated globally:
    const mine = await tHarley.query(
      api.identity.organizations.listMyOrganizations,
      {},
    );
    expect(mine).toHaveLength(1);

    await tMaker.mutation(api.identity.memberships.unsuspendMember, {
      organizationId,
      membershipId: harleyMembership.membershipId,
    });
    const org = await tHarley.query(
      api.identity.organizations.getOrganization,
      {
        organizationId,
      },
    );
    expect(org._id).toBe(organizationId);
  });

  test("profile upsert is idempotent; platform ban guards and syncs state", async () => {
    const { t, tAera, makerId } = await setupUsers();

    const first = await t.mutation(
      internal.identity.profiles.upsertProfileFromAuthUser,
      {
        authUserId: "99",
        name: "New User",
        email: "new@example.com",
      },
    );
    const second = await t.mutation(
      internal.identity.profiles.upsertProfileFromAuthUser,
      {
        authUserId: "99",
        name: "Renamed User",
        email: "new@example.com",
      },
    );
    expect(second).toBe(first);
    const count = await t.run(async (ctx) => {
      const rows = await ctx.db
        .query("userProfile")
        .withIndex("by_userId", (q) => q.eq("userId", "99"))
        .collect();
      return rows.length;
    });
    expect(count).toBe(1);

    const adminId = await profileIdBySubject(t, "2");
    await expect(
      tAera.mutation(api.identity.profiles.requestBanUser, {
        profileId: adminId,
      }),
    ).rejects.toThrow(/yourself/);

    await tAera.mutation(api.identity.profiles.requestBanUser, {
      profileId: makerId,
      reason: "testing",
    });
    await flushScheduledFunctions(t);
    const banned = await t.run(async (ctx) => ctx.db.get(makerId));
    expect(banned?.accountStatus).toBe("suspended");
    expect(banned?.banReason).toBe("testing");

    await tAera.mutation(api.identity.profiles.requestUnbanUser, {
      profileId: makerId,
    });
    const restored = await t.run(async (ctx) => ctx.db.get(makerId));
    expect(restored?.accountStatus).toBe("active");
  });

  test("archive by non-owner denied; archived org inaccessible", async () => {
    const { tAera, tMaker } = await setupUsers();
    const { organizationId } = await tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name: "Archive Lab" },
    );

    await expect(
      tAera.mutation(api.identity.organizations.updateOrganization, {
        organizationId,
        name: "Nope",
      }),
    ).rejects.toThrow(/Not a member/);

    await tMaker.mutation(api.identity.organizations.archiveOrganization, {
      organizationId,
    });
    await expect(
      tMaker.query(api.identity.organizations.getOrganization, {
        organizationId,
      }),
    ).rejects.toThrow(/archived/);
  });

  test("archive expires pending invitations in the same mutation", async () => {
    const { t, tMaker } = await setupUsers();
    const { organizationId } = await tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name: "Archive Invites Lab" },
    );
    const { invitationId } = await tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId,
        email: "pending@example.com",
        role: "member",
      },
    );
    await tMaker.mutation(api.identity.organizations.archiveOrganization, {
      organizationId,
    });
    const invitation = await t.run((ctx) =>
      ctx.db.get("invitations", invitationId),
    );
    expect(invitation?.status).toBe("expired");
  });
});

describe("Phase 1 review regressions", () => {
  test("ban/unban mirrors via adapter, revokes sessions, and auth updates never clear suspension", async () => {
    const { t, tAera, makerId, makerAuthId } = await setupUsers();
    const baId = await createBetterAuthUser(t, {
      name: "Ban Target",
      email: "ban-target@example.com",
    });
    const targetId = await insertProfileForSubject(t, {
      userId: baId,
      name: "Ban Target",
      email: "ban-target@example.com",
    });
    await createBetterAuthSession(t, baId, "session-1");
    await createBetterAuthSession(t, baId, "session-2");
    expect(await countBetterAuthSessions(t, baId)).toBe(2);

    await tAera.mutation(api.identity.profiles.requestBanUser, {
      profileId: targetId,
      reason: "spam",
      expiresInSeconds: 3600,
    });
    const bannedProfile = await t.run((ctx) =>
      ctx.db.get("userProfile", targetId),
    );
    expect(bannedProfile?.accountStatus).toBe("suspended");
    expect(bannedProfile?.banReason).toBe("spam");
    expect(bannedProfile?.banExpiresAt).toBeGreaterThan(Date.now());
    const bannedAuthUser = await getBetterAuthUser(t, baId);
    expect(bannedAuthUser?.banned).toBe(true);
    expect(bannedAuthUser?.banReason).toBe("spam");
    expect(bannedAuthUser?.banExpires).toBe(bannedProfile?.banExpiresAt);
    expect(await countBetterAuthSessions(t, baId)).toBe(0);

    // Permanent re-ban clears the earlier expiry in both stores.
    await tAera.mutation(api.identity.profiles.requestBanUser, {
      profileId: targetId,
      reason: "permanent",
    });
    const permanentProfile = await t.run((ctx) =>
      ctx.db.get("userProfile", targetId),
    );
    expect(permanentProfile?.banExpiresAt).toBeUndefined();
    const permanentAuthUser = await getBetterAuthUser(t, baId);
    expect(permanentAuthUser?.banExpires).toBeNull();
    expect(permanentAuthUser?.banReason).toBe("permanent");

    await tAera.mutation(api.identity.profiles.requestUnbanUser, {
      profileId: targetId,
    });
    const restoredProfile = await t.run((ctx) =>
      ctx.db.get("userProfile", targetId),
    );
    expect(restoredProfile?.accountStatus).toBe("active");
    const restoredAuthUser = await getBetterAuthUser(t, baId);
    expect(restoredAuthUser?.banned).toBe(false);
    expect(restoredAuthUser?.banReason).toBeNull();
    expect(restoredAuthUser?.banExpires).toBeNull();

    // Second unban is a no-op (no extra audit row).
    const unbanAuditsBefore = await t.run(async (ctx) => {
      const rows = await ctx.db.query("auditEvents").collect();
      return rows.filter(
        (r) => r.action === "profile.unban" && r.targetId === targetId,
      ).length;
    });
    await tAera.mutation(api.identity.profiles.requestUnbanUser, {
      profileId: targetId,
    });
    const unbanAuditsAfter = await t.run(async (ctx) => {
      const rows = await ctx.db.query("auditEvents").collect();
      return rows.filter(
        (r) => r.action === "profile.unban" && r.targetId === targetId,
      ).length;
    });
    expect(unbanAuditsAfter).toBe(unbanAuditsBefore);

    // Invalid expiry values are rejected.
    await expect(
      tAera.mutation(api.identity.profiles.requestBanUser, {
        profileId: makerId,
        expiresInSeconds: 0,
      }),
    ).rejects.toThrow(/positive integer/);
    await expect(
      tAera.mutation(api.identity.profiles.requestBanUser, {
        profileId: makerId,
        expiresInSeconds: -5,
      }),
    ).rejects.toThrow(/positive integer/);
    await expect(
      tAera.mutation(api.identity.profiles.requestBanUser, {
        profileId: makerId,
        expiresInSeconds: 1.5,
      }),
    ).rejects.toThrow(/positive integer/);

    // Local suspension is authoritative: unrelated BA update (banned:false)
    // cannot clear it, and banned:true with null expiry means permanent.
    const futureExpiry = Date.now() + 60_000;
    await t.mutation(internal.identity.profiles.setProfileBanState, {
      profileId: makerId,
      suspended: true,
      reason: "local",
      expiresAt: futureExpiry,
    });
    await t.mutation(internal.identity.profiles.syncProfileFromAuthUpdate, {
      authUserId: makerAuthId,
      name: "Maker",
      email: "delivered+maker@resend.dev",
      banned: false,
    });
    const stillSuspended = await t.run((ctx) =>
      ctx.db.get("userProfile", makerId),
    );
    expect(stillSuspended?.accountStatus).toBe("suspended");
    expect(stillSuspended?.banReason).toBe("local");
    expect(stillSuspended?.banExpiresAt).toBe(futureExpiry);

    await t.mutation(internal.identity.profiles.syncProfileFromAuthUpdate, {
      authUserId: makerAuthId,
      name: "Maker",
      email: "delivered+maker@resend.dev",
      banned: true,
      banReason: "ba ban",
      banExpiresAt: null,
    });
    const baBanSynced = await t.run((ctx) =>
      ctx.db.get("userProfile", makerId),
    );
    expect(baBanSynced?.accountStatus).toBe("suspended");
    expect(baBanSynced?.banReason).toBe("ba ban");
    expect(baBanSynced?.banExpiresAt).toBeUndefined();

    // Deleted-account tombstone cannot be unbanned.
    await t.mutation(internal.identity.profiles.suspendProfileOnAuthDelete, {
      authUserId: makerAuthId,
    });
    await expect(
      tAera.mutation(api.identity.profiles.requestUnbanUser, {
        profileId: makerId,
      }),
    ).rejects.toThrow(/deleted account/);
  });

  test("effective owner guards count active unsuspended profiles; unsuspend owner admin denied; platform admin overrides", async () => {
    const { t, tAera, tMaker, makerId } = await setupUsers();
    const harleyId = await profileIdBySubject(t, "1");
    const tHarley = await bindSetupUser(
      t,
      "1",
      "Harley",
      "delivered+harley@resend.dev",
    );
    const { organizationId } = await tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name: "Owner Guard Lab" },
    );
    const { invitationId } = await tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId,
        email: "delivered+harley@resend.dev",
        role: "member",
      },
    );
    await tHarley.mutation(api.identity.memberships.acceptInvitation, {
      invitationId,
    });
    let members = await tMaker.query(api.identity.memberships.listMembers, {
      organizationId,
    });
    const makerMembership = members.find((m) => m.userProfileId === makerId);
    const harleyMembership = members.find((m) => m.userProfileId === harleyId);
    if (!makerMembership || !harleyMembership) {
      throw new Error("memberships missing");
    }
    await tMaker.mutation(api.identity.memberships.updateMemberRole, {
      organizationId,
      membershipId: harleyMembership.membershipId,
      role: "owner",
    });

    // Suspended profile owner is not an effective owner.
    await t.mutation(internal.identity.profiles.setProfileBanState, {
      profileId: harleyId,
      suspended: true,
      reason: "owner guard",
    });
    await expect(
      tMaker.mutation(api.identity.memberships.updateMemberRole, {
        organizationId,
        membershipId: makerMembership.membershipId,
        role: "member",
      }),
    ).rejects.toThrow(/last owner/);
    await t.mutation(internal.identity.profiles.setProfileBanState, {
      profileId: harleyId,
      suspended: false,
    });

    // Suspended membership owner is also not an effective owner.
    await tMaker.mutation(api.identity.memberships.suspendMember, {
      organizationId,
      membershipId: harleyMembership.membershipId,
    });
    await expect(
      tMaker.mutation(api.identity.memberships.updateMemberRole, {
        organizationId,
        membershipId: makerMembership.membershipId,
        role: "member",
      }),
    ).rejects.toThrow(/last owner/);

    // Org admin cannot unsuspend an owner-role membership.
    const orgAdminId = await insertProfileForSubject(t, {
      userId: "4",
      name: "Org Admin",
      email: "org-admin@example.com",
    });
    await t.run(async (ctx) => {
      await ctx.db.insert("memberships", {
        organizationId,
        userProfileId: orgAdminId,
        role: "admin",
        status: "active",
      });
    });
    const tOrgAdmin = t.withIdentity({ subject: "4", name: "Org Admin" });
    await expect(
      tOrgAdmin.mutation(api.identity.memberships.unsuspendMember, {
        organizationId,
        membershipId: harleyMembership.membershipId,
      }),
    ).rejects.toThrow(/Forbidden/);

    await tMaker.mutation(api.identity.memberships.unsuspendMember, {
      organizationId,
      membershipId: harleyMembership.membershipId,
    });
    // No-op unsuspend on an already active membership does not audit.
    const beforeNoop = await t.run(async (ctx) => {
      const rows = await ctx.db.query("auditEvents").collect();
      return rows.filter(
        (r) =>
          r.action === "member.unsuspended" &&
          r.targetId === harleyMembership.membershipId,
      ).length;
    });
    await tMaker.mutation(api.identity.memberships.unsuspendMember, {
      organizationId,
      membershipId: harleyMembership.membershipId,
    });
    const afterNoop = await t.run(async (ctx) => {
      const rows = await ctx.db.query("auditEvents").collect();
      return rows.filter(
        (r) =>
          r.action === "member.unsuspended" &&
          r.targetId === harleyMembership.membershipId,
      ).length;
    });
    expect(afterNoop).toBe(beforeNoop);

    // Platform admin with org role "member" can do owner-level operations.
    await t.run(async (ctx) => {
      const aeraId = await (async () => {
        const p = await ctx.db
          .query("userProfile")
          .withIndex("by_userId", (q) =>
            q.eq("userId", resolveTestSubject(t, "2")),
          )
          .first();
        return p?._id;
      })();
      if (!aeraId) throw new Error("aera missing");
      await ctx.db.insert("memberships", {
        organizationId,
        userProfileId: aeraId,
        role: "member",
        status: "active",
      });
    });
    await tAera.mutation(api.identity.memberships.updateMemberRole, {
      organizationId,
      membershipId: harleyMembership.membershipId,
      role: "member",
    });
    await tAera.mutation(api.identity.memberships.updateMemberRole, {
      organizationId,
      membershipId: harleyMembership.membershipId,
      role: "owner",
    });
    await tAera.mutation(api.identity.memberships.suspendMember, {
      organizationId,
      membershipId: harleyMembership.membershipId,
    });
    await tAera.mutation(api.identity.memberships.unsuspendMember, {
      organizationId,
      membershipId: harleyMembership.membershipId,
    });
    await tAera.mutation(api.identity.memberships.removeMember, {
      organizationId,
      membershipId: harleyMembership.membershipId,
    });
    members = await tMaker.query(api.identity.memberships.listMembers, {
      organizationId,
    });
    expect(members.some((m) => m.userProfileId === harleyId)).toBe(false);
  });

  test("invitations: exact email match, revoke, expiry leaves pending, email verification enforced", async () => {
    const { t, tMaker } = await setupUsers();
    const tHarley = await bindSetupUser(
      t,
      "1",
      "Harley",
      "delivered+harley@resend.dev",
    );
    const { organizationId } = await tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name: "Invite Review Lab" },
    );
    await expect(
      tMaker.mutation(api.identity.memberships.inviteMember, {
        organizationId,
        email: "foo@bar",
        role: "member",
      }),
    ).rejects.toThrow(/Invalid email/);
    await expect(
      tMaker.mutation(api.identity.memberships.inviteMember, {
        organizationId,
        email: "not-an-email",
        role: "member",
      }),
    ).rejects.toThrow(/Invalid email/);

    const normalized = await tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId,
        email: "  Delivered+Harley@Resend.Dev  ",
        role: "member",
      },
    );
    const stored = await t.run((ctx) =>
      ctx.db.get("invitations", normalized.invitationId),
    );
    expect(stored?.email).toBe("delivered+harley@resend.dev");
    await tHarley.mutation(api.identity.memberships.acceptInvitation, {
      invitationId: normalized.invitationId,
    });

    // Partial email overlap does not trigger the "already a member" check.
    const otherOverlap = await tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId,
        email: "other+harley@resend.dev",
        role: "member",
      },
    );
    await tMaker.mutation(api.identity.memberships.revokeInvitation, {
      organizationId,
      invitationId: otherOverlap.invitationId,
    });
    const revoked = await t.run((ctx) =>
      ctx.db.get("invitations", otherOverlap.invitationId),
    );
    expect(revoked?.status).toBe("revoked");
    await expect(
      tHarley.mutation(api.identity.memberships.acceptInvitation, {
        invitationId: otherOverlap.invitationId,
      }),
    ).rejects.toThrow(/no longer pending/);

    const revokable = await tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId,
        email: "revokable@example.com",
        role: "member",
      },
    );
    await expect(
      tHarley.mutation(api.identity.memberships.revokeInvitation, {
        organizationId,
        invitationId: revokable.invitationId,
      }),
    ).rejects.toThrow(/Forbidden/);
    const { organizationId: otherOrgId } = await tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name: "Other Org" },
    );
    await expect(
      tMaker.mutation(api.identity.memberships.revokeInvitation, {
        organizationId: otherOrgId,
        invitationId: revokable.invitationId,
      }),
    ).rejects.toThrow(/not found in this organization/);

    const expired = await tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId,
        email: "expired@example.com",
        role: "member",
      },
    );
    await t.run(async (ctx) => {
      await ctx.db.patch("invitations", expired.invitationId, {
        expiresAt: Date.now() - 1000,
      });
    });
    await expect(
      tHarley.mutation(api.identity.memberships.acceptInvitation, {
        invitationId: expired.invitationId,
      }),
    ).rejects.toThrow(/expired/);
    const expiredDoc = await t.run((ctx) =>
      ctx.db.get("invitations", expired.invitationId),
    );
    expect(expiredDoc?.status).toBe("pending");

    const unverifiedBaId = await createBetterAuthUser(t, {
      name: "Unverified",
      email: "unverified@example.com",
      emailVerified: false,
    });
    await insertProfileForSubject(t, {
      userId: unverifiedBaId,
      name: "Unverified",
      email: "unverified@example.com",
    });
    const tUnverified = t.withIdentity({
      subject: unverifiedBaId,
      name: "Unverified",
    });
    const unverifiedInvite = await tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId,
        email: "unverified@example.com",
        role: "member",
      },
    );
    await expect(
      tUnverified.mutation(api.identity.memberships.acceptInvitation, {
        invitationId: unverifiedInvite.invitationId,
      }),
    ).rejects.toThrow(/verified/);
    await updateBetterAuthUser(t, unverifiedBaId, { emailVerified: true });
    const accepted = await tUnverified.mutation(
      api.identity.memberships.acceptInvitation,
      { invitationId: unverifiedInvite.invitationId },
    );
    expect(accepted.alreadyMember).toBe(false);
  });

  test("updateMyProfile validates file ownership/flags, syncs name, hides flagged URLs", async () => {
    const { t, tHarley, tMaker, makerId } = await setupUsers();
    const { organizationId } = await tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name: "Profile Pic Lab" },
    );
    const storageId = await t.run((ctx) =>
      ctx.storage.store(new Blob(["pic"], { type: "image/png" })),
    );
    const fileId = await t.run((ctx) =>
      ctx.db.insert("fileRecords", {
        originalName: "pic.png",
        storageId,
        mimeType: "image/png",
        status: "pending",
        moderationStatus: "clean",
        uploadedBy: makerId,
      }),
    );
    // Pending moderation must still be rejected before claiming.
    const pendingStorageId = await t.run((ctx) =>
      ctx.storage.store(new Blob(["pending"], { type: "image/png" })),
    );
    await t.run((ctx) =>
      ctx.db.insert("fileRecords", {
        originalName: "pending.png",
        storageId: pendingStorageId,
        mimeType: "image/png",
        status: "pending",
        moderationStatus: "pending",
        uploadedBy: makerId,
      }),
    );
    await expect(
      tMaker.mutation(api.identity.profiles.updateMyProfile, {
        profilePic: pendingStorageId,
      }),
    ).rejects.toThrow(/moderation pending/);
    await tMaker.mutation(api.identity.profiles.updateMyProfile, {
      profilePic: storageId,
    });
    const claimed = await t.run((ctx) => ctx.db.get("fileRecords", fileId));
    expect(claimed?.status).toBe("claimed");
    expect(claimed?.claimedByType).toBe("userProfile");
    expect(claimed?.claimedById).toBe(makerId);
    const makerAfter = await t.run((ctx) => ctx.db.get("userProfile", makerId));
    expect(makerAfter?.profilePic).toBe(storageId);

    await expect(
      tHarley.mutation(api.identity.profiles.updateMyProfile, {
        profilePic: storageId,
      }),
    ).rejects.toThrow(/File not found/);

    const foreignFlaggedStorageId = await t.run((ctx) =>
      ctx.storage.store(new Blob(["foreign-flagged"], { type: "image/png" })),
    );
    const foreignFlaggedFileId = await t.run((ctx) =>
      ctx.db.insert("fileRecords", {
        originalName: "foreign-flagged.png",
        storageId: foreignFlaggedStorageId,
        mimeType: "image/png",
        status: "pending",
        moderationStatus: "flagged",
        uploadedBy: makerId,
      }),
    );
    // Cross-tenant file oracle regression: passing another user's flagged
    // file returns the exact same generic error as a missing file.
    await expect(
      tHarley.mutation(api.identity.profiles.updateMyProfile, {
        profilePicFileId: foreignFlaggedFileId,
      }),
    ).rejects.toThrow(/File not found/);

    const sharedStorageId = await t.run((ctx) =>
      ctx.storage.store(new Blob(["shared"], { type: "image/png" })),
    );
    await t.run((ctx) =>
      ctx.db.insert("fileRecords", {
        originalName: "shared.png",
        storageId: sharedStorageId,
        mimeType: "image/png",
        status: "claimed",
        moderationStatus: "clean",
        uploadedBy: makerId,
        claimedByType: "project",
        claimedById: "other-project",
      }),
    );
    await expect(
      tMaker.mutation(api.identity.profiles.updateMyProfile, {
        profilePic: sharedStorageId,
      }),
    ).rejects.toThrow(/already been claimed/);

    const flaggedStorageId = await t.run((ctx) =>
      ctx.storage.store(new Blob(["bad"], { type: "image/png" })),
    );
    await t.run(async (ctx) => {
      await ctx.db.insert("fileRecords", {
        originalName: "bad.png",
        storageId: flaggedStorageId,
        mimeType: "image/png",
        status: "pending",
        moderationStatus: "flagged",
        uploadedBy: makerId,
      });
    });
    await expect(
      tMaker.mutation(api.identity.profiles.updateMyProfile, {
        profilePic: flaggedStorageId,
      }),
    ).rejects.toThrow(/flagged/);

    const flaggedStatusStorageId = await t.run((ctx) =>
      ctx.storage.store(new Blob(["bad-status"], { type: "image/png" })),
    );
    await t.run(async (ctx) => {
      await ctx.db.insert("fileRecords", {
        originalName: "bad-status.png",
        storageId: flaggedStatusStorageId,
        mimeType: "image/png",
        status: "flagged",
        moderationStatus: "clean",
        uploadedBy: makerId,
      });
    });
    await expect(
      tMaker.mutation(api.identity.profiles.updateMyProfile, {
        profilePic: flaggedStatusStorageId,
      }),
    ).rejects.toThrow(/flagged/);

    const missingStorageId = await t.run((ctx) =>
      ctx.storage.store(new Blob(["missing"], { type: "image/png" })),
    );
    await expect(
      tMaker.mutation(api.identity.profiles.updateMyProfile, {
        profilePic: missingStorageId,
      }),
    ).rejects.toThrow(/File not found/);

    // Flagged profile picture must not be exposed by getMyProfile/listMembers.
    const gatewayFlaggedStorageId = await t.run((ctx) =>
      ctx.storage.store(new Blob(["gateway-bad"], { type: "image/png" })),
    );
    await t.run(async (ctx) => {
      await ctx.db.insert("fileRecords", {
        storageId: gatewayFlaggedStorageId,
        originalName: "gateway-bad.png",
        mimeType: "image/png",
        status: "flagged",
        moderationStatus: "flagged",
        uploadedBy: makerId,
      });
      await ctx.db.patch("userProfile", makerId, {
        profilePic: gatewayFlaggedStorageId,
      });
    });
    const myProfileGateway = await tMaker.query(
      api.identity.profiles.getMyProfile,
      {},
    );
    expect(myProfileGateway.profilePicUrl).toBeNull();
    expect(myProfileGateway).not.toHaveProperty("profilePic");
    expect(JSON.stringify(myProfileGateway)).not.toContain(
      gatewayFlaggedStorageId,
    );
    const members = await tMaker.query(api.identity.memberships.listMembers, {
      organizationId,
    });
    const makerRow = members.find((m) => m.userProfileId === makerId);
    expect(makerRow?.profilePicUrl).toBeNull();

    // Pending profile pictures also resolve to null and never leak raw ids.
    const pendingPicStorageId = await t.run((ctx) =>
      ctx.storage.store(new Blob(["pending-pic"], { type: "image/png" })),
    );
    await t.run(async (ctx) => {
      await ctx.db.insert("fileRecords", {
        storageId: pendingPicStorageId,
        originalName: "pending-pic.png",
        mimeType: "image/png",
        status: "pending",
        moderationStatus: "pending",
        uploadedBy: makerId,
      });
      await ctx.db.patch("userProfile", makerId, {
        profilePic: pendingPicStorageId,
      });
    });
    const myProfilePending = await tMaker.query(
      api.identity.profiles.getMyProfile,
      {},
    );
    expect(myProfilePending.profilePicUrl).toBeNull();
    expect(myProfilePending).not.toHaveProperty("profilePic");
    expect(JSON.stringify(myProfilePending)).not.toContain(pendingPicStorageId);

    // Name changes sync to Better Auth so onUpdate cannot overwrite locally.
    const baId = await createBetterAuthUser(t, {
      name: "Old Name",
      email: "name-sync@example.com",
    });
    await insertProfileForSubject(t, {
      userId: baId,
      name: "Old Name",
      email: "name-sync@example.com",
    });
    const tNameSync = t.withIdentity({ subject: baId, name: "Old Name" });
    await tNameSync.mutation(api.identity.profiles.updateMyProfile, {
      name: "New Name",
    });
    expect((await getBetterAuthUser(t, baId))?.name).toBe("New Name");
  });

  test("organization validation rejects empty slug, invalid timezone/currency and returns slug", async () => {
    const { tMaker } = await setupUsers();
    await expect(
      tMaker.mutation(api.identity.organizations.createOrganization, {
        name: "Bad Slug",
        slug: "---",
      }),
    ).rejects.toThrow(/slug must not be empty/);
    await expect(
      tMaker.mutation(api.identity.organizations.createOrganization, {
        name: "Bad TZ",
        timeZone: "Not/AZone",
      }),
    ).rejects.toThrow(/Invalid time zone/);
    await expect(
      tMaker.mutation(api.identity.organizations.createOrganization, {
        name: "Bad Currency",
        currency: "php",
      }),
    ).rejects.toThrow(/Currency/);

    const created = await tMaker.mutation(
      api.identity.organizations.createOrganization,
      {
        name: "  Valid Lab!! ",
        slug: "  My Cool Lab!! ",
        timeZone: "America/New_York",
        currency: "USD",
      },
    );
    expect(created.slug).toBe("my-cool-lab");
    const org = await tMaker.query(api.identity.organizations.getOrganization, {
      organizationId: created.organizationId,
    });
    expect(org.timeZone).toBe("America/New_York");
    expect(org.currency).toBe("USD");

    await expect(
      tMaker.mutation(api.identity.organizations.updateOrganization, {
        organizationId: created.organizationId,
        timeZone: "Invalid/Zone",
      }),
    ).rejects.toThrow(/Invalid time zone/);
    await expect(
      tMaker.mutation(api.identity.organizations.updateOrganization, {
        organizationId: created.organizationId,
        currency: "US",
      }),
    ).rejects.toThrow(/Currency/);
    await tMaker.mutation(api.identity.organizations.updateOrganization, {
      organizationId: created.organizationId,
      currency: "EUR",
    });
    const updated = await tMaker.query(
      api.identity.organizations.getOrganization,
      { organizationId: created.organizationId },
    );
    expect(updated.currency).toBe("EUR");
  });

  test("platform admin bootstrap is explicit allowlist-only; no first-user auto promotion", async () => {
    const tFresh = convexTest(
      schema,
      import.meta.glob("../convex/**/*.{ts,tsx}"),
    );
    tFresh.registerComponent("betterAuth", betterAuthSchema, betterAuthModules);
    const now = Date.now();
    const baseDoc = (id: string, name: string, email: string) => ({
      _id: id,
      _creationTime: now,
      name,
      email,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
      role: "admin",
    });

    const previousAllowlist = process.env.PLATFORM_ADMIN_EMAILS;
    delete process.env.PLATFORM_ADMIN_EMAILS;
    try {
      // First user without an allowlist match gets no privileges even when the
      // Better Auth document carries role "admin".
      await tFresh.mutation(internal.auth.onCreate, {
        model: "user",
        doc: baseDoc("first-auth-id", "First", "first@example.com"),
      });
      const firstProfile = await tFresh.run((ctx) =>
        ctx.db
          .query("userProfile")
          .withIndex("by_userId", (q) => q.eq("userId", "first-auth-id"))
          .first(),
      );
      expect(firstProfile?.privileges ?? []).toEqual([]);
      const unaudited = await tFresh.run(async (ctx) => {
        const rows = await ctx.db.query("auditEvents").collect();
        return rows.filter((r) => r.action === "profile.bootstrapAdmin");
      });
      expect(unaudited).toHaveLength(0);

      // Deleting all auth users and creating a new non-allowlisted first user
      // must not re-arm platform admin via a first-user hook.
      await tFresh.mutation(internal.auth.onCreate, {
        model: "user",
        doc: baseDoc("second-auth-id", "Second", "second@example.com"),
      });
      const secondProfile = await tFresh.run((ctx) =>
        ctx.db
          .query("userProfile")
          .withIndex("by_userId", (q) => q.eq("userId", "second-auth-id"))
          .first(),
      );
      expect(secondProfile?.privileges ?? []).toEqual([]);
    } finally {
      if (previousAllowlist === undefined) {
        delete process.env.PLATFORM_ADMIN_EMAILS;
      } else {
        process.env.PLATFORM_ADMIN_EMAILS = previousAllowlist;
      }
    }
  });

  test("PLATFORM_ADMIN_EMAILS allowlist is trimmed/case-insensitive, audited, and idempotent", async () => {
    const tFresh = convexTest(
      schema,
      import.meta.glob("../convex/**/*.{ts,tsx}"),
    );
    tFresh.registerComponent("betterAuth", betterAuthSchema, betterAuthModules);
    const previousAllowlist = process.env.PLATFORM_ADMIN_EMAILS;
    // Empty entries ignored, mixed case/whitespace normalized.
    process.env.PLATFORM_ADMIN_EMAILS =
      "  , Alice@Example.COM ,,  bob@example.com  ";
    try {
      const profileId = await tFresh.mutation(
        internal.identity.profiles.upsertProfileFromAuthUser,
        {
          authUserId: "allowlisted-1",
          name: "Alice",
          email: "alice@example.com",
          emailVerified: true,
        },
      );
      const profile = await tFresh.run((ctx) =>
        ctx.db.get("userProfile", profileId),
      );
      expect(profile?.privileges).toEqual(["platform.admin", "org.create"]);
      const audits = await tFresh.run(async (ctx) => {
        const rows = await ctx.db.query("auditEvents").collect();
        return rows.filter(
          (r) =>
            r.action === "profile.bootstrapAdmin" && r.targetId === profileId,
        );
      });
      expect(audits).toHaveLength(1);

      // Replaying the idempotent upsert does not duplicate grants or audits.
      await tFresh.mutation(
        internal.identity.profiles.upsertProfileFromAuthUser,
        {
          authUserId: "allowlisted-1",
          name: "Alice Updated",
          email: "ALICE@example.com",
          emailVerified: true,
        },
      );
      const replayAudits = await tFresh.run(async (ctx) => {
        const rows = await ctx.db.query("auditEvents").collect();
        return rows.filter(
          (r) =>
            r.action === "profile.bootstrapAdmin" && r.targetId === profileId,
        );
      });
      expect(replayAudits).toHaveLength(1);

      // Second allowlist entry matches case-insensitively as well.
      const bobId = await tFresh.mutation(
        internal.identity.profiles.upsertProfileFromAuthUser,
        {
          authUserId: "allowlisted-2",
          name: "Bob",
          email: "Bob@Example.com",
          emailVerified: true,
        },
      );
      const bob = await tFresh.run((ctx) => ctx.db.get("userProfile", bobId));
      expect(bob?.privileges).toEqual(["platform.admin", "org.create"]);

      // Non-allowlisted email fails closed even when allowlist is configured.
      const carolId = await tFresh.mutation(
        internal.identity.profiles.upsertProfileFromAuthUser,
        {
          authUserId: "not-allowlisted",
          name: "Carol",
          email: "carol@example.com",
        },
      );
      const carol = await tFresh.run((ctx) =>
        ctx.db.get("userProfile", carolId),
      );
      expect(carol?.privileges ?? []).toEqual([]);
    } finally {
      if (previousAllowlist === undefined) {
        delete process.env.PLATFORM_ADMIN_EMAILS;
      } else {
        process.env.PLATFORM_ADMIN_EMAILS = previousAllowlist;
      }
    }
  });

  test("platformAdmin denormalization follows auth upsert, heals legacy rows, and supports indexed lookup", async () => {
    const tFresh = convexTest(
      schema,
      import.meta.glob("../convex/**/*.{ts,tsx}"),
    );
    tFresh.registerComponent("betterAuth", betterAuthSchema, betterAuthModules);
    const previousAllowlist = process.env.PLATFORM_ADMIN_EMAILS;
    process.env.PLATFORM_ADMIN_EMAILS =
      "admin@example.com, bootstrap@example.com";
    try {
      const adminId = await tFresh.mutation(
        internal.identity.profiles.upsertProfileFromAuthUser,
        {
          authUserId: "denorm-admin",
          name: "Admin",
          email: "admin@example.com",
          emailVerified: true,
        },
      );
      const nonAdminId = await tFresh.mutation(
        internal.identity.profiles.upsertProfileFromAuthUser,
        {
          authUserId: "denorm-user",
          name: "User",
          email: "user@example.com",
        },
      );
      // Existing privilege-less allowlisted profile is promoted on upsert.
      const bootstrapId = await tFresh.run((ctx) =>
        ctx.db.insert("userProfile", {
          userId: "denorm-bootstrap",
          name: "Bootstrap",
          email: "bootstrap@example.com",
          privileges: [],
          accountStatus: "active",
        }),
      );
      await tFresh.mutation(
        internal.identity.profiles.upsertProfileFromAuthUser,
        {
          authUserId: "denorm-bootstrap",
          name: "Bootstrap",
          email: "bootstrap@example.com",
          emailVerified: true,
        },
      );
      // Legacy rows missing the derived flag are healed when re-synced.
      const legacyAdminId = await tFresh.run((ctx) =>
        ctx.db.insert("userProfile", {
          userId: "denorm-legacy-admin",
          name: "Legacy Admin",
          email: "legacy-admin@example.com",
          privileges: ["platform.admin", "org.create"],
          accountStatus: "active",
        }),
      );
      const legacyNonAdminId = await tFresh.run((ctx) =>
        ctx.db.insert("userProfile", {
          userId: "denorm-legacy-user",
          name: "Legacy User",
          email: "legacy-user@example.com",
          privileges: ["org.create"],
          accountStatus: "active",
        }),
      );
      await tFresh.mutation(
        internal.identity.profiles.upsertProfileFromAuthUser,
        {
          authUserId: "denorm-legacy-admin",
          name: "Legacy Admin",
          email: "legacy-admin@example.com",
        },
      );
      await tFresh.mutation(
        internal.identity.profiles.upsertProfileFromAuthUser,
        {
          authUserId: "denorm-legacy-user",
          name: "Legacy User",
          email: "legacy-user@example.com",
        },
      );
      const snapshot = await tFresh.run(async (ctx) => {
        const admin = await ctx.db.get("userProfile", adminId);
        const nonAdmin = await ctx.db.get("userProfile", nonAdminId);
        const bootstrap = await ctx.db.get("userProfile", bootstrapId);
        const legacyAdmin = await ctx.db.get("userProfile", legacyAdminId);
        const legacyNonAdmin = await ctx.db.get(
          "userProfile",
          legacyNonAdminId,
        );
        const indexed = await ctx.db
          .query("userProfile")
          .withIndex("by_platformAdmin", (q) => q.eq("platformAdmin", true))
          .collect();
        return {
          admin,
          nonAdmin,
          bootstrap,
          legacyAdmin,
          legacyNonAdmin,
          indexedIds: indexed.map((profile) => profile._id),
        };
      });
      expect(snapshot.admin).toMatchObject({
        privileges: ["platform.admin", "org.create"],
        platformAdmin: true,
      });
      expect(snapshot.nonAdmin).toMatchObject({
        privileges: [],
        platformAdmin: false,
      });
      expect(snapshot.bootstrap).toMatchObject({
        privileges: ["platform.admin", "org.create"],
        platformAdmin: true,
      });
      expect(snapshot.legacyAdmin?.platformAdmin).toBe(true);
      expect(snapshot.legacyNonAdmin?.platformAdmin).toBe(false);
      expect([...snapshot.indexedIds].sort()).toEqual(
        [adminId, bootstrapId, legacyAdminId].sort(),
      );
      expect(MAX_PLATFORM_ADMIN_ROWS).toBe(1000);
    } finally {
      if (previousAllowlist === undefined) {
        delete process.env.PLATFORM_ADMIN_EMAILS;
      } else {
        process.env.PLATFORM_ADMIN_EMAILS = previousAllowlist;
      }
    }
  });

  test("allowlisted bootstrap requires emailVerified===true on insert and existing promotion", async () => {
    const tFresh = convexTest(
      schema,
      import.meta.glob("../convex/**/*.{ts,tsx}"),
    );
    tFresh.registerComponent("betterAuth", betterAuthSchema, betterAuthModules);
    const previousAllowlist = process.env.PLATFORM_ADMIN_EMAILS;
    process.env.PLATFORM_ADMIN_EMAILS = "verified-admin@example.com";
    try {
      // Unverified (explicit false) allowlisted insert: no grant, no audit.
      const unverifiedId = await tFresh.mutation(
        internal.identity.profiles.upsertProfileFromAuthUser,
        {
          authUserId: "unverified-allowlisted",
          name: "Unverified Admin",
          email: "verified-admin@example.com",
          emailVerified: false,
        },
      );
      const unverified = await tFresh.run((ctx) =>
        ctx.db.get("userProfile", unverifiedId),
      );
      expect(unverified?.privileges ?? []).toEqual([]);
      expect(unverified?.platformAdmin).toBe(false);

      // Omitted emailVerified also fails closed for bootstrap.
      const omittedId = await tFresh.mutation(
        internal.identity.profiles.upsertProfileFromAuthUser,
        {
          authUserId: "omitted-allowlisted",
          name: "Omitted Admin",
          email: "verified-admin@example.com",
        },
      );
      expect(
        (await tFresh.run((ctx) => ctx.db.get("userProfile", omittedId)))
          ?.privileges ?? [],
      ).toEqual([]);
      const auditsAfterUnverified = await tFresh.run(async (ctx) => {
        const rows = await ctx.db.query("auditEvents").collect();
        return rows.filter((r) => r.action === "profile.bootstrapAdmin");
      });
      expect(auditsAfterUnverified).toHaveLength(0);

      // Verified replay promotes the existing privilege-less profile once.
      await tFresh.mutation(
        internal.identity.profiles.upsertProfileFromAuthUser,
        {
          authUserId: "unverified-allowlisted",
          name: "Unverified Admin",
          email: "verified-admin@example.com",
          emailVerified: true,
        },
      );
      const promoted = await tFresh.run((ctx) =>
        ctx.db.get("userProfile", unverifiedId),
      );
      expect(promoted).toMatchObject({
        privileges: ["platform.admin", "org.create"],
        platformAdmin: true,
      });
      const auditsAfterVerified = await tFresh.run(async (ctx) => {
        const rows = await ctx.db.query("auditEvents").collect();
        return rows.filter(
          (r) =>
            r.action === "profile.bootstrapAdmin" &&
            r.targetId === unverifiedId,
        );
      });
      expect(auditsAfterVerified).toHaveLength(1);
    } finally {
      if (previousAllowlist === undefined) {
        delete process.env.PLATFORM_ADMIN_EMAILS;
      } else {
        process.env.PLATFORM_ADMIN_EMAILS = previousAllowlist;
      }
    }
  });

  test("backfillProfilePlatformAdminFlags heals legacy admins, is idempotent, and unblocks last-admin guard", async () => {
    const tFresh = convexTest(
      schema,
      import.meta.glob("../convex/**/*.{ts,tsx}"),
    );
    tFresh.registerComponent("betterAuth", betterAuthSchema, betterAuthModules);
    const seed = await tFresh.run(async (ctx) => {
      const legacyAdmin1 = await ctx.db.insert("userProfile", {
        userId: "backfill-admin-1",
        name: "Backfill Admin One",
        email: "backfill-admin-1@example.com",
        privileges: ["platform.admin", "org.create"],
        accountStatus: "active",
      });
      const legacyAdmin2 = await ctx.db.insert("userProfile", {
        userId: "backfill-admin-2",
        name: "Backfill Admin Two",
        email: "backfill-admin-2@example.com",
        privileges: ["platform.admin", "org.create"],
        accountStatus: "active",
      });
      const legacyUser = await ctx.db.insert("userProfile", {
        userId: "backfill-user",
        name: "Backfill User",
        email: "backfill-user@example.com",
        privileges: ["org.create"],
        accountStatus: "active",
      });
      const staleAdmin = await ctx.db.insert("userProfile", {
        userId: "backfill-stale",
        name: "Backfill Stale",
        email: "backfill-stale@example.com",
        privileges: [],
        platformAdmin: true,
        accountStatus: "active",
      });
      // Empty userId (allowed by schema `v.string()`): the backfill scan's
      // `by_userId >= ""` bound must still include this row.
      const emptyUserId = await ctx.db.insert("userProfile", {
        userId: "",
        name: "Backfill Empty Subject",
        email: "backfill-empty@example.com",
        privileges: [],
        accountStatus: "active",
      });
      return {
        legacyAdmin1,
        legacyAdmin2,
        legacyUser,
        staleAdmin,
        emptyUserId,
      };
    });
    const tAdmin1 = tFresh.withIdentity({
      subject: "backfill-admin-1",
      name: "Backfill Admin One",
    });

    // Before backfill neither legacy admin is indexed, so banning the other
    // legacy admin fails closed (no indexed effective admin remains).
    await expect(
      tAdmin1.mutation(api.identity.profiles.requestBanUser, {
        profileId: seed.legacyAdmin2,
      }),
    ).rejects.toThrow(/Cannot ban the last platform admin/);

    // An already-correct row is seeded after the fail-closed assertion so it
    // cannot satisfy the guard early; backfill must leave it unchanged.
    const correctAdminId = await tFresh.run((ctx) =>
      ctx.db.insert("userProfile", {
        userId: "backfill-correct",
        name: "Backfill Correct",
        email: "backfill-correct@example.com",
        privileges: ["platform.admin"],
        platformAdmin: true,
        accountStatus: "active",
      }),
    );
    const seedWithCorrect = { ...seed, correctAdmin: correctAdminId };

    const first = await tFresh.mutation(
      internal.identity.profiles.backfillProfilePlatformAdminFlags,
      {},
    );
    expect(first.scanned).toBeGreaterThanOrEqual(5);
    expect(first.updated).toBe(5);
    expect(first.truncated).toBe(false);
    expect(first.isDone).toBe(true);

    const invariant = await tFresh.run(async (ctx) => {
      const rows = await ctx.db.query("userProfile").collect();
      return rows.map((row) => ({
        id: row._id,
        flag: row.platformAdmin,
        expected: (row.privileges ?? []).includes("platform.admin"),
      }));
    });
    for (const row of invariant) {
      expect(row.flag).toBe(row.expected);
    }
    const afterFirst = await tFresh.run(async (ctx) => ({
      legacyUser: await ctx.db.get("userProfile", seed.legacyUser),
      staleAdmin: await ctx.db.get("userProfile", seed.staleAdmin),
      correctAdmin: await ctx.db.get(
        "userProfile",
        seedWithCorrect.correctAdmin,
      ),
      emptyUserId: await ctx.db.get("userProfile", seed.emptyUserId),
    }));
    expect(afterFirst.emptyUserId?.platformAdmin).toBe(false);
    expect(afterFirst.legacyUser?.platformAdmin).toBe(false);
    expect(afterFirst.staleAdmin?.platformAdmin).toBe(false);
    expect(afterFirst.correctAdmin?.platformAdmin).toBe(true);

    // Summary audit only: exactly one row for the whole backfill.
    const backfillAudits = await tFresh.run(async (ctx) => {
      const rows = await ctx.db.query("auditEvents").collect();
      return rows.filter(
        (r) => r.action === "profile.backfillPlatformAdminFlags",
      );
    });
    expect(backfillAudits).toHaveLength(1);
    expect(backfillAudits[0]?.details).toContain(`updated=${first.updated}`);
    expect(backfillAudits[0]?.details).toContain(`scanned=${first.scanned}`);

    // Idempotent: a second run updates nothing.
    const second = await tFresh.mutation(
      internal.identity.profiles.backfillProfilePlatformAdminFlags,
      {},
    );
    expect(second.updated).toBe(0);
    expect(second.truncated).toBe(false);

    // With flags healed, banning one of the two legacy admins succeeds
    // (the other plus the already-correct admin remain effective).
    await tAdmin1.mutation(api.identity.profiles.requestBanUser, {
      profileId: seed.legacyAdmin2,
      reason: "backfill guard check",
    });
    expect(
      (await tFresh.run((ctx) => ctx.db.get("userProfile", seed.legacyAdmin2)))
        ?.accountStatus,
    ).toBe("suspended");

    // Last-admin protection still works: an unindexed legacy-privilege actor
    // cannot ban a remaining effective admin when no other indexed effective
    // admin exists. Suspend the already-correct admin directly, then the
    // sole effective admin is Backfill Admin One.
    await tFresh.run(async (ctx) => {
      await ctx.db.patch("userProfile", seedWithCorrect.correctAdmin, {
        accountStatus: "suspended",
        banReason: "held",
      });
      await ctx.db.insert("userProfile", {
        userId: "backfill-legacy-actor",
        name: "Backfill Legacy Actor",
        email: "backfill-legacy-actor@example.com",
        privileges: ["platform.admin", "org.create"],
        accountStatus: "active",
      });
    });
    const tLegacyActor = tFresh.withIdentity({
      subject: "backfill-legacy-actor",
      name: "Backfill Legacy Actor",
    });
    await expect(
      tLegacyActor.mutation(api.identity.profiles.requestBanUser, {
        profileId: seed.legacyAdmin1,
      }),
    ).rejects.toThrow(/Cannot ban the last platform admin/);
  });

  test("last-admin guard counts only indexed effective admins and fails closed for legacy actors", async () => {
    const { t } = await setupUsers();
    const aeraId = await profileIdBySubject(t, "2");
    const legacyActorId = await t.run((ctx) =>
      ctx.db.insert("userProfile", {
        userId: "legacy-platform-actor",
        name: "Legacy Platform Actor",
        email: "legacy-platform-actor@example.com",
        privileges: ["platform.admin", "org.create"],
        accountStatus: "active",
      }),
    );
    expect(legacyActorId).toBeDefined();
    const tLegacyActor = t.withIdentity({
      subject: "legacy-platform-actor",
      name: "Legacy Platform Actor",
    });

    // Legacy actor missing the indexed flag is not counted as another admin;
    // the sole indexed admin target is excluded from its own count and the
    // ban fails closed instead of allowing the last indexed admin to go.
    await expect(
      tLegacyActor.mutation(api.identity.profiles.requestBanUser, {
        profileId: aeraId,
      }),
    ).rejects.toThrow(/Cannot ban the last platform admin/);

    // Suspended indexed admins are not effective and do not satisfy the guard.
    const suspendedId = await t.run((ctx) =>
      ctx.db.insert("userProfile", {
        userId: "indexed-suspended-admin",
        name: "Suspended Admin",
        email: "suspended-admin@example.com",
        privileges: ["platform.admin", "org.create"],
        platformAdmin: true,
        accountStatus: "suspended",
      }),
    );
    await expect(
      tLegacyActor.mutation(api.identity.profiles.requestBanUser, {
        profileId: aeraId,
      }),
    ).rejects.toThrow(/Cannot ban the last platform admin/);

    // An expired temporary ban is not suspended, so it counts as another
    // effective admin and allows banning the target.
    await t.run((ctx) =>
      ctx.db.patch("userProfile", suspendedId, {
        banExpiresAt: Date.now() - 1_000,
      }),
    );
    await tLegacyActor.mutation(api.identity.profiles.requestBanUser, {
      profileId: aeraId,
      reason: "guarded with expired-ban admin",
    });
    expect(
      (await t.run((ctx) => ctx.db.get("userProfile", aeraId)))?.accountStatus,
    ).toBe("suspended");

    // Fresh fixture: an active indexed actor can ban another indexed admin
    // when the actor remains as the other effective admin.
    const fresh = await setupUsers();
    const targetId = await insertProfileForSubject(fresh.t, {
      userId: "second-indexed-admin",
      name: "Second Admin",
      email: "second-admin@example.com",
      privileges: ["platform.admin", "org.create"],
    });
    await fresh.tAera.mutation(api.identity.profiles.requestBanUser, {
      profileId: targetId,
      reason: "another indexed admin exists",
    });
    expect(
      (await fresh.t.run((ctx) => ctx.db.get("userProfile", targetId)))
        ?.accountStatus,
    ).toBe("suspended");
  });

  test("last-admin guard fails closed when the indexed admin candidate cap is exceeded", async () => {
    const { t } = await setupUsers();
    const aeraId = await profileIdBySubject(t, "2");
    await t.run(async (ctx) => {
      await ctx.db.insert("userProfile", {
        userId: "cap-actor",
        name: "Cap Actor",
        email: "cap-actor@example.com",
        privileges: ["platform.admin", "org.create"],
        accountStatus: "active",
      });
      for (let i = 0; i < MAX_PLATFORM_ADMIN_ROWS; i++) {
        await ctx.db.insert("userProfile", {
          userId: `cap-admin-${i}`,
          name: `Cap Admin ${i}`,
          email: `cap-admin-${i}@example.com`,
          privileges: ["platform.admin", "org.create"],
          platformAdmin: true,
          accountStatus: "active",
        });
      }
    });
    const tCapActor = t.withIdentity({
      subject: "cap-actor",
      name: "Cap Actor",
    });
    // Aera + MAX indexed candidates exceeds the cap and aborts fail-closed.
    await expect(
      tCapActor.mutation(api.identity.profiles.requestBanUser, {
        profileId: aeraId,
      }),
    ).rejects.toThrow(
      /Platform admin candidate query exceeds the maximum of 1000 rows/,
    );
  });

  test("Better Auth onUpdate/onDelete triggers mirror profile fields, preserve local suspensions, and tombstone deletes", async () => {
    const ctx = await setupUsers();
    const authId = await createBetterAuthUser(ctx.t, {
      name: "Trigger User",
      email: "trigger@example.test",
    });
    const profileId = await ctx.t.run((c) =>
      c.db.insert("userProfile", {
        userId: authId,
        name: "Trigger User",
        email: "trigger@example.test",
        privileges: [],
        accountStatus: "active",
      }),
    );
    const futureExpiry = Date.now() + 3_600_000;

    await ctx.t.mutation(internal.auth.onUpdate, {
      model: "user",
      oldDoc: { _id: authId },
      newDoc: {
        _id: authId,
        name: "Renamed Trigger",
        email: "renamed-trigger@example.test",
        banned: true,
        banReason: "trigger ban",
        banExpires: futureExpiry,
      },
    });
    let profile = await ctx.t.run((c) => c.db.get("userProfile", profileId));
    expect(profile).toMatchObject({
      name: "Renamed Trigger",
      email: "renamed-trigger@example.test",
      accountStatus: "suspended",
      banReason: "trigger ban",
      banExpiresAt: futureExpiry,
    });

    // Local suspension stays authoritative: BA banned:false cannot clear it.
    await ctx.t.mutation(internal.identity.profiles.setProfileBanState, {
      profileId,
      suspended: true,
      reason: "local suspension",
      expiresAt: futureExpiry,
    });
    await ctx.t.mutation(internal.auth.onUpdate, {
      model: "user",
      oldDoc: {},
      newDoc: {
        _id: authId,
        name: "Renamed Trigger",
        email: "renamed-trigger@example.test",
        banned: false,
        banReason: null,
        banExpires: null,
      },
    });
    profile = await ctx.t.run((c) => c.db.get("userProfile", profileId));
    expect(profile).toMatchObject({
      accountStatus: "suspended",
      banReason: "local suspension",
      banExpiresAt: futureExpiry,
    });

    // onUpdate for a missing profile is a no-op.
    await ctx.t.mutation(internal.auth.onUpdate, {
      model: "user",
      oldDoc: {},
      newDoc: {
        _id: "missing-trigger-auth",
        name: "Ghost",
        email: "ghost-trigger@example.test",
        banned: true,
      },
    });

    // onDelete tombstones the profile and blocks unban.
    await ctx.t.mutation(internal.auth.onDelete, {
      model: "user",
      doc: { _id: authId },
    });
    profile = await ctx.t.run((c) => c.db.get("userProfile", profileId));
    expect(profile).toMatchObject({
      accountStatus: "suspended",
      banReason: "Account deleted",
    });
    expect(profile?.banExpiresAt).toBeUndefined();
    expect(profile?.accountDeletedAt).toEqual(expect.any(Number));
    await expect(
      ctx.tAera.mutation(api.identity.profiles.requestUnbanUser, {
        profileId,
      }),
    ).rejects.toThrow(/deleted account/);

    // onDelete for an unknown user is a no-op.
    await ctx.t.mutation(internal.auth.onDelete, {
      model: "user",
      doc: { _id: "missing-delete-auth" },
    });
  });

  test("getProfileByAuthSubjectInternal and getActorContextInternal enforce subject lookup, org bounds, and exact ban expiry", async () => {
    const ctx = await setupUsers();
    expect(
      await ctx.t.query(
        internal.identity.profiles.getProfileByAuthSubjectInternal,
        { subject: "missing-subject" },
      ),
    ).toBeNull();
    const found = await ctx.t.query(
      internal.identity.profiles.getProfileByAuthSubjectInternal,
      { subject: ctx.makerAuthId },
    );
    expect(found?._id).toBe(ctx.makerId);

    const org = (
      await ctx.tMaker.mutation(api.identity.organizations.createOrganization, {
        name: "Internal Actor Lab",
      })
    ).organizationId as Id<"organizations">;
    const deletedOrg = (
      await ctx.tMaker.mutation(api.identity.organizations.createOrganization, {
        name: "Internal Actor Deleted",
      })
    ).organizationId as Id<"organizations">;
    await ctx.t.run((c) => c.db.delete("organizations", deletedOrg));
    const archivedOrg = (
      await ctx.tMaker.mutation(api.identity.organizations.createOrganization, {
        name: "Internal Actor Archived",
      })
    ).organizationId as Id<"organizations">;
    await ctx.t.run((c) =>
      c.db.patch("organizations", archivedOrg, { status: "archived" }),
    );
    const now = Date.now();

    expect(
      await ctx.t.query(internal.lib.authz.getActorContextInternal, {
        subject: "ghost-action-subject",
        now,
      }),
    ).toBeNull();
    await expect(
      ctx.t.query(internal.lib.authz.getActorContextInternal, {
        subject: ctx.makerAuthId,
        organizationId: deletedOrg,
        now,
      }),
    ).rejects.toThrow(/Organization not found/);
    await expect(
      ctx.t.query(internal.lib.authz.getActorContextInternal, {
        subject: ctx.makerAuthId,
        organizationId: archivedOrg,
        now,
      }),
    ).rejects.toThrow(/Organization archived/);
    await expect(
      ctx.t.query(internal.lib.authz.getActorContextInternal, {
        subject: ctx.harleyAuthId,
        organizationId: org,
        now,
      }),
    ).rejects.toThrow(/Not a member of this organization/);

    const defaultContext = await ctx.t.query(
      internal.lib.authz.getActorContextInternal,
      { subject: ctx.makerAuthId, now },
    );
    expect(defaultContext?.organization?._id).toBe(org);
    expect(defaultContext?.membership?.role).toBe("owner");

    const suspendedProfileId = await ctx.t.run((c) =>
      c.db.insert("userProfile", {
        userId: "action-suspended-profile",
        name: "Suspended Action",
        email: "suspended-action@example.test",
        privileges: [],
        accountStatus: "suspended",
        banExpiresAt: now + 10_000,
      }),
    );
    await expect(
      ctx.t.query(internal.lib.authz.getActorContextInternal, {
        subject: "action-suspended-profile",
        now: now + 9_999,
      }),
    ).rejects.toThrow(/suspended/i);
    const afterExpiry = await ctx.t.query(
      internal.lib.authz.getActorContextInternal,
      { subject: "action-suspended-profile", now: now + 10_000 },
    );
    expect(afterExpiry?.profile._id).toBe(suspendedProfileId);
  });

  test("createAuthSchemaOptions works without app secrets for isolated component schema generation", async () => {
    await withEnv(
      {
        BETTER_AUTH_SECRET: undefined,
        CURRENT_SITE_URL: undefined,
        VITE_ENV: undefined,
        CONVEX_DEPLOYMENT: undefined,
      },
      () => {
        const schemaOptions = createAuthSchemaOptions({} as never);
        expect(schemaOptions.rateLimit.enabled).toBe(true);
        expect(schemaOptions.rateLimit.storage).toBe("database");
        expect(schemaOptions.plugins).toHaveLength(1);
      },
    );
  });

  test("createAuthOptions enforces BETTER_AUTH_SECRET, origin/cookie policy, and non-blocking rateLimit rules", async () => {
    await withEnv({ BETTER_AUTH_SECRET: undefined }, () => {
      expect(() => createAuthOptions({} as never)).toThrow(
        /BETTER_AUTH_SECRET is not configured/,
      );
    });
    await withEnv({ BETTER_AUTH_SECRET: "" }, () => {
      expect(() => createAuthOptions({} as never)).toThrow(
        /BETTER_AUTH_SECRET is not configured/,
      );
    });
    await withEnv(
      {
        BETTER_AUTH_SECRET: "test-secret-value-0123456789",
        CURRENT_SITE_URL: "HTTPS://AUTH-REVIEW.EXAMPLE.TEST",
        VITE_ENV: "production",
        GOOGLE_CLIENT_ID: "google-id",
        GOOGLE_CLIENT_SECRET: "google-secret",
      },
      () => {
        const options = createAuthOptions({} as never) as {
          baseURL?: string;
          trustedOrigins?: string[];
          secret?: string;
          emailVerification?: unknown;
          emailAndPassword?: {
            enabled?: boolean;
            requireEmailVerification?: boolean;
          };
          socialProviders?: Record<string, unknown>;
          onAPIError?: { errorURL?: string };
          rateLimit?: {
            enabled?: boolean;
            storage?: string;
            customRules?: Record<string, unknown>;
          };
          advanced?: {
            useSecureCookies?: boolean;
            ipAddress?: unknown;
          };
        };
        expect(options.secret).toBe("test-secret-value-0123456789");
        expect(options.baseURL).toBe("HTTPS://AUTH-REVIEW.EXAMPLE.TEST");
        expect(options.trustedOrigins).toEqual([
          "https://auth-review.example.test",
        ]);
        expect(options.onAPIError?.errorURL).toBe("/admin");
        expect(options.rateLimit?.enabled).toBe(true);
        expect(options.rateLimit?.storage).toBe("database");
        expect(options.rateLimit?.customRules?.["/convex/token"]).toBe(false);
        expect(options.rateLimit?.customRules?.["/convex/jwks"]).toBe(false);
        expect(
          options.rateLimit?.customRules?.[
            "/convex/.well-known/openid-configuration"
          ],
        ).toBe(false);
        expect(options.rateLimit?.customRules?.["/get-session"]).toBe(false);
        expect(options.rateLimit?.customRules?.["/jwks"]).toBe(false);
        expect(options.rateLimit?.customRules?.["/sign-out"]).toBe(false);
        expect(options.advanced?.useSecureCookies).toBe(true);
        expect(options.advanced?.ipAddress).toBeUndefined();
        expect(options.emailVerification).toBeUndefined();
        expect(options.emailAndPassword?.enabled).toBe(false);
        expect(options.emailAndPassword?.requireEmailVerification).toBe(false);
      },
    );

    // Production deployment fails closed against VITE_ENV=preview misconfiguration.
    await withEnv(
      {
        BETTER_AUTH_SECRET: "test-secret-value-0123456789",
        CURRENT_SITE_URL: "https://fablab.example.test",
        VITE_ENV: "preview",
        CONVEX_DEPLOYMENT: "prod:fablab-live",
        GOOGLE_CLIENT_ID: "google-id",
        GOOGLE_CLIENT_SECRET: "google-secret",
      },
      () => {
        const options = createAuthOptions({} as never) as {
          emailAndPassword?: { enabled?: boolean };
          socialProviders?: Record<string, unknown>;
          rateLimit?: { customRules?: Record<string, unknown> };
        };
        expect(options.emailAndPassword?.enabled).toBe(false);
        expect(options.socialProviders?.google).toBeDefined();
        expect(options.rateLimit?.customRules?.["/sign-in/social"]).toEqual({
          window: 60,
          max: 120,
        });
      },
    );

    // Production (and self-hosted deployments with unset VITE_ENV &
    // CONVEX_DEPLOYMENT) fail closed when CURRENT_SITE_URL is missing or HTTP.
    await withEnv(
      {
        BETTER_AUTH_SECRET: "test-secret-value-0123456789",
        CURRENT_SITE_URL: undefined,
        VITE_ENV: "production",
      },
      () => {
        expect(() => createAuthOptions({} as never)).toThrow(
          /CURRENT_SITE_URL is not configured for production/,
        );
      },
    );
    await withEnv(
      {
        BETTER_AUTH_SECRET: "test-secret-value-0123456789",
        CURRENT_SITE_URL: undefined,
        VITE_ENV: undefined,
        CONVEX_DEPLOYMENT: undefined,
      },
      () => {
        expect(() => createAuthOptions({} as never)).toThrow(
          /CURRENT_SITE_URL is not configured for production/,
        );
      },
    );
    await withEnv(
      {
        BETTER_AUTH_SECRET: "test-secret-value-0123456789",
        CURRENT_SITE_URL: "http://insecure.example.test",
        VITE_ENV: "production",
      },
      () => {
        expect(() => createAuthOptions({} as never)).toThrow(
          /CURRENT_SITE_URL must use https:\/\/ in production/,
        );
      },
    );
    await withEnv(
      {
        BETTER_AUTH_SECRET: "test-secret-value-0123456789",
        CURRENT_SITE_URL: undefined,
        VITE_ENV: undefined,
        CONVEX_DEPLOYMENT: "prod:fablab-live",
      },
      () => {
        expect(() => createAuthOptions({} as never)).toThrow(
          /CURRENT_SITE_URL is not configured for production/,
        );
      },
    );

    // Local HTTP development sets trustedOrigins and disables Secure cookie prefix.
    await withEnv(
      {
        BETTER_AUTH_SECRET: "test-secret-value-0123456789",
        CURRENT_SITE_URL: "http://localhost:3000/callback-base",
        VITE_ENV: "development",
      },
      () => {
        const options = createAuthOptions({} as never) as {
          baseURL?: string;
          trustedOrigins?: string[];
          advanced?: { useSecureCookies?: boolean };
        };
        expect(options.baseURL).toBe("http://localhost:3000/callback-base");
        expect(options.trustedOrigins).toEqual(["http://localhost:3000"]);
        expect(options.advanced?.useSecureCookies).toBe(false);
      },
    );
  });

  test("betterAuth local schema includes the rateLimit table for database-backed rate limiting", async () => {
    expect("rateLimit" in betterAuthSchema.tables).toBe(true);
    const tFresh = convexTest(
      schema,
      import.meta.glob("../convex/**/*.{ts,tsx}"),
    );
    tFresh.registerComponent("betterAuth", betterAuthSchema, betterAuthModules);

    const bucketKey = "198.51.100.1:/sign-in/social";
    const now = Date.now();
    // Directly exercise the Better Auth rateLimit schema + indexes via component adapter.
    const created = (await tFresh.run(async (ctx) =>
      ctx.runMutation(components.betterAuth.adapter.create, {
        input: {
          model: "rateLimit",
          data: { key: bucketKey, count: 1, lastRequest: now },
        },
      }),
    )) as { key: string; count: number; lastRequest: number };
    expect(created).toMatchObject({ key: bucketKey, count: 1 });

    const incremented = (await tFresh.run(async (ctx) =>
      ctx.runMutation(components.betterAuth.adapter.incrementOne, {
        input: {
          model: "rateLimit",
          where: [
            { field: "key", value: bucketKey },
            { field: "count", operator: "lt", value: 2 },
          ],
          increment: { count: 1 },
          set: { lastRequest: now + 100 },
        },
      }),
    )) as { count: number } | null;
    expect(incremented?.count).toBe(2);

    // Guard blocks further increments once count reaches max (2).
    const blocked = await tFresh.run(async (ctx) =>
      ctx.runMutation(components.betterAuth.adapter.incrementOne, {
        input: {
          model: "rateLimit",
          where: [
            { field: "key", value: bucketKey },
            { field: "count", operator: "lt", value: 2 },
          ],
          increment: { count: 1 },
          set: { lastRequest: now + 200 },
        },
      }),
    );
    expect(blocked).toBeNull();

    // Verify jwks table accepts Better Auth 1.7's `alg` and `crv` fields
    // without triggering Convex validator 500s on fresh deployments/rotations.
    const jwk = (await tFresh.run(async (ctx) =>
      ctx.runMutation(components.betterAuth.adapter.create, {
        input: {
          model: "jwks",
          data: {
            publicKey: '{"kty":"OKP","crv":"Ed25519","x":"test"}',
            privateKey: '{"kty":"OKP","crv":"Ed25519","d":"test"}',
            createdAt: now,
            alg: "EdDSA",
            crv: "Ed25519",
          },
        },
      }),
    )) as { alg?: string; crv?: string };
    expect(jwk).toMatchObject({ alg: "EdDSA", crv: "Ed25519" });
  });

  test("authzQuery avoids Date.now() for active users and timed bans schedule liftExpiredBanInternal", async () => {
    const { t, tHarley, tMaker, harleyId, makerId } = await setupUsers();
    const { loadActor } = await import("../convex/lib/authz");
    await t.run((ctx) =>
      ctx.db.patch("userProfile", harleyId, {
        privileges: ["platform.admin"],
        platformAdmin: true,
      }),
    );

    // Active user actor resolution must not call Date.now() so Convex query
    // caching works across all authzQuery endpoints. (Test loadActor directly
    // inside t.run to isolate our code from convex-test's outer wrapper.)
    const makerProfile = await t.run((ctx) =>
      ctx.db.get("userProfile", makerId),
    );
    if (!makerProfile) throw new Error("expected maker profile");
    const makerSubject = makerProfile.userId;
    await t.run(async (ctx) => {
      const dateNowSpy = vi.spyOn(Date, "now");
      try {
        const actor = await loadActor({
          db: ctx.db,
          auth: {
            getUserIdentity: () =>
              Promise.resolve({
                subject: makerSubject,
                tokenIdentifier: `test|${makerSubject}`,
                issuer: "test",
              }),
          },
        });
        expect(actor.profile._id).toBe(makerId);
        expect(dateNowSpy).not.toHaveBeenCalled();
      } finally {
        dateNowSpy.mockRestore();
      }
    });

    // Indefinite suspension also rejects without calling Date.now().
    await tHarley.mutation(api.identity.profiles.requestBanUser, {
      profileId: makerId,
      reason: "indefinite",
    });
    await t.run(async (ctx) => {
      const indefiniteSpy = vi.spyOn(Date, "now");
      try {
        await expect(
          loadActor({
            db: ctx.db,
            auth: {
              getUserIdentity: () =>
                Promise.resolve({
                  subject: makerSubject,
                  tokenIdentifier: `test|${makerSubject}`,
                  issuer: "test",
                }),
            },
          }),
        ).rejects.toThrow(/Account suspended/);
        expect(indefiniteSpy).not.toHaveBeenCalled();
      } finally {
        indefiniteSpy.mockRestore();
      }
    });
    await expect(
      tMaker.query(api.identity.profiles.getMyProfile, {}),
    ).rejects.toThrow(/Account suspended/);

    // Timed ban schedules automatic expiry lifting and lifts cleanly after expiry.
    await tHarley.mutation(api.identity.profiles.requestUnbanUser, {
      profileId: makerId,
    });
    await tHarley.mutation(api.identity.profiles.requestBanUser, {
      profileId: makerId,
      reason: "timed",
      expiresInSeconds: 60,
    });
    const bannedProfile = await t.run((ctx) =>
      ctx.db.get("userProfile", makerId),
    );
    expect(bannedProfile?.accountStatus).toBe("suspended");
    const expiresAt = bannedProfile?.banExpiresAt;
    expect(expiresAt).toBeTypeOf("number");
    if (expiresAt === undefined) throw new Error("expected banExpiresAt");

    // Calling before expiry is a safe no-op.
    const early = await t.mutation(
      internal.identity.profiles.liftExpiredBanInternal,
      { profileId: makerId, expectedBanExpiresAt: expiresAt },
    );
    expect(early.lifted).toBe(false);

    // Calling with a mismatched expectedBanExpiresAt (e.g. superseded re-ban) is a no-op.
    const mismatched = await t.mutation(
      internal.identity.profiles.liftExpiredBanInternal,
      { profileId: makerId, expectedBanExpiresAt: expiresAt - 1 },
    );
    expect(mismatched.lifted).toBe(false);

    // Once expired, liftExpiredBanInternal restores active status cleanly.
    const pastExpiresAt = Date.now() - 1_000;
    await t.run((ctx) =>
      ctx.db.patch("userProfile", makerId, { banExpiresAt: pastExpiresAt }),
    );
    const lifted = await t.mutation(
      internal.identity.profiles.liftExpiredBanInternal,
      { profileId: makerId, expectedBanExpiresAt: pastExpiresAt },
    );
    expect(lifted.lifted).toBe(true);
    const activeAfter = await t.run((ctx) =>
      ctx.db.get("userProfile", makerId),
    );
    expect(activeAfter?.accountStatus).toBe("active");
    expect(activeAfter?.banExpiresAt).toBeUndefined();
    expect(activeAfter?.banReason).toBeUndefined();
  });

  test("liftExpiredBan backs off exponentially, stops at the attempt cap, and audits exhaustion", async () => {
    const { t, makerId } = await setupUsers();
    const base = Date.now();
    const expiredAt = base - 1_000;
    await t.run((c) =>
      c.db.patch("userProfile", makerId, {
        accountStatus: "suspended",
        banReason: "retry target",
        banExpiresAt: expiredAt,
      }),
    );
    const makeSchedulerSpy = () => {
      const runAt: Array<{ ts: number; fn: unknown; args: unknown }> = [];
      const runAfter: Array<{ delay: number; fn: unknown; args: unknown }> = [];
      const scheduler = {
        runAt: async (ts: number, fn: unknown, args?: unknown) => {
          runAt.push({ ts, fn, args });
          return "sched_at" as Id<"_scheduled_functions">;
        },
        runAfter: async (delay: number, fn: unknown, args?: unknown) => {
          runAfter.push({ delay, fn, args });
          return "sched_after" as Id<"_scheduled_functions">;
        },
        cancel: async () => undefined,
      } as unknown as MutationCtx["scheduler"];
      return { scheduler, runAt, runAfter };
    };

    // Attempts 1..4 fail and schedule exponential backoff toward attempts 2..5.
    const expectedDelays = [
      BAN_LIFT_RETRY_DELAY_MS,
      BAN_LIFT_RETRY_DELAY_MS * 2,
      BAN_LIFT_RETRY_DELAY_MS * 4,
      BAN_LIFT_RETRY_DELAY_MS * 8,
    ];
    for (let attempt = 1; attempt <= MAX_BAN_LIFT_ATTEMPTS - 1; attempt++) {
      const spy = makeSchedulerSpy();
      const result = await t.run((c) =>
        liftExpiredBan(
          {
            ...c,
            scheduler: spy.scheduler,
            runMutation: async () => {
              throw new Error("mirror unavailable");
            },
          },
          {
            profileId: makerId,
            expectedBanExpiresAt: expiredAt,
            ...(attempt === 1 ? {} : { attempt }),
          },
        ),
      );
      expect(result).toEqual({ lifted: false, rescheduled: true });
      expect(spy.runAfter).toHaveLength(1);
      expect(spy.runAfter[0]?.delay).toBe(expectedDelays[attempt - 1]);
      expect(spy.runAfter[0]?.args).toMatchObject({
        profileId: makerId,
        expectedBanExpiresAt: expiredAt,
        attempt: attempt + 1,
      });
      expect(spy.runAt).toHaveLength(0);
    }

    // Attempt 5 fails closed: no further retry, profile stays suspended, and a
    // sanitized audit row records the exhaustion.
    const exhaustedSpy = makeSchedulerSpy();
    const exhausted = await t.run((c) =>
      liftExpiredBan(
        {
          ...c,
          scheduler: exhaustedSpy.scheduler,
          runMutation: async () => {
            throw new Error(
              "mirror broke token=supersecret for user@example.com",
            );
          },
        },
        {
          profileId: makerId,
          expectedBanExpiresAt: expiredAt,
          attempt: MAX_BAN_LIFT_ATTEMPTS,
        },
      ),
    );
    expect(exhausted).toEqual({ lifted: false, rescheduled: false });
    expect(exhaustedSpy.runAfter).toHaveLength(0);
    expect(exhaustedSpy.runAt).toHaveLength(0);
    const stillSuspended = await t.run((c) => c.db.get("userProfile", makerId));
    expect(stillSuspended).toMatchObject({
      accountStatus: "suspended",
      banReason: "retry target",
      banExpiresAt: expiredAt,
    });
    const audits = await t.run(async (c) => {
      const rows = await c.db.query("auditEvents").collect();
      return rows.filter(
        (row) =>
          row.action === "profile.banExpiryFailed" && row.targetId === makerId,
      );
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: "profile.banExpiryFailed",
      targetType: "userProfile",
      targetId: makerId,
    });
    expect(audits[0]?.actorProfileId).toBeUndefined();
    const details = audits[0]?.details ?? "";
    expect(details).toContain(`attempt=${MAX_BAN_LIFT_ATTEMPTS}`);
    expect(details).toContain(`maxAttempts=${MAX_BAN_LIFT_ATTEMPTS}`);
    expect(details).toContain(`expectedBanExpiresAt=${expiredAt}`);
    expect(details).toContain("token=[redacted]");
    expect(details).not.toContain("supersecret");
    expect(details).not.toContain("user@example.com");

    // Early-fire reschedule preserves attempt (without incrementing) and omits
    // it when the original schedule did not carry one.
    const futureExpiry = base + 60_000;
    await t.run((c) =>
      c.db.patch("userProfile", makerId, { banExpiresAt: futureExpiry }),
    );
    const earlySpy = makeSchedulerSpy();
    await withFakeClock(base, async () => {
      const early = await t.run((c) =>
        liftExpiredBan(
          { ...c, scheduler: earlySpy.scheduler },
          {
            profileId: makerId,
            expectedBanExpiresAt: futureExpiry,
            attempt: 3,
          },
        ),
      );
      expect(early).toEqual({ lifted: false, rescheduled: true });
    });
    expect(earlySpy.runAt).toHaveLength(1);
    expect(earlySpy.runAt[0]?.ts).toBe(futureExpiry);
    expect(earlySpy.runAt[0]?.args).toMatchObject({
      profileId: makerId,
      expectedBanExpiresAt: futureExpiry,
      attempt: 3,
    });
    expect(earlySpy.runAfter).toHaveLength(0);

    const initialSpy = makeSchedulerSpy();
    await withFakeClock(base, async () => {
      const early = await t.run((c) =>
        liftExpiredBan(
          { ...c, scheduler: initialSpy.scheduler },
          { profileId: makerId, expectedBanExpiresAt: futureExpiry },
        ),
      );
      expect(early).toEqual({ lifted: false, rescheduled: true });
    });
    expect(initialSpy.runAt).toHaveLength(1);
    expect(initialSpy.runAt[0]?.args).not.toHaveProperty("attempt");

    // Early-fire without a scheduler reports rescheduled: false honestly.
    await withFakeClock(base, async () => {
      const earlyNoSched = await t.run((c) =>
        liftExpiredBan(
          { db: c.db, runMutation: c.runMutation },
          { profileId: makerId, expectedBanExpiresAt: futureExpiry },
        ),
      );
      expect(earlyNoSched).toEqual({ lifted: false, rescheduled: false });
    });

    // Near MAX_DATE_MS, retry delay clamps to remaining representable time;
    // at MAX_DATE_MS itself, retry cannot be scheduled and fails closed with audit.
    const maxEdgeExpiry = MAX_DATE_MS - 20_000;
    await t.run((c) =>
      c.db.patch("userProfile", makerId, {
        accountStatus: "suspended",
        banExpiresAt: maxEdgeExpiry,
      }),
    );
    const clampSpy = makeSchedulerSpy();
    await withFakeClock(MAX_DATE_MS - 10_000, async () => {
      const clamped = await t.run((c) =>
        liftExpiredBan(
          {
            ...c,
            scheduler: clampSpy.scheduler,
            runMutation: async () => {
              throw new Error("mirror down at boundary");
            },
          },
          { profileId: makerId, expectedBanExpiresAt: maxEdgeExpiry },
        ),
      );
      expect(clamped).toEqual({ lifted: false, rescheduled: true });
    });
    expect(clampSpy.runAfter).toHaveLength(1);
    expect(clampSpy.runAfter[0]?.delay).toBe(10_000);

    const atCapSpy = makeSchedulerSpy();
    await withFakeClock(MAX_DATE_MS, async () => {
      const atCap = await t.run((c) =>
        liftExpiredBan(
          {
            ...c,
            scheduler: atCapSpy.scheduler,
            runMutation: async () => {
              throw new Error("mirror down at MAX_DATE_MS");
            },
          },
          { profileId: makerId, expectedBanExpiresAt: maxEdgeExpiry },
        ),
      );
      expect(atCap).toEqual({ lifted: false, rescheduled: false });
    });
    expect(atCapSpy.runAfter).toHaveLength(0);

    // Invalid attempt values (including > MAX_BAN_LIFT_ATTEMPTS) are rejected.
    for (const invalidAttempt of [0, -1, 1.5, MAX_BAN_LIFT_ATTEMPTS + 1]) {
      await expect(
        t.mutation(internal.identity.profiles.liftExpiredBanInternal, {
          profileId: makerId,
          expectedBanExpiresAt: futureExpiry,
          attempt: invalidAttempt,
        }),
      ).rejects.toThrow(/attempt must be an integer between 1 and 5/);
    }
  });
});
