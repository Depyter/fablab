import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  ensureEntityConversation,
  postSystemMessage,
} from "../convex/comms/chat";
import { insertBooking as insertBookingFixture, setupOrg } from "./fixtures";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type DbCtx = Parameters<Parameters<Ctx["t"]["run"]>[0]>[0];
type BookingModeration = "pending" | "clean" | "flagged" | "failed";

const insertBooking = (
  ctx: Ctx,
  organizationId: Id<"organizations">,
  title: string,
  moderationStatus: BookingModeration,
  status?: "pending" | "approved" | "cancelled",
) =>
  insertBookingFixture(ctx.t, {
    organizationId,
    participantProfileId: ctx.harleyId,
    title,
    moderationStatus,
    ...(status ? { status } : {}),
    kind: "service_job",
    totalCents: 1000,
  });

const insertDomainEvent = (
  ctx: Ctx,
  organizationId: Id<"organizations">,
  bookingId: Id<"bookings">,
  eventType: string,
  payload: Record<string, unknown>,
) =>
  ctx.t.run((c) =>
    c.db.insert("domainEvents", {
      organizationId,
      aggregateType: "booking",
      aggregateId: bookingId,
      eventType,
      payload: JSON.stringify(payload),
      consumedAt: 0,
      attempts: 0,
      nextAttemptAt: 0,
    }),
  );

async function expectNoLeak(ctx: Ctx, secrets: string[]) {
  const rows = await ctx.t.run(async (c) => ({
    messages: await c.db.query("commsMessages").collect(),
    notifications: await c.db.query("notifications").collect(),
    conversations: await c.db.query("commsConversations").collect(),
    reminders: await c.db.query("reminders").collect(),
  }));
  for (const s of secrets) {
    expect(
      rows.messages.some((r) => r.content.includes(s)),
      `system message leaked ${s}`,
    ).toBe(false);
    expect(
      rows.notifications.some(
        (r) =>
          r.payload.includes(s) || r.subject.includes(s) || r.body.includes(s),
      ),
      `notification leaked ${s}`,
    ).toBe(false);
    expect(
      rows.conversations.some((r) => r.title.includes(s)),
      `conversation title leaked ${s}`,
    ).toBe(false);
    expect(
      rows.reminders.some((r) => r.context.includes(s)),
      `reminder leaked ${s}`,
    ).toBe(false);
  }
}

const countRows = (ctx: Ctx) =>
  ctx.t.run(async (c) => ({
    messages: (await c.db.query("commsMessages").collect()).length,
    notifications: (await c.db.query("notifications").collect()).length,
    conversations: (await c.db.query("commsConversations").collect()).length,
  }));

async function seedCrowdedMembers(ctx: Ctx, orgName: string, title: string) {
  const organizationId = await setupOrg(ctx, orgName);
  const { conversationId } = await ctx.tMaker.mutation(
    api.comms.chat.createConversation,
    {
      organizationId,
      title,
      memberProfileIds: [ctx.harleyId],
    },
  );
  await ctx.t.run(async (c) => {
    for (let i = 0; i < 501; i++) {
      await c.db.insert("commsMembers", {
        organizationId,
        conversationId,
        userProfileId: ctx.harleyId,
      });
    }
  });
  return { organizationId, conversationId };
}

async function seedLinkedConv(
  c: DbCtx,
  organizationId: Id<"organizations">,
  bookingId: Id<"bookings">,
  title: string,
  archived: boolean,
) {
  const conversationId = await c.db.insert("commsConversations", {
    organizationId,
    title,
    kind: "linked",
    visibility: "private",
    linkedType: "booking",
    linkedId: String(bookingId),
    archived,
  });
  const threadIds: Id<"commsThreads">[] = [];
  for (let i = 0; i < 501; i++) {
    threadIds.push(
      await c.db.insert("commsThreads", {
        organizationId,
        conversationId,
        title: `T${i}`,
        archived,
        messageCount: 0,
      }),
    );
  }
  return { conversationId, threadIds };
}

describe("booking-derived moderation gating (outbox effects)", () => {
  test("flagged booking.created emits no system message, conversation, or email with the title", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Moderation Caps Flagged Lab");
    const titles = {
      flagged: "FlaggedTitleXYZ",
      failed: "FailedTitleXYZ",
    } as const;
    for (const [mod, title] of Object.entries(titles) as Array<
      [BookingModeration, string]
    >) {
      const bookingId = await insertBooking(ctx, orgId, title, mod);
      await insertDomainEvent(ctx, orgId, bookingId, "booking.created", {
        bookingId,
      });
    }

    expect(
      await ctx.t.action(internal.bookings.outbox.processDomainEvents, {}),
    ).toMatchObject({
      processed: 2,
      failed: 0,
      deadLettered: 0,
    });
    await expectNoLeak(ctx, [titles.flagged, titles.failed]);
    expect(await countRows(ctx)).toEqual({
      messages: 0,
      notifications: 0,
      conversations: 0,
    });
  });

  test("pending booking.created retries without leaking, then emits visibly once clean", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Moderation Caps Pending Lab");
    const title = "PendingTitleABC";
    const bookingId = await insertBooking(ctx, orgId, title, "pending");
    const eventId = await insertDomainEvent(
      ctx,
      orgId,
      bookingId,
      "booking.created",
      { bookingId },
    );

    expect(
      await ctx.t.action(internal.bookings.outbox.processDomainEvents, {}),
    ).toMatchObject({
      processed: 0,
      failed: 1,
      deadLettered: 0,
    });
    const afterFirst = await ctx.t.run((c) =>
      c.db.get("domainEvents", eventId),
    );
    expect(afterFirst).toMatchObject({ attempts: 1, consumedAt: 0 });
    expect(afterFirst?.deadLetteredAt).toBeUndefined();
    expect(afterFirst?.lastError).toMatch(/moderation pending/);
    await expectNoLeak(ctx, [title]);

    await ctx.t.run((c) =>
      c.db.patch("bookings", bookingId, { moderationStatus: "clean" }),
    );
    const retryAt = afterFirst?.nextAttemptAt ?? Date.now();
    expect(retryAt).toBeGreaterThan(0);
    expect(
      await ctx.t.action(internal.bookings.outbox.processDomainEvents, {
        now: retryAt,
      }),
    ).toMatchObject({
      processed: 1,
      failed: 0,
      deadLettered: 0,
    });

    const rows = await ctx.t.run(async (c) => {
      const messages = await c.db.query("commsMessages").collect();
      const notifications = await c.db.query("notifications").collect();
      const conversations = await c.db.query("commsConversations").collect();
      const convId = conversations[0]?._id;
      const threads = convId
        ? await c.db
            .query("commsThreads")
            .withIndex("by_conversation", (q) => q.eq("conversationId", convId))
            .collect()
        : [];
      return { messages, notifications, conversations, threads };
    });
    expect(rows.messages).toHaveLength(1);
    expect(rows.messages[0]).toMatchObject({
      content: `Booking created: ${title}.`,
      moderationStatus: "clean",
    });
    expect(rows.notifications.some((r) => r.payload.includes(title))).toBe(
      true,
    );
    expect(rows.conversations[0]?.title).toBe(`Booking: ${title}`);

    const threadId = rows.threads[0]?._id;
    if (!threadId) throw new Error("booking thread missing after clean retry");
    const listedForMember = await ctx.tHarley.query(
      api.comms.chat.listMessages,
      {
        organizationId: orgId,
        threadId,
      },
    );
    expect(
      listedForMember.find((r) => r.content === `Booking created: ${title}.`),
    ).toMatchObject({
      content: `Booking created: ${title}.`,
      moderationStatus: null,
    });
    const listedForStaff = await ctx.tMaker.query(api.comms.chat.listMessages, {
      organizationId: orgId,
      threadId,
    });
    expect(
      listedForStaff.find((r) => r.content === `Booking created: ${title}.`),
    ).toMatchObject({
      content: `Booking created: ${title}.`,
      moderationStatus: "clean",
    });
  });

  test("flagged booking payment.recorded leaks neither title nor payment reference", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Moderation Caps Payment Lab");
    const title = "PaymentFlaggedTitleXYZ";
    const reference = "FlaggedRefXYZ";
    const bookingId = await insertBooking(
      ctx,
      orgId,
      title,
      "flagged",
      "approved",
    );
    const paymentId = await ctx.t.run((c) =>
      c.db.insert("payments", {
        organizationId: orgId,
        bookingId,
        kind: "payment",
        amountCents: 500,
        mode: "cash",
        reference,
        status: "recorded",
        proofFileIds: [],
        recordedBy: ctx.makerId,
      }),
    );
    await insertDomainEvent(ctx, orgId, bookingId, "payment.recorded", {
      bookingId,
      paymentId,
    });

    expect(
      await ctx.t.action(internal.bookings.outbox.processDomainEvents, {}),
    ).toMatchObject({
      processed: 1,
      failed: 0,
      deadLettered: 0,
    });
    await expectNoLeak(ctx, [title, reference]);
    expect(await countRows(ctx)).toMatchObject({
      messages: 0,
      notifications: 0,
    });
  });
});

describe("postSystemMessage explicit moderation status", () => {
  test("explicit flagged status is stored and hidden; default remains clean for trusted content", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Moderation Caps System Lab");
    const { conversationId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      {
        organizationId,
        title: "System Lab",
        memberProfileIds: [ctx.harleyId],
      },
    );
    const { threadId } = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      {
        organizationId,
        conversationId,
        title: "Updates",
      },
    );
    const post = (
      content: string,
      idempotencyKey: string,
      moderationStatus?: "flagged",
    ) =>
      ctx.t
        .run((c) =>
          postSystemMessage(c, {
            organizationId,
            conversationId,
            threadId,
            content,
            idempotencyKey,
            ...(moderationStatus ? { moderationStatus } : {}),
          }),
        )
        .then((r) => r.messageId);

    const flaggedId = await post(
      "should stay hidden",
      "caps-flagged-system",
      "flagged",
    );
    const cleanId = await post("trusted static notice", "caps-clean-system");
    expect(
      (await ctx.t.run((c) => c.db.get("commsMessages", flaggedId)))
        ?.moderationStatus,
    ).toBe("flagged");
    expect(
      (await ctx.t.run((c) => c.db.get("commsMessages", cleanId)))
        ?.moderationStatus,
    ).toBe("clean");

    const listed = await ctx.tMaker.query(api.comms.chat.listMessages, {
      organizationId,
      threadId,
    });
    expect(listed.find((r) => r._id === flaggedId)).toMatchObject({
      content: "",
      moderationStatus: "flagged",
    });
    expect(listed.find((r) => r._id === cleanId)).toMatchObject({
      content: "trusted static notice",
      moderationStatus: "clean",
    });
  });
});

describe("chat member/list caps fail closed", () => {
  test("501 member rows make listConversationMembers throw instead of truncating at 200", async () => {
    const ctx = await setupUsers();
    const { organizationId, conversationId } = await seedCrowdedMembers(
      ctx,
      "Moderation Caps Members Lab",
      "Crowded",
    );
    await expect(
      ctx.tMaker.query(api.comms.chat.listConversationMembers, {
        organizationId,
        conversationId,
      }),
    ).rejects.toThrow(/exceeds the maximum of 500/);
  });

  test("501 membership rows make listConversations fail closed instead of omitting conversations", async () => {
    const ctx = await setupUsers();
    const { organizationId } = await seedCrowdedMembers(
      ctx,
      "Moderation Caps List Lab",
      "Many memberships",
    );
    await expect(
      ctx.tHarley.query(api.comms.chat.listConversations, { organizationId }),
    ).rejects.toThrow(/exceeds the maximum of 500/);
  });
});

describe("entity conversation sync paginates past 500", () => {
  test("stale member #501 is deleted and archived thread #501 is unarchived by sync", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Moderation Caps Sync Lab");
    const bookingId = await insertBooking(
      ctx,
      organizationId,
      "Sync booking",
      "clean",
    );
    const seeded = await ctx.t.run(async (c) => {
      const { conversationId, threadIds } = await seedLinkedConv(
        c,
        organizationId,
        bookingId,
        "Old Sync Conv",
        true,
      );
      for (let i = 0; i < 500; i++) {
        await c.db.insert("commsMembers", {
          organizationId,
          conversationId,
          userProfileId: ctx.harleyId,
        });
      }
      const staleMemberId = await c.db.insert("commsMembers", {
        organizationId,
        conversationId,
        userProfileId: ctx.makerId,
      });
      const result = await ensureEntityConversation(c, {
        organizationId,
        linkedType: "booking",
        linkedId: String(bookingId),
        title: "Synced Conv",
        memberProfileIds: [ctx.harleyId],
      });
      return { conversationId, staleMemberId, threadIds, result };
    });

    expect(seeded.result.conversationId).toBe(seeded.conversationId);
    expect(seeded.result.threadId).toBe(seeded.threadIds[0]);
    const after = await ctx.t.run(async (c) => ({
      conversation: await c.db.get("commsConversations", seeded.conversationId),
      staleMember: await c.db.get("commsMembers", seeded.staleMemberId),
      members: await c.db
        .query("commsMembers")
        .withIndex("by_conversation_user", (q) =>
          q.eq("conversationId", seeded.conversationId),
        )
        .collect(),
      thread501: await c.db.get(
        "commsThreads",
        seeded.threadIds[500] as Id<"commsThreads">,
      ),
    }));
    expect(after.conversation?.archived).toBe(false);
    expect(after.staleMember).toBeNull();
    expect(after.members).toHaveLength(500);
    expect(after.members.every((r) => r.userProfileId === ctx.harleyId)).toBe(
      true,
    );
    expect(after.thread501?.archived).toBe(false);
  });

  test("archiveConversationForBooking archives thread #501", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Moderation Caps Archive Lab");
    const bookingId = await insertBooking(
      ctx,
      organizationId,
      "Archive booking",
      "clean",
      "cancelled",
    );
    const { conversationId, threadIds } = await ctx.t.run((c) =>
      seedLinkedConv(c, organizationId, bookingId, "Archive Conv", false),
    );

    expect(
      await ctx.t.mutation(internal.comms.chat.archiveConversationForBooking, {
        bookingId,
      }),
    ).toEqual({
      archived: true,
      threadsArchived: 501,
    });
    const after = await ctx.t.run(async (c) => ({
      conversation: await c.db.get("commsConversations", conversationId),
      thread501: await c.db.get(
        "commsThreads",
        threadIds[500] as Id<"commsThreads">,
      ),
      thread501Messages: await c.db
        .query("commsMessages")
        .withIndex("by_thread", (q) =>
          q.eq("threadId", threadIds[500] as Id<"commsThreads">),
        )
        .collect(),
    }));
    expect(after.conversation?.archived).toBe(true);
    expect(after.thread501?.archived).toBe(true);
    expect(after.thread501Messages).toHaveLength(1);
    expect(after.thread501Messages[0]).toMatchObject({
      content: "This thread has been archived.",
      moderationStatus: "clean",
    });
  });
});
