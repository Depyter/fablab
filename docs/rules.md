# FabLab Engineering Rules

> Canonical rulebook for architecture, Convex conventions, testing, review, and
> commits. When a rule here conflicts with an older doc, this file wins for
> process (code + tests win for facts). Update this file whenever a rule
> changes; record why in the commit.

---

## 1. Architecture rules (generic-first)

1. **Generic kernel, swappable presets.** Everything reusable lives in
   `shared/` (pure) or generic Convex modules (`convex/lib`, `convex/identity`,
   `convex/events`, `convex/catalog`, …). FabLab-specific concepts live ONLY in
   `shared/presets/fablab/` (and preset-named Convex equivalents). A new
   deployment = new preset pack + different config data, never kernel forks.
2. **Kernel purity.** `shared/` functions: plain data in/out, no `ctx.db`, no
   clocks (`Date.now()` must be a parameter), no env, no network, no React.
   Environment-dependent helpers (Intl tzdata) are isolated in `zonedTime.ts`
   and flagged as runtime-dependent.
3. **Thin handlers.** Convex endpoints are wrappers: authz → validate →
   owning context service call → allowlisted DTO. Business rules, transactional
   reads/writes, bounds, and audits live in the owning context's
   `convex/<ctx>/service/*.ts` modules (exported through
   `convex/<ctx>/service.ts`), not in handler shims.
4. **Definitions are data.** Workflows, prices, recurrence, form fields,
   notification rules, and policies are stored/parameterized as data wherever
   feasible, so other deployments configure rather than code.
5. **Context boundaries & no table peeking.** Every schema table has exactly
   one owning context (`docs/contexts.md` is canonical); only that context's
   `service.ts` barrel and `service/**` implementation may access it (plus
   `lib/audit.ts` for `auditEvents` and the dev-only `admin/dummyData.ts`
   exemption). A module may import the shared kernel, `lib/` utilities, its
   own domain, and another context only through that context's `service.ts`
   barrel — never another context's handler shim, `service/<file>` submodule,
   or table. Cross-domain asynchronous effects go through the domain-event
   outbox / scheduler (sole pinned transport exemption: root `http.ts →
   notify/resend`). Enforced statically by `test/contextBoundaries.test.ts`.
6. **Schema changes are forward migrations.** Additive first (new tables,
   optional fields), backfill on the deployment, then drop. Verify index usage
   before dropping/adding indexes; every index must have a querying call site or
   be removed.
7. **Explicit table ids.** New Convex code uses explicit table ids
   (`db.get("table", id)`, `db.patch("table", id, …)`) and the `authz*`
   wrappers.
8. **Storage only through the files gateway.** Claims are ref-counted in
   `fileClaims` (keyed by file + claiming entity), check ownership +
   moderation-clean in the same transaction, and feature modules resolve user
   uploads through `filesGateway/service` helpers rather than direct
   `storage.getUrl`. Replacement/deletion must release matching claims
   (`releaseGatewayFileClaims*` / `releaseFileClaimsForEntity`); periodic
   reconciliation repairs orphaned/dead claims without deleting blobs. Public
   catalog imagery claimed by staff resolves through the same gateway helpers
   (`getEligibleStorageUrl` routing; production `ctx.storage` stays inside
   `filesGateway/service/**`). Upload tracking is two-phase via `uploadIntents`
   (`trackUpload` is an action: intent commit → validate/delete rejected blob →
   insert), so rejected-blob cleanup is durable instead of rolled back with a
   throwing mutation.
9. **Money is integer minor units** (centavos for PHP). No float money
   anywhere. Rounding is round-half-up via `mulDivRoundHalfUp` (BigInt); any
   new rounding site needs a stated policy + test.
10. **Time:** store epoch ms. Day/week boundaries use the kernel
    (`schedule.ts` fixed-offset or `zonedTime.ts` IANA — pick one per concern
    and never mix within a computation; see `docs/contexts.md` for the
    intentional eventType vs organization zone split). No ad-hoc `Date`
    weekday/day math in handlers.

## 2. Kernel coding rules

- Validate aggressively: throw on invalid money (non-integer/unsafe/negative
  where disallowed), unknown enums/units, invalid windows, duplicate keys.
  Never silently fall back.
- Safe-integer guards on every multiplication/addition of money and quantities.
- Deterministic output ordering (sort by explicit keys); no `Math.random`,
  no locale-dependent formatting inside kernel logic (formatting is UI layer).
- Every exported kernel function has unit tests; invariants have property-based
  (`fast-check`) or exhaustive finite checks where the domain is small.
- Keep functions small enough to be specifiable in one or two sentences;
  if a function needs a paragraph to explain, split it.

## 3. Convex-specific rules

- **Check the installed docs first** (`node_modules/convex/docs/`, esp.
  `what-to-use-when.md` and `database/pagination.mdx`) before using any Convex
  API that isn't already used in this codebase. This version differs from
  training data — e.g. explicit-table db APIs, typed `env`, component changes
  per release.
- **Runtime-verify uncertain behaviour** with a temporary probe deployed to the
  real deployment (deploy → `convex run` → delete probe → re-sync), not by
  assumption.
- **Auth & endpoint surface:** all endpoints go through `convex/lib/authz.ts`
  wrappers (suspension + membership enforced pre-handler) producing the
  canonical `Actor` (`effectiveOrgRole`, derived `platformAdmin`) and use the
  shared policy helpers (`requirePolicy`, `requireStaffTier`,
  `actorIsPlatformAdmin`, …) for fine-grained decisions; do not add ad-hoc role
  checks. Domain handlers must additionally check ownership/relationship from
  the actual resource. The legacy display role (`admin`/`maker`/`client`) lives
  only in `convex/lib/displayRole.ts` for UI DTO compatibility and must never
  gate authorization. Every client-callable endpoint exported in
  `convex/_generated/api.d.ts` must have a matching entry in
  `test/authMatrixContract.ts`, enforced by `bun run verify:endpoints`
  (`scripts/verify-endpoints.mjs`). No raw component-API client exports.
  Better Auth is authentication only: never register Better Auth's admin plugin
  or grant app privileges from Better Auth roles; platform-admin bootstrap is
  the explicit `PLATFORM_ADMIN_EMAILS` allowlist of **verified** emails
  (`emailVerified === true` threaded from the Better Auth `onCreate` trigger;
  fail closed when unset/empty or unverified) and every bootstrap is audited.
  The derived `userProfile.platformAdmin` flag + `by_platformAdmin` index back
  bounded admin counting.
- **Bounded reads, keyset pagination & explicit DTOs.** Every production
  `db.query` chain is indexed and bounded — production has no unindexed scans
  and no unbounded `.collect()` calls (`docs/contexts.md`). For list and
  read-model endpoints, prefer Convex cursor pagination (`database/pagination.mdx`)
  or bounded keyset pagination with `+1` look-ahead truncation envelopes
  (`{ items, truncated, hasMore, nextCursor }`) rather than crashing with a
  hard error when a table grows past a display cap. Reserve throwing guards
  (`convex/lib/boundedRows.ts`) strictly for internal mutations/aggregates
  where silent truncation would corrupt a ledger write or cascade. Read models
  and endpoints return strict allowlist DTOs only (no raw documents, outbox
  payload/snapshot, storage IDs, moderation metadata to non-staff, or cross-org
  fields).
- **Configuration & providers.** Read environment values through the typed
  call-time accessors in `convex/lib/config.ts`; put external provider logic
  behind adapters in `convex/lib/providers/` (OpenAI, Resend, timeout, and
  error classification/sanitization). Outbound webhook callers re-validate URLs
  with `validateWebhookUrl`, enforce `redirect: "manual"`, and pair with
  infrastructure-level egress controls.
- **Dev dummy data** (`convex/admin/dummyData.ts`) is gated by
  `VITE_ENV=development`, a non-prod deployment, `ENABLE_DUMMY_SEEDER=true`,
  and an owner or platform-admin caller — never relax this gate.
- **Capacity/stock/ledger mutations** must check-and-write in the **same**
  transaction (rely on OCC; re-read the authoritative count inside the handler).
- **Side effects** (chat messages, emails, archival) are emitted via scheduler /
  outbox consumers, never fire-and-forget promises inside handlers. All
  `claimFiles`-style helpers must be **awaited**.
- **Crons** must not run at minute 0 (top-of-hour ban); migrations/backfills are
  internal mutations run deliberately via CLI, then deleted after cutover.
- **Generated code** (`_generated/`, `betterAuth/_generated/`) is never
  hand-edited; regenerate via `bunx convex dev --once`.

## 4. Testing requirements

Tests exist to catch subtle logic bugs and prevent regressions — never to
enshrine faulty behavior or pin volatile doc counts. See `docs/testing.md` for
the full harness layout.

1. **Pure kernel tests** (`shared/*.test.ts`): unit tests for each new/changed
   pure function (happy path + boundary + invalid inputs throw), `fast-check`
   property tests (fixed seeds) for stated invariants (money sums/bounds,
   allocation exactness, overlap symmetry, day-bound containment, recurrence
   spacing, refund bounds), and exhaustive finite checks where the input space
   is small (workflow transitions, policy matrix, weekday gates).
2. **Pure frontend unit tests** (`src/**/*.test.ts`): test UI helpers,
   formatting, timezone math, error mapping, and moderation-display predicates
   directly without spinning up Convex.
3. **Convex integration tests** (`test/*.test.ts`, `convex-test` with
   `transactionLimits: true`): cover happy paths, auth failures
   (anon/other-user/suspended/non-member/cross-org), guard rejections
   (last-owner, insufficient stock, capacity), bounded pagination & truncation
   envelopes, and audit rows where applicable. Keep `test/authMatrixContract.ts`
   in sync with every new client-callable endpoint (`bun run verify:endpoints`)
   and extend `test/authMatrix.test.ts` when adding new authorization tiers or
   patterns.
4. **Stateful property models** (`fast-check`): model multi-step protocols
   (bookings/stock/seats/payments, moderation leases) with fixed seeds and
   assert invariants after every step. Label sampled testing honestly — never
   call it a proof.
5. **Regression tests** for every bug found during review (name the bug in the
   test title or a comment). Fix the root cause if a test exposes broken
   behavior; never weaken an assertion to match a bug.
6. **No time-bomb fixtures:** dates relative to `Date.now()`, never hard-coded
   calendar dates. Flush scheduled functions (`flushScheduledFunctions`) in
   tests that schedule jobs.
7. **Test environment hygiene:** inherited provider/moderation/deployment env
   vars are stripped fail-closed by `test/setupTestEnv.ts` (Vitest `setupFiles`)
   and `test/testEnv.ts`. Opt in explicitly per suite/test (`withEnv`,
   `withUnmoderatedText`, `enableUnmoderatedTextForTests`). Keep
   `convex/lib/config.ts` env readers in sync with `.env.example`
   (`test/envInventory.test.ts`).
8. **CI gates:** before marking work done, run `bun run ci:checks`
   (`typecheck` + `verify:endpoints` + `check` + `test:once`) and
   `bun run build` (plus `bunx convex dev --once` when schema/functions
   change). `typecheck` runs `bun run cf-typegen` first, so `typecheck`,
   `ci:checks`, and `ci` generate the gitignored Cloudflare Worker types
   (`.cloudflare/types/`) on a fresh checkout; run `bun run cf-typegen` before
   invoking `tsc` directly. `.github/workflows/verify.yml` runs those gates on
   pushes/PRs and acts as the reusable release gate (`workflow_call`) for
   `preview.yml` and `deploy.yml`.
9. **Mobile viewport verification for every frontend/UI change:** in
   addition to desktop checks, verify each touched page/state at a mobile
   viewport (~390×844) — screenshot every touched page (and key states:
   sidebar open/collapsed, dialogs/sheets/menus open), exercise core
   interactions (nav/sheet toggle, menu buttons, form submit paths), and
   confirm no horizontal page overflow, clipped borders, stray scrollbars, or
   sheet/dialog artifacts. Tables must scroll inside their cards
   (`overflow-x-auto`), the sidebar becomes a sheet under `md`, and
   dialogs/sheets fit the viewport. When device emulation is unavailable, do a
   responsive code audit (`min-w-0` flex children, overflow wrappers,
   sheet/dialog widths) and state that explicitly.

## 5. Review rules

1. **Two sub-agent reviews per major change** (parallel): logic/correctness and
   security/policy. Findings are fixed, or explicitly accepted with rationale.
   The implementing agent does not grade its own work alone.
2. **Self-review the diff** before committing: `git diff --cached --stat` +
   skim every hunk; check for stray debug code, TODOs, generated-file noise,
   and scope creep.
3. **Runtime probes** for any behaviour the team is unsure about (see §3);
   unverified API assumptions are treated as bugs waiting to happen.
4. Reviewers check: org isolation on every query/mutation, DTO privacy
   (no secret/internal fields leak to members/public), guard completeness,
   bounded pagination/truncation behavior, audit writes on mutations, and
   whether invariants can be violated by any interleaving the handlers allow.
5. **Pessimistic, harsh posture (standing convention).** Default assumption:
   the work is flawed until proven otherwise. Reviewers try to construct
   counterexamples and failure views first (screenshots judged critically,
   empty/loaded/error states, mobile viewport, overflow/alignment artifacts)
   and list defects before merits. Never call output "good/clean/right"
   without tying the verdict to specific evidence (measurement, screenshot
   inspection, test result) against criteria stated upfront; "looks fine"
   from a glance or a green test suite is not a verdict. Check redundancy
   (the same fact stated repeatedly), hierarchy (does the loudest element
   deserve it?), and density (empty queues/states given hero prominence).
   If a reviewer finds no defects, they must state what they attempted to
   break and why it held — silence is not approval. The agent presenting
   work must present its weakest points proactively, not only its wins.

## 6. Commit rules

- One logical commit per completed task/fix. Message: `feat(<area>): …` /
  `fix(<area>): …` / `docs(<area>): …` with a concise body explaining why and
  what was verified.
- Don't commit scratch or unrequested edits; `git status` and `git diff` must
  be clean of stray files before handoff.

## 7. Lint & compiler posture

- **TypeScript 6 (`tsconfig.base.json`)**: `strict`, `noUncheckedIndexedAccess`,
  `verbatimModuleSyntax`, `noFallthroughCasesInSwitch`, `noUnusedLocals`,
  `noUnusedParameters`, `noUncheckedSideEffectImports`,
  `forceConsistentCasingInFileNames`, `erasableSyntaxOnly`, `noImplicitReturns`,
  `noImplicitOverride`, `allowUnreachableCode: false`, and
  `allowUnusedLabels: false` apply uniformly across root (`tsconfig.json`),
  Convex (`convex/tsconfig.json`, `lib: ["ES2023", "dom"]`, no frontend `@/*`
  path alias), and the pure kernel (`shared/tsconfig.json`, `types: []` to
  block Node/React/Convex types).
- **Zero-warning gates (`bun run check`)**: runs
  `biome check --error-on-warnings .` and `eslint --max-warnings=0 .` (with
  `reportUnusedDisableDirectives: "error"`). Fix violations rather than adding
  broad exclusions.
- **Biome 2.6.11 (`biome.json`)**: enforces `recommended` plus strict rules
  including `noUndeclaredDependencies`, `noFloatingPromises`,
  `noMisusedPromises`, `noUselessAwait`, `useExhaustiveSwitchCases`,
  `useReactCompiler`, `noNestedComponentDefinitions`, `noLeakedRender`,
  `noTailwindLegacyUtilities`, `noTailwindConflictingClasses`, `noConsole`
  (allowing only `warn`/`error`; `scripts/**` exempt), `noEvolvingTypes`,
  `noParameterAssign`, `useThrowOnlyError`, `noForEach`, `noImportCycles` (on
  `shared/` and `src/`; `convex/` barrel cycles remain an accepted gap covered
  for schema by `@convex-dev/no-schema-import-cycle`), and test guards
  (`noFocusedTests`, `noSkippedTests`, `noDuplicateTestHooks`,
  `noExportsInTest`).
- **Custom Biome GritQL plugins (`biome-plugins/*.grit`)**: enforce sub-second
  repo invariants:
  - `no-shared-nondeterminism.grit`: bans `Date.now()`, `Date()`,
    `Math.random()`, `performance.now()`, `crypto.randomUUID()`,
    `crypto.getRandomValues()`, and argumentless `new Date` / `new Date()` in
    non-test `shared/**/*.{ts,tsx}` (paired with ESLint `no-restricted-globals`
    and `no-restricted-properties` blocking browser/ambient globals).
  - `no-direct-storage.grit`: bans `ctx.storage` / `ctx["storage"]` / storage
    method calls outside `convex/filesGateway/service/**/*.{ts,tsx}` (and
    `convex/admin/dummyData.ts`; paired with ESLint `no-restricted-syntax` for
    `const { storage } = ctx`).
  - `no-double-cast.grit`: bans `as unknown as` and `as never as` (including
    parenthesized forms) in non-test production code (`convex/`, `shared/`,
    `src/`; paired with ESLint `@typescript-eslint/consistent-type-assertions`
    banning `<T>x` angle-bracket casts).
- **Scoped type-aware ESLint (`eslint.config.mjs`)**: runs
  `typescript-eslint` `strictTypeChecked` (`projectService: true`) plus
  `consistent-type-assertions`, `consistent-type-exports`, and
  `switch-exhaustiveness-check` across production `convex/`, `shared/`, and
  `src/` (tests and scripts are linted by Biome).
- **Convex ESLint & custom-wrapper checks**: all 12 `@convex-dev/*` rules are
  enabled at `"error"` (`convex/lib/config.ts` exempt from `no-process-env`;
  `convex/admin/dummyData.ts` exempt from `no-collect-in-query`;
  `convex/betterAuth/schema.ts` exempt from `no-duplicate-indexes`). Because
  upstream `@convex-dev/eslint-plugin` only inspects raw `query`/`mutation`/
  `action`/`internal*` registrars, `scripts/verify-endpoints.mjs`
  (`bun run verify:endpoints`) enforces object syntax `{ args, handler }`,
  explicit `args` validators, and `Math.random()` / `publicQuery` `Date.now()`
  bans on all `authzQuery`/`authzMutation`/`authzAction`/`publicQuery` exports.
- **TanStack ESLint rules (all 12 at `"error"` on `src/`)**: all 4
  `@tanstack/router/*` and all 8 `@tanstack/query/*` rules.
- `convex/lib/authz.ts` is the sole wrapper file allowed to import raw Convex
  `query`/`mutation`/`action` helpers from `_generated/server` (enforced at all
  directory depths via `**/_generated/server` in both Biome and ESLint).
- Stock shadcn/ui primitives (`src/components/ui/**`) carry selective rule
  exemptions (regenerate via CLI instead of hand-editing); generated outputs
  (`routeTree.gen.ts`, `convex/_generated/`, `convex/**/_generated/`,
  `.cloudflare/`) are lint-excluded.
- **Supply-chain security (`bun run audit`)**: `bun audit --audit-level=high`
  is gated in `.github/workflows/verify.yml`.
