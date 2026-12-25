import { describe, expect, test } from "vitest";
import type { Id } from "../convex/_generated/dataModel";
import { listMaterialsForViewer } from "../convex/catalog/service/materials";
import { listResources } from "../convex/catalog/service/resources";
import { listEventTypesForViewer } from "../convex/events/service/eventTypes";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function insertOrg(
  t: Ctx["t"],
  name: string,
): Promise<Id<"organizations">> {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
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

// Regression: viewer lists used to take the first 500 raw rows and only
// then filter by moderation visibility, so 500 hidden (pending) rows
// displaced every visible row behind them and 501 raw rows made the
// event-type list throw outright.

async function seedMaterials(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
  pendingCount: number,
): Promise<Id<"catalogMaterials">> {
  return await t.run(async (c) => {
    for (let i = 0; i < pendingCount; i++) {
      await c.db.insert("catalogMaterials", {
        organizationId,
        name: `Pending Material ${i}`,
        category: "Supplies",
        unit: "sheet",
        currentStockMilli: 0,
        moderationStatus: "pending",
      });
    }
    return await c.db.insert("catalogMaterials", {
      organizationId,
      name: "Clean Material",
      category: "Supplies",
      unit: "sheet",
      currentStockMilli: 0,
      moderationStatus: "clean",
    });
  });
}

async function seedResources(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
  pendingCount: number,
): Promise<Id<"catalogResources">> {
  return await t.run(async (c) => {
    for (let i = 0; i < pendingCount; i++) {
      await c.db.insert("catalogResources", {
        organizationId,
        name: `Pending Resource ${i}`,
        category: "Fabrication",
        type: "Machine",
        description: `Pending resource ${i}`,
        status: "available",
        quantityTotal: 1,
        imageFileIds: [],
        moderationStatus: "pending",
      });
    }
    return await c.db.insert("catalogResources", {
      organizationId,
      name: "Clean Resource",
      category: "Fabrication",
      type: "Machine",
      description: "Clean resource",
      status: "available",
      quantityTotal: 1,
      imageFileIds: [],
      moderationStatus: "clean",
    });
  });
}

async function seedEventTypes(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
  pendingCount: number,
): Promise<Id<"eventTypes">> {
  return await t.run(async (c) => {
    for (let i = 0; i < pendingCount; i++) {
      await c.db.insert("eventTypes", {
        organizationId,
        name: `Pending Event ${i}`,
        slug: `pending-event-${organizationId}-${i}`,
        description: `Pending event ${i}`,
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 10,
        visibility: "public",
        status: "active",
        moderationStatus: "pending",
      });
    }
    return await c.db.insert("eventTypes", {
      organizationId,
      name: "Clean Event",
      slug: `clean-event-${organizationId}`,
      description: "Clean event",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 10,
      visibility: "public",
      status: "active",
      moderationStatus: "clean",
    });
  });
}

describe("visible list caps (take-then-filter regression)", () => {
  test("materials: 500 pending rows do not hide the clean row from non-staff", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Visible Materials 500");
    const cleanId = await seedMaterials(ctx.t, org, 500);

    const nonStaff = await ctx.t.run((c) =>
      listMaterialsForViewer(c, { organizationId: org, viewerIsStaff: false }),
    );
    expect(nonStaff.map((row) => row._id)).toEqual([cleanId]);
    expect(nonStaff[0]).not.toHaveProperty("moderationStatus");

    // Staff keep the documented 500-row cap over raw rows.
    const staff = await ctx.t.run((c) =>
      listMaterialsForViewer(c, { organizationId: org, viewerIsStaff: true }),
    );
    expect(staff).toHaveLength(500);
    expect(staff.map((row) => row._id)).not.toContain(cleanId);
    expect(staff[0]).toHaveProperty("moderationStatus", "pending");
  }, 30_000);

  test("materials: 501 pending rows still surface the clean row via batches", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Visible Materials 501");
    const cleanId = await seedMaterials(ctx.t, org, 501);

    const nonStaff = await ctx.t.run((c) =>
      listMaterialsForViewer(c, { organizationId: org, viewerIsStaff: false }),
    );
    expect(nonStaff.map((row) => row._id)).toEqual([cleanId]);
  }, 30_000);

  test("resources: 500 pending rows do not hide the clean row from non-staff", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Visible Resources 500");
    const cleanId = await seedResources(ctx.t, org, 500);

    const nonStaff = await ctx.t.run((c) =>
      listResources(c, { organizationId: org, viewerIsStaff: false }),
    );
    expect(nonStaff.map((row) => row._id)).toEqual([cleanId]);
    expect(nonStaff[0]).not.toHaveProperty("moderationStatus");

    // Staff keep the documented 500-row cap over raw rows.
    const staff = await ctx.t.run((c) =>
      listResources(c, { organizationId: org, viewerIsStaff: true }),
    );
    expect(staff).toHaveLength(500);
    expect(staff.map((row) => row._id)).not.toContain(cleanId);
    expect(staff[0]).toHaveProperty("moderationStatus", "pending");
  }, 30_000);

  test("resources: 501 pending rows still surface the clean row via batches", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Visible Resources 501");
    const cleanId = await seedResources(ctx.t, org, 501);

    const nonStaff = await ctx.t.run((c) =>
      listResources(c, { organizationId: org, viewerIsStaff: false }),
    );
    expect(nonStaff.map((row) => row._id)).toEqual([cleanId]);
  }, 30_000);

  test("event types: 500 pending rows do not hide the clean row from non-staff", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Visible Events 500");
    const cleanId = await seedEventTypes(ctx.t, org, 500);

    const nonStaff = await ctx.t.run((c) =>
      listEventTypesForViewer(c, { organizationId: org, viewerIsStaff: false }),
    );
    expect(nonStaff.map((row) => row._id)).toEqual([cleanId]);
    expect(nonStaff[0]).not.toHaveProperty("moderationStatus");
  }, 30_000);

  test("event types: 501 pending rows still surface the clean row via batches", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Visible Events 501");
    const cleanId = await seedEventTypes(ctx.t, org, 501);

    const nonStaff = await ctx.t.run((c) =>
      listEventTypesForViewer(c, { organizationId: org, viewerIsStaff: false }),
    );
    expect(nonStaff.map((row) => row._id)).toEqual([cleanId]);
  }, 30_000);

  test("materials: non-staff listing fails closed beyond 10000 scanned rows", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Visible Materials Scan Bound");
    await seedMaterials(ctx.t, org, 10001);

    await expect(
      ctx.t.run((c) =>
        listMaterialsForViewer(c, {
          organizationId: org,
          viewerIsStaff: false,
        }),
      ),
    ).rejects.toThrow(
      /Too many catalog materials to list for viewer \(max 10000 scanned\)/,
    );
  }, 60_000);

  test("resources: non-staff listing fails closed beyond 10000 scanned rows", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Visible Resources Scan Bound");
    await seedResources(ctx.t, org, 10001);

    await expect(
      ctx.t.run((c) =>
        listResources(c, { organizationId: org, viewerIsStaff: false }),
      ),
    ).rejects.toThrow(
      /Too many catalog resources to list for viewer \(max 10000 scanned\)/,
    );
  }, 60_000);

  test("event types: non-staff listing fails closed beyond 10000 scanned rows", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Visible Events Scan Bound");
    await seedEventTypes(ctx.t, org, 10001);

    await expect(
      ctx.t.run((c) =>
        listEventTypesForViewer(c, {
          organizationId: org,
          viewerIsStaff: false,
        }),
      ),
    ).rejects.toThrow(
      /Too many active event types to list for viewer \(max 10000 scanned\)/,
    );
  }, 60_000);

  test("staff still see pending rows for materials, resources, and event types", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Visible Staff Pending");

    const pendingMaterial = await ctx.t.run((c) =>
      c.db.insert("catalogMaterials", {
        organizationId: org,
        name: "Staff Pending Material",
        category: "Supplies",
        unit: "sheet",
        currentStockMilli: 0,
        moderationStatus: "pending",
      }),
    );
    const pendingResource = await ctx.t.run((c) =>
      c.db.insert("catalogResources", {
        organizationId: org,
        name: "Staff Pending Resource",
        category: "Fabrication",
        type: "Machine",
        description: "Staff pending resource",
        status: "available",
        quantityTotal: 1,
        imageFileIds: [],
        moderationStatus: "pending",
      }),
    );
    const pendingEventType = await ctx.t.run((c) =>
      c.db.insert("eventTypes", {
        organizationId: org,
        name: "Staff Pending Event",
        slug: "staff-pending-event",
        description: "Staff pending event",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 10,
        visibility: "private",
        status: "active",
        moderationStatus: "pending",
      }),
    );

    const staffMaterials = await ctx.t.run((c) =>
      listMaterialsForViewer(c, { organizationId: org, viewerIsStaff: true }),
    );
    expect(staffMaterials.map((row) => row._id)).toContain(pendingMaterial);

    const staffResources = await ctx.t.run((c) =>
      listResources(c, { organizationId: org, viewerIsStaff: true }),
    );
    expect(staffResources.map((row) => row._id)).toContain(pendingResource);

    const staffEventTypes = await ctx.t.run((c) =>
      listEventTypesForViewer(c, { organizationId: org, viewerIsStaff: true }),
    );
    expect(staffEventTypes.map((row) => row._id)).toContain(pendingEventType);
    expect(staffEventTypes[0]).toHaveProperty("moderationStatus", "pending");

    // Non-staff never see the pending rows above.
    const memberMaterials = await ctx.t.run((c) =>
      listMaterialsForViewer(c, { organizationId: org, viewerIsStaff: false }),
    );
    expect(memberMaterials.map((row) => row._id)).not.toContain(
      pendingMaterial,
    );
    const memberEventTypes = await ctx.t.run((c) =>
      listEventTypesForViewer(c, { organizationId: org, viewerIsStaff: false }),
    );
    expect(memberEventTypes).toEqual([]);
  }, 30_000);

  test("event types: non-staff merge keeps creation order across public and unlisted buckets", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Visible Events Order");
    const ids = await ctx.t.run(async (c) => {
      const base = {
        organizationId: org,
        description: "ordered",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 10,
        status: "active" as const,
      };
      const publicClean = await c.db.insert("eventTypes", {
        ...base,
        name: "Public Clean",
        slug: "order-public-clean",
        visibility: "public",
        moderationStatus: "clean",
      });
      const unlistedClean = await c.db.insert("eventTypes", {
        ...base,
        name: "Unlisted Clean",
        slug: "order-unlisted-clean",
        visibility: "unlisted",
        moderationStatus: "clean",
      });
      await c.db.insert("eventTypes", {
        ...base,
        name: "Public Pending",
        slug: "order-public-pending",
        visibility: "public",
        moderationStatus: "pending",
      });
      const unlistedCleanLater = await c.db.insert("eventTypes", {
        ...base,
        name: "Unlisted Clean Later",
        slug: "order-unlisted-clean-later",
        visibility: "unlisted",
        moderationStatus: "clean",
      });
      return [publicClean, unlistedClean, unlistedCleanLater];
    });

    const nonStaff = await ctx.t.run((c) =>
      listEventTypesForViewer(c, { organizationId: org, viewerIsStaff: false }),
    );
    expect(nonStaff.map((row) => row._id)).toEqual(ids);
  }, 30_000);
});
