import { readFileSync } from "node:fs";
import path from "node:path";
import { ConvexError } from "convex/values";
import { describe, expect, test } from "vitest";
import type { Doc } from "../convex/_generated/dataModel";
import {
  getMyProfile,
  MAX_AUTO_JOIN_ORGANIZATION_ROWS,
  MAX_PLATFORM_ADMIN_ROWS,
  MAX_PROFILE_MEMBERSHIP_ROWS,
  upsertProfileFromAuthUser,
} from "../convex/identity/service/profiles";
import { assertBoundedRows } from "../convex/lib/boundedRows";

const PROFILE_SERVICE_PATH = "convex/identity/service/profiles.ts";

describe("identity profiles bounded query discipline", () => {
  test("profiles service contains no unbounded .collect() call sites", () => {
    const source = readFileSync(path.resolve(PROFILE_SERVICE_PATH), "utf8");
    expect(source).not.toMatch(/\.collect\s*\(/);
    expect(source).toContain(".take(MAX_PLATFORM_ADMIN_ROWS + 1)");
    expect(source).toContain(".take(MAX_AUTO_JOIN_ORGANIZATION_ROWS + 1)");
    expect(source).toContain(".take(MAX_PROFILE_MEMBERSHIP_ROWS + 1)");
    expect(source).toContain("assertBoundedRows(");
  });

  test("profile query caps are 1000 and assertBoundedRows fails closed above them", () => {
    expect(MAX_PLATFORM_ADMIN_ROWS).toBe(1000);
    expect(MAX_AUTO_JOIN_ORGANIZATION_ROWS).toBe(1000);
    expect(MAX_PROFILE_MEMBERSHIP_ROWS).toBe(1000);

    const atCap = Array.from({ length: 3 }, (_, index) => index);
    expect(assertBoundedRows(atCap, 3, "Fixture rows")).toBe(atCap);
    expect(() => assertBoundedRows([...atCap, 3], 3, "Fixture rows")).toThrow(
      ConvexError,
    );
    expect(() => assertBoundedRows([...atCap, 3], 3, "Fixture rows")).toThrow(
      /Fixture rows exceeds the maximum of 3 rows/,
    );
  });

  test("getMyProfile bounds by_user memberships at cap + 1 and fails closed", async () => {
    let requestedTable = "";
    let requestedIndex = "";
    let requestedEqField = "";
    let requestedEqValue: unknown;
    let requestedTake = 0;
    const rows = Array.from(
      { length: MAX_PROFILE_MEMBERSHIP_ROWS + 1 },
      (_, index) => ({
        _id: `memberships:${index}`,
        index,
      }),
    );

    const fakeDb = {
      query(table: string) {
        requestedTable = table;
        return {
          withIndex(
            index: string,
            callback: (q: {
              eq(field: string, value: unknown): unknown;
            }) => unknown,
          ) {
            requestedIndex = index;
            callback({
              eq(field: string, value: unknown) {
                requestedEqField = field;
                requestedEqValue = value;
                return undefined;
              },
            });
            return {
              async take(limit: number) {
                requestedTake = limit;
                return rows.slice(0, limit);
              },
              async collect() {
                throw new Error(`Unexpected unbounded collect on ${table}`);
              },
            };
          },
        };
      },
    };
    const profile = {
      _id: "userProfile:actor",
      _creationTime: 0,
      userId: "auth-subject",
      name: "Actor",
      email: "actor@example.test",
      privileges: [],
      platformAdmin: false,
      accountStatus: "active",
    } as unknown as Doc<"userProfile">;
    const ctx = {
      db: fakeDb,
      storage: {
        async getUrl() {
          throw new Error("storage should not be reached");
        },
      },
    } as unknown as Parameters<typeof getMyProfile>[0];

    await expect(
      getMyProfile(ctx, {
        actor: {
          profile,
          organization: null,
          orgRole: null,
          platformAdmin: false,
        },
      }),
    ).rejects.toThrow(
      /Memberships for own-profile summary exceeds the maximum of 1000 rows/,
    );
    expect(requestedTable).toBe("memberships");
    expect(requestedIndex).toBe("by_user");
    expect(requestedEqField).toBe("userProfileId");
    expect(requestedEqValue).toBe(profile._id);
    expect(requestedTake).toBe(MAX_PROFILE_MEMBERSHIP_ROWS + 1);
  });

  test("upsertProfileFromAuthUser bounds active organizations at cap + 1 and fails closed", async () => {
    const queries: Array<{
      table: string;
      index: string;
      eqs: Record<string, unknown>;
      take?: number;
    }> = [];
    const inserted: Array<{ table: string; value: unknown }> = [];

    const fakeDb = {
      query(table: string) {
        return {
          withIndex(
            index: string,
            callback: (q: {
              eq(field: string, value: unknown): unknown;
            }) => unknown,
          ) {
            const record: {
              table: string;
              index: string;
              eqs: Record<string, unknown>;
              take?: number;
            } = { table, index, eqs: {} };
            queries.push(record);
            const builder = {
              eq(field: string, value: unknown) {
                record.eqs[field] = value;
                return builder;
              },
            };
            callback(builder);
            return {
              async first() {
                return null;
              },
              async take(limit: number) {
                record.take = limit;
                if (table === "organizations") {
                  return Array.from({ length: limit }, (_, position) => ({
                    _id: `organizations:${position}`,
                    _creationTime: position,
                    name: `Org ${position}`,
                    slug: `org-${position}`,
                    timeZone: "UTC",
                    currency: "PHP",
                    status: "active",
                    autoJoinRole: "member",
                  }));
                }
                throw new Error(`Unexpected take on ${table}`);
              },
              async collect() {
                throw new Error(`Unexpected unbounded collect on ${table}`);
              },
            };
          },
        };
      },
      async insert(table: string, value: unknown) {
        inserted.push({ table, value });
        return `${table}:${inserted.length}`;
      },
    };
    const ctx = {
      db: fakeDb,
    } as unknown as Parameters<typeof upsertProfileFromAuthUser>[0];

    await expect(
      upsertProfileFromAuthUser(ctx, {
        authUserId: "bounded-upsert-subject",
        name: "Bounded Upsert",
        email: "bounded-upsert@example.test",
      }),
    ).rejects.toThrow(
      /Active organizations for profile auto-join exceeds the maximum of 1000 rows/,
    );
    const organizationQuery = queries.find(
      (query) => query.table === "organizations",
    );
    expect(organizationQuery?.index).toBe("by_status");
    expect(organizationQuery?.eqs).toEqual({ status: "active" });
    expect(organizationQuery?.take).toBe(MAX_AUTO_JOIN_ORGANIZATION_ROWS + 1);
    expect(inserted.some((row) => row.table === "userProfile")).toBe(true);
  });
});
