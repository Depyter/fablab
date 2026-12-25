import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { getMaterialById } from "../convex/catalog/service/materials";
import {
  getPriceBookById,
  listPriceBookRows,
} from "../convex/catalog/service/priceBooks";
import { getResourceById } from "../convex/catalog/service/resources";
import { summarizeFeedbackForOrg } from "../convex/events/service/feedback";
import {
  getMembershipForOrgUser,
  isActiveOrgMembership,
  listOrgMemberProfileIds,
} from "../convex/identity/service/memberships";
import {
  getOrganizationById,
  isOrganizationActive,
} from "../convex/identity/service/organizations";
import { resolveTemplate } from "../convex/notify/service/templates";
import { DEFAULT_NOTIFICATION_TEMPLATES } from "../convex/notify/templateData";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

function compareIds(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

async function insertOrg(
  t: Ctx["t"],
  name: string,
  status: "active" | "archived" = "active",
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
      status,
    }),
  );
}

async function insertFeedbackFixture(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    participantProfileId: Id<"userProfile">;
    slug: string;
    ratings: number[];
  },
): Promise<Array<Id<"eventFeedback">>> {
  return await t.run(async (c) => {
    const startsAt = 1_700_000_000_000;
    const eventTypeId = await c.db.insert("eventTypes", {
      organizationId: args.organizationId,
      name: "Contract Feedback Event",
      slug: args.slug,
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 10,
      visibility: "public",
      status: "active",
    });
    const eventSeriesId = await c.db.insert("eventSeries", {
      organizationId: args.organizationId,
      eventTypeId,
      firstStartTime: startsAt,
      firstEndTime: startsAt + 3_600_000,
      status: "active",
    });
    const occurrenceId = await c.db.insert("occurrences", {
      organizationId: args.organizationId,
      eventSeriesId,
      eventTypeId,
      startsAt,
      endsAt: startsAt + 3_600_000,
      capacity: 10,
      registeredCount: args.ratings.length,
      status: "completed",
      resourceIds: [],
      materialIds: [],
    });
    const registrationId = await c.db.insert("registrations", {
      organizationId: args.organizationId,
      occurrenceId,
      eventTypeId,
      participantProfileId: args.participantProfileId,
      status: "attended",
    });
    const ids: Array<Id<"eventFeedback">> = [];
    for (const rating of args.ratings) {
      ids.push(
        await c.db.insert("eventFeedback", {
          organizationId: args.organizationId,
          occurrenceId,
          registrationId,
          participantProfileId: args.participantProfileId,
          rating,
          comment: `rating ${rating}`,
        }),
      );
    }
    return ids;
  });
}

describe("service contract review (P3)", () => {
  test("summarizeFeedbackForOrg validates bounds, handles empty orgs, and reports truncation", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Contract Feedback Org");
    const otherOrg = await insertOrg(ctx.t, "Contract Feedback Other");
    await insertFeedbackFixture(ctx.t, {
      organizationId: org,
      participantProfileId: ctx.harleyId,
      slug: "contract-feedback",
      ratings: [5, 4, 3],
    });
    await insertFeedbackFixture(ctx.t, {
      organizationId: otherOrg,
      participantProfileId: ctx.makerId,
      slug: "contract-feedback-other",
      ratings: [1],
    });

    const emptyOrg = await insertOrg(ctx.t, "Contract Feedback Empty");
    const empty = await ctx.t.run((c) =>
      summarizeFeedbackForOrg(c, { organizationId: emptyOrg, maxRows: 10 }),
    );
    expect(empty).toEqual({ count: 0, averageRating: null, truncated: false });

    const full = await ctx.t.run((c) =>
      summarizeFeedbackForOrg(c, { organizationId: org, maxRows: 2000 }),
    );
    expect(full).toEqual({ count: 3, averageRating: 4, truncated: false });

    const exact = await ctx.t.run((c) =>
      summarizeFeedbackForOrg(c, { organizationId: org, maxRows: 3 }),
    );
    expect(exact).toEqual({ count: 3, averageRating: 4, truncated: false });

    const truncated = await ctx.t.run((c) =>
      summarizeFeedbackForOrg(c, { organizationId: org, maxRows: 2 }),
    );
    expect(truncated.count).toBe(2);
    expect(truncated.truncated).toBe(true);
    // Sample order is index-defined; any two of [5, 4, 3] average one of these.
    expect([3.5, 4, 4.5]).toContain(truncated.averageRating);

    const other = await ctx.t.run((c) =>
      summarizeFeedbackForOrg(c, { organizationId: otherOrg, maxRows: 5 }),
    );
    expect(other).toEqual({ count: 1, averageRating: 1, truncated: false });

    for (const bad of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      await expect(
        ctx.t.run((c) =>
          summarizeFeedbackForOrg(c, { organizationId: org, maxRows: bad }),
        ),
      ).rejects.toThrow(/maxRows must be a positive integer/);
    }
    await expect(
      ctx.t.run((c) =>
        summarizeFeedbackForOrg(c, { organizationId: org, maxRows: 2001 }),
      ),
    ).rejects.toThrow(/maxRows must be at most 2000/);
  });

  test("resolveTemplate returns a defensive copy of built-in defaults", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Contract Template Org");
    const defaultTemplate = DEFAULT_NOTIFICATION_TEMPLATES["booking.created"];
    if (!defaultTemplate) throw new Error("default template missing");

    const first = await ctx.t.run((c) =>
      resolveTemplate(c, org, "booking.created", "email"),
    );
    expect(first).toEqual(defaultTemplate);
    expect(first).not.toBe(defaultTemplate);

    first.subjectTemplate = "MUTATED SUBJECT";
    first.bodyTemplate = "MUTATED BODY";
    expect(defaultTemplate.subjectTemplate).not.toBe("MUTATED SUBJECT");
    expect(defaultTemplate.bodyTemplate).not.toBe("MUTATED BODY");

    const second = await ctx.t.run((c) =>
      resolveTemplate(c, org, "booking.created", "email"),
    );
    expect(second).toEqual(defaultTemplate);
    expect(second).not.toBe(first);
    expect(second.subjectTemplate).toBe(defaultTemplate.subjectTemplate);
  });

  test("identity source helpers: raw org/membership reads and active-only member profile ids", async () => {
    const ctx = await setupUsers();
    const activeOrg = await insertOrg(ctx.t, "Contract Identity Active");
    const otherOrg = await insertOrg(ctx.t, "Contract Identity Other");
    const archivedOrg = await insertOrg(
      ctx.t,
      "Contract Identity Archived",
      "archived",
    );

    const { ghostProfileId, suspendedProfileId, missingOrgId } =
      await ctx.t.run(async (c) => {
        const ghostId = await c.db.insert("userProfile", {
          userId: "contract-ghost-profile",
          name: "Ghost Profile",
          email: "ghost@example.test",
          privileges: [],
          accountStatus: "active",
        });
        const suspendedId = await c.db.insert("userProfile", {
          userId: "contract-suspended-profile",
          name: "Suspended Profile",
          email: "suspended@example.test",
          privileges: [],
          accountStatus: "suspended",
        });
        await c.db.insert("memberships", {
          organizationId: activeOrg,
          userProfileId: ctx.harleyId,
          role: "staff",
          status: "active",
        });
        await c.db.insert("memberships", {
          organizationId: activeOrg,
          userProfileId: ctx.aeraId,
          role: "member",
          status: "suspended",
        });
        await c.db.insert("memberships", {
          organizationId: otherOrg,
          userProfileId: ctx.makerId,
          role: "owner",
          status: "active",
        });
        await c.db.insert("memberships", {
          organizationId: activeOrg,
          userProfileId: ghostId,
          role: "member",
          status: "active",
        });
        // Duplicate active membership rows dedupe to one profile id.
        await c.db.insert("memberships", {
          organizationId: activeOrg,
          userProfileId: suspendedId,
          role: "member",
          status: "active",
        });
        await c.db.insert("memberships", {
          organizationId: activeOrg,
          userProfileId: suspendedId,
          role: "member",
          status: "active",
        });
        await c.db.insert("memberships", {
          organizationId: archivedOrg,
          userProfileId: ctx.aeraId,
          role: "admin",
          status: "active",
        });
        await c.db.delete("userProfile", ghostId);

        const deletedOrgId = await c.db.insert("organizations", {
          name: "Contract Identity Deleted",
          slug: "contract-identity-deleted",
          timeZone: "Asia/Manila",
          currency: "PHP",
          status: "active",
        });
        await c.db.delete("organizations", deletedOrgId);
        return {
          ghostProfileId: ghostId,
          suspendedProfileId: suspendedId,
          missingOrgId: deletedOrgId,
        };
      });

    const results = await ctx.t.run(async (c) => {
      const activeDoc = await getOrganizationById(c, activeOrg);
      const archivedDoc = await getOrganizationById(c, archivedOrg);
      const missingDoc = await getOrganizationById(c, missingOrgId);
      const harleyMembership = await getMembershipForOrgUser(
        c,
        activeOrg,
        ctx.harleyId,
      );
      const suspendedMembership = await getMembershipForOrgUser(
        c,
        activeOrg,
        ctx.aeraId,
      );
      const crossOrgMembership = await getMembershipForOrgUser(
        c,
        otherOrg,
        ctx.aeraId,
      );
      const noMembership = await getMembershipForOrgUser(
        c,
        activeOrg,
        ctx.makerId,
      );
      const activeMemberIds = await listOrgMemberProfileIds(c, activeOrg);
      const archivedMemberIds = await listOrgMemberProfileIds(c, archivedOrg);
      return {
        activeDoc,
        archivedDoc,
        missingDoc,
        harleyMembership,
        suspendedMembership,
        crossOrgMembership,
        noMembership,
        activeMemberIds,
        archivedMemberIds,
      };
    });

    expect(results.activeDoc?._id).toBe(activeOrg);
    expect(isOrganizationActive(results.activeDoc)).toBe(true);
    // Raw lookup returns archived orgs; callers must check isOrganizationActive.
    expect(results.archivedDoc?._id).toBe(archivedOrg);
    expect(results.archivedDoc?.status).toBe("archived");
    expect(isOrganizationActive(results.archivedDoc)).toBe(false);
    expect(results.missingDoc).toBeNull();
    expect(isOrganizationActive(results.missingDoc)).toBe(false);

    expect(results.harleyMembership).toMatchObject({
      organizationId: activeOrg,
      userProfileId: ctx.harleyId,
      role: "staff",
      status: "active",
    });
    expect(isActiveOrgMembership(results.harleyMembership)).toBe(true);
    // Raw lookup returns suspended memberships; isActiveOrgMembership gates.
    expect(results.suspendedMembership).toMatchObject({
      role: "member",
      status: "suspended",
    });
    expect(isActiveOrgMembership(results.suspendedMembership)).toBe(false);
    expect(results.crossOrgMembership).toBeNull();
    expect(results.noMembership).toBeNull();
    expect(isActiveOrgMembership(null)).toBe(false);

    // Active memberships only, deduped, sorted by profile id; profile
    // existence/suspension is not filtered here (callers load profiles).
    const expectedIds = [ghostProfileId, ctx.harleyId, suspendedProfileId].sort(
      compareIds,
    );
    expect(results.activeMemberIds).toEqual(expectedIds);
    // Archived org caveat: helper scans memberships only, without org status.
    expect(results.archivedMemberIds).toEqual([ctx.aeraId]);
  });

  test("catalog source helpers scope by organization/book and fail closed above 500 rows", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx.t, "Contract Catalog A");
    const orgB = await insertOrg(ctx.t, "Contract Catalog B");

    const fixture = await ctx.t.run(async (c) => {
      const resourceA = await c.db.insert("catalogResources", {
        organizationId: orgA,
        name: "Resource A",
        category: "room",
        type: "space",
        description: "x",
        status: "available",
        quantityTotal: 1,
        imageFileIds: [],
      });
      const resourceB = await c.db.insert("catalogResources", {
        organizationId: orgB,
        name: "Resource B",
        category: "room",
        type: "space",
        description: "x",
        status: "available",
        quantityTotal: 1,
        imageFileIds: [],
      });
      const resourceDeleted = await c.db.insert("catalogResources", {
        organizationId: orgA,
        name: "Resource Deleted",
        category: "room",
        type: "space",
        description: "x",
        status: "available",
        quantityTotal: 1,
        imageFileIds: [],
      });
      await c.db.delete("catalogResources", resourceDeleted);

      const materialA = await c.db.insert("catalogMaterials", {
        organizationId: orgA,
        name: "Material A",
        category: "Filament",
        unit: "g",
        currentStockMilli: 1000,
      });
      const materialB = await c.db.insert("catalogMaterials", {
        organizationId: orgB,
        name: "Material B",
        category: "Filament",
        unit: "g",
        currentStockMilli: 1000,
      });
      const materialDeleted = await c.db.insert("catalogMaterials", {
        organizationId: orgA,
        name: "Material Deleted",
        category: "Filament",
        unit: "g",
        currentStockMilli: 1000,
      });
      await c.db.delete("catalogMaterials", materialDeleted);

      const bookA = await c.db.insert("priceBooks", {
        organizationId: orgA,
        name: "Book A",
        currency: "PHP",
        version: 1,
        status: "active",
      });
      const bookB = await c.db.insert("priceBooks", {
        organizationId: orgB,
        name: "Book B",
        currency: "PHP",
        version: 1,
        status: "active",
      });
      const bookDeleted = await c.db.insert("priceBooks", {
        organizationId: orgA,
        name: "Book Deleted",
        currency: "PHP",
        version: 1,
        status: "active",
      });
      await c.db.delete("priceBooks", bookDeleted);

      const itemA1 = await c.db.insert("priceItems", {
        priceBookId: bookA,
        itemId: "ticket",
        kind: "flat",
        amountCents: 1000,
      });
      const itemA2 = await c.db.insert("priceItems", {
        priceBookId: bookA,
        itemId: "ticket",
        variantName: "Student",
        kind: "flat",
        amountCents: 800,
      });
      await c.db.insert("priceItems", {
        priceBookId: bookB,
        itemId: "other",
        kind: "flat",
        amountCents: 500,
      });

      return {
        resourceA,
        resourceB,
        resourceDeleted,
        materialA,
        materialB,
        materialDeleted,
        bookA,
        bookB,
        bookDeleted,
        itemA1,
        itemA2,
      };
    });

    const results = await ctx.t.run(async (c) => ({
      resourceSame: await getResourceById(c, {
        organizationId: orgA,
        resourceId: fixture.resourceA,
      }),
      resourceCross: await getResourceById(c, {
        organizationId: orgB,
        resourceId: fixture.resourceA,
      }),
      resourceOtherOrg: await getResourceById(c, {
        organizationId: orgA,
        resourceId: fixture.resourceB,
      }),
      resourceMissing: await getResourceById(c, {
        organizationId: orgA,
        resourceId: fixture.resourceDeleted,
      }),
      materialSame: await getMaterialById(c, {
        organizationId: orgA,
        materialId: fixture.materialA,
      }),
      materialCross: await getMaterialById(c, {
        organizationId: orgB,
        materialId: fixture.materialA,
      }),
      materialOtherOrg: await getMaterialById(c, {
        organizationId: orgA,
        materialId: fixture.materialB,
      }),
      materialMissing: await getMaterialById(c, {
        organizationId: orgA,
        materialId: fixture.materialDeleted,
      }),
      bookSame: await getPriceBookById(c, {
        organizationId: orgA,
        priceBookId: fixture.bookA,
      }),
      bookCross: await getPriceBookById(c, {
        organizationId: orgB,
        priceBookId: fixture.bookA,
      }),
      bookOtherOrg: await getPriceBookById(c, {
        organizationId: orgA,
        priceBookId: fixture.bookB,
      }),
      bookMissing: await getPriceBookById(c, {
        organizationId: orgA,
        priceBookId: fixture.bookDeleted,
      }),
      rows: await listPriceBookRows(c, fixture.bookA),
    }));

    expect(results.resourceSame?._id).toBe(fixture.resourceA);
    expect(results.resourceCross).toBeNull();
    expect(results.resourceOtherOrg).toBeNull();
    expect(results.resourceMissing).toBeNull();
    expect(results.materialSame?._id).toBe(fixture.materialA);
    expect(results.materialCross).toBeNull();
    expect(results.materialOtherOrg).toBeNull();
    expect(results.materialMissing).toBeNull();
    expect(results.bookSame?._id).toBe(fixture.bookA);
    expect(results.bookCross).toBeNull();
    expect(results.bookOtherOrg).toBeNull();
    expect(results.bookMissing).toBeNull();
    expect(results.rows.map((row) => row._id)).toEqual([
      fixture.itemA1,
      fixture.itemA2,
    ]);
    expect(results.rows.every((row) => row.priceBookId === fixture.bookA)).toBe(
      true,
    );

    const overflowBookId = await ctx.t.run(async (c) => {
      const bookId = await c.db.insert("priceBooks", {
        organizationId: orgA,
        name: "Book Overflow",
        currency: "PHP",
        version: 1,
        status: "active",
      });
      for (let i = 0; i < 501; i += 1) {
        await c.db.insert("priceItems", {
          priceBookId: bookId,
          itemId: `item-${i}`,
          kind: "flat",
          amountCents: i,
        });
      }
      return bookId;
    });
    await expect(
      ctx.t.run((c) => listPriceBookRows(c, overflowBookId)),
    ).rejects.toThrow(/maximum of 500 price items/);
  });

  test("catalog thin handlers keep staff and platform-admin visibility while redacting members", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Contract Catalog Parity");

    const fixture = await ctx.t.run(async (c) => {
      const resourceHidden = await c.db.insert("catalogResources", {
        organizationId: org,
        name: "Hidden Resource",
        category: "room",
        type: "space",
        description: "x",
        status: "available",
        quantityTotal: 1,
        imageFileIds: [],
        moderationStatus: "pending",
      });
      const resourceVisible = await c.db.insert("catalogResources", {
        organizationId: org,
        name: "Visible Resource",
        category: "room",
        type: "space",
        description: "x",
        status: "available",
        quantityTotal: 1,
        imageFileIds: [],
        moderationStatus: "clean",
      });
      const materialHidden = await c.db.insert("catalogMaterials", {
        organizationId: org,
        name: "Hidden Material",
        category: "Filament",
        unit: "g",
        currentStockMilli: 1000,
        costPerUnitCents: 50,
        moderationStatus: "pending",
      });
      const materialVisible = await c.db.insert("catalogMaterials", {
        organizationId: org,
        name: "Visible Material",
        category: "Filament",
        unit: "g",
        currentStockMilli: 1000,
        costPerUnitCents: 50,
        moderationStatus: "clean",
      });
      await c.db.insert("memberships", {
        organizationId: org,
        userProfileId: ctx.aeraId,
        role: "member",
        status: "active",
      });
      await c.db.insert("memberships", {
        organizationId: org,
        userProfileId: ctx.harleyId,
        role: "member",
        status: "active",
      });
      await c.db.insert("memberships", {
        organizationId: org,
        userProfileId: ctx.makerId,
        role: "staff",
        status: "active",
      });
      await c.db.insert("userProfile", {
        userId: "contract-nonmember-platform-admin",
        name: "Nonmember Admin",
        email: "nonmember-admin@example.test",
        privileges: ["platform.admin"],
        platformAdmin: true,
        accountStatus: "active",
      });
      return {
        resourceHidden,
        resourceVisible,
        materialHidden,
        materialVisible,
      };
    });
    const tNonMemberAdmin = ctx.t.withIdentity({
      subject: "contract-nonmember-platform-admin",
      name: "Nonmember Admin",
    });

    const memberResources = await ctx.tHarley.query(
      api.catalog.resources.listResources,
      { organizationId: org },
    );
    expect(memberResources.map((row) => row._id)).toEqual([
      fixture.resourceVisible,
    ]);
    expect(memberResources[0]).not.toHaveProperty("moderationStatus");

    const staffResources = await ctx.tMaker.query(
      api.catalog.resources.listResources,
      { organizationId: org },
    );
    expect(staffResources.map((row) => row._id).sort()).toEqual(
      [fixture.resourceHidden, fixture.resourceVisible].sort(),
    );
    expect(
      staffResources.find((row) => row._id === fixture.resourceHidden)
        ?.moderationStatus,
    ).toBe("pending");

    const adminResources = await ctx.tAera.query(
      api.catalog.resources.listResources,
      { organizationId: org },
    );
    expect(adminResources.map((row) => row._id).sort()).toEqual(
      [fixture.resourceHidden, fixture.resourceVisible].sort(),
    );
    expect(
      adminResources.find((row) => row._id === fixture.resourceHidden)
        ?.moderationStatus,
    ).toBe("pending");

    await expect(
      ctx.tHarley.query(api.catalog.resources.getResource, {
        organizationId: org,
        resourceId: fixture.resourceHidden,
      }),
    ).rejects.toThrow(/not available/);
    const adminResource = await ctx.tAera.query(
      api.catalog.resources.getResource,
      { organizationId: org, resourceId: fixture.resourceHidden },
    );
    expect(adminResource.moderationStatus).toBe("pending");

    const memberMaterials = await ctx.tHarley.query(
      api.catalog.materials.listMaterials,
      { organizationId: org },
    );
    expect(memberMaterials.map((row) => row._id)).toEqual([
      fixture.materialVisible,
    ]);
    expect(memberMaterials[0]).not.toHaveProperty("currentStockMilli");
    expect(memberMaterials[0]).not.toHaveProperty("costPerUnitCents");

    const staffMaterials = await ctx.tMaker.query(
      api.catalog.materials.listMaterials,
      { organizationId: org },
    );
    expect(staffMaterials.map((row) => row._id).sort()).toEqual(
      [fixture.materialHidden, fixture.materialVisible].sort(),
    );
    expect(
      staffMaterials.find((row) => row._id === fixture.materialHidden),
    ).toMatchObject({ currentStockMilli: 1000 });

    const adminMaterials = await ctx.tAera.query(
      api.catalog.materials.listMaterials,
      { organizationId: org },
    );
    expect(adminMaterials.map((row) => row._id).sort()).toEqual(
      [fixture.materialHidden, fixture.materialVisible].sort(),
    );
    expect(
      adminMaterials.find((row) => row._id === fixture.materialHidden)
        ?.moderationStatus,
    ).toBe("pending");

    await expect(
      ctx.tHarley.query(api.catalog.materials.getMaterial, {
        organizationId: org,
        materialId: fixture.materialHidden,
      }),
    ).rejects.toThrow(/not available/);
    const adminMaterial = await ctx.tAera.query(
      api.catalog.materials.getMaterial,
      { organizationId: org, materialId: fixture.materialHidden },
    );
    expect(adminMaterial).toMatchObject({ currentStockMilli: 1000 });

    // Platform admins still need org membership (no cross-org bypass).
    await expect(
      tNonMemberAdmin.query(api.catalog.resources.listResources, {
        organizationId: org,
      }),
    ).rejects.toThrow(/Not a member of this organization/);
  });
});
