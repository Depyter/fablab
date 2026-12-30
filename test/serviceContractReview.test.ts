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
import {
  addMember,
  createExtraUser,
  insertEventType,
  insertOrg,
  insertPriceBook,
} from "./fixtures";
import { setupUsers, type TestActor, type TestConvex } from "./helper";

const compareIds = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const insertResource = (
  t: TestConvex,
  organizationId: Id<"organizations">,
  name: string,
  moderationStatus?: "pending" | "clean",
) =>
  t.run((c) =>
    c.db.insert("catalogResources", {
      organizationId,
      name,
      category: "room",
      type: "space",
      description: "x",
      status: "available",
      quantityTotal: 1,
      imageFileIds: [],
      ...(moderationStatus ? { moderationStatus } : {}),
    }),
  );

const insertMaterial = (
  t: TestConvex,
  organizationId: Id<"organizations">,
  name: string,
  extra: {
    costPerUnitCents?: number;
    moderationStatus?: "pending" | "clean";
  } = {},
) =>
  t.run((c) =>
    c.db.insert("catalogMaterials", {
      organizationId,
      name,
      category: "Filament",
      unit: "g",
      currentStockMilli: 1000,
      ...extra,
    }),
  );

async function insertFeedbackFixture(
  t: TestConvex,
  organizationId: Id<"organizations">,
  participantProfileId: Id<"userProfile">,
  slug: string,
  ratings: number[],
) {
  const startsAt = 1_700_000_000_000;
  const eventTypeId = await insertEventType(t, {
    organizationId,
    name: "Contract Feedback Event",
    slug,
    description: "x",
    capacity: 10,
    moderationStatus: "clean",
  });
  await t.run(async (c) => {
    const eventSeriesId = await c.db.insert("eventSeries", {
      organizationId,
      eventTypeId,
      firstStartTime: startsAt,
      firstEndTime: startsAt + 3_600_000,
      status: "active",
    });
    const occurrenceId = await c.db.insert("occurrences", {
      organizationId,
      eventSeriesId,
      eventTypeId,
      startsAt,
      endsAt: startsAt + 3_600_000,
      capacity: 10,
      registeredCount: ratings.length,
      status: "completed",
      resourceIds: [],
      materialIds: [],
    });
    const registrationId = await c.db.insert("registrations", {
      organizationId,
      occurrenceId,
      eventTypeId,
      participantProfileId,
      status: "attended",
    });
    for (const rating of ratings) {
      await c.db.insert("eventFeedback", {
        organizationId,
        occurrenceId,
        registrationId,
        participantProfileId,
        rating,
        comment: `rating ${rating}`,
      });
    }
  });
}

describe("service contract review (P3)", () => {
  test("summarizeFeedbackForOrg validates bounds, handles empty orgs, and reports truncation", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Contract Feedback Org");
    const otherOrg = await insertOrg(ctx.t, "Contract Feedback Other");
    const emptyOrg = await insertOrg(ctx.t, "Contract Feedback Empty");
    await insertFeedbackFixture(
      ctx.t,
      org,
      ctx.harleyId,
      "contract-feedback",
      [5, 4, 3],
    );
    await insertFeedbackFixture(
      ctx.t,
      otherOrg,
      ctx.makerId,
      "contract-feedback-other",
      [1],
    );

    const summarize = (organizationId: Id<"organizations">, maxRows: number) =>
      ctx.t.run((c) => summarizeFeedbackForOrg(c, { organizationId, maxRows }));

    expect(await summarize(emptyOrg, 10)).toEqual({
      count: 0,
      averageRating: null,
      truncated: false,
    });
    expect(await summarize(org, 2000)).toEqual({
      count: 3,
      averageRating: 4,
      truncated: false,
    });
    expect(await summarize(org, 3)).toEqual({
      count: 3,
      averageRating: 4,
      truncated: false,
    });

    const truncated = await summarize(org, 2);
    expect(truncated.count).toBe(2);
    expect(truncated.truncated).toBe(true);
    expect([3.5, 4, 4.5]).toContain(truncated.averageRating);
    expect(await summarize(otherOrg, 5)).toEqual({
      count: 1,
      averageRating: 1,
      truncated: false,
    });

    for (const bad of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      await expect(summarize(org, bad)).rejects.toThrow(
        /maxRows must be a positive integer/,
      );
    }
    await expect(summarize(org, 2001)).rejects.toThrow(
      /maxRows must be at most 2000/,
    );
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
    const archivedOrg = await insertOrg(ctx.t, "Contract Identity Archived");
    const missingOrgId = await insertOrg(ctx.t, "Contract Identity Deleted");

    const ghost = await createExtraUser(
      ctx,
      "contract-ghost-profile",
      "Ghost Profile",
      "ghost@example.test",
      { privileges: [] },
    );
    const suspended = await createExtraUser(
      ctx,
      "contract-suspended-profile",
      "Suspended Profile",
      "suspended@example.test",
      {
        privileges: [],
        accountStatus: "suspended",
      },
    );

    await addMember(ctx, activeOrg, ctx.harleyId, "staff");
    await addMember(ctx, otherOrg, ctx.makerId, "owner");
    await addMember(ctx, activeOrg, ghost.id);
    await addMember(ctx, activeOrg, suspended.id);
    await addMember(ctx, activeOrg, suspended.id);
    await addMember(ctx, archivedOrg, ctx.aeraId, "admin");
    await ctx.t.run(async (c) => {
      await c.db.patch("organizations", archivedOrg, { status: "archived" });
      await c.db.insert("memberships", {
        organizationId: activeOrg,
        userProfileId: ctx.aeraId,
        role: "member",
        status: "suspended",
      });
      await c.db.delete("userProfile", ghost.id);
      await c.db.delete("organizations", missingOrgId);
    });

    const identityResult = await ctx.t.run(async (c) => ({
      activeDoc: await getOrganizationById(c, activeOrg),
      archivedDoc: await getOrganizationById(c, archivedOrg),
      missingDoc: await getOrganizationById(c, missingOrgId),
      harleyM: await getMembershipForOrgUser(c, activeOrg, ctx.harleyId),
      suspendedM: await getMembershipForOrgUser(c, activeOrg, ctx.aeraId),
      crossM: await getMembershipForOrgUser(c, otherOrg, ctx.aeraId),
      noM: await getMembershipForOrgUser(c, activeOrg, ctx.makerId),
      activeMemberIds: await listOrgMemberProfileIds(c, activeOrg),
      archivedMemberIds: await listOrgMemberProfileIds(c, archivedOrg),
    }));

    expect(identityResult.activeDoc?._id).toBe(activeOrg);
    expect(isOrganizationActive(identityResult.activeDoc)).toBe(true);
    expect(identityResult.archivedDoc?._id).toBe(archivedOrg);
    expect(identityResult.archivedDoc?.status).toBe("archived");
    expect(isOrganizationActive(identityResult.archivedDoc)).toBe(false);
    expect(identityResult.missingDoc).toBeNull();
    expect(isOrganizationActive(identityResult.missingDoc)).toBe(false);

    expect(identityResult.harleyM).toMatchObject({
      organizationId: activeOrg,
      userProfileId: ctx.harleyId,
      role: "staff",
      status: "active",
    });
    expect(isActiveOrgMembership(identityResult.harleyM)).toBe(true);
    expect(identityResult.suspendedM).toMatchObject({
      role: "member",
      status: "suspended",
    });
    expect(isActiveOrgMembership(identityResult.suspendedM)).toBe(false);
    expect(identityResult.crossM).toBeNull();
    expect(identityResult.noM).toBeNull();
    expect(isActiveOrgMembership(null)).toBe(false);

    expect(identityResult.activeMemberIds).toEqual(
      [ghost.id, ctx.harleyId, suspended.id].sort(compareIds),
    );
    expect(identityResult.archivedMemberIds).toEqual([ctx.aeraId]);
  });

  test("catalog source helpers scope by organization/book and fail closed above 500 rows", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx.t, "Contract Catalog A");
    const orgB = await insertOrg(ctx.t, "Contract Catalog B");

    const resourceA = await insertResource(ctx.t, orgA, "Resource A");
    const resourceB = await insertResource(ctx.t, orgB, "Resource B");
    const resourceDeleted = await insertResource(
      ctx.t,
      orgA,
      "Resource Deleted",
    );
    const materialA = await insertMaterial(ctx.t, orgA, "Material A");
    const materialB = await insertMaterial(ctx.t, orgB, "Material B");
    const materialDeleted = await insertMaterial(
      ctx.t,
      orgA,
      "Material Deleted",
    );
    const bookA = await insertPriceBook(ctx.t, orgA, "Book A");
    const bookB = await insertPriceBook(ctx.t, orgB, "Book B");
    const bookDeleted = await insertPriceBook(ctx.t, orgA, "Book Deleted");

    const { itemA1, itemA2 } = await ctx.t.run(async (c) => {
      await c.db.delete("catalogResources", resourceDeleted);
      await c.db.delete("catalogMaterials", materialDeleted);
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
      return { itemA1, itemA2 };
    });

    const results = await ctx.t.run(async (c) => ({
      same: [
        (
          await getResourceById(c, {
            organizationId: orgA,
            resourceId: resourceA,
          })
        )?._id,
        (
          await getMaterialById(c, {
            organizationId: orgA,
            materialId: materialA,
          })
        )?._id,
        (
          await getPriceBookById(c, {
            organizationId: orgA,
            priceBookId: bookA,
          })
        )?._id,
      ],
      misses: [
        await getResourceById(c, {
          organizationId: orgB,
          resourceId: resourceA,
        }),
        await getResourceById(c, {
          organizationId: orgA,
          resourceId: resourceB,
        }),
        await getResourceById(c, {
          organizationId: orgA,
          resourceId: resourceDeleted,
        }),
        await getMaterialById(c, {
          organizationId: orgB,
          materialId: materialA,
        }),
        await getMaterialById(c, {
          organizationId: orgA,
          materialId: materialB,
        }),
        await getMaterialById(c, {
          organizationId: orgA,
          materialId: materialDeleted,
        }),
        await getPriceBookById(c, { organizationId: orgB, priceBookId: bookA }),
        await getPriceBookById(c, { organizationId: orgA, priceBookId: bookB }),
        await getPriceBookById(c, {
          organizationId: orgA,
          priceBookId: bookDeleted,
        }),
      ],
      rows: await listPriceBookRows(c, bookA),
    }));

    expect(results.same).toEqual([resourceA, materialA, bookA]);
    for (const miss of results.misses) expect(miss).toBeNull();
    expect(results.rows.map((row) => row._id)).toEqual([itemA1, itemA2]);
    expect(results.rows.every((row) => row.priceBookId === bookA)).toBe(true);

    const overflowBookId = await insertPriceBook(ctx.t, orgA, "Book Overflow");
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 501; i += 1) {
        await c.db.insert("priceItems", {
          priceBookId: overflowBookId,
          itemId: `item-${i}`,
          kind: "flat",
          amountCents: i,
        });
      }
    });
    await expect(
      ctx.t.run((c) => listPriceBookRows(c, overflowBookId)),
    ).rejects.toThrow(/maximum of 500 price items/);
  });

  test("catalog thin handlers keep staff and platform-admin visibility while redacting members", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Contract Catalog Parity");
    const resourceHidden = await insertResource(
      ctx.t,
      org,
      "Hidden Resource",
      "pending",
    );
    const resourceVisible = await insertResource(
      ctx.t,
      org,
      "Visible Resource",
      "clean",
    );
    const materialHidden = await insertMaterial(ctx.t, org, "Hidden Material", {
      costPerUnitCents: 50,
      moderationStatus: "pending",
    });
    const materialVisible = await insertMaterial(
      ctx.t,
      org,
      "Visible Material",
      { costPerUnitCents: 50, moderationStatus: "clean" },
    );
    await addMember(ctx, org, ctx.aeraId, "member");
    await addMember(ctx, org, ctx.harleyId, "member");
    await addMember(ctx, org, ctx.makerId, "staff");
    const nonMemberAdmin = await createExtraUser(
      ctx,
      "contract-nonmember-platform-admin",
      "Nonmember Admin",
      "nonmember-admin@example.test",
      {
        privileges: ["platform.admin"],
        platformAdmin: true,
      },
    );

    const listRes = (actor: TestActor) =>
      actor.query(api.catalog.resources.listResources, { organizationId: org });
    const getRes = (actor: TestActor, resourceId: Id<"catalogResources">) =>
      actor.query(api.catalog.resources.getResource, {
        organizationId: org,
        resourceId,
      });
    const listMat = (actor: TestActor) =>
      actor.query(api.catalog.materials.listMaterials, { organizationId: org });
    const getMat = (actor: TestActor, materialId: Id<"catalogMaterials">) =>
      actor.query(api.catalog.materials.getMaterial, {
        organizationId: org,
        materialId,
      });

    const memberResources = await listRes(ctx.tHarley);
    expect(memberResources.map((resource) => resource._id)).toEqual([
      resourceVisible,
    ]);
    expect(memberResources[0]).not.toHaveProperty("moderationStatus");

    for (const actor of [ctx.tMaker, ctx.tAera]) {
      const resources = await listRes(actor);
      expect(resources.map((resource) => resource._id).sort()).toEqual(
        [resourceHidden, resourceVisible].sort(),
      );
      expect(
        resources.find((resource) => resource._id === resourceHidden)
          ?.moderationStatus,
      ).toBe("pending");
      const materials = await listMat(actor);
      expect(materials.map((m) => m._id).sort()).toEqual(
        [materialHidden, materialVisible].sort(),
      );
      expect(materials.find((m) => m._id === materialHidden)).toMatchObject({
        currentStockMilli: 1000,
        moderationStatus: "pending",
      });
    }

    await expect(getRes(ctx.tHarley, resourceHidden)).rejects.toThrow(
      /not available/,
    );
    expect((await getRes(ctx.tAera, resourceHidden)).moderationStatus).toBe(
      "pending",
    );

    const memberMaterials = await listMat(ctx.tHarley);
    expect(memberMaterials.map((m) => m._id)).toEqual([materialVisible]);
    expect(memberMaterials[0]).not.toHaveProperty("currentStockMilli");
    expect(memberMaterials[0]).not.toHaveProperty("costPerUnitCents");

    await expect(getMat(ctx.tHarley, materialHidden)).rejects.toThrow(
      /not available/,
    );
    expect(await getMat(ctx.tAera, materialHidden)).toMatchObject({
      currentStockMilli: 1000,
    });
    await expect(listRes(nonMemberAdmin.t)).rejects.toThrow(
      /Not a member of this organization/,
    );
  });
});
