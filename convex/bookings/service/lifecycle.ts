// Bookings lifecycle domain service: owns the transition engine for every
// booking status change (declarative workflows per booking kind, guard/actor
// evaluation, payment-coverage checks, stock allocation/release/consumption,
// occurrence seat sync, archive deadlines, outbox events, and audit). The
// compatible ../lifecycle.ts module re-exports this API for existing
// callers/tests.
//
// Cross-domain catalog material/stock reads and writes route through the
// catalog service API; occurrence and registration access goes through the
// events service barrel.
import { ConvexError } from "convex/values";
import {
  canFitQuantity,
  type QuantifiedWindow,
} from "../../../shared/availability";
import { MAX_WINDOW_DURATION_MS, MS_PER_DAY } from "../../../shared/primitives";
import {
  buildWorkflow,
  evaluateTransition,
  type WorkflowDefinition,
} from "../../../shared/workflowEngine";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import {
  applyStockDelta,
  getMaterialById,
  getResourceById,
  listStockMovementDocsByMaterial,
} from "../../catalog/service";
import {
  getOccurrenceById,
  listOccurrenceDocsByOrgWindow,
  listRegistrationsForOccurrenceParticipant,
  syncOccurrenceSeat,
} from "../../events/service";
import { writeAudit } from "../../lib/audit";
import {
  type Actor,
  actorEffectiveOrgRole,
  orgActorKindForRole,
} from "../../lib/authz";
import { emitDomainEvent } from "../../outbox/service";
import { getBookingById } from "./bookingsManage";
import {
  listActiveBookingLinesForResourceWindow,
  listBookingLineDocsByBooking,
} from "./lines";
import { sumRecordedPaymentsByBooking } from "./paymentMath";

const ARCHIVE_TERMINAL_STATUSES = new Set(["cancelled", "rejected", "claimed"]);
const ARCHIVAL_DELAY_MS = 24 * 60 * 60 * 1000;
const MAX_CAPACITY_WINDOWS = 1000;
const MAX_OVERLAP_LINES = 1000;

/** Booking kind discriminant from the bookings table. */
export type BookingKind = Doc<"bookings">["kind"];

/** Booking status discriminant from the bookings table. */
export type BookingStatus = Doc<"bookings">["status"];

/** Actor kinds understood by the booking workflow rules. */
export type BookingActorKind =
  "owner" | "admin" | "staff" | "participant" | "system";

const STAFF_ACTORS = ["staff", "admin", "owner"] as const;

function rules(
  spec: Array<
    [
      string,
      Array<{ to: string; actors: ReadonlyArray<string>; guard?: string }>,
    ]
  >,
): Record<
  string,
  Array<{ to: string; actors: ReadonlyArray<string>; guard?: string }>
> {
  return Object.fromEntries(spec);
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

/** Declarative lifecycle workflow for service-job bookings. */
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
  transitionRules: rules([
    [
      "pending",
      [
        { to: "approved", actors: STAFF_ACTORS, guard: "makerAssigned" },
        { to: "rejected", actors: STAFF_ACTORS },
        { to: "cancelled", actors: [...STAFF_ACTORS, "participant"] },
      ],
    ],
    [
      "approved",
      [
        { to: "pending", actors: STAFF_ACTORS },
        { to: "completed", actors: STAFF_ACTORS },
        { to: "cancelled", actors: [...STAFF_ACTORS, "participant"] },
      ],
    ],
    [
      "completed",
      [
        { to: "approved", actors: STAFF_ACTORS },
        { to: "paid", actors: ["system"] },
      ],
    ],
    [
      "paid",
      [
        { to: "completed", actors: STAFF_ACTORS },
        { to: "claimed", actors: [...STAFF_ACTORS, "participant"] },
      ],
    ],
    ["claimed", [{ to: "paid", actors: STAFF_ACTORS }]],
    ["rejected", [{ to: "pending", actors: STAFF_ACTORS }]],
    ["cancelled", [{ to: "pending", actors: STAFF_ACTORS }]],
  ]),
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

/** Declarative lifecycle workflow for event bookings. */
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
  transitionRules: rules([
    [
      "pending",
      [
        { to: "approved", actors: STAFF_ACTORS },
        { to: "rejected", actors: STAFF_ACTORS },
        { to: "cancelled", actors: [...STAFF_ACTORS, "participant"] },
      ],
    ],
    [
      "approved",
      [
        { to: "pending", actors: STAFF_ACTORS },
        { to: "completed", actors: STAFF_ACTORS },
        { to: "paid", actors: ["system"] },
        { to: "cancelled", actors: [...STAFF_ACTORS, "participant"] },
      ],
    ],
    [
      "completed",
      [
        { to: "approved", actors: STAFF_ACTORS },
        { to: "paid", actors: ["system"] },
      ],
    ],
    [
      "paid",
      [
        { to: "approved", actors: STAFF_ACTORS },
        { to: "completed", actors: STAFF_ACTORS },
      ],
    ],
    ["rejected", [{ to: "pending", actors: STAFF_ACTORS }]],
    ["cancelled", [{ to: "pending", actors: STAFF_ACTORS }]],
  ]),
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

/** Declarative lifecycle workflow for resource bookings. */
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
  transitionRules: rules([
    [
      "pending",
      [
        { to: "approved", actors: STAFF_ACTORS },
        { to: "rejected", actors: STAFF_ACTORS },
        { to: "cancelled", actors: [...STAFF_ACTORS, "participant"] },
      ],
    ],
    [
      "approved",
      [
        { to: "completed", actors: STAFF_ACTORS },
        { to: "cancelled", actors: [...STAFF_ACTORS, "participant"] },
        { to: "paid", actors: ["system"] },
      ],
    ],
    [
      "completed",
      [
        { to: "approved", actors: STAFF_ACTORS },
        { to: "paid", actors: ["system"] },
      ],
    ],
    [
      "paid",
      [
        { to: "approved", actors: STAFF_ACTORS },
        { to: "completed", actors: STAFF_ACTORS },
      ],
    ],
    ["rejected", [{ to: "pending", actors: STAFF_ACTORS }]],
    ["cancelled", [{ to: "pending", actors: STAFF_ACTORS }]],
  ]),
  effects: {
    "pending->approved": ["notify-participant"],
  },
  compensations: {
    cancelled: ["release-resources"],
    rejected: ["release-resources"],
  },
});

/** Lifecycle workflow definitions keyed by booking kind. */
export const BOOKING_WORKFLOWS: Record<BookingKind, WorkflowDefinition> = {
  service_job: SERVICE_JOB_WORKFLOW,
  event: EVENT_WORKFLOW,
  resource_booking: RESOURCE_BOOKING_WORKFLOW,
};

/**
 * Resolve the workflow actor kind for an authenticated actor acting on a
 * booking. Participants acting on their own booking are always `participant`,
 * even when they also hold a staff role (least-privilege, blocks
 * self-approval).
 */
export function actorKindFor(
  actor: Pick<Actor, "profile" | "orgRole"> &
    Partial<Pick<Actor, "effectiveOrgRole" | "membership">>,
  booking: Pick<Doc<"bookings">, "participantProfileId">,
): BookingActorKind {
  if (booking.participantProfileId === actor.profile._id) return "participant";
  return orgActorKindForRole(actorEffectiveOrgRole(actor));
}

async function totalPaidCents(
  ctx: Pick<MutationCtx, "db">,
  booking: Doc<"bookings">,
): Promise<number> {
  // Streamed recorded aggregate over the full by_booking history,
  // organization-scoped; void/unverified rows are skipped in batches.
  return await sumRecordedPaymentsByBooking(ctx, {
    bookingId: booking._id,
    organizationId: booking.organizationId,
  });
}

const MAX_STOCK_REFERENCE_MOVEMENTS = 2000;
const MAX_LIFE_CYCLE_LINES = 1000;
const MAX_LIFE_CYCLE_LINE_MATERIALS = 1000;

/**
 * Derive the next unique stock-movement reference for a booking material
 * allocation cycle. Cross-domain callers (booking line edits) should use this
 * service API instead of scanning stockMovements directly.
 */
export async function stockReference(
  ctx: Pick<MutationCtx, "db">,
  materialId: Id<"catalogMaterials">,
  base: string,
): Promise<string> {
  // Unique per allocation cycle: suffix with the count of prior movements
  // already using this base reference for this material. The catalog service
  // fails closed above 2000 movements; preserve the booking-specific error.
  let prior: Array<Doc<"stockMovements">>;
  try {
    prior = await listStockMovementDocsByMaterial(ctx, { materialId });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("Too many stock movements to list for material")) {
      throw new ConvexError(
        "Too many stock movements to allocate a booking stock reference",
      );
    }
    throw error;
  }
  if (prior.length > MAX_STOCK_REFERENCE_MOVEMENTS) {
    throw new ConvexError(
      "Too many stock movements to allocate a booking stock reference",
    );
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
    throw new ConvexError("Too many booking lines for lifecycle stock sync");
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
    throw new ConvexError(
      "Too many booking line materials for lifecycle stock sync",
    );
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
        if (mode === "allocate") {
          throw new ConvexError("Booking material not found (deleted)");
        }
        continue;
      }
      const base = `booking:${booking._id}:material:${bm.materialId}`;
      const finalRef = await stockReference(ctx, bm.materialId, base);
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
  ownerCache: Map<Id<"bookings">, Doc<"bookings"> | null>;
}

async function loadCachedBookingOwner(
  ctx: Pick<MutationCtx, "db">,
  organizationId: Id<"organizations">,
  cache: Map<Id<"bookings">, Doc<"bookings"> | null>,
  bookingId: Id<"bookings">,
): Promise<Doc<"bookings"> | null> {
  let owner = cache.get(bookingId);
  if (owner === undefined) {
    owner = await getBookingById(ctx, { bookingId, organizationId });
    cache.set(bookingId, owner);
  }
  return owner;
}

async function quantifyActiveResourceLines(
  state: ReactivationCapacityState,
  args: {
    resourceId: Id<"catalogResources">;
    line: Doc<"bookingLines">;
    ownedOccurrence: Doc<"occurrences"> | null;
  },
): Promise<Array<QuantifiedWindow>> {
  const { ctx, booking, activeOccurrence, ownLineIds } = state;
  const activeLines = await listActiveBookingLinesForResourceWindow(ctx, {
    organizationId: booking.organizationId,
    resourceId: args.resourceId,
    rangeStart: args.line.startsAt - 32 * MS_PER_DAY,
    rangeEndExclusive: args.line.endsAt,
    excludeLineIds: ownLineIds,
    limit: MAX_CAPACITY_WINDOWS,
  });
  if (activeLines.truncated) {
    throw new ConvexError(
      "Too many resource bookings to validate capacity for this window",
    );
  }
  const quantified: Array<QuantifiedWindow> = [];
  // One occurrence-owned unit is absorbed at most once per (bookingId,
  // resourceId) within this capacity check, not per line.
  const occurrenceCreditedBookings = new Set<Id<"bookings">>();
  for (const existingLine of activeLines.rows) {
    if (
      existingLine.startsAt >= args.line.endsAt ||
      existingLine.endsAt <= args.line.startsAt
    ) {
      continue;
    }
    if (
      args.ownedOccurrence &&
      activeOccurrence &&
      existingLine.quantity > 0 &&
      !occurrenceCreditedBookings.has(existingLine.bookingId)
    ) {
      const owner = await loadCachedBookingOwner(
        ctx,
        booking.organizationId,
        state.ownerCache,
        existingLine.bookingId,
      );
      if (
        owner?.occurrenceId === args.ownedOccurrence._id &&
        existingLine.startsAt === args.ownedOccurrence.startsAt &&
        existingLine.endsAt === args.ownedOccurrence.endsAt
      ) {
        occurrenceCreditedBookings.add(existingLine.bookingId);
        const excess = existingLine.quantity - 1;
        if (excess > 0) {
          quantified.push({
            startTime: existingLine.startsAt,
            endTime: existingLine.endsAt,
            quantity: excess,
          });
        }
        continue;
      }
    }
    quantified.push({
      startTime: existingLine.startsAt,
      endTime: existingLine.endsAt,
      quantity: existingLine.quantity,
    });
  }
  return quantified;
}

async function quantifyScheduledOccurrences(
  ctx: Pick<MutationCtx, "db">,
  booking: Doc<"bookings">,
  args: { resourceId: Id<"catalogResources">; line: Doc<"bookingLines"> },
): Promise<Array<QuantifiedWindow>> {
  const occurrenceScan = await listOccurrenceDocsByOrgWindow(ctx, {
    organizationId: booking.organizationId,
    rangeStart: args.line.startsAt - 32 * MS_PER_DAY,
    rangeEndExclusive: args.line.endsAt,
    limit: MAX_CAPACITY_WINDOWS,
  });
  if (occurrenceScan.truncated) {
    throw new ConvexError(
      "Too many occurrence windows to validate resource capacity",
    );
  }
  const windows: Array<QuantifiedWindow> = [];
  for (const occ of occurrenceScan.rows) {
    if (
      occ.status === "scheduled" &&
      occ.resourceIds.includes(args.resourceId) &&
      occ.startsAt < args.line.endsAt &&
      args.line.startsAt < occ.endsAt
    ) {
      windows.push({
        startTime: occ.startsAt,
        endTime: occ.endsAt,
        quantity: 1,
      });
    }
  }
  return windows;
}

async function validateReactivatedLineCapacity(
  state: ReactivationCapacityState,
  line: Doc<"bookingLines">,
  resourceId: Id<"catalogResources">,
): Promise<void> {
  const { ctx, booking, activeOccurrence } = state;
  const resource = await getResourceById(ctx, {
    organizationId: booking.organizationId,
    resourceId,
  });
  if (!resource) {
    throw new ConvexError("Resource not found in this organization");
  }
  if (resource.status !== "available") {
    throw new ConvexError(`Resource ${resource.name} is ${resource.status}`);
  }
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
  if (credit > 0) {
    state.occurrenceCreditUsed.add(resource._id);
  }
  const unitsToValidate = Math.max(0, line.quantity - credit);
  if (!occurrenceOwnsResource || unitsToValidate > 0) {
    const activeWindows = await quantifyActiveResourceLines(state, {
      resourceId: resource._id,
      line,
      ownedOccurrence,
    });
    const occurrenceWindows = await quantifyScheduledOccurrences(ctx, booking, {
      resourceId: resource._id,
      line,
    });
    const quantified: Array<QuantifiedWindow> = [
      ...activeWindows,
      ...(state.reactivatedByResource.get(resource._id) ?? []),
      ...occurrenceWindows,
    ];
    if (
      !canFitQuantity(
        quantified,
        { startTime: line.startsAt, endTime: line.endsAt },
        unitsToValidate,
        resource.quantityTotal,
      )
    ) {
      throw new ConvexError(
        `Resource ${resource.name} is over capacity for the requested window`,
      );
    }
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

async function assertNoOverlappingServiceJobLines(
  state: ReactivationCapacityState,
  line: Doc<"bookingLines">,
): Promise<void> {
  const { ctx, booking } = state;
  const candidateLines = await ctx.db
    .query("bookingLines")
    .withIndex("by_org_start", (q) =>
      q
        .eq("organizationId", booking.organizationId)
        .gte("startsAt", line.startsAt - MAX_WINDOW_DURATION_MS)
        .lt("startsAt", line.endsAt),
    )
    .take(MAX_OVERLAP_LINES + 1);
  if (candidateLines.length > MAX_OVERLAP_LINES) {
    throw new ConvexError(
      "Too many booking lines in this window to verify availability",
    );
  }
  for (const other of candidateLines) {
    if (other.organizationId !== booking.organizationId) continue;
    if (other.bookingId === booking._id) continue;
    if (other.startsAt >= line.endsAt || other.endsAt <= line.startsAt) {
      continue;
    }
    const owner = await loadCachedBookingOwner(
      ctx,
      booking.organizationId,
      state.ownerCache,
      other.bookingId,
    );
    if (
      !owner ||
      owner.organizationId !== booking.organizationId ||
      owner.eventTypeId !== booking.eventTypeId ||
      owner.status === "cancelled" ||
      owner.status === "rejected"
    ) {
      continue;
    }
    throw new ConvexError("This timeslot is already booked.");
  }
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
    throw new ConvexError("Too many booking lines to reactivate booking");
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
    ownerCache: new Map(),
  };
  for (const line of linesScan.rows) {
    if (line.resourceId !== undefined) {
      await validateReactivatedLineCapacity(state, line, line.resourceId);
    }
    if (isServiceJobTimeLine(booking, line)) {
      await assertNoOverlappingServiceJobLines(state, line);
    }
  }
}

/** Inputs for {@link transitionBooking}. */
export interface TransitionBookingArgs {
  booking: Doc<"bookings">;
  to: BookingStatus;
  actorKind: BookingActorKind;
  actorProfileId: Id<"userProfile">;
  actorIsOrgAdmin?: boolean;
  knownTotalPaidCents?: number;
}

/** Result of {@link transitionBooking}. */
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
    throw new ConvexError(
      "Forbidden: participants cannot approve their own booking",
    );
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
  const guards = {
    // Assignment is a precondition: an assigned staff member must exist and
    // must not be the participant. Owner/admin org roles may approve bookings
    // assigned to another staff member; staff only when they are the assignee.
    makerAssigned: assignedStaffExists && (actorIsAssignee || actorIsOrgAdmin),
  };
  const evaluation = evaluateTransition(def, {
    from: booking.status,
    to,
    actor: args.actorKind,
    guards,
  });
  if (!evaluation.allowed) {
    throw new ConvexError(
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
  if (paid < booking.totalCents) {
    throw new ConvexError("Booking is not fully paid");
  }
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
  if (occurrence?.status === "completed") {
    // Completed occurrences are historical: non-attending registrations must
    // not deadlock terminal or payment transitions.
    return null;
  }
  const regs = await listRegistrationsForOccurrenceParticipant(ctx, {
    occurrenceId: booking.occurrenceId,
    participantProfileId: booking.participantProfileId,
  });
  // Only registrations linked to this booking (or legacy unlinked rows) count
  // as this booking's seat; another booking's registration is never borrowed.
  const seat = regs.find(
    (registration) =>
      registration.status !== "cancelled" &&
      (registration.bookingId === undefined ||
        registration.bookingId === booking._id),
  );
  if (!seat || !HELD_SEAT_STATUSES.has(seat.status)) {
    throw new ConvexError(
      "Booking does not hold a seat for its occurrence (waitlisted or no registration)",
    );
  }
  return seat.status;
}

async function commitBookingTransition(
  ctx: Pick<MutationCtx, "db">,
  booking: Doc<"bookings">,
  args: {
    from: BookingStatus;
    to: BookingStatus;
    stockAllocated: boolean;
    actorProfileId: Id<"userProfile">;
  },
): Promise<void> {
  const { from, to } = args;
  // Entering completed from a non-paid state consumes allocated stock
  // permanently; refund reversals from paid must never mark stock consumed.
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
  await emitDomainEvent(ctx, {
    organizationId: booking.organizationId,
    aggregateType: "booking",
    aggregateId: booking._id,
    eventType: "booking.statusChanged",
    payload: { bookingId: booking._id, from, to, kind: booking.kind },
  });
  if (to === "cancelled") {
    await emitDomainEvent(ctx, {
      organizationId: booking.organizationId,
      aggregateType: "booking",
      aggregateId: booking._id,
      eventType: "booking.cancelled",
      payload: { bookingId: booking._id, from },
    });
  }
  await writeAudit(ctx, {
    organizationId: booking.organizationId,
    actorProfileId: args.actorProfileId,
    action: "booking.statusChanged",
    targetType: "booking",
    targetId: booking._id,
    details: `${from}->${to}`,
  });
}

async function maybeAutoAdvancePrepaid(
  ctx: Pick<MutationCtx, "db">,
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

/**
 * Apply a single booking lifecycle transition in the caller's write
 * transaction. Validates workflow actor/guard rules (including the
 * self-approval block and staff assignment guard), payment coverage for
 * `paid`, allocates/releases stock, syncs occurrence seats through the events
 * service helpers (linking newly created registrations to the booking),
 * clears consumed stock on completion, schedules archival, emits outbox
 * events, writes an audit row, and auto-advances prepaid bookings to `paid`
 * when the new status allows the system transition.
 *
 * Cross-domain callers (bookings endpoints, payments, outbox, occurrence
 * cancellation) should use this service API.
 */
export async function transitionBooking(
  ctx: Pick<MutationCtx, "db">,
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
  // Stock is allocated at APPROVAL for service jobs only; reactivation to
  // pending does not allocate. Seat release applies to every kind.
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
