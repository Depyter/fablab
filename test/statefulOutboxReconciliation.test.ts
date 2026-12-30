// Stateful fast-check property test for multi-tick outbox ordering, dead-letter
// state-lane blocking, pending-moderation effect suppression, and reconciliation.
import { makeFunctionReference } from "convex/server";
import * as fc from "fast-check";
import { describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { claimGatewayFileIds } from "../convex/filesGateway/claims";
import type { ReconciliationReport } from "../convex/reconciliation/service";
import { withFakeClock } from "./clockHelper";
import {
  addMember,
  createOrg,
  DAY_MS,
  HOUR_MS,
  insertCleanFile,
} from "./fixtures";
import { flushScheduledFunctions, setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

enableUnmoderatedTextForTests();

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

const isSuccess = (r: DomainEventRow) =>
  r.consumedAt > 0 && r.deadLetteredAt === undefined && r.attempts > 0;

const olderInLane = (a: DomainEventRow, b: DomainEventRow) =>
  (a.sequence ?? 0) !== (b.sequence ?? 0)
    ? (a.sequence ?? 0) < (b.sequence ?? 0)
    : a._creationTime !== b._creationTime
      ? a._creationTime < b._creationTime
      : a._id < b._id;

function assertOrdering(
  rows: Array<DomainEventRow>,
  archivedOrgId: Id<"organizations"> | undefined,
  where: string,
): void {
  const groups = new Map<string, Array<DomainEventRow>>();
  for (const row of rows) {
    if (archivedOrgId !== undefined && row.organizationId === archivedOrgId)
      continue;
    const key = `${row.aggregateType}:${row.aggregateId}`;
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    const effects = group.filter((r) => r.lane !== "state");
    const states = group.filter((r) => r.lane === "state");
    for (const row of effects) {
      if (!isSuccess(row)) continue;
      for (const older of effects) {
        if (older._id !== row._id && olderInLane(older, row)) {
          expect(
            older.consumedAt,
            `${where}: effect ${row.eventType}#${row.sequence ?? 0} ran before ${older.eventType}#${older.sequence ?? 0}`,
          ).toBeGreaterThan(0);
        }
      }
      for (const state of states) {
        if ((state.sequence ?? 0) <= (row.sequence ?? 0)) {
          expect(
            isSuccess(state),
            `${where}: effect ${row.eventType}#${row.sequence ?? 0} ran before state ${state.eventType}#${state.sequence ?? 0}`,
          ).toBe(true);
        }
      }
    }
    for (const row of states) {
      if (!isSuccess(row)) continue;
      for (const older of states) {
        if (older._id !== row._id && olderInLane(older, row)) {
          expect(
            older.consumedAt,
            `${where}: state ${row.eventType}#${row.sequence ?? 0} ran before ${older.eventType}#${older.sequence ?? 0}`,
          ).toBeGreaterThan(0);
        }
      }
    }
  }
}

const w = <T extends Record<string, unknown>>(
  weight: number,
  fields: { [K in keyof T]: fc.Arbitrary<T[K]> },
) => ({ weight, arbitrary: fc.record(fields) });

const opsArb = fc.array(
  fc.oneof(
    w(2, {
      kind: fc.constant("createJob" as const),
      qtyMilli: fc.constantFrom(1_000, 2_000),
    }),
    w(2, {
      kind: fc.constant("approve" as const),
      ref: fc.integer({ min: 0, max: 5 }),
    }),
    w(3, {
      kind: fc.constant("pay" as const),
      ref: fc.integer({ min: 0, max: 5 }),
      full: fc.boolean(),
    }),
    w(1, {
      kind: fc.constant("cancel" as const),
      ref: fc.integer({ min: 0, max: 5 }),
    }),
    w(1, { kind: fc.constant("rescheduleOccurrence" as const) }),
    w(3, { kind: fc.constant("tick" as const) }),
  ),
  { minLength: 8, maxLength: 16 },
);

describe("stateful outbox ordering, moderation gating, and reconciliation", () => {
  test("interleaved multi-tick mutations, outbox processing, and reconciliation preserve ordering, zero leak while pending, dead-letter blocking, and zero drift", async () => {
    const startClock = Date.now() + 30 * DAY_MS;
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
          const orgId = await createOrg(ctx, "Stateful Outbox Org");
          await addMember(ctx, orgId, ctx.harleyId);

          const { materialId } = await ctx.tMaker.mutation(
            api.catalog.materials.createMaterial,
            {
              organizationId: orgId,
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
              organizationId: orgId,
              name: "Outbox Printer",
              category: "printer",
              type: "machine",
              description: "x",
              quantityTotal: 2,
            },
          );
          const { fileId } = await insertCleanFile(
            ctx.t,
            ctx.makerId,
            "resource.png",
            { organizationId: orgId },
          );
          await ctx.t.run((c) =>
            claimGatewayFileIds(c, {
              fileIds: [fileId],
              claimedByType: "catalogResource",
              claimedById: String(resourceId),
              actorProfileId: ctx.makerId,
              organizationId: orgId,
            }),
          );
          const { priceBookId } = await ctx.tMaker.mutation(
            api.catalog.priceBooks.createPriceBook,
            {
              organizationId: orgId,
              name: "Outbox Book",
              currency: "PHP",
            },
          );
          await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
            organizationId: orgId,
            priceBookId,
            itemId: "ticket",
            kind: "flat",
            amountCents: 10_000,
          });
          const { eventTypeId } = await ctx.tMaker.mutation(
            api.events.eventTypes.createEventType,
            {
              organizationId: orgId,
              name: "Outbox Event",
              slug: "outbox-event",
              description: "x",
              timeZone: "Asia/Manila",
              durationMinutes: 60,
              capacity: 10,
              priceBookId,
            },
          );

          const base = clock + 7 * DAY_MS;
          let slotOffset = 0;

          const createJob = (
            title: string,
            startsAt: number,
            quantityMilli: number,
          ) =>
            ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
              organizationId: orgId,
              kind: "service_job",
              eventTypeId,
              title,
              description: "x",
              lines: [
                {
                  itemId: "ticket",
                  startsAt,
                  endsAt: startsAt + HOUR_MS,
                  materials: [{ materialId, quantityMilli }],
                },
              ],
            });
          const setStatus = (
            bookingId: Id<"bookings">,
            to: "approved" | "cancelled",
          ) =>
            ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
              organizationId: orgId,
              bookingId,
              to,
            });

          const pendingBooking = await createJob(
            "Pending Moderation Booking",
            base,
            1_000,
          );
          await ctx.t.run((c) =>
            c.db.patch("bookings", pendingBooking.bookingId, {
              moderationStatus: "pending",
            }),
          );
          slotOffset++;

          const mainOcc = await ctx.tMaker.mutation(
            api.events.occurrences.createOccurrence,
            {
              organizationId: orgId,
              eventTypeId,
              startsAt: base + 2 * DAY_MS,
              endsAt: base + 2 * DAY_MS + HOUR_MS,
            },
          );
          const occBooking = await ctx.tHarley.mutation(
            api.bookings.bookings.createBooking,
            {
              organizationId: orgId,
              kind: "event",
              eventTypeId,
              occurrenceId: mainOcc.occurrenceId,
              title: "Main Occ Booking",
              description: "x",
              lines: [
                {
                  itemId: "ticket",
                  startsAt: base + 2 * DAY_MS,
                  endsAt: base + 2 * DAY_MS + HOUR_MS,
                },
              ],
            },
          );

          const archivedOrgId = await createOrg(ctx, "Archived Outbox Org");
          const deadAggId = "isolated-dead-occurrence";
          const deadEffectId = await ctx.t.run(async (c) => {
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
            await c.db.insert("domainEvents", {
              organizationId: orgId,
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
            return await c.db.insert("domainEvents", {
              organizationId: orgId,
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
          });

          const jobs: Array<{ id: Id<"bookings">; totalCents: number }> = [
            { id: occBooking.bookingId, totalCents: occBooking.totalCents },
          ];
          let paySeq = 0;
          let occShift = 1;
          let pendingFlipped = false;

          const getBooking = (ref: number) => {
            const handle = jobs[ref % jobs.length];
            return handle
              ? ctx.t.run((c) => c.db.get("bookings", handle.id))
              : Promise.resolve(null);
          };

          const allEv = () =>
            ctx.t.run((c) => c.db.query("domainEvents").collect());

          const runTick = async (where: string) => {
            clock += TICK_MS;
            vi.setSystemTime(clock);
            await ctx.t.action(internal.bookings.outbox.processDomainEvents, {
              limit: PROCESS_LIMIT,
              now: clock,
            });
            await flushScheduledFunctions(ctx.t);

            const allEvents = await allEv();
            assertOrdering(allEvents, archivedOrgId, where);

            const blocked = allEvents.find((e) => e._id === deadEffectId);
            expect(blocked?.consumedAt, `${where}: blocked effect`).toBe(0);
            expect(blocked?.attempts, `${where}: blocked attempts`).toBe(0);
            coverage.deadLetterBlocks++;

            if (!pendingFlipped) {
              const leaked = await ctx.t.run((c) =>
                c.db
                  .query("notifications")
                  .withIndex("by_org_aggregate", (q) =>
                    q
                      .eq("organizationId", orgId)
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
              await ctx.t.run((c) =>
                c.db.patch("bookings", pendingBooking.bookingId, {
                  moderationStatus: "clean",
                }),
              );
              pendingFlipped = true;
            }

            if (op.kind === "createJob") {
              const created = await createJob(
                `Job ${step}`,
                base + ++slotOffset * 2 * HOUR_MS,
                op.qtyMilli,
              );
              jobs.push({
                id: created.bookingId,
                totalCents: created.totalCents,
              });
              coverage.jobsCreated++;
            } else if (op.kind === "approve") {
              const doc = await getBooking(op.ref);
              if (doc?.status === "pending") {
                if (doc.kind === "service_job") {
                  await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
                    organizationId: orgId,
                    bookingId: doc._id,
                    staffProfileId: ctx.makerId,
                  });
                }
                await setStatus(doc._id, "approved");
                coverage.approved++;
              }
            } else if (op.kind === "pay") {
              const doc = await getBooking(op.ref);
              if (
                doc &&
                (doc.status === "pending" ||
                  doc.status === "approved" ||
                  doc.status === "completed")
              ) {
                const rem = doc.totalCents - doc.totalPaidCents;
                if (rem > 0) {
                  await ctx.tMaker.mutation(
                    api.bookings.payments.recordPayment,
                    {
                      organizationId: orgId,
                      bookingId: doc._id,
                      amountCents: op.full
                        ? rem
                        : Math.max(1, Math.floor(rem / 2)),
                      mode: "cash",
                      reference: `ob-pay-${paySeq++}`,
                    },
                  );
                  if (op.full) coverage.paidFull++;
                }
              }
            } else if (op.kind === "cancel") {
              const doc = await getBooking(op.ref);
              if (
                doc &&
                (doc.status === "pending" || doc.status === "approved")
              ) {
                await setStatus(doc._id, "cancelled");
                coverage.cancelled++;
              }
            } else if (op.kind === "rescheduleOccurrence") {
              const nextStart = base + (2 + occShift++) * DAY_MS;
              await ctx.tMaker.mutation(
                api.events.occurrences.updateOccurrence,
                {
                  organizationId: orgId,
                  occurrenceId: mainOcc.occurrenceId,
                  startsAt: nextStart,
                  endsAt: nextStart + HOUR_MS,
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

          for (let drain = 0; drain < 12; drain++) {
            await runTick(`drain#${drain}`);
            if (
              (await allEv()).every(
                (r) => r.consumedAt !== 0 || r._id === deadEffectId,
              )
            )
              break;
          }

          const finalEvents = await allEv();
          const archivedRow = finalEvents.find(
            (e) => e.organizationId === archivedOrgId,
          );
          expect(archivedRow?.consumedAt).toBeGreaterThan(0);
          expect(archivedRow?.attempts).toBe(0);
          coverage.archivedSkipped++;
          const deadState = finalEvents.find(
            (e) => e.aggregateId === deadAggId && e.lane === "state",
          );
          expect(deadState?.deadLetteredAt !== undefined).toBe(true);
          expect(
            finalEvents.filter(
              (e) => e.consumedAt === 0 && e._id !== deadEffectId,
            ),
          ).toEqual([]);

          for (const pass of ["first", "second"] as const) {
            const report = await ctx.t.mutation(runReconciliationRef, {
              organizationId: orgId,
              now: clock,
              fix: true,
            });
            expect(report, pass).toMatchObject({
              truncatedScans: [],
              stockDrift: 0,
              seatDrift: 0,
              paidDrift: 0,
              claimsDrift: 0,
              claimsLivenessUnknown: 0,
            });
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
