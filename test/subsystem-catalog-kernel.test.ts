import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { loadBookingPriceBook } from "../convex/bookings/servicePricing";
import { applyStockDelta } from "../convex/catalog/materials";
import { toKernelBook } from "../convex/catalog/priceBooks";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import {
  flushScheduledFunctions,
  resolveTestSubject,
  setupUsers,
} from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Catalog fixtures create benign text content; text moderation itself is
// covered fail-closed in phase7ModerationQueue.test.ts.
enableUnmoderatedTextForTests();

const HOUR = 3_600_000;
const DAY = 86_400_000;
const MAX_SAFE = Number.MAX_SAFE_INTEGER;

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type Role = "owner" | "admin" | "staff" | "member";

function nextMonday9am(offsetMinutes = 480): number {
  const today = startOfDayWithOffset(Date.now(), offsetMinutes);
  const dow = weekdayWithOffset(today, offsetMinutes);
  const diff = (1 - dow + 7) % 7;
  let candidate = today + diff * DAY + 9 * HOUR;
  if (candidate <= Date.now()) candidate += 7 * DAY;
  return candidate;
}

async function createOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function profileIdBySubject(
  t: Ctx["t"],
  subject: string,
): Promise<Id<"userProfile">> {
  const profile = await t.run((c) =>
    c.db
      .query("userProfile")
      .withIndex("by_userId", (q) =>
        q.eq("userId", resolveTestSubject(t, subject)),
      )
      .first(),
  );
  if (!profile) throw new Error(`Missing profile ${subject}`);
  return profile._id;
}

async function addMembership(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
  role: Role,
): Promise<void> {
  await ctx.t.run((c) =>
    c.db.insert("memberships", {
      organizationId,
      userProfileId,
      role,
      status: "active",
    }),
  );
}

async function createActor(
  ctx: Ctx,
  userId: string,
  name: string,
  email: string,
  privileges: Array<"platform.admin" | "org.create"> = [],
) {
  const id = await ctx.t.run((c) =>
    c.db.insert("userProfile", {
      userId,
      name,
      email,
      privileges,
      accountStatus: "active",
    }),
  );
  return {
    id,
    t: ctx.t.withIdentity({ subject: userId, name }),
  };
}

interface InsertFileOptions {
  organizationId?: Id<"organizations">;
  moderationStatus?: Doc<"fileRecords">["moderationStatus"];
  status?: Doc<"fileRecords">["status"];
  uploadedBy?: Id<"userProfile">;
}

async function insertFile(
  t: Ctx["t"],
  uploaderId: Id<"userProfile">,
  name: string,
  mimeType = "image/png",
  options: InsertFileOptions = {},
): Promise<{ fileId: Id<"fileRecords">; storageId: Id<"_storage"> }> {
  return await t.run(async (c) => {
    const storageId = await c.storage.store(
      new Blob([name], { type: mimeType }),
    );
    const fileId = await c.db.insert("fileRecords", {
      ...(options.organizationId
        ? { organizationId: options.organizationId }
        : {}),
      storageId,
      originalName: name,
      mimeType,
      status: options.status ?? "pending",
      moderationStatus: options.moderationStatus ?? "clean",
      uploadedBy: options.uploadedBy ?? uploaderId,
    });
    return { fileId, storageId };
  });
}

async function auditRows(t: Ctx["t"], organizationId: Id<"organizations">) {
  return t.run((c) =>
    c.db
      .query("auditEvents")
      .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
      .collect(),
  );
}

async function insertEventTypeRaw(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    name: string;
    slug: string;
    status?: "active" | "archived";
    visibility?: "public" | "unlisted" | "private";
    priceBookId?: Id<"priceBooks">;
  },
): Promise<Id<"eventTypes">> {
  return await t.run((c) =>
    c.db.insert("eventTypes", {
      organizationId: args.organizationId,
      name: args.name,
      slug: args.slug,
      description: "regression fixture",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      visibility: args.visibility ?? "public",
      status: args.status ?? "active",
      ...(args.priceBookId ? { priceBookId: args.priceBookId } : {}),
    }),
  );
}

async function insertSeriesRaw(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
  eventTypeId: Id<"eventTypes">,
  startsAt: number,
): Promise<Id<"eventSeries">> {
  return await t.run((c) =>
    c.db.insert("eventSeries", {
      organizationId,
      eventTypeId,
      firstStartTime: startsAt,
      firstEndTime: startsAt + HOUR,
      status: "active",
      mode: "single",
    }),
  );
}

async function insertOccurrenceRaw(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    eventTypeId: Id<"eventTypes">;
    eventSeriesId: Id<"eventSeries">;
    startsAt: number;
    endsAt: number;
    status?: "scheduled" | "cancelled" | "completed";
    resourceIds?: Id<"catalogResources">[];
    materialIds?: Id<"catalogMaterials">[];
  },
): Promise<Id<"occurrences">> {
  return await t.run((c) =>
    c.db.insert("occurrences", {
      organizationId: args.organizationId,
      eventTypeId: args.eventTypeId,
      eventSeriesId: args.eventSeriesId,
      startsAt: args.startsAt,
      endsAt: args.endsAt,
      capacity: 5,
      registeredCount: 0,
      status: args.status ?? "scheduled",
      resourceIds: args.resourceIds ?? [],
      materialIds: args.materialIds ?? [],
    }),
  );
}

async function insertBookingRaw(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    participantProfileId: Id<"userProfile">;
    status?: Doc<"bookings">["status"];
  },
): Promise<Id<"bookings">> {
  return await t.run((c) =>
    c.db.insert("bookings", {
      organizationId: args.organizationId,
      kind: "service_job",
      participantProfileId: args.participantProfileId,
      title: "Regression booking",
      description: "fixture",
      notes: "",
      status: args.status ?? "approved",
      totalCents: 0,
      totalPaidCents: 0,
      stockAllocated: false,
    }),
  );
}

async function insertBookingLineRaw(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
    resourceId?: Id<"catalogResources">;
    startsAt: number;
    endsAt: number;
    quantity?: number;
  },
): Promise<Id<"bookingLines">> {
  return await t.run((c) =>
    c.db.insert("bookingLines", {
      organizationId: args.organizationId,
      bookingId: args.bookingId,
      itemId: "fab",
      description: "fixture line",
      startsAt: args.startsAt,
      endsAt: args.endsAt,
      ...(args.resourceId ? { resourceId: args.resourceId } : {}),
      quantity: args.quantity ?? 1,
      setupFeeCents: 0,
      timeCostCents: 0,
      materialCostCents: 0,
      lineTotalCents: 0,
      rateCents: 0,
      unitName: "hour",
      durationMinutes: 60,
    }),
  );
}

async function insertBookingMaterialRaw(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    bookingLineId: Id<"bookingLines">;
    materialId: Id<"catalogMaterials">;
    quantityMilli: number;
  },
): Promise<Id<"bookingMaterials">> {
  return await t.run((c) =>
    c.db.insert("bookingMaterials", {
      organizationId: args.organizationId,
      bookingLineId: args.bookingLineId,
      materialId: args.materialId,
      quantityMilli: args.quantityMilli,
      unitPriceCents: 100,
      lineCostCents: 0,
    }),
  );
}

async function makePriceBook(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  name: string,
  items: Array<{
    itemId: string;
    variantName?: string;
    kind: "flat" | "time";
    amountCents?: number;
    setupFeeCents?: number;
    timeRateCents?: number;
    unitName?: "minute" | "hour" | "day";
  }>,
  currency = "PHP",
): Promise<Id<"priceBooks">> {
  const { priceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBookWithItem,
    { organizationId, name, currency, items },
  );
  return priceBookId;
}

describe("subsystem catalog: resources", () => {
  test("resource CRUD validation, boundaries, audits, privacy, moderation and org isolation", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Resource Subsystem Lab");
    const otherOrganizationId = await createOrg(
      ctx,
      "Resource Subsystem Other",
    );
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const aeraId = await profileIdBySubject(ctx.t, "2");
    await addMembership(ctx, organizationId, harleyId, "member");
    await addMembership(ctx, organizationId, aeraId, "member");
    await addMembership(ctx, otherOrganizationId, harleyId, "member");

    const noAccess = await createActor(
      ctx,
      "resource-outsider",
      "Outsider",
      "outsider@example.test",
    );

    await expect(
      ctx.t.query(api.catalog.resources.listResources, { organizationId }),
    ).rejects.toThrow(/Unauthenticated/);
    await expect(
      ctx.t.mutation(api.catalog.resources.createResource, {
        organizationId,
        name: "Anon",
        category: "room",
        type: "space",
        description: "x",
        quantityTotal: 1,
      }),
    ).rejects.toThrow(/Unauthenticated/);
    await expect(
      noAccess.t.query(api.catalog.resources.listResources, { organizationId }),
    ).rejects.toThrow(/Not a member/);
    await expect(
      noAccess.t.mutation(api.catalog.resources.createResource, {
        organizationId,
        name: "Outsider",
        category: "room",
        type: "space",
        description: "x",
        quantityTotal: 1,
      }),
    ).rejects.toThrow(/Not a member/);
    await expect(
      ctx.tHarley.mutation(api.catalog.resources.createResource, {
        organizationId,
        name: "Member Denied",
        category: "room",
        type: "space",
        description: "x",
        quantityTotal: 1,
      }),
    ).rejects.toThrow(/insufficient-role/);

    const baseResource = {
      organizationId,
      name: "Room",
      category: "room",
      type: "space",
      description: "x",
      quantityTotal: 1,
    };
    for (const badQuantity of [0, -1, 1.5, MAX_SAFE + 1]) {
      await expect(
        ctx.tMaker.mutation(api.catalog.resources.createResource, {
          ...baseResource,
          quantityTotal: badQuantity,
        }),
      ).rejects.toThrow(/quantityTotal/);
    }
    for (const [field, value] of [
      ["name", "n".repeat(201)],
      ["category", "c".repeat(101)],
      ["type", "t".repeat(101)],
      ["description", "d".repeat(5001)],
    ] as const) {
      await expect(
        ctx.tMaker.mutation(api.catalog.resources.createResource, {
          ...baseResource,
          [field]: value,
        }),
      ).rejects.toThrow(new RegExp(field));
    }

    const maxedName = "n".repeat(200);
    const maxed = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: maxedName,
        category: "c".repeat(100),
        type: "t".repeat(100),
        description: "d".repeat(5000),
        quantityTotal: 2,
      },
    );
    const maxedDoc = await ctx.t.run((c) =>
      c.db.get("catalogResources", maxed.resourceId),
    );
    expect(maxedDoc).toMatchObject({
      organizationId,
      status: "available",
      quantityTotal: 2,
      imageFileIds: [],
      moderationStatus: "clean",
    });
    const auditsAfterCreate = await auditRows(ctx.t, organizationId);
    expect(auditsAfterCreate).toContainEqual(
      expect.objectContaining({
        action: "resource.created",
        targetType: "catalogResource",
        targetId: maxed.resourceId,
        actorProfileId: ctx.makerId,
        details: `${maxedName} files=0`,
      }),
    );

    // Platform-admin org member is staff-tier for catalog manage + reads.
    const aeraCreated = await ctx.tAera.mutation(
      api.catalog.resources.createResource,
      {
        ...baseResource,
        name: "Platform Admin Room",
        status: "maintenance",
      },
    );
    const aeraDoc = await ctx.t.run((c) =>
      c.db.get("catalogResources", aeraCreated.resourceId),
    );
    expect(aeraDoc?.status).toBe("maintenance");

    // Update permissions, cross-org isolation, validation, and audit details.
    await expect(
      ctx.tHarley.mutation(api.catalog.resources.updateResource, {
        organizationId,
        resourceId: maxed.resourceId,
        name: "Hijack",
      }),
    ).rejects.toThrow(/insufficient-role/);
    const otherResource = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        ...baseResource,
        organizationId: otherOrganizationId,
        name: "Other Org Resource",
      },
    );
    for (const call of [
      () =>
        ctx.tMaker.query(api.catalog.resources.getResource, {
          organizationId,
          resourceId: otherResource.resourceId,
        }),
      () =>
        ctx.tMaker.mutation(api.catalog.resources.updateResource, {
          organizationId,
          resourceId: otherResource.resourceId,
          name: "Hijack",
        }),
      () =>
        ctx.tMaker.mutation(api.catalog.resources.setResourceImages, {
          organizationId,
          resourceId: otherResource.resourceId,
          imageFileIds: [],
        }),
      () =>
        ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
          organizationId,
          resourceId: otherResource.resourceId,
        }),
    ]) {
      await expect(call()).rejects.toThrow(/not found in this organization/);
    }
    const auditCountBeforeEmpty = (await auditRows(ctx.t, organizationId))
      .length;
    await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
      organizationId,
      resourceId: maxed.resourceId,
    });
    expect((await auditRows(ctx.t, organizationId)).length).toBe(
      auditCountBeforeEmpty,
    );
    for (const bad of [0, -1, 1.25, MAX_SAFE + 1]) {
      await expect(
        ctx.tMaker.mutation(api.catalog.resources.updateResource, {
          organizationId,
          resourceId: maxed.resourceId,
          quantityTotal: bad,
        }),
      ).rejects.toThrow(/quantityTotal/);
    }
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.updateResource, {
        organizationId,
        resourceId: maxed.resourceId,
        description: "x".repeat(5001),
      }),
    ).rejects.toThrow(/description/);
    await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
      organizationId,
      resourceId: maxed.resourceId,
      name: "Renamed Room",
      description: "updated",
      category: "studio",
      type: "room-type",
      quantityTotal: 4,
    });
    const updatedDoc = await ctx.t.run((c) =>
      c.db.get("catalogResources", maxed.resourceId),
    );
    expect(updatedDoc).toMatchObject({
      name: "Renamed Room",
      description: "updated",
      category: "studio",
      type: "room-type",
      quantityTotal: 4,
    });
    const recentAudits = await auditRows(ctx.t, organizationId);
    expect(
      recentAudits.some(
        (row) =>
          row.action === "resource.updated" &&
          row.targetId === maxed.resourceId &&
          row.details === "name,category,type,description,quantityTotal",
      ),
    ).toBe(true);

    // DTO privacy/moderation visibility for members vs staff.
    const moderationTaskId = await ctx.t.run((c) =>
      c.db.insert("moderationTasks", {
        organizationId,
        targetType: "catalogResource",
        targetId: maxed.resourceId,
        texts: ["Renamed Room"],
        status: "pending",
        attempts: 0,
        nextAttemptAt: Date.now(),
      }),
    );
    await ctx.t.run((c) =>
      c.db.patch("catalogResources", maxed.resourceId, {
        moderationStatus: "pending",
        moderationCategory: "spam",
        moderationTaskId,
      }),
    );
    const cleanResource = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      { ...baseResource, name: "Clean Resource" },
    );
    await ctx.t.run((c) =>
      c.db.patch("catalogResources", cleanResource.resourceId, {
        moderationCategory: "misinfo",
      }),
    );
    const undefinedModerationId = await ctx.t.run((c) =>
      c.db.insert("catalogResources", {
        organizationId,
        name: "No Moderation State",
        category: "room",
        type: "space",
        description: "x",
        status: "available",
        quantityTotal: 1,
        imageFileIds: [],
      }),
    );
    const otherOrgRawId = await ctx.t.run((c) =>
      c.db.insert("catalogResources", {
        organizationId: otherOrganizationId,
        name: "Other Org Raw",
        category: "room",
        type: "space",
        description: "x",
        status: "available",
        quantityTotal: 1,
        imageFileIds: [],
        moderationStatus: "clean",
      }),
    );

    const staffGet = await ctx.tMaker.query(api.catalog.resources.getResource, {
      organizationId,
      resourceId: maxed.resourceId,
    });
    expect(staffGet).toMatchObject({
      moderationStatus: "pending",
      moderationCategory: "spam",
      moderationTaskId,
      quantityTotal: 4,
      images: [],
      imageUrls: [],
    });
    expect(staffGet).not.toHaveProperty("imageFileIds");
    expect(staffGet).not.toHaveProperty("storageId");
    const memberPendingGet = ctx.tHarley.query(
      api.catalog.resources.getResource,
      { organizationId, resourceId: maxed.resourceId },
    );
    await expect(memberPendingGet).rejects.toThrow(/not available/);
    const cleanStaff = await ctx.tMaker.query(
      api.catalog.resources.getResource,
      { organizationId, resourceId: cleanResource.resourceId },
    );
    expect(cleanStaff).toMatchObject({
      moderationStatus: "clean",
      moderationCategory: "misinfo",
    });
    const cleanMember = await ctx.tHarley.query(
      api.catalog.resources.getResource,
      { organizationId, resourceId: cleanResource.resourceId },
    );
    expect(cleanMember).not.toHaveProperty("moderationStatus");
    expect(cleanMember).not.toHaveProperty("moderationCategory");
    const undefMember = await ctx.tAera.query(
      api.catalog.resources.getResource,
      { organizationId, resourceId: undefinedModerationId },
    );
    expect(undefMember).not.toHaveProperty("moderationStatus");

    const memberList = await ctx.tHarley.query(
      api.catalog.resources.listResources,
      { organizationId },
    );
    const memberIds = memberList.map((row) => row._id);
    expect(memberIds).toContain(cleanResource.resourceId);
    // Strict gate: rows with legacy undefined moderationStatus stay hidden
    // from non-staff viewers even though staff can still inspect them above.
    expect(memberIds).not.toContain(undefinedModerationId);
    expect(memberIds).not.toContain(maxed.resourceId);
    expect(memberIds).not.toContain(otherOrgRawId);
    const staffList = await ctx.tMaker.query(
      api.catalog.resources.listResources,
      { organizationId },
    );
    const staffRow = staffList.find((row) => row._id === maxed.resourceId);
    expect(staffRow).toMatchObject({
      moderationStatus: "pending",
      moderationCategory: "spam",
      moderationTaskId,
    });
    expect(staffList.map((row) => row._id)).not.toContain(otherOrgRawId);

    // Org isolation for reads/lists.
    await expect(
      ctx.tHarley.query(api.catalog.resources.getResource, {
        organizationId: otherOrganizationId,
        resourceId: otherOrgRawId,
      }),
    ).resolves.toMatchObject({ _id: otherOrgRawId });
    const otherList = await ctx.tHarley.query(
      api.catalog.resources.listResources,
      { organizationId: otherOrganizationId },
    );
    expect(otherList.map((row) => row._id)).toEqual(
      expect.arrayContaining([otherResource.resourceId, otherOrgRawId]),
    );
    expect(otherList).toHaveLength(2);

    await flushScheduledFunctions(ctx.t);
  }, 20_000);

  test("resource committed usage guards quantity reductions/status transitions and ignores cancelled/historical usage", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Resource Usage Subsystem");
    const otherOrganizationId = await createOrg(ctx, "Resource Usage Other");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await addMembership(ctx, organizationId, harleyId, "member");

    const { resourceId } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: "Usage Tracked Resource",
        category: "room",
        type: "space",
        description: "x",
        quantityTotal: 5,
      },
    );
    const otherResource = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: "Other Resource",
        category: "room",
        type: "space",
        description: "x",
        quantityTotal: 1,
      },
    );
    const eventTypeId = await insertEventTypeRaw(ctx.t, {
      organizationId,
      name: "Usage Event Type",
      slug: "usage-event-type",
    });
    const now = Date.now();
    const seriesId = await insertSeriesRaw(
      ctx.t,
      organizationId,
      eventTypeId,
      now - HOUR,
    );

    // Ongoing occurrence (1) + overlapping active booking line (2) => peak 3.
    const ongoingOccurrence = await insertOccurrenceRaw(ctx.t, {
      organizationId,
      eventTypeId,
      eventSeriesId: seriesId,
      startsAt: now - 10 * 60_000,
      endsAt: now + 50 * 60_000,
      resourceIds: [resourceId],
    });
    const activeBooking = await insertBookingRaw(ctx.t, {
      organizationId,
      participantProfileId: harleyId,
      status: "approved",
    });
    await insertBookingLineRaw(ctx.t, {
      organizationId,
      bookingId: activeBooking,
      resourceId,
      startsAt: now - 20 * 60_000,
      endsAt: now + 40 * 60_000,
      quantity: 2,
    });
    // Disjoint future occurrence does not raise the peak above 3.
    const futureOccurrence = await insertOccurrenceRaw(ctx.t, {
      organizationId,
      eventTypeId,
      eventSeriesId: seriesId,
      startsAt: now + 2 * HOUR,
      endsAt: now + 3 * HOUR,
      resourceIds: [resourceId],
    });
    // Everything below must be ignored by committed-usage accounting.
    await insertOccurrenceRaw(ctx.t, {
      organizationId,
      eventTypeId,
      eventSeriesId: seriesId,
      startsAt: now - 10 * 60_000,
      endsAt: now + 30 * 60_000,
      status: "cancelled",
      resourceIds: [resourceId],
    });
    await insertOccurrenceRaw(ctx.t, {
      organizationId,
      eventTypeId,
      eventSeriesId: seriesId,
      startsAt: now - 2 * HOUR,
      endsAt: now - 30 * 60_000,
      status: "scheduled",
      resourceIds: [resourceId],
    });
    await insertOccurrenceRaw(ctx.t, {
      organizationId,
      eventTypeId,
      eventSeriesId: seriesId,
      startsAt: now - 10 * 60_000,
      endsAt: now + 1 * HOUR,
      status: "completed",
      resourceIds: [resourceId],
    });
    await insertOccurrenceRaw(ctx.t, {
      organizationId,
      eventTypeId,
      eventSeriesId: seriesId,
      startsAt: now - 10 * 60_000,
      endsAt: now + HOUR,
      resourceIds: [otherResource.resourceId],
    });

    const cancelledBooking = await insertBookingRaw(ctx.t, {
      organizationId,
      participantProfileId: harleyId,
      status: "cancelled",
    });
    await insertBookingLineRaw(ctx.t, {
      organizationId,
      bookingId: cancelledBooking,
      resourceId,
      startsAt: now - HOUR,
      endsAt: now + HOUR,
      quantity: 5,
    });
    const rejectedBooking = await insertBookingRaw(ctx.t, {
      organizationId,
      participantProfileId: harleyId,
      status: "rejected",
    });
    await insertBookingLineRaw(ctx.t, {
      organizationId,
      bookingId: rejectedBooking,
      resourceId,
      startsAt: now - HOUR,
      endsAt: now + HOUR,
      quantity: 5,
    });
    await insertBookingLineRaw(ctx.t, {
      organizationId,
      bookingId: activeBooking,
      resourceId,
      startsAt: now - 4 * HOUR,
      endsAt: now - 15 * 60_000,
      quantity: 4,
    });
    await insertBookingLineRaw(ctx.t, {
      organizationId,
      bookingId: activeBooking,
      resourceId,
      startsAt: now - HOUR,
      endsAt: now + HOUR,
      quantity: 0,
    });
    // Line whose booking was deleted is ignored (null booking).
    const deletedBooking = await insertBookingRaw(ctx.t, {
      organizationId,
      participantProfileId: harleyId,
    });
    await insertBookingLineRaw(ctx.t, {
      organizationId,
      bookingId: deletedBooking,
      resourceId,
      startsAt: now - HOUR,
      endsAt: now + HOUR,
      quantity: 4,
    });
    await ctx.t.run((c) => c.db.delete("bookings", deletedBooking));
    // Cross-org line and cross-org booking line are ignored.
    const otherOrgBooking = await insertBookingRaw(ctx.t, {
      organizationId: otherOrganizationId,
      participantProfileId: harleyId,
    });
    await insertBookingLineRaw(ctx.t, {
      organizationId: otherOrganizationId,
      bookingId: otherOrgBooking,
      resourceId,
      startsAt: now - HOUR,
      endsAt: now + HOUR,
      quantity: 9,
    });
    await insertBookingLineRaw(ctx.t, {
      organizationId,
      bookingId: otherOrgBooking,
      resourceId,
      startsAt: now - HOUR,
      endsAt: now + HOUR,
      quantity: 9,
    });

    // Peak 3 guards reductions and out-of-service transitions.
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.updateResource, {
        organizationId,
        resourceId,
        quantityTotal: 2,
      }),
    ).rejects.toThrow(/committed usage \(3\)/);
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.updateResource, {
        organizationId,
        resourceId,
        status: "unavailable",
      }),
    ).rejects.toThrow(/committed usage.*3/);
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.updateResource, {
        organizationId,
        resourceId,
        status: "maintenance",
      }),
    ).rejects.toThrow(/committed usage.*3/);
    await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
      organizationId,
      resourceId,
      quantityTotal: 3,
    });
    await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
      organizationId,
      resourceId,
      quantityTotal: 7,
    });
    await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
      organizationId,
      resourceId,
      status: "available",
      name: "Renamed While In Use",
    });

    // Invalid quantity and invalid occurrence windows fail closed.
    const invalidLine = await insertBookingLineRaw(ctx.t, {
      organizationId,
      bookingId: activeBooking,
      resourceId,
      startsAt: now - HOUR,
      endsAt: now + HOUR,
      quantity: -1,
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.updateResource, {
        organizationId,
        resourceId,
        quantityTotal: 2,
      }),
    ).rejects.toThrow(/invalid quantity/);
    await ctx.t.run((c) => c.db.delete("bookingLines", invalidLine));
    const badNow = Date.now();
    const badOccurrence = await insertOccurrenceRaw(ctx.t, {
      organizationId,
      eventTypeId,
      eventSeriesId: seriesId,
      startsAt: badNow + 2 * HOUR,
      endsAt: badNow + HOUR,
      resourceIds: [resourceId],
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.updateResource, {
        organizationId,
        resourceId,
        quantityTotal: 2,
      }),
    ).rejects.toThrow(/Invalid committed resource usage/);
    await ctx.t.run((c) => c.db.delete("occurrences", badOccurrence));

    // Cancelling usage releases the guards, and zero usage permits transitions.
    await ctx.t.run(async (c) => {
      await c.db.patch("occurrences", ongoingOccurrence, {
        status: "cancelled",
      });
      await c.db.patch("occurrences", futureOccurrence, {
        status: "cancelled",
      });
      const lines = await c.db
        .query("bookingLines")
        .withIndex("by_resource_start", (q) => q.eq("resourceId", resourceId))
        .collect();
      for (const line of lines) {
        if (line.organizationId === organizationId) {
          await c.db.delete("bookingLines", line._id);
        }
      }
    });
    await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
      organizationId,
      resourceId,
      quantityTotal: 1,
      status: "unavailable",
    });
    await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
      organizationId,
      resourceId,
      status: "maintenance",
    });
    await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
      organizationId,
      resourceId,
      status: "available",
    });
    await flushScheduledFunctions(ctx.t);
  }, 20_000);

  test("resource images enforce MIME allowlist, claims, ownership, replacement/release and DTO redaction", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Resource Image Subsystem");
    const otherOrganizationId = await createOrg(ctx, "Resource Image Other");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const aeraId = await profileIdBySubject(ctx.t, "2");
    await addMembership(ctx, organizationId, harleyId, "member");
    await addMembership(ctx, organizationId, aeraId, "member");

    const pdf = await insertFile(
      ctx.t,
      ctx.makerId,
      "spec.pdf",
      "application/pdf",
    );
    const video = await insertFile(ctx.t, ctx.makerId, "clip.mp4", "video/mp4");
    const uppercase = await insertFile(
      ctx.t,
      ctx.makerId,
      "UPPER.PNG",
      "IMAGE/PNG",
    );
    const r1 = await insertFile(ctx.t, ctx.makerId, "r1.png");
    const r2 = await insertFile(ctx.t, ctx.makerId, "r2.jpg", "image/jpeg");
    const r3 = await insertFile(ctx.t, ctx.makerId, "r3.webp", "image/webp");
    const pending = await insertFile(
      ctx.t,
      ctx.makerId,
      "pending.png",
      "image/png",
      {
        moderationStatus: "pending",
      },
    );
    const flagged = await insertFile(
      ctx.t,
      ctx.makerId,
      "flagged.png",
      "image/png",
      {
        moderationStatus: "flagged",
      },
    );
    const flaggedStatus = await insertFile(
      ctx.t,
      ctx.makerId,
      "flagged-status.png",
      "image/png",
      { status: "flagged" },
    );
    const failed = await insertFile(
      ctx.t,
      ctx.makerId,
      "failed.png",
      "image/png",
      {
        moderationStatus: "failed",
      },
    );
    const skipped = await insertFile(
      ctx.t,
      ctx.makerId,
      "skipped.png",
      "image/png",
      {
        moderationStatus: "skipped",
      },
    );
    const harleyOwned = await insertFile(
      ctx.t,
      harleyId,
      "harley.png",
      "image/png",
    );
    const crossOrgFile = await insertFile(
      ctx.t,
      ctx.makerId,
      "cross.png",
      "image/png",
      { organizationId: otherOrganizationId },
    );

    const createArgs = {
      organizationId,
      name: "Image Resource",
      category: "room",
      type: "space",
      description: "x",
      quantityTotal: 1,
    };
    for (const bad of [pdf, video]) {
      await expect(
        ctx.tMaker.mutation(api.catalog.resources.createResource, {
          ...createArgs,
          imageFileIds: [bad.fileId],
        }),
      ).rejects.toThrow(/image files/);
      const record = await ctx.t.run((c) =>
        c.db.get("fileRecords", bad.fileId),
      );
      expect(record).toMatchObject({ status: "pending" });
      expect(record?.claimedById).toBeUndefined();
    }
    for (const [file, pattern] of [
      [pending, /still being moderated/],
      [flagged, /flagged/],
      [flaggedStatus, /flagged/],
      [failed, /moderation failed/],
      [skipped, /skipped/],
      [crossOrgFile, /different organization/],
    ] as const) {
      await expect(
        ctx.tMaker.mutation(api.catalog.resources.createResource, {
          ...createArgs,
          imageFileIds: [file.fileId],
        }),
      ).rejects.toThrow(pattern);
    }
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.createResource, {
        ...createArgs,
        imageFileIds: [harleyOwned.fileId],
      }),
    ).rejects.toThrow(/did not upload/);
    // Failed image creation rolls back the resource entirely.
    const afterFailures = await ctx.tMaker.query(
      api.catalog.resources.listResources,
      { organizationId },
    );
    expect(afterFailures).toEqual([]);

    // Platform admin may claim another user's personal file (tags org).
    const adminCreated = await ctx.tAera.mutation(
      api.catalog.resources.createResource,
      {
        ...createArgs,
        name: "Admin Claimed",
        imageFileIds: [harleyOwned.fileId],
      },
    );
    const harleyOwnedAfter = await ctx.t.run((c) =>
      c.db.get("fileRecords", harleyOwned.fileId),
    );
    expect(harleyOwnedAfter).toMatchObject({
      status: "claimed",
      claimedByType: "catalogResource",
      claimedById: adminCreated.resourceId,
      organizationId,
    });

    // Uppercase image MIME accepted; duplicates deduped while preserving order.
    const { resourceId } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        ...createArgs,
        name: "Multi Image Room",
        imageFileIds: [uppercase.fileId, r2.fileId, r1.fileId, r2.fileId],
      },
    );
    const doc = await ctx.t.run((c) =>
      c.db.get("catalogResources", resourceId),
    );
    expect(doc?.imageFileIds).toEqual([
      uppercase.storageId,
      r2.storageId,
      r1.storageId,
    ]);
    const dto = await ctx.tHarley.query(api.catalog.resources.getResource, {
      organizationId,
      resourceId,
    });
    expect(dto.images.map((image) => image.fileId)).toEqual([
      uppercase.fileId,
      r2.fileId,
      r1.fileId,
    ]);
    expect(dto.imageUrls).toHaveLength(3);
    expect(dto.images[0]).not.toHaveProperty("storageId");
    expect(dto).not.toHaveProperty("imageFileIds");

    // Idempotent same-entity re-claim keeps the file claimed.
    await ctx.tMaker.mutation(api.catalog.resources.setResourceImages, {
      organizationId,
      resourceId,
      imageFileIds: [uppercase.fileId, r2.fileId, r1.fileId],
    });
    const stillClaimed = await ctx.t.run((c) =>
      c.db.get("fileRecords", r2.fileId),
    );
    expect(stillClaimed).toMatchObject({
      status: "claimed",
      claimedById: resourceId,
    });

    // Replacing releases old claims and claims the replacement.
    await ctx.tMaker.mutation(api.catalog.resources.setResourceImages, {
      organizationId,
      resourceId,
      imageFileIds: [r2.fileId, r3.fileId],
    });
    const releasedR1 = await ctx.t.run((c) =>
      c.db.get("fileRecords", r1.fileId),
    );
    const releasedUpper = await ctx.t.run((c) =>
      c.db.get("fileRecords", uppercase.fileId),
    );
    expect(releasedR1).toMatchObject({ status: "pending" });
    expect(releasedR1?.claimedByType).toBeUndefined();
    expect(releasedUpper).toMatchObject({ status: "pending" });
    const keptR2 = await ctx.t.run((c) => c.db.get("fileRecords", r2.fileId));
    expect(keptR2).toMatchObject({
      status: "claimed",
      claimedById: resourceId,
    });
    const claimedR3 = await ctx.t.run((c) =>
      c.db.get("fileRecords", r3.fileId),
    );
    expect(claimedR3).toMatchObject({
      status: "claimed",
      claimedByType: "catalogResource",
      claimedById: resourceId,
    });

    // Failed replacement rejects and leaves existing claims intact.
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.setResourceImages, {
        organizationId,
        resourceId,
        imageFileIds: [pdf.fileId],
      }),
    ).rejects.toThrow(/image files/);
    // Already-claimed file by another entity cannot be stolen (maker-owned file).
    const preClaimedFile = await insertFile(ctx.t, ctx.makerId, "pre.png");
    const { resourceId: preClaimOwner } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        ...createArgs,
        name: "Preclaim Owner",
        imageFileIds: [preClaimedFile.fileId],
      },
    );
    expect(preClaimOwner).toBeTruthy();
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.setResourceImages, {
        organizationId,
        resourceId,
        imageFileIds: [preClaimedFile.fileId],
      }),
    ).rejects.toThrow(/already been claimed/);
    const r2Still = await ctx.t.run((c) => c.db.get("fileRecords", r2.fileId));
    expect(r2Still).toMatchObject({
      status: "claimed",
      claimedById: resourceId,
    });

    // Tampered claim ownership is not released during replacement.
    await ctx.t.run((c) =>
      c.db.patch("fileRecords", r2.fileId, {
        claimedByType: "catalogMaterial",
      }),
    );
    await ctx.tMaker.mutation(api.catalog.resources.setResourceImages, {
      organizationId,
      resourceId,
      imageFileIds: [r3.fileId],
    });
    const tamperedR2 = await ctx.t.run((c) =>
      c.db.get("fileRecords", r2.fileId),
    );
    expect(tamperedR2).toMatchObject({
      status: "claimed",
      claimedByType: "catalogMaterial",
    });
    const keptR3 = await ctx.t.run((c) => c.db.get("fileRecords", r3.fileId));
    expect(keptR3).toMatchObject({
      status: "claimed",
      claimedById: resourceId,
    });

    // Clearing images releases the remaining matching claim and audits.
    await ctx.tMaker.mutation(api.catalog.resources.setResourceImages, {
      organizationId,
      resourceId,
      imageFileIds: [],
    });
    const releasedR3 = await ctx.t.run((c) =>
      c.db.get("fileRecords", r3.fileId),
    );
    expect(releasedR3).toMatchObject({ status: "pending" });
    const stillTamperedR2 = await ctx.t.run((c) =>
      c.db.get("fileRecords", r2.fileId),
    );
    expect(stillTamperedR2?.status).toBe("claimed");
    const audits = await auditRows(ctx.t, organizationId);
    expect(
      audits.some(
        (row) =>
          row.action === "resource.imagesUpdated" &&
          row.targetId === resourceId &&
          row.details === "files=0",
      ),
    ).toBe(true);

    // Dangling/ineligible image records are omitted from DTOs.
    const danglingStorage = await ctx.t.run((c) =>
      c.storage.store(new Blob(["x"], { type: "image/png" })),
    );
    const { resourceId: danglingResource } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        ...createArgs,
        name: "Dangling Images Room",
      },
    );
    await ctx.t.run((c) =>
      c.db.patch("catalogResources", danglingResource, {
        imageFileIds: [
          danglingStorage,
          pending.storageId,
          flagged.storageId,
          r1.storageId,
        ],
      }),
    );
    const redacted = await ctx.tMaker.query(api.catalog.resources.getResource, {
      organizationId,
      resourceId: danglingResource,
    });
    expect(redacted.images.map((image) => image.fileId)).toEqual([r1.fileId]);
    expect(redacted.imageUrls).toHaveLength(1);

    // Deleting a resource releases its claimed image.
    const r1Claim = await insertFile(ctx.t, ctx.makerId, "r1b.png");
    const { resourceId: deleteImageResource } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        ...createArgs,
        name: "Delete Image Room",
        imageFileIds: [r1Claim.fileId],
      },
    );
    await ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
      organizationId,
      resourceId: deleteImageResource,
    });
    const releasedOnDelete = await ctx.t.run((c) =>
      c.db.get("fileRecords", r1Claim.fileId),
    );
    expect(releasedOnDelete).toMatchObject({ status: "pending" });
    expect(
      (await auditRows(ctx.t, organizationId)).some(
        (row) =>
          row.action === "resource.deleted" &&
          row.targetId === deleteImageResource,
      ),
    ).toBe(true);

    await flushScheduledFunctions(ctx.t);
  }, 20_000);

  test("resource deletion guards joins, active booking lines, occurrences and cross-org references", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Resource Delete Subsystem");
    const otherOrganizationId = await createOrg(ctx, "Resource Delete Other");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await addMembership(ctx, organizationId, harleyId, "member");

    const makeResource = async (name: string) =>
      (
        await ctx.tMaker.mutation(api.catalog.resources.createResource, {
          organizationId,
          name,
          category: "room",
          type: "space",
          description: "x",
          quantityTotal: 1,
        })
      ).resourceId;

    // Event type joins block regardless of active/archived status.
    const joinedActive = await makeResource("Joined Active");
    const joinedArchived = await makeResource("Joined Archived");
    const danglingJoin = await makeResource("Dangling Join");
    const crossOrgJoin = await makeResource("Cross Org Join");
    const activeType = await insertEventTypeRaw(ctx.t, {
      organizationId,
      name: "Active Link",
      slug: "active-link",
    });
    const archivedType = await insertEventTypeRaw(ctx.t, {
      organizationId,
      name: "Archived Link",
      slug: "archived-link",
      status: "archived",
    });
    const otherType = await insertEventTypeRaw(ctx.t, {
      organizationId: otherOrganizationId,
      name: "Other Link",
      slug: "other-link",
    });
    const danglingType = await insertEventTypeRaw(ctx.t, {
      organizationId,
      name: "Dangling Link",
      slug: "dangling-link",
    });
    await ctx.t.run(async (c) => {
      await c.db.insert("eventTypeResources", {
        eventTypeId: activeType,
        resourceId: joinedActive,
      });
      await c.db.insert("eventTypeResources", {
        eventTypeId: archivedType,
        resourceId: joinedArchived,
      });
      await c.db.insert("eventTypeResources", {
        eventTypeId: danglingType,
        resourceId: danglingJoin,
      });
      await c.db.insert("eventTypeResources", {
        eventTypeId: otherType,
        resourceId: crossOrgJoin,
      });
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
        organizationId,
        resourceId: joinedActive,
      }),
    ).rejects.toThrow(/event type/);
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
        organizationId,
        resourceId: joinedArchived,
      }),
    ).rejects.toThrow(/event type/);
    await ctx.t.run((c) => c.db.delete("eventTypes", danglingType));
    await ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
      organizationId,
      resourceId: danglingJoin,
    });
    await ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
      organizationId,
      resourceId: crossOrgJoin,
    });

    // Booking lines: active/cancelled/rejected/missing booking/wrong org.
    const now = Date.now();
    const start = nextMonday9am();
    const booked = await makeResource("Booked Resource");
    const activeBooking = await insertBookingRaw(ctx.t, {
      organizationId,
      participantProfileId: harleyId,
      status: "approved",
    });
    await insertBookingLineRaw(ctx.t, {
      organizationId,
      bookingId: activeBooking,
      resourceId: booked,
      startsAt: now - 3 * HOUR,
      endsAt: now - 2 * HOUR,
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
        organizationId,
        resourceId: booked,
      }),
    ).rejects.toThrow(/booking lines/);
    // Cancelled booking line is ignored.
    const cancelledResource = await makeResource("Cancelled Line Resource");
    const cancelledBooking = await insertBookingRaw(ctx.t, {
      organizationId,
      participantProfileId: harleyId,
      status: "cancelled",
    });
    await insertBookingLineRaw(ctx.t, {
      organizationId,
      bookingId: cancelledBooking,
      resourceId: cancelledResource,
      startsAt: start,
      endsAt: start + HOUR,
    });
    // Second line for the same booking exercises the negative cache lookup branch.
    await insertBookingLineRaw(ctx.t, {
      organizationId,
      bookingId: cancelledBooking,
      resourceId: cancelledResource,
      startsAt: start + 2 * HOUR,
      endsAt: start + 3 * HOUR,
    });
    await ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
      organizationId,
      resourceId: cancelledResource,
    });
    // Line pointing at a deleted booking blocks deletion.
    const missingBookingResource = await makeResource(
      "Missing Booking Resource",
    );
    const missingBooking = await insertBookingRaw(ctx.t, {
      organizationId,
      participantProfileId: harleyId,
    });
    await insertBookingLineRaw(ctx.t, {
      organizationId,
      bookingId: missingBooking,
      resourceId: missingBookingResource,
      startsAt: start,
      endsAt: start + HOUR,
    });
    await ctx.t.run((c) => c.db.delete("bookings", missingBooking));
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
        organizationId,
        resourceId: missingBookingResource,
      }),
    ).rejects.toThrow(/booking lines/);
    // Cross-org booking line is ignored.
    const crossOrgLineResource = await makeResource("Cross Org Line Resource");
    const otherOrgBooking = await insertBookingRaw(ctx.t, {
      organizationId: otherOrganizationId,
      participantProfileId: harleyId,
    });
    await insertBookingLineRaw(ctx.t, {
      organizationId: otherOrganizationId,
      bookingId: otherOrgBooking,
      resourceId: crossOrgLineResource,
      startsAt: start,
      endsAt: start + HOUR,
    });
    await ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
      organizationId,
      resourceId: crossOrgLineResource,
    });
    // Rejected booking line is ignored.
    const rejectedResource = await makeResource("Rejected Line Resource");
    const rejectedBooking = await insertBookingRaw(ctx.t, {
      organizationId,
      participantProfileId: harleyId,
      status: "rejected",
    });
    await insertBookingLineRaw(ctx.t, {
      organizationId,
      bookingId: rejectedBooking,
      resourceId: rejectedResource,
      startsAt: start,
      endsAt: start + HOUR,
    });
    await ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
      organizationId,
      resourceId: rejectedResource,
    });

    // Occurrence guards: future/ongoing/completed future block; cancelled/past/other-resource ignored.
    const eventTypeId = await insertEventTypeRaw(ctx.t, {
      organizationId,
      name: "Delete Occurrence Type",
      slug: "delete-occurrence-type",
    });
    const seriesId = await insertSeriesRaw(
      ctx.t,
      organizationId,
      eventTypeId,
      start,
    );
    const occBlocked = await makeResource("Occ Blocked");
    await insertOccurrenceRaw(ctx.t, {
      organizationId,
      eventTypeId,
      eventSeriesId: seriesId,
      startsAt: start,
      endsAt: start + HOUR,
      resourceIds: [occBlocked],
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
        organizationId,
        resourceId: occBlocked,
      }),
    ).rejects.toThrow(/upcoming occurrences/);

    const occOngoing = await makeResource("Occ Ongoing");
    await insertOccurrenceRaw(ctx.t, {
      organizationId,
      eventTypeId,
      eventSeriesId: seriesId,
      startsAt: now - 30 * 60_000,
      endsAt: now + 30 * 60_000,
      resourceIds: [occOngoing],
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
        organizationId,
        resourceId: occOngoing,
      }),
    ).rejects.toThrow(/upcoming occurrences/);

    const occCompleted = await makeResource("Occ Completed");
    await insertOccurrenceRaw(ctx.t, {
      organizationId,
      eventTypeId,
      eventSeriesId: seriesId,
      startsAt: start,
      endsAt: start + HOUR,
      status: "completed",
      resourceIds: [occCompleted],
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
        organizationId,
        resourceId: occCompleted,
      }),
    ).rejects.toThrow(/upcoming occurrences/);

    const occIgnored = await makeResource("Occ Ignored");
    await insertOccurrenceRaw(ctx.t, {
      organizationId,
      eventTypeId,
      eventSeriesId: seriesId,
      startsAt: start,
      endsAt: start + HOUR,
      status: "cancelled",
      resourceIds: [occIgnored],
    });
    await insertOccurrenceRaw(ctx.t, {
      organizationId,
      eventTypeId,
      eventSeriesId: seriesId,
      startsAt: now - 3 * HOUR,
      endsAt: now - 2 * HOUR,
      status: "scheduled",
      resourceIds: [occIgnored],
    });
    const otherResourceOcc = await makeResource("Other Resource Occ");
    await insertOccurrenceRaw(ctx.t, {
      organizationId,
      eventTypeId,
      eventSeriesId: seriesId,
      startsAt: start,
      endsAt: start + HOUR,
      resourceIds: [otherResourceOcc],
    });
    await ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
      organizationId,
      resourceId: occIgnored,
    });
    const memberDeniedDelete = await makeResource("Member Delete Denied");
    await expect(
      ctx.tHarley.mutation(api.catalog.resources.deleteResource, {
        organizationId,
        resourceId: memberDeniedDelete,
      }),
    ).rejects.toThrow(/insufficient-role/);
    await ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
      organizationId,
      resourceId: memberDeniedDelete,
    });

    await flushScheduledFunctions(ctx.t);
  }, 20_000);

  test("resource delete and committed usage scans fail closed on overflow limits", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Resource Overflow Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");

    // Delete guards: >1000 event type joins.
    const joinOverflow = (
      await ctx.tMaker.mutation(api.catalog.resources.createResource, {
        organizationId,
        name: "Join Overflow",
        category: "room",
        type: "space",
        description: "x",
        quantityTotal: 1,
      })
    ).resourceId;
    const eventTypeId = await insertEventTypeRaw(ctx.t, {
      organizationId,
      name: "Overflow Type",
      slug: "overflow-type",
    });
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 1001; i++) {
        await c.db.insert("eventTypeResources", {
          eventTypeId,
          resourceId: joinOverflow,
        });
      }
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
        organizationId,
        resourceId: joinOverflow,
      }),
    ).rejects.toThrow(/Too many event type references/);

    // Delete guards: >1000 booking lines.
    const lineOverflow = (
      await ctx.tMaker.mutation(api.catalog.resources.createResource, {
        organizationId,
        name: "Line Overflow",
        category: "room",
        type: "space",
        description: "x",
        quantityTotal: 1,
      })
    ).resourceId;
    const bookingId = await insertBookingRaw(ctx.t, {
      organizationId,
      participantProfileId: harleyId,
    });
    const now = Date.now();
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 1001; i++) {
        await c.db.insert("bookingLines", {
          organizationId,
          bookingId,
          itemId: "fab",
          description: "overflow",
          startsAt: now + i * 1000,
          endsAt: now + i * 1000 + 1000,
          resourceId: lineOverflow,
          quantity: 1,
          setupFeeCents: 0,
          timeCostCents: 0,
          materialCostCents: 0,
          lineTotalCents: 0,
          rateCents: 0,
          unitName: "hour",
          durationMinutes: 1,
        });
      }
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
        organizationId,
        resourceId: lineOverflow,
      }),
    ).rejects.toThrow(/Too many booking lines/);

    // Delete guards: >1000 occurrences org scan.
    const occOverflow = (
      await ctx.tMaker.mutation(api.catalog.resources.createResource, {
        organizationId,
        name: "Occurrence Overflow",
        category: "room",
        type: "space",
        description: "x",
        quantityTotal: 1,
      })
    ).resourceId;
    const seriesId = await insertSeriesRaw(
      ctx.t,
      organizationId,
      eventTypeId,
      now,
    );
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 1001; i++) {
        await c.db.insert("occurrences", {
          organizationId,
          eventTypeId,
          eventSeriesId: seriesId,
          startsAt: now + 2 * HOUR + i * 1000,
          endsAt: now + 3 * HOUR + i * 1000,
          capacity: 5,
          registeredCount: 0,
          status: "scheduled",
          resourceIds: [occOverflow],
          materialIds: [],
        });
      }
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.deleteResource, {
        organizationId,
        resourceId: occOverflow,
      }),
    ).rejects.toThrow(/Too many occurrences/);

    // Committed usage scans: >1000 occurrences on an update reduction.
    const updateOccResource = (
      await ctx.tMaker.mutation(api.catalog.resources.createResource, {
        organizationId,
        name: "Update Occ Overflow",
        category: "room",
        type: "space",
        description: "x",
        quantityTotal: 2,
      })
    ).resourceId;
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.updateResource, {
        organizationId,
        resourceId: updateOccResource,
        quantityTotal: 1,
      }),
    ).rejects.toThrow(/Too many occurrences to validate resource capacity/);

    // Committed usage scans: >1000 booking lines on an update reduction.
    // Remove the occurrence rows for this org so only line overflow triggers.
    await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("occurrences")
        .withIndex("by_org_start", (q) =>
          q.eq("organizationId", organizationId),
        )
        .collect();
      for (const row of rows) await c.db.delete("occurrences", row._id);
    });
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 1001; i++) {
        await c.db.insert("bookingLines", {
          organizationId,
          bookingId,
          itemId: "fab",
          description: "overflow update",
          startsAt: now + i * 1000,
          endsAt: now + i * 1000 + 1000,
          resourceId: updateOccResource,
          quantity: 1,
          setupFeeCents: 0,
          timeCostCents: 0,
          materialCostCents: 0,
          lineTotalCents: 0,
          rateCents: 0,
          unitName: "hour",
          durationMinutes: 1,
        });
      }
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.updateResource, {
        organizationId,
        resourceId: updateOccResource,
        quantityTotal: 1,
      }),
    ).rejects.toThrow(/Too many booking lines to validate resource capacity/);

    // Using the second org's type avoids any accidental join dependence.
    // Resource list caps at 500 rows.
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 505; i++) {
        await c.db.insert("catalogResources", {
          organizationId,
          name: `Cap Resource ${i}`,
          category: "room",
          type: "space",
          description: "cap",
          status: "available",
          quantityTotal: 1,
          imageFileIds: [],
        });
      }
    });
    const cappedResources = await ctx.tMaker.query(
      api.catalog.resources.listResources,
      { organizationId },
    );
    expect(cappedResources).toHaveLength(500);
    await flushScheduledFunctions(ctx.t);
  }, 30_000);
});

describe("subsystem catalog: materials", () => {
  test("material CRUD validation, initial ledger, staff/member DTO privacy, audits and moderation", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Material Subsystem Lab");
    const otherOrganizationId = await createOrg(
      ctx,
      "Material Subsystem Other",
    );
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const aeraId = await profileIdBySubject(ctx.t, "2");
    await addMembership(ctx, organizationId, harleyId, "member");
    await addMembership(ctx, organizationId, aeraId, "member");

    const baseMaterial = {
      organizationId,
      name: "PLA Filament",
      category: "Filament",
      unit: "g",
      initialStockMilli: 1000,
    };
    await expect(
      ctx.tHarley.mutation(api.catalog.materials.createMaterial, baseMaterial),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.t.mutation(api.catalog.materials.createMaterial, baseMaterial),
    ).rejects.toThrow(/Unauthenticated/);
    for (const bad of [-1, 1.5, MAX_SAFE + 1]) {
      await expect(
        ctx.tMaker.mutation(api.catalog.materials.createMaterial, {
          ...baseMaterial,
          initialStockMilli: bad,
        }),
      ).rejects.toThrow(/initialStockMilli/);
      for (const field of [
        "reorderThresholdMilli",
        "unitPriceCents",
        "costPerUnitCents",
      ] as const) {
        await expect(
          ctx.tMaker.mutation(api.catalog.materials.createMaterial, {
            ...baseMaterial,
            [field]: bad,
          }),
        ).rejects.toThrow(new RegExp(field));
      }
    }
    for (const [field, value] of [
      ["name", "n".repeat(201)],
      ["category", "c".repeat(101)],
      ["unit", "u".repeat(51)],
      ["color", "c".repeat(101)],
    ] as const) {
      await expect(
        ctx.tMaker.mutation(api.catalog.materials.createMaterial, {
          ...baseMaterial,
          [field]: value,
        }),
      ).rejects.toThrow(new RegExp(field));
    }

    // Exact boundary text lengths and zero initial stock are valid.
    const maxedName = "m".repeat(200);
    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: maxedName,
        category: "c".repeat(100),
        unit: "u".repeat(50),
        color: "k".repeat(100),
        initialStockMilli: 0,
        reorderThresholdMilli: 0,
        unitPriceCents: 0,
        costPerUnitCents: 0,
      },
    );
    const maxedDoc = await ctx.t.run((c) =>
      c.db.get("catalogMaterials", materialId),
    );
    expect(maxedDoc).toMatchObject({
      organizationId,
      currentStockMilli: 0,
      reorderThresholdMilli: 0,
      unitPriceCents: 0,
      costPerUnitCents: 0,
      moderationStatus: "clean",
    });
    const movements = await ctx.tMaker.query(
      api.catalog.materials.listStockMovements,
      { organizationId, materialId },
    );
    expect(movements).toHaveLength(1);
    expect(movements[0]).toMatchObject({
      deltaMilli: 0,
      reason: "initial",
      organizationId,
      actorProfileId: ctx.makerId,
    });
    expect(await auditRows(ctx.t, organizationId)).toContainEqual(
      expect.objectContaining({
        action: "material.created",
        targetType: "catalogMaterial",
        targetId: materialId,
        details: maxedName,
        actorProfileId: ctx.makerId,
      }),
    );

    // Update validation + empty update audit semantics.
    await expect(
      ctx.tHarley.mutation(api.catalog.materials.updateMaterial, {
        organizationId,
        materialId,
        name: "Nope",
      }),
    ).rejects.toThrow(/insufficient-role/);
    const otherMaterial = (
      await ctx.tMaker.mutation(api.catalog.materials.createMaterial, {
        ...baseMaterial,
        organizationId: otherOrganizationId,
      })
    ).materialId;
    const auditBeforeEmpty = (await auditRows(ctx.t, organizationId)).length;
    await ctx.tMaker.mutation(api.catalog.materials.updateMaterial, {
      organizationId,
      materialId,
    });
    expect((await auditRows(ctx.t, organizationId)).length).toBe(
      auditBeforeEmpty,
    );
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.updateMaterial, {
        organizationId,
        materialId: otherMaterial,
        name: "Hijack",
      }),
    ).rejects.toThrow(/not found in this organization/);
    for (const bad of [-1, 0.5, MAX_SAFE + 1]) {
      for (const field of [
        "reorderThresholdMilli",
        "unitPriceCents",
        "costPerUnitCents",
      ] as const) {
        await expect(
          ctx.tMaker.mutation(api.catalog.materials.updateMaterial, {
            organizationId,
            materialId,
            [field]: bad,
          }),
        ).rejects.toThrow(new RegExp(field));
      }
    }
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.updateMaterial, {
        organizationId,
        materialId,
        color: "c".repeat(101),
      }),
    ).rejects.toThrow(/color/);

    const richMaterial = (
      await ctx.tMaker.mutation(api.catalog.materials.createMaterial, {
        organizationId,
        name: "Rich Material",
        category: "Filament",
        unit: "g",
        initialStockMilli: 5000,
        reorderThresholdMilli: 1000,
        unitPriceCents: 250,
        costPerUnitCents: 100,
        color: "red",
      })
    ).materialId;
    await ctx.tMaker.mutation(api.catalog.materials.updateMaterial, {
      organizationId,
      materialId: richMaterial,
      name: "Rich Material Updated",
      reorderThresholdMilli: 5000,
      category: "Powder",
      unit: "kg",
      unitPriceCents: 300,
      costPerUnitCents: 120,
      color: "blue",
    });
    const updated = await ctx.t.run((c) =>
      c.db.get("catalogMaterials", richMaterial),
    );
    expect(updated).toMatchObject({
      name: "Rich Material Updated",
      reorderThresholdMilli: 5000,
      category: "Powder",
      unit: "kg",
      unitPriceCents: 300,
      costPerUnitCents: 120,
      color: "blue",
    });
    const updatedAudits = await auditRows(ctx.t, organizationId);
    expect(
      updatedAudits.some(
        (row) =>
          row.action === "material.updated" &&
          row.targetId === richMaterial &&
          row.details ===
            "name,category,unit,reorderThresholdMilli,unitPriceCents,costPerUnitCents,color",
      ),
    ).toBe(true);

    // Staff DTO includes stock/cost/threshold; member DTO strips them and moderation.
    const staffDto = await ctx.tMaker.query(api.catalog.materials.getMaterial, {
      organizationId,
      materialId: richMaterial,
    });
    expect(staffDto).toMatchObject({
      _id: richMaterial,
      name: "Rich Material Updated",
      category: "Powder",
      unit: "kg",
      status: "LOW_STOCK",
      unitPriceCents: 300,
      color: "blue",
      imageUrl: null,
      image: null,
      currentStockMilli: 5000,
      reorderThresholdMilli: 5000,
      costPerUnitCents: 120,
      moderationStatus: "clean",
    });
    const memberDto = await ctx.tHarley.query(
      api.catalog.materials.getMaterial,
      { organizationId, materialId: richMaterial },
    );
    expect(memberDto).toMatchObject({
      status: "LOW_STOCK",
      unitPriceCents: 300,
      color: "blue",
      imageUrl: null,
      image: null,
    });
    expect(memberDto).not.toHaveProperty("currentStockMilli");
    expect(memberDto).not.toHaveProperty("reorderThresholdMilli");
    expect(memberDto).not.toHaveProperty("costPerUnitCents");
    expect(memberDto).not.toHaveProperty("moderationStatus");
    expect(memberDto).not.toHaveProperty("imageFileId");

    // Optional DTO fields serialize as null when unset.
    const staffMaxed = await ctx.tMaker.query(
      api.catalog.materials.getMaterial,
      { organizationId, materialId },
    );
    expect(staffMaxed).toMatchObject({
      status: "OUT_OF_STOCK",
      currentStockMilli: 0,
      reorderThresholdMilli: 0,
      costPerUnitCents: 0,
      unitPriceCents: 0,
      color: "k".repeat(100),
    });
    const sparse = (
      await ctx.tMaker.mutation(api.catalog.materials.createMaterial, {
        ...baseMaterial,
        organizationId,
        name: "Sparse Material",
      })
    ).materialId;
    const sparseStaff = await ctx.tMaker.query(
      api.catalog.materials.getMaterial,
      { organizationId, materialId: sparse },
    );
    expect(sparseStaff).toMatchObject({
      reorderThresholdMilli: null,
      unitPriceCents: null,
      costPerUnitCents: null,
      color: null,
      status: "IN_STOCK",
    });
    const sparseMember = await ctx.tHarley.query(
      api.catalog.materials.getMaterial,
      { organizationId, materialId: sparse },
    );
    expect(sparseMember).toMatchObject({ unitPriceCents: null, color: null });

    // Moderation-hidden material privacy/filtering.
    const pendingId = await ctx.t.run((c) =>
      c.db.insert("catalogMaterials", {
        organizationId,
        name: "Pending Material",
        category: "Resin",
        unit: "ml",
        currentStockMilli: 100,
        moderationStatus: "pending",
        moderationCategory: "violence",
      }),
    );
    await ctx.t.run((c) =>
      c.db.patch("catalogMaterials", sparse, {
        moderationStatus: "clean",
        moderationCategory: "misinfo",
      }),
    );
    await expect(
      ctx.tHarley.query(api.catalog.materials.getMaterial, {
        organizationId,
        materialId: pendingId,
      }),
    ).rejects.toThrow(/not available/);
    const pendingStaff = await ctx.tMaker.query(
      api.catalog.materials.getMaterial,
      { organizationId, materialId: pendingId },
    );
    expect(pendingStaff).toMatchObject({
      moderationStatus: "pending",
      moderationCategory: "violence",
    });
    const sparseStaff2 = await ctx.tMaker.query(
      api.catalog.materials.getMaterial,
      { organizationId, materialId: sparse },
    );
    expect(sparseStaff2).toMatchObject({
      moderationStatus: "clean",
      moderationCategory: "misinfo",
    });
    const sparseMember2 = await ctx.tHarley.query(
      api.catalog.materials.getMaterial,
      { organizationId, materialId: sparse },
    );
    expect(sparseMember2).not.toHaveProperty("moderationStatus");
    expect(sparseMember2).not.toHaveProperty("moderationCategory");
    const memberList = await ctx.tHarley.query(
      api.catalog.materials.listMaterials,
      { organizationId },
    );
    expect(memberList.map((row) => row._id)).not.toContain(pendingId);
    expect(memberList.map((row) => row._id)).toContain(sparse);
    expect(memberList.map((row) => row._id)).not.toContain(otherMaterial);
    const staffList = await ctx.tMaker.query(
      api.catalog.materials.listMaterials,
      { organizationId },
    );
    expect(staffList.map((row) => row._id)).toContain(pendingId);
    expect(staffList.map((row) => row._id)).not.toContain(otherMaterial);

    // Org isolation + platform admin member staff-tier behavior.
    await expect(
      ctx.tMaker.query(api.catalog.materials.getMaterial, {
        organizationId,
        materialId: otherMaterial,
      }),
    ).rejects.toThrow(/not found in this organization/);
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.updateMaterial, {
        organizationId,
        materialId: otherMaterial,
        name: "Nope",
      }),
    ).rejects.toThrow(/not found in this organization/);
    await expect(
      ctx.tMaker.query(api.catalog.materials.listMaterials, {
        organizationId: otherOrganizationId,
      }),
    ).resolves.toHaveLength(1);
    await expect(
      ctx.tHarley.query(api.catalog.materials.listMaterials, {
        organizationId: otherOrganizationId,
      }),
    ).rejects.toThrow(/Not a member/);
    await expect(
      ctx.tMaker.query(api.catalog.materials.getMaterial, {
        organizationId: otherOrganizationId,
        materialId,
      }),
    ).rejects.toThrow(/not found in this organization/);
    const aeraDto = await ctx.tAera.query(api.catalog.materials.getMaterial, {
      organizationId,
      materialId: richMaterial,
    });
    expect(aeraDto).toHaveProperty("costPerUnitCents", 120);

    await flushScheduledFunctions(ctx.t);
  }, 20_000);

  test("adjustStock validates arguments, replay/rollback referenceIds, ledger invariants, overflow vs insufficient", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Material Stock Lab");
    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Stock Material",
        category: "Filament",
        unit: "g",
        initialStockMilli: 1000,
      },
    );
    for (const badDelta of [0, 1.5, MAX_SAFE + 1]) {
      await expect(
        ctx.tMaker.mutation(api.catalog.materials.adjustStock, {
          organizationId,
          materialId,
          deltaMilli: badDelta,
          reason: "adjustment",
        }),
      ).rejects.toThrow(/deltaMilli/);
    }
    for (const badRef of ["", "   ", "r".repeat(201)]) {
      await expect(
        ctx.tMaker.mutation(api.catalog.materials.adjustStock, {
          organizationId,
          materialId,
          deltaMilli: 1,
          reason: "adjustment",
          referenceId: badRef,
        }),
      ).rejects.toThrow(/referenceId/);
    }
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.adjustStock, {
        organizationId,
        materialId,
        deltaMilli: -1001,
        reason: "usage",
      }),
    ).rejects.toThrow(/Insufficient stock/);

    // Failed insufficient movement with a reference must not consume the ref.
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.adjustStock, {
        organizationId,
        materialId,
        deltaMilli: -2000,
        reason: "usage",
        referenceId: "retry-ref",
      }),
    ).rejects.toThrow(/Insufficient stock/);
    const plusRef = await ctx.tMaker.mutation(
      api.catalog.materials.adjustStock,
      {
        organizationId,
        materialId,
        deltaMilli: 250,
        reason: "adjustment",
        referenceId: "retry-ref",
      },
    );
    expect(plusRef).toEqual({ currentStockMilli: 1250 });
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.adjustStock, {
        organizationId,
        materialId,
        deltaMilli: 5,
        reason: "adjustment",
        referenceId: "retry-ref",
      }),
    ).rejects.toThrow(/Duplicate stock reference: retry-ref/);
    const maxLenRef = await ctx.tMaker.mutation(
      api.catalog.materials.adjustStock,
      {
        organizationId,
        materialId,
        deltaMilli: -1250,
        reason: "usage",
        referenceId: "r".repeat(200),
      },
    );
    expect(maxLenRef).toEqual({ currentStockMilli: 0 });
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.adjustStock, {
        organizationId,
        materialId,
        deltaMilli: -1,
        reason: "usage",
      }),
    ).rejects.toThrow(/Insufficient stock/);
    const restored = await ctx.tMaker.mutation(
      api.catalog.materials.adjustStock,
      {
        organizationId,
        materialId,
        deltaMilli: 100,
        reason: "restore",
      },
    );
    expect(restored).toEqual({ currentStockMilli: 100 });

    // A referenceId is scoped per material, not global.
    const { materialId: secondMaterial } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Second Stock Material",
        category: "Filament",
        unit: "g",
        initialStockMilli: 500,
      },
    );
    const second = await ctx.tMaker.mutation(
      api.catalog.materials.adjustStock,
      {
        organizationId,
        materialId: secondMaterial,
        deltaMilli: 10,
        reason: "adjustment",
        referenceId: "retry-ref",
      },
    );
    expect(second).toEqual({ currentStockMilli: 510 });

    // Ledger cache equals sum of movements and ordering is newest-first.
    const movements = await ctx.tMaker.query(
      api.catalog.materials.listStockMovements,
      { organizationId, materialId },
    );
    expect(movements.length).toBe(4);
    expect(movements.reduce((sum, m) => sum + m.deltaMilli, 0)).toBe(100);
    expect(movements.map((m) => m.reason).sort()).toEqual([
      "adjustment",
      "initial",
      "restore",
      "usage",
    ]);
    expect(movements.find((m) => m.referenceId === "retry-ref")).toBeDefined();
    expect(
      (await auditRows(ctx.t, organizationId)).some(
        (r) => r.action === "material.stockAdjusted",
      ),
    ).toBe(true);

    // Overflow is surfaced distinctly from insufficient stock.
    await ctx.t.run((c) =>
      c.db.patch("catalogMaterials", materialId, {
        currentStockMilli: MAX_SAFE,
      }),
    );
    const overflow = await ctx.tMaker
      .mutation(api.catalog.materials.adjustStock, {
        organizationId,
        materialId,
        deltaMilli: 1,
        reason: "restore",
      })
      .catch((error: unknown) => error);
    expect(String(overflow)).toMatch(/Invalid stock movement: stock overflow/);
    expect(String(overflow)).not.toMatch(/Insufficient stock/);
    const afterOverflow = await ctx.t.run((c) =>
      c.db.get("catalogMaterials", materialId),
    );
    expect(afterOverflow?.currentStockMilli).toBe(MAX_SAFE);
    const overflowMovements = await ctx.tMaker.query(
      api.catalog.materials.listStockMovements,
      { organizationId, materialId },
    );
    expect(overflowMovements.length).toBe(4);

    // Corrupt currentStockMilli rejects before applying.
    await ctx.t.run((c) =>
      c.db.patch("catalogMaterials", materialId, {
        currentStockMilli: 1.5,
      }),
    );
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.adjustStock, {
        organizationId,
        materialId,
        deltaMilli: 1,
        reason: "adjustment",
      }),
    ).rejects.toThrow(/currentStockMilli must be a safe integer/);
    await ctx.t.run((c) =>
      c.db.patch("catalogMaterials", materialId, {
        currentStockMilli: 100,
      }),
    );
    await flushScheduledFunctions(ctx.t);
  }, 20_000);

  test("material images enforce MIME/ownership claims and release on update/delete", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Material Image Subsystem");
    const otherOrganizationId = await createOrg(ctx, "Material Image Other");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const aeraId = await profileIdBySubject(ctx.t, "2");
    await addMembership(ctx, organizationId, harleyId, "member");
    await addMembership(ctx, organizationId, aeraId, "member");

    const pdf = await insertFile(
      ctx.t,
      ctx.makerId,
      "spec.pdf",
      "application/pdf",
    );
    const m1 = await insertFile(ctx.t, ctx.makerId, "m1.png");
    const m2 = await insertFile(ctx.t, ctx.makerId, "m2.jpg", "image/jpeg");
    const upper = await insertFile(ctx.t, ctx.makerId, "M.PNG", "IMAGE/PNG");
    const pending = await insertFile(
      ctx.t,
      ctx.makerId,
      "pending.png",
      "image/png",
      {
        moderationStatus: "pending",
      },
    );
    const flagged = await insertFile(
      ctx.t,
      ctx.makerId,
      "flagged.png",
      "image/png",
      {
        moderationStatus: "flagged",
      },
    );
    const failed = await insertFile(
      ctx.t,
      ctx.makerId,
      "failed.png",
      "image/png",
      {
        moderationStatus: "failed",
      },
    );
    const skipped = await insertFile(
      ctx.t,
      ctx.makerId,
      "skipped.png",
      "image/png",
      {
        moderationStatus: "skipped",
      },
    );
    const harleyOwned = await insertFile(
      ctx.t,
      harleyId,
      "harley.png",
      "image/png",
    );
    const crossOrg = await insertFile(
      ctx.t,
      ctx.makerId,
      "cross.png",
      "image/png",
      {
        organizationId: otherOrganizationId,
      },
    );

    const base = {
      organizationId,
      name: "Image Material",
      category: "Filament",
      unit: "g",
      initialStockMilli: 1000,
    };
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.createMaterial, {
        ...base,
        imageFileId: pdf.fileId,
      }),
    ).rejects.toThrow(/image files/);
    const afterPdf = await ctx.tMaker.query(
      api.catalog.materials.listMaterials,
      { organizationId },
    );
    expect(afterPdf).toEqual([]);
    for (const [file, pattern] of [
      [pending, /still being moderated/],
      [flagged, /flagged/],
      [failed, /moderation failed/],
      [skipped, /skipped/],
      [crossOrg, /different organization/],
      [harleyOwned, /did not upload/],
    ] as const) {
      await expect(
        ctx.tMaker.mutation(api.catalog.materials.createMaterial, {
          ...base,
          imageFileId: file.fileId,
        }),
      ).rejects.toThrow(pattern);
    }

    // Platform admin member can claim another user's personal image.
    const adminClaim = await ctx.tAera.mutation(
      api.catalog.materials.createMaterial,
      {
        ...base,
        name: "Admin Material",
        imageFileId: harleyOwned.fileId,
      },
    );
    const harleyOwnedAfter = await ctx.t.run((c) =>
      c.db.get("fileRecords", harleyOwned.fileId),
    );
    expect(harleyOwnedAfter).toMatchObject({
      status: "claimed",
      claimedByType: "catalogMaterial",
      claimedById: adminClaim.materialId,
      organizationId,
    });

    // Uppercase image MIME accepted; DTO exposes fileId/url only.
    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      { ...base, imageFileId: upper.fileId },
    );
    const claimedUpper = await ctx.t.run((c) =>
      c.db.get("fileRecords", upper.fileId),
    );
    expect(claimedUpper).toMatchObject({
      status: "claimed",
      claimedByType: "catalogMaterial",
      claimedById: materialId,
    });
    const dto = await ctx.tHarley.query(api.catalog.materials.getMaterial, {
      organizationId,
      materialId,
    });
    expect(dto.image).toMatchObject({
      fileId: upper.fileId,
      url: expect.any(String),
    });
    expect(dto.image).not.toHaveProperty("storageId");
    expect(dto.imageUrl).toBe(dto.image?.url);
    expect(dto).not.toHaveProperty("imageFileId");

    // Updating with the same image keeps the claim; replacing releases old.
    await ctx.tMaker.mutation(api.catalog.materials.updateMaterial, {
      organizationId,
      materialId,
      imageFileId: upper.fileId,
    });
    const upperStill = await ctx.t.run((c) =>
      c.db.get("fileRecords", upper.fileId),
    );
    expect(upperStill).toMatchObject({
      status: "claimed",
      claimedById: materialId,
    });

    await ctx.tMaker.mutation(api.catalog.materials.updateMaterial, {
      organizationId,
      materialId,
      imageFileId: m1.fileId,
    });
    const upperReleased = await ctx.t.run((c) =>
      c.db.get("fileRecords", upper.fileId),
    );
    expect(upperReleased).toMatchObject({ status: "pending" });
    const m1Claimed = await ctx.t.run((c) =>
      c.db.get("fileRecords", m1.fileId),
    );
    expect(m1Claimed).toMatchObject({
      status: "claimed",
      claimedByType: "catalogMaterial",
      claimedById: materialId,
    });
    // Failed replacement rejects and keeps existing claim/file pending.
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.updateMaterial, {
        organizationId,
        materialId,
        imageFileId: pdf.fileId,
      }),
    ).rejects.toThrow(/image files/);
    const m1AfterFailed = await ctx.t.run((c) =>
      c.db.get("fileRecords", m1.fileId),
    );
    expect(m1AfterFailed).toMatchObject({
      status: "claimed",
      claimedById: materialId,
    });
    const pdfAfterFailed = await ctx.t.run((c) =>
      c.db.get("fileRecords", pdf.fileId),
    );
    expect(pdfAfterFailed).toMatchObject({ status: "pending" });
    // Already claimed by another entity cannot be claimed (maker-owned file).
    const preClaimedFile = await insertFile(ctx.t, ctx.makerId, "pre.png");
    await ctx.tMaker.mutation(api.catalog.materials.createMaterial, {
      ...base,
      name: "Preclaim Material",
      imageFileId: preClaimedFile.fileId,
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.updateMaterial, {
        organizationId,
        materialId,
        imageFileId: preClaimedFile.fileId,
      }),
    ).rejects.toThrow(/already been claimed/);

    // Tampered claim metadata prevents release on replace.
    await ctx.t.run((c) =>
      c.db.patch("fileRecords", m1.fileId, {
        claimedByType: "catalogResource",
      }),
    );
    await ctx.tMaker.mutation(api.catalog.materials.updateMaterial, {
      organizationId,
      materialId,
      imageFileId: m2.fileId,
    });
    const m1Tampered = await ctx.t.run((c) =>
      c.db.get("fileRecords", m1.fileId),
    );
    expect(m1Tampered?.status).toBe("claimed");
    expect(m1Tampered?.claimedByType).toBe("catalogResource");
    const m2Claimed = await ctx.t.run((c) =>
      c.db.get("fileRecords", m2.fileId),
    );
    expect(m2Claimed).toMatchObject({
      status: "claimed",
      claimedByType: "catalogMaterial",
      claimedById: materialId,
    });

    // Delete releases matching image claim and audits.
    await ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
      organizationId,
      materialId,
    });
    const m2Released = await ctx.t.run((c) =>
      c.db.get("fileRecords", m2.fileId),
    );
    expect(m2Released).toMatchObject({ status: "pending" });
    expect(
      (await auditRows(ctx.t, organizationId)).some(
        (row) =>
          row.action === "material.deleted" && row.targetId === materialId,
      ),
    ).toBe(true);

    // Pending/ineligible image rows resolve as null in DTO.
    const redactedFile = await insertFile(ctx.t, ctx.makerId, "redacted.png");
    const { materialId: redactedId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      { ...base, name: "Redacted Material", imageFileId: redactedFile.fileId },
    );
    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId: redactedFile.fileId,
      status: "pending",
    });
    const redacted = await ctx.tHarley.query(
      api.catalog.materials.getMaterial,
      { organizationId, materialId: redactedId },
    );
    expect(redacted.image).toBeNull();
    expect(redacted.imageUrl).toBeNull();

    await flushScheduledFunctions(ctx.t);
  }, 20_000);

  test("material delete guards zero vs occupied booking rows, joins/occurrences, and org isolation", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Material Delete Subsystem");
    const otherOrganizationId = await createOrg(ctx, "Material Delete Other");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await addMembership(ctx, organizationId, harleyId, "member");
    const now = Date.now();
    const start = nextMonday9am();

    const makeMaterial = async (name: string, org = organizationId) =>
      (
        await ctx.tMaker.mutation(api.catalog.materials.createMaterial, {
          organizationId: org,
          name,
          category: "Filament",
          unit: "g",
          initialStockMilli: 1000,
        })
      ).materialId;

    // Event type joins (active, archived, dangling, cross-org).
    const joinedActive = await makeMaterial("Joined Active");
    const joinedArchived = await makeMaterial("Joined Archived");
    const dangling = await makeMaterial("Dangling Join");
    const crossJoin = await makeMaterial("Cross Org Join");
    const activeType = await insertEventTypeRaw(ctx.t, {
      organizationId,
      name: "Mat Active",
      slug: "mat-active",
    });
    const archivedType = await insertEventTypeRaw(ctx.t, {
      organizationId,
      name: "Mat Archived",
      slug: "mat-archived",
      status: "archived",
    });
    const otherType = await insertEventTypeRaw(ctx.t, {
      organizationId: otherOrganizationId,
      name: "Mat Other",
      slug: "mat-other",
    });
    await ctx.t.run(async (c) => {
      await c.db.insert("eventTypeMaterials", {
        eventTypeId: activeType,
        materialId: joinedActive,
      });
      await c.db.insert("eventTypeMaterials", {
        eventTypeId: archivedType,
        materialId: joinedArchived,
      });
      await c.db.insert("eventTypeMaterials", {
        eventTypeId: otherType,
        materialId: crossJoin,
      });
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
        organizationId,
        materialId: joinedActive,
      }),
    ).rejects.toThrow(/event type/);
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
        organizationId,
        materialId: joinedArchived,
      }),
    ).rejects.toThrow(/event type/);
    await ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
      organizationId,
      materialId: crossJoin,
    });
    await ctx.t.run((c) => c.db.delete("eventTypes", otherType));
    // Dangling join row with no event type document does not block.
    await ctx.t.run((c) =>
      c.db
        .insert("eventTypeMaterials", {
          eventTypeId: activeType,
          materialId: dangling,
        })
        .then(async (id) => {
          await c.db.delete("eventTypes", activeType);
          void id;
        }),
    );
    await ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
      organizationId,
      materialId: dangling,
    });

    // Occurrence guards.
    const eventTypeId = await insertEventTypeRaw(ctx.t, {
      organizationId,
      name: "Material Occurrence Type",
      slug: "material-occurrence-type",
    });
    const seriesId = await insertSeriesRaw(
      ctx.t,
      organizationId,
      eventTypeId,
      start,
    );
    const occBlocked = await makeMaterial("Occ Blocked");
    await insertOccurrenceRaw(ctx.t, {
      organizationId,
      eventTypeId,
      eventSeriesId: seriesId,
      startsAt: start,
      endsAt: start + HOUR,
      materialIds: [occBlocked],
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
        organizationId,
        materialId: occBlocked,
      }),
    ).rejects.toThrow(/upcoming occurrences/);
    const occOngoing = await makeMaterial("Occ Ongoing");
    await insertOccurrenceRaw(ctx.t, {
      organizationId,
      eventTypeId,
      eventSeriesId: seriesId,
      startsAt: now - 30 * 60_000,
      endsAt: now + 30 * 60_000,
      materialIds: [occOngoing],
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
        organizationId,
        materialId: occOngoing,
      }),
    ).rejects.toThrow(/upcoming occurrences/);
    const occIgnored = await makeMaterial("Occ Ignored");
    await insertOccurrenceRaw(ctx.t, {
      organizationId,
      eventTypeId,
      eventSeriesId: seriesId,
      startsAt: start,
      endsAt: start + HOUR,
      status: "cancelled",
      materialIds: [occIgnored],
    });
    await insertOccurrenceRaw(ctx.t, {
      organizationId,
      eventTypeId,
      eventSeriesId: seriesId,
      startsAt: now - 3 * HOUR,
      endsAt: now - 2 * HOUR,
      status: "scheduled",
      materialIds: [occIgnored],
    });
    await ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
      organizationId,
      materialId: occIgnored,
    });

    // Booking material rows: positive blocks, zero ignored, cross-org ignored.
    const bookingId = await insertBookingRaw(ctx.t, {
      organizationId,
      participantProfileId: harleyId,
    });
    const lineId = await insertBookingLineRaw(ctx.t, {
      organizationId,
      bookingId,
      startsAt: start,
      endsAt: start + HOUR,
    });
    const positive = await makeMaterial("Occupied");
    await insertBookingMaterialRaw(ctx.t, {
      organizationId,
      bookingLineId: lineId,
      materialId: positive,
      quantityMilli: 1000,
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
        organizationId,
        materialId: positive,
      }),
    ).rejects.toThrow(/booking materials/);

    const zeroOnly = await makeMaterial("Zero Snapshot");
    await insertBookingMaterialRaw(ctx.t, {
      organizationId,
      bookingLineId: lineId,
      materialId: zeroOnly,
      quantityMilli: 0,
    });
    const otherOrgBookingId = await insertBookingRaw(ctx.t, {
      organizationId: otherOrganizationId,
      participantProfileId: harleyId,
    });
    const otherOrgLineId = await insertBookingLineRaw(ctx.t, {
      organizationId: otherOrganizationId,
      bookingId: otherOrgBookingId,
      startsAt: start,
      endsAt: start + HOUR,
    });
    await insertBookingMaterialRaw(ctx.t, {
      organizationId: otherOrganizationId,
      bookingLineId: otherOrgLineId,
      materialId: zeroOnly,
      quantityMilli: 5000,
    });
    await ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
      organizationId,
      materialId: zeroOnly,
    });

    // Missing/cross-org delete rejects and audits delete.
    const deleted = await makeMaterial("Deleted Material");
    await ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
      organizationId,
      materialId: deleted,
    });
    expect(
      (await auditRows(ctx.t, organizationId)).some(
        (row) => row.action === "material.deleted" && row.targetId === deleted,
      ),
    ).toBe(true);
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
        organizationId,
        materialId: deleted,
      }),
    ).rejects.toThrow(/not found in this organization/);
    const otherMaterial = await makeMaterial(
      "Other Org Material",
      otherOrganizationId,
    );
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
        organizationId: otherOrganizationId,
        materialId: otherMaterial,
      }),
    ).resolves.toBeNull();
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
        organizationId,
        materialId: otherMaterial,
      }),
    ).rejects.toThrow(/not found in this organization/);
    await flushScheduledFunctions(ctx.t);
  }, 20_000);

  test("reconcileMaterialStock repairs drift and fails closed on corrupt ledgers", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Material Reconcile Lab");
    const otherOrganizationId = await createOrg(
      ctx,
      "Material Reconcile Other",
    );
    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Reconcile Material",
        category: "Filament",
        unit: "g",
        initialStockMilli: 1000,
      },
    );
    const clean = await ctx.t.mutation(
      internal.catalog.materials.reconcileMaterialStock,
      { materialId },
    );
    expect(clean).toEqual({ expected: 1000, actual: 1000, repaired: false });
    expect(
      (await auditRows(ctx.t, organizationId)).some(
        (row) => row.action === "material.stockReconciled",
      ),
    ).toBe(false);

    await ctx.t.run((c) =>
      c.db.patch("catalogMaterials", materialId, { currentStockMilli: 777 }),
    );
    const repaired = await ctx.t.mutation(
      internal.catalog.materials.reconcileMaterialStock,
      { materialId },
    );
    expect(repaired).toEqual({ expected: 1000, actual: 777, repaired: true });
    expect(
      (await ctx.t.run((c) => c.db.get("catalogMaterials", materialId)))
        ?.currentStockMilli,
    ).toBe(1000);
    const reconcileAudit = (await auditRows(ctx.t, organizationId)).find(
      (row) => row.action === "material.stockReconciled",
    );
    expect(reconcileAudit).toMatchObject({
      targetType: "catalogMaterial",
      targetId: materialId,
      details: "actual=777 expected=1000",
    });
    expect(reconcileAudit?.actorProfileId).toBeUndefined();

    // Missing material rejects.
    const temp = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Temp Material",
        category: "Filament",
        unit: "g",
        initialStockMilli: 0,
      },
    );
    await ctx.t.run((c) => c.db.delete("catalogMaterials", temp.materialId));
    await expect(
      ctx.t.mutation(internal.catalog.materials.reconcileMaterialStock, {
        materialId: temp.materialId,
      }),
    ).rejects.toThrow(/Material not found/);

    // Zero expected can repair a drifted positive cache down to zero.
    const zeroMat = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Zero Reconcile",
        category: "Filament",
        unit: "g",
        initialStockMilli: 0,
      },
    );
    await ctx.t.run((c) =>
      c.db.patch("catalogMaterials", zeroMat.materialId, {
        currentStockMilli: 5,
      }),
    );
    expect(
      await ctx.t.mutation(internal.catalog.materials.reconcileMaterialStock, {
        materialId: zeroMat.materialId,
      }),
    ).toEqual({ expected: 0, actual: 5, repaired: true });

    // Negative expected rejects without patching.
    await ctx.t.run((c) =>
      c.db.insert("stockMovements", {
        organizationId,
        materialId,
        deltaMilli: -2000,
        reason: "adjustment",
      }),
    );
    await expect(
      ctx.t.mutation(internal.catalog.materials.reconcileMaterialStock, {
        materialId,
      }),
    ).rejects.toThrow(/negative/);
    expect(
      (await ctx.t.run((c) => c.db.get("catalogMaterials", materialId)))
        ?.currentStockMilli,
    ).toBe(1000);
    await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("stockMovements")
        .withIndex("by_material", (q) => q.eq("materialId", materialId))
        .collect();
      for (const row of rows) {
        if (row.deltaMilli === -2000)
          await c.db.delete("stockMovements", row._id);
      }
    });

    // Cross-org movement rejects.
    const crossMat = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Cross Reconcile",
        category: "Filament",
        unit: "g",
        initialStockMilli: 500,
      },
    );
    await ctx.t.run((c) =>
      c.db.insert("stockMovements", {
        organizationId: otherOrganizationId,
        materialId: crossMat.materialId,
        deltaMilli: 10,
        reason: "adjustment",
      }),
    );
    await expect(
      ctx.t.mutation(internal.catalog.materials.reconcileMaterialStock, {
        materialId: crossMat.materialId,
      }),
    ).rejects.toThrow(/organization mismatch/);
    expect(
      (
        await ctx.t.run((c) =>
          c.db.get("catalogMaterials", crossMat.materialId),
        )
      )?.currentStockMilli,
    ).toBe(500);

    // Unsafe deltas reject.
    const unsafeMat = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Unsafe Reconcile",
        category: "Filament",
        unit: "g",
        initialStockMilli: 500,
      },
    );
    for (const badDelta of [1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const rowId = await ctx.t.run((c) =>
        c.db.insert("stockMovements", {
          organizationId,
          materialId: unsafeMat.materialId,
          deltaMilli: badDelta,
          reason: "adjustment",
        }),
      );
      await expect(
        ctx.t.mutation(internal.catalog.materials.reconcileMaterialStock, {
          materialId: unsafeMat.materialId,
        }),
      ).rejects.toThrow(/safe integer/);
      await ctx.t.run((c) => c.db.delete("stockMovements", rowId));
    }

    // High and low BigInt sum overflow both reject without patching.
    const highMat = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "High Overflow",
        category: "Filament",
        unit: "g",
        initialStockMilli: 0,
      },
    );
    await ctx.t.run(async (c) => {
      await c.db.insert("stockMovements", {
        organizationId,
        materialId: highMat.materialId,
        deltaMilli: MAX_SAFE,
        reason: "adjustment",
      });
      await c.db.insert("stockMovements", {
        organizationId,
        materialId: highMat.materialId,
        deltaMilli: 10,
        reason: "adjustment",
      });
    });
    await expect(
      ctx.t.mutation(internal.catalog.materials.reconcileMaterialStock, {
        materialId: highMat.materialId,
      }),
    ).rejects.toThrow(/safe integer range/);
    expect(
      (await ctx.t.run((c) => c.db.get("catalogMaterials", highMat.materialId)))
        ?.currentStockMilli,
    ).toBe(0);

    const lowMat = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Low Overflow",
        category: "Filament",
        unit: "g",
        initialStockMilli: 500,
      },
    );
    await ctx.t.run(async (c) => {
      await c.db.insert("stockMovements", {
        organizationId,
        materialId: lowMat.materialId,
        deltaMilli: -MAX_SAFE,
        reason: "adjustment",
      });
      await c.db.insert("stockMovements", {
        organizationId,
        materialId: lowMat.materialId,
        deltaMilli: -MAX_SAFE,
        reason: "adjustment",
      });
    });
    await expect(
      ctx.t.mutation(internal.catalog.materials.reconcileMaterialStock, {
        materialId: lowMat.materialId,
      }),
    ).rejects.toThrow(/safe integer range/);
    expect(
      (await ctx.t.run((c) => c.db.get("catalogMaterials", lowMat.materialId)))
        ?.currentStockMilli,
    ).toBe(500);
  }, 20_000);

  test("listStockMovements bounds, deleted-material ledger access, and scan overflow guards", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Material Movement Subsystem");
    const otherOrganizationId = await createOrg(ctx, "Material Movement Other");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await addMembership(ctx, organizationId, harleyId, "member");

    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Movement Material",
        category: "Filament",
        unit: "g",
        initialStockMilli: 1000,
      },
    );
    await expect(
      ctx.tHarley.query(api.catalog.materials.listStockMovements, {
        organizationId,
        materialId,
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tMaker.query(api.catalog.materials.listStockMovements, {
        organizationId: otherOrganizationId,
        materialId,
      }),
    ).rejects.toThrow(/not found in this organization/);

    // Raw material with no movements returns [] for its org only.
    const rawMaterial = await ctx.t.run((c) =>
      c.db.insert("catalogMaterials", {
        organizationId,
        name: "Unowned Material",
        category: "Filament",
        unit: "g",
        currentStockMilli: 0,
      }),
    );
    await expect(
      ctx.tMaker.query(api.catalog.materials.listStockMovements, {
        organizationId,
        materialId: rawMaterial,
      }),
    ).resolves.toEqual([]);
    await expect(
      ctx.tMaker.query(api.catalog.materials.listStockMovements, {
        organizationId: otherOrganizationId,
        materialId: rawMaterial,
      }),
    ).rejects.toThrow(/not found in this organization/);
    // Raw rows without moderationStatus stay readable to staff (undefined branch).
    const rawStaff = await ctx.tMaker.query(api.catalog.materials.getMaterial, {
      organizationId,
      materialId: rawMaterial,
    });
    expect(rawStaff).not.toHaveProperty("moderationStatus");

    // Deleting the material keeps the ledger available to its org, not others.
    await ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
      organizationId,
      materialId,
    });
    const deletedLedger = await ctx.tMaker.query(
      api.catalog.materials.listStockMovements,
      { organizationId, materialId },
    );
    expect(deletedLedger).toHaveLength(1);
    await expect(
      ctx.tMaker.query(api.catalog.materials.listStockMovements, {
        organizationId: otherOrganizationId,
        materialId,
      }),
    ).rejects.toThrow(/not found in this organization/);

    // >1000 refs / >1000 occurrences / >1000 booking rows / >2000 movements.
    const overflowMaterial = (
      await ctx.tMaker.mutation(api.catalog.materials.createMaterial, {
        organizationId,
        name: "Overflow Material",
        category: "Filament",
        unit: "g",
        initialStockMilli: 1000,
      })
    ).materialId;

    const eventTypeId = await insertEventTypeRaw(ctx.t, {
      organizationId,
      name: "Material Overflow Type",
      slug: "material-overflow-type",
    });
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 1001; i++) {
        await c.db.insert("eventTypeMaterials", {
          eventTypeId,
          materialId: overflowMaterial,
        });
      }
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
        organizationId,
        materialId: overflowMaterial,
      }),
    ).rejects.toThrow(/Too many event type references/);
    await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("eventTypeMaterials")
        .withIndex("by_material", (q) => q.eq("materialId", overflowMaterial))
        .collect();
      for (const row of rows) await c.db.delete("eventTypeMaterials", row._id);
    });

    const now = Date.now();
    const seriesId = await insertSeriesRaw(
      ctx.t,
      organizationId,
      eventTypeId,
      now,
    );
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 1001; i++) {
        await c.db.insert("occurrences", {
          organizationId,
          eventTypeId,
          eventSeriesId: seriesId,
          startsAt: now + 2 * HOUR + i * 1000,
          endsAt: now + 3 * HOUR + i * 1000,
          capacity: 5,
          registeredCount: 0,
          status: "scheduled",
          resourceIds: [],
          materialIds: [overflowMaterial],
        });
      }
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
        organizationId,
        materialId: overflowMaterial,
      }),
    ).rejects.toThrow(/Too many occurrences/);
    await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("occurrences")
        .withIndex("by_org_start", (q) =>
          q.eq("organizationId", organizationId),
        )
        .collect();
      for (const row of rows) await c.db.delete("occurrences", row._id);
    });

    const bookingId = await insertBookingRaw(ctx.t, {
      organizationId,
      participantProfileId: harleyId,
    });
    const bookingLineId = await insertBookingLineRaw(ctx.t, {
      organizationId,
      bookingId,
      startsAt: now,
      endsAt: now + HOUR,
    });
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 1001; i++) {
        await c.db.insert("bookingMaterials", {
          organizationId,
          bookingLineId,
          materialId: overflowMaterial,
          quantityMilli: 0,
          unitPriceCents: 1,
          lineCostCents: 0,
        });
      }
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
        organizationId,
        materialId: overflowMaterial,
      }),
    ).rejects.toThrow(/Too many booking materials/);
    await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("bookingMaterials")
        .withIndex("by_org_material", (q) =>
          q
            .eq("organizationId", organizationId)
            .eq("materialId", overflowMaterial),
        )
        .collect();
      for (const row of rows) await c.db.delete("bookingMaterials", row._id);
    });

    await ctx.t.run(async (c) => {
      for (let i = 0; i < 2001; i++) {
        await c.db.insert("stockMovements", {
          organizationId,
          materialId: overflowMaterial,
          deltaMilli: i % 2 === 0 ? 1 : -1,
          reason: "adjustment",
        });
      }
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.adjustStock, {
        organizationId,
        materialId: overflowMaterial,
        deltaMilli: 1,
        reason: "adjustment",
        referenceId: "overflow-ref",
      }),
    ).rejects.toThrow(/Too many stock movements to verify referenceId/);
    await expect(
      ctx.t.mutation(internal.catalog.materials.reconcileMaterialStock, {
        materialId: overflowMaterial,
      }),
    ).rejects.toThrow(/Too many stock movements to reconcile/);
    const listed = await ctx.tMaker.query(
      api.catalog.materials.listStockMovements,
      { organizationId, materialId: overflowMaterial },
    );
    expect(listed).toHaveLength(100);

    // listMaterials caps at 500 rows.
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 505; i++) {
        await c.db.insert("catalogMaterials", {
          organizationId: otherOrganizationId,
          name: `Cap Material ${i}`,
          category: "Cap",
          unit: "g",
          currentStockMilli: 0,
        });
      }
    });
    const capped = await ctx.tMaker.query(api.catalog.materials.listMaterials, {
      organizationId: otherOrganizationId,
    });
    expect(capped).toHaveLength(500);

    // applyStockDelta direct check for unsafe reference handling path.
    const current = await ctx.t.run((c) =>
      c.db.get("catalogMaterials", overflowMaterial),
    );
    if (!current) throw new Error("material missing");
    await expect(
      ctx.t.run((c) =>
        applyStockDelta(c, {
          material: current,
          deltaMilli: 1,
          reason: "adjustment",
          referenceId: "x".repeat(201),
        }),
      ),
    ).rejects.toThrow(/referenceId/);
    await flushScheduledFunctions(ctx.t);
  }, 30_000);
});

describe("subsystem catalog: price books", () => {
  test("price book creation validation, atomic batch creation, permissions and audits", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Price Book Subsystem Lab");
    const otherOrganizationId = await createOrg(
      ctx,
      "Price Book Subsystem Other",
    );
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await addMembership(ctx, organizationId, harleyId, "member");
    const outsider = await createActor(
      ctx,
      "pricebook-outsider",
      "PB Outsider",
      "pb-outsider@example.test",
    );

    for (const badCurrency of ["php", "US", "USDT", "", "PHP "]) {
      await expect(
        ctx.tMaker.mutation(api.catalog.priceBooks.createPriceBook, {
          organizationId,
          name: "Bad Currency",
          currency: badCurrency,
        }),
      ).rejects.toThrow(/currency/);
    }
    await expect(
      ctx.tHarley.mutation(api.catalog.priceBooks.createPriceBook, {
        organizationId,
        name: "Member Book",
        currency: "PHP",
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      outsider.t.mutation(api.catalog.priceBooks.createPriceBook, {
        organizationId,
        name: "Outsider Book",
        currency: "PHP",
      }),
    ).rejects.toThrow(/Not a member/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.createPriceBookWithItem, {
        organizationId,
        name: "Bad Batch Currency",
        currency: "invalid",
        items: [{ itemId: "a", kind: "flat", amountCents: 100 }],
      }),
    ).rejects.toThrow(/currency/);
    await expect(
      ctx.t.mutation(api.catalog.priceBooks.createPriceBook, {
        organizationId,
        name: "Anon Book",
        currency: "PHP",
      }),
    ).rejects.toThrow(/Unauthenticated/);

    for (const currency of ["PHP", "JPY", "KWD"]) {
      const created = await ctx.tMaker.mutation(
        api.catalog.priceBooks.createPriceBook,
        { organizationId, name: `Book ${currency}`, currency },
      );
      const doc = await ctx.t.run((c) =>
        c.db.get("priceBooks", created.priceBookId),
      );
      expect(doc).toMatchObject({
        organizationId,
        name: `Book ${currency}`,
        currency,
        version: 1,
        status: "active",
      });
    }
    const createdAudits = await auditRows(ctx.t, organizationId);
    expect(
      createdAudits.filter((r) => r.action === "priceBook.created"),
    ).toHaveLength(3);
    expect(createdAudits).toContainEqual(
      expect.objectContaining({
        action: "priceBook.created",
        targetType: "priceBook",
        actorProfileId: ctx.makerId,
      }),
    );

    const itemsBefore = await ctx.tMaker.query(
      api.catalog.priceBooks.listPriceBooks,
      { organizationId },
    );
    const auditsBefore = (await auditRows(ctx.t, organizationId)).length;

    // Batch validation failures are atomic (no book, no audit).
    const validFlat = { itemId: "a", kind: "flat" as const, amountCents: 100 };
    const twentyOne = Array.from({ length: 21 }, (_, i) => ({
      itemId: `i${i}`,
      kind: "flat" as const,
      amountCents: 100,
    }));
    const invalidBatches: Array<
      [Array<Parameters<typeof makePriceBook>[3][number]>, RegExp]
    > = [
      [[], /between 1 and 20/],
      [twentyOne, /between 1 and 20/],
      [
        [
          { itemId: "x", kind: "flat", amountCents: 100 },
          { itemId: "x", kind: "flat", amountCents: 200 },
        ],
        /Duplicate price item/,
      ],
      [
        [
          { itemId: "x", kind: "flat", amountCents: 100 },
          {
            itemId: "x",
            variantName: "Student",
            kind: "flat",
            amountCents: 80,
          },
          {
            itemId: "x",
            variantName: "Student",
            kind: "flat",
            amountCents: 70,
          },
        ],
        /Duplicate price item/,
      ],
      [
        [
          {
            itemId: "orphan",
            variantName: "V",
            kind: "flat",
            amountCents: 100,
          },
        ],
        /Base price item required/,
      ],
      [
        [
          { itemId: "x", kind: "flat", amountCents: 100 },
          {
            itemId: "x",
            variantName: "T",
            kind: "time",
            setupFeeCents: 0,
            timeRateCents: 1,
            unitName: "hour",
          },
        ],
        /kind must match/,
      ],
      [[{ itemId: "x", kind: "flat" }], /flat items require amountCents/],
      [
        [{ itemId: "x", kind: "flat", amountCents: 1, setupFeeCents: 1 }],
        /flat items do not use/,
      ],
      [
        [
          {
            itemId: "x",
            kind: "flat",
            amountCents: 1,
            timeRateCents: 1,
          },
        ],
        /flat items do not use/,
      ],
      [
        [{ itemId: "x", kind: "flat", amountCents: 1, unitName: "hour" }],
        /flat items do not use/,
      ],
      [
        [
          {
            itemId: "x",
            kind: "time",
            setupFeeCents: 1,
            timeRateCents: 1,
            unitName: "hour",
            amountCents: 1,
          },
        ],
        /time items do not use amountCents/,
      ],
      [
        [
          {
            itemId: "x",
            kind: "time",
            timeRateCents: 1,
            unitName: "hour",
          },
        ],
        /time items require/,
      ],
      [
        [
          {
            itemId: "x",
            kind: "time",
            setupFeeCents: 1,
            unitName: "hour",
          },
        ],
        /time items require/,
      ],
      [
        [
          {
            itemId: "x",
            kind: "time",
            setupFeeCents: 1,
            timeRateCents: 1,
          },
        ],
        /time items require/,
      ],
      [
        [{ itemId: "x", kind: "flat", amountCents: -1 }, validFlat],
        /amountCents must be a non-negative safe integer/,
      ],
      [
        [
          {
            itemId: "x",
            kind: "time",
            setupFeeCents: 1,
            timeRateCents: 1.5,
            unitName: "hour",
          },
        ],
        /timeRateCents must be a non-negative safe integer/,
      ],
      [
        [
          {
            itemId: "x",
            variantName: "Default",
            kind: "flat",
            amountCents: 100,
          },
        ],
        /reserved/,
      ],
    ];
    for (const [items, pattern] of invalidBatches) {
      await expect(
        ctx.tMaker.mutation(api.catalog.priceBooks.createPriceBookWithItem, {
          organizationId,
          name: "Invalid Batch",
          currency: "PHP",
          items,
        }),
      ).rejects.toThrow(pattern);
    }
    expect(
      await ctx.tMaker.query(api.catalog.priceBooks.listPriceBooks, {
        organizationId,
      }),
    ).toHaveLength(itemsBefore.length);
    expect((await auditRows(ctx.t, organizationId)).length).toBe(auditsBefore);

    // Valid batch: variant before base, empty variantName base, 20-item max.
    const variantFirst = await makePriceBook(
      ctx,
      organizationId,
      "Variant First",
      [
        {
          itemId: "y",
          variantName: "V",
          kind: "flat",
          amountCents: 50,
        },
        { itemId: "y", kind: "flat", amountCents: 100 },
        {
          itemId: "z",
          variantName: "",
          kind: "flat",
          amountCents: 25,
        },
      ],
    );
    const variantFirstRows = await ctx.t.run((c) =>
      c.db
        .query("priceItems")
        .withIndex("by_book", (q) => q.eq("priceBookId", variantFirst))
        .collect(),
    );
    expect(variantFirstRows).toHaveLength(3);
    expect(
      variantFirstRows.find((row) => row.itemId === "z")?.variantName,
    ).toBeUndefined();
    const twenty = await makePriceBook(
      ctx,
      organizationId,
      "Twenty Items",
      Array.from({ length: 20 }, (_, i) => ({
        itemId: `item-${i}`,
        kind: "flat" as const,
        amountCents: 100,
      })),
    );
    expect(
      await ctx.t.run((c) =>
        c.db
          .query("priceItems")
          .withIndex("by_book", (q) => q.eq("priceBookId", twenty))
          .collect(),
      ),
    ).toHaveLength(20);
    expect(
      (await auditRows(ctx.t, organizationId)).some(
        (row) =>
          row.action === "priceBook.createdWithItems" &&
          row.targetId === twenty &&
          row.details === "Twenty Items (20 items)",
      ),
    ).toBe(true);

    // listPriceBooks is org-scoped, permission-gated, and projects explicit fields.
    const otherBook = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      {
        organizationId: otherOrganizationId,
        name: "Other Org Book",
        currency: "PHP",
      },
    );
    await addMembership(ctx, otherOrganizationId, harleyId, "member");
    const listed = await ctx.tHarley.query(
      api.catalog.priceBooks.listPriceBooks,
      { organizationId },
    );
    expect(listed.map((book) => book._id)).not.toContain(otherBook.priceBookId);
    const oneBook = listed.find((book) => book._id === variantFirst);
    if (!oneBook) throw new Error("book missing");
    expect(Object.keys(oneBook).sort()).toEqual(
      [
        "_creationTime",
        "_id",
        "currency",
        "items",
        "name",
        "organizationId",
        "status",
        "version",
      ].sort(),
    );
    expect(oneBook.items).toHaveLength(3);
    await expect(
      outsider.t.query(api.catalog.priceBooks.listPriceBooks, {
        organizationId,
      }),
    ).rejects.toThrow(/Not a member/);

    await flushScheduledFunctions(ctx.t);
  }, 20_000);

  test("price items add/update/delete guards, kind conversions, duplicate/base rules and audits", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Price Item Subsystem");
    const otherOrganizationId = await createOrg(ctx, "Price Item Other");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await addMembership(ctx, organizationId, harleyId, "member");

    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Items Book", currency: "PHP" },
    );
    const otherBookId = await makePriceBook(ctx, otherOrganizationId, "Other", [
      { itemId: "other", kind: "flat", amountCents: 100 },
    ]);

    // Permission + archived + cross-org guards.
    await expect(
      ctx.tHarley.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId,
        itemId: "ticket",
        kind: "flat",
        amountCents: 100,
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId: otherBookId,
        itemId: "x",
        kind: "flat",
        amountCents: 100,
      }),
    ).rejects.toThrow(/not found in this organization/);
    const archivedBook = await makePriceBook(
      ctx,
      organizationId,
      "Archived Item Book",
      [{ itemId: "archived", kind: "flat", amountCents: 100 }],
    );
    const archivedItem = await ctx.tMaker.mutation(
      api.catalog.priceBooks.addPriceItem,
      {
        organizationId,
        priceBookId: archivedBook,
        itemId: "locked",
        kind: "flat",
        amountCents: 100,
      },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.archivePriceBook, {
      organizationId,
      priceBookId: archivedBook,
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId: archivedBook,
        itemId: "x",
        kind: "flat",
        amountCents: 100,
      }),
    ).rejects.toThrow(/archived/);

    // Add validation failures.
    const addArgs = {
      organizationId,
      priceBookId,
      itemId: "ticket",
      kind: "flat" as const,
      amountCents: 100,
    };
    const invalidAdds: Array<[Record<string, unknown>, RegExp]> = [
      [
        { ...addArgs, amountCents: undefined },
        /flat items require amountCents/,
      ],
      [{ ...addArgs, setupFeeCents: 1 }, /flat items do not use/],
      [{ ...addArgs, timeRateCents: 1 }, /flat items do not use/],
      [{ ...addArgs, unitName: "hour" }, /flat items do not use/],
      [
        {
          ...addArgs,
          kind: "time",
          setupFeeCents: 0,
          timeRateCents: 1,
          unitName: "hour",
          amountCents: 10,
        },
        /time items do not use/,
      ],
      [
        {
          ...addArgs,
          kind: "time",
          amountCents: undefined,
          timeRateCents: 1,
          unitName: "hour",
        },
        /time items require/,
      ],
      [
        {
          ...addArgs,
          kind: "time",
          amountCents: undefined,
          setupFeeCents: 0,
          unitName: "hour",
        },
        /time items require/,
      ],
      [
        {
          ...addArgs,
          kind: "time",
          amountCents: undefined,
          setupFeeCents: 0,
          timeRateCents: 1,
        },
        /time items require/,
      ],
      [{ ...addArgs, amountCents: -1 }, /non-negative/],
      [{ ...addArgs, amountCents: 1.5 }, /non-negative/],
      [{ ...addArgs, amountCents: MAX_SAFE + 1 }, /non-negative/],
      [{ ...addArgs, variantName: "Default" }, /reserved/],
      [
        { ...addArgs, itemId: "orphan", variantName: "V" },
        /Base price item required/,
      ],
    ];
    for (const [args, pattern] of invalidAdds) {
      await expect(
        ctx.tMaker.mutation(
          api.catalog.priceBooks.addPriceItem,
          args as unknown as Parameters<
            typeof ctx.tMaker.mutation<
              typeof api.catalog.priceBooks.addPriceItem
            >
          >[1],
        ),
      ).rejects.toThrow(pattern);
    }

    // Valid base + variant additions.
    const { priceItemId: ticketBase } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.addPriceItem,
      {
        organizationId,
        priceBookId,
        itemId: "ticket",
        kind: "flat",
        amountCents: 10_000,
      },
    );
    const { priceItemId: ticketStudent } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.addPriceItem,
      {
        organizationId,
        priceBookId,
        itemId: "ticket",
        variantName: "Student",
        kind: "flat",
        amountCents: 8000,
      },
    );
    // Passing variantName "" on an existing item reaches the base-already-exists branch.
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId,
        itemId: "ticket",
        variantName: "",
        kind: "flat",
        amountCents: 100,
      }),
    ).rejects.toThrow(/Base price item already exists/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId,
        itemId: "ticket",
        kind: "flat",
        amountCents: 100,
      }),
    ).rejects.toThrow(/Duplicate price item/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId,
        itemId: "ticket",
        variantName: "Student",
        kind: "flat",
        amountCents: 100,
      }),
    ).rejects.toThrow(/Duplicate price item/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId,
        itemId: "ticket",
        variantName: "TimeVariant",
        kind: "time",
        setupFeeCents: 0,
        timeRateCents: 1,
        unitName: "hour",
      }),
    ).rejects.toThrow(/kind must match/);

    const { priceItemId: fabBase } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.addPriceItem,
      {
        organizationId,
        priceBookId,
        itemId: "fab",
        kind: "time",
        setupFeeCents: 15_000,
        timeRateCents: 30_000,
        unitName: "hour",
      },
    );
    const { priceItemId: fabMinute } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.addPriceItem,
      {
        organizationId,
        priceBookId,
        itemId: "fab",
        variantName: "Minute",
        kind: "time",
        setupFeeCents: 500,
        timeRateCents: 100,
        unitName: "minute",
      },
    );
    const { priceItemId: fabDay } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.addPriceItem,
      {
        organizationId,
        priceBookId,
        itemId: "fab",
        variantName: "Day",
        kind: "time",
        setupFeeCents: 1000,
        timeRateCents: 100_000,
        unitName: "day",
      },
    );
    const addedFlat = await ctx.t.run((c) =>
      c.db.get("priceItems", ticketBase),
    );
    expect(addedFlat).toMatchObject({
      itemId: "ticket",
      kind: "flat",
      amountCents: 10_000,
    });
    expect(addedFlat?.setupFeeCents).toBeUndefined();
    expect(addedFlat?.timeRateCents).toBeUndefined();
    expect(addedFlat?.unitName).toBeUndefined();
    const addedTime = await ctx.t.run((c) => c.db.get("priceItems", fabBase));
    expect(addedTime).toMatchObject({
      itemId: "fab",
      kind: "time",
      setupFeeCents: 15_000,
      timeRateCents: 30_000,
      unitName: "hour",
    });
    expect(addedTime?.amountCents).toBeUndefined();
    expect(
      (await auditRows(ctx.t, organizationId)).some(
        (row) =>
          row.action === "priceItem.added" &&
          row.targetId === fabBase &&
          row.details === "fab:Default time",
      ),
    ).toBe(true);

    // updatePriceItem/deletePriceItem failures.
    await expect(
      ctx.tHarley.mutation(api.catalog.priceBooks.updatePriceItem, {
        organizationId,
        priceItemId: ticketBase,
        amountCents: 1,
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tHarley.mutation(api.catalog.priceBooks.deletePriceItem, {
        organizationId,
        priceItemId: ticketBase,
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.updatePriceItem, {
        organizationId: otherOrganizationId,
        priceItemId: ticketBase,
        amountCents: 1,
      }),
    ).rejects.toThrow(/not found in this organization/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.deletePriceItem, {
        organizationId: otherOrganizationId,
        priceItemId: ticketBase,
      }),
    ).rejects.toThrow(/not found in this organization/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.updatePriceItem, {
        organizationId,
        priceItemId: ticketBase,
        variantName: "Default",
      }),
    ).rejects.toThrow(/reserved/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.updatePriceItem, {
        organizationId,
        priceItemId: ticketBase,
        variantName: "BaseToVariant",
      }),
    ).rejects.toThrow(/Cannot convert the base price row into a variant/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.updatePriceItem, {
        organizationId,
        priceItemId: ticketBase,
        setupFeeCents: 100,
      }),
    ).rejects.toThrow(/flat items do not use/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.updatePriceItem, {
        organizationId,
        priceItemId: fabBase,
        amountCents: 100,
      }),
    ).rejects.toThrow(/time items do not use/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.updatePriceItem, {
        organizationId,
        priceItemId: ticketStudent,
        variantName: "Student2",
        amountCents: -1,
      }),
    ).rejects.toThrow(/non-negative/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.updatePriceItem, {
        organizationId,
        priceItemId: ticketStudent,
        variantName: "",
      }),
    ).rejects.toThrow(/Duplicate price item/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.updatePriceItem, {
        organizationId,
        priceItemId: fabBase,
        kind: "flat",
        amountCents: 100,
      }),
    ).rejects.toThrow(/kind must match other rows/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.updatePriceItem, {
        organizationId,
        priceItemId: fabMinute,
        kind: "flat",
        amountCents: 100,
      }),
    ).rejects.toThrow(/kind must match the base price item kind/);

    // Archived book rejects updates/deletes.
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.updatePriceItem, {
        organizationId,
        priceItemId: archivedItem.priceItemId,
        amountCents: 200,
      }),
    ).rejects.toThrow(/archived/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.deletePriceItem, {
        organizationId,
        priceItemId: archivedItem.priceItemId,
      }),
    ).rejects.toThrow(/archived/);

    // Valid updates: rename, replace time variant, conversions.
    const renamed = await ctx.tMaker.mutation(
      api.catalog.priceBooks.updatePriceItem,
      {
        organizationId,
        priceItemId: ticketStudent,
        variantName: "Student Plus",
        amountCents: 7500,
      },
    );
    expect(renamed).toMatchObject({
      variantName: "Student Plus",
      amountCents: 7500,
    });
    const updatedTimeVariant = await ctx.tMaker.mutation(
      api.catalog.priceBooks.updatePriceItem,
      {
        organizationId,
        priceItemId: fabDay,
        setupFeeCents: 2000,
        timeRateCents: 90_000,
        unitName: "day",
      },
    );
    expect(updatedTimeVariant).toMatchObject({
      setupFeeCents: 2000,
      timeRateCents: 90_000,
      unitName: "day",
    });

    const { priceItemId: convertItem } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.addPriceItem,
      {
        organizationId,
        priceBookId,
        itemId: "convert-me",
        kind: "time",
        setupFeeCents: 100,
        timeRateCents: 20,
        unitName: "hour",
      },
    );
    const convertedToFlat = await ctx.tMaker.mutation(
      api.catalog.priceBooks.updatePriceItem,
      {
        organizationId,
        priceItemId: convertItem,
        kind: "flat",
        amountCents: 1234,
      },
    );
    expect(convertedToFlat).toMatchObject({
      kind: "flat",
      amountCents: 1234,
    });
    expect(convertedToFlat.setupFeeCents).toBeUndefined();
    expect(convertedToFlat.timeRateCents).toBeUndefined();
    expect(convertedToFlat.unitName).toBeUndefined();

    const convertedToTime = await ctx.tMaker.mutation(
      api.catalog.priceBooks.updatePriceItem,
      {
        organizationId,
        priceItemId: convertItem,
        kind: "time",
        setupFeeCents: 250,
        timeRateCents: 50,
        unitName: "minute",
      },
    );
    expect(convertedToTime).toMatchObject({
      kind: "time",
      setupFeeCents: 250,
      timeRateCents: 50,
      unitName: "minute",
    });
    expect(convertedToTime.amountCents).toBeUndefined();

    // Deleting base with variants blocked; variants can be deleted then base.
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.deletePriceItem, {
        organizationId,
        priceItemId: ticketBase,
      }),
    ).rejects.toThrow(/Cannot delete the base price row/);
    await ctx.tMaker.mutation(api.catalog.priceBooks.deletePriceItem, {
      organizationId,
      priceItemId: ticketStudent,
    });
    await ctx.tMaker.mutation(api.catalog.priceBooks.deletePriceItem, {
      organizationId,
      priceItemId: ticketBase,
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.updatePriceItem, {
        organizationId,
        priceItemId: ticketBase,
        amountCents: 1,
      }),
    ).rejects.toThrow(/Price item not found/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.deletePriceItem, {
        organizationId,
        priceItemId: ticketBase,
      }),
    ).rejects.toThrow(/Price item not found/);

    // Variant update without a base row fails closed.
    await ctx.t.run((c) => c.db.delete("priceItems", fabBase));
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.updatePriceItem, {
        organizationId,
        priceItemId: fabMinute,
        timeRateCents: 60,
      }),
    ).rejects.toThrow(/Base price item required/);

    // Time base -> flat missing amount requires explicit amount.
    const { priceItemId: needAmount } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.addPriceItem,
      {
        organizationId,
        priceBookId,
        itemId: "need-amount",
        kind: "time",
        setupFeeCents: 0,
        timeRateCents: 10,
        unitName: "hour",
      },
    );
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.updatePriceItem, {
        organizationId,
        priceItemId: needAmount,
        kind: "flat",
      }),
    ).rejects.toThrow(/flat items require amountCents/);
    const { priceItemId: needTimeFields } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.addPriceItem,
      {
        organizationId,
        priceBookId,
        itemId: "need-time-fields",
        kind: "flat",
        amountCents: 10,
      },
    );
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.updatePriceItem, {
        organizationId,
        priceItemId: needTimeFields,
        kind: "time",
      }),
    ).rejects.toThrow(/time items require/);

    const finalAudits = await auditRows(ctx.t, organizationId);
    expect(finalAudits.some((row) => row.action === "priceItem.updated")).toBe(
      true,
    );
    expect(finalAudits.some((row) => row.action === "priceItem.deleted")).toBe(
      true,
    );
    await flushScheduledFunctions(ctx.t);
  }, 20_000);

  test("archivePriceBook guards active/archived/cross-org references and archived books block pricing ops", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Price Archive Subsystem");
    const otherOrganizationId = await createOrg(ctx, "Price Archive Other");

    const bookId = await makePriceBook(ctx, organizationId, "Referenced Book", [
      { itemId: "ticket", kind: "flat", amountCents: 1000 },
    ]);
    const activeEventType = await insertEventTypeRaw(ctx.t, {
      organizationId,
      name: "Active Priced",
      slug: "archive-active-priced",
      priceBookId: bookId,
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.archivePriceBook, {
        organizationId,
        priceBookId: bookId,
      }),
    ).rejects.toThrow(/referenced by an event type/);
    await ctx.t.run((c) =>
      c.db.patch("eventTypes", activeEventType, { status: "archived" }),
    );
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.archivePriceBook, {
        organizationId,
        priceBookId: bookId,
      }),
    ).rejects.toThrow(/referenced by an event type/);

    // Cross-org event type pointing at this book id does not block archival.
    await ctx.t.run((c) =>
      c.db.patch("eventTypes", activeEventType, { priceBookId: undefined }),
    );
    const otherOrgEventType = await insertEventTypeRaw(ctx.t, {
      organizationId: otherOrganizationId,
      name: "Cross Org Priced",
      slug: "archive-cross-org-priced",
      priceBookId: bookId,
    });
    await ctx.tMaker.mutation(api.catalog.priceBooks.archivePriceBook, {
      organizationId,
      priceBookId: bookId,
    });
    let book = await ctx.t.run((c) => c.db.get("priceBooks", bookId));
    expect(book?.status).toBe("archived");
    expect(
      (await auditRows(ctx.t, organizationId)).some(
        (row) => row.action === "priceBook.archived" && row.targetId === bookId,
      ),
    ).toBe(true);
    // Double archive remains archived and re-audits.
    await ctx.tMaker.mutation(api.catalog.priceBooks.archivePriceBook, {
      organizationId,
      priceBookId: bookId,
    });
    book = await ctx.t.run((c) => c.db.get("priceBooks", bookId));
    expect(book?.status).toBe("archived");

    // Archived book rejects quote/add/update/delete.
    await expect(
      ctx.tMaker.query(api.catalog.priceBooks.quote, {
        organizationId,
        priceBookId: bookId,
        selections: [{ itemId: "ticket" }],
      }),
    ).rejects.toThrow(/archived/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId: bookId,
        itemId: "new",
        kind: "flat",
        amountCents: 100,
      }),
    ).rejects.toThrow(/archived/);
    const rows = await ctx.t.run((c) =>
      c.db
        .query("priceItems")
        .withIndex("by_book", (q) => q.eq("priceBookId", bookId))
        .collect(),
    );
    const baseRow = rows[0];
    if (!baseRow) throw new Error("row missing");
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.updatePriceItem, {
        organizationId,
        priceItemId: baseRow._id,
        amountCents: 100,
      }),
    ).rejects.toThrow(/archived/);
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.deletePriceItem, {
        organizationId,
        priceItemId: baseRow._id,
      }),
    ).rejects.toThrow(/archived/);

    // Archived books remain listed with status archived.
    const listed = await ctx.tMaker.query(
      api.catalog.priceBooks.listPriceBooks,
      { organizationId },
    );
    expect(listed.find((row) => row._id === bookId)?.status).toBe("archived");

    // Cross-org archive attempt is rejected.
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.archivePriceBook, {
        organizationId: otherOrganizationId,
        priceBookId: bookId,
      }),
    ).rejects.toThrow(/not found in this organization/);
    void otherOrgEventType;
    await flushScheduledFunctions(ctx.t);
  }, 20_000);

  test("quote enforces commercial-term tiers, variants/errors, taxes/coupons and currency exponent", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Quote Subsystem Lab");
    const otherOrganizationId = await createOrg(ctx, "Quote Subsystem Other");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const aeraId = await profileIdBySubject(ctx.t, "2");
    await addMembership(ctx, organizationId, harleyId, "member");
    await addMembership(ctx, organizationId, aeraId, "member");
    await addMembership(ctx, otherOrganizationId, aeraId, "member");
    const staffActor = await createActor(
      ctx,
      "quote-staff",
      "Quote Staff",
      "quote-staff@example.test",
    );
    await addMembership(ctx, organizationId, staffActor.id, "staff");
    const adminActor = await createActor(
      ctx,
      "quote-admin",
      "Quote Admin",
      "quote-admin@example.test",
    );
    await addMembership(ctx, organizationId, adminActor.id, "admin");
    const outsider = await createActor(
      ctx,
      "quote-outsider",
      "Quote Outsider",
      "quote-outsider@example.test",
    );

    const priceBookId = await makePriceBook(ctx, organizationId, "Quote Book", [
      { itemId: "ticket", kind: "flat", amountCents: 10_000 },
      {
        itemId: "ticket",
        variantName: "Student",
        kind: "flat",
        amountCents: 8000,
      },
      {
        itemId: "fab",
        kind: "time",
        setupFeeCents: 1000,
        timeRateCents: 6000,
        unitName: "hour",
      },
      {
        itemId: "fab",
        variantName: "Minute",
        kind: "time",
        setupFeeCents: 500,
        timeRateCents: 100,
        unitName: "minute",
      },
    ]);
    const jpyBook = await makePriceBook(
      ctx,
      organizationId,
      "JPY Book",
      [{ itemId: "ticket", kind: "flat", amountCents: 500 }],
      "JPY",
    );
    const kdwBook = await makePriceBook(
      ctx,
      organizationId,
      "KWD Book",
      [{ itemId: "ticket", kind: "flat", amountCents: 500 }],
      "KWD",
    );

    // Member plain quote + variants/quantity/duration.
    const plain = await ctx.tHarley.query(api.catalog.priceBooks.quote, {
      organizationId,
      priceBookId,
      selections: [
        { itemId: "ticket", variant: "Student", quantity: 2 },
        { itemId: "fab", variant: "Minute", durationMinutes: 90 },
      ],
    });
    expect(plain.lines[0]).toMatchObject({
      itemId: "ticket",
      variant: "Student",
      baseFeeCents: 8000,
      quantity: 2,
      lineTotalCents: 16_000,
    });
    expect(plain.lines[1]).toMatchObject({
      itemId: "fab",
      variant: "Minute",
      baseFeeCents: 500,
      timeCostCents: 9000,
      lineTotalCents: 9500,
    });
    expect(plain.subtotalCents).toBe(25_500);
    expect(plain.exponent).toBe(2);
    const defaultVariant = await ctx.tHarley.query(
      api.catalog.priceBooks.quote,
      {
        organizationId,
        priceBookId,
        selections: [{ itemId: "ticket", variant: "Default" }],
      },
    );
    expect(defaultVariant.lines[0]).toMatchObject({
      variant: null,
      baseFeeCents: 10_000,
    });
    const jpy = await ctx.tHarley.query(api.catalog.priceBooks.quote, {
      organizationId,
      priceBookId: jpyBook,
      selections: [{ itemId: "ticket" }],
    });
    expect(jpy.exponent).toBe(0);
    const kdw = await ctx.tHarley.query(api.catalog.priceBooks.quote, {
      organizationId,
      priceBookId: kdwBook,
      selections: [{ itemId: "ticket" }],
    });
    expect(kdw.exponent).toBe(3);

    // Member allowed empty coupons/materials and taxInclusive alone.
    const noTerms = await ctx.tHarley.query(api.catalog.priceBooks.quote, {
      organizationId,
      priceBookId,
      selections: [{ itemId: "ticket", materials: [] }],
      coupons: [],
      taxInclusive: true,
    });
    expect(noTerms.totalCents).toBe(10_000);

    const deniedTerms: Array<Record<string, unknown>> = [
      { discountBp: 0 },
      { depositBp: 0 },
      { taxRateBp: 0 },
      { coupons: [{ code: "C", kind: "fixed", amountCents: 100 }] },
      {
        selections: [
          {
            itemId: "ticket",
            materials: [{ unitPriceCents: 100, quantityMilli: 1000 }],
          },
        ],
      },
    ];
    for (const extra of deniedTerms) {
      await expect(
        ctx.tHarley.query(api.catalog.priceBooks.quote, {
          organizationId,
          priceBookId,
          selections: [{ itemId: "ticket" }],
          ...extra,
        }),
      ).rejects.toThrow(/staff/);
    }

    // Staff-tier roles and platform-admin members receive full terms.
    const fullTerms = {
      organizationId,
      priceBookId,
      selections: [
        { itemId: "ticket", quantity: 1 },
        {
          itemId: "fab",
          durationMinutes: 90,
          materials: [{ unitPriceCents: 333, quantityMilli: 1500 }],
        },
      ],
      coupons: [
        { code: "SAVE", kind: "fixed" as const, amountCents: 500 },
        { code: "OFF", kind: "percent" as const, valueBp: 1000 },
      ],
      couponsStack: true,
      discountBp: 1000,
      taxRateBp: 1200,
      taxInclusive: false,
      depositBp: 5000,
    };
    const staffQuote = await staffActor.t.query(
      api.catalog.priceBooks.quote,
      fullTerms,
    );
    const adminQuote = await adminActor.t.query(
      api.catalog.priceBooks.quote,
      fullTerms,
    );
    const platformQuote = await ctx.tAera.query(
      api.catalog.priceBooks.quote,
      fullTerms,
    );
    const ownerQuote = await ctx.tMaker.query(
      api.catalog.priceBooks.quote,
      fullTerms,
    );
    expect(staffQuote.couponDiscountCents).toBeGreaterThan(0);
    expect(adminQuote).toEqual(staffQuote);
    expect(platformQuote).toEqual(staffQuote);
    expect(ownerQuote).toEqual(staffQuote);
    // Explicit arithmetic: subtotal = 10000 + (1000+9000) + 500 = 20500.
    // stacked coupons: 20500*10%=2050 + 500 fixed => 2550; after = 17950;
    // discountBp 10% => 1795; net 16155; tax 12% => 1939; total 18094; deposit 9047.
    expect(staffQuote).toMatchObject({
      subtotalCents: 20_500,
      couponDiscountCents: 2550,
      appliedCoupons: ["SAVE", "OFF"],
      discountBp: 1000,
      discountCents: 1795,
      netCents: 16_155,
      taxBp: 1200,
      taxCents: 1939,
      totalCents: 18_094,
      depositCents: 9047,
      balanceDueCents: 9047,
    });
    // Best (non-stacked) coupon selects the larger single coupon.
    const bestCoupon = await ctx.tMaker.query(api.catalog.priceBooks.quote, {
      organizationId,
      priceBookId,
      selections: [{ itemId: "ticket" }],
      coupons: [
        { code: "F", kind: "fixed", amountCents: 1000 },
        { code: "P", kind: "percent", valueBp: 500 },
      ],
    });
    expect(bestCoupon).toMatchObject({
      couponDiscountCents: 1000,
      appliedCoupons: ["F"],
    });
    // Below-minimum coupon is skipped and reported.
    const skipped = await ctx.tMaker.query(api.catalog.priceBooks.quote, {
      organizationId,
      priceBookId,
      selections: [{ itemId: "ticket" }],
      coupons: [
        {
          code: "MIN",
          kind: "fixed",
          amountCents: 500,
          minSubtotalCents: 99_999,
        },
      ],
    });
    expect(skipped).toMatchObject({
      couponDiscountCents: 0,
      appliedCoupons: [],
      skippedCoupons: [{ code: "MIN", reason: "below-minimum" }],
    });
    // Tax inclusive quote.
    const inclusive = await ctx.tMaker.query(api.catalog.priceBooks.quote, {
      organizationId,
      priceBookId,
      selections: [{ itemId: "ticket" }],
      taxRateBp: 1200,
      taxInclusive: true,
    });
    expect(inclusive).toMatchObject({
      netCents: 10_000,
      taxCents: 1071,
      totalCents: 10_000,
    });

    // Non-member, outsider, and cross-org book access are denied.
    await expect(
      outsider.t.query(api.catalog.priceBooks.quote, {
        organizationId,
        priceBookId,
        selections: [{ itemId: "ticket" }],
      }),
    ).rejects.toThrow(/Not a member/);
    await expect(
      ctx.tMaker.query(api.catalog.priceBooks.quote, {
        organizationId: otherOrganizationId,
        priceBookId,
        selections: [{ itemId: "ticket" }],
      }),
    ).rejects.toThrow(/not found in this organization/);

    // Unknown item/variant/invalid inputs fail through the kernel.
    const queryWith = (overrides: Record<string, unknown>) =>
      ctx.tMaker.query(api.catalog.priceBooks.quote, {
        organizationId,
        priceBookId,
        ...overrides,
      } as never);
    for (const [args, pattern] of [
      [{ selections: [{ itemId: "nope" }] }, /Unknown price variant/],
      [
        { selections: [{ itemId: "ticket", variant: "Nope" }] },
        /Unknown price variant/,
      ],
      [
        {
          selections: [{ itemId: "fab", variant: "Nope", durationMinutes: 60 }],
        },
        /Unknown price variant/,
      ],
      [{ selections: [{ itemId: "ticket", quantity: 0 }] }, /quantity/],
      [
        {
          selections: [{ itemId: "ticket" }],
          discountBp: 10_001,
        },
        /discountBp/,
      ],
      [
        {
          selections: [{ itemId: "ticket" }],
          taxRateBp: 100_001,
        },
        /tax rateBp/,
      ],
      [
        {
          selections: [{ itemId: "ticket" }],
          coupons: [
            { code: "DUP", kind: "fixed", amountCents: 1 },
            { code: "DUP", kind: "fixed", amountCents: 2 },
          ],
        },
        /duplicate coupon code/,
      ],
      [
        {
          selections: [
            {
              itemId: "ticket",
              materials: [{ unitPriceCents: -1, quantityMilli: 1000 }],
            },
          ],
        },
        /unitPriceCents/,
      ],
    ] as const) {
      await expect(queryWith(args as Record<string, unknown>)).rejects.toThrow(
        pattern,
      );
    }

    // Corrupt stored rows fail closed during quote conversion.
    const corruptBook = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Corrupt Quote", currency: "PHP" },
    );
    await ctx.t.run((c) =>
      c.db.insert("priceItems", {
        priceBookId: corruptBook.priceBookId,
        itemId: "broken",
        kind: "flat",
      }),
    );
    await expect(
      ctx.tMaker.query(api.catalog.priceBooks.quote, {
        organizationId,
        priceBookId: corruptBook.priceBookId,
        selections: [{ itemId: "broken" }],
      }),
    ).rejects.toThrow(/amountCents/);
    await flushScheduledFunctions(ctx.t);
  }, 20_000);

  test("toKernelBook validates stored fields strictly and resolves variant units", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Kernel Book Strict Lab");
    const flatBookId = await makePriceBook(ctx, organizationId, "Flat Book", [
      { itemId: "ticket", kind: "flat", amountCents: 10_000 },
      {
        itemId: "ticket",
        variantName: "Student",
        kind: "flat",
        amountCents: 8000,
      },
    ]);
    const timeBookId = await makePriceBook(ctx, organizationId, "Time Book", [
      {
        itemId: "fab",
        kind: "time",
        setupFeeCents: 1000,
        timeRateCents: 6000,
        unitName: "hour",
      },
      {
        itemId: "fab",
        variantName: "Minute",
        kind: "time",
        setupFeeCents: 500,
        timeRateCents: 100,
        unitName: "minute",
      },
    ]);
    const docs = await ctx.t.run(async (c) => {
      const flatBook = await c.db.get("priceBooks", flatBookId);
      const flatRows = await c.db
        .query("priceItems")
        .withIndex("by_book", (q) => q.eq("priceBookId", flatBookId))
        .collect();
      const timeBook = await c.db.get("priceBooks", timeBookId);
      const timeRows = await c.db
        .query("priceItems")
        .withIndex("by_book", (q) => q.eq("priceBookId", timeBookId))
        .collect();
      return { flatBook, flatRows, timeBook, timeRows };
    });
    const { flatBook, flatRows, timeBook, timeRows } = docs;
    if (!flatBook || !timeBook) throw new Error("book missing");
    const flatBase = flatRows.find((row) => row.variantName === undefined);
    const flatVariant = flatRows.find((row) => row.variantName !== undefined);
    const timeBase = timeRows.find((row) => row.variantName === undefined);
    const timeVariant = timeRows.find((row) => row.variantName !== undefined);
    if (!flatBase || !flatVariant || !timeBase || !timeVariant) {
      throw new Error("rows missing");
    }

    const invalidBookCurrencies = ["php", "US", "USDT", ""];
    for (const currency of invalidBookCurrencies) {
      expect(() => toKernelBook({ ...flatBook, currency }, flatRows)).toThrow(
        /currency/,
      );
    }
    expect(() =>
      toKernelBook(flatBook, [{ ...flatBase, itemId: "   " }]),
    ).toThrow(/empty itemId/);
    expect(() =>
      toKernelBook(flatBook, [
        { ...flatBase, itemId: 123 as unknown as string },
      ]),
    ).toThrow(/empty itemId/);
    expect(() => toKernelBook(flatBook, [flatVariant])).toThrow(/no base row/);
    expect(() =>
      toKernelBook(flatBook, [
        flatBase,
        { ...flatBase, _id: "duplicate-base" as Id<"priceItems"> },
      ]),
    ).toThrow(/multiple base rows/);
    expect(() =>
      toKernelBook(flatBook, [
        flatBase,
        {
          ...flatBase,
          _id: "empty-variant" as Id<"priceItems">,
          variantName: "",
        },
      ]),
    ).toThrow(/multiple base rows/);
    expect(() =>
      toKernelBook(flatBook, [{ ...flatBase, variantName: "" }]),
    ).not.toThrow();
    expect(() =>
      toKernelBook(flatBook, [
        {
          ...flatBase,
          kind: "week" as unknown as Doc<"priceItems">["kind"],
        },
      ]),
    ).toThrow(/unknown kind/);
    expect(() =>
      toKernelBook(flatBook, [
        flatBase,
        {
          ...flatVariant,
          kind: "week" as unknown as Doc<"priceItems">["kind"],
        },
      ]),
    ).toThrow(/unknown kind/);
    expect(() =>
      toKernelBook(flatBook, [
        flatBase,
        { ...flatBase, _id: "v0" as Id<"priceItems">, variantName: "Default" },
      ]),
    ).toThrow(/invalid variant name/);
    expect(() =>
      toKernelBook(flatBook, [
        { ...flatBase, kind: "invalid" as unknown as "flat" },
      ]),
    ).toThrow(/unknown kind/);
    expect(() =>
      toKernelBook(flatBook, [
        flatBase,
        { ...flatVariant, variantName: 123 as unknown as string },
      ]),
    ).toThrow(/invalid variant name/);
    expect(() =>
      toKernelBook(flatBook, [
        flatBase,
        {
          ...flatVariant,
          kind: "time" as unknown as Doc<"priceItems">["kind"],
        },
      ]),
    ).toThrow(/does not match base kind/);
    expect(() =>
      toKernelBook(flatBook, [
        flatBase,
        { ...flatVariant, _id: "v1" as Id<"priceItems"> },
        {
          ...flatVariant,
          _id: "v2" as Id<"priceItems">,
          variantName: "Student",
        },
      ]),
    ).toThrow(/duplicate variant/);
    expect(() =>
      toKernelBook(flatBook, [{ ...flatBase, setupFeeCents: 1 }]),
    ).toThrow(/flat item has time-only fields/);
    expect(() =>
      toKernelBook(flatBook, [
        flatBase,
        { ...flatVariant, unitName: "hour" as "hour" },
      ]),
    ).toThrow(/flat item has time-only fields/);
    expect(() =>
      toKernelBook(flatBook, [{ ...flatBase, amountCents: undefined }]),
    ).toThrow(/amountCents/);
    for (const bad of [-1, 1.5, MAX_SAFE + 1]) {
      expect(() =>
        toKernelBook(flatBook, [{ ...flatBase, amountCents: bad }]),
      ).toThrow(/amountCents/);
    }
    expect(() =>
      toKernelBook(flatBook, [
        flatBase,
        { ...flatVariant, amountCents: undefined },
      ]),
    ).toThrow(/amountCents is required/);
    expect(() =>
      toKernelBook(flatBook, [flatBase, { ...flatVariant, amountCents: -1 }]),
    ).toThrow(/amountCents/);

    expect(() =>
      toKernelBook(timeBook, [{ ...timeBase, amountCents: 5 }]),
    ).toThrow(/time item has amountCents/);
    expect(() =>
      toKernelBook(timeBook, [{ ...timeBase, setupFeeCents: undefined }]),
    ).toThrow(/setupFeeCents/);
    expect(() =>
      toKernelBook(timeBook, [{ ...timeBase, timeRateCents: undefined }]),
    ).toThrow(/timeRateCents/);
    expect(() =>
      toKernelBook(timeBook, [{ ...timeBase, unitName: undefined }]),
    ).toThrow(/unitName/);
    expect(() =>
      toKernelBook(timeBook, [
        { ...timeBase, unitName: "week" as unknown as "hour" },
      ]),
    ).toThrow(/unitName/);
    expect(() =>
      toKernelBook(timeBook, [
        {
          ...timeBase,
          kind: "week" as unknown as Doc<"priceItems">["kind"],
        },
      ]),
    ).toThrow(/unknown kind/);
    expect(() =>
      toKernelBook(timeBook, [timeBase, { ...timeVariant, amountCents: 5 }]),
    ).toThrow(/time item has amountCents/);
    expect(() =>
      toKernelBook(timeBook, [
        timeBase,
        { ...timeVariant, setupFeeCents: undefined },
      ]),
    ).toThrow(/setupFeeCents/);
    expect(() =>
      toKernelBook(timeBook, [
        timeBase,
        { ...timeVariant, timeRateCents: undefined },
      ]),
    ).toThrow(/timeRateCents/);
    expect(() =>
      toKernelBook(timeBook, [
        timeBase,
        { ...timeVariant, unitName: undefined },
      ]),
    ).toThrow(/unitName/);
    expect(() =>
      toKernelBook(timeBook, [
        timeBase,
        { ...timeVariant, unitName: "week" as unknown as "hour" },
      ]),
    ).toThrow(/unitName/);

    // Valid flat/time conversion, including variant unitName and optional variants omission.
    const flatKernel = toKernelBook(flatBook, flatRows);
    const flatItem = flatKernel.items[0];
    expect(flatItem).toMatchObject({
      id: "ticket",
      kind: "flat",
      amountCents: 10_000,
      variants: [{ name: "Student", amountCents: 8000 }],
    });
    const timeKernel = toKernelBook(timeBook, timeRows);
    const timeItem = timeKernel.items[0];
    expect(timeItem).toMatchObject({
      id: "fab",
      kind: "time",
      setupFeeCents: 1000,
      timeRateCents: 6000,
      unitName: "hour",
      variants: [
        {
          name: "Minute",
          setupFeeCents: 500,
          timeRateCents: 100,
          unitName: "minute",
        },
      ],
    });
    const noVariants = toKernelBook(flatBook, [flatBase]);
    expect(noVariants.items[0]).not.toHaveProperty("variants");
    const reordered = toKernelBook(flatBook, [flatVariant, flatBase]);
    expect(reordered.items).toHaveLength(1);
    expect(reordered.id).toBe(flatBookId);
    void systemTaskCleanup;
  }, 20_000);
});

function systemTaskCleanup(): void {}

describe("subsystem catalog: join indexes and cross-cutting guards", () => {
  test("eventType resource/material joins dedupe, replace, authorize and propagate to occurrences", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Join Index Subsystem");
    const otherOrganizationId = await createOrg(ctx, "Join Index Other");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await addMembership(ctx, organizationId, harleyId, "member");

    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Join Event",
        slug: "join-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
      },
    );
    const makeResource = async (name: string, org = organizationId) =>
      (
        await ctx.tMaker.mutation(api.catalog.resources.createResource, {
          organizationId: org,
          name,
          category: "room",
          type: "space",
          description: "x",
          quantityTotal: 2,
        })
      ).resourceId;
    const makeMaterial = async (name: string, org = organizationId) =>
      (
        await ctx.tMaker.mutation(api.catalog.materials.createMaterial, {
          organizationId: org,
          name,
          category: "Filament",
          unit: "g",
          initialStockMilli: 1000,
        })
      ).materialId;

    const r1 = await makeResource("Join Resource 1");
    const r2 = await makeResource("Join Resource 2");
    const otherResource = await makeResource(
      "Other Resource",
      otherOrganizationId,
    );
    const m1 = await makeMaterial("Join Material 1");
    const m2 = await makeMaterial("Join Material 2");
    const otherMaterial = await makeMaterial(
      "Other Material",
      otherOrganizationId,
    );

    await expect(
      ctx.tHarley.mutation(api.events.eventTypes.setEventTypeResources, {
        organizationId,
        eventTypeId,
        resourceIds: [r1],
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
        organizationId,
        eventTypeId,
        resourceIds: [otherResource],
      }),
    ).rejects.toThrow(/Resource not found in this organization/);
    await expect(
      ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
        organizationId,
        eventTypeId,
        materialIds: [otherMaterial],
      }),
    ).rejects.toThrow(/Material not found in this organization/);

    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      organizationId,
      eventTypeId,
      resourceIds: [r1, r2, r1],
    });
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
      organizationId,
      eventTypeId,
      materialIds: [m1, m2, m2],
    });
    const joinRows = await ctx.t.run(async (c) => ({
      resources: await c.db
        .query("eventTypeResources")
        .withIndex("by_type", (q) => q.eq("eventTypeId", eventTypeId))
        .collect(),
      materials: await c.db
        .query("eventTypeMaterials")
        .withIndex("by_type", (q) => q.eq("eventTypeId", eventTypeId))
        .collect(),
    }));
    expect(new Set(joinRows.resources.map((row) => row.resourceId))).toEqual(
      new Set([r1, r2]),
    );
    expect(joinRows.resources).toHaveLength(2);
    expect(new Set(joinRows.materials.map((row) => row.materialId))).toEqual(
      new Set([m1, m2]),
    );
    expect(joinRows.materials).toHaveLength(2);
    const joinAudits = await auditRows(ctx.t, organizationId);
    expect(
      joinAudits.some(
        (row) =>
          row.action === "eventType.resourcesUpdated" &&
          row.details === "resources=3",
      ),
    ).toBe(true);
    expect(
      joinAudits.some(
        (row) =>
          row.action === "eventType.materialsUpdated" &&
          row.details === "materials=3",
      ),
    ).toBe(true);

    // getEventTypeBySlug (staff) exposes joins and price book items sorted.
    const priceBookId = await makePriceBook(ctx, organizationId, "Join Book", [
      { itemId: "zeta", kind: "flat", amountCents: 100 },
      { itemId: "alpha", kind: "flat", amountCents: 200 },
    ]);
    const { eventTypeId: pricedTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Priced Slug Event",
        slug: "priced-slug-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
      },
    );
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      organizationId,
      eventTypeId: pricedTypeId,
      resourceIds: [r1],
    });
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
      organizationId,
      eventTypeId: pricedTypeId,
      materialIds: [m1],
    });
    const slugDetail = await ctx.tMaker.query(
      api.events.eventTypes.getEventTypeBySlug,
      { organizationId, slug: "  priced-slug-event  " },
    );
    expect(slugDetail.resourceIds).toEqual([r1]);
    expect(slugDetail.materialIds).toEqual([m1]);
    expect(slugDetail.priceBook?.items.map((item) => item.itemId)).toEqual([
      "alpha",
      "zeta",
    ]);
    await expect(
      ctx.tHarley.query(api.events.eventTypes.getEventTypeBySlug, {
        organizationId,
        slug: "priced-slug-event",
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tMaker.query(api.events.eventTypes.getEventTypeBySlug, {
        organizationId,
        slug: "   ",
      }),
    ).rejects.toThrow(/not found/);
    await expect(
      ctx.tMaker.query(api.events.eventTypes.getEventTypeBySlug, {
        organizationId,
        slug: "missing-slug",
      }),
    ).rejects.toThrow(/not found/);
    const otherBook = await makePriceBook(
      ctx,
      otherOrganizationId,
      "Other Book",
      [{ itemId: "x", kind: "flat", amountCents: 1 }],
    );
    await ctx.t.run((c) =>
      c.db.patch("eventTypes", pricedTypeId, { priceBookId: otherBook }),
    );
    const crossBookDetail = await ctx.tMaker.query(
      api.events.eventTypes.getEventTypeBySlug,
      { organizationId, slug: "priced-slug-event" },
    );
    expect(crossBookDetail.priceBook).toBeNull();

    // Replacement removes stale rows (by_resource indices update).
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      organizationId,
      eventTypeId,
      resourceIds: [r2],
    });
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
      organizationId,
      eventTypeId,
      materialIds: [],
    });
    const r1Joins = await ctx.t.run((c) =>
      c.db
        .query("eventTypeResources")
        .withIndex("by_resource", (q) => q.eq("resourceId", r1))
        .collect(),
    );
    expect(r1Joins).toHaveLength(1); // still joined to pricedTypeId
    const eventJoins = await ctx.t.run(async (c) => ({
      resources: await c.db
        .query("eventTypeResources")
        .withIndex("by_type", (q) => q.eq("eventTypeId", eventTypeId))
        .collect(),
      materials: await c.db
        .query("eventTypeMaterials")
        .withIndex("by_type", (q) => q.eq("eventTypeId", eventTypeId))
        .collect(),
    }));
    expect(eventJoins.resources.map((row) => row.resourceId)).toEqual([r2]);
    expect(eventJoins.materials).toEqual([]);

    // createOccurrence inherits joins unless overridden, and dedupes overrides.
    const start = nextMonday9am();
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      organizationId,
      eventTypeId,
      resourceIds: [r1, r2],
    });
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
      organizationId,
      eventTypeId,
      materialIds: [m1, m2],
    });
    const inherited = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start,
        endsAt: start + HOUR,
      },
    );
    const inheritedDoc = await ctx.t.run((c) =>
      c.db.get("occurrences", inherited.occurrenceId),
    );
    expect(inheritedDoc?.resourceIds).toEqual([r1, r2]);
    expect(inheritedDoc?.materialIds).toEqual([m1, m2]);
    const overridden = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start + 2 * HOUR,
        endsAt: start + 3 * HOUR,
        resourceIds: [r2, r2],
        materialIds: [m1, m1],
      },
    );
    const overriddenDoc = await ctx.t.run((c) =>
      c.db.get("occurrences", overridden.occurrenceId),
    );
    expect(overriddenDoc?.resourceIds).toEqual([r2]);
    expect(overriddenDoc?.materialIds).toEqual([m1]);

    await flushScheduledFunctions(ctx.t);
  }, 20_000);

  test("catalog write and stock rate limits reject with rate-limit errors", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Catalog Rate Limit Lab");

    // Create the material before consuming the shared catalogTextWrite bucket.
    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Rate Material",
        category: "Filament",
        unit: "g",
        initialStockMilli: 100_000,
      },
    );

    let allowed = 0;
    let limited = 0;
    for (let i = 0; i < 30; i++) {
      try {
        await ctx.tMaker.mutation(api.catalog.resources.createResource, {
          organizationId,
          name: `Rate Resource ${i}`,
          category: "room",
          type: "space",
          description: "x",
          quantityTotal: 1,
        });
        allowed++;
      } catch (error) {
        limited++;
        expect(String(error)).toMatch(/rate|RateLimited|limit/i);
      }
    }
    expect(allowed).toBeGreaterThan(0);
    expect(limited).toBeGreaterThan(0);
    const listed = await ctx.tMaker.query(api.catalog.resources.listResources, {
      organizationId,
    });
    expect(listed).toHaveLength(allowed);
    const createdAudits = (await auditRows(ctx.t, organizationId)).filter(
      (row) => row.action === "resource.created",
    );
    expect(createdAudits).toHaveLength(allowed);

    let stockAllowed = 0;
    let stockLimited = 0;
    for (let i = 0; i < 30; i++) {
      try {
        await ctx.tMaker.mutation(api.catalog.materials.adjustStock, {
          organizationId,
          materialId,
          deltaMilli: 1,
          reason: "adjustment",
          referenceId: `stock-rate-${i}`,
        });
        stockAllowed++;
      } catch (error) {
        stockLimited++;
        expect(String(error)).toMatch(/rate|RateLimited|limit/i);
      }
    }
    expect(stockAllowed).toBeGreaterThan(0);
    expect(stockLimited).toBeGreaterThan(0);
    const material = await ctx.t.run((c) =>
      c.db.get("catalogMaterials", materialId),
    );
    expect(material?.currentStockMilli).toBe(100_000 + stockAllowed);
    const movements = await ctx.tMaker.query(
      api.catalog.materials.listStockMovements,
      { organizationId, materialId },
    );
    expect(movements).toHaveLength(stockAllowed + 1);
    await flushScheduledFunctions(ctx.t);
  }, 20_000);

  test("canonical primary base item follows creation order for booking pricing", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Primary Item Subsystem");
    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Primary Book", currency: "PHP" },
    );
    // zeta created first, alpha second: creation order must win over itemId sort.
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "zeta",
      kind: "flat",
      amountCents: 12_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "alpha",
      kind: "flat",
      amountCents: 8000,
    });
    const loaded = await ctx.t.run((c) =>
      loadBookingPriceBook({ db: c.db }, { organizationId, priceBookId }),
    );
    expect(loaded.primaryItemId).toBe("zeta");
    expect(loaded.baseRow.itemId).toBe("zeta");
    expect(loaded.kernelBook.items.map((item) => item.id)).toEqual([
      "zeta",
      "alpha",
    ]);
    // The quote endpoint prices each item by id consistently with the primary.
    const quote = await ctx.tMaker.query(api.catalog.priceBooks.quote, {
      organizationId,
      priceBookId,
      selections: [{ itemId: loaded.primaryItemId }],
    });
    expect(quote.totalCents).toBe(12_000);
    await flushScheduledFunctions(ctx.t);
  }, 20_000);

  test("price book write rate limit and scan/row bounds fail closed", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Price Bounds Lab");

    // Create bounded fixtures before consuming the shared catalogTextWrite bucket.
    const { priceBookId: bigBook } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Big Book", currency: "PHP" },
    );
    const { priceBookId: archiveBook } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Archive Bounds", currency: "PHP" },
    );
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 501; i++) {
        await c.db.insert("priceItems", {
          priceBookId: bigBook,
          itemId: `item-${i}`,
          kind: "flat",
          amountCents: 100,
        });
      }
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId: bigBook,
        itemId: "overflow",
        kind: "flat",
        amountCents: 100,
      }),
    ).rejects.toThrow(/exceeds the maximum of 500 price items/);

    // 501 active event types exceed archive reference scan bound.
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 501; i++) {
        await c.db.insert("eventTypes", {
          organizationId,
          name: `Scan Event ${i}`,
          slug: `scan-event-${i}`,
          description: "bounds",
          timeZone: "Asia/Manila",
          durationMinutes: 60,
          capacity: 5,
          visibility: "public",
          status: "active",
        });
      }
    });
    await expect(
      ctx.tMaker.mutation(api.catalog.priceBooks.archivePriceBook, {
        organizationId,
        priceBookId: archiveBook,
      }),
    ).rejects.toThrow(/Too many event types/);

    let allowed = 0;
    let limited = 0;
    for (let i = 0; i < 30; i++) {
      try {
        await ctx.tMaker.mutation(api.catalog.priceBooks.createPriceBook, {
          organizationId,
          name: `Rate Book ${i}`,
          currency: "PHP",
        });
        allowed++;
      } catch (error) {
        limited++;
        expect(String(error)).toMatch(/rate|RateLimited|limit/i);
      }
    }
    expect(allowed).toBeGreaterThan(0);
    expect(limited).toBeGreaterThan(0);

    await expect(
      ctx.tMaker.query(api.catalog.priceBooks.listPriceBooks, {
        organizationId,
      }),
    ).rejects.toThrow(/exceeds the maximum of 500 price items/);
    await expect(
      ctx.tMaker.query(api.catalog.priceBooks.quote, {
        organizationId,
        priceBookId: bigBook,
        selections: [{ itemId: "item-0" }],
      }),
    ).rejects.toThrow(/exceeds the maximum of 500 price items/);
    await flushScheduledFunctions(ctx.t);
  }, 30_000);
});
