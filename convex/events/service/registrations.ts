import { ConvexError } from "convex/values";
import { toCsv } from "../../../shared/csv";
import { validateForm } from "../../../shared/forms";
import { isRecord, mixFnv1a32 } from "../../../shared/primitives";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import {
  getBookingById,
  listBookingDocsByOccurrence,
} from "../../bookings/service";
import { MODERATION_LIMITS, normalizeBoundedText } from "../../content/service";
import {
  getMembership,
  getProfileById,
  isProfileSuspendedProfile,
} from "../../identity/helpers";
import { writeAudit } from "../../lib/audit";
import { assertBoundedRows } from "../../lib/boundedRows";
import {
  compareByCreationAsc,
  compareByCreationDesc,
  resolveScanLimit,
  resolveSortOrder,
  sliceLookaheadPage,
} from "../../lib/invariants";
import { isModerationVisible } from "../../lib/moderationState";
import { loadOccurrenceInOrg } from "./occurrences";

function fail(message: string): never {
  throw new ConvexError(message);
}
type ReadCtx = Pick<QueryCtx, "db">;
type WriteCtx = Pick<MutationCtx, "db">;
type DbCtx = ReadCtx | WriteCtx;
const MAX_LINKED_BOOKINGS_SCAN = 200;
const PROMOTION_BATCH_SIZE = 200;
const MAX_PROMOTION_ABSOLUTE_SCAN = 5000;
export const MAX_EXPORT_UNIQUE_PROFILES = 3500;
const PROFILE_LOOKUP_BATCH_SIZE = 100;
export const MAX_OCCURRENCE_PARTICIPANT_REGS = 100;
export const MAX_OCCURRENCE_REGISTRATION_SCAN = 5000;
export const MAX_LIST_SCAN = 1000;
export const MAX_REGISTRATION_SCAN = 2000;
export const SEAT_HOLDING = [
  "registered",
  "confirmed",
  "checkedIn",
  "attended",
] as const;
const SEAT_HOLDING_SET: ReadonlySet<string> = new Set(SEAT_HOLDING);
export function isSeatHoldingStatus(status: string) {
  return SEAT_HOLDING_SET.has(status);
}
export async function countSeatHolding(
  ctx: DbCtx,
  occurrenceId: Id<"occurrences">,
): Promise<number> {
  let total = 0;
  for (const status of SEAT_HOLDING) {
    const rows = await ctx.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occurrenceId).eq("status", status),
      )
      .take(MAX_REGISTRATION_SCAN + 1);
    if (rows.length > MAX_REGISTRATION_SCAN)
      fail(
        `Too many registrations to count seats (max ${MAX_REGISTRATION_SCAN} per status)`,
      );
    total += rows.length;
  }
  return total;
}
export interface ListRegistrationDocsByOrgStatusArgs {
  organizationId: Id<"organizations">;
  status?: Doc<"registrations">["status"];
  order?: "asc" | "desc";
  limit?: number;
}
export async function listRegistrationDocsByOrgStatus(
  ctx: DbCtx,
  args: ListRegistrationDocsByOrgStatusArgs,
) {
  const limit = resolveScanLimit(args.limit, MAX_REGISTRATION_SCAN);
  const order = resolveSortOrder(args.order);
  const status = args.status;
  const indexed =
    status !== undefined
      ? ctx.db
          .query("registrations")
          .withIndex("by_org_status", (q) =>
            q.eq("organizationId", args.organizationId).eq("status", status),
          )
      : ctx.db
          .query("registrations")
          .withIndex("by_org_status", (q) =>
            q.eq("organizationId", args.organizationId),
          );
  const raw = await indexed.order(order).take(limit + 1);
  return sliceLookaheadPage(raw, limit);
}
export interface ListRegistrationDocsByOccurrenceArgs {
  occurrenceId: Id<"occurrences">;
  status?: Doc<"registrations">["status"];
  order?: "asc" | "desc";
  limit?: number;
}
export async function listRegistrationDocsByOccurrence(
  ctx: DbCtx,
  args: ListRegistrationDocsByOccurrenceArgs,
) {
  const limit = resolveScanLimit(args.limit, MAX_REGISTRATION_SCAN);
  const order = resolveSortOrder(args.order);
  const status = args.status;
  const indexed =
    status !== undefined
      ? ctx.db
          .query("registrations")
          .withIndex("by_occurrence_status", (q) =>
            q.eq("occurrenceId", args.occurrenceId).eq("status", status),
          )
      : ctx.db
          .query("registrations")
          .withIndex("by_occurrence_status", (q) =>
            q.eq("occurrenceId", args.occurrenceId),
          );
  const raw = await indexed.order(order).take(limit + 1);
  return sliceLookaheadPage(raw, limit);
}
async function loadRegistration(
  ctx: ReadCtx,
  registrationId: Id<"registrations">,
  organizationId: Id<"organizations">,
) {
  const registration = await ctx.db.get("registrations", registrationId);
  if (!registration || registration.organizationId !== organizationId)
    fail("Registration not found in this organization");
  return registration;
}
export async function getRegistrationById(
  ctx: DbCtx,
  registrationId: Id<"registrations">,
) {
  return await ctx.db.get("registrations", registrationId);
}
export async function getRegistrationStatusForBooking(
  ctx: DbCtx,
  args: { bookingId: Id<"bookings">; organizationId?: Id<"organizations"> },
): Promise<Doc<"registrations">["status"] | null> {
  const rows = assertBoundedRows(
    await ctx.db
      .query("registrations")
      .withIndex("by_booking", (q) => q.eq("bookingId", args.bookingId))
      .take(MAX_OCCURRENCE_PARTICIPANT_REGS + 1),
    MAX_OCCURRENCE_PARTICIPANT_REGS,
    "Registrations for booking",
  );
  const scoped =
    args.organizationId === undefined
      ? rows
      : rows.filter((row) => row.organizationId === args.organizationId);
  return (
    (scoped.find((row) => row.status !== "cancelled") ?? scoped[0])?.status ??
    null
  );
}
export async function getRegistrationForOrganization(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    registrationId: Id<"registrations">;
  },
) {
  return await loadRegistration(ctx, args.registrationId, args.organizationId);
}
async function isEligibleParticipant(
  ctx: WriteCtx,
  organizationId: Id<"organizations">,
  participantProfileId: Id<"userProfile">,
) {
  const profile = await getProfileById(ctx, participantProfileId);
  if (!profile) return false;
  if (profile.accountDeletedAt !== undefined) return false;
  if (isProfileSuspendedProfile(profile)) return false;
  const membership = await getMembership(
    ctx,
    organizationId,
    participantProfileId,
  );
  return membership?.status === "active";
}
async function assertEligibleParticipant(
  ctx: WriteCtx,
  organizationId: Id<"organizations">,
  participantProfileId: Id<"userProfile">,
) {
  if (!(await isEligibleParticipant(ctx, organizationId, participantProfileId)))
    fail("Participant is not an active member of this organization");
}
async function assertNotBookingManaged(
  ctx: WriteCtx,
  registration: Doc<"registrations">,
) {
  const managedMessage =
    "Registration is managed by a linked booking; use the booking lifecycle endpoints.";
  if (registration.bookingId !== undefined) {
    const explicit = await getBookingById(ctx, {
      bookingId: registration.bookingId,
      organizationId: registration.organizationId,
    });
    if (
      explicit &&
      explicit.status !== "cancelled" &&
      explicit.status !== "rejected"
    )
      fail(managedMessage);
  }
  const bookingsScan = await listBookingDocsByOccurrence(ctx, {
    occurrenceId: registration.occurrenceId,
    organizationId: registration.organizationId,
    limit: MAX_LINKED_BOOKINGS_SCAN,
  });
  if (bookingsScan.truncated)
    fail(
      `Too many linked bookings to verify registration ownership (max ${MAX_LINKED_BOOKINGS_SCAN}); ${managedMessage}`,
    );
  const linked = bookingsScan.rows.find(
    (booking) =>
      booking.participantProfileId === registration.participantProfileId &&
      booking.status !== "cancelled" &&
      booking.status !== "rejected" &&
      (booking.eventTypeId === undefined ||
        booking.eventTypeId === registration.eventTypeId),
  );
  if (linked) fail(managedMessage);
}
export async function recountAndPromote(
  ctx: WriteCtx,
  occurrence: Doc<"occurrences">,
) {
  let seatCount = await countSeatHolding(ctx, occurrence._id);
  const promoted: Array<Id<"registrations">> = [];
  const eventType = await ctx.db.get("eventTypes", occurrence.eventTypeId);
  const approvalMode = eventType?.registrationMode === "approval";
  if (
    !approvalMode &&
    occurrence.status === "scheduled" &&
    occurrence.startsAt > Date.now()
  ) {
    const eligibilityCache = new Map<Id<"userProfile">, boolean>();
    let scanned = 0;
    while (seatCount < occurrence.capacity) {
      if (scanned >= MAX_PROMOTION_ABSOLUTE_SCAN) {
        const more = await ctx.db
          .query("registrations")
          .withIndex("by_occurrence_status", (q) =>
            q.eq("occurrenceId", occurrence._id).eq("status", "waitlisted"),
          )
          .order("asc")
          .first();
        if (more)
          fail(
            `Too many waitlisted registrations to promote (max ${MAX_PROMOTION_ABSOLUTE_SCAN})`,
          );
        break;
      }
      const batchSize = Math.min(
        PROMOTION_BATCH_SIZE,
        MAX_PROMOTION_ABSOLUTE_SCAN - scanned,
      );
      const batch = await ctx.db
        .query("registrations")
        .withIndex("by_occurrence_status", (q) =>
          q.eq("occurrenceId", occurrence._id).eq("status", "waitlisted"),
        )
        .order("asc")
        .take(batchSize);
      if (batch.length === 0) break;
      for (const next of batch) {
        if (seatCount >= occurrence.capacity) break;
        scanned++;
        let eligible = eligibilityCache.get(next.participantProfileId);
        if (eligible === undefined) {
          eligible = await isEligibleParticipant(
            ctx,
            occurrence.organizationId,
            next.participantProfileId,
          );
          eligibilityCache.set(next.participantProfileId, eligible);
        }
        if (!eligible) {
          await ctx.db.patch("registrations", next._id, {
            status: "cancelled",
          });
          continue;
        }
        await ctx.db.patch("registrations", next._id, {
          status: "registered",
        });
        promoted.push(next._id);
        seatCount++;
      }
      if (batch.length < batchSize) break;
    }
  }
  await ctx.db.patch("occurrences", occurrence._id, {
    registeredCount: seatCount,
  });
  return promoted;
}
function assertEventTypeAvailable(eventType: Doc<"eventTypes">) {
  if (eventType.availability === "unavailable")
    fail("Event type is unavailable for registration");
  if (!isModerationVisible(eventType.moderationStatus))
    fail("Event type is not available");
}
export async function createRegistrationRecord(
  ctx: WriteCtx,
  args: {
    occurrence: Doc<"occurrences">;
    eventType: Doc<"eventTypes">;
    participantProfileId: Id<"userProfile">;
    formResponses?: string;
    actorProfileId: Id<"userProfile">;
    bookingId?: Id<"bookings">;
  },
) {
  const { occurrence, eventType } = args;
  assertEventTypeAvailable(eventType);
  await assertEligibleParticipant(
    ctx,
    occurrence.organizationId,
    args.participantProfileId,
  );
  const trimmedFormResponses =
    args.formResponses !== undefined
      ? normalizeBoundedText(
          args.formResponses,
          "formResponses",
          MODERATION_LIMITS.maxFormResponsesLength,
        )
      : undefined;
  const normalizedFormResponses =
    trimmedFormResponses !== undefined && trimmedFormResponses !== ""
      ? trimmedFormResponses
      : undefined;
  const duplicates = assertBoundedRows(
    await ctx.db
      .query("registrations")
      .withIndex("by_occurrence_participant", (q) =>
        q
          .eq("occurrenceId", occurrence._id)
          .eq("participantProfileId", args.participantProfileId),
      )
      .take(MAX_OCCURRENCE_PARTICIPANT_REGS + 1),
    MAX_OCCURRENCE_PARTICIPANT_REGS,
    "Registrations for occurrence participant",
  );
  if (duplicates.some((d) => d.status !== "cancelled"))
    fail("Participant already has an active registration for this occurrence");
  let rawParsed: unknown;
  if (normalizedFormResponses !== undefined)
    try {
      const parsed: unknown = JSON.parse(normalizedFormResponses);
      rawParsed = parsed;
    } catch {
      fail("formResponses must be valid JSON");
    }
  const formFields = eventType.formFields;
  let storedResponses: string | undefined;
  if (formFields !== undefined && formFields.length > 0) {
    const parsedInput = rawParsed === undefined ? {} : rawParsed;
    if (!isRecord(parsedInput))
      fail("Invalid registration form: formResponses must be a JSON object");
    const result = validateForm(formFields, parsedInput);
    if (!result.valid) {
      const first = result.errors[0];
      fail(
        `Invalid registration form: ${first?.message ?? "validation failed"}`,
      );
    }
    storedResponses = JSON.stringify(result.cleaned);
  } else if (normalizedFormResponses !== undefined) {
    if (!isRecord(rawParsed)) fail("formResponses must be a JSON object");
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
    ...(args.bookingId !== undefined ? { bookingId: args.bookingId } : {}),
    formResponses: storedResponses,
  });
  await ctx.db.patch("registrations", registrationId, {
    checkInCode: checkInCodeFor(registrationId, args.participantProfileId),
  });
  if (status === "registered")
    await ctx.db.patch("occurrences", occurrence._id, {
      registeredCount: seatCount + 1,
    });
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
export async function cancelRegistrationRecord(
  ctx: WriteCtx,
  args: {
    registration: Doc<"registrations">;
    actorProfileId: Id<"userProfile">;
  },
) {
  const { registration } = args;
  if (registration.status === "cancelled") return { promoted: [] };
  if (
    registration.status === "checkedIn" ||
    registration.status === "attended" ||
    registration.status === "noShow"
  )
    fail(`Cannot cancel a registration in status ${registration.status}`);
  const wasSeatHolding = isSeatHoldingStatus(registration.status);
  await ctx.db.patch("registrations", registration._id, {
    status: "cancelled",
  });
  let promoted: Array<Id<"registrations">> = [];
  if (wasSeatHolding) {
    const occurrence = await ctx.db.get(
      "occurrences",
      registration.occurrenceId,
    );
    if (occurrence) promoted = await recountAndPromote(ctx, occurrence);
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
export async function approvePendingRegistrationRecord(
  ctx: WriteCtx,
  registration: Doc<"registrations">,
  occurrence: Doc<"occurrences">,
  actorProfileId: Id<"userProfile">,
) {
  if (registration.status !== "pendingApproval")
    fail(`Cannot approve a registration in status ${registration.status}`);
  await assertEligibleParticipant(
    ctx,
    occurrence.organizationId,
    registration.participantProfileId,
  );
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
export async function listRegistrationsForOccurrenceParticipant(
  ctx: DbCtx,
  args: {
    occurrenceId: Id<"occurrences">;
    participantProfileId: Id<"userProfile">;
  },
) {
  const rows = await ctx.db
    .query("registrations")
    .withIndex("by_occurrence_participant", (q) =>
      q
        .eq("occurrenceId", args.occurrenceId)
        .eq("participantProfileId", args.participantProfileId),
    )
    .take(MAX_OCCURRENCE_PARTICIPANT_REGS + 1);
  if (rows.length > MAX_OCCURRENCE_PARTICIPANT_REGS)
    fail("Too many linked registrations for this occurrence participant");
  return rows;
}
export async function syncOccurrenceSeat(
  ctx: WriteCtx,
  booking: Doc<"bookings">,
  mode: "release" | "reserve",
  actorProfileId: Id<"userProfile">,
) {
  const occurrenceId = booking.occurrenceId;
  if (!occurrenceId) return null;
  const explicitRows = await ctx.db
    .query("registrations")
    .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
    .take(MAX_OCCURRENCE_PARTICIPANT_REGS + 1);
  if (explicitRows.length > MAX_OCCURRENCE_PARTICIPANT_REGS)
    fail("Too many linked registrations for this booking");
  let active = explicitRows.find((r) => r.status !== "cancelled");
  let foreignActive: Doc<"registrations"> | undefined;
  if (!active) {
    const regs = await listRegistrationsForOccurrenceParticipant(ctx, {
      occurrenceId,
      participantProfileId: booking.participantProfileId,
    });
    active = regs.find(
      (r) => r.status !== "cancelled" && r.bookingId === undefined,
    );
    foreignActive = regs.find(
      (r) =>
        r.status !== "cancelled" &&
        r.bookingId !== undefined &&
        r.bookingId !== booking._id,
    );
  }
  if (mode === "release") {
    if (
      active &&
      (active.bookingId === undefined || active.bookingId === booking._id) &&
      active.status !== "checkedIn" &&
      active.status !== "attended" &&
      active.status !== "noShow"
    )
      await cancelRegistrationRecord(ctx, {
        registration: active,
        actorProfileId,
      });
    return null;
  }
  const occurrence = await ctx.db.get("occurrences", occurrenceId);
  if (!occurrence || occurrence.organizationId !== booking.organizationId)
    fail("Linked occurrence not found");
  if (occurrence.status === "completed") return null;
  if (occurrence.status !== "scheduled" || occurrence.startsAt <= Date.now())
    fail("Linked occurrence is no longer scheduled in the future");
  if (
    foreignActive ||
    (active &&
      active.bookingId !== undefined &&
      active.bookingId !== booking._id)
  )
    fail(
      "Participant already has an active registration for this occurrence owned by another booking",
    );
  if (active) {
    if (active.bookingId === undefined)
      await ctx.db.patch("registrations", active._id, {
        bookingId: booking._id,
      });
    if (active.status === "pendingApproval") {
      const approved = await approvePendingRegistrationRecord(
        ctx,
        active,
        occurrence,
        actorProfileId,
      );
      return approved.status;
    }
    return active.status;
  }
  const eventType = await ctx.db.get("eventTypes", occurrence.eventTypeId);
  if (
    !eventType ||
    eventType.organizationId !== booking.organizationId ||
    eventType.status !== "active"
  )
    fail("Linked event type not found");
  const created = await createRegistrationRecord(ctx, {
    occurrence,
    eventType,
    participantProfileId: booking.participantProfileId,
    formResponses: booking.formResponses,
    actorProfileId,
    bookingId: booking._id,
  });
  if (created.status === "pendingApproval") {
    const createdRegistration = await getRegistrationById(
      ctx,
      created.registrationId,
    );
    if (!createdRegistration) fail("Registration not found");
    const approved = await approvePendingRegistrationRecord(
      ctx,
      createdRegistration,
      occurrence,
      actorProfileId,
    );
    return approved.status;
  }
  return created.status;
}
export async function registerForOccurrence(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    actorIsStaffTier: boolean;
    occurrenceId: Id<"occurrences">;
    formResponses?: string;
  },
) {
  const formResponses =
    args.formResponses !== undefined
      ? normalizeBoundedText(
          args.formResponses,
          "formResponses",
          MODERATION_LIMITS.maxFormResponsesLength,
        )
      : undefined;
  const occurrence = await loadOccurrenceInOrg(
    ctx,
    args.occurrenceId,
    args.organizationId,
  );
  if (occurrence.status !== "scheduled")
    fail("Occurrence is not open for registration");
  if (occurrence.startsAt <= Date.now()) fail("Occurrence has already started");
  const eventType = await ctx.db.get("eventTypes", occurrence.eventTypeId);
  if (!eventType || eventType.organizationId !== args.organizationId)
    fail("Event type not found");
  if (eventType.status !== "active") fail("Event type is archived");
  assertEventTypeAvailable(eventType);
  if (eventType.visibility === "private" && !args.actorIsStaffTier)
    fail("Forbidden: this event is private");
  return await createRegistrationRecord(ctx, {
    occurrence,
    eventType,
    participantProfileId: args.actorProfileId,
    formResponses,
    actorProfileId: args.actorProfileId,
  });
}
export async function cancelRegistration(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    registration: Doc<"registrations">;
    actorProfileId: Id<"userProfile">;
  },
) {
  if (args.registration.organizationId !== args.organizationId)
    fail("Registration not found in this organization");
  await assertNotBookingManaged(ctx, args.registration);
  const { promoted } = await cancelRegistrationRecord(ctx, {
    registration: args.registration,
    actorProfileId: args.actorProfileId,
  });
  return { promotedRegistrationId: promoted[0] ?? null };
}
export async function approveRegistration(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    registrationId: Id<"registrations">;
    actorProfileId: Id<"userProfile">;
  },
) {
  const registration = await loadRegistration(
    ctx,
    args.registrationId,
    args.organizationId,
  );
  await assertNotBookingManaged(ctx, registration);
  if (registration.status !== "pendingApproval")
    fail(`Cannot approve a registration in status ${registration.status}`);
  if (registration.participantProfileId === args.actorProfileId)
    fail("You cannot approve your own registration");
  const occurrence = await loadOccurrenceInOrg(
    ctx,
    registration.occurrenceId,
    args.organizationId,
  );
  if (occurrence.status === "cancelled") fail("Occurrence is cancelled");
  if (occurrence.status !== "scheduled") fail("Occurrence is not scheduled");
  if (occurrence.startsAt <= Date.now()) fail("Occurrence has already started");
  const eventType = await ctx.db.get("eventTypes", occurrence.eventTypeId);
  if (!eventType || eventType.organizationId !== args.organizationId)
    fail("Event type not found in this organization");
  if (eventType.status !== "active") fail("Event type is archived");
  return await approvePendingRegistrationRecord(
    ctx,
    registration,
    occurrence,
    args.actorProfileId,
  );
}
export async function rejectRegistration(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    registrationId: Id<"registrations">;
    actorProfileId: Id<"userProfile">;
  },
) {
  const registration = await loadRegistration(
    ctx,
    args.registrationId,
    args.organizationId,
  );
  await assertNotBookingManaged(ctx, registration);
  if (registration.status !== "pendingApproval")
    fail(`Cannot reject a registration in status ${registration.status}`);
  await ctx.db.patch("registrations", registration._id, {
    status: "cancelled",
  });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "registration.rejected",
    targetType: "registration",
    targetId: registration._id,
  });
  return { status: "cancelled" };
}
export async function transferRegistration(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    registration: Doc<"registrations">;
    actorProfileId: Id<"userProfile">;
    actorIsStaffTier: boolean;
    targetProfileId: Id<"userProfile">;
  },
) {
  const { registration } = args;
  if (registration.organizationId !== args.organizationId)
    fail("Registration not found in this organization");
  if (args.targetProfileId === registration.participantProfileId)
    fail("Target is already the participant");
  const occurrence = await ctx.db.get("occurrences", registration.occurrenceId);
  if (!occurrence || occurrence.organizationId !== args.organizationId)
    fail("Occurrence not found in this organization");
  if (occurrence.status !== "scheduled")
    fail("Occurrence is not open for transfer");
  if (occurrence.startsAt <= Date.now()) fail("Occurrence has already started");
  const eventType = await ctx.db.get("eventTypes", occurrence.eventTypeId);
  if (!eventType || eventType.organizationId !== args.organizationId)
    fail("Event type not found in this organization");
  if (eventType.status !== "active") fail("Event type is archived");
  assertEventTypeAvailable(eventType);
  if (eventType.visibility === "private" && !args.actorIsStaffTier)
    fail("Forbidden: only staff can transfer a private event registration");
  await assertNotBookingManaged(ctx, registration);
  if (
    !["registered", "confirmed", "waitlisted", "pendingApproval"].includes(
      registration.status,
    )
  )
    fail(`Cannot transfer a registration in status ${registration.status}`);
  if (
    !(await isEligibleParticipant(
      ctx,
      args.organizationId,
      args.targetProfileId,
    ))
  )
    fail("Target is not eligible for this transfer");
  const targetRegistrations = assertBoundedRows(
    await ctx.db
      .query("registrations")
      .withIndex("by_occurrence_participant", (q) =>
        q
          .eq("occurrenceId", registration.occurrenceId)
          .eq("participantProfileId", args.targetProfileId),
      )
      .take(MAX_OCCURRENCE_PARTICIPANT_REGS + 1),
    MAX_OCCURRENCE_PARTICIPANT_REGS,
    "Registrations for transfer target",
  );
  if (targetRegistrations.some((r) => r.status !== "cancelled"))
    fail("Target is not eligible for this transfer");
  await ctx.db.patch("registrations", registration._id, {
    participantProfileId: args.targetProfileId,
    checkInCode: checkInCodeFor(registration._id, args.targetProfileId),
    formResponses: undefined,
  });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "registration.transferred",
    targetType: "registration",
    targetId: registration._id,
    details: `from=${registration.participantProfileId} to=${args.targetProfileId}`,
  });
  return { status: registration.status };
}
async function transitionLoadedRegistration(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    registration: Doc<"registrations">;
    actorProfileId: Id<"userProfile">;
    from: ReadonlyArray<string>;
    to: Doc<"registrations">["status"];
    action: string;
    details?: string;
  },
) {
  const { registration, from, to } = args;
  if (!from.includes(registration.status))
    fail(`Cannot move registration from ${registration.status} to ${to}`);
  const occurrence = await ctx.db.get("occurrences", registration.occurrenceId);
  if (occurrence?.status === "cancelled") fail("Occurrence is cancelled");
  await ctx.db.patch("registrations", registration._id, { status: to });
  if (to === "noShow" && occurrence) await recountAndPromote(ctx, occurrence);
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: args.action,
    targetType: "registration",
    targetId: registration._id,
    details: args.details,
  });
}
interface RegistrationTransitionArgs {
  organizationId: Id<"organizations">;
  registrationId: Id<"registrations">;
  actorProfileId: Id<"userProfile">;
}
async function transitionRegistration(
  ctx: WriteCtx,
  args: RegistrationTransitionArgs,
  from: ReadonlyArray<string>,
  to: Doc<"registrations">["status"],
  action: string,
) {
  const registration = await loadRegistration(
    ctx,
    args.registrationId,
    args.organizationId,
  );
  await transitionLoadedRegistration(ctx, {
    organizationId: args.organizationId,
    registration,
    actorProfileId: args.actorProfileId,
    from,
    to,
    action,
  });
}
export async function checkInByCode(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    code: string;
  },
) {
  const code = args.code.trim();
  if (!code) fail("Check-in code is required");
  const matches = await ctx.db
    .query("registrations")
    .withIndex("by_org_code", (q) =>
      q.eq("organizationId", args.organizationId).eq("checkInCode", code),
    )
    .take(2);
  if (matches.length === 0) fail("Check-in code not found");
  if (matches.length > 1) fail("Check-in code is ambiguous");
  const registration = matches[0];
  if (!registration) fail("Check-in code not found");
  await transitionLoadedRegistration(ctx, {
    organizationId: args.organizationId,
    registration,
    actorProfileId: args.actorProfileId,
    from: ["registered", "confirmed"],
    to: "checkedIn",
    action: "registration.checkedIn",
    details: "viaCode",
  });
  return {
    registrationId: registration._id,
    occurrenceId: registration.occurrenceId,
  };
}
export async function confirmRegistration(
  ctx: WriteCtx,
  args: RegistrationTransitionArgs,
) {
  await transitionRegistration(
    ctx,
    args,
    ["registered"],
    "confirmed",
    "registration.confirmed",
  );
}
export async function checkInRegistration(
  ctx: WriteCtx,
  args: RegistrationTransitionArgs,
) {
  await transitionRegistration(
    ctx,
    args,
    ["registered", "confirmed"],
    "checkedIn",
    "registration.checkedIn",
  );
}
export async function markAttendedRegistration(
  ctx: WriteCtx,
  args: RegistrationTransitionArgs,
) {
  await transitionRegistration(
    ctx,
    args,
    ["checkedIn"],
    "attended",
    "registration.attended",
  );
}
export async function markNoShowRegistration(
  ctx: WriteCtx,
  args: RegistrationTransitionArgs,
) {
  await transitionRegistration(
    ctx,
    args,
    ["registered", "confirmed"],
    "noShow",
    "registration.noShow",
  );
}
export interface OccurrenceRegistrationDto {
  _id: Id<"registrations">;
  _creationTime: number;
  organizationId: Id<"organizations">;
  occurrenceId: Id<"occurrences">;
  eventTypeId: Id<"eventTypes">;
  participantProfileId: Id<"userProfile">;
  status: Doc<"registrations">["status"];
  participantName: string;
  participantEmail: string | null;
}
export interface MyRegistrationDto {
  _id: Id<"registrations">;
  _creationTime: number;
  organizationId: Id<"organizations">;
  occurrenceId: Id<"occurrences">;
  eventTypeId: Id<"eventTypes">;
  participantProfileId: Id<"userProfile">;
  status: Doc<"registrations">["status"];
  occurrenceStartsAt: number | null;
  occurrenceStatus: Doc<"occurrences">["status"] | null;
  eventTypeName: string;
}
function registrationBaseDto(registration: Doc<"registrations">) {
  return {
    _id: registration._id,
    _creationTime: registration._creationTime,
    organizationId: registration.organizationId,
    occurrenceId: registration.occurrenceId,
    eventTypeId: registration.eventTypeId,
    participantProfileId: registration.participantProfileId,
    status: registration.status,
  };
}
function buildOccurrenceRegistrationDto(
  registration: Doc<"registrations">,
  participant: Doc<"userProfile"> | null,
  viewerIsStaff: boolean,
) {
  return {
    ...registrationBaseDto(registration),
    participantName: participant?.name ?? "Unknown",
    participantEmail: viewerIsStaff ? (participant?.email ?? null) : null,
  };
}
function buildMyRegistrationDto(
  registration: Doc<"registrations">,
  occurrence: Doc<"occurrences">,
  eventTypeName: string,
) {
  return {
    ...registrationBaseDto(registration),
    occurrenceStartsAt: occurrence.startsAt,
    occurrenceStatus: occurrence.status,
    eventTypeName,
  };
}
export async function listRegistrationsForOccurrence(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    occurrenceId: Id<"occurrences">;
    viewerProfileId: Id<"userProfile">;
    viewerIsStaff: boolean;
    limit?: number;
  },
) {
  const limit = resolveScanLimit(args.limit, MAX_LIST_SCAN);
  const occurrence = await loadOccurrenceInOrg(
    ctx,
    args.occurrenceId,
    args.organizationId,
  );
  const raw = !args.viewerIsStaff
    ? await ctx.db
        .query("registrations")
        .withIndex("by_occurrence_participant", (q) =>
          q
            .eq("occurrenceId", occurrence._id)
            .eq("participantProfileId", args.viewerProfileId),
        )
        .order("asc")
        .take(limit)
    : await ctx.db
        .query("registrations")
        .withIndex("by_occurrence_status", (q) =>
          q.eq("occurrenceId", occurrence._id),
        )
        .order("asc")
        .take(limit);
  const items: Array<OccurrenceRegistrationDto> = [];
  for (const registration of raw) {
    const participant = await getProfileById(
      ctx,
      registration.participantProfileId,
    );
    items.push(
      buildOccurrenceRegistrationDto(
        registration,
        participant,
        args.viewerIsStaff,
      ),
    );
  }
  return items.sort(compareByCreationAsc);
}
export async function getMyRegistrations(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    participantProfileId: Id<"userProfile">;
    limit?: number;
  },
) {
  const limit = resolveScanLimit(args.limit, MAX_LIST_SCAN);
  const occurrenceByRegistration = new Map<
    Id<"registrations">,
    Doc<"occurrences"> | null
  >();
  const resolveMatchingOccurrence = async (
    registration: Doc<"registrations">,
  ): Promise<Doc<"occurrences"> | null> => {
    if (occurrenceByRegistration.has(registration._id)) {
      return occurrenceByRegistration.get(registration._id) ?? null;
    }
    let matched: Doc<"occurrences"> | null = null;
    if (registration.organizationId === args.organizationId) {
      const occurrence = await ctx.db.get(
        "occurrences",
        registration.occurrenceId,
      );
      if (occurrence && occurrence.organizationId === args.organizationId) {
        matched = occurrence;
      }
    }
    occurrenceByRegistration.set(registration._id, matched);
    return matched;
  };
  const items: Array<MyRegistrationDto> = [];
  let scanned = 0;
  for await (const registration of ctx.db
    .query("registrations")
    .withIndex("by_participant", (q) =>
      q.eq("participantProfileId", args.participantProfileId),
    )
    .order("desc")) {
    scanned += 1;
    if (scanned > MAX_LIST_SCAN) {
      fail(
        `Too many registrations for this participant (max ${MAX_LIST_SCAN})`,
      );
    }
    const occurrence = await resolveMatchingOccurrence(registration);
    if (!occurrence) continue;
    const eventType = await ctx.db.get("eventTypes", occurrence.eventTypeId);
    items.push(
      buildMyRegistrationDto(
        registration,
        occurrence,
        eventType?.name ?? "Unknown event",
      ),
    );
    if (items.length >= limit) break;
  }
  return items.sort(compareByCreationDesc);
}
const ATTENDEE_CSV_COLUMNS = [
  "registrationId",
  "participantName",
  "participantEmail",
  "status",
  "checkInCode",
  "registrationCreatedAt",
];
export async function exportOccurrenceCsv(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    occurrenceId: Id<"occurrences">;
  },
) {
  const occurrence = await loadOccurrenceInOrg(
    ctx,
    args.occurrenceId,
    args.organizationId,
  );
  const regs = assertBoundedRows(
    await ctx.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occurrence._id),
      )
      .take(MAX_OCCURRENCE_REGISTRATION_SCAN + 1),
    MAX_OCCURRENCE_REGISTRATION_SCAN,
    "Registrations for CSV export",
  );
  const sorted = [...regs].sort(compareByCreationAsc);
  const uniqueProfileIds = [
    ...new Set(sorted.map((r) => r.participantProfileId)),
  ];
  if (uniqueProfileIds.length > MAX_EXPORT_UNIQUE_PROFILES)
    fail(
      `Occurrence CSV export exceeds the maximum of ${MAX_EXPORT_UNIQUE_PROFILES} unique participants`,
    );
  const profilesById = new Map<
    Id<"userProfile">,
    Awaited<ReturnType<typeof getProfileById>>
  >();
  for (
    let offset = 0;
    offset < uniqueProfileIds.length;
    offset += PROFILE_LOOKUP_BATCH_SIZE
  ) {
    const batch = uniqueProfileIds.slice(
      offset,
      offset + PROFILE_LOOKUP_BATCH_SIZE,
    );
    const resolved = await Promise.all(
      batch.map((profileId) => getProfileById(ctx, profileId)),
    );
    for (const [index, profile] of resolved.entries()) {
      const profileId = batch[index];
      if (profileId !== undefined) profilesById.set(profileId, profile);
    }
  }
  const rows: Array<Record<string, string>> = sorted.map((r) => {
    const profile = profilesById.get(r.participantProfileId) ?? null;
    return {
      registrationId: r._id,
      participantName: profile?.name ?? "Unknown",
      participantEmail: profile?.email ?? "",
      status: r.status,
      checkInCode: r.checkInCode ?? "",
      registrationCreatedAt: new Date(r._creationTime).toISOString(),
    };
  });
  const csv = toCsv(rows, ATTENDEE_CSV_COLUMNS);
  return { filename: `occurrence-${occurrence._id}.csv`, csv };
}

const HASH_PARAMS: ReadonlyArray<readonly [number, number]> = [
  [0x811c9dc5, 0x01000193],
  [0xdeadbeef, 0x85ebca6b],
];
function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value;
}
/**
 * Two seeded FNV-style 32-bit hashes over length-prefixed UTF-16 code units.
 * Non-cryptographic — for short-lived staff check-in lookups.
 */
export function checkInCodeFor(
  registrationId: string,
  participantProfileId: string,
): string {
  const parts = [
    requireNonEmptyString(registrationId, "registrationId"),
    requireNonEmptyString(participantProfileId, "participantProfileId"),
  ];
  let out = "";
  for (const [seed, multiplier] of HASH_PARAMS) {
    let hash = seed;
    const mix = (n: number) => {
      hash = mixFnv1a32(hash, multiplier, n);
    };
    for (const part of parts) {
      mix(part.length & 0xffff);
      mix((part.length >>> 16) & 0xffff);
      for (let i = 0; i < part.length; i++) mix(part.charCodeAt(i));
      mix(0x1f);
    }
    out += hash.toString(16).padStart(8, "0");
  }
  return out;
}
