// Dummy-data dev endpoints safety: fail-closed environment allowlist,
// owner/platform-admin gating, audit rows with counts, and org-scoped profile
// cleanup that never deletes a profile still referenced in another org.
import { afterEach, describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { resolveTestSubject, setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type EnvKey = "VITE_ENV" | "ENABLE_DUMMY_SEEDER" | "CONVEX_DEPLOYMENT";

const savedEnv = new Map<EnvKey, string | undefined>();

function setEnv(key: EnvKey, value: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function configureSeederEnv(options: {
  viteEnv?: string | undefined;
  enabled?: string | undefined;
  deployment?: string | undefined;
}): void {
  setEnv("VITE_ENV", options.viteEnv);
  setEnv("ENABLE_DUMMY_SEEDER", options.enabled);
  setEnv("CONVEX_DEPLOYMENT", options.deployment);
}

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
});

async function createOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function createExtraUser(ctx: Ctx, userId: string, name: string) {
  const id = await ctx.t.run(async (c) =>
    c.db.insert("userProfile", {
      userId,
      name,
      email: `delivered+${userId}@resend.dev`,
      privileges: [],
      accountStatus: "active",
    }),
  );
  return { id, t: ctx.t.withIdentity({ subject: userId, name }) };
}

async function inviteMember(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  email: string,
  role: "admin" | "staff" | "member",
  _accepter: Ctx["t"] | ReturnType<Ctx["t"]["withIdentity"]>,
): Promise<void> {
  // Fixture membership: seeder safety tests exercise role gating/audits, not
  // Better Auth invitation acceptance.
  await ctx.t.run(async (c) => {
    const profiles = await c.db.query("userProfile").collect();
    const profile = profiles.find(
      (p) => p.email.trim().toLowerCase() === email.trim().toLowerCase(),
    );
    if (!profile) throw new Error(`profile missing for ${email}`);
    const existing = await c.db
      .query("memberships")
      .withIndex("by_org_user", (q) =>
        q.eq("organizationId", organizationId).eq("userProfileId", profile._id),
      )
      .first();
    if (existing) return;
    await c.db.insert("memberships", {
      organizationId,
      userProfileId: profile._id,
      role,
      status: "active",
    });
  });
}

async function profileByUserId(
  ctx: Ctx,
  userId: string,
): Promise<Id<"userProfile"> | null> {
  return await ctx.t.run(async (c) => {
    const profile = await c.db
      .query("userProfile")
      .withIndex("by_userId", (q) =>
        q.eq("userId", resolveTestSubject(ctx.t, userId)),
      )
      .first();
    return profile?._id ?? null;
  });
}

async function orgAudits(ctx: Ctx, organizationId: Id<"organizations">) {
  return await ctx.t.run(async (c) =>
    c.db
      .query("auditEvents")
      .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
      .collect(),
  );
}

type AuditDetails = {
  deleted?: Record<string, number>;
  created?: Record<string, number>;
};

function parseDetails(details: string | undefined): AuditDetails {
  return JSON.parse(details ?? "{}") as AuditDetails;
}

describe("dummy data seeder safety", () => {
  test("fails closed unless development + server-only allowlist + non-prod deployment", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Guard Lab");

    configureSeederEnv({});
    await expect(
      ctx.tMaker.mutation(api.admin.dummyData.clearDummyData, {
        organizationId,
      }),
    ).rejects.toThrow(/VITE_ENV/);

    configureSeederEnv({ viteEnv: "development" });
    await expect(
      ctx.tMaker.mutation(api.admin.dummyData.clearDummyData, {
        organizationId,
      }),
    ).rejects.toThrow(/ENABLE_DUMMY_SEEDER/);

    configureSeederEnv({ viteEnv: "preview", enabled: "true" });
    await expect(
      ctx.tMaker.mutation(api.admin.dummyData.seedDummyData, {
        organizationId,
      }),
    ).rejects.toThrow(/VITE_ENV/);

    configureSeederEnv({
      viteEnv: "development",
      enabled: "false",
    });
    await expect(
      ctx.tMaker.mutation(api.admin.dummyData.seedDummyData, {
        organizationId,
      }),
    ).rejects.toThrow(/ENABLE_DUMMY_SEEDER/);

    configureSeederEnv({
      viteEnv: "development",
      enabled: "true",
      deployment: "prod:acme",
    });
    await expect(
      ctx.tMaker.mutation(api.admin.dummyData.clearDummyData, {
        organizationId,
      }),
    ).rejects.toThrow(/production/);

    // No destructive write or audit occurred while disabled.
    const audits = await orgAudits(ctx, organizationId);
    expect(audits.some((row) => row.action.startsWith("dummyData."))).toBe(
      false,
    );
  });

  test("requires owner or platform admin (not staff/admin/member) and audits counts", async () => {
    const ctx = await setupUsers();
    configureSeederEnv({ viteEnv: "development", enabled: "true" });
    const organizationId = await createOrg(ctx, "Roles Lab");

    const staff = await createExtraUser(ctx, "guard-staff", "Stu Staff");
    await inviteMember(
      ctx,
      organizationId,
      "delivered+guard-staff@resend.dev",
      "staff",
      staff.t,
    );
    const admin = await createExtraUser(ctx, "guard-admin", "Ada Admin");
    await inviteMember(
      ctx,
      organizationId,
      "delivered+guard-admin@resend.dev",
      "admin",
      admin.t,
    );
    const member = await createExtraUser(ctx, "guard-member", "Moe Member");
    await inviteMember(
      ctx,
      organizationId,
      "delivered+guard-member@resend.dev",
      "member",
      member.t,
    );

    for (const actor of [staff.t, admin.t, member.t]) {
      await expect(
        actor.mutation(api.admin.dummyData.clearDummyData, { organizationId }),
      ).rejects.toThrow(/Forbidden|insufficient-role/);
      await expect(
        actor.mutation(api.admin.dummyData.seedDummyData, { organizationId }),
      ).rejects.toThrow(/Forbidden|insufficient-role/);
    }

    // Platform admin (membership role member) is allowed.
    const aeraId = await profileByUserId(ctx, "2");
    if (!aeraId) throw new Error("Aera profile missing");
    await ctx.t.run(async (c) =>
      c.db.insert("memberships", {
        organizationId,
        userProfileId: aeraId,
        role: "member",
        status: "active",
      }),
    );
    const clearedByAdmin = await ctx.tAera.mutation(
      api.admin.dummyData.clearDummyData,
      { organizationId },
    );
    expect(clearedByAdmin.organizationId).toBe(organizationId);
    expect(clearedByAdmin.deleted.userProfile).toBe(0);
    let audits = await orgAudits(ctx, organizationId);
    const clearAudit = audits.find((row) => row.action === "dummyData.cleared");
    expect(clearAudit).toBeDefined();
    expect(clearAudit?.actorProfileId).toBe(aeraId);
    expect(clearAudit?.targetType).toBe("organization");
    expect(clearAudit?.targetId).toBe(organizationId);
    const clearDetails = parseDetails(clearAudit?.details);
    expect(clearDetails.deleted).toBeDefined();
    expect(typeof clearDetails.deleted?.userProfile).toBe("number");
    expect(typeof clearDetails.deleted?.bookings).toBe("number");

    // Owner can seed; the mutation writes a seed summary audit with counts.
    const seeded = await ctx.tMaker.mutation(
      api.admin.dummyData.seedDummyData,
      {
        organizationId,
      },
    );
    expect(seeded.created.profiles).toBe(4);
    expect(seeded.organizationId).toBe(organizationId);
    audits = await orgAudits(ctx, organizationId);
    const seedAudit = audits.find((row) => row.action === "dummyData.seeded");
    expect(seedAudit).toBeDefined();
    expect(seedAudit?.actorProfileId).toBe(ctx.makerId);
    const seedDetails = parseDetails(seedAudit?.details);
    expect(seedDetails.created).toEqual(seeded.created);
    expect(seedDetails.deleted).toBeDefined();
    expect(typeof seedDetails.deleted?.memberships).toBe("number");

    // Wiping the seeded org deletes the 4 unreferenced dummy profiles and
    // reports counts in the clear audit.
    const clearedSeeded = await ctx.tMaker.mutation(
      api.admin.dummyData.clearDummyData,
      { organizationId },
    );
    expect(clearedSeeded.deleted.userProfile).toBe(4);
    expect(clearedSeeded.deleted.bookings).toBe(seeded.created.bookings);
    audits = await orgAudits(ctx, organizationId);
    const finalClearAudit = audits.find(
      (row) => row.action === "dummyData.cleared",
    );
    expect(finalClearAudit).toBeDefined();
    const finalDetails = parseDetails(finalClearAudit?.details);
    expect(finalDetails.deleted?.userProfile).toBe(4);
    expect(finalDetails.deleted?.bookings).toBe(seeded.created.bookings);
  });

  test("clearing one org never deletes dummy profiles still members/referenced in another org", async () => {
    const ctx = await setupUsers();
    configureSeederEnv({ viteEnv: "development", enabled: "true" });
    const orgA = await createOrg(ctx, "Cross Org A");
    const orgB = await createOrg(ctx, "Cross Org B");
    await ctx.tMaker.mutation(api.admin.dummyData.seedDummyData, {
      organizationId: orgA,
    });
    await ctx.tMaker.mutation(api.admin.dummyData.seedDummyData, {
      organizationId: orgB,
    });
    const priyaId = await profileByUserId(ctx, "dummy-staff-priya");
    expect(priyaId).not.toBeNull();

    const clearA = await ctx.tMaker.mutation(
      api.admin.dummyData.clearDummyData,
      { organizationId: orgA },
    );
    // Profiles remain: org B's memberships and rows still reference them.
    expect(clearA.deleted.userProfile).toBe(0);
    const priyaAfterClearA = await profileByUserId(ctx, "dummy-staff-priya");
    expect(priyaAfterClearA).toBe(priyaId);
    const orgBMemberships = await ctx.t.run(async (c) => {
      const profile = await c.db
        .query("userProfile")
        .withIndex("by_userId", (q) => q.eq("userId", "dummy-staff-priya"))
        .first();
      if (!profile) return [];
      return await c.db
        .query("memberships")
        .withIndex("by_user", (q) => q.eq("userProfileId", profile._id))
        .collect();
    });
    expect(orgBMemberships).toHaveLength(1);
    expect(orgBMemberships[0]?.organizationId).toBe(orgB);
    // Org B data remains intact with no dangling profile references.
    const orgBBookings = await ctx.t.run(async (c) =>
      (await c.db.query("bookings").collect()).filter(
        (row) => row.organizationId === orgB,
      ),
    );
    expect(orgBBookings.length).toBeGreaterThan(0);
    for (const booking of orgBBookings) {
      const participant = await ctx.t.run(async (c) =>
        c.db.get("userProfile", booking.participantProfileId),
      );
      expect(participant).not.toBeNull();
    }
    // Org A dummy memberships are gone; only the real owner membership stays.
    const orgAMemberships = await ctx.t.run(async (c) =>
      (await c.db.query("memberships").collect()).filter(
        (row) => row.organizationId === orgA,
      ),
    );
    expect(orgAMemberships).toHaveLength(1);
    expect(orgAMemberships[0]?.userProfileId).toBe(ctx.makerId);

    // Once org B is also wiped, the now-unreferenced dummy profiles are
    // deleted.
    const clearB = await ctx.tMaker.mutation(
      api.admin.dummyData.clearDummyData,
      { organizationId: orgB },
    );
    expect(clearB.deleted.userProfile).toBe(4);
    const remainingDummyProfiles = await ctx.t.run(async (c) =>
      (await c.db.query("userProfile").collect()).filter((profile) =>
        profile.userId.startsWith("dummy-"),
      ),
    );
    expect(remainingDummyProfiles).toHaveLength(0);
  });

  test("leaves a dummy profile row when another org still references it without membership", async () => {
    const ctx = await setupUsers();
    configureSeederEnv({ viteEnv: "development", enabled: "true" });
    const orgA = await createOrg(ctx, "Ref Org A");
    const orgB = await createOrg(ctx, "Ref Org B");
    await ctx.tMaker.mutation(api.admin.dummyData.seedDummyData, {
      organizationId: orgA,
    });
    const priyaId = await profileByUserId(ctx, "dummy-staff-priya");
    if (!priyaId) throw new Error("dummy staff profile missing");
    await ctx.t.run(async (c) =>
      c.db.insert("bookings", {
        organizationId: orgB,
        kind: "service_job",
        participantProfileId: priyaId,
        title: "Cross-org reference booking",
        description: "References dummy profile from another org",
        notes: "",
        status: "pending",
        totalCents: 1_000,
        totalPaidCents: 0,
        stockAllocated: false,
      }),
    );

    const clearA = await ctx.tMaker.mutation(
      api.admin.dummyData.clearDummyData,
      { organizationId: orgA },
    );
    // Priya is kept because org B still references her; the other three
    // unreferenced dummy profiles are deleted.
    expect(clearA.deleted.userProfile).toBe(3);
    expect(await profileByUserId(ctx, "dummy-staff-priya")).toBe(priyaId);
    expect(await profileByUserId(ctx, "dummy-member-maya")).toBeNull();
    expect(await profileByUserId(ctx, "dummy-member-jose")).toBeNull();
    expect(await profileByUserId(ctx, "dummy-member-ana")).toBeNull();
    const orgBBookings = await ctx.t.run(async (c) =>
      (await c.db.query("bookings").collect()).filter(
        (row) => row.organizationId === orgB,
      ),
    );
    expect(orgBBookings).toHaveLength(1);
    expect(orgBBookings[0]?.participantProfileId).toBe(priyaId);
    const keptProfile = await ctx.t.run(async (c) =>
      c.db.get("userProfile", priyaId),
    );
    expect(keptProfile?._id).toBe(priyaId);
  });
});
