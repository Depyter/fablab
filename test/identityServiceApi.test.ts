import { describe, expect, test } from "vitest";
import type { Doc, Id } from "../convex/_generated/dataModel";
import {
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
  listOrgMemberships,
  listOrgMembershipsByRole,
  resolveDefaultOrganizationMembership,
  resolveDefaultOrganizationMembershipForProfile,
} from "../convex/identity/service";
import { setupUsers } from "./helper";

type TestConvex = Awaited<ReturnType<typeof setupUsers>>["t"];

async function insertOrganization(
  t: TestConvex,
  args: {
    name: string;
    slug: string;
    status?: "active" | "archived";
  },
): Promise<Id<"organizations">> {
  return await t.run((ctx) =>
    ctx.db.insert("organizations", {
      name: args.name,
      slug: args.slug,
      timeZone: "Asia/Manila",
      currency: "PHP",
      status: args.status ?? "active",
    }),
  );
}

async function insertProfile(
  t: TestConvex,
  args: {
    userId: string;
    name: string;
    email?: string;
    accountStatus?: "active" | "suspended";
    banExpiresAt?: number;
    accountDeletedAt?: number;
  },
): Promise<Id<"userProfile">> {
  return await t.run((ctx) =>
    ctx.db.insert("userProfile", {
      userId: args.userId,
      name: args.name,
      email: args.email ?? `${args.userId}@example.test`,
      privileges: [],
      accountStatus: args.accountStatus ?? "active",
      ...(args.banExpiresAt !== undefined
        ? { banExpiresAt: args.banExpiresAt }
        : {}),
      ...(args.accountDeletedAt !== undefined
        ? { accountDeletedAt: args.accountDeletedAt }
        : {}),
    }),
  );
}

async function insertMembership(
  t: TestConvex,
  args: {
    organizationId: Id<"organizations">;
    userProfileId: Id<"userProfile">;
    role: Doc<"memberships">["role"];
    status?: Doc<"memberships">["status"];
  },
): Promise<Id<"memberships">> {
  return await t.run((ctx) =>
    ctx.db.insert("memberships", {
      organizationId: args.organizationId,
      userProfileId: args.userProfileId,
      role: args.role,
      status: args.status ?? "active",
    }),
  );
}

describe("identity service API", () => {
  test("organization lookups preserve raw vs active semantics and bounded active lists", async () => {
    const { t } = await setupUsers();
    const activeA = await insertOrganization(t, {
      name: "Active A",
      slug: "active-a",
    });
    const activeB = await insertOrganization(t, {
      name: "Active B",
      slug: "active-b",
    });
    const archived = await insertOrganization(t, {
      name: "Archived",
      slug: "archived-org",
      status: "archived",
    });

    const results = await t.run(async (ctx) => ({
      rawActive: await getOrganizationBySlug(ctx, "active-a"),
      rawArchived: await getOrganizationBySlug(ctx, "archived-org"),
      rawMissing: await getOrganizationBySlug(ctx, "missing-org"),
      byIdArchived: await getOrganizationById(ctx, archived),
      activeTrimmed: await getActiveOrganizationBySlug(ctx, "  active-a  "),
      activeArchived: await getActiveOrganizationBySlug(ctx, "archived-org"),
      activeBlank: await getActiveOrganizationBySlug(ctx, "   "),
      activeUndefined: await getActiveOrganizationBySlug(ctx, undefined),
      oldestUnbounded: await getOldestActiveOrganization(ctx),
      oldestScan1: await getOldestActiveOrganization(ctx, 1),
      oldestScan5: await getOldestActiveOrganization(ctx, 5),
      page1: await listActiveOrganizations(ctx, { limit: 1 }),
      page2: await listActiveOrganizations(ctx, { limit: 2 }),
    }));

    expect(results.rawActive?._id).toBe(activeA);
    expect(results.rawArchived?._id).toBe(archived);
    expect(results.rawMissing).toBeNull();
    expect(results.byIdArchived?.status).toBe("archived");
    expect(isOrganizationActive(results.byIdArchived)).toBe(false);
    expect(results.activeTrimmed?._id).toBe(activeA);
    expect(results.activeArchived).toBeNull();
    expect(results.activeBlank).toBeNull();
    expect(results.activeUndefined).toBeNull();

    expect(results.oldestUnbounded?._id).toBe(activeA);
    expect(results.oldestScan1?._id).toBe(activeA);
    expect(results.oldestScan5?._id).toBe(activeA);

    expect(results.page1.truncated).toBe(true);
    expect(results.page1.organizations.map((org) => org._id)).toEqual([
      activeA,
    ]);
    expect(results.page2.truncated).toBe(false);
    expect(results.page2.organizations.map((org) => org._id)).toEqual([
      activeA,
      activeB,
    ]);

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
    const missingId = await insertProfile(t, {
      userId: "ghost-profile",
      name: "Ghost",
    });
    await t.run((ctx) => ctx.db.delete("userProfile", missingId));

    const results = await t.run(async (ctx) => ({
      byId: await getProfileById(ctx, harleyId),
      byUserId: await getProfileByUserId(ctx, harleyAuthId),
      byUserIds: await getProfilesByUserIds(ctx, [
        harleyAuthId,
        "missing-subject",
        harleyAuthId,
      ]),
      names: await getProfileNamesByIds(ctx, [harleyId, missingId, makerId]),
      displayName: await getProfileDisplayName(ctx, harleyId),
      fallback: await getProfileDisplayName(ctx, missingId, "Unknown Client"),
      defaultFallback: await getProfileDisplayName(ctx, missingId),
    }));

    expect(results.byId?._id).toBe(harleyId);
    expect(results.byUserId?._id).toBe(harleyId);
    expect(results.byUserIds.map((profile) => profile?._id ?? null)).toEqual([
      harleyId,
      null,
      harleyId,
    ]);
    expect(results.names).toEqual(["Harley", null, "Maker"]);
    expect(results.displayName).toBe("Harley");
    expect(results.fallback).toBe("Unknown Client");
    expect(results.defaultFallback).toBe("Unknown");
  });

  test("default-org resolution skips suspended memberships and archived orgs in oldest-first order", async () => {
    const { t, harleyId, aeraId, makerId } = await setupUsers();
    const archivedOrg = await insertOrganization(t, {
      name: "Old Archived",
      slug: "old-archived",
      status: "archived",
    });
    const suspendedMembershipOrg = await insertOrganization(t, {
      name: "Suspended Membership Org",
      slug: "suspended-membership-org",
    });
    const activeOrg = await insertOrganization(t, {
      name: "Active Default Org",
      slug: "active-default-org",
    });
    const newerOrg = await insertOrganization(t, {
      name: "Newer Active Org",
      slug: "newer-active-org",
    });

    await insertMembership(t, {
      organizationId: archivedOrg,
      userProfileId: harleyId,
      role: "owner",
      status: "active",
    });
    await insertMembership(t, {
      organizationId: suspendedMembershipOrg,
      userProfileId: harleyId,
      role: "admin",
      status: "suspended",
    });
    const chosenMembershipId = await insertMembership(t, {
      organizationId: activeOrg,
      userProfileId: harleyId,
      role: "staff",
      status: "active",
    });
    await insertMembership(t, {
      organizationId: newerOrg,
      userProfileId: harleyId,
      role: "member",
      status: "active",
    });
    // Maker has only suspended/archived memberships: no active default org.
    await insertMembership(t, {
      organizationId: activeOrg,
      userProfileId: makerId,
      role: "member",
      status: "suspended",
    });
    await insertMembership(t, {
      organizationId: archivedOrg,
      userProfileId: makerId,
      role: "member",
      status: "active",
    });
    await insertMembership(t, {
      organizationId: activeOrg,
      userProfileId: aeraId,
      role: "owner",
      status: "active",
    });

    const results = await t.run(async (ctx) => ({
      resolved: await resolveDefaultOrganizationMembershipForProfile(
        ctx,
        harleyId,
      ),
      alias: await resolveDefaultOrganizationMembership(ctx, harleyId),
      noneResolved: await resolveDefaultOrganizationMembershipForProfile(
        ctx,
        makerId,
      ),
      rawMemberships: await listOrgMemberships(ctx, activeOrg),
      crossOrg: await getMembershipForOrgUser(ctx, newerOrg, aeraId),
      crossOrgAlias: await getMembership(ctx, newerOrg, aeraId),
      crossOrgActive: await getActiveOrgMember(ctx, newerOrg, aeraId),
      crossOrgHasActive: await hasActiveOrgMembership(ctx, newerOrg, aeraId),
    }));

    expect(results.resolved?.membership._id).toBe(chosenMembershipId);
    expect(results.resolved?.membership.organizationId).toBe(activeOrg);
    expect(results.resolved?.organization._id).toBe(activeOrg);
    expect(results.resolved?.organization.status).toBe("active");
    expect(results.alias?.membership._id).toBe(chosenMembershipId);
    expect(results.noneResolved).toBeNull();

    // Raw org membership list keeps every active/suspended row and ignores
    // archive state; caller must gate with status/archive helpers.
    expect(results.rawMemberships).toHaveLength(3);
    expect(
      results.rawMemberships.find((row) => row.userProfileId === harleyId),
    ).toMatchObject({ role: "staff", status: "active" });
    expect(
      results.rawMemberships.find((row) => row.userProfileId === makerId),
    ).toMatchObject({ role: "member", status: "suspended" });
    expect(
      results.rawMemberships.find((row) => row.userProfileId === aeraId),
    ).toMatchObject({ role: "owner", status: "active" });
    expect(results.crossOrg).toBeNull();
    expect(results.crossOrgAlias).toBeNull();
    expect(results.crossOrgActive).toBeNull();
    expect(results.crossOrgHasActive).toBe(false);
  });

  test("active membership/profile eligibility gates archived orgs, suspension, and tombstones", async () => {
    const { t, harleyId, makerId } = await setupUsers();
    const activeOrg = await insertOrganization(t, {
      name: "Eligibility Active",
      slug: "eligibility-active",
    });
    const archivedOrg = await insertOrganization(t, {
      name: "Eligibility Archived",
      slug: "eligibility-archived",
      status: "archived",
    });
    const expiredBanProfileId = await insertProfile(t, {
      userId: "expired-ban-profile",
      name: "Expired Ban",
      accountStatus: "suspended",
      banExpiresAt: 1_000,
    });
    const deletedTombstoneProfileId = await insertProfile(t, {
      userId: "deleted-tombstone-profile",
      name: "Deleted Tombstone",
      accountStatus: "active",
      accountDeletedAt: 500,
    });
    const bannedProfileId = await insertProfile(t, {
      userId: "permanent-ban-profile",
      name: "Permanent Ban",
      accountStatus: "suspended",
    });

    await insertMembership(t, {
      organizationId: activeOrg,
      userProfileId: harleyId,
      role: "member",
      status: "active",
    });
    await insertMembership(t, {
      organizationId: archivedOrg,
      userProfileId: harleyId,
      role: "member",
      status: "active",
    });
    await insertMembership(t, {
      organizationId: activeOrg,
      userProfileId: makerId,
      role: "member",
      status: "suspended",
    });
    await insertMembership(t, {
      organizationId: activeOrg,
      userProfileId: expiredBanProfileId,
      role: "member",
      status: "active",
    });
    await insertMembership(t, {
      organizationId: activeOrg,
      userProfileId: deletedTombstoneProfileId,
      role: "member",
      status: "active",
    });
    await insertMembership(t, {
      organizationId: activeOrg,
      userProfileId: bannedProfileId,
      role: "member",
      status: "active",
    });

    const results = await t.run(async (ctx) => ({
      activePair: await getActiveOrgMember(ctx, activeOrg, harleyId, 2_000),
      archivedPairButMembershipActive: await getActiveOrgMember(
        ctx,
        archivedOrg,
        harleyId,
        2_000,
      ),
      archivedFlag: await hasActiveOrgMembership(ctx, archivedOrg, harleyId),
      archivedMemberGate: await isActiveProfileAndMember(
        ctx,
        archivedOrg,
        harleyId,
        2_000,
      ),
      suspendedMembership: await getActiveOrgMember(
        ctx,
        activeOrg,
        makerId,
        2_000,
      ),
      suspendedMembershipFlag: await hasActiveOrgMembership(
        ctx,
        activeOrg,
        makerId,
      ),
      harleyActive: await isActiveProfileAndMember(
        ctx,
        activeOrg,
        harleyId,
        2_000,
      ),
      expiredBanBeforeNow: await getActiveOrgMember(
        ctx,
        activeOrg,
        expiredBanProfileId,
        500,
      ),
      expiredBanAtNow: await getActiveOrgMember(
        ctx,
        activeOrg,
        expiredBanProfileId,
        1_000,
      ),
      expiredBanAfterNow: await isActiveProfileAndMember(
        ctx,
        activeOrg,
        expiredBanProfileId,
        2_000,
      ),
      deletedPair: await getActiveOrgMember(
        ctx,
        activeOrg,
        deletedTombstoneProfileId,
        2_000,
      ),
      bannedGate: await isActiveProfileAndMember(
        ctx,
        activeOrg,
        bannedProfileId,
        2_000,
      ),
      activeOrgRaw: await getOrganizationById(ctx, activeOrg),
      suspendedProfileCheck: isProfileSuspendedProfile(
        {
          accountStatus: "suspended",
          banExpiresAt: 1_000,
        },
        500,
      ),
      liftedProfileCheck: isProfileSuspendedProfile(
        {
          accountStatus: "suspended",
          banExpiresAt: 1_000,
        },
        1_000,
      ),
      suspendedMembershipRow: isActiveOrgMembership(
        await getMembershipForOrgUser(ctx, activeOrg, makerId),
      ),
    }));

    expect(results.activePair?.profile._id).toBe(harleyId);
    expect(results.activePair?.membership.organizationId).toBe(activeOrg);
    // getActiveOrgMember intentionally does not check org archive status.
    expect(results.archivedPairButMembershipActive?.profile._id).toBe(harleyId);
    expect(results.archivedFlag).toBe(false);
    expect(results.archivedMemberGate).toBe(false);
    expect(results.suspendedMembership).toBeNull();
    expect(results.suspendedMembershipFlag).toBe(false);
    expect(results.harleyActive).toBe(true);
    expect(results.expiredBanBeforeNow).toBeNull();
    expect(results.expiredBanAtNow?.profile._id).toBe(expiredBanProfileId);
    expect(results.expiredBanAfterNow).toBe(true);
    expect(results.deletedPair).toBeNull();
    expect(results.bannedGate).toBe(false);
    expect(results.activeOrgRaw?.status).toBe("active");
    expect(results.suspendedProfileCheck).toBe(true);
    expect(results.liftedProfileCheck).toBe(false);
    expect(results.suspendedMembershipRow).toBe(false);
  });

  test("bounded role lists and effective member counts handle status, missing profiles, and explicit now", async () => {
    const { t, harleyId, aeraId, makerId } = await setupUsers();
    const org = await insertOrganization(t, {
      name: "Count Org",
      slug: "count-org",
    });
    const ghostProfileId = await insertProfile(t, {
      userId: "count-ghost",
      name: "Ghost",
    });
    await t.run((ctx) => ctx.db.delete("userProfile", ghostProfileId));
    const tempBanProfileId = await insertProfile(t, {
      userId: "count-temp-ban",
      name: "Temp Ban",
      accountStatus: "suspended",
      banExpiresAt: 1_000,
    });

    await insertMembership(t, {
      organizationId: org,
      userProfileId: harleyId,
      role: "staff",
      status: "active",
    });
    const excludedMembershipId = await insertMembership(t, {
      organizationId: org,
      userProfileId: makerId,
      role: "staff",
      status: "active",
    });
    await insertMembership(t, {
      organizationId: org,
      userProfileId: aeraId,
      role: "staff",
      status: "active",
    });
    await insertMembership(t, {
      organizationId: org,
      userProfileId: ghostProfileId,
      role: "staff",
      status: "active",
    });
    await insertMembership(t, {
      organizationId: org,
      userProfileId: tempBanProfileId,
      role: "staff",
      status: "active",
    });
    await insertMembership(t, {
      organizationId: org,
      userProfileId: harleyId,
      role: "member",
      status: "suspended",
    });

    // Aera's seeded profile is active, so temporarily suspend her for the
    // count test (restore not needed; this test owns its fresh fixture).
    await t.run((ctx) =>
      ctx.db.patch("userProfile", aeraId, { accountStatus: "suspended" }),
    );

    const results = await t.run(async (ctx) => ({
      staffLimit1: await listOrgMembershipsByRole(ctx, org, "staff", 1),
      staffAll: await listOrgMembershipsByRole(ctx, org, "staff", 10),
      memberRows: await listOrgMembershipsByRole(ctx, org, "member", 10),
      countNow: await countEffectiveMembersWithRole(ctx, org, "staff"),
      countAt500: await countEffectiveMembersWithRole(
        ctx,
        org,
        "staff",
        undefined,
        500,
      ),
      countAt2000: await countEffectiveMembersWithRole(
        ctx,
        org,
        "staff",
        undefined,
        2_000,
      ),
      countExcludingMaker: await countEffectiveMembersWithRole(
        ctx,
        org,
        "staff",
        excludedMembershipId,
        2_000,
      ),
      countAlias: await countMembersWithRole(ctx, org, "staff", 2_000),
    }));

    expect(results.staffLimit1).toHaveLength(1);
    expect(results.staffLimit1[0]?.organizationId).toBe(org);
    expect(results.staffAll).toHaveLength(5);
    expect(
      results.staffAll.every(
        (row) => row.organizationId === org && row.role === "staff",
      ),
    ).toBe(true);
    expect(results.memberRows).toHaveLength(1);
    expect(results.memberRows[0]?.status).toBe("suspended");

    // Now=Date.now() (~2026) means Aera (suspended) and temp-ban (expired at
    // 2000) differ by timestamp; use explicit deterministic `now` values.
    // At 500: temp ban active, Aera suspended -> Harry + Maker = 2.
    expect(results.countAt500).toBe(2);
    // At 2000: temp ban lifted, Aera suspended -> Harry + Maker + temp = 3.
    expect(results.countAt2000).toBe(3);
    expect(results.countExcludingMaker).toBe(2);
    expect(results.countAlias).toBe(3);
    // Default Date.now() is past 2000: temp ban lifted, Aera suspended.
    expect(results.countNow).toBe(3);

    for (const badLimit of [0, -1, 1.5, Number.NaN, 1_001]) {
      await expect(
        t.run((ctx) => listOrgMembershipsByRole(ctx, org, "staff", badLimit)),
      ).rejects.toThrow(/limit must be an integer in \[1, 1000\]/);
    }
  });
});
