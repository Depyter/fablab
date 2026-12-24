# Axioms for the conformance tool itself

The tool lives in the standalone internal repo
`https://github.com/Depyter/fablab-verify-conformance` (private; package
`@fablab/verify-conformance`), vendored into FabLab as the packed tarball
`vendor/fablab-verify-conformance-0.1.0.tgz` (update by packing a release in
that repo and replacing the tarball + dependency path here; pack with
`bun pm pack`). FabLab config is
in `verify-conformance.config.mjs`, shim at `tools/verify-conformance.mjs`
(imports the installed package) — plus `test/conformance.test.ts`,
`bun run verify:conformance`. That claim is only worth making if the tool's
own behaviour is itself pinned down. Packaging proof: `npm test` (or `bun run
demo`) in the standalone repo packs a tarball and runs audit + axioms in a
fresh consumer project (`examples/minimal-project/` there).

These axioms state what the tool must guarantee; `--self-test`
(`bun run verify:conformance:selftest`) builds fixture trees from the
consumer's own files, applies killing mutants, and checks each axiom in
CI. Labels are honest per `docs/rules.md §5`: every axiom below is
**deterministically checked** (fixture mutation or in-process unit probe),
none is sampled. FabLab currently emits **52 axioms**; a minimal consumer
emits 14 (only the generic engine + its configured mutants) plus A14/A15/A20
in its demo. An axiom whose section is unconfigured in a consumer (e.g.
A5 without Z3) is _absent_, never PASS — see A13.

## Engine axioms (emitted for every consumer, in-process + fixture)

| Axiom                           | Statement                                                                                                                                                                                                                                                                                  | Enforced by                                           | Killing mutant / probe                                                                                                                          |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| **A1 Soundness on clean trees** | On an unmutated tree the tool exits 0 and configured core checks PASS. A tool that cries FAIL on good code trains everyone to ignore it.                                                                                                                                                   | self-test clean fixture                               | n/a (baseline)                                                                                                                                  |
| **A3 Absence is failure**       | A missing required artifact is a labelled FAIL (`integrity/artifacts-present`), never a silent pass and never an unlabelled crash.                                                                                                                                                         | required-artifact gate at tool start                  | delete a required spec from fixture                                                                                                             |
| **A4 Determinism**              | Same tree ⇒ byte-identical verdicts. Simulation is seeded (`--seed 42`); static checks sort their outputs.                                                                                                                                                                                 | self-test double run                                  | n/a                                                                                                                                             |
| **A5 No tautology laundering**  | A Z3 "theorem" that is commutativity of its own encoding is WARN-labelled, never counted as evidence about TS code.                                                                                                                                                                        | `z3/t4-nontrivial`                                    | self-test injects a tautological And-commutativity encoding into a fixture copy (the real T4 is a genuine theorem) and asserts WARN with exit 0 |
| **A6 Oracle independence**      | The executed suite (`test/conformance.test.ts`) re-derives expectations from the spec/proof artifacts themselves (parses `.qnt` files, re-states the Dafny floor formula in-test) rather than importing expected values from the tool — a shared bug cannot make both sides agree wrongly. | self-test source probes                               | n/a                                                                                                                                             |
| **A7 Exit-code contract**       | Exit 1 iff ≥1 FAIL; WARN/BLOCKED never change the exit code but are always printed.                                                                                                                                                                                                        | asserted in every self-test case (clean=0, mutants=1) | n/a                                                                                                                                             |
| **A8 Read-only static mode**    | A static run (no `--json`, no `--heavy`) writes nothing into the tree it audits.                                                                                                                                                                                                           | self-test tree-hash comparison                        | n/a                                                                                                                                             |
| **A9 Heavy parsers pinned**     | The heavy-mode output parsers (`PARSERS`) extract exactly the final per-spec TLC state counts (intermediate `Progress(...)` lines must not shift the mapping — the bug actually caught 2026-12-22), vitest file/test counts, and Z3 PASS counts.                                           | in-process synthetic-output probes                    | synthetic Progress+final lines → `[111,222]`                                                                                                    |
| **A10 Config loading**          | No config file ⇒ generic defaults (`required: ["package.json"]`); a malformed JSON config throws (CLI exit 2) instead of being silently ignored.                                                                                                                                           | in-process `loadConfig` probes                        | write `{oops` as config                                                                                                                         |
| **A11 JSON manifest**           | `--json` writes a parseable manifest whose counts match the stdout summary and whose check count equals PASS+FAIL+WARN+BLOCKED.                                                                                                                                                            | spawn CLI with `--json` on fixture                    | n/a                                                                                                                                             |
| **A12 Library/CLI agreement**   | `runAudit()` as a library returns byte-identical per-check verdicts and the same exit code as the spawned CLI on the same tree.                                                                                                                                                            | in-process vs spawn comparison                        | n/a                                                                                                                                             |
| **A13 Skip honesty**            | With z3/lemma/endpoints/docs sections removed from config, those checks are **absent** from the report — never emitted as PASS.                                                                                                                                                            | in-process stripped-config run                        | n/a                                                                                                                                             |
| **A18 Empty inventories fail**  | Configured-but-empty inventories (0 verified fns, 0 Z3 theorems, 0 specs, 0 endpoints) FAIL — never vacuous PASS.                                                                                                                                                                          | in-process run on an empty-inventory fixture          |
| **A19 CLI args contract**       | `--help` exits 0 with Usage; `--version` prints semver; unknown flags, non-integer `--simulate-samples`, and valueless value-flags exit 2 before any audit.                                                                                                                                | in-process `main()` probes                            |
| **A24 WARN-only presence**      | WARN-only checks (`coverage/internal-endpoints`, `docs/heavy-evidence`) emit WARN — present and exit-neutral, never absent, never PASS.                                                                                                                                                    | in-process run on a minimal fixture                   |

## Per-check killing mutants (A2*, configured per consumer)

Each configured mutation must flip exactly its target check to FAIL with
exit 1. FabLab's set (`verify-conformance.config.mjs → selftest.mutations`):

| Axiom     | Target check                          | Mutant                                                                                                     |
| --------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| A2a       | `drift/workflow-edges`                | remove `completed->paid` from phase3 `isEdge`                                                              |
| A2b       | `integrity/no-axioms`                 | append `//@ assume true` to a verified file                                                                |
| A2c       | `docs/stateful-fastcheck-claim`       | remove the fast-check import the docs rely on                                                              |
| A2d       | `docs/quint-state-counts`             | inflate a documented TLC state count vs `results.json`                                                     |
| A2e       | `lemma/verified-linked`               | rename a verified export so nothing imports it under that name                                             |
| A2f       | `z3/theorems-linked`                  | point the T1 theorem map at a nonexistent TS symbol                                                        |
| A2g       | `quint/package-wiring`                | remove a spec filename from the `verify:quint` script                                                      |
| A2g2      | `quint/package-wiring`                | suffix attack: spec path gains `.qnt.bak` (boundary-aware matching)                                        |
| A2h       | `ci/wiring`                           | suffix attack: CI step renamed `verify:z3-disabled`                                                        |
| A2i       | `drift/seat-holding`                  | change a seat-holding status in the Phase-2 spec only                                                      |
| A2j       | `coverage/client-endpoints`           | rename an allowlist key so a client endpoint loses coverage                                                |
| A2k       | `docs/test-counts`                    | `results.json` test counts disagree with docs (other counts kept correct to isolate)                       |
| A2l       | `drift/workflow-edges`                | rename spec relation variable (`src`→`source`): parser must FAIL, not PASS                                 |
| A2l2      | `drift/workflow-edges`                | rename code transitions key: extractor must FAIL, not PASS                                                 |
| A2m       | `quint/simulate`                      | init state violates `status_valid`; seeded simulation must FAIL                                            |
| A2n       | `drift/workflow-edges`                | drift-rule `kind` typo in config: FAIL labelled, not crash/pass                                            |
| A2o       | `docs/heavy-evidence-freshness`       | `results.json` aged to 2000 (numbers otherwise correct)                                                    |
| A2p       | `docs/test-counts` (kernel branch)    | kernel counts wrong in `results.json` (test:once/quint kept correct)                                       |
| A2q       | `lemma/verified-linked`               | both `//@ ensures` of one function removed                                                                 |
| A2r       | `lemma/verified-linked`               | lemma declaration broken in `.dfy` only (signature desync)                                                 |
| A2s       | `lemma/verified-linked`               | lemma declaration broken in `.dfy.gen` only                                                                |
| A2t       | `lemma/verified-linked`               | one `ensures` line removed from `.dfy` only (count desync)                                                 |
| A2u       | `z3/theorems-linked` (test-link path) | mapped symbol removed from all tests (definition intact)                                                   |
| A2w       | `coverage/client-endpoints`           | suffix attack: only `api.auth.getCurrentUserXYZ` string exists, allowlist key removed (word-boundary refs) |
| A2x       | `ci/wiring`                           | CI step disabled with `if: false` (text still present)                                                     |
| A2y       | `quint/package-wiring`                | every verify segment replaced by `echo` (spec names still present)                                         |
| A2z       | `docs/quint-state-counts`             | all state counts stripped from the evidence section                                                        |
| A2aa      | `docs/heavy-evidence-freshness`       | `generatedAt` in the future (year 3000)                                                                    |
| A2ab      | `drift/workflow-edges`                | extra conjunct appended to a spec clause (residue must FAIL)                                               |
| A2ac      | `drift/workflow-edges`                | spread entry injected into the transitions object                                                          |
| A2ad      | `integrity/package-json`              | `package.json` made invalid JSON (labelled FAIL, not crash)                                                |
| A2ae      | `coverage/allowlist-json`             | allowlist made invalid JSON (labelled FAIL, not crash)                                                     |
| A2af      | `lemma/verified-linked`               | dead string containing a call shape after the rename (string smuggling)                                    |
| A2ag      | `z3/theorems-linked`                  | dead definition/test strings for a nonexistent symbol                                                      |
| A2ah      | `coverage/client-endpoints`           | exact endpoint ref only inside a dead string                                                               |
| A2ai      | `docs/stateful-fastcheck-claim`       | dead string shaped like the fast-check import                                                              |
| A2aj      | `coverage/client-endpoints`           | JSX apostrophe must not poison the stripper into keeping a trailing comment ref                            |
| A2 (demo) | `ci/wiring`                           | minimal-consumer mutant: remove `verify:quint` from CI                                                     |

## Packaging-demo axioms (run in the consumer project by `scripts/demo.mjs`)

| Axiom                            | Statement                                                                                                                                                                                    | Probe                                                            |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| **A14 Heavy BLOCKED contract**   | A heavy lemma run that is BLOCKED (no `dafny`) or PASS records the verbatim result in `results.json` and preserves exit 0 — BLOCKED never masquerades as PASS and never flips the exit code. | installed CLI `--heavy` (lemma-only) in fresh consumer           |
| **A15 Simulation determinism**   | Two seeded simulation runs on the same tree produce identical `quint/simulate` verdicts.                                                                                                     | cleanup-normalised line comparison across two installed-CLI runs |
| **A20 Heavy failure labelled**   | A failing heavy command (exit≠0) is a labelled FAIL (`heavy/kernel`) with exit 1 — never silent green.                                                                                       | demo consumer copy with `kernel: "false"`                        |
| **A21 Heavy z3 count labelled**  | A heavy z3 command whose PASS count ≠ theorem count FAILs.                                                                                                                                   | demo consumer with `z3: "true"`                                  |
| **A22 Heavy quint labelled**     | A heavy quint command producing no TLC finals FAILs.                                                                                                                                         | demo consumer with `quint: "true"`                               |
| **A23 Heavy test-once labelled** | A heavy test command with unparseable counts FAILs.                                                                                                                                          | demo consumer with `testOnce: "true"`                            |

## Trust assumptions for the tool (explicit, per `docs/rules.md §5.4`)

- **Trusted trees only.** A `.mjs`/`.js` consumer config is imported
  (executed) before any check; `--heavy` executes the configured package
  scripts; simulation spawns pinned Quint (`@informalsystems/quint@0.35.0`)
  via `bunx`. Custom heavy parsers come from that same trusted config.
  There is no shell: commands are argv-split (quote-aware) and spawned
  directly, but the config/scripts themselves are code.
- Ensures-count sync catches one-sided contract drift; weakening an
  `ensures` expression _identically in both_ `.dfy` and `.dfy.gen` (and TS)
  is invisible to the sync check — `verify:lemma` (Dafny itself) plus
  review remain the net there, exactly as the count comparison documents.

- The mutants are representative: a drift the listed mutations can't
  express (e.g. a workflow edge changed in _both_ code and spec
  consistently) is invisible by construction — the tool checks
  spec≡code, not spec≡intent. Intent is reviewed in the §6 sub-agent
  reviews.
- Parsers are regex-based over the current source shapes (transition
  table format in `lifecycle.ts`, `isEdge` clause format in Quint).
  A reformatting that breaks a parser must surface as FAIL/no-parse
  (`could not parse …`, pinned by A2l/A2l2), not PASS — covered by
  A3-style missing-evidence handling in the drift checks.
- A2m relies on the violated invariant being reached by seeded
  simulation within the configured sample/step budget; an
  invariant violation reachable only beyond the budget would not be
  caught by _simulation_ (TLC in `verify:quint` is the exhaustive net).
- `verification/results.json` is only as fresh as the last
  `verify:conformance:heavy` run; the static check compares docs
  against it and says so in its evidence line.
- A12 compares library vs CLI on the _clean_ fixture; a divergence
  that only appears on mutant trees would be caught indirectly
  (mutants assert CLI verdicts; the library is the same code path).

## Running

```sh
bun run verify:conformance:selftest   # all axioms above against fixture mutants (52 in FabLab)
bun run verify:conformance            # static audit + seeded Quint simulation
bun run verify:conformance:heavy      # + full kernel/Z3/Quint/test runs -> verification/results.json
# in the standalone fablab-verify-conformance repo:
npm test                                         # tarball -> fresh consumer -> audit + axioms (A14/A15)
```
