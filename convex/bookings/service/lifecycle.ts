// Bookings lifecycle domain service: transition engine for every booking
import { ConvexError } from "convex/values";
import type { QuantifiedWindow } from "../../../shared/availability";
import {
  buildWorkflow,
  evaluateTransition,
  type WorkflowDefinition,
} from "../../../shared/workflowEngine";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import {
  applyStockDelta,
  getMaterialById,
  listStockMovementDocsByMaterial,
} from "../../catalog/service";
import {
  getOccurrenceById,
  listRegistrationsForOccurrenceParticipant,
  syncOccurrenceSeat,
} from "../../events/service";
import {
  type Actor,
  actorEffectiveOrgRole,
  orgActorKindForRole,
} from "../../lib/authz";
import { writeBookingAudit } from "./bookingAudit";
import { listBookingLineDocsByBooking } from "./lines";
import { sumRecordedPaymentsByBooking } from "./paymentMath";
import {
  assertNoOverlappingServiceJobLines,
  assertResourceCapacityFits,
  loadAvailableResource,
  loadResourceOccupancy,
} from "./resourceCapacity";

const ARCHIVE_TERMINAL_STATUSES = new Set(["cancelled", "rejected", "claimed"]);
const ARCHIVAL_DELAY_MS = 24 * 60 * 60 * 1000;
export type BookingKind = Doc<"bookings">["kind"];
export type BookingStatus = Doc<"bookings">["status"];
export type BookingActorKind =
  "owner" | "admin" | "staff" | "participant" | "system";
const STAFF_ACTORS = ["staff", "admin", "owner"] as const;
const STAFF_PARTICIPANT_ACTORS = [...STAFF_ACTORS, "participant"];
type TransitionRule = {
  to: string;
  actors: ReadonlyArray<string>;
  guard?: string;
};
function staffRule(to: string, guard?: string): TransitionRule {
  return { to, actors: STAFF_ACTORS, ...(guard ? { guard } : {}) };
}
function participantRule(to: string): TransitionRule {
  return { to, actors: STAFF_PARTICIPANT_ACTORS };
}
function systemRule(to: string): TransitionRule {
  return { to, actors: ["system"] };
}
const ALL_STATES = [
  "pending",
  "approved",
  "rejected",
  "completed",
  "cancelled",
  "paid",
  "claimed",
] as const;
export const SERVICE_JOB_WORKFLOW: WorkflowDefinition = buildWorkflow({
  id: "service-job",
  states: [...ALL_STATES],
  initial: "pending",
  transitions: {
    pending: ["approved", "rejected", "cancelled"],
    approved: ["pending", "completed", "cancelled"],
    rejected: ["pending"],
    completed: ["approved", "paid"],
    cancelled: ["pending"],
    paid: ["completed", "claimed"],
    claimed: ["paid"],
  },
  paymentStates: ["completed", "paid", "claimed"],
  transitionRules: {
    pending: [
      staffRule("approved", "makerAssigned"),
      staffRule("rejected"),
      participantRule("cancelled"),
    ],
    approved: [
      staffRule("pending"),
      staffRule("completed"),
      participantRule("cancelled"),
    ],
    completed: [staffRule("approved"), systemRule("paid")],
    paid: [staffRule("completed"), participantRule("claimed")],
    claimed: [staffRule("paid")],
    rejected: [staffRule("pending")],
    cancelled: [staffRule("pending")],
  },
  effects: {
    "pending->approved": ["stock.allocated", "notify-participant"],
    "pending->cancelled": [
      "seat.released",
      "stock.released",
      "notify-participant",
    ],
    "approved->cancelled": [
      "seat.released",
      "stock.released",
      "notify-participant",
    ],
    "pending->rejected": ["seat.released", "notify-participant"],
  },
  compensations: {
    cancelled: ["release-resources", "release-stock"],
    rejected: ["release-resources"],
  },
});
export const EVENT_WORKFLOW: WorkflowDefinition = buildWorkflow({
  id: "event-booking",
  states: [...ALL_STATES],
  initial: "pending",
  transitions: {
    pending: ["approved", "rejected", "cancelled"],
    approved: ["pending", "completed", "paid", "cancelled"],
    rejected: ["pending"],
    completed: ["approved", "paid"],
    cancelled: ["pending"],
    paid: ["approved", "completed"],
    claimed: [],
  },
  paymentStates: ["approved", "paid", "completed"],
  transitionRules: {
    pending: [
      staffRule("approved"),
      staffRule("rejected"),
      participantRule("cancelled"),
    ],
    approved: [
      staffRule("pending"),
      staffRule("completed"),
      systemRule("paid"),
      participantRule("cancelled"),
    ],
    completed: [staffRule("approved"), systemRule("paid")],
    paid: [staffRule("approved"), staffRule("completed")],
    rejected: [staffRule("pending")],
    cancelled: [staffRule("pending")],
  },
  effects: {
    "pending->approved": ["notify-participant"],
    "pending->cancelled": ["seat.released", "notify-participant"],
    "approved->cancelled": ["seat.released", "notify-participant"],
  },
  compensations: {
    cancelled: ["release-resources", "release-stock"],
    rejected: ["release-resources"],
  },
});
export const RESOURCE_BOOKING_WORKFLOW: WorkflowDefinition = buildWorkflow({
  id: "resource-booking",
  states: ["pending", "approved", "rejected", "completed", "cancelled", "paid"],
  initial: "pending",
  transitions: {
    pending: ["approved", "rejected", "cancelled"],
    approved: ["completed", "cancelled", "paid"],
    rejected: ["pending"],
    completed: ["approved", "paid"],
    cancelled: ["pending"],
    paid: ["approved", "completed"],
  },
  paymentStates: ["approved", "paid"],
  transitionRules: {
    pending: [
      staffRule("approved"),
      staffRule("rejected"),
      participantRule("cancelled"),
    ],
    approved: [
      staffRule("completed"),
      participantRule("cancelled"),
      systemRule("paid"),
    ],
    completed: [staffRule("approved"), systemRule("paid")],
    paid: [staffRule("approved"), staffRule("completed")],
    rejected: [staffRule("pending")],
    cancelled: [staffRule("pending")],
  },
  effects: { "pending->approved": ["notify-participant"] },
  compensations: {
    cancelled: ["release-resources"],
    rejected: ["release-resources"],
  },
});
export const BOOKING_WORKFLOWS: Record<BookingKind, WorkflowDefinition> = {
  service_job: SERVICE_JOB_WORKFLOW,
  event: EVENT_WORKFLOW,
  resource_booking: RESOURCE_BOOKING_WORKFLOW,
};
export function getBookingWorkflow(kind: BookingKind): WorkflowDefinition {
  return BOOKING_WORKFLOWS[kind];
}
function fail(message: string): never {
  throw new ConvexError(message);
}
export function actorKindFor(
  actor: Pick<Actor, "profile" | "orgRole"> &
    Partial<Pick<Actor, "effectiveOrgRole" | "membership">>,
  booking: Pick<Doc<"bookings">, "participantProfileId">,
): BookingActorKind {
  // Least privilege: self-participants are never staff even with staff roles.
  if (booking.participantProfileId === actor.profile._id) return "participant";
  return orgActorKindForRole(actorEffectiveOrgRole(actor));
}
async function totalPaidCents(
  ctx: Pick<MutationCtx, "db">,
  booking: Doc<"bookings">,
): Promise<number> {
  return await sumRecordedPaymentsByBooking(ctx, {
    bookingId: booking._id,
    organizationId: booking.organizationId,
  });
}
const MAX_STOCK_REFERENCE_MOVEMENTS = 2000;
const MAX_LIFE_CYCLE_LINES = 1000;
const MAX_LIFE_CYCLE_LINE_MATERIALS = 1000;
export async function stockReference(
  ctx: Pick<MutationCtx, "db">,
  materialId: Id<"catalogMaterials">,
  base: string,
): Promise<string> {
  // Unique per allocation cycle: suffix with prior movements using this base.
  let prior: Array<Doc<"stockMovements">>;
  try {
    prior = await listStockMovementDocsByMaterial(ctx, { materialId });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("Too many stock movements to list for material")) {
      fail("Too many stock movements to allocate a booking stock reference");
    }
    throw error;
  }
  if (prior.length > MAX_STOCK_REFERENCE_MOVEMENTS) {
    fail("Too many stock movements to allocate a booking stock reference");
  }
  const count = prior.filter((m) => m.referenceId?.startsWith(base)).length;
  return `${base}:${count}`;
}
async function loadLifecycleLines(
  ctx: Pick<MutationCtx, "db">,
  bookingId: Id<"bookings">,
): Promise<Array<Doc<"bookingLines">>> {
  const lines = await ctx.db
    .query("bookingLines")
    .withIndex("by_booking", (q) => q.eq("bookingId", bookingId))
    .take(MAX_LIFE_CYCLE_LINES + 1);
  if (lines.length > MAX_LIFE_CYCLE_LINES) {
    fail("Too many booking lines for lifecycle stock sync");
  }
  return lines;
}
async function loadLineMaterials(
  ctx: Pick<MutationCtx, "db">,
  lineId: Id<"bookingLines">,
): Promise<Array<Doc<"bookingMaterials">>> {
  const mats = await ctx.db
    .query("bookingMaterials")
    .withIndex("by_line", (q) => q.eq("bookingLineId", lineId))
    .take(MAX_LIFE_CYCLE_LINE_MATERIALS + 1);
  if (mats.length > MAX_LIFE_CYCLE_LINE_MATERIALS) {
    fail("Too many booking line materials for lifecycle stock sync");
  }
  return mats;
}
async function adjustBookingStock(
  ctx: Pick<MutationCtx, "db">,
  booking: Doc<"bookings">,
  actorProfileId: Id<"userProfile">,
  mode: "allocate" | "release",
): Promise<void> {
  const lines = await loadLifecycleLines(ctx, booking._id);
  for (const line of lines) {
    const mats = await loadLineMaterials(ctx, line._id);
    for (const bm of mats) {
      if (bm.quantityMilli <= 0) continue;
      const material = await getMaterialById(ctx, {
        organizationId: booking.organizationId,
        materialId: bm.materialId,
      });
      if (!material) {
        if (mode === "allocate") fail("Booking material not found (deleted)");
        continue;
      }
      const finalRef = await stockReference(
        ctx,
        bm.materialId,
        `booking:${booking._id}:material:${bm.materialId}`,
      );
      const releasing = mode === "release";
      await applyStockDelta(ctx, {
        material,
        deltaMilli: releasing ? bm.quantityMilli : -bm.quantityMilli,
        reason: releasing ? "restore" : "usage",
        actorProfileId,
        referenceId: `${finalRef}:${mode}`,
      });
    }
  }
}
interface ReactivationCapacityState {
  ctx: Pick<MutationCtx, "db">;
  booking: Doc<"bookings">;
  activeOccurrence: Doc<"occurrences"> | null;
  ownLineIds: ReadonlySet<Id<"bookingLines">>;
  occurrenceCreditUsed: Set<Id<"catalogResources">>;
  reactivatedByResource: Map<Id<"catalogResources">, QuantifiedWindow[]>;
}
async function validateReactivatedLineCapacity(
  state: ReactivationCapacityState,
  line: Doc<"bookingLines">,
  resourceId: Id<"catalogResources">,
): Promise<void> {
  const { ctx, booking, activeOccurrence } = state;
  const resource = await loadAvailableResource(ctx, {
    organizationId: booking.organizationId,
    resourceId,
  });
  const ownedOccurrence =
    activeOccurrence?.resourceIds.includes(resource._id) &&
    line.startsAt === activeOccurrence.startsAt &&
    line.endsAt === activeOccurrence.endsAt
      ? activeOccurrence
      : null;
  const occurrenceOwnsResource = ownedOccurrence !== null;
  const credit =
    occurrenceOwnsResource && !state.occurrenceCreditUsed.has(resource._id)
      ? 1
      : 0;
  if (credit > 0) state.occurrenceCreditUsed.add(resource._id);
  const unitsToValidate = Math.max(0, line.quantity - credit);
  if (!occurrenceOwnsResource || unitsToValidate > 0) {
    const occupancy = await loadResourceOccupancy(ctx, {
      organizationId: booking.organizationId,
      resourceId: resource._id,
      windowStart: line.startsAt,
      windowEnd: line.endsAt,
      excludeLineIds: state.ownLineIds,
      ownedOccurrence:
        ownedOccurrence !== null
          ? {
              _id: ownedOccurrence._id,
              startsAt: ownedOccurrence.startsAt,
              endsAt: ownedOccurrence.endsAt,
            }
          : null,
    });
    assertResourceCapacityFits(
      resource,
      [
        ...occupancy.lines,
        ...(state.reactivatedByResource.get(resource._id) ?? []),
        ...occupancy.occurrences,
      ],
      line.startsAt,
      line.endsAt,
      unitsToValidate,
    );
  }
  const windows = state.reactivatedByResource.get(resource._id) ?? [];
  windows.push({
    startTime: line.startsAt,
    endTime: line.endsAt,
    quantity: unitsToValidate,
  });
  state.reactivatedByResource.set(resource._id, windows);
}
function isServiceJobTimeLine(
  booking: Doc<"bookings">,
  line: Doc<"bookingLines">,
): boolean {
  return (
    booking.kind === "service_job" &&
    booking.eventTypeId !== undefined &&
    (line.kind === "time" ||
      (line.kind === undefined &&
        (line.unitName !== "unit" || line.rateCents > 0)))
  );
}
async function assertReactivationCapacity(
  ctx: Pick<MutationCtx, "db">,
  booking: Doc<"bookings">,
): Promise<void> {
  const linesScan = await listBookingLineDocsByBooking(ctx, {
    bookingId: booking._id,
    organizationId: booking.organizationId,
  });
  if (linesScan.truncated) {
    fail("Too many booking lines to reactivate booking");
  }
  const scheduledOccurrence = booking.occurrenceId
    ? await getOccurrenceById(ctx, {
        organizationId: booking.organizationId,
        occurrenceId: booking.occurrenceId,
      })
    : null;
  const state: ReactivationCapacityState = {
    ctx,
    booking,
    activeOccurrence:
      scheduledOccurrence?.status === "scheduled" ? scheduledOccurrence : null,
    ownLineIds: new Set(linesScan.rows.map((line) => line._id)),
    occurrenceCreditUsed: new Set(),
    reactivatedByResource: new Map(),
  };
  for (const line of linesScan.rows) {
    if (line.resourceId !== undefined) {
      await validateReactivatedLineCapacity(state, line, line.resourceId);
    }
    if (
      isServiceJobTimeLine(booking, line) &&
      booking.eventTypeId !== undefined
    ) {
      await assertNoOverlappingServiceJobLines(ctx, {
        organizationId: booking.organizationId,
        eventTypeId: booking.eventTypeId,
        startTime: line.startsAt,
        endTime: line.endsAt,
        excludeBookingId: booking._id,
      });
    }
  }
}
export interface TransitionBookingArgs {
  booking: Doc<"bookings">;
  to: BookingStatus;
  actorKind: BookingActorKind;
  actorProfileId: Id<"userProfile">;
  actorIsOrgAdmin?: boolean;
  knownTotalPaidCents?: number;
}
export interface TransitionBookingResult {
  from: BookingStatus;
  to: BookingStatus;
  changed: boolean;
  registrationStatus: string | null;
}
function assertTransitionAllowed(
  booking: Doc<"bookings">,
  args: TransitionBookingArgs,
  to: BookingStatus,
): void {
  const def = BOOKING_WORKFLOWS[booking.kind];
  if (
    to === "approved" &&
    args.actorProfileId === booking.participantProfileId
  ) {
    fail("Forbidden: participants cannot approve their own booking");
  }
  const assignedStaffExists =
    !!booking.assignedStaffProfileId &&
    booking.assignedStaffProfileId !== booking.participantProfileId;
  const actorIsAssignee =
    !!booking.assignedStaffProfileId &&
    args.actorProfileId === booking.assignedStaffProfileId;
  const actorIsOrgAdmin =
    args.actorIsOrgAdmin === true ||
    args.actorKind === "owner" ||
    args.actorKind === "admin";
  const evaluation = evaluateTransition(def, {
    from: booking.status,
    to,
    actor: args.actorKind,
    guards: {
      makerAssigned:
        assignedStaffExists && (actorIsAssignee || actorIsOrgAdmin),
    },
  });
  if (!evaluation.allowed) {
    fail(
      `Invalid transition ${booking.status} -> ${to}: ${evaluation.reasons.join(",")}`,
    );
  }
}
async function assertPaidTransitionCoverage(
  ctx: Pick<MutationCtx, "db">,
  booking: Doc<"bookings">,
  args: TransitionBookingArgs,
  to: BookingStatus,
): Promise<void> {
  if (to !== "paid" || booking.totalCents <= 0) return;
  const paid = args.knownTotalPaidCents ?? (await totalPaidCents(ctx, booking));
  if (paid < booking.totalCents) fail("Booking is not fully paid");
}
async function applyTransitionStock(
  ctx: Pick<MutationCtx, "db">,
  booking: Doc<"bookings">,
  actorProfileId: Id<"userProfile">,
  args: { allocating: boolean; releasing: boolean },
): Promise<boolean> {
  let stockAllocated = booking.stockAllocated;
  if (args.allocating && !stockAllocated) {
    await adjustBookingStock(ctx, booking, actorProfileId, "allocate");
    stockAllocated = true;
  } else if (args.releasing && stockAllocated) {
    await adjustBookingStock(ctx, booking, actorProfileId, "release");
    stockAllocated = false;
  }
  return stockAllocated;
}
async function syncTransitionOccurrenceSeat(
  ctx: Pick<MutationCtx, "db">,
  booking: Doc<"bookings">,
  actorProfileId: Id<"userProfile">,
  args: { approving: boolean; allocating: boolean; releasing: boolean },
): Promise<string | null> {
  if (!booking.occurrenceId) return null;
  if (args.releasing) {
    await syncOccurrenceSeat(ctx, booking, "release", actorProfileId);
    return null;
  }
  if (args.allocating || (args.approving && booking.kind === "event")) {
    return await syncOccurrenceSeat(ctx, booking, "reserve", actorProfileId);
  }
  return null;
}
const HELD_SEAT_STATUSES: ReadonlySet<string> = new Set([
  "registered",
  "confirmed",
  "checkedIn",
  "attended",
]);
const SEAT_CHECKED_TRANSITIONS: ReadonlySet<BookingStatus> = new Set([
  "approved",
  "paid",
  "completed",
  "claimed",
]);
async function resolveTransitionOccurrenceSeat(
  ctx: Pick<MutationCtx, "db">,
  booking: Doc<"bookings">,
  to: BookingStatus,
  currentStatus: string | null,
): Promise<string | null> {
  if (!booking.occurrenceId || !SEAT_CHECKED_TRANSITIONS.has(to)) {
    return currentStatus;
  }
  const occurrence = await getOccurrenceById(ctx, {
    organizationId: booking.organizationId,
    occurrenceId: booking.occurrenceId,
  });
  // Completed occurrences are historical: non-attending registrations must
  // not deadlock terminal or payment transitions.
  if (occurrence?.status === "completed") return null;
  const regs = await listRegistrationsForOccurrenceParticipant(ctx, {
    occurrenceId: booking.occurrenceId,
    participantProfileId: booking.participantProfileId,
  });
  const seat = regs.find(
    (registration) =>
      registration.status !== "cancelled" &&
      (registration.bookingId === undefined ||
        registration.bookingId === booking._id),
  );
  if (!seat || !HELD_SEAT_STATUSES.has(seat.status)) {
    fail(
      "Booking does not hold a seat for its occurrence (waitlisted or no registration)",
    );
  }
  return seat.status;
}
async function commitBookingTransition(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  booking: Doc<"bookings">,
  args: {
    from: BookingStatus;
    to: BookingStatus;
    stockAllocated: boolean;
    actorProfileId: Id<"userProfile">;
  },
): Promise<void> {
  const { from, to } = args;
  // Entering completed from non-paid consumes stock; paid reversals never do.
  const finalStockAllocated = to === "completed" ? false : args.stockAllocated;
  const consumesStock = to === "completed" && from !== "paid";
  const entersTerminal = ARCHIVE_TERMINAL_STATUSES.has(to);
  const leavesTerminal = ARCHIVE_TERMINAL_STATUSES.has(from) && !entersTerminal;
  await ctx.db.patch("bookings", booking._id, {
    status: to,
    stockAllocated: finalStockAllocated,
    ...(consumesStock ? { stockConsumed: true } : {}),
    ...(entersTerminal
      ? { archivalDeadline: Date.now() + ARCHIVAL_DELAY_MS }
      : leavesTerminal
        ? { archivalDeadline: undefined }
        : {}),
  });
  const auditId = await writeBookingAudit(
    ctx,
    booking.organizationId,
    args.actorProfileId,
    "booking.statusChanged",
    "booking",
    booking._id,
    `${from}->${to}`,
  );
  const token = String(auditId);
  await ctx.scheduler.runAfter(
    0,
    internal.bookings.effects.onBookingStatusChanged,
    {
      bookingId: booking._id,
      from,
      to,
      kind: booking.kind,
      token,
    },
  );
  if (to === "cancelled") {
    await ctx.scheduler.runAfter(
      0,
      internal.bookings.effects.onBookingCancelled,
      {
        bookingId: booking._id,
        from,
        token: `${token}:cancelled`,
      },
    );
  }
}
async function maybeAutoAdvancePrepaid(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  booking: Doc<"bookings">,
  args: {
    def: WorkflowDefinition;
    from: BookingStatus;
    to: BookingStatus;
    actorProfileId: Id<"userProfile">;
    registrationStatus: string | null;
  },
): Promise<TransitionBookingResult | null> {
  if (args.to === "paid" || booking.totalCents <= 0) return null;
  const freshBooking = await ctx.db.get("bookings", booking._id);
  if (!freshBooking || freshBooking.totalCents <= 0) return null;
  const paid = await totalPaidCents(ctx, freshBooking);
  if (paid < freshBooking.totalCents) return null;
  const paidEvaluation = evaluateTransition(args.def, {
    from: freshBooking.status,
    to: "paid",
    actor: "system",
  });
  if (!paidEvaluation.allowed) return null;
  const paidResult = await transitionBooking(ctx, {
    booking: freshBooking,
    to: "paid",
    actorKind: "system",
    actorProfileId: args.actorProfileId,
    knownTotalPaidCents: paid,
  });
  return {
    from: args.from,
    to: paidResult.to,
    changed: true,
    registrationStatus: paidResult.registrationStatus,
  };
}
export async function transitionBooking(
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  args: TransitionBookingArgs,
): Promise<TransitionBookingResult> {
  const { booking, to } = args;
  const from = booking.status;
  if (from === to) {
    return { from, to, changed: false, registrationStatus: null };
  }
  const def = BOOKING_WORKFLOWS[booking.kind];
  assertTransitionAllowed(booking, args, to);
  await assertPaidTransitionCoverage(ctx, booking, args, to);
  if (from === "cancelled" || from === "rejected") {
    await assertReactivationCapacity(ctx, booking);
  }
  // Stock allocates at APPROVAL for service jobs only; seats release for all.
  const approving = from === "pending" && to === "approved";
  const allocating =
    booking.kind === "service_job" && approving && !booking.stockConsumed;
  const releasing = to === "cancelled" || to === "rejected";
  const stockAllocated = await applyTransitionStock(
    ctx,
    booking,
    args.actorProfileId,
    { allocating, releasing },
  );
  const reservedStatus = await syncTransitionOccurrenceSeat(
    ctx,
    booking,
    args.actorProfileId,
    { approving, allocating, releasing },
  );
  const registrationStatus = await resolveTransitionOccurrenceSeat(
    ctx,
    booking,
    to,
    reservedStatus,
  );
  await commitBookingTransition(ctx, booking, {
    from,
    to,
    stockAllocated,
    actorProfileId: args.actorProfileId,
  });
  const autoAdvance = await maybeAutoAdvancePrepaid(ctx, booking, {
    def,
    from,
    to,
    actorProfileId: args.actorProfileId,
    registrationStatus,
  });
  if (autoAdvance) return autoAdvance;
  return { from, to, changed: true, registrationStatus };
}
