import { ConvexError } from "convex/values";
import {
  assertCents,
  resolveVariantName,
  safeAddMoney,
  safeMulMoney,
  timeRateCostCents,
  timeRateCostCentsForMs,
} from "../../shared/money";
import type {
  PriceBook as KernelPriceBook,
  PriceItem as KernelPriceItem,
} from "../../shared/pricingEngine";
import { MAX_WINDOW_DURATION_MS, MS_PER_DAY } from "../../shared/primitives";
import { zonedDayBounds } from "../../shared/zonedTime";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import {
  getPriceBookById,
  getResourceById,
  listPriceBookRows,
  toKernelBook,
} from "../catalog/helpers";
import {
  getEventTypeById,
  listEventTypeResourceDocs,
  listOccurrenceDocsByTypeWindow,
} from "../events/helpers";
import {
  getActiveOrganizationBySlug,
  getOldestActiveOrganization,
} from "../identity/helpers";
import { writeAudit } from "../lib/audit";
import { assertEpochMs, compareStrings, MAX_DATE_MS } from "../lib/invariants";
import { isModerationVisible } from "../lib/moderationState";

const LOOKBACK_MS = MAX_WINDOW_DURATION_MS;

const MAX_CANDIDATE_LINES = 1000;

const MAX_CANDIDATE_OCCURRENCES = 1000;

type ReadCtx = Pick<QueryCtx, "db">;

export interface BookedSlot {
  usageId: string;
  startTime: number;
  endTime: number;
  source: "bookingLine" | "occurrence";
}

export interface GetBookedTimeSlotsArgs {
  orgSlug?: string;
  eventTypeId: Id<"eventTypes">;
  date: number;
  resourceId?: Id<"catalogResources">;
  excludeLineId?: Id<"bookingLines">;
}

async function resolveOrganization(
  ctx: ReadCtx,
  orgSlug: string | undefined,
): Promise<Doc<"organizations"> | null> {
  if (orgSlug !== undefined) {
    return await getActiveOrganizationBySlug(ctx, orgSlug);
  }
  return await getOldestActiveOrganization(ctx);
}

export async function getBookedTimeSlots(
  ctx: ReadCtx,
  args: GetBookedTimeSlotsArgs,
): Promise<Array<BookedSlot>> {
  assertEpochMs(args.date, "date");
  const org = await resolveOrganization(ctx, args.orgSlug);
  if (!org) return [];
  const eventType = await getEventTypeById(ctx, {
    organizationId: org._id,
    eventTypeId: args.eventTypeId,
  });
  if (!eventType) return [];
  if (eventType.status !== "active") return [];
  // Public availability must not expose private event types. Unlisted types
  // stay allowed for explicit-id access (matching getPublicEventType once a
  // booking page already knows the id); private ones are rejected as empty.
  if (eventType.visibility === "private") return [];
  if (!isModerationVisible(eventType.moderationStatus)) return [];
  const resourceId = args.resourceId;
  if (resourceId !== undefined) {
    const resource = await getResourceById(ctx, {
      organizationId: org._id,
      resourceId,
    });
    if (!resource || resource.organizationId !== org._id) return [];
  }
  const bounds = zonedDayBounds(eventType.timeZone, args.date);
  assertEpochMs(bounds.startMs, "day window start");
  assertEpochMs(bounds.endMs, "day window end");
  const slots: BookedSlot[] = [];
  const seenWindows = new Set<string>();
  const addSlot = (slot: BookedSlot) => {
    const key = `${slot.startTime}:${slot.endTime}`;
    if (seenWindows.has(key)) return;
    seenWindows.add(key);
    slots.push(slot);
  };
  // Booking lines overlapping the day: when resourceId is supplied, scope to
  // that resource via by_resource_start instead of scanning the whole org.
  const lineRows = await (resourceId !== undefined
    ? ctx.db.query("bookingLines").withIndex("by_resource_start", (q) =>
        q
          .eq("resourceId", resourceId)
          .gte("startsAt", bounds.startMs - LOOKBACK_MS)
          .lt("startsAt", bounds.endMs),
      )
    : ctx.db.query("bookingLines").withIndex("by_org_start", (q) =>
        q
          .eq("organizationId", org._id)
          .gte("startsAt", bounds.startMs - LOOKBACK_MS)
          .lt("startsAt", bounds.endMs),
      )
  ).take(MAX_CANDIDATE_LINES + 1);
  if (lineRows.length > MAX_CANDIDATE_LINES) {
    throw new ConvexError("Too many booked lines for the requested day");
  }
  const bookingCache = new Map<Id<"bookings">, Doc<"bookings"> | null>();
  for (const line of lineRows) {
    if (line.organizationId !== org._id) continue;
    if (line.startsAt >= bounds.endMs || line.endsAt <= bounds.startMs) {
      continue;
    }
    if (args.excludeLineId && line._id === args.excludeLineId) continue;
    if (args.resourceId && line.resourceId !== args.resourceId) continue;
    let booking = bookingCache.get(line.bookingId);
    if (booking === undefined) {
      booking = await ctx.db.get("bookings", line.bookingId);
      bookingCache.set(line.bookingId, booking);
    }
    if (!booking || booking.organizationId !== org._id) continue;
    if (booking.eventTypeId !== args.eventTypeId) continue;
    if (booking.status === "cancelled" || booking.status === "rejected") {
      continue;
    }
    if (!isModerationVisible(booking.moderationStatus)) {
      continue;
    }
    addSlot({
      usageId: line._id,
      startTime: line.startsAt,
      endTime: line.endsAt,
      source: "bookingLine",
    });
  }
  const occurrenceScan = await listOccurrenceDocsByTypeWindow(ctx, {
    eventTypeId: args.eventTypeId,
    status: "scheduled",
    rangeStart: Math.max(bounds.startMs - LOOKBACK_MS, -MAX_DATE_MS),
    rangeEndExclusive: bounds.endMs,
    limit: MAX_CANDIDATE_OCCURRENCES,
  });
  if (occurrenceScan.truncated) {
    throw new ConvexError("Too many occurrences for the requested day");
  }
  for (const occurrence of occurrenceScan.rows) {
    if (occurrence.organizationId !== org._id) continue;
    if (occurrence.eventTypeId !== args.eventTypeId) continue;
    if (occurrence.status !== "scheduled") continue;
    if (
      occurrence.startsAt >= bounds.endMs ||
      occurrence.endsAt <= bounds.startMs
    ) {
      continue;
    }
    if (args.resourceId && !occurrence.resourceIds.includes(args.resourceId)) {
      continue;
    }
    addSlot({
      usageId: occurrence._id,
      startTime: occurrence.startsAt,
      endTime: occurrence.endsAt,
      source: "occurrence",
    });
  }
  slots.sort(
    (a, b) =>
      a.startTime - b.startTime ||
      a.endTime - b.endTime ||
      compareStrings(a.source, b.source) ||
      compareStrings(a.usageId, b.usageId),
  );
  return slots;
}

export async function writeBookingAudit(
  ctx: Pick<MutationCtx, "db">,
  organizationId: Id<"organizations">,
  actorProfileId: Id<"userProfile"> | undefined,
  action: string,
  targetType: string,
  targetId: string,
  details: string,
): Promise<Id<"auditEvents">> {
  return await writeAudit(ctx, {
    organizationId,
    ...(actorProfileId !== undefined ? { actorProfileId } : {}),
    action,
    targetType,
    targetId,
    details,
  });
}

export const DAY_MS = MS_PER_DAY;

export const MAX_LINE_DURATION_MS = MAX_WINDOW_DURATION_MS;

interface LineWindowGuardOptions {
  startField?: string;
  endField?: string;
  timestampMessage?: string;
  endNotAfterStart?: string;
  durationOutOfRange?: string;
  durationTooLong?: string;
}

export function assertLineWindow(
  startsAt: number,
  endsAt: number,
  options: LineWindowGuardOptions = {},
): void {
  try {
    assertEpochMs(startsAt, options.startField ?? "startsAt");
    assertEpochMs(endsAt, options.endField ?? "endsAt");
  } catch (error) {
    if (options.timestampMessage !== undefined) {
      throw new ConvexError(options.timestampMessage);
    }
    throw error;
  }
  if (endsAt <= startsAt) {
    throw new ConvexError(
      options.endNotAfterStart ?? "End time must be after start time.",
    );
  }
  const durationMs = endsAt - startsAt;
  if (!Number.isSafeInteger(durationMs)) {
    throw new ConvexError(
      options.durationOutOfRange ?? "Booking line duration is out of range",
    );
  }
  if (durationMs > MAX_LINE_DURATION_MS) {
    throw new ConvexError(
      options.durationTooLong ??
        "Booking line duration must not exceed 31 days",
    );
  }
}

export function safeMoneyCall<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    throw new ConvexError(
      error instanceof Error ? error.message : String(error),
    );
  }
}

export function safeMulCents(a: number, b: number, label: string): number {
  return safeMoneyCall(() => safeMulMoney(a, b, label));
}

export function safeAddCents(a: number, b: number, label: string): number {
  return safeMoneyCall(() => safeAddMoney(a, b, label));
}

export function requireSafeCents(value: number, field: string): number {
  return safeMoneyCall(() => assertCents(value, field));
}

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;

export interface ResourceWindowCoverage {
  startsAt: number;
  endsAt: number;
  resources: Set<Id<"catalogResources">>;
}

export async function loadAttachedEventResourceIds(
  ctx: DbCtx,
  eventTypeId: Id<"eventTypes">,
): Promise<Array<Id<"catalogResources">>> {
  const joinScan = await listEventTypeResourceDocs(ctx, { eventTypeId });
  if (joinScan.truncated) {
    throw new ConvexError(
      "Too many event type resources to validate resource availability",
    );
  }
  return [...new Set(joinScan.rows.map((row) => row.resourceId))];
}

export function coverageFromLines(
  lines: ReadonlyArray<
    Pick<
      Doc<"bookingLines">,
      "organizationId" | "startsAt" | "endsAt" | "resourceId"
    >
  >,
  organizationId: Id<"organizations">,
): Array<ResourceWindowCoverage> {
  const byWindow = new Map<string, ResourceWindowCoverage>();
  for (const line of lines) {
    if (line.organizationId !== organizationId) continue;
    const key = `${line.startsAt}:${line.endsAt}`;
    let coverage = byWindow.get(key);
    if (!coverage) {
      coverage = {
        startsAt: line.startsAt,
        endsAt: line.endsAt,
        resources: new Set<Id<"catalogResources">>(),
      };
      byWindow.set(key, coverage);
    }
    if (line.resourceId !== undefined) {
      coverage.resources.add(line.resourceId);
    }
  }
  return [...byWindow.values()];
}

export function assertAttachedResourcesCovered(
  attachedResourceIds: ReadonlyArray<Id<"catalogResources">>,
  coverages: ReadonlyArray<ResourceWindowCoverage>,
): void {
  if (attachedResourceIds.length === 0) return;
  if (coverages.length === 0) {
    throw new ConvexError(
      "Service bookings for an event type with attached resources require lines covering every attached resource",
    );
  }
  for (const coverage of coverages) {
    for (const resourceId of attachedResourceIds) {
      if (!coverage.resources.has(resourceId)) {
        throw new ConvexError(
          "Service bookings for an event type with attached resources require a line for every attached resource in each booked window",
        );
      }
    }
  }
}

type PricingReadCtx = { db: QueryCtx["db"] };

export interface LoadedBookingPriceBook {
  book: Doc<"priceBooks">;
  rows: Array<Doc<"priceItems">>;
  kernelBook: KernelPriceBook;
  baseRow: Doc<"priceItems">;
  primaryItemId: string;
  kernelItem: KernelPriceItem;
  normalizedVariant: string | null;
  selectedRow: Doc<"priceItems">;
}

export function normalizePricingVariant(
  pricingVariant?: string | null,
): string | null {
  return resolveVariantName(pricingVariant);
}

export function pricingVariantForStorage(
  pricingVariant?: string | null,
): string | undefined {
  return normalizePricingVariant(pricingVariant) ?? undefined;
}

export function kernelBookWithRowUnits(
  book: Doc<"priceBooks">,
  rows: Array<Doc<"priceItems">>,
): KernelPriceBook {
  const kernel = toKernelBook(book, rows);
  const variantRows = new Map<string, Doc<"priceItems">>();
  for (const row of rows) {
    if (!row.variantName) continue;
    variantRows.set(`${row.itemId}\u0000${row.variantName}`, row);
  }
  return {
    ...kernel,
    items: kernel.items.map((item) => {
      if (item.kind !== "time" || !item.variants) return item;
      return {
        ...item,
        variants: item.variants.map((variant) => {
          const row = variantRows.get(`${item.id}\u0000${variant.name}`);
          if (!row?.unitName) return variant;
          return { ...variant, unitName: row.unitName };
        }),
      };
    }),
  };
}

export async function loadBookingPriceBook(
  ctx: PricingReadCtx,
  args: {
    organizationId: Id<"organizations">;
    priceBookId: Id<"priceBooks"> | undefined;
    pricingVariant?: string | null;
    requireActive?: boolean;
  },
): Promise<LoadedBookingPriceBook> {
  if (!args.priceBookId) {
    throw new ConvexError("Event type has no price book configured");
  }
  const book = await getPriceBookById(ctx, {
    organizationId: args.organizationId,
    priceBookId: args.priceBookId,
  });
  if (!book) {
    throw new ConvexError("Price book not found in this organization");
  }
  if (args.requireActive && book.status !== "active") {
    throw new ConvexError("Price book is archived");
  }
  const rawRows = await listPriceBookRows(ctx, book._id);
  const rows = [...rawRows].sort(
    (a, b) => a._creationTime - b._creationTime || compareStrings(a._id, b._id),
  );
  const baseRows = rows.filter((row) => !row.variantName);
  const [baseRow] = baseRows;
  if (baseRow === undefined) {
    throw new ConvexError("Price book has no base price item");
  }
  const primaryItemId = baseRow.itemId;
  const kernelBook = kernelBookWithRowUnits(book, rows);
  const kernelItem = kernelBook.items.find((item) => item.id === primaryItemId);
  if (!kernelItem) {
    throw new ConvexError(`Price item not found: ${primaryItemId}`);
  }
  const normalizedVariant = normalizePricingVariant(args.pricingVariant);
  let selectedRow = baseRow;
  if (normalizedVariant !== null) {
    const match = rows.find(
      (row) =>
        row.itemId === primaryItemId && row.variantName === normalizedVariant,
    );
    if (!match) {
      throw new ConvexError(
        `Unknown price variant ${normalizedVariant} for item ${primaryItemId}`,
      );
    }
    selectedRow = match;
  }
  return {
    book,
    rows,
    kernelBook,
    baseRow,
    primaryItemId,
    kernelItem,
    normalizedVariant,
    selectedRow,
  };
}

function selectedKernelVariant<Variant extends { name: string }>(
  variants: ReadonlyArray<Variant> | undefined,
  normalizedVariant: string | null,
): Variant | undefined {
  if (!normalizedVariant) return undefined;
  return variants?.find((variant) => variant.name === normalizedVariant);
}

export function timeTermsForSelection(loaded: LoadedBookingPriceBook): {
  setupFeeCents: number;
  rateCents: number;
  unitName: string;
} {
  const item = loaded.kernelItem;
  if (item.kind !== "time") {
    throw new ConvexError(`Price item ${item.id} is not time-based`);
  }
  const variant = selectedKernelVariant(
    item.variants,
    loaded.normalizedVariant,
  );
  return {
    setupFeeCents: variant ? variant.setupFeeCents : item.setupFeeCents,
    rateCents: variant ? variant.timeRateCents : item.timeRateCents,
    unitName: loaded.selectedRow.unitName ?? variant?.unitName ?? item.unitName,
  };
}

export function flatAmountForSelection(loaded: LoadedBookingPriceBook): number {
  const item = loaded.kernelItem;
  if (item.kind !== "flat") {
    throw new ConvexError(`Price item ${item.id} is not flat-priced`);
  }
  const variant = selectedKernelVariant(
    item.variants,
    loaded.normalizedVariant,
  );
  return variant ? variant.amountCents : item.amountCents;
}

export function timeCostCentsFor(args: {
  rateCents: number;
  unitName: string;
  durationMinutes?: number;
  durationMs?: number;
}): number {
  return safeMoneyCall(() =>
    args.durationMs !== undefined
      ? timeRateCostCentsForMs(args.rateCents, args.durationMs, args.unitName)
      : timeRateCostCents(
          args.rateCents,
          args.durationMinutes ?? 0,
          args.unitName,
        ),
  );
}

export interface ServiceCategoryWorkshopDto {
  type: "WORKSHOP";
  amountCents: number;
  amount: number;
  variants: Array<{ name: string; amountCents: number; amount: number }>;
}

export interface ServiceCategoryFabricationDto {
  type: "FABRICATION";
  availableDays: Array<number>;
  materials: Array<Id<"catalogMaterials">>;
  setupFeeCents: number;
  setupFee: number;
  unitName: string;
  timeRateCents: number;
  timeRate: number;
  variants: Array<{
    name: string;
    setupFeeCents: number;
    setupFee: number;
    timeRateCents: number;
    timeRate: number;
  }>;
}

export type ServiceCategoryDto =
  ServiceCategoryWorkshopDto | ServiceCategoryFabricationDto;

export function buildServiceCategoryDto(args: {
  item: KernelPriceItem;
  availableDays?: Array<number>;
  materialIds: Array<Id<"catalogMaterials">>;
}): ServiceCategoryDto {
  const { item } = args;
  if (item.kind === "flat") {
    return {
      type: "WORKSHOP",
      amountCents: item.amountCents,
      amount: item.amountCents,
      variants: (item.variants ?? []).map((v) => ({
        name: v.name,
        amountCents: v.amountCents,
        amount: v.amountCents,
      })),
    };
  }
  return {
    type: "FABRICATION",
    availableDays: args.availableDays ?? [],
    materials: args.materialIds,
    setupFeeCents: item.setupFeeCents,
    setupFee: item.setupFeeCents,
    unitName: item.unitName,
    timeRateCents: item.timeRateCents,
    timeRate: item.timeRateCents,
    variants: (item.variants ?? []).map((v) => ({
      name: v.name,
      setupFeeCents: v.setupFeeCents,
      setupFee: v.setupFeeCents,
      timeRateCents: v.timeRateCents,
      timeRate: v.timeRateCents,
    })),
  };
}
