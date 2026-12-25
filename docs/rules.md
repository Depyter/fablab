# FabLab Rebuild — Rules for Writing, Reviewing, Testing & Formal Verification

> Canonical rulebook for the backend rebuild (Phases 0–7, originally on `rebuild/backend-v2`); current branch is `backend-review`.
> Referenced from `AGENTS.md` and `docs/rebuild-progress.md`. When a rule here
> conflicts with an older doc, this file wins for process (the code + tests win
> for facts). Update this file whenever a rule changes; record why in the commit.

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
   optional fields), backfill on the deployment, then drop (see Phase 1 role
   migration). Verify index usage before dropping/adding indexes; every index
   must have a querying call site or be removed.
7. **New Convex code uses explicit table ids** (`db.get("table", id)`,
   `db.patch("table", id, …)`) and the `authz*` wrappers. All rebuilt
   `convex/` modules follow this; legacy modules are removed.
8. **Storage only through the files gateway**: claims are ref-counted in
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
   anywhere. Rounding is round-half-up via the verified basis-point helpers;
   any new rounding site needs a stated policy + test.
10. **Time:** store epoch ms. Day/week boundaries use the kernel
    (`schedule.ts` fixed-offset or `zonedTime.ts` IANA — pick one per domain
    entity and never mix). No ad-hoc `Date` weekday/day math in handlers.

## 2. Kernel coding rules

- Validate aggressively: throw on invalid money (non-integer/unsafe/negative
  where disallowed), unknown enums/units, invalid windows, duplicate keys.
  Never silently fall back (the old `getWorkflow` FABRICATION fallback and
  `unitToMinutes` default-to-minute are anti-patterns not to repeat).
- Safe-integer guards on every multiplication of money/quantities.
- Deterministic output ordering (sort by explicit keys); no `Math.random`,
  no locale-dependent formatting inside kernel logic (formatting is UI layer).
- Every exported kernel function has unit tests; every invariant below (§4)
  has a property or exhaustive test; non-trivial arithmetic gets a proof (§5).
- Keep functions small enough to be specifiable in one or two sentences;
  if a function needs a paragraph to explain, split it.

## 3. Convex-specific rules

- **Check the installed docs first** (`node_modules/convex/docs/`, esp.
  `what-to-use-when.md` and the relevant guide) before using any Convex API
  that isn't already used in this codebase. This version differs from training
  data — e.g. explicit-table db APIs, typed `env`, component changes per release.
- **Runtime-verify uncertain behaviour** with a temporary probe deployed to the
  real deployment (deploy → `convex run` → delete probe → re-sync), not by
  assumption. Record probe results in `docs/rebuild-progress.md`.
- Auth: all new endpoints go through `convex/lib/authz.ts` wrappers
  (suspension + membership enforced pre-handler) producing the canonical
  `Actor` (`effectiveOrgRole`, derived `platformAdmin`) and use the shared
  policy helpers (`requirePolicy`, `requireStaffTier`, `actorIsPlatformAdmin`,
  …) for fine-grained decisions; do not add ad-hoc role checks. Domain
  handlers must additionally check ownership/relationship from the actual
  resource. The legacy display role (`admin`/`maker`/`client`) lives only in
  `convex/lib/displayRole.ts` for UI DTO compatibility and must never gate
  authorization. Every client-callable wrapper must be represented in
  `test/authMatrixContract.ts` with `test/generatedAuthMatrix.test.ts`
  regenerated (`bun run verify:auth-matrix`); `test/endpointInventory.test.ts`
  independently cross-checks the public surface derived from the checked-in
  generated `api.d.ts` (a new module appears there only after codegen). No raw
  component-API client exports: destructured/raw `clientApi()`/`triggersApi()`
  exports fail the scanner (sole suppression: the internal Better Auth trigger
  allowlist in `convex/auth.ts`; the raw `getAuthUser` export was removed —
  `getCurrentUser` is the supported surface). Better Auth is authentication
  only: never register Better Auth's admin plugin or grant app privileges
  from Better Auth roles; platform-admin bootstrap is the explicit
  `PLATFORM_ADMIN_EMAILS` allowlist of **verified** emails (`emailVerified ===
  true` threaded from the Better Auth `onCreate` trigger; fail closed when
  unset/empty or unverified) and every bootstrap is audited. The derived
  `userProfile.platformAdmin` flag + `by_platformAdmin` index back the bounded
  effective-admin count; legacy rows are healed on touch, with a paginated
  re-runnable internal backfill mutation.
- **Bounded reads & explicit DTOs.** Every production `db.query` chain is
  indexed and bounded via `.take(limit + 1)` + `assertBoundedRows` (or cursor
  pagination); production has no unindexed scans and no unbounded `.collect()`
  calls (`docs/contexts.md`). The semantic AST guard additionally checks
  table-qualified dead indexes (3 removed, 4 pinned exemptions with documented
  non-production consumers), proves `.take()` bounds via query-builder
  dataflow (variable-bound collects/huge takes are never exemptible; unproved
  takes are pinned by file/function/table/argument), and keeps production
  storage access inside `convex/filesGateway/service/**` (other contexts route
  through `getEligibleStorageUrl`). Read models and endpoints return strict allowlist
  DTOs only (no raw documents, outbox payload/snapshot, storage IDs, moderation
  metadata to non-staff, or cross-org fields).
- **Configuration & providers.** Read environment values through the typed
  call-time accessors in `convex/lib/config.ts`; put provider/egress logic
  behind adapters in `convex/lib/providers/` (OpenAI, Resend, error
  classification, DNS-over-HTTPS/egress resolved-IP validation). Outbound URL
  callers must not bypass the egress policy, and tests inject deterministic
  resolvers rather than environment-detecting test mode.
- Dev dummy data (`convex/admin/dummyData.ts`) is gated by
  `VITE_ENV=development`, a non-prod deployment, `ENABLE_DUMMY_SEEDER=true`,
  and an owner or platform-admin caller — never relax this gate.
- Capacity/stock/ledger mutations must check-and-write in the **same**
  transaction (rely on OCC; re-read the authoritative count inside the handler).
- Side effects (chat messages, emails, archival) are emitted via scheduler /
  outbox consumers, never fire-and-forget promises inside handlers. All
  `claimFiles`-style helpers must be **awaited**.
- Crons must not run at minute 0 (top-of-hour ban); migrations/backfills are
  internal mutations run deliberately via CLI, then deleted after cutover
  (the Phase 7 migration tooling has been removed; no migration code remains).
- Component/generated code (`_generated/`, `betterAuth/_generated/`) is never
  hand-edited; regenerate via `bunx convex dev --once`.

## 4. Testing requirements

Every phase, without exception:

1. **Kernel unit tests** for each new/changed pure function (happy path +
   boundary + invalid inputs throw).
2. **Property tests** (fast-check, fixed seeds in `shared/verification.test.ts`
   style) for every stated invariant: money sums/bounds, allocation exactness,
   overlap symmetry, day-bound containment, recurrence spacing, refund bounds.
3. **Exhaustive finite checks** where the input space is finite (workflow
   transition matrix 7×7×types, policy matrix 2,040 combos, weekday gates).
4. **Convex integration tests** (`convex-test`, `test/*.test.ts`) for every new
   endpoint: happy path, auth failures (anon/other-user/suspended/non-member),
   guard rejections (last-owner, insufficient stock, capacity), and audit rows
   where applicable. Auth-matrix coverage is two-layered: the generated
   contract covers all client-callable endpoints/modules (freshness-checked by
   `bun run verify:auth-matrix`), and the runtime matrix exercises
   representative tier/actor states across modules (`runtimeCovered`), not
   every endpoint. New endpoints require updating `test/authMatrixContract.ts`
   and regenerating `test/generatedAuthMatrix.test.ts`.
5. **Invariant tests at the protocol level:** capacity never exceeded incl.
   promotion, stock never negative, invoice = Σ frozen lines, flagged files
   never claimable/servable, suspended actors denied by wrappers.
6. **Regression tests** for every bug found during review (name the bug in the
   test title or a comment).
7. **No time-bomb fixtures:** dates relative to `Date.now()`, never hard-coded
   calendar dates. Flush scheduled functions
   (`flushScheduledFunctions`) in tests that schedule jobs.
8. Before marking done: `bun run typecheck`, `bun run verify:auth-matrix`,
   `bun run verify:kernel`, `bun run verify:z3`, `bun run verify:lemma`
   (where applicable), `bun run verify:quint`, `bun run verify:conformance`,
   `bun run verify:conformance:selftest`, `bun run test:once`,
   `bun run verify:hygiene`, `bun run check`, `bun run build`,
   `bunx convex dev --once` — all green, output quoted in the phase summary.
   Per-subsystem regression coverage is mapped in `docs/testing.md`; measure
   with `bun run test:coverage` (keep that matrix in sync when adding
   suites/endpoints; coverage needs `--testTimeout=180000` — the
   endpoint-inventory TS-checker test is slow under instrumentation and
   carries an explicit 180s timeout). Architecture guardrails live in
   `test/contextBoundaries.test.ts`; update `docs/contexts.md` and its
   ownership map when adding tables/services/endpoints. Test env is
   fail-closed via Vitest `setupFiles` (`test/setupTestEnv.ts`) plus
   `test/helper.ts` sanitization, and `test/envInventory.test.ts` pins
   `convex/lib/config.ts` env readers against `.env.example` (update both
   together). Scale/interleaving/liveness regressions belong in named
   adversarial suites (booking/payment/events/catalog/files/moderation/
   notify/webhook/provider/read-model caps and journeys); label them sampled
   testing, never proofs, and keep stateful models sampled/fixed-seed.
9. **Mobile viewport verification for every frontend/UI change:** in
   addition to desktop checks, verify each touched page/state at a mobile
   viewport (~390×844) — screenshot every touched page (and key states:
   sidebar open/collapsed, dialogs/sheets/menus open), exercise core
   interactions (nav/sheet toggle, menu buttons, form submit paths), and
   confirm no horizontal page overflow, clipped borders, stray
   scrollbars, or sheet/dialog artifacts. Tables must scroll inside their
   cards (`overflow-x-auto`), the sidebar becomes a sheet under `md`, and
   dialogs/sheets fit the viewport. When device emulation is unavailable
   in the tooling, do a responsive code audit (breakpoints, `min-w-0`
   flex children, overflow wrappers, sheet/dialog widths) and say so
   explicitly in the summary — never silently skip mobile. Quote mobile
   results alongside desktop results in the phase summary.

## 5. Formal verification requirements

Label every claim honestly: **proved** (machine-checked for all inputs) vs
**exhaustively checked** (finite domain fully enumerated) vs **property-tested**
(sampled). Never call the latter two "proof".

Per phase:

1. **Pure arithmetic** (money, tax, discount, allocation, time bounds):
   add/extend Z3 spec proofs in `verification/z3-proofs.mjs` (T-numbered,
   unsat = proved) and/or LemmaScript-verified functions in
   `shared/verified/` (generated `.dfy` + `.dfy.gen` committed, additions-only
   proof edits, `LemmaScript-files.txt` updated). CI greps must fail on
   `assume {:axiom}` / `//@ assume` escape hatches.
2. **Stateful protocols** (registrations, lifecycles, ledgers, file states,
   payments): write/extend a Quint spec in `spec/` modeling the phase's
   actions and invariants; typecheck + simulate (`quint run`), model-check
   (`quint verify`, TLC small instances and/or Apalache bounds) as far as the
   tooling allows in the environment. Record commands + results (including
   honest tooling blockers) in the phase commit/PR description. Counterexamples
   found are bugs: fix code or spec intentionally, never weaken an invariant
   silently.
3. **Finite decision spaces** (policy, workflow): exhaustive enumeration tests
   count as proof over that abstraction — state the abstraction explicitly.
4. **Trust assumptions** are listed per phase in the progress log (platform,
   components, externals, translators/compilers, spec correctness).
5. CI: `.github/workflows/ci.yml` runs `bun run ci:checks` (`typecheck` —
   `tsc --noEmit` with `strict` + `noUncheckedIndexedAccess`,
   `verify:auth-matrix`, `check` (Biome + ESLint rules banning `any`,
   non-null assertions, and `@ts-ignore`, plus Convex authz-import
   restrictions), `test:once`, and `verify:hygiene` (forbidden
   `assume {:axiom}` / `//@ assume` grep + `LemmaScript-files.txt` coverage)).
   `.github/workflows/verify.yml` runs `typecheck`, `check`, `verify:hygiene`,
   `verify:kernel`, `verify:z3`, LemmaScript (installs Dafny 4.11.0),
   `verify:quint`, `verify:conformance`, `verify:conformance:selftest`,
   `test:once`, and `build` on every push/PR — a red workflow blocks merges.
   `verify.yml` is also the reusable release gate (`workflow_call`, no
   inputs/secrets): `deploy.yml`/`preview.yml` invoke it before deploying,
   and Bun is pinned to **1.3.14** in verify/deploy/preview.
6. **Conformance (proofs must be implemented in code).** `bun run
   verify:conformance` (`@fablab/verify-conformance`, a standalone internal
   package from `Depyter/fablab-verify-conformance` installed from the
   vendored tarball `vendor/fablab-verify-conformance-0.1.1.tgz`; shim
   `tools/verify-conformance.mjs` + `test/conformance.test.ts`) audits the links between artifacts and code:
   Z3 theorems map to tested TS symbols, verified functions are imported by
   real code with `.dfy` artifacts in sync and no `assume` escape hatches,
   Quint specs are wired into package/CI and simulated (`quint run`, seeded),
   spec constants (workflow edges, seat-holding statuses) match code
   constants, every client endpoint has a test reference or an allowlisted
   reason (`tools/verify-allowlist.json`), and doc-claimed test/state counts
   match `verification/results.json` (refresh with
   `bun run verify:conformance:heavy`). A phase is not done while
   `verify:conformance` is red. The tool's own guarantees are axiomatised
   in `verification/tool-axioms.md` (A1–A24; killing mutants for every FAIL-capable check plus presence axioms for WARN-only checks) and enforced by
   `bun run verify:conformance:selftest` (52 axioms in FabLab: fixture
   killing mutants for every emitted FAIL-capable check, clean/determinism/
   read-only baselines, an injected tautological Z3 fixture proving A5 still
   WARNs, and in-process parser/config/library/manifest/skip/empty/CLI/
   WARN-presence probes) — changes to the tool must keep its axioms green.

## 6. Review rules

1. **Two sub-agent reviews per phase** (parallel): logic/correctness and
   security/policy. Findings are fixed, or explicitly accepted with rationale
   recorded in the progress log. The implementing agent does not grade its
   own work alone.
2. **Self-review the diff** before committing: `git diff --cached --stat` +
   skim every hunk; check for stray debug code, TODOs, generated-file noise,
   and scope creep.
3. **Runtime probes** for any behaviour the team is unsure about (see §3);
   unverified API assumptions are treated as bugs waiting to happen.
4. Reviewers check: org isolation on every query/mutation, DTO privacy
   (no secret/internal fields leak to members/public), guard completeness,
   audit writes on mutations, and whether invariants (§4.5) can be violated
   by any interleaving the handlers allow.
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

## 7. Commit & progress rules

- One logical commit per completed phase (smaller commits for fixes within a
  phase when they are independently meaningful). Message: `feat(<area>): …`
  with a body listing invariants/proofs evidenced.
- A phase is done only when §4.8 gates are green **and** §5/§6 artifacts exist.
- Update `docs/rebuild-progress.md` in the same commit: status checkbox,
  evidence (test counts, proof results, probe results), decisions made,
  questions for the user.
- Intermediary files (`docs/*`, `spec/*`) are committable artifacts, not scratch.

## 8. Lint posture

- The legacy pre-rebuild `convex/` modules and legacy tables have been removed
  (Phase 7 cutover complete). There are no blanket legacy rule downgrades or
  file exemptions for old code.
- `bun run check` / lint are expected to be clean; any remaining warning must
  be fixed or covered by a narrowly justified config change documented in the
  commit. Do not reintroduce broad legacy exclusions.
- `@convex-dev/explicit-table-ids` applies to all rebuilt `convex/` code.
  `@convex-dev/no-process-env` is intentionally **off** for `convex/` because
  environment access is centralized in `convex/lib/config.ts` typed call-time
  getters (which read `process.env` for deployment/test-mode flags, provider
  keys, allowlists, and gates); feature code should use those accessors, not
  raw `process.env`. This is a deliberate, documented config choice, not a
  legacy carry-over.
- `convex/lib/authz.ts` is the intentional wrapper file allowed to import raw
  Convex `query`/`mutation` helpers (the authz wrappers live there).
- `convex/betterAuth/schema.ts` (vendor-generated component schema):
  duplicate-index rule off because indexes mirror the adapter's query patterns.
- Generated outputs (`routeTree.gen.ts`, `convex/_generated/`,
  `convex/betterAuth/_generated/`, `.cloudflare/`, `docs/**/*.svg`) are
  lint-excluded; fix generators, not outputs.
