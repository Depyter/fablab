# FabLab — System Diagram & Rebuild Blueprint

> **Purpose:** one visual map of the whole system — first **as it exists today** (the messy code we mapped in [`convex/backend.md`](../convex/backend.md)), then a **clean-slate target architecture** to rebuild against.
> **Branch mapped:** `rewrite/move-to-tanstack-start` · **Date:** 2026-12-20
> **How to read:** §1–3 = current reality (diagrams of the existing code). §4–9 = rebuild target (diagrams + rules + phased plan). Pink/red nodes in current-state diagrams = known hotspots from the P0/P1 register in `convex/backend.md` §10.

---

## 1. Current system diagram (as-is)

```mermaid
flowchart TB
    PUB["Public visitor"]
    CLI["Client"]
    MAK["Maker / Admin"]

    subgraph FE["Frontend — TanStack Start (src/)"]
        PAGES["Public pages<br/>services, workshops"]
        PRIV["Private dashboard<br/>projects, calendar, chat, inventory"]
        HOOKS["Hooks: use-file-upload,<br/>use-chat, presence, calendar"]
        AUTHC["authClient<br/>convexClient plugin"]
        SSR["SSR: getToken ferry<br/>+ /api/auth/$ catch-all proxy"]
    end

    subgraph CVX["Convex backend (convex/)"]
        HELP["helper.ts<br/>authQuery / authMutation wrappers"]
        PROJ["projects/<br/>query + mutate + helper<br/>lifecycle, pricing, invoice sync"]
        WS["workshopSessions/ + calendar/<br/>sessions, capacity, calendar lanes"]
        CAT["Catalog<br/>services/ resource/ materials/"]
        CHAT["chat/ + presence.ts<br/>rooms threads messages"]
        FILES["files.ts + moderation.ts<br/>upload ledger, OpenAI moderation"]
        USERS["users.ts + auth.ts<br/>profiles, roles, bans"]
        REP["reports/query.ts<br/>staff analytics"]
        EM["emails/<br/>sendEmail + FabLabEmail"]
    end

    subgraph COMP["Convex components"]
        BA["betterAuth<br/>component DB: user/session/account/jwks"]
        PRES["presence component"]
        RL["rateLimiter component"]
        RES["resend component"]
    end

    STOR[("Convex storage<br/>blobs")]
    GOOG["Google OAuth"]
    OAI["OpenAI<br/>omni-moderation-latest"]
    RESEND["Resend API<br/>fablab.harleyvan.com DNS"]
    CRON["Cron: hourly<br/>cleanOrphanedFiles"]
    SCHED["Scheduler runAfter(0)<br/>email + archive in 24h"]

    PUB --> PAGES
    CLI --> PRIV
    MAK --> PRIV
    PRIV --> HOOKS
    PAGES --> HOOKS
    HOOKS -->|"api.* queries/mutations"| HELP
    AUTHC -->|"sign-in / sign-up"| SSR
    SSR -->|"/api/auth/* proxied"| BA
    GOOG -->|"OAuth callback"| BA
    AUTHC -->|"Convex JWT"| CVXJWT["ctx.auth.getUserIdentity<br/>subject = Better Auth user id"]
    CVXJWT -.-> HELP

    HELP --> PROJ
    HELP --> WS
    HELP --> CAT
    HELP --> CHAT
    HELP --> FILES
    HELP --> USERS
    HELP --> REP

    PROJ -->|"reads service pricing<br/>+ deliverable resources"| CAT
    PROJ -->|"slot counter ±1 by<br/>(service,startTime,date) tuple"| WS
    PROJ -->|"bootstraps room+thread<br/>System messages"| CHAT
    PROJ -->|"scheduleProjectUpdateEmail<br/>12 trigger sites"| EM
    PROJ -->|"claimFiles unawaited in createProject"| FILES
    WS -->|"updateAndNotify / cancel<br/>fans out to projects"| PROJ
    WS -->|"calendar frames<br/>from projects + usages"| PROJ
    CHAT -->|"moderateMessage scheduled"| FILES
    FILES -->|"moderateFileUpload<br/>filename + image only"| OAI
    EM --> RES
    RES --> RESEND
    CHAT --> PRES
    USERS -->|"adminUpdateUser bans<br/>not checked by wrappers"| BA
    PROJ --> SCHED
    SCHED --> EM
    SCHED --> CHAT
    CRON -->|"deletes ALL orphaned<br/>files + blobs"| FILES
    FILES --> STOR
    CAT -->|"ALL storage.getUrl direct<br/>bypasses files.getUrl policy"| STOR
    PROJ -->|"storage.getUrl direct<br/>covers, pfps, proofs"| STOR
    HELP --> RL

    classDef hot fill:#fde8e8,stroke:#c0392b,color:#7b1410;
    class CHAT,WS,FILES hot;
```

**Hotspots visible in the current shape** (details in `convex/backend.md` §10):

1. `projects/` is the nexus — every other module reads/writes through it, and pricing is re-derived from _current_ catalog prices on almost every sync.
2. `workshopSessions/` joins bookings by a **tuple** `(serviceId, bookingStartTime, labDay)` — there is no `sessionId` on projects.
3. `chat/` membership gate is inert (un-awaited `checkRoomMembership`) and missing on most endpoints.
4. `files.ts` policy (`getUrl` owner/flagged checks) is bypassed by direct `ctx.storage.getUrl` in catalog + projects queries.
5. `moderation.ts` is frontend-enforced for text, async/fail-open for files/messages, and only inspects `results[0]`.
6. Pricing/workflow/time libs live in `src/lib/` and are imported by the Convex bundle — backend depends on frontend code.

---

## 2. Current data model (as-is)

```mermaid
erDiagram
    userProfile ||--o{ projects : "owns (userId)"
    userProfile ||--o{ projects : "assignedMaker"
    userProfile ||--o{ roomMembers : "member of"
    userProfile ||--o{ threads : "creates"
    userProfile ||--o{ threadReads : "read cursor"
    userProfile ||--o{ files : "uploadedBy"
    services ||--o{ projects : "booked via"
    services ||--o{ workshopSessions : "has sessions"
    services ||--o{ resourceUsage : "priced in"
    services }o--o{ resources : "resources array"
    services }o--o{ materials : "FABRICATION materials array"
    projects ||--o{ resourceUsage : "ledger lines"
    projects ||--o{ threads : "projectId (assumes 1)"
    projects }o--o{ receipts : "receipt one-way FK"
    projects }o--o{ workshopSessions : "NO FK - tuple join"
    workshopSessions }o--o{ resources : "session resources"
    workshopSessions }o--o{ materials : "availableMaterials"
    resourceUsage }o--o{ resources : "optional resource"
    resourceUsage }o--o{ materials : "materialsUsed snapshots"
    rooms ||--o{ threads : "contains"
    rooms ||--o{ roomMembers : "has"
    rooms ||--o{ messages : "denormalized room"
    threads ||--o{ messages : "contains"
    threads ||--o{ threadReads : "read by"
    files }o--o{ _storage : "storageId tracked row"
    userProfile }o--o{ _storage : "profilePic"
    services }o--o{ _storage : "images and samples"
```

Pain points baked into this shape: no `sessionId` FK, receipts point nowhere (no backlink/index), two different pricing-snapshot shapes, `projects.files` is `string[]` holding storage IDs, denormalized counters (`usedUpSlots`, `messageCount`, `totalInvoice`) maintained by convention, dead fields (`projects.moderation*`, `rooms/threads.unreadCount`), unused indexes.

---

## 3. Current core flows (as-is)

### 3.1 Book → pay → claim (fabrication), with side effects

```mermaid
sequenceDiagram
    actor C as Client
    participant FE as TanStack FE
    participant BA as Better Auth component
    participant CV as Convex projects/
    participant CAT as Catalog
    participant OAI as OpenAI moderation
    participant CH as Chat
    participant EM as Resend emails

    C->>FE: sign in (Google or preview email/pw)
    FE->>BA: /api/auth/* (proxied)
    BA-->>FE: session + Convex JWT
    C->>FE: submit booking form
    FE->>CV: moderation.validateTextContent (frontend preflight only, fail-open)
    FE->>CV: files.trackUpload per file
    CV->>OAI: schedule moderate (filename + image_url only)
    FE->>CV: createProject
    CV->>CAT: resolveService (must be Available) + fileTypes + availability overlap
    CV->>CV: insert project(pending) + usage, pricing snapshot (materialCost=0)
    CV->>CV: syncProjectTotalInvoice (re-derive from CURRENT catalog prices)
    CV->>CH: ensureProjectRoom + createProjectThread (System seed message)
    CV->>EM: schedule email runAfter(0) to owner
    Note over CV: claimFiles NOT awaited here
    actor S as Maker/Admin
    S->>CV: updateUsagePricing (manual pricing + stock moves)
    CV->>CV: invoice re-sync preferring stored snapshots (this sync only)
    S->>CV: markProjectPaid (creates receipt, bypasses applyStatusChange)
    S->>CV: updateProject status=claimed
    CV->>CV: schedule archiveProjectThread in 24h
    CV->>EM: status email (generic copy for claimed)
```

### 3.2 Upload + moderation (as-is)

```mermaid
sequenceDiagram
    actor U as Any authed user
    participant FE as Frontend hook
    participant ST as Convex storage
    participant CV as files.ts
    participant OAI as OpenAI

    U->>FE: pick files
    FE->>CV: generateUploadUrl (unmetered)
    FE->>ST: POST bytes directly
    ST-->>FE: storageId
    FE->>CV: trackUpload (client MIME preferred, 100MB cap)
    CV->>CV: insert files row status=orphaned
    CV->>OAI: schedule moderateFileUpload (if key set, else pre-clear moderatedAt)
    FE->>CV: subscribe getFileStatuses (blocks submit while unmoderated)
    alt flagged
        CV->>ST: delete blob, row status=flagged (row never swept)
    else clean / API error (fail-open)
        CV->>CV: patch moderatedAt only, status stays orphaned
    end
    Note over CV: hourly cron deletes ALL orphaned rows+blobs<br/>regardless of age — in-progress forms lose files
    U->>CV: later mutation claimFiles (awaited inconsistently)
```

### 3.3 Project lifecycle state machine (as-is)

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> approved
    pending --> rejected
    pending --> cancelled
    approved --> pending
    approved --> completed
    approved --> paid
    approved --> cancelled
    completed --> approved
    completed --> paid
    paid --> completed
    paid --> claimed : FABRICATION only
    claimed --> paid : FABRICATION only
    rejected --> pending : reactivation
    cancelled --> pending : reactivation
    rejected --> [*] : thread archives 24h
    cancelled --> [*] : thread archives 24h
    claimed --> [*] : thread archives 24h
```

WORKSHOP uses the same graph minus `claimed` (and `approved→paid` directly). Side effects (slot release, stock restore, usage deletion/restoration, invoice clear, archive scheduling) live inside `applyStatusChange` — except `markProjectPaid`, which bypasses it.

---

## 4. Rebuild principles (target)

1. **Modular monolith, clean seams.** One Convex deployment, but strict bounded contexts (below). No module reaches into another's internals — cross-module effects go through an internal **domain-event outbox** processed by scheduled functions.
2. **One source of schedule truth.** A booking _line_ owns its window. No separate headline times on the project; project schedule is derived from its lines. Workshop bookings carry a real **`sessionId` FK**.
3. **Money & pricing are immutable once frozen.** All money in **integer centavos** (₱ minor units). A line's price snapshot is frozen at creation; manual staff edits create an explicit **adjustment** — re-syncs never re-derive from current catalog prices.
4. **One lifecycle engine.** A single pure `transitionProject()` state machine; _every_ status change (including payment) goes through it. Side effects are returned as data (effects list) and executed by the outbox, not scattered `if`s.
5. **Authz is a matrix, enforced everywhere.** Every endpoint declares its audience (public / any-authed / owner / staff / admin / room-member). Membership checks are **awaited**; banned/suspended profiles are rejected inside the wrapper. Presence is authenticated and keyed by profile id, never display name.
6. **Server-side validation & moderation.** No negative numbers, real enums, no casts. Text moderation runs server-side as part of the write path (queue → quarantine); file moderation checks **all** results and fails **closed** for submission eligibility.
7. **One file gateway.** All URL minting goes through `files.getUrl` policy (owner/staff/claimed/flagged). Claims are transactional, awaited, ownership-checked, and cannot resurrect flagged files. Orphan purge uses an age grace (e.g. 24h), never "everything orphaned".
8. **Public DTOs are projections.** Public queries return hand-built DTOs — internal cost/stock/emails/auth-subjects never leave the server.
9. **Shared pure kernel, no `src/` imports from Convex.** Time (Asia/Manila), workflow, and pricing math move to a `shared/` pure-TS package imported by both frontend and backend; Convex never imports React/browser code.
10. **Invariants are tested, not hoped.** Capacity, non-negative stock, invoice = Σ lines, no-overlap, and auth-matrix tests are first-class (see §9).

---

## 5. Target system diagram (to-be)

```mermaid
flowchart TB
    PUB["Public visitor"]
    CLI["Client"]
    MAK["Maker / Admin"]

    subgraph FE["Frontend — TanStack Start"]
        PAGES["Public pages<br/>DTOs only"]
        DASH["Dashboard<br/>projects calendar chat inventory"]
        HOOKS["Typed hooks<br/>uploads chat presence calendar"]
    end

    subgraph SH["shared/ pure kernel (no React, no Convex)"]
        TIME["labTime<br/>Asia/Manila day bounds"]
        FLOW["workflow<br/>status machine + labels"]
        PRICE["pricing<br/>pure money math, centavos"]
    end

    subgraph CVX["Convex backend — bounded contexts"]
        IDN["identity/<br/>profiles roles ban sync"]
        CAT2["catalog/<br/>services resources materials"]
        BOOK["bookings/<br/>projects lines payments lifecycle"]
        SCHED["scheduling/<br/>sessions availability calendar"]
        INV["inventory/<br/>stock ledger + movements"]
        FILES2["files/<br/>gateway moderation quarantine"]
        COMMS["comms/<br/>chat + authenticated presence"]
        NOTIF["notify/<br/>email templates + delivery events"]
        RPT["reporting/<br/>read-only aggregations"]
        OUTBOX["domainEvents outbox<br/>scheduled consumers"]
    end

    subgraph KERN["convex/lib shared kernel"]
        AUTHZ["authz wrappers<br/>audience matrix + ban check"]
        VAL["validators<br/>enums non-negative money"]
        PAG["pagination helper<br/>+ used indexes only"]
    end

    subgraph COMP["Convex components"]
        BA2["betterAuth"]
        PRES2["presence"]
        RL2["rateLimiter"]
        RES2["resend + webhook"]
    end

    STOR2[("Convex storage")]
    OAI2["OpenAI moderation<br/>all results checked"]
    GGL["Google OAuth"]
    RESEND2["Resend API + webhooks<br/>bounce/delivery visible"]

    PUB --> PAGES
    CLI --> DASH
    MAK --> DASH
    DASH --> HOOKS
    HOOKS -->|"api.* typed"| AUTHZ
    PAGES -->|"public DTO queries"| CAT2
    PAGES -->|"public session list"| SCHED
    HOOKS -->|"auth via /api/auth proxy"| BA2
    GGL --> BA2

    AUTHZ --> IDN
    AUTHZ --> BOOK
    AUTHZ --> SCHED
    AUTHZ --> CAT2
    AUTHZ --> COMMS
    AUTHZ --> FILES2

    BOOK -->|"reads frozen catalog<br/>pricing at booking time"| CAT2
    BOOK -->|"reserve seat by sessionId FK<br/>capacity in same mutation"| SCHED
    BOOK -->|"allocate stock via ledger"| INV
    BOOK -->|"claim files via gateway"| FILES2
    BOOK -->|"emit events"| OUTBOX
    SCHED -->|"reschedule/cancel events"| OUTBOX
    OUTBOX -->|"system messages"| COMMS
    OUTBOX -->|"owner + staff emails"| NOTIF
    OUTBOX -->|"archive thread in 24h"| COMMS
    ARCH["archive job"] -.-> COMMS

    FILES2 -->|"single gated getUrl policy"| STOR2
    FILES2 -->|"schedule moderation<br/>fail-closed eligibility"| OAI2
    COMMS -->|"authenticated presence<br/>profileId identity"| PRES2
    NOTIF --> RES2
    RES2 --> RESEND2
    RESEND2 -->|"delivery/bounce webhook"| NOTIF
    RPT -->|"reads bookings lines<br/>payments only"| BOOK
    AUTHZ --> RL2

    TIME -.-> SCHED
    TIME -.-> BOOK
    FLOW -.-> BOOK
    PRICE -.-> BOOK
    PRICE -.-> CAT2
    TIME -.-> FE
    FLOW -.-> FE
    PRICE -.-> FE
```

Differences from as-is, at a glance: inventory is its own ledger context; scheduling owns sessions _and_ availability (no tuple joins); comms/notify are event consumers, not mutation side-effects sprinkled through projects; reporting reads booking/payment facts only; presence and files are policy gated; the shared kernel is pure and UI-free.

---

## 6. Target data model (to-be)

```mermaid
erDiagram
    UserProfile ||--o{ Project : "owns"
    UserProfile ||--o{ Project : "assignedMaker"
    Service ||--o{ Project : "booked"
    Service ||--o{ WorkshopSession : "schedules"
    Service }o--o{ Resource : "eligible via ServiceResource join"
    Service }o--o{ Material : "eligible via ServiceMaterial join"
    WorkshopSession ||--o{ Project : "sessionId FK mandatory for WORKSHOP"
    Project ||--o{ BookingLine : "has lines (owns schedule)"
    BookingLine }o--o{ Resource : "optional resource"
    BookingLine ||--o{ MaterialUse : "allocations"
    Material ||--o{ MaterialUse : "consumed"
    Material ||--o{ StockMovement : "ledger"
    UserProfile ||--o{ StockMovement : "adjusted by"
    Project ||--o{ Payment : "paid via"
    Project ||--o{ DomainEvent : "outbox events"
    Conversation ||--o{ Thread : "contains"
    Conversation }o--o{ UserProfile : "members via ConversationMember"
    Thread ||--o{ Message : "contains"
    Thread }o--o{ Project : "project thread optional"
    UserProfile ||--o{ ThreadRead : "cursor"
    FileRecord }o--o{ _storage : "one blob"
    FileRecord }o--o{ UserProfile : "owner"
```

### Proposed tables

| Table                                                                        | Key fields beyond today's equivalents                                                                                                                                                                     | Why / fixes                                                                                                                                  |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `userProfiles`                                                               | `authSubject` (lookup), `role`, `status: active/suspended`, `banReason/banExpiresAt` **mirrored** from Better Auth via onCreate/onUpdate/onDelete triggers, `profilePicFileId`                            | Ban enforced in wrapper; role single-source; idempotent upsert by subject                                                                    |
| `services`                                                                   | Public fields only (name, slug, blurb, `status`)                                                                                                                                                          | Internal pricing split out next row                                                                                                          |
| `servicePricing`                                                             | `serviceId`, variant name, `kind: workshop/flat or fabrication/time`, fee/rate/amount in **centavos**, `unitName`                                                                                         | Catalog price edits never touch history; snapshot copied at booking                                                                          |
| `serviceResources` / `serviceMaterials`                                      | Join rows (serviceId, resourceId/materialId)                                                                                                                                                              | Existence validated on write; no dangling array IDs                                                                                          |
| `resources`                                                                  | `status: available/unavailable/maintenance` **enforced at booking**                                                                                                                                       | Maintenance actually blocks                                                                                                                  |
| `materials` + `stockMovements`                                               | `stockOnHand` is a cache over an append-only ledger (`delta`, `reason: usage/restore/adjust`, actor)                                                                                                      | Auditable stock; status **derived** from stock+threshold, never stored from client input; non-negative enforced                              |
| `workshopSessions`                                                           | `serviceId`, `startsAt`, `endsAt` (no separate `date` to disagree), `capacity`, `status`, validated resource/material joins                                                                               | `create` validates window + lab-day once; duplicate `(service, startsAt)` rejected                                                           |
| `projects`                                                                   | `ownerId`, `serviceId`, `sessionId?` (**required iff WORKSHOP**), `type`, `status`, `variant`, `fulfillmentMode`, `materialMode`, `notes`, `searchText`; **no headline booking times, no stored invoice** | Schedule = its lines; invoice = Σ frozen lines + adjustments, computed on read or cached by the lifecycle engine only                        |
| `bookingLines`                                                               | `projectId`, `kind: main/resource`, `resourceId?`, `sessionId?`, `startsAt`, `endsAt`, `priceSnapshot` (frozen centavos), `adjustments[]`                                                                 | One schedule truth; manual pricing = explicit adjustment line; zero-cost resource lines are kind-tagged and excluded from pricing derivation |
| `materialUses`                                                               | `bookingLineId`, `materialId`, `amountUsed` (≥0), snapshot name/unit/price                                                                                                                                | Stock moves via ledger in same mutation                                                                                                      |
| `payments`                                                                   | `projectId`, `amountCentavos`, `mode`, `reference`, `proofFileIds`                                                                                                                                        | Backlink + index; goes through lifecycle engine                                                                                              |
| `fileRecords`                                                                | `storageId` (unique lookup), `ownerId`, `status: pending/claimed/flagged`, `claimedBy: {entity, id}`, `moderation: {status, categories, at}`, `createdAt` for grace purge                                 | Single gateway; flagged cannot be claimed; purge only `createdAt < now-24h` and still pending                                                |
| `conversations`, `conversationMembers`, `threads`, `messages`, `threadReads` | As today, plus membership enforced on **every** endpoint; `messages.senderProfileId?` separate from system actor field                                                                                    | Fixes inert gate honestly; no full-profile spreads (DTOs)                                                                                    |
| `domainEvents` (outbox)                                                      | `type`, `projectId`, `payload`, `consumedAt?`                                                                                                                                                             | Chat system messages, emails, archival become consumers — mutations stay atomic and lean                                                     |
| `emailDeliveries`                                                            | Resend id, status from webhook                                                                                                                                                                            | Bounces/deliveries visible                                                                                                                   |

Deleted on purpose: dead fields (`projects.moderation*`, `unreadCount` caches), unused indexes, the separate `date` on sessions, `totalInvoice` as a writable aggregate, tuple-join lookups, and every dead endpoint listed in `convex/backend.md` §10-P2-12.

---

## 7. Target lifecycle & invariants

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> approved
    pending --> rejected
    pending --> cancelled
    approved --> pending
    approved --> completed
    approved --> paid
    approved --> cancelled
    completed --> approved
    completed --> paid
    paid --> completed
    paid --> claimed : FABRICATION
    claimed --> paid : FABRICATION
    rejected --> pending : reactivate, re-price fresh snapshot
    cancelled --> pending : reactivate, re-price fresh snapshot
    note right of paid
      Payment is a transition like any other:
      markPaid goes through the same engine,
      writes a Payment row, emits domain event
    end note
```

**Hard invariants (test-enforced):**

1. WORKSHOP project ⇒ `sessionId` exists, session belongs to same service, seat counted in the **same mutation** that creates the project; `usedSlots` is recomputed by a repair job and must equal live count.
2. FABRICATION line ⇒ no overlap on the same resource (or pooled service timeline when no resource) and `availableDays` satisfied — checked in `scheduling/availability` pure function + DB scan.
3. Resource must be `available` and in the service's eligible join at booking time.
4. `invoice(project) = Σ line.priceSnapshot + Σ adjustments` — always, for every project, at any moment. Catalog edits change nothing historical.
5. Stock never goes negative; every movement has a ledger row with actor + reason.
6. Every chat endpoint: member-or-staff, awaited. Every file URL: gateway policy. Every public query: DTO allowlist.
7. Status changes only via the engine; side effects (slot/stock/invoice/archive/chat/email) derive from emitted events, so `cancelled‖rejected‖claimed` always archives the thread exactly once.

---

## 8. Proposed backend layout (rebuild directory)

```
shared/                      # pure TS, imported by src/ AND convex/ — no React, no Convex APIs
  labTime.ts                 # Asia/Manila bounds, formatting
  workflow.ts                # project state machine + labels (both types)
  pricing.ts                 # centavos money math, variant resolution
  availability.ts            # pure overlap / availableDays checks

convex/
  lib/
    authz.ts                 # requireProfile + ban check + audience matrix (replaces helper.ts)
    validate.ts              # shared validator fragments (money, enums, ids)
    pagination.ts            # single paginated-list pattern
    outbox.ts                # emitDomainEvent + consumer scheduling
  identity/
    users.ts                 # profiles, role admin, ban sync triggers
  catalog/
    services.ts  resources.ts  materials.ts   # query+mutation per file, DTO projections
  bookings/
    projects.ts              # create/list/get (thin)
    lines.ts                 # booking lines + adjustments
    payments.ts              # record payment (via lifecycle engine)
    lifecycle.ts             # transitionProject engine + event emission
    materials.ts             # allocations -> stock ledger calls
  scheduling/
    sessions.ts              # workshop sessions CRUD (validated, linked)
    calendar.ts              # lanes/bookings from lines+sessions, one privacy model
    availability.ts          # DB-backed checks wrapping shared pure fn
  files/
    files.ts                 # gateway: uploadUrl, track, claim, getUrl policy, purge w/ grace
    moderation.ts            # all-results, fail-closed eligibility, quarantine
  comms/
    chat.ts                  # rooms/threads/messages/reads, membership on every fn
    presence.ts              # authenticated, profileId-keyed
  notify/
    email.ts                 # send + templates per event type (status-specific subjects)
    webhook.ts               # Resend delivery/bounce -> emailDeliveries (http route)
  reporting/
    reports.ts               # aggregations over bookingLines/payments/stockMovements
  schema.ts  constants.ts  crons.ts  http.ts  convex.config.ts  auth.ts  auth.config.ts
```

Frontend mirrors this: `src/lib/` keeps only UI hooks; all rules come from `shared/`.

---

## 9. Rebuild plan (phases)

| Phase                             | Work                                                                                                                                                                                                                                                       | Exit criteria                                                                                                    |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **0. Freeze & pin**               | Stop feature work on messy paths; keep existing `test/` green as characterization specs; snapshot prod data counts/totals for migration reconciliation                                                                                                     | Baseline report: per-table row counts, revenue/stock/occupancy totals                                            |
| **1. Skeleton**                   | New Convex deployment (dev), `shared/` kernel with unit tests (time, workflow, pricing centavos), `lib/authz` with ban-check + audience matrix, empty schema v2                                                                                            | `convex-test` auth matrix passes; shared kernel 100% unit-covered rules                                          |
| **2. Identity + catalog + files** | Better Auth triggers (create/update/delete sync), admin user mgmt with guards (no self-ban/last-admin), catalog with joins + DTOs, file gateway + moderation (all-results, fail-closed) + grace purge                                                      | Privacy tests: public DTOs leak nothing; claimed/flagged lifecycle tests pass                                    |
| **3. Booking core (fabrication)** | `createProject`→lines with frozen snapshots, availability via scheduling, stock ledger allocations, payments through lifecycle engine                                                                                                                      | Invariants §7.2–7.5 tested; invoice never re-derives                                                             |
| **4. Workshops + calendar**       | Sessions with `sessionId` FK bookings, capacity-in-tx, reschedule/cancel via events, single-model calendar privacy                                                                                                                                         | Invariant §7.1 tested incl. reschedule/cancel cascades; no tuple joins remain                                    |
| **5. Comms + notify**             | Chat membership everywhere (awaited), authenticated presence, outbox consumers: system messages, per-status emails with working CTA + subjects, Resend webhook, 24h archival                                                                               | Auth-matrix tests per chat endpoint; email delivery states visible                                               |
| **6. Reporting + public pages**   | Reports over facts tables; public service/session DTO pages                                                                                                                                                                                                | Reports reconcile with Phase-0 baseline                                                                          |
| **7. Migration & cutover**        | Backfill script: tuple→`sessionId` resolution (report unmatched), freeze historical pricing (`pricingSnapshot`→centavos lines), invoice recompute + **diff report**, stock ledger opening balances, file status repair (claimed-flagged, orphaned-claimed) | Reconciliation: counts + money match or every delta explained; unmatched workshop bookings listed for manual fix |
| **8. Cutover & delete**           | Frontend switches `src/` hooks to v2 API module by module; freeze window for writes; rollback = old deployment untouched until sign-off; then delete dead endpoints/tables/indexes                                                                         | Old code removed; `convex/README.md` regenerated from this blueprint                                             |

**Testing strategy throughout:** pure-domain unit tests (`shared/`), `convex-test` integration per context (auth matrix is a table-driven test), invariant/property tests (capacity, stock ≥ 0, invoice = Σ lines, overlap), DTO privacy tests, and migration reconciliation tests. Characterization tests from Phase 0 are rewritten as intent tests phase by phase — never carried forward blindly.

---

## 10. Keep / Fix / Drop (current → target)

| Current                                                                           | Target decision                                                                                         |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Better Auth component + Google/preview split                                      | **Keep**, add onUpdate/onDelete sync + ban enforcement + maker-creation path                            |
| `authQuery/authMutation` wrappers                                                 | **Fix**: ban check inside, audience matrix, rate-limit _after_ authz                                    |
| `projects/helper.ts` god-helper (lifecycle+pricing+stock+chat+email)              | **Split**: `bookings/lifecycle`, `shared/pricing`, `inventory`, outbox consumers                        |
| Tuple join `(service,startTime,date)` + `usedUpSlots` convention                  | **Drop**: `sessionId` FK, capacity in-tx, recount repair                                                |
| Invoice re-derivation on sync; manual pricing fragility                           | **Drop**: frozen snapshots + explicit adjustments, centavos                                             |
| File ledger + hourly all-orphan purge                                             | **Fix**: gateway policy everywhere, grace period, awaited ownership-checked claims                      |
| OpenAI moderation (results[0], fail-open, FE-only text)                           | **Fix**: all-results, fail-closed eligibility, server-side quarantine                                   |
| Chat w/o membership checks; public presence                                       | **Fix**: awaited membership on every fn; authenticated presence by profileId                            |
| Single generic email template, dead `dashboardUrl`, no webhooks                   | **Fix**: per-event templates/subjects, real CTA, delivery webhook, staff notifications optional         |
| Reports analytics (no UI)                                                         | **Keep concept**, rebuild over facts tables; user safety reporting is a _new_ table if product wants it |
| Dead endpoints/fields/indexes/helpers (~200 lines duplicated event builders etc.) | **Drop** at cutover (Phase 8 list in `convex/backend.md` §10)                                           |
| `src/lib` imports from Convex                                                     | **Fix**: `shared/` pure kernel both sides import                                                        |

---

_Companion documents: [`convex/backend.md`](../convex/backend.md) — the as-is layout and full P0/P1/P2 issue register this blueprint is designed to eliminate; [`docs/formal-verification.md`](formal-verification.md) — how the rebuild's pure kernel and booking protocol get formally verified (Dafny/LemmaScript proofs, Quint model checking, fast-check + convex-test)._
