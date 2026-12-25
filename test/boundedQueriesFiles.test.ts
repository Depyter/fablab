import { readFileSync } from "node:fs";
import path from "node:path";
import { ConvexError } from "convex/values";
import { describe, expect, test } from "vitest";
import type { Id } from "../convex/_generated/dataModel";
import {
  listFileClaimsForEntity,
  listFileClaimsForFile,
  listFileClaimsForOrganization,
  releaseFileClaimsForEntity,
  releaseGatewayFileClaimsByStorageIds,
  resolveFileRefForStorageId,
} from "../convex/filesGateway/claims";
import {
  applyFileModeration,
  listFileRecordsByStorageId,
  trackUpload,
} from "../convex/filesGateway/service/files";
import { assertBoundedRows } from "../convex/lib/boundedRows";

const REPO_ROOT = process.cwd();

function readSource(relativePath: string): string {
  return readFileSync(path.resolve(REPO_ROOT, relativePath), "utf8");
}

interface RecordedQuery {
  table: string;
  index: string;
  eqs: Record<string, unknown>;
  take: number;
}

interface StubState {
  queries: RecordedQuery[];
  patches: Array<{ table: string; id: string; value: unknown }>;
  deletes: Array<{ table: string; id: string }>;
  inserts: Array<{ table: string; value: unknown }>;
  storageDeletes: string[];
  storageUrls: string[];
}

type QueryRows = (
  table: string,
  index: string,
  eqs: Record<string, unknown>,
) => Array<Record<string, unknown>>;

interface StubOptions {
  getRecord?: (table: string, id: string) => Record<string, unknown> | null;
}

interface StubQueryBuilder {
  eq(field: string, value: unknown): StubQueryBuilder;
}

interface StubQueryChain {
  withIndex(
    index: string,
    cb?: (q: StubQueryBuilder) => unknown,
  ): StubQueryChain;
  order(direction: "asc" | "desc"): StubQueryChain;
  filter(...args: unknown[]): StubQueryChain;
  take(count: number): Promise<Array<Record<string, unknown>>>;
  first(): Promise<Record<string, unknown> | null>;
  collect(): Promise<Array<Record<string, unknown>>>;
}

function createStubCtx<T>(
  queryRows: QueryRows,
  options: StubOptions = {},
): { ctx: T; state: StubState } {
  const state: StubState = {
    queries: [],
    patches: [],
    deletes: [],
    inserts: [],
    storageDeletes: [],
    storageUrls: [],
  };

  const makeChain = (
    table: string,
    index: string,
    eqs: Record<string, unknown>,
  ): StubQueryChain => {
    const chain: StubQueryChain = {
      withIndex(_index) {
        return chain;
      },
      order() {
        return chain;
      },
      filter() {
        return chain;
      },
      async take(count) {
        state.queries.push({ table, index, eqs: { ...eqs }, take: count });
        return queryRows(table, index, eqs).slice(0, count);
      },
      async first() {
        state.queries.push({ table, index, eqs: { ...eqs }, take: 1 });
        return queryRows(table, index, eqs)[0] ?? null;
      },
      async collect() {
        throw new Error(`Unexpected unbounded .collect() on ${table}#${index}`);
      },
    };
    return chain;
  };

  const makeQuery = (
    table: string,
  ): StubQueryChain & {
    withIndex(
      index: string,
      cb?: (q: StubQueryBuilder) => unknown,
    ): StubQueryChain;
  } => {
    const root: StubQueryChain & {
      withIndex(
        index: string,
        cb?: (q: StubQueryBuilder) => unknown,
      ): StubQueryChain;
    } = {
      ...makeChain(table, "", {}),
      withIndex(index, cb) {
        const eqs: Record<string, unknown> = {};
        const builder: StubQueryBuilder = {
          eq(field, value) {
            eqs[field] = value;
            return builder;
          },
        };
        cb?.(builder);
        return makeChain(table, index, eqs);
      },
    };
    return root;
  };

  const db = {
    query(table: string) {
      return makeQuery(table);
    },
    async get(table: string, id: string) {
      return options.getRecord?.(table, id) ?? null;
    },
    async patch(table: string, id: string, value: unknown) {
      state.patches.push({ table, id, value });
    },
    async delete(table: string, id: string) {
      state.deletes.push({ table, id });
    },
    async insert(table: string, value: unknown) {
      state.inserts.push({ table, value });
      return `${table}-inserted-${state.inserts.length}`;
    },
  };

  const storage = {
    async delete(storageId: string) {
      state.storageDeletes.push(storageId);
    },
    async getUrl(storageId: string) {
      state.storageUrls.push(storageId);
      return "https://example.test/blob";
    },
  };

  return {
    ctx: { db, storage } as unknown as T,
    state,
  };
}

function makeClaimRow(
  index: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    _id: `claim-${String(index).padStart(4, "0")}`,
    _creationTime: index + 1,
    fileId: `file-${String(index).padStart(4, "0")}`,
    claimedByType: "booking",
    claimedById: "entity-1",
    createdAt: index + 1,
    ...overrides,
  };
}

function makeFileRecordRow(
  index: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    _id: `file-${String(index).padStart(4, "0")}`,
    _creationTime: index + 1,
    storageId: "storage-1",
    originalName: `file-${String(index).padStart(4, "0")}.png`,
    mimeType: "image/png",
    status: "pending",
    moderationStatus: "clean",
    uploadedBy: "user-1",
    ...overrides,
  };
}

describe("assertBoundedRows shared helper", () => {
  test("returns rows at or below the limit and throws on a lookahead row", () => {
    const rows = [{ id: 1 }, { id: 2 }, { id: 3 }];
    expect(assertBoundedRows(rows, 3, "Test rows")).toBe(rows);
    expect(assertBoundedRows([], 1, "Test rows")).toEqual([]);
    expect(() =>
      assertBoundedRows([...rows, { id: 4 }], 3, "Test rows"),
    ).toThrow(ConvexError);
    expect(() =>
      assertBoundedRows([...rows, { id: 4 }], 3, "Test rows"),
    ).toThrow(/Test rows exceeds the maximum of 3 rows/);
  });

  test("rejects non-positive, fractional, non-finite, and unsafe limits", () => {
    const invalidLimits = [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ];
    for (const limit of invalidLimits) {
      expect(() => assertBoundedRows([], limit, "Test rows")).toThrow(
        "Bounded row limit must be a positive safe integer",
      );
    }
  });
});

describe("filesGateway bounded query static guardrails", () => {
  test("claims.ts and files.ts contain no unbounded .collect() call sites", () => {
    const claimsSource = readSource("convex/filesGateway/service/claims.ts");
    const filesSource = readSource("convex/filesGateway/service/files.ts");
    expect(claimsSource).not.toContain(".collect(");
    expect(filesSource).not.toContain(".collect(");
  });

  test("converted query sites are paired with take(limit + 1) and assertBoundedRows", () => {
    const claimsSource = readSource("convex/filesGateway/service/claims.ts");
    const filesSource = readSource("convex/filesGateway/service/files.ts");
    expect(claimsSource.match(/assertBoundedRows\(/g) ?? []).toHaveLength(7);
    expect(filesSource.match(/assertBoundedRows\(/g) ?? []).toHaveLength(3);
    expect(claimsSource).toContain("MAX_FILE_CLAIMS_PER_FILE + 1");
    expect(claimsSource).toContain("MAX_FILE_CLAIMS_PER_ENTITY + 1");
    expect(claimsSource).toContain("MAX_FILE_CLAIMS_PER_ORGANIZATION + 1");
    expect(filesSource).toContain("MAX_FILE_RECORDS_PER_STORAGE + 1");
  });
});

describe("filesGateway representative row bounds", () => {
  test("listFileRecordsByStorageId caps blobs at 200 records and sorts oldest first", async () => {
    const records = Array.from({ length: 200 }, (_, index) =>
      makeFileRecordRow(index),
    );
    const ok = createStubCtx<Parameters<typeof listFileRecordsByStorageId>[0]>(
      () => [...records].reverse(),
    );
    const result = await listFileRecordsByStorageId(
      ok.ctx,
      "storage-1" as Id<"_storage">,
    );
    expect(result).toHaveLength(200);
    expect(result[0]?._id).toBe("file-0000");
    expect(ok.state.queries[0]?.take).toBe(201);

    const over = createStubCtx<
      Parameters<typeof listFileRecordsByStorageId>[0]
    >(() =>
      Array.from({ length: 201 }, (_, index) => makeFileRecordRow(index)),
    );
    await expect(
      listFileRecordsByStorageId(over.ctx, "storage-1" as Id<"_storage">),
    ).rejects.toThrow(
      /File records for storage blob exceeds the maximum of 200 rows/,
    );
    expect(over.state.queries[0]?.take).toBe(201);
  });

  test("listFileClaimsForEntity caps entity claims at 1000 rows", async () => {
    const atLimit = createStubCtx<
      Parameters<typeof listFileClaimsForEntity>[0]
    >(() => Array.from({ length: 1000 }, (_, index) => makeClaimRow(index)));
    const rows = await listFileClaimsForEntity(atLimit.ctx, {
      claimedByType: "booking",
      claimedById: "entity-1",
    });
    expect(rows).toHaveLength(1000);
    expect(atLimit.state.queries[0]?.take).toBe(1001);

    const over = createStubCtx<Parameters<typeof listFileClaimsForEntity>[0]>(
      () => Array.from({ length: 1001 }, (_, index) => makeClaimRow(index)),
    );
    await expect(
      listFileClaimsForEntity(over.ctx, {
        claimedByType: "booking",
        claimedById: "entity-1",
      }),
    ).rejects.toThrow(
      /File claims for entity exceeds the maximum of 1000 rows/,
    );
    expect(over.state.queries[0]?.take).toBe(1001);
  });

  test("listFileClaimsForFile caps per-file claims at 500 rows", async () => {
    const fileId = "file-0000" as Id<"fileRecords">;
    const atLimit = createStubCtx<Parameters<typeof listFileClaimsForFile>[0]>(
      () =>
        Array.from({ length: 500 }, (_, index) =>
          makeClaimRow(index, { fileId, createdAt: 500 - index }),
        ),
    );
    const rows = await listFileClaimsForFile(atLimit.ctx, fileId);
    expect(rows).toHaveLength(500);
    expect(rows[0]?._creationTime).toBe(500);
    expect(atLimit.state.queries[0]?.take).toBe(501);

    const over = createStubCtx<Parameters<typeof listFileClaimsForFile>[0]>(
      () =>
        Array.from({ length: 501 }, (_, index) =>
          makeClaimRow(index, { fileId }),
        ),
    );
    await expect(listFileClaimsForFile(over.ctx, fileId)).rejects.toThrow(
      /File claims for file exceeds the maximum of 500 rows/,
    );
  });

  test("listFileClaimsForOrganization caps organization claims at 5000 rows", async () => {
    const over = createStubCtx<
      Parameters<typeof listFileClaimsForOrganization>[0]
    >(() => Array.from({ length: 5001 }, (_, index) => makeClaimRow(index)));
    await expect(
      listFileClaimsForOrganization(over.ctx, {
        organizationId: "org-1" as Id<"organizations">,
      }),
    ).rejects.toThrow(
      /File claims for organization exceeds the maximum of 5000 rows/,
    );
    expect(over.state.queries[0]?.take).toBe(5001);
  });

  test("resolveFileRefForStorageId caps storage records at 200 rows", async () => {
    const storageId = "storage-1" as Id<"_storage">;
    const atLimit = createStubCtx<
      Parameters<typeof resolveFileRefForStorageId>[0]
    >(() =>
      Array.from({ length: 200 }, (_, index) =>
        makeFileRecordRow(index, { storageId }),
      ),
    );
    const resolved = await resolveFileRefForStorageId(atLimit.ctx, storageId);
    expect(resolved?.fileId).toBe("file-0000");
    expect(atLimit.state.storageUrls).toEqual([storageId]);
    expect(atLimit.state.queries[0]?.take).toBe(201);

    const over = createStubCtx<
      Parameters<typeof resolveFileRefForStorageId>[0]
    >(() =>
      Array.from({ length: 201 }, (_, index) =>
        makeFileRecordRow(index, { storageId }),
      ),
    );
    await expect(
      resolveFileRefForStorageId(over.ctx, storageId),
    ).rejects.toThrow(
      /File records for storage blob exceeds the maximum of 200 rows/,
    );
    expect(over.state.storageUrls).toEqual([]);
  });

  test("releaseFileClaimsForEntity fails closed before mutation when entity claims exceed 1000", async () => {
    const over = createStubCtx<
      Parameters<typeof releaseFileClaimsForEntity>[0]
    >(() => Array.from({ length: 1001 }, (_, index) => makeClaimRow(index)));
    await expect(
      releaseFileClaimsForEntity(over.ctx, {
        claimedByType: "booking",
        claimedById: "entity-1",
      }),
    ).rejects.toThrow(
      /File claims for entity release exceeds the maximum of 1000 rows/,
    );
    expect(over.state.deletes).toEqual([]);
    expect(over.state.patches).toEqual([]);
    expect(over.state.queries[0]?.take).toBe(1001);
  });

  test("releaseGatewayFileClaimsByStorageIds preflights all blobs before deleting claims", async () => {
    const storageOne = "storage-1" as Id<"_storage">;
    const storageTwo = "storage-2" as Id<"_storage">;
    const firstRecord = makeFileRecordRow(0, {
      storageId: storageOne,
      status: "claimed",
      claimedByType: "booking",
      claimedById: "entity-1",
    });
    const secondRecords = Array.from({ length: 201 }, (_, index) =>
      makeFileRecordRow(index, { storageId: storageTwo }),
    );
    const stub = createStubCtx<
      Parameters<typeof releaseGatewayFileClaimsByStorageIds>[0]
    >((table, index, eqs) => {
      if (table === "fileRecords" && index === "by_storage") {
        return eqs.storageId === storageTwo ? secondRecords : [firstRecord];
      }
      if (table === "fileClaims" && index === "by_file_entity") {
        return [makeClaimRow(0, { fileId: firstRecord._id })];
      }
      return [];
    });

    await expect(
      releaseGatewayFileClaimsByStorageIds(stub.ctx, {
        storageIds: [storageOne, storageTwo],
        claimedByType: "booking",
        claimedById: "entity-1",
      }),
    ).rejects.toThrow(
      /File records for storage blob exceeds the maximum of 200 rows/,
    );
    expect(stub.state.deletes).toEqual([]);
    expect(stub.state.patches).toEqual([]);
    expect(stub.state.queries).toHaveLength(2);
    expect(stub.state.queries.map((query) => query.take)).toEqual([201, 201]);
  });

  test("trackUpload fails closed before validation or insert when blob has >200 records", async () => {
    const over = createStubCtx<Parameters<typeof trackUpload>[0]>(() =>
      Array.from({ length: 201 }, (_, index) => makeFileRecordRow(index)),
    );
    await expect(
      trackUpload(over.ctx, {
        actorProfileId: "user-1" as Id<"userProfile">,
        originalName: "upload.png",
        upload: "storage-1" as Id<"_storage">,
      }),
    ).rejects.toThrow(
      /File records for storage blob exceeds the maximum of 200 rows/,
    );
    expect(over.state.inserts).toEqual([]);
    expect(over.state.queries[0]?.take).toBe(201);
  });

  test("applyFileModeration fails closed before patch or storage delete when blob has >200 records", async () => {
    const fileId = "file-0000" as Id<"fileRecords">;
    const over = createStubCtx<Parameters<typeof applyFileModeration>[0]>(
      () => Array.from({ length: 201 }, (_, index) => makeFileRecordRow(index)),
      {
        getRecord: (table, id) =>
          table === "fileRecords" && id === fileId
            ? makeFileRecordRow(0, {
                status: "claimed",
                moderationStatus: "clean",
              })
            : null,
      },
    );
    await expect(
      applyFileModeration(over.ctx, {
        fileId,
        status: "flagged",
      }),
    ).rejects.toThrow(
      /File records for storage blob exceeds the maximum of 200 rows/,
    );
    expect(over.state.patches).toEqual([]);
    expect(over.state.storageDeletes).toEqual([]);
    expect(over.state.queries[0]?.take).toBe(201);
  });
});
