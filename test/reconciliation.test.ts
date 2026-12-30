import { makeFunctionReference } from "convex/server";
import { describe, expect, test } from "vitest";
import { internal } from "../convex/_generated/api";
import type { Doc, Id, TableNames } from "../convex/_generated/dataModel";
import {
  encodeCursorTimeFields,
  encodeTimeIdCursor,
} from "../convex/lib/pagination";
import {
  isDeadLetteredDomainEvent,
  listDomainEventFailureProjectionForOrg,
} from "../convex/outbox/service/read";
import type {
  ReconciliationCursor,
  ReconciliationReport,
} from "../convex/reconciliation/service";
import {
  MAX_RECONCILIATION_MATERIAL_PAGE_SIZE,
  runReconciliation as runReconciliationService,
} from "../convex/reconciliation/service";
import {
  auditActions,
  HOUR_MS,
  insertBooking,
  insertOrg,
  storeBlob,
} from "./fixtures";
import { flushScheduledFunctions, setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

const runReconciliationRef = makeFunctionReference<
  "mutation",
  {
    organizationId?: Id<"organizations">;
    now?: number;
    fix?: boolean;
    limit?: number;
    cursor?: ReconciliationCursor;
  },
  ReconciliationReport
>("reconciliation:runReconciliation");

const runRecon = (
  ctx: Ctx,
  args: NonNullable<Parameters<typeof runReconciliationService>[1]>,
) => ctx.t.mutation(runReconciliationRef, args);

async function seedOccBatch(
  c: { db: Parameters<typeof runReconciliationService>[0]["db"] },
  args: {
    organizationId: Id<"organizations">;
    participantProfileId: Id<"userProfile">;
    name: string;
    slug: string;
    capacity: number;
    count: number;
    registeredCount: number | ((i: number) => number);
    statuses: Array<Doc<"registrations">["status"]>;
    stepMs?: number;
  },
) {
  const now = Date.now();
  const eventTypeId = await c.db.insert("eventTypes", {
    organizationId: args.organizationId,
    name: args.name,
    slug: args.slug,
    description: "reconciliation fixture",
    timeZone: "Asia/Manila",
    durationMinutes: 60,
    capacity: args.capacity,
    visibility: "public",
    status: "active",
  });
  const eventSeriesId = await c.db.insert("eventSeries", {
    organizationId: args.organizationId,
    eventTypeId,
    firstStartTime: now,
    firstEndTime: now + HOUR_MS,
    mode: "single",
    status: "active",
  });
  const occurrenceIds: Array<Id<"occurrences">> = [];
  for (let i = 0; i < args.count; i += 1) {
    const startsAt = now + i * (args.stepMs ?? 0);
    const occurrenceId = await c.db.insert("occurrences", {
      organizationId: args.organizationId,
      eventSeriesId,
      eventTypeId,
      startsAt,
      endsAt: startsAt + HOUR_MS,
      capacity: args.capacity,
      registeredCount:
        typeof args.registeredCount === "function"
          ? args.registeredCount(i)
          : args.registeredCount,
      status: "scheduled",
      resourceIds: [],
      materialIds: [],
    });
    for (const status of args.statuses) {
      await c.db.insert("registrations", {
        organizationId: args.organizationId,
        occurrenceId,
        eventTypeId,
        participantProfileId: args.participantProfileId,
        status,
      });
    }
    occurrenceIds.push(occurrenceId);
  }
  return { eventTypeId, occurrenceIds };
}

const getDoc = <T extends TableNames>(ctx: Ctx, table: T, id: Id<T>) =>
  ctx.t.run((c) => c.db.get(table, id));

const getDocs = <T extends TableNames>(ctx: Ctx, table: T, ids: Id<T>[]) =>
  ctx.t.run((c) => Promise.all(ids.map((id) => c.db.get(table, id))));

const allAuditRows = (ctx: Ctx) =>
  ctx.t.run((c) => c.db.query("auditEvents").collect());

async function seedMaterial(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  args: { name: string; cacheMilli: number; movements: number[] },
): Promise<Id<"catalogMaterials">> {
  return await ctx.t.run(async (c) => {
    const materialId = await c.db.insert("catalogMaterials", {
      organizationId,
      name: args.name,
      category: "Filament",
      unit: "g",
      currentStockMilli: args.cacheMilli,
    });
    for (const deltaMilli of args.movements) {
      await c.db.insert("stockMovements", {
        organizationId,
        materialId,
        deltaMilli,
        reason: "adjustment",
      });
    }
    return materialId;
  });
}

async function seedOccurrence(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  args: {
    registeredCount: number;
    statuses: Array<Doc<"registrations">["status"]>;
  },
): Promise<Id<"occurrences">> {
  const { occurrenceIds } = await ctx.t.run((c) =>
    seedOccBatch(c, {
      organizationId,
      participantProfileId: ctx.harleyId,
      name: "Reconciliation Event",
      slug: "reconciliation-event",
      capacity: 100,
      count: 1,
      registeredCount: args.registeredCount,
      statuses: args.statuses,
    }),
  );
  const id = occurrenceIds[0];
  if (!id) throw new Error("missing seeded occurrence");
  return id;
}

async function seedBooking(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  args: {
    totalPaidCents: number;
    payments: Array<{
      kind: Doc<"payments">["kind"];
      amountCents: number;
      status: Doc<"payments">["status"];
    }>;
  },
): Promise<Id<"bookings">> {
  const bookingId = await insertBooking(ctx, {
    organizationId,
    participantProfileId: ctx.harleyId,
    title: "Reconciliation Booking",
    description: "fixture",
    totalPaidCents: args.totalPaidCents,
  });
  await ctx.t.run(async (c) => {
    for (const [index, payment] of args.payments.entries()) {
      await c.db.insert("payments", {
        organizationId,
        bookingId,
        kind: payment.kind,
        amountCents: payment.amountCents,
        mode: "cash",
        reference: `recon-${bookingId}-${index}`,
        status: payment.status,
        proofFileIds: [],
        recordedBy: ctx.harleyId,
      });
    }
  });
  return bookingId;
}

async function seedClaim(
  ctx: Ctx,
  args: {
    organizationId?: Id<"organizations">;
    uploaderId: Id<"userProfile">;
    claimedByType: string;
    claimedById: string;
  },
): Promise<{ fileId: Id<"fileRecords">; claimId: Id<"fileClaims"> }> {
  const storageId = await storeBlob(ctx);
  return await ctx.t.run(async (c) => {
    const fileId = await c.db.insert("fileRecords", {
      ...(args.organizationId !== undefined
        ? { organizationId: args.organizationId }
        : {}),
      storageId,
      originalName: "reconciliation.png",
      mimeType: "image/png",
      status: "claimed",
      moderationStatus: "clean",
      uploadedBy: args.uploaderId,
      claimedByType: args.claimedByType,
      claimedById: args.claimedById,
    });
    const claimId = await c.db.insert("fileClaims", {
      fileId,
      ...(args.organizationId !== undefined
        ? { organizationId: args.organizationId }
        : {}),
      claimedByType: args.claimedByType,
      claimedById: args.claimedById,
      createdAt: Date.now(),
    });
    return { fileId, claimId };
  });
}

async function seedDeletedMaterialId(
  ctx: Ctx,
  organizationId: Id<"organizations">,
): Promise<Id<"catalogMaterials">> {
  const materialId = await seedMaterial(ctx, organizationId, {
    name: "Deleted Material",
    cacheMilli: 0,
    movements: [],
  });
  await ctx.t.run((c) => c.db.delete("catalogMaterials", materialId));
  return materialId;
}

const ZERO_REPORT = {
  stockDrift: 0,
  stockRepaired: 0,
  stockUnresolved: 0,
  seatDrift: 0,
  seatsRepaired: 0,
  seatUnresolved: 0,
  paidDrift: 0,
  paidRepaired: 0,
  paidUnresolved: 0,
  orphanClaimsReleased: 0,
  claimsAdopted: 0,
  claimsDeduped: 0,
  claimsRecordsUpdated: 0,
  claimsLivenessUnknown: 0,
  truncated: false,
  truncatedScans: [],
  errors: [],
  auditsWritten: 0,
};

describe("periodic reconciliation", () => {
  test("clean data returns zero drift/repairs and no audits", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Reconcile Clean Org");
    const materialId = await seedMaterial(ctx, organizationId, {
      name: "Clean Material",
      cacheMilli: 800,
      movements: [1000, -200],
    });
    const occurrenceId = await seedOccurrence(ctx, organizationId, {
      registeredCount: 2,
      statuses: ["registered", "checkedIn", "waitlisted", "cancelled"],
    });
    const bookingId = await seedBooking(ctx, organizationId, {
      totalPaidCents: 800,
      payments: [
        { kind: "payment", amountCents: 1000, status: "recorded" },
        { kind: "refund", amountCents: 200, status: "recorded" },
        { kind: "payment", amountCents: 500, status: "unverified" },
        { kind: "payment", amountCents: 999, status: "void" },
      ],
    });
    const { fileId, claimId } = await seedClaim(ctx, {
      organizationId,
      uploaderId: ctx.harleyId,
      claimedByType: "catalogMaterial",
      claimedById: materialId,
    });

    const report = await runRecon(ctx, {
      organizationId,
      now: Date.now(),
      limit: 100,
    });
    expect(report).toMatchObject({
      ...ZERO_REPORT,
      organizationsChecked: 1,
      materialsChecked: 1,
      occurrencesChecked: 1,
      bookingsChecked: 1,
      claimsChecked: 1,
    });
    expect(await auditActions(ctx, organizationId)).toEqual([]);
    expect(
      (await getDoc(ctx, "catalogMaterials", materialId))?.currentStockMilli,
    ).toBe(800);
    expect(
      (await getDoc(ctx, "occurrences", occurrenceId))?.registeredCount,
    ).toBe(2);
    expect((await getDoc(ctx, "bookings", bookingId))?.totalPaidCents).toBe(
      800,
    );
    expect((await getDoc(ctx, "fileRecords", fileId))?.status).toBe("claimed");
    expect(await getDoc(ctx, "fileClaims", claimId)).not.toBeNull();
  });

  test("repairs stock, seats, paid, and orphan claims with audits and is idempotent", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Reconcile Repair Org");
    const materialId = await seedMaterial(ctx, organizationId, {
      name: "Drift Material",
      cacheMilli: 777,
      movements: [1000, -200],
    });
    const occurrenceId = await seedOccurrence(ctx, organizationId, {
      registeredCount: 9,
      statuses: ["registered", "confirmed", "cancelled", "waitlisted"],
    });
    const bookingId = await seedBooking(ctx, organizationId, {
      totalPaidCents: 0,
      payments: [
        { kind: "payment", amountCents: 1200, status: "recorded" },
        { kind: "refund", amountCents: 200, status: "recorded" },
        { kind: "payment", amountCents: 300, status: "unverified" },
      ],
    });
    const deletedMaterialId = await seedDeletedMaterialId(ctx, organizationId);
    const { fileId, claimId } = await seedClaim(ctx, {
      organizationId,
      uploaderId: ctx.harleyId,
      claimedByType: "catalogMaterial",
      claimedById: deletedMaterialId,
    });
    const now = Date.now();

    const first = await runRecon(ctx, {
      organizationId,
      now,
      fix: true,
      limit: 100,
    });
    expect(first).toMatchObject({
      ...ZERO_REPORT,
      organizationsChecked: 1,
      materialsChecked: 1,
      stockDrift: 1,
      stockRepaired: 1,
      occurrencesChecked: 1,
      seatDrift: 1,
      seatsRepaired: 1,
      bookingsChecked: 1,
      paidDrift: 1,
      paidRepaired: 1,
      claimsChecked: 1,
      orphanClaimsReleased: 1,
      claimsRecordsUpdated: 1,
      auditsWritten: 4,
    });

    expect(
      (await getDoc(ctx, "catalogMaterials", materialId))?.currentStockMilli,
    ).toBe(800);
    expect(
      (await getDoc(ctx, "occurrences", occurrenceId))?.registeredCount,
    ).toBe(2);
    expect((await getDoc(ctx, "bookings", bookingId))?.totalPaidCents).toBe(
      1000,
    );
    const file = await getDoc(ctx, "fileRecords", fileId);
    expect(file?.status).toBe("pending");
    expect(file?.claimedByType).toBeUndefined();
    expect(file?.claimedById).toBeUndefined();
    expect(await getDoc(ctx, "fileClaims", claimId)).toBeNull();

    const audits = await auditActions(ctx, organizationId);
    expect(audits.map((row) => row.action).sort()).toEqual(
      [
        "reconciliation.stockRepaired",
        "reconciliation.seatsRepaired",
        "reconciliation.paidRepaired",
        "reconciliation.claimsRepaired",
      ].sort(),
    );
    expect(
      audits.find((row) => row.action === "reconciliation.stockRepaired"),
    ).toMatchObject({
      targetType: "catalogMaterial",
      targetId: materialId,
      details: `actual=777 expected=800 at=${now}`,
    });
    expect(
      audits.find((row) => row.action === "reconciliation.seatsRepaired"),
    ).toMatchObject({
      targetType: "occurrence",
      targetId: occurrenceId,
      details: `actual=9 expected=2 at=${now}`,
    });
    expect(
      audits.find((row) => row.action === "reconciliation.paidRepaired"),
    ).toMatchObject({
      targetType: "booking",
      targetId: bookingId,
      details: `actual=0 expected=1000 at=${now}`,
    });
    expect(
      audits.find((row) => row.action === "reconciliation.claimsRepaired"),
    ).toMatchObject({ targetType: "fileClaims", targetId: organizationId });

    const second = await runRecon(ctx, {
      organizationId,
      now,
      fix: true,
      limit: 100,
    });
    expect(second).toMatchObject({
      ...ZERO_REPORT,
      organizationsChecked: 1,
      materialsChecked: 1,
      occurrencesChecked: 1,
      bookingsChecked: 1,
      claimsChecked: 0,
    });
    expect(await auditActions(ctx, organizationId)).toHaveLength(4);
  });

  test("dry-run, organization scoping, live claims, and archived org skipping", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Reconcile Scope A");
    const orgB = await insertOrg(ctx, "Reconcile Scope B");
    const archivedOrg = await insertOrg(ctx, "Reconcile Scope Archived");
    await ctx.t.run((c) =>
      c.db.patch("organizations", archivedOrg, { status: "archived" }),
    );

    const seedOrgDrift = async (
      orgId: Id<"organizations">,
      prefix: string,
      cacheMilli: number,
      movement: number,
      registeredCount: number,
      seatStatus: Doc<"registrations">["status"],
      totalPaidCents: number,
      paymentCents: number,
    ) => {
      const materialId = await seedMaterial(ctx, orgId, {
        name: `${prefix} Material`,
        cacheMilli,
        movements: [movement],
      });
      const occurrenceId = await seedOccurrence(ctx, orgId, {
        registeredCount,
        statuses: [seatStatus],
      });
      const bookingId = await seedBooking(ctx, orgId, {
        totalPaidCents,
        payments: [
          { kind: "payment", amountCents: paymentCents, status: "recorded" },
        ],
      });
      const deletedId = await seedDeletedMaterialId(ctx, orgId);
      const claim = await seedClaim(ctx, {
        organizationId: orgId,
        uploaderId: ctx.harleyId,
        claimedByType: "catalogMaterial",
        claimedById: deletedId,
      });
      return { materialId, occurrenceId, bookingId, claimId: claim.claimId };
    };

    const a = await seedOrgDrift(orgA, "A", 5, 100, 8, "registered", 1, 500);
    const b = await seedOrgDrift(orgB, "B", 7, 200, 4, "confirmed", 2, 700);
    const archivedMaterial = await seedMaterial(ctx, archivedOrg, {
      name: "Archived Material",
      cacheMilli: 9,
      movements: [300],
    });

    const expectState = async (
      s: {
        materialId: Id<"catalogMaterials">;
        occurrenceId: Id<"occurrences">;
        bookingId: Id<"bookings">;
        claimId: Id<"fileClaims">;
      },
      stock: number,
      seats: number,
      paid: number,
      claimExists: boolean,
    ) => {
      expect(
        (await getDoc(ctx, "catalogMaterials", s.materialId))
          ?.currentStockMilli,
      ).toBe(stock);
      expect(
        (await getDoc(ctx, "occurrences", s.occurrenceId))?.registeredCount,
      ).toBe(seats);
      expect((await getDoc(ctx, "bookings", s.bookingId))?.totalPaidCents).toBe(
        paid,
      );
      if (claimExists) {
        expect(await getDoc(ctx, "fileClaims", s.claimId)).not.toBeNull();
      } else {
        expect(await getDoc(ctx, "fileClaims", s.claimId)).toBeNull();
      }
    };

    expect(
      await runRecon(ctx, { organizationId: orgA, fix: false, limit: 100 }),
    ).toMatchObject({
      organizationsChecked: 1,
      materialsChecked: 1,
      stockDrift: 1,
      stockRepaired: 0,
      occurrencesChecked: 1,
      seatDrift: 1,
      seatsRepaired: 0,
      bookingsChecked: 1,
      paidDrift: 1,
      paidRepaired: 0,
      claimsChecked: 1,
      orphanClaimsReleased: 0,
      orphanClaimsDetected: 1,
      claimsDrift: 2,
      auditsWritten: 0,
      hasMore: false,
    });
    await expectState(a, 5, 8, 1, true);
    expect(await allAuditRows(ctx)).toEqual([]);

    expect(
      await runRecon(ctx, { organizationId: orgA, fix: true, limit: 100 }),
    ).toMatchObject({
      organizationsChecked: 1,
      materialsChecked: 1,
      stockDrift: 1,
      stockRepaired: 1,
      occurrencesChecked: 1,
      seatDrift: 1,
      seatsRepaired: 1,
      bookingsChecked: 1,
      paidDrift: 1,
      paidRepaired: 1,
      claimsChecked: 1,
      orphanClaimsReleased: 1,
      truncated: false,
    });
    await expectState(a, 100, 1, 500, false);
    await expectState(b, 7, 4, 2, true);
    expect(await auditActions(ctx, orgB)).toEqual([]);
    expect(await auditActions(ctx, archivedOrg)).toEqual([]);
    expect(await auditActions(ctx, orgA)).toHaveLength(4);

    expect(await runRecon(ctx, { fix: true, limit: 100 })).toMatchObject({
      organizationsChecked: 2,
      materialsChecked: 2,
      stockDrift: 1,
      stockRepaired: 1,
      occurrencesChecked: 2,
      seatDrift: 1,
      seatsRepaired: 1,
      bookingsChecked: 2,
      paidDrift: 1,
      paidRepaired: 1,
      claimsChecked: 1,
      orphanClaimsReleased: 1,
      truncated: false,
    });
    await expectState(b, 200, 1, 700, false);
    expect(
      (await getDoc(ctx, "catalogMaterials", archivedMaterial))
        ?.currentStockMilli,
    ).toBe(9);
    expect(await auditActions(ctx, orgB)).toHaveLength(4);
    expect(await auditActions(ctx, archivedOrg)).toEqual([]);
  });

  test("negative/corrupt ledgers are reported unresolved without patching and invalid arguments fail closed", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Reconcile Corrupt Org");
    const negativeMaterial = await seedMaterial(ctx, organizationId, {
      name: "Negative Material",
      cacheMilli: 100,
      movements: [100, -500],
    });
    const unsafeMaterial = await seedMaterial(ctx, organizationId, {
      name: "Unsafe Material",
      cacheMilli: 50,
      movements: [1.5],
    });
    const negativeBooking = await seedBooking(ctx, organizationId, {
      totalPaidCents: 50,
      payments: [
        { kind: "payment", amountCents: 100, status: "recorded" },
        { kind: "refund", amountCents: 200, status: "recorded" },
      ],
    });
    const unsafeBooking = await seedBooking(ctx, organizationId, {
      totalPaidCents: 10,
      payments: [
        {
          kind: "payment",
          amountCents: Number.MAX_SAFE_INTEGER,
          status: "recorded",
        },
        { kind: "payment", amountCents: 10, status: "recorded" },
      ],
    });

    const report = await runRecon(ctx, {
      organizationId,
      now: Date.now(),
      fix: true,
      limit: 100,
    });
    expect(report).toMatchObject({
      organizationsChecked: 1,
      materialsChecked: 2,
      stockDrift: 2,
      stockRepaired: 0,
      stockUnresolved: 2,
      occurrencesChecked: 0,
      seatDrift: 0,
      seatsRepaired: 0,
      bookingsChecked: 2,
      paidDrift: 2,
      paidRepaired: 0,
      paidUnresolved: 2,
      truncated: false,
      auditsWritten: 4,
    });
    expect(report.errors.length).toBeGreaterThanOrEqual(4);
    expect(
      (await getDoc(ctx, "catalogMaterials", negativeMaterial))
        ?.currentStockMilli,
    ).toBe(100);
    expect(
      (await getDoc(ctx, "catalogMaterials", unsafeMaterial))
        ?.currentStockMilli,
    ).toBe(50);
    expect(
      (await getDoc(ctx, "bookings", negativeBooking))?.totalPaidCents,
    ).toBe(50);
    expect((await getDoc(ctx, "bookings", unsafeBooking))?.totalPaidCents).toBe(
      10,
    );

    const audits = await auditActions(ctx, organizationId);
    expect(
      audits.filter((row) => row.action === "reconciliation.stockUnresolved"),
    ).toHaveLength(2);
    expect(
      audits.filter((row) => row.action === "reconciliation.paidUnresolved"),
    ).toHaveLength(2);
    expect(
      audits.every((row) => row.action.startsWith("reconciliation.")),
    ).toBe(true);

    for (const limit of [
      0,
      -1,
      1.5,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      501,
    ]) {
      await expect(
        ctx.t.run((c) =>
          runReconciliationService(c, { organizationId, limit, fix: false }),
        ),
      ).rejects.toThrow(/limit must be an integer/);
    }
    for (const now of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      await expect(
        ctx.t.run((c) =>
          runReconciliationService(c, { organizationId, now, fix: false }),
        ),
      ).rejects.toThrow(/now must be/);
    }
  });

  test("scan limits truncate with flags and never exceed the cap", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Reconcile Cap A");
    const orgB = await insertOrg(ctx, "Reconcile Cap B");
    const materialA1 = await seedMaterial(ctx, orgA, {
      name: "Cap A1",
      cacheMilli: 1,
      movements: [10],
    });
    const materialA2 = await seedMaterial(ctx, orgA, {
      name: "Cap A2",
      cacheMilli: 2,
      movements: [20],
    });
    const materialB = await seedMaterial(ctx, orgB, {
      name: "Cap B",
      cacheMilli: 3,
      movements: [30],
    });

    const scoped = await runRecon(ctx, {
      organizationId: orgA,
      fix: true,
      limit: 1,
    });
    expect(scoped).toMatchObject({
      organizationsChecked: 1,
      materialsChecked: 1,
      stockDrift: 1,
      stockRepaired: 1,
      truncated: true,
      auditsWritten: 2,
    });
    expect(scoped.truncatedScans).toContain("materials");
    const aStates = await getDocs(ctx, "catalogMaterials", [
      materialA1,
      materialA2,
    ]);
    expect(
      aStates.filter(
        (m) => m?.currentStockMilli === 10 || m?.currentStockMilli === 20,
      ),
    ).toHaveLength(1);
    expect(
      aStates.filter(
        (m) => m?.currentStockMilli === 1 || m?.currentStockMilli === 2,
      ),
    ).toHaveLength(1);

    const global = await runRecon(ctx, { fix: true, limit: 1 });
    expect(global).toMatchObject({
      organizationsChecked: 1,
      materialsChecked: 1,
      truncated: true,
    });
    expect(global.truncatedScans).toContain("organizations");
    const afterGlobal = await getDocs(ctx, "catalogMaterials", [
      materialA1,
      materialA2,
      materialB,
    ]);
    expect(
      afterGlobal.filter(
        (m) =>
          m?.currentStockMilli === 10 ||
          m?.currentStockMilli === 20 ||
          m?.currentStockMilli === 30,
      ).length,
    ).toBeLessThanOrEqual(2);
    expect(
      afterGlobal.some(
        (m) => m?.currentStockMilli === 1 || m?.currentStockMilli === 2,
      ),
    ).toBe(true);
    expect(afterGlobal.every((m) => m !== null)).toBe(true);
    expect(
      (await allAuditRows(ctx)).some(
        (row) => row.action === "reconciliation.truncated",
      ),
    ).toBe(true);
  });

  test("cursor chunks scan disjoint material pages and repair records beyond the first limit", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Reconcile Cursor Materials");
    const matIds = await Promise.all([
      seedMaterial(ctx, organizationId, {
        name: "Cursor Material A",
        cacheMilli: 1,
        movements: [10],
      }),
      seedMaterial(ctx, organizationId, {
        name: "Cursor Material B",
        cacheMilli: 2,
        movements: [20],
      }),
      seedMaterial(ctx, organizationId, {
        name: "Cursor Material C",
        cacheMilli: 3,
        movements: [30],
      }),
    ]);
    const now = Date.now();
    const readRepaired = async () =>
      (await getDocs(ctx, "catalogMaterials", matIds))
        .filter(
          (doc): doc is Doc<"catalogMaterials"> =>
            doc !== null &&
            (doc.currentStockMilli === 10 ||
              doc.currentStockMilli === 20 ||
              doc.currentStockMilli === 30),
        )
        .map((doc) => doc._id)
        .sort();

    let cursor: ReconciliationCursor | undefined;
    let prevRepaired: Array<Id<"catalogMaterials">> = [];
    for (const [step, hasMore] of [
      [1, true],
      [2, true],
      [3, false],
    ] as const) {
      const res = await runRecon(ctx, {
        organizationId,
        now,
        fix: true,
        limit: 1,
        ...(cursor ? { cursor } : {}),
      });
      expect(res).toMatchObject({
        ...(step === 1 ? { organizationsChecked: 1 } : {}),
        materialsChecked: 1,
        stockDrift: 1,
        stockRepaired: 1,
        truncated: hasMore,
        hasMore,
      });
      if (hasMore) expect(res.nextCursor).toBeDefined();
      else expect(res.nextCursor).toBeUndefined();
      const repaired = await readRepaired();
      expect(repaired).toHaveLength(step);
      expect(new Set(repaired).size).toBe(step);
      expect(prevRepaired.every((id) => repaired.includes(id))).toBe(true);
      prevRepaired = repaired;
      cursor = res.nextCursor;
    }
    expect(
      (await getDocs(ctx, "catalogMaterials", matIds)).map(
        (doc) => doc?.currentStockMilli,
      ),
    ).toEqual([10, 20, 30]);
  });

  test("fix runs schedule cursor continuation for remaining pages", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Reconcile Scheduled Cursor");
    const matIds = await Promise.all([
      seedMaterial(ctx, organizationId, {
        name: "Scheduled Material A",
        cacheMilli: 1,
        movements: [10],
      }),
      seedMaterial(ctx, organizationId, {
        name: "Scheduled Material B",
        cacheMilli: 2,
        movements: [20],
      }),
    ]);

    expect(
      await runRecon(ctx, {
        organizationId,
        now: Date.now(),
        fix: true,
        limit: 1,
      }),
    ).toMatchObject({
      materialsChecked: 1,
      stockRepaired: 1,
      truncated: true,
      hasMore: true,
    });
    await flushScheduledFunctions(ctx.t);
    expect(
      (await getDocs(ctx, "catalogMaterials", matIds)).map(
        (doc) => doc?.currentStockMilli,
      ),
    ).toEqual([10, 20]);
  });

  test("occurrence and booking cursor chunks repair pages beyond the first limit including multi-page payments", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Reconcile Cursor Bookings");
    const occIds = await Promise.all([
      seedOccurrence(ctx, organizationId, {
        registeredCount: 5,
        statuses: ["registered"],
      }),
      seedOccurrence(ctx, organizationId, {
        registeredCount: 7,
        statuses: ["registered"],
      }),
    ]);
    const bookingIds = await Promise.all([
      seedBooking(ctx, organizationId, {
        totalPaidCents: 0,
        payments: [
          { kind: "payment", amountCents: 400, status: "recorded" },
          { kind: "payment", amountCents: 600, status: "recorded" },
        ],
      }),
      seedBooking(ctx, organizationId, {
        totalPaidCents: 0,
        payments: [
          { kind: "payment", amountCents: 200, status: "recorded" },
          { kind: "payment", amountCents: 300, status: "recorded" },
        ],
      }),
    ]);
    const now = Date.now();

    const first = await runRecon(ctx, {
      organizationId,
      now,
      fix: true,
      limit: 1,
    });
    expect(first).toMatchObject({
      occurrencesChecked: 1,
      seatDrift: 1,
      seatsRepaired: 1,
      bookingsChecked: 0,
      truncated: true,
      hasMore: true,
    });
    expect(first.nextCursor).toBeDefined();
    expect(
      (await getDocs(ctx, "occurrences", occIds)).filter(
        (o) => o?.registeredCount === 1,
      ),
    ).toHaveLength(1);

    const second = await runRecon(ctx, {
      organizationId,
      now,
      fix: true,
      limit: 1,
      cursor: first.nextCursor,
    });
    expect(second).toMatchObject({
      occurrencesChecked: 1,
      seatDrift: 1,
      seatsRepaired: 1,
      bookingsChecked: 1,
      paidDrift: 1,
      paidRepaired: 1,
      truncated: true,
      hasMore: true,
    });
    expect(
      (await getDocs(ctx, "occurrences", occIds)).every(
        (o) => o?.registeredCount === 1,
      ),
    ).toBe(true);
    expect(
      (await getDocs(ctx, "bookings", bookingIds)).filter(
        (b) => b?.totalPaidCents === 1000 || b?.totalPaidCents === 500,
      ),
    ).toHaveLength(1);

    const third = await runRecon(ctx, {
      organizationId,
      now,
      fix: true,
      limit: 1,
      cursor: second.nextCursor,
    });
    expect(third).toMatchObject({
      bookingsChecked: 1,
      paidDrift: 1,
      paidRepaired: 1,
      truncated: false,
      hasMore: false,
    });
    expect(
      (await getDocs(ctx, "bookings", bookingIds))
        .map((b) => b?.totalPaidCents)
        .sort((a, b) => (a ?? 0) - (b ?? 0)),
    ).toEqual([500, 1000]);
  });

  test("claims dry-run and fix paginate beyond the first limit and report drift without writes", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Reconcile Cursor Claims");
    const claims = await Promise.all([
      seedClaim(ctx, {
        organizationId,
        uploaderId: ctx.harleyId,
        claimedByType: "catalogMaterial",
        claimedById: "missing-material-1",
      }),
      seedClaim(ctx, {
        organizationId,
        uploaderId: ctx.harleyId,
        claimedByType: "catalogMaterial",
        claimedById: "missing-material-2",
      }),
    ]);
    await ctx.t.run(async (c) => {
      for (const claim of claims)
        await c.db.delete("fileRecords", claim.fileId);
    });
    const now = Date.now();

    const runClaimPair = async (fix: boolean) => {
      const base = {
        claimsChecked: 1,
        orphanClaimsDetected: 1,
        orphanClaimsReleased: fix ? 1 : 0,
        claimsDrift: 1,
        ...(fix ? {} : { claimsRecordsUpdated: 0, auditsWritten: 0 }),
      };
      const p1 = await runRecon(ctx, { organizationId, now, fix, limit: 1 });
      expect(p1).toMatchObject({ ...base, truncated: true, hasMore: true });
      expect(p1.nextCursor).toBeDefined();
      const p2 = await runRecon(ctx, {
        organizationId,
        now,
        fix,
        limit: 1,
        cursor: p1.nextCursor,
      });
      expect(p2).toMatchObject({ ...base, truncated: false, hasMore: false });
    };

    await runClaimPair(false);
    for (const c of claims) {
      expect(await getDoc(ctx, "fileClaims", c.claimId)).not.toBeNull();
    }
    await runClaimPair(true);
    for (const c of claims) {
      expect(await getDoc(ctx, "fileClaims", c.claimId)).toBeNull();
    }
  });

  test("org-scoped claims reconciliation preserves other orgs, treats tombstoned profiles dead, and counts each claim once", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Reconcile Claims Scope A");
    const orgB = await insertOrg(ctx, "Reconcile Claims Scope B");
    const tombstonedId = await ctx.t.run((c) =>
      c.db.insert("userProfile", {
        userId: "reconciliation-tombstoned-user",
        email: "tombstoned@example.com",
        name: "Tombstoned User",
        privileges: [],
        accountStatus: "suspended",
        accountDeletedAt: Date.now(),
      }),
    );

    const claimA = await seedClaim(ctx, {
      organizationId: orgA,
      uploaderId: ctx.harleyId,
      claimedByType: "userProfile",
      claimedById: tombstonedId,
    });
    const claimB = await seedClaim(ctx, {
      organizationId: orgB,
      uploaderId: ctx.harleyId,
      claimedByType: "userProfile",
      claimedById: tombstonedId,
    });
    const duplicateClaimB = await ctx.t.run((c) =>
      c.db.insert("fileClaims", {
        fileId: claimB.fileId,
        organizationId: orgB,
        claimedByType: "userProfile",
        claimedById: tombstonedId,
        createdAt: 1,
      }),
    );
    const now = Date.now();

    expect(
      await runRecon(ctx, { organizationId: orgA, now, fix: true, limit: 100 }),
    ).toMatchObject({
      claimsChecked: 1,
      orphanClaimsDetected: 1,
      orphanClaimsReleased: 1,
      claimsDrift: 2,
      claimsRecordsUpdated: 1,
      auditsWritten: 1,
      truncated: false,
      hasMore: false,
    });
    expect(await getDoc(ctx, "fileClaims", claimA.claimId)).toBeNull();
    expect(await getDoc(ctx, "fileRecords", claimA.fileId)).toMatchObject({
      status: "pending",
    });
    expect(await getDoc(ctx, "fileClaims", claimB.claimId)).not.toBeNull();
    expect(await getDoc(ctx, "fileClaims", duplicateClaimB)).not.toBeNull();
    expect(await getDoc(ctx, "fileRecords", claimB.fileId)).toMatchObject({
      status: "claimed",
      claimedByType: "userProfile",
      claimedById: tombstonedId,
    });
    expect(await auditActions(ctx, orgB)).toEqual([]);

    expect(await runRecon(ctx, { now, fix: true, limit: 100 })).toMatchObject({
      claimsChecked: 2,
      orphanClaimsDetected: 1,
      orphanClaimsReleased: 1,
      claimsDeduped: 1,
      claimsDrift: 3,
      claimsRecordsUpdated: 1,
      truncated: false,
      hasMore: false,
    });
    expect(await getDoc(ctx, "fileClaims", claimB.claimId)).toBeNull();
    expect(await getDoc(ctx, "fileClaims", duplicateClaimB)).toBeNull();
    expect(await getDoc(ctx, "fileRecords", claimB.fileId)).toMatchObject({
      status: "pending",
    });
    expect(
      (await auditActions(ctx, orgB)).some(
        (row) =>
          row.action === "reconciliation.claimsRepaired" &&
          row.targetId === orgB &&
          row.details?.includes("removedDead=1"),
      ),
    ).toBe(true);
  });

  test("global runs paginate organizations and global claims across cursor chunks", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Reconcile Global Cursor A");
    const orgB = await insertOrg(ctx, "Reconcile Global Cursor B");
    const claimA = await seedClaim(ctx, {
      organizationId: orgA,
      uploaderId: ctx.harleyId,
      claimedByType: "catalogMaterial",
      claimedById: "global-missing-a",
    });
    const claimB = await seedClaim(ctx, {
      organizationId: orgB,
      uploaderId: ctx.harleyId,
      claimedByType: "catalogMaterial",
      claimedById: "global-missing-b",
    });
    await ctx.t.run(async (c) => {
      await c.db.delete("fileRecords", claimA.fileId);
      await c.db.delete("fileRecords", claimB.fileId);
    });
    const now = Date.now();

    const orgChunk = await runRecon(ctx, { now, fix: true, limit: 1 });
    expect(orgChunk).toMatchObject({
      organizationsChecked: 1,
      claimsChecked: 0,
      truncated: true,
      hasMore: true,
    });
    expect(orgChunk.truncatedScans).toContain("organizations");
    expect(orgChunk.nextCursor).toBeDefined();

    const claimChunk1 = await runRecon(ctx, {
      now,
      fix: true,
      limit: 1,
      cursor: orgChunk.nextCursor,
    });
    expect(claimChunk1).toMatchObject({
      organizationsChecked: 1,
      claimsChecked: 1,
      orphanClaimsDetected: 1,
      orphanClaimsReleased: 1,
      truncated: true,
      hasMore: true,
    });
    expect(claimChunk1.nextCursor).toBeDefined();

    const claimChunk2 = await runRecon(ctx, {
      now,
      fix: true,
      limit: 1,
      cursor: claimChunk1.nextCursor,
    });
    expect(claimChunk2).toMatchObject({
      claimsChecked: 1,
      orphanClaimsDetected: 1,
      orphanClaimsReleased: 1,
      truncated: false,
      hasMore: false,
    });
    expect(
      await getDocs(ctx, "fileClaims", [claimA.claimId, claimB.claimId]),
    ).toEqual([null, null]);
  });

  test("limit 500 caps nested material/occurrence pages and schedules cursor continuation", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(
      ctx,
      "Reconcile Bounded Nested Pages",
    );
    const { materialIds, occurrenceIds } = await ctx.t.run(async (c) => {
      const matIds: Array<Id<"catalogMaterials">> = [];
      for (let i = 0; i < 55; i += 1) {
        const materialId = await c.db.insert("catalogMaterials", {
          organizationId,
          name: `Bounded Material ${i}`,
          category: "Filament",
          unit: "g",
          currentStockMilli: 0,
        });
        for (let m = 0; m < 3; m += 1) {
          await c.db.insert("stockMovements", {
            organizationId,
            materialId,
            deltaMilli: 10,
            reason: "adjustment",
          });
        }
        matIds.push(materialId);
      }
      const { occurrenceIds: occIds } = await seedOccBatch(c, {
        organizationId,
        participantProfileId: ctx.harleyId,
        name: "Bounded Nested Event",
        slug: "bounded-nested-event",
        capacity: 100,
        count: 55,
        registeredCount: 0,
        statuses: ["registered", "confirmed"],
      });
      return { materialIds: matIds, occurrenceIds: occIds };
    });

    const first = await runRecon(ctx, {
      organizationId,
      fix: true,
      limit: 500,
      now: Date.now(),
    });
    expect(first).toMatchObject({
      organizationsChecked: 1,
      materialsChecked: MAX_RECONCILIATION_MATERIAL_PAGE_SIZE,
      occurrencesChecked: 0,
      truncated: true,
      hasMore: true,
    });
    expect(first.truncatedScans).toContain("materials");
    expect(first.nextCursor).toBeDefined();

    await flushScheduledFunctions(ctx.t);
    expect(
      (await getDocs(ctx, "catalogMaterials", materialIds)).every(
        (row) => row?.currentStockMilli === 30,
      ),
    ).toBe(true);
    expect(
      (await getDocs(ctx, "occurrences", occurrenceIds)).every(
        (row) => row?.registeredCount === 2,
      ),
    ).toBe(true);
  });

  test("limit 500 stops at the nested read budget preserving queued work for continuation", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Reconcile Nested Read Budget");
    const { occurrenceIds } = await ctx.t.run((c) =>
      seedOccBatch(c, {
        organizationId,
        participantProfileId: ctx.harleyId,
        name: "Read Budget Event",
        slug: "read-budget-event",
        capacity: 3000,
        count: 6,
        registeredCount: 0,
        statuses: Array.from({ length: 2000 }, () => "registered" as const),
      }),
    );

    const first = await runRecon(ctx, {
      organizationId,
      fix: true,
      limit: 500,
      now: Date.now(),
    });
    expect(first).toMatchObject({
      organizationsChecked: 1,
      materialsChecked: 0,
      truncated: true,
      hasMore: true,
    });
    expect(first.occurrencesChecked).toBeGreaterThan(0);
    expect(first.occurrencesChecked).toBeLessThan(occurrenceIds.length);
    expect(first.seatDrift).toBe(first.occurrencesChecked);
    expect(first.seatsRepaired).toBe(first.occurrencesChecked);
    expect(first.truncatedScans).toContain("workBudget");
    expect(first.truncatedScans).not.toContain("occurrences");
    expect(first.nextCursor).toBeDefined();

    expect(
      (await getDocs(ctx, "occurrences", occurrenceIds)).filter(
        (row) => row?.registeredCount === 2000,
      ),
    ).toHaveLength(first.occurrencesChecked);

    await flushScheduledFunctions(ctx.t);
    expect(
      (await getDocs(ctx, "occurrences", occurrenceIds)).every(
        (row) => row?.registeredCount === 2000,
      ),
    ).toBe(true);
  }, 60_000);

  test("multi-chunk booking reconciliation does not clobber live confirmPayment updates between chunks", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Reconcile Live Confirm Org");
    const bookingId = await insertBooking(ctx, {
      organizationId,
      participantProfileId: ctx.harleyId,
      title: "Live Confirm Booking",
      description: "fixture",
      status: "completed",
      totalCents: 100_000,
      totalPaidCents: 2_000,
    });
    const unverifiedPaymentId = await ctx.t.run(async (c) => {
      const addPay = (
        ref: string,
        amountCents: number,
        status: Doc<"payments">["status"],
      ) =>
        c.db.insert("payments", {
          organizationId,
          bookingId,
          kind: "payment",
          amountCents,
          mode: "cash",
          reference: `live-confirm-${bookingId}-${ref}`,
          status,
          proofFileIds: [],
          recordedBy: ctx.harleyId,
        });
      const p1 = await addPay("p1", 10_000, "unverified");
      await addPay("p2", 1_000, "recorded");
      await addPay("p3", 1_000, "recorded");
      for (let i = 0; i < 60; i += 1) {
        await addPay(`void-${i}`, 100, "void");
      }
      return p1;
    });

    const chunk1 = await runRecon(ctx, {
      organizationId,
      fix: false,
      limit: 2,
      now: Date.now(),
    });
    expect(chunk1.hasMore).toBe(true);
    expect(chunk1.nextCursor?.paymentBookingId).toBe(bookingId);
    expect(chunk1.nextCursor?.paymentCursor).toBeDefined();

    await ctx.t.run(async (c) => {
      await c.db.patch("payments", unverifiedPaymentId, { status: "recorded" });
      await c.db.patch("bookings", bookingId, { totalPaidCents: 12_000 });
    });

    let cursor = chunk1.nextCursor;
    for (let step = 0; step < 5 && cursor; step += 1) {
      const res = await runRecon(ctx, {
        organizationId,
        fix: true,
        limit: 20,
        now: Date.now(),
        cursor,
      });
      cursor = res.nextCursor;
    }
    expect((await getDoc(ctx, "bookings", bookingId))?.totalPaidCents).toBe(
      12_000,
    );
  });

  test("global claims repairs attribute full per-org buckets with recordsUpdated details", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Reconcile Bucket Org A");
    const orgB = await insertOrg(ctx, "Reconcile Bucket Org B");
    const orphanClaim = await seedClaim(ctx, {
      organizationId: orgA,
      uploaderId: ctx.harleyId,
      claimedByType: "catalogMaterial",
      claimedById: "missing-material-bucket",
    });
    await ctx.t.run((c) => c.db.delete("fileRecords", orphanClaim.fileId));

    const storageB1 = await storeBlob(ctx);
    const storageB2 = await storeBlob(ctx);
    const { pendingFileId, legacyFileId } = await ctx.t.run(async (c) => {
      const pendingFileId = await c.db.insert("fileRecords", {
        organizationId: orgB,
        storageId: storageB1,
        originalName: "pending-projection.png",
        mimeType: "image/png",
        status: "pending",
        moderationStatus: "clean",
        uploadedBy: ctx.harleyId,
      });
      for (const createdAt of [100, 200]) {
        await c.db.insert("fileClaims", {
          fileId: pendingFileId,
          organizationId: orgB,
          claimedByType: "userProfile",
          claimedById: String(ctx.harleyId),
          createdAt,
        });
      }
      const legacyFileId = await c.db.insert("fileRecords", {
        organizationId: orgB,
        storageId: storageB2,
        originalName: "legacy-adopt.png",
        mimeType: "image/png",
        status: "claimed",
        moderationStatus: "clean",
        uploadedBy: ctx.harleyId,
        claimedByType: "userProfile",
        claimedById: String(ctx.harleyId),
      });
      return { pendingFileId, legacyFileId };
    });

    expect(
      await runRecon(ctx, { fix: true, limit: 100, now: Date.now() }),
    ).toMatchObject({
      hasMore: false,
      truncated: false,
      claimsAdopted: 1,
      claimsDeduped: 1,
      orphanClaimsReleased: 1,
      claimsRecordsUpdated: 1,
    });

    const auditA = (await auditActions(ctx, orgA)).find(
      (row) => row.action === "reconciliation.claimsRepaired",
    );
    expect(auditA).toMatchObject({
      organizationId: orgA,
      targetType: "fileClaims",
      targetId: orgA,
    });
    expect(auditA?.details).toContain("removedOrphaned=1");
    expect(auditA?.details).toContain("recordsUpdated=0");
    expect(auditA?.details).toContain("adopted=0");

    const auditB = (await auditActions(ctx, orgB)).find(
      (row) => row.action === "reconciliation.claimsRepaired",
    );
    expect(auditB).toMatchObject({
      organizationId: orgB,
      targetType: "fileClaims",
      targetId: orgB,
    });
    expect(auditB?.details).toContain("adopted=1");
    expect(auditB?.details).toContain("deduped=1");
    expect(auditB?.details).toContain("recordsUpdated=1");
    expect(auditB?.details).toContain("livenessUnknown=0");
    expect(
      (await allAuditRows(ctx)).filter(
        (row) =>
          row.action === "reconciliation.claimsRepaired" &&
          row.targetId === "global",
      ),
    ).toEqual([]);

    expect(await getDoc(ctx, "fileRecords", pendingFileId)).toMatchObject({
      status: "claimed",
      claimedByType: "userProfile",
      claimedById: String(ctx.harleyId),
    });
    expect(
      await ctx.t.run((c) =>
        c.db
          .query("fileClaims")
          .withIndex("by_file", (q) => q.eq("fileId", legacyFileId))
          .collect(),
      ),
    ).toHaveLength(1);
  });

  test("all 6 crons avoid minute 0, use hourly recovery sweep instead of sub-hourly pollers, and wire expected internal targets", async () => {
    const { default: crons } = await import("../convex/crons");
    expect(crons.isCrons).toBe(true);
    const jobs = crons.crons;
    expect(Object.keys(jobs).sort()).toEqual(
      [
        "recover due async queues",
        "gateway purge orphaned files",
        "purge expired moderation tasks",
        "purge expired comms presence",
        "reconcile notification provider statuses",
        "reconcile ledger and caches",
      ].sort(),
    );
    for (const [name, job] of Object.entries(jobs)) {
      expect(job.schedule.type, name).toBeOneOf(["daily", "interval"]);
      if (job.schedule.type === "daily") {
        expect(job.schedule.minuteUTC, name).toBeTypeOf("number");
        expect(job.schedule.minuteUTC, name).toBeGreaterThan(0);
        expect(job.schedule.minuteUTC, name).toBeLessThanOrEqual(59);
        expect(job.schedule.hourUTC, name).toBeGreaterThanOrEqual(0);
        expect(job.schedule.hourUTC, name).toBeLessThanOrEqual(23);
      }
      if (job.schedule.type === "interval") {
        const minutes =
          "minutes" in job.schedule
            ? job.schedule.minutes
            : "hours" in job.schedule
              ? job.schedule.hours * 60
              : 0;
        expect(minutes, name).toBeGreaterThanOrEqual(60);
      }
    }
    for (const [key, match] of [
      [
        "recover due async queues",
        {
          name: "reconciliation:sweepDueQueues",
          schedule: { type: "interval", minutes: 60 },
        },
      ],
      [
        "gateway purge orphaned files",
        {
          name: "filesGateway/files:purgeOrphanedFiles",
          schedule: { type: "daily", hourUTC: 3, minuteUTC: 5 },
        },
      ],
      [
        "purge expired moderation tasks",
        {
          name: "content/moderationQueue:purgeModerationTasks",
          args: [{ maxAgeMs: 2_592_000_000, limit: 200 }],
          schedule: { type: "daily", hourUTC: 4, minuteUTC: 15 },
        },
      ],
      [
        "purge expired comms presence",
        {
          name: "comms/presence:purgeExpiredPresence",
          args: [{ limit: 500 }],
          schedule: { type: "daily", hourUTC: 4, minuteUTC: 35 },
        },
      ],
      [
        "reconcile notification provider statuses",
        {
          name: "notify/queue:reconcileProviderStatuses",
          args: [{ limit: 100 }],
          schedule: { type: "daily", hourUTC: 5, minuteUTC: 5 },
        },
      ],
      [
        "reconcile ledger and caches",
        {
          name: "reconciliation:runReconciliation",
          args: [{ fix: true }],
          schedule: { type: "daily", hourUTC: 4, minuteUTC: 45 },
        },
      ],
    ] as const) {
      expect(jobs[key]).toMatchObject(match);
    }
  });

  test("sweepDueQueues schedules nothing when idle and only wakes queues with overdue work", async () => {
    const ctx = await setupUsers();
    const orgId = await insertOrg(ctx, "Sweep Due Queues Org");
    const now = Date.now();

    expect(
      await ctx.t.mutation(internal.reconciliation.sweepDueQueues, { now }),
    ).toEqual({
      outbox: false,
      notifications: false,
      reminders: false,
      webhooks: false,
      moderation: false,
    });

    await ctx.t.run((c) =>
      c.db.insert("domainEvents", {
        organizationId: orgId,
        aggregateType: "booking",
        aggregateId: "due-agg",
        eventType: "booking.updated",
        payload: "{}",
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
        sequence: 1,
        lane: "effect",
      }),
    );

    expect(
      await ctx.t.mutation(internal.reconciliation.sweepDueQueues, { now }),
    ).toEqual({
      outbox: true,
      notifications: false,
      reminders: false,
      webhooks: false,
      moderation: false,
    });
  });

  test("recordDomainEventFailure ignores missing/consumed rows and countDueDomainEvents validates now", async () => {
    const ctx = await setupUsers();
    const orgId = await insertOrg(ctx, "Outbox Helpers Lab");

    for (const now of [1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(
        ctx.t.query(internal.bookings.outbox.countDueDomainEvents, { now }),
      ).rejects.toThrow(/now must be an epoch-ms safe integer/);
    }

    const { deletedId, consumedId, activeId } = await ctx.t.run(async (c) => {
      const insertEv = (
        aggregateId: string,
        consumedAt: number,
        attempts: number,
      ) =>
        c.db.insert("domainEvents", {
          organizationId: orgId,
          aggregateType: "booking",
          aggregateId,
          eventType: "booking.updated",
          payload: "{}",
          consumedAt,
          attempts,
          nextAttemptAt: 0,
        });
      const deletedId = await insertEv("deleted-agg", 0, 0);
      await c.db.delete("domainEvents", deletedId);
      return {
        deletedId,
        consumedId: await insertEv("consumed-agg", Date.now(), 2),
        activeId: await insertEv("active-agg", 0, 0),
      };
    });

    expect(
      await ctx.t.mutation(internal.bookings.outbox.recordDomainEventFailure, {
        eventId: deletedId,
        error: "missing",
        now: Date.now(),
      }),
    ).toEqual({ recorded: false, attempts: 0, deadLettered: false });

    expect(
      await ctx.t.mutation(internal.bookings.outbox.recordDomainEventFailure, {
        eventId: consumedId,
        error: "ignored",
        now: Date.now(),
      }),
    ).toEqual({ recorded: false, attempts: 2, deadLettered: false });

    await expect(
      ctx.t.mutation(internal.bookings.outbox.recordDomainEventFailure, {
        eventId: activeId,
        error: "bad-now",
        now: 1.5,
      }),
    ).rejects.toThrow(/now must be an epoch-ms safe integer/);
  });

  test("outbox dead-letter projection preserves marker/legacy predicate and bounded scan semantics", async () => {
    for (const [input, expected] of [
      [{ deadLetteredAt: 123, consumedAt: 0, attempts: 0 }, false],
      [{ deadLetteredAt: 123, consumedAt: 100, attempts: 0 }, true],
      [{ consumedAt: 100, attempts: 5, lastError: "attempts exhausted" }, true],
      [{ consumedAt: 100, attempts: 5 }, false],
      [{ consumedAt: 0, attempts: 5, lastError: "still retrying" }, false],
    ] as const) {
      expect(isDeadLetteredDomainEvent(input)).toBe(expected);
    }

    const ctx = await setupUsers();
    const now = Date.now();
    const organizationId = await insertOrg(
      ctx,
      "Inbox Outbox Projection Org",
      "inbox-outbox-projection-org",
    );
    const { deadId, legacyDeadId } = await ctx.t.run(async (c) => {
      const insertEvent = (args: {
        eventType: string;
        consumedAt: number;
        attempts: number;
        lastError?: string;
        deadLetteredAt?: number;
      }) =>
        c.db.insert("domainEvents", {
          organizationId,
          aggregateType: "booking",
          aggregateId: args.eventType,
          eventType: args.eventType,
          payload: '{"secret":"must-not-leak"}',
          consumedAt: args.consumedAt,
          attempts: args.attempts,
          ...(args.lastError !== undefined
            ? { lastError: args.lastError }
            : {}),
          ...(args.deadLetteredAt !== undefined
            ? { deadLetteredAt: args.deadLetteredAt }
            : {}),
        });
      const deadId = await insertEvent({
        eventType: "booking.created",
        consumedAt: now,
        attempts: 0,
        deadLetteredAt: now,
      });
      const legacyDeadId = await insertEvent({
        eventType: "payment.recorded",
        consumedAt: now,
        attempts: 5,
        lastError: "exhausted",
      });
      await insertEvent({
        eventType: "booking.ok",
        consumedAt: now,
        attempts: 1,
      });
      await insertEvent({
        eventType: "booking.retrying",
        consumedAt: 0,
        attempts: 4,
        lastError: "temporary",
      });
      return { deadId, legacyDeadId };
    });

    const projection = await ctx.t.run((c) =>
      listDomainEventFailureProjectionForOrg(c, {
        organizationId,
        scanLimit: 10,
        recentLimit: 1,
      }),
    );
    expect(projection.count).toBe(2);
    expect(projection.items.map((row) => row.eventId)).toEqual(
      expect.arrayContaining([deadId, legacyDeadId]),
    );
    expect(projection.recent).toHaveLength(1);
    expect(projection.recentTruncated).toBe(true);
    expect(projection.truncated).toBe(true);
    expect(projection.scanned).toBe(4);
    expect(projection.countsCapped).toBe(false);
    for (const row of projection.items) {
      expect(row).not.toHaveProperty("payload");
      expect(row).not.toHaveProperty("snapshot");
    }

    const capped = await ctx.t.run((c) =>
      listDomainEventFailureProjectionForOrg(c, {
        organizationId,
        scanLimit: 2,
        recentLimit: 10,
      }),
    );
    expect(capped.scanned).toBe(2);
    expect(capped.countsCapped).toBe(true);
    expect(capped.truncated).toBe(true);
  });

  test("regression P1: 50-entry occurrence stage cursor over 2048 chars continues without Invalid occurrence page cursor", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(
      ctx,
      "Reconcile Long Occurrence Stage Cursor",
    );
    const now = Date.now();
    const fixture = await ctx.t.run(async (c) => {
      const { eventTypeId, occurrenceIds } = await seedOccBatch(c, {
        organizationId,
        participantProfileId: ctx.harleyId,
        name: "Long Cursor Event",
        slug: "long-cursor-event",
        capacity: 100,
        count: 51,
        registeredCount: (i) => (i === 0 ? 1 : 0),
        statuses: [],
        stepMs: 60_000,
      });
      const firstId = occurrenceIds[0];
      const lastQueuedId = occurrenceIds[49];
      if (!firstId || !lastQueuedId) throw new Error("missing occurrence id");
      const lastQueuedOccurrence = await c.db.get("occurrences", lastQueuedId);
      if (!lastQueuedOccurrence) throw new Error("missing occurrence doc");
      const regId = await c.db.insert("registrations", {
        organizationId,
        occurrenceId: firstId,
        eventTypeId,
        participantProfileId: ctx.harleyId,
        status: "registered",
      });
      const registration = await c.db.get("registrations", regId);
      if (!registration) throw new Error("missing registration");
      return { occurrenceIds, lastQueuedOccurrence, registration };
    });

    const stageCursor = JSON.stringify({
      kind: "reconciliation.occurrences.v1",
      queue: fixture.occurrenceIds.slice(0, 50),
      pageCursor: JSON.stringify({
        startsAt: fixture.lastQueuedOccurrence.startsAt,
        ...encodeCursorTimeFields(fixture.lastQueuedOccurrence._creationTime),
        id: fixture.lastQueuedOccurrence._id,
      }),
      seatOccurrenceId: fixture.occurrenceIds[0],
      seatStatusIndex: 0,
      seatCursor: encodeTimeIdCursor(fixture.registration),
      seatCount: 1,
      seatSnapshotRegisteredCount: 1,
    });
    expect(stageCursor.length).toBeGreaterThan(2_048);

    const report = await runRecon(ctx, {
      organizationId,
      now,
      fix: false,
      cursor: { organizationId, stages: ["occurrences"], stageCursor },
    });
    expect(report.errors).toEqual([]);
    expect(report.seatUnresolved).toBe(0);
    expect(report.occurrencesChecked).toBe(50);
    expect(report.hasMore).toBe(true);
    expect(report.nextCursor?.stageCursor).toBeDefined();
  });
});
