import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  applyMaterialModerationState,
  applyResourceModerationState,
  clearMaterialModerationTaskReference,
  clearResourceModerationTaskReference,
  getMaterialById,
  getPriceBookById,
  getResourceById,
  listPriceBookDocsByOrg,
  listStockMovementDocsByMaterial,
  sumStockMovementsForMaterialWithStats,
} from "../convex/catalog/service";
import {
  createOrg,
  insertModerationTask,
  insertOrg,
  insertPriceBook,
} from "./fixtures";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type OrgId = Id<"organizations">;
type TaskId = Id<"moderationTasks">;
const insertResource = (
  t: Ctx["t"],
  organizationId: OrgId,
  name: string,
): Promise<Id<"catalogResources">> =>
  t.run((c) =>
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
const insertMaterial = (
  t: Ctx["t"],
  organizationId: OrgId,
  name: string,
  currentStockMilli = 100,
): Promise<Id<"catalogMaterials">> =>
  t.run((c) =>
    c.db.insert("catalogMaterials", {
      organizationId,
      name,
      category: "clay",
      unit: "kg",
      currentStockMilli,
    }),
  );
const insertMovement = (
  t: Ctx["t"],
  organizationId: OrgId,
  materialId: Id<"catalogMaterials">,
  deltaMilli: number,
  reason: "initial" | "usage" | "restore" | "adjustment" = "adjustment",
): Promise<Id<"stockMovements">> =>
  t.run((c) =>
    c.db.insert("stockMovements", {
      organizationId,
      materialId,
      deltaMilli,
      reason,
    }),
  );
type ModerationPatch = {
  moderationStatus: "pending" | "flagged" | "clean";
  moderationCategory?: string | undefined;
  moderationTaskId?: TaskId | undefined;
  organizationId?: OrgId;
};
type ModerationProbeRow = {
  moderationStatus?: string;
  moderationCategory?: string;
  moderationTaskId?: TaskId;
} | null;
async function assertModerationAdapter(probe: {
  orgA: OrgId;
  orgB: OrgId;
  taskA: TaskId;
  taskB: TaskId;
  flaggedCategory: string;
  apply: (patch: ModerationPatch) => Promise<boolean>;
  clear: (taskId: TaskId) => Promise<boolean>;
  clearOther: (taskId: TaskId) => Promise<boolean>;
  read: () => Promise<ModerationProbeRow>;
}) {
  const {
    orgA,
    orgB,
    taskA,
    taskB,
    flaggedCategory,
    apply,
    clear,
    clearOther,
    read,
  } = probe;
  const pending = {
    moderationStatus: "pending" as const,
    moderationCategory: "spam",
    moderationTaskId: taskA,
  };
  const flagged = {
    moderationStatus: "flagged" as const,
    moderationCategory: flaggedCategory,
  };
  const cleanPatch = {
    moderationStatus: "clean" as const,
    moderationCategory: undefined,
    moderationTaskId: undefined,
  };
  await expect(apply({ ...pending, organizationId: orgB })).resolves.toBe(
    false,
  );
  await expect(apply({ ...pending, organizationId: orgA })).resolves.toBe(true);
  expect(await read()).toMatchObject(pending);
  await expect(apply({ ...flagged, organizationId: orgA })).resolves.toBe(true);
  expect(await read()).toMatchObject({ ...flagged, moderationTaskId: taskA });
  await expect(apply({ ...cleanPatch, organizationId: orgA })).resolves.toBe(
    true,
  );
  const clean = await read();
  expect(clean?.moderationStatus).toBe("clean");
  expect(clean?.moderationCategory).toBeUndefined();
  expect(clean?.moderationTaskId).toBeUndefined();
  await apply(pending);
  await expect(clear(taskB)).resolves.toBe(false);
  expect((await read())?.moderationTaskId).toBe(taskA);
  await expect(clear(taskA)).resolves.toBe(true);
  expect((await read())?.moderationTaskId).toBeUndefined();
  await expect(clearOther(taskA)).resolves.toBe(false);
}
describe("catalog service API", () => {
  test("scoped getters filter cross-org rows", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx.t, "Catalog API A");
    const orgB = await insertOrg(ctx.t, "Catalog API B");
    const resourceA1 = await insertResource(ctx.t, orgA, "A1");
    const resourceB = await insertResource(ctx.t, orgB, "B");
    const materialA1 = await insertMaterial(ctx.t, orgA, "M A1");
    const materialB = await insertMaterial(ctx.t, orgB, "M B");
    const activeBookA = await insertPriceBook(ctx.t, orgA, "Active A");
    const archivedBookA = await ctx.t.run((c) =>
      c.db.insert("priceBooks", {
        organizationId: orgA,
        name: "Archived A",
        currency: "PHP",
        version: 1,
        status: "archived",
      }),
    );
    const activeBookB = await insertPriceBook(ctx.t, orgB, "Active B");
    await ctx.t.run(async (c) => {
      const resource = (resourceId: Id<"catalogResources">) =>
        getResourceById(c, { organizationId: orgA, resourceId });
      expect(await resource(resourceB)).toBeNull();
      expect(await resource(resourceA1)).toMatchObject({ _id: resourceA1 });
      const material = (materialId: Id<"catalogMaterials">) =>
        getMaterialById(c, { organizationId: orgA, materialId });
      expect(await material(materialB)).toBeNull();
      expect(await material(materialA1)).toMatchObject({ _id: materialA1 });
      const priceBook = (priceBookId: Id<"priceBooks">) =>
        getPriceBookById(c, { organizationId: orgA, priceBookId });
      expect(await priceBook(activeBookB)).toBeNull();
      expect(await priceBook(activeBookA)).toMatchObject({ _id: activeBookA });
      const listBooks = (status?: "active") =>
        listPriceBookDocsByOrg(c, {
          organizationId: orgA,
          ...(status ? { status } : {}),
        });
      const allBooks = await listBooks();
      expect(new Set(allBooks.map((row) => row._id))).toEqual(
        new Set([activeBookA, archivedBookA]),
      );
      const activeBooks = await listBooks("active");
      expect(activeBooks.map((row) => row._id)).toEqual([activeBookA]);
    });
  });
  test("price book listings cap at their bounds", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Catalog Bounds Org");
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
    const task = (
      targetType: "catalogResource" | "catalogMaterial",
      targetId: Id<"catalogResources"> | Id<"catalogMaterials">,
    ) =>
      insertModerationTask(ctx.t, {
        organizationId: orgA,
        targetType,
        targetId,
        texts: ["fixture"],
      });
    const taskA = await task("catalogResource", resourceId);
    const taskB = await task("catalogResource", resourceId);
    const materialTaskA = await task("catalogMaterial", materialId);
    const materialTaskB = await task("catalogMaterial", materialId);
    await ctx.t.run(async (c) => {
      await assertModerationAdapter({
        orgA,
        orgB,
        taskA,
        taskB,
        flaggedCategory: "violence",
        apply: (patch) =>
          applyResourceModerationState(c, { resourceId, ...patch }),
        clear: (moderationTaskId) =>
          clearResourceModerationTaskReference(c, {
            resourceId,
            moderationTaskId,
          }),
        clearOther: (moderationTaskId) =>
          clearResourceModerationTaskReference(c, {
            resourceId: otherResourceId,
            moderationTaskId,
          }),
        read: () => c.db.get("catalogResources", resourceId),
      });
      await assertModerationAdapter({
        orgA,
        orgB,
        taskA: materialTaskA,
        taskB: materialTaskB,
        flaggedCategory: "abuse",
        apply: (patch) =>
          applyMaterialModerationState(c, { materialId, ...patch }),
        clear: (moderationTaskId) =>
          clearMaterialModerationTaskReference(c, {
            materialId,
            moderationTaskId,
          }),
        clearOther: (moderationTaskId) =>
          clearMaterialModerationTaskReference(c, {
            materialId: otherMaterialId,
            moderationTaskId,
          }),
        read: () => c.db.get("catalogMaterials", materialId),
      });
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
    const otherMove = await insertMovement(
      ctx.t,
      orgB,
      materialB,
      50,
      "initial",
    );
    const cappedMaterial = await insertMaterial(ctx.t, orgA, "Capped stock", 0);
    await ctx.t.run(async (c) => {
      const list = (args: {
        organizationId?: OrgId;
        order?: "asc" | "desc";
        limit?: number;
      }) =>
        listStockMovementDocsByMaterial(c, { materialId: materialA, ...args });
      const asc = await list({ organizationId: orgA, order: "asc" });
      const desc = await list({ organizationId: orgA });
      expect(asc.map((row) => row._id)).toEqual([m1, m2, m3]);
      expect(desc.map((row) => row._id)).toEqual(
        [...asc].reverse().map((r) => r._id),
      );
      expect(await list({ organizationId: orgB })).toEqual([]);
      expect((await list({ limit: 2 })).map((row) => row._id)).toEqual([
        m3,
        m2,
      ]);
      for (const limit of [0, 2001]) {
        await expect(list({ limit })).rejects.toThrow(
          /limit must be an integer in \[1, 2000\]/,
        );
      }
      const sum = (
        materialId: Id<"catalogMaterials">,
        organizationId?: OrgId,
      ) =>
        sumStockMovementsForMaterialWithStats(c, {
          materialId,
          ...(organizationId !== undefined ? { organizationId } : {}),
        });
      await expect(sum(materialA)).resolves.toMatchObject({ total: 80 });
      await expect(sum(materialA, orgA)).resolves.toMatchObject({ total: 80 });
      await expect(sum(materialA, orgB)).rejects.toThrow(
        /organization mismatch/,
      );
      await expect(sum(materialB)).resolves.toMatchObject({ total: 50 });
      expect(otherMove).toBeDefined();
    });
    await ctx.t.run(async (c) => {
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
        sumStockMovementsForMaterialWithStats(c, {
          materialId: cappedMaterial,
        }),
      ).rejects.toThrow(/Too many stock movements to sum/);
    });
  });
  test("listStockMovements preserves org-scoped ledger access after deleteMaterial while denying other orgs", async () => {
    const ctx = await setupUsers();
    const orgA = await createOrg(ctx, "Deleted Material Ledger Org A");
    const orgB = await createOrg(ctx, "Deleted Material Ledger Org B");
    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId: orgA,
        name: "Transient Filament",
        category: "Filament",
        unit: "g",
        initialStockMilli: 5000,
      },
    );
    await ctx.tMaker.mutation(api.catalog.materials.deleteMaterial, {
      organizationId: orgA,
      materialId,
    });
    const deletedLedger = await ctx.tMaker.query(
      api.catalog.materials.listStockMovements,
      { organizationId: orgA, materialId },
    );
    expect(deletedLedger).toHaveLength(1);
    await expect(
      ctx.tMaker.query(api.catalog.materials.listStockMovements, {
        organizationId: orgB,
        materialId,
      }),
    ).rejects.toThrow(/not found in this organization/);
  });
});
