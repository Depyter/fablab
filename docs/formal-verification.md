# Formal Verification for TypeScript / Convex — Research & Plan for FabLab

> **Question:** Which formal verification methods exist for TypeScript, and how do we apply them to formally verify our Convex backend code?
> **Date:** 2026-12-20 · **Companions:** [`convex/backend.md`](../convex/backend.md) (as-is layout + issue register), [`docs/system-diagram.md`](system-diagram.md) (target rebuild architecture)
> **Tool versions checked on npm, 2026-12-20:** `fast-check@5.0.1`, `lemmascript@0.6.24`, `quint@0.35.0`. Dafny/Z3/Quint CLIs are **not** installed in this repo yet.

---

## 0. Executive answer

**You cannot formally verify the whole Convex backend as-is with any maintained tool.** There is no mature verifier for arbitrary TypeScript + a database framework + async I/O. What you _can_ do — and what production systems (e.g. AWS Cedar) actually do — is verify in three layers, and make the unverified remainder as thin as possible:

| Layer                    | What is verified / checked                                                                                               | Method                                                                                                                                                          | Strength                                                                         |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| **1. Pure kernel**       | Pricing, workflow transitions, availability overlap, stock math, money splitting — pure functions, no DB, no async       | **Proof**: Dafny (compiled to JS or used as reference model) or LemmaScript (annotated TS → Dafny/Lean)                                                         | ✅ Proof for _all_ inputs (within stated preconditions)                          |
| **2. Stateful protocol** | Booking lifecycle, workshop capacity, stock ledger, file lifecycle, chat membership — behaviour over sequences of events | **Model checking**: a Quint/TLA+ spec, exhaustively checked against invariants; then **model-based testing** replaying spec traces against the real Convex code | ✅ Proof for the _model_ (bounded/small instances); strong evidence for the code |
| **3. Convex handlers**   | Thin mutations/queries that call Layer-1 kernel + Layer-2 protocol steps                                                 | `convex-test` + **fast-check** stateful model tests; exhaustive auth-matrix tests (finite actor×endpoint space)                                                 | 🧪 Testing — very strong when the space is finite/small, not a proof             |

The rebuild plan in `system-diagram.md` already creates exactly the shape this needs: a pure `shared/` kernel (Layer 1), an explicit lifecycle engine (Layer 2), and thin handlers (Layer 3). Formal verification is the reason to keep that shape.

**What no tool will prove for you** (trust assumptions, §6): Convex platform atomicity/OCC, Better Auth / Presence / Resend components, Google/Resend/OpenAI externals, and React UI timing.

---

## 1. Why stock TypeScript verification doesn't directly apply to Convex

1. **TypeScript's type system is unsound by design** (Microsoft lists a sound type system as a non-goal). `strict` + `noUncheckedIndexedAccess` close some holes; `as` casts and array covariance remain. Types are evidence, not proof.
2. **Convex handlers are effectful framework code**: `ctx.db`, `ctx.auth`, `ctx.storage`, `ctx.scheduler`, OCC transaction retries, scheduled/async actions, external HTTP. No TS verifier models Convex semantics. Dafny/LemmaScript also only accept a **pure subset** (no real `await`, no I/O).
3. **Numbers**: JS `number` is a float64; verifiers model it as exact integers/reals. Float money math (current `project-pricing.ts` uses ₱ floats + division) is outside the model. **Fix first: integer centavos**, with safe-integer bounds enforced at the boundary (all intermediates < 2⁵³).
4. **String/timezone APIs** (`Intl.DateTimeFormat` in `lab-time.ts`) are environment behaviour, not portable math. Model LabTime as fixed UTC+08:00 epoch arithmetic for proofs; test the `Intl` integration separately.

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

Today these live in `src/lib/` (150–340 lines each) and are imported by Convex — the rebuild moves them to `shared/` pure modules. Verifiable units:

| Unit                                                       | Properties to prove (for all inputs, under preconditions)                                                                                                              |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pricing.derivePricingFromSchema` (redesigned to centavos) | total = setup + time + material; every component ≥ 0; WORKSHOP flat amount respected; variant lookup falls back deterministically; **invoice = Σ lines** when composed |
| `pricing.unitToMinutes` / duration conversions             | minute/hour/day conversions are exact for safe-integer inputs; duration ≥ 0 iff end > start                                                                            |
| Money split/format helpers                                 | shares sum exactly to total, differ ≤ 1 cent (the classic Dafny example — directly relevant if deposits/installments are ever split)                                   |
| `workflow.isValidTransition` + transition table            | For every `(type, from, to)` pair: allowed ⇔ in graph; graph is exactly the §7 state machine in `system-diagram.md`; no self-transition except defined no-ops          |
| `availability.overlaps` / `availableDays`                  | Half-open interval overlap is symmetric & correct; a booking is accepted iff no overlap on chosen timeline and weekday allowed                                         |
| Stock derivation (`resolveMaterialStatus` successor)       | `newStock = stock + prev − next` with precondition `stock + prev ≥ next` ⇒ `newStock ≥ 0`; status correct for all (stock, threshold) pairs                             |
| `labTime` day bounds (epoch model, fixed +08:00)           | `startOfDay(t) ≤ t < startOfDay(t)+86400000`; bounds monotonic; add-days/week/month then start-of-day round-trips                                                      |

### Layer 2 — protocol spec (Quint, model-check + MBT)

Write **one** Quint spec for the booking protocol before/while rebuilding handlers:

- **State:** projects (status, owner, maker), lines/schedule windows, session seats (`used ≤ capacity`, `used == count(active bookings)`), material stock + ledger, payments/receipts, file records (status, moderation), threads/membership.
- **Actions:** `createProject`, `transition`, `bookWorkshop`, `reschedule`, `cancelSession`, `allocateMaterial`, `restoreMaterial`, `recordPayment`, `uploadFile`, `moderateFile`, `claimFile`, `purgeOrphans`, `sendMessage`, `archiveThread`, with nondeterministic actor/role picks.
- **Invariants:** the §7 list in `system-diagram.md` (capacity, stock ≥ 0, invoice = Σ frozen lines, `paid` ⇒ receipt exists, flagged ⇒ never claimed, non-member client ⇒ never reads/posts, terminal ⇒ thread archives). Check with TLC on tiny instances (2 users, 1 session capacity 2, 2 materials) + Apalache bounded runs; then generate MBT traces and replay through `convex-test`.

Expect the spec to **find design bugs before code exists** — e.g. “reschedule into a full session” and “cancel session with a paid attendee” are exactly the current P1s; in the spec they become either forbidden actions or explicit invariant violations to design around.

### Layer 3 — Convex handlers (test hard)

- Keep handlers **thin**: authz wrapper → validate → pure kernel call → protocol step → emit event. Anything logic-heavy in a handler is a Layer-1/2 candidate in disguise.
- `convex-test` (already `^0.0.41` in devDeps, suite in `test/`) + **fast-check stateful model tests**: a tiny in-memory TypeScript reference model of the protocol; generate random command sequences (actors × actions), replay against both model and `convex-test` instance, assert observable-state equivalence after every step. This is the everyday stand-in for Layer-2 MBT until Quint traces land.
- **Exhaustive auth matrix:** endpoints × {anon, client-owner, client-other, maker-assignee, maker-other, admin, banned} × {member, non-member} is finite — enumerate it as generated tests. This directly regresses the current chat-membership and ban-enforcement P0s.
- Frontend: Bombadil only if double-submit/timing bugs become a concern; not part of backend verification.

---

## 4. Recommended adoption plan

**Phase A — now, on current code (cheap, finds real bugs)**

1. Add `fast-check` (devDependency). Write properties for existing pure fns: pricing totals/non-negativity, workflow graph totality, `overlapsTimeRange`, lab-day bounds. _Expect failures_ — current code has known invariant violations (reschedule overbooking, no-session workshop bookings, float pricing). Fix or file them; don't weaken properties to go green.
2. Add one stateful fast-check model test for workshop capacity + project lifecycle over `convex-test`. This harness is reused by every later phase.
3. Turn on `noUncheckedIndexedAccess`; lint-fail new `as`/`any`.

**Phase B — rebuild kernel (proofs)**
4. Redesign pricing to **integer centavos** in `shared/` (floats make proofs meaningless).
5. Port pricing + workflow + availability + stock rules to **Dafny** as reference implementations; compile to JS; differential-test shipped TS vs Dafny output with fast-check (10k–100k runs in CI). Enforce Dafny preconditions in TS wrappers via branded types + validators. Run `dafny verify` + `dafny audit` in CI; fail on any audit finding/`assume`.
6. Timeboxed **LemmaScript spike** on the same functions (pin version; in-place annotations). Adopt only if it stays green without fighting the toolchain; Dafny-differential remains the fallback. Do not let a tech-preview translator become a production dependency without a maintainer story.

**Phase C — protocol spec (Quint)**
7. Write the booking-protocol Quint spec (§3, Layer 2) _before_ the new handlers; `quint verify` (TLC small instances + Apalache bounds) in CI.
8. MBT: generate ITF traces (`quint run --mbt --n-traces=…`), replay in a `convex-test` driver, assert equivalence. Keep the fast-check stateful model as the high-throughput cousin.
9. Log `domainEvents` (rebuild outbox) so trace validation against the spec is possible in staging.

**Phase D — hardening**
10. Exhaustive auth-matrix, invariant naming in failures, mutation testing (Stryker) on `shared/` only, proof/spec change = review-required (specs are the asset; code follows).

---

## 5. Decision matrix

| Need                                     | Tool                                                           | Proof?                                    | Cost    | Verdict                          |
| ---------------------------------------- | -------------------------------------------------------------- | ----------------------------------------- | ------- | -------------------------------- |
| Money/pricing correctness                | Dafny reference + differential fast-check                      | Proof of reference; tested link           | Medium  | ✅ Adopt (Phase B)               |
| Pure TS functions, in place              | LemmaScript                                                    | Proof of translation (trusted translator) | Low–Med | 🧪 Spike (Phase B)               |
| Lifecycle/capacity/stock protocol design | Quint + TLC/Apalache                                           | Proof of model (bounded/small)            | Medium  | ✅ Adopt (Phase C)               |
| Spec↔code drift                          | Quint MBT traces + fast-check stateful models in `convex-test` | No (testing)                              | Medium  | ✅ Adopt (Phases A/C)            |
| Whole-handler correctness                | — (none exists)                                                | —                                         | —       | Thin handlers + exhaustive tests |
| Race hunting in async code               | fast-check scheduler (sampled) / Bombadil (UI)                 | No                                        | Low     | ✅ fast-check now                |
| Authz policy                             | Exhaustive matrix tests; Cedar only if policy complexity grows | Model proved (Cedar)                      | High    | ⏸ Defer Cedar                    |
| Symbolic execution of JS                 | ExpoSE/Gillian                                                 | Partial proofs (research)                 | High    | ❌ Skip                          |

---

## 6. Trust assumptions (what remains unproven — explicitly)

- Convex platform: mutation atomicity, OCC, scheduler, storage durability.
- Components: `betterAuth`, `presence`, `resend`, `rateLimiter` internals (their own codebases; verify only your usage).
- Externals: Google OAuth, Resend delivery, OpenAI moderation _correctness_ (we verify plumbing/policy, never that the classifier is right).
- Translators/compilers: LemmaScript TS→Dafny translation, Dafny JS compiler + runtime, Z3 itself, `tsc`.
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

## 8. Phase 0 implementation status (2026-12-20, branch `rebuild/backend-v2`)

Phase 0 (generic shared kernel) is implemented in `shared/` — pure functions only, no DB/UI/clocks:

| Module                     | Contents                                                                                                                                                                                 |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shared/labTime.ts`        | Asia/Manila (fixed UTC+08:00) day bounds, keys, weekday                                                                                                                                  |
| `shared/workflow.ts`       | FabLab WORKSHOP/FABRICATION presets (ported from production graphs)                                                                                                                      |
| `shared/workflowEngine.ts` | Generic data-driven workflow definitions: validation (unknown states, terminal-state misuse), reachability warnings, transitions                                                         |
| `shared/pricing.ts`        | Legacy-compatible centavo pricing (`derivePricing`)                                                                                                                                      |
| `shared/pricingEngine.ts`  | Generic price books: flat/time items + variants, material lines (integer milli-quantities), discount/deposit basis points — all exact centavos                                           |
| `shared/availability.ts`   | Half-open overlap, conflicts, weekday gate, capacity (`canAccept`/`remainingCapacity`; capacity 0 = closed)                                                                              |
| `shared/schedule.ts`       | Generic fixed-offset day math, recurrence expansion (daily/weekly/monthly, count/until/exdates, range), opening hours, blackouts, buffers, combined availability check with reason codes |
| `shared/forms.ts`          | Schema-driven form validation with deterministic error codes                                                                                                                             |

**Verification evidence (all green at time of writing):**

- `bun run verify:kernel` — 37 tests pass: unit + exhaustive finite checks (workflow graphs, weekday gate) + seeded property loops + **fast-check** properties (lab bounds, pricing decomposition, discount/deposit bounds, overlap symmetry, recurrence spacing).
- `bun run verify:z3` — machine proofs (`verification/z3-proofs.mjs`, official `z3-solver`): **T1** discount ≤ subtotal, **T2** deposit+balance=total≥0, **T3** lab-day bounds contain every instant, **T4** overlap symmetry. Each is `unsat` (no counterexample exists) over all integer inputs, of the _specification_; the TS implementation is linked by the property tests above. Methods are honestly labelled: Z3 = proof of spec, fast-check/exhaustive = proof-or-strong-test per finite domain, `convex-test` = integration (Phase 1+).
- Strict `tsc` (`--strict --noUncheckedIndexedAccess`) over `shared/` incl. tests: clean. Biome check: clean.
- Full repo suite (`bun run test:once`): 238/240 pass. The 2 failures (`test/chat.test.ts` membership authorization, `test/service.test.ts` booking integration) are **pre-existing on this branch** — Phase 0 changed no production code (only `package.json` devDependencies/scripts), and the chat failure is the known un-awaited `checkRoomMembership` P0 from `convex/backend.md`.

**Decisions encoded in Phase 0 (revisit if product disagrees):** unknown pricing variant falls back to base price; self-service waives setup fee; time/material/discount/deposit rounding is round-half-up to nearest centavo; `claimed` is _not_ terminal for fabrication (can revert to `paid`); cancelled/rejected can reactivate to `pending`; recurrence `count` applies before `exdates` removal; weekly recurrence anchored to the first occurrence's week; capacity 0 = closed; unknown project types throw (no silent FABRICATION fallback).

### Phase 0.5 — Generalized Event Kernel (2026-12-20)

**Architecture rule (confirmed): the kernel is generic; FabLab is a swappable preset pack.** `shared/index.ts` exports only generic modules (`money`, `availability`, `schedule`, `zonedTime`, `workflowEngine`, `pricingEngine`, `forms`, `notifications`, `platformConfig`, `media`, `ledger`). Everything FabLab-specific (`labTime` Manila names, WORKSHOP/FABRICATION workflow graphs, legacy workshop/fabrication pricing incl. the self-service setup-fee waiver) lives in `shared/presets/fablab/` and can be deleted/replaced for another deployment without touching the kernel. Generic helpers previously inside FabLab pricing (`assertCents`, `unitToMinutes`, variant resolution) moved to `shared/money.ts`.

New generic primitives: IANA timezone/DST conversion via Intl (`zonedTime.ts`, incl. gap/overlap policies); yearly recurrence, series overrides, booking-window rules, and a free-slot finder with quantity-pool capacity (`schedule.ts`, `availability.ts`); workflow transition guards/actors/effects/compensations/timers (`workflowEngine.ts`); quantity pricing, coupons, inclusive/exclusive tax, refund tiers, largest-remainder allocation, currency exponents (`pricingEngine.ts`, `money.ts`); conditional/multi-select/phone/text-list forms + cross-field rules (`forms.ts`); reminder times, quiet hours, coalescing buckets, deterministic backoff + idempotency keys (`notifications.ts`); layered config resolution, feature-flag rollout bucketing, quotas, cron next-run, Unicode slugs (`platformConfig.ts`); magic-byte MIME sniffing + any-item moderation aggregation + fail-closed submission gate (`media.ts`); stock-ledger movements, idempotency retention, audit diffs (`ledger.ts`).

Evidence: `bun run verify:kernel` — **59 tests pass** (5 files, incl. DST gap/overlap cases, property tests for allocation/refund bounds). `bun run verify:z3` — **5 theorems proved** (T1–T5, incl. inclusive-tax carve-out bounds). Strict `tsc --noUncheckedIndexedAccess` and Biome over `shared/` + `verification/`: clean. **Runtime caveats — verified empirically 2026-12-20** (temporary probe deployed to the real Convex deployment, exercised via `convex run`, then removed and re-synced; `_generated` unchanged): the Convex isolate has full `Intl` tzdata (`America/New_York` offsets −300/−240 across DST, DST gap shift-forward → 03:00, overlap exactly 3600s apart, `Asia/Manila` +480), plus `TextDecoder` and `BigInt`. Heavy kernels are sub-millisecond at Date.now() resolution in-isolate (5y daily recurrence = 1825 occurrences; Feb-29 cron; slot finder). The first probe also caught a real bug: the original minute-stepping cron capped at ~416 days and failed Feb-29 — rewritten day-based (~2ms local). Fixes landed with the audit: prototype-pollution guard + deep clone in `resolveConfig`, loud horizon error for unbounded recurrence, split-shift/cross-midnight opening hours, ordinal-weekday recurrence, Unicode-preserving slugs, duplicate-occurrence detection in overrides, finder guard exhaustion now throws instead of silently returning null, and `Quote.exponent` from `currencyExponent`. Remaining honest limits: Z3 proves encoded specs (TS linked by property tests, not by proof) — the money-critical `applyBasisPoints`/`taxExclusiveCents` additionally carry **LemmaScript→Dafny proofs of the actual TS translation** (`shared/verified/basisPoints.ts`, generated `.dfy` artifacts committed, `bun run verify:lemma` = 6 verified/0 errors; translator + Dafny/Z3 remain trusted, and LemmaScript is tech-preview — pinned at 0.6.24); fast-check is sampled (finder equivalence now property-tested against brute-force scan on 150 generated scenarios); guards/effects are caller-supplied by design (Phase 1 wrappers must supply them truthfully from DB state). CI enforcement: `.github/workflows/verify.yml` runs `verify:kernel`, `verify:z3`, and `verify:lemma` (installs Dafny 4.11.0) on every push/PR. Full repo suite after time-bomb fixture fixes + scheduled-flush fixes: **268/268 pass, exit 0**.
