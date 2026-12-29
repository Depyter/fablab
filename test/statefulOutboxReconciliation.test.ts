// Stateful fast-check property test for multi-tick outbox ordering, dead-letter
// state-lane blocking, pending-moderation effect suppression, and reconciliation
// across bookings, occurrences, materials, and file claims.
import { makeFunctionReference } from "convex/server";
import * as fc from "fast-check";
import { describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { claimGatewayFileIds } from "../convex/filesGateway/claims";
import type { ReconciliationReport } from "../convex/reconciliation/service";
import { withFakeClock } from "./clockHelper";
import { flushScheduledFunctions, setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

enableUnmoderatedTextForTests();

const HOUR = 3_600_000;
const DAY = 86_400_000;
const TICK_MS = 30_000;
const PROCESS_LIMIT = 50;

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

function isSuccess(row: DomainEventRow): boolean {
  return (
    row.consumedAt > 0 && row.deadLetteredAt === undefined && row.attempts > 0
  );
}

function isDeadLettered(row: DomainEventRow): boolean {
  return row.deadLetteredAt !== undefined;
}

/**
 * Per-aggregate ordering invariants over one domainEvents snapshot:
 * - A successfully processed effect row implies every older effect row in the
 *   aggregate is terminal and every state row at or before its sequence
 *   succeeded (state-before-effect).
 * - A successfully processed state row implies no older state row is pending.
 */
function assertOrdering(
  rows: Array<DomainEventRow>,
  archivedOrgId: Id<"organizations"> | undefined,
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
      for (const older of effects) {
        if (older._id === row._id || !olderInLane(older, row)) continue;
        expect(
          older.consumedAt,
          `${where}: effect ${row.eventType}#${row.sequence ?? 0} ran before older effect ${older.eventType}#${older.sequence ?? 0}`,
        ).toBeGreaterThan(0);
      }
      for (const state of states) {
        if ((state.sequence ?? 0) > (row.sequence ?? 0)) continue;
        expect(
          isSuccess(state),
          `${where}: effect ${row.eventType}#${row.sequence ?? 0} ran before state ${state.eventType}#${state.sequence ?? 0} succeeded`,
        ).toBe(true);
      }
    }
    for (const row of states) {
      if (!isSuccess(row)) continue;
      for (const older of states) {
        if (older._id === row._id || !olderInLane(older, row)) continue;
        expect(
          older.consumedAt,
          `${where}: state ${row.eventType}#${row.sequence ?? 0} ran before older state ${older.eventType}#${older.sequence ?? 0}`,
        ).toBeGreaterThan(0);
      }
    }
  }
}

type OutboxOp =
  | { kind: "createJob"; qtyMilli: number }
  | { kind: "approve"; ref: number }
  | { kind: "pay"; ref: number; full: boolean }
  | { kind: "cancel"; ref: number }
  | { kind: "rescheduleOccurrence" }
  | { kind: "tick" };

const opArb: fc.Arbitrary<OutboxOp> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("createJob" as const),
      qtyMilli: fc.constantFrom(1_000, 2_000),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("approve" as const),
      ref: fc.integer({ min: 0, max: 5 }),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("pay" as const),
      ref: fc.integer({ min: 0, max: 5 }),
      full: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("cancel" as const),
      ref: fc.integer({ min: 0, max: 5 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("rescheduleOccurrence" as const),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("tick" as const),
    }),
  },
);

const opsArb = fc.array(opArb, { minLength: 8, maxLength: 16 });

describe("stateful outbox ordering, moderation gating, and reconciliation", () => {
  test("interleaved multi-tick mutations, outbox processing, and reconciliation preserve ordering, zero leak while pending, dead-letter blocking, and zero drift", async () => {
    const startClock = Date.now() + 30 * DAY;
    const coverage = {
      jobsCreated: 0,
      approved: 0,
      paidFull: 0,
      cancelled: 0,
      rescheduled: 0,
      archivedSkipped: 0,
      pendingNoLeakChecks: 0,
      deadLetterBlocks: 0,
    };

    await withFakeClock(startClock, async () => {
      await fc.assert(
        fc.asyncProperty(opsArb, async (ops) => {
          let clock = startClock;
          vi.setSystemTime(clock);
          const ctx = await setupUsers();

          const createdOrg = await ctx.tMaker.mutation(
            api.identity.organizations.createOrganization,
            { name: "Stateful Outbox Org" },
          );
          const organizationId =
            createdOrg.organizationId as Id<"organizations">;
          await ctx.t.run((c) =>
            c.db.insert("memberships", {
              organizationId,
              userProfileId: ctx.harleyId,
              role: "member",
              status: "active",
            }),
          );

          // Real stocked material + real file claim so reconciliation exercises
          // stock ledger AND fileClaims non-vacuously.
          const { materialId } = await ctx.tMaker.mutation(
            api.catalog.materials.createMaterial,
            {
              organizationId,
              name: "Outbox Filament",
              category: "Filament",
              unit: "g",
              initialStockMilli: 50_000,
              unitPriceCents: 100,
              costPerUnitCents: 50,
            },
          );
          const { resourceId } = await ctx.tMaker.mutation(
            api.catalog.resources.createResource,
            {
              organizationId,
              name: "Outbox Printer",
              category: "printer",
              type: "machine",
              description: "x",
              quantityTotal: 2,
            },
          );
          await ctx.t.run(async (c) => {
            const storageId = await c.storage.store(
              new Blob(["claim"], { type: "image/png" }),
            );
            const fileId = await c.db.insert("fileRecords", {
              organizationId,
              storageId,
              originalName: "resource.png",
              mimeType: "image/png",
              status: "pending",
              moderationStatus: "clean",
              uploadedBy: ctx.makerId,
            });
            await claimGatewayFileIds(c, {
              fileIds: [fileId],
              claimedByType: "catalogResource",
              claimedById: String(resourceId),
              actorProfileId: ctx.makerId,
              organizationId,
            });
          });

          const { priceBookId } = await ctx.tMaker.mutation(
            api.catalog.priceBooks.createPriceBook,
            { organizationId, name: "Outbox Book", currency: "PHP" },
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
              name: "Outbox Event",
              slug: "outbox-event",
              description: "x",
              timeZone: "Asia/Manila",
              durationMinutes: 60,
              capacity: 10,
              priceBookId: priceBookId as Id<"priceBooks">,
            },
          );

          const base = clock + 7 * DAY;
          let slotOffset = 0;

          // 1. Seed a pending-moderation booking to prove zero notification
          //    leak while moderationStatus === "pending" (only the notification
          //    table is asserted below; chat messages are not queried here).
          const pendingBooking = await ctx.tHarley.mutation(
            api.bookings.bookings.createBooking,
            {
              organizationId,
              kind: "service_job",
              eventTypeId: eventTypeId as Id<"eventTypes">,
              title: "Pending Moderation Booking",
              description: "x",
              lines: [
                {
                  itemId: "ticket",
                  startsAt: base,
                  endsAt: base + HOUR,
                  materials: [{ materialId, quantityMilli: 1_000 }],
                },
              ],
            },
          );
          await ctx.t.run((c) =>
            c.db.patch("bookings", pendingBooking.bookingId, {
              moderationStatus: "pending",
            }),
          );
          slotOffset++;

          // 2. Seed an occurrence + booking for reschedule/event-lane coverage.
          const mainOcc = await ctx.tMaker.mutation(
            api.events.occurrences.createOccurrence,
            {
              organizationId,
              eventTypeId: eventTypeId as Id<"eventTypes">,
              startsAt: base + 2 * DAY,
              endsAt: base + 2 * DAY + HOUR,
            },
          );
          const occBooking = await ctx.tHarley.mutation(
            api.bookings.bookings.createBooking,
            {
              organizationId,
              kind: "event",
              eventTypeId: eventTypeId as Id<"eventTypes">,
              occurrenceId: mainOcc.occurrenceId as Id<"occurrences">,
              title: "Main Occ Booking",
              description: "x",
              lines: [
                {
                  itemId: "ticket",
                  startsAt: base + 2 * DAY,
                  endsAt: base + 2 * DAY + HOUR,
                },
              ],
            },
          );

          // 3. Seed an archived-org event to verify audited archived skip.
          const archivedOrg = await ctx.tMaker.mutation(
            api.identity.organizations.createOrganization,
            { name: "Archived Outbox Org" },
          );
          const archivedOrgId =
            archivedOrg.organizationId as Id<"organizations">;
          await ctx.t.run(async (c) => {
            await c.db.patch("organizations", archivedOrgId, {
              status: "archived",
            });
            await c.db.insert("domainEvents", {
              organizationId: archivedOrgId,
              aggregateType: "booking",
              aggregateId: "archived-agg",
              eventType: "booking.updated",
              payload: JSON.stringify({ bookingId: "archived-agg" }),
              consumedAt: 0,
              attempts: 0,
              nextAttemptAt: clock,
            });
          });

          // 4. Seed a dead-lettered state row + dependent pending effect row
          //    on an isolated occurrence aggregate to prove dead-letter state
          //    permanently freezes dependent effects across live processor ticks.
          const deadAggId = "isolated-dead-occurrence";
          const { deadEffectId } = await ctx.t.run(async (c) => {
            await c.db.insert("domainEvents", {
              organizationId,
              aggregateType: "occurrence",
              aggregateId: deadAggId,
              lane: "state",
              sequence: 1,
              eventType: "occurrence.cancelled",
              payload: JSON.stringify({
                occurrenceId: deadAggId,
                actorProfileId: "corrupt",
              }),
              consumedAt: clock,
              attempts: 5,
              deadLetteredAt: clock,
              lastError: "dead-lettered test state",
              nextAttemptAt: clock,
            });
            const deadEffectId = await c.db.insert("domainEvents", {
              organizationId,
              aggregateType: "occurrence",
              aggregateId: deadAggId,
              lane: "effect",
              sequence: 1,
              eventType: "occurrence.cancelled",
              payload: JSON.stringify({ occurrenceId: deadAggId }),
              consumedAt: 0,
              attempts: 0,
              nextAttemptAt: clock,
            });
            return { deadEffectId };
          });

          const jobs: Array<{ id: Id<"bookings">; totalCents: number }> = [
            {
              id: occBooking.bookingId as Id<"bookings">,
              totalCents: occBooking.totalCents,
            },
          ];
          let paySeq = 0;
          let occShift = 1;
          let pendingFlipped = false;

          const runTick = async (where: string) => {
            clock += TICK_MS;
            vi.setSystemTime(clock);
            await ctx.t.action(internal.bookings.outbox.processDomainEvents, {
              limit: PROCESS_LIMIT,
              now: clock,
            });
            await flushScheduledFunctions(ctx.t);

            const allEvents = await ctx.t.run((c) =>
              c.db.query("domainEvents").collect(),
            );
            assertOrdering(allEvents, archivedOrgId, where);

            // Dead-letter state must keep dependent effect untouched.
            const blockedEffect = allEvents.find((e) => e._id === deadEffectId);
            expect(blockedEffect?.consumedAt, `${where}: blocked effect`).toBe(
              0,
            );
            expect(blockedEffect?.attempts, `${where}: blocked attempts`).toBe(
              0,
            );
            coverage.deadLetterBlocks++;

            // While pendingBooking is still pending moderation, zero
            // notifications may leak for it.
            if (!pendingFlipped) {
              const leaked = await ctx.t.run((c) =>
                c.db
                  .query("notifications")
                  .withIndex("by_org_aggregate", (q) =>
                    q
                      .eq("organizationId", organizationId)
                      .eq("aggregateType", "booking")
                      .eq("aggregateId", pendingBooking.bookingId),
                  )
                  .collect(),
              );
              expect(
                leaked,
                `${where}: no notification leak while pending moderation`,
              ).toHaveLength(0);
              coverage.pendingNoLeakChecks++;
            }
          };

          for (const [step, op] of ops.entries()) {
            const where = `step#${step}:${op.kind}`;
            if (step === 2 && !pendingFlipped) {
              // Flip pending booking to clean after proving zero notification
              // leak during initial ticks.
              await ctx.t.run((c) =>
                c.db.patch("bookings", pendingBooking.bookingId, {
                  moderationStatus: "clean",
                }),
              );
              pendingFlipped = true;
            }

            if (op.kind === "createJob") {
              const slotStart = base + ++slotOffset * 2 * HOUR;
              const created = await ctx.tHarley.mutation(
                api.bookings.bookings.createBooking,
                {
                  organizationId,
                  kind: "service_job",
                  eventTypeId: eventTypeId as Id<"eventTypes">,
                  title: `Job ${step}`,
                  description: "x",
                  lines: [
                    {
                      itemId: "ticket",
                      startsAt: slotStart,
                      endsAt: slotStart + HOUR,
                      materials: [{ materialId, quantityMilli: op.qtyMilli }],
                    },
                  ],
                },
              );
              jobs.push({
                id: created.bookingId as Id<"bookings">,
                totalCents: created.totalCents,
              });
              coverage.jobsCreated++;
            } else if (op.kind === "approve") {
              const handle = jobs[op.ref % jobs.length];
              if (handle) {
                const doc = await ctx.t.run((c) =>
                  c.db.get("bookings", handle.id),
                );
                if (doc?.status === "pending") {
                  if (doc.kind === "service_job") {
                    await ctx.tMaker.mutation(
                      api.bookings.bookings.assignStaff,
                      {
                        organizationId,
                        bookingId: handle.id,
                        staffProfileId: ctx.makerId,
                      },
                    );
                  }
                  await ctx.tMaker.mutation(
                    api.bookings.bookings.transitionBookingStatus,
                    {
                      organizationId,
                      bookingId: handle.id,
                      to: "approved",
                    },
                  );
                  coverage.approved++;
                }
              }
            } else if (op.kind === "pay") {
              const handle = jobs[op.ref % jobs.length];
              if (handle) {
                const doc = await ctx.t.run((c) =>
                  c.db.get("bookings", handle.id),
                );
                if (
                  doc &&
                  (doc.status === "pending" ||
                    doc.status === "approved" ||
                    doc.status === "completed")
                ) {
                  const remaining = doc.totalCents - doc.totalPaidCents;
                  if (remaining > 0) {
                    const amountCents = op.full
                      ? remaining
                      : Math.max(1, Math.floor(remaining / 2));
                    await ctx.tMaker.mutation(
                      api.bookings.payments.recordPayment,
                      {
                        organizationId,
                        bookingId: handle.id,
                        amountCents,
                        mode: "cash",
                        reference: `ob-pay-${paySeq++}`,
                      },
                    );
                    if (op.full) coverage.paidFull++;
                  }
                }
              }
            } else if (op.kind === "cancel") {
              const handle = jobs[op.ref % jobs.length];
              if (handle) {
                const doc = await ctx.t.run((c) =>
                  c.db.get("bookings", handle.id),
                );
                if (
                  doc &&
                  (doc.status === "pending" || doc.status === "approved")
                ) {
                  await ctx.tMaker.mutation(
                    api.bookings.bookings.transitionBookingStatus,
                    {
                      organizationId,
                      bookingId: handle.id,
                      to: "cancelled",
                    },
                  );
                  coverage.cancelled++;
                }
              }
            } else if (op.kind === "rescheduleOccurrence") {
              const nextStart = base + (2 + occShift++) * DAY;
              await ctx.tMaker.mutation(
                api.events.occurrences.updateOccurrence,
                {
                  organizationId,
                  occurrenceId: mainOcc.occurrenceId as Id<"occurrences">,
                  startsAt: nextStart,
                  endsAt: nextStart + HOUR,
                },
              );
              coverage.rescheduled++;
            } else {
              await runTick(where);
            }
          }

          if (!pendingFlipped) {
            await ctx.t.run((c) =>
              c.db.patch("bookings", pendingBooking.bookingId, {
                moderationStatus: "clean",
              }),
            );
            pendingFlipped = true;
          }

          // Drain all non-blocked events to quiescence.
          for (let drain = 0; drain < 12; drain++) {
            await runTick(`drain#${drain}`);
            const remaining = await ctx.t.run((c) =>
              c.db
                .query("domainEvents")
                .collect()
                .then((rows) =>
                  rows.filter(
                    (r) => r.consumedAt === 0 && r._id !== deadEffectId,
                  ),
                ),
            );
            if (remaining.length === 0) break;
          }

          // Verify archived org event was skipped and dead-letter state kept blocking.
          const finalEvents = await ctx.t.run((c) =>
            c.db.query("domainEvents").collect(),
          );
          const archivedRow = finalEvents.find(
            (e) => e.organizationId === archivedOrgId,
          );
          expect(archivedRow?.consumedAt).toBeGreaterThan(0);
          expect(archivedRow?.attempts).toBe(0);
          coverage.archivedSkipped++;
          const deadStateRow = finalEvents.find(
            (e) => e.aggregateId === deadAggId && e.lane === "state",
          );
          expect(deadStateRow && isDeadLettered(deadStateRow)).toBe(true);
          const remainingLive = finalEvents.filter(
            (e) => e.consumedAt === 0 && e._id !== deadEffectId,
          );
          expect(remainingLive).toEqual([]);

          // Run reconciliation twice (repair + idempotent re-run) and verify
          // zero drift across real stock, seats, payments, and file claims.
          for (const pass of ["first", "second"] as const) {
            const report = await ctx.t.mutation(runReconciliationRef, {
              organizationId,
              now: clock,
              fix: true,
            });
            expect(report.truncatedScans, `${pass}: truncatedScans`).toEqual(
              [],
            );
            expect(report.stockDrift, `${pass}: stockDrift`).toBe(0);
            expect(report.seatDrift, `${pass}: seatDrift`).toBe(0);
            expect(report.paidDrift, `${pass}: paidDrift`).toBe(0);
            expect(report.claimsDrift, `${pass}: claimsDrift`).toBe(0);
            expect(
              report.claimsLivenessUnknown,
              `${pass}: claimsLivenessUnknown`,
            ).toBe(0);
          }
        }),
        { seed: 20261225, numRuns: 8 },
      );
    });

    expect(coverage.jobsCreated).toBeGreaterThan(0);
    expect(coverage.approved).toBeGreaterThan(0);
    expect(coverage.paidFull).toBeGreaterThan(0);
    expect(coverage.cancelled).toBeGreaterThan(0);
    expect(coverage.rescheduled).toBeGreaterThan(0);
    expect(coverage.archivedSkipped).toBeGreaterThan(0);
    expect(coverage.pendingNoLeakChecks).toBeGreaterThan(0);
    expect(coverage.deadLetterBlocks).toBeGreaterThan(0);
  }, 60_000);
});
