// Invariants: OB-01 to OB-33 and CN-09 to CN-16 (docs/invariants.md Sections 5 and 7). Keep this comment and docs/invariants.md in sync with the assertions below.
// Deterministic seeded outbox/reconciliation simulation (sampled
// simulation with fixed seeds, not a proof), built on the shared harness
// in ./harness and the patterns in test/outboxLanes.test.ts.
//
// Backbone (seed-independent structure, seeded parameters):
// - Shop (org, price book, event type) plus occurrences/bookings created
//   through the public APIs on a fresh convex-test instance per run.
// - One booking (Bpend) is flipped to moderationStatus "pending" right
//   after creation; its booking.created effect retries (never leaks)
//   until a seeded tick flips it back to "clean".
// - A dedicated occurrence (Odead) carries a manually seeded split
//   occurrence.cancelled pair whose state row has an invalid
//   actorProfileId payload, so it fails deterministically through the
//   30s/60s/120s/240s backoff ladder and dead-letters after 5 attempts.
//   While dead-lettered (and while merely pending), the dependent effect
//   row must stay untouched (attempts 0, no notification) and the linked
//   booking must not be cascade-cancelled; a seeded delay after the
//   dead-letter is observed, staff requeue the event with a fixed
//   payload and both lanes then succeed in order.
// - An archived-organization domain event is injected at a seeded tick;
//   the processor must consume it as an auditable archived skip without
//   running any handler.
// - Seeded random interleavings (approve / update / payment / create /
//   cancel booking, create occurrence+booking) run for the first ticks.
//
// Every 30s tick: set the fake clock, run the tick's actions, call
// processDomainEvents({now}) and flush scheduled functions, then assert
// from the domainEvents snapshot that (a) no event was processed out of
// per-aggregate, per-lane sequence order, (b) a dead-lettered (or
// pending) state row blocks dependent effects, and (c) record a semantic
// trace entry (tick actions, processed event descriptors in processor
// dispatch order, run counts). The loop ends quiescent (all events
// consumed) within MAX_TICKS, after which reconciliation with fix:true
// must report zero drift (twice: repair run and idempotent re-run).
//
// Determinism: the same seed twice on fresh instances must produce an
// identical TraceRecorder hash and final snapshot; a different seed must
// diverge. Trace entries are semantic only (ordinal labels like "B0" /
// "Omain", sequences, event types, counts, tick offsets) — no raw ids or
// wall-clock timestamps.
import { makeFunctionReference } from "convex/server";
import { describe, expect, test, vi } from "vitest";
import { api, internal } from "../../convex/_generated/api";
import type { Doc, Id } from "../../convex/_generated/dataModel";
import type { ReconciliationReport } from "../../convex/reconciliation/service";
import { flushScheduledFunctions, setupUsers } from "../helper";
import { enableUnmoderatedTextForTests } from "../testEnv";
import {
  chance,
  createSeededRng,
  pick,
  randInt,
  TraceRecorder,
  withFakeClock,
} from "./harness";

// Benign fixture text only; moderation gating itself is covered by the
// dedicated moderation suites. The pending->clean flip below is patched
// directly, mirroring test/commsModerationCapsAdversarial.test.ts.
enableUnmoderatedTextForTests();

const HOUR = 3_600_000;
const DAY = 86_400_000;
const TICK_MS = 30_000;
// Monday 2030-01-07 09:00 UTC. All occurrence/booking slots sit a week
// ahead so the +30s-per-tick fake clock never crosses a slot start.
const CLOCK_START = Date.UTC(2030, 0, 7, 9, 0, 0);
const PRIMARY_SEED = 20261225;
const ALT_SEED = 20261226;
const ACTION_TICKS = 12;
const MAX_TICKS = 48;
const PROCESS_LIMIT = 50;

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type Actor = ReturnType<Ctx["t"]["withIdentity"]>;
type DomainEventRow = Doc<"domainEvents">;

const runReconciliationRef = makeFunctionReference<
  "mutation",
  {
    organizationId?: Id<"organizations">;
    now?: number;
    fix?: boolean;
    limit?: number;
  },
  ReconciliationReport
>("reconciliation:runReconciliation");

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

function laneRank(row: DomainEventRow): number {
  return row.lane === "state" ? 0 : 1;
}

/** Successfully processed (not dead-lettered, not an archived skip). */
function isSuccess(row: DomainEventRow): boolean {
  return (
    row.consumedAt > 0 && row.deadLetteredAt === undefined && row.attempts > 0
  );
}

function isDeadLettered(row: DomainEventRow): boolean {
  return row.deadLetteredAt !== undefined;
}

function isArchivedSkip(row: DomainEventRow): boolean {
  return (
    row.consumedAt > 0 &&
    row.attempts === 0 &&
    (row.lastError?.includes("archived") ?? false)
  );
}

interface BookingHandle {
  id: Id<"bookings">;
  label: string;
  title: string;
  status: "pending" | "approved" | "cancelled";
  paidCents: number;
  totalCents: number;
  special: "none" | "pendingModeration" | "deadLinked";
}

interface OccurrenceHandle {
  id: Id<"occurrences">;
  label: string;
  startsAt: number;
}

interface Shop {
  organizationId: Id<"organizations">;
  eventTypeId: Id<"eventTypes">;
  eveId: Id<"userProfile">;
  eveActor: Actor;
}

async function createExtraUser(
  ctx: Ctx,
  userId: string,
  name: string,
  email: string,
): Promise<{ id: Id<"userProfile">; t: Actor }> {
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

async function createShop(ctx: Ctx): Promise<Shop> {
  const eve = await createExtraUser(
    ctx,
    "outbox-sim-eve",
    "Eve Sim",
    "delivered+outboxsim-eve@resend.dev",
  );
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name: "Outbox Simulation Lab" },
  );
  const organizationId = created.organizationId as Id<"organizations">;
  await ctx.t.run(async (c) => {
    await c.db.insert("memberships", {
      organizationId,
      userProfileId: ctx.harleyId,
      role: "member",
      status: "active",
    });
    await c.db.insert("memberships", {
      organizationId,
      userProfileId: eve.id,
      role: "member",
      status: "active",
    });
  });
  const { priceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId, name: "Outbox Sim Book", currency: "PHP" },
  );
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId,
    priceBookId: priceBookId as Id<"priceBooks">,
    itemId: "ticket",
    kind: "flat",
    amountCents: 10_000,
  });
  const { eventTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: "Outbox Sim Event",
      slug: "outbox-sim-event",
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 10,
      priceBookId: priceBookId as Id<"priceBooks">,
    },
  );
  return {
    organizationId,
    eventTypeId: eventTypeId as Id<"eventTypes">,
    eveId: eve.id,
    eveActor: eve.t,
  };
}

/**
 * Per-aggregate ordering invariants over one domainEvents snapshot:
 * - a successfully processed effect row implies every older effect row
 *   in the aggregate is terminal (processed or dead-lettered — dead
 *   effects do not block newer effects) and every state row at or before
 *   its sequence was successfully processed (state before effects);
 * - a successfully processed state row implies no older state row is
 *   still unconsumed.
 * Archived-organization rows are excluded (they are consumed as skips).
 */
function assertOrdering(
  rows: Array<DomainEventRow>,
  archivedOrgId: Id<"organizations"> | undefined,
  labelFor: (row: DomainEventRow) => string,
  where: string,
): void {
  const groups = new Map<string, Array<DomainEventRow>>();
  for (const row of rows) {
    if (archivedOrgId !== undefined && row.organizationId === archivedOrgId) {
      continue;
    }
    const key = `${row.aggregateType}:${row.aggregateId}`;
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  const olderInLane = (a: DomainEventRow, b: DomainEventRow): boolean => {
    const seqA = a.sequence ?? 0;
    const seqB = b.sequence ?? 0;
    if (seqA !== seqB) return seqA < seqB;
    if (a._creationTime !== b._creationTime) {
      return a._creationTime < b._creationTime;
    }
    return a._id < b._id;
  };
  for (const group of groups.values()) {
    const effects = group.filter((row) => row.lane !== "state");
    const states = group.filter((row) => row.lane === "state");
    for (const row of effects) {
      if (!isSuccess(row)) continue;
      const label = `${labelFor(row)}#${row.sequence ?? 0}:effect`;
      for (const older of effects) {
        if (older._id === row._id || !olderInLane(older, row)) continue;
        expect(
          older.consumedAt,
          `${where}: ${label} processed before older effect ${older.eventType}#${older.sequence ?? 0} was terminal`,
        ).toBeGreaterThan(0);
      }
      for (const state of states) {
        if ((state.sequence ?? 0) > (row.sequence ?? 0)) continue;
        expect(
          isSuccess(state),
          `${where}: ${label} processed before dependent state ${state.eventType}#${state.sequence ?? 0} succeeded`,
        ).toBe(true);
      }
    }
    for (const row of states) {
      if (!isSuccess(row)) continue;
      const label = `${labelFor(row)}#${row.sequence ?? 0}:state`;
      for (const older of states) {
        if (older._id === row._id || !olderInLane(older, row)) continue;
        expect(
          older.consumedAt,
          `${where}: ${label} processed before older state ${older.eventType}#${older.sequence ?? 0} was terminal`,
        ).toBeGreaterThan(0);
      }
    }
  }
}

async function runScenario(seed: number) {
  return withFakeClock(CLOCK_START, async () => {
    const rng = createSeededRng(seed);
    const trace = new TraceRecorder();
    const ctx = await setupUsers();

    // Seeded backbone parameters, all drawn up front in a fixed order so
    // execution-time outcomes cannot shift the draw sequence.
    const pendingFlipTick = randInt(rng, 2, 5);
    const archivedTick = randInt(rng, 3, 9);
    const rescheduleTick = randInt(rng, 4, 8);
    const requeueDelayTicks = randInt(rng, 1, 3);

    const shop = await createShop(ctx);
    const { organizationId } = shop;
    const base = CLOCK_START + 7 * DAY;

    const aggregateLabels = new Map<string, string>();
    let archivedOrgId: Id<"organizations"> | undefined;
    const labelFor = (row: DomainEventRow): string => {
      if (archivedOrgId !== undefined && row.organizationId === archivedOrgId) {
        return "Archived";
      }
      return (
        aggregateLabels.get(`${row.aggregateType}:${row.aggregateId}`) ??
        `${row.aggregateType}:unknown`
      );
    };
    const describeEvent = (row: DomainEventRow): string =>
      `${labelFor(row)}#${row.sequence ?? 0}:${row.lane ?? "legacy"}:${row.eventType}`;

    const bookingHandles: Array<BookingHandle> = [];
    const occurrenceHandles: Array<OccurrenceHandle> = [];

    async function createOccurrenceHandle(
      label: string,
      startsAt: number,
    ): Promise<OccurrenceHandle> {
      const created = await ctx.tMaker.mutation(
        api.events.occurrences.createOccurrence,
        {
          organizationId,
          eventTypeId: shop.eventTypeId,
          startsAt,
          endsAt: startsAt + HOUR,
        },
      );
      const handle: OccurrenceHandle = {
        id: created.occurrenceId as Id<"occurrences">,
        label,
        startsAt,
      };
      occurrenceHandles.push(handle);
      aggregateLabels.set(`occurrence:${handle.id}`, label);
      return handle;
    }

    async function createBookingHandle(args: {
      label: string;
      startsAt: number;
      occurrenceId?: Id<"occurrences">;
      special?: BookingHandle["special"];
    }): Promise<BookingHandle> {
      const created = await ctx.tHarley.mutation(
        api.bookings.bookings.createBooking,
        {
          organizationId,
          kind: "event",
          eventTypeId: shop.eventTypeId,
          ...(args.occurrenceId ? { occurrenceId: args.occurrenceId } : {}),
          title: `Sim ${args.label}`,
          description: "x",
          lines: [
            {
              itemId: "ticket",
              startsAt: args.startsAt,
              endsAt: args.startsAt + HOUR,
            },
          ],
        },
      );
      const handle: BookingHandle = {
        id: created.bookingId as Id<"bookings">,
        label: args.label,
        title: `Sim ${args.label}`,
        status: "pending",
        paidCents: 0,
        totalCents: created.totalCents,
        special: args.special ?? "none",
      };
      bookingHandles.push(handle);
      aggregateLabels.set(`booking:${handle.id}`, args.label);
      return handle;
    }

    const mainOccurrence = await createOccurrenceHandle("Omain", base);
    const deadOccurrence = await createOccurrenceHandle("Odead", base + DAY);
    await createBookingHandle({
      label: "B0",
      startsAt: base,
      occurrenceId: mainOccurrence.id,
    });
    await createBookingHandle({ label: "B1", startsAt: base + 2 * DAY });
    await createBookingHandle({ label: "B2", startsAt: base + 3 * DAY });
    const pendingBooking = await createBookingHandle({
      label: "Bpend",
      startsAt: base + 4 * DAY,
      special: "pendingModeration",
    });
    // Moderation flip injection: pending from creation until the seeded
    // flip tick (its created effect must retry, never leak, then emit).
    await ctx.t.run((c) =>
      c.db.patch("bookings", pendingBooking.id, {
        moderationStatus: "pending",
      }),
    );
    const deadBooking = await createBookingHandle({
      label: "Bdead",
      startsAt: base + DAY,
      occurrenceId: deadOccurrence.id,
      special: "deadLinked",
    });
    await shop.eveActor.mutation(
      api.events.registrations.registerForOccurrence,
      {
        organizationId,
        occurrenceId: deadOccurrence.id,
      },
    );

    // Seed the dead-letter: pre-cancel the occurrence (state handler
    // precondition) and insert the split cancelled pair at sequence 1.
    // The state payload's actorProfileId is invalid, so the state lane
    // fails every attempt; the effect payload is valid and must stay
    // blocked until the state row is requeued with a fixed payload.
    await ctx.t.run((c) =>
      c.db.patch("occurrences", deadOccurrence.id, { status: "cancelled" }),
    );
    const deadPayloadBase = {
      occurrenceId: deadOccurrence.id,
      eventTypeId: shop.eventTypeId,
      notifyProfileIds: [shop.eveId],
    };
    const { deadStateId, deadEffectId } = await ctx.t.run(async (c) => {
      const deadStateId = await c.db.insert("domainEvents", {
        organizationId,
        aggregateType: "occurrence",
        aggregateId: deadOccurrence.id,
        eventType: "occurrence.cancelled",
        payload: JSON.stringify({
          ...deadPayloadBase,
          actorProfileId: "not-an-id",
        }),
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
        sequence: 1,
        lane: "state",
      });
      const deadEffectId = await c.db.insert("domainEvents", {
        organizationId,
        aggregateType: "occurrence",
        aggregateId: deadOccurrence.id,
        eventType: "occurrence.cancelled",
        payload: JSON.stringify({
          ...deadPayloadBase,
          actorProfileId: ctx.makerId,
        }),
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
        sequence: 1,
        lane: "effect",
      });
      return { deadStateId, deadEffectId };
    });

    trace.record("setup", {
      bookings: bookingHandles.map((handle) => handle.label),
      occurrences: occurrenceHandles.map((handle) => handle.label),
      pendingFlipTick,
      archivedTick,
      rescheduleTick,
      requeueDelayTicks,
    });

    const loadDomainEvents = async (): Promise<Array<DomainEventRow>> =>
      byCreation(await ctx.t.run((c) => c.db.query("domainEvents").collect()));

    let paymentCounter = 0;
    let updateCounter = 0;
    let nextBookingIndex = 3;
    let nextOccurrenceIndex = 0;

    const eligibleBookings = (
      predicate: (handle: BookingHandle) => boolean,
    ): Array<BookingHandle> =>
      bookingHandles.filter(
        (handle) => handle.special === "none" && predicate(handle),
      );

    /** One seeded random action; returns its semantic trace label. */
    async function randomAction(): Promise<string> {
      const kind = pick(rng, [
        "approve",
        "approve",
        "update",
        "update",
        "payment",
        "payment",
        "create",
        "cancel",
        "occBooking",
      ] as const);
      switch (kind) {
        case "approve": {
          const targets = eligibleBookings(
            (handle) => handle.status === "pending",
          );
          if (targets.length === 0) return "noop:approve";
          const target = pick(rng, targets);
          await ctx.tMaker.mutation(
            api.bookings.bookings.transitionBookingStatus,
            {
              organizationId,
              bookingId: target.id,
              to: "approved",
            },
          );
          target.status = "approved";
          return `booking.approve:${target.label}`;
        }
        case "update": {
          const targets = eligibleBookings(
            (handle) => handle.status !== "cancelled",
          );
          if (targets.length === 0) return "noop:update";
          const target = pick(rng, targets);
          updateCounter += 1;
          const title = `Sim ${target.label} v${updateCounter}`;
          await ctx.tMaker.mutation(
            api.bookings.bookings.updateBookingDetails,
            {
              organizationId,
              bookingId: target.id,
              title,
            },
          );
          target.title = title;
          return `booking.update:${target.label}`;
        }
        case "payment": {
          const targets = eligibleBookings(
            (handle) =>
              handle.status !== "cancelled" &&
              handle.paidCents < handle.totalCents - 1_000,
          );
          if (targets.length === 0) return "noop:payment";
          const target = pick(rng, targets);
          const wanted = randInt(rng, 100, 2_000);
          const amountCents = Math.min(
            wanted,
            target.totalCents - target.paidCents - 100,
          );
          const mode = chance(rng, 0.5) ? "cash" : "gcash";
          paymentCounter += 1;
          const result = await ctx.tMaker.mutation(
            api.bookings.payments.recordPayment,
            {
              organizationId,
              bookingId: target.id,
              amountCents,
              mode,
              reference: `sim-${seed}-${paymentCounter}`,
            },
          );
          target.paidCents = result.totalPaidCents;
          return `payment.record:${target.label}:${amountCents}:${mode}`;
        }
        case "create": {
          if (bookingHandles.length >= 10) return "noop:create";
          const label = `B${nextBookingIndex}`;
          nextBookingIndex += 1;
          const startsAt = base + (10 + bookingHandles.length) * DAY;
          await createBookingHandle({ label, startsAt });
          return `booking.create:${label}`;
        }
        case "cancel": {
          const targets = eligibleBookings(
            (handle) => handle.status !== "cancelled",
          );
          if (targets.length === 0) return "noop:cancel";
          const target = pick(rng, targets);
          await ctx.tMaker.mutation(
            api.bookings.bookings.transitionBookingStatus,
            {
              organizationId,
              bookingId: target.id,
              to: "cancelled",
            },
          );
          target.status = "cancelled";
          return `booking.cancel:${target.label}`;
        }
        case "occBooking": {
          if (occurrenceHandles.length >= 6) return "noop:occBooking";
          const occLabel = `O${nextOccurrenceIndex}`;
          nextOccurrenceIndex += 1;
          const startsAt = base + (20 + occurrenceHandles.length) * DAY;
          const occurrence = await createOccurrenceHandle(occLabel, startsAt);
          const label = `B${nextBookingIndex}`;
          nextBookingIndex += 1;
          await createBookingHandle({
            label,
            startsAt,
            occurrenceId: occurrence.id,
          });
          return `occurrenceBooking.create:${occLabel}:${label}`;
        }
      }
    }

    let flipped = false;
    let archivedDone = false;
    let rescheduled = false;
    let requeued = false;
    let requeueAtTick: number | null = null;
    let quiescent = false;
    let ticksUsed = 0;
    const seenSuccessIds = new Set<string>();
    const seenDeadIds = new Set<string>();
    const seenArchivedIds = new Set<string>();
    const lastSuccessSeq = new Map<string, number>();
    const totals = { processed: 0, failed: 0, deadLettered: 0 };

    for (let tick = 0; tick < MAX_TICKS; tick++) {
      const now = CLOCK_START + tick * TICK_MS;
      vi.setSystemTime(now);
      const actions: Array<string> = [];

      if (tick === pendingFlipTick && !flipped) {
        await ctx.t.run((c) =>
          c.db.patch("bookings", pendingBooking.id, {
            moderationStatus: "clean",
          }),
        );
        pendingBooking.special = "none";
        flipped = true;
        actions.push("moderation.clean:Bpend");
      }
      if (tick === archivedTick && !archivedDone) {
        archivedOrgId = await ctx.t.run(async (c) => {
          const orgId = await c.db.insert("organizations", {
            name: "Sim Archived Org",
            slug: "sim-archived-org",
            timeZone: "Asia/Manila",
            currency: "PHP",
            status: "archived",
          });
          await c.db.insert("domainEvents", {
            organizationId: orgId,
            aggregateType: "booking",
            aggregateId: "archived-aggregate",
            eventType: "booking.updated",
            payload: JSON.stringify({ bookingId: "archived-aggregate" }),
            consumedAt: 0,
            attempts: 0,
            nextAttemptAt: 0,
            sequence: 1,
            lane: "effect",
          });
          return orgId;
        });
        archivedDone = true;
        actions.push("org.archivedEvent");
      }
      if (tick === rescheduleTick && !rescheduled) {
        await ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
          organizationId,
          occurrenceId: mainOccurrence.id,
          startsAt: mainOccurrence.startsAt + HOUR,
          endsAt: mainOccurrence.startsAt + 2 * HOUR,
        });
        mainOccurrence.startsAt += HOUR;
        rescheduled = true;
        actions.push("occurrence.reschedule:Omain");
      }
      if (requeueAtTick === tick && !requeued) {
        await ctx.t.run((c) =>
          c.db.patch("domainEvents", deadStateId, {
            payload: JSON.stringify({
              ...deadPayloadBase,
              actorProfileId: ctx.makerId,
            }),
          }),
        );
        await ctx.tMaker.mutation(api.bookings.outbox.requeueDeadLetterEvent, {
          eventId: deadStateId,
        });
        requeued = true;
        actions.push("deadLetter.requeue:Odead");
      }
      if (tick < ACTION_TICKS) {
        const actionCount = randInt(rng, 1, 2);
        for (let index = 0; index < actionCount; index++) {
          actions.push(await randomAction());
        }
      }

      const run = await ctx.t.action(
        internal.bookings.outbox.processDomainEvents,
        { now, limit: PROCESS_LIMIT },
      );
      await flushScheduledFunctions(ctx.t);
      const rows = await loadDomainEvents();
      const where = `tick ${tick}`;
      assertOrdering(rows, archivedOrgId, labelFor, where);

      const deadStateRow = must(
        rows.find((row) => row._id === deadStateId),
        `${where}: dead state row missing`,
      );
      const deadEffectRow = must(
        rows.find((row) => row._id === deadEffectId),
        `${where}: dead effect row missing`,
      );
      if (isDeadLettered(deadStateRow) && requeueAtTick === null) {
        requeueAtTick = tick + requeueDelayTicks;
      }
      if (isDeadLettered(deadStateRow)) {
        // Dead-lettered state blocks dependent effects until requeue:
        // the effect row must be untouched, no cancellation
        // notification may exist, and the linked booking must not yet
        // be cascade-cancelled.
        expect(
          deadEffectRow.attempts,
          `${where}: dependent effect attempts while state dead-lettered`,
        ).toBe(0);
        expect(
          deadEffectRow.consumedAt,
          `${where}: dependent effect consumed while state dead-lettered`,
        ).toBe(0);
        const blocked = await ctx.t.run(async (c) => {
          const booking = await c.db.get("bookings", deadBooking.id);
          const notifications = await c.db.query("notifications").collect();
          return {
            bookingStatus: booking?.status,
            eveCancelledNotifications: notifications.filter(
              (row) =>
                row.templateKey === "occurrence.cancelled" &&
                row.recipientProfileId === shop.eveId,
            ).length,
          };
        });
        expect(
          blocked.bookingStatus,
          `${where}: linked booking cascade-cancelled before state succeeded`,
        ).not.toBe("cancelled");
        expect(
          blocked.eveCancelledNotifications,
          `${where}: occurrence.cancelled notification before state requeue`,
        ).toBe(0);
      }

      const newSuccess = rows
        .filter((row) => isSuccess(row) && !seenSuccessIds.has(row._id))
        .sort(
          (a, b) =>
            laneRank(a) - laneRank(b) ||
            a._creationTime - b._creationTime ||
            (a._id < b._id ? -1 : a._id > b._id ? 1 : 0),
        );
      const newDead = rows.filter(
        (row) => isDeadLettered(row) && !seenDeadIds.has(row._id),
      );
      const newArchivedSkips = rows.filter(
        (row) => isArchivedSkip(row) && !seenArchivedIds.has(row._id),
      );
      expect(
        newSuccess.length,
        `${where}: snapshot successes vs processor processed count`,
      ).toBe(run.processed);
      expect(
        newDead.length,
        `${where}: snapshot dead-letters vs processor deadLettered count`,
      ).toBe(run.deadLettered);
      for (const row of newSuccess) {
        const key = `${row.aggregateType}:${row.aggregateId}:${row.lane ?? "legacy"}`;
        const previous = lastSuccessSeq.get(key) ?? 0;
        expect(
          row.sequence ?? 0,
          `${where}: ${describeEvent(row)} processed out of per-aggregate sequence order`,
        ).toBeGreaterThan(previous);
        lastSuccessSeq.set(key, row.sequence ?? 0);
        seenSuccessIds.add(row._id);
      }
      for (const row of newDead) seenDeadIds.add(row._id);
      for (const row of newArchivedSkips) seenArchivedIds.add(row._id);
      totals.processed += run.processed;
      totals.failed += run.failed;
      totals.deadLettered += run.deadLettered;

      trace.record(`tick${tick}`, {
        actions,
        processed: newSuccess.map(describeEvent),
        deadLetteredNow: newDead.map(describeEvent),
        skippedArchived: newArchivedSkips.map(describeEvent),
        run: {
          processed: run.processed,
          failed: run.failed,
          deadLettered: run.deadLettered,
          pending: run.pending,
        },
        consumed: rows.filter((row) => row.consumedAt > 0).length,
        unconsumed: rows.filter((row) => row.consumedAt === 0).length,
      });

      const unconsumed = rows.filter((row) => row.consumedAt === 0).length;
      if (
        tick >= ACTION_TICKS &&
        flipped &&
        archivedDone &&
        rescheduled &&
        requeued &&
        isSuccess(deadStateRow) &&
        unconsumed === 0
      ) {
        quiescent = true;
        ticksUsed = tick + 1;
        break;
      }
    }
    expect(
      quiescent,
      `liveness: all events consumed within ${MAX_TICKS} ticks (seed ${seed})`,
    ).toBe(true);

    const finalNow = CLOCK_START + ticksUsed * TICK_MS;
    vi.setSystemTime(finalNow);
    const finalRows = await loadDomainEvents();
    expect(
      finalRows.every((row) => row.consumedAt > 0),
      "final: every domain event consumed",
    ).toBe(true);
    expect(
      finalRows.some((row) => isDeadLettered(row)),
      "final: no event left dead-lettered",
    ).toBe(false);
    const pendingRow = must(
      finalRows.find(
        (row) =>
          row.aggregateId === pendingBooking.id &&
          row.eventType === "booking.created",
      ),
      "final: Bpend created event missing",
    );
    expect(
      pendingRow.attempts,
      "final: Bpend retry attempts",
    ).toBeGreaterThanOrEqual(2);
    const finalExtra = await ctx.t.run(async (c) => {
      const pendingBookingRow = await c.db.get("bookings", pendingBooking.id);
      const deadBookingRow = await c.db.get("bookings", deadBooking.id);
      const notifications = await c.db.query("notifications").collect();
      return {
        pendingModeration: pendingBookingRow?.moderationStatus,
        deadBookingStatus: deadBookingRow?.status,
        eveCancelledNotifications: notifications.filter(
          (row) =>
            row.templateKey === "occurrence.cancelled" &&
            row.recipientProfileId === shop.eveId,
        ).length,
      };
    });
    expect(finalExtra.pendingModeration, "final: Bpend moderation").toBe(
      "clean",
    );
    expect(finalExtra.deadBookingStatus, "final: Bdead cascade").toBe(
      "cancelled",
    );
    expect(
      finalExtra.eveCancelledNotifications,
      "final: Eve occurrence.cancelled notifications after requeue",
    ).toBe(1);

    const expectZeroDrift = (report: ReconciliationReport, where: string) => {
      expect(report.stockDrift, `${where}: stockDrift`).toBe(0);
      expect(report.seatDrift, `${where}: seatDrift`).toBe(0);
      expect(report.paidDrift, `${where}: paidDrift`).toBe(0);
      expect(report.claimsDrift, `${where}: claimsDrift`).toBe(0);
      expect(report.stockUnresolved, `${where}: stockUnresolved`).toBe(0);
      expect(report.seatUnresolved, `${where}: seatUnresolved`).toBe(0);
      expect(report.paidUnresolved, `${where}: paidUnresolved`).toBe(0);
      expect(report.errors, `${where}: errors`).toEqual([]);
      expect(report.truncated, `${where}: truncated`).toBe(false);
      expect(report.hasMore, `${where}: hasMore`).toBe(false);
    };
    const report = await ctx.t.mutation(runReconciliationRef, {
      organizationId,
      now: finalNow,
      fix: true,
      limit: 100,
    });
    await flushScheduledFunctions(ctx.t);
    expectZeroDrift(report, "reconciliation fix run");
    const reportAgain = await ctx.t.mutation(runReconciliationRef, {
      organizationId,
      now: finalNow,
      fix: true,
      limit: 100,
    });
    expectZeroDrift(reportAgain, "reconciliation idempotent re-run");
    expect(reportAgain.auditsWritten, "reconciliation re-run audits").toBe(0);

    const deadStateFinal = must(
      finalRows.find((row) => row._id === deadStateId),
      "final: dead state row missing",
    );
    const deadEffectFinal = must(
      finalRows.find((row) => row._id === deadEffectId),
      "final: dead effect row missing",
    );
    const finalSnapshot = {
      ticksUsed,
      totalEvents: finalRows.length,
      totalProcessed: finalRows.filter((row) => isSuccess(row)).length,
      totalFailed: totals.failed,
      totalDeadLetteredRuns: totals.deadLettered,
      archivedSkips: finalRows.filter((row) => isArchivedSkip(row)).length,
      bookingsChecked: report.bookingsChecked,
      occurrencesChecked: report.occurrencesChecked,
      pendingAttempts: pendingRow.attempts,
      deadStateAttempts: deadStateFinal.attempts,
      deadEffectAttempts: deadEffectFinal.attempts,
      eveCancelledNotifications: finalExtra.eveCancelledNotifications,
      deadBookingStatus: finalExtra.deadBookingStatus ?? "missing",
      reconciliation: {
        organizationsChecked: report.organizationsChecked,
        materialsChecked: report.materialsChecked,
        occurrencesChecked: report.occurrencesChecked,
        bookingsChecked: report.bookingsChecked,
        claimsChecked: report.claimsChecked,
        stockDrift: report.stockDrift,
        seatDrift: report.seatDrift,
        paidDrift: report.paidDrift,
        claimsDrift: report.claimsDrift,
        auditsWritten: report.auditsWritten,
      },
    };
    trace.record("final", finalSnapshot);
    return { hash: trace.hash(), finalSnapshot, ticksUsed };
  });
}

describe("seeded outbox simulation (deterministic, sampled)", () => {
  test("same seed reproduces identical trace hash; different seed diverges; ordering, dead-letter blocking, liveness, zero-drift reconciliation hold", async () => {
    // 2030-01-07 is a Monday (sanity check on the fixed clock start).
    expect(new Date(CLOCK_START).getUTCDay()).toBe(1);

    const first = await runScenario(PRIMARY_SEED);
    const second = await runScenario(PRIMARY_SEED);
    expect(second.hash, "same-seed trace hash").toBe(first.hash);
    expect(second.finalSnapshot, "same-seed final snapshot").toEqual(
      first.finalSnapshot,
    );
    console.log(
      `outbox-sim seed=${PRIMARY_SEED} hash=${first.hash} ticks=${first.ticksUsed} events=${first.finalSnapshot.totalEvents} failed=${first.finalSnapshot.totalFailed}`,
    );
    expect(first.hash).toMatch(/^[0-9a-f]{8}:\d+$/);
    expect(first.finalSnapshot.archivedSkips).toBe(1);
    expect(first.finalSnapshot.totalDeadLetteredRuns).toBe(1);
    expect(first.finalSnapshot.deadStateAttempts).toBe(1);
    expect(first.finalSnapshot.deadEffectAttempts).toBe(1);

    const alt = await runScenario(ALT_SEED);
    console.log(
      `outbox-sim seed=${ALT_SEED} hash=${alt.hash} ticks=${alt.ticksUsed} events=${alt.finalSnapshot.totalEvents} failed=${alt.finalSnapshot.totalFailed}`,
    );
    expect(alt.hash, "different-seed trace hash diverges").not.toBe(first.hash);
  }, 120_000);
});
