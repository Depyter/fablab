import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  listPriceBookRows,
  listPriceBookRowsPage,
} from "../convex/catalog/service";
import {
  listEventTypeDocsByOrgStatusVisibility,
  listEventTypeDocsByOrgStatusVisibilityPage,
} from "../convex/events/service";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function insertOrg(
  t: Ctx["t"],
  name: string,
  slug: string,
): Promise<Id<"organizations">> {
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

async function insertPriceBook(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
  name: string,
): Promise<Id<"priceBooks">> {
  return await t.run((c) =>
    c.db.insert("priceBooks", {
      organizationId,
      name,
      currency: "PHP",
      version: 1,
      status: "active",
    }),
  );
}

async function insertEventType(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    name: string;
    slug: string;
    visibility?: "public" | "unlisted" | "private";
    moderationStatus?: "pending" | "clean" | "flagged" | "failed";
    priceBookId?: Id<"priceBooks">;
  },
): Promise<Id<"eventTypes">> {
  return await t.run((c) =>
    c.db.insert("eventTypes", {
      organizationId: args.organizationId,
      name: args.name,
      slug: args.slug,
      description: args.name,
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      visibility: args.visibility ?? "public",
      status: "active",
      moderationStatus: args.moderationStatus ?? "clean",
      ...(args.priceBookId !== undefined
        ? { priceBookId: args.priceBookId }
        : {}),
    }),
  );
}

describe("discovery provider fidelity", () => {
  test("price book rows page preserves bounded discovery hydration past 500 items", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(
      ctx.t,
      "Discovery Price Page Lab",
      "price-page-lab",
    );
    const book = await insertPriceBook(ctx.t, org, "Overflow Book");
    await ctx.t.run(async (c) => {
      await c.db.insert("priceItems", {
        priceBookId: book,
        itemId: "base",
        kind: "flat",
        amountCents: 1000,
      });
      for (let index = 0; index < 500; index += 1) {
        await c.db.insert("priceItems", {
          priceBookId: book,
          itemId: "base",
          variantName: `V${String(index).padStart(3, "0")}`,
          kind: "flat",
          amountCents: 1000 + index,
        });
      }
    });
    await insertEventType(ctx.t, {
      organizationId: org,
      name: "Overflow Hydration Event",
      slug: "overflow-hydration-event",
      priceBookId: book,
    });

    const page = await ctx.t.run((c) => listPriceBookRowsPage(c, book, 500));
    expect(page.truncated).toBe(true);
    expect(page.rows).toHaveLength(500);
    expect(page.rows[0]?.itemId).toBe("base");
    expect(page.rows[0]?.variantName).toBeUndefined();

    const partial = await ctx.t.run((c) => listPriceBookRowsPage(c, book, 2));
    expect(partial.truncated).toBe(true);
    expect(partial.rows).toHaveLength(2);

    for (const bad of [0, -1, 1.5, Number.NaN, 501]) {
      await expect(
        ctx.t.run((c) => listPriceBookRowsPage(c, book, bad)),
      ).rejects.toThrow(/limit must be an integer/);
    }
    await expect(ctx.t.run((c) => listPriceBookRows(c, book))).rejects.toThrow(
      /maximum of 500 price items/,
    );

    const detail = await ctx.t.query(
      api.publishing.discovery.getPublicEventType,
      { orgSlug: "price-page-lab", slug: "overflow-hydration-event" },
    );
    expect(detail?.truncated).toBe(true);
    expect(detail?.pricing).not.toBeNull();
    expect(detail?.pricing?.variants).toHaveLength(499);

    const listed = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "price-page-lab" },
    );
    expect(listed).toHaveLength(1);
    expect(listed[0]?.truncated).toBe(true);
    expect(listed[0]?.pricing?.variants).toHaveLength(499);
  });

  test("visibility page retains overflow lookahead behind 500 hidden public types", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(
      ctx.t,
      "Discovery Lookahead Page Lab",
      "lookahead-page-lab",
    );
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 500; index += 1) {
        await c.db.insert("eventTypes", {
          organizationId: org,
          name: `Hidden Public ${String(index).padStart(3, "0")}`,
          slug: `hidden-public-${index}`,
          description: "hidden",
          timeZone: "Asia/Manila",
          durationMinutes: 60,
          capacity: 5,
          visibility: "public",
          status: "active",
          moderationStatus: "pending",
        });
      }
    });
    await sleep(5);
    const visibleId = await insertEventType(ctx.t, {
      organizationId: org,
      name: "Visible Last",
      slug: "visible-last",
      moderationStatus: "clean",
    });

    const strict = await ctx.t.run((c) =>
      listEventTypeDocsByOrgStatusVisibility(c, {
        organizationId: org,
        status: "active",
        visibility: "public",
        limit: 500,
      }),
    );
    expect(strict.truncated).toBe(true);
    expect(strict.rows).toHaveLength(500);
    expect(strict.rows.some((row) => row._id === visibleId)).toBe(false);

    const page = await ctx.t.run((c) =>
      listEventTypeDocsByOrgStatusVisibilityPage(c, {
        organizationId: org,
        status: "active",
        visibility: "public",
        limit: 500,
      }),
    );
    expect(page.truncated).toBe(true);
    expect(page.rows).toHaveLength(501);
    expect(page.rows[500]?._id).toBe(visibleId);

    const listed = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "lookahead-page-lab" },
    );
    expect(listed.map((row) => row.slug)).toEqual(["visible-last"]);
    // Clean-indexed discovery skips the 500 hidden rows without truncating.
    expect(listed[0]?.truncated).toBe(false);

    const orgDto = await ctx.t.query(
      api.publishing.discovery.getPublicOrganization,
      { orgSlug: "lookahead-page-lab" },
    );
    expect(orgDto?.truncated).toBe(false);

    const ical = await ctx.t.query(
      api.publishing.discovery.getPublicEventIcal,
      { orgSlug: "lookahead-page-lab" },
    );
    expect(ical.truncated).toBe(false);
  });
});
