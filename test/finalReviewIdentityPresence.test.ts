// Final review regression coverage for identity membership listing/ban
// invariants, email normalization, cursor time validation, and comms
// presence starvation/expiry/purge behavior.
import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../convex/_generated/server";
import {
  expirePresence,
  listPresenceForConversation,
  purgeExpiredPresence,
} from "../convex/comms/service";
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
import { loadActor } from "../convex/lib/authz";
import { MAX_DATE_MS } from "../convex/lib/invariants";
import {
  decodeTimeIdCursor,
  encodeTimeIdCursor,
} from "../convex/lib/pagination";
import { flushScheduledFunctions, setupUsers, withFakeClock } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type ServiceScheduler = MutationCtx["scheduler"];

const HOUR_MS = 3_600_000;

function makeSchedulerSpy() {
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

async function scheduledJobs(ctx: Ctx): Promise<ScheduledJobView[]> {
  return await ctx.t.run(async (c) => {
    const rows = await c.db.system.query("_scheduled_functions").collect();
    return rows.map((row) => {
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
    });
  });
}

function firstJobArg(job: ScheduledJobView): Record<string, unknown> {
  if (
    !Array.isArray(job.args) ||
    typeof job.args[0] !== "object" ||
    job.args[0] === null
  ) {
    return {};
  }
  return job.args[0] as Record<string, unknown>;
}

async function insertOrg(
  ctx: Ctx,
  name: string,
  status: "active" | "archived" = "active",
): Promise<Id<"organizations">> {
  return await ctx.t.run((c) =>
    c.db.insert("organizations", {
      name,
      slug: `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${Date.now()}`,
      timeZone: "Asia/Manila",
      currency: "PHP",
      status,
    }),
  );
}

async function createOrgViaMaker(
  ctx: Ctx,
  name: string,
): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function addOrgMembership(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
  role: "owner" | "admin" | "staff" | "member" = "member",
  status: "active" | "suspended" = "active",
): Promise<void> {
  await ctx.t.run((c) =>
    c.db.insert("memberships", {
      organizationId,
      userProfileId,
      role,
      status,
    }),
  );
}

async function createConversation(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  memberProfileIds: Array<Id<"userProfile">>,
): Promise<Id<"commsConversations">> {
  const { conversationId } = await ctx.tMaker.mutation(
    api.comms.chat.createConversation,
    {
      organizationId,
      title: "Final Review Presence",
      visibility: "private",
      memberProfileIds,
    },
  );
  return conversationId as Id<"commsConversations">;
}

const QUERY_TERMINAL_METHODS = new Set([
  "take",
  "first",
  "collect",
  "unique",
  "paginate",
]);

interface QueryCall {
  table: string;
  terminals: Array<{ method: string; arg: unknown }>;
}

function isThenable(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    "then" in value &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function createQuerySpyDb(db: QueryCtx["db"]): {
  db: QueryCtx["db"];
  calls: QueryCall[];
} {
  const calls: QueryCall[] = [];
  const wrapBuilder = <T extends object>(builder: T, call: QueryCall): T =>
    new Proxy(builder, {
      get(target, prop, receiver) {
        const value: unknown = Reflect.get(target, prop, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]): unknown => {
          if (typeof prop === "string" && QUERY_TERMINAL_METHODS.has(prop)) {
            call.terminals.push({ method: prop, arg: args[0] });
          }
          const result: unknown = (value as (...a: unknown[]) => unknown).apply(
            target,
            args,
          );
          if (
            result !== null &&
            typeof result === "object" &&
            !isThenable(result)
          ) {
            return wrapBuilder(result, call);
          }
          return result;
        };
      },
    });

  const spyDb = new Proxy(db, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (prop === "query" && typeof value === "function") {
        return (table: unknown): unknown => {
          const call: QueryCall = { table: String(table), terminals: [] };
          calls.push(call);
          const builder = (value as (...a: unknown[]) => object).apply(target, [
            table,
          ]);
          return wrapBuilder(builder, call);
        };
      }
      if (typeof value === "function") {
        return (value as (...args: unknown[]) => unknown).bind(target);
      }
      return value;
    },
  }) as QueryCtx["db"];
  return { db: spyDb, calls };
}

describe("final review identity & presence regressions", () => {
  test("listMembers fails closed when 1000 missing-profile memberships hide a later live member, while the page helper advances to it", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Stale Members Org");
    const { liveProfileId } = await ctx.t.run(async (c) => {
      const staleProfileId = await c.db.insert("userProfile", {
        userId: "stale-member-profile",
        name: "Stale Member",
        email: "stale-member@example.test",
        privileges: [],
        accountStatus: "active",
      });
      const liveProfileId = await c.db.insert("userProfile", {
        userId: "live-member-profile",
        name: "Live Member",
        email: "live-member@example.test",
        privileges: [],
        accountStatus: "active",
      });
      for (let i = 0; i < 1000; i += 1) {
        await c.db.insert("memberships", {
          organizationId,
          userProfileId: staleProfileId,
          role: "member",
          status: "active",
        });
      }
      await c.db.insert("memberships", {
        organizationId,
        userProfileId: liveProfileId,
        role: "staff",
        status: "active",
      });
      await c.db.delete("userProfile", staleProfileId);
      return { liveProfileId };
    });

    await expect(
      ctx.t.run((c) =>
        listMembers(c, { organizationId, includeEmails: false }),
      ),
    ).rejects.toThrow(/Too many memberships for this organization/);

    const first = await ctx.t.run((c) =>
      listMembersPage(c, { organizationId, includeEmails: false }),
    );
    expect(first.items).toEqual([]);
    expect(first.truncated).toBe(true);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toBeTypeOf("string");
    const cursor = first.nextCursor;
    if (cursor === undefined) throw new Error("expected next cursor");

    const second = await ctx.t.run((c) =>
      listMembersPage(c, {
        organizationId,
        includeEmails: false,
        cursor,
      }),
    );
    expect(second.truncated).toBe(false);
    expect(second.hasMore).toBe(false);
    expect(second.nextCursor).toBeUndefined();
    expect(second.items.map((entry) => entry.userProfileId)).toEqual([
      liveProfileId,
    ]);
  }, 30_000);

  test("listMyOrganizations fails closed on 1000 dangling memberships hiding a later live org, while the page helper reaches it", async () => {
    const ctx = await setupUsers();
    const { userProfileId, liveOrgId } = await ctx.t.run(async (c) => {
      const deletedOrgId = await c.db.insert("organizations", {
        name: "Deleted Dangling Org",
        slug: "deleted-dangling-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      await c.db.delete("organizations", deletedOrgId);
      const userProfileId = await c.db.insert("userProfile", {
        userId: "dangling-my-orgs-profile",
        name: "Dangling Orgs User",
        email: "dangling-orgs@example.test",
        privileges: [],
        accountStatus: "active",
      });
      for (let i = 0; i < 1000; i += 1) {
        await c.db.insert("memberships", {
          organizationId: deletedOrgId,
          userProfileId,
          role: "member",
          status: "active",
        });
      }
      const liveOrgId = await c.db.insert("organizations", {
        name: "Live Later Org",
        slug: "live-later-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      await c.db.insert("memberships", {
        organizationId: liveOrgId,
        userProfileId,
        role: "member",
        status: "active",
      });
      return { userProfileId, liveOrgId };
    });

    await expect(
      ctx.t.run((c) => listMyOrganizations(c, { userProfileId })),
    ).rejects.toThrow(/Too many memberships for this profile/);

    const first = await ctx.t.run((c) =>
      listMyOrganizationsPage(c, { userProfileId }),
    );
    expect(first.items).toEqual([]);
    expect(first.truncated).toBe(true);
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
      const overBudgetOrgId = await c.db.insert("organizations", {
        name: "Staff Budget Org",
        slug: "staff-budget-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      for (let i = 0; i < 600; i += 1) {
        await c.db.insert("memberships", {
          organizationId: overBudgetOrgId,
          userProfileId: ctx.makerId,
          role: "owner",
          status: "active",
        });
      }
      for (let i = 0; i < 401; i += 1) {
        await c.db.insert("memberships", {
          organizationId: overBudgetOrgId,
          userProfileId: ctx.makerId,
          role: "admin",
          status: "active",
        });
      }

      const memberCrowdOrgId = await c.db.insert("organizations", {
        name: "Member Crowd Org",
        slug: "member-crowd-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      for (let i = 0; i < 1001; i += 1) {
        await c.db.insert("memberships", {
          organizationId: memberCrowdOrgId,
          userProfileId: ctx.makerId,
          role: "member",
          status: "active",
        });
      }
      await c.db.insert("memberships", {
        organizationId: memberCrowdOrgId,
        userProfileId: ctx.makerId,
        role: "owner",
        status: "active",
      });
      return { overBudgetOrgId, memberCrowdOrgId };
    });

    await expect(
      ctx.t.run((c) =>
        listAssignableStaff(c, { organizationId: overBudgetOrgId }),
      ),
    ).rejects.toThrow(/Too many staff memberships for this organization/);

    const staff = await ctx.t.run((c) =>
      listAssignableStaff(c, { organizationId: memberCrowdOrgId }),
    );
    expect(staff.map((entry) => entry._id)).toEqual([ctx.makerId]);
  }, 30_000);

  test("listPresence resolves each member's active org presence despite newer expired/cross-org duplicates and excludes offboarded/outsiders", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrgViaMaker(
      ctx,
      "Presence Starvation Org",
    );
    const otherOrgId = await insertOrg(ctx, "Presence Cross Org");
    await addOrgMembership(ctx, organizationId, ctx.harleyId, "member");
    const { ghostProfileId, outsiderMemberId } = await ctx.t.run(async (c) => {
      const ghostProfileId = await c.db.insert("userProfile", {
        userId: "presence-ghost-profile",
        name: "Presence Ghost",
        email: "presence-ghost@example.test",
        privileges: [],
        accountStatus: "active",
      });
      await c.db.insert("memberships", {
        organizationId,
        userProfileId: ghostProfileId,
        role: "member",
        status: "active",
      });
      const outsiderMemberId = await c.db.insert("userProfile", {
        userId: "presence-outsider-member",
        name: "Presence Outsider Member",
        email: "presence-outsider@example.test",
        privileges: [],
        accountStatus: "active",
      });
      await c.db.insert("memberships", {
        organizationId,
        userProfileId: outsiderMemberId,
        role: "member",
        status: "active",
      });
      return { ghostProfileId, outsiderMemberId };
    });

    const conversationId = await createConversation(ctx, organizationId, [
      ctx.harleyId,
      ghostProfileId,
    ]);

    // Ghost is offboarded after being added to the conversation; its injected
    // presence row must never leak into member listings.
    await ctx.t.run(async (c) => {
      const ghostMembership = await c.db
        .query("memberships")
        .withIndex("by_org_user", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("userProfileId", ghostProfileId),
        )
        .first();
      if (!ghostMembership) throw new Error("ghost membership missing");
      await c.db.patch("memberships", ghostMembership._id, {
        status: "suspended",
      });
    });

    const now = Date.now();
    await ctx.t.run(async (c) => {
      // Active valid rows are inserted first; newer expired/cross-org rows
      // would win a naive `order("desc").first()` and hide these members.
      await c.db.insert("commsPresence", {
        organizationId,
        conversationId,
        userProfileId: ctx.harleyId,
        lastSeenAt: now - 5_000,
        expiresAt: now + 60_000,
      });
      for (let i = 0; i < 50; i += 1) {
        await c.db.insert("commsPresence", {
          organizationId,
          conversationId,
          userProfileId: ctx.harleyId,
          lastSeenAt: now - 10_000 + i,
          expiresAt: now - 1_000 + (i % 10),
        });
      }
      await c.db.insert("commsPresence", {
        organizationId: otherOrgId,
        conversationId,
        userProfileId: ctx.harleyId,
        lastSeenAt: now + 10,
        expiresAt: now + 120_000,
      });

      await c.db.insert("commsPresence", {
        organizationId,
        conversationId,
        userProfileId: ctx.makerId,
        lastSeenAt: now - 2_500,
        expiresAt: now + 60_000,
      });
      for (let i = 0; i < 20; i += 1) {
        await c.db.insert("commsPresence", {
          organizationId,
          conversationId,
          userProfileId: ctx.makerId,
          lastSeenAt: now - 9_000 + i,
          expiresAt: now - 500,
        });
      }

      // Offboarded member and org member outside the private conversation.
      await c.db.insert("commsPresence", {
        organizationId,
        conversationId,
        userProfileId: ghostProfileId,
        lastSeenAt: now,
        expiresAt: now + 60_000,
      });
      await c.db.insert("commsPresence", {
        organizationId,
        conversationId,
        userProfileId: outsiderMemberId,
        lastSeenAt: now,
        expiresAt: now + 60_000,
      });
    });

    const listed = await ctx.tMaker.query(api.comms.presence.listPresence, {
      organizationId,
      conversationId,
    });
    const expectedIds = [ctx.harleyId, ctx.makerId].sort();
    expect(listed.map((entry) => entry.userProfileId)).toEqual(expectedIds);
    const harleyPresence = listed.find(
      (entry) => entry.userProfileId === ctx.harleyId,
    );
    expect(harleyPresence).toMatchObject({
      name: "Harley",
      lastSeenAt: now - 5_000,
      expiresAt: now + 60_000,
    });
    const makerPresence = listed.find(
      (entry) => entry.userProfileId === ctx.makerId,
    );
    expect(makerPresence).toMatchObject({
      name: "Maker",
      lastSeenAt: now - 2_500,
      expiresAt: now + 60_000,
    });
    expect(listed.some((entry) => entry.userProfileId === ghostProfileId)).toBe(
      false,
    );
    expect(
      listed.some((entry) => entry.userProfileId === outsiderMemberId),
    ).toBe(false);

    // Org member outside a private conversation cannot read or write presence.
    const tOutsiderMember = ctx.t.withIdentity({
      subject: "presence-outsider-member",
      name: "Presence Outsider Member",
    });
    await expect(
      tOutsiderMember.query(api.comms.presence.listPresence, {
        organizationId,
        conversationId,
      }),
    ).rejects.toThrow(/not-a-room-member/);
    await expect(
      tOutsiderMember.mutation(api.comms.presence.heartbeat, {
        organizationId,
        conversationId,
      }),
    ).rejects.toThrow(/not-a-room-member/);

    // Non-member of the organization is rejected before presence access.
    await expect(
      ctx.tAera.query(api.comms.presence.listPresence, {
        organizationId,
        conversationId,
      }),
    ).rejects.toThrow(/Not a member of this organization/);
  });

  test("listPresence resolves via O(online) fast path without scanning offline members", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrgViaMaker(
      ctx,
      "Presence Fast Path Org",
    );
    await addOrgMembership(ctx, organizationId, ctx.harleyId, "member");
    const conversationId = await createConversation(ctx, organizationId, [
      ctx.harleyId,
    ]);
    const now = Date.now();
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 60; i += 1) {
        const offlineProfileId = await c.db.insert("userProfile", {
          userId: `presence-offline-${i}`,
          name: `Offline ${i}`,
          email: `presence-offline-${i}@example.test`,
          privileges: [],
          accountStatus: "active",
        });
        await c.db.insert("commsMembers", {
          organizationId,
          conversationId,
          userProfileId: offlineProfileId,
        });
      }
      await c.db.insert("commsPresence", {
        organizationId,
        conversationId,
        userProfileId: ctx.harleyId,
        lastSeenAt: now - 2_000,
        expiresAt: now + 60_000,
      });
      await c.db.insert("commsPresence", {
        organizationId,
        conversationId,
        userProfileId: ctx.makerId,
        lastSeenAt: now - 1_000,
        expiresAt: now + 61_000,
      });
    });

    const { result, calls } = await ctx.tMaker.run(async (c) => {
      const actor = await loadActor(c, organizationId);
      const spy = createQuerySpyDb(c.db);
      const result = await listPresenceForConversation(
        { db: spy.db, storage: c.storage, actor },
        { conversationId },
      );
      return { result, calls: spy.calls };
    });

    expect(result.map((entry) => entry.userProfileId)).toEqual(
      [ctx.harleyId, ctx.makerId].sort(),
    );
    const presenceCalls = calls.filter(
      (call) => call.table === "commsPresence",
    );
    expect(presenceCalls).toHaveLength(1);
    expect(presenceCalls[0]?.terminals).toEqual([{ method: "take", arg: 501 }]);
    const memberCalls = calls.filter((call) => call.table === "commsMembers");
    expect(memberCalls.length).toBeLessThanOrEqual(3);
    for (const call of memberCalls) {
      const methods = call.terminals.map((terminal) => terminal.method);
      expect(methods).toContain("first");
      expect(methods).not.toContain("take");
    }
  });

  test("listPresence falls back to bounded member scan when outsiders flood the active window", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrgViaMaker(ctx, "Presence Flood Org");
    const otherOrgId = await insertOrg(ctx, "Presence Flood Other Org");
    await addOrgMembership(ctx, organizationId, ctx.harleyId, "member");
    const conversationId = await createConversation(ctx, organizationId, [
      ctx.harleyId,
    ]);
    const now = Date.now();
    await ctx.t.run(async (c) => {
      const outsiderProfileId = await c.db.insert("userProfile", {
        userId: "presence-flood-outsider",
        name: "Flood Outsider",
        email: "presence-flood-outsider@example.test",
        privileges: [],
        accountStatus: "active",
      });
      // 501 earlier-expiring cross-org/same-org-outsider rows fill the active
      // window ahead of the two real members' rows.
      for (let i = 0; i < 501; i += 1) {
        await c.db.insert("commsPresence", {
          organizationId: i % 2 === 0 ? otherOrgId : organizationId,
          conversationId,
          userProfileId: i % 2 === 0 ? ctx.makerId : outsiderProfileId,
          lastSeenAt: now - 5_000 + i,
          expiresAt: now + 1_000 + i,
        });
      }
      await c.db.insert("commsPresence", {
        organizationId,
        conversationId,
        userProfileId: ctx.harleyId,
        lastSeenAt: now - 2_000,
        expiresAt: now + 60_000,
      });
      await c.db.insert("commsPresence", {
        organizationId,
        conversationId,
        userProfileId: ctx.makerId,
        lastSeenAt: now - 1_000,
        expiresAt: now + 61_000,
      });
    });

    const listed = await ctx.tMaker.query(api.comms.presence.listPresence, {
      organizationId,
      conversationId,
    });
    expect(listed.map((entry) => entry.userProfileId)).toEqual(
      [ctx.harleyId, ctx.makerId].sort(),
    );
    expect(
      listed.find((entry) => entry.userProfileId === ctx.harleyId),
    ).toMatchObject({
      lastSeenAt: now - 2_000,
      expiresAt: now + 60_000,
    });
    expect(
      listed.find((entry) => entry.userProfileId === ctx.makerId),
    ).toMatchObject({
      lastSeenAt: now - 1_000,
      expiresAt: now + 61_000,
    });
  }, 30_000);

  test("heartbeat schedules expected-expiry deletion and expirePresence protects newer heartbeats", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrgViaMaker(ctx, "Presence TTL Org");
    await addOrgMembership(ctx, organizationId, ctx.harleyId, "member");
    const conversationId = await createConversation(ctx, organizationId, [
      ctx.harleyId,
    ]);

    await ctx.tHarley.mutation(api.comms.presence.heartbeat, {
      organizationId,
      conversationId,
      ttlSeconds: 60,
    });
    const row = await ctx.t.run((c) =>
      c.db
        .query("commsPresence")
        .withIndex("by_conversation_user", (q) =>
          q
            .eq("conversationId", conversationId)
            .eq("userProfileId", ctx.harleyId),
        )
        .first(),
    );
    if (!row) throw new Error("expected presence row");
    expect(Number.isSafeInteger(row.expiresAt)).toBe(true);

    const jobs = await scheduledJobs(ctx);
    const expireJob = jobs.find((job) => job.name.includes("expirePresence"));
    expect(expireJob).toBeDefined();
    if (!expireJob) throw new Error("missing expire job");
    expect(firstJobArg(expireJob)).toMatchObject({
      presenceId: row._id,
      expectedExpiresAt: row.expiresAt,
    });
    expect(expireJob.scheduledTime).toBe(row.expiresAt);

    const spy = makeSchedulerSpy();
    // Early fire reschedules for the stored expiry.
    await withFakeClock(row.expiresAt - 10_000, async () => {
      const early = await ctx.t.run((c) =>
        expirePresence(
          { db: c.db, scheduler: spy.scheduler },
          { presenceId: row._id, expectedExpiresAt: row.expiresAt },
        ),
      );
      expect(early.removed).toBe(false);
    });
    expect(spy.runAt).toHaveLength(1);
    expect(spy.runAt[0]?.ts).toBe(row.expiresAt);
    expect(spy.runAt[0]?.args).toMatchObject({
      presenceId: row._id,
      expectedExpiresAt: row.expiresAt,
    });
    expect(spy.runAfter).toHaveLength(0);

    // Newer heartbeat extends the expiry; the stale expiry job must not delete
    // or overwrite the extended row.
    const newExpiresAt = row.expiresAt + 60_000;
    await ctx.t.run((c) =>
      c.db.patch("commsPresence", row._id, { expiresAt: newExpiresAt }),
    );
    await withFakeClock(row.expiresAt + 1_000, async () => {
      const stale = await ctx.t.run((c) =>
        expirePresence(
          { db: c.db, scheduler: spy.scheduler },
          { presenceId: row._id, expectedExpiresAt: row.expiresAt },
        ),
      );
      expect(stale.removed).toBe(false);
    });
    expect(spy.runAt).toHaveLength(1);
    expect(spy.runAfter).toHaveLength(0);
    const extended = await ctx.t.run((c) => c.db.get("commsPresence", row._id));
    expect(extended?.expiresAt).toBe(newExpiresAt);

    // Matching expected expiry after the deadline deletes the row.
    await withFakeClock(newExpiresAt + 1_000, async () => {
      const removed = await ctx.t.run((c) =>
        expirePresence(
          { db: c.db, scheduler: spy.scheduler },
          { presenceId: row._id, expectedExpiresAt: newExpiresAt },
        ),
      );
      expect(removed.removed).toBe(true);
    });
    expect(
      await ctx.t.run((c) => c.db.get("commsPresence", row._id)),
    ).toBeNull();

    await expect(
      ctx.t.run((c) =>
        expirePresence(
          { db: c.db, scheduler: spy.scheduler },
          { presenceId: row._id, expectedExpiresAt: 1.5 },
        ),
      ),
    ).rejects.toThrow(/expectedExpiresAt/);
  });

  test("purgeExpiredPresence schedules bounded continuation chunks only while expired rows remain", async () => {
    const ctx = await setupUsers();
    const { now, futureId } = await ctx.t.run(async (c) => {
      const organizationId = await c.db.insert("organizations", {
        name: "Presence Purge Org",
        slug: "presence-purge-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      const conversationId = await c.db.insert("commsConversations", {
        organizationId,
        title: "Presence Purge Conversation",
        kind: "channel",
        visibility: "private",
        createdBy: ctx.makerId,
        archived: false,
      });
      const now = Date.now();
      for (let i = 0; i < 5; i += 1) {
        await c.db.insert("commsPresence", {
          organizationId,
          conversationId,
          userProfileId: ctx.makerId,
          lastSeenAt: now - 10_000 + i,
          expiresAt: now - 1_000 + i,
        });
      }
      const futureId = await c.db.insert("commsPresence", {
        organizationId,
        conversationId,
        userProfileId: ctx.makerId,
        lastSeenAt: now,
        expiresAt: now + 60_000,
      });
      return { now, futureId };
    });

    const spy = makeSchedulerSpy();
    const first = await ctx.t.run((c) =>
      purgeExpiredPresence(
        { db: c.db, scheduler: spy.scheduler },
        { limit: 2, now },
      ),
    );
    expect(first.removed).toBe(2);
    expect(spy.runAfter).toHaveLength(1);
    expect(spy.runAfter[0]?.delay).toBe(0);
    expect(spy.runAfter[0]?.args).toMatchObject({ limit: 2, now });

    const second = await ctx.t.run((c) =>
      purgeExpiredPresence(
        { db: c.db, scheduler: spy.scheduler },
        { limit: 2, now },
      ),
    );
    expect(second.removed).toBe(2);
    expect(spy.runAfter).toHaveLength(2);

    const third = await ctx.t.run((c) =>
      purgeExpiredPresence(
        { db: c.db, scheduler: spy.scheduler },
        { limit: 2, now },
      ),
    );
    expect(third.removed).toBe(1);
    expect(spy.runAfter).toHaveLength(2);

    // Exact full chunk with no remaining backlog does not schedule an idle run.
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 2; i += 1) {
        await c.db.insert("commsPresence", {
          organizationId: (await c.db.get("commsPresence", futureId))
            ?.organizationId as Id<"organizations">,
          conversationId: (await c.db.get("commsPresence", futureId))
            ?.conversationId as Id<"commsConversations">,
          userProfileId: ctx.makerId,
          lastSeenAt: now - 5_000,
          expiresAt: now - 500 + i,
        });
      }
    });
    const exact = await ctx.t.run((c) =>
      purgeExpiredPresence(
        { db: c.db, scheduler: spy.scheduler },
        { limit: 2, now },
      ),
    );
    expect(exact.removed).toBe(2);
    expect(spy.runAfter).toHaveLength(2);
    expect(
      await ctx.t.run((c) => c.db.get("commsPresence", futureId)),
    ).not.toBeNull();
  });

  test("scheduled purge drains a multi-chunk backlog to caught up", async () => {
    const ctx = await setupUsers();
    const { now, futureId } = await ctx.t.run(async (c) => {
      const organizationId = await c.db.insert("organizations", {
        name: "Presence Drain Org",
        slug: "presence-drain-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      const conversationId = await c.db.insert("commsConversations", {
        organizationId,
        title: "Presence Drain Conversation",
        kind: "channel",
        visibility: "private",
        createdBy: ctx.makerId,
        archived: false,
      });
      const now = Date.now();
      for (let i = 0; i < 5; i += 1) {
        await c.db.insert("commsPresence", {
          organizationId,
          conversationId,
          userProfileId: ctx.makerId,
          lastSeenAt: now - 20_000 + i,
          expiresAt: now - 2_000 + i,
        });
      }
      const futureId = await c.db.insert("commsPresence", {
        organizationId,
        conversationId,
        userProfileId: ctx.makerId,
        lastSeenAt: now,
        expiresAt: now + 60_000,
      });
      return { now, futureId };
    });

    const first = await ctx.t.mutation(
      internal.comms.presence.purgeExpiredPresence,
      { limit: 2, now },
    );
    expect(first.removed).toBe(2);
    await flushScheduledFunctions(ctx.t);
    const expiredRemaining = await ctx.t.run((c) =>
      c.db
        .query("commsPresence")
        .withIndex("by_expiresAt", (q) => q.lte("expiresAt", now))
        .collect(),
    );
    expect(expiredRemaining).toEqual([]);
    expect(
      await ctx.t.run((c) => c.db.get("commsPresence", futureId)),
    ).not.toBeNull();
  });

  test("every timed-ban writer schedules a lift for the exact stored expiry and only timed bans schedule", async () => {
    const ctx = await setupUsers();
    const liftJobs = async () =>
      (await scheduledJobs(ctx)).filter((job) =>
        job.name.includes("liftExpiredBanInternal"),
      );
    const resetMaker = async () => {
      await ctx.t.run((c) =>
        c.db.patch("userProfile", ctx.makerId, {
          accountStatus: "active",
          banReason: undefined,
          banExpiresAt: undefined,
        }),
      );
    };

    // 1. requestBanUser
    await ctx.tAera.mutation(api.identity.profiles.requestBanUser, {
      profileId: ctx.makerId,
      reason: "writer one",
      expiresInSeconds: 3600,
    });
    let profile = await ctx.t.run((c) => c.db.get("userProfile", ctx.makerId));
    const expiresOne = profile?.banExpiresAt;
    expect(typeof expiresOne).toBe("number");
    if (expiresOne === undefined) throw new Error("missing first expiry");
    let jobs = await liftJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.scheduledTime).toBe(expiresOne);
    expect(firstJobArg(jobs[0] as ScheduledJobView)).toMatchObject({
      profileId: ctx.makerId,
      expectedBanExpiresAt: expiresOne,
    });
    await resetMaker();

    // 2. applyProfileBanState
    const expiresTwo = Date.now() + 2 * HOUR_MS;
    await ctx.t.mutation(internal.identity.profiles.applyProfileBanState, {
      profileId: ctx.makerId,
      suspended: true,
      reason: "writer two",
      expiresAt: expiresTwo,
    });
    profile = await ctx.t.run((c) => c.db.get("userProfile", ctx.makerId));
    expect(profile?.banExpiresAt).toBe(expiresTwo);
    jobs = await liftJobs();
    expect(jobs).toHaveLength(2);
    expect(jobs[1]?.scheduledTime).toBe(expiresTwo);
    expect(firstJobArg(jobs[1] as ScheduledJobView)).toMatchObject({
      profileId: ctx.makerId,
      expectedBanExpiresAt: expiresTwo,
    });
    await resetMaker();

    // 3. setProfileBanState alias shares the same writer/scheduler helper.
    const expiresThree = Date.now() + 3 * HOUR_MS;
    await ctx.t.mutation(internal.identity.profiles.setProfileBanState, {
      profileId: ctx.makerId,
      suspended: true,
      reason: "writer three",
      expiresAt: expiresThree,
    });
    profile = await ctx.t.run((c) => c.db.get("userProfile", ctx.makerId));
    expect(profile?.banExpiresAt).toBe(expiresThree);
    jobs = await liftJobs();
    expect(jobs).toHaveLength(3);
    expect(jobs[2]?.scheduledTime).toBe(expiresThree);
    expect(firstJobArg(jobs[2] as ScheduledJobView)).toMatchObject({
      profileId: ctx.makerId,
      expectedBanExpiresAt: expiresThree,
    });
    await resetMaker();

    // 4. syncProfileFromAuthUpdate
    const expiresFour = Date.now() + 4 * HOUR_MS;
    await ctx.t.mutation(internal.identity.profiles.syncProfileFromAuthUpdate, {
      authUserId: ctx.makerAuthId,
      name: "Maker",
      email: "delivered+maker@resend.dev",
      banned: true,
      banReason: "writer four",
      banExpiresAt: expiresFour,
    });
    profile = await ctx.t.run((c) => c.db.get("userProfile", ctx.makerId));
    expect(profile?.banExpiresAt).toBe(expiresFour);
    jobs = await liftJobs();
    expect(jobs).toHaveLength(4);
    expect(jobs[3]?.scheduledTime).toBe(expiresFour);
    expect(firstJobArg(jobs[3] as ScheduledJobView)).toMatchObject({
      profileId: ctx.makerId,
      expectedBanExpiresAt: expiresFour,
    });
    await resetMaker();

    // Permanent bans clear expiry and schedule no lift job.
    const jobsBeforePermanent = (await liftJobs()).length;
    await ctx.tAera.mutation(api.identity.profiles.requestBanUser, {
      profileId: ctx.makerId,
      reason: "permanent writer",
    });
    profile = await ctx.t.run((c) => c.db.get("userProfile", ctx.makerId));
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

    const earlySpy = makeSchedulerSpy();
    await withFakeClock(base, async () => {
      const result = await ctx.t.run((c) =>
        liftExpiredBan(
          { ...c, scheduler: earlySpy.scheduler },
          { profileId: ctx.makerId, expectedBanExpiresAt: earlyExpiry },
        ),
      );
      expect(result.lifted).toBe(false);
    });
    expect(earlySpy.runAt).toHaveLength(1);
    expect(earlySpy.runAt[0]?.ts).toBe(earlyExpiry);
    expect(earlySpy.runAt[0]?.args).toMatchObject({
      profileId: ctx.makerId,
      expectedBanExpiresAt: earlyExpiry,
    });
    expect(earlySpy.runAfter).toHaveLength(0);

    const mismatchSpy = makeSchedulerSpy();
    const mismatched = await ctx.t.run((c) =>
      liftExpiredBan(
        { ...c, scheduler: mismatchSpy.scheduler },
        { profileId: ctx.makerId, expectedBanExpiresAt: earlyExpiry - 1 },
      ),
    );
    expect(mismatched.lifted).toBe(false);
    expect(mismatchSpy.runAt).toHaveLength(0);
    expect(mismatchSpy.runAfter).toHaveLength(0);

    // Mirror failure schedules a durable retry without rolling it back.
    const expiredAt = base - 1_000;
    await ctx.t.run((c) =>
      c.db.patch("userProfile", ctx.makerId, { banExpiresAt: expiredAt }),
    );
    const retrySpy = makeSchedulerSpy();
    await withFakeClock(base, async () => {
      const result = await ctx.t.run((c) =>
        liftExpiredBan(
          {
            ...c,
            scheduler: retrySpy.scheduler,
            runMutation: async () => {
              throw new Error("mirror unavailable");
            },
          },
          { profileId: ctx.makerId, expectedBanExpiresAt: expiredAt },
        ),
      );
      expect(result.lifted).toBe(false);
    });
    expect(retrySpy.runAfter).toHaveLength(1);
    expect(retrySpy.runAfter[0]?.delay).toBe(60_000);
    expect(retrySpy.runAfter[0]?.args).toMatchObject({
      profileId: ctx.makerId,
      expectedBanExpiresAt: expiredAt,
    });
    expect(retrySpy.runAt).toHaveLength(0);
    let profile = await ctx.t.run((c) => c.db.get("userProfile", ctx.makerId));
    expect(profile).toMatchObject({
      accountStatus: "suspended",
      banReason: "early",
      banExpiresAt: expiredAt,
    });

    // Tombstoned accounts are terminal: lift is a no-op, and a later auth
    // update cannot rewrite tombstone ban fields or schedule a lift.
    const tombstoneAt = base + 123;
    await ctx.t.run((c) =>
      c.db.patch("userProfile", ctx.makerId, {
        accountDeletedAt: tombstoneAt,
      }),
    );
    const tombSpy = makeSchedulerSpy();
    await withFakeClock(base + 10_000, async () => {
      const result = await ctx.t.run((c) =>
        liftExpiredBan(
          { ...c, scheduler: tombSpy.scheduler },
          { profileId: ctx.makerId, expectedBanExpiresAt: expiredAt },
        ),
      );
      expect(result.lifted).toBe(false);
    });
    expect(tombSpy.runAt).toHaveLength(0);
    expect(tombSpy.runAfter).toHaveLength(0);
    profile = await ctx.t.run((c) => c.db.get("userProfile", ctx.makerId));
    expect(profile?.accountDeletedAt).toBe(tombstoneAt);
    expect(profile?.accountStatus).toBe("suspended");
    expect(profile?.banReason).toBe("early");
    expect(profile?.banExpiresAt).toBe(expiredAt);

    const jobsBeforeSync = await scheduledJobs(ctx);
    await ctx.t.mutation(internal.identity.profiles.syncProfileFromAuthUpdate, {
      authUserId: ctx.makerAuthId,
      name: "Maker",
      email: "delivered+maker@resend.dev",
      banned: true,
      banReason: "late tombstone rewrite",
      banExpiresAt: base + 999_999,
    });
    profile = await ctx.t.run((c) => c.db.get("userProfile", ctx.makerId));
    expect(profile?.accountDeletedAt).toBe(tombstoneAt);
    expect(profile?.accountStatus).toBe("suspended");
    expect(profile?.banReason).toBe("early");
    expect(profile?.banExpiresAt).toBe(expiredAt);
    expect(await scheduledJobs(ctx)).toHaveLength(jobsBeforeSync.length);
  });

  test("normalizeEmail rejects every C0/C1 control character", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrgViaMaker(
      ctx,
      "Control Char Email Org",
    );
    const controlCodes: number[] = [];
    for (let code = 0x00; code <= 0x1f; code += 1) controlCodes.push(code);
    for (let code = 0x7f; code <= 0x9f; code += 1) controlCodes.push(code);

    await ctx.t.run(async (c) => {
      for (const code of controlCodes) {
        const email = `user${String.fromCharCode(code)}@example.test`;
        await expect(
          inviteMember(c, {
            organizationId,
            actorProfileId: ctx.makerId,
            email,
            role: "member",
          }),
        ).rejects.toThrow(/email must not contain control characters/);
      }
      await expect(
        inviteMember(c, {
          organizationId,
          actorProfileId: ctx.makerId,
          email: "\tuser@example.test",
          role: "member",
        }),
      ).rejects.toThrow(/control characters/);
    });

    const invitations = await ctx.t.run((c) =>
      c.db.query("invitations").collect(),
    );
    expect(invitations).toEqual([]);
  });

  test("requestBanUser rejects unsafe or excessive expiresInSeconds and stores only safe bound expiry", async () => {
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
      for (const expiresInSeconds of badValues) {
        await expect(
          requestBanUserService(c, {
            actorProfileId: ctx.aeraId,
            profileId: ctx.makerId,
            reason: "bad expiry",
            expiresInSeconds,
          }),
        ).rejects.toThrow(/expiresInSeconds must be a positive integer/);
      }
    });
    const untouched = await ctx.t.run((c) =>
      c.db.get("userProfile", ctx.makerId),
    );
    expect(untouched?.accountStatus).toBe("active");
    expect(untouched?.banExpiresAt).toBeUndefined();

    const spy = makeSchedulerSpy();
    await ctx.t.run((c) =>
      requestBanUserService(
        {
          ...c,
          scheduler: spy.scheduler,
          runMutation: async () => ({
            isDone: true,
            continueCursor: "",
          }),
        },
        {
          actorProfileId: ctx.aeraId,
          profileId: ctx.makerId,
          reason: "max bound",
          expiresInSeconds: MAX_BAN_EXPIRES_IN_SECONDS,
        },
      ),
    );
    const bounded = await ctx.t.run((c) =>
      c.db.get("userProfile", ctx.makerId),
    );
    expect(bounded?.accountStatus).toBe("suspended");
    expect(typeof bounded?.banExpiresAt).toBe("number");
    expect(Number.isSafeInteger(bounded?.banExpiresAt)).toBe(true);
    expect(bounded?.banExpiresAt ?? 0).toBeGreaterThan(Date.now());
    expect(spy.runAt).toHaveLength(1);
    expect(spy.runAt[0]?.ts).toBe(bounded?.banExpiresAt);
  });

  test("decodeTimeIdCursor and identity page cursors reject malformed/fractional creation times", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrgViaMaker(ctx, "Cursor Time Org");
    const membership = await ctx.t.run((c) =>
      c.db
        .query("memberships")
        .withIndex("by_org_user", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("userProfileId", ctx.makerId),
        )
        .first(),
    );
    if (!membership) throw new Error("expected membership");
    const membershipId = membership._id;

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
    for (const badTime of badTimes) {
      const raw = JSON.stringify({ creationTime: badTime, id: membershipId });
      expect(() => decodeTimeIdCursor(raw)).toThrow(/Invalid cursor/);
    }
    expect(() =>
      decodeTimeIdCursor(
        JSON.stringify({ creationTime: 1, id: membershipId, extra: true }),
      ),
    ).toThrow(/Invalid cursor/);
    expect(() =>
      decodeTimeIdCursor(
        JSON.stringify({
          creationTime: 1,
          creationTimeFraction: 0,
          id: membershipId,
        }),
      ),
    ).toThrow(/Invalid cursor/);
    expect(() =>
      decodeTimeIdCursor(
        JSON.stringify({
          creationTime: 1,
          creationTimeFraction: 1,
          id: membershipId,
        }),
      ),
    ).toThrow(/Invalid cursor/);
    expect(() =>
      decodeTimeIdCursor(
        JSON.stringify({
          creationTime: 1,
          creationTimeFraction: "0.5",
          id: membershipId,
        }),
      ),
    ).toThrow(/Invalid cursor/);
    expect(() =>
      decodeTimeIdCursor(
        JSON.stringify({
          scope: "wrong",
          creationTime: 1,
          id: membershipId,
        }),
        { scope: "myOrganizations" },
      ),
    ).toThrow(/Invalid cursor/);

    expect(
      decodeTimeIdCursor(JSON.stringify({ creationTime: 100, id: "abc" })),
    ).toEqual({ creationTime: 100, id: "abc" });

    // Float64 `_creationTime` fractions round-trip without putting a
    // non-integer in the cursor's required safe-integer `creationTime` field.
    const encoded = encodeTimeIdCursor(
      { _creationTime: 1234.5, _id: membershipId },
      "myOrganizations",
    );
    const encodedObj = JSON.parse(encoded) as Record<string, unknown>;
    expect(encodedObj.creationTime).toBe(1234);
    expect(Number.isSafeInteger(encodedObj.creationTime)).toBe(true);
    expect(decodeTimeIdCursor(encoded, { scope: "myOrganizations" })).toEqual({
      creationTime: 1234.5,
      id: membershipId,
    });

    const badOrgMembershipCursors = badTimes.map((creationTime) =>
      JSON.stringify({
        userProfileId: ctx.makerId,
        creationTime,
        id: membershipId,
      }),
    );
    const badProfileIdCursors = badTimes.map((creationTime) =>
      JSON.stringify({
        userProfileId: ctx.makerId,
        creationTime,
        id: membershipId,
        lastEmittedProfileId: null,
      }),
    );
    const badMyOrgCursors = badTimes.map((creationTime) =>
      JSON.stringify({
        scope: "myOrganizations",
        creationTime,
        id: membershipId,
      }),
    );
    for (const cursor of badOrgMembershipCursors) {
      await expect(
        ctx.t.run((c) => listOrgMembershipsPage(c, { organizationId, cursor })),
      ).rejects.toThrow(/Invalid organization membership page cursor/);
    }
    for (const cursor of badProfileIdCursors) {
      await expect(
        ctx.t.run((c) =>
          listOrgMemberProfileIdsPage(c, { organizationId, cursor }),
        ),
      ).rejects.toThrow(/Invalid organization member profile ids cursor/);
    }
    for (const cursor of badMyOrgCursors) {
      await expect(
        ctx.t.run((c) =>
          listMyOrganizationsPage(c, {
            userProfileId: ctx.makerId,
            cursor,
          }),
        ),
      ).rejects.toThrow(/Invalid my-organizations page cursor/);
    }
  });
});
