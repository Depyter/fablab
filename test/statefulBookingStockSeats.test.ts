// Stateful property tests for booking/stock/payment and occurrence-seat
// protocols. fast-check generates bounded operation sequences; every step
// runs through the real Convex handlers and re-checks the protocol invariants.
import * as fc from "fast-check";
import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { checkInCodeFor } from "../convex/events/helpers";
import { DAY_MS, HOUR_MS } from "./fixtures";
import { setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

enableUnmoderatedTextForTests();

const SEAT_HOLDING = new Set<Doc<"registrations">["status"]>([
  "registered",
  "confirmed",
  "checkedIn",
  "attended",
]);
const PAYABLE_STATUSES = new Set<Doc<"bookings">["status"]>([
  "pending",
  "approved",
  "completed",
]);
const TRANSFERABLE_STATUSES = new Set<Doc<"registrations">["status"]>([
  "registered",
  "confirmed",
  "waitlisted",
  "pendingApproval",
]);

function nextMorning(): number {
  const d = new Date(Date.now() + 30 * DAY_MS);
  const daysToMonday = (1 - d.getUTCDay() + 7) % 7 || 7;
  return Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate() + daysToMonday,
    1,
    0,
    0,
  );
}

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type Actor = ReturnType<Ctx["t"]["withIdentity"]>;
type BookingStatus = Doc<"bookings">["status"];

const ordered = <T extends { _id: string; _creationTime: number }>(
  rows: Array<T>,
) =>
  [...rows].sort(
    (a, b) =>
      a._creationTime - b._creationTime ||
      (a._id < b._id ? -1 : a._id > b._id ? 1 : 0),
  );

const rejCounts = new Map<string, number>();
const rejHits = (pattern: RegExp) => rejCounts.get(pattern.source) ?? 0;

async function mustReject(
  promise: Promise<unknown>,
  pattern: RegExp,
  label: string,
): Promise<void> {
  try {
    await promise;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!pattern.test(message)) {
      throw new Error(`${label}: expected ${pattern.source}, got: ${message}`);
    }
    rejCounts.set(pattern.source, (rejCounts.get(pattern.source) ?? 0) + 1);
    return;
  }
  throw new Error(`${label}: expected rejection matching ${pattern.source}`);
}

interface IsolatedOrg {
  organizationId: Id<"organizations">;
  owner: { profileId: Id<"userProfile">; actor: Actor };
  participants: Array<{ profileId: Id<"userProfile">; actor: Actor }>;
}

// Each fast-check run gets isolated profiles so per-actor rate-limit buckets
// never bleed across generated traces.
async function mkOrg(
  ctx: Ctx,
  slug: string,
  participantCount: number,
): Promise<IsolatedOrg> {
  const inserted = await ctx.t.run(async (c) => {
    const organizationId = await c.db.insert("organizations", {
      name: `Stateful ${slug}`,
      slug,
      timeZone: "Asia/Manila",
      currency: "PHP",
      status: "active",
    });
    const addUser = async (
      userId: string,
      name: string,
      role: "owner" | "member",
    ) => {
      const profileId = await c.db.insert("userProfile", {
        userId,
        name,
        email: `${userId}@example.test`,
        privileges: [],
        accountStatus: "active",
      });
      await c.db.insert("memberships", {
        organizationId,
        userProfileId: profileId,
        role,
        status: "active",
      });
      return { userId, name, profileId };
    };
    const owner = await addUser(`${slug}-owner`, `Owner ${slug}`, "owner");
    const participants: Array<Awaited<ReturnType<typeof addUser>>> = [];
    for (let i = 0; i < participantCount; i++) {
      participants.push(
        await addUser(
          `${slug}-participant-${i}`,
          `Participant ${slug} ${i}`,
          "member",
        ),
      );
    }
    return { organizationId, owner, participants };
  });
  return {
    organizationId: inserted.organizationId,
    owner: {
      profileId: inserted.owner.profileId,
      actor: ctx.t.withIdentity({
        subject: inserted.owner.userId,
        name: inserted.owner.name,
      }),
    },
    participants: inserted.participants.map((p) => ({
      profileId: p.profileId,
      actor: ctx.t.withIdentity({ subject: p.userId, name: p.name }),
    })),
  };
}

// ---------------------------------------------------------------------------
// Test 1: service-job lifecycle + stock ledger + payments model
// ---------------------------------------------------------------------------

interface ServiceSnapshot {
  material: Doc<"catalogMaterials"> | null;
  movements: Array<Doc<"stockMovements">>;
  bookings: Array<Doc<"bookings">>;
  lines: Array<Doc<"bookingLines">>;
  lineMaterials: Array<Doc<"bookingMaterials">>;
  payments: Array<Doc<"payments">>;
}

async function svcSnap(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  materialId: Id<"catalogMaterials">,
): Promise<ServiceSnapshot> {
  const raw = await ctx.t.run(async (c) => ({
    material: await c.db.get("catalogMaterials", materialId),
    movements: await c.db
      .query("stockMovements")
      .withIndex("by_material", (q) => q.eq("materialId", materialId))
      .collect(),
    bookings: await c.db
      .query("bookings")
      .withIndex("by_org_status", (q) => q.eq("organizationId", organizationId))
      .collect(),
    lines: await c.db
      .query("bookingLines")
      .withIndex("by_org_start", (q) => q.eq("organizationId", organizationId))
      .collect(),
    lineMaterials: await c.db
      .query("bookingMaterials")
      .withIndex("by_org_material", (q) =>
        q.eq("organizationId", organizationId).eq("materialId", materialId),
      )
      .collect(),
    payments: await c.db
      .query("payments")
      .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
      .collect(),
  }));
  return {
    material: raw.material,
    movements: ordered(raw.movements),
    bookings: ordered(raw.bookings),
    lines: ordered(raw.lines),
    lineMaterials: ordered(raw.lineMaterials),
    payments: ordered(raw.payments),
  };
}

const refunded = (
  payments: Array<Doc<"payments">>,
  paymentId: Id<"payments">,
) =>
  payments
    .filter(
      (r) =>
        r.kind === "refund" &&
        r.status === "recorded" &&
        r.relatedPaymentId === paymentId,
    )
    .reduce((sum, r) => sum + r.amountCents, 0);

function payTotals(
  s: ServiceSnapshot,
  bookingId: Id<"bookings">,
): { recordedNet: number; committedNet: number } {
  let recordedNet = 0;
  let committedNet = 0;
  for (const p of s.payments) {
    if (p.bookingId !== bookingId) continue;
    const signed = p.kind === "payment" ? p.amountCents : -p.amountCents;
    if (p.status === "recorded") recordedNet += signed;
    if (p.status !== "void") committedNet += signed;
  }
  return { recordedNet, committedNet };
}

function matQty(s: ServiceSnapshot, bookingId: Id<"bookings">): number {
  const lineIds = new Set(
    s.lines.filter((l) => l.bookingId === bookingId).map((l) => l._id),
  );
  return s.lineMaterials
    .filter((r) => lineIds.has(r.bookingLineId))
    .reduce((sum, r) => sum + r.quantityMilli, 0);
}

function checkSvc(
  s: ServiceSnapshot,
  organizationId: Id<"organizations">,
  materialId: Id<"catalogMaterials">,
  where: string,
): void {
  const { material } = s;
  if (!material) throw new Error(`${where}: material disappeared`);
  expect(material.organizationId, `${where}: material org`).toBe(
    organizationId,
  );
  expect(
    Number.isSafeInteger(material.currentStockMilli),
    `${where}: stock is safe integer`,
  ).toBe(true);
  expect(
    material.currentStockMilli,
    `${where}: stock >= 0`,
  ).toBeGreaterThanOrEqual(0);

  let ledgerTotal = 0n;
  for (const m of s.movements) {
    expect(m.materialId, `${where}: movement material`).toBe(materialId);
    expect(m.organizationId, `${where}: movement org`).toBe(organizationId);
    expect(
      Number.isSafeInteger(m.deltaMilli),
      `${where}: movement delta safe integer`,
    ).toBe(true);
    ledgerTotal += BigInt(m.deltaMilli);
  }
  expect(ledgerTotal, `${where}: cached stock == sum(stockMovements)`).toBe(
    BigInt(material.currentStockMilli),
  );

  for (const booking of s.bookings) {
    expect(booking.organizationId, `${where}: booking org`).toBe(
      organizationId,
    );
    expect(booking.kind, `${where}: booking kind`).toBe("service_job");
    expect(
      Number.isSafeInteger(booking.totalCents) && booking.totalCents >= 0,
      `${where}: booking total non-negative safe integer`,
    ).toBe(true);

    const lines = s.lines.filter((l) => l.bookingId === booking._id);
    let invoiceTotal = 0;
    for (const line of lines) {
      expect(line.organizationId, `${where}: line org`).toBe(organizationId);
      expect(
        line.setupFeeCents + line.timeCostCents + line.materialCostCents,
        `${where}: line components == line total`,
      ).toBe(line.lineTotalCents);
      expect(
        line.lineTotalCents,
        `${where}: line total non-negative`,
      ).toBeGreaterThanOrEqual(0);
      invoiceTotal += line.lineTotalCents;
      const matCost = s.lineMaterials
        .filter((r) => r.bookingLineId === line._id)
        .reduce((sum, r) => sum + r.lineCostCents, 0);
      expect(
        matCost,
        `${where}: line material rows sum == line material cost`,
      ).toBe(line.materialCostCents);
    }
    expect(
      invoiceTotal,
      `${where}: booking.totalCents == sum(bookingLines.lineTotalCents)`,
    ).toBe(booking.totalCents);

    const bookingPayments = s.payments.filter(
      (p) => p.bookingId === booking._id,
    );
    const paymentsById = new Map(
      bookingPayments
        .filter((p) => p.kind === "payment")
        .map((p) => [p._id, p]),
    );
    let recordedNet = 0;
    let committedNet = 0;
    for (const p of bookingPayments) {
      expect(p.organizationId, `${where}: payment org`).toBe(organizationId);
      expect(
        Number.isSafeInteger(p.amountCents) && p.amountCents > 0,
        `${where}: payment amount positive safe integer`,
      ).toBe(true);
      if (p.kind === "refund") {
        expect(p.status, `${where}: refunds recorded`).toBe("recorded");
        if (p.relatedPaymentId === undefined) {
          throw new Error(`${where}: refund missing related payment`);
        }
        const original = paymentsById.get(p.relatedPaymentId);
        if (!original) {
          throw new Error(`${where}: refund references non-payment`);
        }
        expect(original.bookingId, `${where}: refund same booking`).toBe(
          booking._id,
        );
      }
      const signed = p.kind === "payment" ? p.amountCents : -p.amountCents;
      if (p.status === "recorded") recordedNet += signed;
      if (p.status !== "void") committedNet += signed;
    }
    for (const [paymentId, p] of paymentsById) {
      expect(
        refunded(bookingPayments, paymentId),
        `${where}: refunds <= original payment`,
      ).toBeLessThanOrEqual(p.amountCents);
    }
    expect(
      booking.totalPaidCents,
      `${where}: booking.totalPaidCents == recorded payments - refunds`,
    ).toBe(recordedNet);
    expect(
      booking.totalPaidCents,
      `${where}: totalPaid >= 0`,
    ).toBeGreaterThanOrEqual(0);
    expect(
      booking.totalPaidCents,
      `${where}: totalPaid <= totalCents (never overpaid)`,
    ).toBeLessThanOrEqual(booking.totalCents);
    expect(committedNet, `${where}: committed net >= 0`).toBeGreaterThanOrEqual(
      0,
    );
    expect(
      committedNet,
      `${where}: committed net <= totalCents`,
    ).toBeLessThanOrEqual(booking.totalCents);
    if (booking.status === "paid" || booking.status === "claimed") {
      expect(
        booking.totalPaidCents,
        `${where}: paid/claimed booking fully covered`,
      ).toBe(booking.totalCents);
    }
    expect(
      booking.stockAllocated && booking.stockConsumed === true,
      `${where}: stockAllocated and stockConsumed exclusive`,
    ).toBe(false);

    const qty = matQty(s, booking._id);
    const expectedAllocation =
      booking.stockConsumed === true || booking.stockAllocated ? -qty : 0;
    const marker = `booking:${booking._id}:material:${materialId}:`;
    const actualAllocation = s.movements
      .filter((m) => (m.referenceId ?? "").includes(marker))
      .reduce((sum, m) => sum + m.deltaMilli, 0);
    expect(
      actualAllocation,
      `${where}: booking stock allocation matches flags (qty=${qty})`,
    ).toBe(expectedAllocation);
    if (booking.status === "cancelled" || booking.status === "rejected") {
      expect(
        booking.stockAllocated,
        `${where}: cancelled/rejected booking has stockAllocated false`,
      ).toBe(false);
      expect(
        booking.stockConsumed,
        `${where}: cancelled/rejected booking must not have consumed stock`,
      ).not.toBe(true);
      expect(
        actualAllocation,
        `${where}: cancelled/rejected booking net allocation movements are 0 (stock released)`,
      ).toBe(0);
    }
  }
}

const SERVICE_STAFF_EDGES: Record<
  BookingStatus,
  ReadonlyArray<BookingStatus>
> = {
  pending: ["approved", "rejected", "cancelled"],
  approved: ["completed", "cancelled", "pending"],
  rejected: ["pending"],
  cancelled: ["pending"],
  completed: ["approved"],
  paid: ["claimed", "completed"],
  claimed: ["paid"],
};

const ALL_BOOKING_STATUSES: ReadonlyArray<BookingStatus> = [
  "pending",
  "approved",
  "rejected",
  "completed",
  "cancelled",
  "paid",
  "claimed",
];

const badTarget = (
  edges: Record<BookingStatus, ReadonlyArray<BookingStatus>>,
  from: BookingStatus,
): BookingStatus =>
  ALL_BOOKING_STATUSES.find((s) => s !== from && !edges[from].includes(s)) ??
  from;

type ServiceOp =
  | { kind: "createJob"; quantityMilli: number; assignMaker: boolean }
  | { kind: "assign"; bookingRef: number }
  | { kind: "transition"; bookingRef: number; choice: number }
  | {
      kind: "recordPayment";
      bookingRef: number;
      actor: "staff" | "participant";
      mode: "cash" | "gcash";
      amountKind: "small" | "half" | "remaining" | "over" | "full";
    }
  | { kind: "confirm"; paymentRef: number }
  | { kind: "void"; paymentRef: number }
  | {
      kind: "refund";
      paymentRef: number;
      mode: "full" | "half" | "over" | "fixed";
    }
  | { kind: "paidRefundCycle"; bookingRef: number }
  | { kind: "adjustStock"; deltaMilli: number };

const serviceOpArb: fc.Arbitrary<ServiceOp> = fc.oneof(
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("createJob" as const),
      quantityMilli: fc.constantFrom(1_000, 2_000, 3_000),
      assignMaker: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("assign" as const),
      bookingRef: fc.integer({ min: 0, max: 9 }),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("transition" as const),
      bookingRef: fc.integer({ min: 0, max: 9 }),
      choice: fc.integer({ min: 0, max: 7 }),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("recordPayment" as const),
      bookingRef: fc.integer({ min: 0, max: 9 }),
      actor: fc.constantFrom("staff" as const, "participant" as const),
      mode: fc.constantFrom("cash" as const, "gcash" as const),
      amountKind: fc.constantFrom(
        "small" as const,
        "half" as const,
        "remaining" as const,
        "remaining" as const,
        "over" as const,
        "full" as const,
      ),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("confirm" as const),
      paymentRef: fc.integer({ min: 0, max: 19 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("void" as const),
      paymentRef: fc.integer({ min: 0, max: 19 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("refund" as const),
      paymentRef: fc.integer({ min: 0, max: 19 }),
      mode: fc.constantFrom(
        "full" as const,
        "half" as const,
        "over" as const,
        "fixed" as const,
      ),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("paidRefundCycle" as const),
      bookingRef: fc.integer({ min: 0, max: 9 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("adjustStock" as const),
      deltaMilli: fc.constantFrom(
        -25_000,
        -15_000,
        -10_000,
        -5_000,
        -1_000,
        1_000,
        5_000,
      ),
    }),
  },
);

const serviceOpsArb = fc.array(serviceOpArb, { minLength: 16, maxLength: 24 });

const pick = <T>(rows: Array<T>, ref: number, label: string): T => {
  const item = rows[ref % rows.length];
  if (!item) throw new Error(`no ${label} available`);
  return item;
};

// ---------------------------------------------------------------------------
// Test 2: occurrence seats + waitlist + capacity/reschedule/cancel model
// ---------------------------------------------------------------------------

interface SeatSnapshot {
  occurrence: Doc<"occurrences">;
  registrations: Array<Doc<"registrations">>;
  bookings: Array<Doc<"bookings">>;
  lines: Array<Doc<"bookingLines">>;
}

async function seatSnap(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  occurrenceId: Id<"occurrences">,
): Promise<SeatSnapshot> {
  const raw = await ctx.t.run(async (c) => ({
    occurrence: await c.db.get("occurrences", occurrenceId),
    registrations: await c.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occurrenceId),
      )
      .collect(),
    bookings: await c.db
      .query("bookings")
      .withIndex("by_org_status", (q) => q.eq("organizationId", organizationId))
      .collect(),
    lines: await c.db
      .query("bookingLines")
      .withIndex("by_org_start", (q) => q.eq("organizationId", organizationId))
      .collect(),
  }));
  if (!raw.occurrence) throw new Error("occurrence disappeared");
  return {
    occurrence: raw.occurrence,
    registrations: ordered(raw.registrations),
    bookings: ordered(raw.bookings),
    lines: ordered(raw.lines),
  };
}

const liveSeats = (s: SeatSnapshot) =>
  s.registrations.filter((r) => SEAT_HOLDING.has(r.status)).length;

const activeRegFor = (
  s: SeatSnapshot,
  participantProfileId: Id<"userProfile">,
) =>
  s.registrations.find(
    (r) =>
      r.participantProfileId === participantProfileId &&
      r.status !== "cancelled",
  );

const managed = (
  bookings: Array<Doc<"bookings">>,
  reg: Doc<"registrations">,
) => {
  const b = bookings.find((row) => row._id === reg.bookingId);
  return b !== undefined && b.status !== "cancelled" && b.status !== "rejected";
};

const own = (r: Doc<"registrations">) => ({
  status: r.status,
  participantProfileId: r.participantProfileId,
  bookingId: r.bookingId,
  formResponses: r.formResponses,
  checkInCode: r.checkInCode,
});

function checkSeat(
  s: SeatSnapshot,
  organizationId: Id<"organizations">,
  where: string,
): void {
  const { occurrence, registrations, bookings, lines } = s;
  expect(occurrence.organizationId, `${where}: occurrence org`).toBe(
    organizationId,
  );
  expect(
    occurrence.status === "scheduled" ||
      occurrence.status === "cancelled" ||
      occurrence.status === "completed",
    `${where}: valid occurrence status`,
  ).toBe(true);
  expect(
    Number.isSafeInteger(occurrence.capacity) && occurrence.capacity >= 1,
    `${where}: capacity positive integer`,
  ).toBe(true);
  const liveSeats = registrations.filter((r) => SEAT_HOLDING.has(r.status));
  expect(
    occurrence.registeredCount,
    `${where}: registeredCount == live seat-holding registrations`,
  ).toBe(liveSeats.length);
  expect(liveSeats.length, `${where}: seats <= capacity`).toBeLessThanOrEqual(
    occurrence.capacity,
  );
  expect(
    occurrence.registeredCount,
    `${where}: registeredCount <= capacity`,
  ).toBeLessThanOrEqual(occurrence.capacity);

  const bookingsById = new Map(bookings.map((b) => [b._id, b]));
  for (const reg of registrations) {
    expect(reg.occurrenceId, `${where}: reg occurrence`).toBe(occurrence._id);
    expect(reg.organizationId, `${where}: reg org`).toBe(organizationId);
    expect(reg.eventTypeId, `${where}: reg event type`).toBe(
      occurrence.eventTypeId,
    );
    if (reg.bookingId !== undefined) {
      const booking = bookingsById.get(reg.bookingId);
      if (!booking) {
        throw new Error(`${where}: registration references missing booking`);
      }
      expect(booking.occurrenceId, `${where}: linked booking occurrence`).toBe(
        occurrence._id,
      );
      if (
        booking.status !== "cancelled" &&
        booking.status !== "rejected" &&
        reg.status !== "cancelled"
      ) {
        expect(
          reg.participantProfileId,
          `${where}: active linked reg matches booking participant`,
        ).toBe(booking.participantProfileId);
      }
    }
  }

  for (const booking of bookings) {
    expect(booking.organizationId, `${where}: booking org`).toBe(
      organizationId,
    );
    expect(booking.kind, `${where}: booking kind`).toBe("event");
    expect(booking.occurrenceId, `${where}: booking occurrence`).toBe(
      occurrence._id,
    );
    const invoice = lines
      .filter((l) => l.bookingId === booking._id)
      .reduce((sum, l) => sum + l.lineTotalCents, 0);
    expect(invoice, `${where}: booking invoice == sum(lines)`).toBe(
      booking.totalCents,
    );
    const activeLinked = registrations.filter(
      (r) => r.bookingId === booking._id && r.status !== "cancelled",
    );
    expect(
      activeLinked.length,
      `${where}: at most one active registration per booking`,
    ).toBeLessThanOrEqual(1);
    if (booking.status !== "cancelled" && booking.status !== "rejected") {
      for (const reg of activeLinked) {
        expect(
          reg.participantProfileId,
          `${where}: active linked registration owned by booking participant`,
        ).toBe(booking.participantProfileId);
      }
    }
  }

  if (
    occurrence.status === "scheduled" &&
    occurrence.startsAt > Date.now() &&
    liveSeats.length < occurrence.capacity
  ) {
    const waitlisted = registrations.filter((r) => r.status === "waitlisted");
    expect(
      waitlisted.length,
      `${where}: no waitlisted registration while a seat is open`,
    ).toBe(0);
  }
}

const EVENT_STAFF_EDGES: Record<BookingStatus, ReadonlyArray<BookingStatus>> = {
  pending: ["approved", "rejected", "cancelled"],
  approved: ["completed", "cancelled", "pending"],
  rejected: ["pending"],
  cancelled: ["pending"],
  completed: ["approved"],
  paid: ["completed"],
  claimed: [],
};

type SeatOp =
  | { kind: "register"; participantIndex: number }
  | { kind: "cancelReg"; registrationRef: number }
  | { kind: "transferReg"; registrationRef: number; targetIndex: number }
  | { kind: "createEventBooking"; participantIndex: number }
  | { kind: "eventTransition"; bookingRef: number; choice: number }
  | { kind: "reschedule"; slot: number }
  | { kind: "capacity"; capacity: number }
  | { kind: "cancelOccurrence" }
  | {
      kind: "attackLinked";
      registrationRef: number;
      operation: "cancel" | "transfer" | "approve" | "reject";
      targetIndex: number;
    };

const seatOpArb: fc.Arbitrary<SeatOp> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("register" as const),
      participantIndex: fc.integer({ min: 0, max: 2 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("cancelReg" as const),
      registrationRef: fc.integer({ min: 0, max: 9 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("transferReg" as const),
      registrationRef: fc.integer({ min: 0, max: 9 }),
      targetIndex: fc.integer({ min: 0, max: 2 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("createEventBooking" as const),
      participantIndex: fc.integer({ min: 0, max: 2 }),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("eventTransition" as const),
      bookingRef: fc.integer({ min: 0, max: 9 }),
      choice: fc.integer({ min: 0, max: 7 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("reschedule" as const),
      slot: fc.integer({ min: 0, max: 4 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("capacity" as const),
      capacity: fc.integer({ min: 1, max: 4 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("cancelOccurrence" as const) }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("attackLinked" as const),
      registrationRef: fc.integer({ min: 0, max: 9 }),
      operation: fc.constantFrom(
        "cancel" as const,
        "transfer" as const,
        "approve" as const,
        "reject" as const,
      ),
      targetIndex: fc.integer({ min: 0, max: 2 }),
    }),
  },
);

const seatOpsArb = fc.array(seatOpArb, { minLength: 12, maxLength: 20 });

describe("stateful booking stock and seats (fast-check)", () => {
  test("service-job lifecycle, stock ledger, payments and refunds preserve invariants", async () => {
    rejCounts.clear();
    const ctx = await setupUsers();
    let nextRun = 0;
    let nextBookingTitle = 0;
    let nextPaymentReference = 0;
    const coverage = {
      createdJobs: 0,
      assigns: 0,
      approvalsWithStock: 0,
      releasesWithStock: 0,
      completions: 0,
      rewinds: 0,
      statusChanges: 0,
      recordedPayments: 0,
      unverifiedPayments: 0,
      confirms: 0,
      voids: 0,
      refunds: 0,
      refundReverts: 0,
      autoPaid: 0,
      stockAdjustments: 0,
    };

    await fc.assert(
      fc.property(serviceOpsArb, async (ops) => {
        const runId = nextRun++;
        const org = await mkOrg(ctx, `stateful-service-${runId}`, 1);
        const owner = org.owner.actor;
        const participant = org.participants[0];
        if (!participant) throw new Error("missing participant");
        const { organizationId } = org;

        const { materialId } = await owner.mutation(
          api.catalog.mutations.createMaterial,
          {
            organizationId,
            name: `Stateful Resin ${runId}`,
            category: "Filament",
            unit: "g",
            initialStockMilli: 20_000,
            unitPriceCents: 200,
            costPerUnitCents: 100,
          },
        );
        const { priceBookId } = await owner.mutation(
          api.catalog.mutations.createPriceBook,
          {
            organizationId,
            name: `Stateful Service Book ${runId}`,
            currency: "PHP",
          },
        );
        await owner.mutation(api.catalog.mutations.addPriceItem, {
          organizationId,
          priceBookId,
          itemId: "job",
          kind: "time",
          setupFeeCents: 10_000,
          timeRateCents: 20_000,
          unitName: "hour",
        });
        const { eventTypeId } = await owner.mutation(
          api.events.mutations.createEventType,
          {
            organizationId,
            name: `Stateful Service Type ${runId}`,
            slug: `stateful-service-type-${runId}`,
            description: "stateful service fixture",
            timeZone: "Asia/Manila",
            durationMinutes: 60,
            capacity: 5,
            priceBookId,
          },
        );
        const baseStart = nextMorning();
        let slotIndex = 0;

        const transition = (bookingId: Id<"bookings">, to: BookingStatus) =>
          owner.mutation(api.bookings.mutations.transitionBookingStatus, {
            organizationId,
            bookingId,
            to,
          });
        const confirmPay = (paymentId: Id<"payments">) =>
          owner.mutation(api.bookings.mutations.confirmPayment, {
            organizationId,
            paymentId,
          });
        const voidPay = (paymentId: Id<"payments">) =>
          owner.mutation(api.bookings.mutations.voidPayment, {
            organizationId,
            paymentId,
          });
        const refundPay = (
          paymentId: Id<"payments">,
          amountCents: number,
          reference?: string,
        ) =>
          owner.mutation(api.bookings.mutations.refundPayment, {
            organizationId,
            paymentId,
            amountCents,
            ...(reference ? { reference } : {}),
          });

        const createJob = async (
          quantityMilli: number,
          assignMaker: boolean,
        ) => {
          const start = baseStart + slotIndex++ * 2 * HOUR_MS;
          const created = await participant.actor.mutation(
            api.bookings.mutations.createBooking,
            {
              organizationId,
              kind: "service_job",
              eventTypeId,
              title: `Stateful Job ${runId}-${nextBookingTitle++}`,
              description: "stateful property booking",
              lines: [
                {
                  itemId: "job",
                  startsAt: start,
                  endsAt: start + HOUR_MS,
                  materials: [{ materialId, quantityMilli }],
                },
              ],
            },
          );
          const expectedTotal = 30_000 + (quantityMilli * 200) / 1_000;
          expect(created.totalCents, "created booking total").toBe(
            expectedTotal,
          );
          if (assignMaker) {
            await owner.mutation(api.bookings.mutations.assignStaff, {
              organizationId,
              bookingId: created.bookingId,
              staffProfileId: org.owner.profileId,
            });
          }
          coverage.createdJobs++;
          return created;
        };

        await createJob(2_000, true);

        const assertAll = async (w: string) => {
          const s = await svcSnap(ctx, organizationId, materialId);
          checkSvc(s, organizationId, materialId, w);
          return s;
        };

        await assertAll("init");

        for (const [index, op] of ops.entries()) {
          const w = `${JSON.stringify(op)}@${index}`;
          const reject = (p: Promise<unknown>, pat: RegExp) =>
            mustReject(p, pat, w);
          const s = await assertAll(w);
          const pickBooking = (ref: number) => pick(s.bookings, ref, "booking");
          const pickPayment = (ref: number) => pick(s.payments, ref, "payment");

          if (op.kind === "createJob") {
            const created = await createJob(op.quantityMilli, op.assignMaker);
            expect(created.totalCents).toBeGreaterThan(0);
          } else if (op.kind === "assign") {
            const booking = pickBooking(op.bookingRef);
            await owner.mutation(api.bookings.mutations.assignStaff, {
              organizationId,
              bookingId: booking._id,
              staffProfileId: org.owner.profileId,
            });
            coverage.assigns++;
          } else if (op.kind === "transition") {
            const booking = pickBooking(op.bookingRef);
            const from = booking.status;
            const options = [...SERVICE_STAFF_EDGES[from], from];
            const to =
              op.choice === 7
                ? badTarget(SERVICE_STAFF_EDGES, from)
                : (options[op.choice % options.length] ?? from);
            if (to === from) {
              expect(await transition(booking._id, to), w).toEqual({
                from,
                to: from,
                changed: false,
                registrationStatus: null,
              });
            } else if (!SERVICE_STAFF_EDGES[from].includes(to)) {
              await reject(transition(booking._id, to), /Invalid transition/);
            } else if (
              from === "pending" &&
              to === "approved" &&
              (!booking.assignedStaffProfileId ||
                booking.assignedStaffProfileId === booking.participantProfileId)
            ) {
              await reject(transition(booking._id, to), /makerAssigned/);
            } else if (
              from === "pending" &&
              to === "approved" &&
              !booking.stockAllocated &&
              booking.stockConsumed !== true &&
              matQty(s, booking._id) > (s.material?.currentStockMilli ?? 0)
            ) {
              await reject(transition(booking._id, to), /Insufficient stock/);
            } else {
              const totals = payTotals(s, booking._id);
              const expectedFinal: BookingStatus =
                to === "completed" &&
                totals.recordedNet >= booking.totalCents &&
                booking.totalCents > 0
                  ? "paid"
                  : to;
              expect(await transition(booking._id, to), w).toMatchObject({
                from,
                to: expectedFinal,
                changed: true,
              });
              coverage.statusChanges++;
              if (
                from === "pending" &&
                to === "approved" &&
                !booking.stockAllocated &&
                booking.stockConsumed !== true
              ) {
                coverage.approvalsWithStock++;
              }
              if (
                (to === "cancelled" || to === "rejected") &&
                booking.stockAllocated
              ) {
                coverage.releasesWithStock++;
              }
              if (to === "completed") coverage.completions++;
              if (
                (from === "completed" && to === "approved") ||
                (from === "rejected" && to === "pending") ||
                (from === "cancelled" && to === "pending") ||
                (from === "approved" && to === "pending")
              ) {
                coverage.rewinds++;
              }
              if (expectedFinal === "paid" && to !== "paid")
                coverage.autoPaid++;
            }
          } else if (op.kind === "recordPayment") {
            const booking = pickBooking(op.bookingRef);
            const totals = payTotals(s, booking._id);
            const remaining = booking.totalCents - totals.committedNet;
            const amountCents =
              op.amountKind === "small"
                ? 1_000
                : op.amountKind === "half"
                  ? Math.max(1, Math.floor(remaining / 2))
                  : op.amountKind === "remaining"
                    ? remaining
                    : op.amountKind === "over"
                      ? remaining + 1
                      : booking.totalCents;
            const actor = op.actor === "staff" ? owner : participant.actor;
            const call = actor.mutation(api.bookings.mutations.recordPayment, {
              organizationId,
              bookingId: booking._id,
              amountCents,
              mode: op.mode,
              reference: `stateful-pay-${runId}-${index}-${nextPaymentReference++}`,
            });
            if (amountCents <= 0) {
              await reject(call, /amountCents must be positive/);
            } else if (!PAYABLE_STATUSES.has(booking.status)) {
              await reject(call, /cannot receive payments/);
            } else if (amountCents > remaining) {
              await reject(
                call,
                /Payment exceeds the remaining booking balance/,
              );
            } else {
              const result = await call;
              const staff = op.actor === "staff";
              const expectedTotalPaid =
                totals.recordedNet + (staff ? amountCents : 0);
              const expectedBookingStatus =
                staff &&
                booking.status === "completed" &&
                expectedTotalPaid >= booking.totalCents
                  ? "paid"
                  : booking.status;
              expect(result, w).toMatchObject({
                totalPaidCents: expectedTotalPaid,
                bookingStatus: expectedBookingStatus,
                paymentStatus: staff ? "recorded" : "unverified",
              });
              if (staff) coverage.recordedPayments++;
              else coverage.unverifiedPayments++;
              if (
                expectedBookingStatus === "paid" &&
                booking.status !== "paid"
              ) {
                coverage.autoPaid++;
              }
            }
          } else if (op.kind === "confirm") {
            if (s.payments.length === 0) {
              await assertAll(w);
              continue;
            }
            const payment = pickPayment(op.paymentRef);
            const booking = s.bookings.find((r) => r._id === payment.bookingId);
            if (!booking) throw new Error("payment booking missing");
            const totals = payTotals(s, booking._id);
            if (payment.status !== "unverified") {
              await reject(confirmPay(payment._id), /not unverified/);
            } else if (!PAYABLE_STATUSES.has(booking.status)) {
              await reject(confirmPay(payment._id), /Cannot confirm a payment/);
            } else {
              const expectedTotalPaid =
                totals.recordedNet + payment.amountCents;
              const expectedBookingStatus =
                booking.status === "completed" &&
                expectedTotalPaid >= booking.totalCents
                  ? "paid"
                  : booking.status;
              expect(await confirmPay(payment._id), w).toMatchObject({
                paymentId: payment._id,
                totalPaidCents: expectedTotalPaid,
                bookingStatus: expectedBookingStatus,
              });
              coverage.confirms++;
              if (expectedBookingStatus === "paid") coverage.autoPaid++;
            }
          } else if (op.kind === "void") {
            if (s.payments.length === 0) {
              await assertAll(w);
              continue;
            }
            const payment = pickPayment(op.paymentRef);
            const booking = s.bookings.find((r) => r._id === payment.bookingId);
            if (!booking) throw new Error("payment booking missing");
            const totals = payTotals(s, booking._id);
            if (payment.kind !== "payment") {
              await reject(
                voidPay(payment._id),
                /Only payment rows can be voided/,
              );
            } else if (payment.status === "void") {
              expect(await voidPay(payment._id), w).toEqual({
                paymentId: payment._id,
                status: "void",
                totalPaidCents: booking.totalPaidCents,
              });
            } else if (payment.status !== "unverified") {
              await reject(
                voidPay(payment._id),
                /only unverified payments can be voided/i,
              );
            } else {
              expect(await voidPay(payment._id), w).toEqual({
                paymentId: payment._id,
                status: "void",
                totalPaidCents: totals.recordedNet,
              });
              coverage.voids++;
            }
          } else if (op.kind === "refund") {
            if (s.payments.length === 0) {
              await assertAll(w);
              continue;
            }
            const payment = pickPayment(op.paymentRef);
            const booking = s.bookings.find((r) => r._id === payment.bookingId);
            if (!booking) throw new Error("payment booking missing");
            const totals = payTotals(s, booking._id);
            if (payment.kind !== "payment" || payment.status !== "recorded") {
              await reject(
                refundPay(payment._id, 100),
                /Only a recorded payment can be refunded/,
              );
            } else if (booking.status === "claimed") {
              await reject(refundPay(payment._id, 100), /claimed booking/i);
            } else {
              const refundable =
                payment.amountCents - refunded(s.payments, payment._id);
              const amountCents =
                op.mode === "full"
                  ? refundable
                  : op.mode === "half"
                    ? Math.max(1, Math.floor(refundable / 2))
                    : op.mode === "over"
                      ? refundable + 1
                      : 1_000;
              if (amountCents <= 0 || amountCents > refundable) {
                await reject(
                  refundPay(payment._id, amountCents),
                  /Refund amount must be in/,
                );
              } else {
                const result = await refundPay(
                  payment._id,
                  amountCents,
                  `stateful-refund-${runId}-${index}-${nextPaymentReference++}`,
                );
                expect(result.totalPaidCents, w).toBe(
                  totals.recordedNet - amountCents,
                );
                coverage.refunds++;
                if (booking.status === "paid") {
                  const updated = await ctx.t.run((c) =>
                    c.db.get("bookings", booking._id),
                  );
                  expect(updated?.status, w).toBe("completed");
                  coverage.refundReverts++;
                }
              }
            }
          } else if (op.kind === "paidRefundCycle") {
            const completed = s.bookings.filter(
              (r) => r.status === "completed",
            );
            let candidate =
              completed[op.bookingRef % Math.max(completed.length, 1)];
            if (!candidate) {
              const approved = s.bookings.filter(
                (r) => r.status === "approved",
              );
              candidate =
                approved[op.bookingRef % Math.max(approved.length, 1)];
              if (candidate) {
                const res = await transition(candidate._id, "completed");
                coverage.statusChanges++;
                coverage.completions++;
                if (res.to === "paid") coverage.autoPaid++;
              }
            }
            if (!candidate) {
              await assertAll(w);
              continue;
            }
            const cycleBookingId = candidate._id;
            let working = await assertAll(`${w}:cycle-start`);
            const cycleBooking = working.bookings.find(
              (r) => r._id === cycleBookingId,
            );
            if (!cycleBooking) throw new Error("cycle booking disappeared");
            let totals = payTotals(working, cycleBookingId);
            let paid = cycleBooking.status === "paid";
            for (const p of working.payments.filter(
              (row) =>
                row.bookingId === cycleBookingId && row.status === "unverified",
            )) {
              if (paid) break;
              const res = await confirmPay(p._id);
              totals = {
                recordedNet: totals.recordedNet + p.amountCents,
                committedNet: totals.committedNet,
              };
              expect(res.totalPaidCents, w).toBe(totals.recordedNet);
              coverage.confirms++;
              if (res.bookingStatus === "paid") {
                paid = true;
                coverage.autoPaid++;
              }
            }
            if (!paid) {
              const remaining = cycleBooking.totalCents - totals.committedNet;
              if (remaining <= 0) {
                throw new Error(
                  `${w}: unpaid completed booking has no balance`,
                );
              }
              const res = await owner.mutation(
                api.bookings.mutations.recordPayment,
                {
                  organizationId,
                  bookingId: cycleBookingId,
                  amountCents: remaining,
                  mode: "cash",
                  reference: `stateful-cycle-${runId}-${index}-${nextPaymentReference++}`,
                },
              );
              expect(res.bookingStatus, w).toBe("paid");
              expect(res.totalPaidCents, w).toBe(cycleBooking.totalCents);
              coverage.recordedPayments++;
              coverage.autoPaid++;
            }
            working = await svcSnap(ctx, organizationId, materialId);
            expect(
              working.bookings.find((r) => r._id === cycleBookingId)?.status,
              w,
            ).toBe("paid");
            totals = payTotals(working, cycleBookingId);
            const refundablePair = working.payments
              .filter(
                (p) =>
                  p.bookingId === cycleBookingId &&
                  p.kind === "payment" &&
                  p.status === "recorded",
              )
              .map((p) => ({
                payment: p,
                available: p.amountCents - refunded(working.payments, p._id),
              }))
              .find((x) => x.available > 0);
            if (!refundablePair) {
              throw new Error(`${w}: no refundable payment on paid booking`);
            }
            const refund = await refundPay(
              refundablePair.payment._id,
              refundablePair.available,
              `stateful-cycle-refund-${runId}-${index}-${nextPaymentReference++}`,
            );
            expect(refund.totalPaidCents, w).toBe(
              totals.recordedNet - refundablePair.available,
            );
            coverage.refunds++;
            coverage.refundReverts++;
            const reverted = await ctx.t.run((c) =>
              c.db.get("bookings", cycleBookingId),
            );
            expect(reverted?.status, w).toBe("completed");
          } else {
            const nextStock =
              (s.material?.currentStockMilli ?? 0) + op.deltaMilli;
            const call = owner.mutation(api.catalog.mutations.adjustStock, {
              organizationId,
              materialId,
              deltaMilli: op.deltaMilli,
              reason: "adjustment",
            });
            if (nextStock < 0) {
              await reject(call, /Insufficient stock/);
            } else {
              expect((await call).currentStockMilli, w).toBe(nextStock);
              coverage.stockAdjustments++;
            }
          }

          await assertAll(w);
        }
      }),
      { seed: 20261225, numRuns: 16 },
    );

    for (const [key, count] of Object.entries(coverage)) {
      if (key === "createdJobs") expect(count, key).toBeGreaterThan(1);
      else if (key !== "completions") expect(count, key).toBeGreaterThan(0);
    }
    expect(coverage.completions + coverage.autoPaid).toBeGreaterThan(0);
    expect(rejHits(/makerAssigned/)).toBeGreaterThan(0);
    expect(rejHits(/Insufficient stock/)).toBeGreaterThan(0);
    expect(
      rejHits(/Payment exceeds the remaining booking balance/),
    ).toBeGreaterThan(0);
    expect(rejHits(/Refund amount must be in/)).toBeGreaterThan(0);
  }, 60_000);

  test("event occurrence seats, waitlist promotion, transfer and direct mutation guards preserve invariants", async () => {
    rejCounts.clear();
    const ctx = await setupUsers();
    let nextRun = 0;
    let nextTitle = 0;
    const baseStart = nextMorning();
    const coverage = {
      registrations: 0,
      waitlistedRegistrations: 0,
      cancellations: 0,
      promotions: 0,
      transfers: 0,
      eventBookings: 0,
      waitlistedBookings: 0,
      transitions: 0,
      managedAttacks: 0,
      reschedules: 0,
      capacityChanges: 0,
      capacityPromotions: 0,
      occurrenceCancels: 0,
    };

    await fc.assert(
      fc.property(seatOpsArb, async (ops) => {
        const runId = nextRun++;
        const org = await mkOrg(ctx, `stateful-seats-${runId}`, 3);
        const { organizationId, participants } = org;
        const owner = org.owner.actor;
        if (participants.length !== 3)
          throw new Error("expected three participants");
        const actorFor = (profileId: Id<"userProfile">): Actor =>
          participants.find((p) => p.profileId === profileId)?.actor ?? owner;

        const { priceBookId } = await owner.mutation(
          api.catalog.mutations.createPriceBook,
          {
            organizationId,
            name: `Stateful Seat Book ${runId}`,
            currency: "PHP",
          },
        );
        await owner.mutation(api.catalog.mutations.addPriceItem, {
          organizationId,
          priceBookId,
          itemId: "ticket",
          kind: "flat",
          amountCents: 12_000,
        });
        const { eventTypeId } = await owner.mutation(
          api.events.mutations.createEventType,
          {
            organizationId,
            name: `Stateful Seat Event ${runId}`,
            slug: `stateful-seat-event-${runId}`,
            description: "stateful seat fixture",
            timeZone: "Asia/Manila",
            durationMinutes: 60,
            capacity: 2,
            priceBookId,
          },
        );
        const { occurrenceId } = await owner.mutation(
          api.events.mutations.createOccurrence,
          {
            organizationId,
            eventTypeId,
            startsAt: baseStart,
            endsAt: baseStart + HOUR_MS,
            capacity: 2,
          },
        );

        const assertAll = async (w: string) => {
          const s = await seatSnap(ctx, organizationId, occurrenceId);
          checkSeat(s, organizationId, w);
          return s;
        };
        const registerOcc = (actor: Actor) =>
          actor.mutation(api.events.mutations.registerForOccurrence, {
            organizationId,
            occurrenceId,
          });
        const cancelReg = (actor: Actor, registrationId: Id<"registrations">) =>
          actor.mutation(api.events.mutations.cancelRegistration, {
            organizationId,
            registrationId,
          });
        const transferReg = (
          actor: Actor,
          registrationId: Id<"registrations">,
          targetProfileId: Id<"userProfile">,
        ) =>
          actor.mutation(api.events.mutations.transferRegistration, {
            organizationId,
            registrationId,
            targetProfileId,
          });
        const updateOcc = (patch: {
          startsAt?: number;
          endsAt?: number;
          capacity?: number;
        }) =>
          owner.mutation(api.events.mutations.updateOccurrence, {
            organizationId,
            occurrenceId,
            ...patch,
          });
        const transitionBooking = (
          bookingId: Id<"bookings">,
          to: BookingStatus,
        ) =>
          owner.mutation(api.bookings.mutations.transitionBookingStatus, {
            organizationId,
            bookingId,
            to,
          });

        await assertAll("init");

        for (const [index, op] of ops.entries()) {
          const w = `${JSON.stringify(op)}@${index}`;
          const reject = (p: Promise<unknown>, pat: RegExp) =>
            mustReject(p, pat, w);
          const s = await assertAll(w);
          const pickReg = (ref: number) =>
            pick(s.registrations, ref, "registration");
          const pickBooking = (ref: number) => pick(s.bookings, ref, "booking");
          const occ = s.occurrence;
          const open = occ.status === "scheduled" && occ.startsAt > Date.now();

          if (op.kind === "register") {
            const p = pick(participants, op.participantIndex, "participant");
            const existing = activeRegFor(s, p.profileId);
            if (!open) {
              await reject(
                registerOcc(p.actor),
                /not open for registration|already started/,
              );
            } else if (existing) {
              await reject(
                registerOcc(p.actor),
                /already has an active registration/,
              );
            } else {
              const expectedStatus =
                liveSeats(s) < occ.capacity ? "registered" : "waitlisted";
              const result = await registerOcc(p.actor);
              expect(result.status, w).toBe(expectedStatus);
              coverage.registrations++;
              if (expectedStatus === "waitlisted")
                coverage.waitlistedRegistrations++;
            }
          } else if (op.kind === "cancelReg") {
            if (s.registrations.length === 0) {
              await assertAll(w);
              continue;
            }
            const reg = pickReg(op.registrationRef);
            const caller = actorFor(reg.participantProfileId);
            if (managed(s.bookings, reg)) {
              await reject(
                cancelReg(caller, reg._id),
                /managed by a linked booking/,
              );
            } else if (reg.status === "cancelled") {
              expect(
                (await cancelReg(caller, reg._id)).promotedRegistrationId,
                w,
              ).toBe(null);
              coverage.cancellations++;
            } else {
              const waitlisted = s.registrations.filter(
                (r) => r.status === "waitlisted" && r._id !== reg._id,
              );
              const expectedPromoted =
                SEAT_HOLDING.has(reg.status) &&
                open &&
                waitlisted.length > 0 &&
                liveSeats(s) - 1 < occ.capacity
                  ? waitlisted[0]?._id
                  : undefined;
              const result = await cancelReg(caller, reg._id);
              expect(result.promotedRegistrationId, w).toBe(
                expectedPromoted ?? null,
              );
              coverage.cancellations++;
              if (result.promotedRegistrationId !== null) coverage.promotions++;
            }
          } else if (op.kind === "transferReg") {
            if (s.registrations.length === 0) {
              await assertAll(w);
              continue;
            }
            const reg = pickReg(op.registrationRef);
            const target = pick(
              participants,
              op.targetIndex,
              "target participant",
            );
            const caller = actorFor(reg.participantProfileId);
            const targetHasActive =
              activeRegFor(s, target.profileId) !== undefined;
            const beforeOwnership = own(reg);
            const call = transferReg(caller, reg._id, target.profileId);

            if (target.profileId === reg.participantProfileId) {
              await reject(call, /Target is already the participant/);
            } else if (!open) {
              await reject(call, /not open for transfer|already started/);
            } else if (managed(s.bookings, reg)) {
              await reject(call, /managed by a linked booking/);
              const after = await ctx.t.run((c) =>
                c.db.get("registrations", reg._id),
              );
              expect(after, w).not.toBeNull();
              if (after) {
                expect(own(after), w).toEqual(beforeOwnership);
              }
            } else if (!TRANSFERABLE_STATUSES.has(reg.status)) {
              await reject(call, /Cannot transfer a registration/);
            } else if (targetHasActive) {
              await reject(call, /not eligible/);
            } else {
              const result = await call;
              expect(result.status, w).toBe(reg.status);
              const after = await ctx.t.run((c) =>
                c.db.get("registrations", reg._id),
              );
              expect(after, w).not.toBeNull();
              if (after) {
                expect(after.status, w).toBe(reg.status);
                expect(after.participantProfileId, w).toBe(target.profileId);
                expect(after.bookingId, w).toBe(beforeOwnership.bookingId);
                expect(after.formResponses, w).toBeUndefined();
                expect(after.checkInCode, w).toBe(
                  checkInCodeFor(reg._id, target.profileId),
                );
                expect(after.checkInCode, w).not.toBe(
                  beforeOwnership.checkInCode,
                );
              }
              coverage.transfers++;
            }
          } else if (op.kind === "createEventBooking") {
            const p = pick(participants, op.participantIndex, "participant");
            const existing = activeRegFor(s, p.profileId);
            const call = p.actor.mutation(
              api.bookings.mutations.createBooking,
              {
                organizationId,
                kind: "event",
                eventTypeId,
                occurrenceId,
                title: `Stateful Seat Booking ${runId}-${nextTitle++}`,
                description: "stateful seat booking",
                lines: [
                  {
                    itemId: "ticket",
                    startsAt: occ.startsAt,
                    endsAt: occ.endsAt,
                  },
                ],
              },
            );
            if (!open) {
              await reject(call, /not open for registration|already started/);
            } else if (existing) {
              await reject(call, /already has an active registration/);
            } else {
              const expectedRegStatus =
                liveSeats(s) < occ.capacity ? "registered" : "waitlisted";
              const result = await call;
              expect(result.totalCents, w).toBe(12_000);
              expect(result.registrationStatus, w).toBe(expectedRegStatus);
              coverage.eventBookings++;
              if (expectedRegStatus === "waitlisted")
                coverage.waitlistedBookings++;
            }
          } else if (op.kind === "eventTransition") {
            if (s.bookings.length === 0) {
              await assertAll(w);
              continue;
            }
            const booking = pickBooking(op.bookingRef);
            const from = booking.status;
            const options = [...EVENT_STAFF_EDGES[from], from];
            const to =
              op.choice === 7
                ? badTarget(EVENT_STAFF_EDGES, from)
                : (options[op.choice % options.length] ?? from);
            if (to === from) {
              expect(await transitionBooking(booking._id, to), w).toEqual({
                from,
                to: from,
                changed: false,
                registrationStatus: null,
              });
            } else if (!EVENT_STAFF_EDGES[from].includes(to)) {
              await reject(
                transitionBooking(booking._id, to),
                /Invalid transition/,
              );
            } else {
              const activeReg = activeRegFor(s, booking.participantProfileId);
              const seatHeld =
                activeReg !== undefined && SEAT_HOLDING.has(activeReg.status);
              const ownedActiveReg = s.registrations.find(
                (r) =>
                  r.participantProfileId === booking.participantProfileId &&
                  r.status !== "cancelled" &&
                  (r.bookingId === undefined || r.bookingId === booking._id),
              );
              const ownedSeatHeld =
                ownedActiveReg !== undefined &&
                SEAT_HOLDING.has(ownedActiveReg.status);
              let expectedFailure: RegExp | null = null;
              if (to === "approved" && from === "pending") {
                if (occ.status !== "completed") {
                  if (!open)
                    expectedFailure =
                      /no longer scheduled|does not hold a seat/;
                  else if (activeReg) {
                    if (
                      activeReg.bookingId !== undefined &&
                      activeReg.bookingId !== booking._id
                    ) {
                      expectedFailure = /another booking/;
                    } else if (!seatHeld) {
                      expectedFailure = /does not hold a seat/;
                    }
                  } else if (liveSeats(s) >= occ.capacity) {
                    expectedFailure = /does not hold a seat/;
                  }
                }
              } else if (
                (to === "completed" ||
                  (to === "approved" && from === "completed")) &&
                occ.status !== "completed" &&
                !ownedSeatHeld
              ) {
                expectedFailure = /does not hold a seat/;
              }
              const call = transitionBooking(booking._id, to);
              if (expectedFailure) {
                await reject(call, expectedFailure);
              } else {
                expect(await call, w).toMatchObject({
                  from,
                  to,
                  changed: true,
                });
                coverage.transitions++;
              }
            }
          } else if (op.kind === "reschedule") {
            const newStart = baseStart + op.slot * HOUR_MS;
            if (occ.status !== "scheduled") {
              await reject(
                updateOcc({ startsAt: newStart, endsAt: newStart + HOUR_MS }),
                /Only a scheduled occurrence can be updated/,
              );
            } else {
              const changed =
                newStart !== occ.startsAt || newStart + HOUR_MS !== occ.endsAt;
              expect(
                await updateOcc({
                  startsAt: newStart,
                  endsAt: newStart + HOUR_MS,
                }),
                w,
              ).toEqual({ occurrenceId, changed });
              coverage.reschedules++;
            }
          } else if (op.kind === "capacity") {
            if (occ.status !== "scheduled") {
              await reject(
                updateOcc({ capacity: op.capacity }),
                /Only a scheduled occurrence can be updated/,
              );
            } else if (op.capacity < liveSeats(s)) {
              await reject(
                updateOcc({ capacity: op.capacity }),
                /capacity cannot be below current registrations/,
              );
            } else {
              const changed = op.capacity !== occ.capacity;
              expect(await updateOcc({ capacity: op.capacity }), w).toEqual({
                occurrenceId,
                changed,
              });
              if (changed) coverage.capacityChanges++;
              if (
                op.capacity > occ.capacity &&
                s.registrations.some((r) => r.status === "waitlisted")
              ) {
                coverage.capacityPromotions++;
              }
            }
          } else if (op.kind === "cancelOccurrence") {
            const call = () =>
              owner.mutation(api.events.mutations.cancelOccurrence, {
                organizationId,
                occurrenceId,
              });
            if (occ.status === "scheduled") {
              await call();
              coverage.occurrenceCancels++;
            } else if (occ.status === "cancelled") {
              await call();
            } else {
              await reject(call(), /completed occurrence cannot be cancelled/);
            }
          } else {
            const activeLinked = s.registrations.filter(
              (r) =>
                r.bookingId !== undefined &&
                r.status !== "cancelled" &&
                managed(s.bookings, r),
            );
            if (activeLinked.length === 0 || !open) {
              await assertAll(w);
              continue;
            }
            const reg = pick(
              activeLinked,
              op.registrationRef,
              "linked registration",
            );
            const target = pick(participants, op.targetIndex, "attack target");
            const beforeReg = own(reg);
            coverage.managedAttacks++;
            if (op.operation === "cancel") {
              await reject(
                cancelReg(actorFor(reg.participantProfileId), reg._id),
                /managed by a linked booking/,
              );
            } else if (op.operation === "transfer") {
              const otherTarget =
                target.profileId === reg.participantProfileId
                  ? (participants.find(
                      (c) => c.profileId !== reg.participantProfileId,
                    )?.profileId ?? target.profileId)
                  : target.profileId;
              await reject(
                transferReg(
                  actorFor(reg.participantProfileId),
                  reg._id,
                  otherTarget,
                ),
                /managed by a linked booking/,
              );
            } else if (op.operation === "approve") {
              await reject(
                owner.mutation(api.events.mutations.approveRegistration, {
                  organizationId,
                  registrationId: reg._id,
                }),
                /managed by a linked booking/,
              );
            } else {
              await reject(
                owner.mutation(api.events.mutations.rejectRegistration, {
                  organizationId,
                  registrationId: reg._id,
                }),
                /managed by a linked booking/,
              );
            }
            const after = await ctx.t.run((c) =>
              c.db.get("registrations", reg._id),
            );
            expect(after, w).not.toBeNull();
            if (after) {
              expect(own(after), w).toEqual(beforeReg);
            }
          }

          await assertAll(w);
        }
      }),
      { seed: 20261225, numRuns: 20 },
    );

    for (const [key, count] of Object.entries(coverage)) {
      if (
        key === "waitlistedBookings" ||
        key === "promotions" ||
        key === "capacityPromotions"
      ) {
        continue;
      }
      expect(count, key).toBeGreaterThan(0);
    }
    expect(coverage.promotions + coverage.capacityPromotions).toBeGreaterThan(
      0,
    );
    expect(rejHits(/managed by a linked booking/)).toBeGreaterThan(0);
  }, 60_000);
});
