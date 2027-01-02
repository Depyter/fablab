# FabLab — System Diagram & Backend Architecture

> **Status:** Backend reclamation Phases 0–9 complete: flat per-domain `queries.ts`/`mutations.ts`/`actions.ts` + `helpers.ts` (plus cohesive helper siblings), thin authz/validator handlers, typed Convex env, direct transactional scheduled effects, Workpool-driven moderation/webhook delivery, component-backed chat presence, ref-counted `fileClaims` as sole claim source of truth, bounded auto-join batches, semantic AST guards, and lean endpoint-surface verification.
> **Companions:** [`convex/README.md`](../convex/README.md) (backend guide), [`docs/contexts.md`](contexts.md) (ownership map + guards), [`docs/testing.md`](testing.md), [`docs/rules.md`](rules.md).

---

## 1. Status at a glance

| Area          | State                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Frontend      | TanStack Start + Vite + Cloudflare Workers; file routes under `src/app/`; consumes generated Convex API and `shared/` kernel                                                                                                                                                                                                                                                          |
| Backend       | Convex deployment with bounded contexts under `convex/` (flat `queries.ts`/`mutations.ts`/`actions.ts` wrappers + `helpers.ts` and helper siblings owning tables); thin authz/validator handlers; read-model projections; Workpool moderation/webhooks; scheduler-driven notifications/reminders/effects; Better Auth, presence, rateLimiter, migrations, Resend, Workpool components |
| Shared kernel | `shared/` pure TS modules (money, pricing, availability, zoned time, policy, webhook, iCal, CSV, forms, media, notifications, primitives)                                                                                                                                                                                                                                             |
| Migrations    | `@convex-dev/migrations` (`convex/migrations.ts`); one backfill (`backfillProfilePlatformAdminFlags`). Daily crons are limited to file/moderation retention purges.                                                                                                                                                                                                                   |
| Legacy code   | Legacy modules/tables/adapters and legacy client compatibility shims removed; `convex/constants.ts` retains shared constants; `convex/betterAuth/` stays                                                                                                                                                                                                                              |

---

## 2. Current system diagram

```mermaid
flowchart TB
    PUB["Public visitor"]
    CLI["Client / member"]
    STAFF["Staff / owner / admin"]

    subgraph FE["Frontend — TanStack Start (src/) on Cloudflare Workers"]
        PUBLIC["_public routes<br/>services, discovery, login"]
        PRIVATE["_private dashboard<br/>bookings, calendar, chat, workshops, inventory, reports"]
        APIROUTE["/api/auth/$<br/>Better Auth proxy"]
        CLIENT["ConvexReactQuery<br/>authClient + shared kernel helpers"]
    end

    subgraph SH["shared/ — pure kernel"]
        KERNEL["money · pricingEngine · availability · zonedTime · policy<br/>webhook · ical · csv · forms · media · notifications · primitives"]
    end

    subgraph CVX["Convex backend (convex/)"]
        AUTHZ["lib/authz.ts<br/>Actor (effectiveOrgRole · platformAdmin)<br/>authz wrappers + shared policy helpers"]
        SVC["flat helper layer<br/>convex/<ctx>/helpers.ts + helper siblings<br/>owns tables · business rules · bounds · audits"]
        ID["identity/<br/>orgs · memberships · profiles"]
        EVT["events/<br/>queries · mutations · helpers · effects"]
        CAT["catalog/<br/>resources · materials + ledger · priceBooks"]
        BOOK["bookings/<br/>bookings · lines · queries · payments<br/>lifecycle · availability · effects"]
        CAL["calendar/queries.ts + helpers.ts<br/>bounded read model"]
        COMMS["comms/<br/>chat · presence (component)"]
        FILES["filesGateway/<br/>files · ref-counted fileClaims · moderationPolicy"]
        CONTENT["content/<br/>moderation + target switch (6 targets)<br/>Workpool moderationTasks queue"]
        NOTIFY["notify/<br/>queue · templates · settings · reminders<br/>announcements · preferences · resend"]
        PUBMOD["publishing/queries.ts + helpers.ts<br/>public DTOs + iCal projection"]
        ADMIN["admin/queries.ts + helpers.ts<br/>bounded staff inbox projection"]
        REP["reporting/queries.ts + helpers.ts<br/>bounded analytics + CSV"]
        WH["webhooks/<br/>endpoints · Workpool delivery (URL validation · no redirects)"]
    end

    subgraph COMP["Convex components + storage"]
        BA["betterAuth component"]
        PRES["presence component"]
        RL["rateLimiter component"]
        MIG["migrations component"]
        RES["resend component"]
        WP["workpool<br/>moderationWorkpool · webhookWorkpool"]
        DB[("Convex DB")]
        STOR[("Convex storage")]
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
    BOOK -->|"scheduled effects"| WP
    EVT -->|"occurrence effects"| WP
    EVT -->|"gateway claims"| FILES
    COMMS -->|"gateway attachments"| FILES
    COMMS -->|"durable moderation task"| CONTENT
    COMMS --> PRES
    COMMS -->|"moderation action"| OAI
    CONTENT -->|"moderationWorkpool action"| WP
    CONTENT -->|"text moderation"| OAI
    FILES -->|"moderationWorkpool file tasks"| WP
    FILES --> OAI
    FILES --> STOR
    NOTIFY --> RES --> RESEND
    RESEND -.->|"signed webhook events"| HTTP["http.ts /resend-webhook"]
    WP -->|"booking/event effect handlers"| COMMS
    WP -->|"notification + reminder enqueue"| NOTIFY
    WP -->|"webhook fan-out"| WH
    WH --> WP
    WH -->|"URL-validated signed HTTPS POST (no redirects)"| EXT
    PUBMOD -->|"gateway file resolution"| FILES
    KERNEL -.-> FE
    KERNEL -.-> CVX
    CLIENT --> PH
    ID --> DB
    EVT --> DB
    CAT --> DB
    BOOK --> DB
    COMMS --> DB
    NOTIFY --> DB
    WH --> DB
    PUBMOD --> DB
    ADMIN --> DB
    REP --> DB
    CAL --> DB
    CONTENT --> DB
    FILES --> DB
    WP --> DB
    MIG --> DB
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
    Organization ||--o{ CommsConversation : "conversations"
    CommsConversation ||--o{ CommsMember : "members"
    CommsConversation ||--o{ CommsThread : "threads"
    CommsThread ||--o{ CommsMessage : "messages"
    CommsThread ||--o{ CommsRead : "read cursors"
    Organization ||--o{ NotificationTemplate : "templates"
    UserProfile ||--o{ Notification : "recipient"
    Notification ||--o{ NotificationDelivery : "deliveries"
    UserProfile ||--o{ Reminder : "reminders"
    Organization ||--o{ WebhookEndpoint : "endpoints"
    WebhookEndpoint ||--o{ WebhookDelivery : "deliveries"
    Organization ||--o{ ModerationTask : "tasks"
```

### Table groups (`convex/schema.ts`)

| Group               | Tables                                                                                                                                                                                                                                                                 |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tenancy / identity  | `organizations`, `memberships`, `invitations`, `auditEvents`, `userProfile`                                                                                                                                                                                            |
| Events / scheduling | `eventTypes`, `eventSeries`, `occurrences`, `registrations`, `eventFeedback`, `eventTypeResources`, `eventTypeMaterials`                                                                                                                                               |
| Catalog / inventory | `catalogResources`, `catalogMaterials`, `stockMovements`, `priceBooks`, `priceItems`                                                                                                                                                                                   |
| Files               | `fileRecords`, `fileClaims` (sole ref-counted claim source of truth keyed by file+entity), `uploadIntents` (`pending`/`tracked`/`rejected`/`expired`)                                                                                                                  |
| Bookings / payments | `bookings`, `bookingLines`, `bookingMaterials`, `payments`                                                                                                                                                                                                             |
| Comms               | `commsConversations`, `commsMembers`, `commsThreads`, `commsMessages`, `commsReads` (presence lives in the `presence` component)                                                                                                                                       |
| Notifications       | `notificationTemplates`, `notificationSettings`, `notifications`, `reminders`, `commsAnnouncements`, `notificationPreferences`                                                                                                                                         |
| Webhooks            | `webhookEndpoints`, `webhookDeliveries` (additive `revision`; queued deliveries capture endpoint revision and stale ones are skipped)                                                                                                                                  |
| Moderation          | `moderationTasks` (Workpool-driven durable queue, six target types, terminal clean/flagged/failed/skipped/superseded, retention purge); moderation pointers/status on `eventTypes`, `catalogResources`, `catalogMaterials`, `bookings`, `commsMessages`, `fileRecords` |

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
    participant EF as bookings/effects
    C->>FE: submit service/booking form
    FE->>FL: trackUpload + poll getFileStatuses (moderation-gated)
    FE->>B: createBookingFromService / createBooking
    B->>CAT: quote priceBook at creation (frozen centavo lines)
    B->>EVT: create/attach occurrence registration (seat checked in-tx)
    B->>FL: claim attachments + attached files (awaited, fail-closed)
    B->>EF: schedule onBookingCreated (transactional)
    EF->>EF: conversation + system message + email notification + reminders
    actor S as Staff
    S->>B: assignStaff
    S->>B: transitionBookingStatus approved (stock allocated for service_job)
    C->>B: recordPayment (unverified) / staff confirmPayment / markBookingPaid
    B->>B: recordPaymentRecord enforces caps/replay; totalPaidCents recomputed
    B->>EF: schedule payment/status effects
    S->>B: transition completed (consumes stock), then paid/claimed
    EF->>EF: archive linked conversation in 24h; enqueue webhooks/emails
```

### 4.2 Upload → moderation → claim

```mermaid
sequenceDiagram
    actor U as Authenticated user
    participant FE as use-file-upload
    participant FG as filesGateway/files.ts
    participant ST as Convex storage
    participant WP as moderationWorkpool
    participant OAI as OpenAI moderation
    U->>FE: choose file
    FE->>FG: generateUploadUrl
    FE->>ST: direct upload bytes
    FE->>FG: trackUpload action (two-phase)
    FG->>FG: phase 1 beginUploadIntent — commit/reuse uploadIntents row
    FG->>ST: read authoritative metadata; enforce 100MB + allowed MIME
    alt rejected
        FG->>ST: delete blob (from the action, durably)
        FG->>FG: resolve intent rejected
    else accepted
        FG->>FG: phase 2 insertTrackedUpload — insert fileRecords(status=pending), resolve intent tracked
    end
    alt OPENAI_API_KEY set
        FG->>WP: enqueue moderationTasks(fileRecord)
        WP->>OAI: evaluateFileModerationTask (magic-byte MIME sniff, all results)
        OAI-->>WP: clean or flagged
        WP->>FG: transactional onModerationComplete apply
    else no key
        FG->>FG: moderationStatus=skipped (ineligible unless ALLOW_UNMODERATED_FILES=true)
    end
    FE->>FG: getFileStatuses (eligible flag)
    U->>FG: domain mutation claims fileIds (fileClaims authority)
```

### 4.3 Background work

```mermaid
flowchart LR
    M["Mutations (bookings, events)"] -->|"same transaction · scheduler.runAfter(0)"| E["bookings/effects.ts · events/effects.ts"]
    E -->|"idempotent handlers · moderation deferral retry"| C["comms system messages · reply/email · reminders · webhooks · archival"]
    C --> NOTIFY["notify queue (scheduled runAt jobs)"]
    C --> WEB["webhookWorkpool deliveries"]
    M -->|"enqueue moderationTasks"| MW["moderationWorkpool (3 attempts, backoff)"]
    MW --> OAI["OpenAI moderation"]
    MW -->|"onModerationComplete"| TARGET["owning target service apply"]
    E -->|"booking/event cancellation"| BATCH["bounded aggregate-cancel batches via scheduler continuations"]
    NOTIFY -->|"scheduled sendScheduledNotification / fireReminder"| RESEND["Resend / in-app delivery"]
    WEB -->|"URL-validated signed POST"| EXT["endpoint URL"]
    CRON["Daily crons: 03:05 file purge · 04:15 moderation retention"] --> FILES["filesGateway purge"]
    CRON --> CONTENT["content moderation purge"]
```

---

## 5. Lifecycle & invariants

### 5.1 Booking lifecycle engine

All booking kinds share one transition engine (`bookings/lifecycle.ts`, plain transition map in `bookings/workflow.ts`; `SERVICE_JOB_WORKFLOW`, `EVENT_WORKFLOW`, `RESOURCE_BOOKING_WORKFLOW`):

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

Kind-specific differences: `service_job` includes `claimed` and allocates material stock at `pending→approved`; entering `completed` consumes allocated stock; cancel/reject releases allocated stock. `event` and `resource_booking` have no `claimed` state; event bookings reserve/release occurrence seats. Terminal `cancelled|rejected|claimed` sets a 24h `archivalDeadline` and schedules conversation archival; reactivation clears it. Every transition writes an audit row and schedules transactional effect handlers (`onBookingStatusChanged`).

### 5.2 Hard invariants (test- and/or proof-enforced)

1. **One lifecycle engine**: every booking status change (including system `paid` on full recorded payments) goes through `transitionBooking`; participants cannot approve their own booking; approvals require an assigned staff assignee (or owner/admin).
2. **Capacity in the same transaction**: occurrence seats are counted from `SEAT_HOLDING` statuses and `registeredCount` updated in-tx; waitlist promotion is FIFO; occurrence reschedule/cancel validates capacity and cascades to linked bookings/lines.
3. **Stock never negative**: all stock changes append to `stockMovements` with actor/reason/replay-safe reference and update `currentStockMilli` atomically; bookings allocate at approval for service jobs, restore on cancel/reject, and consume at completion.
4. **Invoice = Σ frozen booking lines**: quotes are frozen at creation from active price books in integer centavos; explicit staff line edits re-validate capacity/availability; catalog price changes never reprice history.
5. **Payments are bounded and replay-safe**: integer centavos; `totalPaidCents` is recorded payments minus refunds; payment money aggregates stream bounded `by_booking` rows; payment listings cap at 1000 rows and fail closed past the scan cap; duplicate references/idempotency keys do not double-charge.
6. **Files fail closed**: strict clean-only moderation gate (`isModerationVisible`; file `skipped` only via explicit `ALLOW_UNMODERATED_FILES=true` in `isFileModerationVisible`); pending/failed/flagged/ineligible files can never be claimed or served; ref-counted `fileClaims` are the sole claim authority enforcing org + uploader ownership + same-entity idempotency; `getFileUrl` and resolvers omit/deny flagged files; orphan purge has a 24h grace period; `trackUpload` is two-phase with durable rejected-blob cleanup.
7. **Authz before handler**: all authenticated functions use `authzQuery`/`authzMutation`/`authzAction`; active profile + unsuspended + org membership checked in wrappers; canonical `Actor` + shared policy helpers enforce tier/policy decisions; endpoint wrappers are thin over owning helper modules (no direct table access); public queries use strict DTOs only.
8. **Comms membership awaited**: every conversation/thread/message/presence endpoint awaits org + conversation access; private conversations are non-staff member-only; read cursors are monotonic per user; message sends support client idempotency and gateway-claimed attachments; pending sends use Workpool moderation tasks and non-clean rows are hidden; presence runs through `@convex-dev/presence`.
9. **Quiet hours/preferences/retries**: notification queue is idempotent per org key, honours quiet hours via zoned kernel, cancels for suspended/non-member/opted-out recipients, retries with backoff and dead-letters; reminder dispatch re-checks all of the above and cancels stale reminders; aggregate cancellation batches via scheduler continuations.
10. **Webhooks hardened**: infrastructure egress controls as primary SSRF layer plus app validation (`validateWebhookUrl` at registration and dispatch, `redirect: "manual"` rejecting 3xx permanently, timeout, secret redaction); secrets returned once and never listed; outbound delivery envelope signed with HMAC-SHA256 timestamp headers; `webhookWorkpool` retries/backoff and dead-letters; endpoint revision makes queued deliveries stale and skipped.
11. **Scheduled transactional effects**: booking/occurrence mutations schedule idempotent internal effect mutations; handlers re-check live aggregate state, defer content effects while moderation is pending (retrying until resolution), and never fire-and-forget writes inside handlers; moderation and webhook Workpool error paths are terminal/fail-closed.
12. **Bounded reads & context boundaries**: each table has one owning context's flat helpers; cross-context imports target only `helpers.ts` or allowlisted helper siblings; endpoint modules contain no direct db access; production query chains are indexed and bounded with no unindexed scans/unbounded collects; relationships helpers obey ownership and `getManyFrom` is banned; `countEffectivePlatformAdmins` uses indexed `userProfile.platformAdmin` with a `@convex-dev/migrations` backfill; the semantic AST guard checks table-qualified dead indexes and `.collect()` on both db and stream query chains while Biome/ESLint enforce storage isolation.
13. **Unified moderation target switch**: six target types (`eventType`, `catalogResource`, `catalogMaterial`, `booking`, `commsMessage`, `fileRecord`) share one strict visibility gate, Workpool-driven `moderationTasks` outcomes, and direct owning-helper target adapters; `fileRecord` keeps the dedicated magic-byte/MIME/image pipeline.

### 5.3 Money and quantity units

- **Money**: integer centavos (`*Cents`, `amountCents`, `totalCents`, `totalPaidCents`, `unitPriceCents`, `costPerUnitCents`, `setupFeeCents`, `timeCostCents`, `lineTotalCents`, etc.). No float money.
- **Quantities**: integer milli-units (`quantityMilli`, `currentStockMilli`, `reorderThresholdMilli`, `deltaMilli`).
- **Time**: epoch milliseconds; calendar boundaries use `shared/zonedTime.ts` (`@date-fns/tz` + `date-fns`) per eventType/organization zone split.

---

## 6. Architecture principles (implemented)

1. **Modular monolith, clean seams.** One Convex deployment, bounded contexts under `convex/` with flat helper modules owning tables/rules; endpoint wrappers thin; synchronous cross-domain calls go through the owner's flat helpers; asynchronous effects use transactional scheduled internal mutations or Workpool; static AST guards enforce ownership/imports/bounds.
2. **One source of schedule truth.** A booking line owns its window; event bookings link a real `occurrenceId`.
3. **Money & pricing immutable once frozen.** Integer centavos; line quotes frozen at creation; explicit line pricing edits are staff operations recorded on lines.
4. **One lifecycle engine.** Per-kind workflows in `bookings/workflow.ts` + shared transition engine in `lifecycle.ts`.
5. **Authz matrix enforced everywhere.** Canonical `Actor` + `authz*` wrappers + shared policy helpers; `bun run verify:endpoints` verifies generated `api.d.ts` endpoints against exported authz wrappers and the contract; runtime matrix exercises representative actor states.
6. **Server-side validation & moderation.** Strict validators, unified 6-target moderation queue via Workpool, all-results OpenAI validation, fail-closed file eligibility, single clean-only visibility gate.
7. **One file gateway.** Ref-counted `fileClaims` as sole claim source, URL resolution/gateway eligibility centralized in `filesGateway/helpers.ts`; flagged files never claimable/servable; purges have grace periods.
8. **Public DTOs are projections.** Public discovery/availability DTOs expose only published/public data and opaque slots; read models use bounded scans with `+1` lookahead truncation envelopes and strict allowlist DTOs; never emails, memberships, payments, storage IDs, or non-staff moderation metadata.
9. **Shared pure kernel, no `src/` imports from Convex.** Time/pricing/availability/policy/media/etc. live in `shared/`.
10. **Invariants are tested rigorously.** Pure kernel unit/property tests, frontend helper tests, `convex-test` integration/adversarial/stateful model suites, static context/collect guards, and endpoint contract verification.

---

## 7. Backend layout (current)

```text
shared/
  availability.ts, csv.ts, forms.ts, ical.ts, media.ts, money.ts,
  notifications.ts, policy.ts, pricingEngine.ts, primitives.ts,
  webhook.ts, zonedTime.ts, index.ts
convex/
  lib/ (authz.ts, config.ts, audit.ts, boundedRows.ts, invariants.ts,
        ledger.ts, notifications.ts, scheduling.ts, text.ts,
        profileHelpers.ts, moderationState.ts, providers/{openai,errors}.ts)
  identity/ (queries.ts, mutations.ts, helpers.ts)
  events/ (queries.ts, mutations.ts, helpers.ts, effects.ts)
  catalog/ (queries.ts, mutations.ts, helpers.ts)
  bookings/ (queries.ts, mutations.ts, helpers.ts + bookingsCreate.ts,
             bookingsManage.ts, bookingQueries.ts, bookingLines.ts,
             bookingPayments.ts, lifecycle.ts, workflow.ts, paymentMath.ts,
             paymentDto.ts, resourceCapacity.ts, effects.ts)
  comms/ (queries.ts, mutations.ts, helpers.ts)
  notify/ (queries.ts, mutations.ts, helpers.ts, templateData.ts, resend.ts)
  filesGateway/ (queries.ts, mutations.ts, actions.ts, helpers.ts, moderationPolicy.ts)
  publishing/ (queries.ts, helpers.ts)
  content/ (queries.ts, mutations.ts, actions.ts, helpers.ts)
  reporting/ (queries.ts, helpers.ts)
  admin/ (queries.ts, helpers.ts, dummyData.ts dev-only exemption)
  webhooks/ (queries.ts, mutations.ts, actions.ts, helpers.ts)
  calendar/ (queries.ts, helpers.ts)
  betterAuth/ (component; generated files)
  schema.ts, constants.ts, auth.ts, auth.config.ts, http.ts, crons.ts,
  convex.config.ts, migrations.ts, ratelimit.ts
  README.md (backend guide)
docs/contexts.md (ownership map + import/collect guard rules)
scripts/verify-endpoints.mjs (api.d.ts vs exported authz wrappers + contract check)
test/ (convex-test integration + adversarial + stateful models + guards)
```

Frontend mirrors the domain split: `src/app/` holds TanStack file routes and `src/components/` / `src/hooks/` / `src/lib/` consume generated Convex APIs and `shared/` kernel rules.

---

## 8. Reclamation phase history

| Phase | Work                                                                                                                  | Status      |
| ----- | --------------------------------------------------------------------------------------------------------------------- | ----------- |
| 0     | Freeze/baseline; scope guardrail (`check:scope`) and dummyData exemption                                              | ✅ Complete |
| 1     | Replace hand-rolled chat presence with `@convex-dev/presence`                                                         | ✅ Complete |
| 2     | Replace lease-based moderation queue with Workpool + OpenAI SDK pipeline                                              | ✅ Complete |
| 3     | Webhook delivery via Workpool with Web Crypto signing                                                                 | ✅ Complete |
| 4     | Direct Resend + native scheduler notifications/reminders; Workpool-free notify queues; batched aggregate cancellation | ✅ Complete |
| 5     | Replace two-lane domain-event worker with direct transactional scheduled effects                                      | ✅ Complete |
| 6     | Delete legacy repair VM; adopt `@convex-dev/migrations`; bounded auto-join continuations                              | ✅ Complete |
| 7     | Delete shared pagination codecs; use native pagination/bounded indexed scans                                          | ✅ Complete |
| 8     | Typed Convex env, delete legacy payment intents/role shims, shrink shared kernel, `fileClaims` sole source of truth   | ✅ Complete |

Open product questions and current status summary live in [`docs/rebuild-progress.md`](rebuild-progress.md). Testing conventions live in [`docs/testing.md`](testing.md).
