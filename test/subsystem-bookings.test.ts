import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import {
  BOOKING_WORKFLOWS,
  EVENT_WORKFLOW,
  RESOURCE_BOOKING_WORKFLOW,
  SERVICE_JOB_WORKFLOW,
} from "../convex/bookings/lifecycle";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import { evaluateTransition } from "../shared/workflowEngine";
import {
  flushScheduledFunctions,
  resolveTestSubject,
  setupUsers,
} from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Booking fixtures create benign text; moderation fail-closed behavior is
// covered separately in phase7ModerationQueue.test.ts.
enableUnmoderatedTextForTests();

const HOUR = 3_600_000;
const DAY = 86_400_000;
const MAX_DATE_MS = 8_640_000_000_000_000;

function nextMonday9am(offsetMinutes = 480): number {
  const today = startOfDayWithOffset(Date.now(), offsetMinutes);
  const dow = weekdayWithOffset(today, offsetMinutes);
  const diff = (1 - dow + 7) % 7;
  let candidate = today + diff * DAY + 9 * HOUR;
  if (candidate <= Date.now()) candidate += 7 * DAY;
  return candidate;
}

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type Actor = ReturnType<Ctx["t"]["withIdentity"]>;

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
  options: {
    privileges?: Array<"platform.admin" | "org.create">;
    accountStatus?: "active" | "suspended";
  } = {},
): Promise<{ id: Id<"userProfile">; t: Actor }> {
  const id = await ctx.t.run(async (c) =>
    c.db.insert("userProfile", {
      userId,
      name,
      email,
      privileges: options.privileges ?? [],
      platformAdmin: (options.privileges ?? []).includes("platform.admin"),
      accountStatus: options.accountStatus ?? "active",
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

async function addMember(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
  role: "member" | "staff" | "admin" | "owner",
  status: "active" | "suspended" = "active",
): Promise<void> {
  await ctx.t.run(async (c) => {
    await c.db.insert("memberships", {
      organizationId,
      userProfileId,
      role,
      status,
    });
  });
}

interface Shop {
  organizationId: Id<"organizations">;
  slug: string;
  harleyId: Id<"userProfile">;
  dana: { id: Id<"userProfile">; t: Actor };
  frank: { id: Id<"userProfile">; t: Actor };
  alex: { id: Id<"userProfile">; t: Actor };
  eve: { id: Id<"userProfile">; t: Actor };
  platformAdmin: { id: Id<"userProfile">; t: Actor };
  fabBookId: Id<"priceBooks">;
  flatBookId: Id<"priceBooks">;
  materialId: Id<"catalogMaterials">;
  fabTypeId: Id<"eventTypes">;
  flatTypeId: Id<"eventTypes">;
  freeTypeId: Id<"eventTypes">;
}

async function setupShop(
  ctx: Ctx,
  name = "Subsystem Booking Lab",
): Promise<Shop> {
  const organizationId = await createOrg(ctx, name);
  const slug = await ctx.t.run(async (c) => {
    const org = await c.db.get("organizations", organizationId);
    if (!org) throw new Error("org missing");
    return org.slug;
  });
  const harleyId = await profileIdBySubject(ctx.t, "1");
  await addMember(ctx, organizationId, harleyId, "member");
  const dana = await createExtraUser(
    ctx,
    "t2-dana-staff",
    "Dana Staff",
    "delivered+t2dana@resend.dev",
  );
  await addMember(ctx, organizationId, dana.id, "staff");
  const frank = await createExtraUser(
    ctx,
    "t2-frank-staff",
    "Frank Staff",
    "delivered+t2frank@resend.dev",
  );
  await addMember(ctx, organizationId, frank.id, "staff");
  const alex = await createExtraUser(
    ctx,
    "t2-alex-admin",
    "Alex Admin",
    "delivered+t2alex@resend.dev",
  );
  await addMember(ctx, organizationId, alex.id, "admin");
  const eve = await createExtraUser(
    ctx,
    "t2-eve-member",
    "Eve Member",
    "delivered+t2eve@resend.dev",
  );
  await addMember(ctx, organizationId, eve.id, "member");
  const platformAdmin = await createExtraUser(
    ctx,
    "t2-platform-admin",
    "Platform Admin",
    "delivered+t2platadmin@resend.dev",
    { privileges: ["platform.admin"] },
  );
  await addMember(ctx, organizationId, platformAdmin.id, "member");

  const { priceBookId: fabBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId, name: "T2 Fab Book", currency: "PHP" },
  );
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId,
    priceBookId: fabBookId,
    itemId: "fab",
    kind: "time",
    setupFeeCents: 15_000,
    timeRateCents: 30_000,
    unitName: "hour",
  });
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId,
    priceBookId: fabBookId,
    itemId: "fab",
    variantName: "UP",
    kind: "time",
    setupFeeCents: 10_000,
    timeRateCents: 20_000,
    unitName: "hour",
  });
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId,
    priceBookId: fabBookId,
    itemId: "fab",
    variantName: "MINUTE",
    kind: "time",
    setupFeeCents: 500,
    timeRateCents: 1_000,
    unitName: "minute",
  });
  const { priceBookId: flatBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId, name: "T2 Flat Book", currency: "PHP" },
  );
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId,
    priceBookId: flatBookId,
    itemId: "ticket",
    kind: "flat",
    amountCents: 12_000,
  });
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId,
    priceBookId: flatBookId,
    itemId: "ticket",
    variantName: "Student",
    kind: "flat",
    amountCents: 8_000,
  });
  const { materialId } = await ctx.tMaker.mutation(
    api.catalog.materials.createMaterial,
    {
      organizationId,
      name: "T2 PLA",
      category: "Filament",
      unit: "g",
      initialStockMilli: 10_000,
      unitPriceCents: 200,
      costPerUnitCents: 100,
    },
  );
  const { eventTypeId: fabTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: "T2 Fabrication",
      slug: "t2-fabrication",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      priceBookId: fabBookId,
      fileTypes: ["Images"],
    },
  );
  const { eventTypeId: flatTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: "T2 Workshop",
      slug: "t2-workshop",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      priceBookId: flatBookId,
      fileTypes: ["Images"],
    },
  );
  const { eventTypeId: freeTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: "T2 Free Event",
      slug: "t2-free-event",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
    },
  );
  return {
    organizationId,
    slug,
    harleyId,
    dana,
    frank,
    alex,
    eve,
    platformAdmin,
    fabBookId,
    flatBookId,
    materialId,
    fabTypeId,
    flatTypeId,
    freeTypeId,
  };
}

async function insertCleanFile(
  t: Ctx["t"],
  uploaderId: Id<"userProfile">,
  name: string,
  options: {
    mimeType?: string;
    organizationId?: Id<"organizations">;
    moderationStatus?: "clean" | "pending" | "flagged";
  } = {},
): Promise<{ fileId: Id<"fileRecords">; storageId: Id<"_storage"> }> {
  return await t.run(async (ctx) => {
    const mimeType = options.mimeType ?? "image/png";
    const storageId = await ctx.storage.store(
      new Blob([name], { type: mimeType }),
    );
    const moderationStatus = options.moderationStatus ?? "clean";
    const fileId = await ctx.db.insert("fileRecords", {
      ...(options.organizationId
        ? { organizationId: options.organizationId }
        : {}),
      storageId,
      originalName: name,
      mimeType,
      status: moderationStatus === "flagged" ? "flagged" : "pending",
      moderationStatus,
      uploadedBy: uploaderId,
    });
    return { fileId, storageId };
  });
}

async function auditActions(t: Ctx["t"], organizationId: Id<"organizations">) {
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

async function insertBookingRow(
  ctx: Ctx,
  input: {
    organizationId: Id<"organizations">;
    participantProfileId: Id<"userProfile">;
    kind?: Doc<"bookings">["kind"];
    status?: Doc<"bookings">["status"];
    eventTypeId?: Id<"eventTypes">;
    occurrenceId?: Id<"occurrences">;
    assignedStaffProfileId?: Id<"userProfile">;
    totalCents?: number;
    totalPaidCents?: number;
    stockAllocated?: boolean;
    stockConsumed?: boolean;
    title?: string;
    description?: string;
    notes?: string;
    moderationStatus?: Doc<"bookings">["moderationStatus"];
    moderationCategory?: string;
    moderationTaskId?: Id<"moderationTasks">;
    clientRequestId?: string;
    createdByProfileId?: Id<"userProfile">;
  },
): Promise<Id<"bookings">> {
  return await ctx.t.run(async (c) =>
    c.db.insert("bookings", {
      organizationId: input.organizationId,
      kind: input.kind ?? "event",
      eventTypeId: input.eventTypeId,
      occurrenceId: input.occurrenceId,
      participantProfileId: input.participantProfileId,
      assignedStaffProfileId: input.assignedStaffProfileId,
      createdByProfileId: input.createdByProfileId,
      title: input.title ?? "Row booking",
      description: input.description ?? "x",
      notes: input.notes ?? "",
      status: input.status ?? "pending",
      totalCents: input.totalCents ?? 0,
      totalPaidCents: input.totalPaidCents ?? 0,
      stockAllocated: input.stockAllocated ?? false,
      stockConsumed: input.stockConsumed,
      clientRequestId: input.clientRequestId,
      moderationStatus: input.moderationStatus,
      moderationCategory: input.moderationCategory,
      moderationTaskId: input.moderationTaskId,
    }),
  );
}

async function insertLineRow(
  ctx: Ctx,
  input: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
    startsAt: number;
    endsAt: number;
    itemId?: string;
    kind?: Doc<"bookingLines">["kind"];
    quantity?: number;
    setupFeeCents?: number;
    timeCostCents?: number;
    materialCostCents?: number;
    lineTotalCents?: number;
    rateCents?: number;
    unitName?: string;
    resourceId?: Id<"catalogResources">;
    durationMinutes?: number;
    description?: string;
    variantName?: string;
  },
): Promise<Id<"bookingLines">> {
  const lineTotal =
    input.lineTotalCents ??
    (input.setupFeeCents ?? 0) +
      (input.timeCostCents ?? 0) +
      (input.materialCostCents ?? 0);
  return await ctx.t.run(async (c) =>
    c.db.insert("bookingLines", {
      organizationId: input.organizationId,
      bookingId: input.bookingId,
      itemId: input.itemId ?? "ticket",
      variantName: input.variantName,
      kind: input.kind,
      description: input.description ?? "line",
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      resourceId: input.resourceId,
      quantity: input.quantity ?? 1,
      setupFeeCents: input.setupFeeCents ?? 0,
      timeCostCents: input.timeCostCents ?? 0,
      materialCostCents: input.materialCostCents ?? 0,
      lineTotalCents: lineTotal,
      rateCents: input.rateCents ?? 0,
      unitName: input.unitName ?? "unit",
      durationMinutes:
        input.durationMinutes ?? (input.endsAt - input.startsAt) / 60_000,
    }),
  );
}

async function insertPaymentRow(
  ctx: Ctx,
  input: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
    amountCents: number;
    recordedBy: Id<"userProfile">;
    reference: string;
    mode?: Doc<"payments">["mode"];
    status?: Doc<"payments">["status"];
    kind?: Doc<"payments">["kind"];
    relatedPaymentId?: Id<"payments">;
    paymentIntentId?: Id<"paymentIntents">;
    proofFileIds?: Array<Id<"_storage">>;
    proofNote?: string;
  },
): Promise<Id<"payments">> {
  return await ctx.t.run(async (c) =>
    c.db.insert("payments", {
      organizationId: input.organizationId,
      bookingId: input.bookingId,
      paymentIntentId: input.paymentIntentId,
      kind: input.kind ?? "payment",
      relatedPaymentId: input.relatedPaymentId,
      amountCents: input.amountCents,
      mode: input.mode ?? "cash",
      reference: input.reference,
      status: input.status ?? "recorded",
      proofFileIds: input.proofFileIds ?? [],
      proofNote: input.proofNote,
      recordedBy: input.recordedBy,
    }),
  );
}

async function bookingDoc(
  ctx: Ctx,
  bookingId: Id<"bookings">,
): Promise<Doc<"bookings">> {
  const doc = await ctx.t.run((c) => c.db.get("bookings", bookingId));
  if (!doc) throw new Error("booking missing");
  return doc;
}

async function stockOf(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  materialId: Id<"catalogMaterials">,
): Promise<number> {
  return await ctx.t.run(async (c) => {
    const doc = await c.db.get("catalogMaterials", materialId);
    if (!doc || doc.organizationId !== organizationId)
      throw new Error("material missing");
    return doc.currentStockMilli;
  });
}

describe("T2 lifecycle matrix and integration", () => {
  test("exhaustive workflow matrix: every state/target/actor/guard decision", () => {
    type RuleSpec = {
      to: string;
      actors: ReadonlyArray<string>;
      guard?: string;
    };
    const STAFF = ["staff", "admin", "owner"] as const;
    const ALL_ACTORS = [
      "participant",
      "staff",
      "admin",
      "owner",
      "system",
    ] as const;
    const ALL_STATES = [
      "pending",
      "approved",
      "rejected",
      "completed",
      "cancelled",
      "paid",
      "claimed",
    ] as const;
    type MatrixKind = "service_job" | "event" | "resource_booking";
    const expectedRules: Record<
      MatrixKind,
      Record<string, ReadonlyArray<RuleSpec>>
    > = {
      service_job: {
        pending: [
          { to: "approved", actors: STAFF, guard: "makerAssigned" },
          { to: "rejected", actors: STAFF },
          { to: "cancelled", actors: [...STAFF, "participant"] },
        ],
        approved: [
          { to: "pending", actors: STAFF },
          { to: "completed", actors: STAFF },
          { to: "cancelled", actors: [...STAFF, "participant"] },
        ],
        completed: [
          { to: "approved", actors: STAFF },
          { to: "paid", actors: ["system"] },
        ],
        paid: [
          { to: "completed", actors: STAFF },
          { to: "claimed", actors: [...STAFF, "participant"] },
        ],
        claimed: [{ to: "paid", actors: STAFF }],
        rejected: [{ to: "pending", actors: STAFF }],
        cancelled: [{ to: "pending", actors: STAFF }],
      },
      event: {
        pending: [
          { to: "approved", actors: STAFF },
          { to: "rejected", actors: STAFF },
          { to: "cancelled", actors: [...STAFF, "participant"] },
        ],
        approved: [
          { to: "pending", actors: STAFF },
          { to: "completed", actors: STAFF },
          { to: "paid", actors: ["system"] },
          { to: "cancelled", actors: [...STAFF, "participant"] },
        ],
        completed: [
          { to: "approved", actors: STAFF },
          { to: "paid", actors: ["system"] },
        ],
        paid: [{ to: "completed", actors: STAFF }],
        rejected: [{ to: "pending", actors: STAFF }],
        cancelled: [{ to: "pending", actors: STAFF }],
        claimed: [],
      },
      resource_booking: {
        pending: [
          { to: "approved", actors: STAFF },
          { to: "rejected", actors: STAFF },
          { to: "cancelled", actors: [...STAFF, "participant"] },
        ],
        approved: [
          { to: "completed", actors: STAFF },
          { to: "cancelled", actors: [...STAFF, "participant"] },
          { to: "paid", actors: ["system"] },
        ],
        completed: [{ to: "paid", actors: ["system"] }],
        paid: [{ to: "completed", actors: STAFF }],
        rejected: [{ to: "pending", actors: STAFF }],
        cancelled: [{ to: "pending", actors: STAFF }],
      },
    };
    const defs: Record<MatrixKind, (typeof BOOKING_WORKFLOWS)[MatrixKind]> = {
      service_job: SERVICE_JOB_WORKFLOW,
      event: EVENT_WORKFLOW,
      resource_booking: RESOURCE_BOOKING_WORKFLOW,
    };

    for (const kind of Object.keys(expectedRules) as MatrixKind[]) {
      const def = defs[kind];
      const expectedStates =
        kind === "resource_booking"
          ? ALL_STATES.filter((state) => state !== "claimed")
          : [...ALL_STATES];
      expect(def.states).toEqual(expectedStates);
      expect(BOOKING_WORKFLOWS[kind]).toBe(def);
      const expectedEdges = new Set<string>();
      for (const [from, rules] of Object.entries(expectedRules[kind])) {
        for (const rule of rules) {
          expectedEdges.add(`${from}->${rule.to}`);
          // Guard false always denies with guard-failed.
          if (rule.guard) {
            const denied = evaluateTransition(def, {
              from,
              to: rule.to,
              actor: rule.actors[0],
              guards: { [rule.guard]: false },
            });
            expect(denied.allowed).toBe(false);
            expect(denied.reasons).toEqual([`guard-failed:${rule.guard}`]);
            expect(denied.effects).toEqual([]);
          }
          for (const actor of ALL_ACTORS) {
            const allowed = rule.actors.includes(actor);
            const evaluation = evaluateTransition(def, {
              from,
              to: rule.to,
              actor,
              guards: rule.guard ? { [rule.guard]: true } : undefined,
            });
            expect(
              evaluation.allowed,
              `${kind} ${from}->${rule.to} actor=${actor}`,
            ).toBe(allowed);
            if (!allowed) {
              expect(evaluation.reasons).toEqual(["actor-not-allowed"]);
            } else {
              expect(evaluation.reasons).toEqual([]);
            }
          }
        }
      }
      const declared = Object.entries(def.transitions).flatMap(
        ([from, targets]) => targets.map((to) => `${from}->${to}`),
      );
      expect(new Set(declared)).toEqual(expectedEdges);
      expect(Object.keys(def.transitionRules ?? {}).sort()).toEqual(
        Object.keys(expectedRules[kind])
          .filter((from) => (expectedRules[kind][from]?.length ?? 0) > 0)
          .sort(),
      );
      for (const from of expectedStates) {
        for (const to of expectedStates) {
          const edge = `${from}->${to}`;
          if (expectedEdges.has(edge)) continue;
          for (const actor of ALL_ACTORS) {
            const evaluation = evaluateTransition(def, {
              from,
              to,
              actor,
              guards: { makerAssigned: true },
            });
            expect(
              evaluation.allowed,
              `${kind} ${edge} actor=${actor} should be disallowed`,
            ).toBe(false);
            expect(evaluation.reasons).toEqual(["unknown-transition"]);
            expect(evaluation.effects).toEqual([]);
            expect(evaluation.compensations).toEqual([]);
          }
        }
      }
    }
    // Effect/compensation declarations are part of the contract.
    expect(
      evaluateTransition(SERVICE_JOB_WORKFLOW, {
        from: "pending",
        to: "approved",
        actor: "staff",
        guards: { makerAssigned: true },
      }),
    ).toMatchObject({
      allowed: true,
      effects: ["stock.allocated", "notify-participant"],
      compensations: [],
    });
    expect(
      evaluateTransition(SERVICE_JOB_WORKFLOW, {
        from: "approved",
        to: "cancelled",
        actor: "participant",
      }),
    ).toMatchObject({
      allowed: true,
      effects: ["seat.released", "stock.released", "notify-participant"],
      compensations: ["release-resources", "release-stock"],
    });
    expect(
      evaluateTransition(EVENT_WORKFLOW, {
        from: "pending",
        to: "rejected",
        actor: "staff",
      }),
    ).toMatchObject({
      effects: [],
      compensations: ["release-resources"],
    });
    expect(
      evaluateTransition(EVENT_WORKFLOW, {
        from: "approved",
        to: "cancelled",
        actor: "staff",
      }),
    ).toMatchObject({
      effects: ["seat.released", "notify-participant"],
      compensations: ["release-resources", "release-stock"],
    });
  });

  test("service_job lifecycle: guards, self-approval, stock cycles, consumed rewind, claimed", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "T2 Service Lifecycle Lab");
    const start = nextMonday9am();
    const makeJob = async (
      title: string,
      hourOffset: number,
      useMaterial = true,
      qty = 2000,
    ) =>
      await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabTypeId,
        title,
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start + hourOffset * HOUR,
            endsAt: start + (hourOffset + 1) * HOUR,
            ...(useMaterial
              ? {
                  materials: [
                    { materialId: shop.materialId, quantityMilli: qty },
                  ],
                }
              : {}),
          },
        ],
      });

    const job = await makeJob("Stock cycle", 0);
    expect(await stockOf(ctx, shop.organizationId, shop.materialId)).toBe(
      10_000,
    );
    // Participant self-approval is blocked even before the actor matrix.
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId: shop.organizationId,
        bookingId: job.bookingId,
        to: "approved",
      }),
    ).rejects.toThrow(/Forbidden: participants cannot approve their own/);
    // Participant cannot reject or complete; same-state is a no-op.
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId: shop.organizationId,
        bookingId: job.bookingId,
        to: "rejected",
      }),
    ).rejects.toThrow(
      /Invalid transition pending -> rejected: actor-not-allowed/,
    );
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId: shop.organizationId,
        bookingId: job.bookingId,
        to: "completed",
      }),
    ).rejects.toThrow(/Invalid transition/);
    const same = await ctx.tHarley.mutation(
      api.bookings.bookings.transitionBookingStatus,
      {
        organizationId: shop.organizationId,
        bookingId: job.bookingId,
        to: "pending",
      },
    );
    expect(same).toEqual({
      from: "pending",
      to: "pending",
      changed: false,
      registrationStatus: null,
    });

    // Unassigned approval guard fails for every staff-tier actor.
    for (const actor of [shop.dana.t, shop.frank.t, shop.alex.t, ctx.tMaker]) {
      await expect(
        actor.mutation(api.bookings.bookings.transitionBookingStatus, {
          organizationId: shop.organizationId,
          bookingId: job.bookingId,
          to: "approved",
        }),
      ).rejects.toThrow(/guard-failed:makerAssigned/);
    }
    // Participant cannot assign staff; staff can.
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.assignStaff, {
        organizationId: shop.organizationId,
        bookingId: job.bookingId,
        staffProfileId: shop.dana.id,
      }),
    ).rejects.toThrow(/Forbidden/);
    await shop.dana.t.mutation(api.bookings.bookings.assignStaff, {
      organizationId: shop.organizationId,
      bookingId: job.bookingId,
      staffProfileId: shop.dana.id,
    });
    await expect(
      shop.frank.t.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId: shop.organizationId,
        bookingId: job.bookingId,
        to: "approved",
      }),
    ).rejects.toThrow(/guard-failed:makerAssigned/);
    const approved = await shop.dana.t.mutation(
      api.bookings.bookings.transitionBookingStatus,
      {
        organizationId: shop.organizationId,
        bookingId: job.bookingId,
        to: "approved",
      },
    );
    expect(approved).toMatchObject({
      from: "pending",
      to: "approved",
      changed: true,
    });
    expect(await stockOf(ctx, shop.organizationId, shop.materialId)).toBe(8000);
    expect(await bookingDoc(ctx, job.bookingId)).toMatchObject({
      stockAllocated: true,
    });

    // Approved -> rejected/claimed/paid are disallowed; participant may cancel.
    for (const to of ["rejected", "claimed", "paid"] as const) {
      await expect(
        shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
          organizationId: shop.organizationId,
          bookingId: job.bookingId,
          to,
        }),
      ).rejects.toThrow(/Invalid transition approved ->/);
    }
    const cancelled = await ctx.tHarley.mutation(
      api.bookings.bookings.transitionBookingStatus,
      {
        organizationId: shop.organizationId,
        bookingId: job.bookingId,
        to: "cancelled",
      },
    );
    expect(cancelled.to).toBe("cancelled");
    expect(await stockOf(ctx, shop.organizationId, shop.materialId)).toBe(
      10_000,
    );
    const cancelledDoc = await bookingDoc(ctx, job.bookingId);
    expect(cancelledDoc.stockAllocated).toBe(false);
    expect(cancelledDoc.archivalDeadline).toBeGreaterThan(Date.now());
    // Participant cannot leave cancelled; staff can reactivate (clears deadline).
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId: shop.organizationId,
        bookingId: job.bookingId,
        to: "pending",
      }),
    ).rejects.toThrow(/actor-not-allowed/);
    await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: job.bookingId,
      to: "pending",
    });
    expect(
      (await bookingDoc(ctx, job.bookingId)).archivalDeadline,
    ).toBeUndefined();
    // Second allocate/release cycle succeeds with fresh journal references.
    await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: job.bookingId,
      to: "approved",
    });
    expect(await stockOf(ctx, shop.organizationId, shop.materialId)).toBe(8000);
    await shop.alex.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: job.bookingId,
      to: "cancelled",
    });
    expect(await stockOf(ctx, shop.organizationId, shop.materialId)).toBe(
      10_000,
    );
    const movements = await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("stockMovements")
        .withIndex("by_material", (q) => q.eq("materialId", shop.materialId))
        .collect();
      return rows.map((r) => ({ delta: r.deltaMilli, ref: r.referenceId }));
    });
    const refs = movements
      .map((m) => m.ref)
      .filter((r): r is string => r !== undefined);
    expect(refs).toHaveLength(4);
    expect(new Set(refs).size).toBe(4);
    expect(movements.map((m) => m.delta)).toEqual([
      10_000, -2000, 2000, -2000, 2000,
    ]);

    // Self-approval is blocked even when a staff-tier user is the participant.
    const selfJob = await shop.dana.t.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabTypeId,
        title: "Staff self booking",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start + 2 * HOUR,
            endsAt: start + 3 * HOUR,
          },
        ],
      },
    );
    await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
      organizationId: shop.organizationId,
      bookingId: selfJob.bookingId,
      staffProfileId: shop.frank.id,
    });
    await expect(
      shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId: shop.organizationId,
        bookingId: selfJob.bookingId,
        to: "approved",
      }),
    ).rejects.toThrow(/Forbidden: participants cannot approve their own/);
    // Owner/admin can approve even when assigned to another staff member.
    const approvedByAdmin = await shop.alex.t.mutation(
      api.bookings.bookings.transitionBookingStatus,
      {
        organizationId: shop.organizationId,
        bookingId: selfJob.bookingId,
        to: "approved",
      },
    );
    expect(approvedByAdmin.to).toBe("approved");
    // Owner can reject pending and rejected can only go back to pending.
    const rejectedJob = await makeJob("Rejected job", 4, false);
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: rejectedJob.bookingId,
      to: "rejected",
    });
    const rejectedDoc = await bookingDoc(ctx, rejectedJob.bookingId);
    expect(rejectedDoc.status).toBe("rejected");
    expect(rejectedDoc.archivalDeadline).toBeGreaterThan(Date.now());
    for (const to of ["approved", "cancelled", "completed"] as const) {
      await expect(
        ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
          organizationId: shop.organizationId,
          bookingId: rejectedJob.bookingId,
          to,
        }),
      ).rejects.toThrow(/Invalid transition rejected ->/);
    }
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: rejectedJob.bookingId,
      to: "pending",
    });
    expect(
      (await bookingDoc(ctx, rejectedJob.bookingId)).archivalDeadline,
    ).toBeUndefined();

    // Consumed stock stays consumed across rewind/reactivation and cancel.
    const consumedJob = await makeJob("Consumed job", 6);
    await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
      organizationId: shop.organizationId,
      bookingId: consumedJob.bookingId,
      staffProfileId: shop.dana.id,
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: consumedJob.bookingId,
      to: "approved",
    });
    expect(await stockOf(ctx, shop.organizationId, shop.materialId)).toBe(8000);
    const completed = await shop.dana.t.mutation(
      api.bookings.bookings.transitionBookingStatus,
      {
        organizationId: shop.organizationId,
        bookingId: consumedJob.bookingId,
        to: "completed",
      },
    );
    expect(completed.to).toBe("completed");
    expect(await stockOf(ctx, shop.organizationId, shop.materialId)).toBe(8000);
    expect(await bookingDoc(ctx, consumedJob.bookingId)).toMatchObject({
      stockConsumed: true,
      stockAllocated: false,
    });
    const consumedMovementCount = await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("stockMovements")
        .withIndex("by_material", (q) => q.eq("materialId", shop.materialId))
        .collect();
      return rows.length;
    });
    // completed -> approved -> pending -> approved: no reallocation when consumed.
    await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: consumedJob.bookingId,
      to: "approved",
    });
    await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: consumedJob.bookingId,
      to: "pending",
    });
    await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: consumedJob.bookingId,
      to: "approved",
    });
    expect(await stockOf(ctx, shop.organizationId, shop.materialId)).toBe(8000);
    await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: consumedJob.bookingId,
      to: "cancelled",
    });
    expect(await stockOf(ctx, shop.organizationId, shop.materialId)).toBe(8000);
    expect(await bookingDoc(ctx, consumedJob.bookingId)).toMatchObject({
      stockConsumed: true,
      stockAllocated: false,
    });
    const consumedMovementCountAfter = await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("stockMovements")
        .withIndex("by_material", (q) => q.eq("materialId", shop.materialId))
        .collect();
      return rows.length;
    });
    expect(consumedMovementCountAfter).toBe(consumedMovementCount);

    // Paid/claimed path with payment auto-transition.
    const paidJob = await makeJob("Paid job", 8, false);
    await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
      organizationId: shop.organizationId,
      bookingId: paidJob.bookingId,
      staffProfileId: shop.dana.id,
    });
    for (const to of ["approved", "completed"] as const) {
      await shop.dana.t.mutation(
        api.bookings.bookings.transitionBookingStatus,
        {
          organizationId: shop.organizationId,
          bookingId: paidJob.bookingId,
          to,
        },
      );
    }
    expect(await bookingDoc(ctx, paidJob.bookingId)).toMatchObject({
      status: "completed",
      stockConsumed: true,
    });
    const paidPayment = await shop.dana.t.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId: shop.organizationId,
        bookingId: paidJob.bookingId,
        amountCents: paidJob.totalCents,
        mode: "cash",
        reference: "T2-LIFECYCLE-PAID-1",
      },
    );
    expect(paidPayment).toMatchObject({
      bookingStatus: "paid",
      totalPaidCents: paidJob.totalCents,
    });
    // Paid -> completed is staff-allowed but snaps back to paid when fully paid.
    const paidToCompleted = await shop.dana.t.mutation(
      api.bookings.bookings.transitionBookingStatus,
      {
        organizationId: shop.organizationId,
        bookingId: paidJob.bookingId,
        to: "completed",
      },
    );
    expect(paidToCompleted).toMatchObject({ from: "paid", to: "paid" });
    expect((await bookingDoc(ctx, paidJob.bookingId)).status).toBe("paid");
    // Paid -> claimed by participant sets archival deadline.
    const claimed = await ctx.tHarley.mutation(
      api.bookings.bookings.transitionBookingStatus,
      {
        organizationId: shop.organizationId,
        bookingId: paidJob.bookingId,
        to: "claimed",
      },
    );
    expect(claimed.to).toBe("claimed");
    expect(
      (await bookingDoc(ctx, paidJob.bookingId)).archivalDeadline,
    ).toBeGreaterThan(Date.now());
    for (const to of [
      "pending",
      "approved",
      "cancelled",
      "rejected",
      "completed",
    ] as const) {
      await expect(
        shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
          organizationId: shop.organizationId,
          bookingId: paidJob.bookingId,
          to,
        }),
      ).rejects.toThrow(/Invalid transition claimed ->/);
    }
    await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: paidJob.bookingId,
      to: "paid",
    });
    expect(
      (await bookingDoc(ctx, paidJob.bookingId)).archivalDeadline,
    ).toBeUndefined();
    await flushScheduledFunctions(ctx.t);
  });

  test("event and resource_booking workflows: actor matrix, prepaid auto-pay, terminal aliases", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "T2 Event Resource Lifecycle Lab");
    const start = nextMonday9am();
    const makeEvent = async (title: string, hourOffset: number) =>
      await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: shop.flatTypeId,
        title,
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start + hourOffset * HOUR,
            endsAt: start + (hourOffset + 1) * HOUR,
          },
        ],
      });

    const booking = await makeEvent("Event actor matrix", 0);
    // Unrelated member is denied; participant self-approval blocked.
    await expect(
      shop.eve.t.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId: shop.organizationId,
        bookingId: booking.bookingId,
        to: "approved",
      }),
    ).rejects.toThrow(/Forbidden/);
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId: shop.organizationId,
        bookingId: booking.bookingId,
        to: "approved",
      }),
    ).rejects.toThrow(/Forbidden: participants cannot approve their own/);
    // Event approval has no maker-assignment guard; any staff-tier actor works.
    const approved = await shop.alex.t.mutation(
      api.bookings.bookings.transitionBookingStatus,
      {
        organizationId: shop.organizationId,
        bookingId: booking.bookingId,
        to: "approved",
      },
    );
    expect(approved).toMatchObject({ from: "pending", to: "approved" });
    // Approved -> pending only staff; participant denied.
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId: shop.organizationId,
        bookingId: booking.bookingId,
        to: "pending",
      }),
    ).rejects.toThrow(/actor-not-allowed/);
    await shop.frank.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      to: "pending",
    });
    // Pending -> paid is system-only; staff denied.
    await expect(
      ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId: shop.organizationId,
        bookingId: booking.bookingId,
        to: "paid",
      }),
    ).rejects.toThrow(/Invalid transition pending -> paid/);
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      to: "approved",
    });
    // Participant may cancel approved event.
    await ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      to: "cancelled",
    });
    expect(await bookingDoc(ctx, booking.bookingId)).toMatchObject({
      status: "cancelled",
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      to: "pending",
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      to: "approved",
    });
    const completed = await shop.dana.t.mutation(
      api.bookings.bookings.transitionBookingStatus,
      {
        organizationId: shop.organizationId,
        bookingId: booking.bookingId,
        to: "completed",
      },
    );
    expect(completed.to).toBe("completed");
    for (const to of ["cancelled", "pending", "claimed"] as const) {
      await expect(
        ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
          organizationId: shop.organizationId,
          bookingId: booking.bookingId,
          to,
        }),
      ).rejects.toThrow(/Invalid transition completed ->/);
    }
    // completed -> approved is staff-allowed reactivation.
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      to: "approved",
    });
    expect((await bookingDoc(ctx, booking.bookingId)).status).toBe("approved");

    // Prepaid event: pending + full recorded payment stays pending; approval
    // auto-transitions through approved -> paid.
    const prepaid = await makeEvent("Prepaid event", 2);
    const fullPayment = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId: shop.organizationId,
        bookingId: prepaid.bookingId,
        amountCents: prepaid.totalCents,
        mode: "cash",
        reference: "T2-EVENT-PREPAID-1",
      },
    );
    expect(fullPayment.bookingStatus).toBe("pending");
    const autoPaid = await ctx.tMaker.mutation(
      api.bookings.bookings.transitionBookingStatus,
      {
        organizationId: shop.organizationId,
        bookingId: prepaid.bookingId,
        to: "approved",
      },
    );
    expect(autoPaid).toMatchObject({
      from: "pending",
      to: "paid",
      changed: true,
    });
    expect(await bookingDoc(ctx, prepaid.bookingId)).toMatchObject({
      status: "paid",
      totalPaidCents: prepaid.totalCents,
    });
    // Event claimed is not reachable from paid.
    for (const actor of [ctx.tMaker, ctx.tHarley]) {
      await expect(
        actor.mutation(api.bookings.bookings.transitionBookingStatus, {
          organizationId: shop.organizationId,
          bookingId: prepaid.bookingId,
          to: "claimed",
        }),
      ).rejects.toThrow(/Invalid transition paid -> claimed/);
    }
    // paid -> completed is staff-allowed; full payment snaps back to paid.
    const paidCompleted = await shop.dana.t.mutation(
      api.bookings.bookings.transitionBookingStatus,
      {
        organizationId: shop.organizationId,
        bookingId: prepaid.bookingId,
        to: "completed",
      },
    );
    expect(paidCompleted).toMatchObject({ from: "paid", to: "paid" });
    // Unpaid row directly in paid lets staff complete without auto-pay.
    const directPaid = await insertBookingRow(ctx, {
      organizationId: shop.organizationId,
      participantProfileId: shop.harleyId,
      kind: "event",
      eventTypeId: shop.flatTypeId,
      status: "paid",
      totalCents: 1000,
    });
    const directCompleted = await shop.dana.t.mutation(
      api.bookings.bookings.transitionBookingStatus,
      {
        organizationId: shop.organizationId,
        bookingId: directPaid,
        to: "completed",
      },
    );
    expect(directCompleted).toMatchObject({ from: "paid", to: "completed" });

    // Resource booking workflow: no approved -> pending edge, no claimed.
    const resource = await insertBookingRow(ctx, {
      organizationId: shop.organizationId,
      participantProfileId: shop.harleyId,
      kind: "resource_booking",
      status: "pending",
      totalCents: 1000,
    });
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId: shop.organizationId,
        bookingId: resource,
        to: "approved",
      }),
    ).rejects.toThrow(/Forbidden/);
    await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: resource,
      to: "approved",
    });
    for (const to of ["pending", "rejected", "claimed"] as const) {
      await expect(
        shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
          organizationId: shop.organizationId,
          bookingId: resource,
          to,
        }),
      ).rejects.toThrow(/Invalid transition approved ->/);
    }
    await ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: resource,
      to: "cancelled",
    });
    expect((await bookingDoc(ctx, resource)).status).toBe("cancelled");
    await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: resource,
      to: "pending",
    });
    await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: resource,
      to: "approved",
    });
    await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: resource,
      to: "completed",
    });
    for (const to of ["approved", "cancelled", "pending"] as const) {
      await expect(
        shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
          organizationId: shop.organizationId,
          bookingId: resource,
          to,
        }),
      ).rejects.toThrow(/Invalid transition completed ->/);
    }
    // completed -> paid is system-only; direct system transition via prepaid.
    const prepaidResource = await insertBookingRow(ctx, {
      organizationId: shop.organizationId,
      participantProfileId: shop.harleyId,
      kind: "resource_booking",
      status: "pending",
      totalCents: 2000,
    });
    await insertPaymentRow(ctx, {
      organizationId: shop.organizationId,
      bookingId: prepaidResource,
      amountCents: 2000,
      recordedBy: shop.dana.id,
      reference: "T2-RESOURCE-PREPAID-1",
    });
    await ctx.t.run((c) =>
      c.db.patch("bookings", prepaidResource, { totalPaidCents: 2000 }),
    );
    const autoPaidResource = await shop.dana.t.mutation(
      api.bookings.bookings.transitionBookingStatus,
      {
        organizationId: shop.organizationId,
        bookingId: prepaidResource,
        to: "approved",
      },
    );
    expect(autoPaidResource).toMatchObject({
      from: "pending",
      to: "paid",
      changed: true,
    });
    // paid -> completed staff allowed; full payment snaps back to paid.
    const resourceCompleted = await shop.dana.t.mutation(
      api.bookings.bookings.transitionBookingStatus,
      {
        organizationId: shop.organizationId,
        bookingId: prepaidResource,
        to: "completed",
      },
    );
    expect(resourceCompleted).toMatchObject({ from: "paid", to: "paid" });
    await flushScheduledFunctions(ctx.t);
  });
});

test("occurrence seat guards: waitlist promotion, approval mode, completed/cancelled/past, checked-in release", async () => {
  const ctx = await setupUsers();
  const shop = await setupShop(ctx, "T2 Occurrence Seat Lab");
  const start = nextMonday9am();
  const makeOccurrence = async (
    offsetHours: number,
    capacity: number,
    eventTypeId: Id<"eventTypes"> = shop.flatTypeId,
  ) =>
    await ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
      organizationId: shop.organizationId,
      eventTypeId,
      startsAt: start + offsetHours * HOUR,
      endsAt: start + (offsetHours + 1) * HOUR,
      capacity,
    });
  const createEventBooking = async (
    actor: Actor,
    occurrenceId: Id<"occurrences">,
    startsAt: number,
    title: string,
    eventTypeId: Id<"eventTypes"> = shop.flatTypeId,
  ) =>
    await actor.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId,
      occurrenceId,
      title,
      description: "x",
      lines: [{ itemId: "ticket", startsAt, endsAt: startsAt + HOUR }],
    });

  // Capacity 1: second booking is waitlisted and cannot approve until promotion.
  const occ1 = await makeOccurrence(0, 1);
  const first = await createEventBooking(
    ctx.tHarley,
    occ1.occurrenceId,
    start,
    "Seat holder",
  );
  expect(first.registrationStatus).toBe("registered");
  const second = await createEventBooking(
    shop.eve.t,
    occ1.occurrenceId,
    start,
    "Waitlisted",
  );
  expect(second.registrationStatus).toBe("waitlisted");
  await expect(
    shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: second.bookingId,
      to: "approved",
    }),
  ).rejects.toThrow(/does not hold a seat/);
  expect((await bookingDoc(ctx, second.bookingId)).status).toBe("pending");
  // Cancelling the holder releases the seat and promotes the waitlist.
  await ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: first.bookingId,
    to: "cancelled",
  });
  const regsAfterCancel = await ctx.t.run(async (c) =>
    c.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occ1.occurrenceId),
      )
      .collect(),
  );
  expect(
    regsAfterCancel.find((r) => r.participantProfileId === shop.eve.id)?.status,
  ).toBe("registered");
  const approvedSecond = await shop.dana.t.mutation(
    api.bookings.bookings.transitionBookingStatus,
    {
      organizationId: shop.organizationId,
      bookingId: second.bookingId,
      to: "approved",
    },
  );
  expect(approvedSecond).toMatchObject({
    from: "pending",
    to: "approved",
    registrationStatus: "registered",
  });

  // Completed occurrence: approval succeeds without reserve/guard deadlock
  // and without creating new seats.
  const occ2 = await makeOccurrence(2, 5);
  const booking3 = await createEventBooking(
    ctx.tHarley,
    occ2.occurrenceId,
    start + 2 * HOUR,
    "Completed occurrence booking",
  );
  await ctx.tMaker.mutation(api.events.occurrences.completeOccurrence, {
    occurrenceId: occ2.occurrenceId,
  });
  const regsBeforeApprove = await ctx.t.run(async (c) =>
    c.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occ2.occurrenceId),
      )
      .collect(),
  );
  expect(regsBeforeApprove).toHaveLength(1);
  expect(regsBeforeApprove[0]?.status).toBe("noShow");
  const completedApprove = await shop.dana.t.mutation(
    api.bookings.bookings.transitionBookingStatus,
    {
      organizationId: shop.organizationId,
      bookingId: booking3.bookingId,
      to: "approved",
    },
  );
  expect(completedApprove).toMatchObject({
    from: "pending",
    to: "approved",
    registrationStatus: null,
  });
  const regsAfterApprove = await ctx.t.run(async (c) =>
    c.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occ2.occurrenceId),
      )
      .collect(),
  );
  expect(regsAfterApprove.map((r) => r._id)).toEqual(
    regsBeforeApprove.map((r) => r._id),
  );
  const completedOk = await shop.dana.t.mutation(
    api.bookings.bookings.transitionBookingStatus,
    {
      organizationId: shop.organizationId,
      bookingId: booking3.bookingId,
      to: "completed",
    },
  );
  expect(completedOk.to).toBe("completed");

  // Cancelled occurrence blocks reservation/approval.
  const occ3 = await makeOccurrence(4, 5);
  const booking5 = await createEventBooking(
    ctx.tHarley,
    occ3.occurrenceId,
    start + 4 * HOUR,
    "Cancelled occurrence booking",
  );
  await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
    occurrenceId: occ3.occurrenceId,
  });
  await expect(
    shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: booking5.bookingId,
      to: "approved",
    }),
  ).rejects.toThrow(/no longer scheduled in the future/);

  // Scheduled but past occurrence blocks reservation/approval.
  const occ4 = await makeOccurrence(6, 5);
  const booking6 = await createEventBooking(
    ctx.tHarley,
    occ4.occurrenceId,
    start + 6 * HOUR,
    "Past occurrence booking",
  );
  await ctx.t.run((c) =>
    c.db.patch("occurrences", occ4.occurrenceId, {
      startsAt: Date.now() - HOUR,
      endsAt: Date.now(),
    }),
  );
  await expect(
    shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: booking6.bookingId,
      to: "approved",
    }),
  ).rejects.toThrow(/no longer scheduled in the future/);

  // Approval-mode registration starts pendingApproval and is approved by the
  // booking approval reserve path (registered or waitlisted by capacity).
  const { eventTypeId: approvalTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId: shop.organizationId,
      name: "T2 Approval Event",
      slug: "t2-approval-event",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 1,
      priceBookId: shop.flatBookId,
      registrationMode: "approval",
    },
  );
  const occ5 = await makeOccurrence(8, 1, approvalTypeId);
  const approvalA = await createEventBooking(
    ctx.tHarley,
    occ5.occurrenceId,
    start + 8 * HOUR,
    "Approval A",
    approvalTypeId,
  );
  expect(approvalA.registrationStatus).toBe("pendingApproval");
  const approvalB = await createEventBooking(
    shop.eve.t,
    occ5.occurrenceId,
    start + 8 * HOUR,
    "Approval B",
    approvalTypeId,
  );
  expect(approvalB.registrationStatus).toBe("pendingApproval");
  const approvalApproved = await shop.dana.t.mutation(
    api.bookings.bookings.transitionBookingStatus,
    {
      organizationId: shop.organizationId,
      bookingId: approvalA.bookingId,
      to: "approved",
    },
  );
  expect(approvalApproved.registrationStatus).toBe("registered");
  await expect(
    shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: approvalB.bookingId,
      to: "approved",
    }),
  ).rejects.toThrow(/does not hold a seat/);
  const approvalRegs = await ctx.t.run(async (c) =>
    c.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occ5.occurrenceId),
      )
      .collect(),
  );
  // The failed approval rolled back its pendingApproval -> waitlisted patch.
  expect(
    approvalRegs.find((r) => r.participantProfileId === shop.eve.id)?.status,
  ).toBe("pendingApproval");
  await ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: approvalA.bookingId,
    to: "cancelled",
  });
  const approvalBApproved = await shop.dana.t.mutation(
    api.bookings.bookings.transitionBookingStatus,
    {
      organizationId: shop.organizationId,
      bookingId: approvalB.bookingId,
      to: "approved",
    },
  );
  expect(approvalBApproved.registrationStatus).toBe("registered");

  // checkedIn/attended/noShow seats are never cancelled by booking release.
  const occ6 = await makeOccurrence(10, 5);
  const actors = [ctx.tHarley, shop.eve.t, shop.alex.t];
  const seatedStatuses = ["checkedIn", "attended", "noShow"] as const;
  const bookings = [];
  for (const [index, actor] of actors.entries()) {
    const created = await createEventBooking(
      actor,
      occ6.occurrenceId,
      start + 10 * HOUR,
      `Seat status ${index}`,
    );
    await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: created.bookingId,
      to: "approved",
    });
    bookings.push(created);
  }
  await ctx.t.run(async (c) => {
    const regs = await c.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occ6.occurrenceId),
      )
      .collect();
    for (const [index, participant] of [
      shop.harleyId,
      shop.eve.id,
      shop.alex.id,
    ].entries()) {
      const reg = regs.find((r) => r.participantProfileId === participant);
      if (!reg) throw new Error("reg missing");
      await c.db.patch("registrations", reg._id, {
        status: seatedStatuses[index] as "checkedIn" | "attended" | "noShow",
      });
    }
  });
  for (const created of bookings) {
    await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: created.bookingId,
      to: "cancelled",
    });
  }
  const regsAfterRelease = await ctx.t.run(async (c) =>
    c.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occ6.occurrenceId),
      )
      .collect(),
  );
  expect(regsAfterRelease.map((r) => r.status).sort()).toEqual([
    "attended",
    "checkedIn",
    "noShow",
  ]);
  await flushScheduledFunctions(ctx.t);
});

test("updateBookingStatus aliases, assignment validation/rollback, role policy", async () => {
  const ctx = await setupUsers();
  const shop = await setupShop(ctx, "T2 Status Assignment Lab");
  const start = nextMonday9am();
  const booking = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.flatTypeId,
      title: "Alias booking",
      description: "x",
      lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
    },
  );

  for (const [normalized, aliases] of [
    ["pending", ["pending", "Pending"]],
    ["approved", ["approved", "Approved"]],
    ["rejected", ["rejected", "Rejected"]],
    ["completed", ["completed", "Completed"]],
    ["cancelled", ["cancelled", "Cancelled"]],
    ["paid", ["paid", "Paid"]],
    ["claimed", ["claimed", "Claimed"]],
  ] as const) {
    for (const alias of aliases) {
      await ctx.t.run((c) =>
        c.db.patch("bookings", booking.bookingId, { status: normalized }),
      );
      const result = await ctx.tMaker.mutation(
        api.bookings.bookings.updateBookingStatus,
        {
          organizationId: shop.organizationId,
          bookingId: booking.bookingId,
          status: alias,
        },
      );
      expect(result).toEqual({
        from: normalized,
        to: normalized,
        changed: false,
        registrationStatus: null,
      });
    }
  }

  // Reset booking status after alias sweep before role tests.
  await ctx.t.run((c) =>
    c.db.patch("bookings", booking.bookingId, { status: "pending" }),
  );
  // Legacy participant/member rejected; unrelated member rejected.
  await expect(
    ctx.tHarley.mutation(api.bookings.bookings.updateBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      status: "Approved",
    }),
  ).rejects.toThrow(/Forbidden/);
  await expect(
    shop.eve.t.mutation(api.bookings.bookings.updateBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      status: "Approved",
    }),
  ).rejects.toThrow(/Forbidden/);
  await expect(
    shop.eve.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      to: "approved",
    }),
  ).rejects.toThrow(/Forbidden/);

  // Staff-tier updateBookingStatus transition and legacy assignment.
  const job = await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
    organizationId: shop.organizationId,
    kind: "service_job",
    eventTypeId: shop.fabTypeId,
    title: "Assignment booking",
    description: "x",
    lines: [
      {
        itemId: "fab",
        startsAt: start + 2 * HOUR,
        endsAt: start + 3 * HOUR,
      },
    ],
  });
  const assigned = await ctx.tMaker.mutation(
    api.bookings.bookings.updateBookingStatus,
    {
      organizationId: shop.organizationId,
      bookingId: job.bookingId,
      makerId: shop.dana.id,
    },
  );
  expect(assigned).toEqual({
    from: "pending",
    to: "pending",
    changed: true,
    registrationStatus: null,
  });
  expect((await bookingDoc(ctx, job.bookingId)).assignedStaffProfileId).toBe(
    shop.dana.id,
  );
  const assignedAgain = await ctx.tMaker.mutation(
    api.bookings.bookings.updateBookingStatus,
    {
      organizationId: shop.organizationId,
      bookingId: job.bookingId,
      makerId: shop.dana.id,
    },
  );
  expect(assignedAgain.changed).toBe(false);
  await expect(
    ctx.tMaker.mutation(api.bookings.bookings.updateBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: job.bookingId,
      makerId: shop.harleyId,
    }),
  ).rejects.toThrow(/Cannot assign a booking to its participant/);
  await expect(
    ctx.tMaker.mutation(api.bookings.bookings.updateBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: job.bookingId,
      makerId: shop.eve.id,
    }),
  ).rejects.toThrow(/Assignee must be an active staff-tier member/);

  const suspendedStaff = await createExtraUser(
    ctx,
    "t2-suspended-staff",
    "Suspended Staff",
    "delivered+t2suspended@resend.dev",
  );
  await addMember(ctx, shop.organizationId, suspendedStaff.id, "staff");
  await ctx.t.run((c) =>
    c.db.patch("userProfile", suspendedStaff.id, {
      accountStatus: "suspended",
    }),
  );
  await expect(
    ctx.tMaker.mutation(api.bookings.bookings.updateBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: job.bookingId,
      makerId: suspendedStaff.id,
    }),
  ).rejects.toThrow(/Assignee account is suspended/);
  await expect(
    ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
      organizationId: shop.organizationId,
      bookingId: job.bookingId,
      staffProfileId: suspendedStaff.id,
    }),
  ).rejects.toThrow(/Assignee account is suspended/);
  await expect(
    ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
      organizationId: shop.organizationId,
      bookingId: job.bookingId,
      staffProfileId: shop.harleyId,
    }),
  ).rejects.toThrow(/Cannot assign a booking to its participant/);
  await expect(
    ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
      organizationId: shop.organizationId,
      bookingId: job.bookingId,
      staffProfileId: shop.eve.id,
    }),
  ).rejects.toThrow(/Assignee must be an active staff-tier member/);
  const temp = await createExtraUser(
    ctx,
    "t2-deleted-profile",
    "Deleted Profile",
    "delivered+t2deleted@resend.dev",
  );
  await ctx.t.run((c) => c.db.delete("userProfile", temp.id));
  await expect(
    ctx.tMaker.mutation(api.bookings.bookings.updateBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: job.bookingId,
      makerId: temp.id,
    }),
  ).rejects.toThrow(/Assignee profile not found/);
  await expect(
    ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
      organizationId: shop.organizationId,
      bookingId: job.bookingId,
      staffProfileId: temp.id,
    }),
  ).rejects.toThrow(/Assignee must be an active staff-tier member/);

  // Platform admin org member can assign staff through policy.
  await shop.platformAdmin.t.mutation(api.bookings.bookings.assignStaff, {
    organizationId: shop.organizationId,
    bookingId: job.bookingId,
    staffProfileId: shop.frank.id,
  });
  expect((await bookingDoc(ctx, job.bookingId)).assignedStaffProfileId).toBe(
    shop.frank.id,
  );

  // Unassignment with makerId null + audit, idempotent second call.
  const unassigned = await ctx.tMaker.mutation(
    api.bookings.bookings.updateBookingStatus,
    {
      organizationId: shop.organizationId,
      bookingId: job.bookingId,
      makerId: null,
    },
  );
  expect(unassigned).toEqual({
    from: "pending",
    to: "pending",
    changed: true,
    registrationStatus: null,
  });
  expect(
    (await bookingDoc(ctx, job.bookingId)).assignedStaffProfileId,
  ).toBeUndefined();
  const unassignedAgain = await ctx.tMaker.mutation(
    api.bookings.bookings.updateBookingStatus,
    {
      organizationId: shop.organizationId,
      bookingId: job.bookingId,
      makerId: null,
    },
  );
  expect(unassignedAgain.changed).toBe(false);

  // Combined assignment + invalid status rolls back both writes and audit.
  await expect(
    ctx.tMaker.mutation(api.bookings.bookings.updateBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: job.bookingId,
      makerId: shop.dana.id,
      status: "Completed",
    }),
  ).rejects.toThrow(/Invalid transition pending -> completed/);
  expect(
    (await bookingDoc(ctx, job.bookingId)).assignedStaffProfileId,
  ).toBeUndefined();
  expect((await bookingDoc(ctx, job.bookingId)).status).toBe("pending");
  // Combined assignment + allowed transition commits both.
  const combined = await ctx.tMaker.mutation(
    api.bookings.bookings.updateBookingStatus,
    {
      organizationId: shop.organizationId,
      bookingId: job.bookingId,
      makerId: shop.dana.id,
      status: "Approved",
    },
  );
  expect(combined).toEqual({
    from: "pending",
    to: "approved",
    changed: true,
    registrationStatus: null,
  });
  expect(await bookingDoc(ctx, job.bookingId)).toMatchObject({
    status: "approved",
    assignedStaffProfileId: shop.dana.id,
  });
  const audits = await auditActions(ctx.t, shop.organizationId);
  expect(
    audits.filter(
      (a) => a.action === "booking.assigned" && a.details === "unassigned",
    ),
  ).toHaveLength(1);
  expect(audits.some((a) => a.action === "booking.statusChanged")).toBe(true);
  // Staff can complete approved event, participant cannot.
  await expect(
    ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      to: "completed",
    }),
  ).rejects.toThrow(
    /Invalid transition pending -> completed|actor-not-allowed/,
  );
  await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: booking.bookingId,
    to: "approved",
  });
  await expect(
    ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      to: "completed",
    }),
  ).rejects.toThrow(/actor-not-allowed/);
  await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: booking.bookingId,
    to: "completed",
  });
  expect((await bookingDoc(ctx, booking.bookingId)).status).toBe("completed");
  await flushScheduledFunctions(ctx.t);
});

test("payments: participant vs staff recording, caps, replay, confirmation matrix, void, cancelled occurrence", async () => {
  const ctx = await setupUsers();
  const shop = await setupShop(ctx, "T2 Payments State Lab");
  const start = nextMonday9am();
  const makeEvent = async (title: string, hourOffset = 0) =>
    await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.flatTypeId,
      title,
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: start + hourOffset * HOUR,
          endsAt: start + (hourOffset + 1) * HOUR,
        },
      ],
    });

  const booking = await makeEvent("Payment state booking");
  const p1 = await ctx.tHarley.mutation(api.bookings.payments.recordPayment, {
    organizationId: shop.organizationId,
    bookingId: booking.bookingId,
    amountCents: 3000,
    mode: "gcash",
    reference: "T2-PAY-1",
    proofNote: "deposit one",
  });
  expect(p1).toMatchObject({
    paymentStatus: "unverified",
    totalPaidCents: 0,
    bookingStatus: "pending",
  });
  const p1Doc = await ctx.t.run((c) => c.db.get("payments", p1.paymentId));
  expect(p1Doc).toMatchObject({
    status: "unverified",
    proofNote: "deposit one",
    amountCents: 3000,
    mode: "gcash",
  });
  // Idempotent participant replay while still unverified.
  const p1Replay = await ctx.tHarley.mutation(
    api.bookings.payments.recordPayment,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 3000,
      mode: "gcash",
      reference: "T2-PAY-1",
    },
  );
  expect(p1Replay).toMatchObject({
    paymentId: p1.paymentId,
    deduplicated: true,
    paymentStatus: "unverified",
    totalPaidCents: 0,
    bookingStatus: "pending",
  });
  await expect(
    ctx.tHarley.mutation(api.bookings.payments.recordPayment, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 3001,
      mode: "gcash",
      reference: "T2-PAY-1",
    }),
  ).rejects.toThrow(/Duplicate payment reference: T2-PAY-1/);
  // Invalid amount/reference validation.
  await expect(
    ctx.tHarley.mutation(api.bookings.payments.recordPayment, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 0,
      mode: "gcash",
      reference: "T2-PAY-ZERO",
    }),
  ).rejects.toThrow(/amountCents must be positive/);
  await expect(
    ctx.tHarley.mutation(api.bookings.payments.recordPayment, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: -100,
      mode: "gcash",
      reference: "T2-PAY-NEG",
    }),
  ).rejects.toThrow(/amountCents must be a non-negative integer/);
  await expect(
    ctx.tHarley.mutation(api.bookings.payments.recordPayment, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 1.5,
      mode: "gcash",
      reference: "T2-PAY-FRAC",
    }),
  ).rejects.toThrow(/amountCents must be a non-negative integer/);
  await expect(
    ctx.tHarley.mutation(api.bookings.payments.recordPayment, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 100,
      mode: "gcash",
      reference: "   ",
    }),
  ).rejects.toThrow(/reference must not be empty/);

  const p2 = await ctx.tHarley.mutation(api.bookings.payments.recordPayment, {
    organizationId: shop.organizationId,
    bookingId: booking.bookingId,
    amountCents: 3000,
    mode: "gcash",
    reference: "T2-PAY-2",
  });
  expect(p2.paymentStatus).toBe("unverified");
  // Unverified submissions count toward the remaining-balance cap.
  await expect(
    ctx.tHarley.mutation(api.bookings.payments.recordPayment, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 6001,
      mode: "gcash",
      reference: "T2-PAY-OVER-1",
    }),
  ).rejects.toThrow(/Payment exceeds the remaining booking balance/);
  // Staff payments are recorded immediately and trusted.
  const staffPay1 = await shop.dana.t.mutation(
    api.bookings.payments.recordPayment,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 2000,
      mode: "cash",
      reference: "T2-PAY-STAFF-1",
    },
  );
  expect(staffPay1).toMatchObject({
    paymentStatus: "recorded",
    totalPaidCents: 2000,
    bookingStatus: "pending",
  });
  await expect(
    shop.dana.t.mutation(api.bookings.payments.recordPayment, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 4001,
      mode: "cash",
      reference: "T2-PAY-OVER-2",
    }),
  ).rejects.toThrow(/Payment exceeds the remaining booking balance/);
  const staffPay2 = await shop.dana.t.mutation(
    api.bookings.payments.recordPayment,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 4000,
      mode: "cash",
      reference: "T2-PAY-STAFF-2",
    },
  );
  expect(staffPay2).toMatchObject({
    paymentStatus: "recorded",
    totalPaidCents: 6000,
    bookingStatus: "pending",
  });
  await expect(
    shop.dana.t.mutation(api.bookings.payments.recordPayment, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 1,
      mode: "cash",
      reference: "T2-PAY-OVER-3",
    }),
  ).rejects.toThrow(/Payment exceeds the remaining booking balance/);

  // Confirmation off a pending booking stays pending until dispatch allows.
  const confirmed1 = await shop.dana.t.mutation(
    api.bookings.payments.confirmPayment,
    { organizationId: shop.organizationId, paymentId: p1.paymentId },
  );
  expect(confirmed1).toEqual({
    paymentId: p1.paymentId,
    totalPaidCents: 9000,
    bookingStatus: "pending",
  });
  await expect(
    shop.dana.t.mutation(api.bookings.payments.confirmPayment, {
      organizationId: shop.organizationId,
      paymentId: p1.paymentId,
    }),
  ).rejects.toThrow(/Payment is recorded, not unverified/);
  // Participant replay of the now-recorded reference is rejected by status.
  await expect(
    ctx.tHarley.mutation(api.bookings.payments.recordPayment, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 3000,
      mode: "gcash",
      reference: "T2-PAY-1",
    }),
  ).rejects.toThrow(
    /Duplicate payment reference: T2-PAY-1 \(existing payment is recorded\)/,
  );
  const confirmed2 = await shop.dana.t.mutation(
    api.bookings.payments.confirmPayment,
    { organizationId: shop.organizationId, paymentId: p2.paymentId },
  );
  expect(confirmed2).toEqual({
    paymentId: p2.paymentId,
    totalPaidCents: 12_000,
    bookingStatus: "pending",
  });
  // Approval now triggers the system paid transition and staff replay still
  // works idempotently after auto-paid.
  const approved = await shop.frank.t.mutation(
    api.bookings.bookings.transitionBookingStatus,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      to: "approved",
    },
  );
  expect(approved).toMatchObject({
    from: "pending",
    to: "paid",
    changed: true,
  });
  const replayAfterPaid = await shop.dana.t.mutation(
    api.bookings.payments.recordPayment,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 2000,
      mode: "cash",
      reference: "T2-PAY-STAFF-1",
    },
  );
  expect(replayAfterPaid).toMatchObject({
    paymentId: staffPay1.paymentId,
    deduplicated: true,
    paymentStatus: "recorded",
    totalPaidCents: 12_000,
    bookingStatus: "paid",
  });
  const paymentRows = await ctx.t.run(async (c) =>
    c.db
      .query("payments")
      .withIndex("by_booking", (q) => q.eq("bookingId", booking.bookingId))
      .collect(),
  );
  expect(paymentRows).toHaveLength(4);

  // Confirm allowed statuses: pending, approved, completed.
  for (const status of ["pending", "approved", "completed"] as const) {
    const b = await makeEvent(`Confirm ${status}`, 2);
    if (status === "approved" || status === "completed") {
      await shop.dana.t.mutation(
        api.bookings.bookings.transitionBookingStatus,
        {
          organizationId: shop.organizationId,
          bookingId: b.bookingId,
          to: "approved",
        },
      );
    }
    if (status === "completed") {
      await shop.dana.t.mutation(
        api.bookings.bookings.transitionBookingStatus,
        {
          organizationId: shop.organizationId,
          bookingId: b.bookingId,
          to: "completed",
        },
      );
    }
    const unverified = await ctx.tHarley.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId: shop.organizationId,
        bookingId: b.bookingId,
        amountCents: b.totalCents,
        mode: "gcash",
        reference: `T2-CONFIRM-${status}`,
      },
    );
    expect(unverified.paymentStatus).toBe("unverified");
    const result = await shop.dana.t.mutation(
      api.bookings.payments.confirmPayment,
      { organizationId: shop.organizationId, paymentId: unverified.paymentId },
    );
    expect(result).toMatchObject({
      totalPaidCents: b.totalCents,
      bookingStatus: status === "pending" ? "pending" : "paid",
    });
  }
  // Confirm denied statuses: paid, cancelled, rejected, claimed.
  for (const status of ["paid", "cancelled", "rejected", "claimed"] as const) {
    const b = await makeEvent(`Denied confirm ${status}`, 4);
    const unverified = await ctx.tHarley.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId: shop.organizationId,
        bookingId: b.bookingId,
        amountCents: 1000,
        mode: "gcash",
        reference: `T2-DENY-${status}`,
      },
    );
    await ctx.t.run((c) => c.db.patch("bookings", b.bookingId, { status }));
    await expect(
      shop.dana.t.mutation(api.bookings.payments.confirmPayment, {
        organizationId: shop.organizationId,
        paymentId: unverified.paymentId,
      }),
    ).rejects.toThrow(
      new RegExp(`Cannot confirm a payment for a ${status} booking`),
    );
    expect(
      (await ctx.t.run((c) => c.db.get("payments", unverified.paymentId)))
        ?.status,
    ).toBe("unverified");
  }

  // Cancelled occurrence blocks both confirmation and new payment recording.
  const { occurrenceId } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: start + 20 * HOUR,
      endsAt: start + 21 * HOUR,
    },
  );
  const occBooking = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.flatTypeId,
      occurrenceId,
      title: "Cancelled occurrence payments",
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: start + 20 * HOUR,
          endsAt: start + 21 * HOUR,
        },
      ],
    },
  );
  const occUnverified = await ctx.tHarley.mutation(
    api.bookings.payments.recordPayment,
    {
      organizationId: shop.organizationId,
      bookingId: occBooking.bookingId,
      amountCents: 5000,
      mode: "gcash",
      reference: "T2-OCC-CANCEL-PAY",
    },
  );
  await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
    occurrenceId,
  });
  await expect(
    shop.dana.t.mutation(api.bookings.payments.confirmPayment, {
      organizationId: shop.organizationId,
      paymentId: occUnverified.paymentId,
    }),
  ).rejects.toThrow(/occurrence is cancelled/);
  await expect(
    ctx.tHarley.mutation(api.bookings.payments.recordPayment, {
      organizationId: shop.organizationId,
      bookingId: occBooking.bookingId,
      amountCents: 1000,
      mode: "gcash",
      reference: "T2-OCC-CANCEL-PAY-2",
    }),
  ).rejects.toThrow(/occurrence is cancelled/);

  // Void only unverified payments; idempotent; recomputes stale cache; works
  // after cancellation; refund rows are not voidable.
  const voidBooking = await makeEvent("Void booking", 6);
  const rec = await shop.dana.t.mutation(api.bookings.payments.recordPayment, {
    organizationId: shop.organizationId,
    bookingId: voidBooking.bookingId,
    amountCents: 5000,
    mode: "cash",
    reference: "T2-VOID-REC",
  });
  const unv = await ctx.tHarley.mutation(api.bookings.payments.recordPayment, {
    organizationId: shop.organizationId,
    bookingId: voidBooking.bookingId,
    amountCents: 3000,
    mode: "gcash",
    reference: "T2-VOID-UNV",
  });
  await ctx.t.run((c) =>
    c.db.patch("bookings", voidBooking.bookingId, { totalPaidCents: 99_999 }),
  );
  const voided = await shop.dana.t.mutation(api.bookings.payments.voidPayment, {
    organizationId: shop.organizationId,
    paymentId: unv.paymentId,
  });
  expect(voided).toEqual({
    paymentId: unv.paymentId,
    status: "void",
    totalPaidCents: 5000,
  });
  expect((await bookingDoc(ctx, voidBooking.bookingId)).totalPaidCents).toBe(
    5000,
  );
  const voidedAgain = await shop.dana.t.mutation(
    api.bookings.payments.voidPayment,
    { organizationId: shop.organizationId, paymentId: unv.paymentId },
  );
  expect(voidedAgain).toEqual({
    paymentId: unv.paymentId,
    status: "void",
    totalPaidCents: 5000,
  });
  await expect(
    shop.dana.t.mutation(api.bookings.payments.voidPayment, {
      organizationId: shop.organizationId,
      paymentId: rec.paymentId,
    }),
  ).rejects.toThrow(/only unverified payments can be voided/);
  const refund = await shop.dana.t.mutation(
    api.bookings.payments.refundPayment,
    {
      organizationId: shop.organizationId,
      paymentId: rec.paymentId,
      amountCents: 1000,
    },
  );
  await expect(
    shop.dana.t.mutation(api.bookings.payments.voidPayment, {
      organizationId: shop.organizationId,
      paymentId: refund.refundId,
    }),
  ).rejects.toThrow(/Only payment rows can be voided/);
  // Void after cancellation (both booking and occurrence). New recording on
  // a cancelled booking is rejected; existing unverified rows can be voided.
  const cancelUnv = await ctx.tHarley.mutation(
    api.bookings.payments.recordPayment,
    {
      organizationId: shop.organizationId,
      bookingId: voidBooking.bookingId,
      amountCents: 500,
      mode: "gcash",
      reference: "T2-VOID-AFTER-CANCEL",
    },
  );
  await ctx.t.run((c) =>
    c.db.patch("bookings", voidBooking.bookingId, { status: "cancelled" }),
  );
  await expect(
    ctx.tHarley.mutation(api.bookings.payments.recordPayment, {
      organizationId: shop.organizationId,
      bookingId: voidBooking.bookingId,
      amountCents: 100,
      mode: "gcash",
      reference: "T2-VOID-CANCELLED-NEW",
    }),
  ).rejects.toThrow(/Booking in status cancelled cannot receive payments/);
  const voidedAfterCancel = await shop.dana.t.mutation(
    api.bookings.payments.voidPayment,
    { organizationId: shop.organizationId, paymentId: cancelUnv.paymentId },
  );
  expect(voidedAfterCancel).toEqual({
    paymentId: cancelUnv.paymentId,
    status: "void",
    totalPaidCents: 4000,
  });
  const occVoided = await shop.dana.t.mutation(
    api.bookings.payments.voidPayment,
    { organizationId: shop.organizationId, paymentId: occUnverified.paymentId },
  );
  expect(occVoided).toEqual({
    paymentId: occUnverified.paymentId,
    status: "void",
    totalPaidCents: 0,
  });
  const audits = await auditActions(ctx.t, shop.organizationId);
  expect(audits.some((a) => a.action === "payment.recorded")).toBe(true);
  expect(audits.some((a) => a.action === "payment.confirmed")).toBe(true);
  expect(
    audits.filter(
      (a) => a.action === "payment.voided" && a.targetId === unv.paymentId,
    ),
  ).toHaveLength(1);
  expect(audits.some((a) => a.action === "payment.voided")).toBe(true);
  await flushScheduledFunctions(ctx.t);
});

test("payments: markBookingPaid partial/amend/zero-total/unverified, amendPaymentMetadata, DTO privacy", async () => {
  const ctx = await setupUsers();
  const shop = await setupShop(ctx, "T2 Mark Amend Lab");
  const start = nextMonday9am();
  const makeEvent = async (title: string, hourOffset = 0) =>
    await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.flatTypeId,
      title,
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: start + hourOffset * HOUR,
          endsAt: start + (hourOffset + 1) * HOUR,
        },
      ],
    });

  // Validation: participant denied, empty receipt/proof rejected.
  const booking = await makeEvent("Mark paid booking");
  await expect(
    ctx.tHarley.mutation(api.bookings.payments.markBookingPaid, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      receiptString: "NO",
      paymentMode: "cash",
      proof: "x",
    }),
  ).rejects.toThrow(/Forbidden/);
  await expect(
    shop.dana.t.mutation(api.bookings.payments.markBookingPaid, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      receiptString: "   ",
      paymentMode: "cash",
      proof: "x",
    }),
  ).rejects.toThrow(/receiptString must not be empty/);
  await expect(
    shop.dana.t.mutation(api.bookings.payments.markBookingPaid, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      receiptString: "R1",
      paymentMode: "cash",
      proof: "   ",
    }),
  ).rejects.toThrow(/proof must not be empty/);

  // Partial recorded payment + markBookingPaid records the exact remainder.
  await shop.dana.t.mutation(api.bookings.bookings.updateBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: booking.bookingId,
    status: "Approved",
  });
  const partial = await shop.dana.t.mutation(
    api.bookings.payments.recordPayment,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 4000,
      mode: "cash",
      reference: "T2-MARK-PART",
    },
  );
  const proof1 = await insertCleanFile(ctx.t, shop.dana.id, "mark-proof1.png", {
    organizationId: shop.organizationId,
  });
  const marked = await shop.dana.t.mutation(
    api.bookings.payments.markBookingPaid,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      receiptString: "T2-MARK-BAL",
      paymentMode: "bank transfer",
      proof: "balance proof",
      proofFileIds: [proof1.fileId],
    },
  );
  expect(marked).toMatchObject({
    totalPaidCents: 12_000,
    bookingStatus: "paid",
  });
  expect(marked.paymentId).not.toBe(partial.paymentId);
  const markedDoc = await ctx.t.run((c) =>
    c.db.get("payments", marked.paymentId as Id<"payments">),
  );
  expect(markedDoc).toMatchObject({
    kind: "payment",
    amountCents: 8000,
    mode: "bank",
    reference: "T2-MARK-BAL",
    proofNote: "balance proof",
    status: "recorded",
    proofFileIds: [proof1.storageId],
  });
  expect(
    (await ctx.t.run((c) => c.db.get("fileRecords", proof1.fileId)))
      ?.claimedById,
  ).toBe(String(marked.paymentId));

  // Fully covered -> amend latest recorded payment's metadata/proof, release
  // the replaced proof claim, and never create an extra payment row.
  const proof2 = await insertCleanFile(ctx.t, shop.dana.id, "mark-proof2.png", {
    organizationId: shop.organizationId,
  });
  const amended = await shop.dana.t.mutation(
    api.bookings.payments.markBookingPaid,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      receiptString: "T2-MARK-BAL2",
      paymentMode: "others",
      proof: "amended balance proof",
      proofFileIds: [proof2.fileId],
    },
  );
  expect(amended).toMatchObject({
    paymentId: marked.paymentId,
    totalPaidCents: 12_000,
    bookingStatus: "paid",
  });
  const amendedDoc = await ctx.t.run((c) =>
    c.db.get("payments", marked.paymentId as Id<"payments">),
  );
  expect(amendedDoc).toMatchObject({
    reference: "T2-MARK-BAL2",
    mode: "other",
    proofNote: "amended balance proof",
    proofFileIds: [proof2.storageId],
  });
  expect(
    (await ctx.t.run((c) => c.db.get("fileRecords", proof1.fileId)))?.status,
  ).toBe("pending");
  expect(
    (await ctx.t.run((c) => c.db.get("fileRecords", proof2.fileId)))?.status,
  ).toBe("claimed");

  // Duplicate reference collision on amendment rejects and rolls back.
  const otherBooking = await makeEvent("Duplicate amend ref", 2);
  const otherPayment = await shop.dana.t.mutation(
    api.bookings.payments.recordPayment,
    {
      organizationId: shop.organizationId,
      bookingId: otherBooking.bookingId,
      amountCents: 1000,
      mode: "other",
      reference: "T2-DUP-OTHER",
    },
  );
  await expect(
    shop.dana.t.mutation(api.bookings.payments.markBookingPaid, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      receiptString: "T2-DUP-OTHER",
      paymentMode: "others",
      proof: "collide",
    }),
  ).rejects.toThrow(/Duplicate payment reference: T2-DUP-OTHER/);
  const amendedPaymentId = amended.paymentId;
  if (!amendedPaymentId) throw new Error("amended payment id missing");
  expect(
    (await ctx.t.run((c) => c.db.get("payments", amendedPaymentId)))?.reference,
  ).toBe("T2-MARK-BAL2");
  expect(otherPayment.paymentId).toBeTruthy();

  // Closed bookings cannot be marked paid.
  for (const status of ["claimed", "cancelled", "rejected"] as const) {
    await ctx.t.run((c) =>
      c.db.patch("bookings", otherBooking.bookingId, { status }),
    );
    await expect(
      shop.dana.t.mutation(api.bookings.payments.markBookingPaid, {
        organizationId: shop.organizationId,
        bookingId: otherBooking.bookingId,
        receiptString: "CLOSED",
        paymentMode: "cash",
        proof: "x",
      }),
    ).rejects.toThrow(
      new RegExp(`Booking in status ${status} cannot be marked paid`),
    );
  }

  // Unverified-covered booking rejects until confirmed or voided.
  const unverifiedBooking = await makeEvent("Unverified coverage", 4);
  await shop.dana.t.mutation(api.bookings.bookings.updateBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: unverifiedBooking.bookingId,
    status: "Approved",
  });
  await shop.dana.t.mutation(api.bookings.payments.recordPayment, {
    organizationId: shop.organizationId,
    bookingId: unverifiedBooking.bookingId,
    amountCents: 2000,
    mode: "cash",
    reference: "T2-UNV-COVERED-REC",
  });
  const unverified = await ctx.tHarley.mutation(
    api.bookings.payments.recordPayment,
    {
      organizationId: shop.organizationId,
      bookingId: unverifiedBooking.bookingId,
      amountCents: 10_000,
      mode: "gcash",
      reference: "T2-UNV-COVERED",
    },
  );
  await expect(
    shop.dana.t.mutation(api.bookings.payments.markBookingPaid, {
      organizationId: shop.organizationId,
      bookingId: unverifiedBooking.bookingId,
      receiptString: "T2-UNV-MARK",
      paymentMode: "cash",
      proof: "x",
    }),
  ).rejects.toThrow(/covered by unverified payments/);
  await shop.dana.t.mutation(api.bookings.payments.confirmPayment, {
    organizationId: shop.organizationId,
    paymentId: unverified.paymentId,
  });
  const amendedCovered = await shop.dana.t.mutation(
    api.bookings.payments.markBookingPaid,
    {
      organizationId: shop.organizationId,
      bookingId: unverifiedBooking.bookingId,
      receiptString: "T2-UNV-MARK-OK",
      paymentMode: "cash",
      proof: "confirmed coverage",
    },
  );
  expect(amendedCovered).toMatchObject({
    paymentId: unverified.paymentId,
    totalPaidCents: 12_000,
    bookingStatus: "paid",
  });
  // Only-unverified case (no recorded rows) has the same guard.
  const onlyUnverifiedBooking = await makeEvent("Only unverified", 6);
  await ctx.tHarley.mutation(api.bookings.payments.recordPayment, {
    organizationId: shop.organizationId,
    bookingId: onlyUnverifiedBooking.bookingId,
    amountCents: 12_000,
    mode: "gcash",
    reference: "T2-ONLY-UNV",
  });
  await expect(
    shop.dana.t.mutation(api.bookings.payments.markBookingPaid, {
      organizationId: shop.organizationId,
      bookingId: onlyUnverifiedBooking.bookingId,
      receiptString: "T2-ONLY-UNV-MARK",
      paymentMode: "cash",
      proof: "x",
    }),
  ).rejects.toThrow(/covered by unverified payments/);

  // Zero-total booking: pending rejected, approved transitions to paid with
  // no payment row; already paid is audited and idempotent.
  const zeroBooking = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.freeTypeId,
      title: "Zero total booking",
      description: "x",
      lines: [],
    },
  );
  expect(zeroBooking.totalCents).toBe(0);
  await expect(
    shop.dana.t.mutation(api.bookings.payments.markBookingPaid, {
      organizationId: shop.organizationId,
      bookingId: zeroBooking.bookingId,
      receiptString: "FREE-EARLY",
      paymentMode: "cash",
      proof: "free",
    }),
  ).rejects.toThrow(/cannot be marked paid/);
  await shop.dana.t.mutation(api.bookings.bookings.updateBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: zeroBooking.bookingId,
    status: "Approved",
  });
  const zeroPaid = await shop.dana.t.mutation(
    api.bookings.payments.markBookingPaid,
    {
      organizationId: shop.organizationId,
      bookingId: zeroBooking.bookingId,
      receiptString: "FREE-1",
      paymentMode: "cash",
      proof: "free seat",
    },
  );
  expect(zeroPaid).toEqual({
    paymentId: null,
    totalPaidCents: 0,
    bookingStatus: "paid",
  });
  const zeroAgain = await shop.dana.t.mutation(
    api.bookings.payments.markBookingPaid,
    {
      organizationId: shop.organizationId,
      bookingId: zeroBooking.bookingId,
      receiptString: "FREE-2",
      paymentMode: "cash",
      proof: "free seat",
    },
  );
  expect(zeroAgain).toEqual({
    paymentId: null,
    totalPaidCents: 0,
    bookingStatus: "paid",
  });
  const zeroPayments = await ctx.t.run(async (c) =>
    c.db
      .query("payments")
      .withIndex("by_booking", (q) => q.eq("bookingId", zeroBooking.bookingId))
      .collect(),
  );
  expect(zeroPayments).toEqual([]);

  // amendPaymentMetadata validation and behavior.
  const amendBooking = await makeEvent("Amend metadata booking", 8);
  await shop.dana.t.mutation(api.bookings.bookings.updateBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: amendBooking.bookingId,
    status: "Approved",
  });
  const amendProof1 = await insertCleanFile(ctx.t, shop.dana.id, "amend1.png", {
    organizationId: shop.organizationId,
  });
  const amendProof2 = await insertCleanFile(ctx.t, shop.dana.id, "amend2.png", {
    organizationId: shop.organizationId,
  });
  const payA = await shop.dana.t.mutation(api.bookings.payments.recordPayment, {
    organizationId: shop.organizationId,
    bookingId: amendBooking.bookingId,
    amountCents: 5000,
    mode: "cash",
    reference: "T2-AMEND-A",
    proofNote: "original note",
    proofFileIds: [amendProof1.fileId],
  });
  const payB = await shop.dana.t.mutation(api.bookings.payments.recordPayment, {
    organizationId: shop.organizationId,
    bookingId: amendBooking.bookingId,
    amountCents: 1000,
    mode: "cash",
    reference: "T2-AMEND-B",
  });
  const payUnverified = await ctx.tHarley.mutation(
    api.bookings.payments.recordPayment,
    {
      organizationId: shop.organizationId,
      bookingId: amendBooking.bookingId,
      amountCents: 100,
      mode: "gcash",
      reference: "T2-AMEND-UNV",
    },
  );
  await expect(
    shop.dana.t.mutation(api.bookings.payments.amendPaymentMetadata, {
      organizationId: shop.organizationId,
      paymentId: payUnverified.paymentId,
      proofNote: "no",
    }),
  ).rejects.toThrow(/Only recorded payments can be amended/);
  await expect(
    ctx.tHarley.mutation(api.bookings.payments.amendPaymentMetadata, {
      organizationId: shop.organizationId,
      paymentId: payA.paymentId,
      proofNote: "no",
    }),
  ).rejects.toThrow(/Forbidden/);
  await expect(
    shop.dana.t.mutation(api.bookings.payments.amendPaymentMetadata, {
      organizationId: shop.organizationId,
      paymentId: payA.paymentId,
      reference: "   ",
    }),
  ).rejects.toThrow(/reference must not be empty/);
  await expect(
    shop.dana.t.mutation(api.bookings.payments.amendPaymentMetadata, {
      organizationId: shop.organizationId,
      paymentId: payA.paymentId,
      reference: "T2-AMEND-B",
    }),
  ).rejects.toThrow(/Duplicate payment reference: T2-AMEND-B/);
  // Void rows never block reference reuse.
  const voidRefPayment = await insertPaymentRow(ctx, {
    organizationId: shop.organizationId,
    bookingId: amendBooking.bookingId,
    amountCents: 100,
    recordedBy: shop.dana.id,
    reference: "T2-AMEND-VOIDED-REF",
    mode: "bank",
    status: "void",
  });
  expect(voidRefPayment).toBeTruthy();
  const amendedMeta = await shop.dana.t.mutation(
    api.bookings.payments.amendPaymentMetadata,
    {
      organizationId: shop.organizationId,
      paymentId: payA.paymentId,
      reference: "T2-AMEND-VOIDED-REF",
      mode: "bank",
      proofNote: "corrected note",
      proofFileIds: [amendProof2.fileId],
    },
  );
  expect(amendedMeta).toMatchObject({
    _id: payA.paymentId,
    reference: "T2-AMEND-VOIDED-REF",
    mode: "bank",
    proofNote: "corrected note",
    proof: "corrected note",
    proofFileIds: [amendProof2.fileId],
    recordedByName: "Dana Staff",
  });
  expect(amendedMeta.proofFiles).toHaveLength(1);
  expect(amendedMeta.proofFiles[0]?.fileId).toBe(amendProof2.fileId);
  expect(amendedMeta.proofFiles[0]).not.toHaveProperty("storageId");
  expect(
    (await ctx.t.run((c) => c.db.get("fileRecords", amendProof1.fileId)))
      ?.status,
  ).toBe("pending");
  expect(
    (await ctx.t.run((c) => c.db.get("fileRecords", amendProof2.fileId)))
      ?.status,
  ).toBe("claimed");
  const audits = await auditActions(ctx.t, shop.organizationId);
  expect(
    audits.some(
      (a) =>
        a.action === "payment.metadataAmended" &&
        a.details === "reference,mode,proofNote,proofFileIds",
    ),
  ).toBe(true);
  // Clearing proof files releases existing claims.
  const clearedProofs = await shop.dana.t.mutation(
    api.bookings.payments.amendPaymentMetadata,
    {
      organizationId: shop.organizationId,
      paymentId: payA.paymentId,
      proofFileIds: [],
    },
  );
  expect(clearedProofs.proofFileIds).toEqual([]);
  expect(clearedProofs.proofFiles).toEqual([]);
  expect(
    (await ctx.t.run((c) => c.db.get("fileRecords", amendProof2.fileId)))
      ?.status,
  ).toBe("pending");
  // No-op amend returns DTO without audit mutation.
  const auditCountBefore = (await auditActions(ctx.t, shop.organizationId))
    .length;
  const noopAmend = await shop.dana.t.mutation(
    api.bookings.payments.amendPaymentMetadata,
    { organizationId: shop.organizationId, paymentId: payA.paymentId },
  );
  expect(noopAmend._id).toBe(payA.paymentId);
  expect((await auditActions(ctx.t, shop.organizationId)).length).toBe(
    auditCountBefore,
  );
  // Closed booking statuses reject amendment; refund/void kinds rejected.
  for (const status of ["claimed", "cancelled", "rejected"] as const) {
    await ctx.t.run((c) =>
      c.db.patch("bookings", amendBooking.bookingId, { status }),
    );
    await expect(
      shop.dana.t.mutation(api.bookings.payments.amendPaymentMetadata, {
        organizationId: shop.organizationId,
        paymentId: payA.paymentId,
        proofNote: "closed",
      }),
    ).rejects.toThrow(
      new RegExp(`Cannot amend payment metadata for a ${status} booking`),
    );
  }
  await ctx.t.run((c) =>
    c.db.patch("bookings", amendBooking.bookingId, { status: "approved" }),
  );
  const refunded = await shop.dana.t.mutation(
    api.bookings.payments.refundPayment,
    {
      organizationId: shop.organizationId,
      paymentId: payA.paymentId,
      amountCents: 500,
    },
  );
  await expect(
    shop.dana.t.mutation(api.bookings.payments.amendPaymentMetadata, {
      organizationId: shop.organizationId,
      paymentId: refunded.refundId,
      proofNote: "refund",
    }),
  ).rejects.toThrow(/Only recorded payments can be amended/);
  const voided = await ctx.tHarley.mutation(
    api.bookings.payments.recordPayment,
    {
      organizationId: shop.organizationId,
      bookingId: amendBooking.bookingId,
      amountCents: 100,
      mode: "gcash",
      reference: "T2-AMEND-VOID",
    },
  );
  await shop.dana.t.mutation(api.bookings.payments.voidPayment, {
    organizationId: shop.organizationId,
    paymentId: voided.paymentId,
  });
  await expect(
    shop.dana.t.mutation(api.bookings.payments.amendPaymentMetadata, {
      organizationId: shop.organizationId,
      paymentId: voided.paymentId,
      proofNote: "void",
    }),
  ).rejects.toThrow(/Only recorded payments can be amended/);

  // listPayments privacy: owner and staff allowed, unrelated member denied,
  // deterministic creation order, proof files resolved without storage IDs.
  const paymentsList = await ctx.tHarley.query(
    api.bookings.payments.listPayments,
    { organizationId: shop.organizationId, bookingId: amendBooking.bookingId },
  );
  expect(paymentsList.map((p) => p._id)).toEqual([
    payA.paymentId,
    payB.paymentId,
    payUnverified.paymentId,
    voidRefPayment,
    refunded.refundId,
    voided.paymentId,
  ]);
  expect(paymentsList[0]).toMatchObject({
    kind: "payment",
    relatedPaymentId: null,
    recordedBy: shop.dana.id,
    recordedByName: "Dana Staff",
  });
  expect(paymentsList[0]?.proofFiles).toEqual([]);
  expect(paymentsList[4]).toMatchObject({
    kind: "refund",
    relatedPaymentId: payA.paymentId,
    amountCents: 500,
  });
  await expect(
    shop.eve.t.query(api.bookings.payments.listPayments, {
      organizationId: shop.organizationId,
      bookingId: amendBooking.bookingId,
    }),
  ).rejects.toThrow(/Forbidden/);
  const staffList = await shop.dana.t.query(
    api.bookings.payments.listPayments,
    { organizationId: shop.organizationId, bookingId: amendBooking.bookingId },
  );
  expect(staffList).toHaveLength(6);
  await flushScheduledFunctions(ctx.t);
});

test("payments: refunds partial/multiple/full, over-cap, claimed/cancelled/unverified, paid repair", async () => {
  const ctx = await setupUsers();
  const shop = await setupShop(ctx, "T2 Refund Lab");
  const start = nextMonday9am();
  const makeEvent = async (title: string, hourOffset = 0) =>
    await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.flatTypeId,
      title,
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: start + hourOffset * HOUR,
          endsAt: start + (hourOffset + 1) * HOUR,
        },
      ],
    });
  const booking = await makeEvent("Refund booking");
  await shop.dana.t.mutation(api.bookings.bookings.updateBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: booking.bookingId,
    status: "Approved",
  });
  const payment = await shop.dana.t.mutation(
    api.bookings.payments.recordPayment,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 10_000,
      mode: "gcash",
      reference: "T2-REFUND-P1",
    },
  );
  // Patch stale cache to verify recomputation.
  await ctx.t.run((c) =>
    c.db.patch("bookings", booking.bookingId, { totalPaidCents: 55_555 }),
  );
  const refund1 = await shop.dana.t.mutation(
    api.bookings.payments.refundPayment,
    {
      organizationId: shop.organizationId,
      paymentId: payment.paymentId,
      amountCents: 2000,
      reference: "T2-REFUND-R1",
    },
  );
  expect(refund1.totalPaidCents).toBe(8000);
  const refundDoc = await ctx.t.run((c) =>
    c.db.get("payments", refund1.refundId),
  );
  expect(refundDoc).toMatchObject({
    kind: "refund",
    relatedPaymentId: payment.paymentId,
    amountCents: 2000,
    mode: "gcash",
    reference: "T2-REFUND-R1",
    status: "recorded",
    proofFileIds: [],
    recordedBy: shop.dana.id,
  });
  const refund2 = await shop.dana.t.mutation(
    api.bookings.payments.refundPayment,
    {
      organizationId: shop.organizationId,
      paymentId: payment.paymentId,
      amountCents: 3000,
    },
  );
  expect(refund2.totalPaidCents).toBe(5000);
  const refund2Doc = await ctx.t.run((c) =>
    c.db.get("payments", refund2.refundId),
  );
  // Keyless refunds get a unique generated reference per call (prefixed by
  // the original payment reference); supply reference/clientRequestId for
  // retry-safe idempotent refunds.
  expect(refund2Doc?.reference).toMatch(/^refund:T2-REFUND-P1:/);
  // Omitted amount refunds exact remaining refundable balance.
  const refund3 = await shop.dana.t.mutation(
    api.bookings.payments.refundPayment,
    { organizationId: shop.organizationId, paymentId: payment.paymentId },
  );
  expect(refund3.totalPaidCents).toBe(0);
  await expect(
    shop.dana.t.mutation(api.bookings.payments.refundPayment, {
      organizationId: shop.organizationId,
      paymentId: payment.paymentId,
      amountCents: 1,
    }),
  ).rejects.toThrow(/Refund amount must be in \(0, 0\]/);
  await expect(
    shop.dana.t.mutation(api.bookings.payments.refundPayment, {
      organizationId: shop.organizationId,
      paymentId: payment.paymentId,
      amountCents: 0,
    }),
  ).rejects.toThrow(/Refund amount must be in \(0, 0\]/);
  await expect(
    shop.dana.t.mutation(api.bookings.payments.refundPayment, {
      organizationId: shop.organizationId,
      paymentId: payment.paymentId,
      amountCents: -5,
    }),
  ).rejects.toThrow(/amountCents must be a non-negative integer/);
  await expect(
    shop.dana.t.mutation(api.bookings.payments.refundPayment, {
      organizationId: shop.organizationId,
      paymentId: payment.paymentId,
      amountCents: 1.5,
    }),
  ).rejects.toThrow(/amountCents must be a non-negative integer/);

  // Refund denied for unverified, void, refund rows, and claimed bookings.
  const deniedBooking = await makeEvent("Refund denied booking", 2);
  const unverified = await ctx.tHarley.mutation(
    api.bookings.payments.recordPayment,
    {
      organizationId: shop.organizationId,
      bookingId: deniedBooking.bookingId,
      amountCents: 1000,
      mode: "gcash",
      reference: "T2-REFUND-UNV",
    },
  );
  await expect(
    shop.dana.t.mutation(api.bookings.payments.refundPayment, {
      organizationId: shop.organizationId,
      paymentId: unverified.paymentId,
      amountCents: 100,
    }),
  ).rejects.toThrow(/Only a recorded payment can be refunded/);
  const recorded = await shop.dana.t.mutation(
    api.bookings.payments.recordPayment,
    {
      organizationId: shop.organizationId,
      bookingId: deniedBooking.bookingId,
      amountCents: 1000,
      mode: "cash",
      reference: "T2-REFUND-CLAIM",
    },
  );
  const firstRefund = await shop.dana.t.mutation(
    api.bookings.payments.refundPayment,
    {
      organizationId: shop.organizationId,
      paymentId: recorded.paymentId,
      amountCents: 100,
    },
  );
  await expect(
    shop.dana.t.mutation(api.bookings.payments.refundPayment, {
      organizationId: shop.organizationId,
      paymentId: firstRefund.refundId,
      amountCents: 10,
    }),
  ).rejects.toThrow(/Only a recorded payment can be refunded/);
  await ctx.t.run((c) =>
    c.db.patch("bookings", deniedBooking.bookingId, { status: "claimed" }),
  );
  await expect(
    shop.dana.t.mutation(api.bookings.payments.refundPayment, {
      organizationId: shop.organizationId,
      paymentId: recorded.paymentId,
      amountCents: 100,
    }),
  ).rejects.toThrow(/Cannot refund a claimed booking; revert the claim first/);
  // Cancelled bookings remain refundable.
  const cancelledBooking = await makeEvent("Refund cancelled booking", 4);
  const cancelledPay = await shop.dana.t.mutation(
    api.bookings.payments.recordPayment,
    {
      organizationId: shop.organizationId,
      bookingId: cancelledBooking.bookingId,
      amountCents: 3000,
      mode: "cash",
      reference: "T2-REFUND-CANCELLED",
    },
  );
  await ctx.t.run((c) =>
    c.db.patch("bookings", cancelledBooking.bookingId, {
      status: "cancelled",
    }),
  );
  const cancelledRefund = await shop.dana.t.mutation(
    api.bookings.payments.refundPayment,
    {
      organizationId: shop.organizationId,
      paymentId: cancelledPay.paymentId,
      amountCents: 1000,
    },
  );
  expect(cancelledRefund.totalPaidCents).toBe(2000);
  expect((await bookingDoc(ctx, cancelledBooking.bookingId)).status).toBe(
    "cancelled",
  );
  // Void payments cannot be refunded.
  const voidBooking = await makeEvent("Void refund booking", 6);
  const voidUnv = await ctx.tHarley.mutation(
    api.bookings.payments.recordPayment,
    {
      organizationId: shop.organizationId,
      bookingId: voidBooking.bookingId,
      amountCents: 1000,
      mode: "gcash",
      reference: "T2-REFUND-VOID",
    },
  );
  await shop.dana.t.mutation(api.bookings.payments.voidPayment, {
    organizationId: shop.organizationId,
    paymentId: voidUnv.paymentId,
  });
  await expect(
    shop.dana.t.mutation(api.bookings.payments.refundPayment, {
      organizationId: shop.organizationId,
      paymentId: voidUnv.paymentId,
      amountCents: 100,
    }),
  ).rejects.toThrow(/Only a recorded payment can be refunded/);

  // Paid booking refund repairs to completed; further refunds stay allowed.
  const repairBooking = await makeEvent("Refund repairs paid", 8);
  await shop.dana.t.mutation(api.bookings.bookings.updateBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: repairBooking.bookingId,
    status: "Approved",
  });
  const fullPay = await shop.dana.t.mutation(
    api.bookings.payments.recordPayment,
    {
      organizationId: shop.organizationId,
      bookingId: repairBooking.bookingId,
      amountCents: 12_000,
      mode: "cash",
      reference: "T2-REFUND-FULL",
    },
  );
  expect(fullPay.bookingStatus).toBe("paid");
  const repairRefund = await shop.dana.t.mutation(
    api.bookings.payments.refundPayment,
    {
      organizationId: shop.organizationId,
      paymentId: fullPay.paymentId,
      amountCents: 2000,
    },
  );
  expect(repairRefund.totalPaidCents).toBe(10_000);
  expect((await bookingDoc(ctx, repairBooking.bookingId)).status).toBe(
    "completed",
  );
  const repairRefund2 = await shop.dana.t.mutation(
    api.bookings.payments.refundPayment,
    {
      organizationId: shop.organizationId,
      paymentId: fullPay.paymentId,
      amountCents: 1000,
    },
  );
  expect(repairRefund2.totalPaidCents).toBe(9000);
  expect((await bookingDoc(ctx, repairBooking.bookingId)).status).toBe(
    "completed",
  );
  await expect(
    shop.dana.t.mutation(api.bookings.payments.refundPayment, {
      organizationId: shop.organizationId,
      paymentId: fullPay.paymentId,
      amountCents: 9001,
    }),
  ).rejects.toThrow(/Refund amount must be in \(0, 9000\]/);
  const repairRefund3 = await shop.dana.t.mutation(
    api.bookings.payments.refundPayment,
    {
      organizationId: shop.organizationId,
      paymentId: fullPay.paymentId,
      amountCents: 9000,
    },
  );
  expect(repairRefund3.totalPaidCents).toBe(0);
  expect((await bookingDoc(ctx, repairBooking.bookingId)).status).toBe(
    "completed",
  );
  const audit = await auditActions(ctx.t, shop.organizationId);
  expect(
    audit.some(
      (a) =>
        a.action === "payment.refunded" && a.targetId === repairRefund.refundId,
    ),
  ).toBe(true);
  expect(
    audit.some(
      (a) =>
        a.action === "booking.statusChanged" && a.details === "paid->completed",
    ),
  ).toBe(true);
  await flushScheduledFunctions(ctx.t);
});

test("payment intents: creation validation, reservation cap/expiry, cancel, fail", async () => {
  const ctx = await setupUsers();
  const shop = await setupShop(ctx, "T2 Intents Lifecycle Lab");
  const start = nextMonday9am();
  const makeEvent = async (title: string, hourOffset = 0) =>
    await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.flatTypeId,
      title,
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: start + hourOffset * HOUR,
          endsAt: start + (hourOffset + 1) * HOUR,
        },
      ],
    });
  const booking = await makeEvent("Intent create booking");
  const before = Date.now();
  const intentManual = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 5000,
      provider: "manual",
    },
  );
  expect(intentManual).toMatchObject({
    status: "requiresAction",
    externalRef: `manual:${intentManual.intentId}`,
  });
  const intentDoc = await ctx.t.run((c) =>
    c.db.get("paymentIntents", intentManual.intentId),
  );
  expect(intentDoc).toMatchObject({
    organizationId: shop.organizationId,
    bookingId: booking.bookingId,
    provider: "manual",
    amountCents: 5000,
    status: "requiresAction",
    externalRef: intentManual.externalRef,
    createdBy: shop.harleyId,
  });
  expect(intentDoc?.expiresAt).toBeGreaterThanOrEqual(before + 15 * 60_000);
  expect(intentDoc?.expiresAt).toBeLessThanOrEqual(Date.now() + 15 * 60_000);
  const audits = await auditActions(ctx.t, shop.organizationId);
  expect(audits.some((a) => a.action === "paymentIntent.created")).toBe(true);

  // Amount validation and non-self authorization.
  await expect(
    ctx.tHarley.mutation(api.bookings.paymentIntents.createPaymentIntent, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 0,
      provider: "stub",
    }),
  ).rejects.toThrow(/amountCents must be positive/);
  await expect(
    ctx.tHarley.mutation(api.bookings.paymentIntents.createPaymentIntent, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: -1,
      provider: "stub",
    }),
  ).rejects.toThrow(/amountCents must be a non-negative integer/);
  await expect(
    ctx.tHarley.mutation(api.bookings.paymentIntents.createPaymentIntent, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 1.5,
      provider: "stub",
    }),
  ).rejects.toThrow(/amountCents must be a non-negative integer/);
  await expect(
    shop.eve.t.mutation(api.bookings.paymentIntents.createPaymentIntent, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 1000,
      provider: "stub",
    }),
  ).rejects.toThrow(/Forbidden: insufficient-role/);

  // Status guards for create.
  for (const status of ["paid", "cancelled", "rejected", "claimed"] as const) {
    const blockedBooking = await insertBookingRow(ctx, {
      organizationId: shop.organizationId,
      participantProfileId: shop.harleyId,
      kind: "event",
      eventTypeId: shop.flatTypeId,
      status,
      totalCents: 12_000,
    });
    await expect(
      ctx.tHarley.mutation(api.bookings.paymentIntents.createPaymentIntent, {
        organizationId: shop.organizationId,
        bookingId: blockedBooking,
        amountCents: 1000,
        provider: "stub",
      }),
    ).rejects.toThrow(
      new RegExp(`Booking in status ${status} cannot receive payments`),
    );
  }
  // Cancelled occurrence blocks intent creation.
  const { occurrenceId } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: start + 12 * HOUR,
      endsAt: start + 13 * HOUR,
    },
  );
  const occBooking = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.flatTypeId,
      occurrenceId,
      title: "Intent cancelled occurrence",
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: start + 12 * HOUR,
          endsAt: start + 13 * HOUR,
        },
      ],
    },
  );
  await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
    occurrenceId,
  });
  await expect(
    ctx.tHarley.mutation(api.bookings.paymentIntents.createPaymentIntent, {
      organizationId: shop.organizationId,
      bookingId: occBooking.bookingId,
      amountCents: 1000,
      provider: "stub",
    }),
  ).rejects.toThrow(/occurrence is cancelled/);

  // Reservation cap and expiry boundaries.
  const capBooking = await makeEvent("Intent cap booking", 2);
  const capA = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: capBooking.bookingId,
      amountCents: 7000,
      provider: "stub",
    },
  );
  expect(capA.externalRef).toBe(`stub:${capA.intentId}`);
  const capB = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: capBooking.bookingId,
      amountCents: 5000,
      provider: "manual",
    },
  );
  await expect(
    ctx.tHarley.mutation(api.bookings.paymentIntents.createPaymentIntent, {
      organizationId: shop.organizationId,
      bookingId: capBooking.bookingId,
      amountCents: 1,
      provider: "manual",
    }),
  ).rejects.toThrow(/Payment exceeds the remaining booking balance/);
  // Expiry at <= now frees reservation; future expiry still reserves.
  await ctx.t.run((c) =>
    c.db.patch("paymentIntents", capA.intentId, {
      expiresAt: Date.now() - 1,
    }),
  );
  const capC = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: capBooking.bookingId,
      amountCents: 7000,
      provider: "manual",
    },
  );
  expect(capC.status).toBe("requiresAction");
  await expect(
    ctx.tHarley.mutation(api.bookings.paymentIntents.createPaymentIntent, {
      organizationId: shop.organizationId,
      bookingId: capBooking.bookingId,
      amountCents: 1,
      provider: "manual",
    }),
  ).rejects.toThrow(/Payment exceeds the remaining booking balance/);
  // Setting expiresAt exactly to the current clock releases on next call.
  await ctx.t.run((c) =>
    c.db.patch("paymentIntents", capB.intentId, {
      expiresAt: Date.now(),
    }),
  );
  const capD = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: capBooking.bookingId,
      amountCents: 1,
      provider: "manual",
    },
  );
  expect(capD.status).toBe("requiresAction");
  // Platform admin org member passes policy and can create intents.
  const adminIntent = await shop.platformAdmin.t.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 1000,
      provider: "manual",
    },
  );
  expect(adminIntent.status).toBe("requiresAction");

  // Cancel transitions and permissions.
  const cancelled = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.cancelPaymentIntent,
    {
      organizationId: shop.organizationId,
      intentId: intentManual.intentId,
    },
  );
  expect(cancelled).toEqual({
    intentId: intentManual.intentId,
    status: "cancelled",
  });
  expect(
    (await auditActions(ctx.t, shop.organizationId)).some(
      (a) =>
        a.action === "paymentIntent.cancelled" &&
        a.targetId === intentManual.intentId,
    ),
  ).toBe(true);
  await expect(
    ctx.tHarley.mutation(api.bookings.paymentIntents.cancelPaymentIntent, {
      organizationId: shop.organizationId,
      intentId: intentManual.intentId,
    }),
  ).rejects.toThrow(/Cannot cancel payment intent in status cancelled/);
  await expect(
    shop.eve.t.mutation(api.bookings.paymentIntents.cancelPaymentIntent, {
      organizationId: shop.organizationId,
      intentId: capB.intentId,
    }),
  ).rejects.toThrow(/Forbidden: insufficient-role/);
  // Staff cancelling frees reservation and allows a new full intent.
  const cancelBooking = await makeEvent("Intent cancel frees cap", 4);
  const cancelIntent = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: cancelBooking.bookingId,
      amountCents: 12_000,
      provider: "stub",
    },
  );
  await expect(
    ctx.tHarley.mutation(api.bookings.paymentIntents.createPaymentIntent, {
      organizationId: shop.organizationId,
      bookingId: cancelBooking.bookingId,
      amountCents: 1,
      provider: "stub",
    }),
  ).rejects.toThrow(/Payment exceeds the remaining booking balance/);
  await shop.dana.t.mutation(api.bookings.paymentIntents.cancelPaymentIntent, {
    organizationId: shop.organizationId,
    intentId: cancelIntent.intentId,
  });
  const recreated = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: cancelBooking.bookingId,
      amountCents: 12_000,
      provider: "stub",
    },
  );
  expect(recreated.status).toBe("requiresAction");
  // Cross-org / missing intent lookups fail closed.
  const otherOrg = await createOrg(ctx, "T2 Other Intent Org");
  const foreignIntent = await ctx.t.run((c) =>
    c.db.insert("paymentIntents", {
      organizationId: otherOrg,
      bookingId: cancelBooking.bookingId,
      provider: "manual",
      amountCents: 100,
      status: "requiresAction",
      externalRef: "manual:foreign",
      createdBy: shop.dana.id,
      expiresAt: Date.now() + 60_000,
    }),
  );
  await expect(
    shop.dana.t.mutation(api.bookings.paymentIntents.cancelPaymentIntent, {
      organizationId: shop.organizationId,
      intentId: foreignIntent,
    }),
  ).rejects.toThrow(/Payment intent not found in this organization/);
  await ctx.t.run((c) => c.db.delete("paymentIntents", foreignIntent));
  await expect(
    shop.dana.t.mutation(api.bookings.paymentIntents.cancelPaymentIntent, {
      organizationId: shop.organizationId,
      intentId: foreignIntent,
    }),
  ).rejects.toThrow(/Payment intent not found in this organization/);

  // Fail transitions: default/trimmed/truncated reasons, expiry tolerated,
  // terminal statuses reject further fail/cancel/settle actions.
  const failIntent = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 1000,
      provider: "stub",
    },
  );
  const failed = await ctx.t.mutation(
    internal.bookings.paymentIntents.failPaymentIntent,
    { intentId: failIntent.intentId, reason: "  declined by bank  " },
  );
  expect(failed).toEqual({
    intentId: failIntent.intentId,
    status: "failed",
  });
  expect(
    (await ctx.t.run((c) => c.db.get("paymentIntents", failIntent.intentId)))
      ?.lastError,
  ).toBe("declined by bank");
  expect(
    (await auditActions(ctx.t, shop.organizationId)).some(
      (a) =>
        a.action === "paymentIntent.failed" &&
        a.targetId === failIntent.intentId,
    ),
  ).toBe(true);
  await expect(
    ctx.t.mutation(internal.bookings.paymentIntents.failPaymentIntent, {
      intentId: failIntent.intentId,
    }),
  ).rejects.toThrow(/Cannot fail payment intent in status failed/);
  await expect(
    ctx.t.mutation(internal.bookings.paymentIntents.settlePaymentIntent, {
      intentId: failIntent.intentId,
    }),
  ).rejects.toThrow(/Cannot settle payment intent in status failed/);
  await expect(
    ctx.tHarley.mutation(api.bookings.paymentIntents.cancelPaymentIntent, {
      organizationId: shop.organizationId,
      intentId: failIntent.intentId,
    }),
  ).rejects.toThrow(/Cannot cancel payment intent in status failed/);
  await expect(
    ctx.t.mutation(internal.bookings.paymentIntents.failPaymentIntent, {
      intentId: intentManual.intentId,
    }),
  ).rejects.toThrow(/Cannot fail payment intent in status cancelled/);

  const defaultFailIntent = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 1000,
      provider: "manual",
    },
  );
  await ctx.t.mutation(internal.bookings.paymentIntents.failPaymentIntent, {
    intentId: defaultFailIntent.intentId,
  });
  expect(
    (
      await ctx.t.run((c) =>
        c.db.get("paymentIntents", defaultFailIntent.intentId),
      )
    )?.lastError,
  ).toBe("Provider reported failure");
  const whitespaceFailIntent = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 1000,
      provider: "manual",
    },
  );
  await ctx.t.mutation(internal.bookings.paymentIntents.failPaymentIntent, {
    intentId: whitespaceFailIntent.intentId,
    reason: "   ",
    actorProfileId: shop.dana.id,
  });
  expect(
    (
      await ctx.t.run((c) =>
        c.db.get("paymentIntents", whitespaceFailIntent.intentId),
      )
    )?.lastError,
  ).toBe("Provider reported failure");
  const longReason = "x".repeat(600);
  const longFailIntent = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 1000,
      provider: "manual",
    },
  );
  await ctx.t.mutation(internal.bookings.paymentIntents.failPaymentIntent, {
    intentId: longFailIntent.intentId,
    reason: longReason,
  });
  expect(
    (
      await ctx.t.run((c) =>
        c.db.get("paymentIntents", longFailIntent.intentId),
      )
    )?.lastError,
  ).toHaveLength(500);
  // Expired requiresAction can still be failed (expiry only gates settle).
  const expiredFailIntent = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 1000,
      provider: "manual",
    },
  );
  await ctx.t.run((c) =>
    c.db.patch("paymentIntents", expiredFailIntent.intentId, {
      expiresAt: Date.now() - 1000,
    }),
  );
  const expiredFailed = await ctx.t.mutation(
    internal.bookings.paymentIntents.failPaymentIntent,
    { intentId: expiredFailIntent.intentId, reason: "expired" },
  );
  expect(expiredFailed.status).toBe("failed");
  const missingFailIntent = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 1000,
      provider: "manual",
    },
  );
  await ctx.t.run((c) =>
    c.db.delete("paymentIntents", missingFailIntent.intentId),
  );
  await expect(
    ctx.t.mutation(internal.bookings.paymentIntents.failPaymentIntent, {
      intentId: missingFailIntent.intentId,
    }),
  ).rejects.toThrow(/Payment intent not found/);
  await flushScheduledFunctions(ctx.t);
});

test("payment intents: settlement provenance, replay, expiry, conflicts, missing booking, line floor", async () => {
  const ctx = await setupUsers();
  const shop = await setupShop(ctx, "T2 Intent Settlement Lab");
  const start = nextMonday9am();
  const makeEvent = async (title: string, hourOffset = 0) =>
    await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.flatTypeId,
      title,
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: start + hourOffset * HOUR,
          endsAt: start + (hourOffset + 1) * HOUR,
        },
      ],
    });
  const approve = async (bookingId: Id<"bookings">) => {
    await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId,
      to: "approved",
    });
  };

  // Normal stub settlement, provenance, replay, audit once.
  const booking1 = await makeEvent("Settle normal");
  await approve(booking1.bookingId);
  const intent1 = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: booking1.bookingId,
      amountCents: 5000,
      provider: "stub",
    },
  );
  const settled1 = await ctx.t.mutation(
    internal.bookings.paymentIntents.settlePaymentIntent,
    { intentId: intent1.intentId },
  );
  expect(settled1).toMatchObject({
    intentId: intent1.intentId,
    status: "succeeded",
    totalPaidCents: 5000,
    bookingStatus: "approved",
    deduplicated: false,
  });
  const payment1 = await ctx.t.run((c) =>
    c.db.get("payments", settled1.paymentId),
  );
  expect(payment1).toMatchObject({
    organizationId: shop.organizationId,
    bookingId: booking1.bookingId,
    paymentIntentId: intent1.intentId,
    kind: "payment",
    amountCents: 5000,
    mode: "card",
    reference: intent1.externalRef,
    status: "recorded",
    recordedBy: shop.harleyId,
  });
  const intent1Doc = await ctx.t.run((c) =>
    c.db.get("paymentIntents", intent1.intentId),
  );
  expect(intent1Doc).toMatchObject({
    status: "succeeded",
    settledPaymentId: settled1.paymentId,
  });
  expect(intent1Doc?.lastError).toBeUndefined();
  expect(
    (await auditActions(ctx.t, shop.organizationId)).filter(
      (a) =>
        a.action === "paymentIntent.settled" && a.targetId === intent1.intentId,
    ),
  ).toHaveLength(1);
  const replay1 = await ctx.t.mutation(
    internal.bookings.paymentIntents.settlePaymentIntent,
    { intentId: intent1.intentId },
  );
  expect(replay1).toMatchObject({
    intentId: intent1.intentId,
    status: "succeeded",
    paymentId: settled1.paymentId,
    totalPaidCents: 5000,
    bookingStatus: "approved",
    deduplicated: true,
  });
  expect(
    await ctx.t.run(async (c) =>
      c.db
        .query("payments")
        .withIndex("by_booking", (q) => q.eq("bookingId", booking1.bookingId))
        .collect(),
    ),
  ).toHaveLength(1);
  expect(
    (await auditActions(ctx.t, shop.organizationId)).filter(
      (a) =>
        a.action === "paymentIntent.settled" && a.targetId === intent1.intentId,
    ),
  ).toHaveLength(1);
  // Succeeded intent refuses fail/cancel.
  await expect(
    ctx.t.mutation(internal.bookings.paymentIntents.failPaymentIntent, {
      intentId: intent1.intentId,
    }),
  ).rejects.toThrow(/Cannot fail payment intent in status succeeded/);
  await expect(
    ctx.tHarley.mutation(api.bookings.paymentIntents.cancelPaymentIntent, {
      organizationId: shop.organizationId,
      intentId: intent1.intentId,
    }),
  ).rejects.toThrow(/Cannot cancel payment intent in status succeeded/);

  // Manual provider settles full balance with mode "other" and auto-pays;
  // replay still works after payment and after intent expiry.
  const booking2 = await makeEvent("Settle manual full", 2);
  await approve(booking2.bookingId);
  const intent2 = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: booking2.bookingId,
      amountCents: 12_000,
      provider: "manual",
    },
  );
  const settled2 = await ctx.t.mutation(
    internal.bookings.paymentIntents.settlePaymentIntent,
    { intentId: intent2.intentId, actorProfileId: shop.dana.id },
  );
  expect(settled2).toMatchObject({
    status: "succeeded",
    totalPaidCents: 12_000,
    bookingStatus: "paid",
    deduplicated: false,
  });
  const payment2 = await ctx.t.run((c) =>
    c.db.get("payments", settled2.paymentId),
  );
  expect(payment2).toMatchObject({
    mode: "other",
    reference: intent2.externalRef,
    paymentIntentId: intent2.intentId,
  });
  expect(payment2?.reference).toBe(`manual:${intent2.intentId}`);
  await ctx.t.run((c) =>
    c.db.patch("paymentIntents", intent2.intentId, {
      expiresAt: Date.now() - 5000,
    }),
  );
  const replay2 = await ctx.t.mutation(
    internal.bookings.paymentIntents.settlePaymentIntent,
    { intentId: intent2.intentId },
  );
  expect(replay2).toMatchObject({
    paymentId: settled2.paymentId,
    totalPaidCents: 12_000,
    bookingStatus: "paid",
    deduplicated: true,
  });
  // Succeeded intent replay validates matching backing payment.
  const missingSettledIntent = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: booking1.bookingId,
      amountCents: 100,
      provider: "manual",
    },
  );
  await ctx.t.run((c) =>
    c.db.patch("paymentIntents", missingSettledIntent.intentId, {
      status: "succeeded",
      settledPaymentId: undefined,
    }),
  );
  await expect(
    ctx.t.mutation(internal.bookings.paymentIntents.settlePaymentIntent, {
      intentId: missingSettledIntent.intentId,
    }),
  ).rejects.toThrow(/missing its payment row/);
  const mismatchedSettledIntent = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: booking1.bookingId,
      amountCents: 500,
      provider: "manual",
    },
  );
  const wrongPayment = await insertPaymentRow(ctx, {
    organizationId: shop.organizationId,
    bookingId: booking1.bookingId,
    amountCents: 100,
    recordedBy: shop.dana.id,
    reference: "T2-WRONG-SETTLED",
    status: "recorded",
  });
  await ctx.t.run((c) =>
    c.db.patch("paymentIntents", mismatchedSettledIntent.intentId, {
      status: "succeeded",
      settledPaymentId: wrongPayment,
    }),
  );
  await expect(
    ctx.t.mutation(internal.bookings.paymentIntents.settlePaymentIntent, {
      intentId: mismatchedSettledIntent.intentId,
    }),
  ).rejects.toThrow(/not backed by a matching recorded payment/);

  // Expiry blocks settlement of requiresAction intents.
  const booking3 = await makeEvent("Settle expired", 4);
  await approve(booking3.bookingId);
  const expiredIntent = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: booking3.bookingId,
      amountCents: 5000,
      provider: "stub",
    },
  );
  await ctx.t.run((c) =>
    c.db.patch("paymentIntents", expiredIntent.intentId, {
      expiresAt: Date.now() - 1,
    }),
  );
  await expect(
    ctx.t.mutation(internal.bookings.paymentIntents.settlePaymentIntent, {
      intentId: expiredIntent.intentId,
    }),
  ).rejects.toThrow(/Payment intent has expired/);
  expect(
    (await ctx.t.run((c) => c.db.get("paymentIntents", expiredIntent.intentId)))
      ?.status,
  ).toBe("requiresAction");
  expect(
    await ctx.t.run(async (c) =>
      c.db
        .query("payments")
        .withIndex("by_booking", (q) => q.eq("bookingId", booking3.bookingId))
        .collect(),
    ),
  ).toEqual([]);
  // Cancelled status rejects settlement too.
  const cancelledIntent = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: booking3.bookingId,
      amountCents: 5000,
      provider: "stub",
    },
  );
  await ctx.tHarley.mutation(api.bookings.paymentIntents.cancelPaymentIntent, {
    organizationId: shop.organizationId,
    intentId: cancelledIntent.intentId,
  });
  await expect(
    ctx.t.mutation(internal.bookings.paymentIntents.settlePaymentIntent, {
      intentId: cancelledIntent.intentId,
    }),
  ).rejects.toThrow(/Cannot settle payment intent in status cancelled/);

  // Pre-squat collision 1: legacy unverified payment with reserved reference.
  const booking4 = await makeEvent("Squat unverified", 6);
  await approve(booking4.bookingId);
  const squatIntentA = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: booking4.bookingId,
      amountCents: 5000,
      provider: "stub",
    },
  );
  await insertPaymentRow(ctx, {
    organizationId: shop.organizationId,
    bookingId: booking4.bookingId,
    amountCents: 5000,
    recordedBy: shop.harleyId,
    reference: squatIntentA.externalRef ?? `stub:${squatIntentA.intentId}`,
    mode: "card",
    status: "unverified",
  });
  await expect(
    ctx.t.mutation(internal.bookings.paymentIntents.settlePaymentIntent, {
      intentId: squatIntentA.intentId,
    }),
  ).rejects.toThrow(/Duplicate payment reference/);
  expect(
    (await ctx.t.run((c) => c.db.get("paymentIntents", squatIntentA.intentId)))
      ?.status,
  ).toBe("requiresAction");
  expect((await bookingDoc(ctx, booking4.bookingId)).totalPaidCents).toBe(0);

  // Pre-squat collision 2: staff-recorded payment without intent provenance.
  const booking5 = await makeEvent("Squat recorded", 8);
  await approve(booking5.bookingId);
  const squatIntentB = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: booking5.bookingId,
      amountCents: 5000,
      provider: "stub",
    },
  );
  await shop.dana.t.mutation(api.bookings.payments.recordPayment, {
    organizationId: shop.organizationId,
    bookingId: booking5.bookingId,
    amountCents: 5000,
    mode: "card",
    reference: squatIntentB.externalRef as string,
  });
  await expect(
    ctx.t.mutation(internal.bookings.paymentIntents.settlePaymentIntent, {
      intentId: squatIntentB.intentId,
    }),
  ).rejects.toThrow(/already used by another payment/);
  expect(
    (await ctx.t.run((c) => c.db.get("paymentIntents", squatIntentB.intentId)))
      ?.status,
  ).toBe("requiresAction");
  expect((await bookingDoc(ctx, booking5.bookingId)).totalPaidCents).toBe(5000);

  // Existing linked recorded payment is reused/validated; conflict fails.
  const booking6 = await makeEvent("Existing linked payment", 10);
  await approve(booking6.bookingId);
  const linkedIntent = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: booking6.bookingId,
      amountCents: 5000,
      provider: "manual",
    },
  );
  const linkedPayment = await insertPaymentRow(ctx, {
    organizationId: shop.organizationId,
    bookingId: booking6.bookingId,
    amountCents: 5000,
    recordedBy: shop.harleyId,
    reference: linkedIntent.externalRef as string,
    mode: "other",
    status: "recorded",
    paymentIntentId: linkedIntent.intentId,
  });
  const linkedSettled = await ctx.t.mutation(
    internal.bookings.paymentIntents.settlePaymentIntent,
    { intentId: linkedIntent.intentId },
  );
  expect(linkedSettled).toMatchObject({
    status: "succeeded",
    paymentId: linkedPayment,
    totalPaidCents: 5000,
    bookingStatus: "approved",
    deduplicated: true,
  });
  expect(
    (await ctx.t.run((c) => c.db.get("paymentIntents", linkedIntent.intentId)))
      ?.settledPaymentId,
  ).toBe(linkedPayment);

  const booking7 = await makeEvent("Conflict linked rows", 12);
  await approve(booking7.bookingId);
  const conflictIntent = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: booking7.bookingId,
      amountCents: 5000,
      provider: "stub",
    },
  );
  await insertPaymentRow(ctx, {
    organizationId: shop.organizationId,
    bookingId: booking7.bookingId,
    amountCents: 4000,
    recordedBy: shop.harleyId,
    reference: conflictIntent.externalRef as string,
    mode: "card",
    status: "recorded",
    paymentIntentId: conflictIntent.intentId,
  });
  await expect(
    ctx.t.mutation(internal.bookings.paymentIntents.settlePaymentIntent, {
      intentId: conflictIntent.intentId,
    }),
  ).rejects.toThrow(/conflicting payment rows/);
  const booking8 = await makeEvent("Two linked rows", 14);
  await approve(booking8.bookingId);
  const twoRowIntent = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: booking8.bookingId,
      amountCents: 4000,
      provider: "manual",
    },
  );
  for (const refSuffix of ["a", "b"]) {
    await insertPaymentRow(ctx, {
      organizationId: shop.organizationId,
      bookingId: booking8.bookingId,
      amountCents: 4000,
      recordedBy: shop.harleyId,
      reference: `${twoRowIntent.externalRef ?? twoRowIntent.intentId}:${refSuffix}`,
      mode: "other",
      status: "recorded",
      paymentIntentId: twoRowIntent.intentId,
    });
  }
  await expect(
    ctx.t.mutation(internal.bookings.paymentIntents.settlePaymentIntent, {
      intentId: twoRowIntent.intentId,
    }),
  ).rejects.toThrow(/conflicting payment rows/);

  // Missing booking after intent creation fails settlement.
  const missingBooking = await insertBookingRow(ctx, {
    organizationId: shop.organizationId,
    participantProfileId: shop.harleyId,
    kind: "event",
    eventTypeId: shop.flatTypeId,
    status: "approved",
    totalCents: 12_000,
  });
  const missingBookingIntent = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: missingBooking,
      amountCents: 1000,
      provider: "manual",
    },
  );
  await ctx.t.run((c) => c.db.delete("bookings", missingBooking));
  await expect(
    ctx.t.mutation(internal.bookings.paymentIntents.settlePaymentIntent, {
      intentId: missingBookingIntent.intentId,
    }),
  ).rejects.toThrow(/Booking not found in this organization/);
  // Missing intent lookup.
  const deletedIntent = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: booking3.bookingId,
      amountCents: 100,
      provider: "manual",
    },
  );
  await ctx.t.run((c) => c.db.delete("paymentIntents", deletedIntent.intentId));
  await expect(
    ctx.t.mutation(internal.bookings.paymentIntents.settlePaymentIntent, {
      intentId: deletedIntent.intentId,
    }),
  ).rejects.toThrow(/Payment intent not found/);

  // Open intent reservation floors line edits; expiry releases the floor.
  const lineBooking = await makeEvent("Intent line floor", 16);
  const line = await ctx.t.run((c) =>
    c.db
      .query("bookingLines")
      .withIndex("by_booking", (q) => q.eq("bookingId", lineBooking.bookingId))
      .first(),
  );
  if (!line) throw new Error("line missing");
  const floorIntent = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: lineBooking.bookingId,
      amountCents: 10_000,
      provider: "stub",
    },
  );
  // A participant cannot squat a reserved intent reference on another booking.
  const squatBooking = await makeEvent("Cross booking reserved ref", 18);
  await expect(
    ctx.tHarley.mutation(api.bookings.payments.recordPayment, {
      organizationId: shop.organizationId,
      bookingId: squatBooking.bookingId,
      amountCents: 1000,
      mode: "cash",
      reference: `stub:${floorIntent.intentId}`,
    }),
  ).rejects.toThrow(/reserved payment intent reference/);
  await expect(
    shop.dana.t.mutation(api.bookings.lines.updateBookingLinePricing, {
      organizationId: shop.organizationId,
      bookingId: lineBooking.bookingId,
      lineId: line._id,
      setupFeeCents: 5000,
      rateCents: 0,
      unitName: "unit",
    }),
  ).rejects.toThrow(/less than the amount already paid or reserved/);
  await expect(
    shop.dana.t.mutation(api.bookings.lines.deleteBookingLine, {
      organizationId: shop.organizationId,
      bookingId: lineBooking.bookingId,
      lineId: line._id,
    }),
  ).rejects.toThrow(/less than the amount already paid or reserved/);
  await ctx.t.run((c) =>
    c.db.patch("paymentIntents", floorIntent.intentId, {
      expiresAt: Date.now() - 1,
    }),
  );
  const repriced = await shop.dana.t.mutation(
    api.bookings.lines.updateBookingLinePricing,
    {
      organizationId: shop.organizationId,
      bookingId: lineBooking.bookingId,
      lineId: line._id,
      setupFeeCents: 5000,
      rateCents: 0,
      unitName: "unit",
    },
  );
  expect(repriced.totalCents).toBe(5000);
  expect((await bookingDoc(ctx, lineBooking.bookingId)).totalCents).toBe(5000);
  await flushScheduledFunctions(ctx.t);
});

test("booking lines: add/update/pricing/delete validations, material stock sync, cents rounding, invoice=sum lines", async () => {
  const ctx = await setupUsers();
  const shop = await setupShop(ctx, "T2 Lines Stock Lab");
  const start = nextMonday9am();
  const makeService = async (
    title: string,
    hourOffset: number,
    options: {
      quantity?: number;
      materials?: Array<{
        materialId: Id<"catalogMaterials">;
        quantityMilli: number;
      }>;
    } = {},
  ) =>
    await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "service_job",
      eventTypeId: shop.fabTypeId,
      title,
      description: "x",
      lines: [
        {
          itemId: "fab",
          quantity: options.quantity,
          startsAt: start + hourOffset * HOUR,
          endsAt: start + (hourOffset + 1) * HOUR,
          ...(options.materials ? { materials: options.materials } : {}),
        },
      ],
    });
  const lineSum = async (bookingId: Id<"bookings">) =>
    await ctx.t.run(async (c) => {
      const lines = await c.db
        .query("bookingLines")
        .withIndex("by_booking", (q) => q.eq("bookingId", bookingId))
        .collect();
      const booking = await c.db.get("bookings", bookingId);
      if (!booking) throw new Error("booking missing");
      return {
        sum: lines.reduce((s, l) => s + l.lineTotalCents, 0),
        total: booking.totalCents,
        lines,
      };
    });

  const booking = await makeService("Line operations", 0, {
    materials: [{ materialId: shop.materialId, quantityMilli: 2000 }],
  });
  expect(booking.totalCents).toBe(45_400);
  const initialLine = (await lineSum(booking.bookingId)).lines[0];
  if (!initialLine) throw new Error("initial line missing");

  // Participant cannot add/update/price/delete lines.
  for (const call of [
    () =>
      ctx.tHarley.mutation(api.bookings.lines.addBookingLine, {
        organizationId: shop.organizationId,
        bookingId: booking.bookingId,
        startsAt: start + 2 * HOUR,
        endsAt: start + 3 * HOUR,
      }),
    () =>
      ctx.tHarley.mutation(api.bookings.lines.updateBookingLine, {
        organizationId: shop.organizationId,
        bookingId: booking.bookingId,
        lineId: initialLine._id,
        startsAt: start + 1 * HOUR,
        endsAt: start + 2 * HOUR,
      }),
    () =>
      ctx.tHarley.mutation(api.bookings.lines.updateBookingLinePricing, {
        organizationId: shop.organizationId,
        bookingId: booking.bookingId,
        lineId: initialLine._id,
        setupFeeCents: 1000,
        rateCents: 1000,
        unitName: "hour",
      }),
    () =>
      ctx.tHarley.mutation(api.bookings.lines.deleteBookingLine, {
        organizationId: shop.organizationId,
        bookingId: booking.bookingId,
        lineId: initialLine._id,
      }),
  ]) {
    await expect(call()).rejects.toThrow(/Forbidden/);
  }

  // addBookingLine window/past validation and allowPastBooking.
  await expect(
    shop.dana.t.mutation(api.bookings.lines.addBookingLine, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      startsAt: 1.5,
      endsAt: start + HOUR,
    }),
  ).rejects.toThrow(/epoch-ms safe integers/);
  await expect(
    shop.dana.t.mutation(api.bookings.lines.addBookingLine, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      startsAt: start,
      endsAt: start,
    }),
  ).rejects.toThrow(/End time must be after start time/);
  await expect(
    shop.dana.t.mutation(api.bookings.lines.addBookingLine, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      startsAt: start,
      endsAt: start + 32 * DAY,
    }),
  ).rejects.toThrow(/31 days/);
  await expect(
    shop.dana.t.mutation(api.bookings.lines.addBookingLine, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      startsAt: Date.now() - 2 * HOUR,
      endsAt: Date.now() - HOUR,
    }),
  ).rejects.toThrow(/in the past/);

  // Booking without event type/price book cannot add lines.
  const freeBooking = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "resource_booking",
      title: "No price book lines",
      description: "x",
      lines: [],
    },
  );
  await expect(
    shop.dana.t.mutation(api.bookings.lines.addBookingLine, {
      organizationId: shop.organizationId,
      bookingId: freeBooking.bookingId,
      startsAt: start + 2 * HOUR,
      endsAt: start + 3 * HOUR,
    }),
  ).rejects.toThrow(/requires an event type with an active price book/);

  // Resource validation: not-found/other-org, status, eventType join.
  const { resourceId } = await ctx.tMaker.mutation(
    api.catalog.resources.createResource,
    {
      organizationId: shop.organizationId,
      name: "T2 Room",
      category: "room",
      type: "space",
      description: "room",
      quantityTotal: 2,
    },
  );
  const otherOrg = await createOrg(ctx, "T2 Lines Other Org");
  const { resourceId: otherResourceId } = await ctx.tMaker.mutation(
    api.catalog.resources.createResource,
    {
      organizationId: otherOrg,
      name: "Other Room",
      category: "room",
      type: "space",
      description: "room",
      quantityTotal: 1,
    },
  );
  await expect(
    shop.dana.t.mutation(api.bookings.lines.addBookingLine, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      startsAt: start + 2 * HOUR,
      endsAt: start + 3 * HOUR,
      resourceId: otherResourceId,
    }),
  ).rejects.toThrow(/Resource not found in this organization/);
  await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
    organizationId: shop.organizationId,
    resourceId,
    status: "maintenance",
  });
  await expect(
    shop.dana.t.mutation(api.bookings.lines.addBookingLine, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      startsAt: start + 2 * HOUR,
      endsAt: start + 3 * HOUR,
      resourceId,
    }),
  ).rejects.toThrow(/is maintenance/);
  await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
    organizationId: shop.organizationId,
    resourceId,
    status: "available",
  });
  // No event-type joins yet -> any available resource allowed.
  const added = await shop.dana.t.mutation(api.bookings.lines.addBookingLine, {
    organizationId: shop.organizationId,
    bookingId: booking.bookingId,
    startsAt: start + 2 * HOUR,
    endsAt: start + 3 * HOUR,
    resourceId,
  });
  expect(added).toMatchObject({
    kind: "time",
    itemId: "fab",
    startsAt: start + 2 * HOUR,
    endsAt: start + 3 * HOUR,
    resourceId,
    setupFeeCents: 15_000,
    timeCostCents: 30_000,
    lineTotalCents: 45_000,
    rateCents: 30_000,
    unitName: "hour",
  });
  expect(added.lineId).toBe(added._id);
  // Once joins exist, non-joined resources are rejected.
  await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
    eventTypeId: shop.fabTypeId,
    resourceIds: [resourceId],
  });
  const { resourceId: unjoinedResource } = await ctx.tMaker.mutation(
    api.catalog.resources.createResource,
    {
      organizationId: shop.organizationId,
      name: "Unjoined Room",
      category: "room",
      type: "space",
      description: "room",
      quantityTotal: 1,
    },
  );
  await expect(
    shop.dana.t.mutation(api.bookings.lines.addBookingLine, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      startsAt: start + 4 * HOUR,
      endsAt: start + 5 * HOUR,
      resourceId: unjoinedResource,
    }),
  ).rejects.toThrow(/not available for this service/);
  // Past line allowed explicitly.
  const pastAdded = await shop.dana.t.mutation(
    api.bookings.lines.addBookingLine,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      startsAt: Date.now() - 2 * HOUR,
      endsAt: Date.now() - HOUR,
      allowPastBooking: true,
    },
  );
  expect(pastAdded.lineTotalCents).toBe(45_000);

  // updateBookingLine no-op, not-found, window guards, resizing, legacy kind.
  const noop = await shop.dana.t.mutation(
    api.bookings.lines.updateBookingLine,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      lineId: initialLine._id,
    },
  );
  expect(noop.lineTotalCents).toBe(initialLine.lineTotalCents);
  await expect(
    shop.dana.t.mutation(api.bookings.lines.updateBookingLine, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      lineId: added.lineId,
      startsAt: start + 2 * HOUR,
      endsAt: start + 2 * HOUR,
    }),
  ).rejects.toThrow(/End time must be after start time/);
  await expect(
    shop.dana.t.mutation(api.bookings.lines.updateBookingLine, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      lineId: added.lineId,
      startsAt: start + 2 * HOUR,
      endsAt: start + 2 * HOUR + 32 * DAY,
    }),
  ).rejects.toThrow(/31 days/);
  await expect(
    shop.dana.t.mutation(api.bookings.lines.updateBookingLine, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      lineId: added.lineId,
      startsAt: Date.now() - 3 * HOUR,
      endsAt: Date.now() - 2 * HOUR,
    }),
  ).rejects.toThrow(/in the past/);
  // Allow past resize on the past line.
  const pastResized = await shop.dana.t.mutation(
    api.bookings.lines.updateBookingLine,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      lineId: pastAdded.lineId,
      startsAt: Date.now() - 3 * HOUR,
      endsAt: Date.now() - HOUR,
      allowPastBooking: true,
    },
  );
  expect(pastResized.timeCostCents).toBe(60_000);
  await expect(
    shop.dana.t.mutation(api.bookings.lines.updateBookingLine, {
      organizationId: shop.organizationId,
      bookingId: freeBooking.bookingId,
      lineId: initialLine._id,
      startsAt: start + HOUR,
      endsAt: start + 2 * HOUR,
    }),
  ).rejects.toThrow(/Booking line not found for this booking/);
  // Resize initial time line to 2h (setup/material stay frozen).
  const resized = await shop.dana.t.mutation(
    api.bookings.lines.updateBookingLine,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      lineId: initialLine._id,
      startsAt: start,
      endsAt: start + 2 * HOUR,
    },
  );
  expect(resized).toMatchObject({
    durationMinutes: 120,
    setupFeeCents: 15_000,
    timeCostCents: 60_000,
    materialCostCents: 400,
    lineTotalCents: 75_400,
  });
  // Quantity 2 resizing scales per-unit time cost by quantity.
  const qtyBooking = await makeService("Qty resize", 4, { quantity: 2 });
  const qtyLine = (await lineSum(qtyBooking.bookingId)).lines[0];
  if (!qtyLine) throw new Error("qty line missing");
  expect(qtyLine).toMatchObject({
    quantity: 2,
    setupFeeCents: 30_000,
    timeCostCents: 60_000,
    lineTotalCents: 90_000,
  });
  const qtyResized = await shop.dana.t.mutation(
    api.bookings.lines.updateBookingLine,
    {
      organizationId: shop.organizationId,
      bookingId: qtyBooking.bookingId,
      lineId: qtyLine._id,
      startsAt: start + 4 * HOUR,
      endsAt: start + 5.5 * HOUR,
    },
  );
  expect(qtyResized).toMatchObject({
    durationMinutes: 90,
    setupFeeCents: 30_000,
    timeCostCents: 90_000,
    lineTotalCents: 120_000,
  });
  // Resource capacity on update excludes the line itself and respects joins.
  const busyBooking = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "service_job",
      eventTypeId: shop.fabTypeId,
      title: "Busy resource",
      description: "x",
      lines: [
        {
          itemId: "fab",
          quantity: 2,
          startsAt: start + 10 * HOUR,
          endsAt: start + 11 * HOUR,
          resourceId,
        },
      ],
    },
  );
  expect(busyBooking.totalCents).toBe(90_000);
  const resMoveBooking = await makeService("Resource move", 12);
  const resMoveLine = (await lineSum(resMoveBooking.bookingId)).lines[0];
  if (!resMoveLine) throw new Error("res line missing");
  const attachResource = await shop.dana.t.mutation(
    api.bookings.lines.updateBookingLine,
    {
      organizationId: shop.organizationId,
      bookingId: resMoveBooking.bookingId,
      lineId: resMoveLine._id,
      resourceId,
    },
  );
  expect(attachResource.resourceId).toBe(resourceId);
  const selfMove = await shop.dana.t.mutation(
    api.bookings.lines.updateBookingLine,
    {
      organizationId: shop.organizationId,
      bookingId: resMoveBooking.bookingId,
      lineId: resMoveLine._id,
      startsAt: start + 12.5 * HOUR,
      endsAt: start + 13.5 * HOUR,
    },
  );
  expect(selfMove.startsAt).toBe(start + 12.5 * HOUR);
  await expect(
    shop.dana.t.mutation(api.bookings.lines.updateBookingLine, {
      organizationId: shop.organizationId,
      bookingId: resMoveBooking.bookingId,
      lineId: resMoveLine._id,
      startsAt: start + 10.5 * HOUR,
      endsAt: start + 11.5 * HOUR,
    }),
  ).rejects.toThrow(/over capacity/);
  const clearedResource = await shop.dana.t.mutation(
    api.bookings.lines.updateBookingLine,
    {
      organizationId: shop.organizationId,
      bookingId: resMoveBooking.bookingId,
      lineId: resMoveLine._id,
      startsAt: start + 10.5 * HOUR,
      endsAt: start + 11.5 * HOUR,
      resourceId: null,
    },
  );
  expect(clearedResource.resourceId).toBeUndefined();
  // Legacy line without kind infers time from frozen fields and flat from unit/rate.
  const legacyBooking = await makeService("Legacy kind", 14);
  const legacyLine = (await lineSum(legacyBooking.bookingId)).lines[0];
  if (!legacyLine) throw new Error("legacy line missing");
  await ctx.t.run((c) =>
    c.db.patch("bookingLines", legacyLine._id, { kind: undefined }),
  );
  const legacyResized = await shop.dana.t.mutation(
    api.bookings.lines.updateBookingLine,
    {
      organizationId: shop.organizationId,
      bookingId: legacyBooking.bookingId,
      lineId: legacyLine._id,
      startsAt: start + 14 * HOUR,
      endsAt: start + 16 * HOUR,
    },
  );
  expect(legacyResized).toMatchObject({
    durationMinutes: 120,
    timeCostCents: 60_000,
  });
  await ctx.t.run((c) =>
    c.db.patch("bookingLines", legacyLine._id, {
      kind: undefined,
      unitName: "unit",
      rateCents: 0,
      timeCostCents: 0,
      lineTotalCents: 15_000,
      setupFeeCents: 15_000,
    }),
  );
  const legacyFlat = await shop.dana.t.mutation(
    api.bookings.lines.updateBookingLine,
    {
      organizationId: shop.organizationId,
      bookingId: legacyBooking.bookingId,
      lineId: legacyLine._id,
      startsAt: start + 14.5 * HOUR,
      endsAt: start + 15.5 * HOUR,
    },
  );
  expect(legacyFlat.timeCostCents).toBe(0);
  expect(legacyFlat.lineTotalCents).toBe(15_000);

  // updateBookingLinePricing validations.
  await expect(
    shop.dana.t.mutation(api.bookings.lines.updateBookingLinePricing, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      lineId: initialLine._id,
      setupFeeCents: -1,
      rateCents: 0,
      unitName: "unit",
    }),
  ).rejects.toThrow(/setupFeeCents must be a non-negative/);
  await expect(
    shop.dana.t.mutation(api.bookings.lines.updateBookingLinePricing, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      lineId: initialLine._id,
      setupFeeCents: 1000,
      rateCents: -1,
      unitName: "hour",
    }),
  ).rejects.toThrow(/rateCents must be a non-negative/);
  await expect(
    shop.dana.t.mutation(api.bookings.lines.updateBookingLinePricing, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      lineId: initialLine._id,
      setupFeeCents: 1000,
      rateCents: 1000,
      unitName: "week",
    }),
  ).rejects.toThrow(/Unknown time unit/);
  await expect(
    shop.dana.t.mutation(api.bookings.lines.updateBookingLinePricing, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      lineId: initialLine._id,
      setupFeeCents: 1000,
      rateCents: 1000,
      unitName: "hour",
      materialsUsed: [
        { materialId: shop.materialId, quantityMilli: 1000 },
        { materialId: shop.materialId, quantityMilli: 2000 },
      ],
    }),
  ).rejects.toThrow(/Duplicate material in materialsUsed/);
  await expect(
    shop.dana.t.mutation(api.bookings.lines.updateBookingLinePricing, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      lineId: initialLine._id,
      setupFeeCents: 1000,
      rateCents: 1000,
      unitName: "hour",
      materialsUsed: [{ materialId: shop.materialId, quantityMilli: -1 }],
    }),
  ).rejects.toThrow(/quantityMilli must be a non-negative/);
  await expect(
    shop.dana.t.mutation(api.bookings.lines.updateBookingLinePricing, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      lineId: initialLine._id,
      setupFeeCents: 1000,
      rateCents: 1000,
      unitName: "hour",
      materialsUsed: [{ materialId: shop.materialId, quantityMilli: 1.5 }],
    }),
  ).rejects.toThrow(/quantityMilli must be a non-negative/);
  // Corrupted line quantity fails positive-integer guard.
  const corruptQtyBooking = await makeService("Corrupt qty", 16);
  const corruptLine = (await lineSum(corruptQtyBooking.bookingId)).lines[0];
  if (!corruptLine) throw new Error("corrupt line missing");
  await ctx.t.run((c) =>
    c.db.patch("bookingLines", corruptLine._id, { quantity: 0 }),
  );
  await expect(
    shop.dana.t.mutation(api.bookings.lines.updateBookingLinePricing, {
      organizationId: shop.organizationId,
      bookingId: corruptQtyBooking.bookingId,
      lineId: corruptLine._id,
      setupFeeCents: 100,
      rateCents: 0,
      unitName: "unit",
    }),
  ).rejects.toThrow(/quantity must be a positive integer/);
  await expect(
    shop.dana.t.mutation(api.bookings.lines.updateBookingLine, {
      organizationId: shop.organizationId,
      bookingId: corruptQtyBooking.bookingId,
      lineId: corruptLine._id,
      startsAt: start + 16 * HOUR,
      endsAt: start + 17 * HOUR,
    }),
  ).rejects.toThrow(/quantity must be a positive integer/);
  // Flat line pricing rejects rate/unit misuse.
  const flatBooking = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.flatTypeId,
      title: "Flat lines",
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: start + 18 * HOUR,
          endsAt: start + 19 * HOUR,
        },
      ],
    },
  );
  const flatLine = (await lineSum(flatBooking.bookingId)).lines[0];
  if (!flatLine) throw new Error("flat line missing");
  await expect(
    shop.dana.t.mutation(api.bookings.lines.updateBookingLinePricing, {
      organizationId: shop.organizationId,
      bookingId: flatBooking.bookingId,
      lineId: flatLine._id,
      setupFeeCents: 10_000,
      rateCents: 0,
      unitName: "hour",
    }),
  ).rejects.toThrow(/Flat booking lines cannot use a time unit/);
  await expect(
    shop.dana.t.mutation(api.bookings.lines.updateBookingLinePricing, {
      organizationId: shop.organizationId,
      bookingId: flatBooking.bookingId,
      lineId: flatLine._id,
      setupFeeCents: 10_000,
      rateCents: 1,
      unitName: "unit",
    }),
  ).rejects.toThrow(/Flat booking lines cannot have a time rate/);
  const flatPriced = await shop.dana.t.mutation(
    api.bookings.lines.updateBookingLinePricing,
    {
      organizationId: shop.organizationId,
      bookingId: flatBooking.bookingId,
      lineId: flatLine._id,
      setupFeeCents: 9000,
      rateCents: 0,
      unitName: "unit",
    },
  );
  expect(flatPriced).toMatchObject({
    setupFeeCents: 9000,
    timeCostCents: 0,
    lineTotalCents: 9000,
    rateCents: 0,
    unitName: "unit",
  });

  // Allocated stock adjustments follow material deltas and rounding.
  const stockBooking = await makeService("Stock sync", 20, {
    quantity: 2,
    materials: [{ materialId: shop.materialId, quantityMilli: 2000 }],
  });
  // qty 2 + 2000 material: setup 30000 + time 60000 + material 400 = 90400.
  expect(stockBooking.totalCents).toBe(90_400);
  await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
    organizationId: shop.organizationId,
    bookingId: stockBooking.bookingId,
    staffProfileId: shop.dana.id,
  });
  await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: stockBooking.bookingId,
    to: "approved",
  });
  expect(await stockOf(ctx, shop.organizationId, shop.materialId)).toBe(8000);
  const stockLine = (await lineSum(stockBooking.bookingId)).lines[0];
  if (!stockLine) throw new Error("stock line missing");
  // Increase quantity 2000 -> 3000: usage 1000, half-up on price 200*3000/1000.
  const increased = await shop.dana.t.mutation(
    api.bookings.lines.updateBookingLinePricing,
    {
      organizationId: shop.organizationId,
      bookingId: stockBooking.bookingId,
      lineId: stockLine._id,
      setupFeeCents: 10_000,
      rateCents: 20_000,
      unitName: "hour",
      materialsUsed: [{ materialId: shop.materialId, quantityMilli: 3000 }],
    },
  );
  expect(increased).toMatchObject({
    setupFeeCents: 20_000,
    timeCostCents: 40_000,
    materialCostCents: 600,
    lineTotalCents: 60_600,
    totalCents: 60_600,
  });
  expect(await stockOf(ctx, shop.organizationId, shop.materialId)).toBe(7000);
  const sameMaterials = await shop.dana.t.mutation(
    api.bookings.lines.updateBookingLinePricing,
    {
      organizationId: shop.organizationId,
      bookingId: stockBooking.bookingId,
      lineId: stockLine._id,
      setupFeeCents: 10_000,
      rateCents: 20_000,
      unitName: "hour",
      materialsUsed: [{ materialId: shop.materialId, quantityMilli: 3000 }],
    },
  );
  expect(sameMaterials.totalCents).toBe(60_600);
  expect(await stockOf(ctx, shop.organizationId, shop.materialId)).toBe(7000);
  // Decrease quantity 3000 -> 1000 restores stock.
  const decreased = await shop.dana.t.mutation(
    api.bookings.lines.updateBookingLinePricing,
    {
      organizationId: shop.organizationId,
      bookingId: stockBooking.bookingId,
      lineId: stockLine._id,
      setupFeeCents: 10_000,
      rateCents: 20_000,
      unitName: "hour",
      materialsUsed: [{ materialId: shop.materialId, quantityMilli: 1000 }],
    },
  );
  expect(decreased.totalCents).toBe(60_200);
  expect(await stockOf(ctx, shop.organizationId, shop.materialId)).toBe(9000);
  // Second material + clearing materials + zero-qty rows.
  const { materialId: material2 } = await ctx.tMaker.mutation(
    api.catalog.materials.createMaterial,
    {
      organizationId: shop.organizationId,
      name: "T2 Material Two",
      category: "Filament",
      unit: "g",
      initialStockMilli: 5000,
      unitPriceCents: 100,
      costPerUnitCents: 50,
    },
  );
  const switched = await shop.dana.t.mutation(
    api.bookings.lines.updateBookingLinePricing,
    {
      organizationId: shop.organizationId,
      bookingId: stockBooking.bookingId,
      lineId: stockLine._id,
      setupFeeCents: 10_000,
      rateCents: 20_000,
      unitName: "hour",
      materialsUsed: [
        { materialId: shop.materialId, quantityMilli: 0 },
        { materialId: material2, quantityMilli: 2000 },
      ],
    },
  );
  expect(switched.materialCostCents).toBe(200);
  expect(switched.materials).toHaveLength(2);
  expect(await stockOf(ctx, shop.organizationId, shop.materialId)).toBe(10_000);
  expect(await stockOf(ctx, shop.organizationId, material2)).toBe(3000);
  const cleared = await shop.dana.t.mutation(
    api.bookings.lines.updateBookingLinePricing,
    {
      organizationId: shop.organizationId,
      bookingId: stockBooking.bookingId,
      lineId: stockLine._id,
      setupFeeCents: 10_000,
      rateCents: 20_000,
      unitName: "hour",
      materialsUsed: [],
    },
  );
  expect(cleared.materialCostCents).toBe(0);
  expect(cleared.materials).toEqual([]);
  expect(await stockOf(ctx, shop.organizationId, material2)).toBe(5000);
  // Round-half-up: 333 * 1500 / 1000 = 499.5 -> 500.
  const { materialId: roundingMaterial } = await ctx.tMaker.mutation(
    api.catalog.materials.createMaterial,
    {
      organizationId: shop.organizationId,
      name: "T2 Rounding Material",
      category: "Filament",
      unit: "g",
      initialStockMilli: 4000,
      unitPriceCents: 333,
      costPerUnitCents: 10,
    },
  );
  const rounded = await shop.dana.t.mutation(
    api.bookings.lines.updateBookingLinePricing,
    {
      organizationId: shop.organizationId,
      bookingId: stockBooking.bookingId,
      lineId: stockLine._id,
      setupFeeCents: 0,
      rateCents: 0,
      unitName: "hour",
      materialsUsed: [{ materialId: roundingMaterial, quantityMilli: 1500 }],
    },
  );
  expect(rounded.materialCostCents).toBe(500);
  expect(rounded.materials[0]).toMatchObject({
    lineCostCents: 500,
    unitPriceCents: 333,
    quantityMilli: 1500,
  });
  expect(await stockOf(ctx, shop.organizationId, roundingMaterial)).toBe(2500);
  // Zero-quantity material row is kept on update and skipped on delete.
  const zeroMatBooking = await makeService("Zero mat delete", 22, {
    materials: [{ materialId: material2, quantityMilli: 1000 }],
  });
  await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
    organizationId: shop.organizationId,
    bookingId: zeroMatBooking.bookingId,
    staffProfileId: shop.dana.id,
  });
  await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: zeroMatBooking.bookingId,
    to: "approved",
  });
  expect(await stockOf(ctx, shop.organizationId, material2)).toBe(4000);
  const zeroLine = (await lineSum(zeroMatBooking.bookingId)).lines[0];
  if (!zeroLine) throw new Error("zero line missing");
  await shop.dana.t.mutation(api.bookings.lines.updateBookingLinePricing, {
    organizationId: shop.organizationId,
    bookingId: zeroMatBooking.bookingId,
    lineId: zeroLine._id,
    setupFeeCents: 0,
    rateCents: 0,
    unitName: "hour",
    materialsUsed: [{ materialId: material2, quantityMilli: 0 }],
  });
  expect(await stockOf(ctx, shop.organizationId, material2)).toBe(5000);
  const zeroDeleted = await shop.dana.t.mutation(
    api.bookings.lines.deleteBookingLine,
    {
      organizationId: shop.organizationId,
      bookingId: zeroMatBooking.bookingId,
      lineId: zeroLine._id,
    },
  );
  expect(zeroDeleted).toEqual({ deleted: true, totalCents: 0 });
  expect(await stockOf(ctx, shop.organizationId, material2)).toBe(5000);

  // Unallocated booking material edits do not touch stock.
  const pendingStock = await makeService("Pending stock", 24, {
    materials: [{ materialId: material2, quantityMilli: 1000 }],
  });
  const pendingLine = (await lineSum(pendingStock.bookingId)).lines[0];
  if (!pendingLine) throw new Error("pending line missing");
  await shop.dana.t.mutation(api.bookings.lines.updateBookingLinePricing, {
    organizationId: shop.organizationId,
    bookingId: pendingStock.bookingId,
    lineId: pendingLine._id,
    setupFeeCents: 15_000,
    rateCents: 30_000,
    unitName: "hour",
    materialsUsed: [{ materialId: material2, quantityMilli: 2000 }],
  });
  expect(await stockOf(ctx, shop.organizationId, material2)).toBe(5000);

  // Delete allocated line releases stock and clears rows/totals.
  const deleteBooking = await makeService("Delete release", 26, {
    materials: [{ materialId: material2, quantityMilli: 2000 }],
  });
  await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
    organizationId: shop.organizationId,
    bookingId: deleteBooking.bookingId,
    staffProfileId: shop.dana.id,
  });
  await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: deleteBooking.bookingId,
    to: "approved",
  });
  // material2 initial 5000, stockBooking cleared restored 5000, zero booking
  // deleted restored 5000; deleteBooking consumes 2000 => 3000.
  expect(await stockOf(ctx, shop.organizationId, material2)).toBe(3000);
  const deleteLine = (await lineSum(deleteBooking.bookingId)).lines[0];
  if (!deleteLine) throw new Error("delete line missing");
  const deleted = await shop.dana.t.mutation(
    api.bookings.lines.deleteBookingLine,
    {
      organizationId: shop.organizationId,
      bookingId: deleteBooking.bookingId,
      lineId: deleteLine._id,
    },
  );
  expect(deleted).toEqual({ deleted: true, totalCents: 0 });
  expect(await stockOf(ctx, shop.organizationId, material2)).toBe(5000);
  const deletedRows = await ctx.t.run(async (c) => ({
    lines: await c.db
      .query("bookingLines")
      .withIndex("by_booking", (q) =>
        q.eq("bookingId", deleteBooking.bookingId),
      )
      .collect(),
    materials: await c.db
      .query("bookingMaterials")
      .withIndex("by_line", (q) => q.eq("bookingLineId", deleteLine._id))
      .collect(),
  }));
  expect(deletedRows.lines).toEqual([]);
  expect(deletedRows.materials).toEqual([]);
  await expect(
    shop.dana.t.mutation(api.bookings.lines.deleteBookingLine, {
      organizationId: shop.organizationId,
      bookingId: deleteBooking.bookingId,
      lineId: deleteLine._id,
    }),
  ).rejects.toThrow(/Booking line not found for this booking/);
  // Delete skips material rows whose material is missing/other-org.
  const skipDeleteBooking = await makeService("Delete skip material", 28);
  const skipLine = (await lineSum(skipDeleteBooking.bookingId)).lines[0];
  if (!skipLine) throw new Error("skip line missing");
  await ctx.t.run(async (c) => {
    await c.db.insert("bookingMaterials", {
      organizationId: shop.organizationId,
      bookingLineId: skipLine._id,
      materialId: material2,
      quantityMilli: 1000,
      unitPriceCents: 100,
      costPerUnitCents: 50,
      lineCostCents: 100,
    });
  });
  await shop.dana.t.mutation(api.bookings.lines.updateBookingLinePricing, {
    organizationId: shop.organizationId,
    bookingId: skipDeleteBooking.bookingId,
    lineId: skipLine._id,
    setupFeeCents: 0,
    rateCents: 0,
    unitName: "hour",
    materialsUsed: [],
  });
  await ctx.t.run(async (c) => {
    await c.db.insert("bookingMaterials", {
      organizationId: shop.organizationId,
      bookingLineId: skipLine._id,
      materialId: material2,
      quantityMilli: 500,
      unitPriceCents: 100,
      costPerUnitCents: 50,
      lineCostCents: 50,
    });
    await c.db.delete("catalogMaterials", material2);
  });
  const skippedDelete = await shop.dana.t.mutation(
    api.bookings.lines.deleteBookingLine,
    {
      organizationId: shop.organizationId,
      bookingId: skipDeleteBooking.bookingId,
      lineId: skipLine._id,
    },
  );
  expect(skippedDelete.totalCents).toBe(0);

  // Terminal/consumed guards reject every line mutation.
  const consumedBooking = await makeService("Consumed guard", 30);
  const consumedLine = (await lineSum(consumedBooking.bookingId)).lines[0];
  if (!consumedLine) throw new Error("consumed line missing");
  await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
    organizationId: shop.organizationId,
    bookingId: consumedBooking.bookingId,
    staffProfileId: shop.dana.id,
  });
  await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: consumedBooking.bookingId,
    to: "approved",
  });
  await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: consumedBooking.bookingId,
    to: "completed",
  });
  await expect(
    shop.dana.t.mutation(api.bookings.lines.updateBookingLine, {
      organizationId: shop.organizationId,
      bookingId: consumedBooking.bookingId,
      lineId: consumedLine._id,
      startsAt: start + 30 * HOUR,
      endsAt: start + 31 * HOUR,
    }),
  ).rejects.toThrow(/after stock has been consumed/);
  await expect(
    shop.dana.t.mutation(api.bookings.lines.deleteBookingLine, {
      organizationId: shop.organizationId,
      bookingId: consumedBooking.bookingId,
      lineId: consumedLine._id,
    }),
  ).rejects.toThrow(/after stock has been consumed/);
  for (const status of ["cancelled", "rejected", "paid", "claimed"] as const) {
    await ctx.t.run((c) =>
      c.db.patch("bookings", corruptQtyBooking.bookingId, { status }),
    );
    await expect(
      shop.dana.t.mutation(api.bookings.lines.addBookingLine, {
        organizationId: shop.organizationId,
        bookingId: corruptQtyBooking.bookingId,
        startsAt: start + 32 * HOUR,
        endsAt: start + 33 * HOUR,
      }),
    ).rejects.toThrow(
      new RegExp(`Cannot modify booking lines for a ${status} booking`),
    );
  }
  const finalInvoice = await lineSum(booking.bookingId);
  expect(finalInvoice.total).toBe(finalInvoice.sum);
  const audits = await auditActions(ctx.t, shop.organizationId);
  expect(audits.some((a) => a.action === "bookingLine.added")).toBe(true);
  expect(audits.some((a) => a.action === "bookingLine.updated")).toBe(true);
  expect(audits.some((a) => a.action === "bookingLine.pricingUpdated")).toBe(
    true,
  );
  expect(audits.some((a) => a.action === "bookingLine.deleted")).toBe(true);
  await flushScheduledFunctions(ctx.t);
});

test("booking lines: variant pricing, reserved/committed floors, expiry, safe-integer overflow guards", async () => {
  const ctx = await setupUsers();
  const shop = await setupShop(ctx, "T2 Lines Pricing Floors Lab");
  const start = nextMonday9am();

  // Flat variant selected by createBookingFromService flows into added lines.
  const { occurrenceId: flatOccurrenceId } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: start + 40 * HOUR,
      endsAt: start + 41 * HOUR,
    },
  );
  const flatVariantBooking = await ctx.tHarley.mutation(
    api.bookings.bookings.createBookingFromService,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      name: "Flat variant booking",
      description: "x",
      notes: "",
      fulfillmentMode: "self-service",
      material: "provide-own",
      pricing: "Student",
      occurrenceId: flatOccurrenceId,
      booking: {
        startTime: start + 40 * HOUR,
        endTime: start + 41 * HOUR,
      },
    },
  );
  expect(flatVariantBooking.totalCents).toBe(8000);
  const flatAdded = await shop.dana.t.mutation(
    api.bookings.lines.addBookingLine,
    {
      organizationId: shop.organizationId,
      bookingId: flatVariantBooking.bookingId,
      startsAt: start + 41 * HOUR,
      endsAt: start + 42 * HOUR,
    },
  );
  expect(flatAdded).toMatchObject({
    itemId: "ticket",
    variantName: "Student",
    kind: "flat",
    setupFeeCents: 8000,
    timeCostCents: 0,
    lineTotalCents: 8000,
    rateCents: 0,
    unitName: "unit",
  });

  // Time variant unitName/rate are used for added lines; full-service setup.
  const minuteBooking = await ctx.tHarley.mutation(
    api.bookings.bookings.createBookingFromService,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.fabTypeId,
      name: "Minute pricing booking",
      description: "x",
      notes: "",
      fulfillmentMode: "self-service",
      material: "provide-own",
      pricing: "MINUTE",
      booking: {
        startTime: start + 44 * HOUR,
        endTime: start + 45 * HOUR,
      },
    },
  );
  expect(minuteBooking.totalCents).toBe(60_000);
  await ctx.t.run((c) =>
    c.db.patch("bookings", minuteBooking.bookingId, {
      fulfillmentMode: "full-service",
    }),
  );
  const minuteAdded = await shop.dana.t.mutation(
    api.bookings.lines.addBookingLine,
    {
      organizationId: shop.organizationId,
      bookingId: minuteBooking.bookingId,
      startsAt: start + 46 * HOUR,
      endsAt: start + 46 * HOUR + 10 * 60_000,
    },
  );
  expect(minuteAdded).toMatchObject({
    itemId: "fab",
    variantName: "MINUTE",
    kind: "time",
    setupFeeCents: 500,
    rateCents: 1000,
    unitName: "minute",
    timeCostCents: 10_000,
    lineTotalCents: 10_500,
  });

  // Floor = max(committed, committed + reserved) and stale paid cache.
  const floorBooking = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.flatTypeId,
      title: "Floor booking",
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: start + 50 * HOUR,
          endsAt: start + 51 * HOUR,
        },
      ],
    },
  );
  const floorLine = await ctx.t.run((c) =>
    c.db
      .query("bookingLines")
      .withIndex("by_booking", (q) => q.eq("bookingId", floorBooking.bookingId))
      .first(),
  );
  if (!floorLine) throw new Error("floor line missing");
  await shop.dana.t.mutation(api.bookings.payments.recordPayment, {
    organizationId: shop.organizationId,
    bookingId: floorBooking.bookingId,
    amountCents: 5000,
    mode: "cash",
    reference: "T2-FLOOR-PAY",
  });
  const floorIntent = await ctx.tHarley.mutation(
    api.bookings.paymentIntents.createPaymentIntent,
    {
      organizationId: shop.organizationId,
      bookingId: floorBooking.bookingId,
      amountCents: 4000,
      provider: "stub",
    },
  );
  const priceLine = async (setupFeeCents: number) =>
    await shop.dana.t.mutation(api.bookings.lines.updateBookingLinePricing, {
      organizationId: shop.organizationId,
      bookingId: floorBooking.bookingId,
      lineId: floorLine._id,
      setupFeeCents,
      rateCents: 0,
      unitName: "unit",
    });
  await expect(priceLine(8999)).rejects.toThrow(
    /less than the amount already paid or reserved/,
  );
  expect((await priceLine(9000)).totalCents).toBe(9000);
  // Partial refund lowers committed floor; reservation still floors at 6000.
  await shop.dana.t.mutation(api.bookings.payments.refundPayment, {
    organizationId: shop.organizationId,
    paymentId: (
      await ctx.t.run(async (c) => {
        const rows = await c.db
          .query("payments")
          .withIndex("by_booking", (q) =>
            q.eq("bookingId", floorBooking.bookingId),
          )
          .collect();
        const recorded = rows.find((p) => p.kind === "payment");
        if (!recorded) throw new Error("payment missing");
        return recorded;
      })
    )._id,
    amountCents: 3000,
  });
  await expect(priceLine(5999)).rejects.toThrow(
    /less than the amount already paid or reserved/,
  );
  expect((await priceLine(6000)).totalCents).toBe(6000);
  // Expired reservation stops flooring; recorded net still floors.
  await ctx.t.run((c) =>
    c.db.patch("paymentIntents", floorIntent.intentId, {
      expiresAt: Date.now() - 1,
    }),
  );
  await expect(priceLine(1999)).rejects.toThrow(
    /less than the amount already paid or reserved/,
  );
  expect((await priceLine(2000)).totalCents).toBe(2000);
  // Stale totalPaidCents cache also raises the floor.
  await ctx.t.run((c) =>
    c.db.patch("bookings", floorBooking.bookingId, {
      totalPaidCents: 9000,
    }),
  );
  await expect(priceLine(5000)).rejects.toThrow(
    /less than the amount already paid or reserved/,
  );
  // Wrong-booking line lookup.
  await expect(
    shop.dana.t.mutation(api.bookings.lines.updateBookingLinePricing, {
      organizationId: shop.organizationId,
      bookingId: minuteBooking.bookingId,
      lineId: floorLine._id,
      setupFeeCents: 0,
      rateCents: 0,
      unitName: "unit",
    }),
  ).rejects.toThrow(/Booking line not found for this booking/);

  // Safe-integer overflow guards for committed payments, reserved intents,
  // invoice sum, setup multiplication, time rate, and material products.
  const makeFlat = async (title: string, hourOffset: number) =>
    await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.flatTypeId,
      title,
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: start + hourOffset * HOUR,
          endsAt: start + (hourOffset + 1) * HOUR,
        },
      ],
    });
  const committedOverflow = await makeFlat("Committed overflow", 52);
  const committedLine = await ctx.t.run((c) =>
    c.db
      .query("bookingLines")
      .withIndex("by_booking", (q) =>
        q.eq("bookingId", committedOverflow.bookingId),
      )
      .first(),
  );
  if (!committedLine) throw new Error("committed line missing");
  await insertPaymentRow(ctx, {
    organizationId: shop.organizationId,
    bookingId: committedOverflow.bookingId,
    amountCents: Number.MAX_SAFE_INTEGER,
    recordedBy: shop.dana.id,
    reference: "T2-COMMIT-OVERFLOW-1",
  });
  await insertPaymentRow(ctx, {
    organizationId: shop.organizationId,
    bookingId: committedOverflow.bookingId,
    amountCents: 1,
    recordedBy: shop.dana.id,
    reference: "T2-COMMIT-OVERFLOW-2",
  });
  await expect(
    shop.dana.t.mutation(api.bookings.lines.updateBookingLinePricing, {
      organizationId: shop.organizationId,
      bookingId: committedOverflow.bookingId,
      lineId: committedLine._id,
      setupFeeCents: 12_000,
      rateCents: 0,
      unitName: "unit",
    }),
  ).rejects.toThrow(/Committed payment net exceeds safe integer range/);

  const reservedOverflow = await makeFlat("Reserved overflow", 54);
  const reservedLine = await ctx.t.run((c) =>
    c.db
      .query("bookingLines")
      .withIndex("by_booking", (q) =>
        q.eq("bookingId", reservedOverflow.bookingId),
      )
      .first(),
  );
  if (!reservedLine) throw new Error("reserved line missing");
  await ctx.t.run(async (c) => {
    await c.db.insert("paymentIntents", {
      organizationId: shop.organizationId,
      bookingId: reservedOverflow.bookingId,
      provider: "manual",
      amountCents: Number.MAX_SAFE_INTEGER,
      status: "requiresAction",
      createdBy: shop.dana.id,
      expiresAt: Date.now() + 60_000,
    });
    await c.db.insert("paymentIntents", {
      organizationId: shop.organizationId,
      bookingId: reservedOverflow.bookingId,
      provider: "manual",
      amountCents: 1,
      status: "requiresAction",
      createdBy: shop.dana.id,
      expiresAt: Date.now() + 60_000,
    });
  });
  await expect(
    shop.dana.t.mutation(api.bookings.lines.updateBookingLinePricing, {
      organizationId: shop.organizationId,
      bookingId: reservedOverflow.bookingId,
      lineId: reservedLine._id,
      setupFeeCents: 12_000,
      rateCents: 0,
      unitName: "unit",
    }),
  ).rejects.toThrow(/reserved payment intents exceeds safe integer range/);

  const sumOverflow = await makeFlat("Sum overflow", 56);
  const sumLine = await ctx.t.run((c) =>
    c.db
      .query("bookingLines")
      .withIndex("by_booking", (q) => q.eq("bookingId", sumOverflow.bookingId))
      .first(),
  );
  if (!sumLine) throw new Error("sum line missing");
  await insertLineRow(ctx, {
    organizationId: shop.organizationId,
    bookingId: sumOverflow.bookingId,
    startsAt: start + 56 * HOUR,
    endsAt: start + 57 * HOUR,
    lineTotalCents: Number.MAX_SAFE_INTEGER,
  });
  await expect(
    shop.dana.t.mutation(api.bookings.lines.updateBookingLinePricing, {
      organizationId: shop.organizationId,
      bookingId: sumOverflow.bookingId,
      lineId: sumLine._id,
      setupFeeCents: 12_000,
      rateCents: 0,
      unitName: "unit",
    }),
  ).rejects.toThrow(/booking total exceeds safe integer range/);

  const qtyOverflow = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "service_job",
      eventTypeId: shop.fabTypeId,
      title: "Setup overflow",
      description: "x",
      lines: [
        {
          itemId: "fab",
          quantity: 2,
          startsAt: start + 58 * HOUR,
          endsAt: start + 59 * HOUR,
        },
      ],
    },
  );
  const qtyOverflowLine = await ctx.t.run((c) =>
    c.db
      .query("bookingLines")
      .withIndex("by_booking", (q) => q.eq("bookingId", qtyOverflow.bookingId))
      .first(),
  );
  if (!qtyOverflowLine) throw new Error("qty overflow line missing");
  await expect(
    shop.dana.t.mutation(api.bookings.lines.updateBookingLinePricing, {
      organizationId: shop.organizationId,
      bookingId: qtyOverflow.bookingId,
      lineId: qtyOverflowLine._id,
      setupFeeCents: Number.MAX_SAFE_INTEGER,
      rateCents: 0,
      unitName: "hour",
    }),
  ).rejects.toThrow(/setupFeeCents exceeds safe integer range/);
  await expect(
    shop.dana.t.mutation(api.bookings.lines.updateBookingLinePricing, {
      organizationId: shop.organizationId,
      bookingId: qtyOverflow.bookingId,
      lineId: qtyOverflowLine._id,
      setupFeeCents: 0,
      rateCents: Number.MAX_SAFE_INTEGER,
      unitName: "minute",
    }),
  ).rejects.toThrow(/safe integer range/);

  const { materialId: overflowMaterial } = await ctx.tMaker.mutation(
    api.catalog.materials.createMaterial,
    {
      organizationId: shop.organizationId,
      name: "T2 Overflow Material",
      category: "Filament",
      unit: "g",
      initialStockMilli: 1000,
      unitPriceCents: Number.MAX_SAFE_INTEGER,
    },
  );
  const materialOverflow = await makeFlat("Material overflow", 60);
  const materialOverflowLine = await ctx.t.run((c) =>
    c.db
      .query("bookingLines")
      .withIndex("by_booking", (q) =>
        q.eq("bookingId", materialOverflow.bookingId),
      )
      .first(),
  );
  if (!materialOverflowLine) throw new Error("material overflow line missing");
  await expect(
    shop.dana.t.mutation(api.bookings.lines.updateBookingLinePricing, {
      organizationId: shop.organizationId,
      bookingId: materialOverflow.bookingId,
      lineId: materialOverflowLine._id,
      setupFeeCents: 12_000,
      rateCents: 0,
      unitName: "unit",
      materialsUsed: [{ materialId: overflowMaterial, quantityMilli: 2 }],
    }),
  ).rejects.toThrow(/material cost exceeds safe integer range/);
  await flushScheduledFunctions(ctx.t);
});

test("createBooking validation parity: lines, windows, occurrences, actors, legacy/staff idempotency", async () => {
  const ctx = await setupUsers();
  const shop = await setupShop(ctx, "T2 Create Validation Lab");
  const start = nextMonday9am();
  type ValidationLine = {
    itemId: string;
    variant?: string;
    quantity?: number;
    startsAt: number;
    endsAt: number;
    resourceId?: Id<"catalogResources">;
    materials?: Array<{
      materialId: Id<"catalogMaterials">;
      quantityMilli: number;
    }>;
  };
  interface ValidationCreateArgs {
    kind?: "event" | "service_job" | "resource_booking";
    eventTypeId?: Id<"eventTypes">;
    occurrenceId?: Id<"occurrences">;
    participantProfileId?: Id<"userProfile">;
    title?: string;
    description?: string;
    lines: Array<ValidationLine>;
    clientRequestId?: string;
  }
  const baseLine = (
    hourOffset: number,
    overrides: Partial<ValidationLine> = {},
  ): ValidationLine => ({
    itemId: "fab",
    startsAt: start + hourOffset * HOUR,
    endsAt: start + (hourOffset + 1) * HOUR,
    ...overrides,
  });
  const create = async (actor: Actor, args: ValidationCreateArgs) =>
    await actor.mutation(api.bookings.bookings.createBooking, {
      ...args,
      organizationId: shop.organizationId,
      kind: args.kind ?? "service_job",
      title: args.title ?? "Validation booking",
      description: args.description ?? "x",
    });

  // Priced vs free empty-line rules.
  await expect(
    create(ctx.tHarley, { eventTypeId: shop.fabTypeId, lines: [] }),
  ).rejects.toThrow(/Priced bookings require at least one booking line/);
  const freeEmpty = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.freeTypeId,
      title: "Free empty",
      description: "x",
      lines: [],
    },
  );
  expect(freeEmpty.totalCents).toBe(0);
  const resourceEmpty = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "resource_booking",
      title: "Resource empty",
      description: "x",
      lines: [],
    },
  );
  expect(resourceEmpty.totalCents).toBe(0);
  await expect(
    create(ctx.tHarley, {
      eventTypeId: shop.freeTypeId,
      lines: [baseLine(1)],
    }),
  ).rejects.toThrow(/require an event type with an active price book/);
  // Priced lines without eventTypeId fail (consumer handles optional type).
  await expect(
    create(ctx.tHarley, { kind: "event", lines: [baseLine(1)] }),
  ).rejects.toThrow(/require an event type with an active price book/);

  // Arbitrary item / variant rejection; Default variant resolves to base.
  await expect(
    create(ctx.tHarley, {
      eventTypeId: shop.fabTypeId,
      lines: [baseLine(1, { itemId: "unknown-item" })],
    }),
  ).rejects.toThrow(/Unknown price item: unknown-item/);
  await expect(
    create(ctx.tHarley, {
      eventTypeId: shop.fabTypeId,
      lines: [baseLine(1, { variant: "NOPE" })],
    }),
  ).rejects.toThrow(/Unknown price variant NOPE for item fab/);
  const defaultVariant = await create(ctx.tHarley, {
    eventTypeId: shop.flatTypeId,
    lines: [baseLine(1, { itemId: "ticket", variant: "Default" })],
  });
  expect(defaultVariant.totalCents).toBe(12_000);
  const studentVariant = await create(ctx.tHarley, {
    eventTypeId: shop.flatTypeId,
    lines: [baseLine(2, { itemId: "ticket", variant: "Student" })],
  });
  expect(studentVariant.totalCents).toBe(8000);

  // Quantity validation and scaling.
  const quantityTwo = await create(ctx.tHarley, {
    eventTypeId: shop.fabTypeId,
    lines: [baseLine(3, { quantity: 2 })],
  });
  expect(quantityTwo.totalCents).toBe(90_000);
  for (const badQuantity of [0, -1, 1.5]) {
    await expect(
      create(ctx.tHarley, {
        eventTypeId: shop.fabTypeId,
        lines: [baseLine(4, { quantity: badQuantity })],
      }),
    ).rejects.toThrow(/quantity must be a positive integer/);
  }
  // Material quantity/duplicate/org validation + half-up rounding.
  for (const badMatQty of [0, -1, 1.5]) {
    await expect(
      create(ctx.tHarley, {
        eventTypeId: shop.fabTypeId,
        lines: [
          baseLine(4, {
            materials: [
              { materialId: shop.materialId, quantityMilli: badMatQty },
            ],
          }),
        ],
      }),
    ).rejects.toThrow(/quantityMilli must be a positive integer/);
  }
  await expect(
    create(ctx.tHarley, {
      eventTypeId: shop.fabTypeId,
      lines: [
        baseLine(4, {
          materials: [
            { materialId: shop.materialId, quantityMilli: 1000 },
            { materialId: shop.materialId, quantityMilli: 1000 },
          ],
        }),
      ],
    }),
  ).rejects.toThrow(/Duplicate material in booking line/);
  const otherOrg = await createOrg(ctx, "T2 Create Other Org");
  const { eventTypeId: otherEventTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId: otherOrg,
      name: "Other Org Event",
      slug: "other-org-event",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
    },
  );
  const { materialId: otherOrgMaterial } = await ctx.tMaker.mutation(
    api.catalog.materials.createMaterial,
    {
      organizationId: otherOrg,
      name: "Other Org PLA",
      category: "Filament",
      unit: "g",
      initialStockMilli: 1000,
      unitPriceCents: 100,
    },
  );
  await expect(
    create(ctx.tHarley, {
      eventTypeId: shop.fabTypeId,
      lines: [
        baseLine(4, {
          materials: [{ materialId: otherOrgMaterial, quantityMilli: 1000 }],
        }),
      ],
    }),
  ).rejects.toThrow(/Material not found in this organization/);
  const { materialId: roundingMaterial } = await ctx.tMaker.mutation(
    api.catalog.materials.createMaterial,
    {
      organizationId: shop.organizationId,
      name: "T2 Booking Rounding",
      category: "Filament",
      unit: "g",
      initialStockMilli: 1000,
      unitPriceCents: 333,
    },
  );
  const roundedBooking = await create(ctx.tHarley, {
    eventTypeId: shop.fabTypeId,
    lines: [
      baseLine(5, {
        materials: [{ materialId: roundingMaterial, quantityMilli: 1500 }],
      }),
    ],
  });
  // setup 15000 + hour 30000 + round(333*1500/1000)=500.
  expect(roundedBooking.totalCents).toBe(45_500);

  // Timestamp/window validation.
  for (const [startsAt, endsAt] of [
    [1.5, start + 6 * HOUR],
    [start + 6 * HOUR, start + 6 * HOUR + 0.5],
    [MAX_DATE_MS + 1, MAX_DATE_MS + HOUR],
    [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - 1],
  ]) {
    await expect(
      create(ctx.tHarley, {
        eventTypeId: shop.fabTypeId,
        lines: [baseLine(6, { startsAt, endsAt })],
      }),
    ).rejects.toThrow(/timestamps|end must be after start|out of range/i);
  }
  await expect(
    create(ctx.tHarley, {
      eventTypeId: shop.fabTypeId,
      lines: [baseLine(6, { endsAt: start + 6 * HOUR })],
    }),
  ).rejects.toThrow(/end must be after start/);
  await expect(
    create(ctx.tHarley, {
      eventTypeId: shop.fabTypeId,
      lines: [
        baseLine(6, {
          startsAt: start + 6 * HOUR,
          endsAt: start + 6 * HOUR + 32 * DAY,
        }),
      ],
    }),
  ).rejects.toThrow(/must not exceed 31 days/);
  await expect(
    create(ctx.tHarley, {
      eventTypeId: shop.fabTypeId,
      lines: [
        {
          itemId: "fab",
          startsAt: -MAX_DATE_MS,
          endsAt: MAX_DATE_MS,
        },
      ],
    }),
  ).rejects.toThrow(/duration is out of range|31 days/);
  await expect(
    create(ctx.tHarley, {
      eventTypeId: shop.fabTypeId,
      lines: [
        baseLine(6, {
          startsAt: Date.now() - 2 * HOUR,
          endsAt: Date.now() - HOUR,
        }),
      ],
    }),
  ).rejects.toThrow(/in the past/);

  // availableDays gates time lines but not flat lines.
  await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
    organizationId: shop.organizationId,
    eventTypeId: shop.fabTypeId,
    availableDays: [1],
  });
  await expect(
    create(ctx.tHarley, {
      eventTypeId: shop.fabTypeId,
      lines: [baseLine(24)], // Tuesday
    }),
  ).rejects.toThrow(/unavailable day/);
  const flatOnDisallowedDay = await create(ctx.tHarley, {
    eventTypeId: shop.flatTypeId,
    lines: [
      baseLine(24, {
        itemId: "ticket",
        startsAt: start + 24 * HOUR + 2 * HOUR,
        endsAt: start + 25 * HOUR + 2 * HOUR,
      }),
    ],
  });
  expect(flatOnDisallowedDay.totalCents).toBe(12_000);
  await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
    organizationId: shop.organizationId,
    eventTypeId: shop.fabTypeId,
    availableDays: [],
  });

  // Overlap rejects active lines on same event type, allows after cancel and
  // for different event types.
  const overlapFirst = await create(ctx.tHarley, {
    eventTypeId: shop.fabTypeId,
    lines: [baseLine(7)],
  });
  await expect(
    create(ctx.tHarley, {
      eventTypeId: shop.fabTypeId,
      lines: [
        baseLine(7, {
          startsAt: start + 7.5 * HOUR,
          endsAt: start + 8.5 * HOUR,
        }),
      ],
    }),
  ).rejects.toThrow(/already booked/);
  const differentType = await create(ctx.tHarley, {
    eventTypeId: shop.flatTypeId,
    lines: [
      baseLine(7, {
        itemId: "ticket",
        startsAt: start + 7.5 * HOUR,
        endsAt: start + 8.5 * HOUR,
      }),
    ],
  });
  expect(differentType.totalCents).toBe(12_000);
  await ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: overlapFirst.bookingId,
    to: "cancelled",
  });
  const reopened = await create(ctx.tHarley, {
    eventTypeId: shop.fabTypeId,
    lines: [
      baseLine(7, {
        startsAt: start + 7.25 * HOUR,
        endsAt: start + 8.25 * HOUR,
      }),
    ],
  });
  expect(reopened.totalCents).toBe(45_000);
  const rejectedFirst = await create(ctx.tHarley, {
    eventTypeId: shop.fabTypeId,
    lines: [baseLine(9)],
  });
  await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: rejectedFirst.bookingId,
    to: "rejected",
  });
  await expect(
    create(ctx.tHarley, {
      eventTypeId: shop.fabTypeId,
      lines: [
        baseLine(9, {
          startsAt: start + 9.5 * HOUR,
          endsAt: start + 10.5 * HOUR,
        }),
      ],
    }),
  ).resolves.toMatchObject({ bookingId: expect.any(String) });

  // Event type status/moderation/visibility/availability guards.
  for (const patch of [
    { status: "archived" as const },
    { availability: "unavailable" as const },
    { moderationStatus: "pending" as const },
    { visibility: "private" as const },
  ]) {
    await ctx.t.run((c) => c.db.patch("eventTypes", shop.fabTypeId, patch));
    await expect(
      create(ctx.tHarley, {
        eventTypeId: shop.fabTypeId,
        lines: [baseLine(11)],
      }),
    ).rejects.toThrow(/archived|unavailable|not available|private/);
    await ctx.t.run((c) =>
      c.db.patch("eventTypes", shop.fabTypeId, {
        status: "active",
        availability: "available",
        moderationStatus: "clean",
        visibility: "public",
      }),
    );
  }
  // Staff can book a private event type directly.
  await ctx.t.run((c) =>
    c.db.patch("eventTypes", shop.fabTypeId, { visibility: "private" }),
  );
  const staffPrivate = await ctx.tMaker.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "service_job",
      eventTypeId: shop.fabTypeId,
      title: "Staff private",
      description: "x",
      lines: [baseLine(12)],
    },
  );
  expect(staffPrivate.totalCents).toBe(45_000);
  await ctx.t.run((c) =>
    c.db.patch("eventTypes", shop.fabTypeId, { visibility: "public" }),
  );
  await expect(
    create(ctx.tHarley, {
      eventTypeId: otherEventTypeId,
      lines: [baseLine(11)],
    }),
  ).rejects.toThrow(/Event type not found in this organization/);

  // Occurrence validations.
  const { occurrenceId: otherOcc } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: otherOrg,
      eventTypeId: otherEventTypeId,
      startsAt: start + 30 * HOUR,
      endsAt: start + 31 * HOUR,
    },
  );
  await expect(
    create(ctx.tHarley, {
      eventTypeId: shop.fabTypeId,
      occurrenceId: otherOcc,
      lines: [
        baseLine(30, {
          startsAt: start + 30 * HOUR,
          endsAt: start + 31 * HOUR,
        }),
      ],
    }),
  ).rejects.toThrow(/Occurrence not found in this organization/);
  const { occurrenceId: flatOcc } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: start + 26 * HOUR,
      endsAt: start + 27 * HOUR,
    },
  );
  await expect(
    create(ctx.tHarley, {
      kind: "service_job",
      occurrenceId: flatOcc,
      lines: [
        baseLine(26, {
          startsAt: start + 26 * HOUR,
          endsAt: start + 27 * HOUR,
        }),
      ],
    }),
  ).rejects.toThrow(/occurrenceId is only valid for event bookings/);
  await expect(
    create(ctx.tHarley, {
      kind: "event",
      eventTypeId: shop.fabTypeId,
      occurrenceId: flatOcc,
      lines: [
        baseLine(26, {
          itemId: "fab",
          startsAt: start + 26 * HOUR,
          endsAt: start + 27 * HOUR,
        }),
      ],
    }),
  ).rejects.toThrow(/Occurrence does not belong to the given event type/);
  // Existing flat occurrence window mismatch/success and ready registration.
  await expect(
    create(ctx.tHarley, {
      kind: "event",
      eventTypeId: shop.flatTypeId,
      occurrenceId: flatOcc,
      lines: [
        baseLine(26, {
          itemId: "ticket",
          startsAt: start + 26 * HOUR,
          endsAt: start + 28 * HOUR,
        }),
      ],
    }),
  ).rejects.toThrow(/must match the occurrence window/);
  const occurrenceBooking = await create(ctx.tHarley, {
    kind: "event",
    eventTypeId: shop.flatTypeId,
    occurrenceId: flatOcc,
    lines: [
      baseLine(26, {
        itemId: "ticket",
        startsAt: start + 26 * HOUR,
        endsAt: start + 27 * HOUR,
      }),
    ],
  });
  expect(occurrenceBooking.registrationStatus).toBe("registered");
  // Occurrence event-type guards via archived/unavailable/moderated/private.
  for (const [patch, regex] of [
    [{ status: "archived" as const }, /archived/],
    [{ availability: "unavailable" as const }, /unavailable/],
    [{ moderationStatus: "flagged" as const }, /not available/],
  ] as const) {
    await ctx.t.run((c) => c.db.patch("eventTypes", shop.flatTypeId, patch));
    await expect(
      create(ctx.tHarley, {
        kind: "event",
        eventTypeId: shop.flatTypeId,
        occurrenceId: flatOcc,
        lines: [
          baseLine(26, {
            itemId: "ticket",
            startsAt: start + 26 * HOUR,
            endsAt: start + 27 * HOUR,
          }),
        ],
      }),
    ).rejects.toThrow(regex);
    await ctx.t.run((c) =>
      c.db.patch("eventTypes", shop.flatTypeId, {
        status: "active",
        availability: "available",
        moderationStatus: "clean",
        visibility: "public",
      }),
    );
  }
  await ctx.t.run((c) =>
    c.db.patch("eventTypes", shop.flatTypeId, { visibility: "private" }),
  );
  await expect(
    create(ctx.tHarley, {
      kind: "event",
      occurrenceId: flatOcc,
      lines: [
        baseLine(26, {
          itemId: "ticket",
          startsAt: start + 26 * HOUR,
          endsAt: start + 27 * HOUR,
        }),
      ],
    }),
  ).rejects.toThrow(/private/);
  await ctx.t.run((c) =>
    c.db.patch("eventTypes", shop.flatTypeId, { visibility: "public" }),
  );
  // Past / non-scheduled occurrences.
  const { occurrenceId: pastOcc } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: start + 28 * HOUR,
      endsAt: start + 29 * HOUR,
    },
  );
  await ctx.t.run((c) =>
    c.db.patch("occurrences", pastOcc, {
      startsAt: Date.now() - 2 * HOUR,
      endsAt: Date.now() - HOUR,
    }),
  );
  await expect(
    create(ctx.tHarley, {
      kind: "event",
      eventTypeId: shop.flatTypeId,
      occurrenceId: pastOcc,
      lines: [
        {
          itemId: "ticket",
          startsAt: Date.now() - 2 * HOUR,
          endsAt: Date.now() - HOUR,
        },
      ],
    }),
  ).rejects.toThrow(/already started/);
  const { occurrenceId: cancelledOcc } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: start + 32 * HOUR,
      endsAt: start + 33 * HOUR,
    },
  );
  await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
    occurrenceId: cancelledOcc,
  });
  await expect(
    create(ctx.tHarley, {
      kind: "event",
      eventTypeId: shop.flatTypeId,
      occurrenceId: cancelledOcc,
      lines: [
        baseLine(32, {
          itemId: "ticket",
          startsAt: start + 32 * HOUR,
          endsAt: start + 33 * HOUR,
        }),
      ],
    }),
  ).rejects.toThrow(/not open for registration/);
  // Occurrence eventType org mismatch (dangling pointer) fails closed.
  const { occurrenceId: orphanOcc } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: start + 34 * HOUR,
      endsAt: start + 35 * HOUR,
    },
  );
  await ctx.t.run((c) =>
    c.db.patch("occurrences", orphanOcc, {
      eventTypeId: otherEventTypeId,
    }),
  );
  await expect(
    create(ctx.tHarley, {
      kind: "event",
      occurrenceId: orphanOcc,
      lines: [
        baseLine(34, {
          itemId: "ticket",
          startsAt: start + 34 * HOUR,
          endsAt: start + 35 * HOUR,
        }),
      ],
    }),
  ).rejects.toThrow(/Event type not found/);

  // Participant/membership/suspension/role validation.
  await expect(
    shop.eve.t.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "service_job",
      eventTypeId: shop.fabTypeId,
      participantProfileId: shop.harleyId,
      title: "Member for other",
      description: "x",
      lines: [baseLine(13)],
    }),
  ).rejects.toThrow(/only staff can book for another participant/);
  const staffForEve = await shop.dana.t.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "service_job",
      eventTypeId: shop.fabTypeId,
      participantProfileId: shop.eve.id,
      title: "Staff for Eve",
      description: "x",
      lines: [baseLine(14)],
    },
  );
  expect(staffForEve.totalCents).toBe(45_000);
  const platformForEve = await shop.platformAdmin.t.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "service_job",
      eventTypeId: shop.fabTypeId,
      participantProfileId: shop.eve.id,
      title: "Platform admin for Eve",
      description: "x",
      lines: [baseLine(15)],
    },
  );
  expect(platformForEve.totalCents).toBe(45_000);
  const noMember = await createExtraUser(
    ctx,
    "t2-no-member",
    "No Membership",
    "delivered+t2nomember@resend.dev",
  );
  await expect(
    shop.dana.t.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "service_job",
      eventTypeId: shop.fabTypeId,
      participantProfileId: noMember.id,
      title: "No membership",
      description: "x",
      lines: [baseLine(16)],
    }),
  ).rejects.toThrow(/Participant is not an active member/);
  const inactiveMember = await createExtraUser(
    ctx,
    "t2-inactive-member",
    "Inactive Membership",
    "delivered+t2inactive@resend.dev",
  );
  await addMember(
    ctx,
    shop.organizationId,
    inactiveMember.id,
    "member",
    "suspended",
  );
  await expect(
    shop.dana.t.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "service_job",
      eventTypeId: shop.fabTypeId,
      participantProfileId: inactiveMember.id,
      title: "Inactive membership",
      description: "x",
      lines: [baseLine(17)],
    }),
  ).rejects.toThrow(/Participant is not an active member/);
  const suspendedMember = await createExtraUser(
    ctx,
    "t2-suspended-member",
    "Suspended Member",
    "delivered+t2suspendedmember@resend.dev",
  );
  await addMember(ctx, shop.organizationId, suspendedMember.id, "member");
  await ctx.t.run((c) =>
    c.db.patch("userProfile", suspendedMember.id, {
      accountStatus: "suspended",
    }),
  );
  await expect(
    shop.dana.t.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "service_job",
      eventTypeId: shop.fabTypeId,
      participantProfileId: suspendedMember.id,
      title: "Suspended participant",
      description: "x",
      lines: [baseLine(18)],
    }),
  ).rejects.toThrow(/Participant account is suspended/);
  await expect(
    suspendedMember.t.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "service_job",
      eventTypeId: shop.fabTypeId,
      title: "Suspended actor",
      description: "x",
      lines: [baseLine(18)],
    }),
  ).rejects.toThrow(/Account suspended/);
  const deletedProfile = await createExtraUser(
    ctx,
    "t2-deleted-participant",
    "Deleted Participant",
    "delivered+t2deletedparticipant@resend.dev",
  );
  await addMember(ctx, shop.organizationId, deletedProfile.id, "member");
  await ctx.t.run((c) => c.db.delete("userProfile", deletedProfile.id));
  await expect(
    shop.dana.t.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "service_job",
      eventTypeId: shop.fabTypeId,
      participantProfileId: deletedProfile.id,
      title: "Deleted participant",
      description: "x",
      lines: [baseLine(19)],
    }),
  ).rejects.toThrow(/Participant profile not found/);

  // Staff actor idempotency scoped by creator + clientRequestId.
  const idemStart = start + 36 * HOUR;
  const { occurrenceId: idemOcc } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: idemStart,
      endsAt: idemStart + HOUR,
    },
  );
  const idemArgs = {
    organizationId: shop.organizationId,
    kind: "event" as const,
    eventTypeId: shop.flatTypeId,
    occurrenceId: idemOcc,
    participantProfileId: shop.harleyId,
    title: "Idem booking",
    description: "x",
    lines: [
      { itemId: "ticket", startsAt: idemStart, endsAt: idemStart + HOUR },
    ],
    clientRequestId: "  T2-VAL-IDEM  ",
  };
  const firstIdem = await shop.dana.t.mutation(
    api.bookings.bookings.createBooking,
    idemArgs,
  );
  expect(firstIdem.registrationStatus).toBe("registered");
  expect(firstIdem.deduplicated).toBeUndefined();
  expect((await bookingDoc(ctx, firstIdem.bookingId)).createdByProfileId).toBe(
    shop.dana.id,
  );
  const replayIdem = await shop.dana.t.mutation(
    api.bookings.bookings.createBooking,
    {
      ...idemArgs,
      title: "Different title ignored on replay",
    },
  );
  expect(replayIdem).toMatchObject({
    bookingId: firstIdem.bookingId,
    totalCents: firstIdem.totalCents,
    registrationStatus: "registered",
    deduplicated: true,
  });
  await expect(
    ctx.tMaker.mutation(api.bookings.bookings.createBooking, {
      ...idemArgs,
      participantProfileId: shop.harleyId,
    }),
  ).rejects.toThrow(/already used by another booking/);
  await expect(
    ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      ...idemArgs,
      participantProfileId: shop.harleyId,
    }),
  ).rejects.toThrow(/already used by another booking/);
  // Legacy rows (no createdByProfileId) dedupe only for same participant.
  const legacyId = await insertBookingRow(ctx, {
    organizationId: shop.organizationId,
    participantProfileId: shop.harleyId,
    kind: "event",
    totalCents: 1234,
    clientRequestId: "T2-LEGACY-KEY",
  });
  const legacyReplay = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.flatTypeId,
      title: "Legacy replay",
      description: "x",
      lines: [baseLine(20, { itemId: "ticket" })],
      clientRequestId: "T2-LEGACY-KEY",
    },
  );
  expect(legacyReplay).toEqual({
    bookingId: legacyId,
    totalCents: 1234,
    registrationStatus: null,
    deduplicated: true,
  });
  await expect(
    shop.eve.t.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.flatTypeId,
      title: "Legacy hijack",
      description: "x",
      lines: [baseLine(20, { itemId: "ticket" })],
      clientRequestId: "T2-LEGACY-KEY",
    }),
  ).rejects.toThrow(/already used by another booking/);
  // Blank keys are ignored rather than deduping unrelated bookings.
  const blankKeyA = await create(ctx.tHarley, {
    eventTypeId: shop.fabTypeId,
    lines: [baseLine(21)],
    clientRequestId: "   ",
  });
  const blankKeyB = await create(ctx.tHarley, {
    eventTypeId: shop.fabTypeId,
    lines: [baseLine(22)],
    clientRequestId: "   ",
  });
  expect(blankKeyB.bookingId).not.toBe(blankKeyA.bookingId);
  await flushScheduledFunctions(ctx.t);
});

test("createBookingFromService validation parity: pricing/files/forms/occurrence/timestamps/roles/idempotency", async () => {
  const ctx = await setupUsers();
  const shop = await setupShop(ctx, "T2 Service Validation Lab");
  const start = nextMonday9am();
  // Rotate member actors because createServiceBooking is rate limited to
  // five fixed-window calls per user.
  const rotatingMemberProfiles = await ctx.t.run(async (c) => {
    const entries: Array<{ userId: string; name: string }> = [];
    for (let i = 0; i < 12; i++) {
      const userId = `t2-service-rotator-${i}`;
      const name = `Rotator ${i}`;
      const profileId = await c.db.insert("userProfile", {
        userId,
        name,
        email: `delivered+t2rotator${i}@resend.dev`,
        privileges: [],
        accountStatus: "active",
      });
      await c.db.insert("memberships", {
        organizationId: shop.organizationId,
        userProfileId: profileId,
        role: "member",
        status: "active",
      });
      entries.push({ userId, name });
    }
    return entries;
  });
  const rotatingActors: Array<Actor> = rotatingMemberProfiles.map((entry) =>
    ctx.t.withIdentity({ subject: entry.userId, name: entry.name }),
  );
  let rotatingActorIndex = 0;
  const nextMemberActor = (): Actor => {
    const actor = rotatingActors[rotatingActorIndex % rotatingActors.length];
    rotatingActorIndex++;
    if (!actor) throw new Error("rotating actor missing");
    return actor;
  };
  interface ServiceCreateArgs {
    eventTypeId: Id<"eventTypes">;
    name?: string;
    description?: string;
    notes?: string;
    fulfillmentMode?: "self-service" | "full-service";
    material?: "provide-own" | "buy-from-lab";
    materialIds?: Array<Id<"catalogMaterials">>;
    pricing?: string;
    fileIds?: Array<Id<"fileRecords">>;
    formResponses?: string | Record<string, unknown>;
    booking: { startTime: number; endTime: number; date?: number };
    occurrenceId?: Id<"occurrences">;
    clientRequestId?: string;
  }
  const createService = async (actor: Actor, args: ServiceCreateArgs) =>
    await actor.mutation(api.bookings.bookings.createBookingFromService, {
      ...args,
      organizationId: shop.organizationId,
      name: args.name ?? "Service booking",
      description: args.description ?? "x",
      notes: args.notes ?? "",
      fulfillmentMode: args.fulfillmentMode ?? "self-service",
      material: args.material ?? "provide-own",
      pricing: args.pricing ?? "",
    });
  const { occurrenceId: flatOccurrenceId } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: start,
      endsAt: start + HOUR,
    },
  );

  // Flat variant pricing, deduped files/materials, registration and claim.
  const imageFile = await insertCleanFile(ctx.t, shop.harleyId, "service.png", {
    organizationId: shop.organizationId,
  });
  const createdFlat = await createService(ctx.tHarley, {
    eventTypeId: shop.flatTypeId,
    name: "Flat Student",
    pricing: "Student",
    occurrenceId: flatOccurrenceId,
    material: "buy-from-lab",
    materialIds: [shop.materialId, shop.materialId],
    fileIds: [imageFile.fileId, imageFile.fileId],
    booking: { startTime: start, endTime: start + HOUR },
    clientRequestId: "T2-SVC-FLAT-1",
  });
  expect(createdFlat).toMatchObject({
    totalCents: 8000,
    registrationStatus: "registered",
  });
  const flatDoc = await bookingDoc(ctx, createdFlat.bookingId);
  expect(flatDoc).toMatchObject({
    kind: "event",
    occurrenceId: flatOccurrenceId,
    pricingVariant: "Student",
    totalCents: 8000,
    fulfillmentMode: "self-service",
    materialMode: "buy-from-lab",
    attachmentFileIds: [imageFile.fileId],
  });
  expect(
    (await ctx.t.run((c) => c.db.get("fileRecords", imageFile.fileId)))
      ?.claimedById,
  ).toBe(String(createdFlat.bookingId));
  const flatLines = await ctx.t.run(async (c) => ({
    lines: await c.db
      .query("bookingLines")
      .withIndex("by_booking", (q) => q.eq("bookingId", createdFlat.bookingId))
      .collect(),
    materials: await c.db.query("bookingMaterials").collect(),
  }));
  expect(flatLines.lines).toHaveLength(1);
  expect(flatLines.materials.filter((m) => m.quantityMilli === 0)).toHaveLength(
    1,
  );
  // Auto-matches a scheduled occurrence by start time when omitted.
  const autoMatched = await createService(shop.dana.t, {
    eventTypeId: shop.flatTypeId,
    pricing: "",
    booking: { startTime: start, endTime: start + HOUR },
  });
  expect(autoMatched.registrationStatus).toBe("registered");
  expect((await bookingDoc(ctx, autoMatched.bookingId)).occurrenceId).toBe(
    flatOccurrenceId,
  );

  // Form object responses validated/cleaned on registration form events.
  const { eventTypeId: formTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId: shop.organizationId,
      name: "T2 Form Service",
      slug: "t2-form-service",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      priceBookId: shop.flatBookId,
      formFields: [
        { key: "meal", label: "Meal", type: "text", required: true },
      ],
    },
  );
  const { occurrenceId: formOccurrenceId } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: formTypeId,
      startsAt: start + 2 * HOUR,
      endsAt: start + 3 * HOUR,
    },
  );
  const formBooking = await createService(ctx.tHarley, {
    eventTypeId: formTypeId,
    occurrenceId: formOccurrenceId,
    formResponses: { meal: "  veg  " },
    booking: { startTime: start + 2 * HOUR, endTime: start + 3 * HOUR },
  });
  expect(formBooking.totalCents).toBe(12_000);
  expect((await bookingDoc(ctx, formBooking.bookingId)).formResponses).toBe(
    JSON.stringify({ meal: "  veg  " }),
  );
  const formRegistration = await ctx.t.run(async (c) => {
    const rows = await c.db
      .query("registrations")
      .withIndex("by_occurrence_participant", (q) =>
        q
          .eq("occurrenceId", formOccurrenceId)
          .eq("participantProfileId", shop.harleyId),
      )
      .collect();
    return rows[0];
  });
  expect(formRegistration?.formResponses).toBe(JSON.stringify({ meal: "veg" }));
  await expect(
    createService(shop.eve.t, {
      eventTypeId: formTypeId,
      occurrenceId: formOccurrenceId,
      formResponses: {},
      booking: { startTime: start + 2 * HOUR, endTime: start + 3 * HOUR },
    }),
  ).rejects.toThrow(/Invalid registration form/);
  // Invalid JSON/type form strings fail in registration creation.
  const { occurrenceId: formErrorOccurrenceId } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: start + 45 * HOUR,
      endsAt: start + 46 * HOUR,
    },
  );
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.flatTypeId,
      occurrenceId: formErrorOccurrenceId,
      formResponses: "not json",
      booking: { startTime: start + 45 * HOUR, endTime: start + 46 * HOUR },
    }),
  ).rejects.toThrow(/formResponses must be valid JSON/);
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.flatTypeId,
      occurrenceId: formErrorOccurrenceId,
      formResponses: "[]",
      booking: { startTime: start + 45 * HOUR, endTime: start + 46 * HOUR },
    }),
  ).rejects.toThrow(/formResponses must be a JSON object/);

  // Time pricing: self-service setup 0 vs full-service setup fee, variants.
  const minuteSelf = await createService(ctx.tHarley, {
    eventTypeId: shop.fabTypeId,
    pricing: "MINUTE",
    fulfillmentMode: "self-service",
    booking: { startTime: start + 3 * HOUR, endTime: start + 4 * HOUR },
  });
  expect(minuteSelf.totalCents).toBe(60_000);
  const minuteFull = await createService(nextMemberActor(), {
    eventTypeId: shop.fabTypeId,
    pricing: "MINUTE",
    fulfillmentMode: "full-service",
    booking: { startTime: start + 4 * HOUR, endTime: start + 5 * HOUR },
  });
  expect(minuteFull.totalCents).toBe(60_500);
  const minuteSelfDoc = await bookingDoc(ctx, minuteSelf.bookingId);
  expect(minuteSelfDoc).toMatchObject({
    kind: "service_job",
    pricingVariant: "MINUTE",
    fulfillmentMode: "self-service",
  });

  // availableDays gates time pricing only; Tuesday rejected.
  await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
    organizationId: shop.organizationId,
    eventTypeId: shop.fabTypeId,
    availableDays: [1],
  });
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.fabTypeId,
      booking: { startTime: start + 24 * HOUR, endTime: start + 25 * HOUR },
    }),
  ).rejects.toThrow(/unavailable day/);
  await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
    organizationId: shop.organizationId,
    eventTypeId: shop.fabTypeId,
    availableDays: [],
  });

  // Overlap rules ignore cancelled/rejected bookings.
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.fabTypeId,
      booking: {
        startTime: start + 3.5 * HOUR,
        endTime: start + 4.5 * HOUR,
      },
    }),
  ).rejects.toThrow(/already booked/);
  await ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: minuteSelf.bookingId,
    to: "cancelled",
  });
  const reopened = await createService(nextMemberActor(), {
    eventTypeId: shop.fabTypeId,
    booking: {
      startTime: start + 3 * HOUR,
      endTime: start + 4 * HOUR,
    },
  });
  expect(reopened.totalCents).toBe(30_000);
  const rejectedTime = await createService(nextMemberActor(), {
    eventTypeId: shop.fabTypeId,
    booking: { startTime: start + 6 * HOUR, endTime: start + 7 * HOUR },
  });
  await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: rejectedTime.bookingId,
    to: "rejected",
  });
  const afterReject = await createService(nextMemberActor(), {
    eventTypeId: shop.fabTypeId,
    booking: {
      startTime: start + 6.5 * HOUR,
      endTime: start + 7.5 * HOUR,
    },
  });
  expect(afterReject.totalCents).toBe(30_000);

  // Timestamp validation and past/occurrenceId guards for time services.
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.fabTypeId,
      booking: { startTime: 1.5, endTime: start + 8 * HOUR },
    }),
  ).rejects.toThrow(/safe integers within Date range/);
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.fabTypeId,
      booking: {
        startTime: MAX_DATE_MS + 1,
        endTime: MAX_DATE_MS + HOUR,
      },
    }),
  ).rejects.toThrow(/safe integers within Date range/);
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.fabTypeId,
      booking: { startTime: start + 8 * HOUR, endTime: start + 8 * HOUR },
    }),
  ).rejects.toThrow(/End time must be after start time/);
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.fabTypeId,
      booking: {
        startTime: start + 8 * HOUR,
        endTime: start + 8 * HOUR + 32 * DAY,
      },
    }),
  ).rejects.toThrow(/31 days/);
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.fabTypeId,
      booking: {
        startTime: -MAX_DATE_MS,
        endTime: MAX_DATE_MS,
      },
    }),
  ).rejects.toThrow(/31 days/);
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.fabTypeId,
      booking: {
        startTime: Date.now() - 2 * HOUR,
        endTime: Date.now() - HOUR,
      },
    }),
  ).rejects.toThrow(/in the past/);
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.fabTypeId,
      occurrenceId: flatOccurrenceId,
      booking: { startTime: start + 8 * HOUR, endTime: start + 9 * HOUR },
    }),
  ).rejects.toThrow(/occurrenceId is only valid for event bookings/);

  // Flat occurrence validation.
  const { occurrenceId: fabOccurrenceId } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.fabTypeId,
      startsAt: start + 10 * HOUR,
      endsAt: start + 11 * HOUR,
    },
  );
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.flatTypeId,
      occurrenceId: fabOccurrenceId,
      booking: {
        startTime: start + 10 * HOUR,
        endTime: start + 11 * HOUR,
      },
    }),
  ).rejects.toThrow(/Occurrence not found for this event type/);
  const otherOrg = await createOrg(ctx, "T2 Service Other Org");
  const { eventTypeId: otherEventTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId: otherOrg,
      name: "Other Service Event",
      slug: "other-service-event",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
    },
  );
  const { occurrenceId: otherOccurrenceId } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: otherOrg,
      eventTypeId: otherEventTypeId,
      startsAt: start + 12 * HOUR,
      endsAt: start + 13 * HOUR,
    },
  );
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.flatTypeId,
      occurrenceId: otherOccurrenceId,
      booking: {
        startTime: start + 12 * HOUR,
        endTime: start + 13 * HOUR,
      },
    }),
  ).rejects.toThrow(/Occurrence not found for this event type/);
  const { occurrenceId: cancelOccurrenceId } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: start + 14 * HOUR,
      endsAt: start + 15 * HOUR,
    },
  );
  await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
    occurrenceId: cancelOccurrenceId,
  });
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.flatTypeId,
      occurrenceId: cancelOccurrenceId,
      booking: {
        startTime: start + 14 * HOUR,
        endTime: start + 15 * HOUR,
      },
    }),
  ).rejects.toThrow(/Occurrence is not open for registration/);
  const { occurrenceId: pastOccurrenceId } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: start + 16 * HOUR,
      endsAt: start + 17 * HOUR,
    },
  );
  const pastOccurrenceStart = Date.now() - 2 * HOUR;
  const pastOccurrenceEnd = Date.now() - HOUR;
  await ctx.t.run((c) =>
    c.db.patch("occurrences", pastOccurrenceId, {
      startsAt: pastOccurrenceStart,
      endsAt: pastOccurrenceEnd,
    }),
  );
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.flatTypeId,
      occurrenceId: pastOccurrenceId,
      booking: {
        startTime: pastOccurrenceStart,
        endTime: pastOccurrenceEnd,
      },
    }),
  ).rejects.toThrow(/Occurrence has already started/);
  const { occurrenceId: endMismatchOccurrenceId } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: start + 18 * HOUR,
      endsAt: start + 19 * HOUR,
    },
  );
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.flatTypeId,
      occurrenceId: endMismatchOccurrenceId,
      booking: {
        startTime: start + 18 * HOUR,
        endTime: start + 20 * HOUR,
      },
    }),
  ).rejects.toThrow(/does not match the scheduled occurrence end time/);
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.flatTypeId,
      booking: { startTime: start + 22 * HOUR, endTime: start + 23 * HOUR },
    }),
  ).rejects.toThrow(/No scheduled occurrence found/);

  // Files: allowed/duplicate, missing, MIME mismatch, moderation/owner claims.
  const pdfFile = await insertCleanFile(ctx.t, shop.harleyId, "spec.pdf", {
    organizationId: shop.organizationId,
    mimeType: "application/pdf",
  });
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.flatTypeId,
      occurrenceId: flatOccurrenceId,
      fileIds: [pdfFile.fileId],
      booking: { startTime: start, endTime: start + HOUR },
    }),
  ).rejects.toThrow(/not allowed for this service/);
  const pendingFile = await insertCleanFile(
    ctx.t,
    shop.harleyId,
    "pending.png",
    {
      organizationId: shop.organizationId,
      moderationStatus: "pending",
    },
  );
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.flatTypeId,
      occurrenceId: flatOccurrenceId,
      fileIds: [pendingFile.fileId],
      booking: { startTime: start, endTime: start + HOUR },
    }),
  ).rejects.toThrow(/moderation pending/);
  const deletedFile = await insertCleanFile(
    ctx.t,
    shop.harleyId,
    "deleted.png",
    {
      organizationId: shop.organizationId,
    },
  );
  await ctx.t.run((c) => c.db.delete("fileRecords", deletedFile.fileId));
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.flatTypeId,
      occurrenceId: flatOccurrenceId,
      fileIds: [deletedFile.fileId],
      booking: { startTime: start, endTime: start + HOUR },
    }),
  ).rejects.toThrow(/Uploaded file not found/);
  const otherUploaderFile = await insertCleanFile(
    ctx.t,
    shop.dana.id,
    "dana-upload.png",
    { organizationId: shop.organizationId },
  );
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.flatTypeId,
      occurrenceId: flatOccurrenceId,
      fileIds: [otherUploaderFile.fileId],
      booking: { startTime: start, endTime: start + HOUR },
    }),
  ).rejects.toThrow(/did not upload this file/);

  // Materials: wrong org rejected.
  const { materialId: otherOrgMaterial } = await ctx.tMaker.mutation(
    api.catalog.materials.createMaterial,
    {
      organizationId: otherOrg,
      name: "Other Service Material",
      category: "Filament",
      unit: "g",
      initialStockMilli: 1000,
      unitPriceCents: 100,
    },
  );
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.flatTypeId,
      occurrenceId: flatOccurrenceId,
      material: "buy-from-lab",
      materialIds: [otherOrgMaterial],
      booking: { startTime: start, endTime: start + HOUR },
    }),
  ).rejects.toThrow(/Material not found in this organization/);

  // Pricing/book failure modes.
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.freeTypeId,
      booking: { startTime: start + 26 * HOUR, endTime: start + 27 * HOUR },
    }),
  ).rejects.toThrow(/no price book configured/);
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.flatTypeId,
      pricing: "NOPE",
      booking: { startTime: start + 26 * HOUR, endTime: start + 27 * HOUR },
    }),
  ).rejects.toThrow(/Unknown price variant NOPE/);
  await ctx.t.run((c) =>
    c.db.patch("priceBooks", shop.flatBookId, { status: "archived" }),
  );
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.flatTypeId,
      booking: { startTime: start + 26 * HOUR, endTime: start + 27 * HOUR },
    }),
  ).rejects.toThrow(/Price book is archived/);
  await ctx.t.run((c) =>
    c.db.patch("priceBooks", shop.flatBookId, { status: "active" }),
  );
  const { priceBookId: emptyBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    {
      organizationId: shop.organizationId,
      name: "Empty Book",
      currency: "PHP",
    },
  );
  const { eventTypeId: emptyBookTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId: shop.organizationId,
      name: "Empty Book Event",
      slug: "empty-book-event",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      priceBookId: emptyBookId,
    },
  );
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: emptyBookTypeId,
      booking: { startTime: start + 26 * HOUR, endTime: start + 27 * HOUR },
    }),
  ).rejects.toThrow(/has no base price item/);
  const { priceBookId: hugeBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId: shop.organizationId, name: "Huge Book", currency: "PHP" },
  );
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId: shop.organizationId,
    priceBookId: hugeBookId,
    itemId: "huge",
    kind: "time",
    setupFeeCents: 0,
    timeRateCents: Number.MAX_SAFE_INTEGER,
    unitName: "minute",
  });
  const { eventTypeId: hugeTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId: shop.organizationId,
      name: "Huge Time Event",
      slug: "huge-time-event",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      priceBookId: hugeBookId,
    },
  );
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: hugeTypeId,
      booking: { startTime: start + 26 * HOUR, endTime: start + 28 * HOUR },
    }),
  ).rejects.toThrow(/Pricing failed/);

  // Event type guards + private staff access.
  for (const [patch, regex] of [
    [{ status: "archived" as const }, /archived/],
    [{ availability: "unavailable" as const }, /unavailable/],
    [{ moderationStatus: "flagged" as const }, /not available/],
  ] as const) {
    await ctx.t.run((c) => c.db.patch("eventTypes", shop.flatTypeId, patch));
    await expect(
      createService(nextMemberActor(), {
        eventTypeId: shop.flatTypeId,
        booking: { startTime: start + 26 * HOUR, endTime: start + 27 * HOUR },
      }),
    ).rejects.toThrow(regex);
    await ctx.t.run((c) =>
      c.db.patch("eventTypes", shop.flatTypeId, {
        status: "active",
        availability: "available",
        moderationStatus: "clean",
        visibility: "public",
      }),
    );
  }
  await ctx.t.run((c) =>
    c.db.patch("eventTypes", shop.flatTypeId, { visibility: "private" }),
  );
  await expect(
    createService(nextMemberActor(), {
      eventTypeId: shop.flatTypeId,
      booking: { startTime: start + 26 * HOUR, endTime: start + 27 * HOUR },
    }),
  ).rejects.toThrow(/private/);
  const { occurrenceId: privateOccurrenceId } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: start + 28 * HOUR,
      endsAt: start + 29 * HOUR,
    },
  );
  const privateStaff = await createService(ctx.tMaker, {
    eventTypeId: shop.flatTypeId,
    occurrenceId: privateOccurrenceId,
    booking: { startTime: start + 28 * HOUR, endTime: start + 29 * HOUR },
  });
  expect(privateStaff.totalCents).toBe(12_000);
  await ctx.t.run((c) =>
    c.db.patch("eventTypes", shop.flatTypeId, { visibility: "public" }),
  );

  // Suspended actor rejected by authz wrapper.
  const suspended = await createExtraUser(
    ctx,
    "t2-svc-suspended",
    "Suspended Service Actor",
    "delivered+t2svcsuspended@resend.dev",
  );
  await addMember(ctx, shop.organizationId, suspended.id, "member");
  await ctx.t.run((c) =>
    c.db.patch("userProfile", suspended.id, { accountStatus: "suspended" }),
  );
  await expect(
    createService(suspended.t, {
      eventTypeId: shop.flatTypeId,
      booking: { startTime: start + 30 * HOUR, endTime: start + 31 * HOUR },
    }),
  ).rejects.toThrow(/Account suspended/);

  // Staff actor idempotency scoped by creator + clientRequestId.
  const { occurrenceId: idemOccurrenceId } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: start + 40 * HOUR,
      endsAt: start + 41 * HOUR,
    },
  );
  const idemArgs = {
    eventTypeId: shop.flatTypeId,
    name: "Idem service",
    occurrenceId: idemOccurrenceId,
    booking: { startTime: start + 40 * HOUR, endTime: start + 41 * HOUR },
    clientRequestId: "  T2-SVC-IDEM  ",
  } satisfies ServiceCreateArgs;
  const idemFirst = await shop.dana.t.mutation(
    api.bookings.bookings.createBookingFromService,
    {
      ...idemArgs,
      organizationId: shop.organizationId,
      fulfillmentMode: "self-service",
      material: "provide-own",
      pricing: "",
      description: "x",
      notes: "",
    },
  );
  expect(idemFirst.registrationStatus).toBe("registered");
  expect((await bookingDoc(ctx, idemFirst.bookingId)).createdByProfileId).toBe(
    shop.dana.id,
  );
  const idemReplay = await shop.dana.t.mutation(
    api.bookings.bookings.createBookingFromService,
    {
      ...idemArgs,
      organizationId: shop.organizationId,
      fulfillmentMode: "self-service",
      material: "provide-own",
      pricing: "",
      description: "x",
      notes: "",
    },
  );
  expect(idemReplay).toMatchObject({
    bookingId: idemFirst.bookingId,
    totalCents: idemFirst.totalCents,
    registrationStatus: "registered",
    deduplicated: true,
  });
  await expect(
    ctx.tMaker.mutation(api.bookings.bookings.createBookingFromService, {
      ...idemArgs,
      organizationId: shop.organizationId,
      fulfillmentMode: "self-service",
      material: "provide-own",
      pricing: "",
      description: "x",
      notes: "",
    }),
  ).rejects.toThrow(/already used by another booking/);
  await flushScheduledFunctions(ctx.t);
});

test("queries: getBookingDetails privacy/aliases/joins/frozen kind/fallbacks + details mutation guards", async () => {
  const ctx = await setupUsers();
  const shop = await setupShop(ctx, "T2 Queries Details Lab");
  const start = nextMonday9am();
  const { resourceId } = await ctx.tMaker.mutation(
    api.catalog.resources.createResource,
    {
      organizationId: shop.organizationId,
      name: "Detail Room",
      category: "room",
      type: "space",
      description: "detail room",
      quantityTotal: 2,
    },
  );
  await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
    eventTypeId: shop.fabTypeId,
    resourceIds: [resourceId],
  });
  await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
    eventTypeId: shop.fabTypeId,
    materialIds: [shop.materialId],
  });
  const booking = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "service_job",
      eventTypeId: shop.fabTypeId,
      title: "  Detailed initial  ",
      description: "Initial description",
      notes: "initial notes",
      lines: [
        {
          itemId: "fab",
          startsAt: start,
          endsAt: start + HOUR,
          resourceId,
          materials: [{ materialId: shop.materialId, quantityMilli: 2000 }],
        },
      ],
    },
  );
  expect(booking.totalCents).toBe(45_400);
  expect((await bookingDoc(ctx, booking.bookingId)).title).toBe(
    "Detailed initial",
  );
  const attachment = await insertCleanFile(ctx.t, shop.harleyId, "detail.png", {
    organizationId: shop.organizationId,
  });
  const updatedDetails = await ctx.tHarley.mutation(
    api.bookings.bookings.updateBookingDetails,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      title: "  Detailed title  ",
      description: "Detailed description",
      notes: "Detailed notes",
      materialMode: "buy-from-lab",
      fulfillmentMode: "full-service",
      attachmentFileIds: [attachment.fileId],
    },
  );
  expect(updatedDetails).toBeNull();
  expect(
    (await ctx.t.run((c) => c.db.get("fileRecords", attachment.fileId)))
      ?.claimedById,
  ).toBe(String(booking.bookingId));
  // Empty patch is a no-op.
  expect(
    await ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
    }),
  ).toBeNull();

  // Payments + receipt legacy aliases and proof-file resolution privacy.
  const payment1 = await shop.dana.t.mutation(
    api.bookings.payments.recordPayment,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 2000,
      mode: "bank",
      reference: "T2-DETAIL-BANK",
    },
  );
  let participantView = await ctx.tHarley.query(
    api.bookings.queries.getBookingDetails,
    { organizationId: shop.organizationId, bookingId: booking.bookingId },
  );
  expect(participantView).toMatchObject({
    _id: booking.bookingId,
    bookingId: booking.bookingId,
    title: "Detailed title",
    name: "Detailed title",
    description: "Detailed description",
    notes: "Detailed notes",
    type: "FABRICATION",
    kind: "service_job",
    status: "pending",
    fulfillmentMode: "full-service",
    material: "buy-from-lab",
    pricing: "Default",
    totalCents: 45_400,
    totalPaidCents: 2000,
    occurrenceId: null,
    participantProfileId: shop.harleyId,
    assignedStaffProfileId: null,
    archivalDeadline: null,
    totalInvoice: {
      subtotalCents: 45_400,
      taxCents: 0,
      totalCents: 45_400,
      subtotal: 45_400,
      tax: 0,
      total: 45_400,
    },
    pricingSnapshot: {
      setupFeeCents: 15_000,
      timeCostCents: 30_000,
      materialCostCents: 400,
      totalCents: 45_400,
      durationMinutes: 60,
      rateCents: 30_000,
      unitName: "hour",
      setupFee: 15_000,
      timeCost: 30_000,
      materialCost: 400,
      total: 45_400,
      duration: 1,
      rate: 30_000,
    },
    client: {
      _id: shop.harleyId,
      name: "Harley",
      email: "delivered+harley@resend.dev",
    },
  });
  expect(participantView.requestedDate).toBeTypeOf("number");
  expect(participantView.createdAt).toBeTypeOf("number");
  expect(participantView.bookingStartTime).toBe(start);
  expect(participantView.bookingEndTime).toBe(start + HOUR);
  expect(participantView.eventType).toMatchObject({
    _id: shop.fabTypeId,
    name: "T2 Fabrication",
    slug: "t2-fabrication",
    status: "active",
    visibility: "public",
    registrationMode: "open",
  });
  expect(participantView.eventType?.priceBook?.items).toHaveLength(3);
  expect(participantView.service).toMatchObject({
    _id: shop.fabTypeId,
    name: "T2 Fabrication",
    status: "Available",
    resources: [resourceId],
    serviceCategory: {
      type: "FABRICATION",
      availableDays: [],
      materials: [shop.materialId],
      setupFeeCents: 15_000,
      timeRateCents: 30_000,
      unitName: "hour",
    },
  });
  expect(participantView.service?.serviceCategory).toMatchObject({
    variants: [
      { name: "UP", setupFeeCents: 10_000, timeRateCents: 20_000 },
      { name: "MINUTE", setupFeeCents: 500, timeRateCents: 1000 },
    ],
  });
  expect(participantView.lines).toHaveLength(1);
  expect(participantView.lines[0]).toMatchObject({
    itemId: "fab",
    quantity: 1,
    setupFeeCents: 15_000,
    timeCostCents: 30_000,
    materialCostCents: 400,
    lineTotalCents: 45_400,
    resourceId,
    resourceDetails: {
      _id: resourceId,
      name: "Detail Room",
      category: "room",
      type: "space",
      status: "available",
      description: "detail room",
    },
  });
  expect(participantView.lines[0]?.materials[0]).toMatchObject({
    materialId: shop.materialId,
    quantityMilli: 2000,
    unitPriceCents: 200,
    lineCostCents: 400,
  });
  expect(participantView.lines[0]?.materials[0]).not.toHaveProperty(
    "costPerUnitCents",
  );
  expect(participantView.resourceUsages).toHaveLength(1);
  expect(participantView.resourceUsages[0]).toMatchObject({
    _id: booking.bookingId ? participantView.lines[0]?._id : undefined,
    lineId: participantView.lines[0]?._id,
    bookingId: booking.bookingId,
    projectId: booking.bookingId,
    service: shop.fabTypeId,
    itemId: "fab",
    resource: resourceId,
    snapshot: { name: "T2 Fabrication", costAtTime: 45_400, unit: "hour" },
    pricingSnapshot: {
      duration: 1,
      rate: 30_000,
      timeCost: 30_000,
      materialCost: 400,
      setupFeePortion: 15_000,
      subtotal: 45_400,
      unitName: "hour",
      pricingVariant: "Default",
      durationMinutes: 60,
      rateCents: 30_000,
    },
  });
  const participantUsageMaterial =
    participantView.resourceUsages[0]?.materialsUsed[0];
  expect(participantUsageMaterial).toMatchObject({
    materialId: shop.materialId,
    quantityMilli: 2000,
    amountUsed: 2,
    lineCostCents: 400,
  });
  expect(participantUsageMaterial?.snapshot).not.toHaveProperty(
    "costPerUnitCents",
  );
  expect(participantView.files).toHaveLength(1);
  expect(participantView.files[0]).toMatchObject({
    fileId: attachment.fileId,
    originalName: "detail.png",
  });
  expect(participantView.resolvedFiles).toEqual(participantView.files);
  expect(participantView.payments).toHaveLength(1);
  expect(participantView.payments[0]).toMatchObject({
    _id: payment1.paymentId,
    kind: "payment",
    amountCents: 2000,
    status: "recorded",
  });
  expect(participantView.payments[0]).not.toHaveProperty("storageId");
  expect(participantView.receipt).toMatchObject({
    paymentId: payment1.paymentId,
    receiptString: "T2-DETAIL-BANK",
    paymentMode: "bank transfer",
    proofNote: "",
    proof: "",
    amountCents: 2000,
    status: "recorded",
    mode: "bank",
    reference: "T2-DETAIL-BANK",
  });

  const proofFile = await insertCleanFile(ctx.t, shop.harleyId, "receipt.png", {
    organizationId: shop.organizationId,
  });
  const payment2 = await shop.dana.t.mutation(
    api.bookings.payments.recordPayment,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 1000,
      mode: "other",
      reference: "T2-DETAIL-OTHER",
      proofNote: "second note",
      proofFileIds: [proofFile.fileId],
    },
  );
  participantView = await ctx.tHarley.query(
    api.bookings.queries.getBookingDetails,
    { organizationId: shop.organizationId, bookingId: booking.bookingId },
  );
  expect(participantView.totalPaidCents).toBe(3000);
  expect(participantView.payments.map((p) => p._id)).toEqual([
    payment1.paymentId,
    payment2.paymentId,
  ]);
  expect(participantView.receipt).toMatchObject({
    paymentId: payment2.paymentId,
    receiptString: "T2-DETAIL-OTHER",
    paymentMode: "others",
    proofNote: "second note",
    proof: "second note",
    amountCents: 1000,
    status: "recorded",
    mode: "other",
    reference: "T2-DETAIL-OTHER",
  });
  expect(participantView.receipt?.resolvedFiles).toHaveLength(1);
  expect(participantView.receipt?.proofFiles).toEqual(
    participantView.receipt?.resolvedFiles,
  );
  expect(participantView.receipt?.proofFiles[0]).not.toHaveProperty(
    "storageId",
  );
  await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
    fileId: proofFile.fileId,
    status: "flagged",
    categories: "violence",
  });
  participantView = await ctx.tHarley.query(
    api.bookings.queries.getBookingDetails,
    { organizationId: shop.organizationId, bookingId: booking.bookingId },
  );
  expect(participantView.receipt?.proofFiles).toEqual([]);
  expect(participantView.receipt?.resolvedFiles).toEqual([]);

  // Staff sees costs/email; unrelated member cannot read; assignment ids.
  await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
    organizationId: shop.organizationId,
    bookingId: booking.bookingId,
    staffProfileId: shop.dana.id,
  });
  const staffView = await shop.dana.t.query(
    api.bookings.queries.getBookingDetails,
    { organizationId: shop.organizationId, bookingId: booking.bookingId },
  );
  expect(staffView.lines[0]?.materials[0]).toMatchObject({
    costPerUnitCents: 100,
  });
  expect(staffView.resourceUsages[0]?.materialsUsed[0]?.snapshot).toMatchObject(
    {
      costPerUnitCents: 100,
    },
  );
  expect(staffView.client.email).toBe("delivered+harley@resend.dev");
  expect(staffView.assignedMaker).toMatchObject({
    _id: shop.dana.id,
    name: "Dana Staff",
  });
  await expect(
    shop.eve.t.query(api.bookings.queries.getBookingDetails, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
    }),
  ).rejects.toThrow(/not-owner-or-assignee/);
  expect(
    await shop.dana.t.query(api.bookings.queries.listAssignedBookingIds, {
      organizationId: shop.organizationId,
    }),
  ).toEqual([booking.bookingId]);
  expect(
    await ctx.tMaker.query(api.bookings.queries.listAssignedBookingIds, {
      organizationId: shop.organizationId,
    }),
  ).toEqual([]);
  expect(
    await shop.eve.t.query(api.bookings.queries.listAssignedBookingIds, {
      organizationId: shop.organizationId,
    }),
  ).toEqual([]);

  // Conversation locator: null before outbox, then created by booking.created.
  expect(
    await ctx.tHarley.query(api.bookings.queries.getBookingConversation, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
    }),
  ).toBeNull();
  await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
  const conversation = await ctx.tHarley.query(
    api.bookings.queries.getBookingConversation,
    { organizationId: shop.organizationId, bookingId: booking.bookingId },
  );
  expect(conversation).toEqual({
    conversationId: expect.any(String),
    threadId: expect.any(String),
  });
  const afterOutbox = await ctx.tHarley.query(
    api.bookings.queries.getBookingDetails,
    { organizationId: shop.organizationId, bookingId: booking.bookingId },
  );
  expect(afterOutbox.conversationId).toBe(conversation?.conversationId);
  expect(afterOutbox.threadId).toBe(conversation?.threadId);
  expect(afterOutbox.roomId).toBe(conversation?.conversationId);
  await expect(
    shop.eve.t.query(api.bookings.queries.getBookingConversation, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
    }),
  ).rejects.toThrow(/not-owner-or-assignee/);
  // Conversation without a thread returns null threadId.
  const threadlessBooking = await insertBookingRow(ctx, {
    organizationId: shop.organizationId,
    participantProfileId: shop.harleyId,
    kind: "event",
    totalCents: 0,
  });
  const threadlessConvoId = await ctx.t.run((c) =>
    c.db.insert("commsConversations", {
      organizationId: shop.organizationId,
      title: "Threadless",
      kind: "linked",
      visibility: "private",
      linkedType: "booking",
      linkedId: String(threadlessBooking),
      archived: false,
    }),
  );
  expect(
    await ctx.tHarley.query(api.bookings.queries.getBookingConversation, {
      organizationId: shop.organizationId,
      bookingId: threadlessBooking,
    }),
  ).toEqual({ conversationId: threadlessConvoId, threadId: null });

  // Frozen line kind survives live price item kind mutation; legacy
  // kind-less lines fall back to selected price row / booking kind.
  const { priceBookId: singleBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    {
      organizationId: shop.organizationId,
      name: "T2 Single Book",
      currency: "PHP",
    },
  );
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId: shop.organizationId,
    priceBookId: singleBookId,
    itemId: "single",
    kind: "time",
    setupFeeCents: 1000,
    timeRateCents: 6000,
    unitName: "hour",
  });
  const { eventTypeId: singleTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId: shop.organizationId,
      name: "T2 Single Service",
      slug: "t2-single-service",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      priceBookId: singleBookId,
    },
  );
  const singleBooking = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "service_job",
      eventTypeId: singleTypeId,
      title: "Single frozen",
      description: "x",
      lines: [
        {
          itemId: "single",
          startsAt: start + 2 * HOUR,
          endsAt: start + 3 * HOUR,
        },
      ],
    },
  );
  const singleLine = await ctx.t.run((c) =>
    c.db
      .query("bookingLines")
      .withIndex("by_booking", (q) =>
        q.eq("bookingId", singleBooking.bookingId),
      )
      .first(),
  );
  if (!singleLine) throw new Error("single line missing");
  const singleItem = await ctx.t.run(async (c) => {
    const rows = await c.db
      .query("priceItems")
      .withIndex("by_book", (q) => q.eq("priceBookId", singleBookId))
      .collect();
    return rows[0];
  });
  if (!singleItem) throw new Error("single item missing");
  let singleView = await ctx.tHarley.query(
    api.bookings.queries.getBookingDetails,
    { organizationId: shop.organizationId, bookingId: singleBooking.bookingId },
  );
  expect(singleView).toMatchObject({
    type: "FABRICATION",
    lines: [{ rateCents: 6000, unitName: "hour" }],
  });
  await ctx.tMaker.mutation(api.catalog.priceBooks.updatePriceItem, {
    organizationId: shop.organizationId,
    priceItemId: singleItem._id,
    kind: "flat",
    amountCents: 100,
  });
  singleView = await ctx.tHarley.query(api.bookings.queries.getBookingDetails, {
    organizationId: shop.organizationId,
    bookingId: singleBooking.bookingId,
  });
  expect(singleView).toMatchObject({
    type: "FABRICATION",
    lines: [{ rateCents: 6000, unitName: "hour" }],
  });
  await ctx.t.run((c) =>
    c.db.patch("bookingLines", singleLine._id, { kind: undefined }),
  );
  singleView = await ctx.tHarley.query(api.bookings.queries.getBookingDetails, {
    organizationId: shop.organizationId,
    bookingId: singleBooking.bookingId,
  });
  expect(singleView.type).toBe("WORKSHOP");

  const variantFallbackBooking = await insertBookingRow(ctx, {
    organizationId: shop.organizationId,
    participantProfileId: shop.harleyId,
    kind: "event",
    eventTypeId: shop.fabTypeId,
    totalCents: 0,
  });
  await insertLineRow(ctx, {
    organizationId: shop.organizationId,
    bookingId: variantFallbackBooking,
    startsAt: start + 4 * HOUR,
    endsAt: start + 5 * HOUR,
    itemId: "fab",
    variantName: "MINUTE",
    kind: undefined,
  });
  const variantView = await ctx.tHarley.query(
    api.bookings.queries.getBookingDetails,
    {
      organizationId: shop.organizationId,
      bookingId: variantFallbackBooking,
    },
  );
  expect(variantView.type).toBe("FABRICATION");
  expect(variantView.lines[0]?.variantName).toBe("MINUTE");

  const freeEvent = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.freeTypeId,
      title: "Free event details",
      description: "x",
      lines: [],
    },
  );
  const freeEventView = await ctx.tHarley.query(
    api.bookings.queries.getBookingDetails,
    { organizationId: shop.organizationId, bookingId: freeEvent.bookingId },
  );
  expect(freeEventView).toMatchObject({
    type: "WORKSHOP",
    service: {
      status: "Available",
      serviceCategory: {
        type: "WORKSHOP",
        amountCents: 0,
        variants: [],
      },
    },
    eventType: { priceBook: null },
  });
  const freeService = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "service_job",
      eventTypeId: shop.freeTypeId,
      title: "Free service details",
      description: "x",
      lines: [],
    },
  );
  const freeServiceView = await ctx.tHarley.query(
    api.bookings.queries.getBookingDetails,
    { organizationId: shop.organizationId, bookingId: freeService.bookingId },
  );
  expect(freeServiceView).toMatchObject({
    type: "FABRICATION",
    service: {
      serviceCategory: {
        type: "FABRICATION",
        setupFeeCents: 0,
        timeRateCents: 0,
        unitName: "hour",
        variants: [],
      },
    },
  });
  const noTypeBooking = await insertBookingRow(ctx, {
    organizationId: shop.organizationId,
    participantProfileId: shop.harleyId,
    kind: "resource_booking",
    totalCents: 0,
  });
  await insertLineRow(ctx, {
    organizationId: shop.organizationId,
    bookingId: noTypeBooking,
    startsAt: start + 6 * HOUR,
    endsAt: start + 7 * HOUR,
    unitName: "hour",
    rateCents: 1000,
    kind: undefined,
  });
  const noTypeView = await ctx.tHarley.query(
    api.bookings.queries.getBookingDetails,
    { organizationId: shop.organizationId, bookingId: noTypeBooking },
  );
  expect(noTypeView).toMatchObject({
    type: "FABRICATION",
    eventType: null,
    service: null,
    eventTypeId: null,
  });

  // Loaded price-book failure falls back instead of failing detail reads.
  const flatBooking = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.flatTypeId,
      title: "Flat details fallback",
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: start + 8 * HOUR,
          endsAt: start + 9 * HOUR,
        },
      ],
    },
  );
  await ctx.t.run((c) =>
    c.db.patch("priceBooks", shop.flatBookId, { currency: "bad" }),
  );
  const fallbackView = await ctx.tHarley.query(
    api.bookings.queries.getBookingDetails,
    { organizationId: shop.organizationId, bookingId: flatBooking.bookingId },
  );
  expect(fallbackView.type).toBe("WORKSHOP");
  expect(fallbackView.eventType?.priceBook).toBeNull();
  expect(fallbackView.service?.serviceCategory).toMatchObject({
    type: "WORKSHOP",
    amountCents: 12_000,
  });
  await ctx.t.run((c) =>
    c.db.patch("priceBooks", shop.flatBookId, { currency: "PHP" }),
  );
  // Unavailable/archived event type surfaces service status Unavailable.
  await ctx.t.run((c) =>
    c.db.patch("eventTypes", shop.flatTypeId, { availability: "unavailable" }),
  );
  let unavailableView = await ctx.tHarley.query(
    api.bookings.queries.getBookingDetails,
    { organizationId: shop.organizationId, bookingId: flatBooking.bookingId },
  );
  expect(unavailableView.service?.status).toBe("Unavailable");
  await ctx.t.run((c) =>
    c.db.patch("eventTypes", shop.flatTypeId, {
      availability: "available",
      status: "archived",
    }),
  );
  unavailableView = await ctx.tHarley.query(
    api.bookings.queries.getBookingDetails,
    { organizationId: shop.organizationId, bookingId: flatBooking.bookingId },
  );
  expect(unavailableView.service?.status).toBe("Unavailable");
  await ctx.t.run((c) =>
    c.db.patch("eventTypes", shop.flatTypeId, { status: "active" }),
  );

  // updateBookingDetails mutations: role/terminal/form/file guards.
  await expect(
    shop.eve.t.mutation(api.bookings.bookings.updateBookingDetails, {
      organizationId: shop.organizationId,
      bookingId: flatBooking.bookingId,
      title: "Member edit",
    }),
  ).rejects.toThrow(/Forbidden: insufficient-role/);
  const { eventTypeId: formTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId: shop.organizationId,
      name: "T2 Details Form Event",
      slug: "t2-details-form-event",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      priceBookId: shop.flatBookId,
      fileTypes: ["Images"],
      formFields: [
        { key: "meal", label: "Meal", type: "text", required: true },
      ],
    },
  );
  const formBooking = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: formTypeId,
      title: "Details form booking",
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: start + 10 * HOUR,
          endsAt: start + 11 * HOUR,
        },
      ],
    },
  );
  await expect(
    ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
      organizationId: shop.organizationId,
      bookingId: formBooking.bookingId,
      formResponses: "not json",
    }),
  ).rejects.toThrow(/formResponses must be valid JSON/);
  await expect(
    ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
      organizationId: shop.organizationId,
      bookingId: formBooking.bookingId,
      formResponses: "[]",
    }),
  ).rejects.toThrow(/formResponses must be a JSON object/);
  await expect(
    ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
      organizationId: shop.organizationId,
      bookingId: formBooking.bookingId,
      formResponses: "{}",
    }),
  ).rejects.toThrow(/Invalid registration form/);
  await ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
    organizationId: shop.organizationId,
    bookingId: formBooking.bookingId,
    formResponses: JSON.stringify({ meal: "  dinner  " }),
  });
  expect((await bookingDoc(ctx, formBooking.bookingId)).formResponses).toBe(
    JSON.stringify({ meal: "dinner" }),
  );
  // Participant edits are pending-only; closed statuses reject everyone.
  await ctx.t.run((c) =>
    c.db.patch("bookings", formBooking.bookingId, { status: "approved" }),
  );
  await expect(
    ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
      organizationId: shop.organizationId,
      bookingId: formBooking.bookingId,
      title: "Approved member edit",
    }),
  ).rejects.toThrow(/Participants can only edit bookings while pending/);
  for (const status of ["claimed", "cancelled", "rejected"] as const) {
    await ctx.t.run((c) =>
      c.db.patch("bookings", formBooking.bookingId, { status }),
    );
    await expect(
      shop.dana.t.mutation(api.bookings.bookings.updateBookingDetails, {
        organizationId: shop.organizationId,
        bookingId: formBooking.bookingId,
        title: "Closed edit",
      }),
    ).rejects.toThrow(/Booking is closed/);
  }
  // Attachment validation: missing file and disallowed MIME.
  const missingFile = await insertCleanFile(
    ctx.t,
    shop.harleyId,
    "missing.png",
    { organizationId: shop.organizationId },
  );
  await ctx.t.run((c) => c.db.delete("fileRecords", missingFile.fileId));
  await ctx.t.run((c) =>
    c.db.patch("bookings", formBooking.bookingId, { status: "pending" }),
  );
  await expect(
    ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
      organizationId: shop.organizationId,
      bookingId: formBooking.bookingId,
      attachmentFileIds: [missingFile.fileId],
    }),
  ).rejects.toThrow(/Uploaded file not found/);
  const pdfAttachment = await insertCleanFile(
    ctx.t,
    shop.harleyId,
    "details.pdf",
    { organizationId: shop.organizationId, mimeType: "application/pdf" },
  );
  await expect(
    ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
      organizationId: shop.organizationId,
      bookingId: formBooking.bookingId,
      attachmentFileIds: [pdfAttachment.fileId],
    }),
  ).rejects.toThrow(/not allowed for this service/);
  // Valid attachment claim, replacement release, and empty-list release.
  const attachA = await insertCleanFile(ctx.t, shop.harleyId, "attachA.png", {
    organizationId: shop.organizationId,
  });
  const attachB = await insertCleanFile(ctx.t, shop.harleyId, "attachB.png", {
    organizationId: shop.organizationId,
  });
  await ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
    organizationId: shop.organizationId,
    bookingId: formBooking.bookingId,
    attachmentFileIds: [attachA.fileId],
  });
  expect(
    (await ctx.t.run((c) => c.db.get("fileRecords", attachA.fileId)))?.status,
  ).toBe("claimed");
  await ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
    organizationId: shop.organizationId,
    bookingId: formBooking.bookingId,
    attachmentFileIds: [attachB.fileId],
  });
  expect(
    (await ctx.t.run((c) => c.db.get("fileRecords", attachA.fileId)))?.status,
  ).toBe("pending");
  expect(
    (await ctx.t.run((c) => c.db.get("fileRecords", attachB.fileId)))?.status,
  ).toBe("claimed");
  await ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
    organizationId: shop.organizationId,
    bookingId: formBooking.bookingId,
    attachmentFileIds: [],
  });
  expect(
    (await ctx.t.run((c) => c.db.get("fileRecords", attachB.fileId)))?.status,
  ).toBe("pending");
  // Event type from another org is ignored as invalid metadata (no form
  // validation/MIME restriction path).
  const otherOrg = await createOrg(ctx, "T2 Details Other Org");
  const { eventTypeId: foreignTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId: otherOrg,
      name: "Foreign Type",
      slug: "foreign-type",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
    },
  );
  const foreignBooking = await insertBookingRow(ctx, {
    organizationId: shop.organizationId,
    participantProfileId: shop.harleyId,
    kind: "event",
    eventTypeId: foreignTypeId,
    totalCents: 0,
  });
  await ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
    organizationId: shop.organizationId,
    bookingId: foreignBooking,
    formResponses: "not json allowed without valid form fields",
  });
  expect((await bookingDoc(ctx, foreignBooking)).formResponses).toBe(
    "not json allowed without valid form fields",
  );
  await flushScheduledFunctions(ctx.t);
});

test("queries/availability: listBookings privacy+moderation strip, getBookedTimeSlots filters/dedupe/org/date", async () => {
  const ctx = await setupUsers();
  const shop = await setupShop(ctx, "T2 Availability Query Lab");
  const start = nextMonday9am();

  // listBookings: participant privacy, moderation stripping, staff view.
  const h1 = await insertBookingRow(ctx, {
    organizationId: shop.organizationId,
    participantProfileId: shop.harleyId,
    status: "pending",
    title: "H1 pending",
    moderationStatus: "pending",
    moderationCategory: "spam",
  });
  await new Promise((resolve) => setTimeout(resolve, 2));
  const h2 = await insertBookingRow(ctx, {
    organizationId: shop.organizationId,
    participantProfileId: shop.harleyId,
    status: "approved",
    title: "H2 approved",
  });
  const e1 = await insertBookingRow(ctx, {
    organizationId: shop.organizationId,
    participantProfileId: shop.eve.id,
    status: "pending",
    title: "E1 pending",
    moderationStatus: "flagged",
    moderationCategory: "abuse",
  });
  const d1 = await insertBookingRow(ctx, {
    organizationId: shop.organizationId,
    participantProfileId: shop.dana.id,
    status: "cancelled",
    title: "D1 cancelled",
  });
  const harleyList = await ctx.tHarley.query(
    api.bookings.bookings.listBookings,
    { organizationId: shop.organizationId },
  );
  expect(harleyList.map((b) => b._id).sort()).toEqual([h1, h2].sort());
  expect(harleyList.map((b) => b._id)[0]).toBe(h2);
  const h1View = harleyList.find((b) => b._id === h1);
  expect(h1View).not.toHaveProperty("moderationStatus");
  expect(h1View).not.toHaveProperty("moderationCategory");
  expect(h1View).not.toHaveProperty("moderationTaskId");
  expect(
    await ctx.tHarley.query(api.bookings.bookings.listBookings, {
      organizationId: shop.organizationId,
      status: "pending",
    }),
  ).toEqual([expect.objectContaining({ _id: h1 })]);
  expect(
    await ctx.tHarley.query(api.bookings.bookings.listBookings, {
      organizationId: shop.organizationId,
      status: "Approved",
    }),
  ).toEqual([]);
  expect(
    await ctx.tHarley.query(api.bookings.bookings.listBookings, {
      organizationId: shop.organizationId,
      status: "does-not-exist",
    }),
  ).toEqual([]);
  const staffList = await ctx.tMaker.query(api.bookings.bookings.listBookings, {
    organizationId: shop.organizationId,
  });
  expect(staffList.map((b) => b._id)).toEqual(
    expect.arrayContaining([h1, h2, e1, d1]),
  );
  expect(staffList.find((b) => b._id === h1)?.moderationStatus).toBe("pending");
  expect(
    await ctx.tMaker.query(api.bookings.bookings.listBookings, {
      organizationId: shop.organizationId,
      status: "cancelled",
    }),
  ).toEqual([expect.objectContaining({ _id: d1 })]);
  expect(
    await ctx.tMaker.query(api.bookings.bookings.listBookings, {
      organizationId: shop.organizationId,
      status: "Approved",
    }),
  ).toEqual([]);
  const eveView = await shop.eve.t.query(api.bookings.bookings.listBookings, {
    organizationId: shop.organizationId,
  });
  expect(eveView).toHaveLength(1);
  expect(eveView[0]).toMatchObject({ _id: e1 });
  expect(eveView[0]).not.toHaveProperty("moderationStatus");

  // Availability fixtures: resources, bookings/lines, occurrences.
  const { resourceId: resA } = await ctx.tMaker.mutation(
    api.catalog.resources.createResource,
    {
      organizationId: shop.organizationId,
      name: "Avail A",
      category: "room",
      type: "space",
      description: "a",
      quantityTotal: 1,
    },
  );
  const { resourceId: resB } = await ctx.tMaker.mutation(
    api.catalog.resources.createResource,
    {
      organizationId: shop.organizationId,
      name: "Avail B",
      category: "room",
      type: "space",
      description: "b",
      quantityTotal: 1,
    },
  );
  const addBookingLine = async (input: {
    bookingModeration?: Doc<"bookings">["moderationStatus"];
    bookingStatus?: Doc<"bookings">["status"];
    eventTypeId?: Id<"eventTypes">;
    lineStart: number;
    lineEnd?: number;
    resourceId?: Id<"catalogResources">;
    orgId?: Id<"organizations">;
    participant?: Id<"userProfile">;
  }): Promise<{
    bookingId: Id<"bookings">;
    lineId: Id<"bookingLines">;
  }> => {
    const orgId = input.orgId ?? shop.organizationId;
    const bookingId = await insertBookingRow(ctx, {
      organizationId: orgId,
      participantProfileId: input.participant ?? shop.harleyId,
      kind: "event",
      status: input.bookingStatus ?? "pending",
      eventTypeId: input.eventTypeId ?? shop.flatTypeId,
      moderationStatus: input.bookingModeration ?? "clean",
      totalCents: 0,
    });
    const lineId = await insertLineRow(ctx, {
      organizationId: orgId,
      bookingId,
      startsAt: input.lineStart,
      endsAt: input.lineEnd ?? input.lineStart + HOUR,
      resourceId: input.resourceId,
      itemId: "ticket",
      description: "avail line",
    });
    return { bookingId, lineId };
  };
  const visibleLine = await addBookingLine({
    bookingModeration: "clean",
    lineStart: start + 1 * HOUR,
    resourceId: resA,
  });
  const cleanLine = await addBookingLine({
    bookingModeration: "clean",
    lineStart: start + 2 * HOUR,
  });
  await addBookingLine({
    bookingModeration: "pending",
    lineStart: start + 3 * HOUR,
  });
  await addBookingLine({
    bookingModeration: "flagged",
    lineStart: start + 4 * HOUR,
  });
  await addBookingLine({
    bookingModeration: "failed",
    lineStart: start + 5 * HOUR,
  });
  await addBookingLine({
    bookingStatus: "cancelled",
    lineStart: start + 6 * HOUR,
  });
  await addBookingLine({
    bookingStatus: "rejected",
    lineStart: start + 7 * HOUR,
  });
  await addBookingLine({
    bookingStatus: "completed",
    lineStart: start + 8 * HOUR,
  });
  await addBookingLine({
    eventTypeId: shop.fabTypeId,
    lineStart: start + 9 * HOUR,
  });
  const orphan = await addBookingLine({
    lineStart: start + 9 * HOUR + 30 * 60_000,
  });
  await ctx.t.run((c) => c.db.delete("bookings", orphan.bookingId));
  const otherOrg = await createOrg(ctx, "T2 Availability Other Org");
  const { eventTypeId: foreignTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId: otherOrg,
      name: "Foreign Avail Type",
      slug: "foreign-avail-type",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
    },
  );
  await addBookingLine({
    orgId: otherOrg,
    eventTypeId: foreignTypeId,
    lineStart: start + 10 * HOUR,
    participant: shop.dana.id,
  });
  const resBLine = await addBookingLine({
    lineStart: start + 10 * HOUR,
    resourceId: resB,
  });
  // Dedupe lines with identical window, and bookingLine vs occurrence.
  const duplicateA = await addBookingLine({ lineStart: start + 11 * HOUR });
  const duplicateB = await addBookingLine({ lineStart: start + 11 * HOUR });
  const dedupeLine = await addBookingLine({ lineStart: start + 12 * HOUR });

  const { occurrenceId: occA } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: start + 12 * HOUR,
      endsAt: start + 13 * HOUR,
      resourceIds: [resA],
    },
  );
  const { occurrenceId: occCancelled } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: start + 13 * HOUR,
      endsAt: start + 14 * HOUR,
    },
  );
  await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
    occurrenceId: occCancelled,
  });
  const { occurrenceId: occCompleted } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: start + 13.5 * HOUR,
      endsAt: start + 14.5 * HOUR,
    },
  );
  await ctx.tMaker.mutation(api.events.occurrences.completeOccurrence, {
    occurrenceId: occCompleted,
  });
  const { occurrenceId: occOtherType } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.fabTypeId,
      startsAt: start + 14 * HOUR,
      endsAt: start + 15 * HOUR,
    },
  );

  const slots = await ctx.t.query(
    api.bookings.availability.getBookedTimeSlots,
    {
      orgSlug: shop.slug,
      eventTypeId: shop.flatTypeId,
      date: start,
    },
  );
  const slotKeys = slots.map((s) => `${s.startTime}:${s.endTime}:${s.source}`);
  expect(slotKeys).toContain(`${start + HOUR}:${start + 2 * HOUR}:bookingLine`);
  expect(slotKeys).toContain(
    `${start + 2 * HOUR}:${start + 3 * HOUR}:bookingLine`,
  );
  expect(slotKeys).toContain(
    `${start + 8 * HOUR}:${start + 9 * HOUR}:bookingLine`,
  );
  expect(slotKeys).not.toContain(
    `${start + 3 * HOUR}:${start + 4 * HOUR}:bookingLine`,
  );
  expect(slotKeys).not.toContain(
    `${start + 4 * HOUR}:${start + 5 * HOUR}:bookingLine`,
  );
  expect(slotKeys).not.toContain(
    `${start + 5 * HOUR}:${start + 6 * HOUR}:bookingLine`,
  );
  expect(slotKeys).not.toContain(
    `${start + 6 * HOUR}:${start + 7 * HOUR}:bookingLine`,
  );
  expect(slotKeys).not.toContain(
    `${start + 7 * HOUR}:${start + 8 * HOUR}:bookingLine`,
  );
  expect(slots.some((s) => s.usageId === orphan.lineId)).toBe(false);
  expect(
    slots.some(
      (s) => s.startTime === start + 9 * HOUR && s.source === "bookingLine",
    ),
  ).toBe(false);
  expect(
    slots.some(
      (s) => s.startTime === start + 10 * HOUR && s.usageId === resBLine.lineId,
    ),
  ).toBe(true);
  // Duplicate windows collapse to one opaque slot; bookingLine wins over
  // occurrence when both cover the same window without resource filtering.
  const duplicateSlots = slots.filter(
    (s) => s.startTime === start + 11 * HOUR && s.endTime === start + 12 * HOUR,
  );
  expect(duplicateSlots).toHaveLength(1);
  expect([duplicateA.lineId, duplicateB.lineId]).toContain(
    duplicateSlots[0]?.usageId,
  );
  const dedupeWindowSlots = slots.filter(
    (s) => s.startTime === start + 12 * HOUR && s.endTime === start + 13 * HOUR,
  );
  expect(dedupeWindowSlots).toHaveLength(1);
  expect(dedupeWindowSlots[0]).toMatchObject({
    usageId: dedupeLine.lineId,
    source: "bookingLine",
  });
  expect(slots.some((s) => s.usageId === occA)).toBe(false);
  expect(slots.some((s) => s.usageId === occCancelled)).toBe(false);
  expect(slots.some((s) => s.usageId === occCompleted)).toBe(false);
  expect(slots.some((s) => s.usageId === occOtherType)).toBe(false);
  // Deterministic sort order across all slots.
  const sortedCopy = [...slots].sort(
    (a, b) =>
      a.startTime - b.startTime ||
      a.endTime - b.endTime ||
      a.source.localeCompare(b.source) ||
      a.usageId.localeCompare(b.usageId),
  );
  expect(slots).toEqual(sortedCopy);

  // Resource filter: line requires exact resource; occurrence checks list.
  const resASlots = await ctx.t.query(
    api.bookings.availability.getBookedTimeSlots,
    {
      orgSlug: shop.slug,
      eventTypeId: shop.flatTypeId,
      date: start,
      resourceId: resA,
    },
  );
  expect(resASlots.map((s) => s.usageId)).toEqual([visibleLine.lineId, occA]);
  expect(resASlots[1]?.source).toBe("occurrence");
  const resBSlots = await ctx.t.query(
    api.bookings.availability.getBookedTimeSlots,
    {
      eventTypeId: shop.flatTypeId,
      date: start,
      resourceId: resB,
    },
  );
  expect(resBSlots).toEqual([
    {
      usageId: resBLine.lineId,
      startTime: start + 10 * HOUR,
      endTime: start + 11 * HOUR,
      source: "bookingLine",
    },
  ]);
  // excludeLineId drops just that line.
  const excludedSlots = await ctx.t.query(
    api.bookings.availability.getBookedTimeSlots,
    {
      orgSlug: shop.slug,
      eventTypeId: shop.flatTypeId,
      date: start,
      excludeLineId: cleanLine.lineId,
    },
  );
  expect(excludedSlots.some((s) => s.usageId === cleanLine.lineId)).toBe(false);
  expect(excludedSlots.some((s) => s.usageId === visibleLine.lineId)).toBe(
    true,
  );

  // Event type visibility/moderation/archive and org resolution guards.
  await ctx.t.run((c) =>
    c.db.patch("eventTypes", shop.flatTypeId, { visibility: "private" }),
  );
  expect(
    await ctx.t.query(api.bookings.availability.getBookedTimeSlots, {
      orgSlug: shop.slug,
      eventTypeId: shop.flatTypeId,
      date: start,
    }),
  ).toEqual([]);
  await ctx.t.run((c) =>
    c.db.patch("eventTypes", shop.flatTypeId, {
      visibility: "public",
      moderationStatus: "pending",
    }),
  );
  expect(
    await ctx.t.query(api.bookings.availability.getBookedTimeSlots, {
      orgSlug: shop.slug,
      eventTypeId: shop.flatTypeId,
      date: start,
    }),
  ).toEqual([]);
  await ctx.t.run((c) =>
    c.db.patch("eventTypes", shop.flatTypeId, {
      moderationStatus: undefined,
      status: "archived",
    }),
  );
  expect(
    await ctx.t.query(api.bookings.availability.getBookedTimeSlots, {
      orgSlug: shop.slug,
      eventTypeId: shop.flatTypeId,
      date: start,
    }),
  ).toEqual([]);
  await ctx.t.run((c) =>
    c.db.patch("eventTypes", shop.flatTypeId, { status: "active" }),
  );
  expect(
    await ctx.t.query(api.bookings.availability.getBookedTimeSlots, {
      orgSlug: shop.slug,
      eventTypeId: foreignTypeId,
      date: start,
    }),
  ).toEqual([]);
  expect(
    await ctx.t.query(api.bookings.availability.getBookedTimeSlots, {
      orgSlug: "   ",
      eventTypeId: shop.flatTypeId,
      date: start,
    }),
  ).toEqual([]);
  expect(
    await ctx.t.query(api.bookings.availability.getBookedTimeSlots, {
      orgSlug: "no-such-org",
      eventTypeId: shop.flatTypeId,
      date: start,
    }),
  ).toEqual([]);
  await ctx.t.run((c) =>
    c.db.insert("organizations", {
      name: "Archived Avail Org",
      slug: "archived-avail-org",
      timeZone: "Asia/Manila",
      currency: "PHP",
      status: "archived",
    }),
  );
  expect(
    await ctx.t.query(api.bookings.availability.getBookedTimeSlots, {
      orgSlug: "archived-avail-org",
      eventTypeId: shop.flatTypeId,
      date: start,
    }),
  ).toEqual([]);
  for (const badDate of [
    Number.NaN,
    1.5,
    MAX_DATE_MS + 1,
    Number.MAX_SAFE_INTEGER,
    -MAX_DATE_MS - 1,
  ]) {
    await expect(
      ctx.t.query(api.bookings.availability.getBookedTimeSlots, {
        eventTypeId: shop.flatTypeId,
        date: badDate,
      }),
    ).rejects.toThrow(/date must be a safe integer epoch-ms timestamp/);
  }
  await flushScheduledFunctions(ctx.t);
});

test("outbox: failure rollback/bounded scan/retry, per-aggregate ordering, state validation, limits", async () => {
  const ctx = await setupUsers();
  const shop = await setupShop(ctx, "T2 Outbox Order Lab");
  const start = nextMonday9am();
  await ctx.tMaker.mutation(api.notify.settings.upsertNotificationSettings, {
    organizationId: shop.organizationId,
    quietHoursEnabled: false,
    quietHoursStartMinute: 22 * 60,
    quietHoursEndMinute: 7 * 60,
    reminderOffsetsMinutes: [60, 1440],
  });

  // 1) Handler failure after partial writes rolls back and records attempt.
  const created = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.flatTypeId,
      title: "Bounded lines failure",
      description: "x",
      lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
    },
  );
  const extraLineIds = await ctx.t.run(async (c) => {
    const ids: Array<Id<"bookingLines">> = [];
    for (let i = 0; i < 500; i++) {
      const startsAt = start + HOUR + i * 60_000;
      ids.push(
        await c.db.insert("bookingLines", {
          organizationId: shop.organizationId,
          bookingId: created.bookingId,
          itemId: "ticket",
          description: `extra ${i}`,
          startsAt,
          endsAt: startsAt + 60_000,
          quantity: 1,
          setupFeeCents: 0,
          timeCostCents: 0,
          materialCostCents: 0,
          lineTotalCents: 0,
          rateCents: 0,
          unitName: "unit",
          durationMinutes: 1,
        }),
      );
    }
    return ids;
  });
  const failedRun = await ctx.t.action(
    internal.bookings.outbox.processDomainEvents,
    {},
  );
  expect(failedRun).toMatchObject({
    processed: 0,
    failed: 1,
    deadLettered: 0,
  });
  const failedEvent = await ctx.t.run((c) =>
    c.db
      .query("domainEvents")
      .withIndex("by_org", (q) => q.eq("organizationId", shop.organizationId))
      .collect()
      .then((rows) =>
        rows.find(
          (r) =>
            r.eventType === "booking.created" &&
            r.aggregateId === created.bookingId,
        ),
      ),
  );
  if (!failedEvent) throw new Error("failed event missing");
  expect(failedEvent).toMatchObject({
    consumedAt: 0,
    attempts: 1,
    lastError: "Too many booking lines for outbox event handling",
  });
  expect(failedEvent.nextAttemptAt).toBeGreaterThan(Date.now());
  const afterFailureState = await ctx.t.run(async (c) => ({
    conversations: await c.db
      .query("commsConversations")
      .withIndex("by_org_linked", (q) =>
        q
          .eq("organizationId", shop.organizationId)
          .eq("linkedType", "booking")
          .eq("linkedId", String(created.bookingId)),
      )
      .collect(),
    notifications: await c.db
      .query("notifications")
      .withIndex("by_org_aggregate", (q) =>
        q
          .eq("organizationId", shop.organizationId)
          .eq("aggregateType", "booking")
          .eq("aggregateId", created.bookingId),
      )
      .collect(),
    reminders: await c.db
      .query("reminders")
      .withIndex("by_aggregate", (q) =>
        q
          .eq("organizationId", shop.organizationId)
          .eq("aggregateType", "booking")
          .eq("aggregateId", created.bookingId),
      )
      .collect(),
    messages: await c.db.query("commsMessages").collect(),
  }));
  expect(afterFailureState.conversations).toEqual([]);
  expect(afterFailureState.notifications).toEqual([]);
  expect(afterFailureState.reminders).toEqual([]);
  expect(afterFailureState.messages).toEqual([]);
  // Retry exactly at backoff time after removing overflow lines succeeds.
  await ctx.t.run(async (c) => {
    await c.db.delete("bookingLines", extraLineIds[0] as Id<"bookingLines">);
    await c.db.delete("bookingLines", extraLineIds[1] as Id<"bookingLines">);
  });
  const retryNow = failedEvent.nextAttemptAt ?? Date.now() + 1000;
  const retried = await ctx.t.action(
    internal.bookings.outbox.processDomainEvents,
    { now: retryNow },
  );
  expect(retried).toMatchObject({
    processed: 1,
    failed: 0,
    deadLettered: 0,
    pending: 0,
  });
  const retriedEvent = await ctx.t.run((c) =>
    c.db.get("domainEvents", failedEvent._id),
  );
  expect(retriedEvent).toMatchObject({
    consumedAt: retryNow,
    attempts: 2,
  });
  expect(retriedEvent?.lastError).toBeUndefined();
  // Failure on an already-consumed event is ignored safely.
  const consumedFailure = await ctx.t.mutation(
    internal.bookings.outbox.recordDomainEventFailure,
    { eventId: failedEvent._id, error: "ignored", now: Date.now() },
  );
  expect(consumedFailure).toEqual({
    recorded: false,
    attempts: 2,
    deadLettered: false,
  });
  const afterRetry = await ctx.t.run(async (c) => ({
    notifications: await c.db
      .query("notifications")
      .withIndex("by_org_aggregate", (q) =>
        q
          .eq("organizationId", shop.organizationId)
          .eq("aggregateType", "booking")
          .eq("aggregateId", created.bookingId),
      )
      .collect(),
    reminders: await c.db
      .query("reminders")
      .withIndex("by_aggregate", (q) =>
        q
          .eq("organizationId", shop.organizationId)
          .eq("aggregateType", "booking")
          .eq("aggregateId", created.bookingId),
      )
      .collect(),
  }));
  expect(
    afterRetry.notifications.filter((n) => n.templateKey === "booking.created"),
  ).toHaveLength(1);
  expect(afterRetry.reminders.length).toBeGreaterThan(0);
  expect(afterRetry.reminders.every((r) => r.status === "scheduled")).toBe(
    true,
  );

  // 2) Per-aggregate ordering: older failing event defers newer event
  // without burning attempts; retry reorder processes both in order.
  const orderedBooking = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.flatTypeId,
      title: "Ordered booking",
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: start + 2 * HOUR,
          endsAt: start + 3 * HOUR,
        },
      ],
    },
  );
  await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
  const olderId = await ctx.t.run((c) =>
    c.db.insert("domainEvents", {
      organizationId: shop.organizationId,
      aggregateType: "booking",
      aggregateId: orderedBooking.bookingId,
      eventType: "booking.statusChanged",
      payload: JSON.stringify({ bookingId: orderedBooking.bookingId }),
      consumedAt: 0,
      attempts: 0,
      nextAttemptAt: 0,
    }),
  );
  await new Promise((resolve) => setTimeout(resolve, 5));
  const newerId = await ctx.t.run((c) =>
    c.db.insert("domainEvents", {
      organizationId: shop.organizationId,
      aggregateType: "booking",
      aggregateId: orderedBooking.bookingId,
      eventType: "booking.statusChanged",
      payload: JSON.stringify({
        bookingId: orderedBooking.bookingId,
        from: "approved",
        to: "pending",
        kind: "event",
      }),
      consumedAt: 0,
      attempts: 0,
      nextAttemptAt: 0,
    }),
  );
  const firstOrdered = await ctx.t.action(
    internal.bookings.outbox.processDomainEvents,
    {},
  );
  expect(firstOrdered.failed).toBeGreaterThanOrEqual(1);
  const olderRow1 = await ctx.t.run((c) => c.db.get("domainEvents", olderId));
  const newerRow1 = await ctx.t.run((c) => c.db.get("domainEvents", newerId));
  expect(olderRow1).toMatchObject({ attempts: 1, consumedAt: 0 });
  expect(newerRow1).toMatchObject({ attempts: 0, consumedAt: 0 });
  expect(newerRow1?.lastError).toBeUndefined();
  // Repair older payload to stale cancellation and retry at backoff time.
  const olderRetryNow = olderRow1?.nextAttemptAt ?? Date.now() + 1000;
  await ctx.t.run((c) =>
    c.db.patch("domainEvents", olderId, {
      payload: JSON.stringify({
        bookingId: orderedBooking.bookingId,
        from: "approved",
        to: "cancelled",
        kind: "event",
      }),
      nextAttemptAt: olderRetryNow,
    }),
  );
  const retryOrdered = await ctx.t.action(
    internal.bookings.outbox.processDomainEvents,
    { now: olderRetryNow },
  );
  expect(retryOrdered).toMatchObject({
    processed: 2,
    failed: 0,
    deadLettered: 0,
    pending: 0,
  });
  const olderRow2 = await ctx.t.run((c) => c.db.get("domainEvents", olderId));
  const newerRow2 = await ctx.t.run((c) => c.db.get("domainEvents", newerId));
  expect(olderRow2?.consumedAt).toBeGreaterThan(0);
  expect(newerRow2?.consumedAt).toBeGreaterThan(0);
  const orderedState = await ctx.t.run(async (c) => ({
    reminders: await c.db
      .query("reminders")
      .withIndex("by_aggregate", (q) =>
        q
          .eq("organizationId", shop.organizationId)
          .eq("aggregateType", "booking")
          .eq("aggregateId", orderedBooking.bookingId),
      )
      .collect(),
    notifications: await c.db
      .query("notifications")
      .withIndex("by_org_aggregate", (q) =>
        q
          .eq("organizationId", shop.organizationId)
          .eq("aggregateType", "booking")
          .eq("aggregateId", orderedBooking.bookingId),
      )
      .collect(),
  }));
  expect(orderedState.reminders.some((r) => r.status === "scheduled")).toBe(
    true,
  );
  expect(
    orderedState.notifications.filter(
      (n) => n.templateKey === "booking.cancelled",
    ),
  ).toHaveLength(0);
  expect(
    orderedState.notifications.filter(
      (n) =>
        n.templateKey === "booking.statusChanged" &&
        n.status === "pending" &&
        n.payload.includes('"to":"pending"'),
    ),
  ).toHaveLength(1);

  // 3) State validation failures are recorded as failed attempts.
  const otherOrg = await createOrg(ctx, "T2 Outbox Other Org");
  const missingBooking = await insertBookingRow(ctx, {
    organizationId: shop.organizationId,
    participantProfileId: shop.harleyId,
    kind: "event",
  });
  await ctx.t.run((c) => c.db.delete("bookings", missingBooking));
  const missingPayment = await insertPaymentRow(ctx, {
    organizationId: shop.organizationId,
    bookingId: orderedBooking.bookingId,
    amountCents: 100,
    recordedBy: shop.dana.id,
    reference: "T2-OUTBOX-DELETED-PAY",
  });
  await ctx.t.run((c) => c.db.delete("payments", missingPayment));
  const occurrenceForValidation = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: start + 20 * HOUR,
      endsAt: start + 21 * HOUR,
    },
  );
  const deletedOccurrence = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: start + 22 * HOUR,
      endsAt: start + 23 * HOUR,
    },
  );
  await ctx.t.run((c) =>
    c.db.delete("occurrences", deletedOccurrence.occurrenceId),
  );
  await ctx.t.run((c) =>
    c.db.patch("occurrences", occurrenceForValidation.occurrenceId, {
      status: "cancelled",
    }),
  );
  const validationEvents: Array<{
    eventType: string;
    aggregateType: string;
    aggregateId: string;
    orgId?: Id<"organizations">;
    payload: string;
    expectedError: RegExp;
  }> = [
    {
      eventType: "booking.created",
      aggregateType: "booking",
      aggregateId: orderedBooking.bookingId,
      orgId: shop.organizationId,
      payload: "not json",
      expectedError: /Event payload is not valid JSON/,
    },
    {
      eventType: "booking.created",
      aggregateType: "booking",
      aggregateId: orderedBooking.bookingId,
      orgId: shop.organizationId,
      payload: "[]",
      expectedError: /Event payload must be a JSON object/,
    },
    {
      eventType: "unknown.event",
      aggregateType: "booking",
      aggregateId: orderedBooking.bookingId,
      orgId: shop.organizationId,
      payload: "{}",
      expectedError: /No handler registered for unknown.event/,
    },
    {
      eventType: "booking.statusChanged",
      aggregateType: "booking",
      aggregateId: orderedBooking.bookingId,
      orgId: shop.organizationId,
      payload: JSON.stringify({ bookingId: orderedBooking.bookingId }),
      expectedError: /Event payload missing string field: from/,
    },
    {
      eventType: "booking.statusChanged",
      aggregateType: "booking",
      aggregateId: orderedBooking.bookingId,
      orgId: shop.organizationId,
      payload: JSON.stringify({
        bookingId: orderedBooking.bookingId,
        from: "bogus",
        to: "pending",
      }),
      expectedError: /Invalid booking status in payload.from: bogus/,
    },
    {
      eventType: "booking.statusChanged",
      aggregateType: "booking",
      aggregateId: orderedBooking.bookingId,
      orgId: shop.organizationId,
      payload: JSON.stringify({
        bookingId: orderedBooking.bookingId,
        from: "pending",
        to: "bogus",
      }),
      expectedError: /Invalid booking status in payload.to: bogus/,
    },
    {
      eventType: "booking.statusChanged",
      aggregateType: "booking",
      aggregateId: "different-aggregate",
      orgId: shop.organizationId,
      payload: JSON.stringify({
        bookingId: orderedBooking.bookingId,
        from: "approved",
        to: "pending",
      }),
      expectedError: /does not match aggregateId/,
    },
    {
      eventType: "booking.statusChanged",
      aggregateType: "booking",
      aggregateId: orderedBooking.bookingId,
      orgId: otherOrg,
      payload: JSON.stringify({
        bookingId: orderedBooking.bookingId,
        from: "approved",
        to: "pending",
      }),
      expectedError: /organizationId does not match booking organizationId/,
    },
    {
      eventType: "occurrence.cancelled",
      aggregateType: "occurrence",
      aggregateId: deletedOccurrence.occurrenceId,
      orgId: shop.organizationId,
      payload: JSON.stringify({
        occurrenceId: deletedOccurrence.occurrenceId,
        actorProfileId: shop.dana.id,
      }),
      expectedError: /Occurrence not found/,
    },
    {
      eventType: "occurrence.cancelled",
      aggregateType: "occurrence",
      aggregateId: occurrenceForValidation.occurrenceId,
      orgId: shop.organizationId,
      payload: JSON.stringify({
        occurrenceId: occurrenceForValidation.occurrenceId,
        actorProfileId: "not-an-id",
      }),
      expectedError: /Invalid actorProfileId/,
    },
    {
      eventType: "occurrence.rescheduled",
      aggregateType: "occurrence",
      aggregateId: occurrenceForValidation.occurrenceId,
      orgId: otherOrg,
      payload: JSON.stringify({
        occurrenceId: occurrenceForValidation.occurrenceId,
      }),
      expectedError: /organizationId does not match occurrence organizationId/,
    },
    {
      eventType: "payment.refunded",
      aggregateType: "booking",
      aggregateId: orderedBooking.bookingId,
      orgId: shop.organizationId,
      payload: JSON.stringify({
        bookingId: orderedBooking.bookingId,
        amountCents: 1.5,
      }),
      expectedError: /Refund amountCents must be a non-negative integer/,
    },
    {
      eventType: "payment.refunded",
      aggregateType: "booking",
      aggregateId: orderedBooking.bookingId,
      orgId: shop.organizationId,
      payload: JSON.stringify({
        bookingId: orderedBooking.bookingId,
        amountCents: 100,
        refundId: missingPayment,
      }),
      expectedError: /Refund not found/,
    },
    {
      eventType: "payment.recorded",
      aggregateType: "booking",
      aggregateId: orderedBooking.bookingId,
      orgId: shop.organizationId,
      payload: JSON.stringify({
        bookingId: orderedBooking.bookingId,
        paymentId: missingPayment,
      }),
      expectedError: /Payment not found/,
    },
    {
      eventType: "payment.recorded",
      aggregateType: "booking",
      aggregateId: orderedBooking.bookingId,
      orgId: shop.organizationId,
      payload: JSON.stringify({ bookingId: orderedBooking.bookingId }),
      expectedError: /Event payload missing string field: paymentId/,
    },
  ];
  const validationEventIds = await ctx.t.run(async (c) => {
    const ids: Array<Id<"domainEvents">> = [];
    for (const item of validationEvents) {
      ids.push(
        await c.db.insert("domainEvents", {
          organizationId: item.orgId,
          aggregateType: item.aggregateType,
          aggregateId: item.aggregateId,
          eventType: item.eventType,
          payload: item.payload,
          consumedAt: 0,
          attempts: 0,
          nextAttemptAt: 0,
        }),
      );
    }
    // A missing booking event is silently consumed with no side effects.
    ids.push(
      await c.db.insert("domainEvents", {
        organizationId: shop.organizationId,
        aggregateType: "booking",
        aggregateId: missingBooking,
        eventType: "booking.statusChanged",
        payload: JSON.stringify({
          bookingId: missingBooking,
          from: "approved",
          to: "pending",
        }),
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
      }),
    );
    return ids;
  });
  for (let i = 0; i < validationEvents.length; i++) {
    const eventId = validationEventIds[i];
    if (!eventId) throw new Error("validation event missing");
    let caught: unknown = null;
    try {
      const result = await ctx.t.mutation(
        internal.bookings.outbox.applyDomainEventInternal,
        { eventId, now: Date.now() },
      );
      throw new Error(
        `validation event ${i} ${validationEvents[i]?.eventType} unexpectedly returned ${JSON.stringify(result)}`,
      );
    } catch (error) {
      caught = error;
    }
    expect(String(caught)).toMatch(
      validationEvents[i]?.expectedError ?? /error/,
    );
    // Mark consumed so per-aggregate ordering does not defer later cases.
    await ctx.t.run((c) =>
      c.db.patch("domainEvents", eventId, { consumedAt: 1 }),
    );
  }
  const missingBookingEventId = validationEventIds[validationEvents.length];
  if (!missingBookingEventId) throw new Error("missing booking event id");
  const missingBookingApplied = await ctx.t.mutation(
    internal.bookings.outbox.applyDomainEventInternal,
    { eventId: missingBookingEventId, now: Date.now() },
  );
  expect(missingBookingApplied).toEqual({ status: "processed" });
  // Clean up validation rows and verify failure recording through direct call.
  const firstValidationId = validationEventIds[0];
  if (!firstValidationId) throw new Error("first validation id missing");
  await ctx.t.run((c) =>
    c.db.patch("domainEvents", firstValidationId, {
      consumedAt: 0,
      attempts: 0,
    }),
  );
  const recordedFailure = await ctx.t.mutation(
    internal.bookings.outbox.recordDomainEventFailure,
    {
      eventId: firstValidationId,
      error: "validation failure",
      now: Date.now(),
    },
  );
  expect(recordedFailure).toEqual({
    recorded: true,
    attempts: 1,
    deadLettered: false,
  });
  const failureRow = await ctx.t.run((c) =>
    c.db.get("domainEvents", firstValidationId),
  );
  expect(failureRow).toMatchObject({
    consumedAt: 0,
    attempts: 1,
    lastError: "validation failure",
  });
  await ctx.t.run(async (c) => {
    for (const id of validationEventIds) {
      await c.db.delete("domainEvents", id);
    }
  });

  // 4) Bounded internal query/action limits and missing/bad-state results.
  for (const badLimit of [0, 201, 1.5]) {
    await expect(
      ctx.t.query(internal.bookings.outbox.listDueDomainEventIds, {
        limit: badLimit,
        now: Date.now(),
      }),
    ).rejects.toThrow(/limit must be an integer in \[1, 200\]/);
    await expect(
      ctx.t.action(internal.bookings.outbox.processDomainEvents, {
        limit: badLimit,
      }),
    ).rejects.toThrow(/limit must be an integer in \[1, 200\]/);
  }
  for (const badNow of [1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    await expect(
      ctx.t.query(internal.bookings.outbox.listDueDomainEventIds, {
        limit: 1,
        now: badNow,
      }),
    ).rejects.toThrow(/now must be an epoch-ms safe integer/);
    await expect(
      ctx.t.query(internal.bookings.outbox.countDueDomainEvents, {
        now: badNow,
      }),
    ).rejects.toThrow(/now must be an epoch-ms safe integer/);
    await expect(
      ctx.t.action(internal.bookings.outbox.processDomainEvents, {
        now: badNow,
      }),
    ).rejects.toThrow(/now must be an epoch-ms safe integer/);
  }
  const deletedEvent = await ctx.t.run(async (c) => {
    const id = await c.db.insert("domainEvents", {
      organizationId: shop.organizationId,
      aggregateType: "booking",
      aggregateId: orderedBooking.bookingId,
      eventType: "booking.updated",
      payload: JSON.stringify({ bookingId: orderedBooking.bookingId }),
      consumedAt: 0,
      attempts: 0,
      nextAttemptAt: 0,
    });
    await c.db.delete("domainEvents", id);
    return id;
  });
  expect(
    await ctx.t.mutation(internal.bookings.outbox.applyDomainEventInternal, {
      eventId: deletedEvent,
    }),
  ).toEqual({ status: "missing" });
  expect(
    await ctx.t.mutation(internal.bookings.outbox.recordDomainEventFailure, {
      eventId: deletedEvent,
      error: "x",
      now: Date.now(),
    }),
  ).toEqual({ recorded: false, attempts: 0, deadLettered: false });
  await expect(
    ctx.t.mutation(internal.bookings.outbox.recordDomainEventFailure, {
      eventId: olderId,
      error: "x",
      now: 1.5,
    }),
  ).rejects.toThrow(/now must be an epoch-ms safe integer/);
  // Consumed event apply is a skipped no-op.
  expect(
    await ctx.t.mutation(internal.bookings.outbox.applyDomainEventInternal, {
      eventId: olderId,
      now: Date.now(),
    }),
  ).toEqual({ status: "skipped" });
  // Future nextAttemptAt skips when explicit now is provided.
  const futureEvent = await ctx.t.run(async (c) => {
    const id = await c.db.insert("domainEvents", {
      organizationId: shop.organizationId,
      aggregateType: "booking",
      aggregateId: orderedBooking.bookingId,
      eventType: "booking.updated",
      payload: JSON.stringify({ bookingId: orderedBooking.bookingId }),
      consumedAt: 0,
      attempts: 1,
      nextAttemptAt: Date.now() + 60_000,
    });
    return id;
  });
  await expect(
    ctx.t.mutation(internal.bookings.outbox.applyDomainEventInternal, {
      eventId: futureEvent,
      now: 1.5,
    }),
  ).rejects.toThrow(/now must be an epoch-ms safe integer/);
  expect(
    await ctx.t.mutation(internal.bookings.outbox.applyDomainEventInternal, {
      eventId: futureEvent,
      now: Date.now(),
    }),
  ).toEqual({ status: "skipped" });
  // due ids list respects limit and deterministic creation sort.
  const dueIds = await ctx.t.query(
    internal.bookings.outbox.listDueDomainEventIds,
    { limit: 2, now: Date.now() + 120_000 },
  );
  expect(dueIds.length).toBeLessThanOrEqual(2);
  await flushScheduledFunctions(ctx.t);
});

test("outbox: cancellation twins/reactivation/stale skip, terminal reminders, dead-letter/requeue, archived org", async () => {
  const ctx = await setupUsers();
  const shop = await setupShop(ctx, "T2 Outbox Twin Lab");
  const start = nextMonday9am();
  await ctx.tMaker.mutation(api.notify.settings.upsertNotificationSettings, {
    organizationId: shop.organizationId,
    quietHoursEnabled: false,
    quietHoursStartMinute: 22 * 60,
    quietHoursEndMinute: 7 * 60,
    reminderOffsetsMinutes: [60, 1440],
  });
  const makeEvent = async (title: string, hourOffset = 0) =>
    await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.flatTypeId,
      title,
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: start + hourOffset * HOUR,
          endsAt: start + (hourOffset + 1) * HOUR,
        },
      ],
    });
  const notificationsFor = async (bookingId: Id<"bookings">) =>
    await ctx.t.run((c) =>
      c.db
        .query("notifications")
        .withIndex("by_org_aggregate", (q) =>
          q
            .eq("organizationId", shop.organizationId)
            .eq("aggregateType", "booking")
            .eq("aggregateId", bookingId),
        )
        .collect(),
    );
  const remindersFor = async (bookingId: Id<"bookings">) =>
    await ctx.t.run((c) =>
      c.db
        .query("reminders")
        .withIndex("by_aggregate", (q) =>
          q
            .eq("organizationId", shop.organizationId)
            .eq("aggregateType", "booking")
            .eq("aggregateId", bookingId),
        )
        .collect(),
    );
  const messagesFor = async (bookingId: Id<"bookings">) =>
    await ctx.t.run(async (c) => {
      const convos = await c.db
        .query("commsConversations")
        .withIndex("by_org_linked", (q) =>
          q
            .eq("organizationId", shop.organizationId)
            .eq("linkedType", "booking")
            .eq("linkedId", String(bookingId)),
        )
        .collect();
      const messages = await c.db.query("commsMessages").collect();
      return messages.filter((m) =>
        convos.some((conv) => conv._id === m.conversationId),
      );
    });
  const cancelTwins = async (bookingId: Id<"bookings">) => {
    await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId,
      to: "cancelled",
    });
    const rows = await ctx.t.run((c) =>
      c.db
        .query("domainEvents")
        .withIndex("by_aggregate", (q) =>
          q.eq("aggregateType", "booking").eq("aggregateId", bookingId),
        )
        .collect(),
    );
    const statusChanged = rows.find(
      (r) => r.eventType === "booking.statusChanged" && r.consumedAt === 0,
    );
    const cancelled = rows.find(
      (r) => r.eventType === "booking.cancelled" && r.consumedAt === 0,
    );
    if (!statusChanged || !cancelled) {
      throw new Error("missing twin cancel events");
    }
    return { statusChangedId: statusChanged._id, cancelledId: cancelled._id };
  };

  const bookingA = await makeEvent("Twin A", 0);
  const bookingB = await makeEvent("Twin B", 2);
  const bookingC = await makeEvent("Stale cancel C", 4);
  await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
  for (const b of [bookingA, bookingB, bookingC]) {
    expect(await notificationsFor(b.bookingId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ templateKey: "booking.created" }),
      ]),
    );
    expect(
      (await remindersFor(b.bookingId)).some((r) => r.status === "scheduled"),
    ).toBe(true);
  }

  // Order 1 (A): booking.cancelled first, then booking.statusChanged.
  const twinA = await cancelTwins(bookingA.bookingId);
  await ctx.t.run((c) =>
    c.db.patch("domainEvents", twinA.statusChangedId, { consumedAt: 1 }),
  );
  expect(
    await ctx.t.mutation(internal.bookings.outbox.applyDomainEventInternal, {
      eventId: twinA.cancelledId,
      now: Date.now(),
    }),
  ).toEqual({ status: "processed" });
  await ctx.t.run((c) =>
    c.db.patch("domainEvents", twinA.statusChangedId, { consumedAt: 0 }),
  );
  expect(
    await ctx.t.mutation(internal.bookings.outbox.applyDomainEventInternal, {
      eventId: twinA.statusChangedId,
      now: Date.now(),
    }),
  ).toEqual({ status: "processed" });
  // Order 2 (B): booking.statusChanged first, then booking.cancelled.
  const twinB = await cancelTwins(bookingB.bookingId);
  expect(
    await ctx.t.mutation(internal.bookings.outbox.applyDomainEventInternal, {
      eventId: twinB.statusChangedId,
      now: Date.now(),
    }),
  ).toEqual({ status: "processed" });
  expect(
    await ctx.t.mutation(internal.bookings.outbox.applyDomainEventInternal, {
      eventId: twinB.cancelledId,
      now: Date.now(),
    }),
  ).toEqual({ status: "processed" });
  for (const bookingId of [bookingA.bookingId, bookingB.bookingId]) {
    const notifications = await notificationsFor(bookingId);
    expect(
      notifications.filter(
        (n) => n.templateKey === "booking.cancelled" && n.status === "pending",
      ),
    ).toHaveLength(1);
    expect(
      notifications.filter((n) => n.templateKey === "booking.statusChanged"),
    ).toHaveLength(0);
    expect(
      (await remindersFor(bookingId)).some((r) => r.status === "scheduled"),
    ).toBe(false);
    const contents = (await messagesFor(bookingId)).map((m) => m.content);
    expect(contents.some((m) => m.includes("Booking status changed:"))).toBe(
      true,
    );
    expect(contents.some((m) => m.includes("Booking cancelled"))).toBe(true);
  }

  // Reactivating A cancels stale cancellation/status notifications and
  // restores reminders while other pending notifications stay deliverable.
  await ctx.t.run((c) =>
    c.db.insert("notifications", {
      organizationId: shop.organizationId,
      recipientProfileId: shop.harleyId,
      channel: "email",
      templateKey: "payment.recorded",
      eventType: "payment.recorded",
      aggregateType: "booking",
      aggregateId: bookingA.bookingId,
      subject: "payment",
      body: "payment body",
      payload: "{}",
      status: "pending",
      idempotencyKey: "t2-reactivation-payment-notif",
      fireAt: Date.now(),
      nextAttemptAt: Date.now(),
      attempts: 0,
    }),
  );
  await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: bookingA.bookingId,
    to: "pending",
  });
  await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
  const reactivatedNotifications = await notificationsFor(bookingA.bookingId);
  expect(
    reactivatedNotifications.filter(
      (n) => n.templateKey === "booking.cancelled" && n.status === "pending",
    ),
  ).toHaveLength(0);
  expect(
    reactivatedNotifications.find(
      (n) => n.templateKey === "booking.cancelled" && n.status === "cancelled",
    )?.lastError,
  ).toBe("Booking reactivated");
  expect(
    reactivatedNotifications.find((n) => n.templateKey === "booking.created")
      ?.status,
  ).toBe("cancelled");
  expect(
    reactivatedNotifications.find((n) => n.templateKey === "payment.recorded")
      ?.status,
  ).toBe("pending");
  expect(
    reactivatedNotifications.filter(
      (n) =>
        n.templateKey === "booking.statusChanged" &&
        n.status === "pending" &&
        n.payload.includes('"to":"pending"'),
    ),
  ).toHaveLength(1);
  expect(
    (await remindersFor(bookingA.bookingId)).some(
      (r) => r.status === "scheduled",
    ),
  ).toBe(true);

  // Stale cancel + reactivation before worker: old cancellation events skip.
  await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: bookingC.bookingId,
    to: "cancelled",
  });
  await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: bookingC.bookingId,
    to: "pending",
  });
  const staleRun = await ctx.t.action(
    internal.bookings.outbox.processDomainEvents,
    {},
  );
  expect(staleRun.failed).toBe(0);
  const cNotifications = await notificationsFor(bookingC.bookingId);
  expect(
    cNotifications.filter((n) => n.templateKey === "booking.cancelled"),
  ).toHaveLength(0);
  expect(
    cNotifications.filter(
      (n) =>
        n.templateKey === "booking.statusChanged" &&
        n.status === "pending" &&
        n.payload.includes('"to":"pending"'),
    ),
  ).toHaveLength(1);
  expect(
    (await remindersFor(bookingC.bookingId)).some(
      (r) => r.status === "scheduled",
    ),
  ).toBe(true);

  // Terminal completed cancels reminders but keeps pending notifications.
  const job = await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
    organizationId: shop.organizationId,
    kind: "service_job",
    eventTypeId: shop.fabTypeId,
    title: "Terminal reminders job",
    description: "x",
    lines: [
      {
        itemId: "fab",
        startsAt: start + 6 * HOUR,
        endsAt: start + 7 * HOUR,
      },
    ],
  });
  await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
    organizationId: shop.organizationId,
    bookingId: job.bookingId,
    staffProfileId: shop.dana.id,
  });
  await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
  await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: job.bookingId,
    to: "approved",
  });
  await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
  expect(
    (await remindersFor(job.bookingId)).some((r) => r.status === "scheduled"),
  ).toBe(true);
  await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: job.bookingId,
    to: "completed",
  });
  await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
  const jobReminders = await remindersFor(job.bookingId);
  expect(jobReminders.length).toBeGreaterThan(0);
  expect(jobReminders.every((r) => r.status === "cancelled")).toBe(true);
  expect(jobReminders[0]?.lastError).toBe("Booking status is terminal");
  const jobNotifications = await notificationsFor(job.bookingId);
  expect(
    jobNotifications.find((n) => n.templateKey === "booking.created")?.status,
  ).toBe("pending");
  expect(jobNotifications.some((n) => n.status === "cancelled")).toBe(false);

  // Rejected cancels pending notifications too; rejected -> pending restores
  // reminders and cancels stale rejected status notifications.
  const rejectedBooking = await makeEvent("Rejected reminders", 8);
  await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
  await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: rejectedBooking.bookingId,
    to: "rejected",
  });
  await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
  const rejectedNotifications = await notificationsFor(
    rejectedBooking.bookingId,
  );
  expect(
    rejectedNotifications.find((n) => n.templateKey === "booking.created")
      ?.status,
  ).toBe("cancelled");
  expect(
    rejectedNotifications.filter(
      (n) =>
        n.templateKey === "booking.statusChanged" &&
        n.status === "pending" &&
        n.payload.includes('"to":"rejected"'),
    ),
  ).toHaveLength(1);
  expect(
    (await remindersFor(rejectedBooking.bookingId)).some(
      (r) => r.status === "scheduled",
    ),
  ).toBe(false);
  await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: rejectedBooking.bookingId,
    to: "pending",
  });
  await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
  const restoredNotifications = await notificationsFor(
    rejectedBooking.bookingId,
  );
  expect(
    restoredNotifications.filter(
      (n) =>
        n.templateKey === "booking.statusChanged" && n.status === "pending",
    ),
  ).toHaveLength(1);
  expect(
    restoredNotifications.some(
      (n) =>
        n.templateKey === "booking.statusChanged" && n.status === "cancelled",
    ),
  ).toBe(true);
  expect(
    (await remindersFor(rejectedBooking.bookingId)).some(
      (r) => r.status === "scheduled",
    ),
  ).toBe(true);

  // Missing organization event is silently consumed without audit.
  const missingOrgNow = Date.now();
  const missingOrgEvent = await ctx.t.run(async (c) => {
    const orgId = await c.db.insert("organizations", {
      name: "Deleted Outbox Org",
      slug: "deleted-outbox-org",
      timeZone: "Asia/Manila",
      currency: "PHP",
      status: "active",
    });
    const eventId = await c.db.insert("domainEvents", {
      organizationId: orgId,
      aggregateType: "booking",
      aggregateId: "x",
      eventType: "booking.updated",
      payload: "{}",
      consumedAt: 0,
      attempts: 0,
      nextAttemptAt: 0,
    });
    await c.db.delete("organizations", orgId);
    return eventId;
  });
  expect(
    await ctx.t.mutation(internal.bookings.outbox.applyDomainEventInternal, {
      eventId: missingOrgEvent,
      now: missingOrgNow,
    }),
  ).toEqual({ status: "skipped" });
  expect(
    await ctx.t.run((c) => c.db.get("domainEvents", missingOrgEvent)),
  ).toMatchObject({
    consumedAt: missingOrgNow,
    lastError: "organization archived (skipped)",
  });
  const auditsBeforeArchive = await auditActions(ctx.t, shop.organizationId);
  expect(
    auditsBeforeArchive.some(
      (a) =>
        a.action === "domainEvent.skipped" && a.targetId === missingOrgEvent,
    ),
  ).toBe(false);

  // Dead-letter after 5 failures, requeue guard/idempotency, legacy marker,
  // and listDomainEvents authorization.
  const deadTargetBooking = rejectedBooking.bookingId;
  const deadEvent = await ctx.t.run((c) =>
    c.db.insert("domainEvents", {
      organizationId: shop.organizationId,
      aggregateType: "booking",
      aggregateId: deadTargetBooking,
      eventType: "booking.statusChanged",
      payload: JSON.stringify({ bookingId: deadTargetBooking }),
      consumedAt: 0,
      attempts: 0,
      nextAttemptAt: 0,
    }),
  );
  let deadNow = Date.now() + 1000;
  for (let attempt = 1; attempt <= 5; attempt++) {
    const result = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      { now: deadNow },
    );
    expect(result.failed).toBe(1);
    expect(result.deadLettered).toBe(attempt === 5 ? 1 : 0);
    const row = await ctx.t.run((c) => c.db.get("domainEvents", deadEvent));
    if (attempt < 5) {
      expect(row?.deadLetteredAt).toBeUndefined();
      deadNow = row?.nextAttemptAt ?? deadNow + 1_000_000;
    }
  }
  const deadRow = await ctx.t.run((c) => c.db.get("domainEvents", deadEvent));
  expect(deadRow).toMatchObject({
    attempts: 5,
    consumedAt: deadNow,
    deadLetteredAt: deadNow,
  });
  expect(deadRow?.lastError).toMatch(/dead-lettered after 5 attempts/);
  expect(
    (await auditActions(ctx.t, shop.organizationId)).some(
      (a) =>
        a.action === "domainEvent.deadLettered" && a.targetId === deadEvent,
    ),
  ).toBe(true);
  const sensitiveEvent = await ctx.t.run((c) =>
    c.db.insert("domainEvents", {
      organizationId: shop.organizationId,
      aggregateType: "booking",
      aggregateId: deadTargetBooking,
      eventType: "booking.statusChanged",
      payload: JSON.stringify({ marker: "payload-must-not-leak" }),
      snapshot: JSON.stringify({ marker: "snapshot-must-not-leak" }),
      consumedAt: 1,
      attempts: 0,
      nextAttemptAt: 0,
    }),
  );
  await expect(
    ctx.tHarley.query(api.bookings.outbox.listDomainEvents, {
      organizationId: shop.organizationId,
    }),
  ).rejects.toThrow(/Forbidden: insufficient-role/);
  const staffEvents = await shop.dana.t.query(
    api.bookings.outbox.listDomainEvents,
    { organizationId: shop.organizationId },
  );
  expect(staffEvents.some((e) => e._id === deadEvent)).toBe(true);
  const platformAdminEvents = await shop.platformAdmin.t.query(
    api.bookings.outbox.listDomainEvents,
    { organizationId: shop.organizationId },
  );
  expect(platformAdminEvents.some((e) => e._id === deadEvent)).toBe(true);
  const eventDtoKeys = [
    "_id",
    "_creationTime",
    "organizationId",
    "aggregateType",
    "aggregateId",
    "eventType",
    "sequence",
    "lane",
    "attempts",
    "consumedAt",
    "nextAttemptAt",
    "lastError",
    "deadLetteredAt",
  ].sort();
  for (const events of [staffEvents, platformAdminEvents]) {
    expect(events.length).toBeGreaterThan(0);
    expect(events.length).toBeLessThanOrEqual(100);
    for (const event of events) {
      expect(Object.keys(event).sort()).toEqual(eventDtoKeys);
      expect(event).not.toHaveProperty("payload");
      expect(event).not.toHaveProperty("snapshot");
      expect(event.organizationId).toBe(shop.organizationId);
    }
    const sensitive = events.find((e) => e._id === sensitiveEvent);
    if (!sensitive) throw new Error("Missing sensitive marker event");
    expect(sensitive).toMatchObject({
      _id: sensitiveEvent,
      organizationId: shop.organizationId,
      aggregateType: "booking",
      aggregateId: deadTargetBooking,
      eventType: "booking.statusChanged",
      sequence: null,
      lane: null,
      attempts: 0,
      consumedAt: 1,
      nextAttemptAt: 0,
      lastError: null,
      deadLetteredAt: null,
    });
    expect(typeof sensitive._creationTime).toBe("number");
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain("payload-must-not-leak");
    expect(serialized).not.toContain("snapshot-must-not-leak");
  }
  await expect(
    ctx.tHarley.mutation(api.bookings.outbox.requeueDeadLetterEvent, {
      eventId: deadEvent,
    }),
  ).rejects.toThrow(/Forbidden/);
  const requeued = await shop.dana.t.mutation(
    api.bookings.outbox.requeueDeadLetterEvent,
    { eventId: deadEvent },
  );
  expect(requeued).toEqual({ eventId: deadEvent, requeued: true });
  const requeuedRow = await ctx.t.run((c) =>
    c.db.get("domainEvents", deadEvent),
  );
  expect(requeuedRow).toMatchObject({
    consumedAt: 0,
    attempts: 0,
    nextAttemptAt: 0,
  });
  expect(requeuedRow?.lastError).toBeUndefined();
  expect(requeuedRow?.deadLetteredAt).toBeUndefined();
  expect(
    (await auditActions(ctx.t, shop.organizationId)).some(
      (a) => a.action === "domainEvent.requeued" && a.targetId === deadEvent,
    ),
  ).toBe(true);
  await expect(
    shop.dana.t.mutation(api.bookings.outbox.requeueDeadLetterEvent, {
      eventId: deadEvent,
    }),
  ).rejects.toThrow(/Domain event is not dead-lettered/);
  // Requeue fallback for legacy dead-letter row lacking deadLetteredAt.
  const legacyEvent = await ctx.t.run((c) =>
    c.db.insert("domainEvents", {
      organizationId: shop.organizationId,
      aggregateType: "booking",
      aggregateId: deadTargetBooking,
      eventType: "booking.statusChanged",
      payload: JSON.stringify({
        bookingId: deadTargetBooking,
        from: "cancelled",
        to: "pending",
      }),
      consumedAt: 1,
      attempts: 5,
      nextAttemptAt: 0,
      lastError: "legacy dead letter",
    }),
  );
  await shop.dana.t.mutation(api.bookings.outbox.requeueDeadLetterEvent, {
    eventId: legacyEvent,
  });
  const legacyRow = await ctx.t.run((c) =>
    c.db.get("domainEvents", legacyEvent),
  );
  expect(legacyRow).toMatchObject({ consumedAt: 0, attempts: 0 });
  await ctx.t.run((c) => c.db.delete("domainEvents", legacyEvent));
  // Repair dead event to a valid stale status transition and process once.
  await ctx.t.run((c) =>
    c.db.patch("domainEvents", deadEvent, {
      payload: JSON.stringify({
        bookingId: deadTargetBooking,
        from: "cancelled",
        to: "pending",
      }),
    }),
  );
  const processedRequeued = await ctx.t.action(
    internal.bookings.outbox.processDomainEvents,
    {},
  );
  expect(processedRequeued.processed).toBe(1);
  expect(processedRequeued.failed).toBe(0);
  const afterRequeueProcess = await ctx.t.run((c) =>
    c.db.get("domainEvents", deadEvent),
  );
  expect(afterRequeueProcess).toMatchObject({
    attempts: 1,
    nextAttemptAt: 0,
  });
  expect(afterRequeueProcess?.consumedAt).toBeGreaterThan(0);
  const processedAgain = await ctx.t.action(
    internal.bookings.outbox.processDomainEvents,
    {},
  );
  expect(processedAgain.processed).toBe(0);
  // Requeue missing event fails lookup.
  const missingRequeueId = await ctx.t.run(async (c) => {
    const id = await c.db.insert("domainEvents", {
      organizationId: shop.organizationId,
      aggregateType: "booking",
      aggregateId: deadTargetBooking,
      eventType: "booking.updated",
      payload: "{}",
      consumedAt: 1,
      attempts: 0,
      nextAttemptAt: 0,
    });
    await c.db.delete("domainEvents", id);
    return id;
  });
  await expect(
    shop.dana.t.mutation(api.bookings.outbox.requeueDeadLetterEvent, {
      eventId: missingRequeueId,
    }),
  ).rejects.toThrow(/Domain event not found in this organization/);

  await flushScheduledFunctions(ctx.t);

  // Archived org: pending event consumed with skip marker + audit, no side
  // effects.
  const archivedBooking = await makeEvent("Will be archived", 10);
  await ctx.tMaker.mutation(api.identity.organizations.archiveOrganization, {
    organizationId: shop.organizationId,
  });
  const archivedRun = await ctx.t.action(
    internal.bookings.outbox.processDomainEvents,
    {},
  );
  expect(archivedRun).toMatchObject({ processed: 0, failed: 0 });
  const archivedEventRow = await ctx.t.run(async (c) => {
    const rows = await c.db
      .query("domainEvents")
      .withIndex("by_org", (q) => q.eq("organizationId", shop.organizationId))
      .collect();
    return rows.find(
      (r) =>
        r.eventType === "booking.created" &&
        r.aggregateId === archivedBooking.bookingId,
    );
  });
  if (!archivedEventRow) throw new Error("archived event missing");
  expect(archivedEventRow.consumedAt).toBeGreaterThan(0);
  expect(archivedEventRow.lastError).toBe("organization archived (skipped)");
  expect(await notificationsFor(archivedBooking.bookingId)).toEqual([]);
  expect(await remindersFor(archivedBooking.bookingId)).toEqual([]);
  expect(await messagesFor(archivedBooking.bookingId)).toEqual([]);
  expect(
    (await auditActions(ctx.t, shop.organizationId)).some(
      (a) =>
        a.action === "domainEvent.skipped" &&
        a.targetId === archivedEventRow._id,
    ),
  ).toBe(true);
});

test("outbox occurrence events: reschedule handler lines/notifications, stale skips, cancel cascade, webhook hints stripped", async () => {
  const ctx = await setupUsers();
  const shop = await setupShop(ctx, "T2 Outbox Occurrence Lab");
  const start = nextMonday9am();
  await ctx.tMaker.mutation(api.notify.settings.upsertNotificationSettings, {
    organizationId: shop.organizationId,
    quietHoursEnabled: false,
    quietHoursStartMinute: 22 * 60,
    quietHoursEndMinute: 7 * 60,
    reminderOffsetsMinutes: [60, 1440],
  });
  const notificationsForAggregate = async (
    aggregateType: string,
    aggregateId: string,
  ) =>
    await ctx.t.run((c) =>
      c.db
        .query("notifications")
        .withIndex("by_org_aggregate", (q) =>
          q
            .eq("organizationId", shop.organizationId)
            .eq("aggregateType", aggregateType)
            .eq("aggregateId", aggregateId),
        )
        .collect(),
    );
  const remindersForBooking = async (bookingId: Id<"bookings">) =>
    await ctx.t.run((c) =>
      c.db
        .query("reminders")
        .withIndex("by_aggregate", (q) =>
          q
            .eq("organizationId", shop.organizationId)
            .eq("aggregateType", "booking")
            .eq("aggregateId", bookingId),
        )
        .collect(),
    );

  // Normal reschedule: updateOccurrence moves flat lines eagerly; outbox
  // notifies linked bookings + standalone registrations and reschedules.
  const occ1Start = start + 10 * HOUR;
  const occ1NewStart = start + 12 * HOUR;
  const { occurrenceId: occ1 } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: occ1Start,
      endsAt: occ1Start + HOUR,
    },
  );
  const makeOccurrenceBooking = async (
    actor: Actor,
    occurrenceId: Id<"occurrences">,
    startsAt: number,
    title: string,
  ) =>
    await actor.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.flatTypeId,
      occurrenceId,
      title,
      description: "x",
      lines: [{ itemId: "ticket", startsAt, endsAt: startsAt + HOUR }],
    });
  const occBookingA = await makeOccurrenceBooking(
    ctx.tHarley,
    occ1,
    occ1Start,
    "Reschedule A",
  );
  const occBookingB = await makeOccurrenceBooking(
    shop.eve.t,
    occ1,
    occ1Start,
    "Reschedule B",
  );
  const occBookingC = await makeOccurrenceBooking(
    shop.dana.t,
    occ1,
    occ1Start,
    "Reschedule C",
  );
  await ctx.t.run((c) =>
    c.db.insert("registrations", {
      organizationId: shop.organizationId,
      occurrenceId: occ1,
      eventTypeId: shop.flatTypeId,
      participantProfileId: shop.alex.id,
      status: "registered",
    }),
  );
  await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
  await ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
    occurrenceId: occ1,
    startsAt: occ1NewStart,
    endsAt: occ1NewStart + HOUR,
  });
  const rescheduleRun = await ctx.t.action(
    internal.bookings.outbox.processDomainEvents,
    {},
  );
  expect(rescheduleRun.failed).toBe(0);
  for (const booking of [occBookingA, occBookingB, occBookingC]) {
    const lines = await ctx.t.run((c) =>
      c.db
        .query("bookingLines")
        .withIndex("by_booking", (q) => q.eq("bookingId", booking.bookingId))
        .collect(),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      startsAt: occ1NewStart,
      endsAt: occ1NewStart + HOUR,
      durationMinutes: 60,
    });
    const bookingNotifications = await notificationsForAggregate(
      "booking",
      booking.bookingId,
    );
    const rescheduledNotifications = bookingNotifications.filter(
      (n) => n.templateKey === "booking.rescheduled",
    );
    expect(rescheduledNotifications).toHaveLength(1);
    const payload = JSON.parse(
      rescheduledNotifications[0]?.payload ?? "{}",
    ) as { startsAt?: string; title?: string };
    expect(payload.startsAt).toBe(new Date(occ1NewStart).toISOString());
    const messages = await ctx.t.run(async (c) => {
      const convos = await c.db
        .query("commsConversations")
        .withIndex("by_org_linked", (q) =>
          q
            .eq("organizationId", shop.organizationId)
            .eq("linkedType", "booking")
            .eq("linkedId", String(booking.bookingId)),
        )
        .collect();
      const all = await c.db.query("commsMessages").collect();
      return all.filter((m) =>
        convos.some((conv) => conv._id === m.conversationId),
      );
    });
    expect(
      messages.some((m) => m.content.includes("Occurrence rescheduled to")),
    ).toBe(true);
  }
  const alexRescheduled = await ctx.t.run((c) =>
    c.db
      .query("notifications")
      .withIndex("by_org_aggregate", (q) =>
        q
          .eq("organizationId", shop.organizationId)
          .eq("aggregateType", "occurrence")
          .eq("aggregateId", occ1),
      )
      .collect(),
  );
  expect(
    alexRescheduled.filter(
      (n) =>
        n.templateKey === "occurrence.rescheduled" &&
        n.recipientProfileId === shop.alex.id,
    ),
  ).toHaveLength(1);
  expect(
    alexRescheduled.filter(
      (n) =>
        n.templateKey === "occurrence.rescheduled" &&
        (n.recipientProfileId === shop.harleyId ||
          n.recipientProfileId === shop.eve.id ||
          n.recipientProfileId === shop.dana.id),
    ),
  ).toHaveLength(0);
  // Stale rescheduled event (live occurrence moved again) is a no-op.
  const staleRescheduleId = await ctx.t.run((c) =>
    c.db.insert("domainEvents", {
      organizationId: shop.organizationId,
      aggregateType: "occurrence",
      aggregateId: occ1,
      eventType: "occurrence.rescheduled",
      payload: JSON.stringify({
        occurrenceId: occ1,
        eventTypeId: shop.flatTypeId,
        startsAt: occ1Start,
        endsAt: occ1Start + HOUR,
        previousStartsAt: occ1Start - HOUR,
        previousEndsAt: occ1Start,
        changed: ["startsAt", "endsAt"],
        actorProfileId: shop.dana.id,
      }),
      consumedAt: 0,
      attempts: 0,
      nextAttemptAt: 0,
    }),
  );
  expect(
    await ctx.t.mutation(internal.bookings.outbox.applyDomainEventInternal, {
      eventId: staleRescheduleId,
      now: Date.now(),
    }),
  ).toEqual({ status: "processed" });
  expect(
    (await notificationsForAggregate("booking", occBookingA.bookingId)).filter(
      (n) => n.templateKey === "booking.rescheduled",
    ),
  ).toHaveLength(1);

  // Direct reschedule event with unmoved lines patches only lines tracking
  // the previous window.
  const occ2Start = start + 20 * HOUR;
  const occ2NewStart = start + 22 * HOUR;
  const { occurrenceId: occ2 } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: occ2Start,
      endsAt: occ2Start + HOUR,
    },
  );
  const bookingD = await insertBookingRow(ctx, {
    organizationId: shop.organizationId,
    participantProfileId: shop.harleyId,
    kind: "event",
    eventTypeId: shop.flatTypeId,
    occurrenceId: occ2,
    status: "pending",
    title: "Legacy reschedule booking",
    moderationStatus: "clean",
  });
  const lineD1 = await insertLineRow(ctx, {
    organizationId: shop.organizationId,
    bookingId: bookingD,
    startsAt: occ2Start,
    endsAt: occ2Start + HOUR,
    kind: "flat",
    itemId: "ticket",
    unitName: "unit",
  });
  const lineD2 = await insertLineRow(ctx, {
    organizationId: shop.organizationId,
    bookingId: bookingD,
    startsAt: start + 24 * HOUR,
    endsAt: start + 25 * HOUR,
    kind: "flat",
    itemId: "ticket",
    unitName: "unit",
  });
  await ctx.t.run((c) =>
    c.db.patch("occurrences", occ2, {
      startsAt: occ2NewStart,
      endsAt: occ2NewStart + HOUR,
    }),
  );
  const legacyRescheduleEvent = await ctx.t.run((c) =>
    c.db.insert("domainEvents", {
      organizationId: shop.organizationId,
      aggregateType: "occurrence",
      aggregateId: occ2,
      eventType: "occurrence.rescheduled",
      payload: JSON.stringify({
        occurrenceId: occ2,
        eventTypeId: shop.flatTypeId,
        startsAt: occ2NewStart,
        endsAt: occ2NewStart + HOUR,
        previousStartsAt: occ2Start,
        previousEndsAt: occ2Start + HOUR,
        changed: ["startsAt", "endsAt"],
        actorProfileId: shop.dana.id,
      }),
      consumedAt: 0,
      attempts: 0,
      nextAttemptAt: 0,
    }),
  );
  expect(
    await ctx.t.mutation(internal.bookings.outbox.applyDomainEventInternal, {
      eventId: legacyRescheduleEvent,
      now: Date.now(),
    }),
  ).toEqual({ status: "processed" });
  const movedLineD1 = await ctx.t.run((c) => c.db.get("bookingLines", lineD1));
  expect(movedLineD1).toMatchObject({
    startsAt: occ2NewStart,
    endsAt: occ2NewStart + HOUR,
    durationMinutes: 60,
  });
  const untouchedLineD2 = await ctx.t.run((c) =>
    c.db.get("bookingLines", lineD2),
  );
  expect(untouchedLineD2).toMatchObject({
    startsAt: start + 24 * HOUR,
    endsAt: start + 25 * HOUR,
  });
  expect(
    (await notificationsForAggregate("booking", bookingD)).filter(
      (n) => n.templateKey === "booking.rescheduled",
    ),
  ).toHaveLength(1);
  expect(
    (await remindersForBooking(bookingD)).some(
      (r) => r.status === "scheduled" && r.referenceTime === occ2NewStart,
    ),
  ).toBe(true);

  // Occurrence cancellation cascade: pending linked booking transitions to
  // cancelled, completed linked booking + standalone registrant notified.
  const occ3Start = start + 30 * HOUR;
  const { occurrenceId: occ3 } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: occ3Start,
      endsAt: occ3Start + HOUR,
    },
  );
  const occBookingE = await makeOccurrenceBooking(
    ctx.tHarley,
    occ3,
    occ3Start,
    "Cancel linked pending",
  );
  const occBookingF = await insertBookingRow(ctx, {
    organizationId: shop.organizationId,
    participantProfileId: shop.eve.id,
    kind: "event",
    eventTypeId: shop.flatTypeId,
    occurrenceId: occ3,
    status: "completed",
    title: "Cancel linked completed",
  });
  await ctx.t.run(async (c) => {
    await c.db.insert("registrations", {
      organizationId: shop.organizationId,
      occurrenceId: occ3,
      eventTypeId: shop.flatTypeId,
      participantProfileId: shop.alex.id,
      status: "registered",
    });
    const wildcard = await c.db.insert("webhookEndpoints", {
      organizationId: shop.organizationId,
      url: "https://example.test/wild",
      secret: "s".repeat(32),
      active: true,
      events: ["*"],
    });
    const specific = await c.db.insert("webhookEndpoints", {
      organizationId: shop.organizationId,
      url: "https://example.test/specific",
      secret: "t".repeat(32),
      active: true,
      events: ["occurrence.cancelled"],
    });
    await c.db.insert("webhookEndpoints", {
      organizationId: shop.organizationId,
      url: "https://example.test/inactive",
      secret: "u".repeat(32),
      active: false,
      events: ["*"],
    });
    await c.db.insert("webhookEndpoints", {
      organizationId: shop.organizationId,
      url: "https://example.test/other",
      secret: "v".repeat(32),
      active: true,
      events: ["booking.created"],
    });
    return { wildcard, specific };
  });
  const endpointRows = await ctx.t.run((c) =>
    c.db.query("webhookEndpoints").collect(),
  );
  const wildcardEndpoint = endpointRows.find(
    (e) => e.url === "https://example.test/wild",
  );
  const specificEndpoint = endpointRows.find(
    (e) => e.url === "https://example.test/specific",
  );
  if (!wildcardEndpoint || !specificEndpoint) {
    throw new Error("webhook endpoints missing");
  }
  await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
  await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
    occurrenceId: occ3,
  });
  const cancelEvent = await ctx.t.run(async (c) => {
    const rows = await c.db
      .query("domainEvents")
      .withIndex("by_aggregate", (q) =>
        q.eq("aggregateType", "occurrence").eq("aggregateId", occ3),
      )
      .collect();
    return rows.find(
      (r) => r.eventType === "occurrence.cancelled" && r.consumedAt === 0,
    );
  });
  if (!cancelEvent) throw new Error("cancel event missing");
  const cancelPayload = JSON.parse(cancelEvent.payload) as {
    notifyProfileIds?: Array<string>;
  };
  expect(cancelPayload.notifyProfileIds).toEqual([shop.alex.id]);
  // Pre-existing delivery for wildcard must prevent a duplicate row.
  const preexistingDelivery = await ctx.t.run((c) =>
    c.db.insert("webhookDeliveries", {
      organizationId: shop.organizationId,
      endpointId: wildcardEndpoint._id,
      eventId: String(cancelEvent._id),
      eventType: cancelEvent.eventType,
      payload: cancelEvent.payload,
      status: "pending",
      attempts: 0,
      nextAttemptAt: 0,
    }),
  );
  await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
  expect((await bookingDoc(ctx, occBookingE.bookingId)).status).toBe(
    "cancelled",
  );
  expect((await bookingDoc(ctx, occBookingF)).status).toBe("completed");
  const occurrenceNotifications = await notificationsForAggregate(
    "occurrence",
    occ3,
  );
  expect(
    occurrenceNotifications
      .filter((n) => n.templateKey === "occurrence.cancelled")
      .map((n) => n.recipientProfileId)
      .sort(),
  ).toEqual([shop.alex.id, shop.eve.id].sort());
  const deliveries = await ctx.t.run((c) =>
    c.db.query("webhookDeliveries").collect(),
  );
  const forCancel = deliveries.filter(
    (d) => d.eventId === String(cancelEvent._id),
  );
  expect(forCancel).toHaveLength(2);
  expect(
    forCancel.filter((d) => d.endpointId === wildcardEndpoint._id),
  ).toEqual([expect.objectContaining({ _id: preexistingDelivery })]);
  const specificDelivery = forCancel.find(
    (d) => d.endpointId === specificEndpoint._id,
  );
  if (!specificDelivery) throw new Error("specific delivery missing");
  const deliveryPayload = JSON.parse(specificDelivery.payload) as Record<
    string,
    unknown
  >;
  expect(deliveryPayload).not.toHaveProperty("notifyProfileIds");
  expect(deliveryPayload).toMatchObject({
    occurrenceId: occ3,
    eventTypeId: shop.flatTypeId,
    actorProfileId: ctx.makerId,
  });
  expect(
    forCancel.some(
      (d) =>
        d.endpointId !== wildcardEndpoint._id &&
        d.endpointId !== specificEndpoint._id,
    ),
  ).toBe(false);
  // Next processing pass handles the linked booking's cancellation events.
  await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
  const linkedNotifications = await notificationsForAggregate(
    "booking",
    occBookingE.bookingId,
  );
  expect(
    linkedNotifications.filter((n) => n.templateKey === "booking.cancelled"),
  ).toHaveLength(1);
  // Stale reschedule/cancel events on non-matching live state are skipped.
  const staleCancelledReschedule = await ctx.t.run((c) =>
    c.db.insert("domainEvents", {
      organizationId: shop.organizationId,
      aggregateType: "occurrence",
      aggregateId: occ3,
      eventType: "occurrence.rescheduled",
      payload: JSON.stringify({
        occurrenceId: occ3,
        eventTypeId: shop.flatTypeId,
        startsAt: start + 32 * HOUR,
        endsAt: start + 33 * HOUR,
        previousStartsAt: start + 30 * HOUR,
        previousEndsAt: start + 31 * HOUR,
        changed: ["startsAt", "endsAt"],
        actorProfileId: shop.dana.id,
      }),
      consumedAt: 0,
      attempts: 0,
      nextAttemptAt: 0,
    }),
  );
  expect(
    await ctx.t.mutation(internal.bookings.outbox.applyDomainEventInternal, {
      eventId: staleCancelledReschedule,
      now: Date.now(),
    }),
  ).toEqual({ status: "processed" });
  const { occurrenceId: occ4 } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: start + 34 * HOUR,
      endsAt: start + 35 * HOUR,
    },
  );
  const staleScheduledCancel = await ctx.t.run((c) =>
    c.db.insert("domainEvents", {
      organizationId: shop.organizationId,
      aggregateType: "occurrence",
      aggregateId: occ4,
      eventType: "occurrence.cancelled",
      payload: JSON.stringify({
        occurrenceId: occ4,
        eventTypeId: shop.flatTypeId,
        actorProfileId: shop.dana.id,
      }),
      consumedAt: 0,
      attempts: 0,
      nextAttemptAt: 0,
    }),
  );
  expect(
    await ctx.t.mutation(internal.bookings.outbox.applyDomainEventInternal, {
      eventId: staleScheduledCancel,
      now: Date.now(),
    }),
  ).toEqual({ status: "processed" });
  expect(
    (await notificationsForAggregate("occurrence", occ4)).filter(
      (n) => n.templateKey === "occurrence.cancelled",
    ),
  ).toHaveLength(0);
  await flushScheduledFunctions(ctx.t);
});

test("availability caps: >1000 candidate lines and >1000 candidate occurrences fail closed", async () => {
  const ctx = await setupUsers();
  const shop = await setupShop(ctx, "T2 Availability Caps Lab");
  const start = nextMonday9am();
  const bookingId = await insertBookingRow(ctx, {
    organizationId: shop.organizationId,
    participantProfileId: shop.harleyId,
    kind: "event",
    eventTypeId: shop.flatTypeId,
  });
  const lineIds = await ctx.t.run(async (c) => {
    const ids: Array<Id<"bookingLines">> = [];
    for (let i = 0; i < 1001; i++) {
      ids.push(
        await c.db.insert("bookingLines", {
          organizationId: shop.organizationId,
          bookingId,
          itemId: "ticket",
          description: `cap ${i}`,
          startsAt: start + HOUR + i * 1000,
          endsAt: start + 2 * HOUR + i * 1000,
          quantity: 1,
          setupFeeCents: 0,
          timeCostCents: 0,
          materialCostCents: 0,
          lineTotalCents: 0,
          rateCents: 0,
          unitName: "unit",
          durationMinutes: 60,
        }),
      );
    }
    return ids;
  });
  expect(lineIds).toHaveLength(1001);
  await expect(
    ctx.t.query(api.bookings.availability.getBookedTimeSlots, {
      orgSlug: shop.slug,
      eventTypeId: shop.flatTypeId,
      date: start,
    }),
  ).rejects.toThrow(/Too many booked lines for the requested day/);
  await ctx.t.run(async (c) => {
    for (const id of lineIds) {
      await c.db.delete("bookingLines", id);
    }
    const seriesId = await c.db.insert("eventSeries", {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      firstStartTime: start + HOUR,
      firstEndTime: start + 2 * HOUR,
      mode: "single",
      status: "active",
    });
    for (let i = 0; i < 1001; i++) {
      await c.db.insert("occurrences", {
        organizationId: shop.organizationId,
        eventSeriesId: seriesId,
        eventTypeId: shop.flatTypeId,
        startsAt: start + HOUR + i * 1000,
        endsAt: start + 2 * HOUR + i * 1000,
        capacity: 5,
        registeredCount: 0,
        status: "scheduled",
        resourceIds: [],
        materialIds: [],
      });
    }
  });
  await expect(
    ctx.t.query(api.bookings.availability.getBookedTimeSlots, {
      orgSlug: shop.slug,
      eventTypeId: shop.flatTypeId,
      date: start,
    }),
  ).rejects.toThrow(/Too many occurrences for the requested day/);
  await flushScheduledFunctions(ctx.t);
});

test("payments cross-org isolation and DTO fallbacks (unknown recorder, duplicate proof storage)", async () => {
  const ctx = await setupUsers();
  const shop = await setupShop(ctx, "T2 Payment Org Isolation Lab");
  const start = nextMonday9am();
  const booking = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.flatTypeId,
      title: "Cross org payment booking",
      description: "x",
      lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
    },
  );
  const otherOrg = await createOrg(ctx, "T2 Other Payment Org");
  const crossOrgPayment = await insertPaymentRow(ctx, {
    organizationId: otherOrg,
    bookingId: booking.bookingId,
    amountCents: 1000,
    recordedBy: shop.dana.id,
    reference: "T2-CROSS-ORG-PAY",
  });
  expect(
    await ctx.tHarley.query(api.bookings.payments.listPayments, {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
    }),
  ).toEqual([]);
  const details = await ctx.tHarley.query(
    api.bookings.queries.getBookingDetails,
    { organizationId: shop.organizationId, bookingId: booking.bookingId },
  );
  expect(details.payments).toEqual([]);
  expect(details.receipt).toBeNull();
  await expect(
    shop.dana.t.mutation(api.bookings.payments.confirmPayment, {
      organizationId: shop.organizationId,
      paymentId: crossOrgPayment,
    }),
  ).rejects.toThrow(/Payment not found in this organization/);
  await expect(
    shop.dana.t.mutation(api.bookings.payments.amendPaymentMetadata, {
      organizationId: shop.organizationId,
      paymentId: crossOrgPayment,
      proofNote: "cross org",
    }),
  ).rejects.toThrow(/Payment not found in this organization/);
  await expect(
    shop.dana.t.mutation(api.bookings.payments.voidPayment, {
      organizationId: shop.organizationId,
      paymentId: crossOrgPayment,
    }),
  ).rejects.toThrow(/Payment not found in this organization/);
  await expect(
    shop.dana.t.mutation(api.bookings.payments.refundPayment, {
      organizationId: shop.organizationId,
      paymentId: crossOrgPayment,
      amountCents: 100,
    }),
  ).rejects.toThrow(/Payment not found in this organization/);

  // Valid payment with duplicate proof storage IDs resolves to one deduped DTO.
  const proof = await insertCleanFile(ctx.t, shop.harleyId, "dto-proof.png", {
    organizationId: shop.organizationId,
  });
  const valid = await shop.dana.t.mutation(
    api.bookings.payments.recordPayment,
    {
      organizationId: shop.organizationId,
      bookingId: booking.bookingId,
      amountCents: 1000,
      mode: "cash",
      reference: "T2-DTO-PROOF",
      proofNote: "proof note",
      proofFileIds: [proof.fileId],
    },
  );
  const paymentDoc = await ctx.t.run((c) =>
    c.db.get("payments", valid.paymentId),
  );
  if (!paymentDoc) throw new Error("payment doc missing");
  await ctx.t.run((c) =>
    c.db.patch("payments", valid.paymentId, {
      proofFileIds: [
        paymentDoc.proofFileIds[0] as Id<"_storage">,
        paymentDoc.proofFileIds[0] as Id<"_storage">,
      ],
    }),
  );
  // Payment recorded by a profile that no longer exists falls back to Unknown.
  const deletedRecorder = await createExtraUser(
    ctx,
    "t2-deleted-recorder",
    "Deleted Recorder",
    "delivered+t2deletedrecorder@resend.dev",
  );
  const unknownRecorderPayment = await insertPaymentRow(ctx, {
    organizationId: shop.organizationId,
    bookingId: booking.bookingId,
    amountCents: 500,
    recordedBy: deletedRecorder.id,
    reference: "T2-DTO-UNKNOWN-RECORDER",
  });
  await ctx.t.run((c) => c.db.delete("userProfile", deletedRecorder.id));
  const list = await ctx.tHarley.query(api.bookings.payments.listPayments, {
    organizationId: shop.organizationId,
    bookingId: booking.bookingId,
  });
  expect(list).toHaveLength(2);
  const validDto = list.find((p) => p._id === valid.paymentId);
  expect(validDto?.proofFiles).toHaveLength(1);
  expect(validDto?.proofFileIds).toEqual([proof.fileId]);
  expect(validDto?.proofFiles[0]).not.toHaveProperty("storageId");
  const unknownDto = list.find((p) => p._id === unknownRecorderPayment);
  expect(unknownDto?.recordedByName).toBe("Unknown");
  expect(unknownDto?.proofFiles).toEqual([]);
  await flushScheduledFunctions(ctx.t);
});

test("lifecycle stock deletion errors and occurrence registration scan bounds", async () => {
  const ctx = await setupUsers();
  const shop = await setupShop(ctx, "T2 Lifecycle Edge Lab");
  const start = nextMonday9am();

  // Allocation fails closed when a referenced material was deleted.
  const { materialId: deletedMaterialId } = await ctx.tMaker.mutation(
    api.catalog.materials.createMaterial,
    {
      organizationId: shop.organizationId,
      name: "T2 Deleted Material",
      category: "Filament",
      unit: "g",
      initialStockMilli: 5000,
      unitPriceCents: 100,
    },
  );
  const job = await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
    organizationId: shop.organizationId,
    kind: "service_job",
    eventTypeId: shop.fabTypeId,
    title: "Missing material allocation",
    description: "x",
    lines: [
      {
        itemId: "fab",
        startsAt: start + HOUR,
        endsAt: start + 2 * HOUR,
        materials: [{ materialId: deletedMaterialId, quantityMilli: 1000 }],
      },
    ],
  });
  await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
    organizationId: shop.organizationId,
    bookingId: job.bookingId,
    staffProfileId: shop.dana.id,
  });
  await ctx.t.run((c) => c.db.delete("catalogMaterials", deletedMaterialId));
  await expect(
    shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: job.bookingId,
      to: "approved",
    }),
  ).rejects.toThrow(/Booking material not found \(deleted\)/);
  expect(await bookingDoc(ctx, job.bookingId)).toMatchObject({
    status: "pending",
    stockAllocated: false,
  });

  // Release silently skips a material deleted after allocation.
  const { materialId: releaseMaterialId } = await ctx.tMaker.mutation(
    api.catalog.materials.createMaterial,
    {
      organizationId: shop.organizationId,
      name: "T2 Release Deleted Material",
      category: "Filament",
      unit: "g",
      initialStockMilli: 5000,
      unitPriceCents: 100,
    },
  );
  const releaseJob = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "service_job",
      eventTypeId: shop.fabTypeId,
      title: "Deleted material release",
      description: "x",
      lines: [
        {
          itemId: "fab",
          startsAt: start + 3 * HOUR,
          endsAt: start + 4 * HOUR,
          materials: [{ materialId: releaseMaterialId, quantityMilli: 1000 }],
        },
      ],
    },
  );
  await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
    organizationId: shop.organizationId,
    bookingId: releaseJob.bookingId,
    staffProfileId: shop.dana.id,
  });
  await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: releaseJob.bookingId,
    to: "approved",
  });
  await ctx.t.run((c) => c.db.delete("catalogMaterials", releaseMaterialId));
  const cancelled = await shop.dana.t.mutation(
    api.bookings.bookings.transitionBookingStatus,
    {
      organizationId: shop.organizationId,
      bookingId: releaseJob.bookingId,
      to: "cancelled",
    },
  );
  expect(cancelled.to).toBe("cancelled");
  expect(await bookingDoc(ctx, releaseJob.bookingId)).toMatchObject({
    status: "cancelled",
    stockAllocated: false,
  });

  // Occurrence reservation/seat guard scans are bounded at >100 registrations.
  const { occurrenceId } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatTypeId,
      startsAt: start + 6 * HOUR,
      endsAt: start + 7 * HOUR,
      capacity: 5,
    },
  );
  const pendingBooking = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.flatTypeId,
      occurrenceId,
      title: "Too many participant registrations",
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: start + 6 * HOUR,
          endsAt: start + 7 * HOUR,
        },
      ],
    },
  );
  await ctx.t.run(async (c) => {
    for (let i = 0; i < 100; i++) {
      await c.db.insert("registrations", {
        organizationId: shop.organizationId,
        occurrenceId,
        eventTypeId: shop.flatTypeId,
        participantProfileId: shop.harleyId,
        status: "cancelled",
      });
    }
  });
  await expect(
    shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: pendingBooking.bookingId,
      to: "approved",
    }),
  ).rejects.toThrow(
    /Too many linked registrations for this occurrence participant/,
  );
  expect((await bookingDoc(ctx, pendingBooking.bookingId)).status).toBe(
    "pending",
  );

  const approvedBooking = await shop.eve.t.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.flatTypeId,
      occurrenceId,
      title: "Too many seat regs on completion",
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: start + 6 * HOUR,
          endsAt: start + 7 * HOUR,
        },
      ],
    },
  );
  await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
    organizationId: shop.organizationId,
    bookingId: approvedBooking.bookingId,
    to: "approved",
  });
  await ctx.t.run(async (c) => {
    for (let i = 0; i < 100; i++) {
      await c.db.insert("registrations", {
        organizationId: shop.organizationId,
        occurrenceId,
        eventTypeId: shop.flatTypeId,
        participantProfileId: shop.eve.id,
        status: "cancelled",
      });
    }
  });
  await expect(
    shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: approvedBooking.bookingId,
      to: "completed",
    }),
  ).rejects.toThrow(
    /Too many linked registrations for this occurrence participant/,
  );
  expect((await bookingDoc(ctx, approvedBooking.bookingId)).status).toBe(
    "approved",
  );
  await flushScheduledFunctions(ctx.t);
});
