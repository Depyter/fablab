// Phase 2/5 events registrations domain service: owns registrations table
// access and business rules (seat holding/capacity counting, waitlist
// promotion eligibility, approval workflow, check-in codes/transitions,
// transfer rules, booking-linked ownership guards, privacy-scoped listings,
// CSV export, and audit). Convex endpoints in ../registrations.ts stay thin
// authz/validator wrappers over these functions.
//
// Boundary routing: booking lookups route through the bookings service,
// profile/membership reads through the identity service, and moderation text
// helpers through the content service. Direct `ctx.db` access in this module
// is limited to events-domain tables (registrations/occurrences/eventTypes).
import { ConvexError } from "convex/values";
import { checkInCodeFor } from "../../../shared/checkin";
import { toCsv } from "../../../shared/csv";
import { validateForm } from "../../../shared/forms";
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
} from "../../identity/service";
import { writeAudit } from "../../lib/audit";
import { assertBoundedRows } from "../../lib/boundedRows";
import { isModerationVisible } from "../../lib/moderationState";

type ReadCtx = Pick<QueryCtx, "db">;
type WriteCtx = Pick<MutationCtx, "db">;
type DbCtx = ReadCtx | WriteCtx;

const MAX_LINKED_BOOKINGS_SCAN = 200;
const MAX_PROMOTION_SCAN = 500;
/**
 * Absolute safety bound for waitlist promotion across batches. Promotion
 * continues in `MAX_PROMOTION_SCAN` batches past the first batch so a long
 * run of ineligible waitlisted rows cannot silently strand eligible rows
 * behind them, but a single transaction never scans unboundedly.
 */
const MAX_PROMOTION_ABSOLUTE_SCAN = 5000;
/** Hard cap for registrations keyed by one occurrence+participant pair. */
export const MAX_OCCURRENCE_PARTICIPANT_REGS = 100;
/**
 * Hard cap for occurrence-wide registration cascades/exports (cancellation,
 * completion, CSV). High-volume occurrences may legitimately hold thousands of
 * rows, so allow 5000 before failing closed rather than truncating.
 */
export const MAX_OCCURRENCE_REGISTRATION_SCAN = 5000;

/** Shared hard cap for bounded client-facing list scans (overflow at +1). */
export const MAX_LIST_SCAN = 1000;

/** Hard cap for bounded registration document scans and counts. */
export const MAX_REGISTRATION_SCAN = 2000;

function resolveRegistrationScanLimit(limit: number | undefined): number {
  const resolved = limit ?? MAX_REGISTRATION_SCAN;
  if (
    !Number.isSafeInteger(resolved) ||
    resolved < 1 ||
    resolved > MAX_REGISTRATION_SCAN
  ) {
    throw new ConvexError(
      `limit must be an integer in [1, ${MAX_REGISTRATION_SCAN}]`,
    );
  }
  return resolved;
}

function resolveRegistrationOrder(
  order: "asc" | "desc" | undefined,
): "asc" | "desc" {
  const resolved = order ?? "asc";
  if (resolved !== "asc" && resolved !== "desc") {
    throw new ConvexError("order must be asc or desc");
  }
  return resolved;
}

/** Registration statuses that hold a seat and count toward capacity. */
export const SEAT_HOLDING = [
  "registered",
  "confirmed",
  "checkedIn",
  "attended",
] as const;

/** True when a registration status occupies a seat. */
export function isSeatHoldingStatus(status: string): boolean {
  return (SEAT_HOLDING as ReadonlyArray<string>).includes(status);
}

/** Result of a bounded seat-holding count with scan telemetry. */
export interface SeatHoldingCountResult {
  total: number;
  /** Number of registration rows read across seat-holding status buckets. */
  scanned: number;
}

/**
 * Count live seat-holding registrations for an occurrence directly from the
 * registrations table, returning both the total and the number of rows scanned
 * so callers (periodic reconciliation) can bound nested document reads across
 * many occurrences. Each status bucket is bounded to `MAX_REGISTRATION_SCAN`
 * rows and fails closed with a `ConvexError` on overflow rather than returning
 * a truncated seat count.
 */
export async function countSeatHoldingWithStats(
  ctx: DbCtx,
  occurrenceId: Id<"occurrences">,
  onScanned?: (scanned: number) => void,
): Promise<SeatHoldingCountResult> {
  let total = 0;
  let scanned = 0;
  for (const status of SEAT_HOLDING) {
    const rows = await ctx.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", occurrenceId).eq("status", status),
      )
      .take(MAX_REGISTRATION_SCAN + 1);
    scanned += rows.length;
    onScanned?.(rows.length);
    if (rows.length > MAX_REGISTRATION_SCAN) {
      throw new ConvexError(
        `Too many registrations to count seats (max ${MAX_REGISTRATION_SCAN} per status)`,
      );
    }
    total += rows.length;
  }
  return { total, scanned };
}

/**
 * Count live seat-holding registrations for an occurrence directly from the
 * registrations table (the source of truth, not the cached occurrence count).
 * Cross-domain callers should use this helper instead of reading the
 * registrations table directly. Each status bucket is bounded to
 * `MAX_REGISTRATION_SCAN` rows and fails closed with a `ConvexError` on
 * overflow rather than returning a truncated seat count.
 */
export async function countSeatHolding(
  ctx: DbCtx,
  occurrenceId: Id<"occurrences">,
): Promise<number> {
  return (await countSeatHoldingWithStats(ctx, occurrenceId)).total;
}

/**
 * Count attended registrations for an occurrence using the
 * `by_occurrence_status` index. Bounded to `MAX_REGISTRATION_SCAN` rows and
 * fails closed with a `ConvexError` on overflow rather than returning a
 * truncated attendance count. Cross-domain callers should use this instead of
 * querying `registrations` directly.
 */
export async function countAttended(
  ctx: DbCtx,
  occurrenceId: Id<"occurrences">,
): Promise<number> {
  const rows = await ctx.db
    .query("registrations")
    .withIndex("by_occurrence_status", (q) =>
      q.eq("occurrenceId", occurrenceId).eq("status", "attended"),
    )
    .take(MAX_REGISTRATION_SCAN + 1);
  if (rows.length > MAX_REGISTRATION_SCAN) {
    throw new ConvexError(
      `Too many registrations to count attendance (max ${MAX_REGISTRATION_SCAN})`,
    );
  }
  return rows.length;
}

/** Arguments for `listRegistrationDocsByOrgStatus`. */
export interface ListRegistrationDocsByOrgStatusArgs {
  organizationId: Id<"organizations">;
  /**
   * Optional exact status filter; supplying it narrows `by_org_status` and
   * orders rows by creation time. Omitting it scans all statuses in index order
   * (status, then creation time).
   */
  status?: Doc<"registrations">["status"];
  /** Sort direction over the queried index range; defaults to ascending. */
  order?: "asc" | "desc";
  /** Requested row cap in `[1, MAX_REGISTRATION_SCAN]`; defaults to max. */
  limit?: number;
}

/**
 * Bounded raw registration doc scan for an organization through
 * `by_org_status`, with optional exact status filtering and index order
 * (ascending/descending). Returns at most `limit` rows plus `truncated: true`
 * when more rows exist past the cap. Admin/reporting callers should use this
 * instead of querying `registrations` directly and must honor `truncated`
 * (e.g. analytics `truncated` flag) or fail closed on overflow.
 */
export async function listRegistrationDocsByOrgStatus(
  ctx: DbCtx,
  args: ListRegistrationDocsByOrgStatusArgs,
): Promise<{ rows: Array<Doc<"registrations">>; truncated: boolean }> {
  const limit = resolveRegistrationScanLimit(args.limit);
  const order = resolveRegistrationOrder(args.order);
  const status = args.status;
  let raw: Array<Doc<"registrations">>;
  if (status !== undefined) {
    raw = await ctx.db
      .query("registrations")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", args.organizationId).eq("status", status),
      )
      .order(order)
      .take(limit + 1);
  } else {
    raw = await ctx.db
      .query("registrations")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", args.organizationId),
      )
      .order(order)
      .take(limit + 1);
  }
  const truncated = raw.length > limit;
  return { rows: truncated ? raw.slice(0, limit) : raw, truncated };
}

/** Arguments for `listRegistrationDocsByOccurrence`. */
export interface ListRegistrationDocsByOccurrenceArgs {
  occurrenceId: Id<"occurrences">;
  /**
   * Optional exact status filter; supplying it narrows `by_occurrence_status`
   * and orders rows by creation time. Omitting it scans all statuses in index
   * order (status, then creation time).
   */
  status?: Doc<"registrations">["status"];
  /** Sort direction over the queried index range; defaults to ascending. */
  order?: "asc" | "desc";
  /** Requested row cap in `[1, MAX_REGISTRATION_SCAN]`; defaults to max. */
  limit?: number;
}

/**
 * Bounded raw registration doc scan for one occurrence through
 * `by_occurrence_status`, with optional exact status filtering and index order.
 * Unlike `listRegistrationsForOccurrence` (viewer DTO with participant
 * joins/redaction) this returns raw docs for announcements, outbox workers,
 * notification fanout, and reporting. Returns `{ rows, truncated }` with the
 * same cap contract as `listRegistrationDocsByOrgStatus`; callers that must
 * fail closed (e.g. outbox/announcement recipient bounds) throw on `truncated`.
 */
export async function listRegistrationDocsByOccurrence(
  ctx: DbCtx,
  args: ListRegistrationDocsByOccurrenceArgs,
): Promise<{ rows: Array<Doc<"registrations">>; truncated: boolean }> {
  const limit = resolveRegistrationScanLimit(args.limit);
  const order = resolveRegistrationOrder(args.order);
  const status = args.status;
  let raw: Array<Doc<"registrations">>;
  if (status !== undefined) {
    raw = await ctx.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", args.occurrenceId).eq("status", status),
      )
      .order(order)
      .take(limit + 1);
  } else {
    raw = await ctx.db
      .query("registrations")
      .withIndex("by_occurrence_status", (q) =>
        q.eq("occurrenceId", args.occurrenceId),
      )
      .order(order)
      .take(limit + 1);
  }
  const truncated = raw.length > limit;
  return { rows: truncated ? raw.slice(0, limit) : raw, truncated };
}

/**
 * Bounded list of attended registration ids for an occurrence through
 * `by_occurrence_status` (`status: "attended"`), preserving index order.
 * Returns `{ registrationIds, truncated }` with `limit` in
 * `[1, MAX_REGISTRATION_SCAN]`.
 */
export async function listAttendedRegistrationIds(
  ctx: DbCtx,
  args: {
    occurrenceId: Id<"occurrences">;
    limit?: number;
  },
): Promise<{
  registrationIds: Array<Id<"registrations">>;
  truncated: boolean;
}> {
  const scan = await listRegistrationDocsByOccurrence(ctx, {
    occurrenceId: args.occurrenceId,
    status: "attended",
    limit: args.limit,
  });
  return {
    registrationIds: scan.rows.map((row) => row._id),
    truncated: scan.truncated,
  };
}

async function loadOccurrence(
  ctx: ReadCtx,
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
  ctx: ReadCtx,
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
 * Load a registration by id. Returns `null` when it does not exist. Cross-
 * domain callers (bookings lifecycle) should use this source helper instead
 * of reading the registrations table directly.
 */
export async function getRegistrationById(
  ctx: DbCtx,
  registrationId: Id<"registrations">,
): Promise<Doc<"registrations"> | null> {
  return await ctx.db.get("registrations", registrationId);
}

/**
 * Load a registration by id scoped to an organization. Throws
 * `Registration not found in this organization` when missing or belonging to
 * a different organization.
 */
export async function getRegistrationForOrganization(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    registrationId: Id<"registrations">;
  },
): Promise<Doc<"registrations">> {
  return await loadRegistration(ctx, args.registrationId, args.organizationId);
}

/**
 * Eligibility for holding a seat / being promoted from the waitlist: the
 * profile must exist, not be deleted/suspended, and have an active membership
 * in the occurrence's organization.
 */
async function isEligibleParticipant(
  ctx: WriteCtx,
  organizationId: Id<"organizations">,
  participantProfileId: Id<"userProfile">,
): Promise<boolean> {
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
 * helpers instead. Explicit `registrations.bookingId` ownership is checked
 * first, then the legacy occurrence/participant lookup fallback preserves
 * guards for rows written before bookingId was stored.
 */
async function assertNotBookingManaged(
  ctx: WriteCtx,
  registration: Doc<"registrations">,
): Promise<void> {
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
    ) {
      throw new ConvexError(managedMessage);
    }
  }
  const bookingsScan = await listBookingDocsByOccurrence(ctx, {
    occurrenceId: registration.occurrenceId,
    organizationId: registration.organizationId,
    limit: MAX_LINKED_BOOKINGS_SCAN,
  });
  if (bookingsScan.truncated) {
    // Fail closed: a linked booking may sit past the scan cap, so the
    // registration must be treated as potentially booking-managed instead
    // of silently allowing public mutation of a managed seat.
    throw new ConvexError(
      `Too many linked bookings to verify registration ownership (max ${MAX_LINKED_BOOKINGS_SCAN}); ${managedMessage}`,
    );
  }
  const linked = bookingsScan.rows.find(
    (booking) =>
      booking.participantProfileId === registration.participantProfileId &&
      booking.status !== "cancelled" &&
      booking.status !== "rejected" &&
      (booking.eventTypeId === undefined ||
        booking.eventTypeId === registration.eventTypeId),
  );
  if (linked) {
    throw new ConvexError(managedMessage);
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
  ctx: WriteCtx,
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
    let exhausted = false;
    // Promote in bounded batches: reaching one batch's scan cap while seats
    // remain must continue to the next batch (each processed row leaves the
    // waitlisted bucket, so FIFO `first()` advances) instead of silently
    // returning with eligible rows stranded behind >500 ineligible rows.
    // The absolute bound fails closed (rolling back this transaction) rather
    // than scanning unboundedly.
    while (seatCount < occurrence.capacity && !exhausted) {
      if (scanned >= MAX_PROMOTION_ABSOLUTE_SCAN) {
        const more = await ctx.db
          .query("registrations")
          .withIndex("by_occurrence_status", (q) =>
            q.eq("occurrenceId", occurrence._id).eq("status", "waitlisted"),
          )
          .order("asc")
          .first();
        if (more) {
          throw new ConvexError(
            `Too many waitlisted registrations to promote (max ${MAX_PROMOTION_ABSOLUTE_SCAN})`,
          );
        }
        break;
      }
      let batchScanned = 0;
      while (
        seatCount < occurrence.capacity &&
        batchScanned < MAX_PROMOTION_SCAN &&
        scanned < MAX_PROMOTION_ABSOLUTE_SCAN
      ) {
        const next = await ctx.db
          .query("registrations")
          .withIndex("by_occurrence_status", (q) =>
            q.eq("occurrenceId", occurrence._id).eq("status", "waitlisted"),
          )
          .order("asc")
          .first();
        if (!next) {
          exhausted = true;
          break;
        }
        scanned++;
        batchScanned++;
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
        await ctx.db.patch("registrations", next._id, {
          status: "registered",
        });
        promoted.push(next._id);
        seatCount++;
      }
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
  if (!isModerationVisible(eventType.moderationStatus)) {
    throw new ConvexError("Event type is not available");
  }
}

/**
 * Core registration creation shared by the public endpoint and the bookings
 * lifecycle (same transaction). Assumes occurrence/type checks (scheduled,
 * future, visibility) already passed where applicable. Accepts an optional
 * `bookingId` and stores it so ownership is explicit; legacy callers without
 * a bookingId keep the occurrence/participant booking-link fallback.
 */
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
    ...(args.bookingId !== undefined ? { bookingId: args.bookingId } : {}),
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
  ctx: WriteCtx,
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
  ctx: WriteCtx,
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

/**
 * List registrations for one occurrence/participant pair using the
 * `by_occurrence_participant` index. Bounded to 100 rows; throws
 * `Too many linked registrations for this occurrence participant` beyond
 * that bound (matches the bookings lifecycle seat-sync guard).
 */
export async function listRegistrationsForOccurrenceParticipant(
  ctx: DbCtx,
  args: {
    occurrenceId: Id<"occurrences">;
    participantProfileId: Id<"userProfile">;
  },
): Promise<Array<Doc<"registrations">>> {
  const rows = await ctx.db
    .query("registrations")
    .withIndex("by_occurrence_participant", (q) =>
      q
        .eq("occurrenceId", args.occurrenceId)
        .eq("participantProfileId", args.participantProfileId),
    )
    .take(MAX_OCCURRENCE_PARTICIPANT_REGS + 1);
  if (rows.length > MAX_OCCURRENCE_PARTICIPANT_REGS) {
    throw new ConvexError(
      "Too many linked registrations for this occurrence participant",
    );
  }
  return rows;
}

/**
 * List registration rows explicitly linked to a booking via
 * `registrations.bookingId` (bounded to 100 rows). Cross-domain callers
 * should prefer this helper over querying registrations directly.
 */
export async function listRegistrationsForBooking(
  ctx: DbCtx,
  bookingId: Id<"bookings">,
): Promise<Array<Doc<"registrations">>> {
  return await ctx.db
    .query("registrations")
    .withIndex("by_booking", (q) => q.eq("bookingId", bookingId))
    .take(MAX_OCCURRENCE_PARTICIPANT_REGS);
}

/**
 * Bookings lifecycle seat synchronization helper: releases or reserves the
 * registration seat for an event booking in the same transaction.
 *
 * `release` cancels the active linked registration unless it is already
 * checkedIn/attended/noShow. `reserve` no-ops without an occurrence or for
 * completed occurrences, rejects non-scheduled/past occurrences, approves an
 * existing pendingApproval registration, returns the existing active status,
 * or creates a registration linked via `bookingId` and approves it when the
 * event type uses approval mode. Looks up explicit `bookingId` rows first,
 * then falls back to the occurrence/participant lookup for legacy rows.
 * The fallback may only adopt/cancel rows with `bookingId === undefined`:
 * a row explicitly owned by a different booking is never cancelled on
 * release and never adopted/returned as this booking's seat on reserve
 * (reserve fails closed instead). Returns the resulting registration status
 * for reserve (or null for release/skipped completed occurrences).
 */
export async function syncOccurrenceSeat(
  ctx: WriteCtx,
  booking: Doc<"bookings">,
  mode: "release" | "reserve",
  actorProfileId: Id<"userProfile">,
): Promise<string | null> {
  const occurrenceId = booking.occurrenceId;
  if (!occurrenceId) return null;
  const explicitRows = await ctx.db
    .query("registrations")
    .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
    .take(MAX_OCCURRENCE_PARTICIPANT_REGS + 1);
  if (explicitRows.length > MAX_OCCURRENCE_PARTICIPANT_REGS) {
    throw new ConvexError("Too many linked registrations for this booking");
  }
  let active = explicitRows.find((r) => r.status !== "cancelled");
  let foreignActive: Doc<"registrations"> | undefined;
  if (!active) {
    const regs = await listRegistrationsForOccurrenceParticipant(ctx, {
      occurrenceId,
      participantProfileId: booking.participantProfileId,
    });
    // Legacy fallback: only unlinked rows may be adopted/cancelled here. A
    // row owned by another booking must never be treated as this booking's
    // seat (e.g. B1 reactivated after B2 took the seat must not cancel or
    // adopt B2's registration).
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
    ) {
      await cancelRegistrationRecord(ctx, {
        registration: active,
        actorProfileId,
      });
    }
    return null;
  }
  // reserve
  const occurrence = await ctx.db.get("occurrences", occurrenceId);
  if (!occurrence || occurrence.organizationId !== booking.organizationId) {
    throw new ConvexError("Linked occurrence not found");
  }
  // Historical completed occurrences no longer have a seat pool to reserve;
  // skip seat creation/approval instead of blocking booking workflows.
  if (occurrence.status === "completed") {
    return null;
  }
  if (occurrence.status !== "scheduled" || occurrence.startsAt <= Date.now()) {
    throw new ConvexError(
      "Linked occurrence is no longer scheduled in the future",
    );
  }
  if (
    foreignActive ||
    (active &&
      active.bookingId !== undefined &&
      active.bookingId !== booking._id)
  ) {
    // Fail closed: never patch, approve, or return another booking's
    // registration as this booking's seat.
    throw new ConvexError(
      "Participant already has an active registration for this occurrence owned by another booking",
    );
  }
  if (active) {
    if (active.bookingId === undefined) {
      await ctx.db.patch("registrations", active._id, {
        bookingId: booking._id,
      });
    }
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
  ) {
    throw new ConvexError("Linked event type not found");
  }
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
    if (!createdRegistration) {
      throw new ConvexError("Registration not found");
    }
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

/**
 * Public registration endpoint service: validates formResponses length, loads
 * the org-scoped occurrence/event type, enforces scheduled/future/active/
 * availability/moderation/private visibility gates, and creates the
 * registration record (seat/waitlist/approval capacity checked in the same
 * transaction).
 */
export async function registerForOccurrence(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    actorIsStaffTier: boolean;
    occurrenceId: Id<"occurrences">;
    formResponses?: string;
  },
): Promise<{ registrationId: Id<"registrations">; status: string }> {
  const formResponses =
    args.formResponses !== undefined
      ? normalizeBoundedText(
          args.formResponses,
          "formResponses",
          MODERATION_LIMITS.maxFormResponsesLength,
        )
      : undefined;
  const occurrence = await loadOccurrence(
    ctx,
    args.occurrenceId,
    args.organizationId,
  );
  if (occurrence.status !== "scheduled") {
    throw new ConvexError("Occurrence is not open for registration");
  }
  if (occurrence.startsAt <= Date.now()) {
    throw new ConvexError("Occurrence has already started");
  }
  const eventType = await ctx.db.get("eventTypes", occurrence.eventTypeId);
  if (!eventType || eventType.organizationId !== args.organizationId) {
    throw new ConvexError("Event type not found");
  }
  if (eventType.status !== "active") {
    throw new ConvexError("Event type is archived");
  }
  assertEventTypeAvailable(eventType);
  if (eventType.visibility === "private" && !args.actorIsStaffTier) {
    throw new ConvexError("Forbidden: this event is private");
  }

  return await createRegistrationRecord(ctx, {
    occurrence,
    eventType,
    participantProfileId: args.actorProfileId,
    formResponses,
    actorProfileId: args.actorProfileId,
  });
}

/**
 * Public cancellation endpoint service (authorization evaluated at endpoint):
 * rejects booking-managed registrations, cancels via the shared record helper,
 * and returns the first promoted waitlist registration id (or null).
 */
export async function cancelRegistration(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    registration: Doc<"registrations">;
    actorProfileId: Id<"userProfile">;
  },
): Promise<{ promotedRegistrationId: Id<"registrations"> | null }> {
  if (args.registration.organizationId !== args.organizationId) {
    throw new ConvexError("Registration not found in this organization");
  }
  await assertNotBookingManaged(ctx, args.registration);
  const { promoted } = await cancelRegistrationRecord(ctx, {
    registration: args.registration,
    actorProfileId: args.actorProfileId,
  });
  return { promotedRegistrationId: promoted[0] ?? null };
}

/**
 * Public approval endpoint service: rejects booking-managed rows, enforces
 * pendingApproval status, self-approval, scheduled/future occurrence, and
 * active event type guards, then approves through the shared record helper.
 */
export async function approveRegistration(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    registrationId: Id<"registrations">;
    actorProfileId: Id<"userProfile">;
  },
): Promise<{ status: "registered" | "waitlisted" }> {
  const registration = await loadRegistration(
    ctx,
    args.registrationId,
    args.organizationId,
  );
  await assertNotBookingManaged(ctx, registration);
  if (registration.status !== "pendingApproval") {
    throw new ConvexError(
      `Cannot approve a registration in status ${registration.status}`,
    );
  }
  if (registration.participantProfileId === args.actorProfileId) {
    throw new ConvexError("You cannot approve your own registration");
  }
  const occurrence = await loadOccurrence(
    ctx,
    registration.occurrenceId,
    args.organizationId,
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
  if (!eventType || eventType.organizationId !== args.organizationId) {
    throw new ConvexError("Event type not found in this organization");
  }
  if (eventType.status !== "active") {
    throw new ConvexError("Event type is archived");
  }
  return await approvePendingRegistrationRecord(
    ctx,
    registration,
    occurrence,
    args.actorProfileId,
  );
}

/**
 * Public rejection endpoint service: rejects booking-managed rows, requires
 * pendingApproval status, patches to cancelled, and writes the
 * `registration.rejected` audit row.
 */
export async function rejectRegistration(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    registrationId: Id<"registrations">;
    actorProfileId: Id<"userProfile">;
  },
): Promise<{ status: "cancelled" }> {
  const registration = await loadRegistration(
    ctx,
    args.registrationId,
    args.organizationId,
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
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "registration.rejected",
    targetType: "registration",
    targetId: registration._id,
  });
  return { status: "cancelled" as const };
}

/**
 * Public transfer endpoint service (authorization evaluated at endpoint):
 * validates occurrence/event type availability and private visibility,
 * rejects booking-managed rows and non-transferable statuses, validates the
 * target profile/membership/no-active-registration eligibility, rotates the
 * check-in code, clears formResponses, and audits `registration.transferred`.
 */
export async function transferRegistration(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    registration: Doc<"registrations">;
    actorProfileId: Id<"userProfile">;
    actorIsStaffTier: boolean;
    targetProfileId: Id<"userProfile">;
  },
): Promise<{ status: Doc<"registrations">["status"] }> {
  const { registration } = args;
  if (registration.organizationId !== args.organizationId) {
    throw new ConvexError("Registration not found in this organization");
  }
  if (args.targetProfileId === registration.participantProfileId) {
    throw new ConvexError("Target is already the participant");
  }
  const occurrence = await ctx.db.get("occurrences", registration.occurrenceId);
  if (!occurrence || occurrence.organizationId !== args.organizationId) {
    throw new ConvexError("Occurrence not found in this organization");
  }
  if (occurrence.status !== "scheduled") {
    throw new ConvexError("Occurrence is not open for transfer");
  }
  if (occurrence.startsAt <= Date.now()) {
    throw new ConvexError("Occurrence has already started");
  }
  const eventType = await ctx.db.get("eventTypes", occurrence.eventTypeId);
  if (!eventType || eventType.organizationId !== args.organizationId) {
    throw new ConvexError("Event type not found in this organization");
  }
  if (eventType.status !== "active") {
    throw new ConvexError("Event type is archived");
  }
  assertEventTypeAvailable(eventType);
  if (eventType.visibility === "private" && !args.actorIsStaffTier) {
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
  const target = await getProfileById(ctx, args.targetProfileId);
  if (!target) {
    throw ineligible;
  }
  if (target.accountDeletedAt !== undefined) {
    throw ineligible;
  }
  if (isProfileSuspendedProfile(target)) {
    throw ineligible;
  }
  const membership = await getMembership(
    ctx,
    args.organizationId,
    args.targetProfileId,
  );
  if (membership?.status !== "active") {
    throw ineligible;
  }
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
): Promise<void> {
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
    actorProfileId: args.actorProfileId,
    action: args.action,
    targetType: "registration",
    targetId: registration._id,
    details: args.details,
  });
}

async function transitionRegistration(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    registrationId: Id<"registrations">;
    actorProfileId: Id<"userProfile">;
    from: ReadonlyArray<string>;
    to: Doc<"registrations">["status"];
    action: string;
  },
): Promise<void> {
  const registration = await loadRegistration(
    ctx,
    args.registrationId,
    args.organizationId,
  );
  await transitionLoadedRegistration(ctx, {
    organizationId: args.organizationId,
    registration,
    actorProfileId: args.actorProfileId,
    from: args.from,
    to: args.to,
    action: args.action,
  });
}

/**
 * Staff check-in-by-code service: validates/trims the code, finds exactly one
 * org-scoped registration via `by_org_code`, rejects missing/ambiguous codes,
 * and transitions registered/confirmed registrations to checkedIn.
 */
export async function checkInByCode(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    code: string;
  },
): Promise<{
  registrationId: Id<"registrations">;
  occurrenceId: Id<"occurrences">;
}> {
  const code = args.code.trim();
  if (!code) {
    throw new ConvexError("Check-in code is required");
  }
  // `by_org_code` is a unique-code contract: take(2) looks ahead for duplicate
  // matches so the original ambiguous-code error is preserved.
  const matches = await ctx.db
    .query("registrations")
    .withIndex("by_org_code", (q) =>
      q.eq("organizationId", args.organizationId).eq("checkInCode", code),
    )
    .take(2);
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

/** Staff service: transition a registration from registered to confirmed. */
export async function confirmRegistration(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    registrationId: Id<"registrations">;
    actorProfileId: Id<"userProfile">;
  },
): Promise<void> {
  await transitionRegistration(ctx, {
    organizationId: args.organizationId,
    registrationId: args.registrationId,
    actorProfileId: args.actorProfileId,
    from: ["registered"],
    to: "confirmed",
    action: "registration.confirmed",
  });
}

/** Staff service: transition a registered/confirmed registration to checkedIn. */
export async function checkInRegistration(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    registrationId: Id<"registrations">;
    actorProfileId: Id<"userProfile">;
  },
): Promise<void> {
  await transitionRegistration(ctx, {
    organizationId: args.organizationId,
    registrationId: args.registrationId,
    actorProfileId: args.actorProfileId,
    from: ["registered", "confirmed"],
    to: "checkedIn",
    action: "registration.checkedIn",
  });
}

/** Staff service: transition a checkedIn registration to attended. */
export async function markAttendedRegistration(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    registrationId: Id<"registrations">;
    actorProfileId: Id<"userProfile">;
  },
): Promise<void> {
  await transitionRegistration(ctx, {
    organizationId: args.organizationId,
    registrationId: args.registrationId,
    actorProfileId: args.actorProfileId,
    from: ["checkedIn"],
    to: "attended",
    action: "registration.attended",
  });
}

/**
 * Staff service: transition a registered/confirmed registration to noShow and
 * re-run waitlist promotion for the occurrence.
 */
export async function markNoShowRegistration(
  ctx: WriteCtx,
  args: {
    organizationId: Id<"organizations">;
    registrationId: Id<"registrations">;
    actorProfileId: Id<"userProfile">;
  },
): Promise<void> {
  await transitionRegistration(ctx, {
    organizationId: args.organizationId,
    registrationId: args.registrationId,
    actorProfileId: args.actorProfileId,
    from: ["registered", "confirmed"],
    to: "noShow",
    action: "registration.noShow",
  });
}

/** Allowlisted registration row DTO for occurrence listings. */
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

/** Allowlisted participant registration DTO for `getMyRegistrations`. */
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

function compareRegistrationsAsc(
  a: { _creationTime: number; _id: string },
  b: { _creationTime: number; _id: string },
): number {
  return a._creationTime - b._creationTime || a._id.localeCompare(b._id);
}

function compareRegistrationsDesc(
  a: { _creationTime: number; _id: string },
  b: { _creationTime: number; _id: string },
): number {
  return b._creationTime - a._creationTime || b._id.localeCompare(a._id);
}

function buildOccurrenceRegistrationDto(
  registration: Doc<"registrations">,
  participant: Doc<"userProfile"> | null,
  viewerIsStaff: boolean,
): OccurrenceRegistrationDto {
  return {
    _id: registration._id,
    _creationTime: registration._creationTime,
    organizationId: registration.organizationId,
    occurrenceId: registration.occurrenceId,
    eventTypeId: registration.eventTypeId,
    participantProfileId: registration.participantProfileId,
    status: registration.status,
    participantName: participant?.name ?? "Unknown",
    participantEmail: viewerIsStaff ? (participant?.email ?? null) : null,
  };
}

function buildMyRegistrationDto(
  registration: Doc<"registrations">,
  occurrence: Doc<"occurrences">,
  eventTypeName: string,
): MyRegistrationDto {
  return {
    _id: registration._id,
    _creationTime: registration._creationTime,
    organizationId: registration.organizationId,
    occurrenceId: registration.occurrenceId,
    eventTypeId: registration.eventTypeId,
    participantProfileId: registration.participantProfileId,
    status: registration.status,
    occurrenceStartsAt: occurrence.startsAt,
    occurrenceStatus: occurrence.status,
    eventTypeName,
  };
}

/**
 * List registrations for an occurrence as seen by a viewer, projected field-
 * by-field to a strict allowlist DTO (no raw document spread). Staff-tier
 * viewers see every row plus participant emails; non-staff viewers see only
 * their own rows and never emails. Participant display names fall back to
 * `Unknown`. Internal fields (form responses, check-in codes, booking/task
 * pointers) are never exposed. Bounded to `MAX_LIST_SCAN` rows through
 * `by_occurrence_status` and fails closed when an occurrence exceeds the cap.
 */
export async function listRegistrationsForOccurrence(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    occurrenceId: Id<"occurrences">;
    viewerProfileId: Id<"userProfile">;
    viewerIsStaff: boolean;
  },
): Promise<Array<OccurrenceRegistrationDto>> {
  const occurrence = await loadOccurrence(
    ctx,
    args.occurrenceId,
    args.organizationId,
  );
  const rows = await ctx.db
    .query("registrations")
    .withIndex("by_occurrence_status", (q) =>
      q.eq("occurrenceId", occurrence._id),
    )
    .take(MAX_LIST_SCAN + 1);
  if (rows.length > MAX_LIST_SCAN) {
    throw new ConvexError(
      `Too many registrations for this occurrence (max ${MAX_LIST_SCAN})`,
    );
  }
  const visible = (
    args.viewerIsStaff
      ? rows
      : rows.filter((r) => r.participantProfileId === args.viewerProfileId)
  ).sort(compareRegistrationsAsc);
  const out: Array<OccurrenceRegistrationDto> = [];
  for (const registration of visible) {
    const participant = await getProfileById(
      ctx,
      registration.participantProfileId,
    );
    out.push(
      buildOccurrenceRegistrationDto(
        registration,
        participant,
        args.viewerIsStaff,
      ),
    );
  }
  return out;
}

/**
 * List a participant's own organization-scoped registrations newest-first as
 * strict allowlist DTOs, joined with occurrence start/status and event type
 * name, skipping rows whose occurrence is missing or belongs to another
 * organization. Internal fields (form responses, check-in codes, booking
 * pointers) are never exposed. Bounded to `MAX_LIST_SCAN` participant rows
 * through `by_participant` and fails closed when the participant exceeds the
 * cap (before org filtering).
 */
export async function getMyRegistrations(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    participantProfileId: Id<"userProfile">;
  },
): Promise<Array<MyRegistrationDto>> {
  const allRows = await ctx.db
    .query("registrations")
    .withIndex("by_participant", (q) =>
      q.eq("participantProfileId", args.participantProfileId),
    )
    .order("desc")
    .take(MAX_LIST_SCAN + 1);
  if (allRows.length > MAX_LIST_SCAN) {
    throw new ConvexError(
      `Too many registrations for this participant (max ${MAX_LIST_SCAN})`,
    );
  }
  const rows = allRows
    .filter((r) => r.organizationId === args.organizationId)
    .sort(compareRegistrationsDesc);
  const out: Array<MyRegistrationDto> = [];
  for (const registration of rows) {
    const occurrence = await ctx.db.get(
      "occurrences",
      registration.occurrenceId,
    );
    if (!occurrence || occurrence.organizationId !== args.organizationId) {
      continue;
    }
    const eventType = await ctx.db.get("eventTypes", occurrence.eventTypeId);
    out.push(
      buildMyRegistrationDto(
        registration,
        occurrence,
        eventType?.name ?? "Unknown event",
      ),
    );
  }
  return out;
}

/** Alias for `getMyRegistrations` as a participant list helper. */
export const listMyRegistrations = getMyRegistrations;

const ATTENDEE_CSV_COLUMNS = [
  "registrationId",
  "participantName",
  "participantEmail",
  "status",
  "checkInCode",
  "registrationCreatedAt",
];

/**
 * Staff CSV export for an occurrence: loads all registrations, sorts by
 * creation time then id, resolves participant names/emails, emits blank
 * check-in codes for legacy rows missing one, and applies formula-safe CSV
 * escaping via `toCsv`. Throws when the occurrence is not in the organization.
 */
export async function exportOccurrenceCsv(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    occurrenceId: Id<"occurrences">;
  },
): Promise<{ filename: string; csv: string }> {
  const occurrence = await loadOccurrence(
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
    const profile = await getProfileById(ctx, r.participantProfileId);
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
}
