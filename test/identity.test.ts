import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { flushScheduledFunctions, setupUsers } from "./helper";

async function profileIdBySubject(
  t: Awaited<ReturnType<typeof setupUsers>>["t"],
  subject: string,
): Promise<Id<"userProfile">> {
  const id = await t.run(async (ctx) => {
    const profile = await ctx.db
      .query("userProfile")
      .withIndex("by_userId", (q) => q.eq("userId", subject))
      .first();
    return profile?._id;
  });
  if (!id) throw new Error(`no profile for subject ${subject}`);
  return id;
}

describe("Phase 1 identity: organizations, memberships, suspension", () => {
  test("org creation is privilege-gated; slug uniqueness enforced", async () => {
    const { tHarley, tMaker } = await setupUsers();

    await expect(
      tHarley.mutation(api.identity.organizations.createOrganization, {
        name: "Harley Org",
      }),
    ).rejects.toThrow(/org.create/);

    const { organizationId } = await tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name: "Maker Lab" },
    );
    expect(organizationId).toBeDefined();

    await expect(
      tMaker.mutation(api.identity.organizations.createOrganization, {
        name: "Maker Lab",
      }),
    ).rejects.toThrow(/slug already taken/);

    const mine = await tMaker.query(
      api.identity.organizations.listMyOrganizations,
      {},
    );
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ slug: "maker-lab", role: "owner" });
  });

  test("invite -> accept -> staff permissions; owner manages org", async () => {
    const { tHarley, tMaker } = await setupUsers();
    const { organizationId } = await tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name: "Invite Lab" },
    );

    const { invitationId } = await tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId,
        email: "delivered+harley@resend.dev",
        role: "staff",
      },
    );
    const accepted = await tHarley.mutation(
      api.identity.memberships.acceptInvitation,
      { invitationId },
    );
    expect(accepted.alreadyMember).toBe(false);

    const harleyOrgs = await tHarley.query(
      api.identity.organizations.listMyOrganizations,
      {},
    );
    expect(harleyOrgs[0]?.role).toBe("staff");

    // Staff cannot update the organization; owner can.
    await expect(
      tHarley.mutation(api.identity.organizations.updateOrganization, {
        organizationId,
        name: "Hijacked",
      }),
    ).rejects.toThrow(/Forbidden/);
    await tMaker.mutation(api.identity.organizations.updateOrganization, {
      organizationId,
      name: "Renamed Lab",
    });
    const org = await tMaker.query(api.identity.organizations.getOrganization, {
      organizationId,
    });
    expect(org.name).toBe("Renamed Lab");

    const members = await tMaker.query(api.identity.memberships.listMembers, {
      organizationId,
    });
    expect(members).toHaveLength(2);
    expect(members.some((m) => m.email === "delivered+harley@resend.dev")).toBe(
      true,
    );

    const myProfile = await tHarley.query(
      api.identity.profiles.getMyProfile,
      {},
    );
    expect(myProfile.memberships).toHaveLength(1);
    expect(myProfile.memberships[0]?.organizationName).toBe("Renamed Lab");
  });

  test("last-owner guards on demote and remove", async () => {
    const { tHarley, tMaker } = await setupUsers();
    const { organizationId } = await tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name: "Guard Lab" },
    );
    const { invitationId } = await tMaker.mutation(
      api.identity.memberships.inviteMember,
      { organizationId, email: "delivered+harley@resend.dev", role: "member" },
    );
    await tHarley.mutation(api.identity.memberships.acceptInvitation, {
      invitationId,
    });

    const members = await tMaker.query(api.identity.memberships.listMembers, {
      organizationId,
    });
    const ownerMembership = members.find((m) => m.role === "owner");
    const memberMembership = members.find((m) => m.role === "member");
    if (!ownerMembership || !memberMembership)
      throw new Error("memberships missing");

    await expect(
      tMaker.mutation(api.identity.memberships.updateMemberRole, {
        organizationId,
        membershipId: ownerMembership.membershipId,
        role: "member",
      }),
    ).rejects.toThrow(/last owner/);

    // Promote member to owner; now the original owner can be demoted by the new owner.
    await tMaker.mutation(api.identity.memberships.updateMemberRole, {
      organizationId,
      membershipId: memberMembership.membershipId,
      role: "owner",
    });
    await tHarley.mutation(api.identity.memberships.updateMemberRole, {
      organizationId,
      membershipId: ownerMembership.membershipId,
      role: "member",
    });
    const after = await tHarley.query(api.identity.memberships.listMembers, {
      organizationId,
    });
    expect(after.find((m) => m.role === "owner")?.email).toBe(
      "delivered+harley@resend.dev",
    );
  });

  test("global suspension blocks everything; expired suspension lifts", async () => {
    const { t, tMaker, makerId } = await setupUsers();
    await tMaker.mutation(api.identity.organizations.createOrganization, {
      name: "Suspend Lab",
    });

    await t.mutation(internal.identity.profiles.setProfileBanState, {
      profileId: makerId,
      suspended: true,
      reason: "abuse",
    });
    await expect(
      tMaker.query(api.identity.organizations.listMyOrganizations, {}),
    ).rejects.toThrow(/suspended/);

    await t.mutation(internal.identity.profiles.setProfileBanState, {
      profileId: makerId,
      suspended: true,
      expiresAt: Date.now() - 1000,
    });
    const orgs = await tMaker.query(
      api.identity.organizations.listMyOrganizations,
      {},
    );
    expect(orgs).toHaveLength(1);
  });

  test("org-scoped member suspension blocks org access only", async () => {
    const { tHarley, tMaker } = await setupUsers();
    const { organizationId } = await tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name: "Member Suspend Lab" },
    );
    const { invitationId } = await tMaker.mutation(
      api.identity.memberships.inviteMember,
      { organizationId, email: "delivered+harley@resend.dev", role: "member" },
    );
    await tHarley.mutation(api.identity.memberships.acceptInvitation, {
      invitationId,
    });
    const members = await tMaker.query(api.identity.memberships.listMembers, {
      organizationId,
    });
    const harleyMembership = members.find((m) => m.role === "member");
    if (!harleyMembership) throw new Error("harley membership missing");

    await tMaker.mutation(api.identity.memberships.suspendMember, {
      organizationId,
      membershipId: harleyMembership.membershipId,
    });
    await expect(
      tHarley.query(api.identity.organizations.getOrganization, {
        organizationId,
      }),
    ).rejects.toThrow(/suspended/);
    // Still authenticated globally:
    const mine = await tHarley.query(
      api.identity.organizations.listMyOrganizations,
      {},
    );
    expect(mine).toHaveLength(1);

    await tMaker.mutation(api.identity.memberships.unsuspendMember, {
      organizationId,
      membershipId: harleyMembership.membershipId,
    });
    const org = await tHarley.query(
      api.identity.organizations.getOrganization,
      {
        organizationId,
      },
    );
    expect(org._id).toBe(organizationId);
  });

  test("profile upsert is idempotent; platform ban guards and syncs state", async () => {
    const { t, tAera, makerId } = await setupUsers();

    const first = await t.mutation(
      internal.identity.profiles.upsertProfileFromAuthUser,
      {
        authUserId: "99",
        name: "New User",
        email: "new@example.com",
      },
    );
    const second = await t.mutation(
      internal.identity.profiles.upsertProfileFromAuthUser,
      {
        authUserId: "99",
        name: "Renamed User",
        email: "new@example.com",
      },
    );
    expect(second).toBe(first);
    const count = await t.run(async (ctx) => {
      const rows = await ctx.db
        .query("userProfile")
        .withIndex("by_userId", (q) => q.eq("userId", "99"))
        .collect();
      return rows.length;
    });
    expect(count).toBe(1);

    const adminId = await profileIdBySubject(t, "2");
    await expect(
      tAera.mutation(api.identity.profiles.requestBanUser, {
        profileId: adminId,
      }),
    ).rejects.toThrow(/yourself/);

    await tAera.mutation(api.identity.profiles.requestBanUser, {
      profileId: makerId,
      reason: "testing",
    });
    await flushScheduledFunctions(t);
    const banned = await t.run(async (ctx) => ctx.db.get(makerId));
    expect(banned?.accountStatus).toBe("suspended");
    expect(banned?.banReason).toBe("testing");

    await tAera.mutation(api.identity.profiles.requestUnbanUser, {
      profileId: makerId,
    });
    const restored = await t.run(async (ctx) => ctx.db.get(makerId));
    expect(restored?.accountStatus).toBe("active");
  });

  test("archive by non-owner denied; archived org inaccessible", async () => {
    const { tAera, tMaker } = await setupUsers();
    const { organizationId } = await tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name: "Archive Lab" },
    );

    await expect(
      tAera.mutation(api.identity.organizations.updateOrganization, {
        organizationId,
        name: "Nope",
      }),
    ).rejects.toThrow(/Not a member/);

    await tMaker.mutation(api.identity.organizations.archiveOrganization, {
      organizationId,
    });
    await expect(
      tMaker.query(api.identity.organizations.getOrganization, {
        organizationId,
      }),
    ).rejects.toThrow(/archived/);
  });
});
