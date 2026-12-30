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
  postSystemMessage,
  removeOrgMemberCommsAccess,
  requireConversationForActor,
} from "../convex/comms/service";
import { createExtraUser, insertOrg } from "./fixtures";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type OrgId = Id<"organizations">;
type ConvId = Id<"commsConversations">;
type ThreadId = Id<"commsThreads">;
type Entry = {
  linkedType: string;
  linkedId: string;
  conversationId: ConvId;
  threadId: ThreadId | null;
};
const insertLinked = (
  t: Ctx["t"],
  org: OrgId,
  title: string,
  linkedType: string,
  linkedId: string,
) =>
  t.run((c) =>
    c.db.insert("commsConversations", {
      organizationId: org,
      title,
      kind: "linked",
      visibility: "private",
      linkedType,
      linkedId,
      archived: false,
    }),
  );
const insertThread = (
  t: Ctx["t"],
  org: OrgId,
  conversationId: ConvId,
  title: string,
) =>
  t.run((c) =>
    c.db.insert("commsThreads", {
      organizationId: org,
      conversationId,
      title,
      archived: false,
      messageCount: 0,
    }),
  );
const entry = (
  linkedType: string,
  linkedId: string,
  conversationId: ConvId,
  threadId: ThreadId | null,
): Entry => ({ linkedType, linkedId, conversationId, threadId });
const linkThreads = (ctx: Ctx) => ({
  linked: (org: OrgId, title: string, kind: string, id: string) =>
    insertLinked(ctx.t, org, title, kind, id),
  thread: (org: OrgId, conversationId: ConvId, title: string) =>
    insertThread(ctx.t, org, conversationId, title),
});
const listLocators = (
  ctx: Ctx,
  org: OrgId,
  extra:
    | {
        entities: Array<{ linkedType: string; linkedId: string }>;
        limit?: number;
      }
    | { linkedType: string; linkedIds: string[]; limit?: number },
) =>
  ctx.t.run((c) =>
    listConversationLocatorsForEntities(c, { organizationId: org, ...extra }),
  );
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
    const orgA = await insertOrg(ctx.t, "Comms Offboard A");
    const orgB = await insertOrg(ctx.t, "Comms Offboard B");
    const other = await createExtraUser(
      ctx,
      "comms-offboard-other",
      "Comms Other",
      "comms-other@example.test",
    );
    // 105 direct memberships in orgA forces the bounded 100-row drain loop past
    // its first batch; plus rows for another user and another org.
    const { orgBConversationId } = await ctx.t.run(async (c) => {
      const addChannel = (organizationId: OrgId, title: string) =>
        c.db.insert("commsConversations", {
          organizationId,
          title,
          kind: "channel",
          visibility: "private",
          archived: false,
        });
      const addMember = (
        organizationId: OrgId,
        conversationId: ConvId,
        userProfileId: Id<"userProfile">,
      ) =>
        c.db.insert("commsMembers", {
          organizationId,
          conversationId,
          userProfileId,
        });
      const orgAConversationIds: ConvId[] = [];
      for (let i = 0; i < 105; i += 1) {
        const conversationId = await addChannel(orgA, `Offboard Chat ${i}`);
        orgAConversationIds.push(conversationId);
        await addMember(orgA, conversationId, ctx.harleyId);
      }
      const shared = orgAConversationIds[0] as ConvId;
      await addMember(orgA, shared, other.id);
      const orgBConversationId = await addChannel(orgB, "Other Org Chat");
      await addMember(orgB, orgBConversationId, ctx.harleyId);
      return { orgBConversationId };
    });
    const removeHarley = () =>
      ctx.t.run((c) =>
        removeOrgMemberCommsAccess(c, {
          organizationId: orgA,
          userProfileId: ctx.harleyId,
        }),
      );
    expect(await removeHarley()).toEqual({ removedMemberRows: 105 });
    const remaining = await ctx.t.run(async (c) => {
      const memberRows = (orgId: OrgId, userId: Id<"userProfile">) =>
        c.db
          .query("commsMembers")
          .withIndex("by_org_user", (q) =>
            q.eq("organizationId", orgId).eq("userProfileId", userId),
          )
          .collect();
      return {
        targetOrgRows: await memberRows(orgA, ctx.harleyId),
        otherUserRows: await memberRows(orgA, other.id),
        otherOrgRows: await memberRows(orgB, ctx.harleyId),
      };
    });
    expect(remaining.targetOrgRows).toHaveLength(0);
    expect(remaining.otherUserRows).toHaveLength(1);
    expect(remaining.otherOrgRows).toHaveLength(1);
    expect(remaining.otherOrgRows[0]?.conversationId).toBe(orgBConversationId);
    // Idempotent replay removes nothing.
    expect(await removeHarley()).toEqual({ removedMemberRows: 0 });
  });
  test("getConversationLocatorForEntity returns conversation/first-thread fields scoped by org and link", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx.t, "Comms Locator A");
    const orgB = await insertOrg(ctx.t, "Comms Locator B");
    const { linked, thread } = linkThreads(ctx);
    const orgAConversationId = await linked(
      orgA,
      "Booking One",
      "booking",
      "booking-1",
    );
    const firstThreadId = await thread(orgA, orgAConversationId, "First");
    await new Promise((resolve) => setTimeout(resolve, 2));
    await thread(orgA, orgAConversationId, "Second");
    // Same linked id under another linkedType and a threadless conversation
    // must not alter booking resolution.
    await linked(orgA, "Resource Same Id", "resource", "booking-1");
    const threadlessConversationId = await linked(
      orgA,
      "Threadless Booking",
      "booking",
      "booking-2",
    );
    const orgBConversationId = await linked(
      orgB,
      "Other Org Booking One",
      "booking",
      "booking-1",
    );
    const orgBThreadId = await thread(orgB, orgBConversationId, "Other Thread");
    const loc = (org: OrgId, linkedType: string, linkedId: string) =>
      ctx.t.run((c) =>
        getConversationLocatorForEntity(c, {
          organizationId: org,
          linkedType,
          linkedId,
        }),
      );
    const results = {
      orgABookingOne: await loc(orgA, "booking", "booking-1"),
      orgABookingTwo: await loc(orgA, "booking", "booking-2"),
      orgAResource: await loc(orgA, "resource", "booking-1"),
      missing: await loc(orgA, "booking", "missing"),
      crossOrg: await loc(orgB, "booking", "booking-1"),
      wrongTypeCovered: await loc(orgA, "event", "booking-1"),
    };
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
    const orgA = await insertOrg(ctx.t, "Comms Batch A");
    const orgB = await insertOrg(ctx.t, "Comms Batch B");
    const { linked, thread } = linkThreads(ctx);
    const bookingOneConv = await linked(
      orgA,
      "Batch Booking One",
      "booking",
      "b1",
    );
    const bookingOneThread = await thread(orgA, bookingOneConv, "Updates");
    const bookingTwoConv = await linked(
      orgA,
      "Batch Booking Two",
      "booking",
      "b2",
    );
    const resourceConv = await linked(orgA, "Batch Resource", "resource", "r1");
    const resourceThread = await thread(orgA, resourceConv, "Resource Updates");
    // Cross-org row with the same linkedType/linkedId must never be returned
    // for orgA and must resolve for orgB.
    const orgBBookingOneConv = await linked(
      orgB,
      "Other Org Booking One",
      "booking",
      "b1",
    );
    const orgBBookingOneThread = await thread(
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
    const results = {
      orgA: await listLocators(ctx, orgA, { entities }),
      byLinkedIds: await listLocators(ctx, orgA, {
        linkedType: "booking",
        linkedIds: ["b1", "b2", "missing"],
      }),
      limited: await listLocators(ctx, orgA, { entities, limit: 1 }),
      orgB: await listLocators(ctx, orgB, {
        entities: [{ linkedType: "booking", linkedId: "b1" }],
      }),
      empty: await listLocators(ctx, orgA, { entities: [] }),
    };
    expect(results.orgA).toEqual([
      entry("booking", "b1", bookingOneConv, bookingOneThread),
      entry("booking", "b2", bookingTwoConv, null),
      entry("resource", "r1", resourceConv, resourceThread),
    ]);
    expect(results.byLinkedIds).toEqual([
      entry("booking", "b1", bookingOneConv, bookingOneThread),
      entry("booking", "b2", bookingTwoConv, null),
    ]);
    expect(results.limited).toEqual([
      entry("booking", "b1", bookingOneConv, bookingOneThread),
    ]);
    expect(results.orgB).toEqual([
      entry("booking", "b1", orgBBookingOneConv, orgBBookingOneThread),
    ]);
    expect(results.empty).toEqual([]);
    // Validation bounds: reject over-cap entity batches and invalid limits.
    const tooMany = Array.from(
      { length: MAX_CONVERSATION_LOCATOR_BATCH + 1 },
      (_, i) => ({ linkedType: "booking", linkedId: `overflow-${i}` }),
    );
    await expect(
      listLocators(ctx, orgA, { entities: tooMany }),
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
        listLocators(ctx, orgA, {
          entities: [{ linkedType: "booking", linkedId: "b1" }],
          limit: badLimit,
        }),
      ).rejects.toThrow(/limit must be an integer in \[1, 500\]/);
    }
  });
});
