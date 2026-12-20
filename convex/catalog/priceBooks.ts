// Phase 2 catalog: price books stored as rows, quoted through the
// generic kernel pricing engine (shared/pricingEngine.ts).
import { ConvexError, v } from "convex/values";
import {
  type Coupon,
  type PriceBook as KernelPriceBook,
  type PriceItem as KernelPriceItem,
  quotePriceBook,
} from "../../shared/pricingEngine";
import type { Doc, Id } from "../_generated/dataModel";
import { writeAudit } from "../lib/audit";
import {
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";

async function loadBook(
  ctx: {
    db: {
      get: (
        t: "priceBooks",
        id: Id<"priceBooks">,
      ) => Promise<Doc<"priceBooks"> | null>;
    };
  },
  priceBookId: Id<"priceBooks">,
  organizationId: Id<"organizations">,
): Promise<Doc<"priceBooks">> {
  const book = await ctx.db.get("priceBooks", priceBookId);
  if (!book || book.organizationId !== organizationId) {
    throw new ConvexError("Price book not found in this organization");
  }
  return book;
}

export const createPriceBook = authzMutation({
  args: { name: v.string(), currency: v.string() },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    if (!/^[A-Z]{3}$/.test(args.currency)) {
      throw new ConvexError("currency must be a 3-letter uppercase code");
    }
    const priceBookId = await ctx.db.insert("priceBooks", {
      organizationId: org._id,
      name: args.name,
      currency: args.currency,
      version: 1,
      status: "active",
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "priceBook.created",
      targetType: "priceBook",
      targetId: priceBookId,
      details: args.name,
    });
    return { priceBookId };
  },
});

export const archivePriceBook = authzMutation({
  args: { priceBookId: v.id("priceBooks") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    const book = await loadBook(ctx, args.priceBookId, org._id);
    await ctx.db.patch("priceBooks", book._id, { status: "archived" });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "priceBook.archived",
      targetType: "priceBook",
      targetId: book._id,
    });
  },
});

export const addPriceItem = authzMutation({
  args: {
    priceBookId: v.id("priceBooks"),
    itemId: v.string(),
    variantName: v.optional(v.string()),
    kind: v.union(v.literal("flat"), v.literal("time")),
    amountCents: v.optional(v.number()),
    setupFeeCents: v.optional(v.number()),
    timeRateCents: v.optional(v.number()),
    unitName: v.optional(
      v.union(v.literal("minute"), v.literal("hour"), v.literal("day")),
    ),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    const book = await loadBook(ctx, args.priceBookId, org._id);
    if (book.status !== "active")
      throw new ConvexError("Price book is archived");
    if (args.kind === "flat" && args.amountCents === undefined) {
      throw new ConvexError("flat items require amountCents");
    }
    if (
      args.kind === "time" &&
      (args.setupFeeCents === undefined ||
        args.timeRateCents === undefined ||
        args.unitName === undefined)
    ) {
      throw new ConvexError(
        "time items require setupFeeCents, timeRateCents, and unitName",
      );
    }
    for (const [field, value] of [
      ["amountCents", args.amountCents],
      ["setupFeeCents", args.setupFeeCents],
      ["timeRateCents", args.timeRateCents],
    ] as const) {
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
        throw new ConvexError(`${field} must be a non-negative safe integer`);
      }
    }
    const variantName = args.variantName ? args.variantName : undefined;
    if (variantName === "Default") {
      throw new ConvexError(
        'Variant name "Default" is reserved for the base price; omit variantName for base rows',
      );
    }
    const existing = await ctx.db
      .query("priceItems")
      .withIndex("by_book", (q) => q.eq("priceBookId", book._id))
      .collect();
    if (
      existing.some(
        (r) =>
          r.itemId === args.itemId &&
          (r.variantName ?? null) === (args.variantName ?? null),
      )
    ) {
      throw new ConvexError(
        `Duplicate price item ${args.itemId} variant ${args.variantName ?? "Default"}`,
      );
    }
    const priceItemId = await ctx.db.insert("priceItems", {
      priceBookId: book._id,
      itemId: args.itemId,
      variantName,
      kind: args.kind,
      amountCents: args.amountCents,
      setupFeeCents: args.setupFeeCents,
      timeRateCents: args.timeRateCents,
      unitName: args.unitName,
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "priceItem.added",
      targetType: "priceItem",
      targetId: priceItemId,
      details: `${args.itemId}:${variantName ?? "Default"} ${args.kind}`,
    });
    return { priceItemId };
  },
});

export const listPriceBooks = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const books = await ctx.db
      .query("priceBooks")
      .withIndex("by_org_status", (q) => q.eq("organizationId", org._id))
      .collect();
    const out = [];
    for (const book of books) {
      const items = await ctx.db
        .query("priceItems")
        .withIndex("by_book", (q) => q.eq("priceBookId", book._id))
        .collect();
      out.push({ ...book, items });
    }
    return out;
  },
});

export function toKernelBook(
  book: Doc<"priceBooks">,
  rows: Doc<"priceItems">[],
): KernelPriceBook {
  const grouped = new Map<string, Doc<"priceItems">[]>();
  for (const r of rows) {
    const arr = grouped.get(r.itemId) ?? [];
    arr.push(r);
    grouped.set(r.itemId, arr);
  }
  const items: KernelPriceItem[] = [];
  for (const [itemId, group] of grouped) {
    const base = group.find((r) => !r.variantName);
    if (!base) throw new ConvexError(`Price item ${itemId} has no base row`);
    if (base.kind === "flat") {
      items.push({
        id: itemId,
        kind: "flat",
        amountCents: base.amountCents ?? 0,
        variants: group
          .filter((r) => r.variantName)
          .map((r) => ({
            name: r.variantName as string,
            amountCents: r.amountCents ?? 0,
          })),
      });
    } else {
      items.push({
        id: itemId,
        kind: "time",
        setupFeeCents: base.setupFeeCents ?? 0,
        timeRateCents: base.timeRateCents ?? 0,
        unitName: base.unitName ?? "hour",
        variants: group
          .filter((r) => r.variantName)
          .map((r) => ({
            name: r.variantName as string,
            setupFeeCents: r.setupFeeCents ?? 0,
            timeRateCents: r.timeRateCents ?? 0,
          })),
      });
    }
  }
  return { id: book._id, currency: book.currency, items };
}

const materialLineArg = v.object({
  unitPriceCents: v.number(),
  quantityMilli: v.number(),
});

export const quote = authzQuery({
  args: {
    priceBookId: v.id("priceBooks"),
    selections: v.array(
      v.object({
        itemId: v.string(),
        variant: v.optional(v.string()),
        quantity: v.optional(v.number()),
        durationMinutes: v.optional(v.number()),
        materials: v.optional(v.array(materialLineArg)),
      }),
    ),
    discountBp: v.optional(v.number()),
    depositBp: v.optional(v.number()),
    taxRateBp: v.optional(v.number()),
    taxInclusive: v.optional(v.boolean()),
    coupons: v.optional(
      v.array(
        v.union(
          v.object({
            code: v.string(),
            kind: v.literal("percent"),
            valueBp: v.number(),
            minSubtotalCents: v.optional(v.number()),
            maxDiscountCents: v.optional(v.number()),
          }),
          v.object({
            code: v.string(),
            kind: v.literal("fixed"),
            amountCents: v.number(),
            minSubtotalCents: v.optional(v.number()),
            maxDiscountCents: v.optional(v.number()),
          }),
        ),
      ),
    ),
    couponsStack: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const book = await loadBook(ctx, args.priceBookId, org._id);
    if (book.status !== "active")
      throw new ConvexError("Price book is archived");
    const rows = await ctx.db
      .query("priceItems")
      .withIndex("by_book", (q) => q.eq("priceBookId", book._id))
      .collect();
    const isStaffTier =
      ctx.actor.orgRole === "owner" ||
      ctx.actor.orgRole === "admin" ||
      ctx.actor.orgRole === "staff";
    const hasCommercialTerms =
      args.discountBp !== undefined ||
      args.depositBp !== undefined ||
      args.taxRateBp !== undefined ||
      (args.coupons?.length ?? 0) > 0 ||
      args.selections.some((sel) => (sel.materials?.length ?? 0) > 0);
    if (hasCommercialTerms && !isStaffTier) {
      throw new ConvexError(
        "Forbidden: discount/tax/coupon/material terms can only be quoted by staff",
      );
    }
    for (const sel of args.selections) {
      const wanted =
        !sel.variant || sel.variant === "Default" ? "" : sel.variant;
      const exists = rows.some(
        (r) => r.itemId === sel.itemId && (r.variantName ?? "") === wanted,
      );
      if (!exists) {
        throw new ConvexError(
          `Unknown price variant ${sel.variant ?? "Default"} for item ${sel.itemId}`,
        );
      }
    }
    const kernelBook = toKernelBook(book, rows);
    return quotePriceBook(kernelBook, {
      selections: args.selections,
      discountBp: args.discountBp,
      depositBp: args.depositBp,
      tax:
        args.taxRateBp !== undefined
          ? { rateBp: args.taxRateBp, inclusive: args.taxInclusive }
          : undefined,
      coupons: args.coupons as Coupon[] | undefined,
      couponsStack: args.couponsStack,
    });
  },
});
