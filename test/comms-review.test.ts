import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  applyQuietHours,
  idempotencyKey,
  retryBackoffSeconds,
} from "../shared/notifications";
import {
  flushScheduledFunctions,
  resolveTestSubject,
  setupUsers,
} from "./helper";
import { withEnv } from "./testEnv";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function profileIdBySubject(
  t: Ctx["t"],
  subject: string,
): Promise<Id<"userProfile">> {
  const id = await t.run(async (c) => {
    const profile = await c.db
      .query("userProfile")
      .withIndex("by_userId", (q) =>
        q.eq("userId", resolveTestSubject(t, subject)),
      )
      .first();
    return profile?._id;
  });
  if (!id) throw new Error(`profile missing: ${subject}`);
  return id;
}

async function createOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function ensureMembership(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
  role: "owner" | "admin" | "staff" | "member" = "member",
): Promise<void> {
  await ctx.t.run(async (c) => {
    const existing = await c.db
      .query("memberships")
      .withIndex("by_org_user", (q) =>
        q
          .eq("organizationId", organizationId)
          .eq("userProfileId", userProfileId),
      )
      .first();
    if (!existing) {
      await c.db.insert("memberships", {
        organizationId,
        userProfileId,
        role,
        status: "active",
      });
    }
  });
}

async function createActor(
  ctx: Ctx,
  userId: string,
  name: string,
  email: string,
) {
  const id = await ctx.t.run((c) =>
    c.db.insert("userProfile", {
      userId,
      name,
      email,
      privileges: [],
      accountStatus: "active",
    }),
  );
  return { id, t: ctx.t.withIdentity({ subject: userId, name }) };
}

async function insertCleanFile(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  uploaderId: Id<"userProfile">,
): Promise<Id<"fileRecords">> {
  return ctx.t.run(async (c) => {
    const storageId = await c.storage.store(
      new Blob(["hello"], { type: "image/png" }),
    );
    return c.db.insert("fileRecords", {
      organizationId,
      storageId,
      originalName: "hello.png",
      mimeType: "image/png",
      status: "pending",
      moderationStatus: "clean",
      uploadedBy: uploaderId,
    });
  });
}

async function insertBooking(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    participantProfileId: Id<"userProfile">;
    status:
      | "pending"
      | "approved"
      | "rejected"
      | "completed"
      | "cancelled"
      | "paid"
      | "claimed";
    title?: string;
  },
): Promise<Id<"bookings">> {
  return ctx.t.run((c) =>
    c.db.insert("bookings", {
      organizationId: args.organizationId,
      kind: "service_job",
      participantProfileId: args.participantProfileId,
      title: args.title ?? "Review booking",
      description: "",
      notes: "",
      status: args.status,
      totalCents: 1000,
      totalPaidCents: 0,
      stockAllocated: false,
      // Outbox booking-derived effects gate on a resolved clean verdict;
      // these benign fixtures model already-moderated bookings.
      moderationStatus: "clean",
      createdAt: Date.now(),
    }),
  );
}

async function insertReminder(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    recipientProfileId: Id<"userProfile">;
    aggregateType?: string;
    aggregateId?: string;
    referenceTime: number;
    fireAt: number;
    context?: string;
    status?: "scheduled" | "cancelled" | "failed" | "dispatched";
    nextAttemptAt?: number;
    idempotencyKey?: string;
  },
): Promise<Id<"reminders">> {
  return ctx.t.run((c) =>
    c.db.insert("reminders", {
      organizationId: args.organizationId,
      recipientProfileId: args.recipientProfileId,
      aggregateType: args.aggregateType ?? "review",
      aggregateId: args.aggregateId ?? "aggregate",
      reminderKey: "booking.upcoming",
      referenceTime: args.referenceTime,
      offsetMinutesBefore: 60,
      fireAt: args.fireAt,
      channel: "email",
      status: args.status ?? "scheduled",
      idempotencyKey: args.idempotencyKey ?? `review-rem-${Math.random()}`,
      context:
        args.context ??
        JSON.stringify({
          bookingTitle: "Review",
          participantName: "Harley",
          startsAt: new Date(args.referenceTime).toISOString(),
        }),
      attempts: 0,
      ...(args.nextAttemptAt !== undefined
        ? { nextAttemptAt: args.nextAttemptAt }
        : {}),
    }),
  );
}

async function insertNotification(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    recipientProfileId: Id<"userProfile">;
    aggregateType?: string;
    aggregateId?: string;
    templateKey?: string;
    eventType?: string;
    status?: "pending" | "sent" | "deadLetter" | "cancelled";
    fireAt?: number;
    nextAttemptAt?: number;
    idempotencyKey?: string;
    subject?: string;
    body?: string;
    payload?: string;
  },
): Promise<Id<"notifications">> {
  const fireAt = args.fireAt ?? Date.now();
  return ctx.t.run((c) =>
    c.db.insert("notifications", {
      organizationId: args.organizationId,
      recipientProfileId: args.recipientProfileId,
      channel: "email",
      templateKey: args.templateKey ?? "booking.created",
      eventType: args.eventType ?? "booking.created",
      ...(args.aggregateType !== undefined
        ? { aggregateType: args.aggregateType }
        : {}),
      ...(args.aggregateId !== undefined
        ? { aggregateId: args.aggregateId }
        : {}),
      subject: args.subject ?? "Subject",
      body: args.body ?? "Body",
      payload:
        args.payload ??
        JSON.stringify({
          bookingTitle: "Review",
          participantName: "Harley",
          totalCents: 100,
          kind: "event",
        }),
      status: args.status ?? "pending",
      idempotencyKey: args.idempotencyKey ?? `review-notif-${Math.random()}`,
      fireAt,
      nextAttemptAt: args.nextAttemptAt ?? fireAt,
      attempts: 0,
    }),
  );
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
    for (let i = 0; i < tokens.length; i++) {
      const t1 = tokens[i] as string;
      lists.push([t1]);
      for (let j = 0; j < tokens.length; j++) {
        const t2 = tokens[j] as string;
        lists.push([t1, t2]);
        for (let k = 0; k < tokens.length; k++) {
          lists.push([t1, t2, tokens[k] as string]);
        }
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

  test("quiethours and retry backoff validate inputs and document start===end", () => {
    const quiet = {
      startMinuteOfDay: 600,
      endMinuteOfDay: 600,
      offsetMinutes: 0,
    };
    const dayStart = Date.UTC(2026, 4, 2, 0, 0, 0);
    expect(applyQuietHours(dayStart + 8 * 3_600_000, quiet)).toBe(
      dayStart + 10 * 3_600_000,
    );
    expect(applyQuietHours(dayStart + 12 * 3_600_000, quiet)).toBe(
      dayStart + 24 * 3_600_000 + 10 * 3_600_000,
    );
    expect(() =>
      applyQuietHours(dayStart, { ...quiet, startMinuteOfDay: 1440 }),
    ).toThrow(/startMinuteOfDay/);
    expect(() =>
      applyQuietHours(dayStart, { ...quiet, endMinuteOfDay: -1 }),
    ).toThrow(/endMinuteOfDay/);
    expect(() =>
      applyQuietHours(dayStart, { ...quiet, offsetMinutes: 1000 }),
    ).toThrow(/offsetMinutes/);
    expect(() =>
      applyQuietHours(Number.NaN, {
        ...quiet,
        startMinuteOfDay: 0,
        endMinuteOfDay: 60,
      }),
    ).toThrow(/ts/);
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
    const organizationId = await createOrg(ctx, "Review Moderation Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await ensureMembership(ctx, organizationId, harleyId);
    const { conversationId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      { organizationId, title: "Mod", memberProfileIds: [harleyId] },
    );
    const { threadId } = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      {
        organizationId,
        conversationId,
        title: "General",
      },
    );

    await withEnv(
      { ALLOW_UNMODERATED_TEXT: "true", OPENAI_API_KEY: undefined },
      async () => {
        const sent = await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
          organizationId,
          conversationId,
          threadId,
          content: "bypass hello",
        });
        const row = await ctx.t.run((c) =>
          c.db.get("commsMessages", sent.messageId),
        );
        expect(row?.moderationStatus).toBe("clean");
        const listed = await ctx.tMaker.query(api.comms.chat.listMessages, {
          organizationId,
          threadId,
        });
        expect(listed.find((m) => m._id === sent.messageId)).toMatchObject({
          content: "bypass hello",
          moderationStatus: "clean",
        });
      },
    );

    const fileId = await insertCleanFile(ctx, organizationId, ctx.makerId);
    await withEnv({ ALLOW_UNMODERATED_TEXT: undefined }, async () => {
      await withEnv({ OPENAI_API_KEY: undefined }, async () => {
        const sent = await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
          organizationId,
          conversationId,
          threadId,
          content: "no key secret",
          attachmentFileIds: [fileId],
        });
        const row = await ctx.t.run((c) =>
          c.db.get("commsMessages", sent.messageId),
        );
        expect(row?.moderationStatus).toBe("failed");
        const listed = await ctx.tMaker.query(api.comms.chat.listMessages, {
          organizationId,
          threadId,
        });
        const dto = listed.find((m) => m._id === sent.messageId);
        expect(dto).toMatchObject({
          content: "",
          moderationStatus: "failed",
          files: [],
          fileUrl: null,
        });
      });
    });

    // Rows without moderationStatus fail closed under the strict gate.
    const legacyId = await ctx.t.run((c) =>
      c.db.insert("commsMessages", {
        organizationId,
        conversationId,
        threadId,
        senderKind: "system",
        content: "legacy hidden",
        createdAt: Date.now(),
      }),
    );
    const listedAfter = await ctx.tMaker.query(api.comms.chat.listMessages, {
      organizationId,
      threadId,
    });
    expect(listedAfter.find((m) => m._id === legacyId)).toMatchObject({
      content: "",
      moderationStatus: null,
    });
    await flushScheduledFunctions(ctx.t);
  });

  test("provider clean/flagged applies; errors/empty/short results retry then fail closed", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(
      ctx,
      "Review Moderation Provider Lab",
    );
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await ensureMembership(ctx, organizationId, harleyId);
    const { conversationId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      { organizationId, title: "Mod2", memberProfileIds: [harleyId] },
    );
    const { threadId } = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      {
        organizationId,
        conversationId,
        title: "General",
      },
    );

    const originalFetch = globalThis.fetch;
    try {
      await withEnv({ ALLOW_UNMODERATED_TEXT: undefined }, async () => {
        await withEnv({ OPENAI_API_KEY: "review-test-key" }, async () => {
          let responseKind: "clean" | "flagged" | "empty" | "malformed" =
            "clean";
          let fetchCalls = 0;
          globalThis.fetch = (async () => {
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
          }) as typeof fetch;

          const cleanSent = await ctx.tMaker.mutation(
            api.comms.chat.sendMessage,
            {
              organizationId,
              conversationId,
              threadId,
              content: "clean message",
            },
          );
          const pendingRow = await ctx.t.run((c) =>
            c.db.get("commsMessages", cleanSent.messageId),
          );
          expect(pendingRow?.moderationStatus).toBe("pending");
          const hiddenList = await ctx.tMaker.query(
            api.comms.chat.listMessages,
            { organizationId, threadId },
          );
          expect(
            hiddenList.find((m) => m._id === cleanSent.messageId),
          ).toMatchObject({ content: "", moderationStatus: "pending" });

          await flushScheduledFunctions(ctx.t);
          expect(fetchCalls).toBe(1);
          const cleanRow = await ctx.t.run((c) =>
            c.db.get("commsMessages", cleanSent.messageId),
          );
          expect(cleanRow?.moderationStatus).toBe("clean");
          const visibleList = await ctx.tMaker.query(
            api.comms.chat.listMessages,
            { organizationId, threadId },
          );
          expect(
            visibleList.find((m) => m._id === cleanSent.messageId),
          ).toMatchObject({ content: "clean message" });

          // Direct provider action: flagged hides; empty/short results retry
          // hidden and finally transition to failed on the final attempt.
          const flaggedId = await ctx.t.run((c) =>
            c.db.insert("commsMessages", {
              organizationId,
              conversationId,
              threadId,
              senderKind: "user",
              senderProfileId: harleyId,
              content: "flag me",
              moderationStatus: "pending",
              createdAt: Date.now(),
            }),
          );
          responseKind = "flagged";
          await ctx.t.action(internal.comms.chat.moderateMessage, {
            messageId: flaggedId,
            attempt: 0,
          });
          const flaggedRow = await ctx.t.run((c) =>
            c.db.get("commsMessages", flaggedId),
          );
          expect(flaggedRow?.moderationStatus).toBe("flagged");
          expect(flaggedRow?.moderationCategory).toBeTruthy();

          for (const kind of ["empty", "malformed"] as const) {
            responseKind = kind;
            const badId = await ctx.t.run((c) =>
              c.db.insert("commsMessages", {
                organizationId,
                conversationId,
                threadId,
                senderKind: "user",
                senderProfileId: harleyId,
                content: `bad ${kind}`,
                moderationStatus: "pending",
                createdAt: Date.now(),
              }),
            );
            await ctx.t.action(internal.comms.chat.moderateMessage, {
              messageId: badId,
              attempt: 0,
            });
            let row = await ctx.t.run((c) => c.db.get("commsMessages", badId));
            expect(row?.moderationStatus).toBe("pending");
            await ctx.t.action(internal.comms.chat.moderateMessage, {
              messageId: badId,
              attempt: 1,
            });
            row = await ctx.t.run((c) => c.db.get("commsMessages", badId));
            expect(row?.moderationStatus).toBe("pending");
            await ctx.t.action(internal.comms.chat.moderateMessage, {
              messageId: badId,
              attempt: 2,
            });
            row = await ctx.t.run((c) => c.db.get("commsMessages", badId));
            expect(row?.moderationStatus).toBe("failed");
          }
        });
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
    await flushScheduledFunctions(ctx.t);
  });
});

describe("comms-review conversation lifecycle", () => {
  test("archived metadata mutations reject; last member removal rejects; traces drain past old caps", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Review Comms Lifecycle Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await ensureMembership(ctx, organizationId, harleyId);
    const dana = await createActor(
      ctx,
      "review-dana",
      "Dana Review",
      "dana-review@example.test",
    );
    await ensureMembership(ctx, organizationId, dana.id);

    const { conversationId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      { organizationId, title: "Lifecycle", memberProfileIds: [harleyId] },
    );
    const { threadId } = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      {
        organizationId,
        conversationId,
        title: "General",
      },
    );
    await ctx.t.run((c) =>
      c.db.patch("commsConversations", conversationId, { archived: true }),
    );
    await expect(
      ctx.tMaker.mutation(api.comms.chat.updateConversationTitle, {
        organizationId,
        conversationId,
        title: "Nope",
      }),
    ).rejects.toThrow(/archived/);
    await expect(
      ctx.tMaker.mutation(api.comms.chat.addConversationMember, {
        organizationId,
        conversationId,
        userProfileId: dana.id,
      }),
    ).rejects.toThrow(/archived/);
    await expect(
      ctx.tMaker.mutation(api.comms.chat.removeConversationMember, {
        organizationId,
        conversationId,
        userProfileId: harleyId,
      }),
    ).rejects.toThrow(/archived/);

    // Last-member guard.
    const { conversationId: soloId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      { organizationId, title: "Solo" },
    );
    await expect(
      ctx.tMaker.mutation(api.comms.chat.removeConversationMember, {
        organizationId,
        conversationId: soloId,
        userProfileId: ctx.makerId,
      }),
    ).rejects.toThrow(/last member/);

    await ctx.t.run((c) =>
      c.db.patch("commsConversations", conversationId, { archived: false }),
    );

    // Seed far more than old 50/10/500 caps for harley's traces.
    const now = Date.now();
    const extraThreadIds = await ctx.t.run(async (c) => {
      for (let i = 0; i < 60; i++) {
        await c.db.insert("commsPresence", {
          organizationId,
          conversationId,
          userProfileId: harleyId,
          lastSeenAt: now - 10_000,
          expiresAt: now + 60_000,
        });
      }
      for (let i = 0; i < 12; i++) {
        await c.db.insert("commsReads", {
          organizationId,
          threadId,
          userProfileId: harleyId,
          lastReadMessageCount: i,
          lastReadAt: now,
        });
      }
      const ids: Array<Id<"commsThreads">> = [];
      for (let i = 0; i < 501; i++) {
        const id = await c.db.insert("commsThreads", {
          organizationId,
          conversationId,
          title: `T${i}`,
          archived: false,
          messageCount: 0,
        });
        ids.push(id);
        if (i === 500) {
          await c.db.insert("commsReads", {
            organizationId,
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
      organizationId,
      conversationId,
      userProfileId: harleyId,
    });
    const traces = await ctx.t.run(async (c) => ({
      presence: (
        await c.db
          .query("commsPresence")
          .withIndex("by_conversation_user", (q) =>
            q
              .eq("conversationId", conversationId)
              .eq("userProfileId", harleyId),
          )
          .collect()
      ).length,
      reads: (
        await c.db
          .query("commsReads")
          .withIndex("by_thread_user", (q) =>
            q
              .eq("threadId", extraThreadIds[500] as Id<"commsThreads">)
              .eq("userProfileId", harleyId),
          )
          .collect()
      ).length,
    }));
    expect(traces).toEqual({ presence: 0, reads: 0 });
  });
});

describe("comms-review chat pagination bounds", () => {
  test("getMessagesPaginated rejects invalid numItems and clamps maximum read limits", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Review Pagination Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await ensureMembership(ctx, organizationId, harleyId);
    const { conversationId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      { organizationId, title: "Paging", memberProfileIds: [harleyId] },
    );
    const { threadId } = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      {
        organizationId,
        conversationId,
        title: "History",
      },
    );
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 3; i++) {
        await c.db.insert("commsMessages", {
          organizationId,
          conversationId,
          threadId,
          senderKind: "user",
          senderProfileId: ctx.makerId,
          content: `m${i}`,
          moderationStatus: "clean",
          createdAt: Date.now() + i,
        });
      }
    });
    for (const badNumItems of [0, 101, 1_000_000_000, -1, 1.5]) {
      await expect(
        ctx.tMaker.query(api.comms.chat.getMessagesPaginated, {
          organizationId,
          conversationId,
          threadId,
          paginationOpts: { numItems: badNumItems, cursor: null },
        }),
      ).rejects.toThrow(/numItems/);
    }
    for (const bad of [0, -5, 1.5]) {
      await expect(
        ctx.tMaker.query(api.comms.chat.getMessagesPaginated, {
          organizationId,
          conversationId,
          threadId,
          paginationOpts: {
            numItems: 2,
            cursor: null,
            maximumRowsRead: bad,
          },
        }),
      ).rejects.toThrow(/maximumRowsRead/);
      await expect(
        ctx.tMaker.query(api.comms.chat.getMessagesPaginated, {
          organizationId,
          conversationId,
          threadId,
          paginationOpts: {
            numItems: 2,
            cursor: null,
            maximumBytesRead: bad,
          },
        }),
      ).rejects.toThrow(/maximumBytesRead/);
    }
    const clamped = await ctx.tMaker.query(
      api.comms.chat.getMessagesPaginated,
      {
        organizationId,
        conversationId,
        threadId,
        paginationOpts: {
          numItems: 2,
          cursor: null,
          maximumRowsRead: 1_000_000_000,
          maximumBytesRead: 1_000_000_000,
        },
      },
    );
    expect(clamped.page).toHaveLength(2);
    expect(clamped.page.map((m) => m.content)).toEqual(["m2", "m1"]);
  });
});

describe("comms-review presence listing and purge", () => {
  test(">200 stale rows do not hide live member; expired rows purge", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Review Presence Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await ensureMembership(ctx, organizationId, harleyId);
    const { conversationId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      { organizationId, title: "Presence", memberProfileIds: [harleyId] },
    );
    const now = Date.now();
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 249; i++) {
        await c.db.insert("commsPresence", {
          organizationId,
          conversationId,
          userProfileId: harleyId,
          lastSeenAt: now - 10_000,
          expiresAt: now - 1000 + (i % 10),
        });
      }
      await c.db.insert("commsPresence", {
        organizationId,
        conversationId,
        userProfileId: harleyId,
        lastSeenAt: now,
        expiresAt: now + 60_000,
      });
    });
    const listed = await ctx.tMaker.query(api.comms.presence.listPresence, {
      organizationId,
      conversationId,
    });
    expect(listed.map((row) => row.userProfileId)).toEqual([harleyId]);

    const purgeNow = now + 1000;
    const purged = await ctx.t.mutation(
      internal.comms.presence.purgeExpiredPresence,
      { now: purgeNow, limit: 500 },
    );
    expect(purged.removed).toBe(249);
    const remaining = await ctx.t.run(async (c) =>
      c.db
        .query("commsPresence")
        .withIndex("by_conversation_user", (q) =>
          q.eq("conversationId", conversationId),
        )
        .collect(),
    );
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.userProfileId).toBe(harleyId);
    expect(remaining[0]?.expiresAt).toBeGreaterThan(purgeNow);

    // Heartbeat opportunistically purges expired rows too.
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 8; i++) {
        await c.db.insert("commsPresence", {
          organizationId,
          conversationId,
          userProfileId: ctx.makerId,
          lastSeenAt: now - 10_000,
          expiresAt: Date.now() - 5000,
        });
      }
    });
    await ctx.tMaker.mutation(api.comms.presence.heartbeat, {
      organizationId,
      conversationId,
    });
    const expiredAfterHeartbeat = await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("commsPresence")
        .withIndex("by_expiresAt", (q) => q.lte("expiresAt", Date.now()))
        .collect();
      return rows.length;
    });
    expect(expiredAfterHeartbeat).toBe(0);
  });
});

describe("comms-review webhook delivery/lifecycle/clock", () => {
  test("endpoint update deletes pending/failed deliveries, preserves terminal, audits sanitized summary", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Review Webhook Update Lab");
    const created = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId,
        url: "https://example.org/old?token=supersecret",
        events: ["*"],
        secret: "update-secret-0123456789abcdefghijkl",
      },
    );
    const now = Date.now();
    const rows = await ctx.t.run(async (c) => {
      const pending = await c.db.insert("webhookDeliveries", {
        organizationId,
        endpointId: created.endpointId,
        eventId: "e-pending",
        eventType: "booking.created",
        payload: "{}",
        status: "pending",
        attempts: 0,
        nextAttemptAt: now,
      });
      const failed = await c.db.insert("webhookDeliveries", {
        organizationId,
        endpointId: created.endpointId,
        eventId: "e-failed",
        eventType: "booking.created",
        payload: "{}",
        status: "failed",
        attempts: 1,
        nextAttemptAt: now + 1000,
      });
      const delivered = await c.db.insert("webhookDeliveries", {
        organizationId,
        endpointId: created.endpointId,
        eventId: "e-delivered",
        eventType: "booking.created",
        payload: "{}",
        status: "delivered",
        attempts: 1,
        nextAttemptAt: now,
      });
      return { pending, failed, delivered };
    });
    await ctx.tMaker.mutation(api.webhooks.endpoints.updateWebhookEndpoint, {
      organizationId,
      endpointId: created.endpointId,
      url: "https://example.org/new?token=othersecret",
      description: "updated",
      active: false,
      events: ["booking.created"],
    });
    const remaining = await ctx.t.run(async (c) => ({
      pending: await c.db.get("webhookDeliveries", rows.pending),
      failed: await c.db.get("webhookDeliveries", rows.failed),
      delivered: await c.db.get("webhookDeliveries", rows.delivered),
    }));
    expect(remaining.pending).toBeNull();
    expect(remaining.failed).toBeNull();
    expect(remaining.delivered).not.toBeNull();
    const audits = await ctx.t.run((c) =>
      c.db
        .query("auditEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
        .collect(),
    );
    const updated = audits.find((a) => a.action === "webhookEndpoint.updated");
    expect(updated?.details).toContain("url=https://example.org/new");
    expect(updated?.details).toContain("events=booking.created");
    expect(updated?.details).toContain("active=false");
    expect(updated?.details).toContain("cancelledDeliveries=2");
    expect(updated?.details).not.toContain("token=");
    expect(updated?.details).not.toContain("othersecret");

    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      return { ok: true, status: 200 } as Response;
    }) as typeof fetch;
    try {
      const dispatched = await ctx.t.action(
        internal.webhooks.delivery.dispatchDueWebhookDeliveries,
        { limit: 10, now: now + 5000 },
      );
      expect(dispatched).toMatchObject({
        processed: 0,
        delivered: 0,
        failed: 0,
        deadLettered: 0,
      });
      expect(fetchCalls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
    const deadLetters = audits.filter(
      (a) => a.action === "webhookDelivery.deadLettered",
    );
    expect(deadLetters).toEqual([]);
  });

  test("URL change mid-batch cancels remaining delivery without old/new fetch; inactive claim cancels row", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Review Webhook Race Lab");
    const endpoint = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId,
        url: "https://example.org/old-hook",
        events: ["*"],
        secret: "race-secret-0123456789abcdefghijklm",
      },
    );
    const now = Date.now();
    const deliveries = await ctx.t.run(async (c) => {
      const a = await c.db.insert("webhookDeliveries", {
        organizationId,
        endpointId: endpoint.endpointId,
        eventId: "race-a",
        eventType: "booking.created",
        payload: "{}",
        status: "pending",
        attempts: 0,
        nextAttemptAt: now,
      });
      const b = await c.db.insert("webhookDeliveries", {
        organizationId,
        endpointId: endpoint.endpointId,
        eventId: "race-b",
        eventType: "booking.created",
        payload: "{}",
        status: "pending",
        attempts: 0,
        nextAttemptAt: now,
      });
      return { a, b };
    });
    const originalFetch = globalThis.fetch;
    const calledUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      calledUrls.push(url);
      if (calledUrls.length === 1) {
        await ctx.t.run((c) =>
          c.db.patch("webhookEndpoints", endpoint.endpointId, {
            url: "https://example.org/new-hook",
          }),
        );
      }
      return { ok: true, status: 200 } as Response;
    }) as typeof fetch;
    try {
      const result = await ctx.t.action(
        internal.webhooks.delivery.dispatchDueWebhookDeliveries,
        { limit: 10, now },
      );
      expect(result).toMatchObject({ processed: 2, delivered: 1, failed: 0 });
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(calledUrls).toEqual(["https://example.org/old-hook"]);
    const after = await ctx.t.run(async (c) => ({
      a: await c.db.get("webhookDeliveries", deliveries.a),
      b: await c.db.get("webhookDeliveries", deliveries.b),
    }));
    expect(after.a?.status).toBe("delivered");
    expect(after.b).toBeNull();
    const audits = await ctx.t.run((c) =>
      c.db
        .query("auditEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
        .collect(),
    );
    expect(audits.some((a) => a.action === "webhookDelivery.cancelled")).toBe(
      true,
    );

    // Directly-deactivated endpoint row is cancelled at claim without fetch.
    const inactiveDelivery = await ctx.t.run((c) =>
      c.db.insert("webhookDeliveries", {
        organizationId,
        endpointId: endpoint.endpointId,
        eventId: "inactive-row",
        eventType: "booking.created",
        payload: "{}",
        status: "pending",
        attempts: 0,
        nextAttemptAt: now,
      }),
    );
    await ctx.t.run((c) =>
      c.db.patch("webhookEndpoints", endpoint.endpointId, { active: false }),
    );
    let inactiveFetches = 0;
    globalThis.fetch = (async () => {
      inactiveFetches++;
      return { ok: true, status: 200 } as Response;
    }) as typeof fetch;
    try {
      const claim = await ctx.t.mutation(
        internal.webhooks.delivery.claimDueWebhookDeliveries,
        { limit: 10, now },
      );
      expect(claim.deliveries.some((d) => d._id === inactiveDelivery)).toBe(
        false,
      );
      expect(claim.cancelled).toBeGreaterThanOrEqual(1);
      expect(
        await ctx.t.run((c) => c.db.get("webhookDeliveries", inactiveDelivery)),
      ).toBeNull();
      const dispatched = await ctx.t.action(
        internal.webhooks.delivery.dispatchDueWebhookDeliveries,
        { limit: 10, now },
      );
      expect(dispatched.processed).toBe(0);
      expect(inactiveFetches).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("fresh clock per delivery: slow fetch advances past old 90s lease; late signature/backoff fresh; lease covers batch", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Review Webhook Clock Lab");
    const endpoint = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId,
        url: "https://example.org/clock-hook",
        events: ["*"],
        secret: "clock-secret-0123456789abcdefghijkl",
      },
    );
    const base = Date.now() + 1_000_000;
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 2; i++) {
        await c.db.insert("webhookDeliveries", {
          organizationId,
          endpointId: endpoint.endpointId,
          eventId: `clock-${i}`,
          eventType: "booking.created",
          payload: "{}",
          status: "pending",
          attempts: 0,
          nextAttemptAt: base,
        });
      }
    });
    const originalNow = Date.now;
    const originalFetch = globalThis.fetch;
    let clock = base;
    Date.now = () => clock;
    const seenHeaders: string[] = [];
    let call = 0;
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      call++;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenHeaders.push(headers["x-fablab-signature"] as string);
      if (call === 1) {
        clock += 100_000;
        return { ok: false, status: 500 } as Response;
      }
      return { ok: true, status: 200 } as Response;
    }) as typeof fetch;
    try {
      const result = await ctx.t.action(
        internal.webhooks.delivery.dispatchDueWebhookDeliveries,
        { limit: 2, now: base },
      );
      expect(result).toMatchObject({
        processed: 2,
        delivered: 1,
        failed: 1,
        deadLettered: 0,
      });
    } finally {
      globalThis.fetch = originalFetch;
      Date.now = originalNow;
    }
    expect(seenHeaders).toHaveLength(2);
    expect(seenHeaders[0]).toContain(`t=${Math.floor(base / 1000)},`);
    expect(seenHeaders[1]).toContain(
      `t=${Math.floor((base + 100_000) / 1000)},`,
    );
    const rows = await ctx.t.run(async (c) => {
      const all = await c.db
        .query("webhookDeliveries")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
        .collect();
      return all;
    });
    const failedRow = rows.find((r) => r.eventId === "clock-0");
    const deliveredRow = rows.find((r) => r.eventId === "clock-1");
    expect(failedRow).toMatchObject({
      status: "failed",
      attempts: 1,
      nextAttemptAt: base + 100_000 + 30_000,
    });
    expect(deliveredRow?.status).toBe("delivered");

    // Claim lease covers worst-case batch work rather than a fixed 90s.
    const leaseCheck = await ctx.t.run(async (c) => {
      await c.db.insert("webhookDeliveries", {
        organizationId,
        endpointId: endpoint.endpointId,
        eventId: "lease-check",
        eventType: "booking.created",
        payload: "{}",
        status: "pending",
        attempts: 0,
        nextAttemptAt: base,
      });
      return true;
    });
    expect(leaseCheck).toBe(true);
    const claimed = await ctx.t.mutation(
      internal.webhooks.delivery.claimDueWebhookDeliveries,
      { limit: 50, now: base },
    );
    expect(claimed.deliveries).toHaveLength(1);
    const lease = claimed.deliveries[0]?.leaseUntil ?? 0;
    expect(lease).toBeGreaterThan(base + 90_000);
    expect(lease).toBeGreaterThanOrEqual(base + 50 * 10_000);
  });
});

describe("comms-review notifications/reminders/webhooks suppression and drain", () => {
  test("archived org cancels pending notification/reminder/webhook with audit and no sends", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Review Archived Org Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await ensureMembership(ctx, organizationId, harleyId);
    const endpoint = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId,
        url: "https://example.org/archived-hook",
        events: ["*"],
        secret: "archived-secret-0123456789abcdefghij",
      },
    );
    const now = Date.now() + 5000;
    const notificationId = await insertNotification(ctx, {
      organizationId,
      recipientProfileId: harleyId,
      aggregateType: "review",
      aggregateId: "archived-notif",
      fireAt: now,
      nextAttemptAt: now,
    });
    const reminderId = await insertReminder(ctx, {
      organizationId,
      recipientProfileId: harleyId,
      aggregateType: "review",
      aggregateId: "archived-rem",
      referenceTime: now + 3_600_000,
      fireAt: now,
      nextAttemptAt: now,
    });
    const deliveryId = await ctx.t.run((c) =>
      c.db.insert("webhookDeliveries", {
        organizationId,
        endpointId: endpoint.endpointId,
        eventId: "archived-evt",
        eventType: "booking.created",
        payload: "{}",
        status: "pending",
        attempts: 0,
        nextAttemptAt: now,
      }),
    );
    await ctx.t.run((c) =>
      c.db.patch("organizations", organizationId, { status: "archived" }),
    );
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      return { ok: true, status: 200 } as Response;
    }) as typeof fetch;
    try {
      const delivered = await ctx.t.mutation(
        internal.notify.queue.deliverDueNotifications,
        { now },
      );
      expect(delivered).toMatchObject({ sent: 0, cancelled: 1 });
      const dispatchedReminders = await ctx.t.mutation(
        internal.notify.reminders.dispatchDueReminders,
        { now },
      );
      expect(dispatchedReminders).toMatchObject({
        dispatched: 0,
        notificationsCreated: 0,
        cancelled: 1,
      });
      const dispatchedWebhooks = await ctx.t.action(
        internal.webhooks.delivery.dispatchDueWebhookDeliveries,
        { limit: 10, now },
      );
      expect(dispatchedWebhooks).toMatchObject({
        processed: 0,
        delivered: 0,
        failed: 0,
        deadLettered: 0,
      });
      expect(fetchCalls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
    const rows = await ctx.t.run(async (c) => ({
      notification: await c.db.get("notifications", notificationId),
      reminder: await c.db.get("reminders", reminderId),
      delivery: await c.db.get("webhookDeliveries", deliveryId),
    }));
    expect(rows.notification).toMatchObject({
      status: "cancelled",
      lastError: "Organization archived",
    });
    expect(rows.reminder).toMatchObject({
      status: "cancelled",
      lastError: "Organization archived",
    });
    expect(rows.delivery).toBeNull();
    const audits = await ctx.t.run((c) =>
      c.db
        .query("auditEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
        .collect(),
    );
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
    const organizationId = await createOrg(
      ctx,
      "Review Reminder Revalidate Lab",
    );
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await ensureMembership(ctx, organizationId, harleyId);
    const now = Date.now() + 10_000_000;
    const reference = now + 3_600_000;

    const cancelledBookingId = await insertBooking(ctx, {
      organizationId,
      participantProfileId: harleyId,
      status: "cancelled",
    });
    const cancelledReminder = await insertReminder(ctx, {
      organizationId,
      recipientProfileId: harleyId,
      aggregateType: "booking",
      aggregateId: cancelledBookingId,
      referenceTime: reference,
      fireAt: now,
      nextAttemptAt: now,
    });
    const first = await ctx.t.mutation(
      internal.notify.reminders.dispatchDueReminders,
      { now },
    );
    expect(first).toMatchObject({ dispatched: 0, cancelled: 1 });
    const cancelledRow = await ctx.t.run((c) =>
      c.db.get("reminders", cancelledReminder),
    );
    expect(cancelledRow).toMatchObject({
      status: "cancelled",
      lastError: "Booking is cancelled",
    });

    const pendingBookingId = await insertBooking(ctx, {
      organizationId,
      participantProfileId: harleyId,
      status: "pending",
    });
    await ctx.t.run((c) =>
      c.db.insert("bookingLines", {
        organizationId,
        bookingId: pendingBookingId,
        itemId: "ticket",
        description: "line",
        startsAt: reference + 2 * 3_600_000,
        endsAt: reference + 3 * 3_600_000,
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
    const mismatchReminder = await insertReminder(ctx, {
      organizationId,
      recipientProfileId: harleyId,
      aggregateType: "booking",
      aggregateId: pendingBookingId,
      referenceTime: reference,
      fireAt: now,
      nextAttemptAt: now,
    });
    const second = await ctx.t.mutation(
      internal.notify.reminders.dispatchDueReminders,
      { now },
    );
    expect(second).toMatchObject({ dispatched: 0, cancelled: 1 });
    const mismatchRow = await ctx.t.run((c) =>
      c.db.get("reminders", mismatchReminder),
    );
    expect(mismatchRow?.lastError).toMatch(/reference time/);

    // Failure backoff with injected now; not due before nextAttemptAt.
    const poison = await insertReminder(ctx, {
      organizationId,
      recipientProfileId: harleyId,
      aggregateType: "review",
      aggregateId: "poison",
      referenceTime: reference,
      fireAt: now,
      nextAttemptAt: now,
      context: "not-json",
    });
    const fail1 = await ctx.t.mutation(
      internal.notify.reminders.dispatchDueReminders,
      { now },
    );
    expect(fail1).toMatchObject({ dispatched: 0, failed: 1 });
    let poisonRow = await ctx.t.run((c) => c.db.get("reminders", poison));
    expect(poisonRow).toMatchObject({
      status: "scheduled",
      attempts: 1,
      nextAttemptAt: now + 30_000,
    });
    const early = await ctx.t.mutation(
      internal.notify.reminders.dispatchDueReminders,
      { now: now + 29_999 },
    );
    expect(early).toMatchObject({ failed: 0, dispatched: 0 });
    const fail2 = await ctx.t.mutation(
      internal.notify.reminders.dispatchDueReminders,
      { now: now + 30_000 },
    );
    expect(fail2).toMatchObject({ failed: 1 });
    poisonRow = await ctx.t.run((c) => c.db.get("reminders", poison));
    expect(poisonRow).toMatchObject({
      attempts: 2,
      nextAttemptAt: now + 30_000 + 60_000,
    });

    // Successful dispatch passes injected now into the enqueued notification.
    const valid = await insertReminder(ctx, {
      organizationId,
      recipientProfileId: harleyId,
      aggregateType: "review",
      aggregateId: "valid",
      referenceTime: reference,
      fireAt: now,
      nextAttemptAt: now,
    });
    const dispatchAt = now + 5000;
    const ok = await ctx.t.mutation(
      internal.notify.reminders.dispatchDueReminders,
      { now: dispatchAt },
    );
    expect(ok).toMatchObject({ dispatched: 1, notificationsCreated: 1 });
    const validRow = await ctx.t.run((c) => c.db.get("reminders", valid));
    expect(validRow?.status).toBe("dispatched");
    const created = await ctx.t.run(async (c) => {
      const notifications = await c.db
        .query("notifications")
        .withIndex("by_org_recipient", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("recipientProfileId", harleyId),
        )
        .collect();
      return notifications.find((n) => n.templateKey === "reminder.upcoming");
    });
    expect(created).toMatchObject({
      status: "pending",
      fireAt: dispatchAt,
      nextAttemptAt: dispatchAt,
    });

    // Legacy reminder rows without nextAttemptAt still dispatch via the
    // fireAt fallback query.
    const legacy = await insertReminder(ctx, {
      organizationId,
      recipientProfileId: harleyId,
      aggregateType: "review",
      aggregateId: "legacy",
      referenceTime: reference,
      fireAt: dispatchAt,
      nextAttemptAt: undefined,
    });
    const legacyDispatch = await ctx.t.mutation(
      internal.notify.reminders.dispatchDueReminders,
      { now: dispatchAt },
    );
    expect(legacyDispatch).toMatchObject({ dispatched: 1 });
    const legacyRow = await ctx.t.run((c) => c.db.get("reminders", legacy));
    expect(legacyRow?.status).toBe("dispatched");
    await flushScheduledFunctions(ctx.t);
  });

  test("aggregate cancellation drains >500 pending notifications/reminders", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Review Drain Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await ensureMembership(ctx, organizationId, harleyId);
    const bookingId = await insertBooking(ctx, {
      organizationId,
      participantProfileId: harleyId,
      status: "cancelled",
      title: "Drain booking",
    });
    const now = Date.now() + 1000;
    const future = now + 3_600_000;
    const reminderCount = 505;
    const notificationCount = 505;
    await ctx.t.run(async (c) => {
      for (let i = 0; i < reminderCount; i++) {
        await c.db.insert("reminders", {
          organizationId,
          recipientProfileId: harleyId,
          aggregateType: "booking",
          aggregateId: bookingId,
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
      }
      for (let i = 0; i < notificationCount; i++) {
        await c.db.insert("notifications", {
          organizationId,
          recipientProfileId: harleyId,
          channel: "email",
          templateKey: "booking.created",
          eventType: "booking.created",
          aggregateType: "booking",
          aggregateId: bookingId,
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
        organizationId,
        aggregateType: "booking",
        aggregateId: bookingId,
        eventType: "booking.cancelled",
        payload: JSON.stringify({
          bookingId,
        }),
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
      });
    });
    const processed = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      { now },
    );
    expect(processed).toMatchObject({ processed: 1, failed: 0 });
    const after = await ctx.t.run(async (c) => ({
      reminders: await c.db
        .query("reminders")
        .withIndex("by_aggregate", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("aggregateType", "booking")
            .eq("aggregateId", bookingId),
        )
        .collect(),
      notifications: await c.db
        .query("notifications")
        .withIndex("by_org_aggregate", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("aggregateType", "booking")
            .eq("aggregateId", bookingId),
        )
        .collect(),
    }));
    expect(after.reminders.every((r) => r.status === "cancelled")).toBe(true);
    expect(
      after.reminders.filter((r) => r.status === "cancelled"),
    ).toHaveLength(reminderCount);
    const statusChanged = after.notifications.filter(
      (n) => n.templateKey === "booking.cancelled",
    );
    expect(statusChanged).toHaveLength(1);
    expect(statusChanged[0]?.status).toBe("pending");
    const cancelledNotifications = after.notifications.filter(
      (n) => n.status === "cancelled",
    );
    expect(cancelledNotifications).toHaveLength(notificationCount);
    expect(
      cancelledNotifications.every(
        (n) => n.lastError === "Aggregate cancelled",
      ),
    ).toBe(true);
    await flushScheduledFunctions(ctx.t);
  });
});

describe("comms-review email event status rank", () => {
  test("sent < delivery_delayed < delivered < complained < bounced/failed", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Review Email Rank Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const notificationId = await insertNotification(ctx, {
      organizationId,
      recipientProfileId: harleyId,
      status: "sent",
    });
    const providerMessageId = "re_rank_review";
    const deliveryId = await ctx.t.run((c) =>
      c.db.insert("notificationDeliveries", {
        organizationId,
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
    const send = (type: string) =>
      ctx.t.mutation(internal.notify.emailEvents.handleEmailEvent, {
        id: providerMessageId as never,
        event: makeEvent(type) as never,
      });
    expect(await send("email.sent")).toEqual({
      updated: 1,
      providerStatus: "sent",
    });
    expect(await send("email.delivery_delayed")).toEqual({
      updated: 1,
      providerStatus: "delivery_delayed",
    });
    expect(await send("email.delivered")).toEqual({
      updated: 1,
      providerStatus: "delivered",
    });
    expect(await send("email.delivery_delayed")).toEqual({
      updated: 0,
      providerStatus: "delivery_delayed",
    });
    expect(await send("email.complained")).toEqual({
      updated: 1,
      providerStatus: "complained",
    });
    expect(await send("email.bounced")).toEqual({
      updated: 1,
      providerStatus: "bounced",
    });
    const row = await ctx.t.run((c) =>
      c.db.get("notificationDeliveries", deliveryId),
    );
    expect(row?.providerStatus).toBe("bounced");
  });
});
