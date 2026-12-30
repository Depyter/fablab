import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  createOrg,
  getFile,
  insertCleanFile,
  insertFile,
  profileIdBySubject,
  storeBlob,
} from "./fixtures";
import {
  createBetterAuthUser,
  setupUsers,
  type TestActor,
  type TestSetup,
} from "./helper";
import { withEnv } from "./testEnv";

async function createBaUser(
  ctx: TestSetup,
  userId: string,
  name: string,
  email: string,
  privileges: Array<"platform.admin" | "org.create"> = [],
) {
  const authId = await createBetterAuthUser(ctx.t, { name, email });
  const id = await ctx.t.run((c) =>
    c.db.insert("userProfile", {
      userId: authId,
      name,
      email,
      privileges,
      platformAdmin: privileges.includes("platform.admin"),
      accountStatus: "active",
    }),
  );
  return { id, t: ctx.t.withIdentity({ subject: authId, name }), userId };
}

async function inviteAccept(
  ctx: TestSetup,
  orgId: Id<"organizations">,
  email: string,
  role: "member" | "staff",
  accepter: TestActor,
) {
  const { invitationId } = await ctx.tMaker.mutation(
    api.identity.memberships.inviteMember,
    {
      organizationId: orgId,
      email,
      role,
    },
  );
  await accepter.mutation(api.identity.memberships.acceptInvitation, {
    invitationId,
  });
}

async function insertModFile(
  t: TestSetup["t"],
  uploadedBy: Id<"userProfile">,
  modStatus: "pending" | "clean" | "flagged" | "skipped",
  opts: {
    name?: string;
    status?: "pending" | "claimed" | "flagged";
    organizationId?: Id<"organizations">;
  } = {},
) {
  const storageId = await storeBlob(t, opts.name ?? modStatus, "image/png");
  const fileId = await insertFile(t, {
    storageId,
    uploadedBy,
    originalName: opts.name ?? `${modStatus}.png`,
    status: opts.status ?? (modStatus === "flagged" ? "flagged" : "pending"),
    moderationStatus: modStatus,
    organizationId: opts.organizationId,
  });
  return { fileId, storageId };
}

const myProfile = (a: TestActor, orgId?: Id<"organizations">) =>
  a.query(
    api.identity.profiles.getMyProfile,
    orgId ? { organizationId: orgId } : {},
  );
const myRole = (a: TestActor, orgId?: Id<"organizations">) =>
  a.query(
    api.identity.profiles.getMyRole,
    orgId ? { organizationId: orgId } : {},
  );
const getOrg = (a: TestActor, orgId?: Id<"organizations">) =>
  a.query(
    api.identity.organizations.getOrganization,
    orgId ? { organizationId: orgId } : {},
  );

describe("Phase 7.2 identity gap coverage", () => {
  test("default-org resolution: oldest active membership, explicit org override, zero-membership users", async () => {
    const ctx = await setupUsers();
    const orgA = await createOrg(ctx, "Default Org A");
    await inviteAccept(
      ctx,
      orgA,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );
    await new Promise((r) => setTimeout(r, 5));
    const orgB = await createOrg(ctx, "Default Org B");
    await inviteAccept(
      ctx,
      orgB,
      "delivered+harley@resend.dev",
      "staff",
      ctx.tHarley,
    );

    const defProf = await myProfile(ctx.tHarley);
    expect(defProf.organization).toMatchObject({
      _id: orgA,
      name: "Default Org A",
      slug: "default-org-a",
      timeZone: "Asia/Manila",
      currency: "PHP",
    });
    expect(defProf).toMatchObject({
      orgRole: "member",
      role: "client",
      defaultOrganizationId: orgA,
    });
    expect(defProf.memberships).toHaveLength(2);
    expect(defProf.memberships.map((m) => m.organizationId)).toEqual([
      orgA,
      orgB,
    ]);
    expect(defProf.memberships[1]).toMatchObject({
      role: "staff",
      organizationSlug: "default-org-b",
    });
    expect(await myRole(ctx.tHarley)).toBe("client");
    expect(await myRole(ctx.tHarley, orgB)).toBe("maker");
    expect(await getOrg(ctx.tHarley)).toMatchObject({ _id: orgA });

    const expProf = await myProfile(ctx.tHarley, orgB);
    expect(expProf.organization?._id).toBe(orgB);
    expect(expProf).toMatchObject({
      orgRole: "staff",
      role: "maker",
      defaultOrganizationId: orgB,
    });
    expect(await getOrg(ctx.tHarley, orgB)).toMatchObject({
      _id: orgB,
      name: "Default Org B",
    });

    await ctx.tMaker.mutation(api.identity.organizations.archiveOrganization, {
      organizationId: orgA,
    });
    const afterArch = await myProfile(ctx.tHarley);
    expect(afterArch.organization?._id).toBe(orgB);
    expect(afterArch.memberships.map((m) => m.organizationId)).toEqual([orgB]);

    const lonely = await createBaUser(
      ctx,
      "lonely",
      "Lonely User",
      "lonely@example.test",
    );
    expect(await myProfile(lonely.t)).toMatchObject({
      organization: null,
      orgRole: null,
      defaultOrganizationId: null,
      memberships: [],
      role: "client",
    });
    await expect(getOrg(lonely.t)).rejects.toThrow(/Organization required/);
    await expect(
      lonely.t.query(api.bookings.bookings.listBookings, {}),
    ).rejects.toThrow(/Organization required/);

    const makerNoOrg = await createBaUser(
      ctx,
      "maker-no-org",
      "Maker No Org",
      "makernoorg@example.test",
      ["org.create"],
    );
    expect(await myRole(makerNoOrg.t)).toBe("maker");
  });

  test("listAssignableStaff is staff-only and excludes non-staff and suspended members", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrg(ctx, "Staff Roster Lab");
    await inviteAccept(
      ctx,
      orgId,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );
    const dana = await createBaUser(
      ctx,
      "dana",
      "Dana Staff",
      "delivered+dana@resend.dev",
    );
    const eve = await createBaUser(
      ctx,
      "eve",
      "Eve Staff",
      "delivered+eve@resend.dev",
    );
    await inviteAccept(
      ctx,
      orgId,
      "delivered+dana@resend.dev",
      "staff",
      dana.t,
    );
    await inviteAccept(ctx, orgId, "delivered+eve@resend.dev", "staff", eve.t);

    const { storageId: ownerPic } = await insertCleanFile(
      ctx.t,
      ctx.makerId,
      "owner.png",
    );
    await ctx.tMaker.mutation(api.identity.profiles.updateMyProfile, {
      profilePic: ownerPic,
    });

    const members = await ctx.tMaker.query(
      api.identity.memberships.listMembers,
      { organizationId: orgId },
    );
    const danaMem = members.find((m) => m.userProfileId === dana.id);
    if (!danaMem || !members.find((m) => m.userProfileId === eve.id))
      throw new Error("staff membership missing");
    await ctx.tMaker.mutation(api.identity.memberships.suspendMember, {
      organizationId: orgId,
      membershipId: danaMem.membershipId,
    });
    await ctx.t.mutation(internal.identity.profiles.setProfileBanState, {
      profileId: eve.id,
      suspended: true,
      reason: "test suspension",
    });

    const listStaff = (a: TestActor | TestSetup["t"]) =>
      a.query(api.identity.memberships.listAssignableStaff, {
        organizationId: orgId,
      });
    const assignable = await listStaff(ctx.tMaker);
    expect(assignable.map((e) => e._id)).toEqual([ctx.makerId]);
    expect(assignable[0]).toMatchObject({ name: "Maker" });
    expect(typeof assignable[0]?.profilePicUrl).toBe("string");
    expect(assignable[0]).not.toHaveProperty("email");

    await expect(listStaff(ctx.tHarley)).rejects.toThrow(/insufficient-role/);
    await expect(listStaff(ctx.t)).rejects.toThrow(
      /Authentication|Unauthenticated/,
    );
  });

  test("profile upsert auto-joins active autoJoinRole orgs and skips invite-only/archived orgs", async () => {
    const ctx = await setupUsers();
    const orgMember = await createOrg(ctx, "Auto Member Lab");
    const orgInvite = await createOrg(ctx, "Invite Only Lab");
    const orgArchived = await createOrg(ctx, "Archived Auto Lab");
    await ctx.t.run(async (c) => {
      await c.db.patch("organizations", orgMember, { autoJoinRole: "member" });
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
    const mems = await ctx.t.run((c) =>
      c.db
        .query("memberships")
        .withIndex("by_user", (q) => q.eq("userProfileId", profileId))
        .collect(),
    );
    expect(
      mems.map((m) => ({
        organizationId: m.organizationId,
        role: m.role,
        status: m.status,
      })),
    ).toEqual([
      { organizationId: orgMember, role: "member", status: "active" },
    ]);
    expect(mems.some((m) => m.organizationId === orgInvite)).toBe(false);
    expect(mems.some((m) => m.organizationId === orgArchived)).toBe(false);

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
      mems: await c.db
        .query("memberships")
        .withIndex("by_user", (q) => q.eq("userProfileId", profileId))
        .collect(),
    }));
    expect(after.profile).toMatchObject({
      name: "Auto Joiner Updated",
      email: "delivered+autojoin2@resend.dev",
    });
    expect(after.mems).toHaveLength(1);
  });

  test("legacy role derivation prioritizes platform privileges over member org role", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrg(ctx, "Privilege Role Lab");
    const admin = await createBaUser(
      ctx,
      "platform-admin-member",
      "Platform Admin",
      "platformadmin@example.test",
      ["platform.admin"],
    );
    const creator = await createBaUser(
      ctx,
      "org-create-member",
      "Org Creator",
      "orgcreatemember@example.test",
      ["org.create"],
    );
    await inviteAccept(
      ctx,
      orgId,
      "platformadmin@example.test",
      "member",
      admin.t,
    );
    await inviteAccept(
      ctx,
      orgId,
      "orgcreatemember@example.test",
      "member",
      creator.t,
    );
    expect(await myProfile(admin.t, orgId)).toMatchObject({
      orgRole: "member",
      role: "admin",
    });
    expect(await myProfile(creator.t, orgId)).toMatchObject({
      orgRole: "member",
      role: "maker",
    });
  });
});

describe("Phase 7.2 files gateway + moderation policy coverage", () => {
  test("trackUpload shape, file statuses, eligibility, and URL access rules", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrg(ctx, "Files Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await inviteAccept(
      ctx,
      orgId,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );
    const dana = await createBaUser(
      ctx,
      "dana-viewer",
      "Dana Viewer",
      "delivered+danaviewer@resend.dev",
    );
    await inviteAccept(
      ctx,
      orgId,
      "delivered+danaviewer@resend.dev",
      "member",
      dana.t,
    );

    const statusOf = (a: TestActor, fileId: Id<"fileRecords">) =>
      a.query(api.filesGateway.files.getFileStatuses, {
        organizationId: orgId,
        fileIds: [fileId],
      });
    const urlOf = (a: TestActor, fileId: Id<"fileRecords">) =>
      a.query(api.filesGateway.files.getFileUrl, {
        organizationId: orgId,
        fileId,
      });

    const storageId = await storeBlob(ctx.t, "hello", "image/png");
    const uploadArgs = {
      organizationId: orgId,
      originalName: "hello.png",
      upload: storageId,
      size: 5,
      type: "image/png",
    };
    const tracked = await ctx.tHarley.action(
      api.filesGateway.files.trackUpload,
      uploadArgs,
    );
    expect(tracked).toMatchObject({ fileId: expect.any(String) });
    expect(tracked).not.toHaveProperty("storageId");
    expect(tracked).not.toHaveProperty("organizationId");

    const retry = await ctx.tHarley.action(
      api.filesGateway.files.trackUpload,
      uploadArgs,
    );
    expect(retry).toMatchObject({ fileId: tracked.fileId, deduplicated: true });
    expect(retry).not.toHaveProperty("storageId");

    const statuses = await statusOf(ctx.tHarley, tracked.fileId);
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
      "eligible fileId fileName moderatedAt moderationCategories moderationStatus status".split(
        " ",
      ),
    );
    await expect(urlOf(ctx.tHarley, tracked.fileId)).rejects.toThrow(
      /moderation incomplete/,
    );

    expect(await statusOf(ctx.tMaker, tracked.fileId)).toHaveLength(1);
    expect(await statusOf(dana.t, tracked.fileId)).toEqual([]);

    const clean = await insertCleanFile(ctx.t, harleyId, "clean.png", {
      organizationId: orgId,
    });
    expect((await statusOf(ctx.tHarley, clean.fileId))[0]?.eligible).toBe(true);
    expect(typeof (await urlOf(ctx.tHarley, clean.fileId))).toBe("string");
    await expect(urlOf(dana.t, clean.fileId)).rejects.toThrow(
      /do not have access/,
    );

    const pending = await insertModFile(ctx.t, harleyId, "pending", {
      organizationId: orgId,
    });
    await expect(urlOf(ctx.tHarley, pending.fileId)).rejects.toThrow(
      /moderation incomplete/,
    );
    const flagged = await insertModFile(ctx.t, harleyId, "flagged", {
      organizationId: orgId,
    });
    expect((await statusOf(ctx.tHarley, flagged.fileId))[0]?.eligible).toBe(
      false,
    );
    await expect(urlOf(ctx.tHarley, flagged.fileId)).rejects.toThrow(
      /content policies/,
    );

    await withEnv(
      { VITE_ENV: "development", OPENAI_API_KEY: undefined },
      async () => {
        expect((await statusOf(ctx.tHarley, tracked.fileId))[0]?.eligible).toBe(
          false,
        );
        await expect(urlOf(ctx.tHarley, tracked.fileId)).rejects.toThrow(
          /moderation incomplete/,
        );
      },
    );

    await withEnv({ ALLOW_UNMODERATED_FILES: "true" }, async () => {
      expect((await statusOf(ctx.tHarley, tracked.fileId))[0]?.eligible).toBe(
        true,
      );
      expect(typeof (await urlOf(ctx.tHarley, tracked.fileId))).toBe("string");
    });
    expect((await statusOf(ctx.tHarley, tracked.fileId))[0]?.eligible).toBe(
      false,
    );
  });

  test("gateway claim errors via endpoints: ownership, org, idempotency, pending/flagged, skipped policy", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrg(ctx, "Claims Lab");
    const otherOrg = await createOrg(ctx, "Claims Other Org");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const createRes = (name: string, fileId: Id<"fileRecords">) =>
      ctx.tMaker.mutation(api.catalog.resources.createResource, {
        organizationId: orgId,
        name,
        category: "room",
        type: "space",
        description: "main",
        quantityTotal: 1,
        imageFileIds: [fileId],
      });

    const ownerFile = await insertCleanFile(ctx.t, ctx.makerId, "owner.png");
    const { resourceId } = await createRes("Studio", ownerFile.fileId);
    expect(await getFile(ctx.t, ownerFile.fileId)).toMatchObject({
      status: "claimed",
      claimedByType: "catalogResource",
      claimedById: resourceId,
      organizationId: orgId,
    });
    await ctx.tMaker.mutation(api.catalog.resources.setResourceImages, {
      organizationId: orgId,
      resourceId,
      imageFileIds: [ownerFile.fileId],
    });

    const harleyFile = await insertCleanFile(ctx.t, harleyId, "harley.png");
    const otherOrgFile = await insertCleanFile(
      ctx.t,
      ctx.makerId,
      "other-org.png",
      { organizationId: otherOrg },
    );
    const pending = await insertModFile(ctx.t, ctx.makerId, "pending");
    const flagged = await insertModFile(ctx.t, ctx.makerId, "flagged");
    const skippedStorage = await storeBlob(ctx.t, "skip", "image/png");
    const skipped = await ctx.tMaker.action(
      api.filesGateway.files.trackUpload,
      {
        organizationId: orgId,
        originalName: "skipped.png",
        upload: skippedStorage,
        size: 4,
        type: "image/png",
      },
    );

    for (const [name, fileId, err] of [
      ["Studio 2", ownerFile.fileId, /already been claimed/],
      ["Studio 3", harleyFile.fileId, /do not own/],
      ["Studio 4", otherOrgFile.fileId, /different organization/],
      ["Studio 5", pending.fileId, /moderation pending/],
      ["Studio 6", flagged.fileId, /flagged/],
      ["Studio 7", skipped.fileId, /moderation was skipped/],
    ] as const) {
      await expect(createRes(name, fileId)).rejects.toThrow(err);
    }

    await withEnv({ ALLOW_UNMODERATED_FILES: "true" }, async () => {
      const { resourceId: bypassResId } = await createRes(
        "Studio 8",
        skipped.fileId as Id<"fileRecords">,
      );
      expect(
        await getFile(ctx.t, skipped.fileId as Id<"fileRecords">),
      ).toMatchObject({ status: "claimed", claimedById: bypassResId });
    });

    const matFile = await insertCleanFile(ctx.t, ctx.makerId, "mat.png");
    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId: orgId,
        name: "Filament",
        category: "filament",
        unit: "g",
        initialStockMilli: 1000,
        imageFileId: matFile.fileId,
      },
    );
    expect(await getFile(ctx.t, matFile.fileId)).toMatchObject({
      status: "claimed",
      claimedByType: "catalogMaterial",
      claimedById: materialId,
      organizationId: orgId,
    });
  });

  test("profile pictures use gateway eligibility (clean served; pending/skipped/flagged null)", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrg(ctx, "Profile Eligibility Lab");
    await inviteAccept(
      ctx,
      orgId,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );
    const clean = await insertModFile(ctx.t, ctx.makerId, "clean", {
      organizationId: orgId,
      status: "claimed",
    });
    const pending = await insertModFile(ctx.t, ctx.makerId, "pending", {
      organizationId: orgId,
      status: "claimed",
    });
    const skipped = await insertModFile(ctx.t, ctx.makerId, "skipped", {
      organizationId: orgId,
      status: "claimed",
    });
    const flagged = await insertModFile(ctx.t, ctx.makerId, "flagged", {
      organizationId: orgId,
      status: "flagged",
    });

    const setPic = async (profilePic: Id<"_storage">) => {
      await ctx.t.run((c) =>
        c.db.patch("userProfile", ctx.makerId, { profilePic }),
      );
      return (await myProfile(ctx.tMaker, orgId)).profilePicUrl;
    };

    expect(await setPic(clean.storageId)).toEqual(expect.any(String));
    expect(await setPic(pending.storageId)).toBeNull();
    expect(await setPic(skipped.storageId)).toBeNull();
    expect(await setPic(flagged.storageId)).toBeNull();

    await withEnv({ ALLOW_UNMODERATED_FILES: "true" }, async () => {
      expect(await setPic(skipped.storageId)).toEqual(expect.any(String));
      expect(await setPic(pending.storageId)).toBeNull();
      expect(await setPic(flagged.storageId)).toBeNull();
    });
  });

  test("cross-user idempotent event image re-claim succeeds for another staff editor", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrg(ctx, "Event Image Edit Lab");
    const staff = await createBaUser(
      ctx,
      "event-image-staff",
      "Event Image Staff",
      "eventimagestaff@example.test",
    );
    await inviteAccept(
      ctx,
      orgId,
      "eventimagestaff@example.test",
      "staff",
      staff.t,
    );

    const image = await insertCleanFile(ctx.t, ctx.makerId, "event.png", {
      organizationId: orgId,
    });
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId: orgId,
        name: "Image Workshop",
        slug: "image-workshop",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        imageFileIds: [image.fileId],
      },
    );
    const updEvent = (
      a: TestActor,
      patch: { name?: string; imageFileIds?: Id<"fileRecords">[] },
    ) =>
      a.mutation(api.events.eventTypes.updateEventType, {
        organizationId: orgId,
        eventTypeId,
        ...patch,
      });

    await updEvent(ctx.tMaker, { name: "Image Workshop Renamed" });
    await updEvent(staff.t, { imageFileIds: [image.fileId] });
    expect(await getFile(ctx.t, image.fileId)).toMatchObject({
      status: "claimed",
      claimedByType: "eventType",
      claimedById: eventTypeId,
      organizationId: orgId,
    });

    const foreign = await insertCleanFile(ctx.t, ctx.makerId, "foreign.png", {
      organizationId: orgId,
    });
    await expect(
      updEvent(staff.t, { imageFileIds: [foreign.fileId] }),
    ).rejects.toThrow(/do not own/);
  });

  test("generateUploadUrl and trackUpload are rate limited in separate buckets", async () => {
    const ctx = await setupUsers();
    let allowed = 0;
    let limited = 0;
    for (let i = 0; i < 20; i++) {
      try {
        expect(
          typeof (await ctx.tHarley.mutation(
            api.filesGateway.files.generateUploadUrl,
            {},
          )),
        ).toBe("string");
        allowed++;
      } catch (err) {
        limited++;
        expect(String(err)).toMatch(/RateLimited|rate/i);
      }
    }
    expect(allowed).toBeGreaterThan(0);
    expect(limited).toBeGreaterThan(0);

    const storageId = await storeBlob(ctx.t, "upload", "image/png");
    const tracked = await ctx.tHarley.action(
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
    const orgId = await createOrg(ctx, "Moderation Lab");
    await inviteAccept(
      ctx,
      orgId,
      "delivered+harley@resend.dev",
      "member",
      ctx.tHarley,
    );
    const val = (
      a: TestActor | TestSetup["t"],
      texts: string[],
      organizationId?: Id<"organizations">,
    ) =>
      a.action(api.content.moderation.validateTextContent, {
        ...(organizationId ? { organizationId } : {}),
        texts,
      });

    await expect(val(ctx.t, ["hello"])).rejects.toThrow(/Unauthenticated/);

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
    await expect(
      val(
        ctx.t.withIdentity({ subject: "no-org-moderation", name: "No Org" }),
        ["hello"],
      ),
    ).rejects.toThrow(/Organization required/);

    await withEnv(
      { ALLOW_UNMODERATED_TEXT: "true", OPENAI_API_KEY: undefined },
      async () => {
        expect(await val(ctx.tHarley, ["hello world", "  "], orgId)).toEqual({
          flagged: false,
          categories: "",
        });
        for (const [texts, err] of [
          [Array.from({ length: 51 }, (_, i) => `text ${i}`), /at most 50/],
          [["x".repeat(10_001)], /at most 10000/],
          [
            Array.from({ length: 6 }, () => "y".repeat(9000)),
            /at most 50000 characters in total/,
          ],
        ] as const) {
          await expect(val(ctx.tHarley, [...texts], orgId)).rejects.toThrow(
            err,
          );
        }
      },
    );

    await withEnv(
      {
        ALLOW_UNMODERATED_TEXT: undefined,
        ALLOW_UNMODERATED_FILES: undefined,
        OPENAI_API_KEY: undefined,
      },
      async () => {
        await expect(val(ctx.tHarley, ["anything"], orgId)).rejects.toThrow(
          /Text moderation is not configured/,
        );
        await withEnv({ ALLOW_UNMODERATED_FILES: "true" }, async () => {
          await expect(val(ctx.tHarley, ["anything"], orgId)).rejects.toThrow(
            /Text moderation is not configured/,
          );
        });
        await withEnv({ ALLOW_UNMODERATED_TEXT: "true" }, async () => {
          expect(await val(ctx.tHarley, ["anything"], orgId)).toEqual({
            flagged: false,
            categories: "",
          });
        });
      },
    );

    const members = await ctx.tMaker.query(
      api.identity.memberships.listMembers,
      { organizationId: orgId },
    );
    const harleyMem = members.find(
      (m) => m.email === "delivered+harley@resend.dev",
    );
    if (!harleyMem) throw new Error("harley membership missing");
    await ctx.tMaker.mutation(api.identity.memberships.suspendMember, {
      organizationId: orgId,
      membershipId: harleyMem.membershipId,
    });
    await expect(val(ctx.tHarley, ["hello"], orgId)).rejects.toThrow(
      /suspended/,
    );
  });
});
