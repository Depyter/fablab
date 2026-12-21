# FabLab — System Diagram & Rebuild Architecture

> **Status:** rebuild complete through Phase 7 (legacy cutover) on `rebuild/backend-v2`; blueprint Phases 0–8 below are all complete. The architecture described here is implemented in the current tree; legacy modules and legacy tables have been removed.
> **How to read:** §1 = completion status; §2–4 = the current system, data model, and core flows; §5 = lifecycle and invariants; §6 = implemented design principles; §7 = current backend layout; §8 = phase history/status; §9 = disposition of pre-rebuild issues.
> **Companions:** [`convex/README.md`](../convex/README.md) (current backend guide), [`docs/archive/legacy-backend.md`](archive/legacy-backend.md) (archived pre-rebuild layout + issue register, historical only), [`docs/formal-verification.md`](formal-verification.md), [`docs/rules.md`](rules.md), [`docs/rebuild-progress.md`](rebuild-progress.md).

---

## 1. Status at a glance

| Area                | State                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Frontend            | TanStack Start + Vite + Cloudflare Workers; file routes under `src/app/` (`_public`, `_private` dashboard, `/api/auth/$` proxy); migrated to rebuilt API                                                                                                                                                                                                                           |
| Backend             | Convex deployment with generic bounded-context modules under `convex/`; Better Auth component + rateLimiter + Resend components; rebuilt tables only                                                                                                                                                                                                                               |
| Shared kernel       | `shared/` pure TS kernel + `shared/presets/fablab/` + `shared/verified/` (LemmaScript→Dafny)                                                                                                                                                                                                                                                                                       |
| Protocol specs      | `spec/phase1-protocol.qnt` … `spec/phase7-protocol.qnt` (Quint)                                                                                                                                                                                                                                                                                                                    |
| Migration / cutover | Temporary backfill/reconciliation tooling executed on dev and deleted; no migration code remains. Dev legacy data reconciled exactly: 8 projects / 3,897,000 cents; second run idempotent. Pre-existing legacy dangling refs (deleted service references, 2 missing-project threads, 1 orphan receipt, 1 unmatched workshop tuple) were reported and accepted for manual follow-up |
| Legacy code         | Legacy modules, legacy tables, and legacy tests removed; `convex/constants.ts` kept for frontend/file-gateway compatibility constants; `convex/betterAuth/` stays                                                                                                                                                                                                                  |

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
        AUTHZ["lib/authz.ts<br/>authzQuery / authzMutation / authzAction<br/>org membership + suspension gates"]
        ID["identity/<br/>orgs · memberships · profiles"]
        EVT["events/<br/>eventTypes · occurrences · registrations<br/>feedback · workshopEvents"]
        CAT["catalog/<br/>resources · materials + ledger · priceBooks"]
        BOOK["bookings/<br/>bookings · lines · queries · payments<br/>paymentIntents · lifecycle · availability"]
        CAL["calendar/booking.ts<br/>read model"]
        COMMS["comms/<br/>chat · presence"]
        FILES["filesGateway/<br/>files · claims · moderationPolicy"]
        CONTENT["content/<br/>moderation.ts + moderationQueue.ts<br/>text preflight + queued moderation"]
        NOTIFY["notify/<br/>queue · templates · settings · reminders<br/>announcements · preferences · resend"]
        PUBMOD["publishing/discovery.ts<br/>public DTOs + iCal"]
        REP["reporting/exports.ts<br/>analytics + CSV"]
        WH["webhooks/<br/>endpoints · delivery worker"]
        OUTBOX["bookings/outbox.ts<br/>domainEvents worker"]
    end

    subgraph COMP["Convex components + storage"]
        BA["betterAuth component<br/>user/session/account/jwks"]
        RL["rateLimiter"]
        RES["resend"]
        DB[("Convex DB<br/>rebuilt tables")]
        STOR[("Convex storage")]
    end

    subgraph JOBS["Crons + scheduler"]
        CRON["daily 03:05 files purge · 04:15 moderation retention<br/>30s: outbox<br/>1m: notifications · reminders · webhooks · moderation tasks"]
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
    AUTHZ --> ID
    AUTHZ --> EVT
    AUTHZ --> CAT
    AUTHZ --> BOOK
    AUTHZ --> CAL
    AUTHZ --> COMMS
    AUTHZ --> FILES
    AUTHZ --> CONTENT
    AUTHZ --> NOTIFY
    AUTHZ --> REP
    AUTHZ --> WH
    AUTHZ --> RL
    BOOK -->|"frozen price quotes"| CAT
    BOOK -->|"seat/registration sync"| EVT
    BOOK -->|"stock ledger deltas"| CAT
    BOOK -->|"gateway claims"| FILES
    BOOK -->|"emit domainEvents"| OUTBOX
    EVT -->|"resource capacity via catalog"| CAT
    EVT -->|"outbox events"| OUTBOX
    COMMS -->|"gateway attachments"| FILES
    COMMS -->|"moderation action"| OAI
    CONTENT -->|"queued moderation action"| OAI
    FILES --> OAI
    FILES --> STOR
    CONTENT --> OAI
    NOTIFY --> RES --> RESEND
    RESEND -.->|"signed webhook events"| HTTP["http.ts /resend-webhook"]
    OUTBOX -->|"system messages/archival"| COMMS
    OUTBOX -->|"notification + reminder enqueue"| NOTIFY
    OUTBOX -->|"fan-out deliveries"| WH
    WH -->|"signed HTTPS POST"| EXT
    PUBMOD -->|"gateway file resolution"| FILES
    CRON --> FILES
    CRON --> OUTBOX
    CRON --> NOTIFY
    CRON --> WH
    KERNEL -.-> FE
    KERNEL -.-> CVX
    PRESET -.-> KERNEL
    VERIFIED -.-> KERNEL
    CLIENT --> PH
    AUTHZ --> DB
    ID --> DB
    EVT --> DB
    CAT --> DB
    BOOK --> DB
    COMMS --> DB
    NOTIFY --> DB
    WH --> DB
    PUBMOD --> DB
    REP --> DB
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

| Group                        | Tables                                                                                                                                                   |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tenancy / identity           | `organizations`, `memberships`, `invitations`, `auditEvents`, `userProfile`                                                                              |
| Events / scheduling          | `eventTypes`, `eventSeries`, `occurrences`, `registrations`, `eventFeedback`, `eventTypeResources`, `eventTypeMaterials`                                 |
| Catalog / inventory          | `catalogResources`, `catalogMaterials`, `stockMovements`, `priceBooks`, `priceItems`                                                                     |
| Files                        | `fileRecords`                                                                                                                                            |
| Bookings / payments / outbox | `bookings`, `bookingLines`, `bookingMaterials`, `payments`, `paymentIntents`, `domainEvents`                                                             |
| Comms                        | `commsConversations`, `commsMembers`, `commsThreads`, `commsMessages`, `commsReads`, `commsPresence`                                                     |
| Notifications                | `notificationTemplates`, `notificationSettings`, `notifications`, `notificationDeliveries`, `reminders`, `commsAnnouncements`, `notificationPreferences` |
| Webhooks                     | `webhookEndpoints`, `webhookDeliveries`                                                                                                                  |
| Moderation                   | `moderationTasks` (leased queue + retention); moderation status fields on event types/catalog/bookings                                                   |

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
    FE->>FG: trackUpload(fileId, storageId)
    FG->>ST: read authoritative metadata; enforce 100MB + allowed MIME
    FG->>FG: insert fileRecords(status=pending, moderationStatus=pending)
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
    M["Mutations (bookings, events)"] -->|"same transaction"| E["domainEvents"]
    E -->|"cron 30s"| P["processDomainEvents"]
    P --> H["Handlers (one event/mutation, retry/backoff/dead-letter)"]
    H --> CHAT["comms system messages + booking conversation"]
    H --> NOTIFY["notification queue + reminders"]
    H --> WEB["webhookDeliveries fan-out (active endpoints, event filter)"]
    H --> ARCH["scheduled 24h conversation archival"]
    NOTIFY -->|"cron 1m"| DEL["deliverDueNotifications → Resend/inApp"]
    REM["reminders"] -->|"cron 1m"| RD["dispatchDueReminders"]
    RD --> NOTIFY
    WEB -->|"cron 1m"| WD["dispatchDueWebhookDeliveries → signed POST"]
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
5. **Payments are bounded and replay-safe**: payments/refunds are integer centavos; `totalPaidCents` is the sum of recorded payments minus refunds; payment intents reserve remaining balance for 15 minutes; provider settlement reuses `recordPaymentRecord`; duplicate references/idempotency keys do not double-charge.
6. **Files fail closed**: pending/flagged/ineligible files can never be claimed or served; claims enforce org + uploader ownership (platform-admin bypass) + same-entity idempotency; `getFileUrl` and gateway resolvers omit/deny flagged files; orphan purge has a 24h grace period.
7. **Authz before handler**: all rebuilt authenticated functions use `authzQuery`/`authzMutation`/`authzAction`; active profile + unsuspended + org membership checked in wrappers; handlers enforce `requirePolicy` and resource relationships; public queries use strict DTOs only.
8. **Comms membership awaited**: every conversation/thread/message/presence endpoint awaits org + conversation access; private conversations are non-staff member-only; read cursors are monotonic per user; message sends support client idempotency and gateway-claimed attachments.
9. **Quiet hours/preferences/retries**: notification queue is idempotent per org key, honours quiet hours via zoned kernel, cancels for suspended/non-member/opted-out recipients, retries with backoff and dead-letters; reminder dispatch re-checks all of the above and cancels stale reminders.
10. **Webhooks hardened**: https-only SSRF-validated URLs; secrets returned once and never listed; outbound delivery body envelope signed with HMAC-SHA256 timestamp headers; leased claims, fair quotas, backoff and dead-lettering after 5 failed attempts; 10s timeout and redirects blocked.
11. **Idempotent outbox**: each domain event is handled in a single mutation; handler failures roll back writes, retry with backoff, dead-letter after 5 attempts with audit; delivery payloads/snapshots validate aggregate ownership.

### 5.3 Money and quantity units

- **Money**: integer centavos (`*Cents`, `amountCents`, `totalCents`, `totalPaidCents`, `unitPriceCents`, `costPerUnitCents`, `setupFeeCents`, `timeCostCents`, `lineTotalCents`, etc.). No float money.
- **Quantities**: integer milli-units (`quantityMilli`, `currentStockMilli`, `reorderThresholdMilli`, `deltaMilli`).
- **Time**: epoch milliseconds; day/week/month boundaries use `shared/schedule.ts` fixed-offset or `shared/zonedTime.ts` IANA helpers per domain (organizations/event types store IANA timeZone).

---

## 6. Rebuild principles (implemented)

1. **Modular monolith, clean seams.** One Convex deployment, strict bounded contexts under `convex/`; cross-domain effects go through the `domainEvents` outbox and scheduled workers.
2. **One source of schedule truth.** A booking line owns its window; no headline times on bookings; event bookings link a real `occurrenceId`.
3. **Money & pricing immutable once frozen.** Integer centavos; line quotes frozen at creation; catalog edits never re-derive history; explicit line pricing edits are staff operations recorded on lines.
4. **One lifecycle engine.** Declarative workflows per booking kind + shared `workflowEngine`; side effects derive from emitted events.
5. **Authz matrix enforced everywhere.** `authz*` wrappers + `shared/policy.ts` `requirePolicy`; suspensions/membership enforced before handlers; presence keyed by authenticated profile id.
6. **Server-side validation & moderation.** Strict validators, bounds and enum checks; file moderation checks all results, magic-byte sniffing, fail-closed eligibility; text moderation preflight is an authenticated org-scoped action and catalog/booking free text is queued server-side with lease/retry/retention, fail-closed no-key behavior, public/non-staff visibility gating, and staff retry; chat messages get server-side moderation scheduling.
7. **One file gateway.** Claims/URL resolution/gateway eligibility centralized in `filesGateway/`; flagged files never claimable/servable; purge has grace period.
8. **Public DTOs are projections.** Public discovery/availability DTOs expose only published/public data and opaque slots; never emails, memberships, payments, or internal costs (staff get cost fields only in staff-tier DTOs).
9. **Shared pure kernel, no `src/` imports from Convex.** Time/workflow/pricing/availability/policy/etc. live in `shared/`; `convex/` never imports React/browser code.
10. **Invariants are tested and verified.** Kernel tests + fast-check properties + Z3/LemmaScript proofs + Quint protocol specs + `convex-test` integration/authz suites.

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
  lib/ (authz.ts, audit.ts, profileHelpers.ts)
  identity/ (organizations.ts, memberships.ts, profiles.ts)
  events/ (eventTypes.ts, occurrences.ts, registrations.ts, feedback.ts, workshopEvents.ts)
  catalog/ (resources.ts, materials.ts, priceBooks.ts)
  bookings/ (bookings.ts, queries.ts, lines.ts, payments.ts, paymentIntents.ts,
             outbox.ts, events.ts, lifecycle.ts, availability.ts,
             servicePricing.ts, paymentDto.ts)
  comms/ (chat.ts, presence.ts)
  notify/ (queue.ts, templates.ts, templateData.ts, settings.ts, reminders.ts,
           announcements.ts, preferences.ts, resend.ts)
  filesGateway/ (files.ts, claims.ts, moderationPolicy.ts)
  publishing/ (discovery.ts)
  content/ (moderation.ts, moderationQueue.ts)
  reporting/ (exports.ts)
  webhooks/ (endpoints.ts, delivery.ts)
  calendar/ (booking.ts)
  betterAuth/ (component; generated files)
  schema.ts, constants.ts, auth.ts, auth.config.ts, http.ts, crons.ts,
  convex.config.ts, ratelimit.ts
  README.md (backend guide; backend.md points to archive)
spec/phase1-protocol.qnt … phase7-protocol.qnt
verification/z3-proofs.mjs
test/ (convex-test integration + domain tests; helper.ts)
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
| `authQuery/authMutation` wrappers                                 | **Replaced** by `authzQuery/authzMutation/authzAction` with suspension + org membership + rate limits + policy                                                    |
| `projects/helper.ts` god-helper                                   | **Split** into `bookings/lifecycle`, `bookings/payments`, `bookings/outbox`, `shared/pricingEngine`, stock ledger in `catalog/materials`                          |
| Tuple join `(service,startTime,date)` + `usedUpSlots`             | **Dropped**; event occurrences/series + `occurrenceId` FK, seat counts in-tx, FIFO waitlist promotion                                                             |
| Invoice re-derivation from current catalog prices                 | **Dropped**; frozen line quotes in centavos + explicit line updates                                                                                               |
| Hourly all-orphan purge, client MIME trust, un-awaited claims     | **Replaced** by files gateway: metadata/auth checks, magic-byte sniff, fail-closed moderation, ownership-checked awaited claims, 24h grace purge                  |
| Moderation results[0] / fail-open file eligibility / FE-only text | **Replaced** by all-results aggregation, fail-closed file eligibility, queued server-side catalog/booking text moderation + preflight action + message moderation |
| Chat without membership checks; unauthenticated presence          | **Replaced** by awaited org/conversation membership gates on every endpoint and authenticated profile-keyed presence                                              |
| Single generic email template, no delivery/queue                  | **Replaced** by templates-as-data, idempotent notification queue, Resend component delivery, retries/dead-letter, opt-outs                                        |
| Dead endpoints/fields/indexes/legacy modules                      | **Deleted** at cutover (legacy modules/tables/tests removed; archived map retained)                                                                               |
| `src/lib` imported by Convex                                      | **Fixed**; rules live in `shared/` pure kernel both sides import                                                                                                  |
