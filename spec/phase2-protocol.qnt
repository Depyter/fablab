// Phase 2 protocol -- Quint specification (small finite instance)
// =================================================================
// Sources modeled (branch rebuild/backend-v2):
//   convex/events/registrations.ts  register / cancel+promote / confirm /
//                                   check-in / attend, SEAT_HOLDING statuses
//   convex/events/occurrences.ts    resource capacity via canFitQuantity()
//   shared/availability.ts          overlaps / peakUsageDuring / canFitQuantity
//   convex/catalog/materials.ts     adjustStock routed through the ledger
//   shared/ledger.ts                applyStockMovement: result must stay >= 0
//   convex/filesGateway/files.ts    trackUpload / moderation (fail-closed) /
//                                   claimGatewayFiles / purgeOrphanedFiles
//
// Finite instance: 3 participants (0,1,2), ONE occurrence of capacity 2,
// one resource pool (total quantity 2) shared by two fixed overlapping
// windows, one material (initial stock 3), one file record.
//
// Simplifications (deliberate; each mirrors the brief):
//  1. The occurrence is always "scheduled" and in the future. Occurrence
//     cancel/complete, org/authz/policy checks, form validation and all
//     timestamps are omitted; the file grace period is a boolean `fileOld`
//     flipped by a tick action instead of a 24h cutoff.
//  2. markNoShow IS modeled (registered/confirmed -> "noShow", frees the
//     seat and promotes via the same path as a seat-holding cancel).
//     History: at spec creation the code's markNoShow freed a seat
//     without promoting (flagged by the spec author); the code was then
//     fixed -- transitionRegistration recounts and promotes on noShow via
//     recountAndPromote -- and this action was added to match.
//     cancelRegistration in the code rejects checkedIn/attended/noShow
//     cancels and is idempotent on already-cancelled rows; modeled here
//     as enabled only from registered/confirmed/waitlisted.
//  3. Duplicate registration collapses to one status slot per participant:
//     register is enabled iff status is "none" (no row) or "cancelled",
//     mirroring the duplicate check in registerForOccurrence. Cancel of an
//     already-cancelled registration is idempotent in the code; here it is
//     a disabled (stutter-equivalent) action. `registeredCountCache`
//     mirrors occurrences.registeredCount and its patch sites.
//  4. Resources: occurrence windows A=[10,20) and B=[15,25) overlap, each
//     reservation consumes quantity 1 (expandAndInsert does exactly this).
//     A "holder" reserving A/B stands for an occurrence being inserted;
//     releasing stands for the window passing / cancellation freeing the
//     pool (there is no per-actor holder in the code). The general
//     peak-usage computation of canFitQuantity reduces exactly here: both
//     windows cover the overlap region [15,20), so the peak usage during
//     either candidate is |A|+|B| existing units. The resource "status
//     must be available" pre-check and quantities > 1 are omitted.
//  5. Stock moves by 1 unit. consume is guarded by stock > 0 (the
//     ledger's next >= 0 rule); restore is allowed only up to what that
//     same actor previously consumed (a per-actor counter), so in this
//     model stock can never exceed the initial stock. The real
//     adjustStock also accepts arbitrary positive "adjustment" deltas,
//     which could raise stock above initial -- omitted here, hence the
//     bound invariant is stated for the modeled consume/restore pair.
//  6. Files: ONE record, already uploaded (status=pending,
//     moderationStatus=pending, as trackUpload inserts it). The two real
//     fields are kept separate: moderation to "clean" leaves status
//     "pending"; claiming (clean only, uploader/admin check omitted --
//     any actor may claim here, which makes the moderation invariant
//     stronger) sets status "claimed"; "flagged" sets both fields and is
//     terminal. "skipped" moderation (no API key) is omitted; pending
//     still blocks claiming (fail-closed). Purge follows
//     purgeOrphanedFiles literally: it deletes records whose *status* is
//     "pending" past the grace cutoff -- that includes clean-but-
//     unclaimed files. "Purged" is modeled as a terminal deleted state;
//     re-uploading would be a new record and is not modeled.
//  7. Every action assigns every variable (unchanged ones explicitly):
//     Quint 0.35 requires a uniform update set across `any` branches.

module phase2_protocol {
  // ----- finite instance parameters -------------------------------------
  pure val Participants = Set(0, 1, 2)
  pure val Capacity = 2
  pure val ResourceTotal = 2
  pure val InitialStock = 3

  // ----- state ------------------------------------------------------------
  // registrations.status per participant (one slot per participant)
  var regStatus: int -> str
  // FIFO waitlist: registration order, mirrors the `order("asc")` promotion
  var waitlistQueue: List[int]
  // occurrences.registeredCount cache (registrations.ts patches it)
  var registeredCountCache: int
  // resource reservations: participants holding 1 unit for window A / B
  var resourceHoldersA: Set[int]
  var resourceHoldersB: Set[int]
  // catalogMaterials.currentStockMilli (unit scale abstracted to units)
  var stock: int
  // per-actor net consumption, the only basis for a modeled restore
  var consumedBy: int -> int
  // fileRecords.status / fileRecords.moderationStatus (deleted = "purged")
  var fileStatus: str
  var moderationStatus: str
  // true once the 24h purge grace period has elapsed (tick action)
  var fileOld: bool
  // history bit: a claim transition happened from moderationStatus="clean"
  var claimedFromClean: bool

  // ----- pure helpers -------------------------------------------------------
  // SEAT_HOLDING in registrations.ts: seats are held by these four statuses
  pure def isSeatHolding(s: str): bool =
    s == "registered" or s == "confirmed" or s == "checkedIn" or s == "attended"

  pure def seatHoldingCount(statuses: int -> str): int =
    Participants.fold(0, (acc, p) => if (isSeatHolding(statuses.get(p))) acc + 1 else acc)

  pure def totalConsumed(consumed: int -> int): int =
    Participants.fold(0, (acc, p) => acc + consumed.get(p))

  pure def countInList(l: List[int], x: int): int =
    l.foldl(0, (acc, e) => if (e == x) acc + 1 else acc)

  // shared/availability.ts canFitQuantity(existing, candidate, qty, total):
  // peakUsageDuring(existing, candidate) + qty <= total. For the two fixed
  // overlapping unit windows A and B the peak is holdersA + holdersB.
  pure def resourcePeak(holdersA: Set[int], holdersB: Set[int]): int =
    holdersA.size() + holdersB.size()

  // ----- initialization -----------------------------------------------------
  action init = all {
    regStatus' = Participants.mapBy(_ => "none"),
    waitlistQueue' = List(),
    registeredCountCache' = 0,
    resourceHoldersA' = Set(),
    resourceHoldersB' = Set(),
    stock' = InitialStock,
    consumedBy' = Participants.mapBy(_ => 0),
    fileStatus' = "pending",
    moderationStatus' = "pending",
    fileOld' = false,
    claimedFromClean' = false,
  }

  // ----- registrations --------------------------------------------------------
  // registerForOccurrence: duplicate-active guard; "registered" iff
  // seatCount < capacity, else appended to the FIFO waitlist.
  action register(p: int): bool = all {
    regStatus.get(p) == "none" or regStatus.get(p) == "cancelled",
    regStatus' = regStatus.set(p, if (seatHoldingCount(regStatus) < Capacity) "registered" else "waitlisted"),
    waitlistQueue' = if (seatHoldingCount(regStatus) < Capacity) waitlistQueue else waitlistQueue.append(p),
    registeredCountCache' = if (seatHoldingCount(regStatus) < Capacity) registeredCountCache + 1 else registeredCountCache,
    resourceHoldersA' = resourceHoldersA,
    resourceHoldersB' = resourceHoldersB,
    stock' = stock,
    consumedBy' = consumedBy,
    fileStatus' = fileStatus,
    moderationStatus' = moderationStatus,
    fileOld' = fileOld,
    claimedFromClean' = claimedFromClean,
  }

  // cancelRegistration: seat-holders free a seat and promote the earliest
  // waitlisted participant (net cache change 0); waitlisted cancellations
  // just leave the queue; none/cancelled cannot cancel here (idempotent
  // no-op in the code, modeled as disabled).
  action cancelRegistration(p: int): bool = all {
    // code rejects checkedIn/attended/noShow cancels; cancelled is an
    // idempotent no-op in the code (disabled/stutter here)
    regStatus.get(p) == "registered" or regStatus.get(p) == "confirmed" or regStatus.get(p) == "waitlisted",
    // promotion fires iff a seat-holder frees a seat, someone is waitlisted,
    // and the freed seat is actually below capacity (the code's guard)
    regStatus' = if (isSeatHolding(regStatus.get(p)) and waitlistQueue.length() > 0 and seatHoldingCount(regStatus) - 1 < Capacity)
      regStatus.set(p, "cancelled").set(waitlistQueue.head(), "registered")
    else
      regStatus.set(p, "cancelled"),
    waitlistQueue' = if (regStatus.get(p) == "waitlisted")
      waitlistQueue.select(q => q != p)
    else if (isSeatHolding(regStatus.get(p)) and waitlistQueue.length() > 0 and seatHoldingCount(regStatus) - 1 < Capacity)
      waitlistQueue.tail()
    else
      waitlistQueue,
    registeredCountCache' = if (isSeatHolding(regStatus.get(p)))
      (if (waitlistQueue.length() > 0 and seatHoldingCount(regStatus) - 1 < Capacity) registeredCountCache else registeredCountCache - 1)
    else
      registeredCountCache,
    resourceHoldersA' = resourceHoldersA,
    resourceHoldersB' = resourceHoldersB,
    stock' = stock,
    consumedBy' = consumedBy,
    fileStatus' = fileStatus,
    moderationStatus' = moderationStatus,
    fileOld' = fileOld,
    claimedFromClean' = claimedFromClean,
  }

  // transitionRegistration wrappers: confirm / check-in / attend
  action confirmRegistration(p: int): bool = all {
    regStatus.get(p) == "registered",
    regStatus' = regStatus.set(p, "confirmed"),
    waitlistQueue' = waitlistQueue,
    registeredCountCache' = registeredCountCache,
    resourceHoldersA' = resourceHoldersA,
    resourceHoldersB' = resourceHoldersB,
    stock' = stock,
    consumedBy' = consumedBy,
    fileStatus' = fileStatus,
    moderationStatus' = moderationStatus,
    fileOld' = fileOld,
    claimedFromClean' = claimedFromClean,
  }

  action checkInRegistration(p: int): bool = all {
    regStatus.get(p) == "registered" or regStatus.get(p) == "confirmed",
    regStatus' = regStatus.set(p, "checkedIn"),
    waitlistQueue' = waitlistQueue,
    registeredCountCache' = registeredCountCache,
    resourceHoldersA' = resourceHoldersA,
    resourceHoldersB' = resourceHoldersB,
    stock' = stock,
    consumedBy' = consumedBy,
    fileStatus' = fileStatus,
    moderationStatus' = moderationStatus,
    fileOld' = fileOld,
    claimedFromClean' = claimedFromClean,
  }

  // markNoShowRegistration: frees the seat and promotes exactly like a
  // seat-holding cancel (recountAndPromote in registrations.ts)
  action markNoShowRegistration(p: int): bool = all {
    regStatus.get(p) == "registered" or regStatus.get(p) == "confirmed",
    regStatus' = if (waitlistQueue.length() > 0 and seatHoldingCount(regStatus) - 1 < Capacity)
      regStatus.set(p, "noShow").set(waitlistQueue.head(), "registered")
    else
      regStatus.set(p, "noShow"),
    waitlistQueue' = if (waitlistQueue.length() > 0 and seatHoldingCount(regStatus) - 1 < Capacity)
      waitlistQueue.tail()
    else
      waitlistQueue,
    registeredCountCache' = if (waitlistQueue.length() > 0 and seatHoldingCount(regStatus) - 1 < Capacity)
      registeredCountCache
    else
      registeredCountCache - 1,
    resourceHoldersA' = resourceHoldersA,
    resourceHoldersB' = resourceHoldersB,
    stock' = stock,
    consumedBy' = consumedBy,
    fileStatus' = fileStatus,
    moderationStatus' = moderationStatus,
    fileOld' = fileOld,
    claimedFromClean' = claimedFromClean,
  }

  action attendRegistration(p: int): bool = all {
    regStatus.get(p) == "checkedIn",
    regStatus' = regStatus.set(p, "attended"),
    waitlistQueue' = waitlistQueue,
    registeredCountCache' = registeredCountCache,
    resourceHoldersA' = resourceHoldersA,
    resourceHoldersB' = resourceHoldersB,
    stock' = stock,
    consumedBy' = consumedBy,
    fileStatus' = fileStatus,
    moderationStatus' = moderationStatus,
    fileOld' = fileOld,
    claimedFromClean' = claimedFromClean,
  }

  // ----- resource pool (occurrences.ts + canFitQuantity) ---------------------
  action reserveResourceA(p: int): bool = all {
    not(resourceHoldersA.contains(p)),
    resourcePeak(resourceHoldersA, resourceHoldersB) + 1 <= ResourceTotal,
    regStatus' = regStatus,
    waitlistQueue' = waitlistQueue,
    registeredCountCache' = registeredCountCache,
    resourceHoldersA' = resourceHoldersA.union(Set(p)),
    resourceHoldersB' = resourceHoldersB,
    stock' = stock,
    consumedBy' = consumedBy,
    fileStatus' = fileStatus,
    moderationStatus' = moderationStatus,
    fileOld' = fileOld,
    claimedFromClean' = claimedFromClean,
  }

  action reserveResourceB(p: int): bool = all {
    not(resourceHoldersB.contains(p)),
    resourcePeak(resourceHoldersA, resourceHoldersB) + 1 <= ResourceTotal,
    regStatus' = regStatus,
    waitlistQueue' = waitlistQueue,
    registeredCountCache' = registeredCountCache,
    resourceHoldersA' = resourceHoldersA,
    resourceHoldersB' = resourceHoldersB.union(Set(p)),
    stock' = stock,
    consumedBy' = consumedBy,
    fileStatus' = fileStatus,
    moderationStatus' = moderationStatus,
    fileOld' = fileOld,
    claimedFromClean' = claimedFromClean,
  }

  action releaseResourceA(p: int): bool = all {
    resourceHoldersA.contains(p),
    regStatus' = regStatus,
    waitlistQueue' = waitlistQueue,
    registeredCountCache' = registeredCountCache,
    resourceHoldersA' = resourceHoldersA.exclude(Set(p)),
    resourceHoldersB' = resourceHoldersB,
    stock' = stock,
    consumedBy' = consumedBy,
    fileStatus' = fileStatus,
    moderationStatus' = moderationStatus,
    fileOld' = fileOld,
    claimedFromClean' = claimedFromClean,
  }

  action releaseResourceB(p: int): bool = all {
    resourceHoldersB.contains(p),
    regStatus' = regStatus,
    waitlistQueue' = waitlistQueue,
    registeredCountCache' = registeredCountCache,
    resourceHoldersA' = resourceHoldersA,
    resourceHoldersB' = resourceHoldersB.exclude(Set(p)),
    stock' = stock,
    consumedBy' = consumedBy,
    fileStatus' = fileStatus,
    moderationStatus' = moderationStatus,
    fileOld' = fileOld,
    claimedFromClean' = claimedFromClean,
  }

  // ----- stock ledger (materials.ts adjustStock + ledger guard) --------------
  action consumeStock(p: int): bool = all {
    stock > 0,
    regStatus' = regStatus,
    waitlistQueue' = waitlistQueue,
    registeredCountCache' = registeredCountCache,
    resourceHoldersA' = resourceHoldersA,
    resourceHoldersB' = resourceHoldersB,
    stock' = stock - 1,
    consumedBy' = consumedBy.setBy(p, c => c + 1),
    fileStatus' = fileStatus,
    moderationStatus' = moderationStatus,
    fileOld' = fileOld,
    claimedFromClean' = claimedFromClean,
  }

  action restoreStock(p: int): bool = all {
    consumedBy.get(p) > 0,
    regStatus' = regStatus,
    waitlistQueue' = waitlistQueue,
    registeredCountCache' = registeredCountCache,
    resourceHoldersA' = resourceHoldersA,
    resourceHoldersB' = resourceHoldersB,
    stock' = stock + 1,
    consumedBy' = consumedBy.setBy(p, c => c - 1),
    fileStatus' = fileStatus,
    moderationStatus' = moderationStatus,
    fileOld' = fileOld,
    claimedFromClean' = claimedFromClean,
  }

  // ----- files gateway ---------------------------------------------------------
  // applyModerationInternal("clean"): moderationStatus only; status stays
  // "pending" until claimed or flagged. Only from unmoderated (pending).
  action moderateClean = all {
    fileStatus == "pending" and moderationStatus == "pending",
    regStatus' = regStatus,
    waitlistQueue' = waitlistQueue,
    registeredCountCache' = registeredCountCache,
    resourceHoldersA' = resourceHoldersA,
    resourceHoldersB' = resourceHoldersB,
    stock' = stock,
    consumedBy' = consumedBy,
    fileStatus' = fileStatus,
    moderationStatus' = "clean",
    fileOld' = fileOld,
    claimedFromClean' = claimedFromClean,
  }

  // applyModerationInternal("flagged"): both fields flagged; terminal here.
  action moderateFlagged = all {
    fileStatus == "pending" and moderationStatus == "pending",
    regStatus' = regStatus,
    waitlistQueue' = waitlistQueue,
    registeredCountCache' = registeredCountCache,
    resourceHoldersA' = resourceHoldersA,
    resourceHoldersB' = resourceHoldersB,
    stock' = stock,
    consumedBy' = consumedBy,
    fileStatus' = "flagged",
    moderationStatus' = "flagged",
    fileOld' = fileOld,
    claimedFromClean' = claimedFromClean,
  }

  // claimGatewayFiles: pending/flagged/skipped moderation all reject;
  // only "clean" reaches the claim patch.
  action claimFile = all {
    fileStatus == "pending" and moderationStatus == "clean",
    regStatus' = regStatus,
    waitlistQueue' = waitlistQueue,
    registeredCountCache' = registeredCountCache,
    resourceHoldersA' = resourceHoldersA,
    resourceHoldersB' = resourceHoldersB,
    stock' = stock,
    consumedBy' = consumedBy,
    fileStatus' = "claimed",
    moderationStatus' = moderationStatus,
    fileOld' = fileOld,
    claimedFromClean' = true,
  }

  // purgeOrphanedFiles: status "pending" and older than the grace cutoff.
  action purgeFile = all {
    fileStatus == "pending" and fileOld,
    regStatus' = regStatus,
    waitlistQueue' = waitlistQueue,
    registeredCountCache' = registeredCountCache,
    resourceHoldersA' = resourceHoldersA,
    resourceHoldersB' = resourceHoldersB,
    stock' = stock,
    consumedBy' = consumedBy,
    fileStatus' = "purged",
    moderationStatus' = "purged",
    fileOld' = fileOld,
    claimedFromClean' = claimedFromClean,
  }

  // clock tick: the file crosses the grace-period age threshold
  action tickAge = all {
    not(fileOld),
    regStatus' = regStatus,
    waitlistQueue' = waitlistQueue,
    registeredCountCache' = registeredCountCache,
    resourceHoldersA' = resourceHoldersA,
    resourceHoldersB' = resourceHoldersB,
    stock' = stock,
    consumedBy' = consumedBy,
    fileStatus' = fileStatus,
    moderationStatus' = moderationStatus,
    fileOld' = true,
    claimedFromClean' = claimedFromClean,
  }

  // ----- step ------------------------------------------------------------------
  action step = {
    nondet p = Participants.oneOf()
    any {
      register(p),
      cancelRegistration(p),
      confirmRegistration(p),
      checkInRegistration(p),
      attendRegistration(p),
      markNoShowRegistration(p),
      reserveResourceA(p),
      reserveResourceB(p),
      releaseResourceA(p),
      releaseResourceB(p),
      consumeStock(p),
      restoreStock(p),
      moderateClean,
      moderateFlagged,
      claimFile,
      purgeFile,
      tickAge,
    }
  }

  // ----- invariants --------------------------------------------------------------
  invariant statuses_valid = Participants.forall(p =>
    regStatus.get(p).in(Set("none", "registered", "confirmed", "checkedIn", "attended", "waitlisted", "cancelled", "noShow")))

  // registered+confirmed+checkedIn+attended <= capacity (SEAT_HOLDING)
  invariant capacity_respected = seatHoldingCount(regStatus) <= Capacity

  // a non-empty waitlist implies every seat is held (promotion on cancel
  // refills the freed seat immediately; see simplification 2 re markNoShow)
  invariant waitlist_implies_seats_full =
    waitlistQueue.length() > 0 implies seatHoldingCount(regStatus) == Capacity

  // the queue is exactly the waitlisted participants, in order, no dupes
  invariant waitlist_queue_matches_statuses =
    Participants.forall(p => (regStatus.get(p) == "waitlisted").iff(countInList(waitlistQueue, p) == 1))
      and waitlistQueue.indices().forall(i => waitlistQueue.nth(i).in(Participants))

  // occurrences.registeredCount cache agrees with the seat-holding rows
  invariant registered_count_cache_matches = registeredCountCache == seatHoldingCount(regStatus)

  // cancelled registrations sit in no waitlist queue (SEAT_HOLDING already
  // excludes cancelled, so only the queue absence is non-definitional)
  invariant cancelled_holds_no_seat = Participants.forall(p =>
    regStatus.get(p) == "cancelled" implies countInList(waitlistQueue, p) == 0)

  // overlapping reservations never exceed the pool's total quantity
  invariant resource_within_total =
    resourceHoldersA.size() + resourceHoldersB.size() <= ResourceTotal

  invariant resource_holders_are_participants =
    resourceHoldersA.subseteq(Participants) and resourceHoldersB.subseteq(Participants)

  // ledger guard: stock never negative; modeled restores only undo
  // consumption, so stock also never exceeds the initial stock
  invariant stock_within_bounds = stock >= 0 and stock <= InitialStock

  // conservation: every unit is either on hand or consumed by some actor
  invariant stock_conservation = stock + totalConsumed(consumedBy) == InitialStock

  invariant consumed_nonnegative = Participants.forall(p => consumedBy.get(p) >= 0)

  // a claimed file was clean at claim time
  invariant claimed_only_from_clean =
    fileStatus == "claimed" implies (moderationStatus == "clean" and claimedFromClean)

  // flagged files are terminal and are never claimed
  invariant flagged_never_claimed =
    moderationStatus == "flagged" implies (fileStatus == "flagged" and fileStatus != "claimed")

  // the two file fields only ever occur in the combinations the gateway writes
  invariant file_fields_consistent =
    (fileStatus == "pending" implies moderationStatus.in(Set("pending", "clean")))
      and (fileStatus == "flagged" implies moderationStatus == "flagged")
      and (fileStatus == "purged" implies moderationStatus == "purged")
      and (moderationStatus == "clean" implies fileStatus.in(Set("pending", "claimed")))
}
