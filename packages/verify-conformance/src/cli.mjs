#!/usr/bin/env node
// CLI: verify-conformance [--config path] [--heavy] [--no-simulate]
//      [--simulate-samples N] [--json path] [--self-test] [--help] [--version]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runAudit } from "./audit.mjs";
import { loadConfig } from "./config.mjs";
import { runSelfTest } from "./selftest.mjs";

const VALUE_FLAGS = ["--json", "--config", "--simulate-samples"];
const BOOL_FLAGS = [
  "--heavy",
  "--no-simulate",
  "--self-test",
  "--help",
  "--version",
  "-h",
  "-v",
];

export const USAGE = `verify-conformance — prove your formal-verification artifacts are implemented in your code

Usage:
  verify-conformance [options]

Options:
  --config <path>            config file (default: auto-discover verify-conformance.config.{mjs,js,json} in cwd)
  --heavy                    run heavy commands (kernel/z3/lemma/quint/tests), write results.json, then audit docs against it
  --no-simulate              skip seeded Quint simulation (quint run)
  --simulate-samples <N>     simulation samples per spec (positive integer)
  --json <path>              write a machine-readable manifest of all checks
  --self-test                run the tool-axiom self-test (fixture mutants)
  --help, -h                 show this help and exit 0
  --version, -v              print version and exit 0

Exit codes: 0 = no FAIL, 1 = at least one FAIL, 2 = usage/config error.
WARN and BLOCKED never change the exit code but are always printed.`;

function packageVersion() {
  try {
    const pkgPath = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "../package.json",
    );
    return JSON.parse(fs.readFileSync(pkgPath, "utf8")).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export async function main(
  argv = process.argv.slice(2),
  { cwd = process.cwd(), log = console.log } = {},
) {
  const args = argv;
  // Validate arguments BEFORE loading config or auditing anything.
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (VALUE_FLAGS.includes(a)) {
      if (i + 1 >= args.length || args[i + 1].startsWith("--")) {
        log(`error: ${a} requires a value\n\n${USAGE}`);
        return 2;
      }
      i++;
      continue;
    }
    if (BOOL_FLAGS.includes(a)) continue;
    log(`error: unknown argument "${a}"\n\n${USAGE}`);
    return 2;
  }
  if (args.includes("--help") || args.includes("-h")) {
    log(USAGE);
    return 0;
  }
  if (args.includes("--version") || args.includes("-v")) {
    log(packageVersion());
    return 0;
  }
  const samplesIdx = args.indexOf("--simulate-samples");
  if (samplesIdx >= 0) {
    const n = Number(args[samplesIdx + 1]);
    if (!Number.isInteger(n) || n <= 0) {
      log(`error: --simulate-samples must be a positive integer\n\n${USAGE}`);
      return 2;
    }
  }
  const opt = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : null;
  };
  let loaded;
  try {
    loaded = await loadConfig(cwd, opt("--config"));
  } catch (e) {
    log(`error: ${e.message}`);
    return 2;
  }
  const { config, configFile } = loaded;
  if (args.includes("--self-test")) {
    log(
      `verify-conformance self-test${configFile ? ` (config: ${path.basename(configFile)})` : " (default config)"}`,
    );
    const { exitCode } = await runSelfTest({ config, root: cwd, log });
    return exitCode;
  }
  const { checks, counts, exitCode } = await runAudit({
    config,
    root: cwd,
    simulate: !args.includes("--no-simulate"),
    simulateSamples: samplesIdx >= 0 ? Number(args[samplesIdx + 1]) : null,
    heavy: args.includes("--heavy"),
    log,
  });
  const jsonOut = opt("--json");
  if (jsonOut) {
    fs.writeFileSync(
      path.join(cwd, jsonOut),
      `${JSON.stringify({ generatedAt: new Date().toISOString(), configFile, counts, checks }, null, 2)}\n`,
    );
    log(`Wrote ${jsonOut}`);
  }
  return exitCode;
}
