import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { MAX_FILE_SIZE_BYTES } from "../convex/constants";
import { enqueueFileModerationTask } from "../convex/content/service";
import {
  claimGatewayFileIds,
  releaseGatewayFileClaims,
  releaseGatewayFileClaimsByStorageIds,
} from "../convex/filesGateway/claims";
import {
  resolveUploadMetadata,
  validateUploadMetadata,
} from "../convex/filesGateway/files";
import {
  getEligibleStorageUrl,
  resolveFileRefForStorageId,
} from "../convex/filesGateway/service";
import {
  addMember,
  auditActions,
  blobExists,
  createOrg,
  getFile,
  type InsertFileArgs,
  insertFile,
  moderationResponse,
  storeBlob,
} from "./fixtures";
import { flushScheduledFunctions, setupUsers } from "./helper";
import { runModerationAttempt, runModerationTask } from "./moderationHelper";
import { withEnv } from "./testEnv";

const openaiMock = vi.hoisted(() => ({ create: vi.fn() }));

vi.mock("openai", () => ({
  default: class MockOpenAI {
    moderations = { create: openaiMock.create };
  },
}));

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00,
]);

const insertReviewFile = (ctx: Ctx, args: InsertFileArgs) =>
  insertFile(ctx, {
    originalName: "review-file.png",
    moderationStatus: "pending",
    ...args,
  });

const startFileModeration = async (
  ctx: Ctx,
  fileId: Id<"fileRecords">,
): Promise<Id<"moderationTasks">> => {
  const record = await getFile(ctx.t, fileId);
  if (!record) throw new Error("missing file record");
  return await ctx.t.run((c) =>
    enqueueFileModerationTask(c, {
      fileId,
      ...(record.organizationId !== undefined
        ? { organizationId: record.organizationId }
        : {}),
    }),
  );
};
const moderateFile = async (ctx: Ctx, fileId: Id<"fileRecords">) => {
  const record = await getFile(ctx.t, fileId);
  if (!record) throw new Error("missing file record");
  const taskId =
    record.moderationTaskId ?? (await startFileModeration(ctx, fileId));
  return await withEnv({ OPENAI_API_KEY: "test-key" }, () =>
    runModerationTask(ctx, taskId),
  );
};

const expectNoRecordsForStorage = async (ctx: Ctx, storageId: Id<"_storage">) =>
  expect(
    await ctx.t.run((c) =>
      c.db
        .query("fileRecords")
        .withIndex("by_storage", (q) => q.eq("storageId", storageId))
        .collect(),
    ),
  ).toEqual([]);

const lastModerationInput = () =>
  openaiMock.create.mock.calls[0]?.[0] as {
    model: string;
    input: Array<{ type: string; text?: string }>;
  };

describe("files gateway trackUpload hardening", () => {
  beforeEach(() => {
    openaiMock.create.mockReset();
  });

  test("resolveUploadMetadata fails closed on generic getMetadata errors, only falls back for convex-test unsupported syscall", async () => {
    const storageId = "storage-id" as Id<"_storage">;
    type ResolveCtx = Parameters<typeof resolveUploadMetadata>[0];
    const mockCtx = (
      getMetadata: () => Promise<unknown>,
      getSystem: () => Promise<unknown>,
    ) =>
      ({
        storage: { getMetadata },
        db: { system: { get: getSystem } },
      }) as unknown as ResolveCtx;

    await expect(
      resolveUploadMetadata(
        mockCtx(
          async () => {
            throw new Error("storage backend exploded");
          },
          async () => {
            throw new Error("must not fall back to system table");
          },
        ),
        storageId,
      ),
    ).rejects.toThrow(/Unable to verify uploaded file metadata/);

    await expect(
      resolveUploadMetadata(
        mockCtx(
          async () => null,
          async () => null,
        ),
        storageId,
      ),
    ).resolves.toBeNull();

    await expect(
      resolveUploadMetadata(
        mockCtx(
          async () => {
            throw new Error(
              '`convexTest` does not support async syscall: "1.0/storageGetMetadata"',
            );
          },
          async () => ({ size: 12, contentType: "image/svg+xml" }),
        ),
        storageId,
      ),
    ).resolves.toEqual({ size: 12, contentType: "image/svg+xml" });
  });

  test("validateUploadMetadata enforces size boundaries, contentType presence and allowlist", () => {
    expect(
      validateUploadMetadata({
        size: MAX_FILE_SIZE_BYTES,
        contentType: "IMAGE/PNG; charset=binary",
      }),
    ).toEqual({ size: MAX_FILE_SIZE_BYTES, mimeType: "image/png" });
    expect(() =>
      validateUploadMetadata({
        size: MAX_FILE_SIZE_BYTES + 1,
        contentType: "image/png",
      }),
    ).toThrow(/100 MB/);
    for (const size of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() =>
        validateUploadMetadata({ size, contentType: "image/png" }),
      ).toThrow(/size is invalid/i);
    }
    for (const contentType of [null, "   "]) {
      expect(() => validateUploadMetadata({ size: 10, contentType })).toThrow(
        /content type could not be verified/i,
      );
    }
    expect(() =>
      validateUploadMetadata({
        size: 10,
        contentType: "application/x-msdownload",
      }),
    ).toThrow(/File type not allowed: application\/x-msdownload/);
  });

  test("trackUpload rejects null server contentType even when client type is allowed", async () => {
    const ctx = await setupUsers();
    const storageId = await storeBlob(ctx, "abc");
    await expect(
      ctx.tMaker.action(api.filesGateway.files.trackUpload, {
        originalName: "missing-type.png",
        upload: storageId,
        size: 3,
        type: "image/png",
      }),
    ).rejects.toThrow(/content type could not be verified/i);
    expect(await ctx.t.run((c) => c.db.query("fileRecords").collect())).toEqual(
      [],
    );
  });

  test("trackUpload rejects disallowed authoritative server type without tracking it", async () => {
    const ctx = await setupUsers();
    const storageId = await storeBlob(
      ctx,
      "MZ fake executable",
      "application/x-msdownload",
    );
    await expect(
      ctx.tMaker.action(api.filesGateway.files.trackUpload, {
        originalName: "disguised.png",
        upload: storageId,
        size: 18,
        type: "image/png",
      }),
    ).rejects.toThrow(/File type not allowed: application\/x-msdownload/);
    expect(await ctx.t.run((c) => c.db.query("fileRecords").collect())).toEqual(
      [],
    );
  });

  test("trackUpload enforces exact max size boundary from server metadata and rejects +1", async () => {
    const ctx = await setupUsers();
    const patchSize = (storageId: Id<"_storage">, size: number) =>
      ctx.t.run((c) =>
        (
          c.db as unknown as {
            patch: (
              t: string,
              id: string,
              v: Record<string, unknown>,
            ) => Promise<void>;
          }
        ).patch("_storage", storageId, { size }),
      );

    const allowedStorage = await storeBlob(ctx, "ok", "image/png");
    await patchSize(allowedStorage, MAX_FILE_SIZE_BYTES);
    const tracked = await ctx.tMaker.action(
      api.filesGateway.files.trackUpload,
      {
        originalName: "max.png",
        upload: allowedStorage,
      },
    );
    expect(tracked.fileId).toBeTruthy();
    expect((await getFile(ctx, tracked.fileId))?.mimeType).toBe("image/png");

    const tooLargeStorage = await storeBlob(ctx, "no", "image/png");
    await patchSize(tooLargeStorage, MAX_FILE_SIZE_BYTES + 1);
    await expect(
      ctx.tMaker.action(api.filesGateway.files.trackUpload, {
        originalName: "too-large.png",
        upload: tooLargeStorage,
      }),
    ).rejects.toThrow(/100 MB/);
    await expectNoRecordsForStorage(ctx, tooLargeStorage);
  });

  test("trackUpload rejects overlong/control filenames and invalid type/size hints", async () => {
    const ctx = await setupUsers();
    const cases: Array<[string, number, string, RegExp]> = [
      [`${"a".repeat(256)}.png`, 3, "image/png", /at most 255/],
      ["bad\u0000name.png", 3, "image/png", /control characters/],
      ["bad\r\nname.png", 3, "image/png", /control characters/],
      ["   ", 3, "image/png", /non-empty/],
      ["ok.png", 3, "image/".repeat(100), /type must be at most 255/],
      ["ok.png", 3, "image/png\n", /type must not contain control characters/],
      ["ok.png", 0, "image/png", /positive safe integer/],
      ["ok.png", MAX_FILE_SIZE_BYTES + 1, "image/png", /100 MB/],
    ];
    for (const [originalName, size, type, expected] of cases) {
      const upload = await storeBlob(ctx, "abc", "image/png");
      await expect(
        ctx.tMaker.action(api.filesGateway.files.trackUpload, {
          originalName,
          upload,
          size,
          type,
        }),
      ).rejects.toThrow(expected);
      await expectNoRecordsForStorage(ctx, upload);
    }

    const boundaryStorage = await storeBlob(ctx, "abc", "image/png");
    const boundaryName = "b".repeat(255);
    const boundary = await ctx.tMaker.action(
      api.filesGateway.files.trackUpload,
      {
        originalName: boundaryName,
        upload: boundaryStorage,
        size: 3,
        type: "image/png",
      },
    );
    expect((await getFile(ctx, boundary.fileId))?.originalName).toBe(
      boundaryName,
    );
  });

  test("trackUpload tags uploads with resolved actor org and leaves org-less users untagged", async () => {
    const ctx = await setupUsers();
    const orgA = await createOrg(ctx, "Tagging Org A");
    const orgB = await createOrg(ctx, "Tagging Org B");
    await addMember(ctx, orgA, ctx.harleyId, "member");
    await addMember(ctx, orgB, ctx.harleyId, "staff");

    const checkTag = async (
      actor: Ctx["tHarley"],
      name: string,
      expectedOrg: Id<"organizations"> | undefined,
      organizationId?: Id<"organizations">,
    ) => {
      const upload = await storeBlob(ctx, name, "image/png");
      const res = await actor.action(api.filesGateway.files.trackUpload, {
        ...(organizationId ? { organizationId } : {}),
        originalName: name,
        upload,
        size: 1,
        type: "image/png",
      });
      expect((await getFile(ctx, res.fileId))?.organizationId).toBe(
        expectedOrg,
      );
    };

    await checkTag(ctx.tHarley, "default.png", orgA);
    await checkTag(ctx.tHarley, "explicit.png", orgB, orgB);
    await checkTag(ctx.tAera, "untagged.png", undefined);
  });
});

describe("files gateway moderation action", () => {
  beforeEach(() => {
    openaiMock.create.mockReset();
  });

  test("moderates full bounded SVG text content (padded past 4 KiB, uppercase) and writes terminal audit", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "SVG Moderation Org");
    const content = `${" ".repeat(5000)}<SVG xmlns="http://www.w3.org/2000/svg"><text>SAFE SVG MARKER</text></SVG>`;
    const storageId = await storeBlob(ctx, content, "image/svg+xml");
    const fileId = await insertReviewFile(ctx, {
      storageId,
      uploadedBy: ctx.makerId,
      organizationId: org,
      originalName: "padded.svg",
      mimeType: "image/svg+xml",
    });
    openaiMock.create.mockResolvedValue(
      moderationResponse([
        { flagged: false },
        { flagged: false, categories: { violence: false } },
      ]),
    );

    await moderateFile(ctx, fileId);

    expect(openaiMock.create).toHaveBeenCalledTimes(1);
    const request = lastModerationInput();
    expect(request.model).toBe("omni-moderation-latest");
    expect(request.input).toHaveLength(2);
    expect(request.input[0]).toMatchObject({
      type: "text",
      text: "padded.svg",
    });
    expect(request.input[1]).toMatchObject({ type: "text", text: content });
    expect(request.input[1]?.text).toContain("SAFE SVG MARKER");
    expect(request.input[1]?.text?.length).toBe(content.length);

    const record = await getFile(ctx, fileId);
    expect(record).toMatchObject({
      moderationStatus: "clean",
      mimeType: "image/svg+xml",
    });
    expect(record?.moderatedAt).toBeTypeOf("number");
    const audits = await auditActions(ctx, org);
    expect(
      audits.find(
        (r) => r.action === "files.moderationClean" && r.targetId === fileId,
      ),
    ).toBeDefined();
  });

  test("SVG disguised as image/png is sniffed and moderated as SVG text, never image/clean", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Disguised SVG Org");
    const content =
      '<svg xmlns="http://www.w3.org/2000/svg"><text>policy bypass</text></svg>';
    const storageId = await storeBlob(ctx, content, "image/png");
    const fileId = await insertReviewFile(ctx, {
      storageId,
      uploadedBy: ctx.makerId,
      organizationId: org,
      originalName: "photo.png",
      mimeType: "image/png",
    });
    openaiMock.create.mockResolvedValue(
      moderationResponse([
        { flagged: false },
        { flagged: true, categories: { violence: true } },
      ]),
    );

    await moderateFile(ctx, fileId);

    const request = lastModerationInput();
    expect(request.input).toHaveLength(2);
    expect(request.input[1]).toMatchObject({ type: "text", text: content });
    expect(await getFile(ctx, fileId)).toMatchObject({
      status: "flagged",
      moderationStatus: "flagged",
      moderationCategories: "violent content",
      mimeType: "image/svg+xml",
    });
    expect(await blobExists(ctx, storageId)).toBe(false);
  });

  test("declared text/* content is sampled as text rather than filename-only", async () => {
    const ctx = await setupUsers();
    const content = "legacy text upload content";
    const storageId = await storeBlob(ctx, content, "text/plain");
    const fileId = await insertReviewFile(ctx, {
      storageId,
      uploadedBy: ctx.makerId,
      originalName: "notes.txt",
      mimeType: "text/plain",
    });
    openaiMock.create.mockResolvedValue(
      moderationResponse([{ flagged: false }, { flagged: false }]),
    );

    await moderateFile(ctx, fileId);

    const request = lastModerationInput();
    expect(request.input).toHaveLength(2);
    expect(request.input[1]?.text).toBe(content);
    expect(await getFile(ctx, fileId)).toMatchObject({
      moderationStatus: "clean",
      mimeType: "text/plain",
    });
  });

  test("declared SVG is never downgraded to filename-only; flagged verdict deletes blob and audits without content", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "SVG Flag Org");
    const content = "declared svg payload with bad words";
    const storageId = await storeBlob(ctx, content, "image/svg+xml");
    const fileId = await insertReviewFile(ctx, {
      storageId,
      uploadedBy: ctx.makerId,
      organizationId: org,
      originalName: "declared.svg",
      mimeType: "image/svg+xml",
    });
    openaiMock.create.mockResolvedValue(
      moderationResponse([
        { flagged: false },
        { flagged: true, categories: { violence: true, hate: false } },
      ]),
    );

    await moderateFile(ctx, fileId);

    const request = lastModerationInput();
    expect(request.input).toHaveLength(2);
    expect(request.input[1]?.text).toBe(content);

    expect(await getFile(ctx, fileId)).toMatchObject({
      status: "flagged",
      moderationStatus: "flagged",
      moderationCategories: "violent content",
    });
    expect(await blobExists(ctx, storageId)).toBe(false);
    const flagAudit = (await auditActions(ctx, org)).find(
      (r) => r.action === "files.moderationFlagged" && r.targetId === fileId,
    );
    expect(flagAudit?.details).toContain("blobDeleted=true");
    expect(flagAudit?.details).not.toContain(content);
    expect(flagAudit?.details).not.toContain("declared.svg");
  });

  test("fails closed on oversized text samples and MIME mismatch without calling the provider", async () => {
    const ctx = await setupUsers();
    const oversizedStorage = await storeBlob(
      ctx,
      `<svg>${"a".repeat(10_001)}</svg>`,
      "image/svg+xml",
    );
    const oversizedId = await insertReviewFile(ctx, {
      storageId: oversizedStorage,
      uploadedBy: ctx.makerId,
      originalName: "huge.svg",
      mimeType: "image/svg+xml",
    });
    const mismatchStorage = await storeBlob(
      ctx,
      "plain text as png",
      "image/png",
    );
    const mismatchId = await insertReviewFile(ctx, {
      storageId: mismatchStorage,
      uploadedBy: ctx.makerId,
      originalName: "fake.png",
      mimeType: "image/png",
    });

    await moderateFile(ctx, oversizedId);
    await moderateFile(ctx, mismatchId);

    expect(openaiMock.create).not.toHaveBeenCalled();
    expect(await getFile(ctx, oversizedId)).toMatchObject({
      moderationStatus: "failed",
      moderationCategories: "content-too-large",
    });
    expect(await blobExists(ctx, oversizedStorage)).toBe(true);
    const mismatch = await getFile(ctx, mismatchId);
    expect(mismatch).toMatchObject({
      moderationStatus: "failed",
      moderationCategories: "mime-mismatch",
      status: "pending",
    });
    expect(mismatch?.moderatedAt).toBeTypeOf("number");
  });

  test("failed/exhausted files stay ineligible and claims reject them explicitly", async () => {
    const ctx = await setupUsers();
    const storageId = await storeBlob(ctx, PNG_BYTES, "image/png");
    const fileId = await insertReviewFile(ctx, {
      storageId,
      uploadedBy: ctx.makerId,
      originalName: "image.png",
      mimeType: "image/png",
    });
    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId,
      status: "failed",
      categories: "moderation-unavailable",
    });
    expect(await getFile(ctx, fileId)).toMatchObject({
      moderationStatus: "failed",
    });
    await expect(
      ctx.tMaker.mutation(internal.filesGateway.files.claimFilesInternal, {
        storageIds: [storageId],
        claimedByType: "catalogResource",
        claimedById: "res-1",
        actorProfileId: ctx.makerId,
      }),
    ).rejects.toThrow(/moderation failed/);
    await expect(
      ctx.tMaker.query(api.filesGateway.files.getFileUrl, { fileId }),
    ).rejects.toThrow(/moderation incomplete/);
    expect(
      await ctx.tMaker.query(api.filesGateway.files.getFileStatuses, {
        fileIds: [fileId],
      }),
    ).toEqual([
      expect.objectContaining({
        fileId,
        moderationStatus: "failed",
        eligible: false,
      }),
    ]);
  });

  test("transient provider failures increment attempts and exhaustion marks failed with audit", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await withEnv({ OPENAI_API_KEY: "test-key" }, async () => {
      const ctx = await setupUsers();
      const org = await createOrg(ctx, "Retry Files Org");
      const storageId = await storeBlob(ctx, PNG_BYTES, "image/png");
      const fileId = await insertReviewFile(ctx, {
        storageId,
        uploadedBy: ctx.makerId,
        organizationId: org,
        originalName: "retry.png",
        mimeType: "image/png",
      });
      openaiMock.create.mockRejectedValue(
        Object.assign(new Error("provider busy"), { status: 503 }),
      );
      const taskId = await startFileModeration(ctx, fileId);
      for (const idx of [1, 2]) {
        const result = await runModerationAttempt(ctx, taskId);
        expect(result).toEqual({
          kind: "failed",
          error: "OpenAI moderation request failed with status 503",
        });
        expect(await getFile(ctx.t, fileId)).toMatchObject({
          moderationStatus: "pending",
        });
        expect(
          await ctx.t.query(
            internal.content.moderationQueue.getModerationTask,
            { taskId },
          ),
        ).toMatchObject({ status: "pending", attempts: idx });
      }
      await runModerationTask(ctx, taskId);
      const exhausted = await getFile(ctx.t, fileId);
      expect(exhausted).toMatchObject({
        moderationStatus: "failed",
        moderationCategories: "moderation-unavailable",
        status: "pending",
      });
      expect(exhausted?.moderatedAt).toBeTypeOf("number");
      expect(await blobExists(ctx, storageId)).toBe(true);
      expect(
        (await auditActions(ctx, org)).find(
          (r) => r.action === "files.moderationFailed" && r.targetId === fileId,
        ),
      ).toBeDefined();
    });
  });

  test("storage failures retry and partial/malformed provider responses never mark clean", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await withEnv({ OPENAI_API_KEY: "test-key" }, async () => {
      const ctx = await setupUsers();
      const missingStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
      await ctx.t.run((c) => c.storage.delete(missingStorage));
      const storageFailureId = await insertReviewFile(ctx, {
        storageId: missingStorage,
        uploadedBy: ctx.makerId,
        originalName: "missing.png",
        mimeType: "image/png",
      });
      const storageTaskId = await startFileModeration(ctx, storageFailureId);
      const storageResult = await runModerationAttempt(ctx, storageTaskId);
      expect(storageResult.kind).toBe("failed");
      expect(await getFile(ctx.t, storageFailureId)).toMatchObject({
        moderationStatus: "pending",
      });

      const makePng = async (name: string) =>
        insertReviewFile(ctx, {
          storageId: await storeBlob(ctx, PNG_BYTES, "image/png"),
          uploadedBy: ctx.makerId,
          originalName: name,
          mimeType: "image/png",
        });
      const emptyResponseId = await makePng("empty-response.png");
      const malformedResponseId = await makePng("malformed-response.png");

      openaiMock.create.mockResolvedValueOnce({ results: [] });
      await moderateFile(ctx, emptyResponseId);
      openaiMock.create.mockResolvedValueOnce({
        results: [
          { flagged: false, categories: {} },
          { flagged: "no", categories: {} },
        ],
      });
      await moderateFile(ctx, malformedResponseId);

      for (const id of [emptyResponseId, malformedResponseId]) {
        const rec = await getFile(ctx.t, id);
        expect(rec).toMatchObject({ moderationStatus: "failed" });
        expect(rec?.moderationStatus).not.toBe("clean");
      }
    });
  });

  test("purgeOrphanedFiles sweeps stale failed rows, deleting unclaimed blobs only", async () => {
    const ctx = await setupUsers();
    const unclaimedStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    const unclaimedFailed = await insertReviewFile(ctx, {
      storageId: unclaimedStorage,
      uploadedBy: ctx.makerId,
      originalName: "failed-unclaimed.png",
      moderationStatus: "failed",
    });
    const sharedStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    const claimedOwner = await insertReviewFile(ctx, {
      storageId: sharedStorage,
      uploadedBy: ctx.makerId,
      originalName: "claimed-owner.png",
      moderationStatus: "clean",
      status: "claimed",
      claimedByType: "catalogResource",
      claimedById: "live-resource",
    });
    const sharedFailed = await insertReviewFile(ctx, {
      storageId: sharedStorage,
      uploadedBy: ctx.makerId,
      originalName: "failed-shared.png",
      moderationStatus: "failed",
    });

    await new Promise((resolve) => setTimeout(resolve, 5));
    const purged = await ctx.t.mutation(
      internal.filesGateway.files.purgeOrphanedFiles,
      { graceMs: 0 },
    );
    expect(purged.purged).toBe(2);
    expect(await getFile(ctx, unclaimedFailed)).toBeNull();
    expect(await blobExists(ctx, unclaimedStorage)).toBe(false);
    expect(await getFile(ctx, sharedFailed)).toBeNull();
    expect(await blobExists(ctx, sharedStorage)).toBe(true);
    expect(await getFile(ctx, claimedOwner)).not.toBeNull();
  });
});

describe("files gateway storage URL eligibility sibling safety", () => {
  test("a clean record cannot leak a storage URL when a flagged or pending sibling shares the blob", async () => {
    const ctx = await setupUsers();
    const urlFor = (storageId: Id<"_storage">) =>
      ctx.t.run((c) => getEligibleStorageUrl(c, { storageId }));
    const refFor = (storageId: Id<"_storage">) =>
      ctx.t.run((c) => resolveFileRefForStorageId(c, storageId));

    const cleanStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    await insertReviewFile(ctx, {
      storageId: cleanStorage,
      uploadedBy: ctx.makerId,
      originalName: "clean.png",
      moderationStatus: "clean",
    });
    expect(await urlFor(cleanStorage)).toEqual(expect.any(String));

    await insertReviewFile(ctx, {
      storageId: cleanStorage,
      uploadedBy: ctx.makerId,
      originalName: "clean.png",
      status: "flagged",
      moderationStatus: "flagged",
    });
    expect(await urlFor(cleanStorage)).toBeNull();
    expect(await refFor(cleanStorage)).toBeNull();

    for (const badStatus of ["pending", "failed", "skipped"] as const) {
      const storageId = await storeBlob(ctx, PNG_BYTES, "image/png");
      await insertReviewFile(ctx, {
        storageId,
        uploadedBy: ctx.makerId,
        originalName: `clean-${badStatus}.png`,
        moderationStatus: "clean",
      });
      await insertReviewFile(ctx, {
        storageId,
        uploadedBy: ctx.makerId,
        originalName: `bad-${badStatus}.png`,
        moderationStatus: badStatus,
      });
      expect(await urlFor(storageId)).toBeNull();
      const ref = await refFor(storageId);
      expect(ref).not.toBeNull();
      expect(ref?.url).toBeNull();
    }

    // Overflow (>200 siblings) fails closed by returning null (never throwing).
    const overflowStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 201; i++) {
        await c.db.insert("fileRecords", {
          storageId: overflowStorage,
          uploadedBy: ctx.makerId,
          originalName: `copy-${i}.png`,
          mimeType: "image/png",
          status: "pending",
          moderationStatus: "clean",
        });
      }
    });
    expect(await urlFor(overflowStorage)).toBeNull();
    expect(await refFor(overflowStorage)).toBeNull();
  });
});

describe("files gateway claim release helpers", () => {
  test("releaseGatewayFileClaims releases matching claims idempotently and allows re-claim by another entity", async () => {
    const ctx = await setupUsers();
    const storageId = await storeBlob(ctx, PNG_BYTES, "image/png");
    const fileId = await insertReviewFile(ctx, {
      storageId,
      uploadedBy: ctx.makerId,
      originalName: "claim.png",
      moderationStatus: "clean",
    });
    const release = (
      fileIds: Id<"fileRecords">[],
      claimedByType: string,
      claimedById: string,
    ) =>
      ctx.t.run((c) =>
        releaseGatewayFileClaims(c, { fileIds, claimedByType, claimedById }),
      );

    await ctx.t.run((c) =>
      claimGatewayFileIds(c, {
        fileIds: [fileId],
        claimedByType: "catalogResource",
        claimedById: "res-1",
        actorProfileId: ctx.makerId,
      }),
    );
    expect(await getFile(ctx, fileId)).toMatchObject({
      status: "claimed",
      claimedByType: "catalogResource",
      claimedById: "res-1",
    });

    expect(await release([fileId], "catalogResource", "other-entity")).toBe(0);
    expect(await getFile(ctx, fileId)).toMatchObject({
      status: "claimed",
      claimedById: "res-1",
    });

    expect(await release([fileId, fileId], "catalogResource", "res-1")).toBe(1);
    const released = await getFile(ctx, fileId);
    expect(released).toMatchObject({ status: "pending" });
    expect(released?.claimedByType).toBeUndefined();
    expect(released?.claimedById).toBeUndefined();
    expect(await blobExists(ctx, storageId)).toBe(true);

    expect(await release([fileId], "catalogResource", "res-1")).toBe(0);

    await ctx.t.run((c) =>
      claimGatewayFileIds(c, {
        fileIds: [fileId],
        claimedByType: "booking",
        claimedById: "booking-2",
        actorProfileId: ctx.makerId,
      }),
    );
    expect(await getFile(ctx, fileId)).toMatchObject({
      status: "claimed",
      claimedByType: "booking",
      claimedById: "booking-2",
    });
    await flushScheduledFunctions(ctx.t);
  });

  test("releaseGatewayFileClaimsByStorageIds releases all matching records for deduped storage ids only", async () => {
    const ctx = await setupUsers();
    const storageId = await storeBlob(ctx, PNG_BYTES, "image/png");
    const fileA = await insertReviewFile(ctx, {
      storageId,
      uploadedBy: ctx.makerId,
      originalName: "a.png",
      moderationStatus: "clean",
      status: "claimed",
      claimedByType: "chatMessage",
      claimedById: "message-1",
    });
    const fileB = await insertReviewFile(ctx, {
      storageId,
      uploadedBy: ctx.makerId,
      originalName: "b.png",
      moderationStatus: "clean",
      status: "claimed",
      claimedByType: "chatMessage",
      claimedById: "message-2",
    });
    await ctx.t.run(async (c) => {
      await c.db.insert("fileClaims", {
        fileId: fileA,
        claimedByType: "chatMessage",
        claimedById: "message-1",
        createdAt: 1,
      });
      await c.db.insert("fileClaims", {
        fileId: fileB,
        claimedByType: "chatMessage",
        claimedById: "message-2",
        createdAt: 2,
      });
    });
    const releaseByStorage = (ids: Id<"_storage">[], claimedById: string) =>
      ctx.t.run((c) =>
        releaseGatewayFileClaimsByStorageIds(c, {
          storageIds: ids,
          claimedByType: "chatMessage",
          claimedById,
        }),
      );

    expect(await releaseByStorage([storageId, storageId], "message-1")).toBe(1);
    expect(await getFile(ctx, fileA)).toMatchObject({ status: "pending" });
    expect(await getFile(ctx, fileB)).toMatchObject({
      status: "claimed",
      claimedById: "message-2",
    });

    expect(await releaseByStorage([storageId], "message-2")).toBe(1);
    expect(await releaseByStorage([storageId], "message-2")).toBe(0);
    expect(await getFile(ctx, fileA)).toMatchObject({ status: "pending" });
    expect(await getFile(ctx, fileB)).toMatchObject({ status: "pending" });
    expect(await blobExists(ctx, storageId)).toBe(true);
  });
});

describe("files gateway cross-tenant platform-admin access", () => {
  test("platform.admin outside the record org cannot read URL or metadata despite privilege", async () => {
    const ctx = await setupUsers();
    const orgA = await createOrg(ctx, "Files Admin Org A");
    const orgB = await createOrg(ctx, "Files Admin Org B");
    const storageId = await storeBlob(ctx, PNG_BYTES, "image/png");
    const fileId = await insertReviewFile(ctx, {
      storageId,
      uploadedBy: ctx.harleyId,
      organizationId: orgB,
      originalName: "org-b-secret.png",
      moderationStatus: "clean",
    });
    const unauthorized = /Unauthorized: you do not have access to this file\./;

    await expect(
      ctx.tAera.query(api.filesGateway.files.getFileUrl, { fileId }),
    ).rejects.toThrow(unauthorized);
    expect(
      await ctx.tAera.query(api.filesGateway.files.getFileStatuses, {
        fileIds: [fileId],
      }),
    ).toEqual([]);

    await addMember(ctx, orgA, ctx.aeraId, "member");
    await expect(
      ctx.tAera.query(api.filesGateway.files.getFileUrl, { fileId }),
    ).rejects.toThrow(unauthorized);
    expect(
      await ctx.tAera.query(api.filesGateway.files.getFileStatuses, {
        fileIds: [fileId],
      }),
    ).toEqual([]);

    await addMember(ctx, orgB, ctx.aeraId, "member");
    await expect(
      ctx.tAera.query(api.filesGateway.files.getFileUrl, {
        organizationId: orgB,
        fileId,
      }),
    ).resolves.toEqual(expect.any(String));
    expect(
      await ctx.tAera.query(api.filesGateway.files.getFileStatuses, {
        organizationId: orgB,
        fileIds: [fileId],
      }),
    ).toEqual([
      expect.objectContaining({
        fileId,
        fileName: "org-b-secret.png",
        moderationStatus: "clean",
      }),
    ]);
  });
});

afterEach(() => {
  vi.useRealTimers();
});
