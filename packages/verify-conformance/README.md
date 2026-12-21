# @fablab/verify-conformance

**Conformance verifier for formal-verification artifacts.** It does not prove
anything new — it checks that the proofs and specs you already have (Z3
specifications, LemmaScript/Dafny proofs, Quint/TLA+ protocol specs) are
_actually implemented in, wired to, and still true about your shipped code_:

- every Z3 theorem maps to a TS symbol that exists and is exercised by a test
  (and trivially-tautological encodings are WARN-flagged, never counted as evidence)
- every `//@ verify` LemmaScript function is imported or called by non-test
  code (comment-stripped matching — a mention in a comment never counts), has
  a `//@ ensures` contract in its own definition, committed `.dfy`/`.dfy.gen`
  artifacts in sync (signatures + ensures-count vs the TS annotations), and
  no `assume {:axiom}` / `//@ assume` escape hatches
- every Quint spec is wired into your `verify:quint` script and CI, and
  **simulated** (`quint run`, seeded — deterministic)
- spec constants match code constants (drift rules: workflow transition
  graphs, named status sets, …) — edit an edge in code or spec and CI goes red
- every client-callable Convex endpoint is referenced by a test/src, or
  explicitly allowlisted with a reason
- numbers quoted in your docs match the committed heavy results
  (`verification/results.json` from the last `--heavy` run, age-bounded), or
  the doc check fails. Static CI compares against that committed file;
  `--heavy` (not run in static CI) refreshes it and compares in the same run

Zero runtime dependencies (Node ≥18 builtins only; Quint pinned via
`bunx -p @informalsystems/quint@0.35.0`). The checker itself is axiomatised
(A1–A20: clean-tree soundness, killing mutants for every FAIL-capable check
plus presence axioms for WARN-only checks, absence-is-failure, determinism,
read-only static mode, exit-code contract; demo-only A14/A15/A20) and ships a
`--self-test` mode that builds fixture trees from _your_ files and applies
mutants — run it in CI alongside the audit.

> **Trust boundary:** only run this tool on trees you trust. A `.mjs`/`.js`
> config is imported (executed) before any check; `--heavy` executes the
> package scripts named in your config; simulation spawns the pinned Quint
> package via `bunx`. Config-supplied custom parsers are part of that trusted
> config.

## Install

```sh
# from a packed tarball (this repo: bun run demo shows the full flow)
npm install -D ./fablab-verify-conformance-0.1.0.tgz

# or as a git/file dependency in a monorepo
npm install -D file:packages/verify-conformance
```

## Use in your project

1. Add `verify-conformance.config.mjs` at your repo root (see
   `examples/minimal-project/` for a complete tiny example, and the FabLab
   repo-root config for a full-size one).
2. Add scripts:

```json
{
  "scripts": {
    "verify:conformance": "verify-conformance",
    "verify:conformance:selftest": "verify-conformance --self-test",
    "verify:conformance:heavy": "verify-conformance --heavy --no-simulate"
  }
}
```

3. Run `./node_modules/.bin/verify-conformance` in CI. Exit 1 iff any FAIL;
   WARN/BLOCKED are always printed, never hidden. Flags: `--config <path>`,
   `--heavy`, `--no-simulate`, `--simulate-samples <N>`, `--json <path>`,
   `--self-test`, `--help`, `--version` (unknown/missing-value flags exit 2
   before anything runs). Simulation runs `quint run --main=<module>
   --seed=<n> --max-samples=<n> --max-steps=<n>` per spec file found in
   `quint.specsDir` (module name parsed from `module <name> {`, init/step
   actions and invariants by the spec's own names). Config merge: unknown
   top-level keys are an error (exit 2); `quint`/`ci` sections merge over
   defaults, other omitted sections are skipped-and-said-so via A13.

Programmatic use: `import { runAudit, runSelfTest, loadConfig } from "@fablab/verify-conformance"`.

## Config schema (all fields optional)

Built-in defaults: `required: ["package.json"]`,
`quint: { specsDir: "spec", script: "verify:quint", samples: 30, seed: 42, maxSteps: 30 }`,
`ci: { file: ".github/workflows/verify.yml", expect: [] }` (your
`quint.script` is always also expected in CI), everything else off/absent
until configured. `quint` and `ci` sections merge over these defaults;
other sections replace wholesale. Unknown keys — top-level or nested —
are a hard error (exit 2), never silently ignored.

```js
export default {
  required: ["package.json" /* …must-exist artifacts… */],
  verifiedDir: "shared/verified", // LemmaScript *.ts + *.dfy here
  z3: {
    file: "verification/z3-proofs.mjs",
    theorems: {
      T1: ["applyBasisPoints", "quotePriceBook"] /* theorem -> TS symbols */,
    },
    symbolRoots: ["shared"],
    testRoots: ["test", "shared"],
  },
  quint: {
    specsDir: "spec",
    script: "verify:quint",
    samples: 30,
    seed: 42,
    maxSteps: 30,
  },
  ci: {
    file: ".github/workflows/verify.yml",
    expect: ["verify:kernel", "verify:z3", "verify:conformance"],
  },
  drift: [
    {
      // code transition table == spec relation clauses
      id: "drift/workflow-edges",
      kind: "transitions",
      codeFile: "convex/bookings/lifecycle.ts",
      codeStart: "SERVICE_JOB_WORKFLOW",
      codeEnd: "EVENT_WORKFLOW",
      codeList: "transitions",
      specFile: "spec/phase3-bookings.qnt",
      specStates: "STATUSES",
      codeStates: "ALL_STATES",
    },
    {
      // exported const array == set in a spec definition slice
      id: "drift/seat-holding",
      kind: "namedSliceSet",
      codeFile: "convex/events/registrations.ts",
      codeList: "SEAT_HOLDING",
      specFile: "spec/phase2-protocol.qnt",
      specSlice: ["pure def isSeatHolding", "pure def seatHoldingCount"],
      specPattern: 's == "(\\w+)"',
    },
  ],
  endpoints: {
    dir: "convex",
    corpusDirs: ["test", "shared", "src"],
    excludePrefixes: ["convex/lib/"],
    allowlistFile: "tools/verify-allowlist.json",
  },
  docs: {
    files: ["docs/formal-verification.md"],
    statefulClaim: {
      claimRegex: "fast-check",
      corpusDir: "test",
      probe: 'from "fast-check"',
    },
    progressFile: "docs/rebuild-progress.md",
    evidenceHeading: "## Verification evidence",
    resultsFile: "verification/results.json",
  },
  heavy: {
    resultsFile: "verification/results.json",
    commands: {
      kernel: "bun run verify:kernel",
      z3: "bun run verify:z3",
      lemma: "bun run verify:lemma",
      quint: "bun run verify:quint",
      testOnce: "bun run test:once",
    },
  },
  selftest: {
    entry: "tools/verify-conformance.mjs",
    fixtureFiles: [
      /* … */
    ],
    copyTrees: [{ dir: "shared", exts: [".ts"] }],
    cleanChecks: ["drift/workflow-edges"],
    tautologyCheck: "z3/t4-nontrivial",
    mutations: [
      /* {axiom, edits/appends/writes, expect, evidence} */
    ],
    deleteCase: {
      axiom: "A3/missing-artifact-fails",
      file: "spec/x.qnt",
      expect: "integrity/artifacts-present",
    },
    probes: [
      /* {axiom, file, contains:[…], evidence} */
    ],
  },
};
```

Checks whose inputs are absent are skipped and said so; a _required_ artifact
that is missing is always a FAIL (axiom A3). Parsers are regex-based over the
current source shapes — if a reformatting breaks one, the drift check FAILs
with "could not parse …", it does not silently PASS.

## Drift-rule grammars (exact shapes the parsers expect)

`transitions` rule — code side must contain, in order: the `codeStart`
marker, a `transitions: { ... }` object (brace-matched; key at
`codeList`), then optionally the `codeEnd` marker. Keys are unquoted
identifiers with array values (any enclosing expression works — a
`buildWorkflow({...})` wrapper is irrelevant, only the markers and the
`transitions: {...}` object matter); terminal states may use `[]` in code
and be omitted from spec clauses, or listed with empty targets on either
side:

```ts
export const PARCEL_WORKFLOW = buildWorkflow({
  transitions: {
    pending: ["picked_up", "cancelled"],
    picked_up: ["in_transit", "cancelled"],
    in_transit: ["delivered"],
    delivered: [],
  },
});
```

The spec side must encode the same relation as literal clauses with
parameters named exactly `src`/`dst` (duplicate `src` clauses **union**,
matching Quint `or` semantics):

```quint
pure val STATUSES = Set("pending", "picked_up", "in_transit", "delivered", "cancelled")
pure def isEdge(src: str, dst: str): bool =
  (src == "pending" and dst.in(Set("picked_up", "cancelled"))) or
  (src == "picked_up" and dst.in(Set("in_transit", "cancelled"))) or
  (src == "in_transit" and dst == "delivered")
```

State lists, when `specStates` is configured, must be
`pure val <specStates> = Set(...)` in the spec and
`const <codeStates> = [...]` in code — an unparseable state list is a
FAIL, never a skip. Comments are stripped before parsing on both sides,
so a commented-out edge never counts.

`namedSliceSet` rule — code: `export const <codeList> = ["a", ...]`;
spec: a definition between the two `specSlice` markers whose lines match
`specPattern` (default `s == "x"`), e.g.:

```quint
pure def isSeatHolding(s: str): bool =
  s == "registered" or s == "attended"
pure def seatHoldingCount(...): int = ...
```

## Develop / verify this package

```sh
bun run demo        # npm pack -> install into a fresh consumer -> audit + self-test there
bun run pack:dry    # inspect the tarball contents
```

`demo` is the packaging proof: if the tarball layout, bin wiring, or config
loading breaks, it goes red.
