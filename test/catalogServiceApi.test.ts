import { describe, expect, test } from "vitest";
import type { Id } from "../convex/_generated/dataModel";
import {
  applyMaterialModerationState,
  applyResourceModerationState,
  clearMaterialModerationTaskReference,
  clearResourceModerationTaskReference,
  getMaterialsByIds,
  getPriceBookById,
  getResourceById,
  getResourcesByIds,
  listMaterialsByIds,
  listPriceBookDocsByOrg,
  listResourcesByIds,
  listStockMovementDocsByMaterial,
  sumStockMovementsForMaterial,
} from "../convex/catalog/service";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function insertOrg(
  t: Ctx["t"],
  name: string,
): Promise<Id<"organizations">> {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return await t.run((c) =>
    c.db.insert("organizations", {
      name,
      slug,
      timeZone: "Asia/Manila",
      currency: "PHP",
      status: "active",
    }),
  );
}

async function insertResource(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
  name: string,
): Promise<Id<"catalogResources">> {
  return await t.run((c) =>
    c.db.insert("catalogResources", {
      organizationId,
      name,
      category: "room",
      type: "space",
      description: `${name} description`,
      status: "available",
      quantityTotal: 1,
      imageFileIds: [],
    }),
  );
}

async function insertMaterial(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
  name: string,
  currentStockMilli = 100,
): Promise<Id<"catalogMaterials">> {
  return await t.run((c) =>
    c.db.insert("catalogMaterials", {
      organizationId,
      name,
      category: "clay",
      unit: "kg",
      currentStockMilli,
    }),
  );
}

async function insertPriceBook(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
  name: string,
  status: "active" | "archived" = "active",
): Promise<Id<"priceBooks">> {
  return await t.run((c) =>
    c.db.insert("priceBooks", {
      organizationId,
      name,
      currency: "PHP",
      version: 1,
      status,
    }),
  );
}

async function insertModerationTask(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
  targetType: "catalogResource" | "catalogMaterial",
  targetId: Id<"catalogResources"> | Id<"catalogMaterials">,
): Promise<Id<"moderationTasks">> {
  return await t.run((c) =>
    c.db.insert("moderationTasks", {
      organizationId,
      targetType,
      targetId,
      texts: ["fixture"],
      status: "pending",
      attempts: 0,
      nextAttemptAt: 0,
    }),
  );
}

async function insertMovement(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
  materialId: Id<"catalogMaterials">,
  deltaMilli: number,
  reason: "initial" | "usage" | "restore" | "adjustment" = "adjustment",
): Promise<Id<"stockMovements">> {
  return await t.run((c) =>
    c.db.insert("stockMovements", {
      organizationId,
      materialId,
      deltaMilli,
      reason,
    }),
  );
}

describe("catalog service API", () => {
  test("scoped getters and bulk id helpers return null/filter cross-org rows and preserve order", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx.t, "Catalog API A");
    const orgB = await insertOrg(ctx.t, "Catalog API B");

    const resourceA1 = await insertResource(ctx.t, orgA, "A1");
    const resourceA2 = await insertResource(ctx.t, orgA, "A2");
    const resourceB = await insertResource(ctx.t, orgB, "B");
    const resourceDeleted = await insertResource(ctx.t, orgA, "Deleted");
    await ctx.t.run((c) => c.db.delete("catalogResources", resourceDeleted));

    const materialA1 = await insertMaterial(ctx.t, orgA, "M A1");
    const materialA2 = await insertMaterial(ctx.t, orgA, "M A2");
    const materialB = await insertMaterial(ctx.t, orgB, "M B");

    const activeBookA = await insertPriceBook(ctx.t, orgA, "Active A");
    const archivedBookA = await insertPriceBook(
      ctx.t,
      orgA,
      "Archived A",
      "archived",
    );
    const activeBookB = await insertPriceBook(ctx.t, orgB, "Active B");

    await ctx.t.run(async (c) => {
      expect(
        await getResourceById(c, {
          organizationId: orgA,
          resourceId: resourceB,
        }),
      ).toBeNull();
      expect(
        await getResourceById(c, {
          organizationId: orgA,
          resourceId: resourceA1,
        }),
      ).toMatchObject({ _id: resourceA1 });

      const aligned = await getResourcesByIds(c, {
        organizationId: orgA,
        resourceIds: [
          resourceA2,
          resourceB,
          resourceDeleted,
          resourceA1,
          resourceA2,
        ],
      });
      expect(aligned.map((row) => row?._id ?? null)).toEqual([
        resourceA2,
        null,
        null,
        resourceA1,
        resourceA2,
      ]);

      const listed = await listResourcesByIds(c, {
        organizationId: orgA,
        resourceIds: [resourceA2, resourceB, resourceA1, resourceA2],
      });
      expect(listed.map((row) => row._id)).toEqual([resourceA2, resourceA1]);

      expect(
        await getMaterialsByIds(c, {
          organizationId: orgA,
          materialIds: [materialA2, materialB, materialA1],
        }).then((rows) => rows.map((row) => row?._id ?? null)),
      ).toEqual([materialA2, null, materialA1]);
      expect(
        await listMaterialsByIds(c, {
          organizationId: orgA,
          materialIds: [materialA2, materialB, materialA1, materialA2],
        }).then((rows) => rows.map((row) => row._id)),
      ).toEqual([materialA2, materialA1]);

      expect(
        await getPriceBookById(c, {
          organizationId: orgA,
          priceBookId: activeBookB,
        }),
      ).toBeNull();
      expect(
        await getPriceBookById(c, {
          organizationId: orgA,
          priceBookId: activeBookA,
        }),
      ).toMatchObject({ _id: activeBookA });

      const allBooks = await listPriceBookDocsByOrg(c, {
        organizationId: orgA,
      });
      expect(new Set(allBooks.map((row) => row._id))).toEqual(
        new Set([activeBookA, archivedBookA]),
      );
      const activeBooks = await listPriceBookDocsByOrg(c, {
        organizationId: orgA,
        status: "active",
      });
      expect(activeBooks.map((row) => row._id)).toEqual([activeBookA]);
    });
  });

  test("bulk id getters and price book listings fail closed or cap at their bounds", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Catalog Bounds Org");
    const resourceId = await insertResource(ctx.t, org, "Bound resource");
    const materialId = await insertMaterial(ctx.t, org, "Bound material");

    const tooManyResourceIds = Array.from({ length: 501 }, () => resourceId);
    const tooManyMaterialIds = Array.from({ length: 501 }, () => materialId);

    await ctx.t.run(async (c) => {
      await expect(
        getResourcesByIds(c, {
          organizationId: org,
          resourceIds: tooManyResourceIds,
        }),
      ).rejects.toThrow(/at most 500/);
      await expect(
        listResourcesByIds(c, {
          organizationId: org,
          resourceIds: tooManyResourceIds,
        }),
      ).rejects.toThrow(/at most 500/);
      await expect(
        getMaterialsByIds(c, {
          organizationId: org,
          materialIds: tooManyMaterialIds,
        }),
      ).rejects.toThrow(/at most 500/);
      await expect(
        listMaterialsByIds(c, {
          organizationId: org,
          materialIds: tooManyMaterialIds,
        }),
      ).rejects.toThrow(/at most 500/);
    });

    await ctx.t.run(async (c) => {
      for (let index = 0; index < 501; index += 1) {
        await c.db.insert("priceBooks", {
          organizationId: org,
          name: `Book ${index}`,
          currency: "PHP",
          version: 1,
          status: index % 2 === 0 ? "active" : "archived",
        });
      }
    });

    const capped = await ctx.t.run((c) =>
      listPriceBookDocsByOrg(c, { organizationId: org }),
    );
    expect(capped).toHaveLength(500);
  });

  test("moderation adapters patch own table with explicit undefined-clear semantics", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx.t, "Moderation A");
    const orgB = await insertOrg(ctx.t, "Moderation B");
    const resourceId = await insertResource(ctx.t, orgA, "Moderated resource");
    const otherResourceId = await insertResource(ctx.t, orgA, "Other resource");
    const materialId = await insertMaterial(ctx.t, orgA, "Moderated material");
    const otherMaterialId = await insertMaterial(ctx.t, orgA, "Other material");
    const taskA = await insertModerationTask(
      ctx.t,
      orgA,
      "catalogResource",
      resourceId,
    );
    const taskB = await insertModerationTask(
      ctx.t,
      orgA,
      "catalogResource",
      resourceId,
    );
    const materialTaskA = await insertModerationTask(
      ctx.t,
      orgA,
      "catalogMaterial",
      materialId,
    );
    const materialTaskB = await insertModerationTask(
      ctx.t,
      orgA,
      "catalogMaterial",
      materialId,
    );

    await ctx.t.run(async (c) => {
      // Cross-org and missing targets fail closed without patching.
      await expect(
        applyResourceModerationState(c, {
          resourceId,
          moderationStatus: "pending",
          moderationCategory: "spam",
          moderationTaskId: taskA,
          organizationId: orgB,
        }),
      ).resolves.toBe(false);
      await expect(
        applyMaterialModerationState(c, {
          materialId,
          moderationStatus: "pending",
          moderationCategory: "spam",
          moderationTaskId: materialTaskA,
          organizationId: orgB,
        }),
      ).resolves.toBe(false);

      await expect(
        applyResourceModerationState(c, {
          resourceId,
          moderationStatus: "pending",
          moderationCategory: "spam",
          moderationTaskId: taskA,
          organizationId: orgA,
        }),
      ).resolves.toBe(true);
      let resource = await c.db.get("catalogResources", resourceId);
      expect(resource).toMatchObject({
        moderationStatus: "pending",
        moderationCategory: "spam",
        moderationTaskId: taskA,
      });

      // Omitting moderationTaskId leaves the existing pointer untouched.
      await expect(
        applyResourceModerationState(c, {
          resourceId,
          moderationStatus: "flagged",
          moderationCategory: "violence",
          organizationId: orgA,
        }),
      ).resolves.toBe(true);
      resource = await c.db.get("catalogResources", resourceId);
      expect(resource).toMatchObject({
        moderationStatus: "flagged",
        moderationCategory: "violence",
        moderationTaskId: taskA,
      });

      // Explicit undefined clears the pointer; undefined category clears too.
      await expect(
        applyResourceModerationState(c, {
          resourceId,
          moderationStatus: "clean",
          moderationCategory: undefined,
          moderationTaskId: undefined,
          organizationId: orgA,
        }),
      ).resolves.toBe(true);
      resource = await c.db.get("catalogResources", resourceId);
      expect(resource?.moderationStatus).toBe("clean");
      expect(resource?.moderationCategory).toBeUndefined();
      expect(resource?.moderationTaskId).toBeUndefined();

      // Task reference clearing only clears a matching pointer.
      await applyResourceModerationState(c, {
        resourceId,
        moderationStatus: "pending",
        moderationCategory: "spam",
        moderationTaskId: taskA,
      });
      await expect(
        clearResourceModerationTaskReference(c, {
          resourceId,
          moderationTaskId: taskB,
        }),
      ).resolves.toBe(false);
      resource = await c.db.get("catalogResources", resourceId);
      expect(resource?.moderationTaskId).toBe(taskA);
      await expect(
        clearResourceModerationTaskReference(c, {
          resourceId,
          moderationTaskId: taskA,
        }),
      ).resolves.toBe(true);
      resource = await c.db.get("catalogResources", resourceId);
      expect(resource?.moderationTaskId).toBeUndefined();
      await expect(
        clearResourceModerationTaskReference(c, {
          resourceId: otherResourceId,
          moderationTaskId: taskA,
        }),
      ).resolves.toBe(false);

      await expect(
        applyMaterialModerationState(c, {
          materialId,
          moderationStatus: "pending",
          moderationCategory: "spam",
          moderationTaskId: materialTaskA,
          organizationId: orgA,
        }),
      ).resolves.toBe(true);
      let material = await c.db.get("catalogMaterials", materialId);
      expect(material).toMatchObject({
        moderationStatus: "pending",
        moderationCategory: "spam",
        moderationTaskId: materialTaskA,
      });

      await expect(
        applyMaterialModerationState(c, {
          materialId,
          moderationStatus: "flagged",
          moderationCategory: "abuse",
          organizationId: orgA,
        }),
      ).resolves.toBe(true);
      material = await c.db.get("catalogMaterials", materialId);
      expect(material).toMatchObject({
        moderationStatus: "flagged",
        moderationCategory: "abuse",
        moderationTaskId: materialTaskA,
      });

      await expect(
        applyMaterialModerationState(c, {
          materialId,
          moderationStatus: "clean",
          moderationCategory: undefined,
          moderationTaskId: undefined,
          organizationId: orgA,
        }),
      ).resolves.toBe(true);
      material = await c.db.get("catalogMaterials", materialId);
      expect(material?.moderationStatus).toBe("clean");
      expect(material?.moderationCategory).toBeUndefined();
      expect(material?.moderationTaskId).toBeUndefined();

      await applyMaterialModerationState(c, {
        materialId,
        moderationStatus: "pending",
        moderationCategory: "spam",
        moderationTaskId: materialTaskA,
      });
      await expect(
        clearMaterialModerationTaskReference(c, {
          materialId,
          moderationTaskId: materialTaskB,
        }),
      ).resolves.toBe(false);
      material = await c.db.get("catalogMaterials", materialId);
      expect(material?.moderationTaskId).toBe(materialTaskA);
      await expect(
        clearMaterialModerationTaskReference(c, {
          materialId,
          moderationTaskId: materialTaskA,
        }),
      ).resolves.toBe(true);
      material = await c.db.get("catalogMaterials", materialId);
      expect(material?.moderationTaskId).toBeUndefined();
      await expect(
        clearMaterialModerationTaskReference(c, {
          materialId: otherMaterialId,
          moderationTaskId: materialTaskA,
        }),
      ).resolves.toBe(false);
    });
  });

  test("stock movement helpers order/filter rows, sum ledgers safely, and enforce bounds", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx.t, "Stock A");
    const orgB = await insertOrg(ctx.t, "Stock B");
    const materialA = await insertMaterial(ctx.t, orgA, "Stock material", 80);
    const materialB = await insertMaterial(ctx.t, orgB, "Other stock", 50);

    const m1 = await insertMovement(ctx.t, orgA, materialA, 100, "initial");
    const m2 = await insertMovement(ctx.t, orgA, materialA, -30, "usage");
    const m3 = await insertMovement(ctx.t, orgA, materialA, 10, "restore");
    const otherMovement = await insertMovement(
      ctx.t,
      orgB,
      materialB,
      50,
      "initial",
    );

    await ctx.t.run(async (c) => {
      const asc = await listStockMovementDocsByMaterial(c, {
        materialId: materialA,
        organizationId: orgA,
        order: "asc",
      });
      const desc = await listStockMovementDocsByMaterial(c, {
        materialId: materialA,
        organizationId: orgA,
      });
      expect(asc.map((row) => row._id)).toEqual([m1, m2, m3]);
      expect(desc.map((row) => row._id)).toEqual(
        [...asc].reverse().map((r) => r._id),
      );
      expect(
        await listStockMovementDocsByMaterial(c, {
          materialId: materialA,
          organizationId: orgB,
        }),
      ).toEqual([]);
      expect(
        (
          await listStockMovementDocsByMaterial(c, {
            materialId: materialA,
            limit: 2,
          })
        ).map((row) => row._id),
      ).toEqual([m3, m2]);
      await expect(
        listStockMovementDocsByMaterial(c, { materialId: materialA, limit: 0 }),
      ).rejects.toThrow(/limit must be an integer in \[1, 2000\]/);
      await expect(
        listStockMovementDocsByMaterial(c, {
          materialId: materialA,
          limit: 2001,
        }),
      ).rejects.toThrow(/limit must be an integer in \[1, 2000\]/);

      await expect(
        sumStockMovementsForMaterial(c, { materialId: materialA }),
      ).resolves.toBe(80);
      await expect(
        sumStockMovementsForMaterial(c, {
          materialId: materialA,
          organizationId: orgA,
        }),
      ).resolves.toBe(80);
      await expect(
        sumStockMovementsForMaterial(c, {
          materialId: materialA,
          organizationId: orgB,
        }),
      ).rejects.toThrow(/organization mismatch/);
      await expect(
        sumStockMovementsForMaterial(c, { materialId: materialB }),
      ).resolves.toBe(50);
      expect(otherMovement).toBeDefined();
    });

    await ctx.t.run(async (c) => {
      const cappedMaterial = await c.db.insert("catalogMaterials", {
        organizationId: orgA,
        name: "Capped stock",
        category: "clay",
        unit: "kg",
        currentStockMilli: 0,
      });
      for (let index = 0; index < 2001; index += 1) {
        await c.db.insert("stockMovements", {
          organizationId: orgA,
          materialId: cappedMaterial,
          deltaMilli: 1,
          reason: "adjustment",
        });
      }
      await expect(
        listStockMovementDocsByMaterial(c, { materialId: cappedMaterial }),
      ).rejects.toThrow(/Too many stock movements to list/);
      expect(
        await listStockMovementDocsByMaterial(c, {
          materialId: cappedMaterial,
          limit: 2,
        }),
      ).toHaveLength(2);
      await expect(
        sumStockMovementsForMaterial(c, { materialId: cappedMaterial }),
      ).rejects.toThrow(/Too many stock movements to sum/);
    });
  });
});
