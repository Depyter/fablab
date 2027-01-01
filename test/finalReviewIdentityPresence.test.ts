// Final review regression coverage for identity membership listing/ban
// invariants, email normalization, cursor time validation, and component-backed
// comms presence authorization/revocation behavior.
import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import type { MutationCtx } from "../convex/_generated/server";
import {
  inviteMember,
  liftExpiredBan,
  listAssignableStaff,
  listMembers,
  listMembersPage,
  listMyOrganizations,
  listMyOrganizationsPage,
  listOrgMemberProfileIdsPage,
  listOrgMembershipsPage,
  MAX_BAN_EXPIRES_IN_SECONDS,
  requestBanUser as requestBanUserService,
} from "../convex/identity/service";
import { MAX_DATE_MS } from "../convex/lib/invariants";
import {
  decodeTimeIdCursor,
  encodeTimeIdCursor,
} from "../convex/lib/pagination";
import {
  addMember,
  createOrg,
  HOUR_MS,
  insertOrg,
  type TestSetup,
} from "./fixtures";
import { setupUsers, withFakeClock } from "./helper";

type ServiceScheduler = MutationCtx["scheduler"];
type DbWriter = MutationCtx["db"];

const fail = (p: Promise<unknown>, pat: RegExp) =>
  expect(p).rejects.toThrow(pat);

function spy() {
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
  } as unknown as ServiceScheduler;
  return { scheduler, runAt, runAfter };
}

interface ScheduledJobView {
  name: string;
  scheduledTime: number | null;
  args: unknown;
}

async function jobs(ctx: TestSetup): Promise<ScheduledJobView[]> {
  return await ctx.t.run(async (c) =>
    (await c.db.system.query("_scheduled_functions").collect()).map((row) => {
      const record = row as unknown as {
        name?: unknown;
        scheduledTime?: unknown;
        args?: unknown;
      };
      return {
        name: String(record.name ?? ""),
        scheduledTime:
          typeof record.scheduledTime === "number"
            ? record.scheduledTime
            : null,
        args: record.args,
      };
    }),
  );
}

const arg0 = (job: ScheduledJobView): Record<string, unknown> =>
  !Array.isArray(job.args) ||
  typeof job.args[0] !== "object" ||
  job.args[0] === null
    ? {}
    : (job.args[0] as Record<string, unknown>);

async function conv(
  ctx: TestSetup,
  organizationId: Id<"organizations">,
  memberProfileIds: Array<Id<"userProfile">>,
) {
  const { conversationId } = await ctx.tMaker.mutation(
    api.comms.chat.createConversation,
    {
      organizationId,
      title: "Final Review Presence",
      visibility: "private",
      memberProfileIds,
    },
  );
  return conversationId;
}

const prof = (db: DbWriter, userId: string, name: string, email: string) =>
  db.insert("userProfile", {
    userId,
    name,
    email,
    privileges: [],
    accountStatus: "active",
  });
const orgRow = (db: DbWriter, name: string, slug: string) =>
  db.insert("organizations", {
    name,
    slug,
    timeZone: "Asia/Manila",
    currency: "PHP",
    status: "active",
  });

const memRows = async (
  db: DbWriter,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
  count: number,
  role: "owner" | "admin" | "member" = "member",
) => {
  for (let i = 0; i < count; i += 1) {
    await db.insert("memberships", {
      organizationId,
      userProfileId,
      role,
      status: "active",
    });
  }
};

const profDoc = (ctx: TestSetup, id: Id<"userProfile">) =>
  ctx.t.run((c) => c.db.get("userProfile", id));

describe("final review identity & presence regressions", () => {
  test("listMembers fails closed when 1000 missing-profile memberships hide a later live member, while the page helper advances to it", async () => {
    const ctx = await setupUsers();
    const orgId = await insertOrg(ctx, "Stale Members Org");
    const liveProfileId = await ctx.t.run(async (c) => {
      const staleId = await prof(
        c.db,
        "stale-member-profile",
        "Stale Member",
        "stale-member@example.test",
      );
      const liveId = await prof(
        c.db,
        "live-member-profile",
        "Live Member",
        "live-member@example.test",
      );
      await memRows(c.db, orgId, staleId, 1000);
      await memRows(c.db, orgId, liveId, 1, "owner");
      await c.db.delete("userProfile", staleId);
      return liveId;
    });

    await fail(
      ctx.t.run((c) =>
        listMembers(c, { organizationId: orgId, includeEmails: false }),
      ),
      /Too many memberships for this organization/,
    );

    const first = await ctx.t.run((c) =>
      listMembersPage(c, { organizationId: orgId, includeEmails: false }),
    );
    expect(first).toMatchObject({ items: [], truncated: true, hasMore: true });
    expect(first.nextCursor).toBeTypeOf("string");
    const cursor = first.nextCursor;
    if (cursor === undefined) throw new Error("expected next cursor");

    const second = await ctx.t.run((c) =>
      listMembersPage(c, {
        organizationId: orgId,
        includeEmails: false,
        cursor,
      }),
    );
    expect(second).toMatchObject({ truncated: false, hasMore: false });
    expect(second.nextCursor).toBeUndefined();
    expect(second.items.map((e) => e.userProfileId)).toEqual([liveProfileId]);
  }, 30_000);

  test("listMyOrganizations fails closed on 1000 dangling memberships hiding a later live org, while the page helper reaches it", async () => {
    const ctx = await setupUsers();
    const { userProfileId, liveOrgId } = await ctx.t.run(async (c) => {
      const deletedOrgId = await orgRow(
        c.db,
        "Deleted Dangling Org",
        "deleted-dangling-org",
      );
      await c.db.delete("organizations", deletedOrgId);
      const profileId = await prof(
        c.db,
        "dangling-my-orgs-profile",
        "Dangling Orgs User",
        "dangling-orgs@example.test",
      );
      await memRows(c.db, deletedOrgId, profileId, 1000);
      const liveId = await orgRow(c.db, "Live Later Org", "live-later-org");
      await memRows(c.db, liveId, profileId, 1);
      return { userProfileId: profileId, liveOrgId: liveId };
    });

    await fail(
      ctx.t.run((c) => listMyOrganizations(c, { userProfileId })),
      /Too many memberships for this profile/,
    );

    const first = await ctx.t.run((c) =>
      listMyOrganizationsPage(c, { userProfileId }),
    );
    expect(first).toMatchObject({ items: [], truncated: true });
    expect(first.nextCursor).toBeTypeOf("string");
    const cursor = first.nextCursor;
    if (cursor === undefined) throw new Error("expected next cursor");

    const second = await ctx.t.run((c) =>
      listMyOrganizationsPage(c, { userProfileId, cursor }),
    );
    expect(second.truncated).toBe(false);
    expect(second.items.map((org) => org._id)).toEqual([liveOrgId]);
  }, 30_000);

  test("listAssignableStaff budgets the shared staff-role cap across buckets and ignores non-staff crowds", async () => {
    const ctx = await setupUsers();
    const { overBudgetOrgId, memberCrowdOrgId } = await ctx.t.run(async (c) => {
      const overOrg = await orgRow(
        c.db,
        "Staff Budget Org",
        "staff-budget-org",
      );
      await memRows(c.db, overOrg, ctx.makerId, 600, "owner");
      await memRows(c.db, overOrg, ctx.makerId, 401, "admin");

      const crowdOrg = await orgRow(
        c.db,
        "Member Crowd Org",
        "member-crowd-org",
      );
      await memRows(c.db, crowdOrg, ctx.makerId, 1001, "member");
      await memRows(c.db, crowdOrg, ctx.makerId, 1, "owner");
      return { overBudgetOrgId: overOrg, memberCrowdOrgId: crowdOrg };
    });

    await fail(
      ctx.t.run((c) =>
        listAssignableStaff(c, { organizationId: overBudgetOrgId }),
      ),
      /Too many staff memberships for this organization/,
    );

    const staff = await ctx.t.run((c) =>
      listAssignableStaff(c, { organizationId: memberCrowdOrgId }),
    );
    expect(staff.map((entry) => entry._id)).toEqual([ctx.makerId]);
  }, 30_000);

  test("listPresence resolves active org members, excludes suspended/removed users, and blocks outsiders and cross-org callers", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrg(ctx, "Presence Authz Org");
    await addMember(ctx, orgId, ctx.harleyId, "member");
    const { ghostProfileId } = await ctx.t.run(async (c) => {
      const ghostId = await prof(
        c.db,
        "presence-ghost-profile",
        "Presence Ghost",
        "presence-ghost@example.test",
      );
      await memRows(c.db, orgId, ghostId, 1);
      const outsiderId = await prof(
        c.db,
        "presence-outsider-member",
        "Presence Outsider Member",
        "presence-outsider@example.test",
      );
      await memRows(c.db, orgId, outsiderId, 1);
      return { ghostProfileId: ghostId };
    });

    const convId = await conv(ctx, orgId, [ctx.harleyId, ghostProfileId]);
    const tGhost = ctx.t.withIdentity({
      subject: "presence-ghost-profile",
      name: "Presence Ghost",
    });

    await ctx.tHarley.mutation(api.comms.presence.heartbeat, {
      organizationId: orgId,
      conversationId: convId,
    });
    await ctx.tMaker.mutation(api.comms.presence.heartbeat, {
      organizationId: orgId,
      conversationId: convId,
    });
    await tGhost.mutation(api.comms.presence.heartbeat, {
      organizationId: orgId,
      conversationId: convId,
    });

    // Suspend ghost after heartbeat: listPresence must immediately hide them.
    await ctx.t.run(async (c) => {
      const ghostMembership = await c.db
        .query("memberships")
        .withIndex("by_org_user", (q) =>
          q.eq("organizationId", orgId).eq("userProfileId", ghostProfileId),
        )
        .first();
      if (!ghostMembership) throw new Error("ghost membership missing");
      await c.db.patch("memberships", ghostMembership._id, {
        status: "suspended",
      });
    });

    const listed = await ctx.tMaker.query(api.comms.presence.listPresence, {
      organizationId: orgId,
      conversationId: convId,
    });
    expect(listed.map((e) => e.userProfileId)).toEqual(
      [ctx.harleyId, ctx.makerId].sort(),
    );
    expect(listed.find((e) => e.userProfileId === ctx.harleyId)).toMatchObject({
      name: "Harley",
    });
    expect(listed.find((e) => e.userProfileId === ctx.makerId)).toMatchObject({
      name: "Maker",
    });
    expect(listed.some((e) => e.userProfileId === ghostProfileId)).toBe(false);

    const tOutsider = ctx.t.withIdentity({
      subject: "presence-outsider-member",
      name: "Presence Outsider Member",
    });
    for (const call of [
      () =>
        tOutsider.query(api.comms.presence.listPresence, {
          organizationId: orgId,
          conversationId: convId,
        }),
      () =>
        tOutsider.mutation(api.comms.presence.heartbeat, {
          organizationId: orgId,
          conversationId: convId,
        }),
    ]) {
      await fail(call(), /not-a-room-member/);
    }
    await fail(
      ctx.tAera.query(api.comms.presence.listPresence, {
        organizationId: orgId,
        conversationId: convId,
      }),
      /Not a member of this organization/,
    );
  });

  test("every timed-ban writer schedules a lift for the exact stored expiry and only timed bans schedule", async () => {
    const ctx = await setupUsers();
    const liftJobs = async () =>
      (await jobs(ctx)).filter((job) =>
        job.name.includes("liftExpiredBanInternal"),
      );
    const resetMaker = () =>
      ctx.t.run((c) =>
        c.db.patch("userProfile", ctx.makerId, {
          accountStatus: "active",
          banReason: undefined,
          banExpiresAt: undefined,
        }),
      );
    const assertWriter = async (
      idx: number,
      run: () => Promise<number | undefined>,
    ) => {
      const expected = await run();
      const profile = await profDoc(ctx, ctx.makerId);
      const expiry = expected ?? profile?.banExpiresAt;
      expect(typeof expiry).toBe("number");
      if (expiry === undefined) throw new Error(`missing expiry ${idx}`);
      expect(profile?.banExpiresAt).toBe(expiry);
      const jobs = await liftJobs();
      expect(jobs).toHaveLength(idx + 1);
      expect(jobs[idx]?.scheduledTime).toBe(expiry);
      expect(arg0(jobs[idx] as ScheduledJobView)).toMatchObject({
        profileId: ctx.makerId,
        expectedBanExpiresAt: expiry,
      });
      await resetMaker();
    };

    await assertWriter(0, async () => {
      await ctx.tAera.mutation(api.identity.profiles.requestBanUser, {
        profileId: ctx.makerId,
        reason: "writer one",
        expiresInSeconds: 3600,
      });
      return undefined;
    });
    const timedWriters = [
      [internal.identity.profiles.applyProfileBanState, "writer two", 2],
      [internal.identity.profiles.setProfileBanState, "writer three", 3],
    ] as const;
    for (const [offset, [endpoint, reason, hours]] of timedWriters.entries()) {
      await assertWriter(offset + 1, async () => {
        const exp = Date.now() + hours * HOUR_MS;
        await ctx.t.mutation(endpoint, {
          profileId: ctx.makerId,
          suspended: true,
          reason,
          expiresAt: exp,
        });
        return exp;
      });
    }
    await assertWriter(3, async () => {
      const exp = Date.now() + 4 * HOUR_MS;
      await ctx.t.mutation(
        internal.identity.profiles.syncProfileFromAuthUpdate,
        {
          authUserId: ctx.makerAuthId,
          name: "Maker",
          email: "delivered+maker@resend.dev",
          banned: true,
          banReason: "writer four",
          banExpiresAt: exp,
        },
      );
      return exp;
    });

    const jobsBeforePermanent = (await liftJobs()).length;
    await ctx.tAera.mutation(api.identity.profiles.requestBanUser, {
      profileId: ctx.makerId,
      reason: "permanent writer",
    });
    const profile = await profDoc(ctx, ctx.makerId);
    expect(profile?.accountStatus).toBe("suspended");
    expect(profile?.banExpiresAt).toBeUndefined();
    expect(await liftJobs()).toHaveLength(jobsBeforePermanent);
  });

  test("liftExpiredBan reschedules early fires/retries, guards the expected expiry, and preserves tombstones", async () => {
    const ctx = await setupUsers();
    const base = Date.now();
    const earlyExpiry = base + 60_000;
    await ctx.t.run((c) =>
      c.db.patch("userProfile", ctx.makerId, {
        accountStatus: "suspended",
        banReason: "early",
        banExpiresAt: earlyExpiry,
      }),
    );

    const runLift = (
      s: ReturnType<typeof spy>,
      expectedBanExpiresAt: number,
      failMirror = false,
    ) =>
      ctx.t.run((c) =>
        liftExpiredBan(
          {
            ...c,
            scheduler: s.scheduler,
            ...(failMirror
              ? {
                  runMutation: async () => {
                    throw new Error("mirror unavailable");
                  },
                }
              : {}),
          },
          { profileId: ctx.makerId, expectedBanExpiresAt },
        ),
      );
    const earlySpy = spy();
    expect(
      (await withFakeClock(base, () => runLift(earlySpy, earlyExpiry))).lifted,
    ).toBe(false);
    expect(earlySpy.runAt).toHaveLength(1);
    expect(earlySpy.runAt[0]?.ts).toBe(earlyExpiry);
    expect(earlySpy.runAt[0]?.args).toMatchObject({
      profileId: ctx.makerId,
      expectedBanExpiresAt: earlyExpiry,
    });
    expect(earlySpy.runAfter).toHaveLength(0);

    const mismatchSpy = spy();
    expect((await runLift(mismatchSpy, earlyExpiry - 1)).lifted).toBe(false);
    expect(mismatchSpy.runAt).toHaveLength(0);
    expect(mismatchSpy.runAfter).toHaveLength(0);

    const expiredAt = base - 1_000;
    await ctx.t.run((c) =>
      c.db.patch("userProfile", ctx.makerId, { banExpiresAt: expiredAt }),
    );
    const retrySpy = spy();
    expect(
      (await withFakeClock(base, () => runLift(retrySpy, expiredAt, true)))
        .lifted,
    ).toBe(false);
    expect(retrySpy.runAfter).toHaveLength(1);
    expect(retrySpy.runAfter[0]?.delay).toBe(60_000);
    expect(retrySpy.runAfter[0]?.args).toMatchObject({
      profileId: ctx.makerId,
      expectedBanExpiresAt: expiredAt,
    });
    expect(retrySpy.runAt).toHaveLength(0);
    expect(await profDoc(ctx, ctx.makerId)).toMatchObject({
      accountStatus: "suspended",
      banReason: "early",
      banExpiresAt: expiredAt,
    });

    const tombstoneAt = base + 123;
    await ctx.t.run((c) =>
      c.db.patch("userProfile", ctx.makerId, { accountDeletedAt: tombstoneAt }),
    );
    const tombSpy = spy();
    expect(
      (await withFakeClock(base + 10_000, () => runLift(tombSpy, expiredAt)))
        .lifted,
    ).toBe(false);
    expect(tombSpy.runAt).toHaveLength(0);
    expect(tombSpy.runAfter).toHaveLength(0);

    const jobsBeforeSync = await jobs(ctx);
    await ctx.t.mutation(internal.identity.profiles.syncProfileFromAuthUpdate, {
      authUserId: ctx.makerAuthId,
      name: "Maker",
      email: "delivered+maker@resend.dev",
      banned: true,
      banReason: "late tombstone rewrite",
      banExpiresAt: base + 999_999,
    });
    expect(await profDoc(ctx, ctx.makerId)).toMatchObject({
      accountDeletedAt: tombstoneAt,
      accountStatus: "suspended",
      banReason: "early",
      banExpiresAt: expiredAt,
    });
    expect(await jobs(ctx)).toHaveLength(jobsBeforeSync.length);
  });

  test("normalizeEmail fail every C0/C1 control character", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrg(ctx, "Control Char Email Org");
    const controlCodes = [
      ...Array.from({ length: 0x20 }, (_, i) => i),
      ...Array.from({ length: 0x21 }, (_, i) => 0x7f + i),
    ];

    await ctx.t.run(async (c) => {
      const invite = (email: string) =>
        inviteMember(c, {
          organizationId: orgId,
          actorProfileId: ctx.makerId,
          email,
          role: "member",
        });
      for (const code of controlCodes) {
        await fail(
          invite(`user${String.fromCharCode(code)}@example.test`),
          /email must not contain control characters/,
        );
      }
      await fail(invite("\tuser@example.test"), /control characters/);
    });
    expect(await ctx.t.run((c) => c.db.query("invitations").collect())).toEqual(
      [],
    );
  });

  test("requestBanUser fail unsafe or excessive expiresInSeconds and stores only safe bound expiry", async () => {
    const ctx = await setupUsers();
    const badValues = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER + 1,
      MAX_BAN_EXPIRES_IN_SECONDS + 1,
      0,
      -1,
      1.5,
    ];
    await ctx.t.run(async (c) => {
      const ban = (expiresInSeconds: number) =>
        requestBanUserService(c, {
          actorProfileId: ctx.aeraId,
          profileId: ctx.makerId,
          reason: "bad expiry",
          expiresInSeconds,
        });
      for (const expiresInSeconds of badValues) {
        await fail(
          ban(expiresInSeconds),
          /expiresInSeconds must be a positive integer/,
        );
      }
    });
    const untouched = await profDoc(ctx, ctx.makerId);
    expect(untouched?.accountStatus).toBe("active");
    expect(untouched?.banExpiresAt).toBeUndefined();
    const schedSpy = spy();
    await ctx.t.run((c) =>
      requestBanUserService(
        {
          ...c,
          scheduler: schedSpy.scheduler,
          runMutation: async () => ({ isDone: true, continueCursor: "" }),
        },
        {
          actorProfileId: ctx.aeraId,
          profileId: ctx.makerId,
          reason: "max bound",
          expiresInSeconds: MAX_BAN_EXPIRES_IN_SECONDS,
        },
      ),
    );
    const bounded = await profDoc(ctx, ctx.makerId);
    expect(bounded?.accountStatus).toBe("suspended");
    expect(typeof bounded?.banExpiresAt).toBe("number");
    expect(Number.isSafeInteger(bounded?.banExpiresAt)).toBe(true);
    expect(bounded?.banExpiresAt ?? 0).toBeGreaterThan(Date.now());
    expect(schedSpy.runAt).toHaveLength(1);
    expect(schedSpy.runAt[0]?.ts).toBe(bounded?.banExpiresAt);
  });

  test("decodeTimeIdCursor and identity page cursors reject malformed/fractional creation times", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrg(ctx, "Cursor Time Org");
    const membership = await ctx.t.run((c) =>
      c.db
        .query("memberships")
        .withIndex("by_org_user", (q) =>
          q.eq("organizationId", orgId).eq("userProfileId", ctx.makerId),
        )
        .first(),
    );
    if (!membership) throw new Error("expected membership");
    const id = membership._id;

    const badTimes: unknown[] = [
      1.5,
      -1,
      MAX_DATE_MS + 1,
      Number.MAX_SAFE_INTEGER + 1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      "100",
    ];
    const badCursor = (value: string) =>
      expect(() => decodeTimeIdCursor(value)).toThrow(/Invalid cursor/);
    for (const creationTime of badTimes) {
      badCursor(JSON.stringify({ creationTime, id }));
    }
    for (const payload of [
      { creationTime: 1, id, extra: true },
      { creationTime: 1, creationTimeFraction: 0, id },
      { creationTime: 1, creationTimeFraction: 1, id },
      { creationTime: 1, creationTimeFraction: "0.5", id },
    ]) {
      badCursor(JSON.stringify(payload));
    }
    expect(() =>
      decodeTimeIdCursor(
        JSON.stringify({ scope: "wrong", creationTime: 1, id }),
        { scope: "myOrganizations" },
      ),
    ).toThrow(/Invalid cursor/);
    expect(
      decodeTimeIdCursor(JSON.stringify({ creationTime: 100, id: "abc" })),
    ).toEqual({ creationTime: 100, id: "abc" });

    const encoded = encodeTimeIdCursor(
      { _creationTime: 1234.5, _id: id },
      "myOrganizations",
    );
    const encodedObj = JSON.parse(encoded) as Record<string, unknown>;
    expect(encodedObj.creationTime).toBe(1234);
    expect(Number.isSafeInteger(encodedObj.creationTime)).toBe(true);
    expect(decodeTimeIdCursor(encoded, { scope: "myOrganizations" })).toEqual({
      creationTime: 1234.5,
      id,
    });

    await ctx.t.run(async (c) => {
      for (const creationTime of badTimes) {
        const base = { userProfileId: ctx.makerId, creationTime, id };
        await fail(
          listOrgMembershipsPage(c, {
            organizationId: orgId,
            cursor: JSON.stringify(base),
          }),
          /Invalid organization membership page cursor/,
        );
        await fail(
          listOrgMemberProfileIdsPage(c, {
            organizationId: orgId,
            cursor: JSON.stringify({ ...base, lastEmittedProfileId: null }),
          }),
          /Invalid organization member profile ids cursor/,
        );
        await fail(
          listMyOrganizationsPage(c, {
            userProfileId: ctx.makerId,
            cursor: JSON.stringify({
              scope: "myOrganizations",
              creationTime,
              id,
            }),
          }),
          /Invalid my-organizations page cursor/,
        );
      }
    });
  });
});
