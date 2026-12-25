# Context Boundaries & Backend Architecture

Canonical map of the rebuilt backend's context boundaries. It is enforced
statically by `test/contextBoundaries.test.ts`; see `docs/rules.md` for the
project rulebook and `docs/testing.md` for the subsystem test matrix.

## Context ownership map

Each schema table has exactly one owning context. Only that context's service
implementation may read or write the table directly. All other contexts call
the owner's service API, emit a domain event, or use a read-model projection.

| Context          | Owned tables                                                                                                                                             | Service entrypoint                                                                        |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| **identity**     | `organizations`, `memberships`, `invitations`, `userProfile`                                                                                             | `convex/identity/service.ts` + `service/{organizations,memberships,profiles}.ts`          |
| **events**       | `eventTypes`, `eventSeries`, `occurrences`, `registrations`, `eventFeedback`, `eventTypeResources`, `eventTypeMaterials`                                 | `convex/events/service.ts` + `service/*.ts`                                               |
| **catalog**      | `catalogResources`, `catalogMaterials`, `stockMovements`, `priceBooks`, `priceItems`                                                                     | `convex/catalog/service.ts` + `service/*.ts`                                              |
| **filesGateway** | `fileRecords`, `fileClaims`, `uploadIntents` (two-phase `trackUpload` intents)                                                                           | `convex/filesGateway/service.ts` + `service/{files,claims,admin}.ts`                      |
| **bookings**     | `bookings`, `bookingLines`, `bookingMaterials`, `payments`, `paymentIntents`                                                                             | `convex/bookings/service.ts` + `service/*.ts`                                             |
| **outbox**       | `domainEvents`                                                                                                                                           | `convex/outbox/service.ts` + `service/*.ts`                                               |
| **comms**        | `commsConversations`, `commsMembers`, `commsThreads`, `commsMessages`, `commsReads`, `commsPresence`                                                     | `convex/comms/service.ts` + `service/*.ts`                                                |
| **notify**       | `notificationTemplates`, `notificationSettings`, `notifications`, `notificationDeliveries`, `reminders`, `commsAnnouncements`, `notificationPreferences` | `convex/notify/service.ts` + `service/*.ts`                                               |
| **webhooks**     | `webhookEndpoints`, `webhookDeliveries`                                                                                                                  | `convex/webhooks/service.ts` + `service/*.ts`                                             |
| **content**      | `moderationTasks`                                                                                                                                        | `convex/content/service.ts` + `service/{moderation,moderationQueue,moderationTargets}.ts` |
| **lib** (shared) | `auditEvents`                                                                                                                                            | `convex/lib/audit.ts` (`writeAudit` only)                                                 |

Allowed `ctx.db` access is limited to:

1. The owning context's `convex/<ctx>/service.ts` barrel and `service/**`
   implementation modules.
2. `convex/lib/audit.ts` for writing `auditEvents` (the single shared audit
   writer).
3. The dev-only seeder `convex/admin/dummyData.ts` exemption described below.

Handler shims (`convex/<ctx>/*.ts` endpoints) contain **no** direct `ctx.db` or
`.db.` access. Cross-domain work always goes through the owning context's
single service barrel (`import { ... } from "../<context>/service"`), never a
handler shim, never another context's `service/<file>`, and never another
context's table. Imports of `convex/lib/*` and `shared/*` are allowed, and a
context's own `service/*` modules may import sibling implementation files
directly.

The import rule is statically enforced by
`test/contextBoundaries.test.ts` with the TypeScript compiler AST: for every
production Convex file, any relative import (including `export ... from`,
import-equals, and literal dynamic `import()`) that resolves into a different
known transactional context (`identity`, `events`, `catalog`, `filesGateway`,
`comms`, `notify`, `webhooks`, `content`, `bookings`, `outbox`) must resolve
to that context's `service` barrel (`convex/<ctx>/service.ts`). Cross-context
handler shims, `service/<file>` submodules, and non-service helpers fail the
guard. The sole pinned exemption is the root HTTP router
`convex/http.ts` importing `./notify/resend`: the router sits outside domain
contexts and composes the Resend webhook transport adapter directly.

### Service barrels and read models

Each transactional context exposes one public barrel at
`convex/<context>/service.ts` re-exporting its implementation modules under
`convex/<context>/service/`:

- `identity`, `events`, `catalog`, `bookings`, `filesGateway`, `comms`,
  `notify`, `webhooks`, `content`, `outbox`.

Read-model / projection contexts compose these provider services and perform no
direct table access of their own:

- `publishing/service/discovery.ts` — public discovery projections.
- `calendar/service/booking.ts` — calendar frame/items read model.
- `admin/service/inbox.ts` — bounded staff inbox aggregate.
- `reporting/service/exports.ts` — analytics aggregates and allowlisted CSV
  exports.

`reconciliation/service.ts` is the cross-domain repair coordinator. It calls
provider service helpers and only uses `ctx.db.normalizeId` (a dynamic-id
normalizer, not table access); it owns no tables.

### Handler rule

Every Convex endpoint/mutation/query/action is a thin wrapper:

1. Authn/authz + suspension/membership via `convex/lib/authz.ts` wrappers
   (`authzQuery`, `authzMutation`, `authzAction`, `publicQuery`) resolving an
   active, unsuspended `Actor`.
2. Resolve/require organization (`requireOrganization`) and fine-grained
   policy/tier checks (`requirePolicy`, `requireStaffTier`,
   `actorIsPlatformAdmin`) from `shared/policy.ts`.
3. Validate arguments/bounds with Convex validators and domain validators.
4. Call the owning context's service function (which performs all business
   logic, transactional table reads/writes, bounds, and audits).
5. Return only a privacy-safe allowlisted DTO.

Auth core: `Actor` (user identity, profile, membership, org role alias,
organization, derived `platformAdmin`), `loadActor`, and policy helpers in
`convex/lib/authz.ts`; pure evaluation in `shared/policy.ts`. The generated
auth matrix contract is `scripts/generate-auth-matrix.mjs` →
`test/generatedAuthMatrix.test.ts` (freshness-checked against all client
wrappers), curated per-endpoint tiers/notes in `test/authMatrixContract.ts`,
and runtime matrix coverage in `test/authMatrix.test.ts`. An independent
inventory (`test/endpointInventory.test.ts`) derives the public surface from
the checked-in generated `api.d.ts` via the TypeScript checker (honest
limit: a brand-new module appears there only after codegen); the wrapper
scanner is hardened to catch destructured/raw `clientApi()`/`triggersApi()`
exports (raw `getAuthUser` removed; `convex/auth.ts` scanned like every
other module except the internal Better Auth trigger allowlist).

## Zone sources (intentional split)

Two zone sources exist and the split is deliberate, not drift. Each
_concern_ uses exactly one source consistently (the rule-10 exception is
at concern granularity, not per-computation mixing):

| Concern                                                                                                        | Zone source                                      | Rationale                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Recurrence expansion, availability windows, weekday (`byWeekday`/`availableDays`) evaluation for an event type | **eventType zone** (`eventTypes.timeZone`)       | These are properties of the event series itself: a weekly 09:00 event stays 09:00 wall-clock in its own zone across DST, wherever the org is administered from. |
| Quiet-hours deferral (`applyQuietHoursZoned` in notify enqueue/delivery)                                       | **organization zone** (`organizations.timeZone`) | Quiet hours are an org-wide operational policy (no staff/recipient notifications overnight), anchored to the org's local day, not to any single event's zone.   |
| "Today" day boundaries (admin inbox today schedule, workshop upcoming/past classification)                     | **organization zone**                            | "Today" for staff operations is the org's calendar day; spans-over-midnight rows are classified by overlap with that org day.                                   |

Enforcement/defaults:

- `createEventType` (events service): an explicitly supplied `timeZone` is
  preserved as-is — equality with the org zone is **not** forced (a
  recurring event may legitimately live in another zone). When
  `timeZone` is omitted/empty, the service defaults it from the
  organization's `timeZone` (loaded via the identity service) instead of
  relying on caller luck, then validates the final zone with `Intl`
  like any explicit value. The frontend likewise defaults the org zone.
- Rule 10 (`docs/rules.md` §1.10) says pick one kernel per domain entity
  and never mix. That rule stays intact within each computation above:
  recurrence math never blends zones, quiet-hours math never uses the
  event-type zone for an org policy, and today-boundary math never uses
  per-event zones. The documented exception is only that different
  concerns owned by different decisions may legitimately anchor to
  different entities (event series vs organization).

## Cross-domain integration

- **Synchronous reads/writes:** call the owner context's exported service API.
  If an operation is missing, add a narrowly scoped, bounded, org-checked
  helper to the owner's service barrel and its contract tests rather than
  reaching into tables.
- **Asynchronous side effects:** emit a domain event through the outbox
  (`emitDomainEvent`). Notifications, webhooks, chat system messages, and
  dependent projections are dispatched by outbox handlers/crons, not
  fire-and-forget promises in handlers.
- **File storage:** only through the files gateway (`claimGatewayFileIds`,
  claim/release helpers, resolver helpers). Handlers never construct raw
  storage URLs or bypass ownership/moderation checks. Production storage
  access (`ctx.storage`) stays inside `convex/filesGateway/service/**`
  (enforced by the AST storage guard); other contexts resolve URLs through
  `getEligibleStorageUrl` routing instead of touching `ctx.storage` directly.

## Outbox, lanes, dead letters, and reconciliation

`domainEvents` is owned by the outbox context. `emitDomainEvent` is the sole
writer and assigns a monotonically increasing `sequence` per
`(aggregateType, aggregateId)` via `by_aggregate_sequence` (legacy rows without
a sequence count as 0). Rows are split into two lanes sharing the sequence:

- **`state`** — essential business-state projection. State projection runs
  before dependent effects.
- **`effect`** — best-effort side effects (notifications, chat messages,
  reminders, webhook fan-out). Effects may retry independently; a failed effect
  never blocks newer state projection.
- Events with both lanes (e.g. `occurrence.cancelled`) are inserted
  effect-first for compatibility, but the processor always orders state before
  effect. Per-aggregate ordering defers rows while older unconsumed state/effect
  rows block them; deferral does not burn an attempt.

Processing scans due rows with bounded indexed reads (`by_lane_due`, with the
legacy `by_due` fallback for rows without a lane/sequence), retries with
exponential backoff, dead-letters after 5 attempts (`deadLetteredAt`), and
supports staff `requeueDeadLetterEvent` (resets consumption/attempts, audits
`domainEvent.requeued`). The cron `process domain events` drains due rows.
`outbox/service/read.ts` exposes bounded failure/dead-letter projections for
staff UI.

`reconciliation/service.ts` (internal cron `runReconciliation`, default fix
enabled, dry-run supported) repairs derived projections from authoritative
ledgers within bounded `limit` scans (default 500, max 500) and reports
explicit `truncated`/`truncatedScans` and `errors`/`*Unresolved` counters,
writing `reconciliation.*` audits. Checked invariants include: material stock
cache equals stock-movement ledger, occurrence registered count equals
seat-holding registrations, booking paid total equals recorded payments minus
refunds, and file claims point to live entities.

## Moderation target registry and single visibility gate

`moderationTasks` is owned by content. The unified registry in
`convex/content/service/moderationTargets.ts` defines all six targets:
`eventType`, `catalogResource`, `catalogMaterial`, `booking`, `commsMessage`,
`fileRecord`. Each target implements one adapter/state-machine contract:

- `loadState` / `gatherTexts` (read paths)
- `applyState` / `clearTaskReference` (write paths)
- `visibilityGate` (shared strict visibility predicate)
- `supportsGenericTextQueue` (`false` for `fileRecord`)

The content queue service routes every target table read/write through the
owning domain service APIs; it never touches target tables directly.
`enqueueTargetModeration` validates bounds, supersedes pending/failed tasks,
marks the target with `moderationStatus`/`moderationCategory`/`moderationTaskId`,
and inserts a pending task (or marks clean under the explicit
`ALLOW_UNMODERATED_TEXT=true` bypass). Workers claim a durable lease
(`leaseUntil`, `MODERATION_LEASE_MS`, stale-lease rejection), process provider
moderation, apply `clean`/`flagged` results, or record failures with backoff
and terminal `failed` after `MODERATION_MAX_ATTEMPTS` (3). Staff retry revives
or recreates the task; terminal tasks are purged after retention by a bounded
cron. Missing provider keys fail closed (retry then failed).

Visibility is a **single strict gate**:
`isModerationVisible(status)` is true only for `"clean"` (`pending`, `flagged`,
`failed`, `skipped`, unknown, and legacy `undefined` stay hidden). File policy
uses `isFileModerationVisible(status, { allowSkipped: true })` only when
`ALLOW_UNMODERATED_FILES=true` (explicit `skipped` bypass and never flagged);
`isModerationTargetVisible(targetType, status)` pools the adapter gates. Legacy
undefined-visible helpers (`isLegacyModerationVisible`,
`isLegacyUnmoderatedVisible`, `isPubliclyVisibleModeration`) are retired from
production and tests; do not reintroduce them.

## Files gateway claims and ref-counting

`filesGateway` owns `fileRecords` and `fileClaims`. `fileClaims` rows are
keyed by `(fileId, claimedByType, claimedById)` and represent ref-counted
claims by entities (`eventType`, `catalogResource`, `catalogMaterial`,
`booking`, `userProfile`, `commsMessage`, `payment`). `claimGatewayFileIds`
verifies uploader ownership/moderation eligibility and writes a claim plus
updates the record projection; `releaseGatewayFileClaims`,
`releaseGatewayFileClaimsByStorageIds`, and `releaseFileClaimsForEntity`
delete only the matching claim and reset the record to `pending` when the last
claim is released. `reconcileFileClaims` (called by reconciliation with an
optional liveness callback) deduplicates claims, removes orphaned/flagged/dead
claims, adopts legacy claimed records, and repairs record projections. Storage
access is only through these gateway helpers; feature modules resolve uploads
via the gateway (`getEligibleStorageUrl`) rather than direct storage IDs.

`trackUpload` is now an `authzAction` (two-phase): phase 1
(`beginUploadIntent`) commits/reuses an `uploadIntents` row
(idempotent per `(storageId, uploadedBy)`; indexes `by_storage_uploader` +
`by_status_createdAt`) in its own mutation; the action validates authoritative
storage metadata and durably deletes rejected blobs outside any throwing
transaction (an in-mutation storage delete would roll back with the throw),
resolving the intent `rejected`; phase 2 (`insertTrackedUpload`) inserts the
`fileRecord`, enqueues durable moderation, and resolves the intent `tracked`.
`rejected`/`expired` are terminal. The daily purge expires stale pending
intents and deletes only blobs owned by a stale pending intent with no bound
`fileRecord` (never a blind `_storage` sweep). `filesGateway` owns
`uploadIntents` alongside `fileRecords`/`fileClaims`.

## Configuration, providers, and egress

Environment access is centralized in `convex/lib/config.ts` as typed getters
read at call time (no import-time caching; tests observe env rotation):
`getAuthEnv`, `getOpenAiConfig`, `getResendConfig`, `getPlatformAdminEmails`,
moderation bypass flags, dummy-seeder gate, etc. Required secrets use explicit
require helpers; optional values may be `undefined` and fail closed.

External providers live behind adapters under `convex/lib/providers/`:

- `openai.ts` — moderation client/parser and batching helpers.
- `resend.ts` — Resend email/status/reconciliation adapter.
- `errors.ts` — provider error classification (permanent vs transient).
- `egress.ts` — SSRF-safe outbound URL validation, DNS resolution timeout,
  resolved-IP validation, and injectable fetch policy. Domain callers inject a
  `HostResolver`; Node deployments use `createNodeDnsResolver()`. Callers must
  not bypass the egress policy for arbitrary outbound URLs.

Additive ownership notes (changed fields, same owners): `notify` owns the
`notificationDeliveries` provider-reconciliation aging fields
(`nextProviderReconcileAt`/`providerReconcileMisses`/`providerReconcileDone` +
`by_next_provider_reconcile`; legacy all-undefined rows are due/never-reconciled
and misses/age exhaust polling, so aging is bounded); `webhooks` owns the
endpoint/delivery `revision` fields (delivery-affecting config bumps the
endpoint revision, queued deliveries capture it at enqueue and stale ones are
skipped; legacy undefined is revision 0).

## Read models and DTO boundaries

Read models (publishing discovery, calendar, admin inbox, reporting exports,
webhooks/outbox failure projections) are org-scoped and projected through
strict allowlist DTOs; raw documents, internal costs, storage IDs, moderation
metadata for non-staff, and cross-org data never leak. The honest scan contract
is:

- Client-facing list/read-model scans use bounded `.take(limit + 1)` scans with
  explicit caps, surface `truncated` (and error/unresolved counters where
  applicable) when the result shape supports it, or fail closed with a
  `ConvexError` on overflow when it does not. In particular
  `listOccurrencesBySeries`, `listRegistrationsForOccurrence`,
  `getMyRegistrations`, `listFeedbackForOccurrence`, `listOrgMemberships`, and
  `listMyOrganizations` share `MAX_LIST_SCAN = 1000`, request
  `MAX_LIST_SCAN + 1` rows, and throw a clear `Too many ...` error on overflow
  rather than silently truncating. Paginated endpoints use Convex cursor
  pagination (`paginationOpts`/`continueCursor`) or explicit bounded scan
  windows.
- Production has **zero** unindexed full-table scans and **zero** unbounded
  `.collect()` calls. Every query chain uses a literal indexed
  `.withIndex`/`.withSearchIndex` read terminated by a bounded
  `.take(limit + 1)` plus `assertBoundedRows` from `convex/lib/boundedRows.ts`
  (or `.paginate`/explicit cursor where the contract supports it). Overflow
  throws a fail-closed `ConvexError` rather than silently truncating an
  aggregate, cascade, or DTO.
- The last unindexed global scan (`countEffectivePlatformAdmins` over
  `userProfile`) was removed by adding the additive `userProfile.platformAdmin`
  boolean field + `by_platformAdmin` index, maintained on all profile
  privilege writes/upserts (legacy rows are healed on touch and fail closed
  for last-admin protection until healed). The indexed count is bounded by
  `MAX_PLATFORM_ADMIN_ROWS = 1000`. A paginated, re-runnable internal
  `backfillProfilePlatformAdminFlags` mutation backfills legacy rows
  missing/stale flags (bounded batches, `continueCursor` on truncation).
- Bounded caps are named per service (for example booking child rows 1000,
  reference lookups 2000, occurrence registrations 5000, file claims 500–5000,
  organization/membership scans 1000, provider deliveries 500); tests pin the
  helper overflow behavior and representative bounded paths.
- There are no collect or unindexed allowlists left in the guard.

## Schema discipline and static guardrails

- Schema changes are additive first: add tables/optional fields/indexes, run
  forward migrations/backfills, then remove old fields/tables only after
  cutover verification. Never drop a used index or field during a review pass.
- Every schema index must have a production query call site **on its own
  table** (table-qualified check). Before removing an index, verify no
  production code or tests reference it. Three unused indexes were removed
  in the backend-review follow-up (`catalogResources.by_org_category`,
  `bookings.by_participant`, `bookingMaterials.by_material`); four indexes
  with no production-service use on their table are retained under pinned
  exemptions with documented non-production consumers
  (`auditEvents.by_org` — dev dummyData wipe + test audit helpers;
  `eventSeries.by_org_status` and `stockMovements.by_org` — dev dummyData
  wipe only; `domainEvents.by_aggregate` — test helpers only). The guard
  fails if a pinned exemption gains a production use or its documented
  consumer disappears. Lint exclusions for intentional duplicate indexes
  require a comment explaining the distinct query order/purpose.
- Convex code uses explicit table ids (`db.get("table", id)`,
  `db.patch("table", id, ...)`) and authz wrappers; generated/vendor code is
  never hand-edited.

`test/contextBoundaries.test.ts` parses production Convex TypeScript files with
the TypeScript compiler AST (via `test/contextBoundaryGuardFixtures.ts`) and
enforces:

- The ownership map covers every schema table exactly once.
- Cross-context relative imports from production Convex files resolve only to
  the target context's `service.ts` barrel (no handler shims, `service/<file>`
  submodules, or non-service helpers); the root HTTP router's Resend transport
  import is the single documented exemption.
- All direct `db` table access is inside the owning service path (or
  `lib/audit.ts` for `auditEvents`), with no handler/endpoint direct db access.
  The AST scanner resolves `ctx.db`, destructured `const { db } = ctx`,
  aliases, destructuring assignments, and `db` parameters; non-literal table
  arguments and dynamic db method/property access are rejected in production.
  System storage reads (`ctx.db.system`) are restricted to the `filesGateway`
  service.
- Every production `db.query("table")` chain contains `.withIndex(` or
  `.withSearchIndex(` with a literal index name defined on that queried table
  and no unindexed query chains are permitted; dynamic index arguments are
  rejected; every schema `(table, index)` pair is used on its own table by
  production source (table-qualified dead-index check; 3 removed, 4 pinned
  exemptions above — a same-named index on a different table does not count).
- Production contains no unbounded `.collect()` chains (zero allowlist
  entries): every chain is bounded by `.take(...)`/`.paginate(...)` and
  `assertBoundedRows` guards fail closed on overflow. Query-builder dataflow
  tracking proves `.take()` bounds across aliases/variables; variable-bound
  collects and huge literal/constant takes are **never exemptible**, and the
  few takes whose bound is validated by every caller are pinned by
  file/function/table/argument (a new unproved site fails the guard).
- Production storage access stays inside `convex/filesGateway/service/**`;
  cross-context URL resolution routes through `getEligibleStorageUrl`.
- Production contains no retired legacy moderation visibility helpers.
- Adversarial self-check fixtures cover single-quoted and template-literal
  table accesses, template-substitution/dynamic table variables, dynamic
  method access, destructured/aliased/assigned/parameter db usage, unindexed
  collects, indexed unbounded collects, bounded take chains, dynamic index
  arguments, and table/index mismatches.

The only remaining architecture exemptions are the import/table-access ones
already listed above: the dev-only `convex/admin/dummyData.ts` seeder (table
and dynamic-helper exemption) and the root `convex/http.ts → notify/resend`
transport import. New queries must be indexed and bounded with
`.take(limit + 1)` + `assertBoundedRows` (or cursor pagination).

## Dev-only dummy data exemption

`convex/admin/dummyData.ts` is the sole documented table-access exemption
outside service paths. It is gated fail-closed by `VITE_ENV=development`, a
non-production `CONVEX_DEPLOYMENT`, `ENABLE_DUMMY_SEEDER=true`, and an
owner/platform-admin caller, and it writes audit rows. It is also the only
place allowed to use a dynamic table helper (`deleteDocs` calls
`ctx.db.delete(table, doc._id)`); production files may not use dynamic
table/index expressions. It must never be imported from production paths or
copied as a pattern for feature code.

## How to add a table, service, endpoint, or index safely

1. **Choose the owning context** on the map above; add any new table there and
   update `CONTEXT_TABLES` in `test/contextBoundaries.test.ts` plus this doc.
2. **Add schema fields/indexes additively.** Add an index only together with
   the query that uses it; add optional fields for compatibility.
3. **Implement the domain service** in `convex/<ctx>/service/<file>.ts`
   (business rules, bounds, transactional reads/writes, audits) and export its
   public API from `convex/<ctx>/service.ts`. Cross-domain calls must go
   through the owner barrel or outbox events.
4. **Add the thin endpoint** in `convex/<ctx>/<handler>.ts` using
   `authzQuery`/`authzMutation`/`authzAction` (`publicQuery` only via reviewed
   public allowlist), validators, org/policy checks, and a single service call;
   no direct db access.
5. **Add tests** for service unit/invariants and endpoint authorization/
   validation paths, run `bunx vitest run test/contextBoundaries.test.ts` plus
   affected suites, `bunx tsc --noEmit`, and `bun run check`. If a new client
   endpoint is exported, update the curated auth matrix contract and regenerate
   `test/generatedAuthMatrix.test.ts` with
   `node scripts/generate-auth-matrix.mjs`; keep `docs/testing.md` matrix in
   sync. New env readers must also update the env inventory
   (`test/envInventory.test.ts` pins `convex/lib/config.ts` readers against
   `.env.example`; Vitest `setupFiles` sanitizes inherited env fail-closed).
