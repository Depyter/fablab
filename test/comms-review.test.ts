import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id, TableNames } from "../convex/_generated/dataModel";
import { idempotencyKey, retryBackoffSeconds } from "../shared/notifications";
import {
  addMember,
  auditActions,
  createExtraUser,
  createOrg,
  insertBooking,
  insertCleanFile,
  insertNotification,
  profileIdBySubject,
} from "./fixtures";
import { flushScheduledFunctions, setupUsers, type TestSetup } from "./helper";
import { withEnv, withUnmoderatedText } from "./testEnv";

type MutCtx = Parameters<Parameters<TestSetup["t"]["run"]>[0]>[0];
type OrgId = Id<"organizations">;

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

async function setupChat(ctx: TestSetup, orgName: string, title = "Chat") {
  const org = await createOrg(ctx, orgName);
  const harleyId = await profileIdBySubject(ctx.t, "1");
  await addMember(ctx, org, harleyId);
  const { conversationId: conv } = await ctx.tMaker.mutation(
    api.comms.chat.createConversation,
    { organizationId: org, title, memberProfileIds: [harleyId] },
  );
  const { threadId: th } = await ctx.tMaker.mutation(
    api.comms.chat.createThread,
    { organizationId: org, conversationId: conv, title: "General" },
  );
  return { org, harleyId, conv, th };
}

const mkNotif = (
  ctx: TestSetup,
  org: OrgId,
  recipientProfileId: Id<"userProfile">,
  opts: Partial<Parameters<typeof insertNotification>[1]> = {},
) =>
  insertNotification(ctx, {
    organizationId: org,
    recipientProfileId,
    payload: JSON.stringify({
      bookingTitle: "Review",
      participantName: "Harley",
      totalCents: 100,
      kind: "event",
    }),
    ...opts,
  });

const mkRem = (
  ctx: TestSetup,
  org: OrgId,
  recipientProfileId: Id<"userProfile">,
  referenceTime: number,
  fireAt: number,
  extra: {
    aggregateType?: string;
    aggregateId?: string;
    context?: string;
    nextAttemptAt?: number;
  } = {},
) =>
  ctx.t.run((c) =>
    c.db.insert("reminders", {
      organizationId: org,
      recipientProfileId,
      aggregateType: extra.aggregateType ?? "review",
      aggregateId: extra.aggregateId ?? "aggregate",
      reminderKey: "booking.upcoming",
      referenceTime,
      offsetMinutesBefore: 60,
      fireAt,
      channel: "email",
      status: "scheduled",
      idempotencyKey: `review-rem-${Math.random()}`,
      context:
        extra.context ??
        JSON.stringify({
          bookingTitle: "Review",
          participantName: "Harley",
          startsAt: new Date(referenceTime).toISOString(),
        }),
      attempts: 0,
      ...(extra.nextAttemptAt !== undefined
        ? { nextAttemptAt: extra.nextAttemptAt }
        : {}),
    }),
  );

const mkHook = async (
  ctx: TestSetup,
  org: OrgId,
  url: string,
  secret: string,
) =>
  (
    await ctx.tMaker.mutation(api.webhooks.endpoints.createWebhookEndpoint, {
      organizationId: org,
      url,
      events: ["*"],
      secret,
    })
  ).endpointId;

const mkDelivery = (
  c: MutCtx,
  org: OrgId,
  endpointId: Id<"webhookEndpoints">,
  eventId: string,
  extra: Partial<Omit<Doc<"webhookDeliveries">, "_id" | "_creationTime">> = {},
) =>
  c.db.insert("webhookDeliveries", {
    organizationId: org,
    endpointId,
    eventId,
    eventType: "booking.created",
    payload: "{}",
    status: "pending",
    attempts: 0,
    nextAttemptAt: Date.now(),
    ...extra,
  });

const dispatchHooks = (ctx: TestSetup, limit: number, now: number) =>
  ctx.t.action(internal.webhooks.delivery.dispatchDueWebhookDeliveries, {
    limit,
    now,
  });

const claimHooks = (ctx: TestSetup, limit: number, now: number) =>
  ctx.t.mutation(internal.webhooks.delivery.claimDueWebhookDeliveries, {
    limit,
    now,
  });

async function withMockFetch<T>(mock: typeof fetch, fn: () => Promise<T>) {
  const original = globalThis.fetch;
  globalThis.fetch = mock;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

describe("comms-review shared notifications kernel", () => {
  test("idempotencyKey separates delimiter/empty/emoji/splits exhaustively", () => {
    const tokens = [
      "",
      "a",
      "b",
      "\u001f",
      "😀",
      "\u001fa",
      "a\u001f",
      "\ud83d",
      "\ude00",
    ];
    const seen = new Map<string, string[]>();
    const lists: string[][] = [[]];
    for (const t1 of tokens) {
      lists.push([t1]);
      for (const t2 of tokens) {
        lists.push([t1, t2]);
        for (const t3 of tokens) lists.push([t1, t2, t3]);
      }
    }
    for (const parts of lists) {
      const key = idempotencyKey(parts);
      expect(key).toMatch(/^[0-9a-f]{32}$/);
      const prior = seen.get(key);
      if (prior) expect(prior).toEqual(parts);
      else seen.set(key, parts);
    }
    expect(idempotencyKey(["a\u001fb"])).not.toBe(
      idempotencyKey(["a\u001f", "b"]),
    );
    expect(idempotencyKey(["", ""])).not.toBe(idempotencyKey(["\u001f"]));
    expect(idempotencyKey(["a", ""])).not.toBe(idempotencyKey(["a"]));
    expect(idempotencyKey(["😀"])).not.toBe(
      idempotencyKey(["\ud83d", "\ude00"]),
    );
  });

  test("retry backoff validates inputs", () => {
    expect(retryBackoffSeconds(0)).toBe(30);
    expect(retryBackoffSeconds(2, { baseSeconds: 10, maxSeconds: 25 })).toBe(
      25,
    );
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        retryBackoffSeconds(0, { baseSeconds: bad, maxSeconds: 30 }),
      ).toThrow(/baseSeconds/);
      expect(() =>
        retryBackoffSeconds(0, { baseSeconds: 10, maxSeconds: bad }),
      ).toThrow(/maxSeconds/);
    }
  });
});

describe("comms-review chat moderation fail-closed", () => {
  test("bypass on inserts clean visible without provider; bypass off + no key fails hidden; undefined hidden", async () => {
    const ctx = await setupUsers();
    const { org, conv, th } = await setupChat(
      ctx,
      "Review Moderation Lab",
      "Mod",
    );
    const list = () =>
      ctx.tMaker.query(api.comms.chat.listMessages, {
        organizationId: org,
        threadId: th,
      });
    const getMsg = (id: Id<"commsMessages">) =>
      getDoc(ctx, "commsMessages", id);
    const send = (
      content: string,
      attachmentFileIds?: Array<Id<"fileRecords">>,
    ) =>
      ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId: org,
        conversationId: conv,
        threadId: th,
        content,
        ...(attachmentFileIds ? { attachmentFileIds } : {}),
      });

    await withUnmoderatedText(async () => {
      const { messageId: id } = await send("bypass hello");
      expect((await getMsg(id))?.moderationStatus).toBe("clean");
      expect((await list()).find((m) => m._id === id)).toMatchObject({
        content: "bypass hello",
        moderationStatus: "clean",
      });
    });

    const { fileId } = await insertCleanFile(ctx, ctx.makerId, "hello.png", {
      organizationId: org,
    });
    await withEnv(
      { ALLOW_UNMODERATED_TEXT: undefined, OPENAI_API_KEY: undefined },
      async () => {
        const { messageId: id } = await send("no key secret", [fileId]);
        expect((await getMsg(id))?.moderationStatus).toBe("failed");
        expect((await list()).find((m) => m._id === id)).toMatchObject({
          content: "",
          moderationStatus: "failed",
          files: [],
          fileUrl: null,
        });
      },
    );

    const legacyId = await ctx.t.run((c) =>
      c.db.insert("commsMessages", {
        organizationId: org,
        conversationId: conv,
        threadId: th,
        senderKind: "system",
        content: "legacy hidden",
        createdAt: Date.now(),
      }),
    );
    expect((await list()).find((m) => m._id === legacyId)).toMatchObject({
      content: "",
      moderationStatus: null,
    });
    await flushScheduledFunctions(ctx.t);
  });

  test("provider clean/flagged applies; errors/empty/short results retry then fail closed", async () => {
    const ctx = await setupUsers();
    const { org, conv, th } = await setupChat(
      ctx,
      "Review Moderation Provider Lab",
      "Mod2",
    );
    const list = () =>
      ctx.tMaker.query(api.comms.chat.listMessages, {
        organizationId: org,
        threadId: th,
      });
    const getMsg = (id: Id<"commsMessages">) =>
      getDoc(ctx, "commsMessages", id);
    const send = (content: string) =>
      ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId: org,
        conversationId: conv,
        threadId: th,
        content,
      });

    let responseKind: "clean" | "flagged" | "empty" | "malformed" = "clean";
    let fetchCalls = 0;
    await withEnv(
      { ALLOW_UNMODERATED_TEXT: undefined, OPENAI_API_KEY: "review-test-key" },
      () =>
        withMockFetch(
          (async () => {
            fetchCalls++;
            const results =
              responseKind === "clean"
                ? [{ flagged: false, categories: { violence: false } }]
                : responseKind === "flagged"
                  ? [{ flagged: true, categories: { violence: true } }]
                  : responseKind === "empty"
                    ? []
                    : [{ flagged: "yes" }];
            return {
              ok: true,
              status: 200,
              json: async () => ({ results }),
            } as Response;
          }) as typeof fetch,
          async () => {
            const { messageId: cleanId } = await send("clean message");
            expect((await getMsg(cleanId))?.moderationStatus).toBe("pending");
            expect((await list()).find((m) => m._id === cleanId)).toMatchObject(
              {
                content: "",
                moderationStatus: "pending",
              },
            );

            await flushScheduledFunctions(ctx.t);
            expect(fetchCalls).toBe(1);
            expect((await getMsg(cleanId))?.moderationStatus).toBe("clean");
            expect((await list()).find((m) => m._id === cleanId)).toMatchObject(
              {
                content: "clean message",
              },
            );

            responseKind = "flagged";
            const { messageId: flagId } = await send("flag me");
            await flushScheduledFunctions(ctx.t);
            const flaggedRow = await getMsg(flagId);
            expect(flaggedRow?.moderationStatus).toBe("flagged");
            expect(flaggedRow?.moderationCategory).toBeTruthy();

            for (const kind of ["empty", "malformed"] as const) {
              responseKind = kind;
              const { messageId: badId } = await send(`bad ${kind}`);
              const findTask = async () => {
                const task = await ctx.t.run((c) =>
                  c.db
                    .query("moderationTasks")
                    .withIndex("by_target_status", (q) =>
                      q.eq("targetType", "commsMessage").eq("targetId", badId),
                    )
                    .first(),
                );
                if (!task) throw new Error("missing chat moderation task");
                return task;
              };
              const proc = (taskId: Id<"moderationTasks">) =>
                ctx.t.action(
                  internal.content.moderationQueue.processModerationTask,
                  { taskId },
                );
              await proc((await findTask())._id);
              expect((await getMsg(badId))?.moderationStatus).toBe("pending");
              for (const expected of ["pending", "failed"] as const) {
                const task = await findTask();
                await patchDoc(ctx, "moderationTasks", task._id, {
                  nextAttemptAt: 0,
                });
                await proc(task._id);
                expect((await getMsg(badId))?.moderationStatus).toBe(expected);
              }
            }
          },
        ),
    );
    await flushScheduledFunctions(ctx.t);
  });

  test("T05-02 regression: non-staff viewers do not see another user's moderationStatus", async () => {
    const ctx = await setupUsers();
    const { org, conv, th } = await setupChat(
      ctx,
      "Review DTO Privacy Lab",
      "Privacy",
    );
    const rows = await ctx.t.run(async (c) => ({
      pending: await c.db.insert("commsMessages", {
        organizationId: org,
        conversationId: conv,
        threadId: th,
        senderKind: "user",
        senderProfileId: ctx.makerId,
        content: "pending from maker",
        moderationStatus: "pending",
        createdAt: Date.now(),
      }),
      flagged: await c.db.insert("commsMessages", {
        organizationId: org,
        conversationId: conv,
        threadId: th,
        senderKind: "user",
        senderProfileId: ctx.makerId,
        content: "flagged from maker",
        moderationStatus: "flagged",
        createdAt: Date.now() + 1,
      }),
      ownPending: await c.db.insert("commsMessages", {
        organizationId: org,
        conversationId: conv,
        threadId: th,
        senderKind: "user",
        senderProfileId: ctx.harleyId,
        content: "pending from harley",
        moderationStatus: "pending",
        createdAt: Date.now() + 2,
      }),
    }));

    const harleyList = await ctx.tHarley.query(api.comms.chat.listMessages, {
      organizationId: org,
      threadId: th,
    });
    const harleyPending = harleyList.find((m) => m._id === rows.pending);
    const harleyFlagged = harleyList.find((m) => m._id === rows.flagged);
    const harleyOwn = harleyList.find((m) => m._id === rows.ownPending);
    expect(harleyPending).toMatchObject({
      content: "",
      moderationStatus: null,
    });
    expect(harleyFlagged).toMatchObject({
      content: "",
      moderationStatus: null,
    });
    expect(harleyOwn).toMatchObject({
      content: "",
      moderationStatus: "pending",
    });

    const staffList = await ctx.tMaker.query(api.comms.chat.listMessages, {
      organizationId: org,
      threadId: th,
    });
    expect(staffList.find((m) => m._id === rows.pending)).toMatchObject({
      content: "",
      moderationStatus: "pending",
    });
    expect(staffList.find((m) => m._id === rows.flagged)).toMatchObject({
      content: "",
      moderationStatus: "flagged",
    });
  });
});

describe("comms-review conversation lifecycle", () => {
  test("archived metadata mutations reject; last member removal rejects; traces drain past old caps", async () => {
    const ctx = await setupUsers();
    const { org, harleyId, conv, th } = await setupChat(
      ctx,
      "Review Comms Lifecycle Lab",
      "Lifecycle",
    );
    const dana = await createExtraUser(
      ctx,
      "review-dana",
      "Dana Review",
      "dana-review@example.test",
    );
    await addMember(ctx, org, dana.id);

    await patchDoc(ctx, "commsConversations", conv, { archived: true });
    for (const p of [
      ctx.tMaker.mutation(api.comms.chat.updateConversationTitle, {
        organizationId: org,
        conversationId: conv,
        title: "Nope",
      }),
      ctx.tMaker.mutation(api.comms.chat.addConversationMember, {
        organizationId: org,
        conversationId: conv,
        userProfileId: dana.id,
      }),
      ctx.tMaker.mutation(api.comms.chat.removeConversationMember, {
        organizationId: org,
        conversationId: conv,
        userProfileId: harleyId,
      }),
    ]) {
      await throws(p, /archived/);
    }

    const { conversationId: soloId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      { organizationId: org, title: "Solo" },
    );
    await throws(
      ctx.tMaker.mutation(api.comms.chat.removeConversationMember, {
        organizationId: org,
        conversationId: soloId,
        userProfileId: ctx.makerId,
      }),
      /last member/,
    );

    await patchDoc(ctx, "commsConversations", conv, { archived: false });

    const now = Date.now();
    await ctx.tHarley.mutation(api.comms.presence.heartbeat, {
      organizationId: org,
      conversationId: conv,
    });
    const extraThreadIds = await ctx.t.run(async (c) => {
      for (let i = 0; i < 12; i++) {
        await c.db.insert("commsReads", {
          organizationId: org,
          threadId: th,
          userProfileId: harleyId,
          lastReadMessageCount: i,
          lastReadAt: now,
        });
      }
      const ids: Array<Id<"commsThreads">> = [];
      for (let i = 0; i < 501; i++) {
        const id = await c.db.insert("commsThreads", {
          organizationId: org,
          conversationId: conv,
          title: `T${i}`,
          archived: false,
          messageCount: 0,
        });
        ids.push(id);
        if (i === 500) {
          await c.db.insert("commsReads", {
            organizationId: org,
            threadId: id,
            userProfileId: harleyId,
            lastReadMessageCount: 1,
            lastReadAt: now,
          });
        }
      }
      return ids;
    });
    await ctx.tMaker.mutation(api.comms.chat.removeConversationMember, {
      organizationId: org,
      conversationId: conv,
      userProfileId: harleyId,
    });
    const presenceAfter = await ctx.tMaker.query(
      api.comms.presence.listPresence,
      { organizationId: org, conversationId: conv },
    );
    expect(presenceAfter).toEqual([]);
    const remainingReads = await ctx.t.run(
      async (c) =>
        (
          await c.db
            .query("commsReads")
            .withIndex("by_thread_user", (q) =>
              q
                .eq("threadId", extraThreadIds[500] as Id<"commsThreads">)
                .eq("userProfileId", harleyId),
            )
            .collect()
        ).length,
    );
    expect(remainingReads).toBe(0);
  });
});

describe("comms-review chat pagination bounds", () => {
  test("getMessagesPaginated rejects invalid numItems and clamps maximum read limits", async () => {
    const ctx = await setupUsers();
    const { org, conv, th } = await setupChat(
      ctx,
      "Review Pagination Lab",
      "Paging",
    );
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 3; i++) {
        await c.db.insert("commsMessages", {
          organizationId: org,
          conversationId: conv,
          threadId: th,
          senderKind: "user",
          senderProfileId: ctx.makerId,
          content: `m${i}`,
          moderationStatus: "clean",
          createdAt: Date.now() + i,
        });
      }
    });
    const paginate = (opts: {
      numItems: number;
      cursor: string | null;
      maximumRowsRead?: number;
      maximumBytesRead?: number;
    }) =>
      ctx.tMaker.query(api.comms.chat.getMessagesPaginated, {
        organizationId: org,
        conversationId: conv,
        threadId: th,
        paginationOpts: opts,
      });

    for (const bad of [0, 101, 1_000_000_000, -1, 1.5]) {
      await throws(paginate({ numItems: bad, cursor: null }), /numItems/);
    }
    for (const key of ["maximumRowsRead", "maximumBytesRead"] as const) {
      for (const bad of [0, -5, 1.5]) {
        await throws(
          paginate({ numItems: 2, cursor: null, [key]: bad }),
          new RegExp(key),
        );
      }
    }
    const clamped = await paginate({
      numItems: 2,
      cursor: null,
      maximumRowsRead: 1_000_000_000,
      maximumBytesRead: 1_000_000_000,
    });
    expect(clamped.page).toHaveLength(2);
    expect(clamped.page.map((m) => m.content)).toEqual(["m2", "m1"]);
  });
});

describe("comms-review presence sessions and disconnect", () => {
  test("multi-session presence stays online until last tab disconnects and bounds intervalMs", async () => {
    const ctx = await setupUsers();
    const { org, harleyId, conv } = await setupChat(
      ctx,
      "Review Presence Lab",
      "Presence",
    );

    const listPresence = () =>
      ctx.tMaker.query(api.comms.presence.listPresence, {
        organizationId: org,
        conversationId: conv,
      });

    const tabA = await ctx.tHarley.mutation(api.comms.presence.heartbeat, {
      organizationId: org,
      conversationId: conv,
      sessionId: "tab-a",
      intervalMs: 10_000,
    });
    const tabB = await ctx.tHarley.mutation(api.comms.presence.heartbeat, {
      organizationId: org,
      conversationId: conv,
      sessionId: "tab-b",
      intervalMs: 10_000,
    });
    expect((await listPresence()).map((r) => r.userProfileId)).toEqual([
      harleyId,
    ]);

    await ctx.tHarley.mutation(api.comms.presence.disconnect, {
      sessionToken: tabA.sessionToken,
    });
    expect((await listPresence()).map((r) => r.userProfileId)).toEqual([
      harleyId,
    ]);

    await ctx.tHarley.mutation(api.comms.presence.disconnect, {
      sessionToken: tabB.sessionToken,
    });
    expect(await listPresence()).toEqual([]);

    for (const badInterval of [0, 4_999, 120_001, 10_000.5]) {
      await throws(
        ctx.tHarley.mutation(api.comms.presence.heartbeat, {
          organizationId: org,
          conversationId: conv,
          intervalMs: badInterval,
        }),
        /intervalMs/,
      );
    }
  });

  test("default sessionId is namespaced per room so one user can heartbeat two conversations", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Presence Namespace Rooms Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await addMember(ctx, org, harleyId);
    const { conversationId: convA } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      {
        organizationId: org,
        title: "Presence Room A",
        memberProfileIds: [harleyId],
      },
    );
    const { conversationId: convB } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      {
        organizationId: org,
        title: "Presence Room B",
        memberProfileIds: [harleyId],
      },
    );

    const beatA = await ctx.tHarley.mutation(api.comms.presence.heartbeat, {
      organizationId: org,
      conversationId: convA,
    });
    const beatB = await ctx.tHarley.mutation(api.comms.presence.heartbeat, {
      organizationId: org,
      conversationId: convB,
    });
    expect(beatA.sessionToken).not.toBe(beatB.sessionToken);

    for (const conversationId of [convA, convB]) {
      const listed = await ctx.tMaker.query(api.comms.presence.listPresence, {
        organizationId: org,
        conversationId,
      });
      expect(listed.map((entry) => entry.userProfileId)).toEqual([harleyId]);
    }
  });

  test("identical client sessionIds across orgs and users do not collide", async () => {
    const ctx = await setupUsers();
    const orgA = await createOrg(ctx, "Presence Namespace Org A");
    const orgB = await createOrg(ctx, "Presence Namespace Org B", ctx.tAera);
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await addMember(ctx, orgA, harleyId);
    const { conversationId: convA } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      {
        organizationId: orgA,
        title: "Presence Cross-Org A",
        memberProfileIds: [harleyId],
      },
    );
    const { conversationId: convB } = await ctx.tAera.mutation(
      api.comms.chat.createConversation,
      {
        organizationId: orgB,
        title: "Presence Cross-Org B",
        memberProfileIds: [ctx.aeraId],
      },
    );

    const beatA = await ctx.tHarley.mutation(api.comms.presence.heartbeat, {
      organizationId: orgA,
      conversationId: convA,
      sessionId: "shared-tab",
    });
    const beatB = await ctx.tAera.mutation(api.comms.presence.heartbeat, {
      organizationId: orgB,
      conversationId: convB,
      sessionId: "shared-tab",
    });
    expect(beatA.sessionToken).not.toBe(beatB.sessionToken);

    const listedA = await ctx.tMaker.query(api.comms.presence.listPresence, {
      organizationId: orgA,
      conversationId: convA,
    });
    expect(listedA.map((entry) => entry.userProfileId)).toEqual([harleyId]);
    const listedB = await ctx.tAera.query(api.comms.presence.listPresence, {
      organizationId: orgB,
      conversationId: convB,
    });
    expect(listedB.map((entry) => entry.userProfileId)).toEqual([ctx.aeraId]);
  });

  test("disconnect shares the heartbeat rate-limit bucket", async () => {
    const ctx = await setupUsers();
    let allowed = 0;
    let limited = 0;
    for (let i = 0; i < 25; i += 1) {
      try {
        await ctx.tHarley.mutation(api.comms.presence.disconnect, {
          sessionToken: "unknown-session-token",
        });
        allowed += 1;
      } catch (error) {
        limited += 1;
        expect(String(error)).toMatch(/RateLimited|rate|limit/i);
      }
    }
    expect(allowed).toBeGreaterThan(0);
    expect(limited).toBeGreaterThan(0);
  });
});

describe("comms-review webhook delivery/lifecycle/clock", () => {
  test("endpoint update deletes pending/failed deliveries, preserves terminal, audits sanitized summary", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Review Webhook Update Lab");
    const epId = await mkHook(
      ctx,
      org,
      "https://example.org/old?token=supersecret",
      "update-secret-0123456789abcdefghijkl",
    );
    const now = Date.now();
    const rows = await ctx.t.run(async (c) => ({
      pending: await mkDelivery(c, org, epId, "e-p", {
        status: "pending",
        nextAttemptAt: now,
      }),
      failed: await mkDelivery(c, org, epId, "e-f", {
        status: "failed",
        attempts: 1,
        nextAttemptAt: now + 1000,
      }),
      delivered: await mkDelivery(c, org, epId, "e-d", {
        status: "delivered",
        attempts: 1,
        nextAttemptAt: now,
      }),
    }));
    await ctx.tMaker.mutation(api.webhooks.endpoints.updateWebhookEndpoint, {
      organizationId: org,
      endpointId: epId,
      url: "https://example.org/new?token=othersecret",
      description: "updated",
      active: false,
      events: ["booking.created"],
    });
    expect(await getDoc(ctx, "webhookDeliveries", rows.pending)).toBeNull();
    expect(await getDoc(ctx, "webhookDeliveries", rows.failed)).toBeNull();
    expect(
      await getDoc(ctx, "webhookDeliveries", rows.delivered),
    ).not.toBeNull();

    const audits = await auditActions(ctx, org);
    const updated = audits.find((a) => a.action === "webhookEndpoint.updated");
    for (const part of [
      "url=https://example.org/new",
      "events=booking.created",
      "active=false",
      "cancelledDeliveries=2",
    ]) {
      expect(updated?.details).toContain(part);
    }
    expect(updated?.details).not.toContain("token=");
    expect(updated?.details).not.toContain("othersecret");

    let fetchCalls = 0;
    await withMockFetch(
      (async () => {
        fetchCalls++;
        return { ok: true, status: 200 } as Response;
      }) as typeof fetch,
      async () => {
        expect(await dispatchHooks(ctx, 10, now + 5000)).toMatchObject({
          processed: 0,
          delivered: 0,
          failed: 0,
          deadLettered: 0,
        });
        expect(fetchCalls).toBe(0);
      },
    );
    expect(
      audits.filter((a) => a.action === "webhookDelivery.deadLettered"),
    ).toEqual([]);
  });

  test("URL change mid-batch cancels remaining delivery without old/new fetch; inactive claim cancels row", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Review Webhook Race Lab");
    const epId = await mkHook(
      ctx,
      org,
      "https://example.org/old-hook",
      "race-secret-0123456789abcdefghijklm",
    );
    const now = Date.now();
    const delivs = await ctx.t.run(async (c) => ({
      a: await mkDelivery(c, org, epId, "race-a", { nextAttemptAt: now }),
      b: await mkDelivery(c, org, epId, "race-b", { nextAttemptAt: now }),
    }));
    const calledUrls: string[] = [];
    const result = await withMockFetch(
      (async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        calledUrls.push(url);
        if (calledUrls.length === 1) {
          await patchDoc(ctx, "webhookEndpoints", epId, {
            url: "https://example.org/new-hook",
          });
        }
        return { ok: true, status: 200 } as Response;
      }) as typeof fetch,
      () => dispatchHooks(ctx, 10, now),
    );
    expect(result).toMatchObject({ processed: 2, delivered: 1, failed: 0 });
    expect(calledUrls).toEqual(["https://example.org/old-hook"]);
    expect((await getDoc(ctx, "webhookDeliveries", delivs.a))?.status).toBe(
      "delivered",
    );
    expect(await getDoc(ctx, "webhookDeliveries", delivs.b)).toBeNull();
    expect(
      (await auditActions(ctx, org)).some(
        (a) => a.action === "webhookDelivery.cancelled",
      ),
    ).toBe(true);

    const inactiveId = await ctx.t.run((c) =>
      mkDelivery(c, org, epId, "inactive-row", { nextAttemptAt: now }),
    );
    await patchDoc(ctx, "webhookEndpoints", epId, { active: false });
    let inactiveFetches = 0;
    await withMockFetch(
      (async () => {
        inactiveFetches++;
        return { ok: true, status: 200 } as Response;
      }) as typeof fetch,
      async () => {
        const claim = await claimHooks(ctx, 10, now);
        expect(claim.deliveries.some((d) => d._id === inactiveId)).toBe(false);
        expect(claim.cancelled).toBeGreaterThanOrEqual(1);
        expect(await getDoc(ctx, "webhookDeliveries", inactiveId)).toBeNull();
        expect((await dispatchHooks(ctx, 10, now)).processed).toBe(0);
        expect(inactiveFetches).toBe(0);
      },
    );
  });

  test("fresh clock per delivery: slow fetch advances past old 90s lease; late signature/backoff fresh; lease covers batch", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Review Webhook Clock Lab");
    const epId = await mkHook(
      ctx,
      org,
      "https://example.org/clock-hook",
      "clock-secret-0123456789abcdefghijkl",
    );
    const base = Date.now() + 1_000_000;
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 2; i++) {
        await mkDelivery(c, org, epId, `clock-${i}`, { nextAttemptAt: base });
      }
    });
    const originalNow = Date.now;
    let clock = base;
    Date.now = () => clock;
    const seenHeaders: string[] = [];
    let call = 0;
    try {
      const result = await withMockFetch(
        (async (_input: RequestInfo | URL, init?: RequestInit) => {
          call++;
          const headers = (init?.headers ?? {}) as Record<string, string>;
          seenHeaders.push(headers["x-fablab-signature"] as string);
          if (call === 1) {
            clock += 100_000;
            return { ok: false, status: 500 } as Response;
          }
          return { ok: true, status: 200 } as Response;
        }) as typeof fetch,
        () => dispatchHooks(ctx, 2, base),
      );
      expect(result).toMatchObject({
        processed: 2,
        delivered: 1,
        failed: 1,
        deadLettered: 0,
      });
    } finally {
      Date.now = originalNow;
    }
    expect(seenHeaders).toHaveLength(2);
    expect(seenHeaders[0]).toContain(`t=${Math.floor(base / 1000)},`);
    expect(seenHeaders[1]).toContain(
      `t=${Math.floor((base + 100_000) / 1000)},`,
    );
    const rows = await ctx.t.run((c) =>
      c.db
        .query("webhookDeliveries")
        .withIndex("by_org", (q) => q.eq("organizationId", org))
        .collect(),
    );
    expect(rows.find((r) => r.eventId === "clock-0")).toMatchObject({
      status: "failed",
      attempts: 1,
      nextAttemptAt: base + 100_000 + 30_000,
    });
    expect(rows.find((r) => r.eventId === "clock-1")?.status).toBe("delivered");

    await ctx.t.run((c) =>
      mkDelivery(c, org, epId, "lease-check", { nextAttemptAt: base }),
    );
    const claimed = await claimHooks(ctx, 50, base);
    expect(claimed.deliveries).toHaveLength(1);
    const lease = claimed.deliveries[0]?.leaseUntil ?? 0;
    expect(lease).toBeGreaterThan(base + 90_000);
    expect(lease).toBeGreaterThanOrEqual(base + 50 * 10_000);
  });
});

describe("comms-review notifications/reminders/webhooks suppression and drain", () => {
  test("archived org cancels pending notification/reminder/webhook with audit and no sends", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Review Archived Org Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await addMember(ctx, org, harleyId);
    const epId = await mkHook(
      ctx,
      org,
      "https://example.org/archived-hook",
      "archived-secret-0123456789abcdefghij",
    );
    const now = Date.now() + 5000;
    const notifId = await mkNotif(ctx, org, harleyId, {
      aggregateType: "review",
      aggregateId: "archived-notif",
      fireAt: now,
      nextAttemptAt: now,
    });
    const remId = await mkRem(ctx, org, harleyId, now + 3_600_000, now, {
      aggregateId: "archived-rem",
      nextAttemptAt: now,
    });
    const delivId = await ctx.t.run((c) =>
      mkDelivery(c, org, epId, "archived-evt", { nextAttemptAt: now }),
    );
    await patchDoc(ctx, "organizations", org, { status: "archived" });
    let fetchCalls = 0;
    await withMockFetch(
      (async () => {
        fetchCalls++;
        return { ok: true, status: 200 } as Response;
      }) as typeof fetch,
      async () => {
        expect(
          await ctx.t.mutation(internal.notify.queue.deliverDueNotifications, {
            now,
          }),
        ).toMatchObject({ sent: 0, cancelled: 1 });
        expect(
          await ctx.t.mutation(internal.notify.reminders.dispatchDueReminders, {
            now,
          }),
        ).toMatchObject({
          dispatched: 0,
          notificationsCreated: 0,
          cancelled: 1,
        });
        expect(await dispatchHooks(ctx, 10, now)).toMatchObject({
          processed: 0,
          delivered: 0,
          failed: 0,
          deadLettered: 0,
        });
        expect(fetchCalls).toBe(0);
      },
    );
    expect(await getDoc(ctx, "notifications", notifId)).toMatchObject({
      status: "cancelled",
      lastError: "Organization archived",
    });
    expect(await getDoc(ctx, "reminders", remId)).toMatchObject({
      status: "cancelled",
      lastError: "Organization archived",
    });
    expect(await getDoc(ctx, "webhookDeliveries", delivId)).toBeNull();
    const audits = await auditActions(ctx, org);
    expect(
      audits.some((a) => a.action === "notification.cancelledOrganization"),
    ).toBe(true);
    expect(
      audits.some(
        (a) =>
          a.action === "reminder.cancelled" &&
          a.details === "Organization archived",
      ),
    ).toBe(true);
    expect(audits.some((a) => a.action === "webhookDelivery.cancelled")).toBe(
      true,
    );
  });

  test("reminder revalidation: terminal booking, reference mismatch, failure backoff, injected clock", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Review Reminder Revalidate Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await addMember(ctx, org, harleyId);
    const now = Date.now() + 10_000_000;
    const ref = now + 3_600_000;
    const dispatch = (ts: number) =>
      ctx.t.mutation(internal.notify.reminders.dispatchDueReminders, {
        now: ts,
      });
    const getRem = (id: Id<"reminders">) => getDoc(ctx, "reminders", id);

    const cancelledB = await insertBooking(ctx, {
      organizationId: org,
      participantProfileId: harleyId,
      status: "cancelled",
    });
    const cancelledRem = await mkRem(ctx, org, harleyId, ref, now, {
      aggregateType: "booking",
      aggregateId: cancelledB,
      nextAttemptAt: now,
    });
    expect(await dispatch(now)).toMatchObject({ dispatched: 0, cancelled: 1 });
    expect(await getRem(cancelledRem)).toMatchObject({
      status: "cancelled",
      lastError: "Booking is cancelled",
    });

    const pendingB = await insertBooking(ctx, {
      organizationId: org,
      participantProfileId: harleyId,
      status: "pending",
    });
    await ctx.t.run((c) =>
      c.db.insert("bookingLines", {
        organizationId: org,
        bookingId: pendingB,
        itemId: "ticket",
        description: "line",
        startsAt: ref + 2 * 3_600_000,
        endsAt: ref + 3 * 3_600_000,
        quantity: 1,
        setupFeeCents: 0,
        timeCostCents: 0,
        materialCostCents: 0,
        lineTotalCents: 0,
        rateCents: 0,
        unitName: "hour",
        durationMinutes: 60,
      }),
    );
    const mismatchRem = await mkRem(ctx, org, harleyId, ref, now, {
      aggregateType: "booking",
      aggregateId: pendingB,
      nextAttemptAt: now,
    });
    expect(await dispatch(now)).toMatchObject({ dispatched: 0, cancelled: 1 });
    expect((await getRem(mismatchRem))?.lastError).toMatch(/reference time/);

    const poison = await mkRem(ctx, org, harleyId, ref, now, {
      aggregateId: "poison",
      nextAttemptAt: now,
      context: "not-json",
    });
    expect(await dispatch(now)).toMatchObject({ dispatched: 0, failed: 1 });
    expect(await getRem(poison)).toMatchObject({
      status: "scheduled",
      attempts: 1,
      nextAttemptAt: now + 30_000,
    });
    expect(await dispatch(now + 29_999)).toMatchObject({
      failed: 0,
      dispatched: 0,
    });
    expect(await dispatch(now + 30_000)).toMatchObject({ failed: 1 });
    expect(await getRem(poison)).toMatchObject({
      attempts: 2,
      nextAttemptAt: now + 90_000,
    });

    const valid = await mkRem(ctx, org, harleyId, ref, now, {
      aggregateId: "valid",
      nextAttemptAt: now,
    });
    const dispatchAt = now + 5000;
    expect(await dispatch(dispatchAt)).toMatchObject({
      dispatched: 1,
      notificationsCreated: 1,
    });
    expect((await getRem(valid))?.status).toBe("dispatched");
    const created = await ctx.t.run(async (c) =>
      (
        await c.db
          .query("notifications")
          .withIndex("by_org_recipient", (q) =>
            q.eq("organizationId", org).eq("recipientProfileId", harleyId),
          )
          .collect()
      ).find((n) => n.templateKey === "reminder.upcoming"),
    );
    expect(created).toMatchObject({
      status: "pending",
      fireAt: dispatchAt,
      nextAttemptAt: dispatchAt,
    });

    const legacy = await mkRem(ctx, org, harleyId, ref, dispatchAt, {
      aggregateId: "legacy",
    });
    expect(await dispatch(dispatchAt)).toMatchObject({ dispatched: 1 });
    expect((await getRem(legacy))?.status).toBe("dispatched");
    await flushScheduledFunctions(ctx.t);
  });

  test("aggregate cancellation drains >500 pending notifications/reminders", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Review Drain Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await addMember(ctx, org, harleyId);
    const bId = await insertBooking(ctx, {
      organizationId: org,
      participantProfileId: harleyId,
      status: "cancelled",
      title: "Drain booking",
    });
    const now = Date.now() + 1000;
    const future = now + 3_600_000;
    const count = 505;
    await ctx.t.run(async (c) => {
      for (let i = 0; i < count; i++) {
        await c.db.insert("reminders", {
          organizationId: org,
          recipientProfileId: harleyId,
          aggregateType: "booking",
          aggregateId: bId,
          reminderKey: "booking.upcoming",
          referenceTime: future,
          offsetMinutesBefore: 60,
          fireAt: future - 3_600_000,
          channel: "email",
          status: "scheduled",
          idempotencyKey: `drain-rem-${i}`,
          context: "{}",
          attempts: 0,
        });
        await c.db.insert("notifications", {
          organizationId: org,
          recipientProfileId: harleyId,
          channel: "email",
          templateKey: "booking.created",
          eventType: "booking.created",
          aggregateType: "booking",
          aggregateId: bId,
          subject: `s-${i}`,
          body: "Body",
          payload: "{}",
          status: "pending",
          idempotencyKey: `drain-notif-${i}`,
          fireAt: future,
          nextAttemptAt: future,
          attempts: 0,
        });
      }
      await c.db.insert("domainEvents", {
        organizationId: org,
        aggregateType: "booking",
        aggregateId: bId,
        eventType: "booking.cancelled",
        payload: JSON.stringify({ bookingId: bId }),
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
      });
    });
    expect(
      await ctx.t.action(internal.bookings.outbox.processDomainEvents, { now }),
    ).toMatchObject({ processed: 1, failed: 0 });
    const after = await ctx.t.run(async (c) => ({
      reminders: await c.db
        .query("reminders")
        .withIndex("by_aggregate", (q) =>
          q
            .eq("organizationId", org)
            .eq("aggregateType", "booking")
            .eq("aggregateId", bId),
        )
        .collect(),
      notifications: await c.db
        .query("notifications")
        .withIndex("by_org_aggregate", (q) =>
          q
            .eq("organizationId", org)
            .eq("aggregateType", "booking")
            .eq("aggregateId", bId),
        )
        .collect(),
    }));
    expect(after.reminders.every((r) => r.status === "cancelled")).toBe(true);
    expect(
      after.reminders.filter((r) => r.status === "cancelled"),
    ).toHaveLength(count);
    const statusChanged = after.notifications.filter(
      (n) => n.templateKey === "booking.cancelled",
    );
    expect(statusChanged).toHaveLength(1);
    expect(statusChanged[0]?.status).toBe("pending");
    const cancelledNotifs = after.notifications.filter(
      (n) => n.status === "cancelled",
    );
    expect(cancelledNotifs).toHaveLength(count);
    expect(
      cancelledNotifs.every((n) => n.lastError === "Aggregate cancelled"),
    ).toBe(true);
    await flushScheduledFunctions(ctx.t);
  });
});

describe("comms-review email event status rank", () => {
  test("sent < delivery_delayed < delivered < complained < bounced/failed", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Review Email Rank Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const notificationId = await mkNotif(ctx, org, harleyId, {
      status: "sent",
    });
    const providerMessageId = "re_rank_review";
    const deliveryId = await ctx.t.run((c) =>
      c.db.insert("notificationDeliveries", {
        organizationId: org,
        notificationId,
        attempt: 1,
        provider: "resend",
        status: "sent",
        providerMessageId,
      }),
    );
    const makeEvent = (type: string) => ({
      type,
      created_at: "2026-12-21T00:00:00.000Z",
      data: {
        created_at: "2026-12-21T00:00:00.000Z",
        email_id: "re_provider_email",
        from: "Iskolab <notifications@fablab.harleyvan.com>",
        to: "delivered+harley@resend.dev",
        subject: "Test",
        ...(type === "email.bounced"
          ? {
              bounce: {
                type: "permanent",
                message: "Mailbox does not exist",
                subType: "no_detail",
              },
            }
          : {}),
      },
    });
    for (const [type, updated, providerStatus] of [
      ["email.sent", 1, "sent"],
      ["email.delivery_delayed", 1, "delivery_delayed"],
      ["email.delivered", 1, "delivered"],
      ["email.delivery_delayed", 0, "delivery_delayed"],
      ["email.complained", 1, "complained"],
      ["email.bounced", 1, "bounced"],
    ] as const) {
      expect(
        await ctx.t.mutation(internal.notify.emailEvents.handleEmailEvent, {
          id: providerMessageId as never,
          event: makeEvent(type) as never,
        }),
      ).toEqual({ updated, providerStatus });
    }
    expect(
      (await getDoc(ctx, "notificationDeliveries", deliveryId))?.providerStatus,
    ).toBe("bounced");
  });
});
