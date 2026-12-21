// FabLab consumer config for @fablab/verify-conformance.
// The generic tool lives in packages/verify-conformance/; everything
// FabLab-shaped (paths, theorem map, drift rules, mutants) lives here.
export default {
  required: [
    "package.json",
    "verify-conformance.config.mjs",
    ".github/workflows/verify.yml",
    "verification/z3-proofs.mjs",
    "docs/formal-verification.md",
    "docs/rules.md",
    "docs/rebuild-progress.md",
    "convex/bookings/lifecycle.ts",
    "convex/events/registrations.ts",
    "spec/phase2-protocol.qnt",
    "spec/phase3-bookings.qnt",
    "shared/verified/basisPoints.ts",
    "tools/verify-allowlist.json",
    "tools/verify-conformance.mjs",
    "packages/verify-conformance/package.json",
    "test/conformance.test.ts",
  ],
  verifiedDir: "shared/verified",
  z3: {
    file: "verification/z3-proofs.mjs",
    // T5 encodes the INCLUSIVE carve-out mulDivRound(net,bp,10000+bp) in
    // quotePriceBook, NOT taxExclusiveCents (conformance finding).
    theorems: {
      T1: ["applyBasisPoints", "quotePriceBook"],
      T2: ["quotePriceBook"],
      T3: ["labDayBounds"],
      T4: ["overlaps"],
      T5: ["quotePriceBook"],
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
    expect: [
      "verify:kernel",
      "verify:z3",
      "verify:lemma",
      "verify:quint",
      "verify:conformance",
    ],
  },
  drift: [
    {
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
    files: ["docs/formal-verification.md", "docs/rules.md"],
    statefulClaim: {
      // Any docs claim of fast-check usage must be backed by an actual
      // import in the test corpus (probe below).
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
      "package.json",
      "verify-conformance.config.mjs",
      ".github/workflows/verify.yml",
      "verification/z3-proofs.mjs",
      "docs/formal-verification.md",
      "docs/rules.md",
      "docs/rebuild-progress.md",
      "convex/bookings/lifecycle.ts",
      "convex/events/registrations.ts",
      "spec/phase2-protocol.qnt",
      "spec/phase3-bookings.qnt",
      "shared/verified/basisPoints.ts",
      "shared/verified/basisPoints.dfy",
      "shared/verified/basisPoints.dfy.gen",
      "tools/verify-allowlist.json",
      "tools/verify-conformance.mjs",
      "test/conformance.test.ts",
    ],
    copyTrees: [
      { dir: "shared", exts: [".ts"] },
      { dir: "test", exts: [".ts"] },
      { dir: "convex", exts: [".ts"] },
      { dir: "spec", exts: [".qnt"] },
      { dir: "src", exts: [".ts", ".tsx"] },
      { dir: "packages/verify-conformance", exts: [".mjs", ".json"] },
    ],
    cleanChecks: [
      "drift/workflow-edges",
      "z3/theorems-linked",
      "quint/package-wiring",
    ],
    tautologyCheck: "z3/t4-nontrivial",
    mutations: [
      {
        axiom: "A2a/spec-edge-mutant-killed",
        evidence: "removing completed->paid from phase3 isEdge",
        edits: [
          {
            file: "spec/phase3-bookings.qnt",
            from: 'dst.in(Set("approved", "paid"))',
            to: 'dst.in(Set("approved"))',
          },
        ],
        expect: "drift/workflow-edges",
      },
      {
        axiom: "A2b/axiom-injection-killed",
        evidence: "injecting //@ assume into a verified file",
        appends: [
          {
            file: "shared/verified/basisPoints.ts",
            text: "\n//@ assume true\n",
          },
        ],
        expect: "integrity/no-axioms",
      },
      {
        axiom: "A2c/false-doc-claim-killed",
        evidence: "removing the fast-check import the docs rely on",
        edits: [
          {
            file: "test/conformance.test.ts",
            from: 'from "fast-check"',
            to: 'from "not-fast-check"',
          },
        ],
        expect: "docs/stateful-fastcheck-claim",
      },
      {
        axiom: "A2d/stale-count-killed",
        evidence: "inflating a documented TLC state count vs results.json",
        edits: [
          { file: "docs/rebuild-progress.md", from: "174,666", to: "999,999" },
        ],
        writes: [
          {
            file: "verification/results.json",
            json: {
              generatedAt: "2026-12-22T00:00:00.000Z",
              quintDistinct: { "spec/phase1-protocol.qnt": 174666 },
              kernel: { files: 13, tests: 113 },
              testOnce: { files: 37, tests: 351 },
            },
          },
        ],
        expect: "docs/quint-state-counts",
      },
    ],
    deleteCase: {
      axiom: "A3/missing-artifact-fails",
      file: "spec/phase3-bookings.qnt",
      expect: "integrity/artifacts-present",
    },
    probes: [
      {
        axiom: "A6/independent-oracles",
        file: "test/conformance.test.ts",
        contains: [
          'readFileSync("spec/phase3-bookings.qnt"',
          "Math.floor(amount * bp * 0.0001 + 0.5)",
        ],
        evidence:
          "test/conformance.test.ts parses spec files itself and re-derives the Dafny floor formula in-test (no shared oracle code with the tool)",
      },
    ],
  },
};
