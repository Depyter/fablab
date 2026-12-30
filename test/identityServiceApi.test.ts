import { describe, expect, test } from "vitest";
import type { Doc, Id } from "../convex/_generated/dataModel";
import {
  continueAutoJoinProfile,
  countEffectiveMembersWithRole,
  countMembersWithRole,
  getActiveOrganizationBySlug,
  getActiveOrgMember,
  getMembership,
  getMembershipForOrgUser,
  getOldestActiveOrganization,
  getOrganizationById,
  getOrganizationBySlug,
  getProfileById,
  getProfileByUserId,
  getProfileDisplayName,
  getProfileNamesByIds,
  getProfilesByUserIds,
  hasActiveOrgMembership,
  isActiveOrgMembership,
  isActiveProfileAndMember,
  isOrganizationActive,
  isProfileSuspendedProfile,
  listActiveOrganizations,
  listMyOrganizationsPage,
  listOrgMemberships,
  listOrgMembershipsByRole,
  listOrgMembershipsPage,
  resolveDefaultOrganizationMembership,
  resolveDefaultOrganizationMembershipForProfile,
} from "../convex/identity/service";
import {
  collectFilteredKeysetPage,
  encodeTimeIdCursor,
} from "../convex/lib/pagination";
import { insertOrg, type TestConvex } from "./fixtures";
import { setupUsers } from "./helper";

async function org(
  t: TestConvex,
  name: string,
  slug: string,
  status: "active" | "archived" = "active",
): Promise<Id<"organizations">> {
  const id = await insertOrg(t, { name, slug });
  if (status !== "active") {
    await t.run((ctx) => ctx.db.patch("organizations", id, { status }));
  }
  return id;
}

const prof = (
  t: TestConvex,
  userId: string,
  name: string,
  extra: Partial<
    Pick<
      Doc<"userProfile">,
      "accountStatus" | "banExpiresAt" | "accountDeletedAt"
    >
  > = {},
) =>
  t.run((ctx) =>
    ctx.db.insert("userProfile", {
      userId,
      name,
      email: `${userId}@example.test`,
      privileges: [],
      accountStatus: "active",
      ...extra,
    }),
  );

const mem = (
  t: TestConvex,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
  role: Doc<"memberships">["role"],
  status: Doc<"memberships">["status"] = "active",
) =>
  t.run((ctx) =>
    ctx.db.insert("memberships", {
      organizationId,
      userProfileId,
      role,
      status,
    }),
  );

describe("identity service API", () => {
  test("organization lookups preserve raw vs active semantics and bounded active lists", async () => {
    const { t } = await setupUsers();
    const activeA = await org(t, "Active A", "active-a");
    const activeB = await org(t, "Active B", "active-b");
    const archived = await org(t, "Archived", "archived-org", "archived");

    await t.run(async (ctx) => {
      expect((await getOrganizationBySlug(ctx, "active-a"))?._id).toBe(activeA);
      expect((await getOrganizationBySlug(ctx, "archived-org"))?._id).toBe(
        archived,
      );
      expect(await getOrganizationBySlug(ctx, "missing-org")).toBeNull();

      const byIdArchived = await getOrganizationById(ctx, archived);
      expect(byIdArchived?.status).toBe("archived");
      expect(isOrganizationActive(byIdArchived)).toBe(false);

      expect(
        (await getActiveOrganizationBySlug(ctx, "  active-a  "))?._id,
      ).toBe(activeA);
      for (const s of ["archived-org", "   ", undefined]) {
        expect(await getActiveOrganizationBySlug(ctx, s)).toBeNull();
      }
      for (const scan of [undefined, 1, 5]) {
        expect((await getOldestActiveOrganization(ctx, scan))?._id).toBe(
          activeA,
        );
      }

      const p1 = await listActiveOrganizations(ctx, { limit: 1 });
      expect(p1.truncated).toBe(true);
      expect(p1.organizations.map((o) => o._id)).toEqual([activeA]);
      const p2 = await listActiveOrganizations(ctx, { limit: 2 });
      expect(p2.truncated).toBe(false);
      expect(p2.organizations.map((o) => o._id)).toEqual([activeA, activeB]);
    });

    for (const badLimit of [0, -1, 1.5, Number.NaN, 501]) {
      await expect(
        t.run((ctx) => listActiveOrganizations(ctx, { limit: badLimit })),
      ).rejects.toThrow(/limit must be an integer in \[1, 500\]/);
      await expect(
        t.run((ctx) => getOldestActiveOrganization(ctx, badLimit)),
      ).rejects.toThrow(/scanLimit must be an integer in \[1, 500\]/);
    }
  });

  test("profile helpers align ids, return null for missing rows, and honor fallbacks", async () => {
    const { t, harleyId, makerId, harleyAuthId } = await setupUsers();
    const missingId = await prof(t, "ghost-profile", "Ghost");
    await t.run((ctx) => ctx.db.delete("userProfile", missingId));

    await t.run(async (ctx) => {
      expect((await getProfileById(ctx, harleyId))?._id).toBe(harleyId);
      expect((await getProfileByUserId(ctx, harleyAuthId))?._id).toBe(harleyId);
      expect(
        (
          await getProfilesByUserIds(ctx, [
            harleyAuthId,
            "missing-subject",
            harleyAuthId,
          ])
        ).map((p) => p?._id ?? null),
      ).toEqual([harleyId, null, harleyId]);
      expect(
        await getProfileNamesByIds(ctx, [harleyId, missingId, makerId]),
      ).toEqual(["Harley", null, "Maker"]);
      expect(await getProfileDisplayName(ctx, harleyId)).toBe("Harley");
      expect(
        await getProfileDisplayName(ctx, missingId, "Unknown Client"),
      ).toBe("Unknown Client");
      expect(await getProfileDisplayName(ctx, missingId)).toBe("Unknown");
    });
  });

  test("default-org resolution skips suspended memberships and archived orgs in oldest-first order", async () => {
    const { t, harleyId, aeraId, makerId } = await setupUsers();
    const archivedOrg = await org(
      t,
      "Old Archived",
      "old-archived",
      "archived",
    );
    const suspendedOrg = await org(
      t,
      "Suspended Membership Org",
      "suspended-membership-org",
    );
    const activeOrg = await org(t, "Active Default Org", "active-default-org");
    const newerOrg = await org(t, "Newer Active Org", "newer-active-org");

    await mem(t, archivedOrg, harleyId, "owner");
    await mem(t, suspendedOrg, harleyId, "admin", "suspended");
    const chosenId = await mem(t, activeOrg, harleyId, "staff");
    await mem(t, newerOrg, harleyId, "member");
    await mem(t, activeOrg, makerId, "member", "suspended");
    await mem(t, archivedOrg, makerId, "member");
    await mem(t, activeOrg, aeraId, "owner");

    await t.run(async (ctx) => {
      const resolved = await resolveDefaultOrganizationMembershipForProfile(
        ctx,
        harleyId,
      );
      expect(resolved?.membership._id).toBe(chosenId);
      expect(resolved?.membership.organizationId).toBe(activeOrg);
      expect(resolved?.organization._id).toBe(activeOrg);
      expect(resolved?.organization.status).toBe("active");
      expect(
        (await resolveDefaultOrganizationMembership(ctx, harleyId))?.membership
          ._id,
      ).toBe(chosenId);
      expect(
        await resolveDefaultOrganizationMembershipForProfile(ctx, makerId),
      ).toBeNull();

      const raw = await listOrgMemberships(ctx, activeOrg);
      expect(raw).toHaveLength(3);
      expect(raw.find((r) => r.userProfileId === harleyId)).toMatchObject({
        role: "staff",
        status: "active",
      });
      expect(raw.find((r) => r.userProfileId === makerId)).toMatchObject({
        role: "member",
        status: "suspended",
      });
      expect(raw.find((r) => r.userProfileId === aeraId)).toMatchObject({
        role: "owner",
        status: "active",
      });

      expect(await getMembershipForOrgUser(ctx, newerOrg, aeraId)).toBeNull();
      expect(await getMembership(ctx, newerOrg, aeraId)).toBeNull();
      expect(await getActiveOrgMember(ctx, newerOrg, aeraId)).toBeNull();
      expect(await hasActiveOrgMembership(ctx, newerOrg, aeraId)).toBe(false);
    });
  });

  test("active membership/profile eligibility gates archived orgs, suspension, and tombstones", async () => {
    const { t, harleyId, makerId } = await setupUsers();
    const activeOrg = await org(t, "Eligibility Active", "eligibility-active");
    const archivedOrg = await org(
      t,
      "Eligibility Archived",
      "eligibility-archived",
      "archived",
    );
    const expiredBanId = await prof(t, "expired-ban-profile", "Expired Ban", {
      accountStatus: "suspended",
      banExpiresAt: 1_000,
    });
    const deletedId = await prof(
      t,
      "deleted-tombstone-profile",
      "Deleted Tombstone",
      {
        accountDeletedAt: 500,
      },
    );
    const bannedId = await prof(t, "permanent-ban-profile", "Permanent Ban", {
      accountStatus: "suspended",
    });

    for (const [orgId, pid, status] of [
      [activeOrg, harleyId, "active"],
      [archivedOrg, harleyId, "active"],
      [activeOrg, makerId, "suspended"],
      [activeOrg, expiredBanId, "active"],
      [activeOrg, deletedId, "active"],
      [activeOrg, bannedId, "active"],
    ] as const) {
      await mem(t, orgId, pid, "member", status);
    }

    await t.run(async (ctx) => {
      const activePair = await getActiveOrgMember(
        ctx,
        activeOrg,
        harleyId,
        2_000,
      );
      expect(activePair?.profile._id).toBe(harleyId);
      expect(activePair?.membership.organizationId).toBe(activeOrg);
      expect(
        (await getActiveOrgMember(ctx, archivedOrg, harleyId, 2_000))?.profile
          ._id,
      ).toBe(harleyId);
      expect(await hasActiveOrgMembership(ctx, archivedOrg, harleyId)).toBe(
        false,
      );
      expect(
        await isActiveProfileAndMember(ctx, archivedOrg, harleyId, 2_000),
      ).toBe(false);
      expect(
        await getActiveOrgMember(ctx, activeOrg, makerId, 2_000),
      ).toBeNull();
      expect(await hasActiveOrgMembership(ctx, activeOrg, makerId)).toBe(false);
      expect(
        await isActiveProfileAndMember(ctx, activeOrg, harleyId, 2_000),
      ).toBe(true);
      expect(
        await getActiveOrgMember(ctx, activeOrg, expiredBanId, 500),
      ).toBeNull();
      expect(
        (await getActiveOrgMember(ctx, activeOrg, expiredBanId, 1_000))?.profile
          ._id,
      ).toBe(expiredBanId);
      expect(
        await isActiveProfileAndMember(ctx, activeOrg, expiredBanId, 2_000),
      ).toBe(true);
      expect(
        await getActiveOrgMember(ctx, activeOrg, deletedId, 2_000),
      ).toBeNull();
      expect(
        await isActiveProfileAndMember(ctx, activeOrg, bannedId, 2_000),
      ).toBe(false);
      expect((await getOrganizationById(ctx, activeOrg))?.status).toBe(
        "active",
      );
      expect(
        isProfileSuspendedProfile(
          { accountStatus: "suspended", banExpiresAt: 1_000 },
          500,
        ),
      ).toBe(true);
      expect(
        isProfileSuspendedProfile(
          { accountStatus: "suspended", banExpiresAt: 1_000 },
          1_000,
        ),
      ).toBe(false);
      expect(
        isActiveOrgMembership(
          await getMembershipForOrgUser(ctx, activeOrg, makerId),
        ),
      ).toBe(false);
    });
  });

  test("bounded role lists and effective member counts handle status, missing profiles, and explicit now", async () => {
    const { t, harleyId, aeraId, makerId } = await setupUsers();
    const orgId = await org(t, "Count Org", "count-org");
    const ghostId = await prof(t, "count-ghost", "Ghost");
    await t.run((ctx) => ctx.db.delete("userProfile", ghostId));
    const tempBanId = await prof(t, "count-temp-ban", "Temp Ban", {
      accountStatus: "suspended",
      banExpiresAt: 1_000,
    });

    await mem(t, orgId, harleyId, "staff");
    const excludedId = await mem(t, orgId, makerId, "staff");
    await mem(t, orgId, aeraId, "staff");
    await mem(t, orgId, ghostId, "staff");
    await mem(t, orgId, tempBanId, "staff");
    await mem(t, orgId, harleyId, "member", "suspended");
    await t.run((ctx) =>
      ctx.db.patch("userProfile", aeraId, { accountStatus: "suspended" }),
    );

    await t.run(async (ctx) => {
      const staffLimit1 = await listOrgMembershipsByRole(
        ctx,
        orgId,
        "staff",
        1,
      );
      expect(staffLimit1).toHaveLength(1);
      expect(staffLimit1[0]?.organizationId).toBe(orgId);

      const staffAll = await listOrgMembershipsByRole(ctx, orgId, "staff", 10);
      expect(staffAll).toHaveLength(5);
      expect(
        staffAll.every((r) => r.organizationId === orgId && r.role === "staff"),
      ).toBe(true);

      const memberRows = await listOrgMembershipsByRole(
        ctx,
        orgId,
        "member",
        10,
      );
      expect(memberRows).toHaveLength(1);
      expect(memberRows[0]?.status).toBe("suspended");

      expect(
        await countEffectiveMembersWithRole(
          ctx,
          orgId,
          "staff",
          undefined,
          500,
        ),
      ).toBe(2);
      expect(
        await countEffectiveMembersWithRole(
          ctx,
          orgId,
          "staff",
          undefined,
          2_000,
        ),
      ).toBe(3);
      expect(
        await countEffectiveMembersWithRole(
          ctx,
          orgId,
          "staff",
          excludedId,
          2_000,
        ),
      ).toBe(2);
      expect(await countMembersWithRole(ctx, orgId, "staff", 2_000)).toBe(3);
      expect(await countEffectiveMembersWithRole(ctx, orgId, "staff")).toBe(3);
    });

    for (const badLimit of [
      0,
      -1,
      1.5,
      Number.NaN,
      1_001,
      null as unknown as number,
      undefined as unknown as number,
    ]) {
      await expect(
        t.run((ctx) => listOrgMembershipsByRole(ctx, orgId, "staff", badLimit)),
      ).rejects.toThrow(/limit must be an integer in \[1, 1000\]/);
    }
  });
});

describe("collectFilteredKeysetPage inclusive scan budget", () => {
  type Row = { _creationTime: number; _id: string };
  type Cursor = { creationTime: number; id: string };

  test("total raw rows fetched per page (main scan + probe) never exceed maxScan and traversal is exact", async () => {
    const patterns: Array<(index: number) => boolean> = [
      () => true,
      () => false,
      (index) => index % 5 === 0,
      (index) => index >= 17,
      (index) => index < 3,
      (index) => index % 3 === 1 && index % 4 !== 0,
    ];
    const configs = [
      { limit: 1, maxScan: 8, batchSize: 2, probeLimit: 3 },
      { limit: 3, maxScan: 10, batchSize: 4, probeLimit: 4 },
      { limit: 5, maxScan: 5, batchSize: 2, probeLimit: 2 },
      { limit: 2, maxScan: 4, batchSize: 1, probeLimit: 10 },
      { limit: 4, maxScan: 12, batchSize: 3, probeLimit: 2 },
      { limit: 1, maxScan: 3, batchSize: 1, probeLimit: 1 },
    ];
    const totals = [0, 1, 2, 10, 25];

    for (const total of totals) {
      const rows: Array<Row> = Array.from({ length: total }, (_, index) => ({
        _creationTime: 1_000 + index,
        _id: `row_${String(index).padStart(3, "0")}`,
      }));
      for (const pattern of patterns) {
        const expected = rows
          .map((_row, index) => (pattern(index) ? index : -1))
          .filter((index) => index >= 0);
        for (const config of configs) {
          let cursor: Cursor | null = null;
          const collected: number[] = [];
          let pages = 0;
          for (;;) {
            pages += 1;
            if (pages > 200) throw new Error("pagination did not terminate");
            let fetched = 0;
            const page = await collectFilteredKeysetPage<Row, number, Cursor>({
              initialCursor: cursor,
              limit: config.limit,
              maxScan: config.maxScan,
              batchSize: config.batchSize,
              probeLimit: config.probeLimit,
              fetchBatch: async (after, take) => {
                const remaining =
                  after === null
                    ? rows
                    : rows.filter(
                        (row) =>
                          row._creationTime > after.creationTime ||
                          (row._creationTime === after.creationTime &&
                            row._id > after.id),
                      );
                const batch = remaining.slice(0, take);
                fetched += batch.length;
                return batch;
              },
              predicate: (row) => pattern(Number(row._id.slice(4))),
              map: (row) => Number(row._id.slice(4)),
              encodeCursor: (row) => encodeTimeIdCursor(row),
            });
            expect(fetched).toBeLessThanOrEqual(config.maxScan);
            collected.push(...page.items);
            if (!page.hasMore) {
              expect(page.truncated).toBe(false);
              expect(page.nextCursor).toBeUndefined();
              break;
            }
            expect(page.truncated).toBe(true);
            if (page.nextCursor === undefined) {
              throw new Error("truncated page missing nextCursor");
            }
            cursor = JSON.parse(page.nextCursor) as Cursor;
          }
          expect(collected).toEqual(expected);
        }
      }
    }
  });

  test("probe at the budget edge advances past skipped rows without losing or duplicating matches", async () => {
    const rows: Array<Row> = Array.from({ length: 11 }, (_, index) => ({
      _creationTime: 500 + index,
      _id: `edge_${String(index).padStart(2, "0")}`,
    }));
    let cursor: Cursor | null = null;
    const collected: number[] = [];
    for (;;) {
      let fetched = 0;
      const page = await collectFilteredKeysetPage<Row, number, Cursor>({
        initialCursor: cursor,
        limit: 1,
        maxScan: 6,
        batchSize: 2,
        probeLimit: 2,
        fetchBatch: async (after, take) => {
          const batch = rows
            .filter(
              (row) =>
                after === null ||
                row._creationTime > after.creationTime ||
                (row._creationTime === after.creationTime &&
                  row._id > after.id),
            )
            .slice(0, take);
          fetched += batch.length;
          return batch;
        },
        predicate: (row) => Number(row._id.slice(5)) === 7,
        map: (row) => Number(row._id.slice(5)),
        encodeCursor: (row) => encodeTimeIdCursor(row),
      });
      expect(fetched).toBeLessThanOrEqual(6);
      collected.push(...page.items);
      if (!page.hasMore) break;
      if (page.nextCursor === undefined) throw new Error("missing cursor");
      cursor = JSON.parse(page.nextCursor) as Cursor;
    }
    expect(collected).toEqual([7]);
  });

  test("limit === maxScan documents the conservative truncated:true at the exact scan-budget edge", async () => {
    const rows: Array<Row> = Array.from({ length: 5 }, (_, index) => ({
      _creationTime: 1_000 + index,
      _id: `row_${String(index).padStart(3, "0")}`,
    }));
    let cursor: Cursor | null = null;
    const collected: number[] = [];
    const pages: Array<Array<number>> = [];
    for (;;) {
      let fetched = 0;
      const page = await collectFilteredKeysetPage<Row, number, Cursor>({
        initialCursor: cursor,
        limit: 5,
        maxScan: 5,
        batchSize: 2,
        probeLimit: 2,
        fetchBatch: async (after, take) => {
          const remaining =
            after === null
              ? rows
              : rows.filter(
                  (row) =>
                    row._creationTime > after.creationTime ||
                    (row._creationTime === after.creationTime &&
                      row._id > after.id),
                );
          const batch = remaining.slice(0, take);
          fetched += batch.length;
          return batch;
        },
        predicate: () => true,
        map: (row) => Number(row._id.slice(4)),
        encodeCursor: (row) => encodeTimeIdCursor(row),
      });
      expect(fetched).toBeLessThanOrEqual(5);
      collected.push(...page.items);
      pages.push(page.items);
      if (!page.hasMore) {
        expect(page.truncated).toBe(false);
        expect(page.nextCursor).toBeUndefined();
        break;
      }
      if (page.nextCursor === undefined) throw new Error("missing cursor");
      cursor = JSON.parse(page.nextCursor) as Cursor;
    }
    expect(collected).toEqual([0, 1, 2, 3, 4]);
    // With limit === maxScan there is no budget left to probe a sixth row; a
    // full batch is conservatively truncated and the client learns EOF from a
    // trailing short (empty) page, preserving the inclusive maxScan budget.
    expect(pages).toEqual([[0, 1, 2, 3, 4], []]);
  });

  test("limit < maxScan reserves the probe budget and avoids a trailing empty page at EOF", async () => {
    const rows: Array<Row> = Array.from({ length: 5 }, (_, index) => ({
      _creationTime: 1_000 + index,
      _id: `row_${String(index).padStart(3, "0")}`,
    }));
    let cursor: Cursor | null = null;
    const collected: number[] = [];
    for (;;) {
      let fetched = 0;
      const page = await collectFilteredKeysetPage<Row, number, Cursor>({
        initialCursor: cursor,
        limit: 4,
        maxScan: 5,
        batchSize: 2,
        probeLimit: 2,
        fetchBatch: async (after, take) => {
          const remaining =
            after === null
              ? rows
              : rows.filter(
                  (row) =>
                    row._creationTime > after.creationTime ||
                    (row._creationTime === after.creationTime &&
                      row._id > after.id),
                );
          const batch = remaining.slice(0, take);
          fetched += batch.length;
          return batch;
        },
        predicate: () => true,
        map: (row) => Number(row._id.slice(4)),
        encodeCursor: (row) => encodeTimeIdCursor(row),
      });
      expect(fetched).toBeLessThanOrEqual(5);
      collected.push(...page.items);
      if (!page.hasMore) break;
      if (page.nextCursor === undefined) throw new Error("missing cursor");
      cursor = JSON.parse(page.nextCursor) as Cursor;
    }
    expect(collected).toEqual([0, 1, 2, 3, 4]);
  });

  test("limit === maxScan returns truncated:false when the page ends exactly at EOF", async () => {
    const rows: Array<Row> = Array.from({ length: 3 }, (_, index) => ({
      _creationTime: 1_000 + index,
      _id: `row_${String(index).padStart(3, "0")}`,
    }));
    let fetched = 0;
    const page = await collectFilteredKeysetPage<Row, number, Cursor>({
      initialCursor: null,
      limit: 5,
      maxScan: 5,
      batchSize: 2,
      probeLimit: 2,
      fetchBatch: async (after, take) => {
        const remaining =
          after === null
            ? rows
            : rows.filter(
                (row) =>
                  row._creationTime > after.creationTime ||
                  (row._creationTime === after.creationTime &&
                    row._id > after.id),
              );
        const batch = remaining.slice(0, take);
        fetched += batch.length;
        return batch;
      },
      predicate: () => true,
      map: (row) => Number(row._id.slice(4)),
      encodeCursor: (row) => encodeTimeIdCursor(row),
    });
    expect(fetched).toBeLessThanOrEqual(5);
    expect(page.items).toEqual([0, 1, 2]);
    expect(page.truncated).toBe(false);
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toBeUndefined();
  });

  test("short page within maxScan terminates immediately without probing", async () => {
    const rows: Array<Row> = Array.from({ length: 2 }, (_, index) => ({
      _creationTime: 1_000 + index,
      _id: `row_${String(index).padStart(3, "0")}`,
    }));
    let fetched = 0;
    const page = await collectFilteredKeysetPage<Row, number, Cursor>({
      initialCursor: null,
      limit: 2,
      maxScan: 5,
      batchSize: 2,
      probeLimit: 2,
      fetchBatch: async (_after, take) => {
        const batch = rows.slice(0, take);
        fetched += batch.length;
        return batch;
      },
      predicate: () => true,
      map: (row) => Number(row._id.slice(4)),
      encodeCursor: (row) => encodeTimeIdCursor(row),
    });
    expect(fetched).toBeLessThanOrEqual(5);
    expect(page.items).toEqual([0, 1]);
    expect(page.truncated).toBe(false);
    expect(page.nextCursor).toBeUndefined();
  });

  test("maxScan === 1 has no probe budget and marks a full batch conservatively truncated", async () => {
    const rows: Array<Row> = [{ _creationTime: 1_000, _id: "row_000" }];
    const pages: Array<Array<number>> = [];
    let cursor: Cursor | null = null;
    for (let index = 0; index < 2; index += 1) {
      let fetched = 0;
      const page = await collectFilteredKeysetPage<Row, number, Cursor>({
        initialCursor: cursor,
        limit: 1,
        maxScan: 1,
        batchSize: 1,
        probeLimit: 1,
        fetchBatch: async (after, take) => {
          const remaining =
            after === null
              ? rows
              : rows.filter(
                  (row) =>
                    row._creationTime > after.creationTime ||
                    (row._creationTime === after.creationTime &&
                      row._id > after.id),
                );
          const batch = remaining.slice(0, take);
          fetched += batch.length;
          return batch;
        },
        predicate: () => true,
        map: (row) => Number(row._id.slice(4)),
        encodeCursor: (row) => encodeTimeIdCursor(row),
      });
      expect(fetched).toBeLessThanOrEqual(1);
      pages.push(page.items);
      if (index === 0) {
        expect(page.truncated).toBe(true);
        expect(page.nextCursor).toBeDefined();
        cursor = JSON.parse(page.nextCursor ?? "null") as Cursor;
      } else {
        expect(page.items).toEqual([]);
        expect(page.truncated).toBe(false);
        expect(page.nextCursor).toBeUndefined();
      }
    }
    expect(pages).toEqual([[0], []]);
  });
});

describe("identity cursor decoders fail closed without normalizeId (T02-03)", () => {
  const missingNormalizeCtx = { db: {} };

  test("listActiveOrganizations, listMyOrganizationsPage, and continueAutoJoinProfile reject cursors with ConvexError, never TypeError", async () => {
    const orgCursor = JSON.stringify({ creationTime: 1, id: "org_forged" });
    await expect(
      listActiveOrganizations(
        missingNormalizeCtx as unknown as Parameters<
          typeof listActiveOrganizations
        >[0],
        { limit: 1, cursor: orgCursor },
      ),
    ).rejects.toThrow(/Invalid organization page cursor/);

    const myOrgsCursor = JSON.stringify({
      scope: "myOrganizations",
      creationTime: 1,
      id: "mem_forged",
    });
    await expect(
      listMyOrganizationsPage(
        missingNormalizeCtx as unknown as Parameters<
          typeof listMyOrganizationsPage
        >[0],
        {
          userProfileId: "user_forged" as Id<"userProfile">,
          limit: 1,
          cursor: myOrgsCursor,
        },
      ),
    ).rejects.toThrow(/Invalid my-organizations page cursor/);

    await expect(
      continueAutoJoinProfile(
        missingNormalizeCtx as unknown as Parameters<
          typeof continueAutoJoinProfile
        >[0],
        {
          profileId: "user_forged" as Id<"userProfile">,
          cursorCreationTime: 1,
          cursorId: "org_forged" as Id<"organizations">,
        },
      ),
    ).rejects.toThrow(/Invalid cursorId/);

    await expect(
      listOrgMembershipsPage(
        missingNormalizeCtx as unknown as Parameters<
          typeof listOrgMembershipsPage
        >[0],
        {
          organizationId: "org_forged" as Id<"organizations">,
          limit: 1,
          cursor: JSON.stringify({
            userProfileId: "user_forged",
            creationTime: 1,
            id: "mem_forged",
          }),
        },
      ),
    ).rejects.toThrow(/Invalid organization membership page cursor/);
  });

  test("forged cursor ids rejected when normalizeId returns null", async () => {
    const nullingCtx = {
      db: { normalizeId: () => null },
    };
    await expect(
      listActiveOrganizations(
        nullingCtx as unknown as Parameters<typeof listActiveOrganizations>[0],
        {
          limit: 1,
          cursor: JSON.stringify({ creationTime: 1, id: "org_forged" }),
        },
      ),
    ).rejects.toThrow(/Invalid organization page cursor/);
    await expect(
      listMyOrganizationsPage(
        nullingCtx as unknown as Parameters<typeof listMyOrganizationsPage>[0],
        {
          userProfileId: "user_forged" as Id<"userProfile">,
          limit: 1,
          cursor: JSON.stringify({
            scope: "myOrganizations",
            creationTime: 1,
            id: "mem_forged",
          }),
        },
      ),
    ).rejects.toThrow(/Invalid my-organizations page cursor/);
  });
});
