import { afterEach, describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import {
  flushScheduledFunctions,
  resolveTestSubject,
  setupUsers,
} from "./helper";
import {
  disableUnmoderatedTextForTests,
  enableUnmoderatedTextForTests,
  isUnmoderatedTextForTestsEnabled,
} from "./testEnv";

const HOUR = 3_600_000;
const DAY = 86_400_000;

function nextMonday9am(offsetMinutes = 480): number {
  const today = startOfDayWithOffset(Date.now(), offsetMinutes);
  const dow = weekdayWithOffset(today, offsetMinutes);
  const diff = (1 - dow + 7) % 7;
  let candidate = today + diff * DAY + 9 * HOUR;
  if (candidate <= Date.now()) candidate += 7 * DAY;
  return candidate;
}

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function createExtraUser(
  ctx: Ctx,
  userId: string,
  name: string,
  email: string,
) {
  const id = await ctx.t.run(async (c) =>
    c.db.insert("userProfile", {
      userId,
      name,
      email,
      privileges: [],
      platformAdmin: false,
      accountStatus: "active",
    }),
  );
  return { id, t: ctx.t.withIdentity({ subject: userId, name }) };
}

async function createOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function inviteMember(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  email: string,
  role: "member" | "staff",
  _accepter:
    | Ctx["tHarley"]
    | Ctx["tAera"]
    | Ctx["tMaker"]
    | ReturnType<Ctx["t"]["withIdentity"]>,
) {
  // Fixture membership: chat tests exercise comms/chat lifecycle, not Better
  // Auth invitation acceptance.
  await ctx.t.run(async (c) => {
    const profiles = await c.db.query("userProfile").collect();
    const profile = profiles.find(
      (p) => p.email.trim().toLowerCase() === email.trim().toLowerCase(),
    );
    if (!profile) throw new Error(`profile missing for ${email}`);
    const existing = await c.db
      .query("memberships")
      .withIndex("by_org_user", (q) =>
        q.eq("organizationId", organizationId).eq("userProfileId", profile._id),
      )
      .first();
    if (existing) return;
    await c.db.insert("memberships", {
      organizationId,
      userProfileId: profile._id,
      role,
      status: "active",
    });
  });
}

async function insertCleanFile(
  t: Ctx["t"],
  uploaderId: Id<"userProfile">,
  name: string,
  organizationId?: Id<"organizations">,
  moderationStatus: "clean" | "pending" | "flagged" = "clean",
): Promise<{ fileId: Id<"fileRecords">; storageId: Id<"_storage"> }> {
  return await t.run(async (ctx) => {
    const storageId = await ctx.storage.store(
      new Blob([name], { type: "image/png" }),
    );
    const fileId = await ctx.db.insert("fileRecords", {
      ...(organizationId ? { organizationId } : {}),
      storageId,
      originalName: name,
      mimeType: "image/png",
      status: moderationStatus === "flagged" ? "flagged" : "pending",
      moderationStatus,
      uploadedBy: uploaderId,
    });
    return { fileId, storageId };
  });
}

async function auditActions(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
): Promise<Array<{ action: string; details?: string }>> {
  return t.run(async (ctx) => {
    const rows = await ctx.db
      .query("auditEvents")
      .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
      .collect();
    return rows.map((row) => ({ action: row.action, details: row.details }));
  });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("Phase 7.2 comms chat gaps", () => {
  afterEach(() => {
    if (isUnmoderatedTextForTestsEnabled()) disableUnmoderatedTextForTests();
  });

  test("conversation nested threads/bookingId/unread ordering, member/addable DTOs, title updates, presence", async () => {
    // This unrelated chat test creates an event booking, which needs benign
    // text visible; message-moderation assertions stay fail-closed.
    enableUnmoderatedTextForTests();
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Chat Gap Lab");
    const harleyId = await ctx.t.run(async (c) => {
      const p = await c.db
        .query("userProfile")
        .withIndex("by_userId", (q) =>
          q.eq("userId", resolveTestSubject(ctx.t, "1")),
        )
        .first();
      if (!p) throw new Error("harley missing");
      return p._id;
    });
    await inviteMember(
      ctx,
      organizationId,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );
    const dana = await createExtraUser(
      ctx,
      "dana-chat",
      "Dana Chat",
      "delivered+danachat@resend.dev",
    );
    const eve = await createExtraUser(
      ctx,
      "eve-chat",
      "Eve Chat",
      "delivered+evechat@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+danachat@resend.dev",
      "member",
      dana.t,
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+evechat@resend.dev",
      "member",
      eve.t,
    );

    // Profile picture clean file resolves in presence/member DTOs.
    const pic = await insertCleanFile(
      ctx.t,
      harleyId,
      "pfp.png",
      organizationId,
    );
    await ctx.tHarley.mutation(api.identity.profiles.updateMyProfile, {
      profilePic: pic.storageId,
    });

    const { conversationId: supportId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      {
        organizationId,
        title: "Support",
        memberProfileIds: [harleyId, dana.id],
      },
    );
    const { threadId: generalId } = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      { organizationId, conversationId: supportId, title: "General" },
    );
    const { threadId: billingId } = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      { organizationId, conversationId: supportId, title: "Billing" },
    );
    await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId: supportId,
      threadId: generalId,
      content: "Hello general",
    });
    await sleep(3);
    await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId: supportId,
      threadId: billingId,
      content: "Hello billing",
    });
    await sleep(3);
    const { conversationId: secondId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      {
        organizationId,
        title: "Second Space",
        memberProfileIds: [harleyId],
      },
    );
    const { threadId: secondThreadId } = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      { organizationId, conversationId: secondId, title: "Updates" },
    );
    await sleep(3);
    await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId: secondId,
      threadId: secondThreadId,
      content: "Latest message",
    });

    // Booking-linked conversation carries bookingId + linked metadata.
    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Chat Book", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "ticket",
      kind: "flat",
      amountCents: 10_000,
    });
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Chat Event",
        slug: "chat-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
      },
    );
    const start = nextMonday9am();
    const booking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        title: "Chat Booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});

    const harleyConversations = await ctx.tHarley.query(
      api.comms.chat.listConversations,
      { organizationId },
    );
    expect(harleyConversations.some((c) => c._id === supportId)).toBe(true);
    expect(harleyConversations.some((c) => c._id === secondId)).toBe(true);
    expect(harleyConversations).toHaveLength(3);
    expect(
      harleyConversations.findIndex((c) => c._id === secondId),
    ).toBeLessThan(harleyConversations.findIndex((c) => c._id === supportId));
    for (let i = 1; i < harleyConversations.length; i++) {
      const prev = harleyConversations[i - 1];
      const cur = harleyConversations[i];
      if (!prev || !cur) continue;
      expect((prev.lastMessageAt ?? 0) >= (cur.lastMessageAt ?? 0)).toBe(true);
    }
    const support = harleyConversations.find((c) => c._id === supportId);
    if (!support) throw new Error("support conversation missing");
    expect(support).toMatchObject({
      conversationId: supportId,
      title: "Support",
      kind: "channel",
      visibility: "private",
      archived: false,
      isMember: true,
      linkedType: null,
      linkedId: null,
      bookingId: null,
      unreadCount: 2,
    });
    expect(support.threads.map((t) => t.title)).toEqual(["Billing", "General"]);
    expect(support.threads[0]).toMatchObject({
      conversationId: supportId,
      archived: false,
      messageCount: 1,
      unreadCount: 1,
      linkedType: null,
      linkedId: null,
      bookingId: null,
    });
    expect(support.threads[0]?.lastMessageAt).toBeTypeOf("number");
    const bookingConversation = harleyConversations.find(
      (c) => c.bookingId === booking.bookingId,
    );
    if (!bookingConversation) throw new Error("booking conversation missing");
    expect(bookingConversation).toMatchObject({
      linkedType: "booking",
      linkedId: String(booking.bookingId),
      bookingId: booking.bookingId,
      isMember: true,
      visibility: "private",
    });
    expect(bookingConversation.threads[0]).toMatchObject({
      linkedType: "booking",
      linkedId: String(booking.bookingId),
      bookingId: booking.bookingId,
    });
    expect(
      await ctx.tHarley.query(api.comms.chat.getThreadStatus, {
        organizationId,
        threadId: generalId,
      }),
    ).toBeNull();

    // Own messages are marked read; unread cursor updates per thread.
    const firstRead = await ctx.tHarley.mutation(
      api.comms.chat.markThreadRead,
      {
        organizationId,
        threadId: generalId,
      },
    );
    expect(firstRead.lastReadMessageCount).toBe(1);
    const afterRead = await ctx.tHarley.query(
      api.comms.chat.listConversations,
      { organizationId },
    );
    const supportAfterRead = afterRead.find((c) => c._id === supportId);
    expect(
      supportAfterRead?.threads.find((t) => t._id === generalId)?.unreadCount,
    ).toBe(0);
    expect(supportAfterRead?.unreadCount).toBe(1);

    // listConversationMembers: richer DTO, email staff-only, active members.
    const memberView = await ctx.tHarley.query(
      api.comms.chat.listConversationMembers,
      { organizationId, conversationId: supportId },
    );
    expect(memberView).toHaveLength(3);
    const harleyMember = memberView.find((m) => m.userProfileId === harleyId);
    expect(harleyMember).toMatchObject({
      _id: harleyId,
      userProfileId: harleyId,
      name: "Harley",
      role: "client",
      orgRole: "member",
      profilePicUrl: expect.any(String),
    });
    expect(harleyMember).not.toHaveProperty("email");
    const makerMember = memberView.find((m) => m.userProfileId === ctx.makerId);
    expect(makerMember).toMatchObject({
      name: "Maker",
      role: "admin",
      orgRole: "owner",
    });
    expect(makerMember).not.toHaveProperty("email");
    const staffMemberView = await ctx.tMaker.query(
      api.comms.chat.listConversationMembers,
      { organizationId, conversationId: supportId },
    );
    expect(
      staffMemberView.find((m) => m.userProfileId === harleyId)?.email,
    ).toBe("delivered+harley@resend.dev");
    await expect(
      eve.t.query(api.comms.chat.listConversationMembers, {
        organizationId,
        conversationId: supportId,
      }),
    ).rejects.toThrow(/not-a-room-member/);

    // listAddableMembers: management authz, search, limit, activity.
    const { conversationId: harleyChannelId } = await ctx.tHarley.mutation(
      api.comms.chat.createConversation,
      { organizationId, title: "Harley Channel" },
    );
    await expect(
      dana.t.query(api.comms.chat.listAddableMembers, {
        organizationId,
        conversationId: supportId,
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      eve.t.query(api.comms.chat.listAddableMembers, {
        organizationId,
        conversationId: harleyChannelId,
      }),
    ).rejects.toThrow(/not-a-room-member/);
    await expect(
      eve.t.query(api.comms.chat.listAddableMembers, {
        organizationId,
        conversationId: supportId,
      }),
    ).rejects.toThrow(/not-a-room-member/);
    const addableByCreator = await ctx.tHarley.query(
      api.comms.chat.listAddableMembers,
      { organizationId, conversationId: harleyChannelId },
    );
    expect(addableByCreator.map((m) => m.name)).toEqual([
      "Dana Chat",
      "Eve Chat",
      "Maker",
    ]);
    for (const entry of addableByCreator) {
      expect(Object.keys(entry).sort()).toEqual(
        [
          "_id",
          "name",
          "orgRole",
          "profilePicUrl",
          "role",
          "userProfileId",
        ].sort(),
      );
    }
    expect(addableByCreator[0]).toMatchObject({
      userProfileId: dana.id,
      role: "client",
      orgRole: "member",
    });
    const addableStaff = await ctx.tMaker.query(
      api.comms.chat.listAddableMembers,
      {
        organizationId,
        conversationId: harleyChannelId,
        search: "danachat@resend.dev",
      },
    );
    expect(addableStaff.map((m) => m.name)).toEqual(["Dana Chat"]);
    expect(addableStaff[0]?.email).toBe("delivered+danachat@resend.dev");
    // Non-staff search cannot match emails.
    const memberEmailSearch = await ctx.tHarley.query(
      api.comms.chat.listAddableMembers,
      {
        organizationId,
        conversationId: harleyChannelId,
        search: "danachat@resend.dev",
      },
    );
    expect(memberEmailSearch).toEqual([]);
    const addableByName = await ctx.tHarley.query(
      api.comms.chat.listAddableMembers,
      {
        organizationId,
        conversationId: harleyChannelId,
        search: "eve",
        limit: 1,
      },
    );
    expect(addableByName.map((m) => m.name)).toEqual(["Eve Chat"]);
    for (const badLimit of [0, 201, 1.5]) {
      await expect(
        ctx.tHarley.query(api.comms.chat.listAddableMembers, {
          organizationId,
          conversationId: harleyChannelId,
          limit: badLimit,
        }),
      ).rejects.toThrow(/limit/);
    }
    await ctx.tHarley.mutation(api.comms.chat.addConversationMember, {
      organizationId,
      conversationId: harleyChannelId,
      userProfileId: dana.id,
    });
    expect(
      (
        await ctx.tHarley.query(api.comms.chat.listAddableMembers, {
          organizationId,
          conversationId: harleyChannelId,
        })
      ).map((m) => m.name),
    ).toEqual(["Eve Chat", "Maker"]);
    // Suspended org membership is excluded from addable list.
    const members = await ctx.tMaker.query(
      api.identity.memberships.listMembers,
      { organizationId },
    );
    const eveMembership = members.find((m) => m.userProfileId === eve.id);
    if (!eveMembership) throw new Error("eve membership missing");
    await ctx.tMaker.mutation(api.identity.memberships.suspendMember, {
      organizationId,
      membershipId: eveMembership.membershipId,
    });
    expect(
      (
        await ctx.tHarley.query(api.comms.chat.listAddableMembers, {
          organizationId,
          conversationId: harleyChannelId,
        })
      ).map((m) => m.name),
    ).toEqual(["Maker"]);
    await ctx.tMaker.mutation(api.identity.memberships.unsuspendMember, {
      organizationId,
      membershipId: eveMembership.membershipId,
    });

    // updateConversationTitle authz/validation/audit.
    await expect(
      ctx.tHarley.mutation(api.comms.chat.updateConversationTitle, {
        organizationId,
        conversationId: supportId,
        title: "Not mine",
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      dana.t.mutation(api.comms.chat.updateConversationTitle, {
        organizationId,
        conversationId: harleyChannelId,
        title: "Not mine",
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      eve.t.mutation(api.comms.chat.updateConversationTitle, {
        organizationId,
        conversationId: harleyChannelId,
        title: "Nope",
      }),
    ).rejects.toThrow(/not-a-room-member/);
    await expect(
      ctx.tHarley.mutation(api.comms.chat.updateConversationTitle, {
        organizationId,
        conversationId: harleyChannelId,
        title: "   ",
      }),
    ).rejects.toThrow(/must not be empty/);
    await expect(
      ctx.tHarley.mutation(api.comms.chat.updateConversationTitle, {
        organizationId,
        conversationId: harleyChannelId,
        title: "x".repeat(201),
      }),
    ).rejects.toThrow(/at most 200/);
    const renamed = await ctx.tHarley.mutation(
      api.comms.chat.updateConversationTitle,
      {
        organizationId,
        conversationId: harleyChannelId,
        title: "  Renamed Channel  ",
      },
    );
    expect(renamed).toEqual({
      conversationId: harleyChannelId,
      title: "Renamed Channel",
    });
    const staffRenamed = await ctx.tMaker.mutation(
      api.comms.chat.updateConversationTitle,
      {
        organizationId,
        conversationId: supportId,
        title: "Support Renamed",
      },
    );
    expect(staffRenamed.title).toBe("Support Renamed");
    const audits = await auditActions(ctx.t, organizationId);
    expect(
      audits.some(
        (a) =>
          a.action === "conversation.titleUpdated" &&
          a.details === "Renamed Channel",
      ),
    ).toBe(true);
    expect(
      audits.some(
        (a) =>
          a.action === "conversation.titleUpdated" &&
          a.details === "Support Renamed",
      ),
    ).toBe(true);

    // Presence includes profilePicUrl and skips expired/outsiders.
    await ctx.tHarley.mutation(api.comms.presence.heartbeat, {
      organizationId,
      conversationId: supportId,
    });
    const presence = await ctx.tMaker.query(api.comms.presence.listPresence, {
      organizationId,
      conversationId: supportId,
    });
    expect(presence).toHaveLength(1);
    expect(presence[0]).toMatchObject({
      userProfileId: harleyId,
      name: "Harley",
      profilePicUrl: expect.any(String),
    });
    expect(presence[0]).not.toHaveProperty("email");
    expect(JSON.stringify(presence)).not.toMatch(/storageId/i);
    expect(JSON.stringify(presence)).not.toContain(pic.storageId);
    await flushScheduledFunctions(ctx.t);
  });

  test("messages pagination newest-first, attachments claim/resolve, flagged hiding, idempotency/empty validation", async () => {
    enableUnmoderatedTextForTests();
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Paging Chat Lab");
    const harleyId = await ctx.t.run(async (c) => {
      const p = await c.db
        .query("userProfile")
        .withIndex("by_userId", (q) =>
          q.eq("userId", resolveTestSubject(ctx.t, "1")),
        )
        .first();
      if (!p) throw new Error("harley missing");
      return p._id;
    });
    await inviteMember(
      ctx,
      organizationId,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );
    const eve = await createExtraUser(
      ctx,
      "eve-paging",
      "Eve Paging",
      "delivered+evepaging@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+evepaging@resend.dev",
      "member",
      eve.t,
    );

    const { conversationId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      {
        organizationId,
        title: "Paging",
        memberProfileIds: [harleyId],
      },
    );
    const { threadId } = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      {
        organizationId,
        conversationId,
        title: "History",
      },
    );

    const f1 = await insertCleanFile(
      ctx.t,
      ctx.makerId,
      "one.png",
      organizationId,
    );
    const f2 = await insertCleanFile(
      ctx.t,
      ctx.makerId,
      "two.png",
      organizationId,
    );
    const f3 = await insertCleanFile(
      ctx.t,
      ctx.makerId,
      "three.png",
      organizationId,
    );
    const pending = await insertCleanFile(
      ctx.t,
      ctx.makerId,
      "pending.png",
      organizationId,
      "pending",
    );
    const harleyFile = await insertCleanFile(
      ctx.t,
      harleyId,
      "harley.png",
      organizationId,
    );

    const m1 = await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId,
      threadId,
      content: "one",
    });
    await sleep(3);
    const m2 = await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId,
      threadId,
      content: "two",
      attachmentFileIds: [f1.fileId],
    });
    await sleep(3);
    const m3 = await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId,
      threadId,
      content: "",
      attachmentFileIds: [f2.fileId],
    });
    await sleep(3);
    const m4 = await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId,
      threadId,
      content: "bad content",
      attachmentFileIds: [f3.fileId],
    });
    await sleep(3);
    const m5 = await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId,
      threadId,
      content: "five",
    });

    const claimed = await ctx.t.run((c) => c.db.get("fileRecords", f1.fileId));
    expect(claimed).toMatchObject({
      status: "claimed",
      claimedByType: "commsMessage",
      claimedById: m2.messageId,
      organizationId,
    });
    const rawM3 = await ctx.t.run((c) =>
      c.db.get("commsMessages", m3.messageId),
    );
    expect(rawM3?.createdAt).toBeTypeOf("number");
    expect(rawM3?.attachmentFileIds).toEqual([f2.fileId]);

    // Message validation.
    await expect(
      ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId,
        threadId,
        content: "   ",
      }),
    ).rejects.toThrow(/must not be empty/);
    await expect(
      ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId,
        threadId,
        content: "x".repeat(4001),
      }),
    ).rejects.toThrow(/at most 4000/);
    await expect(
      ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId,
        threadId,
        content: "x",
        attachmentFileIds: Array.from({ length: 11 }, () => f1.fileId),
      }),
    ).rejects.toThrow(/At most 10 attachments/);
    await expect(
      ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId,
        threadId,
        content: "pending",
        attachmentFileIds: [pending.fileId],
      }),
    ).rejects.toThrow(/moderation pending/);
    await expect(
      ctx.tHarley.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId,
        threadId,
        content: "not mine",
        attachmentFileIds: [f3.fileId],
      }),
    ).rejects.toThrow(/did not upload/);
    // Failed attachment sends roll back the message insert.
    const afterFailed = await ctx.tMaker.query(api.comms.chat.listMessages, {
      organizationId,
      threadId,
      limit: 100,
    });
    expect(afterFailed).toHaveLength(5);

    // Idempotency keyed per actor/conversation/thread.
    const idem1 = await ctx.tHarley.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId,
      threadId,
      content: "same request",
      clientRequestId: "req-1",
      attachmentFileIds: [harleyFile.fileId],
    });
    const idem2 = await ctx.tHarley.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId,
      threadId,
      content: "same request",
      clientRequestId: "req-1",
      attachmentFileIds: [harleyFile.fileId],
    });
    expect(idem1.deduplicated).toBe(false);
    expect(idem2).toMatchObject({
      messageId: idem1.messageId,
      deduplicated: true,
    });
    const threadsAfterIdem = await ctx.tHarley.query(
      api.comms.chat.listThreads,
      { organizationId, conversationId },
    );
    expect(threadsAfterIdem[0]?.messageCount).toBe(6);

    // Flag message 4: hidden content and attachments.
    await ctx.t.mutation(internal.comms.chat.applyMessageModeration, {
      messageId: m4.messageId,
      status: "flagged",
      category: "violence",
    });

    const page1 = await ctx.tHarley.query(api.comms.chat.getMessagesPaginated, {
      organizationId,
      conversationId,
      threadId,
      paginationOpts: { numItems: 2, cursor: null },
    });
    expect(page1.isDone).toBe(false);
    expect(page1.page.map((m) => m._id)).toEqual([
      idem1.messageId,
      m5.messageId,
    ]);
    expect(page1.page[0]?.files).toHaveLength(1);
    expect(page1.page[0]?.files[0]).toMatchObject({
      fileId: harleyFile.fileId,
      originalName: "harley.png",
      fileType: "image/png",
    });
    expect(page1.page[0]?.files[0]).not.toHaveProperty("storageId");
    expect(JSON.stringify(page1)).not.toMatch(/storageId/i);
    expect(JSON.stringify(page1)).not.toContain(harleyFile.storageId);
    expect(page1.page[0]?.sender).toBe("Harley");
    expect(page1.page[0]?.senderRole).toBe("client");
    expect(page1.page[0]?.createdAt).toBeTypeOf("number");

    const page2 = await ctx.tHarley.query(api.comms.chat.getMessagesPaginated, {
      organizationId,
      conversationId,
      threadId,
      paginationOpts: { numItems: 2, cursor: page1.continueCursor },
    });
    expect(page2.isDone).toBe(false);
    expect(page2.page.map((m) => m._id)).toEqual([m4.messageId, m3.messageId]);
    expect(page2.page[0]).toMatchObject({
      content: "",
      moderationStatus: "flagged",
      files: [],
      fileUrl: null,
      fileType: null,
      originalName: null,
    });
    expect(page2.page[1]?.content).toBe("");
    expect(page2.page[1]?.files).toHaveLength(1);
    expect(page2.page[1]?.files[0]).toMatchObject({
      fileId: f2.fileId,
      originalName: "two.png",
    });
    expect(page2.page[1]?.fileUrl).toBe(page2.page[1]?.files[0]?.fileUrl);

    const page3 = await ctx.tHarley.query(api.comms.chat.getMessagesPaginated, {
      organizationId,
      conversationId,
      threadId,
      paginationOpts: { numItems: 2, cursor: page2.continueCursor },
    });
    expect(page3.page.map((m) => m._id)).toEqual([m2.messageId, m1.messageId]);
    expect(page3.page[0]?.files[0]).toMatchObject({ fileId: f1.fileId });
    expect(page3.isDone).toBe(true);

    // Wrong conversation/thread pairing and non-members denied.
    const { conversationId: otherConvId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      { organizationId, title: "Other" },
    );
    await expect(
      ctx.tMaker.query(api.comms.chat.getMessagesPaginated, {
        organizationId,
        conversationId: otherConvId,
        threadId,
        paginationOpts: { numItems: 2, cursor: null },
      }),
    ).rejects.toThrow(/does not belong/);
    await expect(
      eve.t.query(api.comms.chat.getMessagesPaginated, {
        organizationId,
        threadId,
        paginationOpts: { numItems: 2, cursor: null },
      }),
    ).rejects.toThrow(/not-a-room-member/);

    // Flagged attachment files are hidden from otherwise clean messages.
    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId: f1.fileId,
      status: "flagged",
      categories: "violence",
    });
    const listed = await ctx.tMaker.query(api.comms.chat.listMessages, {
      organizationId,
      threadId,
    });
    const flaggedFileMessage = listed.find((m) => m._id === m2.messageId);
    expect(flaggedFileMessage).toMatchObject({
      content: "two",
      files: [],
      fileUrl: null,
    });
    await flushScheduledFunctions(ctx.t);
  });

  test("platform admin member and org.create member derive admin/maker sender roles", async () => {
    enableUnmoderatedTextForTests();
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Chat Roles Lab");
    const harleyId = await ctx.t.run(async (c) => {
      const profile = await c.db
        .query("userProfile")
        .withIndex("by_userId", (q) =>
          q.eq("userId", resolveTestSubject(ctx.t, "1")),
        )
        .first();
      if (!profile) throw new Error("harley missing");
      return profile._id;
    });
    await inviteMember(
      ctx,
      organizationId,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );
    const platformAdmin = await createExtraUser(
      ctx,
      "platform-chat-admin",
      "Platform Chat Admin",
      "delivered+platformchat@resend.dev",
    );
    await ctx.t.run((c) =>
      c.db.patch("userProfile", platformAdmin.id, {
        privileges: ["platform.admin"],
        platformAdmin: true,
      }),
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+platformchat@resend.dev",
      "member",
      platformAdmin.t,
    );
    const makerMember = await createExtraUser(
      ctx,
      "maker-chat-member",
      "Maker Chat Member",
      "delivered+makerchat@resend.dev",
    );
    await ctx.t.run((c) =>
      c.db.patch("userProfile", makerMember.id, {
        privileges: ["org.create"],
        platformAdmin: false,
      }),
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+makerchat@resend.dev",
      "member",
      makerMember.t,
    );
    const { conversationId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      {
        organizationId,
        title: "Role Mapping",
        memberProfileIds: [harleyId, platformAdmin.id, makerMember.id],
      },
    );
    const { threadId } = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      {
        organizationId,
        conversationId,
        title: "Roles",
      },
    );
    await ctx.tHarley.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId,
      threadId,
      content: "from member",
    });
    await platformAdmin.t.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId,
      threadId,
      content: "from platform admin",
    });
    await makerMember.t.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId,
      threadId,
      content: "from maker privilege",
    });
    const messages = await ctx.tMaker.query(api.comms.chat.listMessages, {
      organizationId,
      threadId,
    });
    expect(messages.find((m) => m.content === "from member")?.senderRole).toBe(
      "client",
    );
    expect(
      messages.find((m) => m.content === "from platform admin")?.senderRole,
    ).toBe("admin");
    expect(
      messages.find((m) => m.content === "from maker privilege")?.senderRole,
    ).toBe("maker");
    const members = await ctx.tMaker.query(
      api.comms.chat.listConversationMembers,
      { organizationId, conversationId },
    );
    expect(
      members.find((m) => m.userProfileId === platformAdmin.id),
    ).toMatchObject({ role: "admin", orgRole: "member" });
    expect(
      members.find((m) => m.userProfileId === makerMember.id),
    ).toMatchObject({ role: "maker", orgRole: "member" });
  });

  test("booking conversation terminal write guards, archive deadline, reactivation unarchives threads", async () => {
    // Booking-linked conversation fixture needs benign event text visible;
    // message-moderation flagging in this file is done explicitly in-test.
    enableUnmoderatedTextForTests();
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Chat Archive Lab");
    await inviteMember(
      ctx,
      organizationId,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );
    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Chat Archive Book", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "ticket",
      kind: "flat",
      amountCents: 10_000,
    });
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Chat Archive Event",
        slug: "chat-archive-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
      },
    );
    const start = nextMonday9am();
    const booking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        title: "Archive Chat Booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const conversation = await ctx.tHarley.query(
      api.bookings.queries.getBookingConversation,
      { organizationId, bookingId: booking.bookingId },
    );
    const bookingConversationId = conversation?.conversationId;
    const bookingThreadId = conversation?.threadId;
    if (!bookingConversationId || !bookingThreadId) {
      throw new Error("booking conversation missing");
    }
    await ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: booking.bookingId,
      to: "cancelled",
    });
    const cancelledProcess = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(cancelledProcess.failed).toBe(0);
    // Terminal linked booking conversation is read-only before archival.
    await expect(
      ctx.tHarley.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId: bookingConversationId,
        threadId: bookingThreadId,
        content: "Closed",
      }),
    ).rejects.toThrow(/closed for this booking/);
    await expect(
      ctx.tMaker.mutation(api.comms.chat.updateConversationTitle, {
        organizationId,
        conversationId: bookingConversationId,
        title: "Closed rename",
      }),
    ).rejects.toThrow(/closed for this booking/);
    await expect(
      ctx.tMaker.mutation(api.comms.chat.addConversationMember, {
        organizationId,
        conversationId: bookingConversationId,
        userProfileId: ctx.makerId,
      }),
    ).rejects.toThrow(/closed for this booking/);
    await expect(
      ctx.tMaker.mutation(api.comms.chat.removeConversationMember, {
        organizationId,
        conversationId: bookingConversationId,
        userProfileId: ctx.makerId,
      }),
    ).rejects.toThrow(/closed for this booking/);
    const early = await ctx.t.mutation(
      internal.comms.chat.archiveConversationForBooking,
      { bookingId: booking.bookingId },
    );
    expect(early).toEqual({ archived: false, threadsArchived: 0 });
    await ctx.t.run(async (c) => {
      await c.db.patch("bookings", booking.bookingId, {
        archivalDeadline: Date.now() - 1,
      });
    });
    const archived = await ctx.t.mutation(
      internal.comms.chat.archiveConversationForBooking,
      { bookingId: booking.bookingId },
    );
    expect(archived).toEqual({ archived: true, threadsArchived: 1 });
    const convAfter = await ctx.t.run((c) =>
      c.db.get("commsConversations", bookingConversationId),
    );
    const threadAfter = await ctx.t.run((c) =>
      c.db.get("commsThreads", bookingThreadId),
    );
    expect(convAfter?.archived).toBe(true);
    expect(threadAfter?.archived).toBe(true);
    await expect(
      ctx.tHarley.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId: bookingConversationId,
        threadId: bookingThreadId,
        content: "Archived",
      }),
    ).rejects.toThrow(/Conversation is archived/);
    await expect(
      ctx.tHarley.mutation(api.comms.chat.createThread, {
        organizationId,
        conversationId: bookingConversationId,
        title: "Archived thread",
      }),
    ).rejects.toThrow(/Conversation is archived/);
    await expect(
      ctx.tMaker.mutation(api.comms.chat.updateConversationTitle, {
        organizationId,
        conversationId: bookingConversationId,
        title: "Archived rename",
      }),
    ).rejects.toThrow(/archived/);
    await expect(
      ctx.tMaker.mutation(api.comms.chat.addConversationMember, {
        organizationId,
        conversationId: bookingConversationId,
        userProfileId: ctx.makerId,
      }),
    ).rejects.toThrow(/archived/);
    await expect(
      ctx.tMaker.mutation(api.comms.chat.removeConversationMember, {
        organizationId,
        conversationId: bookingConversationId,
        userProfileId: ctx.makerId,
      }),
    ).rejects.toThrow(/archived/);
    expect(
      await ctx.t.mutation(internal.comms.chat.archiveConversationForBooking, {
        bookingId: booking.bookingId,
      }),
    ).toEqual({ archived: false, threadsArchived: 0 });
    const archivedMessages = await ctx.t.run(async (c) =>
      c.db
        .query("commsMessages")
        .withIndex("by_thread", (q) => q.eq("threadId", bookingThreadId))
        .collect(),
    );
    expect(
      archivedMessages.filter(
        (m) => m.content === "This thread has been archived.",
      ),
    ).toHaveLength(1);

    // A late terminal-state event must not reopen the archived conversation
    // or unarchive its threads.
    await ctx.t.run(async (c) => {
      await c.db.insert("domainEvents", {
        organizationId,
        aggregateType: "booking",
        aggregateId: booking.bookingId,
        eventType: "booking.statusChanged",
        payload: JSON.stringify({
          bookingId: booking.bookingId,
          from: "cancelled",
          to: "cancelled",
        }),
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
      });
    });
    const lateProcess = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(lateProcess.failed).toBe(0);
    expect(
      (
        await ctx.t.run((c) =>
          c.db.get("commsConversations", bookingConversationId),
        )
      )?.archived,
    ).toBe(true);
    expect(
      (await ctx.t.run((c) => c.db.get("commsThreads", bookingThreadId)))
        ?.archived,
    ).toBe(true);

    // Reactivation unarchives conversation and threads and allows writes.
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: booking.bookingId,
      to: "pending",
    });
    const reactivateProcess = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(reactivateProcess.failed).toBe(0);
    expect(
      (
        await ctx.t.run((c) =>
          c.db.get("commsConversations", bookingConversationId),
        )
      )?.archived,
    ).toBe(false);
    expect(
      (await ctx.t.run((c) => c.db.get("commsThreads", bookingThreadId)))
        ?.archived,
    ).toBe(false);
    await ctx.tHarley.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId: bookingConversationId,
      threadId: bookingThreadId,
      content: "Reactivated",
    });
    const newThread = await ctx.tHarley.mutation(api.comms.chat.createThread, {
      organizationId,
      conversationId: bookingConversationId,
      title: "Fresh thread",
    });
    expect(newThread.threadId).toBeTruthy();
    await flushScheduledFunctions(ctx.t);
  });
});
