import { convexTest } from "convex-test";
import { describe, expect, test, vi } from "vitest";
import { api, components, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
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
  addMember,
  createOrg,
  insertFile,
  profileIdBySubject,
  storeBlob,
} from "./fixtures";
import {
  createBetterAuthUser,
  flushScheduledFunctions,
  setupUsers,
  type TestActor,
  type TestConvex,
  withFakeClock,
} from "./helper";
import { withEnv } from "./testEnv";

const convexModules = import.meta.glob("../convex/**/*.{ts,tsx}");
const baModules = import.meta.glob("../convex/betterAuth/**/*.{ts,tsx}");
const ADMIN_PRIVS: Array<"platform.admin" | "org.create"> = [
  "platform.admin",
  "org.create",
];
const SECRET = "test-secret-value-0123456789";

function freshBaTest() {
  const t = convexTest(schema, convexModules);
  t.registerComponent("betterAuth", betterAuthSchema, baModules);
  return t;
}

type AuthOptionsShape = {
  baseURL?: string;
  trustedOrigins?: string[];
  secret?: string;
  emailVerification?: unknown;
  emailAndPassword?: { enabled?: boolean; requireEmailVerification?: boolean };
  socialProviders?: Record<string, unknown>;
  onAPIError?: { errorURL?: string };
  rateLimit?: {
    enabled?: boolean;
    storage?: string;
    customRules?: Record<string, unknown>;
  };
  advanced?: { useSecureCookies?: boolean; ipAddress?: unknown };
};
const getAuthOpts = () => createAuthOptions({} as never) as AuthOptionsShape;

const getUser = (t: TestConvex, id: Id<"userProfile">) =>
  t.run((c) => c.db.get("userProfile", id));
const getInvite = (t: TestConvex, id: Id<"invitations">) =>
  t.run((c) => c.db.get("invitations", id));
const patchUser = (
  t: TestConvex,
  id: Id<"userProfile">,
  patch: Partial<Doc<"userProfile">>,
) => t.run((c) => c.db.patch("userProfile", id, patch));

const syncAuth = (
  t: TestConvex,
  authUserId: string,
  opts: {
    banned: boolean;
    banReason?: string;
    banExpiresAt?: number | null;
  },
) =>
  t.mutation(internal.identity.profiles.syncProfileFromAuthUpdate, {
    authUserId,
    name: "Maker",
    email: "delivered+maker@resend.dev",
    ...opts,
  });

const onUpdate = (
  t: TestConvex,
  oldDoc: Record<string, unknown>,
  newDoc: Record<string, unknown>,
) => t.mutation(internal.auth.onUpdate, { model: "user", oldDoc, newDoc });

const onDelete = (t: TestConvex, doc: Record<string, unknown>) =>
  t.mutation(internal.auth.onDelete, { model: "user", doc });

const listMems = (a: TestActor, organizationId: Id<"organizations">) =>
  a.query(api.identity.memberships.listMembers, { organizationId });

const suspMem = (
  a: TestActor,
  organizationId: Id<"organizations">,
  membershipId: Id<"memberships">,
) =>
  a.mutation(api.identity.memberships.suspendMember, {
    organizationId,
    membershipId,
  });

const unsuspMem = (
  a: TestActor,
  organizationId: Id<"organizations">,
  membershipId: Id<"memberships">,
) =>
  a.mutation(api.identity.memberships.unsuspendMember, {
    organizationId,
    membershipId,
  });

const archOrg = (a: TestActor, organizationId: Id<"organizations">) =>
  a.mutation(api.identity.organizations.archiveOrganization, {
    organizationId,
  });

const upsert = (
  t: TestConvex,
  authUserId: string,
  name: string,
  email: string,
  emailVerified?: boolean,
) =>
  t.mutation(internal.identity.profiles.upsertProfileFromAuthUser, {
    authUserId,
    name,
    email,
    ...(emailVerified !== undefined ? { emailVerified } : {}),
  });

const ban = (
  actor: TestActor,
  profileId: Id<"userProfile">,
  extra?: { reason?: string; expiresInSeconds?: number },
) =>
  actor.mutation(api.identity.profiles.requestBanUser, { profileId, ...extra });

const unban = (actor: TestActor, profileId: Id<"userProfile">) =>
  actor.mutation(api.identity.profiles.requestUnbanUser, { profileId });

const invite = (
  actor: TestActor,
  organizationId: Id<"organizations">,
  email: string,
  role: "member" | "staff" = "member",
) =>
  actor.mutation(api.identity.memberships.inviteMember, {
    organizationId,
    email,
    role,
  });

const accept = (actor: TestActor, invitationId: Id<"invitations">) =>
  actor.mutation(api.identity.memberships.acceptInvitation, { invitationId });

const setRole = (
  actor: TestActor,
  organizationId: Id<"organizations">,
  membershipId: Id<"memberships">,
  role: "owner" | "member" | "staff" | "admin",
) =>
  actor.mutation(api.identity.memberships.updateMemberRole, {
    organizationId,
    membershipId,
    role,
  });

const banState = (
  t: TestConvex,
  profileId: Id<"userProfile">,
  suspended: boolean,
  extra?: { reason?: string; expiresAt?: number },
) =>
  t.mutation(internal.identity.profiles.setProfileBanState, {
    profileId,
    suspended,
    ...extra,
  });

const liftBan = (
  t: TestConvex,
  profileId: Id<"userProfile">,
  expectedBanExpiresAt: number,
  attempt?: number,
) =>
  t.mutation(internal.identity.profiles.liftExpiredBanInternal, {
    profileId,
    expectedBanExpiresAt,
    ...(attempt !== undefined ? { attempt } : {}),
  });

const actorCtx = (
  t: TestConvex,
  subject: string,
  now: number,
  organizationId?: Id<"organizations">,
) =>
  t.query(internal.lib.authz.getActorContextInternal, {
    subject,
    now,
    ...(organizationId !== undefined ? { organizationId } : {}),
  });

const getOrg = (actor: TestActor, organizationId: Id<"organizations">) =>
  actor.query(api.identity.organizations.getOrganization, { organizationId });

const updateOrg = (
  actor: TestActor,
  organizationId: Id<"organizations">,
  patch: { name?: string; timeZone?: string; currency?: string },
) =>
  actor.mutation(api.identity.organizations.updateOrganization, {
    organizationId,
    ...patch,
  });

const getBaUser = (t: TestConvex, id: string) =>
  t.run(async (c) => {
    const user = await c.runQuery(components.betterAuth.adapter.findOne, {
      model: "user",
      where: [{ field: "_id", value: id }],
    });
    return user as {
      _id: string;
      name?: string;
      banned?: boolean | null;
      banReason?: string | null;
      banExpires?: number | null;
    } | null;
  });

const updateBaUser = (
  t: TestConvex,
  id: string,
  update: Record<string, unknown>,
) =>
  t.run((c) =>
    c.runMutation(components.betterAuth.adapter.updateOne, {
      input: { model: "user", where: [{ field: "_id", value: id }], update },
    }),
  );

const createBaSession = (t: TestConvex, userId: string, token: string) =>
  t.run((c) =>
    c.runMutation(components.betterAuth.adapter.create, {
      input: {
        model: "session",
        data: {
          userId,
          token,
          expiresAt: Date.now() + 3_600_000,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      },
    }),
  );

const countBaSessions = (t: TestConvex, userId: string) =>
  t.run(async (c) => {
    const res = await c.runQuery(components.betterAuth.adapter.findMany, {
      model: "session",
      where: [{ field: "userId", value: userId }],
      paginationOpts: { cursor: null, numItems: 100 },
    });
    return (res as { page: unknown[] }).page.length;
  });

const insertUser = (
  t: TestConvex,
  userId: string,
  name: string,
  email: string,
  opts: {
    privileges?: Array<"platform.admin" | "org.create">;
    platformAdmin?: boolean;
    accountStatus?: "active" | "suspended";
  } = {},
) =>
  t.run((c) =>
    c.db.insert("userProfile", {
      userId,
      name,
      email,
      privileges: opts.privileges ?? [],
      ...(opts.platformAdmin !== undefined
        ? { platformAdmin: opts.platformAdmin }
        : opts.privileges?.includes("platform.admin")
          ? { platformAdmin: true }
          : { platformAdmin: false }),
      accountStatus: opts.accountStatus ?? "active",
    }),
  );

const insertRawUser = (
  t: TestConvex,
  userId: string,
  name: string,
  email: string,
  privileges: Array<"platform.admin" | "org.create">,
  platformAdmin?: boolean,
) =>
  t.run((c) =>
    c.db.insert("userProfile", {
      userId,
      name,
      email,
      privileges,
      accountStatus: "active",
      ...(platformAdmin !== undefined ? { platformAdmin } : {}),
    }),
  );

const auditsOf = (t: TestConvex, action: string, targetId?: string) =>
  t.run(async (c) => {
    const rows = await c.db.query("auditEvents").collect();
    return rows.filter(
      (r) =>
        r.action === action &&
        (targetId === undefined || r.targetId === targetId),
    );
  });

async function inviteAndAccept(
  tMaker: TestActor,
  accepter: TestActor,
  orgId: Id<"organizations">,
  email: string,
  role: "member" | "staff",
) {
  const { invitationId } = await invite(tMaker, orgId, email, role);
  return await accept(accepter, invitationId);
}

async function seedFile(
  t: TestConvex,
  uploadedBy: Id<"userProfile">,
  name: string,
  opts: {
    moderationStatus?: "pending" | "clean" | "flagged";
    status?: "pending" | "claimed" | "flagged";
    claimedByType?: string;
    claimedById?: string;
  } = {},
) {
  const storageId = await storeBlob(t, name, "image/png");
  const fileId = await insertFile(t, {
    storageId,
    uploadedBy,
    originalName: name,
    ...opts,
  });
  return { fileId, storageId };
}

describe("Phase 1 identity: organizations, memberships, suspension", () => {
  test("org creation is privilege-gated; slug uniqueness enforced", async () => {
    const ctx = await setupUsers();
    const create = (a: TestActor, name: string) =>
      a.mutation(api.identity.organizations.createOrganization, { name });
    await expect(create(ctx.tHarley, "Harley Org")).rejects.toThrow(
      /org.create/,
    );
    const orgId = await createOrg(ctx, "Maker Lab");
    expect(orgId).toBeDefined();
    await expect(create(ctx.tMaker, "Maker Lab")).rejects.toThrow(
      /slug already taken/,
    );
    const mine = await ctx.tMaker.query(
      api.identity.organizations.listMyOrganizations,
      {},
    );
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ slug: "maker-lab", role: "owner" });
  });

  test("invite -> accept -> staff permissions; owner manages org", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrg(ctx, "Invite Lab");
    const acc = await inviteAndAccept(
      ctx.tMaker,
      ctx.tHarley,
      orgId,
      "delivered+harley@resend.dev",
      "staff",
    );
    expect(acc.alreadyMember).toBe(false);
    const orgs = await ctx.tHarley.query(
      api.identity.organizations.listMyOrganizations,
      {},
    );
    expect(orgs[0]?.role).toBe("staff");

    await expect(
      updateOrg(ctx.tHarley, orgId, { name: "Hijacked" }),
    ).rejects.toThrow(/Forbidden/);
    await updateOrg(ctx.tMaker, orgId, { name: "Renamed Lab" });
    expect((await getOrg(ctx.tMaker, orgId)).name).toBe("Renamed Lab");

    const members = await ctx.tMaker.query(
      api.identity.memberships.listMembers,
      { organizationId: orgId },
    );
    expect(members).toHaveLength(2);
    expect(members.some((m) => m.email === "delivered+harley@resend.dev")).toBe(
      true,
    );

    const prof = await ctx.tHarley.query(
      api.identity.profiles.getMyProfile,
      {},
    );
    expect(prof.memberships).toHaveLength(1);
    expect(prof.memberships[0]?.organizationName).toBe("Renamed Lab");
  });

  test("last-owner guards on demote and remove", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrg(ctx, "Guard Lab");
    await inviteAndAccept(
      ctx.tMaker,
      ctx.tHarley,
      orgId,
      "delivered+harley@resend.dev",
      "member",
    );
    const members = await ctx.tMaker.query(
      api.identity.memberships.listMembers,
      { organizationId: orgId },
    );
    const ownerM = members.find((m) => m.role === "owner");
    const memM = members.find((m) => m.role === "member");
    if (!ownerM || !memM) throw new Error("memberships missing");

    await expect(
      setRole(ctx.tMaker, orgId, ownerM.membershipId, "member"),
    ).rejects.toThrow(/last owner/);
    await setRole(ctx.tMaker, orgId, memM.membershipId, "owner");
    await setRole(ctx.tHarley, orgId, ownerM.membershipId, "member");
    const after = await ctx.tHarley.query(
      api.identity.memberships.listMembers,
      { organizationId: orgId },
    );
    expect(after.find((m) => m.role === "owner")?.email).toBe(
      "delivered+harley@resend.dev",
    );
  });

  test("global suspension blocks everything; expired suspension lifts", async () => {
    const ctx = await setupUsers();
    await createOrg(ctx, "Suspend Lab");
    await banState(ctx.t, ctx.makerId, true, { reason: "abuse" });
    const listOrgs = () =>
      ctx.tMaker.query(api.identity.organizations.listMyOrganizations, {});
    await expect(listOrgs()).rejects.toThrow(/suspended/);
    await banState(ctx.t, ctx.makerId, true, { expiresAt: Date.now() - 1000 });
    expect(await listOrgs()).toHaveLength(1);
  });

  test("org-scoped member suspension blocks org access only", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrg(ctx, "Member Suspend Lab");
    await inviteAndAccept(
      ctx.tMaker,
      ctx.tHarley,
      orgId,
      "delivered+harley@resend.dev",
      "member",
    );
    const members = await ctx.tMaker.query(
      api.identity.memberships.listMembers,
      { organizationId: orgId },
    );
    const harleyMem = members.find((m) => m.role === "member");
    if (!harleyMem) throw new Error("harley membership missing");

    await ctx.tMaker.mutation(api.identity.memberships.suspendMember, {
      organizationId: orgId,
      membershipId: harleyMem.membershipId,
    });
    await expect(getOrg(ctx.tHarley, orgId)).rejects.toThrow(/suspended/);
    expect(
      await ctx.tHarley.query(
        api.identity.organizations.listMyOrganizations,
        {},
      ),
    ).toHaveLength(1);

    await ctx.tMaker.mutation(api.identity.memberships.unsuspendMember, {
      organizationId: orgId,
      membershipId: harleyMem.membershipId,
    });
    expect((await getOrg(ctx.tHarley, orgId))._id).toBe(orgId);
  });

  test("profile upsert is idempotent; platform ban guards and syncs state", async () => {
    const { t, tAera, makerId } = await setupUsers();
    const first = await upsert(t, "99", "New User", "new@example.com");
    expect(await upsert(t, "99", "Renamed User", "new@example.com")).toBe(
      first,
    );
    const count = await t.run(
      async (c) =>
        (
          await c.db
            .query("userProfile")
            .withIndex("by_userId", (q) => q.eq("userId", "99"))
            .collect()
        ).length,
    );
    expect(count).toBe(1);

    const adminId = await profileIdBySubject(t, "2");
    await expect(ban(tAera, adminId)).rejects.toThrow(/yourself/);

    await ban(tAera, makerId, { reason: "testing" });
    await flushScheduledFunctions(t);
    expect(await getUser(t, makerId)).toMatchObject({
      accountStatus: "suspended",
      banReason: "testing",
    });

    await unban(tAera, makerId);
    expect((await getUser(t, makerId))?.accountStatus).toBe("active");
  });

  test("archive by non-owner denied; archived org inaccessible", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrg(ctx, "Archive Lab");
    await expect(updateOrg(ctx.tAera, orgId, { name: "Nope" })).rejects.toThrow(
      /Not a member/,
    );
    await archOrg(ctx.tMaker, orgId);
    await expect(getOrg(ctx.tMaker, orgId)).rejects.toThrow(/archived/);
  });

  test("archive expires pending invitations in the same mutation", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrg(ctx, "Archive Invites Lab");
    const { invitationId } = await invite(
      ctx.tMaker,
      orgId,
      "pending@example.com",
    );
    await archOrg(ctx.tMaker, orgId);
    expect((await getInvite(ctx.t, invitationId))?.status).toBe("expired");
  });
});

describe("Phase 1 review regressions", () => {
  test("ban/unban mirrors via adapter, revokes sessions, and auth updates never clear suspension", async () => {
    const { t, tAera, makerId, makerAuthId } = await setupUsers();
    const baId = await createBetterAuthUser(t, {
      name: "Ban Target",
      email: "ban-target@example.com",
    });
    const targetId = await insertUser(
      t,
      baId,
      "Ban Target",
      "ban-target@example.com",
    );
    await createBaSession(t, baId, "session-1");
    await createBaSession(t, baId, "session-2");
    expect(await countBaSessions(t, baId)).toBe(2);

    await ban(tAera, targetId, { reason: "spam", expiresInSeconds: 3600 });
    const banned = await getUser(t, targetId);
    expect(banned).toMatchObject({
      accountStatus: "suspended",
      banReason: "spam",
    });
    expect(banned?.banExpiresAt).toBeGreaterThan(Date.now());
    expect(await getBaUser(t, baId)).toMatchObject({
      banned: true,
      banReason: "spam",
      banExpires: banned?.banExpiresAt,
    });
    expect(await countBaSessions(t, baId)).toBe(0);

    await ban(tAera, targetId, { reason: "permanent" });
    expect((await getUser(t, targetId))?.banExpiresAt).toBeUndefined();
    expect(await getBaUser(t, baId)).toMatchObject({
      banExpires: null,
      banReason: "permanent",
    });

    await unban(tAera, targetId);
    expect((await getUser(t, targetId))?.accountStatus).toBe("active");
    expect(await getBaUser(t, baId)).toMatchObject({
      banned: false,
      banReason: null,
      banExpires: null,
    });

    const unbanBefore = (await auditsOf(t, "profile.unban", targetId)).length;
    await unban(tAera, targetId);
    expect((await auditsOf(t, "profile.unban", targetId)).length).toBe(
      unbanBefore,
    );

    for (const expiresInSeconds of [0, -5, 1.5]) {
      await expect(ban(tAera, makerId, { expiresInSeconds })).rejects.toThrow(
        /positive integer/,
      );
    }

    const futureExpiry = Date.now() + 60_000;
    await banState(t, makerId, true, {
      reason: "local",
      expiresAt: futureExpiry,
    });
    await syncAuth(t, makerAuthId, { banned: false });
    expect(await getUser(t, makerId)).toMatchObject({
      accountStatus: "suspended",
      banReason: "local",
      banExpiresAt: futureExpiry,
    });

    await syncAuth(t, makerAuthId, {
      banned: true,
      banReason: "ba ban",
      banExpiresAt: null,
    });
    const baBanSynced = await getUser(t, makerId);
    expect(baBanSynced).toMatchObject({
      accountStatus: "suspended",
      banReason: "ba ban",
    });
    expect(baBanSynced?.banExpiresAt).toBeUndefined();

    await t.mutation(internal.identity.profiles.suspendProfileOnAuthDelete, {
      authUserId: makerAuthId,
    });
    await expect(unban(tAera, makerId)).rejects.toThrow(/deleted account/);
  });

  test("effective owner guards count active unsuspended profiles; unsuspend owner admin denied; platform admin overrides", async () => {
    const ctx = await setupUsers();
    const { t, tAera, tMaker, tHarley, makerId } = ctx;
    const harleyId = await profileIdBySubject(t, "1");
    const orgId = await createOrg(ctx, "Owner Guard Lab");
    await inviteAndAccept(
      tMaker,
      tHarley,
      orgId,
      "delivered+harley@resend.dev",
      "member",
    );

    let members = await listMems(tMaker, orgId);
    const makerM = members.find((m) => m.userProfileId === makerId);
    const harleyM = members.find((m) => m.userProfileId === harleyId);
    if (!makerM || !harleyM) throw new Error("memberships missing");
    await setRole(tMaker, orgId, harleyM.membershipId, "owner");

    await banState(t, harleyId, true, { reason: "owner guard" });
    await expect(
      setRole(tMaker, orgId, makerM.membershipId, "member"),
    ).rejects.toThrow(/last owner/);
    await banState(t, harleyId, false);

    await suspMem(tMaker, orgId, harleyM.membershipId);
    await expect(
      setRole(tMaker, orgId, makerM.membershipId, "member"),
    ).rejects.toThrow(/last owner/);

    const orgAdminId = await insertUser(
      t,
      "4",
      "Org Admin",
      "org-admin@example.com",
    );
    await addMember(ctx, orgId, orgAdminId, "admin");
    await expect(
      unsuspMem(
        t.withIdentity({ subject: "4", name: "Org Admin" }),
        orgId,
        harleyM.membershipId,
      ),
    ).rejects.toThrow(/Forbidden/);

    await unsuspMem(tMaker, orgId, harleyM.membershipId);
    const beforeNoop = (
      await auditsOf(t, "member.unsuspended", harleyM.membershipId)
    ).length;
    await unsuspMem(tMaker, orgId, harleyM.membershipId);
    expect(
      (await auditsOf(t, "member.unsuspended", harleyM.membershipId)).length,
    ).toBe(beforeNoop);

    await addMember(ctx, orgId, await profileIdBySubject(t, "2"), "member");
    await setRole(tAera, orgId, harleyM.membershipId, "member");
    await setRole(tAera, orgId, harleyM.membershipId, "owner");
    await suspMem(tAera, orgId, harleyM.membershipId);
    await unsuspMem(tAera, orgId, harleyM.membershipId);
    await tAera.mutation(api.identity.memberships.removeMember, {
      organizationId: orgId,
      membershipId: harleyM.membershipId,
    });
    members = await listMems(tMaker, orgId);
    expect(members.some((m) => m.userProfileId === harleyId)).toBe(false);
  });

  test("invitations: exact email match, revoke, expiry leaves pending, email verification enforced", async () => {
    const ctx = await setupUsers();
    const { t, tMaker, tHarley } = ctx;
    const orgId = await createOrg(ctx, "Invite Review Lab");
    const revoke = (
      a: TestActor,
      oId: Id<"organizations">,
      iId: Id<"invitations">,
    ) =>
      a.mutation(api.identity.memberships.revokeInvitation, {
        organizationId: oId,
        invitationId: iId,
      });

    for (const email of ["foo@bar", "not-an-email"]) {
      await expect(invite(tMaker, orgId, email)).rejects.toThrow(
        /Invalid email/,
      );
    }

    const norm = await invite(tMaker, orgId, "  Delivered+Harley@Resend.Dev  ");
    expect((await getInvite(t, norm.invitationId))?.email).toBe(
      "delivered+harley@resend.dev",
    );
    await accept(tHarley, norm.invitationId);

    const overlap = await invite(tMaker, orgId, "other+harley@resend.dev");
    await revoke(tMaker, orgId, overlap.invitationId);
    expect((await getInvite(t, overlap.invitationId))?.status).toBe("revoked");
    await expect(accept(tHarley, overlap.invitationId)).rejects.toThrow(
      /no longer pending/,
    );

    const revokable = await invite(tMaker, orgId, "revokable@example.com");
    await expect(
      revoke(tHarley, orgId, revokable.invitationId),
    ).rejects.toThrow(/Forbidden/);
    const otherOrgId = await createOrg(ctx, "Other Org");
    await expect(
      revoke(tMaker, otherOrgId, revokable.invitationId),
    ).rejects.toThrow(/not found in this organization/);

    const expired = await invite(tMaker, orgId, "expired@example.com");
    await t.run((c) =>
      c.db.patch("invitations", expired.invitationId, {
        expiresAt: Date.now() - 1000,
      }),
    );
    await expect(accept(tHarley, expired.invitationId)).rejects.toThrow(
      /expired/,
    );
    expect((await getInvite(t, expired.invitationId))?.status).toBe("pending");

    const unverifiedBaId = await createBetterAuthUser(t, {
      name: "Unverified",
      email: "unverified@example.com",
      emailVerified: false,
    });
    await insertUser(t, unverifiedBaId, "Unverified", "unverified@example.com");
    const tUnverified = t.withIdentity({
      subject: unverifiedBaId,
      name: "Unverified",
    });
    const unvInv = await invite(tMaker, orgId, "unverified@example.com");
    await expect(accept(tUnverified, unvInv.invitationId)).rejects.toThrow(
      /verified/,
    );
    await updateBaUser(t, unverifiedBaId, { emailVerified: true });
    expect((await accept(tUnverified, unvInv.invitationId)).alreadyMember).toBe(
      false,
    );
  });

  test("updateMyProfile validates file ownership/flags, syncs name, hides flagged URLs", async () => {
    const ctx = await setupUsers();
    const { t, tHarley, tMaker, makerId } = ctx;
    const orgId = await createOrg(ctx, "Profile Pic Lab");
    const upd = (
      actor: TestActor,
      args: {
        profilePic?: Id<"_storage">;
        profilePicFileId?: Id<"fileRecords">;
        name?: string;
      },
    ) => actor.mutation(api.identity.profiles.updateMyProfile, args);

    const cleanPic = await seedFile(t, makerId, "pic.png", {
      moderationStatus: "clean",
    });
    const pendingPic = await seedFile(t, makerId, "pending.png", {
      moderationStatus: "pending",
    });
    await expect(
      upd(tMaker, { profilePic: pendingPic.storageId }),
    ).rejects.toThrow(/moderation pending/);
    await upd(tMaker, { profilePic: cleanPic.storageId });
    expect(
      await t.run((c) => c.db.get("fileRecords", cleanPic.fileId)),
    ).toMatchObject({
      status: "claimed",
      claimedByType: "userProfile",
      claimedById: makerId,
    });
    expect((await getUser(t, makerId))?.profilePic).toBe(cleanPic.storageId);

    await expect(
      upd(tHarley, { profilePic: cleanPic.storageId }),
    ).rejects.toThrow(/File not found/);
    const foreignFlagged = await seedFile(t, makerId, "foreign-flagged.png", {
      moderationStatus: "flagged",
    });
    await expect(
      upd(tHarley, { profilePicFileId: foreignFlagged.fileId }),
    ).rejects.toThrow(/File not found/);

    const shared = await seedFile(t, makerId, "shared.png", {
      status: "claimed",
      moderationStatus: "clean",
      claimedByType: "project",
      claimedById: "other-project",
    });
    const flaggedMod = await seedFile(t, makerId, "bad.png", {
      moderationStatus: "flagged",
    });
    const flaggedSt = await seedFile(t, makerId, "bad-status.png", {
      status: "flagged",
      moderationStatus: "clean",
    });
    const missingStorage = await storeBlob(t, "missing", "image/png");

    for (const [profilePic, err] of [
      [shared.storageId, /already been claimed/],
      [flaggedMod.storageId, /flagged/],
      [flaggedSt.storageId, /flagged/],
      [missingStorage, /File not found/],
    ] as const) {
      await expect(upd(tMaker, { profilePic })).rejects.toThrow(err);
    }

    for (const [name, opts] of [
      ["gateway-bad.png", { status: "flagged", moderationStatus: "flagged" }],
      ["pending-pic.png", { status: "pending", moderationStatus: "pending" }],
    ] as const) {
      const pic = await seedFile(t, makerId, name, opts);
      await patchUser(t, makerId, { profilePic: pic.storageId });
      const myProfile = await tMaker.query(
        api.identity.profiles.getMyProfile,
        {},
      );
      expect(myProfile.profilePicUrl).toBeNull();
      expect(myProfile).not.toHaveProperty("profilePic");
      expect(JSON.stringify(myProfile)).not.toContain(pic.storageId);
      if (opts.status === "flagged") {
        const members = await tMaker.query(
          api.identity.memberships.listMembers,
          { organizationId: orgId },
        );
        expect(
          members.find((m) => m.userProfileId === makerId)?.profilePicUrl,
        ).toBeNull();
      }
    }

    const baId = await createBetterAuthUser(t, {
      name: "Old Name",
      email: "name-sync@example.com",
    });
    await insertUser(t, baId, "Old Name", "name-sync@example.com");
    await upd(t.withIdentity({ subject: baId, name: "Old Name" }), {
      name: "New Name",
    });
    expect((await getBaUser(t, baId))?.name).toBe("New Name");
  });

  test("organization validation rejects empty slug, invalid timezone/currency and returns slug", async () => {
    const { tMaker } = await setupUsers();
    for (const [args, err] of [
      [{ name: "Bad Slug", slug: "---" }, /slug must not be empty/],
      [{ name: "Bad TZ", timeZone: "Not/AZone" }, /Invalid time zone/],
      [{ name: "Bad Currency", currency: "php" }, /Currency/],
    ] as const) {
      await expect(
        tMaker.mutation(api.identity.organizations.createOrganization, args),
      ).rejects.toThrow(err);
    }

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
    expect(await getOrg(tMaker, created.organizationId)).toMatchObject({
      timeZone: "America/New_York",
      currency: "USD",
    });

    for (const [patch, err] of [
      [{ timeZone: "Invalid/Zone" }, /Invalid time zone/],
      [{ currency: "US" }, /Currency/],
    ] as const) {
      await expect(
        updateOrg(tMaker, created.organizationId, patch),
      ).rejects.toThrow(err);
    }
    await updateOrg(tMaker, created.organizationId, { currency: "EUR" });
    expect((await getOrg(tMaker, created.organizationId)).currency).toBe("EUR");
  });

  test("platform admin bootstrap is explicit allowlist-only; no first-user auto promotion", async () => {
    const tFresh = freshBaTest();
    const now = Date.now();
    await withEnv({ PLATFORM_ADMIN_EMAILS: undefined }, async () => {
      for (const [id, name, email] of [
        ["first-auth-id", "First", "first@example.com"],
        ["second-auth-id", "Second", "second@example.com"],
      ] as const) {
        await tFresh.mutation(internal.auth.onCreate, {
          model: "user",
          doc: {
            _id: id,
            _creationTime: now,
            name,
            email,
            emailVerified: true,
            createdAt: now,
            updatedAt: now,
            role: "admin",
          },
        });
        const p = await tFresh.run((c) =>
          c.db
            .query("userProfile")
            .withIndex("by_userId", (q) => q.eq("userId", id))
            .first(),
        );
        expect(p?.privileges ?? []).toEqual([]);
      }
      expect(await auditsOf(tFresh, "profile.bootstrapAdmin")).toHaveLength(0);
    });
  });

  test("PLATFORM_ADMIN_EMAILS allowlist is trimmed/case-insensitive, audited, and idempotent", async () => {
    const tFresh = freshBaTest();
    await withEnv(
      { PLATFORM_ADMIN_EMAILS: "  , Alice@Example.COM ,,  bob@example.com  " },
      async () => {
        const pid = await upsert(
          tFresh,
          "allowlisted-1",
          "Alice",
          "alice@example.com",
          true,
        );
        expect((await getUser(tFresh, pid))?.privileges).toEqual(ADMIN_PRIVS);
        expect(
          await auditsOf(tFresh, "profile.bootstrapAdmin", pid),
        ).toHaveLength(1);

        await upsert(
          tFresh,
          "allowlisted-1",
          "Alice Updated",
          "ALICE@example.com",
          true,
        );
        expect(
          await auditsOf(tFresh, "profile.bootstrapAdmin", pid),
        ).toHaveLength(1);

        const bobId = await upsert(
          tFresh,
          "allowlisted-2",
          "Bob",
          "Bob@Example.com",
          true,
        );
        expect((await getUser(tFresh, bobId))?.privileges).toEqual(ADMIN_PRIVS);

        const carolId = await upsert(
          tFresh,
          "not-allowlisted",
          "Carol",
          "carol@example.com",
        );
        expect((await getUser(tFresh, carolId))?.privileges ?? []).toEqual([]);
      },
    );
  });

  test("platformAdmin denormalization follows auth upsert, heals legacy rows, and supports indexed lookup", async () => {
    const tFresh = freshBaTest();
    await withEnv(
      { PLATFORM_ADMIN_EMAILS: "admin@example.com, bootstrap@example.com" },
      async () => {
        const adminId = await upsert(
          tFresh,
          "denorm-admin",
          "Admin",
          "admin@example.com",
          true,
        );
        const nonAdminId = await upsert(
          tFresh,
          "denorm-user",
          "User",
          "user@example.com",
        );
        const bootId = await insertUser(
          tFresh,
          "denorm-bootstrap",
          "Bootstrap",
          "bootstrap@example.com",
        );
        await upsert(
          tFresh,
          "denorm-bootstrap",
          "Bootstrap",
          "bootstrap@example.com",
          true,
        );

        const legAdmin = await insertRawUser(
          tFresh,
          "denorm-legacy-admin",
          "Legacy Admin",
          "legacy-admin@example.com",
          ADMIN_PRIVS,
        );
        const legUser = await insertRawUser(
          tFresh,
          "denorm-legacy-user",
          "Legacy User",
          "legacy-user@example.com",
          ["org.create"],
        );
        await upsert(
          tFresh,
          "denorm-legacy-admin",
          "Legacy Admin",
          "legacy-admin@example.com",
        );
        await upsert(
          tFresh,
          "denorm-legacy-user",
          "Legacy User",
          "legacy-user@example.com",
        );

        expect(await getUser(tFresh, adminId)).toMatchObject({
          privileges: ADMIN_PRIVS,
          platformAdmin: true,
        });
        expect(await getUser(tFresh, nonAdminId)).toMatchObject({
          privileges: [],
          platformAdmin: false,
        });
        expect(await getUser(tFresh, bootId)).toMatchObject({
          privileges: ADMIN_PRIVS,
          platformAdmin: true,
        });
        expect((await getUser(tFresh, legAdmin))?.platformAdmin).toBe(true);
        expect((await getUser(tFresh, legUser))?.platformAdmin).toBe(false);
        const indexed = await tFresh.run((c) =>
          c.db
            .query("userProfile")
            .withIndex("by_platformAdmin", (q) => q.eq("platformAdmin", true))
            .collect(),
        );
        expect(indexed.map((p) => p._id).sort()).toEqual(
          [adminId, bootId, legAdmin].sort(),
        );
        expect(MAX_PLATFORM_ADMIN_ROWS).toBe(1000);
      },
    );
  });

  test("allowlisted bootstrap requires emailVerified===true on insert and existing promotion", async () => {
    const tFresh = freshBaTest();
    await withEnv(
      { PLATFORM_ADMIN_EMAILS: "verified-admin@example.com" },
      async () => {
        const unvId = await upsert(
          tFresh,
          "unverified-allowlisted",
          "Unverified Admin",
          "verified-admin@example.com",
          false,
        );
        expect(await getUser(tFresh, unvId)).toMatchObject({
          privileges: [],
          platformAdmin: false,
        });

        const omId = await upsert(
          tFresh,
          "omitted-allowlisted",
          "Omitted Admin",
          "verified-admin@example.com",
        );
        expect((await getUser(tFresh, omId))?.privileges ?? []).toEqual([]);
        expect(await auditsOf(tFresh, "profile.bootstrapAdmin")).toHaveLength(
          0,
        );

        await upsert(
          tFresh,
          "unverified-allowlisted",
          "Unverified Admin",
          "verified-admin@example.com",
          true,
        );
        expect(await getUser(tFresh, unvId)).toMatchObject({
          privileges: ADMIN_PRIVS,
          platformAdmin: true,
        });
        expect(
          await auditsOf(tFresh, "profile.bootstrapAdmin", unvId),
        ).toHaveLength(1);
      },
    );
  });

  test("backfillProfilePlatformAdminFlags heals legacy admins, is idempotent, and unblocks last-admin guard", async () => {
    const tFresh = freshBaTest();
    const leg1 = await insertRawUser(
      tFresh,
      "backfill-admin-1",
      "Backfill Admin One",
      "backfill-admin-1@example.com",
      ADMIN_PRIVS,
    );
    const leg2 = await insertRawUser(
      tFresh,
      "backfill-admin-2",
      "Backfill Admin Two",
      "backfill-admin-2@example.com",
      ADMIN_PRIVS,
    );
    const legUser = await insertRawUser(
      tFresh,
      "backfill-user",
      "Backfill User",
      "backfill-user@example.com",
      ["org.create"],
    );
    const stale = await insertRawUser(
      tFresh,
      "backfill-stale",
      "Backfill Stale",
      "backfill-stale@example.com",
      [],
      true,
    );
    const emptyId = await insertRawUser(
      tFresh,
      "",
      "Backfill Empty Subject",
      "backfill-empty@example.com",
      [],
    );
    const tAdmin1 = tFresh.withIdentity({
      subject: "backfill-admin-1",
      name: "Backfill Admin One",
    });

    await expect(ban(tAdmin1, leg2)).rejects.toThrow(
      /Cannot ban the last platform admin/,
    );

    const correctAdmin = await insertUser(
      tFresh,
      "backfill-correct",
      "Backfill Correct",
      "backfill-correct@example.com",
      { privileges: ["platform.admin"], platformAdmin: true },
    );

    const backfill = () =>
      tFresh.mutation(
        internal.identity.profiles.backfillProfilePlatformAdminFlags,
        {},
      );
    const first = await backfill();
    expect(first.scanned).toBeGreaterThanOrEqual(5);
    expect(first).toMatchObject({ updated: 5, truncated: false, isDone: true });

    for (const row of await tFresh.run((c) =>
      c.db.query("userProfile").collect(),
    )) {
      expect(row.platformAdmin).toBe(
        (row.privileges ?? []).includes("platform.admin"),
      );
    }
    for (const id of [emptyId, legUser, stale]) {
      expect((await getUser(tFresh, id))?.platformAdmin).toBe(false);
    }
    expect((await getUser(tFresh, correctAdmin))?.platformAdmin).toBe(true);

    const backfillAudits = await auditsOf(
      tFresh,
      "profile.backfillPlatformAdminFlags",
    );
    expect(backfillAudits).toHaveLength(1);
    expect(backfillAudits[0]?.details).toContain(`updated=${first.updated}`);
    expect(backfillAudits[0]?.details).toContain(`scanned=${first.scanned}`);

    expect(await backfill()).toMatchObject({ updated: 0, truncated: false });

    await ban(tAdmin1, leg2, { reason: "backfill guard check" });
    expect((await getUser(tFresh, leg2))?.accountStatus).toBe("suspended");

    await patchUser(tFresh, correctAdmin, {
      accountStatus: "suspended",
      banReason: "held",
    });
    await insertRawUser(
      tFresh,
      "backfill-legacy-actor",
      "Backfill Legacy Actor",
      "backfill-legacy-actor@example.com",
      ADMIN_PRIVS,
    );
    await expect(
      ban(
        tFresh.withIdentity({
          subject: "backfill-legacy-actor",
          name: "Backfill Legacy Actor",
        }),
        leg1,
      ),
    ).rejects.toThrow(/Cannot ban the last platform admin/);
  });

  test("last-admin guard counts only indexed effective admins and fails closed for legacy actors", async () => {
    const { t } = await setupUsers();
    const aeraId = await profileIdBySubject(t, "2");
    const legActorId = await insertRawUser(
      t,
      "legacy-platform-actor",
      "Legacy Platform Actor",
      "legacy-platform-actor@example.com",
      ADMIN_PRIVS,
    );
    expect(legActorId).toBeDefined();
    const tLegacy = t.withIdentity({
      subject: "legacy-platform-actor",
      name: "Legacy Platform Actor",
    });

    await expect(ban(tLegacy, aeraId)).rejects.toThrow(
      /Cannot ban the last platform admin/,
    );

    const suspId = await insertUser(
      t,
      "indexed-suspended-admin",
      "Suspended Admin",
      "suspended-admin@example.com",
      {
        privileges: ADMIN_PRIVS,
        platformAdmin: true,
        accountStatus: "suspended",
      },
    );
    await expect(ban(tLegacy, aeraId)).rejects.toThrow(
      /Cannot ban the last platform admin/,
    );

    await patchUser(t, suspId, { banExpiresAt: Date.now() - 1_000 });
    await ban(tLegacy, aeraId, { reason: "guarded with expired-ban admin" });
    expect((await getUser(t, aeraId))?.accountStatus).toBe("suspended");

    const fresh = await setupUsers();
    const targetId = await insertUser(
      fresh.t,
      "second-indexed-admin",
      "Second Admin",
      "second-admin@example.com",
      { privileges: ADMIN_PRIVS },
    );
    await ban(fresh.tAera, targetId, {
      reason: "another indexed admin exists",
    });
    expect((await getUser(fresh.t, targetId))?.accountStatus).toBe("suspended");
  });

  test("last-admin guard fails closed when the indexed admin candidate cap is exceeded", async () => {
    const { t } = await setupUsers();
    const aeraId = await profileIdBySubject(t, "2");
    await t.run(async (ctx) => {
      await ctx.db.insert("userProfile", {
        userId: "cap-actor",
        name: "Cap Actor",
        email: "cap-actor@example.com",
        privileges: ADMIN_PRIVS,
        accountStatus: "active",
      });
      for (let i = 0; i < MAX_PLATFORM_ADMIN_ROWS; i++) {
        await ctx.db.insert("userProfile", {
          userId: `cap-admin-${i}`,
          name: `Cap Admin ${i}`,
          email: `cap-admin-${i}@example.com`,
          privileges: ADMIN_PRIVS,
          platformAdmin: true,
          accountStatus: "active",
        });
      }
    });
    await expect(
      ban(t.withIdentity({ subject: "cap-actor", name: "Cap Actor" }), aeraId),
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
    const pid = await insertUser(
      ctx.t,
      authId,
      "Trigger User",
      "trigger@example.test",
    );
    const futureExpiry = Date.now() + 3_600_000;

    await onUpdate(
      ctx.t,
      { _id: authId },
      {
        _id: authId,
        name: "Renamed Trigger",
        email: "renamed-trigger@example.test",
        banned: true,
        banReason: "trigger ban",
        banExpires: futureExpiry,
      },
    );
    expect(await getUser(ctx.t, pid)).toMatchObject({
      name: "Renamed Trigger",
      email: "renamed-trigger@example.test",
      accountStatus: "suspended",
      banReason: "trigger ban",
      banExpiresAt: futureExpiry,
    });

    await banState(ctx.t, pid, true, {
      reason: "local suspension",
      expiresAt: futureExpiry,
    });
    await onUpdate(
      ctx.t,
      {},
      {
        _id: authId,
        name: "Renamed Trigger",
        email: "renamed-trigger@example.test",
        banned: false,
        banReason: null,
        banExpires: null,
      },
    );
    expect(await getUser(ctx.t, pid)).toMatchObject({
      accountStatus: "suspended",
      banReason: "local suspension",
      banExpiresAt: futureExpiry,
    });

    await onUpdate(
      ctx.t,
      {},
      {
        _id: "missing-trigger-auth",
        name: "Ghost",
        email: "ghost-trigger@example.test",
        banned: true,
      },
    );

    await onDelete(ctx.t, { _id: authId });
    const tombstoned = await getUser(ctx.t, pid);
    expect(tombstoned).toMatchObject({
      accountStatus: "suspended",
      banReason: "Account deleted",
    });
    expect(tombstoned?.banExpiresAt).toBeUndefined();
    expect(tombstoned?.accountDeletedAt).toEqual(expect.any(Number));
    await expect(unban(ctx.tAera, pid)).rejects.toThrow(/deleted account/);

    await onDelete(ctx.t, { _id: "missing-delete-auth" });
  });

  test("getProfileByAuthSubjectInternal and getActorContextInternal enforce subject lookup, org bounds, and exact ban expiry", async () => {
    const ctx = await setupUsers();
    const bySub = (subject: string) =>
      ctx.t.query(internal.identity.profiles.getProfileByAuthSubjectInternal, {
        subject,
      });
    expect(await bySub("missing-subject")).toBeNull();
    expect((await bySub(ctx.makerAuthId))?._id).toBe(ctx.makerId);

    const org = await createOrg(ctx, "Internal Actor Lab");
    const deletedOrg = await createOrg(ctx, "Internal Actor Deleted");
    await ctx.t.run((c) => c.db.delete("organizations", deletedOrg));
    const archivedOrg = await createOrg(ctx, "Internal Actor Archived");
    await ctx.t.run((c) =>
      c.db.patch("organizations", archivedOrg, { status: "archived" }),
    );
    const now = Date.now();

    expect(await actorCtx(ctx.t, "ghost-action-subject", now)).toBeNull();
    for (const [sub, oId, err] of [
      [ctx.makerAuthId, deletedOrg, /Organization not found/],
      [ctx.makerAuthId, archivedOrg, /Organization archived/],
      [ctx.harleyAuthId, org, /Not a member of this organization/],
    ] as const) {
      await expect(actorCtx(ctx.t, sub, now, oId)).rejects.toThrow(err);
    }

    const defCtx = await actorCtx(ctx.t, ctx.makerAuthId, now);
    expect(defCtx?.organization?._id).toBe(org);
    expect(defCtx?.membership?.role).toBe("owner");

    const suspId = await ctx.t.run((c) =>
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
      actorCtx(ctx.t, "action-suspended-profile", now + 9_999),
    ).rejects.toThrow(/suspended/i);
    expect(
      (await actorCtx(ctx.t, "action-suspended-profile", now + 10_000))?.profile
        ._id,
    ).toBe(suspId);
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
        expect(schemaOptions.rateLimit).toMatchObject({
          enabled: true,
          storage: "database",
        });
        expect(schemaOptions.plugins).toHaveLength(1);
      },
    );
  });

  test("createAuthOptions enforces BETTER_AUTH_SECRET, origin/cookie policy, and non-blocking rateLimit rules", async () => {
    for (const secret of [undefined, ""]) {
      await withEnv({ BETTER_AUTH_SECRET: secret }, () => {
        expect(() => getAuthOpts()).toThrow(
          /BETTER_AUTH_SECRET is not configured/,
        );
      });
    }

    await withEnv(
      {
        BETTER_AUTH_SECRET: SECRET,
        CURRENT_SITE_URL: "HTTPS://AUTH-REVIEW.EXAMPLE.TEST",
        VITE_ENV: "production",
        GOOGLE_CLIENT_ID: "google-id",
        GOOGLE_CLIENT_SECRET: "google-secret",
      },
      () => {
        const options = getAuthOpts();
        expect(options).toMatchObject({
          secret: SECRET,
          baseURL: "HTTPS://AUTH-REVIEW.EXAMPLE.TEST",
          trustedOrigins: ["https://auth-review.example.test"],
        });
        expect(options.onAPIError?.errorURL).toBe("/admin");
        expect(options.rateLimit).toMatchObject({
          enabled: true,
          storage: "database",
        });
        for (const r of [
          "/convex/token",
          "/convex/jwks",
          "/convex/.well-known/openid-configuration",
          "/get-session",
          "/jwks",
          "/sign-out",
        ]) {
          expect(options.rateLimit?.customRules?.[r]).toBe(false);
        }
        expect(options.advanced?.useSecureCookies).toBe(true);
        expect(options.advanced?.ipAddress).toBeUndefined();
        expect(options.emailVerification).toBeUndefined();
        expect(options.emailAndPassword).toMatchObject({
          enabled: false,
          requireEmailVerification: false,
        });
      },
    );

    await withEnv(
      {
        BETTER_AUTH_SECRET: SECRET,
        CURRENT_SITE_URL: "https://fablab.example.test",
        VITE_ENV: "preview",
        CONVEX_DEPLOYMENT: "prod:fablab-live",
        GOOGLE_CLIENT_ID: "google-id",
        GOOGLE_CLIENT_SECRET: "google-secret",
      },
      () => {
        const options = getAuthOpts();
        expect(options.emailAndPassword?.enabled).toBe(false);
        expect(options.socialProviders?.google).toBeDefined();
        expect(options.rateLimit?.customRules?.["/sign-in/social"]).toEqual({
          window: 60,
          max: 120,
        });
      },
    );

    for (const [env, err] of [
      [
        { CURRENT_SITE_URL: undefined, VITE_ENV: "production" },
        /CURRENT_SITE_URL is not configured for production/,
      ],
      [
        {
          CURRENT_SITE_URL: undefined,
          VITE_ENV: undefined,
          CONVEX_DEPLOYMENT: undefined,
        },
        /CURRENT_SITE_URL is not configured for production/,
      ],
      [
        {
          CURRENT_SITE_URL: "http://insecure.example.test",
          VITE_ENV: "production",
        },
        /CURRENT_SITE_URL must use https:\/\/ in production/,
      ],
      [
        {
          CURRENT_SITE_URL: undefined,
          VITE_ENV: undefined,
          CONVEX_DEPLOYMENT: "prod:fablab-live",
        },
        /CURRENT_SITE_URL is not configured for production/,
      ],
    ] as const) {
      await withEnv({ BETTER_AUTH_SECRET: SECRET, ...env }, () => {
        expect(() => getAuthOpts()).toThrow(err);
      });
    }

    await withEnv(
      {
        BETTER_AUTH_SECRET: SECRET,
        CURRENT_SITE_URL: "http://localhost:3000/callback-base",
        VITE_ENV: "development",
      },
      () => {
        const options = getAuthOpts();
        expect(options).toMatchObject({
          baseURL: "http://localhost:3000/callback-base",
          trustedOrigins: ["http://localhost:3000"],
        });
        expect(options.advanced?.useSecureCookies).toBe(false);
      },
    );
  });

  test("betterAuth local schema includes the rateLimit table for database-backed rate limiting", async () => {
    expect("rateLimit" in betterAuthSchema.tables).toBe(true);
    const tFresh = freshBaTest();
    const key = "198.51.100.1:/sign-in/social";
    const now = Date.now();

    const created = (await tFresh.run((c) =>
      c.runMutation(components.betterAuth.adapter.create, {
        input: {
          model: "rateLimit",
          data: { key, count: 1, lastRequest: now },
        },
      }),
    )) as { key: string; count: number };
    expect(created).toMatchObject({ key, count: 1 });

    const inc = (offset: number) =>
      tFresh.run((c) =>
        c.runMutation(components.betterAuth.adapter.incrementOne, {
          input: {
            model: "rateLimit",
            where: [
              { field: "key", value: key },
              { field: "count", operator: "lt", value: 2 },
            ],
            increment: { count: 1 },
            set: { lastRequest: now + offset },
          },
        }),
      );
    expect((await inc(100)) as { count: number } | null).toMatchObject({
      count: 2,
    });
    expect(await inc(200)).toBeNull();

    const jwk = (await tFresh.run((c) =>
      c.runMutation(components.betterAuth.adapter.create, {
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
    await patchUser(t, harleyId, {
      privileges: ["platform.admin"],
      platformAdmin: true,
    });
    const makerProfile = await getUser(t, makerId);
    if (!makerProfile) throw new Error("expected maker profile");
    const makerSubject = makerProfile.userId;

    const runNoClock = (
      fn: (load: () => ReturnType<typeof loadActor>) => Promise<void>,
    ) =>
      t.run(async (c) => {
        const spy = vi.spyOn(Date, "now");
        try {
          await fn(() =>
            loadActor({
              db: c.db,
              auth: {
                getUserIdentity: () =>
                  Promise.resolve({
                    subject: makerSubject,
                    tokenIdentifier: `test|${makerSubject}`,
                    issuer: "test",
                  }),
              },
            }),
          );
          expect(spy).not.toHaveBeenCalled();
        } finally {
          spy.mockRestore();
        }
      });

    await runNoClock(async (load) =>
      expect((await load()).profile._id).toBe(makerId),
    );

    await ban(tHarley, makerId, { reason: "indefinite" });
    await runNoClock(
      async (load) => await expect(load()).rejects.toThrow(/Account suspended/),
    );
    await expect(
      tMaker.query(api.identity.profiles.getMyProfile, {}),
    ).rejects.toThrow(/Account suspended/);

    await unban(tHarley, makerId);
    await ban(tHarley, makerId, { reason: "timed", expiresInSeconds: 60 });
    const bannedProfile = await getUser(t, makerId);
    expect(bannedProfile?.accountStatus).toBe("suspended");
    const expiresAt = bannedProfile?.banExpiresAt;
    expect(expiresAt).toBeTypeOf("number");
    if (expiresAt === undefined) throw new Error("expected banExpiresAt");

    expect((await liftBan(t, makerId, expiresAt)).lifted).toBe(false);
    expect((await liftBan(t, makerId, expiresAt - 1)).lifted).toBe(false);

    const pastExpiresAt = Date.now() - 1_000;
    await patchUser(t, makerId, { banExpiresAt: pastExpiresAt });
    expect((await liftBan(t, makerId, pastExpiresAt)).lifted).toBe(true);
    const activeAfter = await getUser(t, makerId);
    expect(activeAfter?.accountStatus).toBe("active");
    expect(activeAfter?.banExpiresAt).toBeUndefined();
    expect(activeAfter?.banReason).toBeUndefined();
  });

  test("liftExpiredBan backs off exponentially, stops at the attempt cap, and audits exhaustion", async () => {
    const { t, makerId } = await setupUsers();
    const base = Date.now();
    const expiredAt = base - 1_000;
    await patchUser(t, makerId, {
      accountStatus: "suspended",
      banReason: "retry target",
      banExpiresAt: expiredAt,
    });

    const makeSpy = () => {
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
    const runFail = (
      spy: ReturnType<typeof makeSpy>,
      msg: string,
      args: { expectedBanExpiresAt: number; attempt?: number },
    ) =>
      t.run((c) =>
        liftExpiredBan(
          {
            ...c,
            scheduler: spy.scheduler,
            runMutation: async () => {
              throw new Error(msg);
            },
          },
          { profileId: makerId, ...args },
        ),
      );

    for (const [idx, mult] of [1, 2, 4, 8].entries()) {
      const attempt = idx + 1;
      const spy = makeSpy();
      const res = await runFail(spy, "mirror unavailable", {
        expectedBanExpiresAt: expiredAt,
        ...(attempt === 1 ? {} : { attempt }),
      });
      expect(res).toEqual({ lifted: false, rescheduled: true });
      expect(spy.runAfter).toHaveLength(1);
      expect(spy.runAfter[0]?.delay).toBe(BAN_LIFT_RETRY_DELAY_MS * mult);
      expect(spy.runAfter[0]?.args).toMatchObject({
        profileId: makerId,
        expectedBanExpiresAt: expiredAt,
        attempt: attempt + 1,
      });
      expect(spy.runAt).toHaveLength(0);
    }

    const exhSpy = makeSpy();
    const exhRes = await runFail(
      exhSpy,
      "mirror broke token=supersecret for user@example.com",
      { expectedBanExpiresAt: expiredAt, attempt: MAX_BAN_LIFT_ATTEMPTS },
    );
    expect(exhRes).toEqual({ lifted: false, rescheduled: false });
    expect(exhSpy.runAfter).toHaveLength(0);
    expect(exhSpy.runAt).toHaveLength(0);
    expect(await getUser(t, makerId)).toMatchObject({
      accountStatus: "suspended",
      banReason: "retry target",
      banExpiresAt: expiredAt,
    });

    const audits = await auditsOf(t, "profile.banExpiryFailed", makerId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: "profile.banExpiryFailed",
      targetType: "userProfile",
      targetId: makerId,
    });
    expect(audits[0]?.actorProfileId).toBeUndefined();
    const details = audits[0]?.details ?? "";
    for (const s of [
      `attempt=${MAX_BAN_LIFT_ATTEMPTS}`,
      `maxAttempts=${MAX_BAN_LIFT_ATTEMPTS}`,
      `expectedBanExpiresAt=${expiredAt}`,
      "token=[redacted]",
    ]) {
      expect(details).toContain(s);
    }
    expect(details).not.toContain("supersecret");
    expect(details).not.toContain("user@example.com");

    const futureExpiry = base + 60_000;
    await patchUser(t, makerId, { banExpiresAt: futureExpiry });
    const earlySpy = makeSpy();
    await withFakeClock(base, async () => {
      const res = await t.run((c) =>
        liftExpiredBan(
          { ...c, scheduler: earlySpy.scheduler },
          {
            profileId: makerId,
            expectedBanExpiresAt: futureExpiry,
            attempt: 3,
          },
        ),
      );
      expect(res).toEqual({ lifted: false, rescheduled: true });
    });
    expect(earlySpy.runAt).toHaveLength(1);
    expect(earlySpy.runAt[0]).toMatchObject({
      ts: futureExpiry,
      args: {
        profileId: makerId,
        expectedBanExpiresAt: futureExpiry,
        attempt: 3,
      },
    });
    expect(earlySpy.runAfter).toHaveLength(0);

    const initSpy = makeSpy();
    await withFakeClock(base, async () => {
      const res = await t.run((c) =>
        liftExpiredBan(
          { ...c, scheduler: initSpy.scheduler },
          { profileId: makerId, expectedBanExpiresAt: futureExpiry },
        ),
      );
      expect(res).toEqual({ lifted: false, rescheduled: true });
    });
    expect(initSpy.runAt).toHaveLength(1);
    expect(initSpy.runAt[0]?.args).not.toHaveProperty("attempt");

    await withFakeClock(base, async () => {
      const res = await t.run((c) =>
        liftExpiredBan(
          { db: c.db, runMutation: c.runMutation },
          { profileId: makerId, expectedBanExpiresAt: futureExpiry },
        ),
      );
      expect(res).toEqual({ lifted: false, rescheduled: false });
    });

    const maxEdge = MAX_DATE_MS - 20_000;
    await patchUser(t, makerId, {
      accountStatus: "suspended",
      banExpiresAt: maxEdge,
    });
    const clampSpy = makeSpy();
    await withFakeClock(MAX_DATE_MS - 10_000, async () => {
      expect(
        await runFail(clampSpy, "mirror down at boundary", {
          expectedBanExpiresAt: maxEdge,
        }),
      ).toEqual({ lifted: false, rescheduled: true });
    });
    expect(clampSpy.runAfter).toHaveLength(1);
    expect(clampSpy.runAfter[0]?.delay).toBe(10_000);

    const capSpy = makeSpy();
    await withFakeClock(MAX_DATE_MS, async () => {
      expect(
        await runFail(capSpy, "mirror down at MAX_DATE_MS", {
          expectedBanExpiresAt: maxEdge,
        }),
      ).toEqual({ lifted: false, rescheduled: false });
    });
    expect(capSpy.runAfter).toHaveLength(0);

    for (const attempt of [0, -1, 1.5, MAX_BAN_LIFT_ATTEMPTS + 1]) {
      await expect(liftBan(t, makerId, futureExpiry, attempt)).rejects.toThrow(
        /attempt must be an integer between 1 and 5/,
      );
    }
  });
});

describe("WS-I2 stored-email normalization regressions (T02-01)", () => {
  test("control characters in a stored profile email do not block inviting the clean address", async () => {
    const ctx = await setupUsers();
    const { t, tMaker } = ctx;
    const orgId = await createOrg(ctx, "Control Email Invite Lab");
    await insertUser(
      t,
      "corrupt-invite-target",
      "Corrupt Target",
      "clean-invite@example.test\u0001",
    );
    const inviteResult = await invite(
      tMaker,
      orgId,
      "clean-invite@example.test",
    );
    expect((await getInvite(t, inviteResult.invitationId))?.email).toBe(
      "clean-invite@example.test",
    );
  });

  test("removing a member whose stored profile email contains a control character succeeds and audits", async () => {
    const ctx = await setupUsers();
    const { t, tMaker } = ctx;
    const orgId = await createOrg(ctx, "Control Email Remove Lab");
    const targetId = await insertUser(
      t,
      "corrupt-remove-target",
      "Corrupt Remove Target",
      "remove-target@example.test\u0001",
    );
    await addMember(ctx, orgId, targetId, "member");
    const membership = await t.run((c) =>
      c.db
        .query("memberships")
        .withIndex("by_org_user", (q) =>
          q.eq("organizationId", orgId).eq("userProfileId", targetId),
        )
        .first(),
    );
    if (!membership) throw new Error("membership missing");
    await tMaker.mutation(api.identity.memberships.removeMember, {
      organizationId: orgId,
      membershipId: membership._id,
    });
    expect(
      await t.run((c) => c.db.get("memberships", membership._id)),
    ).toBeNull();
    expect(await auditsOf(t, "member.removed", membership._id)).toHaveLength(1);
  });

  test("upsertProfileFromAuthUser tolerates a control-character email without bootstrapping platform admin", async () => {
    const t = freshBaTest();
    await withEnv(
      { PLATFORM_ADMIN_EMAILS: "control-bootstrap@example.test" },
      async () => {
        const profileId = await upsert(
          t,
          "control-bootstrap-auth",
          "Control Bootstrap",
          "control-bootstrap@example.test\u0001",
          true,
        );
        expect(await getUser(t, profileId)).toMatchObject({
          email: "control-bootstrap@example.test\u0001",
          privileges: [],
          platformAdmin: false,
        });
        expect(
          await auditsOf(t, "profile.bootstrapAdmin", profileId),
        ).toHaveLength(0);
      },
    );
  });

  test("control whitespace around a verified allowlisted email never bootstraps platform admin", async () => {
    const t = freshBaTest();
    await withEnv(
      { PLATFORM_ADMIN_EMAILS: "whitespace-bootstrap@example.test" },
      async () => {
        for (const [index, email] of [
          "whitespace-bootstrap@example.test\n",
          "whitespace-bootstrap@example.test\r",
          "whitespace-bootstrap@example.test\t",
          "\twhitespace-bootstrap@example.test",
        ].entries()) {
          const profileId = await upsert(
            t,
            `whitespace-bootstrap-auth-${index}`,
            `Whitespace Bootstrap ${index}`,
            email,
            true,
          );
          expect(await getUser(t, profileId)).toMatchObject({
            email,
            privileges: [],
            platformAdmin: false,
          });
          expect(
            await auditsOf(t, "profile.bootstrapAdmin", profileId),
          ).toHaveLength(0);
        }
      },
    );
  });

  test("strict invite argument validation still rejects controls, overlong emails, and bad formats", async () => {
    const ctx = await setupUsers();
    const { tMaker } = ctx;
    const orgId = await createOrg(ctx, "Strict Invite Email Lab");
    await expect(
      invite(tMaker, orgId, "strict@example.test\u0001"),
    ).rejects.toThrow(/control characters/);
    await expect(
      invite(tMaker, orgId, `${"a".repeat(320)}@example.test`),
    ).rejects.toThrow(/Invalid email/);
    await expect(invite(tMaker, orgId, "not-an-email")).rejects.toThrow(
      /Invalid email/,
    );
  });
});
