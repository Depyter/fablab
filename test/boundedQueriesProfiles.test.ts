import { readFileSync } from "node:fs";
import path from "node:path";
import { ConvexError } from "convex/values";
import { describe, expect, test } from "vitest";
import type { Doc } from "../convex/_generated/dataModel";
import {
  AUTO_JOIN_ORGANIZATION_BATCH_SIZE,
  getMyProfile,
  MAX_AUTO_JOIN_ORGANIZATION_SCAN,
  MAX_PLATFORM_ADMIN_ROWS,
  MAX_PROFILE_MEMBERSHIP_SCAN,
  MAX_PROFILE_MEMBERSHIP_SUMMARIES,
  PROFILE_MEMBERSHIP_BATCH_SIZE,
  upsertProfileFromAuthUser,
} from "../convex/identity/service/profiles";
import { assertBoundedRows } from "../convex/lib/boundedRows";

const PROFILE_SERVICE_PATH = "convex/identity/service/profiles.ts";

type FakeRow = { _id: string; _creationTime: number; [field: string]: unknown };
type Predicate = (row: FakeRow) => boolean;
type FieldRef = { __field: string };

function isFieldRef(value: unknown): value is FieldRef {
  return typeof value === "object" && value !== null && "__field" in value;
}

function resolveValue(value: unknown, row: FakeRow): unknown {
  return isFieldRef(value) ? row[value.__field] : value;
}

function compareValues(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  const left = String(a);
  const right = String(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

function makeFilterQ() {
  return {
    field: (name: string): FieldRef => ({ __field: name }),
    eq:
      (lhs: unknown, rhs: unknown): Predicate =>
      (row) =>
        resolveValue(lhs, row) === resolveValue(rhs, row),
    gt:
      (lhs: unknown, rhs: unknown): Predicate =>
      (row) =>
        compareValues(resolveValue(lhs, row), resolveValue(rhs, row)) > 0,
    and:
      (...predicates: Predicate[]): Predicate =>
      (row) =>
        predicates.every((predicate) => predicate(row)),
    or:
      (...predicates: Predicate[]): Predicate =>
      (row) =>
        predicates.some((predicate) => predicate(row)),
  };
}

/**
 * Minimal chainable fake db supporting exactly the call shapes the profile
 * service uses: `withIndex` with `eq`/`gte` conditions, `order`, `filter`
 * with field-ref predicates, `take`, `first`, `get`, and `insert`. Rows
 * stay in seed order (ascending `_creationTime`/`_id`), matching index
 * order for the seeded fixtures.
 */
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
      const conditions: Predicate[] = [];
      let predicate: Predicate | null = null;
      const currentRows = (): FakeRow[] =>
        rowsOf(table).filter(
          (row) =>
            conditions.every((condition) => condition(row)) &&
            (predicate === null || predicate(row)),
        );
      const indexQ = {
        eq(field: string, value: unknown) {
          conditions.push((row) => row[field] === value);
          return indexQ;
        },
        gte(field: string, value: unknown) {
          conditions.push((row) => compareValues(row[field], value) >= 0);
          return indexQ;
        },
      };
      const builder = {
        withIndex(_index: string, callback: (q: typeof indexQ) => unknown) {
          callback(indexQ);
          return builder;
        },
        order(_direction: string) {
          return builder;
        },
        filter(callback: (q: ReturnType<typeof makeFilterQ>) => unknown) {
          const result = callback(makeFilterQ());
          if (typeof result === "function") {
            predicate = result as Predicate;
          }
          return builder;
        },
        async take(limit: number) {
          return currentRows().slice(0, limit);
        },
        async first() {
          return currentRows()[0] ?? null;
        },
        async collect() {
          throw new Error(`Unexpected unbounded collect on ${table}`);
        },
      };
      return builder;
    },
    async get(table: string, id: string) {
      return rowsOf(table).find((row) => row._id === id) ?? null;
    },
    async insert(table: string, value: Record<string, unknown>) {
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

function paddedId(table: string, index: number): string {
  return `${table}:${String(index).padStart(6, "0")}`;
}

function makeMembershipRows(count: number, activeLast: boolean): FakeRow[] {
  return Array.from({ length: count }, (_, index) => {
    const isLast = index === count - 1;
    return {
      _id: paddedId("memberships", index),
      _creationTime: index,
      organizationId:
        activeLast && isLast
          ? "organizations:active"
          : "organizations:archived",
      userProfileId: "userProfile:actor",
      role: "member",
      status: "active",
    };
  });
}

function makeProfile(): Doc<"userProfile"> {
  return {
    _id: "userProfile:actor",
    _creationTime: 0,
    userId: "auth-subject",
    name: "Actor",
    email: "actor@example.test",
    privileges: [],
    platformAdmin: false,
    accountStatus: "active",
  } as unknown as Doc<"userProfile">;
}

const baseOrgs: FakeRow[] = [
  {
    _id: "organizations:archived",
    _creationTime: 0,
    name: "Archived Org",
    slug: "archived-org",
    timeZone: "UTC",
    currency: "PHP",
    status: "archived",
  },
  {
    _id: "organizations:active",
    _creationTime: 1,
    name: "Active Org",
    slug: "active-org",
    timeZone: "UTC",
    currency: "PHP",
    status: "active",
  },
];

function profileCtx(db: ReturnType<typeof createFakeDb>) {
  return {
    db,
    storage: {
      async getUrl() {
        throw new Error("storage should not be reached");
      },
    },
  } as unknown as Parameters<typeof getMyProfile>[0];
}

describe("identity profiles bounded query discipline", () => {
  test("profiles service contains no unbounded .collect() call sites", () => {
    const source = readFileSync(path.resolve(PROFILE_SERVICE_PATH), "utf8");
    expect(source).not.toMatch(/\.collect\s*\(/);
    expect(source).toContain(".take(MAX_PLATFORM_ADMIN_ROWS + 1)");
    expect(source).toContain(".take(AUTO_JOIN_ORGANIZATION_BATCH_SIZE)");
    expect(source).toContain(".take(PROFILE_MEMBERSHIP_BATCH_SIZE)");
    expect(source).toContain("assertBoundedRows(");
    expect(source).toContain("ctx.scheduler.runAfter");
    expect(source).toContain("continueAutoJoinProfile");
  });

  test("profile query bounds are explicit and assertBoundedRows fails closed above them", () => {
    expect(MAX_PLATFORM_ADMIN_ROWS).toBe(1000);
    expect(AUTO_JOIN_ORGANIZATION_BATCH_SIZE).toBe(200);
    expect(MAX_AUTO_JOIN_ORGANIZATION_SCAN).toBe(10000);
    expect(PROFILE_MEMBERSHIP_BATCH_SIZE).toBe(200);
    expect(MAX_PROFILE_MEMBERSHIP_SCAN).toBe(10000);
    expect(MAX_PROFILE_MEMBERSHIP_SUMMARIES).toBe(10000);

    const atCap = Array.from({ length: 3 }, (_, index) => index);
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
    const result = await getMyProfile(profileCtx(db), {
      actor: {
        profile: makeProfile(),
        organization: null,
        orgRole: null,
        platformAdmin: false,
      },
    });
    expect(result.memberships).toHaveLength(1);
    expect(result.memberships[0]?.organizationId).toBe("organizations:active");
    expect(result.memberships[0]?.organizationName).toBe("Active Org");
  });

  test("getMyProfile fails closed only past the 10000 scanned-row bound", async () => {
    const db = createFakeDb({
      organizations: baseOrgs,
      memberships: makeMembershipRows(MAX_PROFILE_MEMBERSHIP_SCAN + 1, false),
    });
    await expect(
      getMyProfile(profileCtx(db), {
        actor: {
          profile: makeProfile(),
          organization: null,
          orgRole: null,
          platformAdmin: false,
        },
      }),
    ).rejects.toThrow(
      /Memberships for own-profile summary exceeds the maximum of 10000 rows/,
    );
  });

  test("upsertProfileFromAuthUser defers past the per-invocation scan bound via scheduler instead of throwing", async () => {
    const orgs: FakeRow[] = Array.from(
      { length: MAX_AUTO_JOIN_ORGANIZATION_SCAN + 1 },
      (_, index) => ({
        _id: paddedId("organizations", index),
        _creationTime: index,
        name: `Org ${index}`,
        slug: `org-${index}`,
        timeZone: "UTC",
        currency: "PHP",
        status: "active",
        // No autoJoinRole: invite-only, so the scan must still walk all
        // rows (and defer) without creating memberships.
      }),
    );
    const db = createFakeDb({ organizations: orgs, memberships: [] });
    const scheduled: Array<{ delay: number; args: unknown }> = [];
    const ctx = {
      db,
      scheduler: {
        async runAfter(delay: number, _fn: unknown, args: unknown) {
          scheduled.push({ delay, args });
        },
      },
    } as unknown as Parameters<typeof upsertProfileFromAuthUser>[0];

    const profileId = await upsertProfileFromAuthUser(ctx, {
      authUserId: "bounded-upsert-subject",
      name: "Bounded Upsert",
      email: "bounded-upsert@example.test",
    });

    expect(db.rowsOf("userProfile")).toHaveLength(1);
    expect(db.rowsOf("userProfile")[0]?._id).toBe(profileId);
    expect(db.rowsOf("memberships")).toHaveLength(0);
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]?.args).toEqual({
      profileId,
      cursorCreationTime: MAX_AUTO_JOIN_ORGANIZATION_SCAN - 1,
      cursorId: paddedId("organizations", MAX_AUTO_JOIN_ORGANIZATION_SCAN - 1),
    });
  });
});
