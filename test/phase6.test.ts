import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import { signWebhookPayload, verifyWebhookSignature } from "../shared/webhook";
import {
  flushScheduledFunctions,
  resolveTestSubject,
  setupUsers,
} from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Phase 6 announcements/reporting/webhook fixtures create benign event and
// booking text; text moderation is covered fail-closed in phase7ModerationQueue.
enableUnmoderatedTextForTests();

const HOUR = 3600_000;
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
  role: "member" | "staff" | "admin",
  _accepter:
    | Ctx["tHarley"]
    | Ctx["tAera"]
    | Ctx["tMaker"]
    | ReturnType<Ctx["t"]["withIdentity"]>,
) {
  // Fixture membership: tests in this suite exercise notify/announcement/webhook
  // behavior, not Better Auth invitation acceptance.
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

async function createExtraUser(
  ctx: Ctx,
  userId: string,
  name: string,
  email: string,
) {
  await ctx.t.run((c) =>
    c.db.insert("userProfile", {
      userId,
      name,
      email,
      privileges: [],
      accountStatus: "active",
    }),
  );
  return {
    id: await profileIdBySubject(ctx.t, userId),
    t: ctx.t.withIdentity({ subject: userId, name }),
  };
}

async function setupOrgWithMember(
  ctx: Ctx,
  name = "Phase 6 Lab",
): Promise<Id<"organizations">> {
  const organizationId = await createOrg(ctx, name);
  await inviteMember(
    ctx,
    organizationId,
    "delivered+harley@resend.dev",
    "member",
    ctx.tHarley,
  );
  return organizationId;
}

async function setupPriceBook(
  ctx: Ctx,
  organizationId: Id<"organizations">,
): Promise<{ priceBookId: Id<"priceBooks"> }> {
  const { priceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId, name: "Shop", currency: "PHP" },
  );
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId,
    priceBookId,
    itemId: "ticket",
    kind: "flat",
    amountCents: 10_000,
  });
  return { priceBookId };
}

interface EventOptions {
  slug: string;
  name?: string;
  capacity?: number;
  priceBookId?: Id<"priceBooks">;
  registrationMode?: "open" | "approval";
  firstStart?: number;
}

async function createEvent(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  options: EventOptions,
) {
  const { eventTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: options.name ?? options.slug,
      slug: options.slug,
      description: "Event description",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: options.capacity ?? 5,
      ...(options.priceBookId !== undefined
        ? { priceBookId: options.priceBookId }
        : {}),
      ...(options.registrationMode !== undefined
        ? { registrationMode: options.registrationMode }
        : {}),
    },
  );
  const firstStart = options.firstStart ?? nextMonday9am();
  const { seriesId } = await ctx.tMaker.mutation(
    api.events.occurrences.createEventSeries,
    {
      organizationId,
      eventTypeId,
      firstStartTime: firstStart,
      firstEndTime: firstStart + HOUR,
    },
  );
  const occurrences = await ctx.tMaker.query(
    api.events.occurrences.listOccurrencesBySeries,
    { organizationId, seriesId },
  );
  const occurrence = occurrences[0];
  if (!occurrence) throw new Error("occurrence missing");
  return { eventTypeId, seriesId, occurrence, occurrences };
}

async function auditActions(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
): Promise<Array<{ action: string; details?: string; targetId: string }>> {
  return t.run(async (ctx) => {
    const rows = await ctx.db
      .query("auditEvents")
      .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
      .collect();
    return rows.map((row) => ({
      action: row.action,
      details: row.details,
      targetId: row.targetId,
    }));
  });
}

async function bookingWithTicket(
  actor: Ctx["tHarley"] | Ctx["tMaker"],
  args: {
    organizationId: Id<"organizations">;
    eventTypeId: Id<"eventTypes">;
    title: string;
    occurrenceId?: Id<"occurrences">;
    kind?: "event" | "service_job";
    startsAt?: number;
    endsAt?: number;
  },
) {
  const start = args.startsAt ?? nextMonday9am() + 7 * DAY;
  const end = args.endsAt ?? start + HOUR;
  return actor.mutation(api.bookings.bookings.createBooking, {
    organizationId: args.organizationId,
    kind: args.kind ?? "event",
    eventTypeId: args.eventTypeId,
    ...(args.occurrenceId !== undefined
      ? { occurrenceId: args.occurrenceId }
      : {}),
    title: args.title,
    description: "x",
    lines: [{ itemId: "ticket", startsAt: start, endsAt: end }],
  });
}

describe("Phase 6 announcements + notification preferences", () => {
  test("announcements: staff-only fanout to active seat-holding members, opt-out skip, validation, audit, repeated sends", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx);
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const dana = await createExtraUser(
      ctx,
      "4",
      "Dana",
      "delivered+dana@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+dana@resend.dev",
      "member",
      dana.t,
    );
    const sofia = await createExtraUser(
      ctx,
      "6",
      "Sofia",
      "delivered+sofia@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+sofia@resend.dev",
      "staff",
      sofia.t,
    );
    const eve = await createExtraUser(
      ctx,
      "7",
      "Eve",
      "delivered+eve@resend.dev",
    );

    const { eventTypeId, occurrence } = await createEvent(ctx, organizationId, {
      slug: "announcement-class",
      capacity: 3,
    });

    // Active seat-holding statuses: harley registered, dana confirmed,
    // sofia checkedIn; maker waitlisted (skipped); eve is a non-member row
    // inserted directly (skipped); dana opts out of announcements.
    await ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
      organizationId,
      occurrenceId: occurrence._id,
    });
    const danaReg = await dana.t.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
    await ctx.tMaker.mutation(api.events.registrations.confirmRegistration, {
      organizationId,
      registrationId: danaReg.registrationId,
    });
    const sofiaReg = await sofia.t.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
    await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
      organizationId,
      registrationId: sofiaReg.registrationId,
    });
    const makerReg = await ctx.tMaker.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
    expect(makerReg.status).toBe("waitlisted");
    await dana.t.mutation(api.notify.preferences.setMyNotificationPreferences, {
      organizationId,
      remindersOptOut: false,
      announcementsOptOut: true,
    });
    await ctx.t.run(async (c) => {
      await c.db.insert("registrations", {
        organizationId,
        occurrenceId: occurrence._id,
        eventTypeId,
        participantProfileId: eve.id,
        status: "registered",
      });
    });

    const title = "  Studio <closed> & update  ";
    const message = "  Please read: <b>bring</b> tools & masks.  ";
    const sent = await ctx.tMaker.mutation(
      api.notify.announcements.sendAnnouncement,
      { organizationId, occurrenceId: occurrence._id, title, message },
    );
    expect(sent.recipientCount).toBe(2);

    const notifications = await ctx.t.run(async (c) =>
      c.db
        .query("notifications")
        .withIndex("by_org_status", (q) =>
          q.eq("organizationId", organizationId),
        )
        .collect(),
    );
    expect(notifications).toHaveLength(2);
    const recipients = notifications.map((n) => n.recipientProfileId).sort();
    expect(recipients).toEqual([harleyId, sofia.id].sort());
    for (const notification of notifications) {
      expect(notification).toMatchObject({
        organizationId,
        channel: "email",
        templateKey: "announcement.generic",
        eventType: "announcement",
        aggregateType: "occurrence",
        aggregateId: occurrence._id,
        subject: "Announcement: Studio <closed> & update",
        body: "Please read: &lt;b&gt;bring&lt;/b&gt; tools &amp; masks.",
        status: "pending",
      });
      expect(JSON.parse(notification.payload)).toEqual({
        title: "Studio <closed> & update",
        message: "Please read: <b>bring</b> tools & masks.",
      });
    }
    expect(notifications.some((n) => n.recipientProfileId === dana.id)).toBe(
      false,
    );
    expect(notifications.some((n) => n.recipientProfileId === eve.id)).toBe(
      false,
    );
    expect(
      notifications.some((n) => n.recipientProfileId === ctx.makerId),
    ).toBe(false);

    const announcements = await ctx.t.run(async (c) =>
      c.db.query("commsAnnouncements").collect(),
    );
    expect(announcements).toHaveLength(1);
    expect(announcements[0]).toMatchObject({
      organizationId,
      occurrenceId: occurrence._id,
      sentBy: ctx.makerId,
      title: "Studio <closed> & update",
      message: "Please read: <b>bring</b> tools & masks.",
    });

    const actions = await auditActions(ctx.t, organizationId);
    const sentAudit = actions.find((a) => a.action === "announcement.sent");
    expect(sentAudit?.targetId).toBe(sent.announcementId);
    expect(sentAudit?.details).toMatch(/recipients=2/);

    // Two identical announcements are allowed; each gets a new announcement
    // id and emits new per-recipient notification idempotency keys.
    const repeated = await ctx.tMaker.mutation(
      api.notify.announcements.sendAnnouncement,
      { organizationId, occurrenceId: occurrence._id, title, message },
    );
    expect(repeated.announcementId).not.toBe(sent.announcementId);
    expect(repeated.recipientCount).toBe(2);
    const afterRepeat = await ctx.t.run(async (c) =>
      c.db
        .query("notifications")
        .withIndex("by_org_status", (q) =>
          q.eq("organizationId", organizationId),
        )
        .collect(),
    );
    expect(afterRepeat).toHaveLength(4);
    const keys = new Set(afterRepeat.map((n) => n.idempotencyKey));
    expect(keys.size).toBe(4);

    // Validation.
    for (const [badTitle, badMessage, pattern] of [
      ["   ", "msg", /title/],
      ["x".repeat(201), "msg", /title/],
      ["Title", "   ", /message/],
      ["Title", "x".repeat(4001), /message/],
    ] as const) {
      await expect(
        ctx.tMaker.mutation(api.notify.announcements.sendAnnouncement, {
          organizationId,
          occurrenceId: occurrence._id,
          title: badTitle,
          message: badMessage,
        }),
      ).rejects.toThrow(pattern);
    }

    // Role + org isolation + cancelled occurrence guards.
    await expect(
      ctx.tHarley.mutation(api.notify.announcements.sendAnnouncement, {
        organizationId,
        occurrenceId: occurrence._id,
        title: "Nope",
        message: "Nope",
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tAera.mutation(api.notify.announcements.sendAnnouncement, {
        organizationId,
        occurrenceId: occurrence._id,
        title: "Nope",
        message: "Nope",
      }),
    ).rejects.toThrow(/Not a member/);

    const otherOrg = await createOrg(ctx, "Other Announce Org");
    const other = await createEvent(ctx, otherOrg, { slug: "other-class" });
    await expect(
      ctx.tMaker.mutation(api.notify.announcements.sendAnnouncement, {
        organizationId,
        occurrenceId: other.occurrence._id,
        title: "Cross org",
        message: "Nope",
      }),
    ).rejects.toThrow(/not found in this organization/);

    const cancelled = await createEvent(ctx, organizationId, {
      slug: "cancelled-class",
    });
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId: cancelled.occurrence._id,
    });
    await expect(
      ctx.tMaker.mutation(api.notify.announcements.sendAnnouncement, {
        organizationId,
        occurrenceId: cancelled.occurrence._id,
        title: "Cancelled",
        message: "Nope",
      }),
    ).rejects.toThrow(/Occurrence is cancelled/);

    // Template override validation still recognizes the new key/placeholders.
    await expect(
      ctx.tMaker.mutation(api.notify.templates.upsertNotificationTemplate, {
        organizationId,
        key: "announcement.generic",
        channel: "email",
        subjectTemplate: "{{title}} {{unknown}}",
        bodyTemplate: "{{message}}",
      }),
    ).rejects.toThrow(/unknown placeholder/);
    await ctx.tMaker.mutation(api.notify.templates.upsertNotificationTemplate, {
      organizationId,
      key: "announcement.generic",
      channel: "email",
      subjectTemplate: "News: {{title}}",
      bodyTemplate: "{{message}}",
    });
    const templates = await ctx.tMaker.query(
      api.notify.templates.listNotificationTemplates,
      { organizationId },
    );
    expect(
      templates.some(
        (t) => t.key === "announcement.generic" && t.channel === "email",
      ),
    ).toBe(true);

    await flushScheduledFunctions(ctx.t);
  });

  test("preferences: defaults, upsert, audit, org isolation", async () => {
    const ctx = await setupUsers();
    const orgA = await setupOrgWithMember(ctx, "Prefs A");
    const orgB = await createOrg(ctx, "Prefs B");
    await inviteMember(
      ctx,
      orgB,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );

    const defaultsA = await ctx.tHarley.query(
      api.notify.preferences.getMyNotificationPreferences,
      { organizationId: orgA },
    );
    expect(defaultsA).toEqual({
      remindersOptOut: false,
      announcementsOptOut: false,
    });
    const updated = await ctx.tHarley.mutation(
      api.notify.preferences.setMyNotificationPreferences,
      {
        organizationId: orgA,
        remindersOptOut: true,
        announcementsOptOut: true,
      },
    );
    expect(updated).toEqual({
      remindersOptOut: true,
      announcementsOptOut: true,
    });
    expect(
      await ctx.tHarley.query(
        api.notify.preferences.getMyNotificationPreferences,
        { organizationId: orgA },
      ),
    ).toEqual({ remindersOptOut: true, announcementsOptOut: true });
    // Same user in another org has independent defaults.
    expect(
      await ctx.tHarley.query(
        api.notify.preferences.getMyNotificationPreferences,
        { organizationId: orgB },
      ),
    ).toEqual({ remindersOptOut: false, announcementsOptOut: false });

    // Upsert keeps one row per (org, user).
    await ctx.tHarley.mutation(
      api.notify.preferences.setMyNotificationPreferences,
      {
        organizationId: orgA,
        remindersOptOut: false,
        announcementsOptOut: true,
      },
    );
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const rows = await ctx.t.run(async (c) =>
      c.db
        .query("notificationPreferences")
        .withIndex("by_org_user", (q) =>
          q.eq("organizationId", orgA).eq("userProfileId", harleyId),
        )
        .collect(),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      remindersOptOut: false,
      announcementsOptOut: true,
    });
    const actions = await auditActions(ctx.t, orgA);
    const prefAudits = actions.filter(
      (a) => a.action === "notificationPreferences.updated",
    );
    expect(prefAudits).toHaveLength(2);
    expect(prefAudits[0]?.details).toMatch(
      /remindersOptOut=true announcementsOptOut=true/,
    );
    // Regression: insert branch audit targetId must be the inserted row id
    // (both branches use the preference row id).
    expect(prefAudits[0]?.targetId).toBe(String(rows[0]?._id));
    expect(prefAudits[1]?.targetId).toBe(String(rows[0]?._id));

    await expect(
      ctx.tAera.query(api.notify.preferences.getMyNotificationPreferences, {
        organizationId: orgA,
      }),
    ).rejects.toThrow(/Not a member/);
    await expect(
      ctx.tAera.mutation(api.notify.preferences.setMyNotificationPreferences, {
        organizationId: orgA,
        remindersOptOut: true,
        announcementsOptOut: true,
      }),
    ).rejects.toThrow(/Not a member/);
  });

  test("opt-out enforcement: deliverDueNotifications cancels reminder/announcement; dispatchDueReminders cancels reminder", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx);
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const dana = await createExtraUser(
      ctx,
      "4",
      "Dana",
      "delivered+dana@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+dana@resend.dev",
      "member",
      dana.t,
    );
    await ctx.tHarley.mutation(
      api.notify.preferences.setMyNotificationPreferences,
      {
        organizationId,
        remindersOptOut: true,
        announcementsOptOut: true,
      },
    );

    const now = Date.now() + 3 * DAY;
    const reminderNotif = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      {
        organizationId,
        recipientProfileId: harleyId,
        channel: "email",
        templateKey: "reminder.upcoming",
        eventType: "reminder.due",
        aggregateType: "booking",
        aggregateId: "pref-rem-1",
        payload: {
          bookingTitle: "Class",
          participantName: "Harley",
          startsAt: new Date(now + HOUR).toISOString(),
        },
        idempotencyKey: "phase6-pref-rem",
        now,
      },
    );
    const announcementNotif = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      {
        organizationId,
        recipientProfileId: harleyId,
        channel: "email",
        templateKey: "announcement.generic",
        eventType: "announcement",
        payload: { title: "Hello", message: "World" },
        idempotencyKey: "phase6-pref-ann",
        now,
      },
    );
    const normalNotif = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      {
        organizationId,
        recipientProfileId: harleyId,
        channel: "email",
        templateKey: "booking.created",
        eventType: "booking.created",
        payload: {
          bookingTitle: "Class",
          participantName: "Harley",
          totalCents: 100,
          kind: "event",
        },
        idempotencyKey: "phase6-pref-book",
        now,
      },
    );
    const delivered = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now },
    );
    expect(delivered).toMatchObject({
      processed: 3,
      sent: 1,
      cancelled: 2,
      retried: 0,
      deadLettered: 0,
    });
    const notifRows = await ctx.t.run(async (c) => ({
      reminder: await c.db.get("notifications", reminderNotif.notificationId),
      announcement: await c.db.get(
        "notifications",
        announcementNotif.notificationId,
      ),
      normal: await c.db.get("notifications", normalNotif.notificationId),
    }));
    expect(notifRows.reminder).toMatchObject({
      status: "cancelled",
      lastError: "Recipient opted out",
    });
    expect(notifRows.announcement).toMatchObject({
      status: "cancelled",
      lastError: "Recipient opted out",
    });
    expect(notifRows.normal?.status).toBe("sent");
    const actions = await auditActions(ctx.t, organizationId);
    expect(
      actions.filter((a) => a.action === "notification.cancelledOptOut"),
    ).toHaveLength(2);

    // dispatchDueReminders cancels an opted-out recipient's reminder instead
    // of enqueueing; another recipient's reminder still dispatches.
    const now2 = Date.now() + 4 * DAY;
    const referenceTime = now2 + HOUR;
    const context = JSON.stringify({
      bookingTitle: "Reminder",
      participantName: "Someone",
      startsAt: new Date(referenceTime).toISOString(),
    });
    const reminderIds = await ctx.t.run(async (c) => {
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
      const harleyBookingId = await insertActiveBooking("Harley", harleyId);
      const danaBookingId = await insertActiveBooking("Dana", dana.id);
      const harleyReminder = await c.db.insert("reminders", {
        organizationId,
        recipientProfileId: harleyId,
        aggregateType: "booking",
        aggregateId: harleyBookingId,
        reminderKey: "booking.upcoming",
        referenceTime,
        offsetMinutesBefore: 0,
        fireAt: now2,
        channel: "email",
        status: "scheduled",
        idempotencyKey: "phase6-rem-harley",
        context,
        attempts: 0,
      });
      const danaReminder = await c.db.insert("reminders", {
        organizationId,
        recipientProfileId: dana.id,
        aggregateType: "booking",
        aggregateId: danaBookingId,
        reminderKey: "booking.upcoming",
        referenceTime,
        offsetMinutesBefore: 0,
        fireAt: now2,
        channel: "email",
        status: "scheduled",
        idempotencyKey: "phase6-rem-dana",
        context,
        attempts: 0,
      });
      return { harleyReminder, danaReminder };
    });
    const dispatched = await ctx.t.mutation(
      internal.notify.reminders.dispatchDueReminders,
      { now: now2 },
    );
    expect(dispatched).toMatchObject({
      dispatched: 1,
      notificationsCreated: 1,
      failed: 0,
      cancelled: 1,
    });
    const reminderRows = await ctx.t.run(async (c) => ({
      harley: await c.db.get("reminders", reminderIds.harleyReminder),
      dana: await c.db.get("reminders", reminderIds.danaReminder),
    }));
    expect(reminderRows.harley).toMatchObject({
      status: "cancelled",
      lastError: "Recipient opted out",
    });
    expect(reminderRows.dana?.status).toBe("dispatched");
    const afterDispatch = await auditActions(ctx.t, organizationId);
    expect(
      afterDispatch.some(
        (a) =>
          a.action === "reminder.cancelled" &&
          a.targetId === reminderIds.harleyReminder &&
          a.details === "Recipient opted out",
      ),
    ).toBe(true);
    await flushScheduledFunctions(ctx.t);
  });
});

describe("Phase 6 reporting exports", () => {
  test("analytics summary + bookings/payments CSV exports: staff-only, org isolation, deterministic, formula-safe", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx, "Analytics Lab");
    const dana = await createExtraUser(
      ctx,
      "4",
      "Dana",
      "delivered+dana@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+dana@resend.dev",
      "member",
      dana.t,
    );
    const { priceBookId } = await setupPriceBook(ctx, organizationId);
    const mainEvent = await createEvent(ctx, organizationId, {
      slug: "main-event",
      name: "Main Event",
      capacity: 5,
      priceBookId,
    });
    const cancelledEvent = await createEvent(ctx, organizationId, {
      slug: "cancelled-event",
      name: "Cancelled Event",
      capacity: 5,
      priceBookId,
    });
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId: cancelledEvent.occurrence._id,
    });

    // b1 pending (formula/quotes in title)
    const b1 = await bookingWithTicket(ctx.tHarley, {
      organizationId,
      eventTypeId: mainEvent.eventTypeId,
      title: '=SUM(A1) "quoted", job',
    });
    // b2 approved with recorded payment 6000 + refund 1000
    const b2 = await bookingWithTicket(dana.t, {
      organizationId,
      eventTypeId: mainEvent.eventTypeId,
      title: "Second job",
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: b2.bookingId,
      to: "approved",
    });
    const b2Payment = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: b2.bookingId,
        amountCents: 6000,
        mode: "cash",
        reference: "=1+1,ref",
      },
    );
    await ctx.tMaker.mutation(api.bookings.payments.refundPayment, {
      organizationId,
      paymentId: b2Payment.paymentId,
      amountCents: 1000,
    });
    // b3 paid event booking (also creates harley's occurrence registration)
    const b3 = await bookingWithTicket(ctx.tHarley, {
      organizationId,
      eventTypeId: mainEvent.eventTypeId,
      occurrenceId: mainEvent.occurrence._id,
      startsAt: mainEvent.occurrence.startsAt,
      endsAt: mainEvent.occurrence.endsAt,
      title: "Paid event",
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: b3.bookingId,
      to: "approved",
    });
    const b3Payment = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: b3.bookingId,
        amountCents: 10_000,
        mode: "bank",
        reference: "full-1",
      },
    );
    expect(b3Payment.bookingStatus).toBe("paid");

    // dana registers (registered); maker registers then cancels (not active).
    await dana.t.mutation(api.events.registrations.registerForOccurrence, {
      organizationId,
      occurrenceId: mainEvent.occurrence._id,
    });
    const makerReg = await ctx.tMaker.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: mainEvent.occurrence._id },
    );
    await ctx.tMaker.mutation(api.events.registrations.cancelRegistration, {
      organizationId,
      registrationId: makerReg.registrationId,
    });

    // Feedback event with two checked-in attendees and ratings 5 + 4.
    const feedbackEvent = await createEvent(ctx, organizationId, {
      slug: "feedback-event",
      name: "Feedback Event",
      capacity: 5,
      priceBookId,
    });
    const fbHarley = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: feedbackEvent.occurrence._id },
    );
    const fbDana = await dana.t.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: feedbackEvent.occurrence._id },
    );
    await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
      organizationId,
      registrationId: fbHarley.registrationId,
    });
    await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
      organizationId,
      registrationId: fbDana.registrationId,
    });
    await ctx.tMaker.mutation(api.events.occurrences.completeOccurrence, {
      organizationId,
      occurrenceId: feedbackEvent.occurrence._id,
    });
    await ctx.tHarley.mutation(api.events.feedback.submitFeedback, {
      organizationId,
      occurrenceId: feedbackEvent.occurrence._id,
      rating: 5,
      comment: "Great",
    });
    await dana.t.mutation(api.events.feedback.submitFeedback, {
      organizationId,
      occurrenceId: feedbackEvent.occurrence._id,
      rating: 4,
      comment: "Good",
    });

    const summary = await ctx.tMaker.query(
      api.reporting.exports.getOrgAnalyticsSummary,
      { organizationId },
    );
    expect(summary).toMatchObject({
      bookingsByStatus: {
        pending: 1,
        approved: 1,
        rejected: 0,
        completed: 0,
        cancelled: 0,
        paid: 1,
        claimed: 0,
      },
      totalBookings: 3,
      totalRevenueCents: 15_000,
      recordedPaymentsCents: 16_000,
      refundsCents: 1000,
      upcomingScheduledOccurrences: 1,
      activeRegistrations: 4,
      feedbackCount: 2,
      averageFeedbackRating: 4.5,
      notificationsByStatus: {
        pending: 0,
        sent: 0,
        deadLetter: 0,
        cancelled: 0,
      },
      openPaymentIntents: 0,
      truncated: false,
    });

    await expect(
      ctx.tHarley.query(api.reporting.exports.getOrgAnalyticsSummary, {
        organizationId,
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tAera.query(api.reporting.exports.getOrgAnalyticsSummary, {
        organizationId,
      }),
    ).rejects.toThrow(/Not a member/);

    const otherOrg = await createOrg(ctx, "Other Analytics Org");
    const emptySummary = await ctx.tMaker.query(
      api.reporting.exports.getOrgAnalyticsSummary,
      { organizationId: otherOrg },
    );
    expect(emptySummary).toMatchObject({
      totalBookings: 0,
      totalRevenueCents: 0,
      recordedPaymentsCents: 0,
      refundsCents: 0,
      upcomingScheduledOccurrences: 0,
      activeRegistrations: 0,
      feedbackCount: 0,
      averageFeedbackRating: null,
      openPaymentIntents: 0,
      truncated: false,
    });
    expect(emptySummary.bookingsByStatus).toEqual({
      pending: 0,
      approved: 0,
      rejected: 0,
      completed: 0,
      cancelled: 0,
      paid: 0,
      claimed: 0,
    });

    // Bookings CSV.
    const bookingsCsv = await ctx.tMaker.query(
      api.reporting.exports.exportBookingsCsv,
      { organizationId },
    );
    expect(bookingsCsv.filename).toBe(`bookings-${organizationId}.csv`);
    expect(bookingsCsv.csv.endsWith("\r\n")).toBe(true);
    const bookingLines = bookingsCsv.csv.trimEnd().split("\r\n");
    expect(bookingLines).toHaveLength(4);
    expect(bookingLines[0]).toBe(
      "bookingId,title,kind,status,totalCents,totalPaidCents,participantName,createdAt",
    );
    expect(bookingLines[1]).toMatch(
      new RegExp(
        `^${b1.bookingId},"'=SUM\\(A1\\) ""quoted"", job",event,pending,10000,0,Harley,\\d{4}-\\d{2}-\\d{2}T.*Z$`,
      ),
    );
    expect(bookingLines[2]).toContain(
      `${b2.bookingId},Second job,event,approved,10000,5000,Dana,`,
    );
    expect(bookingLines[3]).toContain(
      `${b3.bookingId},Paid event,event,paid,10000,10000,Harley,`,
    );
    const bookingsCsvAgain = await ctx.tMaker.query(
      api.reporting.exports.exportBookingsCsv,
      { organizationId },
    );
    expect(bookingsCsvAgain.csv).toBe(bookingsCsv.csv);
    await expect(
      ctx.tHarley.query(api.reporting.exports.exportBookingsCsv, {
        organizationId,
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tAera.query(api.reporting.exports.exportBookingsCsv, {
        organizationId,
      }),
    ).rejects.toThrow(/Not a member/);
    const emptyBookingsCsv = await ctx.tMaker.query(
      api.reporting.exports.exportBookingsCsv,
      { organizationId: otherOrg },
    );
    expect(emptyBookingsCsv.csv).toBe(
      "bookingId,title,kind,status,totalCents,totalPaidCents,participantName,createdAt\r\n",
    );

    // Payments CSV.
    const paymentsCsv = await ctx.tMaker.query(
      api.reporting.exports.exportPaymentsCsv,
      { organizationId },
    );
    expect(paymentsCsv.filename).toBe(`payments-${organizationId}.csv`);
    expect(paymentsCsv.csv.endsWith("\r\n")).toBe(true);
    const paymentLines = paymentsCsv.csv.trimEnd().split("\r\n");
    expect(paymentLines).toHaveLength(4);
    expect(paymentLines[0]).toBe(
      "paymentId,bookingId,kind,relatedPaymentId,amountCents,mode,reference,status,recordedBy,createdAt",
    );
    expect(paymentLines[1]).toContain(
      `${b2Payment.paymentId},${b2.bookingId},payment,,6000,cash,"'=1+1,ref",recorded,`,
    );
    // Keyless refunds now get a unique generated reference per call:
    // `refund:<paymentReference>:<priorRefundCount>:<timestamp>`. Assert the
    // CSV row structure, amount, and status, plus the reference prefix and
    // generated suffix format, rather than the exact pre-idempotency string.
    expect(paymentLines[2]).toMatch(
      new RegExp(
        `^[^,]+,${b2.bookingId},refund,${b2Payment.paymentId},1000,cash,"refund:=1\\+1,ref:\\d+:\\d+",recorded,`,
      ),
    );
    expect(paymentLines[3]).toContain(
      `${b3Payment.paymentId},${b3.bookingId},payment,,10000,bank,full-1,recorded,`,
    );
    const paymentsCsvAgain = await ctx.tMaker.query(
      api.reporting.exports.exportPaymentsCsv,
      { organizationId },
    );
    expect(paymentsCsvAgain.csv).toBe(paymentsCsv.csv);
    await expect(
      ctx.tHarley.query(api.reporting.exports.exportPaymentsCsv, {
        organizationId,
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tAera.query(api.reporting.exports.exportPaymentsCsv, {
        organizationId,
      }),
    ).rejects.toThrow(/Not a member/);
    const emptyPaymentsCsv = await ctx.tMaker.query(
      api.reporting.exports.exportPaymentsCsv,
      { organizationId: otherOrg },
    );
    expect(emptyPaymentsCsv.csv).toBe(
      "paymentId,bookingId,kind,relatedPaymentId,amountCents,mode,reference,status,recordedBy,createdAt\r\n",
    );
  });
});

describe("Phase 6 webhooks", () => {
  test("endpoint CRUD: secret returned once, masked/omitted in list, validation, org isolation, audit", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx, "Webhook CRUD Lab");
    const secret = "phase6-webhook-secret-0123456789";

    const created = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId,
        url: " https://Webhook.Example.COM/hook?b=2&a=1 ",
        description: "  alerts  ",
        events: ["payment.recorded", "booking.created"],
        secret,
      },
    );
    expect(created.secret).toBe(secret);
    const listed = await ctx.tMaker.query(
      api.webhooks.endpoints.listWebhookEndpoints,
      { organizationId },
    );
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      _id: created.endpointId,
      url: "https://webhook.example.com/hook?b=2&a=1",
      description: "alerts",
      active: true,
      events: ["booking.created", "payment.recorded"],
    });
    expect(listed[0]).not.toHaveProperty("secret");
    expect(JSON.stringify(listed)).not.toContain(secret);
    expect(typeof listed[0]?.createdAt).toBe("number");

    const generated = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      { organizationId, url: "https://example.org/hook?token=secret123" },
    );
    expect(generated.secret.length).toBeGreaterThanOrEqual(32);
    expect(generated.secret).not.toBe(secret);
    const listedTwo = await ctx.tMaker.query(
      api.webhooks.endpoints.listWebhookEndpoints,
      { organizationId },
    );
    expect(listedTwo).toHaveLength(2);
    const generatedDto = listedTwo.find((e) => e._id === generated.endpointId);
    expect(generatedDto).toMatchObject({
      url: "https://example.org/hook?token=secret123",
      description: null,
      active: true,
      events: ["*"],
    });
    expect(generatedDto).not.toHaveProperty("secret");
    expect(JSON.stringify(listedTwo)).not.toContain(generated.secret);

    const actions = await auditActions(ctx.t, organizationId);
    const createdAudit = actions.find(
      (a) => a.action === "webhookEndpoint.created",
    );
    expect(createdAudit?.targetId).toBe(created.endpointId);
    expect(createdAudit?.details).not.toContain(secret);
    expect(createdAudit?.details).toContain("https://webhook.example.com/hook");
    expect(createdAudit?.details).not.toContain("b=2");

    // Validation.
    const invalidEndpointInputs: Array<{
      args: {
        url: string;
        description?: string;
        events?: string[];
        secret?: string;
      };
      pattern: RegExp;
    }> = [
      { args: { url: "http://example.org/hook" }, pattern: /https/ },
      { args: { url: "ftp://example.org/hook" }, pattern: /https/ },
      {
        args: { url: "https://localhost/hook" },
        pattern: /local or private/,
      },
      {
        args: { url: "https://127.0.0.1/hook" },
        pattern: /local or private/,
      },
      {
        args: { url: "https://169.254.169.254/latest/meta-data/" },
        pattern: /local or private/,
      },
      {
        args: { url: "https://10.0.0.5/hook" },
        pattern: /local or private/,
      },
      {
        args: { url: "https://192.168.1.5/hook" },
        pattern: /local or private/,
      },
      {
        args: { url: "https://[::1]/hook" },
        pattern: /local or private/,
      },
      {
        args: { url: "https://[::ffff:127.0.0.1]/hook" },
        pattern: /local or private/,
      },
      {
        args: { url: "https://user:pass@example.org/hook" },
        pattern: /credentials/,
      },
      {
        args: { url: "https://example.org/\npath" },
        pattern: /control/,
      },
      { args: { url: "not a url" }, pattern: /valid https/ },
      {
        args: { url: `https://example.org/${"a".repeat(2000)}` },
        pattern: /at most/,
      },
      {
        args: {
          url: "https://example.org/x",
          description: "d".repeat(501),
        },
        pattern: /description/,
      },
      {
        args: { url: "https://example.org/x", events: [] },
        pattern: /at least one/,
      },
      {
        args: {
          url: "https://example.org/x",
          events: Array.from({ length: 51 }, (_, i) => `e${i}`),
        },
        pattern: /at most 50/,
      },
      {
        args: { url: "https://example.org/x", events: [""] },
        pattern: /events entries/,
      },
      {
        args: { url: "https://example.org/x", events: ["bad event"] },
        pattern: /event types/,
      },
      {
        args: {
          url: "https://example.org/x",
          events: ["booking.created", "booking.created"],
        },
        pattern: /duplicate webhook event/,
      },
      {
        args: {
          url: "https://example.org/x",
          events: ["*", "booking.created"],
        },
        pattern: /only event type/,
      },
      {
        args: { url: "https://example.org/x", secret: "short" },
        pattern: /32-256/,
      },
      {
        args: { url: "https://example.org/x", secret: "a".repeat(31) },
        pattern: /32-256/,
      },
      {
        args: { url: "https://example.org/x", secret: "x".repeat(257) },
        pattern: /32-256/,
      },
      {
        args: {
          url: "https://example.org/x",
          secret: "ab".repeat(16),
        },
        pattern: /entropy/,
      },
      {
        args: {
          url: "https://example.org/x",
          secret: `bad\nsecret-${"x".repeat(40)}`,
        },
        pattern: /control/,
      },
    ];
    for (const { args, pattern } of invalidEndpointInputs) {
      await expect(
        ctx.tMaker.mutation(api.webhooks.endpoints.createWebhookEndpoint, {
          organizationId,
          ...args,
        }),
      ).rejects.toThrow(pattern);
    }
    expect(
      await ctx.tMaker.query(api.webhooks.endpoints.listWebhookEndpoints, {
        organizationId,
      }),
    ).toHaveLength(2);

    // Update (including clearing description) + audit.
    await ctx.tMaker.mutation(api.webhooks.endpoints.updateWebhookEndpoint, {
      organizationId,
      endpointId: created.endpointId,
      url: "https://hooks.example.org/v2",
      description: "   ",
      active: false,
      events: ["booking.created"],
    });
    const afterUpdate = await ctx.tMaker.query(
      api.webhooks.endpoints.listWebhookEndpoints,
      { organizationId },
    );
    expect(afterUpdate.find((e) => e._id === created.endpointId)).toMatchObject(
      {
        url: "https://hooks.example.org/v2",
        description: null,
        active: false,
        events: ["booking.created"],
      },
    );
    const updatedAudit = (await auditActions(ctx.t, organizationId)).find(
      (a) => a.action === "webhookEndpoint.updated",
    );
    expect(updatedAudit?.details).toBe(
      "changed=url,description,active,events url=https://hooks.example.org/v2 events=booking.created active=false",
    );
    await expect(
      ctx.tMaker.mutation(api.webhooks.endpoints.updateWebhookEndpoint, {
        organizationId,
        endpointId: created.endpointId,
        url: "http://bad.example.org",
      }),
    ).rejects.toThrow(/https/);

    // Secret rotation returns the new secret once, stores it, audits without
    // leaking it, and leaves list responses secret-free.
    const rotated = await ctx.tMaker.mutation(
      api.webhooks.endpoints.rotateWebhookSecret,
      { organizationId, endpointId: created.endpointId },
    );
    expect(rotated.endpointId).toBe(created.endpointId);
    expect(rotated.secret.length).toBeGreaterThanOrEqual(32);
    expect(rotated.secret).not.toBe(secret);
    const rotatedRow = await ctx.t.run((c) =>
      c.db.get("webhookEndpoints", created.endpointId),
    );
    expect(rotatedRow?.secret).toBe(rotated.secret);
    const listedAfterRotate = await ctx.tMaker.query(
      api.webhooks.endpoints.listWebhookEndpoints,
      { organizationId },
    );
    expect(JSON.stringify(listedAfterRotate)).not.toContain(rotated.secret);
    const rotateAudit = (await auditActions(ctx.t, organizationId)).find(
      (a) => a.action === "webhookEndpoint.secretRotated",
    );
    expect(rotateAudit?.targetId).toBe(created.endpointId);
    expect(rotateAudit?.details).not.toContain(rotated.secret);
    expect(rotateAudit?.details).not.toContain(secret);

    // Role + org isolation.
    await expect(
      ctx.tHarley.query(api.webhooks.endpoints.listWebhookEndpoints, {
        organizationId,
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tAera.query(api.webhooks.endpoints.listWebhookEndpoints, {
        organizationId,
      }),
    ).rejects.toThrow(/Not a member/);
    await expect(
      ctx.tHarley.mutation(api.webhooks.endpoints.updateWebhookEndpoint, {
        organizationId,
        endpointId: created.endpointId,
        active: true,
      }),
    ).rejects.toThrow(/insufficient-role/);
    const otherOrg = await createOrg(ctx, "Other Webhook Org");
    await expect(
      ctx.tMaker.mutation(api.webhooks.endpoints.updateWebhookEndpoint, {
        organizationId: otherOrg,
        endpointId: created.endpointId,
        active: true,
      }),
    ).rejects.toThrow(/not found in this organization/);
    await expect(
      ctx.tMaker.mutation(api.webhooks.endpoints.deleteWebhookEndpoint, {
        organizationId: otherOrg,
        endpointId: created.endpointId,
      }),
    ).rejects.toThrow(/not found in this organization/);

    // Delete removes endpoint immediately + schedules batched cascade + audits.
    const deleted = await ctx.tMaker.mutation(
      api.webhooks.endpoints.deleteWebhookEndpoint,
      { organizationId, endpointId: generated.endpointId },
    );
    expect(deleted).toEqual({ deleted: true, cascadeScheduled: true });
    const afterDelete = await ctx.tMaker.query(
      api.webhooks.endpoints.listWebhookEndpoints,
      { organizationId },
    );
    expect(afterDelete.map((e) => e._id)).toEqual([created.endpointId]);
    const deleteAudit = (await auditActions(ctx.t, organizationId)).find(
      (a) => a.action === "webhookEndpoint.deleted",
    );
    expect(deleteAudit?.targetId).toBe(generated.endpointId);
    expect(deleteAudit?.details).not.toContain(generated.secret);
    expect(deleteAudit?.details).not.toContain("token=secret123");
    expect(deleteAudit?.details).toContain("https://example.org/hook");
    await flushScheduledFunctions(ctx.t);
  });

  test("outbox fanout to matching endpoints, dedup on replay, signed delivery action, backoff/deadletter", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx, "Webhook Fanout Lab");
    const { priceBookId } = await setupPriceBook(ctx, organizationId);
    const { eventTypeId } = await createEvent(ctx, organizationId, {
      slug: "fanout-event",
      priceBookId,
    });

    const allEndpoint = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId,
        url: "https://example.org/all",
        events: ["*"],
        secret: "all-secret-0123456789abcdefghijkl",
      },
    );
    const matchEndpoint = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId,
        url: "https://example.org/match",
        events: ["booking.created"],
        secret: "match-secret-0123456789abcdefghijk",
      },
    );
    const otherEndpoint = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId,
        url: "https://example.org/payment",
        events: ["payment.recorded"],
        secret: "payment-secret-0123456789abcdefghij",
      },
    );
    const inactiveEndpoint = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId,
        url: "https://example.org/inactive",
        events: ["*"],
        secret: "inactive-secret-0123456789abcdefgh",
      },
    );
    await ctx.tMaker.mutation(api.webhooks.endpoints.updateWebhookEndpoint, {
      organizationId,
      endpointId: inactiveEndpoint.endpointId,
      active: false,
    });
    const otherOrg = await createOrg(ctx, "Other Fanout Org");
    const otherOrgEndpoint = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId: otherOrg,
        url: "https://example.org/other-org",
        events: ["*"],
        secret: "other-org-secret-0123456789abcdefgh",
      },
    );

    const booking = await bookingWithTicket(ctx.tHarley, {
      organizationId,
      eventTypeId,
      title: "Fanout booking",
    });
    const bookingEvent = await ctx.t.run(async (c) => {
      const events = await c.db
        .query("domainEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
        .collect();
      const event = events.find(
        (e) =>
          e.eventType === "booking.created" &&
          e.aggregateId === booking.bookingId,
      );
      if (!event) throw new Error("booking.created event missing");
      return event;
    });
    const eventNow = Date.now() + 60_000;
    const firstProcess = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      { now: eventNow },
    );
    expect(firstProcess).toMatchObject({ processed: 1, failed: 0 });

    const deliveriesAfterCreate = await ctx.t.run(async (c) =>
      c.db
        .query("webhookDeliveries")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
        .collect(),
    );
    expect(deliveriesAfterCreate).toHaveLength(2);
    expect(deliveriesAfterCreate.map((d) => d.endpointId).sort()).toEqual(
      [allEndpoint.endpointId, matchEndpoint.endpointId].sort(),
    );
    for (const delivery of deliveriesAfterCreate) {
      expect(delivery).toMatchObject({
        organizationId,
        eventId: String(bookingEvent._id),
        eventType: "booking.created",
        payload: bookingEvent.payload,
        status: "pending",
        attempts: 0,
        nextAttemptAt: eventNow,
      });
    }
    expect(
      deliveriesAfterCreate.some(
        (d) => d.endpointId === inactiveEndpoint.endpointId,
      ),
    ).toBe(false);
    expect(
      deliveriesAfterCreate.some(
        (d) => d.endpointId === otherEndpoint.endpointId,
      ),
    ).toBe(false);
    const otherOrgDeliveries = await ctx.t.run(async (c) =>
      c.db
        .query("webhookDeliveries")
        .withIndex("by_org", (q) => q.eq("organizationId", otherOrg))
        .collect(),
    );
    expect(otherOrgDeliveries).toHaveLength(0);

    // Replaying the same domain event dedups deliveries (eventId+endpointId).
    await ctx.t.run(async (c) => {
      await c.db.patch("domainEvents", bookingEvent._id, {
        consumedAt: 0,
        nextAttemptAt: 0,
      });
    });
    const replay = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      { now: eventNow + 1000 },
    );
    expect(replay).toMatchObject({ processed: 1, failed: 0 });
    expect(
      await ctx.t.run(async (c) =>
        c.db
          .query("webhookDeliveries")
          .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
          .collect(),
      ),
    ).toHaveLength(2);

    // Payment event fans out to all + payment endpoint only.
    await ctx.tMaker.mutation(api.bookings.payments.recordPayment, {
      organizationId,
      bookingId: booking.bookingId,
      amountCents: 5000,
      mode: "cash",
      reference: "wh-pay-1",
    });
    const paymentProcess = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      { now: eventNow + 2000 },
    );
    expect(paymentProcess).toMatchObject({ processed: 1, failed: 0 });
    const allDeliveries = await ctx.t.run(async (c) =>
      c.db
        .query("webhookDeliveries")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
        .collect(),
    );
    expect(allDeliveries).toHaveLength(4);
    expect(
      allDeliveries.filter((d) => d.endpointId === allEndpoint.endpointId),
    ).toHaveLength(2);
    expect(
      allDeliveries.filter((d) => d.endpointId === matchEndpoint.endpointId),
    ).toHaveLength(1);
    expect(
      allDeliveries.filter((d) => d.endpointId === otherEndpoint.endpointId),
    ).toHaveLength(1);

    // Staff delivery listing DTO + isolation.
    const listedDeliveries = await ctx.tMaker.query(
      api.webhooks.endpoints.listWebhookDeliveries,
      { organizationId },
    );
    expect(listedDeliveries).toHaveLength(4);
    for (const row of listedDeliveries) {
      expect(row).not.toHaveProperty("payload");
      expect(row).not.toHaveProperty("secret");
    }
    const matchDeliveries = await ctx.tMaker.query(
      api.webhooks.endpoints.listWebhookDeliveries,
      { organizationId, endpointId: matchEndpoint.endpointId },
    );
    expect(matchDeliveries).toHaveLength(1);
    expect(matchDeliveries[0]).toMatchObject({
      endpointId: matchEndpoint.endpointId,
      eventType: "booking.created",
      status: "pending",
    });
    await expect(
      ctx.tMaker.query(api.webhooks.endpoints.listWebhookDeliveries, {
        organizationId,
        endpointId: otherOrgEndpoint.endpointId,
      }),
    ).rejects.toThrow(/not found in this organization/);
    await expect(
      ctx.tHarley.query(api.webhooks.endpoints.listWebhookDeliveries, {
        organizationId,
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tAera.query(api.webhooks.endpoints.listWebhookDeliveries, {
        organizationId,
      }),
    ).rejects.toThrow(/Not a member/);
    await expect(
      ctx.tMaker.query(api.webhooks.endpoints.listWebhookDeliveries, {
        organizationId,
        limit: 0,
      }),
    ).rejects.toThrow(/limit/);

    // Claim mutation ordering/window, lease assignment + limit validation.
    const noDue = await ctx.t.mutation(
      internal.webhooks.delivery.claimDueWebhookDeliveries,
      { limit: 10, now: eventNow - 1 },
    );
    expect(noDue.deliveries).toHaveLength(0);
    const claimed = await ctx.t.mutation(
      internal.webhooks.delivery.claimDueWebhookDeliveries,
      { limit: 10, now: eventNow + 2000 },
    );
    expect(claimed.deliveries).toHaveLength(4);
    expect(claimed.endpoints.map((e) => e._id).sort()).toEqual(
      [
        allEndpoint.endpointId,
        matchEndpoint.endpointId,
        otherEndpoint.endpointId,
      ].sort(),
    );
    expect(
      claimed.endpoints.find((e) => e._id === allEndpoint.endpointId)?.secret,
    ).toBe("all-secret-0123456789abcdefghijkl");
    const due = claimed.deliveries;
    expect(
      due.slice(0, 2).every((d) => d.eventType === "booking.created"),
    ).toBe(true);
    expect(due.slice(2).every((d) => d.eventType === "payment.recorded")).toBe(
      true,
    );
    for (const row of due) {
      expect(row.leaseUntil).toBe(eventNow + 2000 + 60_000 + 10 * 20_000);
    }
    await expect(
      ctx.t.mutation(internal.webhooks.delivery.claimDueWebhookDeliveries, {
        limit: 0,
        now: eventNow,
      }),
    ).rejects.toThrow(/limit/);
    // Releasing the test leases lets the action below claim the booking rows.
    await ctx.t.run(async (c) => {
      for (const row of due) {
        await c.db.patch("webhookDeliveries", row._id, {
          leaseUntil: undefined,
        });
      }
    });

    // Flush any background scheduled tasks from prior setup mutations before
    // intercepting globalThis.fetch so unrelated notification calls don't race.
    await flushScheduledFunctions(ctx.t);

    // Delivery action with a stubbed fetch: verifies signed envelope/headers
    // and records one success + one HTTP 500 failure.
    const originalFetch = globalThis.fetch;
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
      const ok = url.includes("/match");
      return {
        ok,
        status: ok ? 200 : 500,
      } as Response;
    }) as typeof fetch;
    let actionResult: {
      processed: number;
      delivered: number;
      failed: number;
      deadLettered: number;
    };
    try {
      actionResult = await ctx.t.action(
        internal.webhooks.delivery.dispatchDueWebhookDeliveries,
        { limit: 2, now: eventNow },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
    expect(actionResult).toMatchObject({
      processed: 2,
      delivered: 1,
      failed: 1,
      deadLettered: 0,
    });
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      const callSecret = call.url.includes("/match")
        ? "match-secret-0123456789abcdefghijk"
        : "all-secret-0123456789abcdefghijkl";
      expect(call.method).toBe("POST");
      expect(call.redirect).toBe("manual");
      expect(call.signal).toBeInstanceOf(AbortSignal);
      expect(call.headers["content-type"]).toBe("application/json");
      expect(call.headers["x-fablab-event"]).toBe("booking.created");
      const envelope = JSON.parse(call.body) as {
        eventType: string;
        eventId: string;
        deliveryId: string;
        data: unknown;
      };
      expect(envelope).toMatchObject({
        eventType: "booking.created",
        eventId: String(bookingEvent._id),
        data: JSON.parse(bookingEvent.payload),
      });
      expect(envelope.deliveryId).toBeTruthy();
      expect(call.headers["x-fablab-event"]).toBe(envelope.eventType);
      expect(call.headers["x-fablab-event-id"]).toBe(envelope.eventId);
      expect(call.headers["x-fablab-delivery"]).toBe(envelope.deliveryId);
      expect(call.headers["x-fablab-signature"]).toBe(
        signWebhookPayload(callSecret, Math.floor(eventNow / 1000), call.body),
      );
      expect(
        verifyWebhookSignature(
          callSecret,
          call.headers["x-fablab-signature"] as string,
          call.body,
          { nowSeconds: Math.floor(eventNow / 1000) },
        ),
      ).toBe(true);
    }
    const afterAction = await ctx.t.run(async (c) =>
      c.db
        .query("webhookDeliveries")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
        .collect(),
    );
    const allBookingDelivery = afterAction.find(
      (d) =>
        d.endpointId === allEndpoint.endpointId &&
        d.eventType === "booking.created",
    );
    const matchBookingDelivery = afterAction.find(
      (d) =>
        d.endpointId === matchEndpoint.endpointId &&
        d.eventType === "booking.created",
    );
    expect(matchBookingDelivery).toMatchObject({
      status: "delivered",
      attempts: 1,
    });
    expect(matchBookingDelivery?.leaseUntil).toBeUndefined();
    expect(allBookingDelivery).toMatchObject({
      status: "failed",
      attempts: 1,
      lastError: "HTTP 500",
      nextAttemptAt: eventNow + 30_000,
    });
    expect(allBookingDelivery?.leaseUntil).toBeUndefined();

    // Failed delivery not due until its backoff timestamp; payment deliveries
    // remain pending and due.
    if (!allBookingDelivery) throw new Error("failed delivery missing");
    const dueAfterClaim = await ctx.t.mutation(
      internal.webhooks.delivery.claimDueWebhookDeliveries,
      { limit: 10, now: eventNow + 2000 },
    );
    expect(dueAfterClaim.deliveries.map((d) => d.eventType)).toEqual([
      "payment.recorded",
      "payment.recorded",
    ]);
    await ctx.t.run(async (c) => {
      for (const row of dueAfterClaim.deliveries) {
        await c.db.patch("webhookDeliveries", row._id, {
          leaseUntil: undefined,
        });
      }
    });

    // Backoff progression + dead-letter after 5 attempts.
    let failureNow = eventNow + 30_000;
    const failed2 = await ctx.t.mutation(
      internal.webhooks.delivery.recordWebhookDeliveryResult,
      {
        deliveryId: allBookingDelivery._id,
        success: false,
        statusCode: 503,
        error: "Service unavailable",
        now: failureNow,
      },
    );
    expect(failed2).toMatchObject({
      attempt: 2,
      status: "failed",
      deadLettered: false,
    });
    let row = await ctx.t.run((c) =>
      c.db.get("webhookDeliveries", allBookingDelivery._id),
    );
    expect(row?.nextAttemptAt).toBe(failureNow + 60_000);
    failureNow += 60_000;
    const failed3 = await ctx.t.mutation(
      internal.webhooks.delivery.recordWebhookDeliveryResult,
      {
        deliveryId: allBookingDelivery._id,
        success: false,
        error: "Service unavailable",
        now: failureNow,
      },
    );
    expect(failed3).toMatchObject({ attempt: 3, status: "failed" });
    row = await ctx.t.run((c) =>
      c.db.get("webhookDeliveries", allBookingDelivery._id),
    );
    expect(row?.nextAttemptAt).toBe(failureNow + 120_000);
    failureNow += 120_000;
    const failed4 = await ctx.t.mutation(
      internal.webhooks.delivery.recordWebhookDeliveryResult,
      {
        deliveryId: allBookingDelivery._id,
        success: false,
        error: "Service unavailable",
        now: failureNow,
      },
    );
    expect(failed4).toMatchObject({ attempt: 4, status: "failed" });
    row = await ctx.t.run((c) =>
      c.db.get("webhookDeliveries", allBookingDelivery._id),
    );
    expect(row?.nextAttemptAt).toBe(failureNow + 240_000);
    failureNow += 240_000;
    const dead = await ctx.t.mutation(
      internal.webhooks.delivery.recordWebhookDeliveryResult,
      {
        deliveryId: allBookingDelivery._id,
        success: false,
        error: "Service unavailable",
        now: failureNow,
      },
    );
    expect(dead).toMatchObject({
      attempt: 5,
      status: "deadLetter",
      deadLettered: true,
    });
    row = await ctx.t.run((c) =>
      c.db.get("webhookDeliveries", allBookingDelivery._id),
    );
    expect(row).toMatchObject({
      status: "deadLetter",
      attempts: 5,
      nextAttemptAt: failureNow,
    });
    expect(row?.lastError).toMatch(
      /dead-lettered after 5 attempts: Service unavailable/,
    );
    const finalized = await ctx.t.mutation(
      internal.webhooks.delivery.recordWebhookDeliveryResult,
      {
        deliveryId: allBookingDelivery._id,
        success: true,
        now: failureNow + 1,
      },
    );
    expect(finalized).toMatchObject({
      status: "deadLetter",
      finalized: true,
    });
    const audit = await auditActions(ctx.t, organizationId);
    expect(audit.some((a) => a.action === "webhookDelivery.delivered")).toBe(
      true,
    );
    expect(audit.some((a) => a.action === "webhookDelivery.failed")).toBe(true);
    expect(audit.some((a) => a.action === "webhookDelivery.deadLettered")).toBe(
      true,
    );

    // Deleting an endpoint removes it immediately and cascades delivery rows
    // through the scheduled batched internal mutation.
    const deletedAll = await ctx.tMaker.mutation(
      api.webhooks.endpoints.deleteWebhookEndpoint,
      { organizationId, endpointId: allEndpoint.endpointId },
    );
    expect(deletedAll).toEqual({ deleted: true, cascadeScheduled: true });
    expect(
      await ctx.t.run((c) =>
        c.db.get("webhookEndpoints", allEndpoint.endpointId),
      ),
    ).toBeNull();
    await flushScheduledFunctions(ctx.t);
    const afterCascade = await ctx.t.run(async (c) =>
      c.db
        .query("webhookDeliveries")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
        .collect(),
    );
    expect(afterCascade).toHaveLength(2);
    expect(
      afterCascade.some((d) => d.endpointId === allEndpoint.endpointId),
    ).toBe(false);
  });
});

describe("Phase 6 provider payments (payment intents)", () => {
  test("payment intents: create/cancel/settle/fail, caps incl. reservations, idempotency, audit", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx, "Intent Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const dana = await createExtraUser(
      ctx,
      "4",
      "Dana",
      "delivered+dana@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+dana@resend.dev",
      "member",
      dana.t,
    );
    const { priceBookId } = await setupPriceBook(ctx, organizationId);
    const { eventTypeId } = await createEvent(ctx, organizationId, {
      slug: "intent-event",
      priceBookId,
    });

    const booking = await bookingWithTicket(ctx.tHarley, {
      organizationId,
      eventTypeId,
      title: "Intent booking",
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: booking.bookingId,
      to: "approved",
    });

    // Invalid amounts / non-owner member.
    for (const amountCents of [0, -1, 1.5]) {
      await expect(
        ctx.tHarley.mutation(api.bookings.paymentIntents.createPaymentIntent, {
          organizationId,
          bookingId: booking.bookingId,
          amountCents,
          provider: "stub",
        }),
      ).rejects.toThrow(/amountCents|positive|integer/);
    }
    await expect(
      dana.t.mutation(api.bookings.paymentIntents.createPaymentIntent, {
        organizationId,
        bookingId: booking.bookingId,
        amountCents: 1000,
        provider: "stub",
      }),
    ).rejects.toThrow(/insufficient-role/);

    const intentA = await ctx.tHarley.mutation(
      api.bookings.paymentIntents.createPaymentIntent,
      {
        organizationId,
        bookingId: booking.bookingId,
        amountCents: 4000,
        provider: "stub",
      },
    );
    expect(intentA).toMatchObject({
      status: "requiresAction",
      externalRef: `stub:${intentA.intentId}`,
    });
    const intentB = await ctx.tHarley.mutation(
      api.bookings.paymentIntents.createPaymentIntent,
      {
        organizationId,
        bookingId: booking.bookingId,
        amountCents: 6000,
        provider: "manual",
      },
    );
    expect(intentB.externalRef).toBe(`manual:${intentB.intentId}`);
    await expect(
      ctx.tHarley.mutation(api.bookings.paymentIntents.createPaymentIntent, {
        organizationId,
        bookingId: booking.bookingId,
        amountCents: 1,
        provider: "stub",
      }),
    ).rejects.toThrow(/remaining booking balance/);

    await expect(
      dana.t.mutation(api.bookings.paymentIntents.cancelPaymentIntent, {
        organizationId,
        intentId: intentB.intentId,
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tAera.mutation(api.bookings.paymentIntents.cancelPaymentIntent, {
        organizationId,
        intentId: intentB.intentId,
      }),
    ).rejects.toThrow(/Not a member/);
    const cancelledB = await ctx.tHarley.mutation(
      api.bookings.paymentIntents.cancelPaymentIntent,
      { organizationId, intentId: intentB.intentId },
    );
    expect(cancelledB).toEqual({
      intentId: intentB.intentId,
      status: "cancelled",
    });
    await expect(
      ctx.tHarley.mutation(api.bookings.paymentIntents.cancelPaymentIntent, {
        organizationId,
        intentId: intentB.intentId,
      }),
    ).rejects.toThrow(/Cannot cancel payment intent in status cancelled/);

    const intentC = await ctx.tMaker.mutation(
      api.bookings.paymentIntents.createPaymentIntent,
      {
        organizationId,
        bookingId: booking.bookingId,
        amountCents: 6000,
        provider: "manual",
      },
    );
    expect(intentC.status).toBe("requiresAction");
    expect(intentC.externalRef).toBe(`manual:${intentC.intentId}`);

    // Settle A (partial): payment recorded, booking stays approved.
    const settledA = await ctx.t.mutation(
      internal.bookings.paymentIntents.settlePaymentIntent,
      { intentId: intentA.intentId },
    );
    expect(settledA).toMatchObject({
      intentId: intentA.intentId,
      status: "succeeded",
      totalPaidCents: 4000,
      bookingStatus: "approved",
      deduplicated: false,
    });
    const paymentA = await ctx.t.run((c) =>
      c.db.get("payments", settledA.paymentId),
    );
    expect(paymentA).toMatchObject({
      organizationId,
      bookingId: booking.bookingId,
      kind: "payment",
      amountCents: 4000,
      mode: "card",
      reference: intentA.externalRef,
      status: "recorded",
      recordedBy: harleyId,
    });
    const intentARow = await ctx.t.run((c) =>
      c.db.get("paymentIntents", intentA.intentId),
    );
    expect(intentARow).toMatchObject({
      status: "succeeded",
      settledPaymentId: settledA.paymentId,
    });
    expect(intentARow?.expiresAt).toBeGreaterThan(Date.now());
    // Idempotent replay does not double-pay.
    const replayA = await ctx.t.mutation(
      internal.bookings.paymentIntents.settlePaymentIntent,
      { intentId: intentA.intentId },
    );
    expect(replayA).toMatchObject({
      status: "succeeded",
      paymentId: settledA.paymentId,
      totalPaidCents: 4000,
      deduplicated: true,
    });
    expect(
      await ctx.t.run(
        async (c) =>
          (
            await c.db
              .query("payments")
              .withIndex("by_booking", (q) =>
                q.eq("bookingId", booking.bookingId),
              )
              .collect()
          ).length,
      ),
    ).toBe(1);

    // Settle C (remaining 6000) -> booking transitions approved -> paid.
    const settledC = await ctx.t.mutation(
      internal.bookings.paymentIntents.settlePaymentIntent,
      { intentId: intentC.intentId },
    );
    expect(settledC).toMatchObject({
      status: "succeeded",
      totalPaidCents: 10_000,
      bookingStatus: "paid",
    });
    const paymentC = await ctx.t.run((c) =>
      c.db.get("payments", settledC.paymentId),
    );
    expect(paymentC).toMatchObject({
      amountCents: 6000,
      mode: "other",
      reference: intentC.externalRef,
      status: "recorded",
    });
    const bookingRow = await ctx.t.run((c) =>
      c.db.get("bookings", booking.bookingId),
    );
    expect(bookingRow).toMatchObject({
      status: "paid",
      totalPaidCents: 10_000,
    });
    const paymentEvents = await ctx.t.run(async (c) => {
      const events = await c.db
        .query("domainEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
        .collect();
      return events.filter((e) => e.eventType === "payment.recorded");
    });
    expect(paymentEvents).toHaveLength(2);
    expect(JSON.parse(paymentEvents[0]?.payload ?? "{}")).toMatchObject({
      verified: true,
      amountCents: 4000,
    });

    // Paid booking rejects new intents.
    await expect(
      ctx.tHarley.mutation(api.bookings.paymentIntents.createPaymentIntent, {
        organizationId,
        bookingId: booking.bookingId,
        amountCents: 1,
        provider: "stub",
      }),
    ).rejects.toThrow(/cannot receive payments/);

    // Second booking: fail/cancel flows + unverified payment counts toward cap.
    const booking2 = await bookingWithTicket(ctx.tHarley, {
      organizationId,
      eventTypeId,
      title: "Intent booking 2",
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: booking2.bookingId,
      to: "approved",
    });
    const intentD = await ctx.tHarley.mutation(
      api.bookings.paymentIntents.createPaymentIntent,
      {
        organizationId,
        bookingId: booking2.bookingId,
        amountCents: 3000,
        provider: "manual",
      },
    );
    const failedD = await ctx.t.mutation(
      internal.bookings.paymentIntents.failPaymentIntent,
      { intentId: intentD.intentId, reason: "Card declined" },
    );
    expect(failedD).toEqual({
      intentId: intentD.intentId,
      status: "failed",
    });
    const intentDRow = await ctx.t.run((c) =>
      c.db.get("paymentIntents", intentD.intentId),
    );
    expect(intentDRow).toMatchObject({
      status: "failed",
      lastError: "Card declined",
    });
    await expect(
      ctx.t.mutation(internal.bookings.paymentIntents.failPaymentIntent, {
        intentId: intentD.intentId,
      }),
    ).rejects.toThrow(/Cannot fail payment intent in status failed/);
    await expect(
      ctx.t.mutation(internal.bookings.paymentIntents.settlePaymentIntent, {
        intentId: intentD.intentId,
      }),
    ).rejects.toThrow(/Cannot settle payment intent in status failed/);
    await expect(
      ctx.tHarley.mutation(api.bookings.paymentIntents.cancelPaymentIntent, {
        organizationId,
        intentId: intentD.intentId,
      }),
    ).rejects.toThrow(/Cannot cancel payment intent in status failed/);

    const unverified = await ctx.tHarley.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: booking2.bookingId,
        amountCents: 2000,
        mode: "gcash",
        reference: "unverified-1",
      },
    );
    expect(unverified.paymentStatus).toBe("unverified");
    await expect(
      ctx.tHarley.mutation(api.bookings.paymentIntents.createPaymentIntent, {
        organizationId,
        bookingId: booking2.bookingId,
        amountCents: 9000,
        provider: "stub",
      }),
    ).rejects.toThrow(/remaining booking balance/);
    const intentE = await ctx.tHarley.mutation(
      api.bookings.paymentIntents.createPaymentIntent,
      {
        organizationId,
        bookingId: booking2.bookingId,
        amountCents: 8000,
        provider: "stub",
      },
    );
    await expect(
      dana.t.mutation(api.bookings.paymentIntents.cancelPaymentIntent, {
        organizationId,
        intentId: intentE.intentId,
      }),
    ).rejects.toThrow(/insufficient-role/);
    const staffCancelledE = await ctx.tMaker.mutation(
      api.bookings.paymentIntents.cancelPaymentIntent,
      { organizationId, intentId: intentE.intentId },
    );
    expect(staffCancelledE.status).toBe("cancelled");
    const intentF = await ctx.tHarley.mutation(
      api.bookings.paymentIntents.createPaymentIntent,
      {
        organizationId,
        bookingId: booking2.bookingId,
        amountCents: 8000,
        provider: "manual",
      },
    );
    await expect(
      ctx.tMaker.mutation(api.bookings.payments.recordPayment, {
        organizationId,
        bookingId: booking2.bookingId,
        amountCents: 1,
        mode: "cash",
        reference: "too-much",
      }),
    ).rejects.toThrow(/remaining booking balance/);
    await ctx.tHarley.mutation(
      api.bookings.paymentIntents.cancelPaymentIntent,
      { organizationId, intentId: intentF.intentId },
    );
    const fitsNow = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: booking2.bookingId,
        amountCents: 1,
        mode: "cash",
        reference: "fits-now",
      },
    );
    expect(fitsNow).toMatchObject({
      totalPaidCents: 1,
      bookingStatus: "approved",
      paymentStatus: "recorded",
    });

    // Regression: an expired requiresAction intent must not reserve balance
    // forever (lazy expiry unblocks manual payments).
    await ctx.t.run(async (c) => {
      await c.db.insert("paymentIntents", {
        organizationId,
        bookingId: booking2.bookingId,
        provider: "stub",
        amountCents: 10_000,
        status: "requiresAction",
        createdBy: harleyId,
        externalRef: "stub:expired-intent",
        expiresAt: Date.now() - 1_000,
      });
    });
    const afterExpiredIntent = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: booking2.bookingId,
        amountCents: 100,
        mode: "cash",
        reference: "after-expired-intent",
      },
    );
    expect(afterExpiredIntent).toMatchObject({
      paymentStatus: "recorded",
      bookingStatus: "approved",
    });
    expect(afterExpiredIntent.totalPaidCents).toBe(101);

    // Cross-org isolation on intent creation.
    const otherOrg = await createOrg(ctx, "Other Intent Org");
    await expect(
      ctx.tMaker.mutation(api.bookings.paymentIntents.createPaymentIntent, {
        organizationId: otherOrg,
        bookingId: booking2.bookingId,
        amountCents: 1,
        provider: "stub",
      }),
    ).rejects.toThrow(/not found in this organization/);

    const auditRows = await auditActions(ctx.t, organizationId);
    const actions = auditRows.map((a) => a.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        "paymentIntent.created",
        "paymentIntent.cancelled",
        "paymentIntent.settled",
        "paymentIntent.failed",
        "payment.recorded",
      ]),
    );
    expect(
      auditRows.find((a) => a.action === "paymentIntent.settled")?.details,
    ).toMatch(/provider=(manual|stub)/);
    expect(
      auditRows.find((a) => a.action === "paymentIntent.failed")?.details,
    ).toMatch(/Card declined.*provider=manual/);
    await flushScheduledFunctions(ctx.t);
  });
});

describe("Phase 6 authz wrappers and guards", () => {
  test("all new endpoints reject anonymous, non-member, suspended actors; member blocked from staff endpoints", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx, "Authz Phase 6");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const { priceBookId } = await setupPriceBook(ctx, organizationId);
    const { eventTypeId, occurrence } = await createEvent(ctx, organizationId, {
      slug: "authz-event",
      capacity: 5,
      priceBookId,
    });
    const booking = await bookingWithTicket(ctx.tHarley, {
      organizationId,
      eventTypeId,
      occurrenceId: occurrence._id,
      startsAt: occurrence.startsAt,
      endsAt: occurrence.endsAt,
      title: "Authz booking",
    });
    const intent = await ctx.tHarley.mutation(
      api.bookings.paymentIntents.createPaymentIntent,
      {
        organizationId,
        bookingId: booking.bookingId,
        amountCents: 1000,
        provider: "stub",
      },
    );
    const endpoint = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId,
        url: "https://example.org/authz",
        secret: "authz-secret-0123456789abcdefghijkl",
      },
    );

    type Actor = {
      query: Ctx["t"]["query"];
      mutation: Ctx["t"]["mutation"];
    };
    const staffCalls = (actor: Actor) => [
      () =>
        actor.mutation(api.notify.announcements.sendAnnouncement, {
          organizationId,
          occurrenceId: occurrence._id,
          title: "Hi",
          message: "Body",
        }),
      () =>
        actor.query(api.reporting.exports.getOrgAnalyticsSummary, {
          organizationId,
        }),
      () =>
        actor.query(api.reporting.exports.exportBookingsCsv, {
          organizationId,
        }),
      () =>
        actor.query(api.reporting.exports.exportPaymentsCsv, {
          organizationId,
        }),
      () =>
        actor.mutation(api.webhooks.endpoints.createWebhookEndpoint, {
          organizationId,
          url: "https://example.org/new",
          secret: "new-secret-0123456789abcdefghijklmno",
        }),
      () =>
        actor.query(api.webhooks.endpoints.listWebhookEndpoints, {
          organizationId,
        }),
      () =>
        actor.mutation(api.webhooks.endpoints.updateWebhookEndpoint, {
          organizationId,
          endpointId: endpoint.endpointId,
          active: false,
        }),
      () =>
        actor.mutation(api.webhooks.endpoints.rotateWebhookSecret, {
          organizationId,
          endpointId: endpoint.endpointId,
        }),
      () =>
        actor.mutation(api.webhooks.endpoints.deleteWebhookEndpoint, {
          organizationId,
          endpointId: endpoint.endpointId,
        }),
      () =>
        actor.query(api.webhooks.endpoints.listWebhookDeliveries, {
          organizationId,
        }),
    ];
    const memberCalls = (actor: Actor) => [
      () =>
        actor.query(api.notify.preferences.getMyNotificationPreferences, {
          organizationId,
        }),
      () =>
        actor.mutation(api.notify.preferences.setMyNotificationPreferences, {
          organizationId,
          remindersOptOut: true,
          announcementsOptOut: false,
        }),
      () =>
        actor.mutation(api.bookings.paymentIntents.createPaymentIntent, {
          organizationId,
          bookingId: booking.bookingId,
          amountCents: 1000,
          provider: "stub",
        }),
      () =>
        actor.mutation(api.bookings.paymentIntents.cancelPaymentIntent, {
          organizationId,
          intentId: intent.intentId,
        }),
    ];

    for (const call of [...staffCalls(ctx.t), ...memberCalls(ctx.t)]) {
      await expect(call()).rejects.toThrow(/Unauthenticated/);
    }
    for (const call of [...staffCalls(ctx.tAera), ...memberCalls(ctx.tAera)]) {
      await expect(call()).rejects.toThrow(/Not a member/);
    }
    // Members are denied staff-only endpoints (session.manage / staff tier).
    for (const call of staffCalls(ctx.tHarley)) {
      await expect(call()).rejects.toThrow(/insufficient-role/);
    }
    // Suspended actors are rejected before any handler runs.
    await ctx.t.mutation(internal.identity.profiles.setProfileBanState, {
      profileId: harleyId,
      suspended: true,
      reason: "phase6 authz test",
    });
    await ctx.t.mutation(internal.identity.profiles.setProfileBanState, {
      profileId: ctx.makerId,
      suspended: true,
      reason: "phase6 authz test",
    });
    for (const call of staffCalls(ctx.tMaker)) {
      await expect(call()).rejects.toThrow(/suspended/);
    }
    for (const call of memberCalls(ctx.tHarley)) {
      await expect(call()).rejects.toThrow(/suspended/);
    }
  });

  test("webhooks.manage is owner/admin only: staff denied, admin allowed", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx, "Webhook Policy Lab");
    const staff = await createExtraUser(
      ctx,
      "8",
      "Staffer",
      "delivered+staffer@resend.dev",
    );
    const admin = await createExtraUser(
      ctx,
      "9",
      "Admin",
      "delivered+admin@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+staffer@resend.dev",
      "staff",
      staff.t,
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+admin@resend.dev",
      "admin",
      admin.t,
    );
    const endpoint = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId,
        url: "https://example.org/policy-hook",
        secret: "policy-secret-0123456789abcdefghijkl",
      },
    );
    const staffCalls = [
      () =>
        staff.t.query(api.webhooks.endpoints.listWebhookEndpoints, {
          organizationId,
        }),
      () =>
        staff.t.mutation(api.webhooks.endpoints.createWebhookEndpoint, {
          organizationId,
          url: "https://example.org/staffer",
          secret: "staffer-secret-0123456789abcdefghijklm",
        }),
      () =>
        staff.t.mutation(api.webhooks.endpoints.updateWebhookEndpoint, {
          organizationId,
          endpointId: endpoint.endpointId,
          active: false,
        }),
      () =>
        staff.t.mutation(api.webhooks.endpoints.rotateWebhookSecret, {
          organizationId,
          endpointId: endpoint.endpointId,
        }),
      () =>
        staff.t.query(api.webhooks.endpoints.listWebhookDeliveries, {
          organizationId,
        }),
      () =>
        staff.t.mutation(api.webhooks.endpoints.deleteWebhookEndpoint, {
          organizationId,
          endpointId: endpoint.endpointId,
        }),
    ];
    for (const call of staffCalls) {
      await expect(call()).rejects.toThrow(/insufficient-role/);
    }
    // Staff can still send announcements (session.manage) but not manage hooks.
    const adminListed = await admin.t.query(
      api.webhooks.endpoints.listWebhookEndpoints,
      { organizationId },
    );
    expect(adminListed.map((e) => e._id)).toEqual([endpoint.endpointId]);
    const adminRotated = await admin.t.mutation(
      api.webhooks.endpoints.rotateWebhookSecret,
      { organizationId, endpointId: endpoint.endpointId },
    );
    expect(adminRotated.secret.length).toBeGreaterThanOrEqual(32);
    expect(adminRotated.secret).not.toBe(endpoint.secret);
    await flushScheduledFunctions(ctx.t);
  });
});

describe("Phase 6 review regression fixes", () => {
  test("payment replay is idempotent after confirm and auto-paid; conflicting amount/booking throws", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx, "Payment Replay Lab");
    const { priceBookId } = await setupPriceBook(ctx, organizationId);
    const { eventTypeId } = await createEvent(ctx, organizationId, {
      slug: "replay-event",
      priceBookId,
    });

    // Unverified -> staff confirms; replaying the same unverified request is
    // idempotent and returns the recorded payment instead of duplicating.
    const b1 = await bookingWithTicket(ctx.tHarley, {
      organizationId,
      eventTypeId,
      title: "Replay after confirm",
    });
    const first = await ctx.tHarley.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: b1.bookingId,
        amountCents: 4000,
        mode: "gcash",
        reference: "replay-confirm-1",
      },
    );
    expect(first.paymentStatus).toBe("unverified");
    const confirmed = await ctx.tMaker.mutation(
      api.bookings.payments.confirmPayment,
      { organizationId, paymentId: first.paymentId },
    );
    expect(confirmed.totalPaidCents).toBe(4000);
    await expect(
      ctx.tHarley.mutation(api.bookings.payments.recordPayment, {
        organizationId,
        bookingId: b1.bookingId,
        amountCents: 4000,
        mode: "gcash",
        reference: "replay-confirm-1",
      }),
    ).resolves.toMatchObject({
      paymentId: first.paymentId,
      paymentStatus: "recorded",
      deduplicated: true,
    });
    expect(
      await ctx.t.run((c) =>
        c.db
          .query("payments")
          .withIndex("by_booking", (q) => q.eq("bookingId", b1.bookingId))
          .collect(),
      ),
    ).toHaveLength(1);

    // Full payment auto-pays an approved booking; retry after paid still
    // deduplicates instead of hitting the booking-status guard.
    const b2 = await bookingWithTicket(ctx.tHarley, {
      organizationId,
      eventTypeId,
      title: "Replay after paid",
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: b2.bookingId,
      to: "approved",
    });
    const paid = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: b2.bookingId,
        amountCents: 10_000,
        mode: "cash",
        reference: "replay-paid-1",
      },
    );
    expect(paid.bookingStatus).toBe("paid");
    const replayAfterPaid = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: b2.bookingId,
        amountCents: 10_000,
        mode: "cash",
        reference: "replay-paid-1",
      },
    );
    expect(replayAfterPaid).toMatchObject({
      paymentId: paid.paymentId,
      totalPaidCents: 10_000,
      bookingStatus: "paid",
      paymentStatus: "recorded",
      deduplicated: true,
    });
    expect(
      await ctx.t.run((c) =>
        c.db
          .query("payments")
          .withIndex("by_booking", (q) => q.eq("bookingId", b2.bookingId))
          .collect(),
      ),
    ).toHaveLength(1);

    // Conflicting amount or different booking with the same reference throws.
    await expect(
      ctx.tMaker.mutation(api.bookings.payments.recordPayment, {
        organizationId,
        bookingId: b2.bookingId,
        amountCents: 5000,
        mode: "cash",
        reference: "replay-paid-1",
      }),
    ).rejects.toThrow(/Duplicate payment reference/);
    const b3 = await bookingWithTicket(ctx.tHarley, {
      organizationId,
      eventTypeId,
      title: "Replay conflict booking",
    });
    await expect(
      ctx.tMaker.mutation(api.bookings.payments.recordPayment, {
        organizationId,
        bookingId: b3.bookingId,
        amountCents: 10_000,
        mode: "cash",
        reference: "replay-paid-1",
      }),
    ).rejects.toThrow(/Duplicate payment reference/);
    await flushScheduledFunctions(ctx.t);
  });

  test("occurrence cancel and event-type archive cancel queued announcement notifications", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(
      ctx,
      "Occurrence Notify Lab",
    );
    const ev1 = await createEvent(ctx, organizationId, {
      slug: "cancel-ann",
      capacity: 5,
    });
    await ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
      organizationId,
      occurrenceId: ev1.occurrence._id,
    });
    const sent1 = await ctx.tMaker.mutation(
      api.notify.announcements.sendAnnouncement,
      {
        organizationId,
        occurrenceId: ev1.occurrence._id,
        title: "Cancel me",
        message: "Body",
      },
    );
    expect(sent1.recipientCount).toBe(1);
    const notif1 = await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("notifications")
        .withIndex("by_org_aggregate", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("aggregateType", "occurrence")
            .eq("aggregateId", ev1.occurrence._id),
        )
        .collect();
      return rows[0];
    });
    if (!notif1) throw new Error("announcement notification missing");
    expect(notif1.status).toBe("pending");
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId: ev1.occurrence._id,
    });
    const afterCancel = await ctx.t.run((c) =>
      c.db.get("notifications", notif1._id),
    );
    expect(afterCancel).toMatchObject({
      status: "cancelled",
      lastError: "Aggregate cancelled",
    });
    const deliveredAfterCancel = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now: Date.now() + 60_000 },
    );
    expect(deliveredAfterCancel).toMatchObject({ processed: 0, sent: 0 });
    expect(
      await ctx.t.run(
        async (c) =>
          (await c.db.query("notificationDeliveries").collect()).length,
      ),
    ).toBe(0);

    // Archive event type cancels future occurrences' queued notifications too.
    const ev2 = await createEvent(ctx, organizationId, {
      slug: "archive-ann",
      capacity: 5,
    });
    await ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
      organizationId,
      occurrenceId: ev2.occurrence._id,
    });
    const sent2 = await ctx.tMaker.mutation(
      api.notify.announcements.sendAnnouncement,
      {
        organizationId,
        occurrenceId: ev2.occurrence._id,
        title: "Archive me",
        message: "Body",
      },
    );
    expect(sent2.recipientCount).toBe(1);
    const notif2 = await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("notifications")
        .withIndex("by_org_aggregate", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("aggregateType", "occurrence")
            .eq("aggregateId", ev2.occurrence._id),
        )
        .collect();
      return rows[0];
    });
    if (!notif2) throw new Error("archive announcement notification missing");
    expect(notif2.status).toBe("pending");
    await ctx.tMaker.mutation(api.events.eventTypes.archiveEventType, {
      organizationId,
      eventTypeId: ev2.eventTypeId,
    });
    const afterArchive = await ctx.t.run((c) =>
      c.db.get("notifications", notif2._id),
    );
    expect(afterArchive).toMatchObject({
      status: "cancelled",
      lastError: "Aggregate cancelled",
    });
    const deliveredAfterArchive = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now: Date.now() + 60_000 },
    );
    expect(deliveredAfterArchive).toMatchObject({ processed: 0, sent: 0 });
    await flushScheduledFunctions(ctx.t);
  });

  test("outbox failure backoff uses prior attempt counts (30/60/120/240s)", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx, "Outbox Backoff Lab");
    const eventId = await ctx.t.run((c) =>
      c.db.insert("domainEvents", {
        organizationId,
        aggregateType: "test",
        aggregateId: "backoff",
        eventType: "constructor",
        payload: "{}",
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
      }),
    );
    const expectedDelays = [30_000, 60_000, 120_000, 240_000];
    let now = Date.now() + 10 * 60_000;
    for (let attempt = 1; attempt <= 4; attempt++) {
      const result = await ctx.t.action(
        internal.bookings.outbox.processDomainEvents,
        { now },
      );
      expect(result).toMatchObject({ failed: 1, deadLettered: 0 });
      const row = await ctx.t.run((c) => c.db.get("domainEvents", eventId));
      expect(row?.attempts).toBe(attempt);
      const expectedDelay = expectedDelays[attempt - 1] ?? 0;
      expect(expectedDelay).toBeGreaterThan(0);
      expect(row?.nextAttemptAt).toBe(now + expectedDelay);
      now = row?.nextAttemptAt ?? now;
    }
    const dead = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      { now },
    );
    expect(dead).toMatchObject({ failed: 1, deadLettered: 1 });
    const deadRow = await ctx.t.run((c) => c.db.get("domainEvents", eventId));
    expect(deadRow).toMatchObject({ attempts: 5, consumedAt: now });
  });

  test("announcements reject control chars, allow newline/tab, skip suspended members, cap recipients", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(
      ctx,
      "Announcement Bounds Lab",
    );
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const dana = await createExtraUser(
      ctx,
      "11",
      "Dana",
      "delivered+dana-bounds@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+dana-bounds@resend.dev",
      "member",
      dana.t,
    );
    const ev = await createEvent(ctx, organizationId, {
      slug: "ann-bounds",
      capacity: 5,
    });
    await ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
      organizationId,
      occurrenceId: ev.occurrence._id,
    });
    await dana.t.mutation(api.events.registrations.registerForOccurrence, {
      organizationId,
      occurrenceId: ev.occurrence._id,
    });
    await ctx.t.mutation(internal.identity.profiles.setProfileBanState, {
      profileId: dana.id,
      suspended: true,
      reason: "announcement regression test",
    });

    await expect(
      ctx.tMaker.mutation(api.notify.announcements.sendAnnouncement, {
        organizationId,
        occurrenceId: ev.occurrence._id,
        title: "Bad\u0000Title",
        message: "Body",
      }),
    ).rejects.toThrow(/control/);
    await expect(
      ctx.tMaker.mutation(api.notify.announcements.sendAnnouncement, {
        organizationId,
        occurrenceId: ev.occurrence._id,
        title: "Title",
        message: "Line\rBreak",
      }),
    ).rejects.toThrow(/control/);

    const allowedSend = await ctx.tMaker.mutation(
      api.notify.announcements.sendAnnouncement,
      {
        organizationId,
        occurrenceId: ev.occurrence._id,
        title: "Line1\nLine2\tTab",
        message: "Hello\nWorld\tTab",
      },
    );
    expect(allowedSend.recipientCount).toBe(1);
    const notifs = await ctx.t.run((c) =>
      c.db
        .query("notifications")
        .withIndex("by_org_status", (q) =>
          q.eq("organizationId", organizationId),
        )
        .collect(),
    );
    expect(notifs).toHaveLength(1);
    expect(notifs[0]?.recipientProfileId).toBe(harleyId);
    expect(notifs.some((n) => n.recipientProfileId === dana.id)).toBe(false);

    // Cap: >500 seat-holding registrations rejects before writing anything.
    const evCap = await createEvent(ctx, organizationId, {
      slug: "ann-cap",
      capacity: 600,
    });
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 501; i++) {
        await c.db.insert("registrations", {
          organizationId,
          occurrenceId: evCap.occurrence._id,
          eventTypeId: evCap.eventTypeId,
          participantProfileId: harleyId,
          status: "registered",
        });
      }
    });
    await expect(
      ctx.tMaker.mutation(api.notify.announcements.sendAnnouncement, {
        organizationId,
        occurrenceId: evCap.occurrence._id,
        title: "Too many",
        message: "Body",
      }),
    ).rejects.toThrow(/too many recipients for a single announcement/);
    const capAnnouncements = await ctx.t.run((c) =>
      c.db.query("commsAnnouncements").collect(),
    );
    expect(
      capAnnouncements.some((a) => a.occurrenceId === evCap.occurrence._id),
    ).toBe(false);
    await flushScheduledFunctions(ctx.t);
  });

  test("webhook delivery revalidates endpoint URL, rejects redirects, and records timeout errors", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx, "Delivery Safety Lab");
    const { priceBookId } = await setupPriceBook(ctx, organizationId);
    const { eventTypeId } = await createEvent(ctx, organizationId, {
      slug: "delivery-safe",
      priceBookId,
    });
    const endpoint = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId,
        url: "https://example.org/safe",
        events: ["booking.created"],
        secret: "delivery-secret-0123456789abcdefghij",
      },
    );
    await bookingWithTicket(ctx.tHarley, {
      organizationId,
      eventTypeId,
      title: "Safety booking",
    });
    const eventNow = Date.now() + 60_000;
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {
      now: eventNow,
    });
    const delivery = await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("webhookDeliveries")
        .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
        .collect();
      return rows[0];
    });
    if (!delivery) throw new Error("delivery missing");

    const calls: Array<{
      url: string;
      redirect?: RequestRedirect;
      signal?: AbortSignal | null;
    }> = [];
    let scenario: "reject" | "redirect" | "timeout" = "reject";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      calls.push({
        url,
        redirect: init?.redirect,
        signal: init?.signal ?? null,
      });
      if (scenario === "timeout") {
        const error = new Error("The operation was aborted due to timeout");
        error.name = "TimeoutError";
        throw error;
      }
      if (scenario === "redirect") {
        return { ok: false, status: 302 } as Response;
      }
      return { ok: true, status: 200 } as Response;
    }) as typeof fetch;
    try {
      // Corrupted/legacy endpoint URL is re-validated before fetch.
      await ctx.t.run((c) =>
        c.db.patch("webhookEndpoints", endpoint.endpointId, {
          url: "http://127.0.0.1/hook",
        }),
      );
      const invalidResult = await ctx.t.action(
        internal.webhooks.delivery.dispatchDueWebhookDeliveries,
        { limit: 5, now: eventNow },
      );
      expect(invalidResult).toMatchObject({ processed: 1, failed: 1 });
      expect(calls).toHaveLength(0);
      let row = await ctx.t.run((c) =>
        c.db.get("webhookDeliveries", delivery._id),
      );
      expect(row).toMatchObject({ status: "failed", attempts: 1 });
      expect(row?.lastError).toMatch(/Invalid webhook URL/);

      // Redirects are refused even when fetch is mocked (manual redirect).
      await ctx.t.run((c) =>
        c.db.patch("webhookEndpoints", endpoint.endpointId, {
          url: "https://example.org/redirect",
        }),
      );
      await ctx.t.run((c) =>
        c.db.patch("webhookDeliveries", delivery._id, {
          status: "pending",
          attempts: 0,
          nextAttemptAt: eventNow,
          leaseUntil: undefined,
          lastError: undefined,
        }),
      );
      scenario = "redirect";
      const redirectResult = await ctx.t.action(
        internal.webhooks.delivery.dispatchDueWebhookDeliveries,
        { limit: 5, now: eventNow },
      );
      expect(redirectResult).toMatchObject({ processed: 1, failed: 1 });
      expect(calls).toHaveLength(1);
      expect(calls[0]?.redirect).toBe("manual");
      expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
      row = await ctx.t.run((c) => c.db.get("webhookDeliveries", delivery._id));
      expect(row?.lastError).toMatch(/Redirect not allowed \(HTTP 302\)/);

      // Timeout/network errors mark the attempt failed with the error text.
      await ctx.t.run((c) =>
        c.db.patch("webhookDeliveries", delivery._id, {
          status: "pending",
          attempts: 0,
          nextAttemptAt: eventNow,
          leaseUntil: undefined,
          lastError: undefined,
        }),
      );
      scenario = "timeout";
      const timeoutResult = await ctx.t.action(
        internal.webhooks.delivery.dispatchDueWebhookDeliveries,
        { limit: 5, now: eventNow },
      );
      expect(timeoutResult).toMatchObject({ processed: 1, failed: 1 });
      expect(calls).toHaveLength(2);
      expect(calls[1]?.redirect).toBe("manual");
      expect(calls[1]?.signal).toBeInstanceOf(AbortSignal);
      row = await ctx.t.run((c) => c.db.get("webhookDeliveries", delivery._id));
      expect(row?.lastError).toMatch(/timeout/i);
    } finally {
      globalThis.fetch = originalFetch;
    }
    await flushScheduledFunctions(ctx.t);
  });

  test("webhook claims lease rows, enforce fair pending/failed quotas, ignore stale leases, and no-op after endpoint delete", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx, "Lease Lab");
    const endpoint = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId,
        url: "https://example.org/lease",
        events: ["*"],
        secret: "lease-secret-0123456789abcdefghijkl",
      },
    );
    const now = Date.now() + 1_000_000;
    const seeded = await ctx.t.run(async (c) => {
      const pendingIds: Array<Id<"webhookDeliveries">> = [];
      for (let i = 0; i < 2; i++) {
        pendingIds.push(
          await c.db.insert("webhookDeliveries", {
            organizationId,
            endpointId: endpoint.endpointId,
            eventId: `lease-p-${i}`,
            eventType: "booking.created",
            payload: "{}",
            status: "pending",
            attempts: 0,
            nextAttemptAt: now - 20 + i * 10,
          }),
        );
      }
      const failedIds: Array<Id<"webhookDeliveries">> = [];
      for (let i = 0; i < 3; i++) {
        failedIds.push(
          await c.db.insert("webhookDeliveries", {
            organizationId,
            endpointId: endpoint.endpointId,
            eventId: `lease-f-${i}`,
            eventType: "booking.created",
            payload: "{}",
            status: "failed",
            attempts: 1,
            nextAttemptAt: now - 300 + i * 100,
          }),
        );
      }
      const leasedId = await c.db.insert("webhookDeliveries", {
        organizationId,
        endpointId: endpoint.endpointId,
        eventId: "lease-active",
        eventType: "booking.created",
        payload: "{}",
        status: "pending",
        attempts: 0,
        nextAttemptAt: now - 5,
        leaseUntil: now + 5000,
      });
      return { pendingIds, failedIds, leasedId };
    });

    // Fair quota: 2 pending + 2 failed rather than 4 oldest failed rows.
    const claimed = await ctx.t.mutation(
      internal.webhooks.delivery.claimDueWebhookDeliveries,
      { limit: 4, now },
    );
    expect(claimed.deliveries).toHaveLength(4);
    const claimedIds = claimed.deliveries.map((d) => d._id);
    expect(seeded.pendingIds.every((id) => claimedIds.includes(id))).toBe(true);
    expect(
      seeded.failedIds.filter((id) => claimedIds.includes(id)),
    ).toHaveLength(2);
    expect(claimedIds).not.toContain(seeded.leasedId);
    for (const row of claimed.deliveries) {
      expect(row.leaseUntil).toBe(now + 140_000);
    }
    expect(
      claimed.endpoints.find((e) => e._id === endpoint.endpointId)?.secret,
    ).toBe("lease-secret-0123456789abcdefghijkl");

    const secondClaim = await ctx.t.mutation(
      internal.webhooks.delivery.claimDueWebhookDeliveries,
      { limit: 10, now },
    );
    expect(secondClaim.deliveries.map((d) => d._id)).toEqual([
      seeded.failedIds[2],
    ]);

    // After lease expiry all rows are eligible again.
    const expiredAt = now + 260_000;
    const expiredClaim = await ctx.t.mutation(
      internal.webhooks.delivery.claimDueWebhookDeliveries,
      { limit: 10, now: expiredAt },
    );
    expect(expiredClaim.deliveries).toHaveLength(6);
    const expiredLeaseUntil = expiredAt + 260_000;
    for (const row of expiredClaim.deliveries) {
      expect(row.leaseUntil).toBe(expiredLeaseUntil);
    }

    const firstClaimed = claimed.deliveries.find((d) =>
      seeded.pendingIds.includes(d._id),
    );
    if (!firstClaimed) throw new Error("claimed pending delivery missing");
    // Stale token from the first claim no longer matches the current lease.
    const stale = await ctx.t.mutation(
      internal.webhooks.delivery.recordWebhookDeliveryResult,
      {
        deliveryId: firstClaimed._id,
        success: true,
        now: expiredAt,
        leaseToken: firstClaimed.leaseUntil,
      },
    );
    expect(stale).toMatchObject({ stale: true, finalized: false });
    let row = await ctx.t.run((c) =>
      c.db.get("webhookDeliveries", firstClaimed._id),
    );
    expect(row).toMatchObject({
      status: "pending",
      attempts: 0,
      leaseUntil: expiredLeaseUntil,
    });
    // Omitting the token while a future lease exists is also a stale no-op.
    const noToken = await ctx.t.mutation(
      internal.webhooks.delivery.recordWebhookDeliveryResult,
      {
        deliveryId: firstClaimed._id,
        success: true,
        now: expiredAt,
      },
    );
    expect(noToken).toMatchObject({ stale: true });
    const success = await ctx.t.mutation(
      internal.webhooks.delivery.recordWebhookDeliveryResult,
      {
        deliveryId: firstClaimed._id,
        success: true,
        now: expiredAt,
        leaseToken: expiredLeaseUntil,
      },
    );
    expect(success).toMatchObject({
      stale: false,
      status: "delivered",
      attempt: 1,
      finalized: false,
    });
    row = await ctx.t.run((c) =>
      c.db.get("webhookDeliveries", firstClaimed._id),
    );
    expect(row).toMatchObject({ status: "delivered", attempts: 1 });
    expect(row?.leaseUntil).toBeUndefined();

    // Endpoint delete cascade race: row missing => record returns null no-op.
    const pendingAfterDelete = claimed.deliveries[2];
    if (!pendingAfterDelete) throw new Error("claimed delivery missing");
    await ctx.tMaker.mutation(api.webhooks.endpoints.deleteWebhookEndpoint, {
      organizationId,
      endpointId: endpoint.endpointId,
    });
    await flushScheduledFunctions(ctx.t);
    expect(
      await ctx.t.run((c) =>
        c.db.get("webhookDeliveries", pendingAfterDelete._id),
      ),
    ).toBeNull();
    const missing = await ctx.t.mutation(
      internal.webhooks.delivery.recordWebhookDeliveryResult,
      {
        deliveryId: pendingAfterDelete._id,
        success: true,
        now: expiredAt,
        leaseToken: expiredLeaseUntil,
      },
    );
    expect(missing).toBeNull();
  });

  test("webhook endpoint delete cascades >100 deliveries via scheduled batches", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx, "Batch Delete Lab");
    const endpoint = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId,
        url: "https://example.org/batch",
        events: ["*"],
        secret: "batch-secret-0123456789abcdefghijkl",
      },
    );
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 150; i++) {
        await c.db.insert("webhookDeliveries", {
          organizationId,
          endpointId: endpoint.endpointId,
          eventId: `batch-${i}`,
          eventType: "booking.created",
          payload: "{}",
          status: "pending",
          attempts: 0,
          nextAttemptAt: 0,
        });
      }
    });
    const deleted = await ctx.tMaker.mutation(
      api.webhooks.endpoints.deleteWebhookEndpoint,
      { organizationId, endpointId: endpoint.endpointId },
    );
    expect(deleted).toEqual({ deleted: true, cascadeScheduled: true });
    expect(
      await ctx.t.run((c) => c.db.get("webhookEndpoints", endpoint.endpointId)),
    ).toBeNull();
    const queryRemaining = () =>
      ctx.t.run((c) =>
        c.db
          .query("webhookDeliveries")
          .withIndex("by_endpoint", (q) =>
            q.eq("endpointId", endpoint.endpointId),
          )
          .collect(),
      );
    // First batch has not run yet in convex-test until timers flush.
    expect((await queryRemaining()).length).toBe(150);
    await flushScheduledFunctions(ctx.t);
    expect((await queryRemaining()).length).toBe(0);
  });

  test("fully-paid pending event booking auto-transitions to paid on approval", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(
      ctx,
      "Auto Paid Approval Lab",
    );
    const { priceBookId } = await setupPriceBook(ctx, organizationId);
    const { eventTypeId } = await createEvent(ctx, organizationId, {
      slug: "prepaid-event",
      priceBookId,
    });
    const booking = await bookingWithTicket(ctx.tHarley, {
      organizationId,
      eventTypeId,
      title: "Prepaid booking",
    });
    const prepaid = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: booking.bookingId,
        amountCents: 10_000,
        mode: "cash",
        reference: "prepaid-1",
      },
    );
    expect(prepaid).toMatchObject({
      totalPaidCents: 10_000,
      bookingStatus: "pending",
      paymentStatus: "recorded",
    });
    const approved = await ctx.tMaker.mutation(
      api.bookings.bookings.transitionBookingStatus,
      { organizationId, bookingId: booking.bookingId, to: "approved" },
    );
    expect(approved).toMatchObject({ from: "pending", to: "paid" });
    const bookingRow = await ctx.t.run((c) =>
      c.db.get("bookings", booking.bookingId),
    );
    expect(bookingRow).toMatchObject({
      status: "paid",
      totalPaidCents: 10_000,
    });
    await flushScheduledFunctions(ctx.t);
  });

  test("setMyNotificationPreferences is rate limited", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx, "Rate Limit Lab");
    for (let i = 0; i < 10; i++) {
      await ctx.tHarley.mutation(
        api.notify.preferences.setMyNotificationPreferences,
        {
          organizationId,
          remindersOptOut: i % 2 === 0,
          announcementsOptOut: false,
        },
      );
    }
    await expect(
      ctx.tHarley.mutation(
        api.notify.preferences.setMyNotificationPreferences,
        {
          organizationId,
          remindersOptOut: true,
          announcementsOptOut: true,
        },
      ),
    ).rejects.toThrow(/rate|too many|limit/i);
    await flushScheduledFunctions(ctx.t);
  });
});
