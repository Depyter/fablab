import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import {
  applyStockDelta,
  MAX_STOCK_MOVEMENT_SCAN,
} from "../convex/catalog/service/materials";
import { setupUsers } from "./helper";

describe("catalog stock movement indexed idempotency and error messages (UX-19)", () => {
  test("by_material_reference verifies referenceId in O(1) past 2000 movements without failing closed", async () => {
    const ctx = await setupUsers();
    const fixture = await ctx.t.run(async (c) => {
      const organizationId = await c.db.insert("organizations", {
        name: "Stock Ref Index Lab",
        slug: "stock-ref-index-lab",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      await c.db.insert("memberships", {
        organizationId,
        userProfileId: ctx.makerId,
        role: "owner",
        status: "active",
      });
      const materialId = await c.db.insert("catalogMaterials", {
        organizationId,
        name: "PLA Spool",
        category: "Filament",
        unit: "g",
        currentStockMilli: 5_000,
        moderationStatus: "clean",
      });
      // Seed > MAX_STOCK_MOVEMENT_SCAN (2000) historical movements.
      for (let i = 0; i < MAX_STOCK_MOVEMENT_SCAN + 5; i += 1) {
        await c.db.insert("stockMovements", {
          organizationId,
          materialId,
          deltaMilli: i % 2 === 0 ? 1 : -1,
          reason: "adjustment",
          referenceId: i === 0 ? "oldest-ref" : undefined,
        });
      }
      return { organizationId, materialId };
    });

    // Duplicate of the very first movement (behind >2000 rows) is caught immediately.
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.adjustStock, {
        organizationId: fixture.organizationId,
        materialId: fixture.materialId,
        deltaMilli: 100,
        reason: "adjustment",
        referenceId: "oldest-ref",
      }),
    ).rejects.toThrow(/Duplicate stock reference: oldest-ref/);

    // New referenceId succeeds cleanly despite >2000 historical rows.
    const updated = await ctx.tMaker.mutation(
      api.catalog.materials.adjustStock,
      {
        organizationId: fixture.organizationId,
        materialId: fixture.materialId,
        deltaMilli: 250,
        reason: "adjustment",
        referenceId: "fresh-ref-after-2005",
      },
    );
    expect(updated).toEqual({ currentStockMilli: 5_250 });

    // Replaying the new referenceId is rejected immediately.
    await expect(
      ctx.tMaker.mutation(api.catalog.materials.adjustStock, {
        organizationId: fixture.organizationId,
        materialId: fixture.materialId,
        deltaMilli: 250,
        reason: "adjustment",
        referenceId: "fresh-ref-after-2005",
      }),
    ).rejects.toThrow(/Duplicate stock reference: fresh-ref-after-2005/);
  });

  test("user-facing stock adjustment errors avoid raw deltaMilli / currentStockMilli jargon", async () => {
    const ctx = await setupUsers();
    const { organizationId, materialId } = await ctx.t.run(async (c) => {
      const orgId = await c.db.insert("organizations", {
        name: "Stock Error Copy Lab",
        slug: "stock-error-copy-lab",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      await c.db.insert("memberships", {
        organizationId: orgId,
        userProfileId: ctx.makerId,
        role: "owner",
        status: "active",
      });
      const matId = await c.db.insert("catalogMaterials", {
        organizationId: orgId,
        name: "Resin Bottle",
        category: "Resin",
        unit: "mL",
        currentStockMilli: 1_000,
        moderationStatus: "clean",
      });
      return { organizationId: orgId, materialId: matId };
    });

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
