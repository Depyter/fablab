import { ConvexError } from "convex/values";
import { isCents, type TimeUnit } from "../../../shared/money";
import {
  type PriceBook as KernelPriceBook,
  type PriceItem as KernelPriceItem,
  quotePriceBook,
} from "../../../shared/pricingEngine";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { hasEventTypesReferencingPriceBook } from "../../events/service";
import { resolveScanLimit } from "../../lib/invariants";
import { toLookaheadRowsPage } from "../../lib/pagination";
import {
  assertCurrencyCode,
  assertNonNegativeCents,
  writeCatalogAudit as audit,
} from "./helpers";

const MAX_PRICE_ITEMS_PER_BOOK = 500;
const MAX_PRICE_BOOKS_LIST = 500;
const MAX_PRICE_ITEM_ID_LENGTH = 200;
type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
export async function getPriceBookById(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    priceBookId: Id<"priceBooks">;
  },
): Promise<Doc<"priceBooks"> | null> {
  const book = await ctx.db.get("priceBooks", args.priceBookId);
  return book && book.organizationId === args.organizationId ? book : null;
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
export async function listPriceBookRowsPage(
  ctx: DbCtx,
  priceBookId: Id<"priceBooks">,
  limit: number = MAX_PRICE_ITEMS_PER_BOOK,
): Promise<{ rows: Array<Doc<"priceItems">>; truncated: boolean }> {
  const resolvedLimit = resolveScanLimit(limit, MAX_PRICE_ITEMS_PER_BOOK);
  const raw = await ctx.db
    .query("priceItems")
    .withIndex("by_book", (q) => q.eq("priceBookId", priceBookId))
    .take(resolvedLimit + 1);
  return toLookaheadRowsPage(raw, resolvedLimit);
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
function normalizeVariantName(
  variantName: string | undefined,
): string | undefined {
  const name = variantName ? variantName : undefined;
  if (name === "Default") {
    throw new ConvexError(
      'Variant name "Default" is reserved for the base price; omit variantName for base rows',
    );
  }
  return name;
}
interface PriceItemShape {
  kind: "flat" | "time";
  amountCents?: number;
  setupFeeCents?: number;
  timeRateCents?: number;
  unitName?: "minute" | "hour" | "day";
}
function assertPriceItemShape(
  next: PriceItemShape,
  provided: Partial<PriceItemShape>,
): void {
  if (next.kind === "flat") {
    if (
      provided.setupFeeCents !== undefined ||
      provided.timeRateCents !== undefined ||
      provided.unitName !== undefined
    ) {
      throw new ConvexError(
        "flat items do not use setupFeeCents, timeRateCents, or unitName",
      );
    }
    if (next.amountCents === undefined) {
      throw new ConvexError("flat items require amountCents");
    }
  } else {
    if (provided.amountCents !== undefined) {
      throw new ConvexError("time items do not use amountCents");
    }
    if (
      next.setupFeeCents === undefined ||
      next.timeRateCents === undefined ||
      next.unitName === undefined
    ) {
      throw new ConvexError(
        "time items require setupFeeCents, timeRateCents, and unitName",
      );
    }
  }
  assertNonNegativeCents(provided.amountCents, "amountCents");
  assertNonNegativeCents(provided.setupFeeCents, "setupFeeCents");
  assertNonNegativeCents(provided.timeRateCents, "timeRateCents");
}
function validatePriceItemBatch(
  items: Array<PriceItemInput>,
): Array<Omit<PriceItemInput, "variantName"> & { variantName?: string }> {
  if (items.length < 1 || items.length > 20) {
    throw new ConvexError("items must contain between 1 and 20 price items");
  }
  const normalized = items.map((item) => {
    const itemId = validatePriceItemId(item.itemId);
    assertPriceItemShape(item, item);
    return {
      ...item,
      itemId,
      variantName: normalizeVariantName(item.variantName),
    };
  });
  const seen = new Set<string>();
  const groups = new Map<string, typeof normalized>();
  for (const item of normalized) {
    const key = `${item.itemId}\u0000${item.variantName ?? ""}`;
    if (seen.has(key)) {
      throw new ConvexError(
        `Duplicate price item ${item.itemId} variant ${item.variantName ?? "Default"}`,
      );
    }
    seen.add(key);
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
async function insertPriceBook(
  ctx: MutationCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    name: string;
    currency: string;
  },
): Promise<Id<"priceBooks">> {
  return await ctx.db.insert("priceBooks", {
    organizationId: args.organizationId,
    name: args.name,
    currency: args.currency,
    version: 1,
    status: "active",
  });
}
async function insertPriceItemRow(
  ctx: MutationCtx,
  args: PriceItemInput & { priceBookId: Id<"priceBooks"> },
): Promise<Id<"priceItems">> {
  return await ctx.db.insert("priceItems", {
    priceBookId: args.priceBookId,
    itemId: args.itemId,
    variantName: args.variantName,
    kind: args.kind,
    amountCents: args.amountCents,
    setupFeeCents: args.setupFeeCents,
    timeRateCents: args.timeRateCents,
    unitName: args.unitName,
  });
}
export interface CreatePriceBookArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  name: string;
  currency: string;
}
export async function createPriceBook(
  ctx: MutationCtx,
  args: CreatePriceBookArgs,
): Promise<{ priceBookId: Id<"priceBooks"> }> {
  assertCurrencyCode(args.currency);
  const priceBookId = await insertPriceBook(ctx, args);
  await audit(ctx, "priceBook.created", "priceBook", priceBookId, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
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
export async function createPriceBookWithItem(
  ctx: MutationCtx,
  args: CreatePriceBookWithItemArgs,
): Promise<{ priceBookId: Id<"priceBooks"> }> {
  assertCurrencyCode(args.currency);
  const items = validatePriceItemBatch(args.items);
  const priceBookId = await insertPriceBook(ctx, args);
  for (const item of items) {
    await insertPriceItemRow(ctx, { priceBookId, ...item });
  }
  await audit(ctx, "priceBook.createdWithItems", "priceBook", priceBookId, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    details: `${args.name} (${items.length} items)`,
  });
  return { priceBookId };
}
export interface ArchivePriceBookArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  priceBookId: Id<"priceBooks">;
}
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
  await audit(ctx, "priceBook.archived", "priceBook", book._id, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
  });
}
export interface AddPriceItemArgs extends PriceItemInput {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  priceBookId: Id<"priceBooks">;
}
export async function addPriceItem(
  ctx: MutationCtx,
  args: AddPriceItemArgs,
): Promise<{ priceItemId: Id<"priceItems"> }> {
  const book = await loadBook(ctx, args.priceBookId, args.organizationId);
  if (book.status !== "active") {
    throw new ConvexError("Price book is archived");
  }
  const itemId = validatePriceItemId(args.itemId);
  assertPriceItemShape(args, args);
  const variantName = normalizeVariantName(args.variantName);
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
  const priceItemId = await insertPriceItemRow(ctx, {
    priceBookId: book._id,
    itemId,
    variantName,
    kind: args.kind,
    amountCents: args.amountCents,
    setupFeeCents: args.setupFeeCents,
    timeRateCents: args.timeRateCents,
    unitName: args.unitName,
  });
  await audit(ctx, "priceItem.added", "priceItem", priceItemId, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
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
    nextVariantName = normalizeVariantName(args.variantName);
  }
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
  assertPriceItemShape(
    {
      kind: nextKind,
      amountCents: nextAmountCents,
      setupFeeCents: nextSetupFeeCents,
      timeRateCents: nextTimeRateCents,
      unitName: nextUnitName,
    },
    args,
  );
  await ctx.db.patch("priceItems", item._id, {
    variantName: nextVariantName,
    kind: nextKind,
    amountCents: nextKind === "flat" ? nextAmountCents : undefined,
    setupFeeCents: nextKind === "time" ? nextSetupFeeCents : undefined,
    timeRateCents: nextKind === "time" ? nextTimeRateCents : undefined,
    unitName: nextKind === "time" ? nextUnitName : undefined,
  });
  await audit(ctx, "priceItem.updated", "priceItem", item._id, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    details: `${item.itemId}:${nextVariantName ?? "Default"} ${nextKind}`,
  });
  const updated = await ctx.db.get("priceItems", item._id);
  if (!updated) throw new ConvexError("Price item not found");
  return updated;
}
export interface DeletePriceItemArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  priceItemId: Id<"priceItems">;
}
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
    if (rows.some((r) => r._id !== item._id && r.itemId === item.itemId)) {
      throw new ConvexError(
        "Cannot delete the base price row while variants exist for this item",
      );
    }
  }
  await ctx.db.delete("priceItems", item._id);
  await audit(ctx, "priceItem.deleted", "priceItem", item._id, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    details: `${item.itemId}:${item.variantName ?? "Default"}`,
  });
}
export interface ListPriceBookDocsByOrgArgs {
  organizationId: Id<"organizations">;
  status?: Doc<"priceBooks">["status"];
}
export async function listPriceBookDocsByOrg(
  ctx: DbCtx,
  args: ListPriceBookDocsByOrgArgs,
): Promise<Array<Doc<"priceBooks">>> {
  const { status } = args;
  return await ctx.db
    .query("priceBooks")
    .withIndex("by_org_status", (q) => {
      const byOrg = q.eq("organizationId", args.organizationId);
      return status !== undefined ? byOrg.eq("status", status) : byOrg;
    })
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
export type ListPriceBooksArgs = { organizationId: Id<"organizations"> };
export async function listPriceBooks(
  ctx: Pick<QueryCtx, "db">,
  args: ListPriceBooksArgs,
): Promise<PriceBookListItemDto[]> {
  const books = await listPriceBookDocsByOrg(ctx, {
    organizationId: args.organizationId,
  });
  const out: PriceBookListItemDto[] = [];
  for (const book of books) {
    out.push({
      _id: book._id,
      _creationTime: book._creationTime,
      organizationId: book.organizationId,
      name: book.name,
      currency: book.currency,
      version: book.version,
      status: book.status,
      items: await listPriceBookRows(ctx, book._id),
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
    throw new ConvexError(`${label} has unknown kind: ${value}`);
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
export function toKernelBook(
  book: Doc<"priceBooks">,
  rows: Doc<"priceItems">[],
): KernelPriceBook {
  assertCurrencyCode(book.currency, "Price book currency");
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
    const [base] = baseRows;
    if (base === undefined) {
      throw new ConvexError(`Price item ${itemId} has no base row`);
    }
    if (baseRows.length > 1) {
      throw new ConvexError(`Price item ${itemId} has multiple base rows`);
    }
    const baseKind = assertStoredKind(base.kind, `Price item ${itemId}`);
    const variantRows = group.filter((r) => !!r.variantName);
    if (variantRows.length !== group.length - baseRows.length) {
      throw new ConvexError(`Price item ${itemId} has invalid variant rows`);
    }
    const seenVariants = new Set<string>();
    const validatedVariants: Array<{
      row: Doc<"priceItems">;
      variantName: string;
    }> = [];
    for (const row of variantRows) {
      const variantName = row.variantName;
      if (typeof variantName !== "string" || variantName === "Default") {
        throw new ConvexError(
          `Price item ${itemId} has an invalid variant name`,
        );
      }
      if (seenVariants.has(variantName)) {
        throw new ConvexError(
          `Price item ${itemId} has duplicate variant ${variantName}`,
        );
      }
      seenVariants.add(variantName);
      const rowKind = assertStoredKind(
        row.kind,
        `Price item ${itemId} variant ${variantName}`,
      );
      if (rowKind !== baseKind) {
        throw new ConvexError(
          `Price item ${itemId} variant ${variantName} kind does not match base kind`,
        );
      }
      validatedVariants.push({ row, variantName });
    }
    const baseLabel = `Price item ${itemId} base row`;
    if (baseKind === "flat") {
      assertNoTimeFields(base, baseLabel);
      const amountCents = assertStoredCents(
        base.amountCents,
        `${baseLabel} amountCents`,
      );
      const variants = validatedVariants.map(({ row, variantName }) => {
        const label = `Price item ${itemId} variant ${variantName}`;
        assertNoTimeFields(row, label);
        if (row.amountCents === undefined) {
          throw new ConvexError(`${label} amountCents is required`);
        }
        return {
          name: variantName,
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
      const variants = validatedVariants.map(({ row, variantName }) => {
        const label = `Price item ${itemId} variant ${variantName}`;
        if (row.amountCents !== undefined) {
          throw new ConvexError(`${label} time item has amountCents`);
        }
        return {
          name: variantName,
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
  return quotePriceBook(toKernelBook(book, rows), {
    selections: args.selections,
    discountBp: args.discountBp,
    depositBp: args.depositBp,
    tax:
      args.taxRateBp !== undefined
        ? { rateBp: args.taxRateBp, inclusive: args.taxInclusive }
        : undefined,
    coupons: args.coupons,
    couponsStack: args.couponsStack,
  });
}
