// Phase 3 bookings: generic booking creation (priced lines frozen at
// booking time, optional occurrence seat via sessionId FK), read models,
// staff assignment, and detail edits. Lifecycle transitions live in
// lifecycle.ts; payments in payments.ts.
import { ConvexError, v } from "convex/values";
import {
  canFitQuantity,
  isWeekdayAllowed,
  type QuantifiedWindow,
} from "../../shared/availability";
import { validateForm } from "../../shared/forms";
import {
  assertCents,
  mulDivRoundHalfUp,
  safeAddMoney,
  safeMulMoney,
} from "../../shared/money";
import { hasPlatformPrivilege } from "../../shared/policy";
import { quotePriceBook } from "../../shared/pricingEngine";
import { wallPartsAt } from "../../shared/zonedTime";
import type { Doc, Id } from "../_generated/dataModel";
import { FILE_CATEGORIES } from "../constants";
import {
  isModerationStaff,
  MODERATION_LIMITS,
  normalizeBoundedText,
  sameTextList,
  stripModerationMetadata,
} from "../content/moderation";
import {
  bookingModerationTexts,
  enqueueTargetModeration,
  isPubliclyVisibleModeration,
} from "../content/moderationQueue";
import { createRegistrationRecord } from "../events/registrations";
import {
  claimGatewayFileIds,
  releaseGatewayFileClaims,
} from "../filesGateway/claims";
import { writeAudit } from "../lib/audit";
import {
  authzMutation,
  authzQuery,
  getMembership,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import { isSuspendedProfile } from "../lib/profileHelpers";
import { type BookingActorKind, transitionBooking } from "./lifecycle";
import { emitDomainEvent } from "./outbox";
import {
  kernelBookWithRowUnits,
  loadBookingPriceBook,
  pricingVariantForStorage,
  timeTermsForSelection,
} from "./servicePricing";

export async function loadBooking(
  ctx: {
    db:
      | import("../_generated/server").QueryCtx["db"]
      | import("../_generated/server").MutationCtx["db"];
  },
  bookingId: Id<"bookings">,
  organizationId: Id<"organizations">,
): Promise<Doc<"bookings">> {
  const booking = await ctx.db.get("bookings", bookingId);
  if (!booking || booking.organizationId !== organizationId) {
    throw new ConvexError("Booking not found in this organization");
  }
  return booking;
}

function isOrgAdminRole(orgRole: string | null): boolean {
  return orgRole === "owner" || orgRole === "admin";
}

function actorKindFor(
  actor: import("../lib/authz").Actor,
  booking: Doc<"bookings">,
): BookingActorKind {
  // Participants acting on their own booking are always "participant",
  // even if they also hold a staff role (least-privilege, blocks self-approval).
  if (booking.participantProfileId === actor.profile._id) return "participant";
  if (actor.orgRole === "owner") return "owner";
  if (actor.orgRole === "admin") return "admin";
  if (actor.orgRole === "staff") return "staff";
  return "participant";
}

const materialLineArg = v.object({
  materialId: v.id("catalogMaterials"),
  quantityMilli: v.number(),
});

const DAY_MS = 86_400_000;
const MAX_LINE_DURATION_MS = 31 * DAY_MS;
const MAX_CAPACITY_WINDOWS = 1000;
const MAX_OVERLAP_LINES = 1000;
const MAX_EPOCH_MS = 8_640_000_000_000_000;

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

function weekdayAtTimestamp(timestamp: number, timeZone: string): number {
  const wall = wallPartsAt(timestamp, timeZone);
  return new Date(Date.UTC(wall.year, wall.month - 1, wall.day)).getUTCDay();
}

function assertAvailableDayForEventType(
  eventType: Doc<"eventTypes">,
  startsAt: number,
): void {
  if (!eventType.availableDays?.length) return;
  const weekday = weekdayAtTimestamp(startsAt, eventType.timeZone);
  if (!isWeekdayAllowed(weekday, eventType.availableDays)) {
    throw new ConvexError(
      "Selected date falls on an unavailable day for this service.",
    );
  }
}

async function resolveClientRequestBooking(
  ctx: { db: import("../_generated/server").MutationCtx["db"] },
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    clientRequestId: string;
  },
): Promise<Doc<"bookings"> | null> {
  const exact = await ctx.db
    .query("bookings")
    .withIndex("by_org_creator_client_request", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("createdByProfileId", args.actorProfileId)
        .eq("clientRequestId", args.clientRequestId),
    )
    .first();
  if (exact) return exact;
  const rows = await ctx.db
    .query("bookings")
    .withIndex("by_org_client_request", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("clientRequestId", args.clientRequestId),
    )
    .take(20);
  const legacy = rows.find((row) => row.createdByProfileId === undefined);
  if (legacy) {
    if (legacy.participantProfileId !== args.actorProfileId) {
      throw new ConvexError(
        "clientRequestId is already used by another booking",
      );
    }
    return legacy;
  }
  if (rows.length > 0) {
    throw new ConvexError("clientRequestId is already used by another booking");
  }
  return null;
}

async function registrationStatusForParticipant(
  ctx: { db: import("../_generated/server").MutationCtx["db"] },
  booking: Doc<"bookings">,
  participantProfileId: Id<"userProfile">,
): Promise<string | null> {
  if (!booking.occurrenceId) return null;
  const registrations = await ctx.db
    .query("registrations")
    .withIndex("by_occurrence_participant", (q) =>
      q
        .eq("occurrenceId", booking.occurrenceId as Id<"occurrences">)
        .eq("participantProfileId", participantProfileId),
    )
    .take(101);
  return registrations.find((r) => r.status !== "cancelled")?.status ?? null;
}

const BOOKING_STATUS_ORDER = [
  "pending",
  "approved",
  "rejected",
  "completed",
  "cancelled",
  "paid",
  "claimed",
] as const;

function compareBookingsNewestFirst(
  a: Doc<"bookings">,
  b: Doc<"bookings">,
): number {
  if (a._creationTime !== b._creationTime) {
    return b._creationTime - a._creationTime;
  }
  return a._id < b._id ? 1 : a._id > b._id ? -1 : 0;
}

export const createBooking = authzMutation({
  rateLimit: "createBooking",
  args: {
    kind: v.union(
      v.literal("event"),
      v.literal("service_job"),
      v.literal("resource_booking"),
    ),
    eventTypeId: v.optional(v.id("eventTypes")),
    occurrenceId: v.optional(v.id("occurrences")),
    participantProfileId: v.optional(v.id("userProfile")),
    title: v.string(),
    description: v.string(),
    notes: v.optional(v.string()),
    formResponses: v.optional(v.string()),
    clientRequestId: v.optional(v.string()),
    lines: v.array(
      v.object({
        itemId: v.string(),
        variant: v.optional(v.string()),
        quantity: v.optional(v.number()),
        startsAt: v.number(),
        endsAt: v.number(),
        resourceId: v.optional(v.id("catalogResources")),
        materials: v.optional(v.array(materialLineArg)),
      }),
    ),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "booking.create");
    const title = normalizeBoundedText(
      args.title,
      "title",
      MODERATION_LIMITS.maxTitleLength,
    );
    const description = normalizeBoundedText(
      args.description,
      "description",
      MODERATION_LIMITS.maxDescriptionLength,
    );
    const notes =
      args.notes !== undefined
        ? normalizeBoundedText(
            args.notes,
            "notes",
            MODERATION_LIMITS.maxNotesLength,
          )
        : "";
    const formResponses =
      args.formResponses !== undefined
        ? normalizeBoundedText(
            args.formResponses,
            "formResponses",
            MODERATION_LIMITS.maxFormResponsesLength,
          )
        : undefined;
    const clientRequestId = args.clientRequestId?.trim() || undefined;

    if (clientRequestId) {
      const existing = await resolveClientRequestBooking(ctx, {
        organizationId: org._id,
        actorProfileId: ctx.actor.profile._id,
        clientRequestId,
      });
      if (existing) {
        const registrationStatus = await registrationStatusForParticipant(
          ctx,
          existing,
          existing.participantProfileId,
        );
        return {
          bookingId: existing._id,
          totalCents: existing.totalCents,
          registrationStatus,
          deduplicated: true,
        };
      }
    }

    const isStaffTier =
      ctx.actor.orgRole === "owner" ||
      ctx.actor.orgRole === "admin" ||
      ctx.actor.orgRole === "staff";
    const participantProfileId =
      args.participantProfileId ?? ctx.actor.profile._id;
    if (
      participantProfileId !== ctx.actor.profile._id &&
      !isStaffTier &&
      !hasPlatformPrivilege(ctx.actor.profile.privileges, "platform.admin")
    ) {
      throw new ConvexError(
        "Forbidden: only staff can book for another participant",
      );
    }
    const participantMembership = await getMembership(
      ctx,
      org._id,
      participantProfileId,
    );
    if (participantMembership?.status !== "active") {
      throw new ConvexError(
        "Participant is not an active member of this organization",
      );
    }
    const participantProfile = await ctx.db.get(
      "userProfile",
      participantProfileId,
    );
    if (!participantProfile) {
      throw new ConvexError("Participant profile not found");
    }
    if (isSuspendedProfile(participantProfile)) {
      throw new ConvexError("Participant account is suspended");
    }

    let eventType: Doc<"eventTypes"> | null = null;
    if (args.eventTypeId) {
      eventType = await ctx.db.get("eventTypes", args.eventTypeId);
      if (!eventType || eventType.organizationId !== org._id) {
        throw new ConvexError("Event type not found in this organization");
      }
      if (eventType.status !== "active") {
        throw new ConvexError("Event type is archived");
      }
      if (eventType.availability === "unavailable") {
        throw new ConvexError("Service is currently unavailable for booking.");
      }
      if (!isPubliclyVisibleModeration(eventType.moderationStatus)) {
        throw new ConvexError("Event type is not available");
      }
      if (
        eventType.visibility === "private" &&
        !(
          ctx.actor.orgRole === "owner" ||
          ctx.actor.orgRole === "admin" ||
          ctx.actor.orgRole === "staff"
        )
      ) {
        throw new ConvexError("Forbidden: this event type is private");
      }
    }

    let occurrence: Doc<"occurrences"> | null = null;
    if (args.occurrenceId) {
      occurrence = await ctx.db.get("occurrences", args.occurrenceId);
      if (!occurrence || occurrence.organizationId !== org._id) {
        throw new ConvexError("Occurrence not found in this organization");
      }
      if (args.kind !== "event") {
        throw new ConvexError("occurrenceId is only valid for event bookings");
      }
      if (occurrence.status !== "scheduled") {
        throw new ConvexError("Occurrence is not open for registration");
      }
      if (occurrence.startsAt <= Date.now()) {
        throw new ConvexError("Occurrence has already started");
      }
      if (args.eventTypeId && occurrence.eventTypeId !== args.eventTypeId) {
        throw new ConvexError(
          "Occurrence does not belong to the given event type",
        );
      }
      eventType = await ctx.db.get("eventTypes", occurrence.eventTypeId);
      if (!eventType || eventType.organizationId !== org._id) {
        throw new ConvexError("Event type not found");
      }
      if (eventType.status !== "active") {
        throw new ConvexError("Event type is archived");
      }
      if (eventType.availability === "unavailable") {
        throw new ConvexError("Service is currently unavailable for booking.");
      }
      if (!isPubliclyVisibleModeration(eventType.moderationStatus)) {
        throw new ConvexError("Event type is not available");
      }
      if (
        eventType.visibility === "private" &&
        !(
          ctx.actor.orgRole === "owner" ||
          ctx.actor.orgRole === "admin" ||
          ctx.actor.orgRole === "staff"
        )
      ) {
        throw new ConvexError("Forbidden: this event is private");
      }
    }

    // Pricing: freeze line snapshots from the event type's price book.
    let kernelBook = null as ReturnType<typeof kernelBookWithRowUnits> | null;
    if (eventType?.priceBookId) {
      if (args.lines.length === 0) {
        throw new ConvexError(
          "Priced bookings require at least one booking line",
        );
      }
      const book = await ctx.db.get("priceBooks", eventType.priceBookId);
      if (
        !book ||
        book.organizationId !== org._id ||
        book.status !== "active"
      ) {
        throw new ConvexError("Event type price book is unavailable");
      }
      const rows = await ctx.db
        .query("priceItems")
        .withIndex("by_book", (q) => q.eq("priceBookId", book._id))
        .collect();
      kernelBook = kernelBookWithRowUnits(book, rows);
    } else if (args.lines.length > 0) {
      throw new ConvexError(
        "Priced booking lines require an event type with an active price book",
      );
    }

    interface PreparedLine {
      itemId: string;
      variant?: string;
      kind: "flat" | "time";
      quantity: number;
      startsAt: number;
      endsAt: number;
      resourceId?: Id<"catalogResources">;
      setupFeeCents: number;
      timeCostCents: number;
      materialCostCents: number;
      lineTotalCents: number;
      rateCents: number;
      unitName: string;
      durationMinutes: number;
      materials: Array<{
        material: Doc<"catalogMaterials">;
        quantityMilli: number;
        unitPriceCents: number;
        lineCostCents: number;
      }>;
    }
    const prepared: PreparedLine[] = [];
    const preparedQuantifiedByResource = new Map<
      Id<"catalogResources">,
      QuantifiedWindow[]
    >();
    const bookingStatusCache = new Map<Id<"bookings">, string | null>();

    for (const line of args.lines) {
      if (
        !Number.isSafeInteger(line.startsAt) ||
        !Number.isSafeInteger(line.endsAt) ||
        Math.abs(line.startsAt) > MAX_EPOCH_MS ||
        Math.abs(line.endsAt) > MAX_EPOCH_MS
      ) {
        throw new ConvexError(
          "Booking line timestamps must be epoch-ms safe integers within Date range",
        );
      }
      if (line.endsAt <= line.startsAt) {
        throw new ConvexError("Booking line end must be after start");
      }
      const durationMs = line.endsAt - line.startsAt;
      if (!Number.isSafeInteger(durationMs)) {
        throw new ConvexError("Booking line duration is out of range");
      }
      if (durationMs > MAX_LINE_DURATION_MS) {
        throw new ConvexError("Booking line duration must not exceed 31 days");
      }
      if (line.startsAt < Date.now()) {
        throw new ConvexError("Cannot book a date or time in the past.");
      }
      if (
        line.quantity !== undefined &&
        (!Number.isSafeInteger(line.quantity) || line.quantity < 1)
      ) {
        throw new ConvexError(
          "Booking line quantity must be a positive integer",
        );
      }
      if (
        occurrence &&
        (line.startsAt !== occurrence.startsAt ||
          line.endsAt !== occurrence.endsAt)
      ) {
        throw new ConvexError(
          "Booking line window must match the occurrence window",
        );
      }
      const durationMinutes = durationMs / 60_000;
      const seenMaterials = new Set<Id<"catalogMaterials">>();
      for (const m of line.materials ?? []) {
        if (!Number.isSafeInteger(m.quantityMilli) || m.quantityMilli < 1) {
          throw new ConvexError(
            "Material quantityMilli must be a positive integer",
          );
        }
        if (seenMaterials.has(m.materialId)) {
          throw new ConvexError("Duplicate material in booking line");
        }
        seenMaterials.add(m.materialId);
      }

      const materials = [];
      for (const m of line.materials ?? []) {
        const material = await ctx.db.get("catalogMaterials", m.materialId);
        if (!material || material.organizationId !== org._id) {
          throw new ConvexError("Material not found in this organization");
        }
        const unitPriceCents = material.unitPriceCents ?? 0;
        const lineCostCents = safeMoneyCall(() =>
          mulDivRoundHalfUp(
            safeMulMoney(unitPriceCents, m.quantityMilli, "material cost"),
            1,
            1000,
          ),
        );
        materials.push({
          material,
          quantityMilli: m.quantityMilli,
          unitPriceCents,
          lineCostCents,
        });
      }

      const occurrenceOwnsResource =
        !!args.occurrenceId &&
        !!occurrence &&
        !!line.resourceId &&
        occurrence.resourceIds.includes(line.resourceId);
      if (line.resourceId && !occurrenceOwnsResource) {
        const resource = await ctx.db.get("catalogResources", line.resourceId);
        if (!resource || resource.organizationId !== org._id) {
          throw new ConvexError("Resource not found in this organization");
        }
        if (resource.status !== "available") {
          throw new ConvexError(
            `Resource ${resource.name} is ${resource.status}`,
          );
        }
        const window = { startTime: line.startsAt, endTime: line.endsAt };
        const existingLines = await ctx.db
          .query("bookingLines")
          .withIndex("by_resource_start", (q) =>
            q
              .eq("resourceId", resource._id)
              .gte("startsAt", line.startsAt - 32 * 86_400_000)
              .lt("startsAt", line.endsAt),
          )
          .take(MAX_CAPACITY_WINDOWS + 1);
        if (existingLines.length > MAX_CAPACITY_WINDOWS) {
          throw new ConvexError(
            "Too many resource bookings to validate capacity for this window",
          );
        }
        const quantified: QuantifiedWindow[] = [];
        for (const existingLine of existingLines) {
          if (existingLine.organizationId !== org._id) continue;
          if (
            existingLine.startsAt >= line.endsAt ||
            existingLine.endsAt <= line.startsAt
          ) {
            continue;
          }
          let ownerStatus = bookingStatusCache.get(existingLine.bookingId);
          if (ownerStatus === undefined) {
            const owner = await ctx.db.get("bookings", existingLine.bookingId);
            ownerStatus =
              owner && owner.organizationId === org._id ? owner.status : null;
            bookingStatusCache.set(existingLine.bookingId, ownerStatus);
          }
          if (
            ownerStatus === null ||
            ownerStatus === "cancelled" ||
            ownerStatus === "rejected"
          ) {
            continue;
          }
          quantified.push({
            startTime: existingLine.startsAt,
            endTime: existingLine.endsAt,
            quantity: existingLine.quantity,
          });
        }
        // Earlier lines in this same request also consume capacity.
        for (const priorWindow of preparedQuantifiedByResource.get(
          resource._id,
        ) ?? []) {
          quantified.push(priorWindow);
        }
        // Occurrences using this resource also consume pool capacity.
        const occs = await ctx.db
          .query("occurrences")
          .withIndex("by_org_start", (q) =>
            q
              .eq("organizationId", org._id)
              .gte("startsAt", line.startsAt - 32 * 86_400_000)
              .lt("startsAt", line.endsAt),
          )
          .take(MAX_CAPACITY_WINDOWS + 1);
        if (occs.length > MAX_CAPACITY_WINDOWS) {
          throw new ConvexError(
            "Too many occurrence windows to validate resource capacity",
          );
        }
        for (const o of occs) {
          if (
            o.status === "scheduled" &&
            o.resourceIds.includes(resource._id) &&
            o.startsAt < line.endsAt &&
            line.startsAt < o.endsAt
          ) {
            quantified.push({
              startTime: o.startsAt,
              endTime: o.endsAt,
              quantity: 1,
            });
          }
        }
        if (
          !canFitQuantity(
            quantified,
            window,
            line.quantity ?? 1,
            resource.quantityTotal,
          )
        ) {
          throw new ConvexError(
            `Resource ${resource.name} is over capacity for the requested window`,
          );
        }
      }

      if (!kernelBook)
        throw new ConvexError("No price book available for line pricing");
      const kernelItem = kernelBook.items.find((i) => i.id === line.itemId);
      if (!kernelItem) {
        throw new ConvexError(`Unknown price item: ${line.itemId}`);
      }
      if (line.variant && line.variant !== "Default") {
        const variantExists = (kernelItem.variants ?? []).some(
          (v) => v.name === line.variant,
        );
        if (!variantExists) {
          throw new ConvexError(
            `Unknown price variant ${line.variant} for item ${line.itemId}`,
          );
        }
      }
      if (eventType && kernelItem.kind === "time") {
        assertAvailableDayForEventType(eventType, line.startsAt);
        if (!args.occurrenceId) {
          await assertNoOverlappingBookingLines(ctx, {
            organizationId: org._id,
            eventTypeId: eventType._id,
            startTime: line.startsAt,
            endTime: line.endsAt,
          });
        }
      }
      let quote: ReturnType<typeof quotePriceBook>;
      try {
        quote = quotePriceBook(kernelBook, {
          selections: [
            {
              itemId: line.itemId,
              variant: line.variant,
              quantity: line.quantity,
              durationMinutes,
              materials: materials.map((m) => ({
                unitPriceCents: m.unitPriceCents,
                quantityMilli: m.quantityMilli,
              })),
            },
          ],
        });
      } catch (e) {
        throw new ConvexError(
          `Pricing failed: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      const qLine = quote.lines[0];
      if (!qLine) throw new ConvexError("Pricing failed for booking line");
      if (line.resourceId) {
        const arr = preparedQuantifiedByResource.get(line.resourceId) ?? [];
        arr.push({
          startTime: line.startsAt,
          endTime: line.endsAt,
          quantity: qLine.quantity,
        });
        preparedQuantifiedByResource.set(line.resourceId, arr);
      }
      // Quote base/time components are per-unit; booking line rows store
      // quantity-scaled component totals so setup + time + materials sums to
      // lineTotalCents. Material cost is already the total for the selection.
      const setupFeeCents = safeMulCents(
        qLine.baseFeeCents,
        qLine.quantity,
        "setupFeeCents",
      );
      const timeCostCents = safeMulCents(
        qLine.timeCostCents,
        qLine.quantity,
        "timeCostCents",
      );
      const materialCostCents = requireSafeCents(
        qLine.materialCostCents,
        "materialCostCents",
      );
      const lineTotalCents = requireSafeCents(
        qLine.lineTotalCents,
        "lineTotalCents",
      );
      if (
        safeAddCents(
          safeAddCents(setupFeeCents, timeCostCents, "lineTotalCents"),
          materialCostCents,
          "lineTotalCents",
        ) !== lineTotalCents
      ) {
        throw new ConvexError(
          "Booking line components do not match the quoted line total",
        );
      }
      const normalizedVariant =
        line.variant && line.variant !== "Default" ? line.variant : undefined;
      const timeItem = kernelItem.kind === "time" ? kernelItem : null;
      const variant =
        timeItem && normalizedVariant
          ? timeItem.variants?.find((v) => v.name === normalizedVariant)
          : undefined;
      const rateCents = timeItem
        ? variant
          ? variant.timeRateCents
          : timeItem.timeRateCents
        : 0;
      const unitName = timeItem
        ? (variant?.unitName ?? timeItem.unitName)
        : "unit";
      prepared.push({
        itemId: line.itemId,
        variant: line.variant,
        kind: kernelItem.kind,
        quantity: qLine.quantity,
        startsAt: line.startsAt,
        endsAt: line.endsAt,
        resourceId: line.resourceId,
        setupFeeCents,
        timeCostCents,
        materialCostCents,
        lineTotalCents,
        rateCents,
        unitName,
        durationMinutes,
        materials,
      });
    }

    const totalCents = prepared.reduce(
      (sum, line) => safeAddCents(sum, line.lineTotalCents, "booking total"),
      0,
    );

    const bookingId = await ctx.db.insert("bookings", {
      organizationId: org._id,
      kind: args.kind,
      eventTypeId: args.eventTypeId ?? eventType?._id,
      occurrenceId: args.occurrenceId,
      participantProfileId,
      title,
      description,
      notes,
      status: "pending",
      formResponses,
      clientRequestId,
      createdByProfileId: ctx.actor.profile._id,
      totalCents,
      totalPaidCents: 0,
      stockAllocated: false,
    });

    for (const line of prepared) {
      const lineId = await ctx.db.insert("bookingLines", {
        organizationId: org._id,
        bookingId,
        itemId: line.itemId,
        variantName: line.variant,
        kind: line.kind,
        description: line.itemId,
        startsAt: line.startsAt,
        endsAt: line.endsAt,
        resourceId: line.resourceId,
        quantity: line.quantity,
        setupFeeCents: line.setupFeeCents,
        timeCostCents: line.timeCostCents,
        materialCostCents: line.materialCostCents,
        lineTotalCents: line.lineTotalCents,
        rateCents: line.rateCents,
        unitName: line.unitName,
        durationMinutes: line.durationMinutes,
      });
      for (const m of line.materials) {
        await ctx.db.insert("bookingMaterials", {
          organizationId: org._id,
          bookingLineId: lineId,
          materialId: m.material._id,
          quantityMilli: m.quantityMilli,
          unitPriceCents: m.unitPriceCents,
          costPerUnitCents: m.material.costPerUnitCents,
          lineCostCents: m.lineCostCents,
        });
      }
    }

    let registrationStatus: string | null = null;
    if (occurrence && eventType) {
      const created = await createRegistrationRecord(ctx, {
        occurrence,
        eventType,
        participantProfileId,
        formResponses,
        actorProfileId: ctx.actor.profile._id,
      });
      registrationStatus = created.status;
    }

    await emitDomainEvent(ctx, {
      organizationId: org._id,
      aggregateType: "booking",
      aggregateId: bookingId,
      eventType: "booking.created",
      payload: { bookingId, kind: args.kind, totalCents, registrationStatus },
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "booking.created",
      targetType: "booking",
      targetId: bookingId,
      details: `${args.kind} total=${totalCents} participant=${participantProfileId}`,
    });
    await enqueueTargetModeration(ctx, {
      organizationId: org._id,
      targetType: "booking",
      targetId: bookingId,
      texts: bookingModerationTexts({
        title,
        description,
        notes,
        formResponses,
      }),
    });
    return { bookingId, totalCents, registrationStatus };
  },
});

const legacyBookingStatusArg = v.union(
  v.literal("pending"),
  v.literal("Pending"),
  v.literal("approved"),
  v.literal("Approved"),
  v.literal("rejected"),
  v.literal("Rejected"),
  v.literal("completed"),
  v.literal("Completed"),
  v.literal("cancelled"),
  v.literal("Cancelled"),
  v.literal("paid"),
  v.literal("Paid"),
  v.literal("claimed"),
  v.literal("Claimed"),
);

function normalizeLegacyBookingStatus(
  status: string,
): Doc<"bookings">["status"] {
  const normalized = status.trim().toLowerCase();
  if (
    normalized === "pending" ||
    normalized === "approved" ||
    normalized === "rejected" ||
    normalized === "completed" ||
    normalized === "cancelled" ||
    normalized === "paid" ||
    normalized === "claimed"
  ) {
    return normalized;
  }
  throw new ConvexError(`Unknown booking status: ${status}`);
}

function requireSafeCents(value: number, field: string): number {
  try {
    return assertCents(value, field);
  } catch (e) {
    throw new ConvexError(e instanceof Error ? e.message : String(e));
  }
}

function safeQuote(
  kernelBook: ReturnType<typeof kernelBookWithRowUnits>,
  args: {
    itemId: string;
    variant: string | null;
    durationMinutes: number;
  },
) {
  try {
    const quote = quotePriceBook(kernelBook, {
      selections: [
        {
          itemId: args.itemId,
          variant: args.variant ?? undefined,
          quantity: 1,
          durationMinutes: args.durationMinutes,
        },
      ],
    });
    const line = quote.lines[0];
    if (!line) throw new Error("Pricing failed for booking line");
    return line;
  } catch (e) {
    throw new ConvexError(
      `Pricing failed: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

async function assertNoOverlappingBookingLines(
  ctx: { db: import("../_generated/server").MutationCtx["db"] },
  args: {
    organizationId: Id<"organizations">;
    eventTypeId: Id<"eventTypes">;
    startTime: number;
    endTime: number;
  },
): Promise<void> {
  // Window-scoped scan over booking lines using the org+startsAt index. A
  // line can start up to MAX_LINE_DURATION_MS before the requested start and
  // still overlap it. Overflow is an explicit error rather than a silent cap.
  const lines = await ctx.db
    .query("bookingLines")
    .withIndex("by_org_start", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .gte("startsAt", args.startTime - MAX_LINE_DURATION_MS)
        .lt("startsAt", args.endTime),
    )
    .take(MAX_OVERLAP_LINES + 1);
  if (lines.length > MAX_OVERLAP_LINES) {
    throw new ConvexError(
      "Too many booking lines in this window to verify availability",
    );
  }
  const bookingCache = new Map<Id<"bookings">, Doc<"bookings"> | null>();
  for (const line of lines) {
    if (line.organizationId !== args.organizationId) continue;
    if (line.startsAt >= args.endTime || line.endsAt <= args.startTime) {
      continue;
    }
    let booking = bookingCache.get(line.bookingId);
    if (booking === undefined) {
      booking = await ctx.db.get("bookings", line.bookingId);
      bookingCache.set(line.bookingId, booking);
    }
    if (!booking || booking.organizationId !== args.organizationId) continue;
    if (booking.eventTypeId !== args.eventTypeId) continue;
    if (booking.status === "cancelled" || booking.status === "rejected") {
      continue;
    }
    throw new ConvexError("This timeslot is already booked.");
  }
}

export const createBookingFromService = authzMutation({
  rateLimit: "createServiceBooking",
  args: {
    eventTypeId: v.id("eventTypes"),
    name: v.string(),
    description: v.string(),
    notes: v.string(),
    fulfillmentMode: v.union(
      v.literal("self-service"),
      v.literal("full-service"),
    ),
    material: v.union(v.literal("provide-own"), v.literal("buy-from-lab")),
    materialIds: v.optional(v.array(v.id("catalogMaterials"))),
    pricing: v.string(),
    fileIds: v.optional(v.array(v.id("fileRecords"))),
    formResponses: v.optional(
      v.union(v.string(), v.record(v.string(), v.any())),
    ),
    booking: v.object({
      startTime: v.number(),
      endTime: v.number(),
      date: v.optional(v.number()),
    }),
    occurrenceId: v.optional(v.id("occurrences")),
    clientRequestId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "booking.create");
    const name = normalizeBoundedText(
      args.name,
      "name",
      MODERATION_LIMITS.maxTitleLength,
    );
    const description = normalizeBoundedText(
      args.description,
      "description",
      MODERATION_LIMITS.maxDescriptionLength,
    );
    const notes = normalizeBoundedText(
      args.notes,
      "notes",
      MODERATION_LIMITS.maxNotesLength,
    );
    const clientRequestId =
      args.clientRequestId !== undefined
        ? args.clientRequestId.trim() || undefined
        : undefined;
    let formResponses: string | undefined;
    if (typeof args.formResponses === "string") {
      formResponses = normalizeBoundedText(
        args.formResponses,
        "formResponses",
        MODERATION_LIMITS.maxFormResponsesLength,
      );
    } else if (args.formResponses !== undefined) {
      if (
        args.formResponses === null ||
        typeof args.formResponses !== "object" ||
        Array.isArray(args.formResponses)
      ) {
        throw new ConvexError("formResponses must be a string or JSON object");
      }
      formResponses = normalizeBoundedText(
        JSON.stringify(args.formResponses),
        "formResponses",
        MODERATION_LIMITS.maxFormResponsesLength,
      );
    }
    if (clientRequestId) {
      const existing = await resolveClientRequestBooking(ctx, {
        organizationId: org._id,
        actorProfileId: ctx.actor.profile._id,
        clientRequestId,
      });
      if (existing) {
        const registrationStatus = await registrationStatusForParticipant(
          ctx,
          existing,
          existing.participantProfileId,
        );
        return {
          bookingId: existing._id,
          totalCents: existing.totalCents,
          registrationStatus,
          deduplicated: true,
        };
      }
    }

    const eventType = await ctx.db.get("eventTypes", args.eventTypeId);
    if (!eventType || eventType.organizationId !== org._id) {
      throw new ConvexError("Event type not found in this organization");
    }
    if (eventType.status !== "active") {
      throw new ConvexError("Event type is archived");
    }
    if (eventType.availability === "unavailable") {
      throw new ConvexError("Service is currently unavailable for booking.");
    }
    if (!isPubliclyVisibleModeration(eventType.moderationStatus)) {
      throw new ConvexError("Event type is not available");
    }
    const isStaffTier =
      ctx.actor.orgRole === "owner" ||
      ctx.actor.orgRole === "admin" ||
      ctx.actor.orgRole === "staff";
    if (eventType.visibility === "private" && !isStaffTier) {
      throw new ConvexError("Forbidden: this event type is private");
    }
    const { startTime, endTime } = args.booking;
    if (
      !Number.isSafeInteger(startTime) ||
      !Number.isSafeInteger(endTime) ||
      Math.abs(startTime) > MAX_EPOCH_MS ||
      Math.abs(endTime) > MAX_EPOCH_MS
    ) {
      throw new ConvexError(
        "booking startTime and endTime must be epoch-ms safe integers within Date range",
      );
    }
    if (endTime <= startTime) {
      throw new ConvexError("End time must be after start time.");
    }
    const requestedDurationMs = endTime - startTime;
    if (
      !Number.isSafeInteger(requestedDurationMs) ||
      requestedDurationMs > MAX_LINE_DURATION_MS
    ) {
      throw new ConvexError("Booking duration must not exceed 31 days");
    }

    const priceBook = await loadBookingPriceBook(ctx, {
      organizationId: org._id,
      priceBookId: eventType.priceBookId,
      pricingVariant: args.pricing,
      requireActive: true,
    });
    const pricingKind = priceBook.kernelItem.kind;
    if (pricingKind === "time") {
      assertAvailableDayForEventType(eventType, startTime);
    }

    const fileIds = [...new Set(args.fileIds ?? [])];
    if (fileIds.length > 0) {
      const allowedMimes = eventType.fileTypes?.length
        ? eventType.fileTypes.flatMap(
            (category) => FILE_CATEGORIES[category] ?? [category],
          )
        : null;
      for (const fileId of fileIds) {
        const record = await ctx.db.get("fileRecords", fileId);
        if (!record) {
          throw new ConvexError("Uploaded file not found");
        }
        if (allowedMimes && !allowedMimes.includes(record.mimeType)) {
          throw new ConvexError(
            `File type "${record.mimeType}" is not allowed for this service.`,
          );
        }
      }
    }

    const materialIds = [...new Set(args.materialIds ?? [])];
    const materialDocs: Array<Doc<"catalogMaterials">> = [];
    for (const materialId of materialIds) {
      const material = await ctx.db.get("catalogMaterials", materialId);
      if (!material || material.organizationId !== org._id) {
        throw new ConvexError("Material not found in this organization");
      }
      materialDocs.push(material);
    }

    const durationMinutes = (endTime - startTime) / 60_000;
    const pricingVariant = pricingVariantForStorage(args.pricing);
    const actorIsPlatformAdmin = hasPlatformPrivilege(
      ctx.actor.profile.privileges,
      "platform.admin",
    );
    const claimAndAttachFiles = async (bookingId: Id<"bookings">) => {
      if (fileIds.length === 0) return;
      const claimed = await claimGatewayFileIds(ctx, {
        fileIds,
        claimedByType: "booking",
        claimedById: String(bookingId),
        actorProfileId: ctx.actor.profile._id,
        allowedUploaderProfileIds: [ctx.actor.profile._id],
        actorIsPlatformAdmin,
        organizationId: org._id,
      });
      await ctx.db.patch("bookings", bookingId, {
        attachmentFileIds: claimed.map((entry) => entry.fileId),
      });
    };
    const insertLineMaterials = async (lineId: Id<"bookingLines">) => {
      for (const material of materialDocs) {
        await ctx.db.insert("bookingMaterials", {
          organizationId: org._id,
          bookingLineId: lineId,
          materialId: material._id,
          quantityMilli: 0,
          unitPriceCents: material.unitPriceCents ?? 0,
          costPerUnitCents: material.costPerUnitCents,
          lineCostCents: 0,
        });
      }
    };

    if (pricingKind === "flat") {
      let occurrence: Doc<"occurrences"> | null = null;
      if (args.occurrenceId) {
        occurrence = await ctx.db.get("occurrences", args.occurrenceId);
        if (
          !occurrence ||
          occurrence.organizationId !== org._id ||
          occurrence.eventTypeId !== eventType._id
        ) {
          throw new ConvexError(
            "Occurrence not found for this event type in this organization",
          );
        }
        if (occurrence.startsAt !== startTime) {
          throw new ConvexError(
            "Occurrence does not match the requested start time",
          );
        }
        if (occurrence.status !== "scheduled") {
          throw new ConvexError("Occurrence is not open for registration");
        }
      } else {
        const candidates = await ctx.db
          .query("occurrences")
          .withIndex("by_type_start", (q) =>
            q.eq("eventTypeId", eventType._id).eq("startsAt", startTime),
          )
          .collect();
        occurrence =
          candidates.find(
            (row) =>
              row.organizationId === org._id && row.status === "scheduled",
          ) ?? null;
        if (!occurrence) {
          throw new ConvexError(
            "No scheduled occurrence found for the selected event time",
          );
        }
      }
      if (occurrence.startsAt <= Date.now()) {
        throw new ConvexError("Occurrence has already started");
      }
      if (occurrence.endsAt !== endTime) {
        throw new ConvexError(
          "Booking end time does not match the scheduled occurrence end time",
        );
      }
      const qLine = safeQuote(priceBook.kernelBook, {
        itemId: priceBook.primaryItemId,
        variant: priceBook.normalizedVariant,
        durationMinutes,
      });
      const setupFeeCents = requireSafeCents(
        qLine.baseFeeCents,
        "setupFeeCents",
      );
      const lineTotalCents = requireSafeCents(
        qLine.lineTotalCents,
        "lineTotalCents",
      );
      const totalCents = lineTotalCents;
      const bookingId = await ctx.db.insert("bookings", {
        organizationId: org._id,
        kind: "event",
        eventTypeId: eventType._id,
        occurrenceId: occurrence._id,
        participantProfileId: ctx.actor.profile._id,
        title: name,
        description,
        notes,
        status: "pending",
        formResponses,
        clientRequestId,
        createdByProfileId: ctx.actor.profile._id,
        totalCents,
        totalPaidCents: 0,
        stockAllocated: false,
        stockConsumed: false,
        fulfillmentMode: args.fulfillmentMode,
        materialMode: args.material,
        pricingVariant,
      });
      const lineId = await ctx.db.insert("bookingLines", {
        organizationId: org._id,
        bookingId,
        itemId: priceBook.primaryItemId,
        variantName: priceBook.normalizedVariant ?? undefined,
        kind: "flat",
        description: eventType.name,
        startsAt: startTime,
        endsAt: endTime,
        quantity: 1,
        setupFeeCents,
        timeCostCents: 0,
        materialCostCents: 0,
        lineTotalCents,
        rateCents: 0,
        unitName: "unit",
        durationMinutes,
      });
      await insertLineMaterials(lineId);
      await claimAndAttachFiles(bookingId);
      const created = await createRegistrationRecord(ctx, {
        occurrence,
        eventType,
        participantProfileId: ctx.actor.profile._id,
        formResponses,
        actorProfileId: ctx.actor.profile._id,
      });
      await emitDomainEvent(ctx, {
        organizationId: org._id,
        aggregateType: "booking",
        aggregateId: bookingId,
        eventType: "booking.created",
        payload: {
          bookingId,
          kind: "event",
          totalCents,
          registrationStatus: created.status,
        },
      });
      await writeAudit(ctx, {
        organizationId: org._id,
        actorProfileId: ctx.actor.profile._id,
        action: "booking.created",
        targetType: "booking",
        targetId: bookingId,
        details: `event total=${totalCents} participant=${ctx.actor.profile._id}`,
      });
      await enqueueTargetModeration(ctx, {
        organizationId: org._id,
        targetType: "booking",
        targetId: bookingId,
        texts: bookingModerationTexts({
          title: name,
          description,
          notes,
          formResponses,
        }),
      });
      return {
        bookingId,
        totalCents,
        registrationStatus: created.status,
      };
    }

    if (args.occurrenceId) {
      throw new ConvexError("occurrenceId is only valid for event bookings");
    }
    if (startTime < Date.now()) {
      throw new ConvexError("Cannot book a date or time in the past.");
    }
    await assertNoOverlappingBookingLines(ctx, {
      organizationId: org._id,
      eventTypeId: eventType._id,
      startTime,
      endTime,
    });
    const terms = timeTermsForSelection(priceBook);
    const qLine = safeQuote(priceBook.kernelBook, {
      itemId: priceBook.primaryItemId,
      variant: priceBook.normalizedVariant,
      durationMinutes,
    });
    const setupFeeCents = requireSafeCents(
      args.fulfillmentMode === "self-service" ? 0 : qLine.baseFeeCents,
      "setupFeeCents",
    );
    const timeCostCents = requireSafeCents(
      qLine.timeCostCents,
      "timeCostCents",
    );
    const lineTotalCents = safeAddCents(
      setupFeeCents,
      timeCostCents,
      "lineTotalCents",
    );
    const totalCents = lineTotalCents;
    const bookingId = await ctx.db.insert("bookings", {
      organizationId: org._id,
      kind: "service_job",
      eventTypeId: eventType._id,
      participantProfileId: ctx.actor.profile._id,
      title: name,
      description,
      notes,
      status: "pending",
      formResponses,
      clientRequestId,
      createdByProfileId: ctx.actor.profile._id,
      totalCents,
      totalPaidCents: 0,
      stockAllocated: false,
      stockConsumed: false,
      fulfillmentMode: args.fulfillmentMode,
      materialMode: args.material,
      pricingVariant,
    });
    const lineId = await ctx.db.insert("bookingLines", {
      organizationId: org._id,
      bookingId,
      itemId: priceBook.primaryItemId,
      variantName: priceBook.normalizedVariant ?? undefined,
      kind: "time",
      description: eventType.name,
      startsAt: startTime,
      endsAt: endTime,
      quantity: 1,
      setupFeeCents,
      timeCostCents,
      materialCostCents: 0,
      lineTotalCents,
      rateCents: terms.rateCents,
      unitName: terms.unitName,
      durationMinutes,
    });
    await insertLineMaterials(lineId);
    await claimAndAttachFiles(bookingId);
    await emitDomainEvent(ctx, {
      organizationId: org._id,
      aggregateType: "booking",
      aggregateId: bookingId,
      eventType: "booking.created",
      payload: {
        bookingId,
        kind: "service_job",
        totalCents,
        registrationStatus: null,
      },
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "booking.created",
      targetType: "booking",
      targetId: bookingId,
      details: `service_job total=${totalCents} participant=${ctx.actor.profile._id}`,
    });
    await enqueueTargetModeration(ctx, {
      organizationId: org._id,
      targetType: "booking",
      targetId: bookingId,
      texts: bookingModerationTexts({
        title: name,
        description,
        notes,
        formResponses,
      }),
    });
    return { bookingId, totalCents, registrationStatus: null };
  },
});

export const getBooking = authzQuery({
  args: { bookingId: v.id("bookings") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const booking = await loadBooking(ctx, args.bookingId, org._id);
    const relationship =
      booking.participantProfileId === ctx.actor.profile._id ? "owner" : "none";
    requirePolicy(ctx.actor, "booking.read", relationship);
    const lines = await ctx.db
      .query("bookingLines")
      .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
      .collect();
    const isStaffTier =
      ctx.actor.orgRole === "owner" ||
      ctx.actor.orgRole === "admin" ||
      ctx.actor.orgRole === "staff";
    const linesWithMaterials = [];
    for (const line of lines) {
      const materials = await ctx.db
        .query("bookingMaterials")
        .withIndex("by_line", (q) => q.eq("bookingLineId", line._id))
        .collect();
      linesWithMaterials.push({
        ...line,
        materials: isStaffTier
          ? materials
          : materials.map(({ costPerUnitCents: _cost, ...rest }) => rest),
      });
    }
    const bookingDto = isModerationStaff(ctx.actor)
      ? booking
      : stripModerationMetadata(booking);
    return { ...bookingDto, lines: linesWithMaterials };
  },
});

export const listBookings = authzQuery({
  args: { status: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const isStaffTier = isModerationStaff(ctx.actor);
    if (isStaffTier) {
      if (args.status !== undefined) {
        const status = BOOKING_STATUS_ORDER.find((s) => s === args.status);
        if (!status) return [];
        return await ctx.db
          .query("bookings")
          .withIndex("by_org_status", (q) =>
            q.eq("organizationId", org._id).eq("status", status),
          )
          .order("desc")
          .take(200);
      }
      // No status filter: newest-first across every status bucket. Querying
      // by_org_status without a status equality walks lexically by status and
      // would truncate other statuses behind 200 rows of one status.
      const perStatus = await Promise.all(
        BOOKING_STATUS_ORDER.map((status) =>
          ctx.db
            .query("bookings")
            .withIndex("by_org_status", (q) =>
              q.eq("organizationId", org._id).eq("status", status),
            )
            .order("desc")
            .take(200),
        ),
      );
      return perStatus.flat().sort(compareBookingsNewestFirst).slice(0, 200);
    }
    const rows = await ctx.db
      .query("bookings")
      .withIndex("by_org_participant", (q) =>
        q
          .eq("organizationId", org._id)
          .eq("participantProfileId", ctx.actor.profile._id),
      )
      .order("desc")
      .take(200);
    const filtered =
      args.status === undefined
        ? rows
        : rows.filter((b) => b.status === args.status);
    return filtered.map((b) => stripModerationMetadata(b));
  },
});

export const assignStaff = authzMutation({
  args: {
    bookingId: v.id("bookings"),
    staffProfileId: v.id("userProfile"),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "booking.manage", "none");
    const booking = await loadBooking(ctx, args.bookingId, org._id);
    if (args.staffProfileId === booking.participantProfileId) {
      throw new ConvexError("Cannot assign a booking to its participant");
    }
    const assigneeProfile = await ctx.db.get(
      "userProfile",
      args.staffProfileId,
    );
    if (assigneeProfile && isSuspendedProfile(assigneeProfile)) {
      throw new ConvexError("Assignee account is suspended");
    }
    const membership = await getMembership(ctx, org._id, args.staffProfileId);
    if (
      membership?.status !== "active" ||
      !(
        membership.role === "staff" ||
        membership.role === "admin" ||
        membership.role === "owner"
      )
    ) {
      throw new ConvexError("Assignee must be an active staff-tier member");
    }
    await ctx.db.patch("bookings", booking._id, {
      assignedStaffProfileId: args.staffProfileId,
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "booking.assigned",
      targetType: "booking",
      targetId: booking._id,
      details: args.staffProfileId,
    });
  },
});

export const updateBookingStatus = authzMutation({
  args: {
    bookingId: v.id("bookings"),
    status: v.optional(legacyBookingStatusArg),
    makerId: v.optional(v.union(v.id("userProfile"), v.null())),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "booking.manage", "none");
    const booking = await loadBooking(ctx, args.bookingId, org._id);
    const from = booking.status;
    let makerChanged = false;
    if (args.makerId !== undefined) {
      if (args.makerId === null) {
        if (booking.assignedStaffProfileId !== undefined) {
          await ctx.db.patch("bookings", booking._id, {
            assignedStaffProfileId: undefined,
          });
          makerChanged = true;
          await writeAudit(ctx, {
            organizationId: org._id,
            actorProfileId: ctx.actor.profile._id,
            action: "booking.assigned",
            targetType: "booking",
            targetId: booking._id,
            details: "unassigned",
          });
        }
      } else {
        if (args.makerId === booking.participantProfileId) {
          throw new ConvexError("Cannot assign a booking to its participant");
        }
        const assignee = await ctx.db.get("userProfile", args.makerId);
        if (!assignee) throw new ConvexError("Assignee profile not found");
        if (isSuspendedProfile(assignee)) {
          throw new ConvexError("Assignee account is suspended");
        }
        const membership = await getMembership(ctx, org._id, args.makerId);
        if (
          membership?.status !== "active" ||
          !(
            membership.role === "staff" ||
            membership.role === "admin" ||
            membership.role === "owner"
          )
        ) {
          throw new ConvexError("Assignee must be an active staff-tier member");
        }
        if (booking.assignedStaffProfileId !== args.makerId) {
          await ctx.db.patch("bookings", booking._id, {
            assignedStaffProfileId: args.makerId,
          });
          makerChanged = true;
          await writeAudit(ctx, {
            organizationId: org._id,
            actorProfileId: ctx.actor.profile._id,
            action: "booking.assigned",
            targetType: "booking",
            targetId: booking._id,
            details: args.makerId,
          });
        }
      }
    }
    if (args.status === undefined) {
      const fresh = await ctx.db.get("bookings", booking._id);
      return {
        from,
        to: fresh?.status ?? booking.status,
        changed: makerChanged,
        registrationStatus: null as string | null,
      };
    }
    const to = normalizeLegacyBookingStatus(args.status);
    const fresh = await ctx.db.get("bookings", booking._id);
    if (!fresh) throw new ConvexError("Booking not found in this organization");
    if (fresh.status === to) {
      return {
        from,
        to: fresh.status,
        changed: makerChanged,
        registrationStatus: null as string | null,
      };
    }
    const transitioned = await transitionBooking(ctx, {
      booking: fresh,
      to,
      actorKind: actorKindFor(ctx.actor, fresh),
      actorProfileId: ctx.actor.profile._id,
      actorIsOrgAdmin: isOrgAdminRole(ctx.actor.orgRole),
    });
    return {
      from: transitioned.from,
      to: transitioned.to,
      changed: transitioned.changed || makerChanged,
      registrationStatus: transitioned.registrationStatus,
    };
  },
});

export const updateBookingDetails = authzMutation({
  rateLimit: "updateBookingDetails",
  args: {
    bookingId: v.id("bookings"),
    title: v.optional(v.string()),
    description: v.optional(v.string()),
    notes: v.optional(v.string()),
    formResponses: v.optional(v.string()),
    materialMode: v.optional(
      v.union(v.literal("provide-own"), v.literal("buy-from-lab")),
    ),
    fulfillmentMode: v.optional(
      v.union(v.literal("self-service"), v.literal("full-service")),
    ),
    attachmentFileIds: v.optional(v.array(v.id("fileRecords"))),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const booking = await loadBooking(ctx, args.bookingId, org._id);
    const eventType = booking.eventTypeId
      ? await ctx.db.get("eventTypes", booking.eventTypeId)
      : null;
    const validEventType =
      eventType && eventType.organizationId === org._id ? eventType : null;
    const isSelf = booking.participantProfileId === ctx.actor.profile._id;
    const isStaffTier =
      ctx.actor.orgRole === "owner" ||
      ctx.actor.orgRole === "admin" ||
      ctx.actor.orgRole === "staff";
    if (!isSelf && !isStaffTier) {
      throw new ConvexError("Forbidden: insufficient-role");
    }
    if (!isStaffTier && booking.status !== "pending") {
      throw new ConvexError(
        "Participants can only edit bookings while pending",
      );
    }
    if (
      booking.status === "claimed" ||
      booking.status === "cancelled" ||
      booking.status === "rejected"
    ) {
      throw new ConvexError("Booking is closed");
    }
    const patch: Partial<Doc<"bookings">> = {};
    if (args.title !== undefined) {
      patch.title = normalizeBoundedText(
        args.title,
        "title",
        MODERATION_LIMITS.maxTitleLength,
      );
    }
    if (args.description !== undefined) {
      patch.description = normalizeBoundedText(
        args.description,
        "description",
        MODERATION_LIMITS.maxDescriptionLength,
      );
    }
    if (args.notes !== undefined) {
      patch.notes = normalizeBoundedText(
        args.notes,
        "notes",
        MODERATION_LIMITS.maxNotesLength,
      );
    }
    if (args.formResponses !== undefined) {
      const boundedRaw = normalizeBoundedText(
        args.formResponses,
        "formResponses",
        MODERATION_LIMITS.maxFormResponsesLength,
      );
      if (validEventType?.formFields && validEventType.formFields.length > 0) {
        let parsed: unknown = {};
        if (boundedRaw) {
          try {
            parsed = JSON.parse(boundedRaw) as unknown;
          } catch {
            throw new ConvexError("formResponses must be valid JSON");
          }
        }
        if (
          parsed === null ||
          typeof parsed !== "object" ||
          Array.isArray(parsed)
        ) {
          throw new ConvexError(
            "Invalid registration form: formResponses must be a JSON object",
          );
        }
        const result = validateForm(
          validEventType.formFields,
          parsed as Record<string, unknown>,
        );
        if (!result.valid) {
          const first = result.errors[0];
          throw new ConvexError(
            `Invalid registration form: ${first?.message ?? "validation failed"}`,
          );
        }
        patch.formResponses = normalizeBoundedText(
          JSON.stringify(result.cleaned),
          "formResponses",
          MODERATION_LIMITS.maxFormResponsesLength,
        );
      } else {
        patch.formResponses = boundedRaw;
      }
    }
    if (args.materialMode !== undefined) {
      patch.materialMode = args.materialMode;
    }
    if (args.fulfillmentMode !== undefined) {
      patch.fulfillmentMode = args.fulfillmentMode;
    }
    if (args.attachmentFileIds !== undefined) {
      const fileIds = [...new Set(args.attachmentFileIds)];
      const allowedMimes = validEventType?.fileTypes?.length
        ? validEventType.fileTypes.flatMap(
            (category) => FILE_CATEGORIES[category] ?? [category],
          )
        : null;
      for (const fileId of fileIds) {
        const record = await ctx.db.get("fileRecords", fileId);
        if (!record) {
          throw new ConvexError("Uploaded file not found");
        }
        if (allowedMimes && !allowedMimes.includes(record.mimeType)) {
          throw new ConvexError(
            `File type "${record.mimeType}" is not allowed for this service.`,
          );
        }
      }
      const claimed = await claimGatewayFileIds(ctx, {
        fileIds,
        claimedByType: "booking",
        claimedById: String(booking._id),
        actorProfileId: ctx.actor.profile._id,
        allowedUploaderProfileIds: [
          ...new Set([ctx.actor.profile._id, booking.participantProfileId]),
        ],
        actorIsPlatformAdmin: hasPlatformPrivilege(
          ctx.actor.profile.privileges,
          "platform.admin",
        ),
        organizationId: org._id,
      });
      const nextFileIds = claimed.map((entry) => entry.fileId);
      const previousFileIds = booking.attachmentFileIds ?? [];
      const removedFileIds = previousFileIds.filter(
        (oldId) => !nextFileIds.includes(oldId),
      );
      if (removedFileIds.length > 0) {
        await releaseGatewayFileClaims(ctx, {
          fileIds: removedFileIds,
          claimedByType: "booking",
          claimedById: String(booking._id),
        });
      }
      patch.attachmentFileIds = nextFileIds;
    }
    if (Object.keys(patch).length === 0) return;
    await ctx.db.patch("bookings", booking._id, patch);
    const finalBooking = { ...booking, ...patch };
    if (
      !sameTextList(
        bookingModerationTexts(booking),
        bookingModerationTexts(finalBooking),
      )
    ) {
      await enqueueTargetModeration(ctx, {
        organizationId: org._id,
        targetType: "booking",
        targetId: booking._id,
        texts: bookingModerationTexts(finalBooking),
      });
    }
    await emitDomainEvent(ctx, {
      organizationId: org._id,
      aggregateType: "booking",
      aggregateId: booking._id,
      eventType: "booking.updated",
      payload: {
        bookingId: booking._id,
        changed: Object.keys(patch),
        actorProfileId: ctx.actor.profile._id,
      },
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "booking.updated",
      targetType: "booking",
      targetId: booking._id,
      details: Object.keys(patch).join(","),
    });
  },
});

export const transitionBookingStatus = authzMutation({
  args: {
    bookingId: v.id("bookings"),
    to: v.union(
      v.literal("pending"),
      v.literal("approved"),
      v.literal("rejected"),
      v.literal("completed"),
      v.literal("cancelled"),
      v.literal("paid"),
      v.literal("claimed"),
    ),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const booking = await loadBooking(ctx, args.bookingId, org._id);
    const relationship =
      booking.participantProfileId === ctx.actor.profile._id ? "owner" : "none";
    requirePolicy(ctx.actor, "booking.manage", relationship);
    return transitionBooking(ctx, {
      booking,
      to: args.to,
      actorKind: actorKindFor(ctx.actor, booking),
      actorProfileId: ctx.actor.profile._id,
      actorIsOrgAdmin: isOrgAdminRole(ctx.actor.orgRole),
    });
  },
});
