import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { deliverDueNotifications } from "../convex/notify/service/queue";
import {
  DEFAULT_NOTIFICATION_TEMPLATES,
  renderTemplate,
} from "../convex/notify/templateData";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import {
  applyQuietHoursZoned,
  wallPartsAt,
  wallTimeToEpoch,
} from "../shared/zonedTime";
import {
  flushScheduledFunctions,
  resolveTestSubject,
  setupUsers,
} from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Phase 4 outbox/notify fixtures create benign booking/event text; moderation
// behavior itself is covered fail-closed in phase7ModerationQueue.test.ts.
enableUnmoderatedTextForTests();

const HOUR = 3600_000;
const DAY = 86_400_000;

function nextMonday9am(): number {
  const today = startOfDayWithOffset(Date.now(), 480);
  const dow = weekdayWithOffset(today, 480);
  const diff = (1 - dow + 7) % 7;
  let candidate = today + diff * DAY + 9 * HOUR;
  if (candidate <= Date.now()) candidate += 7 * DAY;
  return candidate;
}

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function profileIdBySubject(
  t: Ctx["t"],
  subject: string,
): Promise<Id<"userProfile">> {
  const id = await t.run(async (ctx) => {
    const profile = await ctx.db
      .query("userProfile")
      .withIndex("by_userId", (q) =>
        q.eq("userId", resolveTestSubject(t, subject)),
      )
      .first();
    return profile?._id;
  });
  if (!id) throw new Error(`no profile for subject ${subject}`);
  return id;
}

async function setupOrg(ctx: Ctx): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name: "Phase 4 Lab" },
  );
  const organizationId = created.organizationId as Id<"organizations">;
  await ctx.t.run(async (c) => {
    const harley = await c.db
      .query("userProfile")
      .withIndex("by_userId", (q) =>
        q.eq("userId", resolveTestSubject(ctx.t, "1")),
      )
      .first();
    if (!harley) throw new Error("harley profile missing");
    await c.db.insert("memberships", {
      organizationId,
      userProfileId: harley._id,
      role: "member",
      status: "active",
    });
  });
  return organizationId;
}

async function setupShop(ctx: Ctx, organizationId: Id<"organizations">) {
  const { priceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId, name: "Shop", currency: "PHP" },
  );
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId,
    priceBookId,
    itemId: "fab",
    kind: "time",
    setupFeeCents: 15_000,
    timeRateCents: 30_000,
    unitName: "hour",
  });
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
      name: "Fabrication",
      slug: "fab",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      priceBookId,
    },
  );
  return { priceBookId, eventTypeId };
}

describe("Phase 4 comms + notify", () => {
  test("template renderer is strict about missing placeholders", () => {
    expect(renderTemplate("Hi {{name}}", { name: "Ada" })).toBe("Hi Ada");
    expect(renderTemplate("{{a}}-{{ b }}", { a: 1, b: true })).toBe("1-true");
    expect(() => renderTemplate("{{missing}}", { name: "Ada" })).toThrow(
      /Missing notification template variable: missing/,
    );
    const tpl = DEFAULT_NOTIFICATION_TEMPLATES["booking.created"];
    if (!tpl) throw new Error("default template missing");
    expect(
      renderTemplate(tpl.subjectTemplate, { bookingTitle: "Bracket" }),
    ).toBe("Booking received: Bracket");
    expect(
      renderTemplate(tpl.bodyTemplate, {
        bookingTitle: "Bracket",
        participantName: "Ada",
        totalCents: 100,
        bookingId: "b1",
      }),
    ).toContain("100 minor units");
  });

  test("comms: awaited membership, private visibility, DTO privacy, unread cursors, presence", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx);
    const harleyId = await profileIdBySubject(ctx.t, "1");

    const { conversationId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      { organizationId, title: "Private channel" },
    );
    const { threadId } = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      { organizationId, conversationId, title: "General" },
    );

    // Private conversation: non-member org user has no access (awaited gate).
    expect(
      await ctx.tHarley.query(api.comms.chat.listConversations, {
        organizationId,
      }),
    ).toEqual([]);
    await expect(
      ctx.tHarley.mutation(api.comms.chat.createThread, {
        organizationId,
        conversationId,
        title: "Nope",
      }),
    ).rejects.toThrow(/not-a-room-member/);
    await expect(
      ctx.tHarley.query(api.comms.chat.listThreads, {
        organizationId,
        conversationId,
      }),
    ).rejects.toThrow(/not-a-room-member/);
    await expect(
      ctx.tHarley.query(api.comms.chat.listMessages, {
        organizationId,
        threadId,
      }),
    ).rejects.toThrow(/not-a-room-member/);
    await expect(
      ctx.tHarley.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId,
        threadId,
        content: "intruder",
      }),
    ).rejects.toThrow(/not-a-room-member/);

    // Non-org user is rejected by the authz wrapper.
    await expect(
      ctx.tAera.query(api.comms.chat.listConversations, { organizationId }),
    ).rejects.toThrow(/Not a member of this organization/);

    await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId,
      threadId,
      content: "Welcome",
    });

    await ctx.tMaker.mutation(api.comms.chat.addConversationMember, {
      organizationId,
      conversationId,
      userProfileId: harleyId,
    });

    const harleyConversations = await ctx.tHarley.query(
      api.comms.chat.listConversations,
      { organizationId },
    );
    expect(harleyConversations).toHaveLength(1);
    expect(harleyConversations[0]).toMatchObject({
      title: "Private channel",
      visibility: "private",
      isMember: true,
      unreadCount: 1,
    });
    const threads = await ctx.tHarley.query(api.comms.chat.listThreads, {
      organizationId,
      conversationId,
    });
    expect(threads[0]?.unreadCount).toBe(1);

    // DTO privacy: non-staff members never see emails; staff do.
    const memberView = await ctx.tHarley.query(
      api.comms.chat.listConversationMembers,
      { organizationId, conversationId },
    );
    const harleyMember = memberView.find((m) => m.userProfileId === harleyId);
    expect(harleyMember?.name).toBe("Harley");
    expect(harleyMember).not.toHaveProperty("email");
    const staffView = await ctx.tMaker.query(
      api.comms.chat.listConversationMembers,
      { organizationId, conversationId },
    );
    expect(staffView.find((m) => m.userProfileId === harleyId)?.email).toBe(
      "delivered+harley@resend.dev",
    );

    const messages = await ctx.tHarley.query(api.comms.chat.listMessages, {
      organizationId,
      threadId,
    });
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      senderKind: "user",
      senderName: "Maker",
      content: "Welcome",
    });
    expect(messages[0]).not.toHaveProperty("email");
    expect(messages[0]).not.toHaveProperty("organizationId");
    expect(messages[0]).not.toHaveProperty("idempotencyKey");

    await ctx.tHarley.mutation(api.comms.chat.markThreadRead, {
      organizationId,
      threadId,
    });
    const afterRead = await ctx.tHarley.query(api.comms.chat.listThreads, {
      organizationId,
      conversationId,
    });
    expect(afterRead[0]?.unreadCount).toBe(0);

    // Client request id makes message sends idempotent.
    const firstSend = await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId,
      threadId,
      content: "Second",
      clientRequestId: "req-1",
    });
    const replaySend = await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId,
      threadId,
      content: "Second",
      clientRequestId: "req-1",
    });
    expect(firstSend.deduplicated).toBe(false);
    expect(replaySend.deduplicated).toBe(true);
    expect(replaySend.messageId).toBe(firstSend.messageId);
    const unreadAfterSecond = await ctx.tHarley.query(
      api.comms.chat.listThreads,
      { organizationId, conversationId },
    );
    expect(unreadAfterSecond[0]?.unreadCount).toBe(1);

    // Authenticated presence: requires conversation access, DTO has no email.
    await ctx.tHarley.mutation(api.comms.presence.heartbeat, {
      organizationId,
      conversationId,
    });
    const presence = await ctx.tMaker.query(api.comms.presence.listPresence, {
      organizationId,
      conversationId,
    });
    expect(presence).toHaveLength(1);
    expect(presence[0]).toMatchObject({
      userProfileId: harleyId,
      name: "Harley",
    });
    expect(presence[0]).not.toHaveProperty("email");

    const { conversationId: privateTwo } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      { organizationId, title: "Maker only" },
    );
    await expect(
      ctx.tHarley.mutation(api.comms.presence.heartbeat, {
        organizationId,
        conversationId: privateTwo,
      }),
    ).rejects.toThrow(/not-a-room-member/);
    await expect(
      ctx.tAera.query(api.comms.presence.listPresence, {
        organizationId,
        conversationId,
      }),
    ).rejects.toThrow(/Not a member of this organization/);

    // Org-visible conversation is readable by org members without explicit rows.
    const { conversationId: orgWide } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      {
        organizationId,
        title: "Announcements",
        visibility: "org",
      },
    );
    const orgThread = await ctx.tHarley.mutation(api.comms.chat.createThread, {
      organizationId,
      conversationId: orgWide,
      title: "News",
    });
    await ctx.tHarley.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId: orgWide,
      threadId: orgThread.threadId,
      content: "Hello org",
    });
    const listed = await ctx.tHarley.query(api.comms.chat.listConversations, {
      organizationId,
    });
    expect(listed.some((c) => c._id === orgWide)).toBe(true);

    // Org-scoped suspension blocks chat endpoints until unsuspended.
    const members = await ctx.tMaker.query(
      api.identity.memberships.listMembers,
      { organizationId },
    );
    const harleyMembership = members.find((m) => m.userProfileId === harleyId);
    if (!harleyMembership) throw new Error("harley membership missing");
    await ctx.tMaker.mutation(api.identity.memberships.suspendMember, {
      organizationId,
      membershipId: harleyMembership.membershipId,
    });
    await expect(
      ctx.tHarley.query(api.comms.chat.listConversations, { organizationId }),
    ).rejects.toThrow(/suspended/);
    await ctx.tMaker.mutation(api.identity.memberships.unsuspendMember, {
      organizationId,
      membershipId: harleyMembership.membershipId,
    });
    await expect(
      ctx.tHarley.query(api.comms.chat.listConversations, { organizationId }),
    ).resolves.toBeDefined();

    // Global suspension also blocks comms endpoints.
    await ctx.t.mutation(internal.identity.profiles.setProfileBanState, {
      profileId: harleyId,
      suspended: true,
      reason: "phase4 test",
    });
    await expect(
      ctx.tHarley.query(api.comms.chat.listConversations, { organizationId }),
    ).rejects.toThrow(/suspended/);
    await ctx.t.mutation(internal.identity.profiles.setProfileBanState, {
      profileId: harleyId,
      suspended: false,
    });
    await flushScheduledFunctions(ctx.t);
  });

  test("comms: sendMessage is rate-limited via authzMutation", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx);
    const { conversationId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      { organizationId, title: "Rate limited" },
    );
    const { threadId } = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      { organizationId, conversationId, title: "General" },
    );
    for (let i = 0; i < 10; i++) {
      await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId,
        threadId,
        content: `message ${i}`,
      });
    }
    await expect(
      ctx.tMaker.mutation(api.comms.chat.sendMessage, {
        organizationId,
        conversationId,
        threadId,
        content: "overflow",
      }),
    ).rejects.toThrow(/RateLimited/);
  });

  test("notify: templates, quiet hours, idempotency, retry backoff, resend delivery", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx);
    const harleyId = await profileIdBySubject(ctx.t, "1");

    const defaults = await ctx.tMaker.query(
      api.notify.settings.getNotificationSettings,
      { organizationId },
    );
    expect(defaults).toMatchObject({
      quietHoursEnabled: false,
      reminderOffsetsMinutes: [60],
    });
    await expect(
      ctx.tHarley.mutation(api.notify.settings.upsertNotificationSettings, {
        organizationId,
        quietHoursEnabled: false,
        quietHoursStartMinute: 22 * 60,
        quietHoursEndMinute: 7 * 60,
        reminderOffsetsMinutes: [30],
      }),
    ).rejects.toThrow(/Forbidden/);
    await expect(
      ctx.tHarley.query(api.notify.templates.listNotificationTemplates, {
        organizationId,
      }),
    ).rejects.toThrow(/Forbidden/);

    const saved = await ctx.tMaker.mutation(
      api.notify.settings.upsertNotificationSettings,
      {
        organizationId,
        quietHoursEnabled: true,
        quietHoursStartMinute: 22 * 60,
        quietHoursEndMinute: 7 * 60,
        reminderOffsetsMinutes: [120, 30],
      },
    );
    expect(saved.reminderOffsetsMinutes).toEqual([30, 120]);

    await ctx.tMaker.mutation(api.notify.templates.upsertNotificationTemplate, {
      organizationId,
      key: "booking.created",
      channel: "email",
      subjectTemplate: "Custom: {{bookingTitle}}",
      bodyTemplate: "Hi {{participantName}}, your booking is in.",
    });
    const templates = await ctx.tMaker.query(
      api.notify.templates.listNotificationTemplates,
      { organizationId },
    );
    expect(templates).toHaveLength(1);
    expect(templates[0]).toMatchObject({ key: "booking.created" });

    // Build a timestamp at 23:30 local in the org time zone (relative to today).
    const today = wallPartsAt(Date.now(), "Asia/Manila");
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
    const expectedFireAt = applyQuietHoursZoned(quietAt, {
      startMinuteOfDay: 22 * 60,
      endMinuteOfDay: 7 * 60,
      timeZone: "Asia/Manila",
    });

    const enqueued = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      {
        organizationId,
        recipientProfileId: harleyId,
        channel: "email",
        templateKey: "booking.created",
        eventType: "booking.created",
        aggregateType: "booking",
        aggregateId: "b1",
        payload: { bookingTitle: "Laser", participantName: "Harley" },
        idempotencyKey: "quiet-1",
        now: quietAt,
      },
    );
    const replay = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      {
        organizationId,
        recipientProfileId: harleyId,
        channel: "email",
        templateKey: "booking.created",
        eventType: "booking.created",
        payload: { bookingTitle: "Laser", participantName: "Harley" },
        idempotencyKey: "quiet-1",
        now: quietAt,
      },
    );
    expect(replay.deduplicated).toBe(true);
    expect(replay.notificationId).toBe(enqueued.notificationId);

    const queued = await ctx.t.run(async (c) =>
      c.db.get("notifications", enqueued.notificationId),
    );
    expect(queued).toMatchObject({
      subject: "Custom: Laser",
      body: "Hi Harley, your booking is in.",
      status: "pending",
      fireAt: expectedFireAt,
      nextAttemptAt: expectedFireAt,
    });
    expect(expectedFireAt).toBeGreaterThan(quietAt);
    const fireLocal = wallPartsAt(expectedFireAt, "Asia/Manila");
    expect(fireLocal.hour).toBe(7);
    expect(fireLocal.minute).toBe(0);

    const deliveredQuiet = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now: expectedFireAt },
    );
    expect(deliveredQuiet).toMatchObject({
      sent: 1,
      retried: 0,
      deadLettered: 0,
    });

    // Retry/backoff with a recipient that has no usable email yet.
    const blankProfileId = await ctx.t.mutation(
      internal.identity.profiles.upsertProfileFromAuthUser,
      {
        authUserId: "blank-user",
        name: "Blank",
        email: "",
      },
    );
    // Delivery now requires active org membership (offboarding guard).
    await ctx.t.run(async (c) => {
      await c.db.insert("memberships", {
        organizationId,
        userProfileId: blankProfileId,
        role: "member",
        status: "active",
      });
    });
    const baseNow = expectedFireAt + 1000;
    const blankEnqueue = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      {
        organizationId,
        recipientProfileId: blankProfileId,
        channel: "email",
        templateKey: "booking.created",
        eventType: "booking.created",
        payload: { bookingTitle: "Retry", participantName: "Blank" },
        idempotencyKey: "blank-1",
        now: baseNow,
      },
    );
    const firstAttempt = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now: baseNow },
    );
    expect(firstAttempt).toMatchObject({
      processed: 1,
      sent: 0,
      retried: 0,
      deadLettered: 1,
    });
    const afterBlank = await ctx.t.run(async (c) =>
      c.db.get("notifications", blankEnqueue.notificationId),
    );
    expect(afterBlank?.status).toBe("deadLetter");
    expect(afterBlank?.attempts).toBe(1);
    expect(afterBlank?.lastError).toMatch(/email is missing/);

    // Transient provider failures back off (30s -> 60s) and succeed on retry.
    await ctx.t.run(async (c) => {
      await c.db.patch("userProfile", blankProfileId, {
        email: "delivered+blank@resend.dev",
      });
    });
    const retryEnqueue = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      {
        organizationId,
        recipientProfileId: blankProfileId,
        channel: "email",
        templateKey: "booking.created",
        eventType: "booking.created",
        payload: { bookingTitle: "Retry", participantName: "Blank" },
        idempotencyKey: "retry-transient-1",
        now: baseNow,
      },
    );
    const transientAdapter = {
      sender: {
        sendEmail: async () => {
          throw Object.assign(new Error("temporary 503"), { status: 503 });
        },
      },
      statusReader: { status: async () => null },
    };
    const retryOne = await ctx.t.run((c) =>
      deliverDueNotifications(
        c,
        { now: baseNow },
        { resend: transientAdapter },
      ),
    );
    expect(retryOne).toMatchObject({
      processed: 1,
      sent: 0,
      retried: 1,
      deadLettered: 0,
    });
    const afterOne = await ctx.t.run(async (c) =>
      c.db.get("notifications", retryEnqueue.notificationId),
    );
    expect(afterOne?.attempts).toBe(1);
    expect(afterOne?.lastError).toMatch(/temporary 503/);
    expect(afterOne?.nextAttemptAt).toBe(baseNow + 30_000);

    // Not due yet after 29s.
    const notDue = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now: baseNow + 29_000 },
    );
    expect(notDue.processed).toBe(0);

    const secondAttempt = await ctx.t.run((c) =>
      deliverDueNotifications(
        c,
        { now: baseNow + 30_000 },
        { resend: transientAdapter },
      ),
    );
    expect(secondAttempt).toMatchObject({
      sent: 0,
      retried: 1,
      deadLettered: 0,
    });
    const afterTwo = await ctx.t.run(async (c) =>
      c.db.get("notifications", retryEnqueue.notificationId),
    );
    expect(afterTwo?.attempts).toBe(2);
    expect(afterTwo?.nextAttemptAt).toBe(baseNow + 30_000 + 60_000);

    // Third attempt succeeds via real Resend test mode at the backoff timestamp.
    const thirdAttempt = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now: baseNow + 90_000 },
    );
    expect(thirdAttempt).toMatchObject({
      processed: 1,
      sent: 1,
      retried: 0,
      deadLettered: 0,
    });
    const afterThree = await ctx.t.run(async (c) =>
      c.db.get("notifications", retryEnqueue.notificationId),
    );
    expect(afterThree?.status).toBe("sent");
    expect(afterThree?.attempts).toBe(3);
    expect(afterThree?.sentAt).toBe(baseNow + 90_000);

    const deliveries = await ctx.tMaker.query(
      api.notify.queue.listNotificationDeliveries,
      { organizationId, notificationId: retryEnqueue.notificationId },
    );
    expect(deliveries.map((d) => d.status)).toEqual([
      "failed",
      "failed",
      "sent",
    ]);
    expect(deliveries.every((d) => d.provider === "resend")).toBe(true);
    expect(deliveries[2]?.providerMessageId).toBeTruthy();
    await expect(
      ctx.tHarley.query(api.notify.queue.listNotificationDeliveries, {
        organizationId,
        notificationId: retryEnqueue.notificationId,
      }),
    ).rejects.toThrow(/Forbidden/);
    await expect(
      ctx.tHarley.query(api.notify.queue.listNotifications, {
        organizationId,
      }),
    ).rejects.toThrow(/Forbidden/);
    const sentList = await ctx.tMaker.query(
      api.notify.queue.listNotifications,
      { organizationId, status: "sent" },
    );
    expect(sentList).toHaveLength(2);
    const mine = await ctx.tHarley.query(api.notify.queue.listMyNotifications, {
      organizationId,
    });
    expect(mine.some((n) => n.subject === "Custom: Laser")).toBe(true);
    expect(mine[0]).not.toHaveProperty("lastError");
    await expect(
      ctx.tAera.query(api.notify.queue.listMyNotifications, { organizationId }),
    ).rejects.toThrow(/Not a member of this organization/);
  });

  test("outbox consumers: system messages, notifications, reminders, retry idempotency, dead-letter", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx);
    const { eventTypeId } = await setupShop(ctx, organizationId);
    await ctx.tMaker.mutation(api.notify.settings.upsertNotificationSettings, {
      organizationId,
      quietHoursEnabled: false,
      quietHoursStartMinute: 22 * 60,
      quietHoursEndMinute: 7 * 60,
      reminderOffsetsMinutes: [60, 1440],
    });

    const start = nextMonday9am() + 7 * DAY;
    const { seriesId } = await ctx.tMaker.mutation(
      api.events.occurrences.createEventSeries,
      {
        organizationId,
        eventTypeId,
        firstStartTime: start,
        firstEndTime: start + HOUR,
      },
    );
    const occurrences = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId },
    );
    const occurrence = occurrences[0];
    if (!occurrence) throw new Error("occurrence missing");

    const created = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        occurrenceId: occurrence._id,
        title: "Outbox seat",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start,
            endsAt: start + HOUR,
          },
        ],
      },
    );
    const bookingId = created.bookingId;

    const firstProcess = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(firstProcess).toMatchObject({ processed: 1, failed: 0 });

    const conversations = await ctx.tHarley.query(
      api.comms.chat.listConversations,
      { organizationId },
    );
    expect(conversations).toHaveLength(1);
    expect(conversations[0]).toMatchObject({
      title: "Booking: Outbox seat",
      kind: "linked",
    });
    const threads = await ctx.tHarley.query(api.comms.chat.listThreads, {
      organizationId,
      conversationId: conversations[0]?._id as Id<"commsConversations">,
    });
    expect(threads).toHaveLength(1);
    const threadId = threads[0]?._id;
    if (!threadId) throw new Error("thread missing");
    const createdMessages = await ctx.tHarley.query(
      api.comms.chat.listMessages,
      { organizationId, threadId },
    );
    expect(createdMessages).toHaveLength(1);
    expect(createdMessages[0]).toMatchObject({
      senderKind: "system",
      senderName: "System",
    });
    expect(createdMessages[0]?.content).toMatch(/Booking created/);

    const createdNotifications = await ctx.tMaker.query(
      api.notify.queue.listNotifications,
      { organizationId },
    );
    expect(
      createdNotifications.filter((n) => n.templateKey === "booking.created"),
    ).toHaveLength(1);
    const myCreated = await ctx.tHarley.query(
      api.notify.queue.listMyNotifications,
      { organizationId },
    );
    expect(myCreated[0]?.subject).toBe("Booking received: Outbox seat");
    const createdDelivered = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now: Date.now() + 1000 },
    );
    expect(createdDelivered.sent).toBe(1);

    const reminders = await ctx.tMaker.query(
      api.notify.reminders.listReminders,
      { organizationId },
    );
    expect(reminders).toHaveLength(2);
    const fireAts = reminders.map((r) => r.fireAt).sort((a, b) => a - b);
    expect(fireAts).toEqual([start - 1440 * 60_000, start - 60 * 60_000]);
    expect(reminders.every((r) => r.status === "scheduled")).toBe(true);

    const firstFireAt = fireAts[0];
    if (firstFireAt === undefined) {
      throw new Error("expected reminder fireAt");
    }
    const notDueReminder = await ctx.t.mutation(
      internal.notify.reminders.dispatchDueReminders,
      { now: firstFireAt - 1 },
    );
    expect(notDueReminder.dispatched).toBe(0);
    const dispatched = await ctx.t.mutation(
      internal.notify.reminders.dispatchDueReminders,
      { now: firstFireAt },
    );
    expect(dispatched).toMatchObject({
      dispatched: 1,
      notificationsCreated: 1,
    });
    const remindersAfterDispatch = await ctx.tMaker.query(
      api.notify.reminders.listReminders,
      { organizationId },
    );
    expect(
      remindersAfterDispatch.filter((r) => r.status === "dispatched"),
    ).toHaveLength(1);
    expect(
      remindersAfterDispatch.filter((r) => r.status === "scheduled"),
    ).toHaveLength(1);
    const reminderDelivered = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now: fireAts[0] },
    );
    expect(reminderDelivered.sent).toBe(1);
    const myWithReminder = await ctx.tHarley.query(
      api.notify.queue.listMyNotifications,
      { organizationId },
    );
    expect(
      myWithReminder.some((n) => n.templateKey === "reminder.upcoming"),
    ).toBe(true);

    // Replaying a consumed event must not duplicate messages/notifications/reminders.
    await ctx.t.run(async (c) => {
      const events = await c.db.query("domainEvents").collect();
      for (const event of events) {
        if (event.eventType === "booking.created") {
          await c.db.patch("domainEvents", event._id, { consumedAt: 0 });
        }
      }
    });
    const replay = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(replay).toMatchObject({ processed: 1, failed: 0 });
    const replayMessages = await ctx.tHarley.query(
      api.comms.chat.listMessages,
      { organizationId, threadId },
    );
    expect(replayMessages).toHaveLength(1);
    const replayNotifications = await ctx.tMaker.query(
      api.notify.queue.listNotifications,
      { organizationId },
    );
    expect(
      replayNotifications.filter((n) => n.templateKey === "booking.created"),
    ).toHaveLength(1);
    const replayReminders = await ctx.tMaker.query(
      api.notify.reminders.listReminders,
      { organizationId },
    );
    expect(replayReminders).toHaveLength(2);
    const duplicateRun = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(duplicateRun.processed).toBe(0);

    // Status transition + payment + refund + cancellation consumers.
    await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
      organizationId,
      bookingId,
      staffProfileId: ctx.makerId,
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId,
      to: "approved",
    });
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const payment = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId,
        amountCents: 5000,
        mode: "cash",
        reference: "p4-1",
      },
    );
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    await ctx.tMaker.mutation(api.bookings.payments.refundPayment, {
      organizationId,
      paymentId: payment.paymentId,
      amountCents: 2000,
    });
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId,
      to: "cancelled",
    });
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});

    const allMessages = await ctx.tHarley.query(api.comms.chat.listMessages, {
      organizationId,
      threadId,
    });
    const contents = allMessages.map((m) => m.content).join("\n");
    expect(contents).toMatch(/Booking status changed: pending -> approved/);
    expect(contents).toMatch(/Payment recorded: 5000/);
    expect(contents).toMatch(/Refund issued: 2000/);
    expect(contents).toMatch(/Booking status changed: approved -> cancelled/);
    expect(contents).toMatch(/Booking cancelled/);

    const allNotifications = await ctx.tMaker.query(
      api.notify.queue.listNotifications,
      { organizationId },
    );
    const keys = allNotifications.map((n) => n.templateKey);
    expect(keys).toEqual(
      expect.arrayContaining([
        "booking.statusChanged",
        "payment.recorded",
        "payment.refunded",
        "booking.cancelled",
      ]),
    );
    const remindersAfterCancel = await ctx.tMaker.query(
      api.notify.reminders.listReminders,
      { organizationId },
    );
    expect(remindersAfterCancel.some((r) => r.status === "scheduled")).toBe(
      false,
    );
    expect(
      remindersAfterCancel.filter((r) => r.status === "cancelled"),
    ).toHaveLength(1);

    // Unknown event types keep retry + dead-letter semantics (5 attempts).
    const deadEventId = await ctx.t.run(async (c) =>
      c.db.insert("domainEvents", {
        organizationId,
        aggregateType: "test",
        aggregateId: "dead",
        eventType: "unknown.event",
        payload: "{}",
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
      }),
    );
    let deadNow = Date.now() + 1000;
    for (let attempt = 1; attempt <= 4; attempt++) {
      const res = await ctx.t.action(
        internal.bookings.outbox.processDomainEvents,
        { now: deadNow },
      );
      expect(res.failed).toBe(1);
      expect(res.deadLettered).toBe(0);
      const row = await ctx.t.run(async (c) =>
        c.db.get("domainEvents", deadEventId),
      );
      expect(row?.attempts).toBe(attempt);
      expect(row?.consumedAt).toBe(0);
      expect(row?.nextAttemptAt).toBeGreaterThan(deadNow);
      expect(row?.lastError).toMatch(/No handler registered/);
      deadNow = row?.nextAttemptAt ?? deadNow + 1;
    }
    const deadRun = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      { now: deadNow },
    );
    expect(deadRun.failed).toBe(1);
    expect(deadRun.deadLettered).toBe(1);
    const deadRow = await ctx.t.run(async (c) =>
      c.db.get("domainEvents", deadEventId),
    );
    expect(deadRow?.attempts).toBe(5);
    expect(deadRow?.consumedAt).toBeGreaterThan(0);
    expect(deadRow?.lastError).toMatch(/dead-lettered after 5 attempts/);

    await flushScheduledFunctions(ctx.t);
  });

  test("template strictness: malformed placeholders, HTML escaping, validation, no bookingId leak", async () => {
    expect(() => renderTemplate("{{}}", {})).toThrow(/Malformed/);
    expect(() => renderTemplate("{{a-b}}", {})).toThrow(/Malformed/);
    expect(() => renderTemplate("{{ a b }}", {})).toThrow(/Malformed/);
    expect(() => renderTemplate("Hello {{name", { name: "x" })).toThrow(
      /unclosed/,
    );
    expect(() => renderTemplate("Hello name}}", {})).toThrow(/Malformed/);
    expect(renderTemplate("{{name}}", { name: '<b>&"x"\'</b>' })).toBe(
      "&lt;b&gt;&amp;&quot;x&quot;&#39;&lt;/b&gt;",
    );
    const tpl = DEFAULT_NOTIFICATION_TEMPLATES["booking.created"];
    if (!tpl) throw new Error("default template missing");
    expect(tpl.bodyTemplate).not.toMatch(/bookingId/);
    expect(tpl.bodyTemplate).not.toMatch(/Reference:/);

    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx);
    await expect(
      ctx.tMaker.mutation(api.notify.templates.upsertNotificationTemplate, {
        organizationId,
        key: "booking.created",
        channel: "email",
        subjectTemplate: "Leak: {{bookingId}}",
        bodyTemplate: "Hi {{participantName}}",
      }),
    ).rejects.toThrow(/unknown placeholder/);
    await expect(
      ctx.tMaker.mutation(api.notify.templates.upsertNotificationTemplate, {
        organizationId,
        key: "booking.created",
        channel: "email",
        subjectTemplate: "Ok {{bookingTitle}}",
        bodyTemplate: "Malformed {{a-b}}",
      }),
    ).rejects.toThrow(/Malformed/);
    await expect(
      ctx.tMaker.mutation(api.notify.templates.upsertNotificationTemplate, {
        organizationId,
        key: "constructor",
        channel: "email",
        subjectTemplate: "x",
        bodyTemplate: "x",
      }),
    ).rejects.toThrow(/Unknown/);
    await expect(
      ctx.tMaker.mutation(api.notify.templates.upsertNotificationTemplate, {
        organizationId,
        key: "x".repeat(101),
        channel: "email",
        subjectTemplate: "x",
        bodyTemplate: "x",
      }),
    ).rejects.toThrow(/1-100/);
  });

  test("comms hardening: squatting rejection, member gate, read race, own-message unread, archived heartbeat, cleanup", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx);
    const harleyId = await profileIdBySubject(ctx.t, "1");

    // Client cannot squat a linked conversation or supply linked fields.
    await expect(
      ctx.tMaker.mutation(api.comms.chat.createConversation, {
        organizationId,
        title: "Squat booking",
        linkedType: "booking",
        linkedId: "forged",
      }),
    ).rejects.toThrow(/system-managed/);
    await expect(
      ctx.tMaker.mutation(api.comms.chat.createConversation, {
        organizationId,
        title: "Squat kind",
        kind: "linked",
      }),
    ).rejects.toThrow(/system/);

    const { conversationId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      { organizationId, title: "Managed channel" },
    );
    await ctx.tMaker.mutation(api.comms.chat.addConversationMember, {
      organizationId,
      conversationId,
      userProfileId: harleyId,
    });

    // Non-creator, non-staff member cannot manage membership.
    await expect(
      ctx.tHarley.mutation(api.comms.chat.addConversationMember, {
        organizationId,
        conversationId,
        userProfileId: ctx.makerId,
      }),
    ).rejects.toThrow(/Forbidden/);
    await expect(
      ctx.tHarley.mutation(api.comms.chat.removeConversationMember, {
        organizationId,
        conversationId,
        userProfileId: ctx.makerId,
      }),
    ).rejects.toThrow(/Forbidden/);

    const { threadId } = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      { organizationId, conversationId, title: "General" },
    );

    // Own message is not unread for the sender.
    await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId,
      threadId,
      content: "one",
    });
    const makerThreads = await ctx.tMaker.query(api.comms.chat.listThreads, {
      organizationId,
      conversationId,
    });
    expect(makerThreads[0]?.unreadCount).toBe(0);
    const harleyThreads = await ctx.tHarley.query(api.comms.chat.listThreads, {
      organizationId,
      conversationId,
    });
    expect(harleyThreads[0]?.unreadCount).toBe(1);

    // Client-observed count bounds the cursor: read up to 1.
    const readOne = await ctx.tHarley.mutation(api.comms.chat.markThreadRead, {
      organizationId,
      threadId,
      seenMessageCount: 1,
    });
    expect(readOne.lastReadMessageCount).toBe(1);

    // Race: message 2 arrives, stale mark with seen count 1 must not advance.
    await ctx.tMaker.mutation(api.comms.chat.sendMessage, {
      organizationId,
      conversationId,
      threadId,
      content: "two",
    });
    const auditBefore = await ctx.t.run(
      async (c) =>
        (
          await c.db
            .query("auditEvents")
            .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
            .collect()
        ).filter((a) => a.action === "thread.read").length,
    );
    const staleMark = await ctx.tHarley.mutation(
      api.comms.chat.markThreadRead,
      { organizationId, threadId, seenMessageCount: 1 },
    );
    expect(staleMark.lastReadMessageCount).toBe(1);
    const afterStale = await ctx.tHarley.query(api.comms.chat.listThreads, {
      organizationId,
      conversationId,
    });
    expect(afterStale[0]?.unreadCount).toBe(1);
    const auditAfter = await ctx.t.run(
      async (c) =>
        (
          await c.db
            .query("auditEvents")
            .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
            .collect()
        ).filter((a) => a.action === "thread.read").length,
    );
    expect(auditAfter).toBe(auditBefore);
    await ctx.tHarley.mutation(api.comms.chat.markThreadRead, {
      organizationId,
      threadId,
      readUpToCount: 2,
    });
    const afterRead = await ctx.tHarley.query(api.comms.chat.listThreads, {
      organizationId,
      conversationId,
    });
    expect(afterRead[0]?.unreadCount).toBe(0);

    // Presence visible for member; cleanup on member removal.
    await ctx.tHarley.mutation(api.comms.presence.heartbeat, {
      organizationId,
      conversationId,
    });
    const presence = await ctx.tMaker.query(api.comms.presence.listPresence, {
      organizationId,
      conversationId,
    });
    expect(presence.some((p) => p.userProfileId === harleyId)).toBe(true);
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
            q.eq("conversationId", conversationId),
          )
          .collect()
      ).length,
      reads: (
        await c.db
          .query("commsReads")
          .withIndex("by_thread_user", (q) => q.eq("threadId", threadId))
          .collect()
      ).filter((r) => r.userProfileId === harleyId).length,
    }));
    expect(traces).toEqual({ presence: 0, reads: 0 });

    // Archived conversations reject presence heartbeats.
    await ctx.t.run(async (c) => {
      await c.db.patch("commsConversations", conversationId, {
        archived: true,
      });
    });
    await expect(
      ctx.tMaker.mutation(api.comms.presence.heartbeat, {
        organizationId,
        conversationId,
      }),
    ).rejects.toThrow(/archived/);
  });

  test("notify queue: quiet-hours delivery recheck, inApp no email, offboarded skip", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx);
    const harleyId = await profileIdBySubject(ctx.t, "1");

    const today = wallPartsAt(Date.now(), "Asia/Manila");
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
    const quietEnd = applyQuietHoursZoned(quietAt, {
      startMinuteOfDay: 22 * 60,
      endMinuteOfDay: 7 * 60,
      timeZone: "Asia/Manila",
    });

    // Enqueue while quiet hours are disabled, then enable quiet hours before
    // delivery: delivery must re-check and defer, not send during quiet.
    const enq = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      {
        organizationId,
        recipientProfileId: harleyId,
        channel: "email",
        templateKey: "booking.created",
        eventType: "booking.created",
        aggregateType: "booking",
        aggregateId: "quiet-recheck",
        payload: {
          bookingTitle: "Quiet",
          participantName: "Harley",
          totalCents: 100,
          kind: "event",
        },
        idempotencyKey: "quiet-recheck-1",
        now: quietAt,
      },
    );
    await ctx.tMaker.mutation(api.notify.settings.upsertNotificationSettings, {
      organizationId,
      quietHoursEnabled: true,
      quietHoursStartMinute: 22 * 60,
      quietHoursEndMinute: 7 * 60,
      reminderOffsetsMinutes: [60],
    });
    const deferred = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now: quietAt },
    );
    expect(deferred).toMatchObject({ sent: 0, deferred: 1 });
    const rowAfterDefer = await ctx.t.run(async (c) =>
      c.db.get("notifications", enq.notificationId),
    );
    expect(rowAfterDefer?.status).toBe("pending");
    expect(rowAfterDefer?.nextAttemptAt).toBe(quietEnd);
    expect(rowAfterDefer?.attempts).toBe(0);
    const deliveredAtEnd = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now: quietEnd },
    );
    expect(deliveredAtEnd.sent).toBe(1);

    // inApp notifications do not require an email address.
    const blankProfileId = await ctx.t.mutation(
      internal.identity.profiles.upsertProfileFromAuthUser,
      { authUserId: "inapp-blank", name: "Blank", email: "" },
    );
    await ctx.t.run(async (c) => {
      await c.db.insert("memberships", {
        organizationId,
        userProfileId: blankProfileId,
        role: "member",
        status: "active",
      });
    });
    const afterQuiet = quietEnd + 1000;
    const inApp = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      {
        organizationId,
        recipientProfileId: blankProfileId,
        channel: "inApp",
        templateKey: "booking.created",
        eventType: "booking.created",
        payload: {
          bookingTitle: "InApp",
          participantName: "Blank",
          totalCents: 100,
          kind: "event",
        },
        idempotencyKey: "inapp-no-email",
        now: afterQuiet,
      },
    );
    const inAppDelivery = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now: afterQuiet },
    );
    expect(inAppDelivery).toMatchObject({ sent: 1, retried: 0 });
    const inAppRow = await ctx.t.run(async (c) =>
      c.db.get("notifications", inApp.notificationId),
    );
    expect(inAppRow?.status).toBe("sent");

    // Offboarded recipient (membership removed) is cancelled, not delivered.
    const offId = await ctx.t.mutation(
      internal.identity.profiles.upsertProfileFromAuthUser,
      {
        authUserId: "offboarded",
        name: "Offboarded",
        email: "off@example.com",
      },
    );
    const offMembershipId = await ctx.t.run(async (c) =>
      c.db.insert("memberships", {
        organizationId,
        userProfileId: offId,
        role: "member",
        status: "active",
      }),
    );
    const offNotif = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      {
        organizationId,
        recipientProfileId: offId,
        channel: "email",
        templateKey: "booking.created",
        eventType: "booking.created",
        payload: {
          bookingTitle: "Off",
          participantName: "Offboarded",
          totalCents: 100,
          kind: "event",
        },
        idempotencyKey: "offboarded-1",
        now: afterQuiet,
      },
    );
    await ctx.t.run(async (c) => {
      await c.db.delete("memberships", offMembershipId);
    });
    const offDelivery = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now: afterQuiet },
    );
    expect(offDelivery).toMatchObject({ sent: 0, cancelled: 1 });
    const offRow = await ctx.t.run(async (c) =>
      c.db.get("notifications", offNotif.notificationId),
    );
    expect(offRow?.status).toBe("cancelled");
    expect(offRow?.lastError).toMatch(/active member/);
  });

  test("listNotifications orders across statuses when status omitted; limit validation", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx);
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const now = Date.now();
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 3; i++) {
        await c.db.insert("notifications", {
          organizationId,
          recipientProfileId: harleyId,
          channel: "email",
          templateKey: "booking.created",
          eventType: "booking.created",
          subject: `sent-${i}`,
          body: "x",
          payload: "{}",
          status: "sent",
          idempotencyKey: `order-sent-${i}`,
          fireAt: now,
          nextAttemptAt: now,
          attempts: 1,
          sentAt: now,
        });
      }
      for (let i = 0; i < 3; i++) {
        await c.db.insert("notifications", {
          organizationId,
          recipientProfileId: harleyId,
          channel: "email",
          templateKey: "booking.created",
          eventType: "booking.created",
          subject: `pending-${i}`,
          body: "x",
          payload: "{}",
          status: "pending",
          idempotencyKey: `order-pending-${i}`,
          fireAt: now,
          nextAttemptAt: now,
          attempts: 0,
        });
      }
    });
    const latest = await ctx.tMaker.query(api.notify.queue.listNotifications, {
      organizationId,
      limit: 2,
    });
    expect(latest.map((n) => n.status)).toEqual(["pending", "pending"]);
    expect(latest.map((n) => n.subject)).toEqual(["pending-2", "pending-1"]);
    const filtered = await ctx.tMaker.query(
      api.notify.queue.listNotifications,
      { organizationId, status: "sent", limit: 5 },
    );
    expect(filtered).toHaveLength(3);
    expect(filtered.every((n) => n.status === "sent")).toBe(true);

    await expect(
      ctx.tMaker.query(api.notify.queue.listNotifications, {
        organizationId,
        limit: 0,
      }),
    ).rejects.toThrow(/limit/);
    await expect(
      ctx.t.mutation(internal.notify.queue.deliverDueNotifications, {
        limit: 201,
      }),
    ).rejects.toThrow(/limit/);
    await expect(
      ctx.t.mutation(internal.notify.reminders.dispatchDueReminders, {
        limit: 0,
      }),
    ).rejects.toThrow(/limit/);
    const limitConv = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      { organizationId, title: "Limits" },
    );
    await expect(
      ctx.tMaker.query(api.comms.chat.listThreads, {
        organizationId,
        conversationId: limitConv.conversationId,
        limit: 0,
      }),
    ).rejects.toThrow(/limit/);
  });

  test("reminders: poison pill isolation/dead-letter, offboarded cancel, quiet stale skip", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx);
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const now = Date.now() + 10 * DAY;
    const offId = await ctx.t.mutation(
      internal.identity.profiles.upsertProfileFromAuthUser,
      { authUserId: "no-membership", name: "Gone", email: "gone@example.com" },
    );
    const validContext = JSON.stringify({
      bookingTitle: "Valid",
      participantName: "Harley",
      startsAt: new Date(now + HOUR).toISOString(),
    });
    const ids = await ctx.t.run(async (c) => {
      const insertActiveBooking = (
        title: string,
        participantProfileId: Id<"userProfile">,
      ) =>
        c.db.insert("bookings", {
          organizationId,
          kind: "service_job",
          participantProfileId,
          title,
          description: "",
          notes: "",
          status: "approved",
          totalCents: 0,
          totalPaidCents: 0,
          stockAllocated: false,
        });
      const validBookingId = await insertActiveBooking("Valid", harleyId);
      const poisonBookingId = await insertActiveBooking("Poison", harleyId);
      const offBookingId = await insertActiveBooking("Offboarded", offId);
      const valid = await c.db.insert("reminders", {
        organizationId,
        recipientProfileId: harleyId,
        aggregateType: "booking",
        aggregateId: validBookingId,
        reminderKey: "booking.upcoming",
        referenceTime: now + HOUR,
        offsetMinutesBefore: 0,
        fireAt: now,
        channel: "email",
        status: "scheduled",
        idempotencyKey: "valid-rem-1",
        context: validContext,
        attempts: 0,
      });
      const poison = await c.db.insert("reminders", {
        organizationId,
        recipientProfileId: harleyId,
        aggregateType: "booking",
        aggregateId: poisonBookingId,
        reminderKey: "booking.upcoming",
        referenceTime: now + HOUR,
        offsetMinutesBefore: 0,
        fireAt: now,
        channel: "email",
        status: "scheduled",
        idempotencyKey: "poison-rem-1",
        context: "not-json",
        attempts: 0,
      });
      const offboarded = await c.db.insert("reminders", {
        organizationId,
        recipientProfileId: offId,
        aggregateType: "booking",
        aggregateId: offBookingId,
        reminderKey: "booking.upcoming",
        referenceTime: now + HOUR,
        offsetMinutesBefore: 0,
        fireAt: now,
        channel: "email",
        status: "scheduled",
        idempotencyKey: "off-rem-1",
        context: validContext,
      });
      return { valid, poison, offboarded };
    });
    const first = await ctx.t.mutation(
      internal.notify.reminders.dispatchDueReminders,
      { now },
    );
    expect(first).toMatchObject({
      dispatched: 1,
      notificationsCreated: 1,
      failed: 1,
      cancelled: 1,
    });
    const rows = await ctx.t.run(async (c) => ({
      valid: await c.db.get("reminders", ids.valid),
      poison: await c.db.get("reminders", ids.poison),
      offboarded: await c.db.get("reminders", ids.offboarded),
    }));
    expect(rows.valid?.status).toBe("dispatched");
    expect(rows.offboarded?.status).toBe("cancelled");
    expect(rows.offboarded?.lastError).toMatch(/active member/);
    expect(rows.poison?.status).toBe("scheduled");
    expect(rows.poison?.attempts).toBe(1);
    expect(rows.poison?.lastError).toMatch(/invalid context/);
    for (let i = 2; i <= 5; i++) {
      const before = await ctx.t.run(async (c) =>
        c.db.get("reminders", ids.poison),
      );
      const retryAt = before?.nextAttemptAt;
      expect(retryAt).toBeTypeOf("number");
      if (retryAt === undefined) throw new Error("missing retry backoff");
      expect(retryAt).toBeGreaterThan(now);
      // Not due before backoff.
      const early = await ctx.t.mutation(
        internal.notify.reminders.dispatchDueReminders,
        { now: retryAt - 1 },
      );
      expect(early.failed).toBe(0);
      await ctx.t.mutation(internal.notify.reminders.dispatchDueReminders, {
        now: retryAt,
      });
      const poisonRow = await ctx.t.run(async (c) =>
        c.db.get("reminders", ids.poison),
      );
      expect(poisonRow?.attempts).toBe(i);
      if (i < 5) expect(poisonRow?.status).toBe("scheduled");
      else {
        expect(poisonRow?.status).toBe("failed");
        expect(poisonRow?.lastError).toMatch(/failed after 5 attempts/);
      }
    }

    // Quiet-hours stale reminder: dispatch cancels instead of enqueueing.
    const today = wallPartsAt(Date.now(), "Asia/Manila");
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
    await ctx.tMaker.mutation(api.notify.settings.upsertNotificationSettings, {
      organizationId,
      quietHoursEnabled: true,
      quietHoursStartMinute: 22 * 60,
      quietHoursEndMinute: 7 * 60,
      reminderOffsetsMinutes: [60],
    });
    const staleId = await ctx.t.run(async (c) => {
      const staleBookingId = await c.db.insert("bookings", {
        organizationId,
        kind: "service_job",
        participantProfileId: harleyId,
        title: "Stale Quiet",
        description: "",
        notes: "",
        status: "approved",
        totalCents: 0,
        totalPaidCents: 0,
        stockAllocated: false,
      });
      return await c.db.insert("reminders", {
        organizationId,
        recipientProfileId: harleyId,
        aggregateType: "booking",
        aggregateId: staleBookingId,
        reminderKey: "booking.upcoming",
        referenceTime: quietAt + 15 * 60_000,
        offsetMinutesBefore: 0,
        fireAt: quietAt,
        channel: "email",
        status: "scheduled",
        idempotencyKey: "stale-quiet-1",
        context: validContext,
        attempts: 0,
      });
    });
    const quietDispatch = await ctx.t.mutation(
      internal.notify.reminders.dispatchDueReminders,
      { now: quietAt },
    );
    expect(quietDispatch.cancelled).toBeGreaterThanOrEqual(1);
    const staleRow = await ctx.t.run(async (c) =>
      c.db.get("reminders", staleId),
    );
    expect(staleRow?.status).toBe("cancelled");
    expect(staleRow?.lastError).toMatch(/Quiet-hours/);
  });

  test("outbox reliability: failure rollback, backoff, prototype keys, trust checks", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx);
    const { eventTypeId } = await setupShop(ctx, organizationId);
    const start = nextMonday9am() + 8 * DAY;
    await ctx.tMaker.mutation(api.bookings.bookings.createBooking, {
      organizationId,
      kind: "service_job",
      eventTypeId,
      title: "Rollback seat",
      description: "x",
      lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
    });
    const bookingId = await ctx.t.run(async (c) => {
      const rows = await c.db.query("bookings").collect();
      const booking = rows.find((b) => b.title === "Rollback seat");
      if (!booking) throw new Error("booking missing");
      return booking._id;
    });

    // Break template resolution AFTER the handler has already posted a system
    // message + conversation writes: the whole handler transaction must roll
    // back on failure.
    const badTemplateId = await ctx.t.run(async (c) =>
      c.db.insert("notificationTemplates", {
        organizationId,
        key: "booking.created",
        channel: "email",
        subjectTemplate: "{{unknownVar}}",
        bodyTemplate: "x",
        status: "active",
      }),
    );
    const baseNow = Date.now() + 1000;
    const failedRun = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      { now: baseNow },
    );
    expect(failedRun).toMatchObject({
      processed: 0,
      failed: 1,
      deadLettered: 0,
      pending: 0,
    });
    const partial = await ctx.t.run(async (c) => ({
      conversations: (await c.db.query("commsConversations").collect()).length,
      members: (await c.db.query("commsMembers").collect()).length,
      threads: (await c.db.query("commsThreads").collect()).length,
      messages: (await c.db.query("commsMessages").collect()).length,
      notifications: (await c.db.query("notifications").collect()).length,
      reminders: (await c.db.query("reminders").collect()).length,
      event: (await c.db.query("domainEvents").collect())[0],
      templateId: badTemplateId,
    }));
    expect(partial).toMatchObject({
      conversations: 0,
      members: 0,
      threads: 0,
      messages: 0,
      notifications: 0,
      reminders: 0,
    });
    expect(partial.event?.attempts).toBe(1);
    expect(partial.event?.consumedAt).toBe(0);
    expect(partial.event?.lastError).toMatch(/unknownVar/);
    expect(partial.event?.nextAttemptAt).toBeGreaterThan(baseNow);
    const retryAt = partial.event?.nextAttemptAt ?? baseNow + 1;

    // Not due before backoff elapses.
    const early = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      { now: retryAt - 1 },
    );
    expect(early.processed).toBe(0);
    expect(early.failed).toBe(0);

    // Fix template and retry after backoff: exactly-once writes, success marks
    // consumedAt/attempts.
    await ctx.t.run(async (c) => {
      await c.db.delete("notificationTemplates", badTemplateId);
    });
    const retried = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      { now: retryAt },
    );
    expect(retried).toMatchObject({ processed: 1, failed: 0, pending: 0 });
    const afterSuccess = await ctx.t.run(async (c) => ({
      conversations: (await c.db.query("commsConversations").collect()).length,
      messages: (await c.db.query("commsMessages").collect()).length,
      notifications: (await c.db.query("notifications").collect()).length,
      reminders: (await c.db.query("reminders").collect()).length,
      event: (await c.db.query("domainEvents").collect())[0],
    }));
    expect(afterSuccess).toMatchObject({
      conversations: 1,
      messages: 1,
      notifications: 1,
      reminders: 1,
    });
    expect(afterSuccess.event?.attempts).toBe(2);
    expect(afterSuccess.event?.consumedAt).toBe(retryAt);

    // Prototype-key event type must be rejected (no Object constructor call)
    // and dead-lettered after 5 attempts with audit row.
    const protoEventId = await ctx.t.run(async (c) =>
      c.db.insert("domainEvents", {
        organizationId,
        aggregateType: "test",
        aggregateId: "proto",
        eventType: "constructor",
        payload: "{}",
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
      }),
    );
    let protoNow = baseNow + 10 * DAY;
    for (let attempt = 1; attempt <= 4; attempt++) {
      const res = await ctx.t.action(
        internal.bookings.outbox.processDomainEvents,
        { now: protoNow },
      );
      expect(res.failed).toBe(1);
      expect(res.deadLettered).toBe(0);
      const row = await ctx.t.run(async (c) =>
        c.db.get("domainEvents", protoEventId),
      );
      expect(row?.attempts).toBe(attempt);
      expect(row?.lastError).toMatch(/No handler registered/);
      protoNow = row?.nextAttemptAt ?? protoNow + 1;
    }
    const protoDead = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      { now: protoNow },
    );
    expect(protoDead).toMatchObject({ failed: 1, deadLettered: 1 });
    const protoRow = await ctx.t.run(async (c) =>
      c.db.get("domainEvents", protoEventId),
    );
    expect(protoRow?.attempts).toBe(5);
    expect(protoRow?.consumedAt).toBe(protoNow);
    const deadAudit = await ctx.t.run(async (c) =>
      c.db
        .query("auditEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
        .collect(),
    );
    expect(
      deadAudit.some(
        (a) =>
          a.action === "domainEvent.deadLettered" &&
          a.targetId === protoEventId,
      ),
    ).toBe(true);

    // Trust: payload bookingId must match event.aggregateId.
    const mismatchEventId = await ctx.t.run(async (c) =>
      c.db.insert("domainEvents", {
        organizationId,
        aggregateType: "booking",
        aggregateId: "some-other-id",
        eventType: "booking.created",
        payload: JSON.stringify({ bookingId }),
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
      }),
    );
    const mismatch = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      { now: protoNow + 10 * DAY },
    );
    expect(mismatch.failed).toBe(1);
    const mismatchRow = await ctx.t.run(async (c) =>
      c.db.get("domainEvents", mismatchEventId),
    );
    expect(mismatchRow?.lastError).toMatch(/does not match aggregateId/);

    // Trust: payment.recorded reloads the payment row and ignores forged JSON
    // amount/reference fields.
    const payment = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId,
        amountCents: 5000,
        mode: "cash",
        reference: "trusted-ref",
      },
    );
    const paymentEvent = await ctx.t.run(async (c) => {
      const events = await c.db.query("domainEvents").collect();
      const ev = events.find((e) => e.eventType === "payment.recorded");
      if (!ev) throw new Error("payment event missing");
      await c.db.patch("domainEvents", ev._id, {
        payload: JSON.stringify({
          bookingId,
          paymentId: payment.paymentId,
          amountCents: 999999,
          reference: "FORGED",
          verified: false,
        }),
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
      });
      return ev._id;
    });
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {
      now: protoNow + 20 * DAY,
    });
    const paymentMessages = await ctx.t.run(async (c) => {
      const msgs = await c.db.query("commsMessages").collect();
      return msgs.map((m) => m.content);
    });
    expect(
      paymentMessages.some((m) => m.includes("Payment recorded: 5000")),
    ).toBe(true);
    expect(paymentMessages.some((m) => m.includes("FORGED"))).toBe(false);
    expect(paymentMessages.some((m) => m.includes("999999"))).toBe(false);
    const paymentRow = await ctx.t.run(async (c) =>
      c.db.get("domainEvents", paymentEvent),
    );
    expect(paymentRow?.consumedAt).toBeGreaterThan(0);
  });

  test("outbox: cancellation cancels pending notifications/reminders; reactivation reschedules; deterministic replay", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx);
    const { eventTypeId } = await setupShop(ctx, organizationId);
    await ctx.tMaker.mutation(api.notify.settings.upsertNotificationSettings, {
      organizationId,
      quietHoursEnabled: false,
      quietHoursStartMinute: 22 * 60,
      quietHoursEndMinute: 7 * 60,
      reminderOffsetsMinutes: [60, 1440],
    });
    const start = nextMonday9am() + 9 * DAY;
    const created = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "service_job",
        eventTypeId,
        title: "Reactivation job",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    const bookingId = created.bookingId;
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const remindersBefore = await ctx.tMaker.query(
      api.notify.reminders.listReminders,
      { organizationId },
    );
    expect(remindersBefore).toHaveLength(2);
    expect(remindersBefore.every((r) => r.status === "scheduled")).toBe(true);
    expect(remindersBefore.every((r) => r.referenceTime === start)).toBe(true);

    // A pre-fix suspicious linked conversation (org-visible, archived, stale
    // member) is repaired in place on the next system event.
    const bookingConv = await ctx.t.run(async (c) => {
      const convs = await c.db.query("commsConversations").collect();
      const conv = convs.find((x) => x.linkedId === bookingId);
      if (!conv) throw new Error("booking conversation missing");
      await c.db.patch("commsConversations", conv._id, {
        visibility: "org",
        archived: true,
      });
      await c.db.insert("commsMembers", {
        organizationId,
        conversationId: conv._id,
        userProfileId: ctx.makerId,
      });
      return { convId: conv._id };
    });

    // Cancel: pending booking.created notification + scheduled reminders are
    // cancelled; linked conversation metadata is repaired (private, kind linked,
    // stale non-desired members removed) while terminal-booking archival stays
    // intact until reactivation.
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId,
      to: "cancelled",
    });
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const notificationsAfterCancel = await ctx.tMaker.query(
      api.notify.queue.listNotifications,
      { organizationId },
    );
    const createdNotif = notificationsAfterCancel.find(
      (n) => n.templateKey === "booking.created",
    );
    expect(createdNotif?.status).toBe("cancelled");
    const remindersAfterCancel = await ctx.tMaker.query(
      api.notify.reminders.listReminders,
      { organizationId },
    );
    expect(remindersAfterCancel).toHaveLength(2);
    expect(remindersAfterCancel.every((r) => r.status === "cancelled")).toBe(
      true,
    );
    const repairedAfterCancel = await ctx.t.run(async (c) => {
      const conv = await c.db.get("commsConversations", bookingConv.convId);
      const members = await c.db
        .query("commsMembers")
        .withIndex("by_conversation_user", (q) =>
          q.eq("conversationId", bookingConv.convId),
        )
        .collect();
      return { conv, members };
    });
    expect(repairedAfterCancel.conv?.visibility).toBe("private");
    expect(repairedAfterCancel.conv?.archived).toBe(true);
    expect(repairedAfterCancel.conv?.kind).toBe("linked");
    expect(repairedAfterCancel.members.map((m) => m.userProfileId)).toEqual([
      await profileIdBySubject(ctx.t, "1"),
    ]);

    // Reactivation from cancelled -> pending reschedules cancelled reminders
    // (same rows moved back to scheduled, no duplicates).
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId,
      to: "pending",
    });
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const remindersAfterReactivate = await ctx.tMaker.query(
      api.notify.reminders.listReminders,
      { organizationId },
    );
    expect(remindersAfterReactivate).toHaveLength(2);
    expect(
      remindersAfterReactivate.every((r) => r.status === "scheduled"),
    ).toBe(true);
    expect(
      remindersAfterReactivate.every((r) => r.referenceTime === start),
    ).toBe(true);

    // Assignment sync: desired member set adds the assigned staff member.
    await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
      organizationId,
      bookingId,
      staffProfileId: ctx.makerId,
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId,
      to: "approved",
    });
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const repairedAfterAssign = await ctx.t.run(async (c) => {
      const conv = await c.db.get("commsConversations", bookingConv.convId);
      const members = await c.db
        .query("commsMembers")
        .withIndex("by_conversation_user", (q) =>
          q.eq("conversationId", bookingConv.convId),
        )
        .collect();
      return { conv, members };
    });
    expect(repairedAfterAssign.conv?.visibility).toBe("private");
    expect(repairedAfterAssign.conv?.archived).toBe(false);
    expect(
      repairedAfterAssign.members.map((m) => m.userProfileId).sort(),
    ).toEqual([ctx.makerId, await profileIdBySubject(ctx.t, "1")].sort());

    // Deterministic replay after time passes: referenceTime is the line start,
    // never Date.now(); no duplicate messages/notifications/reminders.
    await ctx.t.run(async (c) => {
      const events = await c.db.query("domainEvents").collect();
      for (const ev of events) {
        if (ev.eventType === "booking.created") {
          await c.db.patch("domainEvents", ev._id, {
            consumedAt: 0,
            nextAttemptAt: 0,
          });
        }
      }
    });
    const messagesBeforeReplay = await ctx.t.run(
      async (c) => (await c.db.query("commsMessages").collect()).length,
    );
    const replay = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      { now: start + 5 * DAY },
    );
    expect(replay).toMatchObject({ processed: 1, failed: 0 });
    const afterReplay = await ctx.t.run(async (c) => ({
      messages: (await c.db.query("commsMessages").collect()).length,
      reminders: (await c.db.query("reminders").collect()).length,
      notifications: (await c.db.query("notifications").collect()).length,
    }));
    expect(afterReplay.messages).toBe(messagesBeforeReplay);
    expect(afterReplay.reminders).toBe(2);
  });
});

describe("Phase 4 review regressions: reminder timing boundaries", () => {
  test("stale reminders are cancelled at/after reference time; offset 0 rejected", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx);
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const now = Date.now() + 10 * DAY;

    await expect(
      ctx.tMaker.mutation(api.notify.settings.upsertNotificationSettings, {
        organizationId,
        quietHoursEnabled: false,
        quietHoursStartMinute: 22 * 60,
        quietHoursEndMinute: 7 * 60,
        reminderOffsetsMinutes: [0],
      }),
    ).rejects.toThrow(/positive integers/);

    const staleId = await ctx.t.run(async (c) =>
      c.db.insert("reminders", {
        organizationId,
        recipientProfileId: harleyId,
        aggregateType: "booking",
        aggregateId: "stale-boundary",
        reminderKey: "booking.upcoming",
        referenceTime: now, // reference time == now: stale at dispatch time
        offsetMinutesBefore: 60,
        fireAt: now - 60 * 60_000,
        channel: "email",
        status: "scheduled",
        idempotencyKey: "stale-boundary-1",
        context: JSON.stringify({
          bookingTitle: "Valid",
          participantName: "Harley",
          startsAt: new Date(now).toISOString(),
        }),
        attempts: 0,
      }),
    );
    const result = await ctx.t.mutation(
      internal.notify.reminders.dispatchDueReminders,
      { now },
    );
    expect(result.dispatched).toBe(0);
    expect(result.cancelled).toBeGreaterThanOrEqual(1);
    const row = await ctx.t.run(async (c) => c.db.get("reminders", staleId));
    expect(row?.status).toBe("cancelled");
    expect(row?.lastError).toMatch(/reference time/);
  });
});
