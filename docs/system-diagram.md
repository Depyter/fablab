# FabLab — System Diagram & Rebuild Architecture

> **Status:** rebuild complete through Phase 7 (legacy cutover; originally on `rebuild/backend-v2`); current branch `backend-review` (2026-12-25): per-context service barrels/thin handlers, two-lane ordered outbox, periodic reconciliation, unified moderation target registry/durable tasks, ref-counted file claims, typed config/provider/egress adapters, generated auth-matrix contract, plus the adversarial hardening follow-up — independent endpoint inventory (from checked-in `api.d.ts`), semantic AST guards (table-qualified dead indexes, query-builder dataflow, storage guard), Vitest `setupFiles` env sanitization + env inventory, deploy/preview gating on the reusable verify workflow (Bun 1.3.14 pinned), two-phase `uploadIntents`/`trackUpload` action, webhook revisions, provider-reconciliation aging bounds, and streaming payment aggregates. Blueprint Phases 0–8 below are all complete; legacy modules and legacy tables have been removed.
> **How to read:** §1 = completion status; §2–4 = the current system, data model, and core flows; §5 = lifecycle and invariants; §6 = implemented design principles; §7 = current backend layout; §8 = phase history/status; §9 = disposition of pre-rebuild issues.
> **Companions:** [`convex/README.md`](../convex/README.md) (current backend guide), [`docs/contexts.md`](contexts.md) (canonical context ownership map + import/collect guard rules), [`docs/archive/legacy-backend.md`](archive/legacy-backend.md) (archived pre-rebuild layout + issue register, historical only), [`docs/formal-verification.md`](formal-verification.md), [`docs/rules.md`](rules.md), [`docs/rebuild-progress.md`](rebuild-progress.md).

---

## 1. Status at a glance

| Area                | State                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Frontend            | TanStack Start + Vite + Cloudflare Workers; file routes under `src/app/` (`_public`, `_private` dashboard, `/api/auth/$` proxy); migrated to rebuilt API                                                                                                                                                                                                                                                                                                                                                                                  |
| Backend             | Convex deployment with bounded contexts under `convex/` (tables owned by `service/*` modules behind `service.ts` barrels; thin authz/validator handlers; read-model projections); two-lane ordered outbox; daily reconciliation; unified moderation target registry/durable tasks; Better Auth + rateLimiter + Resend components; rebuilt tables only (incl. additive `uploadIntents`, webhook `revision`, notification aging fields, `userProfile.platformAdmin`); adversarial follow-up suites pin scale/interleaving/liveness behavior |
| Shared kernel       | `shared/` pure TS kernel + `shared/presets/fablab/` + `shared/verified/` (LemmaScript→Dafny)                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Protocol specs      | `spec/phase1-protocol.qnt` … `spec/phase7-protocol.qnt` (Quint)                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Migration / cutover | Temporary backfill/reconciliation tooling executed on dev and deleted; no migration code remains. Dev legacy data reconciled exactly: 8 projects / 3,897,000 cents; second run idempotent. Pre-existing legacy dangling refs (deleted service references, 2 missing-project threads, 1 orphan receipt, 1 unmatched workshop tuple) were reported and accepted for manual follow-up                                                                                                                                                        |
| Legacy code         | Legacy modules, legacy tables, and legacy tests removed; `convex/constants.ts` kept for frontend/file-gateway compatibility constants; `convex/betterAuth/` stays                                                                                                                                                                                                                                                                                                                                                                         |

Pre-rebuild hotspots fixed by the rebuild: `projects/` nexus replaced by explicit bookings + lines; tuple workshop joins replaced by `occurrenceId` FKs; chat membership gates awaited on every endpoint; storage URLs go through the files gateway; server-side moderation is all-results/fail-closed for files; pricing lives in pure centavo kernel; profile/bans sync via Better Auth triggers.

---

## 2. Current system diagram

```mermaid
flowchart TB
    PUB["Public visitor"]
    CLI["Client / member"]
    STAFF["Staff / owner / admin"]

    subgraph FE["Frontend — TanStack Start (src/) on Cloudflare Workers"]
        PUBLIC["_public routes<br/>services, discovery, login"]
        PRIVATE["_private dashboard<br/>projects/bookings, calendar, chat, workshops, inventory, reports"]
        APIROUTE["/api/auth/$<br/>Better Auth proxy"]
        CLIENT["ConvexReactQuery<br/>authClient + shared kernel helpers"]
    end

    subgraph SH["shared/ — pure kernel"]
        KERNEL["money · pricingEngine · schedule · zonedTime · availability<br/>workflowEngine · policy · ledger · media · forms · notifications<br/>platformConfig · webhook · ical · csv · checkin · feedback · paymentProvider"]
        PRESET["presets/fablab/<br/>labTime · workflow · pricing"]
        VERIFIED["verified/basisPoints.ts<br/>Dafny-proven rounding"]
    end

    subgraph CVX["Convex backend (convex/)"]
        AUTHZ["lib/authz.ts<br/>Actor (effectiveOrgRole · platformAdmin)<br/>authz wrappers + shared policy helpers"]
        SVC["context service layer<br/>convex/<ctx>/service.ts (single cross-domain barrel)<br/>owns tables · business rules · bounds · audits"]
        ID["identity/<br/>orgs · memberships · profiles"]
        EVT["events/<br/>eventTypes · occurrences · registrations<br/>feedback · workshopEvents"]
        CAT["catalog/<br/>resources · materials + ledger · priceBooks"]
        BOOK["bookings/<br/>bookings · lines · queries · payments<br/>paymentIntents · lifecycle · availability"]
        CAL["calendar/service/booking.ts<br/>bounded read model"]
        COMMS["comms/<br/>chat · presence"]
        FILES["filesGateway/<br/>files · ref-counted fileClaims · moderationPolicy"]
        CONTENT["content/<br/>moderation.ts + target registry (6 targets)<br/>durable moderationTasks queue"]
        NOTIFY["notify/<br/>queue · templates · settings · reminders<br/>announcements · preferences · resend"]
        PUBMOD["publishing/service/discovery.ts<br/>public DTOs + iCal projection"]
        ADMIN["admin/service/inbox.ts<br/>bounded staff inbox projection"]
        REP["reporting/service/exports.ts<br/>bounded analytics + CSV"]
        WH["webhooks/<br/>endpoints · delivery worker (egress DNS/IP validation)"]
        OUTBOX["outbox/service.ts + service/*<br/>domainEvents owner · state/effect lanes<br/>ordered worker · requeue"]
        RECON["reconciliation/service.ts<br/>daily ledger/cache/claim repair<br/>bounded cursor chunks"]
    end

    subgraph COMP["Convex components + storage"]
        BA["betterAuth component<br/>user/session/account/jwks"]
        RL["rateLimiter"]
        RES["resend"]
        DB[("Convex DB<br/>rebuilt tables")]
        STOR[("Convex storage")]
    end

    subgraph JOBS["Crons + scheduler"]
        CRON["daily 03:05 files purge · 04:15 moderation retention · 04:35 presence purge<br/>04:45 reconciliation · 05:05 provider-status reconciliation<br/>30s: outbox · 1m: notifications · reminders · webhooks · moderation tasks"]
    end

    subgraph EXT["External services"]
        GOOG["Google OAuth (production)<br/>email+password (preview/dev)"]
        OAI["OpenAI moderation"]
        RESEND["Resend API"]
        PH["PostHog"]
    end

    PUB --> PUBLIC
    CLI --> PRIVATE
    STAFF --> PRIVATE
    PUBLIC --> CLIENT
    PRIVATE --> CLIENT
    CLIENT -->|"typed api.* calls"| AUTHZ
    PUBLIC -->|"publicQuery DTOs"| PUBMOD
    PRIVATE --> APIROUTE --> BA
    GOOG --> BA
    BA -->|"triggers: profile sync"| ID
    AUTHZ --> SVC
    AUTHZ --> RL
    SVC --> ID
    SVC --> EVT
    SVC --> CAT
    SVC --> BOOK
    SVC --> CAL
    SVC --> COMMS
    SVC --> FILES
    SVC --> CONTENT
    SVC --> NOTIFY
    SVC --> REP
    SVC --> WH
    BOOK -->|"frozen price quotes"| CAT
    BOOK -->|"seat/registration sync (events owns)"| EVT
    BOOK -->|"stock ledger deltas"| CAT
    BOOK -->|"gateway claims"| FILES
    BOOK -->|"emit domainEvents"| OUTBOX
    EVT -->|"resource capacity via catalog"| CAT
    EVT -->|"outbox events"| OUTBOX
    COMMS -->|"gateway attachments"| FILES
    COMMS -->|"durable moderation task"| CONTENT
    COMMS -->|"moderation action"| OAI
    CONTENT -->|"queued moderation action"| OAI
    FILES -->|"durable task pipeline"| CONTENT
    FILES --> OAI
    FILES --> STOR
    NOTIFY --> RES --> RESEND
    RESEND -.->|"signed webhook events"| HTTP["http.ts /resend-webhook"]
    OUTBOX -->|"system messages/archival"| COMMS
    OUTBOX -->|"notification + reminder enqueue"| NOTIFY
    OUTBOX -->|"fan-out deliveries"| WH
    WH -->|"resolved-IP validated signed HTTPS POST"| EXT
    PUBMOD -->|"gateway file resolution"| FILES
    CRON --> FILES
    CRON --> OUTBOX
    CRON --> NOTIFY
    CRON --> WH
    CRON --> CONTENT
    CRON --> COMMS
    CRON --> RECON
    RECON --> CAT
    RECON --> EVT
    RECON --> BOOK
    RECON --> FILES
    KERNEL -.-> FE
    KERNEL -.-> CVX
    PRESET -.-> KERNEL
    VERIFIED -.-> KERNEL
    CLIENT --> PH
    ID --> DB
    EVT --> DB
    CAT --> DB
    BOOK --> DB
    OUTBOX --> DB
    COMMS --> DB
    NOTIFY --> DB
    WH --> DB
    PUBMOD --> DB
    ADMIN --> DB
    REP --> DB
    CAL --> DB
    CONTENT --> DB
    FILES --> DB
    RECON --> DB
```

---

## 3. Current data model

```mermaid
erDiagram
    UserProfile ||--o{ Membership : "profile"
    Organization ||--o{ Membership : "org"
    Organization ||--o{ Invitation : "invites"
    Organization ||--o{ EventType : "owns"
    EventType ||--o{ EventSeries : "series"
    EventSeries ||--o{ Occurrence : "occurrences"
    EventType ||--o{ Occurrence : "type"
    Occurrence ||--o{ Registration : "registrations"
    UserProfile ||--o{ Registration : "participant"
    Registration ||--o{ EventFeedback : "feedback"
    EventType }o--o{ CatalogResource : "eventTypeResources"
    EventType }o--o{ CatalogMaterial : "eventTypeMaterials"
    Organization ||--o{ CatalogResource : "catalog"
    Organization ||--o{ CatalogMaterial : "catalog"
    CatalogMaterial ||--o{ StockMovement : "ledger"
    Organization ||--o{ PriceBook : "priceBooks"
    PriceBook ||--o{ PriceItem : "items"
    EventType }o--|| PriceBook : "pricing"
    UserProfile ||--o{ FileRecord : "uploadedBy"
    UserProfile ||--o{ UploadIntent : "uploadIntents"
    Organization ||--o{ Booking : "bookings"
    UserProfile ||--o{ Booking : "participant"
    EventType ||--o{ Booking : "service"
    Occurrence ||--o{ Booking : "event seat"
    Booking ||--o{ BookingLine : "lines"
    BookingLine ||--o{ BookingMaterial : "materials"
    CatalogMaterial ||--o{ BookingMaterial : "allocated"
    Booking ||--o{ Payment : "payments"
    Booking ||--o{ PaymentIntent : "intents"
    Booking ||--o{ DomainEvent : "aggregate"
    Organization ||--o{ CommsConversation : "conversations"
    CommsConversation ||--o{ CommsMember : "members"
    CommsConversation ||--o{ CommsThread : "threads"
    CommsThread ||--o{ CommsMessage : "messages"
    CommsThread ||--o{ CommsRead : "read cursors"
    CommsConversation ||--o{ CommsPresence : "presence"
    Organization ||--o{ NotificationTemplate : "templates"
    UserProfile ||--o{ Notification : "recipient"
    Notification ||--o{ NotificationDelivery : "deliveries"
    UserProfile ||--o{ Reminder : "reminders"
    Organization ||--o{ WebhookEndpoint : "endpoints"
    WebhookEndpoint ||--o{ WebhookDelivery : "deliveries"
```

### Table groups (`convex/schema.ts`)

| Group                        | Tables                                                                                                                                                                                                                                                                                                |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tenancy / identity           | `organizations`, `memberships`, `invitations`, `auditEvents`, `userProfile`                                                                                                                                                                                                                           |
| Events / scheduling          | `eventTypes`, `eventSeries`, `occurrences`, `registrations`, `eventFeedback`, `eventTypeResources`, `eventTypeMaterials`                                                                                                                                                                              |
| Catalog / inventory          | `catalogResources`, `catalogMaterials`, `stockMovements`, `priceBooks`, `priceItems`                                                                                                                                                                                                                  |
| Files                        | `fileRecords`, `fileClaims` (ref-counted entity claims keyed by file+entity), `uploadIntents` (two-phase `trackUpload` intents: `pending`/`tracked`/`rejected`/`expired`)                                                                                                                             |
| Bookings / payments / outbox | `bookings`, `bookingLines`, `bookingMaterials`, `payments`, `paymentIntents`, `domainEvents` (optional `sequence` + `lane` state/effect)                                                                                                                                                              |
| Comms                        | `commsConversations`, `commsMembers`, `commsThreads`, `commsMessages`, `commsReads`, `commsPresence`                                                                                                                                                                                                  |
| Notifications                | `notificationTemplates`, `notificationSettings`, `notifications`, `notificationDeliveries` (incl. provider-reconcile aging: `nextProviderReconcileAt`/`providerReconcileMisses`/`providerReconcileDone` + `by_next_provider_reconcile`), `reminders`, `commsAnnouncements`, `notificationPreferences` |
| Webhooks                     | `webhookEndpoints`, `webhookDeliveries` (both carry additive `revision`; deliveries capture the endpoint revision at enqueue, stale ones are skipped)                                                                                                                                                 |
| Moderation                   | `moderationTasks` (durable leased queue, 6 target types, retry/terminal failed/skipped/superseded, retention); moderation pointers/status on `eventTypes`, `catalogResources`, `catalogMaterials`, `bookings`, `commsMessages`, `fileRecords`                                                         |

Deleted at cutover: legacy tables `files`, `services`, `resources`, `materials`, `resourceUsage`, `projects`, `workshopSessions`, `receipts`, `rooms`, `roomMembers`, `threads`, `threadReads`, `messages`, and the temporary `phase7MigrationMap`. No legacy tables remain.

---

## 4. Core flows

### 4.1 Book → approve → pay → complete/claim

```mermaid
sequenceDiagram
    actor C as Client
    participant FE as TanStack FE
    participant B as bookings/
    participant CAT as catalog/
    participant EVT as events/
    participant FL as filesGateway/
    participant OUT as outbox worker
    C->>FE: submit service/booking form
    FE->>FL: trackUpload + poll getFileStatuses (moderation-gated)
    FE->>B: createBookingFromService / createBooking
    B->>CAT: quote priceBook at creation (frozen centavo lines)
    B->>EVT: create/attach occurrence registration (seat checked in-tx)
    B->>FL: claim attachments + attached files (awaited, fail-closed)
    B->>OUT: emit booking.created
    OUT->>OUT: conversation + system message + email notification + reminders
    actor S as Staff
    S->>B: assignStaff
    S->>B: transitionBookingStatus approved (stock allocated for service_job)
    C->>B: recordPayment (unverified) / staff confirmPayment / markBookingPaid
    B->>B: recordPaymentRecord enforces caps/replay; totalPaidCents recomputed
    B->>OUT: emit payment.recorded + statusChanged
    S->>B: transition completed (consumes stock), then paid/claimed
    B->>OUT: emit booking.statusChanged/cancelled
    OUT->>OUT: archive linked conversation in 24h; enqueue webhooks/emails
```

### 4.2 Upload → moderation → claim

```mermaid
sequenceDiagram
    actor U as Authenticated user
    participant FE as use-file-upload
    participant FG as filesGateway/files.ts
    participant ST as Convex storage
    participant OAI as OpenAI moderation
    U->>FE: choose file
    FE->>FG: generateUploadUrl
    FE->>ST: direct upload bytes
    ST-->>FE: storageId
    FE->>FG: trackUpload action (two-phase)
    FG->>FG: phase 1 beginUploadIntent — commit/reuse uploadIntents row (own mutation)
    FG->>ST: read authoritative metadata; enforce 100MB + allowed MIME
    alt rejected
        FG->>ST: delete blob (from the action, durably)
        FG->>FG: resolve intent rejected
    else accepted
        FG->>FG: phase 2 insertTrackedUpload — insert fileRecords(status=pending, moderationStatus=pending), resolve intent tracked
    end
    alt OPENAI_API_KEY set
        FG->>OAI: moderateFileRecord (magic-byte MIME sniff, all results)
        OAI-->>FG: clean or flagged
        FG->>FG: clean or flagged (blob deleted if unclaimed)
    else no key
        FG->>FG: moderationStatus=skipped (ineligible unless ALLOW_UNMODERATED_FILES=true)
    end
    FE->>FG: getFileStatuses (eligible flag)
    U->>FG: domain mutation calls claimGatewayFileIds / claims fileIds
    FG->>FG: check org, uploader ownership, eligibility, same-entity idempotency
```

### 4.3 Outbox fan-out and background workers

```mermaid
flowchart LR
    M["Mutations (bookings, events)"] -->|"same transaction · per-aggregate sequence"| E["domainEvents (state / effect lanes)"]
    E -->|"cron 30s · by_lane_due fair quotas"| P["processDomainEvents (ordered lanes, retry/backoff/dead-letter/requeue)"]
    P --> STATE["state lane: essential projection (occurrence.cancelled booking cascade)"]
    P --> H["effect lane: handlers re-check live aggregate state"]
    STATE --> H
    H --> CHAT["comms system messages + booking conversation"]
    H --> NOTIFY["notification queue + reminders"]
    H --> WEB["webhookDeliveries fan-out (active endpoints, event filter)"]
    H --> ARCH["scheduled 24h conversation archival"]
    NOTIFY -->|"cron 1m"| DEL["deliverDueNotifications → Resend/inApp"]
    NOTIFY -->|"cron daily 05:05"| PROV["reconcileProviderStatuses (bounded cursor sweep)"]
    REM["reminders"] -->|"cron 1m"| RD["dispatchDueReminders"]
    RD --> NOTIFY
    WEB -->|"cron 1m"| WD["dispatchDueWebhookDeliveries → resolved-IP validated signed POST"]
    RECON["reconcileLedgerAndCaches (cron daily 04:45)"] --> REPAIR["stock cache = ledger · seats = registrations · paid = net payments · fileClaims liveness"]
```

---

## 5. Lifecycle & invariants

### 5.1 Booking lifecycle engine

All booking kinds share one transition engine (`bookings/lifecycle.ts`, declarative `SERVICE_JOB_WORKFLOW`, `EVENT_WORKFLOW`, `RESOURCE_BOOKING_WORKFLOW`):

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> approved : staff/admin/owner, assignee guard
    pending --> rejected : staff
    pending --> cancelled : staff or participant
    approved --> pending : staff
    approved --> completed : staff
    approved --> cancelled : staff or participant
    approved --> paid : system when fully paid (event/resource workflows)
    completed --> approved : staff
    completed --> paid : system when fully paid
    paid --> completed : staff
    paid --> claimed : staff/participant (service_job only)
    claimed --> paid : staff (service_job only)
    rejected --> pending : staff reactivation
    cancelled --> pending : staff reactivation
```

Kind-specific differences: `service_job` includes `claimed` and allocates material stock at `pending→approved`; entering `completed` consumes allocated stock (`stockConsumed`); cancel/reject releases allocated stock. `event` and `resource_booking` have no `claimed` state; event bookings reserve/release occurrence seats. Terminal `cancelled|rejected|claimed` sets a 24h `archivalDeadline` and schedules conversation archival; reactivation clears the deadline. Every transition emits outbox events (`booking.statusChanged`, plus `booking.cancelled`) and an audit row.

### 5.2 Hard invariants (test- and/or proof-enforced)

1. **One lifecycle engine**: every booking status change (including system `paid` on full recorded payments) goes through `transitionBooking`; participants cannot approve their own booking; approvals require an assigned staff assignee (or owner/admin).
2. **Capacity in the same transaction**: occurrence seats are counted from `SEAT_HOLDING` statuses (`registered`, `confirmed`, `checkedIn`, `attended`) and `registeredCount` updated in-tx; waitlist promotion is FIFO; occurrence reschedule/cancel validates capacity and cascades to linked bookings/lines.
3. **Stock never negative**: all stock changes append to `stockMovements` with actor/reason/replay-safe reference and update `currentStockMilli` atomically; material status is derived from stock + threshold; bookings allocate at approval for service jobs, restore on cancel/reject, and consume at completion.
4. **Invoice = Σ frozen booking lines**: quotes are frozen at creation from active price books in integer centavos; staff line edits re-validate resource capacity/availability and explicit pricing; catalog price changes never reprice history.
5. **Payments are bounded and replay-safe**: payments/refunds are integer centavos; `totalPaidCents` is the sum of recorded payments minus refunds; payment money aggregates stream `by_booking` rows in batches (`streamPaymentsByBooking` — recorded/committed nets, reserved intents, refund guard) while payment listing helpers remain capped (`resolvePaymentScanLimit` ≤ 10,000, not streamed); payment intents reserve remaining balance for 15 minutes; provider settlement reuses `recordPaymentRecord`; duplicate references/idempotency keys do not double-charge.
6. **Files fail closed**: strict clean-only moderation gate (`isModerationVisible`; file `skipped` only via explicit `ALLOW_UNMODERATED_FILES=true` bypass in `isFileModerationVisible`); pending/failed/flagged/ineligible files can never be claimed or served; ref-counted `fileClaims` enforce org + uploader ownership (platform-admin bypass) + same-entity idempotency; `getFileUrl` and gateway resolvers omit/deny flagged files; orphan purge has a 24h grace period; daily reconciliation repairs claim liveness/projections. Upload tracking is two-phase (`trackUpload` action + `uploadIntents`): the intent commits in its own mutation, rejected blobs are deleted durably from the action (never inside a throwing mutation, where the delete would roll back), and the purge sweeps stale pending intents with no bound `fileRecord`.
7. **Authz before handler**: all rebuilt authenticated functions use `authzQuery`/`authzMutation`/`authzAction`; active profile + unsuspended + org membership checked in wrappers; canonical `Actor` + shared policy helpers in `lib/authz.ts` enforce tier/policy decisions; handlers are thin over owning context service barrels (no direct table access); legacy display role is isolated in `lib/displayRole.ts`; public queries use strict DTOs only.
8. **Comms membership awaited**: every conversation/thread/message/presence endpoint awaits org + conversation access; private conversations are non-staff member-only; read cursors are monotonic per user; message sends support client idempotency and gateway-claimed attachments; pending sends use durable moderation tasks and non-clean/legacy-undefined rows are hidden.
9. **Quiet hours/preferences/retries**: notification queue is idempotent per org key, honours quiet hours via zoned kernel, cancels for suspended/non-member/opted-out recipients, retries with backoff and dead-letters; reminder dispatch re-checks all of the above and cancels stale reminders; daily provider-status reconciliation never regresses terminal statuses and is aging-bounded (`nextProviderReconcileAt`/`providerReconcileMisses`/`providerReconcileDone` + `by_next_provider_reconcile`; legacy all-undefined rows are due, misses/age exhaust polling).
10. **Webhooks hardened**: https-only SSRF-validated URLs with resolved-IP validation (injected resolver / DNS-over-HTTPS fallback); secrets returned once and never listed; outbound delivery body envelope signed with HMAC-SHA256 timestamp headers; leased claims, fair quotas, backoff and dead-lettering after 5 failed attempts; 10s timeout and redirects blocked; endpoint/delivery `revision` fields make deliveries captured before a delivery-affecting config change (URL/events/active/secret) stale and skipped (legacy undefined = revision 0). Residual: normal fetch re-resolves DNS at connect (no connection pinning), so platform egress controls remain required.
11. **Idempotent outbox**: each domain event is handled in a single mutation with per-aggregate `sequence` and `state`/`effect` lanes; handler failures roll back writes, retry with backoff, dead-letter after 5 attempts with audit; state runs before dependent effects and dead-lettered state keeps dependent effects blocked; legacy undefined lane/sequence rows stay processable; delivery payloads/snapshots validate aggregate ownership and live state.
12. **Periodic reconciliation**: daily 04:45 UTC repair restores stock cache = ledger, occurrence registeredCount = seat-holding registrations, booking totalPaidCents = recorded net payments, and fileClaims liveness/orphans within bounded pages/cursor continuation, idempotent, org-audited, no cursor table.
13. **Context boundaries & collect discipline**: each table has one owning context service; cross-context imports target only `service.ts` barrels; handler shims contain no direct db access; 6 client-facing lists cap fail-closed at 1000, all production query chains are indexed and bounded with fail-closed `.take(limit + 1)` caps (zero unindexed scans and zero unbounded `.collect()` calls; `countEffectivePlatformAdmins` uses indexed `userProfile.platformAdmin` + `by_platformAdmin`, with a paginated re-runnable `backfillProfilePlatformAdminFlags` mutation for legacy rows); the semantic AST guard also checks table-qualified dead indexes (3 removed, 4 pinned exemptions), proves `.take()`/`.collect()` bounds via query-builder dataflow (variable-bound collects/huge takes never exemptible), and keeps production storage inside `filesGateway/service/**` (`getEligibleStorageUrl` routing elsewhere); enforced by `test/contextBoundaries.test.ts` and documented in `docs/contexts.md`.
14. **Unified moderation target registry**: six target adapters (`eventType`, `catalogResource`, `catalogMaterial`, `booking`, `commsMessage`, `fileRecord`) share one strict state-machine contract, durable `moderationTasks` leases/retries/terminal states, and the single clean-only visibility gate; `fileRecord` keeps the dedicated magic-byte/MIME/image pipeline and rejects generic text queueing fail-closed.

### 5.3 Money and quantity units

- **Money**: integer centavos (`*Cents`, `amountCents`, `totalCents`, `totalPaidCents`, `unitPriceCents`, `costPerUnitCents`, `setupFeeCents`, `timeCostCents`, `lineTotalCents`, etc.). No float money.
- **Quantities**: integer milli-units (`quantityMilli`, `currentStockMilli`, `reorderThresholdMilli`, `deltaMilli`).
- **Time**: epoch milliseconds; day/week/month boundaries use `shared/schedule.ts` fixed-offset or `shared/zonedTime.ts` IANA helpers per domain (organizations/event types store IANA timeZone).

---

## 6. Rebuild principles (implemented)

1. **Modular monolith, clean seams.** One Convex deployment, bounded contexts under `convex/` with service barrels (`convex/<ctx>/service.ts`) owning tables and rules; handlers thin; synchronous cross-domain reads/writes call the owner service barrel, asynchronous effects go through the `domainEvents` outbox and scheduled workers; static AST guards enforce ownership/imports.
2. **One source of schedule truth.** A booking line owns its window; no headline times on bookings; event bookings link a real `occurrenceId`.
3. **Money & pricing immutable once frozen.** Integer centavos; line quotes frozen at creation; catalog edits never re-derive history; explicit line pricing edits are staff operations recorded on lines.
4. **One lifecycle engine.** Declarative workflows per booking kind + shared `workflowEngine`; side effects derive from emitted events.
5. **Authz matrix enforced everywhere.** Canonical `Actor` + `authz*` wrappers + shared policy helpers in `lib/authz.ts`/`shared/policy.ts`; suspensions/membership enforced before handlers; generated auth-matrix contract covers every client endpoint (156/37 modules, freshness-checked) plus 64 runtime matrix representatives, independently cross-checked against the checked-in generated `api.d.ts` public surface (`test/endpointInventory.test.ts`; new module appears after codegen); raw component-API client exports (e.g. the removed `getAuthUser`) fail the hardened scanner; legacy display role isolated in `lib/displayRole.ts`.
6. **Server-side validation & moderation.** Strict validators, bounds and enum checks; unified 6-target moderation registry; file moderation checks all results, magic-byte sniffing, fail-closed eligibility; durable `moderationTasks` leases/retries cover text targets (including chat send) and fileRecord (dedicated pipeline); text preflight is an authenticated org-scoped action; single strict clean-only visibility gate with explicit file skipped bypass only.
7. **One file gateway.** Ref-counted `fileClaims`/URL resolution/gateway eligibility centralized in `filesGateway/service`; flagged files never claimable/servable; purge has grace period; reconciliation repairs claims/projections.
8. **Public DTOs are projections.** Public discovery/availability DTOs expose only published/public data and opaque slots; read models use bounded scans with explicit `truncated`/fail-closed caps and strict allowlist DTOs; never emails, memberships, payments, outbox payload/snapshot, storage IDs, or non-staff moderation metadata.
9. **Shared pure kernel, no `src/` imports from Convex.** Time/workflow/pricing/availability/policy/etc. live in `shared/`; `convex/` never imports React/browser code.
10. **Invariants are tested and verified.** Kernel tests + fast-check properties (including stateful booking/stock/seats and moderation lease models) + Z3/LemmaScript proofs + Quint protocol specs + `convex-test` integration/authz suites + static context/collect guards + adversarial scale/interleaving/liveness suites (booking/payment/events/catalog/files/moderation/notify/webhook/provider/read-model; sampled/fixed-seed testing, Quint/Z3 scopes unchanged) + endpoint/env inventory guards.

---

## 7. Backend layout (current)

```text
shared/
  money.ts, pricingEngine.ts, availability.ts, schedule.ts, zonedTime.ts
  workflowEngine.ts, policy.ts, ledger.ts, media.ts, forms.ts, notifications.ts
  platformConfig.ts, webhook.ts, ical.ts, csv.ts, checkin.ts, feedback.ts
  paymentProvider.ts, index.ts
  presets/fablab/ (labTime.ts, workflow.ts, pricing.ts, index.ts)
  verified/ (basisPoints.ts + committed .dfy artifacts)
convex/
  lib/ (authz.ts, config.ts, audit.ts, profileHelpers.ts, displayRole.ts,
        moderationState.ts, providers/{openai,resend,errors,egress,doh}.ts)
  identity/ (organizations.ts, memberships.ts, profiles.ts + service.ts, service/)
  events/ (eventTypes.ts, occurrences.ts, registrations.ts, feedback.ts,
           workshopEvents.ts + service.ts, service/)
  catalog/ (resources.ts, materials.ts, priceBooks.ts + service.ts, service/)
  bookings/ (bookings.ts, queries.ts, lines.ts, payments.ts, paymentIntents.ts,
             outbox.ts, events.ts, lifecycle.ts, availability.ts,
             servicePricing.ts, paymentDto.ts + service.ts, service/)
  outbox/ (service.ts + service/{emitter,lanes,outbox,handlers,providers,read}.ts)
  reconciliation.ts (thin internal mutation; reconciliation/service.ts)
  comms/ (chat.ts, presence.ts + service.ts, service/)
  notify/ (queue.ts, templates.ts, templateData.ts, settings.ts, reminders.ts,
           announcements.ts, preferences.ts, resend.ts + service.ts, service/)
  filesGateway/ (files.ts, claims.ts, moderationPolicy.ts + service.ts, service/)
  publishing/ (discovery.ts + service/discovery.ts)
  content/ (moderation.ts, moderationQueue.ts + service.ts,
            service/{moderation,moderationQueue,moderationTargets}.ts)
  reporting/ (exports.ts + service/exports.ts)
  admin/ (inbox.ts + service/inbox.ts, dummyData.ts dev-only exemption)
  webhooks/ (endpoints.ts, delivery.ts + service.ts, service/)
  calendar/ (booking.ts + service/booking.ts)
  betterAuth/ (component; generated files)
  schema.ts, constants.ts, auth.ts, auth.config.ts, http.ts, crons.ts,
  convex.config.ts, ratelimit.ts
  README.md (backend guide; backend.md points to archive)
docs/contexts.md (canonical ownership map + import/collect guard rules)
scripts/generate-auth-matrix.mjs (generated contract/test freshness)
spec/phase1-protocol.qnt … phase7-protocol.qnt
verification/z3-proofs.mjs
test/ (convex-test integration + domain tests + architecture guards/stateful models; helper.ts, testEnv.ts, setupTestEnv.ts via Vitest setupFiles)
```

Frontend mirrors the domain split: `src/app/` holds TanStack file routes and `src/components/` / `src/hooks/` / `src/lib/` consume generated Convex APIs and `shared/` kernel rules.

---

## 8. Rebuild plan and completion status

| Phase                               | Work                                                                                                                                                                                                     | Status                                                                |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| **0. Freeze & pin**                 | Baseline tests/data snapshot; freeze legacy paths                                                                                                                                                        | ✅ Complete                                                           |
| **1. Skeleton**                     | `shared/` pure kernel, Z3/LemmaScript proof rig, `lib/authz` wrappers, additive schema v2                                                                                                                | ✅ Complete (including Phase 0.5 generic kernel + FabLab preset pack) |
| **2. Identity + catalog + files**   | Better Auth trigger sync, orgs/memberships/invitations/bans, catalog joins + stock ledger + price books, files gateway fail-closed moderation + grace purge                                              | ✅ Complete                                                           |
| **3. Booking core**                 | Generic bookings/lines with frozen centavos, occurrence seat link, outbox lifecycle, payments/payment intents                                                                                            | ✅ Complete                                                           |
| **4. Events, workshops + calendar** | Event types/series/occurrences with zoned recurrence + resource capacity, registrations/waitlist/check-in, reschedule/cancel cascades, calendar read model                                               | ✅ Complete                                                           |
| **5. Comms + notify**               | Org-scoped conversations/threads/messages/reads, authenticated presence, notification queue/templates/settings, reminders, Resend delivery, webhooks                                                     | ✅ Complete                                                           |
| **6. Reporting + public pages**     | Public discovery DTOs + iCal, announcements/preferences, analytics summary + CSV exports, payment intents, outbound webhooks                                                                             | ✅ Complete                                                           |
| **7. Migration & cutover**          | Temporary backfill/reconciliation tooling executed on dev: 8 projects / 3,897,000 cents reconciled exactly, idempotent re-run; pre-existing dangling refs reported for manual follow-up; tooling deleted | ✅ Complete                                                           |
| **8. Cutover & delete**             | Frontend migrated to rebuilt API; legacy modules, legacy tables, and legacy tests deleted; docs refreshed                                                                                                | ✅ Complete                                                           |

Actual execution/verification evidence per phase is recorded in [`docs/rebuild-progress.md`](rebuild-progress.md). Throughout: kernel tests, fast-check properties, Z3/LemmaScript proofs, Quint protocol specs (`spec/phase1..7`), and `convex-test` integration/auth-matrix suites.

---

## 9. Keep / Fix / Drop disposition (pre-rebuild → current)

| Pre-rebuild                                                       | Disposition                                                                                                                                                       |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Better Auth component + Google/preview split                      | **Kept**; added onCreate/onUpdate/onDelete trigger sync, ban mirroring/session revocation, platform privileges                                                    |
| `authQuery/authMutation` wrappers                                 | **Replaced** by `authzQuery/authzMutation/authzAction` with suspension + org membership + rate limits + canonical `Actor`/shared policy helpers                   |
| `projects/helper.ts` god-helper                                   | **Split** into context services (`bookings/service/lifecycle`, `payments`, `outbox` context, `shared/pricingEngine`, stock ledger in `catalog/service/materials`) |
| Tuple join `(service,startTime,date)` + `usedUpSlots`             | **Dropped**; event occurrences/series + `occurrenceId` FK, seat counts in-tx, FIFO waitlist promotion                                                             |
| Invoice re-derivation from current catalog prices                 | **Dropped**; frozen line quotes in centavos + explicit line updates                                                                                               |
| Hourly all-orphan purge, client MIME trust, un-awaited claims     | **Replaced** by files gateway: metadata/auth checks, magic-byte sniff, fail-closed moderation, ownership-checked awaited claims, 24h grace purge                  |
| Moderation results[0] / fail-open file eligibility / FE-only text | **Replaced** by all-results aggregation, fail-closed file eligibility, queued server-side catalog/booking text moderation + preflight action + message moderation |
| Chat without membership checks; unauthenticated presence          | **Replaced** by awaited org/conversation membership gates on every endpoint and authenticated profile-keyed presence                                              |
| Single generic email template, no delivery/queue                  | **Replaced** by templates-as-data, idempotent notification queue, Resend component delivery, retries/dead-letter, opt-outs                                        |
| Dead endpoints/fields/indexes/legacy modules                      | **Deleted** at cutover (legacy modules/tables/tests removed; archived map retained)                                                                               |
| `src/lib` imported by Convex                                      | **Fixed**; rules live in `shared/` pure kernel both sides import                                                                                                  |
