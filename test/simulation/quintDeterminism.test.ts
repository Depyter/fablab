// Invariants: DST-07, CN-17 to CN-19, and RM Quint rows (docs/invariants.md Sections 7 and 8). Keep this comment and docs/invariants.md in sync with the assertions below.
// Deterministic Quint simulation traces (`quint run`, 0.35.0).
//
// CLI findings (from `bunx -p @informalsystems/quint@0.35.0 quint run --help`
// and live runs against spec/*.qnt):
// - There is no `--trace-file` flag in 0.35.0. Trace capture is
//   `--out-itf <pattern>`, where `{seq}` is replaced by the trace sequence
//   number (e.g. `trace_{seq}.itf.json`); `--n-traces` (default 1) controls
//   how many traces are written. This test uses `--n-traces=2`.
// - ITF files carry a volatile `#meta` block: `timestamp` (epoch ms) and a
//   human `description` embedding the wall-clock date/time (plus a `source`
//   path). The trace `states` themselves are seeded-deterministic. We strip
//   those three `#meta` fields, then canonicalize + hash with the shared
//   simulation harness (`canonicalize`/`traceHash` in ./harness).
// - Stdout prints one example execution plus
//   `[ok] No violation found (<n>ms at <rate> traces/second).`; only the
//   parenthesised duration/rate varies between identical seeded runs, so
//   normalized stdout (timing + temp paths stripped) must also match.
// - The spawn mirrors the conformance tool (audit.mjs `quint/simulate`):
//   `bunx -p @informalsystems/quint@0.35.0 quint run --main=<module>
//   --seed <n> --max-samples <n> --max-steps <n> <spec>`, cwd = repo root,
//   plus the `--out-itf`/`--n-traces` capture flags above.
//
// Fallback: if a future Quint stops emitting ITF files, `hasTraces` is false
// and the different-seed hash assertion is skipped explicitly (stdout then
// carries no per-run trace bytes to hash); identical normalized stdout is
// still asserted. With quint 0.35.0 ITF traces exist for every spec below,
// so the hash assertions run.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { canonicalize, traceHash } from "./harness";

const QUINT_PKG = "@informalsystems/quint@0.35.0";
const REPO_ROOT = process.cwd();
const SEED = 12345;
const OTHER_SEED = 99999;
const MAX_SAMPLES = 10;
const MAX_STEPS = 30;
const N_TRACES = 2;
const RUN_TIMEOUT_MS = 240_000;
const TEST_TIMEOUT_MS = 300_000;
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const TIMING_RE = /\(\d+ms at \d+ traces\/second\)/g;

const SPECS = [
  "spec/phase1-protocol.qnt",
  "spec/phase2-protocol.qnt",
  "spec/phase3-bookings.qnt",
  "spec/phase4-protocol.qnt",
  "spec/phase5-protocol.qnt",
  "spec/phase6-protocol.qnt",
  "spec/phase7-protocol.qnt",
] as const;

interface SimResult {
  status: number;
  combined: string;
  normalizedOutput: string;
  traces: string[];
  stateCounts: number[];
}

function parseMainModule(specPath: string): string {
  const source = readFileSync(join(REPO_ROOT, specPath), "utf8");
  const main = source.match(/module (\w+) \{/)?.[1];
  if (main === undefined) {
    throw new Error(`no module declaration parsed from ${specPath}`);
  }
  return main;
}

function runQuint(args: string[]): {
  status: number;
  stdout: string;
  stderr: string;
} {
  try {
    const stdout = execFileSync("bunx", args, {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: RUN_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER_BYTES,
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    const e = error as { status?: unknown; stdout?: unknown; stderr?: unknown };
    return {
      status: typeof e.status === "number" ? e.status : -1,
      stdout: typeof e.stdout === "string" ? e.stdout : "",
      stderr: typeof e.stderr === "string" ? e.stderr : "",
    };
  }
}

function normalizeOutput(text: string, tmpDir: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .replace(TIMING_RE, "(<duration> at <rate>)")
    .split(tmpDir)
    .join("<tmpdir>");
}

function stripVolatileItfMeta(value: unknown): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return;
  }
  const record = value as Record<string, unknown>;
  const meta = record["#meta"];
  if (typeof meta === "object" && meta !== null && !Array.isArray(meta)) {
    const fields = meta as Record<string, unknown>;
    for (const key of ["timestamp", "description", "source"]) {
      delete fields[key];
    }
  }
}

function itfStateCount(value: unknown): number {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return 0;
  }
  const states = (value as Record<string, unknown>).states;
  return Array.isArray(states) ? states.length : 0;
}

function readItfTraces(dir: string): {
  traces: string[];
  stateCounts: number[];
} {
  const files = readdirSync(dir)
    .filter((name) => name.startsWith("trace_") && name.endsWith(".itf.json"))
    .sort();
  const traces: string[] = [];
  const stateCounts: number[] = [];
  for (const file of files) {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, file), "utf8"));
    stateCounts.push(itfStateCount(parsed));
    stripVolatileItfMeta(parsed);
    traces.push(canonicalize(parsed));
  }
  return { traces, stateCounts };
}

function runSimulation(specPath: string, seed: number): SimResult {
  const main = parseMainModule(specPath);
  const tmpDir = mkdtempSync(join(tmpdir(), "quint-determinism-"));
  try {
    const proc = runQuint([
      "-p",
      QUINT_PKG,
      "quint",
      "run",
      `--main=${main}`,
      "--seed",
      String(seed),
      "--max-samples",
      String(MAX_SAMPLES),
      "--max-steps",
      String(MAX_STEPS),
      `--out-itf=${join(tmpDir, "trace_{seq}.itf.json")}`,
      "--n-traces",
      String(N_TRACES),
      specPath,
    ]);
    const combined = `${proc.stdout}${proc.stderr}`;
    const { traces, stateCounts } =
      proc.status === 0
        ? readItfTraces(tmpDir)
        : { traces: [], stateCounts: [] };
    return {
      status: proc.status,
      combined,
      normalizedOutput: normalizeOutput(combined, tmpDir),
      traces,
      stateCounts,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

describe("quint determinism (seeded simulation traces)", () => {
  for (const specPath of SPECS) {
    test(
      `${specPath}: fixed seed reproduces identical traces`,
      () => {
        const first = runSimulation(specPath, SEED);
        const second = runSimulation(specPath, SEED);

        for (const [label, run] of [
          ["first", first],
          ["second", second],
        ] as const) {
          expect(run.status, `${label} run exit (${specPath})`).toBe(0);
          expect(
            run.combined,
            `${label} run reports no violation (${specPath}): ` +
              run.combined.slice(-500),
          ).toContain("No violation found");
        }
        expect(
          second.normalizedOutput,
          `normalized stdout identical across seeded runs (${specPath})`,
        ).toBe(first.normalizedOutput);

        const hasTraces = first.traces.length > 0;
        if (!hasTraces) {
          // Stdout-only fallback (see header): no trace bytes to hash, so
          // the identical-normalized-stdout assertion above is the
          // determinism check and the different-seed hash check is skipped.
          expect(second.traces).toEqual(first.traces);
          return;
        }

        expect(first.traces.length, `ITF trace count (${specPath})`).toBe(
          N_TRACES,
        );
        expect(
          first.stateCounts.every((count) => count > 1),
          `traces carry real state sequences (${specPath}): ` +
            first.stateCounts.join(","),
        ).toBe(true);
        expect(
          second.traces,
          `canonical ITF traces identical for seed=${SEED} (${specPath})`,
        ).toEqual(first.traces);
        const firstHash = traceHash(first.traces);
        const secondHash = traceHash(second.traces);
        expect(
          secondHash,
          `traceHash identical for seed=${SEED} (${specPath}): ` +
            `${firstHash} vs ${secondHash}`,
        ).toBe(firstHash);

        const other = runSimulation(specPath, OTHER_SEED);
        expect(other.status, `other-seed run exit (${specPath})`).toBe(0);
        expect(
          other.combined,
          `other-seed run reports no violation (${specPath}): ` +
            other.combined.slice(-500),
        ).toContain("No violation found");
        expect(other.traces).not.toEqual(first.traces);
        expect(
          traceHash(other.traces),
          `traceHash differs for seed=${OTHER_SEED} (${specPath}): ` +
            `seed=${SEED} hash ${firstHash}`,
        ).not.toBe(firstHash);
      },
      TEST_TIMEOUT_MS,
    );
  }
});
