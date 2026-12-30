// Regression coverage for files gateway, publishing discovery, chat/booking file resolution, and claim release.
import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import {
  claimGatewayFileIds,
  releaseFileClaimsForEntity,
  resolveFileRef,
  resolveFileRefForStorageId,
} from "../convex/filesGateway/claims";
import { canStaffSeeRecord } from "../convex/filesGateway/service/admin";
import {
  addMember,
  captureError,
  createOrg,
  DAY_MS,
  getFile,
  HOUR_MS,
  type InsertFileArgs,
  insertCleanFile,
  insertFile,
  insertOrg,
  storeBlob,
} from "./fixtures";
import { setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

enableUnmoderatedTextForTests();

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

const seedFile = (ctx: Ctx, args: InsertFileArgs) =>
  insertFile(ctx, { originalName: "review.png", ...args });

const errMsg = async (run: () => Promise<unknown>) => {
  const err = await captureError(run);
  return err instanceof Error ? err.message : String(err);
};

const claimsFor = (ctx: Ctx, fileId: Id<"fileRecords">) =>
  ctx.t.run((c) =>
    c.db
      .query("fileClaims")
      .withIndex("by_file", (q) => q.eq("fileId", fileId))
      .collect(),
  );

describe("final review: untagged upload adoption and visibility", () => {
  test("platform admins cannot see or adopt another user's untagged upload into their org", async () => {
    const ctx = await setupUsers();
    const victimOrg = await insertOrg(
      ctx,
      "Untagged Victim",
      "untagged-victim",
    );
    const attackerOrg = await insertOrg(
      ctx,
      "Untagged Attacker",
      "untagged-attacker",
    );
    await addMember(ctx, victimOrg, ctx.harleyId, "member");
    await addMember(ctx, victimOrg, ctx.makerId, "staff");
    await addMember(ctx, attackerOrg, ctx.aeraId, "owner");

    const { fileId } = await insertCleanFile(
      ctx,
      ctx.harleyId,
      "victim-untagged.png",
    );
    const record = await getFile(ctx, fileId);
    if (!record) throw new Error("file fixture missing");

    const see = (organizationId: Id<"organizations">, admin: boolean) =>
      ctx.t.run((c) =>
        canStaffSeeRecord(c, {
          organizationId,
          actorIsPlatformAdmin: admin,
          record,
        }),
      );
    expect({
      victimStaff: await see(victimOrg, false),
      attackerStaff: await see(attackerOrg, false),
      attackerPlatformAdmin: await see(attackerOrg, true),
      victimPlatformAdmin: await see(victimOrg, true),
    }).toEqual({
      victimStaff: true,
      attackerStaff: false,
      attackerPlatformAdmin: false,
      victimPlatformAdmin: true,
    });

    const staffRows = await ctx.tMaker.query(
      api.filesGateway.admin.listModeratableFiles,
      { organizationId: victimOrg },
    );
    expect(staffRows.map((row) => row.fileId)).toContain(fileId);

    const adminRows = await ctx.tAera.query(
      api.filesGateway.admin.listModeratableFiles,
      { organizationId: attackerOrg },
    );
    expect(adminRows.map((row) => row.fileId)).not.toContain(fileId);

    await expect(
      ctx.t.run((c) =>
        claimGatewayFileIds(c, {
          fileIds: [fileId],
          claimedByType: "catalogResource",
          claimedById: "attacker-resource",
          actorProfileId: ctx.aeraId,
          actorIsPlatformAdmin: true,
          organizationId: attackerOrg,
        }),
      ),
    ).rejects.toThrow(
      /not found|different organization|do not own|Unauthorized/i,
    );

    const afterRecord = await getFile(ctx, fileId);
    expect(afterRecord?.organizationId).toBeUndefined();
    expect(afterRecord?.status).toBe("pending");
    expect(afterRecord?.claimedByType).toBeUndefined();
    expect(await claimsFor(ctx, fileId)).toEqual([]);

    await expect(
      ctx.tAera.query(api.filesGateway.files.getFileUrl, {
        organizationId: attackerOrg,
        fileId,
      }),
    ).rejects.toThrow(/Unauthorized: you do not have access/);

    const { fileId: ownFileId } = await insertCleanFile(
      ctx,
      ctx.aeraId,
      "legit-upload.png",
    );
    const ownClaim = await ctx.t.run((c) =>
      claimGatewayFileIds(c, {
        fileIds: [ownFileId],
        claimedByType: "catalogResource",
        claimedById: "legit-resource",
        actorProfileId: ctx.aeraId,
        actorIsPlatformAdmin: true,
        organizationId: attackerOrg,
      }),
    );
    expect(ownClaim).toHaveLength(1);
    expect(await getFile(ctx, ownFileId)).toMatchObject({
      organizationId: attackerOrg,
      status: "claimed",
      claimedByType: "catalogResource",
      claimedById: "legit-resource",
    });
  });

  test("claimGatewayFileIds collapses unauthorized/missing/foreign errors while preserving uploader moderation outcomes", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Error Org A", "error-org-a");
    const orgB = await insertOrg(ctx, "Error Org B", "error-org-b");

    const { fileId: foreignFileId } = await insertCleanFile(
      ctx,
      ctx.harleyId,
      "errors-blob",
      { organizationId: orgB },
    );
    const { fileId: untaggedOtherFileId } = await insertCleanFile(
      ctx,
      ctx.harleyId,
      "untagged-other",
    );
    const { fileId: foreignOwnUploadFileId } = await insertCleanFile(
      ctx,
      ctx.makerId,
      "foreign-own",
      { organizationId: orgB },
    );
    const missingId = await ctx.t.run(async (c) => {
      const id = await c.db.insert("fileRecords", {
        storageId: await c.storage.store(new Blob(["missing"])),
        originalName: "missing.png",
        mimeType: "image/png",
        status: "pending",
        moderationStatus: "clean",
        uploadedBy: ctx.harleyId,
      });
      await c.db.delete("fileRecords", id);
      return id;
    });

    const claimAsMaker = (fileId: Id<"fileRecords">, claimedById: string) =>
      errMsg(() =>
        ctx.t.run((c) =>
          claimGatewayFileIds(c, {
            fileIds: [fileId],
            claimedByType: "catalogResource",
            claimedById,
            actorProfileId: ctx.makerId,
            organizationId: orgA,
          }),
        ),
      );

    const messages = await Promise.all([
      claimAsMaker(missingId, "r-missing"),
      claimAsMaker(foreignFileId, "r-foreign"),
      claimAsMaker(untaggedOtherFileId, "r-untagged"),
      claimAsMaker(foreignOwnUploadFileId, "r-own-foreign"),
    ]);
    expect(new Set(messages).size).toBe(1);
    expect(messages[0]).toMatch(
      /not found|different organization|did not upload|do not own/i,
    );

    const modCases: Array<[Doc<"fileRecords">["moderationStatus"], RegExp]> = [
      ["pending", /moderation pending/i],
      ["flagged", /flagged/i],
      ["failed", /moderation failed/i],
      ["skipped", /moderation was skipped/i],
    ];
    for (const [index, [moderationStatus, pattern]] of modCases.entries()) {
      const { fileId } = await insertCleanFile(
        ctx,
        ctx.makerId,
        `moderation-${index}`,
        { organizationId: orgA, moderationStatus },
      );
      const message = await claimAsMaker(fileId, `r-moderation-${index}`);
      expect(message).toMatch(pattern);
      expect(message).not.toBe(messages[0]);
    }
  });
});

describe("final review: discovery cache poisoning, races, and org scoping", () => {
  test("resolved file URLs are keyed by storage id, fail closed across orgs, and never race or cross-poison", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Poison Lab A", "poison-lab-a");
    const orgB = await insertOrg(ctx, "Poison Lab B", "poison-lab-b");

    const [flaggedStorage, pendingStorage, cleanStorage, foreignStorage] =
      await Promise.all([
        storeBlob(ctx, "flagged-content"),
        storeBlob(ctx, "pending-content"),
        storeBlob(ctx, "clean-content"),
        storeBlob(ctx, "foreign-content"),
      ]);
    const [expectedCleanUrl, expectedForeignUrl] = await Promise.all([
      ctx.t.run((c) => c.storage.getUrl(cleanStorage)),
      ctx.t.run((c) => c.storage.getUrl(foreignStorage)),
    ]);
    if (!expectedCleanUrl || !expectedForeignUrl) {
      throw new Error("storage URL fixture missing");
    }
    expect(expectedForeignUrl).not.toBe(expectedCleanUrl);

    for (const [storageId, organizationId, originalName, moderationStatus] of [
      [flaggedStorage, orgA, "flagged.png", "flagged"],
      [pendingStorage, orgA, "pending.png", "pending"],
      [cleanStorage, orgA, "clean.png", "clean"],
      [foreignStorage, orgB, "foreign.png", "clean"],
    ] as const) {
      await seedFile(ctx, {
        storageId,
        uploadedBy: ctx.makerId,
        organizationId,
        originalName,
        moderationStatus,
      });
    }

    await ctx.t.run(async (c) => {
      const baseEvent = {
        organizationId: orgA,
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        visibility: "public" as const,
        status: "active" as const,
        moderationStatus: "clean" as const,
      };
      const alphaId = await c.db.insert("eventTypes", {
        ...baseEvent,
        name: "Alpha Poison",
        slug: "alpha-poison",
        imagesStorageIds: [
          flaggedStorage,
          pendingStorage,
          cleanStorage,
          foreignStorage,
        ],
        sampleStorageIds: [cleanStorage],
      });
      await c.db.insert("eventTypes", {
        ...baseEvent,
        name: "Beta After Poison",
        slug: "beta-after-poison",
        imagesStorageIds: [cleanStorage],
      });
      for (const [name, storageId] of [
        ["flagged", flaggedStorage],
        ["pending", pendingStorage],
        ["clean", cleanStorage],
        ["foreign", foreignStorage],
      ] as const) {
        const materialId = await c.db.insert("catalogMaterials", {
          organizationId: orgA,
          name: `Material ${name}`,
          category: "Filament",
          unit: "g",
          currentStockMilli: 1000,
          imageFileId: storageId,
          moderationStatus: "clean",
        });
        await c.db.insert("eventTypeMaterials", {
          eventTypeId: alphaId,
          materialId,
        });
      }
    });

    const resolveStorage = (
      storageId: Id<"_storage">,
      expectedOrganizationId: Id<"organizations">,
    ) =>
      ctx.t.run((c) =>
        resolveFileRefForStorageId(c, storageId, { expectedOrganizationId }),
      );
    expect(await resolveStorage(foreignStorage, orgA)).toBeNull();
    expect((await resolveStorage(foreignStorage, orgB))?.url).toBe(
      expectedForeignUrl,
    );
    expect((await resolveStorage(cleanStorage, orgA))?.url).toBe(
      expectedCleanUrl,
    );

    const first = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "poison-lab-a" },
    );
    const alpha = first.find((row) => row.slug === "alpha-poison");
    const beta = first.find((row) => row.slug === "beta-after-poison");
    if (!alpha || !beta) throw new Error("public rows missing");

    expect(alpha.images).toEqual([expectedCleanUrl]);
    expect(alpha.samples).toEqual([expectedCleanUrl]);
    expect(alpha.images).not.toContain(expectedForeignUrl);
    expect(beta.images).toEqual([expectedCleanUrl]);

    const materialsByName = new Map(alpha.materials.map((m) => [m.name, m]));
    expect(materialsByName.get("Material flagged")?.imageUrl).toBeNull();
    expect(materialsByName.get("Material pending")?.imageUrl).toBeNull();
    expect(materialsByName.get("Material clean")?.imageUrl).toBe(
      expectedCleanUrl,
    );
    expect(materialsByName.get("Material foreign")?.imageUrl).toBeNull();
    expect(JSON.stringify(alpha)).not.toContain(expectedForeignUrl);
    expect(
      alpha.materials.find((m) => m.name === "Material clean")?.imageUrl,
    ).toBe(alpha.images[0]);

    expect(
      await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
        orgSlug: "poison-lab-a",
      }),
    ).toEqual(first);
  });

  test("flagged/pending sibling records block chat, booking, status, and direct file resolution", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(
      ctx,
      "Sibling Exposure Lab",
      "sibling-exposure",
    );
    await addMember(ctx, org, ctx.harleyId, "member");
    await addMember(ctx, org, ctx.makerId, "owner");

    const sharedStorage = await storeBlob(ctx, "shared-chat-booking");
    const cleanFileId = await seedFile(ctx, {
      storageId: sharedStorage,
      uploadedBy: ctx.harleyId,
      organizationId: org,
      originalName: "shared.png",
      moderationStatus: "clean",
    });

    const { conversationId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      {
        organizationId: org,
        title: "Sibling Chat",
        memberProfileIds: [ctx.harleyId],
      },
    );
    const { threadId } = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      { organizationId: org, conversationId, title: "Sibling Thread" },
    );
    await ctx.tHarley.mutation(api.comms.chat.sendMessage, {
      organizationId: org,
      conversationId,
      threadId,
      content: "attachment message",
      attachmentFileIds: [cleanFileId],
    });
    const beforeSibling = await ctx.tHarley.query(api.comms.chat.listMessages, {
      organizationId: org,
      threadId,
    });
    expect(beforeSibling[0]?.files).toHaveLength(1);
    expect(typeof beforeSibling[0]?.fileUrl).toBe("string");

    await seedFile(ctx, {
      storageId: sharedStorage,
      uploadedBy: ctx.makerId,
      organizationId: org,
      originalName: "shared-flagged.png",
      status: "flagged",
      moderationStatus: "flagged",
    });

    const chatAfter = await ctx.tHarley.query(api.comms.chat.listMessages, {
      organizationId: org,
      threadId,
    });
    expect(chatAfter[0]?.files).toEqual([]);
    expect(chatAfter[0]?.fileUrl).toBeNull();

    const bookingId = await ctx.t.run((c) =>
      c.db.insert("bookings", {
        organizationId: org,
        kind: "service_job",
        participantProfileId: ctx.harleyId,
        title: "Sibling Booking",
        description: "x",
        notes: "",
        status: "pending",
        totalCents: 0,
        totalPaidCents: 0,
        stockAllocated: false,
        moderationStatus: "clean",
        attachmentFileIds: [cleanFileId],
      }),
    );
    const bookingBefore = await ctx.tHarley.query(
      api.bookings.queries.getBookingDetails,
      { organizationId: org, bookingId },
    );
    expect(bookingBefore.files).toEqual([]);
    expect(bookingBefore.resolvedFiles).toEqual([]);

    const checkStatus = (fileId: Id<"fileRecords">) =>
      ctx.tHarley.query(api.filesGateway.files.getFileStatuses, {
        organizationId: org,
        fileIds: [fileId],
      });
    const blockedStatus = await checkStatus(cleanFileId);
    expect(blockedStatus).toHaveLength(1);
    expect(blockedStatus[0]).toMatchObject({
      fileId: cleanFileId,
      eligible: false,
    });

    const { fileId: standaloneFileId } = await insertCleanFile(
      ctx,
      ctx.harleyId,
      "standalone.png",
      { organizationId: org },
    );
    expect((await checkStatus(standaloneFileId))[0]).toMatchObject({
      fileId: standaloneFileId,
      eligible: true,
    });

    const pendingSharedStorage = await storeBlob(ctx, "pending-sibling-blob");
    const cleanWithPending = await seedFile(ctx, {
      storageId: pendingSharedStorage,
      uploadedBy: ctx.harleyId,
      organizationId: org,
      originalName: "clean-with-pending.png",
      moderationStatus: "clean",
    });
    await seedFile(ctx, {
      storageId: pendingSharedStorage,
      uploadedBy: ctx.makerId,
      organizationId: org,
      originalName: "pending-sibling.png",
      moderationStatus: "pending",
    });
    expect(
      (await ctx.t.run((c) => resolveFileRef(c, cleanWithPending)))?.url,
    ).toBeNull();

    const overflowStorage = await storeBlob(ctx, "overflow-siblings");
    const overflowIds = await ctx.t.run(async (c) => {
      const ids: Array<Id<"fileRecords">> = [];
      for (let i = 0; i < 201; i += 1) {
        ids.push(
          await c.db.insert("fileRecords", {
            storageId: overflowStorage,
            uploadedBy: ctx.harleyId,
            organizationId: org,
            originalName: `overflow-${i}.png`,
            mimeType: "image/png",
            status: "pending",
            moderationStatus: "clean",
          }),
        );
      }
      return ids;
    });
    const overflowFileId = overflowIds[0];
    if (!overflowFileId) throw new Error("overflow fixture missing");
    expect(
      await ctx.t.run((c) => resolveFileRef(c, overflowFileId)),
    ).toBeNull();
    expect((await checkStatus(overflowFileId))[0]).toMatchObject({
      fileId: overflowFileId,
      eligible: false,
    });
  });
});

describe("final review: public discovery hydration budget", () => {
  test("5 event types x 500 imaged materials stop with deterministic truncation instead of a read-limit error", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(
      ctx,
      "Hydration Budget Lab",
      "hydration-budget",
    );
    const storageIds: Array<Id<"_storage">> = [];
    for (let index = 0; index < 2_500; index += 10) {
      const batch = await ctx.t.run(async (c) => {
        const ids: Array<Id<"_storage">> = [];
        for (
          let offset = 0;
          offset < 10 && index + offset < 2_500;
          offset += 1
        ) {
          ids.push(
            await c.storage.store(
              new Blob([`budget-image-${index + offset}`], {
                type: "image/png",
              }),
            ),
          );
        }
        return ids;
      });
      storageIds.push(...batch);
    }
    expect(storageIds).toHaveLength(2_500);

    for (let eventIndex = 0; eventIndex < 5; eventIndex += 1) {
      await ctx.t.run(async (c) => {
        const eventTypeId = await c.db.insert("eventTypes", {
          organizationId: org,
          name: `Budget Event ${eventIndex}`,
          slug: `budget-event-${eventIndex}`,
          description: "budget fixture",
          timeZone: "Asia/Manila",
          durationMinutes: 60,
          capacity: 5,
          visibility: "public",
          status: "active",
          moderationStatus: "clean",
        });
        for (let materialIndex = 0; materialIndex < 500; materialIndex += 1) {
          const storageIndex = eventIndex * 500 + materialIndex;
          const storageId = storageIds[storageIndex];
          if (!storageId) throw new Error("missing budget storage fixture");
          await c.db.insert("fileRecords", {
            organizationId: org,
            storageId,
            originalName: `budget-${storageIndex}.png`,
            mimeType: "image/png",
            status: "pending",
            moderationStatus: "clean",
            uploadedBy: ctx.makerId,
          });
          const materialId = await c.db.insert("catalogMaterials", {
            organizationId: org,
            name: `Budget Material ${eventIndex}-${materialIndex}`,
            category: "Filament",
            unit: "g",
            currentStockMilli: 1000,
            imageFileId: storageId,
            moderationStatus: "clean",
          });
          await c.db.insert("eventTypeMaterials", { eventTypeId, materialId });
        }
      });
    }

    const listed = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "hydration-budget", limit: 100 },
    );
    expect(listed).toHaveLength(5);
    expect(listed.every((row) => row.truncated)).toBe(true);
    const totalMaterials = listed.reduce((s, r) => s + r.materials.length, 0);
    expect(totalMaterials).toBeGreaterThan(0);
    expect(totalMaterials).toBeLessThan(2_500);
    const expectedKeys = [
      "_id",
      "availableDays",
      "capacity",
      "category",
      "description",
      "durationMinutes",
      "fileTypes",
      "images",
      "kind",
      "materials",
      "name",
      "pricing",
      "requirements",
      "resources",
      "samples",
      "slug",
      "status",
      "tags",
      "truncated",
      "visibility",
    ].sort();
    for (const row of listed) {
      expect(Object.keys(row).sort()).toEqual(expectedKeys);
    }

    expect(
      await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
        orgSlug: "hydration-budget",
        limit: 100,
      }),
    ).toEqual(listed);
  }, 60_000);
});

describe("final review: getFileStatuses input bounds", () => {
  test("dedupes duplicate ids before reading and rejects >500 unique ids with ConvexError", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx, "Status Cap Lab", "status-cap");
    await addMember(ctx, org, ctx.harleyId, "member");
    const storageId = await storeBlob(ctx, "status-file");
    const fileId = await seedFile(ctx, {
      storageId,
      uploadedBy: ctx.harleyId,
      organizationId: org,
      originalName: "status.png",
      moderationStatus: "clean",
    });

    const duplicated = await ctx.tHarley.query(
      api.filesGateway.files.getFileStatuses,
      {
        organizationId: org,
        fileIds: Array.from({ length: 8192 }, () => fileId),
      },
    );
    expect(duplicated).toHaveLength(1);
    expect(duplicated[0]).toMatchObject({ fileId, eligible: true });

    const uniqueIds: Array<Id<"fileRecords">> = [fileId];
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 500; i += 1) {
        uniqueIds.push(
          await c.db.insert("fileRecords", {
            storageId,
            uploadedBy: ctx.harleyId,
            organizationId: org,
            originalName: `status-${i}.png`,
            mimeType: "image/png",
            status: "pending",
            moderationStatus: "clean",
          }),
        );
      }
    });
    expect(uniqueIds).toHaveLength(501);

    expect(
      await errMsg(() =>
        ctx.tHarley.query(api.filesGateway.files.getFileStatuses, {
          organizationId: org,
          fileIds: uniqueIds,
        }),
      ),
    ).toMatch(/at most 500 unique/i);

    const fiveHundred = uniqueIds.slice(0, 500);
    const deduped = await ctx.tHarley.query(
      api.filesGateway.files.getFileStatuses,
      { organizationId: org, fileIds: [...fiveHundred, ...fiveHundred] },
    );
    expect(deduped).toHaveLength(500);
    expect(deduped.map((row) => row.fileId)).toEqual(fiveHundred);
  });
});

describe("final review: releaseFileClaimsForEntity legacy scan", () => {
  test("more than 1000 stale flagged legacy rows do not block releasing a claimed record", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx, "Legacy Release Lab", "legacy-release");
    const sharedStorage = await storeBlob(ctx, "legacy-release-blob");
    const released = await ctx.t.run(async (c) => {
      for (let i = 0; i < 1_001; i += 1) {
        await c.db.insert("fileRecords", {
          organizationId: org,
          storageId: sharedStorage,
          originalName: `stale-flagged-${i}.png`,
          mimeType: "image/png",
          status: "flagged",
          moderationStatus: "flagged",
          uploadedBy: ctx.makerId,
          claimedByType: "booking",
          claimedById: "legacy-entity",
        });
      }
      return await c.db.insert("fileRecords", {
        organizationId: org,
        storageId: sharedStorage,
        originalName: "legacy-claimed.png",
        mimeType: "image/png",
        status: "claimed",
        moderationStatus: "clean",
        uploadedBy: ctx.harleyId,
        claimedByType: "booking",
        claimedById: "legacy-entity",
      });
    });

    expect(
      await ctx.t.run((c) =>
        releaseFileClaimsForEntity(c, {
          claimedByType: "booking",
          claimedById: "legacy-entity",
          organizationId: org,
        }),
      ),
    ).toBe(1);
    const releasedRecord = await getFile(ctx, released);
    expect(releasedRecord).toMatchObject({ status: "pending" });
    expect(releasedRecord?.claimedByType).toBeUndefined();
    expect(releasedRecord?.claimedById).toBeUndefined();

    const remaining = await ctx.t.run((c) =>
      c.db
        .query("fileRecords")
        .withIndex("by_claimed_entity", (q) =>
          q.eq("claimedByType", "booking").eq("claimedById", "legacy-entity"),
        )
        .take(1_100),
    );
    expect(remaining.filter((row) => row.status === "claimed")).toEqual([]);
    expect(remaining.length).toBeGreaterThan(1_000);
  });
});

describe("final review: delegated untagged upload claim bypass", () => {
  test("allowedUploaderProfileIds cannot adopt another user's untagged upload", async () => {
    const ctx = await setupUsers();
    const attackerOrg = await insertOrg(
      ctx,
      "Delegated Claim Attacker",
      "delegated-claim-attacker",
    );
    const { fileId } = await insertCleanFile(
      ctx,
      ctx.makerId,
      "victim-delegated.png",
    );
    await expect(
      ctx.t.run((c) =>
        claimGatewayFileIds(c, {
          fileIds: [fileId],
          claimedByType: "booking",
          claimedById: "attacker-booking",
          actorProfileId: ctx.harleyId,
          allowedUploaderProfileIds: [ctx.makerId],
          organizationId: attackerOrg,
        }),
      ),
    ).rejects.toThrow(/Unauthorized/);
    expect((await getFile(ctx, fileId))?.organizationId).toBeUndefined();
    expect(await claimsFor(ctx, fileId)).toEqual([]);
  });
});

describe("final review: booking attachment precheck oracle", () => {
  test("foreign/unauthorized attachment errors do not reveal existence or MIME type", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Mime Oracle Org A");
    const foreignOrg = await insertOrg(
      ctx,
      "Mime Oracle Org B",
      "mime-oracle-b",
    );
    await addMember(ctx, organizationId, ctx.harleyId, "member");

    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Mime Oracle Book", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "fab",
      kind: "time",
      setupFeeCents: 0,
      timeRateCents: 30_000,
      unitName: "hour",
    });
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Mime Oracle Service",
        slug: "mime-oracle-service",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId,
        fileTypes: ["Images"],
      },
    );

    const { fileId: foreignPdf } = await insertCleanFile(
      ctx,
      ctx.makerId,
      "foreign.pdf",
      { mimeType: "application/pdf", organizationId: foreignOrg },
    );
    const { fileId: foreignImage } = await insertCleanFile(
      ctx,
      ctx.makerId,
      "foreign.png",
      { mimeType: "image/png", organizationId: foreignOrg },
    );
    const start = Math.floor(Date.now() / HOUR_MS) * HOUR_MS + 7 * DAY_MS;
    const attempt = (fileId: Id<"fileRecords">) =>
      errMsg(() =>
        ctx.tHarley.mutation(api.bookings.bookings.createBookingFromService, {
          organizationId,
          eventTypeId,
          name: "Mime oracle booking",
          description: "x",
          notes: "",
          fulfillmentMode: "self-service",
          material: "provide-own",
          pricing: "Default",
          booking: { startTime: start, endTime: start + HOUR_MS },
          fileIds: [fileId],
        }),
      );

    const pdfMessage = await attempt(foreignPdf);
    const imageMessage = await attempt(foreignImage);
    expect(pdfMessage).toBe(imageMessage);
    expect(pdfMessage).toMatch(/Unauthorized/);
    expect(pdfMessage).not.toMatch(/application\/pdf|image\/png|File type/);
  });
});
