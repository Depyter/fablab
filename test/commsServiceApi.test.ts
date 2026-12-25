import { describe, expect, test } from "vitest";
import type { Id } from "../convex/_generated/dataModel";
import {
  applyMessageModeration,
  archiveConversationForBooking,
  ensureEntityConversation,
  getConversationLocatorForEntity,
  getMessageInternal,
  isActiveOrgMemberProfile,
  listConversationLocatorsForEntities,
  listConversationMembersForActor,
  MAX_CONVERSATION_LOCATOR_BATCH,
  moderateMessageAction,
  postSystemMessage,
  removeOrgMemberCommsAccess,
  requireConversationForActor,
} from "../convex/comms/service";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function insertOrg(
  t: Ctx["t"],
  name: string,
  slug: string,
): Promise<Id<"organizations">> {
  return await t.run((c) =>
    c.db.insert("organizations", {
      name,
      slug,
      timeZone: "Asia/Manila",
      currency: "PHP",
      status: "active",
    }),
  );
}

async function insertLinkedConversation(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    title: string;
    linkedType: string;
    linkedId: string;
  },
): Promise<Id<"commsConversations">> {
  return await t.run((c) =>
    c.db.insert("commsConversations", {
      organizationId: args.organizationId,
      title: args.title,
      kind: "linked",
      visibility: "private",
      linkedType: args.linkedType,
      linkedId: args.linkedId,
      archived: false,
    }),
  );
}

async function insertThread(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
  conversationId: Id<"commsConversations">,
  title: string,
): Promise<Id<"commsThreads">> {
  return await t.run((c) =>
    c.db.insert("commsThreads", {
      organizationId,
      conversationId,
      title,
      archived: false,
      messageCount: 0,
    }),
  );
}

describe("comms domain service cross-domain API", () => {
  test("barrel re-exports cross-domain comms read/write helpers", () => {
    for (const fn of [
      requireConversationForActor,
      isActiveOrgMemberProfile,
      ensureEntityConversation,
      postSystemMessage,
      archiveConversationForBooking,
      getMessageInternal,
      applyMessageModeration,
      moderateMessageAction,
      listConversationMembersForActor,
      getConversationLocatorForEntity,
      listConversationLocatorsForEntities,
      removeOrgMemberCommsAccess,
    ]) {
      expect(typeof fn).toBe("function");
    }
  });

  test("removeOrgMemberCommsAccess drains all org/user member rows and leaves other orgs/users untouched", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx.t, "Comms Offboard A", "comms-offboard-a");
    const orgB = await insertOrg(ctx.t, "Comms Offboard B", "comms-offboard-b");
    const otherProfileId = await ctx.t.run((c) =>
      c.db.insert("userProfile", {
        userId: "comms-offboard-other",
        name: "Comms Other",
        email: "comms-other@example.test",
        privileges: [],
        accountStatus: "active",
      }),
    );

    // 105 direct memberships in orgA forces the bounded 100-row drain loop
    // past its first batch; plus rows for another user and another org.
    const fixture = await ctx.t.run(async (c) => {
      const orgAConversationIds: Array<Id<"commsConversations">> = [];
      for (let i = 0; i < 105; i += 1) {
        const conversationId = await c.db.insert("commsConversations", {
          organizationId: orgA,
          title: `Offboard Chat ${i}`,
          kind: "channel",
          visibility: "private",
          archived: false,
        });
        orgAConversationIds.push(conversationId);
        await c.db.insert("commsMembers", {
          organizationId: orgA,
          conversationId,
          userProfileId: ctx.harleyId,
        });
      }
      const sharedConversationId =
        orgAConversationIds[0] as Id<"commsConversations">;
      await c.db.insert("commsMembers", {
        organizationId: orgA,
        conversationId: sharedConversationId,
        userProfileId: otherProfileId,
      });
      const orgBConversationId = await c.db.insert("commsConversations", {
        organizationId: orgB,
        title: "Other Org Chat",
        kind: "channel",
        visibility: "private",
        archived: false,
      });
      await c.db.insert("commsMembers", {
        organizationId: orgB,
        conversationId: orgBConversationId,
        userProfileId: ctx.harleyId,
      });
      return { orgBConversationId };
    });

    const result = await ctx.t.run((c) =>
      removeOrgMemberCommsAccess(c, {
        organizationId: orgA,
        userProfileId: ctx.harleyId,
      }),
    );
    expect(result).toEqual({ removedMemberRows: 105 });

    const remaining = await ctx.t.run(async (c) => ({
      targetOrgRows: await c.db
        .query("commsMembers")
        .withIndex("by_org_user", (q) =>
          q.eq("organizationId", orgA).eq("userProfileId", ctx.harleyId),
        )
        .collect(),
      otherUserRows: await c.db
        .query("commsMembers")
        .withIndex("by_org_user", (q) =>
          q.eq("organizationId", orgA).eq("userProfileId", otherProfileId),
        )
        .collect(),
      otherOrgRows: await c.db
        .query("commsMembers")
        .withIndex("by_org_user", (q) =>
          q.eq("organizationId", orgB).eq("userProfileId", ctx.harleyId),
        )
        .collect(),
    }));
    expect(remaining.targetOrgRows).toHaveLength(0);
    expect(remaining.otherUserRows).toHaveLength(1);
    expect(remaining.otherOrgRows).toHaveLength(1);
    expect(remaining.otherOrgRows[0]?.conversationId).toBe(
      fixture.orgBConversationId,
    );

    // Idempotent replay removes nothing.
    const replay = await ctx.t.run((c) =>
      removeOrgMemberCommsAccess(c, {
        organizationId: orgA,
        userProfileId: ctx.harleyId,
      }),
    );
    expect(replay).toEqual({ removedMemberRows: 0 });
  });

  test("getConversationLocatorForEntity returns conversation/first-thread fields scoped by org and link", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx.t, "Comms Locator A", "comms-locator-a");
    const orgB = await insertOrg(ctx.t, "Comms Locator B", "comms-locator-b");

    const orgAConversationId = await insertLinkedConversation(ctx.t, {
      organizationId: orgA,
      title: "Booking One",
      linkedType: "booking",
      linkedId: "booking-1",
    });
    const firstThreadId = await insertThread(
      ctx.t,
      orgA,
      orgAConversationId,
      "First",
    );
    await new Promise((resolve) => setTimeout(resolve, 2));
    await insertThread(ctx.t, orgA, orgAConversationId, "Second");

    // Same linked id under a different linkedType and a conversation with no
    // threads must not alter booking resolution.
    await insertLinkedConversation(ctx.t, {
      organizationId: orgA,
      title: "Resource Same Id",
      linkedType: "resource",
      linkedId: "booking-1",
    });
    const threadlessConversationId = await insertLinkedConversation(ctx.t, {
      organizationId: orgA,
      title: "Threadless Booking",
      linkedType: "booking",
      linkedId: "booking-2",
    });

    const orgBConversationId = await insertLinkedConversation(ctx.t, {
      organizationId: orgB,
      title: "Other Org Booking One",
      linkedType: "booking",
      linkedId: "booking-1",
    });
    const orgBThreadId = await insertThread(
      ctx.t,
      orgB,
      orgBConversationId,
      "Other Thread",
    );

    const results = await ctx.t.run(async (c) => ({
      orgABookingOne: await getConversationLocatorForEntity(c, {
        organizationId: orgA,
        linkedType: "booking",
        linkedId: "booking-1",
      }),
      orgABookingTwo: await getConversationLocatorForEntity(c, {
        organizationId: orgA,
        linkedType: "booking",
        linkedId: "booking-2",
      }),
      orgAResource: await getConversationLocatorForEntity(c, {
        organizationId: orgA,
        linkedType: "resource",
        linkedId: "booking-1",
      }),
      missing: await getConversationLocatorForEntity(c, {
        organizationId: orgA,
        linkedType: "booking",
        linkedId: "missing",
      }),
      crossOrg: await getConversationLocatorForEntity(c, {
        organizationId: orgB,
        linkedType: "booking",
        linkedId: "booking-1",
      }),
      wrongTypeCovered: await getConversationLocatorForEntity(c, {
        organizationId: orgA,
        linkedType: "event",
        linkedId: "booking-1",
      }),
    }));

    expect(results.orgABookingOne).toEqual({
      conversationId: orgAConversationId,
      threadId: firstThreadId,
    });
    expect(Object.keys(results.orgABookingOne ?? {}).sort()).toEqual([
      "conversationId",
      "threadId",
    ]);
    expect(results.orgABookingTwo).toEqual({
      conversationId: threadlessConversationId,
      threadId: null,
    });
    expect(results.orgAResource).toEqual({
      conversationId: expect.any(String),
      threadId: null,
    });
    expect(results.orgAResource?.conversationId).not.toBe(orgAConversationId);
    expect(results.missing).toBeNull();
    expect(results.wrongTypeCovered).toBeNull();
    expect(results.crossOrg).toEqual({
      conversationId: orgBConversationId,
      threadId: orgBThreadId,
    });
  });

  test("listConversationLocatorsForEntities scopes, dedupes, supports linkedIds/limit, and enforces bounds", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx.t, "Comms Batch A", "comms-batch-a");
    const orgB = await insertOrg(ctx.t, "Comms Batch B", "comms-batch-b");

    const bookingOneConv = await insertLinkedConversation(ctx.t, {
      organizationId: orgA,
      title: "Batch Booking One",
      linkedType: "booking",
      linkedId: "b1",
    });
    const bookingOneThread = await insertThread(
      ctx.t,
      orgA,
      bookingOneConv,
      "Updates",
    );
    const bookingTwoConv = await insertLinkedConversation(ctx.t, {
      organizationId: orgA,
      title: "Batch Booking Two",
      linkedType: "booking",
      linkedId: "b2",
    });
    const resourceConv = await insertLinkedConversation(ctx.t, {
      organizationId: orgA,
      title: "Batch Resource",
      linkedType: "resource",
      linkedId: "r1",
    });
    const resourceThread = await insertThread(
      ctx.t,
      orgA,
      resourceConv,
      "Resource Updates",
    );
    // Cross-org row with the same linkedType/linkedId must never be returned
    // for orgA and must resolve for orgB.
    const orgBBookingOneConv = await insertLinkedConversation(ctx.t, {
      organizationId: orgB,
      title: "Other Org Booking One",
      linkedType: "booking",
      linkedId: "b1",
    });
    const orgBBookingOneThread = await insertThread(
      ctx.t,
      orgB,
      orgBBookingOneConv,
      "Other Updates",
    );

    const entities = [
      { linkedType: "booking", linkedId: "b1" },
      { linkedType: "booking", linkedId: "missing" },
      { linkedType: "booking", linkedId: "b1" },
      { linkedType: "booking", linkedId: "b2" },
      { linkedType: "resource", linkedId: "r1" },
    ];
    const results = await ctx.t.run(async (c) => ({
      orgA: await listConversationLocatorsForEntities(c, {
        organizationId: orgA,
        entities,
      }),
      byLinkedIds: await listConversationLocatorsForEntities(c, {
        organizationId: orgA,
        linkedType: "booking",
        linkedIds: ["b1", "b2", "missing"],
      }),
      limited: await listConversationLocatorsForEntities(c, {
        organizationId: orgA,
        entities,
        limit: 1,
      }),
      orgB: await listConversationLocatorsForEntities(c, {
        organizationId: orgB,
        entities: [{ linkedType: "booking", linkedId: "b1" }],
      }),
      empty: await listConversationLocatorsForEntities(c, {
        organizationId: orgA,
        entities: [],
      }),
    }));

    expect(results.orgA).toEqual([
      {
        linkedType: "booking",
        linkedId: "b1",
        conversationId: bookingOneConv,
        threadId: bookingOneThread,
      },
      {
        linkedType: "booking",
        linkedId: "b2",
        conversationId: bookingTwoConv,
        threadId: null,
      },
      {
        linkedType: "resource",
        linkedId: "r1",
        conversationId: resourceConv,
        threadId: resourceThread,
      },
    ]);
    expect(results.byLinkedIds).toEqual([
      {
        linkedType: "booking",
        linkedId: "b1",
        conversationId: bookingOneConv,
        threadId: bookingOneThread,
      },
      {
        linkedType: "booking",
        linkedId: "b2",
        conversationId: bookingTwoConv,
        threadId: null,
      },
    ]);
    expect(results.limited).toEqual([
      {
        linkedType: "booking",
        linkedId: "b1",
        conversationId: bookingOneConv,
        threadId: bookingOneThread,
      },
    ]);
    expect(results.orgB).toEqual([
      {
        linkedType: "booking",
        linkedId: "b1",
        conversationId: orgBBookingOneConv,
        threadId: orgBBookingOneThread,
      },
    ]);
    expect(results.empty).toEqual([]);

    // Validation bounds: reject over-cap entity batches and invalid limits.
    const tooMany = Array.from(
      { length: MAX_CONVERSATION_LOCATOR_BATCH + 1 },
      (_, i) => ({ linkedType: "booking", linkedId: `overflow-${i}` }),
    );
    await expect(
      ctx.t.run((c) =>
        listConversationLocatorsForEntities(c, {
          organizationId: orgA,
          entities: tooMany,
        }),
      ),
    ).rejects.toThrow(
      new RegExp(
        `At most ${MAX_CONVERSATION_LOCATOR_BATCH} conversation locator entities`,
      ),
    );
    for (const badLimit of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      MAX_CONVERSATION_LOCATOR_BATCH + 1,
    ]) {
      await expect(
        ctx.t.run((c) =>
          listConversationLocatorsForEntities(c, {
            organizationId: orgA,
            entities: [{ linkedType: "booking", linkedId: "b1" }],
            limit: badLimit,
          }),
        ),
      ).rejects.toThrow(/limit must be an integer in \[1, 500\]/);
    }
  });
});
