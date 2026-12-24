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
| **filesGateway** | `fileRecords`, `fileClaims`                                                                                                                              | `convex/filesGateway/service.ts` + `service/{files,claims,admin}.ts`                      |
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
and runtime matrix coverage in `test/authMatrix.test.ts`.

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
  storage URLs or bypass ownership/moderation checks.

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
via the gateway rather than direct storage IDs.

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
- Remaining indexed `.collect()` chains are not unbounded global table scans:
  they are individually allowlisted in `UNBOUNDED_COLLECT_ALLOWLIST` in
  `test/contextBoundaries.test.ts` with rationale and call counts. They cover
  indexed parent-keyed child reads, exact relationship-scoped lookups,
  transactional aggregates/cascades, and authz/bootstrap scans (e.g. default
  organization resolution, platform-admin count). Any new `.collect()` chain
  must be converted to bounded `.take(...)`/pagination or explicitly added to
  that allowlist with a documented architecture rationale; new unbounded
  `.collect()` calls fail the static guard.
- No unindexed full-table scans exist in production except the single pinned
  `countEffectivePlatformAdmins` scan of `userProfile` (cross-org bootstrap/
  admin-count); every other production query chain uses a literal indexed
  `.withIndex`/`.withSearchIndex` call.

## Schema discipline and static guardrails

- Schema changes are additive first: add tables/optional fields/indexes, run
  forward migrations/backfills, then remove old fields/tables only after
  cutover verification. Never drop a used index or field during a review pass.
- Every schema index must have a production query call site. Before removing
  an index, verify no production code or tests reference it (for example the
  retired unused indexes `invitations.by_email`, `auditEvents.by_actor`,
  `domainEvents.by_event_type`, `bookings.by_org_event_type`, and
  `fileRecords.by_owner`). Lint exclusions for intentional duplicate indexes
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
  `.withSearchIndex(` with a literal index name defined on that queried table;
  dynamic index arguments are rejected; every schema index name is referenced
  by production source (no dead indexes); no `.collect()` runs on an unindexed
  query outside the pinned allowlist.
- Every production `.collect()` query chain is either bounded (a `.take(`/
  `.paginate(` earlier in the chain) or pinned in `UNBOUNDED_COLLECT_ALLOWLIST`
  by `file#enclosingFunction#table` with an expected call count and concise
  rationale. The guard fails on any new unbounded `.collect()` call and on
  stale or changed allowlist entries; client-facing list conversions stay out
  of that allowlist and use bounded `.take(MAX_LIST_SCAN + 1)` reads.
- Production contains no retired legacy moderation visibility helpers.
- Adversarial self-check fixtures cover single-quoted and template-literal
  table accesses, template-substitution/dynamic table variables, dynamic
  method access, destructured/aliased/assigned/parameter db usage, unindexed
  collects, indexed unbounded collects, bounded take chains, dynamic index
  arguments, and table/index mismatches.

The guard pins two pre-existing technical exception classes explicitly so new
violations fail:

1. `countEffectivePlatformAdmins` scans all `userProfile` rows (intentional
   cross-org bootstrap/admin-count scan; the sole unindexed full-table scan).
2. Indexed `.collect()` chains in `UNBOUNDED_COLLECT_ALLOWLIST` (parent-keyed
   child reads, exact relationship lookups, transactional aggregate/cascade
   scans, and authz/bootstrap membership reads), each with rationale and call
   count. Client-facing lists and new read paths should prefer bounded
   `.take(...)`, cursor pagination, or explicit fail-closed caps and must not
   add entries without a documented architecture rationale.

`reconcileFileClaims` was previously allowlisted for scanning all `fileClaims`;
it now uses indexed bounded scans and is no longer exempt. The converted
client-facing list functions above no longer appear in the collect allowlist.

Remove an allowlist entry only alongside the corresponding fix or a documented
architecture decision.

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
   sync.
