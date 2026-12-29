import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  buildNotificationEmailHtml,
  DEFAULT_NOTIFICATION_TEMPLATES,
  escapeHtml,
  extractTemplatePlaceholders,
  normalizeRecipientEmail,
  renderNotificationSubject,
  renderTemplate,
  renderTemplateText,
  sanitizeHeaderText,
  TEMPLATE_VARIABLES,
  unescapeHtml,
} from "../convex/notify/templateData";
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

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function createOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function setupOrg(ctx: Ctx, name = "Notify Gap Lab") {
  const organizationId = await createOrg(ctx, name);
  await ctx.t.run(async (c) => {
    const profiles = await c.db.query("userProfile").collect();
    const harley = profiles.find(
      (p) => p.email.trim().toLowerCase() === "delivered+harley@resend.dev",
    );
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

describe("Phase 7.2 notify resend + template gaps", () => {
  test("resend success/inApp providers and permanent invalid-address dead-letter", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx);

    const now = Date.now() + 1000;
    const emailQueued = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      {
        organizationId,
        recipientProfileId: ctx.makerId,
        channel: "email",
        templateKey: "booking.created",
        eventType: "booking.created",
        aggregateType: "booking",
        aggregateId: "b1",
        payload: {
          bookingTitle: "Resend OK",
          participantName: "Maker",
          totalCents: 1000,
          kind: "event",
        },
        idempotencyKey: "resend-ok-1",
        now,
      },
    );
    const delivered = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now },
    );
    expect(delivered).toMatchObject({
      processed: 1,
      sent: 1,
      retried: 0,
      deadLettered: 0,
    });
    const sentRow = await ctx.t.run((c) =>
      c.db.get("notifications", emailQueued.notificationId),
    );
    expect(sentRow).toMatchObject({
      status: "sent",
      attempts: 1,
      sentAt: now,
    });
    const emailDeliveries = await ctx.tMaker.query(
      api.notify.queue.listNotificationDeliveries,
      { organizationId, notificationId: emailQueued.notificationId },
    );
    expect(emailDeliveries).toHaveLength(1);
    expect(emailDeliveries[0]).toMatchObject({
      attempt: 1,
      provider: "resend",
      status: "sent",
      providerStatus: null,
      providerStatusUpdatedAt: null,
    });
    expect(emailDeliveries[0]?.providerMessageId).toBeTruthy();

    const inAppQueued = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      {
        organizationId,
        recipientProfileId: ctx.makerId,
        channel: "inApp",
        templateKey: "booking.created",
        eventType: "booking.created",
        aggregateType: "booking",
        aggregateId: "b2",
        payload: {
          bookingTitle: "InApp OK",
          participantName: "Maker",
          totalCents: 1000,
          kind: "event",
        },
        idempotencyKey: "inapp-ok-1",
        now: now + 1,
      },
    );
    const inAppDelivered = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now: now + 10 },
    );
    expect(inAppDelivered).toMatchObject({ processed: 1, sent: 1 });
    const inAppDeliveries = await ctx.tMaker.query(
      api.notify.queue.listNotificationDeliveries,
      { organizationId, notificationId: inAppQueued.notificationId },
    );
    expect(inAppDeliveries[0]).toMatchObject({
      provider: "inApp",
      status: "sent",
      providerMessageId: null,
    });

    // Invalid recipient address fails inside Resend test mode. The adapter
    // classifies that error as permanent, so the queue dead-letters immediately
    // instead of retrying five times, and persists bounded error details.
    const badProfileId = await ctx.t.run(async (c) => {
      const profileId = await c.db.insert("userProfile", {
        userId: "bad-email-user",
        name: "Bad Email",
        email: "invalid@example.com",
        privileges: [],
        accountStatus: "active",
      });
      await c.db.insert("memberships", {
        organizationId,
        userProfileId: profileId,
        role: "member",
        status: "active",
      });
      return profileId;
    });
    const baseNow = now + 100;
    const badQueued = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      {
        organizationId,
        recipientProfileId: badProfileId,
        channel: "email",
        templateKey: "booking.created",
        eventType: "booking.created",
        aggregateType: "booking",
        aggregateId: "bad1",
        payload: {
          bookingTitle: "Bad Address",
          participantName: "Bad Email",
          totalCents: 1000,
          kind: "event",
        },
        idempotencyKey: "bad-email-1",
        now: baseNow,
      },
    );

    const attempt1 = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now: baseNow },
    );
    expect(attempt1).toMatchObject({
      processed: 1,
      sent: 0,
      retried: 0,
      deadLettered: 1,
    });
    const row = await ctx.t.run((c) =>
      c.db.get("notifications", badQueued.notificationId),
    );
    expect(row).toMatchObject({
      status: "deadLetter",
      attempts: 1,
    });
    expect(row?.lastError).toMatch(/dead-lettered after 1 attempts/);
    expect(row?.lastError).toMatch(/valid resend test address/);
    expect(row?.lastError?.length).toBeLessThanOrEqual(500);
    const badDeliveries = await ctx.tMaker.query(
      api.notify.queue.listNotificationDeliveries,
      { organizationId, notificationId: badQueued.notificationId },
    );
    expect(badDeliveries.map((d) => [d.attempt, d.status, d.provider])).toEqual(
      [[1, "failed", "resend"]],
    );
    expect(badDeliveries[0]?.error).toMatch(/valid resend test address/);
    expect(badDeliveries[0]?.error?.length).toBeLessThanOrEqual(500);
    const deadList = await ctx.tMaker.query(
      api.notify.queue.listNotifications,
      { organizationId, status: "deadLetter" },
    );
    expect(deadList.map((n) => n._id)).toEqual([badQueued.notificationId]);
    await flushScheduledFunctions(ctx.t);
  });

  test("opt-out and quiet-hours enforcement still applies before provider send", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Notify Enforcement Lab");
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

    // Quiet hours defer delivery.
    await ctx.tMaker.mutation(api.notify.settings.upsertNotificationSettings, {
      organizationId,
      quietHoursEnabled: true,
      quietHoursStartMinute: 22 * 60,
      quietHoursEndMinute: 7 * 60,
      reminderOffsetsMinutes: [60],
    });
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
    const queued = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      {
        organizationId,
        recipientProfileId: harleyId,
        channel: "email",
        templateKey: "booking.created",
        eventType: "booking.created",
        payload: {
          bookingTitle: "Quiet",
          participantName: "Harley",
          totalCents: 100,
          kind: "event",
        },
        idempotencyKey: "quiet-gap-1",
        now: quietAt,
      },
    );
    const quietRow = await ctx.t.run((c) =>
      c.db.get("notifications", queued.notificationId),
    );
    expect(quietRow?.fireAt).toBe(expectedFireAt);
    expect(expectedFireAt).toBeGreaterThan(quietAt);
    expect(
      await ctx.t.mutation(internal.notify.queue.deliverDueNotifications, {
        now: quietAt,
      }),
    ).toMatchObject({ processed: 0, sent: 0 });
    expect(
      await ctx.t.mutation(internal.notify.queue.deliverDueNotifications, {
        now: expectedFireAt,
      }),
    ).toMatchObject({ processed: 1, sent: 1 });
    const quietDeliveries = await ctx.tMaker.query(
      api.notify.queue.listNotificationDeliveries,
      { organizationId, notificationId: queued.notificationId },
    );
    expect(quietDeliveries[0]).toMatchObject({
      provider: "resend",
      status: "sent",
    });

    // Opt-out cancels reminder and announcement notifications before send.
    await ctx.tMaker.mutation(api.notify.settings.upsertNotificationSettings, {
      organizationId,
      quietHoursEnabled: false,
      quietHoursStartMinute: 22 * 60,
      quietHoursEndMinute: 7 * 60,
      reminderOffsetsMinutes: [60],
    });
    await ctx.tHarley.mutation(
      api.notify.preferences.setMyNotificationPreferences,
      {
        organizationId,
        remindersOptOut: true,
        announcementsOptOut: true,
      },
    );
    const optOutAt = expectedFireAt + 1000;
    const reminderQueued = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      {
        organizationId,
        recipientProfileId: harleyId,
        channel: "email",
        templateKey: "reminder.upcoming",
        eventType: "reminder.due",
        payload: {
          bookingTitle: "Reminder",
          participantName: "Harley",
          startsAt: new Date(optOutAt + 3_600_000).toISOString(),
        },
        idempotencyKey: "opt-out-reminder-1",
        now: optOutAt,
      },
    );
    const announcementQueued = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      {
        organizationId,
        recipientProfileId: harleyId,
        channel: "email",
        templateKey: "announcement.generic",
        eventType: "announcement",
        payload: { title: "News", message: "Hello" },
        idempotencyKey: "opt-out-announcement-1",
        now: optOutAt + 1,
      },
    );
    const optOutDelivered = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now: optOutAt + 10 },
    );
    expect(optOutDelivered).toMatchObject({
      processed: 2,
      sent: 0,
      cancelled: 2,
    });
    for (const id of [
      reminderQueued.notificationId,
      announcementQueued.notificationId,
    ]) {
      const row = await ctx.t.run((c) => c.db.get("notifications", id));
      expect(row).toMatchObject({
        status: "cancelled",
        lastError: "Recipient opted out",
      });
      expect(
        await ctx.tMaker.query(api.notify.queue.listNotificationDeliveries, {
          organizationId,
          notificationId: id,
        }),
      ).toEqual([]);
    }
    await flushScheduledFunctions(ctx.t);
  });

  test("new default templates render/validate strictly and reject missing payload fields", async () => {
    const bookingTemplate =
      DEFAULT_NOTIFICATION_TEMPLATES["booking.rescheduled"];
    const occurrenceRescheduled =
      DEFAULT_NOTIFICATION_TEMPLATES["occurrence.rescheduled"];
    const occurrenceCancelled =
      DEFAULT_NOTIFICATION_TEMPLATES["occurrence.cancelled"];
    if (!bookingTemplate || !occurrenceRescheduled || !occurrenceCancelled) {
      throw new Error("new default templates missing");
    }
    expect(
      renderTemplate(bookingTemplate.bodyTemplate, {
        title: "Bike",
        startsAt: "2026-01-01T00:00:00.000Z",
        endsAt: "2026-01-01T01:00:00.000Z",
      }),
    ).toBe(
      "Bike has been rescheduled to 2026-01-01T00:00:00.000Z – 2026-01-01T01:00:00.000Z.",
    );
    expect(
      renderTemplate(occurrenceRescheduled.bodyTemplate, {
        eventTypeName: "Pottery",
        startsAt: "S",
        endsAt: "E",
      }),
    ).toContain("Pottery");
    expect(
      renderTemplate(occurrenceCancelled.bodyTemplate, {
        eventTypeName: "Pottery",
        startsAt: "S",
      }),
    ).toBe("Pottery on S has been cancelled.");
    expect(() =>
      renderTemplate(bookingTemplate.bodyTemplate, {
        title: "Bike",
        startsAt: "S",
      }),
    ).toThrow(/Missing notification template variable: endsAt/);

    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Template Gap Lab");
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

    await expect(
      ctx.tHarley.mutation(api.notify.templates.upsertNotificationTemplate, {
        organizationId,
        key: "booking.rescheduled",
        channel: "email",
        subjectTemplate: "Moved",
        bodyTemplate: "{{title}}",
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tMaker.mutation(api.notify.templates.upsertNotificationTemplate, {
        organizationId,
        key: "booking.rescheduled",
        channel: "email",
        subjectTemplate: "Moved {{unknownVar}}",
        bodyTemplate: "Body",
      }),
    ).rejects.toThrow(/unknown placeholder/);
    await expect(
      ctx.tMaker.mutation(api.notify.templates.upsertNotificationTemplate, {
        organizationId,
        key: "booking.rescheduled",
        channel: "email",
        subjectTemplate: "Moved",
        bodyTemplate: "{{unclosed",
      }),
    ).rejects.toThrow(/Malformed/);
    await expect(
      ctx.tMaker.mutation(api.notify.templates.upsertNotificationTemplate, {
        organizationId,
        key: "booking.rescheduled",
        channel: "email",
        subjectTemplate: "   ",
        bodyTemplate: "Body",
      }),
    ).rejects.toThrow(/must not be empty/);
    await expect(
      ctx.tMaker.mutation(api.notify.templates.upsertNotificationTemplate, {
        organizationId,
        key: "unknown.key",
        channel: "email",
        subjectTemplate: "S",
        bodyTemplate: "B",
      }),
    ).rejects.toThrow(/Unknown notification template key/);

    const { templateId } = await ctx.tMaker.mutation(
      api.notify.templates.upsertNotificationTemplate,
      {
        organizationId,
        key: "booking.rescheduled",
        channel: "email",
        subjectTemplate: "Moved: {{title}}",
        bodyTemplate: "From {{startsAt}} to {{endsAt}}",
      },
    );
    const list = await ctx.tMaker.query(
      api.notify.templates.listNotificationTemplates,
      { organizationId },
    );
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      _id: templateId,
      key: "booking.rescheduled",
      channel: "email",
      subjectTemplate: "Moved: {{title}}",
      bodyTemplate: "From {{startsAt}} to {{endsAt}}",
    });

    const now = Date.now() + 1000;
    const enqueued = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      {
        organizationId,
        recipientProfileId: harleyId,
        channel: "email",
        templateKey: "booking.rescheduled",
        eventType: "occurrence.rescheduled",
        payload: {
          title: "Bike",
          startsAt: "S",
          endsAt: "E",
        },
        idempotencyKey: "custom-reschedule-1",
        now,
      },
    );
    const row = await ctx.t.run((c) =>
      c.db.get("notifications", enqueued.notificationId),
    );
    expect(row).toMatchObject({
      subject: "Moved: Bike",
      body: "From S to E",
    });

    // Missing payload fields fail closed at render time.
    await expect(
      ctx.t.mutation(internal.notify.queue.enqueueNotificationInternal, {
        organizationId,
        recipientProfileId: harleyId,
        channel: "email",
        templateKey: "booking.rescheduled",
        eventType: "occurrence.rescheduled",
        payload: { title: "Bike", startsAt: "S" },
        idempotencyKey: "custom-reschedule-missing-1",
        now,
      }),
    ).rejects.toThrow(/Missing notification template variable: endsAt/);
    await expect(
      ctx.t.mutation(internal.notify.queue.enqueueNotificationInternal, {
        organizationId,
        recipientProfileId: harleyId,
        channel: "email",
        templateKey: "occurrence.rescheduled",
        eventType: "occurrence.rescheduled",
        payload: { startsAt: "S", endsAt: "E" },
        idempotencyKey: "occ-reschedule-missing-1",
        now,
      }),
    ).rejects.toThrow(/Missing notification template variable: eventTypeName/);
    await expect(
      ctx.t.mutation(internal.notify.queue.enqueueNotificationInternal, {
        organizationId,
        recipientProfileId: harleyId,
        channel: "email",
        templateKey: "occurrence.cancelled",
        eventType: "occurrence.cancelled",
        payload: { startsAt: "S" },
        idempotencyKey: "occ-cancel-missing-1",
        now,
      }),
    ).rejects.toThrow(/Missing notification template variable: eventTypeName/);

    await ctx.tMaker.mutation(
      api.notify.templates.archiveNotificationTemplate,
      {
        organizationId,
        templateId,
      },
    );
    const archived = await ctx.t.run((c) =>
      c.db.get("notificationTemplates", templateId),
    );
    expect(archived?.status).toBe("archived");
    await flushScheduledFunctions(ctx.t);
  });

  test("rendering escapes once, subjects are plain single-line, and invalid recipient emails dead-letter immediately", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Notify Rendering Lab");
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
    await ctx.tMaker.mutation(api.notify.templates.upsertNotificationTemplate, {
      organizationId,
      key: "booking.created",
      channel: "email",
      subjectTemplate: "Subject: {{bookingTitle}}",
      bodyTemplate: "Body: {{bookingTitle}}",
    });
    const now = Date.now() + 1000;
    const queued = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      {
        organizationId,
        recipientProfileId: harleyId,
        channel: "email",
        templateKey: "booking.created",
        eventType: "booking.created",
        aggregateId: "render-1",
        payload: {
          bookingTitle: "A & B",
          participantName: "Harley",
          totalCents: 1000,
          kind: "event",
        },
        idempotencyKey: "render-escape-1",
        now,
      },
    );
    const row = await ctx.t.run((c) =>
      c.db.get("notifications", queued.notificationId),
    );
    expect(row?.subject).toBe("Subject: A & B");
    expect(row?.body).toBe("Body: A &amp; B");
    const html = buildNotificationEmailHtml(row?.body ?? "");
    expect(html).toContain("Body: A &amp; B");
    expect(html).not.toContain("&amp;amp;");
    expect(html).not.toContain("<script>");

    const crlfSubject = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      {
        organizationId,
        recipientProfileId: harleyId,
        channel: "email",
        templateKey: "booking.created",
        eventType: "booking.created",
        aggregateId: "render-2",
        payload: {
          bookingTitle: "Line1\r\nBcc: evil@example.test",
          participantName: "Harley",
          totalCents: 1000,
          kind: "event",
        },
        idempotencyKey: "render-crlf-1",
        now,
      },
    );
    const subjectRow = await ctx.t.run((c) =>
      c.db.get("notifications", crlfSubject.notificationId),
    );
    expect(subjectRow?.subject).toBe("Subject: Line1 Bcc: evil@example.test");
    expect(subjectRow?.subject).not.toMatch(/[\r\n]/);

    expect(normalizeRecipientEmail("  delivered+a@resend.dev  ")).toBe(
      "delivered+a@resend.dev",
    );
    expect(normalizeRecipientEmail("a@b.co\r\nBcc: x@y.z")).toBeNull();
    expect(normalizeRecipientEmail("not-an-email")).toBeNull();
    expect(normalizeRecipientEmail("a b@c.co")).toBeNull();

    // End-to-end invalid/CRLF recipient address fails deterministically with
    // retry/backoff and never reaches the Resend client.
    const badProfileId = await ctx.t.run(async (c) => {
      const profileId = await c.db.insert("userProfile", {
        userId: "crlf-recipient",
        name: "CRLF Recipient",
        email: "delivered+bad@resend.dev\r\nBcc: evil@example.test",
        privileges: [],
        accountStatus: "active",
      });
      await c.db.insert("memberships", {
        organizationId,
        userProfileId: profileId,
        role: "member",
        status: "active",
      });
      return profileId;
    });
    const badNow = now + 100;
    const badQueued = await ctx.t.mutation(
      internal.notify.queue.enqueueNotificationInternal,
      {
        organizationId,
        recipientProfileId: badProfileId,
        channel: "email",
        templateKey: "booking.created",
        eventType: "booking.created",
        payload: {
          bookingTitle: "Bad Address",
          participantName: "Bad",
          totalCents: 1000,
          kind: "event",
        },
        idempotencyKey: "bad-crlf-1",
        now: badNow,
      },
    );
    const attempted = await ctx.t.mutation(
      internal.notify.queue.deliverDueNotifications,
      { now: badNow },
    );
    expect(attempted).toMatchObject({
      processed: 3,
      sent: 2,
      retried: 0,
      deadLettered: 1,
    });
    const badRow = await ctx.t.run((c) =>
      c.db.get("notifications", badQueued.notificationId),
    );
    expect(badRow).toMatchObject({
      status: "deadLetter",
      attempts: 1,
    });
    expect(badRow?.lastError).toMatch(/invalid/i);
    await flushScheduledFunctions(ctx.t);
  });
});

describe("notification template data helpers", () => {
  test("escapes/unescapes HTML, sanitizes headers, builds email HTML, and validates recipients", () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe(
      "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;",
    );
    expect(unescapeHtml(escapeHtml(`<a href="x" title='y'>&</a>`))).toBe(
      `<a href="x" title='y'>&</a>`,
    );
    expect(unescapeHtml("&amp;lt; &unknown; &#39; &#x27;")).toBe(
      "&lt; &unknown; ' &#x27;",
    );
    expect(escapeHtml("")).toBe("");
    expect(unescapeHtml("")).toBe("");

    expect(sanitizeHeaderText("  A\r\n\tB\u0000C\u007fD\u0085E\u009fF  ")).toBe(
      "A B C D E F",
    );
    expect(sanitizeHeaderText("no controls")).toBe("no controls");
    expect(sanitizeHeaderText("  \r\n  ")).toBe("");

    expect(buildNotificationEmailHtml("a<br/>b\nc\r\nd\re")).toBe(
      "<!doctype html><html><body><p>a<br/>b<br/>c<br/>d<br/>e</p></body></html>",
    );
    expect(buildNotificationEmailHtml("&lt;b&gt; &amp;")).toContain(
      "&lt;b&gt; &amp;",
    );

    expect(normalizeRecipientEmail("  delivered+a@resend.dev  ")).toBe(
      "delivered+a@resend.dev",
    );
    expect(normalizeRecipientEmail("USER.Name+tag@Sub.Example.CO.UK")).toBe(
      "USER.Name+tag@Sub.Example.CO.UK",
    );
    expect(normalizeRecipientEmail("a@b.c")).toBe("a@b.c");
    const atMax = `${"a".repeat(249)}@b.co`;
    expect(atMax.length).toBe(254);
    expect(normalizeRecipientEmail(atMax)).toBe(atMax);
    const invalidEmails = [
      "",
      "   ",
      "not-an-email",
      "a@b",
      "a@b.",
      "a@.b.co",
      "a@b..co",
      "a@-b.co",
      "a@b-.co",
      "@b.co",
      "a b@c.co",
      " a@b.co\r\nBcc: x@y.z",
      "a\u0000@b.co",
      "a\u0085@b.co",
      `${"a".repeat(250)}@b.co`, // 255 chars
    ];
    for (const raw of invalidEmails) {
      expect(normalizeRecipientEmail(raw), raw).toBeNull();
    }
  });

  test("renders templates strictly: malformed braces, missing/empty vars, escaping", () => {
    expect(extractTemplatePlaceholders("a{{x}}b{{ y }}c{{x}}")).toEqual([
      "x",
      "y",
      "x",
    ]);
    expect(extractTemplatePlaceholders("plain {brace} text")).toEqual([]);
    expect(renderTemplate("", {})).toBe("");
    expect(
      renderTemplate("{{ a }}-{{b}}-{{c}}", { a: "<&>", b: 1, c: true }),
    ).toBe("&lt;&amp;&gt;-1-true");
    expect(renderTemplateText("{{a}}", { a: "<&>" })).toBe("<&>");
    expect(
      renderNotificationSubject("Subject {{x}}", { x: "A\r\nB\u0000C" }),
    ).toBe("Subject A B C");

    const malformed = [
      ["{{a", /unclosed/],
      ["{{", /unclosed/],
      ["a}}b", /unexpected closing/],
      ["a}}b{{a}}", /unexpected closing/],
      ["{{}}", /Malformed notification template placeholder/],
      ["{{ }}", /Malformed notification template placeholder/],
      ["{{a b}}", /Malformed notification template placeholder/],
      ["{{a-b}}", /Malformed notification template placeholder/],
      ["{{a}}{{b", /unclosed/],
      ["{{a}}{{}}", /Malformed notification template placeholder/],
    ] as const;
    for (const [template, pattern] of malformed) {
      expect(() => extractTemplatePlaceholders(template), template).toThrow(
        pattern,
      );
      expect(
        () => renderTemplate(template, { a: "x", b: "y" }),
        template,
      ).toThrow(pattern);
    }
    expect(() => renderTemplate("{{missing}}", {})).toThrow(
      /Missing notification template variable: missing/,
    );
    expect(() => renderTemplate("{{toString}}", {})).toThrow(/Missing/);
    expect(() => renderTemplate("{{constructor}}", {})).toThrow(/Missing/);
    expect(() =>
      renderTemplate("{{a}}", { a: undefined as unknown as string }),
    ).toThrow(/Empty notification template variable: a/);
    expect(() =>
      renderTemplate("{{a}}", { a: null as unknown as string }),
    ).toThrow(/Empty notification template variable: a/);
    expect(() =>
      renderTemplate("{{a}}", { a: undefined as unknown as number }),
    ).toThrow(/Empty/);
    expect(renderTemplate("{{a}}{{b}}{{c}}", { a: "", b: 0, c: false })).toBe(
      "0false",
    );
  });

  test("ships valid default templates whose placeholders are all declared allowed vars", () => {
    const keys = Object.keys(DEFAULT_NOTIFICATION_TEMPLATES);
    expect(new Set(keys)).toEqual(new Set(Object.keys(TEMPLATE_VARIABLES)));
    for (const key of keys) {
      const tpl = DEFAULT_NOTIFICATION_TEMPLATES[key];
      const allowed = TEMPLATE_VARIABLES[key];
      if (!tpl || !allowed) throw new Error(`missing template ${key}`);
      expect(tpl.subjectTemplate.trim().length).toBeGreaterThan(0);
      expect(tpl.bodyTemplate.trim().length).toBeGreaterThan(0);
      const placeholders = [
        ...extractTemplatePlaceholders(tpl.subjectTemplate),
        ...extractTemplatePlaceholders(tpl.bodyTemplate),
      ];
      for (const placeholder of placeholders) {
        expect(allowed, `${key}:${placeholder}`).toContain(placeholder);
      }
      const vars: Record<string, string> = {};
      for (const allowedKey of allowed) vars[allowedKey] = `v-${allowedKey}`;
      expect(renderTemplate(tpl.subjectTemplate, vars)).not.toContain("{{");
      expect(renderTemplate(tpl.bodyTemplate, vars)).not.toContain("{{");
      expect(renderNotificationSubject(tpl.subjectTemplate, vars)).not.toMatch(
        /[\r\n]/,
      );
    }
  });
});
