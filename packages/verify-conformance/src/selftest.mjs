// Tool-axiom self-test: builds fixture trees from the consumer's own files,
// applies killing mutants, and asserts the checker catches each one.
// Axiom statements: see verification/tool-axioms.md (FabLab) / README.
// Emits A1/A4/A5/A7/A8 + one A2* per configured mutation + A3 + A6 probes.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PARSERS, runAudit } from "./audit.mjs";
import { loadConfig } from "./config.mjs";

export async function runSelfTest({
  config,
  root = process.cwd(),
  log = console.log,
}) {
  const st = config.selftest;
  if (!st) {
    log(
      "BLOCKED selftest/config — no selftest section in config; tool axioms cannot be exercised",
    );
    return { axioms: [], exitCode: 1 };
  }
  const axioms = [];
  const axiom = (id, pass, evidence) => {
    axioms.push({ id, pass, evidence });
    log(`${pass ? "PASS" : "FAIL"}    ${id} — ${evidence}`);
  };
  const mkFixture = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "verify-conformance-"));
    for (const f of st.fixtureFiles ?? []) {
      const dest = path.join(dir, f);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(root, f), dest);
    }
    for (const { dir: rel, exts } of st.copyTrees ?? []) {
      fs.cpSync(path.join(root, rel), path.join(dir, rel), {
        recursive: true,
        filter: (src) => {
          const r = path.relative(root, src);
          if (r.split(path.sep).includes("_generated")) return false;
          // Exclude a top-level node_modules install, but allow copying a
          // tree that legitimately lives under node_modules/ (e.g. the
          // installed package itself in a consumer fixture).
          if (
            !rel.startsWith("node_modules") &&
            r.split(path.sep).includes("node_modules")
          )
            return false;
          return (
            exts.some((e) => src.endsWith(e)) || fs.statSync(src).isDirectory()
          );
        },
      });
    }
    return dir;
  };
  const runTool = (dir, { simulate = false, extraArgs = [] } = {}) =>
    spawnSync(
      "node",
      [
        path.join(dir, st.entry),
        ...(simulate ? [] : ["--no-simulate"]),
        ...extraArgs,
      ],
      {
        cwd: dir,
        encoding: "utf8",
        timeout: simulate ? 600_000 : 180_000,
      },
    );
  const statusOf = (out, id) => {
    const line = (out ?? "").split("\n").find((l) => l.includes(` ${id} —`));
    return line ? line.trim().split(/\s+/)[0] : "(absent)";
  };
  const hashTree = (dir) => {
    const h = createHash("sha256");
    const files = [];
    const rec = (d, rel) => {
      if (!fs.existsSync(path.join(d, rel))) return;
      for (const e of fs
        .readdirSync(path.join(d, rel), { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name))) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) rec(d, r);
        else files.push(r);
      }
    };
    rec(dir, "");
    for (const f of files)
      h.update(
        `${f}\0${fs.readFileSync(path.join(dir, f)).toString("binary")}`,
      );
    return h.digest("hex");
  };
  const applyMutation = (dir, mut) => {
    for (const e of mut.edits ?? []) {
      const p = path.join(dir, e.file);
      const s = fs.readFileSync(p, "utf8");
      if (!s.includes(e.from))
        throw new Error(`mutation anchor not found in ${e.file}: ${e.from}`);
      fs.writeFileSync(p, s.replaceAll(e.from, e.to));
    }
    for (const a of mut.appends ?? [])
      fs.appendFileSync(path.join(dir, a.file), a.text);
    for (const w of mut.writes ?? []) {
      const p = path.join(dir, w.file);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(
        p,
        w.json ? `${JSON.stringify(w.json, null, 2)}\n` : w.content,
      );
    }
  };

  const dirs = [];
  let mutantExitOk = false;
  try {
    const clean = mkFixture();
    dirs.push(clean);
    const hashBefore = hashTree(clean);
    const r1 = runTool(clean);
    const r2 = runTool(clean);
    const hashAfter = hashTree(clean);
    const cleanChecks = st.cleanChecks ?? [];
    const cleanOk =
      r1.status === 0 &&
      cleanChecks.every((id) => statusOf(r1.stdout, id) === "PASS");
    axiom(
      "A1/clean-tree-passes",
      cleanOk,
      `unmutated fixture exits ${r1.status} (${cleanChecks.map((id) => `${id}=${statusOf(r1.stdout, id)}`).join(", ")})${r1.error ? ` spawn error: ${r1.error.message}` : ""}`,
    );
    axiom(
      "A4/determinism",
      (r1.stdout ?? "") === (r2.stdout ?? "") && r1.status === r2.status,
      "two static runs on the same tree produce byte-identical verdicts",
    );
    axiom(
      "A8/static-run-readonly",
      hashBefore === hashAfter,
      "fixture tree hash unchanged by static runs (no --json/--heavy)",
    );
    if (st.tautologyCheck) {
      axiom(
        "A5/tautology-flagged",
        statusOf(r1.stdout, st.tautologyCheck) === "WARN",
        `${st.tautologyCheck} is WARN-labelled, never counted as code evidence`,
      );
    }

    // --- in-process axioms about the tool's own machinery ---
    {
      const quintOut = [
        "Progress(3) at t: 1000 distinct states found (900 ds/min), 5 states left on queue.",
        "12345 states generated, 111 distinct states found, 0 states left on queue.",
        "Progress(2) at t: 999 distinct states found (500 ds/min), 3 states left on queue.",
        "678 states generated, 222 distinct states found, 0 states left on queue.",
      ].join("\n");
      const vitestOut =
        " Test Files  33 passed (33)\n      Tests  300 passed (300)\n";
      const parsersOk =
        JSON.stringify(PARSERS.quintDistinctStates(quintOut)) === "[111,222]" &&
        JSON.stringify(PARSERS.vitestCounts(vitestOut)) ===
          '{"files":33,"tests":300}' &&
        PARSERS.z3PassCount("PASS  T1 x\nPASS  T2 y\nFAIL  T3 z") === 2;
      axiom(
        "A9/heavy-parsers-pinned",
        parsersOk,
        "PARSERS: quint finals-only ([111,222] despite Progress lines), vitest counts, z3 PASS count — regression for the 2026-12-22 progress-line parser bug",
      );
    }
    {
      const empty = fs.mkdtempSync(path.join(os.tmpdir(), "vc-empty-"));
      dirs.push(empty);
      const def = await loadConfig(empty);
      fs.writeFileSync(path.join(empty, "broken.json"), "{oops");
      let badThrows = false;
      try {
        await loadConfig(empty, "broken.json");
      } catch {
        badThrows = true;
      }
      axiom(
        "A10/config-loading",
        def.configFile === null &&
          def.config.required.includes("package.json") &&
          badThrows,
        "no config => generic defaults (required: package.json); malformed JSON config throws instead of being silently ignored",
      );
    }
    {
      const { config: fxConfig } = await loadConfig(clean);
      const lib = await runAudit({
        config: fxConfig,
        root: clean,
        simulate: false,
        log: () => {},
      });
      const spawnStatus = new Map();
      for (const line of (r1.stdout ?? "").split("\n")) {
        const m = line.match(/^(PASS|FAIL|WARN|BLOCKED)\s+(\S+) —/);
        if (m) spawnStatus.set(m[2], m[1]);
      }
      const agree =
        lib.checks.length > 0 &&
        lib.checks.every((c) => spawnStatus.get(c.id) === c.status) &&
        lib.exitCode === r1.status;
      axiom(
        "A12/library-cli-agreement",
        agree,
        `runAudit() library verdicts == CLI spawn verdicts on the same tree (${lib.checks.length} checks, exit ${lib.exitCode})`,
      );

      const stripped = {
        ...fxConfig,
        verifiedDir: null,
        z3: null,
        endpoints: null,
        docs: null,
        drift: [],
      };
      const bare = await runAudit({
        config: stripped,
        root: clean,
        simulate: false,
        log: () => {},
      });
      const bareIds = bare.checks.map((c) => c.id);
      axiom(
        "A13/skip-honesty",
        bareIds.includes("integrity/artifacts-present") &&
          !bareIds.some(
            (id) => id.startsWith("z3/") || id.startsWith("lemma/"),
          ),
        "with z3/lemma/endpoints/docs sections removed, those checks are ABSENT — never emitted as PASS",
      );
    }
    {
      const mf = mkFixture();
      dirs.push(mf);
      const r = runTool(mf, { extraArgs: ["--json", "manifest.json"] });
      let manifestOk = false;
      let detail = `exit ${r.status}`;
      try {
        const man = JSON.parse(
          fs.readFileSync(path.join(mf, "manifest.json"), "utf8"),
        );
        const sum = `${man.counts.PASS} pass, ${man.counts.FAIL} fail`;
        manifestOk =
          r.status === 0 &&
          man.checks.length > 0 &&
          typeof man.generatedAt === "string" &&
          man.counts.PASS +
            man.counts.FAIL +
            man.counts.WARN +
            man.counts.BLOCKED ===
            man.checks.length &&
          (r.stdout ?? "").includes(sum);
        detail = `manifest parses, counts (${sum}) match stdout summary, ${man.checks.length} checks`;
      } catch (e) {
        detail = `manifest unreadable: ${e.message}`;
      }
      axiom("A11/json-manifest", manifestOk, detail);
    }

    for (const mut of st.mutations ?? []) {
      const dir = mkFixture();
      dirs.push(dir);
      let killed = false;
      let detail = "";
      try {
        applyMutation(dir, mut);
        const r = runTool(dir, { simulate: Boolean(mut.simulate) });
        const want = mut.expectStatus ?? "FAIL";
        killed = r.status === 1 && statusOf(r.stdout, mut.expect) === want;
        detail = `${mut.evidence ?? mut.axiom} => ${mut.expect} ${statusOf(r.stdout, mut.expect)}, exit ${r.status}`;
        if (r.status === 1) mutantExitOk = true;
      } catch (e) {
        detail = `mutation itself failed: ${e.message}`;
      }
      axiom(mut.axiom, killed, detail);
    }

    if (st.deleteCase) {
      const dir = mkFixture();
      dirs.push(dir);
      fs.rmSync(path.join(dir, st.deleteCase.file));
      const r = runTool(dir);
      axiom(
        st.deleteCase.axiom,
        r.status === 1 && statusOf(r.stdout, st.deleteCase.expect) === "FAIL",
        `deleting ${st.deleteCase.file} => ${st.deleteCase.expect} FAIL, exit ${r.status}`,
      );
      if (r.status === 1) mutantExitOk = true;
    }

    for (const probe of st.probes ?? []) {
      const text = fs.readFileSync(path.join(root, probe.file), "utf8");
      const ok = (probe.contains ?? []).every((c) => text.includes(c));
      axiom(
        probe.axiom,
        ok,
        probe.evidence ??
          `${probe.file} contains all oracle-independence probes`,
      );
    }

    axiom(
      "A7/exit-code-contract",
      r1.status === 0 && mutantExitOk,
      `clean tree exit 0; mutant trees exit 1 (WARN/BLOCKED alone never flip the code)`,
    );
  } finally {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  }
  const failed = axioms.filter((a) => !a.pass);
  log(`\n${axioms.length - failed.length}/${axioms.length} tool axioms hold`);
  return { axioms, exitCode: failed.length ? 1 : 0 };
}
