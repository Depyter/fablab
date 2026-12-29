import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { MAX_FILE_SIZE_BYTES } from "../convex/constants";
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
import { flushScheduledFunctions, setupUsers } from "./helper";

const openaiMock = vi.hoisted(() => ({
  create: vi.fn(),
}));

vi.mock("openai", () => ({
  default: class MockOpenAI {
    moderations = { create: openaiMock.create };
  },
}));

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

function restoreEnv(name: string, previous: string | undefined): void {
  if (previous === undefined) delete process.env[name];
  else process.env[name] = previous;
}

async function withOpenAiKey<T>(
  value: string | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = process.env.OPENAI_API_KEY;
  try {
    if (value === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = value;
    return await fn();
  } finally {
    restoreEnv("OPENAI_API_KEY", previous);
  }
}

async function storeBlob(
  ctx: Ctx,
  content: string | Uint8Array,
  type?: string,
): Promise<Id<"_storage">> {
  const part: BlobPart =
    typeof content === "string"
      ? content
      : (content.slice().buffer as ArrayBuffer);
  return await ctx.t.run((c) =>
    c.storage.store(
      new Blob([part], type !== undefined ? { type } : undefined),
    ),
  );
}

async function createOrg(
  ctx: Ctx,
  name: string,
  owner: Ctx["tMaker"] = ctx.tMaker,
): Promise<Id<"organizations">> {
  const created = await owner.mutation(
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
  accepter:
    | Ctx["tHarley"]
    | Ctx["tMaker"]
    | Ctx["tAera"]
    | ReturnType<Ctx["t"]["withIdentity"]>,
): Promise<void> {
  const { invitationId } = await ctx.tMaker.mutation(
    api.identity.memberships.inviteMember,
    { organizationId, email, role },
  );
  await accepter.mutation(api.identity.memberships.acceptInvitation, {
    invitationId,
  });
}

async function insertFile(
  ctx: Ctx,
  args: {
    storageId: Id<"_storage">;
    uploadedBy: Id<"userProfile">;
    originalName?: string;
    mimeType?: string;
    organizationId?: Id<"organizations">;
    status?: "pending" | "claimed" | "flagged";
    moderationStatus?: "pending" | "clean" | "flagged" | "failed" | "skipped";
    claimedByType?: string;
    claimedById?: string;
  },
): Promise<Id<"fileRecords">> {
  return await ctx.t.run((c) =>
    c.db.insert("fileRecords", {
      ...(args.organizationId ? { organizationId: args.organizationId } : {}),
      storageId: args.storageId,
      originalName: args.originalName ?? "review-file.png",
      mimeType: args.mimeType ?? "image/png",
      status: args.status ?? "pending",
      moderationStatus: args.moderationStatus ?? "pending",
      uploadedBy: args.uploadedBy,
      ...(args.claimedByType ? { claimedByType: args.claimedByType } : {}),
      ...(args.claimedById ? { claimedById: args.claimedById } : {}),
    }),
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

async function getFile(ctx: Ctx, fileId: Id<"fileRecords">) {
  return await ctx.t.run((c) => c.db.get("fileRecords", fileId));
}

function moderationResponse(
  entries: Array<{
    flagged: boolean;
    categories?: Record<string, boolean>;
  }>,
) {
  return {
    results: entries.map((entry) => ({
      flagged: entry.flagged,
      categories: entry.categories ?? {},
    })),
  };
}

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00,
]);

describe("files gateway trackUpload hardening", () => {
  beforeEach(() => {
    openaiMock.create.mockReset();
  });

  test("resolveUploadMetadata fails closed on generic getMetadata errors, only falls back for convex-test unsupported syscall", async () => {
    const storageId = "storage-id" as Id<"_storage">;
    const genericCtx = {
      storage: {
        getMetadata: async () => {
          throw new Error("storage backend exploded");
        },
      },
      db: {
        system: {
          get: async () => {
            throw new Error("must not fall back to system table");
          },
        },
      },
    } as unknown as Parameters<typeof resolveUploadMetadata>[0];
    await expect(resolveUploadMetadata(genericCtx, storageId)).rejects.toThrow(
      /Unable to verify uploaded file metadata/,
    );

    const nullCtx = {
      storage: { getMetadata: async () => null },
      db: { system: { get: async () => null } },
    } as unknown as Parameters<typeof resolveUploadMetadata>[0];
    await expect(resolveUploadMetadata(nullCtx, storageId)).resolves.toBeNull();

    const testFallbackCtx = {
      storage: {
        getMetadata: async () => {
          throw new Error(
            '`convexTest` does not support async syscall: "1.0/storageGetMetadata"',
          );
        },
      },
      db: {
        system: {
          get: async () => ({ size: 12, contentType: "image/svg+xml" }),
        },
      },
    } as unknown as Parameters<typeof resolveUploadMetadata>[0];
    await expect(
      resolveUploadMetadata(testFallbackCtx, storageId),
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
    for (const badSize of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() =>
        validateUploadMetadata({ size: badSize, contentType: "image/png" }),
      ).toThrow(/size is invalid/i);
    }
    expect(() =>
      validateUploadMetadata({ size: 10, contentType: null }),
    ).toThrow(/content type could not be verified/i);
    expect(() =>
      validateUploadMetadata({ size: 10, contentType: "   " }),
    ).toThrow(/content type could not be verified/i);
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
    const rows = await ctx.t.run((c) => c.db.query("fileRecords").collect());
    expect(rows).toEqual([]);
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
    const rows = await ctx.t.run((c) => c.db.query("fileRecords").collect());
    expect(rows).toEqual([]);
  });

  test("trackUpload enforces exact max size boundary from server metadata and rejects +1", async () => {
    const ctx = await setupUsers();
    const patchStorageSize = async (
      storageId: Id<"_storage">,
      size: number,
    ) => {
      await ctx.t.run(async (c) => {
        const writable = c.db as unknown as {
          patch: (
            table: string,
            id: string,
            value: Record<string, unknown>,
          ) => Promise<void>;
        };
        await writable.patch("_storage", storageId, { size });
      });
    };

    const allowedStorage = await storeBlob(ctx, "ok", "image/png");
    await patchStorageSize(allowedStorage, MAX_FILE_SIZE_BYTES);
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
    await patchStorageSize(tooLargeStorage, MAX_FILE_SIZE_BYTES + 1);
    await expect(
      ctx.tMaker.action(api.filesGateway.files.trackUpload, {
        originalName: "too-large.png",
        upload: tooLargeStorage,
      }),
    ).rejects.toThrow(/100 MB/);
    const rows = await ctx.t.run((c) =>
      c.db
        .query("fileRecords")
        .withIndex("by_storage", (q) => q.eq("storageId", tooLargeStorage))
        .collect(),
    );
    expect(rows).toEqual([]);
  });

  test("trackUpload rejects overlong/control filenames and invalid type/size hints", async () => {
    const ctx = await setupUsers();
    const cases: Array<{
      args: {
        originalName: string;
        type?: string;
        size?: number;
      };
      expected: RegExp;
    }> = [
      {
        args: {
          originalName: `${"a".repeat(256)}.png`,
          size: 3,
          type: "image/png",
        },
        expected: /at most 255/,
      },
      {
        args: { originalName: "bad\u0000name.png", size: 3, type: "image/png" },
        expected: /control characters/,
      },
      {
        args: { originalName: "bad\r\nname.png", size: 3, type: "image/png" },
        expected: /control characters/,
      },
      {
        args: { originalName: "   ", size: 3, type: "image/png" },
        expected: /non-empty/,
      },
      {
        args: { originalName: "ok.png", size: 3, type: "image/".repeat(100) },
        expected: /type must be at most 255/,
      },
      {
        args: { originalName: "ok.png", size: 3, type: "image/png\n" },
        expected: /type must not contain control characters/,
      },
      {
        args: { originalName: "ok.png", size: 0, type: "image/png" },
        expected: /positive safe integer/,
      },
      {
        args: {
          originalName: "ok.png",
          size: MAX_FILE_SIZE_BYTES + 1,
          type: "image/png",
        },
        expected: /100 MB/,
      },
    ];
    for (const testCase of cases) {
      const storageId = await storeBlob(ctx, "abc", "image/png");
      await expect(
        ctx.tMaker.action(api.filesGateway.files.trackUpload, {
          ...testCase.args,
          upload: storageId,
        }),
      ).rejects.toThrow(testCase.expected);
      const rows = await ctx.t.run((c) =>
        c.db
          .query("fileRecords")
          .withIndex("by_storage", (q) => q.eq("storageId", storageId))
          .collect(),
      );
      expect(rows).toEqual([]);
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
    await inviteMember(
      ctx,
      orgA,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );
    const orgB = await createOrg(ctx, "Tagging Org B");
    await inviteMember(
      ctx,
      orgB,
      "delivered+harley@resend.dev",
      "staff",
      ctx.tHarley,
    );

    const defaultStorage = await storeBlob(ctx, "a", "image/png");
    const defaultTagged = await ctx.tHarley.action(
      api.filesGateway.files.trackUpload,
      {
        originalName: "default.png",
        upload: defaultStorage,
        size: 1,
        type: "image/png",
      },
    );
    expect((await getFile(ctx, defaultTagged.fileId))?.organizationId).toBe(
      orgA,
    );

    const explicitStorage = await storeBlob(ctx, "b", "image/png");
    const explicitTagged = await ctx.tHarley.action(
      api.filesGateway.files.trackUpload,
      {
        organizationId: orgB,
        originalName: "explicit.png",
        upload: explicitStorage,
        size: 1,
        type: "image/png",
      },
    );
    expect((await getFile(ctx, explicitTagged.fileId))?.organizationId).toBe(
      orgB,
    );

    const noOrgStorage = await storeBlob(ctx, "c", "image/png");
    const untagged = await ctx.tAera.action(
      api.filesGateway.files.trackUpload,
      {
        originalName: "untagged.png",
        upload: noOrgStorage,
        size: 1,
        type: "image/png",
      },
    );
    expect(
      (await getFile(ctx, untagged.fileId))?.organizationId,
    ).toBeUndefined();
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
    const fileId = await insertFile(ctx, {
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

    await withOpenAiKey("test-key", async () => {
      await ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
        fileId,
      });
    });

    expect(openaiMock.create).toHaveBeenCalledTimes(1);
    const request = openaiMock.create.mock.calls[0]?.[0] as {
      model: string;
      input: Array<{ type: string; text?: string }>;
    };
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
    const audits = await ctx.t.run((c) =>
      c.db
        .query("auditEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", org))
        .collect(),
    );
    expect(
      audits.find(
        (row) =>
          row.action === "files.moderationClean" && row.targetId === fileId,
      ),
    ).toBeDefined();
  });

  test("SVG disguised as image/png is sniffed and moderated as SVG text, never image/clean", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Disguised SVG Org");
    const content =
      '<svg xmlns="http://www.w3.org/2000/svg"><text>policy bypass</text></svg>';
    const storageId = await storeBlob(ctx, content, "image/png");
    const fileId = await insertFile(ctx, {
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

    await withOpenAiKey("test-key", async () => {
      await ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
        fileId,
      });
    });

    const request = openaiMock.create.mock.calls[0]?.[0] as {
      input: Array<{ type: string; text?: string }>;
    };
    expect(request.input).toHaveLength(2);
    expect(request.input[1]).toMatchObject({ type: "text", text: content });
    const record = await getFile(ctx, fileId);
    expect(record).toMatchObject({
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
    const fileId = await insertFile(ctx, {
      storageId,
      uploadedBy: ctx.makerId,
      originalName: "notes.txt",
      mimeType: "text/plain",
    });
    openaiMock.create.mockResolvedValue(
      moderationResponse([
        { flagged: false },
        { flagged: false, categories: {} },
      ]),
    );

    await withOpenAiKey("test-key", async () => {
      await ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
        fileId,
      });
    });

    const request = openaiMock.create.mock.calls[0]?.[0] as {
      input: Array<{ type: string; text?: string }>;
    };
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
    // Non-SVG-looking text with declared SVG exercises the declared-SVG OR
    // branch rather than relying on the sniffed type.
    const content = "declared svg payload with bad words";
    const storageId = await storeBlob(ctx, content, "image/svg+xml");
    const fileId = await insertFile(ctx, {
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

    await withOpenAiKey("test-key", async () => {
      await ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
        fileId,
      });
    });

    const request = openaiMock.create.mock.calls[0]?.[0] as {
      input: Array<{ type: string; text?: string }>;
    };
    expect(request.input).toHaveLength(2);
    expect(request.input[1]?.text).toBe(content);

    const record = await getFile(ctx, fileId);
    expect(record).toMatchObject({
      status: "flagged",
      moderationStatus: "flagged",
      moderationCategories: "violent content",
    });
    expect(await blobExists(ctx, storageId)).toBe(false);
    const audits = await ctx.t.run((c) =>
      c.db
        .query("auditEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", org))
        .collect(),
    );
    const flagAudit = audits.find(
      (row) =>
        row.action === "files.moderationFlagged" && row.targetId === fileId,
    );
    expect(flagAudit?.details).toContain("blobDeleted=true");
    expect(flagAudit?.details).not.toContain(content);
    expect(flagAudit?.details).not.toContain("declared.svg");
  });

  test("fails closed on oversized text samples and MIME mismatch without calling the provider", async () => {
    const ctx = await setupUsers();
    const oversized = `<svg>${"a".repeat(10_001)}</svg>`;
    const oversizedStorage = await storeBlob(ctx, oversized, "image/svg+xml");
    const oversizedId = await insertFile(ctx, {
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
    const mismatchId = await insertFile(ctx, {
      storageId: mismatchStorage,
      uploadedBy: ctx.makerId,
      originalName: "fake.png",
      mimeType: "image/png",
    });

    await withOpenAiKey("test-key", async () => {
      await ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
        fileId: oversizedId,
      });
      await ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
        fileId: mismatchId,
      });
    });

    expect(openaiMock.create).not.toHaveBeenCalled();
    expect(await getFile(ctx, oversizedId)).toMatchObject({
      moderationStatus: "failed",
      moderationCategories: "content-too-large",
    });
    expect(await blobExists(ctx, oversizedStorage)).toBe(true);
    expect(await getFile(ctx, mismatchId)).toMatchObject({
      moderationStatus: "failed",
      moderationCategories: "mime-mismatch",
    });
    expect((await getFile(ctx, mismatchId))?.moderatedAt).toBeTypeOf("number");
    expect((await getFile(ctx, mismatchId))?.status).toBe("pending");
  });

  test("failed/exhausted files stay ineligible and claims reject them explicitly", async () => {
    const ctx = await setupUsers();
    const storageId = await storeBlob(ctx, PNG_BYTES, "image/png");
    const fileId = await insertFile(ctx, {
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

  test("transient provider failure schedules durable retries and exhaustion marks failed with audit", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Retry Files Org");
    const storageId = await storeBlob(ctx, PNG_BYTES, "image/png");
    const fileId = await insertFile(ctx, {
      storageId,
      uploadedBy: ctx.makerId,
      organizationId: org,
      originalName: "retry.png",
      mimeType: "image/png",
    });
    openaiMock.create.mockRejectedValue(new Error("provider 503"));

    await withOpenAiKey("test-key", async () => {
      const before = Date.now();
      await ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
        fileId,
        attempt: 0,
      });
      expect(await getFile(ctx, fileId)).toMatchObject({
        moderationStatus: "pending",
      });
      const jobsAfterFirst = await ctx.t.run((c) =>
        c.db.system.query("_scheduled_functions").collect(),
      );
      const fileRetryJob = jobsAfterFirst.find((job) =>
        String(job.name).includes("moderateFileRecord"),
      );
      expect(fileRetryJob).toBeTruthy();
      expect(fileRetryJob?.scheduledTime).toBeGreaterThanOrEqual(
        before + 29_000,
      );

      await ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
        fileId,
        attempt: 1,
      });
      expect(await getFile(ctx, fileId)).toMatchObject({
        moderationStatus: "pending",
      });

      await ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
        fileId,
        attempt: 2,
      });
    });

    const exhausted = await getFile(ctx, fileId);
    expect(exhausted).toMatchObject({
      moderationStatus: "failed",
      moderationCategories: "moderation-unavailable",
      status: "pending",
    });
    expect(exhausted?.moderatedAt).toBeTypeOf("number");
    expect(await blobExists(ctx, storageId)).toBe(true);
    const audits = await ctx.t.run((c) =>
      c.db
        .query("auditEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", org))
        .collect(),
    );
    expect(
      audits.find(
        (row) =>
          row.action === "files.moderationFailed" && row.targetId === fileId,
      ),
    ).toBeDefined();
  });

  test("storage failures schedule retry and partial/malformed provider responses never mark clean", async () => {
    const ctx = await setupUsers();
    const missingStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    await ctx.t.run((c) => c.storage.delete(missingStorage));
    const storageFailureId = await insertFile(ctx, {
      storageId: missingStorage,
      uploadedBy: ctx.makerId,
      originalName: "missing.png",
      mimeType: "image/png",
    });

    await withOpenAiKey("test-key", async () => {
      await ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
        fileId: storageFailureId,
        attempt: 0,
      });
    });
    expect(await getFile(ctx, storageFailureId)).toMatchObject({
      moderationStatus: "pending",
    });
    const jobs = await ctx.t.run((c) =>
      c.db.system.query("_scheduled_functions").collect(),
    );
    expect(
      jobs.some((job) => String(job.name).includes("moderateFileRecord")),
    ).toBe(true);

    const emptyResponseStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    const emptyResponseId = await insertFile(ctx, {
      storageId: emptyResponseStorage,
      uploadedBy: ctx.makerId,
      originalName: "empty-response.png",
      mimeType: "image/png",
    });
    const malformedResponseStorage = await storeBlob(
      ctx,
      PNG_BYTES,
      "image/png",
    );
    const malformedResponseId = await insertFile(ctx, {
      storageId: malformedResponseStorage,
      uploadedBy: ctx.makerId,
      originalName: "malformed-response.png",
      mimeType: "image/png",
    });

    await withOpenAiKey("test-key", async () => {
      openaiMock.create.mockResolvedValueOnce({ results: [] });
      await ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
        fileId: emptyResponseId,
        attempt: 2,
      });
      openaiMock.create.mockResolvedValueOnce({
        results: [
          { flagged: false, categories: {} },
          { flagged: "no", categories: {} },
        ],
      });
      await ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
        fileId: malformedResponseId,
        attempt: 2,
      });
    });

    expect(await getFile(ctx, emptyResponseId)).toMatchObject({
      moderationStatus: "failed",
    });
    expect(await getFile(ctx, malformedResponseId)).toMatchObject({
      moderationStatus: "failed",
    });
    expect((await getFile(ctx, emptyResponseId))?.moderationStatus).not.toBe(
      "clean",
    );
    expect(
      (await getFile(ctx, malformedResponseId))?.moderationStatus,
    ).not.toBe("clean");
  });

  test("purgeOrphanedFiles sweeps stale failed rows, deleting unclaimed blobs only", async () => {
    const ctx = await setupUsers();
    const unclaimedStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    const unclaimedFailed = await insertFile(ctx, {
      storageId: unclaimedStorage,
      uploadedBy: ctx.makerId,
      originalName: "failed-unclaimed.png",
      moderationStatus: "failed",
    });
    const sharedStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    const claimedOwner = await insertFile(ctx, {
      storageId: sharedStorage,
      uploadedBy: ctx.makerId,
      originalName: "claimed-owner.png",
      moderationStatus: "clean",
      status: "claimed",
      claimedByType: "catalogResource",
      claimedById: "live-resource",
    });
    const sharedFailed = await insertFile(ctx, {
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
    const cleanStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    await insertFile(ctx, {
      storageId: cleanStorage,
      uploadedBy: ctx.makerId,
      originalName: "clean.png",
      moderationStatus: "clean",
    });
    expect(
      await ctx.t.run((c) =>
        getEligibleStorageUrl(c, { storageId: cleanStorage }),
      ),
    ).toEqual(expect.any(String));

    // Older clean record first, then a flagged sibling on the same blob: the
    // old `.first()` lookup served the clean record and leaked the blob.
    await insertFile(ctx, {
      storageId: cleanStorage,
      uploadedBy: ctx.makerId,
      originalName: "clean.png",
      status: "flagged",
      moderationStatus: "flagged",
    });
    expect(
      await ctx.t.run((c) =>
        getEligibleStorageUrl(c, { storageId: cleanStorage }),
      ),
    ).toBeNull();

    // Any ineligible sibling (pending, failed, skipped without bypass) also
    // blocks the blob for both getEligibleStorageUrl and resolveFileRefForStorageId.
    const pendingStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    await insertFile(ctx, {
      storageId: pendingStorage,
      uploadedBy: ctx.makerId,
      originalName: "clean-2.png",
      moderationStatus: "clean",
    });
    await insertFile(ctx, {
      storageId: pendingStorage,
      uploadedBy: ctx.makerId,
      originalName: "pending-2.png",
      moderationStatus: "pending",
    });
    expect(
      await ctx.t.run((c) =>
        getEligibleStorageUrl(c, { storageId: pendingStorage }),
      ),
    ).toBeNull();
    const pendingRef = await ctx.t.run((c) =>
      resolveFileRefForStorageId(c, pendingStorage),
    );
    expect(pendingRef).not.toBeNull();
    expect(pendingRef?.url).toBeNull();

    // Clean + flagged sibling fails closed (returns null) in resolveFileRefForStorageId too.
    expect(
      await ctx.t.run((c) => resolveFileRefForStorageId(c, cleanStorage)),
    ).toBeNull();

    // Failed and skipped (without bypass) siblings also block URL serving.
    for (const badStatus of ["failed", "skipped"] as const) {
      const storage = await storeBlob(ctx, PNG_BYTES, "image/png");
      await insertFile(ctx, {
        storageId: storage,
        uploadedBy: ctx.makerId,
        originalName: `clean-${badStatus}.png`,
        moderationStatus: "clean",
      });
      await insertFile(ctx, {
        storageId: storage,
        uploadedBy: ctx.makerId,
        originalName: `bad-${badStatus}.png`,
        moderationStatus: badStatus,
      });
      expect(
        await ctx.t.run((c) =>
          getEligibleStorageUrl(c, { storageId: storage }),
        ),
      ).toBeNull();
      const ref = await ctx.t.run((c) =>
        resolveFileRefForStorageId(c, storage),
      );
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
    expect(
      await ctx.t.run((c) =>
        getEligibleStorageUrl(c, { storageId: overflowStorage }),
      ),
    ).toBeNull();
    expect(
      await ctx.t.run((c) => resolveFileRefForStorageId(c, overflowStorage)),
    ).toBeNull();
  });
});

describe("files gateway claim release helpers", () => {
  test("releaseGatewayFileClaims releases matching claims idempotently and allows re-claim by another entity", async () => {
    const ctx = await setupUsers();
    const storageId = await storeBlob(ctx, PNG_BYTES, "image/png");
    const fileId = await insertFile(ctx, {
      storageId,
      uploadedBy: ctx.makerId,
      originalName: "claim.png",
      moderationStatus: "clean",
    });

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

    // Mismatched entity does not release.
    expect(
      await ctx.t.run((c) =>
        releaseGatewayFileClaims(c, {
          fileIds: [fileId],
          claimedByType: "catalogResource",
          claimedById: "other-entity",
        }),
      ),
    ).toBe(0);
    expect(await getFile(ctx, fileId)).toMatchObject({
      status: "claimed",
      claimedById: "res-1",
    });

    // Matching release (duplicate ids deduped) resets to pending and clears fields.
    expect(
      await ctx.t.run((c) =>
        releaseGatewayFileClaims(c, {
          fileIds: [fileId, fileId],
          claimedByType: "catalogResource",
          claimedById: "res-1",
        }),
      ),
    ).toBe(1);
    const released = await getFile(ctx, fileId);
    expect(released).toMatchObject({ status: "pending" });
    expect(released?.claimedByType).toBeUndefined();
    expect(released?.claimedById).toBeUndefined();
    expect(await blobExists(ctx, storageId)).toBe(true);

    // Idempotent repeat is a no-op.
    expect(
      await ctx.t.run((c) =>
        releaseGatewayFileClaims(c, {
          fileIds: [fileId],
          claimedByType: "catalogResource",
          claimedById: "res-1",
        }),
      ),
    ).toBe(0);

    // Another entity can now claim the released file.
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
    const fileA = await insertFile(ctx, {
      storageId,
      uploadedBy: ctx.makerId,
      originalName: "a.png",
      moderationStatus: "clean",
      status: "claimed",
      claimedByType: "chatMessage",
      claimedById: "message-1",
    });
    // Second record on the same blob (legacy duplicate storage binding).
    const fileB = await ctx.t.run((c) =>
      c.db.insert("fileRecords", {
        storageId,
        originalName: "b.png",
        mimeType: "image/png",
        status: "claimed",
        moderationStatus: "clean",
        uploadedBy: ctx.makerId,
        claimedByType: "chatMessage",
        claimedById: "message-2",
      }),
    );

    expect(
      await ctx.t.run((c) =>
        releaseGatewayFileClaimsByStorageIds(c, {
          storageIds: [storageId, storageId],
          claimedByType: "chatMessage",
          claimedById: "message-1",
        }),
      ),
    ).toBe(1);
    expect(await getFile(ctx, fileA)).toMatchObject({ status: "pending" });
    expect(await getFile(ctx, fileB)).toMatchObject({
      status: "claimed",
      claimedById: "message-2",
    });

    // Release second claim; repeated storageIds call is idempotent.
    expect(
      await ctx.t.run((c) =>
        releaseGatewayFileClaimsByStorageIds(c, {
          storageIds: [storageId],
          claimedByType: "chatMessage",
          claimedById: "message-2",
        }),
      ),
    ).toBe(1);
    expect(
      await ctx.t.run((c) =>
        releaseGatewayFileClaimsByStorageIds(c, {
          storageIds: [storageId],
          claimedByType: "chatMessage",
          claimedById: "message-2",
        }),
      ),
    ).toBe(0);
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
    const fileId = await insertFile(ctx, {
      storageId,
      uploadedBy: ctx.harleyId,
      organizationId: orgB,
      originalName: "org-b-secret.png",
      moderationStatus: "clean",
    });
    const unauthorized = /Unauthorized: you do not have access to this file\./;

    // Orgless platform.admin: no membership on the target record's org.
    await expect(
      ctx.tAera.query(api.filesGateway.files.getFileUrl, { fileId }),
    ).rejects.toThrow(unauthorized);
    expect(
      await ctx.tAera.query(api.filesGateway.files.getFileStatuses, {
        fileIds: [fileId],
      }),
    ).toEqual([]);

    // Platform admin who is a member of Org A only: still denied Org B data.
    await inviteMember(
      ctx,
      orgA,
      "delivered+aera@resend.dev",
      "member",
      ctx.tAera,
    );
    await expect(
      ctx.tAera.query(api.filesGateway.files.getFileUrl, { fileId }),
    ).rejects.toThrow(unauthorized);
    expect(
      await ctx.tAera.query(api.filesGateway.files.getFileStatuses, {
        fileIds: [fileId],
      }),
    ).toEqual([]);

    // Active membership in Org B restores platform-admin access to Org B files.
    await inviteMember(
      ctx,
      orgB,
      "delivered+aera@resend.dev",
      "member",
      ctx.tAera,
    );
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
