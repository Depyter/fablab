// FabLab consumer config for @fablab/verify-conformance.
// The generic tool lives in the standalone internal repo
// Depyter/fablab-verify-conformance and is installed from the vendored tarball
// vendor/fablab-verify-conformance-0.1.1.tgz; everything FabLab-shaped (paths,
// theorem map, drift rules, mutants) lives here.
export default {
  required: [
    "package.json",
    "verify-conformance.config.mjs",
    ".github/workflows/verify.yml",
    "verification/z3-proofs.mjs",
    "docs/formal-verification.md",
    "docs/rules.md",
    "docs/rebuild-progress.md",
    "convex/bookings/service/lifecycle.ts",
    "convex/events/service/registrations.ts",
    "spec/phase1-protocol.qnt",
    "spec/phase2-protocol.qnt",
    "spec/phase3-bookings.qnt",
    "spec/phase4-protocol.qnt",
    "spec/phase5-protocol.qnt",
    "spec/phase6-protocol.qnt",
    "spec/phase7-protocol.qnt",
    "shared/verified/basisPoints.ts",
    "shared/verified/basisPoints.dfy",
    "shared/verified/basisPoints.dfy.gen",
    "verification/results.json",
    "tools/verify-allowlist.json",
    "tools/verify-conformance.mjs",
    "vendor/fablab-verify-conformance-0.1.1.tgz",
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
      "verify:conformance:selftest",
    ],
  },
  drift: [
    {
      id: "drift/workflow-edges",
      kind: "transitions",
      codeFile: "convex/bookings/service/lifecycle.ts",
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
      codeFile: "convex/events/service/registrations.ts",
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
    entry: "node_modules/@fablab/verify-conformance/bin/verify-conformance.mjs",
    fixtureFiles: [
      "package.json",
      "verify-conformance.config.mjs",
      ".github/workflows/verify.yml",
      "verification/z3-proofs.mjs",
      "docs/formal-verification.md",
      "docs/rules.md",
      "docs/rebuild-progress.md",
      "convex/bookings/service/lifecycle.ts",
      "convex/events/service/registrations.ts",
      "spec/phase2-protocol.qnt",
      "spec/phase3-bookings.qnt",
      "shared/verified/basisPoints.ts",
      "shared/verified/basisPoints.dfy",
      "shared/verified/basisPoints.dfy.gen",
      "verification/results.json",
      "tools/verify-allowlist.json",
      "tools/verify-conformance.mjs",
      "vendor/fablab-verify-conformance-0.1.1.tgz",
      "test/conformance.test.ts",
    ],
    copyTrees: [
      { dir: "shared", exts: [".ts"] },
      { dir: "test", exts: [".ts"] },
      { dir: "convex", exts: [".ts"] },
      { dir: "spec", exts: [".qnt"] },
      { dir: "src", exts: [".ts", ".tsx"] },
      {
        dir: "node_modules/@fablab/verify-conformance",
        exts: [".mjs", ".json"],
      },
    ],
    cleanChecks: [
      "integrity/artifacts-present",
      "integrity/no-axioms",
      "lemma/verified-linked",
      "z3/theorems-linked",
      "quint/package-wiring",
      "ci/wiring",
      "drift/workflow-edges",
      "drift/seat-holding",
      "coverage/client-endpoints",
      "docs/stateful-fastcheck-claim",
      "docs/quint-state-counts",
      "docs/test-counts",
      "docs/heavy-evidence-freshness",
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
          {
            file: "test/statefulBookingStockSeats.test.ts",
            from: 'from "fast-check"',
            to: 'from "not-fast-check"',
          },
          {
            file: "test/statefulModerationLease.test.ts",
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
          { file: "docs/rebuild-progress.md", from: "237,378", to: "999,999" },
        ],
        writes: [
          {
            file: "verification/results.json",
            json: {
              generatedAt: "2026-12-22T00:00:00.000Z",
              quintDistinct: {
                "spec/phase1-protocol.qnt": 237378,
                "spec/phase2-protocol.qnt": 1294920,
                "spec/phase3-bookings.qnt": 4282,
                "spec/phase4-protocol.qnt": 64998,
                "spec/phase5-protocol.qnt": 15072,
                "spec/phase6-protocol.qnt": 515520,
                "spec/phase7-protocol.qnt": 25,
              },
              kernel: { files: 23, tests: 324 },
              testOnce: { files: 58, tests: 782 },
            },
          },
        ],
        expect: "docs/quint-state-counts",
      },
      {
        axiom: "A2e/lemma-link-mutant-killed",
        evidence:
          "renaming a verified export so no code imports it under that name",
        edits: [
          {
            file: "shared/verified/basisPoints.ts",
            from: "export function applyBasisPoints",
            to: "export function applyBasisPointsRenamed",
          },
        ],
        expect: "lemma/verified-linked",
      },
      {
        axiom: "A2f/z3-map-mutant-killed",
        evidence: "pointing the T1 theorem map at a nonexistent TS symbol",
        edits: [
          {
            file: "verify-conformance.config.mjs",
            from: 'T1: ["applyBasisPoints", "quotePriceBook"]',
            to: 'T1: ["applyBasisPoints", "noSuchSymbolXYZ"]',
          },
        ],
        expect: "z3/theorems-linked",
      },
      {
        axiom: "A2g/quint-wiring-mutant-killed",
        evidence: "removing a spec filename from the verify:quint script",
        edits: [
          {
            file: "package.json",
            from: "spec/phase1-protocol.qnt",
            to: "spec/phase1-renamed.qnt",
          },
        ],
        expect: "quint/package-wiring",
      },
      {
        axiom: "A2g2/quint-wiring-boundary-killed",
        evidence: "suffix attack: spec path gains a .bak suffix in the script",
        edits: [
          {
            file: "package.json",
            from: "spec/phase1-protocol.qnt",
            to: "spec/phase1-protocol.qnt.bak",
          },
        ],
        expect: "quint/package-wiring",
      },
      {
        axiom: "A2h/ci-boundary-mutant-killed",
        evidence: "suffix attack: CI step renamed to verify:z3-disabled",
        edits: [
          {
            file: ".github/workflows/verify.yml",
            from: "run: bun run verify:z3",
            to: "run: bun run verify:z3-disabled",
          },
        ],
        expect: "ci/wiring",
      },
      {
        axiom: "A2i/seat-drift-mutant-killed",
        evidence: "changing a seat-holding status in the Phase-2 spec only",
        edits: [
          {
            file: "spec/phase2-protocol.qnt",
            from: 's == "attended"',
            to: 's == "attending"',
          },
        ],
        expect: "drift/seat-holding",
      },
      {
        axiom: "A2j/endpoint-allowlist-mutant-killed",
        evidence:
          "renaming an allowlist key so a client endpoint loses coverage",
        appends: [
          {
            file: "convex/calendar/booking.ts",
            text: "\nexport const __allowlistProbe = authzQuery({ args: {}, handler: async () => null });\n",
          },
        ],
        writes: [
          {
            file: "tools/verify-allowlist.json",
            json: {
              endpoints: {
                "api.calendar.booking.__allowlistProbeRemoved":
                  "renamed allowlist key probe",
              },
            },
          },
        ],
        expect: "coverage/client-endpoints",
      },
      {
        axiom: "A2k/test-counts-mutant-killed",
        evidence:
          "results.json test counts disagree with docs (kernel/quint counts kept correct to isolate)",
        writes: [
          {
            file: "verification/results.json",
            json: {
              generatedAt: "2026-12-22T00:00:00.000Z",
              quintDistinct: {
                "spec/phase1-protocol.qnt": 237378,
                "spec/phase2-protocol.qnt": 1294920,
                "spec/phase3-bookings.qnt": 4282,
                "spec/phase4-protocol.qnt": 64998,
                "spec/phase5-protocol.qnt": 15072,
                "spec/phase6-protocol.qnt": 515520,
                "spec/phase7-protocol.qnt": 25,
              },
              kernel: { files: 23, tests: 324 },
              testOnce: { files: 99, tests: 999 },
            },
          },
        ],
        expect: "docs/test-counts",
      },
      {
        axiom: "A2l/parser-drift-spec-killed",
        evidence:
          "renaming the spec relation variable so isEdge no longer parses (must FAIL, not PASS)",
        edits: [
          { file: "spec/phase3-bookings.qnt", from: "src ==", to: "source ==" },
        ],
        expect: "drift/workflow-edges",
      },
      {
        axiom: "A2l2/parser-drift-code-killed",
        evidence:
          "renaming the code transitions key so the extractor finds nothing (must FAIL, not PASS)",
        edits: [
          {
            file: "convex/bookings/service/lifecycle.ts",
            from: "transitions: {",
            to: "edges: {",
          },
        ],
        expect: "drift/workflow-edges",
      },
      {
        axiom: "A2m/simulate-violation-killed",
        evidence:
          "init state violates status_valid; seeded simulation must FAIL",
        edits: [
          {
            file: "spec/phase3-bookings.qnt",
            from: 'action init = all {\n    status\' = "pending",',
            to: 'action init = all {\n    status\' = "bogus",',
          },
        ],
        simulate: true,
        expect: "quint/simulate",
      },
      {
        axiom: "A2n/unknown-drift-kind-killed",
        evidence:
          "config drift rule kind typo must FAIL labelled, not crash or pass",
        edits: [
          {
            file: "verify-conformance.config.mjs",
            from: 'kind: "transitions"',
            to: 'kind: "bogus-kind"',
          },
        ],
        expect: "drift/workflow-edges",
      },
      {
        axiom: "A2o/freshness-aged-killed",
        evidence:
          "results.json generatedAt aged to 2000 (numbers otherwise correct)",
        writes: [
          {
            file: "verification/results.json",
            json: {
              generatedAt: "2000-01-01T00:00:00.000Z",
              quintDistinct: {
                "spec/phase1-protocol.qnt": 237378,
                "spec/phase2-protocol.qnt": 1294920,
                "spec/phase3-bookings.qnt": 4282,
                "spec/phase4-protocol.qnt": 64998,
                "spec/phase5-protocol.qnt": 15072,
                "spec/phase6-protocol.qnt": 515520,
                "spec/phase7-protocol.qnt": 25,
              },
              kernel: { files: 23, tests: 324 },
              testOnce: { files: 58, tests: 782 },
            },
          },
        ],
        expect: "docs/heavy-evidence-freshness",
      },
      {
        axiom: "A2p/kernel-counts-killed",
        evidence:
          "results.json kernel counts wrong (test:once + quint counts kept correct to isolate)",
        writes: [
          {
            file: "verification/results.json",
            json: {
              generatedAt: "2026-12-22T00:00:00.000Z",
              quintDistinct: {
                "spec/phase1-protocol.qnt": 237378,
                "spec/phase2-protocol.qnt": 1294920,
                "spec/phase3-bookings.qnt": 4282,
                "spec/phase4-protocol.qnt": 64998,
                "spec/phase5-protocol.qnt": 15072,
                "spec/phase6-protocol.qnt": 515520,
                "spec/phase7-protocol.qnt": 25,
              },
              kernel: { files: 99, tests: 999 },
              testOnce: { files: 58, tests: 782 },
            },
          },
        ],
        expect: "docs/test-counts",
      },
      {
        axiom: "A2q/ensures-removed-killed",
        evidence: "removing both //@ ensures contracts of applyBasisPoints",
        edits: [
          {
            file: "shared/verified/basisPoints.ts",
            from: "  //@ ensures \\result >= 0\n  //@ ensures \\result <= amountCents",
            to: "  //@ contracts removed by mutant",
          },
        ],
        expect: "lemma/verified-linked",
      },
      {
        axiom: "A2r/dfy-desync-killed",
        evidence:
          "breaking a lemma declaration in .dfy only (signature desync vs .dfy.gen)",
        edits: [
          {
            file: "shared/verified/basisPoints.dfy",
            from: "lemma applyBasisPoints_ensures",
            to: "lemmaX applyBasisPoints_ensures",
          },
        ],
        expect: "lemma/verified-linked",
      },
      {
        axiom: "A2s/dfygen-desync-killed",
        evidence:
          "breaking a lemma declaration in .dfy.gen only (signature desync vs .dfy)",
        edits: [
          {
            file: "shared/verified/basisPoints.dfy.gen",
            from: "lemma taxExclusiveCents_ensures",
            to: "lemmaX taxExclusiveCents_ensures",
          },
        ],
        expect: "lemma/verified-linked",
      },
      {
        axiom: "A2t/dfy-desync-killed",
        evidence:
          "removing one ensures line from .dfy only (ensures-count desync vs .dfy.gen)",
        edits: [
          {
            file: "shared/verified/basisPoints.dfy",
            from: "  ensures (taxExclusiveCents(netCents, bp) >= 0)",
            to: "  // ensures removed by mutant",
          },
        ],
        expect: "lemma/verified-linked",
      },
      {
        axiom: "A2u/z3-test-link-killed",
        evidence: "removing a mapped symbol from all tests (definition intact)",
        edits: [
          {
            file: "test/conformance.test.ts",
            from: "applyBasisPoints",
            to: "applyBasisPointsGone",
          },
          {
            file: "shared/verification.test.ts",
            from: "applyBasisPoints",
            to: "applyBasisPointsGone",
          },
        ],
        expect: "z3/theorems-linked",
      },
      {
        axiom: "A2w/endpoint-suffix-killed",
        evidence:
          "suffix attack: only api.calendar.booking.__suffixProbeXYZ (string) exists and allowlist entry absent",
        appends: [
          {
            file: "convex/calendar/booking.ts",
            text: "\nexport const __suffixProbe = authzQuery({ args: {}, handler: async () => null });\n",
          },
          {
            file: "src/routeTree.gen.ts",
            text: '\nexport const __refProbe = "api.calendar.booking.__suffixProbeXYZ";\n',
          },
        ],
        expect: "coverage/client-endpoints",
      },
      {
        axiom: "A2x/ci-if-false-killed",
        evidence:
          "CI step for verify:z3 disabled with if: false (text still present)",
        edits: [
          {
            file: ".github/workflows/verify.yml",
            from: "run: bun run verify:z3",
            to: "if: false\n        run: bun run verify:z3",
          },
        ],
        expect: "ci/wiring",
      },
      {
        axiom: "A2y/quint-echo-killed",
        evidence:
          "echo attack: every verify segment replaced by echo (spec names still present)",
        edits: [
          {
            file: "package.json",
            from: "bunx -p @informalsystems/quint@0.35.0 quint verify --backend tlc --main=",
            to: "echo --main=",
          },
        ],
        expect: "quint/package-wiring",
      },
      {
        axiom: "A2z/doc-nums-deleted-killed",
        evidence:
          "all state counts stripped from the evidence section (vacuous PASS regression)",
        edits: [
          {
            file: "docs/rebuild-progress.md",
            from: "237,378 states",
            to: "many states",
          },
          {
            file: "docs/rebuild-progress.md",
            from: "1,294,920 states",
            to: "many states",
          },
          {
            file: "docs/rebuild-progress.md",
            from: "4,282 states",
            to: "many states",
          },
          {
            file: "docs/rebuild-progress.md",
            from: "64,998 distinct states",
            to: "many states",
          },
          {
            file: "docs/rebuild-progress.md",
            from: "15,072 distinct states",
            to: "many states",
          },
          {
            file: "docs/rebuild-progress.md",
            from: "515,520 distinct states",
            to: "many states",
          },
          {
            file: "docs/rebuild-progress.md",
            from: "25 states",
            to: "many states",
          },
        ],
        expect: "docs/quint-state-counts",
      },
      {
        axiom: "A2aa/freshness-future-killed",
        evidence:
          "results.json generatedAt in the future (year 3000), numbers correct",
        writes: [
          {
            file: "verification/results.json",
            json: {
              generatedAt: "3000-01-01T00:00:00.000Z",
              quintDistinct: {
                "spec/phase1-protocol.qnt": 237378,
                "spec/phase2-protocol.qnt": 1294920,
                "spec/phase3-bookings.qnt": 4282,
                "spec/phase4-protocol.qnt": 64998,
                "spec/phase5-protocol.qnt": 15072,
                "spec/phase6-protocol.qnt": 515520,
                "spec/phase7-protocol.qnt": 25,
              },
              kernel: { files: 23, tests: 324 },
              testOnce: { files: 58, tests: 782 },
            },
          },
        ],
        expect: "docs/heavy-evidence-freshness",
      },
      {
        axiom: "A2ab/spec-extra-conjunct-killed",
        evidence:
          "extra conjunct appended to a spec clause (grammar residue must FAIL)",
        edits: [
          {
            file: "spec/phase3-bookings.qnt",
            from: 'dst.in(Set("approved", "paid"))',
            to: 'dst.in(Set("approved", "paid")) and dst != "paid"',
          },
        ],
        expect: "drift/workflow-edges",
      },
      {
        axiom: "A2ac/drift-spread-killed",
        evidence:
          "spread entry injected into the transitions object (must FAIL, not parse around)",
        edits: [
          {
            file: "convex/bookings/service/lifecycle.ts",
            from: "transitions: {",
            to: "transitions: {\n    ...EXTRA_TRANSITIONS,",
          },
        ],
        expect: "drift/workflow-edges",
      },
      {
        axiom: "A2ad/package-json-broken-killed",
        evidence:
          "package.json made invalid JSON (must be labelled FAIL, not crash)",
        edits: [
          {
            file: "package.json",
            from: '"name": "fablab",',
            to: '"name": "fablab,',
          },
        ],
        expect: "integrity/package-json",
      },
      {
        axiom: "A2ae/allowlist-json-broken-killed",
        evidence:
          "allowlist made invalid JSON (must be labelled FAIL, not crash)",
        edits: [
          {
            file: "tools/verify-allowlist.json",
            from: '"endpoints": {',
            to: '"endpoints": {broken',
          },
        ],
        expect: "coverage/allowlist-json",
      },
      {
        axiom: "A2af/lemma-string-killed",
        evidence:
          "string smuggling: dead string containing a call shape after the rename",
        edits: [
          {
            file: "shared/verified/basisPoints.ts",
            from: "export function applyBasisPoints",
            to: "export function applyBasisPointsRenamed",
          },
        ],
        appends: [
          {
            file: "shared/pricingEngine.ts",
            text: '\nexport const __deadCall = "applyBasisPointsRenamed(";\n',
          },
        ],
        expect: "lemma/verified-linked",
      },
      {
        axiom: "A2ag/z3-string-killed",
        evidence:
          "string smuggling: dead definition/test strings for a nonexistent symbol",
        edits: [
          {
            file: "verify-conformance.config.mjs",
            from: 'T1: ["applyBasisPoints", "quotePriceBook"]',
            to: 'T1: ["applyBasisPoints", "noSuchSymbolXYZ"]',
          },
        ],
        appends: [
          {
            file: "shared/pricingEngine.ts",
            text: '\nexport const __deadDef = "function noSuchSymbolXYZ";\n',
          },
          {
            file: "test/conformance.test.ts",
            text: '\nexport const __deadRef = "noSuchSymbolXYZ";\n',
          },
        ],
        expect: "z3/theorems-linked",
      },
      {
        axiom: "A2ah/endpoint-string-killed",
        evidence:
          "string smuggling: exact endpoint ref only inside a dead string, allowlist entry absent",
        appends: [
          {
            file: "convex/calendar/booking.ts",
            text: "\nexport const __stringProbe = authzQuery({ args: {}, handler: async () => null });\n",
          },
          {
            file: "src/routeTree.gen.ts",
            text: '\nexport const __deadRef = "api.calendar.booking.__stringProbe";\n',
          },
        ],
        expect: "coverage/client-endpoints",
      },
      {
        axiom: "A2ai/stateful-string-killed",
        evidence:
          "string smuggling: dead string shaped like the fast-check import after removal",
        edits: [
          {
            file: "test/conformance.test.ts",
            from: 'from "fast-check"',
            to: 'from "not-fast-check"',
          },
          {
            file: "test/statefulBookingStockSeats.test.ts",
            from: 'from "fast-check"',
            to: 'from "not-fast-check"',
          },
          {
            file: "test/statefulModerationLease.test.ts",
            from: 'from "fast-check"',
            to: 'from "not-fast-check"',
          },
        ],
        appends: [
          {
            file: "test/conformance.test.ts",
            text: "\nexport const __deadImport = 'from \"fast-check\"';\n",
          },
        ],
        expect: "docs/stateful-fastcheck-claim",
      },
      {
        axiom: "A2aj/apostrophe-corpus-killed",
        evidence:
          "JSX apostrophe must not poison the stripper into keeping a trailing comment ref",
        appends: [
          {
            file: "convex/calendar/booking.ts",
            text: "\nexport const __apostropheProbe = authzQuery({ args: {}, handler: async () => null });\n",
          },
        ],
        writes: [
          {
            file: "src/evilApostrophe.tsx",
            content:
              "export const C = () => <p>Don't worry</p>;\n// api.calendar.booking.__apostropheProbe\n",
          },
        ],
        expect: "coverage/client-endpoints",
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
          'readFileSync("spec/phase3-bookings.qnt", "utf8")',
          "Math.floor(amount * bp * 0.0001 + 0.5)",
        ],
        evidence:
          "test/conformance.test.ts parses spec files itself and re-derives the Dafny floor formula in-test (no shared oracle code with the tool)",
      },
    ],
  },
};
