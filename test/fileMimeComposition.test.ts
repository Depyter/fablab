import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { ALLOWED_MIME_TYPES } from "../convex/constants";
import { planFileModerationContent } from "../convex/filesGateway/service/files";
import { sniffMimeType } from "../shared/media";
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

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function concatBytes(
  ...parts: Array<Uint8Array | string | number[]>
): Uint8Array {
  const chunks = parts.map((part) =>
    typeof part === "string"
      ? encode(part)
      : Array.isArray(part)
        ? new Uint8Array(part)
        : part,
  );
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function u16le(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff];
}

function u32le(value: number): number[] {
  return [
    value & 0xff,
    (value >> 8) & 0xff,
    (value >> 16) & 0xff,
    (value >> 24) & 0xff,
  ];
}

/** Minimal stored-entry ZIP carrying the mandatory 3D model entry name. */
function make3mf(): Uint8Array {
  const modelName = "3D/3dmodel.model";
  const modelBody = encode("<model/>");
  return concatBytes(
    [0x50, 0x4b, 0x03, 0x04],
    u16le(20),
    u16le(0),
    u16le(0),
    u16le(0),
    u16le(0),
    u32le(0),
    u32le(modelBody.length),
    u32le(modelBody.length),
    u16le(modelName.length),
    u16le(0),
    modelName,
    modelBody,
  );
}

type ExpectedMode = "text" | "image" | "filename";

interface CorpusEntry {
  mime: string;
  fileName: string;
  bytes: Uint8Array;
  expectedSniff: string | null;
  expectedMode: ExpectedMode;
}

/**
 * One minimal valid header per `ALLOWED_MIME_TYPES` entry. Binary types
 * whose sniff result is `null` still survive the planner through the
 * declared (allowlisted) MIME — that is the existing null-sniff path, not
 * a text downgrade.
 */
const CORPUS: CorpusEntry[] = [
  {
    mime: "image/jpeg",
    fileName: "sample.jpg",
    bytes: new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
    ]),
    expectedSniff: "image/jpeg",
    expectedMode: "image",
  },
  {
    mime: "image/png",
    fileName: "sample.png",
    bytes: new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
      0x49, 0x48, 0x44, 0x52,
    ]),
    expectedSniff: "image/png",
    expectedMode: "image",
  },
  {
    mime: "image/gif",
    fileName: "sample.gif",
    bytes: concatBytes("GIF89a", [0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00]),
    expectedSniff: "image/gif",
    expectedMode: "image",
  },
  {
    mime: "image/webp",
    fileName: "sample.webp",
    bytes: concatBytes(
      "RIFF",
      u32le(20),
      "WEBP",
      "VP8 ",
      u32le(8),
      [0, 0, 0, 0, 0, 0, 0, 0],
    ),
    expectedSniff: "image/webp",
    expectedMode: "image",
  },
  {
    mime: "image/bmp",
    fileName: "sample.bmp",
    bytes: concatBytes(
      "BM",
      u32le(54),
      u16le(0),
      u16le(0),
      u32le(54),
      u32le(40),
      [1, 0, 0, 0, 1, 0, 0, 0],
      u16le(1),
      u16le(24),
    ),
    expectedSniff: null,
    expectedMode: "image",
  },
  {
    mime: "image/tiff",
    fileName: "sample.tiff",
    bytes: new Uint8Array([
      0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00,
    ]),
    expectedSniff: null,
    expectedMode: "image",
  },
  {
    mime: "image/avif",
    fileName: "sample.avif",
    bytes: concatBytes(
      [0, 0, 0, 0x20],
      "ftyp",
      "avif",
      [0, 0, 0, 0],
      "mif1",
      "avif",
    ),
    expectedSniff: "image/avif",
    expectedMode: "image",
  },
  {
    mime: "image/svg+xml",
    fileName: "sample.svg",
    bytes: encode(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>',
    ),
    expectedSniff: "image/svg+xml",
    expectedMode: "text",
  },
  {
    mime: "image/x-icon",
    fileName: "sample.ico",
    bytes: new Uint8Array([
      0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0, 16, 0, 0, 0,
    ]),
    expectedSniff: null,
    expectedMode: "image",
  },
  {
    mime: "video/mp4",
    fileName: "sample.mp4",
    bytes: concatBytes(
      [0, 0, 0, 0x18],
      "ftyp",
      "isom",
      [0, 0, 0, 0],
      "isom",
      "iso2",
    ),
    expectedSniff: "video/mp4",
    expectedMode: "filename",
  },
  {
    mime: "video/webm",
    fileName: "sample.webm",
    bytes: concatBytes(
      [0x1a, 0x45, 0xdf, 0xa3, 0x42, 0x82, 0x88],
      "webm",
      [0x42, 0x87, 0x81, 0x02],
    ),
    expectedSniff: null,
    expectedMode: "filename",
  },
  {
    mime: "video/quicktime",
    fileName: "sample.mov",
    bytes: concatBytes([0, 0, 0, 0x18], "ftyp", "qt  ", [0, 0, 0, 0], "qt  "),
    expectedSniff: "video/quicktime",
    expectedMode: "filename",
  },
  {
    mime: "video/x-msvideo",
    fileName: "sample.avi",
    bytes: concatBytes("RIFF", u32le(36), "AVI ", "LIST", u32le(20), "hdrl"),
    expectedSniff: null,
    expectedMode: "filename",
  },
  {
    mime: "video/x-matroska",
    fileName: "sample.mkv",
    bytes: concatBytes(
      [0x1a, 0x45, 0xdf, 0xa3, 0x42, 0x82, 0x8c],
      "matroska",
      [0x42, 0x87, 0x81, 0x02],
    ),
    expectedSniff: null,
    expectedMode: "filename",
  },
  {
    mime: "model/stl",
    fileName: "sample.stl",
    bytes: encode(
      "solid cube\n facet normal 0 0 0\n  outer loop\n  endloop\n endfacet\nendsolid cube\n",
    ),
    expectedSniff: "text/plain",
    expectedMode: "text",
  },
  {
    mime: "model/obj",
    fileName: "sample.obj",
    bytes: encode(
      "o Cube\nv 0.0 0.0 0.0\nv 1.0 0.0 0.0\nv 0.0 1.0 0.0\nf 1 2 3\n",
    ),
    expectedSniff: "text/plain",
    expectedMode: "text",
  },
  {
    mime: "model/gltf-binary",
    fileName: "sample.glb",
    bytes: concatBytes(
      "glTF",
      [2, 0, 0, 0],
      u32le(20),
      "JSON",
      u32le(8),
      "{}      ",
    ),
    expectedSniff: null,
    expectedMode: "filename",
  },
  {
    mime: "model/gltf+json",
    fileName: "sample.gltf",
    bytes: encode('{"asset":{"version":"2.0"},"scenes":[{"nodes":[]}]}'),
    expectedSniff: "application/json",
    expectedMode: "text",
  },
  {
    mime: "application/vnd.ms-3mfdocument",
    fileName: "sample.3mf",
    bytes: make3mf(),
    expectedSniff: "application/vnd.ms-3mfdocument",
    expectedMode: "filename",
  },
  {
    mime: "application/step",
    fileName: "sample.step",
    bytes: encode(
      "ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(('test'),'2;1');\nENDSEC;\nDATA;\nENDSEC;\n",
    ),
    expectedSniff: "application/step",
    expectedMode: "text",
  },
  {
    mime: "application/pdf",
    fileName: "sample.pdf",
    bytes: encode("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n"),
    expectedSniff: "application/pdf",
    expectedMode: "filename",
  },
  {
    mime: "image/vnd.dxf",
    fileName: "sample.dxf",
    bytes: encode(
      "0\nSECTION\n2\nHEADER\n9\n$ACADVER\n1\nAC1015\n0\nENDSEC\n0\nEOF\n",
    ),
    expectedSniff: "text/plain",
    expectedMode: "text",
  },
  {
    mime: "image/vnd.dwg",
    fileName: "sample.dwg",
    bytes: concatBytes("AC1015", [0, 0, 0, 0, 0x20, 0, 0, 0, 0, 0, 0, 0]),
    expectedSniff: null,
    expectedMode: "image",
  },
  {
    mime: "application/postscript",
    fileName: "sample.eps",
    bytes: encode(
      "%!PS-Adobe-3.0\n%%Creator: test\n%%BoundingBox: 0 0 10 10\n%%EOF\n",
    ),
    expectedSniff: "text/plain",
    expectedMode: "text",
  },
  {
    mime: "image/vnd.adobe.photoshop",
    fileName: "sample.psd",
    bytes: concatBytes(
      "8BPS",
      [0, 1],
      [0, 0, 0, 0, 0, 0],
      [0, 3],
      [0, 0, 0, 1, 0, 0, 0, 1, 0, 8, 0, 3],
    ),
    expectedSniff: null,
    expectedMode: "image",
  },
];

async function storeBlob(
  ctx: Ctx,
  bytes: Uint8Array,
  type?: string,
): Promise<Id<"_storage">> {
  return await ctx.t.run((c) =>
    c.storage.store(
      new Blob(
        [bytes.slice().buffer as ArrayBuffer],
        type !== undefined ? { type } : undefined,
      ),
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

async function getRecord(
  ctx: Ctx,
  fileId: Id<"fileRecords">,
): Promise<Doc<"fileRecords"> | null> {
  return await ctx.t.run((c) => c.db.get("fileRecords", fileId));
}

async function insertDirectRecord(
  ctx: Ctx,
  args: {
    storageId: Id<"_storage">;
    status?: Doc<"fileRecords">["status"];
    moderationStatus?: Doc<"fileRecords">["moderationStatus"];
    claimedByType?: string;
    claimedById?: string;
  },
): Promise<Id<"fileRecords">> {
  return await ctx.t.run((c) =>
    c.db.insert("fileRecords", {
      storageId: args.storageId,
      originalName: "direct.png",
      mimeType: "image/png",
      status: args.status ?? "pending",
      moderationStatus: args.moderationStatus ?? "pending",
      uploadedBy: ctx.makerId,
      ...(args.claimedByType !== undefined
        ? { claimedByType: args.claimedByType }
        : {}),
      ...(args.claimedById !== undefined
        ? { claimedById: args.claimedById }
        : {}),
    }),
  );
}

describe("allowed MIME sniff + moderation-plan composition", () => {
  test("corpus covers exactly every ALLOWED_MIME_TYPES entry", () => {
    expect(CORPUS.map((entry) => entry.mime).sort()).toEqual(
      [...ALLOWED_MIME_TYPES].sort(),
    );
  });

  test("every allowed MIME survives sniff+planner without a permanent failure", () => {
    for (const entry of CORPUS) {
      const sniffed = sniffMimeType(entry.bytes);
      expect(sniffed, `${entry.mime} sniff`).toBe(entry.expectedSniff);
      const plan = planFileModerationContent(entry.mime, sniffed);
      expect(plan.failure, `${entry.mime} plan failure`).toBeUndefined();
      expect(plan.effectiveMime, `${entry.mime} effective mime`).toBe(
        entry.mime,
      );
      expect(plan.mode, `${entry.mime} mode`).toBe(entry.expectedMode);
    }
  });
});

describe("allowed MIME upload -> durable moderation integration", () => {
  beforeEach(() => {
    openaiMock.create.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const chunkSize = 9;
  for (let start = 0; start < CORPUS.length; start += chunkSize) {
    const chunk = CORPUS.slice(start, start + chunkSize);
    test(`trackUpload + worker clean chunk ${start / chunkSize + 1}: ${chunk[0]?.mime} …`, async () => {
      await withEnv(
        {
          OPENAI_API_KEY: "test-key",
          ALLOW_UNMODERATED_FILES: undefined,
          ALLOW_UNMODERATED_TEXT: undefined,
        },
        async () => {
          const ctx = await setupUsers();
          openaiMock.create.mockImplementation(
            async (request: { input: unknown[] }) => ({
              results: request.input.map(() => ({
                flagged: false,
                categories: {},
              })),
            }),
          );
          const tracked: Array<{
            entry: CorpusEntry;
            fileId: Id<"fileRecords">;
            storageId: Id<"_storage">;
          }> = [];
          for (const entry of chunk) {
            const storageId = await storeBlob(ctx, entry.bytes, entry.mime);
            const result = await ctx.tMaker.action(
              api.filesGateway.files.trackUpload,
              {
                originalName: entry.fileName,
                upload: storageId,
                size: entry.bytes.length,
                type: entry.mime,
              },
            );
            tracked.push({
              entry,
              fileId: result.fileId as Id<"fileRecords">,
              storageId,
            });
          }

          await flushScheduledFunctions(ctx.t);

          expect(openaiMock.create).toHaveBeenCalledTimes(chunk.length);
          for (const { entry, fileId, storageId } of tracked) {
            const record = await getRecord(ctx, fileId);
            expect(record?.moderationStatus, entry.mime).toBe("clean");
            expect(record?.mimeType, entry.mime).toBe(entry.mime);
            expect(
              record?.moderationCategories ?? "",
              entry.mime,
            ).not.toContain("mime-mismatch");
            expect(
              record?.moderationCategories ?? "",
              entry.mime,
            ).not.toContain("unsupported-mime");
            expect(await blobExists(ctx, storageId), entry.mime).toBe(true);
          }
        },
      );
    });
  }
});

describe("shared-blob protection for legacy duplicate records", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("flagged apply preserves the blob when any non-flagged sibling shares it", async () => {
    const ctx = await setupUsers();
    const siblings = [
      { status: "pending", moderationStatus: "pending" },
      { status: "pending", moderationStatus: "clean" },
      { status: "pending", moderationStatus: "failed" },
      { status: "pending", moderationStatus: "skipped" },
      {
        status: "claimed",
        moderationStatus: "clean",
        claimedByType: "booking",
        claimedById: "b1",
      },
    ] as const;
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
    ]);

    for (const sibling of siblings) {
      const storageId = await storeBlob(ctx, png, "image/png");
      const stale = await insertDirectRecord(ctx, { storageId });
      const keeper = await insertDirectRecord(ctx, {
        storageId,
        status: sibling.status,
        moderationStatus: sibling.moderationStatus,
        ...("claimedByType" in sibling
          ? {
              claimedByType: sibling.claimedByType,
              claimedById: sibling.claimedById,
            }
          : {}),
      });

      await ctx.t.mutation(
        internal.filesGateway.files.applyModerationInternal,
        { fileId: stale, status: "flagged", categories: "violence" },
      );

      expect(await getRecord(ctx, stale)).toMatchObject({
        status: "flagged",
        moderationStatus: "flagged",
      });
      expect(await blobExists(ctx, storageId)).toBe(true);
      expect(await getRecord(ctx, keeper)).toMatchObject({
        status: sibling.status,
        moderationStatus: sibling.moderationStatus,
      });
    }
  });

  test("flagged apply still deletes the blob when only flagged siblings share it", async () => {
    const ctx = await setupUsers();
    const siblings = [
      { status: "flagged", moderationStatus: "flagged" },
      { status: "flagged", moderationStatus: "clean" },
      { status: "pending", moderationStatus: "flagged" },
    ] as const;
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
    ]);

    for (const sibling of siblings) {
      const storageId = await storeBlob(ctx, png, "image/png");
      const stale = await insertDirectRecord(ctx, { storageId });
      await insertDirectRecord(ctx, {
        storageId,
        status: sibling.status,
        moderationStatus: sibling.moderationStatus,
      });

      await ctx.t.mutation(
        internal.filesGateway.files.applyModerationInternal,
        { fileId: stale, status: "flagged", categories: "violence" },
      );

      expect(await getRecord(ctx, stale)).toMatchObject({
        status: "flagged",
        moderationStatus: "flagged",
      });
      expect(await blobExists(ctx, storageId)).toBe(false);
    }
  });

  test("purge of a stale record preserves the blob for a young pending+clean sibling", async () => {
    const ctx = await setupUsers();
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
    ]);
    const storageId = await storeBlob(ctx, png, "image/png");

    vi.useFakeTimers();
    try {
      const base = 4_000_000_000_000;
      vi.setSystemTime(base);
      const stale = await insertDirectRecord(ctx, {
        storageId,
        status: "pending",
        moderationStatus: "failed",
      });
      vi.setSystemTime(base + 500);
      const sibling = await insertDirectRecord(ctx, {
        storageId,
        status: "pending",
        moderationStatus: "clean",
      });

      vi.setSystemTime(base + 1500);
      const purged = await ctx.t.mutation(
        internal.filesGateway.files.purgeOrphanedFiles,
        { graceMs: 1000 },
      );

      expect(purged).toEqual({ purged: 1, flaggedSwept: 0 });
      expect(await getRecord(ctx, stale)).toBeNull();
      expect(await getRecord(ctx, sibling)).not.toBeNull();
      expect(await blobExists(ctx, storageId)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("purge of a stale record deletes the blob when only a flagged sibling remains", async () => {
    const ctx = await setupUsers();
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
    ]);
    const storageId = await storeBlob(ctx, png, "image/png");

    vi.useFakeTimers();
    try {
      const base = 4_000_000_000_000;
      vi.setSystemTime(base);
      const stale = await insertDirectRecord(ctx, {
        storageId,
        status: "pending",
        moderationStatus: "failed",
      });
      vi.setSystemTime(base + 500);
      const flaggedSibling = await insertDirectRecord(ctx, {
        storageId,
        status: "flagged",
        moderationStatus: "flagged",
      });

      vi.setSystemTime(base + 1500);
      const purged = await ctx.t.mutation(
        internal.filesGateway.files.purgeOrphanedFiles,
        { graceMs: 1000 },
      );

      expect(purged).toEqual({ purged: 1, flaggedSwept: 0 });
      expect(await getRecord(ctx, stale)).toBeNull();
      expect(await getRecord(ctx, flaggedSibling)).not.toBeNull();
      expect(await blobExists(ctx, storageId)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("rejected-upload cleanup (two-phase trackUpload)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // Positive guarantee: trackUpload is now an action — phase 1 commits an
  // upload intent, phase 2 deletes the rejected blob from the action
  // (outside the throwing transaction, so the delete persists). A rejected
  // upload must leave no blob, no fileRecord, and a rejected intent.
  test("rejected trackUpload durably deletes the untracked blob", async () => {
    const ctx = await setupUsers();
    const storageId = await storeBlob(
      ctx,
      encode("MZ not an allowed upload"),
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

    const rows = await ctx.t.run((c) =>
      c.db
        .query("fileRecords")
        .withIndex("by_storage", (q) => q.eq("storageId", storageId))
        .collect(),
    );
    expect(rows).toEqual([]);
    expect(await blobExists(ctx, storageId)).toBe(false);

    const intents = await ctx.t.run((c) =>
      c.db
        .query("uploadIntents")
        .withIndex("by_storage_uploader", (q) =>
          q.eq("storageId", storageId).eq("uploadedBy", ctx.makerId),
        )
        .collect(),
    );
    expect(intents).toHaveLength(1);
    expect(intents[0]).toMatchObject({
      status: "rejected",
      failureReason: expect.stringContaining(
        "File type not allowed: application/x-msdownload",
      ),
    });

    await flushScheduledFunctions(ctx.t);
    expect(await blobExists(ctx, storageId)).toBe(false);
  });
});
