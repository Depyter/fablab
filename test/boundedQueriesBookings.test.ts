import { readFileSync } from "node:fs";
import path from "node:path";
import { ConvexError } from "convex/values";
import { describe, expect, test } from "vitest";
import {
  getBooking,
  MAX_BOOKING_CHILD_ROWS,
  MAX_BOOKING_REFERENCE_ROWS,
} from "../convex/bookings/service/bookingsManage";
import {
  listBookingLinesByBooking,
  listBookingMaterialsByLine,
} from "../convex/bookings/service/lines";
import { listPaymentIntentDocsByBooking } from "../convex/bookings/service/paymentIntents";
import { assertBoundedRows } from "../convex/lib/boundedRows";
import { setupUsers } from "./helper";

const OWNED_SERVICE_FILES = [
  "convex/bookings/service/bookingsManage.ts",
  "convex/bookings/service/lines.ts",
  "convex/bookings/service/paymentIntents.ts",
  "convex/bookings/service/payments.ts",
  "convex/bookings/service/queries.ts",
] as const;

describe("bookings bounded query discipline", () => {
  test("assertBoundedRows accepts rows at the cap and fails closed above it", () => {
    expect(MAX_BOOKING_CHILD_ROWS).toBe(1000);
    expect(MAX_BOOKING_REFERENCE_ROWS).toBe(2000);

    const rows = [1, 2, 3];
    expect(assertBoundedRows(rows, 3, "Rows")).toBe(rows);
    expect(() => assertBoundedRows([1, 2, 3], 2, "Rows")).toThrow(ConvexError);
    expect(() => assertBoundedRows([1, 2, 3], 2, "Rows")).toThrow(
      /Rows exceeds the maximum of 2 rows/,
    );
    for (const badLimit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => assertBoundedRows([], badLimit, "Rows")).toThrow(
        /Bounded row limit must be a positive safe integer/,
      );
    }
  });

  test("owned bookings service files contain no .collect() call sites", () => {
    for (const relativePath of OWNED_SERVICE_FILES) {
      const source = readFileSync(path.resolve(relativePath), "utf8");
      expect(source, relativePath).not.toMatch(/\.collect\s*\(/);
    }
  });

  test("getBooking and line/material helpers preserve ordering and scoping", async () => {
    const { t, harleyId } = await setupUsers();
    const fixture = await t.run(async (ctx) => {
      const organizationId = await ctx.db.insert("organizations", {
        name: "Bounded Bookings Org",
        slug: "bounded-bookings-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      const otherOrganizationId = await ctx.db.insert("organizations", {
        name: "Other Bounded Org",
        slug: "other-bounded-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      const bookingId = await ctx.db.insert("bookings", {
        organizationId,
        kind: "service_job",
        participantProfileId: harleyId,
        title: "Bounded booking",
        description: "detail fixture",
        notes: "notes",
        status: "pending",
        totalCents: 2000,
        totalPaidCents: 0,
        stockAllocated: false,
      });
      const materialId = await ctx.db.insert("catalogMaterials", {
        organizationId,
        name: "PLA",
        category: "Filament",
        unit: "grams",
        currentStockMilli: 1000,
      });
      const lineBase = {
        organizationId,
        bookingId,
        itemId: "fab",
        description: "fabrication",
        startsAt: Date.now() + 60_000,
        endsAt: Date.now() + 3_600_000,
        quantity: 1,
        setupFeeCents: 0,
        timeCostCents: 1000,
        materialCostCents: 500,
        lineTotalCents: 1500,
        rateCents: 1000,
        unitName: "hour",
        durationMinutes: 60,
      };
      const firstLineId = await ctx.db.insert("bookingLines", lineBase);
      const secondLineId = await ctx.db.insert("bookingLines", {
        ...lineBase,
        description: "second line",
      });
      const firstMaterialId = await ctx.db.insert("bookingMaterials", {
        organizationId,
        bookingLineId: firstLineId,
        materialId,
        quantityMilli: 500,
        unitPriceCents: 100,
        lineCostCents: 500,
      });
      const secondMaterialId = await ctx.db.insert("bookingMaterials", {
        organizationId,
        bookingLineId: firstLineId,
        materialId,
        quantityMilli: 1000,
        unitPriceCents: 100,
        lineCostCents: 1000,
      });
      return {
        organizationId,
        otherOrganizationId,
        bookingId,
        materialId,
        firstLineId,
        secondLineId,
        firstMaterialId,
        secondMaterialId,
      };
    });

    const bookingDoc = await t.run((ctx) =>
      ctx.db.get("bookings", fixture.bookingId),
    );
    if (!bookingDoc) throw new Error("missing booking fixture");

    const result = await t.run(async (ctx) => {
      const detail = await getBooking(ctx, {
        booking: bookingDoc,
        viewerIsStaff: false,
      });
      const scopedLines = await listBookingLinesByBooking(ctx, {
        organizationId: fixture.organizationId,
        bookingId: fixture.bookingId,
      });
      const crossOrgLines = await listBookingLinesByBooking(ctx, {
        organizationId: fixture.otherOrganizationId,
        bookingId: fixture.bookingId,
      });
      const materials = await listBookingMaterialsByLine(ctx, {
        organizationId: fixture.organizationId,
        bookingLineId: fixture.firstLineId,
      });
      const crossOrgMaterials = await listBookingMaterialsByLine(ctx, {
        organizationId: fixture.otherOrganizationId,
        bookingLineId: fixture.firstLineId,
      });
      return {
        detail,
        scopedLines,
        crossOrgLines,
        materials,
        crossOrgMaterials,
      };
    });

    expect(result.detail.lines.map((line) => line._id)).toEqual([
      fixture.firstLineId,
      fixture.secondLineId,
    ]);
    expect(
      result.detail.lines[0]?.materials.map((material) => material._id),
    ).toEqual([fixture.firstMaterialId, fixture.secondMaterialId]);
    expect(result.detail.lines[1]?.materials).toEqual([]);
    expect(result.scopedLines.map((line) => line._id)).toEqual([
      fixture.firstLineId,
      fixture.secondLineId,
    ]);
    expect(result.crossOrgLines).toEqual([]);
    expect(result.materials.map((row) => row._id)).toEqual([
      fixture.firstMaterialId,
      fixture.secondMaterialId,
    ]);
    expect(result.crossOrgMaterials).toEqual([]);
  });

  test("listPaymentIntentDocsByBooking succeeds at cap and fails closed above it", async () => {
    const { t, harleyId } = await setupUsers();
    const fixture = await t.run(async (ctx) => {
      const organizationId = await ctx.db.insert("organizations", {
        name: "Bounded Intent Org",
        slug: "bounded-intent-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      const bookingId = await ctx.db.insert("bookings", {
        organizationId,
        kind: "service_job",
        participantProfileId: harleyId,
        title: "Bounded intent booking",
        description: "intent fixture",
        notes: "notes",
        status: "pending",
        totalCents: 100_000,
        totalPaidCents: 0,
        stockAllocated: false,
      });
      return { organizationId, bookingId };
    });
    const intentBase = {
      organizationId: fixture.organizationId,
      bookingId: fixture.bookingId,
      provider: "manual" as const,
      amountCents: 100,
      status: "requiresAction" as const,
      createdBy: harleyId,
      expiresAt: Date.now() + 60_000,
    };

    await t.run(async (ctx) => {
      for (let index = 0; index < MAX_BOOKING_CHILD_ROWS; index += 1) {
        await ctx.db.insert("paymentIntents", intentBase);
      }
    });

    const atCap = await t.run((ctx) =>
      listPaymentIntentDocsByBooking(ctx, {
        organizationId: fixture.organizationId,
        bookingId: fixture.bookingId,
      }),
    );
    expect(atCap).toHaveLength(MAX_BOOKING_CHILD_ROWS);

    const limitedDesc = await t.run((ctx) =>
      listPaymentIntentDocsByBooking(ctx, {
        organizationId: fixture.organizationId,
        bookingId: fixture.bookingId,
        order: "desc",
        limit: 5,
      }),
    );
    expect(limitedDesc.map((row) => row._id)).toEqual(
      atCap
        .slice(-5)
        .reverse()
        .map((row) => row._id),
    );

    await t.run((ctx) => ctx.db.insert("paymentIntents", intentBase));

    const overflowPattern =
      /Payment intents for booking exceeds the maximum of 1000 rows/;
    await expect(
      t.run((ctx) =>
        listPaymentIntentDocsByBooking(ctx, {
          organizationId: fixture.organizationId,
          bookingId: fixture.bookingId,
        }),
      ),
    ).rejects.toThrow(ConvexError);
    await expect(
      t.run((ctx) =>
        listPaymentIntentDocsByBooking(ctx, {
          organizationId: fixture.organizationId,
          bookingId: fixture.bookingId,
        }),
      ),
    ).rejects.toThrow(overflowPattern);
    await expect(
      t.run((ctx) =>
        listPaymentIntentDocsByBooking(ctx, {
          organizationId: fixture.organizationId,
          bookingId: fixture.bookingId,
          order: "desc",
        }),
      ),
    ).rejects.toThrow(overflowPattern);
  }, 30_000);
});
