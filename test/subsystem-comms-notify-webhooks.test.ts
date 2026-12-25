// T6 subsystem regression suite: comms chat/presence, notification queue,
// reminders, templates/settings/preferences/announcements, webhook endpoints
// and delivery, Resend webhook HTTP edge cases, and cron schedule invariants.

import { Webhook } from "standardwebhooks";
import { afterEach, describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  ensureEntityConversation,
  postSystemMessage,
} from "../convex/comms/chat";
import { DEFAULT_NOTIFICATION_TEMPLATES } from "../convex/notify/templateData";
import { resolveTemplate } from "../convex/notify/templates";
import { verifyWebhookSignature } from "../shared/webhook";
import { wallPartsAt, wallTimeToEpoch } from "../shared/zonedTime";
import {
  flushScheduledFunctions,
  resolveTestSubject,
  setupUsers,
} from "./helper";
import {
  disableUnmoderatedTextForTests,
  enableUnmoderatedTextForTests,
  isUnmoderatedTextForTestsEnabled,
  withEnv,
} from "./testEnv";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type BaseCtx = Ctx;

// Runtime-constructed fake Svix/Resend test secret (avoids literal secret
// scanner hits for the shared `whsec_` prefix used by Stripe/Svix).
const VALID_WEBHOOK_SECRET = [
  "whsec",
  Buffer.from("t6-webhook-secret-32-bytes-long").toString("base64"),
].join("_");

function must<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`T6 fixture missing: ${label}`);
  }
  return value;
}

async function createOrg(
  ctx: BaseCtx,
  name: string,
  options?: { timeZone?: string },
): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name, ...(options?.timeZone ? { timeZone: options.timeZone } : {}) },
  );
  return created.organizationId as Id<"organizations">;
}

async function profileBySubject(
  t: BaseCtx["t"],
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
  return must(id, `profile subject ${subject}`);
}

async function ensureMembership(
  ctx: BaseCtx,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
  role: "owner" | "admin" | "staff" | "member" = "member",
  status: "active" | "suspended" = "active",
): Promise<Id<"memberships">> {
  const existing = await ctx.t.run(async (c) => {
    const row = await c.db
      .query("memberships")
      .withIndex("by_org_user", (q) =>
        q
          .eq("organizationId", organizationId)
          .eq("userProfileId", userProfileId),
      )
      .first();
    if (row) return row._id;
    return c.db.insert("memberships", {
      organizationId,
      userProfileId,
      role,
      status,
    });
  });
  return existing;
}

async function createActor(
  ctx: BaseCtx,
  userId: string,
  name: string,
  email: string,
  options?: {
    privileges?: Array<"platform.admin" | "org.create">;
    accountStatus?: "active" | "suspended";
    banExpiresAt?: number;
  },
) {
  const id = await ctx.t.run((c) =>
    c.db.insert("userProfile", {
      userId,
      name,
      email,
      privileges: options?.privileges ?? [],
      accountStatus: options?.accountStatus ?? "active",
      ...(options?.banExpiresAt !== undefined
        ? { banExpiresAt: options.banExpiresAt }
        : {}),
    }),
  );
  return { id, t: ctx.t.withIdentity({ subject: userId, name }) };
}

async function setupOrgWithMember(
  ctx: BaseCtx,
  name: string,
  options?: { timeZone?: string },
) {
  const organizationId = await createOrg(ctx, name, options);
  const harleyId = await profileBySubject(ctx.t, "1");
  await ensureMembership(ctx, organizationId, harleyId, "member");
  return { organizationId, harleyId };
}

async function insertFile(
  ctx: BaseCtx,
  args: {
    organizationId?: Id<"organizations">;
    uploaderId: Id<"userProfile">;
    name: string;
    moderationStatus?: "pending" | "clean" | "flagged" | "failed" | "skipped";
  },
): Promise<{ fileId: Id<"fileRecords">; storageId: Id<"_storage"> }> {
  const storageId = await ctx.t.run((c) =>
    c.storage.store(new Blob([args.name], { type: "image/png" })),
  );
  const fileId = await ctx.t.run((c) =>
    c.db.insert("fileRecords", {
      ...(args.organizationId !== undefined
        ? { organizationId: args.organizationId }
        : {}),
      storageId,
      originalName: args.name,
      mimeType: "image/png",
      status: args.moderationStatus === "flagged" ? "flagged" : "pending",
      moderationStatus: args.moderationStatus ?? "clean",
      uploadedBy: args.uploaderId,
    }),
  );
  return { fileId, storageId };
}

async function insertBooking(
  ctx: BaseCtx,
  args: {
    organizationId: Id<"organizations">;
    participantProfileId: Id<"userProfile">;
    status?:
      | "pending"
      | "approved"
      | "rejected"
      | "completed"
      | "cancelled"
      | "paid"
      | "claimed";
    kind?: "event" | "service_job" | "resource_booking";
    occurrenceId?: Id<"occurrences">;
    title?: string;
    createdAt?: number;
  },
): Promise<Id<"bookings">> {
  return ctx.t.run((c) =>
    c.db.insert("bookings", {
      organizationId: args.organizationId,
      kind: args.kind ?? "service_job",
      ...(args.occurrenceId !== undefined
        ? { occurrenceId: args.occurrenceId }
        : {}),
      participantProfileId: args.participantProfileId,
      title: args.title ?? "T6 booking",
      description: "",
      notes: "",
      status: args.status ?? "pending",
      totalCents: 1000,
      totalPaidCents: 0,
      stockAllocated: false,
      createdAt: args.createdAt ?? Date.now(),
    }),
  );
}

async function insertOccurrenceFixture(
  ctx: BaseCtx,
  args: {
    organizationId: Id<"organizations">;
    startsAt?: number;
    status?: "scheduled" | "cancelled" | "completed";
  },
) {
  const startsAt = args.startsAt ?? Date.now() + 7 * 86_400_000;
  return ctx.t.run(async (c) => {
    const eventTypeId = await c.db.insert("eventTypes", {
      organizationId: args.organizationId,
      name: "T6 Event",
      slug: `t6-event-${startsAt}`,
      description: "",
      timeZone: "UTC",
      durationMinutes: 60,
      capacity: 10,
      visibility: "public",
      registrationMode: "open",
      availability: "available",
      status: "active",
    });
    const eventSeriesId = await c.db.insert("eventSeries", {
      organizationId: args.organizationId,
      eventTypeId,
      firstStartTime: startsAt,
      firstEndTime: startsAt + 3_600_000,
      status: "active",
    });
    const occurrenceId = await c.db.insert("occurrences", {
      organizationId: args.organizationId,
      eventSeriesId,
      eventTypeId,
      startsAt,
      endsAt: startsAt + 3_600_000,
      capacity: 10,
      registeredCount: 0,
      status: args.status ?? "scheduled",
      resourceIds: [],
      materialIds: [],
    });
    return { eventTypeId, eventSeriesId, occurrenceId };
  });
}

async function insertReminder(
  ctx: BaseCtx,
  args: {
    organizationId: Id<"organizations">;
    recipientProfileId: Id<"userProfile">;
    aggregateType?: string;
    aggregateId?: string;
    reminderKey?: string;
    referenceTime: number;
    offsetMinutesBefore?: number;
    fireAt: number;
    channel?: "email" | "inApp";
    status?: "scheduled" | "dispatched" | "cancelled" | "failed";
    context?: string;
    attempts?: number;
    nextAttemptAt?: number;
    idempotencyKey?: string;
    lastError?: string;
    dispatchedAt?: number;
  },
): Promise<Id<"reminders">> {
  return ctx.t.run((c) =>
    c.db.insert("reminders", {
      organizationId: args.organizationId,
      recipientProfileId: args.recipientProfileId,
      aggregateType: args.aggregateType ?? "review",
      aggregateId: args.aggregateId ?? "aggregate",
      reminderKey: args.reminderKey ?? "booking.upcoming",
      referenceTime: args.referenceTime,
      offsetMinutesBefore: args.offsetMinutesBefore ?? 60,
      fireAt: args.fireAt,
      channel: args.channel ?? "email",
      status: args.status ?? "scheduled",
      idempotencyKey: args.idempotencyKey ?? `t6-rem-${args.fireAt}`,
      context:
        args.context ??
        JSON.stringify({
          bookingTitle: "T6",
          participantName: "Harley",
          startsAt: new Date(args.referenceTime).toISOString(),
        }),
      attempts: args.attempts ?? 0,
      ...(args.nextAttemptAt !== undefined
        ? { nextAttemptAt: args.nextAttemptAt }
        : {}),
      ...(args.lastError !== undefined ? { lastError: args.lastError } : {}),
      ...(args.dispatchedAt !== undefined
        ? { dispatchedAt: args.dispatchedAt }
        : {}),
    }),
  );
}

async function insertNotification(
  ctx: BaseCtx,
  args: {
    organizationId: Id<"organizations">;
    recipientProfileId: Id<"userProfile">;
    channel?: "email" | "inApp";
    templateKey?: string;
    eventType?: string;
    aggregateType?: string;
    aggregateId?: string;
    status?: "pending" | "sent" | "deadLetter" | "cancelled";
    fireAt?: number;
    nextAttemptAt?: number;
    idempotencyKey?: string;
    subject?: string;
    body?: string;
    payload?: string;
    attempts?: number;
    lastError?: string;
  },
): Promise<Id<"notifications">> {
  const fireAt = args.fireAt ?? Date.now();
  return ctx.t.run((c) =>
    c.db.insert("notifications", {
      organizationId: args.organizationId,
      recipientProfileId: args.recipientProfileId,
      channel: args.channel ?? "email",
      templateKey: args.templateKey ?? "booking.created",
      eventType: args.eventType ?? "booking.created",
      ...(args.aggregateType !== undefined
        ? { aggregateType: args.aggregateType }
        : {}),
      ...(args.aggregateId !== undefined
        ? { aggregateId: args.aggregateId }
        : {}),
      subject: args.subject ?? "T6 subject",
      body: args.body ?? "T6 body",
      payload:
        args.payload ??
        JSON.stringify({
          bookingTitle: "T6",
          participantName: "Harley",
          totalCents: 100,
          kind: "event",
        }),
      status: args.status ?? "pending",
      idempotencyKey: args.idempotencyKey ?? `t6-notif-${fireAt}`,
      fireAt,
      nextAttemptAt: args.nextAttemptAt ?? fireAt,
      attempts: args.attempts ?? 0,
      ...(args.lastError !== undefined ? { lastError: args.lastError } : {}),
    }),
  );
}

async function auditRows(ctx: BaseCtx, organizationId: Id<"organizations">) {
  return ctx.t.run((c) =>
    c.db
      .query("auditEvents")
      .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
      .collect(),
  );
}

afterEach(() => {
  if (isUnmoderatedTextForTestsEnabled()) disableUnmoderatedTextForTests();
});

describe("T6 comms chat access, roles, and lifecycle", () => {
  test("visibility × role × suspension × org access matrix and presence gates", async () => {
    const ctx = await setupUsers();
    const orgA = await createOrg(ctx, "T6 Comms Matrix Org A");
    const orgB = await createOrg(ctx, "T6 Comms Matrix Org B");
    const harleyId = await profileBySubject(ctx.t, "1");
    await ensureMembership(ctx, orgA, harleyId, "member");
    const dana = await createActor(
      ctx,
      "t6-dana",
      "Dana T6",
      "t6-dana@example.test",
    );
    await ensureMembership(ctx, orgA, dana.id, "member");
    const staff = await createActor(
      ctx,
      "t6-staff",
      "Staff T6",
      "t6-staff@example.test",
    );
    await ensureMembership(ctx, orgA, staff.id, "staff");
    const suspendedProfile = await createActor(
      ctx,
      "t6-suspended",
      "Suspended T6",
      "t6-suspended@example.test",
      { accountStatus: "suspended" },
    );
    await ensureMembership(ctx, orgA, suspendedProfile.id, "member");
    const expiredBan = await createActor(
      ctx,
      "t6-expired-ban",
      "Expired Ban T6",
      "t6-expired@example.test",
      { accountStatus: "suspended", banExpiresAt: Date.now() - 60_000 },
    );
    await ensureMembership(ctx, orgA, expiredBan.id, "member");
    const suspendedMembershipActor = await createActor(
      ctx,
      "t6-suspended-membership",
      "Suspended Membership T6",
      "t6-susp-mem@example.test",
    );
    await ensureMembership(
      ctx,
      orgA,
      suspendedMembershipActor.id,
      "member",
      "suspended",
    );
    const otherOrgMember = await createActor(
      ctx,
      "t6-other-org",
      "Other Org T6",
      "t6-other@example.test",
    );
    await ensureMembership(ctx, orgB, otherOrgMember.id, "member");

    const { conversationId: privateId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      {
        organizationId: orgA,
        title: "Private Matrix",
        memberProfileIds: [harleyId],
      },
    );
    const { threadId: privateThreadId } = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      {
        organizationId: orgA,
        conversationId: privateId,
        title: "Private Thread",
      },
    );
    const { conversationId: orgVisibleId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      {
        organizationId: orgA,
        title: "Org Wide",
        visibility: "org",
        memberProfileIds: [harleyId],
      },
    );
    const { threadId: orgThreadId } = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      {
        organizationId: orgA,
        conversationId: orgVisibleId,
        title: "Org Thread",
      },
    );

    // Anonymous / suspended / suspended-membership / other-org all denied.
    await expect(
      ctx.t.query(api.comms.chat.listConversations, { organizationId: orgA }),
    ).rejects.toThrow(/Unauthenticated/);
    for (const actor of [suspendedProfile, suspendedMembershipActor]) {
      await expect(
        actor.t.query(api.comms.chat.listConversations, {
          organizationId: orgA,
        }),
      ).rejects.toThrow(/suspended/);
    }
    await expect(
      otherOrgMember.t.query(api.comms.chat.listConversations, {
        organizationId: orgA,
      }),
    ).rejects.toThrow(/Not a member of this organization/);
    await expect(
      ctx.tAera.query(api.comms.chat.listConversations, {
        organizationId: orgA,
      }),
    ).rejects.toThrow(/Not a member of this organization/);
    // Expired suspension ban is treated as active (sees org-visible only).
    const expiredBanList = await expiredBan.t.query(
      api.comms.chat.listConversations,
      { organizationId: orgA },
    );
    expect(expiredBanList.map((c) => c._id)).toEqual([orgVisibleId]);

    // Archived organization rejected by authz wrapper.
    const orgArchived = await createOrg(ctx, "T6 Comms Archived Org");
    await ensureMembership(ctx, orgArchived, harleyId, "member");
    await ctx.t.run((c) =>
      c.db.patch("organizations", orgArchived, { status: "archived" }),
    );
    await expect(
      ctx.tHarley.query(api.comms.chat.listConversations, {
        organizationId: orgArchived,
      }),
    ).rejects.toThrow(/Organization archived/);

    // Private non-member: denied reads/writes, excluded from listConversations.
    await expect(
      dana.t.query(api.comms.chat.listThreads, {
        organizationId: orgA,
        conversationId: privateId,
      }),
    ).rejects.toThrow(/not-a-room-member/);
    await expect(
      dana.t.query(api.comms.chat.listMessages, {
        organizationId: orgA,
        threadId: privateThreadId,
      }),
    ).rejects.toThrow(/not-a-room-member/);
    await expect(
      dana.t.mutation(api.comms.chat.sendMessage, {
        organizationId: orgA,
        conversationId: privateId,
        threadId: privateThreadId,
        content: "intrude",
      }),
    ).rejects.toThrow(/not-a-room-member/);
    await expect(
      dana.t.mutation(api.comms.presence.heartbeat, {
        organizationId: orgA,
        conversationId: privateId,
      }),
    ).rejects.toThrow(/not-a-room-member/);

    // Staff tier can participate in private conversations even without membership.
    const staffThreads = await staff.t.query(api.comms.chat.listThreads, {
      organizationId: orgA,
      conversationId: privateId,
    });
    expect(staffThreads.map((t) => t._id)).toEqual([privateThreadId]);
    const staffSent = await staff.t.mutation(api.comms.chat.sendMessage, {
      organizationId: orgA,
      conversationId: privateId,
      threadId: privateThreadId,
      content: "staff message",
    });
    expect(staffSent.deduplicated).toBe(false);

    // Member non-participant: private excluded, org-visible included and writable.
    const danaList = await dana.t.query(api.comms.chat.listConversations, {
      organizationId: orgA,
    });
    expect(danaList.map((c) => c._id)).toEqual([orgVisibleId]);
    expect(danaList[0]).toMatchObject({ isMember: false, visibility: "org" });
    const orgThreads = await dana.t.query(api.comms.chat.listThreads, {
      organizationId: orgA,
      conversationId: orgVisibleId,
    });
    expect(orgThreads.map((t) => t._id)).toEqual([orgThreadId]);
    await dana.t.mutation(api.comms.chat.sendMessage, {
      organizationId: orgA,
      conversationId: orgVisibleId,
      threadId: orgThreadId,
      content: "org visible hello",
    });
    const orgPresence = await dana.t.mutation(api.comms.presence.heartbeat, {
      organizationId: orgA,
      conversationId: orgVisibleId,
      ttlSeconds: 30,
    });
    expect(orgPresence.expiresAt).toBeGreaterThan(Date.now());
    const danaPresenceRow = await ctx.t.run((c) =>
      c.db
        .query("commsPresence")
        .withIndex("by_conversation_user", (q) =>
          q.eq("conversationId", orgVisibleId).eq("userProfileId", dana.id),
        )
        .first(),
    );
    expect(danaPresenceRow).toMatchObject({
      organizationId: orgA,
      userProfileId: dana.id,
    });
    // Presence listing is restricted to conversation members; org-visible
    // non-members are not surfaced even if they wrote a presence row.
    const danaPresenceList = await ctx.tMaker.query(
      api.comms.presence.listPresence,
      { organizationId: orgA, conversationId: orgVisibleId },
    );
    expect(danaPresenceList).toEqual([]);

    // Manager-only endpoints reject ordinary members; staff allowed.
    await expect(
      dana.t.mutation(api.comms.chat.updateConversationTitle, {
        organizationId: orgA,
        conversationId: orgVisibleId,
        title: "Not allowed",
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      dana.t.query(api.comms.chat.listAddableMembers, {
        organizationId: orgA,
        conversationId: orgVisibleId,
      }),
    ).rejects.toThrow(/not-a-room-member|insufficient-role/);
    await ctx.tMaker.mutation(api.comms.chat.updateConversationTitle, {
      organizationId: orgA,
      conversationId: privateId,
      title: "  Staff Rename  ",
    });
    const renamed = await ctx.t.run((c) =>
      c.db.get("commsConversations", privateId),
    );
    expect(renamed?.title).toBe("Staff Rename");

    // Archived conversation blocks metadata/write/presence mutations.
    const { conversationId: archivedId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      {
        organizationId: orgA,
        title: "Archived Conv",
        memberProfileIds: [harleyId],
      },
    );
    const { threadId: archivedThreadId } = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      {
        organizationId: orgA,
        conversationId: archivedId,
        title: "Archived Thread",
      },
    );
    await ctx.t.run((c) =>
      c.db.patch("commsConversations", archivedId, { archived: true }),
    );
    await expect(
      ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId: orgA,
        conversationId: archivedId,
        threadId: archivedThreadId,
        content: "nope",
      }),
    ).rejects.toThrow(/Conversation is archived/);
    await expect(
      ctx.tMaker.mutation(api.comms.chat.createThread, {
        organizationId: orgA,
        conversationId: archivedId,
        title: "new thread",
      }),
    ).rejects.toThrow(/Conversation is archived/);
    await expect(
      ctx.tMaker.mutation(api.comms.chat.updateConversationTitle, {
        organizationId: orgA,
        conversationId: archivedId,
        title: "renamed",
      }),
    ).rejects.toThrow(/Conversation is archived/);
    await expect(
      ctx.tMaker.mutation(api.comms.chat.addConversationMember, {
        organizationId: orgA,
        conversationId: archivedId,
        userProfileId: dana.id,
      }),
    ).rejects.toThrow(/Conversation is archived/);
    await expect(
      ctx.tMaker.mutation(api.comms.chat.removeConversationMember, {
        organizationId: orgA,
        conversationId: archivedId,
        userProfileId: harleyId,
      }),
    ).rejects.toThrow(/Conversation is archived/);
    await expect(
      ctx.tHarley.mutation(api.comms.presence.heartbeat, {
        organizationId: orgA,
        conversationId: archivedId,
      }),
    ).rejects.toThrow(/Conversation is archived/);

    // Closed booking-linked conversation rejects all writes and guards.
    const bookingId = await insertBooking(ctx, {
      organizationId: orgA,
      participantProfileId: harleyId,
      status: "cancelled",
    });
    const closedConvId = await ctx.t.run((c) =>
      c.db.insert("commsConversations", {
        organizationId: orgA,
        title: "Closed Booking Conv",
        kind: "linked",
        visibility: "private",
        linkedType: "booking",
        linkedId: String(bookingId),
        createdBy: ctx.makerId,
        archived: false,
      }),
    );
    await ensureMembership(ctx, orgA, ctx.makerId, "owner");
    const closedThreadId = await ctx.t.run((c) =>
      c.db.insert("commsThreads", {
        organizationId: orgA,
        conversationId: closedConvId,
        title: "Closed Thread",
        createdBy: ctx.makerId,
        archived: false,
        messageCount: 0,
      }),
    );
    await ctx.t.run((c) =>
      c.db.insert("commsMembers", {
        organizationId: orgA,
        conversationId: closedConvId,
        userProfileId: harleyId,
      }),
    );
    await expect(
      ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId: orgA,
        conversationId: closedConvId,
        threadId: closedThreadId,
        content: "closed",
      }),
    ).rejects.toThrow(/closed for this booking/);
    await expect(
      ctx.tMaker.mutation(api.comms.chat.createThread, {
        organizationId: orgA,
        conversationId: closedConvId,
        title: "closed",
      }),
    ).rejects.toThrow(/closed for this booking/);
    await expect(
      ctx.tMaker.mutation(api.comms.chat.updateConversationTitle, {
        organizationId: orgA,
        conversationId: closedConvId,
        title: "closed",
      }),
    ).rejects.toThrow(/closed for this booking/);
    await expect(
      ctx.tMaker.mutation(api.comms.chat.addConversationMember, {
        organizationId: orgA,
        conversationId: closedConvId,
        userProfileId: dana.id,
      }),
    ).rejects.toThrow(/closed for this booking/);
    await expect(
      ctx.tMaker.mutation(api.comms.chat.removeConversationMember, {
        organizationId: orgA,
        conversationId: closedConvId,
        userProfileId: harleyId,
      }),
    ).rejects.toThrow(/closed for this booking/);

    // Wrong org ids surface explicit not-found errors for conversation/thread.
    await ensureMembership(ctx, orgB, ctx.makerId, "owner");
    await ensureMembership(ctx, orgB, harleyId, "member");
    await expect(
      ctx.tMaker.mutation(api.comms.chat.updateConversationTitle, {
        organizationId: orgB,
        conversationId: privateId,
        title: "cross org",
      }),
    ).rejects.toThrow(/Conversation not found in this organization/);
    await expect(
      ctx.tMaker.query(api.comms.chat.listMessages, {
        organizationId: orgB,
        threadId: privateThreadId,
      }),
    ).rejects.toThrow(/Thread not found in this organization/);
    await expect(
      ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId: orgB,
        conversationId: closedConvId,
        threadId: privateThreadId,
        content: "cross",
      }),
    ).rejects.toThrow(/Conversation not found in this organization/);

    // Non-member private presence listing rejected; org-visible allowed.
    await expect(
      dana.t.query(api.comms.presence.listPresence, {
        organizationId: orgA,
        conversationId: privateId,
      }),
    ).rejects.toThrow(/not-a-room-member/);
    await flushScheduledFunctions(ctx.t);
  });

  test("conversation/thread creation, member guards, title validation, and rate limit", async () => {
    const ctx = await setupUsers();
    const { organizationId, harleyId } = await setupOrgWithMember(
      ctx,
      "T6 Comms Guards Org",
    );
    const dana = await createActor(
      ctx,
      "t6-dana2",
      "Dana Two",
      "t6-dana2@example.test",
    );
    await ensureMembership(ctx, organizationId, dana.id, "member");
    const outsider = await createActor(
      ctx,
      "t6-outsider",
      "Outsider",
      "t6-outsider@example.test",
    );

    // Client cannot create linked conversations or supply link fields.
    // Dedicated actor keeps this validation burst within the create rate limit.
    const guardActor = await createActor(
      ctx,
      "t6-guard",
      "Guard Actor",
      "t6-guard@example.test",
    );
    await ensureMembership(ctx, organizationId, guardActor.id, "member");
    await expect(
      guardActor.t.mutation(api.comms.chat.createConversation, {
        organizationId,
        title: "linked",
        linkedType: "booking",
      }),
    ).rejects.toThrow(/system-managed/);
    await expect(
      guardActor.t.mutation(api.comms.chat.createConversation, {
        organizationId,
        title: "linked",
        linkedId: "x",
      }),
    ).rejects.toThrow(/system-managed/);
    await expect(
      guardActor.t.mutation(api.comms.chat.createConversation, {
        organizationId,
        title: "linked",
        kind: "linked",
      }),
    ).rejects.toThrow(/only be created by the system/);
    // Title + member caps + active-member validation.
    for (const badTitle of ["   ", "x".repeat(201)]) {
      await expect(
        guardActor.t.mutation(api.comms.chat.createConversation, {
          organizationId,
          title: badTitle,
        }),
      ).rejects.toThrow(/title/);
    }
    await expect(
      guardActor.t.mutation(api.comms.chat.createConversation, {
        organizationId,
        title: "too many",
        memberProfileIds: Array.from({ length: 101 }, () => harleyId),
      }),
    ).rejects.toThrow(/At most 100 initial members/);
    const nonMemberErr = await guardActor.t
      .mutation(api.comms.chat.createConversation, {
        organizationId,
        title: "outsider",
        memberProfileIds: [outsider.id],
      })
      .then(
        () => null,
        (e: unknown) => (e instanceof Error ? e.message : String(e)),
      );
    expect(nonMemberErr).toMatch(/not an active member/);
    // Suspended membership and suspended profile produce the same oracle-free error.
    const suspMemberProfile = await createActor(
      ctx,
      "t6-susp-mem-2",
      "Susp Mem",
      "t6-susp-mem2@example.test",
    );
    await ensureMembership(
      ctx,
      organizationId,
      suspMemberProfile.id,
      "member",
      "suspended",
    );
    const suspProfile = await createActor(
      ctx,
      "t6-susp-prof-2",
      "Susp Prof",
      "t6-susp-prof2@example.test",
      { accountStatus: "suspended" },
    );
    await ensureMembership(ctx, organizationId, suspProfile.id, "member");
    for (const badId of [suspMemberProfile.id, suspProfile.id]) {
      const err = await guardActor.t
        .mutation(api.comms.chat.createConversation, {
          organizationId,
          title: "suspended member",
          memberProfileIds: [badId],
        })
        .then(
          () => null,
          (e: unknown) => (e instanceof Error ? e.message : String(e)),
        );
      expect(err).toBe(nonMemberErr);
    }
    // Fresh org/actor for rate-limit test (createConversation capacity 10).
    const rateOrg = await createOrg(ctx, "T6 Chat Rate Org");
    const rateActor = await createActor(
      ctx,
      "t6-rate-actor",
      "Rate Actor",
      "t6-rate@example.test",
    );
    await ensureMembership(ctx, rateOrg, rateActor.id, "member");
    for (let i = 0; i < 10; i++) {
      await rateActor.t.mutation(api.comms.chat.createConversation, {
        organizationId: rateOrg,
        title: `rate-${i}`,
      });
    }
    await expect(
      rateActor.t.mutation(api.comms.chat.createConversation, {
        organizationId: rateOrg,
        title: "rate-overflow",
      }),
    ).rejects.toThrow(/rate|limit|too many/i);

    // Direct/org visibility + member management by creator.
    const created = await ctx.tHarley.mutation(
      api.comms.chat.createConversation,
      {
        organizationId,
        title: "  Creator Channel  ",
        kind: "direct",
        visibility: "org",
        memberProfileIds: [dana.id, dana.id],
      },
    );
    const convRow = await ctx.t.run((c) =>
      c.db.get("commsConversations", created.conversationId),
    );
    expect(convRow).toMatchObject({
      title: "Creator Channel",
      kind: "direct",
      visibility: "org",
      createdBy: harleyId,
      archived: false,
    });
    const memberRows = await ctx.t.run((c) =>
      c.db
        .query("commsMembers")
        .withIndex("by_conversation_user", (q) =>
          q.eq("conversationId", created.conversationId),
        )
        .collect(),
    );
    expect(memberRows.map((m) => m.userProfileId).sort()).toEqual(
      [harleyId, dana.id].sort(),
    );
    const auditsBefore = (await auditRows(ctx, organizationId)).length;
    const again = await ctx.tHarley.mutation(
      api.comms.chat.addConversationMember,
      {
        organizationId,
        conversationId: created.conversationId,
        userProfileId: dana.id,
      },
    );
    expect(again.alreadyMember).toBe(true);
    expect((await auditRows(ctx, organizationId)).length).toBe(auditsBefore);
    // Non-member target rejections.
    await expect(
      ctx.tHarley.mutation(api.comms.chat.addConversationMember, {
        organizationId,
        conversationId: created.conversationId,
        userProfileId: outsider.id,
      }),
    ).rejects.toThrow(/not an active member/);
    // Non-creator member cannot manage; creator can add/remove.
    const other = await ctx.tMaker.mutation(api.comms.chat.createConversation, {
      organizationId,
      title: "Maker Channel",
      memberProfileIds: [dana.id],
    });
    await expect(
      dana.t.mutation(api.comms.chat.updateConversationTitle, {
        organizationId,
        conversationId: other.conversationId,
        title: "Dana Hijack",
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tHarley.mutation(api.comms.chat.removeConversationMember, {
        organizationId,
        conversationId: created.conversationId,
        userProfileId: outsider.id,
      }),
    ).rejects.toThrow(/not a member/);
    // Title validation on update.
    for (const badTitle of ["  ", "y".repeat(201)]) {
      await expect(
        ctx.tHarley.mutation(api.comms.chat.updateConversationTitle, {
          organizationId,
          conversationId: created.conversationId,
          title: badTitle,
        }),
      ).rejects.toThrow(/title/);
    }
    // Remove non-last member allowed; removing the last member rejects.
    await ctx.tHarley.mutation(api.comms.chat.removeConversationMember, {
      organizationId,
      conversationId: created.conversationId,
      userProfileId: dana.id,
    });
    await expect(
      ctx.tHarley.mutation(api.comms.chat.removeConversationMember, {
        organizationId,
        conversationId: created.conversationId,
        userProfileId: harleyId,
      }),
    ).rejects.toThrow(/last member/);
    // Solo conversation removal rejected.
    const solo = await ctx.tHarley.mutation(api.comms.chat.createConversation, {
      organizationId,
      title: "Solo",
    });
    await expect(
      ctx.tHarley.mutation(api.comms.chat.removeConversationMember, {
        organizationId,
        conversationId: solo.conversationId,
        userProfileId: harleyId,
      }),
    ).rejects.toThrow(/last member/);
    // Thread creation title validation + error paths.
    for (const badTitle of ["   ", "z".repeat(201)]) {
      await expect(
        ctx.tHarley.mutation(api.comms.chat.createThread, {
          organizationId,
          conversationId: solo.conversationId,
          title: badTitle,
        }),
      ).rejects.toThrow(/title/);
    }
    const thread = await ctx.tHarley.mutation(api.comms.chat.createThread, {
      organizationId,
      conversationId: solo.conversationId,
      title: "  Valid Thread  ",
    });
    const threadRow = await ctx.t.run((c) =>
      c.db.get("commsThreads", thread.threadId),
    );
    expect(threadRow).toMatchObject({
      title: "Valid Thread",
      createdBy: harleyId,
      archived: false,
      messageCount: 0,
    });
    await expect(
      ctx.tMaker.mutation(api.comms.chat.createThread, {
        organizationId,
        conversationId: solo.conversationId,
        title: "OK",
      }),
    ).resolves.toHaveProperty("threadId");
    await flushScheduledFunctions(ctx.t);
  });

  test("listConversations staff/member visibility, ordering tie-breaks, unread cursors, own-message read", async () => {
    const ctx = await setupUsers();
    const { organizationId, harleyId } = await setupOrgWithMember(
      ctx,
      "T6 Comms Listing Org",
    );
    const dana = await createActor(
      ctx,
      "t6-dana3",
      "Dana Three",
      "t6-dana3@example.test",
    );
    await ensureMembership(ctx, organizationId, dana.id, "member");
    const outsider = await createActor(
      ctx,
      "t6-other3",
      "Other Three",
      "t6-other3@example.test",
    );
    const orgOther = await createOrg(ctx, "T6 Comms Listing Other");
    await ensureMembership(ctx, orgOther, outsider.id, "member");

    const createdAtBase = Date.now() + 10_000_000;
    const { convA, threadA1, readA } = await ctx.t.run(async (c) => {
      const convA = await c.db.insert("commsConversations", {
        organizationId,
        title: "A Private",
        kind: "channel",
        visibility: "private",
        createdBy: ctx.makerId,
        archived: false,
      });
      await c.db.insert("commsMembers", {
        organizationId,
        conversationId: convA,
        userProfileId: harleyId,
      });
      const threadA1 = await c.db.insert("commsThreads", {
        organizationId,
        conversationId: convA,
        title: "A1",
        archived: false,
        messageCount: 2,
      });
      const threadA2 = await c.db.insert("commsThreads", {
        organizationId,
        conversationId: convA,
        title: "A2",
        archived: false,
        messageCount: 1,
      });
      const readA = await c.db.insert("commsReads", {
        organizationId,
        threadId: threadA1,
        userProfileId: harleyId,
        lastReadMessageCount: 1,
        lastReadAt: createdAtBase,
      });
      // Same lastMessageAt on both threads; creation order breaks the tie.
      await c.db.patch("commsThreads", threadA1, {
        lastMessageAt: createdAtBase,
      });
      await c.db.patch("commsThreads", threadA2, {
        lastMessageAt: createdAtBase,
      });
      return { convA, threadA1, threadA2, readA };
    });
    // Create convB after convA, then set the same lastMessageAt to exercise
    // creation-time tie-breaking in listConversations sorting.
    const convB = await ctx.t.run((c) =>
      c.db.insert("commsConversations", {
        organizationId,
        title: "B Private",
        kind: "channel",
        visibility: "private",
        createdBy: ctx.makerId,
        archived: false,
      }),
    );
    const convOrg = await ctx.t.run((c) =>
      c.db.insert("commsConversations", {
        organizationId,
        title: "Org Visible",
        kind: "channel",
        visibility: "org",
        createdBy: ctx.makerId,
        archived: false,
      }),
    );
    await ctx.t.run(async (c) => {
      await c.db.patch("commsConversations", convA, {
        lastMessageAt: createdAtBase,
      });
      await c.db.patch("commsConversations", convB, {
        lastMessageAt: createdAtBase,
      });
      const bThread = await c.db.insert("commsThreads", {
        organizationId,
        conversationId: convB,
        title: "B1",
        archived: false,
        messageCount: 0,
      });
      const orgThread = await c.db.insert("commsThreads", {
        organizationId,
        conversationId: convOrg,
        title: "Org1",
        archived: false,
        messageCount: 3,
      });
      await c.db.patch("commsThreads", orgThread, {
        lastMessageAt: createdAtBase,
      });
      await c.db.insert("commsThreads", {
        organizationId,
        conversationId: convOrg,
        title: "Org2",
        archived: false,
        messageCount: 0,
      });
      return { bThread };
    });
    // Archive convB to test archived rows stay listed.
    await ctx.t.run((c) =>
      c.db.patch("commsConversations", convB, { archived: true }),
    );

    // Non-staff (Harley, member of A only): sees A + org visible, not B.
    const harleyList = await ctx.tHarley.query(
      api.comms.chat.listConversations,
      { organizationId },
    );
    expect(harleyList.map((c) => c._id)).toEqual([convA, convOrg]);
    const convAView = must(
      harleyList.find((c) => c._id === convA),
      "convA view",
    );
    expect(convAView).toMatchObject({
      title: "A Private",
      visibility: "private",
      archived: false,
      isMember: true,
      unreadCount: 2,
    });
    // Threads tie-break by creation time desc: A2 was created after A1.
    expect(convAView.threads.map((t) => t.title)).toEqual(["A2", "A1"]);
    const a1 = must(
      convAView.threads.find((t) => t._id === threadA1),
      "thread A1",
    );
    expect(a1.unreadCount).toBe(1);
    const orgView = must(
      harleyList.find((c) => c._id === convOrg),
      "org view",
    );
    expect(orgView).toMatchObject({ isMember: false, visibility: "org" });
    expect(orgView.unreadCount).toBe(3);
    expect(orgView.threads.find((t) => t.title === "Org2")?.unreadCount).toBe(
      0,
    );

    // Staff sees every conversation in the org including private/non-member and archived.
    const staffList = await ctx.tMaker.query(api.comms.chat.listConversations, {
      organizationId,
    });
    expect(staffList.map((c) => c._id)).toEqual([convB, convA, convOrg]);
    const convBView = must(
      staffList.find((c) => c._id === convB),
      "convB view",
    );
    expect(convBView).toMatchObject({ archived: true, isMember: false });
    // Other organization is fully isolated.
    const otherList = await outsider.t.query(api.comms.chat.listConversations, {
      organizationId: orgOther,
    });
    expect(otherList).toEqual([]);
    // Non-member non-staff (Dana) sees org-visible only, can read threads/messages.
    const danaList = await dana.t.query(api.comms.chat.listConversations, {
      organizationId,
    });
    expect(danaList.map((c) => c._id)).toEqual([convOrg]);

    // Unread cursor validation + monotonic behavior + zero-row no-op.
    for (const bad of [-1, 1.5, Number.NaN]) {
      await expect(
        ctx.tHarley.mutation(api.comms.chat.markThreadRead, {
          organizationId,
          threadId: threadA1,
          seenMessageCount: bad,
        }),
      ).rejects.toThrow(/seenMessageCount/);
    }
    const read1 = await ctx.tHarley.mutation(api.comms.chat.markThreadRead, {
      organizationId,
      threadId: threadA1,
      seenMessageCount: 2,
    });
    expect(read1).toEqual({ threadId: threadA1, lastReadMessageCount: 2 });
    const readsAfter = await ctx.t.run((c) =>
      c.db
        .query("commsReads")
        .withIndex("by_thread_user", (q) =>
          q.eq("threadId", threadA1).eq("userProfileId", harleyId),
        )
        .collect(),
    );
    expect(readsAfter).toHaveLength(1);
    expect(readsAfter[0]?._id).toBe(readA);
    // Stale lower count doesn't regress; equal count returns without new audit.
    const auditsBefore = (await auditRows(ctx, organizationId)).filter(
      (a) => a.action === "thread.read",
    ).length;
    const staleRead = await ctx.tHarley.mutation(
      api.comms.chat.markThreadRead,
      {
        organizationId,
        threadId: threadA1,
        seenMessageCount: 1,
      },
    );
    expect(staleRead.lastReadMessageCount).toBe(2);
    const equalRead = await ctx.tHarley.mutation(
      api.comms.chat.markThreadRead,
      {
        organizationId,
        threadId: threadA1,
        readUpToCount: 2,
      },
    );
    expect(equalRead.lastReadMessageCount).toBe(2);
    expect(
      (await auditRows(ctx, organizationId)).filter(
        (a) => a.action === "thread.read",
      ).length,
    ).toBe(auditsBefore);
    // Zero-message thread with no existing cursor returns 0 without a row/audit.
    const freshThread = await ctx.t.run((c) =>
      c.db.insert("commsThreads", {
        organizationId,
        conversationId: convOrg,
        title: "Fresh",
        archived: false,
        messageCount: 0,
      }),
    );
    expect(
      await ctx.tHarley.mutation(api.comms.chat.markThreadRead, {
        organizationId,
        threadId: freshThread,
      }),
    ).toEqual({ threadId: freshThread, lastReadMessageCount: 0 });
    expect(
      await ctx.t.run((c) =>
        c.db
          .query("commsReads")
          .withIndex("by_thread_user", (q) =>
            q.eq("threadId", freshThread).eq("userProfileId", harleyId),
          )
          .collect(),
      ),
    ).toEqual([]);

    // Own message marks the sender read; existing higher read count is preserved.
    const ownConv = await ctx.tHarley.mutation(
      api.comms.chat.createConversation,
      { organizationId, title: "Own Read", memberProfileIds: [dana.id] },
    );
    const ownThread = await ctx.tHarley.mutation(api.comms.chat.createThread, {
      organizationId,
      conversationId: ownConv.conversationId,
      title: "Own Thread",
    });
    const sent = await ctx.tHarley.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId: ownConv.conversationId,
      threadId: ownThread.threadId,
      content: "self message",
    });
    expect(sent.deduplicated).toBe(false);
    const ownRead = await ctx.t.run((c) =>
      c.db
        .query("commsReads")
        .withIndex("by_thread_user", (q) =>
          q.eq("threadId", ownThread.threadId).eq("userProfileId", harleyId),
        )
        .first(),
    );
    expect(ownRead).toMatchObject({ lastReadMessageCount: 1 });
    // Pre-seed a higher read count, then send another message: max preserved.
    await ctx.t.run((c) =>
      c.db.patch("commsReads", must(ownRead, "ownRead")._id, {
        lastReadMessageCount: 10,
      }),
    );
    await ctx.tHarley.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId: ownConv.conversationId,
      threadId: ownThread.threadId,
      content: "second self message",
    });
    const ownReadAfter = await ctx.t.run((c) =>
      c.db
        .query("commsReads")
        .withIndex("by_thread_user", (q) =>
          q.eq("threadId", ownThread.threadId).eq("userProfileId", harleyId),
        )
        .first(),
    );
    expect(ownReadAfter?.lastReadMessageCount).toBe(10);
    await flushScheduledFunctions(ctx.t);
  });

  test("threads/messages validation, pagination filtering, DTO cache, unknown sender, and attachments", async () => {
    enableUnmoderatedTextForTests();
    const ctx = await setupUsers();
    const { organizationId, harleyId } = await setupOrgWithMember(
      ctx,
      "T6 Comms Messages Org",
    );
    const orgOther = await createOrg(ctx, "T6 Comms Messages Other");
    const conversation = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      { organizationId, title: "Messages Conv", memberProfileIds: [harleyId] },
    );
    const otherConversation = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      { organizationId, title: "Other Conv", memberProfileIds: [harleyId] },
    );
    const thread = await ctx.tMaker.mutation(api.comms.chat.createThread, {
      organizationId,
      conversationId: conversation.conversationId,
      title: "Messages Thread",
    });
    const otherThreadSameOrg = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      {
        organizationId,
        conversationId: otherConversation.conversationId,
        title: "Other Thread",
      },
    );
    // listMessages/listThreads/listAddableMembers limit validation.
    for (const bad of [0, 101, 1.5, -1]) {
      await expect(
        ctx.tMaker.query(api.comms.chat.listMessages, {
          organizationId,
          threadId: thread.threadId,
          limit: bad,
        }),
      ).rejects.toThrow(/limit/);
    }
    for (const bad of [0, 201, 1.5]) {
      await expect(
        ctx.tMaker.query(api.comms.chat.listThreads, {
          organizationId,
          conversationId: conversation.conversationId,
          limit: bad,
        }),
      ).rejects.toThrow(/limit/);
    }
    // Send validation: wrong thread, wrong conversation, empty/long content, too many attachments.
    await expect(
      ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId: conversation.conversationId,
        threadId: otherThreadSameOrg.threadId,
        content: "mismatch",
      }),
    ).rejects.toThrow(/Thread does not belong to this conversation/);
    const archivedThread = await ctx.t.run((c) =>
      c.db.insert("commsThreads", {
        organizationId,
        conversationId: conversation.conversationId,
        title: "Archived Thread",
        archived: true,
        messageCount: 0,
      }),
    );
    await expect(
      ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId: conversation.conversationId,
        threadId: archivedThread,
        content: "archived thread",
      }),
    ).rejects.toThrow(/Thread is archived/);
    await expect(
      ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId: conversation.conversationId,
        threadId: thread.threadId,
        content: "   ",
      }),
    ).rejects.toThrow(/content must not be empty/);
    await expect(
      ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId: conversation.conversationId,
        threadId: thread.threadId,
        content: "x".repeat(4001),
      }),
    ).rejects.toThrow(/at most 4000/);
    const fileForAttach = await insertFile(ctx, {
      organizationId,
      uploaderId: ctx.makerId,
      name: "attach-clean.png",
      moderationStatus: "clean",
    });
    await expect(
      ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId: conversation.conversationId,
        threadId: thread.threadId,
        content: "too many files",
        attachmentFileIds: Array.from(
          { length: 11 },
          () => fileForAttach.fileId,
        ),
      }),
    ).rejects.toThrow(/At most 10 attachments/);
    await expect(
      ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId: conversation.conversationId,
        threadId: thread.threadId,
        content: "long request id",
        clientRequestId: "r".repeat(201),
      }),
    ).rejects.toThrow(/clientRequestId/);
    // Whitespace clientRequestId normalizes to absent (no dedup); 200-char accepted.
    const firstNoDedup = await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId: conversation.conversationId,
      threadId: thread.threadId,
      content: "same content",
      clientRequestId: "   ",
    });
    const secondNoDedup = await ctx.tMaker.mutation(
      api.comms.chat.sendMessage,
      {
        organizationId,
        conversationId: conversation.conversationId,
        threadId: thread.threadId,
        content: "same content",
        clientRequestId: "   ",
      },
    );
    expect(secondNoDedup.messageId).not.toBe(firstNoDedup.messageId);
    const longOkRequestId = "q".repeat(200);
    const longSent = await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId: conversation.conversationId,
      threadId: thread.threadId,
      content: "request id max",
      clientRequestId: longOkRequestId,
    });
    expect(longSent.deduplicated).toBe(false);

    // Idempotency collisions: same sender/conv/thread dedups; other sender/thread/conversation do not.
    const dana = await createActor(
      ctx,
      "t6-dana4",
      "Dana Four",
      "t6-dana4@example.test",
    );
    await ensureMembership(ctx, organizationId, dana.id, "member");
    await ctx.tMaker.mutation(api.comms.chat.addConversationMember, {
      organizationId,
      conversationId: conversation.conversationId,
      userProfileId: dana.id,
    });
    const dedup1 = await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId: conversation.conversationId,
      threadId: thread.threadId,
      content: "one",
      clientRequestId: "dedup-key",
    });
    const dedup2 = await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId: conversation.conversationId,
      threadId: thread.threadId,
      content: "different content same id",
      clientRequestId: " dedup-key ",
    });
    expect(dedup2).toEqual({ messageId: dedup1.messageId, deduplicated: true });
    const messageCountAfterDedup = await ctx.t.run((c) =>
      c.db
        .query("commsMessages")
        .withIndex("by_thread", (q) => q.eq("threadId", thread.threadId))
        .collect(),
    );
    expect(
      messageCountAfterDedup.filter(
        (m) => m.content === "different content same id",
      ),
    ).toHaveLength(0);
    const dedupOtherSender = await dana.t.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId: conversation.conversationId,
      threadId: thread.threadId,
      content: "dana same id",
      clientRequestId: "dedup-key",
    });
    expect(dedupOtherSender.messageId).not.toBe(dedup1.messageId);
    const secondThread = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      {
        organizationId,
        conversationId: conversation.conversationId,
        title: "Second Thread",
      },
    );
    const dedupOtherThread = await ctx.tMaker.mutation(
      api.comms.chat.sendMessage,
      {
        organizationId,
        conversationId: conversation.conversationId,
        threadId: secondThread.threadId,
        content: "thread same id",
        clientRequestId: "dedup-key",
      },
    );
    expect(dedupOtherThread.messageId).not.toBe(dedup1.messageId);
    const dedupOtherConv = await ctx.tMaker.mutation(
      api.comms.chat.sendMessage,
      {
        organizationId,
        conversationId: otherConversation.conversationId,
        threadId: otherThreadSameOrg.threadId,
        content: "conv same id",
        clientRequestId: "dedup-key",
      },
    );
    expect(dedupOtherConv.messageId).not.toBe(dedup1.messageId);

    // Attachments: clean file claimed once even with duplicate ids; DTO resolves URL.
    const sentWithFile = await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId: conversation.conversationId,
      threadId: thread.threadId,
      content: "",
      attachmentFileIds: [fileForAttach.fileId, fileForAttach.fileId],
    });
    expect(sentWithFile.deduplicated).toBe(false);
    const claimedFile = await ctx.t.run((c) =>
      c.db.get("fileRecords", fileForAttach.fileId),
    );
    expect(claimedFile).toMatchObject({
      status: "claimed",
      claimedByType: "commsMessage",
      claimedById: sentWithFile.messageId,
      organizationId,
    });
    const dtoList = await ctx.tMaker.query(api.comms.chat.listMessages, {
      organizationId,
      threadId: thread.threadId,
      limit: 100,
    });
    const fileMessage = dtoList.find((m) => m._id === sentWithFile.messageId);
    expect(fileMessage?.files).toHaveLength(1);
    expect(fileMessage?.files[0]).toMatchObject({
      fileId: fileForAttach.fileId,
      fileUrl: expect.any(String),
      fileType: "image/png",
      originalName: "attach-clean.png",
    });
    expect(fileMessage?.fileUrl).toBe(fileMessage?.files[0]?.fileUrl);
    expect(fileMessage?.fileType).toBe("image/png");
    expect(fileMessage?.originalName).toBe("attach-clean.png");
    // Failed claims roll back the entire message transaction.
    const pendingFile = await insertFile(ctx, {
      organizationId,
      uploaderId: ctx.makerId,
      name: "pending.png",
      moderationStatus: "pending",
    });
    const beforeThread = await ctx.t.run((c) =>
      c.db.get("commsThreads", thread.threadId),
    );
    const beforeMessages = await ctx.t.run((c) =>
      c.db
        .query("commsMessages")
        .withIndex("by_thread", (q) => q.eq("threadId", thread.threadId))
        .collect(),
    );
    await expect(
      ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId: conversation.conversationId,
        threadId: thread.threadId,
        content: "pending attach",
        attachmentFileIds: [pendingFile.fileId],
      }),
    ).rejects.toThrow(/still being moderated/);
    const afterThread = await ctx.t.run((c) =>
      c.db.get("commsThreads", thread.threadId),
    );
    expect(afterThread?.messageCount).toBe(beforeThread?.messageCount);
    expect(
      await ctx.t.run((c) =>
        c.db
          .query("commsMessages")
          .withIndex("by_thread", (q) => q.eq("threadId", thread.threadId))
          .collect(),
      ),
    ).toHaveLength(beforeMessages.length);
    const flaggedFile = await insertFile(ctx, {
      organizationId,
      uploaderId: ctx.makerId,
      name: "flagged.png",
      moderationStatus: "flagged",
    });
    await expect(
      ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId: conversation.conversationId,
        threadId: thread.threadId,
        content: "flagged attach",
        attachmentFileIds: [flaggedFile.fileId],
      }),
    ).rejects.toThrow(/flagged/);
    const failedFile = await insertFile(ctx, {
      organizationId,
      uploaderId: ctx.makerId,
      name: "failed.png",
      moderationStatus: "failed",
    });
    await expect(
      ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId: conversation.conversationId,
        threadId: thread.threadId,
        content: "failed attach",
        attachmentFileIds: [failedFile.fileId],
      }),
    ).rejects.toThrow(/moderation failed/);
    const skippedFile = await insertFile(ctx, {
      organizationId,
      uploaderId: ctx.makerId,
      name: "skipped.png",
      moderationStatus: "skipped",
    });
    await withEnv({ ALLOW_UNMODERATED_FILES: undefined }, async () => {
      await expect(
        ctx.tMaker.mutation(api.comms.chat.sendMessage, {
          organizationId,
          conversationId: conversation.conversationId,
          threadId: thread.threadId,
          content: "skipped attach",
          attachmentFileIds: [skippedFile.fileId],
        }),
      ).rejects.toThrow(/refusing to claim/);
    });
    const otherUploader = await createActor(
      ctx,
      "t6-uploader",
      "Other Uploader",
      "t6-uploader@example.test",
    );
    await ensureMembership(ctx, organizationId, otherUploader.id, "member");
    const foreignFile = await insertFile(ctx, {
      organizationId,
      uploaderId: otherUploader.id,
      name: "foreign.png",
      moderationStatus: "clean",
    });
    await expect(
      ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId: conversation.conversationId,
        threadId: thread.threadId,
        content: "foreign attach",
        attachmentFileIds: [foreignFile.fileId],
      }),
    ).rejects.toThrow(/did not upload/);
    const wrongOrgFile = await insertFile(ctx, {
      organizationId: orgOther,
      uploaderId: ctx.makerId,
      name: "wrong-org.png",
      moderationStatus: "clean",
    });
    await expect(
      ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId: conversation.conversationId,
        threadId: thread.threadId,
        content: "wrong org attach",
        attachmentFileIds: [wrongOrgFile.fileId],
      }),
    ).rejects.toThrow(/different organization/);

    // Pagination: anomalies (wrong conversation/org) skipped; order newest-first.
    const baseCreated = Date.now() + 2_000_000;
    const good1 = await ctx.t.run((c) =>
      c.db.insert("commsMessages", {
        organizationId,
        conversationId: conversation.conversationId,
        threadId: thread.threadId,
        senderKind: "user",
        senderProfileId: ctx.makerId,
        content: "paginated-1",
        moderationStatus: "clean",
        attachmentFileIds: [fileForAttach.fileId],
        createdAt: baseCreated + 1,
      }),
    );
    const good2 = await ctx.t.run((c) =>
      c.db.insert("commsMessages", {
        organizationId,
        conversationId: conversation.conversationId,
        threadId: thread.threadId,
        senderKind: "user",
        senderProfileId: ctx.makerId,
        content: "paginated-2",
        moderationStatus: "clean",
        attachmentFileIds: [fileForAttach.fileId],
        createdAt: baseCreated + 2,
      }),
    );
    const wrongConvMessage = await ctx.t.run((c) =>
      c.db.insert("commsMessages", {
        organizationId,
        conversationId: otherConversation.conversationId,
        threadId: thread.threadId,
        senderKind: "user",
        senderProfileId: ctx.makerId,
        content: "wrong conversation",
        moderationStatus: "clean",
        createdAt: baseCreated + 3,
      }),
    );
    const wrongOrgMessage = await ctx.t.run((c) =>
      c.db.insert("commsMessages", {
        organizationId: orgOther,
        conversationId: conversation.conversationId,
        threadId: thread.threadId,
        senderKind: "user",
        senderProfileId: ctx.makerId,
        content: "wrong org",
        moderationStatus: "clean",
        createdAt: baseCreated + 4,
      }),
    );
    const paged = await ctx.tMaker.query(api.comms.chat.getMessagesPaginated, {
      organizationId,
      conversationId: conversation.conversationId,
      threadId: thread.threadId,
      paginationOpts: { numItems: 10, cursor: null },
    });
    const pagedIds = paged.page.map((m) => m._id);
    expect(pagedIds).toContain(good2);
    expect(pagedIds).toContain(good1);
    expect(pagedIds).not.toContain(wrongConvMessage);
    expect(pagedIds).not.toContain(wrongOrgMessage);
    const pagedContents = paged.page.map((m) => m.content);
    expect(pagedContents.indexOf("paginated-2")).toBeLessThan(
      pagedContents.indexOf("paginated-1"),
    );
    // Wrong conversationId arg vs thread conversation rejected.
    await expect(
      ctx.tMaker.query(api.comms.chat.getMessagesPaginated, {
        organizationId,
        conversationId: otherConversation.conversationId,
        threadId: thread.threadId,
        paginationOpts: { numItems: 5, cursor: null },
      }),
    ).rejects.toThrow(/Thread does not belong to this conversation/);
    // Cached file resolution across two messages referencing same file (cache hit).
    const cachedPage = await ctx.tMaker.query(
      api.comms.chat.getMessagesPaginated,
      {
        organizationId,
        conversationId: conversation.conversationId,
        threadId: thread.threadId,
        paginationOpts: { numItems: 100, cursor: null },
      },
    );
    const cachedOne = must(
      cachedPage.page.find((m) => m._id === good1),
      "good1 dto",
    );
    const cachedTwo = must(
      cachedPage.page.find((m) => m._id === good2),
      "good2 dto",
    );
    expect(cachedOne.files).toHaveLength(1);
    expect(cachedTwo.files).toHaveLength(1);
    expect(cachedTwo.files[0]?.fileUrl).toBe(cachedOne.files[0]?.fileUrl);
    // listMessages limit + ascending chronological order + unknown sender.
    const tempProfile = await createActor(
      ctx,
      "t6-temp-deleted",
      "Deleted Sender",
      "t6-deleted@example.test",
    );
    await ensureMembership(ctx, organizationId, tempProfile.id, "member");
    const unknownSenderMessage = await ctx.t.run(async (c) => {
      const id = await c.db.insert("commsMessages", {
        organizationId,
        conversationId: conversation.conversationId,
        threadId: thread.threadId,
        senderKind: "user",
        senderProfileId: tempProfile.id,
        content: "from deleted profile",
        moderationStatus: "clean",
        createdAt: baseCreated + 5,
      });
      await c.db.delete("userProfile", tempProfile.id);
      return id;
    });
    const listAll = await ctx.tMaker.query(api.comms.chat.listMessages, {
      organizationId,
      threadId: thread.threadId,
      limit: 100,
    });
    const unknownDto = must(
      listAll.find((m) => m._id === unknownSenderMessage),
      "unknown sender dto",
    );
    expect(unknownDto).toMatchObject({
      sender: "Unknown",
      senderName: "Unknown",
      senderRole: null,
      senderProfilePicUrl: null,
      senderProfileId: tempProfile.id,
    });
    const listAllContents = listAll.map((m) => m.content);
    expect(listAllContents.indexOf("paginated-2")).toBeGreaterThan(
      listAllContents.indexOf("paginated-1"),
    );
    // System/legacy rows without senderProfileId use "System" sender.
    const systemRow = await ctx.t.run((c) =>
      c.db.insert("commsMessages", {
        organizationId,
        conversationId: conversation.conversationId,
        threadId: thread.threadId,
        senderKind: "system",
        content: "system message",
        createdAt: baseCreated + 6,
      }),
    );
    const listAfterSystem = await ctx.tMaker.query(
      api.comms.chat.listMessages,
      {
        organizationId,
        threadId: thread.threadId,
        limit: 100,
      },
    );
    expect(listAfterSystem.find((m) => m._id === systemRow)?.sender).toBe(
      "System",
    );
    await flushScheduledFunctions(ctx.t);
  });

  test("moderation fail-closed transitions, no-key/empty/non-ok paths, and legacy visibility", async () => {
    const ctx = await setupUsers();
    const { organizationId, harleyId } = await setupOrgWithMember(
      ctx,
      "T6 Comms Moderation Org",
    );
    const conversation = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      { organizationId, title: "Moderation", memberProfileIds: [harleyId] },
    );
    const thread = await ctx.tMaker.mutation(api.comms.chat.createThread, {
      organizationId,
      conversationId: conversation.conversationId,
      title: "Mod Thread",
    });
    const insertPending = (content: string) =>
      ctx.t.run((c) =>
        c.db.insert("commsMessages", {
          organizationId,
          conversationId: conversation.conversationId,
          threadId: thread.threadId,
          senderKind: "user",
          senderProfileId: harleyId,
          content,
          moderationStatus: "pending",
          createdAt: Date.now(),
        }),
      );

    // applyMessageModeration: flagged never downgrades; failed never becomes visible.
    const flaggedId = await insertPending("flagged transition");
    await ctx.t.mutation(internal.comms.chat.applyMessageModeration, {
      messageId: flaggedId,
      status: "flagged",
      category: "harassment",
    });
    for (const status of ["pending", "clean", "failed"] as const) {
      await ctx.t.mutation(internal.comms.chat.applyMessageModeration, {
        messageId: flaggedId,
        status,
      });
    }
    expect(
      await ctx.t.run((c) => c.db.get("commsMessages", flaggedId)),
    ).toMatchObject({
      moderationStatus: "flagged",
      moderationCategory: "harassment",
    });
    await ctx.t.mutation(internal.comms.chat.applyMessageModeration, {
      messageId: flaggedId,
      status: "flagged",
      category: "violence",
    });
    expect(
      await ctx.t.run((c) => c.db.get("commsMessages", flaggedId)),
    ).toMatchObject({
      moderationStatus: "flagged",
      moderationCategory: "violence",
    });
    const failedId = await insertPending("failed transition");
    await ctx.t.mutation(internal.comms.chat.applyMessageModeration, {
      messageId: failedId,
      status: "failed",
    });
    await ctx.t.mutation(internal.comms.chat.applyMessageModeration, {
      messageId: failedId,
      status: "clean",
    });
    await ctx.t.mutation(internal.comms.chat.applyMessageModeration, {
      messageId: failedId,
      status: "pending",
    });
    expect(
      await ctx.t.run((c) => c.db.get("commsMessages", failedId)),
    ).toMatchObject({ moderationStatus: "failed" });
    await ctx.t.mutation(internal.comms.chat.applyMessageModeration, {
      messageId: failedId,
      status: "flagged",
      category: "hate",
    });
    expect(
      await ctx.t.run((c) => c.db.get("commsMessages", failedId)),
    ).toMatchObject({
      moderationStatus: "flagged",
      moderationCategory: "hate",
    });
    // pending -> clean allowed; missing message no-op.
    const pendingId = await insertPending("pending to clean");
    await ctx.t.mutation(internal.comms.chat.applyMessageModeration, {
      messageId: pendingId,
      status: "clean",
    });
    expect(
      await ctx.t.run((c) => c.db.get("commsMessages", pendingId)),
    ).toMatchObject({ moderationStatus: "clean" });
    // Non-pending message: moderateMessage early-returns without provider call.
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    const fakeFetch = (async () => {
      fetchCalls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          results: [{ flagged: false, categories: {} }],
        }),
      } as Response;
    }) as typeof fetch;
    globalThis.fetch = fakeFetch;
    try {
      await withEnv(
        { ALLOW_UNMODERATED_TEXT: undefined, OPENAI_API_KEY: "test-key" },
        async () => {
          await ctx.t.action(internal.comms.chat.moderateMessage, {
            messageId: pendingId,
            attempt: 0,
          });
          expect(fetchCalls).toBe(0); // moderationStatus already clean
          // Missing message early-return.
          const deletedId = await insertPending("delete me");
          await ctx.t.run((c) => c.db.delete("commsMessages", deletedId));
          await ctx.t.action(internal.comms.chat.moderateMessage, {
            messageId: deletedId,
            attempt: 0,
          });
          expect(fetchCalls).toBe(0);
          // Empty/whitespace content is marked clean without a provider call.
          const emptyId = await insertPending("   ");
          await ctx.t.action(internal.comms.chat.moderateMessage, {
            messageId: emptyId,
            attempt: 0,
          });
          expect(fetchCalls).toBe(0);
          expect(
            await ctx.t.run((c) => c.db.get("commsMessages", emptyId)),
          ).toMatchObject({ moderationStatus: "clean" });
          // Non-ok provider response fails closed after retries.
          globalThis.fetch = (async () => {
            fetchCalls += 1;
            return { ok: false, status: 429 } as Response;
          }) as typeof fetch;
          const nonOkId = await insertPending("rate limited");
          await ctx.t.action(internal.comms.chat.moderateMessage, {
            messageId: nonOkId,
            attempt: 2,
          });
          expect(fetchCalls).toBe(1);
          const nonOkRow = await ctx.t.run((c) =>
            c.db.get("commsMessages", nonOkId),
          );
          expect(nonOkRow?.moderationStatus).toBe("failed");
          // Successful response with unknown category label falls back to key.
          globalThis.fetch = (async () => {
            fetchCalls += 1;
            return {
              ok: true,
              status: 200,
              json: async () => ({
                results: [
                  {
                    flagged: false,
                    categories: { custom_category: true },
                  },
                ],
              }),
            } as Response;
          }) as typeof fetch;
          const customId = await insertPending("custom category");
          await ctx.t.action(internal.comms.chat.moderateMessage, {
            messageId: customId,
            attempt: 0,
          });
          expect(
            await ctx.t.run((c) => c.db.get("commsMessages", customId)),
          ).toMatchObject({
            moderationStatus: "flagged",
            moderationCategory: "custom_category",
          });
          // Invalid attempt argument returns without mutation.
          await ctx.t.action(internal.comms.chat.moderateMessage, {
            messageId: customId,
            attempt: -1,
          });
        },
      );
      // No API key: fails closed to failed on final attempt without fetch.
      globalThis.fetch = fakeFetch;
      const callsBeforeNoKey = fetchCalls;
      await withEnv(
        { ALLOW_UNMODERATED_TEXT: undefined, OPENAI_API_KEY: undefined },
        async () => {
          const noKeyId = await insertPending("no key pending");
          await ctx.t.action(internal.comms.chat.moderateMessage, {
            messageId: noKeyId,
            attempt: 2,
          });
          expect(fetchCalls).toBe(callsBeforeNoKey);
          expect(
            await ctx.t.run((c) => c.db.get("commsMessages", noKeyId)),
          ).toMatchObject({ moderationStatus: "failed" });
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
    await flushScheduledFunctions(ctx.t);
  });

  test("archiveConversationForBooking and entity/system message helpers handle edge cases", async () => {
    enableUnmoderatedTextForTests();
    const ctx = await setupUsers();
    const { organizationId, harleyId } = await setupOrgWithMember(
      ctx,
      "T6 Comms Archive Org",
    );
    // Booking with no linked conversation returns early.
    const lonelyBooking = await insertBooking(ctx, {
      organizationId,
      participantProfileId: harleyId,
      status: "cancelled",
    });
    expect(
      await ctx.t.mutation(internal.comms.chat.archiveConversationForBooking, {
        bookingId: lonelyBooking,
      }),
    ).toEqual({ archived: false, threadsArchived: 0 });
    // Non-terminal booking also returns early.
    const liveBooking = await insertBooking(ctx, {
      organizationId,
      participantProfileId: harleyId,
      status: "pending",
    });
    expect(
      await ctx.t.mutation(internal.comms.chat.archiveConversationForBooking, {
        bookingId: liveBooking,
      }),
    ).toEqual({ archived: false, threadsArchived: 0 });
    // Missing booking returns early.
    const tempBooking = await insertBooking(ctx, {
      organizationId,
      participantProfileId: harleyId,
      status: "cancelled",
    });
    await ctx.t.run((c) => c.db.delete("bookings", tempBooking));
    expect(
      await ctx.t.mutation(internal.comms.chat.archiveConversationForBooking, {
        bookingId: tempBooking,
      }),
    ).toEqual({ archived: false, threadsArchived: 0 });

    // Already-archived conversation with a still-unarchived thread: archives
    // thread, posts system message, updates lastMessageAt (existing branch).
    const terminalBooking = await insertBooking(ctx, {
      organizationId,
      participantProfileId: harleyId,
      status: "cancelled",
    });
    const { conversationId, threadId } = await ctx.t.run(async (c) => {
      const conversationId = await c.db.insert("commsConversations", {
        organizationId,
        title: "Already Archived Conv",
        kind: "linked",
        visibility: "private",
        linkedType: "booking",
        linkedId: String(terminalBooking),
        archived: true,
      });
      const threadId = await c.db.insert("commsThreads", {
        organizationId,
        conversationId,
        title: "Unarchived Thread",
        archived: false,
        messageCount: 0,
      });
      return { conversationId, threadId };
    });
    const archivedResult = await ctx.t.mutation(
      internal.comms.chat.archiveConversationForBooking,
      { bookingId: terminalBooking },
    );
    expect(archivedResult).toEqual({ archived: true, threadsArchived: 1 });
    const convAfter = await ctx.t.run((c) =>
      c.db.get("commsConversations", conversationId),
    );
    expect(convAfter?.archived).toBe(true);
    expect(convAfter?.lastMessageAt).toBeTypeOf("number");
    const threadAfter = await ctx.t.run((c) =>
      c.db.get("commsThreads", threadId),
    );
    expect(threadAfter?.archived).toBe(true);
    const systemMessages = await ctx.t.run((c) =>
      c.db
        .query("commsMessages")
        .withIndex("by_thread", (q) => q.eq("threadId", threadId))
        .collect(),
    );
    expect(systemMessages).toHaveLength(1);
    expect(systemMessages[0]).toMatchObject({
      senderKind: "system",
      content: "This thread has been archived.",
    });
    expect(
      await auditRows(ctx, organizationId).then((rows) =>
        rows.some(
          (a) => a.action === "comms.threadArchived" && a.targetId === threadId,
        ),
      ),
    ).toBe(true);

    // ensureEntityConversation patches createdBy when previously undefined and
    // repairs linked metadata / desired member set.
    const freshBooking = await insertBooking(ctx, {
      organizationId,
      participantProfileId: harleyId,
      status: "pending",
    });
    const ensured = await ctx.t.run(async (c) => {
      const existingId = await c.db.insert("commsConversations", {
        organizationId,
        title: "Old System Conv",
        kind: "channel",
        visibility: "org",
        linkedType: "booking",
        linkedId: String(freshBooking),
        archived: true,
      });
      const staleMember = await c.db.insert("commsMembers", {
        organizationId,
        conversationId: existingId,
        userProfileId: ctx.makerId,
      });
      const result = await ensureEntityConversation(c, {
        organizationId,
        linkedType: "booking",
        linkedId: String(freshBooking),
        title: "Repaired Conv",
        memberProfileIds: [harleyId],
        createdBy: ctx.makerId,
      });
      return { existingId, staleMember, result };
    });
    expect(ensured.result.conversationId).toBe(ensured.existingId);
    const repaired = await ctx.t.run((c) =>
      c.db.get("commsConversations", ensured.existingId),
    );
    expect(repaired).toMatchObject({
      title: "Repaired Conv",
      kind: "linked",
      visibility: "private",
      archived: false,
      createdBy: ctx.makerId,
    });
    const repairedMembers = await ctx.t.run((c) =>
      c.db
        .query("commsMembers")
        .withIndex("by_conversation_user", (q) =>
          q.eq("conversationId", ensured.existingId),
        )
        .collect(),
    );
    expect(repairedMembers.map((m) => m.userProfileId)).toEqual([harleyId]);
    // ensureEntityConversation on non-booking linked type unarchives and repairs.
    const archivedNonBooking = await ctx.t.run(async (c) => {
      const existingId = await c.db.insert("commsConversations", {
        organizationId,
        title: "Archived Resource",
        kind: "linked",
        visibility: "private",
        linkedType: "resource",
        linkedId: "res-1",
        archived: true,
      });
      const result = await ensureEntityConversation(c, {
        organizationId,
        linkedType: "resource",
        linkedId: "res-1",
        title: "Reactivated Resource",
        memberProfileIds: [harleyId],
      });
      return { existingId, result };
    });
    const reactivatedResource = await ctx.t.run((c) =>
      c.db.get("commsConversations", archivedNonBooking.existingId),
    );
    expect(reactivatedResource?.archived).toBe(false);
    expect(reactivatedResource?.title).toBe("Reactivated Resource");

    // postSystemMessage error paths: missing/mismatched thread and conversation.
    const deletedThreadId = await ctx.t.run(async (c) => {
      const id = await c.db.insert("commsThreads", {
        organizationId,
        conversationId: ensured.existingId,
        title: "Delete Me",
        archived: false,
        messageCount: 0,
      });
      await c.db.delete("commsThreads", id);
      return id;
    });
    await expect(
      ctx.t.run(async (c) => {
        await postSystemMessage(c, {
          organizationId,
          conversationId: ensured.existingId,
          threadId: deletedThreadId,
          content: "bad",
          idempotencyKey: "t6-bad-thread",
        });
      }),
    ).rejects.toThrow(/System message target thread not found/);
    const { orphanConversationId, orphanThreadId } = await ctx.t.run(
      async (c) => {
        const orphanConversationId = await c.db.insert("commsConversations", {
          organizationId,
          title: "Will Delete",
          kind: "channel",
          visibility: "private",
          archived: false,
        });
        const orphanThreadId = await c.db.insert("commsThreads", {
          organizationId,
          conversationId: orphanConversationId,
          title: "Thread",
          archived: false,
          messageCount: 0,
        });
        await c.db.delete("commsConversations", orphanConversationId);
        return { orphanConversationId, orphanThreadId };
      },
    );
    await expect(
      ctx.t.run(async (c) => {
        await postSystemMessage(c, {
          organizationId,
          conversationId: orphanConversationId,
          threadId: orphanThreadId,
          content: "orphan",
          idempotencyKey: "t6-orphan-conv",
        });
      }),
    ).rejects.toThrow(/System message target conversation not found/);
    // postSystemMessage idempotent dedup by org+key.
    const firstSystem = await ctx.t.run((c) =>
      postSystemMessage(c, {
        organizationId,
        conversationId: ensured.existingId,
        threadId: ensured.result.threadId,
        content: "system once",
        idempotencyKey: "t6-system-once",
      }),
    );
    const secondSystem = await ctx.t.run((c) =>
      postSystemMessage(c, {
        organizationId,
        conversationId: ensured.existingId,
        threadId: ensured.result.threadId,
        content: "system twice",
        idempotencyKey: "t6-system-once",
      }),
    );
    expect(firstSystem.deduplicated).toBe(false);
    expect(secondSystem).toEqual({
      messageId: firstSystem.messageId,
      deduplicated: true,
    });
    // getThreadStatus for non-terminal booking returns null; terminal claimed/rejected mapping.
    const threadStatus = await ctx.t.run(async (c) => {
      const booking = await c.db.insert("bookings", {
        organizationId,
        kind: "event",
        participantProfileId: harleyId,
        title: "Thread status booking",
        description: "",
        notes: "",
        status: "approved",
        totalCents: 0,
        totalPaidCents: 0,
        stockAllocated: false,
        createdAt: Date.now(),
      });
      const convId = await c.db.insert("commsConversations", {
        organizationId,
        title: "Status Conv",
        kind: "linked",
        visibility: "private",
        linkedType: "booking",
        linkedId: String(booking),
        archived: false,
      });
      await c.db.insert("commsMembers", {
        organizationId,
        conversationId: convId,
        userProfileId: harleyId,
      });
      const thId = await c.db.insert("commsThreads", {
        organizationId,
        conversationId: convId,
        title: "Status Thread",
        archived: false,
        messageCount: 0,
      });
      return { booking, threadId: thId };
    });
    expect(
      await ctx.tHarley.query(api.comms.chat.getThreadStatus, {
        organizationId,
        threadId: threadStatus.threadId,
      }),
    ).toBeNull();
    await ctx.t.run((c) =>
      c.db.patch("bookings", threadStatus.booking, {
        status: "claimed",
        archivalDeadline: 12345,
      }),
    );
    expect(
      await ctx.tHarley.query(api.comms.chat.getThreadStatus, {
        organizationId,
        threadId: threadStatus.threadId,
      }),
    ).toEqual({
      bookingId: threadStatus.booking,
      status: "claimed",
      kind: "event",
      type: "WORKSHOP",
      archivalDeadline: 12345,
    });
    await ctx.t.run((c) =>
      c.db.patch("commsThreads", threadStatus.threadId, { archived: true }),
    );
    expect(
      await ctx.tHarley.query(api.comms.chat.getThreadStatus, {
        organizationId,
        threadId: threadStatus.threadId,
      }),
    ).toBeNull();
    // listConversationMembers filters inactive/suspended memberships and profiles.
    const { conversationId: memberConvId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      {
        organizationId,
        title: "Members Conv",
        memberProfileIds: [harleyId],
      },
    );
    const suspendedMembershipUser = await createActor(
      ctx,
      "t6-list-susp",
      "List Suspended",
      "t6-list-susp@example.test",
    );
    await ensureMembership(
      ctx,
      organizationId,
      suspendedMembershipUser.id,
      "member",
    );
    const suspendedProfileUser = await createActor(
      ctx,
      "t6-list-susp-prof",
      "List Suspended Profile",
      "t6-list-susp-prof@example.test",
      { accountStatus: "suspended" },
    );
    await ensureMembership(
      ctx,
      organizationId,
      suspendedProfileUser.id,
      "member",
    );
    await ctx.t.run(async (c) => {
      await c.db.insert("commsMembers", {
        organizationId,
        conversationId: memberConvId,
        userProfileId: suspendedMembershipUser.id,
      });
      await c.db.insert("commsMembers", {
        organizationId,
        conversationId: memberConvId,
        userProfileId: suspendedProfileUser.id,
      });
      // Suspend the first membership after insertion.
      const membership = await c.db
        .query("memberships")
        .withIndex("by_org_user", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("userProfileId", suspendedMembershipUser.id),
        )
        .first();
      if (membership) {
        await c.db.patch("memberships", membership._id, {
          status: "suspended",
        });
      }
    });
    const memberList = await ctx.tMaker.query(
      api.comms.chat.listConversationMembers,
      { organizationId, conversationId: memberConvId },
    );
    expect(memberList.map((m) => m.userProfileId).sort()).toEqual(
      [ctx.makerId, harleyId].sort(),
    );
    for (const row of memberList) {
      expect(row).not.toHaveProperty("secret");
      expect(row.email).toBeTruthy(); // staff sees email
    }
    const memberView = await ctx.tHarley.query(
      api.comms.chat.listConversationMembers,
      { organizationId, conversationId: memberConvId },
    );
    expect(memberView.every((m) => !Object.hasOwn(m, "email"))).toBe(true);
    // listAddableMembers: tie-break by id for identical lowercase names + role filter.
    const sameNameA = await createActor(
      ctx,
      "t6-tie-a",
      "Same Name",
      "t6-tiea@example.test",
    );
    const sameNameB = await createActor(
      ctx,
      "t6-tie-b",
      "same name",
      "t6-tieb@example.test",
    );
    await ensureMembership(ctx, organizationId, sameNameA.id, "member");
    await ensureMembership(ctx, organizationId, sameNameB.id, "member");
    const addable = await ctx.tMaker.query(api.comms.chat.listAddableMembers, {
      organizationId,
      conversationId: memberConvId,
    });
    const sameNameEntries = addable.filter((m) =>
      m.name.toLowerCase().includes("same name"),
    );
    expect(sameNameEntries).toHaveLength(2);
    expect(sameNameEntries.map((m) => m.userProfileId)).toEqual(
      [sameNameA.id, sameNameB.id].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    );
    // listAddableMembers member cap error across a role (>500 rows).
    const capOrg = await createOrg(ctx, "T6 Addable Cap Org");
    await ensureMembership(ctx, capOrg, ctx.makerId, "owner");
    const capConv = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      { organizationId: capOrg, title: "Cap Conv" },
    );
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 501; i++) {
        await c.db.insert("memberships", {
          organizationId: capOrg,
          userProfileId: harleyId,
          role: "member",
          status: "active",
        });
      }
    });
    await expect(
      ctx.tMaker.query(api.comms.chat.listAddableMembers, {
        organizationId: capOrg,
        conversationId: capConv.conversationId,
      }),
    ).rejects.toThrow(/too many members/);
    await flushScheduledFunctions(ctx.t);
  });

  test("presence heartbeat lifecycle, TTL bounds, listing filters/order, and purge bounds", async () => {
    const ctx = await setupUsers();
    const { organizationId, harleyId } = await setupOrgWithMember(
      ctx,
      "T6 Presence Org",
    );
    const dana = await createActor(
      ctx,
      "t6-dana-pres",
      "Dana Pres",
      "t6-dana-pres@example.test",
    );
    await ensureMembership(ctx, organizationId, dana.id, "member");
    const { conversationId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      {
        organizationId,
        title: "Presence Conv",
        memberProfileIds: [harleyId, dana.id],
      },
    );
    // TTL validation + boundaries.
    for (const badTtl of [4, 601, 1.5, Number.NaN]) {
      await expect(
        ctx.tHarley.mutation(api.comms.presence.heartbeat, {
          organizationId,
          conversationId,
          ttlSeconds: badTtl,
        }),
      ).rejects.toThrow(/ttlSeconds/);
    }
    const before = Date.now();
    const defaultBeat = await ctx.tHarley.mutation(
      api.comms.presence.heartbeat,
      {
        organizationId,
        conversationId,
      },
    );
    const after = Date.now();
    expect(defaultBeat.expiresAt).toBeGreaterThanOrEqual(before + 60_000);
    expect(defaultBeat.expiresAt).toBeLessThanOrEqual(after + 60_000);
    const rowsAfterFirst = await ctx.t.run((c) =>
      c.db
        .query("commsPresence")
        .withIndex("by_conversation_user", (q) =>
          q.eq("conversationId", conversationId),
        )
        .collect(),
    );
    expect(rowsAfterFirst).toHaveLength(1);
    const auditsAfterFirst = (await auditRows(ctx, organizationId)).filter(
      (a) => a.action === "presence.online",
    );
    expect(auditsAfterFirst).toHaveLength(1);
    // Second online heartbeat patches existing row, no new audit.
    await ctx.tHarley.mutation(api.comms.presence.heartbeat, {
      organizationId,
      conversationId,
      ttlSeconds: 5,
    });
    const auditsAfterSecond = (await auditRows(ctx, organizationId)).filter(
      (a) => a.action === "presence.online",
    );
    expect(auditsAfterSecond).toHaveLength(1);
    expect(
      await ctx.t.run((c) =>
        c.db
          .query("commsPresence")
          .withIndex("by_conversation_user", (q) =>
            q.eq("conversationId", conversationId),
          )
          .collect(),
      ),
    ).toHaveLength(1);
    // Viewing an expired row then heartbeating again emits a fresh online audit.
    await ctx.t.run((c) =>
      c.db.patch("commsPresence", must(rowsAfterFirst[0], "presence")._id, {
        expiresAt: Date.now() - 1000,
      }),
    );
    await ctx.tHarley.mutation(api.comms.presence.heartbeat, {
      organizationId,
      conversationId,
      ttlSeconds: 600,
    });
    expect(
      (await auditRows(ctx, organizationId)).filter(
        (a) => a.action === "presence.online",
      ),
    ).toHaveLength(2);

    // Presence list ordering by profile id, filtering expired/outsider/suspended.
    const suspendedUser = await createActor(
      ctx,
      "t6-pres-susp",
      "Presence Suspended",
      "t6-pres-susp@example.test",
      { accountStatus: "suspended" },
    );
    await ensureMembership(ctx, organizationId, suspendedUser.id, "member");
    const outsider = await createActor(
      ctx,
      "t6-pres-outsider",
      "Presence Outsider",
      "t6-pres-outsider@example.test",
    );
    const now = Date.now();
    await ctx.t.run(async (c) => {
      // Dana active presence; expired harley-like member? Keep harley active.
      await c.db.insert("commsPresence", {
        organizationId,
        conversationId,
        userProfileId: dana.id,
        lastSeenAt: now,
        expiresAt: now + 60_000,
      });
      await c.db.insert("commsPresence", {
        organizationId,
        conversationId,
        userProfileId: suspendedUser.id,
        lastSeenAt: now,
        expiresAt: now + 60_000,
      });
      await c.db.insert("commsPresence", {
        organizationId,
        conversationId,
        userProfileId: outsider.id,
        lastSeenAt: now,
        expiresAt: now + 60_000,
      });
      // Wrong organization row for dana should be ignored in favor of correct.
      await c.db.insert("commsPresence", {
        organizationId,
        conversationId,
        userProfileId: dana.id,
        lastSeenAt: now - 1,
        expiresAt: now + 120_000,
      });
    });
    const presenceList = await ctx.tMaker.query(
      api.comms.presence.listPresence,
      {
        organizationId,
        conversationId,
      },
    );
    expect(presenceList.map((p) => p.userProfileId)).toEqual(
      [harleyId, dana.id].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    );
    for (const entry of presenceList) {
      expect(entry).not.toHaveProperty("email");
      expect(entry.lastSeenAt).toBeTypeOf("number");
    }
    // Expire Dana's row and ensure she disappears.
    await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("commsPresence")
        .withIndex("by_conversation_user", (q) =>
          q.eq("conversationId", conversationId).eq("userProfileId", dana.id),
        )
        .collect();
      for (const row of rows) {
        await c.db.delete("commsPresence", row._id);
      }
      await c.db.insert("commsPresence", {
        organizationId,
        conversationId,
        userProfileId: dana.id,
        lastSeenAt: now - 100,
        expiresAt: now - 1,
      });
    });
    expect(
      (
        await ctx.tMaker.query(api.comms.presence.listPresence, {
          organizationId,
          conversationId,
        })
      ).map((p) => p.userProfileId),
    ).toEqual([harleyId]);

    // Purge validation + boundary and bounded multi-batch loop.
    for (const badLimit of [0, 2001, 1.5]) {
      await expect(
        ctx.t.mutation(internal.comms.presence.purgeExpiredPresence, {
          limit: badLimit,
        }),
      ).rejects.toThrow(/limit/);
    }
    await expect(
      ctx.t.mutation(internal.comms.presence.purgeExpiredPresence, {
        now: 1.5,
      }),
    ).rejects.toThrow(/now/);
    const purgeNow = Date.now() + 10_000;
    const purgeFixture = await ctx.t.run(async (c) => {
      for (const row of await c.db.query("commsPresence").collect()) {
        await c.db.delete("commsPresence", row._id);
      }
      // Active survivor.
      await c.db.insert("commsPresence", {
        organizationId,
        conversationId,
        userProfileId: harleyId,
        lastSeenAt: purgeNow - 1000,
        expiresAt: purgeNow + 30_000,
      });
      await c.db.insert("commsPresence", {
        organizationId,
        conversationId,
        userProfileId: dana.id,
        lastSeenAt: purgeNow - 1000,
        expiresAt: purgeNow, // exactly now is expired (<=)
      });
      for (let i = 0; i < 250; i++) {
        await c.db.insert("commsPresence", {
          organizationId,
          conversationId,
          userProfileId: harleyId,
          lastSeenAt: purgeNow - 5000,
          expiresAt: purgeNow - 100 + (i % 5),
        });
      }
      // One future row must survive.
      const future = await c.db.insert("commsPresence", {
        organizationId,
        conversationId,
        userProfileId: dana.id,
        lastSeenAt: purgeNow,
        expiresAt: purgeNow + 60_000,
      });
      return { future };
    });
    const purgedPartial = await ctx.t.mutation(
      internal.comms.presence.purgeExpiredPresence,
      { now: purgeNow, limit: 150 },
    );
    expect(purgedPartial.removed).toBe(150);
    const purgedRest = await ctx.t.mutation(
      internal.comms.presence.purgeExpiredPresence,
      { now: purgeNow, limit: 2000 },
    );
    expect(purgedRest.removed).toBe(101);
    expect(
      await ctx.t.run(async (c) => {
        const rows = await c.db.query("commsPresence").collect();
        return {
          count: rows.length,
          futurePresent: rows.some((r) => r._id === purgeFixture.future),
        };
      }),
    ).toEqual({ count: 2, futurePresent: true });
    await flushScheduledFunctions(ctx.t);
  });
});

describe("T6 notify templates, settings, and announcements", () => {
  test("templates: validation, upsert/update, list scoping, archive fallback, unknown key", async () => {
    const ctx = await setupUsers();
    const { organizationId, harleyId } = await setupOrgWithMember(
      ctx,
      "T6 Templates Org",
    );
    const otherOrg = await createOrg(ctx, "T6 Templates Other");
    const admin = await createActor(
      ctx,
      "t6-admin-template",
      "Template Admin",
      "t6-admin-tpl@example.test",
    );
    await ensureMembership(ctx, organizationId, admin.id, "admin");
    const staff = await createActor(
      ctx,
      "t6-staff-template",
      "Template Staff",
      "t6-staff-tpl@example.test",
    );
    await ensureMembership(ctx, organizationId, staff.id, "staff");

    // Key + field + placeholder validation.
    const badKeys = ["", "   ", "x".repeat(101), "bad key!", "bad/key"];
    for (const key of badKeys) {
      await expect(
        ctx.tMaker.mutation(api.notify.templates.upsertNotificationTemplate, {
          organizationId,
          key,
          channel: "email",
          subjectTemplate: "S",
          bodyTemplate: "B",
        }),
        key,
      ).rejects.toThrow(/Template key/);
    }
    await expect(
      ctx.tMaker.mutation(api.notify.templates.upsertNotificationTemplate, {
        organizationId,
        key: "unknown.key",
        channel: "email",
        subjectTemplate: "S",
        bodyTemplate: "B",
      }),
    ).rejects.toThrow(/Unknown notification template key/);
    for (const [subjectTemplate, bodyTemplate, pattern] of [
      ["   ", "Body", /subjectTemplate must not be empty/],
      ["Subject", "\t", /bodyTemplate must not be empty/],
      ["x".repeat(5001), "Body", /subjectTemplate.*at most 5000/],
      ["Subject", "y".repeat(5001), /bodyTemplate.*at most 5000/],
      ["Subject {{unknown}}", "Body", /unknown placeholder/],
      ["Subject", "Body {{bookingTitle}", /Malformed/],
      ["Subject {{}}", "Body", /Malformed/],
    ] as const) {
      await expect(
        ctx.tMaker.mutation(api.notify.templates.upsertNotificationTemplate, {
          organizationId,
          key: "booking.created",
          channel: "email",
          subjectTemplate,
          bodyTemplate,
        }),
        `${subjectTemplate.slice(0, 20)}/${bodyTemplate.slice(0, 20)}`,
      ).rejects.toThrow(pattern);
    }
    // Member forbidden; staff/admin/owner allowed (org.update owner/admin only).
    await expect(
      ctx.tHarley.mutation(api.notify.templates.upsertNotificationTemplate, {
        organizationId,
        key: "booking.created",
        channel: "email",
        subjectTemplate: "S",
        bodyTemplate: "B",
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      staff.t.mutation(api.notify.templates.upsertNotificationTemplate, {
        organizationId,
        key: "booking.created",
        channel: "email",
        subjectTemplate: "S",
        bodyTemplate: "B",
      }),
    ).rejects.toThrow(/insufficient-role/);

    // Create then update same key/channel (patch branch) as admin.
    const created = await admin.t.mutation(
      api.notify.templates.upsertNotificationTemplate,
      {
        organizationId,
        key: "booking.created",
        channel: "email",
        subjectTemplate: "  Hi {{participantName}}  ",
        bodyTemplate: "Booking {{bookingTitle}} costs {{totalCents}}",
      },
    );
    const updated = await admin.t.mutation(
      api.notify.templates.upsertNotificationTemplate,
      {
        organizationId,
        key: "booking.created",
        channel: "email",
        subjectTemplate: "Updated {{participantName}}",
        bodyTemplate: "Updated body {{bookingTitle}}",
      },
    );
    expect(updated.templateId).toBe(created.templateId);
    const rows = await ctx.t.run((c) =>
      c.db
        .query("notificationTemplates")
        .withIndex("by_org_key_channel", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("key", "booking.created")
            .eq("channel", "email"),
        )
        .collect(),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      subjectTemplate: "Updated {{participantName}}",
      bodyTemplate: "Updated body {{bookingTitle}}",
      status: "active",
      updatedBy: admin.id,
    });
    // Second channel creates independent row.
    const inApp = await ctx.tMaker.mutation(
      api.notify.templates.upsertNotificationTemplate,
      {
        organizationId,
        key: "booking.created",
        channel: "inApp",
        subjectTemplate: "InApp {{bookingTitle}}",
        bodyTemplate: "Body {{kind}}",
      },
    );
    expect(inApp.templateId).not.toBe(created.templateId);
    // List: staff-tier allowed (staff role), non-staff denied, org scoped.
    const listAsStaff = await staff.t.query(
      api.notify.templates.listNotificationTemplates,
      { organizationId },
    );
    expect(listAsStaff).toHaveLength(2);
    expect(listAsStaff[0]?._id).toBe(inApp.templateId); // newest first
    expect(listAsStaff.some((t) => t.key === "booking.created")).toBe(true);
    await expect(
      ctx.tHarley.query(api.notify.templates.listNotificationTemplates, {
        organizationId,
      }),
    ).rejects.toThrow(/insufficient-role/);
    expect(
      await ctx.tMaker.query(api.notify.templates.listNotificationTemplates, {
        organizationId: otherOrg,
      }),
    ).toEqual([]);
    const audits = (await auditRows(ctx, organizationId)).filter(
      (a) =>
        a.action === "notificationTemplate.upserted" &&
        a.targetId === created.templateId,
    );
    expect(audits).toHaveLength(2);
    expect(audits[0]?.details).toBe("booking.created:email");
    expect(audits.some((a) => a.details?.includes("InApp"))).toBe(false);

    // resolveTemplate helper: active custom, archived/missing fallback, unknown key.
    const resolved = await ctx.t.run(async (c) => ({
      email: await resolveTemplate(
        c,
        organizationId,
        "booking.created",
        "email",
      ),
      defaulted: await resolveTemplate(
        c,
        organizationId,
        "payment.recorded",
        "email",
      ),
    }));
    expect(resolved.email.subjectTemplate).toBe("Updated {{participantName}}");
    expect(resolved.defaulted).toEqual(
      DEFAULT_NOTIFICATION_TEMPLATES["payment.recorded"],
    );
    // Archive custom template -> falls back to builtin; audit + scoping.
    await expect(
      ctx.tMaker.mutation(api.notify.templates.archiveNotificationTemplate, {
        organizationId: otherOrg,
        templateId: created.templateId,
      }),
    ).rejects.toThrow(/Notification template not found/);
    await admin.t.mutation(api.notify.templates.archiveNotificationTemplate, {
      organizationId,
      templateId: created.templateId,
    });
    const archivedRow = await ctx.t.run((c) =>
      c.db.get("notificationTemplates", created.templateId),
    );
    expect(archivedRow?.status).toBe("archived");
    expect(archivedRow?.updatedBy).toBe(admin.id);
    const fallbackAfterArchive = await ctx.t.run((c) =>
      resolveTemplate(c, organizationId, "booking.created", "email"),
    );
    expect(fallbackAfterArchive).toEqual(
      DEFAULT_NOTIFICATION_TEMPLATES["booking.created"],
    );
    // Archived custom-only key with no builtin default throws.
    const customUnknownId = await ctx.t.run((c) =>
      c.db.insert("notificationTemplates", {
        organizationId,
        key: "custom.unknown",
        channel: "email",
        subjectTemplate: "S",
        bodyTemplate: "B",
        status: "archived",
        updatedBy: admin.id,
      }),
    );
    await expect(
      ctx.t.run((c) =>
        resolveTemplate(c, organizationId, "custom.unknown", "email"),
      ),
    ).rejects.toThrow(/No notification template for key: custom.unknown/);
    await expect(
      ctx.t.run((c) =>
        resolveTemplate(c, organizationId, "custom.unknown", "inApp"),
      ),
    ).rejects.toThrow(/No notification template for key: custom.unknown/);
    // Missing template id archive error.
    const deletedTemplateId = await ctx.t.run(async (c) => {
      const id = await c.db.insert("notificationTemplates", {
        organizationId,
        key: "payment.recorded",
        channel: "inApp",
        subjectTemplate: "S",
        bodyTemplate: "B",
        status: "active",
      });
      await c.db.delete("notificationTemplates", id);
      return id;
    });
    await expect(
      ctx.tMaker.mutation(api.notify.templates.archiveNotificationTemplate, {
        organizationId,
        templateId: deletedTemplateId,
      }),
    ).rejects.toThrow(/Notification template not found/);
    // Enqueue after archive uses builtin fallback rendering.
    const queued = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      {
        organizationId,
        recipientProfileId: harleyId,
        channel: "email",
        templateKey: "booking.created",
        eventType: "booking.created",
        payload: {
          bookingTitle: "Fallback",
          participantName: "Harley",
          totalCents: 100,
          kind: "event",
        },
        idempotencyKey: "t6-template-fallback",
        now: Date.now() + 1000,
      },
    );
    const queuedRow = await ctx.t.run((c) =>
      c.db.get("notifications", queued.notificationId),
    );
    expect(queuedRow?.subject).toBe("Booking received: Fallback");
    expect(queuedRow?.body).toContain("Total: 100 minor units.");
    // Clean orphaned custom template row for tidiness not required.
    expect(customUnknownId).toBeTruthy();
    await flushScheduledFunctions(ctx.t);
  });

  test("notification settings: defaults, role guard, validation, sorting, update, audit", async () => {
    const ctx = await setupUsers();
    const { organizationId } = await setupOrgWithMember(ctx, "T6 Settings Org");
    expect(
      await ctx.tMaker.query(api.notify.settings.getNotificationSettings, {
        organizationId,
      }),
    ).toEqual({
      quietHoursEnabled: false,
      quietHoursStartMinute: 22 * 60,
      quietHoursEndMinute: 7 * 60,
      reminderOffsetsMinutes: [60],
    });
    await expect(
      ctx.tHarley.query(api.notify.settings.getNotificationSettings, {
        organizationId,
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tHarley.mutation(api.notify.settings.upsertNotificationSettings, {
        organizationId,
        quietHoursEnabled: false,
        quietHoursStartMinute: 0,
        quietHoursEndMinute: 60,
        reminderOffsetsMinutes: [60],
      }),
    ).rejects.toThrow(/insufficient-role/);
    for (const badMinute of [-1, 1440, 1.5, Number.NaN]) {
      await expect(
        ctx.tMaker.mutation(api.notify.settings.upsertNotificationSettings, {
          organizationId,
          quietHoursEnabled: false,
          quietHoursStartMinute: badMinute,
          quietHoursEndMinute: 60,
          reminderOffsetsMinutes: [60],
        }),
      ).rejects.toThrow(/minute/i);
      await expect(
        ctx.tMaker.mutation(api.notify.settings.upsertNotificationSettings, {
          organizationId,
          quietHoursEnabled: false,
          quietHoursStartMinute: 60,
          quietHoursEndMinute: badMinute,
          reminderOffsetsMinutes: [60],
        }),
      ).rejects.toThrow(/minute/i);
    }
    await expect(
      ctx.tMaker.mutation(api.notify.settings.upsertNotificationSettings, {
        organizationId,
        quietHoursEnabled: true,
        quietHoursStartMinute: 600,
        quietHoursEndMinute: 600,
        reminderOffsetsMinutes: [60],
      }),
    ).rejects.toThrow(/start and end must differ/);
    for (const offsets of [
      Array.from({ length: 11 }, (_, i) => i + 1),
      [0],
      [-1],
      [10_081],
      [1.5],
    ]) {
      await expect(
        ctx.tMaker.mutation(api.notify.settings.upsertNotificationSettings, {
          organizationId,
          quietHoursEnabled: false,
          quietHoursStartMinute: 0,
          quietHoursEndMinute: 60,
          reminderOffsetsMinutes: offsets,
        }),
      ).rejects.toThrow(/reminderOffsetsMinutes|At most 10|positive integers/);
    }
    await expect(
      ctx.tMaker.mutation(api.notify.settings.upsertNotificationSettings, {
        organizationId,
        quietHoursEnabled: false,
        quietHoursStartMinute: 0,
        quietHoursEndMinute: 60,
        reminderOffsetsMinutes: [60, 60],
      }),
    ).rejects.toThrow(/duplicates/);
    // Disabled quiet hours allows start===end; offsets sorted; insert branch.
    const inserted = await ctx.tMaker.mutation(
      api.notify.settings.upsertNotificationSettings,
      {
        organizationId,
        quietHoursEnabled: false,
        quietHoursStartMinute: 600,
        quietHoursEndMinute: 600,
        reminderOffsetsMinutes: [1440, 60, 15],
      },
    );
    expect(inserted).toEqual({
      quietHoursEnabled: false,
      quietHoursStartMinute: 600,
      quietHoursEndMinute: 600,
      reminderOffsetsMinutes: [15, 60, 1440],
    });
    expect(
      await ctx.tMaker.query(api.notify.settings.getNotificationSettings, {
        organizationId,
      }),
    ).toEqual(inserted);
    // Update branch (patch existing row, still one row).
    const updated = await ctx.tMaker.mutation(
      api.notify.settings.upsertNotificationSettings,
      {
        organizationId,
        quietHoursEnabled: true,
        quietHoursStartMinute: 1320,
        quietHoursEndMinute: 420,
        reminderOffsetsMinutes: [30],
      },
    );
    expect(updated).toMatchObject({
      quietHoursEnabled: true,
      quietHoursStartMinute: 1320,
      quietHoursEndMinute: 420,
      reminderOffsetsMinutes: [30],
    });
    const settingRows = await ctx.t.run((c) =>
      c.db
        .query("notificationSettings")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
        .collect(),
    );
    expect(settingRows).toHaveLength(1);
    expect(settingRows[0]).toMatchObject({
      quietHoursEnabled: true,
      reminderOffsetsMinutes: [30],
    });
    const audits = (await auditRows(ctx, organizationId)).filter(
      (a) => a.action === "notificationSettings.updated",
    );
    expect(audits).toHaveLength(2);
    expect(audits[0]?.details).toBe("quiet=false offsets=15,60,1440");
    expect(audits[1]?.details).toBe("quiet=true offsets=30");
    expect(audits[0]?.targetId).toBe(organizationId);
    await flushScheduledFunctions(ctx.t);
  });

  test("announcements: fanout eligibility, opt-out, controls, audit, caps, cancellation", async () => {
    const ctx = await setupUsers();
    const { organizationId, harleyId } = await setupOrgWithMember(
      ctx,
      "T6 Announce Org",
    );
    const { occurrenceId, eventTypeId } = await insertOccurrenceFixture(ctx, {
      organizationId,
    });
    const staff = await createActor(
      ctx,
      "t6-ann-staff",
      "Announcement Staff",
      "t6-ann-staff@example.test",
    );
    await ensureMembership(ctx, organizationId, staff.id, "staff");
    const dana = await createActor(
      ctx,
      "t6-ann-dana",
      "Dana Ann",
      "t6-ann-dana@example.test",
    );
    await ensureMembership(ctx, organizationId, dana.id, "member");
    const sofia = await createActor(
      ctx,
      "t6-ann-sofia",
      "Sofia Ann",
      "t6-ann-sofia@example.test",
    );
    await ensureMembership(ctx, organizationId, sofia.id, "member");
    const eve = await createActor(
      ctx,
      "t6-ann-eve",
      "Eve Ann",
      "t6-ann-eve@example.test",
      { accountStatus: "suspended" },
    );
    await ensureMembership(ctx, organizationId, eve.id, "member");
    const suspendedMembership = await createActor(
      ctx,
      "t6-ann-susp-mem",
      "Susp Mem Ann",
      "t6-ann-suspmem@example.test",
    );
    await ensureMembership(
      ctx,
      organizationId,
      suspendedMembership.id,
      "member",
    );
    const nonMember = await createActor(
      ctx,
      "t6-ann-outsider",
      "Outsider Ann",
      "t6-ann-out@example.test",
    );
    const waitlisted = await createActor(
      ctx,
      "t6-ann-wait",
      "Waitlist Ann",
      "t6-ann-wait@example.test",
    );
    await ensureMembership(ctx, organizationId, waitlisted.id, "member");
    await ctx.t.run(async (c) => {
      // Dana opts out of announcements.
      await c.db.insert("notificationPreferences", {
        organizationId,
        userProfileId: dana.id,
        remindersOptOut: false,
        announcementsOptOut: true,
      });
      // Suspend suspendedMembership's org membership after creation.
      const row = await c.db
        .query("memberships")
        .withIndex("by_org_user", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("userProfileId", suspendedMembership.id),
        )
        .first();
      if (row) {
        await c.db.patch("memberships", row._id, { status: "suspended" });
      }
      const statuses = [
        [harleyId, "registered"],
        [harleyId, "confirmed"], // duplicate recipient across statuses
        [dana.id, "registered"],
        [sofia.id, "confirmed"],
        [eve.id, "registered"],
        [suspendedMembership.id, "registered"],
        [nonMember.id, "registered"],
        [waitlisted.id, "waitlisted"],
      ] as const;
      for (const [participantProfileId, status] of statuses) {
        await c.db.insert("registrations", {
          organizationId,
          occurrenceId,
          eventTypeId,
          participantProfileId,
          status,
        });
      }
      // Cross-org registration row with the same occurrence id is skipped.
      const wrongOrg = await c.db.insert("organizations", {
        name: "T6 Announce Wrong Reg Org",
        slug: "t6-announce-wrong-reg-org",
        timeZone: "UTC",
        currency: "USD",
        status: "active",
      });
      await c.db.insert("registrations", {
        organizationId: wrongOrg,
        occurrenceId,
        eventTypeId,
        participantProfileId: nonMember.id,
        status: "registered",
      });
    });
    await expect(
      ctx.tHarley.mutation(api.notify.announcements.sendAnnouncement, {
        organizationId,
        occurrenceId,
        title: "Member attempt",
        message: "Nope",
      }),
    ).rejects.toThrow(/insufficient-role/);
    const otherOrg = await createOrg(ctx, "T6 Announce Other");
    const otherOccurrence = await insertOccurrenceFixture(ctx, {
      organizationId: otherOrg,
    });
    await expect(
      ctx.tMaker.mutation(api.notify.announcements.sendAnnouncement, {
        organizationId,
        occurrenceId: otherOccurrence.occurrenceId,
        title: "Wrong org",
        message: "Nope",
      }),
    ).rejects.toThrow(/Occurrence not found in this organization/);
    const cancelledOccurrence = await insertOccurrenceFixture(ctx, {
      organizationId,
      status: "cancelled",
    });
    await expect(
      ctx.tMaker.mutation(api.notify.announcements.sendAnnouncement, {
        organizationId,
        occurrenceId: cancelledOccurrence.occurrenceId,
        title: "Cancelled",
        message: "Nope",
      }),
    ).rejects.toThrow(/Occurrence is cancelled/);
    // Control chars + trimming + size bounds.
    for (const [title, message, pattern] of [
      ["   ", "Body", /title must be 1-200/],
      ["x".repeat(201), "Body", /title must be 1-200/],
      ["Title", "   ", /message must be 1-4000/],
      ["Title", "y".repeat(4001), /message must be 1-4000/],
      ["Bad\u0000", "Body", /control characters/],
      ["Title", "Bad\rMessage", /control characters/],
      ["Title", "Bad\u007fMessage", /control characters/],
    ] as const) {
      await expect(
        ctx.tMaker.mutation(api.notify.announcements.sendAnnouncement, {
          organizationId,
          occurrenceId,
          title,
          message,
        }),
        `${title.slice(0, 10)}`,
      ).rejects.toThrow(pattern);
    }
    // Staff sender allowed; newline/tab allowed in text.
    const sent = await staff.t.mutation(
      api.notify.announcements.sendAnnouncement,
      {
        organizationId,
        occurrenceId,
        title: "  Line1\nLine2\tTab <x>  ",
        message: "  Hello\nWorld\tTab <b> &  ",
      },
    );
    expect(sent.recipientCount).toBe(2);
    const announcementRow = await ctx.t.run((c) =>
      c.db.get("commsAnnouncements", sent.announcementId),
    );
    expect(announcementRow).toMatchObject({
      organizationId,
      occurrenceId,
      sentBy: staff.id,
      title: "Line1\nLine2\tTab <x>",
      message: "Hello\nWorld\tTab <b> &",
    });
    const notifications = await ctx.t.run((c) =>
      c.db
        .query("notifications")
        .withIndex("by_org_aggregate", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("aggregateType", "occurrence")
            .eq("aggregateId", occurrenceId),
        )
        .collect(),
    );
    expect(notifications).toHaveLength(2);
    expect(notifications.map((n) => n.recipientProfileId).sort()).toEqual(
      [harleyId, sofia.id].sort(),
    );
    for (const n of notifications) {
      expect(n).toMatchObject({
        organizationId,
        channel: "email",
        templateKey: "announcement.generic",
        eventType: "announcement",
        aggregateType: "occurrence",
        aggregateId: occurrenceId,
        status: "pending",
      });
      expect(n.subject).toBe("Announcement: Line1 Line2 Tab <x>");
      expect(n.body).toContain("Hello");
      expect(n.body).toContain("&lt;b&gt; &amp;");
      expect(JSON.parse(n.payload)).toEqual({
        title: "Line1\nLine2\tTab <x>",
        message: "Hello\nWorld\tTab <b> &",
      });
    }
    expect(new Set(notifications.map((n) => n.idempotencyKey)).size).toBe(2);
    const audits = (await auditRows(ctx, organizationId)).filter(
      (a) => a.action === "announcement.sent",
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      targetId: sent.announcementId,
      actorProfileId: staff.id,
    });
    expect(audits[0]?.details).toContain(`occurrence=${occurrenceId}`);
    expect(audits[0]?.details).toContain("recipients=2");
    expect(audits[0]?.details).not.toContain("@resend.dev");
    // Repeated identical announcement creates new row + fresh recipient keys.
    const repeated = await staff.t.mutation(
      api.notify.announcements.sendAnnouncement,
      {
        organizationId,
        occurrenceId,
        title: "  Line1\nLine2\tTab <x>  ",
        message: "  Hello\nWorld\tTab <b> &  ",
      },
    );
    expect(repeated.announcementId).not.toBe(sent.announcementId);
    const allNotifications = await ctx.t.run((c) =>
      c.db
        .query("notifications")
        .withIndex("by_org_aggregate", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("aggregateType", "occurrence")
            .eq("aggregateId", occurrenceId),
        )
        .collect(),
    );
    expect(allNotifications).toHaveLength(4);
    expect(new Set(allNotifications.map((n) => n.idempotencyKey)).size).toBe(4);

    // Cross-status unique recipient cap (>500 current recipients across statuses).
    const capOrg = await createOrg(ctx, "T6 Announce Cap Org");
    const capOccurrence = await insertOccurrenceFixture(ctx, {
      organizationId: capOrg,
    });
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 501; i++) {
        const profileId = await c.db.insert("userProfile", {
          userId: `t6-ann-cap-${i}`,
          name: `Cap ${i}`,
          email: `t6-ann-cap-${i}@example.test`,
          privileges: [],
          accountStatus: "active",
        });
        await c.db.insert("registrations", {
          organizationId: capOrg,
          occurrenceId: capOccurrence.occurrenceId,
          eventTypeId: capOccurrence.eventTypeId,
          participantProfileId: profileId,
          status: i < 300 ? "registered" : "confirmed",
        });
      }
    });
    await expect(
      ctx.tMaker.mutation(api.notify.announcements.sendAnnouncement, {
        organizationId: capOrg,
        occurrenceId: capOccurrence.occurrenceId,
        title: "Too many",
        message: "Body",
      }),
    ).rejects.toThrow(/too many recipients for a single announcement/);
    expect(
      await ctx.t.run((c) =>
        c.db
          .query("commsAnnouncements")
          .collect()
          .then((rows) =>
            rows.filter((r) => r.occurrenceId === capOccurrence.occurrenceId),
          ),
      ),
    ).toHaveLength(0);
    await flushScheduledFunctions(ctx.t);
  });

  test("announcements are rate limited per sender", async () => {
    const ctx = await setupUsers();
    const owner = await createActor(
      ctx,
      "t6-ann-rate-owner",
      "Ann Rate Owner",
      "t6-ann-rate@example.test",
      { privileges: ["org.create"] },
    );
    const created = await owner.t.mutation(
      api.identity.organizations.createOrganization,
      { name: "T6 Announce Rate Org" },
    );
    const organizationId = created.organizationId as Id<"organizations">;
    const occurrence = await insertOccurrenceFixture(ctx, { organizationId });
    // Capacity is 20 for sendAnnouncement.
    for (let i = 0; i < 20; i++) {
      await owner.t.mutation(api.notify.announcements.sendAnnouncement, {
        organizationId,
        occurrenceId: occurrence.occurrenceId,
        title: `Burst ${i}`,
        message: "Body",
      });
    }
    await expect(
      owner.t.mutation(api.notify.announcements.sendAnnouncement, {
        organizationId,
        occurrenceId: occurrence.occurrenceId,
        title: "Overflow",
        message: "Body",
      }),
    ).rejects.toThrow(/rate|limit|too many/i);
    await flushScheduledFunctions(ctx.t);
  });
});

describe("T6 notify queue, reminders, and email events", () => {
  test("enqueue validation/dedupe/quiet deferral, list DTOs, and notification scoping", async () => {
    const { enqueueNotification } = await import("../convex/notify/queue");
    const ctx = await setupUsers();
    const { organizationId, harleyId } = await setupOrgWithMember(
      ctx,
      "T6 Queue Enqueue Org",
    );
    const otherOrg = await createOrg(ctx, "T6 Queue Other Org");
    const now = Date.now() + 10_000_000;
    const basePayload = {
      bookingTitle: "Queue",
      participantName: "Harley",
      totalCents: 250,
      kind: "event",
    };
    const baseArgs = {
      organizationId,
      recipientProfileId: harleyId,
      channel: "email" as const,
      templateKey: "booking.created",
      eventType: "booking.created",
      payload: basePayload,
      idempotencyKey: "t6-enqueue-1",
      now,
    };
    // Input validation.
    for (const badNow of [1.5, Number.NaN]) {
      await expect(
        ctx.t.mutation(internal.notify.queue.enqueueNotificationInternal, {
          ...baseArgs,
          now: badNow,
        }),
      ).rejects.toThrow(/now must be an epoch-ms safe integer/);
    }
    for (const badKey of ["", "   ", "k".repeat(201)]) {
      await expect(
        ctx.t.mutation(internal.notify.queue.enqueueNotificationInternal, {
          ...baseArgs,
          idempotencyKey: badKey,
        }),
      ).rejects.toThrow(/idempotencyKey/);
    }
    // Missing payload fields fail template rendering before insert.
    await expect(
      ctx.t.mutation(internal.notify.queue.enqueueNotificationInternal, {
        ...baseArgs,
        idempotencyKey: "t6-missing-var",
        payload: { bookingTitle: "Missing" },
      }),
    ).rejects.toThrow(/Missing notification template variable/);
    expect(
      await ctx.t.run((c) => c.db.query("notifications").collect()),
    ).toEqual([]);
    // Key trimming + dedupe returns existing; max-200 key accepted.
    const first = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      { ...baseArgs, idempotencyKey: "  t6-enqueue-1  " },
    );
    const dedup = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      {
        ...baseArgs,
        idempotencyKey: "t6-enqueue-1",
        payload: { ...basePayload, bookingTitle: "Changed" },
      },
    );
    expect(first.deduplicated).toBe(false);
    expect(dedup).toEqual({
      notificationId: first.notificationId,
      deduplicated: true,
    });
    const maxKey = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      { ...baseArgs, idempotencyKey: "m".repeat(200), now: now + 1 },
    );
    expect(maxKey.deduplicated).toBe(false);
    const firstRow = await ctx.t.run((c) =>
      c.db.get("notifications", first.notificationId),
    );
    expect(firstRow).toMatchObject({
      idempotencyKey: "t6-enqueue-1",
      subject: "Booking received: Queue",
      body: expect.stringContaining("Hello Harley"),
      status: "pending",
      fireAt: now,
      nextAttemptAt: now,
      attempts: 0,
    });
    expect(firstRow?.body).toContain("250 minor units");
    // Quiet hours deferral is computed at enqueue using org time zone.
    await ctx.tMaker.mutation(api.notify.settings.upsertNotificationSettings, {
      organizationId,
      quietHoursEnabled: true,
      quietHoursStartMinute: 22 * 60,
      quietHoursEndMinute: 7 * 60,
      reminderOffsetsMinutes: [60],
    });
    const today = wallPartsAt(now, "Asia/Manila");
    const quietAt = wallTimeToEpoch(
      {
        year: today.year,
        month: today.month,
        day: today.day,
        hour: 23,
        minute: 30,
        second: 0,
      },
      "Asia/Manila",
      { onGap: "shift-forward" },
    ).epochMs;
    const quietQueued = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      { ...baseArgs, idempotencyKey: "t6-quiet", now: quietAt },
    );
    const quietRow = await ctx.t.run((c) =>
      c.db.get("notifications", quietQueued.notificationId),
    );
    const expectedQuietFireAt = quietAt + 7 * 3_600_000 + 30 * 60_000;
    expect(quietRow?.fireAt).toBe(expectedQuietFireAt);
    expect(quietRow?.nextAttemptAt).toBe(expectedQuietFireAt);
    // Direct enqueueNotification helper rejects invalid now + missing org when quiet enabled.
    const helperError = await ctx.t.run(async (c) => {
      try {
        await enqueueNotification(c, {
          organizationId,
          recipientProfileId: harleyId,
          channel: "email",
          templateKey: "booking.created",
          eventType: "booking.created",
          payload: basePayload,
          idempotencyKey: "t6-helper-now",
          now: 1.5,
        });
        return null;
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    });
    expect(helperError).toMatch(/now must be an epoch-ms safe integer/);
    // Deleting the org with quiet hours enabled makes quiet calculation fail at enqueue.
    const deletedOrg = await createOrg(ctx, "T6 Queue Deleted Org");
    await ensureMembership(ctx, deletedOrg, harleyId, "member");
    await ctx.tMaker.mutation(api.notify.settings.upsertNotificationSettings, {
      organizationId: deletedOrg,
      quietHoursEnabled: true,
      quietHoursStartMinute: 22 * 60,
      quietHoursEndMinute: 7 * 60,
      reminderOffsetsMinutes: [60],
    });
    await ctx.t.run((c) => c.db.delete("organizations", deletedOrg));
    await expect(
      ctx.t.run((c) =>
        enqueueNotification(c, {
          organizationId: deletedOrg,
          recipientProfileId: harleyId,
          channel: "email",
          templateKey: "booking.created",
          eventType: "booking.created",
          payload: basePayload,
          idempotencyKey: "t6-deleted-org-enqueue",
          now,
        }),
      ),
    ).rejects.toThrow(/Organization not found/);

    // Staff listing DTO + org isolation + limit bounds.
    for (const badLimit of [0, 201, 1.5]) {
      await expect(
        ctx.tMaker.query(api.notify.queue.listNotifications, {
          organizationId,
          limit: badLimit,
        }),
      ).rejects.toThrow(/limit/);
    }
    await expect(
      ctx.tHarley.query(api.notify.queue.listNotifications, { organizationId }),
    ).rejects.toThrow(/insufficient-role/);
    const listed = await ctx.tMaker.query(api.notify.queue.listNotifications, {
      organizationId,
      limit: 10,
    });
    expect(listed.map((n) => n._id)).toEqual([
      quietQueued.notificationId,
      maxKey.notificationId,
      first.notificationId,
    ]);
    for (const row of listed) {
      expect(row).not.toHaveProperty("payload");
      expect(row).not.toHaveProperty("idempotencyKey");
    }
    expect(
      await ctx.tMaker.query(api.notify.queue.listNotifications, {
        organizationId: otherOrg,
      }),
    ).toEqual([]);
    // listMyNotifications: own rows only, limit bounds, org scoped.
    for (const badLimit of [0, 101, 1.5]) {
      await expect(
        ctx.tHarley.query(api.notify.queue.listMyNotifications, {
          organizationId,
          limit: badLimit,
        }),
      ).rejects.toThrow(/limit/);
    }
    const mine = await ctx.tHarley.query(api.notify.queue.listMyNotifications, {
      organizationId,
    });
    expect(mine.map((n) => n._id)).toEqual(listed.map((n) => n._id));
    expect(
      await ctx.tMaker.query(api.notify.queue.listMyNotifications, {
        organizationId,
      }),
    ).toEqual([]);
    // listNotificationDeliveries: member forbidden, missing/cross-org notification errors.
    await expect(
      ctx.tHarley.query(api.notify.queue.listNotificationDeliveries, {
        organizationId,
        notificationId: first.notificationId,
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tMaker.query(api.notify.queue.listNotificationDeliveries, {
        organizationId: otherOrg,
        notificationId: first.notificationId,
      }),
    ).rejects.toThrow(/Notification not found in this organization/);
    const deletedNotificationId = await ctx.t.run(async (c) => {
      const id = await c.db.insert("notifications", {
        organizationId,
        recipientProfileId: harleyId,
        channel: "email",
        templateKey: "booking.created",
        eventType: "booking.created",
        subject: "s",
        body: "b",
        payload: "{}",
        status: "pending",
        idempotencyKey: "t6-will-delete",
        fireAt: now,
        nextAttemptAt: now,
        attempts: 0,
      });
      await c.db.delete("notifications", id);
      return id;
    });
    await expect(
      ctx.tMaker.query(api.notify.queue.listNotificationDeliveries, {
        organizationId,
        notificationId: deletedNotificationId,
      }),
    ).rejects.toThrow(/Notification not found in this organization/);
    await flushScheduledFunctions(ctx.t);
  });

  test("deliverDueNotifications: provider outcomes, retries/dead-letter, invalid recipients, suspends, archived/missing org, opt-out, quiet failure", async () => {
    const ctx = await setupUsers();
    const { organizationId, harleyId } = await setupOrgWithMember(
      ctx,
      "T6 Queue Deliver Org",
    );
    const now = Date.now() + 20_000_000;
    // Validation.
    await expect(
      ctx.t.mutation(internal.notify.queue.deliverDueNotifications, {
        now: 1.5,
      }),
    ).rejects.toThrow(/now/);
    await expect(
      ctx.t.mutation(internal.notify.queue.deliverDueNotifications, {
        now,
        limit: 0,
      }),
    ).rejects.toThrow(/limit/);
    await expect(
      ctx.t.mutation(internal.notify.queue.deliverDueNotifications, {
        now,
        limit: 201,
      }),
    ).rejects.toThrow(/limit/);

    // Happy paths: email (Resend test mode) + inApp.
    const emailId = await insertNotification(ctx, {
      organizationId,
      recipientProfileId: harleyId,
      channel: "email",
      fireAt: now,
      nextAttemptAt: now,
      idempotencyKey: "t6-deliver-email",
    });
    const inAppId = await insertNotification(ctx, {
      organizationId,
      recipientProfileId: harleyId,
      channel: "inApp",
      fireAt: now,
      nextAttemptAt: now,
      idempotencyKey: "t6-deliver-inapp",
    });
    const happy = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now, limit: 10 },
    );
    expect(happy).toMatchObject({
      processed: 2,
      sent: 2,
      retried: 0,
      deadLettered: 0,
      cancelled: 0,
      deferred: 0,
    });
    const happyRows = await ctx.t.run(async (c) => ({
      email: await c.db.get("notifications", emailId),
      inApp: await c.db.get("notifications", inAppId),
    }));
    expect(happyRows.email).toMatchObject({
      status: "sent",
      attempts: 1,
      sentAt: now,
    });
    expect(happyRows.email?.lastError).toBeUndefined();
    expect(happyRows.inApp).toMatchObject({ status: "sent", attempts: 1 });
    const happyDeliveries = await ctx.t.run((c) =>
      c.db.query("notificationDeliveries").collect(),
    );
    expect(happyDeliveries).toHaveLength(2);
    expect(happyDeliveries.map((d) => d.provider).sort()).toEqual([
      "inApp",
      "resend",
    ]);
    const emailDelivery = happyDeliveries.find((d) => d.provider === "resend");
    expect(emailDelivery?.status).toBe("sent");
    expect(emailDelivery?.providerMessageId).toBeTruthy();

    // Missing email address / invalid email paths fail without provider success.
    const noEmail = await createActor(ctx, "t6-no-email", "No Email", "");
    await ensureMembership(ctx, organizationId, noEmail.id, "member");
    const noEmailNotif = await insertNotification(ctx, {
      organizationId,
      recipientProfileId: noEmail.id,
      fireAt: now + 1,
      nextAttemptAt: now + 1,
      idempotencyKey: "t6-no-email",
    });
    const badEmail = await createActor(
      ctx,
      "t6-bad-email",
      "Bad Email",
      "not-an-email",
    );
    await ensureMembership(ctx, organizationId, badEmail.id, "member");
    const badEmailNotif = await insertNotification(ctx, {
      organizationId,
      recipientProfileId: badEmail.id,
      fireAt: now + 1,
      nextAttemptAt: now + 1,
      idempotencyKey: "t6-bad-email",
    });
    const failing = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now: now + 1, limit: 10 },
    );
    expect(failing).toMatchObject({
      processed: 2,
      sent: 0,
      retried: 2,
      deadLettered: 0,
    });
    const noEmailRow = await ctx.t.run((c) =>
      c.db.get("notifications", noEmailNotif),
    );
    expect(noEmailRow).toMatchObject({
      status: "pending",
      attempts: 1,
      nextAttemptAt: now + 1 + 30_000,
      lastError: "Recipient email is missing",
    });
    const badEmailRow = await ctx.t.run((c) =>
      c.db.get("notifications", badEmailNotif),
    );
    expect(badEmailRow?.attempts).toBe(1);
    expect(badEmailRow?.lastError).toMatch(/invalid/i);
    expect(badEmailRow?.nextAttemptAt).toBe(now + 1 + 30_000);
    // inApp ignores missing email.
    const blankInApp = await insertNotification(ctx, {
      organizationId,
      recipientProfileId: noEmail.id,
      channel: "inApp",
      fireAt: now + 2,
      nextAttemptAt: now + 2,
      idempotencyKey: "t6-blank-inapp",
    });
    expect(
      await ctx.t.mutation(internal.notify.queue.deliverDueNotifications, {
        now: now + 2,
        limit: 10,
      }),
    ).toMatchObject({ processed: 1, sent: 1 });
    expect(
      (await ctx.t.run((c) => c.db.get("notifications", blankInApp)))?.status,
    ).toBe("sent");

    // Attempt 5 failure dead-letters.
    const deadAttempt = await insertNotification(ctx, {
      organizationId,
      recipientProfileId: badEmail.id,
      fireAt: now + 100,
      nextAttemptAt: now + 100,
      attempts: 4,
      idempotencyKey: "t6-dead-email",
    });
    const deadRes = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now: now + 100, limit: 10 },
    );
    expect(deadRes).toMatchObject({ deadLettered: 1, retried: 0, sent: 0 });
    const deadRow = await ctx.t.run((c) =>
      c.db.get("notifications", deadAttempt),
    );
    expect(deadRow).toMatchObject({ status: "deadLetter", attempts: 5 });
    expect(deadRow?.lastError).toMatch(/dead-lettered after 5 attempts/);
    const deadDelivery = await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("notificationDeliveries")
        .withIndex("by_notification", (q) =>
          q.eq("notificationId", deadAttempt),
        )
        .collect();
      return rows[0];
    });
    expect(deadDelivery).toMatchObject({ attempt: 5, status: "failed" });

    // Recipient cancellation branches: missing profile, suspended profile, non-active membership.
    const tempProfile = await createActor(
      ctx,
      "t6-temp-recipient",
      "Temp Recipient",
      "t6-temp-recip@example.test",
    );
    await ensureMembership(ctx, organizationId, tempProfile.id, "member");
    const missingRecipient = await insertNotification(ctx, {
      organizationId,
      recipientProfileId: tempProfile.id,
      fireAt: now + 200,
      nextAttemptAt: now + 200,
      idempotencyKey: "t6-missing-recipient",
    });
    await ctx.t.run((c) => c.db.delete("userProfile", tempProfile.id));
    const suspendedRecipient = await createActor(
      ctx,
      "t6-susp-recipient",
      "Suspended Recipient",
      "t6-susp-recip@example.test",
      { accountStatus: "suspended" },
    );
    await ensureMembership(
      ctx,
      organizationId,
      suspendedRecipient.id,
      "member",
    );
    const suspendedNotif = await insertNotification(ctx, {
      organizationId,
      recipientProfileId: suspendedRecipient.id,
      fireAt: now + 200,
      nextAttemptAt: now + 200,
      idempotencyKey: "t6-suspended-recipient",
    });
    const expiredBanRecipient = await createActor(
      ctx,
      "t6-expired-recipient",
      "Expired Recipient",
      "delivered+t6expired@resend.dev",
      { accountStatus: "suspended", banExpiresAt: now - 1 },
    );
    await ensureMembership(
      ctx,
      organizationId,
      expiredBanRecipient.id,
      "member",
    );
    const expiredNotif = await insertNotification(ctx, {
      organizationId,
      recipientProfileId: expiredBanRecipient.id,
      fireAt: now + 200,
      nextAttemptAt: now + 200,
      idempotencyKey: "t6-expired-recipient",
    });
    const nonMember = await createActor(
      ctx,
      "t6-nonmember-recipient",
      "Nonmember Recipient",
      "t6-nonmember@example.test",
    );
    const nonMemberNotif = await insertNotification(ctx, {
      organizationId,
      recipientProfileId: nonMember.id,
      fireAt: now + 200,
      nextAttemptAt: now + 200,
      idempotencyKey: "t6-nonmember-recipient",
    });
    const cancelRes = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now: now + 200, limit: 10 },
    );
    expect(cancelRes).toMatchObject({
      processed: 4,
      cancelled: 3,
      sent: 1,
    });
    const cancelRows = await ctx.t.run(async (c) => ({
      missing: await c.db.get("notifications", missingRecipient),
      suspended: await c.db.get("notifications", suspendedNotif),
      expired: await c.db.get("notifications", expiredNotif),
      nonMember: await c.db.get("notifications", nonMemberNotif),
    }));
    expect(cancelRows.missing).toMatchObject({
      status: "cancelled",
      lastError: "Recipient profile not found",
    });
    expect(cancelRows.suspended).toMatchObject({
      status: "cancelled",
      lastError: "Recipient account is suspended",
    });
    expect(cancelRows.nonMember).toMatchObject({
      status: "cancelled",
      lastError: "Recipient is not an active member of this organization",
    });
    expect(cancelRows.expired?.status).toBe("sent");

    // Missing organization (deleted) cancels + audits organization cancellation.
    const doomedOrg = await createOrg(ctx, "T6 Queue Doomed Org");
    await ensureMembership(ctx, doomedOrg, harleyId, "member");
    const doomedNotif = await insertNotification(ctx, {
      organizationId: doomedOrg,
      recipientProfileId: harleyId,
      fireAt: now + 300,
      nextAttemptAt: now + 300,
      idempotencyKey: "t6-doomed-org",
    });
    await ctx.t.run((c) => c.db.delete("organizations", doomedOrg));
    const doomedRes = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now: now + 300, limit: 10 },
    );
    expect(doomedRes).toMatchObject({ processed: 1, cancelled: 1 });
    expect(
      (await ctx.t.run((c) => c.db.get("notifications", doomedNotif)))
        ?.lastError,
    ).toBe("Organization not found");
    const doomedAudits = (await auditRows(ctx, doomedOrg)).filter(
      (a) => a.action === "notification.cancelledOrganization",
    );
    expect(doomedAudits).toHaveLength(1);
    expect(doomedAudits[0]?.details).toBe("Organization not found");

    // Opt-out enforcement (templateKey OR eventType detection).
    const optHarley = await createActor(
      ctx,
      "t6-opt-harley",
      "Opt Harley",
      "delivered+t6optharley@resend.dev",
    );
    await ensureMembership(ctx, organizationId, optHarley.id, "member");
    await optHarley.t.mutation(
      api.notify.preferences.setMyNotificationPreferences,
      {
        organizationId,
        remindersOptOut: true,
        announcementsOptOut: true,
      },
    );
    const optReminderTemplate = await insertNotification(ctx, {
      organizationId,
      recipientProfileId: optHarley.id,
      templateKey: "reminder.upcoming",
      eventType: "reminder.due",
      fireAt: now + 400,
      nextAttemptAt: now + 400,
      idempotencyKey: "t6-opt-rem-template",
    });
    const optReminderEvent = await insertNotification(ctx, {
      organizationId,
      recipientProfileId: optHarley.id,
      templateKey: "booking.created",
      eventType: "reminder.due",
      fireAt: now + 400,
      nextAttemptAt: now + 400,
      idempotencyKey: "t6-opt-rem-event",
    });
    const optAnnouncementTemplate = await insertNotification(ctx, {
      organizationId,
      recipientProfileId: optHarley.id,
      templateKey: "announcement.generic",
      eventType: "other",
      fireAt: now + 400,
      nextAttemptAt: now + 400,
      idempotencyKey: "t6-opt-ann-template",
    });
    const optAnnouncementEvent = await insertNotification(ctx, {
      organizationId,
      recipientProfileId: optHarley.id,
      templateKey: "booking.created",
      eventType: "announcement",
      fireAt: now + 400,
      nextAttemptAt: now + 400,
      idempotencyKey: "t6-opt-ann-event",
    });
    const optNormal = await insertNotification(ctx, {
      organizationId,
      recipientProfileId: optHarley.id,
      fireAt: now + 400,
      nextAttemptAt: now + 400,
      idempotencyKey: "t6-opt-normal",
    });
    const optRes = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now: now + 400, limit: 10 },
    );
    expect(optRes).toMatchObject({
      processed: 5,
      sent: 1,
      cancelled: 4,
    });
    for (const id of [
      optReminderTemplate,
      optReminderEvent,
      optAnnouncementTemplate,
      optAnnouncementEvent,
    ]) {
      expect(
        await ctx.t.run((c) => c.db.get("notifications", id)),
      ).toMatchObject({
        status: "cancelled",
        lastError: "Recipient opted out",
      });
    }
    expect(
      (await ctx.t.run((c) => c.db.get("notifications", optNormal)))?.status,
    ).toBe("sent");
    const optAudits = (await auditRows(ctx, organizationId)).filter(
      (a) => a.action === "notification.cancelledOptOut",
    );
    expect(optAudits.length).toBeGreaterThanOrEqual(4);

    // Quiet-hours calculation failure during delivery dead-letters with error.
    const brokenOrg = await createOrg(ctx, "T6 Queue Broken Quiet Org");
    await ensureMembership(ctx, brokenOrg, harleyId, "member");
    await ctx.tMaker.mutation(api.notify.settings.upsertNotificationSettings, {
      organizationId: brokenOrg,
      quietHoursEnabled: true,
      quietHoursStartMinute: 22 * 60,
      quietHoursEndMinute: 7 * 60,
      reminderOffsetsMinutes: [60],
    });
    const quietFailureNotif = await insertNotification(ctx, {
      organizationId: brokenOrg,
      recipientProfileId: harleyId,
      fireAt: now + 500,
      nextAttemptAt: now + 500,
      idempotencyKey: "t6-quiet-failure",
    });
    await ctx.t.run((c) =>
      c.db.patch("organizations", brokenOrg, { timeZone: "Not/AZone" }),
    );
    const quietFailureRes = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now: now + 500, limit: 10 },
    );
    expect(quietFailureRes).toMatchObject({ deadLettered: 1 });
    const quietFailureRow = await ctx.t.run((c) =>
      c.db.get("notifications", quietFailureNotif),
    );
    expect(quietFailureRow).toMatchObject({
      status: "deadLetter",
      attempts: 1,
    });
    expect(quietFailureRow?.lastError).toMatch(
      /dead-lettered after 1 attempts/,
    );
    await flushScheduledFunctions(ctx.t);
  });

  test("reminder scheduling validations, quiet stale cancellation, reactivation, and dispatch revalidation", async () => {
    const { scheduleReminders } = await import("../convex/notify/reminders");
    const ctx = await setupUsers();
    const { organizationId, harleyId } = await setupOrgWithMember(
      ctx,
      "T6 Reminders Org",
    );
    const otherOrg = await createOrg(ctx, "T6 Reminders Other Org");
    const now = Date.UTC(2027, 5, 1, 0, 0, 0);
    const referenceTime = now + 4 * 3_600_000;
    const baseSchedule = {
      organizationId,
      recipientProfileId: harleyId,
      aggregateType: "booking",
      aggregateId: "t6-booking-rem",
      reminderKey: "booking.upcoming",
      referenceTime,
      context: {
        bookingTitle: "Reminder",
        participantName: "Harley",
        startsAt: new Date(referenceTime).toISOString(),
      },
      now,
    };
    // scheduleReminders validation.
    await expect(
      ctx.t.run((c) => scheduleReminders(c, { ...baseSchedule, now: 1.5 })),
    ).rejects.toThrow(/now must be an epoch-ms safe integer/);
    await expect(
      ctx.t.run((c) =>
        scheduleReminders(c, { ...baseSchedule, referenceTime: 1.5 }),
      ),
    ).rejects.toThrow(/referenceTime must be a safe integer/);
    await expect(
      ctx.t.run((c) =>
        scheduleReminders(c, {
          ...baseSchedule,
          channel: "sms" as unknown as "email",
        }),
      ),
    ).rejects.toThrow(/channel must be email or inApp/);
    // Quiet-hours enabled with missing org throws.
    const ghostOrg = await createOrg(ctx, "T6 Reminders Ghost Org");
    await ensureMembership(ctx, ghostOrg, harleyId, "member");
    await ctx.tMaker.mutation(api.notify.settings.upsertNotificationSettings, {
      organizationId: ghostOrg,
      quietHoursEnabled: true,
      quietHoursStartMinute: 22 * 60,
      quietHoursEndMinute: 7 * 60,
      reminderOffsetsMinutes: [60],
    });
    await ctx.t.run((c) => c.db.delete("organizations", ghostOrg));
    await expect(
      ctx.t.run((c) =>
        scheduleReminders(c, {
          ...baseSchedule,
          organizationId: ghostOrg,
          now,
        }),
      ),
    ).rejects.toThrow(/Organization not found/);

    // Default schedule: 1 offset [60], dedup repeat returns same row, cancelled reactivation.
    const firstSchedule = await ctx.t.run((c) =>
      scheduleReminders(c, baseSchedule),
    );
    expect(firstSchedule.scheduled).toBe(1);
    const repeatSchedule = await ctx.t.run((c) =>
      scheduleReminders(c, baseSchedule),
    );
    expect(repeatSchedule.scheduled).toBe(0);
    expect(repeatSchedule.reminderIds).toEqual(firstSchedule.reminderIds);
    const scheduledRow = await ctx.t.run((c) =>
      c.db.get("reminders", must(firstSchedule.reminderIds[0], "reminder")),
    );
    expect(scheduledRow).toMatchObject({
      organizationId,
      aggregateType: "booking",
      aggregateId: "t6-booking-rem",
      referenceTime,
      offsetMinutesBefore: 60,
      fireAt: referenceTime - 3_600_000,
      channel: "email",
      status: "scheduled",
      attempts: 0,
      nextAttemptAt: referenceTime - 3_600_000,
    });
    // inApp channel gives a distinct dedup key/row.
    const inAppSchedule = await ctx.t.run((c) =>
      scheduleReminders(c, { ...baseSchedule, channel: "inApp" }),
    );
    expect(inAppSchedule.scheduled).toBe(1);
    expect(inAppSchedule.reminderIds[0]).not.toBe(firstSchedule.reminderIds[0]);
    // Cancel then reactivate existing cancelled row (attempts reset, state cleared).
    await ctx.t.run(async (c) => {
      const id = must(firstSchedule.reminderIds[0], "reminder");
      await c.db.patch("reminders", id, {
        status: "cancelled",
        attempts: 3,
        lastError: "old error",
        dispatchedAt: 123,
      });
    });
    const reactivated = await ctx.t.run((c) =>
      scheduleReminders(c, {
        ...baseSchedule,
        context: { ...baseSchedule.context, bookingTitle: "Updated" },
      }),
    );
    expect(reactivated.scheduled).toBe(1);
    expect(reactivated.reminderIds).toEqual(firstSchedule.reminderIds);
    const reactivatedRow = await ctx.t.run((c) =>
      c.db.get("reminders", must(firstSchedule.reminderIds[0], "reminder")),
    );
    expect(reactivatedRow).toMatchObject({
      status: "scheduled",
      attempts: 0,
      fireAt: referenceTime - 3_600_000,
    });
    expect(reactivatedRow?.lastError).toBeUndefined();
    expect(reactivatedRow?.dispatchedAt).toBeUndefined();
    expect(JSON.parse(reactivatedRow?.context ?? "{}")).toMatchObject({
      bookingTitle: "Updated",
    });
    // Failed row also reactivates.
    await ctx.t.run((c) =>
      c.db.patch(
        "reminders",
        must(inAppSchedule.reminderIds[0], "inApp reminder"),
        { status: "failed", attempts: 5, lastError: "failed" },
      ),
    );
    const failedReactivation = await ctx.t.run((c) =>
      scheduleReminders(c, { ...baseSchedule, channel: "inApp" }),
    );
    expect(failedReactivation.scheduled).toBe(1);

    // Quiet hours stale: first schedule with quiet disabled, then enable quiet
    // so the existing scheduled row is cancelled on re-schedule.
    const quietOrg = await createOrg(ctx, "T6 Reminders Quiet Org", {
      timeZone: "UTC",
    });
    await ensureMembership(ctx, quietOrg, harleyId, "member");
    const quietNow = Date.UTC(2027, 6, 1, 20, 0, 0);
    const quietRef = Date.UTC(2027, 6, 1, 23, 30, 0); // fireAt 22:30 quiet
    const quietScheduleArgs = {
      organizationId: quietOrg,
      recipientProfileId: harleyId,
      aggregateType: "booking",
      aggregateId: "t6-quiet-booking",
      reminderKey: "booking.upcoming",
      referenceTime: quietRef,
      context: {
        bookingTitle: "Quiet",
        participantName: "Harley",
        startsAt: new Date(quietRef).toISOString(),
      },
      now: quietNow,
    };
    const quietInitial = await ctx.t.run((c) =>
      scheduleReminders(c, quietScheduleArgs),
    );
    expect(quietInitial.scheduled).toBe(1);
    await ctx.tMaker.mutation(api.notify.settings.upsertNotificationSettings, {
      organizationId: quietOrg,
      quietHoursEnabled: true,
      quietHoursStartMinute: 22 * 60,
      quietHoursEndMinute: 7 * 60,
      reminderOffsetsMinutes: [60],
    });
    const quietStale = await ctx.t.run((c) =>
      scheduleReminders(c, quietScheduleArgs),
    );
    expect(quietStale.scheduled).toBe(0);
    expect(quietStale.reminderIds).toEqual([]);
    const quietCancelledRow = await ctx.t.run((c) =>
      c.db.get(
        "reminders",
        must(quietInitial.reminderIds[0], "quiet reminder"),
      ),
    );
    expect(quietCancelledRow?.status).toBe("cancelled");
    expect(quietCancelledRow?.lastError).toMatch(/Quiet-hours deferral/);
    // Re-running stale with existing already cancelled leaves it cancelled.
    await ctx.t.run((c) =>
      scheduleReminders(c, quietScheduleArgs).then((r) => {
        expect(r.scheduled).toBe(0);
      }),
    );
    // Non-stale quiet deferral (deferred 07:00 < reference 10:00) still schedules.
    await ctx.tMaker.mutation(api.notify.settings.upsertNotificationSettings, {
      organizationId: quietOrg,
      quietHoursEnabled: true,
      quietHoursStartMinute: 22 * 60,
      quietHoursEndMinute: 7 * 60,
      reminderOffsetsMinutes: [660],
    });
    const nonStaleRef = Date.UTC(2027, 6, 2, 10, 0, 0); // fireAt 23:00 prev day, deferred 07:00
    const nonStale = await ctx.t.run((c) =>
      scheduleReminders(c, {
        ...quietScheduleArgs,
        referenceTime: nonStaleRef,
        aggregateId: "t6-quiet-nonstale",
        now: Date.UTC(2027, 6, 1, 20, 0, 0),
      }),
    );
    expect(nonStale.scheduled).toBe(1);
    // New stale reminder with no existing row creates nothing.
    await ctx.tMaker.mutation(api.notify.settings.upsertNotificationSettings, {
      organizationId: quietOrg,
      quietHoursEnabled: true,
      quietHoursStartMinute: 22 * 60,
      quietHoursEndMinute: 7 * 60,
      reminderOffsetsMinutes: [60],
    });
    const brandNewStale = await ctx.t.run((c) =>
      scheduleReminders(c, {
        ...quietScheduleArgs,
        aggregateId: "t6-quiet-brandnew",
      }),
    );
    expect(brandNewStale).toEqual({ scheduled: 0, reminderIds: [] });

    // Dispatch validation errors.
    for (const badLimit of [0, 201, 1.5]) {
      await expect(
        ctx.t.mutation(internal.notify.reminders.dispatchDueReminders, {
          limit: badLimit,
          now,
        }),
      ).rejects.toThrow(/limit/);
    }
    await expect(
      ctx.t.mutation(internal.notify.reminders.dispatchDueReminders, {
        now: 1.5,
      }),
    ).rejects.toThrow(/now/);
    // listReminders authz + limit.
    await expect(
      ctx.tHarley.query(api.notify.reminders.listReminders, { organizationId }),
    ).rejects.toThrow(/insufficient-role/);
    for (const badLimit of [0, 201, 1.5]) {
      await expect(
        ctx.tMaker.query(api.notify.reminders.listReminders, {
          organizationId,
          limit: badLimit,
        }),
      ).rejects.toThrow(/limit/);
    }
    const listedReminders = await ctx.tMaker.query(
      api.notify.reminders.listReminders,
      { organizationId },
    );
    expect(listedReminders.length).toBeGreaterThanOrEqual(2);
    expect(listedReminders.every((r) => !Object.hasOwn(r, "context"))).toBe(
      true,
    );

    // Dispatch aggregate revalidation branches.
    const dispatchNow = now + 10_000;
    const ref = dispatchNow + 3_600_000;
    const validContext = JSON.stringify({
      bookingTitle: "Dispatch",
      participantName: "Harley",
      startsAt: new Date(ref).toISOString(),
    });
    const deletedBooking = await insertBooking(ctx, {
      organizationId,
      participantProfileId: harleyId,
      status: "pending",
    });
    await ctx.t.run((c) => c.db.delete("bookings", deletedBooking));
    const bookingOtherOrg = await insertBooking(ctx, {
      organizationId: otherOrg,
      participantProfileId: harleyId,
      status: "pending",
    });
    const missingOccurrence = await insertOccurrenceFixture(ctx, {
      organizationId,
    });
    await ctx.t.run((c) =>
      c.db.delete("occurrences", missingOccurrence.occurrenceId),
    );
    const bookingMissingOccurrence = await insertBooking(ctx, {
      organizationId,
      participantProfileId: harleyId,
      status: "pending",
      occurrenceId: missingOccurrence.occurrenceId,
    });
    const cancelledOccurrence = await insertOccurrenceFixture(ctx, {
      organizationId,
      status: "cancelled",
    });
    const bookingCancelledOccurrence = await insertBooking(ctx, {
      organizationId,
      participantProfileId: harleyId,
      status: "pending",
      occurrenceId: cancelledOccurrence.occurrenceId,
    });
    const completedOccurrence = await insertOccurrenceFixture(ctx, {
      organizationId,
      status: "completed",
    });
    const bookingCompletedOccurrence = await insertBooking(ctx, {
      organizationId,
      participantProfileId: harleyId,
      status: "pending",
      occurrenceId: completedOccurrence.occurrenceId,
    });
    // Booking without occurrence: unsorted lines + wrong-org line ignored.
    const linesBooking = await insertBooking(ctx, {
      organizationId,
      participantProfileId: harleyId,
      status: "pending",
    });
    await ctx.t.run(async (c) => {
      const lineFields = {
        organizationId,
        bookingId: linesBooking,
        itemId: "ticket",
        description: "line",
        quantity: 1,
        setupFeeCents: 0,
        timeCostCents: 0,
        materialCostCents: 0,
        lineTotalCents: 0,
        rateCents: 0,
        unitName: "hour",
        durationMinutes: 60,
      };
      await c.db.insert("bookingLines", {
        ...lineFields,
        startsAt: ref + 3_600_000,
        endsAt: ref + 7_200_000,
      });
      await c.db.insert("bookingLines", {
        ...lineFields,
        startsAt: ref,
        endsAt: ref + 3_600_000,
      });
      await c.db.insert("bookingLines", {
        ...lineFields,
        organizationId: otherOrg,
        startsAt: ref - 10_000,
        endsAt: ref - 5_000,
      });
    });
    // Occurrence aggregate reminders.
    const occScheduled = await insertOccurrenceFixture(ctx, {
      organizationId,
      startsAt: ref,
    });
    const occMismatch = await insertOccurrenceFixture(ctx, {
      organizationId,
      startsAt: ref + 999_000,
    });
    const occOtherOrg = await insertOccurrenceFixture(ctx, {
      organizationId: otherOrg,
      startsAt: ref,
    });
    const occCompleted = await insertOccurrenceFixture(ctx, {
      organizationId,
      startsAt: ref,
      status: "completed",
    });
    // Recipient branches.
    const deletedRecipient = await createActor(
      ctx,
      "t6-rem-deleted",
      "Deleted Rem",
      "t6-rem-deleted@example.test",
    );
    await ctx.t.run((c) => c.db.delete("userProfile", deletedRecipient.id));
    const suspendedRecipient = await createActor(
      ctx,
      "t6-rem-suspended",
      "Suspended Rem",
      "t6-rem-suspended@example.test",
      { accountStatus: "suspended" },
    );
    await ensureMembership(
      ctx,
      organizationId,
      suspendedRecipient.id,
      "member",
    );
    const expiredBanRecipient = await createActor(
      ctx,
      "t6-rem-expired",
      "Expired Rem",
      "t6-rem-expired@example.test",
      { accountStatus: "suspended", banExpiresAt: dispatchNow - 1 },
    );
    await ensureMembership(
      ctx,
      organizationId,
      expiredBanRecipient.id,
      "member",
    );
    const nonMember = await createActor(
      ctx,
      "t6-rem-nonmember",
      "Nonmember Rem",
      "t6-rem-nonmember@example.test",
    );
    const optedOut = await createActor(
      ctx,
      "t6-rem-optout",
      "Optout Rem",
      "t6-rem-optout@example.test",
    );
    await ensureMembership(ctx, organizationId, optedOut.id, "member");
    await optedOut.t.mutation(
      api.notify.preferences.setMyNotificationPreferences,
      {
        organizationId,
        remindersOptOut: true,
        announcementsOptOut: false,
      },
    );
    const remindersToSeed: Array<{
      id: Promise<Id<"reminders">>;
      label: string;
      expectedError: string;
    }> = [];
    const scheduleSeed = async (
      label: string,
      overrides: Partial<Parameters<typeof insertReminder>[1]>,
      expectedError: string,
    ) => {
      const id = await insertReminder(ctx, {
        organizationId,
        recipientProfileId: harleyId,
        aggregateType: "booking",
        aggregateId: "x",
        referenceTime: ref,
        fireAt: dispatchNow,
        nextAttemptAt: dispatchNow,
        context: validContext,
        ...overrides,
      });
      remindersToSeed.push({ id: Promise.resolve(id), label, expectedError });
      return id;
    };
    void remindersToSeed;
    const cases = {
      deletedBooking: await scheduleSeed(
        "deleted booking",
        { aggregateType: "booking", aggregateId: deletedBooking },
        "Booking not found",
      ),
      otherOrgBooking: await scheduleSeed(
        "other org booking",
        { aggregateType: "booking", aggregateId: bookingOtherOrg },
        "Booking not found",
      ),
      missingOccurrence: await scheduleSeed(
        "missing occurrence",
        {
          aggregateType: "booking",
          aggregateId: bookingMissingOccurrence,
        },
        "Occurrence not found",
      ),
      cancelledOccurrence: await scheduleSeed(
        "cancelled occurrence",
        {
          aggregateType: "booking",
          aggregateId: bookingCancelledOccurrence,
        },
        "Occurrence is cancelled",
      ),
      completedOccurrence: await scheduleSeed(
        "completed occurrence",
        {
          aggregateType: "booking",
          aggregateId: bookingCompletedOccurrence,
        },
        "Occurrence is completed",
      ),
      linesMatch: await scheduleSeed(
        "lines match",
        { aggregateType: "booking", aggregateId: linesBooking },
        "",
      ),
      linesMismatch: await scheduleSeed(
        "lines mismatch",
        {
          aggregateType: "booking",
          aggregateId: linesBooking,
          referenceTime: ref + 3_600_000,
        },
        "Reminder reference time no longer matches",
      ),
      occurrenceAggregate: await scheduleSeed(
        "occurrence aggregate",
        {
          aggregateType: "occurrence",
          aggregateId: occScheduled.occurrenceId,
        },
        "",
      ),
      occurrenceMismatch: await scheduleSeed(
        "occurrence mismatch",
        {
          aggregateType: "occurrence",
          aggregateId: occMismatch.occurrenceId,
        },
        "Reminder reference time no longer matches",
      ),
      occurrenceOtherOrg: await scheduleSeed(
        "occurrence other org",
        {
          aggregateType: "occurrence",
          aggregateId: occOtherOrg.occurrenceId,
        },
        "Occurrence not found",
      ),
      occurrenceCompleted: await scheduleSeed(
        "occurrence completed",
        {
          aggregateType: "occurrence",
          aggregateId: occCompleted.occurrenceId,
        },
        "Occurrence is completed",
      ),
      occurrenceNonNormalizable: await scheduleSeed(
        "occurrence non-normalizable",
        { aggregateType: "occurrence", aggregateId: "not-an-id" },
        "",
      ),
      unknownAggregate: await scheduleSeed(
        "unknown aggregate",
        { aggregateType: "custom", aggregateId: "whatever" },
        "",
      ),
      deletedRecipient: await scheduleSeed(
        "deleted recipient",
        { recipientProfileId: deletedRecipient.id },
        "Recipient profile not found",
      ),
      suspendedRecipient: await scheduleSeed(
        "suspended recipient",
        { recipientProfileId: suspendedRecipient.id },
        "Recipient account is suspended",
      ),
      expiredRecipient: await scheduleSeed(
        "expired ban recipient",
        { recipientProfileId: expiredBanRecipient.id },
        "",
      ),
      nonMember: await scheduleSeed(
        "nonmember recipient",
        { recipientProfileId: nonMember.id },
        "not an active member of this organization",
      ),
      optedOut: await scheduleSeed(
        "opted out recipient",
        { recipientProfileId: optedOut.id },
        "Recipient opted out",
      ),
    };
    // Invalid contexts for the poison pill branch (array/null/primitive/object missing vars).
    const invalidContextIds = await ctx.t.run(async (c) => {
      const ids: Array<{ id: Id<"reminders">; context: string }> = [];
      for (const context of ["null", "[]", '"str"', "123", "{}"]) {
        const id = await c.db.insert("reminders", {
          organizationId,
          recipientProfileId: harleyId,
          aggregateType: "review",
          aggregateId: `invalid-context-${context}`,
          reminderKey: "booking.upcoming",
          referenceTime: ref,
          offsetMinutesBefore: 60,
          fireAt: dispatchNow,
          channel: "email",
          status: "scheduled",
          idempotencyKey: `t6-invalid-ctx-${context}`,
          context,
          attempts: 0,
          nextAttemptAt: dispatchNow,
        });
        ids.push({ id, context });
      }
      return ids;
    });
    const dispatchResult = await ctx.t.mutation(
      internal.notify.reminders.dispatchDueReminders,
      { now: dispatchNow, limit: 200 },
    );
    const expectedDispatched = 5; // linesMatch + occurrenceAggregate + occurrenceNonNormalizable + unknownAggregate + expiredRecipient
    const expectedCancelled = Object.values(cases).filter((id) =>
      [
        cases.deletedBooking,
        cases.otherOrgBooking,
        cases.missingOccurrence,
        cases.cancelledOccurrence,
        cases.completedOccurrence,
        cases.linesMismatch,
        cases.occurrenceMismatch,
        cases.occurrenceOtherOrg,
        cases.occurrenceCompleted,
        cases.deletedRecipient,
        cases.suspendedRecipient,
        cases.nonMember,
        cases.optedOut,
      ].includes(id),
    ).length;
    expect(dispatchResult.dispatched).toBe(expectedDispatched);
    expect(dispatchResult.cancelled).toBe(expectedCancelled);
    expect(dispatchResult.failed).toBe(invalidContextIds.length);
    for (const [label, id] of Object.entries(cases)) {
      const row = await ctx.t.run((c) => c.db.get("reminders", id));
      const expectedError =
        label === "deletedBooking"
          ? "Booking not found"
          : label === "otherOrgBooking"
            ? "Booking not found"
            : label === "missingOccurrence"
              ? "Occurrence not found"
              : label === "cancelledOccurrence"
                ? "Occurrence is cancelled"
                : label === "completedOccurrence"
                  ? "Occurrence is completed"
                  : label === "linesMatch"
                    ? ""
                    : label === "linesMismatch"
                      ? "Reminder reference time no longer matches the current schedule"
                      : label === "occurrenceAggregate"
                        ? ""
                        : label === "occurrenceMismatch"
                          ? "Reminder reference time no longer matches the current schedule"
                          : label === "occurrenceOtherOrg"
                            ? "Occurrence not found"
                            : label === "occurrenceCompleted"
                              ? "Occurrence is completed"
                              : label === "occurrenceNonNormalizable"
                                ? ""
                                : label === "unknownAggregate"
                                  ? ""
                                  : label === "deletedRecipient"
                                    ? "Recipient profile not found"
                                    : label === "suspendedRecipient"
                                      ? "Recipient account is suspended"
                                      : label === "expiredRecipient"
                                        ? ""
                                        : label === "nonMember"
                                          ? "Recipient is not an active member of this organization"
                                          : label === "optedOut"
                                            ? "Recipient opted out"
                                            : "";
      if (expectedError) {
        expect(row, label).toMatchObject({ status: "cancelled" });
        expect(row?.lastError, label).toContain(expectedError);
      } else {
        expect(row?.status, label).toBe("dispatched");
      }
    }
    for (const { id, context } of invalidContextIds) {
      const row = await ctx.t.run((c) => c.db.get("reminders", id));
      expect(row?.status, context).toBe("scheduled");
      expect(row?.attempts, context).toBe(1);
      expect(row?.lastError, context).toMatch(
        /invalid context|Missing notification/,
      );
    }
    // Legacy fallback (missing nextAttemptAt) + limit break + future nextAttemptAt skip.
    const fallbackNow = dispatchNow + 10_000_000;
    const legacy = await insertReminder(ctx, {
      organizationId,
      recipientProfileId: harleyId,
      aggregateType: "review",
      aggregateId: "legacy",
      referenceTime: fallbackNow + 3_600_000,
      fireAt: fallbackNow,
      nextAttemptAt: undefined,
      idempotencyKey: "t6-legacy-rem",
    });
    const futureNextAttempt = await insertReminder(ctx, {
      organizationId,
      recipientProfileId: harleyId,
      aggregateType: "review",
      aggregateId: "future-next",
      referenceTime: fallbackNow + 3_600_000,
      fireAt: fallbackNow - 1000,
      nextAttemptAt: fallbackNow + 60_000,
      idempotencyKey: "t6-future-next-rem",
    });
    const fallbackDispatch = await ctx.t.mutation(
      internal.notify.reminders.dispatchDueReminders,
      { now: fallbackNow, limit: 1 },
    );
    expect(fallbackDispatch.dispatched).toBe(1);
    expect(
      (await ctx.t.run((c) => c.db.get("reminders", legacy)))?.status,
    ).toBe("dispatched");
    expect(
      (await ctx.t.run((c) => c.db.get("reminders", futureNextAttempt)))
        ?.status,
    ).toBe("scheduled");
    await flushScheduledFunctions(ctx.t);
  });

  test("aggregate cancellation drains >2000 rows via scheduler batches and no-scheduler fallback", async () => {
    const {
      cancelNotificationsForAggregate,
      cancelNotificationsForAggregateBatch,
    } = await import("../convex/notify/queue");
    const { cancelRemindersForAggregate, cancelRemindersForAggregateBatch } =
      await import("../convex/notify/reminders");
    // Use an in-memory fake db for the >2000-row cursor threshold so the
    // pagination/branch behavior is deterministic and fast; real-db >500-row
    // cancellation is covered by the existing integration suite.
    const makeEnv = () => {
      type FakeRow = Record<string, unknown> & { _id: string; status: string };
      const tables = {
        notifications: [] as FakeRow[],
        reminders: [] as FakeRow[],
        auditEvents: [] as Array<Record<string, unknown>>,
      };
      const rowsFor = (table: string): Array<Record<string, unknown>> => {
        if (table === "notifications") return tables.notifications;
        if (table === "reminders") return tables.reminders;
        return tables.auditEvents;
      };
      let idSeq = 0;
      let patchCount = 0;
      const seed = (
        table: "notifications" | "reminders",
        count: number,
        active: (index: number) => boolean,
      ) => {
        for (let i = 0; i < count; i++) {
          const isActive = active(i);
          const status =
            table === "notifications"
              ? isActive
                ? "pending"
                : "sent"
              : isActive
                ? "scheduled"
                : "dispatched";
          rowsFor(table).push({
            _id: `${table}-${i}`,
            organizationId: "org-fake",
            aggregateType: "booking",
            aggregateId: "agg-fake",
            status,
          });
        }
      };
      const q: Record<string, (...args: unknown[]) => unknown> = {};
      q.eq = () => q;
      q.lte = () => q;
      q.gte = () => q;
      q.order = () => q;
      q.take = () => q;
      const db = {
        query: (table: string) => ({
          withIndex: (
            _name: string,
            callback?: (query: typeof q) => unknown,
          ) => {
            if (callback) callback(q);
            return {
              paginate: async (opts: {
                numItems: number;
                cursor?: string | null;
              }) => {
                const rows = rowsFor(table);
                const start =
                  opts.cursor === null || opts.cursor === undefined
                    ? 0
                    : Number(opts.cursor);
                const page = rows
                  .slice(start, start + opts.numItems)
                  .map((row) => ({ ...row }));
                const next = start + page.length;
                const isDone = next >= rows.length;
                return {
                  page,
                  isDone,
                  continueCursor: isDone ? "done" : String(next),
                };
              },
            };
          },
        }),
        patch: async (
          table: string,
          id: string,
          patch: Record<string, unknown>,
        ) => {
          const row = rowsFor(table).find((candidate) => candidate._id === id);
          if (!row) throw new Error(`fake patch missing ${table}:${id}`);
          Object.assign(row, patch);
          patchCount++;
        },
        insert: async (table: string, doc: Record<string, unknown>) => {
          const id = `fake-${table}-${idSeq++}`;
          rowsFor(table).push({ ...doc, _id: id });
          return id;
        },
      };
      const scheduled: Array<{
        delay: number;
        ref: unknown;
        args: Record<string, unknown>;
      }> = [];
      const scheduler = {
        runAfter: async (
          delay: number,
          ref: unknown,
          args: Record<string, unknown>,
        ) => {
          scheduled.push({ delay, ref, args });
          return `scheduled-${scheduled.length}`;
        },
      };
      return {
        seed,
        db,
        scheduler,
        scheduled,
        tables,
        get patchCount() {
          return patchCount;
        },
      };
    };
    type CancelCtx = Parameters<typeof cancelNotificationsForAggregate>[0];
    type ReminderCtx = Parameters<typeof cancelRemindersForAggregate>[0];
    const aggregateArgs = {
      organizationId: "org-fake" as Id<"organizations">,
      aggregateType: "booking",
      aggregateId: "agg-fake",
    };
    const notificationsHandler =
      cancelNotificationsForAggregateBatch as unknown as {
        _handler: (
          ctx: { db: unknown; scheduler: unknown },
          args: Record<string, unknown>,
        ) => Promise<{ cancelled: number }>;
      };
    const remindersHandler = cancelRemindersForAggregateBatch as unknown as {
      _handler: (
        ctx: { db: unknown; scheduler: unknown },
        args: Record<string, unknown>,
      ) => Promise<{ cancelled: number }>;
    };

    // Queue helper scheduler branch: first 20 pages process 2000 rows and
    // schedule the remaining cursor batch.
    const qEnv = makeEnv();
    qEnv.seed("notifications", 2005, (i) => i === 0 || i >= 2000);
    const qHelperResult = await cancelNotificationsForAggregate(
      {
        db: qEnv.db as unknown as CancelCtx["db"],
        scheduler: qEnv.scheduler as unknown as NonNullable<
          CancelCtx["scheduler"]
        >,
      },
      aggregateArgs,
      { reason: "bulk-q" },
    );
    expect(qHelperResult).toBe(1);
    expect(qEnv.scheduled).toHaveLength(1);
    expect(qEnv.scheduled[0]?.delay).toBe(0);
    expect(qEnv.scheduled[0]?.args).toMatchObject({
      organizationId: "org-fake",
      aggregateType: "booking",
      aggregateId: "agg-fake",
      reason: "bulk-q",
      cursor: "2000",
    });
    expect(qEnv.tables.auditEvents).toHaveLength(1);
    expect(qEnv.tables.auditEvents[0]).toMatchObject({
      action: "notifications.cancelledForAggregate",
      targetId: "agg-fake",
      details: "cancelled=1 reason=bulk-q",
    });
    // Batch handler with >2000 rows remaining schedules the next cursor batch,
    // then completes on the tail page.
    const qBatchEnv = makeEnv();
    qBatchEnv.seed("notifications", 4005, () => true);
    const qBatchCtx = { db: qBatchEnv.db, scheduler: qBatchEnv.scheduler };
    const qBatchBase = {
      organizationId: "org-fake",
      aggregateType: "booking",
      aggregateId: "agg-fake",
      reason: "batch-q",
    };
    expect(
      await notificationsHandler._handler(qBatchCtx, {
        ...qBatchBase,
        cursor: null,
      }),
    ).toEqual({ cancelled: 2000 });
    expect(qBatchEnv.scheduled).toHaveLength(1);
    expect(qBatchEnv.scheduled[0]?.args).toMatchObject({ cursor: "2000" });
    expect(
      await notificationsHandler._handler(qBatchCtx, {
        ...qBatchBase,
        cursor: "2000",
      }),
    ).toEqual({ cancelled: 2000 });
    expect(qBatchEnv.scheduled).toHaveLength(2);
    expect(qBatchEnv.scheduled[1]?.args).toMatchObject({ cursor: "4000" });
    expect(
      await notificationsHandler._handler(qBatchCtx, {
        ...qBatchBase,
        cursor: "4000",
      }),
    ).toEqual({ cancelled: 5 });
    expect(qBatchEnv.scheduled).toHaveLength(2);
    expect(qBatchEnv.tables.auditEvents.map((a) => a.details)).toEqual([
      "cancelled=2000 reason=batch-q",
      "cancelled=2000 reason=batch-q",
      "cancelled=5 reason=batch-q",
    ]);
    // Queue helper no-scheduler fallback drains remaining pages inline.
    const qFallbackEnv = makeEnv();
    qFallbackEnv.seed("notifications", 2005, () => true);
    const qFallbackResult = await cancelNotificationsForAggregate(
      { db: qFallbackEnv.db as unknown as CancelCtx["db"] },
      aggregateArgs,
      { reason: "fallback-q" },
    );
    expect(qFallbackResult).toBe(2005);
    expect(qFallbackEnv.patchCount).toBe(2005);
    expect(qFallbackEnv.tables.auditEvents).toEqual([
      expect.objectContaining({
        action: "notifications.cancelledForAggregate",
        details: "cancelled=2005 reason=fallback-q",
      }),
    ]);

    // Reminder helper scheduler branch; nested notification cancellation on an
    // empty notification table completes immediately.
    const rEnv = makeEnv();
    rEnv.seed("reminders", 2005, (i) => i === 0 || i >= 2000);
    const rHelperResult = await cancelRemindersForAggregate(
      {
        db: rEnv.db as unknown as ReminderCtx["db"],
        scheduler: rEnv.scheduler as unknown as NonNullable<
          ReminderCtx["scheduler"]
        >,
      },
      aggregateArgs,
      { reason: "bulk-r" },
    );
    expect(rHelperResult).toBe(1);
    expect(rEnv.scheduled).toHaveLength(1);
    expect(rEnv.scheduled[0]?.args).toMatchObject({
      organizationId: "org-fake",
      aggregateType: "booking",
      aggregateId: "agg-fake",
      reason: "bulk-r",
      cursor: "2000",
    });
    expect(rEnv.tables.auditEvents).toHaveLength(1);
    expect(rEnv.tables.auditEvents[0]).toMatchObject({
      action: "reminders.cancelledForAggregate",
      targetId: "agg-fake",
      details: "cancelled=1 reason=bulk-r",
    });
    const rBatchEnv = makeEnv();
    rBatchEnv.seed("reminders", 4005, () => true);
    const rBatchCtx = { db: rBatchEnv.db, scheduler: rBatchEnv.scheduler };
    const rBatchBase = {
      organizationId: "org-fake",
      aggregateType: "booking",
      aggregateId: "agg-fake",
      reason: "batch-r",
    };
    expect(
      await remindersHandler._handler(rBatchCtx, {
        ...rBatchBase,
        cursor: null,
      }),
    ).toEqual({ cancelled: 2000 });
    expect(rBatchEnv.scheduled).toHaveLength(1);
    expect(rBatchEnv.scheduled[0]?.args).toMatchObject({ cursor: "2000" });
    expect(
      await remindersHandler._handler(rBatchCtx, {
        ...rBatchBase,
        cursor: "2000",
      }),
    ).toEqual({ cancelled: 2000 });
    expect(rBatchEnv.scheduled).toHaveLength(2);
    expect(
      await remindersHandler._handler(rBatchCtx, {
        ...rBatchBase,
        cursor: "4000",
      }),
    ).toEqual({ cancelled: 5 });
    expect(rBatchEnv.scheduled).toHaveLength(2);
    expect(rBatchEnv.tables.auditEvents.map((a) => a.details)).toEqual([
      "cancelled=2000 reason=batch-r",
      "cancelled=2000 reason=batch-r",
      "cancelled=5 reason=batch-r",
    ]);
    const rFallbackEnv = makeEnv();
    rFallbackEnv.seed("reminders", 2005, () => true);
    const rFallbackResult = await cancelRemindersForAggregate(
      { db: rFallbackEnv.db as unknown as ReminderCtx["db"] },
      aggregateArgs,
      { reason: "fallback-r" },
    );
    expect(rFallbackResult).toBe(2005);
    expect(rFallbackEnv.patchCount).toBe(2005);
    expect(rFallbackEnv.tables.auditEvents).toEqual([
      expect.objectContaining({
        action: "reminders.cancelledForAggregate",
        details: "cancelled=2005 reason=fallback-r",
      }),
    ]);
  });

  test("emailEvents monotonic provider status matrix, PII-free audits, and non-string failure reason", async () => {
    const ctx = await setupUsers();
    const fixture = await ctx.t.run(async (c) => {
      const organizationId = await c.db.insert("organizations", {
        name: "T6 Email Events Org",
        slug: "t6-email-events-org",
        timeZone: "UTC",
        currency: "USD",
        status: "active",
      });
      await c.db.insert("memberships", {
        organizationId,
        userProfileId: ctx.makerId,
        role: "owner",
        status: "active",
      });
      const notificationId = await c.db.insert("notifications", {
        organizationId,
        recipientProfileId: ctx.makerId,
        channel: "email",
        templateKey: "booking.created",
        eventType: "booking.created",
        subject: "PII subject",
        body: "Body",
        payload: "{}",
        status: "sent",
        idempotencyKey: "t6-email-events",
        fireAt: 1,
        nextAttemptAt: 1,
        attempts: 1,
        sentAt: 1,
      });
      return { organizationId, notificationId };
    });
    const statuses: Array<string | undefined> = [
      undefined,
      "sent",
      "delivery_delayed",
      "delivered",
      "complained",
      "bounced",
      "failed",
      "cancelled",
      "unknown_status",
    ];
    const rank: Record<string, number> = {
      sent: 1,
      delivery_delayed: 2,
      delivered: 3,
      complained: 4,
      bounced: 5,
      failed: 5,
      cancelled: 100,
    };
    const eventPairs = [
      ["email.sent", "sent"],
      ["email.delivery_delayed", "delivery_delayed"],
      ["email.delivered", "delivered"],
      ["email.complained", "complained"],
      ["email.bounced", "bounced"],
      ["email.failed", "failed"],
    ] as const;
    const makeEvent = (
      type: string,
      extraData: Record<string, unknown> = {},
    ) => ({
      type,
      created_at: "2026-12-21T00:00:00.000Z",
      data: {
        created_at: "2026-12-21T00:00:00.000Z",
        email_id: "re_provider_email",
        from: "Isklab <notifications@example.test>",
        to: "recipient@example.test",
        subject: "PII subject",
        ...(type === "email.bounced"
          ? {
              bounce: {
                type: "permanent",
                message: "Mailbox does not exist",
                subType: "no_detail",
              },
            }
          : {}),
        ...(type === "email.failed"
          ? { failed: { reason: "Provider rejected" } }
          : {}),
        ...(type === "email.opened"
          ? {
              open: {
                ipAddress: "127.0.0.1",
                timestamp: "2026-12-21T00:00:00.000Z",
                userAgent: "t6-agent",
              },
            }
          : {}),
        ...(type === "email.clicked"
          ? {
              click: {
                ipAddress: "127.0.0.1",
                link: "https://example.test",
                timestamp: "2026-12-21T00:00:00.000Z",
                userAgent: "t6-agent",
              },
            }
          : {}),
        ...extraData,
      },
    });
    let expectedAudits = 0;
    for (const current of statuses) {
      for (const [eventType, nextStatus] of eventPairs) {
        const pid = `re-matrix-${current ?? "none"}-${nextStatus}`;
        const deliveryId = await ctx.t.run((c) =>
          c.db.insert("notificationDeliveries", {
            organizationId: fixture.organizationId,
            notificationId: fixture.notificationId,
            attempt: 1,
            provider: "resend",
            status: "sent",
            providerMessageId: pid,
            ...(current !== undefined
              ? { providerStatus: current, providerStatusUpdatedAt: 10 }
              : {}),
          }),
        );
        const nextRank = rank[nextStatus] ?? 0;
        // Unknown stored statuses fail closed and cancelled is terminal (100).
        const applies =
          current === undefined ||
          (Object.hasOwn(rank, current) && nextRank > (rank[current] ?? 0));
        const result = await ctx.t.mutation(
          internal.notify.emailEvents.handleEmailEvent,
          {
            id: pid as never,
            event: makeEvent(eventType) as never,
          },
        );
        expect(result, `${current} -> ${nextStatus}`).toEqual({
          updated: applies ? 1 : 0,
          providerStatus: nextStatus,
        });
        const row = await ctx.t.run((c) =>
          c.db.get("notificationDeliveries", deliveryId),
        );
        if (applies) {
          expect(row, `${current} -> ${nextStatus}`).toMatchObject({
            providerStatus: nextStatus,
          });
          expect(row?.providerStatusUpdatedAt).toBeGreaterThan(10);
          if (nextStatus === "bounced") {
            expect(row).toMatchObject({
              status: "failed",
              error: "Email bounced",
            });
          } else if (nextStatus === "failed") {
            expect(row).toMatchObject({
              status: "failed",
              error: "Provider rejected",
            });
          } else {
            expect(row?.status).toBe("sent");
            expect(row?.error).toBeUndefined();
          }
          if (
            nextStatus === "complained" ||
            nextStatus === "bounced" ||
            nextStatus === "failed"
          ) {
            expectedAudits++;
          }
        } else {
          expect(row?.providerStatus).toBe(current);
          expect(row?.providerStatusUpdatedAt).toBe(10);
        }
      }
    }
    // Empty/whitespace failure reasons default safely (validator requires a string).
    for (const [index, reason] of ["", "   "].entries()) {
      const pid = `re-default-failed-${index}`;
      const deliveryId = await ctx.t.run((c) =>
        c.db.insert("notificationDeliveries", {
          organizationId: fixture.organizationId,
          notificationId: fixture.notificationId,
          attempt: 1,
          provider: "resend",
          status: "sent",
          providerMessageId: pid,
        }),
      );
      const result = await ctx.t.mutation(
        internal.notify.emailEvents.handleEmailEvent,
        {
          id: pid as never,
          event: makeEvent("email.failed", {
            failed: { reason },
          }) as never,
        },
      );
      expect(result).toEqual({ updated: 1, providerStatus: "failed" });
      const row = await ctx.t.run((c) =>
        c.db.get("notificationDeliveries", deliveryId),
      );
      expect(row).toMatchObject({
        status: "failed",
        providerStatus: "failed",
        error: "Email failed",
      });
      expectedAudits++;
    }
    // Engagement events are ignored entirely.
    const ignoredId = await ctx.t.run((c) =>
      c.db.insert("notificationDeliveries", {
        organizationId: fixture.organizationId,
        notificationId: fixture.notificationId,
        attempt: 1,
        provider: "resend",
        status: "sent",
        providerMessageId: "re-ignored",
      }),
    );
    for (const eventType of ["email.opened", "email.clicked"]) {
      expect(
        await ctx.t.mutation(internal.notify.emailEvents.handleEmailEvent, {
          id: "re-ignored" as never,
          event: makeEvent(eventType) as never,
        }),
      ).toEqual({ updated: 0, ignored: true });
    }
    expect(
      await ctx.t.run((c) => c.db.get("notificationDeliveries", ignoredId)),
    ).toMatchObject({ status: "sent" });
    expect(
      (await ctx.t.run((c) => c.db.get("notificationDeliveries", ignoredId)))
        ?.providerStatus,
    ).toBeUndefined();
    const audits = await ctx.t.run((c) => c.db.query("auditEvents").collect());
    expect(audits).toHaveLength(expectedAudits);
    for (const audit of audits) {
      expect(audit.action).toMatch(
        /^notification\.email(Failed|Bounced|Complained)$/,
      );
      expect(audit.details).toMatch(
        /^providerStatus=(failed|bounced|complained)$/,
      );
      expect(audit.details).not.toMatch(
        /example\.test|PII|recipient|PII subject/,
      );
      expect(audit.organizationId).toBe(fixture.organizationId);
    }
    await flushScheduledFunctions(ctx.t);
  });
});

describe("T6 webhook endpoints, delivery, and HTTP", () => {
  test("endpoint validation, corrupt URL audit, cap, rotate/not-found, no-op update, and >200 delivery cascade", async () => {
    const ctx = await setupUsers();
    const { organizationId } = await setupOrgWithMember(
      ctx,
      "T6 Webhook Endpoints Org",
    );
    const otherOrg = await createOrg(ctx, "T6 Webhook Other Org");
    // Blank URL and duplicate wildcard validation.
    await expect(
      ctx.tMaker.mutation(api.webhooks.endpoints.createWebhookEndpoint, {
        organizationId,
        url: "   ",
      }),
    ).rejects.toThrow(/must not be empty/);
    await expect(
      ctx.tMaker.mutation(api.webhooks.endpoints.createWebhookEndpoint, {
        organizationId,
        url: "https://example.org/hook",
        events: ["*", "*"],
      }),
    ).rejects.toThrow(/duplicate webhook event: \*/);
    // Same-origin public URL + canonicalization + explicit secret returned once.
    const secret = "t6-webhook-secret-0123456789abcdef";
    const created = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId,
        url: " https://Example.ORG:8443/hook?token=topsecret ",
        description: "  primary  ",
        events: ["payment.recorded", "booking.created"],
        secret,
      },
    );
    expect(created.secret).toBe(secret);
    const listed = await ctx.tMaker.query(
      api.webhooks.endpoints.listWebhookEndpoints,
      { organizationId },
    );
    expect(listed[0]).toMatchObject({
      _id: created.endpointId,
      url: "https://example.org:8443/hook?token=topsecret",
      description: "primary",
      active: true,
      events: ["booking.created", "payment.recorded"],
    });
    expect(JSON.stringify(listed)).not.toContain(secret);
    expect(listed[0]).not.toHaveProperty("secret");
    // Generated secret path.
    const generated = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      { organizationId, url: "https://example.org/generated" },
    );
    expect(generated.secret).toMatch(/^whsec_[0-9a-f]{64}$/);
    // Minimal secret boundaries (32 chars, high entropy) pass.
    const minSecret = "0123456789abcdefABCDEFGHIJKLMNOP";
    expect(
      (
        await ctx.tMaker.mutation(
          api.webhooks.endpoints.createWebhookEndpoint,
          {
            organizationId: otherOrg,
            url: "https://example.org/min-secret",
            secret: minSecret.slice(0, 32),
          },
        )
      ).secret,
    ).toHaveLength(32);

    // Update no-op returns endpointId without patching or auditing/cancelling.
    const pendingForNoop = await ctx.t.run((c) =>
      c.db.insert("webhookDeliveries", {
        organizationId,
        endpointId: created.endpointId,
        eventId: "noop-delivery",
        eventType: "booking.created",
        payload: "{}",
        status: "pending",
        attempts: 0,
        nextAttemptAt: Date.now(),
      }),
    );
    const auditsBeforeNoop = (await auditRows(ctx, organizationId)).length;
    expect(
      await ctx.tMaker.mutation(api.webhooks.endpoints.updateWebhookEndpoint, {
        organizationId,
        endpointId: created.endpointId,
      }),
    ).toEqual({ endpointId: created.endpointId });
    expect((await auditRows(ctx, organizationId)).length).toBe(
      auditsBeforeNoop,
    );
    expect(
      await ctx.t.run((c) => c.db.get("webhookDeliveries", pendingForNoop)),
    ).not.toBeNull();
    // Corrupt stored URL is handled by urlForAudit without crashing/leaking.
    await ctx.t.run((c) =>
      c.db.patch("webhookEndpoints", created.endpointId, {
        url: "not a valid url",
      }),
    );
    await ctx.tMaker.mutation(api.webhooks.endpoints.updateWebhookEndpoint, {
      organizationId,
      endpointId: created.endpointId,
      description: "after corrupt url",
    });
    const corruptAudit = (await auditRows(ctx, organizationId)).find(
      (a) =>
        a.action === "webhookEndpoint.updated" &&
        a.details?.includes("changed=description"),
    );
    expect(corruptAudit?.details).toContain("url= events=");
    // Update URL cancels pending/failed rows in bounded batches (first 100
    // inline, scheduled continuation drains the rest, >200 total) while
    // preserving delivered/deadLetter terminal rows.
    const cascadeEndpoint = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId,
        url: "https://example.org/cascade",
        secret: "cascade-secret-0123456789abcdefgh",
      },
    );
    const cascadeRows = await ctx.t.run(async (c) => {
      const ids: Array<Id<"webhookDeliveries">> = [];
      for (let i = 0; i < 205; i++) {
        ids.push(
          await c.db.insert("webhookDeliveries", {
            organizationId,
            endpointId: cascadeEndpoint.endpointId,
            eventId: `cascade-${i}`,
            eventType: "booking.created",
            payload: "{}",
            status: i % 2 === 0 ? "pending" : "failed",
            attempts: i % 2 === 0 ? 0 : 1,
            nextAttemptAt: Date.now(),
          }),
        );
      }
      const delivered = await c.db.insert("webhookDeliveries", {
        organizationId,
        endpointId: cascadeEndpoint.endpointId,
        eventId: "cascade-delivered",
        eventType: "booking.created",
        payload: "{}",
        status: "delivered",
        attempts: 1,
        nextAttemptAt: Date.now(),
      });
      const dead = await c.db.insert("webhookDeliveries", {
        organizationId,
        endpointId: cascadeEndpoint.endpointId,
        eventId: "cascade-dead",
        eventType: "booking.created",
        payload: "{}",
        status: "deadLetter",
        attempts: 5,
        nextAttemptAt: Date.now(),
      });
      return { ids, delivered, dead };
    });
    await ctx.tMaker.mutation(api.webhooks.endpoints.updateWebhookEndpoint, {
      organizationId,
      endpointId: cascadeEndpoint.endpointId,
      url: "https://example.org/cascade-v2",
    });
    await flushScheduledFunctions(ctx.t);
    const cascadeAfter = await ctx.t.run(async (c) => {
      const removed = [];
      for (const id of cascadeRows.ids) {
        if ((await c.db.get("webhookDeliveries", id)) !== null)
          removed.push(id);
      }
      return {
        remainingPendingOrFailed: removed.length,
        delivered: await c.db.get("webhookDeliveries", cascadeRows.delivered),
        dead: await c.db.get("webhookDeliveries", cascadeRows.dead),
      };
    });
    expect(cascadeAfter.remainingPendingOrFailed).toBe(0);
    expect(cascadeAfter.delivered).not.toBeNull();
    expect(cascadeAfter.dead).not.toBeNull();
    const cascadeAudit = (await auditRows(ctx, organizationId)).find(
      (a) =>
        a.action === "webhookEndpoint.updated" &&
        a.targetId === cascadeEndpoint.endpointId,
    );
    expect(cascadeAudit?.details).toContain("cancelledDeliveries=100");
    // Per-org endpoint cap (50).
    const capOrg = await createOrg(ctx, "T6 Webhook Cap Org");
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 50; i++) {
        await c.db.insert("webhookEndpoints", {
          organizationId: capOrg,
          url: `https://example.org/cap-${i}`,
          secret: `cap-secret-${i}-0123456789abcdef`,
          active: true,
          events: ["*"],
        });
      }
    });
    await expect(
      ctx.tMaker.mutation(api.webhooks.endpoints.createWebhookEndpoint, {
        organizationId: capOrg,
        url: "https://example.org/over-cap",
      }),
    ).rejects.toThrow(/At most 50 webhook endpoints/);
    // Rotation returns new secret once, updates row, audit omits secrets.
    const rotated = await ctx.tMaker
      .mutation(api.webhooks.endpoints.rotateWebhookSecret, {
        organizationId: otherOrg,
        endpointId: generated.endpointId,
      })
      .then(
        () => null,
        (e: unknown) => (e instanceof Error ? e.message : String(e)),
      );
    // Cross-org rotation fails not found; rotate in owning org works.
    expect(rotated).toMatch(/not found in this organization/);
    // Find generated endpoint id in orgA list.
    const orgAList = await ctx.tMaker.query(
      api.webhooks.endpoints.listWebhookEndpoints,
      { organizationId },
    );
    const generatedRow = must(
      orgAList.find((e) => e.url.includes("/generated")),
      "generated endpoint",
    );
    const rotatedOwn = await ctx.tMaker.mutation(
      api.webhooks.endpoints.rotateWebhookSecret,
      { organizationId, endpointId: generatedRow._id },
    );
    expect(rotatedOwn.secret).toMatch(/^whsec_[0-9a-f]{64}$/);
    expect(rotatedOwn.secret).not.toBe(generated.secret);
    const rotateAudit = (await auditRows(ctx, organizationId)).find(
      (a) =>
        a.action === "webhookEndpoint.secretRotated" &&
        a.targetId === generatedRow._id,
    );
    expect(rotateAudit?.details).toBe("url=https://example.org/generated");
    expect(rotateAudit?.details).not.toContain(rotatedOwn.secret);
    // Rotate missing endpoint error.
    const deletedEndpointId = await ctx.t.run(async (c) => {
      const id = await c.db.insert("webhookEndpoints", {
        organizationId,
        url: "https://example.org/delete-me",
        secret: "delete-me-secret-0123456789abcdefgh",
        active: true,
        events: ["*"],
      });
      await c.db.delete("webhookEndpoints", id);
      return id;
    });
    await expect(
      ctx.tMaker.mutation(api.webhooks.endpoints.rotateWebhookSecret, {
        organizationId,
        endpointId: deletedEndpointId,
      }),
    ).rejects.toThrow(/not found in this organization/);
    // Delete cascades terminal and pending rows through scheduled batches.
    const deleted = await ctx.tMaker.mutation(
      api.webhooks.endpoints.deleteWebhookEndpoint,
      { organizationId, endpointId: cascadeEndpoint.endpointId },
    );
    expect(deleted).toEqual({ deleted: true, cascadeScheduled: true });
    await flushScheduledFunctions(ctx.t);
    expect(
      await ctx.t.run((c) =>
        c.db.get("webhookDeliveries", cascadeRows.delivered),
      ),
    ).toBeNull();
    // listWebhookDeliveries limit validation + endpoint filter violation.
    await expect(
      ctx.tMaker.query(api.webhooks.endpoints.listWebhookDeliveries, {
        organizationId,
        limit: 201,
      }),
    ).rejects.toThrow(/limit/);
    await flushScheduledFunctions(ctx.t);
  });

  test("delivery claim/authorize/cancel/record variants and dispatch invalid payload/signed success", async () => {
    const ctx = await setupUsers();
    const { organizationId, harleyId } = await setupOrgWithMember(
      ctx,
      "T6 Webhook Delivery Org",
    );
    const endpoint = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId,
        url: "https://example.org/delivery",
        events: ["booking.created"],
        secret: "t6-delivery-secret-0123456789abcdef",
      },
    );
    const now = Date.now() + 40_000_000;
    // Claim input validation.
    await expect(
      ctx.t.mutation(internal.webhooks.delivery.claimDueWebhookDeliveries, {
        limit: 5,
        now: 1.5,
      }),
    ).rejects.toThrow(/now/);
    // Seed eligible + unsubscribed + missing endpoint + missing org rows.
    const eligible = await ctx.t.run((c) =>
      c.db.insert("webhookDeliveries", {
        organizationId,
        endpointId: endpoint.endpointId,
        eventId: "evt-eligible",
        eventType: "booking.created",
        payload: "{}",
        status: "pending",
        attempts: 0,
        nextAttemptAt: now - 10,
      }),
    );
    const unsubscribed = await ctx.t.run((c) =>
      c.db.insert("webhookDeliveries", {
        organizationId,
        endpointId: endpoint.endpointId,
        eventId: "evt-unsubscribed",
        eventType: "payment.recorded",
        payload: "{}",
        status: "pending",
        attempts: 0,
        nextAttemptAt: now - 9,
      }),
    );
    const orphanEndpointDelivery = await ctx.t.run(async (c) => {
      const tempEndpoint = await c.db.insert("webhookEndpoints", {
        organizationId,
        url: "https://example.org/temp",
        secret: "temp-secret-0123456789abcdefghij",
        active: true,
        events: ["*"],
      });
      const id = await c.db.insert("webhookDeliveries", {
        organizationId,
        endpointId: tempEndpoint,
        eventId: "evt-orphan-endpoint",
        eventType: "booking.created",
        payload: "{}",
        status: "pending",
        attempts: 0,
        nextAttemptAt: now - 8,
      });
      await c.db.delete("webhookEndpoints", tempEndpoint);
      return id;
    });
    const orphanOrgDelivery = await ctx.t.run(async (c) => {
      const tempOrg = await c.db.insert("organizations", {
        name: "Deleted Delivery Org",
        slug: "deleted-delivery-org",
        timeZone: "UTC",
        currency: "USD",
        status: "active",
      });
      const tempEndpoint = await c.db.insert("webhookEndpoints", {
        organizationId: tempOrg,
        url: "https://example.org/temp-org",
        secret: "temp-org-secret-0123456789abcdef",
        active: true,
        events: ["*"],
      });
      const id = await c.db.insert("webhookDeliveries", {
        organizationId: tempOrg,
        endpointId: tempEndpoint,
        eventId: "evt-orphan-org",
        eventType: "booking.created",
        payload: "{}",
        status: "pending",
        attempts: 0,
        nextAttemptAt: now - 7,
      });
      await c.db.delete("organizations", tempOrg);
      return id;
    });
    const claimed = await ctx.t.mutation(
      internal.webhooks.delivery.claimDueWebhookDeliveries,
      { limit: 10, now },
    );
    expect(claimed.deliveries.map((d) => d._id)).toEqual([eligible]);
    expect(claimed.cancelled).toBe(3);
    expect(claimed.endpoints).toHaveLength(1);
    expect(claimed.endpoints[0]).toMatchObject({
      _id: endpoint.endpointId,
      secret: "t6-delivery-secret-0123456789abcdef",
    });
    // Lease duration for limit 10: 60s + 10 * (10s + 10s) = 260s.
    expect(claimed.deliveries[0]?.leaseUntil).toBe(now + 260_000);
    const cancelledRows = await ctx.t.run(async (c) => ({
      unsubscribed: await c.db.get("webhookDeliveries", unsubscribed),
      orphanEndpoint: await c.db.get(
        "webhookDeliveries",
        orphanEndpointDelivery,
      ),
      orphanOrg: await c.db.get("webhookDeliveries", orphanOrgDelivery),
    }));
    expect(cancelledRows).toEqual({
      unsubscribed: null,
      orphanEndpoint: null,
      orphanOrg: null,
    });
    const claimAudits = await ctx.t.run((c) =>
      c.db.query("auditEvents").collect(),
    );
    expect(
      claimAudits
        .filter((a) => a.action === "webhookDelivery.cancelled")
        .map((a) => a.details),
    ).toEqual(
      expect.arrayContaining([
        "payment.recorded Webhook endpoint is not subscribed to this event",
        "booking.created Webhook endpoint not found",
        "booking.created Organization not found",
      ]),
    );
    // Minimum lease for limit 1 is 120s.
    const secondEligible = await ctx.t.run((c) =>
      c.db.insert("webhookDeliveries", {
        organizationId,
        endpointId: endpoint.endpointId,
        eventId: "evt-eligible-2",
        eventType: "booking.created",
        payload: "{}",
        status: "pending",
        attempts: 0,
        nextAttemptAt: now - 1,
      }),
    );
    const now2 = now + 5000;
    const claimedOne = await ctx.t.mutation(
      internal.webhooks.delivery.claimDueWebhookDeliveries,
      { limit: 1, now: now2 },
    );
    expect(claimedOne.deliveries.map((d) => d._id)).toEqual([secondEligible]);
    expect(claimedOne.deliveries[0]?.leaseUntil).toBe(now2 + 120_000);

    // authorizeWebhookDelivery variants.
    const authEndpoint = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId,
        url: "https://example.org/auth",
        events: ["booking.created"],
        secret: "t6-auth-secret-0123456789abcdefgh",
      },
    );
    const authArgsBase = {
      endpointId: authEndpoint.endpointId,
      eventType: "booking.created",
      snapshotUrl: "https://example.org/auth",
      snapshotSecret: "t6-auth-secret-0123456789abcdefgh",
    };
    const seedDelivery = (overrides: Record<string, unknown> = {}) =>
      ctx.t.run(async (c) => {
        // Stamp the endpoint's current revision (deactivate/reactivate below
        // bump it); an undefined revision would be legacy-0 and stale.
        const currentEndpoint = await c.db.get(
          "webhookEndpoints",
          authEndpoint.endpointId,
        );
        return await c.db.insert("webhookDeliveries", {
          organizationId,
          endpointId: authEndpoint.endpointId,
          eventId: `evt-auth-${Math.random()}`,
          eventType: "booking.created",
          payload: "{}",
          status: "pending",
          attempts: 0,
          nextAttemptAt: now,
          leaseUntil: 1000,
          revision: currentEndpoint?.revision ?? 0,
          ...overrides,
        });
      });
    const missingDeliveryId = await ctx.t.run(async (c) => {
      const id = await c.db.insert("webhookDeliveries", {
        organizationId,
        endpointId: authEndpoint.endpointId,
        eventId: "evt-missing",
        eventType: "booking.created",
        payload: "{}",
        status: "pending",
        attempts: 0,
        nextAttemptAt: now,
        leaseUntil: 1000,
      });
      await c.db.delete("webhookDeliveries", id);
      return id;
    });
    expect(
      await ctx.t.mutation(
        internal.webhooks.delivery.authorizeWebhookDelivery,
        {
          deliveryId: missingDeliveryId,
          ...authArgsBase,
          leaseToken: 1000,
        },
      ),
    ).toEqual({
      proceed: false,
      cancelled: false,
      stale: false,
      reason: "Delivery not found",
    });
    for (const finalStatus of ["delivered", "deadLetter"] as const) {
      const finalized = await seedDelivery({
        status: finalStatus,
        leaseUntil: 2000,
      });
      expect(
        await ctx.t.mutation(
          internal.webhooks.delivery.authorizeWebhookDelivery,
          {
            deliveryId: finalized,
            ...authArgsBase,
            leaseToken: 2000,
          },
        ),
      ).toEqual({
        proceed: false,
        cancelled: false,
        stale: false,
        reason: "Delivery already finalized",
      });
    }
    const staleLease = await seedDelivery({ leaseUntil: 3000 });
    expect(
      await ctx.t.mutation(
        internal.webhooks.delivery.authorizeWebhookDelivery,
        {
          deliveryId: staleLease,
          ...authArgsBase,
          leaseToken: 2999,
        },
      ),
    ).toEqual({
      proceed: false,
      cancelled: false,
      stale: true,
      reason: "Delivery lease is no longer held",
    });
    // Org missing / archived cancellation.
    for (const mode of ["missing", "archived"] as const) {
      const tempOrgId = await ctx.t.run(async (c) => {
        const orgId = await c.db.insert("organizations", {
          name: `T6 Auth Org ${mode}`,
          slug: `t6-auth-org-${mode}`,
          timeZone: "UTC",
          currency: "USD",
          status: "active",
        });
        const epId = await c.db.insert("webhookEndpoints", {
          organizationId: orgId,
          url: "https://example.org/auth-org",
          secret: "auth-org-secret-0123456789abcdefgh",
          active: true,
          events: ["*"],
        });
        await c.db
          .insert("webhookDeliveries", {
            organizationId: orgId,
            endpointId: epId,
            eventId: `evt-${mode}`,
            eventType: "booking.created",
            payload: "{}",
            status: "pending",
            attempts: 0,
            nextAttemptAt: now,
            leaseUntil: 4000,
          })
          .then(async (deliveryId) => {
            if (mode === "missing") {
              await c.db.delete("organizations", orgId);
            } else {
              await c.db.patch("organizations", orgId, { status: "archived" });
            }
            return deliveryId;
          });
        const deliveryRow = await c.db
          .query("webhookDeliveries")
          .collect()
          .then((rows) => rows.find((r) => r.eventId === `evt-${mode}`));
        return {
          orgId,
          epId,
          deliveryId: must(deliveryRow, "org delivery")._id,
          url: "https://example.org/auth-org",
          secret: "auth-org-secret-0123456789abcdefgh",
        };
      });
      const result = await ctx.t.mutation(
        internal.webhooks.delivery.authorizeWebhookDelivery,
        {
          deliveryId: tempOrgId.deliveryId,
          endpointId: tempOrgId.epId,
          eventType: "booking.created",
          snapshotUrl: tempOrgId.url,
          snapshotSecret: tempOrgId.secret,
          leaseToken: 4000,
        },
      );
      expect(result).toMatchObject({
        proceed: false,
        cancelled: true,
        stale: false,
      });
      expect(result.reason).toBe(
        mode === "missing" ? "Organization not found" : "Organization archived",
      );
      expect(
        await ctx.t.run((c) =>
          c.db.get("webhookDeliveries", tempOrgId.deliveryId),
        ),
      ).toBeNull();
    }
    // Endpoint missing → cancelled.
    const endpointMissing = await ctx.t.run(async (c) => {
      const tempEp = await c.db.insert("webhookEndpoints", {
        organizationId,
        url: "https://example.org/gone",
        secret: "gone-secret-0123456789abcdefghij",
        active: true,
        events: ["*"],
      });
      const deliveryId = await c.db.insert("webhookDeliveries", {
        organizationId,
        endpointId: tempEp,
        eventId: "evt-endpoint-gone",
        eventType: "booking.created",
        payload: "{}",
        status: "pending",
        attempts: 0,
        nextAttemptAt: now,
        leaseUntil: 5000,
      });
      await c.db.delete("webhookEndpoints", tempEp);
      return { deliveryId, endpointId: tempEp };
    });
    expect(
      await ctx.t.mutation(
        internal.webhooks.delivery.authorizeWebhookDelivery,
        {
          deliveryId: endpointMissing.deliveryId,
          endpointId: endpointMissing.endpointId,
          eventType: "booking.created",
          snapshotUrl: "https://example.org/gone",
          snapshotSecret: "gone-secret-0123456789abcdefghij",
          leaseToken: 5000,
        },
      ),
    ).toMatchObject({
      proceed: false,
      cancelled: true,
      reason: "Webhook endpoint not found",
    });
    // Inactive endpoint (deactivate first, then seed so update cleanup does not
    // delete the row before authorization revalidates it).
    await ctx.tMaker.mutation(api.webhooks.endpoints.updateWebhookEndpoint, {
      organizationId,
      endpointId: authEndpoint.endpointId,
      active: false,
    });
    const inactiveDelivery = await seedDelivery({ leaseUntil: 6000 });
    expect(
      await ctx.t.mutation(
        internal.webhooks.delivery.authorizeWebhookDelivery,
        {
          deliveryId: inactiveDelivery,
          ...authArgsBase,
          leaseToken: 6000,
        },
      ),
    ).toMatchObject({
      proceed: false,
      cancelled: true,
      reason: "Webhook endpoint is inactive",
    });
    await ctx.tMaker.mutation(api.webhooks.endpoints.updateWebhookEndpoint, {
      organizationId,
      endpointId: authEndpoint.endpointId,
      active: true,
    });
    // Snapshot mismatches: url/secret/eventType/subscription/endpointId.
    const mismatchCases: Array<{
      label: string;
      overrides: Record<string, unknown>;
      args: Partial<typeof authArgsBase>;
      leaseToken: number;
      mutateDb?: () => Promise<void>;
    }> = [
      {
        label: "url",
        overrides: {},
        args: { snapshotUrl: "https://example.org/changed" },
        leaseToken: 7000,
      },
      {
        label: "secret",
        overrides: {},
        args: { snapshotSecret: "different-secret-0123456789abcdef" },
        leaseToken: 7100,
      },
      {
        label: "eventType",
        overrides: {},
        args: { eventType: "payment.recorded" },
        leaseToken: 7200,
      },
      {
        label: "unsubscribed",
        overrides: {},
        args: {},
        leaseToken: 7300,
        mutateDb: async () => {
          await ctx.t.run((c) =>
            c.db.patch("webhookEndpoints", authEndpoint.endpointId, {
              events: ["payment.recorded"],
            }),
          );
        },
      },
      {
        label: "endpointId",
        overrides: {},
        args: {},
        leaseToken: 7400,
      },
    ];
    const authEndpoint2 = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId,
        url: "https://example.org/auth2",
        events: ["booking.created"],
        secret: "t6-auth2-secret-0123456789abcdef",
      },
    );
    for (const c of mismatchCases) {
      const deliveryId = await seedDelivery({
        leaseUntil: c.leaseToken,
        ...c.overrides,
      });
      if (c.mutateDb) await c.mutateDb();
      const args =
        c.label === "endpointId"
          ? {
              deliveryId,
              endpointId: authEndpoint2.endpointId,
              eventType: "booking.created",
              snapshotUrl: "https://example.org/auth2",
              snapshotSecret: "t6-auth2-secret-0123456789abcdef",
              leaseToken: c.leaseToken,
            }
          : {
              deliveryId,
              ...authArgsBase,
              ...c.args,
              leaseToken: c.leaseToken,
            };
      const result = await ctx.t.mutation(
        internal.webhooks.delivery.authorizeWebhookDelivery,
        args,
      );
      expect(result, c.label).toMatchObject({
        proceed: false,
        cancelled: true,
      });
      expect(result.reason, c.label).toBe(
        "Webhook endpoint changed during batch",
      );
      if (c.mutateDb) {
        await ctx.t.run((c) =>
          c.db.patch("webhookEndpoints", authEndpoint.endpointId, {
            events: ["booking.created"],
          }),
        );
      }
    }
    // Valid authorization proceeds.
    const validAuth = await seedDelivery({ leaseUntil: 8000 });
    expect(
      await ctx.t.mutation(
        internal.webhooks.delivery.authorizeWebhookDelivery,
        {
          deliveryId: validAuth,
          ...authArgsBase,
          leaseToken: 8000,
        },
      ),
    ).toEqual({ proceed: true, cancelled: false, stale: false });

    // cancelWebhookDelivery variants.
    expect(
      await ctx.t.mutation(internal.webhooks.delivery.cancelWebhookDelivery, {
        deliveryId: missingDeliveryId,
        leaseToken: 1,
        reason: "missing",
      }),
    ).toEqual({ cancelled: false });
    const cancelMismatch = await seedDelivery({ leaseUntil: 8100 });
    expect(
      await ctx.t.mutation(internal.webhooks.delivery.cancelWebhookDelivery, {
        deliveryId: cancelMismatch,
        leaseToken: 8199,
        reason: "mismatch",
      }),
    ).toEqual({ cancelled: false });
    const blankReasonCancel = await seedDelivery({ leaseUntil: 8200 });
    expect(
      await ctx.t.mutation(internal.webhooks.delivery.cancelWebhookDelivery, {
        deliveryId: blankReasonCancel,
        leaseToken: 8200,
        reason: "   ",
      }),
    ).toEqual({ cancelled: true });
    const blankCancelAudit = await ctx.t.run((c) =>
      c.db
        .query("auditEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
        .collect()
        .then((rows) =>
          rows.find(
            (a) =>
              a.action === "webhookDelivery.cancelled" &&
              a.targetId === blankReasonCancel,
          ),
        ),
    );
    expect(blankCancelAudit?.details).toBe("booking.created Cancelled");
    const longReasonCancel = await seedDelivery({ leaseUntil: 8300 });
    expect(
      await ctx.t.mutation(internal.webhooks.delivery.cancelWebhookDelivery, {
        deliveryId: longReasonCancel,
        leaseToken: 8300,
        reason: "r".repeat(400),
      }),
    ).toEqual({ cancelled: true });
    const longCancelAudit = await ctx.t.run((c) =>
      c.db
        .query("auditEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
        .collect()
        .then((rows) =>
          rows.find(
            (a) =>
              a.action === "webhookDelivery.cancelled" &&
              a.targetId === longReasonCancel,
          ),
        ),
    );
    expect(longCancelAudit?.details).toBe(`booking.created ${"r".repeat(300)}`);

    // recordWebhookDeliveryResult validation + branches.
    for (const badNow of [1.5, Number.NaN]) {
      await expect(
        ctx.t.mutation(internal.webhooks.delivery.recordWebhookDeliveryResult, {
          deliveryId: validAuth,
          success: false,
          now: badNow,
        }),
      ).rejects.toThrow(/now/);
    }
    for (const badStatus of [-1, 1000, 1.5]) {
      await expect(
        ctx.t.mutation(internal.webhooks.delivery.recordWebhookDeliveryResult, {
          deliveryId: validAuth,
          success: false,
          statusCode: badStatus,
          now,
        }),
      ).rejects.toThrow(/statusCode/);
    }
    for (const badToken of [1.5, Number.NaN]) {
      await expect(
        ctx.t.mutation(internal.webhooks.delivery.recordWebhookDeliveryResult, {
          deliveryId: validAuth,
          success: false,
          leaseToken: badToken,
          now,
        }),
      ).rejects.toThrow(/leaseToken/);
    }
    expect(
      await ctx.t.mutation(
        internal.webhooks.delivery.recordWebhookDeliveryResult,
        { deliveryId: missingDeliveryId, success: true, now },
      ),
    ).toBeNull();
    const defaultFail = await seedDelivery({ leaseUntil: undefined });
    expect(
      await ctx.t.mutation(
        internal.webhooks.delivery.recordWebhookDeliveryResult,
        { deliveryId: defaultFail, success: false, now },
      ),
    ).toMatchObject({ attempt: 1, status: "failed", stale: false });
    expect(
      await ctx.t.run((c) => c.db.get("webhookDeliveries", defaultFail)),
    ).toMatchObject({
      status: "failed",
      attempts: 1,
      lastError: "Webhook delivery failed",
      nextAttemptAt: now + 30_000,
    });
    const statusFail = await seedDelivery({ leaseUntil: undefined });
    await ctx.t.mutation(
      internal.webhooks.delivery.recordWebhookDeliveryResult,
      {
        deliveryId: statusFail,
        success: false,
        statusCode: 302,
        now,
      },
    );
    expect(
      (await ctx.t.run((c) => c.db.get("webhookDeliveries", statusFail)))
        ?.lastError,
    ).toBe("HTTP 302");
    const successDelivery = await seedDelivery({ leaseUntil: undefined });
    expect(
      await ctx.t.mutation(
        internal.webhooks.delivery.recordWebhookDeliveryResult,
        {
          deliveryId: successDelivery,
          success: true,
          statusCode: 204,
          now,
        },
      ),
    ).toMatchObject({
      attempt: 1,
      status: "delivered",
      finalized: false,
      stale: false,
    });
    expect(
      await ctx.t.run((c) => c.db.get("webhookDeliveries", successDelivery)),
    ).toMatchObject({ status: "delivered", attempts: 1 });
    const deadLetterRow = await seedDelivery({
      attempts: 4,
      leaseUntil: undefined,
    });
    await ctx.t.mutation(
      internal.webhooks.delivery.recordWebhookDeliveryResult,
      {
        deliveryId: deadLetterRow,
        success: false,
        error: "e".repeat(600),
        now,
      },
    );
    const deadLetterStored = await ctx.t.run((c) =>
      c.db.get("webhookDeliveries", deadLetterRow),
    );
    expect(deadLetterStored).toMatchObject({
      status: "deadLetter",
      attempts: 5,
    });
    expect(deadLetterStored?.lastError?.length).toBeGreaterThan(500);
    expect(deadLetterStored?.lastError).toContain(
      `dead-lettered after 5 attempts: ${"e".repeat(500)}`,
    );

    // Clear leftover pending/failed rows from authorization probes so the
    // dispatch action assertions only observe this section's deliveries.
    await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("webhookDeliveries")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
        .collect();
      for (const row of rows) {
        if (row.status === "pending" || row.status === "failed") {
          await c.db.delete("webhookDeliveries", row._id);
        }
      }
    });
    // Dispatch action: invalid now/limit, invalid payload, then signed success.
    await expect(
      ctx.t.action(internal.webhooks.delivery.dispatchDueWebhookDeliveries, {
        now: 1.5,
      }),
    ).rejects.toThrow(/now/);
    await expect(
      ctx.t.action(internal.webhooks.delivery.dispatchDueWebhookDeliveries, {
        limit: 0,
        now,
      }),
    ).rejects.toThrow(/limit/);
    const invalidPayloadId = await seedDelivery({
      payload: "{not-json",
      leaseUntil: undefined,
      nextAttemptAt: now + 900_000,
    });
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      return { ok: true, status: 200 } as Response;
    }) as typeof fetch;
    try {
      const invalidPayloadResult = await ctx.t.action(
        internal.webhooks.delivery.dispatchDueWebhookDeliveries,
        { limit: 10, now: now + 900_000 },
      );
      expect(invalidPayloadResult).toMatchObject({
        processed: 1,
        failed: 1,
        delivered: 0,
      });
      expect(fetchCalls).toBe(0);
      const invalidRow = await ctx.t.run((c) =>
        c.db.get("webhookDeliveries", invalidPayloadId),
      );
      expect(invalidRow?.status).toBe("failed");
      expect(invalidRow?.lastError).toMatch(/Invalid delivery payload/);
      await ctx.t.run((c) =>
        c.db.delete("webhookDeliveries", invalidPayloadId),
      );
      // Signed success envelope + headers (manual redirect + timeout signal).
      const signedNow = now + 950_000;
      const signedDeliveryId = await seedDelivery({
        eventId: "evt-signed-t6",
        payload: JSON.stringify({ hello: "world" }),
        leaseUntil: undefined,
        nextAttemptAt: signedNow,
      });
      const calls: Array<{
        url: string;
        method?: string;
        headers: Record<string, string>;
        body: string;
        redirect?: RequestRedirect;
        signal?: AbortSignal | null;
      }> = [];
      globalThis.fetch = (async (
        input: RequestInfo | URL,
        init?: RequestInit,
      ) => {
        fetchCalls++;
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        calls.push({
          url,
          method: init?.method,
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: String(init?.body ?? ""),
          redirect: init?.redirect,
          signal: init?.signal ?? null,
        });
        return { ok: true, status: 204 } as Response;
      }) as typeof fetch;
      const signedResult = await ctx.t.action(
        internal.webhooks.delivery.dispatchDueWebhookDeliveries,
        { limit: 10, now: signedNow },
      );
      expect(signedResult).toMatchObject({
        processed: 1,
        delivered: 1,
        failed: 0,
      });
      expect(calls).toHaveLength(1);
      const call = must(calls[0], "signed webhook call");
      expect(call.url).toBe("https://example.org/auth");
      expect(call.method).toBe("POST");
      expect(call.redirect).toBe("manual");
      expect(call.signal).toBeInstanceOf(AbortSignal);
      expect(call.headers["x-fablab-event"]).toBe("booking.created");
      expect(call.headers["x-fablab-event-id"]).toBe("evt-signed-t6");
      expect(call.headers["x-fablab-delivery"]).toBe(signedDeliveryId);
      const envelope = JSON.parse(call.body) as Record<string, unknown>;
      expect(envelope).toMatchObject({
        eventType: "booking.created",
        eventId: "evt-signed-t6",
        deliveryId: signedDeliveryId,
        data: { hello: "world" },
      });
      const signature = call.headers["x-fablab-signature"];
      expect(signature).toBeTypeOf("string");
      expect(
        verifyWebhookSignature(
          "t6-auth-secret-0123456789abcdefgh",
          signature ?? "",
          call.body,
          { nowSeconds: Math.floor(signedNow / 1000) },
        ),
        "signature freshness uses injected now",
      ).toBe(true);
      expect(
        await ctx.t.run((c) => c.db.get("webhookDeliveries", signedDeliveryId)),
      ).toMatchObject({ status: "delivered", attempts: 1 });
      expect(harleyId).toBeTruthy();
    } finally {
      globalThis.fetch = originalFetch;
    }
    await flushScheduledFunctions(ctx.t);
  });

  test("POST /resend-webhook bodyless, signed malformed JSON, freshness, cap boundaries, chunked, and env-per-request client", async () => {
    const { createResendClient } = await import("../convex/notify/resend");
    const ctx = await setupUsers();
    const secret = VALID_WEBHOOK_SECRET;
    const webhook = new Webhook(secret);
    // Unset secret -> generic 404.
    await withEnv({ RESEND_WEBHOOK_SECRET: undefined }, async () => {
      const res = await ctx.t.fetch("/resend-webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(res.status).toBe(404);
      expect(await res.text()).toBe("Not found");
    });
    await withEnv({ RESEND_WEBHOOK_SECRET: secret }, async () => {
      // POST with no request body exercises readBodyWithinLimit body===null.
      const bodyless = await ctx.t.fetch("/resend-webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
      });
      expect(bodyless.status).toBe(400);
      expect(await bodyless.text()).toBe("Invalid webhook request");
      // Missing required Svix headers -> generic 400.
      const missingHeaders = await ctx.t.fetch("/resend-webhook", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(missingHeaders.status).toBe(400);
      // Validly signed malformed JSON -> verification/parse error 400.
      const badJson = "{not-json";
      const webhookId = "msg_t6_bad_json";
      const timestamp = new Date();
      const badJsonSignature = webhook.sign(webhookId, timestamp, badJson);
      const badJsonRes = await ctx.t.fetch("/resend-webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "svix-id": webhookId,
          "svix-timestamp": String(Math.floor(timestamp.getTime() / 1000)),
          "svix-signature": badJsonSignature,
        },
        body: badJson,
      });
      expect(badJsonRes.status).toBe(400);
      expect(await badJsonRes.text()).toBe("Invalid webhook request");
      // Stale signed timestamp -> 400.
      const staleRaw = "{}";
      const staleId = "msg_t6_stale";
      const staleWhen = new Date(Date.now() - 10 * 60_000);
      const staleSig = webhook.sign(staleId, staleWhen, staleRaw);
      const staleRes = await ctx.t.fetch("/resend-webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "svix-id": staleId,
          "svix-timestamp": String(Math.floor(staleWhen.getTime() / 1000)),
          "svix-signature": staleSig,
        },
        body: staleRaw,
      });
      expect(staleRes.status).toBe(400);
      expect(await staleRes.text()).toBe("Invalid webhook request");
      // Exact cap boundary (262144 bytes) passes body cap -> 400 invalid sig,
      // while 262145 via trimmed content-length and streamed chunks -> 413.
      const exactCap = "x".repeat(262_144);
      const atCap = await ctx.t.fetch("/resend-webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": "262144",
          "svix-id": "msg_t6_cap",
          "svix-timestamp": String(Math.floor(Date.now() / 1000)),
          "svix-signature": "v1,invalid",
        },
        body: exactCap,
      });
      expect(atCap.status).toBe(400);
      expect(await atCap.text()).toBe("Invalid webhook request");
      const overCap = "x".repeat(262_145);
      const overByHeader = await ctx.t.fetch("/resend-webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": " 262145 ",
        },
        body: overCap,
      });
      expect(overByHeader.status).toBe(413);
      expect(await overByHeader.text()).toBe("Payload too large");
      const malformedLength = await ctx.t.fetch("/resend-webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": "not-a-number",
        },
        body: overCap,
      });
      expect(malformedLength.status).toBe(413);
      const chunked = await ctx.t.fetch("/resend-webhook", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "transfer-encoding": "chunked",
        },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(0));
            controller.enqueue(new Uint8Array(100_000).fill(120));
            controller.enqueue(new Uint8Array(162_145).fill(120));
            controller.close();
          },
        }),
        duplex: "half",
      } as RequestInit);
      expect(chunked.status).toBe(413);
      expect(await chunked.text()).toBe("Payload too large");
    });

    // createResendClient reads current env per call (live + test mode branches).
    await withEnv(
      {
        RESEND_TEST_MODE: undefined,
        RESEND_WEBHOOK_SECRET: "t6-live-webhook-secret",
        RESEND_API_KEY: "t6-live-api-key",
      },
      () => {
        const liveClient = createResendClient();
        expect(typeof liveClient.sendEmail).toBe("function");
        expect(typeof liveClient.handleResendEventWebhook).toBe("function");
      },
    );
    await withEnv(
      {
        RESEND_TEST_MODE: "false",
        RESEND_WEBHOOK_SECRET: "t6-false-webhook-secret",
        RESEND_API_KEY: "t6-false-api-key",
      },
      () => {
        const liveClient = createResendClient();
        expect(typeof liveClient.sendEmail).toBe("function");
      },
    );
    await withEnv(
      {
        RESEND_TEST_MODE: "true",
        RESEND_WEBHOOK_SECRET: "",
        RESEND_API_KEY: undefined,
      },
      () => {
        const testClient = createResendClient();
        expect(typeof testClient.sendEmail).toBe("function");
      },
    );
  });
});

describe("T6 crons", () => {
  test("cron definitions avoid minute 0, keep worker intervals, and wire expected internal targets", async () => {
    const { default: crons } = await import("../convex/crons");
    expect(crons.isCrons).toBe(true);
    const jobs = crons.crons;
    expect(Object.keys(jobs).sort()).toEqual(
      [
        "gateway purge orphaned files",
        "process domain events",
        "deliver due notifications",
        "dispatch due reminders",
        "dispatch due webhook deliveries",
        "process moderation tasks",
        "purge expired moderation tasks",
        "purge expired comms presence",
        "reconcile notification provider statuses",
        "reconcile ledger and caches",
      ].sort(),
    );
    for (const [name, job] of Object.entries(jobs)) {
      expect(job.schedule.type, name).toBeOneOf(["daily", "interval"]);
      if (job.schedule.type === "daily") {
        expect(job.schedule.minuteUTC, name).toBeTypeOf("number");
        expect(job.schedule.minuteUTC, name).toBeGreaterThan(0);
        expect(job.schedule.minuteUTC, name).toBeLessThanOrEqual(59);
        expect(job.schedule.hourUTC, name).toBeGreaterThanOrEqual(0);
        expect(job.schedule.hourUTC, name).toBeLessThanOrEqual(23);
      } else {
        expect(job.schedule.type, name).toBe("interval");
      }
    }
    expect(jobs["gateway purge orphaned files"]).toMatchObject({
      name: "filesGateway/files:purgeOrphanedFiles",
      schedule: { type: "daily", hourUTC: 3, minuteUTC: 5 },
    });
    expect(jobs["process domain events"]).toMatchObject({
      name: "bookings/outbox:processDomainEvents",
      schedule: { type: "interval", seconds: 30 },
    });
    for (const [name, target] of [
      ["deliver due notifications", "notify/queue:deliverDueNotifications"],
      ["dispatch due reminders", "notify/reminders:dispatchDueReminders"],
      [
        "dispatch due webhook deliveries",
        "webhooks/delivery:dispatchDueWebhookDeliveries",
      ],
      [
        "process moderation tasks",
        "content/moderationQueue:processDueModerationTasks",
      ],
    ] as const) {
      expect(jobs[name]).toMatchObject({
        name: target,
        schedule: { type: "interval", minutes: 1 },
      });
    }
    expect(jobs["purge expired moderation tasks"]).toMatchObject({
      name: "content/moderationQueue:purgeModerationTasks",
      args: [{ maxAgeMs: 2_592_000_000, limit: 200 }],
      schedule: { type: "daily", hourUTC: 4, minuteUTC: 15 },
    });
    expect(jobs["purge expired comms presence"]).toMatchObject({
      name: "comms/presence:purgeExpiredPresence",
      args: [{ limit: 500 }],
      schedule: { type: "daily", hourUTC: 4, minuteUTC: 35 },
    });
    expect(jobs["reconcile notification provider statuses"]).toMatchObject({
      name: "notify/queue:reconcileProviderStatuses",
      args: [{ limit: 100 }],
      schedule: { type: "daily", hourUTC: 5, minuteUTC: 5 },
    });
    expect(jobs["reconcile ledger and caches"]).toMatchObject({
      name: "reconciliation:runReconciliation",
      args: [{ fix: true }],
      schedule: { type: "daily", hourUTC: 4, minuteUTC: 45 },
    });
  });
});
// T6_APPEND_SECTIONS
