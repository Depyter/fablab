# Axioms for the conformance tool itself

The tool (`packages/verify-conformance/` — packaged as
`@fablab/verify-conformance` for reuse in other projects; FabLab config in
`verify-conformance.config.mjs`, shim at `tools/verify-conformance.mjs` —
plus `test/conformance.test.ts`, `bun run verify:conformance`) exists to
prove that our proofs are implemented in code. That claim is only worth
making if the tool's own behaviour is itself pinned down. Packaging proof:
`bun run demo` in the package dir packs a tarball and runs audit + axioms
in a fresh consumer project (`packages/verify-conformance/examples/minimal-project/`). These axioms state what the tool must
guarantee; `--self-test` (`bun run verify:conformance:selftest`) builds
fixture trees, applies killing mutants, and checks each axiom. A PASS
here means _the mutant was detected_, consistently labelled like every
other claim in `docs/rules.md §5`: proved (deterministic fixture
mutation) vs checked (status inspection) vs sampled (none — self-test
is fully deterministic, same fixture seed every run).

| Axiom                             | Statement                                                                                                                                                                                                                                                                                  | Enforced by                                           | Killing mutant                                  |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- | ----------------------------------------------- |
| **A1 Soundness on clean trees**   | On an unmutated tree the tool exits 0 and the core checks (`drift/*`, `z3/*`, `quint/*-wiring`) PASS. A tool that cries FAIL on good code trains everyone to ignore it.                                                                                                                    | self-test clean fixture                               | n/a (baseline)                                  |
| **A2a Spec↔code drift detection** | Removing an edge from a Quint spec's transition relation must fail the matching drift check.                                                                                                                                                                                               | `drift/workflow-edges`                                | delete `completed->paid` from phase3 `isEdge`   |
| **A2b No proof escape hatches**   | Injecting `//@ assume` into a verified file must fail integrity.                                                                                                                                                                                                                           | `integrity/no-axioms`                                 | append `//@ assume true`                        |
| **A2c No false doc claims**       | If docs claim a test layer the corpus doesn't contain, the doc check fails.                                                                                                                                                                                                                | `docs/stateful-fastcheck-claim`                       | remove the fast-check import the claim rests on |
| **A2d No stale evidence numbers** | Documented TLC/test counts that disagree with a fresh heavy run fail.                                                                                                                                                                                                                      | `docs/quint-state-counts`, `docs/test-counts`         | inflate a state count in `rebuild-progress.md`  |
| **A3 Absence is failure**         | A missing required artifact is a labelled FAIL (`integrity/artifacts-present`), never a silent pass and never an unlabelled crash.                                                                                                                                                         | required-artifact gate at tool start                  | delete `spec/phase3-bookings.qnt` from fixture  |
| **A4 Determinism**                | Same tree ⇒ byte-identical verdicts. Simulation is seeded (`--seed 42`); static checks sort their outputs.                                                                                                                                                                                 | self-test double run                                  | n/a                                             |
| **A5 No tautology laundering**    | A Z3 "theorem" that is commutativity of its own encoding is WARN-labelled, never counted as evidence about TS code.                                                                                                                                                                        | `z3/t4-nontrivial`                                    | already present in T4 (fires on the real tree)  |
| **A6 Oracle independence**        | The executed suite (`test/conformance.test.ts`) re-derives expectations from the spec/proof artifacts themselves (parses `.qnt` files, re-states the Dafny floor formula in-test) rather than importing expected values from the tool — a shared bug cannot make both sides agree wrongly. | self-test source inspection + test design             | n/a                                             |
| **A7 Exit-code contract**         | Exit 1 iff ≥1 FAIL; WARN/BLOCKED never change the exit code but are always printed.                                                                                                                                                                                                        | asserted in every self-test case (clean=0, mutants=1) | n/a                                             |
| **A8 Read-only static mode**      | A static run (no `--json`, no `--heavy`) writes nothing into the tree it audits.                                                                                                                                                                                                           | self-test tree-hash comparison                        | n/a                                             |

## Trust assumptions for the tool (explicit, per `docs/rules.md §5.4`)

- The mutants in `--self-test` are representative: a drift the listed
  mutations can't express (e.g. a workflow edge changed in _both_ code
  and spec consistently) is invisible by construction — the tool checks
  spec≡code, not spec≡intent. Intent is reviewed in the §6 sub-agent
  reviews.
- Parsers are regex-based over the current source shapes (transition
  table format in `lifecycle.ts`, `isEdge` clause format in Quint).
  A reformatting that breaks a parser must surface as FAIL/no-parse
  (`could not parse isEdge…`), not PASS — covered by A3-style
  missing-evidence handling in the drift checks (`specEdges.size === 0`
  is a FAIL).
- `verification/results.json` is only as fresh as the last
  `verify:conformance:heavy` run; the static check compares docs
  against it and says so in its evidence line.

## Running

```sh
bun run verify:conformance:selftest   # axioms A1-A8 against fixture mutants
bun run verify:conformance            # static audit + seeded Quint simulation
bun run verify:conformance:heavy      # + full kernel/Z3/Quint/test runs -> verification/results.json
```
