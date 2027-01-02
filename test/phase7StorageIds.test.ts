import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  HOUR_MS,
  insertCleanFile,
  nextMonday9am,
  profileIdBySubject,
  setupOrg,
  storeBlob,
  type TestSetup,
} from "./fixtures";
import { flushScheduledFunctions, setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Storage-ID stripping fixtures create benign catalog/booking text; text
// moderation is covered fail-closed in phase7ModerationQueue.test.ts.
enableUnmoderatedTextForTests();

function expectNoStorageLeak(value: unknown, rawStorageIds: string[]): void {
  const json = JSON.stringify(value);
  expect(json).not.toMatch(/storageId/i);
  expect(json).not.toMatch(/"_storage"/);
  for (const id of rawStorageIds) expect(json).not.toContain(id);
}

function expectStrippedFileDto(
  dto: unknown,
  fileId: Id<"fileRecords">,
  originalName: string,
  extra: Record<string, unknown> = {},
) {
  expect(dto).toMatchObject({
    fileId,
    originalName,
    mimeType: "image/png",
    url: expect.any(String),
    ...extra,
  });
  expect(dto).not.toHaveProperty("storageId");
}

const track = (
  ctx: TestSetup,
  organizationId: Id<"organizations">,
  originalName: string,
  upload: Id<"_storage">,
  size: number,
) =>
  ctx.tHarley.action(api.filesGateway.actions.trackUpload, {
    organizationId,
    originalName,
    upload,
    size,
    type: "image/png",
  });

describe("Phase 7 storage ID stripping across cross-entity DTOs", () => {
  test("files gateway strips storage IDs while clean files remain resolvable", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Storage Files Lab");

    const uploadStorageId = await storeBlob(ctx.t, "clean", "image/png");
    const tracked = await track(ctx, orgId, "clean.png", uploadStorageId, 5);
    expect(tracked).toEqual({ fileId: expect.any(String) });
    expect(tracked).not.toHaveProperty("storageId");
    expectNoStorageLeak(tracked, [uploadStorageId]);

    const retry = await track(ctx, orgId, "clean.png", uploadStorageId, 5);
    expect(retry).toEqual({ fileId: tracked.fileId, deduplicated: true });
    expect(retry).not.toHaveProperty("storageId");
    expectNoStorageLeak(retry, [uploadStorageId]);

    const pendingStorageId = await storeBlob(ctx.t, "pending", "image/png");
    const pendingTracked = await track(
      ctx,
      orgId,
      "pending.png",
      pendingStorageId,
      7,
    );
    expect(pendingTracked).not.toHaveProperty("storageId");
    expectNoStorageLeak(pendingTracked, [uploadStorageId, pendingStorageId]);

    await ctx.t.mutation(internal.filesGateway.mutations.setFileModeration, {
      fileId: tracked.fileId,
      status: "pending",
    });
    await ctx.t.mutation(internal.filesGateway.mutations.setFileModeration, {
      fileId: tracked.fileId,
      status: "clean",
    });

    const statuses = await ctx.tHarley.query(
      api.filesGateway.queries.getFileStatuses,
      {
        organizationId: orgId,
        fileIds: [tracked.fileId, pendingTracked.fileId],
      },
    );
    expect(statuses).toHaveLength(2);
    expectNoStorageLeak(statuses, [uploadStorageId, pendingStorageId]);

    const [cleanStatus, pendingStatus] = statuses;
    expect(cleanStatus).toMatchObject({
      fileId: tracked.fileId,
      status: "pending",
      moderationStatus: "clean",
      moderationCategories: null,
      fileName: "clean.png",
      eligible: true,
    });
    expect(cleanStatus?.moderatedAt).toBeTypeOf("number");
    expect(Object.keys(cleanStatus ?? {}).sort()).toEqual([
      "eligible",
      "fileId",
      "fileName",
      "moderatedAt",
      "moderationCategories",
      "moderationStatus",
      "status",
    ]);
    expect(cleanStatus).not.toHaveProperty("storageId");

    expect(pendingStatus).toMatchObject({
      fileId: pendingTracked.fileId,
      status: "pending",
      moderationStatus: "skipped",
      eligible: false,
    });
    expect(pendingStatus).not.toHaveProperty("storageId");

    const cleanUrl = await ctx.tHarley.query(
      api.filesGateway.queries.getFileUrl,
      { organizationId: orgId, fileId: tracked.fileId },
    );
    expect(cleanUrl).toEqual(expect.any(String));
    expect(cleanUrl).not.toContain(uploadStorageId);
    expect(cleanUrl).toMatch(/^https?:\/\//);

    await expect(
      ctx.tHarley.query(api.filesGateway.queries.getFileUrl, {
        organizationId: orgId,
        fileId: pendingTracked.fileId,
      }),
    ).rejects.toThrow(/moderation|not available|still being/);
  });

  test("catalog and event type DTOs strip storage IDs and omit ineligible files", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Storage Catalog Lab");
    const addFile = (
      name: string,
      moderationStatus: "clean" | "pending" | "flagged" = "clean",
    ) =>
      insertCleanFile(ctx.t, ctx.makerId, name, {
        organizationId: orgId,
        moderationStatus,
      });

    const files = await Promise.all([
      addFile("resource.png"),
      addFile("resource-pending.png", "pending"),
      addFile("resource-flagged.png", "flagged"),
      addFile("material.png"),
      addFile("material-pending.png", "pending"),
      addFile("material-flagged.png", "flagged"),
      addFile("event-image.png"),
      addFile("event-sample.png"),
      addFile("event-pending.png", "pending"),
      addFile("event-flagged.png", "flagged"),
    ] as const);
    const [
      resImg,
      resPend,
      resFlag,
      matImg,
      matPend,
      matFlag,
      evImg,
      evSample,
      evPend,
      evFlag,
    ] = files;
    const rawIds = files.map((f) => f.storageId);

    const { resourceId } = await ctx.tMaker.mutation(
      api.catalog.mutations.createResource,
      {
        organizationId: orgId,
        name: "Laser Cutter",
        category: "machine",
        type: "laser",
        description: "40W",
        quantityTotal: 1,
        imageFileIds: [resImg.fileId],
      },
    );
    const pendingResourceId = await ctx.t.run((c) =>
      c.db.insert("catalogResources", {
        organizationId: orgId,
        name: "Pending Resource",
        category: "machine",
        type: "laser",
        description: "x",
        status: "available",
        quantityTotal: 1,
        imageFileIds: [resPend.storageId, resFlag.storageId],
        moderationStatus: "clean",
      }),
    );

    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.mutations.createMaterial,
      {
        organizationId: orgId,
        name: "PLA",
        category: "Filament",
        unit: "g",
        initialStockMilli: 4000,
        unitPriceCents: 250,
        imageFileId: matImg.fileId,
      },
    );
    const [pendingMaterialId, flaggedMaterialId] = await ctx.t.run((c) =>
      Promise.all([
        c.db.insert("catalogMaterials", {
          organizationId: orgId,
          name: "Pending Material",
          category: "Filament",
          unit: "g",
          currentStockMilli: 1000,
          unitPriceCents: 100,
          imageFileId: matPend.storageId,
          moderationStatus: "clean",
        }),
        c.db.insert("catalogMaterials", {
          organizationId: orgId,
          name: "Flagged Material",
          category: "Filament",
          unit: "g",
          currentStockMilli: 1000,
          unitPriceCents: 100,
          imageFileId: matFlag.storageId,
          moderationStatus: "clean",
        }),
      ]),
    );

    const getRes = (id: Id<"catalogResources">) =>
      ctx.tHarley.query(api.catalog.queries.getResource, {
        organizationId: orgId,
        resourceId: id,
      });
    const getMat = (id: Id<"catalogMaterials">) =>
      ctx.tHarley.query(api.catalog.queries.getMaterial, {
        organizationId: orgId,
        materialId: id,
      });

    const resource = await getRes(resourceId);
    expect(resource).not.toHaveProperty("imageFileIds");
    expect(resource.images).toHaveLength(1);
    expectStrippedFileDto(resource.images[0], resImg.fileId, "resource.png");
    expect(resource.imageUrls).toEqual([resource.images[0]?.url]);
    expectNoStorageLeak(resource, rawIds);

    const resourceList = await ctx.tHarley.query(
      api.catalog.queries.listResources,
      { organizationId: orgId },
    );
    expectNoStorageLeak(resourceList, rawIds);
    const listedRes = resourceList.find((r) => r._id === resourceId);
    expect(listedRes).toBeTruthy();
    expect(listedRes).not.toHaveProperty("imageFileIds");
    expectStrippedFileDto(listedRes?.images[0], resImg.fileId, "resource.png");
    expectNoStorageLeak(listedRes, rawIds);

    const pendingRes = await getRes(pendingResourceId);
    expect(pendingRes.images).toEqual([]);
    expect(pendingRes.imageUrls).toEqual([]);
    expectNoStorageLeak(pendingRes, rawIds);

    const material = await getMat(materialId);
    expect(material.image).toMatchObject({
      fileId: matImg.fileId,
      url: expect.any(String),
    });
    expect(material.image).not.toHaveProperty("storageId");
    expect(typeof material.imageUrl).toBe("string");
    expectNoStorageLeak(material, rawIds);

    const materialList = await ctx.tHarley.query(
      api.catalog.queries.listMaterials,
      { organizationId: orgId },
    );
    expectNoStorageLeak(materialList, rawIds);
    const listedMat = materialList.find((m) => m._id === materialId);
    expect(listedMat?.image).toMatchObject({
      fileId: matImg.fileId,
      url: expect.any(String),
    });
    expect(listedMat?.image).not.toHaveProperty("storageId");
    expectNoStorageLeak(listedMat, rawIds);

    for (const id of [pendingMaterialId, flaggedMaterialId]) {
      const m = await getMat(id);
      expect(m.image).toBeNull();
      expect(m.imageUrl).toBeNull();
      expectNoStorageLeak(m, rawIds);
    }

    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId: orgId,
        name: "Storage Event",
        slug: "storage-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        imageFileIds: [evImg.fileId],
        sampleFileIds: [evSample.fileId],
      },
    );
    await ctx.t.run((c) =>
      c.db.patch("eventTypes", eventTypeId, {
        imagesStorageIds: [evImg.storageId, evPend.storageId, evFlag.storageId],
        sampleStorageIds: [
          evSample.storageId,
          evPend.storageId,
          evFlag.storageId,
        ],
      }),
    );

    const bySlug = await ctx.tMaker.query(
      api.events.eventTypes.getEventTypeBySlug,
      { organizationId: orgId, slug: "storage-event" },
    );
    expect(bySlug).not.toHaveProperty("imagesStorageIds");
    expect(bySlug).not.toHaveProperty("sampleStorageIds");
    expect(bySlug.images).toHaveLength(1);
    expectStrippedFileDto(bySlug.images[0], evImg.fileId, "event-image.png");
    expect(bySlug.samples).toHaveLength(1);
    expectStrippedFileDto(
      bySlug.samples[0],
      evSample.fileId,
      "event-sample.png",
    );
    expectNoStorageLeak(bySlug, rawIds);

    for (const view of [
      await ctx.tMaker.query(api.events.eventTypes.getEventType, {
        organizationId: orgId,
        eventTypeId,
      }),
      (
        await ctx.tMaker.query(api.events.eventTypes.listEventTypes, {
          organizationId: orgId,
        })
      ).find((e) => e._id === eventTypeId),
    ]) {
      expect(view).toBeTruthy();
      expect(view).not.toHaveProperty("imagesStorageIds");
      expect(view).not.toHaveProperty("sampleStorageIds");
      expectNoStorageLeak(view, rawIds);
    }
  });

  test("booking details, receipts, and payments never expose raw storage IDs", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Storage Bookings Lab");
    const start = nextMonday9am();
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const addFile = (
      uid: Id<"userProfile">,
      name: string,
      mod: "clean" | "pending" | "flagged" = "clean",
    ) =>
      insertCleanFile(ctx.t, uid, name, {
        organizationId: orgId,
        moderationStatus: mod,
      });

    const [
      evImg,
      evSample,
      proofList,
      attachClean,
      attachFlagged,
      attachPending,
      proofReceipt,
      proofPend,
      proofFlag,
    ] = await Promise.all([
      addFile(ctx.makerId, "event-image.png"),
      addFile(ctx.makerId, "event-sample.png"),
      addFile(harleyId, "proof-list.png"),
      addFile(harleyId, "attach-clean.png"),
      addFile(harleyId, "attach-flagged.png"),
      addFile(harleyId, "attach-pending.png", "pending"),
      addFile(ctx.makerId, "proof-receipt.png"),
      addFile(ctx.makerId, "proof-pending.png", "pending"),
      addFile(ctx.makerId, "proof-flagged.png", "flagged"),
    ]);
    const rawIds = [
      evImg,
      evSample,
      proofList,
      attachClean,
      attachFlagged,
      attachPending,
      proofReceipt,
      proofPend,
      proofFlag,
    ].map((f) => f.storageId);

    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.mutations.createPriceBook,
      { organizationId: orgId, name: "Storage Book", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.mutations.addPriceItem, {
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
        name: "Storage Event",
        slug: "storage-booking-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
        imageFileIds: [evImg.fileId],
        sampleFileIds: [evSample.fileId],
      },
    );

    const bookingA = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: orgId,
        kind: "event",
        eventTypeId,
        title: "Payment List Booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR_MS }],
      },
    );
    await ctx.tHarley.mutation(api.bookings.payments.recordPayment, {
      organizationId: orgId,
      bookingId: bookingA.bookingId,
      amountCents: 2000,
      mode: "gcash",
      reference: "storage-list-1",
      proofNote: "deposit",
      proofFileIds: [proofList.fileId],
    });

    const listPays = (actor: typeof ctx.tHarley, bookingId: Id<"bookings">) =>
      actor.query(api.bookings.payments.listPayments, {
        organizationId: orgId,
        bookingId,
      });
    const flagFile = async (fileId: Id<"fileRecords">) => {
      await ctx.t.mutation(internal.filesGateway.mutations.setFileModeration, {
        fileId,
        status: "pending",
      });
      return await ctx.t.mutation(
        internal.filesGateway.mutations.setFileModeration,
        {
          fileId,
          status: "flagged",
          categories: "violence",
        },
      );
    };
    const detailsOf = (bookingId: Id<"bookings">) =>
      ctx.tHarley.query(api.bookings.queries.getBookingDetails, {
        organizationId: orgId,
        bookingId,
      });

    const paymentsA = await listPays(ctx.tHarley, bookingA.bookingId);
    expect(paymentsA).toHaveLength(1);
    expect(paymentsA[0]?.proofFiles).toHaveLength(1);
    expectStrippedFileDto(
      paymentsA[0]?.proofFiles[0],
      proofList.fileId,
      "proof-list.png",
      { status: "claimed", moderationStatus: "clean" },
    );
    expectNoStorageLeak(paymentsA, [proofList.storageId]);

    await flagFile(proofList.fileId);
    const paymentsAfterFlag = await listPays(ctx.tHarley, bookingA.bookingId);
    expect(paymentsAfterFlag[0]?.proofFiles).toEqual([]);
    expect(paymentsAfterFlag[0]?.proofFileIds).toEqual([]);
    expectNoStorageLeak(paymentsAfterFlag, [proofList.storageId]);

    const bookingB = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: orgId,
        kind: "event",
        eventTypeId,
        title: "Details Booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR_MS }],
      },
    );
    await ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
      organizationId: orgId,
      bookingId: bookingB.bookingId,
      attachmentFileIds: [attachClean.fileId, attachFlagged.fileId],
    });
    await flagFile(attachFlagged.fileId);
    await ctx.t.run((c) =>
      c.db.patch("bookings", bookingB.bookingId, {
        attachmentFileIds: [
          attachClean.fileId,
          attachFlagged.fileId,
          attachPending.fileId,
        ],
      }),
    );

    const details = await detailsOf(bookingB.bookingId);
    expect(details.files).toHaveLength(1);
    expect(details.resolvedFiles).toEqual(details.files);
    expectStrippedFileDto(
      details.files[0],
      attachClean.fileId,
      "attach-clean.png",
      { status: "claimed", moderationStatus: "clean" },
    );
    expect(Object.keys(details.files[0] ?? {}).sort()).toEqual([
      "fileId",
      "mimeType",
      "moderationStatus",
      "originalName",
      "status",
      "url",
    ]);
    expect(details.eventType).toBeTruthy();
    expect(details.eventType).not.toHaveProperty("imagesStorageIds");
    expect(details.eventType).not.toHaveProperty("sampleStorageIds");
    expectNoStorageLeak(details, rawIds);

    await ctx.tMaker.mutation(api.bookings.bookings.updateBookingStatus, {
      organizationId: orgId,
      bookingId: bookingB.bookingId,
      status: "approved",
    });
    const marked = await ctx.tMaker.mutation(
      api.bookings.payments.markBookingPaid,
      {
        organizationId: orgId,
        bookingId: bookingB.bookingId,
        receiptString: "RCPT-STORAGE",
        paymentMode: "bank",
        proof: "receipt proof",
        proofFileIds: [proofReceipt.fileId],
      },
    );
    await ctx.t.run((c) =>
      c.db.patch("payments", marked.paymentId as Id<"payments">, {
        proofFileIds: [
          proofReceipt.storageId,
          proofPend.storageId,
          proofFlag.storageId,
        ],
      }),
    );

    const paidDetails = await detailsOf(bookingB.bookingId);
    expect(paidDetails.receipt).toBeTruthy();
    expect(paidDetails.receipt?.resolvedFiles).toHaveLength(1);
    expect(paidDetails.receipt?.resolvedFiles).toEqual(
      paidDetails.receipt?.proofFiles,
    );
    expectStrippedFileDto(
      paidDetails.receipt?.resolvedFiles[0],
      proofReceipt.fileId,
      "proof-receipt.png",
      { status: "claimed", moderationStatus: "clean" },
    );
    expect(paidDetails.receipt?.proofFiles[0]).not.toHaveProperty("storageId");
    expect(paidDetails.payments).toHaveLength(1);
    expect(paidDetails.payments[0]?.proofFileIds).toEqual([
      proofReceipt.fileId,
    ]);
    expect(paidDetails.payments[0]?.proofFiles).toHaveLength(1);
    expectStrippedFileDto(
      paidDetails.payments[0]?.proofFiles[0],
      proofReceipt.fileId,
      "proof-receipt.png",
    );
    expectNoStorageLeak(paidDetails, rawIds);

    const paymentsB = await listPays(ctx.tMaker, bookingB.bookingId);
    expect(paymentsB).toHaveLength(1);
    expect(paymentsB[0]?.proofFiles).toHaveLength(1);
    expectStrippedFileDto(
      paymentsB[0]?.proofFiles[0],
      proofReceipt.fileId,
      "proof-receipt.png",
      { status: "claimed", moderationStatus: "clean" },
    );
    expectNoStorageLeak(paymentsB, rawIds);

    await flushScheduledFunctions(ctx.t);
  });
});
