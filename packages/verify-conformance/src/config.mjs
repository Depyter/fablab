// Config discovery + defaults for verify-conformance.
//
// A consumer project supplies `verify-conformance.config.mjs` (or .js/.json)
// at its root describing where its proof artifacts live. Anything omitted
// falls back to the generic defaults below; checks whose inputs are absent
// are skipped (reported as such), never silently PASSed — see axiom A3 in
// verification/tool-axioms.md of the FabLab repo / README here.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_CONFIG = {
  // Files that MUST exist, or integrity/artifacts-present FAILs.
  required: ["package.json"],
  // LemmaScript/Dafny verified functions live here (*.ts + committed .dfy).
  verifiedDir: null,
  // Hand-encoded SMT specs: { file, theorems: {T1: ["symbol", ...]}, symbolRoots, testRoots }
  z3: null,
  // Quint/TLA+ specs directory + the package script expected to model-check them.
  quint: {
    specsDir: "spec",
    script: "verify:quint",
    samples: 30,
    seed: 42,
    maxSteps: 30,
  },
  // CI workflow that must run the verify steps.
  ci: { file: ".github/workflows/verify.yml", expect: [] },
  // Spec<->code constant drift rules (see README for extractor kinds).
  drift: [],
  // Endpoint inventory -> test-reference coverage (Convex-shaped projects).
  endpoints: null,
  // Doc-claim auditing: fast-check-style claim probes + heavy-results compare.
  docs: null,
  // Heavy mode: shell commands whose fresh numbers docs are compared against.
  heavy: null,
  // Self-test (tool axioms): fixture assembly + killing mutants.
  selftest: null,
};

const CONFIG_FILES = [
  "verify-conformance.config.mjs",
  "verify-conformance.config.js",
  "verify-conformance.config.json",
];

export function findConfigFile(cwd) {
  for (const f of CONFIG_FILES) {
    const p = path.join(cwd, f);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/**
 * Load consumer config. Explicit path wins; otherwise auto-discover in cwd.
 * `.mjs`/`.js` configs are imported (they may export parser functions);
 * `.json` configs are parsed. Sections merge shallowly over defaults.
 */
export async function loadConfig(cwd = process.cwd(), explicitPath = null) {
  const file = explicitPath
    ? path.resolve(cwd, explicitPath)
    : findConfigFile(cwd);
  if (!file)
    return { config: structuredClone(DEFAULT_CONFIG), configFile: null };
  let user;
  if (file.endsWith(".json")) {
    user = JSON.parse(fs.readFileSync(file, "utf8"));
  } else {
    const mod = await import(pathToFileURL(file).href);
    user = mod.default ?? mod.config ?? {};
  }
  const KNOWN_KEYS = new Set(Object.keys(DEFAULT_CONFIG));
  const unknown = Object.keys(user).filter((k) => !KNOWN_KEYS.has(k));
  if (unknown.length)
    throw new Error(
      `unknown config key(s): ${unknown.join(", ")} (known: ${[...KNOWN_KEYS].join(", ")}) — a typo here would silently disable checks`,
    );
  // Nested sections validate too: a typo'd nested key (e.g. z3.theorem:
  // instead of theorems:) must fail loudly, not silently disable checks.
  const NESTED = {
    z3: ["file", "theorems", "symbolRoots", "testRoots"],
    quint: ["specsDir", "script", "samples", "seed", "maxSteps"],
    ci: ["file", "expect"],
    endpoints: ["dir", "corpusDirs", "excludePrefixes", "allowlistFile"],
    docs: [
      "files",
      "statefulClaim",
      "progressFile",
      "evidenceHeading",
      "resultsFile",
      "maxResultsAgeDays",
      "heavy",
    ],
    heavy: ["commands", "parsers", "resultsFile"],
    selftest: [
      "entry",
      "fixtureFiles",
      "copyTrees",
      "cleanChecks",
      "tautologyCheck",
      "mutations",
      "deleteCase",
      "probes",
    ],
  };
  for (const [section, keys] of Object.entries(NESTED)) {
    const val = user?.[section];
    if (val && typeof val === "object" && !Array.isArray(val)) {
      const bad = Object.keys(val).filter((k) => !keys.includes(k));
      if (bad.length)
        throw new Error(
          `unknown config key(s) in ${section}: ${bad.join(", ")} (known: ${keys.join(", ")})`,
        );
    }
  }
  if (user?.docs?.statefulClaim) {
    const bad = Object.keys(user.docs.statefulClaim).filter(
      (k) => !["claimRegex", "corpusDir", "probe"].includes(k),
    );
    if (bad.length)
      throw new Error(
        `unknown config key(s) in docs.statefulClaim: ${bad.join(", ")} (known: claimRegex, corpusDir, probe)`,
      );
  }
  const config = { ...structuredClone(DEFAULT_CONFIG), ...user };
  for (const k of ["quint", "ci"]) {
    if (user?.[k]) config[k] = { ...DEFAULT_CONFIG[k], ...user[k] };
  }
  config.__file = file;
  return { config, configFile: file };
}
