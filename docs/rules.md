# FabLab Engineering Rules

> Canonical rulebook for architecture, Convex conventions, testing, review, and
> commits. When a rule here conflicts with an older doc, this file wins for
> process (code + tests win for facts). Update this file whenever a rule
> changes; record why in the commit.

---

## 1. Architecture rules (concrete-first, clean boundaries)

1. **Concrete-first (Rule of Three); keep existing boundaries clean.** Keep
   pure reusable math in `shared/` (no backend, env, or UI dependencies), and
   keep backend domains inside their existing bounded contexts
   (`convex/identity`, `convex/events`, `convex/catalog`, …).
   For new work, write boring, concrete code first — do **not** invent new
   generic engines, custom codecs, or speculative preset layers until **three
   real call sites** or a second real deployment prove the exact shape.
2. **Platform primitives over hand-rolled code.** Prefer Convex built-ins
   (`.paginate()`, indexes, validators), Web Crypto (`crypto.subtle`), stock
   `shadcn/ui` primitives, `Map`, and maintained dependencies over custom
   re-implementations. Every line of bespoke infrastructure is a permanent bug
   and maintenance surface.
3. **Kernel purity.** `shared/` functions: plain data in/out, no `ctx.db`, no
   clocks (`Date.now()` must be a parameter), no env, no network, no React.
   Environment-dependent helpers (Intl tzdata) are isolated in `zonedTime.ts`
   and flagged as runtime-dependent.
4. **Thin handlers.** Convex endpoints are wrappers: authz → validate →
   owning context helper call → allowlisted DTO. Business rules, transactional
   reads/writes, bounds, and audits live in the owning context's flat
   `convex/<ctx>/helpers.ts` (or cohesive helper siblings), not in
   `queries.ts` / `mutations.ts` / `actions.ts` wrappers.
5. **Simple data over speculative frameworks.** Keep existing data-driven
   configs (prices, recurrence, forms, policies) working cleanly, but do not
   add new mini-languages, registries, or abstraction layers when a direct
   typed function is clearer and shorter.
6. **Context boundaries & no table peeking.** Every schema table has exactly
   one owning context (`docs/contexts.md` is canonical); only that context's
   flat `helpers.ts` and allowlisted helper siblings may access it (plus
   `lib/audit.ts` for `auditEvents` and the dev-only `admin/dummyData.ts`
   exemption). A module may import the shared kernel, `lib/` utilities, its
   own domain, and another context only through that context's
   `helpers.ts` or a flat helper sibling — never another context's endpoint
   modules (`queries.ts`/`mutations.ts`/`actions.ts`) or table. Cross-domain
   asynchronous effects use transactional scheduled internal mutations or
   Workpool actions in the owning helper module (sole pinned transport
   exemption: root `http.ts → notify/resend`). Enforced statically by
   `test/contextBoundaries.test.ts`.
7. **Schema changes are forward migrations.** Additive first (new tables,
   optional fields), backfill on the deployment, then drop. Verify index usage
   before dropping/adding indexes; every index must have a querying call site or
   be removed.
8. **Explicit table ids.** New Convex code uses explicit table ids
   (`db.get("table", id)`, `db.patch("table", id, …)`) and the `authz*`
   wrappers.
9. **Storage only through the files gateway.** Claims are ref-counted in
   `fileClaims` (keyed by file + claiming entity), check ownership +
   moderation-clean in the same transaction, and feature modules resolve user
   uploads through `filesGateway` helpers rather than direct `storage.getUrl`. Replacement/deletion must release matching claims
   (`releaseGatewayFileClaims*` / `releaseFileClaimsForEntity`); `fileClaims`
   is the sole claim source of truth. Public catalog imagery claimed by staff
   resolves through the same gateway helpers
   (`getEligibleStorageUrl` routing; production `ctx.storage` stays inside
   `convex/filesGateway/**`). Upload tracking is two-phase via `uploadIntents`
   (`trackUpload` is an action: intent commit → validate/delete rejected blob →
   insert), so rejected-blob cleanup is durable instead of rolled back with a
   throwing mutation.
10. **Money is integer minor units** (centavos for PHP). No float money
    anywhere. Rounding is round-half-up via `mulDivRoundHalfUp` (BigInt); any
    new rounding site needs a stated policy + test.
11. **Time:** store epoch ms. Day/week boundaries use the kernel
    (`zonedTime.ts` over `@date-fns/tz` + `date-fns` — pick one zone per
    concern and never mix within a computation; see `docs/contexts.md` for the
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
  no longer exists; DTOs and UI use the canonical org roles directly. Every
  client-callable endpoint exported in
  `convex/_generated/api.d.ts` must come from an exported `authzQuery` /
  `authzMutation` / `authzAction` / `publicQuery` wrapper using the single
  `{ args, handler }` object shape with an explicit `args` validator. Direct
  `Math.random()` calls are rejected in all wrapper handlers, and direct
  `Date.now()` calls are rejected in `authzQuery`/`publicQuery` handlers.
  `test/authMatrixContract.ts` is the lean curated runtime-matrix contract
  (tier + platform-admin bypass for endpoints exercised in
  `test/authMatrix.test.ts`); `bun run verify:endpoints` verifies every
  contract ref exists in source and every public endpoint module has at least
  one runtime-matrix contract entry. Public endpoints must also be on
  `PUBLIC_ENDPOINT_ALLOWLIST`. Enforced by `bun run verify:endpoints`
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
  and endpoints return strict allowlist DTOs only (no raw documents, internal
  pointers, storage IDs, moderation metadata to non-staff, or cross-org fields).
- **Configuration & providers.** Declare runtime environment variables in
  `convex/convex.config.ts` (`defineApp({ env })`) and read them through typed
  `env` from `convex/_generated/server`; `convex/lib/config.ts` contains only
  Better Auth OAuth origin validation over that typed env. Put external
  provider logic behind adapters in `convex/lib/providers/` (OpenAI and error
  classification/sanitization); Resend client construction lives in
  `convex/notify/resend.ts`. Outbound webhook callers re-validate URLs with
  `validateWebhookUrl`, enforce `redirect: "manual"` (3xx permanent failure),
  and pair with infrastructure-level egress controls.
- **Dev dummy data** (`convex/admin/dummyData.ts`) is gated by
  `VITE_ENV=development`, a non-prod deployment, `ENABLE_DUMMY_SEEDER=true`,
  and an owner or platform-admin caller — never relax this gate.
- **Capacity/stock/ledger mutations** must check-and-write in the **same**
  transaction (rely on OCC; re-read the authoritative count inside the handler).
- **Side effects** (chat messages, emails, archival, webhook fan-out) are
  scheduled transactionally as internal mutations or Workpool actions in the
  owning helper module, never fire-and-forget promises inside handlers. All
  `claimFiles`-style helpers must be **awaited**.
- **Crons** must not run at minute 0 (top-of-hour ban); migrations/backfills are
  internal mutations run deliberately via CLI, then deleted after cutover.
- **Generated code** (`_generated/`, `betterAuth/_generated/`) is never
  hand-edited; regenerate via `bunx convex dev --once`.

## 4. Testing requirements

Tests exist to verify user-visible behavior, security boundaries, and subtle
math — never to enshrine accidental internal shapes, unused exports, or faulty
behavior. Prefer fewer, high-signal behavioral tests at the public API/UI
boundary over brittle tests coupled to internal helpers. See `docs/testing.md`
for the full harness layout.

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
   envelopes, and audit rows where applicable. Keep
   `test/authMatrixContract.ts` in sync with runtime-matrix endpoints and add
   at least one entry for every new public endpoint module; extend
   `test/authMatrix.test.ts` when adding new authorization tiers or patterns.
   Run `bun run verify:endpoints` after adding or renaming any endpoint.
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
   typed env declarations in `convex/convex.config.ts` in sync with
   `.env.example` (`test/envInventory.test.ts`).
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

## 5. Review & anti-slop rules

1. **Small, human-readable slices over bulk sweeps.** Keep PRs and commits
   within one bounded context and the scope budget (`bun run check:scope`:
   ≤15 non-generated files, ≤500 net added production LOC; pure deletions are
   always uncapped). Never run repo-wide "unslop / parity-shrink" sweeps or
   unsupervised cheap-model review→fix→review loops.
2. **Triage before patching.** When facing multiple review findings or test
   failures, classify each item as **Fix**, **Delete**, **Simplify**, or
   **Reject** (see `.opencode/skills/triage/SKILL.md`) before editing code.
   Never blindly patch every item in a finding dump.
3. **Self-review the diff** before committing: run `bun run check:scope`,
   `git diff --cached --stat`, and skim every hunk; check for stray debug code,
   unrequested abstractions, weakened test assertions, and scope creep.
4. **Runtime probes** for any behaviour the team is unsure about (see §3);
   unverified API assumptions are treated as bugs waiting to happen.
5. **Split review posture (see `.opencode/skills/review/SKILL.md`).**
   - **Security & data integrity (pessimistic / adversarial):** org/tenant
     isolation, authz gates, DTO privacy (no secret/internal fields leak to
     members/public), guard completeness, bounded queries, money/stock/seat/
     ledger invariants, OCC races, SSRF, file claims, and audit writes. Assume
     flawed until proven; every finding needs a concrete failure/exploit path.
   - **Everything else (simplicity / deletion-seeking):** actively hunt for
     unnecessary abstractions (<3 callers), dead internal exports, hand-rolled
     equivalents of platform primitives, self-justifying edge-case comments,
     and defensive meta-slop. Do not file findings for imaginary obfuscation
     inside trusted repo code or unreachable hypotheticals; prefer fixes that
     delete code over fixes that add branches.
   - For UI work, inspect rendered desktop and mobile states critically
     (empty/loaded/error states, overflow, hierarchy) and tie verdicts to
     specific evidence rather than "looks fine".

## 6. Commit & PR rules

- One logical commit/PR per completed slice (never bundle refactors with
  features, and never mix unrelated bounded contexts). Message:
  `feat(<area>): …` / `fix(<area>): …` / `docs(<area>): …` with a concise body
  explaining why, what was reused/deleted, and what was verified.
- Authors own every line they submit (typed or agent-generated) and must be
  able to explain every new abstraction and any modified existing test.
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
    method calls outside `convex/filesGateway/**/*.{ts,tsx}` (and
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
- **Convex ESLint & endpoint surface guard**: all 12 `@convex-dev/*` rules are
  enabled at `"error"` (`convex/admin/dummyData.ts` exempt from
  `no-collect-in-query`; `convex/betterAuth/schema.ts` exempt from
  `no-duplicate-indexes`; no `no-process-env` exemptions remain). The plugin
  covers standard Convex registrars (validators, args object syntax, indexed
  reads, time/random and schema rules) but skips the project's custom
  `authz*`/`publicQuery` wrappers. The lean
  `scripts/verify-endpoints.mjs` guard (`bun run verify:endpoints`) enforces
  the single `{ args, handler }` shape + explicit `args` validator, rejects
  direct `Math.random()` in all wrapper handlers and `Date.now()` in
  `authzQuery`/`publicQuery`, checks generated `api.d.ts` public refs against
  exported source wrappers, verifies contract refs exist and every public
  endpoint module has runtime-matrix coverage, and enforces public allowlist
  parity.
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
