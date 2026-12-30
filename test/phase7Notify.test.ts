import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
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
  addMember,
  createExtraUser,
  profileIdBySubject,
  setupOrg,
} from "./fixtures";
import { flushScheduledFunctions, setupUsers, type TestActor } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type EnqueueArgs = {
  organizationId: Id<"organizations">;
  recipientProfileId: Id<"userProfile">;
  channel?: "email" | "inApp";
  templateKey?: string;
  eventType?: string;
  aggregateType?: string;
  aggregateId?: string;
  payload: Record<string, string | number | boolean>;
  idempotencyKey: string;
  now: number;
};

const enqueue = (ctx: Ctx, args: EnqueueArgs) =>
  ctx.t.mutation(internal.notify.queue.enqueueNotificationInternal, {
    channel: "email",
    templateKey: "booking.created",
    eventType: "booking.created",
    ...args,
  });

const deliver = (ctx: Ctx, now: number) =>
  ctx.t.mutation(internal.notify.queue.deliverDueNotifications, { now });

const deliveries = (
  ctx: Ctx,
  organizationId: Id<"organizations">,
  notificationId: Id<"notifications">,
) =>
  ctx.tMaker.query(api.notify.queue.listNotificationDeliveries, {
    organizationId,
    notificationId,
  });

const getNotif = (ctx: Ctx, id: Id<"notifications">) =>
  ctx.t.run((c) => c.db.get("notifications", id));

const upsertTpl = (
  actor: TestActor,
  organizationId: Id<"organizations">,
  overrides: Partial<{
    key: string;
    channel: "email" | "inApp";
    subjectTemplate: string;
    bodyTemplate: string;
  }> = {},
) =>
  actor.mutation(api.notify.templates.upsertNotificationTemplate, {
    organizationId,
    key: "booking.rescheduled",
    channel: "email",
    subjectTemplate: "Moved",
    bodyTemplate: "Body",
    ...overrides,
  });

const bookingPayload = (bookingTitle: string, participantName = "Maker") => ({
  bookingTitle,
  participantName,
  totalCents: 1000,
  kind: "event",
});

describe("Phase 7.2 notify resend + template gaps", () => {
  test("resend success/inApp providers and permanent invalid-address dead-letter", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Notify Gap Lab");
    const now = Date.now() + 1000;

    const emailQueued = await enqueue(ctx, {
      organizationId,
      recipientProfileId: ctx.makerId,
      aggregateType: "booking",
      aggregateId: "b1",
      payload: bookingPayload("Resend OK"),
      idempotencyKey: "resend-ok-1",
      now,
    });
    expect(await deliver(ctx, now)).toMatchObject({
      processed: 1,
      sent: 1,
      retried: 0,
      deadLettered: 0,
    });
    expect(await getNotif(ctx, emailQueued.notificationId)).toMatchObject({
      status: "sent",
      attempts: 1,
      sentAt: now,
    });
    const emailDeliveries = await deliveries(
      ctx,
      organizationId,
      emailQueued.notificationId,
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

    const inAppQueued = await enqueue(ctx, {
      organizationId,
      recipientProfileId: ctx.makerId,
      channel: "inApp",
      aggregateType: "booking",
      aggregateId: "b2",
      payload: bookingPayload("InApp OK"),
      idempotencyKey: "inapp-ok-1",
      now: now + 1,
    });
    expect(await deliver(ctx, now + 10)).toMatchObject({
      processed: 1,
      sent: 1,
    });
    expect(
      (await deliveries(ctx, organizationId, inAppQueued.notificationId))[0],
    ).toMatchObject({
      provider: "inApp",
      status: "sent",
      providerMessageId: null,
    });

    // Invalid recipient address fails permanently in Resend test mode and
    // dead-letters immediately instead of exhausting five retry attempts.
    const bad = await createExtraUser(
      ctx,
      "bad-email-user",
      "Bad Email",
      "invalid@example.com",
    );
    await addMember(ctx, organizationId, bad.id);
    const baseNow = now + 100;
    const badQueued = await enqueue(ctx, {
      organizationId,
      recipientProfileId: bad.id,
      aggregateType: "booking",
      aggregateId: "bad1",
      payload: bookingPayload("Bad Address", "Bad Email"),
      idempotencyKey: "bad-email-1",
      now: baseNow,
    });
    expect(await deliver(ctx, baseNow)).toMatchObject({
      processed: 1,
      sent: 0,
      retried: 0,
      deadLettered: 1,
    });
    const row = await getNotif(ctx, badQueued.notificationId);
    expect(row).toMatchObject({ status: "deadLetter", attempts: 1 });
    expect(row?.lastError).toMatch(/dead-lettered after 1 attempts/);
    expect(row?.lastError).toMatch(/valid resend test address/);
    expect(row?.lastError?.length).toBeLessThanOrEqual(500);

    const badDeliveries = await deliveries(
      ctx,
      organizationId,
      badQueued.notificationId,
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
    const harleyId = await profileIdBySubject(ctx.t, "1");

    const setQuiet = (quietHoursEnabled: boolean) =>
      ctx.tMaker.mutation(api.notify.settings.upsertNotificationSettings, {
        organizationId,
        quietHoursEnabled,
        quietHoursStartMinute: 22 * 60,
        quietHoursEndMinute: 7 * 60,
        reminderOffsetsMinutes: [60],
      });

    await setQuiet(true);
    const today = wallPartsAt(Date.now(), "Asia/Manila");
    const quietAt = wallTimeToEpoch(
      { ...today, hour: 23, minute: 30, second: 0 },
      "Asia/Manila",
      { onGap: "shift-forward" },
    ).epochMs;
    const expectedFireAt = applyQuietHoursZoned(quietAt, {
      startMinuteOfDay: 22 * 60,
      endMinuteOfDay: 7 * 60,
      timeZone: "Asia/Manila",
    });
    const queued = await enqueue(ctx, {
      organizationId,
      recipientProfileId: harleyId,
      payload: {
        bookingTitle: "Quiet",
        participantName: "Harley",
        totalCents: 100,
        kind: "event",
      },
      idempotencyKey: "quiet-gap-1",
      now: quietAt,
    });
    expect((await getNotif(ctx, queued.notificationId))?.fireAt).toBe(
      expectedFireAt,
    );
    expect(expectedFireAt).toBeGreaterThan(quietAt);
    expect(await deliver(ctx, quietAt)).toMatchObject({
      processed: 0,
      sent: 0,
    });
    expect(await deliver(ctx, expectedFireAt)).toMatchObject({
      processed: 1,
      sent: 1,
    });
    expect(
      (await deliveries(ctx, organizationId, queued.notificationId))[0],
    ).toMatchObject({ provider: "resend", status: "sent" });

    await setQuiet(false);
    await ctx.tHarley.mutation(
      api.notify.preferences.setMyNotificationPreferences,
      { organizationId, remindersOptOut: true, announcementsOptOut: true },
    );
    const optOutAt = expectedFireAt + 1000;
    const reminderQueued = await enqueue(ctx, {
      organizationId,
      recipientProfileId: harleyId,
      templateKey: "reminder.upcoming",
      eventType: "reminder.due",
      payload: {
        bookingTitle: "Reminder",
        participantName: "Harley",
        startsAt: new Date(optOutAt + 3_600_000).toISOString(),
      },
      idempotencyKey: "opt-out-reminder-1",
      now: optOutAt,
    });
    const announcementQueued = await enqueue(ctx, {
      organizationId,
      recipientProfileId: harleyId,
      templateKey: "announcement.generic",
      eventType: "announcement",
      payload: { title: "News", message: "Hello" },
      idempotencyKey: "opt-out-announcement-1",
      now: optOutAt + 1,
    });
    expect(await deliver(ctx, optOutAt + 10)).toMatchObject({
      processed: 2,
      sent: 0,
      cancelled: 2,
    });
    for (const id of [
      reminderQueued.notificationId,
      announcementQueued.notificationId,
    ]) {
      expect(await getNotif(ctx, id)).toMatchObject({
        status: "cancelled",
        lastError: "Recipient opted out",
      });
      expect(await deliveries(ctx, organizationId, id)).toEqual([]);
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
    const harleyId = await profileIdBySubject(ctx.t, "1");

    const invalidUpserts = [
      [ctx.tHarley, { bodyTemplate: "{{title}}" }, /insufficient-role/],
      [
        ctx.tMaker,
        { subjectTemplate: "Moved {{unknownVar}}" },
        /unknown placeholder/,
      ],
      [ctx.tMaker, { bodyTemplate: "{{unclosed" }, /Malformed/],
      [ctx.tMaker, { subjectTemplate: "   " }, /must not be empty/],
      [
        ctx.tMaker,
        { key: "unknown.key", subjectTemplate: "S", bodyTemplate: "B" },
        /Unknown notification template key/,
      ],
    ] as const;
    for (const [actor, overrides, pattern] of invalidUpserts) {
      await expect(upsertTpl(actor, organizationId, overrides)).rejects.toThrow(
        pattern,
      );
    }

    const { templateId } = await upsertTpl(ctx.tMaker, organizationId, {
      subjectTemplate: "Moved: {{title}}",
      bodyTemplate: "From {{startsAt}} to {{endsAt}}",
    });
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
    const enqueued = await enqueue(ctx, {
      organizationId,
      recipientProfileId: harleyId,
      templateKey: "booking.rescheduled",
      eventType: "occurrence.rescheduled",
      payload: { title: "Bike", startsAt: "S", endsAt: "E" },
      idempotencyKey: "custom-reschedule-1",
      now,
    });
    expect(await getNotif(ctx, enqueued.notificationId)).toMatchObject({
      subject: "Moved: Bike",
      body: "From S to E",
    });

    const missingPayloads = [
      [
        "booking.rescheduled",
        "occurrence.rescheduled",
        { title: "Bike", startsAt: "S" },
        "custom-reschedule-missing-1",
        /Missing notification template variable: endsAt/,
      ],
      [
        "occurrence.rescheduled",
        "occurrence.rescheduled",
        { startsAt: "S", endsAt: "E" },
        "occ-reschedule-missing-1",
        /Missing notification template variable: eventTypeName/,
      ],
      [
        "occurrence.cancelled",
        "occurrence.cancelled",
        { startsAt: "S" },
        "occ-cancel-missing-1",
        /Missing notification template variable: eventTypeName/,
      ],
    ] as const;
    for (const [
      templateKey,
      eventType,
      payload,
      idempotencyKey,
      pattern,
    ] of missingPayloads) {
      await expect(
        enqueue(ctx, {
          organizationId,
          recipientProfileId: harleyId,
          templateKey,
          eventType,
          payload,
          idempotencyKey,
          now,
        }),
      ).rejects.toThrow(pattern);
    }

    await ctx.tMaker.mutation(
      api.notify.templates.archiveNotificationTemplate,
      { organizationId, templateId },
    );
    const archived: Doc<"notificationTemplates"> | null = await ctx.t.run((c) =>
      c.db.get("notificationTemplates", templateId),
    );
    expect(archived?.status).toBe("archived");
    await flushScheduledFunctions(ctx.t);
  });

  test("rendering escapes once, subjects are plain single-line, and invalid recipient emails dead-letter immediately", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrg(ctx, "Notify Rendering Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await upsertTpl(ctx.tMaker, organizationId, {
      key: "booking.created",
      subjectTemplate: "Subject: {{bookingTitle}}",
      bodyTemplate: "Body: {{bookingTitle}}",
    });

    const now = Date.now() + 1000;
    const queued = await enqueue(ctx, {
      organizationId,
      recipientProfileId: harleyId,
      aggregateId: "render-1",
      payload: bookingPayload("A & B", "Harley"),
      idempotencyKey: "render-escape-1",
      now,
    });
    const row = await getNotif(ctx, queued.notificationId);
    expect(row?.subject).toBe("Subject: A & B");
    expect(row?.body).toBe("Body: A &amp; B");
    const html = buildNotificationEmailHtml(row?.body ?? "");
    expect(html).toContain("Body: A &amp; B");
    expect(html).not.toContain("&amp;amp;");
    expect(html).not.toContain("<script>");

    const crlfSubject = await enqueue(ctx, {
      organizationId,
      recipientProfileId: harleyId,
      aggregateId: "render-2",
      payload: bookingPayload("Line1\r\nBcc: evil@example.test", "Harley"),
      idempotencyKey: "render-crlf-1",
      now,
    });
    const subjectRow = await getNotif(ctx, crlfSubject.notificationId);
    expect(subjectRow?.subject).toBe("Subject: Line1 Bcc: evil@example.test");
    expect(subjectRow?.subject).not.toMatch(/[\r\n]/);

    expect(normalizeRecipientEmail("  delivered+a@resend.dev  ")).toBe(
      "delivered+a@resend.dev",
    );
    for (const badEmail of [
      "a@b.co\r\nBcc: x@y.z",
      "not-an-email",
      "a b@c.co",
    ]) {
      expect(normalizeRecipientEmail(badEmail)).toBeNull();
    }

    const bad = await createExtraUser(
      ctx,
      "crlf-recipient",
      "CRLF Recipient",
      "delivered+bad@resend.dev\r\nBcc: evil@example.test",
    );
    await addMember(ctx, organizationId, bad.id);
    const badNow = now + 100;
    const badQueued = await enqueue(ctx, {
      organizationId,
      recipientProfileId: bad.id,
      payload: bookingPayload("Bad Address", "Bad"),
      idempotencyKey: "bad-crlf-1",
      now: badNow,
    });
    expect(await deliver(ctx, badNow)).toMatchObject({
      processed: 3,
      sent: 2,
      retried: 0,
      deadLettered: 1,
    });
    const badRow = await getNotif(ctx, badQueued.notificationId);
    expect(badRow).toMatchObject({ status: "deadLetter", attempts: 1 });
    expect(badRow?.lastError).toMatch(/invalid/i);
    await flushScheduledFunctions(ctx.t);
  });
});

describe("notification template data helpers", () => {
  test("escapes/unescapes HTML, sanitizes headers, builds email HTML, and validates recipients", () => {
    const rawHtml = `<a href="x" title='y'>&</a>`;
    expect(escapeHtml(rawHtml)).toBe(
      "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;",
    );
    expect(unescapeHtml(escapeHtml(rawHtml))).toBe(rawHtml);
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

    const atMax = `${"a".repeat(249)}@b.co`;
    expect(atMax.length).toBe(254);
    for (const [input, expected] of [
      ["  delivered+a@resend.dev  ", "delivered+a@resend.dev"],
      ["USER.Name+tag@Sub.Example.CO.UK", "USER.Name+tag@Sub.Example.CO.UK"],
      ["a@b.c", "a@b.c"],
      [atMax, atMax],
    ] as const) {
      expect(normalizeRecipientEmail(input)).toBe(expected);
    }
    for (const raw of [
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
      `${"a".repeat(250)}@b.co`,
    ]) {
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

    for (const [template, pattern] of [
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
    ] as const) {
      expect(() => extractTemplatePlaceholders(template), template).toThrow(
        pattern,
      );
      expect(
        () => renderTemplate(template, { a: "x", b: "y" }),
        template,
      ).toThrow(pattern);
    }
    for (const missing of ["{{missing}}", "{{toString}}", "{{constructor}}"]) {
      expect(() => renderTemplate(missing, {})).toThrow(/Missing/);
    }
    expect(() => renderTemplate("{{missing}}", {})).toThrow(
      /Missing notification template variable: missing/,
    );
    for (const [vars, pattern] of [
      [
        { a: undefined as unknown as string },
        /Empty notification template variable: a/,
      ],
      [
        { a: null as unknown as string },
        /Empty notification template variable: a/,
      ],
      [{ a: undefined as unknown as number }, /Empty/],
    ] as const) {
      expect(() => renderTemplate("{{a}}", vars)).toThrow(pattern);
    }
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
      const vars = Object.fromEntries(allowed.map((k) => [k, `v-${k}`]));
      expect(renderTemplate(tpl.subjectTemplate, vars)).not.toContain("{{");
      expect(renderTemplate(tpl.bodyTemplate, vars)).not.toContain("{{");
      expect(renderNotificationSubject(tpl.subjectTemplate, vars)).not.toMatch(
        /[\r\n]/,
      );
    }
  });
});
