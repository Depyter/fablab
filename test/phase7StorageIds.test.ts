import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import {
  flushScheduledFunctions,
  resolveTestSubject,
  setupUsers,
} from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Storage-ID stripping fixtures create benign catalog/booking text; text
// moderation is covered fail-closed in phase7ModerationQueue.test.ts.
enableUnmoderatedTextForTests();

const HOUR = 3_600_000;
const DAY = 86_400_000;

function nextMonday9am(offsetMinutes = 480): number {
  const today = startOfDayWithOffset(Date.now(), offsetMinutes);
  const dow = weekdayWithOffset(today, offsetMinutes);
  const diff = (1 - dow + 7) % 7;
  let candidate = today + diff * DAY + 9 * HOUR;
  if (candidate <= Date.now()) candidate += 7 * DAY;
  return candidate;
}

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function profileIdBySubject(
  t: Ctx["t"],
  subject: string,
): Promise<Id<"userProfile">> {
  const id = await t.run(async (ctx) => {
    const profile = await ctx.db
      .query("userProfile")
      .withIndex("by_userId", (q) =>
        q.eq("userId", resolveTestSubject(t, subject)),
      )
      .first();
    return profile?._id;
  });
  if (!id) throw new Error(`no profile for subject ${subject}`);
  return id;
}

async function createOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function inviteMember(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  email: string,
  role: "member" | "staff",
  accepter: Ctx["tHarley"] | Ctx["tMaker"],
) {
  const { invitationId } = await ctx.tMaker.mutation(
    api.identity.memberships.inviteMember,
    { organizationId, email, role },
  );
  await accepter.mutation(api.identity.memberships.acceptInvitation, {
    invitationId,
  });
}

async function insertFile(
  t: Ctx["t"],
  uploaderId: Id<"userProfile">,
  name: string,
  options: {
    organizationId?: Id<"organizations">;
    mimeType?: string;
    moderationStatus?: "clean" | "pending" | "flagged";
  } = {},
): Promise<{ fileId: Id<"fileRecords">; storageId: Id<"_storage"> }> {
  return await t.run(async (ctx) => {
    const mimeType = options.mimeType ?? "image/png";
    const moderationStatus = options.moderationStatus ?? "clean";
    const storageId = await ctx.storage.store(
      new Blob([name], { type: mimeType }),
    );
    const fileId = await ctx.db.insert("fileRecords", {
      ...(options.organizationId
        ? { organizationId: options.organizationId }
        : {}),
      storageId,
      originalName: name,
      mimeType,
      status: moderationStatus === "flagged" ? "flagged" : "pending",
      moderationStatus,
      uploadedBy: uploaderId,
    });
    return { fileId, storageId };
  });
}

function expectNoStorageIdLeak(
  value: unknown,
  rawStorageIds: Array<string>,
): void {
  const json = JSON.stringify(value);
  expect(json).not.toMatch(/storageId/i);
  expect(json).not.toMatch(/"_storage"/);
  for (const storageId of rawStorageIds) {
    expect(json).not.toContain(storageId);
  }
}

describe("Phase 7 storage ID stripping across cross-entity DTOs", () => {
  test("files gateway strips storage IDs while clean files remain resolvable", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Storage Files Lab");
    await inviteMember(
      ctx,
      organizationId,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );

    const uploadStorageId = await ctx.t.run((c) =>
      c.storage.store(new Blob(["clean"], { type: "image/png" })),
    );
    const tracked = await ctx.tHarley.mutation(
      api.filesGateway.files.trackUpload,
      {
        organizationId,
        originalName: "clean.png",
        upload: uploadStorageId,
        size: 5,
        type: "image/png",
      },
    );
    expect(tracked).toEqual({ fileId: expect.any(String) });
    expect(tracked).not.toHaveProperty("storageId");
    expectNoStorageIdLeak(tracked, [uploadStorageId]);

    const retry = await ctx.tHarley.mutation(
      api.filesGateway.files.trackUpload,
      {
        organizationId,
        originalName: "clean.png",
        upload: uploadStorageId,
        size: 5,
        type: "image/png",
      },
    );
    expect(retry).toEqual({
      fileId: tracked.fileId,
      deduplicated: true,
    });
    expect(retry).not.toHaveProperty("storageId");
    expectNoStorageIdLeak(retry, [uploadStorageId]);

    const pendingStorageId = await ctx.t.run((c) =>
      c.storage.store(new Blob(["pending"], { type: "image/png" })),
    );
    const pendingTracked = await ctx.tHarley.mutation(
      api.filesGateway.files.trackUpload,
      {
        organizationId,
        originalName: "pending.png",
        upload: pendingStorageId,
        size: 7,
        type: "image/png",
      },
    );
    expect(pendingTracked).not.toHaveProperty("storageId");
    expectNoStorageIdLeak(pendingTracked, [uploadStorageId, pendingStorageId]);

    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId: tracked.fileId,
      status: "clean",
    });

    const statuses = await ctx.tHarley.query(
      api.filesGateway.files.getFileStatuses,
      {
        organizationId,
        fileIds: [tracked.fileId, pendingTracked.fileId],
      },
    );
    expect(statuses).toHaveLength(2);
    expectNoStorageIdLeak(statuses, [uploadStorageId, pendingStorageId]);

    const cleanStatus = statuses[0];
    expect(cleanStatus).toMatchObject({
      fileId: tracked.fileId,
      status: "pending",
      moderationStatus: "clean",
      moderationCategories: null,
      fileName: "clean.png",
      eligible: true,
    });
    expect(cleanStatus?.moderatedAt).toBeTypeOf("number");
    expect(Object.keys(cleanStatus ?? {}).sort()).toEqual(
      [
        "eligible",
        "fileName",
        "fileId",
        "moderatedAt",
        "moderationCategories",
        "moderationStatus",
        "status",
      ].sort(),
    );
    expect(cleanStatus).not.toHaveProperty("storageId");

    const pendingStatus = statuses[1];
    expect(pendingStatus).toMatchObject({
      fileId: pendingTracked.fileId,
      status: "pending",
      moderationStatus: "skipped",
      eligible: false,
    });
    expect(pendingStatus).not.toHaveProperty("storageId");

    const cleanUrl = await ctx.tHarley.query(
      api.filesGateway.files.getFileUrl,
      { organizationId, fileId: tracked.fileId },
    );
    expect(cleanUrl).toEqual(expect.any(String));
    expect(cleanUrl).not.toContain(uploadStorageId);
    expect(cleanUrl).toMatch(/^https?:\/\//);

    await expect(
      ctx.tHarley.query(api.filesGateway.files.getFileUrl, {
        organizationId,
        fileId: pendingTracked.fileId,
      }),
    ).rejects.toThrow(/moderation|not available|still being/);
  });

  test("catalog and event type DTOs strip storage IDs and omit ineligible files", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Storage Catalog Lab");
    await inviteMember(
      ctx,
      organizationId,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );

    const resourceImage = await insertFile(ctx.t, ctx.makerId, "resource.png", {
      organizationId,
    });
    const resourcePending = await insertFile(
      ctx.t,
      ctx.makerId,
      "resource-pending.png",
      { organizationId, moderationStatus: "pending" },
    );
    const resourceFlagged = await insertFile(
      ctx.t,
      ctx.makerId,
      "resource-flagged.png",
      { organizationId, moderationStatus: "flagged" },
    );
    const materialImage = await insertFile(ctx.t, ctx.makerId, "material.png", {
      organizationId,
    });
    const materialPending = await insertFile(
      ctx.t,
      ctx.makerId,
      "material-pending.png",
      { organizationId, moderationStatus: "pending" },
    );
    const materialFlagged = await insertFile(
      ctx.t,
      ctx.makerId,
      "material-flagged.png",
      { organizationId, moderationStatus: "flagged" },
    );
    const eventImage = await insertFile(ctx.t, ctx.makerId, "event-image.png", {
      organizationId,
    });
    const eventSample = await insertFile(
      ctx.t,
      ctx.makerId,
      "event-sample.png",
      { organizationId },
    );
    const eventPending = await insertFile(
      ctx.t,
      ctx.makerId,
      "event-pending.png",
      { organizationId, moderationStatus: "pending" },
    );
    const eventFlagged = await insertFile(
      ctx.t,
      ctx.makerId,
      "event-flagged.png",
      { organizationId, moderationStatus: "flagged" },
    );
    const rawStorageIds = [
      resourceImage.storageId,
      resourcePending.storageId,
      resourceFlagged.storageId,
      materialImage.storageId,
      materialPending.storageId,
      materialFlagged.storageId,
      eventImage.storageId,
      eventSample.storageId,
      eventPending.storageId,
      eventFlagged.storageId,
    ];

    const { resourceId } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: "Laser Cutter",
        category: "machine",
        type: "laser",
        description: "40W",
        quantityTotal: 1,
        imageFileIds: [resourceImage.fileId],
      },
    );
    const pendingResourceId = await ctx.t.run((c) =>
      c.db.insert("catalogResources", {
        organizationId,
        name: "Pending Resource",
        category: "machine",
        type: "laser",
        description: "x",
        status: "available",
        quantityTotal: 1,
        imageFileIds: [resourcePending.storageId, resourceFlagged.storageId],
        moderationStatus: "clean",
      }),
    );

    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "PLA",
        category: "Filament",
        unit: "g",
        initialStockMilli: 4000,
        unitPriceCents: 250,
        imageFileId: materialImage.fileId,
      },
    );
    const pendingMaterialId = await ctx.t.run((c) =>
      c.db.insert("catalogMaterials", {
        organizationId,
        name: "Pending Material",
        category: "Filament",
        unit: "g",
        currentStockMilli: 1000,
        unitPriceCents: 100,
        imageFileId: materialPending.storageId,
        moderationStatus: "clean",
      }),
    );
    const flaggedMaterialId = await ctx.t.run((c) =>
      c.db.insert("catalogMaterials", {
        organizationId,
        name: "Flagged Material",
        category: "Filament",
        unit: "g",
        currentStockMilli: 1000,
        unitPriceCents: 100,
        imageFileId: materialFlagged.storageId,
        moderationStatus: "clean",
      }),
    );

    const resource = await ctx.tHarley.query(
      api.catalog.resources.getResource,
      { organizationId, resourceId },
    );
    expect(resource).not.toHaveProperty("imageFileIds");
    expect(resource.images).toHaveLength(1);
    expect(resource.images[0]).toMatchObject({
      fileId: resourceImage.fileId,
      originalName: "resource.png",
      mimeType: "image/png",
    });
    expect(typeof resource.images[0]?.url).toBe("string");
    expect(resource.images[0]).not.toHaveProperty("storageId");
    expect(resource.imageUrls).toEqual([resource.images[0]?.url]);
    expectNoStorageIdLeak(resource, rawStorageIds);

    const resourceList = await ctx.tHarley.query(
      api.catalog.resources.listResources,
      { organizationId },
    );
    expectNoStorageIdLeak(resourceList, rawStorageIds);
    const listedResource = resourceList.find((r) => r._id === resourceId);
    expect(listedResource).toBeTruthy();
    expect(listedResource).not.toHaveProperty("imageFileIds");
    expect(listedResource?.images[0]).toMatchObject({
      fileId: resourceImage.fileId,
      originalName: "resource.png",
      mimeType: "image/png",
    });
    expect(listedResource?.images[0]).not.toHaveProperty("storageId");
    expectNoStorageIdLeak(listedResource, rawStorageIds);

    const pendingResource = await ctx.tHarley.query(
      api.catalog.resources.getResource,
      { organizationId, resourceId: pendingResourceId },
    );
    expect(pendingResource.images).toEqual([]);
    expect(pendingResource.imageUrls).toEqual([]);
    expectNoStorageIdLeak(pendingResource, rawStorageIds);

    const material = await ctx.tHarley.query(
      api.catalog.materials.getMaterial,
      { organizationId, materialId },
    );
    expect(material.image).toMatchObject({
      fileId: materialImage.fileId,
      url: expect.any(String),
    });
    expect(material.image).not.toHaveProperty("storageId");
    expect(typeof material.imageUrl).toBe("string");
    expectNoStorageIdLeak(material, rawStorageIds);

    const materialList = await ctx.tHarley.query(
      api.catalog.materials.listMaterials,
      { organizationId },
    );
    expectNoStorageIdLeak(materialList, rawStorageIds);
    const listedMaterial = materialList.find((m) => m._id === materialId);
    expect(listedMaterial?.image).toMatchObject({
      fileId: materialImage.fileId,
      url: expect.any(String),
    });
    expect(listedMaterial?.image).not.toHaveProperty("storageId");
    expectNoStorageIdLeak(listedMaterial, rawStorageIds);

    for (const ineligibleMaterialId of [pendingMaterialId, flaggedMaterialId]) {
      const ineligibleMaterial = await ctx.tHarley.query(
        api.catalog.materials.getMaterial,
        { organizationId, materialId: ineligibleMaterialId },
      );
      expect(ineligibleMaterial.image).toBeNull();
      expect(ineligibleMaterial.imageUrl).toBeNull();
      expectNoStorageIdLeak(ineligibleMaterial, rawStorageIds);
    }

    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Storage Event",
        slug: "storage-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        imageFileIds: [eventImage.fileId],
        sampleFileIds: [eventSample.fileId],
      },
    );
    await ctx.t.run((c) =>
      c.db.patch("eventTypes", eventTypeId, {
        imagesStorageIds: [
          eventImage.storageId,
          eventPending.storageId,
          eventFlagged.storageId,
        ],
        sampleStorageIds: [
          eventSample.storageId,
          eventPending.storageId,
          eventFlagged.storageId,
        ],
      }),
    );

    const bySlug = await ctx.tMaker.query(
      api.events.eventTypes.getEventTypeBySlug,
      { organizationId, slug: "storage-event" },
    );
    expect(bySlug).not.toHaveProperty("imagesStorageIds");
    expect(bySlug).not.toHaveProperty("sampleStorageIds");
    expect(bySlug.images).toHaveLength(1);
    expect(bySlug.images[0]).toMatchObject({
      fileId: eventImage.fileId,
      originalName: "event-image.png",
      mimeType: "image/png",
    });
    expect(typeof bySlug.images[0]?.url).toBe("string");
    expect(bySlug.images[0]).not.toHaveProperty("storageId");
    expect(bySlug.samples).toHaveLength(1);
    expect(bySlug.samples[0]).toMatchObject({
      fileId: eventSample.fileId,
      originalName: "event-sample.png",
      mimeType: "image/png",
    });
    expect(typeof bySlug.samples[0]?.url).toBe("string");
    expect(bySlug.samples[0]).not.toHaveProperty("storageId");
    expectNoStorageIdLeak(bySlug, rawStorageIds);

    const eventType = await ctx.tMaker.query(
      api.events.eventTypes.getEventType,
      { organizationId, eventTypeId },
    );
    expect(eventType).not.toHaveProperty("imagesStorageIds");
    expect(eventType).not.toHaveProperty("sampleStorageIds");
    expectNoStorageIdLeak(eventType, rawStorageIds);

    const eventTypeList = await ctx.tMaker.query(
      api.events.eventTypes.listEventTypes,
      { organizationId },
    );
    const listedEventType = eventTypeList.find((e) => e._id === eventTypeId);
    expect(listedEventType).toBeTruthy();
    expect(listedEventType).not.toHaveProperty("imagesStorageIds");
    expect(listedEventType).not.toHaveProperty("sampleStorageIds");
    expectNoStorageIdLeak(listedEventType, rawStorageIds);
  });

  test("booking details, receipts, and payments never expose raw storage IDs", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Storage Bookings Lab");
    await inviteMember(
      ctx,
      organizationId,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );
    const start = nextMonday9am();
    const harleyId = await profileIdBySubject(ctx.t, "1");

    const eventImage = await insertFile(ctx.t, ctx.makerId, "event-image.png", {
      organizationId,
    });
    const eventSample = await insertFile(
      ctx.t,
      ctx.makerId,
      "event-sample.png",
      { organizationId },
    );

    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Storage Book", currency: "PHP" },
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
        name: "Storage Event",
        slug: "storage-booking-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
        imageFileIds: [eventImage.fileId],
        sampleFileIds: [eventSample.fileId],
      },
    );

    const proofListClean = await insertFile(ctx.t, harleyId, "proof-list.png", {
      organizationId,
    });
    const bookingA = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        title: "Payment List Booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    await ctx.tHarley.mutation(api.bookings.payments.recordPayment, {
      organizationId,
      bookingId: bookingA.bookingId,
      amountCents: 2000,
      mode: "gcash",
      reference: "storage-list-1",
      proofNote: "deposit",
      proofFileIds: [proofListClean.fileId],
    });

    const paymentsWithProof = await ctx.tHarley.query(
      api.bookings.payments.listPayments,
      { organizationId, bookingId: bookingA.bookingId },
    );
    expect(paymentsWithProof).toHaveLength(1);
    expect(paymentsWithProof[0]?.proofFiles).toHaveLength(1);
    expect(paymentsWithProof[0]?.proofFiles[0]).toMatchObject({
      fileId: proofListClean.fileId,
      url: expect.any(String),
      originalName: "proof-list.png",
      mimeType: "image/png",
      status: "claimed",
      moderationStatus: "clean",
    });
    expect(paymentsWithProof[0]?.proofFiles[0]).not.toHaveProperty("storageId");
    expectNoStorageIdLeak(paymentsWithProof, [proofListClean.storageId]);

    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId: proofListClean.fileId,
      status: "flagged",
      categories: "violence",
    });
    const paymentsAfterFlag = await ctx.tHarley.query(
      api.bookings.payments.listPayments,
      { organizationId, bookingId: bookingA.bookingId },
    );
    expect(paymentsAfterFlag[0]?.proofFiles).toEqual([]);
    expect(paymentsAfterFlag[0]?.proofFileIds).toEqual([]);
    expectNoStorageIdLeak(paymentsAfterFlag, [proofListClean.storageId]);

    const attachClean = await insertFile(ctx.t, harleyId, "attach-clean.png", {
      organizationId,
    });
    const attachFlagged = await insertFile(
      ctx.t,
      harleyId,
      "attach-flagged.png",
      { organizationId },
    );
    const attachPending = await insertFile(
      ctx.t,
      harleyId,
      "attach-pending.png",
      { organizationId, moderationStatus: "pending" },
    );
    const proofReceiptClean = await insertFile(
      ctx.t,
      ctx.makerId,
      "proof-receipt.png",
      { organizationId },
    );
    const proofPending = await insertFile(
      ctx.t,
      ctx.makerId,
      "proof-pending.png",
      { organizationId, moderationStatus: "pending" },
    );
    const proofFlagged = await insertFile(
      ctx.t,
      ctx.makerId,
      "proof-flagged.png",
      { organizationId, moderationStatus: "flagged" },
    );
    const rawStorageIds = [
      eventImage.storageId,
      eventSample.storageId,
      proofListClean.storageId,
      attachClean.storageId,
      attachFlagged.storageId,
      attachPending.storageId,
      proofReceiptClean.storageId,
      proofPending.storageId,
      proofFlagged.storageId,
    ];

    const bookingB = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        title: "Details Booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    await ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
      organizationId,
      bookingId: bookingB.bookingId,
      attachmentFileIds: [attachClean.fileId, attachFlagged.fileId],
    });
    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId: attachFlagged.fileId,
      status: "flagged",
      categories: "violence",
    });
    await ctx.t.run((c) =>
      c.db.patch("bookings", bookingB.bookingId, {
        attachmentFileIds: [
          attachClean.fileId,
          attachFlagged.fileId,
          attachPending.fileId,
        ],
      }),
    );

    const details = await ctx.tHarley.query(
      api.bookings.queries.getBookingDetails,
      { organizationId, bookingId: bookingB.bookingId },
    );
    expect(details.files).toHaveLength(1);
    expect(details.resolvedFiles).toEqual(details.files);
    expect(details.files[0]).toMatchObject({
      fileId: attachClean.fileId,
      url: expect.any(String),
      originalName: "attach-clean.png",
      mimeType: "image/png",
      status: "claimed",
      moderationStatus: "clean",
    });
    expect(Object.keys(details.files[0] ?? {}).sort()).toEqual(
      [
        "fileId",
        "mimeType",
        "moderationStatus",
        "originalName",
        "status",
        "url",
      ].sort(),
    );
    expect(details.files[0]).not.toHaveProperty("storageId");
    expect(details.eventType).toBeTruthy();
    expect(details.eventType).not.toHaveProperty("imagesStorageIds");
    expect(details.eventType).not.toHaveProperty("sampleStorageIds");
    expectNoStorageIdLeak(details, rawStorageIds);

    await ctx.tMaker.mutation(api.bookings.bookings.updateBookingStatus, {
      organizationId,
      bookingId: bookingB.bookingId,
      status: "Approved",
    });
    const marked = await ctx.tMaker.mutation(
      api.bookings.payments.markBookingPaid,
      {
        organizationId,
        bookingId: bookingB.bookingId,
        receiptString: "RCPT-STORAGE",
        paymentMode: "bank transfer",
        proof: "receipt proof",
        proofFileIds: [proofReceiptClean.fileId],
      },
    );
    await ctx.t.run((c) =>
      c.db.patch("payments", marked.paymentId as Id<"payments">, {
        proofFileIds: [
          proofReceiptClean.storageId,
          proofPending.storageId,
          proofFlagged.storageId,
        ],
      }),
    );

    const paidDetails = await ctx.tHarley.query(
      api.bookings.queries.getBookingDetails,
      { organizationId, bookingId: bookingB.bookingId },
    );
    expect(paidDetails.receipt).toBeTruthy();
    expect(paidDetails.receipt?.resolvedFiles).toHaveLength(1);
    expect(paidDetails.receipt?.resolvedFiles).toEqual(
      paidDetails.receipt?.proofFiles,
    );
    expect(paidDetails.receipt?.resolvedFiles[0]).toMatchObject({
      fileId: proofReceiptClean.fileId,
      url: expect.any(String),
      originalName: "proof-receipt.png",
      mimeType: "image/png",
      status: "claimed",
      moderationStatus: "clean",
    });
    expect(paidDetails.receipt?.resolvedFiles[0]).not.toHaveProperty(
      "storageId",
    );
    expect(paidDetails.receipt?.proofFiles[0]).not.toHaveProperty("storageId");
    expect(paidDetails.payments).toHaveLength(1);
    expect(paidDetails.payments[0]?.proofFileIds).toEqual([
      proofReceiptClean.fileId,
    ]);
    expect(paidDetails.payments[0]?.proofFiles).toHaveLength(1);
    expect(paidDetails.payments[0]?.proofFiles[0]).toMatchObject({
      fileId: proofReceiptClean.fileId,
      url: expect.any(String),
      originalName: "proof-receipt.png",
      mimeType: "image/png",
    });
    expect(paidDetails.payments[0]?.proofFiles[0]).not.toHaveProperty(
      "storageId",
    );
    expectNoStorageIdLeak(paidDetails, rawStorageIds);

    const payments = await ctx.tMaker.query(
      api.bookings.payments.listPayments,
      { organizationId, bookingId: bookingB.bookingId },
    );
    expect(payments).toHaveLength(1);
    expect(payments[0]?.proofFiles).toHaveLength(1);
    expect(payments[0]?.proofFiles[0]).toMatchObject({
      fileId: proofReceiptClean.fileId,
      url: expect.any(String),
      originalName: "proof-receipt.png",
      mimeType: "image/png",
      status: "claimed",
      moderationStatus: "clean",
    });
    expect(payments[0]?.proofFiles[0]).not.toHaveProperty("storageId");
    expectNoStorageIdLeak(payments, rawStorageIds);

    await flushScheduledFunctions(ctx.t);
  });
});
