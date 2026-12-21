# @fablab/verify-conformance

**Conformance verifier for formal-verification artifacts.** It does not prove
anything new — it checks that the proofs and specs you already have (Z3
specifications, LemmaScript/Dafny proofs, Quint/TLA+ protocol specs) are
_actually implemented in, wired to, and still true about your shipped code_:

- every Z3 theorem maps to a TS symbol that exists and is exercised by a test
  (and trivially-tautological encodings are WARN-flagged, never counted as evidence)
- every `//@ verify` LemmaScript function is imported by real code, has
  `//@ ensures` contracts, committed `.dfy`/`.dfy.gen` artifacts in sync, and
  no `assume {:axiom}` / `//@ assume` escape hatches
- every Quint spec is wired into your `verify:quint` script and CI, and
  **simulated** (`quint run`, seeded — deterministic)
- spec constants match code constants (drift rules: workflow transition
  graphs, named status sets, …) — edit an edge in code or spec and CI goes red
- every client-callable Convex endpoint is referenced by a test/src, or
  explicitly allowlisted with a reason
- numbers quoted in your docs match a fresh heavy run
  (`verification/results.json`), or the doc check fails

Zero runtime dependencies (Node ≥18 builtins only; Quint via
`bunx -p @informalsystems/quint`). The checker itself is axiomatised
(A1–A15: clean-tree soundness, a killing mutant per emitted check, absence-is-failure,
determinism, read-only static mode, exit-code contract) and ships a
`--self-test` mode that builds fixture trees from _your_ files and applies
mutants — run it in CI alongside the audit.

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
   WARN/BLOCKED are always printed, never hidden.

Programmatic use: `import { runAudit, runSelfTest, loadConfig } from "@fablab/verify-conformance"`.

## Config schema (all fields optional; defaults in `src/config.mjs`)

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

## Develop / verify this package

```sh
bun run demo        # npm pack -> install into a fresh consumer -> audit + self-test there
bun run pack:dry    # inspect the tarball contents
```

`demo` is the packaging proof: if the tarball layout, bin wiring, or config
loading breaks, it goes red.
