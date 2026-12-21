// Minimal consumer config: one Quint spec, CI wiring, tool self-test.
// See ../README.md for the full schema.
export default {
  required: [
    "package.json",
    "verify-conformance.config.mjs",
    "spec/demo.qnt",
    ".github/workflows/verify.yml",
  ],
  quint: {
    specsDir: "spec",
    script: "verify:quint",
    samples: 5,
    seed: 42,
    maxSteps: 10,
  },
  ci: {
    file: ".github/workflows/verify.yml",
    expect: ["verify:quint", "verify:conformance"],
  },
  // Lemma-only heavy command for demo axiom A14 (BLOCKED/PASS must not flip exit).
  heavy: {
    resultsFile: "verification/results.json",
    commands: { lemma: "true" },
  },
  selftest: {
    entry: "node_modules/@fablab/verify-conformance/bin/verify-conformance.mjs",
    fixtureFiles: [
      "package.json",
      "verify-conformance.config.mjs",
      "spec/demo.qnt",
      ".github/workflows/verify.yml",
    ],
    copyTrees: [
      {
        dir: "node_modules/@fablab/verify-conformance",
        exts: [".mjs", ".json"],
      },
    ],
    cleanChecks: ["quint/package-wiring", "ci/wiring"],
    mutations: [
      {
        axiom: "A2/demo-ci-mutant-killed",
        evidence: "removing verify:quint from CI",
        edits: [
          {
            file: ".github/workflows/verify.yml",
            from: "run: verify:quint",
            to: "run: verify:quint-disabled",
          },
        ],
        expect: "ci/wiring",
      },
    ],
    deleteCase: {
      axiom: "A3/missing-artifact-fails",
      file: "spec/demo.qnt",
      expect: "integrity/artifacts-present",
    },
  },
};
