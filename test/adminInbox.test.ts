// Staff inbox aggregate (convex/admin/inbox.getStaffInbox): staff see every
// seeded waiting-on-a-person row, members are denied, orgs stay isolated,
// and section sizes honor the bounded takes.
import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { resolveTestSubject, setupUsers } from "./helper";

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

async function createExtraUser(
  ctx: Ctx,
  userId: string,
  name: string,
  email: string,
) {
  const id = await ctx.t.run(async (c) =>
    c.db.insert("userProfile", {
      userId,
      name,
      email,
      privileges: [],
      accountStatus: "active",
    }),
  );
  return { id, t: ctx.t.withIdentity({ subject: userId, name }) };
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
  role: "member" | "staff",
  _accepter:
    | Ctx["tHarley"]
    | Ctx["tMaker"]
    | ReturnType<Ctx["t"]["withIdentity"]>,
) {
  // Fixture membership: inbox tests exercise aggregation/read policy, not
  // Better Auth invitation acceptance.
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

async function setupInboxOrg(ctx: Ctx) {
  const organizationId = await createOrg(ctx, "Inbox Lab");
  await inviteMember(
    ctx,
    organizationId,
    "delivered+harley@resend.dev",
    "member",
    ctx.tHarley,
  );
  const dana = await createExtraUser(
    ctx,
    "dana-inbox-staff",
    "Dana Inbox Staff",
    "delivered+danainbox@resend.dev",
  );
  await inviteMember(
    ctx,
    organizationId,
    "delivered+danainbox@resend.dev",
    "staff",
    dana.t,
  );
  const eve = await createExtraUser(
    ctx,
    "eve-inbox-member",
    "Eve Inbox Member",
    "delivered+eveinbox@resend.dev",
  );
  await inviteMember(
    ctx,
    organizationId,
    "delivered+eveinbox@resend.dev",
    "member",
    eve.t,
  );
  const harleyId = await profileIdBySubject(ctx.t, "1");
  return { organizationId, dana, eve, harleyId };
}

async function insertBooking(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
  participantProfileId: Id<"userProfile">,
  title: string,
): Promise<Id<"bookings">> {
  return await t.run(async (ctx) =>
    ctx.db.insert("bookings", {
      organizationId,
      kind: "service_job",
      participantProfileId,
      title,
      description: "Seeded inbox booking",
      notes: "",
      status: "pending",
      totalCents: 10_000,
      totalPaidCents: 0,
      stockAllocated: false,
    }),
  );
}

async function seedInboxRows(
  ctx: Ctx,
  org: Awaited<ReturnType<typeof setupInboxOrg>>,
) {
  const now = Date.now();
  const bookingId = await insertBooking(
    ctx.t,
    org.organizationId,
    org.eve.id,
    "Laser Mug Order",
  );
  const paymentId = await ctx.t.run(async (c) =>
    c.db.insert("payments", {
      organizationId: org.organizationId,
      bookingId,
      kind: "payment",
      amountCents: 5_000,
      mode: "gcash",
      reference: "REF-1",
      status: "unverified",
      proofFileIds: [],
      recordedBy: org.eve.id,
    }),
  );
  const { eventTypeId, occurrenceId } = await ctx.t.run(async (c) => {
    const eventTypeId = await c.db.insert("eventTypes", {
      organizationId: org.organizationId,
      name: "Inbox Workshop",
      slug: "inbox-workshop",
      description: "Seeded workshop",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      visibility: "public",
      status: "active",
    });
    const eventSeriesId = await c.db.insert("eventSeries", {
      organizationId: org.organizationId,
      eventTypeId,
      firstStartTime: now + 3_600_000,
      firstEndTime: now + 7_200_000,
      status: "active",
    });
    const occurrenceId = await c.db.insert("occurrences", {
      organizationId: org.organizationId,
      eventSeriesId,
      eventTypeId,
      startsAt: now + 3_600_000,
      endsAt: now + 7_200_000,
      capacity: 5,
      registeredCount: 0,
      status: "scheduled",
      resourceIds: [],
      materialIds: [],
    });
    return { eventTypeId, occurrenceId };
  });
  const registrationId = await ctx.t.run(async (c) =>
    c.db.insert("registrations", {
      organizationId: org.organizationId,
      occurrenceId,
      eventTypeId,
      participantProfileId: org.eve.id,
      status: "pendingApproval",
    }),
  );
  const intentId = await ctx.t.run(async (c) =>
    c.db.insert("paymentIntents", {
      organizationId: org.organizationId,
      bookingId,
      provider: "stub",
      amountCents: 5_000,
      status: "requiresAction",
      createdBy: org.eve.id,
      expiresAt: now + 5 * 60_000,
    }),
  );
  // A hold that expires far in the future must stay out of the inbox.
  await ctx.t.run(async (c) =>
    c.db.insert("paymentIntents", {
      organizationId: org.organizationId,
      bookingId,
      provider: "stub",
      amountCents: 5_000,
      status: "requiresAction",
      createdBy: org.eve.id,
      expiresAt: now + 60 * 60_000,
    }),
  );
  await ctx.t.run(async (c) =>
    c.db.insert("domainEvents", {
      organizationId: org.organizationId,
      aggregateType: "booking",
      aggregateId: String(bookingId),
      eventType: "booking.created",
      payload: "{}",
      consumedAt: now,
      attempts: 5,
      lastError: "boom",
      deadLetteredAt: now,
    }),
  );
  await ctx.t.run(async (c) => {
    const endpointId = await c.db.insert("webhookEndpoints", {
      organizationId: org.organizationId,
      url: "https://example.com/hook",
      secret: "s".repeat(32),
      active: true,
      events: ["booking.created"],
    });
    await c.db.insert("webhookDeliveries", {
      organizationId: org.organizationId,
      endpointId,
      eventId: "evt-1",
      eventType: "booking.created",
      payload: "{}",
      status: "failed",
      attempts: 2,
      lastError: "connection refused",
      nextAttemptAt: now,
    });
    await c.db.insert("notifications", {
      organizationId: org.organizationId,
      recipientProfileId: org.eve.id,
      channel: "email",
      templateKey: "booking.created",
      eventType: "booking.created",
      subject: "Created",
      body: "Body",
      payload: "{}",
      status: "deadLetter",
      idempotencyKey: "inbox-dead-1",
      fireAt: now,
      nextAttemptAt: now,
      attempts: 5,
      lastError: "smtp down",
    });
  });
  await ctx.t.run(async (c) => {
    const flaggedStorageId = await c.storage.store(
      new Blob(["flagged"], { type: "image/png" }),
    );
    await c.db.insert("fileRecords", {
      organizationId: org.organizationId,
      storageId: flaggedStorageId,
      originalName: "flagged.png",
      mimeType: "image/png",
      status: "flagged",
      moderationStatus: "flagged",
      uploadedBy: org.eve.id,
    });
    const pendingStorageId = await c.storage.store(
      new Blob(["pending"], { type: "image/png" }),
    );
    await c.db.insert("fileRecords", {
      organizationId: org.organizationId,
      storageId: pendingStorageId,
      originalName: "waiting.png",
      mimeType: "image/png",
      status: "pending",
      moderationStatus: "pending",
      uploadedBy: org.eve.id,
    });
  });
  return {
    bookingId,
    paymentId,
    registrationId,
    intentId,
    occurrenceStartsAt: now + 3_600_000,
  };
}

describe("admin inbox (getStaffInbox)", () => {
  test("staff sees seeded decisions, money, approvals, intents, deliveries, files", async () => {
    const ctx = await setupUsers();
    const org = await setupInboxOrg(ctx);
    const seeded = await seedInboxRows(ctx, org);

    const inbox = await org.dana.t.query(api.admin.inbox.getStaffInbox, {
      organizationId: org.organizationId,
    });

    expect(inbox.decisions).toHaveLength(1);
    expect(inbox.decisions[0]?.bookingId).toBe(seeded.bookingId);
    expect(inbox.decisions[0]?.title).toBe("Laser Mug Order");
    expect(inbox.decisions[0]?.kind).toBe("service_job");
    expect(inbox.decisions[0]?.participantName).toBe("Eve Inbox Member");
    expect(typeof inbox.decisions[0]?.waitingSince).toBe("number");

    expect(inbox.moneyToVerify).toHaveLength(1);
    expect(inbox.moneyToVerify[0]?.paymentId).toBe(seeded.paymentId);
    expect(inbox.moneyToVerify[0]?.bookingId).toBe(seeded.bookingId);
    expect(inbox.moneyToVerify[0]?.title).toBe("Laser Mug Order");
    expect(inbox.moneyToVerify[0]?.amountCents).toBe(5_000);
    expect(inbox.moneyToVerify[0]?.reference).toBe("REF-1");
    expect(inbox.moneyToVerify[0]?.mode).toBe("gcash");
    expect(inbox.moneyToVerify[0]?.kind).toBe("payment");
    expect(inbox.moneyToVerify[0]?.bookingStatus).toBe("pending");

    expect(inbox.pendingApprovals).toHaveLength(1);
    expect(inbox.pendingApprovals[0]?.registrationId).toBe(
      seeded.registrationId,
    );
    expect(inbox.pendingApprovals[0]?.eventTypeName).toBe("Inbox Workshop");
    expect(inbox.pendingApprovals[0]?.participantName).toBe("Eve Inbox Member");
    expect(inbox.pendingApprovals[0]?.participantId).toBe(org.eve.id);
    expect(inbox.pendingApprovals[0]?.occurrenceStatus).toBe("scheduled");
    expect(inbox.pendingApprovals[0]?.occurrenceStartsAt).toBe(
      seeded.occurrenceStartsAt,
    );
    expect(inbox.pendingApprovals[0]?.eventTypeStatus).toBe("active");

    expect(inbox.expiringIntents).toHaveLength(1);
    expect(inbox.expiringIntents[0]?.intentId).toBe(seeded.intentId);
    expect(inbox.expiringIntents[0]?.bookingId).toBe(seeded.bookingId);
    expect(inbox.expiringIntents[0]?.provider).toBe("stub");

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
    const insertDomainEvent = async (args: {
      eventType: string;
      consumedAt: number;
      attempts: number;
      lastError?: string;
      deadLetteredAt?: number;
    }): Promise<Id<"domainEvents">> =>
      await ctx.t.run(async (c) =>
        c.db.insert("domainEvents", {
          organizationId: org.organizationId,
          aggregateType: "booking",
          aggregateId: args.eventType,
          eventType: args.eventType,
          payload: "{}",
          consumedAt: args.consumedAt,
          attempts: args.attempts,
          ...(args.lastError !== undefined
            ? { lastError: args.lastError }
            : {}),
          ...(args.deadLetteredAt !== undefined
            ? { deadLetteredAt: args.deadLetteredAt }
            : {}),
        }),
      );

    const legacyDeadId = await insertDomainEvent({
      eventType: "legacy.dead",
      consumedAt: now,
      attempts: 5,
      lastError: "old dead letter",
    });
    const deadId = await insertDomainEvent({
      eventType: "real.dead",
      consumedAt: now,
      attempts: 5,
      lastError: "real dead letter",
      deadLetteredAt: now,
    });
    // Successful events (even one that succeeded on its fifth attempt) must
    // never be reported as delivery failures.
    await insertDomainEvent({
      eventType: "booking.ok",
      consumedAt: now,
      attempts: 1,
    });
    await insertDomainEvent({
      eventType: "booking.okAfterRetries",
      consumedAt: now,
      attempts: 5,
    });
    // Still-retrying events are not dead letters yet.
    await insertDomainEvent({
      eventType: "booking.retrying",
      consumedAt: 0,
      attempts: 4,
      lastError: "retry later",
    });

    const inbox = await org.dana.t.query(api.admin.inbox.getStaffInbox, {
      organizationId: org.organizationId,
    });

    expect(inbox.deliveryFailures.domainEvents.count).toBe(2);
    const recentIds = inbox.deliveryFailures.domainEvents.recent.map(
      (row) => row.eventId,
    );
    expect(recentIds).toContain(deadId);
    expect(recentIds).toContain(legacyDeadId);
    const recentTypes = inbox.deliveryFailures.domainEvents.recent.map(
      (row) => row.eventType,
    );
    expect(recentTypes).not.toContain("booking.ok");
    expect(recentTypes).not.toContain("booking.okAfterRetries");
    expect(recentTypes).not.toContain("booking.retrying");
    // Newest-first: real dead letter was inserted after the legacy one.
    expect(inbox.deliveryFailures.domainEvents.recent[0]?.eventId).toBe(deadId);
  });

  test("member and unauthenticated callers are denied", async () => {
    const ctx = await setupUsers();
    const org = await setupInboxOrg(ctx);
    await seedInboxRows(ctx, org);

    await expect(
      org.eve.t.query(api.admin.inbox.getStaffInbox, {
        organizationId: org.organizationId,
      }),
    ).rejects.toThrow(/Forbidden|insufficient-role/);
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
    await insertBooking(
      ctx.t,
      org.organizationId,
      org.eve.id,
      "My Org Booking",
    );
    await insertBooking(ctx.t, otherOrgId, org.harleyId, "Other Org Booking");

    // Maker owns both orgs, so both queries are authorized; sections must
    // still only contain the queried org's rows.
    const mine = await ctx.tMaker.query(api.admin.inbox.getStaffInbox, {
      organizationId: org.organizationId,
    });
    const titlesMine = mine.decisions.map((row) => row.title);
    expect(titlesMine).toContain("My Org Booking");
    expect(titlesMine).not.toContain("Other Org Booking");

    const other = await ctx.tMaker.query(api.admin.inbox.getStaffInbox, {
      organizationId: otherOrgId,
    });
    const titlesOther = other.decisions.map((row) => row.title);
    expect(titlesOther).toContain("Other Org Booking");
    expect(titlesOther).not.toContain("My Org Booking");
  });

  test("decisions honor the bounded take (25) with many pending bookings", async () => {
    const ctx = await setupUsers();
    const org = await setupInboxOrg(ctx);
    const insertedIds: Array<Id<"bookings">> = [];
    for (let i = 0; i < 30; i++) {
      insertedIds.push(
        await insertBooking(
          ctx.t,
          org.organizationId,
          org.eve.id,
          `Waiter ${String(i).padStart(2, "0")}`,
        ),
      );
    }
    const inbox = await org.dana.t.query(api.admin.inbox.getStaffInbox, {
      organizationId: org.organizationId,
    });
    expect(inbox.decisions.length).toBeLessThanOrEqual(25);
    expect(inbox.decisions.length).toBe(25);
    for (const row of inbox.decisions) {
      expect(row.title.startsWith("Waiter ")).toBe(true);
    }
    // Oldest-first: the longest-waiting bookings surface first.
    expect(inbox.decisions[0]?.bookingId).toBe(insertedIds[0]);
    expect(inbox.decisions[0]?.title).toBe("Waiter 00");
    expect(inbox.decisions[inbox.decisions.length - 1]?.bookingId).toBe(
      insertedIds[24],
    );
    expect(inbox.decisions[inbox.decisions.length - 1]?.title).toBe(
      "Waiter 24",
    );
  });

  test("moneyToVerify is newest-first, excludes refund-kind, and carries bookingStatus/kind", async () => {
    const ctx = await setupUsers();
    const org = await setupInboxOrg(ctx);
    const bookingId = await insertBooking(
      ctx.t,
      org.organizationId,
      org.eve.id,
      "Money Order Booking",
    );
    const claimedBookingId = await ctx.t.run(async (c) =>
      c.db.insert("bookings", {
        organizationId: org.organizationId,
        kind: "service_job",
        participantProfileId: org.eve.id,
        title: "Claimed Money Booking",
        description: "Seeded claimed booking",
        notes: "",
        status: "claimed",
        totalCents: 10_000,
        totalPaidCents: 0,
        stockAllocated: false,
      }),
    );
    const insertPayment = async (
      targetBookingId: Id<"bookings">,
      kind: "payment" | "refund",
      reference: string,
    ): Promise<Id<"payments">> =>
      await ctx.t.run(async (c) =>
        c.db.insert("payments", {
          organizationId: org.organizationId,
          bookingId: targetBookingId,
          kind,
          amountCents: 1_000,
          mode: "gcash",
          reference,
          status: "unverified",
          proofFileIds: [],
          recordedBy: org.eve.id,
        }),
      );
    const olderPaymentId = await insertPayment(bookingId, "payment", "OLD-1");
    await insertPayment(bookingId, "refund", "REFUND-1");
    const newerPaymentId = await insertPayment(bookingId, "payment", "NEW-1");
    const claimedPaymentId = await insertPayment(
      claimedBookingId,
      "payment",
      "CLAIMED-1",
    );

    const inbox = await org.dana.t.query(api.admin.inbox.getStaffInbox, {
      organizationId: org.organizationId,
    });

    expect(inbox.moneyToVerify.map((row) => row.paymentId)).toEqual([
      claimedPaymentId,
      newerPaymentId,
      olderPaymentId,
    ]);
    const claimedRow = inbox.moneyToVerify.find(
      (row) => row.paymentId === claimedPaymentId,
    );
    expect(claimedRow?.bookingStatus).toBe("claimed");
    expect(claimedRow?.kind).toBe("payment");
    for (const row of inbox.moneyToVerify) {
      expect(row.kind).toBe("payment");
    }
  });

  test("expiringIntents includes already-expired and exactly-10m-boundary holds, soonest first", async () => {
    const ctx = await setupUsers();
    const org = await setupInboxOrg(ctx);
    const bookingId = await insertBooking(
      ctx.t,
      org.organizationId,
      org.eve.id,
      "Intent Boundary Booking",
    );
    const now = Date.now();
    const insertIntent = async (
      expiresAt: number,
    ): Promise<Id<"paymentIntents">> =>
      await ctx.t.run(async (c) =>
        c.db.insert("paymentIntents", {
          organizationId: org.organizationId,
          bookingId,
          provider: "stub",
          amountCents: 5_000,
          status: "requiresAction",
          createdBy: org.eve.id,
          expiresAt,
        }),
      );
    const expiredId = await insertIntent(now - 60_000);
    const boundaryId = await insertIntent(now + 10 * 60_000);
    const futureId = await insertIntent(now + 11 * 60_000);

    const inbox = await org.dana.t.query(api.admin.inbox.getStaffInbox, {
      organizationId: org.organizationId,
    });

    const ids = inbox.expiringIntents.map((row) => row.intentId);
    expect(ids).toContain(expiredId);
    expect(ids).toContain(boundaryId);
    expect(ids).not.toContain(futureId);
    expect(inbox.expiringIntents[0]?.intentId).toBe(expiredId);
    const expiries = inbox.expiringIntents.map((row) => row.expiresAt);
    expect(expiries).toEqual([...expiries].sort((a, b) => a - b));
  });

  test("expiringIntents uses +1 look-ahead: exact 500-row cap is not truncated, 501 is", async () => {
    const ctx = await setupUsers();
    const org = await setupInboxOrg(ctx);
    const bookingId = await insertBooking(
      ctx.t,
      org.organizationId,
      org.eve.id,
      "Expiring Cap Booking",
    );
    const now = Date.now();
    const insertIntent = async (expiresAt: number): Promise<void> => {
      await ctx.t.run(async (c) => {
        await c.db.insert("paymentIntents", {
          organizationId: org.organizationId,
          bookingId,
          provider: "stub",
          amountCents: 5_000,
          status: "requiresAction",
          createdBy: org.eve.id,
          expiresAt,
        });
      });
    };
    const insertManyIntents = async (count: number): Promise<void> => {
      await ctx.t.run(async (c) => {
        for (let index = 0; index < count; index += 1) {
          await c.db.insert("paymentIntents", {
            organizationId: org.organizationId,
            bookingId,
            provider: "stub",
            amountCents: 5_000,
            status: "requiresAction",
            createdBy: org.eve.id,
            expiresAt: now + 60 * 60_000,
          });
        }
      });
    };

    await insertManyIntents(499);
    await insertIntent(now + 5 * 60_000); // 500 total: within the 10m window.
    const exact = await org.dana.t.query(api.admin.inbox.getStaffInbox, {
      organizationId: org.organizationId,
    });
    expect(exact.truncated.expiringIntents).toBe(false);
    expect(exact.expiringIntents).toHaveLength(1);

    await insertManyIntents(1); // 501 total: overflow past the 500-row scan cap.
    const over = await org.dana.t.query(api.admin.inbox.getStaffInbox, {
      organizationId: org.organizationId,
    });
    expect(over.truncated.expiringIntents).toBe(true);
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
    const frank = await createExtraUser(
      ctx,
      "frank-inbox-suspended",
      "Frank Suspended",
      "delivered+frankinbox@resend.dev",
    );
    await inviteMember(
      ctx,
      org.organizationId,
      "delivered+frankinbox@resend.dev",
      "member",
      frank.t,
    );
    await ctx.t.run(async (c) => {
      await c.db.patch("userProfile", frank.id, {
        accountStatus: "suspended",
      });
    });

    const insertUntaggedFile = async (
      uploadedBy: Id<"userProfile">,
      name: string,
      moderationStatus: "flagged" | "pending",
    ): Promise<Id<"fileRecords">> =>
      await ctx.t.run(async (c) => {
        const storageId = await c.storage.store(
          new Blob([name], { type: "image/png" }),
        );
        return await c.db.insert("fileRecords", {
          storageId,
          originalName: name,
          mimeType: "image/png",
          status: moderationStatus === "flagged" ? "flagged" : "pending",
          moderationStatus,
          uploadedBy,
        });
      });

    await insertUntaggedFile(org.eve.id, "eve-untagged-flagged.png", "flagged");
    await insertUntaggedFile(org.eve.id, "eve-untagged-pending.png", "pending");
    await insertUntaggedFile(outsider.id, "outsider-flagged.png", "flagged");
    await insertUntaggedFile(frank.id, "frank-flagged.png", "flagged");

    const inbox = await org.dana.t.query(api.admin.inbox.getStaffInbox, {
      organizationId: org.organizationId,
    });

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

    const insertMembership = async (
      organizationId: Id<"organizations">,
      userProfileId: Id<"userProfile">,
      status: "active" | "suspended" = "active",
    ) =>
      await ctx.t.run(async (c) =>
        c.db.insert("memberships", {
          organizationId,
          userProfileId,
          role: "member",
          status,
        }),
      );

    const insertUntaggedFile = async (
      uploadedBy: Id<"userProfile">,
      name: string,
      moderationStatus: "flagged" | "pending",
    ): Promise<Id<"fileRecords">> =>
      await ctx.t.run(async (c) => {
        const storageId = await c.storage.store(
          new Blob([name], { type: "image/png" }),
        );
        return await c.db.insert("fileRecords", {
          storageId,
          originalName: name,
          mimeType: "image/png",
          status: moderationStatus === "flagged" ? "flagged" : "pending",
          moderationStatus,
          uploadedBy,
        });
      });

    // Default active org is the OLDEST active membership in an active org:
    // otherOrgId (older) wins over the staff org even though both active.
    const multi = await createExtraUser(
      ctx,
      "inbox-multi-org",
      "Mia Multi Org",
      "delivered+miainbox@resend.dev",
    );
    await insertMembership(otherOrgId, multi.id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await insertMembership(org.organizationId, multi.id);
    await insertUntaggedFile(multi.id, "multi-flagged.png", "flagged");
    await insertUntaggedFile(multi.id, "multi-pending.png", "pending");

    // Older membership in an archived org is skipped in favor of the next
    // active org membership.
    const archivedOrgId = await ctx.t.run(async (c) =>
      c.db.insert("organizations", {
        name: "Archived Default Org",
        slug: "archived-default-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "archived",
      }),
    );
    const archivedFirst = await createExtraUser(
      ctx,
      "inbox-archived-first",
      "Ari Archived First",
      "delivered+ariinbox@resend.dev",
    );
    await insertMembership(archivedOrgId, archivedFirst.id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await insertMembership(org.organizationId, archivedFirst.id);
    await insertUntaggedFile(
      archivedFirst.id,
      "archived-first-flagged.png",
      "flagged",
    );

    // Suspended memberships are skipped when resolving the default org.
    const suspendedFirst = await createExtraUser(
      ctx,
      "inbox-suspended-first",
      "Sam Suspended First",
      "delivered+saminbox@resend.dev",
    );
    await insertMembership(otherOrgId, suspendedFirst.id, "suspended");
    await insertMembership(org.organizationId, suspendedFirst.id);
    await insertUntaggedFile(
      suspendedFirst.id,
      "suspended-first-flagged.png",
      "flagged",
    );

    const staffInbox = await org.dana.t.query(api.admin.inbox.getStaffInbox, {
      organizationId: org.organizationId,
    });
    expect(staffInbox.filesAttention.flaggedCount).toBe(2);
    const staffFlaggedNames = staffInbox.filesAttention.flagged.map(
      (row) => row.originalName,
    );
    expect(staffFlaggedNames).toEqual(
      expect.arrayContaining([
        "archived-first-flagged.png",
        "suspended-first-flagged.png",
      ]),
    );
    expect(staffFlaggedNames).not.toContain("multi-flagged.png");
    expect(staffInbox.filesAttention.pendingCount).toBe(0);

    const otherOrgInbox = await ctx.tMaker.query(
      api.admin.inbox.getStaffInbox,
      { organizationId: otherOrgId },
    );
    const otherFlaggedNames = otherOrgInbox.filesAttention.flagged.map(
      (row) => row.originalName,
    );
    expect(otherFlaggedNames).toContain("multi-flagged.png");
    expect(otherFlaggedNames).not.toContain("archived-first-flagged.png");
    expect(otherFlaggedNames).not.toContain("suspended-first-flagged.png");
    expect(otherOrgInbox.filesAttention.pendingCount).toBe(1);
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
    );
    await ctx.t.run(async (c) => {
      await c.db.patch("userProfile", suspended.id, {
        accountStatus: "suspended",
      });
    });
    const insertUntaggedFile = async (
      uploadedBy: Id<"userProfile">,
      name: string,
      moderationStatus: "flagged" | "pending",
    ): Promise<Id<"fileRecords">> =>
      await ctx.t.run(async (c) => {
        const storageId = await c.storage.store(
          new Blob([name], { type: "image/png" }),
        );
        return await c.db.insert("fileRecords", {
          storageId,
          originalName: name,
          mimeType: "image/png",
          status: moderationStatus === "flagged" ? "flagged" : "pending",
          moderationStatus,
          uploadedBy,
        });
      });
    await insertUntaggedFile(outsider.id, "outsider-pa-flagged.png", "flagged");
    await insertUntaggedFile(outsider.id, "outsider-pa-pending.png", "pending");
    await insertUntaggedFile(
      suspended.id,
      "suspended-pa-flagged.png",
      "flagged",
    );
    // Platform admin needs a membership in the queried org for authz loading.
    const aeraId = await profileIdBySubject(ctx.t, "2");
    await ctx.t.run(async (c) =>
      c.db.insert("memberships", {
        organizationId: org.organizationId,
        userProfileId: aeraId,
        role: "member",
        status: "active",
      }),
    );

    const staffInbox = await org.dana.t.query(api.admin.inbox.getStaffInbox, {
      organizationId: org.organizationId,
    });
    expect(staffInbox.filesAttention.flaggedCount).toBe(0);
    expect(staffInbox.filesAttention.pendingCount).toBe(0);

    const adminInbox = await ctx.tAera.query(api.admin.inbox.getStaffInbox, {
      organizationId: org.organizationId,
    });
    expect(adminInbox.filesAttention.flaggedCount).toBe(0);
    expect(adminInbox.filesAttention.flagged).toEqual([]);
    expect(adminInbox.filesAttention.pendingCount).toBe(0);
  });

  test("todaySchedule lists today's bookings deduped, sorted, without cancelled/tomorrow rows", async () => {
    const ctx = await setupUsers();
    const org = await setupInboxOrg(ctx);
    const now = Date.now();

    const insertScheduleBooking = async (
      title: string,
      status: "approved" | "cancelled",
      startsAt: number,
    ): Promise<Id<"bookings">> =>
      await ctx.t.run(async (c) => {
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
        await c.db.insert("bookingLines", {
          organizationId: org.organizationId,
          bookingId,
          itemId: "laser",
          description: "Laser time",
          startsAt,
          endsAt: startsAt + 3_600_000,
          quantity: 60,
          setupFeeCents: 0,
          timeCostCents: 10_000,
          materialCostCents: 0,
          lineTotalCents: 10_000,
          rateCents: 10_000,
          unitName: "minute",
          durationMinutes: 60,
        });
        // A second line for the same booking must dedupe to one row.
        await c.db.insert("bookingLines", {
          organizationId: org.organizationId,
          bookingId,
          itemId: "laser",
          description: "Laser time (second line)",
          startsAt: startsAt + 3_600_000,
          endsAt: startsAt + 7_200_000,
          quantity: 60,
          setupFeeCents: 0,
          timeCostCents: 10_000,
          materialCostCents: 0,
          lineTotalCents: 10_000,
          rateCents: 10_000,
          unitName: "minute",
          durationMinutes: 60,
        });
        return bookingId;
      });

    const todayBookingId = await insertScheduleBooking(
      "Today Laser Job",
      "approved",
      now,
    );
    await insertScheduleBooking(
      "Tomorrow Laser Job",
      "approved",
      now + 48 * 3_600_000,
    );
    await insertScheduleBooking("Cancelled Today Job", "cancelled", now);

    const inbox = await org.dana.t.query(api.admin.inbox.getStaffInbox, {
      organizationId: org.organizationId,
    });

    expect(inbox.todaySchedule.timeZone).toBe("Asia/Manila");
    expect(inbox.todaySchedule.dayStart).toBeLessThanOrEqual(now);
    expect(inbox.todaySchedule.dayEnd).toBeGreaterThan(now);
    expect(inbox.todaySchedule.items).toHaveLength(1);
    expect(inbox.todaySchedule.items[0]?.bookingId).toBe(todayBookingId);
    expect(inbox.todaySchedule.items[0]?.title).toBe("Today Laser Job");
    expect(inbox.todaySchedule.items[0]?.participantName).toBe(
      "Eve Inbox Member",
    );
    expect(inbox.todaySchedule.items[0]?.status).toBe("approved");
    expect(inbox.todaySchedule.items[0]?.totalPaidCents).toBe(4_000);
    expect(inbox.todaySchedule.items[0]?.assignedStaffProfileId).toBeNull();
  });
});
