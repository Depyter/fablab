// Invariants: EV-01 to EV-22 and CT-01 to CT-21 plus RM read-model rows (docs/invariants.md Sections 2, 3, and 8). Keep this comment and docs/invariants.md in sync with the assertions below.
// Deterministic seeded simulation scenario for the events + catalog
// protocols (daily-series materialization, occurrence seats/waitlist
// promotion, registration cancel/transfer, occurrence reschedule/cancel,
// stock ledger adjustments, fixed-basket price quotes, and public
// discovery), built on the shared harness in ./harness.
//
// Coverage shape: a fixed backbone of milestone ops (materialize, fill a
// capacity-2 occurrence and waitlist a third participant, promote on
// cancel, fill/waitlist/cancel-waitlisted on a second occurrence, transfer,
// +/- stock adjustments with references on both materials, fixed-basket
// quote, reschedule, register on the rescheduled occurrence, cancel the
// last empty occurrence, idempotent re-materialize) whose parameters
// (participants, magnitudes, deltas) are drawn from the seeded RNG,
// followed by seeded filler ops chosen state-aware from the options that
// are currently eligible, up to exactly 40 ops. The clock advances 1h per
// op. After every op the full invariant battery is re-checked against DB
// state, the fixed quote basket is re-quoted, and public discovery
// (listPublicEventTypes + listPublicOccurrences) is cross-checked against
// the DB snapshot. Trace entries are semantic only (op kind, ordinal
// handles like "occ1"/"reg3"/"material0", participant ordinals, counts and
// totals) — no raw ids or timestamps.
//
// Determinism is asserted by running the whole scenario twice on fresh
// convex-test instances with the same seed (identical TraceRecorder hash
// and identical final invariant snapshot) and once with a different seed
// (different hash, guarding against a vacuous trace).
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

// Event/catalog fixtures create benign text; text moderation fail-closed
// gating is exercised separately in test/statefulModerationLease.test.ts.
enableUnmoderatedTextForTests();

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// Monday 2030-01-07 09:00 UTC. The series starts a week ahead so the
// +1h/op clock (40h total) never crosses an occurrence start.
const CLOCK_START = Date.UTC(2030, 0, 7, 9, 0, 0);
const PRIMARY_SEED = 20261225;
const ALT_SEED = 20261226;
const OP_COUNT = 40;
// setup entry + one entry per op + final entry.
const EXPECTED_TRACE_ENTRIES = OP_COUNT + 2;

const ORG_SLUG = "sim-events-catalog";
const EVENT_TYPE_SLUG = "sim-daily-workshop";
const SERIES_FIRST_START = CLOCK_START + 7 * DAY;
const SERIES_OCCURRENCE_COUNT = 6;
const OCCURRENCE_CAPACITY = 2;
const PARTICIPANT_COUNT = 6;
// Hard cap on transfers (token-bucket headroom) and occurrence cancels,
// applied to the state-aware filler as well as the backbone.
const MAX_TRANSFERS = 4;
const MAX_OCCURRENCE_CANCELS = 2;

// Fixed quote basket (owner/staff query, no commercial terms): two flat
// tickets plus a 90-minute time item.
const TICKET_CENTS = 10_000;
const WORKSHOP_SETUP_CENTS = 1_000;
const WORKSHOP_RATE_CENTS_PER_HOUR = 6_000;
const WORKSHOP_MINUTES = 90;
const EXPECTED_QUOTE_TOTAL_CENTS =
  2 * TICKET_CENTS +
  (WORKSHOP_SETUP_CENTS +
    (WORKSHOP_MINUTES / 60) * WORKSHOP_RATE_CENTS_PER_HOUR);

const SEAT_HOLDING = new Set<Doc<"registrations">["status"]>([
  "registered",
  "confirmed",
  "checkedIn",
  "attended",
]);
const TRANSFERABLE = new Set<Doc<"registrations">["status"]>([
  "registered",
  "confirmed",
  "waitlisted",
  "pendingApproval",
]);

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type Actor = ReturnType<Ctx["t"]["withIdentity"]>;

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

interface MaterialHandle {
  id: Id<"catalogMaterials">;
  label: string;
}

interface SimSnapshot {
  eventType: Doc<"eventTypes"> | null;
  materials: Array<Doc<"catalogMaterials">>;
  movements: Array<Doc<"stockMovements">>;
  occurrences: Array<Doc<"occurrences">>;
  registrations: Array<Doc<"registrations">>;
}

async function loadSnapshot(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  eventTypeId: Id<"eventTypes">,
  materialIds: Array<Id<"catalogMaterials">>,
): Promise<SimSnapshot> {
  const raw = await ctx.t.run(async (c) => {
    const eventType = await c.db.get("eventTypes", eventTypeId);
    const materials: Array<Doc<"catalogMaterials">> = [];
    const movements: Array<Doc<"stockMovements">> = [];
    for (const materialId of materialIds) {
      const material = await c.db.get("catalogMaterials", materialId);
      if (material) materials.push(material);
      const rows = await c.db
        .query("stockMovements")
        .withIndex("by_material", (q) => q.eq("materialId", materialId))
        .collect();
      movements.push(...rows);
    }
    const occurrenceRows = await c.db
      .query("occurrences")
      .withIndex("by_org_start", (q) => q.eq("organizationId", organizationId))
      .collect();
    const occurrences = [...occurrenceRows].sort(
      (a, b) =>
        a.startsAt - b.startsAt || (a._id < b._id ? -1 : a._id > b._id ? 1 : 0),
    );
    const registrations: Array<Doc<"registrations">> = [];
    for (const occurrence of occurrences) {
      const rows = await c.db
        .query("registrations")
        .withIndex("by_occurrence_status", (q) =>
          q.eq("occurrenceId", occurrence._id),
        )
        .collect();
      registrations.push(...rows);
    }
    return { eventType, materials, movements, occurrences, registrations };
  });
  return {
    eventType: raw.eventType,
    materials: raw.materials,
    movements: byCreation(raw.movements),
    occurrences: raw.occurrences,
    registrations: byCreation(raw.registrations),
  };
}

function registrationsFor(
  snapshot: SimSnapshot,
  occurrenceId: Id<"occurrences">,
): Array<Doc<"registrations">> {
  return snapshot.registrations.filter(
    (registration) => registration.occurrenceId === occurrenceId,
  );
}

function liveSeatCount(
  snapshot: SimSnapshot,
  occurrenceId: Id<"occurrences">,
): number {
  return registrationsFor(snapshot, occurrenceId).filter((registration) =>
    SEAT_HOLDING.has(registration.status),
  ).length;
}

function isOpenOccurrence(occurrence: Doc<"occurrences">): boolean {
  return occurrence.status === "scheduled" && occurrence.startsAt > Date.now();
}

function assertSyncInvariants(
  snapshot: SimSnapshot,
  organizationId: Id<"organizations">,
  eventTypeId: Id<"eventTypes">,
  materialIds: Array<Id<"catalogMaterials">>,
  where: string,
): void {
  const eventType = must(snapshot.eventType, `${where}: event type missing`);
  expect(eventType.organizationId, `${where}: event type org`).toBe(
    organizationId,
  );
  expect(eventType.visibility, `${where}: event type public`).toBe("public");
  expect(eventType.status, `${where}: event type active`).toBe("active");
  // All fixture rows are clean/public by setup (unmoderated-text fixture).
  expect(
    eventType.moderationStatus,
    `${where}: event type moderation clean`,
  ).toBe("clean");

  for (const materialId of materialIds) {
    const material = must(
      snapshot.materials.find((row) => row._id === materialId),
      `${where}: material missing`,
    );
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
      if (movement.materialId !== materialId) continue;
      expect(movement.organizationId, `${where}: movement org`).toBe(
        organizationId,
      );
      expect(
        Number.isSafeInteger(movement.deltaMilli),
        `${where}: movement delta safe integer`,
      ).toBe(true);
      ledgerTotal += BigInt(movement.deltaMilli);
    }
    expect(ledgerTotal, `${where}: stock cache == sum(stockMovements)`).toBe(
      BigInt(material.currentStockMilli),
    );
  }

  const occurrenceById = new Map(
    snapshot.occurrences.map((row) => [row._id, row]),
  );
  const activeKeys = new Set<string>();
  for (const registration of snapshot.registrations) {
    expect(registration.organizationId, `${where}: registration org`).toBe(
      organizationId,
    );
    const occurrence = must(
      occurrenceById.get(registration.occurrenceId),
      `${where}: registration occurrence missing`,
    );
    expect(registration.eventTypeId, `${where}: registration event type`).toBe(
      occurrence.eventTypeId,
    );
    if (registration.status !== "cancelled") {
      const key = `${registration.occurrenceId}:${registration.participantProfileId}`;
      expect(
        activeKeys.has(key),
        `${where}: at most one active registration per participant per occurrence`,
      ).toBe(false);
      activeKeys.add(key);
    }
  }

  // Materialized starts (and reschedule targets) never duplicate a slot.
  const starts = new Set<number>();
  for (const occurrence of snapshot.occurrences) {
    expect(occurrence.organizationId, `${where}: occurrence org`).toBe(
      organizationId,
    );
    expect(occurrence.eventTypeId, `${where}: occurrence event type`).toBe(
      eventTypeId,
    );
    expect(
      starts.has(occurrence.startsAt),
      `${where}: occurrence startsAt unique`,
    ).toBe(false);
    starts.add(occurrence.startsAt);
    const liveSeats = liveSeatCount(snapshot, occurrence._id);
    expect(
      occurrence.registeredCount,
      `${where}: registeredCount == seat-holding registrations`,
    ).toBe(liveSeats);
    expect(liveSeats, `${where}: seats <= capacity`).toBeLessThanOrEqual(
      occurrence.capacity,
    );
    expect(
      occurrence.registeredCount,
      `${where}: registeredCount <= capacity`,
    ).toBeLessThanOrEqual(occurrence.capacity);
    if (isOpenOccurrence(occurrence) && liveSeats < occurrence.capacity) {
      expect(
        registrationsFor(snapshot, occurrence._id).some(
          (row) => row.status === "waitlisted",
        ),
        `${where}: no waitlisted while a seat is open`,
      ).toBe(false);
    }
  }
}

interface OpOutcome {
  kind: string;
  target?: string;
  occurrenceLabel?: string;
  registrationLabel?: string;
  participantIndex?: number;
  targetParticipantIndex?: number;
  materialLabel?: string;
  deltaMilli?: number;
  deltaMinutes?: number;
  reason?: string;
  resultStatus?: string;
  expectedStatus?: string;
  promoted?: boolean;
  promotedLabel?: string | null;
  inserted?: number;
  skipped?: number;
  conflicts?: number;
  quoteTotalCents?: number;
  lineTotalsCents?: Array<number>;
}

interface ScenarioCounters {
  promotions: number;
  transfers: number;
  waitlistedRegistrations: number;
  materializedInserted: number;
  occurrenceCancels: number;
}

interface ScenarioResult {
  hash: string;
  finalSnapshot: unknown;
  coverage: Record<string, number>;
  counters: ScenarioCounters;
}

async function runScenario(seed: number): Promise<ScenarioResult> {
  return withFakeClock(CLOCK_START, async () => {
    const rng = createSeededRng(seed);
    const trace = new TraceRecorder();
    const ctx = await setupUsers();

    // Isolated org: owner (staff tier) + participants.
    const inserted = await ctx.t.run(async (c) => {
      const organizationId = await c.db.insert("organizations", {
        name: "Sim Events Catalog",
        slug: ORG_SLUG,
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      const ownerUserId = "sim-events-owner";
      const ownerProfileId = await c.db.insert("userProfile", {
        userId: ownerUserId,
        name: "Sim Events Owner",
        email: "sim-events-owner@example.test",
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
      for (let index = 0; index < PARTICIPANT_COUNT; index++) {
        const userId = `sim-events-participant-${index}`;
        const profileId = await c.db.insert("userProfile", {
          userId,
          name: `Sim Events Participant ${index}`,
          email: `sim-events-participant-${index}@example.test`,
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
    const owner: Actor = ctx.t.withIdentity({
      subject: inserted.ownerUserId,
      name: "Sim Events Owner",
    });
    const participants = inserted.participants.map((participant, index) => ({
      profileId: participant.profileId,
      actor: ctx.t.withIdentity({
        subject: participant.userId,
        name: `Sim Events Participant ${index}`,
      }),
      index,
    }));
    const participantAt = (index: number) =>
      must(participants[index], `missing participant ${index}`);
    const participantIndexOf = (profileId: Id<"userProfile">): number => {
      const found = participants.find((row) => row.profileId === profileId);
      return found ? found.index : -1;
    };
    const actorForProfile = (profileId: Id<"userProfile">): Actor => {
      const found = participants.find((row) => row.profileId === profileId);
      if (found) return found.actor;
      if (profileId === inserted.ownerProfileId) return owner;
      throw new Error("unknown registration participant");
    };

    // Catalog fixtures: one resource, two stocked materials, price book.
    const resource = await owner.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: "Sim Workshop Room",
        category: "room",
        type: "space",
        description: "sim scenario room",
        quantityTotal: 2,
        status: "available",
      },
    );
    const resourceId = resource.resourceId as Id<"catalogResources">;
    const material0 = await owner.mutation(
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
    const material1 = await owner.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Sim Filament",
        category: "Filament",
        unit: "g",
        initialStockMilli: 12_000,
        unitPriceCents: 150,
        costPerUnitCents: 80,
      },
    );
    const materialHandles: Array<MaterialHandle> = [
      {
        id: material0.materialId as Id<"catalogMaterials">,
        label: "material0",
      },
      {
        id: material1.materialId as Id<"catalogMaterials">,
        label: "material1",
      },
    ];
    const materialIds = materialHandles.map((handle) => handle.id);

    const priceBook = await owner.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Sim Events Book", currency: "PHP" },
    );
    const priceBookId = priceBook.priceBookId as Id<"priceBooks">;
    await owner.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "ticket",
      kind: "flat",
      amountCents: TICKET_CENTS,
    });
    await owner.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "workshop",
      kind: "time",
      setupFeeCents: WORKSHOP_SETUP_CENTS,
      timeRateCents: WORKSHOP_RATE_CENTS_PER_HOUR,
      unitName: "hour",
    });

    // Daily series event type (public/clean via the test fixture). The
    // series is created with recurrenceCount 1, then the count is raised
    // (raw patch, mirroring subsystem-events-time) so the backbone
    // materialize op inserts the remaining windows.
    const eventType = await owner.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Sim Daily Workshop",
        slug: EVENT_TYPE_SLUG,
        description: "sim daily workshop fixture",
        timeZone: "UTC",
        durationMinutes: 60,
        capacity: OCCURRENCE_CAPACITY,
        priceBookId,
        visibility: "public",
        recurrenceFreq: "daily",
        recurrenceInterval: 1,
        recurrenceCount: 1,
      },
    );
    const eventTypeId = eventType.eventTypeId as Id<"eventTypes">;
    await owner.mutation(api.events.eventTypes.setEventTypeResources, {
      organizationId,
      eventTypeId,
      resourceIds: [resourceId],
    });
    await owner.mutation(api.events.eventTypes.setEventTypeMaterials, {
      organizationId,
      eventTypeId,
      materialIds,
    });
    const series = await owner.mutation(
      api.events.occurrences.createEventSeries,
      {
        organizationId,
        eventTypeId,
        firstStartTime: SERIES_FIRST_START,
        firstEndTime: SERIES_FIRST_START + HOUR,
      },
    );
    const seriesId = series.seriesId as Id<"eventSeries">;
    expect(series.inserted, "series initial inserted").toBe(1);
    await ctx.t.run(async (c) => {
      await c.db.patch("eventTypes", eventTypeId, {
        recurrenceCount: SERIES_OCCURRENCE_COUNT,
      });
    });

    // Semantic handles (never raw ids in the trace).
    const occurrenceLabels = new Map<Id<"occurrences">, string>();
    const registrationLabels = new Map<Id<"registrations">, string>();
    let registrationCounter = 0;
    let adjustCounter = 0;
    const counters: ScenarioCounters = {
      promotions: 0,
      transfers: 0,
      waitlistedRegistrations: 0,
      materializedInserted: 0,
      occurrenceCancels: 0,
    };

    const ensureOccurrenceLabels = (snapshot: SimSnapshot): void => {
      for (const occurrence of snapshot.occurrences) {
        if (!occurrenceLabels.has(occurrence._id)) {
          occurrenceLabels.set(occurrence._id, `occ${occurrenceLabels.size}`);
        }
      }
    };
    const occurrenceLabel = (id: Id<"occurrences">): string =>
      must(occurrenceLabels.get(id), "occurrence label missing");
    const registrationLabel = (id: Id<"registrations">): string =>
      must(registrationLabels.get(id), "registration label missing");

    async function quoteFixedBasket(): Promise<{
      subtotalCents: number;
      totalCents: number;
      lineTotalsCents: Array<number>;
    }> {
      const quote = await owner.query(api.catalog.priceBooks.quote, {
        organizationId,
        priceBookId,
        selections: [
          { itemId: "ticket", quantity: 2 },
          { itemId: "workshop", durationMinutes: WORKSHOP_MINUTES },
        ],
      });
      const lineTotalsCents = quote.lines.map((line) => line.lineTotalCents);
      return {
        subtotalCents: quote.subtotalCents,
        totalCents: quote.totalCents,
        lineTotalsCents,
      };
    }

    async function assertQuoteAndDiscovery(
      snapshot: SimSnapshot,
      where: string,
    ): Promise<{
      quoteTotalCents: number;
      upcomingCount: number;
      publicTypeCount: number;
    }> {
      const quote = await quoteFixedBasket();
      const lineSum = quote.lineTotalsCents.reduce(
        (sum, value) => sum + value,
        0,
      );
      expect(lineSum, `${where}: quote lines sum == subtotal`).toBe(
        quote.subtotalCents,
      );
      expect(
        quote.subtotalCents,
        `${where}: quote subtotal == fixed basket expectation`,
      ).toBe(EXPECTED_QUOTE_TOTAL_CENTS);
      expect(quote.totalCents, `${where}: quote total == subtotal`).toBe(
        quote.subtotalCents,
      );

      const publicTypes = await ctx.t.query(
        api.publishing.discovery.listPublicEventTypes,
        { orgSlug: ORG_SLUG },
      );
      expect(
        publicTypes.map((row) => row.slug),
        `${where}: public discovery lists only the clean public fixture`,
      ).toEqual([EVENT_TYPE_SLUG]);
      expect(
        publicTypes.every((row) => row.visibility === "public"),
        `${where}: public discovery visibility`,
      ).toBe(true);

      const expectedUpcoming = snapshot.occurrences.filter(
        (occurrence) =>
          occurrence.status === "scheduled" &&
          occurrence.startsAt >= Date.now(),
      );
      const publicOccurrences = await ctx.t.query(
        api.publishing.discovery.listPublicOccurrences,
        { orgSlug: ORG_SLUG, limit: 50 },
      );
      expect(
        publicOccurrences.map((row) => row._id),
        `${where}: public upcoming occurrences == scheduled future DB rows`,
      ).toEqual(expectedUpcoming.map((row) => row._id));
      for (const row of publicOccurrences) {
        expect(row.eventTypeId, `${where}: public occurrence type`).toBe(
          eventTypeId,
        );
        expect(row.status, `${where}: public occurrence scheduled`).toBe(
          "scheduled",
        );
        expect(
          row.remainingCapacity,
          `${where}: public occurrence remaining capacity`,
        ).toBe(Math.max(0, row.capacity - row.registeredCount));
        expect(row.truncated, `${where}: public occurrence not truncated`).toBe(
          false,
        );
      }
      return {
        quoteTotalCents: quote.totalCents,
        upcomingCount: publicOccurrences.length,
        publicTypeCount: publicTypes.length,
      };
    }

    const loadAll = async (
      where: string,
    ): Promise<{
      snapshot: SimSnapshot;
      quoteTotalCents: number;
      upcomingCount: number;
      publicTypeCount: number;
    }> => {
      const snapshot = await loadSnapshot(
        ctx,
        organizationId,
        eventTypeId,
        materialIds,
      );
      ensureOccurrenceLabels(snapshot);
      assertSyncInvariants(
        snapshot,
        organizationId,
        eventTypeId,
        materialIds,
        where,
      );
      const discovery = await assertQuoteAndDiscovery(snapshot, where);
      return { snapshot, ...discovery };
    };

    const occurrenceAt = (
      snapshot: SimSnapshot,
      index: number,
      where: string,
    ): Doc<"occurrences"> =>
      must(
        snapshot.occurrences[index],
        `${where}: occurrence ${index} missing`,
      );

    const eligibleParticipantIndices = (
      snapshot: SimSnapshot,
      occurrenceId: Id<"occurrences">,
      excludeProfileId?: Id<"userProfile">,
    ): Array<number> => {
      const activeProfileIds = new Set(
        registrationsFor(snapshot, occurrenceId)
          .filter((row) => row.status !== "cancelled")
          .map((row) => row.participantProfileId),
      );
      return participants
        .filter(
          (participant) =>
            !activeProfileIds.has(participant.profileId) &&
            participant.profileId !== excludeProfileId,
        )
        .map((participant) => participant.index);
    };

    const materialStockOf = (
      snapshot: SimSnapshot,
      materialId: Id<"catalogMaterials">,
    ): number =>
      must(
        snapshot.materials.find((row) => row._id === materialId),
        "material missing in snapshot",
      ).currentStockMilli;

    async function materializeOp(expected?: {
      inserted: number;
      skipped: number;
    }): Promise<OpOutcome> {
      const result = await owner.mutation(
        api.events.occurrences.materializeOccurrences,
        { organizationId, seriesId },
      );
      if (expected) {
        expect(result.inserted, "materialize inserted").toBe(expected.inserted);
        expect(result.skipped, "materialize skipped").toBe(expected.skipped);
        expect(result.conflicts, "materialize conflicts").toEqual([]);
      }
      counters.materializedInserted += result.inserted;
      return {
        kind: "materializeOccurrences",
        target: "series",
        inserted: result.inserted,
        skipped: result.skipped,
        conflicts: result.conflicts.length,
      };
    }

    async function registerOp(
      snapshot: SimSnapshot,
      occurrence: Doc<"occurrences">,
      participantIndex?: number,
    ): Promise<OpOutcome> {
      expect(isOpenOccurrence(occurrence), "register target must be open").toBe(
        true,
      );
      const eligible = eligibleParticipantIndices(snapshot, occurrence._id);
      const chosenIndex = participantIndex ?? pick(rng, eligible);
      expect(
        eligible.includes(chosenIndex),
        "register participant must be eligible",
      ).toBe(true);
      const expectedStatus =
        liveSeatCount(snapshot, occurrence._id) < occurrence.capacity
          ? "registered"
          : "waitlisted";
      const result = await participantAt(chosenIndex).actor.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: occurrence._id },
      );
      expect(result.status, "register status").toBe(expectedStatus);
      if (expectedStatus === "waitlisted") counters.waitlistedRegistrations++;
      const registrationId = result.registrationId as Id<"registrations">;
      const label = `reg${registrationCounter++}`;
      registrationLabels.set(registrationId, label);
      return {
        kind: "register",
        target: label,
        occurrenceLabel: occurrenceLabel(occurrence._id),
        registrationLabel: label,
        participantIndex: chosenIndex,
        resultStatus: result.status,
        expectedStatus,
      };
    }

    async function cancelRegistrationOp(
      snapshot: SimSnapshot,
      registration: Doc<"registrations">,
    ): Promise<OpOutcome> {
      const occurrence = must(
        snapshot.occurrences.find(
          (row) => row._id === registration.occurrenceId,
        ),
        "cancel target occurrence missing",
      );
      const wasSeatHolding = SEAT_HOLDING.has(registration.status);
      const expectedPromoted =
        wasSeatHolding && isOpenOccurrence(occurrence)
          ? registrationsFor(snapshot, occurrence._id).find(
              (row) =>
                row.status === "waitlisted" && row._id !== registration._id,
            )
          : undefined;
      const caller = actorForProfile(registration.participantProfileId);
      const result = await caller.mutation(
        api.events.registrations.cancelRegistration,
        { organizationId, registrationId: registration._id },
      );
      expect(
        result.promotedRegistrationId,
        "cancel promoted registration",
      ).toBe(expectedPromoted?._id ?? null);
      const promotedId =
        result.promotedRegistrationId as Id<"registrations"> | null;
      if (promotedId) counters.promotions++;
      const after = await ctx.t.run((c) =>
        c.db.get("registrations", registration._id),
      );
      expect(must(after, "cancelled registration missing").status).toBe(
        "cancelled",
      );
      return {
        kind: "cancelRegistration",
        target: registrationLabel(registration._id),
        occurrenceLabel: occurrenceLabel(occurrence._id),
        registrationLabel: registrationLabel(registration._id),
        participantIndex: participantIndexOf(registration.participantProfileId),
        resultStatus: "cancelled",
        promoted: promotedId !== null,
        promotedLabel: promotedId ? registrationLabel(promotedId) : null,
      };
    }

    async function transferOp(
      snapshot: SimSnapshot,
      registration?: Doc<"registrations">,
    ): Promise<OpOutcome> {
      const candidates = registration
        ? [registration]
        : snapshot.registrations.filter((row) => {
            if (!TRANSFERABLE.has(row.status)) return false;
            const occurrence = snapshot.occurrences.find(
              (candidate) => candidate._id === row.occurrenceId,
            );
            return (
              occurrence !== undefined &&
              isOpenOccurrence(occurrence) &&
              eligibleParticipantIndices(
                snapshot,
                row.occurrenceId,
                row.participantProfileId,
              ).length > 0
            );
          });
      const picked = registration ?? pick(rng, candidates);
      const targets = eligibleParticipantIndices(
        snapshot,
        picked.occurrenceId,
        picked.participantProfileId,
      );
      const targetIndex = pick(rng, targets);
      const target = participantAt(targetIndex);
      const caller = actorForProfile(picked.participantProfileId);
      const result = await caller.mutation(
        api.events.registrations.transferRegistration,
        {
          organizationId,
          registrationId: picked._id,
          targetProfileId: target.profileId,
        },
      );
      expect(result.status, "transfer keeps registration status").toBe(
        picked.status,
      );
      const after = await ctx.t.run((c) =>
        c.db.get("registrations", picked._id),
      );
      const afterDoc = must(after, "transferred registration missing");
      expect(
        afterDoc.participantProfileId,
        "transfer moves ownership to target",
      ).toBe(target.profileId);
      expect(afterDoc.status, "transfer status unchanged in DB").toBe(
        picked.status,
      );
      counters.transfers++;
      return {
        kind: "transferRegistration",
        target: registrationLabel(picked._id),
        occurrenceLabel: occurrenceLabel(picked.occurrenceId),
        registrationLabel: registrationLabel(picked._id),
        participantIndex: participantIndexOf(picked.participantProfileId),
        targetParticipantIndex: targetIndex,
        resultStatus: result.status,
      };
    }

    async function adjustStockOp(
      snapshot: SimSnapshot,
      handle: MaterialHandle,
      deltaMilli: number,
    ): Promise<OpOutcome> {
      expect(deltaMilli, "adjustStock delta non-zero").not.toBe(0);
      const stockBefore = materialStockOf(snapshot, handle.id);
      expect(
        stockBefore + deltaMilli,
        "adjustStock must keep stock non-negative",
      ).toBeGreaterThanOrEqual(0);
      const reason = deltaMilli > 0 ? "adjustment" : "usage";
      const referenceId = `sim-adjust-${adjustCounter++}`;
      const result = await owner.mutation(api.catalog.materials.adjustStock, {
        organizationId,
        materialId: handle.id,
        deltaMilli,
        reason,
        referenceId,
      });
      expect(result.currentStockMilli, "adjustStock resulting stock").toBe(
        stockBefore + deltaMilli,
      );
      return {
        kind: "adjustStock",
        target: handle.label,
        materialLabel: handle.label,
        deltaMilli,
        reason,
      };
    }

    async function adjustSeededOp(
      snapshot: SimSnapshot,
      handle?: MaterialHandle,
    ): Promise<OpOutcome> {
      const chosen = handle ?? pick(rng, materialHandles);
      const magnitude = randInt(rng, 1, 5) * 1_000;
      const stock = materialStockOf(snapshot, chosen.id);
      const negative = chance(rng, 0.5);
      const deltaMilli = negative
        ? stock >= magnitude
          ? -magnitude
          : magnitude
        : magnitude;
      return adjustStockOp(snapshot, chosen, deltaMilli);
    }

    async function quoteOp(): Promise<OpOutcome> {
      const quote = await quoteFixedBasket();
      expect(
        quote.lineTotalsCents.reduce((sum, value) => sum + value, 0),
        "quote op lines sum",
      ).toBe(quote.subtotalCents);
      expect(quote.totalCents, "quote op total").toBe(
        EXPECTED_QUOTE_TOTAL_CENTS,
      );
      return {
        kind: "quotePrices",
        target: "priceBook",
        quoteTotalCents: quote.totalCents,
        lineTotalsCents: quote.lineTotalsCents,
      };
    }

    async function rescheduleOp(
      occurrence: Doc<"occurrences">,
      deltaMinutes?: number,
    ): Promise<OpOutcome> {
      const chosenDelta = deltaMinutes ?? pick(rng, [30, 60, 120]);
      const deltaMs = chosenDelta * 60_000;
      const result = await owner.mutation(
        api.events.occurrences.updateOccurrence,
        {
          organizationId,
          occurrenceId: occurrence._id,
          startsAt: occurrence.startsAt + deltaMs,
          endsAt: occurrence.endsAt + deltaMs,
        },
      );
      expect(result.changed, "reschedule changed").toBe(true);
      return {
        kind: "rescheduleOccurrence",
        target: occurrenceLabel(occurrence._id),
        occurrenceLabel: occurrenceLabel(occurrence._id),
        deltaMinutes: chosenDelta,
        resultStatus: "scheduled",
      };
    }

    async function cancelOccurrenceOp(
      occurrence: Doc<"occurrences">,
    ): Promise<OpOutcome> {
      expect(occurrence.status, "cancel occurrence target scheduled").toBe(
        "scheduled",
      );
      await owner.mutation(api.events.occurrences.cancelOccurrence, {
        organizationId,
        occurrenceId: occurrence._id,
      });
      counters.occurrenceCancels++;
      return {
        kind: "cancelOccurrence",
        target: occurrenceLabel(occurrence._id),
        occurrenceLabel: occurrenceLabel(occurrence._id),
        resultStatus: "cancelled",
      };
    }

    const openOccurrences = (snapshot: SimSnapshot) =>
      snapshot.occurrences.filter((occurrence) => isOpenOccurrence(occurrence));

    const firstSeatRegistration = (
      snapshot: SimSnapshot,
      occurrenceId: Id<"occurrences">,
    ): Doc<"registrations"> =>
      must(
        registrationsFor(snapshot, occurrenceId).find((row) =>
          SEAT_HOLDING.has(row.status),
        ),
        "seat-holding registration missing",
      );

    const firstWaitlistedRegistration = (
      snapshot: SimSnapshot,
      occurrenceId: Id<"occurrences">,
    ): Doc<"registrations"> =>
      must(
        registrationsFor(snapshot, occurrenceId).find(
          (row) => row.status === "waitlisted",
        ),
        "waitlisted registration missing",
      );

    // Setup checkpoint (traced at clock offset 0).
    let current = await loadAll("setup");
    expect(current.snapshot.occurrences.length, "setup occurrence count").toBe(
      1,
    );
    trace.record("setup", {
      offsetHours: 0,
      occurrences: current.snapshot.occurrences.length,
      stockMilli: materialStockOf(
        current.snapshot,
        must(materialHandles[0], "material0 missing").id,
      ),
      quoteTotalCents: current.quoteTotalCents,
      publicTypeCount: current.publicTypeCount,
      upcomingCount: current.upcomingCount,
    });

    const material0Handle = must(materialHandles[0], "material0 missing");
    const material1Handle = must(materialHandles[1], "material1 missing");

    const backbone: Array<(snapshot: SimSnapshot) => Promise<OpOutcome>> = [
      // 1. Materialize the remaining daily windows.
      async () =>
        materializeOp({
          inserted: SERIES_OCCURRENCE_COUNT - 1,
          skipped: 1,
        }),
      // 2-4. Fill occ0 (capacity 2), then waitlist a third participant.
      async (snapshot) =>
        registerOp(snapshot, occurrenceAt(snapshot, 0, "backbone")),
      async (snapshot) =>
        registerOp(snapshot, occurrenceAt(snapshot, 0, "backbone")),
      async (snapshot) =>
        registerOp(snapshot, occurrenceAt(snapshot, 0, "backbone")),
      // 5. First registration on occ1.
      async (snapshot) =>
        registerOp(snapshot, occurrenceAt(snapshot, 1, "backbone")),
      // 6. Cancel a seated occ0 registration; the waitlisted one promotes.
      async (snapshot) => {
        const occurrence = occurrenceAt(snapshot, 0, "backbone");
        return cancelRegistrationOp(
          snapshot,
          firstSeatRegistration(snapshot, occurrence._id),
        );
      },
      // 7-8. Fill occ1, then waitlist another participant.
      async (snapshot) =>
        registerOp(snapshot, occurrenceAt(snapshot, 1, "backbone")),
      async (snapshot) =>
        registerOp(snapshot, occurrenceAt(snapshot, 1, "backbone")),
      // 9. Cancel the waitlisted occ1 registration (no promotion).
      async (snapshot) => {
        const occurrence = occurrenceAt(snapshot, 1, "backbone");
        return cancelRegistrationOp(
          snapshot,
          firstWaitlistedRegistration(snapshot, occurrence._id),
        );
      },
      // 10. Transfer a registration on occ1 to an eligible participant.
      async (snapshot) => transferOp(snapshot),
      // 11-13. Stock adjustments: +, then seeded +/- on material1.
      async (snapshot) =>
        adjustStockOp(
          snapshot,
          material0Handle,
          pick(rng, [1_000, 2_000, 5_000]),
        ),
      async (snapshot) => {
        const magnitude = pick(rng, [1_000, 2_000]);
        const stock = materialStockOf(snapshot, material0Handle.id);
        return adjustStockOp(
          snapshot,
          material0Handle,
          stock >= magnitude ? -magnitude : magnitude,
        );
      },
      async (snapshot) => adjustSeededOp(snapshot, material1Handle),
      // 14. Fixed-basket quote.
      async () => quoteOp(),
      // 15-16. Reschedule occ2, then register on it.
      async (snapshot) => rescheduleOp(occurrenceAt(snapshot, 2, "backbone")),
      async (snapshot) =>
        registerOp(snapshot, occurrenceAt(snapshot, 2, "backbone")),
      // 17. Cancel the last scheduled occurrence with no registrations.
      async (snapshot) => {
        const candidates = openOccurrences(snapshot).filter((occurrence) =>
          registrationsFor(snapshot, occurrence._id).every(
            (row) => row.status === "cancelled",
          ),
        );
        const target = must(
          candidates[candidates.length - 1],
          "cancel-occurrence candidate missing",
        );
        return cancelOccurrenceOp(target);
      },
      // 18. Re-materialize is a no-op (all windows already exist).
      async () => materializeOp(),
      // 19. Seeded stock adjustment on either material.
      async (snapshot) => adjustSeededOp(snapshot),
      // 20. Register on occ3.
      async (snapshot) =>
        registerOp(snapshot, occurrenceAt(snapshot, 3, "backbone")),
    ];

    async function fillerStep(snapshot: SimSnapshot): Promise<OpOutcome> {
      const open = openOccurrences(snapshot);
      const registerPairs: Array<{
        occurrence: Doc<"occurrences">;
        participantIndex: number;
      }> = [];
      for (const occurrence of open) {
        for (const participantIndex of eligibleParticipantIndices(
          snapshot,
          occurrence._id,
        )) {
          registerPairs.push({ occurrence, participantIndex });
        }
      }
      const cancellable = snapshot.registrations.filter((row) => {
        if (row.status === "cancelled") return false;
        const occurrence = snapshot.occurrences.find(
          (candidate) => candidate._id === row.occurrenceId,
        );
        return occurrence !== undefined && isOpenOccurrence(occurrence);
      });
      const transferable = snapshot.registrations.filter((row) => {
        if (!TRANSFERABLE.has(row.status)) return false;
        const occurrence = snapshot.occurrences.find(
          (candidate) => candidate._id === row.occurrenceId,
        );
        return (
          occurrence !== undefined &&
          isOpenOccurrence(occurrence) &&
          eligibleParticipantIndices(
            snapshot,
            row.occurrenceId,
            row.participantProfileId,
          ).length > 0
        );
      });
      const reschedulePairs: Array<{
        occurrence: Doc<"occurrences">;
        deltaMinutes: number;
      }> = [];
      for (const occurrence of open) {
        for (const deltaMinutes of [30, 60]) {
          const deltaMs = deltaMinutes * 60_000;
          const newStart = occurrence.startsAt + deltaMs;
          const newEnd = occurrence.endsAt + deltaMs;
          const overlaps = snapshot.occurrences.some(
            (other) =>
              other._id !== occurrence._id &&
              newStart < other.endsAt &&
              other.startsAt < newEnd,
          );
          if (!overlaps) reschedulePairs.push({ occurrence, deltaMinutes });
        }
      }

      type FillerKind =
        | "register"
        | "cancelRegistration"
        | "transferRegistration"
        | "materializeOccurrences"
        | "adjustStock"
        | "quotePrices"
        | "rescheduleOccurrence"
        | "cancelOccurrence";
      const weighted: Array<FillerKind> = [];
      const offer = (kind: FillerKind, weight: number, eligible: boolean) => {
        if (!eligible) return;
        for (let index = 0; index < weight; index++) weighted.push(kind);
      };
      offer("register", 3, registerPairs.length > 0);
      offer("cancelRegistration", 2, cancellable.length > 0);
      offer(
        "transferRegistration",
        1,
        transferable.length > 0 && counters.transfers < MAX_TRANSFERS,
      );
      offer("materializeOccurrences", 2, true);
      offer("adjustStock", 3, true);
      offer("quotePrices", 2, true);
      offer("rescheduleOccurrence", 1, reschedulePairs.length > 0);
      offer(
        "cancelOccurrence",
        1,
        open.length > 0 && counters.occurrenceCancels < MAX_OCCURRENCE_CANCELS,
      );

      const kind = pick(rng, weighted);
      switch (kind) {
        case "register": {
          const pair = pick(rng, registerPairs);
          return registerOp(snapshot, pair.occurrence, pair.participantIndex);
        }
        case "cancelRegistration":
          return cancelRegistrationOp(snapshot, pick(rng, cancellable));
        case "transferRegistration":
          return transferOp(snapshot, pick(rng, transferable));
        case "materializeOccurrences":
          return materializeOp();
        case "adjustStock":
          return adjustSeededOp(snapshot);
        case "quotePrices":
          return quoteOp();
        case "rescheduleOccurrence": {
          const pair = pick(rng, reschedulePairs);
          return rescheduleOp(pair.occurrence, pair.deltaMinutes);
        }
        case "cancelOccurrence":
          return cancelOccurrenceOp(pick(rng, open));
      }
    }

    const coverage: Record<string, number> = {};
    let offsetHours = 0;
    for (let step = 0; step < OP_COUNT; step++) {
      vi.advanceTimersByTime(HOUR);
      offsetHours++;
      const backboneStep = backbone[step];
      const outcome =
        backboneStep !== undefined
          ? await backboneStep(current.snapshot)
          : await fillerStep(current.snapshot);
      coverage[outcome.kind] = (coverage[outcome.kind] ?? 0) + 1;
      const where = `op-${step}-${outcome.kind}`;
      current = await loadAll(where);
      const snapshot = current.snapshot;
      trace.record(outcome.kind, {
        step,
        offsetHours,
        target: outcome.target,
        occurrence: outcome.occurrenceLabel,
        registration: outcome.registrationLabel,
        participant: outcome.participantIndex,
        targetParticipant: outcome.targetParticipantIndex,
        material: outcome.materialLabel,
        deltaMilli: outcome.deltaMilli,
        deltaMinutes: outcome.deltaMinutes,
        reason: outcome.reason,
        resultStatus: outcome.resultStatus,
        expectedStatus: outcome.expectedStatus,
        promoted: outcome.promoted,
        promotedRegistration: outcome.promotedLabel,
        inserted: outcome.inserted,
        skipped: outcome.skipped,
        conflicts: outcome.conflicts,
        quoteTotalCents: outcome.quoteTotalCents ?? current.quoteTotalCents,
        lineTotalsCents: outcome.lineTotalsCents,
        stocksMilli: materialHandles.map((handle) =>
          materialStockOf(snapshot, handle.id),
        ),
        occurrences: snapshot.occurrences.length,
        scheduledOccurrences: snapshot.occurrences.filter(
          (row) => row.status === "scheduled",
        ).length,
        cancelledOccurrences: snapshot.occurrences.filter(
          (row) => row.status === "cancelled",
        ).length,
        liveSeats: snapshot.occurrences.reduce(
          (sum, occurrence) => sum + liveSeatCount(snapshot, occurrence._id),
          0,
        ),
        waitlisted: snapshot.registrations.filter(
          (row) => row.status === "waitlisted",
        ).length,
        cancelledRegistrations: snapshot.registrations.filter(
          (row) => row.status === "cancelled",
        ).length,
        upcomingCount: current.upcomingCount,
        publicTypeCount: current.publicTypeCount,
      });
    }

    const finalSnapshot = {
      occurrences: current.snapshot.occurrences.map((occurrence) => ({
        label: occurrenceLabel(occurrence._id),
        status: occurrence.status,
        capacity: occurrence.capacity,
        registeredCount: occurrence.registeredCount,
        liveSeats: liveSeatCount(current.snapshot, occurrence._id),
        waitlisted: registrationsFor(current.snapshot, occurrence._id).filter(
          (row) => row.status === "waitlisted",
        ).length,
      })),
      stocksMilli: materialHandles.map((handle) => ({
        label: handle.label,
        stockMilli: materialStockOf(current.snapshot, handle.id),
        movements: current.snapshot.movements.filter(
          (row) => row.materialId === handle.id,
        ).length,
      })),
      registrationsByStatus: [
        "registered",
        "waitlisted",
        "confirmed",
        "checkedIn",
        "attended",
        "cancelled",
        "noShow",
        "pendingApproval",
      ].map((status) => ({
        status,
        count: current.snapshot.registrations.filter(
          (row) => row.status === status,
        ).length,
      })),
      quoteTotalCents: current.quoteTotalCents,
      upcomingCount: current.upcomingCount,
      publicTypeCount: current.publicTypeCount,
      counters: { ...counters },
    };
    trace.record("final", finalSnapshot);
    return { hash: trace.hash(), finalSnapshot, coverage, counters };
  });
}

describe("seeded events/catalog simulation (deterministic)", () => {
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
      `events-catalog-sim seed=${PRIMARY_SEED} hash=${first.hash} coverage=${JSON.stringify(first.coverage)} counters=${JSON.stringify(first.counters)}`,
    );
    expect(first.hash.endsWith(`:${EXPECTED_TRACE_ENTRIES}`)).toBe(true);
    expect(first.hash).toMatch(/^[0-9a-f]{8}:\d+$/);

    // Backbone milestone coverage is seed-independent by construction.
    for (const kind of [
      "materializeOccurrences",
      "register",
      "cancelRegistration",
      "transferRegistration",
      "adjustStock",
      "quotePrices",
      "rescheduleOccurrence",
      "cancelOccurrence",
    ]) {
      expect(first.coverage[kind] ?? 0, `coverage for ${kind}`).toBeGreaterThan(
        0,
      );
    }
    expect(first.counters.promotions, "backbone promotion").toBeGreaterThan(0);
    expect(
      first.counters.waitlistedRegistrations,
      "backbone waitlisted registrations",
    ).toBeGreaterThan(0);
    expect(first.counters.transfers, "backbone transfer").toBeGreaterThan(0);
    expect(
      first.counters.materializedInserted,
      "backbone materialized inserts",
    ).toBeGreaterThanOrEqual(SERIES_OCCURRENCE_COUNT - 1);
    expect(
      first.counters.occurrenceCancels,
      "backbone occurrence cancel",
    ).toBeGreaterThan(0);

    const alt = await runScenario(ALT_SEED);
    console.log(
      `events-catalog-sim seed=${ALT_SEED} hash=${alt.hash} coverage=${JSON.stringify(alt.coverage)} counters=${JSON.stringify(alt.counters)}`,
    );
    expect(alt.hash, "different-seed trace hash diverges").not.toBe(first.hash);
    expect(alt.hash.endsWith(`:${EXPECTED_TRACE_ENTRIES}`)).toBe(true);
  }, 90_000);
});
