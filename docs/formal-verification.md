# Formal Verification for TypeScript / Convex — Research & Plan for FabLab

> **Question:** Which formal verification methods exist for TypeScript, and how do we apply them to formally verify our Convex backend code?
> **Date:** 2026-12-20 · **Status:** 2026-12-21 — the rebuild is complete through Phase 7 on `rebuild/backend-v2`; the pure kernel, Z3/LemmaScript proofs, Quint protocol specs (Phase 1–7), fast-check properties, and `convex-test` integration suite below are implemented.
> **Companions:** [`docs/archive/legacy-backend.md`](archive/legacy-backend.md) (archived pre-rebuild layout + issue register), [`docs/system-diagram.md`](system-diagram.md) (current architecture and completed rebuild blueprint), [`convex/README.md`](../convex/README.md) (current backend guide)
> **Tool versions checked on npm, 2026-12-20:** `fast-check@5.0.1`, `lemmascript@0.6.24`, `quint@0.35.0`. Verification commands are wired into `package.json`; CI installs Dafny (`verify:lemma`) and runs Quint via `bunx` (`verify:quint`), while Z3 is the `z3-solver` devDependency (`verify:z3`).

---

## 0. Executive answer

**You cannot formally verify the whole Convex backend as-is with any maintained tool.** There is no mature verifier for arbitrary TypeScript + a database framework + async I/O. What you _can_ do — and what production systems (e.g. AWS Cedar) actually do — is verify in three layers, and make the unverified remainder as thin as possible:

| Layer                    | What is verified / checked                                                                                               | Method                                                                                                                                                          | Strength                                                                         |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| **1. Pure kernel**       | Pricing, workflow transitions, availability overlap, stock math, money splitting — pure functions, no DB, no async       | **Proof**: Dafny (compiled to JS or used as reference model) or LemmaScript (annotated TS → Dafny/Lean)                                                         | ✅ Proof for _all_ inputs (within stated preconditions)                          |
| **2. Stateful protocol** | Booking lifecycle, workshop capacity, stock ledger, file lifecycle, chat membership — behaviour over sequences of events | **Model checking**: a Quint/TLA+ spec, exhaustively checked against invariants; then **model-based testing** replaying spec traces against the real Convex code | ✅ Proof for the _model_ (bounded/small instances); strong evidence for the code |
| **3. Convex handlers**   | Thin mutations/queries that call Layer-1 kernel + Layer-2 protocol steps                                                 | `convex-test` + **fast-check** stateful model tests; exhaustive auth-matrix tests (finite actor×endpoint space)                                                 | 🧪 Testing — very strong when the space is finite/small, not a proof             |

The rebuilt architecture in `system-diagram.md` implements exactly the shape this needs: a pure `shared/` kernel (Layer 1), an explicit lifecycle engine and protocol specs (Layer 2), and thin handlers (Layer 3). Formal verification is the reason to keep that shape.

**What no tool will prove for you** (trust assumptions, §6): Convex platform atomicity/OCC, Better Auth / Presence / Resend components, Google/Resend/OpenAI externals, and React UI timing.

---

## 1. Why stock TypeScript verification doesn't directly apply to Convex

1. **TypeScript's type system is unsound by design** (Microsoft lists a sound type system as a non-goal). `strict` + `noUncheckedIndexedAccess` close some holes; `as` casts and array covariance remain. Types are evidence, not proof.
2. **Convex handlers are effectful framework code**: `ctx.db`, `ctx.auth`, `ctx.storage`, `ctx.scheduler`, OCC transaction retries, scheduled/async actions, external HTTP. No TS verifier models Convex semantics. Dafny/LemmaScript also only accept a **pure subset** (no real `await`, no I/O).
3. **Numbers**: JS `number` is a float64; verifiers model it as exact integers/reals. The pre-rebuild floating-point money math was outside the model. The rebuilt kernel uses **integer centavos** with safe-integer bounds enforced at the boundary (all intermediates < 2⁵³); quantities use integer milli-units.
4. **String/timezone APIs** (`Intl.DateTimeFormat` in `zonedTime.ts` / `presets/fablab/labTime.ts`) are environment behaviour, not portable math. Model fixed-offset day math as epoch arithmetic for proofs; test the IANA `Intl` integration separately (DST gap/overlap cases are covered in `shared/schedule.test.ts`/`shared/zonedTime.test.ts`, and the Convex isolate's `Intl`/`TextDecoder`/`BigInt` support was runtime-probed).

Consequence: verify the _kernel and the protocol_, keep handlers thin enough that `convex-test` stateful testing covers the glue.

---

## 2. Tool landscape (what exists, December 2026)

### 2.1 Proof of pure functions

| Tool                                                         | Idea                                                                                                                                                                     | Maturity                                                                                                    | Fit for FabLab                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Dafny** (→ JS/C#/Java/Go)                                  | Write code + `requires`/`ensures` in a verification-aware language; Z3 proves it; compile to JS and call from TS                                                         | Mature (4.11.0, Aug 2025); slow-moving                                                                      | ✅ Best for a small money/protocol kernel. Caveats: generated JS has no types/exports (hand-written wrapper needed), runtime not proof-checked, **preconditions are not checked in generated JS** — enforce with branded types + runtime validators at the wrapper. Alternative: prove in Dafny, ship idiomatic TS, **differential-test** TS vs compiled Dafny with fast-check (the Cedar pattern) |
| **LemmaScript**                                              | Annotate ordinary TS with `//@ requires/ensures/invariant`; toolchain translates TS → Dafny or Lean 4 and proves the translation; ship the TS unchanged                  | **Tech preview** (npm 0.6.24; mostly one developer; case studies incl. Hono security fixes, bill-splitting) | ⚠️ Most attractive UX, highest trust caveat: you trust the translator, and its `number` model is unbounded integers (fine for centavos/counts; wrong for floats). Pure subset only — no real `await`. Spike it timeboxed; pin version; keep tests regardless                                                                                                                                       |
| **theoremts**                                                | `requires()/ensures()` as plain TS calls, proved by Z3 (WASM), stripped at runtime                                                                                       | Very new, tiny traction (~4★, hundreds of downloads/mo per SpecCraft, Sep 2026)                             | 🧪 Spike only. Same pure-function niche as LemmaScript with far less evidence                                                                                                                                                                                                                                                                                                                      |
| **Thales**                                                   | Compiles a strict TS subset (no mutation/classes/async) to Lean 4                                                                                                        | New (Apr 2026, ~66★)                                                                                        | 🧪 Watchlist. Lean proofs are stronger but harder to automate than Dafny                                                                                                                                                                                                                                                                                                                           |
| **Direct Z3** (`z3-solver` npm, official WASM bindings)      | Hand-encode functions/properties as SMT and ask Z3 for counterexamples                                                                                                   | Mature solver; encoding is manual                                                                           | ✅ Useful for _checking properties of encodings_ (e.g. “is this pricing formula ever negative?”) but a hand-written encoding can drift from the TS — prefer Dafny/LemmaScript generation or differential tests                                                                                                                                                                                     |
| **F\*** / **Lean 4** (direct)                                | Prove code in the proof language itself; F* can extract to OCaml/F#/JS (experimental paths), Lean has no official JS backend (e.g. Lasm compiles Lean → Wasm, brand new) | Mature research languages, steep learning curve                                                             | ❌ Overkill for this app unless the kernel grows safety-critical. Dafny hits the same niche with faster automation                                                                                                                                                                                                                                                                                 |
| Refined TypeScript (2016), Gillian-JS (ES5), esverify (2016) | Historical/research verifiers                                                                                                                                            | Unmaintained or ES5-only, no releases                                                                       | ❌ Do not adopt                                                                                                                                                                                                                                                                                                                                                                                    |

Escape-hatch warning: Dafny `assume {:axiom}` and LemmaScript `//@ assume` silently pass proofs. CI must fail on audit findings / `assume` occurrences, not just exit codes. Specs can also be **too weak** (a proof of the wrong property) — a human must read the invariants.

### 2.2 Model checking stateful protocols

| Tool                                  | Idea                                                                                                                                                                                                                                                                                                                                                                                                                              | Maturity                                               | Fit for FabLab                                                                                                                                                                                                            |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Quint** (+ Apalache / TLC backends) | Executable spec language (TLA+ fragment) with JS-like syntax, simulator, `quint verify` (Apalache = bounded SMT model checking → Z3, default ≤10 steps; TLC = exhaustive explicit-state on small instances). **Model-based testing**: generate ITF traces from the spec, replay them against the implementation in `convex-test`, assert state equivalence. Trace validation: check logged implementation traces against the spec | Production-used (Informal Systems; npm `quint` 0.35.0) | ✅ **Recommended for Layer 2.** Perfect for: project lifecycle + side effects, workshop last-seat races, stock allocate/restore, file lifecycle, chat membership. Small instances (2–3 actors/projects) keep TLC feasible |
| **TLA+** directly                     | The original. Quint specs compile to TLA+                                                                                                                                                                                                                                                                                                                                                                                         | Very mature, painful syntax/toolbox                    | Use only via Quint unless you enjoy pain                                                                                                                                                                                  |
| Alloy / Spin                          | Relational / process model checkers                                                                                                                                                                                                                                                                                                                                                                                               | Mature niches                                          | Alternative modelling styles; Quint's TS-adjacent syntax + MBT story fits this codebase better                                                                                                                            |

Model checking proves the **spec**, not the shipped code. The bridge to code is MBT (spec traces → replay in `convex-test`) and/or trace validation (log `domainEvents` from the rebuild's outbox, check traces conform). Neither is a proof of the code — but they catch model↔code drift continuously in CI.

### 2.3 Symbolic execution / fuzzing (bug-finding, not proof)

| Tool                       | Idea                                                                                                                             | Fit                                                                                                                                                                                     |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ExpoSE** (Jalangi2 + Z3) | Dynamic symbolic execution for Node JS; auto-generates path-covering tests                                                       | Would need a bespoke harness mocking `ctx.db`; regex-focused research tool. Low ROI here                                                                                                |
| **Gillian-JS**             | Separation-logic verification, ES5 only, research platform                                                                       | ❌                                                                                                                                                                                      |
| **fast-check**             | Property-based testing: random inputs + shrinking; stateful model-based testing with commands; async scheduler for race sampling | ✅ **Recommended for Layer 3** (not a proof — sampled). Mature (v5.x), already the de-facto standard. Finds bugs like rounding/one-cent and last-seat races with shrunk counterexamples |
| Jazzer.js / fuzzers        | Coverage-guided fuzzing for crashes/injection                                                                                    | Optional for parsers (webhook payloads, file metadata)                                                                                                                                  |
| Bombadil                   | Property-based UI clicking against temporal properties in a real browser                                                         | Optional for frontend flows (double-submit etc.); sampled, not exhaustive                                                                                                               |

### 2.4 Type-level & runtime discipline (cheap, everywhere)

- `strict` + `noUncheckedIndexedAccess`; lint-fail on new `as`/`any`/`@ts-ignore` (treat a new cast like a deleted test — agents will otherwise “fix” errors by casting).
- Branded types for money (`Cents`), ids, epoch-ms — only constructible via checked constructors; this is how Layer-1 preconditions get enforced at TS boundaries.
- Convex validators (already the house style) remain the runtime boundary; keep them strict (real enums, non-negative numbers) so invalid states are unrepresentable at insert time.
- Mutation testing (Stryker) optionally, to measure whether the property suites actually bite.

---

## 3. Mapping to this codebase

### Layer 1 — pure kernel candidates (prove)

In the rebuilt backend these live in `shared/` as pure modules (FabLab-specific rules in `shared/presets/fablab/`), imported by both `src/` and `convex/`. Verifiable units:

| Unit                                                                                          | Properties to prove (for all inputs, under preconditions)                                                                                                                                                    |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `shared/pricingEngine.ts` / `shared/money.ts` (integer centavos, basis points, round-half-up) | total = setup + time + material; every component ≥ 0; WORKSHOP flat amount respected; variant lookup deterministic; **invoice = Σ lines** when composed; discount/deposit/tax bounds (Z3 + LemmaScript)      |
| `shared/schedule.ts` / `shared/zonedTime.ts` / `shared/presets/fablab/labTime.ts`             | minute/hour/day conversions exact for safe-integer inputs; duration ≥ 0 iff end > start; zoned recurrence spacing, DST gap/overlap policies, fixed-offset day bounds contain every instant                   |
| `shared/workflowEngine.ts` / `shared/presets/fablab/workflow.ts`                              | For every `(type, from, to)` pair: allowed ⇔ in graph; graph matches documented lifecycle; guards/actors evaluated deterministically; no undefined transition                                                |
| `shared/availability.ts`                                                                      | Half-open interval overlap is symmetric & correct; quantity pools (`canFitQuantity`/peak usage) respect capacity; booking accepted only when no overlap and weekday allowed                                  |
| `shared/ledger.ts`                                                                            | `applyStockMovement`: `newStock = stock + delta` with non-negative result; status derived correctly for all `(stock, threshold)` pairs; idempotent reference/audit diffs                                     |
| `shared/policy.ts`                                                                            | `evaluatePolicy` total over finite role × status × relationship × action matrix (exhaustively enumerated); suspension/role invariants                                                                        |
| `shared/media.ts` / `shared/webhook.ts` / `shared/ical.ts` / `shared/csv.ts`                  | magic-byte MIME sniffing; all-results moderation aggregation; fail-closed eligibility; HMAC signing/constant-time verification/SSRF URL validation; RFC 5545/4180 output shape; formula-injection mitigation |
| `shared/verified/basisPoints.ts`                                                              | LemmaScript→Dafny: `applyBasisPoints` ≤ amount and ≥ 0; `taxExclusiveCents` ≥ 0 for validated inputs (`shared/verified/basisPoints.dfy` committed)                                                           |

### Layer 2 — protocol spec (Quint, model-check + MBT)

The rebuild wrote one Quint protocol spec per phase; all live in `spec/`:

- **Specs:** `spec/phase1-protocol.qnt` (tenancy/authz/invitations/bans), `spec/phase2-protocol.qnt` (registrations, stock ledger, file gateway), `spec/phase3-bookings.qnt` (bookings lifecycle, payments, stock/seats), `spec/phase4-protocol.qnt` (comms + notify queue/reminders), `spec/phase5-protocol.qnt` (registration ops, transfers, visibility), `spec/phase6-protocol.qnt` (payment intents, preferences/announcements, webhooks), and `spec/phase7-protocol.qnt` (legacy backfill/reconciliation cutover protocol + occurrence reschedule/cancel outbox).
- **State/actions/invariants:** each spec models its phase's finite protocol state and nondeterministic actor/role actions with the invariant set from `system-diagram.md` (capacity, stock ≥ 0, invoice = Σ frozen lines, paid/claimed guards, flagged never claimable/servable, membership/auth gates, terminal thread archival, idempotent reconciliation).
- **Verification:** `bun run verify:quint` runs Quint TLC exhaustive checks for the Phase 1–7 specs (including the cutover protocol; its migration tooling was executed then deleted). Specs are the shared design model — when a counterexample exposes a bug, fix the code or intentionally revise the spec, never silently weaken an invariant.

### Layer 3 — Convex handlers (test hard)

- Keep handlers **thin**: authz wrapper → validate → pure kernel call → protocol step → emit event. Anything logic-heavy in a handler is a Layer-1/2 candidate in disguise.
- `convex-test` integration suite lives in `test/` (Phase 1–7 API/authz/integration tests + domain suites) alongside **fast-check stateful/property model tests**: a tiny in-memory TypeScript reference model of protocol invariants; fast-check stateful-style/generated scenarios exercise capacity, stock, pricing, availability, and policy over the implemented handlers. MBT trace replay from Quint remains an optional extension beyond the current TLC model checks.
- **Exhaustive auth matrix:** `shared/policy.test.ts` enumerates the finite policy matrix; `test/*.test.ts` cover anonymous, wrong-org, suspended, non-member, owner/assignee, and staff-tier cases through `convex-test`, regressing the pre-rebuild chat-membership and ban-enforcement P0s.
- Frontend: Bombadil only if double-submit/timing bugs become a concern; not part of backend verification.

---

## 4. Adoption plan (executed through the rebuild)

The plan below was carried out during Phases 0–7; it is retained as a record of how the verification rig was built.

**Phase A — baseline on the pre-rebuild code (completed)**

1. Added `fast-check` (devDependency) and wrote properties for pure functions: pricing totals/non-negativity, workflow graph totality, overlap symmetry, lab-day bounds. Known pre-rebuild invariant violations were documented rather than hidden; fixing them became part of the rebuild.
2. Added a stateful fast-check model test for workshop capacity + lifecycle over `convex-test`; the harness was reused by later phases.
3. Enabled `noUncheckedIndexedAccess`; lint rejects new `as`/`any`.

**Phase B — rebuild kernel with proofs (completed)**
4. Redesigned pricing to **integer centavos** in `shared/` (`money.ts`, `pricingEngine.ts`) and all money fields in the schema.
5. Encoded money/time invariants in `verification/z3-proofs.mjs` (T1–T5; `unsat` = proved over integer specifications) and linked the TS implementation via property tests.
6. Added **LemmaScript→Dafny** proofs for the money-critical rounding functions (`shared/verified/basisPoints.ts`, generated `.dfy` committed, additions-only proof edits; `LemmaScript-files.txt` tracks the file). The translator + Dafny/Z3 remain trusted; LemmaScript is pinned at `lemmascript@0.6.24` in CI.

**Phase C — protocol specs in Quint (completed)**
7. Wrote one Quint spec per phase (`spec/phase1-protocol.qnt` … `spec/phase7-protocol.qnt`) modeling each phase's cross-entity state, actions, and invariants; ran TLC model checking via `bun run verify:quint` (all Phase 1–7 specs in CI).
8. Fast-check property/model tests provide high-throughput sampled checks in `test/` and `shared/*.test.ts`; Quint MBT trace replay and trace validation against logged `domainEvents` remain optional extensions beyond the current checks.

**Phase D — hardening (completed)**
9. Exhaustive policy/auth matrices (`shared/policy.test.ts`, authz cases per endpoint in `test/`), invariant-named failures, and proof/spec-as-asset review discipline (see [`docs/rules.md`](rules.md) §5). Optional future work: mutation testing (Stryker) on `shared/`.

---

## 5. Decision matrix

| Need                                     | Tool                                                                     | Proof?                                    | Cost    | Verdict                                      |
| ---------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------- | ------- | -------------------------------------------- |
| Money/pricing correctness                | Z3 spec proofs + LemmaScript→Dafny + property tests                      | Proof of spec/translation; tested link    | Medium  | ✅ Adopted (Phase B)                         |
| Pure TS functions, in place              | LemmaScript                                                              | Proof of translation (trusted translator) | Low–Med | ✅ Adopted for `shared/verified/` (Phase B)  |
| Lifecycle/capacity/stock protocol design | Quint + TLC/Apalache                                                     | Proof of model (bounded/small)            | Medium  | ✅ Adopted, Phase 1–7 specs (Phase C)        |
| Spec↔code drift                          | Fast-check property/stateful tests in `convex-test`; optional MBT traces | No (testing)                              | Medium  | ✅ Tests adopted; MBT optional               |
| Whole-handler correctness                | — (none exists)                                                          | —                                         | —       | Thin handlers + exhaustive/integration tests |
| Race hunting in async code               | fast-check scheduler (sampled) / Bombadil (UI)                           | No                                        | Low     | ✅ fast-check adopted                        |
| Authz policy                             | Exhaustive matrix tests; Cedar only if policy complexity grows           | Model proved (Cedar)                      | High    | ✅ Matrix adopted; ⏸ Defer Cedar             |
| Symbolic execution of JS                 | ExpoSE/Gillian                                                           | Partial proofs (research)                 | High    | ❌ Skip                                      |

---

## 6. Trust assumptions (what remains unproven — explicitly)

- Convex platform: mutation atomicity, OCC, scheduler, storage durability, isolate runtime (`Intl` tzdata/`TextDecoder`/`BigInt` were runtime-probed on the real deployment).
- Components: `betterAuth`, `rateLimiter`, `resend` internals (their own codebases; verify only your usage). Chat presence is app-owned (`commsPresence` table), not a component.
- Externals: Google OAuth, Resend delivery, OpenAI moderation _correctness_ (we verify plumbing/policy, never that the classifier is right).
- Translators/compilers: LemmaScript TS→Dafny translation, Dafny compiler + runtime, Z3 itself, Quint/TLC, `tsc`.
- The **specs/invariants themselves** — proofs prove the code matches the spec; only humans judge whether the spec is the right requirement (“conserves ≠ correct”).

---

## 7. Sources

- LemmaScript — <https://github.com/midspiral/LemmaScript> (tech preview; Dafny/Lean backends, CI workflow)
- Dafny JS integration — <https://dafny.org/latest/DafnyRef/integration-js/IntegrationJS>
- “Formal verification in TypeScript: what you can prove in 2026” (Dbggr, Nov 2026) — worked Dafny bill-split proof, boundary-wrapper pattern, tool maturity table: <https://dbggr.dev/articles/formal-verification-typescript>
- SpecCraft TS formal-methods guides (fast-check, Bombadil, LemmaScript, other tools; Sep 2026) — <https://speccraft.io/typescript-formal-methods/other-ts-tools>
- Quint docs — model checking (Apalache/TLC) <https://quint.sh/docs/model-checkers>; model-based testing & trace validation <https://quint.sh/docs/model-based-testing>
- AWS Cedar formal model + differential testing pattern — <https://aws.amazon.com/blogs/opensource/lean-into-verified-software-development/>
- ExpoSE (dynamic symbolic execution for JS) — <https://github.com/ExpoSEJS/ExpoSE>; Gillian-JS (ES5 research verifier) — <https://github.com/GillianPlatform/Gillian>
- Convex testing (`convex-test`) — <https://docs.convex.dev/testing/convex-test>

_Bottom line: prove the money and the state machine, model-check the booking protocol, and test everything else exhaustively where the space is finite. Anyone promising a one-button proof of the whole Convex backend is selling something._

---

## 8. Implementation status (Phases 0–7 complete, branch `rebuild/backend-v2`)

The generic kernel is implemented in `shared/` — pure functions only, no DB/UI/clocks; deployment-specific rules live in `shared/presets/fablab/`:

| Module                                                                                                                                                                                                                      | Contents                                                                                                                                                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `shared/money.ts`                                                                                                                                                                                                           | Integer centavos/rounding (`assertCents`, `unitToMinutes`, variant resolution, basis-point helpers)                                                                                                                                        |
| `shared/pricingEngine.ts`                                                                                                                                                                                                   | Generic price books: flat/time items + variants, material lines (integer milli-quantities), discount/deposit/tax, coupons, allocation — exact centavos                                                                                     |
| `shared/availability.ts`                                                                                                                                                                                                    | Half-open overlap, conflicts, weekday gate, quantity-pool capacity (`canAccept`/`remainingCapacity`/`canFitQuantity`)                                                                                                                      |
| `shared/schedule.ts`, `shared/zonedTime.ts`                                                                                                                                                                                 | Recurrence expansion (daily/weekly/monthly/yearly, count/until/exdates), opening hours, blackouts, buffers, IANA/DST gap & overlap policies                                                                                                |
| `shared/workflowEngine.ts`                                                                                                                                                                                                  | Data-driven workflow definitions: validation, reachability, transitions, guards/actors/effects/compensations                                                                                                                               |
| `shared/policy.ts`                                                                                                                                                                                                          | Total role × relationship × action authorization policy matrix                                                                                                                                                                             |
| `shared/ledger.ts`                                                                                                                                                                                                          | Stock ledger math, derived stock status, idempotent reference handling, audit diffs                                                                                                                                                        |
| `shared/media.ts`, `shared/forms.ts`, `shared/notifications.ts`, `shared/platformConfig.ts`, `shared/webhook.ts`, `shared/ical.ts`, `shared/csv.ts`, `shared/checkin.ts`, `shared/feedback.ts`, `shared/paymentProvider.ts` | Media sniffing/moderation aggregation, form validation, reminder/quiet-hours/backoff/idempotency, config/feature flags, HMAC webhook signing + SSRF URL validation, iCal, CSV, check-in codes, feedback validation, payment-intent helpers |
| `shared/presets/fablab/`                                                                                                                                                                                                    | FabLab-specific lab time (Asia/Manila names), WORKSHOP/FABRICATION workflow graphs, legacy-compatible pricing incl. self-service setup-fee waiver                                                                                          |
| `shared/verified/basisPoints.ts`                                                                                                                                                                                            | LemmaScript-annotated, Dafny-verified rounding functions (`applyBasisPoints`, `taxExclusiveCents`) + committed `.dfy` artifacts                                                                                                            |

**Verification artifacts and commands:**

- `bun run verify:kernel` — pure-kernel unit tests + exhaustive finite checks (workflow graphs, policy matrix, weekday gates) + seeded fast-check property tests (bounds, decomposition, allocation/refund, overlap symmetry, recurrence spacing, DST cases).
- `bun run verify:z3` — specification proofs (`verification/z3-proofs.mjs`, official `z3-solver`): **T1** discount ≤ subtotal, **T2** deposit+balance=total≥0, **T3** lab-day bounds contain every instant, **T4** overlap symmetry, **T5** inclusive-tax carve-out bounds. Each is `unsat` (proved over the integer specification); TS implementations are linked by property tests.
- `bun run verify:lemma` — LemmaScript→Dafny proof of `shared/verified/basisPoints.ts` (generated `.dfy` + `.dfy.gen` committed; CI installs Dafny 4.11.0). Methods are labelled honestly: proved vs exhaustively checked vs property-tested.
- `bun run verify:quint` — Quint/TLC model checking for protocol specs in `spec/` (Phase 1–7). Specs model capacity, lifecycle, stock, files, payments, comms/notify, and cutover invariants.
- `bun run test:once` — full Vitest suite: `shared/` kernel tests, `test/` `convex-test` integration suites covering Phase 1–7 endpoints/authz/invariants, and calendar/UI-domain tests. Phase 7 integration tests cover the new gap endpoints (session/role context, gateway claims, public catalog DTOs, occurrence cascades, booking detail/line/payment compatibility, chat pagination/attachments/presence, calendar queries, Resend delivery, text moderation action).
- `bun run check` / `bun run build` / `bunx convex dev --once` — repo gates; `.github/workflows/verify.yml` runs kernel tests, Z3, LemmaScript (Dafny), and Quint on every push/PR.

**Kernel decisions encoded (revisit if product disagrees):** self-service waives setup fee; time/material/discount/deposit rounding is round-half-up to nearest centavo; `claimed` is not terminal for fabrication (can revert to `paid`); cancelled/rejected can reactivate to `pending`; recurrence `count` applies before `exdates` removal; weekly recurrence anchored to the first occurrence's week; capacity 0 = closed; unknown project types/workflows throw (no silent fallback); flags/effects are caller-supplied and Phase 1+ wrappers supply them truthfully from DB state.

**Runtime caveats verified empirically (2026-12-20, temporary probe on the real deployment, removed after use):** the Convex isolate has full `Intl` tzdata (DST offsets/gap/overlap; `Asia/Manila` +480), `TextDecoder`, and `BigInt`; heavy kernels are sub-millisecond in-isolate. Remaining honest limits: Z3 proves encoded specs (linked to TS by property tests); LemmaScript is tech-preview pinned at 0.6.24 with the translator/Dafny/Z3 trusted; fast-check is sampled. The Phase 7 backfill/reconciliation tooling was temporary: it ran on dev (8 projects / 3,897,000 cents reconciled exactly; second run idempotent), reported pre-existing legacy dangling refs for manual follow-up, and was deleted after cutover — no migration code remains.
