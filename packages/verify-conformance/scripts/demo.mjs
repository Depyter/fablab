#!/usr/bin/env node
// Packaging proof: npm-pack this package, install the tarball into a fresh
// consumer project (examples/minimal-project), and run the installed CLI
// (audit + tool-axiom self-test) there. Run: bun run demo (in this package).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const keep = process.argv.includes("--keep");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "verify-conformance-demo-"));
const consumer = path.join(tmp, "consumer");
const run = (cmd, args, cwd) => {
  const r = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    timeout: 600_000,
    env: { ...process.env, npm_config_update_notifier: "false" },
  });
  return r;
};
const must = (r, what) => {
  if (r.status !== 0) {
    console.error(
      `DEMO FAIL at ${what}:\n${r.stdout ?? ""}\n${r.stderr ?? ""}`,
    );
    process.exit(1);
  }
  return r;
};

try {
  console.log(`demo workdir: ${tmp}`);
  // 1. Pack.
  const pack = must(
    run("npm", ["pack", "--pack-destination", tmp], pkgRoot),
    "npm pack",
  );
  const tarball = pack.stdout.trim().split("\n").pop().trim();
  const tarballPath = path.join(tmp, path.basename(tarball));
  console.log(`packed: ${tarballPath}`);

  // 2. Fresh consumer project from the committed example.
  fs.cpSync(path.join(pkgRoot, "examples/minimal-project"), consumer, {
    recursive: true,
  });
  const demoPkg = JSON.parse(
    fs.readFileSync(path.join(consumer, "package.json"), "utf8"),
  );
  demoPkg.devDependencies = {
    "@fablab/verify-conformance": `file:${tarballPath}`,
  };
  fs.writeFileSync(
    path.join(consumer, "package.json"),
    `${JSON.stringify(demoPkg, null, 2)}\n`,
  );
  must(
    run(
      "npm",
      [
        "install",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--loglevel=error",
      ],
      consumer,
    ),
    "npm install tarball",
  );
  console.log("installed tarball into fresh consumer project");

  // 3. Installed CLI: static audit (+ seeded Quint simulation).
  const bin = path.join(consumer, "node_modules/.bin/verify-conformance");
  const audit = must(
    run(bin, [], consumer),
    "installed verify-conformance audit",
  );
  console.log(audit.stdout);
  if (
    !audit.stdout.includes("quint/simulate") ||
    !audit.stdout.includes("PASS")
  )
    throw new Error("audit output missing expected PASS lines");

  // 4. Installed CLI: tool-axiom self-test inside the consumer project.
  const self = must(
    run(bin, ["--self-test"], consumer),
    "installed verify-conformance --self-test",
  );
  console.log(self.stdout);
  if (!self.stdout.includes("tool axioms hold"))
    throw new Error("self-test output missing axiom summary");

  // 5. A14: heavy lemma is BLOCKED (no dafny) or PASS — either way exit 0
  //    and results.json records it verbatim. BLOCKED never masquerades.
  const heavy = must(
    run(bin, ["--heavy", "--no-simulate"], consumer),
    "installed heavy run",
  );
  const heavyResults = JSON.parse(
    fs.readFileSync(path.join(consumer, "verification/results.json"), "utf8"),
  );
  const lemmaLine = heavy.stdout
    .split("\n")
    .find((l) => l.includes("heavy/lemma"));
  const stdoutMatches =
    heavyResults.lemma === "pass"
      ? lemmaLine?.startsWith("PASS")
      : lemmaLine?.startsWith("BLOCKED");
  console.log(
    `PASS    A14/heavy-blocked-contract — heavy/lemma=${heavyResults.lemma} recorded verbatim and stdout line agrees (${lemmaLine?.trim().split(" ")[0]}), exit 0 preserved`,
  );
  if (
    !["pass", "blocked:no-dafny-on-path"].includes(heavyResults.lemma) ||
    !stdoutMatches
  )
    throw new Error(
      `heavy lemma stdout/results mismatch: results=${heavyResults.lemma} line=${lemmaLine}`,
    );

  // 6. A15: seeded simulation is deterministic across runs.
  const sim1 = must(
    run(bin, [], consumer),
    "installed audit (sim determinism 1)",
  );
  const sim2 = must(
    run(bin, [], consumer),
    "installed audit (sim determinism 2)",
  );
  if (!sim1.stdout || sim1.stdout !== sim2.stdout)
    throw new Error("seeded audit stdout differs across runs");
  if (!sim1.stdout.includes("quint/simulate"))
    throw new Error("quint/simulate line missing");
  console.log(
    "PASS    A15/simulate-determinism — full audit stdout identical across two seeded runs (incl. quint/simulate)",
  );

  // 7+. A20-A23: lying/failing heavy commands are labelled FAILs with
  //    exit 1, never silent greens. Each case copies the consumer (minus
  //    installed deps), swaps the single heavy command, and runs the
  //    installed bin from the first consumer against the copy.
  const heavyCases = [
    {
      axiom: "A20/heavy-failure-labelled",
      key: "kernel",
      cmd: "false",
      expect: "heavy/kernel",
    },
    {
      axiom: "A21/heavy-z3-count-labelled",
      key: "z3",
      cmd: "true",
      expect: "heavy/z3",
    },
    {
      axiom: "A22/heavy-quint-labelled",
      key: "quint",
      cmd: "true",
      expect: "heavy/quint-tlc",
    },
    {
      axiom: "A23/heavy-testonce-labelled",
      key: "testOnce",
      cmd: "true",
      expect: "heavy/test-once",
    },
  ];
  let caseNo = 2;
  for (const hx of heavyCases) {
    const dir = path.join(tmp, `consumer-${hx.key}`);
    fs.cpSync(consumer, dir, {
      recursive: true,
      filter: (src) => !src.split(path.sep).includes("node_modules"),
    });
    const cfgPath = path.join(dir, "verify-conformance.config.mjs");
    const cfgText = fs.readFileSync(cfgPath, "utf8");
    if (!cfgText.includes('lemma: "true"'))
      throw new Error("demo config anchor missing: lemma heavy command");
    fs.writeFileSync(
      cfgPath,
      cfgText.replace('lemma: "true"', `${hx.key}: "${hx.cmd}"`),
    );
    const broken = run(bin, ["--heavy", "--no-simulate"], dir);
    if (
      broken.status !== 1 ||
      !(broken.stdout ?? "").includes(`FAIL    ${hx.expect}`)
    )
      throw new Error(
        `${hx.axiom} not labelled FAIL/exit1: exit=${broken.status} out=${broken.stdout}`,
      );
    console.log(
      `PASS    ${hx.axiom} — heavy command ${hx.key}="${hx.cmd}" => FAIL ${hx.expect}, exit 1`,
    );
    caseNo++;
  }
  void caseNo;

  console.log(
    "DEMO OK: packed @fablab/verify-conformance runs standalone in a fresh project (audit + axioms)",
  );
} finally {
  if (!keep) fs.rmSync(tmp, { recursive: true, force: true });
  else console.log(`kept: ${tmp}`);
}
