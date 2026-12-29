import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { getStaffInboxFilesAttentionProjection } from "../convex/filesGateway/service";
import {
  flushScheduledFunctions,
  resolveTestSubject,
  setupUsers,
} from "./helper";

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

async function createExtraUser(
  ctx: Ctx,
  userId: string,
  name: string,
  email: string,
) {
  const profileId = await ctx.t.run(async (c) =>
    c.db.insert("userProfile", {
      userId,
      name,
      email,
      privileges: [],
      accountStatus: "active",
    }),
  );
  return {
    id: profileId,
    t: ctx.t.withIdentity({ subject: userId, name }),
  };
}

async function createOrg(
  ctx: Ctx,
  name: string,
  owner: Ctx["tMaker"] | Ctx["tAera"] = ctx.tMaker,
): Promise<Id<"organizations">> {
  const created = await owner.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function inviteAs(
  _inviter: Ctx["tMaker"],
  organizationId: Id<"organizations">,
  email: string,
  role: "member" | "staff",
  _accepter: ReturnType<Ctx["t"]["withIdentity"]>,
) {
  // Fixture membership: these tests exercise files moderation/admin behavior,
  // not Better Auth invitation acceptance.
  await _inviter.run(async (c) => {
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

async function insertFile(
  t: Ctx["t"],
  args: {
    uploadedBy: Id<"userProfile">;
    name: string;
    moderationStatus: "pending" | "clean" | "flagged" | "failed" | "skipped";
    status?: "pending" | "claimed" | "flagged";
    organizationId?: Id<"organizations">;
    moderationCategories?: string;
    moderatedAt?: number;
  },
): Promise<Id<"fileRecords">> {
  return await t.run(async (ctx) => {
    const storageId = await ctx.storage.store(
      new Blob([args.name], { type: "image/png" }),
    );
    return await ctx.db.insert("fileRecords", {
      ...(args.organizationId ? { organizationId: args.organizationId } : {}),
      storageId,
      originalName: args.name,
      mimeType: "image/png",
      status:
        args.status ??
        (args.moderationStatus === "flagged" ? "flagged" : "pending"),
      moderationStatus: args.moderationStatus,
      ...(args.moderationCategories
        ? { moderationCategories: args.moderationCategories }
        : {}),
      ...(args.moderatedAt !== undefined
        ? { moderatedAt: args.moderatedAt }
        : {}),
      uploadedBy: args.uploadedBy,
    });
  });
}

async function setupQueue() {
  const ctx = await setupUsers();
  const orgA = await createOrg(ctx, "Files Queue Org A");
  const orgB = await createOrg(ctx, "Files Queue Org B", ctx.tAera);
  const ownerId = await profileIdBySubject(ctx.t, "3");
  const aeraId = await profileIdBySubject(ctx.t, "2");
  const harleyId = await profileIdBySubject(ctx.t, "1");
  await inviteAs(
    ctx.tMaker,
    orgA,
    "delivered+harley@resend.dev",
    "member",
    ctx.tHarley,
  );
  const staff = await createExtraUser(
    ctx,
    "staff1",
    "Staff One",
    "staff1@example.test",
  );
  await inviteAs(ctx.tMaker, orgA, "staff1@example.test", "staff", staff.t);
  const outsider = await createExtraUser(
    ctx,
    "outsider1",
    "Outsider One",
    "outsider1@example.test",
  );

  const flaggedId = await insertFile(ctx.t, {
    uploadedBy: ownerId,
    organizationId: orgA,
    name: "blocked.png",
    moderationStatus: "flagged",
    moderationCategories: "sexual/minors",
    moderatedAt: 1000,
  });
  const pendingId = await insertFile(ctx.t, {
    uploadedBy: ownerId,
    organizationId: orgA,
    name: "waiting.png",
    moderationStatus: "pending",
  });
  const skippedId = await insertFile(ctx.t, {
    uploadedBy: ownerId,
    name: "untagged-skipped.png",
    moderationStatus: "skipped",
    moderatedAt: 2000,
  });
  const memberUploadId = await insertFile(ctx.t, {
    uploadedBy: harleyId,
    name: "member-upload.png",
    moderationStatus: "pending",
  });
  const cleanId = await insertFile(ctx.t, {
    uploadedBy: ownerId,
    organizationId: orgA,
    name: "ready.png",
    moderationStatus: "clean",
    status: "claimed",
    moderatedAt: 3000,
  });
  const otherOrgId = await insertFile(ctx.t, {
    uploadedBy: aeraId,
    organizationId: orgB,
    name: "other-org.png",
    moderationStatus: "pending",
  });
  const outsiderUploadId = await insertFile(ctx.t, {
    uploadedBy: outsider.id,
    name: "outsider-upload.png",
    moderationStatus: "pending",
  });
  return {
    ctx,
    orgA,
    orgB,
    staff,
    flaggedId,
    pendingId,
    skippedId,
    memberUploadId,
    cleanId,
    otherOrgId,
    outsiderUploadId,
  };
}

describe("filesGateway/admin moderation queue", () => {
  test("staff list includes org + member untagged files, excludes other orgs and outsiders, and never leaks storageId", async () => {
    const {
      orgA,
      staff,
      flaggedId,
      pendingId,
      skippedId,
      memberUploadId,
      cleanId,
    } = await setupQueue();

    const rows = await staff.t.query(
      api.filesGateway.admin.listModeratableFiles,
      {
        organizationId: orgA,
      },
    );
    const ids = rows.map((r) => r.fileId);
    expect(ids).toContain(flaggedId);
    expect(ids).toContain(pendingId);
    expect(ids).toContain(skippedId);
    expect(ids).toContain(memberUploadId);
    expect(ids).toContain(cleanId);
    expect(rows).toHaveLength(5);
    for (const row of rows) {
      expect(row).not.toHaveProperty("storageId");
      expect(row.uploadedByName).toBeTruthy();
    }
    const flagged = rows.find((r) => r.fileId === flaggedId);
    expect(flagged).toMatchObject({
      originalName: "blocked.png",
      mimeType: "image/png",
      status: "flagged",
      moderationStatus: "flagged",
      moderationCategories: "sexual/minors",
      organizationId: orgA,
    });
    expect(typeof flagged?.createdAt).toBe("number");
    const untagged = rows.find((r) => r.fileId === skippedId);
    expect(untagged?.organizationId).toBeNull();
  });

  test("filters by moderationStatus and status, and validates limit", async () => {
    const { orgA, staff, flaggedId, cleanId } = await setupQueue();

    const flagged = await staff.t.query(
      api.filesGateway.admin.listModeratableFiles,
      { organizationId: orgA, moderationStatus: "flagged" },
    );
    expect(flagged.map((r) => r.fileId)).toEqual([flaggedId]);

    const claimed = await staff.t.query(
      api.filesGateway.admin.listModeratableFiles,
      { organizationId: orgA, status: "claimed" },
    );
    expect(claimed.map((r) => r.fileId)).toEqual([cleanId]);

    const pending = await staff.t.query(
      api.filesGateway.admin.listModeratableFiles,
      { organizationId: orgA, moderationStatus: "pending" },
    );
    expect(pending.every((r) => r.moderationStatus === "pending")).toBe(true);
    expect(pending.length).toBeGreaterThan(0);

    const limited = await staff.t.query(
      api.filesGateway.admin.listModeratableFiles,
      { organizationId: orgA, limit: 1 },
    );
    expect(limited).toHaveLength(1);
    await expect(
      staff.t.query(api.filesGateway.admin.listModeratableFiles, {
        organizationId: orgA,
        limit: 101,
      }),
    ).rejects.toThrow(/limit/);
    for (const badLimit of [0, -1, 1.5]) {
      await expect(
        staff.t.query(api.filesGateway.admin.listModeratableFiles, {
          organizationId: orgA,
          limit: badLimit,
        }),
      ).rejects.toThrow(/limit/);
    }
  });

  test("combined status + moderationStatus filters intersect", async () => {
    const { orgA, staff, cleanId } = await setupQueue();

    const claimedClean = await staff.t.query(
      api.filesGateway.admin.listModeratableFiles,
      { organizationId: orgA, status: "claimed", moderationStatus: "clean" },
    );
    expect(claimedClean.map((r) => r.fileId)).toEqual([cleanId]);

    const claimedPending = await staff.t.query(
      api.filesGateway.admin.listModeratableFiles,
      { organizationId: orgA, status: "claimed", moderationStatus: "pending" },
    );
    expect(claimedPending).toEqual([]);

    const pendingClean = await staff.t.query(
      api.filesGateway.admin.listModeratableFiles,
      { organizationId: orgA, status: "pending", moderationStatus: "clean" },
    );
    expect(pendingClean).toEqual([]);
  });

  test("plain members are denied listing and retry", async () => {
    const { ctx, orgA, pendingId } = await setupQueue();

    await expect(
      ctx.tHarley.query(api.filesGateway.admin.listModeratableFiles, {
        organizationId: orgA,
      }),
    ).rejects.toThrow(/Forbidden/);
    await expect(
      ctx.tHarley.mutation(api.filesGateway.admin.retryFileModeration, {
        organizationId: orgA,
        fileId: pendingId,
      }),
    ).rejects.toThrow(/Forbidden/);
  });

  test("retry resets a skipped file to pending and schedules re-moderation; flagged and cross-org retries are rejected", async () => {
    const {
      ctx,
      orgA,
      staff,
      skippedId,
      flaggedId,
      otherOrgId,
      outsiderUploadId,
    } = await setupQueue();

    const result = await staff.t.mutation(
      api.filesGateway.admin.retryFileModeration,
      { organizationId: orgA, fileId: skippedId },
    );
    expect(result).toEqual({ fileId: skippedId, scheduled: true });

    const auditRows = await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("auditEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", orgA))
        .collect();
      return rows.filter(
        (row) =>
          row.action === "files.moderationRetryScheduled" &&
          row.targetId === skippedId,
      );
    });
    expect(auditRows).toHaveLength(1);

    const afterRetry = await ctx.t.run(async (c) =>
      c.db.get("fileRecords", skippedId),
    );
    expect(afterRetry?.moderationStatus).toBe("pending");
    expect(afterRetry?.moderatedAt).toBeUndefined();
    expect(afterRetry?.moderationCategories).toBeUndefined();

    // The scheduled moderateFileRecord run re-moderates; without an
    // OPENAI_API_KEY in tests it lands back on skipped.
    await flushScheduledFunctions(ctx.t);
    const afterFlush = await ctx.t.run(async (c) =>
      c.db.get("fileRecords", skippedId),
    );
    expect(afterFlush?.moderationStatus).toBe("skipped");

    await expect(
      staff.t.mutation(api.filesGateway.admin.retryFileModeration, {
        organizationId: orgA,
        fileId: flaggedId,
      }),
    ).rejects.toThrow(/Flagged files cannot be re-moderated/);

    await expect(
      staff.t.mutation(api.filesGateway.admin.retryFileModeration, {
        organizationId: orgA,
        fileId: otherOrgId,
      }),
    ).rejects.toThrow(/File not found in this organization/);

    await expect(
      staff.t.mutation(api.filesGateway.admin.retryFileModeration, {
        organizationId: orgA,
        fileId: outsiderUploadId,
      }),
    ).rejects.toThrow(/File not found in this organization/);
  });

  test("retry of a clean file is denied as already moderated clean", async () => {
    const { orgA, staff, cleanId } = await setupQueue();

    await expect(
      staff.t.mutation(api.filesGateway.admin.retryFileModeration, {
        organizationId: orgA,
        fileId: cleanId,
      }),
    ).rejects.toThrow(/already moderated clean/);
  });

  test("newest pending files surface first even beyond the 300-row candidate scan", async () => {
    const queue = await setupQueue();
    const { ctx, orgA, staff } = queue;
    const ownerId = await profileIdBySubject(ctx.t, "3");

    await ctx.t.run(async (c) => {
      for (let i = 0; i < 305; i++) {
        const storageId = await c.storage.store(
          new Blob([`bulk-${i}`], { type: "image/png" }),
        );
        await c.db.insert("fileRecords", {
          organizationId: orgA,
          storageId,
          originalName: `bulk-${String(i).padStart(3, "0")}.png`,
          mimeType: "image/png",
          status: "pending",
          moderationStatus: "pending",
          uploadedBy: ownerId,
        });
      }
    });

    const rows = await staff.t.query(
      api.filesGateway.admin.listModeratableFiles,
      { organizationId: orgA, moderationStatus: "pending", limit: 100 },
    );
    expect(rows).toHaveLength(100);
    expect(rows[0]?.originalName).toBe("bulk-304.png");
    const names = rows.map((r) => r.originalName);
    expect(names).toContain("bulk-300.png");
  });

  test("untagged uploads are visible only to staff of the uploader's default active organization (N1)", async () => {
    const ctx = await setupUsers();
    const defaultOrg = await createOrg(ctx, "Untagged Default Org");
    const otherOrg = await createOrg(ctx, "Untagged Other Org");

    const uploader = await createExtraUser(
      ctx,
      "multi-org-uploader",
      "Multi Org Uploader",
      "multi-org-uploader@example.test",
    );
    await inviteAs(
      ctx.tMaker,
      defaultOrg,
      "multi-org-uploader@example.test",
      "member",
      uploader.t,
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    await inviteAs(
      ctx.tMaker,
      otherOrg,
      "multi-org-uploader@example.test",
      "member",
      uploader.t,
    );

    const defaultStaff = await createExtraUser(
      ctx,
      "default-org-staff",
      "Default Staff",
      "default-org-staff@example.test",
    );
    await inviteAs(
      ctx.tMaker,
      defaultOrg,
      "default-org-staff@example.test",
      "staff",
      defaultStaff.t,
    );
    const otherStaff = await createExtraUser(
      ctx,
      "other-org-staff",
      "Other Staff",
      "other-org-staff@example.test",
    );
    await inviteAs(
      ctx.tMaker,
      otherOrg,
      "other-org-staff@example.test",
      "staff",
      otherStaff.t,
    );
    // Platform admin with explicit membership in the non-default org.
    await inviteAs(
      ctx.tMaker,
      otherOrg,
      "delivered+aera@resend.dev",
      "staff",
      ctx.tAera,
    );

    const uploadId = await insertFile(ctx.t, {
      uploadedBy: uploader.id,
      name: "multi-org-untagged.png",
      moderationStatus: "pending",
    });

    // Non-default org staff cannot see the untagged upload.
    expect(
      await otherStaff.t.query(api.filesGateway.admin.listModeratableFiles, {
        organizationId: otherOrg,
      }),
    ).toEqual([]);

    // Default org staff sees it.
    const defaultRows = await defaultStaff.t.query(
      api.filesGateway.admin.listModeratableFiles,
      { organizationId: defaultOrg },
    );
    expect(defaultRows.map((row) => row.fileId)).toContain(uploadId);

    // Platform-admins follow the same uploader default-org scope for untagged
    // uploads; they cannot browse or adopt another org's untagged upload.
    const adminRows = await ctx.tAera.query(
      api.filesGateway.admin.listModeratableFiles,
      { organizationId: otherOrg },
    );
    expect(adminRows.map((row) => row.fileId)).not.toContain(uploadId);

    // Uploader resolves its own untagged file through the gateway status API.
    const uploaderStatuses = await uploader.t.query(
      api.filesGateway.files.getFileStatuses,
      { fileIds: [uploadId] },
    );
    expect(uploaderStatuses.map((row) => row.fileId)).toEqual([uploadId]);

    // Archiving the default org promotes the next active org to default, so
    // staff of that org now see the untagged upload.
    await ctx.tMaker.mutation(api.identity.organizations.archiveOrganization, {
      organizationId: defaultOrg,
    });
    const afterArchive = await otherStaff.t.query(
      api.filesGateway.admin.listModeratableFiles,
      { organizationId: otherOrg },
    );
    expect(afterArchive.map((row) => row.fileId)).toContain(uploadId);
  });

  test("failed moderation records are listable, filtered and retryable", async () => {
    const { ctx, orgA, staff } = await setupQueue();
    const ownerId = await profileIdBySubject(ctx.t, "3");
    const failedId = await insertFile(ctx.t, {
      uploadedBy: ownerId,
      organizationId: orgA,
      name: "failed.png",
      moderationStatus: "failed",
      moderationCategories: "moderation-unavailable",
    });

    const failedRows = await staff.t.query(
      api.filesGateway.admin.listModeratableFiles,
      { organizationId: orgA, moderationStatus: "failed" },
    );
    expect(failedRows.map((row) => row.fileId)).toEqual([failedId]);
    expect(failedRows[0]).toMatchObject({
      moderationStatus: "failed",
      moderationCategories: "moderation-unavailable",
    });

    const retried = await staff.t.mutation(
      api.filesGateway.admin.retryFileModeration,
      { organizationId: orgA, fileId: failedId },
    );
    expect(retried).toEqual({ fileId: failedId, scheduled: true });
    const afterRetry = await ctx.t.run((c) =>
      c.db.get("fileRecords", failedId),
    );
    expect(afterRetry?.moderationStatus).toBe("pending");
    expect(afterRetry?.moderatedAt).toBeUndefined();
    expect(afterRetry?.moderationCategories).toBeUndefined();

    await flushScheduledFunctions(ctx.t);
    const afterFlush = await ctx.t.run((c) =>
      c.db.get("fileRecords", failedId),
    );
    expect(afterFlush?.moderationStatus).toBe("skipped");
    const audits = await ctx.t.run(async (c) =>
      c.db
        .query("auditEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", orgA))
        .collect(),
    );
    expect(
      audits.find(
        (row) =>
          row.action === "files.moderationRetryScheduled" &&
          row.targetId === failedId &&
          row.details === "previous=failed",
      ),
    ).toBeDefined();
    expect(
      audits.find(
        (row) =>
          row.action === "files.moderationSkipped" && row.targetId === failedId,
      ),
    ).toBeDefined();
  });

  test("files attention scan cap uses +1 look-ahead: exact scanLimit is not capped, overflow is", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Files Attention Cap Org");
    const uploaderId = await profileIdBySubject(ctx.t, "3");
    const insertFlagged = async (name: string): Promise<void> => {
      await insertFile(ctx.t, {
        uploadedBy: uploaderId,
        organizationId,
        name,
        moderationStatus: "flagged",
      });
    };

    await insertFlagged("cap-1.png");
    await insertFlagged("cap-2.png");
    const exact = await ctx.t.run((c) =>
      getStaffInboxFilesAttentionProjection(c, {
        organizationId,
        actorIsPlatformAdmin: false,
        scanLimit: 2,
        recentLimit: 10,
      }),
    );
    expect(exact.countsCapped).toBe(false);
    expect(exact.truncated).toBe(false);
    expect(exact.flaggedCount).toBe(2);

    await insertFlagged("cap-3.png");
    const over = await ctx.t.run((c) =>
      getStaffInboxFilesAttentionProjection(c, {
        organizationId,
        actorIsPlatformAdmin: false,
        scanLimit: 2,
        recentLimit: 10,
      }),
    );
    expect(over.countsCapped).toBe(true);
    expect(over.truncated).toBe(true);
    // Bounded sample keeps at most scanLimit rows.
    expect(over.flaggedCount).toBe(2);
  });

  test("retry of a deleted record throws not-found", async () => {
    const { ctx, orgA, staff, pendingId } = await setupQueue();
    await ctx.t.run(async (c) => {
      await c.db.delete("fileRecords", pendingId);
    });
    await expect(
      staff.t.mutation(api.filesGateway.admin.retryFileModeration, {
        organizationId: orgA,
        fileId: pendingId,
      }),
    ).rejects.toThrow(/File not found in this organization/);
  });
});
