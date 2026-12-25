// Catalog domain service: priceBooks/priceItems persistence, validation, and
// quoting rules. Convex endpoints in ../priceBooks.ts stay thin authz/args
// wrappers over these functions; other domains should call the exported
// source/query helpers instead of reading or writing price book tables
// directly.
import { ConvexError } from "convex/values";
import { isCents, type TimeUnit } from "../../../shared/money";
import {
  type Coupon,
  type PriceBook as KernelPriceBook,
  type PriceItem as KernelPriceItem,
  quotePriceBook,
} from "../../../shared/pricingEngine";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { hasEventTypesReferencingPriceBook } from "../../events/service";
import { writeAudit } from "../../lib/audit";

const MAX_PRICE_ITEMS_PER_BOOK = 500;
const MAX_PRICE_BOOKS_LIST = 500;
const MAX_PRICE_ITEM_ID_LENGTH = 200;

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;

/**
 * Load a price book scoped to an organization.
 *
 * Returns `null` when the price book does not exist or belongs to another
 * organization. Cross-domain callers should use this source helper instead of
 * reading `priceBooks` directly.
 */
export async function getPriceBookById(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    priceBookId: Id<"priceBooks">;
  },
): Promise<Doc<"priceBooks"> | null> {
  const book = await ctx.db.get("priceBooks", args.priceBookId);
  if (!book || book.organizationId !== args.organizationId) {
    return null;
  }
  return book;
}

async function loadBook(
  ctx: DbCtx,
  priceBookId: Id<"priceBooks">,
  organizationId: Id<"organizations">,
): Promise<Doc<"priceBooks">> {
  const book = await getPriceBookById(ctx, { organizationId, priceBookId });
  if (!book) {
    throw new ConvexError("Price book not found in this organization");
  }
  return book;
}

/**
 * Load all price item rows for a price book with the fail-closed 500-row bound.
 * Cross-domain callers should use this helper instead of querying `priceItems`
 * directly.
 */
export async function listPriceBookRows(
  ctx: DbCtx,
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

/**
 * Bounded, non-throwing price-item page for price books that may overflow the
 * normal 500-row hydration cap. Uses the same `by_book` index order as
 * `listPriceBookRows`; `rows` is capped at `limit` (default 500) and
 * `truncated` reports whether additional rows exist. Invalid limits still fail
 * closed, and `listPriceBookRows` retains its strict throwing contract.
 */
export async function listPriceBookRowsPage(
  ctx: DbCtx,
  priceBookId: Id<"priceBooks">,
  limit: number = MAX_PRICE_ITEMS_PER_BOOK,
): Promise<{ rows: Array<Doc<"priceItems">>; truncated: boolean }> {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_PRICE_ITEMS_PER_BOOK
  ) {
    throw new ConvexError(
      `limit must be an integer in [1, ${MAX_PRICE_ITEMS_PER_BOOK}]`,
    );
  }
  const raw = await ctx.db
    .query("priceItems")
    .withIndex("by_book", (q) => q.eq("priceBookId", priceBookId))
    .take(limit + 1);
  const truncated = raw.length > limit;
  return { rows: truncated ? raw.slice(0, limit) : raw, truncated };
}

export interface PriceItemInput {
  itemId: string;
  variantName?: string;
  kind: "flat" | "time";
  amountCents?: number;
  setupFeeCents?: number;
  timeRateCents?: number;
  unitName?: "minute" | "hour" | "day";
}

/**
 * Validate and normalize a price item id: must be a string whose trimmed
 * form is non-empty and at most `MAX_PRICE_ITEM_ID_LENGTH` characters.
 * Returns the trimmed id callers should store/compare.
 */
function validatePriceItemId(itemId: string): string {
  if (typeof itemId !== "string") {
    throw new ConvexError("itemId must be a non-empty string");
  }
  const trimmed = itemId.trim();
  if (!trimmed || trimmed.length > MAX_PRICE_ITEM_ID_LENGTH) {
    throw new ConvexError(
      `itemId must be a non-empty string of at most ${MAX_PRICE_ITEM_ID_LENGTH} characters`,
    );
  }
  return trimmed;
}

/**
 * Per-row validation shared by addPriceItem and the atomic
 * createPriceBookWithItem. Returns the normalized variant name
 * (empty/missing = base row, undefined).
 */
function validatePriceItemFields(item: PriceItemInput): string | undefined {
  validatePriceItemId(item.itemId);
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
    itemId: validatePriceItemId(item.itemId),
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

export interface CreatePriceBookArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  name: string;
  currency: string;
}

/**
 * Create an active price book at version 1 and write the
 * `priceBook.created` audit row.
 */
export async function createPriceBook(
  ctx: MutationCtx,
  args: CreatePriceBookArgs,
): Promise<{ priceBookId: Id<"priceBooks"> }> {
  if (!/^[A-Z]{3}$/.test(args.currency)) {
    throw new ConvexError("currency must be a 3-letter uppercase code");
  }
  const priceBookId = await ctx.db.insert("priceBooks", {
    organizationId: args.organizationId,
    name: args.name,
    currency: args.currency,
    version: 1,
    status: "active",
  });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "priceBook.created",
    targetType: "priceBook",
    targetId: priceBookId,
    details: args.name,
  });
  return { priceBookId };
}

export interface CreatePriceBookWithItemArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  name: string;
  currency: string;
  items: Array<PriceItemInput>;
}

/**
 * Atomic create: inserts the price book and all of its items in ONE
 * mutation (validated up front, so a bad row can never leave an orphan
 * book or a partial item set), then audits once. Used by the admin
 * "new service" flow instead of createPriceBook + addPriceItem calls.
 */
export async function createPriceBookWithItem(
  ctx: MutationCtx,
  args: CreatePriceBookWithItemArgs,
): Promise<{ priceBookId: Id<"priceBooks"> }> {
  if (!/^[A-Z]{3}$/.test(args.currency)) {
    throw new ConvexError("currency must be a 3-letter uppercase code");
  }
  const items = validatePriceItemBatch(args.items);
  const priceBookId = await ctx.db.insert("priceBooks", {
    organizationId: args.organizationId,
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
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "priceBook.createdWithItems",
    targetType: "priceBook",
    targetId: priceBookId,
    details: `${args.name} (${items.length} items)`,
  });
  return { priceBookId };
}

export interface ArchivePriceBookArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  priceBookId: Id<"priceBooks">;
}

/**
 * Archive a price book when no active or archived event type in the
 * organization references it; the events service performs bounded per-status
 * scans with fail-closed overflow rather than silently missing references.
 */
export async function archivePriceBook(
  ctx: MutationCtx,
  args: ArchivePriceBookArgs,
): Promise<void> {
  const book = await loadBook(ctx, args.priceBookId, args.organizationId);
  if (
    await hasEventTypesReferencingPriceBook(ctx, {
      organizationId: args.organizationId,
      priceBookId: book._id,
    })
  ) {
    throw new ConvexError(
      "Price book is referenced by an event type; reassign those event types first.",
    );
  }
  await ctx.db.patch("priceBooks", book._id, { status: "archived" });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "priceBook.archived",
    targetType: "priceBook",
    targetId: book._id,
  });
}

export interface AddPriceItemArgs extends PriceItemInput {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  priceBookId: Id<"priceBooks">;
}

/**
 * Append a base or variant price row to an active price book, enforcing
 * base-before-variants, kind consistency, duplicate prevention, the 500-row
 * bound, and writing the `priceItem.added` audit row.
 */
export async function addPriceItem(
  ctx: MutationCtx,
  args: AddPriceItemArgs,
): Promise<{ priceItemId: Id<"priceItems"> }> {
  const book = await loadBook(ctx, args.priceBookId, args.organizationId);
  if (book.status !== "active") {
    throw new ConvexError("Price book is archived");
  }
  const variantName = validatePriceItemFields(args);
  const itemId = validatePriceItemId(args.itemId);
  const existing = await listPriceBookRows(ctx, book._id);
  if (existing.length >= MAX_PRICE_ITEMS_PER_BOOK) {
    throw new ConvexError(
      `Price book exceeds the maximum of ${MAX_PRICE_ITEMS_PER_BOOK} price items`,
    );
  }
  if (
    existing.some(
      (r) =>
        r.itemId === itemId &&
        (r.variantName ?? null) === (args.variantName ?? null),
    )
  ) {
    throw new ConvexError(
      `Duplicate price item ${itemId} variant ${args.variantName ?? "Default"}`,
    );
  }
  if (variantName !== undefined) {
    const base = existing.find(
      (r) => r.itemId === itemId && r.variantName === undefined,
    );
    if (!base) {
      throw new ConvexError(
        `Base price item required before adding variants for ${itemId}`,
      );
    }
    if (base.kind !== args.kind) {
      throw new ConvexError(
        "Price item kind must match the base price item kind",
      );
    }
  } else if (existing.some((r) => r.itemId === itemId)) {
    throw new ConvexError(`Base price item already exists for ${itemId}`);
  }
  const priceItemId = await ctx.db.insert("priceItems", {
    priceBookId: book._id,
    itemId,
    variantName,
    kind: args.kind,
    amountCents: args.amountCents,
    setupFeeCents: args.setupFeeCents,
    timeRateCents: args.timeRateCents,
    unitName: args.unitName,
  });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "priceItem.added",
    targetType: "priceItem",
    targetId: priceItemId,
    details: `${itemId}:${variantName ?? "Default"} ${args.kind}`,
  });
  return { priceItemId };
}

export interface UpdatePriceItemArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  priceItemId: Id<"priceItems">;
  variantName?: string;
  kind?: "flat" | "time";
  amountCents?: number;
  setupFeeCents?: number;
  timeRateCents?: number;
  unitName?: "minute" | "hour" | "day";
}

/**
 * Update a price item in an active price book, enforcing variant/base
 * consistency, sibling kind consistency, duplicate prevention, field-shape
 * rules, and writing the `priceItem.updated` audit row.
 */
export async function updatePriceItem(
  ctx: MutationCtx,
  args: UpdatePriceItemArgs,
): Promise<Doc<"priceItems">> {
  const item = await ctx.db.get("priceItems", args.priceItemId);
  if (!item) throw new ConvexError("Price item not found");
  const book = await loadBook(ctx, item.priceBookId, args.organizationId);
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
    args.setupFeeCents !== undefined ? args.setupFeeCents : item.setupFeeCents;
  const nextTimeRateCents =
    args.timeRateCents !== undefined ? args.timeRateCents : item.timeRateCents;
  const nextUnitName =
    args.unitName !== undefined ? args.unitName : item.unitName;

  const rows = await listPriceBookRows(ctx, book._id);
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
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "priceItem.updated",
    targetType: "priceItem",
    targetId: item._id,
    details: `${item.itemId}:${nextVariantName ?? "Default"} ${nextKind}`,
  });
  const updated = await ctx.db.get("priceItems", item._id);
  if (!updated) throw new ConvexError("Price item not found");
  return updated;
}

function assertNonNegativeCents(
  value: number | undefined,
  field: string,
): void {
  if (value === undefined) return;
  if (!isCents(value)) {
    throw new ConvexError(`${field} must be a non-negative safe integer`);
  }
}

export interface DeletePriceItemArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  priceItemId: Id<"priceItems">;
}

/**
 * Delete a price item from an active price book; base rows cannot be deleted
 * while variants exist. Writes the `priceItem.deleted` audit row.
 */
export async function deletePriceItem(
  ctx: MutationCtx,
  args: DeletePriceItemArgs,
): Promise<void> {
  const item = await ctx.db.get("priceItems", args.priceItemId);
  if (!item) throw new ConvexError("Price item not found");
  const book = await loadBook(ctx, item.priceBookId, args.organizationId);
  if (book.status !== "active") {
    throw new ConvexError("Price book is archived");
  }
  if (item.variantName === undefined) {
    const rows = await listPriceBookRows(ctx, book._id);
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
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "priceItem.deleted",
    targetType: "priceItem",
    targetId: item._id,
    details: `${item.itemId}:${item.variantName ?? "Default"}`,
  });
}

export interface ListPriceBookDocsByOrgArgs {
  organizationId: Id<"organizations">;
  status?: Doc<"priceBooks">["status"];
}

/**
 * List raw org price book documents using the bounded `by_org_status` index
 * (max 500 rows), optionally filtered by status. Cross-domain callers should
 * use this source helper instead of querying `priceBooks` directly.
 */
export async function listPriceBookDocsByOrg(
  ctx: DbCtx,
  args: ListPriceBookDocsByOrgArgs,
): Promise<Array<Doc<"priceBooks">>> {
  const status = args.status;
  if (status !== undefined) {
    return await ctx.db
      .query("priceBooks")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", args.organizationId).eq("status", status),
      )
      .take(MAX_PRICE_BOOKS_LIST);
  }
  return await ctx.db
    .query("priceBooks")
    .withIndex("by_org_status", (q) =>
      q.eq("organizationId", args.organizationId),
    )
    .take(MAX_PRICE_BOOKS_LIST);
}

export interface PriceBookListItemDto {
  _id: Id<"priceBooks">;
  _creationTime: number;
  organizationId: Id<"organizations">;
  name: string;
  currency: string;
  version: number;
  status: Doc<"priceBooks">["status"];
  items: Array<Doc<"priceItems">>;
}

export interface ListPriceBooksArgs {
  organizationId: Id<"organizations">;
}

/**
 * Bounded list of org price books (max 500) with explicit book fields and
 * their bounded item rows.
 */
export async function listPriceBooks(
  ctx: Pick<QueryCtx, "db">,
  args: ListPriceBooksArgs,
): Promise<PriceBookListItemDto[]> {
  const books = await listPriceBookDocsByOrg(ctx, {
    organizationId: args.organizationId,
  });
  const out: PriceBookListItemDto[] = [];
  for (const book of books) {
    const items = await listPriceBookRows(ctx, book._id);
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
}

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

export type QuoteCouponInput =
  | {
      code: string;
      kind: "percent";
      valueBp: number;
      minSubtotalCents?: number;
      maxDiscountCents?: number;
    }
  | {
      code: string;
      kind: "fixed";
      amountCents: number;
      minSubtotalCents?: number;
      maxDiscountCents?: number;
    };

export interface QuoteArgs {
  organizationId: Id<"organizations">;
  actorIsStaffTier: boolean;
  priceBookId: Id<"priceBooks">;
  selections: Array<{
    itemId: string;
    variant?: string;
    quantity?: number;
    durationMinutes?: number;
    materials?: Array<{ unitPriceCents: number; quantityMilli: number }>;
  }>;
  discountBp?: number;
  depositBp?: number;
  taxRateBp?: number;
  taxInclusive?: boolean;
  coupons?: Array<QuoteCouponInput>;
  couponsStack?: boolean;
}

/**
 * Quote an active org price book through the shared kernel pricing engine.
 * Commercial terms (discount/deposit/tax/coupon/material lines) are
 * staff-tier only; all selections must reference existing stored variants.
 */
export async function quote(
  ctx: Pick<QueryCtx, "db">,
  args: QuoteArgs,
): Promise<ReturnType<typeof quotePriceBook>> {
  const book = await loadBook(ctx, args.priceBookId, args.organizationId);
  if (book.status !== "active") {
    throw new ConvexError("Price book is archived");
  }
  const rows = await listPriceBookRows(ctx, book._id);
  const hasCommercialTerms =
    args.discountBp !== undefined ||
    args.depositBp !== undefined ||
    args.taxRateBp !== undefined ||
    (args.coupons?.length ?? 0) > 0 ||
    args.selections.some((sel) => (sel.materials?.length ?? 0) > 0);
  if (hasCommercialTerms && !args.actorIsStaffTier) {
    throw new ConvexError(
      "Forbidden: discount/tax/coupon/material terms can only be quoted by staff",
    );
  }
  for (const sel of args.selections) {
    const wanted = !sel.variant || sel.variant === "Default" ? "" : sel.variant;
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
}
