# Context Boundaries & Backend Architecture

Canonical map of the backend's bounded contexts. It is enforced statically by
`test/contextBoundaries.test.ts`; see `docs/rules.md` for the project rulebook
and `docs/testing.md` for the test matrix.

## Context ownership map

Each schema table has exactly one owning context. Only that context's service
implementation may read or write the table directly. Other contexts call the
owner's service API or a read-model projection.

| Context          | Owned tables                                                                                                                                             | Service entrypoint                                                                        |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| **identity**     | `organizations`, `memberships`, `invitations`, `userProfile`                                                                                             | `convex/identity/service.ts` + `service/{organizations,memberships,profiles}.ts`          |
| **events**       | `eventTypes`, `eventSeries`, `occurrences`, `registrations`, `eventFeedback`, `eventTypeResources`, `eventTypeMaterials`                                 | `convex/events/service.ts` + `service/*.ts`                                               |
| **catalog**      | `catalogResources`, `catalogMaterials`, `stockMovements`, `priceBooks`, `priceItems`                                                                     | `convex/catalog/service.ts` + `service/*.ts`                                              |
| **filesGateway** | `fileRecords`, `fileClaims`, `uploadIntents`                                                                                                             | `convex/filesGateway/service.ts` + `service/{files,claims,admin}.ts`                      |
| **bookings**     | `bookings`, `bookingLines`, `bookingMaterials`, `payments`                                                                                               | `convex/bookings/service.ts` + `service/*.ts`                                             |
| **comms**        | `commsConversations`, `commsMembers`, `commsThreads`, `commsMessages`, `commsReads`                                                                      | `convex/comms/service.ts` + `service/*.ts`                                                |
| **notify**       | `notificationTemplates`, `notificationSettings`, `notifications`, `notificationDeliveries`, `reminders`, `commsAnnouncements`, `notificationPreferences` | `convex/notify/service.ts` + `service/*.ts`                                               |
| **webhooks**     | `webhookEndpoints`, `webhookDeliveries`                                                                                                                  | `convex/webhooks/service.ts` + `service/*.ts`                                             |
| **content**      | `moderationTasks`                                                                                                                                        | `convex/content/service.ts` + `service/{moderation,moderationQueue,moderationTargets}.ts` |
| **lib** (shared) | `auditEvents`                                                                                                                                            | `convex/lib/audit.ts` (`writeAudit` only)                                                 |

Chat presence is delegated to the `@convex-dev/presence` component under
`components.presence` (see `comms/service/presence.ts`), so it owns no app
table. There are no other domain contexts, no domain-event table, and no
background repair worker.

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
`comms`, `notify`, `webhooks`, `content`, `bookings`) must resolve to that
context's `service` barrel (`convex/<ctx>/service.ts`). The sole pinned
exemption is the root HTTP router `convex/http.ts` importing
`./notify/resend`.

### Service barrels and read models

Each transactional context exposes one public barrel at
`convex/<context>/service.ts` re-exporting its implementation modules under
`convex/<context>/service/`:

- `identity`, `events`, `catalog`, `bookings`, `filesGateway`, `comms`,
  `notify`, `webhooks`, `content`.

Read-model / projection contexts compose these provider services and perform no
direct table access of their own:

- `publishing/service/discovery.ts` — public discovery projections.
- `calendar/service/booking.ts` — calendar frame/items read model.
- `admin/service/inbox.ts` — bounded staff inbox aggregate.
- `reporting/service/exports.ts` — analytics aggregates and allowlisted CSV
  exports.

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

Auth core: `Actor` (user identity, profile, membership, effective org role,
organization, derived `platformAdmin`), `loadActor`, and policy helpers in
`convex/lib/authz.ts`; pure evaluation in `shared/policy.ts`. Endpoint surface
coverage is enforced by `bun run verify:endpoints`
(`scripts/verify-endpoints.mjs`), which uses the TypeScript checker to compare
every client-callable `FunctionReference` leaf in `convex/_generated/api.d.ts`
against `test/authMatrixContract.ts`; `test/authMatrix.test.ts` exercises
runtime authorization tiers and actor states.

## Zone sources (intentional split)

Two zone sources exist and the split is deliberate, not drift. Each concern
uses exactly one source consistently:

| Concern                                                                                                        | Zone source                                      | Rationale                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Recurrence expansion, availability windows, weekday (`byWeekday`/`availableDays`) evaluation for an event type | **eventType zone** (`eventTypes.timeZone`)       | These are properties of the event series itself: a weekly 09:00 event stays 09:00 wall-clock in its own zone across DST, wherever the org is administered from. |
| Quiet-hours deferral (`applyQuietHoursZoned` in notify enqueue/delivery)                                       | **organization zone** (`organizations.timeZone`) | Quiet hours are an org-wide operational policy anchored to the org's local day, not to any single event's zone.                                                 |
| "Today" day boundaries (admin inbox today schedule, workshop upcoming/past classification)                     | **organization zone**                            | "Today" for staff operations is the org's calendar day; overlapping rows are classified against that org day.                                                   |

Enforcement/defaults:

- `createEventType` (events service): an explicitly supplied `timeZone` is
  preserved as-is. When `timeZone` is omitted/empty, the service defaults it
  from the organization's `timeZone` via the identity service, then validates
  the final zone with `Intl`.
- Within each computation above, recurrence math never blends zones,
  quiet-hours math never uses the event-type zone for an org policy, and
  today-boundary math never uses per-event zones.

## Cross-domain integration

- **Synchronous reads/writes:** call the owner context's exported service API.
  If an operation is missing, add a narrowly scoped, bounded, org-checked
  helper to the owner's service barrel and its contract tests rather than
  reaching into tables.
- **Asynchronous side effects:** owner mutations schedule internal effect
  mutations transactionally via `ctx.scheduler.runAfter(0, ...)` (for example
  `bookings/effects.ts` and `events/effects.ts`), using deterministic
  idempotency keys and content moderation deferral/retry. Moderation and
  webhook delivery use `@convex-dev/workpool` instances
  (`moderationWorkpool`, `webhookWorkpool`) with transactional `onComplete`
  handlers. There is no shared domain-event table or background repair VM.
- **Notifications/reminders:** scheduled through `convex/notify` with native
  `ctx.scheduler.runAt` and cancellation; aggregate cancellations self-continue
  in bounded batches via `ctx.scheduler.runAfter(0, ...)`.
- **File storage:** only through the files gateway (`claimGatewayFileIds`,
  claim/release helpers, resolver helpers). Handlers never construct raw
  storage URLs or bypass ownership/moderation checks. Production storage
  access (`ctx.storage`) stays inside `convex/filesGateway/service/**`
  (enforced by the AST storage guard); other contexts resolve URLs through
  gateway helpers instead of touching `ctx.storage` directly.

## Moderation target registry and single visibility gate

`moderationTasks` is owned by content. `moderationTargets.ts` defines a direct
target-service switch for all six targets: `eventType`, `catalogResource`,
`catalogMaterial`, `booking`, `commsMessage`, `fileRecord`. Target table
reads/writes go through the owning domain service APIs; content never touches
target tables directly.

`enqueueTargetModeration` validates bounds, supersedes pending/failed tasks,
marks the target with `moderationStatus`/`moderationCategory`/`moderationTaskId`,
and inserts a pending task (or marks clean under the explicit
`ALLOW_UNMODERATED_TEXT=true` bypass, waking booking effects where needed).
`moderationWorkpool` executes provider calls with retry/backoff and invokes
`onModerationComplete` transactionally to apply terminal outcomes; file tasks
use the dedicated `filesGateway` magic-byte/MIME/image pipeline. Text tasks
missing an organization or a valid target id fail closed before any provider
call. Staff retry revives or recreates a task and returns one uniform
not-found error for missing or foreign targets; terminal tasks are purged after
retention by a bounded daily cron. Missing provider keys fail closed.

Visibility is a **single strict gate**:
`isModerationVisible(status)` is true only for `"clean"` (`pending`, `flagged`,
`failed`, `skipped`, unknown, and legacy `undefined` stay hidden). File policy
uses `isFileModerationVisible(status, { allowSkipped: true })` only when
`ALLOW_UNMODERATED_FILES=true` (explicit `skipped` bypass and never flagged).
Retired legacy visibility helpers must not be reintroduced.

## Files gateway claims and ref-counting

`filesGateway` owns `fileRecords`, `fileClaims`, and `uploadIntents`.
`fileClaims` is the sole claim source of truth: rows are keyed by
`(fileId, claimedByType, claimedById)` and represent ref-counted claims by
entities (`eventType`, `catalogResource`, `catalogMaterial`, `booking`,
`userProfile`, `commsMessage`, `payment`). `claimGatewayFileIds` /
`claimGatewayFiles` verify org match, uploader/allowed-uploader ownership
(untagged pre-claim uploads require the actual acting uploader, not a delegated
allowed-uploader or platform admin, preventing cross-org adoption), and
moderation eligibility; missing/foreign/unauthorized attempts share one opaque
client-visible error while authorized uploaders still see moderation state
errors. Release helpers delete only matching claim rows and reset the record to
`pending` when the last claim is released. There is no legacy projection
repair pass.

Storage access is only through gateway helpers; feature modules resolve uploads
via gateway helpers rather than direct storage IDs.
`resolveFileRef`/`resolveFileRefForStorageId` fail closed across every bounded
`by_storage` sibling (any flagged sibling or >200 siblings returns `null`; any
ineligible sibling yields `url: null`; expected-org mismatches fail closed).
`getFileStatuses` dedupes IDs, caps at 500 unique IDs, and aligns `eligible`
with whole-blob resolvability.

`trackUpload` is an `authzAction` (two-phase): phase 1 (`beginUploadIntent`)
commits/reuses an `uploadIntents` row in its own mutation; the action validates
authoritative storage metadata and durably deletes rejected blobs outside any
throwing transaction, resolving the intent `rejected`; phase 2
(`insertTrackedUpload`) inserts the `fileRecord`, enqueues a moderation task,
and resolves the intent `tracked`. The daily purge expires stale pending
intents and deletes only blobs owned by a stale pending intent with no bound
`fileRecord`.

## Configuration, providers, and outbound webhooks

Runtime environment variables are declared in `convex/convex.config.ts` via
`defineApp({ env })` and read through typed `env` from
`convex/_generated/server`; `convex/lib/config.ts` contains only Better Auth
OAuth origin validation over that typed env. `.env.example` documents every
deployed key and `test/envInventory.test.ts` pins `convex/convex.config.ts`
declarations against `.env.example` and verifies every documented key has a
real reader.

External provider adapters live under `convex/lib/providers/`:

- `openai.ts` — moderation client/parser and batching helpers.
- `errors.ts` — provider error classification (permanent vs transient) and
  sanitization (`sanitizeProviderErrorMessage`).

Resend client construction lives in `convex/notify/resend.ts` using typed env
per call.

Outbound webhook SSRF protection uses a two-layer model: primary network-level
egress controls (Docker/host firewall or egress proxy on self-hosted Convex)
block loopback, RFC1918, link-local, metadata, and non-public IP connections
including DNS rebinding; app-level defense-in-depth re-validates every webhook
URL via `validateWebhookUrl` (`shared/webhook.ts`), enforces
`redirect: "manual"` (3xx fails permanently), bounds requests with native
timeouts, and sanitizes thrown transport errors (including endpoint secret
redaction).

## Read models and DTO boundaries

Read models (publishing discovery, calendar, admin inbox, reporting exports,
webhook delivery projections) are org-scoped and projected through strict
allowlist DTOs; raw documents, internal costs, storage IDs, moderation metadata
for non-staff, and cross-org data never leak. The honest scan contract is:

- Client-facing list and read-model endpoints use Convex cursor pagination
  (`database/pagination.mdx`) or bounded keyset pagination with `+1` look-ahead
  truncation envelopes (`{ items, truncated, hasMore, nextCursor }`) rather
  than crashing when data grows past a display cap. Array-returning identity
  endpoints such as `listMyOrganizations` preserve their array shape by failing
  closed when a truncated/dangling scan could hide live rows.
- Production has **zero** unindexed full-table scans and **zero** unbounded
  `.collect()` calls. Every query chain uses a literal indexed
  `.withIndex`/`.withSearchIndex` read or documented bounded indexed iteration,
  and internal mutations/aggregates where silent truncation would corrupt a
  ledger write or cascade fail closed via `convex/lib/boundedRows.ts`.
- The indexed `userProfile.platformAdmin` field + `by_platformAdmin` index back
  bounded admin counting (`MAX_PLATFORM_ADMIN_ROWS = 1000`); a re-runnable
  migration in `convex/migrations.ts` (`backfillProfilePlatformAdminFlags`)
  heals legacy rows.
- Bounded caps are named per service (for example booking child rows 1000,
  reference lookups 2000, occurrence registrations 5000, file claims
  500–5000, organization/membership scans 1000).
- There are no collect or unindexed allowlists left in the guard.

## Schema discipline and static guardrails

- Schema changes are additive first: add tables/optional fields/indexes, run
  forward migrations/backfills via `@convex-dev/migrations`
  (`convex/migrations.ts`), then remove old fields/tables after cutover
  verification. Never drop a used index or field during a review pass.
- Every schema index must have a production query call site **on its own
  table** (table-qualified check). Three indexes with no production-service use
  on their table are retained under pinned non-production exemptions
  (`auditEvents.by_org` — dev dummyData wipe + test audit helpers;
  `eventSeries.by_org_status` and `stockMovements.by_org` — dev dummyData wipe
  only). The guard fails if a pinned exemption gains a production use or its
  documented consumer disappears. Lint exclusions for intentional duplicate
  indexes require a comment explaining the distinct query order/purpose.
- Convex code uses explicit table ids (`db.get("table", id)`,
  `db.patch("table", id, ...)`) and authz wrappers; generated/vendor code is
  never hand-edited.

`test/contextBoundaries.test.ts` parses production Convex TypeScript files with
the TypeScript compiler AST and enforces:

- The ownership map covers every schema table exactly once.
- Cross-context relative imports from production Convex files resolve only to
  the target context's `service.ts` barrel; the root HTTP router's Resend
  transport import is the single documented exemption.
- All direct `db` table access is inside the owning service path (or
  `lib/audit.ts` for `auditEvents`), with no handler/endpoint direct db access.
  The AST scanner resolves `ctx.db`, destructured/aliased `db` bindings, and
  `db` parameters; non-literal table arguments and dynamic db access are
  rejected. System storage reads (`ctx.db.system`) are restricted to the
  `filesGateway` service.
- `convex-helpers/server/relationships` calls (`getAll`, `getAllOrThrow`,
  `getOneFrom`, `getOneFromOrThrow`, `getManyFrom`) are treated as table reads
  subject to the same ownership rules; `getManyFrom` is banned in production
  because it performs an unbounded `.collect()`.
- Every production `db.query("table")` chain contains `.withIndex(` or
  `.withSearchIndex(` with a literal index name defined on that queried table;
  every schema `(table, index)` pair is used on its own table by production
  source (table-qualified dead-index check; 3 pinned exemptions above).
- Production contains no unbounded `.collect()` chains and no unindexed
  iteration; query-builder dataflow tracking proves `.take()` bounds across
  aliases/variables.
- Production storage access stays inside `convex/filesGateway/service/**`;
  cross-context URL resolution routes through gateway helpers.
- Production contains no retired legacy moderation visibility helpers.
- Adversarial self-check fixtures cover unindexed collects, indexed unbounded
  collects, huge takes, dynamic index arguments, table/index mismatches,
  relationship-helper ownership violations, and `getManyFrom` usage.

The only remaining architecture exemptions are the import/table-access ones
already listed above: the dev-only `convex/admin/dummyData.ts` seeder (table
and dynamic-helper exemption) and the root `convex/http.ts → notify/resend`
transport import.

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
   public API from `convex/<ctx>/service.ts`. Cross-domain calls go through the
   owner barrel.
4. **Add the thin endpoint** in `convex/<ctx>/<handler>.ts` using
   `authzQuery`/`authzMutation`/`authzAction` (`publicQuery` only via reviewed
   public allowlist), validators, org/policy checks, and a single service call;
   no direct db access.
5. **Add tests** for service unit/invariants and endpoint authorization/
   validation paths, run `bunx vitest run test/contextBoundaries.test.ts` plus
   affected suites, `bunx tsc --noEmit`, and `bun run check`. If a new client
   endpoint is exported, add it to `test/authMatrixContract.ts` and run
   `bun run verify:endpoints`; keep `docs/testing.md` aligned when adding new
   test categories. New env vars must be added to `convex/convex.config.ts`,
   `.env.example`, and `test/envInventory.test.ts` expectations.
