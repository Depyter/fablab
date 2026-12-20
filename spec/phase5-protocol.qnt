// Phase 5 protocol -- registration ops + publishing visibility (Quint spec)
// =========================================================================
// Sources modeled (branch rebuild/backend-v2):
//   convex/events/registrations.ts  registerForOccurrence /
//                                   createRegistrationRecord (duplicate guard,
//                                   open vs approval mode, waitlist),
//                                   cancelRegistration / cancelRegistrationRecord
//                                   (status guards, seat free, FIFO promote via
//                                   recountAndPromote — skipped in approval
//                                   mode, registeredCount cache),
//                                   approveRegistration (staff, no self-approval,
//                                   scheduled/future + active type) /
//                                   rejectRegistration,
//                                   transferRegistration (owner/staff policy,
//                                   scheduled/active/private-staff guard,
//                                   transferable statuses, active-member target
//                                   without active registration, participant
//                                   swap, checkInCode rotation, unchanged seat
//                                   count), checkInByCode (staff-only, code
//                                   lookup, registered/confirmed -> checkedIn),
//                                   confirmRegistration / checkInRegistration /
//                                   markAttendedRegistration /
//                                   markNoShowRegistration (transition guards,
//                                   noShow recount+promote), SEAT_HOLDING.
//   convex/events/eventTypes.ts     registrationMode open/approval, visibility
//                                   public/unlisted/private, archiveEventType
//                                   cascade of active registrations (including
//                                   pendingApproval); attended kept and
//                                   registeredCount = attended count.
//   convex/events/occurrences.ts    cancelOccurrence cascade (pendingApproval
//                                   included; attended kept; registeredCount =
//                                   attended count), completeOccurrence
//                                   (registered/confirmed -> noShow,
//                                   waitlisted/pendingApproval -> cancelled,
//                                   checkedIn/attended kept).
//   convex/events/feedback.ts       submitFeedback (checkedIn/attended only,
//                                   occurrence completed or ended and not
//                                   cancelled, one per participant per
//                                   occurrence, rating validation).
//   convex/publishing/discovery.ts  listPublicEventTypes (active + public),
//                                   getPublicEventType (active + public/unlisted;
//                                   private hidden), getPublicEventIcal (list =
//                                   public only; explicit slug = public or
//                                   unlisted).
//   shared/checkin.ts               checkInCodeFor(registrationId, participant)
//                                   -> rotates when participant changes.
//   shared/feedback.ts              validateFeedback rating integer 1..5,
//                                   comment <= 2000 chars.
//   shared/csv.ts                   RFC 4180 + formula-prefix mitigation
//                                   (pure kernel; not modeled here).
//   convex/schema.ts                Phase 5 fields/tables (eventTypes.
//                                   registrationMode/visibility/category/tags,
//                                   eventFeedback).
//
// Finite instance:
//   * ONE organization (active), 3 active members: user 0 = staff tier
//     (owner/admin/staff collapsed), users 1 and 2 = member tier. All three
//     are participant-capable (the code allows staff-tier actors to register
//     and be transfer targets; the integration test transfers to the maker).
//     Suspension/non-membership/cross-org cases are disabled/omitted.
//   * ONE event type with ONE occurrence, capacity 1 (scheduled/cancelled/
//     completed), registrationMode open/approval, visibility public/unlisted/
//     private, status active/archived. Occurrence is always in the future
//     (no time ticks); startsAt <= now rejection is collapsed to status checks.
//     Mode and visibility can be changed by staff (updateEventType) so both
//     configs are explored from the initial state (init approval/public).
//   * Registrations are one slot per participant (the real table allows
//     historical cancelled rows; our slot collapses cancelled -> re-register
//     into a fresh row, and transfer moves the row's participant). regOrder is
//     the creation-order list of non-cancelled rows, used to derive the FIFO
//     waitlist exactly as by_occurrence_status orders rows by creation time.
//   * Check-in codes are abstracted to a bijection participant -> code token
//     ("code0"/"code1"/"code2"); checkInCodeFor's 64-bit hash collision case
//     is omitted. Transfer changes participant, hence rotates the token.
//   * Feedback stores a boolean + rating 1..5 per participant (at most one
//     row per occurrence+participant); comment string content/length is
//     pure-kernel validated and omitted. everCheckedIn is a history bit so
//     feedback submitted while checkedIn remains valid after occurrence
//     cancellation turns checkedIn -> cancelled (code keeps feedback rows).
//   * Visibility: pure exposure predicates model list/detail/ical policies;
//     public-list exposure requires active + public. Archived org/event type
//     hiding is modeled via eventTypeStatus; org archive itself is omitted.
//   * Known code gap: archiveEventType (convex/events/eventTypes.ts:461)
//     patches registeredCount: 0 even though attended rows survive the
//     cascade (SEAT_HOLDING includes attended). The main module models the
//     intended live-count cache update so the rest of the protocol verifies
//     exhaustively; a /tmp mutant using the literal 0 produces the cache
//     invariant counterexample documented with the Phase 5 report.
//
// Simplifications (deliberate):
//  1. Authz wrappers, org membership/suspension checks, audit rows, forms,
//     CSV export, DTO field privacy/pagination and rate limits omitted.
//     Policy checks reduced to isStaff(actor) or actor == registration owner.
//  2. Timestamps/clock omitted: occurrence is future until cancelled/completed;
//     recountAndPromote's future guard is therefore just status == scheduled.
//     transitionLoadedRegistration only rejects occurrence status cancelled
//     (so attend on a completed occurrence is allowed, as in the code).
//  3. approveRegistration requires occurrence status scheduled; reject has no
//     occurrence guard in code and relies on the cascades. transfer has no
//     occurrence guard in code; invariant transferable_only_on_scheduled
//     checks the cascades preserve that. register requires scheduled + active
//     eventType + (visibility != private or staff).
//  4. cancelRegistration accepts registered/confirmed/waitlisted/
//     pendingApproval (code rejects only checkedIn/attended/noShow and
//     returns early on cancelled); the idempotent cancelled no-op is modeled
//     as disabled. cancelRegistration actor is owner or staff.
//  5. Registration mode is optional in schema; undefined behaves as open, so
//     only open/approval states are modeled.
//  6. Ghost state: ghostOk records guard/transition predicates (always true
//     in the correct model; mutants flipping guards/outcomes falsify it);
//     everCheckedIn is a history bit.
//  7. Every action assigns every state variable (Quint 0.35 uniform updates).

module phase5_protocol {
  // ----- finite instance parameters -----------------------------------------
  pure val Users = Set(0, 1, 2)
  pure val Participants = Set(0, 1, 2)
  pure val Staff = 0
  pure val Capacity = 1

  pure val Statuses = Set(
    "none", "registered", "waitlisted", "confirmed", "checkedIn",
    "attended", "cancelled", "noShow", "pendingApproval",
  )
  pure val SeatHoldingStatuses = Set("registered", "confirmed", "checkedIn", "attended")
  pure val CancellableStatuses = Set("registered", "confirmed", "waitlisted", "pendingApproval")
  pure val TransferableStatuses = Set("registered", "confirmed", "waitlisted", "pendingApproval")
  // Statuses cascade-cancelled by cancelOccurrence / archiveEventType.
  // attended and noShow are terminal and survive the cascade.
  pure val CascadeCancelStatuses = Set("registered", "waitlisted", "confirmed", "checkedIn", "pendingApproval")
  pure val Ratings = Set(1, 2, 3, 4, 5)
  pure val RegistrationModes = Set("open", "approval")
  pure val VisibilityValues = Set("public", "unlisted", "private")
  pure val OccurrenceStatuses = Set("scheduled", "cancelled", "completed")
  pure val EventTypeStatuses = Set("active", "archived")
  pure val CodeTokens = Set("code0", "code1", "code2")
  pure val AllCodes = Set("code0", "code1", "code2", "bogus")

  // ----- pure helpers ---------------------------------------------------------
  pure def isStaff(u: int): bool = u == Staff

  pure def isSeatHolding(s: str): bool = SeatHoldingStatuses.contains(s)

  pure def seatHoldingCount(statuses: int -> str): int =
    Participants.fold(0, (acc, u) =>
      if (isSeatHolding(statuses.get(u))) acc + 1 else acc)

  pure def countInList(l: List[int], x: int): int =
    l.foldl(0, (acc, e) => if (e == x) acc + 1 else acc)

  pure def noDupesInList(l: List[int]): bool =
    l.indices().forall(i =>
      l.indices().forall(j => (i < j) implies l.nth(i) != l.nth(j)))

  pure def activeRowStatus(s: str): bool = not(s == "none" or s == "cancelled")

  pure def orderMatchesRows(order: List[int], statuses: int -> str): bool =
    order.indices().forall(i => order.nth(i).in(Participants)) and
    Participants.forall(u =>
      (countInList(order, u) == 1) == activeRowStatus(statuses.get(u)))

  // Waitlist is derived from creation order (Convex index orders by
  // _creationTime ascending within the status key).
  pure def waitlistOf(statuses: int -> str, order: List[int]): List[int] =
    order.select(u => statuses.get(u) == "waitlisted")

  pure def orderForStatuses(order: List[int], statuses: int -> str): List[int] =
    order.select(u => activeRowStatus(statuses.get(u)))

  pure def replaceInOrder(order: List[int], fromP: int, toP: int): List[int] =
    order.foldl(List(), (acc, u) =>
      if (u == fromP) acc.append(toP) else acc.append(u))

  // Abstracted shared/checkin.ts checkInCodeFor: bijection participant -> token.
  pure def codeFor(p: int): str =
    if (p == 0) "code0" else if (p == 1) "code1" else "code2"

  pure def codeOwner(c: str): int =
    if (c == "code0") 0 else if (c == "code1") 1 else if (c == "code2") 2 else 0

  // Registration status selection in createRegistrationRecord.
  pure def registerStatusFor(mode: str, statuses: int -> str): str =
    if (mode == "approval") "pendingApproval"
    else if (seatHoldingCount(statuses) < Capacity) "registered"
    else "waitlisted"

  pure def approveStatusFor(statuses: int -> str): str =
    if (seatHoldingCount(statuses) < Capacity) "registered" else "waitlisted"

  // cancelRegistrationRecord: patch cancelled; if it was seat-holding,
  // recountAndPromote promotes the FIFO waitlist head when occurrence is
  // scheduled (future assumed).
  pure def cancelStatuses(
    statuses: int -> str,
    order: List[int],
    p: int,
    occStatus: str,
  ): int -> str =
    if (
      isSeatHolding(statuses.get(p)) and
      occStatus == "scheduled" and
      waitlistOf(statuses, order).length() > 0
    )
      statuses.set(p, "cancelled").set(waitlistOf(statuses, order).head(), "registered")
    else
      statuses.set(p, "cancelled")

  // transitionLoadedRegistration noShow path calls recountAndPromote.
  pure def noShowStatuses(
    statuses: int -> str,
    order: List[int],
    p: int,
    occStatus: str,
  ): int -> str =
    if (occStatus == "scheduled" and waitlistOf(statuses, order).length() > 0)
      statuses.set(p, "noShow").set(waitlistOf(statuses, order).head(), "registered")
    else
      statuses.set(p, "noShow")

  // cancelOccurrence / archiveEventType cascade: active statuses -> cancelled;
  // attended and noShow remain.
  pure def cascadeCancelStatuses(statuses: int -> str): int -> str =
    Participants.fold(statuses, (acc, u) =>
      if (CascadeCancelStatuses.contains(acc.get(u))) acc.set(u, "cancelled")
      else acc)

  // completeOccurrence: registered/confirmed -> noShow;
  // waitlisted/pendingApproval -> cancelled; checkedIn/attended remain.
  pure def completeStatuses(statuses: int -> str): int -> str =
    Participants.fold(statuses, (acc, u) =>
      if (acc.get(u) == "registered" or acc.get(u) == "confirmed")
        acc.set(u, "noShow")
      else if (acc.get(u) == "waitlisted" or acc.get(u) == "pendingApproval")
        acc.set(u, "cancelled")
      else acc)

  // Publishing discovery exposure predicates (convex/publishing/discovery.ts).
  pure def publicListVisible(v: str, etStatus: str): bool =
    etStatus == "active" and v == "public"

  pure def publicDetailVisible(v: str, etStatus: str): bool =
    etStatus == "active" and (v == "public" or v == "unlisted")

  pure def publicIcalListVisible(v: str, etStatus: str): bool =
    etStatus == "active" and v == "public"

  pure def publicIcalSingleVisible(v: str, etStatus: str): bool =
    etStatus == "active" and (v == "public" or v == "unlisted")

  // ----- state ----------------------------------------------------------------
  // registrations.status per participant (none = no active row slot).
  var regStatus: int -> str
  // creation order of non-cancelled registration rows (FIFO waitlist source).
  var regOrder: List[int]
  var occurrenceStatus: str
  var eventTypeStatus: str
  var visibility: str
  var registrationMode: str
  // occurrences.registeredCount cache.
  var registeredCountCache: int
  // history: participant ever reached checkedIn/attended.
  var everCheckedIn: int -> bool
  // eventFeedback one-row-per-participant-per-occurrence abstraction.
  var feedbackBy: int -> bool
  var feedbackRating: int -> int // 0 = no feedback, else 1..5
  // ghost check bit: all action guard/transition predicates held.
  var ghostOk: bool

  // ----- initialization -------------------------------------------------------
  action init = all {
    regStatus' = Participants.mapBy(_ => "none"),
    regOrder' = List(),
    occurrenceStatus' = "scheduled",
    eventTypeStatus' = "active",
    visibility' = "public",
    registrationMode' = "approval",
    registeredCountCache' = 0,
    everCheckedIn' = Participants.mapBy(_ => false),
    feedbackBy' = Participants.mapBy(_ => false),
    feedbackRating' = Participants.mapBy(_ => 0),
    ghostOk' = true,
  }

  // ----- registration actions -------------------------------------------------
  // registerForOccurrence / createRegistrationRecord: participant registers
  // for themselves; duplicate active guard; approval -> pendingApproval;
  // open -> registered iff seat free else waitlisted. Cache patched only when
  // registered (live seatCount + 1).
  action register(p: int): bool = all {
    Participants.contains(p),
    occurrenceStatus == "scheduled",
    eventTypeStatus == "active",
    visibility != "private" or isStaff(p),
    regStatus.get(p) == "none" or regStatus.get(p) == "cancelled",
    regStatus' = regStatus.set(p, registerStatusFor(registrationMode, regStatus)),
    regOrder' = regOrder.append(p),
    occurrenceStatus' = occurrenceStatus,
    eventTypeStatus' = eventTypeStatus,
    visibility' = visibility,
    registrationMode' = registrationMode,
    registeredCountCache' =
      if (registerStatusFor(registrationMode, regStatus) == "registered")
        seatHoldingCount(regStatus) + 1
      else registeredCountCache,
    everCheckedIn' = everCheckedIn,
    feedbackBy' = feedbackBy,
    feedbackRating' = feedbackRating,
    ghostOk' = (ghostOk and
      Participants.contains(p) and
      occurrenceStatus == "scheduled" and
      eventTypeStatus == "active" and
      (visibility != "private" or isStaff(p)) and
      (regStatus.get(p) == "none" or regStatus.get(p) == "cancelled") and
      registerStatusFor(registrationMode, regStatus) ==
        (if (registrationMode == "approval") "pendingApproval"
         else if (seatHoldingCount(regStatus) < Capacity) "registered"
         else "waitlisted")),
  }

  // approveRegistration: staff only; pendingApproval only; occurrence must be
  // scheduled (code rejects cancelled and non-scheduled); result registered
  // iff seat free else waitlisted; cache patched only when registered.
  action approveRegistration(a: int, p: int): bool = all {
    Users.contains(a),
    isStaff(a),
    Participants.contains(p),
    a != p,
    regStatus.get(p) == "pendingApproval",
    occurrenceStatus == "scheduled",
    regStatus' = regStatus.set(p, approveStatusFor(regStatus)),
    regOrder' = regOrder,
    occurrenceStatus' = occurrenceStatus,
    eventTypeStatus' = eventTypeStatus,
    visibility' = visibility,
    registrationMode' = registrationMode,
    registeredCountCache' =
      if (approveStatusFor(regStatus) == "registered")
        seatHoldingCount(regStatus) + 1
      else registeredCountCache,
    everCheckedIn' = everCheckedIn,
    feedbackBy' = feedbackBy,
    feedbackRating' = feedbackRating,
    ghostOk' = (ghostOk and
      isStaff(a) and
      a != p and
      regStatus.get(p) == "pendingApproval" and
      occurrenceStatus == "scheduled" and
      approveStatusFor(regStatus) ==
        (if (seatHoldingCount(regStatus) < Capacity) "registered" else "waitlisted")),
  }

  // rejectRegistration: staff only; pendingApproval -> cancelled; no seat
  // side effects (pendingApproval holds no seat).
  action rejectRegistration(a: int, p: int): bool = all {
    Users.contains(a),
    isStaff(a),
    Participants.contains(p),
    regStatus.get(p) == "pendingApproval",
    regStatus' = regStatus.set(p, "cancelled"),
    regOrder' = regOrder.select(u => u != p),
    occurrenceStatus' = occurrenceStatus,
    eventTypeStatus' = eventTypeStatus,
    visibility' = visibility,
    registrationMode' = registrationMode,
    registeredCountCache' = registeredCountCache,
    everCheckedIn' = everCheckedIn,
    feedbackBy' = feedbackBy,
    feedbackRating' = feedbackRating,
    ghostOk' = (ghostOk and isStaff(a) and regStatus.get(p) == "pendingApproval"),
  }

  // cancelRegistration / cancelRegistrationRecord: owner or staff; allowed
  // from registered/confirmed/waitlisted/pendingApproval (code throws on
  // checkedIn/attended/noShow; cancelled is an idempotent no-op disabled
  // here). Seat holders trigger recountAndPromote (FIFO waitlist promotion on
  // scheduled occurrence); cache is recomputed from live rows.
  action cancelRegistration(a: int, p: int): bool = all {
    Users.contains(a),
    Participants.contains(p),
    isStaff(a) or a == p,
    CancellableStatuses.contains(regStatus.get(p)),
    regStatus' = cancelStatuses(regStatus, regOrder, p, occurrenceStatus),
    regOrder' = regOrder.select(u => u != p),
    occurrenceStatus' = occurrenceStatus,
    eventTypeStatus' = eventTypeStatus,
    visibility' = visibility,
    registrationMode' = registrationMode,
    registeredCountCache' =
      if (isSeatHolding(regStatus.get(p)))
        seatHoldingCount(cancelStatuses(regStatus, regOrder, p, occurrenceStatus))
      else registeredCountCache,
    everCheckedIn' = everCheckedIn,
    feedbackBy' = feedbackBy,
    feedbackRating' = feedbackRating,
    ghostOk' = (ghostOk and
      (isStaff(a) or a == p) and
      CancellableStatuses.contains(regStatus.get(p)) and
      // if promotion occurred, the promoted row is the FIFO head
      (
        not(
          isSeatHolding(regStatus.get(p)) and
          occurrenceStatus == "scheduled" and
          waitlistOf(regStatus, regOrder).length() > 0
        ) or
        cancelStatuses(regStatus, regOrder, p, occurrenceStatus).get(
          waitlistOf(regStatus, regOrder).head()
        ) == "registered"
      )),
  }

  // confirmRegistration: staff only; registered -> confirmed; occurrence
  // status cancelled is rejected by transitionLoadedRegistration.
  action confirmRegistration(a: int, p: int): bool = all {
    Users.contains(a),
    isStaff(a),
    Participants.contains(p),
    regStatus.get(p) == "registered",
    occurrenceStatus != "cancelled",
    regStatus' = regStatus.set(p, "confirmed"),
    regOrder' = regOrder,
    occurrenceStatus' = occurrenceStatus,
    eventTypeStatus' = eventTypeStatus,
    visibility' = visibility,
    registrationMode' = registrationMode,
    registeredCountCache' = registeredCountCache,
    everCheckedIn' = everCheckedIn,
    feedbackBy' = feedbackBy,
    feedbackRating' = feedbackRating,
    ghostOk' = (ghostOk and
      isStaff(a) and
      regStatus.get(p) == "registered" and
      occurrenceStatus != "cancelled"),
  }

  // checkInRegistration: staff only; registered/confirmed -> checkedIn.
  action checkInRegistration(a: int, p: int): bool = all {
    Users.contains(a),
    isStaff(a),
    Participants.contains(p),
    regStatus.get(p) == "registered" or regStatus.get(p) == "confirmed",
    occurrenceStatus != "cancelled",
    regStatus' = regStatus.set(p, "checkedIn"),
    regOrder' = regOrder,
    occurrenceStatus' = occurrenceStatus,
    eventTypeStatus' = eventTypeStatus,
    visibility' = visibility,
    registrationMode' = registrationMode,
    registeredCountCache' = registeredCountCache,
    everCheckedIn' = everCheckedIn.set(p, true),
    feedbackBy' = feedbackBy,
    feedbackRating' = feedbackRating,
    ghostOk' = (ghostOk and
      isStaff(a) and
      (regStatus.get(p) == "registered" or regStatus.get(p) == "confirmed") and
      occurrenceStatus != "cancelled"),
  }

  // markAttendedRegistration: staff only; checkedIn -> attended; allowed on
  // completed occurrence (transitionLoadedRegistration rejects only cancelled).
  action markAttendedRegistration(a: int, p: int): bool = all {
    Users.contains(a),
    isStaff(a),
    Participants.contains(p),
    regStatus.get(p) == "checkedIn",
    occurrenceStatus != "cancelled",
    regStatus' = regStatus.set(p, "attended"),
    regOrder' = regOrder,
    occurrenceStatus' = occurrenceStatus,
    eventTypeStatus' = eventTypeStatus,
    visibility' = visibility,
    registrationMode' = registrationMode,
    registeredCountCache' = registeredCountCache,
    everCheckedIn' = everCheckedIn.set(p, true),
    feedbackBy' = feedbackBy,
    feedbackRating' = feedbackRating,
    ghostOk' = (ghostOk and
      isStaff(a) and
      regStatus.get(p) == "checkedIn" and
      occurrenceStatus != "cancelled"),
  }

  // markNoShowRegistration: staff only; registered/confirmed -> noShow;
  // frees a seat and recountAndPromote promotes FIFO waitlist on scheduled
  // occurrence; cache patched to live seat count.
  action markNoShowRegistration(a: int, p: int): bool = all {
    Users.contains(a),
    isStaff(a),
    Participants.contains(p),
    regStatus.get(p) == "registered" or regStatus.get(p) == "confirmed",
    occurrenceStatus != "cancelled",
    regStatus' = noShowStatuses(regStatus, regOrder, p, occurrenceStatus),
    regOrder' = regOrder,
    occurrenceStatus' = occurrenceStatus,
    eventTypeStatus' = eventTypeStatus,
    visibility' = visibility,
    registrationMode' = registrationMode,
    registeredCountCache' =
      seatHoldingCount(noShowStatuses(regStatus, regOrder, p, occurrenceStatus)),
    everCheckedIn' = everCheckedIn,
    feedbackBy' = feedbackBy,
    feedbackRating' = feedbackRating,
    ghostOk' = (ghostOk and
      isStaff(a) and
      (regStatus.get(p) == "registered" or regStatus.get(p) == "confirmed") and
      occurrenceStatus != "cancelled" and
      (
        not(
          occurrenceStatus == "scheduled" and
          waitlistOf(regStatus, regOrder).length() > 0
        ) or
        noShowStatuses(regStatus, regOrder, p, occurrenceStatus).get(
          waitlistOf(regStatus, regOrder).head()
        ) == "registered"
      )),
  }

  // transferRegistration: owner or staff (booking.manage relationship owner /
  // staff-tier); status transferable (registered/confirmed/waitlisted/
  // pendingApproval); target != source, active member (all users active here),
  // no active registration (status none/cancelled); row moves to target,
  // status unchanged, creation order position preserved, seat count
  // unchanged, checkInCode rotates because participant changed.
  action transferRegistration(a: int, p: int, t: int): bool = all {
    Users.contains(a),
    Participants.contains(p),
    Participants.contains(t),
    isStaff(a) or a == p,
    t != p,
    occurrenceStatus == "scheduled",
    eventTypeStatus == "active",
    visibility != "private" or isStaff(a),
    TransferableStatuses.contains(regStatus.get(p)),
    regStatus.get(t) == "none" or regStatus.get(t) == "cancelled",
    regStatus' = regStatus.set(p, "none").set(t, regStatus.get(p)),
    regOrder' = replaceInOrder(regOrder, p, t),
    occurrenceStatus' = occurrenceStatus,
    eventTypeStatus' = eventTypeStatus,
    visibility' = visibility,
    registrationMode' = registrationMode,
    registeredCountCache' = registeredCountCache,
    everCheckedIn' = everCheckedIn,
    feedbackBy' = feedbackBy,
    feedbackRating' = feedbackRating,
    ghostOk' = (ghostOk and
      (isStaff(a) or a == p) and
      t != p and
      occurrenceStatus == "scheduled" and
      eventTypeStatus == "active" and
      (visibility != "private" or isStaff(a)) and
      TransferableStatuses.contains(regStatus.get(p)) and
      (regStatus.get(t) == "none" or regStatus.get(t) == "cancelled") and
      seatHoldingCount(regStatus.set(p, "none").set(t, regStatus.get(p))) ==
        seatHoldingCount(regStatus) and
      regStatus.set(p, "none").set(t, regStatus.get(p)).get(t) == regStatus.get(p) and
      regStatus.set(p, "none").set(t, regStatus.get(p)).get(p) == "none" and
      codeFor(p) != codeFor(t)),
  }

  // checkInByCode: staff only; code lookup maps to a participant whose
  // registration is registered/confirmed; occurrence cancelled rejected by
  // transitionLoadedRegistration; -> checkedIn.
  action checkInByCode(a: int, code: str): bool = all {
    Users.contains(a),
    isStaff(a),
    AllCodes.contains(code),
    CodeTokens.contains(code),
    Participants.contains(codeOwner(code)),
    regStatus.get(codeOwner(code)) == "registered" or
      regStatus.get(codeOwner(code)) == "confirmed",
    occurrenceStatus != "cancelled",
    regStatus' = regStatus.set(codeOwner(code), "checkedIn"),
    regOrder' = regOrder,
    occurrenceStatus' = occurrenceStatus,
    eventTypeStatus' = eventTypeStatus,
    visibility' = visibility,
    registrationMode' = registrationMode,
    registeredCountCache' = registeredCountCache,
    everCheckedIn' = everCheckedIn.set(codeOwner(code), true),
    feedbackBy' = feedbackBy,
    feedbackRating' = feedbackRating,
    ghostOk' = (ghostOk and
      isStaff(a) and
      CodeTokens.contains(code) and
      code == codeFor(codeOwner(code)) and
      Participants.contains(codeOwner(code)) and
      (regStatus.get(codeOwner(code)) == "registered" or
        regStatus.get(codeOwner(code)) == "confirmed") and
      occurrenceStatus != "cancelled"),
  }

  // submitFeedback: active member (org.read; all users active); occurrence
  // must be completed (code also accepts a scheduled occurrence past endsAt —
  // time-based, abstracted here) and not cancelled; registration currently
  // checkedIn or attended; rating integer 1..5; one per participant per
  // occurrence (duplicate disabled).
  action submitFeedback(p: int, rating: int): bool = all {
    Participants.contains(p),
    Ratings.contains(rating),
    occurrenceStatus == "completed",
    regStatus.get(p) == "checkedIn" or regStatus.get(p) == "attended",
    not(feedbackBy.get(p)),
    regStatus' = regStatus,
    regOrder' = regOrder,
    occurrenceStatus' = occurrenceStatus,
    eventTypeStatus' = eventTypeStatus,
    visibility' = visibility,
    registrationMode' = registrationMode,
    registeredCountCache' = registeredCountCache,
    everCheckedIn' = everCheckedIn,
    feedbackBy' = feedbackBy.set(p, true),
    feedbackRating' = feedbackRating.set(p, rating),
    ghostOk' = (ghostOk and
      Ratings.contains(rating) and
      occurrenceStatus == "completed" and
      (regStatus.get(p) == "checkedIn" or regStatus.get(p) == "attended") and
      not(feedbackBy.get(p))),
  }

  // updateEventType(registrationMode): staff only; both configs reachable.
  action setRegistrationMode(a: int, m: str): bool = all {
    Users.contains(a),
    isStaff(a),
    RegistrationModes.contains(m),
    m != registrationMode,
    regStatus' = regStatus,
    regOrder' = regOrder,
    occurrenceStatus' = occurrenceStatus,
    eventTypeStatus' = eventTypeStatus,
    visibility' = visibility,
    registrationMode' = m,
    registeredCountCache' = registeredCountCache,
    everCheckedIn' = everCheckedIn,
    feedbackBy' = feedbackBy,
    feedbackRating' = feedbackRating,
    ghostOk' = (ghostOk and
      isStaff(a) and
      RegistrationModes.contains(m) and
      m != registrationMode),
  }

  // updateEventType(visibility): staff only; public/unlisted/private.
  action setVisibility(a: int, v: str): bool = all {
    Users.contains(a),
    isStaff(a),
    VisibilityValues.contains(v),
    v != visibility,
    regStatus' = regStatus,
    regOrder' = regOrder,
    occurrenceStatus' = occurrenceStatus,
    eventTypeStatus' = eventTypeStatus,
    visibility' = v,
    registrationMode' = registrationMode,
    registeredCountCache' = registeredCountCache,
    everCheckedIn' = everCheckedIn,
    feedbackBy' = feedbackBy,
    feedbackRating' = feedbackRating,
    ghostOk' = (ghostOk and
      isStaff(a) and
      VisibilityValues.contains(v) and
      v != visibility),
  }

  // cancelOccurrence: staff only; scheduled only (cancelled is no-op,
  // completed throws); cascades registered/waitlisted/confirmed/checkedIn/
  // pendingApproval -> cancelled; attended/noShow survive; registeredCount =
  // attended count (= live seat-holding count after cascade).
  action cancelOccurrence(a: int): bool = all {
    Users.contains(a),
    isStaff(a),
    occurrenceStatus == "scheduled",
    regStatus' = cascadeCancelStatuses(regStatus),
    regOrder' = orderForStatuses(regOrder, cascadeCancelStatuses(regStatus)),
    occurrenceStatus' = "cancelled",
    eventTypeStatus' = eventTypeStatus,
    visibility' = visibility,
    registrationMode' = registrationMode,
    registeredCountCache' = seatHoldingCount(cascadeCancelStatuses(regStatus)),
    everCheckedIn' = everCheckedIn,
    feedbackBy' = feedbackBy,
    feedbackRating' = feedbackRating,
    ghostOk' = (ghostOk and isStaff(a) and occurrenceStatus == "scheduled"),
  }

  // completeOccurrence: staff only; scheduled only; registered/confirmed ->
  // noShow; waitlisted/pendingApproval -> cancelled; checkedIn/attended kept;
  // registeredCount = checkedIn + attended (live seat-holding count).
  action completeOccurrence(a: int): bool = all {
    Users.contains(a),
    isStaff(a),
    occurrenceStatus == "scheduled",
    regStatus' = completeStatuses(regStatus),
    regOrder' = orderForStatuses(regOrder, completeStatuses(regStatus)),
    occurrenceStatus' = "completed",
    eventTypeStatus' = eventTypeStatus,
    visibility' = visibility,
    registrationMode' = registrationMode,
    registeredCountCache' = seatHoldingCount(completeStatuses(regStatus)),
    everCheckedIn' = everCheckedIn,
    feedbackBy' = feedbackBy,
    feedbackRating' = feedbackRating,
    ghostOk' = (ghostOk and isStaff(a) and occurrenceStatus == "scheduled"),
  }

  // archiveEventType: staff only; sets archived; if occurrence is scheduled,
  // cancels it and cascades active registrations (pendingApproval included);
  // attended/noShow survive; registeredCount = live seat-holding count
  // (attended rows), matching the fixed code.
  action archiveEventType(a: int): bool = all {
    Users.contains(a),
    isStaff(a),
    eventTypeStatus == "active",
    regStatus' =
      if (occurrenceStatus == "scheduled")
        cascadeCancelStatuses(regStatus)
      else regStatus,
    regOrder' =
      if (occurrenceStatus == "scheduled")
        orderForStatuses(regOrder, cascadeCancelStatuses(regStatus))
      else regOrder,
    occurrenceStatus' =
      if (occurrenceStatus == "scheduled") "cancelled" else occurrenceStatus,
    eventTypeStatus' = "archived",
    visibility' = visibility,
    registrationMode' = registrationMode,
    registeredCountCache' =
      if (occurrenceStatus == "scheduled")
        seatHoldingCount(cascadeCancelStatuses(regStatus))
      else registeredCountCache,
    everCheckedIn' = everCheckedIn,
    feedbackBy' = feedbackBy,
    feedbackRating' = feedbackRating,
    ghostOk' = (ghostOk and isStaff(a) and eventTypeStatus == "active"),
  }

  // ----- step -----------------------------------------------------------------
  action step = any {
    { nondet p = Participants.oneOf() register(p) },
    {
      nondet a = Users.oneOf()
      nondet p = Participants.oneOf()
      any {
        approveRegistration(a, p),
        rejectRegistration(a, p),
        cancelRegistration(a, p),
        confirmRegistration(a, p),
        checkInRegistration(a, p),
        markAttendedRegistration(a, p),
        markNoShowRegistration(a, p),
      }
    },
    {
      nondet a = Users.oneOf()
      nondet p = Participants.oneOf()
      nondet t = Participants.oneOf()
      transferRegistration(a, p, t)
    },
    {
      nondet a = Users.oneOf()
      nondet c = AllCodes.oneOf()
      checkInByCode(a, c)
    },
    {
      nondet p = Participants.oneOf()
      nondet r = Ratings.oneOf()
      submitFeedback(p, r)
    },
    {
      nondet a = Users.oneOf()
      nondet m = RegistrationModes.oneOf()
      setRegistrationMode(a, m)
    },
    {
      nondet a = Users.oneOf()
      nondet v = VisibilityValues.oneOf()
      setVisibility(a, v)
    },
    {
      nondet a = Users.oneOf()
      any {
        cancelOccurrence(a),
        completeOccurrence(a),
        archiveEventType(a),
      }
    },
  }

  // ----- invariants -----------------------------------------------------------

  invariant statuses_and_enums_valid =
    Participants.forall(p => regStatus.get(p).in(Statuses)) and
    occurrenceStatus.in(OccurrenceStatuses) and
    eventTypeStatus.in(EventTypeStatuses) and
    visibility.in(VisibilityValues) and
    registrationMode.in(RegistrationModes)

  // pendingApproval never holds a seat, never sits in the waitlist, and the
  // live seat-holding count (which excludes it) never exceeds capacity.
  invariant pending_approval_holds_no_seat =
    Participants.forall(p =>
      regStatus.get(p) == "pendingApproval" implies
        (not(isSeatHolding(regStatus.get(p))) and
         countInList(waitlistOf(regStatus, regOrder), p) == 0)) and
    seatHoldingCount(regStatus) <= Capacity

  // occurrences.registeredCount cache equals live seat-holding rows (and is
  // bounded by capacity).
  invariant registered_count_cache_matches_live =
    registeredCountCache == seatHoldingCount(regStatus) and
    registeredCountCache >= 0 and
    registeredCountCache <= Capacity

  // a non-empty waitlist implies every seat is full.
  invariant waitlist_implies_seats_full =
    waitlistOf(regStatus, regOrder).length() > 0 implies
      seatHoldingCount(regStatus) == Capacity

  // regOrder is exactly the non-cancelled rows (active-registration
  // uniqueness per participant; no duplicates; transfer replaces in place).
  invariant reg_order_matches_active_rows =
    orderMatchesRows(regOrder, regStatus) and noDupesInList(regOrder)

  // transferable statuses (and thus pendingApproval) only exist while the
  // occurrence is scheduled; cascades/complete remove them otherwise.
  invariant transferable_only_on_scheduled =
    Participants.forall(p =>
      TransferableStatuses.contains(regStatus.get(p)) implies
        occurrenceStatus == "scheduled")

  // cancelled occurrence has no active registrations (pendingApproval
  // included); attended/noShow/cancelled/none may remain.
  invariant cancelled_occurrence_no_active_registrations =
    occurrenceStatus == "cancelled" implies
      Participants.forall(p =>
        not(CascadeCancelStatuses.contains(regStatus.get(p))))

  // completed occurrence only has terminal statuses.
  invariant completed_occurrence_terminal_statuses =
    occurrenceStatus == "completed" implies
      Participants.forall(p =>
        regStatus.get(p).in(Set("none", "cancelled", "noShow", "checkedIn", "attended")))

  invariant archived_event_type_not_scheduled =
    eventTypeStatus == "archived" implies occurrenceStatus != "scheduled"

  // feedback only after checkIn/attend history; one row per participant;
  // rating is 1..5 when present and 0 when absent.
  invariant feedback_only_after_checkin_or_attend =
    Participants.forall(p =>
      feedbackBy.get(p) implies
        (everCheckedIn.get(p) and Ratings.contains(feedbackRating.get(p)))) and
    Participants.forall(p =>
      not(feedbackBy.get(p)) implies feedbackRating.get(p) == 0)

  invariant checked_in_or_attended_implies_history =
    Participants.forall(p =>
      (regStatus.get(p) == "checkedIn" or regStatus.get(p) == "attended") implies
        everCheckedIn.get(p))

  // check-in code abstraction is a bijection participant <-> code token.
  invariant check_in_codes_bijective =
    Participants.forall(p =>
      CodeTokens.contains(codeFor(p)) and codeOwner(codeFor(p)) == p) and
    CodeTokens.forall(c =>
      Participants.contains(codeOwner(c)) and codeFor(codeOwner(c)) == c)

  // public discovery list only exposes active + public types.
  invariant public_list_only_active_public =
    publicListVisible(visibility, eventTypeStatus) implies
      (visibility == "public" and eventTypeStatus == "active")

  // private event types are never exposed by list, detail, or iCal.
  invariant private_type_never_discoverable =
    visibility == "private" implies
      (not(publicListVisible(visibility, eventTypeStatus)) and
       not(publicDetailVisible(visibility, eventTypeStatus)) and
       not(publicIcalListVisible(visibility, eventTypeStatus)) and
       not(publicIcalSingleVisible(visibility, eventTypeStatus)))

  // unlisted event types are reachable by direct slug/detail and explicit
  // iCal slug, but never appear in public list or org-wide iCal feed.
  invariant unlisted_direct_only =
    visibility == "unlisted" implies
      (not(publicListVisible(visibility, eventTypeStatus)) and
       not(publicIcalListVisible(visibility, eventTypeStatus)))

  invariant archived_type_never_public =
    eventTypeStatus == "archived" implies
      (not(publicListVisible(visibility, eventTypeStatus)) and
       not(publicDetailVisible(visibility, eventTypeStatus)) and
       not(publicIcalListVisible(visibility, eventTypeStatus)) and
       not(publicIcalSingleVisible(visibility, eventTypeStatus)))

  invariant public_active_type_visible =
    eventTypeStatus == "active" and visibility == "public" implies
      (publicListVisible(visibility, eventTypeStatus) and
       publicDetailVisible(visibility, eventTypeStatus) and
       publicIcalListVisible(visibility, eventTypeStatus) and
       publicIcalSingleVisible(visibility, eventTypeStatus))

  // ghost: every executed action's guard and transition postcondition held.
  invariant guard_and_transition_checks_hold = ghostOk
}
