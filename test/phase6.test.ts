import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id, TableNames } from "../convex/_generated/dataModel";
import { signWebhookPayload, verifyWebhookSignature } from "../shared/webhook";
import {
  addMember,
  auditActions,
  createEventType,
  createExtraUser,
  createOrg,
  DAY_MS,
  HOUR_MS,
  nextMonday9am,
  profileIdBySubject,
  setupOrg,
} from "./fixtures";
import {
  flushScheduledFunctions,
  setupUsers,
  type TestActor,
  type TestSetup,
} from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Text moderation is covered fail-closed in phase7ModerationQueue.
enableUnmoderatedTextForTests();

type MutCtx = Parameters<Parameters<TestSetup["t"]["run"]>[0]>[0];
type OrgId = Id<"organizations">;
type Actor = {
  query: TestSetup["t"]["query"];
  mutation: TestSetup["t"]["mutation"];
};

const getDoc = <T extends TableNames>(ctx: TestSetup, table: T, id: Id<T>) =>
  ctx.t.run((c) => c.db.get(table, id));
const patchDoc = <T extends TableNames>(
  ctx: TestSetup,
  table: T,
  id: Id<T>,
  patch: Partial<Doc<T>>,
) => ctx.t.run((c) => c.db.patch(table, id, patch as never));
const throws = (p: Promise<unknown>, rx: RegExp) =>
  expect(p).rejects.toThrow(rx);

async function setupPriceBook(ctx: TestSetup, org: OrgId) {
  const { priceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId: org, name: "Shop", currency: "PHP" },
  );
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId: org,
    priceBookId,
    itemId: "ticket",
    kind: "flat",
    amountCents: 10_000,
  });
  return priceBookId;
}

async function createEvent(
  ctx: TestSetup,
  org: OrgId,
  slug: string,
  opts: {
    name?: string;
    capacity?: number;
    priceBookId?: Id<"priceBooks">;
  } = {},
) {
  const eventTypeId = await createEventType(ctx, org, {
    name: opts.name ?? slug,
    slug,
    description: "Event description",
    capacity: opts.capacity ?? 5,
    ...(opts.priceBookId !== undefined
      ? { priceBookId: opts.priceBookId }
      : {}),
  });
  const firstStart = nextMonday9am();
  const { seriesId } = await ctx.tMaker.mutation(
    api.events.occurrences.createEventSeries,
    {
      organizationId: org,
      eventTypeId,
      firstStartTime: firstStart,
      firstEndTime: firstStart + HOUR_MS,
    },
  );
  const occurrences = await ctx.tMaker.query(
    api.events.occurrences.listOccurrencesBySeries,
    { organizationId: org, seriesId },
  );
  const occurrence = occurrences[0];
  if (!occurrence) throw new Error("occurrence missing");
  return { eventTypeId, seriesId, occurrence, occurrences };
}

async function setupShopLab(name: string, slug: string) {
  const ctx = await setupUsers();
  const org = await setupOrg(ctx, name);
  const priceBookId = await setupPriceBook(ctx, org);
  const ev = await createEvent(ctx, org, slug, { priceBookId });
  return { ctx, org, priceBookId, ...ev };
}

const bookTicket = async (
  a: TestActor,
  org: OrgId,
  eventTypeId: Id<"eventTypes">,
  title: string,
  occ?: { _id: Id<"occurrences">; startsAt: number; endsAt: number },
) => {
  const start = occ?.startsAt ?? nextMonday9am() + 7 * DAY_MS;
  const end = occ?.endsAt ?? start + HOUR_MS;
  return (
    await a.mutation(api.bookings.bookings.createBooking, {
      organizationId: org,
      kind: "event",
      eventTypeId,
      ...(occ ? { occurrenceId: occ._id } : {}),
      title,
      description: "x",
      lines: [{ itemId: "ticket", startsAt: start, endsAt: end }],
    })
  ).bookingId;
};

const mkHook = (
  a: TestActor,
  org: OrgId,
  url: string,
  secret: string,
  events: string[] = ["*"],
) =>
  a.mutation(api.webhooks.endpoints.createWebhookEndpoint, {
    organizationId: org,
    url,
    events,
    secret,
  });

const updHook = (
  a: TestActor,
  org: OrgId,
  endpointId: Id<"webhookEndpoints">,
  patch: {
    url?: string;
    description?: string;
    active?: boolean;
    events?: string[];
  },
) =>
  a.mutation(api.webhooks.endpoints.updateWebhookEndpoint, {
    organizationId: org,
    endpointId,
    ...patch,
  });

const delHook = (
  a: TestActor,
  org: OrgId,
  endpointId: Id<"webhookEndpoints">,
) =>
  a.mutation(api.webhooks.endpoints.deleteWebhookEndpoint, {
    organizationId: org,
    endpointId,
  });

const listHooks = (a: TestActor, org: OrgId) =>
  a.query(api.webhooks.endpoints.listWebhookEndpoints, { organizationId: org });

const mkDelivery = (
  c: MutCtx,
  org: OrgId,
  endpointId: Id<"webhookEndpoints">,
  eventId: string,
  extra: Partial<Omit<Doc<"webhookDeliveries">, "_id" | "_creationTime">> = {},
) =>
  c.db.insert("webhookDeliveries", {
    organizationId: org,
    endpointId,
    eventId,
    eventType: "booking.created",
    payload: "{}",
    status: "pending",
    attempts: 0,
    nextAttemptAt: 0,
    ...extra,
  });

const orgDeliveries = (ctx: TestSetup, org: OrgId) =>
  ctx.t.run((c) =>
    c.db
      .query("webhookDeliveries")
      .withIndex("by_org", (q) => q.eq("organizationId", org))
      .collect(),
  );

const orgNotifs = (ctx: TestSetup, org: OrgId) =>
  ctx.t.run((c) =>
    c.db
      .query("notifications")
      .withIndex("by_org_status", (q) => q.eq("organizationId", org))
      .collect(),
  );

const processOutbox = (ctx: TestSetup, now: number) =>
  ctx.t.action(internal.bookings.outbox.processDomainEvents, { now });

async function withMockFetch<T>(mock: typeof fetch, fn: () => Promise<T>) {
  const original = globalThis.fetch;
  globalThis.fetch = mock;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

const approve = (ctx: TestSetup, org: OrgId, bookingId: Id<"bookings">) =>
  ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: org,
    bookingId,
    to: "approved",
  });

const pay = (
  a: TestActor,
  org: OrgId,
  bookingId: Id<"bookings">,
  amountCents: number,
  mode: "cash" | "bank" | "gcash" | "card" | "other",
  reference: string,
) =>
  a.mutation(api.bookings.payments.recordPayment, {
    organizationId: org,
    bookingId,
    amountCents,
    mode,
    reference,
  });

const mkIntent = (
  a: TestActor,
  org: OrgId,
  bookingId: Id<"bookings">,
  amountCents: number,
  provider: "stub" | "manual",
) =>
  a.mutation(api.bookings.paymentIntents.createPaymentIntent, {
    organizationId: org,
    bookingId,
    amountCents,
    provider,
  });

const cancelIntent = (
  a: TestActor,
  org: OrgId,
  intentId: Id<"paymentIntents">,
) =>
  a.mutation(api.bookings.paymentIntents.cancelPaymentIntent, {
    organizationId: org,
    intentId,
  });

const regOcc = (a: TestActor, org: OrgId, occurrenceId: Id<"occurrences">) =>
  a.mutation(api.events.registrations.registerForOccurrence, {
    organizationId: org,
    occurrenceId,
  });

describe("Phase 6 announcements + notification preferences", () => {
  test("announcements: staff-only fanout to active seat-holding members, opt-out skip, validation, audit, repeated sends", async () => {
    const ctx = await setupUsers();
    const org = await setupOrg(ctx, "Phase 6 Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const dana = await createExtraUser(
      ctx,
      "4",
      "Dana",
      "delivered+dana@resend.dev",
    );
    const sofia = await createExtraUser(
      ctx,
      "6",
      "Sofia",
      "delivered+sofia@resend.dev",
    );
    const eve = await createExtraUser(
      ctx,
      "7",
      "Eve",
      "delivered+eve@resend.dev",
    );
    await addMember(ctx, org, dana.id);
    await addMember(ctx, org, sofia.id, "staff");

    const { eventTypeId, occurrence } = await createEvent(
      ctx,
      org,
      "announcement-class",
      { capacity: 3 },
    );
    const occId = occurrence._id;
    await regOcc(ctx.tHarley, org, occId);
    const danaReg = await regOcc(dana.t, org, occId);
    await ctx.tMaker.mutation(api.events.registrations.confirmRegistration, {
      organizationId: org,
      registrationId: danaReg.registrationId,
    });
    const sofiaReg = await regOcc(sofia.t, org, occId);
    await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
      organizationId: org,
      registrationId: sofiaReg.registrationId,
    });
    expect((await regOcc(ctx.tMaker, org, occId)).status).toBe("waitlisted");
    await dana.t.mutation(api.notify.preferences.setMyNotificationPreferences, {
      organizationId: org,
      remindersOptOut: false,
      announcementsOptOut: true,
    });
    await ctx.t.run((c) =>
      c.db.insert("registrations", {
        organizationId: org,
        occurrenceId: occId,
        eventTypeId,
        participantProfileId: eve.id,
        status: "registered",
      }),
    );

    const sendAnn = (
      a: TestActor,
      oId: Id<"occurrences">,
      t: string,
      m: string,
    ) =>
      a.mutation(api.notify.announcements.sendAnnouncement, {
        organizationId: org,
        occurrenceId: oId,
        title: t,
        message: m,
      });

    const title = "  Studio <closed> & update  ";
    const message = "  Please read: <b>bring</b> tools & masks.  ";
    const sent = await sendAnn(ctx.tMaker, occId, title, message);
    expect(sent.recipientCount).toBe(2);

    const notifs = await orgNotifs(ctx, org);
    expect(notifs).toHaveLength(2);
    expect(notifs.map((n) => n.recipientProfileId).sort()).toEqual(
      [harleyId, sofia.id].sort(),
    );
    for (const n of notifs) {
      expect(n).toMatchObject({
        organizationId: org,
        channel: "email",
        templateKey: "announcement.generic",
        eventType: "announcement",
        aggregateType: "occurrence",
        aggregateId: occId,
        subject: "Announcement: Studio <closed> & update",
        body: "Please read: &lt;b&gt;bring&lt;/b&gt; tools &amp; masks.",
        status: "pending",
      });
      expect(JSON.parse(n.payload)).toEqual({
        title: "Studio <closed> & update",
        message: "Please read: <b>bring</b> tools & masks.",
      });
    }
    for (const id of [dana.id, eve.id, ctx.makerId]) {
      expect(notifs.some((n) => n.recipientProfileId === id)).toBe(false);
    }

    const announcements = await ctx.t.run((c) =>
      c.db.query("commsAnnouncements").collect(),
    );
    expect(announcements).toHaveLength(1);
    expect(announcements[0]).toMatchObject({
      organizationId: org,
      occurrenceId: occId,
      sentBy: ctx.makerId,
      title: "Studio <closed> & update",
      message: "Please read: <b>bring</b> tools & masks.",
    });

    const sentAudit = (await auditActions(ctx.t, org)).find(
      (a) => a.action === "announcement.sent",
    );
    expect(sentAudit?.targetId).toBe(sent.announcementId);
    expect(sentAudit?.details).toMatch(/recipients=2/);

    const repeated = await sendAnn(ctx.tMaker, occId, title, message);
    expect(repeated.announcementId).not.toBe(sent.announcementId);
    expect(repeated.recipientCount).toBe(2);
    const afterRepeat = await orgNotifs(ctx, org);
    expect(afterRepeat).toHaveLength(4);
    expect(new Set(afterRepeat.map((n) => n.idempotencyKey)).size).toBe(4);

    for (const [badT, badM, rx] of [
      ["   ", "msg", /title/],
      ["x".repeat(201), "msg", /title/],
      ["Title", "   ", /message/],
      ["Title", "x".repeat(4001), /message/],
    ] as const) {
      await throws(sendAnn(ctx.tMaker, occId, badT, badM), rx);
    }
    await throws(
      sendAnn(ctx.tHarley, occId, "Nope", "Nope"),
      /insufficient-role/,
    );
    await throws(sendAnn(ctx.tAera, occId, "Nope", "Nope"), /Not a member/);

    const otherOrg = await createOrg(ctx, "Other Announce Org");
    const other = await createEvent(ctx, otherOrg, "other-class");
    await throws(
      sendAnn(ctx.tMaker, other.occurrence._id, "Cross org", "Nope"),
      /not found in this organization/,
    );

    const cancelled = await createEvent(ctx, org, "cancelled-class");
    const cancOccId = cancelled.occurrence._id;
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId: org,
      occurrenceId: cancOccId,
    });
    await throws(
      sendAnn(ctx.tMaker, cancOccId, "Cancelled", "Nope"),
      /Occurrence is cancelled/,
    );

    const upsertTpl = (subjectTemplate: string) =>
      ctx.tMaker.mutation(api.notify.templates.upsertNotificationTemplate, {
        organizationId: org,
        key: "announcement.generic",
        channel: "email",
        subjectTemplate,
        bodyTemplate: "{{message}}",
      });
    await throws(upsertTpl("{{title}} {{unknown}}"), /unknown placeholder/);
    await upsertTpl("News: {{title}}");
    const tpls = await ctx.tMaker.query(
      api.notify.templates.listNotificationTemplates,
      { organizationId: org },
    );
    expect(
      tpls.some(
        (t) => t.key === "announcement.generic" && t.channel === "email",
      ),
    ).toBe(true);
    await flushScheduledFunctions(ctx.t);
  });

  test("preferences: defaults, upsert, audit, org isolation", async () => {
    const ctx = await setupUsers();
    const orgA = await setupOrg(ctx, "Prefs A");
    const orgB = await createOrg(ctx, "Prefs B");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await addMember(ctx, orgB, harleyId);

    const getPrefs = (a: TestActor, org: OrgId) =>
      a.query(api.notify.preferences.getMyNotificationPreferences, {
        organizationId: org,
      });
    const setPrefs = (
      a: TestActor,
      remindersOptOut: boolean,
      announcementsOptOut: boolean,
    ) =>
      a.mutation(api.notify.preferences.setMyNotificationPreferences, {
        organizationId: orgA,
        remindersOptOut,
        announcementsOptOut,
      });

    expect(await getPrefs(ctx.tHarley, orgA)).toEqual({
      remindersOptOut: false,
      announcementsOptOut: false,
    });
    expect(await setPrefs(ctx.tHarley, true, true)).toEqual({
      remindersOptOut: true,
      announcementsOptOut: true,
    });
    expect(await getPrefs(ctx.tHarley, orgA)).toEqual({
      remindersOptOut: true,
      announcementsOptOut: true,
    });
    expect(await getPrefs(ctx.tHarley, orgB)).toEqual({
      remindersOptOut: false,
      announcementsOptOut: false,
    });

    await setPrefs(ctx.tHarley, false, true);
    const rows = await ctx.t.run((c) =>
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
    const prefAudits = (await auditActions(ctx.t, orgA)).filter(
      (a) => a.action === "notificationPreferences.updated",
    );
    expect(prefAudits).toHaveLength(2);
    expect(prefAudits[0]?.details).toMatch(
      /remindersOptOut=true announcementsOptOut=true/,
    );
    expect(prefAudits[0]?.targetId).toBe(String(rows[0]?._id));
    expect(prefAudits[1]?.targetId).toBe(String(rows[0]?._id));

    await throws(getPrefs(ctx.tAera, orgA), /Not a member/);
    await throws(setPrefs(ctx.tAera, true, true), /Not a member/);
  });

  test("opt-out enforcement: deliverDueNotifications cancels reminder/announcement; dispatchDueReminders cancels reminder", async () => {
    const ctx = await setupUsers();
    const org = await setupOrg(ctx);
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const dana = await createExtraUser(
      ctx,
      "4",
      "Dana",
      "delivered+dana@resend.dev",
    );
    await addMember(ctx, org, dana.id);
    await ctx.tHarley.mutation(
      api.notify.preferences.setMyNotificationPreferences,
      { organizationId: org, remindersOptOut: true, announcementsOptOut: true },
    );

    const now = Date.now() + 3 * DAY_MS;
    const enq = (
      templateKey: string,
      eventType: string,
      payload: Record<string, string | number | boolean>,
      idempotencyKey: string,
      extra?: { aggregateType: string; aggregateId: string },
    ) =>
      ctx.t.mutation(internal.notify.queue.enqueueNotificationInternal, {
        organizationId: org,
        recipientProfileId: harleyId,
        channel: "email",
        templateKey,
        eventType,
        payload,
        idempotencyKey,
        now,
        ...extra,
      });

    const remN = await enq(
      "reminder.upcoming",
      "reminder.due",
      {
        bookingTitle: "Class",
        participantName: "Harley",
        startsAt: new Date(now + HOUR_MS).toISOString(),
      },
      "phase6-pref-rem",
      { aggregateType: "booking", aggregateId: "pref-rem-1" },
    );
    const annN = await enq(
      "announcement.generic",
      "announcement",
      { title: "Hello", message: "World" },
      "phase6-pref-ann",
    );
    const normN = await enq(
      "booking.created",
      "booking.created",
      {
        bookingTitle: "Class",
        participantName: "Harley",
        totalCents: 100,
        kind: "event",
      },
      "phase6-pref-book",
    );
    const getN = (id: Id<"notifications">) => getDoc(ctx, "notifications", id);

    expect(
      await ctx.t.mutation(internal.notify.queue.deliverDueNotifications, {
        now,
      }),
    ).toMatchObject({
      processed: 3,
      sent: 1,
      cancelled: 2,
      retried: 0,
      deadLettered: 0,
    });
    for (const id of [remN.notificationId, annN.notificationId]) {
      expect(await getN(id)).toMatchObject({
        status: "cancelled",
        lastError: "Recipient opted out",
      });
    }
    expect((await getN(normN.notificationId))?.status).toBe("sent");
    expect(
      (await auditActions(ctx.t, org)).filter(
        (a) => a.action === "notification.cancelledOptOut",
      ),
    ).toHaveLength(2);

    const now2 = Date.now() + 4 * DAY_MS;
    const refTime = now2 + HOUR_MS;
    const context = JSON.stringify({
      bookingTitle: "Reminder",
      participantName: "Someone",
      startsAt: new Date(refTime).toISOString(),
    });
    const reminderIds = await ctx.t.run(async (c) => {
      const mkRem = async (
        title: string,
        participantProfileId: Id<"userProfile">,
        idempotencyKey: string,
      ) => {
        const bookingId = await c.db.insert("bookings", {
          organizationId: org,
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
        return c.db.insert("reminders", {
          organizationId: org,
          recipientProfileId: participantProfileId,
          aggregateType: "booking",
          aggregateId: bookingId,
          reminderKey: "booking.upcoming",
          referenceTime: refTime,
          offsetMinutesBefore: 0,
          fireAt: now2,
          channel: "email",
          status: "scheduled",
          idempotencyKey,
          context,
          attempts: 0,
        });
      };
      return {
        harley: await mkRem("Harley", harleyId, "phase6-rem-harley"),
        dana: await mkRem("Dana", dana.id, "phase6-rem-dana"),
      };
    });
    expect(
      await ctx.t.mutation(internal.notify.reminders.dispatchDueReminders, {
        now: now2,
      }),
    ).toMatchObject({
      dispatched: 1,
      notificationsCreated: 1,
      failed: 0,
      cancelled: 1,
    });
    expect(await getDoc(ctx, "reminders", reminderIds.harley)).toMatchObject({
      status: "cancelled",
      lastError: "Recipient opted out",
    });
    expect((await getDoc(ctx, "reminders", reminderIds.dana))?.status).toBe(
      "dispatched",
    );
    expect(
      (await auditActions(ctx.t, org)).some(
        (a) =>
          a.action === "reminder.cancelled" &&
          a.targetId === reminderIds.harley &&
          a.details === "Recipient opted out",
      ),
    ).toBe(true);
    await flushScheduledFunctions(ctx.t);
  });
});

describe("Phase 6 reporting exports", () => {
  test("analytics summary + bookings/payments CSV exports: staff-only, org isolation, deterministic, formula-safe", async () => {
    const { ctx, org, priceBookId, eventTypeId, occurrence } =
      await setupShopLab("Analytics Lab", "main-event");
    const dana = await createExtraUser(
      ctx,
      "4",
      "Dana",
      "delivered+dana@resend.dev",
    );
    await addMember(ctx, org, dana.id);
    const cancelled = await createEvent(ctx, org, "cancelled-event", {
      priceBookId,
    });
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId: org,
      occurrenceId: cancelled.occurrence._id,
    });

    const b1 = await bookTicket(
      ctx.tHarley,
      org,
      eventTypeId,
      '=SUM(A1) "quoted", job',
    );
    const b2 = await bookTicket(dana.t, org, eventTypeId, "Second job");
    await approve(ctx, org, b2);
    const b2Pay = await pay(ctx.tMaker, org, b2, 6000, "cash", "=1+1,ref");
    await ctx.tMaker.mutation(api.bookings.payments.refundPayment, {
      organizationId: org,
      paymentId: b2Pay.paymentId,
      amountCents: 1000,
    });
    const b3 = await bookTicket(
      ctx.tHarley,
      org,
      eventTypeId,
      "Paid event",
      occurrence,
    );
    await approve(ctx, org, b3);
    const b3Pay = await pay(ctx.tMaker, org, b3, 10_000, "bank", "full-1");
    expect(b3Pay.bookingStatus).toBe("paid");

    await regOcc(dana.t, org, occurrence._id);
    const makerReg = await regOcc(ctx.tMaker, org, occurrence._id);
    await ctx.tMaker.mutation(api.events.registrations.cancelRegistration, {
      organizationId: org,
      registrationId: makerReg.registrationId,
    });

    const fb = await createEvent(ctx, org, "feedback-event", { priceBookId });
    for (const actor of [ctx.tHarley, dana.t]) {
      const reg = await regOcc(actor, org, fb.occurrence._id);
      await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
        organizationId: org,
        registrationId: reg.registrationId,
      });
    }
    await ctx.tMaker.mutation(api.events.occurrences.completeOccurrence, {
      organizationId: org,
      occurrenceId: fb.occurrence._id,
    });
    for (const [actor, rating, comment] of [
      [ctx.tHarley, 5, "Great"],
      [dana.t, 4, "Good"],
    ] as const) {
      await actor.mutation(api.events.feedback.submitFeedback, {
        organizationId: org,
        occurrenceId: fb.occurrence._id,
        rating,
        comment,
      });
    }

    const summary = (a: TestActor, o: OrgId) =>
      a.query(api.reporting.exports.getOrgAnalyticsSummary, {
        organizationId: o,
      });
    const bCsv = (a: TestActor, o: OrgId) =>
      a.query(api.reporting.exports.exportBookingsCsv, { organizationId: o });
    const pCsv = (a: TestActor, o: OrgId) =>
      a.query(api.reporting.exports.exportPaymentsCsv, { organizationId: o });
    const zeros = {
      pending: 0,
      approved: 0,
      rejected: 0,
      completed: 0,
      cancelled: 0,
      paid: 0,
      claimed: 0,
    };

    expect(await summary(ctx.tMaker, org)).toMatchObject({
      bookingsByStatus: { ...zeros, pending: 1, approved: 1, paid: 1 },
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

    const otherOrg = await createOrg(ctx, "Other Analytics Org");
    expect(await summary(ctx.tMaker, otherOrg)).toMatchObject({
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
      bookingsByStatus: zeros,
    });

    const bookingsCsv = await bCsv(ctx.tMaker, org);
    expect(bookingsCsv.filename).toBe(`bookings-${org}.csv`);
    expect(bookingsCsv.csv.endsWith("\r\n")).toBe(true);
    const bLines = bookingsCsv.csv.trimEnd().split("\r\n");
    expect(bLines).toHaveLength(4);
    expect(bLines[0]).toBe(
      "bookingId,title,kind,status,totalCents,totalPaidCents,participantName,createdAt",
    );
    expect(bLines[1]).toMatch(
      new RegExp(
        `^${b1},"'=SUM\\(A1\\) ""quoted"", job",event,pending,10000,0,Harley,\\d{4}-\\d{2}-\\d{2}T.*Z$`,
      ),
    );
    expect(bLines[2]).toContain(
      `${b2},Second job,event,approved,10000,5000,Dana,`,
    );
    expect(bLines[3]).toContain(
      `${b3},Paid event,event,paid,10000,10000,Harley,`,
    );
    expect((await bCsv(ctx.tMaker, org)).csv).toBe(bookingsCsv.csv);
    expect((await bCsv(ctx.tMaker, otherOrg)).csv).toBe(
      "bookingId,title,kind,status,totalCents,totalPaidCents,participantName,createdAt\r\n",
    );

    const paymentsCsv = await pCsv(ctx.tMaker, org);
    expect(paymentsCsv.filename).toBe(`payments-${org}.csv`);
    expect(paymentsCsv.csv.endsWith("\r\n")).toBe(true);
    const pLines = paymentsCsv.csv.trimEnd().split("\r\n");
    expect(pLines).toHaveLength(4);
    expect(pLines[0]).toBe(
      "paymentId,bookingId,kind,relatedPaymentId,amountCents,mode,reference,status,recordedBy,createdAt",
    );
    expect(pLines[1]).toContain(
      `${b2Pay.paymentId},${b2},payment,,6000,cash,"'=1+1,ref",recorded,`,
    );
    expect(pLines[2]).toMatch(
      new RegExp(
        `^[^,]+,${b2},refund,${b2Pay.paymentId},1000,cash,"refund:=1\\+1,ref:\\d+:\\d+",recorded,`,
      ),
    );
    expect(pLines[3]).toContain(
      `${b3Pay.paymentId},${b3},payment,,10000,bank,full-1,recorded,`,
    );
    expect((await pCsv(ctx.tMaker, org)).csv).toBe(paymentsCsv.csv);
    expect((await pCsv(ctx.tMaker, otherOrg)).csv).toBe(
      "paymentId,bookingId,kind,relatedPaymentId,amountCents,mode,reference,status,recordedBy,createdAt\r\n",
    );

    for (const [actor, rx] of [
      [ctx.tHarley, /insufficient-role/],
      [ctx.tAera, /Not a member/],
    ] as const) {
      await throws(summary(actor, org), rx);
      await throws(bCsv(actor, org), rx);
      await throws(pCsv(actor, org), rx);
    }
  });
});

describe("Phase 6 webhooks", () => {
  test("endpoint CRUD: secret returned once, masked/omitted in list, validation, org isolation, audit", async () => {
    const ctx = await setupUsers();
    const org = await setupOrg(ctx, "Webhook CRUD Lab");
    const secret = "phase6-webhook-secret-0123456789";

    const created = await ctx.tMaker.mutation(
      api.webhooks.endpoints.createWebhookEndpoint,
      {
        organizationId: org,
        url: " https://Webhook.Example.COM/hook?b=2&a=1 ",
        description: "  alerts  ",
        events: ["payment.recorded", "booking.created"],
        secret,
      },
    );
    const id1 = created.endpointId;
    expect(created.secret).toBe(secret);
    const listed = await listHooks(ctx.tMaker, org);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      _id: id1,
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
      { organizationId: org, url: "https://example.org/hook?token=secret123" },
    );
    const id2 = generated.endpointId;
    expect(generated.secret.length).toBeGreaterThanOrEqual(32);
    expect(generated.secret).not.toBe(secret);
    const listedTwo = await listHooks(ctx.tMaker, org);
    expect(listedTwo).toHaveLength(2);
    const genDto = listedTwo.find((e) => e._id === id2);
    expect(genDto).toMatchObject({
      url: "https://example.org/hook?token=secret123",
      description: null,
      active: true,
      events: ["*"],
    });
    expect(genDto).not.toHaveProperty("secret");
    expect(JSON.stringify(listedTwo)).not.toContain(generated.secret);

    const createdAudit = (await auditActions(ctx.t, org)).find(
      (a) => a.action === "webhookEndpoint.created",
    );
    expect(createdAudit?.targetId).toBe(id1);
    expect(createdAudit?.details).not.toContain(secret);
    expect(createdAudit?.details).toContain("https://webhook.example.com/hook");
    expect(createdAudit?.details).not.toContain("b=2");

    const tryCreate = (args: {
      url: string;
      description?: string;
      events?: string[];
      secret?: string;
    }) =>
      ctx.tMaker.mutation(api.webhooks.endpoints.createWebhookEndpoint, {
        organizationId: org,
        ...args,
      });

    for (const [url, rx] of [
      ["http://example.org/hook", /https/],
      ["ftp://example.org/hook", /https/],
      ["https://localhost/hook", /local or private/],
      ["https://127.0.0.1/hook", /local or private/],
      ["https://169.254.169.254/latest/meta-data/", /local or private/],
      ["https://10.0.0.5/hook", /local or private/],
      ["https://192.168.1.5/hook", /local or private/],
      ["https://[::1]/hook", /local or private/],
      ["https://[::ffff:127.0.0.1]/hook", /local or private/],
      ["https://user:pass@example.org/hook", /credentials/],
      ["https://example.org/\npath", /control/],
      ["not a url", /valid https/],
      [`https://example.org/${"a".repeat(2000)}`, /at most/],
    ] as const) {
      await throws(tryCreate({ url }), rx);
    }
    await throws(
      tryCreate({ url: "https://example.org/x", description: "d".repeat(501) }),
      /description/,
    );
    for (const [events, rx] of [
      [[], /at least one/],
      [Array.from({ length: 51 }, (_, i) => `e${i}`), /at most 50/],
      [[""], /events entries/],
      [["bad event"], /event types/],
      [["booking.created", "booking.created"], /duplicate webhook event/],
      [["*", "booking.created"], /only event type/],
    ] as const) {
      await throws(
        tryCreate({ url: "https://example.org/x", events: [...events] }),
        rx,
      );
    }
    for (const [badSecret, rx] of [
      ["short", /32-256/],
      ["a".repeat(31), /32-256/],
      ["x".repeat(257), /32-256/],
      ["ab".repeat(16), /entropy/],
      [`bad\nsecret-${"x".repeat(40)}`, /control/],
    ] as const) {
      await throws(
        tryCreate({ url: "https://example.org/x", secret: badSecret }),
        rx,
      );
    }
    expect(await listHooks(ctx.tMaker, org)).toHaveLength(2);

    await updHook(ctx.tMaker, org, id1, {
      url: "https://hooks.example.org/v2",
      description: "   ",
      active: false,
      events: ["booking.created"],
    });
    expect(
      (await listHooks(ctx.tMaker, org)).find((e) => e._id === id1),
    ).toMatchObject({
      url: "https://hooks.example.org/v2",
      description: null,
      active: false,
      events: ["booking.created"],
    });
    expect(
      (await auditActions(ctx.t, org)).find(
        (a) => a.action === "webhookEndpoint.updated",
      )?.details,
    ).toBe(
      "changed=url,description,active,events url=https://hooks.example.org/v2 events=booking.created active=false",
    );
    await throws(
      updHook(ctx.tMaker, org, id1, { url: "http://bad.example.org" }),
      /https/,
    );

    const rotated = await ctx.tMaker.mutation(
      api.webhooks.endpoints.rotateWebhookSecret,
      { organizationId: org, endpointId: id1 },
    );
    expect(rotated.endpointId).toBe(id1);
    expect(rotated.secret.length).toBeGreaterThanOrEqual(32);
    expect(rotated.secret).not.toBe(secret);
    expect((await getDoc(ctx, "webhookEndpoints", id1))?.secret).toBe(
      rotated.secret,
    );
    expect(JSON.stringify(await listHooks(ctx.tMaker, org))).not.toContain(
      rotated.secret,
    );
    const rotateAudit = (await auditActions(ctx.t, org)).find(
      (a) => a.action === "webhookEndpoint.secretRotated",
    );
    expect(rotateAudit?.targetId).toBe(id1);
    expect(rotateAudit?.details).not.toContain(rotated.secret);
    expect(rotateAudit?.details).not.toContain(secret);

    await throws(listHooks(ctx.tHarley, org), /insufficient-role/);
    await throws(listHooks(ctx.tAera, org), /Not a member/);
    await throws(
      updHook(ctx.tHarley, org, id1, { active: true }),
      /insufficient-role/,
    );
    const otherOrg = await createOrg(ctx, "Other Webhook Org");
    await throws(
      updHook(ctx.tMaker, otherOrg, id1, { active: true }),
      /not found in this organization/,
    );
    await throws(
      delHook(ctx.tMaker, otherOrg, id1),
      /not found in this organization/,
    );

    expect(await delHook(ctx.tMaker, org, id2)).toEqual({
      deleted: true,
      cascadeScheduled: true,
    });
    expect((await listHooks(ctx.tMaker, org)).map((e) => e._id)).toEqual([id1]);
    const deleteAudit = (await auditActions(ctx.t, org)).find(
      (a) => a.action === "webhookEndpoint.deleted",
    );
    expect(deleteAudit?.targetId).toBe(id2);
    expect(deleteAudit?.details).not.toContain(generated.secret);
    expect(deleteAudit?.details).not.toContain("token=secret123");
    expect(deleteAudit?.details).toContain("https://example.org/hook");
    await flushScheduledFunctions(ctx.t);
  });

  test("outbox fanout to matching endpoints, dedup on replay, signed delivery action, backoff/deadletter", async () => {
    const { ctx, org, eventTypeId } = await setupShopLab(
      "Webhook Fanout Lab",
      "fanout-event",
    );
    const hook = (url: string, sec: string, evs?: string[]) =>
      mkHook(ctx.tMaker, org, url, sec, evs);
    const getD = (id: Id<"webhookDeliveries">) =>
      getDoc(ctx, "webhookDeliveries", id);
    const patchD = (
      id: Id<"webhookDeliveries">,
      p: Partial<Doc<"webhookDeliveries">>,
    ) => patchDoc(ctx, "webhookDeliveries", id, p);

    const { endpointId: allId } = await hook(
      "https://example.org/all",
      "all-secret-0123456789abcdefghijkl",
    );
    const { endpointId: matchId } = await hook(
      "https://example.org/match",
      "match-secret-0123456789abcdefghijk",
      ["booking.created"],
    );
    const { endpointId: otherId } = await hook(
      "https://example.org/payment",
      "payment-secret-0123456789abcdefghij",
      ["payment.recorded"],
    );
    const { endpointId: inactiveId } = await hook(
      "https://example.org/inactive",
      "inactive-secret-0123456789abcdefgh",
    );
    await updHook(ctx.tMaker, org, inactiveId, { active: false });
    const otherOrg = await createOrg(ctx, "Other Fanout Org");
    const { endpointId: otherOrgEpId } = await mkHook(
      ctx.tMaker,
      otherOrg,
      "https://example.org/other-org",
      "other-org-secret-0123456789abcdefgh",
    );

    const bId = await bookTicket(
      ctx.tHarley,
      org,
      eventTypeId,
      "Fanout booking",
    );
    const bookingEvent = await ctx.t.run(async (c) => {
      const ev = (
        await c.db
          .query("domainEvents")
          .withIndex("by_org", (q) => q.eq("organizationId", org))
          .collect()
      ).find((e) => e.eventType === "booking.created" && e.aggregateId === bId);
      if (!ev) throw new Error("booking.created event missing");
      return ev;
    });
    const eventNow = Date.now() + 60_000;
    expect(await processOutbox(ctx, eventNow)).toMatchObject({
      processed: 1,
      failed: 0,
    });

    const afterCreate = await orgDeliveries(ctx, org);
    expect(afterCreate).toHaveLength(2);
    expect(afterCreate.map((d) => d.endpointId).sort()).toEqual(
      [allId, matchId].sort(),
    );
    for (const d of afterCreate) {
      expect(d).toMatchObject({
        organizationId: org,
        eventId: String(bookingEvent._id),
        eventType: "booking.created",
        payload: bookingEvent.payload,
        status: "pending",
        attempts: 0,
        nextAttemptAt: eventNow,
      });
    }
    expect(
      afterCreate.some(
        (d) => d.endpointId === inactiveId || d.endpointId === otherId,
      ),
    ).toBe(false);
    expect(await orgDeliveries(ctx, otherOrg)).toHaveLength(0);

    await patchDoc(ctx, "domainEvents", bookingEvent._id, {
      consumedAt: 0,
      nextAttemptAt: 0,
    });
    expect(await processOutbox(ctx, eventNow + 1000)).toMatchObject({
      processed: 1,
      failed: 0,
    });
    expect(await orgDeliveries(ctx, org)).toHaveLength(2);

    await pay(ctx.tMaker, org, bId, 5000, "cash", "wh-pay-1");
    expect(await processOutbox(ctx, eventNow + 2000)).toMatchObject({
      processed: 1,
      failed: 0,
    });
    const allDelivs = await orgDeliveries(ctx, org);
    expect(allDelivs).toHaveLength(4);
    expect(allDelivs.filter((d) => d.endpointId === allId)).toHaveLength(2);
    expect(allDelivs.filter((d) => d.endpointId === matchId)).toHaveLength(1);
    expect(allDelivs.filter((d) => d.endpointId === otherId)).toHaveLength(1);

    const listDeliv = (
      a: TestActor,
      extra?: { endpointId?: Id<"webhookEndpoints">; limit?: number },
    ) =>
      a.query(api.webhooks.endpoints.listWebhookDeliveries, {
        organizationId: org,
        ...extra,
      });
    const listedDelivs = await listDeliv(ctx.tMaker);
    expect(listedDelivs).toHaveLength(4);
    for (const row of listedDelivs) {
      expect(row).not.toHaveProperty("payload");
      expect(row).not.toHaveProperty("secret");
    }
    const matchDelivs = await listDeliv(ctx.tMaker, { endpointId: matchId });
    expect(matchDelivs).toHaveLength(1);
    expect(matchDelivs[0]).toMatchObject({
      endpointId: matchId,
      eventType: "booking.created",
      status: "pending",
    });
    await throws(
      listDeliv(ctx.tMaker, { endpointId: otherOrgEpId }),
      /not found in this organization/,
    );
    await throws(listDeliv(ctx.tHarley), /insufficient-role/);
    await throws(listDeliv(ctx.tAera), /Not a member/);
    await throws(listDeliv(ctx.tMaker, { limit: 0 }), /limit/);

    const claim = (limit: number, now: number) =>
      ctx.t.mutation(internal.webhooks.delivery.claimDueWebhookDeliveries, {
        limit,
        now,
      });
    expect((await claim(10, eventNow - 1)).deliveries).toHaveLength(0);
    const claimed = await claim(10, eventNow + 2000);
    expect(claimed.deliveries).toHaveLength(4);
    expect(claimed.endpoints.map((e) => e._id).sort()).toEqual(
      [allId, matchId, otherId].sort(),
    );
    expect(claimed.endpoints.find((e) => e._id === allId)?.secret).toBe(
      "all-secret-0123456789abcdefghijkl",
    );
    const due = claimed.deliveries;
    expect(
      due.slice(0, 2).every((d) => d.eventType === "booking.created"),
    ).toBe(true);
    expect(due.slice(2).every((d) => d.eventType === "payment.recorded")).toBe(
      true,
    );
    for (const r of due)
      expect(r.leaseUntil).toBe(eventNow + 2000 + 60_000 + 10 * 20_000);
    await throws(claim(0, eventNow), /limit/);
    for (const r of due) await patchD(r._id, { leaseUntil: undefined });
    await flushScheduledFunctions(ctx.t);

    const calls: Array<{
      url: string;
      method?: string;
      headers: Record<string, string>;
      body: string;
      redirect?: RequestRedirect;
      signal?: AbortSignal | null;
    }> = [];
    const actionResult = await withMockFetch(
      (async (input: RequestInfo | URL, init?: RequestInit) => {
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
        return { ok, status: ok ? 200 : 500 } as Response;
      }) as typeof fetch,
      () =>
        ctx.t.action(internal.webhooks.delivery.dispatchDueWebhookDeliveries, {
          limit: 2,
          now: eventNow,
        }),
    );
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
      const h = call.headers;
      expect(call.method).toBe("POST");
      expect(call.redirect).toBe("manual");
      expect(call.signal).toBeInstanceOf(AbortSignal);
      expect(h["content-type"]).toBe("application/json");
      expect(h["x-fablab-event"]).toBe("booking.created");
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
      expect(h["x-fablab-event"]).toBe(envelope.eventType);
      expect(h["x-fablab-event-id"]).toBe(envelope.eventId);
      expect(h["x-fablab-delivery"]).toBe(envelope.deliveryId);
      expect(h["x-fablab-signature"]).toBe(
        signWebhookPayload(callSecret, Math.floor(eventNow / 1000), call.body),
      );
      expect(
        verifyWebhookSignature(
          callSecret,
          h["x-fablab-signature"] as string,
          call.body,
          { nowSeconds: Math.floor(eventNow / 1000) },
        ),
      ).toBe(true);
    }

    const afterAction = await orgDeliveries(ctx, org);
    const failRow = afterAction.find(
      (d) => d.endpointId === allId && d.eventType === "booking.created",
    );
    const matchRow = afterAction.find(
      (d) => d.endpointId === matchId && d.eventType === "booking.created",
    );
    expect(matchRow).toMatchObject({ status: "delivered", attempts: 1 });
    expect(matchRow?.leaseUntil).toBeUndefined();
    expect(failRow).toMatchObject({
      status: "failed",
      attempts: 1,
      lastError: "HTTP 500",
      nextAttemptAt: eventNow + 30_000,
    });
    expect(failRow?.leaseUntil).toBeUndefined();

    if (!failRow) throw new Error("failed delivery missing");
    const failId = failRow._id;
    const dueAfterClaim = await claim(10, eventNow + 2000);
    expect(dueAfterClaim.deliveries.map((d) => d.eventType)).toEqual([
      "payment.recorded",
      "payment.recorded",
    ]);
    for (const r of dueAfterClaim.deliveries)
      await patchD(r._id, { leaseUntil: undefined });

    const recordRes = (success: boolean, now: number, statusCode?: number) =>
      ctx.t.mutation(internal.webhooks.delivery.recordWebhookDeliveryResult, {
        deliveryId: failId,
        success,
        ...(statusCode !== undefined ? { statusCode } : {}),
        ...(success ? {} : { error: "Service unavailable" }),
        now,
      });

    let failureNow = eventNow + 30_000;
    for (const [attempt, delay, statusCode] of [
      [2, 60_000, 503],
      [3, 120_000, undefined],
      [4, 240_000, undefined],
    ] as const) {
      expect(await recordRes(false, failureNow, statusCode)).toMatchObject({
        attempt,
        status: "failed",
        ...(attempt === 2 ? { deadLettered: false } : {}),
      });
      expect((await getD(failId))?.nextAttemptAt).toBe(failureNow + delay);
      failureNow += delay;
    }
    expect(await recordRes(false, failureNow)).toMatchObject({
      attempt: 5,
      status: "deadLetter",
      deadLettered: true,
    });
    const deadRow = await getD(failId);
    expect(deadRow).toMatchObject({
      status: "deadLetter",
      attempts: 5,
      nextAttemptAt: failureNow,
    });
    expect(deadRow?.lastError).toMatch(
      /dead-lettered after 5 attempts: Service unavailable/,
    );
    expect(await recordRes(true, failureNow + 1)).toMatchObject({
      status: "deadLetter",
      finalized: true,
    });

    const audit = await auditActions(ctx.t, org);
    for (const action of [
      "webhookDelivery.delivered",
      "webhookDelivery.failed",
      "webhookDelivery.deadLettered",
    ]) {
      expect(audit.some((a) => a.action === action)).toBe(true);
    }

    expect(await delHook(ctx.tMaker, org, allId)).toEqual({
      deleted: true,
      cascadeScheduled: true,
    });
    expect(await getDoc(ctx, "webhookEndpoints", allId)).toBeNull();
    await flushScheduledFunctions(ctx.t);
    const afterCascade = await orgDeliveries(ctx, org);
    expect(afterCascade).toHaveLength(2);
    expect(afterCascade.some((d) => d.endpointId === allId)).toBe(false);
  });
});

describe("Phase 6 provider payments (payment intents)", () => {
  test("payment intents: create/cancel/settle/fail, caps incl. reservations, idempotency, audit", async () => {
    const { ctx, org, eventTypeId } = await setupShopLab(
      "Intent Lab",
      "intent-event",
    );
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const dana = await createExtraUser(
      ctx,
      "4",
      "Dana",
      "delivered+dana@resend.dev",
    );
    await addMember(ctx, org, dana.id);
    const mi = (
      a: TestActor,
      b: Id<"bookings">,
      amt: number,
      p: "stub" | "manual",
    ) => mkIntent(a, org, b, amt, p);
    const ci = (a: TestActor, id: Id<"paymentIntents">) =>
      cancelIntent(a, org, id);
    const py = (
      a: TestActor,
      b: Id<"bookings">,
      amt: number,
      m: "cash" | "gcash",
      ref: string,
    ) => pay(a, org, b, amt, m, ref);
    const getP = (id: Id<"payments">) => getDoc(ctx, "payments", id);
    const getPI = (id: Id<"paymentIntents">) =>
      getDoc(ctx, "paymentIntents", id);

    const b1 = await bookTicket(
      ctx.tHarley,
      org,
      eventTypeId,
      "Intent booking",
    );
    await approve(ctx, org, b1);

    for (const amt of [0, -1, 1.5]) {
      await throws(
        mi(ctx.tHarley, b1, amt, "stub"),
        /amountCents|positive|integer/,
      );
    }
    await throws(mi(dana.t, b1, 1000, "stub"), /insufficient-role/);

    const iA = await mi(ctx.tHarley, b1, 4000, "stub");
    expect(iA).toMatchObject({
      status: "requiresAction",
      externalRef: `stub:${iA.intentId}`,
    });
    const iB = await mi(ctx.tHarley, b1, 6000, "manual");
    expect(iB.externalRef).toBe(`manual:${iB.intentId}`);
    await throws(mi(ctx.tHarley, b1, 1, "stub"), /remaining booking balance/);

    await throws(ci(dana.t, iB.intentId), /insufficient-role/);
    await throws(ci(ctx.tAera, iB.intentId), /Not a member/);
    expect(await ci(ctx.tHarley, iB.intentId)).toEqual({
      intentId: iB.intentId,
      status: "cancelled",
    });
    await throws(
      ci(ctx.tHarley, iB.intentId),
      /Cannot cancel payment intent in status cancelled/,
    );

    const iC = await mi(ctx.tMaker, b1, 6000, "manual");
    expect(iC.status).toBe("requiresAction");
    expect(iC.externalRef).toBe(`manual:${iC.intentId}`);

    const settle = (intentId: Id<"paymentIntents">) =>
      ctx.t.mutation(internal.bookings.paymentIntents.settlePaymentIntent, {
        intentId,
      });

    const sA = await settle(iA.intentId);
    expect(sA).toMatchObject({
      intentId: iA.intentId,
      status: "succeeded",
      totalPaidCents: 4000,
      bookingStatus: "approved",
      deduplicated: false,
    });
    expect(await getP(sA.paymentId)).toMatchObject({
      organizationId: org,
      bookingId: b1,
      kind: "payment",
      amountCents: 4000,
      mode: "card",
      reference: iA.externalRef,
      status: "recorded",
      recordedBy: harleyId,
    });
    const iARow = await getPI(iA.intentId);
    expect(iARow).toMatchObject({
      status: "succeeded",
      settledPaymentId: sA.paymentId,
    });
    expect(iARow?.expiresAt).toBeGreaterThan(Date.now());
    expect(await settle(iA.intentId)).toMatchObject({
      status: "succeeded",
      paymentId: sA.paymentId,
      totalPaidCents: 4000,
      deduplicated: true,
    });
    expect(
      await ctx.t.run((c) =>
        c.db
          .query("payments")
          .withIndex("by_booking", (q) => q.eq("bookingId", b1))
          .collect(),
      ),
    ).toHaveLength(1);

    const sC = await settle(iC.intentId);
    expect(sC).toMatchObject({
      status: "succeeded",
      totalPaidCents: 10_000,
      bookingStatus: "paid",
    });
    expect(await getP(sC.paymentId)).toMatchObject({
      amountCents: 6000,
      mode: "other",
      reference: iC.externalRef,
      status: "recorded",
    });
    expect(await getDoc(ctx, "bookings", b1)).toMatchObject({
      status: "paid",
      totalPaidCents: 10_000,
    });
    const payEvents = await ctx.t.run(async (c) =>
      (
        await c.db
          .query("domainEvents")
          .withIndex("by_org", (q) => q.eq("organizationId", org))
          .collect()
      ).filter((e) => e.eventType === "payment.recorded"),
    );
    expect(payEvents).toHaveLength(2);
    expect(JSON.parse(payEvents[0]?.payload ?? "{}")).toMatchObject({
      verified: true,
      amountCents: 4000,
    });

    await throws(mi(ctx.tHarley, b1, 1, "stub"), /cannot receive payments/);

    const b2 = await bookTicket(
      ctx.tHarley,
      org,
      eventTypeId,
      "Intent booking 2",
    );
    await approve(ctx, org, b2);
    const { intentId: iD } = await mi(ctx.tHarley, b2, 3000, "manual");
    const failIntent = (reason?: string) =>
      ctx.t.mutation(internal.bookings.paymentIntents.failPaymentIntent, {
        intentId: iD,
        ...(reason !== undefined ? { reason } : {}),
      });
    expect(await failIntent("Card declined")).toEqual({
      intentId: iD,
      status: "failed",
    });
    expect(await getPI(iD)).toMatchObject({
      status: "failed",
      lastError: "Card declined",
    });
    await throws(failIntent(), /Cannot fail payment intent in status failed/);
    await throws(settle(iD), /Cannot settle payment intent in status failed/);
    await throws(
      ci(ctx.tHarley, iD),
      /Cannot cancel payment intent in status failed/,
    );

    const unverified = await py(ctx.tHarley, b2, 2000, "gcash", "unverified-1");
    expect(unverified.paymentStatus).toBe("unverified");
    await throws(
      mi(ctx.tHarley, b2, 9000, "stub"),
      /remaining booking balance/,
    );
    const { intentId: iE } = await mi(ctx.tHarley, b2, 8000, "stub");
    await throws(ci(dana.t, iE), /insufficient-role/);
    expect((await ci(ctx.tMaker, iE)).status).toBe("cancelled");
    const { intentId: iF } = await mi(ctx.tHarley, b2, 8000, "manual");
    await throws(
      py(ctx.tMaker, b2, 1, "cash", "too-much"),
      /remaining booking balance/,
    );
    await ci(ctx.tHarley, iF);
    expect(await py(ctx.tMaker, b2, 1, "cash", "fits-now")).toMatchObject({
      totalPaidCents: 1,
      bookingStatus: "approved",
      paymentStatus: "recorded",
    });

    await ctx.t.run((c) =>
      c.db.insert("paymentIntents", {
        organizationId: org,
        bookingId: b2,
        provider: "stub",
        amountCents: 10_000,
        status: "requiresAction",
        createdBy: harleyId,
        externalRef: "stub:expired-intent",
        expiresAt: Date.now() - 1_000,
      }),
    );
    expect(
      await py(ctx.tMaker, b2, 100, "cash", "after-expired-intent"),
    ).toMatchObject({
      paymentStatus: "recorded",
      bookingStatus: "approved",
      totalPaidCents: 101,
    });

    const otherOrg = await createOrg(ctx, "Other Intent Org");
    await throws(
      mkIntent(ctx.tMaker, otherOrg, b2, 1, "stub"),
      /not found in this organization/,
    );

    const auditRows = await auditActions(ctx.t, org);
    expect(auditRows.map((a) => a.action)).toEqual(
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
    const { ctx, org, eventTypeId, occurrence } = await setupShopLab(
      "Authz Phase 6",
      "authz-event",
    );
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const bId = await bookTicket(
      ctx.tHarley,
      org,
      eventTypeId,
      "Authz booking",
      occurrence,
    );
    const { intentId: iId } = await mkIntent(
      ctx.tHarley,
      org,
      bId,
      1000,
      "stub",
    );
    const { endpointId: epId } = await mkHook(
      ctx.tMaker,
      org,
      "https://example.org/authz",
      "authz-secret-0123456789abcdefghijkl",
    );
    const o = { organizationId: org };
    const epArg = { ...o, endpointId: epId };
    const annArg = {
      ...o,
      occurrenceId: occurrence._id,
      title: "Hi",
      message: "Body",
    };
    const hookArg = {
      ...o,
      url: "https://example.org/new",
      secret: "new-secret-0123456789abcdefghijklmno",
    };
    const updArg = { ...epArg, active: false };
    const prefArg = { ...o, remindersOptOut: true, announcementsOptOut: false };
    const piArg = {
      ...o,
      bookingId: bId,
      amountCents: 1000,
      provider: "stub" as const,
    };
    const ciArg = { ...o, intentId: iId };

    const staffCalls = (a: Actor) => [
      () => a.mutation(api.notify.announcements.sendAnnouncement, annArg),
      () => a.query(api.reporting.exports.getOrgAnalyticsSummary, o),
      () => a.query(api.reporting.exports.exportBookingsCsv, o),
      () => a.query(api.reporting.exports.exportPaymentsCsv, o),
      () => a.mutation(api.webhooks.endpoints.createWebhookEndpoint, hookArg),
      () => a.query(api.webhooks.endpoints.listWebhookEndpoints, o),
      () => a.mutation(api.webhooks.endpoints.updateWebhookEndpoint, updArg),
      () => a.mutation(api.webhooks.endpoints.rotateWebhookSecret, epArg),
      () => a.mutation(api.webhooks.endpoints.deleteWebhookEndpoint, epArg),
      () => a.query(api.webhooks.endpoints.listWebhookDeliveries, o),
    ];
    const memberCalls = (a: Actor) => [
      () => a.query(api.notify.preferences.getMyNotificationPreferences, o),
      () =>
        a.mutation(
          api.notify.preferences.setMyNotificationPreferences,
          prefArg,
        ),
      () => a.mutation(api.bookings.paymentIntents.createPaymentIntent, piArg),
      () => a.mutation(api.bookings.paymentIntents.cancelPaymentIntent, ciArg),
    ];

    for (const c of [...staffCalls(ctx.t), ...memberCalls(ctx.t)]) {
      await throws(c(), /Unauthenticated/);
    }
    for (const c of [...staffCalls(ctx.tAera), ...memberCalls(ctx.tAera)]) {
      await throws(c(), /Not a member/);
    }
    for (const c of staffCalls(ctx.tHarley))
      await throws(c(), /insufficient-role/);
    for (const profileId of [harleyId, ctx.makerId]) {
      await ctx.t.mutation(internal.identity.profiles.setProfileBanState, {
        profileId,
        suspended: true,
        reason: "phase6 authz test",
      });
    }
    for (const c of staffCalls(ctx.tMaker)) await throws(c(), /suspended/);
    for (const c of memberCalls(ctx.tHarley)) await throws(c(), /suspended/);
  });

  test("webhooks.manage is owner/admin only: staff denied, admin allowed", async () => {
    const ctx = await setupUsers();
    const org = await setupOrg(ctx, "Webhook Policy Lab");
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
    await addMember(ctx, org, staff.id, "staff");
    await addMember(ctx, org, admin.id, "admin");
    const ep = await mkHook(
      ctx.tMaker,
      org,
      "https://example.org/policy-hook",
      "policy-secret-0123456789abcdefghijkl",
    );
    const o = { organizationId: org };
    const epArg = { ...o, endpointId: ep.endpointId };
    for (const c of [
      () => listHooks(staff.t, org),
      () =>
        mkHook(
          staff.t,
          org,
          "https://example.org/staffer",
          "staffer-secret-0123456789abcdefghijklm",
        ),
      () => updHook(staff.t, org, ep.endpointId, { active: false }),
      () => staff.t.mutation(api.webhooks.endpoints.rotateWebhookSecret, epArg),
      () => staff.t.query(api.webhooks.endpoints.listWebhookDeliveries, o),
      () => delHook(staff.t, org, ep.endpointId),
    ]) {
      await throws(c(), /insufficient-role/);
    }
    expect((await listHooks(admin.t, org)).map((e) => e._id)).toEqual([
      ep.endpointId,
    ]);
    const adminRotated = await admin.t.mutation(
      api.webhooks.endpoints.rotateWebhookSecret,
      epArg,
    );
    expect(adminRotated.secret.length).toBeGreaterThanOrEqual(32);
    expect(adminRotated.secret).not.toBe(ep.secret);
    await flushScheduledFunctions(ctx.t);
  });
});

describe("Phase 6 review regression fixes", () => {
  test("payment replay is idempotent after confirm and auto-paid; conflicting amount/booking throws", async () => {
    const { ctx, org, eventTypeId } = await setupShopLab(
      "Payment Replay Lab",
      "replay-event",
    );
    const countPay = (bId: Id<"bookings">) =>
      ctx.t.run((c) =>
        c.db
          .query("payments")
          .withIndex("by_booking", (q) => q.eq("bookingId", bId))
          .collect(),
      );

    const b1 = await bookTicket(
      ctx.tHarley,
      org,
      eventTypeId,
      "Replay after confirm",
    );
    const first = await pay(
      ctx.tHarley,
      org,
      b1,
      4000,
      "gcash",
      "replay-confirm-1",
    );
    expect(first.paymentStatus).toBe("unverified");
    expect(
      (
        await ctx.tMaker.mutation(api.bookings.payments.confirmPayment, {
          organizationId: org,
          paymentId: first.paymentId,
        })
      ).totalPaidCents,
    ).toBe(4000);
    await expect(
      pay(ctx.tHarley, org, b1, 4000, "gcash", "replay-confirm-1"),
    ).resolves.toMatchObject({
      paymentId: first.paymentId,
      paymentStatus: "recorded",
      deduplicated: true,
    });
    expect(await countPay(b1)).toHaveLength(1);

    const b2 = await bookTicket(
      ctx.tHarley,
      org,
      eventTypeId,
      "Replay after paid",
    );
    await approve(ctx, org, b2);
    const paid = await pay(
      ctx.tMaker,
      org,
      b2,
      10_000,
      "cash",
      "replay-paid-1",
    );
    expect(paid.bookingStatus).toBe("paid");
    expect(
      await pay(ctx.tMaker, org, b2, 10_000, "cash", "replay-paid-1"),
    ).toMatchObject({
      paymentId: paid.paymentId,
      totalPaidCents: 10_000,
      bookingStatus: "paid",
      paymentStatus: "recorded",
      deduplicated: true,
    });
    expect(await countPay(b2)).toHaveLength(1);

    await throws(
      pay(ctx.tMaker, org, b2, 5000, "cash", "replay-paid-1"),
      /Duplicate payment reference/,
    );
    const b3 = await bookTicket(
      ctx.tHarley,
      org,
      eventTypeId,
      "Replay conflict booking",
    );
    await throws(
      pay(ctx.tMaker, org, b3, 10_000, "cash", "replay-paid-1"),
      /Duplicate payment reference/,
    );
    await flushScheduledFunctions(ctx.t);
  });

  test("occurrence cancel and event-type archive cancel queued announcement notifications", async () => {
    const ctx = await setupUsers();
    const org = await setupOrg(ctx, "Occurrence Notify Lab");

    const verifyCancel = async (
      slug: string,
      title: string,
      triggerCancel: (
        ev: Awaited<ReturnType<typeof createEvent>>,
      ) => Promise<unknown>,
      checkNoDeliveries = false,
    ) => {
      const ev = await createEvent(ctx, org, slug);
      const occId = ev.occurrence._id;
      await regOcc(ctx.tHarley, org, occId);
      const sent = await ctx.tMaker.mutation(
        api.notify.announcements.sendAnnouncement,
        {
          organizationId: org,
          occurrenceId: occId,
          title,
          message: "Body",
        },
      );
      expect(sent.recipientCount).toBe(1);
      const notif = await ctx.t.run(
        async (c) =>
          (
            await c.db
              .query("notifications")
              .withIndex("by_org_aggregate", (q) =>
                q
                  .eq("organizationId", org)
                  .eq("aggregateType", "occurrence")
                  .eq("aggregateId", occId),
              )
              .collect()
          )[0],
      );
      if (!notif) throw new Error("announcement notification missing");
      expect(notif.status).toBe("pending");
      await triggerCancel(ev);
      expect(await getDoc(ctx, "notifications", notif._id)).toMatchObject({
        status: "cancelled",
        lastError: "Aggregate cancelled",
      });
      expect(
        await ctx.t.mutation(internal.notify.queue.deliverDueNotifications, {
          now: Date.now() + 60_000,
        }),
      ).toMatchObject({ processed: 0, sent: 0 });
      if (checkNoDeliveries) {
        expect(
          await ctx.t.run((c) =>
            c.db.query("notificationDeliveries").collect(),
          ),
        ).toHaveLength(0);
      }
    };

    await verifyCancel(
      "cancel-ann",
      "Cancel me",
      (ev) =>
        ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
          organizationId: org,
          occurrenceId: ev.occurrence._id,
        }),
      true,
    );
    await verifyCancel("archive-ann", "Archive me", (ev) =>
      ctx.tMaker.mutation(api.events.eventTypes.archiveEventType, {
        organizationId: org,
        eventTypeId: ev.eventTypeId,
      }),
    );
    await flushScheduledFunctions(ctx.t);
  });

  test("outbox failure backoff uses prior attempt counts (30/60/120/240s)", async () => {
    const ctx = await setupUsers();
    const org = await setupOrg(ctx, "Outbox Backoff Lab");
    const eventId = await ctx.t.run((c) =>
      c.db.insert("domainEvents", {
        organizationId: org,
        aggregateType: "test",
        aggregateId: "backoff",
        eventType: "constructor",
        payload: "{}",
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
      }),
    );
    let now = Date.now() + 10 * 60_000;
    for (const [attempt, delay] of [
      [1, 30_000],
      [2, 60_000],
      [3, 120_000],
      [4, 240_000],
    ] as const) {
      expect(await processOutbox(ctx, now)).toMatchObject({
        failed: 1,
        deadLettered: 0,
      });
      const row = await getDoc(ctx, "domainEvents", eventId);
      expect(row?.attempts).toBe(attempt);
      expect(row?.nextAttemptAt).toBe(now + delay);
      now = row?.nextAttemptAt ?? now;
    }
    expect(await processOutbox(ctx, now)).toMatchObject({
      failed: 1,
      deadLettered: 1,
    });
    expect(await getDoc(ctx, "domainEvents", eventId)).toMatchObject({
      attempts: 5,
      consumedAt: now,
    });
  });

  test("announcements reject control chars, allow newline/tab, skip suspended members, cap recipients", async () => {
    const ctx = await setupUsers();
    const org = await setupOrg(ctx, "Announcement Bounds Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const dana = await createExtraUser(
      ctx,
      "11",
      "Dana",
      "delivered+dana-bounds@resend.dev",
    );
    await addMember(ctx, org, dana.id);
    const ev = await createEvent(ctx, org, "ann-bounds");
    for (const actor of [ctx.tHarley, dana.t])
      await regOcc(actor, org, ev.occurrence._id);
    await ctx.t.mutation(internal.identity.profiles.setProfileBanState, {
      profileId: dana.id,
      suspended: true,
      reason: "announcement regression test",
    });

    const send = (
      occurrenceId: Id<"occurrences">,
      title: string,
      message: string,
    ) =>
      ctx.tMaker.mutation(api.notify.announcements.sendAnnouncement, {
        organizationId: org,
        occurrenceId,
        title,
        message,
      });

    for (const [title, message] of [
      ["Bad\u0000Title", "Body"],
      ["Title", "Line\rBreak"],
    ] as const) {
      await throws(send(ev.occurrence._id, title, message), /control/);
    }

    expect(
      (await send(ev.occurrence._id, "Line1\nLine2\tTab", "Hello\nWorld\tTab"))
        .recipientCount,
    ).toBe(1);
    const notifs = await orgNotifs(ctx, org);
    expect(notifs).toHaveLength(1);
    expect(notifs[0]?.recipientProfileId).toBe(harleyId);
    expect(notifs.some((n) => n.recipientProfileId === dana.id)).toBe(false);

    const evCap = await createEvent(ctx, org, "ann-cap", { capacity: 600 });
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 501; i++) {
        await c.db.insert("registrations", {
          organizationId: org,
          occurrenceId: evCap.occurrence._id,
          eventTypeId: evCap.eventTypeId,
          participantProfileId: harleyId,
          status: "registered",
        });
      }
    });
    await throws(
      send(evCap.occurrence._id, "Too many", "Body"),
      /too many recipients for a single announcement/,
    );
    expect(
      (await ctx.t.run((c) => c.db.query("commsAnnouncements").collect())).some(
        (a) => a.occurrenceId === evCap.occurrence._id,
      ),
    ).toBe(false);
    await flushScheduledFunctions(ctx.t);
  });

  test("webhook delivery revalidates endpoint URL, rejects redirects, and records timeout errors", async () => {
    const { ctx, org, eventTypeId } = await setupShopLab(
      "Delivery Safety Lab",
      "delivery-safe",
    );
    const { endpointId: epId } = await mkHook(
      ctx.tMaker,
      org,
      "https://example.org/safe",
      "delivery-secret-0123456789abcdefghij",
      ["booking.created"],
    );
    await bookTicket(ctx.tHarley, org, eventTypeId, "Safety booking");
    const eventNow = Date.now() + 60_000;
    await processOutbox(ctx, eventNow);
    const dId = (await orgDeliveries(ctx, org))[0]?._id;
    if (!dId) throw new Error("delivery missing");
    const getD = () => getDoc(ctx, "webhookDeliveries", dId);

    const calls: Array<{
      url: string;
      redirect?: RequestRedirect;
      signal?: AbortSignal | null;
    }> = [];
    let scenario: "reject" | "redirect" | "timeout" = "reject";
    await withMockFetch(
      (async (input: RequestInfo | URL, init?: RequestInit) => {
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
          const err = new Error("The operation was aborted due to timeout");
          err.name = "TimeoutError";
          throw err;
        }
        return (
          scenario === "redirect"
            ? { ok: false, status: 302 }
            : { ok: true, status: 200 }
        ) as Response;
      }) as typeof fetch,
      async () => {
        const dispatch = () =>
          ctx.t.action(
            internal.webhooks.delivery.dispatchDueWebhookDeliveries,
            {
              limit: 5,
              now: eventNow,
            },
          );
        await patchDoc(ctx, "webhookEndpoints", epId, {
          url: "http://127.0.0.1/hook",
        });
        expect(await dispatch()).toMatchObject({ processed: 1, failed: 1 });
        expect(calls).toHaveLength(0);
        let row = await getD();
        expect(row).toMatchObject({ status: "failed", attempts: 1 });
        expect(row?.lastError).toMatch(/Invalid webhook URL/);

        await patchDoc(ctx, "webhookEndpoints", epId, {
          url: "https://example.org/redirect",
        });
        for (const [mode, idx, rx] of [
          ["redirect", 0, /Redirect not allowed \(HTTP 302\)/],
          ["timeout", 1, /timeout/i],
        ] as const) {
          await patchDoc(ctx, "webhookDeliveries", dId, {
            status: "pending",
            attempts: 0,
            nextAttemptAt: eventNow,
            leaseUntil: undefined,
            lastError: undefined,
          });
          scenario = mode;
          expect(await dispatch()).toMatchObject({ processed: 1, failed: 1 });
          expect(calls).toHaveLength(idx + 1);
          expect(calls[idx]?.redirect).toBe("manual");
          expect(calls[idx]?.signal).toBeInstanceOf(AbortSignal);
          row = await getD();
          expect(row?.lastError).toMatch(rx);
        }
      },
    );
    await flushScheduledFunctions(ctx.t);
  });

  test("webhook claims lease rows, enforce fair pending/failed quotas, ignore stale leases, and no-op after endpoint delete", async () => {
    const ctx = await setupUsers();
    const org = await setupOrg(ctx, "Lease Lab");
    const { endpointId: epId } = await mkHook(
      ctx.tMaker,
      org,
      "https://example.org/lease",
      "lease-secret-0123456789abcdefghijkl",
    );
    const getD = (id: Id<"webhookDeliveries">) =>
      getDoc(ctx, "webhookDeliveries", id);
    const now = Date.now() + 1_000_000;
    const seeded = await ctx.t.run(async (c) => {
      const pendingIds = await Promise.all(
        [0, 1].map((i) =>
          mkDelivery(c, org, epId, `lease-p-${i}`, {
            nextAttemptAt: now - 20 + i * 10,
          }),
        ),
      );
      const failedIds = await Promise.all(
        [0, 1, 2].map((i) =>
          mkDelivery(c, org, epId, `lease-f-${i}`, {
            status: "failed",
            attempts: 1,
            nextAttemptAt: now - 300 + i * 100,
          }),
        ),
      );
      const leasedId = await mkDelivery(c, org, epId, "lease-active", {
        nextAttemptAt: now - 5,
        leaseUntil: now + 5000,
      });
      return { pendingIds, failedIds, leasedId };
    });

    const claim = (limit: number, ts: number) =>
      ctx.t.mutation(internal.webhooks.delivery.claimDueWebhookDeliveries, {
        limit,
        now: ts,
      });
    const claimed = await claim(4, now);
    expect(claimed.deliveries).toHaveLength(4);
    const claimedIds = claimed.deliveries.map((d) => d._id);
    expect(seeded.pendingIds.every((id) => claimedIds.includes(id))).toBe(true);
    expect(
      seeded.failedIds.filter((id) => claimedIds.includes(id)),
    ).toHaveLength(2);
    expect(claimedIds).not.toContain(seeded.leasedId);
    for (const r of claimed.deliveries)
      expect(r.leaseUntil).toBe(now + 140_000);
    expect(claimed.endpoints.find((e) => e._id === epId)?.secret).toBe(
      "lease-secret-0123456789abcdefghijkl",
    );

    expect((await claim(10, now)).deliveries.map((d) => d._id)).toEqual([
      seeded.failedIds[2],
    ]);

    const expiredAt = now + 260_000;
    const expiredClaim = await claim(10, expiredAt);
    expect(expiredClaim.deliveries).toHaveLength(6);
    const expiredLeaseUntil = expiredAt + 260_000;
    for (const r of expiredClaim.deliveries)
      expect(r.leaseUntil).toBe(expiredLeaseUntil);

    const cId = claimed.deliveries.find((d) =>
      seeded.pendingIds.includes(d._id),
    )?._id;
    const cLease = claimed.deliveries.find((d) => d._id === cId)?.leaseUntil;
    if (!cId) throw new Error("claimed pending delivery missing");
    const rec = (deliveryId: Id<"webhookDeliveries">, leaseToken?: number) =>
      ctx.t.mutation(internal.webhooks.delivery.recordWebhookDeliveryResult, {
        deliveryId,
        success: true,
        now: expiredAt,
        ...(leaseToken !== undefined ? { leaseToken } : {}),
      });

    expect(await rec(cId, cLease)).toMatchObject({
      stale: true,
      finalized: false,
    });
    expect(await getD(cId)).toMatchObject({
      status: "pending",
      attempts: 0,
      leaseUntil: expiredLeaseUntil,
    });
    expect(await rec(cId)).toMatchObject({ stale: true });
    expect(await rec(cId, expiredLeaseUntil)).toMatchObject({
      stale: false,
      status: "delivered",
      attempt: 1,
      finalized: false,
    });
    const deliveredRow = await getD(cId);
    expect(deliveredRow).toMatchObject({ status: "delivered", attempts: 1 });
    expect(deliveredRow?.leaseUntil).toBeUndefined();

    const delId = claimed.deliveries[2]?._id;
    if (!delId) throw new Error("claimed delivery missing");
    await delHook(ctx.tMaker, org, epId);
    await flushScheduledFunctions(ctx.t);
    expect(await getD(delId)).toBeNull();
    expect(await rec(delId, expiredLeaseUntil)).toBeNull();
  });

  test("webhook endpoint delete cascades >100 deliveries via scheduled batches", async () => {
    const ctx = await setupUsers();
    const org = await setupOrg(ctx, "Batch Delete Lab");
    const { endpointId: epId } = await mkHook(
      ctx.tMaker,
      org,
      "https://example.org/batch",
      "batch-secret-0123456789abcdefghijkl",
    );
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 150; i++)
        await mkDelivery(c, org, epId, `batch-${i}`);
    });
    expect(await delHook(ctx.tMaker, org, epId)).toEqual({
      deleted: true,
      cascadeScheduled: true,
    });
    expect(await getDoc(ctx, "webhookEndpoints", epId)).toBeNull();
    const remaining = () =>
      ctx.t.run((c) =>
        c.db
          .query("webhookDeliveries")
          .withIndex("by_endpoint", (q) => q.eq("endpointId", epId))
          .collect(),
      );
    expect((await remaining()).length).toBe(150);
    await flushScheduledFunctions(ctx.t);
    expect((await remaining()).length).toBe(0);
  });

  test("fully-paid pending event booking auto-transitions to paid on approval", async () => {
    const { ctx, org, eventTypeId } = await setupShopLab(
      "Auto Paid Approval Lab",
      "prepaid-event",
    );
    const bId = await bookTicket(
      ctx.tHarley,
      org,
      eventTypeId,
      "Prepaid booking",
    );
    expect(
      await pay(ctx.tMaker, org, bId, 10_000, "cash", "prepaid-1"),
    ).toMatchObject({
      totalPaidCents: 10_000,
      bookingStatus: "pending",
      paymentStatus: "recorded",
    });
    expect(await approve(ctx, org, bId)).toMatchObject({
      from: "pending",
      to: "paid",
    });
    expect(await getDoc(ctx, "bookings", bId)).toMatchObject({
      status: "paid",
      totalPaidCents: 10_000,
    });
    await flushScheduledFunctions(ctx.t);
  });

  test("setMyNotificationPreferences is rate limited", async () => {
    const ctx = await setupUsers();
    const org = await setupOrg(ctx, "Rate Limit Lab");
    const setPref = (remindersOptOut: boolean, announcementsOptOut: boolean) =>
      ctx.tHarley.mutation(
        api.notify.preferences.setMyNotificationPreferences,
        {
          organizationId: org,
          remindersOptOut,
          announcementsOptOut,
        },
      );
    for (let i = 0; i < 10; i++) await setPref(i % 2 === 0, false);
    await throws(setPref(true, true), /rate|too many|limit/i);
    await flushScheduledFunctions(ctx.t);
  });
});
