// Phase 7.2B booking line operations (staff-only): add/update/delete usage
// lines and manual line pricing, keeping invoice totals = sum of frozen lines,
// resource capacity checks, and allocated-material stock movements in sync.
import { ConvexError, v } from "convex/values";
import {
  canFitQuantity,
  type QuantifiedWindow,
} from "../../shared/availability";
import {
  assertCents,
  mulDivRoundHalfUp,
  safeAddMoney,
  safeMulMoney,
} from "../../shared/money";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { applyStockDelta } from "../catalog/materials";
import { writeAudit } from "../lib/audit";
import {
  authzMutation,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import { loadBooking } from "./bookings";
import { stockReference } from "./lifecycle";
import {
  flatAmountForSelection,
  loadBookingPriceBook,
  timeCostCentsFor,
  timeTermsForSelection,
} from "./servicePricing";

const DAY_MS = 86_400_000;
const MAX_LINE_DURATION_MS = 31 * DAY_MS;
const MAX_CAPACITY_WINDOWS = 1000;
const TERMINAL_BOOKING_STATUSES = new Set<Doc<"bookings">["status"]>([
  "completed",
  "paid",
  "claimed",
  "cancelled",
  "rejected",
]);

function assertBookingLinesEditable(booking: Doc<"bookings">): void {
  if (booking.stockConsumed) {
    throw new ConvexError(
      "Cannot modify booking lines after stock has been consumed",
    );
  }
  if (TERMINAL_BOOKING_STATUSES.has(booking.status)) {
    throw new ConvexError(
      `Cannot modify booking lines for a ${booking.status} booking`,
    );
  }
}

function requirePositiveQuantity(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ConvexError("Booking line quantity must be a positive integer");
  }
  return value;
}

function requireNonNegativeInt(value: number, field: string): number {
  try {
    return assertCents(value, field);
  } catch (e) {
    throw new ConvexError(e instanceof Error ? e.message : String(e));
  }
}

function assertLineWindow(startsAt: number, endsAt: number): void {
  if (!Number.isSafeInteger(startsAt) || !Number.isSafeInteger(endsAt)) {
    throw new ConvexError("startsAt and endsAt must be epoch-ms safe integers");
  }
  if (endsAt <= startsAt) {
    throw new ConvexError("End time must be after start time.");
  }
  if (endsAt - startsAt > MAX_LINE_DURATION_MS) {
    throw new ConvexError("Booking line duration must not exceed 31 days");
  }
}

function assertNotPast(startsAt: number, allowPastBooking?: boolean): void {
  if (!allowPastBooking && startsAt < Date.now()) {
    throw new ConvexError("Cannot book a date or time in the past.");
  }
}

async function loadEventTypeForBooking(
  ctx: Pick<MutationCtx, "db">,
  booking: Doc<"bookings">,
): Promise<Doc<"eventTypes"> | null> {
  if (!booking.eventTypeId) return null;
  const eventType = await ctx.db.get("eventTypes", booking.eventTypeId);
  if (!eventType || eventType.organizationId !== booking.organizationId) {
    return null;
  }
  return eventType;
}

async function validateResourceForLine(
  ctx: Pick<MutationCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    eventTypeId: Id<"eventTypes"> | undefined;
    resourceId: Id<"catalogResources">;
    startsAt: number;
    endsAt: number;
    quantity: number;
    excludeLineId?: Id<"bookingLines">;
  },
): Promise<void> {
  const resource = await ctx.db.get("catalogResources", args.resourceId);
  if (!resource || resource.organizationId !== args.organizationId) {
    throw new ConvexError("Resource not found in this organization");
  }
  if (resource.status !== "available") {
    throw new ConvexError(`Resource ${resource.name} is ${resource.status}`);
  }
  const eventTypeId = args.eventTypeId;
  if (eventTypeId) {
    const joins = await ctx.db
      .query("eventTypeResources")
      .withIndex("by_type", (q) => q.eq("eventTypeId", eventTypeId))
      .collect();
    if (
      joins.length > 0 &&
      !joins.some((join) => join.resourceId === args.resourceId)
    ) {
      throw new ConvexError("Resource is not available for this service.");
    }
  }
  const existingLines = await ctx.db
    .query("bookingLines")
    .withIndex("by_resource_start", (q) =>
      q
        .eq("resourceId", resource._id)
        .gte("startsAt", args.startsAt - 32 * DAY_MS)
        .lt("startsAt", args.endsAt),
    )
    .take(MAX_CAPACITY_WINDOWS + 1);
  if (existingLines.length > MAX_CAPACITY_WINDOWS) {
    throw new ConvexError(
      "Too many resource bookings to validate capacity for this window",
    );
  }
  const bookingStatusCache = new Map<Id<"bookings">, string | null>();
  const bookingIsActive = async (bookingId: Id<"bookings">) => {
    if (bookingStatusCache.has(bookingId)) {
      const status = bookingStatusCache.get(bookingId) ?? null;
      return status !== "cancelled" && status !== "rejected";
    }
    const booking = await ctx.db.get("bookings", bookingId);
    const status =
      booking && booking.organizationId === args.organizationId
        ? booking.status
        : null;
    bookingStatusCache.set(bookingId, status);
    return status !== null && status !== "cancelled" && status !== "rejected";
  };
  const quantified: QuantifiedWindow[] = [];
  for (const line of existingLines) {
    if (line.organizationId !== args.organizationId) continue;
    if (args.excludeLineId && line._id === args.excludeLineId) continue;
    if (line.startsAt >= args.endsAt || line.endsAt <= args.startsAt) continue;
    if (!(await bookingIsActive(line.bookingId))) continue;
    quantified.push({
      startTime: line.startsAt,
      endTime: line.endsAt,
      quantity: line.quantity,
    });
  }
  const occurrences = await ctx.db
    .query("occurrences")
    .withIndex("by_org_start", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .gte("startsAt", args.startsAt - 32 * DAY_MS)
        .lt("startsAt", args.endsAt),
    )
    .take(MAX_CAPACITY_WINDOWS + 1);
  if (occurrences.length > MAX_CAPACITY_WINDOWS) {
    throw new ConvexError(
      "Too many occurrence windows to validate resource capacity",
    );
  }
  for (const occurrence of occurrences) {
    if (
      occurrence.status === "scheduled" &&
      occurrence.resourceIds.includes(resource._id) &&
      occurrence.startsAt < args.endsAt &&
      args.startsAt < occurrence.endsAt
    ) {
      quantified.push({
        startTime: occurrence.startsAt,
        endTime: occurrence.endsAt,
        quantity: 1,
      });
    }
  }
  if (
    !canFitQuantity(
      quantified,
      { startTime: args.startsAt, endTime: args.endsAt },
      args.quantity,
      resource.quantityTotal,
    )
  ) {
    throw new ConvexError(
      `Resource ${resource.name} is over capacity for the requested window`,
    );
  }
}

function lineKind(line: Doc<"bookingLines">): "flat" | "time" {
  if (line.kind === "flat" || line.kind === "time") return line.kind;
  // Legacy rows without a frozen kind: infer from frozen pricing fields so
  // later edits to the live price item cannot change how the line reprices.
  return line.unitName !== "unit" || line.rateCents > 0 ? "time" : "flat";
}

function safeMoneyCall<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw new ConvexError(e instanceof Error ? e.message : String(e));
  }
}

function safeMulCents(a: number, b: number, label: string): number {
  return safeMoneyCall(() => safeMulMoney(a, b, label));
}

function safeAddCents(a: number, b: number, label: string): number {
  return safeMoneyCall(() => safeAddMoney(a, b, label));
}

async function committedPaymentNetCents(
  ctx: Pick<MutationCtx, "db">,
  bookingId: Id<"bookings">,
): Promise<number> {
  const payments = await ctx.db
    .query("payments")
    .withIndex("by_booking", (q) => q.eq("bookingId", bookingId))
    .collect();
  let sum = 0;
  for (const payment of payments) {
    if (payment.status === "void") continue;
    const delta =
      payment.kind === "payment" ? payment.amountCents : -payment.amountCents;
    const next = sum + delta;
    if (!Number.isSafeInteger(next)) {
      throw new ConvexError("Committed payment net exceeds safe integer range");
    }
    sum = next;
  }
  return sum;
}

async function reservedIntentCents(
  ctx: Pick<MutationCtx, "db">,
  booking: Doc<"bookings">,
): Promise<number> {
  const now = Date.now();
  const intents = await ctx.db
    .query("paymentIntents")
    .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
    .collect();
  let total = 0;
  for (const intent of intents) {
    if (intent.organizationId !== booking.organizationId) continue;
    if (intent.status !== "requiresAction") continue;
    if (intent.expiresAt <= now) continue;
    total = safeAddCents(total, intent.amountCents, "reserved payment intents");
  }
  return total;
}

async function recomputeBookingTotal(
  ctx: Pick<MutationCtx, "db">,
  booking: Doc<"bookings">,
): Promise<number> {
  const lines = await ctx.db
    .query("bookingLines")
    .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
    .collect();
  const total = lines.reduce(
    (sum, line) => safeAddCents(sum, line.lineTotalCents, "booking total"),
    0,
  );
  if (!Number.isSafeInteger(total) || total < 0) {
    throw new ConvexError("Booking total exceeds safe integer range");
  }
  const committed = await committedPaymentNetCents(ctx, booking._id);
  const reserved = await reservedIntentCents(ctx, booking);
  let floor = Math.max(booking.totalPaidCents ?? 0, committed);
  if (reserved > 0) {
    floor = Math.max(
      floor,
      safeAddCents(Math.max(0, committed), reserved, "reserved payment floor"),
    );
  }
  if (total < floor) {
    throw new ConvexError(
      "Booking total cannot be less than the amount already paid or reserved",
    );
  }
  await ctx.db.patch("bookings", booking._id, { totalCents: total });
  return total;
}

async function adjustAllocatedMaterial(
  ctx: Pick<MutationCtx, "db">,
  booking: Doc<"bookings">,
  materialId: Id<"catalogMaterials">,
  oldQuantityMilli: number,
  newQuantityMilli: number,
  actorProfileId: Id<"userProfile">,
): Promise<void> {
  if (oldQuantityMilli === newQuantityMilli) return;
  const material = await ctx.db.get("catalogMaterials", materialId);
  if (!material || material.organizationId !== booking.organizationId) {
    throw new ConvexError("Material not found in this organization");
  }
  const base = `booking:${booking._id}:material:${materialId}`;
  const finalRef = await stockReference(ctx, materialId, base);
  const deltaMilli = oldQuantityMilli - newQuantityMilli;
  await applyStockDelta(ctx, {
    material,
    deltaMilli,
    reason: deltaMilli < 0 ? "usage" : "restore",
    actorProfileId,
    referenceId: `${finalRef}:${deltaMilli < 0 ? "allocate" : "release"}`,
  });
}

export const addBookingLine = authzMutation({
  args: {
    bookingId: v.id("bookings"),
    startsAt: v.number(),
    endsAt: v.number(),
    resourceId: v.optional(v.union(v.id("catalogResources"), v.null())),
    allowPastBooking: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    const booking = await loadBooking(ctx, args.bookingId, org._id);
    assertBookingLinesEditable(booking);
    assertLineWindow(args.startsAt, args.endsAt);
    assertNotPast(args.startsAt, args.allowPastBooking);
    const eventType = await loadEventTypeForBooking(ctx, booking);
    if (!eventType?.priceBookId) {
      throw new ConvexError(
        "Booking requires an event type with an active price book",
      );
    }
    const priceBook = await loadBookingPriceBook(ctx, {
      organizationId: org._id,
      priceBookId: eventType.priceBookId,
      pricingVariant: booking.pricingVariant,
      requireActive: false,
    });
    const resourceId = args.resourceId ?? undefined;
    if (resourceId) {
      await validateResourceForLine(ctx, {
        organizationId: org._id,
        eventTypeId: eventType._id,
        resourceId,
        startsAt: args.startsAt,
        endsAt: args.endsAt,
        quantity: 1,
      });
    }
    const durationMinutes = (args.endsAt - args.startsAt) / 60_000;
    let setupFeeCents: number;
    let timeCostCents = 0;
    const materialCostCents = 0;
    let rateCents = 0;
    let unitName = "unit";
    if (priceBook.kernelItem.kind === "time") {
      const terms = timeTermsForSelection(priceBook);
      rateCents = terms.rateCents;
      unitName = terms.unitName;
      setupFeeCents =
        booking.fulfillmentMode === "self-service"
          ? 0
          : requireNonNegativeInt(terms.setupFeeCents, "setupFeeCents");
      timeCostCents = timeCostCentsFor({
        rateCents,
        unitName,
        durationMinutes,
      });
    } else {
      setupFeeCents = requireNonNegativeInt(
        flatAmountForSelection(priceBook),
        "amountCents",
      );
    }
    const lineTotalCents = safeAddCents(
      safeAddCents(setupFeeCents, timeCostCents, "lineTotalCents"),
      materialCostCents,
      "lineTotalCents",
    );
    const lineId = await ctx.db.insert("bookingLines", {
      organizationId: org._id,
      bookingId: booking._id,
      itemId: priceBook.primaryItemId,
      variantName: priceBook.normalizedVariant ?? undefined,
      kind: priceBook.kernelItem.kind,
      description: eventType.name,
      startsAt: args.startsAt,
      endsAt: args.endsAt,
      resourceId,
      quantity: 1,
      setupFeeCents,
      timeCostCents,
      materialCostCents,
      lineTotalCents,
      rateCents,
      unitName,
      durationMinutes,
    });
    const totalCents = await recomputeBookingTotal(ctx, booking);
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "bookingLine.added",
      targetType: "bookingLine",
      targetId: lineId,
      details: `booking=${booking._id} total=${totalCents}`,
    });
    const line = await ctx.db.get("bookingLines", lineId);
    if (!line) throw new Error("Booking line insert failed");
    return { ...line, lineId: line._id };
  },
});

export const updateBookingLine = authzMutation({
  args: {
    bookingId: v.id("bookings"),
    lineId: v.id("bookingLines"),
    startsAt: v.optional(v.number()),
    endsAt: v.optional(v.number()),
    resourceId: v.optional(v.union(v.id("catalogResources"), v.null())),
    allowPastBooking: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    const booking = await loadBooking(ctx, args.bookingId, org._id);
    assertBookingLinesEditable(booking);
    const line = await ctx.db.get("bookingLines", args.lineId);
    if (
      !line ||
      line.organizationId !== org._id ||
      line.bookingId !== booking._id
    ) {
      throw new ConvexError("Booking line not found for this booking");
    }
    const quantity = requirePositiveQuantity(line.quantity);
    const nextStartsAt = args.startsAt ?? line.startsAt;
    const nextEndsAt = args.endsAt ?? line.endsAt;
    const windowChanged =
      nextStartsAt !== line.startsAt || nextEndsAt !== line.endsAt;
    const resourceChanged =
      args.resourceId !== undefined &&
      (args.resourceId ?? undefined) !== line.resourceId;
    if (!windowChanged && !resourceChanged) {
      return { ...line, lineId: line._id };
    }
    assertLineWindow(nextStartsAt, nextEndsAt);
    if (windowChanged) {
      assertNotPast(nextStartsAt, args.allowPastBooking);
    }
    const nextResourceId =
      args.resourceId === undefined
        ? line.resourceId
        : (args.resourceId ?? undefined);
    if (nextResourceId && resourceChanged) {
      await validateResourceForLine(ctx, {
        organizationId: org._id,
        eventTypeId: booking.eventTypeId,
        resourceId: nextResourceId,
        startsAt: nextStartsAt,
        endsAt: nextEndsAt,
        quantity: line.quantity,
        excludeLineId: line._id,
      });
    } else if (nextResourceId && windowChanged) {
      await validateResourceForLine(ctx, {
        organizationId: org._id,
        eventTypeId: booking.eventTypeId,
        resourceId: nextResourceId,
        startsAt: nextStartsAt,
        endsAt: nextEndsAt,
        quantity: line.quantity,
        excludeLineId: line._id,
      });
    }
    const durationMinutes = (nextEndsAt - nextStartsAt) / 60_000;
    let setupFeeCents = line.setupFeeCents;
    let timeCostCents = line.timeCostCents;
    const materialCostCents = line.materialCostCents;
    if (windowChanged) {
      const kind = lineKind(line);
      if (kind === "time") {
        const perUnitTime = timeCostCentsFor({
          rateCents: line.rateCents,
          unitName: line.unitName,
          durationMinutes,
        });
        timeCostCents = requireNonNegativeInt(
          safeMulCents(perUnitTime, quantity, "timeCostCents"),
          "timeCostCents",
        );
      }
      setupFeeCents = line.setupFeeCents;
    }
    const lineTotalCents = safeAddCents(
      safeAddCents(setupFeeCents, timeCostCents, "lineTotalCents"),
      materialCostCents,
      "lineTotalCents",
    );
    await ctx.db.patch("bookingLines", line._id, {
      startsAt: nextStartsAt,
      endsAt: nextEndsAt,
      resourceId: nextResourceId,
      durationMinutes,
      setupFeeCents,
      timeCostCents,
      lineTotalCents,
    });
    const totalCents = await recomputeBookingTotal(ctx, booking);
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "bookingLine.updated",
      targetType: "bookingLine",
      targetId: line._id,
      details: `booking=${booking._id} total=${totalCents}`,
    });
    const fresh = await ctx.db.get("bookingLines", line._id);
    if (!fresh) throw new Error("Booking line vanished");
    return { ...fresh, lineId: fresh._id };
  },
});

export const updateBookingLinePricing = authzMutation({
  args: {
    bookingId: v.id("bookings"),
    lineId: v.id("bookingLines"),
    setupFeeCents: v.number(),
    rateCents: v.number(),
    unitName: v.string(),
    materialsUsed: v.optional(
      v.array(
        v.object({
          materialId: v.id("catalogMaterials"),
          quantityMilli: v.number(),
        }),
      ),
    ),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    const booking = await loadBooking(ctx, args.bookingId, org._id);
    assertBookingLinesEditable(booking);
    const line = await ctx.db.get("bookingLines", args.lineId);
    if (
      !line ||
      line.organizationId !== org._id ||
      line.bookingId !== booking._id
    ) {
      throw new ConvexError("Booking line not found for this booking");
    }
    const quantity = requirePositiveQuantity(line.quantity);
    const perUnitSetupFeeCents = requireNonNegativeInt(
      args.setupFeeCents,
      "setupFeeCents",
    );
    const setupFeeCents = requireNonNegativeInt(
      safeMulCents(perUnitSetupFeeCents, quantity, "setupFeeCents"),
      "setupFeeCents",
    );
    const inputRateCents = requireNonNegativeInt(args.rateCents, "rateCents");
    const durationMinutes = (line.endsAt - line.startsAt) / 60_000;
    const kind = lineKind(line);
    let rateCents: number;
    let unitName: string;
    let timeCostCents: number;
    if (kind === "flat") {
      if (args.unitName !== "unit") {
        throw new ConvexError("Flat booking lines cannot use a time unit");
      }
      if (inputRateCents !== 0) {
        throw new ConvexError("Flat booking lines cannot have a time rate");
      }
      rateCents = 0;
      unitName = "unit";
      timeCostCents = 0;
    } else {
      rateCents = inputRateCents;
      unitName = args.unitName;
      const perUnitTimeCostCents = timeCostCentsFor({
        rateCents,
        unitName,
        durationMinutes,
      });
      timeCostCents = requireNonNegativeInt(
        safeMulCents(perUnitTimeCostCents, quantity, "timeCostCents"),
        "timeCostCents",
      );
    }
    const existingMaterials = await ctx.db
      .query("bookingMaterials")
      .withIndex("by_line", (q) => q.eq("bookingLineId", line._id))
      .collect();
    interface NewMaterialRow {
      materialId: Id<"catalogMaterials">;
      quantityMilli: number;
      unitPriceCents: number;
      costPerUnitCents: number | undefined;
      lineCostCents: number;
    }
    const oldQuantities = new Map<Id<"catalogMaterials">, number>();
    for (const row of existingMaterials) {
      oldQuantities.set(
        row.materialId,
        (oldQuantities.get(row.materialId) ?? 0) + row.quantityMilli,
      );
    }
    let materialCostCents = existingMaterials.reduce(
      (sum, row) => safeAddCents(sum, row.lineCostCents, "materialCostCents"),
      0,
    );
    let newRows: Array<NewMaterialRow> | null = null;
    if (args.materialsUsed !== undefined) {
      const seen = new Set<Id<"catalogMaterials">>();
      newRows = [];
      let materialTotal = 0;
      for (const entry of args.materialsUsed) {
        if (seen.has(entry.materialId)) {
          throw new ConvexError("Duplicate material in materialsUsed");
        }
        seen.add(entry.materialId);
        const quantityMilli = requireNonNegativeInt(
          entry.quantityMilli,
          "quantityMilli",
        );
        const material = await ctx.db.get("catalogMaterials", entry.materialId);
        if (!material || material.organizationId !== org._id) {
          throw new ConvexError("Material not found in this organization");
        }
        const unitPriceCents = requireNonNegativeInt(
          material.unitPriceCents ?? 0,
          "unitPriceCents",
        );
        const product = safeMulCents(
          unitPriceCents,
          quantityMilli,
          "material cost",
        );
        const lineCostCents = safeMoneyCall(() =>
          mulDivRoundHalfUp(product, 1, 1000),
        );
        if (!Number.isSafeInteger(lineCostCents) || lineCostCents < 0) {
          throw new ConvexError("lineCostCents exceeds safe integer range");
        }
        materialTotal = safeAddCents(
          materialTotal,
          lineCostCents,
          "materialCostCents",
        );
        newRows.push({
          materialId: material._id,
          quantityMilli,
          unitPriceCents,
          costPerUnitCents: material.costPerUnitCents,
          lineCostCents,
        });
      }
      materialCostCents = requireNonNegativeInt(
        materialTotal,
        "materialCostCents",
      );
    }
    const newQuantities = new Map<Id<"catalogMaterials">, number>();
    if (newRows) {
      for (const row of newRows) {
        newQuantities.set(row.materialId, row.quantityMilli);
      }
    } else {
      for (const [id, quantity] of oldQuantities) {
        newQuantities.set(id, quantity);
      }
    }
    const materialsChanged =
      newRows !== null &&
      (() => {
        const oldKeys = [...oldQuantities.keys()];
        const newKeys = [...newQuantities.keys()];
        if (oldKeys.length !== newKeys.length) return true;
        return oldKeys.some(
          (id) =>
            !newQuantities.has(id) ||
            oldQuantities.get(id) !== newQuantities.get(id),
        );
      })();
    if (booking.stockConsumed && materialsChanged) {
      throw new ConvexError(
        "Cannot change materials after stock has been consumed",
      );
    }
    if (materialsChanged && booking.stockAllocated && !booking.stockConsumed) {
      const allMaterialIds = new Set<Id<"catalogMaterials">>([
        ...oldQuantities.keys(),
        ...newQuantities.keys(),
      ]);
      for (const materialId of allMaterialIds) {
        const oldQty = oldQuantities.get(materialId) ?? 0;
        const newQty = newQuantities.get(materialId) ?? 0;
        await adjustAllocatedMaterial(
          ctx,
          booking,
          materialId,
          oldQty,
          newQty,
          ctx.actor.profile._id,
        );
      }
    }
    const lineTotalCents = safeAddCents(
      safeAddCents(setupFeeCents, timeCostCents, "lineTotalCents"),
      materialCostCents,
      "lineTotalCents",
    );
    if (newRows) {
      for (const row of existingMaterials) {
        await ctx.db.delete("bookingMaterials", row._id);
      }
      for (const row of newRows) {
        await ctx.db.insert("bookingMaterials", {
          organizationId: org._id,
          bookingLineId: line._id,
          materialId: row.materialId,
          quantityMilli: row.quantityMilli,
          unitPriceCents: row.unitPriceCents,
          costPerUnitCents: row.costPerUnitCents,
          lineCostCents: row.lineCostCents,
        });
      }
    }
    await ctx.db.patch("bookingLines", line._id, {
      setupFeeCents,
      rateCents,
      unitName,
      timeCostCents,
      materialCostCents,
      lineTotalCents,
    });
    const totalCents = await recomputeBookingTotal(ctx, booking);
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "bookingLine.pricingUpdated",
      targetType: "bookingLine",
      targetId: line._id,
      details: `booking=${booking._id} lineTotal=${lineTotalCents} total=${totalCents}`,
    });
    const fresh = await ctx.db.get("bookingLines", line._id);
    if (!fresh) throw new Error("Booking line vanished");
    const freshMaterials = await ctx.db
      .query("bookingMaterials")
      .withIndex("by_line", (q) => q.eq("bookingLineId", line._id))
      .collect();
    return {
      ...fresh,
      lineId: fresh._id,
      materials: freshMaterials,
      totalCents,
    };
  },
});

export const deleteBookingLine = authzMutation({
  args: {
    bookingId: v.id("bookings"),
    lineId: v.id("bookingLines"),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    const booking = await loadBooking(ctx, args.bookingId, org._id);
    assertBookingLinesEditable(booking);
    const line = await ctx.db.get("bookingLines", args.lineId);
    if (
      !line ||
      line.organizationId !== org._id ||
      line.bookingId !== booking._id
    ) {
      throw new ConvexError("Booking line not found for this booking");
    }
    const materialRows = await ctx.db
      .query("bookingMaterials")
      .withIndex("by_line", (q) => q.eq("bookingLineId", line._id))
      .collect();
    if (booking.stockAllocated && !booking.stockConsumed) {
      for (const row of materialRows) {
        if (row.quantityMilli <= 0) continue;
        const material = await ctx.db.get("catalogMaterials", row.materialId);
        if (!material || material.organizationId !== booking.organizationId) {
          continue;
        }
        const base = `booking:${booking._id}:material:${row.materialId}`;
        const finalRef = await stockReference(ctx, row.materialId, base);
        await applyStockDelta(ctx, {
          material,
          deltaMilli: row.quantityMilli,
          reason: "restore",
          actorProfileId: ctx.actor.profile._id,
          referenceId: `${finalRef}:release`,
        });
      }
    }
    for (const row of materialRows) {
      await ctx.db.delete("bookingMaterials", row._id);
    }
    await ctx.db.delete("bookingLines", line._id);
    const totalCents = await recomputeBookingTotal(ctx, booking);
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "bookingLine.deleted",
      targetType: "bookingLine",
      targetId: line._id,
      details: `booking=${booking._id} total=${totalCents}`,
    });
    return { deleted: true as const, totalCents };
  },
});
