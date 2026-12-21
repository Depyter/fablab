#!/usr/bin/env node
// CLI: verify-conformance [--config path] [--heavy] [--no-simulate]
//      [--simulate-samples N] [--json path] [--self-test]
import fs from "node:fs";
import path from "node:path";
import { runAudit } from "./audit.mjs";
import { loadConfig } from "./config.mjs";
import { runSelfTest } from "./selftest.mjs";

export async function main(
  argv = process.argv.slice(2),
  { cwd = process.cwd(), log = console.log } = {},
) {
  const args = argv;
  const opt = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : null;
  };
  const { config, configFile } = await loadConfig(cwd, opt("--config"));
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
    simulateSamples: opt("--simulate-samples")
      ? Number(opt("--simulate-samples"))
      : null,
    heavy: args.includes("--heavy"),
    log,
  });
  const jsonOut = opt("--json");
  if (jsonOut) {
    fs.writeFileSync(
      path.join(cwd, jsonOut),
      `${JSON.stringify(
        { generatedAt: new Date().toISOString(), configFile, counts, checks },
        null,
        2,
      )}\n`,
    );
    log(`Wrote ${jsonOut}`);
  }
  return exitCode;
}
