import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import type { MutationCtx } from "../convex/_generated/server";
import { resolveDefaultOrganizationMembershipForProfile } from "../convex/identity/service";
import { createOrg } from "./fixtures";
import { setupUsers, type TestConvex } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type MutationContext = MutationCtx;
type OrgId = Id<"organizations">;
type OrgStatus = "active" | "archived";
const insertProfile = (
  ctx: MutationContext,
  userId: string,
  name: string,
  email: string,
) =>
  ctx.db.insert("userProfile", {
    userId,
    name,
    email,
    privileges: [],
    accountStatus: "active",
  });
const invite = (ctx: Ctx, organizationId: OrgId, email: string) =>
  ctx.tMaker.mutation(api.identity.memberships.inviteMember, {
    organizationId,
    email,
    role: "member",
  });
async function seedDecoys(
  t: TestConvex,
  organizationId: OrgId,
  targetEmail: string,
  decoyCount: number,
  prefix: string,
) {
  return await t.run(async (ctx) => {
    const [local = "victim", domain = "crowd.test"] = targetEmail.split("@");
    for (let i = 0; i < decoyCount; i++) {
      await insertProfile(
        ctx,
        `${prefix}-decoy-${i}`,
        `Decoy ${i}`,
        `${local}@${domain}${i}`,
      );
    }
    const targetProfileId = await insertProfile(
      ctx,
      `${prefix}-target`,
      "Target Member",
      targetEmail,
    );
    await ctx.db.insert("memberships", {
      organizationId,
      userProfileId: targetProfileId,
      role: "member",
      status: "active",
    });
  });
}
const orgRow = (
  ctx: MutationContext,
  name: string,
  slug: string,
  status: OrgStatus,
) =>
  ctx.db.insert("organizations", {
    name,
    slug,
    timeZone: "Asia/Manila",
    currency: "PHP",
    status,
  });
async function seedCrowdedMemberships(
  ctx: MutationContext,
  organizationId: OrgId,
  userProfileId: Id<"userProfile">,
) {
  for (let i = 0; i < 1005; i++) {
    await ctx.db.insert("memberships", {
      organizationId,
      userProfileId,
      role: "member",
      status: i % 2 === 0 ? "active" : "suspended",
    });
  }
}
describe("membership integrity adversarial cases", () => {
  for (const [label, decoyCount, prefix, errorPattern] of [
    [
      "invite duplicate check finds an exact member ranked after >=11 decoys sharing search tokens (regression: silent take(10) missed the member)",
      15,
      "within-window",
      /already a member/,
    ],
    [
      "invite duplicate check fails closed when >100 decoys bury the exact member past the search window (regression: probable duplicate invite)",
      105,
      "overflow",
      /Too many matching profiles/,
    ],
  ] as const) {
    test(label, async () => {
      const ctx = await setupUsers();
      const orgId = await createOrg(ctx, `Decoy ${prefix}`);
      await seedDecoys(ctx.t, orgId, "victim@crowd.test", decoyCount, prefix);
      await expect(invite(ctx, orgId, "victim@crowd.test")).rejects.toThrow(
        errorPattern,
      );
      const invites = await ctx.t.run((c) =>
        c.db
          .query("invitations")
          .withIndex("by_org_email", (q) =>
            q.eq("organizationId", orgId).eq("email", "victim@crowd.test"),
          )
          .collect(),
      );
      expect(invites).toHaveLength(0);
    });
  }
  test("removeMember expires pending invitations for the removed profile so a stale invite cannot recreate membership (regression: removed member rejoins via old invite)", async () => {
    const ctx = await setupUsers();
    const { t, tMaker, tHarley, harleyId } = ctx;
    const organizationId = await createOrg(ctx, "Removal Invite Lab");
    const { invitationId } = await invite(
      ctx,
      organizationId,
      "delivered+harley@resend.dev",
    );
    const membershipId = await t.run((c) =>
      c.db.insert("memberships", {
        organizationId,
        userProfileId: harleyId,
        role: "member",
        status: "active",
      }),
    );
    const { invitationId: otherId } = await invite(
      ctx,
      organizationId,
      "other-person@example.com",
    );
    await tMaker.mutation(api.identity.memberships.removeMember, {
      organizationId,
      membershipId,
    });
    const invitationStatus = async (id: Id<"invitations">) =>
      (await t.run((c) => c.db.get("invitations", id)))?.status;
    expect(await invitationStatus(invitationId)).toBe("expired");
    expect(await invitationStatus(otherId)).toBe("pending");
    await expect(
      tHarley.mutation(api.identity.memberships.acceptInvitation, {
        invitationId,
      }),
    ).rejects.toThrow(/no longer pending/);
    expect(
      await t.run((c) =>
        c.db
          .query("memberships")
          .withIndex("by_org_user", (q) =>
            q
              .eq("organizationId", organizationId)
              .eq("userProfileId", harleyId),
          )
          .first(),
      ),
    ).toBeNull();
  });
  test("default-org resolution scans past 1000 archived/suspended memberships to the first active org and authz getCurrentUser works (regression: 1000-row cap threw in the authz path)", async () => {
    const { t, tHarley, harleyId } = await setupUsers();
    const chosenId = await t.run(async (ctx) => {
      const archivedId = await orgRow(
        ctx,
        "Archived Crowd",
        "archived-crowd",
        "archived",
      );
      const activeId = await orgRow(
        ctx,
        "Active Late Org",
        "active-late-org",
        "active",
      );
      await seedCrowdedMemberships(ctx, archivedId, harleyId);
      return await ctx.db.insert("memberships", {
        organizationId: activeId,
        userProfileId: harleyId,
        role: "member",
        status: "active",
      });
    });
    const resolved = await t.run((ctx) =>
      resolveDefaultOrganizationMembershipForProfile(ctx, harleyId),
    );
    expect(resolved?.membership._id).toBe(chosenId);
    expect(resolved?.organization.status).toBe("active");
    expect(
      (await tHarley.query(api.auth.getCurrentUser, {})).subject,
    ).toBeDefined();
  });
  test("default-org resolution beyond 1000 rows with no eligible org returns null instead of throwing", async () => {
    const { t } = await setupUsers();
    const profileId = await t.run(async (ctx) => {
      const archivedId = await orgRow(
        ctx,
        "Only Archived",
        "only-archived",
        "archived",
      );
      const pid = await insertProfile(
        ctx,
        "crowded-null-profile",
        "Crowded Null",
        "crowded-null@example.test",
      );
      await seedCrowdedMemberships(ctx, archivedId, pid);
      return pid;
    });
    expect(
      await t.run((ctx) =>
        resolveDefaultOrganizationMembershipForProfile(ctx, profileId),
      ),
    ).toBeNull();
  });
});
