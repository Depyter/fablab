// Phase 2 catalog: price books stored as rows, quoted through the
// generic kernel pricing engine (shared/pricingEngine.ts).
import { ConvexError, v } from "convex/values";
import { isCents, type TimeUnit } from "../../shared/money";
import { hasPlatformPrivilege, isStaffTierRole } from "../../shared/policy";
import {
  type Coupon,
  type PriceBook as KernelPriceBook,
  type PriceItem as KernelPriceItem,
  quotePriceBook,
} from "../../shared/pricingEngine";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { writeAudit } from "../lib/audit";
import {
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";

const MAX_PRICE_ITEMS_PER_BOOK = 500;
const MAX_PRICE_BOOKS_LIST = 500;
const MAX_EVENT_TYPES_PRICE_BOOK_SCAN = 500;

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

async function loadBookRows(
  ctx: { db: QueryCtx["db"] },
  priceBookId: Id<"priceBooks">,
): Promise<Doc<"priceItems">[]> {
  const rows = await ctx.db
    .query("priceItems")
    .withIndex("by_book", (q) => q.eq("priceBookId", priceBookId))
    .take(MAX_PRICE_ITEMS_PER_BOOK + 1);
  if (rows.length > MAX_PRICE_ITEMS_PER_BOOK) {
    throw new ConvexError(
      `Price book exceeds the maximum of ${MAX_PRICE_ITEMS_PER_BOOK} price items`,
    );
  }
  return rows;
}

type PriceItemInput = {
  itemId: string;
  variantName?: string;
  kind: "flat" | "time";
  amountCents?: number;
  setupFeeCents?: number;
  timeRateCents?: number;
  unitName?: "minute" | "hour" | "day";
};

/**
 * Per-row validation shared by addPriceItem and the atomic
 * createPriceBookWithItem. Returns the normalized variant name
 * (empty/missing = base row, undefined).
 */
function validatePriceItemFields(item: PriceItemInput): string | undefined {
  if (item.kind === "flat") {
    if (item.amountCents === undefined) {
      throw new ConvexError("flat items require amountCents");
    }
    if (
      item.setupFeeCents !== undefined ||
      item.timeRateCents !== undefined ||
      item.unitName !== undefined
    ) {
      throw new ConvexError(
        "flat items do not use setupFeeCents, timeRateCents, or unitName",
      );
    }
  } else {
    if (item.amountCents !== undefined) {
      throw new ConvexError("time items do not use amountCents");
    }
    if (
      item.setupFeeCents === undefined ||
      item.timeRateCents === undefined ||
      item.unitName === undefined
    ) {
      throw new ConvexError(
        "time items require setupFeeCents, timeRateCents, and unitName",
      );
    }
  }
  for (const [field, value] of [
    ["amountCents", item.amountCents],
    ["setupFeeCents", item.setupFeeCents],
    ["timeRateCents", item.timeRateCents],
  ] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new ConvexError(`${field} must be a non-negative safe integer`);
    }
  }
  const variantName = item.variantName ? item.variantName : undefined;
  if (variantName === "Default") {
    throw new ConvexError(
      'Variant name "Default" is reserved for the base price; omit variantName for base rows',
    );
  }
  return variantName;
}

/**
 * Batch validation for createPriceBookWithItem: 1..20 rows, per-row field
 * rules, no duplicate (itemId, variant) pairs, every variant group has a
 * base row in the batch, and all rows for an itemId share the base kind.
 */
function validatePriceItemBatch(
  items: Array<PriceItemInput>,
): Array<Omit<PriceItemInput, "variantName"> & { variantName?: string }> {
  if (items.length < 1 || items.length > 20) {
    throw new ConvexError("items must contain between 1 and 20 price items");
  }
  const normalized = items.map((item) => ({
    ...item,
    variantName: validatePriceItemFields(item),
  }));
  const seen = new Set<string>();
  for (const item of normalized) {
    const key = `${item.itemId}\u0000${item.variantName ?? ""}`;
    if (seen.has(key)) {
      throw new ConvexError(
        `Duplicate price item ${item.itemId} variant ${item.variantName ?? "Default"}`,
      );
    }
    seen.add(key);
  }
  const groups = new Map<string, typeof normalized>();
  for (const item of normalized) {
    const group = groups.get(item.itemId) ?? [];
    group.push(item);
    groups.set(item.itemId, group);
  }
  for (const [itemId, group] of groups) {
    const base = group.find((r) => r.variantName === undefined);
    if (!base) {
      throw new ConvexError(
        `Base price item required before adding variants for ${itemId}`,
      );
    }
    if (group.some((r) => r.kind !== base.kind)) {
      throw new ConvexError(
        "Price item kind must match the base price item kind",
      );
    }
  }
  return normalized;
}

export const createPriceBook = authzMutation({
  rateLimit: "catalogTextWrite",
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

/**
 * Atomic create: inserts the price book and all of its items in ONE
 * mutation (validated up front, so a bad row can never leave an orphan
 * book or a partial item set), then audits once. Used by the admin
 * "new service" flow instead of createPriceBook + addPriceItem calls.
 */
export const createPriceBookWithItem = authzMutation({
  rateLimit: "catalogTextWrite",
  args: {
    name: v.string(),
    currency: v.string(),
    items: v.array(
      v.object({
        itemId: v.string(),
        variantName: v.optional(v.string()),
        kind: v.union(v.literal("flat"), v.literal("time")),
        amountCents: v.optional(v.number()),
        setupFeeCents: v.optional(v.number()),
        timeRateCents: v.optional(v.number()),
        unitName: v.optional(
          v.union(v.literal("minute"), v.literal("hour"), v.literal("day")),
        ),
      }),
    ),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    if (!/^[A-Z]{3}$/.test(args.currency)) {
      throw new ConvexError("currency must be a 3-letter uppercase code");
    }
    const items = validatePriceItemBatch(args.items);
    const priceBookId = await ctx.db.insert("priceBooks", {
      organizationId: org._id,
      name: args.name,
      currency: args.currency,
      version: 1,
      status: "active",
    });
    for (const item of items) {
      await ctx.db.insert("priceItems", {
        priceBookId,
        itemId: item.itemId,
        variantName: item.variantName,
        kind: item.kind,
        amountCents: item.amountCents,
        setupFeeCents: item.setupFeeCents,
        timeRateCents: item.timeRateCents,
        unitName: item.unitName,
      });
    }
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "priceBook.createdWithItems",
      targetType: "priceBook",
      targetId: priceBookId,
      details: `${args.name} (${items.length} items)`,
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
    // Any active or archived event type in the organization still referencing
    // the book blocks archival; scans are bounded per status with fail-closed
    // overflow rather than silently missing references.
    for (const status of ["active", "archived"] as const) {
      const rows = await ctx.db
        .query("eventTypes")
        .withIndex("by_org_status", (q) =>
          q.eq("organizationId", org._id).eq("status", status),
        )
        .take(MAX_EVENT_TYPES_PRICE_BOOK_SCAN + 1);
      if (rows.length > MAX_EVENT_TYPES_PRICE_BOOK_SCAN) {
        throw new ConvexError(
          `Too many event types to verify price book references (max ${MAX_EVENT_TYPES_PRICE_BOOK_SCAN})`,
        );
      }
      if (rows.some((eventType) => eventType.priceBookId === book._id)) {
        throw new ConvexError(
          "Price book is referenced by an event type; reassign those event types first.",
        );
      }
    }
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
  rateLimit: "catalogTextWrite",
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
    const variantName = validatePriceItemFields(args);
    const existing = await loadBookRows(ctx, book._id);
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
    if (variantName !== undefined) {
      const base = existing.find(
        (r) => r.itemId === args.itemId && r.variantName === undefined,
      );
      if (!base) {
        throw new ConvexError(
          `Base price item required before adding variants for ${args.itemId}`,
        );
      }
      if (base.kind !== args.kind) {
        throw new ConvexError(
          "Price item kind must match the base price item kind",
        );
      }
    } else if (existing.some((r) => r.itemId === args.itemId)) {
      throw new ConvexError(
        `Base price item already exists for ${args.itemId}`,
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

export const updatePriceItem = authzMutation({
  rateLimit: "catalogTextWrite",
  args: {
    priceItemId: v.id("priceItems"),
    variantName: v.optional(v.string()),
    kind: v.optional(v.union(v.literal("flat"), v.literal("time"))),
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
    const item = await ctx.db.get("priceItems", args.priceItemId);
    if (!item) throw new ConvexError("Price item not found");
    const book = await loadBook(ctx, item.priceBookId, org._id);
    if (book.status !== "active") {
      throw new ConvexError("Price book is archived");
    }

    let nextVariantName = item.variantName;
    if (args.variantName !== undefined) {
      nextVariantName = args.variantName ? args.variantName : undefined;
      if (nextVariantName === "Default") {
        throw new ConvexError(
          'Variant name "Default" is reserved for the base price; omit variantName for base rows',
        );
      }
    }
    assertNonNegativeCents(args.amountCents, "amountCents");
    assertNonNegativeCents(args.setupFeeCents, "setupFeeCents");
    assertNonNegativeCents(args.timeRateCents, "timeRateCents");

    const nextKind = args.kind ?? item.kind;
    const nextAmountCents =
      args.amountCents !== undefined ? args.amountCents : item.amountCents;
    const nextSetupFeeCents =
      args.setupFeeCents !== undefined
        ? args.setupFeeCents
        : item.setupFeeCents;
    const nextTimeRateCents =
      args.timeRateCents !== undefined
        ? args.timeRateCents
        : item.timeRateCents;
    const nextUnitName =
      args.unitName !== undefined ? args.unitName : item.unitName;

    const rows = await loadBookRows(ctx, book._id);
    if (item.variantName === undefined && nextVariantName !== undefined) {
      throw new ConvexError("Cannot convert the base price row into a variant");
    }
    if (nextVariantName !== undefined) {
      const base = rows.find(
        (r) =>
          r._id !== item._id &&
          r.itemId === item.itemId &&
          r.variantName === undefined,
      );
      if (!base) {
        throw new ConvexError(
          `Base price item required before updating variants for ${item.itemId}`,
        );
      }
      if (base.kind !== nextKind) {
        throw new ConvexError(
          "Price item kind must match the base price item kind",
        );
      }
    }
    const siblings = rows.filter(
      (r) => r._id !== item._id && r.itemId === item.itemId,
    );
    if (args.kind !== undefined && siblings.some((r) => r.kind !== nextKind)) {
      throw new ConvexError(
        "Price item kind must match other rows for this item",
      );
    }
    if (
      rows.some(
        (r) =>
          r._id !== item._id &&
          r.itemId === item.itemId &&
          (r.variantName ?? null) === (nextVariantName ?? null),
      )
    ) {
      throw new ConvexError(
        `Duplicate price item ${item.itemId} variant ${nextVariantName ?? "Default"}`,
      );
    }

    if (nextKind === "flat") {
      if (
        args.setupFeeCents !== undefined ||
        args.timeRateCents !== undefined ||
        args.unitName !== undefined
      ) {
        throw new ConvexError(
          "flat items do not use setupFeeCents, timeRateCents, or unitName",
        );
      }
      if (nextAmountCents === undefined) {
        throw new ConvexError("flat items require amountCents");
      }
    } else {
      if (args.amountCents !== undefined) {
        throw new ConvexError("time items do not use amountCents");
      }
      if (
        nextSetupFeeCents === undefined ||
        nextTimeRateCents === undefined ||
        nextUnitName === undefined
      ) {
        throw new ConvexError(
          "time items require setupFeeCents, timeRateCents, and unitName",
        );
      }
    }

    await ctx.db.patch("priceItems", item._id, {
      variantName: nextVariantName,
      kind: nextKind,
      amountCents: nextKind === "flat" ? nextAmountCents : undefined,
      setupFeeCents: nextKind === "time" ? nextSetupFeeCents : undefined,
      timeRateCents: nextKind === "time" ? nextTimeRateCents : undefined,
      unitName: nextKind === "time" ? nextUnitName : undefined,
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "priceItem.updated",
      targetType: "priceItem",
      targetId: item._id,
      details: `${item.itemId}:${nextVariantName ?? "Default"} ${nextKind}`,
    });
    const updated = await ctx.db.get("priceItems", item._id);
    if (!updated) throw new ConvexError("Price item not found");
    return updated;
  },
});

function assertNonNegativeCents(
  value: number | undefined,
  field: string,
): void {
  if (value === undefined) return;
  if (!isCents(value)) {
    throw new ConvexError(`${field} must be a non-negative safe integer`);
  }
}

export const deletePriceItem = authzMutation({
  args: { priceItemId: v.id("priceItems") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    const item = await ctx.db.get("priceItems", args.priceItemId);
    if (!item) throw new ConvexError("Price item not found");
    const book = await loadBook(ctx, item.priceBookId, org._id);
    if (book.status !== "active") {
      throw new ConvexError("Price book is archived");
    }
    if (item.variantName === undefined) {
      const rows = await loadBookRows(ctx, book._id);
      const otherRows = rows.filter(
        (r) => r._id !== item._id && r.itemId === item.itemId,
      );
      if (otherRows.length > 0) {
        throw new ConvexError(
          "Cannot delete the base price row while variants exist for this item",
        );
      }
    }
    await ctx.db.delete("priceItems", item._id);
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "priceItem.deleted",
      targetType: "priceItem",
      targetId: item._id,
      details: `${item.itemId}:${item.variantName ?? "Default"}`,
    });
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
      .take(MAX_PRICE_BOOKS_LIST);
    const out = [];
    for (const book of books) {
      const items = await loadBookRows(ctx, book._id);
      // Project explicit book fields instead of spreading the raw document so
      // future internal fields cannot leak to org readers.
      out.push({
        _id: book._id,
        _creationTime: book._creationTime,
        organizationId: book.organizationId,
        name: book.name,
        currency: book.currency,
        version: book.version,
        status: book.status,
        items,
      });
    }
    return out;
  },
});

function assertStoredCents(value: number | undefined, label: string): number {
  if (value === undefined || !isCents(value)) {
    throw new ConvexError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

function assertStoredKind(value: string, label: string): "flat" | "time" {
  if (value !== "flat" && value !== "time") {
    throw new ConvexError(`${label} has unknown kind: ${String(value)}`);
  }
  return value;
}

function assertStoredUnit(value: string | undefined, label: string): TimeUnit {
  if (value !== "minute" && value !== "hour" && value !== "day") {
    throw new ConvexError(
      `${label} unitName must be one of minute, hour, or day`,
    );
  }
  return value;
}

function assertNoTimeFields(
  row: Pick<Doc<"priceItems">, "setupFeeCents" | "timeRateCents" | "unitName">,
  label: string,
): void {
  if (
    row.setupFeeCents !== undefined ||
    row.timeRateCents !== undefined ||
    row.unitName !== undefined
  ) {
    throw new ConvexError(`${label} flat item has time-only fields`);
  }
}

/**
 * Convert stored price book rows into the kernel price book shape.
 * Deterministic base item rule (shared with booking pricing): the primary
 * base row is the variantName === undefined row with the earliest
 * `_creationTime` (tie-break by `_id`). Required stored fields are validated
 * strictly instead of defaulting missing values to 0 or "hour"; variant rows
 * carry their own unitName so per-variant time units quote correctly.
 */
export function toKernelBook(
  book: Doc<"priceBooks">,
  rows: Doc<"priceItems">[],
): KernelPriceBook {
  if (!/^[A-Z]{3}$/.test(book.currency)) {
    throw new ConvexError(
      "Price book currency must be a 3-letter uppercase code",
    );
  }
  const grouped = new Map<string, Doc<"priceItems">[]>();
  for (const r of rows) {
    const itemId = typeof r.itemId === "string" ? r.itemId : "";
    if (!itemId.trim()) {
      throw new ConvexError("Price item has an empty itemId");
    }
    const arr = grouped.get(itemId) ?? [];
    arr.push(r);
    grouped.set(itemId, arr);
  }
  const items: KernelPriceItem[] = [];
  for (const [itemId, group] of grouped) {
    const baseRows = group.filter((r) => !r.variantName);
    if (baseRows.length === 0) {
      throw new ConvexError(`Price item ${itemId} has no base row`);
    }
    if (baseRows.length > 1) {
      throw new ConvexError(`Price item ${itemId} has multiple base rows`);
    }
    const base = baseRows[0] as Doc<"priceItems">;
    const baseKind = assertStoredKind(base.kind, `Price item ${itemId}`);
    const variantRows = group.filter((r) => !!r.variantName);
    if (variantRows.length !== group.length - baseRows.length) {
      throw new ConvexError(`Price item ${itemId} has invalid variant rows`);
    }
    const seenVariants = new Set<string>();
    for (const row of variantRows) {
      if (
        typeof row.variantName !== "string" ||
        row.variantName === "Default"
      ) {
        throw new ConvexError(
          `Price item ${itemId} has an invalid variant name`,
        );
      }
      if (seenVariants.has(row.variantName)) {
        throw new ConvexError(
          `Price item ${itemId} has duplicate variant ${row.variantName}`,
        );
      }
      seenVariants.add(row.variantName);
      const rowKind = assertStoredKind(
        row.kind,
        `Price item ${itemId} variant ${row.variantName}`,
      );
      if (rowKind !== baseKind) {
        throw new ConvexError(
          `Price item ${itemId} variant ${row.variantName} kind does not match base kind`,
        );
      }
    }
    const baseLabel = `Price item ${itemId} base row`;
    if (baseKind === "flat") {
      assertNoTimeFields(base, baseLabel);
      const amountCents = assertStoredCents(
        base.amountCents,
        `${baseLabel} amountCents`,
      );
      const variants = variantRows.map((row) => {
        const label = `Price item ${itemId} variant ${row.variantName}`;
        assertNoTimeFields(row, label);
        if (row.amountCents === undefined) {
          throw new ConvexError(`${label} amountCents is required`);
        }
        return {
          name: row.variantName as string,
          amountCents: assertStoredCents(
            row.amountCents,
            `${label} amountCents`,
          ),
        };
      });
      items.push({
        id: itemId,
        kind: "flat",
        amountCents,
        ...(variants.length > 0 ? { variants } : {}),
      });
    } else {
      if (base.amountCents !== undefined) {
        throw new ConvexError(`${baseLabel} time item has amountCents`);
      }
      const setupFeeCents = assertStoredCents(
        base.setupFeeCents,
        `${baseLabel} setupFeeCents`,
      );
      const timeRateCents = assertStoredCents(
        base.timeRateCents,
        `${baseLabel} timeRateCents`,
      );
      const unitName = assertStoredUnit(base.unitName, baseLabel);
      const variants = variantRows.map((row) => {
        const label = `Price item ${itemId} variant ${row.variantName}`;
        if (row.amountCents !== undefined) {
          throw new ConvexError(`${label} time item has amountCents`);
        }
        return {
          name: row.variantName as string,
          setupFeeCents: assertStoredCents(
            row.setupFeeCents,
            `${label} setupFeeCents`,
          ),
          timeRateCents: assertStoredCents(
            row.timeRateCents,
            `${label} timeRateCents`,
          ),
          unitName: assertStoredUnit(row.unitName, label),
        };
      });
      items.push({
        id: itemId,
        kind: "time",
        setupFeeCents,
        timeRateCents,
        unitName,
        ...(variants.length > 0 ? { variants } : {}),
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
    const rows = await loadBookRows(ctx, book._id);
    const isStaffTier =
      hasPlatformPrivilege(ctx.actor.profile.privileges, "platform.admin") ||
      (ctx.actor.orgRole !== null && isStaffTierRole(ctx.actor.orgRole));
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
