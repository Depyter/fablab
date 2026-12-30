import { makeFunctionReference } from "convex/server";
import { describe, expect, test } from "vitest";
import { internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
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
import { flushScheduledFunctions, setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

const HOUR = 3_600_000;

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

async function insertOrg(
  ctx: Ctx,
  name: string,
  status: Doc<"organizations">["status"] = "active",
): Promise<Id<"organizations">> {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return await ctx.t.run((c) =>
    c.db.insert("organizations", {
      name,
      slug,
      timeZone: "Asia/Manila",
      currency: "PHP",
      status,
    }),
  );
}

async function seedMaterial(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  args: {
    name: string;
    cacheMilli: number;
    movements: number[];
  },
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
  return await ctx.t.run(async (c) => {
    const startsAt = Date.now();
    const eventTypeId = await c.db.insert("eventTypes", {
      organizationId,
      name: "Reconciliation Event",
      slug: "reconciliation-event",
      description: "reconciliation fixture",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 100,
      visibility: "public",
      status: "active",
    });
    const eventSeriesId = await c.db.insert("eventSeries", {
      organizationId,
      eventTypeId,
      firstStartTime: startsAt,
      firstEndTime: startsAt + HOUR,
      mode: "single",
      status: "active",
    });
    const occurrenceId = await c.db.insert("occurrences", {
      organizationId,
      eventSeriesId,
      eventTypeId,
      startsAt,
      endsAt: startsAt + HOUR,
      capacity: 100,
      registeredCount: args.registeredCount,
      status: "scheduled",
      resourceIds: [],
      materialIds: [],
    });
    for (const status of args.statuses) {
      await c.db.insert("registrations", {
        organizationId,
        occurrenceId,
        eventTypeId,
        participantProfileId: ctx.harleyId,
        status,
      });
    }
    return occurrenceId;
  });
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
  return await ctx.t.run(async (c) => {
    const bookingId = await c.db.insert("bookings", {
      organizationId,
      kind: "service_job",
      participantProfileId: ctx.harleyId,
      title: "Reconciliation Booking",
      description: "fixture",
      notes: "",
      status: "pending",
      totalCents: 10_000,
      totalPaidCents: args.totalPaidCents,
      stockAllocated: false,
    });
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
    return bookingId;
  });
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
  return await ctx.t.run(async (c) => {
    const storageId = await c.storage.store(
      new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], {
        type: "image/png",
      }),
    );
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

async function auditRowsForOrg(
  ctx: Ctx,
  organizationId: Id<"organizations">,
): Promise<Array<Doc<"auditEvents">>> {
  return await ctx.t.run((c) =>
    c.db
      .query("auditEvents")
      .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
      .collect(),
  );
}

async function allAuditRows(ctx: Ctx): Promise<Array<Doc<"auditEvents">>> {
  return await ctx.t.run((c) => c.db.query("auditEvents").collect());
}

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

    const report = await ctx.t.mutation(runReconciliationRef, {
      organizationId,
      now: Date.now(),
      limit: 100,
    });

    expect(report).toMatchObject({
      organizationsChecked: 1,
      materialsChecked: 1,
      stockDrift: 0,
      stockRepaired: 0,
      stockUnresolved: 0,
      occurrencesChecked: 1,
      seatDrift: 0,
      seatsRepaired: 0,
      seatUnresolved: 0,
      bookingsChecked: 1,
      paidDrift: 0,
      paidRepaired: 0,
      paidUnresolved: 0,
      claimsChecked: 1,
      orphanClaimsReleased: 0,
      claimsAdopted: 0,
      claimsDeduped: 0,
      claimsRecordsUpdated: 0,
      claimsLivenessUnknown: 0,
      truncated: false,
      truncatedScans: [],
      errors: [],
      auditsWritten: 0,
    });
    expect(await auditRowsForOrg(ctx, organizationId)).toEqual([]);

    const material = await ctx.t.run((c) =>
      c.db.get("catalogMaterials", materialId),
    );
    const occurrence = await ctx.t.run((c) =>
      c.db.get("occurrences", occurrenceId),
    );
    const booking = await ctx.t.run((c) => c.db.get("bookings", bookingId));
    const file = await ctx.t.run((c) => c.db.get("fileRecords", fileId));
    const claim = await ctx.t.run((c) => c.db.get("fileClaims", claimId));
    expect(material?.currentStockMilli).toBe(800);
    expect(occurrence?.registeredCount).toBe(2);
    expect(booking?.totalPaidCents).toBe(800);
    expect(file?.status).toBe("claimed");
    expect(claim).not.toBeNull();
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

    const first = await ctx.t.mutation(runReconciliationRef, {
      organizationId,
      now,
      fix: true,
      limit: 100,
    });
    expect(first).toMatchObject({
      organizationsChecked: 1,
      materialsChecked: 1,
      stockDrift: 1,
      stockRepaired: 1,
      stockUnresolved: 0,
      occurrencesChecked: 1,
      seatDrift: 1,
      seatsRepaired: 1,
      seatUnresolved: 0,
      bookingsChecked: 1,
      paidDrift: 1,
      paidRepaired: 1,
      paidUnresolved: 0,
      claimsChecked: 1,
      orphanClaimsReleased: 1,
      claimsAdopted: 0,
      claimsDeduped: 0,
      claimsRecordsUpdated: 1,
      claimsLivenessUnknown: 0,
      truncated: false,
      errors: [],
      auditsWritten: 4,
    });

    const material = await ctx.t.run((c) =>
      c.db.get("catalogMaterials", materialId),
    );
    const occurrence = await ctx.t.run((c) =>
      c.db.get("occurrences", occurrenceId),
    );
    const booking = await ctx.t.run((c) => c.db.get("bookings", bookingId));
    const file = await ctx.t.run((c) => c.db.get("fileRecords", fileId));
    const claim = await ctx.t.run((c) => c.db.get("fileClaims", claimId));
    expect(material?.currentStockMilli).toBe(800);
    expect(occurrence?.registeredCount).toBe(2);
    expect(booking?.totalPaidCents).toBe(1000);
    expect(file?.status).toBe("pending");
    expect(file?.claimedByType).toBeUndefined();
    expect(file?.claimedById).toBeUndefined();
    expect(claim).toBeNull();

    const audits = await auditRowsForOrg(ctx, organizationId);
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
    ).toMatchObject({
      targetType: "fileClaims",
      targetId: organizationId,
    });

    const second = await ctx.t.mutation(runReconciliationRef, {
      organizationId,
      now,
      fix: true,
      limit: 100,
    });
    expect(second).toMatchObject({
      organizationsChecked: 1,
      materialsChecked: 1,
      stockDrift: 0,
      stockRepaired: 0,
      stockUnresolved: 0,
      occurrencesChecked: 1,
      seatDrift: 0,
      seatsRepaired: 0,
      seatUnresolved: 0,
      bookingsChecked: 1,
      paidDrift: 0,
      paidRepaired: 0,
      paidUnresolved: 0,
      claimsChecked: 0,
      orphanClaimsReleased: 0,
      claimsAdopted: 0,
      claimsDeduped: 0,
      claimsRecordsUpdated: 0,
      claimsLivenessUnknown: 0,
      truncated: false,
      errors: [],
      auditsWritten: 0,
    });
    expect(await auditRowsForOrg(ctx, organizationId)).toHaveLength(4);
  });

  test("dry-run, organization scoping, live claims, and archived org skipping", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Reconcile Scope A");
    const orgB = await insertOrg(ctx, "Reconcile Scope B");
    const archivedOrg = await insertOrg(
      ctx,
      "Reconcile Scope Archived",
      "archived",
    );

    const materialA = await seedMaterial(ctx, orgA, {
      name: "A Material",
      cacheMilli: 5,
      movements: [100],
    });
    const occurrenceA = await seedOccurrence(ctx, orgA, {
      registeredCount: 8,
      statuses: ["registered"],
    });
    const bookingA = await seedBooking(ctx, orgA, {
      totalPaidCents: 1,
      payments: [{ kind: "payment", amountCents: 500, status: "recorded" }],
    });
    const deletedA = await seedDeletedMaterialId(ctx, orgA);
    const claimA = await seedClaim(ctx, {
      organizationId: orgA,
      uploaderId: ctx.harleyId,
      claimedByType: "catalogMaterial",
      claimedById: deletedA,
    });

    const materialB = await seedMaterial(ctx, orgB, {
      name: "B Material",
      cacheMilli: 7,
      movements: [200],
    });
    const occurrenceB = await seedOccurrence(ctx, orgB, {
      registeredCount: 4,
      statuses: ["confirmed"],
    });
    const bookingB = await seedBooking(ctx, orgB, {
      totalPaidCents: 2,
      payments: [{ kind: "payment", amountCents: 700, status: "recorded" }],
    });
    const deletedB = await seedDeletedMaterialId(ctx, orgB);
    const claimB = await seedClaim(ctx, {
      organizationId: orgB,
      uploaderId: ctx.harleyId,
      claimedByType: "catalogMaterial",
      claimedById: deletedB,
    });

    const archivedMaterial = await seedMaterial(ctx, archivedOrg, {
      name: "Archived Material",
      cacheMilli: 9,
      movements: [300],
    });

    const dry = await ctx.t.mutation(runReconciliationRef, {
      organizationId: orgA,
      fix: false,
      limit: 100,
    });
    expect(dry).toMatchObject({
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
    expect(
      (await ctx.t.run((c) => c.db.get("catalogMaterials", materialA)))
        ?.currentStockMilli,
    ).toBe(5);
    expect(
      (await ctx.t.run((c) => c.db.get("occurrences", occurrenceA)))
        ?.registeredCount,
    ).toBe(8);
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", bookingA)))?.totalPaidCents,
    ).toBe(1);
    expect(
      await ctx.t.run((c) => c.db.get("fileClaims", claimA.claimId)),
    ).not.toBeNull();
    expect(await allAuditRows(ctx)).toEqual([]);

    const scoped = await ctx.t.mutation(runReconciliationRef, {
      organizationId: orgA,
      fix: true,
      limit: 100,
    });
    expect(scoped).toMatchObject({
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
    expect(
      (await ctx.t.run((c) => c.db.get("catalogMaterials", materialA)))
        ?.currentStockMilli,
    ).toBe(100);
    expect(
      (await ctx.t.run((c) => c.db.get("occurrences", occurrenceA)))
        ?.registeredCount,
    ).toBe(1);
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", bookingA)))?.totalPaidCents,
    ).toBe(500);
    expect(
      await ctx.t.run((c) => c.db.get("fileClaims", claimA.claimId)),
    ).toBeNull();
    expect(
      await ctx.t.run((c) => c.db.get("fileClaims", claimB.claimId)),
    ).not.toBeNull();
    expect(
      (await ctx.t.run((c) => c.db.get("catalogMaterials", materialB)))
        ?.currentStockMilli,
    ).toBe(7);
    expect(
      (await ctx.t.run((c) => c.db.get("occurrences", occurrenceB)))
        ?.registeredCount,
    ).toBe(4);
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", bookingB)))?.totalPaidCents,
    ).toBe(2);
    expect(await auditRowsForOrg(ctx, orgB)).toEqual([]);
    expect(await auditRowsForOrg(ctx, archivedOrg)).toEqual([]);
    expect(await auditRowsForOrg(ctx, orgA)).toHaveLength(4);

    const global = await ctx.t.mutation(runReconciliationRef, {
      fix: true,
      limit: 100,
    });
    expect(global).toMatchObject({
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
    expect(
      (await ctx.t.run((c) => c.db.get("catalogMaterials", materialB)))
        ?.currentStockMilli,
    ).toBe(200);
    expect(
      (await ctx.t.run((c) => c.db.get("occurrences", occurrenceB)))
        ?.registeredCount,
    ).toBe(1);
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", bookingB)))?.totalPaidCents,
    ).toBe(700);
    expect(
      await ctx.t.run((c) => c.db.get("fileClaims", claimB.claimId)),
    ).toBeNull();
    expect(
      (await ctx.t.run((c) => c.db.get("catalogMaterials", archivedMaterial)))
        ?.currentStockMilli,
    ).toBe(9);
    expect(await auditRowsForOrg(ctx, orgB)).toHaveLength(4);
    expect(await auditRowsForOrg(ctx, archivedOrg)).toEqual([]);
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
    const now = Date.now();

    const report = await ctx.t.mutation(runReconciliationRef, {
      organizationId,
      now,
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
      (await ctx.t.run((c) => c.db.get("catalogMaterials", negativeMaterial)))
        ?.currentStockMilli,
    ).toBe(100);
    expect(
      (await ctx.t.run((c) => c.db.get("catalogMaterials", unsafeMaterial)))
        ?.currentStockMilli,
    ).toBe(50);
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", negativeBooking)))
        ?.totalPaidCents,
    ).toBe(50);
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", unsafeBooking)))
        ?.totalPaidCents,
    ).toBe(10);

    const audits = await auditRowsForOrg(ctx, organizationId);
    expect(
      audits.filter((row) => row.action === "reconciliation.stockUnresolved"),
    ).toHaveLength(2);
    expect(
      audits.filter((row) => row.action === "reconciliation.paidUnresolved"),
    ).toHaveLength(2);
    expect(
      audits.every((row) => row.action.startsWith("reconciliation.")),
    ).toBe(true);

    for (const badLimit of [
      0,
      -1,
      1.5,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      501,
    ]) {
      await expect(
        ctx.t.run((c) =>
          runReconciliationService(c, {
            organizationId,
            limit: badLimit,
            fix: false,
          }),
        ),
      ).rejects.toThrow(/limit must be an integer/);
    }
    for (const badNow of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      await expect(
        ctx.t.run((c) =>
          runReconciliationService(c, {
            organizationId,
            now: badNow,
            fix: false,
          }),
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

    const scoped = await ctx.t.mutation(runReconciliationRef, {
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
    const aStates = await ctx.t.run((c) =>
      Promise.all([
        c.db.get("catalogMaterials", materialA1),
        c.db.get("catalogMaterials", materialA2),
      ]),
    );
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

    const global = await ctx.t.mutation(runReconciliationRef, {
      fix: true,
      limit: 1,
    });
    expect(global).toMatchObject({
      organizationsChecked: 1,
      materialsChecked: 1,
      truncated: true,
    });
    expect(global.truncatedScans).toContain("organizations");
    const afterGlobal = await ctx.t.run((c) =>
      Promise.all([
        c.db.get("catalogMaterials", materialA1),
        c.db.get("catalogMaterials", materialA2),
        c.db.get("catalogMaterials", materialB),
      ]),
    );
    expect(
      afterGlobal.filter(
        (material) =>
          material?.currentStockMilli === 10 ||
          material?.currentStockMilli === 20 ||
          material?.currentStockMilli === 30,
      ).length,
    ).toBeLessThanOrEqual(2);
    expect(
      afterGlobal.some(
        (material) =>
          material?.currentStockMilli === 1 ||
          material?.currentStockMilli === 2,
      ),
    ).toBe(true);
    expect(afterGlobal.every((material) => material !== null)).toBe(true);
    const audits = await allAuditRows(ctx);
    expect(
      audits.some((row) => row.action === "reconciliation.truncated"),
    ).toBe(true);
  });

  test("cursor chunks scan disjoint material pages and repair records beyond the first limit", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Reconcile Cursor Materials");
    const materialA = await seedMaterial(ctx, organizationId, {
      name: "Cursor Material A",
      cacheMilli: 1,
      movements: [10],
    });
    const materialB = await seedMaterial(ctx, organizationId, {
      name: "Cursor Material B",
      cacheMilli: 2,
      movements: [20],
    });
    const materialC = await seedMaterial(ctx, organizationId, {
      name: "Cursor Material C",
      cacheMilli: 3,
      movements: [30],
    });
    const now = Date.now();

    const readMaterials = async () =>
      await ctx.t.run((c) =>
        Promise.all([
          c.db.get("catalogMaterials", materialA),
          c.db.get("catalogMaterials", materialB),
          c.db.get("catalogMaterials", materialC),
        ]),
      );
    const repairedIds = (
      docs: Array<Doc<"catalogMaterials"> | null>,
    ): string[] =>
      docs
        .filter(
          (doc): doc is Doc<"catalogMaterials"> =>
            doc !== null &&
            (doc.currentStockMilli === 10 ||
              doc.currentStockMilli === 20 ||
              doc.currentStockMilli === 30),
        )
        .map((doc) => doc._id)
        .sort();

    const first = await ctx.t.mutation(runReconciliationRef, {
      organizationId,
      now,
      fix: true,
      limit: 1,
    });
    expect(first).toMatchObject({
      organizationsChecked: 1,
      materialsChecked: 1,
      stockDrift: 1,
      stockRepaired: 1,
      truncated: true,
      hasMore: true,
    });
    expect(first.nextCursor).toBeDefined();
    const afterFirst = repairedIds(await readMaterials());
    expect(afterFirst).toHaveLength(1);

    const second = await ctx.t.mutation(runReconciliationRef, {
      organizationId,
      now,
      fix: true,
      limit: 1,
      cursor: first.nextCursor,
    });
    expect(second).toMatchObject({
      materialsChecked: 1,
      stockDrift: 1,
      stockRepaired: 1,
      truncated: true,
      hasMore: true,
    });
    expect(second.nextCursor).toBeDefined();
    const afterSecond = repairedIds(await readMaterials());
    expect(afterSecond).toHaveLength(2);
    expect(new Set(afterSecond).size).toBe(2);
    expect(afterFirst.every((id) => afterSecond.includes(id))).toBe(true);

    const third = await ctx.t.mutation(runReconciliationRef, {
      organizationId,
      now,
      fix: true,
      limit: 1,
      cursor: second.nextCursor,
    });
    expect(third).toMatchObject({
      materialsChecked: 1,
      stockDrift: 1,
      stockRepaired: 1,
      truncated: false,
      hasMore: false,
    });
    expect(third.nextCursor).toBeUndefined();
    const afterThird = repairedIds(await readMaterials());
    expect(afterThird).toHaveLength(3);
    expect(new Set(afterThird).size).toBe(3);
    expect(
      (await readMaterials()).map((doc) => doc?.currentStockMilli),
    ).toEqual([10, 20, 30]);
  });

  test("fix runs schedule cursor continuation for remaining pages", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Reconcile Scheduled Cursor");
    const materialA = await seedMaterial(ctx, organizationId, {
      name: "Scheduled Material A",
      cacheMilli: 1,
      movements: [10],
    });
    const materialB = await seedMaterial(ctx, organizationId, {
      name: "Scheduled Material B",
      cacheMilli: 2,
      movements: [20],
    });
    const now = Date.now();

    const first = await ctx.t.mutation(runReconciliationRef, {
      organizationId,
      now,
      fix: true,
      limit: 1,
    });
    expect(first).toMatchObject({
      materialsChecked: 1,
      stockRepaired: 1,
      truncated: true,
      hasMore: true,
    });
    await flushScheduledFunctions(ctx.t);
    const materials = await ctx.t.run((c) =>
      Promise.all([
        c.db.get("catalogMaterials", materialA),
        c.db.get("catalogMaterials", materialB),
      ]),
    );
    expect(materials.map((doc) => doc?.currentStockMilli)).toEqual([10, 20]);
  });

  test("occurrence and booking cursor chunks repair pages beyond the first limit including multi-page payments", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Reconcile Cursor Bookings");
    const occurrenceA = await seedOccurrence(ctx, organizationId, {
      registeredCount: 5,
      statuses: ["registered"],
    });
    const occurrenceB = await seedOccurrence(ctx, organizationId, {
      registeredCount: 7,
      statuses: ["registered"],
    });
    const bookingA = await seedBooking(ctx, organizationId, {
      totalPaidCents: 0,
      payments: [
        { kind: "payment", amountCents: 400, status: "recorded" },
        { kind: "payment", amountCents: 600, status: "recorded" },
      ],
    });
    const bookingB = await seedBooking(ctx, organizationId, {
      totalPaidCents: 0,
      payments: [
        { kind: "payment", amountCents: 200, status: "recorded" },
        { kind: "payment", amountCents: 300, status: "recorded" },
      ],
    });
    const now = Date.now();

    const first = await ctx.t.mutation(runReconciliationRef, {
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
    const occurrencesAfterFirst = await ctx.t.run((c) =>
      Promise.all([
        c.db.get("occurrences", occurrenceA),
        c.db.get("occurrences", occurrenceB),
      ]),
    );
    expect(
      occurrencesAfterFirst.filter((o) => o?.registeredCount === 1),
    ).toHaveLength(1);

    const second = await ctx.t.mutation(runReconciliationRef, {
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
    const occurrencesAfterSecond = await ctx.t.run((c) =>
      Promise.all([
        c.db.get("occurrences", occurrenceA),
        c.db.get("occurrences", occurrenceB),
      ]),
    );
    expect(occurrencesAfterSecond.every((o) => o?.registeredCount === 1)).toBe(
      true,
    );
    const bookingsAfterSecond = await ctx.t.run((c) =>
      Promise.all([
        c.db.get("bookings", bookingA),
        c.db.get("bookings", bookingB),
      ]),
    );
    expect(
      bookingsAfterSecond.filter(
        (b) => b?.totalPaidCents === 1000 || b?.totalPaidCents === 500,
      ),
    ).toHaveLength(1);

    const third = await ctx.t.mutation(runReconciliationRef, {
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
    const bookingsAfterThird = await ctx.t.run((c) =>
      Promise.all([
        c.db.get("bookings", bookingA),
        c.db.get("bookings", bookingB),
      ]),
    );
    expect(
      bookingsAfterThird
        .map((b) => b?.totalPaidCents)
        .sort((a, b) => (a ?? 0) - (b ?? 0)),
    ).toEqual([500, 1000]);
  });

  test("claims dry-run and fix paginate beyond the first limit and report drift without writes", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Reconcile Cursor Claims");
    const firstClaim = await seedClaim(ctx, {
      organizationId,
      uploaderId: ctx.harleyId,
      claimedByType: "catalogMaterial",
      claimedById: "missing-material-1",
    });
    const secondClaim = await seedClaim(ctx, {
      organizationId,
      uploaderId: ctx.harleyId,
      claimedByType: "catalogMaterial",
      claimedById: "missing-material-2",
    });
    await ctx.t.run(async (c) => {
      await c.db.delete("fileRecords", firstClaim.fileId);
      await c.db.delete("fileRecords", secondClaim.fileId);
    });
    const now = Date.now();

    const dry1 = await ctx.t.mutation(runReconciliationRef, {
      organizationId,
      now,
      fix: false,
      limit: 1,
    });
    expect(dry1).toMatchObject({
      claimsChecked: 1,
      orphanClaimsDetected: 1,
      orphanClaimsReleased: 0,
      claimsDrift: 1,
      claimsRecordsUpdated: 0,
      auditsWritten: 0,
      truncated: true,
      hasMore: true,
    });
    expect(dry1.nextCursor).toBeDefined();
    expect(
      await ctx.t.run((c) => c.db.get("fileClaims", firstClaim.claimId)),
    ).not.toBeNull();
    expect(
      await ctx.t.run((c) => c.db.get("fileClaims", secondClaim.claimId)),
    ).not.toBeNull();

    const dry2 = await ctx.t.mutation(runReconciliationRef, {
      organizationId,
      now,
      fix: false,
      limit: 1,
      cursor: dry1.nextCursor,
    });
    expect(dry2).toMatchObject({
      claimsChecked: 1,
      orphanClaimsDetected: 1,
      orphanClaimsReleased: 0,
      claimsDrift: 1,
      claimsRecordsUpdated: 0,
      auditsWritten: 0,
      truncated: false,
      hasMore: false,
    });
    expect(
      await ctx.t.run((c) => c.db.get("fileClaims", firstClaim.claimId)),
    ).not.toBeNull();
    expect(
      await ctx.t.run((c) => c.db.get("fileClaims", secondClaim.claimId)),
    ).not.toBeNull();

    const fix1 = await ctx.t.mutation(runReconciliationRef, {
      organizationId,
      now,
      fix: true,
      limit: 1,
    });
    expect(fix1).toMatchObject({
      claimsChecked: 1,
      orphanClaimsDetected: 1,
      orphanClaimsReleased: 1,
      claimsDrift: 1,
      truncated: true,
      hasMore: true,
    });
    expect(
      await ctx.t.run((c) => c.db.get("fileClaims", firstClaim.claimId)),
    ).toBeNull();

    const fix2 = await ctx.t.mutation(runReconciliationRef, {
      organizationId,
      now,
      fix: true,
      limit: 1,
      cursor: fix1.nextCursor,
    });
    expect(fix2).toMatchObject({
      claimsChecked: 1,
      orphanClaimsDetected: 1,
      orphanClaimsReleased: 1,
      claimsDrift: 1,
      truncated: false,
      hasMore: false,
    });
    expect(
      await ctx.t.run((c) => c.db.get("fileClaims", secondClaim.claimId)),
    ).toBeNull();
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

    const scoped = await ctx.t.mutation(runReconciliationRef, {
      organizationId: orgA,
      now,
      fix: true,
      limit: 100,
    });
    expect(scoped).toMatchObject({
      claimsChecked: 1,
      orphanClaimsDetected: 1,
      orphanClaimsReleased: 1,
      claimsDrift: 2,
      claimsRecordsUpdated: 1,
      auditsWritten: 1,
      truncated: false,
      hasMore: false,
    });
    expect(
      await ctx.t.run((c) => c.db.get("fileClaims", claimA.claimId)),
    ).toBeNull();
    expect(
      await ctx.t.run((c) => c.db.get("fileRecords", claimA.fileId)),
    ).toMatchObject({ status: "pending" });
    expect(
      await ctx.t.run((c) => c.db.get("fileClaims", claimB.claimId)),
    ).not.toBeNull();
    expect(
      await ctx.t.run((c) => c.db.get("fileClaims", duplicateClaimB)),
    ).not.toBeNull();
    expect(
      await ctx.t.run((c) => c.db.get("fileRecords", claimB.fileId)),
    ).toMatchObject({
      status: "claimed",
      claimedByType: "userProfile",
      claimedById: tombstonedId,
    });
    expect(await auditRowsForOrg(ctx, orgB)).toEqual([]);

    const global = await ctx.t.mutation(runReconciliationRef, {
      now,
      fix: true,
      limit: 100,
    });
    expect(global).toMatchObject({
      claimsChecked: 2,
      orphanClaimsDetected: 1,
      orphanClaimsReleased: 1,
      claimsDeduped: 1,
      claimsDrift: 3,
      claimsRecordsUpdated: 1,
      truncated: false,
      hasMore: false,
    });
    expect(
      await ctx.t.run((c) => c.db.get("fileClaims", claimB.claimId)),
    ).toBeNull();
    expect(
      await ctx.t.run((c) => c.db.get("fileClaims", duplicateClaimB)),
    ).toBeNull();
    expect(
      await ctx.t.run((c) => c.db.get("fileRecords", claimB.fileId)),
    ).toMatchObject({ status: "pending" });
    const orgBAudits = await auditRowsForOrg(ctx, orgB);
    expect(
      orgBAudits.some(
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

    const orgChunk = await ctx.t.mutation(runReconciliationRef, {
      now,
      fix: true,
      limit: 1,
    });
    expect(orgChunk).toMatchObject({
      organizationsChecked: 1,
      claimsChecked: 0,
      truncated: true,
      hasMore: true,
    });
    expect(orgChunk.truncatedScans).toContain("organizations");
    expect(orgChunk.nextCursor).toBeDefined();

    const claimChunk1 = await ctx.t.mutation(runReconciliationRef, {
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

    const claimChunk2 = await ctx.t.mutation(runReconciliationRef, {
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
      await ctx.t.run((c) =>
        Promise.all([
          c.db.get("fileClaims", claimA.claimId),
          c.db.get("fileClaims", claimB.claimId),
        ]),
      ),
    ).toEqual([null, null]);
  });

  test("limit 500 caps nested material/occurrence pages and schedules cursor continuation", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(
      ctx,
      "Reconcile Bounded Nested Pages",
    );
    const materialIds = await ctx.t.run(async (c) => {
      const ids: Array<Id<"catalogMaterials">> = [];
      for (let index = 0; index < 55; index += 1) {
        const materialId = await c.db.insert("catalogMaterials", {
          organizationId,
          name: `Bounded Material ${index}`,
          category: "Filament",
          unit: "g",
          currentStockMilli: 0,
        });
        for (let movement = 0; movement < 3; movement += 1) {
          await c.db.insert("stockMovements", {
            organizationId,
            materialId,
            deltaMilli: 10,
            reason: "adjustment",
          });
        }
        ids.push(materialId);
      }
      return ids;
    });
    const occurrenceIds = await ctx.t.run(async (c) => {
      const startsAt = Date.now();
      const eventTypeId = await c.db.insert("eventTypes", {
        organizationId,
        name: "Bounded Nested Event",
        slug: "bounded-nested-event",
        description: "bounded pagination fixture",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 100,
        visibility: "public",
        status: "active",
      });
      const eventSeriesId = await c.db.insert("eventSeries", {
        organizationId,
        eventTypeId,
        firstStartTime: startsAt,
        firstEndTime: startsAt + HOUR,
        mode: "single",
        status: "active",
      });
      const ids: Array<Id<"occurrences">> = [];
      for (let index = 0; index < 55; index += 1) {
        const occurrenceId = await c.db.insert("occurrences", {
          organizationId,
          eventSeriesId,
          eventTypeId,
          startsAt,
          endsAt: startsAt + HOUR,
          capacity: 100,
          registeredCount: 0,
          status: "scheduled",
          resourceIds: [],
          materialIds: [],
        });
        for (const status of ["registered", "confirmed"] as const) {
          await c.db.insert("registrations", {
            organizationId,
            occurrenceId,
            eventTypeId,
            participantProfileId: ctx.harleyId,
            status,
          });
        }
        ids.push(occurrenceId);
      }
      return ids;
    });

    const first = await ctx.t.mutation(runReconciliationRef, {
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
    const materials = await ctx.t.run((c) =>
      Promise.all(
        materialIds.map((materialId) =>
          c.db.get("catalogMaterials", materialId),
        ),
      ),
    );
    expect(materials.every((row) => row?.currentStockMilli === 30)).toBe(true);
    const occurrences = await ctx.t.run((c) =>
      Promise.all(
        occurrenceIds.map((occurrenceId) =>
          c.db.get("occurrences", occurrenceId),
        ),
      ),
    );
    expect(occurrences.every((row) => row?.registeredCount === 2)).toBe(true);
  });

  test("limit 500 stops at the nested read budget preserving queued work for continuation", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Reconcile Nested Read Budget");
    const occurrenceIds = await ctx.t.run(async (c) => {
      const startsAt = Date.now();
      const eventTypeId = await c.db.insert("eventTypes", {
        organizationId,
        name: "Read Budget Event",
        slug: "read-budget-event",
        description: "read budget fixture",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 3000,
        visibility: "public",
        status: "active",
      });
      const eventSeriesId = await c.db.insert("eventSeries", {
        organizationId,
        eventTypeId,
        firstStartTime: startsAt,
        firstEndTime: startsAt + HOUR,
        mode: "single",
        status: "active",
      });
      const ids: Array<Id<"occurrences">> = [];
      for (let index = 0; index < 6; index += 1) {
        const occurrenceId = await c.db.insert("occurrences", {
          organizationId,
          eventSeriesId,
          eventTypeId,
          startsAt,
          endsAt: startsAt + HOUR,
          capacity: 3000,
          registeredCount: 0,
          status: "scheduled",
          resourceIds: [],
          materialIds: [],
        });
        for (let seat = 0; seat < 2000; seat += 1) {
          await c.db.insert("registrations", {
            organizationId,
            occurrenceId,
            eventTypeId,
            participantProfileId: ctx.harleyId,
            status: "registered",
          });
        }
        ids.push(occurrenceId);
      }
      return ids;
    });

    const first = await ctx.t.mutation(runReconciliationRef, {
      organizationId,
      fix: true,
      limit: 500,
      now: Date.now(),
    });
    expect(first).toMatchObject({
      organizationsChecked: 1,
      materialsChecked: 0,
    });
    expect(first.occurrencesChecked).toBeGreaterThan(0);
    expect(first.occurrencesChecked).toBeLessThan(occurrenceIds.length);
    expect(first.seatDrift).toBe(first.occurrencesChecked);
    expect(first.seatsRepaired).toBe(first.occurrencesChecked);
    expect(first.truncated).toBe(true);
    expect(first.hasMore).toBe(true);
    expect(first.truncatedScans).toContain("workBudget");
    expect(first.truncatedScans).not.toContain("occurrences");
    expect(first.nextCursor).toBeDefined();

    const afterFirst = await ctx.t.run((c) =>
      Promise.all(
        occurrenceIds.map((occurrenceId) =>
          c.db.get("occurrences", occurrenceId),
        ),
      ),
    );
    expect(
      afterFirst.filter((row) => row?.registeredCount === 2000),
    ).toHaveLength(first.occurrencesChecked);

    await flushScheduledFunctions(ctx.t);
    const afterContinue = await ctx.t.run((c) =>
      Promise.all(
        occurrenceIds.map((occurrenceId) =>
          c.db.get("occurrences", occurrenceId),
        ),
      ),
    );
    expect(afterContinue.every((row) => row?.registeredCount === 2000)).toBe(
      true,
    );
  }, 60_000);

  test("multi-chunk booking reconciliation does not clobber live confirmPayment updates between chunks", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(ctx, "Reconcile Live Confirm Org");
    const { bookingId, unverifiedPaymentId } = await ctx.t.run(async (c) => {
      const bId = await c.db.insert("bookings", {
        organizationId,
        kind: "service_job",
        title: "Live Confirm Booking",
        description: "fixture",
        notes: "",
        participantProfileId: ctx.harleyId,
        status: "completed",
        totalCents: 100_000,
        totalPaidCents: 2_000,
        stockAllocated: false,
      });
      // Page 1 contains an unverified $100 payment (10_000 cents) + 2 recorded payments (1_000 each).
      const p1 = await c.db.insert("payments", {
        organizationId,
        bookingId: bId,
        kind: "payment",
        amountCents: 10_000,
        mode: "cash",
        reference: `live-confirm-${bId}-p1`,
        status: "unverified",
        proofFileIds: [],
        recordedBy: ctx.harleyId,
      });
      await c.db.insert("payments", {
        organizationId,
        bookingId: bId,
        kind: "payment",
        amountCents: 1_000,
        mode: "cash",
        reference: `live-confirm-${bId}-p2`,
        status: "recorded",
        proofFileIds: [],
        recordedBy: ctx.harleyId,
      });
      await c.db.insert("payments", {
        organizationId,
        bookingId: bId,
        kind: "payment",
        amountCents: 1_000,
        mode: "cash",
        reference: `live-confirm-${bId}-p3`,
        status: "recorded",
        proofFileIds: [],
        recordedBy: ctx.harleyId,
      });
      // Add enough voided rows to force multi-page continuation at limit=2.
      for (let i = 0; i < 60; i += 1) {
        await c.db.insert("payments", {
          organizationId,
          bookingId: bId,
          kind: "payment",
          amountCents: 100,
          mode: "cash",
          reference: `live-confirm-${bId}-void-${i}`,
          status: "void",
          proofFileIds: [],
          recordedBy: ctx.harleyId,
        });
      }
      return { bookingId: bId, unverifiedPaymentId: p1 };
    });

    // Chunk 1 with fix=false (no auto-schedule) scans page 1..25 and stops mid-booking.
    const chunk1 = await ctx.t.mutation(runReconciliationRef, {
      organizationId,
      fix: false,
      limit: 2,
      now: Date.now(),
    });
    expect(chunk1.hasMore).toBe(true);
    expect(chunk1.nextCursor?.paymentBookingId).toBe(bookingId);
    expect(chunk1.nextCursor?.paymentCursor).toBeDefined();

    // Between chunks, staff confirms p1 in place (+10_000 cents => totalPaidCents = 12_000).
    await ctx.t.run(async (c) => {
      await c.db.patch("payments", unverifiedPaymentId, { status: "recorded" });
      await c.db.patch("bookings", bookingId, { totalPaidCents: 12_000 });
    });

    // Chunk 2 resumes with fix=true: MUST NOT clobber totalPaidCents down to 2_000!
    let cursor = chunk1.nextCursor;
    for (let step = 0; step < 5 && cursor; step += 1) {
      const res = await ctx.t.mutation(runReconciliationRef, {
        organizationId,
        fix: true,
        limit: 20,
        now: Date.now(),
        cursor,
      });
      cursor = res.nextCursor;
    }

    const bookingAfter = await ctx.t.run((c) =>
      c.db.get("bookings", bookingId),
    );
    expect(bookingAfter?.totalPaidCents).toBe(12_000);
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

    const pendingFileId = await ctx.t.run(async (c) => {
      const storageId = await c.storage.store(
        new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], {
          type: "image/png",
        }),
      );
      const fileId = await c.db.insert("fileRecords", {
        organizationId: orgB,
        storageId,
        originalName: "pending-projection.png",
        mimeType: "image/png",
        status: "pending",
        moderationStatus: "clean",
        uploadedBy: ctx.harleyId,
      });
      await c.db.insert("fileClaims", {
        fileId,
        organizationId: orgB,
        claimedByType: "userProfile",
        claimedById: String(ctx.harleyId),
        createdAt: 100,
      });
      await c.db.insert("fileClaims", {
        fileId,
        organizationId: orgB,
        claimedByType: "userProfile",
        claimedById: String(ctx.harleyId),
        createdAt: 200,
      });
      return fileId;
    });
    const legacyFileId = await ctx.t.run(async (c) => {
      const storageId = await c.storage.store(
        new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], {
          type: "image/png",
        }),
      );
      return await c.db.insert("fileRecords", {
        organizationId: orgB,
        storageId,
        originalName: "legacy-adopt.png",
        mimeType: "image/png",
        status: "claimed",
        moderationStatus: "clean",
        uploadedBy: ctx.harleyId,
        claimedByType: "userProfile",
        claimedById: String(ctx.harleyId),
      });
    });
    const now = Date.now();

    const report = await ctx.t.mutation(runReconciliationRef, {
      fix: true,
      limit: 100,
      now,
    });
    expect(report).toMatchObject({ hasMore: false, truncated: false });
    expect(report.claimsAdopted).toBe(1);
    expect(report.claimsDeduped).toBe(1);
    expect(report.orphanClaimsReleased).toBe(1);
    expect(report.claimsRecordsUpdated).toBe(1);

    const auditA = (await auditRowsForOrg(ctx, orgA)).find(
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

    const auditB = (await auditRowsForOrg(ctx, orgB)).find(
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

    const pendingFile = await ctx.t.run((c) =>
      c.db.get("fileRecords", pendingFileId),
    );
    expect(pendingFile).toMatchObject({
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
        // Guard against re-introducing high-frequency idle polling crons.
        const minutes =
          "minutes" in job.schedule
            ? job.schedule.minutes
            : "hours" in job.schedule
              ? job.schedule.hours * 60
              : 0;
        expect(minutes, name).toBeGreaterThanOrEqual(60);
      }
    }
    expect(jobs["recover due async queues"]).toMatchObject({
      name: "reconciliation:sweepDueQueues",
      schedule: { type: "interval", minutes: 60 },
    });
    expect(jobs["gateway purge orphaned files"]).toMatchObject({
      name: "filesGateway/files:purgeOrphanedFiles",
      schedule: { type: "daily", hourUTC: 3, minuteUTC: 5 },
    });
    expect(jobs["purge expired moderation tasks"]).toMatchObject({
      name: "content/moderationQueue:purgeModerationTasks",
      args: [{ maxAgeMs: 2_592_000_000, limit: 200 }],
      schedule: { type: "daily", hourUTC: 4, minuteUTC: 15 },
    });
    expect(jobs["purge expired comms presence"]).toMatchObject({
      name: "comms/presence:purgeExpiredPresence",
      args: [{ limit: 500 }],
      schedule: { type: "daily", hourUTC: 4, minuteUTC: 35 },
    });
    expect(jobs["reconcile notification provider statuses"]).toMatchObject({
      name: "notify/queue:reconcileProviderStatuses",
      args: [{ limit: 100 }],
      schedule: { type: "daily", hourUTC: 5, minuteUTC: 5 },
    });
    expect(jobs["reconcile ledger and caches"]).toMatchObject({
      name: "reconciliation:runReconciliation",
      args: [{ fix: true }],
      schedule: { type: "daily", hourUTC: 4, minuteUTC: 45 },
    });
  });

  test("sweepDueQueues schedules nothing when idle and only wakes queues with overdue work", async () => {
    const ctx = await setupUsers();
    const orgId = await insertOrg(ctx, "Sweep Due Queues Org");
    const now = Date.now();

    const idle = await ctx.t.mutation(internal.reconciliation.sweepDueQueues, {
      now,
    });
    expect(idle).toEqual({
      outbox: false,
      notifications: false,
      reminders: false,
      webhooks: false,
      moderation: false,
    });

    await ctx.t.run(async (c) => {
      await c.db.insert("domainEvents", {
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
      });
    });

    const active = await ctx.t.mutation(
      internal.reconciliation.sweepDueQueues,
      {
        now,
      },
    );
    expect(active).toEqual({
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

    for (const badNow of [1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(
        ctx.t.query(internal.bookings.outbox.countDueDomainEvents, {
          now: badNow,
        }),
      ).rejects.toThrow(/now must be an epoch-ms safe integer/);
    }

    const { deletedId, consumedId, activeId } = await ctx.t.run(async (c) => {
      const deletedId = await c.db.insert("domainEvents", {
        organizationId: orgId,
        aggregateType: "booking",
        aggregateId: "deleted-agg",
        eventType: "booking.updated",
        payload: "{}",
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
      });
      await c.db.delete("domainEvents", deletedId);

      const consumedId = await c.db.insert("domainEvents", {
        organizationId: orgId,
        aggregateType: "booking",
        aggregateId: "consumed-agg",
        eventType: "booking.updated",
        payload: "{}",
        consumedAt: Date.now(),
        attempts: 2,
        nextAttemptAt: 0,
      });

      const activeId = await c.db.insert("domainEvents", {
        organizationId: orgId,
        aggregateType: "booking",
        aggregateId: "active-agg",
        eventType: "booking.updated",
        payload: "{}",
        consumedAt: 0,
        attempts: 0,
        nextAttemptAt: 0,
      });
      return { deletedId, consumedId, activeId };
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
    expect(
      isDeadLetteredDomainEvent({
        deadLetteredAt: 123,
        consumedAt: 0,
        attempts: 0,
      }),
    ).toBe(false);
    expect(
      isDeadLetteredDomainEvent({
        deadLetteredAt: 123,
        consumedAt: 100,
        attempts: 0,
      }),
    ).toBe(true);
    expect(
      isDeadLetteredDomainEvent({
        consumedAt: 100,
        attempts: 5,
        lastError: "attempts exhausted",
      }),
    ).toBe(true);
    expect(
      isDeadLetteredDomainEvent({
        consumedAt: 100,
        attempts: 5,
      }),
    ).toBe(false);
    expect(
      isDeadLetteredDomainEvent({
        consumedAt: 0,
        attempts: 5,
        lastError: "still retrying",
      }),
    ).toBe(false);

    const ctx = await setupUsers();
    const now = Date.now();
    const fixture = await ctx.t.run(async (c) => {
      const organizationId = await c.db.insert("organizations", {
        name: "Inbox Outbox Projection Org",
        slug: "inbox-outbox-projection-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      const insertEvent = async (args: {
        eventType: string;
        consumedAt: number;
        attempts: number;
        lastError?: string;
        deadLetteredAt?: number;
      }) =>
        await c.db.insert("domainEvents", {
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
      return { organizationId, deadId, legacyDeadId };
    });

    const projection = await ctx.t.run((c) =>
      listDomainEventFailureProjectionForOrg(c, {
        organizationId: fixture.organizationId,
        scanLimit: 10,
        recentLimit: 1,
      }),
    );
    expect(projection.count).toBe(2);
    expect(projection.items.map((row) => row.eventId)).toEqual(
      expect.arrayContaining([fixture.deadId, fixture.legacyDeadId]),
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
        organizationId: fixture.organizationId,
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
      const eventTypeId = await c.db.insert("eventTypes", {
        organizationId,
        name: "Long Cursor Event",
        slug: "long-cursor-event",
        description: "long cursor fixture",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 100,
        visibility: "public",
        status: "active",
      });
      const eventSeriesId = await c.db.insert("eventSeries", {
        organizationId,
        eventTypeId,
        firstStartTime: now,
        firstEndTime: now + HOUR,
        mode: "single",
        status: "active",
      });
      const occurrenceIds: Array<Id<"occurrences">> = [];
      for (let index = 0; index < 51; index += 1) {
        const occurrenceId = await c.db.insert("occurrences", {
          organizationId,
          eventSeriesId,
          eventTypeId,
          startsAt: now + index * 60_000,
          endsAt: now + index * 60_000 + HOUR,
          capacity: 100,
          registeredCount: index === 0 ? 1 : 0,
          status: "scheduled",
          resourceIds: [],
          materialIds: [],
        });
        occurrenceIds.push(occurrenceId);
      }
      const firstOccurrenceId = occurrenceIds[0];
      if (firstOccurrenceId === undefined) {
        throw new Error("missing first occurrence id");
      }
      const firstOccurrence = await c.db.get("occurrences", firstOccurrenceId);
      if (!firstOccurrence) throw new Error("missing first occurrence");
      const registrationId = await c.db.insert("registrations", {
        organizationId,
        occurrenceId: firstOccurrence._id,
        eventTypeId,
        participantProfileId: ctx.harleyId,
        status: "registered",
      });
      const registration = await c.db.get("registrations", registrationId);
      if (!registration) throw new Error("missing registration");
      const lastQueuedOccurrenceId = occurrenceIds[49];
      if (lastQueuedOccurrenceId === undefined) {
        throw new Error("missing queued occurrence id");
      }
      const lastQueuedOccurrence = await c.db.get(
        "occurrences",
        lastQueuedOccurrenceId,
      );
      if (!lastQueuedOccurrence) throw new Error("missing queued occurrence");
      return {
        occurrenceIds,
        lastQueuedOccurrence,
        registration,
      };
    });

    const pageCursor = JSON.stringify({
      startsAt: fixture.lastQueuedOccurrence.startsAt,
      ...encodeCursorTimeFields(fixture.lastQueuedOccurrence._creationTime),
      id: fixture.lastQueuedOccurrence._id,
    });
    const seatCursor = encodeTimeIdCursor(fixture.registration);
    const stageCursor = JSON.stringify({
      kind: "reconciliation.occurrences.v1",
      queue: fixture.occurrenceIds.slice(0, 50),
      pageCursor,
      seatOccurrenceId: fixture.occurrenceIds[0],
      seatStatusIndex: 0,
      seatCursor,
      seatCount: 1,
      seatSnapshotRegisteredCount: 1,
    });
    expect(stageCursor.length).toBeGreaterThan(2_048);

    const report = await ctx.t.mutation(runReconciliationRef, {
      organizationId,
      now,
      fix: false,
      cursor: {
        organizationId,
        stages: ["occurrences"],
        stageCursor,
      },
    });
    expect(report.errors).toEqual([]);
    expect(report.seatUnresolved).toBe(0);
    expect(report.occurrencesChecked).toBe(50);
    expect(report.hasMore).toBe(true);
    expect(report.nextCursor?.stageCursor).toBeDefined();
  });
});
