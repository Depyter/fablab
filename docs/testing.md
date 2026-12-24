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
bun run test:coverage            # @vitest/coverage-v8 text report
bun run verify:conformance       # proof/spec/doc/code-link audit
bun run verify:conformance:selftest  # tool's own axioms (52/52)
bun run verify:z3                # SMT proofs T1-T5
bun run verify:quint             # TLC protocol model checks (7 specs)
bun run verify:hygiene           # forbidden proof escape hatches
bun run check                    # Biome + ESLint
bun run typecheck                # tsc --noEmit (strict + noUncheckedIndexedAccess)
```

Latest snapshot (2026-12-25): **58 test files / 782 tests pass**;
`verify:kernel` **23 files / 324 tests**; conformance static audit **14 pass /
0 fail / 1 warn** (accepted internal-endpoint indirect coverage; empty allowlist),
selftest **52/52**; conformance tool repo **124 unit tests** + packaging demo.

Coverage (`bunx vitest run --coverage --coverage.reporter=text
--coverage.include='convex/**/*.ts' --coverage.include='shared/**/*.ts'`):

| Scope                 | Statements | Branches | Functions |  Lines |
| --------------------- | ---------: | -------: | --------: | -----: |
| `convex/` + `shared/` |     96.97% |   92.95% |    99.53% | 98.14% |
| `convex/`             |     95.32% |   97.91% |      100% | 96.15% |
| `shared/`             |     98.26% |   97.09% |    99.60% | 99.10% |

## Subsystem → production modules → regression suites

| Subsystem                                       | Production modules                                                                                                                                                               | Primary test files                                                                                                                                                                                                                                                                                                                | Coverage snapshot (stmts / branch / funcs)                                             |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| **Identity, Auth, Tenancy, Policy**             | `convex/auth.ts`, `convex/lib/{authz,profileHelpers,audit}.ts`, `convex/identity/{organizations,memberships,profiles}.ts`, `shared/policy.ts`                                    | `test/identity.test.ts`, `test/identity-review.test.ts`, `test/phase7IdentityFiles.test.ts`, `test/authMatrix.test.ts`, `test/subsystem-identity-auth-calendar.test.ts`, `shared/policy.test.ts`                                                                                                                                  | 97.3% / 93.5% / 99.3% (auth/organizations/profileHelpers 100%)                         |
| **Calendar read model**                         | `convex/calendar/booking.ts`                                                                                                                                                     | `test/phase7Calendar.test.ts`, `test/subsystem-identity-auth-calendar.test.ts`                                                                                                                                                                                                                                                    | 95.7% / 92.5% / 100%                                                                   |
| **Bookings, Payments, Lifecycle, Outbox**       | `convex/bookings/*`, `shared/availability.ts`                                                                                                                                    | `test/bookings.test.ts`, `test/bookings-review.test.ts`, `test/phase7Bookings.test.ts`, `test/phase7Payments.test.ts`, `test/subsystem-bookings.test.ts`, `shared/availabilityRegression.test.ts`, `test/conformance.test.ts`                                                                                                     | 94.0% / 86.8% / 99.4% (`shared/availability.ts`, `paymentDto.ts` 100%)                 |
| **Events, Registrations, Feedback, Workshops**  | `convex/events/*`, `convex/content/moderationQueue.ts` (event-type text extractor)                                                                                               | `test/phase5.test.ts`, `test/phase7Events.test.ts`, `test/events-review.test.ts`, `test/subsystem-events-time.test.ts`                                                                                                                                                                                                            | 97.4% / 93.8% / 99.0% (combined with time/workflow kernel below)                       |
| **Time / Forms / Workflow kernel**              | `shared/forms.ts`, `shared/schedule.ts`, `shared/zonedTime.ts`, `shared/workflowEngine.ts`, `shared/presets/fablab/workflow.ts`                                                  | `shared/formTimeReview.test.ts`, `shared/schedule.test.ts`, `shared/zonedTime.test.ts`, `shared/eventKernel.test.ts`, `shared/engines.test.ts`, `shared/timeWorkflowRegression.test.ts`                                                                                                                                           | forms 98.5/95.2, schedule 99.3/98.6, zonedTime 96.5/96.1, workflowEngine + preset 100% |
| **Catalog, Inventory, Pricing, Stock**          | `convex/catalog/*`, `shared/money.ts`, `shared/pricingEngine.ts`, `shared/presets/fablab/pricing.ts`, `shared/ledger.ts`, `shared/platformConfig.ts`                             | `test/phase2.test.ts`, `test/phase7DiscoveryCatalog.test.ts`, `test/catalog-review.test.ts`, `test/subsystem-catalog-kernel.test.ts`, `shared/money.test.ts`, `shared/kernel.test.ts`, `shared/engines.test.ts`, `shared/verification.test.ts`, `shared/platformConfig.test.ts`, `shared/catalogKernelRegression.test.ts`         | 99.4% / 98.8% / 100% (money, pricingEngine, ledger, preset pricing 100%)               |
| **Files Gateway, Moderation, Admin**            | `convex/filesGateway/*`, `convex/content/*`, `convex/admin/*`, `shared/media.ts`                                                                                                 | `test/adminFiles.test.ts`, `test/adminInbox.test.ts`, `test/dummyDataSafety.test.ts`, `test/files-review.test.ts`, `test/phase7IdentityFiles.test.ts`, `test/phase7ModerationQueue.test.ts`, `test/phase7StorageIds.test.ts`, `test/subsystem-files-moderation.test.ts`, `shared/media.test.ts`, `shared/mediaRegression.test.ts` | 98.3% / 96.1% / 99.5% (admin inbox 100%, media 98.4/98.6)                              |
| **Comms, Notify, Webhooks, HTTP, Crons**        | `convex/comms/*`, `convex/notify/*`, `convex/webhooks/*`, `convex/http.ts`, `convex/crons.ts`, `shared/webhook.ts`, `shared/notifications.ts`                                    | `test/phase4.test.ts`, `test/phase6.test.ts`, `test/phase7Chat.test.ts`, `test/phase7Notify.test.ts`, `test/phase7ResendWebhook.test.ts`, `test/comms-review.test.ts`, `test/subsystem-comms-notify-webhooks.test.ts`, `shared/webhook.test.ts`, `shared/commsKernelRegression.test.ts`                                           | 97.2% / 92.4% / 100% (notifications, webhook, crons, settings, resend 100%)            |
| **Publishing, Discovery, Reporting, Utilities** | `convex/publishing/discovery.ts`, `convex/reporting/exports.ts`, `shared/{ical,csv,checkin,feedback,paymentProvider}.ts`                                                         | `test/phase5.test.ts`, `test/phase7DiscoveryCatalog.test.ts`, `test/catalog-review.test.ts`, `test/subsystem-publishing-reporting.test.ts`, `shared/{ical,csv,checkin,feedback,paymentProvider,utilitiesRegression}.test.ts`                                                                                                      | 98.0% / 92.7% / 100% (csv/checkin/feedback/paymentProvider 100%)                       |
| **Conformance tooling**                         | separate repo `Depyter/fablab-verify-conformance` (`@fablab/verify-conformance`); FabLab consumer config/shim in `verify-conformance.config.mjs`, `tools/verify-conformance.mjs` | Tool repo `test/*.test.js` (124 Bun tests) + `scripts/demo.mjs` (14-axiom consumer + packaging proofs); FabLab `test/conformance.test.ts` + `verify:conformance:selftest` (52 axioms)                                                                                                                                             | tool source covered by unit tests/repro fixtures                                       |

## What every subsystem suite pins

- **Authorization matrix:** anonymous, suspended, expired-ban logical lift,
  non-member, other-org, member/staff/admin/owner, platform-admin org member
  vs non-member, and org-scope checks on every exposed endpoint.
- **Validation & boundaries:** bad/NaN/unsafe integers, exact limits and
  limit+1, empty/missing fields, control characters, prototype/Unicode edge
  cases, terminal/archived states.
- **State machines & invariants:** booking lifecycle transitions/guards,
  payment status matrix + caps, stock ledger non-negativity + replay,
  occurrence capacity/seat/waitlist rules, moderation lease/supersede/
  retention/flags, outbox ordering/retry/dead-letter/requeue, notification
  quiet-hours/backoff/cancel, webhook leases/signatures/SSRF ranges.
- **Idempotency & concurrency-shaped behavior:** client request ids,
  reference replay, duplicate claims, stale-event/lease rejection, double
  submit/refund/settle attempts.
- **Privacy & DTOs:** no raw storage IDs, emails (unless staff-scoped), cost
  fields on member DTOs, moderation-hidden content, payment internals, or
  cross-org leakage; public discovery/availability privacy.
- **Side effects & audits:** audit rows on privileged mutations, outbox
  fan-out, claim release on replacement/delete, arc/rollback on failures.
- **Prior-review regression anchors:** every Round-1/Round-2 finding and
  review-meta fix has a named regression test (money rounding/overflow,
  variant units, reschedule capacity, intent settlement squat, SVG/UTF-8
  moderation bypass, Better Auth admin removal/allowlist bootstrap, calendar
  `org.create` tier, claim leaks, SSRF ranges, cancellation caps, archived-org
  suppression, chat fail-closed moderation, workflow terminal rules, etc.).

## Test conventions

- Default test env is **fail-closed** (`test/helper.ts` sanitizes inherited
  moderation/Resend secrets); benign suites opt into text-moderation bypass
  explicitly via `enableUnmoderatedTextForTests()` from `test/testEnv.ts`.
  Moderation-specific tests keep fail-closed or use `withEnv`.
- Seeds/helpers: `setupUsers()` seeds real Better Auth users for the three
  fixture profiles; invitation tests need verified Better Auth users
  (`createBetterAuthUser`).
- No `.skip`/`.todo`/`.only`; relative timestamps (`Date.now()`) instead of
  hard-coded calendar dates; finish scheduled functions deterministically;
  fake timers/injected clocks for worker lease/backoff tests.
- Adding tests that reference `applyBasisPoints`/`taxExclusiveCents` requires
  adding the file to the A2u mutant edits in `verify-conformance.config.mjs`;
  adding test files/tests requires refreshing `verification/results.json` +
  the evidence counts in `docs/rebuild-progress.md` (enforced by
  `verify:conformance`).
- `verify:kernel` runs `vitest run shared`, so new shared regression files are
  picked up automatically; `test:once` runs all `test/` + `shared/` test files.
