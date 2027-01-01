import * as fc from "fast-check";
import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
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
import {
  canStaffSeeRecord,
  getStaffInboxFilesAttentionProjection,
} from "../convex/filesGateway/service/admin";
import {
  getFileRecordByStorageId,
  setFileModeration,
} from "../convex/filesGateway/service/files";
import {
  getSafeProfilePicUrl,
  isStorageFlagged,
} from "../convex/lib/profileHelpers";
import {
  addMember,
  blobExists,
  createExtraUser,
  getFile,
  insertFile as insertFileRow,
  insertOrg,
  storeBlob,
} from "./fixtures";
import { setupUsers } from "./helper";
import { withEnv } from "./testEnv";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
const insertFile = (ctx: Ctx, args: Parameters<typeof insertFileRow>[1]) =>
  insertFileRow(ctx.t, { originalName: "claims.png", ...args });

const insertClaim = (
  ctx: Ctx,
  fileId: Id<"fileRecords">,
  claimedByType: string,
  claimedById: string,
  createdAt = Date.now(),
) =>
  ctx.t.run((c) =>
    c.db.insert("fileClaims", {
      fileId,
      claimedByType,
      claimedById,
      createdAt,
    }),
  );

const getClaims = (ctx: Ctx, fileId: Id<"fileRecords">) =>
  ctx.t.run((c) =>
    c.db
      .query("fileClaims")
      .withIndex("by_file", (q) => q.eq("fileId", fileId))
      .collect(),
  );

const claimFiles = (
  ctx: Ctx,
  fileIds: Id<"fileRecords">[],
  claimedByType: string,
  claimedById: string,
  organizationId: Id<"organizations">,
  actorProfileId = ctx.makerId,
) =>
  ctx.t.run((c) =>
    claimGatewayFileIds(c, {
      fileIds,
      claimedByType,
      claimedById,
      actorProfileId,
      organizationId,
    }),
  );

const releaseFiles = (
  ctx: Ctx,
  fileIds: Id<"fileRecords">[],
  claimedByType: string,
  claimedById: string,
) =>
  ctx.t.run((c) =>
    releaseGatewayFileClaims(c, { fileIds, claimedByType, claimedById }),
  );

async function expectPending(ctx: Ctx, fileId: Id<"fileRecords">) {
  const row = await getFile(ctx.t, fileId);
  expect(row).toMatchObject({ status: "pending" });
  expect(row?.claimedByType).toBeUndefined();
  expect(row?.claimedById).toBeUndefined();
}

describe("filesGateway ref-counted fileClaims lifecycle", () => {
  test("claimGatewayFileIds creates one claim row, is idempotent, rejects another entity, and adopts legacy claims", async () => {
    const ctx = await setupUsers();
    const owner = ctx.makerId;
    const org = await insertOrg(ctx.t, "Claims Org A");
    const storageId = await storeBlob(ctx.t);
    const fileId = await insertFile(ctx, { storageId, uploadedBy: owner });

    expect(
      await claimFiles(ctx, [fileId], "catalogResource", "res-1", org),
    ).toEqual([
      { fileId, storageId, mimeType: "image/png", originalName: "claims.png" },
    ]);
    expect(await getFile(ctx.t, fileId)).toMatchObject({
      status: "claimed",
      claimedByType: "catalogResource",
      claimedById: "res-1",
      organizationId: org,
    });
    const rows = await getClaims(ctx, fileId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      fileId,
      organizationId: org,
      claimedByType: "catalogResource",
      claimedById: "res-1",
    });
    expect(typeof rows[0]?.createdAt).toBe("number");

    await claimFiles(
      ctx,
      [fileId, fileId],
      "catalogResource",
      "res-1",
      org,
      ctx.harleyId,
    );
    expect(await getClaims(ctx, fileId)).toHaveLength(1);

    await expect(
      claimFiles(ctx, [fileId], "booking", "booking-other", org),
    ).rejects.toThrow(/already been claimed/);
    expect(await getClaims(ctx, fileId)).toHaveLength(1);
    expect(await releaseFiles(ctx, [fileId], "booking", "booking-other")).toBe(
      0,
    );
    expect(await getClaims(ctx, fileId)).toHaveLength(1);

    const legacyId = await insertFile(ctx, {
      storageId: await storeBlob(ctx.t),
      uploadedBy: owner,
      status: "claimed",
      claimedByType: "legacyEntity",
      claimedById: "legacy-1",
    });
    await expect(
      claimFiles(
        ctx,
        [legacyId],
        "legacyEntity",
        "legacy-1",
        org,
        ctx.harleyId,
      ),
    ).rejects.toThrow(/Unauthorized/);
    await claimFiles(ctx, [legacyId], "legacyEntity", "legacy-1", org);
    expect(await getFile(ctx.t, legacyId)).toMatchObject({
      status: "claimed",
      claimedByType: "legacyEntity",
      claimedById: "legacy-1",
      organizationId: org,
    });
    const adopted = await getClaims(ctx, legacyId);
    expect(adopted).toHaveLength(1);
    expect(adopted[0]).toMatchObject({
      fileId: legacyId,
      organizationId: org,
      claimedByType: "legacyEntity",
      claimedById: "legacy-1",
    });
    await claimFiles(ctx, [legacyId], "legacyEntity", "legacy-1", org);
    expect(await getClaims(ctx, legacyId)).toHaveLength(1);
  });

  test("releaseGatewayFileClaims deletes only the matching row and keeps claimed until refcount reaches zero", async () => {
    const ctx = await setupUsers();
    const storageId = await storeBlob(ctx.t);
    const fileId = await insertFile(ctx, {
      storageId,
      uploadedBy: ctx.makerId,
      status: "claimed",
      claimedByType: "booking",
      claimedById: "b-old",
    });
    await insertClaim(ctx, fileId, "booking", "b-old", 100);
    await insertClaim(ctx, fileId, "catalogResource", "r-new", 200);

    expect(await releaseFiles(ctx, [fileId], "booking", "missing")).toBe(0);
    expect(await getClaims(ctx, fileId)).toHaveLength(2);

    expect(await releaseFiles(ctx, [fileId, fileId], "booking", "b-old")).toBe(
      1,
    );
    const rem = await getClaims(ctx, fileId);
    expect(rem).toHaveLength(1);
    expect(rem[0]).toMatchObject({
      fileId,
      claimedByType: "catalogResource",
      claimedById: "r-new",
    });
    expect(await getFile(ctx.t, fileId)).toMatchObject({
      status: "claimed",
      claimedByType: "catalogResource",
      claimedById: "r-new",
    });
    expect(await releaseFiles(ctx, [fileId], "booking", "b-old")).toBe(0);

    expect(await releaseFiles(ctx, [fileId], "catalogResource", "r-new")).toBe(
      1,
    );
    await expectPending(ctx, fileId);
    expect(await getClaims(ctx, fileId)).toHaveLength(0);
    expect(await blobExists(ctx.t, storageId)).toBe(true);
  });

  test("releaseGatewayFileClaims releases secondary holders first, keeps primary projection, and refuses tampered projections", async () => {
    const ctx = await setupUsers();
    const fileId = await insertFile(ctx, {
      storageId: await storeBlob(ctx.t),
      uploadedBy: ctx.makerId,
      status: "claimed",
      claimedByType: "booking",
      claimedById: "primary",
    });
    await insertClaim(ctx, fileId, "booking", "primary", 100);
    await insertClaim(ctx, fileId, "catalogResource", "secondary", 200);

    expect(
      await releaseFiles(ctx, [fileId], "catalogResource", "secondary"),
    ).toBe(1);
    const rem = await getClaims(ctx, fileId);
    expect(rem).toHaveLength(1);
    expect(rem[0]).toMatchObject({
      fileId,
      claimedByType: "booking",
      claimedById: "primary",
    });
    expect(await getFile(ctx.t, fileId)).toMatchObject({
      status: "claimed",
      claimedByType: "booking",
      claimedById: "primary",
    });

    expect(await releaseFiles(ctx, [fileId], "booking", "primary")).toBe(1);
    await expectPending(ctx, fileId);
    expect(await getClaims(ctx, fileId)).toHaveLength(0);

    const tamperedId = await insertFile(ctx, {
      storageId: await storeBlob(ctx.t),
      uploadedBy: ctx.makerId,
      status: "claimed",
      claimedByType: "catalogMaterial",
      claimedById: "tampered-id",
    });
    await insertClaim(ctx, tamperedId, "catalogResource", "tampered-id", 100);
    expect(
      await releaseFiles(ctx, [tamperedId], "catalogResource", "tampered-id"),
    ).toBe(0);
    expect(await getClaims(ctx, tamperedId)).toHaveLength(1);
    expect(await getFile(ctx.t, tamperedId)).toMatchObject({
      status: "claimed",
      claimedByType: "catalogMaterial",
      claimedById: "tampered-id",
    });
  });

  test("releaseGatewayFileClaims releases legacy claimed rows without claim rows and storage variants handle refcounted rows", async () => {
    const ctx = await setupUsers();
    const legacyStorage = await storeBlob(ctx.t);
    const legacyId = await insertFile(ctx, {
      storageId: legacyStorage,
      uploadedBy: ctx.makerId,
      status: "claimed",
      claimedByType: "chatMessage",
      claimedById: "m1",
    });
    expect(await releaseFiles(ctx, [legacyId], "chatMessage", "other")).toBe(0);
    expect(
      await releaseFiles(ctx, [legacyId, legacyId], "chatMessage", "m1"),
    ).toBe(1);
    await expectPending(ctx, legacyId);
    expect(await getClaims(ctx, legacyId)).toHaveLength(0);
    expect(await blobExists(ctx.t, legacyStorage)).toBe(true);

    const shared = await storeBlob(ctx.t);
    const fileA = await insertFile(ctx, {
      storageId: shared,
      uploadedBy: ctx.makerId,
      status: "claimed",
      claimedByType: "booking",
      claimedById: "b1",
    });
    const fileB = await insertFile(ctx, {
      storageId: shared,
      uploadedBy: ctx.makerId,
      status: "claimed",
      claimedByType: "booking",
      claimedById: "b2",
    });
    await insertClaim(ctx, fileA, "booking", "b1");
    const releaseStorage = (
      storageIds: Id<"_storage">[],
      claimedById: string,
    ) =>
      ctx.t.run((c) =>
        releaseGatewayFileClaimsByStorageIds(c, {
          storageIds,
          claimedByType: "booking",
          claimedById,
        }),
      );
    expect(await releaseStorage([shared, shared], "b1")).toBe(1);
    expect(await getClaims(ctx, fileA)).toHaveLength(0);
    expect(await getFile(ctx.t, fileA)).toMatchObject({ status: "pending" });
    expect(await getFile(ctx.t, fileB)).toMatchObject({
      status: "claimed",
      claimedByType: "booking",
      claimedById: "b2",
    });
    expect(await releaseStorage([shared], "b2")).toBe(1);
    expect(await getFile(ctx.t, fileB)).toMatchObject({ status: "pending" });
    expect(await blobExists(ctx.t, shared)).toBe(true);
  });

  test("releaseFileClaimsForEntity releases every claim held by one entity and leaves other claims intact", async () => {
    const ctx = await setupUsers();
    const seed = async (claimedById: string) => {
      const fileId = await insertFile(ctx, {
        storageId: await storeBlob(ctx.t),
        uploadedBy: ctx.makerId,
        status: "claimed",
        claimedByType: "entity",
        claimedById,
      });
      await insertClaim(ctx, fileId, "entity", claimedById);
      return fileId;
    };
    const [fileA, fileB, otherFile] = await Promise.all([
      seed("e1"),
      seed("e1"),
      seed("e2"),
    ]);
    const releaseEntity = () =>
      ctx.t.run((c) =>
        releaseFileClaimsForEntity(c, {
          claimedByType: "entity",
          claimedById: "e1",
        }),
      );

    expect(await releaseEntity()).toBe(2);
    for (const fileId of [fileA, fileB]) {
      expect(await getClaims(ctx, fileId)).toHaveLength(0);
      expect(await getFile(ctx.t, fileId)).toMatchObject({ status: "pending" });
    }
    expect(await getClaims(ctx, otherFile)).toHaveLength(1);
    expect(await getFile(ctx.t, otherFile)).toMatchObject({
      status: "claimed",
      claimedById: "e2",
    });
    expect(await releaseEntity()).toBe(0);
  });

  test("reconcileFileClaims adopts legacy claims, prunes orphan/dead/invalid/duplicate rows, and repairs projections idempotently", async () => {
    const ctx = await setupUsers();
    const mkFile = async (opts: {
      status?: Doc<"fileRecords">["status"];
      moderationStatus?: Doc<"fileRecords">["moderationStatus"];
      claimedByType?: string;
      claimedById?: string;
      claims?: Array<[string, string, number?]>;
    }) => {
      const { claims, ...fileOpts } = opts;
      const fileId = await insertFile(ctx, {
        storageId: await storeBlob(ctx.t),
        uploadedBy: ctx.makerId,
        ...fileOpts,
      });
      for (const [type, id, createdAt] of claims ?? []) {
        await insertClaim(ctx, fileId, type, id, createdAt);
      }
      return fileId;
    };

    const legacyFile = await mkFile({
      status: "claimed",
      claimedByType: "legacy",
      claimedById: "l1",
    });
    const dupFile = await mkFile({
      status: "claimed",
      claimedByType: "entity",
      claimedById: "a",
      claims: [
        ["entity", "a", 100],
        ["entity", "a", 200],
      ],
    });
    const deadFile = await mkFile({
      status: "claimed",
      claimedByType: "entity",
      claimedById: "dead",
      claims: [["entity", "dead"]],
    });
    const orphanFile = await mkFile({ claims: [["entity", "orphan"]] });
    await ctx.t.run((c) => c.db.delete("fileRecords", orphanFile));
    const flaggedFile = await mkFile({
      status: "flagged",
      moderationStatus: "flagged",
      claimedByType: "entity",
      claimedById: "flagged",
      claims: [["entity", "flagged"]],
    });
    const pendingFile = await mkFile({
      status: "pending",
      claims: [["entity", "live-pending"]],
    });

    const runReconcile = () =>
      ctx.t.run((c) =>
        reconcileFileClaims(c, {
          isEntityAlive: (claim) => claim.claimedById !== "dead",
        }),
      );
    expect(await runReconcile()).toEqual({
      adopted: 1,
      removedOrphaned: 1,
      removedDeadEntities: 1,
      removedInvalid: 1,
      deduped: 1,
      recordsUpdated: 2,
    });
    expect(await getClaims(ctx, legacyFile)).toHaveLength(1);
    expect((await getClaims(ctx, legacyFile))[0]).toMatchObject({
      claimedByType: "legacy",
      claimedById: "l1",
    });
    expect(await getFile(ctx.t, legacyFile)).toMatchObject({
      status: "claimed",
      claimedByType: "legacy",
      claimedById: "l1",
    });
    const deduped = await getClaims(ctx, dupFile);
    expect(deduped).toHaveLength(1);
    expect(deduped[0]?.createdAt).toBe(100);
    expect(await getClaims(ctx, deadFile)).toHaveLength(0);
    await expectPending(ctx, deadFile);
    expect(await getClaims(ctx, orphanFile)).toHaveLength(0);
    expect(await getClaims(ctx, flaggedFile)).toHaveLength(0);
    expect(await getFile(ctx.t, flaggedFile)).toMatchObject({
      status: "flagged",
    });
    expect(await getClaims(ctx, pendingFile)).toHaveLength(1);
    expect(await getFile(ctx.t, pendingFile)).toMatchObject({
      status: "claimed",
      claimedByType: "entity",
      claimedById: "live-pending",
    });
    expect(await runReconcile()).toEqual({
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
      storageId: await storeBlob(ctx.t),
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
    expect(result).toMatchObject({
      adopted: 0,
      removedDeadEntities: 1,
      recordsUpdated: 1,
    });
    expect(await getClaims(ctx, fileId)).toHaveLength(0);
    expect(await getFile(ctx.t, fileId)).toMatchObject({ status: "pending" });
  });

  test("list helpers and resolveFileRef expose indexed claims and lifecycle status", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Claims Org List");
    const otherOrg = await insertOrg(ctx.t, "Claims Org Other");
    const storageId = await storeBlob(ctx.t);
    const fileId = await insertFile(ctx, {
      storageId,
      uploadedBy: ctx.makerId,
    });
    await claimFiles(ctx, [fileId], "catalogResource", "res-list", org);

    expect(
      await ctx.t.run((c) => listFileClaimsForFile(c, fileId)),
    ).toHaveLength(1);
    expect(
      (
        await ctx.t.run((c) =>
          listFileClaimsForEntity(c, {
            claimedByType: "catalogResource",
            claimedById: "res-list",
          }),
        )
      ).map((r) => r.fileId),
    ).toEqual([fileId]);
    expect(
      (
        await ctx.t.run((c) =>
          listFileClaimsForOrganization(c, { organizationId: org }),
        )
      ).map((r) => r.fileId),
    ).toEqual([fileId]);
    expect(
      await ctx.t.run((c) =>
        listFileClaimsForOrganization(c, { organizationId: otherOrg }),
      ),
    ).toHaveLength(0);
    expect(await ctx.t.run((c) => resolveFileRef(c, fileId))).toMatchObject({
      fileId,
      storageId,
      url: expect.any(String),
      status: "claimed",
      moderationStatus: "clean",
    });
  });

  test("files inbox projection preserves scan caps, recent truncation, and privacy-safe DTO fields", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Files Inbox Projection Org");
    const uploader = await createExtraUser(
      ctx,
      "files-inbox-uploader",
      "Files Inbox Uploader",
      "files-inbox-uploader@example.test",
    );
    const addFlagged = async (i: number) =>
      insertFile(ctx, {
        storageId: await storeBlob(ctx.t),
        uploadedBy: uploader.id,
        organizationId: org,
        originalName: `flagged-${i}.png`,
        status: "flagged",
        moderationStatus: "flagged",
      });
    await addFlagged(0);
    await addFlagged(1);
    const getProj = () =>
      ctx.t.run((c) =>
        getStaffInboxFilesAttentionProjection(c, {
          organizationId: org,
          actorIsPlatformAdmin: false,
          scanLimit: 2,
          recentLimit: 1,
        }),
      );
    const projection = await getProj();
    expect(projection).toMatchObject({
      flaggedCount: 2,
      countsCapped: false,
      truncated: true,
    });
    expect(projection.flagged).toHaveLength(1);
    expect(projection.flagged[0]).toEqual({
      fileId: expect.any(String),
      originalName: expect.stringMatching(/^flagged-/),
      mimeType: "image/png",
      uploadedByName: "Files Inbox Uploader",
      createdAt: expect.any(Number),
    });
    expect(projection.flagged[0]).not.toHaveProperty("storageId");

    await addFlagged(2);
    expect(await getProj()).toMatchObject({
      countsCapped: true,
      truncated: true,
    });
  });

  test("admin visibility resolves untagged uploads via identity default-org semantics and suspension state", async () => {
    const ctx = await setupUsers();
    const orgDefault = await insertOrg(ctx.t, "Files Default Org");
    const orgOther = await insertOrg(ctx.t, "Files Other Org");
    const orgArchived = await insertOrg(ctx.t, "Files Archived Org");
    await ctx.t.run((c) =>
      c.db.patch("organizations", orgArchived, { status: "archived" }),
    );
    const uploader = await createExtraUser(
      ctx,
      "files-vis-uploader",
      "Files Vis Uploader",
      "files-vis-uploader@example.test",
    );
    await addMember(ctx, orgArchived, uploader.id);
    await addMember(ctx, orgDefault, uploader.id);
    await addMember(ctx, orgOther, uploader.id);
    const suspended = await createExtraUser(
      ctx,
      "files-vis-suspended",
      "Suspended",
      "files-vis-suspended@example.test",
      {
        accountStatus: "suspended",
        banExpiresAt: Date.now() + 60_000,
      },
    );
    await addMember(ctx, orgDefault, suspended.id);
    const expired = await createExtraUser(
      ctx,
      "files-vis-expired",
      "Expired",
      "files-vis-expired@example.test",
      {
        accountStatus: "suspended",
        banExpiresAt: Date.now() - 60_000,
      },
    );
    await addMember(ctx, orgDefault, expired.id);

    const load = async (
      uploadedBy: Id<"userProfile">,
      originalName: string,
      organizationId?: Id<"organizations">,
    ) => {
      const id = await insertFile(ctx, {
        storageId: await storeBlob(ctx.t),
        uploadedBy,
        organizationId,
        originalName,
        moderationStatus: "pending",
      });
      const rec = await getFile(ctx.t, id);
      if (!rec) throw new Error("missing file fixture");
      return rec;
    };
    const [untagged, tagged, suspendedFile, expiredFile] = await Promise.all([
      load(uploader.id, "u.png"),
      load(uploader.id, "t.png", orgOther),
      load(suspended.id, "s.png"),
      load(expired.id, "e.png"),
    ]);

    for (const [
      label,
      organizationId,
      actorIsPlatformAdmin,
      record,
      expected,
    ] of [
      ["defaultStaff", orgDefault, false, untagged, true],
      ["otherStaff", orgOther, false, untagged, false],
      ["platformAdmin", orgOther, true, untagged, false],
      ["taggedOwn", orgOther, false, tagged, true],
      ["taggedOther", orgDefault, false, tagged, false],
      ["suspendedStaff", orgDefault, false, suspendedFile, false],
      ["suspendedAdmin", orgDefault, true, suspendedFile, false],
      ["expiredBanStaff", orgDefault, false, expiredFile, true],
    ] as const) {
      expect(
        await ctx.t.run((c) =>
          canStaffSeeRecord(c, {
            organizationId,
            actorIsPlatformAdmin,
            record,
          }),
        ),
        label,
      ).toBe(expected);
    }
  });

  test("profileHelpers storage lookups enforce flagged and eligibility gates", async () => {
    const ctx = await setupUsers();
    const missing = await storeBlob(ctx.t);
    const seed = async (
      moderationStatus: Doc<"fileRecords">["moderationStatus"],
      status?: Doc<"fileRecords">["status"],
    ) => {
      const storageId = await storeBlob(ctx.t);
      await insertFile(ctx, {
        storageId,
        uploadedBy: ctx.makerId,
        moderationStatus,
        ...(status ? { status } : {}),
      });
      return storageId;
    };
    const [clean, pending, flaggedMod, flaggedStatus, skipped] =
      await Promise.all([
        seed("clean"),
        seed("pending"),
        seed("flagged"),
        seed("clean", "flagged"),
        seed("skipped"),
      ]);

    for (const [id, expected] of [
      [missing, false],
      [clean, false],
      [flaggedMod, true],
      [flaggedStatus, true],
    ] as const) {
      expect(await ctx.t.run((c) => isStorageFlagged(c, id))).toBe(expected);
    }
    for (const id of [undefined, missing, pending, flaggedStatus]) {
      expect(await ctx.t.run((c) => getSafeProfilePicUrl(c, id))).toBeNull();
    }
    expect(await ctx.t.run((c) => getSafeProfilePicUrl(c, clean))).toEqual(
      expect.any(String),
    );
    await withEnv({ ALLOW_UNMODERATED_FILES: "true" }, async () => {
      expect(await ctx.t.run((c) => getSafeProfilePicUrl(c, skipped))).toEqual(
        expect.any(String),
      );
    });
    expect(
      await ctx.t.run(
        async (c) => (await getFileRecordByStorageId(c, clean))?._id,
      ),
    ).toEqual(expect.any(String));
  });

  test("stateful fileClaims refcount, legacy projection, getFileStatuses DTO, and sole-owner blob safety hold across random claim/release/flag interleavings", async () => {
    type FileOp =
      | { kind: "claim"; fileIdx: number; entityIdx: number }
      | { kind: "release"; fileIdx: number; entityIdx: number }
      | { kind: "flag"; fileIdx: number };

    const opArb: fc.Arbitrary<FileOp> = fc.oneof(
      fc.record({
        kind: fc.constant("claim" as const),
        fileIdx: fc.integer({ min: 0, max: 2 }),
        entityIdx: fc.integer({ min: 0, max: 2 }),
      }),
      fc.record({
        kind: fc.constant("release" as const),
        fileIdx: fc.integer({ min: 0, max: 2 }),
        entityIdx: fc.integer({ min: 0, max: 2 }),
      }),
      fc.record({
        kind: fc.constant("flag" as const),
        fileIdx: fc.integer({ min: 0, max: 2 }),
      }),
    );

    let soleOwnerDeletions = 0;
    let sharedBlobPreserved = 0;

    await fc.assert(
      fc.asyncProperty(
        fc.array(opArb, { minLength: 8, maxLength: 16 }),
        async (ops) => {
          const ctx = await setupUsers();
          const org = await insertOrg(ctx.t, "Stateful Claims Org");
          await addMember(ctx, org, ctx.makerId, "owner");
          const sharedStorageId = await storeBlob(ctx.t);
          const soleStorageId = await storeBlob(ctx.t);
          const fileIds = await Promise.all([
            insertFile(ctx, {
              storageId: sharedStorageId,
              uploadedBy: ctx.makerId,
              organizationId: org,
              originalName: "shared-a.png",
              moderationStatus: "clean",
            }),
            insertFile(ctx, {
              storageId: sharedStorageId,
              uploadedBy: ctx.makerId,
              organizationId: org,
              originalName: "shared-b.png",
              moderationStatus: "clean",
            }),
            insertFile(ctx, {
              storageId: soleStorageId,
              uploadedBy: ctx.makerId,
              organizationId: org,
              originalName: "sole.png",
              moderationStatus: "clean",
            }),
          ]);
          const entities = ["ent-0", "ent-1", "ent-2"];

          const assertInvariants = async (where: string) => {
            const statuses = await ctx.tMaker.query(
              api.filesGateway.files.getFileStatuses,
              { fileIds },
            );
            expect(statuses, `${where}: all status rows`).toHaveLength(
              fileIds.length,
            );
            const records = await Promise.all(
              fileIds.map(async (id) => {
                const rec = await getFile(ctx.t, id);
                if (!rec) throw new Error(`${where}: missing file ${id}`);
                return rec;
              }),
            );
            const byStorage = new Map<
              Id<"_storage">,
              Array<Doc<"fileRecords">>
            >();
            for (const rec of records) {
              byStorage.set(rec.storageId, [
                ...(byStorage.get(rec.storageId) ?? []),
                rec,
              ]);
            }
            for (const rec of records) {
              const siblings = byStorage.get(rec.storageId) ?? [rec];
              const siblingsEligible = siblings.every(
                (s) => s.status !== "flagged" && s.moderationStatus === "clean",
              );
              expect(
                statuses.find((s) => s.fileId === rec._id),
                `${where}: status DTO`,
              ).toMatchObject({
                fileId: rec._id,
                status: rec.status,
                moderationStatus: rec.moderationStatus,
                eligible:
                  rec.status !== "flagged" &&
                  rec.moderationStatus === "clean" &&
                  siblingsEligible,
              });
              const claims = (await getClaims(ctx, rec._id)).sort(
                (a, b) =>
                  a._creationTime - b._creationTime ||
                  (a._id < b._id ? -1 : a._id > b._id ? 1 : 0),
              );
              const unique = new Set(
                claims.map((c) => `${c.claimedByType}\0${c.claimedById}`),
              );
              expect(unique.size, `${where}: unique claim holders`).toBe(
                claims.length,
              );
              if (rec.status !== "flagged") {
                expect(
                  rec.status === "claimed",
                  `${where}: claimed iff >= 1 claim`,
                ).toBe(claims.length >= 1);
                expect(rec.claimedByType).toBe(claims[0]?.claimedByType);
                expect(rec.claimedById).toBe(claims[0]?.claimedById);
              }
            }
            for (const [storageId, group] of byStorage) {
              const url = await ctx.t.run((c) => c.storage.getUrl(storageId));
              if (url === null) {
                for (const rec of group) {
                  expect(
                    rec.status === "flagged" &&
                      rec.moderationStatus === "flagged",
                    `${where}: missing blob only when all siblings flagged`,
                  ).toBe(true);
                }
                if (group.length === 1) soleOwnerDeletions++;
              } else if (
                group.length > 1 &&
                group.some((r) => r.status === "flagged") &&
                group.some((r) => r.status !== "flagged")
              ) {
                sharedBlobPreserved++;
              }
            }
          };

          for (const [step, op] of ops.entries()) {
            const fileId = fileIds[op.fileIdx];
            if (!fileId) continue;
            const rec = await getFile(ctx.t, fileId);
            if (op.kind === "claim") {
              const entityId = entities[op.entityIdx];
              if (entityId && rec && rec.status !== "flagged") {
                try {
                  await claimFiles(
                    ctx,
                    [fileId],
                    "catalogResource",
                    entityId,
                    org,
                  );
                } catch (err) {
                  expect(String(err)).toMatch(/already been claimed/i);
                }
              }
            } else if (op.kind === "release") {
              const entityId = entities[op.entityIdx];
              if (entityId)
                await releaseFiles(ctx, [fileId], "catalogResource", entityId);
            } else if (rec && rec.status !== "flagged") {
              await ctx.t.run(async (c) => {
                await setFileModeration(c, { fileId, status: "pending" });
                await setFileModeration(c, {
                  fileId,
                  status: "flagged",
                  categories: "violence",
                });
              });
            }
            await assertInvariants(`step#${step}:${op.kind}`);
          }
        },
      ),
      { seed: 20261225, numRuns: 15 },
    );

    expect(soleOwnerDeletions).toBeGreaterThan(0);
    expect(sharedBlobPreserved).toBeGreaterThan(0);
  });
});
