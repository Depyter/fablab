import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { resolveDefaultOrganizationMembershipForProfile } from "../convex/identity/service";
import { setupUsers } from "./helper";

type TestConvex = Awaited<ReturnType<typeof setupUsers>>["t"];

/**
 * Insert `decoyCount` profiles whose emails share search tokens with
 * `targetEmail` (they rank as search hits but are not exact matches),
 * followed by the exact-match target profile holding a membership in the
 * organization. Decoy emails keep the target's local part and domain tokens
 * with a suffixed final token (e.g. victim@crowd.test0) so the
 * `search_email` index returns them alongside the exact profile.
 */
async function seedDecoysBeforeExactMember(
  t: TestConvex,
  args: {
    organizationId: Id<"organizations">;
    targetEmail: string;
    decoyCount: number;
    prefix: string;
  },
): Promise<{ targetProfileId: Id<"userProfile"> }> {
  return await t.run(async (ctx) => {
    const targetTokens = args.targetEmail.split("@");
    const local = targetTokens[0] ?? "victim";
    const domain = targetTokens[1] ?? "crowd.test";
    for (let i = 0; i < args.decoyCount; i++) {
      await ctx.db.insert("userProfile", {
        userId: `${args.prefix}-decoy-${i}`,
        name: `Decoy ${i}`,
        email: `${local}@${domain}${i}`,
        privileges: [],
        accountStatus: "active",
      });
    }
    const targetProfileId = await ctx.db.insert("userProfile", {
      userId: `${args.prefix}-target`,
      name: "Target Member",
      email: args.targetEmail,
      privileges: [],
      accountStatus: "active",
    });
    await ctx.db.insert("memberships", {
      organizationId: args.organizationId,
      userProfileId: targetProfileId,
      role: "member",
      status: "active",
    });
    return { targetProfileId };
  });
}

async function countInvitationsForEmail(
  t: TestConvex,
  organizationId: Id<"organizations">,
  email: string,
): Promise<number> {
  return await t.run(async (ctx) => {
    const rows = await ctx.db
      .query("invitations")
      .withIndex("by_org_email", (q) =>
        q.eq("organizationId", organizationId).eq("email", email),
      )
      .collect();
    return rows.length;
  });
}

describe("membership integrity adversarial cases", () => {
  test("invite duplicate check finds an exact member ranked after >=11 decoys sharing search tokens (regression: silent take(10) missed the member)", async () => {
    const { t, tMaker } = await setupUsers();
    const { organizationId } = await tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name: "Decoy Window Lab" },
    );
    await seedDecoysBeforeExactMember(t, {
      organizationId,
      targetEmail: "victim@crowd.test",
      decoyCount: 15,
      prefix: "within-window",
    });

    // The exact profile is a member and sits inside the 101-row search
    // window, so the invite must be rejected as a duplicate member (not
    // waved through, and not the too-many-profiles fail-closed error).
    await expect(
      tMaker.mutation(api.identity.memberships.inviteMember, {
        organizationId,
        email: "victim@crowd.test",
        role: "member",
      }),
    ).rejects.toThrow(/already a member/);
    expect(
      await countInvitationsForEmail(t, organizationId, "victim@crowd.test"),
    ).toBe(0);
  });

  test("invite duplicate check fails closed when >100 decoys bury the exact member past the search window (regression: probable duplicate invite)", async () => {
    const { t, tMaker } = await setupUsers();
    const { organizationId } = await tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name: "Decoy Overflow Lab" },
    );
    await seedDecoysBeforeExactMember(t, {
      organizationId,
      targetEmail: "victim@crowd.test",
      decoyCount: 105,
      prefix: "overflow",
    });

    // 101 search hits fill the window with decoys and the exact member is
    // not among them: fail closed instead of inviting a probable member.
    await expect(
      tMaker.mutation(api.identity.memberships.inviteMember, {
        organizationId,
        email: "victim@crowd.test",
        role: "member",
      }),
    ).rejects.toThrow(/Too many matching profiles/);
    expect(
      await countInvitationsForEmail(t, organizationId, "victim@crowd.test"),
    ).toBe(0);
  });

  test("removeMember expires pending invitations for the removed profile so a stale invite cannot recreate membership (regression: removed member rejoins via old invite)", async () => {
    const { t, tMaker, tHarley, harleyId } = await setupUsers();
    const { organizationId } = await tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name: "Removal Invite Lab" },
    );

    // Pending invitation for Harley exists first...
    const { invitationId } = await tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId,
        email: "delivered+harley@resend.dev",
        role: "member",
      },
    );
    // ...then Harley becomes a member directly (auto-join/manual path),
    // leaving the invitation still pending.
    const membershipId = await t.run((ctx) =>
      ctx.db.insert("memberships", {
        organizationId,
        userProfileId: harleyId,
        role: "member",
        status: "active",
      }),
    );
    // A pending invite for someone else in the same org must survive.
    const { invitationId: otherInvitationId } = await tMaker.mutation(
      api.identity.memberships.inviteMember,
      { organizationId, email: "other-person@example.com", role: "member" },
    );

    await tMaker.mutation(api.identity.memberships.removeMember, {
      organizationId,
      membershipId,
    });

    const expiredInvite = await t.run((ctx) =>
      ctx.db.get("invitations", invitationId),
    );
    expect(expiredInvite?.status).toBe("expired");
    const survivingInvite = await t.run((ctx) =>
      ctx.db.get("invitations", otherInvitationId),
    );
    expect(survivingInvite?.status).toBe("pending");

    // Accepting the stale invite now rejects and recreates no membership.
    await expect(
      tHarley.mutation(api.identity.memberships.acceptInvitation, {
        invitationId,
      }),
    ).rejects.toThrow(/no longer pending/);
    const recreated = await t.run(async (ctx) =>
      ctx.db
        .query("memberships")
        .withIndex("by_org_user", (q) =>
          q.eq("organizationId", organizationId).eq("userProfileId", harleyId),
        )
        .first(),
    );
    expect(recreated).toBeNull();
  });

  test("default-org resolution scans past 1000 archived/suspended memberships to the first active org and authz getCurrentUser works (regression: 1000-row cap threw in the authz path)", async () => {
    const { t, tHarley, harleyId } = await setupUsers();
    const chosenMembershipId = await t.run(async (ctx) => {
      const archivedOrgId = await ctx.db.insert("organizations", {
        name: "Archived Crowd",
        slug: "archived-crowd",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "archived",
      });
      const activeOrgId = await ctx.db.insert("organizations", {
        name: "Active Late Org",
        slug: "active-late-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      // 1005 older memberships that can never be the default: active rows
      // point at an archived org, the rest are suspended.
      for (let i = 0; i < 1005; i++) {
        await ctx.db.insert("memberships", {
          organizationId: archivedOrgId,
          userProfileId: harleyId,
          role: "member",
          status: i % 2 === 0 ? "active" : "suspended",
        });
      }
      return await ctx.db.insert("memberships", {
        organizationId: activeOrgId,
        userProfileId: harleyId,
        role: "member",
        status: "active",
      });
    });

    const resolved = await t.run((ctx) =>
      resolveDefaultOrganizationMembershipForProfile(ctx, harleyId),
    );
    expect(resolved?.membership._id).toBe(chosenMembershipId);
    expect(resolved?.organization.status).toBe("active");

    // The authz wrapper path (default-org resolution) must not throw.
    const me = await tHarley.query(api.auth.getCurrentUser, {});
    expect(me.subject).toBeDefined();
  });

  test("default-org resolution beyond 1000 rows with no eligible org returns null instead of throwing", async () => {
    const { t } = await setupUsers();
    const profileId = await t.run(async (ctx) => {
      const archivedOrgId = await ctx.db.insert("organizations", {
        name: "Only Archived",
        slug: "only-archived",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "archived",
      });
      const pid = await ctx.db.insert("userProfile", {
        userId: "crowded-null-profile",
        name: "Crowded Null",
        email: "crowded-null@example.test",
        privileges: [],
        accountStatus: "active",
      });
      for (let i = 0; i < 1005; i++) {
        await ctx.db.insert("memberships", {
          organizationId: archivedOrgId,
          userProfileId: pid,
          role: "member",
          status: i % 2 === 0 ? "active" : "suspended",
        });
      }
      return pid;
    });

    const resolved = await t.run((ctx) =>
      resolveDefaultOrganizationMembershipForProfile(ctx, profileId),
    );
    expect(resolved).toBeNull();
  });
});
