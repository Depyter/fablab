import { describe, expect, test } from "vitest";
import type { Id } from "../convex/_generated/dataModel";
import {
  listMaterialsForViewer,
  listMaterialsForViewerPage,
} from "../convex/catalog/service/materials";
import {
  listResources,
  listResourcesPage,
} from "../convex/catalog/service/resources";
import {
  listEventTypesForViewer,
  listEventTypesForViewerPage,
} from "../convex/events/service/eventTypes";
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

async function collectAllPages<T>(
  fetchPage: (cursor?: string) => Promise<{
    items: T[];
    truncated: boolean;
    hasMore: boolean;
    nextCursor?: string;
  }>,
): Promise<{ items: T[]; pageCount: number }> {
  const items: T[] = [];
  let cursor: string | undefined;
  let pageCount = 0;
  while (true) {
    const page = await fetchPage(cursor);
    pageCount += 1;
    items.push(...page.items);
    expect(page.hasMore).toBe(page.truncated);
    if (!page.hasMore) {
      expect(page.nextCursor).toBeUndefined();
      break;
    }
    expect(typeof page.nextCursor).toBe("string");
    cursor = page.nextCursor;
  }
  return { items, pageCount };
}

describe("visible catalog & event-type list pagination and isolation", () => {
  test("materials: indexed clean lookup never starves behind pending/flagged rows and reports honest truncation", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Visible Materials Indexed");

    const seeded = await ctx.t.run(async (c) => {
      const pendingIds: Array<Id<"catalogMaterials">> = [];
      for (let i = 0; i < 40; i += 1) {
        pendingIds.push(
          await c.db.insert("catalogMaterials", {
            organizationId: org,
            name: `Hidden Material ${i}`,
            category: i % 2 === 0 ? "Acrylic" : "Filament",
            unit: "sheet",
            currentStockMilli: 0,
            moderationStatus: i % 3 === 0 ? "flagged" : "pending",
          }),
        );
      }
      const cleanIds: Array<Id<"catalogMaterials">> = [];
      for (let i = 0; i < 5; i += 1) {
        cleanIds.push(
          await c.db.insert("catalogMaterials", {
            organizationId: org,
            name: `Clean Material ${i}`,
            category: i < 2 ? "Acrylic" : "Wood",
            unit: "sheet",
            currentStockMilli: 1000,
            moderationStatus: "clean",
          }),
        );
      }
      return { pendingIds, cleanIds };
    });

    // Non-staff sees only clean rows, never hidden rows or moderation metadata.
    const nonStaffAll = await ctx.t.run((c) =>
      listMaterialsForViewer(c, { organizationId: org, viewerIsStaff: false }),
    );
    expect(nonStaffAll.map((row) => row._id)).toEqual(seeded.cleanIds);
    expect(nonStaffAll[0]).not.toHaveProperty("moderationStatus");

    // Honest +1 look-ahead for non-staff: exact cap => truncated: false; cap-1 => truncated: true.
    const nonStaffExact = await ctx.t.run((c) =>
      listMaterialsForViewerPage(c, {
        organizationId: org,
        viewerIsStaff: false,
        limit: 5,
      }),
    );
    expect(nonStaffExact.items).toHaveLength(5);
    expect(nonStaffExact.truncated).toBe(false);
    expect(nonStaffExact.nextCursor).toBeUndefined();

    const nonStaffCut = await ctx.t.run((c) =>
      listMaterialsForViewerPage(c, {
        organizationId: org,
        viewerIsStaff: false,
        limit: 4,
      }),
    );
    expect(nonStaffCut.items).toHaveLength(4);
    expect(nonStaffCut.truncated).toBe(true);
    expect(nonStaffCut.nextCursor).toBeDefined();

    // Multi-page traversal across categories yields disjoint, complete results.
    const nonStaffPaged = await collectAllPages((cursor) =>
      ctx.t.run((c) =>
        listMaterialsForViewerPage(c, {
          organizationId: org,
          viewerIsStaff: false,
          limit: 2,
          cursor,
        }),
      ),
    );
    expect(nonStaffPaged.pageCount).toBe(3);
    expect(nonStaffPaged.items.map((row) => row._id)).toEqual(seeded.cleanIds);

    // Staff sees all 45 rows (pending + flagged + clean) with honest truncation.
    const staffExact = await ctx.t.run((c) =>
      listMaterialsForViewerPage(c, {
        organizationId: org,
        viewerIsStaff: true,
        limit: 45,
      }),
    );
    expect(staffExact.items).toHaveLength(45);
    expect(staffExact.truncated).toBe(false);
    expect(staffExact.items.some((r) => r.moderationStatus === "pending")).toBe(
      true,
    );

    const staffCut = await ctx.t.run((c) =>
      listMaterialsForViewerPage(c, {
        organizationId: org,
        viewerIsStaff: true,
        limit: 10,
      }),
    );
    expect(staffCut.items).toHaveLength(10);
    expect(staffCut.truncated).toBe(true);
    expect(staffCut.nextCursor).toBeDefined();

    const staffPaged = await collectAllPages((cursor) =>
      ctx.t.run((c) =>
        listMaterialsForViewerPage(c, {
          organizationId: org,
          viewerIsStaff: true,
          limit: 15,
          cursor,
        }),
      ),
    );
    expect(staffPaged.pageCount).toBe(3);
    expect(staffPaged.items).toHaveLength(45);
    expect(new Set(staffPaged.items.map((row) => row._id)).size).toBe(45);
  });

  test("resources: indexed clean lookup never starves behind pending/flagged rows and reports honest truncation", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Visible Resources Indexed");

    const seeded = await ctx.t.run(async (c) => {
      for (let i = 0; i < 40; i += 1) {
        await c.db.insert("catalogResources", {
          organizationId: org,
          name: `Hidden Resource ${i}`,
          category: "Fabrication",
          type: "Machine",
          description: `Hidden resource ${i}`,
          status: i % 2 === 0 ? "available" : "maintenance",
          quantityTotal: 1,
          imageFileIds: [],
          moderationStatus: i % 4 === 0 ? "failed" : "pending",
        });
      }
      const cleanAvailable: Array<Id<"catalogResources">> = [];
      const cleanUnavailable: Array<Id<"catalogResources">> = [];
      for (let i = 0; i < 3; i += 1) {
        cleanAvailable.push(
          await c.db.insert("catalogResources", {
            organizationId: org,
            name: `Clean Avail ${i}`,
            category: "Fabrication",
            type: "Machine",
            description: "Clean",
            status: "available",
            quantityTotal: 1,
            imageFileIds: [],
            moderationStatus: "clean",
          }),
        );
      }
      for (let i = 0; i < 2; i += 1) {
        cleanUnavailable.push(
          await c.db.insert("catalogResources", {
            organizationId: org,
            name: `Clean Unavail ${i}`,
            category: "Fabrication",
            type: "Machine",
            description: "Clean",
            status: "unavailable",
            quantityTotal: 1,
            imageFileIds: [],
            moderationStatus: "clean",
          }),
        );
      }
      return { cleanOrdered: [...cleanAvailable, ...cleanUnavailable] };
    });

    // Non-staff sees only clean rows, never leaks pending/failed rows.
    const nonStaffAll = await ctx.t.run((c) =>
      listResources(c, { organizationId: org, viewerIsStaff: false }),
    );
    expect(nonStaffAll.map((row) => row._id)).toEqual(seeded.cleanOrdered);
    expect(nonStaffAll[0]).not.toHaveProperty("moderationStatus");

    // Exact cap vs cap+1 look-ahead for non-staff and staff.
    const nonStaffExact = await ctx.t.run((c) =>
      listResourcesPage(c, {
        organizationId: org,
        viewerIsStaff: false,
        limit: 5,
      }),
    );
    expect(nonStaffExact.items).toHaveLength(5);
    expect(nonStaffExact.truncated).toBe(false);

    const nonStaffPaged = await collectAllPages((cursor) =>
      ctx.t.run((c) =>
        listResourcesPage(c, {
          organizationId: org,
          viewerIsStaff: false,
          limit: 2,
          cursor,
        }),
      ),
    );
    expect(nonStaffPaged.pageCount).toBe(3);
    expect(nonStaffPaged.items.map((row) => row._id)).toEqual(
      seeded.cleanOrdered,
    );

    const staffExact = await ctx.t.run((c) =>
      listResourcesPage(c, {
        organizationId: org,
        viewerIsStaff: true,
        limit: 45,
      }),
    );
    expect(staffExact.items).toHaveLength(45);
    expect(staffExact.truncated).toBe(false);

    const staffPaged = await collectAllPages((cursor) =>
      ctx.t.run((c) =>
        listResourcesPage(c, {
          organizationId: org,
          viewerIsStaff: true,
          limit: 12,
          cursor,
        }),
      ),
    );
    expect(staffPaged.pageCount).toBe(4);
    expect(staffPaged.items).toHaveLength(45);
    expect(new Set(staffPaged.items.map((row) => row._id)).size).toBe(45);
  });

  test("event types: public+unlisted merge order, non-staff isolation, and honest truncation for both tiers", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Visible Events Indexed");

    const seeded = await ctx.t.run(async (c) => {
      const base = {
        organizationId: org,
        description: "ordered",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 10,
        status: "active" as const,
      };
      // Seed many hidden/private rows before and between visible ones.
      for (let i = 0; i < 30; i += 1) {
        await c.db.insert("eventTypes", {
          ...base,
          name: `Hidden Event ${i}`,
          slug: `hidden-event-${i}`,
          visibility: i % 3 === 0 ? "private" : "public",
          moderationStatus: i % 3 === 0 ? "clean" : "pending",
        });
      }
      const visibleOrdered: Array<Id<"eventTypes">> = [];
      const pub1 = await c.db.insert("eventTypes", {
        ...base,
        name: "Public Clean 1",
        slug: "order-public-1",
        visibility: "public",
        moderationStatus: "clean",
      });
      visibleOrdered.push(pub1);
      const unl1 = await c.db.insert("eventTypes", {
        ...base,
        name: "Unlisted Clean 1",
        slug: "order-unlisted-1",
        visibility: "unlisted",
        moderationStatus: "clean",
      });
      visibleOrdered.push(unl1);
      await c.db.insert("eventTypes", {
        ...base,
        name: "Public Pending Mid",
        slug: "order-public-pending-mid",
        visibility: "public",
        moderationStatus: "pending",
      });
      const unl2 = await c.db.insert("eventTypes", {
        ...base,
        name: "Unlisted Clean 2",
        slug: "order-unlisted-2",
        visibility: "unlisted",
        moderationStatus: "clean",
      });
      visibleOrdered.push(unl2);
      const pub2 = await c.db.insert("eventTypes", {
        ...base,
        name: "Public Clean 2",
        slug: "order-public-2",
        visibility: "public",
        moderationStatus: "clean",
      });
      visibleOrdered.push(pub2);
      const pub3 = await c.db.insert("eventTypes", {
        ...base,
        name: "Public Clean 3",
        slug: "order-public-3",
        visibility: "public",
        moderationStatus: "clean",
      });
      visibleOrdered.push(pub3);
      return { visibleOrdered, totalActive: 36 };
    });

    // Non-staff gets exact creation order across public + unlisted buckets.
    const nonStaffAll = await ctx.t.run((c) =>
      listEventTypesForViewer(c, { organizationId: org, viewerIsStaff: false }),
    );
    expect(nonStaffAll.map((row) => row._id)).toEqual(seeded.visibleOrdered);
    expect(nonStaffAll[0]).not.toHaveProperty("moderationStatus");

    // Exact cap => truncated: false; cap-1 => truncated: true.
    const nonStaffExact = await ctx.t.run((c) =>
      listEventTypesForViewerPage(c, {
        organizationId: org,
        viewerIsStaff: false,
        limit: 5,
      }),
    );
    expect(nonStaffExact.items.map((r) => r._id)).toEqual(
      seeded.visibleOrdered,
    );
    expect(nonStaffExact.truncated).toBe(false);

    const nonStaffCut = await ctx.t.run((c) =>
      listEventTypesForViewerPage(c, {
        organizationId: org,
        viewerIsStaff: false,
        limit: 4,
      }),
    );
    expect(nonStaffCut.items.map((r) => r._id)).toEqual(
      seeded.visibleOrdered.slice(0, 4),
    );
    expect(nonStaffCut.truncated).toBe(true);
    expect(nonStaffCut.nextCursor).toBeDefined();

    // Multi-page cursor traversal preserves exact public+unlisted merge order.
    const nonStaffPaged = await collectAllPages((cursor) =>
      ctx.t.run((c) =>
        listEventTypesForViewerPage(c, {
          organizationId: org,
          viewerIsStaff: false,
          limit: 2,
          cursor,
        }),
      ),
    );
    expect(nonStaffPaged.pageCount).toBe(3);
    expect(nonStaffPaged.items.map((r) => r._id)).toEqual(
      seeded.visibleOrdered,
    );

    // Staff sees private + pending + clean with honest truncation and pagination.
    const staffExact = await ctx.t.run((c) =>
      listEventTypesForViewerPage(c, {
        organizationId: org,
        viewerIsStaff: true,
        limit: seeded.totalActive,
      }),
    );
    expect(staffExact.items).toHaveLength(seeded.totalActive);
    expect(staffExact.truncated).toBe(false);
    expect(staffExact.items.some((r) => r.visibility === "private")).toBe(true);
    expect(staffExact.items.some((r) => r.moderationStatus === "pending")).toBe(
      true,
    );

    const staffPaged = await collectAllPages((cursor) =>
      ctx.t.run((c) =>
        listEventTypesForViewerPage(c, {
          organizationId: org,
          viewerIsStaff: true,
          limit: 10,
          cursor,
        }),
      ),
    );
    expect(staffPaged.pageCount).toBe(4);
    expect(staffPaged.items).toHaveLength(seeded.totalActive);
    expect(new Set(staffPaged.items.map((r) => r._id)).size).toBe(
      seeded.totalActive,
    );
  });

  test("default 500-row cap reports truncated=false at 500 and truncated=true at 501 across materials, resources, and event types", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Default Cap 500 Lab");

    await ctx.t.run(async (c) => {
      for (let i = 0; i < 500; i += 1) {
        await c.db.insert("catalogMaterials", {
          organizationId: org,
          name: `Cap Material ${i}`,
          category: "Filament",
          unit: "g",
          currentStockMilli: 1000,
          moderationStatus: "clean",
        });
        await c.db.insert("catalogResources", {
          organizationId: org,
          name: `Cap Resource ${i}`,
          category: "Fabrication",
          type: "Machine",
          description: "cap fixture",
          status: "available",
          quantityTotal: 1,
          imageFileIds: [],
          moderationStatus: "clean",
        });
        await c.db.insert("eventTypes", {
          organizationId: org,
          name: `Cap Event ${i}`,
          slug: `cap-event-${i}`,
          description: "cap fixture",
          timeZone: "Asia/Manila",
          durationMinutes: 60,
          capacity: 10,
          visibility: i % 2 === 0 ? "public" : "unlisted",
          status: "active",
          moderationStatus: "clean",
        });
      }
    });

    // Exactly 500 rows with default limit (omitted): truncated === false.
    const at500 = await ctx.t.run(async (c) => ({
      materialsNonStaff: await listMaterialsForViewerPage(c, {
        organizationId: org,
        viewerIsStaff: false,
      }),
      materialsStaff: await listMaterialsForViewerPage(c, {
        organizationId: org,
        viewerIsStaff: true,
      }),
      resourcesNonStaff: await listResourcesPage(c, {
        organizationId: org,
        viewerIsStaff: false,
      }),
      resourcesStaff: await listResourcesPage(c, {
        organizationId: org,
        viewerIsStaff: true,
      }),
      eventTypesNonStaff: await listEventTypesForViewerPage(c, {
        organizationId: org,
        viewerIsStaff: false,
      }),
      eventTypesStaff: await listEventTypesForViewerPage(c, {
        organizationId: org,
        viewerIsStaff: true,
      }),
    }));
    for (const page of Object.values(at500)) {
      expect(page.items).toHaveLength(500);
      expect(page.truncated).toBe(false);
      expect(page.hasMore).toBe(false);
      expect(page.nextCursor).toBeUndefined();
    }

    // Insert 501st row for each entity -> default cap flips to truncated === true.
    const extraIds = await ctx.t.run(async (c) => {
      const materialId = await c.db.insert("catalogMaterials", {
        organizationId: org,
        name: "Cap Material 500",
        category: "Filament",
        unit: "g",
        currentStockMilli: 1000,
        moderationStatus: "clean",
      });
      const resourceId = await c.db.insert("catalogResources", {
        organizationId: org,
        name: "Cap Resource 500",
        category: "Fabrication",
        type: "Machine",
        description: "cap fixture",
        status: "available",
        quantityTotal: 1,
        imageFileIds: [],
        moderationStatus: "clean",
      });
      const eventTypeId = await c.db.insert("eventTypes", {
        organizationId: org,
        name: "Cap Event 500",
        slug: "cap-event-500",
        description: "cap fixture",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 10,
        visibility: "public",
        status: "active",
        moderationStatus: "clean",
      });
      return { materialId, resourceId, eventTypeId };
    });

    const at501 = await ctx.t.run(async (c) => {
      const mat1 = await listMaterialsForViewerPage(c, {
        organizationId: org,
        viewerIsStaff: false,
      });
      const mat2 = mat1.nextCursor
        ? await listMaterialsForViewerPage(c, {
            organizationId: org,
            viewerIsStaff: false,
            cursor: mat1.nextCursor,
          })
        : null;
      const res1 = await listResourcesPage(c, {
        organizationId: org,
        viewerIsStaff: false,
      });
      const res2 = res1.nextCursor
        ? await listResourcesPage(c, {
            organizationId: org,
            viewerIsStaff: false,
            cursor: res1.nextCursor,
          })
        : null;
      const evt1 = await listEventTypesForViewerPage(c, {
        organizationId: org,
        viewerIsStaff: false,
      });
      const evt2 = evt1.nextCursor
        ? await listEventTypesForViewerPage(c, {
            organizationId: org,
            viewerIsStaff: false,
            cursor: evt1.nextCursor,
          })
        : null;
      return { mat1, mat2, res1, res2, evt1, evt2 };
    });

    expect(at501.mat1.items).toHaveLength(500);
    expect(at501.mat1.truncated).toBe(true);
    expect(at501.mat1.hasMore).toBe(true);
    expect(at501.mat2?.items.map((r) => r._id)).toEqual([extraIds.materialId]);
    expect(at501.mat2?.truncated).toBe(false);

    expect(at501.res1.items).toHaveLength(500);
    expect(at501.res1.truncated).toBe(true);
    expect(at501.res1.hasMore).toBe(true);
    expect(at501.res2?.items.map((r) => r._id)).toEqual([extraIds.resourceId]);
    expect(at501.res2?.truncated).toBe(false);

    expect(at501.evt1.items).toHaveLength(500);
    expect(at501.evt1.truncated).toBe(true);
    expect(at501.evt1.hasMore).toBe(true);
    expect(at501.evt2?.items.map((r) => r._id)).toEqual([extraIds.eventTypeId]);
    expect(at501.evt2?.truncated).toBe(false);
  }, 30_000);
});
