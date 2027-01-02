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
} from "../convex/identity/helpers";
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
