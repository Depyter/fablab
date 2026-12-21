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

  console.log(
    "DEMO OK: packed @fablab/verify-conformance runs standalone in a fresh project (audit + axioms)",
  );
} finally {
  if (!keep) fs.rmSync(tmp, { recursive: true, force: true });
  else console.log(`kept: ${tmp}`);
}
