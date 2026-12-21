// Core conformance audit. Every check is labelled honestly:
// PASS/FAIL/WARN/BLOCKED with evidence. This module proves nothing new —
// it audits the links claim -> artifact -> CI wiring -> spec constants ==
// code constants -> doc numbers == fresh heavy run -> endpoint coverage.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const QUINT_PKG = "@informalsystems/quint@0.35.0";

export const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Comment stripper + string blanker sharing one scanner.
// - line/block comments removed
// - '...' and "..." strings terminate at end-of-line if unterminated
//   (JSX apostrophes like "Don't" cannot poison the rest of the file)
// - regex literals recognised heuristically (previous significant token)
//   so `//` or quotes inside a regex do not truncate/poison the scan
// blankStringContents additionally empties string/template contents
// (except import module specifiers) so a dead string can never satisfy a
// linkage check — string smuggling was the round-2 review's NEW-HIGH-1.
function scanCode(src, { blank = false } = {}) {
  let out = "";
  let i = 0;
  const n = src.length;
  const prevSignificant = () => {
    for (let j = out.length - 1; j >= 0; j--)
      if (!/\s/.test(out[j])) return out[j];
    return "";
  };
  const prevWord = () =>
    out.slice(-64).match(/([A-Za-z_$][\w$]*)\s*$/)?.[1] ?? "";
  while (i < n) {
    const c = src[i];
    const d = src[i + 1] ?? "";
    if (c === "/" && d === "/") {
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && d === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    if (c === "/") {
      const prev = prevSignificant();
      const word = prevWord();
      const regexAllowed =
        prev === "" ||
        "(,=:[!&|?;{}~+-*%<>^".includes(prev) ||
        [
          "return",
          "typeof",
          "case",
          "delete",
          "void",
          "in",
          "of",
          "new",
          "throw",
          "yield",
          "await",
        ].includes(word);
      if (regexAllowed) {
        let j = i + 1;
        let inClass = false;
        while (j < n) {
          const rc = src[j];
          if (rc === "\\") {
            j += 2;
            continue;
          }
          if (rc === "[") inClass = true;
          else if (rc === "]") inClass = false;
          else if (rc === "/" && !inClass) {
            j++;
            break;
          } else if (rc === "\n") break;
          j++;
        }
        while (j < n && /[a-z]/i.test(src[j])) j++;
        out += blank ? "/(?:)/" : src.slice(i, j);
        i = j;
        continue;
      }
      out += c;
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const q = c;
      const keepImportString =
        blank &&
        (prevWord() === "from" ||
          prevWord() === "import" ||
          /(?:^|[^\w$])require\s*\($/.test(out));
      let j = i + 1;
      let terminated = false;
      while (j < n) {
        const ch = src[j];
        if (ch === "\\") {
          j += 2;
          continue;
        }
        if (ch === q) {
          terminated = true;
          break;
        }
        if (q !== "`" && ch === "\n") break;
        j++;
      }
      if (blank && !keepImportString) out += q === "`" ? "``" : '""';
      else out += src.slice(i, terminated ? j + 1 : j);
      i = terminated ? j + 1 : j;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

export function stripComments(src) {
  return scanCode(src, { blank: false });
}

// Comments stripped AND string/template/regex contents blanked (import
// specifiers preserved). Use for corpora matched against code identifiers.
export function blankStringContents(src) {
  return scanCode(src, { blank: true });
}

// YAML comments: drop full-line comments and trailing " #..." comments.
export function stripYamlComments(text) {
  return text
    .split("\n")
    .filter((l) => !l.trimStart().startsWith("#"))
    .map((l) => {
      const idx = l.indexOf(" #");
      return idx >= 0 ? l.slice(0, idx) : l;
    })
    .join("\n");
}

// Split a configured heavy command respecting single/double quotes and
// backslash escapes (no shell expansion; pinned by self-test A9). Empty
// quoted arguments are preserved as empty tokens.
export function splitCommand(cmd) {
  const parts = [];
  let cur = "";
  let quote = null;
  let started = false;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) {
      if (c === "\\" && i + 1 < cmd.length) {
        cur += cmd[++i];
        continue;
      }
      if (c === quote) {
        quote = null;
        continue;
      }
      cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      started = true;
      continue;
    }
    if (c === "\\" && i + 1 < cmd.length) {
      cur += cmd[++i];
      started = true;
      continue;
    }
    if (c === " " || c === "\t") {
      if (started || cur) {
        parts.push(cur);
        cur = "";
        started = false;
      }
      continue;
    }
    cur += c;
    started = true;
  }
  if (started || cur) parts.push(cur);
  return parts;
}

const ciStepDisabled = (ciText, tokenIdx) => {
  const lines = ciText.slice(0, tokenIdx).split("\n");
  const block = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\s*-\s/.test(lines[i]) && block.length > 0) break;
    block.unshift(lines[i]);
    if (/^\s*-\s/.test(lines[i])) break;
  }
  const blockText = block.join("\n");
  return (
    /if:\s*["']?false\b/.test(blockText) ||
    /if:\s*\$\{\{\s*false\s*\}\}/.test(blockText)
  );
};

const isUnder = (file, dir) => file === dir || file.startsWith(`${dir}/`);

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
    let entries;
    try {
      if (!fs.statSync(path.join(root, dir)).isDirectory()) return out;
      entries = fs
        .readdirSync(path.join(root, dir), { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return out;
    }
    for (const e of entries) {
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
  const jsonFailed = new Set();
  const tryJson = (p, fallback, failId, failEvidence) => {
    try {
      return readJson(p);
    } catch (e) {
      if (!jsonFailed.has(p)) {
        jsonFailed.add(p);
        check(failId, "FAIL", `${failEvidence}: ${e.message}`);
      }
      return fallback;
    }
  };

  // --- A3: required artifacts present (hard FAIL, never silent pass) ---
  {
    if (!Array.isArray(config.required ?? [])) {
      check(
        "integrity/artifacts-present",
        "FAIL",
        "config.required must be an array of paths",
      );
      return finish();
    }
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
    ? tryJson(
        "package.json",
        { scripts: {} },
        "integrity/package-json",
        "package.json is not valid JSON",
      )
    : { scripts: {} };

  // --- integrity: no proof escape hatches in verified sources ---
  if (config.verifiedDir) {
    const verifiedFiles = walk(config.verifiedDir).filter((x) =>
      x.endsWith(".ts"),
    );
    const offenders = verifiedFiles.filter((f) =>
      /assume\s*\{:axiom\}|\/\/@\s*assume/.test(read(f)),
    );
    if (!exists(config.verifiedDir) || verifiedFiles.length === 0) {
      check(
        "integrity/no-axioms",
        "FAIL",
        `configured verifiedDir ${config.verifiedDir}/ is missing or contains no .ts files (configured-but-empty inventories FAIL, never vacuously PASS)`,
      );
    } else {
      check(
        "integrity/no-axioms",
        offenders.length === 0 ? "PASS" : "FAIL",
        offenders.length === 0
          ? `no assume {:axiom} / //@ assume under ${config.verifiedDir}/`
          : `escape hatches in: ${offenders.join(", ")}`,
      );
    }

    // --- lemma: verified fns imported/called by non-test code, contracts in sync ---
    const problems = [];
    const notes = [];
    if (!exists(config.verifiedDir) || verifiedFiles.length === 0) {
      problems.push(
        `no verified .ts files under ${config.verifiedDir}/ (configured-but-empty inventories FAIL)`,
      );
    }
    const elsewhereRoots = [
      ...new Set([path.dirname(config.verifiedDir), "src"]),
    ].filter((d) => exists(d));
    const elsewhere = elsewhereRoots
      .flatMap((d) => walk(d))
      .filter(
        (x) =>
          x.endsWith(".ts") &&
          !x.endsWith(".test.ts") &&
          !isUnder(x, config.verifiedDir),
      )
      .map((x) => blankStringContents(read(x)))
      .join("\n");
    let totalFns = 0;
    for (const f of verifiedFiles) {
      const s = read(f);
      const segments = s.split(/(?=export function \w+)/);
      const fns = [];
      for (const seg of segments) {
        const m = seg.match(/^export function (\w+)/);
        if (m) fns.push({ name: m[1], text: seg });
      }
      totalFns += fns.length;
      for (const { name: fn, text } of fns) {
        const esc = escapeRe(fn);
        const imported =
          new RegExp(`import[^;]*\\b${esc}\\b[^;]*from`).test(elsewhere) ||
          new RegExp(`\\b${esc}\\s*\\(`).test(elsewhere);
        if (!imported)
          problems.push(
            `${fn} (${f}) is not imported or called by any non-test code outside ${config.verifiedDir}/ (comments do not count)`,
          );
        if (!text.includes("//@ ensures"))
          problems.push(
            `${fn} has no //@ ensures contract in its own definition`,
          );
      }
      const base = f.replace(/\.ts$/, "");
      if (!exists(`${base}.dfy`))
        problems.push(`${base}.dfy missing (committed Dafny artifact)`);
      if (!exists(`${base}.dfy.gen`))
        problems.push(`${base}.dfy.gen missing (lemmascript generation)`);
      if (exists(`${base}.dfy`) && exists(`${base}.dfy.gen`)) {
        const dfy = read(`${base}.dfy`);
        const gen = read(`${base}.dfy.gen`);
        const sig = (t) =>
          [...t.matchAll(/function (\w+)|lemma (\w+)/g)]
            .map((m) => m[1] ?? m[2])
            .sort()
            .join(",");
        if (sig(dfy) !== sig(gen))
          problems.push(
            `${base}.dfy signatures drifted from .dfy.gen (regenerate with lsc)`,
          );
        const ensuresCount = (t) => (t.match(/^\s*ensures\b/gm) ?? []).length;
        if (ensuresCount(dfy) !== ensuresCount(gen))
          problems.push(
            `${base}.dfy ensures-count drifted from .dfy.gen (contract weakening or desync)`,
          );
        const tsEnsures = (s.match(/\/\/@ ensures/g) ?? []).length;
        if (tsEnsures !== ensuresCount(dfy))
          problems.push(
            `${base}: TS //@ ensures count (${tsEnsures}) != .dfy ensures count (${ensuresCount(dfy)}) — contract desync`,
          );
        else
          notes.push(
            `${base}: .dfy/.dfy.gen signatures + ensures-count in sync`,
          );
        if (!/lemma/.test(dfy))
          problems.push(`${base}.dfy contains no lemma (proof may be vacuous)`);
      }
      notes.push(
        `${f}: ${fns.length} verified function(s): ${fns.map((x) => x.name).join(", ")}`,
      );
    }
    if (verifiedFiles.length && totalFns === 0)
      problems.push(
        `no export function definitions found under ${config.verifiedDir}/ (arrow-const or other shapes are not recognised — FAIL, not vacuous PASS)`,
      );
    check(
      "lemma/verified-linked",
      problems.length ? "FAIL" : "PASS",
      problems.length ? problems.join("; ") : notes.join(" | "),
    );
  }

  // --- z3: theorems map to tested TS symbols; tautology detector ---
  if (config.z3?.file && !exists(config.z3.file)) {
    check(
      "z3/theorems-linked",
      "FAIL",
      `configured z3 file ${config.z3.file} does not exist (configured paths FAIL closed, never silently skip)`,
    );
  }
  if (config.z3?.file && exists(config.z3.file)) {
    const z3src = read(config.z3.file);
    const theorems = [...z3src.matchAll(/^\/\/ (T\d+): (.+)$/gm)].map((m) => ({
      id: m[1],
      name: m[2],
    }));
    const expected = config.z3.theorems ?? {};
    const symbolText = (config.z3.symbolRoots ?? ["shared"])
      .flatMap((d) => walk(d).filter((f) => f.endsWith(".ts")))
      .map((x) => blankStringContents(read(x)))
      .join("\n");
    const testText = (config.z3.testRoots ?? ["test", "shared"])
      .flatMap((d) => walk(d).filter((f) => f.endsWith(".test.ts")))
      .map((x) => blankStringContents(read(x)))
      .join("\n");
    const problems = [];
    if (theorems.length === 0)
      problems.push(
        `0 theorems parsed from ${config.z3.file} (expected "// T<n>: ..." headers) — configured-but-empty inventories FAIL`,
      );
    for (const t of theorems) {
      if (expected[t.id] === undefined) {
        problems.push(
          `${t.id} (${t.name}): no symbol mapping configured in z3.theorems — every parsed theorem needs an explicit TS symbol list`,
        );
        continue;
      }
      const syms = expected[t.id] ?? [];
      if (!Array.isArray(syms)) {
        problems.push(
          `${t.id}: config.z3.theorems.${t.id} must be an array of symbols`,
        );
        continue;
      }
      for (const sym of syms) {
        const esc = escapeRe(sym);
        const defined =
          new RegExp(`function\\s+${esc}\\b`).test(symbolText) ||
          new RegExp(`const\\s+${esc}\\b`).test(symbolText);
        const called = new RegExp(`\\b${esc}\\s*\\(`).test(symbolText);
        if (!defined && !called)
          problems.push(
            `${t.id} (${t.name}): TS symbol ${sym} not defined or called in symbol roots (comments do not count)`,
          );
        if (!new RegExp(`\\b${esc}\\b`).test(testText))
          problems.push(
            `${t.id} (${t.name}): ${sym} never referenced by any test (comments do not count) — spec<->code link missing`,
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
    // Generic tautology detector: any two And(...) consts whose operand
    // multisets are identical (order-free). Not tied to variable names.
    const andConsts = [
      ...z3src.matchAll(/const (\w+) = And\(([^;]+)\);/gs),
    ].map((m) => ({
      name: m[1],
      norm: m[2]
        .replace(/\s+/g, " ")
        .split(",")
        .map((x) => x.trim())
        .sort()
        .join("|"),
    }));
    const dup = andConsts.find(
      (a, i) => andConsts.findIndex((b) => b.norm === a.norm) !== i,
    );
    const dupOther = dup
      ? andConsts.find((b) => b.norm === dup.norm && b.name !== dup.name)
      : null;
    if (dup && dupOther) {
      check(
        "z3/t4-nontrivial",
        "WARN",
        `${dup.name}/${dupOther.name} encode And(...) with identical operands up to order — commutativity, not a property of the TS implementation; real evidence is the property test only`,
      );
    }
  }

  // --- quint: package wiring, CI wiring, seeded simulation ---
  const specFiles = config.quint
    ? walk(config.quint.specsDir)
        .filter((f) => f.endsWith(".qnt"))
        .sort()
    : [];
  if (config.quint && specFiles.length === 0) {
    check(
      "quint/package-wiring",
      "FAIL",
      `configured specsDir ${config.quint.specsDir}/ contains no .qnt specs (configured-but-empty inventories FAIL)`,
    );
  }
  if (config.quint && specFiles.length) {
    const rawScript = pkg.scripts?.[config.quint.script] ?? "";
    // Shell comments are not wiring: a basename mentioned after `#` does
    // not run TLC. Boundary-aware on both sides (mutants A2g/A2g2).
    const script = rawScript.split("#")[0];
    const segments = script.split(/&&|;/);
    const unwired = specFiles.filter((f) => {
      const base = escapeRe(path.basename(f));
      const re = new RegExp(`(?<![\\w.\\-])${base}(?![\\w.\\-])`);
      // A basename mentioned only in an echo/true/printf segment does not
      // run TLC (review NEW-HIGH-2, mutant A2y).
      return !segments.some(
        (seg) => re.test(seg) && !/^\s*(echo|true|printf|:)\b/.test(seg),
      );
    });
    check(
      "quint/package-wiring",
      unwired.length === 0 ? "PASS" : "FAIL",
      unwired.length === 0
        ? `all ${specFiles.length} spec(s) in package.json ${config.quint.script}`
        : `specs missing from ${config.quint.script}: ${unwired.join(", ")}`,
    );
  }
  if (config.ci?.file && !exists(config.ci.file)) {
    check(
      "ci/wiring",
      "FAIL",
      `configured ci file ${config.ci.file} does not exist (configured paths FAIL closed)`,
    );
  }
  if (config.ci?.file && exists(config.ci.file)) {
    const ci = stripYamlComments(read(config.ci.file));
    const expect = [
      ...(config.ci.expect ?? []),
      ...(config.quint ? [config.quint.script] : []),
    ];
    // Word-boundary match: "verify:quint-disabled" must not count as the
    // verify:quint step being wired (demo self-test mutant pins this).
    const ciMissing = [...new Set(expect)].filter((s) => {
      if (!s) return false;
      const re = new RegExp(`(?<![\\w.-])${escapeRe(s)}(?![\\w-])`);
      // A step disabled with `if: false` does not run the command, even
      // though the text is present (review NEW-HIGH-2, mutant A2x).
      const rx = new RegExp(re.source, "g");
      let m = rx.exec(ci);
      while (m !== null) {
        if (!ciStepDisabled(ci, m.index)) return false;
        m = rx.exec(ci);
      }
      return true;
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
            QUINT_PKG,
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
  if (config.endpoints?.dir && !exists(config.endpoints.dir)) {
    check(
      "coverage/client-endpoints",
      "FAIL",
      `configured endpoints.dir ${config.endpoints.dir} does not exist (configured paths FAIL closed)`,
    );
  }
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
      // Wrapped forms count too: `export const x =\n  publicQuery(...)`
      // and an optional type annotation between name and `=`.
      for (const m of read(f).matchAll(
        /export const (\w+)(?::[^=\n]*)?\s*=\s*(authzQuery|authzMutation|authzAction|publicQuery|internalQuery|internalMutation|internalAction)/g,
      ))
        endpoints.push({ ref: `api.${rel}.${m[1]}`, kind: m[2] });
    }
    const corpus = (ep.corpusDirs ?? ["test", "shared", "src"])
      .flatMap((d) => walk(d).filter((f) => /\.(ts|tsx)$/.test(f)))
      .map((x) => blankStringContents(read(x)))
      .join("\n");
    const refRe = (ref) => new RegExp(`(?<![\\w$])${escapeRe(ref)}(?![\\w$])`);
    const allowlist = exists(ep.allowlistFile ?? "")
      ? (tryJson(
          ep.allowlistFile,
          { endpoints: {} },
          "coverage/allowlist-json",
          "allowlist is not valid JSON",
        ).endpoints ?? {})
      : {};
    const isRefd = (ref) => refRe(ref).test(corpus);
    const clientUncovered = endpoints.filter(
      (e) => !e.kind.startsWith("internal") && !isRefd(e.ref),
    );
    const internalUncovered = endpoints.filter(
      (e) => e.kind.startsWith("internal") && !isRefd(e.ref),
    );
    const emptyReason = clientUncovered.filter(
      (e) => e.ref in allowlist && !String(allowlist[e.ref] ?? "").trim(),
    );
    const unallowlisted = clientUncovered.filter(
      (e) => !(e.ref in allowlist) || !String(allowlist[e.ref] ?? "").trim(),
    );
    if (endpoints.length === 0) {
      check(
        "coverage/client-endpoints",
        "FAIL",
        `0 endpoints inventoried under ${ep.dir}/ (configured-but-empty inventories FAIL)`,
      );
    } else {
      check(
        "coverage/client-endpoints",
        unallowlisted.length === 0 ? "PASS" : "FAIL",
        `${endpoints.length} endpoints inventoried; ${endpoints.length - clientUncovered.length - internalUncovered.length} directly referenced by tests/src (comments do not count); ` +
          (unallowlisted.length
            ? `client-callable endpoints with NO test/src reference (or empty allowlist reason): ${unallowlisted.map((e) => e.ref).join(", ")}${emptyReason.length ? `; empty reasons: ${emptyReason.map((e) => e.ref).join(", ")}` : ""}`
            : `all uncovered client endpoints allowlisted with reasons (${clientUncovered.map((e) => e.ref).join(", ") || "none"})`),
      );
    }
    check(
      "coverage/internal-endpoints",
      "WARN",
      `${internalUncovered.length} internal endpoint(s) not directly referenced (typically exercised indirectly via scheduler/crons): ${internalUncovered
        .slice(0, 8)
        .map((e) => e.ref)
        .join(", ")}${internalUncovered.length > 8 ? ", …" : ""}`,
    );
    const inventoried = new Set(endpoints.map((e) => e.ref));
    const stale = Object.keys(allowlist).filter(
      (ref) => !inventoried.has(ref) || isRefd(ref),
    );
    if (Object.keys(allowlist).length > 0) {
      check(
        "coverage/allowlist-stale",
        stale.length ? "WARN" : "PASS",
        stale.length
          ? `stale allowlist entries (not inventoried or now covered — remove or the entry silently pre-authorises): ${stale.join(", ")}`
          : "every allowlist entry is inventoried and still uncovered",
      );
    }
  }

  // --- heavy: fresh runs -> results.json ---
  const heavyBlockStart = checks.length;
  if (heavy && config.heavy?.commands) {
    const results = await runHeavy({
      config,
      root,
      specFiles,
      check,
      log,
      pkg,
    });
    const rf =
      config.heavy.resultsFile ??
      config.docs?.resultsFile ??
      "verification/results.json";
    const heavyFailed = checks
      .slice(heavyBlockStart)
      .some((c) => c.status === "FAIL");
    if (heavyFailed) {
      log(
        `\nHeavy run had FAILs — NOT overwriting ${rf} (last-good evidence preserved; fix the failure and re-run)`,
      );
    } else {
      fs.mkdirSync(path.dirname(path.join(root, rf)), { recursive: true });
      fs.writeFileSync(
        path.join(root, rf),
        `${JSON.stringify(results, null, 2)}\n`,
      );
      log(`\nWrote ${rf} (docs compared against it above)`);
    }
  }

  // --- docs: claim probes + heavy-results comparison ---
  // With --heavy, fresh results were just written above, so this compares
  // against the run you just made. Without --heavy it compares against the
  // committed results.json from the last --heavy run (age-bounded below).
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
      const corpus = walk(corpusDir)
        .filter((f) => f.endsWith(".ts"))
        .map((x) => blankStringContents(read(x)))
        .join("\n");
      const hasProbe =
        /from\s+["']fast-check["']/.test(corpus) || corpus.includes(probe);
      if (!claimed) {
        check(
          "docs/stateful-fastcheck-claim",
          "WARN",
          `no fast-check claim found in ${(docs.files ?? []).join(", ")} to audit (reported, not silently skipped)`,
        );
      } else {
        check(
          "docs/stateful-fastcheck-claim",
          hasProbe ? "PASS" : "FAIL",
          hasProbe
            ? `docs claim is backed: ${corpusDir}/ actually imports fast-check (comments do not count)`
            : `docs claim a test layer the corpus does not contain (no fast-check import under ${corpusDir}/) — claim is false`,
        );
      }
    }
    const resultsFile = docs.resultsFile ?? docs.heavy?.resultsFile;
    if (docs.progressFile && !exists(docs.progressFile)) {
      check(
        "docs/quint-state-counts",
        "FAIL",
        `configured progressFile ${docs.progressFile} does not exist (configured paths FAIL closed)`,
      );
      check(
        "docs/test-counts",
        "FAIL",
        `configured progressFile ${docs.progressFile} does not exist (configured paths FAIL closed)`,
      );
    } else if (
      resultsFile &&
      exists(resultsFile) &&
      exists(docs.progressFile ?? "")
    ) {
      const res = tryJson(
        resultsFile,
        null,
        "docs/quint-state-counts",
        `${resultsFile} is not valid JSON`,
      );
      if (res === null) {
        check(
          "docs/test-counts",
          "FAIL",
          `${resultsFile} unreadable — counts cannot be compared`,
        );
        check(
          "docs/heavy-evidence-freshness",
          "FAIL",
          `${resultsFile} unreadable — freshness cannot be established`,
        );
      } else {
        const progress = read(docs.progressFile);
        const heading = docs.evidenceHeading ?? "## Verification evidence";
        const hIdx = progress.indexOf(heading);
        if (hIdx < 0) {
          check(
            "docs/quint-state-counts",
            "FAIL",
            `evidence heading "${heading}" not found in ${docs.progressFile} — claims cannot be located`,
          );
          check(
            "docs/test-counts",
            "FAIL",
            `evidence heading "${heading}" not found in ${docs.progressFile} — claims cannot be located`,
          );
        } else {
          const rest = progress.slice(hIdx + heading.length);
          const nextH = rest.search(/\n## /);
          const section = nextH >= 0 ? rest.slice(0, nextH) : rest;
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
            stale.length === 0 && heavyNums.size > 0 && docNums.size > 0
              ? "PASS"
              : "FAIL",
            docNums.size === 0
              ? `no state counts found in the evidence section of ${docs.progressFile} (deleted numbers are a FAIL, not a vacuous PASS)`
              : heavyNums.size === 0
                ? `${resultsFile} contains no quintDistinct counts — nothing to compare`
                : stale.length === 0
                  ? `every state count in the evidence section of ${docs.progressFile} matches ${resultsFile} (${[...heavyNums].join(", ")})`
                  : `stale state counts in docs (absent from heavy results): ${stale.join(", ")}; heavy=${[...heavyNums].join(", ")}`,
          );
          const problems = [];
          const m = section.match(/\*\*(\d+) files \/ (\d+) tests pass\*\*/);
          if (!m)
            problems.push(
              "no `**N files / M tests pass**` test:once claim found in the evidence section (missing claims FAIL, they are not skipped)",
            );
          else if (
            !res.testOnce ||
            Number(m[1]) !== res.testOnce.files ||
            Number(m[2]) !== res.testOnce.tests
          )
            problems.push(
              `test:once doc claim ${m[1]} files/${m[2]} tests != heavy ${res.testOnce ? `${res.testOnce.files}/${res.testOnce.tests}` : "absent"}`,
            );
          const k = section.match(
            /verify:kernel` — \*\*(\d+) test files \/ (\d+) tests\*\*/,
          );
          if (!k)
            problems.push(
              "no `verify:kernel` — **N test files / M tests** claim found in the evidence section",
            );
          else if (
            !res.kernel ||
            Number(k[1]) !== res.kernel.files ||
            Number(k[2]) !== res.kernel.tests
          )
            problems.push(
              `verify:kernel doc claim ${k[1]}/${k[2]} != heavy ${res.kernel ? `${res.kernel.files}/${res.kernel.tests}` : "absent"}`,
            );
          check(
            "docs/test-counts",
            problems.length ? "FAIL" : "PASS",
            problems.length
              ? problems.join("; ")
              : "doc test counts match heavy results",
          );
        }
        const gen = Date.parse(res.generatedAt ?? "");
        const maxAgeDays = docs.maxResultsAgeDays ?? 90;
        if (Number.isNaN(gen)) {
          check(
            "docs/heavy-evidence-freshness",
            "FAIL",
            `${resultsFile} has no parseable generatedAt — freshness cannot be established`,
          );
        } else {
          const ageDays = (Date.now() - gen) / 86_400_000;
          check(
            "docs/heavy-evidence-freshness",
            ageDays >= 0 && ageDays <= maxAgeDays ? "PASS" : "FAIL",
            ageDays < 0
              ? `${resultsFile} generatedAt is in the future (${res.generatedAt}) — re-run with --heavy`
              : `${resultsFile} generated ${res.generatedAt} (${ageDays.toFixed(1)}d ago, max ${maxAgeDays}d${ageDays > maxAgeDays ? " — STALE, re-run with --heavy" : ""})`,
          );
        }
      }
    } else if (resultsFile) {
      check(
        "docs/heavy-evidence",
        "WARN",
        `${resultsFile} absent — doc numbers unverified by this tool (run with --heavy)`,
      );
    }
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

function extractBalancedBlock(text, openIdx) {
  // text[openIdx] must be "{"; returns inner content with brace matching,
  // skipping string literals. Used instead of marker-based slicing so no
  // consumer-specific identifier (e.g. "paymentStates") is baked in.
  let depth = 0;
  let i = openIdx;
  while (i < text.length) {
    const c = text[i];
    if (c === '"' || c === "'" || c === "`") {
      const q = c;
      i++;
      while (i < text.length && text[i] !== q) {
        if (text[i] === "\\") i++;
        i++;
      }
    } else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return text.slice(openIdx + 1, i);
    }
    i++;
  }
  throw new Error("unbalanced braces while extracting block (parser drift?)");
}

function applyDriftRule(rule, { read, exists, quoted, setEq }) {
  if (!exists(rule.codeFile))
    throw new Error(`code file missing: ${rule.codeFile}`);
  if (!exists(rule.specFile))
    throw new Error(`spec file missing: ${rule.specFile}`);
  // Comments never count as code/spec semantics (review H3).
  const code = stripComments(read(rule.codeFile));
  const spec = stripComments(read(rule.specFile));

  if (rule.kind === "transitions") {
    const block = code.slice(
      code.indexOf(rule.codeStart),
      rule.codeEnd ? code.indexOf(rule.codeEnd) : undefined,
    );
    if (block.length === 0 || code.indexOf(rule.codeStart) < 0)
      throw new Error(
        `code markers not found (expected codeStart "${rule.codeStart}"${rule.codeEnd ? ` before codeEnd "${rule.codeEnd}"` : ""}) in ${rule.codeFile}`,
      );
    const listName = rule.codeList ?? "transitions";
    const listMatch = block.match(
      new RegExp(`${escapeRe(listName)}\\s*:\\s*\\{`),
    );
    if (!listMatch)
      throw new Error(
        `could not parse ${listName}: { ... } block in ${rule.codeFile} (expected "${listName}: { from: [to, ...], ... }")`,
      );
    const trans = extractBalancedBlock(
      block,
      listMatch.index + listMatch[0].length - 1,
    );
    if (/\.\.\./.test(trans) || /\[[^\]]*\]\s*:/.test(trans))
      throw new Error(
        `could not parse ${listName} in ${rule.codeFile}: spread/computed entries are not supported (list every state explicitly)`,
      );
    const edges = new Map();
    for (const m of trans.matchAll(/(\w+): \[([^\]]*)\]/g))
      edges.set(m[1], new Set(quoted(m[2])));
    // Quint or-clauses: DUPLICATE src clauses UNION (or-semantics), they
    // do not overwrite. Clauses must literally be:
    //   src == "X" and dst == "Y"   |   src == "X" and dst.in(Set("Y", ...))
    const specEdges = new Map();
    for (const m of spec.matchAll(
      /src == "(\w+)"\s+and\s+dst(?:\.in\(Set\(([^)]*)\)| == "(\w+)")/g,
    )) {
      const targets = m[3] ? [m[3]] : quoted(m[2]);
      const prev = specEdges.get(m[1]) ?? new Set();
      for (const t of targets) prev.add(t);
      specEdges.set(m[1], prev);
    }
    const problems = [];
    for (const m of spec.matchAll(
      /src == "(\w+)"\s+and\s+dst(?:\.in\(Set\([^)]*\)\)| == "\w+")/g,
    )) {
      const rest = spec.slice(m.index + m[0].length).trimStart();
      if (rest.startsWith("and "))
        throw new Error(
          `spec clause for src "${m[1]}" has unconsumed trailing conjunct ("${rest.slice(0, 40)}…") — the documented grammar is exactly src/dst clauses joined by or`,
        );
    }
    if (specEdges.size === 0)
      throw new Error(
        'could not parse isEdge clauses from spec (expected clauses like: src == "pending" and dst.in(Set("approved", "rejected")) or src == "rejected" and dst == "pending")',
      );
    if (edges.size === 0)
      throw new Error(
        `could not parse ${listName} from ${rule.codeFile} (expected "${listName}: { from: [to, ...] }")`,
      );
    for (const [from, targets] of edges) {
      const want = specEdges.get(from);
      if (!want) {
        // Terminal states with no outgoing edges may be omitted in spec.
        if (targets.size === 0) continue;
        problems.push(
          `code edge ${from}->[${[...targets].sort().join(", ")}] absent from spec`,
        );
      } else if (!setEq(want, targets))
        problems.push(
          `${from}: code {${[...targets].sort()}} != spec {${[...want].sort()}}`,
        );
    }
    for (const [from, targets] of specEdges) {
      if (!edges.has(from) && targets.size > 0)
        problems.push(`spec edge ${from} absent from code transitions`);
    }
    if (rule.specStates) {
      const specStates = new Set(
        quoted(
          spec.match(
            new RegExp(
              `pure val ${escapeRe(rule.specStates)} = Set\\(([^)]*)\\)`,
            ),
          )?.[1] ?? "",
        ),
      );
      const codeStates = new Set(
        quoted(
          code.match(
            new RegExp(
              `const ${escapeRe(rule.codeStates ?? rule.specStates)} = \\[([\\s\\S]*?)\\]`,
            ),
          )?.[1] ?? "",
        ),
      );
      if (specStates.size === 0 || codeStates.size === 0)
        throw new Error(
          `could not parse state lists (expected spec "pure val ${rule.specStates} = Set(...)" and code "const ${rule.codeStates ?? rule.specStates} = [...]")`,
        );
      if (!setEq(codeStates, specStates))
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
          new RegExp(
            `export const ${escapeRe(rule.codeList)} = \\[([\\s\\S]*?)\\]`,
          ),
        )?.[1] ?? "",
      ),
    );
    const sliceStart = spec.indexOf(rule.specSlice[0]);
    const sliceEnd = spec.indexOf(rule.specSlice[1]);
    if (sliceStart < 0 || sliceEnd < 0 || sliceEnd <= sliceStart)
      throw new Error(
        `could not locate spec slice markers "${rule.specSlice[0]}" .. "${rule.specSlice[1]}" in ${rule.specFile}`,
      );
    const slice = spec.slice(sliceStart, sliceEnd);
    const specSet = new Set(
      [
        ...slice.matchAll(new RegExp(rule.specPattern ?? 's == "(\\w+)"', "g")),
      ].map((m) => m[1]),
    );
    if (codeSet.size === 0 || specSet.size === 0)
      throw new Error(
        `could not parse ${rule.codeList} (expected code "export const ${rule.codeList} = [...]" and spec definition matching ${rule.specPattern ?? 's == "(\\w+)"'})`,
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

async function runHeavy({ config, root, specFiles, check, log, pkg }) {
  const cmds = config.heavy.commands;
  const run = (label, cmd, pick) => {
    const parts = splitCommand(cmd);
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
  void log;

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
    let expectedCount = null;
    if (config.z3?.file && exists(config.z3.file)) {
      expectedCount = [...read(config.z3.file).matchAll(/^\/\/ (T\d+):/gm)]
        .length;
    }
    const countOk =
      expectedCount !== null && expectedCount > 0
        ? z.picked === expectedCount
        : typeof z.picked === "number" && z.picked > 0;
    check(
      "heavy/z3",
      z.exit === 0 && countOk ? "PASS" : "FAIL",
      `${z.picked} PASS line(s), exit ${z.exit}${expectedCount !== null ? `, expected ${expectedCount} theorem(s)` : ", expected > 0"}`,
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
    // Map by the spec order in the verify script when identifiable,
    // else sorted specFiles order (results are position-assumed either way —
    // documented limit; the doc check compares the value set).
    const scriptText = pkg?.scripts?.[config.quint?.script] ?? "";
    const ordered = [...specFiles].sort((a, b) => {
      const ia = scriptText.indexOf(path.basename(a));
      const ib = scriptText.indexOf(path.basename(b));
      return (ia < 0 ? Infinity : ia) - (ib < 0 ? Infinity : ib);
    });
    results.quintDistinct = Object.fromEntries(
      (q.picked ?? []).map((n, i) => [ordered[i] ?? `spec${i}`, n]),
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
