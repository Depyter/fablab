// Phase 2 events: registrations with capacity, waitlist promotion,
// check-in and attendance. Seat holding is enforced in the same mutation
// as the insert (capacity check + registeredCount cache update).
import { ConvexError, v } from "convex/values";
import { validateForm } from "../../shared/forms";
import type { Doc, Id } from "../_generated/dataModel";
import { writeAudit } from "../lib/audit";
import {
  type Actor,
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";

const SEAT_HOLDING = [
  "registered",
  "confirmed",
  "checkedIn",
  "attended",
] as const;

async function countSeatHolding(
  ctx: { db: import("../_generated/server").MutationCtx["db"] },
  occurrenceId: Id<"occurrences">,
): Promise<number> {
  let total = 0;
  for (const status of SEAT_HOLDING) {
    const rows = await ctx.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occurrenceId).eq("status", status),
      )
      .collect();
    total += rows.length;
  }
  return total;
}

async function loadOccurrence(
  ctx: { db: import("../_generated/server").QueryCtx["db"] },
  occurrenceId: Id<"occurrences">,
  organizationId: Id<"organizations">,
): Promise<Doc<"occurrences">> {
  const occurrence = await ctx.db.get("occurrences", occurrenceId);
  if (!occurrence || occurrence.organizationId !== organizationId) {
    throw new ConvexError("Occurrence not found in this organization");
  }
  return occurrence;
}

async function loadRegistration(
  ctx: { db: import("../_generated/server").QueryCtx["db"] },
  registrationId: Id<"registrations">,
  organizationId: Id<"organizations">,
): Promise<Doc<"registrations">> {
  const registration = await ctx.db.get("registrations", registrationId);
  if (!registration || registration.organizationId !== organizationId) {
    throw new ConvexError("Registration not found in this organization");
  }
  return registration;
}

/**
 * Recomputes the seat count from live rows (source of truth), writes the
 * cache back, and promotes waitlisted registrations FIFO while seats are
 * free on a future scheduled occurrence. Returns promoted ids.
 */
export async function recountAndPromote(
  ctx: { db: import("../_generated/server").MutationCtx["db"] },
  occurrence: Doc<"occurrences">,
): Promise<Array<Id<"registrations">>> {
  let seatCount = await countSeatHolding(ctx, occurrence._id);
  const promoted: Array<Id<"registrations">> = [];
  if (occurrence.status === "scheduled" && occurrence.startsAt > Date.now()) {
    while (seatCount < occurrence.capacity) {
      const next = await ctx.db
        .query("registrations")
        .withIndex("by_occurrence_status", (q) =>
          q.eq("occurrenceId", occurrence._id).eq("status", "waitlisted"),
        )
        .order("asc")
        .first();
      if (!next) break;
      await ctx.db.patch("registrations", next._id, { status: "registered" });
      promoted.push(next._id);
      seatCount++;
    }
  }
  await ctx.db.patch("occurrences", occurrence._id, {
    registeredCount: seatCount,
  });
  return promoted;
}

/**
 * Core registration creation shared by the public endpoint and the
 * bookings lifecycle (same transaction). Assumes occurrence/type checks
 * (scheduled, future, visibility) already passed where applicable.
 */
export async function createRegistrationRecord(
  ctx: { db: import("../_generated/server").MutationCtx["db"] },
  args: {
    occurrence: Doc<"occurrences">;
    eventType: Doc<"eventTypes">;
    participantProfileId: Id<"userProfile">;
    formResponses?: string;
    actorProfileId: Id<"userProfile">;
  },
): Promise<{ registrationId: Id<"registrations">; status: string }> {
  const { occurrence, eventType } = args;
  const duplicates = await ctx.db
    .query("registrations")
    .withIndex("by_occurrence_participant", (q) =>
      q
        .eq("occurrenceId", occurrence._id)
        .eq("participantProfileId", args.participantProfileId),
    )
    .collect();
  if (duplicates.some((d) => d.status !== "cancelled")) {
    throw new ConvexError(
      "Participant already has an active registration for this occurrence",
    );
  }

  let storedResponses: string | undefined;
  if (eventType.formFields && eventType.formFields.length > 0) {
    let parsed: Record<string, unknown> = {};
    if (args.formResponses) {
      try {
        parsed = JSON.parse(args.formResponses) as Record<string, unknown>;
      } catch {
        throw new ConvexError("formResponses must be valid JSON");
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
    }
    const result = validateForm(eventType.formFields, parsed);
    if (!result.valid) {
      const first = result.errors[0];
      throw new ConvexError(
        `Invalid registration form: ${first?.message ?? "validation failed"}`,
      );
    }
    storedResponses = JSON.stringify(result.cleaned);
  } else if (args.formResponses) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(args.formResponses) as unknown;
    } catch {
      throw new ConvexError("formResponses must be valid JSON");
    }
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed)
    ) {
      throw new ConvexError("formResponses must be a JSON object");
    }
    storedResponses = args.formResponses;
  }

  const seatCount = await countSeatHolding(ctx, occurrence._id);
  const status = seatCount < occurrence.capacity ? "registered" : "waitlisted";
  const registrationId = await ctx.db.insert("registrations", {
    organizationId: occurrence.organizationId,
    occurrenceId: occurrence._id,
    eventTypeId: occurrence.eventTypeId,
    participantProfileId: args.participantProfileId,
    status,
    formResponses: storedResponses,
  });
  if (status === "registered") {
    await ctx.db.patch("occurrences", occurrence._id, {
      registeredCount: seatCount + 1,
    });
  }
  await writeAudit(ctx, {
    organizationId: occurrence.organizationId,
    actorProfileId: args.actorProfileId,
    action:
      status === "waitlisted"
        ? "registration.waitlisted"
        : "registration.created",
    targetType: "registration",
    targetId: registrationId,
    details: occurrence._id,
  });
  return { registrationId, status };
}

/**
 * Core registration cancellation shared by the public endpoint and the
 * bookings lifecycle. Guards non-cancellable statuses, frees the seat,
 * recounts and promotes the waitlist.
 */
export async function cancelRegistrationRecord(
  ctx: { db: import("../_generated/server").MutationCtx["db"] },
  args: {
    registration: Doc<"registrations">;
    actorProfileId: Id<"userProfile">;
  },
): Promise<{ promoted: Array<Id<"registrations">> }> {
  const { registration } = args;
  if (registration.status === "cancelled") return { promoted: [] };
  if (
    registration.status === "checkedIn" ||
    registration.status === "attended" ||
    registration.status === "noShow"
  ) {
    throw new ConvexError(
      `Cannot cancel a registration in status ${registration.status}`,
    );
  }
  const wasSeatHolding = (SEAT_HOLDING as ReadonlyArray<string>).includes(
    registration.status,
  );
  await ctx.db.patch("registrations", registration._id, {
    status: "cancelled",
  });
  let promoted: Array<Id<"registrations">> = [];
  if (wasSeatHolding) {
    const occurrence = await ctx.db.get(
      "occurrences",
      registration.occurrenceId,
    );
    if (occurrence) {
      promoted = await recountAndPromote(ctx, occurrence);
    }
  }
  await writeAudit(ctx, {
    organizationId: registration.organizationId,
    actorProfileId: args.actorProfileId,
    action: "registration.cancelled",
    targetType: "registration",
    targetId: registration._id,
    details: promoted.length > 0 ? `promoted=${promoted.join(",")}` : undefined,
  });
  return { promoted };
}

export const registerForOccurrence = authzMutation({
  args: {
    occurrenceId: v.id("occurrences"),
    formResponses: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "booking.create");
    const occurrence = await loadOccurrence(ctx, args.occurrenceId, org._id);
    if (occurrence.status !== "scheduled") {
      throw new ConvexError("Occurrence is not open for registration");
    }
    if (occurrence.startsAt <= Date.now()) {
      throw new ConvexError("Occurrence has already started");
    }
    const eventType = await ctx.db.get("eventTypes", occurrence.eventTypeId);
    if (!eventType || eventType.organizationId !== org._id) {
      throw new ConvexError("Event type not found");
    }
    if (eventType.status !== "active") {
      throw new ConvexError("Event type is archived");
    }
    const isStaffTier =
      ctx.actor.orgRole === "owner" ||
      ctx.actor.orgRole === "admin" ||
      ctx.actor.orgRole === "staff";
    if (eventType.visibility === "private" && !isStaffTier) {
      throw new ConvexError("Forbidden: this event is private");
    }

    return createRegistrationRecord(ctx, {
      occurrence,
      eventType,
      participantProfileId: ctx.actor.profile._id,
      formResponses: args.formResponses,
      actorProfileId: ctx.actor.profile._id,
    });
  },
});

export const cancelRegistration = authzMutation({
  args: { registrationId: v.id("registrations") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const registration = await loadRegistration(
      ctx,
      args.registrationId,
      org._id,
    );
    if (registration.participantProfileId === ctx.actor.profile._id) {
      requirePolicy(ctx.actor, "booking.manage", "owner");
    } else {
      requirePolicy(ctx.actor, "booking.manage", "none");
    }
    const { promoted } = await cancelRegistrationRecord(ctx, {
      registration,
      actorProfileId: ctx.actor.profile._id,
    });
    return { promotedRegistrationId: promoted[0] ?? null };
  },
});

async function transitionRegistration(
  ctx: {
    db: import("../_generated/server").MutationCtx["db"];
    actor: Actor;
  },
  args: { registrationId: Id<"registrations"> },
  from: ReadonlyArray<string>,
  to: Doc<"registrations">["status"],
  action: string,
) {
  const org = requireOrganization(ctx.actor);
  requirePolicy(ctx.actor, "session.manage");
  const registration = await loadRegistration(
    ctx,
    args.registrationId,
    org._id,
  );
  if (!from.includes(registration.status)) {
    throw new ConvexError(
      `Cannot move registration from ${registration.status} to ${to}`,
    );
  }
  const occurrence = await ctx.db.get("occurrences", registration.occurrenceId);
  if (occurrence?.status === "cancelled") {
    throw new ConvexError("Occurrence is cancelled");
  }
  await ctx.db.patch("registrations", registration._id, { status: to });
  if (to === "noShow" && occurrence) {
    await recountAndPromote(ctx, occurrence);
  }
  await writeAudit(ctx, {
    organizationId: org._id,
    actorProfileId: ctx.actor.profile._id,
    action,
    targetType: "registration",
    targetId: registration._id,
  });
}

export const confirmRegistration = authzMutation({
  args: { registrationId: v.id("registrations") },
  handler: async (ctx, args) =>
    transitionRegistration(
      ctx,
      args,
      ["registered"],
      "confirmed",
      "registration.confirmed",
    ),
});

export const checkInRegistration = authzMutation({
  args: { registrationId: v.id("registrations") },
  handler: async (ctx, args) =>
    transitionRegistration(
      ctx,
      args,
      ["registered", "confirmed"],
      "checkedIn",
      "registration.checkedIn",
    ),
});

export const markAttendedRegistration = authzMutation({
  args: { registrationId: v.id("registrations") },
  handler: async (ctx, args) =>
    transitionRegistration(
      ctx,
      args,
      ["checkedIn"],
      "attended",
      "registration.attended",
    ),
});

export const markNoShowRegistration = authzMutation({
  args: { registrationId: v.id("registrations") },
  handler: async (ctx, args) =>
    transitionRegistration(
      ctx,
      args,
      ["registered", "confirmed"],
      "noShow",
      "registration.noShow",
    ),
});

export const listRegistrationsForOccurrence = authzQuery({
  args: { occurrenceId: v.id("occurrences") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const occurrence = await loadOccurrence(
      ctx as unknown as { db: import("../_generated/server").QueryCtx["db"] },
      args.occurrenceId,
      org._id,
    );
    const isStaffTier =
      ctx.actor.orgRole === "owner" ||
      ctx.actor.orgRole === "admin" ||
      ctx.actor.orgRole === "staff";
    const rows = await ctx.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occurrence._id),
      )
      .collect();
    const visible = isStaffTier
      ? rows
      : rows.filter((r) => r.participantProfileId === ctx.actor.profile._id);
    const out = [];
    for (const r of visible) {
      const participant = await ctx.db.get(
        "userProfile",
        r.participantProfileId,
      );
      out.push({
        ...r,
        participantName: participant?.name ?? "Unknown",
        participantEmail: isStaffTier ? (participant?.email ?? null) : null,
      });
    }
    return out;
  },
});

export const getMyRegistrations = authzQuery({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db
      .query("registrations")
      .withIndex("by_participant", (q) =>
        q.eq("participantProfileId", ctx.actor.profile._id),
      )
      .order("desc")
      .collect();
    const out = [];
    for (const r of rows) {
      const occurrence = await ctx.db.get("occurrences", r.occurrenceId);
      const eventType = occurrence
        ? await ctx.db.get("eventTypes", occurrence.eventTypeId)
        : null;
      out.push({
        ...r,
        occurrenceStartsAt: occurrence?.startsAt ?? null,
        occurrenceStatus: occurrence?.status ?? null,
        eventTypeName: eventType?.name ?? "Unknown event",
      });
    }
    return out;
  },
});
