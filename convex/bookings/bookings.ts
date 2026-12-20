// Phase 3 bookings: generic booking creation (priced lines frozen at
// booking time, optional occurrence seat via sessionId FK), read models,
// staff assignment, and detail edits. Lifecycle transitions live in
// lifecycle.ts; payments in payments.ts.
import { ConvexError, v } from "convex/values";
import {
  canFitQuantity,
  type QuantifiedWindow,
} from "../../shared/availability";
import { hasPlatformPrivilege } from "../../shared/policy";
import { quotePriceBook } from "../../shared/pricingEngine";
import type { Doc, Id } from "../_generated/dataModel";
import { toKernelBook } from "../catalog/priceBooks";
import { createRegistrationRecord } from "../events/registrations";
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

export const createBooking = authzMutation({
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

    if (args.clientRequestId) {
      const existing = await ctx.db
        .query("bookings")
        .withIndex("by_org_client_request", (q) =>
          q
            .eq("organizationId", org._id)
            .eq("clientRequestId", args.clientRequestId as string),
        )
        .first();
      if (existing) {
        return {
          bookingId: existing._id,
          totalCents: existing.totalCents,
          registrationStatus: null,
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

    let eventType: Doc<"eventTypes"> | null = null;
    if (args.eventTypeId) {
      eventType = await ctx.db.get("eventTypes", args.eventTypeId);
      if (!eventType || eventType.organizationId !== org._id) {
        throw new ConvexError("Event type not found in this organization");
      }
      if (eventType.status !== "active") {
        throw new ConvexError("Event type is archived");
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
    let kernelBook = null as ReturnType<typeof toKernelBook> | null;
    if (eventType?.priceBookId) {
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
      kernelBook = toKernelBook(book, rows);
    } else if (args.lines.length > 0) {
      throw new ConvexError(
        "Priced booking lines require an event type with an active price book",
      );
    }

    interface PreparedLine {
      itemId: string;
      variant?: string;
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

    for (const line of args.lines) {
      if (line.endsAt <= line.startsAt) {
        throw new ConvexError("Booking line end must be after start");
      }
      const durationMinutes = (line.endsAt - line.startsAt) / 60_000;
      if (line.endsAt - line.startsAt > 31 * 86_400_000) {
        throw new ConvexError("Booking line duration must not exceed 31 days");
      }
      for (const m of line.materials ?? []) {
        if (!Number.isSafeInteger(m.quantityMilli) || m.quantityMilli < 1) {
          throw new ConvexError(
            "Material quantityMilli must be a positive integer",
          );
        }
      }

      const materials = [];
      for (const m of line.materials ?? []) {
        const material = await ctx.db.get("catalogMaterials", m.materialId);
        if (!material || material.organizationId !== org._id) {
          throw new ConvexError("Material not found in this organization");
        }
        materials.push({
          material,
          quantityMilli: m.quantityMilli,
          unitPriceCents: material.unitPriceCents ?? 0,
          lineCostCents: Math.round(
            ((material.unitPriceCents ?? 0) * m.quantityMilli) / 1000,
          ),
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
          .collect();
        const quantified: QuantifiedWindow[] = existingLines
          .filter((l) => l.startsAt < line.endsAt && line.startsAt < l.endsAt)
          .map((l) => ({
            startTime: l.startsAt,
            endTime: l.endsAt,
            quantity: l.quantity,
          }));
        // Occurrences using this resource also consume pool capacity.
        const occs = await ctx.db
          .query("occurrences")
          .withIndex("by_org_start", (q) =>
            q
              .eq("organizationId", org._id)
              .gte("startsAt", line.startsAt - 32 * 86_400_000)
              .lt("startsAt", line.endsAt),
          )
          .collect();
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
          quantity: line.quantity ?? 1,
        });
        preparedQuantifiedByResource.set(line.resourceId, arr);
      }
      prepared.push({
        itemId: line.itemId,
        variant: line.variant,
        quantity: qLine.quantity,
        startsAt: line.startsAt,
        endsAt: line.endsAt,
        resourceId: line.resourceId,
        setupFeeCents: qLine.baseFeeCents,
        timeCostCents: qLine.timeCostCents,
        materialCostCents: qLine.materialCostCents,
        lineTotalCents: qLine.lineTotalCents,
        rateCents: (() => {
          const item = kernelBook.items.find((i) => i.id === line.itemId);
          if (item?.kind !== "time") return 0;
          const variant = line.variant
            ? item.variants?.find((v) => v.name === line.variant)
            : undefined;
          return variant ? variant.timeRateCents : item.timeRateCents;
        })(),
        unitName: (() => {
          const item = kernelBook.items.find((i) => i.id === line.itemId);
          return item?.kind === "time" ? item.unitName : "unit";
        })(),
        durationMinutes,
        materials,
      });
    }

    const totalCents = prepared.reduce((s, l) => s + l.lineTotalCents, 0);

    const bookingId = await ctx.db.insert("bookings", {
      organizationId: org._id,
      kind: args.kind,
      eventTypeId: args.eventTypeId ?? eventType?._id,
      occurrenceId: args.occurrenceId,
      participantProfileId,
      title: args.title,
      description: args.description,
      notes: args.notes ?? "",
      status: "pending",
      formResponses: args.formResponses,
      clientRequestId: args.clientRequestId,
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
        formResponses: args.formResponses,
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
    return { bookingId, totalCents, registrationStatus };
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
    return { ...booking, lines: linesWithMaterials };
  },
});

export const listBookings = authzQuery({
  args: { status: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const isStaffTier =
      ctx.actor.orgRole === "owner" ||
      ctx.actor.orgRole === "admin" ||
      ctx.actor.orgRole === "staff";
    const rows = isStaffTier
      ? await ctx.db
          .query("bookings")
          .withIndex("by_org_status", (q) => q.eq("organizationId", org._id))
          .order("desc")
          .take(200)
      : await ctx.db
          .query("bookings")
          .withIndex("by_org_participant", (q) =>
            q
              .eq("organizationId", org._id)
              .eq("participantProfileId", ctx.actor.profile._id),
          )
          .order("desc")
          .take(200);
    return rows.filter(
      (b) => args.status === undefined || b.status === args.status,
    );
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

export const updateBookingDetails = authzMutation({
  args: {
    bookingId: v.id("bookings"),
    title: v.optional(v.string()),
    description: v.optional(v.string()),
    notes: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const booking = await loadBooking(ctx, args.bookingId, org._id);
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
    if (booking.status === "cancelled" || booking.status === "rejected") {
      throw new ConvexError("Booking is closed");
    }
    const patch: Partial<Doc<"bookings">> = {};
    if (args.title !== undefined) patch.title = args.title;
    if (args.description !== undefined) patch.description = args.description;
    if (args.notes !== undefined) patch.notes = args.notes;
    if (Object.keys(patch).length === 0) return;
    await ctx.db.patch("bookings", booking._id, patch);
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
    });
  },
});
