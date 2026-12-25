// Phase 7 protocol -- occurrence reschedule/cancel outbox (Quint spec, small
// finite instance)
// =========================================================================
// Active scope (current code only):
//   convex/events/occurrences.ts
//     * updateOccurrence (408-575): only scheduled occurrences; reschedule of
//       an occurrence with linked active bookings using time-priced items is
//       rejected (483-521); flat booking lines are updated by the outbox
//       consumer, not this mutation; emits occurrence.rescheduled only when
//       window/changed fields changed (546-564).
//     * cancelOccurrence (769-874): idempotent no-op if already cancelled;
//       rejects if any linked org booking is paid/claimed or has net recorded
//       payments > 0 (782-806); cancels registrations (825-844), emits
//       occurrence.cancelled with notifyProfileIds (854-865).
//   convex/bookings/outbox.ts
//     * occurrence.rescheduled handler (483-622): updates bookingLines
//       startsAt/endsAt for linked non-cancelled/rejected bookings to payload
//       window, posts system message, cancels/reschedules booking reminders,
//       enqueues booking.rescheduled + direct-registration notifications; all
//       event-idempotency-keyed.
//     * occurrence.cancelled handler (623-740): cancels active linked bookings
//       stuck in pending/approved via transitionBooking (664-681), notifies
//       direct registrants not linked as booking participants (682-739).
//     * applyDomainEventInternal (861-908): consumedAt !== 0 -> skipped before
//       handler; after success sets consumedAt + attempts (901-906), so replay
//       performs no duplicate handler effects.
//   convex/bookings/lifecycle.ts
//     * EVENT_WORKFLOW transitions (125-177): pending/approved/completed/
//       cancelled/paid; system approved->paid; participant/staff cancel rules.
//     * transitionBooking (411-599): rejected self-approval, paid requires
//       full payment (458-463), terminal cancelled sets archivalDeadline
//       (532-543), emits booking.statusChanged / booking.cancelled (544-559),
//       auto-transitions fully prepaid pending->approved->paid (571-597).
//   convex/bookings/payments.ts
//     * recordPayment/confirmPayment (390-511)/recordPaymentRecord (219-388):
//       recorded/unverified; maybeTransitionPaid only attempts paid when
//       workflow allows (51-80): full payment on pending stays pending until
//       approval re-check; approved/completed full payment -> paid.
//   convex/bookings/bookings.ts: createBooking pins occurrence window on
//       linked lines (289-330 etc.); updateBookingStatus / transitionBookingStatus
//       delegate to lifecycle.
//   convex/schema.ts: rebuilt tables used above (bookings 612-655,
//       bookingLines 660-683, payments 692-713, occurrences 440-456,
//       eventTypes 359-405, catalog 532-579, files 582+).
//
// Removed legacy scope (archived, not model-checked here):
//   An earlier Part A modeled the temporary Phase 7 legacy backfill /
//   reconcile / cutover module (convex/migrations/phase7.ts + phase7MigrationMap).
//   That migration code and table were executed once on dev and then deleted
//   in Phase 7.4; keeping a model of deleted code as active verification
//   evidence was misleading, so Part A was removed from this spec. Historical
//   cutover evidence lives in docs/rebuild-progress.md.
//
// Finite instance (occurrence reschedule/cancel):
//   * ONE event occurrence with two finite windows W0=(10,20), W1=(30,40)
//     (ticks abstract epoch-ms; duration positive), status scheduled/cancelled.
//     ONE linked event booking (status pending/approved/completed/cancelled/
//     paid), its line window starts/ends, totalCents=100, recorded payment
//     0 or 100 (plus derived paid flag), one direct registrant (registered/
//     cancelled, distinct from linked booking participant), one outbox event
//     slot (idle/reschedulePending/rescheduleProcessed/cancelPending/
//     cancelProcessed), effect row counters (reschedule message=1, reminder=1,
//     reschedule notifications=2 [booking participant + direct registrant],
//     cancel notification=1 [direct registrant]), archivalDeadline bit for
//     cancelled booking.
//   * Pricing is fixed FLAT (so reschedule is allowed for the linked booking).
//     The code's time-priced reschedule rejection (occurrences.ts:483-521) is
//     intentionally omitted here (simplification, noted below).
//   * Actions: updateOccurrence(window) only while scheduled and outbox idle
//     (guards enforce changed window; emits queued reschedule event);
//     processReschedule (updates linked non-cancelled booking line window to
//     occurrence window, posts message + reminder + notifications, marks event
//     processed); cancelOccurrence (requires scheduled + outbox idle or
//     rescheduleProcessed [single-slot serialization], no recorded payment,
//     booking not paid; cancels direct registrant, queues cancel event);
//     processCancel (cancels linked pending/approved booking via workflow
//     transition, sets archivalDeadline, notifies direct registrant, marks
//     event processed); approveBooking (pending->approved or paid if already
//     fully prepaid, matching lifecycle.ts:571-597); completeBooking
//     (approved->completed); recordPayment (full payment 100; pending stays
//     pending, approved/completed auto-pay to paid; guarded to scheduled
//     occurrences -- see suspected gap below); processEventIdempotent
//     (replays processed reschedule/cancel handler with idempotent effects and
//     no duplicate notifications/cancellations).
//
// Deliberate simplifications:
//  1. Authz/policy/audit/timestamps/scheduled-function backoff, rate limits,
//     org/membership resolution, template/strings, file storage calls and
//     blob moderation lifecycle are omitted; actors/staff are implicit.
//  2. Time-priced reschedule rejection (occurrences.ts:483-521) is omitted:
//     all modeled reschedules use flat pricing; resource-capacity validation,
//     waitlist promotion, seat counts beyond the one direct registrant,
//     suspend/refund/void/claim flows, payment intents (Phase 6), and outbox
//     failure/retry/dead-letter are omitted.
//  3. Outbox serialization: at most one outbox event per occurrence (no
//     second update/cancel while pending; at most one reschedule per run;
//     reschedule only from idle, cancel from idle or after reschedule
//     processed). Real code can queue multiple events, but
//     processDomainEvents applies them per event id; the replayed-processed-
//     event path is modeled directly.
//  4. Review-found race (fixed in Phase 7 fix round): payments recorded after
//     cancelOccurrence but before the outbox cancel event were previously
//     accepted and could auto-pay an approved booking on a cancelled
//     occurrence. Post-fix code (recordPaymentRecord/confirmPayment/
//     createPaymentIntent) rejects bookings linked to a cancelled occurrence,
//     and the outbox also notifies participants of non-cancelable linked
//     bookings. This spec guards recordPayment with occStatus=="scheduled";
//     removing that guard in a /tmp mutant falsifies
//     cancelled_occurrence_never_has_recorded_payment /
//     no_paid_or_recorded_payment_active_booking_when_occurrence_cancelled.
//  5. Every action assigns every state variable (Quint 0.35 uniform updates).

module phase7_protocol {
  // ======================================================================
  // Occurrence reschedule/cancel protocol constants/helpers
  // ======================================================================
  pure val TotalCents = 100
  pure val Window0Start = 10
  pure val Window0End = 20
  pure val Window1Start = 30
  pure val Window1End = 40
  pure val Windows = Set(0, 1)

  pure val OccurrenceStatuses = Set("scheduled", "cancelled")
  pure val BookingStatuses = Set("pending", "approved", "completed", "cancelled", "paid")
  pure val RegistrantStatuses = Set("registered", "cancelled")
  pure val OutboxStates = Set(
    "idle", "reschedulePending", "rescheduleProcessed", "cancelPending", "cancelProcessed",
  )
  pure val EffectKeys = Set(
    "rescheduleMessages", "bookingReminders", "rescheduleNotifications", "cancelNotifications",
  )

  pure def winStart(w: int): int = if (w == 0) Window0Start else Window1Start
  pure def winEnd(w: int): int = if (w == 0) Window0End else Window1End
  pure def isWindowPair(startsAt: int, endsAt: int): bool =
    (startsAt == Window0Start and endsAt == Window0End) or
    (startsAt == Window1Start and endsAt == Window1End)
  pure def currentWindow(startsAt: int): int =
    if (startsAt == Window0Start) 0 else 1
  pure def isActiveBookingStatus(s: str): bool =
    s != "cancelled"

  // ======================================================================
  // State
  // ======================================================================
  var occurrenceStatus: str
  var occurrenceStartsAt: int
  var occurrenceEndsAt: int
  var bookingStatus: str
  var bookingStartsAt: int
  var bookingEndsAt: int
  var paymentCents: int
  var registrantStatus: str
  var outbox: str
  // effectCounts keys: rescheduleMessages, bookingReminders,
  // rescheduleNotifications, cancelNotifications
  var effectCounts: str -> int
  var archivalDeadlineSet: bool

  // ======================================================================
  // Initialization
  // ======================================================================
  action init = all {
    occurrenceStatus' = "scheduled",
    occurrenceStartsAt' = Window0Start,
    occurrenceEndsAt' = Window0End,
    bookingStatus' = "pending",
    bookingStartsAt' = Window0Start,
    bookingEndsAt' = Window0End,
    paymentCents' = 0,
    registrantStatus' = "registered",
    outbox' = "idle",
    effectCounts' = Map(
      "rescheduleMessages" -> 0,
      "bookingReminders" -> 0,
      "rescheduleNotifications" -> 0,
      "cancelNotifications" -> 0,
    ),
    archivalDeadlineSet' = false,
  }

  // ======================================================================
  // Actions
  // ======================================================================
  // updateOccurrence (flat price only): scheduled + outbox idle + window
  // actually changes; emits occurrence.rescheduled (queued).
  // NOTE: time-priced reschedule rejection (occurrences.ts:483-521) is
  // intentionally omitted because this finite instance fixes FLAT pricing.
  action updateOccurrence(w: int): bool = all {
    Windows.contains(w),
    occurrenceStatus == "scheduled",
    outbox == "idle",
    w != currentWindow(occurrenceStartsAt),
    occurrenceStartsAt' = winStart(w),
    occurrenceEndsAt' = winEnd(w),
    outbox' = "reschedulePending",
    occurrenceStatus' = occurrenceStatus,
    bookingStatus' = bookingStatus,
    bookingStartsAt' = bookingStartsAt,
    bookingEndsAt' = bookingEndsAt,
    paymentCents' = paymentCents,
    registrantStatus' = registrantStatus,
    effectCounts' = effectCounts,
    archivalDeadlineSet' = archivalDeadlineSet,
  }

  // occurrence.rescheduled outbox handler: patch linked non-cancelled booking
  // line window, post message, cancel+reschedule booking reminder, enqueue
  // booking.rescheduled + direct registration notifications, consumed marked.
  action processReschedule = all {
    outbox == "reschedulePending",
    occurrenceStatus == "scheduled",
    bookingStartsAt' =
      if (isActiveBookingStatus(bookingStatus)) occurrenceStartsAt else bookingStartsAt,
    bookingEndsAt' =
      if (isActiveBookingStatus(bookingStatus)) occurrenceEndsAt else bookingEndsAt,
    outbox' = "rescheduleProcessed",
    effectCounts' = effectCounts
      .set("rescheduleMessages", effectCounts.get("rescheduleMessages") + 1)
      .set("bookingReminders", effectCounts.get("bookingReminders") + 1)
      .set("rescheduleNotifications", effectCounts.get("rescheduleNotifications") + 2),
    occurrenceStatus' = occurrenceStatus,
    occurrenceStartsAt' = occurrenceStartsAt,
    occurrenceEndsAt' = occurrenceEndsAt,
    bookingStatus' = bookingStatus,
    paymentCents' = paymentCents,
    registrantStatus' = registrantStatus,
    archivalDeadlineSet' = archivalDeadlineSet,
  }

  // cancelOccurrence: scheduled, serialized outbox slot, no recorded payment,
  // linked booking not paid/claimed; cancels direct registrant immediately,
  // queues occurrence.cancelled.
  action cancelOccurrence = all {
    occurrenceStatus == "scheduled",
    outbox == "idle" or outbox == "rescheduleProcessed",
    paymentCents == 0,
    bookingStatus != "paid",
    occurrenceStatus' = "cancelled",
    registrantStatus' = "cancelled",
    outbox' = "cancelPending",
    occurrenceStartsAt' = occurrenceStartsAt,
    occurrenceEndsAt' = occurrenceEndsAt,
    bookingStatus' = bookingStatus,
    bookingStartsAt' = bookingStartsAt,
    bookingEndsAt' = bookingEndsAt,
    paymentCents' = paymentCents,
    effectCounts' = effectCounts,
    archivalDeadlineSet' = archivalDeadlineSet,
  }

  // occurrence.cancelled outbox handler: cancel linked pending/approved
  // booking via transition (sets archivalDeadline), notify direct registrant,
  // mark event consumed. Paid/completed bookings are skipped by transition
  // workflow (paid guarded upstream; completed stays completed).
  action processCancel = all {
    outbox == "cancelPending",
    occurrenceStatus == "cancelled",
    bookingStatus' =
      if (bookingStatus == "pending" or bookingStatus == "approved")
        "cancelled"
      else bookingStatus,
    archivalDeadlineSet' =
      if (bookingStatus == "pending" or bookingStatus == "approved")
        true
      else archivalDeadlineSet,
    effectCounts' = effectCounts.set(
      "cancelNotifications", effectCounts.get("cancelNotifications") + 1),
    outbox' = "cancelProcessed",
    occurrenceStatus' = occurrenceStatus,
    occurrenceStartsAt' = occurrenceStartsAt,
    occurrenceEndsAt' = occurrenceEndsAt,
    bookingStartsAt' = bookingStartsAt,
    bookingEndsAt' = bookingEndsAt,
    paymentCents' = paymentCents,
    registrantStatus' = registrantStatus,
  }

  // Staff pending -> approved; if already fully prepaid, lifecycle.ts:571-597
  // auto-transitions approved -> paid in the same transition.
  action approveBooking = all {
    bookingStatus == "pending",
    occurrenceStatus == "scheduled",
    bookingStatus' = if (paymentCents == TotalCents) "paid" else "approved",
    occurrenceStatus' = occurrenceStatus,
    occurrenceStartsAt' = occurrenceStartsAt,
    occurrenceEndsAt' = occurrenceEndsAt,
    bookingStartsAt' = bookingStartsAt,
    bookingEndsAt' = bookingEndsAt,
    paymentCents' = paymentCents,
    registrantStatus' = registrantStatus,
    outbox' = outbox,
    effectCounts' = effectCounts,
    archivalDeadlineSet' = archivalDeadlineSet,
  }

  // Staff approved -> completed.
  action completeBooking = all {
    bookingStatus == "approved",
    bookingStatus' = "completed",
    occurrenceStatus' = occurrenceStatus,
    occurrenceStartsAt' = occurrenceStartsAt,
    occurrenceEndsAt' = occurrenceEndsAt,
    bookingStartsAt' = bookingStartsAt,
    bookingEndsAt' = bookingEndsAt,
    paymentCents' = paymentCents,
    registrantStatus' = registrantStatus,
    outbox' = outbox,
    effectCounts' = effectCounts,
    archivalDeadlineSet' = archivalDeadlineSet,
  }

  // Full recorded payment (100 cents). pending stays pending (workflow denies
  // pending->paid); approved/completed auto-pay to paid. The occurrence-status
  // guard is the documented assumption closing the cancel/payment race gap.
  action recordPayment = all {
    occurrenceStatus == "scheduled",
    paymentCents == 0,
    bookingStatus == "pending" or bookingStatus == "approved" or bookingStatus == "completed",
    paymentCents' = TotalCents,
    bookingStatus' =
      if (bookingStatus == "approved" or bookingStatus == "completed")
        "paid"
      else bookingStatus,
    occurrenceStatus' = occurrenceStatus,
    occurrenceStartsAt' = occurrenceStartsAt,
    occurrenceEndsAt' = occurrenceEndsAt,
    bookingStartsAt' = bookingStartsAt,
    bookingEndsAt' = bookingEndsAt,
    registrantStatus' = registrantStatus,
    outbox' = outbox,
    effectCounts' = effectCounts,
    archivalDeadlineSet' = archivalDeadlineSet,
  }

  // Replay of an already-consumed outbox event: applyDomainEventInternal
  // skips before handler (outbox.ts:872), so no duplicate effects. Modeled by
  // re-applying the handler idempotently (set to already-once counts).
  action replayReschedule = all {
    outbox == "rescheduleProcessed",
    bookingStartsAt' =
      if (isActiveBookingStatus(bookingStatus)) occurrenceStartsAt else bookingStartsAt,
    bookingEndsAt' =
      if (isActiveBookingStatus(bookingStatus)) occurrenceEndsAt else bookingEndsAt,
    effectCounts' = effectCounts
      .set("rescheduleMessages", 1)
      .set("bookingReminders", 1)
      .set("rescheduleNotifications", 2),
    outbox' = outbox,
    occurrenceStatus' = occurrenceStatus,
    occurrenceStartsAt' = occurrenceStartsAt,
    occurrenceEndsAt' = occurrenceEndsAt,
    bookingStatus' = bookingStatus,
    paymentCents' = paymentCents,
    registrantStatus' = registrantStatus,
    archivalDeadlineSet' = archivalDeadlineSet,
  }

  action replayCancel = all {
    outbox == "cancelProcessed",
    bookingStatus' =
      if (bookingStatus == "pending" or bookingStatus == "approved")
        "cancelled"
      else bookingStatus,
    archivalDeadlineSet' =
      if (bookingStatus == "pending" or bookingStatus == "approved")
        true
      else archivalDeadlineSet,
    effectCounts' = effectCounts.set("cancelNotifications", 1),
    outbox' = outbox,
    occurrenceStatus' = occurrenceStatus,
    occurrenceStartsAt' = occurrenceStartsAt,
    occurrenceEndsAt' = occurrenceEndsAt,
    bookingStartsAt' = bookingStartsAt,
    bookingEndsAt' = bookingEndsAt,
    paymentCents' = paymentCents,
    registrantStatus' = registrantStatus,
  }

  action processEventIdempotent = any {
    replayReschedule,
    replayCancel,
  }

  // ======================================================================
  // Step
  // ======================================================================
  action step = any {
    {
      nondet w = Windows.oneOf()
      updateOccurrence(w)
    },
    processReschedule,
    cancelOccurrence,
    processCancel,
    approveBooking,
    completeBooking,
    recordPayment,
    processEventIdempotent,
  }

  // ======================================================================
  // Invariants
  // ======================================================================
  invariant occurrence_and_booking_state_valid =
    OccurrenceStatuses.contains(occurrenceStatus) and
    BookingStatuses.contains(bookingStatus) and
    RegistrantStatuses.contains(registrantStatus) and
    OutboxStates.contains(outbox) and
    EffectKeys.forall(k => effectCounts.get(k) >= 0) and
    isWindowPair(occurrenceStartsAt, occurrenceEndsAt) and
    isWindowPair(bookingStartsAt, bookingEndsAt) and
    (paymentCents == 0 or paymentCents == TotalCents)

  invariant payment_status_consistent =
    ((bookingStatus == "paid") implies paymentCents == TotalCents) and
    ((paymentCents == TotalCents) implies
      bookingStatus == "pending" or bookingStatus == "paid")

  invariant registrant_cancelled_with_occurrence =
    ((occurrenceStatus == "cancelled") implies registrantStatus == "cancelled") and
    ((occurrenceStatus == "scheduled") implies registrantStatus == "registered")

  // After occurrence.rescheduled is processed, every linked active
  // (non-cancelled) booking line window matches the occurrence window.
  invariant active_booking_window_matches_after_reschedule =
    (effectCounts.get("rescheduleMessages") == 1 and
      isActiveBookingStatus(bookingStatus)) implies (
      bookingStartsAt == occurrenceStartsAt and
      bookingEndsAt == occurrenceEndsAt
    )

  // Guard: cancellation cannot happen with a recorded payment or paid booking,
  // and the assumption closing the post-cancel payment race keeps this true.
  invariant cancelled_occurrence_never_has_recorded_payment =
    (occurrenceStatus == "cancelled") implies paymentCents == 0

  invariant no_paid_or_recorded_payment_active_booking_when_occurrence_cancelled =
    (occurrenceStatus == "cancelled") implies (
      bookingStatus != "paid" and
      not(paymentCents > 0 and bookingStatus != "cancelled")
    )

  // After occurrence.cancelled outbox event is processed, no linked
  // pending/approved booking remains.
  invariant cancelled_occurrence_no_active_booking_after_outbox =
    (outbox == "cancelProcessed") implies (
      occurrenceStatus == "cancelled" and
      bookingStatus != "pending" and
      bookingStatus != "approved"
    )

  // Replay idempotency: reschedule effects are all-or-none exact (1 message,
  // 1 reminder, 2 notifications) and cancel notifies the direct registrant
  // exactly once; replay cannot duplicate them.
  invariant reschedule_effects_idempotent =
    (effectCounts.get("rescheduleMessages") == 0 and
      effectCounts.get("bookingReminders") == 0 and
      effectCounts.get("rescheduleNotifications") == 0) or
    (effectCounts.get("rescheduleMessages") == 1 and
      effectCounts.get("bookingReminders") == 1 and
      effectCounts.get("rescheduleNotifications") == 2)

  invariant cancel_effects_idempotent =
    (effectCounts.get("cancelNotifications") == 0 and outbox != "cancelProcessed") or
    (effectCounts.get("cancelNotifications") == 1 and outbox == "cancelProcessed")

  invariant pending_events_have_no_effects_yet =
    ((outbox == "reschedulePending") implies (
      effectCounts.get("rescheduleMessages") == 0 and
      effectCounts.get("bookingReminders") == 0 and
      effectCounts.get("rescheduleNotifications") == 0
    )) and
    ((outbox == "cancelPending") implies
      effectCounts.get("cancelNotifications") == 0)

  // archivalDeadline is set exactly for terminal cancelled bookings in this
  // finite status subset (lifecycle.ts:532-543).
  invariant archival_deadline_iff_cancelled_booking =
    archivalDeadlineSet == (bookingStatus == "cancelled")
}
