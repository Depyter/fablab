import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { ALLOWED_MIME_TYPES } from "../convex/constants";
import { planFileModerationContent } from "../convex/filesGateway/helpers";
import { sniffMimeType } from "../shared/media";
import {
  blobExists,
  getFile,
  insertFile,
  moderationResponse,
  storeBlob,
} from "./fixtures";
import { flushScheduledFunctions, setupUsers } from "./helper";
import { runModerationTask } from "./moderationHelper";
import { withEnv } from "./testEnv";

const openaiMock = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("openai", () => ({
  default: class MockOpenAI {
    moderations = { create: openaiMock.create };
  },
}));

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type ExpectedMode = "text" | "image" | "filename";
interface CorpusEntry {
  mime: string;
  fileName: string;
  bytes: Uint8Array;
  expectedSniff: string | null;
  expectedMode: ExpectedMode;
}

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const raw = (...values: number[]) => new Uint8Array(values);
const u16le = (value: number): number[] => [value & 0xff, (value >> 8) & 0xff];
const u32le = (value: number): number[] => [
  value & 0xff,
  (value >> 8) & 0xff,
  (value >> 16) & 0xff,
  (value >> 24) & 0xff,
];

function concatBytes(
  ...parts: Array<Uint8Array | string | number[]>
): Uint8Array {
  const chunks = parts.map((p) =>
    typeof p === "string"
      ? encode(p)
      : Array.isArray(p)
        ? new Uint8Array(p)
        : p,
  );
  const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function make3mf(): Uint8Array {
  const name = "3D/3dmodel.model";
  const body = encode("<model/>");
  return concatBytes(
    [0x50, 0x4b, 0x03, 0x04],
    u16le(20),
    u16le(0),
    u16le(0),
    u16le(0),
    u16le(0),
    u32le(0),
    u32le(body.length),
    u32le(body.length),
    u16le(name.length),
    u16le(0),
    name,
    body,
  );
}

const entry = (
  mime: string,
  fileName: string,
  bytes: Uint8Array,
  expectedSniff: string | null,
  expectedMode: ExpectedMode,
): CorpusEntry => ({ mime, fileName, bytes, expectedSniff, expectedMode });

const CORPUS: CorpusEntry[] = [
  entry(
    "image/jpeg",
    "sample.jpg",
    raw(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01),
    "image/jpeg",
    "image",
  ),
  entry(
    "image/png",
    "sample.png",
    raw(
      0x89,
      0x50,
      0x4e,
      0x47,
      0x0d,
      0x0a,
      0x1a,
      0x0a,
      0,
      0,
      0,
      0x0d,
      0x49,
      0x48,
      0x44,
      0x52,
    ),
    "image/png",
    "image",
  ),
  entry(
    "image/gif",
    "sample.gif",
    concatBytes("GIF89a", [1, 0, 1, 0, 0, 0, 0]),
    "image/gif",
    "image",
  ),
  entry(
    "image/webp",
    "sample.webp",
    concatBytes(
      "RIFF",
      u32le(20),
      "WEBP",
      "VP8 ",
      u32le(8),
      [0, 0, 0, 0, 0, 0, 0, 0],
    ),
    "image/webp",
    "image",
  ),
  entry(
    "image/bmp",
    "sample.bmp",
    concatBytes(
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
    null,
    "image",
  ),
  entry(
    "image/tiff",
    "sample.tiff",
    raw(0x49, 0x49, 0x2a, 0, 0x08, 0, 0, 0, 0, 0),
    null,
    "image",
  ),
  entry(
    "image/avif",
    "sample.avif",
    concatBytes([0, 0, 0, 0x20], "ftyp", "avif", [0, 0, 0, 0], "mif1", "avif"),
    "image/avif",
    "image",
  ),
  entry(
    "image/svg+xml",
    "sample.svg",
    encode('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"></svg>'),
    "image/svg+xml",
    "text",
  ),
  entry(
    "image/x-icon",
    "sample.ico",
    raw(0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0, 16, 0, 0, 0),
    null,
    "image",
  ),
  entry(
    "video/mp4",
    "sample.mp4",
    concatBytes([0, 0, 0, 0x18], "ftyp", "isom", [0, 0, 0, 0], "isom", "iso2"),
    "video/mp4",
    "filename",
  ),
  entry(
    "video/webm",
    "sample.webm",
    concatBytes(
      [0x1a, 0x45, 0xdf, 0xa3, 0x42, 0x82, 0x88],
      "webm",
      [0x42, 0x87, 0x81, 0x02],
    ),
    null,
    "filename",
  ),
  entry(
    "video/quicktime",
    "sample.mov",
    concatBytes([0, 0, 0, 0x18], "ftyp", "qt  ", [0, 0, 0, 0], "qt  "),
    "video/quicktime",
    "filename",
  ),
  entry(
    "video/x-msvideo",
    "sample.avi",
    concatBytes("RIFF", u32le(36), "AVI ", "LIST", u32le(20), "hdrl"),
    null,
    "filename",
  ),
  entry(
    "video/x-matroska",
    "sample.mkv",
    concatBytes(
      [0x1a, 0x45, 0xdf, 0xa3, 0x42, 0x82, 0x8c],
      "matroska",
      [0x42, 0x87, 0x81, 0x02],
    ),
    null,
    "filename",
  ),
  entry(
    "model/stl",
    "sample.stl",
    encode(
      "solid cube\n facet normal 0 0 0\n  outer loop\n  endloop\n endfacet\nendsolid cube\n",
    ),
    "text/plain",
    "text",
  ),
  entry(
    "model/obj",
    "sample.obj",
    encode("o Cube\nv 0.0 0.0 0.0\nv 1.0 0.0 0.0\nv 0.0 1.0 0.0\nf 1 2 3\n"),
    "text/plain",
    "text",
  ),
  entry(
    "model/gltf-binary",
    "sample.glb",
    concatBytes("glTF", [2, 0, 0, 0], u32le(20), "JSON", u32le(8), "{}      "),
    null,
    "filename",
  ),
  entry(
    "model/gltf+json",
    "sample.gltf",
    encode('{"asset":{"version":"2.0"},"scenes":[{"nodes":[]}]}'),
    "application/json",
    "text",
  ),
  entry(
    "application/vnd.ms-3mfdocument",
    "sample.3mf",
    make3mf(),
    "application/vnd.ms-3mfdocument",
    "filename",
  ),
  entry(
    "application/step",
    "sample.step",
    encode(
      "ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(('test'),'2;1');\nENDSEC;\nDATA;\nENDSEC;\n",
    ),
    "application/step",
    "text",
  ),
  entry(
    "application/pdf",
    "sample.pdf",
    encode("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n"),
    "application/pdf",
    "filename",
  ),
  entry(
    "image/vnd.dxf",
    "sample.dxf",
    encode(
      "0\nSECTION\n2\nHEADER\n9\n$ACADVER\n1\nAC1015\n0\nENDSEC\n0\nEOF\n",
    ),
    "text/plain",
    "text",
  ),
  entry(
    "image/vnd.dwg",
    "sample.dwg",
    concatBytes("AC1015", [0, 0, 0, 0, 0x20, 0, 0, 0, 0, 0, 0, 0]),
    null,
    "image",
  ),
  entry(
    "application/postscript",
    "sample.eps",
    encode(
      "%!PS-Adobe-3.0\n%%Creator: test\n%%BoundingBox: 0 0 10 10\n%%EOF\n",
    ),
    "text/plain",
    "text",
  ),
  entry(
    "image/vnd.adobe.photoshop",
    "sample.psd",
    concatBytes(
      "8BPS",
      [0, 1],
      [0, 0, 0, 0, 0, 0],
      [0, 3],
      [0, 0, 0, 1, 0, 0, 0, 1, 0, 8, 0, 3],
    ),
    null,
    "image",
  ),
];

const insertDirectRecord = (
  ctx: Ctx,
  args: {
    storageId: Id<"_storage">;
    status?: Doc<"fileRecords">["status"];
    moderationStatus?: Doc<"fileRecords">["moderationStatus"];
    claimedByType?: string;
    claimedById?: string;
  },
) =>
  insertFile(ctx, {
    uploadedBy: ctx.makerId,
    originalName: "direct.png",
    status: args.status ?? "pending",
    moderationStatus: args.moderationStatus ?? "pending",
    ...args,
  });

describe("allowed MIME sniff + moderation-plan composition", () => {
  test("corpus covers exactly every ALLOWED_MIME_TYPES entry", () => {
    expect(CORPUS.map((e) => e.mime).sort()).toEqual(
      [...ALLOWED_MIME_TYPES].sort(),
    );
  });

  test("every allowed MIME survives sniff+planner without a permanent failure", () => {
    for (const e of CORPUS) {
      const sniffed = sniffMimeType(e.bytes);
      expect(sniffed, `${e.mime} sniff`).toBe(e.expectedSniff);
      const plan = planFileModerationContent(e.mime, sniffed);
      expect(plan.failure, `${e.mime} plan failure`).toBeUndefined();
      expect(plan.effectiveMime, `${e.mime} effective mime`).toBe(e.mime);
      expect(plan.mode, `${e.mime} mode`).toBe(e.expectedMode);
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
            async (request: { input: unknown[] }) =>
              moderationResponse(request.input.map(() => ({ flagged: false }))),
          );
          const tracked: Array<{
            entry: CorpusEntry;
            fileId: Id<"fileRecords">;
            storageId: Id<"_storage">;
          }> = [];
          for (const item of chunk) {
            const storageId = await storeBlob(ctx, item.bytes, item.mime);
            const result = await ctx.tMaker.action(
              api.filesGateway.actions.trackUpload,
              {
                originalName: item.fileName,
                upload: storageId,
                size: item.bytes.length,
                type: item.mime,
              },
            );
            tracked.push({
              entry: item,
              fileId: result.fileId as Id<"fileRecords">,
              storageId,
            });
          }

          for (const item of tracked) {
            const task = await ctx.t.run((c) =>
              c.db
                .query("moderationTasks")
                .withIndex("by_target_status", (q) =>
                  q.eq("targetType", "fileRecord").eq("targetId", item.fileId),
                )
                .first(),
            );
            if (!task) throw new Error("missing file moderation task");
            await runModerationTask(ctx, task._id);
          }
          expect(openaiMock.create).toHaveBeenCalledTimes(chunk.length);
          for (const { entry: item, fileId, storageId } of tracked) {
            const record = await getFile(ctx, fileId);
            expect(record?.moderationStatus, item.mime).toBe("clean");
            expect(record?.mimeType, item.mime).toBe(item.mime);
            expect(record?.moderationCategories ?? "", item.mime).not.toContain(
              "mime-mismatch",
            );
            expect(record?.moderationCategories ?? "", item.mime).not.toContain(
              "unsupported-mime",
            );
            expect(await blobExists(ctx, storageId), item.mime).toBe(true);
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

  const png = raw(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0);
  const applyFlagged = (ctx: Ctx, fileId: Id<"fileRecords">) =>
    ctx.t.mutation(internal.filesGateway.mutations.applyModerationInternal, {
      fileId,
      status: "flagged",
      categories: "violence",
    });

  test.each([
    {
      name: "flagged apply preserves the blob when any non-flagged sibling shares it",
      expectBlob: true,
      siblings: [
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
      ] as const,
    },
    {
      name: "flagged apply still deletes the blob when only flagged siblings share it",
      expectBlob: false,
      siblings: [
        { status: "flagged", moderationStatus: "flagged" },
        { status: "flagged", moderationStatus: "clean" },
        { status: "pending", moderationStatus: "flagged" },
      ] as const,
    },
  ])("$name", async ({ expectBlob, siblings }) => {
    const ctx = await setupUsers();
    for (const sibling of siblings) {
      const storageId = await storeBlob(ctx, png, "image/png");
      const stale = await insertDirectRecord(ctx, { storageId });
      const keeper = await insertDirectRecord(ctx, { storageId, ...sibling });
      await applyFlagged(ctx, stale);
      expect(await getFile(ctx, stale)).toMatchObject({
        status: "flagged",
        moderationStatus: "flagged",
      });
      expect(await blobExists(ctx, storageId)).toBe(expectBlob);
      if (expectBlob) {
        expect(await getFile(ctx, keeper)).toMatchObject({
          status: sibling.status,
          moderationStatus: sibling.moderationStatus,
        });
      }
    }
  });

  test.each([
    {
      name: "purge of a stale record preserves the blob for a young pending+clean sibling",
      sibling: { status: "pending", moderationStatus: "clean" } as const,
      expectBlob: true,
    },
    {
      name: "purge of a stale record deletes the blob when only a flagged sibling remains",
      sibling: { status: "flagged", moderationStatus: "flagged" } as const,
      expectBlob: false,
    },
  ])("$name", async ({ sibling, expectBlob }) => {
    const ctx = await setupUsers();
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
      const other = await insertDirectRecord(ctx, { storageId, ...sibling });
      vi.setSystemTime(base + 1500);
      expect(
        await ctx.t.mutation(
          internal.filesGateway.mutations.purgeOrphanedFiles,
          {
            graceMs: 1000,
          },
        ),
      ).toEqual({ purged: 1, flaggedSwept: 0 });
      expect(await getFile(ctx, stale)).toBeNull();
      expect(await getFile(ctx, other)).not.toBeNull();
      expect(await blobExists(ctx, storageId)).toBe(expectBlob);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("rejected-upload cleanup (two-phase trackUpload)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("rejected trackUpload durably deletes the untracked blob", async () => {
    const ctx = await setupUsers();
    const storageId = await storeBlob(
      ctx,
      encode("MZ not an allowed upload"),
      "application/x-msdownload",
    );

    await expect(
      ctx.tMaker.action(api.filesGateway.actions.trackUpload, {
        originalName: "evil.png",
        upload: storageId,
        size: 24,
        type: "image/png",
      }),
    ).rejects.toThrow(/File type not allowed: application\/x-msdownload/);

    expect(
      await ctx.t.run((c) =>
        c.db
          .query("fileRecords")
          .withIndex("by_storage", (q) => q.eq("storageId", storageId))
          .collect(),
      ),
    ).toEqual([]);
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
