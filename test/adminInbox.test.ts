// Staff inbox aggregate (convex/admin/inbox.getStaffInbox): staff see every
// seeded waiting-on-a-person row, members are denied, orgs stay isolated,
// and section sizes honor the bounded takes.
import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  addMember,
  createExtraUser,
  createOrg,
  HOUR_MS,
  insertBooking,
  insertCleanFile,
  insertEventType,
  insertNotification,
  insertOrg,
  MINUTE_MS,
  profileIdBySubject,
  setupOrg,
  type TestActor,
  type TestSetup,
} from "./fixtures";
import { setupUsers } from "./helper";

const getInbox = (caller: TestActor, organizationId: Id<"organizations">) =>
  caller.query(api.admin.inbox.getStaffInbox, { organizationId });

async function addUserMember(
  ctx: TestSetup,
  organizationId: Id<"organizations">,
  userId: string,
  name: string,
  email: string,
  role: "member" | "staff" = "member",
  accountStatus: "active" | "suspended" = "active",
) {
  const user = await createExtraUser(ctx, userId, name, email, {
    accountStatus,
  });
  await addMember(ctx, organizationId, user.id, role);
  return user;
}

async function setupInboxOrg(ctx: TestSetup) {
  const organizationId = await setupOrg(ctx, "Inbox Lab");
  const dana = await addUserMember(
    ctx,
    organizationId,
    "dana-inbox-staff",
    "Dana Inbox Staff",
    "delivered+danainbox@resend.dev",
    "staff",
  );
  const eve = await addUserMember(
    ctx,
    organizationId,
    "eve-inbox-member",
    "Eve Inbox Member",
    "delivered+eveinbox@resend.dev",
  );
  const harleyId = await profileIdBySubject(ctx.t, "1");
  return { organizationId, dana, eve, harleyId };
}

const addPayment = (
  ctx: TestSetup,
  organizationId: Id<"organizations">,
  bookingId: Id<"bookings">,
  recordedBy: Id<"userProfile">,
  kind: "payment" | "refund",
  reference: string,
  amountCents = 1_000,
) =>
  ctx.t.run((c) =>
    c.db.insert("payments", {
      organizationId,
      bookingId,
      kind,
      amountCents,
      mode: "gcash",
      reference,
      status: "unverified",
      proofFileIds: [],
      recordedBy,
    }),
  );

const addIntent = (
  ctx: TestSetup,
  organizationId: Id<"organizations">,
  bookingId: Id<"bookings">,
  createdBy: Id<"userProfile">,
  expiresAt: number,
) =>
  ctx.t.run((c) =>
    c.db.insert("paymentIntents", {
      organizationId,
      bookingId,
      provider: "stub",
      amountCents: 5_000,
      status: "requiresAction",
      createdBy,
      expiresAt,
    }),
  );

const addDomainEvent = (
  ctx: TestSetup,
  organizationId: Id<"organizations">,
  args: {
    eventType: string;
    aggregateId?: string;
    consumedAt: number;
    attempts: number;
    lastError?: string;
    deadLetteredAt?: number;
  },
) =>
  ctx.t.run((c) =>
    c.db.insert("domainEvents", {
      organizationId,
      aggregateType: "booking",
      aggregateId: args.aggregateId ?? args.eventType,
      eventType: args.eventType,
      payload: "{}",
      consumedAt: args.consumedAt,
      attempts: args.attempts,
      ...(args.lastError !== undefined ? { lastError: args.lastError } : {}),
      ...(args.deadLetteredAt !== undefined
        ? { deadLetteredAt: args.deadLetteredAt }
        : {}),
    }),
  );

const addUntagged = (
  ctx: TestSetup,
  uploadedBy: Id<"userProfile">,
  name: string,
  moderationStatus: "flagged" | "pending",
) => insertCleanFile(ctx.t, uploadedBy, name, { moderationStatus });

async function seedInboxRows(
  ctx: TestSetup,
  org: Awaited<ReturnType<typeof setupInboxOrg>>,
) {
  const now = Date.now();
  const orgId = org.organizationId;
  const bookingId = await insertBooking(ctx.t, {
    organizationId: orgId,
    participantProfileId: org.eve.id,
    title: "Laser Mug Order",
    description: "Seeded inbox booking",
  });
  const paymentId = await addPayment(
    ctx,
    orgId,
    bookingId,
    org.eve.id,
    "payment",
    "REF-1",
    5_000,
  );
  const eventTypeId = await insertEventType(ctx.t, {
    organizationId: orgId,
    name: "Inbox Workshop",
    slug: "inbox-workshop",
    description: "Seeded workshop",
  });
  const occurrenceId = await ctx.t.run(async (c) => {
    const eventSeriesId = await c.db.insert("eventSeries", {
      organizationId: orgId,
      eventTypeId,
      firstStartTime: now + HOUR_MS,
      firstEndTime: now + 2 * HOUR_MS,
      status: "active",
    });
    return await c.db.insert("occurrences", {
      organizationId: orgId,
      eventSeriesId,
      eventTypeId,
      startsAt: now + HOUR_MS,
      endsAt: now + 2 * HOUR_MS,
      capacity: 5,
      registeredCount: 0,
      status: "scheduled",
      resourceIds: [],
      materialIds: [],
    });
  });
  const registrationId = await ctx.t.run((c) =>
    c.db.insert("registrations", {
      organizationId: orgId,
      occurrenceId,
      eventTypeId,
      participantProfileId: org.eve.id,
      status: "pendingApproval",
    }),
  );
  const intentId = await addIntent(
    ctx,
    orgId,
    bookingId,
    org.eve.id,
    now + 5 * MINUTE_MS,
  );
  await addIntent(ctx, orgId, bookingId, org.eve.id, now + 60 * MINUTE_MS);
  await addDomainEvent(ctx, orgId, {
    eventType: "booking.created",
    aggregateId: String(bookingId),
    consumedAt: now,
    attempts: 5,
    lastError: "boom",
    deadLetteredAt: now,
  });
  await ctx.t.run(async (c) => {
    const endpointId = await c.db.insert("webhookEndpoints", {
      organizationId: orgId,
      url: "https://example.com/hook",
      secret: "s".repeat(32),
      active: true,
      events: ["booking.created"],
    });
    await c.db.insert("webhookDeliveries", {
      organizationId: orgId,
      endpointId,
      eventId: "evt-1",
      eventType: "booking.created",
      payload: "{}",
      status: "failed",
      attempts: 2,
      lastError: "connection refused",
      nextAttemptAt: now,
    });
  });
  await insertNotification(ctx, {
    organizationId: orgId,
    recipientProfileId: org.eve.id,
    subject: "Created",
    status: "deadLetter",
    idempotencyKey: "inbox-dead-1",
    fireAt: now,
    nextAttemptAt: now,
    attempts: 5,
    lastError: "smtp down",
  });
  await insertCleanFile(ctx.t, org.eve.id, "flagged.png", {
    organizationId: orgId,
    moderationStatus: "flagged",
  });
  await insertCleanFile(ctx.t, org.eve.id, "waiting.png", {
    organizationId: orgId,
    moderationStatus: "pending",
  });
  return {
    bookingId,
    paymentId,
    registrationId,
    intentId,
    occurrenceStartsAt: now + HOUR_MS,
  };
}

describe("admin inbox (getStaffInbox)", () => {
  test("staff sees seeded decisions, money, approvals, intents, deliveries, files", async () => {
    const ctx = await setupUsers();
    const org = await setupInboxOrg(ctx);
    const seeded = await seedInboxRows(ctx, org);
    const inbox = await getInbox(org.dana.t, org.organizationId);

    expect(inbox.decisions).toHaveLength(1);
    expect(inbox.decisions[0]).toMatchObject({
      bookingId: seeded.bookingId,
      title: "Laser Mug Order",
      kind: "service_job",
      participantName: "Eve Inbox Member",
    });
    expect(typeof inbox.decisions[0]?.waitingSince).toBe("number");

    expect(inbox.moneyToVerify).toHaveLength(1);
    expect(inbox.moneyToVerify[0]).toMatchObject({
      paymentId: seeded.paymentId,
      bookingId: seeded.bookingId,
      title: "Laser Mug Order",
      amountCents: 5_000,
      reference: "REF-1",
      mode: "gcash",
      kind: "payment",
      bookingStatus: "pending",
    });

    expect(inbox.pendingApprovals).toHaveLength(1);
    expect(inbox.pendingApprovals[0]).toMatchObject({
      registrationId: seeded.registrationId,
      eventTypeName: "Inbox Workshop",
      participantName: "Eve Inbox Member",
      participantId: org.eve.id,
      occurrenceStatus: "scheduled",
      occurrenceStartsAt: seeded.occurrenceStartsAt,
      eventTypeStatus: "active",
    });

    expect(inbox.expiringIntents).toHaveLength(1);
    expect(inbox.expiringIntents[0]).toMatchObject({
      intentId: seeded.intentId,
      bookingId: seeded.bookingId,
      provider: "stub",
    });

    expect(inbox.deliveryFailures.domainEvents.count).toBeGreaterThanOrEqual(1);
    expect(inbox.deliveryFailures.domainEvents.recent[0]?.eventType).toBe(
      "booking.created",
    );
    expect(inbox.deliveryFailures.webhooks.count).toBeGreaterThanOrEqual(1);
    expect(inbox.deliveryFailures.notifications.count).toBe(1);

    expect(inbox.filesAttention.flagged).toHaveLength(1);
    expect(inbox.filesAttention.flagged[0]?.originalName).toBe("flagged.png");
    expect(inbox.filesAttention.flaggedCount).toBe(1);
    expect(inbox.filesAttention.pendingCount).toBe(1);
    expect(inbox.filesAttention.countsCapped).toBe(false);
    expect(inbox.deliveryFailures.countsCapped).toBe(false);
    expect(typeof inbox.generatedAt).toBe("number");
  });

  test("dead-lettered domain events use deadLetteredAt and exclude successful/pending events", async () => {
    const ctx = await setupUsers();
    const org = await setupInboxOrg(ctx);
    const now = Date.now();
    const orgId = org.organizationId;

    const legacyDeadId = await addDomainEvent(ctx, orgId, {
      eventType: "legacy.dead",
      consumedAt: now,
      attempts: 5,
      lastError: "old dead letter",
    });
    const deadId = await addDomainEvent(ctx, orgId, {
      eventType: "real.dead",
      consumedAt: now,
      attempts: 5,
      lastError: "real dead letter",
      deadLetteredAt: now,
    });
    await addDomainEvent(ctx, orgId, {
      eventType: "booking.ok",
      consumedAt: now,
      attempts: 1,
    });
    await addDomainEvent(ctx, orgId, {
      eventType: "booking.okAfterRetries",
      consumedAt: now,
      attempts: 5,
    });
    await addDomainEvent(ctx, orgId, {
      eventType: "booking.retrying",
      consumedAt: 0,
      attempts: 4,
      lastError: "retry later",
    });

    const inbox = await getInbox(org.dana.t, orgId);
    expect(inbox.deliveryFailures.domainEvents.count).toBe(2);
    const recentIds = inbox.deliveryFailures.domainEvents.recent.map(
      (r) => r.eventId,
    );
    expect(recentIds).toContain(deadId);
    expect(recentIds).toContain(legacyDeadId);
    const recentTypes = inbox.deliveryFailures.domainEvents.recent.map(
      (r) => r.eventType,
    );
    for (const excluded of [
      "booking.ok",
      "booking.okAfterRetries",
      "booking.retrying",
    ]) {
      expect(recentTypes).not.toContain(excluded);
    }
    expect(inbox.deliveryFailures.domainEvents.recent[0]?.eventId).toBe(deadId);
  });

  test("member and unauthenticated callers are denied", async () => {
    const ctx = await setupUsers();
    const org = await setupInboxOrg(ctx);
    await seedInboxRows(ctx, org);

    await expect(getInbox(org.eve.t, org.organizationId)).rejects.toThrow(
      /Forbidden|insufficient-role/,
    );
    await expect(
      ctx.t.query(api.admin.inbox.getStaffInbox, {
        organizationId: org.organizationId,
      }),
    ).rejects.toThrow(/Unauthenticated/);
  });

  test("org isolation: rows never leak across organizations", async () => {
    const ctx = await setupUsers();
    const org = await setupInboxOrg(ctx);
    const otherOrgId = await createOrg(ctx, "Other Inbox Lab");
    await insertBooking(ctx.t, {
      organizationId: org.organizationId,
      participantProfileId: org.eve.id,
      title: "My Org Booking",
    });
    await insertBooking(ctx.t, {
      organizationId: otherOrgId,
      participantProfileId: org.harleyId,
      title: "Other Org Booking",
    });

    const mineTitles = (
      await getInbox(ctx.tMaker, org.organizationId)
    ).decisions.map((r) => r.title);
    expect(mineTitles).toContain("My Org Booking");
    expect(mineTitles).not.toContain("Other Org Booking");

    const otherTitles = (await getInbox(ctx.tMaker, otherOrgId)).decisions.map(
      (r) => r.title,
    );
    expect(otherTitles).toContain("Other Org Booking");
    expect(otherTitles).not.toContain("My Org Booking");
  });

  test("decisions honor the bounded take (25) with many pending bookings", async () => {
    const ctx = await setupUsers();
    const org = await setupInboxOrg(ctx);
    const ids: Array<Id<"bookings">> = [];
    for (let i = 0; i < 30; i++) {
      ids.push(
        await insertBooking(ctx.t, {
          organizationId: org.organizationId,
          participantProfileId: org.eve.id,
          title: `Waiter ${String(i).padStart(2, "0")}`,
        }),
      );
    }
    const inbox = await getInbox(org.dana.t, org.organizationId);
    expect(inbox.decisions.length).toBeLessThanOrEqual(25);
    expect(inbox.decisions).toHaveLength(25);
    expect(inbox.decisions.every((r) => r.title.startsWith("Waiter "))).toBe(
      true,
    );
    expect(inbox.decisions[0]).toMatchObject({
      bookingId: ids[0],
      title: "Waiter 00",
    });
    expect(inbox.decisions[24]).toMatchObject({
      bookingId: ids[24],
      title: "Waiter 24",
    });
  });

  test("moneyToVerify is newest-first, excludes refund-kind, and carries bookingStatus/kind", async () => {
    const ctx = await setupUsers();
    const org = await setupInboxOrg(ctx);
    const orgId = org.organizationId;
    const bookingId = await insertBooking(ctx.t, {
      organizationId: orgId,
      participantProfileId: org.eve.id,
      title: "Money Order Booking",
    });
    const claimedId = await insertBooking(ctx.t, {
      organizationId: orgId,
      participantProfileId: org.eve.id,
      title: "Claimed Money Booking",
      status: "claimed",
    });
    const addPay = (
      bid: Id<"bookings">,
      kind: "payment" | "refund",
      ref: string,
    ) => addPayment(ctx, orgId, bid, org.eve.id, kind, ref);
    const olderId = await addPay(bookingId, "payment", "OLD-1");
    await addPay(bookingId, "refund", "REFUND-1");
    const newerId = await addPay(bookingId, "payment", "NEW-1");
    const claimedPayId = await addPay(claimedId, "payment", "CLAIMED-1");

    const inbox = await getInbox(org.dana.t, orgId);
    expect(inbox.moneyToVerify.map((r) => r.paymentId)).toEqual([
      claimedPayId,
      newerId,
      olderId,
    ]);
    expect(
      inbox.moneyToVerify.find((r) => r.paymentId === claimedPayId),
    ).toMatchObject({ bookingStatus: "claimed", kind: "payment" });
    expect(inbox.moneyToVerify.every((r) => r.kind === "payment")).toBe(true);
  });

  test("expiringIntents includes already-expired and exactly-10m-boundary holds, soonest first", async () => {
    const ctx = await setupUsers();
    const org = await setupInboxOrg(ctx);
    const bookingId = await insertBooking(ctx.t, {
      organizationId: org.organizationId,
      participantProfileId: org.eve.id,
      title: "Intent Boundary Booking",
    });
    const now = Date.now();
    const addInt = (expiresAt: number) =>
      addIntent(ctx, org.organizationId, bookingId, org.eve.id, expiresAt);
    const expiredId = await addInt(now - MINUTE_MS);
    const boundaryId = await addInt(now + 10 * MINUTE_MS);
    const futureId = await addInt(now + 11 * MINUTE_MS);

    const inbox = await getInbox(org.dana.t, org.organizationId);
    const ids = inbox.expiringIntents.map((r) => r.intentId);
    expect(ids).toContain(expiredId);
    expect(ids).toContain(boundaryId);
    expect(ids).not.toContain(futureId);
    expect(inbox.expiringIntents[0]?.intentId).toBe(expiredId);
    const expiries = inbox.expiringIntents.map((r) => r.expiresAt);
    expect(expiries).toEqual([...expiries].sort((a, b) => a - b));
  });

  test("expiringIntents uses +1 look-ahead: exact 500-row cap is not truncated, 501 is", async () => {
    const ctx = await setupUsers();
    const org = await setupInboxOrg(ctx);
    const bookingId = await insertBooking(ctx.t, {
      organizationId: org.organizationId,
      participantProfileId: org.eve.id,
      title: "Expiring Cap Booking",
    });
    const now = Date.now();
    const insertManyIntents = (count: number) =>
      ctx.t.run(async (c) => {
        for (let i = 0; i < count; i += 1) {
          await c.db.insert("paymentIntents", {
            organizationId: org.organizationId,
            bookingId,
            provider: "stub",
            amountCents: 5_000,
            status: "requiresAction",
            createdBy: org.eve.id,
            expiresAt: now + 60 * MINUTE_MS,
          });
        }
      });

    await insertManyIntents(499);
    await addIntent(
      ctx,
      org.organizationId,
      bookingId,
      org.eve.id,
      now + 5 * MINUTE_MS,
    );
    const exact = await getInbox(org.dana.t, org.organizationId);
    expect(exact.truncated.expiringIntents).toBe(false);
    expect(exact.expiringIntents).toHaveLength(1);

    await insertManyIntents(1);
    expect(
      (await getInbox(org.dana.t, org.organizationId)).truncated
        .expiringIntents,
    ).toBe(true);
  }, 30_000);

  test("filesAttention counts untagged uploads by active non-suspended members only", async () => {
    const ctx = await setupUsers();
    const org = await setupInboxOrg(ctx);
    const outsider = await createExtraUser(
      ctx,
      "inbox-outsider",
      "Ollie Outsider",
      "delivered+ollieinbox@resend.dev",
    );
    const frank = await addUserMember(
      ctx,
      org.organizationId,
      "frank-inbox-suspended",
      "Frank Suspended",
      "delivered+frankinbox@resend.dev",
      "member",
      "suspended",
    );

    await addUntagged(ctx, org.eve.id, "eve-untagged-flagged.png", "flagged");
    await addUntagged(ctx, org.eve.id, "eve-untagged-pending.png", "pending");
    await addUntagged(ctx, outsider.id, "outsider-flagged.png", "flagged");
    await addUntagged(ctx, frank.id, "frank-flagged.png", "flagged");

    const inbox = await getInbox(org.dana.t, org.organizationId);
    expect(inbox.filesAttention.flaggedCount).toBe(1);
    expect(inbox.filesAttention.flagged).toHaveLength(1);
    expect(inbox.filesAttention.flagged[0]?.originalName).toBe(
      "eve-untagged-flagged.png",
    );
    expect(inbox.filesAttention.pendingCount).toBe(1);
  });

  test("untagged uploads follow the uploader's default active org (oldest active membership in active org)", async () => {
    const ctx = await setupUsers();
    const org = await setupInboxOrg(ctx);
    const otherOrgId = await createOrg(ctx, "Default Org Other");
    const archivedOrgId = await insertOrg(ctx.t, "Archived Default Org");
    await ctx.t.run((c) =>
      c.db.patch("organizations", archivedOrgId, { status: "archived" }),
    );

    const multi = await createExtraUser(
      ctx,
      "inbox-multi-org",
      "Mia Multi Org",
      "delivered+miainbox@resend.dev",
    );
    await addMember(ctx, otherOrgId, multi.id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await addMember(ctx, org.organizationId, multi.id);
    await addUntagged(ctx, multi.id, "multi-flagged.png", "flagged");
    await addUntagged(ctx, multi.id, "multi-pending.png", "pending");

    const archivedFirst = await createExtraUser(
      ctx,
      "inbox-archived-first",
      "Ari Archived First",
      "delivered+ariinbox@resend.dev",
    );
    await addMember(ctx, archivedOrgId, archivedFirst.id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await addMember(ctx, org.organizationId, archivedFirst.id);
    await addUntagged(
      ctx,
      archivedFirst.id,
      "archived-first-flagged.png",
      "flagged",
    );

    const suspendedFirst = await createExtraUser(
      ctx,
      "inbox-suspended-first",
      "Sam Suspended First",
      "delivered+saminbox@resend.dev",
    );
    await ctx.t.run((c) =>
      c.db.insert("memberships", {
        organizationId: otherOrgId,
        userProfileId: suspendedFirst.id,
        role: "member",
        status: "suspended",
      }),
    );
    await addMember(ctx, org.organizationId, suspendedFirst.id);
    await addUntagged(
      ctx,
      suspendedFirst.id,
      "suspended-first-flagged.png",
      "flagged",
    );

    const staffInbox = await getInbox(org.dana.t, org.organizationId);
    expect(staffInbox.filesAttention.flaggedCount).toBe(2);
    const staffNames = staffInbox.filesAttention.flagged.map(
      (r) => r.originalName,
    );
    expect(staffNames).toEqual(
      expect.arrayContaining([
        "archived-first-flagged.png",
        "suspended-first-flagged.png",
      ]),
    );
    expect(staffNames).not.toContain("multi-flagged.png");
    expect(staffInbox.filesAttention.pendingCount).toBe(0);

    const otherInbox = await getInbox(ctx.tMaker, otherOrgId);
    const otherNames = otherInbox.filesAttention.flagged.map(
      (r) => r.originalName,
    );
    expect(otherNames).toContain("multi-flagged.png");
    expect(otherNames).not.toContain("archived-first-flagged.png");
    expect(otherNames).not.toContain("suspended-first-flagged.png");
    expect(otherInbox.filesAttention.pendingCount).toBe(1);
  });

  test("platform admins cannot see untagged uploads outside the uploader default org", async () => {
    const ctx = await setupUsers();
    const org = await setupInboxOrg(ctx);
    const outsider = await createExtraUser(
      ctx,
      "inbox-pa-outsider",
      "Owen Outsider",
      "delivered+owenpa@resend.dev",
    );
    const suspended = await createExtraUser(
      ctx,
      "inbox-pa-suspended",
      "Sue Suspended",
      "delivered+suepa@resend.dev",
      { accountStatus: "suspended" },
    );
    await addUntagged(ctx, outsider.id, "outsider-pa-flagged.png", "flagged");
    await addUntagged(ctx, outsider.id, "outsider-pa-pending.png", "pending");
    await addUntagged(ctx, suspended.id, "suspended-pa-flagged.png", "flagged");
    await addMember(
      ctx,
      org.organizationId,
      await profileIdBySubject(ctx.t, "2"),
    );

    for (const caller of [org.dana.t, ctx.tAera]) {
      const inbox = await getInbox(caller, org.organizationId);
      expect(inbox.filesAttention.flaggedCount).toBe(0);
      expect(inbox.filesAttention.pendingCount).toBe(0);
      if (caller === ctx.tAera)
        expect(inbox.filesAttention.flagged).toEqual([]);
    }
  });

  test("todaySchedule lists today's bookings deduped, sorted, without cancelled/tomorrow rows", async () => {
    const ctx = await setupUsers();
    const org = await setupInboxOrg(ctx);
    const now = Date.now();

    const addScheduleBooking = (
      title: string,
      status: "approved" | "cancelled",
      startsAt: number,
    ) =>
      ctx.t.run(async (c) => {
        const bookingId = await c.db.insert("bookings", {
          organizationId: org.organizationId,
          kind: "service_job",
          participantProfileId: org.eve.id,
          title,
          description: "Seeded today-schedule booking",
          notes: "",
          status,
          totalCents: 10_000,
          totalPaidCents: 4_000,
          stockAllocated: false,
        });
        for (const [offset, desc] of [
          [0, "Laser time"],
          [HOUR_MS, "Laser time (second line)"],
        ] as const) {
          await c.db.insert("bookingLines", {
            organizationId: org.organizationId,
            bookingId,
            itemId: "laser",
            description: desc,
            startsAt: startsAt + offset,
            endsAt: startsAt + offset + HOUR_MS,
            quantity: 60,
            setupFeeCents: 0,
            timeCostCents: 10_000,
            materialCostCents: 0,
            lineTotalCents: 10_000,
            rateCents: 10_000,
            unitName: "minute",
            durationMinutes: 60,
          });
        }
        return bookingId;
      });

    const todayId = await addScheduleBooking(
      "Today Laser Job",
      "approved",
      now,
    );
    await addScheduleBooking(
      "Tomorrow Laser Job",
      "approved",
      now + 48 * HOUR_MS,
    );
    await addScheduleBooking("Cancelled Today Job", "cancelled", now);

    const inbox = await getInbox(org.dana.t, org.organizationId);
    expect(inbox.todaySchedule.timeZone).toBe("Asia/Manila");
    expect(inbox.todaySchedule.dayStart).toBeLessThanOrEqual(now);
    expect(inbox.todaySchedule.dayEnd).toBeGreaterThan(now);
    expect(inbox.todaySchedule.items).toHaveLength(1);
    expect(inbox.todaySchedule.items[0]).toMatchObject({
      bookingId: todayId,
      title: "Today Laser Job",
      participantName: "Eve Inbox Member",
      status: "approved",
      totalPaidCents: 4_000,
      assignedStaffProfileId: null,
    });
  });
});
