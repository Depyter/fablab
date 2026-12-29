// Stateful property tests for booking/stock/payment and occurrence-seat
// protocols. fast-check generates bounded operation sequences; every step
// runs through the real Convex handlers and then re-checks the protocol
// invariants (ledger = cache, invoice = sum(lines), payment ledger = cache,
// seat cache = live seats <= capacity, booking-linked registration ownership).
import * as fc from "fast-check";
import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { checkInCodeFor } from "../shared/checkin";
import { setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Booking/event fixtures create benign text; text moderation fail-closed
// gating is exercised separately in test/statefulModerationLease.test.ts.
enableUnmoderatedTextForTests();

const HOUR = 3_600_000;
const DAY = 86_400_000;
const SEAT_HOLDING = new Set<Doc<"registrations">["status"]>([
  "registered",
  "confirmed",
  "checkedIn",
  "attended",
]);
// Future-safe relative weekday-morning fixture time (no hard-coded calendar
// year time-bomb) so property traces stay in the future regardless of date.
function futureWeekdayMorning(): number {
  const base = Date.now() + 30 * DAY;
  const d = new Date(base);
  const utcDay = d.getUTCDay();
  const daysToMonday = (1 - utcDay + 7) % 7 || 7;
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
type RegistrationStatus = Doc<"registrations">["status"];

function byCreation<T extends { _id: string; _creationTime: number }>(
  rows: Array<T>,
): Array<T> {
  return [...rows].sort(
    (a, b) =>
      a._creationTime - b._creationTime ||
      (a._id < b._id ? -1 : a._id > b._id ? 1 : 0),
  );
}

const rejectionCounts = new Map<string, number>();

function expectedRejectionCount(pattern: RegExp): number {
  return rejectionCounts.get(pattern.source) ?? 0;
}

async function expectDomainRejection(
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
    rejectionCounts.set(
      pattern.source,
      (rejectionCounts.get(pattern.source) ?? 0) + 1,
    );
    return;
  }
  throw new Error(`${label}: expected rejection matching ${pattern.source}`);
}

interface IsolatedOrg {
  organizationId: Id<"organizations">;
  owner: { profileId: Id<"userProfile">; actor: Actor };
  participants: Array<{ profileId: Id<"userProfile">; actor: Actor }>;
}

// Each fast-check run gets isolated profiles so per-actor token buckets from
// real endpoints never bleed across generated traces (and no fake-time hack
// is needed for the rate limiter).
async function createIsolatedOrg(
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
    const ownerUserId = `${slug}-owner`;
    const ownerProfileId = await c.db.insert("userProfile", {
      userId: ownerUserId,
      name: `Owner ${slug}`,
      email: `${slug}-owner@example.test`,
      privileges: [],
      accountStatus: "active",
    });
    await c.db.insert("memberships", {
      organizationId,
      userProfileId: ownerProfileId,
      role: "owner",
      status: "active",
    });
    const participants: Array<{
      userId: string;
      name: string;
      profileId: Id<"userProfile">;
    }> = [];
    for (let index = 0; index < participantCount; index++) {
      const userId = `${slug}-participant-${index}`;
      const name = `Participant ${slug} ${index}`;
      const profileId = await c.db.insert("userProfile", {
        userId,
        name,
        email: `${slug}-participant-${index}@example.test`,
        privileges: [],
        accountStatus: "active",
      });
      await c.db.insert("memberships", {
        organizationId,
        userProfileId: profileId,
        role: "member",
        status: "active",
      });
      participants.push({ userId, name, profileId });
    }
    return { organizationId, ownerUserId, ownerProfileId, participants };
  });
  return {
    organizationId: inserted.organizationId,
    owner: {
      profileId: inserted.ownerProfileId,
      actor: ctx.t.withIdentity({
        subject: inserted.ownerUserId,
        name: `Owner ${slug}`,
      }),
    },
    participants: inserted.participants.map((participant) => ({
      profileId: participant.profileId,
      actor: ctx.t.withIdentity({
        subject: participant.userId,
        name: participant.name,
      }),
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

async function loadServiceSnapshot(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  materialId: Id<"catalogMaterials">,
): Promise<ServiceSnapshot> {
  const raw = await ctx.t.run(async (c) => {
    const material = await c.db.get("catalogMaterials", materialId);
    const movements = await c.db
      .query("stockMovements")
      .withIndex("by_material", (q) => q.eq("materialId", materialId))
      .collect();
    const bookings = await c.db
      .query("bookings")
      .withIndex("by_org_status", (q) => q.eq("organizationId", organizationId))
      .collect();
    const lines = await c.db
      .query("bookingLines")
      .withIndex("by_org_start", (q) => q.eq("organizationId", organizationId))
      .collect();
    const lineMaterials = await c.db
      .query("bookingMaterials")
      .withIndex("by_org_material", (q) =>
        q.eq("organizationId", organizationId).eq("materialId", materialId),
      )
      .collect();
    const payments = await c.db
      .query("payments")
      .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
      .collect();
    return { material, movements, bookings, lines, lineMaterials, payments };
  });
  return {
    material: raw.material,
    movements: byCreation(raw.movements),
    bookings: byCreation(raw.bookings),
    lines: byCreation(raw.lines),
    lineMaterials: byCreation(raw.lineMaterials),
    payments: byCreation(raw.payments),
  };
}

function paymentTotalsFor(
  snapshot: ServiceSnapshot,
  bookingId: Id<"bookings">,
): { recordedNet: number; committedNet: number } {
  let recordedNet = 0;
  let committedNet = 0;
  for (const payment of snapshot.payments) {
    if (payment.bookingId !== bookingId) continue;
    const signed =
      payment.kind === "payment" ? payment.amountCents : -payment.amountCents;
    if (payment.status === "recorded") recordedNet += signed;
    if (payment.status !== "void") committedNet += signed;
  }
  return { recordedNet, committedNet };
}

function bookingMaterialQuantity(
  snapshot: ServiceSnapshot,
  bookingId: Id<"bookings">,
): number {
  const lineIds = new Set(
    snapshot.lines
      .filter((line) => line.bookingId === bookingId)
      .map((line) => line._id),
  );
  return snapshot.lineMaterials
    .filter((row) => lineIds.has(row.bookingLineId))
    .reduce((sum, row) => sum + row.quantityMilli, 0);
}

function assertServiceInvariants(
  snapshot: ServiceSnapshot,
  organizationId: Id<"organizations">,
  materialId: Id<"catalogMaterials">,
  where: string,
): void {
  const material = snapshot.material;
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
  for (const movement of snapshot.movements) {
    expect(movement.materialId, `${where}: movement material`).toBe(materialId);
    expect(movement.organizationId, `${where}: movement org`).toBe(
      organizationId,
    );
    expect(
      Number.isSafeInteger(movement.deltaMilli),
      `${where}: movement delta safe integer`,
    ).toBe(true);
    ledgerTotal += BigInt(movement.deltaMilli);
  }
  expect(ledgerTotal, `${where}: cached stock == sum(stockMovements)`).toBe(
    BigInt(material.currentStockMilli),
  );

  for (const booking of snapshot.bookings) {
    expect(booking.organizationId, `${where}: booking org`).toBe(
      organizationId,
    );
    expect(booking.kind, `${where}: booking kind`).toBe("service_job");
    expect(
      Number.isSafeInteger(booking.totalCents) && booking.totalCents >= 0,
      `${where}: booking total non-negative safe integer`,
    ).toBe(true);

    const lines = snapshot.lines.filter(
      (line) => line.bookingId === booking._id,
    );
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
      const lineMats = snapshot.lineMaterials.filter(
        (row) => row.bookingLineId === line._id,
      );
      const matCost = lineMats.reduce((sum, row) => sum + row.lineCostCents, 0);
      expect(
        matCost,
        `${where}: line material rows sum == line material cost`,
      ).toBe(line.materialCostCents);
    }
    expect(
      invoiceTotal,
      `${where}: booking.totalCents == sum(bookingLines.lineTotalCents)`,
    ).toBe(booking.totalCents);

    const bookingPayments = snapshot.payments.filter(
      (payment) => payment.bookingId === booking._id,
    );
    const productsById = new Map(
      bookingPayments
        .filter((payment) => payment.kind === "payment")
        .map((payment) => [payment._id, payment]),
    );
    let recordedNet = 0;
    let committedNet = 0;
    for (const payment of bookingPayments) {
      expect(payment.organizationId, `${where}: payment org`).toBe(
        organizationId,
      );
      expect(
        Number.isSafeInteger(payment.amountCents) && payment.amountCents > 0,
        `${where}: payment amount positive safe integer`,
      ).toBe(true);
      if (payment.kind === "refund") {
        expect(payment.status, `${where}: refunds recorded`).toBe("recorded");
        if (payment.relatedPaymentId === undefined) {
          throw new Error(`${where}: refund missing related payment`);
        }
        const original = productsById.get(payment.relatedPaymentId);
        if (!original) {
          throw new Error(`${where}: refund references non-payment`);
        }
        expect(original.bookingId, `${where}: refund same booking`).toBe(
          booking._id,
        );
      }
      const signed =
        payment.kind === "payment" ? payment.amountCents : -payment.amountCents;
      if (payment.status === "recorded") recordedNet += signed;
      if (payment.status !== "void") committedNet += signed;
    }
    for (const [paymentId, payment] of productsById) {
      const refunded = bookingPayments
        .filter(
          (row) =>
            row.kind === "refund" &&
            row.status === "recorded" &&
            row.relatedPaymentId === paymentId,
        )
        .reduce((sum, row) => sum + row.amountCents, 0);
      expect(
        refunded,
        `${where}: refunds <= original payment`,
      ).toBeLessThanOrEqual(payment.amountCents);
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

    const qty = bookingMaterialQuantity(snapshot, booking._id);
    const expectedAllocation =
      booking.stockConsumed === true || booking.stockAllocated ? -qty : 0;
    const marker = `booking:${booking._id}:material:${materialId}:`;
    const allocationMovements = snapshot.movements.filter((movement) =>
      (movement.referenceId ?? "").includes(marker),
    );
    const actualAllocation = allocationMovements.reduce(
      (sum, movement) => sum + movement.deltaMilli,
      0,
    );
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

function serviceTargetOptions(from: BookingStatus): Array<BookingStatus> {
  return [...SERVICE_STAFF_EDGES[from], from];
}

function serviceInvalidTarget(from: BookingStatus): BookingStatus {
  return (
    ALL_BOOKING_STATUSES.find(
      (status) =>
        status !== from && !SERVICE_STAFF_EDGES[from].includes(status),
    ) ?? from
  );
}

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

const serviceOpsArb = fc.array(serviceOpArb, {
  minLength: 16,
  maxLength: 24,
});

function findBooking(snapshot: ServiceSnapshot, ref: number): Doc<"bookings"> {
  const booking = snapshot.bookings[ref % snapshot.bookings.length];
  if (!booking) throw new Error("no booking available");
  return booking;
}

function findPayment(snapshot: ServiceSnapshot, ref: number): Doc<"payments"> {
  const payment = snapshot.payments[ref % snapshot.payments.length];
  if (!payment) throw new Error("no payment available");
  return payment;
}

function bookingForPayment(
  snapshot: ServiceSnapshot,
  payment: Doc<"payments">,
): Doc<"bookings"> {
  const booking = snapshot.bookings.find(
    (row) => row._id === payment.bookingId,
  );
  if (!booking) throw new Error("payment booking missing");
  return booking;
}

// ---------------------------------------------------------------------------
// Test 2: occurrence seats + waitlist + capacity/reschedule/cancel model
// ---------------------------------------------------------------------------

interface SeatSnapshot {
  occurrence: Doc<"occurrences">;
  registrations: Array<Doc<"registrations">>;
  bookings: Array<Doc<"bookings">>;
  lines: Array<Doc<"bookingLines">>;
}

async function loadSeatSnapshot(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  occurrenceId: Id<"occurrences">,
): Promise<SeatSnapshot> {
  const raw = await ctx.t.run(async (c) => {
    const occurrence = await c.db.get("occurrences", occurrenceId);
    const registrations = await c.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occurrenceId),
      )
      .collect();
    const bookings = await c.db
      .query("bookings")
      .withIndex("by_org_status", (q) => q.eq("organizationId", organizationId))
      .collect();
    const lines = await c.db
      .query("bookingLines")
      .withIndex("by_org_start", (q) => q.eq("organizationId", organizationId))
      .collect();
    return { occurrence, registrations, bookings, lines };
  });
  if (!raw.occurrence) throw new Error("occurrence disappeared");
  return {
    occurrence: raw.occurrence,
    registrations: byCreation(raw.registrations),
    bookings: byCreation(raw.bookings),
    lines: byCreation(raw.lines),
  };
}

function liveSeatCount(snapshot: SeatSnapshot): number {
  return snapshot.registrations.filter((registration) =>
    SEAT_HOLDING.has(registration.status),
  ).length;
}

function activeRegistrationForParticipant(
  snapshot: SeatSnapshot,
  participantProfileId: Id<"userProfile">,
): Doc<"registrations"> | undefined {
  return snapshot.registrations.find(
    (registration) =>
      registration.participantProfileId === participantProfileId &&
      registration.status !== "cancelled",
  );
}

function registrationOwnership(registration: Doc<"registrations">): {
  status: RegistrationStatus;
  participantProfileId: Id<"userProfile">;
  bookingId: Id<"bookings"> | undefined;
  formResponses: string | undefined;
  checkInCode: string | undefined;
} {
  return {
    status: registration.status,
    participantProfileId: registration.participantProfileId,
    bookingId: registration.bookingId,
    formResponses: registration.formResponses,
    checkInCode: registration.checkInCode,
  };
}

function assertSeatInvariants(
  snapshot: SeatSnapshot,
  organizationId: Id<"organizations">,
  where: string,
): void {
  const { occurrence, registrations, bookings, lines } = snapshot;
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
  const liveSeats = registrations.filter((registration) =>
    SEAT_HOLDING.has(registration.status),
  );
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

  const bookingsById = new Map(
    bookings.map((booking) => [booking._id, booking]),
  );
  for (const registration of registrations) {
    expect(registration.occurrenceId, `${where}: reg occurrence`).toBe(
      occurrence._id,
    );
    expect(registration.organizationId, `${where}: reg org`).toBe(
      organizationId,
    );
    expect(registration.eventTypeId, `${where}: reg event type`).toBe(
      occurrence.eventTypeId,
    );
    if (registration.bookingId !== undefined) {
      const booking = bookingsById.get(registration.bookingId);
      if (!booking) {
        throw new Error(`${where}: registration references missing booking`);
      }
      expect(booking.occurrenceId, `${where}: linked booking occurrence`).toBe(
        occurrence._id,
      );
      if (
        booking.status !== "cancelled" &&
        booking.status !== "rejected" &&
        registration.status !== "cancelled"
      ) {
        expect(
          registration.participantProfileId,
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
    const bookingLines = lines.filter((line) => line.bookingId === booking._id);
    expect(
      bookingLines.reduce((sum, line) => sum + line.lineTotalCents, 0),
      `${where}: booking invoice == sum(lines)`,
    ).toBe(booking.totalCents);
    // Note: line windows are intentionally not asserted against the current
    // occurrence window here. occurrence reschedule moves only active linked
    // lines; reopening a previously rejected/cancelled booking leaves its
    // frozen line window unchanged (outside the seat/payment invariants).
    const activeLinked = registrations.filter(
      (registration) =>
        registration.bookingId === booking._id &&
        registration.status !== "cancelled",
    );
    expect(
      activeLinked.length,
      `${where}: at most one active registration per booking`,
    ).toBeLessThanOrEqual(1);
    if (booking.status !== "cancelled" && booking.status !== "rejected") {
      for (const registration of activeLinked) {
        expect(
          registration.participantProfileId,
          `${where}: active linked registration owned by booking participant`,
        ).toBe(booking.participantProfileId);
      }
    }
  }

  if (occurrence.status === "scheduled" && occurrence.startsAt > Date.now()) {
    const waitlisted = registrations.filter(
      (registration) => registration.status === "waitlisted",
    );
    if (liveSeats.length < occurrence.capacity) {
      expect(
        waitlisted.length,
        `${where}: no waitlisted registration while a seat is open`,
      ).toBe(0);
    }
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

function eventTargetOptions(from: BookingStatus): Array<BookingStatus> {
  return [...EVENT_STAFF_EDGES[from], from];
}

function eventInvalidTarget(from: BookingStatus): BookingStatus {
  return (
    ALL_BOOKING_STATUSES.find(
      (status) => status !== from && !EVENT_STAFF_EDGES[from].includes(status),
    ) ?? from
  );
}

type SeatOp =
  | { kind: "register"; participantIndex: number }
  | { kind: "cancelReg"; registrationRef: number }
  | {
      kind: "transferReg";
      registrationRef: number;
      targetIndex: number;
    }
  | { kind: "createEventBooking"; participantIndex: number }
  | {
      kind: "eventTransition";
      bookingRef: number;
      choice: number;
    }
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
    rejectionCounts.clear();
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
        const slug = `stateful-service-${runId}`;
        const org = await createIsolatedOrg(ctx, slug, 1);
        const owner = org.owner.actor;
        const participant = org.participants[0];
        if (!participant) throw new Error("missing participant");
        const organizationId = org.organizationId;

        const material = await owner.mutation(
          api.catalog.materials.createMaterial,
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
        const materialId = material.materialId as Id<"catalogMaterials">;
        const priceBook = await owner.mutation(
          api.catalog.priceBooks.createPriceBook,
          {
            organizationId,
            name: `Stateful Service Book ${runId}`,
            currency: "PHP",
          },
        );
        const priceBookId = priceBook.priceBookId as Id<"priceBooks">;
        await owner.mutation(api.catalog.priceBooks.addPriceItem, {
          organizationId,
          priceBookId,
          itemId: "job",
          kind: "time",
          setupFeeCents: 10_000,
          timeRateCents: 20_000,
          unitName: "hour",
        });
        const eventType = await owner.mutation(
          api.events.eventTypes.createEventType,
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
        const eventTypeId = eventType.eventTypeId as Id<"eventTypes">;
        const baseStart = futureWeekdayMorning();
        let slotIndex = 0;

        const createJob = async (
          quantityMilli: number,
          assignMaker: boolean,
        ): Promise<{
          bookingId: Id<"bookings">;
          totalCents: number;
        }> => {
          const start = baseStart + slotIndex * 2 * HOUR;
          slotIndex++;
          const title = `Stateful Job ${runId}-${nextBookingTitle++}`;
          const created = await participant.actor.mutation(
            api.bookings.bookings.createBooking,
            {
              organizationId,
              kind: "service_job",
              eventTypeId,
              title,
              description: "stateful property booking",
              lines: [
                {
                  itemId: "job",
                  startsAt: start,
                  endsAt: start + HOUR,
                  materials: [{ materialId, quantityMilli }],
                },
              ],
            },
          );
          const bookingId = created.bookingId as Id<"bookings">;
          const expectedTotal = 30_000 + (quantityMilli * 200) / 1_000;
          expect(created.totalCents, "created booking total").toBe(
            expectedTotal,
          );
          if (assignMaker) {
            await owner.mutation(api.bookings.bookings.assignStaff, {
              organizationId,
              bookingId,
              staffProfileId: org.owner.profileId,
            });
          }
          coverage.createdJobs++;
          return { bookingId, totalCents: created.totalCents };
        };

        await createJob(2_000, true);

        const assertAll = async (where: string) => {
          const snapshot = await loadServiceSnapshot(
            ctx,
            organizationId,
            materialId,
          );
          assertServiceInvariants(snapshot, organizationId, materialId, where);
          return snapshot;
        };

        await assertAll("init");

        for (const [index, op] of ops.entries()) {
          const where = `${JSON.stringify(op)}@${index}`;
          const snapshot = await loadServiceSnapshot(
            ctx,
            organizationId,
            materialId,
          );
          assertServiceInvariants(snapshot, organizationId, materialId, where);

          if (op.kind === "createJob") {
            const created = await createJob(op.quantityMilli, op.assignMaker);
            expect(created.totalCents).toBeGreaterThan(0);
          } else if (op.kind === "assign") {
            const booking = findBooking(snapshot, op.bookingRef);
            await owner.mutation(api.bookings.bookings.assignStaff, {
              organizationId,
              bookingId: booking._id,
              staffProfileId: org.owner.profileId,
            });
            coverage.assigns++;
          } else if (op.kind === "transition") {
            const booking = findBooking(snapshot, op.bookingRef);
            const from = booking.status;
            const options = serviceTargetOptions(from);
            const to =
              op.choice === 7
                ? serviceInvalidTarget(from)
                : (options[op.choice % options.length] ?? from);
            if (to === from) {
              const result = await owner.mutation(
                api.bookings.bookings.transitionBookingStatus,
                { organizationId, bookingId: booking._id, to },
              );
              expect(result, `${where}: same-state no-op`).toEqual({
                from,
                to: from,
                changed: false,
                registrationStatus: null,
              });
            } else if (!SERVICE_STAFF_EDGES[from].includes(to)) {
              await expectDomainRejection(
                owner.mutation(api.bookings.bookings.transitionBookingStatus, {
                  organizationId,
                  bookingId: booking._id,
                  to,
                }),
                /Invalid transition/,
                where,
              );
            } else if (
              from === "pending" &&
              to === "approved" &&
              (!booking.assignedStaffProfileId ||
                booking.assignedStaffProfileId === booking.participantProfileId)
            ) {
              await expectDomainRejection(
                owner.mutation(api.bookings.bookings.transitionBookingStatus, {
                  organizationId,
                  bookingId: booking._id,
                  to,
                }),
                /makerAssigned/,
                where,
              );
            } else if (
              from === "pending" &&
              to === "approved" &&
              !booking.stockAllocated &&
              booking.stockConsumed !== true &&
              bookingMaterialQuantity(snapshot, booking._id) >
                (snapshot.material?.currentStockMilli ?? 0)
            ) {
              await expectDomainRejection(
                owner.mutation(api.bookings.bookings.transitionBookingStatus, {
                  organizationId,
                  bookingId: booking._id,
                  to,
                }),
                /Insufficient stock/,
                where,
              );
            } else {
              const totals = paymentTotalsFor(snapshot, booking._id);
              let expectedFinal: BookingStatus = to;
              if (
                to === "completed" &&
                totals.recordedNet >= booking.totalCents &&
                booking.totalCents > 0
              ) {
                expectedFinal = "paid";
              }
              const result = await owner.mutation(
                api.bookings.bookings.transitionBookingStatus,
                { organizationId, bookingId: booking._id, to },
              );
              expect(result, `${where}: transition result`).toMatchObject({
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
              if (expectedFinal === "paid" && to !== "paid") {
                coverage.autoPaid++;
              }
            }
          } else if (op.kind === "recordPayment") {
            const booking = findBooking(snapshot, op.bookingRef);
            const totals = paymentTotalsFor(snapshot, booking._id);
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
            const statusAllowsPayment =
              booking.status === "pending" ||
              booking.status === "approved" ||
              booking.status === "completed";
            const reference = `stateful-pay-${runId}-${index}-${nextPaymentReference++}`;
            const actor = op.actor === "staff" ? owner : participant.actor;
            const call = actor.mutation(api.bookings.payments.recordPayment, {
              organizationId,
              bookingId: booking._id,
              amountCents,
              mode: op.mode,
              reference,
            });
            if (amountCents <= 0) {
              await expectDomainRejection(
                call,
                /amountCents must be positive/,
                where,
              );
            } else if (!statusAllowsPayment) {
              await expectDomainRejection(
                call,
                /cannot receive payments/,
                where,
              );
            } else if (amountCents > remaining) {
              await expectDomainRejection(
                call,
                /Payment exceeds the remaining booking balance/,
                where,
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
              expect(result, `${where}: payment result`).toMatchObject({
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
            if (snapshot.payments.length === 0) {
              await assertAll(where);
              continue;
            }
            const payment = findPayment(snapshot, op.paymentRef);
            const booking = bookingForPayment(snapshot, payment);
            const totals = paymentTotalsFor(snapshot, booking._id);
            if (payment.status !== "unverified") {
              await expectDomainRejection(
                owner.mutation(api.bookings.payments.confirmPayment, {
                  organizationId,
                  paymentId: payment._id,
                }),
                /not unverified/,
                where,
              );
            } else if (
              booking.status !== "pending" &&
              booking.status !== "approved" &&
              booking.status !== "completed"
            ) {
              await expectDomainRejection(
                owner.mutation(api.bookings.payments.confirmPayment, {
                  organizationId,
                  paymentId: payment._id,
                }),
                /Cannot confirm a payment/,
                where,
              );
            } else {
              const expectedTotalPaid =
                totals.recordedNet + payment.amountCents;
              const expectedBookingStatus =
                booking.status === "completed" &&
                expectedTotalPaid >= booking.totalCents
                  ? "paid"
                  : booking.status;
              const result = await owner.mutation(
                api.bookings.payments.confirmPayment,
                { organizationId, paymentId: payment._id },
              );
              expect(result, `${where}: confirm result`).toMatchObject({
                paymentId: payment._id,
                totalPaidCents: expectedTotalPaid,
                bookingStatus: expectedBookingStatus,
              });
              coverage.confirms++;
              if (expectedBookingStatus === "paid") {
                coverage.autoPaid++;
              }
            }
          } else if (op.kind === "void") {
            if (snapshot.payments.length === 0) {
              await assertAll(where);
              continue;
            }
            const payment = findPayment(snapshot, op.paymentRef);
            const booking = bookingForPayment(snapshot, payment);
            const totals = paymentTotalsFor(snapshot, booking._id);
            if (payment.kind !== "payment") {
              await expectDomainRejection(
                owner.mutation(api.bookings.payments.voidPayment, {
                  organizationId,
                  paymentId: payment._id,
                }),
                /Only payment rows can be voided/,
                where,
              );
            } else if (payment.status === "void") {
              const result = await owner.mutation(
                api.bookings.payments.voidPayment,
                { organizationId, paymentId: payment._id },
              );
              expect(result, `${where}: idempotent void`).toEqual({
                paymentId: payment._id,
                status: "void",
                totalPaidCents: booking.totalPaidCents,
              });
            } else if (payment.status !== "unverified") {
              await expectDomainRejection(
                owner.mutation(api.bookings.payments.voidPayment, {
                  organizationId,
                  paymentId: payment._id,
                }),
                /only unverified payments can be voided/i,
                where,
              );
            } else {
              const result = await owner.mutation(
                api.bookings.payments.voidPayment,
                { organizationId, paymentId: payment._id },
              );
              expect(result, `${where}: void result`).toEqual({
                paymentId: payment._id,
                status: "void",
                totalPaidCents: totals.recordedNet,
              });
              coverage.voids++;
            }
          } else if (op.kind === "refund") {
            if (snapshot.payments.length === 0) {
              await assertAll(where);
              continue;
            }
            const payment = findPayment(snapshot, op.paymentRef);
            const booking = bookingForPayment(snapshot, payment);
            const totals = paymentTotalsFor(snapshot, booking._id);
            if (payment.kind !== "payment" || payment.status !== "recorded") {
              await expectDomainRejection(
                owner.mutation(api.bookings.payments.refundPayment, {
                  organizationId,
                  paymentId: payment._id,
                  amountCents: 100,
                }),
                /Only a recorded payment can be refunded/,
                where,
              );
            } else if (booking.status === "claimed") {
              await expectDomainRejection(
                owner.mutation(api.bookings.payments.refundPayment, {
                  organizationId,
                  paymentId: payment._id,
                  amountCents: 100,
                }),
                /claimed booking/i,
                where,
              );
            } else {
              const alreadyRefunded = snapshot.payments
                .filter(
                  (row) =>
                    row.kind === "refund" &&
                    row.status === "recorded" &&
                    row.relatedPaymentId === payment._id,
                )
                .reduce((sum, row) => sum + row.amountCents, 0);
              const refundable = payment.amountCents - alreadyRefunded;
              const amountCents =
                op.mode === "full"
                  ? refundable
                  : op.mode === "half"
                    ? Math.max(1, Math.floor(refundable / 2))
                    : op.mode === "over"
                      ? refundable + 1
                      : 1_000;
              if (amountCents <= 0 || amountCents > refundable) {
                await expectDomainRejection(
                  owner.mutation(api.bookings.payments.refundPayment, {
                    organizationId,
                    paymentId: payment._id,
                    amountCents,
                  }),
                  /Refund amount must be in/,
                  where,
                );
              } else {
                const result = await owner.mutation(
                  api.bookings.payments.refundPayment,
                  {
                    organizationId,
                    paymentId: payment._id,
                    amountCents,
                    reference: `stateful-refund-${runId}-${index}-${nextPaymentReference++}`,
                  },
                );
                expect(result.totalPaidCents, `${where}: refund ledger`).toBe(
                  totals.recordedNet - amountCents,
                );
                coverage.refunds++;
                if (booking.status === "paid") {
                  const updated = await ctx.t.run((c) =>
                    c.db.get("bookings", booking._id),
                  );
                  expect(
                    updated?.status,
                    `${where}: paid refund reverts to completed`,
                  ).toBe("completed");
                  coverage.refundReverts++;
                }
              }
            }
          } else if (op.kind === "paidRefundCycle") {
            const completed = snapshot.bookings.filter(
              (row) => row.status === "completed",
            );
            let candidate =
              completed[op.bookingRef % Math.max(completed.length, 1)];
            if (!candidate) {
              const approved = snapshot.bookings.filter(
                (row) => row.status === "approved",
              );
              candidate =
                approved[op.bookingRef % Math.max(approved.length, 1)];
              if (candidate) {
                const transition = await owner.mutation(
                  api.bookings.bookings.transitionBookingStatus,
                  {
                    organizationId,
                    bookingId: candidate._id,
                    to: "completed",
                  },
                );
                coverage.statusChanges++;
                coverage.completions++;
                if (transition.to === "paid") coverage.autoPaid++;
              }
            }
            if (!candidate) {
              await assertAll(where);
              continue;
            }
            const cycleBookingId = candidate._id;
            let working = await loadServiceSnapshot(
              ctx,
              organizationId,
              materialId,
            );
            assertServiceInvariants(
              working,
              organizationId,
              materialId,
              `${where}:cycle-start`,
            );
            const cycleBooking = working.bookings.find(
              (row) => row._id === cycleBookingId,
            );
            if (!cycleBooking) throw new Error("cycle booking disappeared");
            let totals = paymentTotalsFor(working, cycleBookingId);
            let paid = cycleBooking.status === "paid";
            const unverified = working.payments.filter(
              (payment) =>
                payment.bookingId === cycleBookingId &&
                payment.status === "unverified",
            );
            for (const payment of unverified) {
              if (paid) break;
              const result = await owner.mutation(
                api.bookings.payments.confirmPayment,
                { organizationId, paymentId: payment._id },
              );
              totals = {
                recordedNet: totals.recordedNet + payment.amountCents,
                committedNet: totals.committedNet,
              };
              expect(
                result.totalPaidCents,
                `${where}: cycle confirm ledger`,
              ).toBe(totals.recordedNet);
              coverage.confirms++;
              if (result.bookingStatus === "paid") {
                paid = true;
                coverage.autoPaid++;
              }
            }
            if (!paid) {
              const remaining = cycleBooking.totalCents - totals.committedNet;
              if (remaining <= 0) {
                throw new Error(
                  `${where}: unpaid completed booking has no balance`,
                );
              }
              const reference = `stateful-cycle-${runId}-${index}-${nextPaymentReference++}`;
              const result = await owner.mutation(
                api.bookings.payments.recordPayment,
                {
                  organizationId,
                  bookingId: cycleBookingId,
                  amountCents: remaining,
                  mode: "cash",
                  reference,
                },
              );
              expect(result.bookingStatus, `${where}: cycle auto-paid`).toBe(
                "paid",
              );
              expect(result.totalPaidCents, `${where}: cycle paid total`).toBe(
                cycleBooking.totalCents,
              );
              coverage.recordedPayments++;
              coverage.autoPaid++;
            }
            working = await loadServiceSnapshot(
              ctx,
              organizationId,
              materialId,
            );
            const paidBooking = working.bookings.find(
              (row) => row._id === cycleBookingId,
            );
            expect(paidBooking?.status, `${where}: cycle booking is paid`).toBe(
              "paid",
            );
            totals = paymentTotalsFor(working, cycleBookingId);
            let refundPayment: Doc<"payments"> | undefined;
            let refundable = 0;
            for (const payment of working.payments) {
              if (
                payment.bookingId !== cycleBookingId ||
                payment.kind !== "payment" ||
                payment.status !== "recorded"
              ) {
                continue;
              }
              const already = working.payments
                .filter(
                  (row) =>
                    row.kind === "refund" &&
                    row.status === "recorded" &&
                    row.relatedPaymentId === payment._id,
                )
                .reduce((sum, row) => sum + row.amountCents, 0);
              const available = payment.amountCents - already;
              if (available > 0) {
                refundPayment = payment;
                refundable = available;
                break;
              }
            }
            if (!refundPayment) {
              throw new Error(
                `${where}: no refundable payment on paid booking`,
              );
            }
            const refund = await owner.mutation(
              api.bookings.payments.refundPayment,
              {
                organizationId,
                paymentId: refundPayment._id,
                amountCents: refundable,
                reference: `stateful-cycle-refund-${runId}-${index}-${nextPaymentReference++}`,
              },
            );
            expect(refund.totalPaidCents, `${where}: cycle refund ledger`).toBe(
              totals.recordedNet - refundable,
            );
            coverage.refunds++;
            coverage.refundReverts++;
            const reverted = await ctx.t.run((c) =>
              c.db.get("bookings", cycleBookingId),
            );
            expect(
              reverted?.status,
              `${where}: cycle refund reverts paid to completed`,
            ).toBe("completed");
          } else {
            const stockBefore = snapshot.material?.currentStockMilli ?? 0;
            const nextStock = stockBefore + op.deltaMilli;
            if (nextStock < 0) {
              await expectDomainRejection(
                owner.mutation(api.catalog.materials.adjustStock, {
                  organizationId,
                  materialId,
                  deltaMilli: op.deltaMilli,
                  reason: "adjustment",
                }),
                /Insufficient stock/,
                where,
              );
            } else {
              const result = await owner.mutation(
                api.catalog.materials.adjustStock,
                {
                  organizationId,
                  materialId,
                  deltaMilli: op.deltaMilli,
                  reason: "adjustment",
                },
              );
              expect(
                result.currentStockMilli,
                `${where}: stock adjustment`,
              ).toBe(nextStock);
              coverage.stockAdjustments++;
            }
          }

          await assertAll(where);
        }
      }),
      { seed: 20261225, numRuns: 16 },
    );
    expect(coverage.createdJobs).toBeGreaterThan(1);
    expect(coverage.assigns).toBeGreaterThan(0);
    expect(coverage.statusChanges).toBeGreaterThan(0);
    expect(coverage.approvalsWithStock).toBeGreaterThan(0);
    expect(coverage.recordedPayments).toBeGreaterThan(0);
    expect(coverage.unverifiedPayments).toBeGreaterThan(0);
    expect(coverage.confirms).toBeGreaterThan(0);
    expect(coverage.refunds).toBeGreaterThan(0);
    expect(coverage.stockAdjustments).toBeGreaterThan(0);
    expect(coverage.releasesWithStock).toBeGreaterThan(0);
    expect(coverage.voids).toBeGreaterThan(0);
    expect(coverage.autoPaid).toBeGreaterThan(0);
    expect(coverage.refundReverts).toBeGreaterThan(0);
    expect(coverage.completions + coverage.autoPaid).toBeGreaterThan(0);
    expect(coverage.rewinds).toBeGreaterThan(0);
    expect(expectedRejectionCount(/makerAssigned/)).toBeGreaterThan(0);
    expect(expectedRejectionCount(/Insufficient stock/)).toBeGreaterThan(0);
    expect(
      expectedRejectionCount(/Payment exceeds the remaining booking balance/),
    ).toBeGreaterThan(0);
    expect(expectedRejectionCount(/Refund amount must be in/)).toBeGreaterThan(
      0,
    );
  }, 60_000);

  test("event occurrence seats, waitlist promotion, transfer and direct mutation guards preserve invariants", async () => {
    rejectionCounts.clear();
    const ctx = await setupUsers();
    let nextRun = 0;
    let nextTitle = 0;
    const baseStart = futureWeekdayMorning();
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
        const slug = `stateful-seats-${runId}`;
        const org = await createIsolatedOrg(ctx, slug, 3);
        const organizationId = org.organizationId;
        const owner = org.owner.actor;
        const participants = org.participants;
        if (participants.length !== 3) {
          throw new Error("expected three participants");
        }
        const actorFor = (profileId: Id<"userProfile">): Actor => {
          const found = participants.find(
            (participant) => participant.profileId === profileId,
          );
          return found?.actor ?? owner;
        };
        const priceBook = await owner.mutation(
          api.catalog.priceBooks.createPriceBook,
          {
            organizationId,
            name: `Stateful Seat Book ${runId}`,
            currency: "PHP",
          },
        );
        const priceBookId = priceBook.priceBookId as Id<"priceBooks">;
        await owner.mutation(api.catalog.priceBooks.addPriceItem, {
          organizationId,
          priceBookId,
          itemId: "ticket",
          kind: "flat",
          amountCents: 12_000,
        });
        const eventType = await owner.mutation(
          api.events.eventTypes.createEventType,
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
        const eventTypeId = eventType.eventTypeId as Id<"eventTypes">;
        const occurrence = await owner.mutation(
          api.events.occurrences.createOccurrence,
          {
            organizationId,
            eventTypeId,
            startsAt: baseStart,
            endsAt: baseStart + HOUR,
            capacity: 2,
          },
        );
        const occurrenceId = occurrence.occurrenceId as Id<"occurrences">;

        const assertAll = async (where: string) => {
          const snapshot = await loadSeatSnapshot(
            ctx,
            organizationId,
            occurrenceId,
          );
          assertSeatInvariants(snapshot, organizationId, where);
          return snapshot;
        };

        await assertAll("init");

        for (const [index, op] of ops.entries()) {
          const where = `${JSON.stringify(op)}@${index}`;
          const snapshot = await loadSeatSnapshot(
            ctx,
            organizationId,
            occurrenceId,
          );
          assertSeatInvariants(snapshot, organizationId, where);
          const occurrenceRow = snapshot.occurrence;

          if (op.kind === "register") {
            const participant =
              participants[op.participantIndex % participants.length];
            if (!participant) throw new Error("missing participant");
            const open =
              occurrenceRow.status === "scheduled" &&
              occurrenceRow.startsAt > Date.now();
            const existing = activeRegistrationForParticipant(
              snapshot,
              participant.profileId,
            );
            if (!open) {
              await expectDomainRejection(
                participant.actor.mutation(
                  api.events.registrations.registerForOccurrence,
                  { organizationId, occurrenceId },
                ),
                /not open for registration|already started/,
                where,
              );
            } else if (existing) {
              await expectDomainRejection(
                participant.actor.mutation(
                  api.events.registrations.registerForOccurrence,
                  { organizationId, occurrenceId },
                ),
                /already has an active registration/,
                where,
              );
            } else {
              const expectedStatus =
                liveSeatCount(snapshot) < occurrenceRow.capacity
                  ? "registered"
                  : "waitlisted";
              const result = await participant.actor.mutation(
                api.events.registrations.registerForOccurrence,
                { organizationId, occurrenceId },
              );
              expect(result.status, `${where}: registration status`).toBe(
                expectedStatus,
              );
              coverage.registrations++;
              if (expectedStatus === "waitlisted") {
                coverage.waitlistedRegistrations++;
              }
            }
          } else if (op.kind === "cancelReg") {
            if (snapshot.registrations.length === 0) {
              await assertAll(where);
              continue;
            }
            const registration =
              snapshot.registrations[
                op.registrationRef % snapshot.registrations.length
              ];
            if (!registration) throw new Error("missing registration");
            const booking = snapshot.bookings.find(
              (row) => row._id === registration.bookingId,
            );
            const managedByActiveBooking =
              booking !== undefined &&
              booking.status !== "cancelled" &&
              booking.status !== "rejected";
            const caller = actorFor(registration.participantProfileId);
            if (managedByActiveBooking) {
              await expectDomainRejection(
                caller.mutation(api.events.registrations.cancelRegistration, {
                  organizationId,
                  registrationId: registration._id,
                }),
                /managed by a linked booking/,
                where,
              );
            } else if (registration.status === "cancelled") {
              const result = await caller.mutation(
                api.events.registrations.cancelRegistration,
                { organizationId, registrationId: registration._id },
              );
              expect(
                result.promotedRegistrationId,
                `${where}: cancel no-op`,
              ).toBe(null);
              coverage.cancellations++;
            } else {
              const wasSeatHolding = SEAT_HOLDING.has(registration.status);
              const waitlisted = snapshot.registrations.filter(
                (row) =>
                  row.status === "waitlisted" && row._id !== registration._id,
              );
              const expectedPromoted =
                wasSeatHolding &&
                occurrenceRow.status === "scheduled" &&
                occurrenceRow.startsAt > Date.now() &&
                waitlisted.length > 0 &&
                liveSeatCount(snapshot) - 1 < occurrenceRow.capacity
                  ? waitlisted[0]?._id
                  : undefined;
              const result = await caller.mutation(
                api.events.registrations.cancelRegistration,
                { organizationId, registrationId: registration._id },
              );
              expect(
                result.promotedRegistrationId,
                `${where}: waitlist promotion`,
              ).toBe(expectedPromoted ?? null);
              coverage.cancellations++;
              if (result.promotedRegistrationId !== null) {
                coverage.promotions++;
              }
            }
          } else if (op.kind === "transferReg") {
            if (snapshot.registrations.length === 0) {
              await assertAll(where);
              continue;
            }
            const registration =
              snapshot.registrations[
                op.registrationRef % snapshot.registrations.length
              ];
            if (!registration) throw new Error("missing registration");
            const target = participants[op.targetIndex % participants.length];
            if (!target) throw new Error("missing target participant");
            const booking = snapshot.bookings.find(
              (row) => row._id === registration.bookingId,
            );
            const managedByActiveBooking =
              booking !== undefined &&
              booking.status !== "cancelled" &&
              booking.status !== "rejected";
            const caller = actorFor(registration.participantProfileId);
            const open =
              occurrenceRow.status === "scheduled" &&
              occurrenceRow.startsAt > Date.now();
            const transferable = new Set<RegistrationStatus>([
              "registered",
              "confirmed",
              "waitlisted",
              "pendingApproval",
            ]);
            const targetHasActive =
              activeRegistrationForParticipant(snapshot, target.profileId) !==
              undefined;
            const beforeOwnership = registrationOwnership(registration);
            if (target.profileId === registration.participantProfileId) {
              await expectDomainRejection(
                caller.mutation(api.events.registrations.transferRegistration, {
                  organizationId,
                  registrationId: registration._id,
                  targetProfileId: target.profileId,
                }),
                /Target is already the participant/,
                where,
              );
            } else if (!open) {
              await expectDomainRejection(
                caller.mutation(api.events.registrations.transferRegistration, {
                  organizationId,
                  registrationId: registration._id,
                  targetProfileId: target.profileId,
                }),
                /not open for transfer|already started/,
                where,
              );
            } else if (managedByActiveBooking) {
              await expectDomainRejection(
                caller.mutation(api.events.registrations.transferRegistration, {
                  organizationId,
                  registrationId: registration._id,
                  targetProfileId: target.profileId,
                }),
                /managed by a linked booking/,
                where,
              );
              const after = await ctx.t.run((c) =>
                c.db.get("registrations", registration._id),
              );
              expect(
                after,
                `${where}: rejected linked transfer registration exists`,
              ).not.toBeNull();
              if (after) {
                expect(
                  registrationOwnership(after),
                  `${where}: rejected linked transfer left registration unchanged`,
                ).toEqual(beforeOwnership);
              }
            } else if (!transferable.has(registration.status)) {
              await expectDomainRejection(
                caller.mutation(api.events.registrations.transferRegistration, {
                  organizationId,
                  registrationId: registration._id,
                  targetProfileId: target.profileId,
                }),
                /Cannot transfer a registration/,
                where,
              );
            } else if (targetHasActive) {
              await expectDomainRejection(
                caller.mutation(api.events.registrations.transferRegistration, {
                  organizationId,
                  registrationId: registration._id,
                  targetProfileId: target.profileId,
                }),
                /not eligible/,
                where,
              );
            } else {
              const result = await caller.mutation(
                api.events.registrations.transferRegistration,
                {
                  organizationId,
                  registrationId: registration._id,
                  targetProfileId: target.profileId,
                },
              );
              expect(result.status, `${where}: transfer status`).toBe(
                registration.status,
              );
              const after = await ctx.t.run((c) =>
                c.db.get("registrations", registration._id),
              );
              expect(
                after,
                `${where}: transferred registration exists`,
              ).not.toBeNull();
              if (after) {
                expect(
                  after.status,
                  `${where}: transferred registration status unchanged`,
                ).toBe(registration.status);
                expect(
                  after.participantProfileId,
                  `${where}: transferred registration owned by target`,
                ).toBe(target.profileId);
                expect(
                  after.bookingId,
                  `${where}: transferred registration booking link unchanged`,
                ).toBe(beforeOwnership.bookingId);
                expect(
                  after.formResponses,
                  `${where}: transferred registration clears formResponses`,
                ).toBeUndefined();
                expect(
                  after.checkInCode,
                  `${where}: transferred registration rotates check-in code`,
                ).toBe(checkInCodeFor(registration._id, target.profileId));
                expect(
                  after.checkInCode,
                  `${where}: rotated check-in code differs from prior code`,
                ).not.toBe(beforeOwnership.checkInCode);
              }
              coverage.transfers++;
            }
          } else if (op.kind === "createEventBooking") {
            const participant =
              participants[op.participantIndex % participants.length];
            if (!participant) throw new Error("missing participant");
            const open =
              occurrenceRow.status === "scheduled" &&
              occurrenceRow.startsAt > Date.now();
            const existing = activeRegistrationForParticipant(
              snapshot,
              participant.profileId,
            );
            if (!open) {
              await expectDomainRejection(
                participant.actor.mutation(
                  api.bookings.bookings.createBooking,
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
                        startsAt: occurrenceRow.startsAt,
                        endsAt: occurrenceRow.endsAt,
                      },
                    ],
                  },
                ),
                /not open for registration|already started/,
                where,
              );
            } else if (existing) {
              await expectDomainRejection(
                participant.actor.mutation(
                  api.bookings.bookings.createBooking,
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
                        startsAt: occurrenceRow.startsAt,
                        endsAt: occurrenceRow.endsAt,
                      },
                    ],
                  },
                ),
                /already has an active registration/,
                where,
              );
            } else {
              const expectedRegistrationStatus =
                liveSeatCount(snapshot) < occurrenceRow.capacity
                  ? "registered"
                  : "waitlisted";
              const result = await participant.actor.mutation(
                api.bookings.bookings.createBooking,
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
                      startsAt: occurrenceRow.startsAt,
                      endsAt: occurrenceRow.endsAt,
                    },
                  ],
                },
              );
              expect(result.totalCents, `${where}: ticket booking total`).toBe(
                12_000,
              );
              expect(
                result.registrationStatus,
                `${where}: booking registration status`,
              ).toBe(expectedRegistrationStatus);
              coverage.eventBookings++;
              if (expectedRegistrationStatus === "waitlisted") {
                coverage.waitlistedBookings++;
              }
            }
          } else if (op.kind === "eventTransition") {
            if (snapshot.bookings.length === 0) {
              await assertAll(where);
              continue;
            }
            const booking =
              snapshot.bookings[op.bookingRef % snapshot.bookings.length];
            if (!booking) throw new Error("missing booking");
            const from = booking.status;
            const options = eventTargetOptions(from);
            const to =
              op.choice === 7
                ? eventInvalidTarget(from)
                : (options[op.choice % options.length] ?? from);
            if (to === from) {
              const result = await owner.mutation(
                api.bookings.bookings.transitionBookingStatus,
                { organizationId, bookingId: booking._id, to },
              );
              expect(result, `${where}: event same-state no-op`).toEqual({
                from,
                to: from,
                changed: false,
                registrationStatus: null,
              });
            } else if (!EVENT_STAFF_EDGES[from].includes(to)) {
              await expectDomainRejection(
                owner.mutation(api.bookings.bookings.transitionBookingStatus, {
                  organizationId,
                  bookingId: booking._id,
                  to,
                }),
                /Invalid transition/,
                where,
              );
            } else {
              const occurrenceOpen =
                occurrenceRow.status === "scheduled" &&
                occurrenceRow.startsAt > Date.now();
              const activeRegistration = activeRegistrationForParticipant(
                snapshot,
                booking.participantProfileId,
              );
              const seatHeld =
                activeRegistration !== undefined &&
                SEAT_HOLDING.has(activeRegistration.status);
              // Ownership-safe seat for the post-transition check: only this
              // booking's explicit registrations or legacy unlinked rows
              // count; another booking's registration never does.
              const ownedActiveRegistration = snapshot.registrations.find(
                (registration) =>
                  registration.participantProfileId ===
                    booking.participantProfileId &&
                  registration.status !== "cancelled" &&
                  (registration.bookingId === undefined ||
                    registration.bookingId === booking._id),
              );
              const ownedSeatHeld =
                ownedActiveRegistration !== undefined &&
                SEAT_HOLDING.has(ownedActiveRegistration.status);
              let expectedFinal = to;
              let expectedFailure: RegExp | null = null;
              if (to === "approved" && from === "pending") {
                if (occurrenceRow.status === "completed") {
                  expectedFinal = "approved";
                } else if (!occurrenceOpen) {
                  expectedFailure = /no longer scheduled|does not hold a seat/;
                } else if (activeRegistration) {
                  if (
                    activeRegistration.bookingId !== undefined &&
                    activeRegistration.bookingId !== booking._id
                  ) {
                    // Seat-sync ownership: reserve must fail closed rather
                    // than adopt another booking's active registration.
                    expectedFailure = /another booking/;
                  } else if (!seatHeld) {
                    expectedFailure = /does not hold a seat/;
                  }
                } else if (liveSeatCount(snapshot) >= occurrenceRow.capacity) {
                  expectedFailure = /does not hold a seat/;
                }
              } else if (to === "completed") {
                if (occurrenceRow.status !== "completed" && !ownedSeatHeld) {
                  expectedFailure = /does not hold a seat/;
                }
              } else if (to === "approved" && from === "completed") {
                if (occurrenceRow.status !== "completed" && !ownedSeatHeld) {
                  expectedFailure = /does not hold a seat/;
                }
              }
              const call = owner.mutation(
                api.bookings.bookings.transitionBookingStatus,
                { organizationId, bookingId: booking._id, to },
              );
              if (expectedFailure) {
                await expectDomainRejection(call, expectedFailure, where);
              } else {
                const result = await call;
                expect(
                  result,
                  `${where}: event transition result`,
                ).toMatchObject({
                  from,
                  to: expectedFinal,
                  changed: true,
                });
                coverage.transitions++;
              }
            }
          } else if (op.kind === "reschedule") {
            const newStart = baseStart + op.slot * HOUR;
            if (occurrenceRow.status !== "scheduled") {
              await expectDomainRejection(
                owner.mutation(api.events.occurrences.updateOccurrence, {
                  organizationId,
                  occurrenceId,
                  startsAt: newStart,
                  endsAt: newStart + HOUR,
                }),
                /Only a scheduled occurrence can be updated/,
                where,
              );
            } else {
              const changed =
                newStart !== occurrenceRow.startsAt ||
                newStart + HOUR !== occurrenceRow.endsAt;
              const result = await owner.mutation(
                api.events.occurrences.updateOccurrence,
                {
                  organizationId,
                  occurrenceId,
                  startsAt: newStart,
                  endsAt: newStart + HOUR,
                },
              );
              expect(result, `${where}: reschedule changed flag`).toEqual({
                occurrenceId,
                changed,
              });
              coverage.reschedules++;
            }
          } else if (op.kind === "capacity") {
            if (occurrenceRow.status !== "scheduled") {
              await expectDomainRejection(
                owner.mutation(api.events.occurrences.updateOccurrence, {
                  organizationId,
                  occurrenceId,
                  capacity: op.capacity,
                }),
                /Only a scheduled occurrence can be updated/,
                where,
              );
            } else if (op.capacity < liveSeatCount(snapshot)) {
              await expectDomainRejection(
                owner.mutation(api.events.occurrences.updateOccurrence, {
                  organizationId,
                  occurrenceId,
                  capacity: op.capacity,
                }),
                /capacity cannot be below current registrations/,
                where,
              );
            } else {
              const changed = op.capacity !== occurrenceRow.capacity;
              const result = await owner.mutation(
                api.events.occurrences.updateOccurrence,
                {
                  organizationId,
                  occurrenceId,
                  capacity: op.capacity,
                },
              );
              expect(result, `${where}: capacity changed flag`).toEqual({
                occurrenceId,
                changed,
              });
              if (changed) coverage.capacityChanges++;
              if (
                op.capacity > occurrenceRow.capacity &&
                snapshot.registrations.some(
                  (row) => row.status === "waitlisted",
                )
              ) {
                coverage.capacityPromotions++;
              }
            }
          } else if (op.kind === "cancelOccurrence") {
            if (occurrenceRow.status === "scheduled") {
              await owner.mutation(api.events.occurrences.cancelOccurrence, {
                organizationId,
                occurrenceId,
              });
              coverage.occurrenceCancels++;
            } else if (occurrenceRow.status === "cancelled") {
              await owner.mutation(api.events.occurrences.cancelOccurrence, {
                organizationId,
                occurrenceId,
              });
            } else {
              await expectDomainRejection(
                owner.mutation(api.events.occurrences.cancelOccurrence, {
                  organizationId,
                  occurrenceId,
                }),
                /completed occurrence cannot be cancelled/,
                where,
              );
            }
          } else {
            const activeLinked = snapshot.registrations.filter(
              (registration) => {
                if (registration.bookingId === undefined) return false;
                if (registration.status === "cancelled") return false;
                const booking = snapshot.bookings.find(
                  (row) => row._id === registration.bookingId,
                );
                return (
                  booking !== undefined &&
                  booking.status !== "cancelled" &&
                  booking.status !== "rejected"
                );
              },
            );
            const occurrenceOpen =
              occurrenceRow.status === "scheduled" &&
              occurrenceRow.startsAt > Date.now();
            if (activeLinked.length === 0 || !occurrenceOpen) {
              await assertAll(where);
              continue;
            }
            const registration =
              activeLinked[op.registrationRef % activeLinked.length];
            if (!registration) throw new Error("missing linked registration");
            const target = participants[op.targetIndex % participants.length];
            if (!target) throw new Error("missing attack target");
            const beforeReg = registrationOwnership(registration);
            coverage.managedAttacks++;
            if (op.operation === "cancel") {
              await expectDomainRejection(
                actorFor(registration.participantProfileId).mutation(
                  api.events.registrations.cancelRegistration,
                  { organizationId, registrationId: registration._id },
                ),
                /managed by a linked booking/,
                where,
              );
            } else if (op.operation === "transfer") {
              await expectDomainRejection(
                actorFor(registration.participantProfileId).mutation(
                  api.events.registrations.transferRegistration,
                  {
                    organizationId,
                    registrationId: registration._id,
                    targetProfileId:
                      target.profileId === registration.participantProfileId
                        ? (participants.find(
                            (candidate) =>
                              candidate.profileId !==
                              registration.participantProfileId,
                          )?.profileId ?? target.profileId)
                        : target.profileId,
                  },
                ),
                /managed by a linked booking/,
                where,
              );
            } else if (op.operation === "approve") {
              await expectDomainRejection(
                owner.mutation(api.events.registrations.approveRegistration, {
                  organizationId,
                  registrationId: registration._id,
                }),
                /managed by a linked booking/,
                where,
              );
            } else {
              await expectDomainRejection(
                owner.mutation(api.events.registrations.rejectRegistration, {
                  organizationId,
                  registrationId: registration._id,
                }),
                /managed by a linked booking/,
                where,
              );
            }
            const after = await ctx.t.run((c) =>
              c.db.get("registrations", registration._id),
            );
            expect(
              after,
              `${where}: rejected direct mutation registration exists`,
            ).not.toBeNull();
            if (after) {
              expect(
                registrationOwnership(after),
                `${where}: rejected direct mutation left registration unchanged`,
              ).toEqual(beforeReg);
            }
          }

          await assertAll(where);
        }
      }),
      { seed: 20261225, numRuns: 20 },
    );
    expect(coverage.registrations).toBeGreaterThan(0);
    expect(coverage.waitlistedRegistrations).toBeGreaterThan(0);
    expect(coverage.cancellations).toBeGreaterThan(0);
    expect(coverage.promotions + coverage.capacityPromotions).toBeGreaterThan(
      0,
    );
    expect(coverage.transfers).toBeGreaterThan(0);
    expect(coverage.eventBookings).toBeGreaterThan(0);
    expect(coverage.transitions).toBeGreaterThan(0);
    expect(coverage.managedAttacks).toBeGreaterThan(0);
    expect(coverage.reschedules).toBeGreaterThan(0);
    expect(coverage.capacityChanges).toBeGreaterThan(0);
    expect(coverage.occurrenceCancels).toBeGreaterThan(0);
    expect(
      expectedRejectionCount(/managed by a linked booking/),
    ).toBeGreaterThan(0);
  }, 60_000);
});
