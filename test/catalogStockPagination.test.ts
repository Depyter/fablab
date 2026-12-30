import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import {
  applyStockDelta,
  MAX_STOCK_MOVEMENT_SCAN,
} from "../convex/catalog/service/materials";
import { addMember, insertOrg } from "./fixtures";
import { setupUsers } from "./helper";

async function seedStock(
  orgName: string,
  slug: string,
  material: {
    name: string;
    category: string;
    unit: string;
    currentStockMilli: number;
  },
  movements = 0,
) {
  const ctx = await setupUsers();
  const organizationId = await insertOrg(ctx, { name: orgName, slug });
  await addMember(ctx, organizationId, ctx.makerId, "owner");
  const materialId = await ctx.t.run(async (c) => {
    const id = await c.db.insert("catalogMaterials", {
      organizationId,
      ...material,
      moderationStatus: "clean",
    });
    for (let i = 0; i < movements; i += 1) {
      await c.db.insert("stockMovements", {
        organizationId,
        materialId: id,
        deltaMilli: i % 2 === 0 ? 1 : -1,
        reason: "adjustment",
        referenceId: i === 0 ? "oldest-ref" : undefined,
      });
    }
    return id;
  });
  return { ctx, organizationId, materialId };
}

describe("catalog stock movement indexed idempotency and error messages (UX-19)", () => {
  test("by_material_reference verifies referenceId in O(1) past 2000 movements without failing closed", async () => {
    const { ctx, organizationId, materialId } = await seedStock(
      "Stock Ref Index Lab",
      "stock-ref-index-lab",
      {
        name: "PLA Spool",
        category: "Filament",
        unit: "g",
        currentStockMilli: 5_000,
      },
      MAX_STOCK_MOVEMENT_SCAN + 5,
    );
    const adjust = (deltaMilli: number, referenceId: string) =>
      ctx.tMaker.mutation(api.catalog.materials.adjustStock, {
        organizationId,
        materialId,
        deltaMilli,
        reason: "adjustment",
        referenceId,
      });

    await expect(adjust(100, "oldest-ref")).rejects.toThrow(
      /Duplicate stock reference: oldest-ref/,
    );
    expect(await adjust(250, "fresh-ref-after-2005")).toEqual({
      currentStockMilli: 5_250,
    });
    await expect(adjust(250, "fresh-ref-after-2005")).rejects.toThrow(
      /Duplicate stock reference: fresh-ref-after-2005/,
    );
  });

  test("user-facing stock adjustment errors avoid raw deltaMilli / currentStockMilli jargon", async () => {
    const { ctx, organizationId, materialId } = await seedStock(
      "Stock Error Copy Lab",
      "stock-error-copy-lab",
      {
        name: "Resin Bottle",
        category: "Resin",
        unit: "mL",
        currentStockMilli: 1_000,
      },
    );
    const zeroError = await ctx.tMaker
      .mutation(api.catalog.materials.adjustStock, {
        organizationId,
        materialId,
        deltaMilli: 0,
        reason: "adjustment",
      })
      .catch((error: unknown) => String(error));
    expect(zeroError).toMatch(
      /Stock adjustment amount must be a non-zero whole number/,
    );
    expect(zeroError).not.toMatch(/deltaMilli/);

    const corruptError = await ctx.t
      .run(async (c) => {
        const material = await c.db.get("catalogMaterials", materialId);
        if (!material) throw new Error("material missing");
        return await applyStockDelta(c, {
          material: { ...material, currentStockMilli: 1.5 },
          deltaMilli: 10,
          reason: "adjustment",
        });
      })
      .catch((error: unknown) => String(error));
    expect(corruptError).toMatch(/Current stock balance is invalid/);
    expect(corruptError).not.toMatch(/currentStockMilli/);
  });
});
