import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { api, components, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { createAuthOptions } from "../convex/auth";
import { isProfileSuspendedProfile } from "../convex/identity/service/profiles";
import { resolveTestSubject, setupUsers } from "./helper";
import { withEnv } from "./testEnv";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function createBetterAuthUser(
  t: Ctx["t"],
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

async function getBetterAuthUser(t: Ctx["t"], id: string) {
  return await t.run(async (ctx) => {
    const user = await ctx.runQuery(components.betterAuth.adapter.findOne, {
      model: "user",
      where: [{ field: "_id", value: id }],
    });
    return user as {
      _id: string;
      email?: string;
      emailVerified?: boolean;
      role?: string | null;
      banned?: boolean | null;
      banReason?: string | null;
      banExpires?: number | null;
    } | null;
  });
}

async function createAuthUser(
  ctx: Ctx,
  data: {
    name: string;
    email: string;
    emailVerified?: boolean;
    privileges?: Array<"platform.admin" | "org.create">;
    role?: string;
  },
) {
  const authId = await createBetterAuthUser(ctx.t, {
    name: data.name,
    email: data.email,
    emailVerified: data.emailVerified,
    role: data.role,
  });
  const privileges = data.privileges ?? [];
  const profileId = await ctx.t.run((c) =>
    c.db.insert("userProfile", {
      userId: authId,
      name: data.name,
      email: data.email,
      privileges,
      platformAdmin: privileges.includes("platform.admin"),
      accountStatus: "active",
    }),
  );
  return {
    authId,
    profileId,
    t: ctx.t.withIdentity({ subject: authId, name: data.name }),
  };
}

async function createProfileOnly(
  t: Ctx["t"],
  data: {
    userId: string;
    name: string;
    email: string;
    privileges?: Array<"platform.admin" | "org.create">;
  },
): Promise<Id<"userProfile">> {
  return await t.run((c) => {
    const privileges = data.privileges ?? [];
    return c.db.insert("userProfile", {
      userId: data.userId,
      name: data.name,
      email: data.email,
      privileges,
      platformAdmin: privileges.includes("platform.admin"),
      accountStatus: "active",
    });
  });
}

async function createOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function insertMembership(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
  role: "owner" | "admin" | "staff" | "member",
  status: "active" | "suspended" = "active",
): Promise<Id<"memberships">> {
  return await ctx.t.run((c) =>
    c.db.insert("memberships", {
      organizationId,
      userProfileId,
      role,
      status,
    }),
  );
}

async function profileIdBySubject(
  t: Ctx["t"],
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

async function auditEventsFor(
  ctx: Ctx,
  filter: { action: string; targetId?: string },
) {
  return await ctx.t.run(async (c) => {
    const rows = await c.db.query("auditEvents").collect();
    return rows.filter(
      (r) =>
        r.action === filter.action &&
        (filter.targetId === undefined || r.targetId === filter.targetId),
    );
  });
}

describe("identity + auth review regressions (P1/P2)", () => {
  test("last-admin guard queries by_platformAdmin bounded index instead of scanning userProfile", () => {
    const source = readFileSync(
      path.resolve("convex/identity/service/profiles.ts"),
      "utf8",
    );
    expect(source).toContain('withIndex("by_platformAdmin"');
    expect(source).toContain('.eq("platformAdmin", true)');
    expect(source).toContain(".take(MAX_PLATFORM_ADMIN_ROWS + 1)");
    expect(source).toContain("assertBoundedRows(");
    expect(source).not.toMatch(/query\("userProfile"\)\s*\.collect\(\)/);
  });

  test("Better Auth admin plugin and first-user hook are not registered; BA role never grants app privileges", async () => {
    const source = readFileSync(path.resolve("convex/auth.ts"), "utf8");
    expect(source).not.toMatch(/["']better-auth\/plugins["']/);
    expect(source).not.toMatch(/\badmin\(\)/);
    expect(source).not.toContain("databaseHooks");

    const options = (await withEnv(
      { CURRENT_SITE_URL: "https://auth-review.example.test" },
      () => createAuthOptions({} as never),
    )) as {
      plugins?: Array<{ id?: string }>;
      databaseHooks?: unknown;
    };
    expect(options.databaseHooks).toBeUndefined();
    expect(options.plugins?.some((plugin) => plugin.id === "admin")).toBe(
      false,
    );
    expect(options.plugins?.map((plugin) => plugin.id)).toEqual([
      "oauth-proxy",
      "convex",
    ]);

    // A Better Auth user document with role "admin" still gets no app
    // privileges unless the explicit email allowlist matched at upsert.
    const ctx = await setupUsers();
    const baAdmin = await createAuthUser(ctx, {
      name: "Shadow Admin",
      email: "shadow-admin@example.com",
      role: "admin",
    });
    await expect(
      baAdmin.t.mutation(api.identity.organizations.createOrganization, {
        name: "Shadow Org",
      }),
    ).rejects.toThrow(/org.create/);
    const profile = await ctx.t.run((c) =>
      c.db.get("userProfile", baAdmin.profileId),
    );
    expect(profile?.privileges ?? []).toEqual([]);
  });

  test("expired temp ban persisted state is cleaned on unban with audit; permanent ban and tombstone rules hold", async () => {
    const ctx = await setupUsers();
    const target = await createAuthUser(ctx, {
      name: "Temp Ban",
      email: "temp-ban@example.com",
    });

    await ctx.tAera.mutation(api.identity.profiles.requestBanUser, {
      profileId: target.profileId,
      reason: "cool off",
      expiresInSeconds: 1,
    });
    // Deterministically simulate the temp ban having expired.
    const expiredAt = Date.now() - 1_000;
    await ctx.t.run(async (c) => {
      await c.db.patch("userProfile", target.profileId, {
        banExpiresAt: expiredAt,
      });
      await c.runMutation(components.betterAuth.adapter.updateOne, {
        input: {
          model: "user",
          where: [{ field: "_id", value: target.authId }],
          update: { banExpires: expiredAt },
        },
      });
    });
    // Logically lifted: the expired profile can act even before cleanup.
    const beforeCleanup = await target.t.query(
      api.identity.profiles.getMyProfile,
      {},
    );
    expect(beforeCleanup._id).toBe(target.profileId);

    await ctx.tAera.mutation(api.identity.profiles.requestUnbanUser, {
      profileId: target.profileId,
    });
    const cleaned = await ctx.t.run((c) =>
      c.db.get("userProfile", target.profileId),
    );
    expect(cleaned?.accountStatus).toBe("active");
    expect(cleaned?.banReason).toBeUndefined();
    expect(cleaned?.banExpiresAt).toBeUndefined();
    const baAfterUnban = await getBetterAuthUser(ctx.t, target.authId);
    expect(baAfterUnban?.banned).toBe(false);
    expect(baAfterUnban?.banReason).toBeNull();
    expect(baAfterUnban?.banExpires).toBeNull();
    const unbanAudits = await auditEventsFor(ctx, {
      action: "profile.unban",
      targetId: target.profileId,
    });
    expect(unbanAudits).toHaveLength(1);
    expect(unbanAudits[0]?.details).toBe("cool off");

    // Second unban is a no-op (no extra audit).
    await ctx.tAera.mutation(api.identity.profiles.requestUnbanUser, {
      profileId: target.profileId,
    });
    expect(
      (
        await auditEventsFor(ctx, {
          action: "profile.unban",
          targetId: target.profileId,
        })
      ).length,
    ).toBe(1);

    // Permanent ban still works and clears expiry fields.
    await ctx.tAera.mutation(api.identity.profiles.requestBanUser, {
      profileId: target.profileId,
      reason: "permanent",
    });
    const permanent = await ctx.t.run((c) =>
      c.db.get("userProfile", target.profileId),
    );
    expect(permanent?.accountStatus).toBe("suspended");
    expect(permanent?.banExpiresAt).toBeUndefined();
    await ctx.tAera.mutation(api.identity.profiles.requestUnbanUser, {
      profileId: target.profileId,
    });
    expect(
      (await ctx.t.run((c) => c.db.get("userProfile", target.profileId)))
        ?.accountStatus,
    ).toBe("active");

    // A normal ban reason "Account deleted" is not a tombstone and is liftable.
    await ctx.tAera.mutation(api.identity.profiles.requestBanUser, {
      profileId: target.profileId,
      reason: "Account deleted",
    });
    await ctx.tAera.mutation(api.identity.profiles.requestUnbanUser, {
      profileId: target.profileId,
    });
    const reasonUnbanned = await ctx.t.run((c) =>
      c.db.get("userProfile", target.profileId),
    );
    expect(reasonUnbanned?.accountStatus).toBe("active");
    expect(reasonUnbanned?.banReason).toBeUndefined();

    // Explicit auth-delete tombstone blocks unban.
    await ctx.t.mutation(
      internal.identity.profiles.suspendProfileOnAuthDelete,
      {
        authUserId: target.authId,
      },
    );
    const tombstoned = await ctx.t.run((c) =>
      c.db.get("userProfile", target.profileId),
    );
    expect(tombstoned?.accountDeletedAt).toEqual(expect.any(Number));
    await expect(
      ctx.tAera.mutation(api.identity.profiles.requestUnbanUser, {
        profileId: target.profileId,
      }),
    ).rejects.toThrow(/deleted account/);
  });

  test("tombstone gate: deleted accounts stay rejected after ban expiry and cannot be banned/unbanned", async () => {
    const ctx = await setupUsers();
    const target = await createAuthUser(ctx, {
      name: "Tombstone Gate",
      email: "tombstone-gate@example.com",
    });

    // Timed ban, then the legitimate tombstone setter (auth-delete path).
    await ctx.tAera.mutation(api.identity.profiles.requestBanUser, {
      profileId: target.profileId,
      reason: "cool off",
      expiresInSeconds: 3600,
    });
    await ctx.t.mutation(
      internal.identity.profiles.suspendProfileOnAuthDelete,
      { authUserId: target.authId },
    );
    // Simulate the timed ban having expired while the tombstone remains:
    // expiry must not resurrect the deleted account anywhere.
    await ctx.t.run(async (c) => {
      await c.db.patch("userProfile", target.profileId, {
        accountStatus: "suspended",
        banExpiresAt: Date.now() - 1_000,
      });
    });
    expect(
      isProfileSuspendedProfile(
        await ctx.t.run((c) => c.db.get("userProfile", target.profileId)),
        Date.now(),
      ),
    ).toBe(true);
    await expect(
      target.t.query(api.identity.profiles.getMyProfile, {}),
    ).rejects.toThrow(/deleted/);
    await expect(target.t.query(api.auth.getCurrentUser, {})).rejects.toThrow(
      /deleted/,
    );

    // Even an active-status row with only the tombstone set is rejected.
    await ctx.t.run(async (c) => {
      await c.db.patch("userProfile", target.profileId, {
        accountStatus: "active",
        banReason: undefined,
        banExpiresAt: undefined,
      });
    });
    await expect(
      target.t.query(api.identity.profiles.getMyProfile, {}),
    ).rejects.toThrow(/deleted/);

    // Ban-state helpers reject tombstones on both branches.
    await expect(
      ctx.t.mutation(internal.identity.profiles.applyProfileBanState, {
        profileId: target.profileId,
        suspended: false,
      }),
    ).rejects.toThrow(/deleted/);
    await expect(
      ctx.t.mutation(internal.identity.profiles.applyProfileBanState, {
        profileId: target.profileId,
        suspended: true,
        reason: "again",
      }),
    ).rejects.toThrow(/deleted/);
    await expect(
      ctx.tAera.mutation(api.identity.profiles.requestUnbanUser, {
        profileId: target.profileId,
      }),
    ).rejects.toThrow(/deleted account/);
    await expect(
      ctx.tAera.mutation(api.identity.profiles.requestBanUser, {
        profileId: target.profileId,
        reason: "again",
      }),
    ).rejects.toThrow(/deleted account/);

    // The tombstone row itself is untouched by the rejected attempts.
    const tombstoned = await ctx.t.run((c) =>
      c.db.get("userProfile", target.profileId),
    );
    expect(tombstoned?.accountDeletedAt).toEqual(expect.any(Number));
    expect(tombstoned?.accountStatus).toBe("active");
  });

  test("org admins can suspend/unsuspend members but not owners; nonmembers denied; platformAdmin member manages org", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Member Policy Lab");
    const targetId = await createProfileOnly(ctx.t, {
      userId: "member-policy-target",
      name: "Policy Target",
      email: "policy-target@example.com",
    });
    const targetMembershipId = await insertMembership(
      ctx,
      organizationId,
      targetId,
      "member",
    );
    const adminId = await createProfileOnly(ctx.t, {
      userId: "member-policy-admin",
      name: "Policy Admin",
      email: "policy-admin@example.com",
    });
    await insertMembership(ctx, organizationId, adminId, "admin");
    const tAdmin = ctx.t.withIdentity({
      subject: "member-policy-admin",
      name: "Policy Admin",
    });
    const nonMemberId = await createProfileOnly(ctx.t, {
      userId: "member-policy-nonmember",
      name: "Policy Nonmember",
      email: "policy-nonmember@example.com",
    });
    const tNonMember = ctx.t.withIdentity({
      subject: "member-policy-nonmember",
      name: "Policy Nonmember",
    });
    expect(nonMemberId).toBeDefined();

    const makerId = await profileIdBySubject(ctx.t, "3");
    const ownerMembership = await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("memberships")
        .withIndex("by_org_user", (q) =>
          q.eq("organizationId", organizationId).eq("userProfileId", makerId),
        )
        .first();
      if (!rows) throw new Error("owner membership missing");
      return rows;
    });

    await expect(
      tNonMember.mutation(api.identity.memberships.suspendMember, {
        organizationId,
        membershipId: targetMembershipId,
      }),
    ).rejects.toThrow(/Not a member/);

    // Org admin can suspend and unsuspend a plain member.
    await tAdmin.mutation(api.identity.memberships.suspendMember, {
      organizationId,
      membershipId: targetMembershipId,
    });
    expect(
      (await ctx.t.run((c) => c.db.get("memberships", targetMembershipId)))
        ?.status,
    ).toBe("suspended");
    await tAdmin.mutation(api.identity.memberships.unsuspendMember, {
      organizationId,
      membershipId: targetMembershipId,
    });
    expect(
      (await ctx.t.run((c) => c.db.get("memberships", targetMembershipId)))
        ?.status,
    ).toBe("active");

    // Org admin can change a member's role, but cannot touch owners or grant owner.
    await tAdmin.mutation(api.identity.memberships.updateMemberRole, {
      organizationId,
      membershipId: targetMembershipId,
      role: "staff",
    });
    await expect(
      tAdmin.mutation(api.identity.memberships.updateMemberRole, {
        organizationId,
        membershipId: targetMembershipId,
        role: "owner",
      }),
    ).rejects.toThrow(/Only an owner/);
    await expect(
      tAdmin.mutation(api.identity.memberships.updateMemberRole, {
        organizationId,
        membershipId: ownerMembership._id,
        role: "member",
      }),
    ).rejects.toThrow(/Only an owner/);
    await expect(
      tAdmin.mutation(api.identity.memberships.removeMember, {
        organizationId,
        membershipId: ownerMembership._id,
      }),
    ).rejects.toThrow(/Only an owner/);
    await expect(
      tAdmin.mutation(api.identity.memberships.suspendMember, {
        organizationId,
        membershipId: ownerMembership._id,
      }),
    ).rejects.toThrow(/Forbidden: insufficient-role/);

    // platform.admin org member (role "member") can invite/update/role/remove/suspend/archive.
    const aeraId = await profileIdBySubject(ctx.t, "2");
    await insertMembership(ctx, organizationId, aeraId, "member");
    await ctx.tAera.mutation(api.identity.memberships.inviteMember, {
      organizationId,
      email: "platform-invited@example.com",
      role: "member",
    });
    await ctx.tAera.mutation(api.identity.organizations.updateOrganization, {
      organizationId,
      name: "Platform Renamed Lab",
    });
    await ctx.tAera.mutation(api.identity.memberships.updateMemberRole, {
      organizationId,
      membershipId: targetMembershipId,
      role: "admin",
    });
    await ctx.tAera.mutation(api.identity.memberships.suspendMember, {
      organizationId,
      membershipId: targetMembershipId,
    });
    await ctx.tAera.mutation(api.identity.memberships.unsuspendMember, {
      organizationId,
      membershipId: targetMembershipId,
    });
    const assignable = await ctx.tAera.query(
      api.identity.memberships.listAssignableStaff,
      { organizationId },
    );
    expect(Array.isArray(assignable)).toBe(true);
    const membersList = await ctx.tAera.query(
      api.identity.memberships.listMembers,
      { organizationId },
    );
    expect(membersList.find((m) => m.userProfileId === aeraId)?.email).toBe(
      "delivered+aera@resend.dev",
    );
    await ctx.tAera.mutation(api.identity.memberships.removeMember, {
      organizationId,
      membershipId: targetMembershipId,
    });
    await ctx.tAera.mutation(api.identity.organizations.archiveOrganization, {
      organizationId,
    });
    const archivedOrg = await ctx.t.run((c) =>
      c.db.get("organizations", organizationId),
    );
    expect(archivedOrg?.status).toBe("archived");
  });

  test("inviteMember uses bounded case-insensitive email lookup, prefers active profiles, and ignores tombstoned duplicates", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Invite Lookup Lab");

    const caseMember = await createProfileOnly(ctx.t, {
      userId: "invite-case-member",
      name: "Case Member",
      email: "Case.Member@Example.COM",
    });
    await insertMembership(ctx, organizationId, caseMember, "member");
    await expect(
      ctx.tMaker.mutation(api.identity.memberships.inviteMember, {
        organizationId,
        email: "case.member@example.com",
        role: "member",
      }),
    ).rejects.toThrow(/already a member/);

    // Partial token overlap is not treated as a match.
    await ctx.tMaker.mutation(api.identity.memberships.inviteMember, {
      organizationId,
      email: "case.member+other@example.com",
      role: "member",
    });

    // Tombstoned duplicate has a membership, active duplicate does not: the
    // active profile wins and the invite succeeds.
    await createProfileOnly(ctx.t, {
      userId: "invite-active-dup",
      name: "Active Dup",
      email: "dupe@example.com",
    });
    const tombstoneDupId = await ctx.t.run((c) =>
      c.db.insert("userProfile", {
        userId: "invite-tombstone-dup",
        name: "Tombstone Dup",
        email: "DUPE@example.com",
        privileges: [],
        platformAdmin: false,
        accountStatus: "suspended",
        banReason: "Account deleted",
        accountDeletedAt: Date.now(),
      }),
    );
    await insertMembership(ctx, organizationId, tombstoneDupId, "member");
    const dupeInvite = await ctx.tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId,
        email: "dupe@example.com",
        role: "member",
      },
    );
    expect(dupeInvite.invitationId).toBeDefined();

    // Active duplicate already a member still blocks even with a tombstone copy.
    const activeMemberId = await createProfileOnly(ctx.t, {
      userId: "invite-active-member",
      name: "Active Member",
      email: "dupe2@example.com",
    });
    await insertMembership(ctx, organizationId, activeMemberId, "member");
    const tombstoneDup2 = await ctx.t.run((c) =>
      c.db.insert("userProfile", {
        userId: "invite-tombstone-dup2",
        name: "Tombstone Dup 2",
        email: "dupe2@example.com",
        privileges: [],
        platformAdmin: false,
        accountStatus: "suspended",
        banReason: "Account deleted",
        accountDeletedAt: Date.now(),
      }),
    );
    await insertMembership(ctx, organizationId, tombstoneDup2, "member");
    await expect(
      ctx.tMaker.mutation(api.identity.memberships.inviteMember, {
        organizationId,
        email: "DUPE2@EXAMPLE.COM",
        role: "member",
      }),
    ).rejects.toThrow(/already a member/);

    // Case-insensitive invitation acceptance with a matching verified auth email.
    const invitee = await createAuthUser(ctx, {
      name: "Case Invitee",
      email: "Case.Invitee@Example.COM",
    });
    const invited = await ctx.tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId,
        email: "case.invitee@example.com",
        role: "staff",
      },
    );
    const accepted = await invitee.t.mutation(
      api.identity.memberships.acceptInvitation,
      { invitationId: invited.invitationId },
    );
    expect(accepted.alreadyMember).toBe(false);
    const membership = await ctx.t.run((c) =>
      c.db.get("memberships", accepted.membershipId as Id<"memberships">),
    );
    expect(membership?.role).toBe("staff");
  });

  test("acceptInvitation fails closed for orphan profiles, unverified auth users, and email mismatches", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Accept Fail Closed Lab");

    // Orphan profile: no Better Auth user row.
    const orphanId = await createProfileOnly(ctx.t, {
      userId: "orphan-auth-id",
      name: "Orphan",
      email: "orphan@example.com",
    });
    const orphanInvite = await ctx.tMaker.mutation(
      api.identity.memberships.inviteMember,
      { organizationId, email: "orphan@example.com", role: "member" },
    );
    const tOrphan = ctx.t.withIdentity({
      subject: "orphan-auth-id",
      name: "Orphan",
    });
    await expect(
      tOrphan.mutation(api.identity.memberships.acceptInvitation, {
        invitationId: orphanInvite.invitationId,
      }),
    ).rejects.toThrow(/Account not found/);
    const orphanInvitation = await ctx.t.run((c) =>
      c.db.get("invitations", orphanInvite.invitationId),
    );
    expect(orphanInvitation?.status).toBe("pending");
    const orphanMemberships = await ctx.t.run((c) =>
      c.db
        .query("memberships")
        .withIndex("by_org_user", (q) =>
          q.eq("organizationId", organizationId).eq("userProfileId", orphanId),
        )
        .collect(),
    );
    expect(orphanMemberships).toHaveLength(0);

    // Unverified auth user is rejected; once verified the acceptance succeeds.
    const unverified = await createAuthUser(ctx, {
      name: "Unverified",
      email: "unverified-accept@example.com",
      emailVerified: false,
    });
    const unverifiedInvite = await ctx.tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId,
        email: "unverified-accept@example.com",
        role: "member",
      },
    );
    await expect(
      unverified.t.mutation(api.identity.memberships.acceptInvitation, {
        invitationId: unverifiedInvite.invitationId,
      }),
    ).rejects.toThrow(/verified/);
    await ctx.t.run((c) =>
      c.runMutation(components.betterAuth.adapter.updateOne, {
        input: {
          model: "user",
          where: [{ field: "_id", value: unverified.authId }],
          update: { emailVerified: true },
        },
      }),
    );
    const verifiedAccept = await unverified.t.mutation(
      api.identity.memberships.acceptInvitation,
      { invitationId: unverifiedInvite.invitationId },
    );
    expect(verifiedAccept.alreadyMember).toBe(false);

    // Profile email matches the invitation, but the auth email differs.
    const mismatch = await createAuthUser(ctx, {
      name: "Mismatch",
      email: "auth-other@example.com",
    });
    await ctx.t.run((c) =>
      c.db.patch("userProfile", mismatch.profileId, {
        email: "mismatch@example.com",
      }),
    );
    const mismatchInvite = await ctx.tMaker.mutation(
      api.identity.memberships.inviteMember,
      { organizationId, email: "mismatch@example.com", role: "member" },
    );
    await expect(
      mismatch.t.mutation(api.identity.memberships.acceptInvitation, {
        invitationId: mismatchInvite.invitationId,
      }),
    ).rejects.toThrow(/does not match/);
  });

  test("audit gaps: auto-join, already-member acceptance, and removeMember snapshot", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrg(ctx, "Audit Gaps Lab");
    await ctx.t.run((c) =>
      c.db.patch("organizations", orgId, { autoJoinRole: "member" }),
    );

    const autoProfileId = await ctx.t.mutation(
      internal.identity.profiles.upsertProfileFromAuthUser,
      {
        authUserId: "audit-auto-join",
        name: "Auto Join Audit",
        email: "autojoin-audit@example.com",
      },
    );
    const autoMembership = await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("memberships")
        .withIndex("by_user", (q) => q.eq("userProfileId", autoProfileId))
        .collect();
      return rows.find((r) => r.organizationId === orgId);
    });
    expect(autoMembership).toBeDefined();
    const autoAudits = await auditEventsFor(ctx, {
      action: "member.autoJoined",
      targetId: autoMembership?._id,
    });
    expect(autoAudits).toHaveLength(1);
    expect(autoAudits[0]).toMatchObject({
      organizationId: orgId,
      actorProfileId: autoProfileId,
      targetType: "membership",
    });
    expect(autoAudits[0]?.details).toContain(`profile=${autoProfileId}`);
    expect(autoAudits[0]?.details).toContain("role=member");

    // Already-member branch writes an audit row.
    const member = await createAuthUser(ctx, {
      name: "Already Member",
      email: "already-member@example.com",
    });
    const invite = await ctx.tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId: orgId,
        email: "already-member@example.com",
        role: "member",
      },
    );
    const existingMembershipId = await insertMembership(
      ctx,
      orgId,
      member.profileId,
      "member",
    );
    const accepted = await member.t.mutation(
      api.identity.memberships.acceptInvitation,
      { invitationId: invite.invitationId },
    );
    expect(accepted.alreadyMember).toBe(true);
    expect(accepted.membershipId).toBe(existingMembershipId);
    const acceptedAudits = await auditEventsFor(ctx, {
      action: "member.invitationAccepted",
      targetId: invite.invitationId,
    });
    expect(acceptedAudits).toHaveLength(1);
    expect(acceptedAudits[0]?.organizationId).toBe(orgId);
    expect(acceptedAudits[0]?.details).toContain("alreadyMember");

    // removeMember audit includes target profile id/email/role snapshot.
    await ctx.tMaker.mutation(api.identity.memberships.removeMember, {
      organizationId: orgId,
      membershipId: existingMembershipId,
    });
    const removedAudits = await auditEventsFor(ctx, {
      action: "member.removed",
      targetId: existingMembershipId,
    });
    expect(removedAudits).toHaveLength(1);
    expect(removedAudits[0]?.details).toContain(`profile=${member.profileId}`);
    expect(removedAudits[0]?.details).toContain(
      "email=already-member@example.com",
    );
    expect(removedAudits[0]?.details).toContain("role=member");
  });

  test("updateMyProfile validates bounded names, releases replaced profile picture claims, and is rate limited", async () => {
    const ctx = await setupUsers();
    const makerId = ctx.makerId;

    await expect(
      ctx.tMaker.mutation(api.identity.profiles.updateMyProfile, {
        name: "x".repeat(201),
      }),
    ).rejects.toThrow(/at most 200/);
    await expect(
      ctx.tMaker.mutation(api.identity.profiles.updateMyProfile, {
        name: "Bad\nName",
      }),
    ).rejects.toThrow(/control characters/);
    await expect(
      ctx.tMaker.mutation(api.identity.profiles.updateMyProfile, {
        name: "   ",
      }),
    ).rejects.toThrow(/empty/);

    const insertClean = async (name: string) =>
      await ctx.t.run(async (c) => {
        const storageId = await c.storage.store(
          new Blob([name], { type: "image/png" }),
        );
        const fileId = await c.db.insert("fileRecords", {
          storageId,
          originalName: name,
          mimeType: "image/png",
          status: "pending",
          moderationStatus: "clean",
          uploadedBy: makerId,
        });
        return { fileId, storageId };
      });
    const first = await insertClean("first.png");
    const second = await insertClean("second.png");

    await ctx.tMaker.mutation(api.identity.profiles.updateMyProfile, {
      profilePic: first.storageId,
    });
    const firstClaimed = await ctx.t.run((c) =>
      c.db.get("fileRecords", first.fileId),
    );
    expect(firstClaimed).toMatchObject({
      status: "claimed",
      claimedByType: "userProfile",
      claimedById: makerId,
    });

    await ctx.tMaker.mutation(api.identity.profiles.updateMyProfile, {
      profilePic: second.storageId,
    });
    const firstAfterReplace = await ctx.t.run((c) =>
      c.db.get("fileRecords", first.fileId),
    );
    expect(firstAfterReplace?.status).toBe("pending");
    expect(firstAfterReplace?.claimedByType).toBeUndefined();
    expect(firstAfterReplace?.claimedById).toBeUndefined();
    const secondClaimed = await ctx.t.run((c) =>
      c.db.get("fileRecords", second.fileId),
    );
    expect(secondClaimed).toMatchObject({
      status: "claimed",
      claimedByType: "userProfile",
      claimedById: makerId,
    });
    const profile = await ctx.t.run((c) => c.db.get("userProfile", makerId));
    expect(profile?.profilePic).toBe(second.storageId);
    const updatedAudits = await auditEventsFor(ctx, {
      action: "profile.updated",
      targetId: makerId,
    });
    expect(updatedAudits.length).toBeGreaterThanOrEqual(2);

    // Rate limiting is applied per user in the updateMyProfile bucket.
    const limitCtx = await setupUsers();
    let allowed = 0;
    let limited = 0;
    for (let i = 0; i < 20; i++) {
      try {
        await limitCtx.tMaker.mutation(api.identity.profiles.updateMyProfile, {
          name: `Rate Name ${i}`,
        });
        allowed++;
      } catch (error) {
        limited++;
        expect(String(error)).toMatch(/RateLimited|rate/i);
      }
    }
    expect(allowed).toBeGreaterThan(0);
    expect(limited).toBeGreaterThan(0);
  });

  test("removeMember cleans org comms memberships so re-invited users lose private conversation access", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Offboarding Lab");
    const target = await createAuthUser(ctx, {
      name: "Removed Member",
      email: "removed-member@example.com",
    });
    const invite = await ctx.tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId,
        email: "removed-member@example.com",
        role: "member",
      },
    );
    const accepted = await target.t.mutation(
      api.identity.memberships.acceptInvitation,
      { invitationId: invite.invitationId },
    );
    const membershipId = accepted.membershipId as Id<"memberships">;

    await withEnv(
      { ALLOW_UNMODERATED_TEXT: "true", OPENAI_API_KEY: undefined },
      async () => {
        const { conversationId } = await ctx.tMaker.mutation(
          api.comms.chat.createConversation,
          {
            organizationId,
            title: "Private Ops",
            visibility: "private",
            memberProfileIds: [target.profileId],
          },
        );
        const { threadId } = await ctx.tMaker.mutation(
          api.comms.chat.createThread,
          { organizationId, conversationId, title: "General" },
        );
        const beforeList = await target.t.query(
          api.comms.chat.listConversations,
          { organizationId },
        );
        expect(beforeList.some((c) => c._id === conversationId)).toBe(true);

        await ctx.tMaker.mutation(api.identity.memberships.removeMember, {
          organizationId,
          membershipId,
        });
        const leftoverCommsMembers = await ctx.t.run((c) =>
          c.db
            .query("commsMembers")
            .withIndex("by_org_user", (q) =>
              q
                .eq("organizationId", organizationId)
                .eq("userProfileId", target.profileId),
            )
            .collect(),
        );
        expect(leftoverCommsMembers).toHaveLength(0);

        // Re-invite and rejoin; private conversation must not come back.
        const reinvite = await ctx.tMaker.mutation(
          api.identity.memberships.inviteMember,
          {
            organizationId,
            email: "removed-member@example.com",
            role: "member",
          },
        );
        await target.t.mutation(api.identity.memberships.acceptInvitation, {
          invitationId: reinvite.invitationId,
        });
        const afterList = await target.t.query(
          api.comms.chat.listConversations,
          { organizationId },
        );
        expect(afterList.some((c) => c._id === conversationId)).toBe(false);
        await expect(
          target.t.mutation(api.comms.chat.sendMessage, {
            organizationId,
            conversationId,
            threadId,
            content: "still here?",
          }),
        ).rejects.toThrow(/Forbidden/);
      },
    );
  });
});
