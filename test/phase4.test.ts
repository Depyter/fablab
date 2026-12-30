import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id, TableNames } from "../convex/_generated/dataModel";
import type { MutationCtx } from "../convex/_generated/server";
import { deliverDueNotifications } from "../convex/notify/service/queue";
import {
  DEFAULT_NOTIFICATION_TEMPLATES,
  renderTemplate,
} from "../convex/notify/templateData";
import {
  applyQuietHoursZoned,
  wallPartsAt,
  wallTimeToEpoch,
} from "../shared/zonedTime";
import {
  createEventType,
  DAY_MS,
  HOUR_MS,
  insertBooking,
  insertNotification,
  nextMonday9am,
  profileIdBySubject,
  setupOrg,
  type TestActor,
  type TestSetup,
} from "./fixtures";
import { flushScheduledFunctions, setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Phase 4 outbox/notify fixtures create benign booking/event text; moderation
// behavior itself is covered fail-closed in phase7ModerationQueue.test.ts.
enableUnmoderatedTextForTests();

type DbWriter = MutationCtx["db"];

const fail = (p: Promise<unknown>, pat: RegExp) =>
  expect(p).rejects.toThrow(pat);
const doc = <T extends TableNames>(ctx: TestSetup, table: T, id: Id<T>) =>
  ctx.t.run((c) => c.db.get(table, id));

async function mkShop(ctx: TestSetup, orgId: Id<"organizations">) {
  const { priceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId: orgId, name: "Shop", currency: "PHP" },
  );
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId: orgId,
    priceBookId,
    itemId: "fab",
    kind: "time",
    setupFeeCents: 15_000,
    timeRateCents: 30_000,
    unitName: "hour",
  });
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId: orgId,
    priceBookId,
    itemId: "ticket",
    kind: "flat",
    amountCents: 10_000,
  });
  const eventTypeId = await createEventType(ctx, {
    organizationId: orgId,
    name: "Fabrication",
    slug: "fab",
    priceBookId,
  });
  return { priceBookId, eventTypeId };
}

function manila(hour: number, minute: number): number {
  const today = wallPartsAt(Date.now(), "Asia/Manila");
  return wallTimeToEpoch(
    {
      year: today.year,
      month: today.month,
      day: today.day,
      hour,
      minute,
      second: 0,
    },
    "Asia/Manila",
    { onGap: "shift-forward" },
  ).epochMs;
}

const conv = (
  actor: TestActor,
  orgId: Id<"organizations">,
  title: string,
  extra: {
    visibility?: "private" | "org";
    kind?: "channel" | "linked";
    linkedType?: "booking";
    linkedId?: string;
  } = {},
) =>
  actor.mutation(api.comms.chat.createConversation, {
    organizationId: orgId,
    title,
    ...extra,
  });

const thread = (
  actor: TestActor,
  orgId: Id<"organizations">,
  conversationId: Id<"commsConversations">,
  title: string,
) =>
  actor.mutation(api.comms.chat.createThread, {
    organizationId: orgId,
    conversationId,
    title,
  });

const msg = (
  actor: TestActor,
  orgId: Id<"organizations">,
  conversationId: Id<"commsConversations">,
  threadId: Id<"commsThreads">,
  content: string,
  clientRequestId?: string,
) =>
  actor.mutation(api.comms.chat.sendMessage, {
    organizationId: orgId,
    conversationId,
    threadId,
    content,
    ...(clientRequestId !== undefined ? { clientRequestId } : {}),
  });

const convs = (actor: TestActor, orgId: Id<"organizations">) =>
  actor.query(api.comms.chat.listConversations, { organizationId: orgId });

const threads = (
  actor: TestActor,
  orgId: Id<"organizations">,
  conversationId: Id<"commsConversations">,
  limit?: number,
) =>
  actor.query(api.comms.chat.listThreads, {
    organizationId: orgId,
    conversationId,
    ...(limit !== undefined ? { limit } : {}),
  });

const msgs = (
  actor: TestActor,
  orgId: Id<"organizations">,
  threadId: Id<"commsThreads">,
) =>
  actor.query(api.comms.chat.listMessages, {
    organizationId: orgId,
    threadId,
  });

const read = (
  actor: TestActor,
  orgId: Id<"organizations">,
  threadId: Id<"commsThreads">,
  extra: { seenMessageCount?: number; readUpToCount?: number } = {},
) =>
  actor.mutation(api.comms.chat.markThreadRead, {
    organizationId: orgId,
    threadId,
    ...extra,
  });

const beat = (
  actor: TestActor,
  orgId: Id<"organizations">,
  conversationId: Id<"commsConversations">,
) =>
  actor.mutation(api.comms.presence.heartbeat, {
    organizationId: orgId,
    conversationId,
  });

const pres = (
  actor: TestActor,
  orgId: Id<"organizations">,
  conversationId: Id<"commsConversations">,
) =>
  actor.query(api.comms.presence.listPresence, {
    organizationId: orgId,
    conversationId,
  });

const saveSet = (
  actor: TestActor,
  orgId: Id<"organizations">,
  args: { quietHoursEnabled: boolean; reminderOffsetsMinutes: number[] },
) =>
  actor.mutation(api.notify.settings.upsertNotificationSettings, {
    organizationId: orgId,
    quietHoursStartMinute: 22 * 60,
    quietHoursEndMinute: 7 * 60,
    ...args,
  });

const notifs = (
  actor: TestActor,
  orgId: Id<"organizations">,
  extra: {
    status?: "pending" | "sent" | "deadLetter" | "cancelled";
    limit?: number;
  } = {},
) =>
  actor.query(api.notify.queue.listNotifications, {
    organizationId: orgId,
    ...extra,
  });

const myNotifs = (actor: TestActor, orgId: Id<"organizations">) =>
  actor.query(api.notify.queue.listMyNotifications, { organizationId: orgId });

const rems = (ctx: TestSetup, orgId: Id<"organizations">) =>
  ctx.tMaker.query(api.notify.reminders.listReminders, {
    organizationId: orgId,
  });

const setStatus = (
  actor: TestActor,
  orgId: Id<"organizations">,
  bookingId: Id<"bookings">,
  to: "pending" | "approved" | "cancelled",
) =>
  actor.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: orgId,
    bookingId,
    to,
  });

const enqueue = (
  ctx: TestSetup,
  args: {
    organizationId: Id<"organizations">;
    recipientProfileId: Id<"userProfile">;
    channel?: "email" | "inApp";
    aggregateType?: string;
    aggregateId?: string;
    payload: Record<string, string | number | boolean>;
    idempotencyKey: string;
    now: number;
  },
) =>
  ctx.t.mutation(internal.notify.queue.enqueueNotificationInternal, {
    channel: "email",
    templateKey: "booking.created",
    eventType: "booking.created",
    ...args,
  });

const outbox = (ctx: TestSetup, now?: number) =>
  ctx.t.action(
    internal.bookings.outbox.processDomainEvents,
    now === undefined ? {} : { now },
  );

const deliver = (ctx: TestSetup, now: number) =>
  ctx.t.mutation(internal.notify.queue.deliverDueNotifications, { now });

const dispatch = (ctx: TestSetup, now: number) =>
  ctx.t.mutation(internal.notify.reminders.dispatchDueReminders, { now });

const rows = (
  ctx: TestSetup,
  table:
    | "commsConversations"
    | "commsMembers"
    | "commsThreads"
    | "commsMessages"
    | "notifications"
    | "reminders",
) => ctx.t.run(async (c) => (await c.db.query(table).collect()).length);

async function authProfile(
  ctx: TestSetup,
  orgId: Id<"organizations">,
  authUserId: string,
  name: string,
  email: string,
  addMembership = true,
) {
  const profileId = await ctx.t.mutation(
    internal.identity.profiles.upsertProfileFromAuthUser,
    { authUserId, name, email },
  );
  const membershipId = addMembership
    ? await ctx.t.run((c) =>
        c.db.insert("memberships", {
          organizationId: orgId,
          userProfileId: profileId,
          role: "member",
          status: "active",
        }),
      )
    : undefined;
  return { profileId, membershipId };
}

async function resetEvents(ctx: TestSetup, resetNext = false) {
  await ctx.t.run(async (c) => {
    for (const event of await c.db.query("domainEvents").collect()) {
      if (event.eventType === "booking.created") {
        await c.db.patch("domainEvents", event._id, {
          consumedAt: 0,
          ...(resetNext ? { nextAttemptAt: 0 } : {}),
        });
      }
    }
  });
}

async function deadLetter(
  ctx: TestSetup,
  eventId: Id<"domainEvents">,
  startNow: number,
) {
  let now = startNow;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const res = await outbox(ctx, now);
    expect(res.failed).toBe(1);
    expect(res.deadLettered).toBe(0);
    const row = await doc(ctx, "domainEvents", eventId);
    expect(row?.attempts).toBe(attempt);
    expect(row?.consumedAt).toBe(0);
    expect(row?.nextAttemptAt).toBeGreaterThan(now);
    expect(row?.lastError).toMatch(/No handler registered/);
    now = row?.nextAttemptAt ?? now + 1;
  }
  expect(await outbox(ctx, now)).toMatchObject({
    failed: 1,
    deadLettered: 1,
  });
  return now;
}

const remRow = (
  db: DbWriter,
  args: {
    organizationId: Id<"organizations">;
    recipientProfileId: Id<"userProfile">;
    aggregateId: string;
    referenceTime: number;
    offsetMinutesBefore?: number;
    fireAt: number;
    idempotencyKey: string;
    context: string;
    attempts?: number;
  },
) =>
  db.insert("reminders", {
    organizationId: args.organizationId,
    recipientProfileId: args.recipientProfileId,
    aggregateType: "booking",
    aggregateId: args.aggregateId,
    reminderKey: "booking.upcoming",
    referenceTime: args.referenceTime,
    offsetMinutesBefore: args.offsetMinutesBefore ?? 0,
    fireAt: args.fireAt,
    channel: "email",
    status: "scheduled",
    idempotencyKey: args.idempotencyKey,
    context: args.context,
    ...(args.attempts !== undefined ? { attempts: args.attempts } : {}),
  });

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
    const orgId = await setupOrg(ctx, "Phase 4 Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");

    const { conversationId } = await conv(ctx.tMaker, orgId, "Private channel");
    const { threadId } = await thread(
      ctx.tMaker,
      orgId,
      conversationId,
      "General",
    );

    expect(await convs(ctx.tHarley, orgId)).toEqual([]);
    for (const call of [
      () => thread(ctx.tHarley, orgId, conversationId, "Nope"),
      () => threads(ctx.tHarley, orgId, conversationId),
      () => msgs(ctx.tHarley, orgId, threadId),
      () => msg(ctx.tHarley, orgId, conversationId, threadId, "intruder"),
    ]) {
      await fail(call(), /not-a-room-member/);
    }
    await fail(convs(ctx.tAera, orgId), /Not a member of this organization/);

    await msg(ctx.tMaker, orgId, conversationId, threadId, "Welcome");
    await ctx.tMaker.mutation(api.comms.chat.addConversationMember, {
      organizationId: orgId,
      conversationId,
      userProfileId: harleyId,
    });

    const harleyConversations = await convs(ctx.tHarley, orgId);
    expect(harleyConversations).toHaveLength(1);
    expect(harleyConversations[0]).toMatchObject({
      title: "Private channel",
      visibility: "private",
      isMember: true,
      unreadCount: 1,
    });
    expect(
      (await threads(ctx.tHarley, orgId, conversationId))[0]?.unreadCount,
    ).toBe(1);

    const memberView = await ctx.tHarley.query(
      api.comms.chat.listConversationMembers,
      { organizationId: orgId, conversationId },
    );
    const harleyMember = memberView.find((m) => m.userProfileId === harleyId);
    expect(harleyMember?.name).toBe("Harley");
    expect(harleyMember).not.toHaveProperty("email");
    const staffView = await ctx.tMaker.query(
      api.comms.chat.listConversationMembers,
      { organizationId: orgId, conversationId },
    );
    expect(staffView.find((m) => m.userProfileId === harleyId)?.email).toBe(
      "delivered+harley@resend.dev",
    );

    const messages = await msgs(ctx.tHarley, orgId, threadId);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      senderKind: "user",
      senderName: "Maker",
      content: "Welcome",
    });
    for (const hidden of ["email", "organizationId", "idempotencyKey"]) {
      expect(messages[0]).not.toHaveProperty(hidden);
    }

    await read(ctx.tHarley, orgId, threadId);
    expect(
      (await threads(ctx.tHarley, orgId, conversationId))[0]?.unreadCount,
    ).toBe(0);

    const firstSend = await msg(
      ctx.tMaker,
      orgId,
      conversationId,
      threadId,
      "Second",
      "req-1",
    );
    const replaySend = await msg(
      ctx.tMaker,
      orgId,
      conversationId,
      threadId,
      "Second",
      "req-1",
    );
    expect(firstSend.deduplicated).toBe(false);
    expect(replaySend).toMatchObject({
      deduplicated: true,
      messageId: firstSend.messageId,
    });
    expect(
      (await threads(ctx.tHarley, orgId, conversationId))[0]?.unreadCount,
    ).toBe(1);

    await beat(ctx.tHarley, orgId, conversationId);
    const presence = await pres(ctx.tMaker, orgId, conversationId);
    expect(presence).toHaveLength(1);
    expect(presence[0]).toMatchObject({
      userProfileId: harleyId,
      name: "Harley",
    });
    expect(presence[0]).not.toHaveProperty("email");

    const { conversationId: privateTwo } = await conv(
      ctx.tMaker,
      orgId,
      "Maker only",
    );
    await fail(beat(ctx.tHarley, orgId, privateTwo), /not-a-room-member/);
    await fail(
      pres(ctx.tAera, orgId, conversationId),
      /Not a member of this organization/,
    );

    const { conversationId: orgWide } = await conv(
      ctx.tMaker,
      orgId,
      "Announcements",
      { visibility: "org" },
    );
    const orgThread = await thread(ctx.tHarley, orgId, orgWide, "News");
    await msg(ctx.tHarley, orgId, orgWide, orgThread.threadId, "Hello org");
    expect(
      (await convs(ctx.tHarley, orgId)).some((c) => c._id === orgWide),
    ).toBe(true);

    const members = await ctx.tMaker.query(
      api.identity.memberships.listMembers,
      { organizationId: orgId },
    );
    const harleyMembership = members.find((m) => m.userProfileId === harleyId);
    if (!harleyMembership) throw new Error("harley membership missing");
    await ctx.tMaker.mutation(api.identity.memberships.suspendMember, {
      organizationId: orgId,
      membershipId: harleyMembership.membershipId,
    });
    await fail(convs(ctx.tHarley, orgId), /suspended/);
    await ctx.tMaker.mutation(api.identity.memberships.unsuspendMember, {
      organizationId: orgId,
      membershipId: harleyMembership.membershipId,
    });
    await expect(convs(ctx.tHarley, orgId)).resolves.toBeDefined();

    await ctx.t.mutation(internal.identity.profiles.setProfileBanState, {
      profileId: harleyId,
      suspended: true,
      reason: "phase4 test",
    });
    await fail(convs(ctx.tHarley, orgId), /suspended/);
    await ctx.t.mutation(internal.identity.profiles.setProfileBanState, {
      profileId: harleyId,
      suspended: false,
    });
    await flushScheduledFunctions(ctx.t);
  });

  test("comms: sendMessage is rate-limited via authzMutation", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 4 Lab");
    const { conversationId } = await conv(ctx.tMaker, orgId, "Rate limited");
    const { threadId } = await thread(
      ctx.tMaker,
      orgId,
      conversationId,
      "General",
    );
    for (let i = 0; i < 10; i++) {
      await msg(ctx.tMaker, orgId, conversationId, threadId, `message ${i}`);
    }
    await fail(
      msg(ctx.tMaker, orgId, conversationId, threadId, "overflow"),
      /RateLimited/,
    );
  });

  test("notify: templates, quiet hours, idempotency, retry backoff, resend delivery", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 4 Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");

    expect(
      await ctx.tMaker.query(api.notify.settings.getNotificationSettings, {
        organizationId: orgId,
      }),
    ).toMatchObject({
      quietHoursEnabled: false,
      reminderOffsetsMinutes: [60],
    });
    await fail(
      saveSet(ctx.tHarley, orgId, {
        quietHoursEnabled: false,
        reminderOffsetsMinutes: [30],
      }),
      /Forbidden/,
    );
    await fail(
      ctx.tHarley.query(api.notify.templates.listNotificationTemplates, {
        organizationId: orgId,
      }),
      /Forbidden/,
    );

    const saved = await saveSet(ctx.tMaker, orgId, {
      quietHoursEnabled: true,
      reminderOffsetsMinutes: [120, 30],
    });
    expect(saved.reminderOffsetsMinutes).toEqual([30, 120]);

    await ctx.tMaker.mutation(api.notify.templates.upsertNotificationTemplate, {
      organizationId: orgId,
      key: "booking.created",
      channel: "email",
      subjectTemplate: "Custom: {{bookingTitle}}",
      bodyTemplate: "Hi {{participantName}}, your booking is in.",
    });
    const templates = await ctx.tMaker.query(
      api.notify.templates.listNotificationTemplates,
      { organizationId: orgId },
    );
    expect(templates).toHaveLength(1);
    expect(templates[0]).toMatchObject({ key: "booking.created" });

    const quietAt = manila(23, 30);
    const expectedFireAt = applyQuietHoursZoned(quietAt, {
      startMinuteOfDay: 22 * 60,
      endMinuteOfDay: 7 * 60,
      timeZone: "Asia/Manila",
    });

    const enqueued = await enqueue(ctx, {
      organizationId: orgId,
      recipientProfileId: harleyId,
      aggregateType: "booking",
      aggregateId: "b1",
      payload: { bookingTitle: "Laser", participantName: "Harley" },
      idempotencyKey: "quiet-1",
      now: quietAt,
    });
    expect(
      await enqueue(ctx, {
        organizationId: orgId,
        recipientProfileId: harleyId,
        payload: { bookingTitle: "Laser", participantName: "Harley" },
        idempotencyKey: "quiet-1",
        now: quietAt,
      }),
    ).toMatchObject({
      deduplicated: true,
      notificationId: enqueued.notificationId,
    });

    expect(
      await doc(ctx, "notifications", enqueued.notificationId),
    ).toMatchObject({
      subject: "Custom: Laser",
      body: "Hi Harley, your booking is in.",
      status: "pending",
      fireAt: expectedFireAt,
      nextAttemptAt: expectedFireAt,
    });
    expect(expectedFireAt).toBeGreaterThan(quietAt);
    expect(wallPartsAt(expectedFireAt, "Asia/Manila")).toMatchObject({
      hour: 7,
      minute: 0,
    });
    expect(await deliver(ctx, expectedFireAt)).toMatchObject({
      sent: 1,
      retried: 0,
      deadLettered: 0,
    });

    const { profileId: blankProfileId } = await authProfile(
      ctx,
      orgId,
      "blank-user",
      "Blank",
      "",
    );
    const baseNow = expectedFireAt + 1000;
    const blankEnqueue = await enqueue(ctx, {
      organizationId: orgId,
      recipientProfileId: blankProfileId,
      payload: { bookingTitle: "Retry", participantName: "Blank" },
      idempotencyKey: "blank-1",
      now: baseNow,
    });
    expect(await deliver(ctx, baseNow)).toMatchObject({
      processed: 1,
      sent: 0,
      retried: 0,
      deadLettered: 1,
    });
    const afterBlank = await doc(
      ctx,
      "notifications",
      blankEnqueue.notificationId,
    );
    expect(afterBlank).toMatchObject({ status: "deadLetter", attempts: 1 });
    expect(afterBlank?.lastError).toMatch(/email is missing/);

    await ctx.t.run((c) =>
      c.db.patch("userProfile", blankProfileId, {
        email: "delivered+blank@resend.dev",
      }),
    );
    const retryEnqueue = await enqueue(ctx, {
      organizationId: orgId,
      recipientProfileId: blankProfileId,
      payload: { bookingTitle: "Retry", participantName: "Blank" },
      idempotencyKey: "retry-transient-1",
      now: baseNow,
    });
    const transientAdapter = {
      sender: {
        sendEmail: async () => {
          throw Object.assign(new Error("temporary 503"), { status: 503 });
        },
      },
      statusReader: { status: async () => null },
    };
    expect(
      await ctx.t.run((c) =>
        deliverDueNotifications(
          c,
          { now: baseNow },
          { resend: transientAdapter },
        ),
      ),
    ).toMatchObject({ processed: 1, sent: 0, retried: 1, deadLettered: 0 });
    const afterOne = await doc(
      ctx,
      "notifications",
      retryEnqueue.notificationId,
    );
    expect(afterOne).toMatchObject({
      attempts: 1,
      nextAttemptAt: baseNow + 30_000,
    });
    expect(afterOne?.lastError).toMatch(/temporary 503/);

    expect((await deliver(ctx, baseNow + 29_000)).processed).toBe(0);
    expect(
      await ctx.t.run((c) =>
        deliverDueNotifications(
          c,
          { now: baseNow + 30_000 },
          { resend: transientAdapter },
        ),
      ),
    ).toMatchObject({ sent: 0, retried: 1, deadLettered: 0 });
    expect(
      await doc(ctx, "notifications", retryEnqueue.notificationId),
    ).toMatchObject({ attempts: 2, nextAttemptAt: baseNow + 90_000 });

    expect(await deliver(ctx, baseNow + 90_000)).toMatchObject({
      processed: 1,
      sent: 1,
      retried: 0,
      deadLettered: 0,
    });
    expect(
      await doc(ctx, "notifications", retryEnqueue.notificationId),
    ).toMatchObject({ status: "sent", attempts: 3, sentAt: baseNow + 90_000 });

    const deliveries = await ctx.tMaker.query(
      api.notify.queue.listNotificationDeliveries,
      { organizationId: orgId, notificationId: retryEnqueue.notificationId },
    );
    expect(deliveries.map((d) => d.status)).toEqual([
      "failed",
      "failed",
      "sent",
    ]);
    expect(deliveries.every((d) => d.provider === "resend")).toBe(true);
    expect(deliveries[2]?.providerMessageId).toBeTruthy();

    await fail(
      ctx.tHarley.query(api.notify.queue.listNotificationDeliveries, {
        organizationId: orgId,
        notificationId: retryEnqueue.notificationId,
      }),
      /Forbidden/,
    );
    await fail(notifs(ctx.tHarley, orgId), /Forbidden/);
    expect(await notifs(ctx.tMaker, orgId, { status: "sent" })).toHaveLength(2);
    const mine = await myNotifs(ctx.tHarley, orgId);
    expect(mine.some((n) => n.subject === "Custom: Laser")).toBe(true);
    expect(mine[0]).not.toHaveProperty("lastError");
    await fail(myNotifs(ctx.tAera, orgId), /Not a member of this organization/);
  });

  test("outbox consumers: system messages, notifications, reminders, retry idempotency, dead-letter", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 4 Lab");
    const { eventTypeId } = await mkShop(ctx, orgId);
    await saveSet(ctx.tMaker, orgId, {
      quietHoursEnabled: false,
      reminderOffsetsMinutes: [60, 1440],
    });

    const start = nextMonday9am() + 7 * DAY_MS;
    const { seriesId } = await ctx.tMaker.mutation(
      api.events.occurrences.createEventSeries,
      {
        organizationId: orgId,
        eventTypeId,
        firstStartTime: start,
        firstEndTime: start + HOUR_MS,
      },
    );
    const occurrence = (
      await ctx.tMaker.query(api.events.occurrences.listOccurrencesBySeries, {
        organizationId: orgId,
        seriesId,
      })
    )[0];
    if (!occurrence) throw new Error("occurrence missing");

    const { bookingId } = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: orgId,
        kind: "event",
        occurrenceId: occurrence._id,
        title: "Outbox seat",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR_MS }],
      },
    );
    expect(await outbox(ctx)).toMatchObject({ processed: 1, failed: 0 });

    const conversations = await convs(ctx.tHarley, orgId);
    expect(conversations).toHaveLength(1);
    expect(conversations[0]).toMatchObject({
      title: "Booking: Outbox seat",
      kind: "linked",
    });
    const threadList = await threads(
      ctx.tHarley,
      orgId,
      conversations[0]?._id as Id<"commsConversations">,
    );
    expect(threadList).toHaveLength(1);
    const threadId = threadList[0]?._id;
    if (!threadId) throw new Error("thread missing");
    const createdMessages = await msgs(ctx.tHarley, orgId, threadId);
    expect(createdMessages).toHaveLength(1);
    expect(createdMessages[0]).toMatchObject({
      senderKind: "system",
      senderName: "System",
    });
    expect(createdMessages[0]?.content).toMatch(/Booking created/);

    expect(
      (await notifs(ctx.tMaker, orgId)).filter(
        (n) => n.templateKey === "booking.created",
      ),
    ).toHaveLength(1);
    expect((await myNotifs(ctx.tHarley, orgId))[0]?.subject).toBe(
      "Booking received: Outbox seat",
    );
    expect((await deliver(ctx, Date.now() + 1000)).sent).toBe(1);

    const reminders = await rems(ctx, orgId);
    expect(reminders).toHaveLength(2);
    const fireAts = reminders.map((r) => r.fireAt).sort((a, b) => a - b);
    expect(fireAts).toEqual([start - 1440 * 60_000, start - 60 * 60_000]);
    expect(reminders.every((r) => r.status === "scheduled")).toBe(true);

    const firstFireAt = fireAts[0];
    if (firstFireAt === undefined) throw new Error("expected reminder fireAt");
    expect((await dispatch(ctx, firstFireAt - 1)).dispatched).toBe(0);
    expect(await dispatch(ctx, firstFireAt)).toMatchObject({
      dispatched: 1,
      notificationsCreated: 1,
    });
    const afterDispatch = await rems(ctx, orgId);
    expect(afterDispatch.filter((r) => r.status === "dispatched")).toHaveLength(
      1,
    );
    expect(afterDispatch.filter((r) => r.status === "scheduled")).toHaveLength(
      1,
    );
    expect((await deliver(ctx, firstFireAt)).sent).toBe(1);
    expect(
      (await myNotifs(ctx.tHarley, orgId)).some(
        (n) => n.templateKey === "reminder.upcoming",
      ),
    ).toBe(true);

    await resetEvents(ctx);
    expect(await outbox(ctx)).toMatchObject({ processed: 1, failed: 0 });
    expect(await msgs(ctx.tHarley, orgId, threadId)).toHaveLength(1);
    expect(
      (await notifs(ctx.tMaker, orgId)).filter(
        (n) => n.templateKey === "booking.created",
      ),
    ).toHaveLength(1);
    expect(await rems(ctx, orgId)).toHaveLength(2);
    expect((await outbox(ctx)).processed).toBe(0);

    await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
      organizationId: orgId,
      bookingId,
      staffProfileId: ctx.makerId,
    });
    await setStatus(ctx.tMaker, orgId, bookingId, "approved");
    await outbox(ctx);
    const payment = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId: orgId,
        bookingId,
        amountCents: 5000,
        mode: "cash",
        reference: "p4-1",
      },
    );
    await outbox(ctx);
    await ctx.tMaker.mutation(api.bookings.payments.refundPayment, {
      organizationId: orgId,
      paymentId: payment.paymentId,
      amountCents: 2000,
    });
    await outbox(ctx);
    await setStatus(ctx.tMaker, orgId, bookingId, "cancelled");
    await outbox(ctx);

    const contents = (await msgs(ctx.tHarley, orgId, threadId))
      .map((m) => m.content)
      .join("\n");
    for (const pat of [
      /Booking status changed: pending -> approved/,
      /Payment recorded: 5000/,
      /Refund issued: 2000/,
      /Booking status changed: approved -> cancelled/,
      /Booking cancelled/,
    ]) {
      expect(contents).toMatch(pat);
    }

    expect((await notifs(ctx.tMaker, orgId)).map((n) => n.templateKey)).toEqual(
      expect.arrayContaining([
        "booking.statusChanged",
        "payment.recorded",
        "payment.refunded",
        "booking.cancelled",
      ]),
    );
    const remindersAfterCancel = await rems(ctx, orgId);
    expect(remindersAfterCancel.some((r) => r.status === "scheduled")).toBe(
      false,
    );
    expect(
      remindersAfterCancel.filter((r) => r.status === "cancelled"),
    ).toHaveLength(1);

    const deadEventId = await ctx.t.run((c) =>
      c.db.insert("domainEvents", {
        organizationId: orgId,
        aggregateType: "test",
        aggregateId: "dead",
        eventType: "unknown.event",
        payload: "{}",
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
      }),
    );
    await deadLetter(ctx, deadEventId, Date.now() + 1000);
    expect(await doc(ctx, "domainEvents", deadEventId)).toMatchObject({
      attempts: 5,
    });
    const deadRow = await doc(ctx, "domainEvents", deadEventId);
    expect(deadRow?.consumedAt).toBeGreaterThan(0);
    expect(deadRow?.lastError).toMatch(/dead-lettered after 5 attempts/);

    await flushScheduledFunctions(ctx.t);
  });

  test("template strictness: malformed placeholders, HTML escaping, validation, no bookingId leak", async () => {
    for (const [tpl, pat] of [
      ["{{}}", /Malformed/],
      ["{{a-b}}", /Malformed/],
      ["{{ a b }}", /Malformed/],
      ["Hello {{name", /unclosed/],
      ["Hello name}}", /Malformed/],
    ] as const) {
      expect(() => renderTemplate(tpl, { name: "x" })).toThrow(pat);
    }
    expect(renderTemplate("{{name}}", { name: '<b>&"x"\'</b>' })).toBe(
      "&lt;b&gt;&amp;&quot;x&quot;&#39;&lt;/b&gt;",
    );
    const tpl = DEFAULT_NOTIFICATION_TEMPLATES["booking.created"];
    if (!tpl) throw new Error("default template missing");
    expect(tpl.bodyTemplate).not.toMatch(/bookingId/);
    expect(tpl.bodyTemplate).not.toMatch(/Reference:/);

    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 4 Lab");
    for (const [args, pat] of [
      [
        {
          key: "booking.created",
          subjectTemplate: "Leak: {{bookingId}}",
          bodyTemplate: "Hi {{participantName}}",
        },
        /unknown placeholder/,
      ],
      [
        {
          key: "booking.created",
          subjectTemplate: "Ok {{bookingTitle}}",
          bodyTemplate: "Malformed {{a-b}}",
        },
        /Malformed/,
      ],
      [
        { key: "constructor", subjectTemplate: "x", bodyTemplate: "x" },
        /Unknown/,
      ],
      [
        { key: "x".repeat(101), subjectTemplate: "x", bodyTemplate: "x" },
        /1-100/,
      ],
    ] as const) {
      await fail(
        ctx.tMaker.mutation(api.notify.templates.upsertNotificationTemplate, {
          organizationId: orgId,
          channel: "email",
          ...args,
        }),
        pat,
      );
    }
  });

  test("comms hardening: squatting rejection, member gate, read race, own-message unread, archived beat, cleanup", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 4 Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");

    await fail(
      conv(ctx.tMaker, orgId, "Squat booking", {
        linkedType: "booking",
        linkedId: "forged",
      }),
      /system-managed/,
    );
    await fail(
      conv(ctx.tMaker, orgId, "Squat kind", { kind: "linked" }),
      /system/,
    );

    const { conversationId } = await conv(ctx.tMaker, orgId, "Managed channel");
    await ctx.tMaker.mutation(api.comms.chat.addConversationMember, {
      organizationId: orgId,
      conversationId,
      userProfileId: harleyId,
    });

    await fail(
      ctx.tHarley.mutation(api.comms.chat.addConversationMember, {
        organizationId: orgId,
        conversationId,
        userProfileId: ctx.makerId,
      }),
      /Forbidden/,
    );
    await fail(
      ctx.tHarley.mutation(api.comms.chat.removeConversationMember, {
        organizationId: orgId,
        conversationId,
        userProfileId: ctx.makerId,
      }),
      /Forbidden/,
    );

    const { threadId } = await thread(
      ctx.tMaker,
      orgId,
      conversationId,
      "General",
    );
    const unread = async (actor: TestActor) =>
      (await threads(actor, orgId, conversationId))[0]?.unreadCount;

    await msg(ctx.tMaker, orgId, conversationId, threadId, "one");
    expect(await unread(ctx.tMaker)).toBe(0);
    expect(await unread(ctx.tHarley)).toBe(1);

    expect(
      (await read(ctx.tHarley, orgId, threadId, { seenMessageCount: 1 }))
        .lastReadMessageCount,
    ).toBe(1);

    await msg(ctx.tMaker, orgId, conversationId, threadId, "two");
    const readAuditCount = () =>
      ctx.t.run(
        async (c) =>
          (
            await c.db
              .query("auditEvents")
              .withIndex("by_org", (q) => q.eq("organizationId", orgId))
              .collect()
          ).filter((a) => a.action === "thread.read").length,
      );
    const auditBefore = await readAuditCount();
    expect(
      (await read(ctx.tHarley, orgId, threadId, { seenMessageCount: 1 }))
        .lastReadMessageCount,
    ).toBe(1);
    expect(await unread(ctx.tHarley)).toBe(1);
    expect(await readAuditCount()).toBe(auditBefore);

    await read(ctx.tHarley, orgId, threadId, { readUpToCount: 2 });
    expect(await unread(ctx.tHarley)).toBe(0);

    await beat(ctx.tHarley, orgId, conversationId);
    expect(
      (await pres(ctx.tMaker, orgId, conversationId)).some(
        (p) => p.userProfileId === harleyId,
      ),
    ).toBe(true);
    await ctx.tMaker.mutation(api.comms.chat.removeConversationMember, {
      organizationId: orgId,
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

    await ctx.t.run((c) =>
      c.db.patch("commsConversations", conversationId, { archived: true }),
    );
    await fail(beat(ctx.tMaker, orgId, conversationId), /archived/);
  });

  test("notify queue: quiet-hours delivery recheck, inApp no email, offboarded skip", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 4 Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");

    const quietAt = manila(23, 30);
    const quietEnd = applyQuietHoursZoned(quietAt, {
      startMinuteOfDay: 22 * 60,
      endMinuteOfDay: 7 * 60,
      timeZone: "Asia/Manila",
    });

    const enq = await enqueue(ctx, {
      organizationId: orgId,
      recipientProfileId: harleyId,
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
    });
    await saveSet(ctx.tMaker, orgId, {
      quietHoursEnabled: true,
      reminderOffsetsMinutes: [60],
    });
    expect(await deliver(ctx, quietAt)).toMatchObject({
      sent: 0,
      deferred: 1,
    });
    expect(await doc(ctx, "notifications", enq.notificationId)).toMatchObject({
      status: "pending",
      nextAttemptAt: quietEnd,
      attempts: 0,
    });
    expect((await deliver(ctx, quietEnd)).sent).toBe(1);

    const { profileId: blankProfileId } = await authProfile(
      ctx,
      orgId,
      "inapp-blank",
      "Blank",
      "",
    );
    const afterQuiet = quietEnd + 1000;
    const inApp = await enqueue(ctx, {
      organizationId: orgId,
      recipientProfileId: blankProfileId,
      channel: "inApp",
      payload: {
        bookingTitle: "InApp",
        participantName: "Blank",
        totalCents: 100,
        kind: "event",
      },
      idempotencyKey: "inapp-no-email",
      now: afterQuiet,
    });
    expect(await deliver(ctx, afterQuiet)).toMatchObject({
      sent: 1,
      retried: 0,
    });
    expect(
      (await doc(ctx, "notifications", inApp.notificationId))?.status,
    ).toBe("sent");

    const { profileId: offId, membershipId: offMembershipId } =
      await authProfile(
        ctx,
        orgId,
        "offboarded",
        "Offboarded",
        "off@example.com",
      );
    const offNotif = await enqueue(ctx, {
      organizationId: orgId,
      recipientProfileId: offId,
      payload: {
        bookingTitle: "Off",
        participantName: "Offboarded",
        totalCents: 100,
        kind: "event",
      },
      idempotencyKey: "offboarded-1",
      now: afterQuiet,
    });
    if (!offMembershipId) throw new Error("membership missing");
    await ctx.t.run((c) => c.db.delete("memberships", offMembershipId));
    expect(await deliver(ctx, afterQuiet)).toMatchObject({
      sent: 0,
      cancelled: 1,
    });
    const offRow = await doc(ctx, "notifications", offNotif.notificationId);
    expect(offRow?.status).toBe("cancelled");
    expect(offRow?.lastError).toMatch(/active member/);
  });

  test("listNotifications orders across statuses when status omitted; limit validation", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 4 Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const now = Date.now();
    for (const [status, attempts] of [
      ["sent", 1],
      ["pending", 0],
    ] as const) {
      for (let i = 0; i < 3; i++) {
        await insertNotification(ctx, {
          organizationId: orgId,
          recipientProfileId: harleyId,
          subject: `${status}-${i}`,
          body: "x",
          status,
          idempotencyKey: `order-${status}-${i}`,
          fireAt: now,
          nextAttemptAt: now,
          attempts,
          ...(status === "sent" ? { sentAt: now } : {}),
        });
      }
    }
    const latest = await notifs(ctx.tMaker, orgId, { limit: 2 });
    expect(latest.map((n) => n.status)).toEqual(["pending", "pending"]);
    expect(latest.map((n) => n.subject)).toEqual(["pending-2", "pending-1"]);
    const filtered = await notifs(ctx.tMaker, orgId, {
      status: "sent",
      limit: 5,
    });
    expect(filtered).toHaveLength(3);
    expect(filtered.every((n) => n.status === "sent")).toBe(true);

    const limitConv = await conv(ctx.tMaker, orgId, "Limits");
    for (const call of [
      () => notifs(ctx.tMaker, orgId, { limit: 0 }),
      () =>
        ctx.t.mutation(internal.notify.queue.deliverDueNotifications, {
          limit: 201,
        }),
      () =>
        ctx.t.mutation(internal.notify.reminders.dispatchDueReminders, {
          limit: 0,
        }),
      () => threads(ctx.tMaker, orgId, limitConv.conversationId, 0),
    ]) {
      await fail(call(), /limit/);
    }
  });

  test("reminders: poison pill isolation/dead-letter, offboarded cancel, quiet stale skip", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 4 Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const now = Date.now() + 10 * DAY_MS;
    const { profileId: offId } = await authProfile(
      ctx,
      orgId,
      "no-membership",
      "Gone",
      "gone@example.com",
      false,
    );
    const validContext = JSON.stringify({
      bookingTitle: "Valid",
      participantName: "Harley",
      startsAt: new Date(now + HOUR_MS).toISOString(),
    });
    const bookingFor = (
      title: string,
      participantProfileId: Id<"userProfile">,
    ) =>
      insertBooking(ctx.t, {
        organizationId: orgId,
        participantProfileId,
        title,
        status: "approved",
        totalCents: 0,
      });
    const validBooking = await bookingFor("Valid", harleyId);
    const poisonBooking = await bookingFor("Poison", harleyId);
    const offBooking = await bookingFor("Offboarded", offId);
    const ids = await ctx.t.run(async (c) => ({
      valid: await remRow(c.db, {
        organizationId: orgId,
        recipientProfileId: harleyId,
        aggregateId: validBooking,
        referenceTime: now + HOUR_MS,
        fireAt: now,
        idempotencyKey: "valid-rem-1",
        context: validContext,
        attempts: 0,
      }),
      poison: await remRow(c.db, {
        organizationId: orgId,
        recipientProfileId: harleyId,
        aggregateId: poisonBooking,
        referenceTime: now + HOUR_MS,
        fireAt: now,
        idempotencyKey: "poison-rem-1",
        context: "not-json",
        attempts: 0,
      }),
      offboarded: await remRow(c.db, {
        organizationId: orgId,
        recipientProfileId: offId,
        aggregateId: offBooking,
        referenceTime: now + HOUR_MS,
        fireAt: now,
        idempotencyKey: "off-rem-1",
        context: validContext,
      }),
    }));
    expect(await dispatch(ctx, now)).toMatchObject({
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
    expect(rows.poison).toMatchObject({ status: "scheduled", attempts: 1 });
    expect(rows.poison?.lastError).toMatch(/invalid context/);

    for (let i = 2; i <= 5; i++) {
      const before = await doc(ctx, "reminders", ids.poison);
      const retryAt = before?.nextAttemptAt;
      expect(retryAt).toBeTypeOf("number");
      if (retryAt === undefined) throw new Error("missing retry backoff");
      expect(retryAt).toBeGreaterThan(now);
      expect((await dispatch(ctx, retryAt - 1)).failed).toBe(0);
      await dispatch(ctx, retryAt);
      const poisonRow = await doc(ctx, "reminders", ids.poison);
      expect(poisonRow?.attempts).toBe(i);
      if (i < 5) expect(poisonRow?.status).toBe("scheduled");
      else {
        expect(poisonRow?.status).toBe("failed");
        expect(poisonRow?.lastError).toMatch(/failed after 5 attempts/);
      }
    }

    const quietAt = manila(23, 30);
    await saveSet(ctx.tMaker, orgId, {
      quietHoursEnabled: true,
      reminderOffsetsMinutes: [60],
    });
    const staleBookingId = await bookingFor("Stale Quiet", harleyId);
    const staleId = await ctx.t.run((c) =>
      remRow(c.db, {
        organizationId: orgId,
        recipientProfileId: harleyId,
        aggregateId: staleBookingId,
        referenceTime: quietAt + 15 * 60_000,
        fireAt: quietAt,
        idempotencyKey: "stale-quiet-1",
        context: validContext,
        attempts: 0,
      }),
    );
    expect((await dispatch(ctx, quietAt)).cancelled).toBeGreaterThanOrEqual(1);
    const staleRow = await doc(ctx, "reminders", staleId);
    expect(staleRow?.status).toBe("cancelled");
    expect(staleRow?.lastError).toMatch(/Quiet-hours/);
  });

  test("outbox reliability: failure rollback, backoff, prototype keys, trust checks", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 4 Lab");
    const { eventTypeId } = await mkShop(ctx, orgId);
    const start = nextMonday9am() + 8 * DAY_MS;
    await ctx.tMaker.mutation(api.bookings.bookings.createBooking, {
      organizationId: orgId,
      kind: "service_job",
      eventTypeId,
      title: "Rollback seat",
      description: "x",
      lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR_MS }],
    });
    const bookingId = await ctx.t.run(async (c) => {
      const booking = (await c.db.query("bookings").collect()).find(
        (b) => b.title === "Rollback seat",
      );
      if (!booking) throw new Error("booking missing");
      return booking._id;
    });

    const badTemplateId = await ctx.t.run((c) =>
      c.db.insert("notificationTemplates", {
        organizationId: orgId,
        key: "booking.created",
        channel: "email",
        subjectTemplate: "{{unknownVar}}",
        bodyTemplate: "x",
        status: "active",
      }),
    );
    const baseNow = Date.now() + 1000;
    expect(await outbox(ctx, baseNow)).toMatchObject({
      processed: 0,
      failed: 1,
      deadLettered: 0,
      pending: 0,
    });
    for (const table of [
      "commsConversations",
      "commsMembers",
      "commsThreads",
      "commsMessages",
      "notifications",
      "reminders",
    ] as const) {
      expect(await rows(ctx, table)).toBe(0);
    }
    const failedEvent = await ctx.t.run(
      async (c) => (await c.db.query("domainEvents").collect())[0],
    );
    expect(failedEvent).toMatchObject({ attempts: 1, consumedAt: 0 });
    expect(failedEvent?.lastError).toMatch(/unknownVar/);
    expect(failedEvent?.nextAttemptAt).toBeGreaterThan(baseNow);
    const retryAt = failedEvent?.nextAttemptAt ?? baseNow + 1;

    expect(await outbox(ctx, retryAt - 1)).toMatchObject({
      processed: 0,
      failed: 0,
    });

    await ctx.t.run((c) => c.db.delete("notificationTemplates", badTemplateId));
    expect(await outbox(ctx, retryAt)).toMatchObject({
      processed: 1,
      failed: 0,
      pending: 0,
    });
    for (const table of [
      "commsConversations",
      "commsMessages",
      "notifications",
      "reminders",
    ] as const) {
      expect(await rows(ctx, table)).toBe(1);
    }
    expect(
      await ctx.t.run(
        async (c) => (await c.db.query("domainEvents").collect())[0],
      ),
    ).toMatchObject({ attempts: 2, consumedAt: retryAt });

    const protoEventId = await ctx.t.run((c) =>
      c.db.insert("domainEvents", {
        organizationId: orgId,
        aggregateType: "test",
        aggregateId: "proto",
        eventType: "constructor",
        payload: "{}",
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
      }),
    );
    const protoNow = await deadLetter(ctx, protoEventId, baseNow + 10 * DAY_MS);
    expect(await doc(ctx, "domainEvents", protoEventId)).toMatchObject({
      attempts: 5,
      consumedAt: protoNow,
    });
    const deadAudit = await ctx.t.run((c) =>
      c.db
        .query("auditEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", orgId))
        .collect(),
    );
    expect(
      deadAudit.some(
        (a) =>
          a.action === "domainEvent.deadLettered" &&
          a.targetId === protoEventId,
      ),
    ).toBe(true);

    const mismatchEventId = await ctx.t.run((c) =>
      c.db.insert("domainEvents", {
        organizationId: orgId,
        aggregateType: "booking",
        aggregateId: "some-other-id",
        eventType: "booking.created",
        payload: JSON.stringify({ bookingId }),
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
      }),
    );
    expect((await outbox(ctx, protoNow + 10 * DAY_MS)).failed).toBe(1);
    expect(
      (await doc(ctx, "domainEvents", mismatchEventId))?.lastError,
    ).toMatch(/does not match aggregateId/);

    const payment = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId: orgId,
        bookingId,
        amountCents: 5000,
        mode: "cash",
        reference: "trusted-ref",
      },
    );
    const paymentEvent = await ctx.t.run(async (c) => {
      const ev = (await c.db.query("domainEvents").collect()).find(
        (e) => e.eventType === "payment.recorded",
      );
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
    await outbox(ctx, protoNow + 20 * DAY_MS);
    const paymentMessages = await ctx.t.run(async (c) =>
      (await c.db.query("commsMessages").collect()).map((m) => m.content),
    );
    expect(
      paymentMessages.some((m) => m.includes("Payment recorded: 5000")),
    ).toBe(true);
    expect(paymentMessages.some((m) => m.includes("FORGED"))).toBe(false);
    expect(paymentMessages.some((m) => m.includes("999999"))).toBe(false);
    expect(
      (await doc(ctx, "domainEvents", paymentEvent))?.consumedAt,
    ).toBeGreaterThan(0);
  });

  test("outbox: cancellation cancels pending notifications/reminders; reactivation reschedules; deterministic replay", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 4 Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const { eventTypeId } = await mkShop(ctx, orgId);
    await saveSet(ctx.tMaker, orgId, {
      quietHoursEnabled: false,
      reminderOffsetsMinutes: [60, 1440],
    });
    const start = nextMonday9am() + 9 * DAY_MS;
    const { bookingId } = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: orgId,
        kind: "service_job",
        eventTypeId,
        title: "Reactivation job",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR_MS }],
      },
    );
    await outbox(ctx);
    const remindersBefore = await rems(ctx, orgId);
    expect(remindersBefore).toHaveLength(2);
    expect(
      remindersBefore.every(
        (r) => r.status === "scheduled" && r.referenceTime === start,
      ),
    ).toBe(true);

    const convId = await ctx.t.run(async (c) => {
      const existingConv = (
        await c.db.query("commsConversations").collect()
      ).find((x) => x.linkedId === bookingId);
      if (!existingConv) throw new Error("booking conversation missing");
      await c.db.patch("commsConversations", existingConv._id, {
        visibility: "org",
        archived: true,
      });
      await c.db.insert("commsMembers", {
        organizationId: orgId,
        conversationId: existingConv._id,
        userProfileId: ctx.makerId,
      });
      return existingConv._id;
    });

    const loadConvState = () =>
      ctx.t.run(async (c) => ({
        conv: await c.db.get("commsConversations", convId),
        members: await c.db
          .query("commsMembers")
          .withIndex("by_conversation_user", (q) =>
            q.eq("conversationId", convId),
          )
          .collect(),
      }));

    await setStatus(ctx.tMaker, orgId, bookingId, "cancelled");
    await outbox(ctx);
    expect(
      (await notifs(ctx.tMaker, orgId)).find(
        (n) => n.templateKey === "booking.created",
      )?.status,
    ).toBe("cancelled");
    const remindersAfterCancel = await rems(ctx, orgId);
    expect(remindersAfterCancel).toHaveLength(2);
    expect(remindersAfterCancel.every((r) => r.status === "cancelled")).toBe(
      true,
    );
    const repairedAfterCancel = await loadConvState();
    expect(repairedAfterCancel.conv).toMatchObject({
      visibility: "private",
      archived: true,
      kind: "linked",
    });
    expect(repairedAfterCancel.members.map((m) => m.userProfileId)).toEqual([
      harleyId,
    ]);

    await setStatus(ctx.tMaker, orgId, bookingId, "pending");
    await outbox(ctx);
    const remindersAfterReactivate = await rems(ctx, orgId);
    expect(remindersAfterReactivate).toHaveLength(2);
    expect(
      remindersAfterReactivate.every(
        (r) => r.status === "scheduled" && r.referenceTime === start,
      ),
    ).toBe(true);

    await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
      organizationId: orgId,
      bookingId,
      staffProfileId: ctx.makerId,
    });
    await setStatus(ctx.tMaker, orgId, bookingId, "approved");
    await outbox(ctx);
    const repairedAfterAssign = await loadConvState();
    expect(repairedAfterAssign.conv).toMatchObject({
      visibility: "private",
      archived: false,
    });
    expect(
      repairedAfterAssign.members.map((m) => m.userProfileId).sort(),
    ).toEqual([ctx.makerId, harleyId].sort());

    await resetEvents(ctx, true);
    const messagesBeforeReplay = await rows(ctx, "commsMessages");
    expect(await outbox(ctx, start + 5 * DAY_MS)).toMatchObject({
      processed: 1,
      failed: 0,
    });
    expect(await rows(ctx, "commsMessages")).toBe(messagesBeforeReplay);
    expect(await rows(ctx, "reminders")).toBe(2);
  });
});

describe("Phase 4 review regressions: reminder timing boundaries", () => {
  test("stale reminders are cancelled at/after reference time; offset 0 rejected", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 4 Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const now = Date.now() + 10 * DAY_MS;

    await fail(
      saveSet(ctx.tMaker, orgId, {
        quietHoursEnabled: false,
        reminderOffsetsMinutes: [0],
      }),
      /positive integers/,
    );

    const staleId = await ctx.t.run((c) =>
      remRow(c.db, {
        organizationId: orgId,
        recipientProfileId: harleyId,
        aggregateId: "stale-boundary",
        referenceTime: now,
        offsetMinutesBefore: 60,
        fireAt: now - 60 * 60_000,
        idempotencyKey: "stale-boundary-1",
        context: JSON.stringify({
          bookingTitle: "Valid",
          participantName: "Harley",
          startsAt: new Date(now).toISOString(),
        }),
        attempts: 0,
      }),
    );
    const result = await dispatch(ctx, now);
    expect(result.dispatched).toBe(0);
    expect(result.cancelled).toBeGreaterThanOrEqual(1);
    const row = await doc(ctx, "reminders", staleId);
    expect(row?.status).toBe("cancelled");
    expect(row?.lastError).toMatch(/reference time/);
  });
});
