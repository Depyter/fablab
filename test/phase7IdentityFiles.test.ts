import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { createBetterAuthUser, resolveTestSubject, setupUsers } from "./helper";
import { withEnv } from "./testEnv";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function profileIdBySubject(
  t: Ctx["t"],
  subject: string,
): Promise<Id<"userProfile">> {
  const id = await t.run(async (ctx) => {
    const profile = await ctx.db
      .query("userProfile")
      .withIndex("by_userId", (q) =>
        q.eq("userId", resolveTestSubject(t, subject)),
      )
      .first();
    return profile?._id;
  });
  if (!id) throw new Error(`no profile for subject ${subject}`);
  return id;
}

async function bindSetupUser(
  ctx: Ctx,
  subject: string,
  name: string,
  _email: string,
): Promise<ReturnType<Ctx["t"]["withIdentity"]>> {
  return ctx.t.withIdentity({
    subject: resolveTestSubject(ctx.t, subject),
    name,
  });
}

async function createExtraUser(
  ctx: Ctx,
  userId: string,
  name: string,
  email: string,
  privileges: Array<"platform.admin" | "org.create"> = [],
) {
  const authId = await createBetterAuthUser(ctx.t, { name, email });
  const profileId = await ctx.t.run(async (c) =>
    c.db.insert("userProfile", {
      userId: authId,
      name,
      email,
      privileges,
      platformAdmin: privileges.includes("platform.admin"),
      accountStatus: "active",
    }),
  );
  return {
    id: profileId,
    t: ctx.t.withIdentity({ subject: authId, name }),
    userId,
  };
}

async function createOrg(
  ctx: Ctx,
  name: string,
  owner: Ctx["tMaker"] = ctx.tMaker,
): Promise<Id<"organizations">> {
  const created = await owner.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function inviteMember(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  email: string,
  role: "member" | "staff",
  accepter:
    | Ctx["tHarley"]
    | Ctx["tAera"]
    | Ctx["tMaker"]
    | ReturnType<Ctx["t"]["withIdentity"]>,
) {
  const { invitationId } = await ctx.tMaker.mutation(
    api.identity.memberships.inviteMember,
    { organizationId, email, role },
  );
  await accepter.mutation(api.identity.memberships.acceptInvitation, {
    invitationId,
  });
}

async function insertCleanFile(
  t: Ctx["t"],
  uploaderId: Id<"userProfile">,
  name = "clean.png",
  organizationId?: Id<"organizations">,
): Promise<{ fileId: Id<"fileRecords">; storageId: Id<"_storage"> }> {
  return await t.run(async (ctx) => {
    const storageId = await ctx.storage.store(
      new Blob([name], { type: "image/png" }),
    );
    const fileId = await ctx.db.insert("fileRecords", {
      ...(organizationId ? { organizationId } : {}),
      storageId,
      originalName: name,
      mimeType: "image/png",
      status: "pending",
      moderationStatus: "clean",
      uploadedBy: uploaderId,
    });
    return { fileId, storageId };
  });
}

async function insertFileWithModeration(
  t: Ctx["t"],
  uploaderId: Id<"userProfile">,
  moderationStatus: "pending" | "clean" | "flagged" | "skipped",
  options: {
    name?: string;
    status?: "pending" | "claimed" | "flagged";
    organizationId?: Id<"organizations">;
  } = {},
): Promise<{ fileId: Id<"fileRecords">; storageId: Id<"_storage"> }> {
  return await t.run(async (ctx) => {
    const storageId = await ctx.storage.store(
      new Blob([options.name ?? moderationStatus], { type: "image/png" }),
    );
    const status =
      options.status ??
      (moderationStatus === "flagged" ? "flagged" : "pending");
    const fileId = await ctx.db.insert("fileRecords", {
      ...(options.organizationId
        ? { organizationId: options.organizationId }
        : {}),
      storageId,
      originalName: options.name ?? `${moderationStatus}.png`,
      mimeType: "image/png",
      status,
      moderationStatus,
      uploadedBy: uploaderId,
    });
    return { fileId, storageId };
  });
}

describe("Phase 7.2 identity gap coverage", () => {
  test("default-org resolution: oldest active membership, explicit org override, zero-membership users", async () => {
    const ctx = await setupUsers();
    ctx.tHarley = await bindSetupUser(
      ctx,
      "1",
      "Harley",
      "delivered+harley@resend.dev",
    );
    const orgA = await createOrg(ctx, "Default Org A");
    await inviteMember(
      ctx,
      orgA,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    const orgB = await createOrg(ctx, "Default Org B");
    await inviteMember(
      ctx,
      orgB,
      "delivered+harley@resend.dev",
      "staff",
      ctx.tHarley,
    );

    // Implicit org uses the oldest active membership.
    const defaultProfile = await ctx.tHarley.query(
      api.identity.profiles.getMyProfile,
      {},
    );
    expect(defaultProfile.organization).toMatchObject({
      _id: orgA,
      name: "Default Org A",
      slug: "default-org-a",
      timeZone: "Asia/Manila",
      currency: "PHP",
    });
    expect(defaultProfile.orgRole).toBe("member");
    expect(defaultProfile.role).toBe("client");
    expect(defaultProfile.defaultOrganizationId).toBe(orgA);
    expect(defaultProfile.memberships).toHaveLength(2);
    expect(defaultProfile.memberships.map((m) => m.organizationId)).toEqual([
      orgA,
      orgB,
    ]);
    expect(defaultProfile.memberships[1]).toMatchObject({
      role: "staff",
      organizationSlug: "default-org-b",
    });
    expect(await ctx.tHarley.query(api.identity.profiles.getMyRole, {})).toBe(
      "client",
    );
    expect(
      await ctx.tHarley.query(api.identity.profiles.getMyRole, {
        organizationId: orgB,
      }),
    ).toBe("maker");
    expect(
      await ctx.tHarley.query(api.identity.organizations.getOrganization, {}),
    ).toMatchObject({ _id: orgA });

    // Explicit organizationId wins for profile and org-required endpoints.
    const explicitProfile = await ctx.tHarley.query(
      api.identity.profiles.getMyProfile,
      { organizationId: orgB },
    );
    expect(explicitProfile.organization?._id).toBe(orgB);
    expect(explicitProfile.orgRole).toBe("staff");
    expect(explicitProfile.role).toBe("maker");
    expect(explicitProfile.defaultOrganizationId).toBe(orgB);
    expect(
      await ctx.tHarley.query(api.identity.organizations.getOrganization, {
        organizationId: orgB,
      }),
    ).toMatchObject({ _id: orgB, name: "Default Org B" });

    // Archiving the oldest org falls back to the next active membership.
    await ctx.tMaker.mutation(api.identity.organizations.archiveOrganization, {
      organizationId: orgA,
    });
    const afterArchive = await ctx.tHarley.query(
      api.identity.profiles.getMyProfile,
      {},
    );
    expect(afterArchive.organization?._id).toBe(orgB);
    expect(afterArchive.memberships.map((m) => m.organizationId)).toEqual([
      orgB,
    ]);

    // Zero-membership user: profile resolves with null organization and
    // org-required endpoints reject.
    const lonely = await createExtraUser(
      ctx,
      "lonely",
      "Lonely User",
      "lonely@example.test",
    );
    const lonelyProfile = await lonely.t.query(
      api.identity.profiles.getMyProfile,
      {},
    );
    expect(lonelyProfile.organization).toBeNull();
    expect(lonelyProfile.orgRole).toBeNull();
    expect(lonelyProfile.defaultOrganizationId).toBeNull();
    expect(lonelyProfile.memberships).toEqual([]);
    expect(lonelyProfile.role).toBe("client");
    await expect(
      lonely.t.query(api.identity.organizations.getOrganization, {}),
    ).rejects.toThrow(/Organization required/);
    await expect(
      lonely.t.query(api.bookings.bookings.listBookings, {}),
    ).rejects.toThrow(/Organization required/);

    // Privilege-derived fallback still gives org.create users maker role
    // even without a membership.
    const makerNoOrg = await createExtraUser(
      ctx,
      "maker-no-org",
      "Maker No Org",
      "makernoorg@example.test",
      ["org.create"],
    );
    expect(await makerNoOrg.t.query(api.identity.profiles.getMyRole, {})).toBe(
      "maker",
    );
  });

  test("listAssignableStaff is staff-only and excludes non-staff and suspended members", async () => {
    const ctx = await setupUsers();
    ctx.tHarley = await bindSetupUser(
      ctx,
      "1",
      "Harley",
      "delivered+harley@resend.dev",
    );
    const organizationId = await createOrg(ctx, "Staff Roster Lab");
    await inviteMember(
      ctx,
      organizationId,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );
    const dana = await createExtraUser(
      ctx,
      "dana",
      "Dana Staff",
      "delivered+dana@resend.dev",
    );
    const eve = await createExtraUser(
      ctx,
      "eve",
      "Eve Staff",
      "delivered+eve@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+dana@resend.dev",
      "staff",
      dana.t,
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+eve@resend.dev",
      "staff",
      eve.t,
    );

    const { storageId: ownerPicStorageId } = await insertCleanFile(
      ctx.t,
      ctx.makerId,
      "owner.png",
    );
    await ctx.tMaker.mutation(api.identity.profiles.updateMyProfile, {
      profilePic: ownerPicStorageId,
    });

    const members = await ctx.tMaker.query(
      api.identity.memberships.listMembers,
      { organizationId },
    );
    const danaMembership = members.find((m) => m.userProfileId === dana.id);
    if (!danaMembership) throw new Error("dana membership missing");
    const eveMembership = members.find((m) => m.userProfileId === eve.id);
    if (!eveMembership) throw new Error("eve membership missing");
    await ctx.tMaker.mutation(api.identity.memberships.suspendMember, {
      organizationId,
      membershipId: danaMembership.membershipId,
    });
    await ctx.t.mutation(internal.identity.profiles.setProfileBanState, {
      profileId: eve.id,
      suspended: true,
      reason: "test suspension",
    });

    const assignable = await ctx.tMaker.query(
      api.identity.memberships.listAssignableStaff,
      { organizationId },
    );
    expect(assignable.map((entry) => entry._id)).toEqual([ctx.makerId]);
    expect(assignable[0]).toMatchObject({ name: "Maker" });
    expect(typeof assignable[0]?.profilePicUrl).toBe("string");
    expect(assignable[0]).not.toHaveProperty("email");

    await expect(
      ctx.tHarley.query(api.identity.memberships.listAssignableStaff, {
        organizationId,
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.t.query(api.identity.memberships.listAssignableStaff, {
        organizationId,
      }),
    ).rejects.toThrow(/Authentication|Unauthenticated/);
  });

  test("profile upsert auto-joins active autoJoinRole orgs and skips invite-only/archived orgs", async () => {
    const ctx = await setupUsers();
    const orgMember = await createOrg(ctx, "Auto Member Lab");
    const orgInvite = await createOrg(ctx, "Invite Only Lab");
    const orgArchived = await createOrg(ctx, "Archived Auto Lab");
    await ctx.t.run(async (c) => {
      await c.db.patch("organizations", orgMember, {
        autoJoinRole: "member",
      });
      await c.db.patch("organizations", orgArchived, {
        autoJoinRole: "member",
      });
    });
    await ctx.tMaker.mutation(api.identity.organizations.archiveOrganization, {
      organizationId: orgArchived,
    });

    const profileId = await ctx.t.mutation(
      internal.identity.profiles.upsertProfileFromAuthUser,
      {
        authUserId: "auto-join-user",
        name: "Auto Joiner",
        email: "delivered+autojoin@resend.dev",
      },
    );
    const memberships = await ctx.t.run(async (c) =>
      c.db
        .query("memberships")
        .withIndex("by_user", (q) => q.eq("userProfileId", profileId))
        .collect(),
    );
    expect(
      memberships.map((m) => ({
        organizationId: m.organizationId,
        role: m.role,
        status: m.status,
      })),
    ).toEqual([
      { organizationId: orgMember, role: "member", status: "active" },
    ]);
    expect(memberships.some((m) => m.organizationId === orgInvite)).toBe(false);
    expect(memberships.some((m) => m.organizationId === orgArchived)).toBe(
      false,
    );

    // Replaying upsert is idempotent and only syncs name/email.
    const replayId = await ctx.t.mutation(
      internal.identity.profiles.upsertProfileFromAuthUser,
      {
        authUserId: "auto-join-user",
        name: "Auto Joiner Updated",
        email: "delivered+autojoin2@resend.dev",
      },
    );
    expect(replayId).toBe(profileId);
    const after = await ctx.t.run(async (c) => ({
      profile: await c.db.get("userProfile", profileId),
      memberships: await c.db
        .query("memberships")
        .withIndex("by_user", (q) => q.eq("userProfileId", profileId))
        .collect(),
    }));
    expect(after.profile).toMatchObject({
      name: "Auto Joiner Updated",
      email: "delivered+autojoin2@resend.dev",
    });
    expect(after.memberships).toHaveLength(1);
  });

  test("legacy role derivation prioritizes platform privileges over member org role", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Privilege Role Lab");
    const platformAdmin = await createExtraUser(
      ctx,
      "platform-admin-member",
      "Platform Admin",
      "platformadmin@example.test",
      ["platform.admin"],
    );
    const orgCreator = await createExtraUser(
      ctx,
      "org-create-member",
      "Org Creator",
      "orgcreatemember@example.test",
      ["org.create"],
    );
    await inviteMember(
      ctx,
      organizationId,
      "platformadmin@example.test",
      "member",
      platformAdmin.t,
    );
    await inviteMember(
      ctx,
      organizationId,
      "orgcreatemember@example.test",
      "member",
      orgCreator.t,
    );
    expect(
      await platformAdmin.t.query(api.identity.profiles.getMyProfile, {
        organizationId,
      }),
    ).toMatchObject({ orgRole: "member", role: "admin" });
    expect(
      await orgCreator.t.query(api.identity.profiles.getMyProfile, {
        organizationId,
      }),
    ).toMatchObject({ orgRole: "member", role: "maker" });
  });
});

describe("Phase 7.2 files gateway + moderation policy coverage", () => {
  test("trackUpload shape, file statuses, eligibility, and URL access rules", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Files Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    ctx.tHarley = await bindSetupUser(
      ctx,
      "1",
      "Harley",
      "delivered+harley@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );
    const dana = await createExtraUser(
      ctx,
      "dana-viewer",
      "Dana Viewer",
      "delivered+danaviewer@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+danaviewer@resend.dev",
      "member",
      dana.t,
    );

    const storageId = await ctx.t.run((c) =>
      c.storage.store(new Blob(["hello"], { type: "image/png" })),
    );
    const tracked = await ctx.tHarley.mutation(
      api.filesGateway.files.trackUpload,
      {
        organizationId,
        originalName: "hello.png",
        upload: storageId,
        size: 5,
        type: "image/png",
      },
    );
    expect(tracked).toMatchObject({
      fileId: expect.any(String),
    });
    expect(tracked).not.toHaveProperty("storageId");
    expect(tracked).not.toHaveProperty("organizationId");

    // Deduplicated retry by the same uploader returns the same file id only.
    const retry = await ctx.tHarley.mutation(
      api.filesGateway.files.trackUpload,
      {
        organizationId,
        originalName: "hello.png",
        upload: storageId,
        size: 5,
        type: "image/png",
      },
    );
    expect(retry).toMatchObject({
      fileId: tracked.fileId,
      deduplicated: true,
    });
    expect(retry).not.toHaveProperty("storageId");

    // Without an OpenAI key the upload is skipped; bypass is off in tests, so
    // it is tracked but ineligible.
    const statuses = await ctx.tHarley.query(
      api.filesGateway.files.getFileStatuses,
      { organizationId, fileIds: [tracked.fileId] },
    );
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toMatchObject({
      fileId: tracked.fileId,
      status: "pending",
      moderationStatus: "skipped",
      moderationCategories: null,
      moderatedAt: null,
      fileName: "hello.png",
      eligible: false,
    });
    expect(statuses[0]).not.toHaveProperty("storageId");
    expect(Object.keys(statuses[0] ?? {}).sort()).toEqual(
      [
        "fileName",
        "eligible",
        "fileId",
        "moderatedAt",
        "moderationCategories",
        "moderationStatus",
        "status",
      ].sort(),
    );
    await expect(
      ctx.tHarley.query(api.filesGateway.files.getFileUrl, {
        organizationId,
        fileId: tracked.fileId,
      }),
    ).rejects.toThrow(/moderation incomplete/);

    // Org staff can see org-bound files, but a plain non-uploader member
    // cannot.
    const staffStatuses = await ctx.tMaker.query(
      api.filesGateway.files.getFileStatuses,
      { organizationId, fileIds: [tracked.fileId] },
    );
    expect(staffStatuses).toHaveLength(1);
    const otherStatuses = await dana.t.query(
      api.filesGateway.files.getFileStatuses,
      { organizationId, fileIds: [tracked.fileId] },
    );
    expect(otherStatuses).toEqual([]);

    // Clean file: eligible + URL only for uploader/staff.
    const clean = await insertCleanFile(
      ctx.t,
      harleyId,
      "clean.png",
      organizationId,
    );
    const cleanStatus = await ctx.tHarley.query(
      api.filesGateway.files.getFileStatuses,
      { organizationId, fileIds: [clean.fileId] },
    );
    expect(cleanStatus[0]?.eligible).toBe(true);
    const url = await ctx.tHarley.query(api.filesGateway.files.getFileUrl, {
      organizationId,
      fileId: clean.fileId,
    });
    expect(typeof url).toBe("string");
    await expect(
      dana.t.query(api.filesGateway.files.getFileUrl, {
        organizationId,
        fileId: clean.fileId,
      }),
    ).rejects.toThrow(/do not have access/);

    // Pending and flagged files are rejected by URL resolution.
    const pending = await insertFileWithModeration(ctx.t, harleyId, "pending", {
      organizationId,
    });
    await expect(
      ctx.tHarley.query(api.filesGateway.files.getFileUrl, {
        organizationId,
        fileId: pending.fileId,
      }),
    ).rejects.toThrow(/moderation incomplete/);
    const flagged = await insertFileWithModeration(ctx.t, harleyId, "flagged", {
      organizationId,
    });
    const flaggedStatus = await ctx.tHarley.query(
      api.filesGateway.files.getFileStatuses,
      { organizationId, fileIds: [flagged.fileId] },
    );
    expect(flaggedStatus[0]?.eligible).toBe(false);
    await expect(
      ctx.tHarley.query(api.filesGateway.files.getFileUrl, {
        organizationId,
        fileId: flagged.fileId,
      }),
    ).rejects.toThrow(/content policies/);

    // VITE_ENV preview/development is never an automatic moderation bypass:
    // skipped files stay ineligible without explicit ALLOW_UNMODERATED_FILES.
    const previousViteEnv = process.env.VITE_ENV;
    const previousOpenAiKey = process.env.OPENAI_API_KEY;
    process.env.VITE_ENV = "development";
    delete process.env.OPENAI_API_KEY;
    try {
      const envStatus = await ctx.tHarley.query(
        api.filesGateway.files.getFileStatuses,
        { organizationId, fileIds: [tracked.fileId] },
      );
      expect(envStatus[0]?.eligible).toBe(false);
      await expect(
        ctx.tHarley.query(api.filesGateway.files.getFileUrl, {
          organizationId,
          fileId: tracked.fileId,
        }),
      ).rejects.toThrow(/moderation incomplete/);
    } finally {
      if (previousViteEnv === undefined) delete process.env.VITE_ENV;
      else process.env.VITE_ENV = previousViteEnv;
      if (previousOpenAiKey !== undefined) {
        process.env.OPENAI_API_KEY = previousOpenAiKey;
      }
    }

    // Explicit moderation bypass makes skipped uploads eligible.
    const previous = process.env.ALLOW_UNMODERATED_FILES;
    process.env.ALLOW_UNMODERATED_FILES = "true";
    try {
      const bypassStatus = await ctx.tHarley.query(
        api.filesGateway.files.getFileStatuses,
        { organizationId, fileIds: [tracked.fileId] },
      );
      expect(bypassStatus[0]?.eligible).toBe(true);
      const bypassUrl = await ctx.tHarley.query(
        api.filesGateway.files.getFileUrl,
        { organizationId, fileId: tracked.fileId },
      );
      expect(typeof bypassUrl).toBe("string");
    } finally {
      if (previous === undefined) {
        delete process.env.ALLOW_UNMODERATED_FILES;
      } else {
        process.env.ALLOW_UNMODERATED_FILES = previous;
      }
    }
    const afterBypass = await ctx.tHarley.query(
      api.filesGateway.files.getFileStatuses,
      { organizationId, fileIds: [tracked.fileId] },
    );
    expect(afterBypass[0]?.eligible).toBe(false);
  });

  test("gateway claim errors via endpoints: ownership, org, idempotency, pending/flagged, skipped policy", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Claims Lab");
    const otherOrg = await createOrg(ctx, "Claims Other Org");
    const harleyId = await profileIdBySubject(ctx.t, "1");

    const resourceArgs = {
      organizationId,
      name: "Studio",
      category: "room",
      type: "space",
      description: "main",
      quantityTotal: 1,
    };

    // Clean file owned by maker, no org yet: claiming via resource adopts org.
    const ownerFile = await insertCleanFile(ctx.t, ctx.makerId, "owner.png");
    const { resourceId } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      { ...resourceArgs, imageFileIds: [ownerFile.fileId] },
    );
    const claimed = await ctx.t.run((c) =>
      c.db.get("fileRecords", ownerFile.fileId),
    );
    expect(claimed).toMatchObject({
      status: "claimed",
      claimedByType: "catalogResource",
      claimedById: resourceId,
      organizationId,
    });

    // Re-claiming for the same entity is idempotent.
    await ctx.tMaker.mutation(api.catalog.resources.setResourceImages, {
      organizationId,
      resourceId,
      imageFileIds: [ownerFile.fileId],
    });
    // Re-claiming for a different entity is rejected.
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.createResource, {
        ...resourceArgs,
        name: "Studio 2",
        imageFileIds: [ownerFile.fileId],
      }),
    ).rejects.toThrow(/already been claimed/);

    // Another user's clean file cannot be claimed by maker.
    const harleyFile = await insertCleanFile(ctx.t, harleyId, "harley.png");
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.createResource, {
        ...resourceArgs,
        name: "Studio 3",
        imageFileIds: [harleyFile.fileId],
      }),
    ).rejects.toThrow(/do not own/);

    // File bound to another organization cannot be claimed.
    const otherOrgFile = await insertCleanFile(
      ctx.t,
      ctx.makerId,
      "other-org.png",
      otherOrg,
    );
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.createResource, {
        ...resourceArgs,
        name: "Studio 4",
        imageFileIds: [otherOrgFile.fileId],
      }),
    ).rejects.toThrow(/different organization/);

    // Pending/flagged files fail closed.
    const pending = await insertFileWithModeration(
      ctx.t,
      ctx.makerId,
      "pending",
    );
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.createResource, {
        ...resourceArgs,
        name: "Studio 5",
        imageFileIds: [pending.fileId],
      }),
    ).rejects.toThrow(/moderation pending/);
    const flagged = await insertFileWithModeration(
      ctx.t,
      ctx.makerId,
      "flagged",
    );
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.createResource, {
        ...resourceArgs,
        name: "Studio 6",
        imageFileIds: [flagged.fileId],
      }),
    ).rejects.toThrow(/flagged/);

    // Skipped moderation is refused unless bypass is enabled.
    const skippedStorage = await ctx.t.run((c) =>
      c.storage.store(new Blob(["skip"], { type: "image/png" })),
    );
    const skipped = await ctx.tMaker.mutation(
      api.filesGateway.files.trackUpload,
      {
        organizationId,
        originalName: "skipped.png",
        upload: skippedStorage,
        size: 4,
        type: "image/png",
      },
    );
    await expect(
      ctx.tMaker.mutation(api.catalog.resources.createResource, {
        ...resourceArgs,
        name: "Studio 7",
        imageFileIds: [skipped.fileId],
      }),
    ).rejects.toThrow(/moderation was skipped/);

    const previous = process.env.ALLOW_UNMODERATED_FILES;
    process.env.ALLOW_UNMODERATED_FILES = "true";
    try {
      const { resourceId: bypassResourceId } = await ctx.tMaker.mutation(
        api.catalog.resources.createResource,
        {
          ...resourceArgs,
          name: "Studio 8",
          imageFileIds: [skipped.fileId],
        },
      );
      const record = await ctx.t.run((c) =>
        c.db.get("fileRecords", skipped.fileId as Id<"fileRecords">),
      );
      expect(record).toMatchObject({
        status: "claimed",
        claimedById: bypassResourceId,
      });
    } finally {
      if (previous === undefined) {
        delete process.env.ALLOW_UNMODERATED_FILES;
      } else {
        process.env.ALLOW_UNMODERATED_FILES = previous;
      }
    }

    // Material image claim endpoint uses the same gateway contract.
    const matFile = await insertCleanFile(ctx.t, ctx.makerId, "mat.png");
    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Filament",
        category: "filament",
        unit: "g",
        initialStockMilli: 1000,
        imageFileId: matFile.fileId,
      },
    );
    const matRecord = await ctx.t.run((c) =>
      c.db.get("fileRecords", matFile.fileId),
    );
    expect(matRecord).toMatchObject({
      status: "claimed",
      claimedByType: "catalogMaterial",
      claimedById: materialId,
      organizationId,
    });
  });

  test("profile pictures use gateway eligibility (clean served; pending/skipped/flagged null)", async () => {
    const ctx = await setupUsers();
    ctx.tHarley = await bindSetupUser(
      ctx,
      "1",
      "Harley",
      "delivered+harley@resend.dev",
    );
    const organizationId = await createOrg(ctx, "Profile Eligibility Lab");
    await inviteMember(
      ctx,
      organizationId,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );
    const clean = await insertFileWithModeration(ctx.t, ctx.makerId, "clean", {
      organizationId,
      status: "claimed",
    });
    const pending = await insertFileWithModeration(
      ctx.t,
      ctx.makerId,
      "pending",
      { organizationId, status: "claimed" },
    );
    const skipped = await insertFileWithModeration(
      ctx.t,
      ctx.makerId,
      "skipped",
      { organizationId, status: "claimed" },
    );
    const flagged = await insertFileWithModeration(
      ctx.t,
      ctx.makerId,
      "flagged",
      { organizationId, status: "flagged" },
    );

    const setPic = async (storageId: Id<"_storage">) => {
      await ctx.t.run((c) =>
        c.db.patch("userProfile", ctx.makerId, { profilePic: storageId }),
      );
      const profile = await ctx.tMaker.query(
        api.identity.profiles.getMyProfile,
        { organizationId },
      );
      return profile.profilePicUrl;
    };

    expect(await setPic(clean.storageId)).toEqual(expect.any(String));
    expect(await setPic(pending.storageId)).toBeNull();
    expect(await setPic(skipped.storageId)).toBeNull();
    expect(await setPic(flagged.storageId)).toBeNull();

    const previousBypass = process.env.ALLOW_UNMODERATED_FILES;
    process.env.ALLOW_UNMODERATED_FILES = "true";
    try {
      expect(await setPic(skipped.storageId)).toEqual(expect.any(String));
      // Pending/flagged remain ineligible even with bypass.
      expect(await setPic(pending.storageId)).toBeNull();
      expect(await setPic(flagged.storageId)).toBeNull();
    } finally {
      if (previousBypass === undefined) {
        delete process.env.ALLOW_UNMODERATED_FILES;
      } else {
        process.env.ALLOW_UNMODERATED_FILES = previousBypass;
      }
    }
  });

  test("cross-user idempotent event image re-claim succeeds for another staff editor", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Event Image Edit Lab");
    const staff = await createExtraUser(
      ctx,
      "event-image-staff",
      "Event Image Staff",
      "eventimagestaff@example.test",
    );
    await inviteMember(
      ctx,
      organizationId,
      "eventimagestaff@example.test",
      "staff",
      staff.t,
    );

    const image = await insertCleanFile(
      ctx.t,
      ctx.makerId,
      "event.png",
      organizationId,
    );
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Image Workshop",
        slug: "image-workshop",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        imageFileIds: [image.fileId],
      },
    );
    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId,
      eventTypeId,
      name: "Image Workshop Renamed",
    });
    await staff.t.mutation(api.events.eventTypes.updateEventType, {
      organizationId,
      eventTypeId,
      imageFileIds: [image.fileId],
    });
    const record = await ctx.t.run((c) =>
      c.db.get("fileRecords", image.fileId),
    );
    expect(record).toMatchObject({
      status: "claimed",
      claimedByType: "eventType",
      claimedById: eventTypeId,
      organizationId,
    });

    // A new unclaimed file uploaded by someone else is still rejected.
    const foreign = await insertCleanFile(
      ctx.t,
      ctx.makerId,
      "foreign.png",
      organizationId,
    );
    await expect(
      staff.t.mutation(api.events.eventTypes.updateEventType, {
        organizationId,
        eventTypeId,
        imageFileIds: [foreign.fileId],
      }),
    ).rejects.toThrow(/do not own/);
  });

  test("generateUploadUrl and trackUpload are rate limited in separate buckets", async () => {
    const ctx = await setupUsers();
    let allowed = 0;
    let limited = 0;
    for (let i = 0; i < 20; i++) {
      try {
        const url = await ctx.tHarley.mutation(
          api.filesGateway.files.generateUploadUrl,
          {},
        );
        expect(typeof url).toBe("string");
        allowed++;
      } catch (error) {
        limited++;
        expect(String(error)).toMatch(/RateLimited|rate/i);
      }
    }
    expect(allowed).toBeGreaterThan(0);
    expect(limited).toBeGreaterThan(0);

    // The uploadFiles bucket used by trackUpload is independent of the
    // exhausted generateUploadUrl bucket.
    const storageId = await ctx.t.run((c) =>
      c.storage.store(new Blob(["upload"], { type: "image/png" })),
    );
    const tracked = await ctx.tHarley.mutation(
      api.filesGateway.files.trackUpload,
      {
        originalName: "upload.png",
        upload: storageId,
        size: 6,
        type: "image/png",
      },
    );
    expect(tracked.fileId).toBeTruthy();
  });

  test("validateTextContent action authz and bypass/no-key behavior", async () => {
    const ctx = await setupUsers();
    ctx.tHarley = await bindSetupUser(
      ctx,
      "1",
      "Harley",
      "delivered+harley@resend.dev",
    );
    const organizationId = await createOrg(ctx, "Moderation Lab");
    await inviteMember(
      ctx,
      organizationId,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );

    await expect(
      ctx.t.action(api.content.moderation.validateTextContent, {
        texts: ["hello"],
      }),
    ).rejects.toThrow(/Unauthenticated/);

    // Zero-org accounts cannot use the preflight action.
    await ctx.t.run((c) =>
      c.db.insert("userProfile", {
        userId: "no-org-moderation",
        name: "No Org",
        email: "delivered+noorg@resend.dev",
        privileges: [],
        platformAdmin: false,
        accountStatus: "active",
      }),
    );
    const tNoOrg = ctx.t.withIdentity({
      subject: "no-org-moderation",
      name: "No Org",
    });
    await expect(
      tNoOrg.action(api.content.moderation.validateTextContent, {
        texts: ["hello"],
      }),
    ).rejects.toThrow(/Organization required/);

    // Explicit bypass fixture for the success path and input-validation
    // guards; fail-closed and explicit-flag behavior is tested below.
    await withEnv(
      { ALLOW_UNMODERATED_TEXT: "true", OPENAI_API_KEY: undefined },
      async () => {
        const result = await ctx.tHarley.action(
          api.content.moderation.validateTextContent,
          {
            organizationId,
            texts: ["hello world", "  "],
          },
        );
        expect(result).toEqual({ flagged: false, categories: "" });

        // Input validation guards run before moderation bypass.
        await expect(
          ctx.tHarley.action(api.content.moderation.validateTextContent, {
            organizationId,
            texts: Array.from({ length: 51 }, (_, i) => `text ${i}`),
          }),
        ).rejects.toThrow(/at most 50/);
        await expect(
          ctx.tHarley.action(api.content.moderation.validateTextContent, {
            organizationId,
            texts: ["x".repeat(10_001)],
          }),
        ).rejects.toThrow(/at most 10000/);
        await expect(
          ctx.tHarley.action(api.content.moderation.validateTextContent, {
            organizationId,
            texts: Array.from({ length: 6 }, () => "y".repeat(9000)),
          }),
        ).rejects.toThrow(/at most 50000 characters in total/);
      },
    );

    // Explicit text bypass mode returns unflagged quickly; the file flag does
    // NOT bypass text moderation, and missing key fails closed.
    const previousText = process.env.ALLOW_UNMODERATED_TEXT;
    const previousFiles = process.env.ALLOW_UNMODERATED_FILES;
    const previousKey = process.env.OPENAI_API_KEY;
    try {
      delete process.env.ALLOW_UNMODERATED_TEXT;
      delete process.env.ALLOW_UNMODERATED_FILES;
      delete process.env.OPENAI_API_KEY;
      await expect(
        ctx.tHarley.action(api.content.moderation.validateTextContent, {
          organizationId,
          texts: ["anything"],
        }),
      ).rejects.toThrow(/Text moderation is not configured/);
      process.env.ALLOW_UNMODERATED_FILES = "true";
      await expect(
        ctx.tHarley.action(api.content.moderation.validateTextContent, {
          organizationId,
          texts: ["anything"],
        }),
      ).rejects.toThrow(/Text moderation is not configured/);
      process.env.ALLOW_UNMODERATED_TEXT = "true";
      const bypassed = await ctx.tHarley.action(
        api.content.moderation.validateTextContent,
        { organizationId, texts: ["anything"] },
      );
      expect(bypassed).toEqual({ flagged: false, categories: "" });
    } finally {
      if (previousText === undefined) {
        delete process.env.ALLOW_UNMODERATED_TEXT;
      } else {
        process.env.ALLOW_UNMODERATED_TEXT = previousText;
      }
      if (previousFiles === undefined) {
        delete process.env.ALLOW_UNMODERATED_FILES;
      } else {
        process.env.ALLOW_UNMODERATED_FILES = previousFiles;
      }
      if (previousKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = previousKey;
      }
    }

    // Suspended org membership rejects action context for an explicit org.
    const members = await ctx.tMaker.query(
      api.identity.memberships.listMembers,
      { organizationId },
    );
    const harleyMembership = members.find(
      (m) => m.email === "delivered+harley@resend.dev",
    );
    if (!harleyMembership) throw new Error("harley membership missing");
    await ctx.tMaker.mutation(api.identity.memberships.suspendMember, {
      organizationId,
      membershipId: harleyMembership.membershipId,
    });
    await expect(
      ctx.tHarley.action(api.content.moderation.validateTextContent, {
        organizationId,
        texts: ["hello"],
      }),
    ).rejects.toThrow(/suspended/);
  });
});
