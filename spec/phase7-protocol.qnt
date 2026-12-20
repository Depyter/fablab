// Phase 7 protocol -- legacy backfill/reconcile/cutover + occurrence
// reschedule/cancel outbox (Quint spec, small finite instance)
// =========================================================================
// Sources modeled (branch rebuild/backend-v2; line references are historical
// to the temporary cutover tooling, which was executed on dev and then removed
// together with the 13 legacy tables in Phase 7.4):
//   convex/migrations/phase7.ts (temporary, removed after migration)
//     * backfillIdentityAndFiles (708): every distinct legacy storage id ->
//       one fileRecords row (pending/clean, or flagged/flagged when ANY legacy
//       row for that storage is flagged); map "files" -> fileRecords. Files
//       are never deleted from legacy tables; profile/receipt/etc claims are
//       abstracted into per-domain work.
//     * backfillCatalog (1090): resources -> catalogResources; materials ->
//       catalogMaterials (currentStockMilli) + one "initial"/"opening" stock
//       movement with deltaMilli = legacyStockMilli; legacy rows retained.
//     * backfillEvents (1530): service -> priceBook + priceItems + eventType;
//       workshopSession -> eventSeries + occurrence; map idempotency via
//       lookupMappedWrite/putMap (274-360, 1608-2136).
//     * backfillBookings (2752): project -> booking (status mapped, totalCents
//       = invoice or line sum), linked receipt -> recorded payment of total;
//       paid/claimed without receipt synthesize recorded payment (3396-3459);
//       project 0 paid 100/receipt 100, project 1 unpaid invoice 60.
//     * backfillChats (3758): thread/room -> conversation + thread, message ->
//       commsMessages; claims/diagnostics abstracted.
//     * reconcilePhase7 (4634): ok = unexplained.length === 0 (7740);
//       duplicate map entries keyed only by (legacyTable, legacyId)
//       (4654-4668, 7727-7731); flagged file status mismatch / missing map /
//       missing opening movement / money mismatch are unexplained; unreferenced
//       legacy files kept pending/reported are "explained" (4945-4953).
//     * preflightReport (7875), resetMigrationMap (8591), finalizeBackfill
//       (8602), runBackfill (8644): orchestration + audit, no freeze/lock;
//       note: NO legacy-delete mutation or cutover gate exists in the codebase.
//   convex/filesGateway/claims.ts: flags/pending claims fail closed (74-114);
//       resolve hides flagged records (152-159). Modeled as flagged records
//       staying non-servable/reported, never silently dropped.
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
//   convex/schema.ts: phase7MigrationMap (1060-1065); rebuilt tables records
//       used above (bookings 612-655, bookingLines 660-683, payments 692-713,
//       occurrences 440-456, eventTypes 359-405, catalog 532-579, files 582+).
//
// Finite instance (Part A -- cutover):
//   * 10 legacy entity slots: 2 files (clean, flagged), 1 resource, 1 material
//     (opening stock 5000 milli), 1 service, 1 session, 2 projects (paid invoice
//     100 + receipt 100; unpaid invoice 60), 1 thread, 1 message. Legacy totals
//     are constants (invoice 160 cents, receipts 100 cents, stock 5000 milli).
//     New tables are abstracted as rowCounts per rebuilt table + tableSums
//     (booking total, recorded receipts, catalog stock, stock ledger) +
//     migrationMap legacySlot -> newId (0 = unmapped; injective; expected new
//     id = slot+1). Migrating writes new rows/map, never deletes legacy rows.
//   * Actions: runDomain(domain) for files|catalog|events|bookings|chats|all
//     (idempotent: a slot already mapped contributes no row/count/sum),
//     migrateFiles/migrateCatalog/migrateEvents/migrateBookings/migrateChats
//     aliases, runAll (all domains in one step), reconcile (recomputes
//     reconciledOk from allMapped + map correctness/injectivity + row counts +
//     money/stock conservation + flagged status reporting + no mismatch),
//     introduceMismatch (persistent unexplained dangling-report fault flag;
//     invalidates prior reconcile), setFreeze, beginWrite,
//     drainPendingWrites, cutoverDeleteLegacy (requires reconciledOk, frozen,
//     pendingWrites=0, all legacy mapped, no mismatch; marks legacyRetired).
//   * Code-faithful reconciliation semantics: flagged files are mapped as
//     flagged records and reported (so explained, not dropped); a persistent
//     unexplained mismatch makes reconcile fail and blocks cutover. Cutover
//     deletion itself has no implementation in convex/migrations/phase7.ts and
//     is modeled as the required guarded protocol step.
//
// Finite instance (Part B -- occurrence reschedule/cancel):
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
//   * Pricing is fixed FLAT (so reschedule is allowed for the linked booking;
//     the code's time-item reschedule rejection at occurrences.ts:483-521 is
//     omitted as a simplification, noted in report).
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
//  2. Part A collapses multi-row details: price items/joins/claims/booking
//     lines/booking materials/read states/comms members are not individual
//     tables; each domain migration is atomic (as each backfill mutation loops
//     its rows in one transaction). Row counters for main tables are exact
//     expected counts per mapped slot, which exposes duplicate-row non-
//     idempotency mutants. A single persistent `mismatch` flag represents any
//     unexplained reconcile discrepancy (e.g., dangling legacy ref) without
//     corrupting conserved money/stock; explainable reports stay mapped and
//     reported (flagged file kept as flagged/reported).
//  3. Part A `putMap` overwrite/dedup of duplicate map rows is abstracted by a
//     single map value per legacy slot; map injectivity and expected target id
//     are checked. `freeze`/`pendingWrites`/`cutoverDeleteLegacy` abstract the
//     operator cutover runbook (write freeze, drain, guarded schema/table drop);
//     the temporary migration module intentionally had no destructive delete
//     mutation and the executed cutover deleted legacy tables after reconcile.
//  4. Part B serializes at most one outbox event per occurrence (no second
//     update/cancel while pending; at most one reschedule per run; reschedule
//     only from idle, cancel from idle or after reschedule processed). Real
//     code can queue multiple events, but processDomainEvents applies them
//     per event id; the replayed-processed-event path is modeled directly.
//     Time-priced reschedule rejection, resource-capacity validation, waitlist
//     promotion, seat counts beyond the one direct registrant, suspend/refund/
//     void/claim flows, payment intents (Phase 6), and outbox failure/retry/
//     dead-letter are omitted.
//  5. Review-found race (fixed in Phase 7 fix round): payments recorded after
//     cancelOccurrence but before the outbox cancel event were previously
//     accepted and could auto-pay an approved booking on a cancelled
//     occurrence. Post-fix code (recordPaymentRecord/confirmPayment/
//     createPaymentIntent) rejects bookings linked to a cancelled occurrence,
//     and the outbox also notifies participants of non-cancelable linked
//     bookings. This spec guards recordPayment with occStatus=="scheduled";
//     removing that guard in a /tmp mutant falsifies
//     cancelled_occurrence_never_has_recorded_payment /
//     no_paid_or_recorded_payment_active_booking_when_occurrence_cancelled.
//  6. Phase 7 review hardening reflected in code: reconcilePhase7 now detects
//     duplicate target newId collisions as well as duplicate legacy keys;
//     legacy tables were dropped only after the guarded operator cutover
//     (backup -> preflight -> idempotent backfill -> reconcile -> second-run
//     idempotency check -> schema drop), which is modeled by
//     freeze/pendingWrites/cutoverDeleteLegacy rather than executable
//     migration code.
//  7. Every action assigns every state variable (Quint 0.35 uniform updates).

module phase7_protocol {
  // ======================================================================
  // Part A -- legacy backfill / reconcile / cutover
  // ======================================================================
  pure val FileCleanSlot = 0
  pure val FileFlaggedSlot = 1
  pure val ResourceSlot = 2
  pure val MaterialSlot = 3
  pure val ServiceSlot = 4
  pure val SessionSlot = 5
  pure val ProjectPaidSlot = 6
  pure val ProjectUnpaidSlot = 7
  pure val ThreadSlot = 8
  pure val MessageSlot = 9

  pure val LegacySlots = Set(0, 1, 2, 3, 4, 5, 6, 7, 8, 9)
  pure val FileSlots = Set(0, 1)
  pure val ResourceSlots = Set(2)
  pure val MaterialSlots = Set(3)
  pure val ServiceSlots = Set(4)
  pure val SessionSlots = Set(5)
  pure val ProjectSlots = Set(6, 7)
  pure val ThreadSlots = Set(8)
  pure val MessageSlots = Set(9)

  pure val DomainNames = Set("files", "catalog", "events", "bookings", "chats", "all")
  pure val Bools = Set(true, false)

  pure val PaidInvoiceCents = 100
  pure val UnpaidInvoiceCents = 60
  pure val LegacyInvoiceTotalCents = 160
  pure val LegacyReceiptTotalCents = 100
  pure val LegacyStockMilli = 5000

  pure val RowKeys = Set(
    "fileRecords", "catalogResources", "catalogMaterials", "stockMovements",
    "priceBooks", "priceItems", "eventTypes", "eventSeries", "occurrences",
    "bookings", "payments", "commsConversations", "commsThreads", "commsMessages",
  )
  pure val SumKeys = Set(
    "bookingTotalCents", "recordedPaymentCents", "catalogStockMilli", "stockLedgerMilli",
  )

  // ----- Part A pure helpers --------------------------------------------
  pure def slotDomain(s: int): str =
    if (s <= 1) "files"
    else if (s <= 3) "catalog"
    else if (s <= 5) "events"
    else if (s <= 7) "bookings"
    else "chats"

  pure def includesDomain(d: str, dom: str): bool =
    d == dom or d == "all"

  pure def mapped(m: int -> int, s: int): bool = m.get(s) != 0

  pure def allMapped(m: int -> int): bool =
    LegacySlots.forall(s => mapped(m, s))

  pure def mappedCount(m: int -> int, slots: Set[int]): int =
    slots.fold(0, (acc, s) => if (mapped(m, s)) acc + 1 else acc)

  pure def countNew(m: int -> int, slots: Set[int]): int =
    slots.fold(0, (acc, s) => if (m.get(s) == 0) acc + 1 else acc)

  pure def mapCorrect(m: int -> int): bool =
    LegacySlots.forall(s => m.get(s) == 0 or m.get(s) == s + 1)

  pure def mapInjective(m: int -> int): bool =
    LegacySlots.forall(i =>
      LegacySlots.forall(j =>
        if (i != j and m.get(i) != 0 and m.get(j) != 0)
          m.get(i) != m.get(j)
        else true))

  pure def mapAfterDomain(d: str, m: int -> int): int -> int =
    LegacySlots.fold(m, (acc, s) =>
      if (includesDomain(d, slotDomain(s)) and m.get(s) == 0)
        acc.set(s, s + 1)
      else acc)

  pure def bump(rc: str -> int, key: str, delta: int): str -> int =
    rc.set(key, rc.get(key) + delta)

  pure def rowsAfterFiles(m: int -> int, rc: str -> int): str -> int =
    bump(rc, "fileRecords", countNew(m, FileSlots))

  pure def rowsAfterCatalog(m: int -> int, rc: str -> int): str -> int =
    bump(
      bump(
        bump(rc, "catalogResources", countNew(m, ResourceSlots)),
        "catalogMaterials", countNew(m, MaterialSlots)),
      "stockMovements", countNew(m, MaterialSlots))

  pure def rowsAfterEvents(m: int -> int, rc: str -> int): str -> int =
    bump(
      bump(
        bump(
          bump(
            bump(rc, "priceBooks", countNew(m, ServiceSlots)),
            "priceItems", countNew(m, ServiceSlots)),
          "eventTypes", countNew(m, ServiceSlots)),
        "eventSeries", countNew(m, SessionSlots)),
      "occurrences", countNew(m, SessionSlots))

  pure def rowsAfterBookings(m: int -> int, rc: str -> int): str -> int =
    bump(
      bump(rc, "bookings", countNew(m, ProjectSlots)),
      "payments", if (m.get(ProjectPaidSlot) == 0) 1 else 0)

  pure def rowsAfterChats(m: int -> int, rc: str -> int): str -> int =
    bump(
      bump(
        bump(rc, "commsConversations", countNew(m, ThreadSlots)),
        "commsThreads", countNew(m, ThreadSlots)),
      "commsMessages", countNew(m, MessageSlots))

  pure def rowsAfterAll(m: int -> int, rc: str -> int): str -> int =
    rowsAfterFiles(m,
      rowsAfterCatalog(m,
        rowsAfterEvents(m,
          rowsAfterBookings(m,
            rowsAfterChats(m, rc)))))

  pure def rowsAfterDomain(d: str, m: int -> int, rc: str -> int): str -> int =
    if (d == "files") rowsAfterFiles(m, rc)
    else if (d == "catalog") rowsAfterCatalog(m, rc)
    else if (d == "events") rowsAfterEvents(m, rc)
    else if (d == "bookings") rowsAfterBookings(m, rc)
    else if (d == "chats") rowsAfterChats(m, rc)
    else rowsAfterAll(m, rc)

  pure def unmappedInvoiceAdd(m: int -> int): int =
    (if (m.get(ProjectPaidSlot) == 0) PaidInvoiceCents else 0) +
    (if (m.get(ProjectUnpaidSlot) == 0) UnpaidInvoiceCents else 0)

  pure def unmappedReceiptAdd(m: int -> int): int =
    if (m.get(ProjectPaidSlot) == 0) LegacyReceiptTotalCents else 0

  pure def sumsAfterCatalog(m: int -> int, ts: str -> int): str -> int =
    if (m.get(MaterialSlot) == 0)
      bump(
        bump(ts, "catalogStockMilli", LegacyStockMilli),
        "stockLedgerMilli", LegacyStockMilli)
    else ts

  pure def sumsAfterBookings(m: int -> int, ts: str -> int): str -> int =
    bump(
      bump(ts, "bookingTotalCents", unmappedInvoiceAdd(m)),
      "recordedPaymentCents", unmappedReceiptAdd(m))

  pure def sumsAfterDomain(d: str, m: int -> int, ts: str -> int): str -> int =
    if (d == "catalog") sumsAfterCatalog(m, ts)
    else if (d == "bookings") sumsAfterBookings(m, ts)
    else if (d == "all") sumsAfterCatalog(m, sumsAfterBookings(m, ts))
    else ts

  pure def fileStatusAfterDomain(d: str, m: int -> int, fs: int -> str): int -> str =
    if (includesDomain(d, "files"))
      (if (m.get(FileCleanSlot) == 0) fs.set(FileCleanSlot, "pending") else fs)
        .set(FileFlaggedSlot,
          if (m.get(FileFlaggedSlot) == 0) "flagged" else fs.get(FileFlaggedSlot))
    else fs

  pure def fileStatusesMatch(m: int -> int, fs: int -> str): bool =
    ((m.get(FileCleanSlot) == 0 and fs.get(FileCleanSlot) == "none") or
      (m.get(FileCleanSlot) != 0 and fs.get(FileCleanSlot) == "pending")) and
    ((m.get(FileFlaggedSlot) == 0 and fs.get(FileFlaggedSlot) == "none") or
      (m.get(FileFlaggedSlot) != 0 and fs.get(FileFlaggedSlot) == "flagged"))

  pure def expectedBookingTotal(m: int -> int): int =
    (if (m.get(ProjectPaidSlot) != 0) PaidInvoiceCents else 0) +
    (if (m.get(ProjectUnpaidSlot) != 0) UnpaidInvoiceCents else 0)

  pure def unmigratedInvoiceCents(m: int -> int): int =
    LegacyInvoiceTotalCents - expectedBookingTotal(m)

  pure def expectedRecordedPayment(m: int -> int): int =
    if (m.get(ProjectPaidSlot) != 0) LegacyReceiptTotalCents else 0

  pure def unmigratedReceiptCents(m: int -> int): int =
    LegacyReceiptTotalCents - expectedRecordedPayment(m)

  pure def expectedStockMilli(m: int -> int): int =
    if (m.get(MaterialSlot) != 0) LegacyStockMilli else 0

  pure def moneyStockConserved(m: int -> int, ts: str -> int): bool =
    ts.get("bookingTotalCents") == expectedBookingTotal(m) and
    ts.get("bookingTotalCents") + unmigratedInvoiceCents(m) == LegacyInvoiceTotalCents and
    ts.get("recordedPaymentCents") == expectedRecordedPayment(m) and
    ts.get("recordedPaymentCents") + unmigratedReceiptCents(m) == LegacyReceiptTotalCents and
    ts.get("catalogStockMilli") == expectedStockMilli(m) and
    ts.get("stockLedgerMilli") == expectedStockMilli(m) and
    ts.get("catalogStockMilli") +
      (if (m.get(MaterialSlot) == 0) LegacyStockMilli else 0) == LegacyStockMilli

  pure def rowCountsMatch(m: int -> int, rc: str -> int): bool =
    rc.get("fileRecords") == mappedCount(m, FileSlots) and
    rc.get("catalogResources") == mappedCount(m, ResourceSlots) and
    rc.get("catalogMaterials") == mappedCount(m, MaterialSlots) and
    rc.get("stockMovements") == mappedCount(m, MaterialSlots) and
    rc.get("priceBooks") == mappedCount(m, ServiceSlots) and
    rc.get("priceItems") == mappedCount(m, ServiceSlots) and
    rc.get("eventTypes") == mappedCount(m, ServiceSlots) and
    rc.get("eventSeries") == mappedCount(m, SessionSlots) and
    rc.get("occurrences") == mappedCount(m, SessionSlots) and
    rc.get("bookings") == mappedCount(m, ProjectSlots) and
    rc.get("payments") == (if (m.get(ProjectPaidSlot) != 0) 1 else 0) and
    rc.get("commsConversations") == mappedCount(m, ThreadSlots) and
    rc.get("commsThreads") == mappedCount(m, ThreadSlots) and
    rc.get("commsMessages") == mappedCount(m, MessageSlots)

  pure def reconcileCriteria(
    m: int -> int, fs: int -> str, mismatchFlag: bool,
    rc: str -> int, ts: str -> int,
  ): bool =
    allMapped(m) and
    not(mismatchFlag) and
    mapCorrect(m) and
    mapInjective(m) and
    rowCountsMatch(m, rc) and
    moneyStockConserved(m, ts) and
    fileStatusesMatch(m, fs)

  // ======================================================================
  // Part B -- occurrence reschedule/cancel protocol constants/helpers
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
  // ----- Part A state ----------------------------------------------------
  // legacy slot -> new target id (0 unmapped; mapped target = slot+1)
  var migrationMap: int -> int
  // rebuilt table row counts
  var rowCounts: str -> int
  // money/stock sums: bookingTotalCents, recordedPaymentCents,
  // catalogStockMilli, stockLedgerMilli
  var tableSums: str -> int
  // 2 file slots -> "none" | "pending" (clean) | "flagged" (status record)
  var fileStatus: int -> str
  var reconciledOk: bool
  var mismatch: bool
  var frozen: bool
  var pendingWrites: int
  var legacyRetired: bool

  // ----- Part B state ----------------------------------------------------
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
    migrationMap' = LegacySlots.mapBy(s => 0),
    rowCounts' = Map(
      "fileRecords" -> 0,
      "catalogResources" -> 0,
      "catalogMaterials" -> 0,
      "stockMovements" -> 0,
      "priceBooks" -> 0,
      "priceItems" -> 0,
      "eventTypes" -> 0,
      "eventSeries" -> 0,
      "occurrences" -> 0,
      "bookings" -> 0,
      "payments" -> 0,
      "commsConversations" -> 0,
      "commsThreads" -> 0,
      "commsMessages" -> 0,
    ),
    tableSums' = Map(
      "bookingTotalCents" -> 0,
      "recordedPaymentCents" -> 0,
      "catalogStockMilli" -> 0,
      "stockLedgerMilli" -> 0,
    ),
    fileStatus' = Map(FileCleanSlot -> "none", FileFlaggedSlot -> "none"),
    reconciledOk' = false,
    mismatch' = false,
    frozen' = false,
    pendingWrites' = 0,
    legacyRetired' = false,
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
  // Part A actions
  // ======================================================================
  // runDomain: idempotent backfill of one domain (or "all"). Already-mapped
  // legacy slots add no rows/sums and their map entries stay unchanged.
  action runDomain(d: str): bool = all {
    DomainNames.contains(d),
    not(legacyRetired),
    migrationMap' = mapAfterDomain(d, migrationMap),
    rowCounts' = rowsAfterDomain(d, migrationMap, rowCounts),
    tableSums' = sumsAfterDomain(d, migrationMap, tableSums),
    fileStatus' = fileStatusAfterDomain(d, migrationMap, fileStatus),
    reconciledOk' = reconciledOk,
    mismatch' = mismatch,
    frozen' = frozen,
    pendingWrites' = pendingWrites,
    legacyRetired' = legacyRetired,
    occurrenceStatus' = occurrenceStatus,
    occurrenceStartsAt' = occurrenceStartsAt,
    occurrenceEndsAt' = occurrenceEndsAt,
    bookingStatus' = bookingStatus,
    bookingStartsAt' = bookingStartsAt,
    bookingEndsAt' = bookingEndsAt,
    paymentCents' = paymentCents,
    registrantStatus' = registrantStatus,
    outbox' = outbox,
    effectCounts' = effectCounts,
    archivalDeadlineSet' = archivalDeadlineSet,
  }

  action migrateFiles = runDomain("files")
  action migrateCatalog = runDomain("catalog")
  action migrateEvents = runDomain("events")
  action migrateBookings = runDomain("bookings")
  action migrateChats = runDomain("chats")
  action runAll = runDomain("all")

  // reconcilePhase7 (read-only recomputation accumulated into reconciledOk).
  action reconcile = all {
    reconciledOk' = reconcileCriteria(
      migrationMap, fileStatus, mismatch, rowCounts, tableSums),
    migrationMap' = migrationMap,
    rowCounts' = rowCounts,
    tableSums' = tableSums,
    fileStatus' = fileStatus,
    mismatch' = mismatch,
    frozen' = frozen,
    pendingWrites' = pendingWrites,
    legacyRetired' = legacyRetired,
    occurrenceStatus' = occurrenceStatus,
    occurrenceStartsAt' = occurrenceStartsAt,
    occurrenceEndsAt' = occurrenceEndsAt,
    bookingStatus' = bookingStatus,
    bookingStartsAt' = bookingStartsAt,
    bookingEndsAt' = bookingEndsAt,
    paymentCents' = paymentCents,
    registrantStatus' = registrantStatus,
    outbox' = outbox,
    effectCounts' = effectCounts,
    archivalDeadlineSet' = archivalDeadlineSet,
  }

  // Finite unexplained discrepancy scenario: persistent unreported/dangling
  // mismatch; invalidates the previous reconciliation report until reconciled
  // afresh (which must remain not-ok while mismatch holds).
  action introduceMismatch = all {
    not(legacyRetired),
    not(mismatch),
    mismatch' = true,
    reconciledOk' = false,
    migrationMap' = migrationMap,
    rowCounts' = rowCounts,
    tableSums' = tableSums,
    fileStatus' = fileStatus,
    frozen' = frozen,
    pendingWrites' = pendingWrites,
    legacyRetired' = legacyRetired,
    occurrenceStatus' = occurrenceStatus,
    occurrenceStartsAt' = occurrenceStartsAt,
    occurrenceEndsAt' = occurrenceEndsAt,
    bookingStatus' = bookingStatus,
    bookingStartsAt' = bookingStartsAt,
    bookingEndsAt' = bookingEndsAt,
    paymentCents' = paymentCents,
    registrantStatus' = registrantStatus,
    outbox' = outbox,
    effectCounts' = effectCounts,
    archivalDeadlineSet' = archivalDeadlineSet,
  }

  action setFreeze(b: bool): bool = all {
    Bools.contains(b),
    not(legacyRetired),
    frozen' = b,
    migrationMap' = migrationMap,
    rowCounts' = rowCounts,
    tableSums' = tableSums,
    fileStatus' = fileStatus,
    reconciledOk' = reconciledOk,
    mismatch' = mismatch,
    pendingWrites' = pendingWrites,
    legacyRetired' = legacyRetired,
    occurrenceStatus' = occurrenceStatus,
    occurrenceStartsAt' = occurrenceStartsAt,
    occurrenceEndsAt' = occurrenceEndsAt,
    bookingStatus' = bookingStatus,
    bookingStartsAt' = bookingStartsAt,
    bookingEndsAt' = bookingEndsAt,
    paymentCents' = paymentCents,
    registrantStatus' = registrantStatus,
    outbox' = outbox,
    effectCounts' = effectCounts,
    archivalDeadlineSet' = archivalDeadlineSet,
  }

  action beginWrite = all {
    not(legacyRetired),
    not(frozen),
    pendingWrites == 0,
    pendingWrites' = 1,
    migrationMap' = migrationMap,
    rowCounts' = rowCounts,
    tableSums' = tableSums,
    fileStatus' = fileStatus,
    reconciledOk' = reconciledOk,
    mismatch' = mismatch,
    frozen' = frozen,
    legacyRetired' = legacyRetired,
    occurrenceStatus' = occurrenceStatus,
    occurrenceStartsAt' = occurrenceStartsAt,
    occurrenceEndsAt' = occurrenceEndsAt,
    bookingStatus' = bookingStatus,
    bookingStartsAt' = bookingStartsAt,
    bookingEndsAt' = bookingEndsAt,
    paymentCents' = paymentCents,
    registrantStatus' = registrantStatus,
    outbox' = outbox,
    effectCounts' = effectCounts,
    archivalDeadlineSet' = archivalDeadlineSet,
  }

  action drainPendingWrites = all {
    not(legacyRetired),
    pendingWrites == 1,
    pendingWrites' = 0,
    migrationMap' = migrationMap,
    rowCounts' = rowCounts,
    tableSums' = tableSums,
    fileStatus' = fileStatus,
    reconciledOk' = reconciledOk,
    mismatch' = mismatch,
    frozen' = frozen,
    legacyRetired' = legacyRetired,
    occurrenceStatus' = occurrenceStatus,
    occurrenceStartsAt' = occurrenceStartsAt,
    occurrenceEndsAt' = occurrenceEndsAt,
    bookingStatus' = bookingStatus,
    bookingStartsAt' = bookingStartsAt,
    bookingEndsAt' = bookingEndsAt,
    paymentCents' = paymentCents,
    registrantStatus' = registrantStatus,
    outbox' = outbox,
    effectCounts' = effectCounts,
    archivalDeadlineSet' = archivalDeadlineSet,
  }

  // Protocol cutover step (not implemented in code): delete legacy tables only
  // after successful reconciliation, freeze, and zero pending legacy writes.
  action cutoverDeleteLegacy = all {
    not(legacyRetired),
    reconciledOk,
    frozen,
    pendingWrites == 0,
    allMapped(migrationMap),
    not(mismatch),
    legacyRetired' = true,
    migrationMap' = migrationMap,
    rowCounts' = rowCounts,
    tableSums' = tableSums,
    fileStatus' = fileStatus,
    reconciledOk' = reconciledOk,
    mismatch' = mismatch,
    frozen' = frozen,
    pendingWrites' = pendingWrites,
    occurrenceStatus' = occurrenceStatus,
    occurrenceStartsAt' = occurrenceStartsAt,
    occurrenceEndsAt' = occurrenceEndsAt,
    bookingStatus' = bookingStatus,
    bookingStartsAt' = bookingStartsAt,
    bookingEndsAt' = bookingEndsAt,
    paymentCents' = paymentCents,
    registrantStatus' = registrantStatus,
    outbox' = outbox,
    effectCounts' = effectCounts,
    archivalDeadlineSet' = archivalDeadlineSet,
  }

  // ======================================================================
  // Part B actions
  // ======================================================================
  // updateOccurrence (flat price only): scheduled + outbox idle + window
  // actually changes; emits occurrence.rescheduled (queued).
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
    migrationMap' = migrationMap,
    rowCounts' = rowCounts,
    tableSums' = tableSums,
    fileStatus' = fileStatus,
    reconciledOk' = reconciledOk,
    mismatch' = mismatch,
    frozen' = frozen,
    pendingWrites' = pendingWrites,
    legacyRetired' = legacyRetired,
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
    migrationMap' = migrationMap,
    rowCounts' = rowCounts,
    tableSums' = tableSums,
    fileStatus' = fileStatus,
    reconciledOk' = reconciledOk,
    mismatch' = mismatch,
    frozen' = frozen,
    pendingWrites' = pendingWrites,
    legacyRetired' = legacyRetired,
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
    migrationMap' = migrationMap,
    rowCounts' = rowCounts,
    tableSums' = tableSums,
    fileStatus' = fileStatus,
    reconciledOk' = reconciledOk,
    mismatch' = mismatch,
    frozen' = frozen,
    pendingWrites' = pendingWrites,
    legacyRetired' = legacyRetired,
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
    migrationMap' = migrationMap,
    rowCounts' = rowCounts,
    tableSums' = tableSums,
    fileStatus' = fileStatus,
    reconciledOk' = reconciledOk,
    mismatch' = mismatch,
    frozen' = frozen,
    pendingWrites' = pendingWrites,
    legacyRetired' = legacyRetired,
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
    migrationMap' = migrationMap,
    rowCounts' = rowCounts,
    tableSums' = tableSums,
    fileStatus' = fileStatus,
    reconciledOk' = reconciledOk,
    mismatch' = mismatch,
    frozen' = frozen,
    pendingWrites' = pendingWrites,
    legacyRetired' = legacyRetired,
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
    migrationMap' = migrationMap,
    rowCounts' = rowCounts,
    tableSums' = tableSums,
    fileStatus' = fileStatus,
    reconciledOk' = reconciledOk,
    mismatch' = mismatch,
    frozen' = frozen,
    pendingWrites' = pendingWrites,
    legacyRetired' = legacyRetired,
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
    migrationMap' = migrationMap,
    rowCounts' = rowCounts,
    tableSums' = tableSums,
    fileStatus' = fileStatus,
    reconciledOk' = reconciledOk,
    mismatch' = mismatch,
    frozen' = frozen,
    pendingWrites' = pendingWrites,
    legacyRetired' = legacyRetired,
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
    migrationMap' = migrationMap,
    rowCounts' = rowCounts,
    tableSums' = tableSums,
    fileStatus' = fileStatus,
    reconciledOk' = reconciledOk,
    mismatch' = mismatch,
    frozen' = frozen,
    pendingWrites' = pendingWrites,
    legacyRetired' = legacyRetired,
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
    migrationMap' = migrationMap,
    rowCounts' = rowCounts,
    tableSums' = tableSums,
    fileStatus' = fileStatus,
    reconciledOk' = reconciledOk,
    mismatch' = mismatch,
    frozen' = frozen,
    pendingWrites' = pendingWrites,
    legacyRetired' = legacyRetired,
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
      nondet d = DomainNames.oneOf()
      runDomain(d)
    },
    reconcile,
    introduceMismatch,
    {
      nondet b = Bools.oneOf()
      setFreeze(b)
    },
    beginWrite,
    drainPendingWrites,
    cutoverDeleteLegacy,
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
  // Invariants -- Part A
  // ======================================================================
  invariant migration_map_unique_injective =
    mapCorrect(migrationMap) and mapInjective(migrationMap)

  // Rerun idempotency: exact row counts per mapped legacy slot; repeated
  // runDomain/runAll cannot add duplicate rows or drift counts.
  invariant row_counts_match_migration_map =
    rowCountsMatch(migrationMap, rowCounts)

  invariant map_keys_valid =
    LegacySlots.forall(s => migrationMap.get(s) >= 0) and
    RowKeys.forall(k => rowCounts.get(k) >= 0) and
    SumKeys.forall(k => tableSums.get(k) >= 0)

  // Money (invoice + recorded receipt) and stock (catalog stock + ledger)
  // conserved across migration and after legacy deletion.
  invariant money_and_stock_conserved =
    moneyStockConserved(migrationMap, tableSums)

  invariant retired_money_stock_conserved =
    (legacyRetired) implies (
      tableSums.get("bookingTotalCents") == LegacyInvoiceTotalCents and
      tableSums.get("recordedPaymentCents") == LegacyReceiptTotalCents and
      tableSums.get("catalogStockMilli") == LegacyStockMilli and
      tableSums.get("stockLedgerMilli") == LegacyStockMilli
    )

  // No legacy deletion before reconciledOk; retired implies reconciledOk, all
  // pending maps done, freeze held, zero pending writes, no unexplained fault.
  invariant no_legacy_deletion_before_reconciled =
    (legacyRetired) implies (
      reconciledOk and
      frozen and
      pendingWrites == 0 and
      allMapped(migrationMap) and
      not(mismatch) and
      rowCountsMatch(migrationMap, rowCounts) and
      moneyStockConserved(migrationMap, tableSums)
    )

  // Flagged legacy file is never silently dropped: mapped to a flagged record
  // status (reported), clean file maps to pending; cutover requires reported.
  invariant flagged_file_never_silently_dropped =
    fileStatusesMatch(migrationMap, fileStatus) and
    ((legacyRetired) implies (
      migrationMap.get(FileFlaggedSlot) != 0 and
      fileStatus.get(FileFlaggedSlot) == "flagged" and
      rowCounts.get("fileRecords") == 2
    ))

  // Reconcile never reports ok on unexplained mismatch / incomplete data.
  invariant reconcile_ok_requires_clean_data =
    (reconciledOk) implies reconcileCriteria(
      migrationMap, fileStatus, mismatch, rowCounts, tableSums)

  invariant unexplained_mismatch_blocks_reconcile =
    (mismatch) implies not(reconciledOk)

  // ======================================================================
  // Invariants -- Part B
  // ======================================================================
  invariant occurrence_and_booking_state_valid =
    OccurrenceStatuses.contains(occurrenceStatus) and
    BookingStatuses.contains(bookingStatus) and
    RegistrantStatuses.contains(registrantStatus) and
    OutboxStates.contains(outbox) and
    EffectKeys.forall(k => effectCounts.get(k) >= 0) and
    isWindowPair(occurrenceStartsAt, occurrenceEndsAt) and
    isWindowPair(bookingStartsAt, bookingEndsAt) and
    (paymentCents == 0 or paymentCents == TotalCents) and
    pendingWrites >= 0 and pendingWrites <= 1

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
