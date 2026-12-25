import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { MAX_FILE_SIZE_BYTES } from "../convex/constants";
import { flushScheduledFunctions, setupUsers } from "./helper";
import { withEnv } from "./testEnv";

const openaiMock = vi.hoisted(() => ({
  create: vi.fn(),
}));

vi.mock("openai", () => ({
  default: class MockOpenAI {
    moderations = { create: openaiMock.create };
  },
}));

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
]);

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

async function blobExists(
  ctx: Ctx,
  storageId: Id<"_storage">,
): Promise<boolean> {
  return await ctx.t.run(
    async (c) => (await c.storage.get(storageId)) !== null,
  );
}

async function recordsForStorage(ctx: Ctx, storageId: Id<"_storage">) {
  return await ctx.t.run((c) =>
    c.db
      .query("fileRecords")
      .withIndex("by_storage", (q) => q.eq("storageId", storageId))
      .collect(),
  );
}

async function intentsFor(
  ctx: Ctx,
  storageId: Id<"_storage">,
  uploadedBy: Id<"userProfile">,
) {
  return await ctx.t.run((c) =>
    c.db
      .query("uploadIntents")
      .withIndex("by_storage_uploader", (q) =>
        q.eq("storageId", storageId).eq("uploadedBy", uploadedBy),
      )
      .collect(),
  );
}

async function patchStorageSize(
  ctx: Ctx,
  storageId: Id<"_storage">,
  size: number,
): Promise<void> {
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
}

async function insertIntent(
  ctx: Ctx,
  args: {
    storageId: Id<"_storage">;
    createdAt: number;
    uploadedBy?: Id<"userProfile">;
  },
): Promise<Id<"uploadIntents">> {
  return await ctx.t.run((c) =>
    c.db.insert("uploadIntents", {
      storageId: args.storageId,
      uploadedBy: args.uploadedBy ?? ctx.makerId,
      originalName: "stuck.png",
      clientType: "image/png",
      clientSize: 4,
      status: "pending",
      createdAt: args.createdAt,
    }),
  );
}

describe("durable rejected-upload cleanup (two-phase trackUpload)", () => {
  beforeEach(() => {
    openaiMock.create.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("disallowed authoritative type: blob deleted, no record, intent rejected, retry replays the reason", async () => {
    const ctx = await setupUsers();
    const storageId = await storeBlob(
      ctx,
      "MZ not an allowed upload",
      "application/x-msdownload",
    );

    await expect(
      ctx.tMaker.action(api.filesGateway.files.trackUpload, {
        originalName: "evil.png",
        upload: storageId,
        size: 24,
        type: "image/png",
      }),
    ).rejects.toThrow(/File type not allowed: application\/x-msdownload/);

    expect(await blobExists(ctx, storageId)).toBe(false);
    expect(await recordsForStorage(ctx, storageId)).toEqual([]);
    const intents = await intentsFor(ctx, storageId, ctx.makerId);
    expect(intents).toHaveLength(1);
    expect(intents[0]).toMatchObject({
      status: "rejected",
      failureReason: expect.stringContaining(
        "File type not allowed: application/x-msdownload",
      ),
    });

    // Retry after durable deletion replays the original rejection (the blob
    // is gone, so re-validation could only say "not found"), creates no
    // second intent row, and still leaves nothing behind.
    await expect(
      ctx.tMaker.action(api.filesGateway.files.trackUpload, {
        originalName: "evil.png",
        upload: storageId,
        size: 24,
        type: "image/png",
      }),
    ).rejects.toThrow(/File type not allowed: application\/x-msdownload/);
    expect(await blobExists(ctx, storageId)).toBe(false);
    expect(await recordsForStorage(ctx, storageId)).toEqual([]);
    expect(await intentsFor(ctx, storageId, ctx.makerId)).toHaveLength(1);
  });

  test("oversize authoritative size: blob deleted, no record, intent rejected", async () => {
    const ctx = await setupUsers();
    const storageId = await storeBlob(ctx, "y", "image/png");
    await patchStorageSize(ctx, storageId, MAX_FILE_SIZE_BYTES + 1);

    await expect(
      ctx.tMaker.action(api.filesGateway.files.trackUpload, {
        originalName: "over.png",
        upload: storageId,
      }),
    ).rejects.toThrow(/100 MB/);

    expect(await blobExists(ctx, storageId)).toBe(false);
    expect(await recordsForStorage(ctx, storageId)).toEqual([]);
    const intents = await intentsFor(ctx, storageId, ctx.makerId);
    expect(intents).toHaveLength(1);
    expect(intents[0]?.status).toBe("rejected");
  });

  test("bad filename: blob deleted, no record, intent rejected", async () => {
    const ctx = await setupUsers();
    const storageId = await storeBlob(ctx, "abc", "image/png");

    await expect(
      ctx.tMaker.action(api.filesGateway.files.trackUpload, {
        originalName: "bad\u0000name.png",
        upload: storageId,
        size: 3,
        type: "image/png",
      }),
    ).rejects.toThrow(/control characters/);

    expect(await blobExists(ctx, storageId)).toBe(false);
    expect(await recordsForStorage(ctx, storageId)).toEqual([]);
    const intents = await intentsFor(ctx, storageId, ctx.makerId);
    expect(intents).toHaveLength(1);
    expect(intents[0]?.status).toBe("rejected");
  });

  test("valid upload is still tracked, moderated clean, and resolves its intent tracked", async () => {
    const ctx = await setupUsers();
    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        openaiMock.create.mockImplementation(
          async (request: { input: unknown[] }) => ({
            results: request.input.map(() => ({
              flagged: false,
              categories: {},
            })),
          }),
        );
        const storageId = await storeBlob(ctx, PNG_BYTES, "image/png");

        const tracked = await ctx.tMaker.action(
          api.filesGateway.files.trackUpload,
          {
            originalName: "good.png",
            upload: storageId,
            size: PNG_BYTES.length,
            type: "image/png",
          },
        );

        const pending = await ctx.t.run((c) =>
          c.db.get("fileRecords", tracked.fileId as Id<"fileRecords">),
        );
        expect(pending).toMatchObject({
          status: "pending",
          moderationStatus: "pending",
          mimeType: "image/png",
          uploadedBy: ctx.makerId,
        });
        const intents = await intentsFor(ctx, storageId, ctx.makerId);
        expect(intents).toHaveLength(1);
        expect(intents[0]).toMatchObject({
          status: "tracked",
          fileId: tracked.fileId,
        });

        await flushScheduledFunctions(ctx.t);

        const moderated = await ctx.t.run((c) =>
          c.db.get("fileRecords", tracked.fileId as Id<"fileRecords">),
        );
        expect(moderated?.moderationStatus).toBe("clean");
        expect(await blobExists(ctx, storageId)).toBe(true);
      },
    );
  });

  test("duplicate retry semantics preserved; another user's already-tracked rejection never deletes the blob", async () => {
    const ctx = await setupUsers();
    const storageId = await storeBlob(ctx, "abc", "image/png");

    const first = await ctx.tMaker.action(api.filesGateway.files.trackUpload, {
      originalName: "dedupe.png",
      upload: storageId,
      size: 3,
      type: "image/png",
    });
    const retry = await ctx.tMaker.action(api.filesGateway.files.trackUpload, {
      originalName: "dedupe-renamed.png",
      upload: storageId,
      size: 3,
      type: "image/png",
    });
    expect(retry).toEqual({ fileId: first.fileId, deduplicated: true });
    expect(await recordsForStorage(ctx, storageId)).toHaveLength(1);
    // Idempotent phase 1: the retry reuses the single tracked intent.
    const makerIntents = await intentsFor(ctx, storageId, ctx.makerId);
    expect(makerIntents).toHaveLength(1);
    expect(makerIntents[0]).toMatchObject({
      status: "tracked",
      fileId: first.fileId,
    });

    await expect(
      ctx.tHarley.action(api.filesGateway.files.trackUpload, {
        originalName: "other-user.png",
        upload: storageId,
        size: 3,
        type: "image/png",
      }),
    ).rejects.toThrow(/already tracked/);

    // The tracked blob and record survive the other user's rejection; only
    // that user's intent is resolved rejected.
    expect(await blobExists(ctx, storageId)).toBe(true);
    expect(await recordsForStorage(ctx, storageId)).toHaveLength(1);
    const harleyIntents = await intentsFor(ctx, storageId, ctx.harleyId);
    expect(harleyIntents).toHaveLength(1);
    expect(harleyIntents[0]?.status).toBe("rejected");
    // The owner's tracked intent is not rewritten by the other's retry.
    expect((await intentsFor(ctx, storageId, ctx.makerId))[0]?.status).toBe(
      "tracked",
    );
  });
});

describe("stale pending upload-intent sweep in purgeOrphanedFiles", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("expired pending intent deletes its blob; young intent and tracked blob are preserved", async () => {
    const ctx = await setupUsers();
    const base = 4_000_000_000_000;
    const dayMs = 24 * 3600_000;

    vi.useFakeTimers();
    try {
      // Stale intent: never resolved, no fileRecord bound to the blob.
      const staleStorage = await storeBlob(ctx, "stale", "image/png");
      const staleIntent = await insertIntent(ctx, {
        storageId: staleStorage,
        createdAt: base,
      });

      // Blob that did get tracked (claimed record survives the record purge
      // loops) despite its intent still sitting pending.
      const trackedStorage = await storeBlob(ctx, "tracked", "image/png");
      const trackedIntent = await insertIntent(ctx, {
        storageId: trackedStorage,
        createdAt: base,
      });
      const claimedFileId = await ctx.t.run((c) =>
        c.db.insert("fileRecords", {
          storageId: trackedStorage,
          originalName: "tracked.png",
          mimeType: "image/png",
          status: "claimed",
          moderationStatus: "clean",
          uploadedBy: ctx.makerId,
          claimedByType: "booking",
          claimedById: "b1",
        }),
      );

      // Young intent created at purge time: must be left alone.
      vi.setSystemTime(base + dayMs + 1000);
      const youngStorage = await storeBlob(ctx, "young", "image/png");
      const youngIntent = await insertIntent(ctx, {
        storageId: youngStorage,
        createdAt: base + dayMs + 1000,
      });

      const purged = await ctx.t.mutation(
        internal.filesGateway.files.purgeOrphanedFiles,
        {},
      );
      expect(purged).toEqual({ purged: 0, flaggedSwept: 0 });

      expect(await blobExists(ctx, staleStorage)).toBe(false);
      const staleAfter = await ctx.t.run((c) =>
        c.db.get("uploadIntents", staleIntent),
      );
      expect(staleAfter?.status).toBe("expired");
      expect(staleAfter?.resolvedAt).toBeDefined();

      expect(await blobExists(ctx, trackedStorage)).toBe(true);
      expect(
        await ctx.t.run((c) => c.db.get("fileRecords", claimedFileId)),
      ).not.toBeNull();
      const trackedAfter = await ctx.t.run((c) =>
        c.db.get("uploadIntents", trackedIntent),
      );
      expect(trackedAfter).toMatchObject({
        status: "tracked",
        fileId: claimedFileId,
      });

      expect(await blobExists(ctx, youngStorage)).toBe(true);
      const youngAfter = await ctx.t.run((c) =>
        c.db.get("uploadIntents", youngIntent),
      );
      expect(youngAfter?.status).toBe("pending");
    } finally {
      vi.useRealTimers();
    }
  });
});
