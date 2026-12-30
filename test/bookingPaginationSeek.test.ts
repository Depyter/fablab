import { describe, expect, test } from "vitest";
import type { Doc, Id } from "../convex/_generated/dataModel";
import type { QueryCtx } from "../convex/_generated/server";
import {
  type ListBookingDocsByOrgArgs,
  listBookingDocsByOrg,
} from "../convex/bookings/service/bookingsManage";
import { insertBooking, insertOrg } from "./fixtures";
import { setupUsers } from "./helper";

type BookingDoc = Doc<"bookings">;
type TestDbCtx = Pick<QueryCtx, "db">;
type QueryOrder = "asc" | "desc";
type ComparisonOp = "eq" | "gt" | "gte" | "lt" | "lte";
type RangeValue = string | number;
type IndexRangeFilter = { op: ComparisonOp; field: string; value: RangeValue };
type FilterValue = { kind: "field"; name: string } | RangeValue | boolean;
type FilterExpr =
  | { kind: "compare"; op: ComparisonOp; left: FilterValue; right: FilterValue }
  | { kind: "and" | "or"; expressions: Array<FilterExpr> };

interface QueryLog {
  indexName: string;
  range: Array<IndexRangeFilter>;
  order: QueryOrder;
  hasFilter: boolean;
  take: number;
  examined: number;
}

const makeRangeBuilder = () => {
  const filters: Array<IndexRangeFilter> = [];
  const add = (op: ComparisonOp, field: string, value: RangeValue) => {
    filters.push({ op, field, value });
    return api;
  };
  const api = {
    filters,
    eq: (f: string, v: RangeValue) => add("eq", f, v),
    gt: (f: string, v: RangeValue) => add("gt", f, v),
    gte: (f: string, v: RangeValue) => add("gte", f, v),
    lt: (f: string, v: RangeValue) => add("lt", f, v),
    lte: (f: string, v: RangeValue) => add("lte", f, v),
  };
  return api;
};

const makeFilterBuilder = () => {
  const cmp = (
    op: ComparisonOp,
    left: FilterValue,
    right: FilterValue,
  ): FilterExpr => ({
    kind: "compare",
    op,
    left,
    right,
  });
  return {
    field: (name: string): FilterValue => ({ kind: "field", name }),
    eq: (l: FilterValue, r: FilterValue) => cmp("eq", l, r),
    gt: (l: FilterValue, r: FilterValue) => cmp("gt", l, r),
    gte: (l: FilterValue, r: FilterValue) => cmp("gte", l, r),
    lt: (l: FilterValue, r: FilterValue) => cmp("lt", l, r),
    lte: (l: FilterValue, r: FilterValue) => cmp("lte", l, r),
    and: (...expressions: Array<FilterExpr>): FilterExpr => ({
      kind: "and",
      expressions,
    }),
    or: (...expressions: Array<FilterExpr>): FilterExpr => ({
      kind: "or",
      expressions,
    }),
  };
};

type FakeFilterBuilder = ReturnType<typeof makeFilterBuilder>;
type FakeRangeBuilder = ReturnType<typeof makeRangeBuilder>;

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

function cmpValues(left: unknown, right: unknown): number {
  if (left === right) return 0;
  if (typeof left === "number" && typeof right === "number")
    return left < right ? -1 : 1;
  const a = String(left);
  const b = String(right);
  return a === b ? 0 : a < b ? -1 : 1;
}

const docField = (doc: BookingDoc, field: string) => Reflect.get(doc, field);

function compareBookingIndex(left: BookingDoc, right: BookingDoc): number {
  for (const field of BOOKING_INDEX_FIELDS) {
    const c = cmpValues(docField(left, field), docField(right, field));
    if (c !== 0) return c;
  }
  return 0;
}

function matchesOp(op: ComparisonOp, cmp: number): boolean {
  if (op === "eq") return cmp === 0;
  if (op === "gt") return cmp > 0;
  if (op === "gte") return cmp >= 0;
  if (op === "lt") return cmp < 0;
  return cmp <= 0;
}

function evalExpr(doc: BookingDoc, expr: FilterExpr | boolean): boolean {
  if (typeof expr === "boolean") return expr;
  if (expr.kind !== "compare") {
    return expr.kind === "and"
      ? expr.expressions.every((e) => evalExpr(doc, e))
      : expr.expressions.some((e) => evalExpr(doc, e));
  }
  const resolve = (v: FilterValue) =>
    typeof v === "object" ? docField(doc, v.name) : v;
  return matchesOp(expr.op, cmpValues(resolve(expr.left), resolve(expr.right)));
}

function fakeCtx(
  docs: ReadonlyArray<BookingDoc>,
  logs: Array<QueryLog>,
): TestDbCtx {
  const makeQuery = (
    indexName: string,
    range: Array<IndexRangeFilter>,
    order: QueryOrder,
    predicate: ((doc: BookingDoc) => boolean) | null,
    hasFilter: boolean,
  ): FakeOrderedQuery => ({
    order: (direction) =>
      makeQuery(indexName, range, direction, predicate, hasFilter),
    filter: (fn) => {
      const expr = fn(makeFilterBuilder());
      return makeQuery(indexName, range, order, (d) => evalExpr(d, expr), true);
    },
    async take(count) {
      const dir = order === "asc" ? 1 : -1;
      const sorted = docs
        .filter((d) =>
          range.every((f) =>
            matchesOp(f.op, cmpValues(docField(d, f.field), f.value)),
          ),
        )
        .sort((a, b) => compareBookingIndex(a, b) * dir);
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
        range: range.map((f) => ({ ...f })),
        order,
        hasFilter,
        take: count,
        examined,
      });
      return rows;
    },
  });

  return {
    db: {
      query(tableName: string) {
        if (tableName !== "bookings")
          throw new Error(`Unexpected table query: ${tableName}`);
        return {
          withIndex(
            indexName: string,
            rangeFn: (q: FakeRangeBuilder) => FakeRangeBuilder,
          ) {
            if (indexName !== "by_org_status")
              throw new Error(`Unexpected index query: ${indexName}`);
            const b = makeRangeBuilder();
            rangeFn(b);
            return makeQuery(indexName, b.filters, "asc", null, false);
          },
        };
      },
    },
  } as unknown as TestDbCtx;
}

const ORG_A = "org_a" as Id<"organizations">;
const ORG_B = "org_b" as Id<"organizations">;
const PARTICIPANT = "participant_1" as Id<"userProfile">;

const makeBookingDoc = (
  id: string,
  status: BookingDoc["status"],
  creationTime: number,
  organizationId: Id<"organizations"> = ORG_A,
): BookingDoc => ({
  _id: id as Id<"bookings">,
  _creationTime: creationTime,
  organizationId,
  kind: "service_job",
  participantProfileId: PARTICIPANT,
  title: `Booking ${id}`,
  description: "pagination seek fixture",
  notes: "",
  status,
  totalCents: 0,
  totalPaidCents: 0,
  stockAllocated: false,
});

const expectedIds = (
  docs: ReadonlyArray<BookingDoc>,
  args: {
    organizationId: Id<"organizations">;
    status?: BookingDoc["status"];
    order: QueryOrder;
  },
) => {
  const dir = args.order === "asc" ? 1 : -1;
  return docs
    .filter(
      (d) =>
        d.organizationId === args.organizationId &&
        (args.status === undefined || d.status === args.status),
    )
    .sort((a, b) => compareBookingIndex(a, b) * dir)
    .map((d) => d._id);
};

async function collectPages(
  dbCtx: TestDbCtx,
  args: Omit<ListBookingDocsByOrgArgs, "cursor">,
): Promise<Array<Array<Id<"bookings">>>> {
  const pages: Array<Array<Id<"bookings">>> = [];
  let cursor: string | undefined;
  for (let i = 0; i < 100; i += 1) {
    const res = await listBookingDocsByOrg(dbCtx, {
      ...args,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    pages.push(res.rows.map((r) => r._id));
    expect(res.rows.length).toBeLessThanOrEqual(args.limit ?? 5000);
    if (!res.truncated) {
      expect(res.nextCursor).toBeUndefined();
      return pages;
    }
    if (res.nextCursor === undefined)
      throw new Error("Truncated page is missing nextCursor");
    cursor = res.nextCursor;
  }
  throw new Error("Pagination did not terminate");
}

const seededBookingDocs = (): Array<BookingDoc> =>
  (
    [
      ["bookings_006", "approved", 100],
      ["bookings_002", "approved", 100],
      ["bookings_004", "approved", 100],
      ["bookings_001", "approved", 200],
      ["bookings_009", "cancelled", 200],
      ["bookings_003", "cancelled", 200],
      ["bookings_007", "cancelled", 300],
      ["bookings_005", "pending", 50],
      ["bookings_008", "pending", 50],
      ["bookings_000", "pending", 150],
      ["bookings_010", "rejected", 150],
      ["bookings_011", "rejected", 150],
      ["bookings_foreign_001", "pending", 150, ORG_B],
      ["bookings_foreign_002", "approved", 100, ORG_B],
    ] as const
  ).map(([id, status, ts, org]) => makeBookingDoc(id, status, ts, org));

describe("listBookingDocsByOrg two-phase seek pagination", () => {
  test.each(["asc", "desc"] as const)(
    "unfiltered status pagination is a disjoint ordered partition (%s)",
    async (order) => {
      const docs = seededBookingDocs();
      const logs: Array<QueryLog> = [];
      const pages = await collectPages(fakeCtx(docs, logs), {
        organizationId: ORG_A,
        order,
        limit: 5,
      });
      const flat = pages.flat();
      const expected = expectedIds(docs, { organizationId: ORG_A, order });

      expect(flat).toEqual(expected);
      expect(new Set(flat).size).toBe(expected.length);
      expect(flat).toHaveLength(12);
      expect(pages.map((p) => p.length)).toEqual([5, 5, 2]);

      for (const log of logs) {
        expect(log.indexName).toBe("by_org_status");
        for (const f of log.range.filter((x) => x.field === "status")) {
          if (log.hasFilter) expect(f.op).toBe("eq");
          else expect(f.op === "gt" || f.op === "lt").toBe(true);
        }
      }

      const creationBoundOp = order === "asc" ? "gte" : "lte";
      const laterStatusOp = order === "asc" ? "gt" : "lt";
      expect(
        logs.some(
          (l) =>
            l.hasFilter &&
            l.order === order &&
            l.range.some((f) => f.field === "status" && f.op === "eq") &&
            l.range.some(
              (f) => f.field === "_creationTime" && f.op === creationBoundOp,
            ),
        ),
      ).toBe(true);
      expect(
        logs.some(
          (l) =>
            !l.hasFilter &&
            l.order === order &&
            l.range.some((f) => f.field === "status" && f.op === laterStatusOp),
        ),
      ).toBe(true);
    },
  );

  test.each(["asc", "desc"] as const)(
    "cursor pagination does not rescan the status bucket prefix (%s)",
    async (order) => {
      const docs = Array.from({ length: 24 }, (_, i) =>
        makeBookingDoc(
          `bookings_${String(i).padStart(3, "0")}`,
          "pending",
          1000 + i,
        ),
      );
      const logs: Array<QueryLog> = [];
      const pages = await collectPages(fakeCtx(docs, logs), {
        organizationId: ORG_A,
        order,
        limit: 4,
      });
      const flat = pages.flat();

      expect(flat).toEqual(expectedIds(docs, { organizationId: ORG_A, order }));
      expect(new Set(flat).size).toBe(24);
      for (const log of logs) expect(log.examined).toBeLessThanOrEqual(6);
    },
  );

  test.each(["asc", "desc"] as const)(
    "status-filtered cursor pages keep equality prefix and keyset tie skips (%s)",
    async (order) => {
      const docs = seededBookingDocs();
      const logs: Array<QueryLog> = [];
      const pages = await collectPages(fakeCtx(docs, logs), {
        organizationId: ORG_A,
        status: "cancelled",
        order,
        limit: 1,
      });
      const flat = pages.flat();

      expect(flat).toEqual(
        expectedIds(docs, {
          organizationId: ORG_A,
          status: "cancelled",
          order,
        }),
      );
      expect(new Set(flat).size).toBe(3);
      expect(pages.map((p) => p.length)).toEqual([1, 1, 1]);

      const creationBoundOp = order === "asc" ? "gte" : "lte";
      for (const log of logs) {
        expect(
          log.range.some(
            (f) =>
              f.field === "status" && f.op === "eq" && f.value === "cancelled",
          ),
        ).toBe(true);
        expect(
          log.range.some((f) => f.field === "status" && f.op !== "eq"),
        ).toBe(false);
      }
      expect(
        logs.some(
          (l) =>
            l.hasFilter &&
            l.order === order &&
            l.range.some(
              (f) => f.field === "_creationTime" && f.op === creationBoundOp,
            ),
        ),
      ).toBe(true);
    },
  );

  test("status filter and pagination work through convex-test", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(
      ctx.t,
      "Pagination Seek Convex A",
      "pagination-seek-convex",
    );
    const orgB = await insertOrg(
      ctx.t,
      "Pagination Seek Convex B",
      "pagination-seek-convex-b",
    );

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
        await insertBooking(ctx.t, {
          organizationId: orgA,
          participantProfileId: ctx.harleyId,
          title: "Pagination Seek Booking",
          description: "fixture",
          totalCents: 0,
          status,
        }),
      );
    }
    await insertBooking(ctx.t, {
      organizationId: orgB,
      participantProfileId: ctx.harleyId,
      title: "Pagination Seek Booking",
      description: "fixture",
      totalCents: 0,
      status: "pending",
    });
    const seeded = await ctx.t.run(async (c) => {
      const docs: Array<BookingDoc> = [];
      for (const id of ids) {
        const doc = await c.db.get("bookings", id);
        if (!doc) throw new Error(`Missing seeded booking ${id}`);
        docs.push(doc);
      }
      return docs;
    });

    for (const order of ["asc", "desc"] as const) {
      const pages = await ctx.t.run((c) =>
        collectPages(c, { organizationId: orgA, order, limit: 2 }),
      );
      const flat = pages.flat();
      expect(flat).toEqual(
        expectedIds(seeded, { organizationId: orgA, order }),
      );
      expect(new Set(flat).size).toBe(9);
      expect(pages.every((p) => p.length <= 2)).toBe(true);

      const filteredFlat = (
        await ctx.t.run((c) =>
          collectPages(c, {
            organizationId: orgA,
            status: "pending",
            order,
            limit: 2,
          }),
        )
      ).flat();
      expect(filteredFlat).toEqual(
        expectedIds(seeded, { organizationId: orgA, status: "pending", order }),
      );
      expect(new Set(filteredFlat).size).toBe(4);
    }
  });
});
