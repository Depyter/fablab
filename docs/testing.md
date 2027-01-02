# Testing Guide

Concise map of the test suite, harness hygiene, and verification commands.
Tests are written to catch subtle logic bugs, tenant/security leaks, and
regressions — never to enshrine buggy behavior or pin volatile doc counts.

## Commands

```sh
bun run test:once         # full Vitest suite (shared/ + src/ + test/)
bun run test              # Vitest watch mode
bun run test:coverage     # @vitest/coverage-v8 text report
bun run verify:endpoints  # lean TS guard: api.d.ts vs authz wrappers + contract
bun run check:scope       # diff blast-radius & test-churn guard (files, net LOC, contexts)
bun run typecheck         # cf-typegen + tsc --noEmit (app + convex + shared)
bun run check             # Biome + ESLint
bun run ci:checks         # typecheck + verify:endpoints + check + test:once
bun run build             # Vite production build
```

`.github/workflows/verify.yml` runs `typecheck`, `verify:endpoints`, `check`,
`audit`, `test:once`, and `build` on pushes/PRs, and serves as the reusable release gate
(`workflow_call`) for `preview.yml` and `deploy.yml`.

## Test layers

| Location                       | Runtime / Tools                                          | Purpose                                                                                                                                                                                                                                                                                                                               |
| ------------------------------ | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shared/*.test.ts`             | Pure TS + `fast-check`                                   | Pure kernel unit tests, boundary/invalid-input checks, exhaustive finite matrices (workflow transitions, policy matrix), and fixed-seed property tests (money, pricing, ledger, schedule/DST, forms, media, webhook, iCal, CSV, notifications).                                                                                       |
| `src/**/*.test.ts`             | Pure TS (no Convex backend)                              | Frontend helper unit tests: booking UI helpers, calendar utilities, catalogue formatting, moderation display predicates, and error mapping.                                                                                                                                                                                           |
| `test/*.test.ts`               | `convex-test` (`transactionLimits: true`) + `fast-check` | Integration, adversarial security/tenant/integrity suites, stateful property models (`statefulBookingStockSeats.test.ts`), bounded pagination & truncation suites, lean AST boundary checks (`contextBoundaries.test.ts`), and runtime authz checks (`authMatrix.test.ts`).                                                           |
| `scripts/verify-endpoints.mjs` | Standalone Node + TypeScript compiler API                | Compares every client-callable `FunctionReference` leaf in `convex/_generated/api.d.ts` against exported authz/public wrappers in source, checks `{ args, handler }` shape/validators and handler time/random rules, verifies contract refs exist and every public module has runtime coverage, and enforces public allowlist parity. |

### Key cross-cutting suites

- **Auth & endpoint surface:** `test/authMatrix.test.ts` exercises runtime
  actor states (anon, suspended, expired-ban lift, non-member, other-org,
  member/staff/admin/owner, platform-admin org member vs non-member) against
  representative endpoints. `test/authMatrixContract.ts` is the lean curated
  runtime-matrix contract (tier and platform-admin bypass for the endpoints
  exercised by `test/authMatrix.test.ts`); `bun run verify:endpoints` verifies
  every contract ref exists in source and every public endpoint module has at
  least one runtime-matrix contract entry.
  `test/authSchemaGuards.test.ts` pins `moderationTasks`/`userProfile` schema
  invariants and `createAuthOptions` verification/secret fail-closed rules.
  `test/identityEntrypointJourney.test.ts` covers preview HTTP signup
  (unverified branch) and the real `onCreate` trigger handler (verified branch,
  since no `sendVerificationEmail` callback is configured).
- **Architecture & env guards:** `test/contextBoundaries.test.ts` (AST check of
  table ownership, endpoint no-db, flat-helper imports, indexed queries,
  table-qualified dead indexes, bounded query chains, `.collect()` on both
  `ctx.db` and `stream(...)` chains, helper authz isolation, and moderation
  gate discipline — see `docs/contexts.md`; storage and `process.env` are
  enforced by Biome/ESLint); `test/dtoAllowlistBoundary.test.ts`;
  `test/envInventory.test.ts` (pins `convex/lib/config.ts` readers against
  `.env.example`); `test/testEnvSanitization.test.ts`.
- **Bounded pagination & truncation:** `test/readModelTruncation.test.ts`,
  `test/readModelAdversarial.test.ts`, `test/visibleListCaps.test.ts`,
  `test/bookingPaginationSeek.test.ts`, `test/catalogStockPagination.test.ts`,
  and `test/boundedQueries*.test.ts` verify `+1` look-ahead truncation
  envelopes (`truncated` / `hasMore` / `nextCursor`) and bounded query paths.
- **Stateful property models (sampled, fixed-seed):**
  `test/statefulBookingStockSeats.test.ts` runs multi-step `fast-check` command
  sequences against `convex-test` and asserts domain invariants after every step.
- **Adversarial & domain suites:** bookings/payments (`bookingIntegrityAdversarial`,
  `paymentCapPoison`, `bookingCreationCardinality`), events/catalog
  (`eventsCatalogAdversarial`, `convexFormConstraints`), files/moderation
  (`fileMimeComposition`, `rejectedUploadCleanup`, `fileClaimsRefcount`,
  `moderationIntegrityAdversarial`, `moderationUnification`,
  `moderationDurableIntegration`), identity/comms/notify/webhooks
  (`identityCapsAdversarial`, `membershipIntegrityAdversarial`,
  `commsModerationCapsAdversarial`, `notifyTenantAdversarial`,
  `webhookRevisionAdversarial`, `webhookWorkpool`,
  `providerSecurityAdversarial`), and moderation Workpool
  (`moderationWorkpool`).

## Harness & environment hygiene

- **Vitest config (`vitest.config.ts`):** configures `@` / `@convex` aliases,
  runs `test/setupTestEnv.ts` via `setupFiles`, and splits test execution
  between fast pure unit projects and `convex-test` integration suites where
  configured.
- **Fail-closed env sanitization (`test/setupTestEnv.ts` + `test/testEnv.ts`):**
  before every test file runs — even suites that never import `test/helper.ts`
  — inherited provider, moderation, and deployment env vars
  (`OPENAI_API_KEY`, `ALLOW_UNMODERATED_TEXT`, `ALLOW_UNMODERATED_FILES`,
  `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET`, `RESEND_TEST_MODE`,
  `DISABLE_SCHEDULED_EMAILS`, `VITE_ENV`, `PLATFORM_ADMIN_EMAILS`,
  `ENABLE_DUMMY_SEEDER`, `CONVEX_DEPLOYMENT`, `BETTER_AUTH_SECRET`,
  `CURRENT_SITE_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`) are stripped.
  Deterministic defaults (`RESEND_TEST_MODE=true`, `RESEND_API_KEY=test-api-key`,
  `BETTER_AUTH_SECRET`, `DISABLE_SCHEDULED_EMAILS=true`) are installed
  explicitly; suites opt into bypasses via `withUnmoderatedText()`,
  `enableUnmoderatedTextForTests()`, or scoped `withEnv()` (which never restores
  sanitized shell values).
- **Test helper (`test/helper.ts`):** creates `convexTest` instances with
  `transactionLimits: true` (to surface oversized transactions early), registers
  the `rateLimiter`, `resend`, and `betterAuth` components, seeds profiles via
  `setupUsers()`, and provides `flushScheduledFunctions()` / `withFakeClock()`.

## Conventions

- **No `.skip` / `.todo` / `.only`.**
- **Relative timestamps:** compute dates from `Date.now()` — never hard-coded
  calendar dates.
- **Flush scheduled work:** call `flushScheduledFunctions(t)` when testing
  mutations that schedule background jobs; use fake timers/injected clocks for
  backoff/Workpool tests.
- **Endpoint additions:** every public endpoint module needs at least one
  entry in `test/authMatrixContract.ts` (and `PUBLIC_ENDPOINT_ALLOWLIST` when
  using `publicQuery`), plus runtime matrix coverage in
  `test/authMatrix.test.ts`; run `bun run verify:endpoints` after codegen
  refreshes `convex/_generated/api.d.ts` for new/changed modules.
- **Table/helper additions:** update `docs/contexts.md` and `CONTEXT_TABLES` in
  `test/contextBoundaries.test.ts`; keep queries indexed and bounded.
- **Env additions:** update `convex/convex.config.ts` typed env declarations and
  `.env.example` together (`test/envInventory.test.ts`).
- **Honest labeling:** sampled property/adversarial tests are testing, never
  proofs. If a test exposes a bug, fix the implementation and keep the
  regression test.
