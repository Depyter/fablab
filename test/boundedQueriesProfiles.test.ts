import { readFileSync } from "node:fs";
import path from "node:path";
import { ConvexError } from "convex/values";
import { describe, expect, test } from "vitest";
import type { Doc, Id } from "../convex/_generated/dataModel";
import {
  AUTO_JOIN_ORGANIZATION_BATCH_SIZE,
  continueAutoJoinProfileOrganizations,
  getMyProfile,
  MAX_PLATFORM_ADMIN_ROWS,
  MAX_PROFILE_MEMBERSHIP_SCAN,
  MAX_PROFILE_MEMBERSHIP_SUMMARIES,
  PROFILE_MEMBERSHIP_BATCH_SIZE,
  upsertProfileFromAuthUser,
} from "../convex/identity/service/profiles";
import { assertBoundedRows } from "../convex/lib/boundedRows";

type FakeRow = { _id: string; _creationTime: number; [field: string]: unknown };
type Predicate = (row: FakeRow) => boolean;
type FieldRef = { __field: string };
const resolveValue = (v: unknown, row: FakeRow) =>
  typeof v === "object" && v !== null && "__field" in v
    ? row[(v as FieldRef).__field]
    : v;
const cmp = (a: unknown, b: unknown) =>
  typeof a === "number" && typeof b === "number"
    ? a - b
    : String(a) < String(b)
      ? -1
      : String(a) > String(b)
        ? 1
        : 0;
const makeFilterQ = () => ({
  field: (name: string): FieldRef => ({ __field: name }),
  eq:
    (l: unknown, r: unknown): Predicate =>
    (row) =>
      resolveValue(l, row) === resolveValue(r, row),
  gt:
    (l: unknown, r: unknown): Predicate =>
    (row) =>
      cmp(resolveValue(l, row), resolveValue(r, row)) > 0,
  and:
    (...ps: Predicate[]): Predicate =>
    (row) =>
      ps.every((p) => p(row)),
  or:
    (...ps: Predicate[]): Predicate =>
    (row) =>
      ps.some((p) => p(row)),
});
function createFakeDb(initial: Partial<Record<string, FakeRow[]>>) {
  const tables = new Map<string, FakeRow[]>(
    Object.entries(initial).map(([table, rows]) => [table, [...(rows ?? [])]]),
  );
  let seq = 0;
  const rowsOf = (table: string): FakeRow[] => {
    let rows = tables.get(table);
    if (!rows) {
      rows = [];
      tables.set(table, rows);
    }
    return rows;
  };
  return {
    rowsOf,
    query(table: string) {
      const conds: Predicate[] = [];
      let pred: Predicate | null = null;
      const run = () =>
        rowsOf(table).filter(
          (r) => conds.every((c) => c(r)) && (pred === null || pred(r)),
        );
      const indexQ = {
        eq: (f: string, v: unknown) => {
          conds.push((r) => r[f] === v);
          return indexQ;
        },
        gte: (f: string, v: unknown) => {
          conds.push((r) => cmp(r[f], v) >= 0);
          return indexQ;
        },
        gt: (f: string, v: unknown) => {
          conds.push((r) => cmp(r[f], v) > 0);
          return indexQ;
        },
        lt: (f: string, v: unknown) => {
          conds.push((r) => cmp(r[f], v) < 0);
          return indexQ;
        },
        lte: (f: string, v: unknown) => {
          conds.push((r) => cmp(r[f], v) <= 0);
          return indexQ;
        },
      };
      const builder = {
        withIndex: (_: string, cb: (q: typeof indexQ) => unknown) => {
          cb(indexQ);
          return builder;
        },
        order: () => builder,
        filter: (cb: (q: ReturnType<typeof makeFilterQ>) => unknown) => {
          const res = cb(makeFilterQ());
          if (typeof res === "function") pred = res as Predicate;
          return builder;
        },
        take: async (limit: number) => run().slice(0, limit),
        first: async () => run()[0] ?? null,
        async *[Symbol.asyncIterator]() {
          for (const row of run()) yield row;
        },
        collect: async () => {
          throw new Error(`Unexpected unbounded collect on ${table}`);
        },
      };
      return builder;
    },
    get: async (table: string, id: string) =>
      rowsOf(table).find((r) => r._id === id) ?? null,
    insert: async (table: string, value: Record<string, unknown>) => {
      seq += 1;
      const row: FakeRow = {
        ...value,
        _id: `${table}:${seq}`,
        _creationTime: seq,
      };
      rowsOf(table).push(row);
      return row._id;
    },
  };
}
const paddedId = (table: string, i: number) =>
  `${table}:${String(i).padStart(6, "0")}`;
const orgRow = (
  _id: string,
  _creationTime: number,
  name: string,
  slug: string,
  status: "active" | "archived",
): FakeRow => ({
  _id,
  _creationTime,
  name,
  slug,
  timeZone: "UTC",
  currency: "PHP",
  status,
});
const makeMembershipRows = (count: number, activeLast: boolean): FakeRow[] =>
  Array.from({ length: count }, (_, i) => ({
    _id: paddedId("memberships", i),
    _creationTime: i,
    organizationId:
      activeLast && i === count - 1
        ? "organizations:active"
        : "organizations:archived",
    userProfileId: "userProfile:actor",
    role: "member",
    status: "active",
  }));
const baseOrgs: FakeRow[] = [
  orgRow(
    "organizations:archived",
    0,
    "Archived Org",
    "archived-org",
    "archived",
  ),
  orgRow("organizations:active", 1, "Active Org", "active-org", "active"),
];
const actorProfile = {
  _id: "userProfile:actor" as Id<"userProfile">,
  _creationTime: 0,
  userId: "auth-subject",
  name: "Actor",
  email: "actor@example.test",
  privileges: [],
  platformAdmin: false,
  accountStatus: "active",
} satisfies Doc<"userProfile">;
const callGetMyProfile = (db: ReturnType<typeof createFakeDb>) =>
  getMyProfile(
    {
      db,
      storage: {
        getUrl: async () => {
          throw new Error("storage should not be reached");
        },
      },
    } as never,
    {
      actor: {
        profile: actorProfile,
        organization: null,
        orgRole: null,
        platformAdmin: false,
      },
    },
  );
describe("identity profiles bounded query discipline", () => {
  test("profiles service contains no unbounded .collect() call sites", () => {
    const source = readFileSync(
      path.resolve("convex/identity/service/profiles.ts"),
      "utf8",
    );
    expect(source).not.toMatch(/\.collect\s*\(/);
    for (const needle of [
      ".take(MAX_PLATFORM_ADMIN_ROWS + 1)",
      ".paginate({",
      "assertBoundedRows(",
      "autoJoinProfileOrganizations",
      "by_autoJoinRole_status",
    ]) {
      expect(source).toContain(needle);
    }
  });
  test("profile query bounds are explicit and assertBoundedRows fails closed above them", () => {
    expect([
      MAX_PLATFORM_ADMIN_ROWS,
      AUTO_JOIN_ORGANIZATION_BATCH_SIZE,
      PROFILE_MEMBERSHIP_BATCH_SIZE,
      MAX_PROFILE_MEMBERSHIP_SCAN,
      MAX_PROFILE_MEMBERSHIP_SUMMARIES,
    ]).toEqual([1000, 500, 200, 10000, 10000]);
    const atCap = [0, 1, 2];
    expect(assertBoundedRows(atCap, 3, "Fixture rows")).toBe(atCap);
    expect(() => assertBoundedRows([...atCap, 3], 3, "Fixture rows")).toThrow(
      ConvexError,
    );
    expect(() => assertBoundedRows([...atCap, 3], 3, "Fixture rows")).toThrow(
      /Fixture rows exceeds the maximum of 3 rows/,
    );
  });
  test("getMyProfile paginates past 1000 total memberships and returns the one active-org summary", async () => {
    const db = createFakeDb({
      organizations: baseOrgs,
      memberships: makeMembershipRows(1001, true),
    });
    const result = await callGetMyProfile(db);
    expect(result.memberships).toHaveLength(1);
    expect(result.memberships[0]).toMatchObject({
      organizationId: "organizations:active",
      organizationName: "Active Org",
    });
  });
  test("getMyProfile fails closed only past the 10000 scanned-row bound", async () => {
    const db = createFakeDb({
      organizations: baseOrgs,
      memberships: makeMembershipRows(MAX_PROFILE_MEMBERSHIP_SCAN + 1, false),
    });
    await expect(callGetMyProfile(db)).rejects.toThrow(
      /Memberships for own-profile summary exceeds the maximum of 10000 rows/,
    );
  });
  test("upsertProfileFromAuthUser auto-joins >10000 active auto-join orgs across bounded scheduled continuations", async () => {
    const orgCount = 10_001;
    const orgs: FakeRow[] = Array.from({ length: orgCount }, (_, i) => ({
      ...orgRow(
        paddedId("organizations", i),
        i,
        `Auto Org ${i}`,
        `auto-org-${i}`,
        "active",
      ),
      autoJoinRole: "member",
    }));
    const db = createFakeDb({ organizations: orgs, memberships: [] });
    const scheduled: Array<{ delay: number; args: unknown }> = [];
    const ctx = {
      db,
      scheduler: {
        runAfter: async (delay: number, _fn: unknown, args: unknown) => {
          scheduled.push({ delay, args });
        },
      },
    } as never;
    const profileId = await upsertProfileFromAuthUser(ctx, {
      authUserId: "bounded-upsert-subject",
      name: "Bounded Upsert",
      email: "bounded-upsert@example.test",
    });
    expect(db.rowsOf("userProfile")).toHaveLength(1);
    expect(db.rowsOf("memberships")).toHaveLength(
      AUTO_JOIN_ORGANIZATION_BATCH_SIZE,
    );
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]?.delay).toBe(0);
    let batches = 1;
    while (scheduled.length > 0) {
      const job = scheduled.shift();
      await continueAutoJoinProfileOrganizations(
        ctx,
        job?.args as {
          profileId: Id<"userProfile">;
          cursor: { creationTime: number; id: Id<"organizations"> };
        },
      );
      batches += 1;
      expect(batches).toBeLessThanOrEqual(100);
    }
    expect(profileId).toBeTypeOf("string");
    expect(db.rowsOf("memberships")).toHaveLength(orgCount);
    expect(db.rowsOf("auditEvents")).toHaveLength(orgCount);
    expect(scheduled).toEqual([]);
  }, 30_000);
  test("upsertProfileFromAuthUser auto-joins more than 200 active auto-join organizations", async () => {
    const orgs: FakeRow[] = Array.from({ length: 250 }, (_, i) => ({
      ...orgRow(
        paddedId("organizations", i),
        i,
        `Auto Org ${i}`,
        `auto-org-${i}`,
        "active",
      ),
      autoJoinRole: "member",
    }));
    const db = createFakeDb({ organizations: orgs, memberships: [] });
    const ctx = { db } as never;
    await upsertProfileFromAuthUser(ctx, {
      authUserId: "auto-join-many-subject",
      name: "Auto Join Many",
      email: "auto-join-many@example.test",
    });
    expect(db.rowsOf("organizations")).toHaveLength(250);
    expect(db.rowsOf("memberships")).toHaveLength(250);
  });
});
