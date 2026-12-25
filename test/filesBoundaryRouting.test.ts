import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import type { Id } from "../convex/_generated/dataModel";
import * as moderationPolicyService from "../convex/filesGateway/moderationPolicy";
import * as filesGatewayService from "../convex/filesGateway/service";
import * as adminService from "../convex/filesGateway/service/admin";
import {
  canStaffSeeRecord,
  getFileRecordById,
} from "../convex/filesGateway/service/admin";
import * as claimsService from "../convex/filesGateway/service/claims";
import * as filesService from "../convex/filesGateway/service/files";
import { getFileRecordByStorageId } from "../convex/filesGateway/service/files";
import {
  getSafeProfilePicUrl,
  isStorageFlagged,
} from "../convex/lib/profileHelpers";
import { setupUsers } from "./helper";
import { withEnv } from "./testEnv";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function insertRecord(
  c: Parameters<Parameters<Ctx["t"]["run"]>[0]>[0],
  args: {
    storageId: Id<"_storage">;
    uploadedBy: Id<"userProfile">;
    organizationId?: Id<"organizations">;
    status?: "pending" | "claimed" | "flagged";
    moderationStatus?: "pending" | "clean" | "flagged" | "failed" | "skipped";
    originalName?: string;
  },
): Promise<Id<"fileRecords">> {
  return await c.db.insert("fileRecords", {
    storageId: args.storageId,
    originalName: args.originalName ?? "boundary.png",
    mimeType: "image/png",
    status: args.status ?? "pending",
    moderationStatus: args.moderationStatus ?? "clean",
    uploadedBy: args.uploadedBy,
    ...(args.organizationId !== undefined
      ? { organizationId: args.organizationId }
      : {}),
  });
}

describe("filesGateway service boundary routing", () => {
  test("service barrel re-exports files, claims, admin, and moderation-policy APIs", () => {
    const expectedKeys = [
      ...new Set([
        ...Object.keys(filesService),
        ...Object.keys(claimsService),
        ...Object.keys(adminService),
        ...Object.keys(moderationPolicyService),
      ]),
    ].sort();
    expect(Object.keys(filesGatewayService).sort()).toEqual(expectedKeys);
    expect(filesGatewayService.isFileEligible).toBe(
      moderationPolicyService.isFileEligible,
    );
    expect(filesGatewayService.moderationBypassEnabled).toBe(
      moderationPolicyService.moderationBypassEnabled,
    );
    expect(filesGatewayService.textModerationBypassEnabled).toBe(
      moderationPolicyService.textModerationBypassEnabled,
    );
    expect(filesGatewayService.getFileRecordById).toBe(getFileRecordById);
    expect(filesGatewayService.getFileRecordById).toBe(
      filesService.getFileRecordById,
    );
    expect(filesGatewayService.getFileRecordByStorageId).toBe(
      getFileRecordByStorageId,
    );
    expect(filesGatewayService.claimGatewayFileIds).toBe(
      claimsService.claimGatewayFileIds,
    );
    expect(filesGatewayService.listModeratableFiles).toBe(
      adminService.listModeratableFiles,
    );
    expect(filesGatewayService.trackUpload).toBe(filesService.trackUpload);
  });

  test("service modules only access files-gateway domain tables and profileHelpers has no db access", () => {
    const serviceDir = path.resolve("convex/filesGateway/service");
    const domainTables = new Set([
      "fileRecords",
      "fileClaims",
      "uploadIntents",
    ]);
    for (const file of ["admin.ts", "claims.ts", "files.ts"]) {
      const source = readFileSync(path.join(serviceDir, file), "utf8");
      const matches = [
        ...source.matchAll(
          /ctx\.db(?:\.system)?\.(?:get|query|insert|patch|replace|delete)\(\s*"([^"]+)"/g,
        ),
      ];
      for (const match of matches) {
        const table = match[1];
        expect(table).toBeDefined();
        if (table === "_storage") {
          // Storage metadata fallback for convex-test only; not a domain table.
          expect(file).toBe("files.ts");
          expect(source).toContain('ctx.db.system.get("_storage"');
        } else {
          expect(domainTables.has(table ?? ""), `${file}: ${table}`).toBe(true);
        }
      }
    }

    const adminSource = readFileSync(path.join(serviceDir, "admin.ts"), "utf8");
    expect(adminSource).not.toMatch(
      /ctx\.db(?:\.system)?\.(?:get|query|insert|patch|replace|delete)\(\s*"(?:userProfile|memberships|organizations)"/,
    );
    expect(adminSource).toContain('from "../../identity/service"');

    const profileHelpersSource = readFileSync(
      path.resolve("convex/lib/profileHelpers.ts"),
      "utf8",
    );
    expect(profileHelpersSource).not.toMatch(/\bctx\.db\b/);
    expect(profileHelpersSource).toContain('from "../filesGateway/service"');
    expect(profileHelpersSource).not.toContain(
      'from "../filesGateway/service/files"',
    );
    expect(profileHelpersSource).not.toContain(
      'from "../filesGateway/moderationPolicy"',
    );
    expect(profileHelpersSource).toContain("getFileRecordByStorageId");
    // Eligibility + storage read are owned by the files gateway: profile
    // helpers route through `getEligibleStorageUrl` and never touch storage
    // directly (the type-level `Pick<..., "storage">` and comment mentions
    // are not member accesses).
    expect(profileHelpersSource).toContain("getEligibleStorageUrl");
    expect(profileHelpersSource).toMatch(
      /getEligibleStorageUrl\(\s*ctx\s*,\s*\{\s*storageId\s*\}\s*\)/,
    );
    expect(profileHelpersSource).not.toContain("isFileEligible");
    expect(profileHelpersSource).not.toMatch(/\bctx\.storage\s*\./);
    expect(profileHelpersSource).not.toContain('ctx["storage"]');
    expect(profileHelpersSource).not.toContain("ctx['storage']");
  });

  test("admin visibility uses identity service semantics for untagged uploads", async () => {
    const ctx = await setupUsers();
    const fixture = await ctx.t.run(async (c) => {
      const orgDefault = await c.db.insert("organizations", {
        name: "Boundary Default Org",
        slug: "boundary-default-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      const orgOther = await c.db.insert("organizations", {
        name: "Boundary Other Org",
        slug: "boundary-other-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      const orgArchived = await c.db.insert("organizations", {
        name: "Boundary Archived Org",
        slug: "boundary-archived-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "archived",
      });
      const uploaderId = await c.db.insert("userProfile", {
        userId: "boundary-uploader",
        name: "Boundary Uploader",
        email: "boundary-uploader@example.test",
        privileges: [],
        accountStatus: "active",
      });
      // Archived oldest membership must be skipped; default resolves to the
      // oldest active membership in an active org (orgDefault).
      await c.db.insert("memberships", {
        organizationId: orgArchived,
        userProfileId: uploaderId,
        role: "member",
        status: "active",
      });
      await c.db.insert("memberships", {
        organizationId: orgDefault,
        userProfileId: uploaderId,
        role: "member",
        status: "active",
      });
      await c.db.insert("memberships", {
        organizationId: orgOther,
        userProfileId: uploaderId,
        role: "member",
        status: "active",
      });
      const storageId = await c.storage.store(
        new Blob(["untagged"], { type: "image/png" }),
      );
      const untaggedId = await insertRecord(c, {
        storageId,
        uploadedBy: uploaderId,
        moderationStatus: "pending",
      });
      const taggedId = await insertRecord(c, {
        storageId: await c.storage.store(
          new Blob(["tagged"], { type: "image/png" }),
        ),
        uploadedBy: uploaderId,
        organizationId: orgOther,
        moderationStatus: "pending",
      });

      const suspendedId = await c.db.insert("userProfile", {
        userId: "boundary-suspended",
        name: "Boundary Suspended",
        email: "boundary-suspended@example.test",
        privileges: [],
        accountStatus: "suspended",
        banExpiresAt: Date.now() + 60_000,
      });
      await c.db.insert("memberships", {
        organizationId: orgDefault,
        userProfileId: suspendedId,
        role: "member",
        status: "active",
      });
      const suspendedFileId = await insertRecord(c, {
        storageId: await c.storage.store(
          new Blob(["suspended"], { type: "image/png" }),
        ),
        uploadedBy: suspendedId,
        moderationStatus: "pending",
      });

      const expiredBanId = await c.db.insert("userProfile", {
        userId: "boundary-expired",
        name: "Boundary Expired Ban",
        email: "boundary-expired@example.test",
        privileges: [],
        accountStatus: "suspended",
        banExpiresAt: Date.now() - 60_000,
      });
      await c.db.insert("memberships", {
        organizationId: orgDefault,
        userProfileId: expiredBanId,
        role: "member",
        status: "active",
      });
      const expiredFileId = await insertRecord(c, {
        storageId: await c.storage.store(
          new Blob(["expired"], { type: "image/png" }),
        ),
        uploadedBy: expiredBanId,
        moderationStatus: "pending",
      });

      const untagged = await c.db.get("fileRecords", untaggedId);
      const tagged = await c.db.get("fileRecords", taggedId);
      const suspendedFile = await c.db.get("fileRecords", suspendedFileId);
      const expiredFile = await c.db.get("fileRecords", expiredFileId);
      if (!untagged || !tagged || !suspendedFile || !expiredFile) {
        throw new Error("missing file fixtures");
      }
      return {
        orgDefault,
        orgOther,
        untagged,
        tagged,
        suspendedFile,
        expiredFile,
      };
    });

    const checks = await ctx.t.run(async (c) => ({
      defaultStaff: await canStaffSeeRecord(c, {
        organizationId: fixture.orgDefault,
        actorIsPlatformAdmin: false,
        record: fixture.untagged,
      }),
      otherStaff: await canStaffSeeRecord(c, {
        organizationId: fixture.orgOther,
        actorIsPlatformAdmin: false,
        record: fixture.untagged,
      }),
      platformAdmin: await canStaffSeeRecord(c, {
        organizationId: fixture.orgOther,
        actorIsPlatformAdmin: true,
        record: fixture.untagged,
      }),
      taggedOwn: await canStaffSeeRecord(c, {
        organizationId: fixture.orgOther,
        actorIsPlatformAdmin: false,
        record: fixture.tagged,
      }),
      taggedOther: await canStaffSeeRecord(c, {
        organizationId: fixture.orgDefault,
        actorIsPlatformAdmin: false,
        record: fixture.tagged,
      }),
      suspendedStaff: await canStaffSeeRecord(c, {
        organizationId: fixture.orgDefault,
        actorIsPlatformAdmin: false,
        record: fixture.suspendedFile,
      }),
      suspendedAdmin: await canStaffSeeRecord(c, {
        organizationId: fixture.orgDefault,
        actorIsPlatformAdmin: true,
        record: fixture.suspendedFile,
      }),
      expiredBanStaff: await canStaffSeeRecord(c, {
        organizationId: fixture.orgDefault,
        actorIsPlatformAdmin: false,
        record: fixture.expiredFile,
      }),
    }));
    expect(checks).toEqual({
      defaultStaff: true,
      otherStaff: false,
      platformAdmin: true,
      taggedOwn: true,
      taggedOther: false,
      suspendedStaff: false,
      suspendedAdmin: false,
      expiredBanStaff: true,
    });
  });

  test("profileHelpers storage lookups preserve flagged/eligibility behavior via files service", async () => {
    const ctx = await setupUsers();
    const fixture = await ctx.t.run(async (c) => {
      const make = async (
        name: string,
        overrides: {
          status?: "pending" | "claimed" | "flagged";
          moderationStatus?:
            | "pending"
            | "clean"
            | "flagged"
            | "failed"
            | "skipped";
        },
      ) => {
        const storageId = await c.storage.store(
          new Blob([name], { type: "image/png" }),
        );
        await insertRecord(c, {
          storageId,
          uploadedBy: ctx.makerId,
          originalName: `${name}.png`,
          ...overrides,
        });
        return storageId;
      };
      return {
        missing: await c.storage.store(
          new Blob(["missing"], { type: "image/png" }),
        ),
        clean: await make("clean", {
          status: "pending",
          moderationStatus: "clean",
        }),
        pending: await make("pending", {
          status: "pending",
          moderationStatus: "pending",
        }),
        flaggedModeration: await make("flagged-moderation", {
          status: "pending",
          moderationStatus: "flagged",
        }),
        flaggedStatus: await make("flagged-status", {
          status: "flagged",
          moderationStatus: "clean",
        }),
        skipped: await make("skipped", {
          status: "pending",
          moderationStatus: "skipped",
        }),
      };
    });

    expect(await ctx.t.run((c) => isStorageFlagged(c, fixture.missing))).toBe(
      false,
    );
    expect(await ctx.t.run((c) => isStorageFlagged(c, fixture.clean))).toBe(
      false,
    );
    expect(
      await ctx.t.run((c) => isStorageFlagged(c, fixture.flaggedModeration)),
    ).toBe(true);
    expect(
      await ctx.t.run((c) => isStorageFlagged(c, fixture.flaggedStatus)),
    ).toBe(true);
    expect(
      await ctx.t.run((c) => getSafeProfilePicUrl(c, undefined)),
    ).toBeNull();
    expect(
      await ctx.t.run((c) => getSafeProfilePicUrl(c, fixture.missing)),
    ).toBeNull();
    expect(
      await ctx.t.run((c) => getSafeProfilePicUrl(c, fixture.clean)),
    ).toEqual(expect.any(String));
    expect(
      await ctx.t.run((c) => getSafeProfilePicUrl(c, fixture.pending)),
    ).toBeNull();
    expect(
      await ctx.t.run((c) => getSafeProfilePicUrl(c, fixture.flaggedStatus)),
    ).toBeNull();
    expect(
      await ctx.t.run((c) => getSafeProfilePicUrl(c, fixture.skipped)),
    ).toBeNull();
    await withEnv({ ALLOW_UNMODERATED_FILES: "true" }, async () => {
      expect(
        await ctx.t.run((c) => getSafeProfilePicUrl(c, fixture.skipped)),
      ).toEqual(expect.any(String));
    });
    expect(
      await ctx.t.run(
        async (c) => (await getFileRecordByStorageId(c, fixture.clean))?._id,
      ),
    ).toEqual(expect.any(String));
  });
});
