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

type Row = Record<string, unknown>;
type QueryRows = (
  table: string,
  index: string,
  eqs: Record<string, unknown>,
) => Row[];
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
  take(count: number): Promise<Row[]>;
  first(): Promise<Row | null>;
  collect(): Promise<Row[]>;
}

function createStubCtx<T>(
  queryRows: QueryRows,
  getRecord?: (table: string, id: string) => Row | null,
) {
  const state = {
    queries: [] as Array<{
      table: string;
      index: string;
      eqs: Record<string, unknown>;
      take: number;
    }>,
    patches: [] as Array<{ table: string; id: string; value: unknown }>,
    deletes: [] as Array<{ table: string; id: string }>,
    inserts: [] as Array<{ table: string; value: unknown }>,
    storageDeletes: [] as string[],
    storageUrls: [] as string[],
  };
  const makeChain = (
    table: string,
    index: string,
    eqs: Record<string, unknown>,
  ): StubQueryChain => {
    const chain: StubQueryChain = {
      withIndex: () => chain,
      order: () => chain,
      filter: () => chain,
      take: async (count) => {
        state.queries.push({ table, index, eqs: { ...eqs }, take: count });
        return queryRows(table, index, eqs).slice(0, count);
      },
      first: async () => {
        state.queries.push({ table, index, eqs: { ...eqs }, take: 1 });
        return queryRows(table, index, eqs)[0] ?? null;
      },
      collect: async () => {
        throw new Error(`Unexpected unbounded .collect() on ${table}#${index}`);
      },
    };
    return chain;
  };
  const db = {
    query(table: string): StubQueryChain {
      const root = makeChain(table, "", {});
      return {
        ...root,
        withIndex(index, cb) {
          const eqs: Record<string, unknown> = {};
          const builder: StubQueryBuilder = {
            eq: (field, value) => {
              eqs[field] = value;
              return builder;
            },
          };
          cb?.(builder);
          return makeChain(table, index, eqs);
        },
      };
    },
    get: async (table: string, id: string) => getRecord?.(table, id) ?? null,
    patch: async (table: string, id: string, value: unknown) => {
      state.patches.push({ table, id, value });
    },
    delete: async (table: string, id: string) => {
      state.deletes.push({ table, id });
    },
    insert: async (table: string, value: unknown) => {
      state.inserts.push({ table, value });
      return `${table}-inserted-${state.inserts.length}`;
    },
  };
  const storage = {
    delete: async (id: string) => {
      state.storageDeletes.push(id);
    },
    getUrl: async (id: string) => {
      state.storageUrls.push(id);
      return "https://example.test/blob";
    },
  };
  return { ctx: { db, storage } as unknown as T, state };
}

const pad = (index: number) => String(index).padStart(4, "0");
const makeClaim = (i: number, overrides: Row = {}): Row => ({
  _id: `claim-${pad(i)}`,
  _creationTime: i + 1,
  fileId: `file-${pad(i)}`,
  claimedByType: "booking",
  claimedById: "entity-1",
  createdAt: i + 1,
  ...overrides,
});
const makeFile = (i: number, overrides: Row = {}): Row => ({
  _id: `file-${pad(i)}`,
  _creationTime: i + 1,
  storageId: "storage-1",
  originalName: `file-${pad(i)}.png`,
  mimeType: "image/png",
  status: "pending",
  moderationStatus: "clean",
  uploadedBy: "user-1",
  ...overrides,
});
const claimRows = (count: number, fn?: (i: number) => Row) =>
  Array.from({ length: count }, (_, i) => makeClaim(i, fn?.(i)));
const fileRows = (count: number, fn?: (i: number) => Row) =>
  Array.from({ length: count }, (_, i) => makeFile(i, fn?.(i)));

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
    for (const limit of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() => assertBoundedRows([], limit, "Test rows")).toThrow(
        "Bounded row limit must be a positive safe integer",
      );
    }
  });
});

describe("filesGateway bounded query static guardrails", () => {
  test("claims.ts and files.ts contain no unbounded .collect() call sites", () => {
    for (const rel of [
      "convex/filesGateway/service/claims.ts",
      "convex/filesGateway/service/files.ts",
    ]) {
      expect(
        readFileSync(path.resolve(process.cwd(), rel), "utf8"),
      ).not.toContain(".collect(");
    }
  });
});

describe("filesGateway representative row bounds", () => {
  test("listFileRecordsByStorageId caps blobs at 200 records and sorts oldest first", async () => {
    const storageId = "storage-1" as Id<"_storage">;
    const ok = createStubCtx<Parameters<typeof listFileRecordsByStorageId>[0]>(
      () => [...fileRows(200)].reverse(),
    );
    const result = await listFileRecordsByStorageId(ok.ctx, storageId);
    expect(result).toHaveLength(200);
    expect(result[0]?._id).toBe("file-0000");
    expect(ok.state.queries[0]?.take).toBe(201);

    const over = createStubCtx<
      Parameters<typeof listFileRecordsByStorageId>[0]
    >(() => fileRows(201));
    await expect(
      listFileRecordsByStorageId(over.ctx, storageId),
    ).rejects.toThrow(
      /File records for storage blob exceeds the maximum of 200 rows/,
    );
    expect(over.state.queries[0]?.take).toBe(201);
  });

  test("listFileClaimsForEntity caps entity claims at 1000 rows", async () => {
    const entity = { claimedByType: "booking", claimedById: "entity-1" };
    const ok = createStubCtx<Parameters<typeof listFileClaimsForEntity>[0]>(
      () => claimRows(1000),
    );
    expect(await listFileClaimsForEntity(ok.ctx, entity)).toHaveLength(1000);
    expect(ok.state.queries[0]?.take).toBe(1001);

    const over = createStubCtx<Parameters<typeof listFileClaimsForEntity>[0]>(
      () => claimRows(1001),
    );
    await expect(listFileClaimsForEntity(over.ctx, entity)).rejects.toThrow(
      /File claims for entity exceeds the maximum of 1000 rows/,
    );
    expect(over.state.queries[0]?.take).toBe(1001);
  });

  test("listFileClaimsForFile caps per-file claims at 500 rows", async () => {
    const fileId = "file-0000" as Id<"fileRecords">;
    const ok = createStubCtx<Parameters<typeof listFileClaimsForFile>[0]>(() =>
      claimRows(500, (i) => ({ fileId, createdAt: 500 - i })),
    );
    const rows = await listFileClaimsForFile(ok.ctx, fileId);
    expect(rows).toHaveLength(500);
    expect(rows[0]?._creationTime).toBe(500);
    expect(ok.state.queries[0]?.take).toBe(501);

    const over = createStubCtx<Parameters<typeof listFileClaimsForFile>[0]>(
      () => claimRows(501, () => ({ fileId })),
    );
    await expect(listFileClaimsForFile(over.ctx, fileId)).rejects.toThrow(
      /File claims for file exceeds the maximum of 500 rows/,
    );
  });

  test("listFileClaimsForOrganization caps organization claims at 5000 rows", async () => {
    const over = createStubCtx<
      Parameters<typeof listFileClaimsForOrganization>[0]
    >(() => claimRows(5001));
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
    const ok = createStubCtx<Parameters<typeof resolveFileRefForStorageId>[0]>(
      () => fileRows(200, () => ({ storageId })),
    );
    expect((await resolveFileRefForStorageId(ok.ctx, storageId))?.fileId).toBe(
      "file-0000",
    );
    expect(ok.state.storageUrls).toEqual([storageId]);
    expect(ok.state.queries[0]?.take).toBe(201);

    const over = createStubCtx<
      Parameters<typeof resolveFileRefForStorageId>[0]
    >(() => fileRows(201, () => ({ storageId })));
    expect(await resolveFileRefForStorageId(over.ctx, storageId)).toBeNull();
    expect(over.state.storageUrls).toEqual([]);
  });

  test("releaseFileClaimsForEntity fails closed before mutation when entity claims exceed 1000", async () => {
    const over = createStubCtx<
      Parameters<typeof releaseFileClaimsForEntity>[0]
    >(() => claimRows(1001));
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
    const firstRecord = makeFile(0, {
      storageId: storageOne,
      status: "claimed",
      claimedByType: "booking",
      claimedById: "entity-1",
    });
    const secondRecords = fileRows(201, () => ({ storageId: storageTwo }));
    const stub = createStubCtx<
      Parameters<typeof releaseGatewayFileClaimsByStorageIds>[0]
    >((table, index, eqs) => {
      if (table === "fileRecords" && index === "by_storage") {
        return eqs.storageId === storageTwo ? secondRecords : [firstRecord];
      }
      if (table === "fileClaims" && index === "by_file_entity") {
        return [makeClaim(0, { fileId: firstRecord._id })];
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
    expect(stub.state.queries.map((q) => q.take)).toEqual([201, 201]);
  });

  test("trackUpload fails closed before validation or insert when blob has >200 records", async () => {
    const over = createStubCtx<Parameters<typeof trackUpload>[0]>(() =>
      fileRows(201),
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
      () => fileRows(201),
      (table, id) =>
        table === "fileRecords" && id === fileId
          ? makeFile(0, { status: "claimed", moderationStatus: "pending" })
          : null,
    );
    await expect(
      applyFileModeration(over.ctx, { fileId, status: "flagged" }),
    ).rejects.toThrow(
      /File records for storage blob exceeds the maximum of 200 rows/,
    );
    expect(over.state.patches).toEqual([]);
    expect(over.state.storageDeletes).toEqual([]);
    expect(over.state.queries[0]?.take).toBe(201);
  });
});
