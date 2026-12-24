// Phase 2 events: registrations with capacity, waitlist promotion,
// check-in and attendance. Seat holding is enforced in the same mutation
// as the insert (capacity check + registeredCount cache update).
import { ConvexError, v } from "convex/values";
import { checkInCodeFor } from "../../shared/checkin";
import { toCsv } from "../../shared/csv";
import { validateForm } from "../../shared/forms";
import type { Doc, Id } from "../_generated/dataModel";
import { MODERATION_LIMITS, normalizeBoundedText } from "../content/moderation";
import { isPubliclyVisibleModeration } from "../content/moderationQueue";
import { writeAudit } from "../lib/audit";
import {
  type Actor,
  authzMutation,
  authzQuery,
  getMembership,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import { isSuspendedProfile } from "../lib/profileHelpers";

export const SEAT_HOLDING = [
  "registered",
  "confirmed",
  "checkedIn",
  "attended",
] as const;

export async function countSeatHolding(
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
 * Eligibility for holding a seat / being promoted from the waitlist: the
 * profile must exist, not be deleted/suspended, and have an active membership
 * in the occurrence's organization.
 */
async function isEligibleParticipant(
  ctx: { db: import("../_generated/server").MutationCtx["db"] },
  organizationId: Id<"organizations">,
  participantProfileId: Id<"userProfile">,
): Promise<boolean> {
  const profile = await ctx.db.get("userProfile", participantProfileId);
  if (!profile) return false;
  if (profile.accountDeletedAt !== undefined) return false;
  if (isSuspendedProfile(profile)) return false;
  const membership = await ctx.db
    .query("memberships")
    .withIndex("by_org_user", (q) =>
      q
        .eq("organizationId", organizationId)
        .eq("userProfileId", participantProfileId),
    )
    .first();
  return membership?.status === "active";
}

async function assertEligibleParticipant(
  ctx: { db: import("../_generated/server").MutationCtx["db"] },
  organizationId: Id<"organizations">,
  participantProfileId: Id<"userProfile">,
): Promise<void> {
  if (
    !(await isEligibleParticipant(ctx, organizationId, participantProfileId))
  ) {
    throw new ConvexError(
      "Participant is not an active member of this organization",
    );
  }
}

/**
 * Public registration endpoints must not mutate seats that are owned by a
 * linked active booking; bookings lifecycle endpoints use the internal record
 * helpers instead.
 */
async function assertNotBookingManaged(
  ctx: { db: import("../_generated/server").MutationCtx["db"] },
  registration: Doc<"registrations">,
): Promise<void> {
  const bookings = await ctx.db
    .query("bookings")
    .withIndex("by_occurrence", (q) =>
      q.eq("occurrenceId", registration.occurrenceId),
    )
    .take(200);
  const linked = bookings.find(
    (booking) =>
      booking.organizationId === registration.organizationId &&
      booking.participantProfileId === registration.participantProfileId &&
      booking.status !== "cancelled" &&
      booking.status !== "rejected" &&
      (booking.eventTypeId === undefined ||
        booking.eventTypeId === registration.eventTypeId),
  );
  if (linked) {
    throw new ConvexError(
      "Registration is managed by a linked booking; use the booking lifecycle endpoints.",
    );
  }
}

/**
 * Recomputes the seat count from live rows (source of truth), writes the
 * cache back, and promotes waitlisted registrations FIFO while seats are
 * free on a future scheduled occurrence. Ineligible waitlisted rows
 * (removed/suspended/deleted participants) are cancelled and skipped so they
 * never hold a seat. Returns promoted ids.
 */
export async function recountAndPromote(
  ctx: { db: import("../_generated/server").MutationCtx["db"] },
  occurrence: Doc<"occurrences">,
): Promise<Array<Id<"registrations">>> {
  let seatCount = await countSeatHolding(ctx, occurrence._id);
  const promoted: Array<Id<"registrations">> = [];
  const eventType = await ctx.db.get("eventTypes", occurrence.eventTypeId);
  const approvalMode = eventType?.registrationMode === "approval";
  if (
    !approvalMode &&
    occurrence.status === "scheduled" &&
    occurrence.startsAt > Date.now()
  ) {
    let scanned = 0;
    while (seatCount < occurrence.capacity && scanned < 500) {
      const next = await ctx.db
        .query("registrations")
        .withIndex("by_occurrence_status", (q) =>
          q.eq("occurrenceId", occurrence._id).eq("status", "waitlisted"),
        )
        .order("asc")
        .first();
      if (!next) break;
      scanned++;
      if (
        !(await isEligibleParticipant(
          ctx,
          occurrence.organizationId,
          next.participantProfileId,
        ))
      ) {
        await ctx.db.patch("registrations", next._id, {
          status: "cancelled",
        });
        continue;
      }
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

function assertEventTypeAvailable(eventType: Doc<"eventTypes">): void {
  if (eventType.availability === "unavailable") {
    throw new ConvexError("Event type is unavailable for registration");
  }
  if (!isPubliclyVisibleModeration(eventType.moderationStatus)) {
    throw new ConvexError("Event type is not available");
  }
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
  assertEventTypeAvailable(eventType);
  await assertEligibleParticipant(
    ctx,
    occurrence.organizationId,
    args.participantProfileId,
  );
  const normalizedFormResponses =
    args.formResponses !== undefined
      ? normalizeBoundedText(
          args.formResponses,
          "formResponses",
          MODERATION_LIMITS.maxFormResponsesLength,
        )
      : undefined;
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
    if (normalizedFormResponses) {
      try {
        parsed = JSON.parse(normalizedFormResponses) as Record<string, unknown>;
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
  } else if (normalizedFormResponses) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(normalizedFormResponses) as unknown;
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
    storedResponses = normalizedFormResponses;
  }

  const requiresApproval = eventType.registrationMode === "approval";
  const seatCount = requiresApproval
    ? 0
    : await countSeatHolding(ctx, occurrence._id);
  const status = requiresApproval
    ? "pendingApproval"
    : seatCount < occurrence.capacity
      ? "registered"
      : "waitlisted";
  const registrationId = await ctx.db.insert("registrations", {
    organizationId: occurrence.organizationId,
    occurrenceId: occurrence._id,
    eventTypeId: occurrence.eventTypeId,
    participantProfileId: args.participantProfileId,
    status,
    formResponses: storedResponses,
  });
  await ctx.db.patch("registrations", registrationId, {
    checkInCode: checkInCodeFor(registrationId, args.participantProfileId),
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
        : status === "pendingApproval"
          ? "registration.pendingApproval"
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

/**
 * Approves a pendingApproval registration into a live seat (or waitlist if
 * the occurrence is full), updating the cached registeredCount and writing an
 * audit row. Shared by the public approval endpoint and the bookings lifecycle
 * so approval-mode event bookings and direct registrations follow one path.
 */
export async function approvePendingRegistrationRecord(
  ctx: { db: import("../_generated/server").MutationCtx["db"] },
  registration: Doc<"registrations">,
  occurrence: Doc<"occurrences">,
  actorProfileId: Id<"userProfile">,
): Promise<{ status: "registered" | "waitlisted" }> {
  if (registration.status !== "pendingApproval") {
    throw new ConvexError(
      `Cannot approve a registration in status ${registration.status}`,
    );
  }
  if (
    !(await isEligibleParticipant(
      ctx,
      occurrence.organizationId,
      registration.participantProfileId,
    ))
  ) {
    throw new ConvexError(
      "Participant is not an active member of this organization",
    );
  }
  const eventType = await ctx.db.get("eventTypes", registration.eventTypeId);
  if (eventType) assertEventTypeAvailable(eventType);
  const seatCount = await countSeatHolding(ctx, occurrence._id);
  const status = seatCount < occurrence.capacity ? "registered" : "waitlisted";
  await ctx.db.patch("registrations", registration._id, { status });
  await ctx.db.patch("occurrences", occurrence._id, {
    registeredCount: seatCount + (status === "registered" ? 1 : 0),
  });
  await writeAudit(ctx, {
    organizationId: registration.organizationId,
    actorProfileId,
    action: "registration.approved",
    targetType: "registration",
    targetId: registration._id,
    details: `status=${status}`,
  });
  return { status };
}

export const registerForOccurrence = authzMutation({
  rateLimit: "registerForOccurrence",
  args: {
    occurrenceId: v.id("occurrences"),
    formResponses: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "booking.create");
    const formResponses =
      args.formResponses !== undefined
        ? normalizeBoundedText(
            args.formResponses,
            "formResponses",
            MODERATION_LIMITS.maxFormResponsesLength,
          )
        : undefined;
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
    assertEventTypeAvailable(eventType);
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
      formResponses,
      actorProfileId: ctx.actor.profile._id,
    });
  },
});

export const cancelRegistration = authzMutation({
  rateLimit: "registerForOccurrence",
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
    await assertNotBookingManaged(ctx, registration);
    const { promoted } = await cancelRegistrationRecord(ctx, {
      registration,
      actorProfileId: ctx.actor.profile._id,
    });
    return { promotedRegistrationId: promoted[0] ?? null };
  },
});

export const approveRegistration = authzMutation({
  args: { registrationId: v.id("registrations") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    const registration = await loadRegistration(
      ctx,
      args.registrationId,
      org._id,
    );
    await assertNotBookingManaged(ctx, registration);
    if (registration.status !== "pendingApproval") {
      throw new ConvexError(
        `Cannot approve a registration in status ${registration.status}`,
      );
    }
    if (registration.participantProfileId === ctx.actor.profile._id) {
      throw new ConvexError("You cannot approve your own registration");
    }
    const occurrence = await loadOccurrence(
      ctx,
      registration.occurrenceId,
      org._id,
    );
    if (occurrence.status === "cancelled") {
      throw new ConvexError("Occurrence is cancelled");
    }
    if (occurrence.status !== "scheduled") {
      throw new ConvexError("Occurrence is not scheduled");
    }
    if (occurrence.startsAt <= Date.now()) {
      throw new ConvexError("Occurrence has already started");
    }
    const eventType = await ctx.db.get("eventTypes", occurrence.eventTypeId);
    if (!eventType || eventType.organizationId !== org._id) {
      throw new ConvexError("Event type not found in this organization");
    }
    if (eventType.status !== "active") {
      throw new ConvexError("Event type is archived");
    }
    return approvePendingRegistrationRecord(
      ctx,
      registration,
      occurrence,
      ctx.actor.profile._id,
    );
  },
});

export const rejectRegistration = authzMutation({
  args: { registrationId: v.id("registrations") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    const registration = await loadRegistration(
      ctx,
      args.registrationId,
      org._id,
    );
    await assertNotBookingManaged(ctx, registration);
    if (registration.status !== "pendingApproval") {
      throw new ConvexError(
        `Cannot reject a registration in status ${registration.status}`,
      );
    }
    await ctx.db.patch("registrations", registration._id, {
      status: "cancelled",
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "registration.rejected",
      targetType: "registration",
      targetId: registration._id,
    });
    return { status: "cancelled" as const };
  },
});

export const transferRegistration = authzMutation({
  rateLimit: "transferRegistration",
  args: {
    registrationId: v.id("registrations"),
    targetProfileId: v.id("userProfile"),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const registration = await loadRegistration(
      ctx,
      args.registrationId,
      org._id,
    );
    const relationship =
      registration.participantProfileId === ctx.actor.profile._id
        ? "owner"
        : "none";
    requirePolicy(ctx.actor, "booking.manage", relationship);
    if (args.targetProfileId === registration.participantProfileId) {
      throw new ConvexError("Target is already the participant");
    }
    const occurrence = await ctx.db.get(
      "occurrences",
      registration.occurrenceId,
    );
    if (!occurrence || occurrence.organizationId !== org._id) {
      throw new ConvexError("Occurrence not found in this organization");
    }
    if (occurrence.status !== "scheduled") {
      throw new ConvexError("Occurrence is not open for transfer");
    }
    if (occurrence.startsAt <= Date.now()) {
      throw new ConvexError("Occurrence has already started");
    }
    const eventType = await ctx.db.get("eventTypes", occurrence.eventTypeId);
    if (!eventType || eventType.organizationId !== org._id) {
      throw new ConvexError("Event type not found in this organization");
    }
    if (eventType.status !== "active") {
      throw new ConvexError("Event type is archived");
    }
    assertEventTypeAvailable(eventType);
    const isStaffTier =
      ctx.actor.orgRole === "owner" ||
      ctx.actor.orgRole === "admin" ||
      ctx.actor.orgRole === "staff";
    if (eventType.visibility === "private" && !isStaffTier) {
      throw new ConvexError(
        "Forbidden: only staff can transfer a private event registration",
      );
    }
    await assertNotBookingManaged(ctx, registration);
    const transferable = [
      "registered",
      "confirmed",
      "waitlisted",
      "pendingApproval",
    ];
    if (!transferable.includes(registration.status)) {
      throw new ConvexError(
        `Cannot transfer a registration in status ${registration.status}`,
      );
    }
    const ineligible = new ConvexError(
      "Target is not eligible for this transfer",
    );
    const target = await ctx.db.get("userProfile", args.targetProfileId);
    if (!target) {
      throw ineligible;
    }
    if (isSuspendedProfile(target)) {
      throw ineligible;
    }
    const membership = await getMembership(ctx, org._id, args.targetProfileId);
    if (membership?.status !== "active") {
      throw ineligible;
    }
    const targetRegistrations = await ctx.db
      .query("registrations")
      .withIndex("by_occurrence_participant", (q) =>
        q
          .eq("occurrenceId", registration.occurrenceId)
          .eq("participantProfileId", args.targetProfileId),
      )
      .collect();
    if (targetRegistrations.some((r) => r.status !== "cancelled")) {
      throw ineligible;
    }
    const checkInCode = checkInCodeFor(registration._id, args.targetProfileId);
    await ctx.db.patch("registrations", registration._id, {
      participantProfileId: args.targetProfileId,
      checkInCode,
      formResponses: undefined,
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "registration.transferred",
      targetType: "registration",
      targetId: registration._id,
      details: `from=${registration.participantProfileId} to=${args.targetProfileId}`,
    });
    return { status: registration.status };
  },
});

async function transitionLoadedRegistration(
  ctx: {
    db: import("../_generated/server").MutationCtx["db"];
    actor: Actor;
  },
  args: {
    organizationId: Id<"organizations">;
    registration: Doc<"registrations">;
    from: ReadonlyArray<string>;
    to: Doc<"registrations">["status"];
    action: string;
    details?: string;
  },
) {
  const { registration, from, to } = args;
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
    organizationId: args.organizationId,
    actorProfileId: ctx.actor.profile._id,
    action: args.action,
    targetType: "registration",
    targetId: registration._id,
    details: args.details,
  });
}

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
  await transitionLoadedRegistration(ctx, {
    organizationId: org._id,
    registration,
    from,
    to,
    action,
  });
}

export const checkInByCode = authzMutation({
  rateLimit: "checkInByCode",
  args: { code: v.string() },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    const code = args.code.trim();
    if (!code) {
      throw new ConvexError("Check-in code is required");
    }
    const matches = await ctx.db
      .query("registrations")
      .withIndex("by_org_code", (q) =>
        q.eq("organizationId", org._id).eq("checkInCode", code),
      )
      .collect();
    if (matches.length === 0) {
      throw new ConvexError("Check-in code not found");
    }
    if (matches.length > 1) {
      throw new ConvexError("Check-in code is ambiguous");
    }
    const registration = matches[0];
    if (!registration) {
      throw new ConvexError("Check-in code not found");
    }
    await transitionLoadedRegistration(ctx, {
      organizationId: org._id,
      registration,
      from: ["registered", "confirmed"],
      to: "checkedIn",
      action: "registration.checkedIn",
      details: "viaCode",
    });
    return {
      registrationId: registration._id,
      occurrenceId: registration.occurrenceId,
    };
  },
});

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
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const allRows = await ctx.db
      .query("registrations")
      .withIndex("by_participant", (q) =>
        q.eq("participantProfileId", ctx.actor.profile._id),
      )
      .order("desc")
      .collect();
    const rows = allRows.filter((r) => r.organizationId === org._id);
    const out = [];
    for (const r of rows) {
      const occurrence = await ctx.db.get("occurrences", r.occurrenceId);
      if (!occurrence || occurrence.organizationId !== org._id) continue;
      const eventType = await ctx.db.get("eventTypes", occurrence.eventTypeId);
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

const ATTENDEE_CSV_COLUMNS = [
  "registrationId",
  "participantName",
  "participantEmail",
  "status",
  "checkInCode",
  "registrationCreatedAt",
];

export const exportOccurrenceCsv = authzQuery({
  args: { occurrenceId: v.id("occurrences") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    const occurrence = await loadOccurrence(ctx, args.occurrenceId, org._id);
    const regs = await ctx.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occurrence._id),
      )
      .collect();
    const sorted = [...regs].sort((a, b) => {
      if (a._creationTime !== b._creationTime) {
        return a._creationTime - b._creationTime;
      }
      if (a._id < b._id) return -1;
      if (a._id > b._id) return 1;
      return 0;
    });
    const rows: Array<Record<string, string>> = [];
    for (const r of sorted) {
      const profile = await ctx.db.get("userProfile", r.participantProfileId);
      rows.push({
        registrationId: r._id,
        participantName: profile?.name ?? "Unknown",
        participantEmail: profile?.email ?? "",
        status: r.status,
        checkInCode: r.checkInCode ?? "",
        registrationCreatedAt: new Date(r._creationTime).toISOString(),
      });
    }
    const csv = toCsv(rows, ATTENDEE_CSV_COLUMNS);
    return { filename: `occurrence-${occurrence._id}.csv`, csv };
  },
});
