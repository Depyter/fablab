// Adversarial regression tests for the identity profile caps that used to
// brick onboarding: `upsertProfileFromAuthUser` threw when >1,000 active
// organizations existed (even non-auto-join ones), and `getMyProfile`
// threw when a user had >1,000 total memberships (even if nearly all
// pointed at archived orgs). Both paths now keyset-paginate in batches.
//
// Seeding note: convex-test assigns strictly increasing `_creationTime`
// and zero-padded sortable `_id`s per insert, so rows inserted in a loop
// in one `t.run` are in deterministic index order.
import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { flushScheduledFunctions, setupUsers } from "./helper";

type TestConvex = Awaited<ReturnType<typeof setupUsers>>;

async function seedOrgs(
  ctx: TestConvex,
  count: number,
  prefix: string,
): Promise<Id<"organizations">[]> {
  return await ctx.t.run(async (c) => {
    const ids: Id<"organizations">[] = [];
    for (let i = 0; i < count; i += 1) {
      ids.push(
        await c.db.insert("organizations", {
          name: `${prefix} Org ${i}`,
          slug: `${prefix}-org-${i}`,
          timeZone: "UTC",
          currency: "PHP",
          status: "active",
        }),
      );
    }
    return ids;
  });
}

describe("identity caps adversarial: profile creation and own-profile summary", () => {
  test("upsert succeeds and auto-joins when the auto-join org sits behind 1001 non-auto-join active orgs", async () => {
    const ctx = await setupUsers();
    await seedOrgs(ctx, 1001, "caps-nonjoin");

    const { autoJoinOrgId } = await ctx.t.run(async (c) => {
      const autoJoinOrgId = await c.db.insert("organizations", {
        name: "Caps AutoJoin Org",
        slug: "caps-autojoin-org",
        timeZone: "UTC",
        currency: "PHP",
        status: "active",
        autoJoinRole: "member",
      });
      return { autoJoinOrgId };
    });

    const profileId = await ctx.t.mutation(
      internal.identity.profiles.upsertProfileFromAuthUser,
      {
        authUserId: "caps-adversarial-subject",
        name: "Caps User",
        email: "caps-user@example.test",
      },
    );
    await flushScheduledFunctions(ctx.t);

    const after = await ctx.t.run(async (c) => {
      const profile = await c.db.get("userProfile", profileId);
      const memberships = await c.db
        .query("memberships")
        .withIndex("by_user", (q) => q.eq("userProfileId", profileId))
        .collect();
      const autoJoinMembership = await c.db
        .query("memberships")
        .withIndex("by_org_user", (q) =>
          q.eq("organizationId", autoJoinOrgId).eq("userProfileId", profileId),
        )
        .first();
      return { profile, memberships, autoJoinMembership };
    });
    expect(after.profile?._id).toBe(profileId);
    expect(after.profile?.email).toBe("caps-user@example.test");
    expect(after.memberships).toHaveLength(1);
    expect(after.autoJoinMembership?._id).toBeDefined();
    expect(after.autoJoinMembership?.organizationId).toBe(autoJoinOrgId);
    expect(after.autoJoinMembership?.role).toBe("member");
    expect(after.autoJoinMembership?.status).toBe("active");

    // Replay stays idempotent: same profile, still exactly one membership.
    const replayed = await ctx.t.mutation(
      internal.identity.profiles.upsertProfileFromAuthUser,
      {
        authUserId: "caps-adversarial-subject",
        name: "Caps User",
        email: "caps-user@example.test",
      },
    );
    expect(replayed).toBe(profileId);
    const countAfterReplay = await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("memberships")
        .withIndex("by_user", (q) => q.eq("userProfileId", profileId))
        .collect();
      return rows.length;
    });
    expect(countAfterReplay).toBe(1);
  });

  test("continueAutoJoinProfile resumes strictly after its cursor and is idempotent", async () => {
    const ctx = await setupUsers();
    const orgIds = await seedOrgs(ctx, 3, "caps-cont");
    const [firstOrgId, secondOrgId, thirdOrgId] = orgIds;
    if (!firstOrgId || !secondOrgId || !thirdOrgId) {
      throw new Error("seed orgs missing");
    }
    // Make all three orgs auto-join.
    await ctx.t.run(async (c) => {
      for (const organizationId of [firstOrgId, secondOrgId, thirdOrgId]) {
        await c.db.patch("organizations", organizationId, {
          autoJoinRole: "member",
        });
      }
    });
    const profileId = await ctx.t.run(async (c) =>
      c.db.insert("userProfile", {
        userId: "caps-continuation-subject",
        name: "Continuation User",
        email: "caps-continuation@example.test",
        privileges: [],
        platformAdmin: false,
        accountStatus: "active",
      }),
    );
    const secondOrg = await ctx.t.run(async (c) =>
      c.db.get("organizations", secondOrgId),
    );
    if (!secondOrg) throw new Error("second org missing");

    const result = await ctx.t.mutation(
      internal.identity.profiles.continueAutoJoinProfile,
      {
        profileId,
        cursorCreationTime: secondOrg._creationTime,
        cursorId: secondOrgId,
      },
    );
    expect(result.isDone).toBe(true);
    expect(result.scanned).toBe(1);
    expect(result.joined).toBe(1);

    const memberships = await ctx.t.run(async (c) =>
      c.db
        .query("memberships")
        .withIndex("by_user", (q) => q.eq("userProfileId", profileId))
        .collect(),
    );
    expect(memberships).toHaveLength(1);
    expect(memberships[0]?.organizationId).toBe(thirdOrgId);

    // Replaying the same continuation joins nothing new.
    const replay = await ctx.t.mutation(
      internal.identity.profiles.continueAutoJoinProfile,
      {
        profileId,
        cursorCreationTime: secondOrg._creationTime,
        cursorId: secondOrgId,
      },
    );
    expect(replay.joined).toBe(0);
    const afterReplay = await ctx.t.run(async (c) =>
      c.db
        .query("memberships")
        .withIndex("by_user", (q) => q.eq("userProfileId", profileId))
        .collect(),
    );
    expect(afterReplay).toHaveLength(1);
  });

  test("getMyProfile succeeds with 1000 archived-org memberships before one active summary", async () => {
    const ctx = await setupUsers();
    const { harleyId } = ctx;

    const { activeOrgId } = await ctx.t.run(async (c) => {
      for (let i = 0; i < 1000; i += 1) {
        const archivedOrgId = await c.db.insert("organizations", {
          name: `Caps Archived Org ${i}`,
          slug: `caps-archived-org-${i}`,
          timeZone: "UTC",
          currency: "PHP",
          status: "archived",
        });
        await c.db.insert("memberships", {
          organizationId: archivedOrgId,
          userProfileId: harleyId,
          role: "member",
          status: "active",
        });
      }
      const activeOrgId = await c.db.insert("organizations", {
        name: "Caps Active Org",
        slug: "caps-active-org",
        timeZone: "UTC",
        currency: "PHP",
        status: "active",
      });
      await c.db.insert("memberships", {
        organizationId: activeOrgId,
        userProfileId: harleyId,
        role: "member",
        status: "active",
      });
      return { activeOrgId };
    });

    const totalMemberships = await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("memberships")
        .withIndex("by_user", (q) => q.eq("userProfileId", harleyId))
        .collect();
      return rows.length;
    });
    expect(totalMemberships).toBe(1001);

    const myProfile = await ctx.tHarley.query(
      api.identity.profiles.getMyProfile,
      {},
    );
    expect(myProfile.memberships).toHaveLength(1);
    expect(myProfile.memberships[0]?.organizationId).toBe(activeOrgId);
    expect(myProfile.memberships[0]?.organizationName).toBe("Caps Active Org");
    expect(myProfile.memberships[0]?.organizationSlug).toBe("caps-active-org");
    expect(myProfile.memberships[0]?.status).toBe("active");
    // Default-org logic preserved: oldest active membership in an active
    // org is the final seeded one.
    expect(myProfile.defaultOrganizationId).toBe(activeOrgId);
    expect(myProfile.organization?._id).toBe(activeOrgId);
  });
});
