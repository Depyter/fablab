// Invariants: FM-01 to FM-36 (docs/invariants.md Section 6). Keep this comment and docs/invariants.md in sync with the assertions below.
// Deterministic seeded simulation scenario for the files gateway
// (upload tracking + durable file moderation + ref-counted claims),
// built on the shared harness in ./harness.
//
// Coverage shape: a fixed backbone of milestone ops (clean / flagged /
// transient-flaky / always-fail-3x uploads, worker runs, claim by one
// entity, second-entity claim rejection, lease block + expiry reclaim,
// staff retry of a dead-lettered task, release + sequential re-claim,
// moderation-task purge, flagged-claim rejection) whose parameters
// (MIME spec, seeded filler, claimant entity, filler durations) are
// drawn from the seeded RNG, followed by seeded filler ops chosen
// state-aware from the options currently eligible, up to exactly 30
// ops. The fake clock starts at a fixed instant and advances only via
// explicit deterministic steps (backoff / lease boundaries). After
// every op the full invariant battery is re-checked against DB state.
//
// Fake OpenAI outcomes are keyed by a content marker embedded in both
// the original filename (always sent to the provider as the first
// moderation input) and the blob bytes (sent as text for text-mode
// types): `zzcleanzz-file<N>`, `zzflaggedzz-file<N>`,
// `zzflakyzz-file<N>` (first provider call throws transiently, later
// calls are clean) and `zzdeadzz-file<N>` (first three calls throw,
// so the durable task dead-letters; a staff retry then gets a clean
// verdict on the fourth call).
//
// Determinism is asserted by running the whole scenario twice on
// fresh convex-test instances with the same seed (identical
// TraceRecorder hash and identical final semantic snapshot) and once
// with a different seed (different hash, guarding against a vacuous
// trace). Trace entries are semantic only (op kind, ordinal handles
// like "file0", MIME/marker kinds, resulting statuses/counts, clock
// offset in ms) — no raw ids or timestamps.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../../convex/_generated/api";
import type { Doc, Id } from "../../convex/_generated/dataModel";
import {
  claimGatewayFileIds,
  releaseGatewayFileClaims,
  resolveFileRef,
} from "../../convex/filesGateway/claims";
import { isFileEligible } from "../../convex/filesGateway/moderationPolicy";
import {
  MODERATION_LEASE_MS,
  MODERATION_RETRY_DELAYS_MS,
} from "../../convex/lib/moderationState";
import { setupUsers } from "../helper";
import { withEnv } from "../testEnv";
import {
  chance,
  createSeededRng,
  pick,
  randInt,
  TraceRecorder,
  withFakeClock,
} from "./harness";

const openaiMock = vi.hoisted(() => ({
  create: vi.fn(),
}));

vi.mock("openai", () => ({
  default: class MockOpenAI {
    moderations = { create: openaiMock.create };
  },
}));

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

const DURABLE_ENV = {
  OPENAI_API_KEY: "test-key",
  ALLOW_UNMODERATED_TEXT: undefined,
  ALLOW_UNMODERATED_FILES: undefined,
} as const;

// Monday 2026-01-05 09:00 UTC. All "now" reads in handlers come from
// this fake clock; scenario time only moves via advanceClock below.
const CLOCK_START = Date.UTC(2026, 0, 5, 9, 0, 0);
const PRIMARY_SEED = 20261225;
const ALT_SEED = 20261226;
const OP_COUNT = 30;
// setup entry + one entry per op + final entry.
const EXPECTED_TRACE_ENTRIES = OP_COUNT + 2;
// Keep upload/rate-limit pressure bounded (uploadFiles token bucket).
const MAX_UPLOADS = 10;
const LEASE_MS = MODERATION_LEASE_MS;

type MarkerKind = "clean" | "flagged" | "flaky" | "dead";
type ModerationMode = "text" | "image" | "filename";

interface Filler {
  text: string;
  bytes: Uint8Array;
}

interface MimeSpec {
  mime: string;
  ext: string;
  mode: ModerationMode;
  build: (marker: string, filler: Filler) => Uint8Array;
}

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

function u32le(value: number): number[] {
  return [
    value & 0xff,
    (value >> 8) & 0xff,
    (value >> 16) & 0xff,
    (value >> 24) & 0xff,
  ];
}

// Subset of the test/fileMimeComposition.test.ts corpus patterns,
// covering text / image / filename moderation modes. Binary specs
// append seeded filler plus the ASCII marker after the deterministic
// header (sniffing only reads the magic prefix); text specs embed
// the marker and ASCII filler in decodable text.
const MIME_SPECS: MimeSpec[] = [
  {
    mime: "image/png",
    ext: "png",
    mode: "image",
    build: (marker, filler) =>
      concatBytes(
        [
          0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00,
          0x0d, 0x49, 0x48, 0x44, 0x52,
        ],
        filler.bytes,
        `\n${marker}\n`,
      ),
  },
  {
    mime: "image/jpeg",
    ext: "jpg",
    mode: "image",
    build: (marker, filler) =>
      concatBytes(
        [
          0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00,
          0x01,
        ],
        filler.bytes,
        `\n${marker}\n`,
      ),
  },
  {
    mime: "image/webp",
    ext: "webp",
    mode: "image",
    build: (marker, filler) =>
      concatBytes(
        "RIFF",
        u32le(20),
        "WEBP",
        "VP8 ",
        u32le(8),
        [0, 0, 0, 0],
        filler.bytes,
        `\n${marker}\n`,
      ),
  },
  {
    mime: "image/svg+xml",
    ext: "svg",
    mode: "text",
    build: (marker, filler) =>
      encode(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1">` +
          `<text>${marker} ${filler.text}</text></svg>`,
      ),
  },
  {
    mime: "model/obj",
    ext: "obj",
    mode: "text",
    build: (marker, filler) =>
      encode(
        `o Sim\n# ${marker}\nv 0.0 0.0 0.0\nv 1.0 0.0 0.0\n` +
          `v 0.0 1.0 0.0\nf 1 2 3\n# ${filler.text}\n`,
      ),
  },
  {
    mime: "model/gltf+json",
    ext: "gltf",
    mode: "text",
    build: (marker, filler) =>
      encode(
        JSON.stringify({
          asset: { version: "2.0" },
          simMarker: marker,
          filler: filler.text,
          scenes: [{ nodes: [] }],
        }),
      ),
  },
  {
    mime: "application/step",
    ext: "step",
    mode: "text",
    build: (marker, filler) =>
      encode(
        `ISO-10303-21;\nHEADER;\nFILE_DESCRIPTION(('${marker}'),'2;1');\n` +
          `ENDSEC;\nDATA;\n# ${filler.text}\nENDSEC;\n`,
      ),
  },
  {
    mime: "application/pdf",
    ext: "pdf",
    mode: "filename",
    build: (marker, filler) =>
      concatBytes(
        `%PDF-1.7\n1 0 obj\n<< /Type /Catalog /SimMarker (${marker}) >>\n` +
          `endobj\n%%EOF\n`,
        filler.bytes,
        `\n${marker}\n`,
      ),
  },
  {
    mime: "video/mp4",
    ext: "mp4",
    mode: "filename",
    build: (marker, filler) =>
      concatBytes(
        [0, 0, 0, 0x18],
        "ftyp",
        "isom",
        [0, 0, 0, 0],
        "isom",
        "iso2",
        filler.bytes,
        `\n${marker}\n`,
      ),
  },
];

const TEXT_CHARS = [..."abcdefghijklmnopqrstuvwxyz0123456789"];

function must<T>(value: T | null | undefined, message: string): T {
  if (value === null || value === undefined) throw new Error(message);
  return value;
}

function compareClaims(
  a: Pick<Doc<"fileClaims">, "_id" | "_creationTime" | "createdAt">,
  b: Pick<Doc<"fileClaims">, "_id" | "_creationTime" | "createdAt">,
): number {
  return (
    a.createdAt - b.createdAt ||
    a._creationTime - b._creationTime ||
    (a._id < b._id ? -1 : a._id > b._id ? 1 : 0)
  );
}

interface SimSnapshot {
  records: Array<Doc<"fileRecords">>;
  claims: Array<Doc<"fileClaims">>;
  tasks: Array<Doc<"moderationTasks">>;
  blobExistsByStorageId: Map<Id<"_storage">, boolean>;
  refUrlByFileId: Map<Id<"fileRecords">, string | null>;
  refMissingByFileId: Map<Id<"fileRecords">, boolean>;
  statusByFileId: Map<
    Id<"fileRecords">,
    { eligible: boolean; status: string; moderationStatus: string }
  >;
}

async function loadSnapshot(ctx: Ctx): Promise<SimSnapshot> {
  const raw = await ctx.t.run(async (c) => {
    const records = await c.db.query("fileRecords").collect();
    const claims = await c.db.query("fileClaims").collect();
    const allTasks = await c.db.query("moderationTasks").collect();
    const recordIds = new Set(records.map((record) => record._id));
    const tasks = allTasks.filter(
      (task) =>
        task.targetType === "fileRecord" &&
        recordIds.has(task.targetId as Id<"fileRecords">),
    );
    const storageIds = [...new Set(records.map((record) => record.storageId))];
    const blobEntries: Array<[Id<"_storage">, boolean]> = [];
    for (const storageId of storageIds) {
      blobEntries.push([storageId, (await c.storage.get(storageId)) !== null]);
    }
    const refEntries: Array<[Id<"fileRecords">, string | null, boolean]> = [];
    for (const record of records) {
      const ref = await resolveFileRef(c, record._id);
      refEntries.push([
        record._id,
        ref === null ? null : ref.url,
        ref === null,
      ]);
    }
    return { records, claims, tasks, blobEntries, refEntries };
  });
  const statusRows =
    raw.records.length > 0
      ? await ctx.tMaker.query(api.filesGateway.files.getFileStatuses, {
          fileIds: raw.records.map((record) => record._id),
        })
      : [];
  const byCreation = (
    rows: Array<{ _creationTime: number; _id: string }>,
  ): void => {
    rows.sort(
      (a, b) =>
        a._creationTime - b._creationTime ||
        (a._id < b._id ? -1 : a._id > b._id ? 1 : 0),
    );
  };
  byCreation(raw.records);
  byCreation(raw.tasks);
  raw.claims.sort(compareClaims);
  return {
    records: raw.records,
    claims: raw.claims,
    tasks: raw.tasks,
    blobExistsByStorageId: new Map(raw.blobEntries),
    refUrlByFileId: new Map(
      raw.refEntries.map(([fileId, url]) => [fileId, url]),
    ),
    refMissingByFileId: new Map(
      raw.refEntries.map(([fileId, , missing]) => [fileId, missing]),
    ),
    statusByFileId: new Map(
      statusRows.map((row) => [
        row.fileId,
        {
          eligible: row.eligible,
          status: row.status,
          moderationStatus: row.moderationStatus,
        },
      ]),
    ),
  };
}

interface TargetState {
  record: Doc<"fileRecords">;
  claims: Array<Doc<"fileClaims">>;
  tasks: Array<Doc<"moderationTasks">>;
  blobExists: boolean;
}

async function loadTargetState(
  ctx: Ctx,
  fileId: Id<"fileRecords">,
): Promise<TargetState> {
  return await ctx.t.run(async (c) => {
    const record = must(
      await c.db.get("fileRecords", fileId),
      "target file record missing",
    );
    const claims = await c.db
      .query("fileClaims")
      .withIndex("by_file", (q) => q.eq("fileId", fileId))
      .collect();
    claims.sort(compareClaims);
    const tasks = await c.db
      .query("moderationTasks")
      .withIndex("by_target_status", (q) =>
        q.eq("targetType", "fileRecord").eq("targetId", fileId),
      )
      .collect();
    tasks.sort(
      (a, b) =>
        a._creationTime - b._creationTime ||
        (a._id < b._id ? -1 : a._id > b._id ? 1 : 0),
    );
    return {
      record,
      claims,
      tasks,
      blobExists: (await c.storage.get(record.storageId)) !== null,
    };
  });
}

function claimsForFile(
  snapshot: SimSnapshot,
  fileId: Id<"fileRecords">,
): Array<Doc<"fileClaims">> {
  return snapshot.claims.filter((claim) => claim.fileId === fileId);
}

function tasksForFile(
  snapshot: SimSnapshot,
  fileId: Id<"fileRecords">,
): Array<Doc<"moderationTasks">> {
  return snapshot.tasks.filter((task) => task.targetId === fileId);
}

function pointerTask(
  snapshot: SimSnapshot,
  record: Doc<"fileRecords">,
): Doc<"moderationTasks"> | undefined {
  if (record.moderationTaskId === undefined) return undefined;
  return snapshot.tasks.find((task) => task._id === record.moderationTaskId);
}

function expectedEligible(
  record: Doc<"fileRecords">,
  allowSkipped: boolean,
): boolean {
  return (
    record.status !== "flagged" &&
    (record.moderationStatus === "clean" ||
      (allowSkipped && record.moderationStatus === "skipped"))
  );
}

// `allowSkipped` must mirror ALLOW_UNMODERATED_FILES at assertion
// time: `isFileEligible` reads that env flag live, and only an
// explicit skipped-bypass makes skipped files eligible/servable.
function assertInvariants(
  snapshot: SimSnapshot,
  where: string,
  allowSkipped: boolean,
): void {
  const recordsById = new Map(
    snapshot.records.map((record) => [record._id, record]),
  );
  const tasksById = new Map(snapshot.tasks.map((task) => [task._id, task]));

  for (const record of snapshot.records) {
    const at = `${where} file ${record.originalName}`;
    const flagged =
      record.status === "flagged" || record.moderationStatus === "flagged";
    if (record.status === "flagged") {
      expect(
        record.moderationStatus,
        `${at}: flagged status implies flagged moderation`,
      ).toBe("flagged");
    }
    const eligible = expectedEligible(record, allowSkipped);
    expect(isFileEligible(record), `${at}: isFileEligible`).toBe(eligible);

    // Servable surface: flagged records resolve to no ref at all;
    // other records resolve to a ref whose URL is present iff the
    // record is eligible (clean, or skipped under explicit bypass).
    expect(
      snapshot.refMissingByFileId.get(record._id),
      `${at}: ref missing iff flagged`,
    ).toBe(flagged);
    if (!flagged) {
      const url = snapshot.refUrlByFileId.get(record._id);
      expect(
        typeof url === "string" && url.length > 0,
        `${at}: servable iff eligible`,
      ).toBe(eligible);
    }
    const row = must(
      snapshot.statusByFileId.get(record._id),
      `${at}: status row present`,
    );
    expect(row.eligible, `${at}: status DTO eligible`).toBe(eligible);
    expect(row.status, `${at}: status DTO status`).toBe(record.status);
    expect(row.moderationStatus, `${at}: status DTO moderationStatus`).toBe(
      record.moderationStatus,
    );

    // Refcount: claimed iff >= 1 live claim row (flagged records in
    // this scenario were never claimed, so they hold no rows); the
    // legacy projection mirrors the oldest remaining claim.
    const claims = claimsForFile(snapshot, record._id);
    expect(
      new Set(
        claims.map((claim) => `${claim.claimedByType}\0${claim.claimedById}`),
      ).size,
      `${at}: at most one claim row per entity`,
    ).toBe(claims.length);
    if (flagged) {
      expect(claims, `${at}: flagged holds no claims`).toHaveLength(0);
    } else {
      expect(record.status === "claimed", `${at}: claimed iff >=1 claim`).toBe(
        claims.length >= 1,
      );
      const oldest = claims[0];
      if (oldest !== undefined) {
        expect(record.claimedByType, `${at}: legacy type == oldest claim`).toBe(
          oldest.claimedByType,
        );
        expect(record.claimedById, `${at}: legacy id == oldest claim`).toBe(
          oldest.claimedById,
        );
      } else {
        expect(
          record.claimedByType,
          `${at}: unclaimed legacy type cleared`,
        ).toBeUndefined();
        expect(
          record.claimedById,
          `${at}: unclaimed legacy id cleared`,
        ).toBeUndefined();
      }
    }

    // Moderation pointer: when set it must reference a live
    // fileRecord task for this record whose status mirrors the
    // record (a superseded task is never the pointer — retry/abandon
    // repoints or clears; purge clears pointers to deleted tasks).
    // When cleared, no pending task may exist for the record.
    const tasks = tasksForFile(snapshot, record._id);
    const pending = tasks.filter((task) => task.status === "pending");
    expect(
      pending.length,
      `${at}: at most one pending task`,
    ).toBeLessThanOrEqual(1);
    for (const task of tasks) {
      expect(task.targetType, `${at}: task target type`).toBe("fileRecord");
      if (task.status !== "pending") {
        expect(task.leaseUntil, `${at}: terminal task lease cleared`).toBe(
          undefined,
        );
        expect(task.texts, `${at}: terminal task texts cleared`).toEqual([]);
      }
    }
    if (record.moderationTaskId !== undefined) {
      const task = must(
        tasksById.get(record.moderationTaskId),
        `${at}: pointer task exists`,
      );
      expect(task.targetId, `${at}: pointer task target`).toBe(record._id);
      expect(task.status, `${at}: pointer task not superseded`).not.toBe(
        "superseded",
      );
      if (task.status === "pending") {
        expect(
          record.moderationStatus,
          `${at}: pending task => pending record`,
        ).toBe("pending");
        expect(pending[0]?._id, `${at}: pending task is the pointer`).toBe(
          task._id,
        );
      } else {
        expect(
          record.moderationStatus,
          `${at}: terminal task mirrors record`,
        ).toBe(task.status);
      }
    } else {
      expect(pending, `${at}: cleared pointer => no pending task`).toHaveLength(
        0,
      );
    }
  }

  for (const claim of snapshot.claims) {
    expect(
      recordsById.has(claim.fileId),
      `${where}: claim row file exists`,
    ).toBe(true);
  }

  // Blob safety: a missing blob is only acceptable when every record
  // referencing it is flagged (flagged sole-owner deletion). A live
  // (non-flagged) sibling must never lose its blob.
  const byStorage = new Map<Id<"_storage">, Array<Doc<"fileRecords">>>();
  for (const record of snapshot.records) {
    const group = byStorage.get(record.storageId) ?? [];
    group.push(record);
    byStorage.set(record.storageId, group);
  }
  for (const [storageId, group] of byStorage) {
    if (snapshot.blobExistsByStorageId.get(storageId) === false) {
      for (const record of group) {
        expect(
          record.status === "flagged" && record.moderationStatus === "flagged",
          `${where}: blob deleted only for flagged record ${record.originalName}`,
        ).toBe(true);
      }
    }
  }
}

function classifyClaimError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("already been claimed")) return "already-claimed";
  if (message.includes("flagged")) return "flagged";
  if (message.includes("moderation failed")) return "failed";
  if (message.includes("still being moderated")) return "pending";
  if (message.includes("skipped")) return "skipped";
  if (message.includes("did not upload")) return "unauthorized";
  if (message.includes("different organization")) return "organization";
  return "other";
}

interface FileHandle {
  label: string;
  fileId: Id<"fileRecords">;
  storageId: Id<"_storage">;
  mime: string;
  markerKind: MarkerKind;
  marker: string;
}

interface EntityHandle {
  label: string;
  claimedByType: string;
  claimedById: string;
}

const ENTITY_POOL: EntityHandle[] = [
  {
    label: "entity0",
    claimedByType: "catalogResource",
    claimedById: "sim-res-0",
  },
  { label: "entity1", claimedByType: "booking", claimedById: "sim-booking-0" },
  { label: "entity2", claimedByType: "chatMessage", claimedById: "sim-msg-0" },
];

interface OpOutcome {
  kind: string;
  file?: FileHandle;
  entityLabel?: string;
  mime?: string;
  markerKind?: MarkerKind;
  advanceMs?: number;
  providerCalls?: number;
  result?: string;
  errorKind?: string;
  released?: number;
  deleted?: number;
}

interface FinalFile {
  label: string;
  mime: string;
  markerKind: MarkerKind;
  status: string;
  moderationStatus: string;
  eligible: boolean;
  claims: number;
  taskStatus: string | null;
  taskAttempts: number | null;
  hasPointer: boolean;
  blobExists: boolean;
}

interface FinalSnapshot {
  files: FinalFile[];
  totals: {
    files: number;
    clean: number;
    flagged: number;
    failed: number;
    pending: number;
    skipped: number;
    claims: number;
    tasks: number;
  };
}

interface ScenarioResult {
  hash: string;
  finalSnapshot: FinalSnapshot;
  coverage: Record<string, number>;
}

async function createOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function runScenario(seed: number): Promise<ScenarioResult> {
  return withFakeClock(CLOCK_START, async () =>
    withEnv(DURABLE_ENV, async () => {
      const rng = createSeededRng(seed);
      const trace = new TraceRecorder();
      const providerCounts = new Map<string, number>();
      const consoleSpy = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});
      try {
        return await runScenarioBody(rng, trace, providerCounts);
      } finally {
        consoleSpy.mockRestore();
      }
    }),
  );
}

async function runScenarioBody(
  rng: () => number,
  trace: TraceRecorder,
  providerCounts: Map<string, number>,
): Promise<ScenarioResult> {
  // Deterministic fake provider keyed by the content marker found in
  // the moderation inputs (filename text is always input[0]; text
  // modes also carry the marker in the decoded sample).
  openaiMock.create.mockReset();
  openaiMock.create.mockImplementation(
    async (request: { input: unknown[] }) => {
      const haystack = JSON.stringify(request.input);
      const match = /zz(clean|flagged|flaky|dead)zz-file(\d+)/.exec(haystack);
      const kind = match?.[1] ?? "clean";
      const token = match?.[0] ?? "zzcleanzz-file?";
      const calls = (providerCounts.get(token) ?? 0) + 1;
      providerCounts.set(token, calls);
      if (kind === "flaky" && calls === 1) {
        throw new Error("provider 503 transient sim");
      }
      if (kind === "dead" && calls <= 3) {
        throw new Error("provider 503 transient sim");
      }
      const flagged = kind === "flagged";
      return {
        results: request.input.map(() => ({
          flagged,
          categories: flagged ? { violence: true } : {},
        })),
      };
    },
  );

  const ctx = await setupUsers();
  const organizationId = await createOrg(ctx, "Sim Files Moderation Org");
  let offsetMs = 0;
  const handles: FileHandle[] = [];

  const loadAndAssert = async (where: string): Promise<SimSnapshot> => {
    const snapshot = await loadSnapshot(ctx);
    assertInvariants(snapshot, where, false);
    return snapshot;
  };

  const advanceClock = (ms: number): void => {
    if (!Number.isSafeInteger(ms) || ms <= 0) {
      throw new Error(`advanceClock requires positive integer ms: ${ms}`);
    }
    vi.advanceTimersByTime(ms);
    offsetMs += ms;
    expect(Date.now(), "fake clock offset").toBe(CLOCK_START + offsetMs);
  };

  const poolEntity = (index: number): EntityHandle =>
    must(ENTITY_POOL[index], `missing entity ${index}`);
  const handleAt = (index: number): FileHandle =>
    must(handles[index], `missing file handle ${index}`);

  async function uploadOp(markerKind: MarkerKind): Promise<OpOutcome> {
    const spec = pick(rng, MIME_SPECS);
    const ordinal = handles.length;
    const marker = `zz${markerKind}zz-file${ordinal}`;
    const fillerLen = randInt(rng, 8, 48);
    const filler: Filler = {
      text: Array.from({ length: fillerLen }, () => pick(rng, TEXT_CHARS)).join(
        "",
      ),
      bytes: Uint8Array.from({ length: fillerLen }, () => randInt(rng, 0, 255)),
    };
    const bytes = spec.build(marker, filler);
    const storageId = await ctx.t.run((c) =>
      c.storage.store(
        new Blob([bytes.slice().buffer as ArrayBuffer], { type: spec.mime }),
      ),
    );
    const tracked = await ctx.tMaker.action(
      api.filesGateway.files.trackUpload,
      {
        originalName: `${marker}.${spec.ext}`,
        upload: storageId,
        size: bytes.length,
        type: spec.mime,
      },
    );
    const handle: FileHandle = {
      label: `file${ordinal}`,
      fileId: tracked.fileId as Id<"fileRecords">,
      storageId,
      mime: spec.mime,
      markerKind,
      marker,
    };
    handles.push(handle);
    const state = await loadTargetState(ctx, handle.fileId);
    expect(
      state.record.moderationStatus,
      `${handle.label}: tracked pending with provider key`,
    ).toBe("pending");
    expect(
      state.record.moderationTaskId,
      `${handle.label}: durable task pointer set`,
    ).toBeDefined();
    expect(state.record.mimeType, `${handle.label}: mime`).toBe(spec.mime);
    return {
      kind: "upload",
      file: handle,
      mime: spec.mime,
      markerKind,
      result: "tracked",
    };
  }

  async function runWorkerOp(
    handle: FileHandle,
    advanceWhenDue: boolean,
  ): Promise<OpOutcome> {
    let pre = await loadTargetState(ctx, handle.fileId);
    const taskId = must(
      pre.record.moderationTaskId,
      `${handle.label}: runWorker requires a task pointer`,
    );
    let task = must(
      pre.tasks.find((row) => row._id === taskId),
      `${handle.label}: pointer task present`,
    );
    let advanceMs = 0;
    if (advanceWhenDue) {
      const dueAt = Math.max(task.nextAttemptAt, task.leaseUntil ?? 0);
      if (dueAt > Date.now()) {
        advanceMs = dueAt - Date.now() + 1_000;
        advanceClock(advanceMs);
        pre = await loadTargetState(ctx, handle.fileId);
        task = must(
          pre.tasks.find((row) => row._id === taskId),
          `${handle.label}: pointer task present after advance`,
        );
      }
    } else {
      // Fresh-task nextAttemptAt can sit a few transaction-clock ms
      // ahead of the test-side fake Date; advance past the stored
      // due time (minimum 1s) to clear that skew without unblocking
      // an active lease (60s) or a backoff (>=30s).
      advanceMs = Math.max(1_000, task.nextAttemptAt - Date.now() + 1_000);
      advanceClock(advanceMs);
      pre = await loadTargetState(ctx, handle.fileId);
      task = must(
        pre.tasks.find((row) => row._id === taskId),
        `${handle.label}: pointer task present after advance`,
      );
    }
    const now = Date.now();
    const willProcess =
      task.status === "pending" &&
      task.nextAttemptAt <= now &&
      !(task.leaseUntil !== undefined && task.leaseUntil > now);
    const providerBefore = providerCounts.get(handle.marker) ?? 0;
    await ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
      fileId: handle.fileId,
      taskId,
    });
    const providerAfter = providerCounts.get(handle.marker) ?? 0;
    const post = await loadTargetState(ctx, handle.fileId);
    const postTask = must(
      post.tasks.find((row) => row._id === taskId),
      `${handle.label}: task present after worker`,
    );
    if (willProcess) {
      expect(
        providerAfter,
        `${handle.label}: processed worker calls provider once ` +
          `(mime=${handle.mime} task=${postTask.status}/${postTask.categories ?? ""}/${postTask.lastError ?? ""} ` +
          `record=${post.record.moderationStatus}/${post.record.moderationCategories ?? ""})`,
      ).toBe(providerBefore + 1);
      switch (handle.markerKind) {
        case "clean":
          expect(post.record.moderationStatus, `${handle.label}: clean`).toBe(
            "clean",
          );
          expect(postTask.status, `${handle.label}: task clean`).toBe("clean");
          break;
        case "flagged":
          expect(post.record.moderationStatus, `${handle.label}: flagged`).toBe(
            "flagged",
          );
          expect(postTask.status, `${handle.label}: task flagged`).toBe(
            "flagged",
          );
          expect(post.blobExists, `${handle.label}: flagged blob deleted`).toBe(
            false,
          );
          break;
        case "flaky":
          if (providerAfter === 1) {
            expect(
              post.record.moderationStatus,
              `${handle.label}: flaky first attempt pending`,
            ).toBe("pending");
            expect(postTask.status, `${handle.label}: flaky task pending`).toBe(
              "pending",
            );
            // Range, not exact: convex-test transaction timestamps
            // can sit ~1ms ahead of the test-side fake Date.
            expect(
              postTask.nextAttemptAt - Date.now(),
              `${handle.label}: flaky backoff`,
            ).toBeGreaterThanOrEqual(
              must(MODERATION_RETRY_DELAYS_MS[0], "backoff[0]"),
            );
            expect(
              postTask.nextAttemptAt - Date.now(),
              `${handle.label}: flaky backoff bounded`,
            ).toBeLessThanOrEqual(
              must(MODERATION_RETRY_DELAYS_MS[0], "backoff[0]") + 1_000,
            );
          } else {
            expect(
              post.record.moderationStatus,
              `${handle.label}: flaky retry clean`,
            ).toBe("clean");
          }
          break;
        case "dead":
          if (providerAfter <= 2) {
            expect(
              postTask.status,
              `${handle.label}: dead attempt pending`,
            ).toBe("pending");
            expect(postTask.attempts, `${handle.label}: dead attempts`).toBe(
              providerAfter,
            );
            expect(
              postTask.nextAttemptAt - Date.now(),
              `${handle.label}: dead backoff`,
            ).toBeGreaterThanOrEqual(
              must(
                MODERATION_RETRY_DELAYS_MS[providerAfter - 1],
                "dead backoff",
              ),
            );
            expect(
              postTask.nextAttemptAt - Date.now(),
              `${handle.label}: dead backoff bounded`,
            ).toBeLessThanOrEqual(
              must(
                MODERATION_RETRY_DELAYS_MS[providerAfter - 1],
                "dead backoff",
              ) + 1_000,
            );
          } else if (providerAfter === 3) {
            expect(postTask.status, `${handle.label}: dead task failed`).toBe(
              "failed",
            );
            expect(postTask.attempts, `${handle.label}: dead attempts 3`).toBe(
              3,
            );
            expect(
              post.record.moderationStatus,
              `${handle.label}: dead record failed`,
            ).toBe("failed");
          } else {
            expect(
              post.record.moderationStatus,
              `${handle.label}: dead retry clean`,
            ).toBe("clean");
            expect(postTask.status, `${handle.label}: retry task clean`).toBe(
              "clean",
            );
          }
          break;
      }
    } else {
      expect(
        providerAfter,
        `${handle.label}: unclaimed worker makes no provider call`,
      ).toBe(providerBefore);
      expect(
        post.record.moderationStatus,
        `${handle.label}: unclaimed worker leaves record`,
      ).toBe(pre.record.moderationStatus);
      expect(
        postTask.attempts,
        `${handle.label}: unclaimed worker leaves attempts`,
      ).toBe(task.attempts);
    }
    return {
      kind: "runWorker",
      file: handle,
      advanceMs: advanceMs > 0 ? advanceMs : undefined,
      providerCalls: providerAfter,
      result: willProcess ? "processed" : "not-claimed",
    };
  }

  async function claimOp(
    handle: FileHandle,
    entity: EntityHandle,
    expected?:
      | { result: "claimed" }
      | { result: "rejected"; errorKind: string },
  ): Promise<OpOutcome> {
    try {
      const claimed = await ctx.t.run((c) =>
        claimGatewayFileIds(c, {
          fileIds: [handle.fileId],
          claimedByType: entity.claimedByType,
          claimedById: entity.claimedById,
          actorProfileId: ctx.makerId,
          organizationId,
        }),
      );
      expect(claimed, `${handle.label}: claim returns the file`).toHaveLength(
        1,
      );
      if (expected?.result === "rejected") {
        throw new Error(`${handle.label}: expected claim rejection`);
      }
      return {
        kind: "claim",
        file: handle,
        entityLabel: entity.label,
        result: "claimed",
      };
    } catch (error) {
      if (error instanceof Error && error.message.includes("expected claim")) {
        throw error;
      }
      const errorKind = classifyClaimError(error);
      expect(errorKind, `${handle.label}: unexpected claim error`).not.toBe(
        "other",
      );
      if (expected?.result === "claimed") {
        throw new Error(
          `${handle.label}: expected claim success, got ${errorKind}`,
        );
      }
      if (expected?.result === "rejected") {
        expect(errorKind, `${handle.label}: rejection kind`).toBe(
          expected.errorKind,
        );
      }
      return {
        kind: "claimRejected",
        file: handle,
        entityLabel: entity.label,
        result: "rejected",
        errorKind,
      };
    }
  }

  async function releaseOp(
    handle: FileHandle,
    entity: {
      claimedByType: string;
      claimedById: string;
      label?: string;
    },
    expectedReleased?: number,
  ): Promise<OpOutcome> {
    const released = await ctx.t.run((c) =>
      releaseGatewayFileClaims(c, {
        fileIds: [handle.fileId],
        claimedByType: entity.claimedByType,
        claimedById: entity.claimedById,
      }),
    );
    if (expectedReleased !== undefined) {
      expect(released, `${handle.label}: released count`).toBe(
        expectedReleased,
      );
    }
    return {
      kind: "release",
      file: handle,
      entityLabel: entity.label,
      released,
      result: "released",
    };
  }

  async function leaseOp(handle: FileHandle): Promise<OpOutcome> {
    const pre = await loadTargetState(ctx, handle.fileId);
    const taskId = must(
      pre.record.moderationTaskId,
      `${handle.label}: lease requires a task pointer`,
    );
    const claim = await ctx.t.mutation(
      internal.content.moderationQueue.claimModerationTask,
      { taskId, now: Date.now(), leaseMs: LEASE_MS },
    );
    if (!claim.claimed) {
      throw new Error(`${handle.label}: expected moderation lease claim`);
    }
    expect(claim.leaseUntil, `${handle.label}: lease deadline`).toBe(
      Date.now() + LEASE_MS,
    );
    return {
      kind: "leaseModeration",
      file: handle,
      result: `leased-${LEASE_MS}`,
    };
  }

  async function retryFailedOp(handle: FileHandle): Promise<OpOutcome> {
    const pre = await loadTargetState(ctx, handle.fileId);
    expect(
      pre.record.moderationStatus,
      `${handle.label}: retry requires failed record`,
    ).toBe("failed");
    const oldTaskId = must(
      pre.record.moderationTaskId,
      `${handle.label}: failed record keeps its task pointer`,
    );
    const result = await ctx.tMaker.mutation(
      api.filesGateway.admin.retryFileModeration,
      { fileId: handle.fileId },
    );
    expect(result, `${handle.label}: retry scheduled`).toEqual({
      fileId: handle.fileId,
      scheduled: true,
    });
    const post = await loadTargetState(ctx, handle.fileId);
    expect(
      post.record.moderationStatus,
      `${handle.label}: retry reopens pending`,
    ).toBe("pending");
    expect(
      post.record.moderationTaskId,
      `${handle.label}: retry repoints task`,
    ).not.toBe(oldTaskId);
    const oldTask = must(
      post.tasks.find((row) => row._id === oldTaskId),
      `${handle.label}: old task retained as superseded`,
    );
    expect(oldTask.status, `${handle.label}: old task superseded`).toBe(
      "superseded",
    );
    return {
      kind: "retryFailed",
      file: handle,
      result: "scheduled",
    };
  }

  async function purgeOp(): Promise<OpOutcome> {
    const pre = await loadSnapshot(ctx);
    const now = Date.now();
    const terminal = new Set([
      "clean",
      "flagged",
      "failed",
      "skipped",
      "superseded",
    ]);
    const expectedDeleted = pre.tasks.filter(
      (task) => terminal.has(task.status) && task._creationTime < now,
    ).length;
    const result = await ctx.t.mutation(
      internal.content.moderationQueue.purgeModerationTasks,
      { maxAgeMs: 0, limit: 100 },
    );
    expect(result.deleted, "purge deleted count").toBe(expectedDeleted);
    return {
      kind: "purgeModerationTasks",
      deleted: result.deleted,
      result: "purged",
    };
  }

  async function fillerStep(): Promise<OpOutcome> {
    const snapshot = await loadSnapshot(ctx);
    const recordOf = (handle: FileHandle): Doc<"fileRecords"> =>
      must(
        snapshot.records.find((row) => row._id === handle.fileId),
        `filler record ${handle.label} missing`,
      );
    const pendingHandles = handles.filter(
      (handle) => recordOf(handle).moderationStatus === "pending",
    );
    const eligibleUnclaimed = handles.filter(
      (handle) =>
        expectedEligible(recordOf(handle), false) &&
        claimsForFile(snapshot, handle.fileId).length === 0,
    );
    const heldHandles = handles.filter(
      (handle) => claimsForFile(snapshot, handle.fileId).length > 0,
    );
    const failedHandles = handles.filter(
      (handle) => recordOf(handle).moderationStatus === "failed",
    );
    const hasTerminalTask = snapshot.tasks.some(
      (task) => task.status !== "pending",
    );

    type FillerKind =
      | "upload"
      | "runWorker"
      | "claimEligible"
      | "claimAny"
      | "releaseHeld"
      | "retryFailed"
      | "purgeTasks"
      | "advanceClock";
    const weighted: FillerKind[] = [];
    const offer = (kind: FillerKind, weight: number, eligible: boolean) => {
      if (!eligible) return;
      for (let i = 0; i < weight; i++) weighted.push(kind);
    };
    offer("upload", 2, handles.length < MAX_UPLOADS);
    offer("runWorker", 3, pendingHandles.length > 0);
    offer("claimEligible", 3, eligibleUnclaimed.length > 0);
    offer("claimAny", 1, handles.length > 0);
    offer("releaseHeld", 2, heldHandles.length > 0);
    offer("retryFailed", 2, failedHandles.length > 0);
    offer("purgeTasks", 1, hasTerminalTask);
    offer("advanceClock", 1, true);

    const kind = pick(rng, weighted);
    switch (kind) {
      case "upload": {
        const markerKind: MarkerKind = chance(rng, 0.3)
          ? "flagged"
          : chance(rng, 0.25)
            ? "flaky"
            : "clean";
        return uploadOp(markerKind);
      }
      case "runWorker":
        return runWorkerOp(pick(rng, pendingHandles), true);
      case "claimEligible":
        return claimOp(pick(rng, eligibleUnclaimed), pick(rng, ENTITY_POOL), {
          result: "claimed",
        });
      case "claimAny":
        return claimOp(pick(rng, handles), pick(rng, ENTITY_POOL));
      case "releaseHeld": {
        const handle = pick(rng, heldHandles);
        const oldest = must(
          claimsForFile(snapshot, handle.fileId)[0],
          "held handle has a claim",
        );
        const known = ENTITY_POOL.find(
          (entity) =>
            entity.claimedByType === oldest.claimedByType &&
            entity.claimedById === oldest.claimedById,
        );
        return releaseOp(
          handle,
          known ?? {
            claimedByType: oldest.claimedByType,
            claimedById: oldest.claimedById,
          },
          1,
        );
      }
      case "retryFailed":
        return retryFailedOp(pick(rng, failedHandles));
      case "purgeTasks":
        return purgeOp();
      case "advanceClock": {
        const ms = pick(rng, [1_000, 5_000, 31_000, 61_000, 121_000]);
        advanceClock(ms);
        return { kind: "advanceClock", advanceMs: ms, result: "advanced" };
      }
    }
  }

  const backbone: Array<() => Promise<OpOutcome>> = [
    async () => uploadOp("clean"), // file0
    async () => uploadOp("flagged"), // file1
    async () => uploadOp("flaky"), // file2
    async () => uploadOp("clean"), // file3 (lease subject)
    async () => uploadOp("dead"), // file4
    async () => runWorkerOp(handleAt(0), false),
    async () => runWorkerOp(handleAt(1), false),
    async () => runWorkerOp(handleAt(2), false),
    async () => runWorkerOp(handleAt(2), true),
    async () => claimOp(handleAt(0), poolEntity(0), { result: "claimed" }),
    async () =>
      claimOp(handleAt(0), poolEntity(1), {
        result: "rejected",
        errorKind: "already-claimed",
      }),
    async () => claimOp(handleAt(2), poolEntity(0), { result: "claimed" }),
    async () => runWorkerOp(handleAt(4), false),
    async () => runWorkerOp(handleAt(4), true),
    async () => runWorkerOp(handleAt(4), true),
    async () => retryFailedOp(handleAt(4)),
    async () => runWorkerOp(handleAt(4), false),
    async () => leaseOp(handleAt(3)),
    async () => runWorkerOp(handleAt(3), false),
    async () => runWorkerOp(handleAt(3), true),
    async () => releaseOp(handleAt(0), poolEntity(0), 1),
    async () => claimOp(handleAt(0), poolEntity(1), { result: "claimed" }),
    async () => purgeOp(),
    async () =>
      claimOp(handleAt(1), poolEntity(0), {
        result: "rejected",
        errorKind: "flagged",
      }),
  ];

  await loadAndAssert("setup");
  trace.record("setup", {
    offsetMs: 0,
    files: 0,
    entities: ENTITY_POOL.length,
  });

  const coverage: Record<string, number> = {};
  for (let step = 0; step < OP_COUNT; step++) {
    const backboneStep = backbone[step];
    const outcome =
      backboneStep !== undefined ? await backboneStep() : await fillerStep();
    coverage[outcome.kind] = (coverage[outcome.kind] ?? 0) + 1;
    const after = await loadAndAssert(`op-${step}-${outcome.kind}`);
    const targetRecord =
      outcome.file === undefined
        ? undefined
        : after.records.find((row) => row._id === outcome.file?.fileId);
    const targetTask =
      targetRecord === undefined ? undefined : pointerTask(after, targetRecord);
    trace.record(outcome.kind, {
      step,
      offsetMs,
      target:
        outcome.file?.label ??
        (outcome.kind === "purgeModerationTasks" ? "moderationTasks" : "clock"),
      entity: outcome.entityLabel,
      mime: outcome.mime ?? outcome.file?.mime,
      markerKind: outcome.markerKind ?? outcome.file?.markerKind,
      advanceMs: outcome.advanceMs,
      providerCalls: outcome.providerCalls,
      result: outcome.result,
      errorKind: outcome.errorKind,
      released: outcome.released,
      deleted: outcome.deleted,
      recordStatus: targetRecord?.status,
      moderationStatus: targetRecord?.moderationStatus,
      eligible:
        targetRecord === undefined
          ? undefined
          : expectedEligible(targetRecord, false),
      claims:
        targetRecord === undefined
          ? undefined
          : claimsForFile(after, targetRecord._id).length,
      taskStatus: targetTask?.status,
      taskAttempts: targetTask?.attempts,
      blobExists:
        targetRecord === undefined
          ? undefined
          : after.blobExistsByStorageId.get(targetRecord.storageId),
    });
  }

  const final = await loadAndAssert("final");
  const finalSnapshot: FinalSnapshot = {
    files: handles.map((handle) => {
      const record = must(
        final.records.find((row) => row._id === handle.fileId),
        `final record ${handle.label} missing`,
      );
      const task = pointerTask(final, record);
      return {
        label: handle.label,
        mime: handle.mime,
        markerKind: handle.markerKind,
        status: record.status,
        moderationStatus: record.moderationStatus,
        eligible: expectedEligible(record, false),
        claims: claimsForFile(final, handle.fileId).length,
        taskStatus: task?.status ?? null,
        taskAttempts: task?.attempts ?? null,
        hasPointer: record.moderationTaskId !== undefined,
        blobExists: final.blobExistsByStorageId.get(record.storageId) ?? false,
      };
    }),
    totals: {
      files: final.records.length,
      clean: final.records.filter((row) => row.moderationStatus === "clean")
        .length,
      flagged: final.records.filter((row) => row.moderationStatus === "flagged")
        .length,
      failed: final.records.filter((row) => row.moderationStatus === "failed")
        .length,
      pending: final.records.filter((row) => row.moderationStatus === "pending")
        .length,
      skipped: final.records.filter((row) => row.moderationStatus === "skipped")
        .length,
      claims: final.claims.length,
      tasks: final.tasks.length,
    },
  };
  trace.record("final", finalSnapshot);
  return { hash: trace.hash(), finalSnapshot, coverage };
}

describe("seeded files moderation simulation (deterministic)", () => {
  beforeEach(() => {
    openaiMock.create.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("same seed reproduces identical trace hash and final snapshot; different seed diverges", async () => {
    const first = await runScenario(PRIMARY_SEED);
    const second = await runScenario(PRIMARY_SEED);
    expect(second.hash, "same-seed trace hash").toBe(first.hash);
    expect(second.finalSnapshot, "same-seed final invariant snapshot").toEqual(
      first.finalSnapshot,
    );
    console.log(
      `files-moderation-sim seed=${PRIMARY_SEED} hash=${first.hash} coverage=${JSON.stringify(first.coverage)}`,
    );
    expect(first.hash.endsWith(`:${EXPECTED_TRACE_ENTRIES}`)).toBe(true);
    expect(first.hash).toMatch(/^[0-9a-f]{8}:\d+$/);

    // Backbone milestone coverage is seed-independent by construction.
    for (const kind of [
      "upload",
      "runWorker",
      "claim",
      "claimRejected",
      "release",
      "leaseModeration",
      "retryFailed",
      "purgeModerationTasks",
    ]) {
      expect(first.coverage[kind] ?? 0, `coverage for ${kind}`).toBeGreaterThan(
        0,
      );
    }
    const markerKinds = new Set(
      first.finalSnapshot.files.map((file) => file.markerKind),
    );
    for (const markerKind of ["clean", "flagged", "flaky", "dead"] as const) {
      expect(markerKinds.has(markerKind), `marker coverage ${markerKind}`).toBe(
        true,
      );
    }
    expect(first.finalSnapshot.files.length).toBeGreaterThanOrEqual(5);
    expect(first.finalSnapshot.files.length).toBeLessThanOrEqual(MAX_UPLOADS);
    expect(
      first.finalSnapshot.files.some((file) => file.blobExists),
      "live blobs survive",
    ).toBe(true);
    expect(
      first.finalSnapshot.files.some(
        (file) => file.markerKind === "flagged" && file.blobExists === false,
      ),
      "flagged sole-owner blob deleted",
    ).toBe(true);

    const alt = await runScenario(ALT_SEED);
    console.log(
      `files-moderation-sim seed=${ALT_SEED} hash=${alt.hash} coverage=${JSON.stringify(alt.coverage)}`,
    );
    expect(alt.hash, "different-seed trace hash diverges").not.toBe(first.hash);
    expect(alt.hash.endsWith(`:${EXPECTED_TRACE_ENTRIES}`)).toBe(true);
  }, 120_000);
});

describe("files moderation simulation: explicit skipped-bypass", () => {
  beforeEach(() => {
    openaiMock.create.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const PNG_BYTES = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00,
  ]);

  async function storePng(ctx: Ctx): Promise<Id<"_storage">> {
    return await ctx.t.run((c) =>
      c.storage.store(
        new Blob([PNG_BYTES.slice().buffer as ArrayBuffer], {
          type: "image/png",
        }),
      ),
    );
  }

  test("skipped files stay hidden without the bypass and become servable only with ALLOW_UNMODERATED_FILES=true", async () => {
    await withFakeClock(CLOCK_START, async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Sim Skipped Bypass Org");
      const entity = must(ENTITY_POOL[0], "entity0 missing");

      // No provider key, no bypass: upload settles skipped with no
      // task, hidden and unclaimable (fail closed).
      const skippedFileId = await withEnv(
        {
          OPENAI_API_KEY: undefined,
          ALLOW_UNMODERATED_FILES: undefined,
          ALLOW_UNMODERATED_TEXT: undefined,
        },
        async () => {
          const storageId = await storePng(ctx);
          const tracked = await ctx.tMaker.action(
            api.filesGateway.files.trackUpload,
            {
              originalName: "skipped-bypass.png",
              upload: storageId,
              size: PNG_BYTES.length,
              type: "image/png",
            },
          );
          return tracked.fileId as Id<"fileRecords">;
        },
      );
      let snapshot = await loadSnapshot(ctx);
      assertInvariants(snapshot, "skipped-no-bypass", false);
      let record = must(
        snapshot.records.find((row) => row._id === skippedFileId),
        "skipped record",
      );
      expect(record.moderationStatus).toBe("skipped");
      expect(record.moderationTaskId).toBeUndefined();
      expect(isFileEligible(record)).toBe(false);
      await expect(
        ctx.tMaker.query(api.filesGateway.files.getFileUrl, {
          fileId: skippedFileId,
        }),
      ).rejects.toThrow(/not available/);
      await expect(
        ctx.t.run((c) =>
          claimGatewayFileIds(c, {
            fileIds: [skippedFileId],
            claimedByType: entity.claimedByType,
            claimedById: entity.claimedById,
            actorProfileId: ctx.makerId,
            organizationId,
          }),
        ),
      ).rejects.toThrow(/skipped/);

      // Explicit bypass only: the same skipped record becomes
      // eligible/servable and claimable.
      await withEnv({ ALLOW_UNMODERATED_FILES: "true" }, async () => {
        snapshot = await loadSnapshot(ctx);
        assertInvariants(snapshot, "skipped-bypass-on", true);
        record = must(
          snapshot.records.find((row) => row._id === skippedFileId),
          "skipped record under bypass",
        );
        expect(isFileEligible(record)).toBe(true);
        await expect(
          ctx.tMaker.query(api.filesGateway.files.getFileUrl, {
            fileId: skippedFileId,
          }),
        ).resolves.toEqual(expect.any(String));
        await ctx.t.run((c) =>
          claimGatewayFileIds(c, {
            fileIds: [skippedFileId],
            claimedByType: entity.claimedByType,
            claimedById: entity.claimedById,
            actorProfileId: ctx.makerId,
            organizationId,
          }),
        );
      });
      snapshot = await loadSnapshot(ctx);
      assertInvariants(snapshot, "skipped-bypass-claimed", false);
      record = must(
        snapshot.records.find((row) => row._id === skippedFileId),
        "claimed skipped record",
      );
      expect(record).toMatchObject({
        status: "claimed",
        moderationStatus: "skipped",
        claimedByType: entity.claimedByType,
        claimedById: entity.claimedById,
      });
      expect(isFileEligible(record)).toBe(false);
      await expect(
        ctx.tMaker.query(api.filesGateway.files.getFileUrl, {
          fileId: skippedFileId,
        }),
      ).rejects.toThrow(/not available/);

      // Queued with a key, then processed without one: the durable
      // task settles skipped (pointer retained), hidden without the
      // bypass and servable with it.
      const queuedFileId = await withEnv(DURABLE_ENV, async () => {
        const storageId = await storePng(ctx);
        const tracked = await ctx.tMaker.action(
          api.filesGateway.files.trackUpload,
          {
            originalName: "queued-then-skipped.png",
            upload: storageId,
            size: PNG_BYTES.length,
            type: "image/png",
          },
        );
        return tracked.fileId as Id<"fileRecords">;
      });
      const queuedState = await loadTargetState(ctx, queuedFileId);
      const queuedTaskId = must(
        queuedState.record.moderationTaskId,
        "queued task pointer",
      );
      const queuedNextAttemptAt = must(
        queuedState.tasks.find((row) => row._id === queuedTaskId),
        "queued task present",
      ).nextAttemptAt;
      // Advance past any transaction-clock skew on nextAttemptAt so
      // the manual worker's lease claim is due.
      vi.advanceTimersByTime(
        Math.max(1_000, queuedNextAttemptAt - Date.now() + 1_000),
      );
      await withEnv({ OPENAI_API_KEY: undefined }, async () => {
        await ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
          fileId: queuedFileId,
          taskId: queuedTaskId,
        });
      });
      expect(openaiMock.create).not.toHaveBeenCalled();
      const queuedTask = must(
        (await loadTargetState(ctx, queuedFileId)).tasks[0],
        "queued task after worker",
      );
      expect(queuedTask).toMatchObject({
        status: "skipped",
        texts: [],
      });
      expect(queuedTask.leaseUntil).toBeUndefined();
      snapshot = await loadSnapshot(ctx);
      assertInvariants(snapshot, "queued-skipped", false);
      record = must(
        snapshot.records.find((row) => row._id === queuedFileId),
        "queued skipped record",
      );
      expect(record).toMatchObject({
        moderationStatus: "skipped",
        moderationTaskId: queuedTaskId,
      });
      expect(isFileEligible(record)).toBe(false);
      await withEnv({ ALLOW_UNMODERATED_FILES: "true" }, async () => {
        snapshot = await loadSnapshot(ctx);
        assertInvariants(snapshot, "queued-skipped-bypass-on", true);
        await expect(
          ctx.tMaker.query(api.filesGateway.files.getFileUrl, {
            fileId: queuedFileId,
          }),
        ).resolves.toEqual(expect.any(String));
      });
    });
  });
});
