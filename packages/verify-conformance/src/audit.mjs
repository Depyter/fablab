// Core conformance audit. Every check is labelled honestly:
// PASS/FAIL/WARN/BLOCKED with evidence. This module proves nothing new —
// it audits the links claim -> artifact -> CI wiring -> spec constants ==
// code constants -> doc numbers == fresh heavy run -> endpoint coverage.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export async function runAudit({
  config,
  root = process.cwd(),
  simulate = true,
  simulateSamples = null,
  heavy = false,
  log = console.log,
}) {
  const checks = [];
  const check = (id, status, evidence) => {
    checks.push({ id, status, evidence });
    log(`${status.padEnd(7)} ${id} — ${evidence}`);
  };
  const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
  const exists = (p) => fs.existsSync(path.join(root, p));
  const walk = (dir, out = []) => {
    if (!exists(dir)) return out;
    for (const e of fs.readdirSync(path.join(root, dir), {
      withFileTypes: true,
    })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === "_generated" || e.name === "node_modules") continue;
        walk(p, out);
      } else out.push(p);
    }
    return out;
  };
  const setEq = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
  const quoted = (s) => [...s.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const readJson = (p) => JSON.parse(read(p));

  // --- A3: required artifacts present (hard FAIL, never silent pass) ---
  {
    const missing = (config.required ?? []).filter((p) => !exists(p));
    if (missing.length) {
      check(
        "integrity/artifacts-present",
        "FAIL",
        `required verification artifacts missing: ${missing.join(", ")}`,
      );
      return finish();
    }
    check(
      "integrity/artifacts-present",
      "PASS",
      `all ${config.required.length} required artifact(s) present`,
    );
  }

  const pkg = exists("package.json")
    ? readJson("package.json")
    : { scripts: {} };

  // --- integrity: no proof escape hatches in verified sources ---
  if (config.verifiedDir) {
    const offenders = walk(config.verifiedDir)
      .filter((f) => exists(f))
      .filter((f) => /assume\s*\{:axiom\}|\/\/@\s*assume/.test(read(f)));
    check(
      "integrity/no-axioms",
      offenders.length === 0 ? "PASS" : "FAIL",
      offenders.length === 0
        ? `no assume {:axiom} / //@ assume under ${config.verifiedDir}/`
        : `escape hatches in: ${offenders.join(", ")}`,
    );

    // --- lemma: verified fns imported by real code, .dfy artifacts in sync ---
    const problems = [];
    const notes = [];
    const elsewhere = walk("shared")
      .filter((x) => !x.startsWith(config.verifiedDir) && x.endsWith(".ts"))
      .map((x) => read(x))
      .join("\n");
    for (const f of walk(config.verifiedDir).filter((x) => x.endsWith(".ts"))) {
      const s = read(f);
      const fns = [...s.matchAll(/export function (\w+)/g)].map((m) => m[1]);
      for (const fn of fns) {
        if (!elsewhere.includes(fn))
          problems.push(
            `${fn} (${f}) is not imported by any code outside ${config.verifiedDir}/`,
          );
        if (!s.includes("//@ ensures"))
          problems.push(`${fn} has no //@ ensures contract`);
      }
      const base = f.replace(/\.ts$/, "");
      if (!exists(`${base}.dfy`))
        problems.push(`${base}.dfy missing (committed Dafny artifact)`);
      if (!exists(`${base}.dfy.gen`))
        problems.push(`${base}.dfy.gen missing (lemmascript generation)`);
      if (exists(`${base}.dfy`) && exists(`${base}.dfy.gen`)) {
        const sig = (t) =>
          [...t.matchAll(/function (\w+)|lemma (\w+)/g)]
            .map((m) => m[1] ?? m[2])
            .sort()
            .join(",");
        if (sig(read(`${base}.dfy`)) !== sig(read(`${base}.dfy.gen`)))
          problems.push(
            `${base}.dfy signatures drifted from .dfy.gen (regenerate with lsc)`,
          );
        else notes.push(`${base}: .dfy/.dfy.gen signatures in sync`);
        if (!/lemma/.test(read(`${base}.dfy`)))
          problems.push(`${base}.dfy contains no lemma (proof may be vacuous)`);
      }
      notes.push(`${f}: ${fns.length} verified function(s): ${fns.join(", ")}`);
    }
    check(
      "lemma/verified-linked",
      problems.length ? "FAIL" : "PASS",
      problems.length
        ? problems.join("; ")
        : notes.join(" | ") || "no verified files found",
    );
  }

  // --- z3: theorems map to tested TS symbols; tautology detector ---
  if (config.z3?.file && exists(config.z3.file)) {
    const z3src = read(config.z3.file);
    const theorems = [...z3src.matchAll(/^\/\/ (T\d+): (.+)$/gm)].map((m) => ({
      id: m[1],
      name: m[2],
    }));
    const expected = config.z3.theorems ?? {};
    const symbolText = (config.z3.symbolRoots ?? ["shared"])
      .flatMap((d) => walk(d).filter((f) => f.endsWith(".ts")))
      .map((x) => read(x))
      .join("\n");
    const testText = (config.z3.testRoots ?? ["test", "shared"])
      .flatMap((d) => walk(d).filter((f) => f.endsWith(".test.ts")))
      .map((x) => read(x))
      .join("\n");
    const problems = [];
    for (const t of theorems) {
      for (const sym of expected[t.id] ?? []) {
        if (
          !symbolText.includes(`function ${sym}`) &&
          !symbolText.includes(`${sym}(`)
        )
          problems.push(`${t.id} (${t.name}): TS symbol ${sym} not found`);
        if (!testText.includes(sym))
          problems.push(
            `${t.id} (${t.name}): ${sym} never referenced by any test — spec<->code link missing`,
          );
      }
    }
    check(
      "z3/theorems-linked",
      problems.length ? "FAIL" : "PASS",
      `${theorems.length} theorem(s) [${theorems.map((t) => t.id).join(", ")}]` +
        (problems.length
          ? `; ${problems.join("; ")}`
          : "; every theorem maps to a tested TS symbol"),
    );
    const andArgs = (name) => {
      const m = z3src.match(
        new RegExp(`const ${name} = And\\(([^;]+)\\);`, "s"),
      );
      return m
        ? m[1]
            .replace(/\s+/g, " ")
            .split(",")
            .map((x) => x.trim())
            .sort()
            .join("|")
        : null;
    };
    const ab = andArgs("ab");
    const ba = andArgs("ba");
    if (ab && ba && ab === ba) {
      check(
        "z3/t4-nontrivial",
        "WARN",
        "T4 encodes And(a1<b2,b1<a2) vs And(b1<a2,a1<b2): identical up to operand order — the 'proof' is commutativity; real evidence is the property test only",
      );
    }
  }

  // --- quint: package wiring, CI wiring, seeded simulation ---
  const specFiles = config.quint
    ? walk(config.quint.specsDir)
        .filter((f) => f.endsWith(".qnt"))
        .sort()
    : [];
  if (config.quint && specFiles.length) {
    const script = pkg.scripts?.[config.quint.script] ?? "";
    // Boundary-aware: "phase1-protocol.qnt.bak" must not count as wired
    // (self-test mutant A2g2 pins this; same class as the CI fix).
    const unwired = specFiles.filter((f) => {
      const base = path.basename(f).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return !new RegExp(`${base}(?![\\w.\\-])`).test(script);
    });
    check(
      "quint/package-wiring",
      unwired.length === 0 ? "PASS" : "FAIL",
      unwired.length === 0
        ? `all ${specFiles.length} spec(s) in package.json ${config.quint.script}`
        : `specs missing from ${config.quint.script}: ${unwired.join(", ")}`,
    );
  }
  if (config.ci?.file && exists(config.ci.file)) {
    const ci = read(config.ci.file);
    const expect = [
      ...(config.ci.expect ?? []),
      ...(config.quint ? [config.quint.script] : []),
    ];
    // Word-boundary match: "verify:quint-disabled" must not count as the
    // verify:quint step being wired (demo self-test mutant pins this).
    const ciMissing = [...new Set(expect)].filter((s) => {
      if (!s) return false;
      const re = new RegExp(
        `${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`,
      );
      return !re.test(ci);
    });
    check(
      "ci/wiring",
      ciMissing.length === 0 ? "PASS" : "FAIL",
      ciMissing.length === 0
        ? `${config.ci.file} runs: ${[...new Set(expect)].join(", ")}`
        : `CI missing steps: ${ciMissing.join(", ")}`,
    );
  }
  if (config.quint && specFiles.length) {
    if (simulate) {
      const samples = simulateSamples ?? config.quint.samples ?? 30;
      const problems = [];
      for (const f of specFiles) {
        const main = read(f).match(/module (\w+) \{/)?.[1];
        const r = spawnSync(
          "bunx",
          [
            "-p",
            "@informalsystems/quint",
            "quint",
            "run",
            `--main=${main}`,
            "--seed",
            String(config.quint.seed ?? 42),
            "--max-samples",
            String(samples),
            "--max-steps",
            String(config.quint.maxSteps ?? 30),
            f,
          ],
          { cwd: root, encoding: "utf8", timeout: 180_000 },
        );
        const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
        if (r.status !== 0 || !out.includes("No violation found"))
          problems.push(`${f} simulation failed (exit ${r.status})`);
      }
      check(
        "quint/simulate",
        problems.length ? "FAIL" : "PASS",
        problems.length
          ? problems.join("; ")
          : `${specFiles.length} spec(s) simulated, seed=${config.quint.seed ?? 42}, ${samples} samples/spec, no invariant violation`,
      );
    } else {
      check("quint/simulate", "WARN", "simulation skipped (--no-simulate)");
    }
  }

  // --- drift rules: spec constants == code constants ---
  for (const rule of config.drift ?? []) {
    try {
      const evidence = applyDriftRule(rule, { read, exists, quoted, setEq });
      check(rule.id, "PASS", evidence);
    } catch (e) {
      check(rule.id, "FAIL", String(e.message ?? e));
    }
  }

  // --- endpoints: inventory vs test/src references ---
  if (config.endpoints?.dir && exists(config.endpoints.dir)) {
    const ep = config.endpoints;
    const endpoints = [];
    for (const f of walk(ep.dir).filter((x) => x.endsWith(".ts"))) {
      if (f.includes("_generated") || f.includes("betterAuth")) continue;
      if ((ep.excludePrefixes ?? []).some((p) => f.startsWith(p))) continue;
      const rel = path
        .relative(ep.dir, f)
        .replace(/\.ts$/, "")
        .split(path.sep)
        .join(".");
      for (const m of read(f).matchAll(
        /export const (\w+) = (authzQuery|authzMutation|authzAction|publicQuery|internalQuery|internalMutation|internalAction)/g,
      ))
        endpoints.push({ ref: `api.${rel}.${m[1]}`, kind: m[2] });
    }
    const corpus = (ep.corpusDirs ?? ["test", "shared", "src"])
      .flatMap((d) => walk(d).filter((f) => /\.(ts|tsx)$/.test(f)))
      .map((x) => read(x))
      .join("\n");
    const allowlist = exists(ep.allowlistFile ?? "")
      ? (JSON.parse(read(ep.allowlistFile)).endpoints ?? {})
      : {};
    const clientUncovered = endpoints.filter(
      (e) => !e.kind.startsWith("internal") && !corpus.includes(e.ref),
    );
    const internalUncovered = endpoints.filter(
      (e) => e.kind.startsWith("internal") && !corpus.includes(e.ref),
    );
    const unallowlisted = clientUncovered.filter((e) => !(e.ref in allowlist));
    check(
      "coverage/client-endpoints",
      unallowlisted.length === 0 ? "PASS" : "FAIL",
      `${endpoints.length} endpoints inventoried; ${endpoints.length - clientUncovered.length - internalUncovered.length} directly referenced by tests/src; ` +
        (unallowlisted.length
          ? `client-callable endpoints with NO test/src reference: ${unallowlisted.map((e) => e.ref).join(", ")}`
          : `all uncovered client endpoints allowlisted with reasons (${clientUncovered.map((e) => e.ref).join(", ") || "none"})`),
    );
    check(
      "coverage/internal-endpoints",
      "WARN",
      `${internalUncovered.length} internal endpoint(s) not directly referenced (typically exercised indirectly via scheduler/crons): ${internalUncovered
        .slice(0, 8)
        .map((e) => e.ref)
        .join(", ")}${internalUncovered.length > 8 ? ", …" : ""}`,
    );
  }

  // --- docs: claim probes + heavy-results comparison ---
  if (config.docs) {
    const docs = config.docs;
    if (docs.statefulClaim) {
      const claimText = (docs.files ?? [])
        .filter(exists)
        .map((f) => read(f))
        .join("\n");
      const claimed = new RegExp(
        docs.statefulClaim.claimRegex ?? "fast-check stateful",
      ).test(claimText);
      const corpusDir = docs.statefulClaim.corpusDir ?? "test";
      const probe = docs.statefulClaim.probe ?? 'from "fast-check"';
      const hasProbe = walk(corpusDir)
        .filter((f) => f.endsWith(".ts"))
        .map((x) => read(x))
        .join("\n")
        .includes(probe);
      if (claimed)
        check(
          "docs/stateful-fastcheck-claim",
          hasProbe ? "PASS" : "FAIL",
          hasProbe
            ? `docs claim is backed: ${corpusDir}/ actually uses ${probe}`
            : `docs claim a test layer the corpus does not contain (no ${probe} under ${corpusDir}/) — claim is false`,
        );
    }
    const resultsFile = docs.resultsFile ?? docs.heavy?.resultsFile;
    if (resultsFile && exists(resultsFile) && exists(docs.progressFile ?? "")) {
      const res = JSON.parse(read(resultsFile));
      const progress = read(docs.progressFile);
      const section = progress.slice(
        progress.indexOf(docs.evidenceHeading ?? "## Verification evidence"),
      );
      const docNums = new Set(
        [
          ...section.matchAll(
            /(\d{1,3}(?:,\d{3})+|\d{4,})\s+(?:distinct\s+)?states/g,
          ),
        ].map((m) => m[1].replace(/,/g, "")),
      );
      const heavyNums = new Set(
        Object.values(res.quintDistinct ?? {}).map(String),
      );
      const stale = [...docNums].filter((n) => !heavyNums.has(n));
      check(
        "docs/quint-state-counts",
        stale.length === 0 ? "PASS" : "FAIL",
        stale.length === 0
          ? `every state count in ${docs.progressFile} matches ${resultsFile} (${[...heavyNums].join(", ")})`
          : `stale state counts in docs (absent from fresh heavy run): ${stale.join(", ")}; fresh=${[...heavyNums].join(", ")}`,
      );
      const problems = [];
      const m = section.match(/\*\*(\d+) files \/ (\d+) tests pass\*\*/);
      if (
        m &&
        res.testOnce &&
        (Number(m[1]) !== res.testOnce.files ||
          Number(m[2]) !== res.testOnce.tests)
      )
        problems.push(
          `test:once doc claim ${m[1]} files/${m[2]} tests != fresh ${res.testOnce.files}/${res.testOnce.tests}`,
        );
      const k = progress.match(
        /verify:kernel` — \*\*(\d+) test files \/ (\d+) tests\*\*/,
      );
      if (
        k &&
        res.kernel &&
        (Number(k[1]) !== res.kernel.files || Number(k[2]) !== res.kernel.tests)
      )
        problems.push(
          `verify:kernel doc claim ${k[1]}/${k[2]} != fresh ${res.kernel.files}/${res.kernel.tests}`,
        );
      check(
        "docs/test-counts",
        problems.length ? "FAIL" : "PASS",
        problems.length
          ? problems.join("; ")
          : "doc test counts match fresh heavy results",
      );
      check(
        "docs/heavy-evidence-freshness",
        "PASS",
        `${resultsFile} generated ${res.generatedAt} (re-run with --heavy to refresh)`,
      );
    } else if (resultsFile) {
      check(
        "docs/heavy-evidence",
        "WARN",
        `${resultsFile} absent — doc numbers unverified by this tool (run with --heavy)`,
      );
    }
  }

  // --- heavy: fresh runs -> results.json ---
  if (heavy && config.heavy?.commands) {
    const results = await runHeavy({ config, root, specFiles, check, log });
    const rf =
      config.heavy.resultsFile ??
      config.docs?.resultsFile ??
      "verification/results.json";
    fs.mkdirSync(path.dirname(path.join(root, rf)), { recursive: true });
    fs.writeFileSync(
      path.join(root, rf),
      `${JSON.stringify(results, null, 2)}\n`,
    );
    log(`\nWrote ${rf} (re-run static audit to compare docs against it)`);
  }

  return finish();

  function finish() {
    const counts = { PASS: 0, FAIL: 0, WARN: 0, BLOCKED: 0 };
    for (const c of checks) counts[c.status]++;
    log(
      `\n${counts.PASS} pass, ${counts.FAIL} fail, ${counts.WARN} warn, ${counts.BLOCKED} blocked (${checks.length} checks)`,
    );
    return { checks, counts, exitCode: counts.FAIL > 0 ? 1 : 0 };
  }
}

function applyDriftRule(rule, { read, exists, quoted, setEq }) {
  if (!exists(rule.codeFile))
    throw new Error(`code file missing: ${rule.codeFile}`);
  if (!exists(rule.specFile))
    throw new Error(`spec file missing: ${rule.specFile}`);
  const code = read(rule.codeFile);
  const spec = read(rule.specFile);

  if (rule.kind === "transitions") {
    const block = code.slice(
      code.indexOf(rule.codeStart),
      rule.codeEnd ? code.indexOf(rule.codeEnd) : undefined,
    );
    const trans = block.slice(
      block.indexOf(`${rule.codeList ?? "transitions"}: {`),
      block.indexOf("paymentStates"),
    );
    const edges = new Map();
    for (const m of trans.matchAll(/(\w+): \[([^\]]*)\]/g))
      edges.set(m[1], new Set(quoted(m[2])));
    const specEdges = new Map();
    for (const m of spec.matchAll(
      /src == "(\w+)"\s+and\s+dst(?:\.in\(Set\(([^)]*)\)| == "(\w+)")/g,
    )) {
      specEdges.set(m[1], new Set(m[3] ? [m[3]] : quoted(m[2])));
    }
    const problems = [];
    if (specEdges.size === 0)
      throw new Error(
        "could not parse isEdge clauses from spec (parser drift?)",
      );
    if (edges.size === 0)
      throw new Error(
        `could not parse ${rule.codeList ?? "transitions"} from ${rule.codeFile} (parser drift?)`,
      );
    for (const [from, targets] of edges) {
      const want = specEdges.get(from);
      if (!want) problems.push(`code edge ${from}->[...] absent from spec`);
      else if (!setEq(want, targets))
        problems.push(
          `${from}: code {${[...targets].sort()}} != spec {${[...want].sort()}}`,
        );
    }
    for (const from of specEdges.keys())
      if (!edges.has(from))
        problems.push(`spec edge ${from} absent from code transitions`);
    if (rule.specStates) {
      const specStates = new Set(
        quoted(
          spec.match(
            new RegExp(`pure val ${rule.specStates} = Set\\(([^)]*)\\)`),
          )?.[1] ?? "",
        ),
      );
      const codeStates = new Set(
        quoted(
          code.match(
            new RegExp(
              `const ${rule.codeStates ?? rule.specStates} = \\[([\\s\\S]*?)\\]`,
            ),
          )?.[1] ?? "",
        ),
      );
      if (specStates.size && codeStates.size && !setEq(codeStates, specStates))
        problems.push(
          `code states {${[...codeStates].sort()}} != spec ${rule.specStates} {${[...specStates].sort()}}`,
        );
    }
    if (problems.length) throw new Error(problems.join("; "));
    const n = [...edges.values()].reduce((a, s) => a + s.size, 0);
    return `${rule.codeFile} ${rule.codeStart} (${n} edges) == ${rule.specFile} spec relation`;
  }

  if (rule.kind === "namedSliceSet") {
    const codeSet = new Set(
      quoted(
        code.match(
          new RegExp(`export const ${rule.codeList} = \\[([\\s\\S]*?)\\]`),
        )?.[1] ?? "",
      ),
    );
    const slice = spec.slice(
      spec.indexOf(rule.specSlice[0]),
      spec.indexOf(rule.specSlice[1]),
    );
    const specSet = new Set(
      [
        ...slice.matchAll(new RegExp(rule.specPattern ?? 's == "(\\w+)"', "g")),
      ].map((m) => m[1]),
    );
    if (!setEq(codeSet, specSet) || codeSet.size === 0)
      throw new Error(
        `${rule.codeFile} ${rule.codeList} {${[...codeSet].sort()}} != ${rule.specFile} {${[...specSet].sort()}}`,
      );
    return `${rule.codeList} {${[...codeSet].sort()}} matches spec definition in ${rule.specFile}`;
  }

  throw new Error(`unknown drift rule kind: ${rule.kind}`);
}

// Pure output parsers for heavy mode, exported so the tool-axiom self-test
// (A9) can pin them against synthetic command output — including the
// intermediate TLC Progress lines that fooled an earlier looser regex.
export const PARSERS = {
  vitestCounts: (o) => {
    const m = o.match(/Test Files\s+(\d+) passed.*?Tests\s+(\d+) passed/s);
    return m ? { files: Number(m[1]), tests: Number(m[2]) } : null;
  },
  quintDistinctStates: (o) =>
    [...o.matchAll(/(\d+) distinct states found, 0 states left on queue/g)].map(
      (m) => Number(m[1]),
    ),
  z3PassCount: (o) => (o.match(/PASS\s+T\d/g) ?? []).length,
};

async function runHeavy({ config, root, specFiles, check, log }) {
  const cmds = config.heavy.commands;
  const run = (label, cmd, pick) => {
    const parts = cmd.split(" ");
    const r = spawnSync(parts[0], parts.slice(1), {
      cwd: root,
      encoding: "utf8",
      timeout: 900_000,
    });
    const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    return {
      label,
      exit: r.status,
      picked: pick ? pick(out, r) : null,
      tail: out.split("\n").slice(-3).join(" | "),
    };
  };
  const parseVitest = PARSERS.vitestCounts;
  const results = {
    generatedAt: new Date().toISOString(),
    tool: "verify-conformance",
  };
  const custom = config.heavy.parsers ?? {};

  if (cmds.kernel) {
    const k = run("kernel", cmds.kernel, custom.kernel ?? parseVitest);
    results.kernel = k.picked;
    check(
      "heavy/kernel",
      k.exit === 0 && k.picked ? "PASS" : "FAIL",
      JSON.stringify(k.picked ?? k.tail),
    );
  }
  if (cmds.z3) {
    const z = run("z3", cmds.z3, custom.z3 ?? PARSERS.z3PassCount);
    results.z3Pass = z.picked;
    check(
      "heavy/z3",
      z.exit === 0 ? "PASS" : "FAIL",
      `${z.picked} PASS line(s), exit ${z.exit}`,
    );
  }
  if (cmds.lemma) {
    const l = run("lemma", cmds.lemma, null);
    const hasDafny =
      spawnSync("which", ["dafny"], { encoding: "utf8" }).status === 0;
    results.lemma = hasDafny
      ? l.exit === 0
        ? "pass"
        : "fail"
      : "blocked:no-dafny-on-path";
    check(
      "heavy/lemma",
      !hasDafny ? "BLOCKED" : l.exit === 0 ? "PASS" : "FAIL",
      hasDafny
        ? `exit ${l.exit}`
        : "dafny not on PATH (CI may install it); lemma proof NOT re-verified locally",
    );
  }
  if (cmds.quint) {
    const q = run(
      "quint",
      cmds.quint,
      custom.quint ?? PARSERS.quintDistinctStates,
    );
    results.quintDistinct = Object.fromEntries(
      (q.picked ?? []).map((n, i) => [specFiles[i] ?? `spec${i}`, n]),
    );
    check(
      "heavy/quint-tlc",
      q.exit === 0 && (q.picked ?? []).length === specFiles.length
        ? "PASS"
        : "FAIL",
      `distinct states per spec: ${JSON.stringify(results.quintDistinct)}`,
    );
  }
  if (cmds.testOnce) {
    const t = run("test-once", cmds.testOnce, custom.testOnce ?? parseVitest);
    results.testOnce = t.picked;
    check(
      "heavy/test-once",
      t.exit === 0 && t.picked ? "PASS" : "FAIL",
      JSON.stringify(t.picked ?? t.tail),
    );
  }
  void log;
  return results;
}
