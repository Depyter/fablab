// Conformance: executed evidence that the formal artifacts (Z3 specs,
// LemmaScript/Dafny model, Quint phase1-3 invariants) describe the shipped
// code. Driven by tools/verify-conformance.mjs (see docs/rules.md §5).
// Labels, honestly: differential checks below are exhaustive over the stated
// finite domains for the rounding functions, and sampled (fast-check, seeded)
// for the stateful booking scenario. Neither is a proof about convex-test.
import { readFileSync } from "node:fs";
import * as fc from "fast-check";
import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { SERVICE_JOB_WORKFLOW } from "../convex/bookings/lifecycle";
import { SEAT_HOLDING } from "../convex/events/registrations";
import { quotePriceBook } from "../shared/pricingEngine";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import {
  applyBasisPoints,
  taxExclusiveCents,
} from "../shared/verified/basisPoints";
import { flushScheduledFunctions, setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Conformance scenario creates benign catalog/booking text; text moderation is
// covered fail-closed in phase7ModerationQueue.test.ts.
enableUnmoderatedTextForTests();

const HOUR = 3600_000;
const DAY = 86_400_000;

// Z3 T1/T2/T5 rounding characterization (verification/z3-proofs.mjs):
// d = round(p/10000)  <=>  d*10000 - 5000 <= p < d*10000 + 5000  (p >= 0)
function roundingSpecHolds(product: number, rounded: number): boolean {
  return (
    product >= rounded * 10_000 - 5_000 && product < rounded * 10_000 + 5_000
  );
}

describe("conformance: Z3 specs <-> TS money (exhaustive small domain)", () => {
  test("T1/T2: applyBasisPoints satisfies the Z3 rounding characterization and bounds", () => {
    const bps = [0, 1, 33, 2500, 4999, 5000, 5001, 9999, 10_000];
    for (let amount = 0; amount <= 500; amount++) {
      for (const bp of bps) {
        const d = applyBasisPoints(amount, bp);
        expect(
          roundingSpecHolds(amount * bp, d),
          `amount=${amount} bp=${bp}`,
        ).toBe(true);
        expect(d).toBeGreaterThanOrEqual(0);
        expect(d).toBeLessThanOrEqual(amount);
      }
    }
  });

  test("T5: inclusive tax carve-out stays within [0, net] (Z3 T5 encodes mulDivRound(net,bp,10000+bp))", () => {
    // Conformance finding: Z3 T5 is the INCLUSIVE carve-out in
    // quotePriceBook, not taxExclusiveCents (exclusive tax legitimately
    // exceeds net when bp > 10000). Test each against its own spec.
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 100_000 }),
        (net, bp) => {
          const q = quotePriceBook(
            {
              id: "t",
              currency: "PHP",
              items: [{ id: "x", kind: "flat", amountCents: net }],
            },
            {
              selections: [{ itemId: "x" }],
              tax: { rateBp: bp, inclusive: true },
            },
          );
          return q.taxCents >= 0 && q.taxCents <= net && q.totalCents === net;
        },
      ),
      { seed: 99, numRuns: 200 },
    );
    // Exclusive path: characterization holds; [0, net] bound only bp<=10000.
    for (let net = 0; net <= 300; net++) {
      for (const bp of [0, 1, 500, 5000, 10_000]) {
        const tax = taxExclusiveCents(net, bp);
        expect(roundingSpecHolds(net * bp, tax)).toBe(true);
        expect(tax).toBeGreaterThanOrEqual(0);
        expect(tax).toBeLessThanOrEqual(net);
      }
    }
  });

  test("T2 via TS: quotePriceBook discount+deposit split reconciles", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        fc.integer({ min: 0, max: 10_000 }),
        (amount, discountBp, depositBp) => {
          const q = quotePriceBook(
            {
              id: "t",
              currency: "PHP",
              items: [{ id: "x", kind: "flat", amountCents: amount }],
            },
            { selections: [{ itemId: "x" }], discountBp, depositBp },
          );
          return (
            q.discountCents === applyBasisPoints(q.subtotalCents, discountBp) &&
            q.depositCents + q.balanceDueCents === q.totalCents &&
            q.depositCents >= 0 &&
            q.balanceDueCents >= 0
          );
        },
      ),
      { seed: 20261222, numRuns: 200 },
    );
  });
});

describe("conformance: Dafny model <-> TS (LemmaScript differential)", () => {
  // shared/verified/basisPoints.dfy defines both functions as
  // FloorReal((amount*bp/10000) + 0.5) over integers. For non-negative
  // safe-integer products Math.round agrees; exhaustive check here pins
  // the TS implementation to that model on a finite domain.
  const dafnyModel = (amount: number, bp: number) =>
    Math.floor(amount * bp * 0.0001 + 0.5);

  test("applyBasisPoints == Dafny FloorReal model (exhaustive 0..2000 x bp set)", () => {
    const bps = [0, 1, 7, 3333, 4999, 5000, 5001, 9999, 10_000];
    for (let amount = 0; amount <= 2000; amount++)
      for (const bp of bps)
        expect(applyBasisPoints(amount, bp), `a=${amount} bp=${bp}`).toBe(
          dafnyModel(amount, bp),
        );
  });

  test("taxExclusiveCents == Dafny model", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 100_000 }),
        (net, bp) => taxExclusiveCents(net, bp) === dafnyModel(net, bp),
      ),
      { seed: 7, numRuns: 200 },
    );
  });

  test("safe-integer guard outside the proof: pricingEngine throws on overflow product", () => {
    expect(() =>
      quotePriceBook(
        {
          id: "t",
          currency: "PHP",
          items: [{ id: "x", kind: "flat", amountCents: 2 ** 53 - 1 }],
        },
        { selections: [{ itemId: "x" }], discountBp: 10_000 },
      ),
    ).toThrow(/safe integer/);
  });
});

describe("conformance: spec constants <-> code constants (drift)", () => {
  test("phase3 isEdge == SERVICE_JOB_WORKFLOW.transitions; STATUSES == workflow states", () => {
    const spec = readFileSync("spec/phase3-bookings.qnt", "utf8");
    const specEdges = new Map<string, Set<string>>();
    for (const m of spec.matchAll(
      /src == "(\w+)"\s+and\s+dst(?:\.in\(Set\(([^)]*)\)| == "(\w+)")/g,
    )) {
      const src = m[1];
      const dstSet = m[2];
      const dstSingle = m[3];
      if (src === undefined) continue;
      const targets: Array<string> = [];
      if (dstSingle !== undefined) {
        targets.push(dstSingle);
      } else if (dstSet !== undefined) {
        for (const match of dstSet.matchAll(/"([^"]+)"/g)) {
          const target = match[1];
          if (target !== undefined) targets.push(target);
        }
      }
      // Quint or-clauses UNION for duplicate src (same semantics as the
      // tool; review H3 showed overwrite-vs-union divergence is a real
      // blind spot — both oracles must implement or-semantics).
      const prev = specEdges.get(src) ?? new Set<string>();
      for (const t of targets) prev.add(t);
      specEdges.set(src, prev);
    }
    expect(specEdges.size).toBeGreaterThan(0);
    const codeEdges = (
      SERVICE_JOB_WORKFLOW as unknown as {
        transitions: Record<string, string[]>;
      }
    ).transitions;
    expect(new Set(Object.keys(codeEdges))).toEqual(new Set(specEdges.keys()));
    for (const [from, targets] of Object.entries(codeEdges))
      expect(new Set(targets), `edge ${from}`).toEqual(specEdges.get(from));
    const statusSet =
      spec.match(/pure val STATUSES = Set\(([^)]*)\)/)?.[1] ?? "";
    const specStates = new Set(
      [...statusSet.matchAll(/"([^"]+)"/g)]
        .map((x) => x[1])
        .filter((x): x is string => x !== undefined),
    );
    expect(specStates).toEqual(
      new Set((SERVICE_JOB_WORKFLOW as unknown as { states: string[] }).states),
    );
  });

  test("phase2 isSeatHolding == registrations SEAT_HOLDING", () => {
    const spec = readFileSync("spec/phase2-protocol.qnt", "utf8");
    const def = spec.slice(
      spec.indexOf("pure def isSeatHolding"),
      spec.indexOf("pure def seatHoldingCount"),
    );
    const specSet = new Set(
      [...def.matchAll(/s == "(\w+)"/g)].map((m) => m[1]),
    );
    expect(specSet).toEqual(new Set(SEAT_HOLDING));
  });
});

// --- stateful scenario: seeded walk over the real lifecycle, asserting the
// phase3 Quint invariants after every step (the MBT layer the specs lacked).
function nextMonday9am(): number {
  const today = startOfDayWithOffset(Date.now(), 480);
  const dow = weekdayWithOffset(today, 480);
  let candidate = today + ((1 - dow + 7) % 7) * DAY + 9 * HOUR;
  if (candidate <= Date.now()) candidate += 7 * DAY;
  return candidate;
}
function mulberry32(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("conformance: stateful booking scenario vs phase3 invariants", () => {
  test("seeded walk: graph, stock conservation, invoice=Σlines, paid entry (40 steps)", async () => {
    const ctx = await setupUsers();
    const { organizationId } = await ctx.tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name: "Conformance Lab" },
    );
    const { invitationId } = await ctx.tMaker.mutation(
      api.identity.memberships.inviteMember,
      { organizationId, email: "delivered+harley@resend.dev", role: "member" },
    );
    await ctx.tHarley.mutation(api.identity.memberships.acceptInvitation, {
      invitationId,
    });
    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      {
        organizationId,
        name: "Shop",
        currency: "PHP",
      },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "fab",
      kind: "time",
      setupFeeCents: 15_000,
      timeRateCents: 30_000,
      unitName: "hour",
    });
    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "PLA",
        category: "Filament",
        unit: "grams",
        initialStockMilli: 10_000,
        unitPriceCents: 200,
        costPerUnitCents: 100,
      },
    );
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Fabrication",
        slug: "fab-conf",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
      },
    );
    const start = nextMonday9am();
    const created = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "service_job",
        eventTypeId,
        title: "Conformance job",
        description: "seeded walk",
        lines: [
          {
            itemId: "fab",
            startsAt: start,
            endsAt: start + HOUR,
            materials: [{ materialId, quantityMilli: 2000 }],
          },
        ],
      },
    );
    const bookingId = created.bookingId as Id<"bookings">;
    const total = created.totalCents;
    expect(total).toBe(45_400);

    const transitions = (
      SERVICE_JOB_WORKFLOW as unknown as {
        transitions: Record<string, string[]>;
      }
    ).transitions;
    const rng = mulberry32(20261222);
    let status = "pending";
    let assigned = false;
    let paidTotal = 0;
    let prevStatus = status;
    let stepNo = 0;
    let statusChanges = 0;

    const assertInvariants = async (where: string) => {
      const b = await ctx.tMaker.query(api.bookings.bookings.getBooking, {
        organizationId,
        bookingId,
      });
      const mat = await ctx.t.run(async (c) => {
        const doc = await c.db.get("catalogMaterials", materialId);
        return { currentStockMilli: doc?.currentStockMilli ?? -1 };
      });
      const lineSum = b.lines.reduce((n, l) => n + l.lineTotalCents, 0);
      expect(b.totalCents, `${where}: invoice=Σlines`).toBe(lineSum);
      expect(b.totalPaidCents, `${where}: paidTotal model`).toBe(paidTotal);
      // stock_conservation (phase3): stock = initial - qty iff allocated or consumed
      const held = b.stockAllocated || b.stockConsumed;
      expect(
        mat.currentStockMilli,
        `${where}: stock conservation (status=${b.status} alloc=${b.stockAllocated} cons=${b.stockConsumed})`,
      ).toBe(held ? 8_000 : 10_000);
      expect(mat.currentStockMilli).toBeGreaterThanOrEqual(0);
      if (b.status !== prevStatus) {
        // Snapshot oracle allows one extra system hop inside a step
        // (e.g. approved->completed->paid via outbox auto-pay on flush);
        // the strict per-edge check is the domainEvents trace validation
        // below, which sees each individual transition.
        const direct = transitions[prevStatus]?.includes(b.status);
        const twoHop = Object.keys(transitions).some(
          (mid) =>
            transitions[prevStatus]?.includes(mid) &&
            transitions[mid]?.includes(b.status),
        );
        expect(
          direct || twoHop,
          `${where}: edge ${prevStatus}->${b.status} in workflow graph (or via one system hop)`,
        ).toBe(true);
        statusChanges++;
      }
      // paid_entry_was_full (phase3) in its repaired form: no refunds in
      // this walk, so paid/claimed must be fully covered.
      if (b.status === "paid" || b.status === "claimed")
        expect(
          b.totalPaidCents,
          `${where}: paid entry fully covered`,
        ).toBeGreaterThanOrEqual(b.totalCents);
      prevStatus = b.status;
      status = b.status;
    };

    await assertInvariants("init");
    for (let step = 0; step < 40; step++) {
      const valid: string[] = [];
      if (!assigned) valid.push("assign");
      if (status === "pending" && assigned) valid.push("approve");
      // terminal exits only after the walk has exercised the happy path
      if (stepNo >= 10 && status === "pending" && assigned)
        valid.push("reject");
      if (stepNo >= 10 && (status === "pending" || status === "approved"))
        valid.push("cancel");
      if (status === "approved") valid.push("complete");
      if (status === "completed") valid.push("reopen");
      if (status === "paid") valid.push("claim");
      if (status === "claimed") valid.push("unclaim");
      if (
        ["pending", "approved", "completed"].includes(status) &&
        paidTotal < total
      )
        valid.push("pay");
      if (valid.length === 0) break;
      const action = valid[Math.floor(rng() * valid.length)];
      stepNo++;
      if (action === "assign") {
        await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
          organizationId,
          bookingId,
          staffProfileId: ctx.makerId,
        });
        assigned = true;
      } else if (action === "pay") {
        const remaining = total - paidTotal;
        const choice = [10_000, 5_000, remaining][Math.floor(rng() * 3)];
        const amt = Math.min(remaining, choice ?? remaining);
        const r = await ctx.tMaker.mutation(
          api.bookings.payments.recordPayment,
          {
            organizationId,
            bookingId,
            amountCents: amt,
            mode: "cash",
            reference: `conf-${stepNo}`,
          },
        );
        paidTotal = r.totalPaidCents;
      } else if (action === "cancel" || action === "reject") {
        await ctx.tMaker.mutation(
          api.bookings.bookings.transitionBookingStatus,
          {
            organizationId,
            bookingId,
            to: action === "cancel" ? "cancelled" : "rejected",
          },
        );
        await flushScheduledFunctions(ctx.t);
        await assertInvariants(action);
        break;
      } else {
        const to =
          action === "approve"
            ? "approved"
            : action === "complete"
              ? "completed"
              : action === "reopen"
                ? "approved"
                : action === "claim"
                  ? "claimed"
                  : "paid";
        await ctx.tMaker.mutation(
          api.bookings.bookings.transitionBookingStatus,
          {
            organizationId,
            bookingId,
            to,
          },
        );
      }
      await flushScheduledFunctions(ctx.t);
      await assertInvariants(`${action}@${stepNo}`);
    }
    expect(stepNo).toBeGreaterThan(3);

    // Trace validation: the durable domainEvents trace must only contain
    // workflow-valid status changes.
    const events = await ctx.t.run(async (c) =>
      c.db.query("domainEvents").collect(),
    );
    const statusEvents = events.filter(
      (e) =>
        e.aggregateId === bookingId && e.eventType === "booking.statusChanged",
    );
    // Every observed transition emits exactly one booking.statusChanged
    // event (two-hop steps emit two), so the trace must cover all of them.
    expect(statusEvents.length).toBeGreaterThanOrEqual(
      Math.max(1, statusChanges),
    );
    for (const e of statusEvents) {
      const payload = JSON.parse(e.payload) as Record<string, unknown>;
      const from = typeof payload.from === "string" ? payload.from : null;
      const to = typeof payload.to === "string" ? payload.to : null;
      if (from && to)
        expect(transitions[from], `trace edge ${from}->${to}`).toContain(to);
    }
  });

  test("refund after paid repairs to covered state (paid_entry invariant, strong form)", async () => {
    const ctx = await setupUsers();
    const { organizationId } = await ctx.tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name: "Refund Lab" },
    );
    const { invitationId } = await ctx.tMaker.mutation(
      api.identity.memberships.inviteMember,
      { organizationId, email: "delivered+harley@resend.dev", role: "member" },
    );
    await ctx.tHarley.mutation(api.identity.memberships.acceptInvitation, {
      invitationId,
    });
    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      {
        organizationId,
        name: "Shop2",
        currency: "PHP",
      },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "ticket",
      kind: "flat",
      amountCents: 10_000,
    });
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Ticket",
        slug: "ticket-conf",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
      },
    );
    const created = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "service_job",
        eventTypeId,
        title: "Refund job",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: nextMonday9am(),
            endsAt: nextMonday9am() + HOUR,
          },
        ],
      },
    );
    await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
      organizationId,
      bookingId: created.bookingId,
      staffProfileId: ctx.makerId,
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: created.bookingId,
      to: "approved",
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId,
      bookingId: created.bookingId,
      to: "completed",
    });
    const paid = await ctx.tMaker.mutation(
      api.bookings.payments.recordPayment,
      {
        organizationId,
        bookingId: created.bookingId,
        amountCents: created.totalCents,
        mode: "cash",
        reference: "conf-full-1",
      },
    );
    expect(paid.bookingStatus).toBe("paid");
    await ctx.tMaker.mutation(api.bookings.payments.refundPayment, {
      organizationId,
      paymentId: paid.paymentId,
      amountCents: 1000,
      reference: "conf-refund-1",
    });
    const afterRefund = await ctx.tMaker.query(
      api.bookings.bookings.getBooking,
      {
        organizationId,
        bookingId: created.bookingId,
      },
    );
    // Phase3 invariant (repaired form in current code, payments.ts refund
    // path): refunding a paid booking below total MUST repair to completed.
    expect(afterRefund.totalPaidCents).toBeLessThan(afterRefund.totalCents);
    expect(afterRefund.status).toBe("completed");
  });
});
