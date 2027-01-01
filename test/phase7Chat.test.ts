import { afterEach, describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  addMember,
  auditActions,
  createEventType,
  createExtraUser,
  createOrg,
  HOUR_MS,
  insertCleanFile,
  nextMonday9am,
} from "./fixtures";
import { flushScheduledFunctions, setupUsers, type TestActor } from "./helper";
import {
  disableUnmoderatedTextForTests,
  enableUnmoderatedTextForTests,
  isUnmoderatedTextForTestsEnabled,
} from "./testEnv";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function createBookingForChat(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  bookName: string,
  eventName: string,
  bookingTitle: string,
) {
  const { priceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBookWithItem,
    {
      organizationId,
      name: bookName,
      currency: "PHP",
      items: [{ itemId: "ticket", kind: "flat", amountCents: 10_000 }],
    },
  );
  const eventTypeId = await createEventType(ctx, {
    organizationId,
    name: eventName,
    priceBookId,
  });
  const start = nextMonday9am();
  const booking = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId,
      kind: "event",
      eventTypeId,
      title: bookingTitle,
      description: "x",
      lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR_MS }],
    },
  );
  await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
  return booking.bookingId;
}

describe("Phase 7.2 comms chat gaps", () => {
  afterEach(() => {
    if (isUnmoderatedTextForTestsEnabled()) disableUnmoderatedTextForTests();
  });

  test("conversation nested threads/bookingId/unread ordering, member/addable DTOs, title updates, presence", async () => {
    // Creates an event booking, which needs benign text visible;
    // message-moderation assertions stay fail-closed.
    enableUnmoderatedTextForTests();
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Chat Gap Lab");
    await addMember(ctx, organizationId, ctx.harleyId, "member");
    const dana = await createExtraUser(
      ctx,
      "dana-chat",
      "Dana Chat",
      "delivered+danachat@resend.dev",
      { privileges: [], platformAdmin: false },
    );
    const eve = await createExtraUser(
      ctx,
      "eve-chat",
      "Eve Chat",
      "delivered+evechat@resend.dev",
      { privileges: [], platformAdmin: false },
    );
    await addMember(ctx, organizationId, dana.id, "member");
    await addMember(ctx, organizationId, eve.id, "member");

    const pic = await insertCleanFile(ctx.t, ctx.harleyId, "pfp.png", {
      organizationId,
    });
    await ctx.tHarley.mutation(api.identity.profiles.updateMyProfile, {
      profilePic: pic.storageId,
    });

    const { conversationId: supportId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      {
        organizationId,
        title: "Support",
        memberProfileIds: [ctx.harleyId, dana.id],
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
    const send = (
      actor: TestActor,
      conversationId: Id<"commsConversations">,
      threadId: Id<"commsThreads">,
      content: string,
    ) =>
      actor.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId,
        threadId,
        content,
      });

    await send(ctx.tMaker, supportId, generalId, "Hello general");
    await sleep(3);
    await send(ctx.tMaker, supportId, billingId, "Hello billing");
    await sleep(3);
    const { conversationId: secondId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      {
        organizationId,
        title: "Second Space",
        memberProfileIds: [ctx.harleyId],
      },
    );
    const { threadId: secondThreadId } = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      { organizationId, conversationId: secondId, title: "Updates" },
    );
    await sleep(3);
    await send(ctx.tMaker, secondId, secondThreadId, "Latest message");

    const bookingId = await createBookingForChat(
      ctx,
      organizationId,
      "Chat Book",
      "Chat Event",
      "Chat Booking",
    );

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
      expect(
        (harleyConversations[i - 1]?.lastMessageAt ?? 0) >=
          (harleyConversations[i]?.lastMessageAt ?? 0),
      ).toBe(true);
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
      (c) => c.bookingId === bookingId,
    );
    if (!bookingConversation) throw new Error("booking conversation missing");
    expect(bookingConversation).toMatchObject({
      linkedType: "booking",
      linkedId: String(bookingId),
      bookingId,
      isMember: true,
      visibility: "private",
    });
    expect(bookingConversation.threads[0]).toMatchObject({
      linkedType: "booking",
      linkedId: String(bookingId),
      bookingId,
    });
    expect(
      await ctx.tHarley.query(api.comms.chat.getThreadStatus, {
        organizationId,
        threadId: generalId,
      }),
    ).toBeNull();

    const firstRead = await ctx.tHarley.mutation(
      api.comms.chat.markThreadRead,
      { organizationId, threadId: generalId },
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

    const memberView = await ctx.tHarley.query(
      api.comms.chat.listConversationMembers,
      { organizationId, conversationId: supportId },
    );
    expect(memberView).toHaveLength(3);
    const harleyMember = memberView.find(
      (m) => m.userProfileId === ctx.harleyId,
    );
    expect(harleyMember).toMatchObject({
      _id: ctx.harleyId,
      userProfileId: ctx.harleyId,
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
      staffMemberView.find((m) => m.userProfileId === ctx.harleyId)?.email,
    ).toBe("delivered+harley@resend.dev");
    await expect(
      eve.t.query(api.comms.chat.listConversationMembers, {
        organizationId,
        conversationId: supportId,
      }),
    ).rejects.toThrow(/not-a-room-member/);

    const { conversationId: harleyChannelId } = await ctx.tHarley.mutation(
      api.comms.chat.createConversation,
      { organizationId, title: "Harley Channel" },
    );
    const listAddable = (
      actor: TestActor,
      conversationId: Id<"commsConversations">,
      extra: { search?: string; limit?: number } = {},
    ) =>
      actor.query(api.comms.chat.listAddableMembers, {
        organizationId,
        conversationId,
        ...extra,
      });

    await expect(listAddable(dana.t, supportId)).rejects.toThrow(
      /insufficient-role/,
    );
    for (const cid of [harleyChannelId, supportId]) {
      await expect(listAddable(eve.t, cid)).rejects.toThrow(
        /not-a-room-member/,
      );
    }
    const addableByCreator = await listAddable(ctx.tHarley, harleyChannelId);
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
    const addableStaff = await listAddable(ctx.tMaker, harleyChannelId, {
      search: "danachat@resend.dev",
    });
    expect(addableStaff.map((m) => m.name)).toEqual(["Dana Chat"]);
    expect(addableStaff[0]?.email).toBe("delivered+danachat@resend.dev");
    expect(
      await listAddable(ctx.tHarley, harleyChannelId, {
        search: "danachat@resend.dev",
      }),
    ).toEqual([]);
    expect(
      (
        await listAddable(ctx.tHarley, harleyChannelId, {
          search: "eve",
          limit: 1,
        })
      ).map((m) => m.name),
    ).toEqual(["Eve Chat"]);
    for (const limit of [0, 201, 1.5]) {
      await expect(
        listAddable(ctx.tHarley, harleyChannelId, { limit }),
      ).rejects.toThrow(/limit/);
    }

    await ctx.tHarley.mutation(api.comms.chat.addConversationMember, {
      organizationId,
      conversationId: harleyChannelId,
      userProfileId: dana.id,
    });
    expect(
      (await listAddable(ctx.tHarley, harleyChannelId)).map((m) => m.name),
    ).toEqual(["Eve Chat", "Maker"]);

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
      (await listAddable(ctx.tHarley, harleyChannelId)).map((m) => m.name),
    ).toEqual(["Maker"]);
    await ctx.tMaker.mutation(api.identity.memberships.unsuspendMember, {
      organizationId,
      membershipId: eveMembership.membershipId,
    });

    const rename = (
      actor: TestActor,
      conversationId: Id<"commsConversations">,
      title: string,
    ) =>
      actor.mutation(api.comms.chat.updateConversationTitle, {
        organizationId,
        conversationId,
        title,
      });
    for (const [actor, cid, title, err] of [
      [ctx.tHarley, supportId, "Not mine", /insufficient-role/],
      [dana.t, harleyChannelId, "Not mine", /insufficient-role/],
      [eve.t, harleyChannelId, "Nope", /not-a-room-member/],
      [ctx.tHarley, harleyChannelId, "   ", /must not be empty/],
      [ctx.tHarley, harleyChannelId, "x".repeat(201), /at most 200/],
    ] as const) {
      await expect(rename(actor, cid, title)).rejects.toThrow(err);
    }
    expect(
      await rename(ctx.tHarley, harleyChannelId, "  Renamed Channel  "),
    ).toEqual({
      conversationId: harleyChannelId,
      title: "Renamed Channel",
    });
    expect((await rename(ctx.tMaker, supportId, "Support Renamed")).title).toBe(
      "Support Renamed",
    );
    const audits = await auditActions(ctx.t, organizationId);
    for (const details of ["Renamed Channel", "Support Renamed"]) {
      expect(
        audits.some(
          (a) =>
            a.action === "conversation.titleUpdated" && a.details === details,
        ),
      ).toBe(true);
    }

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
      userProfileId: ctx.harleyId,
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
    await addMember(ctx, organizationId, ctx.harleyId, "member");
    const eve = await createExtraUser(
      ctx,
      "eve-paging",
      "Eve Paging",
      "delivered+evepaging@resend.dev",
      { privileges: [], platformAdmin: false },
    );
    await addMember(ctx, organizationId, eve.id, "member");

    const { conversationId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      { organizationId, title: "Paging", memberProfileIds: [ctx.harleyId] },
    );
    const { threadId } = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      { organizationId, conversationId, title: "History" },
    );

    const f1 = await insertCleanFile(ctx.t, ctx.makerId, "one.png", {
      organizationId,
    });
    const f2 = await insertCleanFile(ctx.t, ctx.makerId, "two.png", {
      organizationId,
    });
    const f3 = await insertCleanFile(ctx.t, ctx.makerId, "three.png", {
      organizationId,
    });
    const pending = await insertCleanFile(ctx.t, ctx.makerId, "pending.png", {
      organizationId,
      moderationStatus: "pending",
    });
    const harleyFile = await insertCleanFile(
      ctx.t,
      ctx.harleyId,
      "harley.png",
      {
        organizationId,
      },
    );

    const send = (
      actor: TestActor,
      content: string,
      extra: {
        attachmentFileIds?: Id<"fileRecords">[];
        clientRequestId?: string;
      } = {},
    ) =>
      actor.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId,
        threadId,
        content,
        ...extra,
      });

    const m1 = await send(ctx.tMaker, "one");
    await sleep(3);
    const m2 = await send(ctx.tMaker, "two", {
      attachmentFileIds: [f1.fileId],
    });
    await sleep(3);
    const m3 = await send(ctx.tMaker, "", { attachmentFileIds: [f2.fileId] });
    await sleep(3);
    const m4 = await send(ctx.tMaker, "bad content", {
      attachmentFileIds: [f3.fileId],
    });
    await sleep(3);
    const m5 = await send(ctx.tMaker, "five");

    expect(
      await ctx.t.run((c) => c.db.get("fileRecords", f1.fileId)),
    ).toMatchObject({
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

    for (const [actor, content, attachmentFileIds, err] of [
      [ctx.tMaker, "   ", undefined, /must not be empty/],
      [ctx.tMaker, "x".repeat(4001), undefined, /at most 4000/],
      [
        ctx.tMaker,
        "x",
        Array.from({ length: 11 }, () => f1.fileId),
        /At most 10 attachments/,
      ],
      [ctx.tMaker, "pending", [pending.fileId], /moderation pending/],
      [ctx.tHarley, "not mine", [f3.fileId], /did not upload/],
    ] as const) {
      await expect(
        send(
          actor,
          content,
          attachmentFileIds
            ? { attachmentFileIds: [...attachmentFileIds] }
            : {},
        ),
      ).rejects.toThrow(err);
    }
    expect(
      await ctx.tMaker.query(api.comms.chat.listMessages, {
        organizationId,
        threadId,
        limit: 100,
      }),
    ).toHaveLength(5);

    const idem1 = await send(ctx.tHarley, "same request", {
      clientRequestId: "req-1",
      attachmentFileIds: [harleyFile.fileId],
    });
    const idem2 = await send(ctx.tHarley, "same request", {
      clientRequestId: "req-1",
      attachmentFileIds: [harleyFile.fileId],
    });
    expect(idem1.deduplicated).toBe(false);
    expect(idem2).toMatchObject({
      messageId: idem1.messageId,
      deduplicated: true,
    });
    expect(
      (
        await ctx.tHarley.query(api.comms.chat.listThreads, {
          organizationId,
          conversationId,
        })
      )[0]?.messageCount,
    ).toBe(6);

    await ctx.t.mutation(internal.comms.chat.applyMessageModeration, {
      messageId: m4.messageId,
      status: "pending",
    });
    await ctx.t.mutation(internal.comms.chat.applyMessageModeration, {
      messageId: m4.messageId,
      status: "flagged",
      category: "violence",
    });

    const getPage = (cursor: string | null) =>
      ctx.tHarley.query(api.comms.chat.getMessagesPaginated, {
        organizationId,
        conversationId,
        threadId,
        paginationOpts: { numItems: 2, cursor },
      });

    const page1 = await getPage(null);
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

    const page2 = await getPage(page1.continueCursor);
    expect(page2.isDone).toBe(false);
    expect(page2.page.map((m) => m._id)).toEqual([m4.messageId, m3.messageId]);
    expect(page2.page[0]).toMatchObject({
      content: "",
      moderationStatus: null,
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

    const page3 = await getPage(page2.continueCursor);
    expect(page3.page.map((m) => m._id)).toEqual([m2.messageId, m1.messageId]);
    expect(page3.page[0]?.files[0]).toMatchObject({ fileId: f1.fileId });
    expect(page3.isDone).toBe(true);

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

    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId: f1.fileId,
      status: "pending",
    });
    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId: f1.fileId,
      status: "flagged",
      categories: "violence",
    });
    const listed = await ctx.tMaker.query(api.comms.chat.listMessages, {
      organizationId,
      threadId,
    });
    expect(listed.find((m) => m._id === m2.messageId)).toMatchObject({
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
    await addMember(ctx, organizationId, ctx.harleyId, "member");
    const platformAdmin = await createExtraUser(
      ctx,
      "platform-chat-admin",
      "Platform Chat Admin",
      "delivered+platformchat@resend.dev",
      { privileges: ["platform.admin"], platformAdmin: true },
    );
    const makerMember = await createExtraUser(
      ctx,
      "maker-chat-member",
      "Maker Chat Member",
      "delivered+makerchat@resend.dev",
      { privileges: ["org.create"], platformAdmin: false },
    );
    await addMember(ctx, organizationId, platformAdmin.id, "member");
    await addMember(ctx, organizationId, makerMember.id, "member");

    const { conversationId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      {
        organizationId,
        title: "Role Mapping",
        memberProfileIds: [ctx.harleyId, platformAdmin.id, makerMember.id],
      },
    );
    const { threadId } = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      { organizationId, conversationId, title: "Roles" },
    );
    for (const [actor, content] of [
      [ctx.tHarley, "from member"],
      [platformAdmin.t, "from platform admin"],
      [makerMember.t, "from maker privilege"],
    ] as const) {
      await actor.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId,
        threadId,
        content,
      });
    }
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
    enableUnmoderatedTextForTests();
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Chat Archive Lab");
    await addMember(ctx, organizationId, ctx.harleyId, "member");
    const bookingId = await createBookingForChat(
      ctx,
      organizationId,
      "Chat Archive Book",
      "Chat Archive Event",
      "Archive Chat Booking",
    );
    const conversation = await ctx.tHarley.query(
      api.bookings.queries.getBookingConversation,
      { organizationId, bookingId },
    );
    const bookingConversationId = conversation?.conversationId;
    const bookingThreadId = conversation?.threadId;
    if (!bookingConversationId || !bookingThreadId) {
      throw new Error("booking conversation missing");
    }

    await ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId,
      to: "cancelled",
    });
    expect(
      (await ctx.t.action(internal.bookings.outbox.processDomainEvents, {}))
        .failed,
    ).toBe(0);

    const expectBlocked = async (
      pattern: RegExp,
      includeCreateThread: boolean,
      conversationPattern: RegExp = pattern,
    ) => {
      const checks: Array<{ promise: Promise<unknown>; pattern: RegExp }> = [
        {
          promise: ctx.tHarley.mutation(api.comms.chat.sendMessage, {
            organizationId,
            conversationId: bookingConversationId,
            threadId: bookingThreadId,
            content: "Blocked",
          }),
          pattern: conversationPattern,
        },
        {
          promise: ctx.tMaker.mutation(api.comms.chat.updateConversationTitle, {
            organizationId,
            conversationId: bookingConversationId,
            title: "Blocked rename",
          }),
          pattern,
        },
        {
          promise: ctx.tMaker.mutation(api.comms.chat.addConversationMember, {
            organizationId,
            conversationId: bookingConversationId,
            userProfileId: ctx.makerId,
          }),
          pattern,
        },
        {
          promise: ctx.tMaker.mutation(
            api.comms.chat.removeConversationMember,
            {
              organizationId,
              conversationId: bookingConversationId,
              userProfileId: ctx.makerId,
            },
          ),
          pattern,
        },
      ];
      if (includeCreateThread) {
        checks.push({
          promise: ctx.tHarley.mutation(api.comms.chat.createThread, {
            organizationId,
            conversationId: bookingConversationId,
            title: "Archived thread",
          }),
          pattern: conversationPattern,
        });
      }
      for (const check of checks) {
        await expect(check.promise).rejects.toThrow(check.pattern);
      }
    };

    await expectBlocked(/closed for this booking/, false);
    expect(
      await ctx.t.mutation(internal.comms.chat.archiveConversationForBooking, {
        bookingId,
      }),
    ).toEqual({ archived: false, threadsArchived: 0 });

    await ctx.t.run((c) =>
      c.db.patch("bookings", bookingId, { archivalDeadline: Date.now() - 1 }),
    );
    expect(
      await ctx.t.mutation(internal.comms.chat.archiveConversationForBooking, {
        bookingId,
      }),
    ).toEqual({ archived: true, threadsArchived: 1 });

    const expectArchivedState = async (archived: boolean) => {
      expect(
        (
          await ctx.t.run((c) =>
            c.db.get("commsConversations", bookingConversationId),
          )
        )?.archived,
      ).toBe(archived);
      expect(
        (await ctx.t.run((c) => c.db.get("commsThreads", bookingThreadId)))
          ?.archived,
      ).toBe(archived);
    };
    await expectArchivedState(true);
    await expectBlocked(/archived/, true, /Conversation is archived/);

    expect(
      await ctx.t.mutation(internal.comms.chat.archiveConversationForBooking, {
        bookingId,
      }),
    ).toEqual({ archived: false, threadsArchived: 0 });
    const archivedMessages = await ctx.t.run((c) =>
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

    await ctx.t.run((c) =>
      c.db.insert("domainEvents", {
        organizationId,
        aggregateType: "booking",
        aggregateId: bookingId,
        eventType: "booking.statusChanged",
        payload: JSON.stringify({
          bookingId,
          from: "cancelled",
          to: "cancelled",
        }),
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
      }),
    );
    expect(
      (await ctx.t.action(internal.bookings.outbox.processDomainEvents, {}))
        .failed,
    ).toBe(0);
    await expectArchivedState(true);

    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId,
      to: "pending",
    });
    expect(
      (await ctx.t.action(internal.bookings.outbox.processDomainEvents, {}))
        .failed,
    ).toBe(0);
    await expectArchivedState(false);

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
