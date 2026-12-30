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

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

const seedOrgs = (
  ctx: Ctx,
  count: number,
  prefix: string,
  status: "active" | "archived" = "active",
) =>
  ctx.t.run(async (c) => {
    const ids: Id<"organizations">[] = [];
    for (let i = 0; i < count; i += 1) {
      ids.push(
        await c.db.insert("organizations", {
          name: `${prefix} Org ${i}`,
          slug: `${prefix}-org-${i}`,
          timeZone: "UTC",
          currency: "PHP",
          status,
        }),
      );
    }
    return ids;
  });

const membershipsFor = (t: Ctx["t"], userProfileId: Id<"userProfile">) =>
  t.run((c) =>
    c.db
      .query("memberships")
      .withIndex("by_user", (q) => q.eq("userProfileId", userProfileId))
      .collect(),
  );

describe("identity caps adversarial: profile creation and own-profile summary", () => {
  test("upsert succeeds and auto-joins when the auto-join org sits behind 1001 non-auto-join active orgs", async () => {
    const ctx = await setupUsers();
    await seedOrgs(ctx, 1001, "caps-nonjoin");
    const autoJoinOrgId = await ctx.t.run((c) =>
      c.db.insert("organizations", {
        name: "Caps AutoJoin Org",
        slug: "caps-autojoin-org",
        timeZone: "UTC",
        currency: "PHP",
        status: "active",
        autoJoinRole: "member",
      }),
    );

    const args = {
      authUserId: "caps-adversarial-subject",
      name: "Caps User",
      email: "caps-user@example.test",
    };
    const profileId = await ctx.t.mutation(
      internal.identity.profiles.upsertProfileFromAuthUser,
      args,
    );
    await flushScheduledFunctions(ctx.t);

    const after = await ctx.t.run(async (c) => ({
      profile: await c.db.get("userProfile", profileId),
      memberships: await c.db
        .query("memberships")
        .withIndex("by_user", (q) => q.eq("userProfileId", profileId))
        .collect(),
      autoJoinMembership: await c.db
        .query("memberships")
        .withIndex("by_org_user", (q) =>
          q.eq("organizationId", autoJoinOrgId).eq("userProfileId", profileId),
        )
        .first(),
    }));
    expect(after.profile).toMatchObject({
      _id: profileId,
      email: "caps-user@example.test",
    });
    expect(after.memberships).toHaveLength(1);
    expect(after.autoJoinMembership?._id).toBeDefined();
    expect(after.autoJoinMembership).toMatchObject({
      organizationId: autoJoinOrgId,
      role: "member",
      status: "active",
    });

    expect(
      await ctx.t.mutation(
        internal.identity.profiles.upsertProfileFromAuthUser,
        args,
      ),
    ).toBe(profileId);
    expect(await membershipsFor(ctx.t, profileId)).toHaveLength(1);
  });

  test("continueAutoJoinProfile resumes strictly after its cursor and is idempotent", async () => {
    const ctx = await setupUsers();
    const [firstOrgId, secondOrgId, thirdOrgId] = await seedOrgs(
      ctx,
      3,
      "caps-cont",
    );
    if (!firstOrgId || !secondOrgId || !thirdOrgId)
      throw new Error("seed orgs missing");
    await ctx.t.run(async (c) => {
      for (const id of [firstOrgId, secondOrgId, thirdOrgId])
        await c.db.patch("organizations", id, { autoJoinRole: "member" });
    });
    const profileId = await ctx.t.run((c) =>
      c.db.insert("userProfile", {
        userId: "caps-continuation-subject",
        name: "Continuation User",
        email: "caps-continuation@example.test",
        privileges: [],
        platformAdmin: false,
        accountStatus: "active",
      }),
    );
    const secondOrg = await ctx.t.run((c) =>
      c.db.get("organizations", secondOrgId),
    );
    if (!secondOrg) throw new Error("second org missing");

    const continueArgs = {
      profileId,
      cursorCreationTime: secondOrg._creationTime,
      cursorId: secondOrgId,
    };
    expect(
      await ctx.t.mutation(
        internal.identity.profiles.continueAutoJoinProfile,
        continueArgs,
      ),
    ).toMatchObject({ isDone: true, scanned: 1, joined: 1 });
    const memberships = await membershipsFor(ctx.t, profileId);
    expect(memberships).toHaveLength(1);
    expect(memberships[0]?.organizationId).toBe(thirdOrgId);

    expect(
      (
        await ctx.t.mutation(
          internal.identity.profiles.continueAutoJoinProfile,
          continueArgs,
        )
      ).joined,
    ).toBe(0);
    expect(await membershipsFor(ctx.t, profileId)).toHaveLength(1);
  });

  test("getMyProfile succeeds with 1000 archived-org memberships before one active summary", async () => {
    const ctx = await setupUsers();
    const { harleyId } = ctx;
    const archivedIds = await seedOrgs(ctx, 1000, "caps-archived", "archived");
    const activeOrgId = await ctx.t.run(async (c) => {
      for (const organizationId of archivedIds) {
        await c.db.insert("memberships", {
          organizationId,
          userProfileId: harleyId,
          role: "member",
          status: "active",
        });
      }
      const id = await c.db.insert("organizations", {
        name: "Caps Active Org",
        slug: "caps-active-org",
        timeZone: "UTC",
        currency: "PHP",
        status: "active",
      });
      await c.db.insert("memberships", {
        organizationId: id,
        userProfileId: harleyId,
        role: "member",
        status: "active",
      });
      return id;
    });

    expect(await membershipsFor(ctx.t, harleyId)).toHaveLength(1001);
    const myProfile = await ctx.tHarley.query(
      api.identity.profiles.getMyProfile,
      {},
    );
    expect(myProfile.memberships).toHaveLength(1);
    expect(myProfile.memberships[0]).toMatchObject({
      organizationId: activeOrgId,
      organizationName: "Caps Active Org",
      organizationSlug: "caps-active-org",
      status: "active",
    });
    expect(myProfile.defaultOrganizationId).toBe(activeOrgId);
    expect(myProfile.organization?._id).toBe(activeOrgId);
  });
});
