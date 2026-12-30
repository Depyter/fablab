import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { api, components, internal } from "../convex/_generated/api";
import type { Doc, Id, TableNames } from "../convex/_generated/dataModel";
import { createAuthOptions } from "../convex/auth";
import { isProfileSuspendedProfile } from "../convex/identity/service/profiles";
import {
  addMember,
  createOrg,
  getFile,
  insertCleanFile,
  profileIdBySubject,
} from "./fixtures";
import {
  createBetterAuthUser,
  setupUsers,
  type TestActor,
  type TestSetup,
} from "./helper";
import { withEnv, withUnmoderatedText } from "./testEnv";

type Role = "owner" | "admin" | "staff" | "member";

const getDoc = <T extends TableNames>(ctx: TestSetup, table: T, id: Id<T>) =>
  ctx.t.run((c) => c.db.get(table, id));
const patchDoc = <T extends TableNames>(
  ctx: TestSetup,
  table: T,
  id: Id<T>,
  patch: Partial<Doc<T>>,
) => ctx.t.run((c) => c.db.patch(table, id, patch as never));
const throws = (p: Promise<unknown>, rx: RegExp) =>
  expect(p).rejects.toThrow(rx);

async function getBetterAuthUser(t: TestSetup["t"], id: string) {
  return t.run(async (ctx) => {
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

async function mkAuthUser(
  ctx: TestSetup,
  name: string,
  email: string,
  opts: { emailVerified?: boolean; role?: string } = {},
) {
  const authId = await createBetterAuthUser(ctx.t, { name, email, ...opts });
  const profileId = await ctx.t.run((c) =>
    c.db.insert("userProfile", {
      userId: authId,
      name,
      email,
      privileges: [],
      platformAdmin: false,
      accountStatus: "active",
    }),
  );
  return {
    authId,
    profileId,
    t: ctx.t.withIdentity({ subject: authId, name }),
  };
}

const mkProfile = (
  t: TestSetup["t"],
  userId: string,
  name: string,
  email: string,
) =>
  t.run((c) =>
    c.db.insert("userProfile", {
      userId,
      name,
      email,
      privileges: [],
      platformAdmin: false,
      accountStatus: "active",
    }),
  );

const insertMem = (
  ctx: TestSetup,
  org: Id<"organizations">,
  userProfileId: Id<"userProfile">,
  role: Role,
) =>
  ctx.t.run((c) =>
    c.db.insert("memberships", {
      organizationId: org,
      userProfileId,
      role,
      status: "active",
    }),
  );

const auditsFor = (ctx: TestSetup, action: string, targetId?: string) =>
  ctx.t.run(async (c) =>
    (await c.db.query("auditEvents").collect()).filter(
      (r) =>
        r.action === action &&
        (targetId === undefined || r.targetId === targetId),
    ),
  );

const banUser = (
  ctx: TestSetup,
  profileId: Id<"userProfile">,
  reason: string,
  expiresInSeconds?: number,
) =>
  ctx.tAera.mutation(api.identity.profiles.requestBanUser, {
    profileId,
    reason,
    ...(expiresInSeconds !== undefined ? { expiresInSeconds } : {}),
  });

const unbanUser = (ctx: TestSetup, profileId: Id<"userProfile">) =>
  ctx.tAera.mutation(api.identity.profiles.requestUnbanUser, { profileId });

const invite = (
  ctx: TestSetup,
  org: Id<"organizations">,
  email: string,
  role: "member" | "staff" = "member",
) =>
  ctx.tMaker.mutation(api.identity.memberships.inviteMember, {
    organizationId: org,
    email,
    role,
  });

const acceptInv = (actor: TestActor, invitationId: Id<"invitations">) =>
  actor.mutation(api.identity.memberships.acceptInvitation, { invitationId });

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
    )) as { plugins?: Array<{ id?: string }>; databaseHooks?: unknown };
    expect(options.databaseHooks).toBeUndefined();
    expect(options.plugins?.some((p) => p.id === "admin")).toBe(false);
    expect(options.plugins?.map((p) => p.id)).toEqual([
      "oauth-proxy",
      "convex",
    ]);

    const ctx = await setupUsers();
    const baAdmin = await mkAuthUser(
      ctx,
      "Shadow Admin",
      "shadow-admin@example.com",
      {
        role: "admin",
      },
    );
    await throws(
      baAdmin.t.mutation(api.identity.organizations.createOrganization, {
        name: "Shadow Org",
      }),
      /org.create/,
    );
    expect(
      (await getDoc(ctx, "userProfile", baAdmin.profileId))?.privileges ?? [],
    ).toEqual([]);
  });

  test("expired temp ban persisted state is cleaned on unban with audit; permanent ban and tombstone rules hold", async () => {
    const ctx = await setupUsers();
    const {
      authId,
      profileId: pId,
      t,
    } = await mkAuthUser(ctx, "Temp Ban", "temp-ban@example.com");
    const prof = () => getDoc(ctx, "userProfile", pId);

    await banUser(ctx, pId, "cool off", 1);
    const expiredAt = Date.now() - 1_000;
    await patchDoc(ctx, "userProfile", pId, { banExpiresAt: expiredAt });
    await ctx.t.run((c) =>
      c.runMutation(components.betterAuth.adapter.updateOne, {
        input: {
          model: "user",
          where: [{ field: "_id", value: authId }],
          update: { banExpires: expiredAt },
        },
      }),
    );
    expect((await t.query(api.identity.profiles.getMyProfile, {}))._id).toBe(
      pId,
    );

    await unbanUser(ctx, pId);
    const cleaned = await prof();
    expect(cleaned?.accountStatus).toBe("active");
    expect(cleaned?.banReason).toBeUndefined();
    expect(cleaned?.banExpiresAt).toBeUndefined();
    expect(await getBetterAuthUser(ctx.t, authId)).toMatchObject({
      banned: false,
      banReason: null,
      banExpires: null,
    });
    const unbanAudits = await auditsFor(ctx, "profile.unban", pId);
    expect(unbanAudits).toHaveLength(1);
    expect(unbanAudits[0]?.details).toBe("cool off");

    await unbanUser(ctx, pId);
    expect(await auditsFor(ctx, "profile.unban", pId)).toHaveLength(1);

    for (const reason of ["permanent", "Account deleted"]) {
      await banUser(ctx, pId, reason);
      const banned = await prof();
      expect(banned?.accountStatus).toBe("suspended");
      expect(banned?.banExpiresAt).toBeUndefined();
      await unbanUser(ctx, pId);
      const unbanned = await prof();
      expect(unbanned?.accountStatus).toBe("active");
      expect(unbanned?.banReason).toBeUndefined();
    }

    await ctx.t.mutation(
      internal.identity.profiles.suspendProfileOnAuthDelete,
      {
        authUserId: authId,
      },
    );
    expect((await prof())?.accountDeletedAt).toEqual(expect.any(Number));
    await throws(unbanUser(ctx, pId), /deleted account/);
  });

  test("tombstone gate: deleted accounts stay rejected after ban expiry and cannot be banned/unbanned", async () => {
    const ctx = await setupUsers();
    const {
      authId,
      profileId: pId,
      t,
    } = await mkAuthUser(ctx, "Tombstone Gate", "tombstone-gate@example.com");
    const prof = () => getDoc(ctx, "userProfile", pId);

    await banUser(ctx, pId, "cool off", 3600);
    await ctx.t.mutation(
      internal.identity.profiles.suspendProfileOnAuthDelete,
      {
        authUserId: authId,
      },
    );
    await patchDoc(ctx, "userProfile", pId, {
      accountStatus: "suspended",
      banExpiresAt: Date.now() - 1_000,
    });
    expect(isProfileSuspendedProfile(await prof(), Date.now())).toBe(true);
    await throws(t.query(api.identity.profiles.getMyProfile, {}), /deleted/);
    await throws(t.query(api.auth.getCurrentUser, {}), /deleted/);

    await patchDoc(ctx, "userProfile", pId, {
      accountStatus: "active",
      banReason: undefined,
      banExpiresAt: undefined,
    });
    await throws(t.query(api.identity.profiles.getMyProfile, {}), /deleted/);

    const banState = (suspended: boolean, reason?: string) =>
      ctx.t.mutation(internal.identity.profiles.applyProfileBanState, {
        profileId: pId,
        suspended,
        ...(reason ? { reason } : {}),
      });
    await throws(banState(false), /deleted/);
    await throws(banState(true, "again"), /deleted/);
    await throws(unbanUser(ctx, pId), /deleted account/);
    await throws(banUser(ctx, pId, "again"), /deleted account/);

    const tombstoned = await prof();
    expect(tombstoned?.accountDeletedAt).toEqual(expect.any(Number));
    expect(tombstoned?.accountStatus).toBe("active");
  });

  test("org admins can suspend/unsuspend members but not owners; nonmembers denied; platformAdmin member manages org", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Member Policy Lab");
    const targetId = await mkProfile(
      ctx.t,
      "member-policy-target",
      "Policy Target",
      "policy-target@example.com",
    );
    const mId = await insertMem(ctx, org, targetId, "member");
    const adminId = await mkProfile(
      ctx.t,
      "member-policy-admin",
      "Policy Admin",
      "policy-admin@example.com",
    );
    await addMember(ctx, org, adminId, "admin");
    const tAdmin = ctx.t.withIdentity({
      subject: "member-policy-admin",
      name: "Policy Admin",
    });
    const nonMemberId = await mkProfile(
      ctx.t,
      "member-policy-nonmember",
      "Policy Nonmember",
      "policy-nonmember@example.com",
    );
    const tNonMember = ctx.t.withIdentity({
      subject: "member-policy-nonmember",
      name: "Policy Nonmember",
    });
    expect(nonMemberId).toBeDefined();

    const makerId = await profileIdBySubject(ctx.t, "3");
    const ownerMem = await ctx.t.run(async (c) => {
      const row = await c.db
        .query("memberships")
        .withIndex("by_org_user", (q) =>
          q.eq("organizationId", org).eq("userProfileId", makerId),
        )
        .first();
      if (!row) throw new Error("owner membership missing");
      return row;
    });

    const suspend = (a: TestActor, membershipId: Id<"memberships">) =>
      a.mutation(api.identity.memberships.suspendMember, {
        organizationId: org,
        membershipId,
      });
    const unsuspend = (a: TestActor, membershipId: Id<"memberships">) =>
      a.mutation(api.identity.memberships.unsuspendMember, {
        organizationId: org,
        membershipId,
      });
    const setRole = (
      a: TestActor,
      membershipId: Id<"memberships">,
      role: Role,
    ) =>
      a.mutation(api.identity.memberships.updateMemberRole, {
        organizationId: org,
        membershipId,
        role,
      });
    const remove = (a: TestActor, membershipId: Id<"memberships">) =>
      a.mutation(api.identity.memberships.removeMember, {
        organizationId: org,
        membershipId,
      });

    await throws(suspend(tNonMember, mId), /Not a member/);
    await suspend(tAdmin, mId);
    expect((await getDoc(ctx, "memberships", mId))?.status).toBe("suspended");
    await unsuspend(tAdmin, mId);
    expect((await getDoc(ctx, "memberships", mId))?.status).toBe("active");

    await setRole(tAdmin, mId, "staff");
    await throws(setRole(tAdmin, mId, "owner"), /Only an owner/);
    await throws(setRole(tAdmin, ownerMem._id, "member"), /Only an owner/);
    await throws(remove(tAdmin, ownerMem._id), /Only an owner/);
    await throws(suspend(tAdmin, ownerMem._id), /Forbidden: insufficient-role/);

    const aeraId = await profileIdBySubject(ctx.t, "2");
    await addMember(ctx, org, aeraId, "member");
    await ctx.tAera.mutation(api.identity.memberships.inviteMember, {
      organizationId: org,
      email: "platform-invited@example.com",
      role: "member",
    });
    await ctx.tAera.mutation(api.identity.organizations.updateOrganization, {
      organizationId: org,
      name: "Platform Renamed Lab",
    });
    await setRole(ctx.tAera, mId, "admin");
    await suspend(ctx.tAera, mId);
    await unsuspend(ctx.tAera, mId);
    expect(
      Array.isArray(
        await ctx.tAera.query(api.identity.memberships.listAssignableStaff, {
          organizationId: org,
        }),
      ),
    ).toBe(true);
    const membersList = await ctx.tAera.query(
      api.identity.memberships.listMembers,
      {
        organizationId: org,
      },
    );
    expect(membersList.find((m) => m.userProfileId === aeraId)?.email).toBe(
      "delivered+aera@resend.dev",
    );
    await remove(ctx.tAera, mId);
    await ctx.tAera.mutation(api.identity.organizations.archiveOrganization, {
      organizationId: org,
    });
    expect((await getDoc(ctx, "organizations", org))?.status).toBe("archived");
  });

  test("inviteMember uses bounded case-insensitive email lookup, prefers active profiles, and ignores tombstoned duplicates", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Invite Lookup Lab");

    const caseMember = await mkProfile(
      ctx.t,
      "invite-case-member",
      "Case Member",
      "Case.Member@Example.COM",
    );
    await addMember(ctx, org, caseMember);
    await throws(
      invite(ctx, org, "case.member@example.com"),
      /already a member/,
    );
    await invite(ctx, org, "case.member+other@example.com");

    await mkProfile(
      ctx.t,
      "invite-active-dup",
      "Active Dup",
      "dupe@example.com",
    );
    const mkTombstone = (userId: string, name: string, email: string) =>
      ctx.t.run((c) =>
        c.db.insert("userProfile", {
          userId,
          name,
          email,
          privileges: [],
          platformAdmin: false,
          accountStatus: "suspended",
          banReason: "Account deleted",
          accountDeletedAt: Date.now(),
        }),
      );
    await addMember(
      ctx,
      org,
      await mkTombstone(
        "invite-tombstone-dup",
        "Tombstone Dup",
        "DUPE@example.com",
      ),
    );
    expect(
      (await invite(ctx, org, "dupe@example.com")).invitationId,
    ).toBeDefined();

    const activeMemberId = await mkProfile(
      ctx.t,
      "invite-active-member",
      "Active Member",
      "dupe2@example.com",
    );
    await addMember(ctx, org, activeMemberId);
    await addMember(
      ctx,
      org,
      await mkTombstone(
        "invite-tombstone-dup2",
        "Tombstone Dup 2",
        "dupe2@example.com",
      ),
    );
    await throws(invite(ctx, org, "DUPE2@EXAMPLE.COM"), /already a member/);

    const invitee = await mkAuthUser(
      ctx,
      "Case Invitee",
      "Case.Invitee@Example.COM",
    );
    const invited = await invite(ctx, org, "case.invitee@example.com", "staff");
    const accepted = await acceptInv(invitee.t, invited.invitationId);
    expect(accepted.alreadyMember).toBe(false);
    expect(
      (
        await getDoc(
          ctx,
          "memberships",
          accepted.membershipId as Id<"memberships">,
        )
      )?.role,
    ).toBe("staff");
  });

  test("acceptInvitation fails closed for orphan profiles, unverified auth users, and email mismatches", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Accept Fail Closed Lab");

    const orphanId = await mkProfile(
      ctx.t,
      "orphan-auth-id",
      "Orphan",
      "orphan@example.com",
    );
    const { invitationId: orphanInvId } = await invite(
      ctx,
      org,
      "orphan@example.com",
    );
    const tOrphan = ctx.t.withIdentity({
      subject: "orphan-auth-id",
      name: "Orphan",
    });
    await throws(acceptInv(tOrphan, orphanInvId), /Account not found/);
    expect((await getDoc(ctx, "invitations", orphanInvId))?.status).toBe(
      "pending",
    );
    expect(
      await ctx.t.run((c) =>
        c.db
          .query("memberships")
          .withIndex("by_org_user", (q) =>
            q.eq("organizationId", org).eq("userProfileId", orphanId),
          )
          .collect(),
      ),
    ).toHaveLength(0);

    const unverified = await mkAuthUser(
      ctx,
      "Unverified",
      "unverified-accept@example.com",
      {
        emailVerified: false,
      },
    );
    const { invitationId: unverifiedInvId } = await invite(
      ctx,
      org,
      "unverified-accept@example.com",
    );
    await throws(acceptInv(unverified.t, unverifiedInvId), /verified/);
    await ctx.t.run((c) =>
      c.runMutation(components.betterAuth.adapter.updateOne, {
        input: {
          model: "user",
          where: [{ field: "_id", value: unverified.authId }],
          update: { emailVerified: true },
        },
      }),
    );
    expect((await acceptInv(unverified.t, unverifiedInvId)).alreadyMember).toBe(
      false,
    );

    const mismatch = await mkAuthUser(
      ctx,
      "Mismatch",
      "auth-other@example.com",
    );
    await patchDoc(ctx, "userProfile", mismatch.profileId, {
      email: "mismatch@example.com",
    });
    const { invitationId: mismatchInvId } = await invite(
      ctx,
      org,
      "mismatch@example.com",
    );
    await throws(acceptInv(mismatch.t, mismatchInvId), /does not match/);
  });

  test("audit gaps: auto-join, already-member acceptance, and removeMember snapshot", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrg(ctx, "Audit Gaps Lab");
    await patchDoc(ctx, "organizations", orgId, { autoJoinRole: "member" });

    const autoProfileId = await ctx.t.mutation(
      internal.identity.profiles.upsertProfileFromAuthUser,
      {
        authUserId: "audit-auto-join",
        name: "Auto Join Audit",
        email: "autojoin-audit@example.com",
      },
    );
    const autoMem = await ctx.t.run(async (c) =>
      (
        await c.db
          .query("memberships")
          .withIndex("by_user", (q) => q.eq("userProfileId", autoProfileId))
          .collect()
      ).find((r) => r.organizationId === orgId),
    );
    expect(autoMem).toBeDefined();
    const autoAudits = await auditsFor(ctx, "member.autoJoined", autoMem?._id);
    expect(autoAudits).toHaveLength(1);
    expect(autoAudits[0]).toMatchObject({
      organizationId: orgId,
      actorProfileId: autoProfileId,
      targetType: "membership",
    });
    expect(autoAudits[0]?.details).toContain(`profile=${autoProfileId}`);
    expect(autoAudits[0]?.details).toContain("role=member");

    const member = await mkAuthUser(
      ctx,
      "Already Member",
      "already-member@example.com",
    );
    const inv = await invite(ctx, orgId, "already-member@example.com");
    const memId = await insertMem(ctx, orgId, member.profileId, "member");
    const accepted = await acceptInv(member.t, inv.invitationId);
    expect(accepted).toMatchObject({
      alreadyMember: true,
      membershipId: memId,
    });
    const acceptedAudits = await auditsFor(
      ctx,
      "member.invitationAccepted",
      inv.invitationId,
    );
    expect(acceptedAudits).toHaveLength(1);
    expect(acceptedAudits[0]?.organizationId).toBe(orgId);
    expect(acceptedAudits[0]?.details).toContain("alreadyMember");

    await ctx.tMaker.mutation(api.identity.memberships.removeMember, {
      organizationId: orgId,
      membershipId: memId,
    });
    const removedAudits = await auditsFor(ctx, "member.removed", memId);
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
    const up = (args: { name?: string; profilePic?: Id<"_storage"> }) =>
      ctx.tMaker.mutation(api.identity.profiles.updateMyProfile, args);

    for (const [name, rx] of [
      ["x".repeat(201), /at most 200/],
      ["Bad\nName", /control characters/],
      ["   ", /empty/],
    ] as const) {
      await throws(up({ name }), rx);
    }

    const first = await insertCleanFile(ctx, makerId, "first.png");
    const second = await insertCleanFile(ctx, makerId, "second.png");

    await up({ profilePic: first.storageId });
    expect(await getFile(ctx, first.fileId)).toMatchObject({
      status: "claimed",
      claimedByType: "userProfile",
      claimedById: makerId,
    });

    await up({ profilePic: second.storageId });
    const firstAfter = await getFile(ctx, first.fileId);
    expect(firstAfter?.status).toBe("pending");
    expect(firstAfter?.claimedByType).toBeUndefined();
    expect(firstAfter?.claimedById).toBeUndefined();
    expect(await getFile(ctx, second.fileId)).toMatchObject({
      status: "claimed",
      claimedByType: "userProfile",
      claimedById: makerId,
    });
    expect((await getDoc(ctx, "userProfile", makerId))?.profilePic).toBe(
      second.storageId,
    );
    expect(
      (await auditsFor(ctx, "profile.updated", makerId)).length,
    ).toBeGreaterThanOrEqual(2);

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
    const org = await createOrg(ctx, "Offboarding Lab");
    const target = await mkAuthUser(
      ctx,
      "Removed Member",
      "removed-member@example.com",
    );
    const inv = await invite(ctx, org, "removed-member@example.com");
    const accepted = await acceptInv(target.t, inv.invitationId);
    const membershipId = accepted.membershipId as Id<"memberships">;

    await withUnmoderatedText(async () => {
      const { conversationId } = await ctx.tMaker.mutation(
        api.comms.chat.createConversation,
        {
          organizationId: org,
          title: "Private Ops",
          visibility: "private",
          memberProfileIds: [target.profileId],
        },
      );
      const { threadId } = await ctx.tMaker.mutation(
        api.comms.chat.createThread,
        {
          organizationId: org,
          conversationId,
          title: "General",
        },
      );
      const canSee = async () =>
        (
          await target.t.query(api.comms.chat.listConversations, {
            organizationId: org,
          })
        ).some((c) => c._id === conversationId);
      expect(await canSee()).toBe(true);

      await ctx.tMaker.mutation(api.identity.memberships.removeMember, {
        organizationId: org,
        membershipId,
      });
      expect(
        await ctx.t.run((c) =>
          c.db
            .query("commsMembers")
            .withIndex("by_org_user", (q) =>
              q.eq("organizationId", org).eq("userProfileId", target.profileId),
            )
            .collect(),
        ),
      ).toHaveLength(0);

      const reinvite = await invite(ctx, org, "removed-member@example.com");
      await acceptInv(target.t, reinvite.invitationId);
      expect(await canSee()).toBe(false);
      await throws(
        target.t.mutation(api.comms.chat.sendMessage, {
          organizationId: org,
          conversationId,
          threadId,
          content: "still here?",
        }),
        /Forbidden/,
      );
    });
  });
});
