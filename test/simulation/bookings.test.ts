// Invariants: BK-01 to BK-31 (docs/invariants.md Section 4). Keep this comment and docs/invariants.md in sync with the assertions below.
// Deterministic seeded simulation scenario for the bookings protocol
// (service-job lifecycle + stock ledger + payments/refunds, plus one
// event-booking seat path), built on the shared harness in ./harness.
//
// Coverage shape: a fixed backbone of milestone ops (approve, participant
// payment, staff payment, confirm, partial refund + exact replay dedupe,
// stock adjustment, create/reject/reactivate/approve/cancel/reactivate/
// approve/complete, event-booking create/approve/cancel) whose parameters
// (quantities, amounts, modes, deltas) are drawn from the seeded RNG,
// followed by seeded filler ops chosen state-aware from the options that
// are currently eligible, up to exactly 40 ops. The clock advances 1h per
// op. After every op the full invariant battery is re-checked against DB
// state. Trace entries are semantic only (op kind, ordinal handles like
// "job1"/"payment0", amounts, resulting status/totals, clock offset in
// hours) — no raw ids or timestamps.
//
// Determinism is asserted by running the whole scenario twice on fresh
// convex-test instances with the same seed (identical TraceRecorder hash
// and identical final invariant snapshot) and once with a different seed
// (different hash, guarding against a vacuous trace).
//
// If this scenario exposes a real bug, record it here precisely instead of
// weakening an invariant. Known residuals deliberately avoided by the op
// selection below (unrelated to the invariants asserted):
// - No transitions to claimed/paid are requested directly via
//   transitionBookingStatus.
import { describe, expect, test, vi } from "vitest";
import { api } from "../../convex/_generated/api";
import type { Doc, Id } from "../../convex/_generated/dataModel";
import { setupUsers } from "../helper";
import { enableUnmoderatedTextForTests } from "../testEnv";
import {
  chance,
  createSeededRng,
  pick,
  randInt,
  TraceRecorder,
  withFakeClock,
} from "./harness";

// Booking/event fixtures create benign text; text moderation fail-closed
// gating is exercised separately in test/statefulModerationLease.test.ts.
enableUnmoderatedTextForTests();

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// Monday 2030-01-07 09:00 UTC. Job slots and the occurrence sit a week
// ahead so the +1h/op clock never crosses their start times.
const CLOCK_START = Date.UTC(2030, 0, 7, 9, 0, 0);
const PRIMARY_SEED = 20261225;
const ALT_SEED = 20261226;
const OP_COUNT = 40;
// setup entry + one entry per op + final entry.
const EXPECTED_TRACE_ENTRIES = OP_COUNT + 2;

const SEAT_HOLDING = new Set<Doc<"registrations">["status"]>([
  "registered",
  "confirmed",
  "checkedIn",
  "attended",
]);

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type Actor = ReturnType<Ctx["t"]["withIdentity"]>;
type PaymentMode = Doc<"payments">["mode"];

function must<T>(value: T | null | undefined, message: string): T {
  if (value === null || value === undefined) throw new Error(message);
  return value;
}

function byCreation<T extends { _id: string; _creationTime: number }>(
  rows: Array<T>,
): Array<T> {
  return [...rows].sort(
    (a, b) =>
      a._creationTime - b._creationTime ||
      (a._id < b._id ? -1 : a._id > b._id ? 1 : 0),
  );
}

interface SimSnapshot {
  material: Doc<"catalogMaterials"> | null;
  movements: Array<Doc<"stockMovements">>;
  bookings: Array<Doc<"bookings">>;
  lines: Array<Doc<"bookingLines">>;
  lineMaterials: Array<Doc<"bookingMaterials">>;
  payments: Array<Doc<"payments">>;
  occurrence: Doc<"occurrences"> | null;
  registrations: Array<Doc<"registrations">>;
}

async function loadSnapshot(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  materialId: Id<"catalogMaterials">,
  occurrenceId: Id<"occurrences">,
): Promise<SimSnapshot> {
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
    const occurrence = await c.db.get("occurrences", occurrenceId);
    const registrations = await c.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occurrenceId),
      )
      .collect();
    return {
      material,
      movements,
      bookings,
      lines,
      lineMaterials,
      payments,
      occurrence,
      registrations,
    };
  });
  return {
    material: raw.material,
    movements: byCreation(raw.movements),
    bookings: byCreation(raw.bookings),
    lines: byCreation(raw.lines),
    lineMaterials: byCreation(raw.lineMaterials),
    payments: byCreation(raw.payments),
    occurrence: raw.occurrence,
    registrations: byCreation(raw.registrations),
  };
}

function paymentTotalsFor(
  snapshot: SimSnapshot,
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
  snapshot: SimSnapshot,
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

function liveSeatCount(snapshot: SimSnapshot): number {
  return snapshot.registrations.filter((registration) =>
    SEAT_HOLDING.has(registration.status),
  ).length;
}

function assertInvariants(
  snapshot: SimSnapshot,
  organizationId: Id<"organizations">,
  materialId: Id<"catalogMaterials">,
  occurrenceId: Id<"occurrences">,
  where: string,
): void {
  const material = must(snapshot.material, `${where}: material disappeared`);
  expect(material.organizationId, `${where}: material org`).toBe(
    organizationId,
  );
  expect(
    Number.isSafeInteger(material.currentStockMilli),
    `${where}: stock safe integer`,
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
    ledgerTotal += BigInt(movement.deltaMilli);
  }
  expect(ledgerTotal, `${where}: stock cache == sum(stockMovements)`).toBe(
    BigInt(material.currentStockMilli),
  );

  for (const booking of snapshot.bookings) {
    expect(booking.organizationId, `${where}: booking org`).toBe(
      organizationId,
    );
    const lines = snapshot.lines.filter(
      (line) => line.bookingId === booking._id,
    );
    let invoiceTotal = 0;
    for (const line of lines) {
      expect(
        line.setupFeeCents + line.timeCostCents + line.materialCostCents,
        `${where}: line components == line total`,
      ).toBe(line.lineTotalCents);
      expect(
        line.lineTotalCents,
        `${where}: line total non-negative`,
      ).toBeGreaterThanOrEqual(0);
      invoiceTotal += line.lineTotalCents;
      const matCost = snapshot.lineMaterials
        .filter((row) => row.bookingLineId === line._id)
        .reduce((sum, row) => sum + row.lineCostCents, 0);
      expect(
        matCost,
        `${where}: line material rows sum == line material cost`,
      ).toBe(line.materialCostCents);
    }
    expect(invoiceTotal, `${where}: booking total == sum(bookingLines)`).toBe(
      booking.totalCents,
    );

    const bookingPayments = snapshot.payments.filter(
      (payment) => payment.bookingId === booking._id,
    );
    let recordedNet = 0;
    let committedNet = 0;
    const paymentRowsById = new Map(
      bookingPayments
        .filter((payment) => payment.kind === "payment")
        .map((payment) => [payment._id, payment]),
    );
    for (const payment of bookingPayments) {
      expect(
        Number.isSafeInteger(payment.amountCents) && payment.amountCents > 0,
        `${where}: payment amount positive`,
      ).toBe(true);
      if (payment.kind === "refund") {
        expect(payment.status, `${where}: refunds recorded`).toBe("recorded");
        const original =
          payment.relatedPaymentId === undefined
            ? undefined
            : paymentRowsById.get(payment.relatedPaymentId);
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
    for (const [paymentId, payment] of paymentRowsById) {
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
      `${where}: totalPaid == recorded payments - recorded refunds`,
    ).toBe(recordedNet);
    expect(
      booking.totalPaidCents,
      `${where}: totalPaid >= 0`,
    ).toBeGreaterThanOrEqual(0);
    expect(
      booking.totalPaidCents,
      `${where}: totalPaid <= total (never overpaid)`,
    ).toBeLessThanOrEqual(booking.totalCents);
    expect(committedNet, `${where}: committed net >= 0`).toBeGreaterThanOrEqual(
      0,
    );
    expect(
      committedNet,
      `${where}: committed net <= total`,
    ).toBeLessThanOrEqual(booking.totalCents);
    if (booking.status === "paid" || booking.status === "claimed") {
      expect(
        booking.totalPaidCents,
        `${where}: paid/claimed fully covered`,
      ).toBe(booking.totalCents);
    }
    expect(
      booking.stockAllocated && booking.stockConsumed === true,
      `${where}: stockAllocated/stockConsumed exclusive`,
    ).toBe(false);
    const qty = bookingMaterialQuantity(snapshot, booking._id);
    const expectedAllocation =
      booking.stockConsumed === true || booking.stockAllocated ? -qty : 0;
    const marker = `booking:${booking._id}:material:${materialId}:`;
    const actualAllocation = snapshot.movements
      .filter((movement) => (movement.referenceId ?? "").includes(marker))
      .reduce((sum, movement) => sum + movement.deltaMilli, 0);
    expect(
      actualAllocation,
      `${where}: booking allocation matches flags (qty=${qty})`,
    ).toBe(expectedAllocation);
    if (booking.status === "cancelled" || booking.status === "rejected") {
      expect(
        booking.stockAllocated,
        `${where}: cancelled/rejected stockAllocated false`,
      ).toBe(false);
      expect(
        booking.stockConsumed,
        `${where}: cancelled/rejected stock not consumed`,
      ).not.toBe(true);
      expect(
        actualAllocation,
        `${where}: cancelled/rejected net allocation movements 0`,
      ).toBe(0);
    }
  }

  const occurrence = must(
    snapshot.occurrence,
    `${where}: occurrence disappeared`,
  );
  expect(occurrence._id, `${where}: occurrence id`).toBe(occurrenceId);
  expect(occurrence.organizationId, `${where}: occurrence org`).toBe(
    organizationId,
  );
  const liveSeats = liveSeatCount(snapshot);
  expect(
    occurrence.registeredCount,
    `${where}: registeredCount == live seat-holding registrations`,
  ).toBe(liveSeats);
  expect(liveSeats, `${where}: live seats <= capacity`).toBeLessThanOrEqual(
    occurrence.capacity,
  );
  expect(
    occurrence.registeredCount,
    `${where}: registeredCount <= capacity`,
  ).toBeLessThanOrEqual(occurrence.capacity);
  if (
    occurrence.status === "scheduled" &&
    occurrence.startsAt > Date.now() &&
    liveSeats < occurrence.capacity
  ) {
    expect(
      snapshot.registrations.some((row) => row.status === "waitlisted"),
      `${where}: no waitlist while a seat is open`,
    ).toBe(false);
  }
}

interface BookingHandle {
  id: Id<"bookings">;
  label: string;
  participantIndex: number;
}

interface OpOutcome {
  kind: string;
  target: string;
  bookingId?: Id<"bookings">;
  paymentLabel?: string;
  amountCents?: number;
  deltaMilli?: number;
  quantityMilli?: number;
  mode?: string;
  requestedTo?: string;
}

interface FinalSnapshot {
  stockMilli: number;
  jobs: Array<{
    label: string;
    status: string;
    totalCents: number;
    totalPaidCents: number;
    stockAllocated: boolean;
    stockConsumed: boolean;
  }>;
  events: Array<{
    label: string;
    status: string;
    totalCents: number;
    totalPaidCents: number;
  }>;
  occurrence: {
    status: string;
    capacity: number;
    registeredCount: number;
    liveSeats: number;
  };
  paymentRows: number;
  refundRows: number;
}

interface ScenarioResult {
  hash: string;
  finalSnapshot: FinalSnapshot;
  coverage: Record<string, number>;
}

async function runScenario(seed: number): Promise<ScenarioResult> {
  return withFakeClock(CLOCK_START, async () => {
    const rng = createSeededRng(seed);
    const trace = new TraceRecorder();
    const ctx = await setupUsers();

    // Isolated org: owner (staff tier) + 3 participants. Participants 0/1
    // create service jobs; participant 2 is reserved for the event path.
    const inserted = await ctx.t.run(async (c) => {
      const organizationId = await c.db.insert("organizations", {
        name: "Sim Bookings",
        slug: "sim-bookings",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      const ownerUserId = "sim-owner";
      const ownerProfileId = await c.db.insert("userProfile", {
        userId: ownerUserId,
        name: "Sim Owner",
        email: "sim-owner@example.test",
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
        profileId: Id<"userProfile">;
      }> = [];
      for (let index = 0; index < 3; index++) {
        const userId = `sim-participant-${index}`;
        const profileId = await c.db.insert("userProfile", {
          userId,
          name: `Sim Participant ${index}`,
          email: `sim-participant-${index}@example.test`,
          privileges: [],
          accountStatus: "active",
        });
        await c.db.insert("memberships", {
          organizationId,
          userProfileId: profileId,
          role: "member",
          status: "active",
        });
        participants.push({ userId, profileId });
      }
      return { organizationId, ownerUserId, ownerProfileId, participants };
    });
    const organizationId = inserted.organizationId;
    const ownerProfileId = inserted.ownerProfileId;
    const owner: Actor = ctx.t.withIdentity({
      subject: inserted.ownerUserId,
      name: "Sim Owner",
    });
    const participantActors: Array<Actor> = inserted.participants.map(
      (participant, index) =>
        ctx.t.withIdentity({
          subject: participant.userId,
          name: `Sim Participant ${index}`,
        }),
    );
    const participantActor = (index: number): Actor =>
      must(participantActors[index], `missing participant actor ${index}`);

    // Catalog + pricing + event fixtures (mirrors the stateful suite).
    const material = await owner.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Sim Resin",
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
      { organizationId, name: "Sim Book", currency: "PHP" },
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
    await owner.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "ticket",
      kind: "flat",
      amountCents: 12_000,
    });
    const serviceType = await owner.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Sim Service",
        slug: "sim-service",
        description: "sim service fixture",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
      },
    );
    const serviceEventTypeId = serviceType.eventTypeId as Id<"eventTypes">;
    const eventType = await owner.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Sim Event",
        slug: "sim-event",
        description: "sim event fixture",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 2,
        priceBookId,
      },
    );
    const eventEventTypeId = eventType.eventTypeId as Id<"eventTypes">;
    const jobBaseStart = CLOCK_START + 7 * DAY;
    const occurrenceStart = jobBaseStart + 3 * HOUR;
    const occurrence = await owner.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId: eventEventTypeId,
        startsAt: occurrenceStart,
        endsAt: occurrenceStart + HOUR,
        capacity: 2,
      },
    );
    const occurrenceId = occurrence.occurrenceId as Id<"occurrences">;

    let slotIndex = 0;
    let paymentCounter = 0;
    let refundCounter = 0;
    const jobHandles: Array<BookingHandle> = [];
    const eventHandles: Array<BookingHandle> = [];
    const paymentIds: Array<Id<"payments">> = [];
    const paymentLabels = new Map<Id<"payments">, string>();
    let storedRefundReplay:
      | {
          paymentId: Id<"payments">;
          amountCents: number;
          reference: string;
          clientRequestId: string;
          refundId: Id<"payments">;
          bookingId: Id<"bookings">;
        }
      | undefined;

    const loadAll = (where: string): Promise<SimSnapshot> =>
      loadSnapshot(ctx, organizationId, materialId, occurrenceId).then(
        (snapshot) => {
          assertInvariants(
            snapshot,
            organizationId,
            materialId,
            occurrenceId,
            where,
          );
          return snapshot;
        },
      );

    async function createJob(
      participantIndex: number,
      quantityMilli: number,
    ): Promise<BookingHandle> {
      const start = jobBaseStart + slotIndex * 2 * HOUR;
      slotIndex++;
      const created = await participantActor(participantIndex).mutation(
        api.bookings.bookings.createBooking,
        {
          organizationId,
          kind: "service_job",
          eventTypeId: serviceEventTypeId,
          title: `Sim Job ${seed}-${slotIndex}`,
          description: "sim scenario job",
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
      expect(created.totalCents, "created job total").toBe(
        30_000 + (quantityMilli * 200) / 1_000,
      );
      await owner.mutation(api.bookings.bookings.assignStaff, {
        organizationId,
        bookingId,
        staffProfileId: ownerProfileId,
      });
      const handle: BookingHandle = {
        id: bookingId,
        label: `job${jobHandles.length}`,
        participantIndex,
      };
      jobHandles.push(handle);
      return handle;
    }

    async function transition(
      kind: string,
      handle: BookingHandle,
      to: Doc<"bookings">["status"],
    ): Promise<OpOutcome> {
      await owner.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId,
        bookingId: handle.id,
        to,
      });
      return {
        kind,
        target: handle.label,
        bookingId: handle.id,
        requestedTo: to,
      };
    }

    async function recordPayment(
      kind: "staffPayment" | "participantPayment",
      handle: BookingHandle,
      amountCents: number,
      mode: PaymentMode,
    ): Promise<OpOutcome> {
      const actor =
        kind === "staffPayment"
          ? owner
          : participantActor(handle.participantIndex);
      const reference = `sim-${seed}-pay-${paymentCounter}`;
      paymentCounter++;
      const result = await actor.mutation(api.bookings.payments.recordPayment, {
        organizationId,
        bookingId: handle.id,
        amountCents,
        mode,
        reference,
      });
      const paymentId = result.paymentId as Id<"payments">;
      const label = `payment${paymentIds.length}`;
      paymentIds.push(paymentId);
      paymentLabels.set(paymentId, label);
      return {
        kind,
        target: handle.label,
        bookingId: handle.id,
        paymentLabel: label,
        amountCents,
        mode,
      };
    }

    async function confirmPaymentOp(
      paymentId: Id<"payments">,
    ): Promise<OpOutcome> {
      const snapshot = await loadAll("pre-confirm");
      const payment = must(
        snapshot.payments.find((row) => row._id === paymentId),
        "confirm target missing",
      );
      const handle = must(
        [...jobHandles, ...eventHandles].find(
          (candidate) => candidate.id === payment.bookingId,
        ),
        "confirm booking handle missing",
      );
      await owner.mutation(api.bookings.payments.confirmPayment, {
        organizationId,
        paymentId,
      });
      return {
        kind: "confirmPayment",
        target: handle.label,
        bookingId: handle.id,
        paymentLabel: paymentLabels.get(paymentId) ?? "payment?",
      };
    }

    async function refundOp(
      paymentId: Id<"payments">,
      amountCents: number,
      replayOf?: NonNullable<typeof storedRefundReplay>,
    ): Promise<OpOutcome> {
      const key = replayOf ? undefined : refundCounter++;
      const reference = replayOf?.reference ?? `sim-${seed}-refund-${key}`;
      const clientRequestId =
        replayOf?.clientRequestId ?? `sim-${seed}-refund-req-${key}`;
      const before = await loadAll("pre-refund");
      const beforeRefunds = before.payments.filter(
        (row) => row.kind === "refund" && row.relatedPaymentId === paymentId,
      ).length;
      const result = await owner.mutation(api.bookings.payments.refundPayment, {
        organizationId,
        paymentId,
        amountCents,
        reference,
        clientRequestId,
      });
      const after = await loadAll("post-refund");
      const afterRefunds = after.payments.filter(
        (row) => row.kind === "refund" && row.relatedPaymentId === paymentId,
      ).length;
      const payment = must(
        after.payments.find((row) => row._id === paymentId),
        "refund payment missing",
      );
      const handle = must(
        [...jobHandles, ...eventHandles].find(
          (candidate) => candidate.id === payment.bookingId,
        ),
        "refund booking handle missing",
      );
      if (replayOf) {
        // Exact replay must dedupe: same refund id, no new ledger row.
        expect(result.refundId, "refund replay returns same refund").toBe(
          replayOf.refundId,
        );
        expect(afterRefunds, "refund replay adds no refund row").toBe(
          beforeRefunds,
        );
        return {
          kind: "refundReplay",
          target: handle.label,
          bookingId: handle.id,
          paymentLabel: paymentLabels.get(paymentId) ?? "payment?",
          amountCents,
          mode: payment.mode,
        };
      }
      storedRefundReplay = {
        paymentId,
        amountCents,
        reference,
        clientRequestId,
        refundId: result.refundId as Id<"payments">,
        bookingId: handle.id,
      };
      return {
        kind: "refundPartial",
        target: handle.label,
        bookingId: handle.id,
        paymentLabel: paymentLabels.get(paymentId) ?? "payment?",
        amountCents,
        mode: payment.mode,
      };
    }

    async function adjustStockOp(deltaMilli: number): Promise<OpOutcome> {
      const before = await loadAll("pre-adjustStock");
      const stockBefore = must(
        before.material,
        "material missing before adjustStock",
      ).currentStockMilli;
      const result = await owner.mutation(api.catalog.materials.adjustStock, {
        organizationId,
        materialId,
        deltaMilli,
        reason: "adjustment",
      });
      expect(result.currentStockMilli, "adjustStock result stock").toBe(
        stockBefore + deltaMilli,
      );
      return { kind: "adjustStock", target: "material", deltaMilli };
    }

    async function createEventBookingOp(): Promise<OpOutcome> {
      const created = await participantActor(2).mutation(
        api.bookings.bookings.createBooking,
        {
          organizationId,
          kind: "event",
          eventTypeId: eventEventTypeId,
          occurrenceId,
          title: "Sim Event Booking",
          description: "sim scenario event booking",
          lines: [
            {
              itemId: "ticket",
              startsAt: occurrenceStart,
              endsAt: occurrenceStart + HOUR,
            },
          ],
        },
      );
      expect(created.totalCents, "event booking total").toBe(12_000);
      const handle: BookingHandle = {
        id: created.bookingId as Id<"bookings">,
        label: `event${eventHandles.length}`,
        participantIndex: 2,
      };
      eventHandles.push(handle);
      return {
        kind: "createEventBooking",
        target: handle.label,
        bookingId: handle.id,
        amountCents: created.totalCents,
      };
    }

    // Setup jobs (traced as the setup entry, executed at clock offset 0).
    const job0 = await createJob(0, 2_000);
    const job1 = await createJob(1, 3_000);
    await loadAll("setup");
    trace.record("setup", {
      offsetHours: 0,
      stockMilli: 20_000,
      jobs: jobHandles.length,
    });

    const amountFor = (
      snapshot: SimSnapshot,
      bookingId: Id<"bookings">,
      modeKind: "small" | "half" | "remaining",
    ): number => {
      const booking = must(
        snapshot.bookings.find((row) => row._id === bookingId),
        "amountFor booking missing",
      );
      const remaining =
        booking.totalCents - paymentTotalsFor(snapshot, bookingId).committedNet;
      if (modeKind === "remaining") return remaining;
      if (modeKind === "half") return Math.max(1, Math.floor(remaining / 2));
      return Math.min(1_000, remaining);
    };

    const backbone: Array<() => Promise<OpOutcome>> = [
      // 1. approve job0 (allocates its material stock)
      async () => transition("approveJob", job0, "approved"),
      // 2. participant records a payment on job0 (unverified)
      async () => {
        const snapshot = await loadAll("backbone-participantPay");
        const amountKind = pick(rng, ["small", "half"] as const);
        return recordPayment(
          "participantPayment",
          job0,
          amountFor(snapshot, job0.id, amountKind),
          chance(rng, 0.5) ? "gcash" : "cash",
        );
      },
      // 3. staff records a payment on job1 (recorded)
      async () => {
        const snapshot = await loadAll("backbone-staffPay");
        const amountKind = pick(rng, ["small", "half"] as const);
        return recordPayment(
          "staffPayment",
          job1,
          amountFor(snapshot, job1.id, amountKind),
          chance(rng, 0.5) ? "gcash" : "cash",
        );
      },
      // 4. staff confirms the participant payment (payment0)
      async () => confirmPaymentOp(must(paymentIds[0], "payment0 missing")),
      // 5. partial refund of the staff payment (payment1) with replay keys
      async () => {
        const snapshot = await loadAll("backbone-refund");
        const payment = must(
          snapshot.payments.find((row) => row._id === paymentIds[1]),
          "payment1 missing",
        );
        const refundable = payment.amountCents;
        const amountCents = pick(rng, [
          Math.min(1_000, refundable),
          Math.max(1, Math.floor(refundable / 2)),
        ]);
        return refundOp(payment._id, amountCents);
      },
      // 6. exact replay of the refund must dedupe
      async () => {
        const stored = must(storedRefundReplay, "stored refund missing");
        return refundOp(stored.paymentId, stored.amountCents, stored);
      },
      // 7. stock adjustment (seeded, kept non-negative)
      async () => {
        const snapshot = await loadAll("backbone-adjustStock");
        const stock = must(
          snapshot.material,
          "material missing",
        ).currentStockMilli;
        const delta = pick(rng, [5_000, -1_000, -2_000, 10_000]);
        return adjustStockOp(stock + delta >= 0 ? delta : 5_000);
      },
      // 8. create job2 with seeded quantity
      async () => {
        const quantityMilli = pick(rng, [1_000, 2_000, 3_000]);
        const handle = await createJob(pick(rng, [0, 1]), quantityMilli);
        return {
          kind: "createJob",
          target: handle.label,
          bookingId: handle.id,
          quantityMilli,
        };
      },
      // 9-15. reject -> reactivate -> approve -> cancel -> reactivate ->
      // approve -> complete on job2 (stock released on cancel, consumed
      // on completion).
      async () =>
        transition(
          "rejectJob",
          must(jobHandles[2], "job2 missing"),
          "rejected",
        ),
      async () =>
        transition(
          "reactivateJob",
          must(jobHandles[2], "job2 missing"),
          "pending",
        ),
      async () =>
        transition(
          "approveJob",
          must(jobHandles[2], "job2 missing"),
          "approved",
        ),
      async () =>
        transition(
          "cancelJob",
          must(jobHandles[2], "job2 missing"),
          "cancelled",
        ),
      async () =>
        transition(
          "reactivateJob",
          must(jobHandles[2], "job2 missing"),
          "pending",
        ),
      async () =>
        transition(
          "approveJob",
          must(jobHandles[2], "job2 missing"),
          "approved",
        ),
      async () =>
        transition(
          "completeJob",
          must(jobHandles[2], "job2 missing"),
          "completed",
        ),
      // 16-18. event booking path: create (seat), approve, cancel (release).
      async () => createEventBookingOp(),
      async () =>
        transition(
          "approveEventBooking",
          must(eventHandles[0], "event0 missing"),
          "approved",
        ),
      async () =>
        transition(
          "cancelEventBooking",
          must(eventHandles[0], "event0 missing"),
          "cancelled",
        ),
    ];

    async function fillerStep(): Promise<OpOutcome> {
      const snapshot = await loadAll("filler-start");
      const stock = must(
        snapshot.material,
        "material missing",
      ).currentStockMilli;
      const byId = new Map(snapshot.bookings.map((row) => [row._id, row]));
      const serviceJobs = jobHandles.filter((handle) => byId.has(handle.id));
      const statusOf = (handle: BookingHandle): string =>
        must(byId.get(handle.id), "filler booking missing").status;
      const remainingOf = (handle: BookingHandle): number => {
        const booking = must(byId.get(handle.id), "filler booking missing");
        return (
          booking.totalCents -
          paymentTotalsFor(snapshot, handle.id).committedNet
        );
      };

      type FillerKind =
        | "createJob"
        | "approveJob"
        | "staffPayment"
        | "participantPayment"
        | "confirmPayment"
        | "refundPartial"
        | "adjustStock"
        | "cancelJob"
        | "rejectJob"
        | "reactivateJob"
        | "completeJob";
      const weighted: Array<FillerKind> = [];
      const offer = (kind: FillerKind, weight: number, eligible: boolean) => {
        if (!eligible) return;
        for (let i = 0; i < weight; i++) weighted.push(kind);
      };
      const pendingJobs = serviceJobs.filter(
        (handle) => statusOf(handle) === "pending",
      );
      const payableJobs = serviceJobs.filter(
        (handle) =>
          ["pending", "approved", "completed"].includes(statusOf(handle)) &&
          remainingOf(handle) > 0,
      );
      const unverifiedPayments = paymentIds.filter((paymentId) => {
        const payment = snapshot.payments.find((row) => row._id === paymentId);
        if (payment?.status !== "unverified") return false;
        const booking = byId.get(payment.bookingId);
        return (
          booking !== undefined &&
          ["pending", "approved", "completed"].includes(booking.status)
        );
      });
      const refundablePayments = snapshot.payments.filter((payment) => {
        if (payment.kind !== "payment" || payment.status !== "recorded") {
          return false;
        }
        const booking = byId.get(payment.bookingId);
        if (!booking || booking.status === "claimed") return false;
        const already = snapshot.payments
          .filter(
            (row) =>
              row.kind === "refund" &&
              row.status === "recorded" &&
              row.relatedPaymentId === payment._id,
          )
          .reduce((sum, row) => sum + row.amountCents, 0);
        return payment.amountCents - already > 0;
      });
      offer("createJob", 2, jobHandles.length < 10);
      offer(
        "approveJob",
        3,
        pendingJobs.some(
          (handle) => bookingMaterialQuantity(snapshot, handle.id) <= stock,
        ),
      );
      offer("staffPayment", 3, payableJobs.length > 0);
      offer("participantPayment", 2, payableJobs.length > 0);
      offer("confirmPayment", 2, unverifiedPayments.length > 0);
      offer("refundPartial", 2, refundablePayments.length > 0);
      offer("adjustStock", 2, true);
      offer(
        "cancelJob",
        1,
        serviceJobs.some((handle) =>
          ["pending", "approved"].includes(statusOf(handle)),
        ),
      );
      offer("rejectJob", 1, pendingJobs.length > 0);
      offer(
        "reactivateJob",
        1,
        serviceJobs.some((handle) =>
          ["rejected", "cancelled"].includes(statusOf(handle)),
        ),
      );
      offer(
        "completeJob",
        2,
        serviceJobs.some((handle) => statusOf(handle) === "approved"),
      );

      const kind = pick(rng, weighted);
      const mode: PaymentMode = chance(rng, 0.5) ? "gcash" : "cash";
      switch (kind) {
        case "createJob": {
          const quantityMilli = pick(rng, [1_000, 2_000, 3_000]);
          const handle = await createJob(pick(rng, [0, 1]), quantityMilli);
          return {
            kind,
            target: handle.label,
            bookingId: handle.id,
            quantityMilli,
          };
        }
        case "approveJob": {
          const targets = pendingJobs.filter(
            (handle) => bookingMaterialQuantity(snapshot, handle.id) <= stock,
          );
          return transition(kind, pick(rng, targets), "approved");
        }
        case "staffPayment":
        case "participantPayment": {
          const handle = pick(rng, payableJobs);
          const amountKind = pick(rng, ["small", "half", "remaining"] as const);
          return recordPayment(
            kind,
            handle,
            amountFor(snapshot, handle.id, amountKind),
            mode,
          );
        }
        case "confirmPayment":
          return confirmPaymentOp(pick(rng, unverifiedPayments));
        case "refundPartial": {
          const payment = pick(rng, refundablePayments);
          const already = snapshot.payments
            .filter(
              (row) =>
                row.kind === "refund" &&
                row.status === "recorded" &&
                row.relatedPaymentId === payment._id,
            )
            .reduce((sum, row) => sum + row.amountCents, 0);
          const refundable = payment.amountCents - already;
          const amountCents = pick(rng, [
            Math.min(1_000, refundable),
            Math.max(1, Math.floor(refundable / 2)),
            refundable,
          ]);
          return refundOp(payment._id, amountCents);
        }
        case "adjustStock": {
          const magnitude = randInt(rng, 1, 8) * 1_000;
          const wanted = chance(rng, 0.5) ? magnitude : -magnitude;
          return adjustStockOp(stock + wanted >= 0 ? wanted : magnitude);
        }
        case "cancelJob": {
          const targets = serviceJobs.filter((handle) =>
            ["pending", "approved"].includes(statusOf(handle)),
          );
          return transition(kind, pick(rng, targets), "cancelled");
        }
        case "rejectJob":
          return transition(kind, pick(rng, pendingJobs), "rejected");
        case "reactivateJob": {
          const targets = serviceJobs.filter((handle) =>
            ["rejected", "cancelled"].includes(statusOf(handle)),
          );
          return transition(kind, pick(rng, targets), "pending");
        }
        case "completeJob": {
          const targets = serviceJobs.filter(
            (handle) => statusOf(handle) === "approved",
          );
          return transition(kind, pick(rng, targets), "completed");
        }
      }
    }

    const coverage: Record<string, number> = {};
    let offsetHours = 0;
    for (let step = 0; step < OP_COUNT; step++) {
      vi.advanceTimersByTime(HOUR);
      offsetHours++;
      const backboneStep = backbone[step];
      const outcome =
        backboneStep !== undefined ? await backboneStep() : await fillerStep();
      coverage[outcome.kind] = (coverage[outcome.kind] ?? 0) + 1;
      const after = await loadAll(`op-${step}-${outcome.kind}`);
      const booking =
        outcome.bookingId === undefined
          ? undefined
          : after.bookings.find((row) => row._id === outcome.bookingId);
      const occurrence = must(after.occurrence, "occurrence missing after op");
      trace.record(outcome.kind, {
        step,
        offsetHours,
        target: outcome.target,
        payment: outcome.paymentLabel,
        amountCents: outcome.amountCents,
        deltaMilli: outcome.deltaMilli,
        quantityMilli: outcome.quantityMilli,
        mode: outcome.mode,
        requestedTo: outcome.requestedTo,
        resultStatus: booking?.status,
        totalCents: booking?.totalCents,
        totalPaidCents: booking?.totalPaidCents,
        stockMilli: must(after.material, "material missing after op")
          .currentStockMilli,
        liveSeats: liveSeatCount(after),
        registeredCount: occurrence.registeredCount,
      });
    }

    const final = await loadAll("final");
    const bookingByHandleId = new Map(
      final.bookings.map((row) => [row._id, row]),
    );
    const finalSnapshot: FinalSnapshot = {
      stockMilli: must(final.material, "material missing at final")
        .currentStockMilli,
      jobs: jobHandles.map((handle) => {
        const booking = must(
          bookingByHandleId.get(handle.id),
          "final job missing",
        );
        return {
          label: handle.label,
          status: booking.status,
          totalCents: booking.totalCents,
          totalPaidCents: booking.totalPaidCents,
          stockAllocated: booking.stockAllocated,
          stockConsumed: booking.stockConsumed === true,
        };
      }),
      events: eventHandles.map((handle) => {
        const booking = must(
          bookingByHandleId.get(handle.id),
          "final event booking missing",
        );
        return {
          label: handle.label,
          status: booking.status,
          totalCents: booking.totalCents,
          totalPaidCents: booking.totalPaidCents,
        };
      }),
      occurrence: {
        status: must(final.occurrence, "occurrence missing at final").status,
        capacity: must(final.occurrence, "occurrence missing at final")
          .capacity,
        registeredCount: must(final.occurrence, "occurrence missing at final")
          .registeredCount,
        liveSeats: liveSeatCount(final),
      },
      paymentRows: final.payments.filter((row) => row.kind === "payment")
        .length,
      refundRows: final.payments.filter((row) => row.kind === "refund").length,
    };
    trace.record("final", finalSnapshot);
    return { hash: trace.hash(), finalSnapshot, coverage };
  });
}

describe("seeded bookings simulation (deterministic)", () => {
  test("same seed reproduces identical trace hash and final snapshot; different seed diverges", async () => {
    // 2030-01-07 is a Monday (sanity check on the fixed clock start).
    expect(new Date(CLOCK_START).getUTCDay()).toBe(1);

    const first = await runScenario(PRIMARY_SEED);
    const second = await runScenario(PRIMARY_SEED);
    expect(second.hash, "same-seed trace hash").toBe(first.hash);
    expect(second.finalSnapshot, "same-seed final invariant snapshot").toEqual(
      first.finalSnapshot,
    );
    console.log(
      `booking-sim seed=${PRIMARY_SEED} hash=${first.hash} coverage=${JSON.stringify(first.coverage)}`,
    );
    expect(first.hash.endsWith(`:${EXPECTED_TRACE_ENTRIES}`)).toBe(true);
    expect(first.hash).toMatch(/^[0-9a-f]{8}:\d+$/);

    // Backbone milestone coverage is seed-independent by construction.
    for (const kind of [
      "createJob",
      "approveJob",
      "participantPayment",
      "staffPayment",
      "confirmPayment",
      "refundPartial",
      "refundReplay",
      "adjustStock",
      "rejectJob",
      "reactivateJob",
      "cancelJob",
      "completeJob",
      "createEventBooking",
      "approveEventBooking",
      "cancelEventBooking",
    ]) {
      expect(first.coverage[kind] ?? 0, `coverage for ${kind}`).toBeGreaterThan(
        0,
      );
    }

    const alt = await runScenario(ALT_SEED);
    console.log(
      `booking-sim seed=${ALT_SEED} hash=${alt.hash} coverage=${JSON.stringify(alt.coverage)}`,
    );
    expect(alt.hash, "different-seed trace hash diverges").not.toBe(first.hash);
    expect(alt.hash.endsWith(`:${EXPECTED_TRACE_ENTRIES}`)).toBe(true);
  }, 120_000);
});
