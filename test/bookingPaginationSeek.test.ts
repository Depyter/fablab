import { describe, expect, test } from "vitest";
import type { Doc, Id } from "../convex/_generated/dataModel";
import type { QueryCtx } from "../convex/_generated/server";
import {
  type ListBookingDocsByOrgArgs,
  listBookingDocsByOrg,
} from "../convex/bookings/service/bookingsManage";
import { setupUsers } from "./helper";

type BookingDoc = Doc<"bookings">;
type TestDbCtx = Pick<QueryCtx, "db">;
type QueryOrder = "asc" | "desc";
type ComparisonOp = "eq" | "gt" | "gte" | "lt" | "lte";
type RangeValue = string | number;

interface IndexRangeFilter {
  op: ComparisonOp;
  field: string;
  value: RangeValue;
}

interface FieldRef {
  kind: "field";
  name: string;
}

type FilterValue = FieldRef | RangeValue | boolean;

type FilterExpr =
  | {
      kind: "compare";
      op: ComparisonOp;
      left: FilterValue;
      right: FilterValue;
    }
  | { kind: "and"; expressions: Array<FilterExpr> }
  | { kind: "or"; expressions: Array<FilterExpr> };

interface QueryLog {
  indexName: string;
  range: Array<IndexRangeFilter>;
  order: QueryOrder;
  hasFilter: boolean;
  take: number;
  /** Sorted index rows actually visited before take() filled or exhausted. */
  examined: number;
}

class FakeRangeBuilder {
  readonly filters: Array<IndexRangeFilter> = [];

  private add(op: ComparisonOp, field: string, value: RangeValue) {
    this.filters.push({ op, field, value });
    return this;
  }

  eq(field: string, value: RangeValue) {
    return this.add("eq", field, value);
  }

  gt(field: string, value: RangeValue) {
    return this.add("gt", field, value);
  }

  gte(field: string, value: RangeValue) {
    return this.add("gte", field, value);
  }

  lt(field: string, value: RangeValue) {
    return this.add("lt", field, value);
  }

  lte(field: string, value: RangeValue) {
    return this.add("lte", field, value);
  }
}

class FakeFilterBuilder {
  field(name: string): FieldRef {
    return { kind: "field", name };
  }

  private compare(
    op: ComparisonOp,
    left: FilterValue,
    right: FilterValue,
  ): FilterExpr {
    return { kind: "compare", op, left, right };
  }

  eq(left: FilterValue, right: FilterValue): FilterExpr {
    return this.compare("eq", left, right);
  }

  gt(left: FilterValue, right: FilterValue): FilterExpr {
    return this.compare("gt", left, right);
  }

  gte(left: FilterValue, right: FilterValue): FilterExpr {
    return this.compare("gte", left, right);
  }

  lt(left: FilterValue, right: FilterValue): FilterExpr {
    return this.compare("lt", left, right);
  }

  lte(left: FilterValue, right: FilterValue): FilterExpr {
    return this.compare("lte", left, right);
  }

  and(...expressions: Array<FilterExpr>): FilterExpr {
    return { kind: "and", expressions };
  }

  or(...expressions: Array<FilterExpr>): FilterExpr {
    return { kind: "or", expressions };
  }
}

interface FakeOrderedQuery {
  order(direction: QueryOrder): FakeOrderedQuery;
  filter(
    predicate: (q: FakeFilterBuilder) => FilterExpr | boolean,
  ): FakeOrderedQuery;
  take(count: number): Promise<Array<BookingDoc>>;
}

const BOOKING_INDEX_FIELDS = [
  "organizationId",
  "status",
  "_creationTime",
  "_id",
] as const;

function compareKnownValues(left: unknown, right: unknown): number {
  if (left === right) return 0;
  if (typeof left === "number" && typeof right === "number") {
    return left < right ? -1 : 1;
  }
  const leftText = String(left);
  const rightText = String(right);
  if (leftText === rightText) return 0;
  return leftText < rightText ? -1 : 1;
}

function docField(doc: BookingDoc, field: string): unknown {
  return (doc as unknown as Record<string, unknown>)[field];
}

function compareBookingIndex(left: BookingDoc, right: BookingDoc): number {
  for (const field of BOOKING_INDEX_FIELDS) {
    const comparison = compareKnownValues(
      docField(left, field),
      docField(right, field),
    );
    if (comparison !== 0) return comparison;
  }
  return 0;
}

function matchesOp(op: ComparisonOp, comparison: number): boolean {
  switch (op) {
    case "eq":
      return comparison === 0;
    case "gt":
      return comparison > 0;
    case "gte":
      return comparison >= 0;
    case "lt":
      return comparison < 0;
    case "lte":
      return comparison <= 0;
  }
}

function matchesRange(
  doc: BookingDoc,
  filters: ReadonlyArray<IndexRangeFilter>,
): boolean {
  return filters.every((filter) => {
    const comparison = compareKnownValues(
      docField(doc, filter.field),
      filter.value,
    );
    return matchesOp(filter.op, comparison);
  });
}

function resolveFilterValue(doc: BookingDoc, value: FilterValue): unknown {
  if (typeof value === "object") {
    return docField(doc, value.name);
  }
  return value;
}

function evaluateFilterExpr(
  doc: BookingDoc,
  expr: FilterExpr | boolean,
): boolean {
  if (typeof expr === "boolean") return expr;
  if (expr.kind === "and") {
    return expr.expressions.every((child) => evaluateFilterExpr(doc, child));
  }
  if (expr.kind === "or") {
    return expr.expressions.some((child) => evaluateFilterExpr(doc, child));
  }
  const comparison = compareKnownValues(
    resolveFilterValue(doc, expr.left),
    resolveFilterValue(doc, expr.right),
  );
  return matchesOp(expr.op, comparison);
}

function createFakeDb(docs: ReadonlyArray<BookingDoc>, logs: Array<QueryLog>) {
  const makeQuery = (
    indexName: string,
    range: Array<IndexRangeFilter>,
    order: QueryOrder,
    predicate: ((doc: BookingDoc) => boolean) | null,
    hasFilter: boolean,
  ): FakeOrderedQuery => ({
    order(direction) {
      return makeQuery(indexName, range, direction, predicate, hasFilter);
    },
    filter(filterPredicate) {
      const expr = filterPredicate(new FakeFilterBuilder());
      return makeQuery(
        indexName,
        range,
        order,
        (doc) => evaluateFilterExpr(doc, expr),
        true,
      );
    },
    async take(count) {
      const direction = order === "asc" ? 1 : -1;
      const sorted = docs
        .filter((doc) => matchesRange(doc, range))
        .sort((left, right) => compareBookingIndex(left, right) * direction);
      const rows: Array<BookingDoc> = [];
      let examined = 0;
      for (const doc of sorted) {
        examined += 1;
        if (predicate === null || predicate(doc)) {
          rows.push(doc);
          if (rows.length >= count) break;
        }
      }
      logs.push({
        indexName,
        range: range.map((filter) => ({ ...filter })),
        order,
        hasFilter,
        take: count,
        examined,
      });
      return rows;
    },
  });

  return {
    query(tableName: string) {
      if (tableName !== "bookings") {
        throw new Error(`Unexpected table query: ${tableName}`);
      }
      return {
        withIndex(
          indexName: string,
          rangeFn: (q: FakeRangeBuilder) => FakeRangeBuilder,
        ) {
          if (indexName !== "by_org_status") {
            throw new Error(`Unexpected index query: ${indexName}`);
          }
          const builder = new FakeRangeBuilder();
          rangeFn(builder);
          return makeQuery(indexName, builder.filters, "asc", null, false);
        },
      };
    },
  };
}

function fakeCtx(
  docs: ReadonlyArray<BookingDoc>,
  logs: Array<QueryLog>,
): TestDbCtx {
  return {
    db: createFakeDb(docs, logs),
  } as unknown as TestDbCtx;
}

const ORG_A = "org_a" as Id<"organizations">;
const ORG_B = "org_b" as Id<"organizations">;
const PARTICIPANT = "participant_1" as Id<"userProfile">;

function makeBookingDoc(args: {
  id: string;
  status: BookingDoc["status"];
  creationTime: number;
  organizationId?: Id<"organizations">;
}): BookingDoc {
  return {
    _id: args.id as Id<"bookings">,
    _creationTime: args.creationTime,
    organizationId: args.organizationId ?? ORG_A,
    kind: "service_job",
    participantProfileId: PARTICIPANT,
    title: `Booking ${args.id}`,
    description: "pagination seek fixture",
    notes: "",
    status: args.status,
    totalCents: 0,
    totalPaidCents: 0,
    stockAllocated: false,
  };
}

function expectedBookingIds(
  docs: ReadonlyArray<BookingDoc>,
  args: {
    organizationId: Id<"organizations">;
    status?: BookingDoc["status"];
    order: QueryOrder;
  },
): Array<Id<"bookings">> {
  const direction = args.order === "asc" ? 1 : -1;
  return docs
    .filter(
      (doc) =>
        doc.organizationId === args.organizationId &&
        (args.status === undefined || doc.status === args.status),
    )
    .sort((left, right) => compareBookingIndex(left, right) * direction)
    .map((doc) => doc._id);
}

async function collectFakePages(
  dbCtx: TestDbCtx,
  args: Omit<ListBookingDocsByOrgArgs, "cursor">,
): Promise<{
  pages: Array<Array<Id<"bookings">>>;
  responses: Array<Awaited<ReturnType<typeof listBookingDocsByOrg>>>;
}> {
  const pages: Array<Array<Id<"bookings">>> = [];
  const responses: Array<Awaited<ReturnType<typeof listBookingDocsByOrg>>> = [];
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < 100; pageIndex += 1) {
    const response = await listBookingDocsByOrg(dbCtx, {
      ...args,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    responses.push(response);
    pages.push(response.rows.map((row) => row._id));
    expect(response.rows.length).toBeLessThanOrEqual(args.limit ?? 5000);
    if (!response.truncated) {
      expect(response.nextCursor).toBeUndefined();
      return { pages, responses };
    }
    if (response.nextCursor === undefined) {
      throw new Error("Truncated page is missing nextCursor");
    }
    cursor = response.nextCursor;
  }
  throw new Error("Pagination did not terminate");
}

async function collectConvexPages(
  t: Awaited<ReturnType<typeof setupUsers>>["t"],
  args: Omit<ListBookingDocsByOrgArgs, "cursor">,
): Promise<Array<Array<Id<"bookings">>>> {
  return await t.run(async (c) => {
    const pages: Array<Array<Id<"bookings">>> = [];
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < 100; pageIndex += 1) {
      const response = await listBookingDocsByOrg(c, {
        ...args,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      pages.push(response.rows.map((row) => row._id));
      expect(response.rows.length).toBeLessThanOrEqual(args.limit ?? 5000);
      if (!response.truncated) {
        expect(response.nextCursor).toBeUndefined();
        return pages;
      }
      if (response.nextCursor === undefined) {
        throw new Error("Truncated page is missing nextCursor");
      }
      cursor = response.nextCursor;
    }
    throw new Error("Pagination did not terminate");
  });
}

function seededBookingDocs(): Array<BookingDoc> {
  return [
    makeBookingDoc({
      id: "bookings_006",
      status: "approved",
      creationTime: 100,
    }),
    makeBookingDoc({
      id: "bookings_002",
      status: "approved",
      creationTime: 100,
    }),
    makeBookingDoc({
      id: "bookings_004",
      status: "approved",
      creationTime: 100,
    }),
    makeBookingDoc({
      id: "bookings_001",
      status: "approved",
      creationTime: 200,
    }),
    makeBookingDoc({
      id: "bookings_009",
      status: "cancelled",
      creationTime: 200,
    }),
    makeBookingDoc({
      id: "bookings_003",
      status: "cancelled",
      creationTime: 200,
    }),
    makeBookingDoc({
      id: "bookings_007",
      status: "cancelled",
      creationTime: 300,
    }),
    makeBookingDoc({
      id: "bookings_005",
      status: "pending",
      creationTime: 50,
    }),
    makeBookingDoc({
      id: "bookings_008",
      status: "pending",
      creationTime: 50,
    }),
    makeBookingDoc({
      id: "bookings_000",
      status: "pending",
      creationTime: 150,
    }),
    makeBookingDoc({
      id: "bookings_010",
      status: "rejected",
      creationTime: 150,
    }),
    makeBookingDoc({
      id: "bookings_011",
      status: "rejected",
      creationTime: 150,
    }),
    makeBookingDoc({
      id: "bookings_foreign_001",
      status: "pending",
      creationTime: 150,
      organizationId: ORG_B,
    }),
    makeBookingDoc({
      id: "bookings_foreign_002",
      status: "approved",
      creationTime: 100,
      organizationId: ORG_B,
    }),
  ];
}

describe("listBookingDocsByOrg two-phase seek pagination", () => {
  test.each(["asc", "desc"] as const)(
    "unfiltered status pagination is a disjoint ordered partition (%s)",
    async (order) => {
      const docs = seededBookingDocs();
      const logs: Array<QueryLog> = [];
      const dbCtx = fakeCtx(docs, logs);
      const { pages } = await collectFakePages(dbCtx, {
        organizationId: ORG_A,
        order,
        limit: 5,
      });
      const flat = pages.flat();
      const expected = expectedBookingIds(docs, {
        organizationId: ORG_A,
        order,
      });

      expect(flat).toEqual(expected);
      expect(new Set(flat).size).toBe(expected.length);
      expect(flat).toHaveLength(12);
      expect(pages.map((page) => page.length)).toEqual([5, 5, 2]);

      for (const log of logs) {
        expect(log.indexName).toBe("by_org_status");
        const statusRange = log.range.filter(
          (filter) => filter.field === "status",
        );
        if (log.hasFilter) {
          for (const filter of statusRange) {
            expect(filter.op).toBe("eq");
          }
        } else {
          for (const filter of statusRange) {
            expect(filter.op === "gt" || filter.op === "lt").toBe(true);
          }
        }
      }

      const creationBoundOp = order === "asc" ? "gte" : "lte";
      const laterStatusOp = order === "asc" ? "gt" : "lt";
      expect(
        logs.some(
          (log) =>
            log.hasFilter &&
            log.order === order &&
            log.range.some(
              (filter) => filter.field === "status" && filter.op === "eq",
            ) &&
            log.range.some(
              (filter) =>
                filter.field === "_creationTime" &&
                filter.op === creationBoundOp,
            ),
        ),
      ).toBe(true);
      expect(
        logs.some(
          (log) =>
            !log.hasFilter &&
            log.order === order &&
            log.range.some(
              (filter) =>
                filter.field === "status" && filter.op === laterStatusOp,
            ),
        ),
      ).toBe(true);
    },
  );

  test.each(["asc", "desc"] as const)(
    "cursor pagination does not rescan the status bucket prefix (%s)",
    async (order) => {
      const docs = Array.from({ length: 24 }, (_, index) =>
        makeBookingDoc({
          id: `bookings_${String(index).padStart(3, "0")}`,
          status: "pending",
          creationTime: 1000 + index,
        }),
      );
      const logs: Array<QueryLog> = [];
      const dbCtx = fakeCtx(docs, logs);
      const { pages } = await collectFakePages(dbCtx, {
        organizationId: ORG_A,
        order,
        limit: 4,
      });
      const flat = pages.flat();

      expect(flat).toEqual(
        expectedBookingIds(docs, { organizationId: ORG_A, order }),
      );
      expect(new Set(flat).size).toBe(24);
      for (const log of logs) {
        // At most limit + 1 accepted rows plus the skipped cursor row; the old
        // status range scan re-read the whole same-status prefix per page.
        expect(log.examined).toBeLessThanOrEqual(6);
      }
    },
  );

  test.each(["asc", "desc"] as const)(
    "status-filtered cursor pages keep equality prefix and keyset tie skips (%s)",
    async (order) => {
      const docs = seededBookingDocs();
      const logs: Array<QueryLog> = [];
      const dbCtx = fakeCtx(docs, logs);
      const { pages } = await collectFakePages(dbCtx, {
        organizationId: ORG_A,
        status: "cancelled",
        order,
        limit: 1,
      });
      const flat = pages.flat();

      expect(flat).toEqual(
        expectedBookingIds(docs, {
          organizationId: ORG_A,
          status: "cancelled",
          order,
        }),
      );
      expect(new Set(flat).size).toBe(3);
      expect(pages.map((page) => page.length)).toEqual([1, 1, 1]);

      const creationBoundOp = order === "asc" ? "gte" : "lte";
      for (const log of logs) {
        expect(
          log.range.some(
            (filter) =>
              filter.field === "status" &&
              filter.op === "eq" &&
              filter.value === "cancelled",
          ),
        ).toBe(true);
        expect(
          log.range.some(
            (filter) => filter.field === "status" && filter.op !== "eq",
          ),
        ).toBe(false);
      }
      expect(
        logs.some(
          (log) =>
            log.hasFilter &&
            log.order === order &&
            log.range.some(
              (filter) =>
                filter.field === "_creationTime" &&
                filter.op === creationBoundOp,
            ),
        ),
      ).toBe(true);
    },
  );

  test("status filter and pagination work through convex-test", async () => {
    const ctx = await setupUsers();
    const slug = "pagination-seek-convex";
    const orgA = await ctx.t.run((c) =>
      c.db.insert("organizations", {
        name: "Pagination Seek Convex A",
        slug,
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      }),
    );
    const orgB = await ctx.t.run((c) =>
      c.db.insert("organizations", {
        name: "Pagination Seek Convex B",
        slug: `${slug}-b`,
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      }),
    );
    const seeded = await ctx.t.run(async (c) => {
      const base = {
        participantProfileId: ctx.harleyId,
        title: "Pagination Seek Booking",
        description: "fixture",
        notes: "",
        totalCents: 0,
        totalPaidCents: 0,
        stockAllocated: false,
      };
      const statuses: Array<BookingDoc["status"]> = [
        "pending",
        "approved",
        "pending",
        "cancelled",
        "pending",
        "approved",
        "pending",
        "cancelled",
        "approved",
      ];
      const ids: Array<Id<"bookings">> = [];
      for (const status of statuses) {
        ids.push(
          await c.db.insert("bookings", {
            ...base,
            organizationId: orgA,
            kind: "service_job",
            status,
          }),
        );
      }
      await c.db.insert("bookings", {
        ...base,
        organizationId: orgB,
        kind: "service_job",
        status: "pending",
      });
      const docs: Array<BookingDoc> = [];
      for (const id of ids) {
        const doc = await c.db.get("bookings", id);
        if (doc === null) throw new Error(`Missing seeded booking ${id}`);
        docs.push(doc);
      }
      return docs;
    });

    for (const order of ["asc", "desc"] as const) {
      const pages = await collectConvexPages(ctx.t, {
        organizationId: orgA,
        order,
        limit: 2,
      });
      const flat = pages.flat();
      const expected = expectedBookingIds(seeded, {
        organizationId: orgA,
        order,
      });
      expect(flat).toEqual(expected);
      expect(new Set(flat).size).toBe(9);
      expect(pages.every((page) => page.length <= 2)).toBe(true);

      const filteredPages = await collectConvexPages(ctx.t, {
        organizationId: orgA,
        status: "pending",
        order,
        limit: 2,
      });
      const filteredFlat = filteredPages.flat();
      expect(filteredFlat).toEqual(
        expectedBookingIds(seeded, {
          organizationId: orgA,
          status: "pending",
          order,
        }),
      );
      expect(new Set(filteredFlat).size).toBe(4);
    }
  });
});
