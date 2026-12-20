// Phase 6 protocol -- comms product + money/platform (Quint spec)
// =========================================================================
// Sources modeled (branch rebuild/backend-v2):
//   convex/bookings/paymentIntents.ts  createPaymentIntent (self or
//                                      payment.record, positive integer
//                                      amount, booking pending/approved/
//                                      completed, cap using committed
//                                      payments + open requiresAction
//                                      reservations), cancelPaymentIntent
//                                      (booking participant/intent creator or
//                                      payment.record, requiresAction ->
//                                      cancelled), settlePaymentIntent
//                                      (internal; requiresAction -> succeeded
//                                      via recordPaymentRecord, idempotent
//                                      early return on succeeded), fail (internal;
//                                      requiresAction -> failed).
//   convex/bookings/payments.ts        recordPaymentRecord (replay/reference
//                                      dedup and remaining cap incl. open
//                                      intents excluding the settling intent),
//                                      recomputeTotalPaid (only recorded rows),
//                                      maybeTransitionPaid (system transition to
//                                      paid when totalPaid >= total and the
//                                      workflow allows).
//   convex/bookings/lifecycle.ts       EVENT_WORKFLOW transitions used for the
//                                      one booking: pending->approved,
//                                      approved->pending/completed,
//                                      completed->approved, paid->completed;
//                                      system approved/completed -> paid.
//   convex/notify/preferences.ts       getPreferencesFor defaults false/false,
//                                      setMyNotificationPreferences upsert.
//   convex/notify/announcements.ts     sendAnnouncement: session.manage,
//                                      occurrence not cancelled, single
//                                      announcement row, eligible active
//                                      seat-holding member recipients, skip
//                                      opted-out at SEND time, enqueue key
//                                      ["announcement", announcementId,
//                                      participantId], recipientCount.
//   convex/notify/queue.ts             enqueueNotification org+idempotencyKey
//                                      dedup, deliverDueNotifications opt-out
//                                      check cancels pending reminder/
//                                      announcement rows before delivery,
//                                      otherwise pending -> sent.
//   convex/notify/reminders.ts         scheduleReminders / dispatchDueReminders
//                                      (recipient opt-out cancels the reminder
//                                      without enqueueing; notification key
//                                      ["reminder-notification", reminderId]).
//   convex/webhooks/endpoints.ts       create/update endpoint active flag,
//                                      event subscription "*" / event type.
//   convex/webhooks/delivery.ts        recordWebhookDeliveryResult: finalized
//                                      delivered/deadLetter early return,
//                                      attempts+1, failure deadLetter at
//                                      MAX_DELIVERY_ATTEMPTS=5, delivered on
//                                      success; worker checks endpoint.active
//                                      and forces failure when inactive.
//   convex/bookings/outbox.ts          applyDomainEventInternal +
//                                      enqueueWebhookDeliveriesForEvent:
//                                      one delivery row per (eventId,
//                                      endpointId) via by_event_endpoint check,
//                                      inactive endpoints skipped, handler
//                                      replay does not duplicate rows.
//   shared/paymentProvider.ts          PAYMENT_INTENT_STATUSES/transitions,
//                                      provider -> mode ("manual"->other,
//                                      "stub"->card), remaining cap helper.
//   shared/webhook.ts                  signature semantics abstracted (pure
//                                      crypto kernel tested elsewhere).
//   convex/schema.ts                   Phase 6 tables (paymentIntents,
//                                      commsAnnouncements, notificationPreferences,
//                                      webhookEndpoints, webhookDeliveries) plus
//                                      payments/notifications/reminders.
//
// Finite instance:
//   * ONE organization, ONE booking totalCents=100 (event kind). Actors:
//     user 0 = staff tier (payment.record, session.manage, booking.manage),
//     user 1 = booking participant/owner (recipient), user 2 = other member
//     (denied staff/owner operations; disabled guards exercise no transitions).
//     Staff/user1/user2 accounts and memberships are active; suspension and
//     cross-org isolation are omitted (tested by integration tests).
//   * Payment intents: TWO reusable slots representing the paymentIntents
//     table. Amounts are {40,60,100}; slot statuses none/requiresAction/
//     succeeded/failed/cancelled. Failed/cancelled rows release their amount
//     and are abstracted to status only (amount reset to 0; real row keeps a
//     positive amount that no longer counts in committed/reserved totals).
//     settledPaymentRows tracks the count of payment rows written per intent
//     (reachable values 0/1; a duplicate-settlement replay mutant reaches 2
//     and falsifies the exactly-once invariant). committedCents is the sum of
//     succeeded intent amounts (= recorded settlement payments; no manual
//     unverified/void/refund rows are modeled in this phase). Booking status
//     starts pending; staff moves through the event workflow states pending/
//     approved/completed (plus paid->completed); payment settlement auto-pays
//     only from approved/completed when the resulting recorded total covers
//     totalCents, mirroring maybeTransitionPaid. Auto-paid on a pending booking
//     is denied by the workflow (booking stays pending with full recorded
//     total); no payment-triggered re-evaluation happens on a later staff
//     status transition, matching the code.
//   * Notifications/comms: ONE recipient (user 1, active member with a fixed
//     active seat-holding registration); user 0 is staff/sender and not
//     eligible. ONE announcement slot (announcement id 0) and ONE reminder
//     slot are modeled; repeated identical announcements with distinct
//     announcement ids are omitted (each new id is a fresh key), while the
//     idempotent-enqueue action models retry/dedup on the existing key.
//     Notification state is encoded in announcementState/reminderState:
//     announcement none/skipped/pending/sent/cancelled; reminder
//     none/scheduled/cancelled/dispatchedPending/dispatchedSent/
//     dispatchedCancelled. notificationRows counts created rows per key
//     category (reachable 0/1; a duplicate-enqueue mutant reaches 2 and
//     falsifies the no-duplicate-key invariant). Preferences apply to the
//     recipient only. Faithful to the code: sendAnnouncement skips an
//     announcements-opted-out recipient at send time (announcementState
//     "skipped", no row); if a user opts out after a row was enqueued,
//     deliverNotification cancels it (never sent). dispatchReminder cancels
//     the reminder without enqueueing a notification when remindersOptOut is
//     true; if opt-out happens after dispatch, delivery cancels the pending
//     reminder notification. optOutViolation is a history bit (always false)
//     proving no notification is created/enqueued/sent while its category is
//     opted out; an opt-out after a notification was already sent does not
//     retroactively cancel it (the state may legitimately be sent with
//     current opt-out true).
//   * Webhooks: ONE endpoint (events=["*"], active toggle) and ONE fixed
//     domain event id ("ev0"). deliveryPhase none/pending/failed/delivered/
//     deadLetter with deliveryAttempts 0..5, lastAttemptSuccess, and
//     deliveryRows (0/1 row count per eventId+endpointId). fanoutEvent models
//     enqueueWebhookDeliveriesForEvent and may run repeatedly (replay/retry):
//     it creates a pending row only when no row exists and the endpoint is
//     active; replay with an existing row or an inactive endpoint is a no-op
//     (an inactive endpoint later re-enabled may create on a later replay).
//     attemptDelivery models the worker + recordWebhookDeliveryResult:
//     attempts increments; success -> delivered/finalized; failure at fifth
//     attempt -> deadLetter; failure before fifth -> failed; success requires
//     an active endpoint (worker forces failure when inactive). Calling the
//     result recorder on an already delivered/deadLetter row is an idempotent
//     no-op abstracted as not adding further attempts/rows. Backoff timing and
//     due/nextAttemptAt availability are omitted (task-optional simple
//     abstraction): pending/failed rows are always retryable. Signing/body
//     crypto is pure kernel tested elsewhere and abstracted away.
//   * Known code behavior recorded for the Phase 6 report (not spec
//     counterexamples): sendAnnouncement skips opt-out at send
//     (announcements.ts:91) AND queue delivery cancels opt-out
//     (queue.ts:295-314); a full payment on a pending booking does not
//     transition to paid (payments.ts:63-68 workflow denial) and a later
//     staff pending->approved transition (bookings.ts:656 / lifecycle.ts:440)
//     has no paid re-check.
//
// Deliberate simplifications:
//  1. Authz wrappers, rate limits, audit rows, templates/rendering, payload
//     strings, quiet hours, timestamps, DTO privacy/pagination and org
//     membership/suspension checks are omitted. Actors collapse to
//     staff/owner/other; allowed actions encode policy guards.
//  2. Payment validity checks for positive safe integer cents and provider
//     enum schema are collapsed to amount in {40,60,100}; externalRef and
//     provider->mode strings are omitted. Manual recordPayment, refundPayment,
//     confirmPayment (unverified/void rows) and booking rejected/cancelled/
//     claimed are omitted; committed is settlement-recorded net only.
//  3. Announcement title/message validation, occurrence exclusion of
//     cancelled (fixed active occurrence), multiple recipients/statuses,
//     suspended profiles, non-member skip, template quiet-hours deferral and
//     notification attempts/dead-letter are omitted. One announcement slot
//     and one reminder slot keep TLC finite; reminder scheduling is single-
//     shot (no reschedule after cancellation) and cancelRemindersForAggregate
//     is omitted.
//  4. Webhook endpoints validation/secrets/registration/update/delete and
//     event-type filters ("*" fixed), endpoint deletion cascades, outbox
//     event attempts/dead-letter and backoff timestamps are omitted.
//  5. Ghost bits ghostOk/optOutViolation/webhookViolation are history checks
//     (always false/true in the correct model) so a mutant flipping guards or
//     opt-out/fanout behavior falsifies a named invariant.
//  6. Every action assigns every state variable (Quint 0.35 uniform updates).

// Post-review hardening (not modeled above; behavior-preserving for the
// modeled invariants): webhook URL SSRF validation (https-only, private/
// loopback/link-local blocked) + manual redirects + 10s timeout; signed body
// envelope carries eventType/eventId/deliveryId; verifyWebhookSignature
// requires nowSeconds with +/-300s freshness; delivery rows use claim/lease
// (leaseUntil) with fair pending/failed quotas; payment intents carry a
// 15-minute expiresAt (expired open intents do not reserve balance); new
// "webhooks.manage" policy (owner/admin) for endpoint management; secret
// rotation + strength checks; occurrence cancel/archive cancels queued
// occurrence notifications; outbox backoff uses prior attempt count; a fully
// paid booking auto-transitions pending->approved->paid where the workflow
// allows system paid entry (event/resource kinds).

module phase6_protocol {
  // ----- finite instance parameters -----------------------------------------
  pure val TotalCents = 100
  pure val PaymentAmounts = Set(40, 60, 100)
  pure val IntentSlots = Set(0, 1)
  pure val IntentStatusValues = Set("none", "requiresAction", "succeeded", "failed", "cancelled")
  pure val BookingStatusValues = Set("pending", "approved", "completed", "paid")

  pure val Actors = Set(0, 1, 2)
  pure val StaffActor = 0
  pure val OwnerActor = 1
  pure val RecipientActor = 1
  pure val Bools = Set(true, false)

  pure val AnnouncementStateValues = Set("none", "skipped", "pending", "sent", "cancelled")
  pure val ReminderStateValues = Set(
    "none", "scheduled", "cancelled", "dispatchedPending",
    "dispatchedSent", "dispatchedCancelled",
  )
  pure val NotificationCategories = Set("announcement", "reminder")

  pure val WebhookPhaseValues = Set("none", "pending", "failed", "delivered", "deadLetter")
  pure val MaxDeliveryAttempts = 5

  // ----- pure helpers -------------------------------------------------------
  pure def isStaff(a: int): bool = a == StaffActor

  pure def isSelfParticipant(a: int): bool = a == OwnerActor

  pure def bookingAcceptsPayments(b: str): bool =
    b == "pending" or b == "approved" or b == "completed"

  // Event-booking workflow staff transitions modeled in this instance
  // (lifecycle.ts EVENT_WORKFLOW). System -> paid is handled by settleIntent.
  pure def allowedStaffBookingTransition(fromStatus: str, toStatus: str): bool =
    (fromStatus == "pending" and toStatus == "approved") or
    (fromStatus == "approved" and toStatus == "pending") or
    (fromStatus == "approved" and toStatus == "completed") or
    (fromStatus == "completed" and toStatus == "approved") or
    (fromStatus == "paid" and toStatus == "completed")

  pure def committedCents(statuses: int -> str, amounts: int -> int): int =
    IntentSlots.fold(0, (acc, s) =>
      if (statuses.get(s) == "succeeded") acc + amounts.get(s) else acc)

  pure def reservedCents(statuses: int -> str, amounts: int -> int): int =
    IntentSlots.fold(0, (acc, s) =>
      if (statuses.get(s) == "requiresAction") acc + amounts.get(s) else acc)

  pure def intentHasAmount(status: str): bool =
    status == "requiresAction" or status == "succeeded"

  pure def announcementNotifExists(state: str): bool =
    state == "pending" or state == "sent" or state == "cancelled"

  pure def reminderNotifExists(state: str): bool =
    state == "dispatchedPending" or state == "dispatchedSent" or
    state == "dispatchedCancelled"

  // Code-faithful decision helpers. Mutating these to violate opt-out or
  // endpoint-active behavior flips the violation history bits.
  pure def announcementSendState(optedOut: bool): str =
    if (optedOut) "skipped" else "pending"

  pure def announcementDeliveryState(optedOut: bool): str =
    if (optedOut) "cancelled" else "sent"

  pure def reminderDispatchState(optedOut: bool): str =
    if (optedOut) "cancelled" else "dispatchedPending"

  pure def reminderDeliveryState(optedOut: bool): str =
    if (optedOut) "dispatchedCancelled" else "dispatchedSent"

  pure def fanoutCreatesDelivery(endpointActive: bool, existingRows: int): bool =
    endpointActive and existingRows == 0

  pure def attemptIncrementsInactive(success: bool, endpointActive: bool): bool =
    success and not(endpointActive)

  pure def canAttemptDelivery(phase: str): bool =
    phase == "pending" or phase == "failed"

  pure def nextAttemptCount(attempts: int): int = attempts + 1

  pure def nextDeliveryPhase(success: bool, newAttempts: int): str =
    if (success) "delivered"
    else if (newAttempts >= MaxDeliveryAttempts) "deadLetter"
    else "failed"

  // ----- state --------------------------------------------------------------
  // Payment intents + one booking.
  var bookingStatus: str
  var intentStatus: int -> str
  var intentAmount: int -> int
  var settledPaymentRows: int -> int

  // Notification preferences (recipient role 1), announcement/reminder
  // lifecycle, per-category notification row counts.
  var announcementsOptOut: bool
  var remindersOptOut: bool
  var announcementState: str
  var reminderState: str
  var notificationRows: str -> int

  // Webhook endpoint + one event (eventId "ev0", endpointId "ep0").
  var endpointActive: bool
  var deliveryPhase: str
  var deliveryAttempts: int
  var deliveryRows: int
  var lastAttemptSuccess: bool

  // History/ghost checks (always false in the correct model).
  var optOutViolation: bool
  var webhookViolation: bool
  var ghostOk: bool

  // ----- initialization -----------------------------------------------------
  action init = all {
    bookingStatus' = "pending",
    intentStatus' = IntentSlots.mapBy(_ => "none"),
    intentAmount' = IntentSlots.mapBy(_ => 0),
    settledPaymentRows' = IntentSlots.mapBy(_ => 0),
    announcementsOptOut' = false,
    remindersOptOut' = false,
    announcementState' = "none",
    reminderState' = "none",
    notificationRows' = Map("announcement" -> 0, "reminder" -> 0),
    endpointActive' = true,
    deliveryPhase' = "none",
    deliveryAttempts' = 0,
    deliveryRows' = 0,
    lastAttemptSuccess' = false,
    optOutViolation' = false,
    webhookViolation' = false,
    ghostOk' = true,
  }

  // ----- payment intent actions ---------------------------------------------
  // createPaymentIntent: self participant or staff with payment.record;
  // booking pending/approved/completed; positive amount from {40,60,100};
  // committed + existing open reservations + amount <= total; slot reuse only
  // when none/failed/cancelled (failed/cancelled had no payment row).
  action createIntent(a: int, s: int, amt: int): bool = all {
    Actors.contains(a),
    IntentSlots.contains(s),
    isStaff(a) or isSelfParticipant(a),
    BookingStatusValues.contains(bookingStatus),
    bookingAcceptsPayments(bookingStatus),
    IntentStatusValues.contains(intentStatus.get(s)),
    intentStatus.get(s) == "none" or
      intentStatus.get(s) == "failed" or
      intentStatus.get(s) == "cancelled",
    settledPaymentRows.get(s) == 0,
    PaymentAmounts.contains(amt),
    committedCents(intentStatus, intentAmount) +
      reservedCents(intentStatus, intentAmount) + amt <= TotalCents,
    bookingStatus' = bookingStatus,
    intentStatus' = intentStatus.set(s, "requiresAction"),
    intentAmount' = intentAmount.set(s, amt),
    settledPaymentRows' = settledPaymentRows.set(s, 0),
    announcementsOptOut' = announcementsOptOut,
    remindersOptOut' = remindersOptOut,
    announcementState' = announcementState,
    reminderState' = reminderState,
    notificationRows' = notificationRows,
    endpointActive' = endpointActive,
    deliveryPhase' = deliveryPhase,
    deliveryAttempts' = deliveryAttempts,
    deliveryRows' = deliveryRows,
    lastAttemptSuccess' = lastAttemptSuccess,
    optOutViolation' = optOutViolation,
    webhookViolation' = webhookViolation,
    ghostOk' = (ghostOk and
      (isStaff(a) or isSelfParticipant(a)) and
      bookingAcceptsPayments(bookingStatus) and
      PaymentAmounts.contains(amt) and
      (intentStatus.get(s) == "none" or
       intentStatus.get(s) == "failed" or
       intentStatus.get(s) == "cancelled") and
      committedCents(intentStatus, intentAmount) +
        reservedCents(intentStatus, intentAmount) + amt <= TotalCents),
  }

  // cancelPaymentIntent: owner (booking participant or creator) or staff;
  // requiresAction -> cancelled; releases reservation.
  action cancelIntent(a: int, s: int): bool = all {
    Actors.contains(a),
    IntentSlots.contains(s),
    isStaff(a) or isSelfParticipant(a),
    IntentStatusValues.contains(intentStatus.get(s)),
    intentStatus.get(s) == "requiresAction",
    bookingStatus' = bookingStatus,
    intentStatus' = intentStatus.set(s, "cancelled"),
    intentAmount' = intentAmount.set(s, 0),
    settledPaymentRows' = settledPaymentRows.set(s, 0),
    announcementsOptOut' = announcementsOptOut,
    remindersOptOut' = remindersOptOut,
    announcementState' = announcementState,
    reminderState' = reminderState,
    notificationRows' = notificationRows,
    endpointActive' = endpointActive,
    deliveryPhase' = deliveryPhase,
    deliveryAttempts' = deliveryAttempts,
    deliveryRows' = deliveryRows,
    lastAttemptSuccess' = lastAttemptSuccess,
    optOutViolation' = optOutViolation,
    webhookViolation' = webhookViolation,
    ghostOk' = (ghostOk and
      (isStaff(a) or isSelfParticipant(a)) and
      intentStatus.get(s) == "requiresAction"),
  }

  // settlePaymentIntent (internal system): requiresAction -> succeeded;
  // recordPaymentRecord accepts booking pending/approved/completed and the
  // remaining cap holds (own reservation is excluded/consummated); one
  // recorded payment row is written; maybeTransitionPaid moves approved/
  // completed to paid when recorded total covers totalCents.
  action settleIntent(s: int): bool = all {
    IntentSlots.contains(s),
    IntentStatusValues.contains(intentStatus.get(s)),
    intentStatus.get(s) == "requiresAction",
    settledPaymentRows.get(s) == 0,
    BookingStatusValues.contains(bookingStatus),
    bookingAcceptsPayments(bookingStatus),
    committedCents(intentStatus, intentAmount) +
      reservedCents(intentStatus, intentAmount) <= TotalCents,
    bookingStatus' =
      if (committedCents(intentStatus.set(s, "succeeded"), intentAmount) >= TotalCents and
          (bookingStatus == "approved" or bookingStatus == "completed"))
        "paid"
      else bookingStatus,
    intentStatus' = intentStatus.set(s, "succeeded"),
    intentAmount' = intentAmount,
    settledPaymentRows' = settledPaymentRows.set(s, 1),
    announcementsOptOut' = announcementsOptOut,
    remindersOptOut' = remindersOptOut,
    announcementState' = announcementState,
    reminderState' = reminderState,
    notificationRows' = notificationRows,
    endpointActive' = endpointActive,
    deliveryPhase' = deliveryPhase,
    deliveryAttempts' = deliveryAttempts,
    deliveryRows' = deliveryRows,
    lastAttemptSuccess' = lastAttemptSuccess,
    optOutViolation' = optOutViolation,
    webhookViolation' = webhookViolation,
    ghostOk' = (ghostOk and
      intentStatus.get(s) == "requiresAction" and
      settledPaymentRows.get(s) == 0 and
      bookingAcceptsPayments(bookingStatus) and
      committedCents(intentStatus, intentAmount) +
        reservedCents(intentStatus, intentAmount) <= TotalCents),
  }

  // Idempotent replay of settlePaymentIntent on an already succeeded intent:
  // returns the existing settled payment id, writes no second payment row,
  // and leaves all durable state unchanged.
  action replaySettle(s: int): bool = all {
    IntentSlots.contains(s),
    IntentStatusValues.contains(intentStatus.get(s)),
    intentStatus.get(s) == "succeeded",
    settledPaymentRows.get(s) == 1,
    bookingStatus' = bookingStatus,
    intentStatus' = intentStatus,
    intentAmount' = intentAmount,
    settledPaymentRows' = settledPaymentRows,
    announcementsOptOut' = announcementsOptOut,
    remindersOptOut' = remindersOptOut,
    announcementState' = announcementState,
    reminderState' = reminderState,
    notificationRows' = notificationRows,
    endpointActive' = endpointActive,
    deliveryPhase' = deliveryPhase,
    deliveryAttempts' = deliveryAttempts,
    deliveryRows' = deliveryRows,
    lastAttemptSuccess' = lastAttemptSuccess,
    optOutViolation' = optOutViolation,
    webhookViolation' = webhookViolation,
    ghostOk' = (ghostOk and
      intentStatus.get(s) == "succeeded" and
      settledPaymentRows.get(s) == 1),
  }

  // failPaymentIntent (internal): requiresAction -> failed; releases reserve.
  action failIntent(s: int): bool = all {
    IntentSlots.contains(s),
    IntentStatusValues.contains(intentStatus.get(s)),
    intentStatus.get(s) == "requiresAction",
    bookingStatus' = bookingStatus,
    intentStatus' = intentStatus.set(s, "failed"),
    intentAmount' = intentAmount.set(s, 0),
    settledPaymentRows' = settledPaymentRows.set(s, 0),
    announcementsOptOut' = announcementsOptOut,
    remindersOptOut' = remindersOptOut,
    announcementState' = announcementState,
    reminderState' = reminderState,
    notificationRows' = notificationRows,
    endpointActive' = endpointActive,
    deliveryPhase' = deliveryPhase,
    deliveryAttempts' = deliveryAttempts,
    deliveryRows' = deliveryRows,
    lastAttemptSuccess' = lastAttemptSuccess,
    optOutViolation' = optOutViolation,
    webhookViolation' = webhookViolation,
    ghostOk' = (ghostOk and
      intentStatus.get(s) == "requiresAction"),
  }

  // Staff transition on the booking (EVENT_WORKFLOW subset): pending<->
  // approved, approved<->completed, paid->completed. No auto-paid recheck.
  action staffTransitionBooking(a: int, toStatus: str): bool = all {
    Actors.contains(a),
    isStaff(a),
    BookingStatusValues.contains(bookingStatus),
    BookingStatusValues.contains(toStatus),
    allowedStaffBookingTransition(bookingStatus, toStatus),
    bookingStatus' = toStatus,
    intentStatus' = intentStatus,
    intentAmount' = intentAmount,
    settledPaymentRows' = settledPaymentRows,
    announcementsOptOut' = announcementsOptOut,
    remindersOptOut' = remindersOptOut,
    announcementState' = announcementState,
    reminderState' = reminderState,
    notificationRows' = notificationRows,
    endpointActive' = endpointActive,
    deliveryPhase' = deliveryPhase,
    deliveryAttempts' = deliveryAttempts,
    deliveryRows' = deliveryRows,
    lastAttemptSuccess' = lastAttemptSuccess,
    optOutViolation' = optOutViolation,
    webhookViolation' = webhookViolation,
    ghostOk' = (ghostOk and
      isStaff(a) and
      allowedStaffBookingTransition(bookingStatus, toStatus)),
  }

  // ----- notification / announcement / preference actions -------------------
  // setMyNotificationPreferences: recipient sets own booleans (staff prefs
  // are not used by the one recipient and stay default false).
  action setPrefs(a: int, remindersValue: bool, announcementsValue: bool): bool = all {
    Actors.contains(a),
    a == RecipientActor,
    Bools.contains(remindersValue),
    Bools.contains(announcementsValue),
    bookingStatus' = bookingStatus,
    intentStatus' = intentStatus,
    intentAmount' = intentAmount,
    settledPaymentRows' = settledPaymentRows,
    announcementsOptOut' = announcementsValue,
    remindersOptOut' = remindersValue,
    announcementState' = announcementState,
    reminderState' = reminderState,
    notificationRows' = notificationRows,
    endpointActive' = endpointActive,
    deliveryPhase' = deliveryPhase,
    deliveryAttempts' = deliveryAttempts,
    deliveryRows' = deliveryRows,
    lastAttemptSuccess' = lastAttemptSuccess,
    optOutViolation' = optOutViolation,
    webhookViolation' = webhookViolation,
    ghostOk' = (ghostOk and
      a == RecipientActor and
      Bools.contains(remindersValue) and
      Bools.contains(announcementsValue)),
  }

  // sendAnnouncement: staff only, one announcement slot, occurrence active
  // (fixed); active eligible member recipient. Actual code skips opted-out
  // recipient before enqueue (announcements.ts:91), so no notification row is
  // created and the state records "skipped" (recipientCount 0).
  action sendAnnouncement(a: int): bool = all {
    Actors.contains(a),
    isStaff(a),
    announcementState == "none",
    announcementSendState(announcementsOptOut) != "none",
    bookingStatus' = bookingStatus,
    intentStatus' = intentStatus,
    intentAmount' = intentAmount,
    settledPaymentRows' = settledPaymentRows,
    announcementsOptOut' = announcementsOptOut,
    remindersOptOut' = remindersOptOut,
    announcementState' = announcementSendState(announcementsOptOut),
    reminderState' = reminderState,
    notificationRows' = notificationRows.set("announcement", (if (announcementNotifExists(announcementSendState(announcementsOptOut))) 1 else 0)),
    endpointActive' = endpointActive,
    deliveryPhase' = deliveryPhase,
    deliveryAttempts' = deliveryAttempts,
    deliveryRows' = deliveryRows,
    lastAttemptSuccess' = lastAttemptSuccess,
    optOutViolation' = (optOutViolation or
      (announcementsOptOut and announcementSendState(announcementsOptOut) != "skipped")),
    webhookViolation' = webhookViolation,
    ghostOk' = (ghostOk and isStaff(a) and announcementState == "none"),
  }

  // enqueueAnnouncementNotification: idempotent enqueue retry on the existing
  // announcement key ["announcement", announcementId, participantId]. If a
  // row already exists this is a no-op; a skipped announcement has no row and
  // remains skipped while its recipient is opted out. The action itself
  // writes no new row in the correct model (mutant duplicate -> rows=2).
  action enqueueAnnouncementNotification = all {
    announcementState != "none",
    bookingStatus' = bookingStatus,
    intentStatus' = intentStatus,
    intentAmount' = intentAmount,
    settledPaymentRows' = settledPaymentRows,
    announcementsOptOut' = announcementsOptOut,
    remindersOptOut' = remindersOptOut,
    announcementState' = announcementState,
    reminderState' = reminderState,
    notificationRows' = notificationRows,
    endpointActive' = endpointActive,
    deliveryPhase' = deliveryPhase,
    deliveryAttempts' = deliveryAttempts,
    deliveryRows' = deliveryRows,
    lastAttemptSuccess' = lastAttemptSuccess,
    optOutViolation' = optOutViolation,
    webhookViolation' = webhookViolation,
    ghostOk' = (ghostOk and announcementState != "none"),
  }

  // deliverDueNotifications: pending due notification -> cancelled if its
  // category is opted out, else sent. Rows unchanged; cancelled never sent.
  action deliverNotification(kind: str): bool = all {
    NotificationCategories.contains(kind),
    ((kind == "announcement" and announcementState == "pending") or
     (kind == "reminder" and reminderState == "dispatchedPending")),
    bookingStatus' = bookingStatus,
    intentStatus' = intentStatus,
    intentAmount' = intentAmount,
    settledPaymentRows' = settledPaymentRows,
    announcementsOptOut' = announcementsOptOut,
    remindersOptOut' = remindersOptOut,
    announcementState' =
      if (kind == "announcement")
        announcementDeliveryState(announcementsOptOut)
      else announcementState,
    reminderState' =
      if (kind == "reminder")
        reminderDeliveryState(remindersOptOut)
      else reminderState,
    notificationRows' = notificationRows,
    endpointActive' = endpointActive,
    deliveryPhase' = deliveryPhase,
    deliveryAttempts' = deliveryAttempts,
    deliveryRows' = deliveryRows,
    lastAttemptSuccess' = lastAttemptSuccess,
    optOutViolation' = (optOutViolation or
      (kind == "announcement" and announcementsOptOut and
        announcementDeliveryState(announcementsOptOut) == "sent") or
      (kind == "reminder" and remindersOptOut and
        reminderDeliveryState(remindersOptOut) == "dispatchedSent")),
    webhookViolation' = webhookViolation,
    ghostOk' = (ghostOk and
      NotificationCategories.contains(kind) and
      ((kind == "announcement" and announcementState == "pending") or
       (kind == "reminder" and reminderState == "dispatchedPending"))),
  }

  // scheduleReminders: internal; creates the single scheduled reminder row.
  action scheduleReminder = all {
    reminderState == "none",
    bookingStatus' = bookingStatus,
    intentStatus' = intentStatus,
    intentAmount' = intentAmount,
    settledPaymentRows' = settledPaymentRows,
    announcementsOptOut' = announcementsOptOut,
    remindersOptOut' = remindersOptOut,
    announcementState' = announcementState,
    reminderState' = "scheduled",
    notificationRows' = notificationRows.set("reminder", 0),
    endpointActive' = endpointActive,
    deliveryPhase' = deliveryPhase,
    deliveryAttempts' = deliveryAttempts,
    deliveryRows' = deliveryRows,
    lastAttemptSuccess' = lastAttemptSuccess,
    optOutViolation' = optOutViolation,
    webhookViolation' = webhookViolation,
    ghostOk' = (ghostOk and reminderState == "none"),
  }

  // dispatchDueReminders: scheduled; if remindersOptOut the reminder is
  // cancelled without enqueueing a notification; otherwise dispatched and a
  // pending reminder.notification row is created.
  action dispatchReminder = all {
    reminderState == "scheduled",
    bookingStatus' = bookingStatus,
    intentStatus' = intentStatus,
    intentAmount' = intentAmount,
    settledPaymentRows' = settledPaymentRows,
    announcementsOptOut' = announcementsOptOut,
    remindersOptOut' = remindersOptOut,
    announcementState' = announcementState,
    reminderState' = reminderDispatchState(remindersOptOut),
    notificationRows' = notificationRows.set("reminder", (if (reminderNotifExists(reminderDispatchState(remindersOptOut))) 1 else 0)),
    endpointActive' = endpointActive,
    deliveryPhase' = deliveryPhase,
    deliveryAttempts' = deliveryAttempts,
    deliveryRows' = deliveryRows,
    lastAttemptSuccess' = lastAttemptSuccess,
    optOutViolation' = (optOutViolation or
      (remindersOptOut and reminderDispatchState(remindersOptOut) != "cancelled")),
    webhookViolation' = webhookViolation,
    ghostOk' = (ghostOk and reminderState == "scheduled"),
  }

  // ----- webhook endpoint / delivery actions --------------------------------
  // updateWebhookEndpoint active flag (staff session.manage).
  action setEndpointActive(a: int, active: bool): bool = all {
    Actors.contains(a),
    isStaff(a),
    Bools.contains(active),
    bookingStatus' = bookingStatus,
    intentStatus' = intentStatus,
    intentAmount' = intentAmount,
    settledPaymentRows' = settledPaymentRows,
    announcementsOptOut' = announcementsOptOut,
    remindersOptOut' = remindersOptOut,
    announcementState' = announcementState,
    reminderState' = reminderState,
    notificationRows' = notificationRows,
    endpointActive' = active,
    deliveryPhase' = deliveryPhase,
    deliveryAttempts' = deliveryAttempts,
    deliveryRows' = deliveryRows,
    lastAttemptSuccess' = lastAttemptSuccess,
    optOutViolation' = optOutViolation,
    webhookViolation' = webhookViolation,
    ghostOk' = (ghostOk and isStaff(a) and Bools.contains(active)),
  }

  // enqueueWebhookDeliveriesForEvent (outbox apply/replay): for event "ev0"
  // and endpoint "ep0", create exactly one pending row iff endpoint active and
  // no row exists; replay with existing row or inactive endpoint no-ops.
  action fanoutEvent = all {
    bookingStatus' = bookingStatus,
    intentStatus' = intentStatus,
    intentAmount' = intentAmount,
    settledPaymentRows' = settledPaymentRows,
    announcementsOptOut' = announcementsOptOut,
    remindersOptOut' = remindersOptOut,
    announcementState' = announcementState,
    reminderState' = reminderState,
    notificationRows' = notificationRows,
    endpointActive' = endpointActive,
    deliveryPhase' =
      if (fanoutCreatesDelivery(endpointActive, deliveryRows)) "pending"
      else deliveryPhase,
    deliveryAttempts' =
      if (fanoutCreatesDelivery(endpointActive, deliveryRows)) 0
      else deliveryAttempts,
    deliveryRows' =
      if (fanoutCreatesDelivery(endpointActive, deliveryRows)) 1
      else deliveryRows,
    lastAttemptSuccess' =
      if (fanoutCreatesDelivery(endpointActive, deliveryRows)) false
      else lastAttemptSuccess,
    optOutViolation' = optOutViolation,
    webhookViolation' = (webhookViolation or
      (not(endpointActive) and fanoutCreatesDelivery(endpointActive, deliveryRows))),
    ghostOk' = (ghostOk and
      (if (fanoutCreatesDelivery(endpointActive, deliveryRows))
         endpointActive
       else true)),
  }

  // Worker attempt + recordWebhookDeliveryResult: pending/failed rows,
  // attempts increment; success only while endpoint active -> delivered;
  // failure at attempt 5 -> deadLetter, earlier failure -> failed.
  action attemptDelivery(success: bool): bool = all {
    Bools.contains(success),
    canAttemptDelivery(deliveryPhase),
    deliveryAttempts < MaxDeliveryAttempts,
    success implies endpointActive,
    bookingStatus' = bookingStatus,
    intentStatus' = intentStatus,
    intentAmount' = intentAmount,
    settledPaymentRows' = settledPaymentRows,
    announcementsOptOut' = announcementsOptOut,
    remindersOptOut' = remindersOptOut,
    announcementState' = announcementState,
    reminderState' = reminderState,
    notificationRows' = notificationRows,
    endpointActive' = endpointActive,
    deliveryPhase' = nextDeliveryPhase(success, nextAttemptCount(deliveryAttempts)),
    deliveryAttempts' = nextAttemptCount(deliveryAttempts),
    deliveryRows' = deliveryRows,
    lastAttemptSuccess' = success,
    optOutViolation' = optOutViolation,
    webhookViolation' = (webhookViolation or
      attemptIncrementsInactive(success, endpointActive)),
    ghostOk' = (ghostOk and
      Bools.contains(success) and
      canAttemptDelivery(deliveryPhase) and
      (success implies endpointActive) and
      deliveryAttempts < MaxDeliveryAttempts),
  }

  // ----- step ---------------------------------------------------------------
  action step = any {
    {
      nondet a = Actors.oneOf()
      nondet s = IntentSlots.oneOf()
      nondet amt = PaymentAmounts.oneOf()
      createIntent(a, s, amt)
    },
    {
      nondet a = Actors.oneOf()
      nondet s = IntentSlots.oneOf()
      cancelIntent(a, s)
    },
    {
      nondet s = IntentSlots.oneOf()
      settleIntent(s)
    },
    {
      nondet s = IntentSlots.oneOf()
      replaySettle(s)
    },
    {
      nondet s = IntentSlots.oneOf()
      failIntent(s)
    },
    {
      nondet a = Actors.oneOf()
      nondet toStatus = BookingStatusValues.oneOf()
      staffTransitionBooking(a, toStatus)
    },
    {
      nondet a = Actors.oneOf()
      nondet r = Bools.oneOf()
      nondet ann = Bools.oneOf()
      setPrefs(a, r, ann)
    },
    {
      nondet a = Actors.oneOf()
      sendAnnouncement(a)
    },
    enqueueAnnouncementNotification,
    {
      nondet kind = NotificationCategories.oneOf()
      deliverNotification(kind)
    },
    scheduleReminder,
    dispatchReminder,
    {
      nondet a = Actors.oneOf()
      nondet active = Bools.oneOf()
      setEndpointActive(a, active)
    },
    fanoutEvent,
    {
      nondet success = Bools.oneOf()
      attemptDelivery(success)
    },
  }

  // ----- invariants ---------------------------------------------------------

  // ----- payment intents ----------------------------------------------------
  invariant booking_status_valid =
    BookingStatusValues.contains(bookingStatus)

  invariant intent_statuses_valid =
    IntentSlots.forall(s =>
      IntentStatusValues.contains(intentStatus.get(s)))

  // No negative amounts/row counts; active intents carry one of {40,60,100};
  // failed/cancelled/none carry cleared amount 0 (see header abstraction).
  invariant no_negative_amounts_and_valid_intent_fields =
    IntentSlots.forall(s =>
      intentAmount.get(s) >= 0 and
      settledPaymentRows.get(s) >= 0 and
      (if (intentHasAmount(intentStatus.get(s)))
         PaymentAmounts.contains(intentAmount.get(s))
       else intentAmount.get(s) == 0)) and
    committedCents(intentStatus, intentAmount) >= 0 and
    reservedCents(intentStatus, intentAmount) >= 0

  // committed (recorded settlement net) + open intent reservations never
  // exceed booking total.
  invariant committed_plus_reserved_never_exceeds_total =
    committedCents(intentStatus, intentAmount) +
      reservedCents(intentStatus, intentAmount) <= TotalCents

  // Exactly one payment row exists for each succeeded intent and none for
  // any other status (replay settle cannot add a second row).
  invariant settled_payment_row_exactly_once_per_intent =
    IntentSlots.forall(s =>
      (intentStatus.get(s) == "succeeded") iff
        (settledPaymentRows.get(s) == 1)) and
    IntentSlots.forall(s =>
      (intentStatus.get(s) != "succeeded") implies
        settledPaymentRows.get(s) == 0)

  // Failed or cancelled intents are never settled / have no payment row.
  invariant cancelled_or_failed_not_settled =
    IntentSlots.forall(s =>
      (intentStatus.get(s) == "failed" or
       intentStatus.get(s) == "cancelled") implies
        settledPaymentRows.get(s) == 0 and
        intentStatus.get(s) != "succeeded")

  // Paid booking implies recorded payments cover the total (and by the cap
  // invariant no open reservations remain when fully covered).
  invariant paid_implies_recorded_payments_cover_total =
    bookingStatus == "paid" implies
      committedCents(intentStatus, intentAmount) >= TotalCents

  invariant paid_booking_has_no_open_reservations =
    bookingStatus == "paid" implies
      reservedCents(intentStatus, intentAmount) == 0

  // ----- notifications / preferences ---------------------------------------
  invariant notification_states_valid =
    AnnouncementStateValues.contains(announcementState) and
    ReminderStateValues.contains(reminderState) and
    notificationRows.get("announcement") >= 0 and
    notificationRows.get("reminder") >= 0

  // No duplicate notification for the same idempotency key: one row count
  // per key category, and rows exist exactly for states that spawn a row.
  invariant no_duplicate_notifications_per_key =
    notificationRows.get("announcement") <= 1 and
    notificationRows.get("reminder") <= 1 and
    notificationRows.get("announcement") ==
      (if (announcementNotifExists(announcementState)) 1 else 0) and
    notificationRows.get("reminder") ==
      (if (reminderNotifExists(reminderState)) 1 else 0)

  // One eligible recipient: after a send, created (row) + skipped equals 1;
  // skipped announcements created no notification row.
  invariant announcement_recipient_count_matches_code =
    (announcementState != "none" implies
      (if (announcementNotifExists(announcementState)) 1 else 0) +
      (if (announcementState == "skipped") 1 else 0) == 1) and
    (announcementState == "skipped" implies
      notificationRows.get("announcement") == 0) and
    (announcementState == "none" implies
      notificationRows.get("announcement") == 0)

  // Cancelled notifications/reminders are never in a sent state.
  invariant cancelled_never_delivered =
    (announcementState == "cancelled" implies announcementState != "sent") and
    (reminderState == "dispatchedCancelled" implies
      reminderState != "dispatchedSent") and
    (reminderState == "cancelled" implies
      notificationRows.get("reminder") == 0)

  // History: no notification was ever created/enqueued/sent while its
  // category was opted out (opt-out after a prior send is allowed).
  invariant opted_out_notifications_never_sent =
    not(optOutViolation)

  // ----- webhook deliveries -------------------------------------------------
  invariant webhook_delivery_state_valid =
    WebhookPhaseValues.contains(deliveryPhase) and
    deliveryAttempts >= 0 and
    deliveryAttempts <= MaxDeliveryAttempts and
    deliveryRows >= 0 and
    deliveryRows <= 1 and
    (deliveryPhase == "none" or deliveryPhase == "pending") implies
      deliveryAttempts == 0

  // Exactly one delivery row per (eventId, endpointId) even across replay.
  invariant no_duplicate_delivery_per_event_endpoint =
    deliveryRows <= 1 and
    deliveryRows == (if (deliveryPhase == "none") 0 else 1)

  invariant dead_letter_exactly_at_five_attempts =
    (deliveryPhase == "deadLetter") iff
      (deliveryAttempts == MaxDeliveryAttempts and not(lastAttemptSuccess))

  invariant failed_attempts_stay_below_dead_letter =
    deliveryPhase == "failed" implies
      deliveryAttempts >= 1 and
      deliveryAttempts < MaxDeliveryAttempts

  invariant delivered_implies_success_attempt =
    (deliveryPhase == "delivered") implies
      (lastAttemptSuccess and deliveryAttempts >= 1) and
    (deliveryPhase != "delivered" implies not(lastAttemptSuccess))

  // History: endpoint inactive never creates a new fanout row and never
  // records a successful attempt.
  invariant inactive_endpoint_stops_new_fanout_and_success =
    not(webhookViolation)

  // Ghost: every executed action's guard/transition checks held.
  invariant guard_and_transition_checks_hold = ghostOk
}
