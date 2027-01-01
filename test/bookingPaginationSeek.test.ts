import { ConvexError } from "convex/values";
import { describe, expect, test } from "vitest";
import type { Doc, Id } from "../convex/_generated/dataModel";
import type { QueryCtx } from "../convex/_generated/server";
import {
  type ListBookingDocsByOrgArgs,
  listBookingDocsByOrg,
  listPaymentDocsPageByBooking,
} from "../convex/bookings/service/bookingsManage";
import { listPaymentIntentDocsPageByBooking } from "../convex/bookings/service/paymentIntents";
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
      normalizeId(tableName: string, rawId: string) {
        if (tableName !== "bookings") return null;
        return docs.some((doc) => doc._id === rawId) ? rawId : null;
      },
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

describe("legacy cursor wire-format compatibility (T03-01)", () => {
  test("baseline booking {status, creationTime, id} cursors with fractional times resume page 2", async () => {
    const docs = [
      makeBookingDoc("bookings_legacy_a", "pending", 1000.5),
      makeBookingDoc("bookings_legacy_b", "pending", 1000.75),
      makeBookingDoc("bookings_legacy_c", "approved", 1001.25),
    ];
    for (const order of ["asc", "desc"] as const) {
      const sortedIds = expectedIds(docs, { organizationId: ORG_A, order });
      const firstId = sortedIds[0];
      const secondId = sortedIds[1];
      if (!firstId || !secondId) throw new Error("missing expected booking");
      const firstDoc = docs.find((doc) => doc._id === firstId);
      if (!firstDoc) throw new Error("missing first booking doc");
      const logs: Array<QueryLog> = [];
      const page1 = await listBookingDocsByOrg(fakeCtx(docs, logs), {
        organizationId: ORG_A,
        order,
        limit: 1,
      });
      expect(page1.rows.map((row) => row._id)).toEqual([firstId]);
      const page2 = await listBookingDocsByOrg(fakeCtx(docs, logs), {
        organizationId: ORG_A,
        order,
        limit: 1,
        cursor: JSON.stringify({
          status: firstDoc.status,
          creationTime: firstDoc._creationTime,
          id: firstDoc._id,
        }),
      });
      expect(page2.rows.map((row) => row._id)).toEqual([secondId]);
    }

    const filteredDocs = docs.filter((doc) => doc.status === "pending");
    const filteredExpected = expectedIds(docs, {
      organizationId: ORG_A,
      status: "pending",
      order: "asc",
    });
    const filteredFirstId = filteredExpected[0];
    if (!filteredFirstId) throw new Error("missing filtered booking");
    const filteredFirst = filteredDocs.find(
      (doc) => doc._id === filteredFirstId,
    );
    if (!filteredFirst) throw new Error("missing filtered first booking");
    const filteredPage2 = await listBookingDocsByOrg(fakeCtx(docs, []), {
      organizationId: ORG_A,
      status: "pending",
      order: "asc",
      limit: 1,
      cursor: JSON.stringify({
        status: filteredFirst.status,
        creationTime: filteredFirst._creationTime,
        id: filteredFirst._id,
      }),
    });
    expect(filteredPage2.rows.map((row) => row._id)).toEqual([
      filteredExpected[1],
    ]);
  });

  test("baseline payment and payment-intent cursors with fractional times resume page 2", async () => {
    const ctx = await setupUsers();
    const organizationId = await insertOrg(
      ctx.t,
      "Legacy Booking Cursor Org",
      "legacy-booking-cursor-org",
    );
    const bookingId = await insertBooking(ctx.t, {
      organizationId,
      participantProfileId: ctx.harleyId,
      title: "Legacy Cursor Booking",
      status: "pending",
    });
    const seeded = await ctx.t.run(async (c) => {
      const paymentOneId = await c.db.insert("payments", {
        organizationId,
        bookingId,
        kind: "payment",
        amountCents: 100,
        mode: "cash",
        reference: "legacy-payment-1",
        status: "recorded",
        proofFileIds: [],
        recordedBy: ctx.harleyId,
      });
      const paymentTwoId = await c.db.insert("payments", {
        organizationId,
        bookingId,
        kind: "payment",
        amountCents: 200,
        mode: "cash",
        reference: "legacy-payment-2",
        status: "recorded",
        proofFileIds: [],
        recordedBy: ctx.harleyId,
      });
      const intentOneId = await c.db.insert("paymentIntents", {
        organizationId,
        bookingId,
        provider: "manual",
        amountCents: 100,
        status: "requiresAction",
        createdBy: ctx.harleyId,
        expiresAt: Date.now() + 3_600_000,
      });
      const intentTwoId = await c.db.insert("paymentIntents", {
        organizationId,
        bookingId,
        provider: "manual",
        amountCents: 200,
        status: "requiresAction",
        createdBy: ctx.harleyId,
        expiresAt: Date.now() + 3_600_000,
      });
      const paymentOne = await c.db.get("payments", paymentOneId);
      const paymentTwo = await c.db.get("payments", paymentTwoId);
      const intentOne = await c.db.get("paymentIntents", intentOneId);
      const intentTwo = await c.db.get("paymentIntents", intentTwoId);
      if (!paymentOne || !paymentTwo || !intentOne || !intentTwo) {
        throw new Error("missing payment cursor docs");
      }
      const paymentDelta = paymentTwo._creationTime - paymentOne._creationTime;
      const intentDelta = intentTwo._creationTime - intentOne._creationTime;
      const paymentLegacyTime =
        paymentOne._creationTime + Math.min(paymentDelta / 2, 0.0005);
      const intentLegacyTime =
        intentOne._creationTime + Math.min(intentDelta / 2, 0.0005);
      expect(paymentDelta).toBeGreaterThan(0);
      expect(intentDelta).toBeGreaterThan(0);
      expect(Number.isInteger(paymentLegacyTime)).toBe(false);
      expect(Number.isInteger(intentLegacyTime)).toBe(false);
      return {
        paymentOne,
        paymentTwo,
        paymentLegacyTime,
        intentOne,
        intentTwo,
        intentLegacyTime,
      };
    });

    const paymentAsc = await ctx.t.run((c) =>
      listPaymentDocsPageByBooking(c, {
        organizationId,
        bookingId,
        order: "asc",
        limit: 1,
        cursor: JSON.stringify({
          order: "asc",
          creationTime: seeded.paymentLegacyTime,
          id: seeded.paymentOne._id,
        }),
      }),
    );
    expect(paymentAsc.rows.map((row) => row._id)).toEqual([
      seeded.paymentTwo._id,
    ]);
    const paymentDesc = await ctx.t.run((c) =>
      listPaymentDocsPageByBooking(c, {
        organizationId,
        bookingId,
        order: "desc",
        limit: 1,
        cursor: JSON.stringify({
          order: "desc",
          creationTime: seeded.paymentLegacyTime,
          id: seeded.paymentTwo._id,
        }),
      }),
    );
    expect(paymentDesc.rows.map((row) => row._id)).toEqual([
      seeded.paymentOne._id,
    ]);

    const intentNullStatus = await ctx.t.run((c) =>
      listPaymentIntentDocsPageByBooking(c, {
        organizationId,
        bookingId,
        order: "asc",
        limit: 1,
        cursor: JSON.stringify({
          order: "asc",
          status: null,
          creationTime: seeded.intentLegacyTime,
          id: seeded.intentOne._id,
        }),
      }),
    );
    expect(intentNullStatus.rows.map((row) => row._id)).toEqual([
      seeded.intentTwo._id,
    ]);
    const intentWithStatus = await ctx.t.run((c) =>
      listPaymentIntentDocsPageByBooking(c, {
        organizationId,
        bookingId,
        order: "asc",
        status: "requiresAction",
        limit: 1,
        cursor: JSON.stringify({
          order: "asc",
          status: "requiresAction",
          creationTime: seeded.intentLegacyTime,
          id: seeded.intentOne._id,
        }),
      }),
    );
    expect(intentWithStatus.rows.map((row) => row._id)).toEqual([
      seeded.intentTwo._id,
    ]);
    const intentDesc = await ctx.t.run((c) =>
      listPaymentIntentDocsPageByBooking(c, {
        organizationId,
        bookingId,
        order: "desc",
        status: "requiresAction",
        limit: 1,
        cursor: JSON.stringify({
          order: "desc",
          status: "requiresAction",
          creationTime: seeded.intentLegacyTime,
          id: seeded.intentTwo._id,
        }),
      }),
    );
    expect(intentDesc.rows.map((row) => row._id)).toEqual([
      seeded.intentOne._id,
    ]);

    await expect(
      ctx.t.run((c) =>
        listPaymentDocsPageByBooking(c, {
          organizationId,
          bookingId,
          order: "asc",
          limit: 1,
          cursor: JSON.stringify({
            order: "desc",
            creationTime: seeded.paymentLegacyTime,
            id: seeded.paymentOne._id,
          }),
        }),
      ),
    ).rejects.toThrow(/Invalid payment page cursor/);
    await expect(
      ctx.t.run((c) =>
        listPaymentIntentDocsPageByBooking(c, {
          organizationId,
          bookingId,
          order: "asc",
          status: "requiresAction",
          limit: 1,
          cursor: JSON.stringify({
            order: "asc",
            status: null,
            creationTime: seeded.intentLegacyTime,
            id: seeded.intentOne._id,
          }),
        }),
      ),
    ).rejects.toThrow(/Invalid payment intent page cursor/);
  });
  test("legacy split-fraction cursors resume page 2 for bookings, payments, and payment intents", async () => {
    const docs = [
      makeBookingDoc("bookings_split_a", "pending", 1000.5),
      makeBookingDoc("bookings_split_b", "pending", 1000.75),
      makeBookingDoc("bookings_split_c", "approved", 1001.25),
    ];
    const bookingIds = expectedIds(docs, {
      organizationId: ORG_A,
      status: "pending",
      order: "asc",
    });
    const bookingFirst = docs.find(
      (doc) => doc._id === bookingIds[0] && doc.status === "pending",
    );
    const bookingSecondId = bookingIds[1];
    if (!bookingFirst || !bookingSecondId) {
      throw new Error("missing split booking fixture");
    }
    const bookingPage2 = await listBookingDocsByOrg(fakeCtx(docs, []), {
      organizationId: ORG_A,
      status: "pending",
      order: "asc",
      limit: 1,
      cursor: JSON.stringify({
        status: bookingFirst.status,
        creationTime: 1000,
        creationTimeFraction: 0.5,
        id: bookingFirst._id,
      }),
    });
    expect(bookingPage2.rows.map((row) => row._id)).toEqual([bookingSecondId]);

    const ctx = await setupUsers();
    const organizationId = await insertOrg(
      ctx.t,
      "Split Legacy Cursor Org",
      "split-legacy-cursor-org",
    );
    const bookingId = await insertBooking(ctx.t, {
      organizationId,
      participantProfileId: ctx.harleyId,
      title: "Split Legacy Cursor Booking",
      status: "pending",
    });
    const seeded = await ctx.t.run(async (c) => {
      const insertPayment = (amountCents: number) =>
        c.db.insert("payments", {
          organizationId,
          bookingId,
          kind: "payment",
          amountCents,
          mode: "cash",
          reference: `split-payment-${amountCents}`,
          status: "recorded",
          proofFileIds: [],
          recordedBy: ctx.harleyId,
        });
      const insertIntent = (amountCents: number) =>
        c.db.insert("paymentIntents", {
          organizationId,
          bookingId,
          provider: "manual",
          amountCents,
          status: "requiresAction",
          createdBy: ctx.harleyId,
          expiresAt: Date.now() + 3_600_000,
        });
      const p1 = await insertPayment(100);
      const p2 = await insertPayment(200);
      const i1 = await insertIntent(100);
      const i2 = await insertIntent(200);
      const [paymentOne, paymentTwo, intentOne, intentTwo] = await Promise.all([
        c.db.get("payments", p1),
        c.db.get("payments", p2),
        c.db.get("paymentIntents", i1),
        c.db.get("paymentIntents", i2),
      ]);
      if (!paymentOne || !paymentTwo || !intentOne || !intentTwo) {
        throw new Error("missing split legacy cursor docs");
      }
      return { paymentOne, paymentTwo, intentOne, intentTwo };
    });
    const splitBetween = (before: number, after: number) => {
      for (const ratio of [0.5, 0.25, 0.75, 0.125, 0.375]) {
        const candidate = before + (after - before) * ratio;
        if (candidate > before && candidate < after) {
          const base = Math.floor(candidate);
          const fraction = candidate - base;
          if (fraction > 0 && fraction < 1) {
            return { creationTime: base, creationTimeFraction: fraction };
          }
        }
      }
      throw new Error("could not split cursor time between adjacent rows");
    };
    const paymentTime = splitBetween(
      seeded.paymentOne._creationTime,
      seeded.paymentTwo._creationTime,
    );
    const intentTime = splitBetween(
      seeded.intentOne._creationTime,
      seeded.intentTwo._creationTime,
    );
    const paymentCursor = {
      order: "asc",
      ...paymentTime,
      id: seeded.paymentOne._id,
    };
    const paymentPage2 = await ctx.t.run((c) =>
      listPaymentDocsPageByBooking(c, {
        organizationId,
        bookingId,
        order: "asc",
        limit: 1,
        cursor: JSON.stringify(paymentCursor),
      }),
    );
    expect(paymentPage2.rows.map((row) => row._id)).toEqual([
      seeded.paymentTwo._id,
    ]);
    const paymentDescPage2 = await ctx.t.run((c) =>
      listPaymentDocsPageByBooking(c, {
        organizationId,
        bookingId,
        order: "desc",
        limit: 1,
        cursor: JSON.stringify({
          order: "desc",
          ...paymentTime,
          id: seeded.paymentTwo._id,
        }),
      }),
    );
    expect(paymentDescPage2.rows.map((row) => row._id)).toEqual([
      seeded.paymentOne._id,
    ]);
    const intentCursor = {
      order: "asc",
      status: null,
      ...intentTime,
      id: seeded.intentOne._id,
    };
    const intentPage2 = await ctx.t.run((c) =>
      listPaymentIntentDocsPageByBooking(c, {
        organizationId,
        bookingId,
        order: "asc",
        limit: 1,
        cursor: JSON.stringify(intentCursor),
      }),
    );
    expect(intentPage2.rows.map((row) => row._id)).toEqual([
      seeded.intentTwo._id,
    ]);
    const intentDescPage2 = await ctx.t.run((c) =>
      listPaymentIntentDocsPageByBooking(c, {
        organizationId,
        bookingId,
        order: "desc",
        status: "requiresAction",
        limit: 1,
        cursor: JSON.stringify({
          order: "desc",
          status: "requiresAction",
          ...intentTime,
          id: seeded.intentTwo._id,
        }),
      }),
    );
    expect(intentDescPage2.rows.map((row) => row._id)).toEqual([
      seeded.intentOne._id,
    ]);
  });
});

describe("booking and payment cursor decoders fail closed without normalizeId (R2-02-02)", () => {
  async function expectCursorConvexError(
    promise: Promise<unknown>,
    pattern: RegExp,
  ): Promise<void> {
    let caught: unknown;
    try {
      await promise;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ConvexError);
    expect(caught).not.toBeInstanceOf(TypeError);
    expect((caught as Error).message).toMatch(pattern);
  }

  test("booking, payment, and payment-intent cursors reject missing normalizeId with ConvexError", async () => {
    const missingNormalizeCtx = {
      db: {},
    } as unknown as TestDbCtx;
    const bookingId = "bookings_forged" as Id<"bookings">;

    const bookingLegacy = JSON.stringify({
      status: "pending",
      creationTime: 1,
      id: "bookings_forged",
    });
    const bookingModern = JSON.stringify({
      scope: "pending",
      creationTime: 1,
      id: "bookings_forged",
    });
    for (const cursor of [bookingLegacy, bookingModern]) {
      await expectCursorConvexError(
        listBookingDocsByOrg(missingNormalizeCtx, {
          organizationId: ORG_A,
          status: "pending",
          order: "asc",
          limit: 1,
          cursor,
        }),
        /Invalid booking page cursor/,
      );
    }

    const paymentLegacy = JSON.stringify({
      order: "asc",
      creationTime: 1,
      id: "payments_forged",
    });
    const paymentModern = JSON.stringify({
      scope: "asc",
      creationTime: 1,
      id: "payments_forged",
    });
    for (const cursor of [paymentLegacy, paymentModern]) {
      await expectCursorConvexError(
        listPaymentDocsPageByBooking(missingNormalizeCtx, {
          organizationId: ORG_A,
          bookingId,
          order: "asc",
          limit: 1,
          cursor,
        }),
        /Invalid payment page cursor/,
      );
    }

    const intentLegacy = JSON.stringify({
      order: "asc",
      status: null,
      creationTime: 1,
      id: "paymentIntents_forged",
    });
    const intentModern = JSON.stringify({
      scope: "asc:",
      creationTime: 1,
      id: "paymentIntents_forged",
    });
    for (const cursor of [intentLegacy, intentModern]) {
      await expectCursorConvexError(
        listPaymentIntentDocsPageByBooking(missingNormalizeCtx, {
          organizationId: ORG_A,
          bookingId,
          order: "asc",
          limit: 1,
          cursor,
        }),
        /Invalid payment intent page cursor/,
      );
    }
  });

  test("fake booking normalizer rejects forged cursor ids with ConvexError", async () => {
    const docs = [makeBookingDoc("bookings_known", "pending", 1_000)];
    const forgedCursor = JSON.stringify({
      status: "pending",
      creationTime: 1_000,
      id: "bookings_forged",
    });
    await expectCursorConvexError(
      listBookingDocsByOrg(fakeCtx(docs, []), {
        organizationId: ORG_A,
        status: "pending",
        order: "asc",
        limit: 1,
        cursor: forgedCursor,
      }),
      /Invalid booking page cursor/,
    );
  });
});
