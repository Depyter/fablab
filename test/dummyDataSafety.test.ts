// Dummy-data dev endpoints safety: fail-closed environment allowlist,
// owner/platform-admin gating, audit rows with counts, and org-scoped profile
// cleanup that never deletes a profile still referenced in another org.
import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  addMember,
  auditActions,
  createExtraUser,
  createOrg,
  profileIdBySubject,
} from "./fixtures";
import { resolveTestSubject, setupUsers, type TestSetup } from "./helper";
import { type TestEnvOverrides, withEnv } from "./testEnv";

type AuditDetails = {
  deleted?: Record<string, number>;
  created?: Record<string, number>;
};

const SEEDER_ENV: TestEnvOverrides = {
  VITE_ENV: "development",
  ENABLE_DUMMY_SEEDER: "true",
};

const findProfileId = (
  ctx: TestSetup,
  userId: string,
): Promise<Id<"userProfile"> | null> =>
  ctx.t.run(async (c) => {
    const profile = await c.db
      .query("userProfile")
      .withIndex("by_userId", (q) =>
        q.eq("userId", resolveTestSubject(ctx.t, userId)),
      )
      .first();
    return profile?._id ?? null;
  });

const parseDetails = (details: string | undefined): AuditDetails =>
  JSON.parse(details ?? "{}") as AuditDetails;

describe("dummy data seeder safety", () => {
  test("fails closed unless development + server-only allowlist + non-prod deployment", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Guard Lab");
    const clear = () =>
      ctx.tMaker.mutation(api.admin.dummyData.clearDummyData, {
        organizationId,
      });
    const seed = () =>
      ctx.tMaker.mutation(api.admin.dummyData.seedDummyData, {
        organizationId,
      });

    const cases: Array<[TestEnvOverrides, () => Promise<unknown>, RegExp]> = [
      [{}, clear, /VITE_ENV/],
      [{ VITE_ENV: "development" }, clear, /ENABLE_DUMMY_SEEDER/],
      [{ VITE_ENV: "preview", ENABLE_DUMMY_SEEDER: "true" }, seed, /VITE_ENV/],
      [
        { VITE_ENV: "development", ENABLE_DUMMY_SEEDER: "false" },
        seed,
        /ENABLE_DUMMY_SEEDER/,
      ],
      [
        {
          VITE_ENV: "development",
          ENABLE_DUMMY_SEEDER: "true",
          CONVEX_DEPLOYMENT: "prod:acme",
        },
        clear,
        /production/,
      ],
    ];
    for (const [env, fn, pattern] of cases) {
      await withEnv(env, () => expect(fn()).rejects.toThrow(pattern));
    }

    const audits = await auditActions(ctx, organizationId);
    expect(audits.some((row) => row.action.startsWith("dummyData."))).toBe(
      false,
    );
  });

  test("requires owner or platform admin (not staff/admin/member) and audits counts", async () => {
    const ctx = await setupUsers();
    await withEnv(SEEDER_ENV, async () => {
      const organizationId = await createOrg(ctx, "Roles Lab");
      for (const [uid, name, role] of [
        ["guard-staff", "Stu Staff", "staff"],
        ["guard-admin", "Ada Admin", "admin"],
        ["guard-member", "Moe Member", "member"],
      ] as const) {
        const actor = await createExtraUser(ctx, uid, name);
        await addMember(ctx, organizationId, actor.id, role);
        await expect(
          actor.t.mutation(api.admin.dummyData.clearDummyData, {
            organizationId,
          }),
        ).rejects.toThrow(/Forbidden|insufficient-role/);
        await expect(
          actor.t.mutation(api.admin.dummyData.seedDummyData, {
            organizationId,
          }),
        ).rejects.toThrow(/Forbidden|insufficient-role/);
      }

      // Platform admin (membership role member) is allowed.
      const aeraId = await profileIdBySubject(ctx.t, "2");
      await addMember(ctx, organizationId, aeraId, "member");
      const clearedByAdmin = await ctx.tAera.mutation(
        api.admin.dummyData.clearDummyData,
        { organizationId },
      );
      expect(clearedByAdmin.organizationId).toBe(organizationId);
      expect(clearedByAdmin.deleted.userProfile).toBe(0);

      let audits = await auditActions(ctx, organizationId);
      const clearAudit = audits.find(
        (row) => row.action === "dummyData.cleared",
      );
      expect(clearAudit).toMatchObject({
        actorProfileId: aeraId,
        targetType: "organization",
        targetId: organizationId,
      });
      const clearDetails = parseDetails(clearAudit?.details);
      expect(clearDetails.deleted).toBeDefined();
      expect(typeof clearDetails.deleted?.userProfile).toBe("number");
      expect(typeof clearDetails.deleted?.bookings).toBe("number");

      // Owner can seed; writes a seed summary audit with counts.
      const seeded = await ctx.tMaker.mutation(
        api.admin.dummyData.seedDummyData,
        { organizationId },
      );
      expect(seeded.created.profiles).toBe(4);
      expect(seeded.organizationId).toBe(organizationId);
      audits = await auditActions(ctx, organizationId);
      const seedAudit = audits.find((row) => row.action === "dummyData.seeded");
      expect(seedAudit?.actorProfileId).toBe(ctx.makerId);
      const seedDetails = parseDetails(seedAudit?.details);
      expect(seedDetails.created).toEqual(seeded.created);
      expect(typeof seedDetails.deleted?.memberships).toBe("number");

      // Wiping seeded org deletes the 4 unreferenced dummy profiles + audits.
      const clearedSeeded = await ctx.tMaker.mutation(
        api.admin.dummyData.clearDummyData,
        { organizationId },
      );
      expect(clearedSeeded.deleted.userProfile).toBe(4);
      expect(clearedSeeded.deleted.bookings).toBe(seeded.created.bookings);
      audits = await auditActions(ctx, organizationId);
      const finalDetails = parseDetails(
        audits.find((row) => row.action === "dummyData.cleared")?.details,
      );
      expect(finalDetails.deleted?.userProfile).toBe(4);
      expect(finalDetails.deleted?.bookings).toBe(seeded.created.bookings);
    });
  });

  test("clearing one org never deletes dummy profiles still members/referenced in another org", async () => {
    const ctx = await setupUsers();
    await withEnv(SEEDER_ENV, async () => {
      const orgA = await createOrg(ctx, "Cross Org A");
      const orgB = await createOrg(ctx, "Cross Org B");
      await ctx.tMaker.mutation(api.admin.dummyData.seedDummyData, {
        organizationId: orgA,
      });
      await ctx.tMaker.mutation(api.admin.dummyData.seedDummyData, {
        organizationId: orgB,
      });
      const priyaId = await findProfileId(ctx, "dummy-staff-priya");
      expect(priyaId).not.toBeNull();

      const clearA = await ctx.tMaker.mutation(
        api.admin.dummyData.clearDummyData,
        { organizationId: orgA },
      );
      expect(clearA.deleted.userProfile).toBe(0);
      expect(await findProfileId(ctx, "dummy-staff-priya")).toBe(priyaId);

      const orgBMemberships = await ctx.t.run(async (c) => {
        if (!priyaId) return [];
        return c.db
          .query("memberships")
          .withIndex("by_user", (q) => q.eq("userProfileId", priyaId))
          .collect();
      });
      expect(orgBMemberships).toHaveLength(1);
      expect(orgBMemberships[0]?.organizationId).toBe(orgB);

      const orgBBookings = await ctx.t.run(async (c) =>
        (await c.db.query("bookings").collect()).filter(
          (row) => row.organizationId === orgB,
        ),
      );
      expect(orgBBookings.length).toBeGreaterThan(0);
      for (const booking of orgBBookings) {
        expect(
          await ctx.t.run((c) =>
            c.db.get("userProfile", booking.participantProfileId),
          ),
        ).not.toBeNull();
      }

      const orgAMemberships = await ctx.t.run(async (c) =>
        (await c.db.query("memberships").collect()).filter(
          (row) => row.organizationId === orgA,
        ),
      );
      expect(orgAMemberships).toHaveLength(1);
      expect(orgAMemberships[0]?.userProfileId).toBe(ctx.makerId);

      const clearB = await ctx.tMaker.mutation(
        api.admin.dummyData.clearDummyData,
        { organizationId: orgB },
      );
      expect(clearB.deleted.userProfile).toBe(4);
      const remaining = await ctx.t.run(async (c) =>
        (await c.db.query("userProfile").collect()).filter((p) =>
          p.userId.startsWith("dummy-"),
        ),
      );
      expect(remaining).toHaveLength(0);
    });
  });

  test("leaves a dummy profile row when another org still references it without membership", async () => {
    const ctx = await setupUsers();
    await withEnv(SEEDER_ENV, async () => {
      const orgA = await createOrg(ctx, "Ref Org A");
      const orgB = await createOrg(ctx, "Ref Org B");
      await ctx.tMaker.mutation(api.admin.dummyData.seedDummyData, {
        organizationId: orgA,
      });
      const priyaId = await findProfileId(ctx, "dummy-staff-priya");
      if (!priyaId) throw new Error("dummy staff profile missing");
      await ctx.t.run((c) =>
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
      expect(clearA.deleted.userProfile).toBe(3);
      expect(await findProfileId(ctx, "dummy-staff-priya")).toBe(priyaId);
      for (const removed of [
        "dummy-member-maya",
        "dummy-member-jose",
        "dummy-member-ana",
      ]) {
        expect(await findProfileId(ctx, removed)).toBeNull();
      }
      const orgBBookings = await ctx.t.run(async (c) =>
        (await c.db.query("bookings").collect()).filter(
          (row) => row.organizationId === orgB,
        ),
      );
      expect(orgBBookings).toHaveLength(1);
      expect(orgBBookings[0]?.participantProfileId).toBe(priyaId);
      expect(
        (await ctx.t.run((c) => c.db.get("userProfile", priyaId)))?._id,
      ).toBe(priyaId);
    });
  });

  test("T05-01 regression: keyset-paged wipe deletes only this org's moderationTasks past >500 interleaved foreign rows", async () => {
    const ctx = await setupUsers();
    await withEnv(SEEDER_ENV, async () => {
      const orgA = await createOrg(ctx, "Tasks Wipe Org");
      const orgB = await createOrg(ctx, "Foreign Tasks Org");
      const ownIndexes = new Set([0, 120, 340, 520, 610]);
      const foreignIds: Array<Id<"moderationTasks">> = [];
      await ctx.t.run(async (c) => {
        for (let i = 0; i < 620; i++) {
          const isOwn = ownIndexes.has(i);
          const taskId = await c.db.insert("moderationTasks", {
            organizationId: isOwn ? orgA : orgB,
            targetType: "booking",
            targetId: `task-${i}`,
            texts: ["moderation task"],
            status: "pending",
            attempts: 0,
            nextAttemptAt: 0,
          });
          if (!isOwn) foreignIds.push(taskId);
        }
      });
      expect(foreignIds.length).toBeGreaterThan(500);

      const cleared = await ctx.tMaker.mutation(
        api.admin.dummyData.clearDummyData,
        { organizationId: orgA },
      );
      expect(cleared.deleted.moderationTasks).toBe(ownIndexes.size);

      const remaining = await ctx.t.run((c) =>
        c.db.query("moderationTasks").collect(),
      );
      expect(remaining).toHaveLength(foreignIds.length);
      expect(remaining.every((task) => task.organizationId === orgB)).toBe(
        true,
      );
      expect(new Set(remaining.map((task) => task._id))).toEqual(
        new Set(foreignIds),
      );
    });
  });

  test("T05-03 regression: wipe deletes org-tagged and dummy-uploader untagged uploadIntents only", async () => {
    const ctx = await setupUsers();
    await withEnv(SEEDER_ENV, async () => {
      const orgA = await createOrg(ctx, "Intents Wipe Org A");
      const orgB = await createOrg(ctx, "Intents Wipe Org B");
      await ctx.tMaker.mutation(api.admin.dummyData.seedDummyData, {
        organizationId: orgA,
      });
      const mayaId = await findProfileId(ctx, "dummy-member-maya");
      if (!mayaId) throw new Error("dummy maya profile missing");
      const storageId = await ctx.t.run((c) =>
        c.storage.store(new Blob(["intent"], { type: "text/plain" })),
      );
      const base = Date.now();
      const expectedDeleted = 4;
      const inserted = await ctx.t.run(async (c) => {
        const insertIntent = (args: {
          organizationId?: Id<"organizations">;
          uploadedBy: Id<"userProfile">;
          status: "pending" | "tracked" | "rejected" | "expired";
          createdAt: number;
        }) =>
          c.db.insert("uploadIntents", {
            storageId,
            originalName: "intent.png",
            ...args,
          });
        // >500 foreign rows ahead of later rows exercise the keyset paging.
        for (let i = 0; i < 505; i++) {
          await insertIntent({
            organizationId: orgB,
            uploadedBy: ctx.makerId,
            status: "tracked",
            createdAt: base + i,
          });
        }
        const orgATracked = await insertIntent({
          organizationId: orgA,
          uploadedBy: ctx.makerId,
          status: "tracked",
          createdAt: base + 600,
        });
        const orgAPending = await insertIntent({
          organizationId: orgA,
          uploadedBy: ctx.makerId,
          status: "pending",
          createdAt: base + 601,
        });
        const dummyUntaggedTracked = await insertIntent({
          uploadedBy: mayaId,
          status: "tracked",
          createdAt: base + 700,
        });
        const dummyUntaggedRejected = await insertIntent({
          uploadedBy: mayaId,
          status: "rejected",
          createdAt: base + 701,
        });
        const realUntagged = await insertIntent({
          uploadedBy: ctx.makerId,
          status: "expired",
          createdAt: base + 702,
        });
        return {
          deletedIds: [
            orgATracked,
            orgAPending,
            dummyUntaggedTracked,
            dummyUntaggedRejected,
          ],
          realUntagged,
        };
      });

      const cleared = await ctx.tMaker.mutation(
        api.admin.dummyData.clearDummyData,
        { organizationId: orgA },
      );
      expect(cleared.deleted.uploadIntents).toBe(expectedDeleted);

      const remaining = await ctx.t.run((c) =>
        c.db.query("uploadIntents").collect(),
      );
      const remainingIds = new Set(remaining.map((intent) => intent._id));
      for (const deletedId of inserted.deletedIds) {
        expect(remainingIds.has(deletedId)).toBe(false);
      }
      expect(remainingIds.has(inserted.realUntagged)).toBe(true);
      expect(remaining).toHaveLength(506);
      expect(
        remaining.filter(
          (intent) =>
            intent.organizationId === orgB && intent.uploadedBy === ctx.makerId,
        ),
      ).toHaveLength(505);
    });
  });
});
