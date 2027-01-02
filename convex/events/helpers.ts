import type { PaginationOptions } from "convex/server";
import { ConvexError } from "convex/values";
import type { QuantifiedWindow } from "../../shared/availability";
import { canFitQuantity } from "../../shared/availability";
import { toCsv } from "../../shared/csv";
import type { FieldDef } from "../../shared/forms";
import { validateForm } from "../../shared/forms";
import {
  isRecord,
  MAX_WINDOW_DURATION_MS,
  MS_PER_DAY,
  mixFnv1a32,
} from "../../shared/primitives";
import type { RecurrenceRule } from "../../shared/zonedTime";
import { expandRecurrenceZoned, zonedDayBounds } from "../../shared/zonedTime";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import {
  listActiveBookingLinesForResourceWindow,
  listBookingLineDocsByBooking,
  moveBookingLinesForOccurrenceReschedule,
} from "../bookings/bookingLines";
import {
  getBookingById,
  listBookingDocsByOccurrence,
} from "../bookings/bookingsManage";
import { sumRecordedPaymentsByBooking } from "../bookings/paymentMath";
import {
  getMaterialById,
  getPriceBookById,
  getResourceById,
  listPriceBookRows,
} from "../catalog/helpers";
import { getConversationLocatorForEntity } from "../comms/helpers";
import {
  assertMaxLength,
  enqueueTargetModeration,
  eventTypeModerationTexts,
  MODERATION_LIMITS,
  normalizeBoundedText,
  sameTextList,
  stripModerationMetadata,
} from "../content/helpers";
import {
  claimGatewayFileIds,
  resolveFileRefsForStorageIds,
} from "../filesGateway/helpers";
import {
  getMembership,
  getOrganizationById,
  getProfileById,
  getProfileDisplayName,
  isProfileSuspendedProfile,
} from "../identity/helpers";
import { writeAudit } from "../lib/audit";
import { assertBoundedRows } from "../lib/boundedRows";
import {
  assertEpochMs,
  compareByCreationAsc,
  compareByCreationDesc,
  compareStrings,
  MAX_DATE_MS,
  resolveScanLimit,
  resolveSortOrder,
  sliceLookaheadPage,
} from "../lib/invariants";
import { deriveStockStatus } from "../lib/ledger";
import type { ModerationStatus } from "../lib/moderationState";
import { isModerationVisible } from "../lib/moderationState";
import { getSafeProfilePicUrl } from "../lib/profileHelpers";
import { slugifyGeneric } from "../lib/text";
import {
  cancelNotificationsForAggregate,
  cancelRemindersForAggregate,
} from "../notify/helpers";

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

const DEFAULT_HORIZON_MS = 366 * MS_PER_DAY;

const MAX_OCCURRENCE_DURATION_MS = MAX_WINDOW_DURATION_MS;

const MAX_CAPACITY_SCAN = 1000;

const MAX_UPCOMING_OCCURRENCE_SCAN = 500;

const MAX_EVENT_TYPE_JOIN_SCAN = 1000;

const MAX_SERIES_OCCURRENCE_SCAN = 2000;

export const MAX_OCCURRENCE_SCAN = 2000;

type OccurrenceMutationCtx = Pick<MutationCtx, "db">;

type SchedulerCtx = Pick<MutationCtx, "db" | "scheduler">;

type OccurrenceWindow = { startTime: number; endTime: number };

function validateOccurrenceRange(
  rangeStart: number | undefined,
  rangeEndExclusive: number | undefined,
) {
  if (rangeStart !== undefined) assertEpochMs(rangeStart, "rangeStart");
  if (rangeEndExclusive !== undefined)
    assertEpochMs(rangeEndExclusive, "rangeEndExclusive");
  if (
    rangeStart !== undefined &&
    rangeEndExclusive !== undefined &&
    rangeStart >= rangeEndExclusive
  )
    fail("rangeStart must be before rangeEndExclusive");
}

function assertOccurrenceWindow(startsAt: number, endsAt: number) {
  assertEpochMs(startsAt, "startsAt");
  assertEpochMs(endsAt, "endsAt");
  if (endsAt <= startsAt) fail("endsAt must be after startsAt");
  if (endsAt - startsAt > MAX_OCCURRENCE_DURATION_MS)
    fail("Occurrence duration must not exceed 31 days");
}

function assertPositiveCapacity(capacity: number) {
  if (!Number.isSafeInteger(capacity) || capacity < 1)
    fail("capacity must be a positive integer");
  return capacity;
}

function uniqueIds<T extends string>(ids: ReadonlyArray<T>) {
  return [...new Set(ids)];
}

function sameIdSet(a: ReadonlyArray<string>, b: ReadonlyArray<string>) {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((value, index) => value === sortedB[index]);
}

async function joinedResourceIds(
  ctx: OccurrenceMutationCtx,
  eventTypeId: Id<"eventTypes">,
) {
  const joins = assertBoundedRows(
    await ctx.db
      .query("eventTypeResources")
      .withIndex("by_type", (q) => q.eq("eventTypeId", eventTypeId))
      .take(MAX_EVENT_TYPE_JOIN_SCAN + 1),
    MAX_EVENT_TYPE_JOIN_SCAN,
    "Event type resource links",
  );
  return joins.map((j) => j.resourceId);
}

async function joinedMaterialIds(
  ctx: OccurrenceMutationCtx,
  eventTypeId: Id<"eventTypes">,
) {
  const joins = assertBoundedRows(
    await ctx.db
      .query("eventTypeMaterials")
      .withIndex("by_type", (q) => q.eq("eventTypeId", eventTypeId))
      .take(MAX_EVENT_TYPE_JOIN_SCAN + 1),
    MAX_EVENT_TYPE_JOIN_SCAN,
    "Event type material links",
  );
  return joins.map((j) => j.materialId);
}

interface OwnedByOccurrenceTracker {
  bookingIds: ReadonlySet<Id<"bookings">>;
  window: { startTime: number; endTime: number };
  resourceIds: ReadonlySet<Id<"catalogResources">>;
  creditedBookingIds: Set<Id<"bookings">>;
}

async function tryBookingLineWindowsForResource(
  ctx: OccurrenceMutationCtx,
  args: {
    organizationId: Id<"organizations">;
    resourceId: Id<"catalogResources">;
    window: { startTime: number; endTime: number };
    excludeLineIds?: ReadonlySet<Id<"bookingLines">>;
    ownedByOccurrence?: OwnedByOccurrenceTracker;
  },
) {
  const activeLines = await listActiveBookingLinesForResourceWindow(ctx, {
    organizationId: args.organizationId,
    resourceId: args.resourceId,
    rangeStart: args.window.startTime - 32 * MS_PER_DAY,
    rangeEndExclusive: args.window.endTime,
    excludeLineIds: args.excludeLineIds,
    limit: MAX_CAPACITY_SCAN,
  });
  if (activeLines.truncated) return { windows: [], truncated: true };
  const out: QuantifiedWindow[] = [];
  for (const line of activeLines.rows) {
    if (line.startsAt >= args.window.endTime) continue;
    if (line.endsAt <= args.window.startTime) continue;
    const owned = args.ownedByOccurrence;
    if (
      owned?.resourceIds.has(args.resourceId) &&
      owned.bookingIds.has(line.bookingId) &&
      line.startsAt === owned.window.startTime &&
      line.endsAt === owned.window.endTime &&
      line.quantity > 0 &&
      !owned.creditedBookingIds.has(line.bookingId)
    ) {
      owned.creditedBookingIds.add(line.bookingId);
      const excess = line.quantity - 1;
      if (excess > 0)
        out.push({
          startTime: line.startsAt,
          endTime: line.endsAt,
          quantity: excess,
        });
      continue;
    }
    out.push({
      startTime: line.startsAt,
      endTime: line.endsAt,
      quantity: line.quantity,
    });
  }
  return { windows: out, truncated: false };
}

async function bookingLineWindowsForResource(
  ctx: OccurrenceMutationCtx,
  args: {
    organizationId: Id<"organizations">;
    resourceId: Id<"catalogResources">;
    window: { startTime: number; endTime: number };
    excludeLineIds?: ReadonlySet<Id<"bookingLines">>;
    ownedByOccurrence?: OwnedByOccurrenceTracker;
  },
) {
  const result = await tryBookingLineWindowsForResource(ctx, args);
  if (result.truncated)
    fail(
      "Too many booking lines to validate resource capacity for this window",
    );
  return result.windows;
}

async function queryOverlappingOccurrenceRows(
  ctx: OccurrenceMutationCtx,
  args: {
    organizationId: Id<"organizations">;
    rangeStart: number;
    rangeEnd: number;
  },
) {
  const raw = await ctx.db
    .query("occurrences")
    .withIndex("by_org_start", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .gte("startsAt", args.rangeStart - 32 * MS_PER_DAY)
        .lt("startsAt", args.rangeEnd),
    )
    .take(MAX_CAPACITY_SCAN + 1);
  return sliceLookaheadPage(raw, MAX_CAPACITY_SCAN);
}

async function loadOverlappingScheduledOccurrences(
  ctx: OccurrenceMutationCtx,
  args: {
    organizationId: Id<"organizations">;
    rangeStart: number;
    rangeEnd: number;
    resourceId: Id<"catalogResources">;
    excludeOccurrenceId?: Id<"occurrences">;
  },
) {
  const scan = await queryOverlappingOccurrenceRows(ctx, args);
  if (scan.truncated)
    fail("Too many overlapping occurrences to validate resource capacity");
  return scan.rows
    .filter(
      (o) =>
        o.status === "scheduled" &&
        o._id !== args.excludeOccurrenceId &&
        o.resourceIds.includes(args.resourceId) &&
        o.startsAt < args.rangeEnd &&
        args.rangeStart < o.endsAt,
    )
    .map((o) => ({
      startTime: o.startsAt,
      endTime: o.endsAt,
      quantity: 1,
    }));
}

async function loadAvailableResource(
  ctx: OccurrenceMutationCtx,
  organizationId: Id<"organizations">,
  resourceId: Id<"catalogResources">,
) {
  const resource = await getResourceById(ctx, { organizationId, resourceId });
  if (!resource) fail("Resource not found in this organization");
  if (resource.status !== "available")
    fail(`Resource ${resource.name} is ${resource.status}`);
  return resource;
}

async function resourceQuantifiedWindows(
  ctx: OccurrenceMutationCtx,
  args: {
    organizationId: Id<"organizations">;
    resourceId: Id<"catalogResources">;
    window: OccurrenceWindow;
    excludeOccurrenceId?: Id<"occurrences">;
    excludeLineIds?: ReadonlySet<Id<"bookingLines">>;
    ownedByOccurrence?: OwnedByOccurrenceTracker;
    cachedOccurrences?: ReadonlyArray<QuantifiedWindow>;
    cachedBookingLines?: ReadonlyArray<QuantifiedWindow> | null;
  },
) {
  const { organizationId, resourceId, window } = args;
  const quantified: QuantifiedWindow[] =
    args.cachedOccurrences !== undefined
      ? args.cachedOccurrences.filter(
          (q) => q.startTime < window.endTime && window.startTime < q.endTime,
        )
      : await loadOverlappingScheduledOccurrences(ctx, {
          organizationId,
          rangeStart: window.startTime,
          rangeEnd: window.endTime,
          resourceId,
          excludeOccurrenceId: args.excludeOccurrenceId,
        });
  if (
    args.cachedBookingLines !== undefined &&
    args.cachedBookingLines !== null
  ) {
    for (const lineWindow of args.cachedBookingLines)
      if (
        lineWindow.startTime < window.endTime &&
        window.startTime < lineWindow.endTime
      )
        quantified.push(lineWindow);
  } else {
    quantified.push(
      ...(await bookingLineWindowsForResource(ctx, {
        organizationId,
        resourceId,
        window,
        excludeLineIds: args.excludeLineIds,
        ownedByOccurrence: args.ownedByOccurrence,
      })),
    );
  }
  return quantified;
}

async function validateOccurrenceResources(
  ctx: OccurrenceMutationCtx,
  args: {
    organizationId: Id<"organizations">;
    resourceIds: ReadonlyArray<Id<"catalogResources">>;
    window: OccurrenceWindow;
    excludeOccurrenceId?: Id<"occurrences">;
  },
) {
  for (const resourceId of args.resourceIds) {
    const resource = await loadAvailableResource(
      ctx,
      args.organizationId,
      resourceId,
    );
    const quantified = await resourceQuantifiedWindows(ctx, {
      organizationId: args.organizationId,
      resourceId,
      window: args.window,
      excludeOccurrenceId: args.excludeOccurrenceId,
    });
    if (!canFitQuantity(quantified, args.window, 1, resource.quantityTotal))
      fail(
        `Resource ${resource.name} is over capacity at ${new Date(args.window.startTime).toISOString()}`,
      );
  }
}

async function validateOccurrenceMaterials(
  ctx: OccurrenceMutationCtx,
  args: {
    organizationId: Id<"organizations">;
    materialIds: ReadonlyArray<Id<"catalogMaterials">>;
  },
) {
  for (const materialId of args.materialIds) {
    const material = await getMaterialById(ctx, {
      organizationId: args.organizationId,
      materialId,
    });
    if (!material) fail("Material not found in this organization");
    if (
      deriveStockStatus(
        material.currentStockMilli,
        material.reorderThresholdMilli,
      ) === "OUT_OF_STOCK"
    )
      fail(`Material ${material.name} is out of stock`);
  }
}

function recurrenceRuleFor(
  eventType: Doc<"eventTypes">,
): RecurrenceRule | null {
  if (!eventType.recurrenceFreq) return null;
  const base = {
    interval: eventType.recurrenceInterval ?? 1,
    count: eventType.recurrenceCount,
    until: eventType.recurrenceUntil,
  };
  switch (eventType.recurrenceFreq) {
    case "daily":
      return { freq: "daily", ...base };
    case "weekly":
      return { freq: "weekly", ...base, byWeekday: eventType.byWeekday ?? [] };
    case "monthly":
      return {
        freq: "monthly",
        ...base,
        byMonthDay: eventType.byMonthDay ?? [],
      };
    case "yearly":
      return {
        freq: "yearly",
        ...base,
        byMonthDay: eventType.byMonthDay ?? [],
      };
  }
}

function collectSeriesWindows(args: {
  eventType: Doc<"eventTypes">;
  firstStartTime: number;
  firstEndTime: number;
  rangeStart?: number;
  rangeEndExclusive?: number;
}) {
  const { eventType } = args;
  const rule = recurrenceRuleFor(eventType);
  if (rule)
    return expandRecurrenceZoned({
      rule,
      firstStartTime: args.firstStartTime,
      firstEndTime: args.firstEndTime,
      timeZone: eventType.timeZone,
      rangeStart: args.rangeStart,
      rangeEndExclusive:
        args.rangeEndExclusive ??
        (rule.count === undefined && rule.until === undefined
          ? args.firstStartTime + DEFAULT_HORIZON_MS
          : undefined),
      maxOccurrences: 2000,
    });
  return [
    { startTime: args.firstStartTime, endTime: args.firstEndTime },
  ].filter(
    (w) =>
      (args.rangeStart === undefined || w.endTime > args.rangeStart) &&
      (args.rangeEndExclusive === undefined ||
        w.startTime < args.rangeEndExclusive),
  );
}

async function preloadSeriesCatalogDocs(
  ctx: OccurrenceMutationCtx,
  args: {
    organizationId: Id<"organizations">;
    resourceIds: ReadonlyArray<Id<"catalogResources">>;
    materialIds: ReadonlyArray<Id<"catalogMaterials">>;
  },
) {
  const [resources, materials] = await Promise.all([
    Promise.all(
      args.resourceIds.map((resourceId) =>
        getResourceById(ctx, {
          organizationId: args.organizationId,
          resourceId,
        }),
      ),
    ),
    Promise.all(
      args.materialIds.map((materialId) =>
        getMaterialById(ctx, {
          organizationId: args.organizationId,
          materialId,
        }),
      ),
    ),
  ]);
  const resourceById = new Map(
    args.resourceIds.map((id, i) => [id, resources[i] ?? null] as const),
  );
  const materialById = new Map(
    args.materialIds.map((id, i) => [id, materials[i] ?? null] as const),
  );
  return { resourceById, materialById };
}

async function buildSeriesCapacityCache(
  ctx: OccurrenceMutationCtx,
  args: {
    organizationId: Id<"organizations">;
    resourceIds: ReadonlyArray<Id<"catalogResources">>;
    pendingWindows: ReadonlyArray<OccurrenceWindow>;
    resourceById: ReadonlyMap<
      Id<"catalogResources">,
      Doc<"catalogResources"> | null
    >;
  },
) {
  const unionBookingLinesByResource = new Map<
    Id<"catalogResources">,
    QuantifiedWindow[] | null
  >();
  const firstBadResourceIdx = args.resourceIds.findIndex((resourceId) => {
    const resource = args.resourceById.get(resourceId);
    return resource?.status !== "available";
  });
  const firstPending = args.pendingWindows[0];
  if (
    args.resourceIds.length === 0 ||
    firstPending === undefined ||
    firstBadResourceIdx === 0
  )
    return { occurrencesByResource: null, unionBookingLinesByResource };
  let minStart = firstPending.startTime;
  let maxEnd = firstPending.endTime;
  for (const pw of args.pendingWindows) {
    if (pw.startTime < minStart) minStart = pw.startTime;
    if (pw.endTime > maxEnd) maxEnd = pw.endTime;
  }
  const unionScan = await queryOverlappingOccurrenceRows(ctx, {
    organizationId: args.organizationId,
    rangeStart: minStart,
    rangeEnd: maxEnd,
  });
  if (unionScan.truncated)
    return { occurrencesByResource: null, unionBookingLinesByResource };
  const occurrencesByResource = new Map<
    Id<"catalogResources">,
    QuantifiedWindow[]
  >();
  for (const resourceId of args.resourceIds)
    occurrencesByResource.set(resourceId, []);
  for (const o of unionScan.rows) {
    if (o.status !== "scheduled") continue;
    const entry: QuantifiedWindow = {
      startTime: o.startsAt,
      endTime: o.endsAt,
      quantity: 1,
    };
    for (const resourceId of args.resourceIds)
      if (o.resourceIds.includes(resourceId))
        occurrencesByResource.get(resourceId)?.push(entry);
  }
  const unionWindow = { startTime: minStart, endTime: maxEnd };
  const checkCount =
    firstBadResourceIdx === -1 ? args.resourceIds.length : firstBadResourceIdx;
  for (let i = 0; i < checkCount; i++) {
    const resourceId = args.resourceIds[i];
    if (!resourceId) continue;
    const lineScan = await tryBookingLineWindowsForResource(ctx, {
      organizationId: args.organizationId,
      resourceId,
      window: unionWindow,
    });
    unionBookingLinesByResource.set(
      resourceId,
      lineScan.truncated ? null : lineScan.windows,
    );
  }
  return { occurrencesByResource, unionBookingLinesByResource };
}

function seriesMaterialConflict(
  material: Doc<"catalogMaterials"> | null,
  materialId: Id<"catalogMaterials">,
) {
  if (!material) return `material ${materialId} not found (deleted)`;
  return deriveStockStatus(
    material.currentStockMilli,
    material.reorderThresholdMilli,
  ) === "OUT_OF_STOCK"
    ? `material ${material.name} is out of stock`
    : null;
}

async function seriesWindowConflict(
  ctx: OccurrenceMutationCtx,
  args: {
    organizationId: Id<"organizations">;
    resourceIds: ReadonlyArray<Id<"catalogResources">>;
    materialIds: ReadonlyArray<Id<"catalogMaterials">>;
    resourceById: ReadonlyMap<
      Id<"catalogResources">,
      Doc<"catalogResources"> | null
    >;
    materialById: ReadonlyMap<
      Id<"catalogMaterials">,
      Doc<"catalogMaterials"> | null
    >;
    occurrencesByResource: ReadonlyMap<
      Id<"catalogResources">,
      QuantifiedWindow[]
    > | null;
    unionBookingLinesByResource: ReadonlyMap<
      Id<"catalogResources">,
      QuantifiedWindow[] | null
    >;
    window: OccurrenceWindow;
  },
) {
  const w = args.window;
  for (const resourceId of args.resourceIds) {
    const resource = args.resourceById.get(resourceId) ?? null;
    if (!resource) return `resource ${resourceId} not found (deleted)`;
    if (resource.status !== "available")
      return `resource ${resource.name} is ${resource.status}`;
    const quantified = await resourceQuantifiedWindows(ctx, {
      organizationId: args.organizationId,
      resourceId,
      window: w,
      cachedOccurrences: args.occurrencesByResource?.get(resourceId),
      cachedBookingLines: args.unionBookingLinesByResource.get(resourceId),
    });
    if (!canFitQuantity(quantified, w, 1, resource.quantityTotal))
      return `resource ${resource.name} over capacity at ${new Date(w.startTime).toISOString()}`;
  }
  for (const materialId of args.materialIds) {
    const conflict = seriesMaterialConflict(
      args.materialById.get(materialId) ?? null,
      materialId,
    );
    if (conflict !== null) return conflict;
  }
  return null;
}

async function expandAndInsert(
  ctx: OccurrenceMutationCtx,
  args: {
    organizationId: Id<"organizations">;
    series: Doc<"eventSeries">;
    eventType: Doc<"eventTypes">;
    firstStartTime: number;
    firstEndTime: number;
    rangeStart?: number;
    rangeEndExclusive?: number;
  },
) {
  const { eventType } = args;
  const windows = collectSeriesWindows({
    eventType,
    firstStartTime: args.firstStartTime,
    firstEndTime: args.firstEndTime,
    rangeStart: args.rangeStart,
    rangeEndExclusive: args.rangeEndExclusive,
  });
  const [resourceIds, materialIds] = await Promise.all([
    joinedResourceIds(ctx, eventType._id),
    joinedMaterialIds(ctx, eventType._id),
  ]);
  const existing = assertBoundedRows(
    await ctx.db
      .query("occurrences")
      .withIndex("by_series_start", (q) =>
        q.eq("eventSeriesId", args.series._id),
      )
      .take(MAX_SERIES_OCCURRENCE_SCAN + 1),
    MAX_SERIES_OCCURRENCE_SCAN,
    "Existing occurrences for series materialization",
  );
  const existingStarts = new Set<number>();
  for (const o of existing) {
    existingStarts.add(o.startsAt);
    existingStarts.add(o.originalStartsAt ?? o.startsAt);
  }
  for (const w of windows) assertOccurrenceWindow(w.startTime, w.endTime);
  const pendingWindows = windows.filter(
    (w) => !existingStarts.has(w.startTime),
  );
  const catalog =
    pendingWindows.length > 0
      ? await preloadSeriesCatalogDocs(ctx, {
          organizationId: args.organizationId,
          resourceIds,
          materialIds,
        })
      : {
          resourceById: new Map<
            Id<"catalogResources">,
            Doc<"catalogResources"> | null
          >(),
          materialById: new Map<
            Id<"catalogMaterials">,
            Doc<"catalogMaterials"> | null
          >(),
        };
  const { occurrencesByResource, unionBookingLinesByResource } =
    await buildSeriesCapacityCache(ctx, {
      organizationId: args.organizationId,
      resourceIds,
      pendingWindows,
      resourceById: catalog.resourceById,
    });
  let inserted = 0;
  let skipped = 0;
  const conflicts: string[] = [];
  for (const w of windows) {
    if (existingStarts.has(w.startTime)) {
      skipped++;
      continue;
    }
    const conflict = await seriesWindowConflict(ctx, {
      organizationId: args.organizationId,
      resourceIds,
      materialIds,
      resourceById: catalog.resourceById,
      materialById: catalog.materialById,
      occurrencesByResource,
      unionBookingLinesByResource,
      window: w,
    });
    if (conflict) {
      conflicts.push(conflict);
      skipped++;
      continue;
    }
    await ctx.db.insert("occurrences", {
      organizationId: args.organizationId,
      eventSeriesId: args.series._id,
      eventTypeId: eventType._id,
      startsAt: w.startTime,
      endsAt: w.endTime,
      originalStartsAt: w.startTime,
      capacity: eventType.capacity,
      registeredCount: 0,
      status: "scheduled",
      resourceIds,
      materialIds,
    });
    if (occurrencesByResource !== null) {
      const insertedWindow: QuantifiedWindow = {
        startTime: w.startTime,
        endTime: w.endTime,
        quantity: 1,
      };
      for (const resourceId of resourceIds)
        occurrencesByResource.get(resourceId)?.push(insertedWindow);
    }
    existingStarts.add(w.startTime);
    inserted++;
  }
  return { inserted, skipped, conflicts };
}

export async function getOccurrenceById(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    occurrenceId: Id<"occurrences">;
  },
) {
  const occurrence = await ctx.db.get("occurrences", args.occurrenceId);
  if (!occurrence || occurrence.organizationId !== args.organizationId)
    return null;
  return occurrence;
}

type OccurrenceRangeWindow = {
  rangeStart?: number;
  rangeEndExclusive?: number;
};

export type OccurrenceDocWindowArgs = OccurrenceRangeWindow & {
  order?: "asc" | "desc";
  limit?: number;
};

export type ListOccurrenceDocsByOrgWindowArgs = OccurrenceDocWindowArgs & {
  organizationId: Id<"organizations">;
  status?: Doc<"occurrences">["status"];
};

export async function listOccurrenceDocsByOrgWindow(
  ctx: ReadCtx,
  args: ListOccurrenceDocsByOrgWindowArgs,
) {
  const limit = resolveScanLimit(args.limit, MAX_OCCURRENCE_SCAN);
  const order = resolveSortOrder(args.order);
  validateOccurrenceRange(args.rangeStart, args.rangeEndExclusive);
  const lowerBound = args.rangeStart ?? -MAX_DATE_MS - 1;
  const upperBound = args.rangeEndExclusive ?? MAX_DATE_MS + 1;
  const status = args.status;
  const indexed =
    status !== undefined
      ? ctx.db
          .query("occurrences")
          .withIndex("by_org_status_start", (q) =>
            q
              .eq("organizationId", args.organizationId)
              .eq("status", status)
              .gte("startsAt", lowerBound)
              .lt("startsAt", upperBound),
          )
      : ctx.db
          .query("occurrences")
          .withIndex("by_org_start", (q) =>
            q
              .eq("organizationId", args.organizationId)
              .gte("startsAt", lowerBound)
              .lt("startsAt", upperBound),
          );
  const raw = await indexed.order(order).take(limit + 1);
  return sliceLookaheadPage(raw, limit);
}

export type ListOccurrenceDocsByTypeWindowArgs = OccurrenceDocWindowArgs & {
  eventTypeId: Id<"eventTypes">;
  organizationId?: Id<"organizations">;
  status?: Doc<"occurrences">["status"];
};

function applyOptionalStartsAtBounds<
  Q extends {
    gte(
      field: "startsAt",
      value: number,
    ): { lt(field: "startsAt", value: number): R } & R;
    lt(field: "startsAt", value: number): R;
  },
  R,
>(
  base: Q,
  rangeStart: number | undefined,
  rangeEndExclusive: number | undefined,
) {
  if (rangeStart !== undefined && rangeEndExclusive !== undefined)
    return base.gte("startsAt", rangeStart).lt("startsAt", rangeEndExclusive);
  if (rangeStart !== undefined) return base.gte("startsAt", rangeStart);
  if (rangeEndExclusive !== undefined)
    return base.lt("startsAt", rangeEndExclusive);
  return base;
}

export async function listOccurrenceDocsByTypeWindow(
  ctx: ReadCtx,
  args: ListOccurrenceDocsByTypeWindowArgs,
) {
  const limit = resolveScanLimit(args.limit, MAX_OCCURRENCE_SCAN);
  const order = resolveSortOrder(args.order);
  validateOccurrenceRange(args.rangeStart, args.rangeEndExclusive);
  const rangeStart = args.rangeStart;
  const rangeEndExclusive = args.rangeEndExclusive;
  const status = args.status;
  const indexed =
    status !== undefined
      ? ctx.db
          .query("occurrences")
          .withIndex("by_type_status_start", (q) =>
            applyOptionalStartsAtBounds(
              q.eq("eventTypeId", args.eventTypeId).eq("status", status),
              rangeStart,
              rangeEndExclusive,
            ),
          )
      : ctx.db
          .query("occurrences")
          .withIndex("by_type_start", (q) =>
            applyOptionalStartsAtBounds(
              q.eq("eventTypeId", args.eventTypeId),
              rangeStart,
              rangeEndExclusive,
            ),
          );
  const raw = await indexed.order(order).take(limit + 1);
  const page = sliceLookaheadPage(raw, limit);
  const rows =
    args.organizationId !== undefined
      ? page.rows.filter((o) => o.organizationId === args.organizationId)
      : page.rows;
  return { rows, truncated: page.truncated };
}

export async function countScheduledFutureOccurrencesForOrg(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    now: number;
    limit?: number;
  },
) {
  assertEpochMs(args.now, "now");
  const limit = resolveScanLimit(args.limit, MAX_OCCURRENCE_SCAN);
  const raw = await ctx.db
    .query("occurrences")
    .withIndex("by_org_status_start", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("status", "scheduled")
        .gt("startsAt", args.now),
    )
    .take(limit + 1);
  const page = sliceLookaheadPage(raw, limit);
  return { count: page.rows.length, truncated: page.truncated };
}

export async function loadOccurrenceInOrg(
  ctx: ReadCtx,
  occurrenceId: Id<"occurrences">,
  organizationId: Id<"organizations">,
) {
  const occurrence = await ctx.db.get("occurrences", occurrenceId);
  if (!occurrence || occurrence.organizationId !== organizationId)
    fail("Occurrence not found in this organization");
  return occurrence;
}

export async function createOccurrence(
  ctx: OccurrenceMutationCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    eventTypeId: Id<"eventTypes">;
    startsAt: number;
    endsAt: number;
    capacity?: number;
    resourceIds?: Id<"catalogResources">[];
    materialIds?: Id<"catalogMaterials">[];
  },
) {
  assertOccurrenceWindow(args.startsAt, args.endsAt);
  const eventType = await loadEventType(
    ctx,
    args.eventTypeId,
    args.organizationId,
  );
  if (eventType.status !== "active") fail("Event type is archived");
  if (eventType.recurrenceFreq)
    fail("Event type has recurrence configured; use createEventSeries instead");
  const capacity =
    args.capacity === undefined
      ? eventType.capacity
      : assertPositiveCapacity(args.capacity);
  const resourceIds =
    args.resourceIds === undefined
      ? await joinedResourceIds(ctx, eventType._id)
      : uniqueIds(args.resourceIds);
  const materialIds =
    args.materialIds === undefined
      ? await joinedMaterialIds(ctx, eventType._id)
      : uniqueIds(args.materialIds);
  await validateOccurrenceResources(ctx, {
    organizationId: args.organizationId,
    resourceIds,
    window: { startTime: args.startsAt, endTime: args.endsAt },
  });
  await validateOccurrenceMaterials(ctx, {
    organizationId: args.organizationId,
    materialIds,
  });
  const eventSeriesId = await ctx.db.insert("eventSeries", {
    organizationId: args.organizationId,
    eventTypeId: eventType._id,
    firstStartTime: args.startsAt,
    firstEndTime: args.endsAt,
    mode: "single",
    status: "active",
  });
  const occurrenceId = await ctx.db.insert("occurrences", {
    organizationId: args.organizationId,
    eventSeriesId,
    eventTypeId: eventType._id,
    startsAt: args.startsAt,
    endsAt: args.endsAt,
    originalStartsAt: args.startsAt,
    capacity,
    registeredCount: 0,
    status: "scheduled",
    resourceIds,
    materialIds,
  });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "occurrence.created",
    targetType: "occurrence",
    targetId: occurrenceId,
    details: `eventType=${eventType._id} series=${eventSeriesId} capacity=${capacity}`,
  });
  return { occurrenceId, eventSeriesId };
}

async function loadLinkedBookingLinesForOccurrence(
  ctx: OccurrenceMutationCtx,
  organizationId: Id<"organizations">,
  occurrenceId: Id<"occurrences">,
) {
  const linkedScan = await listBookingDocsByOccurrence(ctx, {
    occurrenceId,
    organizationId,
    limit: MAX_CAPACITY_SCAN,
  });
  if (linkedScan.truncated)
    fail("Too many linked bookings to validate this occurrence update");
  const linkedBookings = linkedScan.rows.filter(
    (b) => b.status !== "cancelled" && b.status !== "rejected",
  );
  const linkedBookingIds = new Set<Id<"bookings">>();
  for (const booking of linkedBookings) linkedBookingIds.add(booking._id);
  const linkedLines: Array<Doc<"bookingLines">> = [];
  for (const booking of linkedBookings) {
    const linesScan = await listBookingLineDocsByBooking(ctx, {
      bookingId: booking._id,
      organizationId,
      limit: MAX_CAPACITY_SCAN,
    });
    if (linesScan.truncated)
      fail("Too many linked booking lines to validate this occurrence update");
    linkedLines.push(
      ...linesScan.rows.filter((line) => linkedBookingIds.has(line.bookingId)),
    );
  }
  return { linkedBookingIds, linkedLines };
}

async function validateOccurrenceResourceSwap(
  ctx: OccurrenceMutationCtx,
  args: {
    organizationId: Id<"organizations">;
    occurrence: Doc<"occurrences">;
    nextWindow: OccurrenceWindow;
    nextResourceIds: ReadonlyArray<Id<"catalogResources">>;
    windowLines: ReadonlyArray<Doc<"bookingLines">>;
    movingLines: ReadonlyArray<Doc<"bookingLines">>;
    linkedBookingIds: ReadonlySet<Id<"bookings">>;
  },
) {
  const {
    organizationId,
    occurrence,
    nextWindow,
    nextResourceIds,
    windowLines,
    movingLines,
    linkedBookingIds,
  } = args;
  const nextResourceSet = new Set(nextResourceIds);
  const scope = new Set<Id<"catalogResources">>(nextResourceIds);
  for (const line of windowLines)
    if (line.resourceId) scope.add(line.resourceId);
  const movingLineIds = new Set(movingLines.map((line) => line._id));
  for (const resourceId of scope) {
    const ownedByOccurrence: OwnedByOccurrenceTracker = {
      bookingIds: linkedBookingIds,
      window: nextWindow,
      resourceIds: nextResourceSet,
      creditedBookingIds: new Set<Id<"bookings">>(),
    };
    const resource = await loadAvailableResource(
      ctx,
      organizationId,
      resourceId,
    );
    const quantified = await resourceQuantifiedWindows(ctx, {
      organizationId,
      resourceId,
      window: nextWindow,
      excludeOccurrenceId: occurrence._id,
      excludeLineIds: movingLineIds,
      ownedByOccurrence,
    });
    for (const line of movingLines) {
      if (line.resourceId !== resourceId) continue;
      let lineQuantity = line.quantity;
      if (
        nextResourceSet.has(resourceId) &&
        lineQuantity > 0 &&
        !ownedByOccurrence.creditedBookingIds.has(line.bookingId)
      ) {
        ownedByOccurrence.creditedBookingIds.add(line.bookingId);
        lineQuantity -= 1;
        if (lineQuantity <= 0) continue;
      }
      quantified.push({
        startTime: nextWindow.startTime,
        endTime: nextWindow.endTime,
        quantity: lineQuantity,
      });
    }
    const occurrenceUnits = nextResourceSet.has(resourceId) ? 1 : 0;
    if (
      !canFitQuantity(
        quantified,
        nextWindow,
        occurrenceUnits,
        resource.quantityTotal,
      )
    )
      fail(
        `Resource ${resource.name} is over capacity at ${new Date(nextWindow.startTime).toISOString()}`,
      );
  }
}

export async function updateOccurrence(
  ctx: SchedulerCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    occurrenceId: Id<"occurrences">;
    startsAt?: number;
    endsAt?: number;
    capacity?: number;
    resourceIds?: Id<"catalogResources">[];
    materialIds?: Id<"catalogMaterials">[];
  },
) {
  const organizationId = args.organizationId;
  const occurrence = await loadOccurrenceInOrg(
    ctx,
    args.occurrenceId,
    organizationId,
  );
  if (occurrence.status !== "scheduled")
    fail("Only a scheduled occurrence can be updated");
  const eventType = await loadEventType(
    ctx,
    occurrence.eventTypeId,
    organizationId,
  );
  if (eventType.status !== "active") fail("Event type is archived");
  const newStartsAt = args.startsAt ?? occurrence.startsAt;
  const newEndsAt = args.endsAt ?? occurrence.endsAt;
  assertOccurrenceWindow(newStartsAt, newEndsAt);
  let newCapacity = occurrence.capacity;
  if (args.capacity !== undefined) {
    newCapacity = assertPositiveCapacity(args.capacity);
    const seated = await countSeatHolding(ctx, occurrence._id);
    if (newCapacity < seated)
      fail(`capacity cannot be below current registrations (${seated} seated)`);
  }
  const windowChanged =
    newStartsAt !== occurrence.startsAt || newEndsAt !== occurrence.endsAt;
  const capacityChanged = newCapacity !== occurrence.capacity;
  const nextResourceIds =
    args.resourceIds === undefined
      ? occurrence.resourceIds
      : uniqueIds(args.resourceIds);
  const nextMaterialIds =
    args.materialIds === undefined
      ? occurrence.materialIds
      : uniqueIds(args.materialIds);
  const resourcesChanged = !sameIdSet(occurrence.resourceIds, nextResourceIds);
  const materialsChanged = !sameIdSet(occurrence.materialIds, nextMaterialIds);
  let movingLines: Array<Doc<"bookingLines">> = [];
  if (windowChanged || resourcesChanged) {
    const linked = await loadLinkedBookingLinesForOccurrence(
      ctx,
      organizationId,
      occurrence._id,
    );
    const windowLines = linked.linkedLines.filter(
      (line) =>
        line.startsAt === occurrence.startsAt &&
        line.endsAt === occurrence.endsAt,
    );
    if (windowChanged) {
      if (windowLines.some((line) => line.unitName !== "unit"))
        fail("Cannot reschedule an occurrence with linked time-based bookings");
      movingLines = windowLines;
    }
    await validateOccurrenceResourceSwap(ctx, {
      organizationId,
      occurrence,
      nextWindow: { startTime: newStartsAt, endTime: newEndsAt },
      nextResourceIds,
      windowLines,
      movingLines,
      linkedBookingIds: linked.linkedBookingIds,
    });
  }
  if (materialsChanged)
    await validateOccurrenceMaterials(ctx, {
      organizationId,
      materialIds: nextMaterialIds,
    });
  const changed: string[] = [];
  if (newStartsAt !== occurrence.startsAt) changed.push("startsAt");
  if (newEndsAt !== occurrence.endsAt) changed.push("endsAt");
  if (capacityChanged) changed.push("capacity");
  const auditChanged = [
    ...changed,
    ...(resourcesChanged ? ["resourceIds"] : []),
    ...(materialsChanged ? ["materialIds"] : []),
  ];
  if (auditChanged.length === 0)
    return { occurrenceId: occurrence._id, changed: false };
  await ctx.db.patch("occurrences", occurrence._id, {
    ...(windowChanged
      ? {
          startsAt: newStartsAt,
          endsAt: newEndsAt,
          originalStartsAt: occurrence.originalStartsAt ?? occurrence.startsAt,
        }
      : {}),
    ...(capacityChanged ? { capacity: newCapacity } : {}),
    ...(resourcesChanged ? { resourceIds: nextResourceIds } : {}),
    ...(materialsChanged ? { materialIds: nextMaterialIds } : {}),
  });
  if (windowChanged)
    await moveBookingLinesForOccurrenceReschedule(ctx, {
      organizationId,
      startsAt: newStartsAt,
      endsAt: newEndsAt,
      movingLines,
    });
  if (args.capacity !== undefined && newCapacity > occurrence.capacity) {
    const fresh = await ctx.db.get("occurrences", occurrence._id);
    if (fresh) await recountAndPromote(ctx, fresh);
  }
  const auditId = await writeAudit(ctx, {
    organizationId,
    actorProfileId: args.actorProfileId,
    action: "occurrence.updated",
    targetType: "occurrence",
    targetId: occurrence._id,
    details: auditChanged.join(","),
  });
  if (changed.length > 0) {
    await ctx.scheduler.runAfter(
      0,
      internal.events.effects.onOccurrenceRescheduled,
      {
        organizationId,
        occurrenceId: occurrence._id,
        actorProfileId: args.actorProfileId,
        startsAt: newStartsAt,
        endsAt: newEndsAt,
        previousStartsAt: occurrence.startsAt,
        previousEndsAt: occurrence.endsAt,
        changed,
        token: String(auditId),
      },
    );
  }
  return { occurrenceId: occurrence._id, changed: true };
}

export async function createEventSeries(
  ctx: OccurrenceMutationCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    eventTypeId: Id<"eventTypes">;
    firstStartTime: number;
    firstEndTime: number;
  },
) {
  assertEpochMs(args.firstStartTime, "firstStartTime");
  assertEpochMs(args.firstEndTime, "firstEndTime");
  const eventType = await loadEventType(
    ctx,
    args.eventTypeId,
    args.organizationId,
  );
  if (eventType.status !== "active") fail("Event type is archived");
  if (args.firstEndTime <= args.firstStartTime)
    fail("firstEndTime must be after firstStartTime");
  if (
    args.firstEndTime - args.firstStartTime !==
    eventType.durationMinutes * 60_000
  )
    fail("First occurrence duration must match the event type durationMinutes");
  if (args.firstStartTime <= Date.now())
    fail("Series cannot start in the past");
  const rule = recurrenceRuleFor(eventType);
  if (rule) {
    const probe = expandRecurrenceZoned({
      rule: { ...rule, count: 1 },
      firstStartTime: args.firstStartTime,
      firstEndTime: args.firstEndTime,
      timeZone: eventType.timeZone,
      maxOccurrences: 10,
    });
    if (probe.length === 0 || probe[0]?.startTime !== args.firstStartTime)
      fail(
        "First start does not match the recurrence rule (or produces no occurrence)",
      );
  }
  const seriesId = await ctx.db.insert("eventSeries", {
    organizationId: args.organizationId,
    eventTypeId: eventType._id,
    firstStartTime: args.firstStartTime,
    firstEndTime: args.firstEndTime,
    mode: "recurring",
    status: "active",
  });
  const series = await ctx.db.get("eventSeries", seriesId);
  if (!series) fail("series insert failed");
  const summary = await expandAndInsert(ctx, {
    organizationId: args.organizationId,
    series,
    eventType,
    firstStartTime: args.firstStartTime,
    firstEndTime: args.firstEndTime,
  });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "eventSeries.created",
    targetType: "eventSeries",
    targetId: seriesId,
    details: `inserted=${summary.inserted} skipped=${summary.skipped}`,
  });
  return { seriesId, ...summary };
}

export async function materializeOccurrences(
  ctx: OccurrenceMutationCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    seriesId: Id<"eventSeries">;
    rangeStart?: number;
    rangeEndExclusive?: number;
  },
) {
  const series = await ctx.db.get("eventSeries", args.seriesId);
  if (!series || series.organizationId !== args.organizationId)
    fail("Series not found in this organization");
  if (series.status !== "active") fail("Series is not active");
  const eventType = await loadEventType(
    ctx,
    series.eventTypeId,
    args.organizationId,
  );
  if (eventType.status !== "active") fail("Event type is archived");
  validateOccurrenceRange(args.rangeStart, args.rangeEndExclusive);
  const summary = await expandAndInsert(ctx, {
    organizationId: args.organizationId,
    series,
    eventType,
    firstStartTime: series.firstStartTime,
    firstEndTime: series.firstEndTime,
    rangeStart: args.rangeStart,
    rangeEndExclusive: args.rangeEndExclusive,
  });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "occurrence.materialized",
    targetType: "eventSeries",
    targetId: series._id,
    details: `eventType=${series.eventTypeId} inserted=${summary.inserted} skipped=${summary.skipped} conflicts=${summary.conflicts.length} rangeStart=${args.rangeStart ?? "none"} rangeEndExclusive=${args.rangeEndExclusive ?? "none"}`,
  });
  return summary;
}

export type OccurrenceListEntry = Doc<"occurrences"> & {
  eventTypeName: string;
  eventTypeVisibility: Doc<"eventTypes">["visibility"];
  eventTypeStatus: Doc<"eventTypes">["status"];
  remainingCapacity: number;
};

function occurrenceListEntry(
  occurrence: Doc<"occurrences">,
  eventType: Doc<"eventTypes"> | null | undefined,
) {
  return {
    ...occurrence,
    eventTypeName: eventType?.name ?? "Unknown event",
    eventTypeVisibility: eventType?.visibility ?? "private",
    eventTypeStatus: eventType?.status ?? "archived",
    remainingCapacity: Math.max(
      0,
      occurrence.capacity - occurrence.registeredCount,
    ),
  };
}

export async function listUpcomingOccurrences(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    viewerIsStaff: boolean;
    limit?: number;
  },
) {
  const limit = resolveScanLimit(args.limit, 200, {
    defaultLimit: 50,
    field: "limit",
  });
  const scan = await listOccurrenceDocsByOrgWindow(ctx, {
    organizationId: args.organizationId,
    status: "scheduled",
    rangeStart: Date.now(),
    order: "asc",
    limit: MAX_UPCOMING_OCCURRENCE_SCAN,
  });
  const isStaffTier = args.viewerIsStaff;
  const eventTypeCache = new Map<Id<"eventTypes">, Doc<"eventTypes"> | null>();
  const visible: OccurrenceListEntry[] = [];
  for (const o of scan.rows) {
    let eventType = eventTypeCache.get(o.eventTypeId);
    if (eventType === undefined) {
      eventType = await ctx.db.get("eventTypes", o.eventTypeId);
      eventTypeCache.set(o.eventTypeId, eventType);
    }
    if (
      !isStaffTier &&
      (!eventType || !isModerationVisible(eventType.moderationStatus))
    )
      continue;
    const dto = occurrenceListEntry(o, eventType);
    if (dto.eventTypeStatus !== "active") continue;
    if (dto.eventTypeVisibility === "private" && !isStaffTier) continue;
    visible.push(dto);
    if (visible.length > limit) break;
  }
  const page = sliceLookaheadPage(visible, limit);
  const truncated = scan.truncated || page.truncated;
  return page.rows.map((entry) => ({ ...entry, truncated }));
}

export async function listOccurrencesBySeries(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    viewerIsStaff: boolean;
    seriesId: Id<"eventSeries">;
    limit?: number;
  },
) {
  const limit = resolveScanLimit(args.limit, MAX_LIST_SCAN);
  const series = await ctx.db.get("eventSeries", args.seriesId);
  if (!series || series.organizationId !== args.organizationId)
    fail("Series not found in this organization");
  const eventType = await ctx.db.get("eventTypes", series.eventTypeId);
  if (
    !args.viewerIsStaff &&
    (eventType?.status !== "active" ||
      eventType.visibility === "private" ||
      !isModerationVisible(eventType.moderationStatus))
  )
    fail("Forbidden: this event is not visible to you");
  const rows = await ctx.db
    .query("occurrences")
    .withIndex("by_series_start", (q) => q.eq("eventSeriesId", series._id))
    .order("asc")
    .take(limit);
  return rows.map((o) => occurrenceListEntry(o, eventType));
}

export async function cancelOccurrenceRecord(
  ctx: SchedulerCtx,
  args: {
    organizationId: Id<"organizations">;
    occurrence: Doc<"occurrences">;
    actorProfileId: Id<"userProfile">;
  },
) {
  const { organizationId, occurrence } = args;
  if (occurrence.status === "cancelled") return;
  if (occurrence.status === "completed")
    fail("A completed occurrence cannot be cancelled");
  const linkedBookingsScan = await listBookingDocsByOccurrence(ctx, {
    occurrenceId: occurrence._id,
    organizationId,
  });
  if (linkedBookingsScan.truncated)
    fail("Too many linked bookings to cancel this occurrence");
  const linkedBookings = linkedBookingsScan.rows;
  for (const booking of linkedBookings) {
    if (booking.organizationId !== organizationId) continue;
    if (booking.status === "paid" || booking.status === "claimed")
      fail("Refund/void linked payments before cancelling this occurrence");
    const netRecordedCents = await sumRecordedPaymentsByBooking(ctx, {
      organizationId,
      bookingId: booking._id,
    });
    if (netRecordedCents > 0)
      fail("Refund/void linked payments before cancelling this occurrence");
  }
  const linkedBookingParticipantIds = new Set(
    linkedBookings
      .filter(
        (b) =>
          b.organizationId === organizationId &&
          (b.status === "pending" || b.status === "approved"),
      )
      .map((b) => b.participantProfileId),
  );
  const notifyProfileIds: Array<Id<"userProfile">> = [];
  const seenNotify = new Set<Id<"userProfile">>();
  const regs = assertBoundedRows(
    await ctx.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occurrence._id),
      )
      .take(MAX_OCCURRENCE_REGISTRATION_SCAN + 1),
    MAX_OCCURRENCE_REGISTRATION_SCAN,
    "Registrations for occurrence cancellation",
  );
  let attendedCount = 0;
  for (const r of regs)
    if (r.status === "attended") {
      attendedCount++;
    } else if (
      r.status === "registered" ||
      r.status === "waitlisted" ||
      r.status === "confirmed" ||
      r.status === "checkedIn" ||
      r.status === "pendingApproval"
    ) {
      if (
        !linkedBookingParticipantIds.has(r.participantProfileId) &&
        !seenNotify.has(r.participantProfileId)
      ) {
        seenNotify.add(r.participantProfileId);
        notifyProfileIds.push(r.participantProfileId);
      }
      await ctx.db.patch("registrations", r._id, { status: "cancelled" });
    }
  await ctx.db.patch("occurrences", occurrence._id, {
    status: "cancelled",
    registeredCount: attendedCount,
  });
  await cancelNotificationsForAggregate(ctx, {
    organizationId,
    aggregateType: "occurrence",
    aggregateId: occurrence._id,
  });
  await ctx.scheduler.runAfter(
    0,
    internal.events.effects.onOccurrenceCancelled,
    {
      organizationId,
      occurrenceId: occurrence._id,
      actorProfileId: args.actorProfileId,
      notifyProfileIds,
      token: `occurrence-cancelled:${occurrence._id}`,
    },
  );
  await writeAudit(ctx, {
    organizationId,
    actorProfileId: args.actorProfileId,
    action: "occurrence.cancelled",
    targetType: "occurrence",
    targetId: occurrence._id,
  });
}

export async function cancelOccurrence(
  ctx: SchedulerCtx,
  args: {
    organizationId: Id<"organizations">;
    occurrenceId: Id<"occurrences">;
    actorProfileId: Id<"userProfile">;
  },
) {
  const occurrence = await loadOccurrenceInOrg(
    ctx,
    args.occurrenceId,
    args.organizationId,
  );
  await cancelOccurrenceRecord(ctx, {
    organizationId: args.organizationId,
    occurrence,
    actorProfileId: args.actorProfileId,
  });
}

export async function completeOccurrence(
  ctx: SchedulerCtx,
  args: {
    organizationId: Id<"organizations">;
    occurrenceId: Id<"occurrences">;
    actorProfileId: Id<"userProfile">;
  },
) {
  const occurrence = await loadOccurrenceInOrg(
    ctx,
    args.occurrenceId,
    args.organizationId,
  );
  if (occurrence.status !== "scheduled")
    fail("Only a scheduled occurrence can be completed");
  const linkedBookingsScan = await listBookingDocsByOccurrence(ctx, {
    occurrenceId: occurrence._id,
    organizationId: args.organizationId,
    limit: 500,
  });
  if (linkedBookingsScan.truncated)
    fail("Too many linked bookings to complete this occurrence (max 500)");
  const regs = assertBoundedRows(
    await ctx.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occurrence._id),
      )
      .take(MAX_OCCURRENCE_REGISTRATION_SCAN + 1),
    MAX_OCCURRENCE_REGISTRATION_SCAN,
    "Registrations for occurrence completion",
  );
  let stillSeated = 0;
  for (const r of regs)
    if (r.status === "registered" || r.status === "confirmed") {
      await ctx.db.patch("registrations", r._id, { status: "noShow" });
    } else if (r.status === "waitlisted" || r.status === "pendingApproval") {
      await ctx.db.patch("registrations", r._id, { status: "cancelled" });
    } else if (r.status === "checkedIn" || r.status === "attended")
      stillSeated++;
  await ctx.db.patch("occurrences", occurrence._id, {
    status: "completed",
    registeredCount: stillSeated,
  });
  await cancelRemindersForAggregate(ctx, {
    organizationId: args.organizationId,
    aggregateType: "occurrence",
    aggregateId: occurrence._id,
  });
  for (const booking of linkedBookingsScan.rows) {
    if (booking.organizationId !== args.organizationId) continue;
    await cancelRemindersForAggregate(ctx, {
      organizationId: args.organizationId,
      aggregateType: "booking",
      aggregateId: booking._id,
    });
  }
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "occurrence.completed",
    targetType: "occurrence",
    targetId: occurrence._id,
  });
}

type EventTypeDbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;

type ReadStorageCtx = Pick<QueryCtx, "db" | "storage">;

type EventTypeWriteCtx = MutationCtx;

const MAX_FORM_FIELDS = 20;

const MAX_FORM_FIELD_KEY_LENGTH = 64;

const MAX_FORM_FIELD_LABEL_LENGTH = 200;

const MAX_FORM_FIELD_OPTIONS = 20;

const MAX_FORM_FIELD_OPTION_LENGTH = 100;

const MAX_EVENT_FILE_TYPES = 20;

const MAX_EVENT_FILE_TYPE_LENGTH = 100;

const FORM_FIELD_KEY_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;

const RESERVED_FORM_FIELD_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const MAX_EVENT_DURATION_MINUTES = 31 * 24 * 60;

export const MAX_EVENT_TYPE_SCAN = 500;

export const MAX_EVENT_TYPE_LINK_SCAN = 1000;

export const MAX_EVENT_TYPE_PRICE_BOOK_REF_SCAN = 500;

const MAX_ARCHIVE_SCAN = 2000;

type RecurrenceFreq = "daily" | "weekly" | "monthly" | "yearly";

type RegistrationMode = "open" | "approval";

type Availability = "available" | "unavailable";

type ActorScope = {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
};

type AdminActorScope = ActorScope & { actorIsPlatformAdmin: boolean };

type ViewerScope = {
  organizationId: Id<"organizations">;
  viewerIsStaff: boolean;
};

type PriceBookHead = { _id: Id<"priceBooks">; name: string; currency: string };

type PriceBookMeta = { version: number; status: "active" | "archived" };

export type EventTypePriceBookDto = PriceBookHead &
  PriceBookMeta & { items: Doc<"priceItems">[] };

export type ListEventTypesForViewerArgs = ViewerScope & { limit?: number };

export type GetEventTypeForViewerArgs = ViewerScope & {
  eventTypeId: Id<"eventTypes">;
};

export type GetEventTypeBySlugArgs = {
  organizationId: Id<"organizations">;
  slug: string;
};

type EventTypeEditableArgs = {
  name?: string;
  description?: string;
  timeZone?: string;
  durationMinutes?: number;
  capacity?: number;
  visibility?: Doc<"eventTypes">["visibility"];
  category?: string;
  tags?: string[];
  registrationMode?: RegistrationMode;
  formFields?: FieldDef[];
  requirements?: string[];
  fileTypes?: string[];
  availableDays?: number[];
  availability?: Availability;
  imageFileIds?: Id<"fileRecords">[];
  sampleFileIds?: Id<"fileRecords">[];
  priceBookId?: Id<"priceBooks">;
};

type CreateEventTypeRequiredArgs = {
  name: string;
  slug?: string;
  description: string;
  durationMinutes: number;
  capacity: number;
  recurrenceFreq?: RecurrenceFreq;
  recurrenceInterval?: number;
  byWeekday?: number[];
  byMonthDay?: number[];
  recurrenceCount?: number;
  recurrenceUntil?: number;
};

export type CreateEventTypeArgs = AdminActorScope &
  CreateEventTypeRequiredArgs &
  EventTypeEditableArgs;

export type UpdateEventTypeArgs = AdminActorScope & {
  eventTypeId: Id<"eventTypes">;
} & EventTypeEditableArgs;

export type ArchiveEventTypeArgs = ActorScope & {
  eventTypeId: Id<"eventTypes">;
};

export type SetEventTypeResourcesArgs = ActorScope & {
  eventTypeId: Id<"eventTypes">;
  resourceIds: Id<"catalogResources">[];
};

export type SetEventTypeMaterialsArgs = ActorScope & {
  eventTypeId: Id<"eventTypes">;
  materialIds: Id<"catalogMaterials">[];
};

export type ApplyEventTypeModerationStateArgs = {
  eventTypeId: Id<"eventTypes">;
  moderationStatus: ModerationStatus;
  moderationCategory: string | undefined;
  moderationTaskId?: Id<"moderationTasks"> | undefined;
  organizationId?: Id<"organizations">;
};

function assertValidTimeZone(timeZone: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    fail(`Invalid IANA time zone: ${timeZone}`);
  }
}

function assertFiniteBound(
  key: string,
  name: "min" | "max",
  value: number | undefined,
) {
  if (
    value !== undefined &&
    (typeof value !== "number" || !Number.isFinite(value))
  )
    fail(`formFields ${name} for '${key}' must be a finite number`);
}

function assertLengthBound(
  key: string,
  name: "minLength" | "maxLength",
  value: number | undefined,
) {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0))
    fail(`formFields ${name} for '${key}' must be a non-negative integer`);
}

function assertFormFieldKeyAndBounds(field: FieldDef, fieldKeys: Set<string>) {
  const { key, min, max, minLength, maxLength } = field;
  if (
    typeof key !== "string" ||
    key.length === 0 ||
    key.length > MAX_FORM_FIELD_KEY_LENGTH ||
    !FORM_FIELD_KEY_RE.test(key) ||
    RESERVED_FORM_FIELD_KEYS.has(key)
  )
    fail(
      `formFields key must match ${FORM_FIELD_KEY_RE.source} and be at most ${MAX_FORM_FIELD_KEY_LENGTH} characters`,
    );
  fieldKeys.add(key);
  assertFiniteBound(key, "min", min);
  assertFiniteBound(key, "max", max);
  if (min !== undefined && max !== undefined && min > max)
    fail(`formFields min must be <= max for '${key}'`);
  assertLengthBound(key, "minLength", minLength);
  assertLengthBound(key, "maxLength", maxLength);
  if (
    minLength !== undefined &&
    maxLength !== undefined &&
    minLength > maxLength
  )
    fail(`formFields minLength must be <= maxLength for '${key}'`);
}

function assertFormFieldLabelAndOptions(field: FieldDef) {
  if (
    typeof field.label !== "string" ||
    field.label.trim().length === 0 ||
    field.label.length > MAX_FORM_FIELD_LABEL_LENGTH
  )
    fail(
      `formFields label must be non-empty and at most ${MAX_FORM_FIELD_LABEL_LENGTH} characters`,
    );
  if (field.options === undefined) return;
  if (!Array.isArray(field.options))
    fail("formFields options must be an array");
  if (field.options.length > MAX_FORM_FIELD_OPTIONS)
    fail(
      `formFields options must contain at most ${MAX_FORM_FIELD_OPTIONS} values`,
    );
  for (const option of field.options)
    if (
      typeof option !== "string" ||
      option.trim().length === 0 ||
      option.length > MAX_FORM_FIELD_OPTION_LENGTH
    )
      fail(
        `formFields options must be non-empty strings of at most ${MAX_FORM_FIELD_OPTION_LENGTH} characters`,
      );
}

function assertFormFieldWhen(field: FieldDef, fieldKeys: Set<string>) {
  if (field.when === undefined) return;
  const when: unknown = field.when;
  if (typeof when !== "object" || when === null || Array.isArray(when))
    fail(
      `formFields when for '${field.key}' must be an object with field and equals`,
    );
  const { field: whenField, equals } = when as {
    field?: unknown;
    equals?: unknown;
  };
  if (typeof whenField !== "string" || whenField.length === 0)
    fail(
      `formFields when.field for '${field.key}' must reference a known field`,
    );
  if (!fieldKeys.has(whenField))
    fail(
      `formFields when.field '${whenField}' for '${field.key}' must reference a known field`,
    );
  if (
    typeof equals !== "string" &&
    typeof equals !== "boolean" &&
    !(typeof equals === "number" && Number.isFinite(equals))
  )
    fail(
      `formFields when.equals for '${field.key}' must be a string, number, or boolean`,
    );
}

function assertFormDefinition(fields: FieldDef[] | undefined) {
  if (!fields || fields.length === 0) return;
  if (fields.length > MAX_FORM_FIELDS)
    fail(`formFields must contain at most ${MAX_FORM_FIELDS} fields`);
  const fieldKeys = new Set<string>();
  for (const field of fields) {
    assertFormFieldKeyAndBounds(field, fieldKeys);
    assertFormFieldLabelAndOptions(field);
  }
  for (const field of fields) assertFormFieldWhen(field, fieldKeys);
  validateForm(fields, {});
}

function normalizeDistinctStrings(
  values: string[],
  plural: string,
  singular: string,
  maxItems: number,
  maxLength: number,
) {
  if (values.length > maxItems)
    fail(`${plural} must contain at most ${maxItems} values`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== "string") fail(`${plural} must be strings`);
    const value = raw.trim();
    if (!value) fail(`${plural} must not contain empty values`);
    if (value.length > maxLength)
      fail(`each ${singular} must be at most ${maxLength} characters`);
    if (seen.has(value)) fail(`Duplicate ${singular}: ${value}`);
    seen.add(value);
    out.push(value);
  }
  return out;
}

function normalizeFileTypes(fileTypes: string[]) {
  return normalizeDistinctStrings(
    fileTypes,
    "fileTypes",
    "fileType",
    MAX_EVENT_FILE_TYPES,
    MAX_EVENT_FILE_TYPE_LENGTH,
  );
}

function normalizeAvailableDays(days: number[]) {
  const seen = new Set<number>();
  for (const day of days) {
    if (!Number.isInteger(day) || day < 0 || day > 6)
      fail(`availableDays values must be 0..6, got ${day}`);
    if (seen.has(day)) fail("availableDays has duplicates");
    seen.add(day);
  }
  return days;
}

function resolvedFileDtos(
  refs: Awaited<ReturnType<typeof resolveFileRefsForStorageIds>>,
) {
  return refs.flatMap(({ fileId, url, originalName, mimeType }) =>
    url === null ? [] : [{ fileId, url, originalName, mimeType }],
  );
}

function stripEventTypeStorageIds(eventType: Doc<"eventTypes">) {
  const {
    imagesStorageIds: _imagesStorageIds,
    sampleStorageIds: _sampleStorageIds,
    ...rest
  } = eventType;
  return rest;
}

function normalizeCategory(category: string) {
  const trimmed = category.trim();
  if (!trimmed) return undefined;
  const max = MODERATION_LIMITS.maxCategoryLength;
  if (trimmed.length > max) fail(`category must be at most ${max} characters`);
  return trimmed;
}

function normalizeTags(tags: string[]) {
  return normalizeDistinctStrings(
    tags,
    "tags",
    "tag",
    MODERATION_LIMITS.maxTags,
    MODERATION_LIMITS.maxTagLength,
  );
}

function normalizeRequirements(requirements: string[]) {
  const maxItems = MODERATION_LIMITS.maxRequirements;
  if (requirements.length > maxItems)
    fail(`requirements must contain at most ${maxItems} values`);
  const maxLength = MODERATION_LIMITS.maxRequirementLength;
  for (const requirement of requirements) {
    if (typeof requirement !== "string") fail("requirements must be strings");
    if (requirement.length > maxLength)
      fail(`each requirement must be at most ${maxLength} characters`);
  }
  return requirements;
}

function assertDistinctInts(
  values: number[] | undefined,
  isValid: (day: number) => boolean,
  invalidMessage: (day: number) => string,
  duplicateMessage: string,
) {
  for (const day of values ?? [])
    if (!Number.isInteger(day) || !isValid(day)) fail(invalidMessage(day));
  if (values !== undefined && new Set(values).size !== values.length)
    fail(duplicateMessage);
}

function assertRecurrenceFields(args: {
  recurrenceFreq?: string;
  recurrenceInterval?: number;
  byWeekday?: number[];
  byMonthDay?: number[];
  recurrenceCount?: number;
  recurrenceUntil?: number;
}) {
  const until = args.recurrenceUntil;
  if (
    until !== undefined &&
    (!Number.isSafeInteger(until) || Math.abs(until) > MAX_DATE_MS)
  )
    fail(
      "recurrenceUntil must be a finite timestamp (safe-integer within Date range)",
    );
  if (!args.recurrenceFreq) return;
  const interval = args.recurrenceInterval;
  if (interval !== undefined && (!Number.isInteger(interval) || interval < 1))
    fail("recurrenceInterval must be a positive integer");
  const count = args.recurrenceCount;
  if (count !== undefined && (!Number.isInteger(count) || count < 1))
    fail("recurrenceCount must be a positive integer");
  if (args.recurrenceFreq === "weekly") {
    if (!args.byWeekday?.length) fail("weekly recurrence requires byWeekday");
    assertDistinctInts(
      args.byWeekday,
      (d) => d >= 0 && d <= 6,
      (d) => `byWeekday values must be 0..6, got ${d}`,
      "byWeekday has duplicates",
    );
  }
  if (args.recurrenceFreq === "monthly" || args.recurrenceFreq === "yearly") {
    if (!args.byMonthDay?.length)
      fail(`${args.recurrenceFreq} recurrence requires byMonthDay`);
    assertDistinctInts(
      args.byMonthDay,
      (d) => d !== 0 && d >= -31 && d <= 31,
      (d) => `byMonthDay values must be in [-31..-1] or [1..31], got ${d}`,
      "byMonthDay has duplicates",
    );
  }
}

function validateDistinctIds<T extends string>(
  ids: ReadonlyArray<T>,
  field: string,
) {
  const distinct = [...new Set(ids)];
  if (distinct.length > MAX_EVENT_TYPE_LINK_SCAN)
    fail(
      `${field} must contain at most ${MAX_EVENT_TYPE_LINK_SCAN} distinct ids`,
    );
  return distinct;
}

async function claimEventTypeMedia(
  ctx: EventTypeWriteCtx,
  base: {
    eventTypeId: Id<"eventTypes">;
    actorProfileId: Id<"userProfile">;
    actorIsPlatformAdmin: boolean;
    organizationId: Id<"organizations">;
  },
  fileIds: Id<"fileRecords">[],
) {
  if (fileIds.length === 0) return [];
  const claimed = await claimGatewayFileIds(ctx, {
    fileIds,
    claimedByType: "eventType",
    claimedById: base.eventTypeId,
    actorProfileId: base.actorProfileId,
    actorIsPlatformAdmin: base.actorIsPlatformAdmin,
    organizationId: base.organizationId,
  });
  return claimed.map((file) => file.storageId);
}

async function assertActivePriceBookInOrg(
  ctx: EventTypeDbCtx,
  organizationId: Id<"organizations">,
  priceBookId: Id<"priceBooks">,
) {
  const book = await getPriceBookById(ctx, { organizationId, priceBookId });
  if (!book) fail("Price book not found in this organization");
  if (book.status !== "active") fail("Price book is archived");
}

async function assertEventTypeTimeZoneChangeable(
  ctx: EventTypeDbCtx,
  eventType: Doc<"eventTypes">,
  timeZone: string,
) {
  assertValidTimeZone(timeZone);
  if (timeZone === eventType.timeZone) return;
  const existingSeries = await ctx.db
    .query("eventSeries")
    .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
    .first();
  if (existingSeries)
    fail("timeZone cannot be changed after series have been created");
}

async function loadEventTypeCapacityTargets(
  ctx: EventTypeDbCtx,
  eventTypeId: Id<"eventTypes">,
  capacity: number,
) {
  if (!Number.isSafeInteger(capacity) || capacity < 1)
    fail("capacity must be a positive integer");
  const future = await ctx.db
    .query("occurrences")
    .withIndex("by_type_status_start", (q) =>
      q
        .eq("eventTypeId", eventTypeId)
        .eq("status", "scheduled")
        .gte("startsAt", Date.now()),
    )
    .take(1001);
  if (future.length > 1000)
    fail("Too many future occurrences to update capacity safely");
  let maxSeated = 0;
  for (const occ of future) {
    const seated = await countSeatHolding(ctx, occ._id);
    if (seated > maxSeated) maxSeated = seated;
  }
  if (capacity < maxSeated)
    fail(
      `capacity cannot be below current registrations (${maxSeated} seated)`,
    );
  return future;
}

async function syncEventTypeCapacityTargets(
  ctx: EventTypeWriteCtx,
  occurrences: ReadonlyArray<Doc<"occurrences">>,
  capacity: number,
) {
  for (const occ of occurrences)
    await ctx.db.patch("occurrences", occ._id, { capacity });
  for (const occ of occurrences) {
    const fresh = await ctx.db.get("occurrences", occ._id);
    if (fresh) await recountAndPromote(ctx, fresh);
  }
}

export async function getEventTypeById(
  ctx: EventTypeDbCtx,
  args: {
    organizationId: Id<"organizations">;
    eventTypeId: Id<"eventTypes">;
  },
) {
  const eventType = await ctx.db.get("eventTypes", args.eventTypeId);
  if (!eventType || eventType.organizationId !== args.organizationId)
    return null;
  return eventType;
}

export async function loadEventType(
  ctx: EventTypeDbCtx,
  eventTypeId: Id<"eventTypes">,
  organizationId: Id<"organizations">,
) {
  const eventType = await getEventTypeById(ctx, {
    organizationId,
    eventTypeId,
  });
  if (!eventType) fail("Event type not found in this organization");
  return eventType;
}

async function listLookaheadDocs<T>(
  limitInput: number | undefined,
  max: number,
  fetch: (take: number) => Promise<T[]>,
) {
  const limit = resolveScanLimit(limitInput, max);
  return sliceLookaheadPage(await fetch(limit + 1), limit);
}

export interface ListEventTypeDocsForOrgByStatusArgs {
  organizationId: Id<"organizations">;
  status: Doc<"eventTypes">["status"];
  limit?: number;
}

export async function listEventTypeDocsForOrgByStatus(
  ctx: EventTypeDbCtx,
  args: ListEventTypeDocsForOrgByStatusArgs,
) {
  return await listLookaheadDocs(args.limit, MAX_EVENT_TYPE_SCAN, (take) =>
    ctx.db
      .query("eventTypes")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", args.organizationId).eq("status", args.status),
      )
      .take(take),
  );
}

export interface ListEventTypeDocsByOrgStatusVisibilityArgs {
  organizationId: Id<"organizations">;
  status: Doc<"eventTypes">["status"];
  visibility: Doc<"eventTypes">["visibility"];
  limit?: number;
}

async function scanEventTypeDocsByOrgStatusVisibility(
  ctx: EventTypeDbCtx,
  args: ListEventTypeDocsByOrgStatusVisibilityArgs,
) {
  const limit = resolveScanLimit(args.limit, MAX_EVENT_TYPE_SCAN);
  const raw = await ctx.db
    .query("eventTypes")
    .withIndex("by_org_status_visibility", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("status", args.status)
        .eq("visibility", args.visibility),
    )
    .take(limit + 1);
  return { raw, limit };
}

export async function listEventTypeDocsByOrgStatusVisibility(
  ctx: EventTypeDbCtx,
  args: ListEventTypeDocsByOrgStatusVisibilityArgs,
) {
  const { raw, limit } = await scanEventTypeDocsByOrgStatusVisibility(
    ctx,
    args,
  );
  return sliceLookaheadPage(raw, limit);
}

export async function getEventTypeBySlugRaw(
  ctx: EventTypeDbCtx,
  args: { organizationId: Id<"organizations">; slug: string },
) {
  const slug = args.slug.trim();
  if (!slug) return null;
  return await ctx.db
    .query("eventTypes")
    .withIndex("by_org_slug", (q) =>
      q.eq("organizationId", args.organizationId).eq("slug", slug),
    )
    .first();
}

export interface ListEventTypeResourceDocsArgs {
  eventTypeId: Id<"eventTypes">;
  limit?: number;
}

export async function listEventTypeResourceDocs(
  ctx: EventTypeDbCtx,
  args: ListEventTypeResourceDocsArgs,
) {
  return await listLookaheadDocs(args.limit, MAX_EVENT_TYPE_LINK_SCAN, (take) =>
    ctx.db
      .query("eventTypeResources")
      .withIndex("by_type", (q) => q.eq("eventTypeId", args.eventTypeId))
      .take(take),
  );
}

export interface ListEventTypeResourceDocsByResourceArgs {
  resourceId: Id<"catalogResources">;
  limit?: number;
}

export async function listEventTypeResourceDocsByResource(
  ctx: EventTypeDbCtx,
  args: ListEventTypeResourceDocsByResourceArgs,
) {
  return await listLookaheadDocs(args.limit, MAX_EVENT_TYPE_LINK_SCAN, (take) =>
    ctx.db
      .query("eventTypeResources")
      .withIndex("by_resource", (q) => q.eq("resourceId", args.resourceId))
      .take(take),
  );
}

export interface ListEventTypeMaterialDocsArgs {
  eventTypeId: Id<"eventTypes">;
  limit?: number;
}

export async function listEventTypeMaterialDocs(
  ctx: EventTypeDbCtx,
  args: ListEventTypeMaterialDocsArgs,
) {
  return await listLookaheadDocs(args.limit, MAX_EVENT_TYPE_LINK_SCAN, (take) =>
    ctx.db
      .query("eventTypeMaterials")
      .withIndex("by_type", (q) => q.eq("eventTypeId", args.eventTypeId))
      .take(take),
  );
}

export interface ListEventTypeMaterialDocsByMaterialArgs {
  materialId: Id<"catalogMaterials">;
  limit?: number;
}

export async function listEventTypeMaterialDocsByMaterial(
  ctx: EventTypeDbCtx,
  args: ListEventTypeMaterialDocsByMaterialArgs,
) {
  return await listLookaheadDocs(args.limit, MAX_EVENT_TYPE_LINK_SCAN, (take) =>
    ctx.db
      .query("eventTypeMaterials")
      .withIndex("by_material", (q) => q.eq("materialId", args.materialId))
      .take(take),
  );
}

export async function hasEventTypesReferencingPriceBook(
  ctx: EventTypeDbCtx,
  args: {
    organizationId: Id<"organizations">;
    priceBookId: Id<"priceBooks">;
  },
) {
  for (const status of ["active", "archived"] as const) {
    const scan = await listEventTypeDocsForOrgByStatus(ctx, {
      organizationId: args.organizationId,
      status,
      limit: MAX_EVENT_TYPE_PRICE_BOOK_REF_SCAN,
    });
    if (scan.truncated)
      fail(
        `Too many event types to verify price book references (max ${MAX_EVENT_TYPE_PRICE_BOOK_REF_SCAN})`,
      );
    if (scan.rows.some((row) => row.priceBookId === args.priceBookId))
      return true;
  }
  return false;
}

export type EventTypeModerationTextSource = Parameters<
  typeof eventTypeModerationTexts
>[0];

export function getEventTypeModerationTexts(
  eventType: EventTypeModerationTextSource,
): string[] {
  return eventTypeModerationTexts(eventType);
}

export async function getEventTypeModerationTextsById(
  ctx: EventTypeDbCtx,
  args: {
    organizationId: Id<"organizations">;
    eventTypeId: Id<"eventTypes">;
  },
) {
  const eventType = await getEventTypeById(ctx, args);
  return eventType ? getEventTypeModerationTexts(eventType) : null;
}

export async function applyEventTypeModerationState(
  ctx: EventTypeWriteCtx,
  args: ApplyEventTypeModerationStateArgs,
) {
  const eventType = await ctx.db.get("eventTypes", args.eventTypeId);
  if (
    !eventType ||
    (args.organizationId !== undefined &&
      eventType.organizationId !== args.organizationId)
  )
    return false;
  const patch: {
    moderationStatus: ModerationStatus;
    moderationCategory: string | undefined;
    moderationTaskId?: Id<"moderationTasks"> | undefined;
  } = {
    moderationStatus: args.moderationStatus,
    moderationCategory: args.moderationCategory,
  };
  if (Object.hasOwn(args, "moderationTaskId"))
    patch.moderationTaskId = args.moderationTaskId;
  await ctx.db.patch("eventTypes", eventType._id, patch);
  return true;
}

export async function clearEventTypeModerationTaskReference(
  ctx: EventTypeWriteCtx,
  args: {
    eventTypeId: Id<"eventTypes">;
    moderationTaskId: Id<"moderationTasks">;
  },
) {
  const eventType = await ctx.db.get("eventTypes", args.eventTypeId);
  if (!eventType || eventType.moderationTaskId !== args.moderationTaskId)
    return false;
  await ctx.db.patch("eventTypes", eventType._id, {
    moderationTaskId: undefined,
  });
  return true;
}

async function loadCleanEventTypeVisibilityRows(
  ctx: EventTypeDbCtx,
  args: {
    organizationId: Id<"organizations">;
    visibility: "public" | "unlisted";
    limit: number;
  },
) {
  return await ctx.db
    .query("eventTypes")
    .withIndex("by_org_status_visibility_moderation", (q) =>
      q
        .eq("organizationId", args.organizationId)
        .eq("status", "active")
        .eq("visibility", args.visibility)
        .eq("moderationStatus", "clean"),
    )
    .order("asc")
    .take(args.limit + 1);
}

export async function listCleanActivePublicEventTypeDocs(
  ctx: EventTypeDbCtx,
  args: { organizationId: Id<"organizations">; limit?: number },
) {
  const limit = resolveScanLimit(args.limit, MAX_EVENT_TYPE_SCAN);
  const raw = await loadCleanEventTypeVisibilityRows(ctx, {
    organizationId: args.organizationId,
    visibility: "public",
    limit,
  });
  return { rows: raw, truncated: raw.length > limit };
}

export type EventTypeBaseDto = Omit<
  Doc<"eventTypes">,
  "imagesStorageIds" | "sampleStorageIds"
>;

function stripViewerEventType(
  eventType: Doc<"eventTypes">,
  viewerIsStaff: boolean,
): EventTypeBaseDto {
  const stripped = stripEventTypeStorageIds(eventType);
  return viewerIsStaff ? stripped : stripModerationMetadata(stripped);
}

export async function listEventTypesForViewer(
  ctx: EventTypeDbCtx,
  args: ListEventTypesForViewerArgs,
) {
  const limit = resolveScanLimit(args.limit, MAX_EVENT_TYPE_SCAN);
  if (args.viewerIsStaff) {
    const rows = await ctx.db
      .query("eventTypes")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", args.organizationId).eq("status", "active"),
      )
      .order("asc")
      .take(limit);
    return rows.map((row) => stripEventTypeStorageIds(row));
  }
  const [publicRows, unlistedRows] = await Promise.all([
    loadCleanEventTypeVisibilityRows(ctx, {
      organizationId: args.organizationId,
      visibility: "public",
      limit,
    }),
    loadCleanEventTypeVisibilityRows(ctx, {
      organizationId: args.organizationId,
      visibility: "unlisted",
      limit,
    }),
  ]);
  const merged: Array<Doc<"eventTypes">> = [];
  let publicIdx = 0;
  let unlistedIdx = 0;
  while (
    merged.length < limit &&
    (publicIdx < publicRows.length || unlistedIdx < unlistedRows.length)
  ) {
    const publicRow = publicRows[publicIdx];
    const unlistedRow = unlistedRows[unlistedIdx];
    let chosen: Doc<"eventTypes"> | undefined;
    if (
      publicRow === undefined ||
      (unlistedRow !== undefined &&
        compareByCreationAsc(unlistedRow, publicRow) < 0)
    ) {
      chosen = unlistedRow;
      unlistedIdx += 1;
    } else {
      chosen = publicRow;
      publicIdx += 1;
    }
    if (chosen !== undefined && isModerationVisible(chosen.moderationStatus))
      merged.push(chosen);
  }
  return merged.map((row) => stripViewerEventType(row, false));
}

export async function getEventTypeForViewer(
  ctx: EventTypeDbCtx,
  args: GetEventTypeForViewerArgs,
) {
  const eventType = await loadEventType(
    ctx,
    args.eventTypeId,
    args.organizationId,
  );
  if (!args.viewerIsStaff) {
    if (eventType.status !== "active") fail("Event type is not available");
    if (eventType.visibility === "private")
      fail("Forbidden: this event type is private");
    if (!isModerationVisible(eventType.moderationStatus))
      fail("Event type is not available");
  }
  return stripViewerEventType(eventType, args.viewerIsStaff);
}

export async function getEventTypeBySlug(
  ctx: ReadStorageCtx,
  args: GetEventTypeBySlugArgs,
) {
  const eventType = await getEventTypeBySlugRaw(ctx, args);
  if (!eventType) fail("Event type not found in this organization");
  let priceBook: EventTypePriceBookDto | null = null;
  if (eventType.priceBookId) {
    const book = await getPriceBookById(ctx, {
      organizationId: args.organizationId,
      priceBookId: eventType.priceBookId,
    });
    if (book) {
      const items = await listPriceBookRows(ctx, book._id);
      items.sort(
        (a, b) =>
          compareStrings(a.itemId, b.itemId) ||
          compareStrings(a.variantName ?? "", b.variantName ?? "") ||
          compareStrings(a._id, b._id),
      );
      priceBook = {
        _id: book._id,
        name: book.name,
        currency: book.currency,
        version: book.version,
        status: book.status,
        items,
      };
    }
  }
  const resourceScan = await listEventTypeResourceDocs(ctx, {
    eventTypeId: eventType._id,
  });
  if (resourceScan.truncated)
    fail(
      `Too many event type resource links (max ${MAX_EVENT_TYPE_LINK_SCAN})`,
    );
  const resourceIds = [
    ...new Set(resourceScan.rows.map((row) => row.resourceId)),
  ];
  const materialScan = await listEventTypeMaterialDocs(ctx, {
    eventTypeId: eventType._id,
  });
  if (materialScan.truncated)
    fail(
      `Too many event type material links (max ${MAX_EVENT_TYPE_LINK_SCAN})`,
    );
  const materialIds = [
    ...new Set(materialScan.rows.map((row) => row.materialId)),
  ];
  const fileResolveOptions = {
    expectedOrganizationId: eventType.organizationId,
  };
  const images = resolvedFileDtos(
    await resolveFileRefsForStorageIds(
      ctx,
      eventType.imagesStorageIds ?? [],
      fileResolveOptions,
    ),
  );
  const samples = resolvedFileDtos(
    await resolveFileRefsForStorageIds(
      ctx,
      eventType.sampleStorageIds ?? [],
      fileResolveOptions,
    ),
  );
  return {
    ...stripEventTypeStorageIds(eventType),
    priceBook,
    resourceIds,
    materialIds,
    images,
    samples,
  };
}

export async function createEventType(
  ctx: EventTypeWriteCtx,
  args: CreateEventTypeArgs,
) {
  const organizationId = args.organizationId;
  const suppliedTimeZone = args.timeZone?.trim();
  let timeZone = suppliedTimeZone;
  if (!timeZone) {
    const org = await getOrganizationById(ctx, organizationId);
    if (!org) fail("Organization not found");
    timeZone = org.timeZone.trim();
  }
  assertValidTimeZone(timeZone);
  const category =
    args.category !== undefined ? normalizeCategory(args.category) : undefined;
  const tags = args.tags !== undefined ? normalizeTags(args.tags) : undefined;
  const requirements =
    args.requirements !== undefined
      ? normalizeRequirements(args.requirements)
      : undefined;
  const availableDays =
    args.availableDays !== undefined
      ? normalizeAvailableDays(args.availableDays)
      : undefined;
  if (!Number.isSafeInteger(args.durationMinutes) || args.durationMinutes < 1)
    fail("durationMinutes must be a positive integer");
  if (!Number.isSafeInteger(args.capacity) || args.capacity < 1)
    fail("capacity must be a positive integer");
  if (args.durationMinutes > MAX_EVENT_DURATION_MINUTES)
    fail("durationMinutes must not exceed 31 days");
  assertRecurrenceFields(args);
  if (args.priceBookId)
    await assertActivePriceBookInOrg(ctx, organizationId, args.priceBookId);
  assertFormDefinition(args.formFields);
  const fileTypes =
    args.fileTypes !== undefined
      ? normalizeFileTypes(args.fileTypes)
      : undefined;
  const name = normalizeBoundedText(
    args.name,
    "name",
    MODERATION_LIMITS.maxTitleLength,
  );
  if (!name) fail("Event type name must not be empty");
  assertMaxLength(
    args.description,
    "description",
    MODERATION_LIMITS.maxDescriptionLength,
  );
  const slug =
    slugifyGeneric(args.slug ?? name) || `event-${Date.now().toString(36)}`;
  const existing = await ctx.db
    .query("eventTypes")
    .withIndex("by_org_slug", (q) =>
      q.eq("organizationId", organizationId).eq("slug", slug),
    )
    .first();
  if (existing) fail(`Event type slug already taken: ${slug}`);
  const eventTypeId = await ctx.db.insert("eventTypes", {
    organizationId,
    name,
    slug,
    description: args.description,
    timeZone,
    durationMinutes: args.durationMinutes,
    capacity: args.capacity,
    recurrenceFreq: args.recurrenceFreq,
    recurrenceInterval: args.recurrenceInterval,
    byWeekday: args.byWeekday,
    byMonthDay: args.byMonthDay,
    recurrenceCount: args.recurrenceCount,
    recurrenceUntil: args.recurrenceUntil,
    priceBookId: args.priceBookId,
    visibility: args.visibility ?? "public",
    category,
    tags,
    registrationMode: args.registrationMode,
    status: "active",
    formFields: args.formFields,
    requirements,
    fileTypes,
    availableDays,
    availability: args.availability ?? "available",
  });
  const claimBase = {
    eventTypeId,
    actorProfileId: args.actorProfileId,
    actorIsPlatformAdmin: args.actorIsPlatformAdmin,
    organizationId,
  };
  if (args.imageFileIds !== undefined)
    await ctx.db.patch("eventTypes", eventTypeId, {
      imagesStorageIds: await claimEventTypeMedia(
        ctx,
        claimBase,
        args.imageFileIds,
      ),
    });
  if (args.sampleFileIds !== undefined)
    await ctx.db.patch("eventTypes", eventTypeId, {
      sampleStorageIds: await claimEventTypeMedia(
        ctx,
        claimBase,
        args.sampleFileIds,
      ),
    });
  await enqueueTargetModeration(ctx, {
    organizationId,
    targetType: "eventType",
    targetId: eventTypeId,
    texts: eventTypeModerationTexts({
      name,
      description: args.description,
      requirements,
      tags,
      category,
      formFields: args.formFields,
      fileTypes,
    }),
  });
  await writeAudit(ctx, {
    organizationId,
    actorProfileId: args.actorProfileId,
    action: "eventType.created",
    targetType: "eventType",
    targetId: eventTypeId,
    details: name,
  });
  return { eventTypeId };
}

export async function updateEventType(
  ctx: EventTypeWriteCtx,
  args: UpdateEventTypeArgs,
) {
  const organizationId = args.organizationId;
  const eventType = await loadEventType(ctx, args.eventTypeId, organizationId);
  const patch: Partial<Doc<"eventTypes">> = {};
  if (args.name !== undefined) {
    const name = normalizeBoundedText(
      args.name,
      "name",
      MODERATION_LIMITS.maxTitleLength,
    );
    if (!name) fail("Event type name must not be empty");
    patch.name = name;
  }
  if (args.description !== undefined) {
    assertMaxLength(
      args.description,
      "description",
      MODERATION_LIMITS.maxDescriptionLength,
    );
    patch.description = args.description;
  }
  if (args.timeZone !== undefined) {
    await assertEventTypeTimeZoneChangeable(ctx, eventType, args.timeZone);
    patch.timeZone = args.timeZone;
  }
  if (args.durationMinutes !== undefined) {
    if (
      !Number.isSafeInteger(args.durationMinutes) ||
      args.durationMinutes < 1 ||
      args.durationMinutes > MAX_EVENT_DURATION_MINUTES
    )
      fail("durationMinutes must be a positive integer up to 31 days");
    patch.durationMinutes = args.durationMinutes;
  }
  let capacityTargetOccurrences: Array<Doc<"occurrences">> = [];
  if (args.capacity !== undefined) {
    patch.capacity = args.capacity;
    capacityTargetOccurrences = await loadEventTypeCapacityTargets(
      ctx,
      eventType._id,
      args.capacity,
    );
  }
  if (args.visibility !== undefined) patch.visibility = args.visibility;
  if (args.category !== undefined)
    patch.category = normalizeCategory(args.category);
  if (args.tags !== undefined) patch.tags = normalizeTags(args.tags);
  if (args.registrationMode !== undefined)
    patch.registrationMode = args.registrationMode;
  if (args.formFields !== undefined) {
    assertFormDefinition(args.formFields);
    patch.formFields = args.formFields;
  }
  if (args.requirements !== undefined)
    patch.requirements = normalizeRequirements(args.requirements);
  if (args.fileTypes !== undefined)
    patch.fileTypes = normalizeFileTypes(args.fileTypes);
  if (args.availableDays !== undefined)
    patch.availableDays = normalizeAvailableDays(args.availableDays);
  if (args.availability !== undefined) patch.availability = args.availability;
  if (args.priceBookId !== undefined) {
    await assertActivePriceBookInOrg(ctx, organizationId, args.priceBookId);
    patch.priceBookId = args.priceBookId;
  }
  const claimBase = {
    eventTypeId: eventType._id,
    actorProfileId: args.actorProfileId,
    actorIsPlatformAdmin: args.actorIsPlatformAdmin,
    organizationId,
  };
  if (args.imageFileIds !== undefined)
    patch.imagesStorageIds = await claimEventTypeMedia(
      ctx,
      claimBase,
      args.imageFileIds,
    );
  if (args.sampleFileIds !== undefined)
    patch.sampleStorageIds = await claimEventTypeMedia(
      ctx,
      claimBase,
      args.sampleFileIds,
    );
  if (Object.keys(patch).length === 0) return;
  await ctx.db.patch("eventTypes", eventType._id, patch);
  const finalEventType = { ...eventType, ...patch };
  const oldTexts = eventTypeModerationTexts(eventType);
  const newTexts = eventTypeModerationTexts(finalEventType);
  if (!sameTextList(oldTexts, newTexts))
    await enqueueTargetModeration(ctx, {
      organizationId,
      targetType: "eventType",
      targetId: eventType._id,
      texts: newTexts,
    });
  if (args.capacity !== undefined)
    await syncEventTypeCapacityTargets(
      ctx,
      capacityTargetOccurrences,
      args.capacity,
    );
  await writeAudit(ctx, {
    organizationId,
    actorProfileId: args.actorProfileId,
    action: "eventType.updated",
    targetType: "eventType",
    targetId: eventType._id,
    details: Object.keys(patch).join(","),
  });
}

export async function archiveEventType(
  ctx: EventTypeWriteCtx,
  args: ArchiveEventTypeArgs,
) {
  const organizationId = args.organizationId;
  const eventType = await loadEventType(ctx, args.eventTypeId, organizationId);
  const futureOccurrences = assertBoundedRows(
    await ctx.db
      .query("occurrences")
      .withIndex("by_type_start", (q) =>
        q.eq("eventTypeId", eventType._id).gte("startsAt", Date.now()),
      )
      .take(MAX_ARCHIVE_SCAN + 1),
    MAX_ARCHIVE_SCAN,
    "Future occurrences for event type archive",
  );
  for (const occ of futureOccurrences) {
    if (occ.status !== "scheduled") continue;
    await cancelOccurrenceRecord(ctx, {
      organizationId,
      occurrence: occ,
      actorProfileId: args.actorProfileId,
    });
  }
  await ctx.db.patch("eventTypes", eventType._id, { status: "archived" });
  const seriesRows = assertBoundedRows(
    await ctx.db
      .query("eventSeries")
      .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
      .take(MAX_ARCHIVE_SCAN + 1),
    MAX_ARCHIVE_SCAN,
    "Event series for event type archive",
  );
  for (const series of seriesRows)
    if (series.status === "active")
      await ctx.db.patch("eventSeries", series._id, { status: "cancelled" });
  await writeAudit(ctx, {
    organizationId,
    actorProfileId: args.actorProfileId,
    action: "eventType.archived",
    targetType: "eventType",
    targetId: eventType._id,
  });
}

export async function setEventTypeResources(
  ctx: EventTypeWriteCtx,
  args: SetEventTypeResourcesArgs,
) {
  const eventType = await loadEventType(
    ctx,
    args.eventTypeId,
    args.organizationId,
  );
  const distinctResourceIds = validateDistinctIds(
    args.resourceIds,
    "resourceIds",
  );
  for (const resourceId of distinctResourceIds) {
    const resource = await getResourceById(ctx, {
      organizationId: args.organizationId,
      resourceId,
    });
    if (!resource) fail("Resource not found in this organization");
  }
  const existing = assertBoundedRows(
    await ctx.db
      .query("eventTypeResources")
      .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
      .take(MAX_EVENT_TYPE_LINK_SCAN + 1),
    MAX_EVENT_TYPE_LINK_SCAN,
    "Event type resource links",
  );
  for (const row of existing)
    await ctx.db.delete("eventTypeResources", row._id);
  for (const resourceId of distinctResourceIds)
    await ctx.db.insert("eventTypeResources", {
      eventTypeId: eventType._id,
      resourceId,
    });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "eventType.resourcesUpdated",
    targetType: "eventType",
    targetId: eventType._id,
    details: `resources=${distinctResourceIds.length}`,
  });
}

export async function setEventTypeMaterials(
  ctx: EventTypeWriteCtx,
  args: SetEventTypeMaterialsArgs,
) {
  const eventType = await loadEventType(
    ctx,
    args.eventTypeId,
    args.organizationId,
  );
  const distinctMaterialIds = validateDistinctIds(
    args.materialIds,
    "materialIds",
  );
  for (const materialId of distinctMaterialIds) {
    const material = await getMaterialById(ctx, {
      organizationId: args.organizationId,
      materialId,
    });
    if (!material) fail("Material not found in this organization");
  }
  const existing = assertBoundedRows(
    await ctx.db
      .query("eventTypeMaterials")
      .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
      .take(MAX_EVENT_TYPE_LINK_SCAN + 1),
    MAX_EVENT_TYPE_LINK_SCAN,
    "Event type material links",
  );
  for (const row of existing)
    await ctx.db.delete("eventTypeMaterials", row._id);
  for (const materialId of distinctMaterialIds)
    await ctx.db.insert("eventTypeMaterials", {
      eventTypeId: eventType._id,
      materialId,
    });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "eventType.materialsUpdated",
    targetType: "eventType",
    targetId: eventType._id,
    details: `materials=${distinctMaterialIds.length}`,
  });
}

export const MAX_FEEDBACK_SUMMARY_SCAN = 2000;

export const MAX_FEEDBACK_SCAN = MAX_FEEDBACK_SUMMARY_SCAN;

export interface FeedbackListRow {
  _id: Id<"eventFeedback">;
  participantName: string;
  rating: number;
  comment: string;
  createdAt: number;
}

export interface FeedbackSummary {
  count: number;
  averageRating: number | null;
  truncated: boolean;
}

export const MAX_FEEDBACK_COMMENT_LENGTH = 2000;

export type FeedbackInput = { rating: unknown; comment: unknown };

export type FeedbackValue = { rating: number; comment: string };

function isObjectInput(value: unknown): value is FeedbackInput {
  return typeof value === "object" && value !== null;
}

export function validateFeedback(input: FeedbackInput): FeedbackValue {
  const rawInput: unknown = input;
  if (!isObjectInput(rawInput)) {
    throw new Error("feedback input must be an object");
  }
  const { rating, comment } = input;
  if (typeof rating !== "number" || !Number.isInteger(rating)) {
    throw new Error("rating must be an integer between 1 and 5");
  }
  if (rating < 1 || rating > 5) {
    throw new Error("rating must be between 1 and 5");
  }
  if (typeof comment !== "string") {
    throw new Error("comment must be a string");
  }
  if (comment.length > MAX_FEEDBACK_COMMENT_LENGTH) {
    throw new Error(
      `comment must be at most ${MAX_FEEDBACK_COMMENT_LENGTH} characters`,
    );
  }
  return { rating, comment };
}

export async function submitFeedback(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    occurrenceId: Id<"occurrences">;
    rating: number;
    comment: string;
  },
) {
  let validated: { rating: number; comment: string };
  try {
    validated = validateFeedback({
      rating: args.rating,
      comment: args.comment,
    });
  } catch (error) {
    fail(error instanceof Error ? error.message : "Invalid feedback");
  }
  const occurrence = await loadOccurrenceInOrg(
    ctx,
    args.occurrenceId,
    args.organizationId,
  );
  if (occurrence.status === "cancelled")
    fail("Feedback is closed for this occurrence");
  if (occurrence.status !== "completed" && occurrence.endsAt > Date.now())
    fail("Feedback opens after the occurrence ends");
  const registrations = assertBoundedRows(
    await ctx.db
      .query("registrations")
      .withIndex("by_occurrence_participant", (q) =>
        q
          .eq("occurrenceId", occurrence._id)
          .eq("participantProfileId", args.actorProfileId),
      )
      .take(MAX_OCCURRENCE_PARTICIPANT_REGS + 1),
    MAX_OCCURRENCE_PARTICIPANT_REGS,
    "Registrations for feedback participant",
  );
  const registration = registrations.find(
    (r) => r.status === "checkedIn" || r.status === "attended",
  );
  if (!registration)
    fail("Only checked-in or attended participants can submit feedback");
  const existing = await ctx.db
    .query("eventFeedback")
    .withIndex("by_occurrence_participant", (q) =>
      q
        .eq("occurrenceId", occurrence._id)
        .eq("participantProfileId", args.actorProfileId),
    )
    .first();
  if (existing) fail("Feedback already submitted for this occurrence");
  const feedbackId = await ctx.db.insert("eventFeedback", {
    organizationId: args.organizationId,
    occurrenceId: occurrence._id,
    registrationId: registration._id,
    participantProfileId: args.actorProfileId,
    rating: validated.rating,
    comment: validated.comment,
  });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "feedback.submitted",
    targetType: "eventFeedback",
    targetId: feedbackId,
    details: `occurrence=${occurrence._id} rating=${validated.rating}`,
  });
  return { feedbackId };
}

function summarizeFeedbackRows(
  rows: ReadonlyArray<Pick<Doc<"eventFeedback">, "rating">>,
  maxRows: number,
) {
  const page = sliceLookaheadPage(rows, maxRows);
  let totalRating = 0;
  for (const row of page.rows) totalRating += row.rating;
  return {
    count: page.rows.length,
    averageRating:
      page.rows.length === 0 ? null : totalRating / page.rows.length,
    truncated: page.truncated,
  };
}

async function computeOccurrenceFeedbackSummary(
  ctx: ReadCtx,
  occurrenceId: Id<"occurrences">,
) {
  const raw = await ctx.db
    .query("eventFeedback")
    .withIndex("by_occurrence", (q) => q.eq("occurrenceId", occurrenceId))
    .take(MAX_FEEDBACK_SUMMARY_SCAN + 1);
  return summarizeFeedbackRows(raw, MAX_FEEDBACK_SUMMARY_SCAN);
}

export interface ListFeedbackForOccurrenceArgs {
  organizationId: Id<"organizations">;
  occurrenceId: Id<"occurrences">;
  paginationOpts: PaginationOptions;
  includeSummary?: boolean;
}

export async function listFeedbackForOccurrence(
  ctx: ReadCtx,
  args: ListFeedbackForOccurrenceArgs,
) {
  const paginationOpts: PaginationOptions = {
    ...args.paginationOpts,
    numItems: resolveScanLimit(args.paginationOpts.numItems, MAX_LIST_SCAN, {
      field: "paginationOpts.numItems",
    }),
  };
  const occurrence = await loadOccurrenceInOrg(
    ctx,
    args.occurrenceId,
    args.organizationId,
  );
  const result = await ctx.db
    .query("eventFeedback")
    .withIndex("by_occurrence", (q) => q.eq("occurrenceId", occurrence._id))
    .order("desc")
    .paginate(paginationOpts);
  const profileNameCache = new Map<Id<"userProfile">, string>();
  const out: FeedbackListRow[] = [];
  for (const row of result.page) {
    let participantName = profileNameCache.get(row.participantProfileId);
    if (participantName === undefined) {
      participantName = await getProfileDisplayName(
        ctx,
        row.participantProfileId,
      );
      profileNameCache.set(row.participantProfileId, participantName);
    }
    out.push({
      _id: row._id,
      participantName,
      rating: row.rating,
      comment: row.comment,
      createdAt: row._creationTime,
    });
  }
  const shouldIncludeSummary =
    args.includeSummary ?? paginationOpts.cursor === null;
  const summary: FeedbackSummary | null = !shouldIncludeSummary
    ? null
    : paginationOpts.cursor === null &&
        paginationOpts.endCursor == null &&
        result.isDone
      ? summarizeFeedbackRows(result.page, result.page.length)
      : await computeOccurrenceFeedbackSummary(ctx, occurrence._id);
  return {
    ...result,
    page: out,
    summary,
  };
}

export async function getFeedbackForParticipant(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    occurrenceId: Id<"occurrences">;
  },
) {
  const occurrence = await loadOccurrenceInOrg(
    ctx,
    args.occurrenceId,
    args.organizationId,
  );
  const row = await ctx.db
    .query("eventFeedback")
    .withIndex("by_occurrence_participant", (q) =>
      q
        .eq("occurrenceId", occurrence._id)
        .eq("participantProfileId", args.actorProfileId),
    )
    .first();
  return row
    ? {
        _id: row._id,
        occurrenceId: row.occurrenceId,
        rating: row.rating,
        comment: row.comment,
        createdAt: row._creationTime,
      }
    : null;
}

export async function summarizeFeedbackForOrg(
  ctx: ReadCtx,
  args: { organizationId: Id<"organizations">; maxRows: number },
) {
  if (!Number.isSafeInteger(args.maxRows) || args.maxRows < 1)
    fail("maxRows must be a positive integer");
  if (args.maxRows > MAX_FEEDBACK_SUMMARY_SCAN)
    fail(`maxRows must be at most ${MAX_FEEDBACK_SUMMARY_SCAN}`);
  const rows = await ctx.db
    .query("eventFeedback")
    .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
    .take(args.maxRows + 1);
  return summarizeFeedbackRows(rows, args.maxRows);
}

const MAX_WORKSHOP_OCCURRENCE_SCAN = 500;

const SPAN_LOOKBACK_MS = 24 * 60 * 60 * 1000;

const MAX_BOOKINGS_PER_OCCURRENCE = 500;

const MAX_REGISTRATIONS_PER_OCCURRENCE = 500;

const MAX_RETURNED = 50;

const TERMINAL_BOOKING_STATUSES = new Set(["cancelled", "rejected"]);

const TERMINAL_REGISTRATION_STATUSES = new Set(["cancelled", "noShow"]);

type WorkshopReadCtx = Pick<QueryCtx, "db" | "storage">;

type WorkshopStatus = "upcoming" | "past" | "all";

type NamedCatalogRef<TId extends string> = { _id: TId; name: string };

type Resolver<TId extends string> = (
  id: TId,
) => Promise<NamedCatalogRef<TId> | null>;

type BookingConversation = {
  conversationId: Id<"commsConversations"> | null;
  threadId: Id<"commsThreads"> | null;
};

export interface WorkshopAttendee {
  projectId: Id<"bookings"> | null;
  bookingId: Id<"bookings"> | null;
  registrationId: Id<"registrations"> | null;
  userId: Id<"userProfile">;
  name: string;
  email: string | null;
  status: Doc<"bookings">["status"] | Doc<"registrations">["status"];
  pfpUrl: string | null;
  createdAt: number;
  roomId: Id<"commsConversations"> | null;
  threadId: Id<"commsThreads"> | null;
  conversationId: Id<"commsConversations"> | null;
}

export interface WorkshopEventView {
  sessionId: Id<"occurrences">;
  serviceId: Id<"eventTypes">;
  serviceName: string;
  serviceSlug: string;
  date: number;
  startTime: number;
  endTime: number;
  maxSlots: number;
  usedSlots: number;
  registrationCount: number;
  cancelledCount: number;
  statusBreakdown: Record<string, number>;
  resources: Array<{ _id: Id<"catalogResources">; name: string }>;
  availableMaterials: Array<{ _id: Id<"catalogMaterials">; name: string }>;
  attendees: Array<WorkshopAttendee>;
}

export interface ListWorkshopEventsArgs {
  organizationId: Id<"organizations">;
  organizationTimeZone: string;
  viewerProfileId: Id<"userProfile">;
  viewerIsStaff: boolean;
  serviceId?: Id<"eventTypes">;
  startTime?: number;
  status?: WorkshopStatus;
}

type WorkshopViewerArgs = {
  organizationId: Id<"organizations">;
  viewerProfileId: Id<"userProfile">;
  viewerIsStaff: boolean;
};

interface OccurrenceAttendeeData {
  attendees: Array<WorkshopAttendee>;
  statusBreakdown: Record<string, number>;
  cancelledCount: number;
  registrationCount: number;
}

function assertWorkshopStartTime(startTime: number | undefined) {
  if (startTime === undefined) return;
  try {
    assertEpochMs(startTime, "startTime");
  } catch {
    fail(
      "startTime must be a finite safe-integer epoch-ms timestamp within Date range",
    );
  }
}

function cached<TInput, TValue>(
  loader: (input: TInput) => Promise<TValue>,
  keyOf?: (input: TInput) => string,
): (input: TInput) => Promise<TValue> {
  const cache = new Map<string, TValue>();
  return async (input: TInput) => {
    const key = keyOf ? keyOf(input) : String(input);
    const value = cache.get(key);
    if (value !== undefined) return value;
    const loaded = await loader(input);
    cache.set(key, loaded);
    return loaded;
  };
}

async function scanOrgOccurrenceRange(
  ctx: WorkshopReadCtx,
  organizationId: Id<"organizations">,
  min: number | undefined,
  max: number | undefined,
  order: "asc" | "desc",
) {
  return await ctx.db
    .query("occurrences")
    .withIndex("by_org_start", (q) => {
      const base = q.eq("organizationId", organizationId);
      if (min !== undefined && max !== undefined)
        return base.gte("startsAt", min).lt("startsAt", max);
      return min !== undefined
        ? base.gte("startsAt", min)
        : base.lt("startsAt", max ?? 0);
    })
    .order(order)
    .take(MAX_WORKSHOP_OCCURRENCE_SCAN);
}

async function collectOccurrenceRows(
  ctx: WorkshopReadCtx,
  args: {
    organizationId: Id<"organizations">;
    todayStart: number;
    status: WorkshopStatus;
  },
) {
  const { organizationId, todayStart, status } = args;
  const rows: Array<Doc<"occurrences">> = [];
  if (status !== "past")
    rows.push(
      ...(await scanOrgOccurrenceRange(
        ctx,
        organizationId,
        todayStart,
        undefined,
        "asc",
      )),
    );
  if (status === "upcoming")
    rows.push(
      ...(await scanOrgOccurrenceRange(
        ctx,
        organizationId,
        todayStart - SPAN_LOOKBACK_MS,
        todayStart,
        "asc",
      )),
    );
  if (status !== "upcoming")
    rows.push(
      ...(await scanOrgOccurrenceRange(
        ctx,
        organizationId,
        undefined,
        todayStart,
        "desc",
      )),
    );
  return rows;
}

function classifyUpcomingPast(
  occurrence: Doc<"occurrences">,
  todayStart: number,
  status: WorkshopStatus,
) {
  if (occurrence.endsAt > todayStart)
    return status === "past" ? null : "upcoming";
  return status === "all" || status === "past" ? "past" : null;
}

async function buildAttendeesForOccurrence(
  ctx: WorkshopReadCtx,
  args: WorkshopViewerArgs & {
    occurrence: Doc<"occurrences">;
    conversationForBooking: (
      bookingId: Id<"bookings">,
    ) => Promise<BookingConversation>;
    profilePfp: (profile: Doc<"userProfile">) => Promise<string | null>;
  },
) {
  const { occurrence, organizationId, viewerProfileId, viewerIsStaff } = args;
  const visibleBookings = (
    await listBookingDocsByOccurrence(ctx, {
      occurrenceId: occurrence._id,
      organizationId,
      limit: MAX_BOOKINGS_PER_OCCURRENCE,
    })
  ).rows.filter(
    (booking) =>
      viewerIsStaff || booking.participantProfileId === viewerProfileId,
  );
  const activeBookings = visibleBookings.filter(
    (booking) => !TERMINAL_BOOKING_STATUSES.has(booking.status),
  );
  const visibleRegistrations = (
    await ctx.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occurrence._id),
      )
      .take(MAX_REGISTRATIONS_PER_OCCURRENCE)
  ).filter(
    (registration) =>
      registration.organizationId === organizationId &&
      (viewerIsStaff || registration.participantProfileId === viewerProfileId),
  );
  const directRegistrations = visibleRegistrations.filter(
    (registration) =>
      !visibleBookings.some(
        (booking) =>
          booking.participantProfileId === registration.participantProfileId &&
          (!TERMINAL_BOOKING_STATUSES.has(booking.status) ||
            registration.status === "cancelled"),
      ),
  );
  const activeDirectRegistrations = directRegistrations.filter(
    (registration) => !TERMINAL_REGISTRATION_STATUSES.has(registration.status),
  );
  const breakdown = new Map<string, number>();
  let cancelledCount = 0;
  for (const booking of visibleBookings) {
    breakdown.set(booking.status, (breakdown.get(booking.status) ?? 0) + 1);
    if (TERMINAL_BOOKING_STATUSES.has(booking.status)) cancelledCount++;
  }
  for (const registration of directRegistrations) {
    breakdown.set(
      registration.status,
      (breakdown.get(registration.status) ?? 0) + 1,
    );
    if (registration.status === "cancelled") cancelledCount++;
  }
  const statusBreakdown: Record<string, number> = {};
  for (const [key, count] of [...breakdown.entries()].sort(([a], [b]) =>
    compareStrings(a, b),
  ))
    statusBreakdown[key] = count;
  const attendees: Array<WorkshopAttendee> = [];
  for (const booking of activeBookings) {
    const profile = await getProfileById(ctx, booking.participantProfileId);
    if (!profile) continue;
    const conversation = await args.conversationForBooking(booking._id);
    const linkedRegistration =
      visibleRegistrations.find(
        (registration) =>
          registration.participantProfileId === booking.participantProfileId &&
          registration.status !== "cancelled",
      ) ??
      visibleRegistrations.find(
        (registration) =>
          registration.participantProfileId === booking.participantProfileId,
      );
    attendees.push({
      projectId: booking._id,
      bookingId: booking._id,
      registrationId: linkedRegistration?._id ?? null,
      userId: booking.participantProfileId,
      name: profile.name,
      email:
        viewerIsStaff || booking.participantProfileId === viewerProfileId
          ? profile.email
          : null,
      status: booking.status,
      pfpUrl: await args.profilePfp(profile),
      createdAt: booking.createdAt ?? booking._creationTime,
      roomId: conversation.conversationId,
      threadId: conversation.threadId,
      conversationId: conversation.conversationId,
    });
  }
  for (const registration of activeDirectRegistrations) {
    const profile = await getProfileById(
      ctx,
      registration.participantProfileId,
    );
    if (!profile) continue;
    attendees.push({
      projectId: null,
      bookingId: null,
      registrationId: registration._id,
      userId: registration.participantProfileId,
      name: profile.name,
      email:
        viewerIsStaff || registration.participantProfileId === viewerProfileId
          ? profile.email
          : null,
      status: registration.status,
      pfpUrl: await args.profilePfp(profile),
      createdAt: registration._creationTime,
      roomId: null,
      threadId: null,
      conversationId: null,
    });
  }
  attendees.sort(
    (a, b) =>
      a.createdAt - b.createdAt ||
      compareStrings(
        a.bookingId ?? a.registrationId ?? "",
        b.bookingId ?? b.registrationId ?? "",
      ),
  );
  return {
    attendees,
    statusBreakdown,
    cancelledCount,
    registrationCount: activeBookings.length + activeDirectRegistrations.length,
  };
}

async function buildWorkshopEventView(args: {
  occurrence: Doc<"occurrences">;
  eventType: Doc<"eventTypes">;
  organizationTimeZone: string;
  attendeeData: OccurrenceAttendeeData;
  resolveResource: Resolver<Id<"catalogResources">>;
  resolveMaterial: Resolver<Id<"catalogMaterials">>;
}) {
  const { occurrence, eventType, attendeeData } = args;
  const resources = (
    await Promise.all(
      [...new Set(occurrence.resourceIds)].map(args.resolveResource),
    )
  ).flatMap((ref) => (ref ? [ref] : []));
  const availableMaterials = (
    await Promise.all(
      [...new Set(occurrence.materialIds)].map(args.resolveMaterial),
    )
  ).flatMap((ref) => (ref ? [ref] : []));
  let dayStart: number;
  try {
    dayStart = zonedDayBounds(
      args.organizationTimeZone,
      occurrence.startsAt,
    ).startMs;
  } catch {
    return null;
  }
  return {
    sessionId: occurrence._id,
    serviceId: eventType._id,
    serviceName: eventType.name,
    serviceSlug: eventType.slug,
    date: dayStart,
    startTime: occurrence.startsAt,
    endTime: occurrence.endsAt,
    maxSlots: occurrence.capacity,
    usedSlots: occurrence.registeredCount,
    registrationCount: attendeeData.registrationCount,
    cancelledCount: attendeeData.cancelledCount,
    statusBreakdown: attendeeData.statusBreakdown,
    resources,
    availableMaterials,
    attendees: attendeeData.attendees,
  };
}

export async function listWorkshopEventsForViewer(
  ctx: WorkshopReadCtx,
  args: ListWorkshopEventsArgs,
) {
  assertWorkshopStartTime(args.startTime);
  const { organizationId, organizationTimeZone, viewerProfileId } = args;
  const status: WorkshopStatus = args.status ?? "upcoming";
  const isStaffTier = args.viewerIsStaff;
  const todayStart = zonedDayBounds(organizationTimeZone, Date.now()).startMs;
  const occurrenceRows = await collectOccurrenceRows(ctx, {
    organizationId,
    todayStart,
    status,
  });
  const loadEventType = cached((eventTypeId: Id<"eventTypes">) =>
    ctx.db.get("eventTypes", eventTypeId),
  );
  const resolveResource: Resolver<Id<"catalogResources">> = cached(
    async (resourceId) => {
      const doc = await getResourceById(ctx, { organizationId, resourceId });
      return doc && (isStaffTier || isModerationVisible(doc.moderationStatus))
        ? { _id: doc._id, name: doc.name }
        : null;
    },
  );
  const resolveMaterial: Resolver<Id<"catalogMaterials">> = cached(
    async (materialId) => {
      const doc = await getMaterialById(ctx, { organizationId, materialId });
      return doc && (isStaffTier || isModerationVisible(doc.moderationStatus))
        ? { _id: doc._id, name: doc.name }
        : null;
    },
  );
  const profilePfp = cached(
    async (profile: Doc<"userProfile">) =>
      await getSafeProfilePicUrl(ctx, profile.profilePic),
    (profile) => profile._id,
  );
  const conversationForBooking = cached(
    async (bookingId: Id<"bookings">): Promise<BookingConversation> => {
      const locator = await getConversationLocatorForEntity(ctx, {
        organizationId,
        linkedType: "booking",
        linkedId: String(bookingId),
      });
      return {
        conversationId: locator?.conversationId ?? null,
        threadId: locator?.threadId ?? null,
      };
    },
  );
  const upcoming: Array<WorkshopEventView> = [];
  const past: Array<WorkshopEventView> = [];
  for (const occurrence of occurrenceRows) {
    if (occurrence.status === "cancelled") continue;
    if (
      !Number.isSafeInteger(occurrence.startsAt) ||
      !Number.isSafeInteger(occurrence.endsAt) ||
      Math.abs(occurrence.startsAt) > MAX_DATE_MS ||
      Math.abs(occurrence.endsAt) > MAX_DATE_MS ||
      occurrence.endsAt <= occurrence.startsAt
    )
      continue;
    if (args.serviceId && occurrence.eventTypeId !== args.serviceId) continue;
    if (args.startTime !== undefined && occurrence.startsAt !== args.startTime)
      continue;
    const eventType = await loadEventType(occurrence.eventTypeId);
    if (!eventType || eventType.organizationId !== organizationId) continue;
    if (
      !isStaffTier &&
      (eventType.status !== "active" ||
        eventType.visibility === "private" ||
        !isModerationVisible(eventType.moderationStatus))
    )
      continue;
    const bucket = classifyUpcomingPast(occurrence, todayStart, status);
    if (bucket === null) continue;
    const attendeeData = await buildAttendeesForOccurrence(ctx, {
      occurrence,
      organizationId,
      viewerProfileId,
      viewerIsStaff: isStaffTier,
      conversationForBooking,
      profilePfp,
    });
    const view = await buildWorkshopEventView({
      occurrence,
      eventType,
      organizationTimeZone,
      attendeeData,
      resolveResource,
      resolveMaterial,
    });
    if (!view) continue;
    if (bucket === "upcoming") upcoming.push(view);
    else past.push(view);
  }
  upcoming.sort(
    (a, b) =>
      a.startTime - b.startTime || compareStrings(a.sessionId, b.sessionId),
  );
  past.sort(
    (a, b) =>
      b.startTime - a.startTime || compareStrings(a.sessionId, b.sessionId),
  );
  return {
    upcoming: upcoming.slice(0, MAX_RETURNED),
    past: past.slice(0, MAX_RETURNED),
  };
}
