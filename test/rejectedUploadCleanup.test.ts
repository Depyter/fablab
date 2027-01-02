import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { MAX_FILE_SIZE_BYTES } from "../convex/constants";
import {
  blobExists,
  DAY_MS,
  getFile,
  insertFile,
  moderationResponse,
  storeBlob,
} from "./fixtures";
import { setupUsers, type TestSetup } from "./helper";
import { runModerationTask } from "./moderationHelper";
import { withEnv } from "./testEnv";

const openaiMock = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("openai", () => ({
  default: class MockOpenAI {
    moderations = { create: openaiMock.create };
  },
}));

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
]);

const recordsForStorage = (ctx: TestSetup, storageId: Id<"_storage">) =>
  ctx.t.run((c) =>
    c.db
      .query("fileRecords")
      .withIndex("by_storage", (q) => q.eq("storageId", storageId))
      .collect(),
  );

const intentsFor = (
  ctx: TestSetup,
  storageId: Id<"_storage">,
  uploadedBy: Id<"userProfile">,
) =>
  ctx.t.run((c) =>
    c.db
      .query("uploadIntents")
      .withIndex("by_storage_uploader", (q) =>
        q.eq("storageId", storageId).eq("uploadedBy", uploadedBy),
      )
      .collect(),
  );

const patchStorageSize = async (
  ctx: TestSetup,
  storageId: Id<"_storage">,
  size: number,
): Promise<void> => {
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

const insertIntent = (
  ctx: TestSetup,
  storageId: Id<"_storage">,
  createdAt: number,
) =>
  ctx.t.run((c) =>
    c.db.insert("uploadIntents", {
      storageId,
      uploadedBy: ctx.makerId,
      originalName: "stuck.png",
      clientType: "image/png",
      clientSize: 4,
      status: "pending",
      createdAt,
    }),
  );

async function expectRejectedUpload(
  ctx: TestSetup,
  storageId: Id<"_storage">,
  args: { originalName: string; size?: number; type?: string },
  errorPattern: RegExp,
) {
  await expect(
    ctx.tMaker.action(api.filesGateway.actions.trackUpload, {
      ...args,
      upload: storageId,
    }),
  ).rejects.toThrow(errorPattern);
  expect(await blobExists(ctx, storageId)).toBe(false);
  expect(await recordsForStorage(ctx, storageId)).toEqual([]);
  const intents = await intentsFor(ctx, storageId, ctx.makerId);
  expect(intents).toHaveLength(1);
  return intents[0];
}

describe("durable rejected-upload cleanup (two-phase trackUpload)", () => {
  beforeEach(() => {
    openaiMock.create.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  test("disallowed authoritative type: blob deleted, no record, intent rejected, retry replays the reason", async () => {
    const ctx = await setupUsers();
    const storageId = await storeBlob(
      ctx,
      "MZ not an allowed upload",
      "application/x-msdownload",
    );
    const args = { originalName: "evil.png", size: 24, type: "image/png" };
    const pattern = /File type not allowed: application\/x-msdownload/;

    const intent = await expectRejectedUpload(ctx, storageId, args, pattern);
    expect(intent).toMatchObject({
      status: "rejected",
      failureReason: expect.stringContaining(
        "File type not allowed: application/x-msdownload",
      ),
    });
    await expectRejectedUpload(ctx, storageId, args, pattern);
  });

  test("oversize authoritative size: blob deleted, no record, intent rejected", async () => {
    const ctx = await setupUsers();
    const storageId = await storeBlob(ctx, "y", "image/png");
    await patchStorageSize(ctx, storageId, MAX_FILE_SIZE_BYTES + 1);
    const intent = await expectRejectedUpload(
      ctx,
      storageId,
      { originalName: "over.png" },
      /100 MB/,
    );
    expect(intent?.status).toBe("rejected");
  });

  test("bad filename: blob deleted, no record, intent rejected", async () => {
    const ctx = await setupUsers();
    const storageId = await storeBlob(ctx, "abc", "image/png");
    const intent = await expectRejectedUpload(
      ctx,
      storageId,
      { originalName: "bad\u0000name.png", size: 3, type: "image/png" },
      /control characters/,
    );
    expect(intent?.status).toBe("rejected");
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
          async (request: { input: unknown[] }) =>
            moderationResponse(request.input.map(() => ({ flagged: false }))),
        );
        const storageId = await storeBlob(ctx, PNG_BYTES, "image/png");
        const tracked = await ctx.tMaker.action(
          api.filesGateway.actions.trackUpload,
          {
            originalName: "good.png",
            upload: storageId,
            size: PNG_BYTES.length,
            type: "image/png",
          },
        );

        expect(
          await getFile(ctx, tracked.fileId as Id<"fileRecords">),
        ).toMatchObject({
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

        const record = await getFile(ctx, tracked.fileId as Id<"fileRecords">);
        const moderationTaskId = record?.moderationTaskId;
        if (!moderationTaskId) throw new Error("missing moderation task");
        await runModerationTask(ctx, moderationTaskId);
        expect(
          (await getFile(ctx, tracked.fileId as Id<"fileRecords">))
            ?.moderationStatus,
        ).toBe("clean");
        expect(await blobExists(ctx, storageId)).toBe(true);
      },
    );
  });

  test("duplicate retry semantics preserved; another user's already-tracked rejection never deletes the blob", async () => {
    const ctx = await setupUsers();
    const storageId = await storeBlob(ctx, "abc", "image/png");
    const track = (actor: TestSetup["tMaker"], originalName: string) =>
      actor.action(api.filesGateway.actions.trackUpload, {
        originalName,
        upload: storageId,
        size: 3,
        type: "image/png",
      });

    const first = await track(ctx.tMaker, "dedupe.png");
    expect(await track(ctx.tMaker, "dedupe-renamed.png")).toEqual({
      fileId: first.fileId,
      deduplicated: true,
    });
    expect(await recordsForStorage(ctx, storageId)).toHaveLength(1);
    const makerIntents = await intentsFor(ctx, storageId, ctx.makerId);
    expect(makerIntents).toHaveLength(1);
    expect(makerIntents[0]).toMatchObject({
      status: "tracked",
      fileId: first.fileId,
    });

    await expect(track(ctx.tHarley, "other-user.png")).rejects.toThrow(
      /already tracked/,
    );
    expect(await blobExists(ctx, storageId)).toBe(true);
    expect(await recordsForStorage(ctx, storageId)).toHaveLength(1);
    const harleyIntents = await intentsFor(ctx, storageId, ctx.harleyId);
    expect(harleyIntents).toHaveLength(1);
    expect(harleyIntents[0]?.status).toBe("rejected");
    expect((await intentsFor(ctx, storageId, ctx.makerId))[0]?.status).toBe(
      "tracked",
    );
  });
});

describe("stale pending upload-intent sweep in purgeOrphanedFiles", () => {
  afterEach(() => vi.useRealTimers());

  test("expired pending intent deletes its blob; young intent and tracked blob are preserved", async () => {
    const ctx = await setupUsers();
    const base = 4_000_000_000_000;
    vi.useFakeTimers();
    try {
      const staleStorage = await storeBlob(ctx, "stale", "image/png");
      const staleIntent = await insertIntent(ctx, staleStorage, base);
      const trackedStorage = await storeBlob(ctx, "tracked", "image/png");
      const trackedIntent = await insertIntent(ctx, trackedStorage, base);
      const claimedFileId = await insertFile(ctx, {
        storageId: trackedStorage,
        originalName: "tracked.png",
        mimeType: "image/png",
        status: "claimed",
        moderationStatus: "clean",
        uploadedBy: ctx.makerId,
        claimedByType: "booking",
        claimedById: "b1",
      });

      vi.setSystemTime(base + DAY_MS + 1000);
      const youngStorage = await storeBlob(ctx, "young", "image/png");
      const youngIntent = await insertIntent(
        ctx,
        youngStorage,
        base + DAY_MS + 1000,
      );

      expect(
        await ctx.t.mutation(
          internal.filesGateway.mutations.purgeOrphanedFiles,
          {},
        ),
      ).toEqual({
        purged: 0,
        flaggedSwept: 0,
      });
      expect(await blobExists(ctx, staleStorage)).toBe(false);
      const staleAfter = await ctx.t.run((c) =>
        c.db.get("uploadIntents", staleIntent),
      );
      expect(staleAfter?.status).toBe("expired");
      expect(staleAfter?.resolvedAt).toBeDefined();

      expect(await blobExists(ctx, trackedStorage)).toBe(true);
      expect(await getFile(ctx, claimedFileId)).not.toBeNull();
      expect(
        await ctx.t.run((c) => c.db.get("uploadIntents", trackedIntent)),
      ).toMatchObject({
        status: "tracked",
        fileId: claimedFileId,
      });
      expect(await blobExists(ctx, youngStorage)).toBe(true);
      expect(
        (await ctx.t.run((c) => c.db.get("uploadIntents", youngIntent)))
          ?.status,
      ).toBe("pending");
    } finally {
      vi.useRealTimers();
    }
  });
});
