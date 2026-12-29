// Regression coverage for the final review fixes spanning files gateway,
// publishing discovery, chat/booking file resolution, and claim release:
// - untagged upload adoption exploit / platform-admin visibility scoping
// - opaque claim access errors with authorized moderation outcomes preserved
// - discovery file URL cache poisoning, overlap/race, and cross-org refs
// - sibling fail-closed file resolution for chat, bookings, and statuses
// - response-wide public discovery hydration budget
// - getFileStatuses input dedupe/cap
// - stale flagged legacy rows not blocking entity claim release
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
import { setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

enableUnmoderatedTextForTests();

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function insertOrg(
  ctx: Ctx,
  name: string,
  slug: string,
  status: "active" | "archived" = "active",
): Promise<Id<"organizations">> {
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

async function addMembership(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
  role: "owner" | "admin" | "staff" | "member" = "member",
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

async function storeBlob(
  ctx: Ctx,
  content: string,
  type = "image/png",
): Promise<Id<"_storage">> {
  return await ctx.t.run((c) => c.storage.store(new Blob([content], { type })));
}

async function insertFileRecord(
  ctx: Ctx,
  args: {
    storageId: Id<"_storage">;
    uploadedBy: Id<"userProfile">;
    organizationId?: Id<"organizations">;
    originalName?: string;
    mimeType?: string;
    status?: Doc<"fileRecords">["status"];
    moderationStatus?: Doc<"fileRecords">["moderationStatus"];
    claimedByType?: string;
    claimedById?: string;
  },
): Promise<Id<"fileRecords">> {
  return await ctx.t.run((c) =>
    c.db.insert("fileRecords", {
      storageId: args.storageId,
      uploadedBy: args.uploadedBy,
      originalName: args.originalName ?? "review.png",
      mimeType: args.mimeType ?? "image/png",
      status:
        args.status ??
        (args.moderationStatus === "flagged" ? "flagged" : "pending"),
      moderationStatus: args.moderationStatus ?? "clean",
      ...(args.organizationId !== undefined
        ? { organizationId: args.organizationId }
        : {}),
      ...(args.claimedByType !== undefined
        ? { claimedByType: args.claimedByType }
        : {}),
      ...(args.claimedById !== undefined
        ? { claimedById: args.claimedById }
        : {}),
    }),
  );
}

async function captureErrorMessage(
  run: () => Promise<unknown>,
): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof Error) return error.message;
    return String(error);
  }
  throw new Error("Expected call to throw");
}

function sortedKeys(value: object): string[] {
  return Object.keys(value).sort();
}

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
    await addMembership(ctx, victimOrg, ctx.harleyId, "member");
    // Victim uploader's oldest membership (default active org) is victimOrg.
    await addMembership(ctx, victimOrg, ctx.makerId, "staff");
    // Platform admin Aera belongs to the attacker org, not the victim org.
    await addMembership(ctx, attackerOrg, ctx.aeraId, "owner");

    const storageId = await storeBlob(ctx, "victim-untagged");
    const fileId = await insertFileRecord(ctx, {
      storageId,
      uploadedBy: ctx.harleyId,
      originalName: "victim-untagged.png",
      moderationStatus: "clean",
    });
    const record = await ctx.t.run((c) => c.db.get("fileRecords", fileId));
    if (!record) throw new Error("file fixture missing");

    const visibility = await ctx.t.run(async (c) => ({
      victimStaff: await canStaffSeeRecord(c, {
        organizationId: victimOrg,
        actorIsPlatformAdmin: false,
        record,
      }),
      attackerStaff: await canStaffSeeRecord(c, {
        organizationId: attackerOrg,
        actorIsPlatformAdmin: false,
        record,
      }),
      attackerPlatformAdmin: await canStaffSeeRecord(c, {
        organizationId: attackerOrg,
        actorIsPlatformAdmin: true,
        record,
      }),
      victimPlatformAdmin: await canStaffSeeRecord(c, {
        organizationId: victimOrg,
        actorIsPlatformAdmin: true,
        record,
      }),
    }));
    expect(visibility).toEqual({
      victimStaff: true,
      attackerStaff: false,
      attackerPlatformAdmin: false,
      victimPlatformAdmin: true,
    });

    // Same-org staff moderation still sees the untagged pre-claim upload.
    const staffRows = await ctx.tMaker.query(
      api.filesGateway.admin.listModeratableFiles,
      { organizationId: victimOrg },
    );
    expect(staffRows.map((row) => row.fileId)).toContain(fileId);

    // Platform admin in a foreign org cannot list it either.
    const adminRows = await ctx.tAera.query(
      api.filesGateway.admin.listModeratableFiles,
      { organizationId: attackerOrg },
    );
    expect(adminRows.map((row) => row.fileId)).not.toContain(fileId);

    // Complete adoption exploit: the platform admin attempts to claim the
    // untagged upload into the attacker organization.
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

    const afterExploit = await ctx.t.run(async (c) => ({
      record: await c.db.get("fileRecords", fileId),
      claims: await c.db
        .query("fileClaims")
        .withIndex("by_file", (q) => q.eq("fileId", fileId))
        .collect(),
    }));
    expect(afterExploit.record?.organizationId).toBeUndefined();
    expect(afterExploit.record?.status).toBe("pending");
    expect(afterExploit.record?.claimedByType).toBeUndefined();
    expect(afterExploit.claims).toEqual([]);

    // Because the record was not adopted into the attacker org, the platform
    // admin cannot obtain its URL through the gateway.
    await expect(
      ctx.tAera.query(api.filesGateway.files.getFileUrl, {
        organizationId: attackerOrg,
        fileId,
      }),
    ).rejects.toThrow(/Unauthorized: you do not have access/);

    // Legitimate uploader pre-claim flow still works for an untagged upload,
    // including an authorized uploader who is a platform admin.
    const ownStorage = await storeBlob(ctx, "legit-upload");
    const ownFileId = await insertFileRecord(ctx, {
      storageId: ownStorage,
      uploadedBy: ctx.aeraId,
      originalName: "legit-upload.png",
      moderationStatus: "clean",
    });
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
    const legitRecord = await ctx.t.run((c) =>
      c.db.get("fileRecords", ownFileId),
    );
    expect(legitRecord).toMatchObject({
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

    const sharedStorage = await storeBlob(ctx, "errors-blob");
    const foreignFileId = await insertFileRecord(ctx, {
      storageId: sharedStorage,
      uploadedBy: ctx.harleyId,
      organizationId: orgB,
      moderationStatus: "clean",
    });
    const untaggedOtherFileId = await insertFileRecord(ctx, {
      storageId: await storeBlob(ctx, "untagged-other"),
      uploadedBy: ctx.harleyId,
      moderationStatus: "clean",
    });
    const foreignOwnUploadFileId = await insertFileRecord(ctx, {
      storageId: await storeBlob(ctx, "foreign-own"),
      uploadedBy: ctx.makerId,
      organizationId: orgB,
      moderationStatus: "clean",
    });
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

    const messages = [
      await captureErrorMessage(() =>
        ctx.t.run((c) =>
          claimGatewayFileIds(c, {
            fileIds: [missingId],
            claimedByType: "catalogResource",
            claimedById: "r-missing",
            actorProfileId: ctx.makerId,
            organizationId: orgA,
          }),
        ),
      ),
      await captureErrorMessage(() =>
        ctx.t.run((c) =>
          claimGatewayFileIds(c, {
            fileIds: [foreignFileId],
            claimedByType: "catalogResource",
            claimedById: "r-foreign",
            actorProfileId: ctx.makerId,
            organizationId: orgA,
          }),
        ),
      ),
      await captureErrorMessage(() =>
        ctx.t.run((c) =>
          claimGatewayFileIds(c, {
            fileIds: [untaggedOtherFileId],
            claimedByType: "catalogResource",
            claimedById: "r-untagged",
            actorProfileId: ctx.makerId,
            organizationId: orgA,
          }),
        ),
      ),
      await captureErrorMessage(() =>
        ctx.t.run((c) =>
          claimGatewayFileIds(c, {
            fileIds: [foreignOwnUploadFileId],
            claimedByType: "catalogResource",
            claimedById: "r-own-foreign",
            actorProfileId: ctx.makerId,
            organizationId: orgA,
          }),
        ),
      ),
    ];
    expect(new Set(messages).size).toBe(1);
    expect(messages[0]).toMatch(
      /not found|different organization|did not upload|do not own/i,
    );

    // Authorized uploader still receives explicit moderation outcomes.
    const moderationCases: Array<{
      moderationStatus: Doc<"fileRecords">["moderationStatus"];
      status?: Doc<"fileRecords">["status"];
      pattern: RegExp;
    }> = [
      { moderationStatus: "pending", pattern: /moderation pending/i },
      {
        moderationStatus: "flagged",
        status: "flagged",
        pattern: /flagged/i,
      },
      { moderationStatus: "failed", pattern: /moderation failed/i },
      { moderationStatus: "skipped", pattern: /moderation was skipped/i },
    ];
    for (const [index, testCase] of moderationCases.entries()) {
      const fileId = await insertFileRecord(ctx, {
        storageId: await storeBlob(ctx, `moderation-${index}`),
        uploadedBy: ctx.makerId,
        organizationId: orgA,
        moderationStatus: testCase.moderationStatus,
        ...(testCase.status !== undefined ? { status: testCase.status } : {}),
      });
      const message = await captureErrorMessage(() =>
        ctx.t.run((c) =>
          claimGatewayFileIds(c, {
            fileIds: [fileId],
            claimedByType: "catalogResource",
            claimedById: `r-moderation-${index}`,
            actorProfileId: ctx.makerId,
            organizationId: orgA,
          }),
        ),
      );
      expect(message).toMatch(testCase.pattern);
      expect(message).not.toBe(messages[0]);
    }
  });
});

describe("final review: discovery cache poisoning, races, and org scoping", () => {
  test("resolved file URLs are keyed by storage id, fail closed across orgs, and never race or cross-poison", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx, "Poison Lab A", "poison-lab-a");
    const orgB = await insertOrg(ctx, "Poison Lab B", "poison-lab-b");

    const flaggedStorage = await storeBlob(ctx, "flagged-content");
    const pendingStorage = await storeBlob(ctx, "pending-content");
    const cleanStorage = await storeBlob(ctx, "clean-content");
    const foreignStorage = await storeBlob(ctx, "foreign-content");
    const expectedCleanUrl = await ctx.t.run((c) =>
      c.storage.getUrl(cleanStorage),
    );
    const expectedForeignUrl = await ctx.t.run((c) =>
      c.storage.getUrl(foreignStorage),
    );
    if (!expectedCleanUrl || !expectedForeignUrl) {
      throw new Error("storage URL fixture missing");
    }
    expect(expectedForeignUrl).not.toBe(expectedCleanUrl);

    await insertFileRecord(ctx, {
      storageId: flaggedStorage,
      uploadedBy: ctx.makerId,
      organizationId: orgA,
      originalName: "flagged.png",
      status: "flagged",
      moderationStatus: "flagged",
    });
    await insertFileRecord(ctx, {
      storageId: pendingStorage,
      uploadedBy: ctx.makerId,
      organizationId: orgA,
      originalName: "pending.png",
      moderationStatus: "pending",
    });
    await insertFileRecord(ctx, {
      storageId: cleanStorage,
      uploadedBy: ctx.makerId,
      organizationId: orgA,
      originalName: "clean.png",
      moderationStatus: "clean",
    });
    await insertFileRecord(ctx, {
      storageId: foreignStorage,
      uploadedBy: ctx.makerId,
      organizationId: orgB,
      originalName: "foreign.png",
      moderationStatus: "clean",
    });

    const seeded = await ctx.t.run(async (c) => {
      const alphaId = await c.db.insert("eventTypes", {
        organizationId: orgA,
        name: "Alpha Poison",
        slug: "alpha-poison",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        visibility: "public",
        status: "active",
        moderationStatus: "clean",
        imagesStorageIds: [
          flaggedStorage,
          pendingStorage,
          cleanStorage,
          foreignStorage,
        ],
        sampleStorageIds: [cleanStorage],
      });
      const betaId = await c.db.insert("eventTypes", {
        organizationId: orgA,
        name: "Beta After Poison",
        slug: "beta-after-poison",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        visibility: "public",
        status: "active",
        moderationStatus: "clean",
        imagesStorageIds: [cleanStorage],
      });
      const materialIds: Record<string, Id<"catalogMaterials">> = {};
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
        materialIds[name] = materialId;
        await c.db.insert("eventTypeMaterials", {
          eventTypeId: alphaId,
          materialId,
        });
      }
      return { materialIds, betaId };
    });
    void seeded.betaId;

    // Direct resolver enforces the expected organization on raw storage refs.
    const foreignForA = await ctx.t.run((c) =>
      resolveFileRefForStorageId(c, foreignStorage, {
        expectedOrganizationId: orgA,
      }),
    );
    expect(foreignForA).toBeNull();
    const foreignForB = await ctx.t.run((c) =>
      resolveFileRefForStorageId(c, foreignStorage, {
        expectedOrganizationId: orgB,
      }),
    );
    expect(foreignForB?.url).toBe(expectedForeignUrl);
    const cleanForA = await ctx.t.run((c) =>
      resolveFileRefForStorageId(c, cleanStorage, {
        expectedOrganizationId: orgA,
      }),
    );
    expect(cleanForA?.url).toBe(expectedCleanUrl);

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

    const materialsByName = new Map(
      alpha.materials.map((material) => [material.name, material]),
    );
    expect(materialsByName.get("Material flagged")?.imageUrl).toBeNull();
    expect(materialsByName.get("Material pending")?.imageUrl).toBeNull();
    expect(materialsByName.get("Material clean")?.imageUrl).toBe(
      expectedCleanUrl,
    );
    expect(materialsByName.get("Material foreign")?.imageUrl).toBeNull();
    // No poisoned URL may be exposed under the flagged/pending/foreign IDs.
    expect(JSON.stringify(alpha)).not.toContain(expectedForeignUrl);

    // Overlapping images/samples/material references share the same URL and
    // repeat queries produce identical deterministic DTOs.
    expect(
      alpha.materials.find((m) => m.name === "Material clean")?.imageUrl,
    ).toBe(alpha.images[0]);
    const second = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "poison-lab-a" },
    );
    expect(second).toEqual(first);
  });

  test("flagged/pending sibling records block chat, booking, status, and direct file resolution", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(
      ctx,
      "Sibling Exposure Lab",
      "sibling-exposure",
    );
    await addMembership(ctx, org, ctx.harleyId, "member");
    await addMembership(ctx, org, ctx.makerId, "owner");

    const sharedStorage = await storeBlob(ctx, "shared-chat-booking");
    const cleanFileId = await insertFileRecord(ctx, {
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
      {
        organizationId: org,
        conversationId,
        title: "Sibling Thread",
      },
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

    // Add a flagged sibling bound to the same storage blob; both chat and
    // booking DTO resolution must fail closed.
    await insertFileRecord(ctx, {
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
    // Existing flagged sibling already blocks the attachment.
    expect(bookingBefore.files).toEqual([]);
    expect(bookingBefore.resolvedFiles).toEqual([]);

    // getFileStatuses.eligible reflects actual resolvability (blocked sibling).
    const blockedStatus = await ctx.tHarley.query(
      api.filesGateway.files.getFileStatuses,
      { organizationId: org, fileIds: [cleanFileId] },
    );
    expect(blockedStatus).toHaveLength(1);
    expect(blockedStatus[0]).toMatchObject({
      fileId: cleanFileId,
      eligible: false,
    });

    // Standalone clean file remains eligible.
    const standaloneStorage = await storeBlob(ctx, "standalone-clean");
    const standaloneFileId = await insertFileRecord(ctx, {
      storageId: standaloneStorage,
      uploadedBy: ctx.harleyId,
      organizationId: org,
      originalName: "standalone.png",
      moderationStatus: "clean",
    });
    const standaloneStatus = await ctx.tHarley.query(
      api.filesGateway.files.getFileStatuses,
      { organizationId: org, fileIds: [standaloneFileId] },
    );
    expect(standaloneStatus[0]).toMatchObject({
      fileId: standaloneFileId,
      eligible: true,
    });

    // Pending sibling also blocks resolveFileRef URLs (bounded fail-closed).
    const pendingSharedStorage = await storeBlob(ctx, "pending-sibling-blob");
    const cleanWithPending = await insertFileRecord(ctx, {
      storageId: pendingSharedStorage,
      uploadedBy: ctx.harleyId,
      organizationId: org,
      originalName: "clean-with-pending.png",
      moderationStatus: "clean",
    });
    await insertFileRecord(ctx, {
      storageId: pendingSharedStorage,
      uploadedBy: ctx.makerId,
      organizationId: org,
      originalName: "pending-sibling.png",
      moderationStatus: "pending",
    });
    const pendingResolved = await ctx.t.run((c) =>
      resolveFileRef(c, cleanWithPending),
    );
    expect(pendingResolved?.url).toBeNull();

    // >200 siblings fails closed for resolveFileRef as well.
    const overflowStorage = await storeBlob(ctx, "overflow-siblings");
    const overflowIds: Array<Id<"fileRecords">> = [];
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 201; index += 1) {
        overflowIds.push(
          await c.db.insert("fileRecords", {
            storageId: overflowStorage,
            uploadedBy: ctx.harleyId,
            organizationId: org,
            originalName: `overflow-${index}.png`,
            mimeType: "image/png",
            status: "pending",
            moderationStatus: "clean",
          }),
        );
      }
    });
    const overflowFileId = overflowIds[0];
    if (!overflowFileId) throw new Error("overflow fixture missing");
    expect(
      await ctx.t.run((c) => resolveFileRef(c, overflowFileId)),
    ).toBeNull();
    const overflowStatus = await ctx.tHarley.query(
      api.filesGateway.files.getFileStatuses,
      { organizationId: org, fileIds: [overflowFileId] },
    );
    expect(overflowStatus[0]).toMatchObject({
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
          await c.db.insert("eventTypeMaterials", {
            eventTypeId,
            materialId,
          });
        }
      });
    }

    const listed = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "hydration-budget", limit: 100 },
    );
    expect(listed).toHaveLength(5);
    expect(listed.every((row) => row.truncated)).toBe(true);
    const totalMaterials = listed.reduce(
      (sum, row) => sum + row.materials.length,
      0,
    );
    expect(totalMaterials).toBeGreaterThan(0);
    expect(totalMaterials).toBeLessThan(2_500);
    for (const row of listed) {
      expect(sortedKeys(row)).toEqual(
        [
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
        ].sort(),
      );
    }

    const repeat = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "hydration-budget", limit: 100 },
    );
    expect(repeat).toEqual(listed);
  }, 60_000);
});

describe("final review: getFileStatuses input bounds", () => {
  test("dedupes duplicate ids before reading and rejects >500 unique ids with ConvexError", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx, "Status Cap Lab", "status-cap");
    await addMembership(ctx, org, ctx.harleyId, "member");
    const storageId = await storeBlob(ctx, "status-file");
    const fileId = await insertFileRecord(ctx, {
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
    expect(duplicated[0]).toMatchObject({
      fileId,
      eligible: true,
    });

    const uniqueIds: Array<Id<"fileRecords">> = [fileId];
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 500; index += 1) {
        uniqueIds.push(
          await c.db.insert("fileRecords", {
            storageId,
            uploadedBy: ctx.harleyId,
            organizationId: org,
            originalName: `status-${index}.png`,
            mimeType: "image/png",
            status: "pending",
            moderationStatus: "clean",
          }),
        );
      }
    });
    expect(uniqueIds).toHaveLength(501);

    const tooManyMessage = await captureErrorMessage(() =>
      ctx.tHarley.query(api.filesGateway.files.getFileStatuses, {
        organizationId: org,
        fileIds: uniqueIds,
      }),
    );
    expect(tooManyMessage).toMatch(/at most 500 unique/i);

    // Deduping happens before the cap: 500 unique ids repeated to 1000 remain
    // accepted and return one row per unique id in first-seen order.
    const fiveHundred = uniqueIds.slice(0, 500);
    const deduped = await ctx.tHarley.query(
      api.filesGateway.files.getFileStatuses,
      {
        organizationId: org,
        fileIds: [...fiveHundred, ...fiveHundred],
      },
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
      for (let index = 0; index < 1_001; index += 1) {
        await c.db.insert("fileRecords", {
          organizationId: org,
          storageId: sharedStorage,
          originalName: `stale-flagged-${index}.png`,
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

    const count = await ctx.t.run((c) =>
      releaseFileClaimsForEntity(c, {
        claimedByType: "booking",
        claimedById: "legacy-entity",
        organizationId: org,
      }),
    );
    expect(count).toBe(1);
    const releasedRecord = await ctx.t.run((c) =>
      c.db.get("fileRecords", released),
    );
    expect(releasedRecord).toMatchObject({ status: "pending" });
    expect(releasedRecord?.claimedByType).toBeUndefined();
    expect(releasedRecord?.claimedById).toBeUndefined();

    const remainingClaimedFields = await ctx.t.run((c) =>
      c.db
        .query("fileRecords")
        .withIndex("by_claimed_entity", (q) =>
          q.eq("claimedByType", "booking").eq("claimedById", "legacy-entity"),
        )
        .take(1_100),
    );
    expect(
      remainingClaimedFields.filter((row) => row.status === "claimed"),
    ).toEqual([]);
    expect(remainingClaimedFields.length).toBeGreaterThan(1_000);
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
    const fileId = await insertFileRecord(ctx, {
      storageId: await storeBlob(ctx, "delegated-untagged"),
      uploadedBy: ctx.makerId,
      originalName: "victim-delegated.png",
      moderationStatus: "clean",
    });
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
    const after = await ctx.t.run((c) => c.db.get("fileRecords", fileId));
    expect(after?.organizationId).toBeUndefined();
    expect(
      await ctx.t.run((c) =>
        c.db
          .query("fileClaims")
          .withIndex("by_file", (q) => q.eq("fileId", fileId))
          .collect(),
      ),
    ).toEqual([]);
  });
});

describe("final review: booking attachment precheck oracle", () => {
  test("foreign/unauthorized attachment errors do not reveal existence or MIME type", async () => {
    const ctx = await setupUsers();
    const orgA = await ctx.tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name: "Mime Oracle Org A" },
    );
    const organizationId = orgA.organizationId as Id<"organizations">;
    const foreignOrg = await insertOrg(
      ctx,
      "Mime Oracle Org B",
      "mime-oracle-b",
    );
    await addMembership(ctx, organizationId, ctx.harleyId, "member");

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

    const foreignPdf = await insertFileRecord(ctx, {
      storageId: await storeBlob(ctx, "foreign-pdf", "application/pdf"),
      uploadedBy: ctx.makerId,
      organizationId: foreignOrg,
      originalName: "foreign.pdf",
      mimeType: "application/pdf",
      moderationStatus: "clean",
    });
    const foreignImage = await insertFileRecord(ctx, {
      storageId: await storeBlob(ctx, "foreign-image", "image/png"),
      uploadedBy: ctx.makerId,
      organizationId: foreignOrg,
      originalName: "foreign.png",
      mimeType: "image/png",
      moderationStatus: "clean",
    });
    const start =
      Math.floor(Date.now() / 3_600_000) * 3_600_000 + 7 * 86_400_000;
    const attempt = (fileId: Id<"fileRecords">) =>
      captureErrorMessage(() =>
        ctx.tHarley.mutation(api.bookings.bookings.createBookingFromService, {
          organizationId,
          eventTypeId,
          name: "Mime oracle booking",
          description: "x",
          notes: "",
          fulfillmentMode: "self-service",
          material: "provide-own",
          pricing: "Default",
          booking: { startTime: start, endTime: start + 3_600_000 },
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
