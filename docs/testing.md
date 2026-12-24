# Backend Subsystem Test Matrix

Regression safety map for the rebuilt Convex backend + pure `shared/` kernel.
Every backend subsystem has dedicated regression suites covering authorization
matrices, validation/error paths, state-machine/terminal guards, idempotency,
cap/bound behavior, DTO privacy, scheduler/worker failure paths, and the
Round-1/Round-2 review findings.

## Commands

```sh
bun run test:once                # full integration + shared suite (Vitest)
bun run verify:kernel            # all shared/*.test.ts (unit/property/exhaustive)
bun run verify:auth-matrix       # generated auth-matrix contract/test freshness
bun run generate:auth-matrix     # regenerate test/generatedAuthMatrix.test.ts
bun run test:coverage            # @vitest/coverage-v8 text report
bun run verify:conformance       # proof/spec/doc/code-link audit (14 pass/0 fail/1 warn)
bun run verify:conformance:heavy # refresh verification/results.json with heavy runs
bun run verify:conformance:selftest  # tool's own axioms (52/52)
bun run verify:z3                # SMT proofs T1-T5
bun run verify:quint             # TLC protocol model checks (7 specs)
bun run verify:hygiene           # forbidden proof escape hatches
bun run check                    # Biome + ESLint
bun run typecheck                # tsc --noEmit (strict + noUncheckedIndexedAccess)
```

Latest snapshot (2026-12-25, `backend-review`): **112 test files / 1261 tests
pass**; `verify:kernel` **23 files / 324 tests**; auth matrix generated contract
**156 endpoints across 37 modules (6 `publicQuery`; 64 runtime representatives)**;
conformance static audit **14 pass / 0 fail / 1 warn** (accepted
internal-endpoint indirect coverage; empty allowlist), selftest **52/52**;
conformance tool repo **124 unit tests** + packaging demo (external tool repo
unchanged; vendored tarball `@fablab/verify-conformance` v0.1.1 wired into CI
via `.github/workflows/verify.yml`).

Coverage (2026-12-25, `bunx vitest run --coverage --coverage.reporter=text
--coverage.include='convex/**/*.ts' --coverage.include='shared/**/*.ts'`
with `--testTimeout=30000` because the static AST guard suites exceed Vitest's
default 5s timeout under v8 instrumentation; the run passed 112 files / 1261
tests):

| Scope                 | Statements | Branches | Functions |  Lines |
| --------------------- | ---------: | -------: | --------: | -----: |
| `convex/` + `shared/` |     94.26% |   89.47% |    98.59% | 95.46% |
| `convex/`             |     95.57% |   97.82% |      100% | 96.36% |
| `shared/`             |     98.68% |   97.48% |    99.61% | 99.36% |

## Subsystem → production modules → regression suites

| Subsystem                                       | Production modules                                                                                                                                                                                                                                             | Primary test files                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Identity, Auth, Tenancy, Policy**             | `convex/auth.ts`, `convex/lib/{authz,config,displayRole,profileHelpers,audit}.ts`, `convex/identity/*` + `convex/identity/service.ts` + `service/*`, `shared/policy.ts`, `scripts/generate-auth-matrix.mjs`                                                    | `test/identity.test.ts`, `test/identity-review.test.ts`, `test/phase7IdentityFiles.test.ts`, `test/authMatrix.test.ts`, `test/authMatrixContract.ts`, `test/generatedAuthMatrix.test.ts`, `test/authzCore.test.ts`, `test/identityBoundaryRouting.test.ts`, `test/identityServiceApi.test.ts`, `test/foundationAuthSchemaReview.test.ts`, `test/subsystem-identity-auth-calendar.test.ts`, `shared/policy.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **Calendar read model**                         | `convex/calendar/booking.ts`, `convex/calendar/service/booking.ts`                                                                                                                                                                                             | `test/phase7Calendar.test.ts`, `test/calendarBoundaryRouting.test.ts`, `test/readModelTruncation.test.ts`, `test/subsystem-identity-auth-calendar.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **Bookings, Payments, Lifecycle, Outbox**       | `convex/bookings/*` + `convex/bookings/service.ts` + `service/*`, `convex/outbox/{service.ts,service/*}`, `convex/reconciliation.ts` + `service.ts`, `shared/availability.ts`                                                                                  | `test/bookings.test.ts`, `test/bookings-review.test.ts`, `test/phase7Bookings.test.ts`, `test/phase7Payments.test.ts`, `test/bookingBoundaryCore.test.ts`, `test/bookingBoundaryPay.test.ts`, `test/bookingBoundaryRead.test.ts`, `test/bookingPaginationSeek.test.ts`, `test/outboxLanes.test.ts`, `test/reconciliation.test.ts`, `test/statefulBookingStockSeats.test.ts`, `test/subsystem-bookings.test.ts`, `shared/availabilityRegression.test.ts`, `test/conformance.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Events, Registrations, Feedback, Workshops**  | `convex/events/*` + `convex/events/service.ts` + `service/*`, `convex/content/service/moderationTargets.ts` (event-type text extractor)                                                                                                                        | `test/phase5.test.ts`, `test/phase7Events.test.ts`, `test/events-review.test.ts`, `test/eventsBoundaryRouting.test.ts`, `test/eventsServiceApi.test.ts`, `test/readModelTruncation.test.ts`, `test/subsystem-events-time.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| **Time / Forms / Workflow kernel**              | `shared/forms.ts`, `shared/schedule.ts`, `shared/zonedTime.ts`, `shared/workflowEngine.ts`, `shared/presets/fablab/workflow.ts`                                                                                                                                | `shared/formTimeReview.test.ts`, `shared/schedule.test.ts`, `shared/zonedTime.test.ts`, `shared/eventKernel.test.ts`, `shared/engines.test.ts`, `shared/timeWorkflowRegression.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **Catalog, Inventory, Pricing, Stock**          | `convex/catalog/*` + `convex/catalog/service.ts` + `service/*`, `shared/money.ts`, `shared/pricingEngine.ts`, `shared/presets/fablab/pricing.ts`, `shared/ledger.ts`, `shared/platformConfig.ts`                                                               | `test/phase2.test.ts`, `test/phase7DiscoveryCatalog.test.ts`, `test/catalog-review.test.ts`, `test/catalogBoundaryRouting.test.ts`, `test/catalogServiceApi.test.ts`, `test/subsystem-catalog-kernel.test.ts`, `shared/money.test.ts`, `shared/kernel.test.ts`, `shared/engines.test.ts`, `shared/verification.test.ts`, `shared/platformConfig.test.ts`, `shared/catalogKernelRegression.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **Files Gateway, Moderation, Admin**            | `convex/filesGateway/*` + `convex/filesGateway/service.ts` + `service/*`, `convex/content/*` + `convex/content/service.ts` + `service/*`, `convex/admin/*` + `service/*`, `convex/lib/moderationState.ts`, `shared/media.ts`                                   | `test/adminFiles.test.ts`, `test/adminInbox.test.ts`, `test/adminInboxBoundaryRouting.test.ts`, `test/dummyDataSafety.test.ts`, `test/files-review.test.ts`, `test/filesBoundaryRouting.test.ts`, `test/fileClaimsRefcount.test.ts`, `test/fileRetryDurable.test.ts`, `test/phase7IdentityFiles.test.ts`, `test/phase7ModerationQueue.test.ts`, `test/phase7StorageIds.test.ts`, `test/moderationUnification.test.ts`, `test/moderationDurableIntegration.test.ts`, `test/moderationTargetsBoundary.test.ts`, `test/moderationReviewFixes.test.ts`, `test/moderationAdapterContract.test.ts`, `test/moderationGateRoleConsistency.test.ts`, `test/statefulModerationLease.test.ts`, `test/reviewFixesChatInboxClaims.test.ts`, `test/foundationConfigModerationAdapters.test.ts`, `test/readModelTruncation.test.ts`, `test/subsystem-files-moderation.test.ts`, `shared/media.test.ts`, `shared/mediaRegression.test.ts` |
| **Comms, Notify, Webhooks, HTTP, Crons**        | `convex/comms/*` + `service.ts` + `service/*`, `convex/notify/*` + `service.ts` + `service/*`, `convex/webhooks/*` + `service.ts` + `service/*`, `convex/lib/providers/*`, `convex/http.ts`, `convex/crons.ts`, `shared/webhook.ts`, `shared/notifications.ts` | `test/phase4.test.ts`, `test/phase6.test.ts`, `test/phase7Chat.test.ts`, `test/phase7Notify.test.ts`, `test/phase7ResendWebhook.test.ts`, `test/comms-review.test.ts`, `test/commsBoundaryRouting.test.ts`, `test/commsServiceApi.test.ts`, `test/notifyBoundaryRouting.test.ts`, `test/notifyServiceApi.test.ts`, `test/notifyProviderReconciliation.test.ts`, `test/notifyReviewFixes.test.ts`, `test/webhooksBoundaryRouting.test.ts`, `test/webhooksServiceApi.test.ts`, `test/webhooksDeliveryContract.test.ts`, `test/webhookEndpointCleanupBounds.test.ts`, `test/egressResolverGating.test.ts`, `test/foundationConfigModerationAdapters.test.ts`, `test/subsystem-comms-notify-webhooks.test.ts`, `shared/webhook.test.ts`, `shared/commsKernelRegression.test.ts`                                                                                                                                               |
| **Publishing, Discovery, Reporting, Utilities** | `convex/publishing/{discovery.ts,service/discovery.ts}`, `convex/reporting/{exports.ts,service/exports.ts}`, `shared/{ical,csv,checkin,feedback,paymentProvider}.ts`                                                                                           | `test/phase5.test.ts`, `test/phase7DiscoveryCatalog.test.ts`, `test/catalog-review.test.ts`, `test/discoveryBoundaryRouting.test.ts`, `test/discoveryProviderFidelity.test.ts`, `test/reportingBoundaryRouting.test.ts`, `test/readModelTruncation.test.ts`, `test/subsystem-publishing-reporting.test.ts`, `shared/{ical,csv,checkin,feedback,paymentProvider,utilitiesRegression}.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **Architecture & cross-cutting guards**         | all `convex/<ctx>/service.ts` + `service/**` paths, `convex/lib/{config,moderationState,displayRole}.ts`, `convex/lib/providers/*`, `docs/contexts.md`                                                                                                         | `test/contextBoundaries.test.ts`, `test/contextBoundaryGuardFixtures.ts`, `test/collectDiscipline.test.ts`, `test/serviceContractReview.test.ts`, `test/testEnvSanitization.test.ts`, `test/dtoAllowlistBoundary.test.ts`, `test/statefulBookingStockSeats.test.ts`, `test/statefulModerationLease.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **Conformance tooling**                         | separate repo `Depyter/fablab-verify-conformance` (`@fablab/verify-conformance`); FabLab consumer config/shim in `verify-conformance.config.mjs`, `tools/verify-conformance.mjs`                                                                               | Tool repo `test/*.test.js` (124 Bun tests) + `scripts/demo.mjs` (14-axiom consumer + packaging proofs); FabLab `test/conformance.test.ts` + `verify:conformance:selftest` (52 axioms); `verify:conformance` static audit 14 pass / 0 fail / 1 accepted warn, wired in `.github/workflows/verify.yml`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

Coverage numbers are tracked overall in the table above; per-subsystem test
ownership is the authoritative purpose of this matrix (pre-hardening per-row
coverage snapshots were retired here to avoid claiming stale freshness).

## What every subsystem suite pins

- **Authorization matrix:** generated contract covers every client-callable
  endpoint/module (tier, platform-admin behavior, notes; freshness-checked by
  `verify:auth-matrix`); runtime matrix and suites cover anonymous, suspended,
  expired-ban logical lift, non-member, other-org, member/staff/admin/owner,
  platform-admin org member vs non-member, and org-scope checks on exposed
  endpoints (64 runtime representatives across modules, not every endpoint).
- **Validation & boundaries:** bad/NaN/unsafe integers, exact limits and
  limit+1, empty/missing fields, control characters, prototype/Unicode edge
  cases, terminal/archived states, read-model caps/truncation and fail-closed
  overflow (calendar range ≤366 days/line caps, analytics/export caps).
- **State machines & invariants:** booking lifecycle transitions/guards,
  payment status matrix + caps, stock ledger non-negativity + replay,
  occurrence capacity/seat/waitlist rules, moderation target adapter contract
  with durable leases/supersede/retention/failed/skipped states and strict
  clean-only visibility, outbox per-aggregate sequence + state/effect lanes,
  fair lane quotas, live-state checks, dead-letter/requeue, notification
  quiet-hours/backoff/cancel and provider-status reconciliation monotonicity,
  webhook leases/signatures/redacted-IP/DoH egress gating, ref-counted
  fileClaims release/reconcile, and daily reconciliation of caches from
  ledgers.
- **Idempotency & concurrency-shaped behavior:** client request ids,
  reference replay, duplicate claims, stale-event/lease rejection, double
  submit/refund/settle attempts, reconciliation idempotence, cursor
  continuation/disjoint pagination.
- **Privacy & DTOs:** no raw storage IDs, emails (unless staff-scoped), cost
  fields on member DTOs, moderation-hidden content, payment internals, outbox
  payload/snapshot, raw documents, or cross-org leakage; strict allowlist DTOs
  on bookings/registrations/lists/admin inbox/read models; public
  discovery/availability privacy.
- **Architecture ground rules:** `test/contextBoundaries.test.ts` enforces
  table ownership, handler no-db, service-barrel-only cross-context imports
  (pinned `http.ts → notify/resend` exemption + dev-only dummyData exemption),
  indexed queries, no dead indexes, strict moderation visibility helper,
  zero unindexed scans and zero unbounded `.collect()` chains; all service
  reads use bounded `.take(limit + 1)` + `assertBoundedRows` fail-closed caps
  (pinned by `collectDiscipline` and `boundedQueries*` suites).
- **Providers/config/egress:** typed call-time config getters and adapter
  contracts for OpenAI moderation parsing/validation/errors/cardinality,
  Resend send/status normalization/classification/timeouts, DNS-over-HTTPS
  fallback, resolved-IP validation, and fail-closed resolver gating (tests
  inject resolvers explicitly; production never env-detects test mode).
- **Side effects & audits:** audit rows on privileged mutations, outbox
  fan-out, claim release on replacement/delete, reconciliation audits
  (per-org + truncated scans), arc/rollback on failures.
- **Prior-review regression anchors:** every Round-1/Round-2 finding,
  backend-review boundary/moderation/outbox/reconciliation finding, and
  review-meta fix has a named regression test (money rounding/overflow,
  variant units, reschedule capacity, intent settlement squat, SVG/UTF-8
  moderation bypass, Better Auth admin removal/allowlist bootstrap, calendar
  `org.create` tier, claim leaks, SSRF ranges, cancellation caps, archived-org
  suppression, chat fail-closed moderation, workflow terminal rules, durable
  retry/lease races, legacy undefined moderation fail-closed, etc.).

## Test conventions

- Default test env is **fail-closed** (`test/helper.ts` calls
  `sanitizeInheritedTestEnvironment()` from `test/testEnv.ts` at startup,
  stripping inherited `OPENAI_API_KEY`, `ALLOW_UNMODERATED_TEXT`,
  `ALLOW_UNMODERATED_FILES`, `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET`,
  `RESEND_TEST_MODE`, `DISABLE_SCHEDULED_EMAILS`, `VITE_ENV`,
  `PLATFORM_ADMIN_EMAILS`, `ENABLE_DUMMY_SEEDER`, `CONVEX_DEPLOYMENT`,
  `BETTER_AUTH_SECRET`, `CURRENT_SITE_URL`, `GOOGLE_CLIENT_ID`, and
  `GOOGLE_CLIENT_SECRET`). Benign suites opt into text-moderation bypass
  explicitly via `enableUnmoderatedTextForTests()`; Resend test mode via
  `enableResendTestModeForTests()`; scoped overrides via `withEnv()` (which
  never restores developer-inherited secrets/flags). Moderation-specific tests
  keep fail-closed or use explicit fixtures; `test/testEnvSanitization.test.ts`
  pins the sanitization contract.
- Webhook egress tests never depend on real DNS or NODE_ENV/VITEST detection:
  `test/helper.ts` installs an explicit deterministic resolver
  (`installDeterministicWebhookEgressForTests`) and suites override/inject
  resolvers to prove fail-closed validation.
- Seeds/helpers: `setupUsers()` seeds real Better Auth users for the three
  fixture profiles; invitation tests need verified Better Auth users
  (`createBetterAuthUser`).
- No `.skip`/`.todo`/`.only`; relative timestamps (`Date.now()`) instead of
  hard-coded calendar dates; finish scheduled functions deterministically;
  fake timers/injected clocks for worker lease/backoff tests. Stateful
  fast-check models live in `test/statefulBookingStockSeats.test.ts` and
  `test/statefulModerationLease.test.ts`.
- Adding tests that reference `applyBasisPoints`/`taxExclusiveCents` requires
  adding the file to the A2u mutant edits in `verify-conformance.config.mjs`;
  adding test files/tests requires refreshing `verification/results.json` +
  the evidence counts in `docs/rebuild-progress.md` with
  `bun run verify:conformance:heavy` (enforced by `verify:conformance`).
  Keep docs counts aligned: `test:once` **112 files / 1261 tests**,
  `verify:kernel` **23 files / 324 tests**, conformance static **14 pass / 0
  fail / 1 warn**, selftest **52/52**.
- Adding a client-callable endpoint requires updating
  `test/authMatrixContract.ts` and running `bun run generate:auth-matrix`
  (`bun run verify:auth-matrix` checks freshness). Adding a table/service
  requires updating `docs/contexts.md` + the ownership map and passing
  `test/contextBoundaries.test.ts`; new unindexed queries or unbounded
  `.collect()` calls fail the guard (use indexed `.take(limit + 1)` +
  `assertBoundedRows` or cursor pagination). Conformance
  is a separate vendored package (`@fablab/verify-conformance` tarball
  v0.1.1; config `verify-conformance.config.mjs`, shim
  `tools/verify-conformance.mjs`) wired into `.github/workflows/verify.yml`.
- `verify:kernel` runs `vitest run shared`, so new shared regression files are
  picked up automatically; `test:once` runs all `test/` + `shared/` test files.
  Coverage run note: the static AST guards can exceed Vitest's default 5s
  timeout under v8 coverage instrumentation; pass `--testTimeout=30000` when
  reproducing the coverage table if needed (normal `test:once` is unaffected).
