import { describe, expect, test } from "vitest";
import type { Doc, Id } from "../convex/_generated/dataModel";
import {
  claimGatewayFileIds,
  listFileClaimsForEntity,
  listFileClaimsForFile,
  listFileClaimsForOrganization,
  reconcileFileClaims,
  releaseFileClaimsForEntity,
  releaseGatewayFileClaims,
  releaseGatewayFileClaimsByStorageIds,
  resolveFileRef,
} from "../convex/filesGateway/claims";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00,
]);

async function storeBlob(
  ctx: Ctx,
  content: Uint8Array = PNG_BYTES,
  type = "image/png",
): Promise<Id<"_storage">> {
  return await ctx.t.run((c) =>
    c.storage.store(
      new Blob([content.slice().buffer as ArrayBuffer], { type }),
    ),
  );
}

async function insertOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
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
      status: "active",
    }),
  );
}

async function insertFile(
  ctx: Ctx,
  args: {
    storageId: Id<"_storage">;
    uploadedBy: Id<"userProfile">;
    originalName?: string;
    organizationId?: Id<"organizations">;
    status?: Doc<"fileRecords">["status"];
    moderationStatus?: Doc<"fileRecords">["moderationStatus"];
    claimedByType?: string;
    claimedById?: string;
  },
): Promise<Id<"fileRecords">> {
  return await ctx.t.run((c) =>
    c.db.insert("fileRecords", {
      storageId: args.storageId,
      originalName: args.originalName ?? "claims.png",
      mimeType: "image/png",
      status: args.status ?? "pending",
      moderationStatus: args.moderationStatus ?? "clean",
      uploadedBy: args.uploadedBy,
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

async function insertClaimRow(
  ctx: Ctx,
  args: {
    fileId: Id<"fileRecords">;
    organizationId?: Id<"organizations">;
    claimedByType: string;
    claimedById: string;
    createdAt?: number;
  },
): Promise<Id<"fileClaims">> {
  return await ctx.t.run((c) =>
    c.db.insert("fileClaims", {
      fileId: args.fileId,
      ...(args.organizationId !== undefined
        ? { organizationId: args.organizationId }
        : {}),
      claimedByType: args.claimedByType,
      claimedById: args.claimedById,
      createdAt: args.createdAt ?? Date.now(),
    }),
  );
}

async function getFile(
  ctx: Ctx,
  fileId: Id<"fileRecords">,
): Promise<Doc<"fileRecords"> | null> {
  return await ctx.t.run((c) => c.db.get("fileRecords", fileId));
}

async function getClaimRows(
  ctx: Ctx,
  fileId: Id<"fileRecords">,
): Promise<Array<Doc<"fileClaims">>> {
  return await ctx.t.run((c) =>
    c.db
      .query("fileClaims")
      .withIndex("by_file", (q) => q.eq("fileId", fileId))
      .collect(),
  );
}

async function blobExists(
  ctx: Ctx,
  storageId: Id<"_storage">,
): Promise<boolean> {
  return await ctx.t.run(
    async (c) => (await c.storage.get(storageId)) !== null,
  );
}

describe("filesGateway ref-counted fileClaims lifecycle", () => {
  test("claimGatewayFileIds creates one claim row, is idempotent, rejects another entity, and adopts legacy claims", async () => {
    const ctx = await setupUsers();
    const owner = ctx.makerId;
    const org = await insertOrg(ctx, "Claims Org A");

    const storageId = await storeBlob(ctx);
    const fileId = await insertFile(ctx, {
      storageId,
      uploadedBy: owner,
    });

    const claimed = await ctx.t.run((c) =>
      claimGatewayFileIds(c, {
        fileIds: [fileId],
        claimedByType: "catalogResource",
        claimedById: "res-1",
        actorProfileId: owner,
        organizationId: org,
      }),
    );
    expect(claimed).toEqual([
      {
        fileId,
        storageId,
        mimeType: "image/png",
        originalName: "claims.png",
      },
    ]);
    expect(await getFile(ctx, fileId)).toMatchObject({
      status: "claimed",
      claimedByType: "catalogResource",
      claimedById: "res-1",
      organizationId: org,
    });
    const rows = await getClaimRows(ctx, fileId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      fileId,
      organizationId: org,
      claimedByType: "catalogResource",
      claimedById: "res-1",
    });
    expect(typeof rows[0]?.createdAt).toBe("number");

    // Idempotent same-entity retry (even by another actor) does not duplicate.
    await ctx.t.run((c) =>
      claimGatewayFileIds(c, {
        fileIds: [fileId, fileId],
        claimedByType: "catalogResource",
        claimedById: "res-1",
        actorProfileId: ctx.harleyId,
        organizationId: org,
      }),
    );
    expect(await getClaimRows(ctx, fileId)).toHaveLength(1);

    // A different entity still fails with the existing product contract.
    await expect(
      ctx.t.run((c) =>
        claimGatewayFileIds(c, {
          fileIds: [fileId],
          claimedByType: "booking",
          claimedById: "booking-other",
          actorProfileId: owner,
          organizationId: org,
        }),
      ),
    ).rejects.toThrow(/already been claimed/);
    expect(await getClaimRows(ctx, fileId)).toHaveLength(1);

    // Mismatched release is a no-op and preserves the claim row.
    expect(
      await ctx.t.run((c) =>
        releaseGatewayFileClaims(c, {
          fileIds: [fileId],
          claimedByType: "booking",
          claimedById: "booking-other",
        }),
      ),
    ).toBe(0);
    expect(await getClaimRows(ctx, fileId)).toHaveLength(1);

    // Legacy claimed record without a claim row is adopted by a matching
    // same-entity claim, including organization adoption.
    const legacyStorage = await storeBlob(ctx);
    const legacyFileId = await insertFile(ctx, {
      storageId: legacyStorage,
      uploadedBy: owner,
      status: "claimed",
      claimedByType: "legacyEntity",
      claimedById: "legacy-1",
    });
    await ctx.t.run((c) =>
      claimGatewayFileIds(c, {
        fileIds: [legacyFileId],
        claimedByType: "legacyEntity",
        claimedById: "legacy-1",
        actorProfileId: ctx.harleyId,
        organizationId: org,
      }),
    );
    expect(await getFile(ctx, legacyFileId)).toMatchObject({
      status: "claimed",
      claimedByType: "legacyEntity",
      claimedById: "legacy-1",
      organizationId: org,
    });
    const adoptedRows = await getClaimRows(ctx, legacyFileId);
    expect(adoptedRows).toHaveLength(1);
    expect(adoptedRows[0]).toMatchObject({
      fileId: legacyFileId,
      organizationId: org,
      claimedByType: "legacyEntity",
      claimedById: "legacy-1",
    });
    // Repeat adoption is still idempotent.
    await ctx.t.run((c) =>
      claimGatewayFileIds(c, {
        fileIds: [legacyFileId],
        claimedByType: "legacyEntity",
        claimedById: "legacy-1",
        actorProfileId: owner,
        organizationId: org,
      }),
    );
    expect(await getClaimRows(ctx, legacyFileId)).toHaveLength(1);
  });

  test("releaseGatewayFileClaims deletes only the matching row and keeps claimed until refcount reaches zero", async () => {
    const ctx = await setupUsers();
    const owner = ctx.makerId;
    const storageId = await storeBlob(ctx);
    const fileId = await insertFile(ctx, {
      storageId,
      uploadedBy: owner,
    });
    await ctx.t.run(async (c) => {
      await c.db.patch("fileRecords", fileId, {
        status: "claimed",
        claimedByType: "booking",
        claimedById: "b-old",
      });
      await c.db.insert("fileClaims", {
        fileId,
        claimedByType: "booking",
        claimedById: "b-old",
        createdAt: 100,
      });
      await c.db.insert("fileClaims", {
        fileId,
        claimedByType: "catalogResource",
        claimedById: "r-new",
        createdAt: 200,
      });
    });

    expect(
      await ctx.t.run((c) =>
        releaseGatewayFileClaims(c, {
          fileIds: [fileId],
          claimedByType: "booking",
          claimedById: "missing",
        }),
      ),
    ).toBe(0);
    expect(await getClaimRows(ctx, fileId)).toHaveLength(2);

    // Releasing the legacy-primary row leaves the other claim alive and
    // projects the remaining claim onto fileRecords.
    expect(
      await ctx.t.run((c) =>
        releaseGatewayFileClaims(c, {
          fileIds: [fileId, fileId],
          claimedByType: "booking",
          claimedById: "b-old",
        }),
      ),
    ).toBe(1);
    const remainingRows = await getClaimRows(ctx, fileId);
    expect(remainingRows).toHaveLength(1);
    expect(remainingRows[0]).toMatchObject({
      fileId,
      claimedByType: "catalogResource",
      claimedById: "r-new",
    });
    expect(await getFile(ctx, fileId)).toMatchObject({
      status: "claimed",
      claimedByType: "catalogResource",
      claimedById: "r-new",
    });
    expect(
      await ctx.t.run((c) =>
        releaseGatewayFileClaims(c, {
          fileIds: [fileId],
          claimedByType: "booking",
          claimedById: "b-old",
        }),
      ),
    ).toBe(0);

    // Releasing the last claim resets the record to pending.
    expect(
      await ctx.t.run((c) =>
        releaseGatewayFileClaims(c, {
          fileIds: [fileId],
          claimedByType: "catalogResource",
          claimedById: "r-new",
        }),
      ),
    ).toBe(1);
    const released = await getFile(ctx, fileId);
    expect(released).toMatchObject({ status: "pending" });
    expect(released?.claimedByType).toBeUndefined();
    expect(released?.claimedById).toBeUndefined();
    expect(await getClaimRows(ctx, fileId)).toHaveLength(0);
    expect(await blobExists(ctx, storageId)).toBe(true);
  });

  test("releaseGatewayFileClaims releases secondary holders first, keeps primary projection, and refuses tampered projections", async () => {
    const ctx = await setupUsers();
    const owner = ctx.makerId;
    const storageId = await storeBlob(ctx);
    const fileId = await insertFile(ctx, {
      storageId,
      uploadedBy: owner,
      status: "claimed",
      claimedByType: "booking",
      claimedById: "primary",
    });
    await insertClaimRow(ctx, {
      fileId,
      claimedByType: "booking",
      claimedById: "primary",
      createdAt: 100,
    });
    await insertClaimRow(ctx, {
      fileId,
      claimedByType: "catalogResource",
      claimedById: "secondary",
      createdAt: 200,
    });

    // Releasing the secondary holder is allowed while the legacy projection
    // still points at the primary claim row, and leaves the primary intact.
    expect(
      await ctx.t.run((c) =>
        releaseGatewayFileClaims(c, {
          fileIds: [fileId],
          claimedByType: "catalogResource",
          claimedById: "secondary",
        }),
      ),
    ).toBe(1);
    const remainingRows = await getClaimRows(ctx, fileId);
    expect(remainingRows).toHaveLength(1);
    expect(remainingRows[0]).toMatchObject({
      fileId,
      claimedByType: "booking",
      claimedById: "primary",
    });
    expect(await getFile(ctx, fileId)).toMatchObject({
      status: "claimed",
      claimedByType: "booking",
      claimedById: "primary",
    });

    // Releasing the primary claim resets the record to pending.
    expect(
      await ctx.t.run((c) =>
        releaseGatewayFileClaims(c, {
          fileIds: [fileId],
          claimedByType: "booking",
          claimedById: "primary",
        }),
      ),
    ).toBe(1);
    const released = await getFile(ctx, fileId);
    expect(released).toMatchObject({ status: "pending" });
    expect(released?.claimedByType).toBeUndefined();
    expect(released?.claimedById).toBeUndefined();
    expect(await getClaimRows(ctx, fileId)).toHaveLength(0);

    // Tampered legacy projection that matches no live claim row is refused
    // even though a requested matching claim row exists.
    const tamperedFileId = await insertFile(ctx, {
      storageId: await storeBlob(ctx),
      uploadedBy: owner,
      status: "claimed",
      claimedByType: "catalogMaterial",
      claimedById: "tampered-id",
    });
    await insertClaimRow(ctx, {
      fileId: tamperedFileId,
      claimedByType: "catalogResource",
      claimedById: "tampered-id",
      createdAt: 100,
    });
    expect(
      await ctx.t.run((c) =>
        releaseGatewayFileClaims(c, {
          fileIds: [tamperedFileId],
          claimedByType: "catalogResource",
          claimedById: "tampered-id",
        }),
      ),
    ).toBe(0);
    expect(await getClaimRows(ctx, tamperedFileId)).toHaveLength(1);
    expect(await getFile(ctx, tamperedFileId)).toMatchObject({
      status: "claimed",
      claimedByType: "catalogMaterial",
      claimedById: "tampered-id",
    });
  });

  test("releaseGatewayFileClaims releases legacy claimed rows without claim rows and storage variants handle refcounted rows", async () => {
    const ctx = await setupUsers();
    const owner = ctx.makerId;
    const legacyStorage = await storeBlob(ctx);
    const legacyFileId = await insertFile(ctx, {
      storageId: legacyStorage,
      uploadedBy: owner,
      status: "claimed",
      claimedByType: "chatMessage",
      claimedById: "m1",
    });
    expect(
      await ctx.t.run((c) =>
        releaseGatewayFileClaims(c, {
          fileIds: [legacyFileId],
          claimedByType: "chatMessage",
          claimedById: "other",
        }),
      ),
    ).toBe(0);
    expect(
      await ctx.t.run((c) =>
        releaseGatewayFileClaims(c, {
          fileIds: [legacyFileId, legacyFileId],
          claimedByType: "chatMessage",
          claimedById: "m1",
        }),
      ),
    ).toBe(1);
    const legacyReleased = await getFile(ctx, legacyFileId);
    expect(legacyReleased).toMatchObject({ status: "pending" });
    expect(legacyReleased?.claimedByType).toBeUndefined();
    expect(legacyReleased?.claimedById).toBeUndefined();
    expect(await getClaimRows(ctx, legacyFileId)).toHaveLength(0);
    expect(await blobExists(ctx, legacyStorage)).toBe(true);

    const sharedStorage = await storeBlob(ctx);
    const fileA = await insertFile(ctx, {
      storageId: sharedStorage,
      uploadedBy: owner,
      status: "claimed",
      claimedByType: "booking",
      claimedById: "b1",
    });
    const fileB = await insertFile(ctx, {
      storageId: sharedStorage,
      uploadedBy: owner,
      status: "claimed",
      claimedByType: "booking",
      claimedById: "b2",
    });
    await insertClaimRow(ctx, {
      fileId: fileA,
      claimedByType: "booking",
      claimedById: "b1",
    });
    // fileB remains legacy-only to exercise mixed row/legacy storage release.
    expect(
      await ctx.t.run((c) =>
        releaseGatewayFileClaimsByStorageIds(c, {
          storageIds: [sharedStorage, sharedStorage],
          claimedByType: "booking",
          claimedById: "b1",
        }),
      ),
    ).toBe(1);
    expect(await getClaimRows(ctx, fileA)).toHaveLength(0);
    expect(await getFile(ctx, fileA)).toMatchObject({ status: "pending" });
    expect(await getFile(ctx, fileB)).toMatchObject({
      status: "claimed",
      claimedByType: "booking",
      claimedById: "b2",
    });
    expect(
      await ctx.t.run((c) =>
        releaseGatewayFileClaimsByStorageIds(c, {
          storageIds: [sharedStorage],
          claimedByType: "booking",
          claimedById: "b2",
        }),
      ),
    ).toBe(1);
    expect(await getFile(ctx, fileB)).toMatchObject({ status: "pending" });
    expect(await blobExists(ctx, sharedStorage)).toBe(true);
  });

  test("releaseFileClaimsForEntity releases every claim held by one entity and leaves other claims intact", async () => {
    const ctx = await setupUsers();
    const owner = ctx.makerId;
    const fileA = await insertFile(ctx, {
      storageId: await storeBlob(ctx),
      uploadedBy: owner,
      status: "claimed",
      claimedByType: "entity",
      claimedById: "e1",
    });
    const fileB = await insertFile(ctx, {
      storageId: await storeBlob(ctx),
      uploadedBy: owner,
      status: "claimed",
      claimedByType: "entity",
      claimedById: "e1",
    });
    const otherFile = await insertFile(ctx, {
      storageId: await storeBlob(ctx),
      uploadedBy: owner,
      status: "claimed",
      claimedByType: "entity",
      claimedById: "e2",
    });
    for (const fileId of [fileA, fileB]) {
      await insertClaimRow(ctx, {
        fileId,
        claimedByType: "entity",
        claimedById: "e1",
      });
    }
    await insertClaimRow(ctx, {
      fileId: otherFile,
      claimedByType: "entity",
      claimedById: "e2",
    });

    expect(
      await ctx.t.run((c) =>
        releaseFileClaimsForEntity(c, {
          claimedByType: "entity",
          claimedById: "e1",
        }),
      ),
    ).toBe(2);
    expect(await getClaimRows(ctx, fileA)).toHaveLength(0);
    expect(await getClaimRows(ctx, fileB)).toHaveLength(0);
    expect(await getFile(ctx, fileA)).toMatchObject({ status: "pending" });
    expect(await getFile(ctx, fileB)).toMatchObject({ status: "pending" });
    expect(await getClaimRows(ctx, otherFile)).toHaveLength(1);
    expect(await getFile(ctx, otherFile)).toMatchObject({
      status: "claimed",
      claimedById: "e2",
    });
    expect(
      await ctx.t.run((c) =>
        releaseFileClaimsForEntity(c, {
          claimedByType: "entity",
          claimedById: "e1",
        }),
      ),
    ).toBe(0);
  });

  test("reconcileFileClaims adopts legacy claims, prunes orphan/dead/invalid/duplicate rows, and repairs projections idempotently", async () => {
    const ctx = await setupUsers();
    const owner = ctx.makerId;

    const legacyFile = await insertFile(ctx, {
      storageId: await storeBlob(ctx),
      uploadedBy: owner,
      status: "claimed",
      claimedByType: "legacy",
      claimedById: "l1",
    });

    const duplicateFile = await insertFile(ctx, {
      storageId: await storeBlob(ctx),
      uploadedBy: owner,
      status: "claimed",
      claimedByType: "entity",
      claimedById: "a",
    });
    await ctx.t.run(async (c) => {
      await c.db.insert("fileClaims", {
        fileId: duplicateFile,
        claimedByType: "entity",
        claimedById: "a",
        createdAt: 100,
      });
      await c.db.insert("fileClaims", {
        fileId: duplicateFile,
        claimedByType: "entity",
        claimedById: "a",
        createdAt: 200,
      });
    });

    const deadFile = await insertFile(ctx, {
      storageId: await storeBlob(ctx),
      uploadedBy: owner,
      status: "claimed",
      claimedByType: "entity",
      claimedById: "dead",
    });
    await insertClaimRow(ctx, {
      fileId: deadFile,
      claimedByType: "entity",
      claimedById: "dead",
    });

    const orphanFile = await insertFile(ctx, {
      storageId: await storeBlob(ctx),
      uploadedBy: owner,
    });
    await insertClaimRow(ctx, {
      fileId: orphanFile,
      claimedByType: "entity",
      claimedById: "orphan",
    });
    await ctx.t.run((c) => c.db.delete("fileRecords", orphanFile));

    const flaggedFile = await insertFile(ctx, {
      storageId: await storeBlob(ctx),
      uploadedBy: owner,
      status: "flagged",
      moderationStatus: "flagged",
      claimedByType: "entity",
      claimedById: "flagged",
    });
    await insertClaimRow(ctx, {
      fileId: flaggedFile,
      claimedByType: "entity",
      claimedById: "flagged",
    });

    const pendingFile = await insertFile(ctx, {
      storageId: await storeBlob(ctx),
      uploadedBy: owner,
      status: "pending",
    });
    await insertClaimRow(ctx, {
      fileId: pendingFile,
      claimedByType: "entity",
      claimedById: "live-pending",
    });

    const result = await ctx.t.run((c) =>
      reconcileFileClaims(c, {
        isEntityAlive: (claim) => claim.claimedById !== "dead",
      }),
    );
    expect(result).toEqual({
      adopted: 1,
      removedOrphaned: 1,
      removedDeadEntities: 1,
      removedInvalid: 1,
      deduped: 1,
      recordsUpdated: 2,
    });

    expect(await getClaimRows(ctx, legacyFile)).toHaveLength(1);
    expect((await getClaimRows(ctx, legacyFile))[0]).toMatchObject({
      claimedByType: "legacy",
      claimedById: "l1",
    });
    expect(await getFile(ctx, legacyFile)).toMatchObject({
      status: "claimed",
      claimedByType: "legacy",
      claimedById: "l1",
    });

    const dedupedRows = await getClaimRows(ctx, duplicateFile);
    expect(dedupedRows).toHaveLength(1);
    expect(dedupedRows[0]?.createdAt).toBe(100);

    expect(await getClaimRows(ctx, deadFile)).toHaveLength(0);
    const deadRecord = await getFile(ctx, deadFile);
    expect(deadRecord).toMatchObject({ status: "pending" });
    expect(deadRecord?.claimedByType).toBeUndefined();
    expect(deadRecord?.claimedById).toBeUndefined();

    expect(await getClaimRows(ctx, orphanFile)).toHaveLength(0);
    expect(await getClaimRows(ctx, flaggedFile)).toHaveLength(0);
    expect(await getFile(ctx, flaggedFile)).toMatchObject({
      status: "flagged",
    });

    expect(await getClaimRows(ctx, pendingFile)).toHaveLength(1);
    expect(await getFile(ctx, pendingFile)).toMatchObject({
      status: "claimed",
      claimedByType: "entity",
      claimedById: "live-pending",
    });

    const second = await ctx.t.run((c) =>
      reconcileFileClaims(c, {
        isEntityAlive: (claim) => claim.claimedById !== "dead",
      }),
    );
    expect(second).toEqual({
      adopted: 0,
      removedOrphaned: 0,
      removedDeadEntities: 0,
      removedInvalid: 0,
      deduped: 0,
      recordsUpdated: 0,
    });
  });

  test("reconcileFileClaims removes a dead legacy claim instead of leaving an adopted row", async () => {
    const ctx = await setupUsers();
    const fileId = await insertFile(ctx, {
      storageId: await storeBlob(ctx),
      uploadedBy: ctx.makerId,
      status: "claimed",
      claimedByType: "legacy",
      claimedById: "dead-legacy",
    });

    const result = await ctx.t.run((c) =>
      reconcileFileClaims(c, {
        isEntityAlive: (claim) => claim.claimedById !== "dead-legacy",
      }),
    );
    expect(result.adopted).toBe(0);
    expect(result.removedDeadEntities).toBe(1);
    expect(result.recordsUpdated).toBe(1);
    expect(await getClaimRows(ctx, fileId)).toHaveLength(0);
    expect(await getFile(ctx, fileId)).toMatchObject({ status: "pending" });
  });

  test("list helpers and resolveFileRef expose indexed claims and lifecycle status", async () => {
    const ctx = await setupUsers();
    const owner = ctx.makerId;
    const org = await insertOrg(ctx, "Claims Org List");
    const otherOrg = await insertOrg(ctx, "Claims Org Other");
    const storageId = await storeBlob(ctx);
    const fileId = await insertFile(ctx, {
      storageId,
      uploadedBy: owner,
    });

    await ctx.t.run((c) =>
      claimGatewayFileIds(c, {
        fileIds: [fileId],
        claimedByType: "catalogResource",
        claimedById: "res-list",
        actorProfileId: owner,
        organizationId: org,
      }),
    );

    const forFile = await ctx.t.run((c) => listFileClaimsForFile(c, fileId));
    expect(forFile).toHaveLength(1);
    const forEntity = await ctx.t.run((c) =>
      listFileClaimsForEntity(c, {
        claimedByType: "catalogResource",
        claimedById: "res-list",
      }),
    );
    expect(forEntity.map((row) => row.fileId)).toEqual([fileId]);
    const forOrg = await ctx.t.run((c) =>
      listFileClaimsForOrganization(c, { organizationId: org }),
    );
    expect(forOrg.map((row) => row.fileId)).toEqual([fileId]);
    const forOtherOrg = await ctx.t.run((c) =>
      listFileClaimsForOrganization(c, { organizationId: otherOrg }),
    );
    expect(forOtherOrg).toHaveLength(0);

    const resolved = await ctx.t.run((c) => resolveFileRef(c, fileId));
    expect(resolved).toMatchObject({
      fileId,
      storageId,
      url: expect.any(String),
      status: "claimed",
      moderationStatus: "clean",
    });
  });
});
