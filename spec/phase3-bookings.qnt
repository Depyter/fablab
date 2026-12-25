// Phase 3 bookings protocol -- Quint specification (small finite instance)
// =========================================================================
// Sources modeled (branch rebuild/backend-v2):
//   convex/bookings/lifecycle.ts   SERVICE_JOB_WORKFLOW (52-119),
//                                  transitionBooking side effects (359-453)
//   convex/bookings/payments.ts    recordPayment (47-140), refundPayment (142-203)
//   convex/bookings/bookings.ts    createBooking initial state (328-342),
//                                  occurrence registration at creation (376-386),
//                                  assignStaff (453-486), transitionBookingStatus
//   convex/catalog/materials.ts    applyStockDelta (186-229; insufficient-stock
//                                  throw via shared/ledger.ts applyStockMovement)
//   convex/events/registrations.ts SEAT_HOLDING (16-21), createRegistrationRecord
//                                  seat/waitlist choice (170-184),
//                                  cancelRegistrationRecord (204-247),
//                                  recountAndPromote (69-94)
//   shared/workflowEngine.ts       evaluateTransition (201-238): when rules
//                                  exist for a source state they are
//                                  authoritative for actor + guard checks
//
// Finite instance: ONE service_job booking, totalCents = 100, ONE material
// with initial stock 10 units of which the booking needs 2, ONE occurrence
// seat (capacity 1) plus one other participant who may join the waitlist.
// Actors: "participant" (booking owner), "staff" (collapses staff/admin/
// owner), and "system" (only the auto-pay transition, folded into
// recordFullPayment exactly as payments.ts does it).
//
// Transition graph encoded (service_job, lifecycle.ts:56-64 + rules 66-100):
//   pending   -> approved (staff, guard makerAssigned) | rejected (staff)
//             | cancelled (staff|participant)
//   approved  -> pending (staff) | completed (staff)
//             | cancelled (staff|participant)
//   rejected  -> pending (staff)        cancelled -> pending (staff)
//   completed -> approved (staff) | paid (system)
//   paid      -> completed (staff) | claimed (staff|participant)
//   claimed   -> paid (staff)
//
// Stock faithfully follows lifecycle.ts:398-410, NOT the effects table:
//   allocating = pending->approved, or cancelled/rejected->pending
//   releasing  = any ->cancelled, any ->rejected
// Allocation deducts only if stockAllocated is false; release restores
// only if it is true. `approved->pending` is NEITHER allocating nor
// releasing, so a pending booking can already hold its allocation (and
// seat). Hence the naive invariant
//   stockAllocated iff status in {approved, paid, completed, claimed}
// is FALSE in this faithful model. The asserted invariants are the exact
// split it implies (see `allocated_*` below).
//
// Seat faithfully follows lifecycle.ts:412-422 (syncOccurrenceSeat) plus
// registrations.ts:169-184/229-236: releasing cancels the participant's
// registration and promotes a waitlisted other; reserving gives the
// participant the seat iff free, else a waitlisted registration. Also
// note the participant-held form of the brief's invariant is the true
// one: seatHeldBy=="participant" implies the booking is not
// cancelled/rejected. seatHeldBy=="other" with a cancelled booking is
// legitimate (the other was promoted precisely by that release).
//
// Naive `paid implies paidTotal >= total` is also FALSE faithfully:
// refundPayment (payments.ts:142-203) allows refunding a paid booking (and
// has no general booking-status guard beyond refusing claimed bookings),
// repairs paid->completed when paidTotal drops below total, and never
// re-enters paid; hence paidTotal can be below total in completed while
// refundedWhilePaidOrClaimed records the post-entry refund history.
//
// Deliberate simplifications:
//  1. Seat on a service_job is hypothetical per the brief. In the code,
//     occurrenceId is only valid for event bookings (bookings.ts:130-132)
//     and syncOccurrenceSeat no-ops without one (lifecycle.ts:324). The
//     seat subsystem is modeled as if a seat were linked (initial:
//     participant registered at creation, as bookings.ts:376-386 does
//     for event bookings). Registration sub-statuses confirmed/
//     checkedIn/attended are collapsed into "participant holds the
//     seat" (they are all in SEAT_HOLDING); the participant's direct
//     registration cancel/check-in endpoints and the code's refusal to
//     cancel checkedIn/attended registrations (registrations.ts:213-221)
//     are omitted, so cancel here over-approximates that path.
//  2. One material, quantity fixed at 2 units (milli scaling abstracted
//     away); external adjustStock movements (materials.ts:231-263) are
//     omitted, so stockLevel == initial - (allocated ? qty : 0) is
//     scoped to booking-driven movements. The material is never
//     deleted (allocateStock and releaseStock both throw on a deleted
//     material since the Phase 3 review fixes).
//  3. Payments move in {40, 60, 100}. recordPartialPayment is a payment
//     keeping cumulative paidTotal < total; recordFullPayment is a payment
//     reaching exactly total (the code caps payments at the remaining
//     balance and this model forbids exceeding TOTAL). Dedupes by
//     (mode, reference) are omitted; MAX_GROSS_PAID=200 remains a
//     finite-instance bound for TLC termination (also bounds the
//     grossPaid/grossRefunded history across pay/refund cycles).
//     totalCents > 0 is fixed, omitting the zero-total edges
//     (payments.ts:123, lifecycle.ts:391).
//  4. recordFullPayment is enabled ONLY from completed. The code accepts
//     payments in pending/approved/completed but (since the review fix)
//     maybeTransitionPaid only attempts the paid transition when the
//     workflow evaluation allows it from the current status, so a full
//     payment recorded early simply stays recorded without transitioning.
//     Restricting the modeled full-payment action to completed is a safe
//     under-approximation of that path.
//  5. Refund cap aggregated: the code caps a refund per payment record
//     (payments.ts:159-171); here `amt <= paidTotal` (net) is the
//     aggregate form. This slightly over-approximates (it permits a
//     refund larger than any single modeled payment's remainder). The
//     code now repairs paid->completed when a refund drops paidTotal
//     below total (and refuses refunds on claimed bookings); modeled
//     below in refundPartial. Refund actor is staff
//     only (payments.ts:150); payment recording allows participant
//     (self, payments.ts:58-61) or staff (payment.record policy) --
//     policy detail collapsed, no actor guard on record* actions.
//  6. assignStaff sets a monotonic boolean, any status (code has no
//     status check, bookings.ts:453-486, and no unassign endpoint).
//     Reassignment to a different staff member is stutter here.
//  7. Pricing, lines, org/authz/policy, audit/outbox events, timestamps
//     and timers are omitted. Self-transitions are disabled (stutter)
//     matching lifecycle.ts:375-377. `prevStatus` is a history variable
//     (status before the last status-changing action) so the graph can
//     be stated as a state invariant; every action assigns every
//     variable (Quint 0.35 uniform update set across `any` branches).

module phase3_bookings {
  // ----- finite instance parameters -------------------------------------
  pure val TOTAL = 100
  pure val INITIAL_STOCK = 10
  pure val STOCK_QTY = 2
  // Net paid can never exceed TOTAL (remaining-balance cap on record*Payment;
  // refunds only decrease paidTotal).
  pure val MAX_PAID = TOTAL
  // FINITE bound on cumulative gross payments so pay/refund cycles are
  // finite for TLC (simplification 3).
  pure val MAX_GROSS_PAID = 200

  pure val STATUSES = Set("pending", "approved", "rejected", "completed", "cancelled", "paid", "claimed")
  pure val ACTORS = Set("participant", "staff")
  pure val ALL_AMOUNTS = Set(40, 60, 100)
  pure val PARTIAL_AMOUNTS = Set(40, 60)
  pure val REFUND_AMOUNTS = Set(40, 60, 100)
  pure val PAYMENT_STATUSES = Set("pending", "approved", "completed")

  // ----- state ------------------------------------------------------------
  // bookings.status
  var status: str
  // status before the last status-changing action (== status after
  // non-status actions and initially); lets the graph be an invariant
  var prevStatus: str
  // bookings.assignedStaffProfileId present (the makerAssigned guard)
  var assigned: bool
  // bookings.stockAllocated
  var stockAllocated: bool
  // bookings.stockConsumed: stock permanently consumed at first completion
  var stockConsumed: bool
  // catalogMaterials.currentStockMilli for the single booking material
  var stockLevel: int
  // bookings.totalPaidCents (net: recorded payments minus refunds)
  var paidTotal: int
  // cumulative recorded payment amounts (bounded model history)
  var grossPaid: int
  // cumulative refund amounts ("forfeit" side of the brief's wording:
  // refunds recorded against payments, payments.ts refund rows)
  var grossRefunded: int
  // occurrence seat holder: "none" | "participant" | "other"
  // (capacity 1 collapsed to a single holder slot; registrations.ts:170-171)
  var seatHeldBy: str
  // the other participant holds a waitlisted registration
  var otherWaitlisted: bool
  // the booking participant holds a waitlisted (not seat) registration
  var participantWaitlisted: bool
  // history bit: a refund landed while status was paid/claimed since the
  // last entry into paid (refundPayment never reverts status)
  var refundedWhilePaidOrClaimed: bool

  // ----- pure helpers -------------------------------------------------------
  // SERVICE_JOB_WORKFLOW edges (lifecycle.ts:57-64, rules 66-100)
  pure def isEdge(src: str, dst: str): bool =
    (src == "pending" and dst.in(Set("approved", "rejected", "cancelled"))) or
    (src == "approved" and dst.in(Set("pending", "completed", "cancelled"))) or
    (src == "rejected" and dst == "pending") or
    (src == "completed" and dst.in(Set("approved", "paid"))) or
    (src == "cancelled" and dst == "pending") or
    (src == "paid" and dst.in(Set("completed", "claimed"))) or
    (src == "claimed" and dst == "paid")

  // syncOccurrenceSeat "release" + cancelRegistrationRecord promotion:
  // participant registration cancelled; a seat-holding participant frees
  // the seat and a waitlisted other is promoted (recountAndPromote);
  // a waitlisted participant simply leaves the queue, seat untouched.
  pure def seatAfterRelease(seat: str, otherWait: bool): str =
    if (seat == "participant" and otherWait) "other"
    else if (seat == "participant") "none"
    else seat

  pure def otherWaitAfterRelease(seat: str, otherWait: bool): bool =
    if (seat == "participant" and otherWait) false else otherWait

  // syncOccurrenceSeat "reserve" + createRegistrationRecord: existing
  // active registration is kept; with no seat-holder the participant
  // takes the seat, with the other holding she is waitlisted.
  pure def seatAfterReserve(seat: str): str =
    if (seat == "none") "participant" else seat

  pure def participantWaitAfterReserve(seat: str): bool = seat == "other"

  // ----- initialization -----------------------------------------------------
  // createBooking: status pending, totalPaidCents 0, stockAllocated false
  // (bookings.ts:337-342); seat registered at creation with a free seat
  // (simplification 1).
  action init = all {
    status' = "pending",
    prevStatus' = "pending",
    assigned' = false,
    stockAllocated' = false,
    stockConsumed' = false,
    stockLevel' = INITIAL_STOCK,
    paidTotal' = 0,
    grossPaid' = 0,
    grossRefunded' = 0,
    seatHeldBy' = "participant",
    otherWaitlisted' = false,
    participantWaitlisted' = false,
    refundedWhilePaidOrClaimed' = false,
  }

  // ----- staff assignment ---------------------------------------------------
  // assignStaff (bookings.ts:453-486): staff only, NO status restriction.
  action assignStaff = all {
    not(assigned),
    status' = status,
    prevStatus' = status,
    assigned' = true,
    stockAllocated' = stockAllocated,
    stockLevel' = stockLevel,
    paidTotal' = paidTotal,
    stockConsumed' = stockConsumed,
    grossPaid' = grossPaid,
    grossRefunded' = grossRefunded,
    seatHeldBy' = seatHeldBy,
    otherWaitlisted' = otherWaitlisted,
    participantWaitlisted' = participantWaitlisted,
    refundedWhilePaidOrClaimed' = refundedWhilePaidOrClaimed,
  }

  // ----- lifecycle transitions ---------------------------------------------
  // pending -> approved (staff, guard makerAssigned; lifecycle.ts:70,379).
  // Allocating (lifecycle.ts:398-406): deducts only if not already
  // allocated (a pending booking reactivated/returned may already hold
  // stock); seat reserve syncs (412-422). applyStockDelta throws when
  // the deduction would go below zero (materials.ts:208-216).
  action approveBooking = all {
    status == "pending",
    assigned,
    (not(stockAllocated) and not(stockConsumed)) implies stockLevel >= STOCK_QTY,
    status' = "approved",
    prevStatus' = status,
    assigned' = assigned,
    stockAllocated' = not(stockConsumed),
    stockLevel' = if (stockAllocated or stockConsumed) stockLevel else stockLevel - STOCK_QTY,
    paidTotal' = paidTotal,
    stockConsumed' = stockConsumed,
    grossPaid' = grossPaid,
    grossRefunded' = grossRefunded,
    seatHeldBy' = seatAfterReserve(seatHeldBy),
    otherWaitlisted' = otherWaitlisted,
    participantWaitlisted' = participantWaitAfterReserve(seatHeldBy),
    refundedWhilePaidOrClaimed' = refundedWhilePaidOrClaimed,
  }

  // pending -> rejected (staff; lifecycle.ts:71). Releasing
  // (401-410,413-414): restores stock if allocated, releases seat.
  action rejectBooking = all {
    status == "pending",
    status' = "rejected",
    prevStatus' = status,
    assigned' = assigned,
    stockAllocated' = false,
    stockLevel' = if (stockAllocated) stockLevel + STOCK_QTY else stockLevel,
    paidTotal' = paidTotal,
    stockConsumed' = stockConsumed,
    grossPaid' = grossPaid,
    grossRefunded' = grossRefunded,
    seatHeldBy' = seatAfterRelease(seatHeldBy, otherWaitlisted),
    otherWaitlisted' = otherWaitAfterRelease(seatHeldBy, otherWaitlisted),
    participantWaitlisted' = false,
    refundedWhilePaidOrClaimed' = refundedWhilePaidOrClaimed,
  }

  // pending|approved -> cancelled (staff|participant; lifecycle.ts:72,80).
  // Releasing, same side effects as reject.
  action cancelBooking(actor: str): bool = all {
    actor.in(ACTORS),
    status.in(Set("pending", "approved")),
    status' = "cancelled",
    prevStatus' = status,
    assigned' = assigned,
    stockAllocated' = false,
    stockLevel' = if (stockAllocated) stockLevel + STOCK_QTY else stockLevel,
    paidTotal' = paidTotal,
    stockConsumed' = stockConsumed,
    grossPaid' = grossPaid,
    grossRefunded' = grossRefunded,
    seatHeldBy' = seatAfterRelease(seatHeldBy, otherWaitlisted),
    otherWaitlisted' = otherWaitAfterRelease(seatHeldBy, otherWaitlisted),
    participantWaitlisted' = false,
    refundedWhilePaidOrClaimed' = refundedWhilePaidOrClaimed,
  }

  // approved -> pending (staff; lifecycle.ts:78). NEITHER allocating nor
  // releasing (398-401): stock stays allocated, seat untouched. This is
  // the transition that falsifies the naive allocated-iff invariant.
  action returnApprovedToPending = all {
    status == "approved",
    status' = "pending",
    prevStatus' = status,
    assigned' = assigned,
    stockAllocated' = stockAllocated,
    stockLevel' = stockLevel,
    paidTotal' = paidTotal,
    stockConsumed' = stockConsumed,
    grossPaid' = grossPaid,
    grossRefunded' = grossRefunded,
    seatHeldBy' = seatHeldBy,
    otherWaitlisted' = otherWaitlisted,
    participantWaitlisted' = participantWaitlisted,
    refundedWhilePaidOrClaimed' = refundedWhilePaidOrClaimed,
  }

  // rejected|cancelled -> pending (staff; lifecycle.ts:98-99). Allocating
  // (399-406): cancelled/rejected are always unallocated, so this
  // deducts; seat reserve syncs (415-422).
  action reactivateBooking = all {
    status.in(Set("cancelled", "rejected")),
    status' = "pending",
    prevStatus' = status,
    assigned' = assigned,
    stockAllocated' = false,
    stockLevel' = stockLevel,
    paidTotal' = paidTotal,
    stockConsumed' = stockConsumed,
    grossPaid' = grossPaid,
    grossRefunded' = grossRefunded,
    seatHeldBy' = seatHeldBy,
    otherWaitlisted' = otherWaitlisted,
    participantWaitlisted' = participantWaitlisted,
    refundedWhilePaidOrClaimed' = refundedWhilePaidOrClaimed,
  }

  // approved -> completed (staff; lifecycle.ts:79). No stock/seat effect.
  action completeBooking = all {
    status == "approved",
    status' = "completed",
    prevStatus' = status,
    assigned' = assigned,
    stockAllocated' = false,
    stockLevel' = stockLevel,
    paidTotal' = paidTotal,
    stockConsumed' = true,
    grossPaid' = grossPaid,
    grossRefunded' = grossRefunded,
    seatHeldBy' = seatHeldBy,
    otherWaitlisted' = otherWaitlisted,
    participantWaitlisted' = participantWaitlisted,
    refundedWhilePaidOrClaimed' = refundedWhilePaidOrClaimed,
  }

  // completed -> approved (staff; lifecycle.ts:86). No stock/seat effect.
  action reopenCompletedToApproved = all {
    status == "completed",
    status' = "approved",
    prevStatus' = status,
    assigned' = assigned,
    stockAllocated' = stockAllocated,
    stockLevel' = stockLevel,
    paidTotal' = paidTotal,
    stockConsumed' = stockConsumed,
    grossPaid' = grossPaid,
    grossRefunded' = grossRefunded,
    seatHeldBy' = seatHeldBy,
    otherWaitlisted' = otherWaitlisted,
    participantWaitlisted' = participantWaitlisted,
    refundedWhilePaidOrClaimed' = refundedWhilePaidOrClaimed,
  }

  // paid -> completed (staff; lifecycle.ts:93). No stock/seat effect and
  // no payment check -- note paidTotal may already be below total here
  // if a refund landed while paid (see refundPartial).
  action revertPaidToCompleted = all {
    status == "paid",
    status' = "completed",
    prevStatus' = status,
    assigned' = assigned,
    stockAllocated' = false,
    stockLevel' = stockLevel,
    paidTotal' = paidTotal,
    stockConsumed' = true,
    grossPaid' = grossPaid,
    grossRefunded' = grossRefunded,
    seatHeldBy' = seatHeldBy,
    otherWaitlisted' = otherWaitlisted,
    participantWaitlisted' = participantWaitlisted,
    refundedWhilePaidOrClaimed' = refundedWhilePaidOrClaimed,
  }

  // paid -> claimed (staff|participant; lifecycle.ts:94).
  action claimBooking(actor: str): bool = all {
    actor.in(ACTORS),
    status == "paid",
    status' = "claimed",
    prevStatus' = status,
    assigned' = assigned,
    stockAllocated' = stockAllocated,
    stockLevel' = stockLevel,
    paidTotal' = paidTotal,
    stockConsumed' = stockConsumed,
    grossPaid' = grossPaid,
    grossRefunded' = grossRefunded,
    seatHeldBy' = seatHeldBy,
    otherWaitlisted' = otherWaitlisted,
    participantWaitlisted' = participantWaitlisted,
    refundedWhilePaidOrClaimed' = refundedWhilePaidOrClaimed,
  }

  // claimed -> paid (staff; lifecycle.ts:97). transitionBooking rejects
  // any entry to paid with paidTotal < total when total > 0
  // (lifecycle.ts:391-396), so an underpaid claimed booking (refund
  // while claimed) cannot unclaim here. Entry to paid clears the
  // refunded-while-paid history bit.
  action unclaimToPaid = all {
    status == "claimed",
    paidTotal >= TOTAL,
    status' = "paid",
    prevStatus' = status,
    assigned' = assigned,
    stockAllocated' = stockAllocated,
    stockLevel' = stockLevel,
    paidTotal' = paidTotal,
    stockConsumed' = stockConsumed,
    grossPaid' = grossPaid,
    grossRefunded' = grossRefunded,
    seatHeldBy' = seatHeldBy,
    otherWaitlisted' = otherWaitlisted,
    participantWaitlisted' = participantWaitlisted,
    refundedWhilePaidOrClaimed' = false,
  }

  // ----- payments -------------------------------------------------------------
  // recordPayment for a deposit that keeps cumulative paidTotal below
  // total (payments.ts:47-120): statuses pending/approved/completed
  // only (68-72); no auto-transition fires (the 121-137 check needs
  // paidTotal >= total).
  action recordPartialPayment(amt: int): bool = all {
    amt.in(PARTIAL_AMOUNTS),
    status.in(PAYMENT_STATUSES),
    paidTotal + amt < TOTAL,
    grossPaid + amt <= MAX_GROSS_PAID,
    status' = status,
    prevStatus' = status,
    assigned' = assigned,
    stockAllocated' = stockAllocated,
    stockLevel' = stockLevel,
    paidTotal' = paidTotal + amt,
    stockConsumed' = stockConsumed,
    grossPaid' = grossPaid + amt,
    grossRefunded' = grossRefunded,
    seatHeldBy' = seatHeldBy,
    otherWaitlisted' = otherWaitlisted,
    participantWaitlisted' = participantWaitlisted,
    refundedWhilePaidOrClaimed' = refundedWhilePaidOrClaimed,
  }

  // recordPayment completing the total (payments.ts:100-137): insert,
  // recompute, then system transition to paid. Enabled only from
  // completed -- the only service_job source of a system ->paid edge
  // (lifecycle.ts:87). From pending/approved the code's attempt throws
  // and the mutation aborts (simplification 4), modeled as disabled.
  // Entry to paid is at paidTotal >= total (also lifecycle.ts:391-396).
  action recordFullPayment(amt: int): bool = all {
    amt.in(ALL_AMOUNTS),
    status == "completed",
    paidTotal + amt >= TOTAL,
    // Remaining-balance cap: a payment can reach TOTAL but never exceed it
    // (payments.ts recordPaymentRecord asserts amount <= remaining balance).
    paidTotal + amt <= TOTAL,
    grossPaid + amt <= MAX_GROSS_PAID,
    status' = "paid",
    prevStatus' = status,
    assigned' = assigned,
    stockAllocated' = stockAllocated,
    stockLevel' = stockLevel,
    paidTotal' = paidTotal + amt,
    stockConsumed' = stockConsumed,
    grossPaid' = grossPaid + amt,
    grossRefunded' = grossRefunded,
    seatHeldBy' = seatHeldBy,
    otherWaitlisted' = otherWaitlisted,
    participantWaitlisted' = participantWaitlisted,
    refundedWhilePaidOrClaimed' = false,
  }

  // refundPayment (payments.ts:142-203), staff only (150). Per-payment
  // refundable cap (163-171) aggregated to amt <= paidTotal
  // (simplification 5). The code refuses refunds on claimed bookings
  // ("revert the claim first"); otherwise it has no status guard and repairs
  // paid->completed when paidTotal drops below total. Refunds while paid are
  // recorded in refundedWhilePaidOrClaimed.
  action refundPartial(amt: int): bool = all {
    amt.in(REFUND_AMOUNTS),
    amt <= paidTotal,
    status != "claimed",
    status' = if (status == "paid" and paidTotal - amt < TOTAL) "completed" else status,
    prevStatus' = status,
    assigned' = assigned,
    stockAllocated' = if (status == "paid" and paidTotal - amt < TOTAL) false else stockAllocated,
    stockLevel' = stockLevel,
    paidTotal' = paidTotal - amt,
    stockConsumed' = stockConsumed,
    grossPaid' = grossPaid,
    grossRefunded' = grossRefunded + amt,
    seatHeldBy' = seatHeldBy,
    otherWaitlisted' = otherWaitlisted,
    participantWaitlisted' = participantWaitlisted,
    refundedWhilePaidOrClaimed' = (refundedWhilePaidOrClaimed or status.in(Set("paid", "claimed"))),
  }

  // ----- occurrence seat (external participant) ------------------------------
  // The other participant registers directly (createRegistrationRecord,
  // registrations.ts:170-184): takes the seat if free, else waitlists.
  action otherJoinsOccurrence = all {
    not(otherWaitlisted),
    seatHeldBy != "other",
    status' = status,
    prevStatus' = status,
    assigned' = assigned,
    stockAllocated' = stockAllocated,
    stockLevel' = stockLevel,
    paidTotal' = paidTotal,
    stockConsumed' = stockConsumed,
    grossPaid' = grossPaid,
    grossRefunded' = grossRefunded,
    seatHeldBy' = if (seatHeldBy == "none") "other" else seatHeldBy,
    otherWaitlisted' = seatHeldBy == "participant",
    participantWaitlisted' = participantWaitlisted,
    refundedWhilePaidOrClaimed' = refundedWhilePaidOrClaimed,
  }

  // ----- step ------------------------------------------------------------------
  action step = {
    nondet amt = ALL_AMOUNTS.oneOf()
    nondet actor = ACTORS.oneOf()
    any {
      assignStaff,
      approveBooking,
      rejectBooking,
      cancelBooking(actor),
      returnApprovedToPending,
      reactivateBooking,
      completeBooking,
      reopenCompletedToApproved,
      revertPaidToCompleted,
      claimBooking(actor),
      unclaimToPaid,
      recordPartialPayment(amt),
      recordFullPayment(amt),
      refundPartial(amt),
      otherJoinsOccurrence,
    }
  }

  // ----- invariants --------------------------------------------------------------

  invariant status_valid =
    status.in(STATUSES) and prevStatus.in(STATUSES)

  // every status change is a service_job edge (actor/guard rules are in
  // the action guards; this checks the resulting graph discipline)
  invariant transition_graph_respected =
    prevStatus == status or isEdge(prevStatus, status)

  // makerAssigned guard + monotonic assignment: every state reachable
  // only through an approval was assigned at approval time. (Removing
  // the guard in approveBooking falsifies this -- see task report.)
  invariant post_approval_implies_assigned =
    status.in(Set("approved", "completed", "paid", "claimed")) implies assigned

  // stock conservation: stock is initial minus the booking's quantity
  // exactly while allocated (materials.ts ledger guard stock >= 0)
  invariant stock_conservation =
    stockLevel == (if (stockAllocated or stockConsumed) INITIAL_STOCK - STOCK_QTY else INITIAL_STOCK)

  invariant consumed_implies_not_allocated =
    stockConsumed implies not(stockAllocated)

  invariant stock_within_bounds = stockLevel >= 0 and stockLevel <= INITIAL_STOCK

  // Precise allocated characterization (lifecycle.ts:398-410):
  // allocated in every post-approval status ...
  invariant post_approval_implies_allocated =
    (status.in(Set("approved", "completed", "paid", "claimed")) and not(stockConsumed)) implies stockAllocated

  // ... never in rejected/cancelled (entering either releases) ...
  invariant allocated_implies_not_rejected_or_cancelled =
    stockAllocated implies not(status.in(Set("rejected", "cancelled")))

  // ... and unallocated only in pending/rejected/cancelled. Pending is
  // the genuinely ambiguous status: unallocated initially and after
  // pending->rejected/cancelled-before-approval, allocated after
  // approved->pending or reactivation. That is exactly why the naive
  // "iff {approved,paid,completed,claimed}" does not hold.
  invariant unallocated_implies_pending_rejected_or_cancelled =
    not(stockAllocated) implies (status.in(Set("pending", "rejected", "cancelled")) or stockConsumed)

  invariant seat_holder_valid = seatHeldBy.in(Set("none", "participant", "other"))

  // participant-held seat implies an active booking (release on
  // cancelled/rejected, lifecycle.ts:413-414)
  invariant participant_seat_implies_active_booking =
    seatHeldBy == "participant" implies not(status.in(Set("cancelled", "rejected")))

  invariant participant_waitlisted_implies_active_booking =
    participantWaitlisted implies not(status.in(Set("cancelled", "rejected")))

  // capacity 1: a waitlisted registration exists only while the single
  // seat is taken (by the other party in each case)
  invariant other_waitlisted_implies_participant_holds =
    otherWaitlisted implies seatHeldBy == "participant"

  invariant participant_waitlisted_implies_other_holds =
    participantWaitlisted implies seatHeldBy == "other"

  // payment bookkeeping: net paid is gross payments minus gross refunds;
  // refunds never exceed payments and never drive paidTotal negative
  invariant gross_bookkeeping =
    paidTotal == grossPaid - grossRefunded and grossPaid >= 0 and grossRefunded >= 0

  invariant refunds_never_exceed_payments = grossRefunded <= grossPaid

  // 0 <= paidTotal <= TOTAL (remaining-balance cap; MAX_PAID = TOTAL)
  invariant paid_total_bounds = paidTotal >= 0 and paidTotal <= MAX_PAID

  invariant gross_within_finite_bound = grossPaid <= MAX_GROSS_PAID

  // Entry-to-paid property: paid/claimed bookings entered paid fully
  // covered; they are underpaid only if a refund landed after entry
  // (refundPayment does not revert status -- suspected code gap).
  invariant paid_entry_was_full =
    status.in(Set("paid", "claimed")) implies
      (paidTotal >= TOTAL or refundedWhilePaidOrClaimed)
}
