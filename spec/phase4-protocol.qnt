// Phase 4 protocol -- comms + notify (Quint specification, small finite instance)
// =============================================================================
// Sources modeled (branch rebuild/backend-v2):
//   convex/comms/chat.ts        requireConversationAccess + chat.participate
//                               policy (staff OR member row; org visibility
//                               would grant member relationship), sendMessage
//                               (conversation gate, thread in conversation,
//                               message append), markThreadRead (cursor set to
//                               current thread.messageCount), postSystemMessage
//                               (event-id idempotency key), unread formula
//                               max(0, messageCount - lastReadMessageCount)
//   convex/comms/presence.ts    same awaited conversation access gate (durable
//                               presence/TTL rows omitted)
//   convex/notify/queue.ts      enqueueNotification (org+idempotencyKey dedup,
//                               strict template render, quiet-hours fireAt
//                               deferral), deliverDueNotifications (pending
//                               due rows, attempts+1, email-failure retry,
//                               deadLetter at MAX_DELIVERY_ATTEMPTS=5)
//   convex/notify/reminders.ts  scheduleReminders (offset idempotency,
//                               computeReminderTimes skips fireAt <= now),
//                               dispatchDueReminders (scheduled + fireAt <= now
//                               -> notification + dispatched),
//                               cancelRemindersForAggregate (scheduled ->
//                               cancelled; dispatched untouched)
//   convex/notify/settings.ts   fixed configured settings in this instance
//   convex/notify/templateData.ts strict placeholder substitution from data map
//   convex/notify/templates.ts  fixed resolved templates
//   convex/bookings/outbox.ts   processDomainEvents + booking.created handler
//                               (system message + notification + reminder
//                               schedule), idempotency keys per event id,
//                               attempts increment, unknown-event dead letter
//                               after 5 failed attempts
//   convex/schema.ts            Phase 4 tables (comms*, notifications,
//                               notificationDeliveries, reminders)
//   shared/notifications.ts     computeReminderTimes, applyQuietHours (fixed
//                               offset branch), retryBackoffSeconds shape,
//                               idempotencyKey (fixed stable key tags)
//
// Finite instance:
//   * ONE organization, 3 users: user 0 = staff (staff-tier policy allows),
//     user 1 = member AND explicit member row of the private conversation,
//     user 2 = org member with NO conversation membership row -> denied.
//     All accounts/memberships active; suspension paths omitted.
//   * ONE private conversation with ONE thread (thread 0, booking updates).
//     Messages: one event0 system-message flag + at most one user message
//     (sender + thread fields). Messages belong to thread 0/conversation 0 by
//     construction; invariants check sender authorization, slot lifecycle,
//     non-member exclusion and cursor/unread bounds.
//   * ONE booking with fixed occurrence start START=2 abstract ticks; settings
//     fixed: quiet hours enabled local [0,1), one reminder offset = 1 tick
//     before start -> fireAt 1 (strictly before START).
//   * Abstract discrete clock 0..2 (epoch ms / IANA zones collapsed to a fixed
//     local window). Quiet hours defer fireAt from tick 0 to window end tick 1.
//     Retry backoff timing is collapsed: a pending notification becomes due at
//     clock >= fireAt and failures may be retried at that clock; attempts are
//     still incremented one per delivery and dead-letter at 5. Recorded reason:
//     finite exhaustive TLC state space.
//   * Notification queue has 2 fixed idempotency-key slots:
//     slot 0 = ev0-notif (booking.created template), slot 1 = rem0-notif
//     (reminder.upcoming template). Slot 0 models the full delivery state
//     machine (pending/sent/deadLetter, attempts 0..5, email failure/retry);
//     slot 1 models enqueue pending -> sent on delivery (failure/dead path
//     exercised on slot 0 to keep TLC exhaustive space small). InsertCount
//     tracks row insertions and invariant insertCount == populated slots
//     (duplicate enqueue on replay would break it).
//   * Outbox delivery: booking.created event has attempts 0..2 (initial
//     processing + one replay/retry; artifacts must stay single) and a separate
//     unknown.event counter 0..5 dead-letters exactly at 5 (FIFO after
//     booking.created). booking.cancelled is modeled by cancelBooking directly
//     calling cancelRemindersForAggregate behavior (its system-message and
//     booking.cancelled notification artifacts share the booking.created code
//     path and are omitted for state-space; no cancellation event id replay
//     modeled). Cancellation of a scheduled reminder sets cancelled + history
//     bit; cancelling when none/dispatched is stutter/no-op and not modeled.
//   * Recipient is always user 1; recipientEmailOk toggles blank-email failure
//     vs usable email success.
//
// Simplifications (deliberate):
//  1. Authz wrapper, archived flags, validation, rate limits, audit rows, DTO
//     privacy/pagination, presence/TTL state omitted. Modeled gate:
//     requireConversationAccess + chat.participate (staff user 0 allowed,
//     member user 1 allowed via row, user 2 denied on private conversation);
//     denied attempts are disabled actions (throw = no transition).
//  2. Single private conversation/thread; createThread, org-visible
//     visibility, add/removeConversationMember and ensureEntityConversation
//     creation are omitted (conversation/member/thread are fixed seeds).
//     sendMessage checks thread 0 belongs to conversation 0; content and
//     clientRequestId dedup omitted (system message idempotency modeled).
//  3. markThreadRead sets cursor = current messageCount; no message deletion
//     means cursor is monotonic by construction and bounded by messageCount.
//     Unread count is derived as max(0, messageCount - lastRead), not stored.
//  4. Template render is symbolic: strings in Quint have no concatenation, so
//     template required-variable sets + fixed data maps yield canonical
//     fully-substituted result tokens; missing variable -> "UNRESOLVED"
//     instead of throw. Actions require non-unresolved render; fixed payloads
//     complete. Regex/whitespace placeholder parsing edge cases not modeled.
//  5. Quiet hours apply only at enqueue (fireAt); retries use no quiet-hours
//     deferral in code and no backoff timing in this finite abstraction.
//     notificationDeliveries rows and cancelled notification status omitted.
//  6. One reminder offset only; notificationSettings/template management
//     endpoints omitted (fixed settings/templates). Faithful to the fixed
//     code: reminder offsets must be strictly positive, dispatchDueReminders
//     requires status scheduled and fireAt <= clock AND cancels stale
//     reminders at clock >= referenceTime (modeled by disabling dispatch at
//     clock >= START). Invariants assert fireAt <= clock < START and
//     fireAt < START.
//  7. processDomainEvents batch behavior abstracted to one handler attempt per
//     action in FIFO order. Partial writes before a caught handler throw are
//     not modeled.
//  8. Every action assigns every state variable (Quint 0.35 uniform updates).

module phase4_protocol {
  // ----- finite instance parameters -----------------------------------------
  pure val Users = Set(0, 1, 2)
  pure val Threads = Set(0)
  pure val ReadKeys = Set(0, 1, 2) // thread 0 encoded as user id
  pure val NotifSlots = Set(0, 1) // 0=ev0-notif, 1=rem0-notif
  pure val MaxNotifications = 2
  pure val Bools = Set(true, false)

  pure val MAX_DELIVERY_ATTEMPTS = 5
  pure val MAX_CREATED_ATTEMPTS = 2 // initial + one replay
  pure val MAX_TIME = 2
  pure val START = 2
  pure val QUIET_START = 0
  pure val QUIET_END = 1
  pure val REMINDER_OFFSET = 1
  pure val REMINDER_FIRE_AT = START - REMINDER_OFFSET

  pure val TemplateKeys = Set("booking.created", "booking.cancelled", "reminder.upcoming")
  pure val SlotKeys = Set("ev0-notif", "rem0-notif")
  pure val NotificationStatuses = Set("pending", "sent", "deadLetter")
  pure val ReminderStatuses = Set("scheduled", "dispatched", "cancelled")

  // ----- pure helpers ---------------------------------------------------------
  // shared/policy.ts chat.participate + chat.ts requireConversationAccess:
  // staff user 0 always allowed; user 1 explicit member; user 2 denied.
  pure def isStaff(u: int): bool = u == 0
  pure def canAccess(u: int): bool = isStaff(u) or u == 1

  pure def threadConv(t: int): int = if (Threads.contains(t)) 0 else -1

  pure def inQuiet(t: int): bool = t >= QUIET_START and t < QUIET_END
  pure def applyQuietHours(t: int): int = if (inQuiet(t)) QUIET_END else t

  pure def slotKey(i: int): str = if (i == 0) "ev0-notif" else "rem0-notif"
  pure def slotTpl(i: int): str =
    if (i == 0) "booking.created" else "reminder.upcoming"

  // ----- template data + strict placeholder rendering (symbolic tokens) ------
  pure val RequiredVars: str -> Set[str] = Map(
    "booking.created" -> Set("bookingTitle", "participantName", "totalCents", "bookingId"),
    "booking.cancelled" -> Set("bookingTitle", "participantName", "bookingId"),
    "reminder.upcoming" -> Set("bookingTitle", "participantName", "startsAt"),
  )

  pure val BookingCreatedData: str -> str = Map(
    "bookingTitle" -> "Outbox seat",
    "participantName" -> "Harley",
    "totalCents" -> "100",
    "bookingId" -> "b0",
  )
  pure val BookingCancelledData: str -> str = Map(
    "bookingTitle" -> "Outbox seat",
    "participantName" -> "Harley",
    "bookingId" -> "b0",
  )
  pure val ReminderData: str -> str = Map(
    "bookingTitle" -> "Outbox seat",
    "participantName" -> "Harley",
    "startsAt" -> "2026-01-01T00:02:00Z",
  )

  pure def payloadFor(tpl: str): str -> str =
    if (tpl == "booking.created") BookingCreatedData
    else if (tpl == "booking.cancelled") BookingCancelledData
    else ReminderData

  pure def payloadComplete(tpl: str): bool =
    RequiredVars.get(tpl).forall(k => payloadFor(tpl).keys().contains(k))

  pure def renderedSubject(tpl: str): str =
    if (tpl == "booking.created" and payloadComplete(tpl))
      "Booking received: Outbox seat"
    else if (tpl == "booking.cancelled" and payloadComplete(tpl))
      "Booking cancelled: Outbox seat"
    else if (tpl == "reminder.upcoming" and payloadComplete(tpl))
      "Reminder: Outbox seat"
    else "UNRESOLVED"

  pure def renderedBody(tpl: str): str =
    if (tpl == "booking.created" and payloadComplete(tpl))
      "Hello Harley, your booking 'Outbox seat' has been received. Total: 100 minor units. Reference: b0."
    else if (tpl == "booking.cancelled" and payloadComplete(tpl))
      "Hello Harley, your booking 'Outbox seat' has been cancelled."
    else if (tpl == "reminder.upcoming" and payloadComplete(tpl))
      "Hello Harley, this is a reminder for 'Outbox seat' scheduled at 2026-01-01T00:02:00Z."
    else "UNRESOLVED"

  pure def maxInt(a: int, b: int): int = if (a > b) a else b

  pure def msgCountOf(sys0: bool, userSender: int): int =
    (if (sys0) 1 else 0) + (if (userSender == -2) 0 else 1)

  pure def unreadCount(u: int, sys0: bool, userSender: int, reads: int -> int): int =
    maxInt(0, msgCountOf(sys0, userSender) - reads.get(u))

  pure def existingNotifCount(statuses: int -> str): int =
    NotifSlots.fold(0, (acc, i) =>
      if (statuses.get(i) != "none") acc + 1 else acc)

  // ----- state ----------------------------------------------------------------
  // comms: one user message slot (sender sentinel -2 = empty, thread sentinel
  // -1 = empty), event0 system message flag, read cursors per user.
  var userMsgSender: int
  var userMsgThread: int
  var sysMsgEv0: bool
  var lastRead: int -> int

  // abstract discrete clock 0..MAX_TIME
  var clock: int

  // notifications fixed slots 0=ev0-notif, 1=rem0-notif
  var notifStatus: int -> str
  var notifAttempts: int -> int
  var notifFireAt: int -> int
  var notifInsertCount: int

  // recipient profile email usable at delivery time (false = blank email)
  var recipientEmailOk: bool

  // reminder fixed single slot
  var remStatus: str
  var remFireAt: int
  var remWasCancelled: bool

  // outbox: created event attempts (0..2), unknown event attempts (0..5)
  var createdAttempts: int
  var unknownAttempts: int
  var unknownDead: bool

  // ----- initialization -------------------------------------------------------
  action init = all {
    userMsgSender' = -2,
    userMsgThread' = -1,
    sysMsgEv0' = false,
    lastRead' = ReadKeys.mapBy(_ => 0),
    clock' = 0,
    notifStatus' = NotifSlots.mapBy(_ => "none"),
    notifAttempts' = NotifSlots.mapBy(_ => 0),
    notifFireAt' = NotifSlots.mapBy(_ => 0),
    notifInsertCount' = 0,
    recipientEmailOk' = false,
    remStatus' = "none",
    remFireAt' = 0,
    remWasCancelled' = false,
    createdAttempts' = 0,
    unknownAttempts' = 0,
    unknownDead' = false,
  }

  // ----- comms endpoints ------------------------------------------------------
  // sendMessage: access gate canAccess, thread membership (thread 0 in
  // conversation 0), append one user message slot; duplicate sends beyond the
  // modeled single slot are disabled (small instance cap).
  action sendUserMessage(a: int, t: int): bool = all {
    Users.contains(a),
    canAccess(a),
    Threads.contains(t),
    userMsgSender == -2,
    userMsgSender' = a,
    userMsgThread' = t,
    sysMsgEv0' = sysMsgEv0,
    lastRead' = lastRead,
    clock' = clock,
    notifStatus' = notifStatus,
    notifAttempts' = notifAttempts,
    notifFireAt' = notifFireAt,
    notifInsertCount' = notifInsertCount,
    recipientEmailOk' = recipientEmailOk,
    remStatus' = remStatus,
    remFireAt' = remFireAt,
    remWasCancelled' = remWasCancelled,
    createdAttempts' = createdAttempts,
    unknownAttempts' = unknownAttempts,
    unknownDead' = unknownDead,
  }

  // markThreadRead: access gate; sets cursor = current message count.
  // Monotonic guard since message count only grows.
  action markThreadRead(a: int): bool = all {
    Users.contains(a),
    canAccess(a),
    msgCountOf(sysMsgEv0, userMsgSender) >= lastRead.get(a),
    userMsgSender' = userMsgSender,
    userMsgThread' = userMsgThread,
    sysMsgEv0' = sysMsgEv0,
    lastRead' = lastRead.set(a, msgCountOf(sysMsgEv0, userMsgSender)),
    clock' = clock,
    notifStatus' = notifStatus,
    notifAttempts' = notifAttempts,
    notifFireAt' = notifFireAt,
    notifInsertCount' = notifInsertCount,
    recipientEmailOk' = recipientEmailOk,
    remStatus' = remStatus,
    remFireAt' = remFireAt,
    remWasCancelled' = remWasCancelled,
    createdAttempts' = createdAttempts,
    unknownAttempts' = unknownAttempts,
    unknownDead' = unknownDead,
  }

  // ----- outbox consumers -----------------------------------------------------
  // booking.created consumer: first attempt creates system message, enqueues
  // booking.created notification (slot0, quiet-hours deferred), schedules the
  // reminder if fireAt > clock; second attempt is replay/retry (idempotent:
  // all artifacts already exist / are not duplicated). attempts increments.
  action processBookingCreated = all {
    createdAttempts < MAX_CREATED_ATTEMPTS,
    renderedSubject("booking.created") != "UNRESOLVED",
    renderedBody("booking.created") != "UNRESOLVED",
    userMsgSender' = userMsgSender,
    userMsgThread' = userMsgThread,
    sysMsgEv0' = if (createdAttempts == 0) true else sysMsgEv0,
    lastRead' = lastRead,
    clock' = clock,
    notifStatus' = if (createdAttempts == 0 and notifStatus.get(0) == "none") notifStatus.set(0, "pending") else notifStatus,
    notifAttempts' = if (createdAttempts == 0 and notifStatus.get(0) == "none") notifAttempts.set(0, 0) else notifAttempts,
    notifFireAt' = if (createdAttempts == 0 and notifStatus.get(0) == "none") notifFireAt.set(0, applyQuietHours(clock)) else notifFireAt,
    notifInsertCount' = if (createdAttempts == 0 and notifStatus.get(0) == "none") notifInsertCount + 1 else notifInsertCount,
    recipientEmailOk' = recipientEmailOk,
    remStatus' = if (createdAttempts == 0 and remStatus == "none" and REMINDER_FIRE_AT > clock) "scheduled" else remStatus,
    remFireAt' = if (createdAttempts == 0 and remStatus == "none" and REMINDER_FIRE_AT > clock) REMINDER_FIRE_AT else remFireAt,
    remWasCancelled' = remWasCancelled,
    createdAttempts' = createdAttempts + 1,
    unknownAttempts' = unknownAttempts,
    unknownDead' = unknownDead,
  }

  // Unknown event: handler lookup throws; attempts increment; dead letter at
  // MAX_DELIVERY_ATTEMPTS (5). FIFO: runs only after booking.created succeeded.
  action processUnknownEvent = all {
    createdAttempts >= 1,
    unknownAttempts < MAX_DELIVERY_ATTEMPTS,
    userMsgSender' = userMsgSender,
    userMsgThread' = userMsgThread,
    sysMsgEv0' = sysMsgEv0,
    lastRead' = lastRead,
    clock' = clock,
    notifStatus' = notifStatus,
    notifAttempts' = notifAttempts,
    notifFireAt' = notifFireAt,
    notifInsertCount' = notifInsertCount,
    recipientEmailOk' = recipientEmailOk,
    remStatus' = remStatus,
    remFireAt' = remFireAt,
    remWasCancelled' = remWasCancelled,
    createdAttempts' = createdAttempts,
    unknownAttempts' = unknownAttempts + 1,
    unknownDead' = unknownAttempts + 1 >= MAX_DELIVERY_ATTEMPTS,
  }

  // booking.cancelled consumer reminder side effect: cancel scheduled reminder;
  // cannot cancel after dispatch. (No-op/skip when none/dispatched.)
  action cancelReminder = all {
    remStatus == "scheduled",
    not(remWasCancelled),
    userMsgSender' = userMsgSender,
    userMsgThread' = userMsgThread,
    sysMsgEv0' = sysMsgEv0,
    lastRead' = lastRead,
    clock' = clock,
    notifStatus' = notifStatus,
    notifAttempts' = notifAttempts,
    notifFireAt' = notifFireAt,
    notifInsertCount' = notifInsertCount,
    recipientEmailOk' = recipientEmailOk,
    remStatus' = "cancelled",
    remFireAt' = remFireAt,
    remWasCancelled' = true,
    createdAttempts' = createdAttempts,
    unknownAttempts' = unknownAttempts,
    unknownDead' = unknownDead,
  }

  // ----- notifications queue --------------------------------------------------
  // deliverDueNotifications / stub worker: pending due rows (fireAt <= clock).
  // Slot 0: full state machine, failure when recipientEmailOk=false; attempts
  // increment every attempt; fifth failed attempt sets deadLetter. Slot 1
  // (reminder notification): pending->sent on delivery (success only path,
  // documented finite instance simplification).
  action deliverNotification(i: int): bool = all {
    NotifSlots.contains(i),
    notifStatus.get(i) == "pending",
    notifAttempts.get(i) < MAX_DELIVERY_ATTEMPTS,
    notifFireAt.get(i) <= clock,
    if (i == 1) recipientEmailOk else true,
    userMsgSender' = userMsgSender,
    userMsgThread' = userMsgThread,
    sysMsgEv0' = sysMsgEv0,
    lastRead' = lastRead,
    clock' = clock,
    notifStatus' = if (i == 1)
      notifStatus.set(1, "sent")
    else if (recipientEmailOk)
      notifStatus.set(0, "sent")
    else if (notifAttempts.get(0) + 1 >= MAX_DELIVERY_ATTEMPTS)
      notifStatus.set(0, "deadLetter")
    else notifStatus,
    notifAttempts' = notifAttempts.set(i, notifAttempts.get(i) + 1),
    notifFireAt' = notifFireAt,
    notifInsertCount' = notifInsertCount,
    recipientEmailOk' = recipientEmailOk,
    remStatus' = remStatus,
    remFireAt' = remFireAt,
    remWasCancelled' = remWasCancelled,
    createdAttempts' = createdAttempts,
    unknownAttempts' = unknownAttempts,
    unknownDead' = unknownDead,
  }

  // Model profile email change (blank email fixed / cleared).
  action setRecipientEmail(b: bool): bool = all {
    b != recipientEmailOk,
    userMsgSender' = userMsgSender,
    userMsgThread' = userMsgThread,
    sysMsgEv0' = sysMsgEv0,
    lastRead' = lastRead,
    clock' = clock,
    notifStatus' = notifStatus,
    notifAttempts' = notifAttempts,
    notifFireAt' = notifFireAt,
    notifInsertCount' = notifInsertCount,
    recipientEmailOk' = b,
    remStatus' = remStatus,
    remFireAt' = remFireAt,
    remWasCancelled' = remWasCancelled,
    createdAttempts' = createdAttempts,
    unknownAttempts' = unknownAttempts,
    unknownDead' = unknownDead,
  }

  // ----- reminders ------------------------------------------------------------
  // dispatchDueReminders: scheduled and not cancelled, fireAt <= clock < START
  // (stale reminders at/after referenceTime are cancelled, not dispatched);
  // enqueue reminder.upcoming notification (slot1) with quiet-hours fireAt and
  // mark reminder dispatched.
  action dispatchReminder = all {
    remStatus == "scheduled",
    not(remWasCancelled),
    remFireAt <= clock,
    clock < START,
    notifStatus.get(1) == "none",
    renderedSubject("reminder.upcoming") != "UNRESOLVED",
    renderedBody("reminder.upcoming") != "UNRESOLVED",
    userMsgSender' = userMsgSender,
    userMsgThread' = userMsgThread,
    sysMsgEv0' = sysMsgEv0,
    lastRead' = lastRead,
    clock' = clock,
    notifStatus' = notifStatus.set(1, "pending"),
    notifAttempts' = notifAttempts.set(1, 0),
    notifFireAt' = notifFireAt.set(1, applyQuietHours(clock)),
    notifInsertCount' = notifInsertCount + 1,
    recipientEmailOk' = recipientEmailOk,
    remStatus' = "dispatched",
    remFireAt' = remFireAt,
    remWasCancelled' = remWasCancelled,
    createdAttempts' = createdAttempts,
    unknownAttempts' = unknownAttempts,
    unknownDead' = unknownDead,
  }

  // ----- time -----------------------------------------------------------------
  action tick = all {
    clock < MAX_TIME,
    userMsgSender' = userMsgSender,
    userMsgThread' = userMsgThread,
    sysMsgEv0' = sysMsgEv0,
    lastRead' = lastRead,
    clock' = clock + 1,
    notifStatus' = notifStatus,
    notifAttempts' = notifAttempts,
    notifFireAt' = notifFireAt,
    notifInsertCount' = notifInsertCount,
    recipientEmailOk' = recipientEmailOk,
    remStatus' = remStatus,
    remFireAt' = remFireAt,
    remWasCancelled' = remWasCancelled,
    createdAttempts' = createdAttempts,
    unknownAttempts' = unknownAttempts,
    unknownDead' = unknownDead,
  }

  // ----- step -----------------------------------------------------------------
  action step = {
    nondet a = Users.oneOf()
    nondet t = Threads.oneOf()
    nondet i = NotifSlots.oneOf()
    nondet b = Bools.oneOf()
    any {
      sendUserMessage(a, t),
      markThreadRead(a),
      processBookingCreated,
      processUnknownEvent,
      cancelReminder,
      dispatchReminder,
      deliverNotification(i),
      setRecipientEmail(b),
      tick,
    }
  }

  // ----- invariants -----------------------------------------------------------

  // ----- comms ----------------------------------------------------------------
  invariant user_message_fields_valid =
    (userMsgSender == -2 and userMsgThread == -1) or
    (userMsgSender.in(Users) and canAccess(userMsgSender) and
     userMsgThread.in(Threads))

  // every message belongs to a valid thread of its conversation (thread 0)
  invariant messages_in_own_thread_and_conversation =
    (userMsgSender == -2 or threadConv(userMsgThread) == 0) and
    (sysMsgEv0 implies threadConv(0) == 0)

  invariant message_senders_authorized =
    userMsgSender.in(Set(-2, 0, 1)) and
    (userMsgSender != -2 implies canAccess(userMsgSender))

  invariant non_member_cannot_post_or_read =
    userMsgSender != 2 and
    lastRead.get(2) == 0

  // read cursors bounded by message count; unread is clamped difference
  invariant read_cursor_within_message_count =
    Users.forall(u =>
      lastRead.get(u) >= 0 and
      lastRead.get(u) <= msgCountOf(sysMsgEv0, userMsgSender)
    )

  invariant unread_count_clamped_formula =
    Users.forall(u =>
      unreadCount(u, sysMsgEv0, userMsgSender, lastRead) ==
        maxInt(0, msgCountOf(sysMsgEv0, userMsgSender) - lastRead.get(u))
    )

  // ----- notifications --------------------------------------------------------
  invariant notification_slots_valid =
    NotifSlots.forall(i =>
      if (notifStatus.get(i) == "none")
        notifAttempts.get(i) == 0 and notifFireAt.get(i) == 0
      else
        notifStatus.get(i).in(NotificationStatuses) and
        slotKey(i).in(SlotKeys) and
        notifAttempts.get(i) >= 0 and
        notifAttempts.get(i) <= MAX_DELIVERY_ATTEMPTS and
        notifFireAt.get(i) >= 0 and
        notifFireAt.get(i) <= MAX_TIME
    )

  // no duplicate notification per idempotency key: one fixed slot per key,
  // and insertCount equals the number of populated slots.
  invariant no_duplicate_notification_key =
    notifInsertCount == existingNotifCount(notifStatus) and
    notifInsertCount >= 0 and
    notifInsertCount <= MaxNotifications and
    NotifSlots.forall(i => NotifSlots.forall(j =>
      (i < j and notifStatus.get(i) != "none" and notifStatus.get(j) != "none") implies
        slotKey(i) != slotKey(j)
    ))

  // quiet hours: enqueue defers fireAt out of [0,1); no existing notification
  // may have fireAt inside quiet hours in this fixed-settings instance.
  invariant quiet_hours_deferral =
    NotifSlots.forall(i =>
      notifStatus.get(i) != "none" implies not(inQuiet(notifFireAt.get(i)))
    )

  // dead-lettered/queued status vs attempts bound:
  // pending never at max; deadLetter exactly at max; sent between 1 and max.
  invariant delivery_attempts_respect_max =
    NotifSlots.forall(i =>
      notifStatus.get(i) != "none" implies (
        (notifStatus.get(i) == "deadLetter" implies notifAttempts.get(i) == MAX_DELIVERY_ATTEMPTS) and
        (notifStatus.get(i) == "pending" implies notifAttempts.get(i) < MAX_DELIVERY_ATTEMPTS) and
        (notifStatus.get(i) == "sent" implies notifAttempts.get(i) >= 1 and notifAttempts.get(i) <= MAX_DELIVERY_ATTEMPTS)
      )
    )

  invariant template_results_have_no_unresolved_placeholder =
    TemplateKeys.forall(tpl =>
      renderedSubject(tpl) != "UNRESOLVED" and
      renderedBody(tpl) != "UNRESOLVED"
    )

  // ----- reminders ------------------------------------------------------------
  invariant reminder_fields_valid =
    if (remStatus == "none")
      remFireAt == 0 and not(remWasCancelled)
    else
      remStatus.in(ReminderStatuses) and
      remFireAt == REMINDER_FIRE_AT and
      remFireAt >= 0 and
      remFireAt < START

  // reminder fires only after its scheduled fireAt (before START), strictly
  // before reference time, and has its notification when dispatched;
  // cancellation history excludes dispatch. The dispatchReminder action guard
  // (`clock < START`) enforces dispatch happens before reference time; this
  // state invariant does not constrain the clock after dispatch.
  invariant reminder_dispatched_due_and_before_start =
    remStatus == "dispatched" implies (
      remFireAt <= clock and
      remFireAt < START and
      not(remWasCancelled) and
      notifStatus.get(1) != "none"
    )

  invariant reminder_cancelled_never_dispatched =
    remWasCancelled implies (remStatus == "cancelled" and remStatus != "dispatched")

  // reminder cannot be scheduled unless booking.created consumer ran; only
  // cancelled reminder has cancellation history.
  invariant reminder_scheduled_requires_created =
    (remStatus == "scheduled" implies createdAttempts >= 1) and
    (remStatus == "cancelled" implies remWasCancelled)

  // ----- outbox ---------------------------------------------------------------
  invariant created_consumer_idempotent =
    createdAttempts >= 0 and
    createdAttempts <= MAX_CREATED_ATTEMPTS and
    (createdAttempts == 0 implies (
      not(sysMsgEv0) and
      notifStatus.get(0) == "none" and
      remStatus == "none"
    )) and
    (createdAttempts >= 1 implies (
      sysMsgEv0 and
      notifStatus.get(0) != "none"
    ))

  // unknown-event attempts increment to max; dead letter is exactly attempt 5
  invariant unknown_event_dead_letter_at_max =
    unknownAttempts >= 0 and
    unknownAttempts <= MAX_DELIVERY_ATTEMPTS and
    (unknownDead iff unknownAttempts == MAX_DELIVERY_ATTEMPTS) and
    (not(unknownDead) implies unknownAttempts < MAX_DELIVERY_ATTEMPTS)

  invariant unknown_event_requires_created_consumed =
    unknownAttempts > 0 implies createdAttempts >= 1
}
