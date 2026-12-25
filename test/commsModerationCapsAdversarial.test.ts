// Adversarial regression suite for booking-derived moderation gating and
// chat member/list caps:
// - flagged/failed bookings emit no system messages, conversation titles,
//   emails, or reminder contexts containing the user-derived title/reference;
// - pending bookings defer booking-derived effects via retryable outbox
//   failure (no dead-letter on first attempt) and emit exactly once after the
//   booking flips to clean;
// - postSystemMessage stores an explicit moderationStatus verbatim and only
//   defaults to clean for trusted static system content;
// - member/list scans fail closed above the 500-row caps instead of silently
//   truncating, while entity-conversation sync paginates past 500 (bounded
//   at 10000) so stale members/archived threads beyond the first page are
//   still reconciled.

import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  ensureEntityConversation,
  postSystemMessage,
} from "../convex/comms/chat";
import { resolveTestSubject, setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

type BookingModeration = "pending" | "clean" | "flagged" | "failed";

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

async function setupLab(ctx: Ctx, name: string) {
  const organizationId = await createOrg(ctx, name);
  const harleyId = await profileIdBySubject(ctx.t, "1");
  await ensureMembership(ctx, organizationId, harleyId);
  return { organizationId, harleyId };
}

async function insertBooking(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    participantProfileId: Id<"userProfile">;
    title: string;
    moderationStatus: BookingModeration;
    status?: DocStatus;
  },
): Promise<Id<"bookings">> {
  return ctx.t.run((c) =>
    c.db.insert("bookings", {
      organizationId: args.organizationId,
      kind: "service_job",
      participantProfileId: args.participantProfileId,
      title: args.title,
      description: "",
      notes: "",
      status: args.status ?? "pending",
      totalCents: 1000,
      totalPaidCents: 0,
      stockAllocated: false,
      moderationStatus: args.moderationStatus,
      createdAt: Date.now(),
    }),
  );
}

type DocStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "completed"
  | "cancelled"
  | "paid"
  | "claimed";

async function insertDomainEvent(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
    eventType: string;
    payload: Record<string, unknown>;
  },
): Promise<Id<"domainEvents">> {
  return ctx.t.run((c) =>
    c.db.insert("domainEvents", {
      organizationId: args.organizationId,
      aggregateType: "booking",
      aggregateId: args.bookingId,
      eventType: args.eventType,
      payload: JSON.stringify(args.payload),
      consumedAt: 0,
      attempts: 0,
      nextAttemptAt: 0,
    }),
  );
}

/** Assert no message/notification/conversation row contains any secret. */
async function expectNoLeak(ctx: Ctx, secrets: string[]): Promise<void> {
  const rows = await ctx.t.run(async (c) => ({
    messages: await c.db.query("commsMessages").collect(),
    notifications: await c.db.query("notifications").collect(),
    conversations: await c.db.query("commsConversations").collect(),
    reminders: await c.db.query("reminders").collect(),
  }));
  for (const secret of secrets) {
    expect(
      rows.messages.some((row) => row.content.includes(secret)),
      `system message leaked ${secret}`,
    ).toBe(false);
    expect(
      rows.notifications.some(
        (row) =>
          row.payload.includes(secret) ||
          row.subject.includes(secret) ||
          row.body.includes(secret),
      ),
      `notification leaked ${secret}`,
    ).toBe(false);
    expect(
      rows.conversations.some((row) => row.title.includes(secret)),
      `conversation title leaked ${secret}`,
    ).toBe(false);
    expect(
      rows.reminders.some((row) => row.context.includes(secret)),
      `reminder leaked ${secret}`,
    ).toBe(false);
  }
}

describe("booking-derived moderation gating (outbox effects)", () => {
  test("flagged booking.created emits no system message, conversation, or email with the title", async () => {
    const ctx = await setupUsers();
    const { organizationId, harleyId } = await setupLab(
      ctx,
      "Moderation Caps Flagged Lab",
    );
    const flaggedTitle = "FlaggedTitleXYZ";
    const failedTitle = "FailedTitleXYZ";
    const flaggedBookingId = await insertBooking(ctx, {
      organizationId,
      participantProfileId: harleyId,
      title: flaggedTitle,
      moderationStatus: "flagged",
    });
    const failedBookingId = await insertBooking(ctx, {
      organizationId,
      participantProfileId: harleyId,
      title: failedTitle,
      moderationStatus: "failed",
    });
    for (const bookingId of [flaggedBookingId, failedBookingId]) {
      await insertDomainEvent(ctx, {
        organizationId,
        bookingId,
        eventType: "booking.created",
        payload: { bookingId },
      });
    }

    const processed = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(processed).toMatchObject({
      processed: 2,
      failed: 0,
      deadLettered: 0,
    });
    await expectNoLeak(ctx, [flaggedTitle, failedTitle]);
    const counts = await ctx.t.run(async (c) => ({
      messages: (await c.db.query("commsMessages").collect()).length,
      notifications: (await c.db.query("notifications").collect()).length,
      conversations: (await c.db.query("commsConversations").collect()).length,
    }));
    expect(counts).toEqual({ messages: 0, notifications: 0, conversations: 0 });
  });

  test("pending booking.created retries without leaking, then emits visibly once clean", async () => {
    const ctx = await setupUsers();
    const { organizationId, harleyId } = await setupLab(
      ctx,
      "Moderation Caps Pending Lab",
    );
    const title = "PendingTitleABC";
    const bookingId = await insertBooking(ctx, {
      organizationId,
      participantProfileId: harleyId,
      title,
      moderationStatus: "pending",
    });
    const eventId = await insertDomainEvent(ctx, {
      organizationId,
      bookingId,
      eventType: "booking.created",
      payload: { bookingId },
    });

    const first = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(first).toMatchObject({ processed: 0, failed: 1, deadLettered: 0 });
    const afterFirst = await ctx.t.run((c) =>
      c.db.get("domainEvents", eventId),
    );
    expect(afterFirst).toMatchObject({ attempts: 1, consumedAt: 0 });
    expect(afterFirst?.deadLetteredAt).toBeUndefined();
    expect(afterFirst?.lastError).toMatch(/moderation pending/);
    await expectNoLeak(ctx, [title]);

    // Moderation resolves clean; retry at the event's backoff time emits.
    await ctx.t.run((c) =>
      c.db.patch("bookings", bookingId, { moderationStatus: "clean" }),
    );
    const retryAt = afterFirst?.nextAttemptAt ?? Date.now();
    expect(retryAt).toBeGreaterThan(0);
    const second = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      { now: retryAt },
    );
    expect(second).toMatchObject({ processed: 1, failed: 0, deadLettered: 0 });

    const rows = await ctx.t.run(async (c) => {
      const messages = await c.db.query("commsMessages").collect();
      const notifications = await c.db.query("notifications").collect();
      const conversations = await c.db.query("commsConversations").collect();
      const firstConversation = conversations[0];
      const threads = firstConversation
        ? await c.db
            .query("commsThreads")
            .withIndex("by_conversation", (q) =>
              q.eq("conversationId", firstConversation._id),
            )
            .collect()
        : [];
      return { messages, notifications, conversations, threads };
    });
    expect(rows.messages).toHaveLength(1);
    expect(rows.messages[0]).toMatchObject({
      content: `Booking created: ${title}.`,
      moderationStatus: "clean",
    });
    expect(rows.notifications.some((row) => row.payload.includes(title))).toBe(
      true,
    );
    expect(rows.conversations[0]?.title).toBe(`Booking: ${title}`);

    // The clean system message is visible through the DTO gate.
    const threadId = rows.threads[0]?._id;
    if (!threadId) throw new Error("booking thread missing after clean retry");
    const listed = await ctx.tHarley.query(api.comms.chat.listMessages, {
      organizationId,
      threadId,
    });
    expect(
      listed.find((row) => row.content === `Booking created: ${title}.`),
    ).toMatchObject({
      moderationStatus: "clean",
    });
  });

  test("flagged booking payment.recorded leaks neither title nor payment reference", async () => {
    const ctx = await setupUsers();
    const { organizationId, harleyId } = await setupLab(
      ctx,
      "Moderation Caps Payment Lab",
    );
    const title = "PaymentFlaggedTitleXYZ";
    const reference = "FlaggedRefXYZ";
    const bookingId = await insertBooking(ctx, {
      organizationId,
      participantProfileId: harleyId,
      title,
      moderationStatus: "flagged",
      status: "approved",
    });
    const paymentId = await ctx.t.run((c) =>
      c.db.insert("payments", {
        organizationId,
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
    await insertDomainEvent(ctx, {
      organizationId,
      bookingId,
      eventType: "payment.recorded",
      payload: { bookingId, paymentId },
    });

    const processed = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(processed).toMatchObject({
      processed: 1,
      failed: 0,
      deadLettered: 0,
    });
    await expectNoLeak(ctx, [title, reference]);
    const counts = await ctx.t.run(async (c) => ({
      messages: (await c.db.query("commsMessages").collect()).length,
      notifications: (await c.db.query("notifications").collect()).length,
    }));
    expect(counts).toEqual({ messages: 0, notifications: 0 });
  });
});

describe("postSystemMessage explicit moderation status", () => {
  test("explicit flagged status is stored and hidden; default remains clean for trusted content", async () => {
    const ctx = await setupUsers();
    const { organizationId, harleyId } = await setupLab(
      ctx,
      "Moderation Caps System Lab",
    );
    const { conversationId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      { organizationId, title: "System Lab", memberProfileIds: [harleyId] },
    );
    const { threadId } = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      { organizationId, conversationId, title: "Updates" },
    );

    const flaggedId = await ctx.t.run((c) =>
      postSystemMessage(c, {
        organizationId,
        conversationId,
        threadId,
        content: "should stay hidden",
        idempotencyKey: "caps-flagged-system",
        moderationStatus: "flagged",
      }).then((result) => result.messageId),
    );
    const flaggedRow = await ctx.t.run((c) =>
      c.db.get("commsMessages", flaggedId),
    );
    expect(flaggedRow?.moderationStatus).toBe("flagged");

    const cleanId = await ctx.t.run((c) =>
      postSystemMessage(c, {
        organizationId,
        conversationId,
        threadId,
        content: "trusted static notice",
        idempotencyKey: "caps-clean-system",
      }).then((result) => result.messageId),
    );
    const cleanRow = await ctx.t.run((c) => c.db.get("commsMessages", cleanId));
    expect(cleanRow?.moderationStatus).toBe("clean");

    const listed = await ctx.tMaker.query(api.comms.chat.listMessages, {
      organizationId,
      threadId,
    });
    expect(listed.find((row) => row._id === flaggedId)).toMatchObject({
      content: "",
      moderationStatus: "flagged",
    });
    expect(listed.find((row) => row._id === cleanId)).toMatchObject({
      content: "trusted static notice",
      moderationStatus: "clean",
    });
  });
});

describe("chat member/list caps fail closed", () => {
  test("501 member rows make listConversationMembers throw instead of truncating at 200", async () => {
    const ctx = await setupUsers();
    const { organizationId, harleyId } = await setupLab(
      ctx,
      "Moderation Caps Members Lab",
    );
    const { conversationId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      { organizationId, title: "Crowded", memberProfileIds: [harleyId] },
    );
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 501; i++) {
        await c.db.insert("commsMembers", {
          organizationId,
          conversationId,
          userProfileId: harleyId,
        });
      }
    });
    await expect(
      ctx.tMaker.query(api.comms.chat.listConversationMembers, {
        organizationId,
        conversationId,
      }),
    ).rejects.toThrow(/exceeds the maximum of 500/);
  });

  test("501 membership rows make listConversations fail closed instead of omitting conversations", async () => {
    const ctx = await setupUsers();
    const { organizationId, harleyId } = await setupLab(
      ctx,
      "Moderation Caps List Lab",
    );
    const { conversationId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      {
        organizationId,
        title: "Many memberships",
        memberProfileIds: [harleyId],
      },
    );
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 501; i++) {
        await c.db.insert("commsMembers", {
          organizationId,
          conversationId,
          userProfileId: harleyId,
        });
      }
    });
    await expect(
      ctx.tHarley.query(api.comms.chat.listConversations, { organizationId }),
    ).rejects.toThrow(/exceeds the maximum of 500/);
  });
});

describe("entity conversation sync paginates past 500", () => {
  test("stale member #501 is deleted and archived thread #501 is unarchived by sync", async () => {
    const ctx = await setupUsers();
    const { organizationId, harleyId } = await setupLab(
      ctx,
      "Moderation Caps Sync Lab",
    );
    const bookingId = await insertBooking(ctx, {
      organizationId,
      participantProfileId: harleyId,
      title: "Sync booking",
      moderationStatus: "clean",
    });
    const seeded = await ctx.t.run(async (c) => {
      const conversationSeedId = await c.db.insert("commsConversations", {
        organizationId,
        title: "Old Sync Conv",
        kind: "linked",
        visibility: "private",
        linkedType: "booking",
        linkedId: String(bookingId),
        archived: true,
      });
      // 500 desired-member rows first, then one stale (maker) row at #501.
      for (let i = 0; i < 500; i++) {
        await c.db.insert("commsMembers", {
          organizationId,
          conversationId: conversationSeedId,
          userProfileId: harleyId,
        });
      }
      const staleMemberId = await c.db.insert("commsMembers", {
        organizationId,
        conversationId: conversationSeedId,
        userProfileId: ctx.makerId,
      });
      const threadIds: Array<Id<"commsThreads">> = [];
      for (let i = 0; i < 501; i++) {
        threadIds.push(
          await c.db.insert("commsThreads", {
            organizationId,
            conversationId: conversationSeedId,
            title: `T${i}`,
            archived: true,
            messageCount: 0,
          }),
        );
      }
      const result = await ensureEntityConversation(c, {
        organizationId,
        linkedType: "booking",
        linkedId: String(bookingId),
        title: "Synced Conv",
        memberProfileIds: [harleyId],
      });
      return { conversationSeedId, staleMemberId, threadIds, result };
    });

    expect(seeded.result.conversationId).toBe(seeded.conversationSeedId);
    expect(seeded.result.threadId).toBe(seeded.threadIds[0]);
    const after = await ctx.t.run(async (c) => ({
      conversation: await c.db.get(
        "commsConversations",
        seeded.conversationSeedId,
      ),
      staleMember: await c.db.get("commsMembers", seeded.staleMemberId),
      members: await c.db
        .query("commsMembers")
        .withIndex("by_conversation_user", (q) =>
          q.eq("conversationId", seeded.conversationSeedId),
        )
        .collect(),
      thread501: await c.db.get(
        "commsThreads",
        seeded.threadIds[500] as Id<"commsThreads">,
      ),
    }));
    expect(after.conversation?.archived).toBe(false);
    expect(after.staleMember).toBeNull();
    expect(after.members.length).toBe(500);
    expect(after.members.every((row) => row.userProfileId === harleyId)).toBe(
      true,
    );
    expect(after.thread501?.archived).toBe(false);
  });

  test("archiveConversationForBooking archives thread #501", async () => {
    const ctx = await setupUsers();
    const { organizationId, harleyId } = await setupLab(
      ctx,
      "Moderation Caps Archive Lab",
    );
    const bookingId = await insertBooking(ctx, {
      organizationId,
      participantProfileId: harleyId,
      title: "Archive booking",
      moderationStatus: "clean",
      status: "cancelled",
    });
    const seeded = await ctx.t.run(async (c) => {
      const conversationSeedId = await c.db.insert("commsConversations", {
        organizationId,
        title: "Archive Conv",
        kind: "linked",
        visibility: "private",
        linkedType: "booking",
        linkedId: String(bookingId),
        archived: false,
      });
      const threadIds: Array<Id<"commsThreads">> = [];
      for (let i = 0; i < 501; i++) {
        threadIds.push(
          await c.db.insert("commsThreads", {
            organizationId,
            conversationId: conversationSeedId,
            title: `T${i}`,
            archived: false,
            messageCount: 0,
          }),
        );
      }
      return { conversationSeedId, threadIds };
    });

    const result = await ctx.t.mutation(
      internal.comms.chat.archiveConversationForBooking,
      { bookingId },
    );
    expect(result).toEqual({ archived: true, threadsArchived: 501 });
    const after = await ctx.t.run(async (c) => ({
      conversation: await c.db.get(
        "commsConversations",
        seeded.conversationSeedId,
      ),
      thread501: await c.db.get(
        "commsThreads",
        seeded.threadIds[500] as Id<"commsThreads">,
      ),
      thread501Messages: await c.db
        .query("commsMessages")
        .withIndex("by_thread", (q) =>
          q.eq("threadId", seeded.threadIds[500] as Id<"commsThreads">),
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
