#!/usr/bin/env node
// Fast anti-slop diff-scope guard for local slices and PR CI.
// Checks blast radius (non-deleted files, net added production LOC, bounded
// contexts), existing-test assertion churn alongside production edits, and new
// files added under shared/ or convex/lib/.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const DEFAULT_LIMITS = Object.freeze({
  maxFiles: 15,
  maxNetLoc: 500,
  maxContexts: 1,
});

const IGNORED_EXACT = new Set([
  "bun.lock",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
]);

const IGNORED_PATTERNS = [
  /(?:^|\/)_generated\//,
  /(?:^|\/)routeTree\.gen\.ts$/,
  /^(?:\.cloudflare|dist|\.output|coverage)\//,
];

const NON_CONTEXT_CONVEX_DIRS = new Set(["lib", "_generated", "betterAuth"]);
// docs/contexts.md exempts the development-only seeder: it intentionally
// touches every table across all bounded contexts.
const NON_CONTEXT_CONVEX_PATHS = new Set(["convex/admin/dummyData.ts"]);

export function isIgnoredPath(filePath) {
  return (
    IGNORED_EXACT.has(filePath) ||
    IGNORED_PATTERNS.some((pattern) => pattern.test(filePath))
  );
}

export function isTestPath(filePath) {
  return (
    filePath.startsWith("test/") ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(filePath)
  );
}

export function isProductionCodePath(filePath) {
  if (isIgnoredPath(filePath) || isTestPath(filePath)) return false;
  return (
    filePath.startsWith("convex/") ||
    filePath.startsWith("shared/") ||
    filePath.startsWith("src/") ||
    filePath.startsWith("scripts/")
  );
}

export function boundedContextOf(filePath) {
  if (!isProductionCodePath(filePath)) return null;
  if (NON_CONTEXT_CONVEX_PATHS.has(filePath)) return null;
  const match = /^convex\/([^/]+)\//.exec(filePath);
  const ctx = match?.[1];
  if (!ctx || NON_CONTEXT_CONVEX_DIRS.has(ctx)) return null;
  return ctx;
}

export function isNewAbstractionFile(entry) {
  if (entry.status !== "A") return false;
  if (!isProductionCodePath(entry.path)) return false;
  return (
    entry.path.startsWith("shared/") || entry.path.startsWith("convex/lib/")
  );
}

export function parseNameStatusZ(raw) {
  const tokens = raw.split("\0");
  const statuses = new Map();
  let i = 0;
  while (i < tokens.length) {
    const statusToken = tokens[i];
    if (!statusToken) {
      i += 1;
      continue;
    }
    const kind = statusToken[0];
    if (kind === "R" || kind === "C") {
      const nextPath = tokens[i + 2];
      if (nextPath) statuses.set(nextPath, kind);
      i += 3;
      continue;
    }
    const filePath = tokens[i + 1];
    if (filePath) statuses.set(filePath, kind);
    i += 2;
  }
  return statuses;
}

export function parseNumstatZ(raw, statuses) {
  const tokens = raw.split("\0");
  const entries = [];
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    if (!token) {
      i += 1;
      continue;
    }
    const firstTab = token.indexOf("\t");
    const secondTab = firstTab === -1 ? -1 : token.indexOf("\t", firstTab + 1);
    if (firstTab === -1 || secondTab === -1) {
      i += 1;
      continue;
    }
    const addedRaw = token.slice(0, firstTab);
    const deletedRaw = token.slice(firstTab + 1, secondTab);
    const inlinePath = token.slice(secondTab + 1);
    let filePath = inlinePath;
    if (inlinePath === "") {
      // Rename entry in `git diff --numstat -z`: empty path, then oldPath\0newPath\0.
      filePath = tokens[i + 2] ?? "";
      i += 3;
    } else {
      i += 1;
    }
    if (!filePath) continue;
    const added = addedRaw === "-" ? 0 : Number.parseInt(addedRaw, 10) || 0;
    const deleted =
      deletedRaw === "-" ? 0 : Number.parseInt(deletedRaw, 10) || 0;
    entries.push({
      path: filePath,
      status: statuses.get(filePath) ?? "M",
      added,
      deleted,
    });
  }
  return entries;
}

export function analyzeDiffEntries(entries, limits = DEFAULT_LIMITS) {
  const maxFiles = limits.maxFiles ?? DEFAULT_LIMITS.maxFiles;
  const maxNetLoc = limits.maxNetLoc ?? DEFAULT_LIMITS.maxNetLoc;
  const maxContexts = limits.maxContexts ?? DEFAULT_LIMITS.maxContexts;

  const activeFiles = [];
  const deletedFiles = [];
  const contexts = new Set();
  const modifiedExistingTests = [];
  const newAbstractions = [];
  let prodAdded = 0;
  let prodDeleted = 0;
  let testAdded = 0;
  let testDeleted = 0;
  let ignoredFiles = 0;

  for (const entry of entries) {
    if (isIgnoredPath(entry.path)) {
      ignoredFiles += 1;
      continue;
    }
    if (entry.status === "D") {
      deletedFiles.push(entry.path);
    } else {
      activeFiles.push(entry.path);
    }

    if (isProductionCodePath(entry.path)) {
      prodAdded += entry.added;
      prodDeleted += entry.deleted;
      if (entry.status !== "D") {
        const ctx = boundedContextOf(entry.path);
        if (ctx) contexts.add(ctx);
      }
      if (isNewAbstractionFile(entry)) {
        newAbstractions.push(entry.path);
      }
    } else if (isTestPath(entry.path)) {
      testAdded += entry.added;
      testDeleted += entry.deleted;
      if (entry.status !== "A" && entry.deleted > 0) {
        modifiedExistingTests.push(entry.path);
      }
    }
  }

  const sortedContexts = [...contexts].sort();
  modifiedExistingTests.sort();
  newAbstractions.sort();
  const prodNetLoc = prodAdded - prodDeleted;
  const hasProdEdits = prodAdded > 0 || prodDeleted > 0;
  const testAssertionChurn = hasProdEdits && modifiedExistingTests.length > 0;

  const violations = [];
  if (activeFiles.length > maxFiles) {
    violations.push(
      `changed files ${activeFiles.length} exceeds budget ${maxFiles} (excluding ${deletedFiles.length} pure deletions)`,
    );
  }
  if (prodNetLoc > maxNetLoc) {
    violations.push(
      `net production LOC +${prodNetLoc} (+${prodAdded}/-${prodDeleted}) exceeds budget +${maxNetLoc}`,
    );
  }
  if (sortedContexts.length > maxContexts) {
    violations.push(
      `touches ${sortedContexts.length} bounded contexts (${sortedContexts.join(", ")}); budget is ${maxContexts}`,
    );
  }

  const warnings = [];
  if (testAssertionChurn) {
    warnings.push(
      `existing test assertions edited/deleted alongside production edits (${modifiedExistingTests.length} file${modifiedExistingTests.length === 1 ? "" : "s"}): ${modifiedExistingTests.join(", ")}`,
    );
  }
  if (newAbstractions.length > 0) {
    warnings.push(
      `new shared/lib abstraction file${newAbstractions.length === 1 ? "" : "s"} (verify Rule of Three): ${newAbstractions.join(", ")}`,
    );
  }

  return {
    limits: { maxFiles, maxNetLoc, maxContexts },
    metrics: {
      activeFiles: activeFiles.length,
      deletedFiles: deletedFiles.length,
      ignoredFiles,
      prodAdded,
      prodDeleted,
      prodNetLoc,
      testAdded,
      testDeleted,
      contexts: sortedContexts,
      modifiedExistingTests,
      newAbstractions,
      testAssertionChurn,
    },
    violations,
    warnings,
    ok: violations.length === 0,
  };
}

function runGit(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

function countUntrackedLines(cwd, relPath) {
  const buf = readFileSync(path.join(cwd, relPath));
  if (buf.includes(0)) return 0;
  const text = buf.toString("utf8");
  if (text.length === 0) return 0;
  const lines = text.split("\n").length;
  return text.endsWith("\n") ? lines - 1 : lines;
}

function collectGitEntries({ cwd, staged, base, head }) {
  const diffArgs = staged
    ? ["--cached"]
    : base
      ? [`${base}...${head ?? "HEAD"}`]
      : ["HEAD"];
  const nameStatusRaw = runGit(
    ["diff", "--name-status", "-z", ...diffArgs],
    cwd,
  );
  const numstatRaw = runGit(["diff", "--numstat", "-z", ...diffArgs], cwd);
  const statuses = parseNameStatusZ(nameStatusRaw);
  const entries = parseNumstatZ(numstatRaw, statuses);

  if (!staged && !base) {
    const untrackedRaw = runGit(
      ["ls-files", "--others", "--exclude-standard", "-z"],
      cwd,
    );
    for (const relPath of untrackedRaw.split("\0")) {
      if (!relPath) continue;
      entries.push({
        path: relPath,
        status: "A",
        added: countUntrackedLines(cwd, relPath),
        deleted: 0,
      });
    }
  }
  return entries;
}

function parsePositiveInt(flag, value) {
  const parsed = Number.parseInt(value ?? "", 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new Error(`${flag} requires a positive integer`);
  }
  return parsed;
}

function parseCliArgs(argv) {
  const opts = {
    cwd: ROOT,
    staged: false,
    base: null,
    head: null,
    strict: false,
    json: false,
    override: process.env.SCOPE_OVERRIDE_REASON?.trim() || null,
    limits: { ...DEFAULT_LIMITS },
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--staged") {
      opts.staged = true;
    } else if (arg === "--strict") {
      opts.strict = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--base") {
      opts.base = argv[++i] ?? null;
      if (!opts.base) throw new Error("--base requires a git ref");
    } else if (arg === "--head") {
      opts.head = argv[++i] ?? null;
      if (!opts.head) throw new Error("--head requires a git ref");
    } else if (arg === "--cwd") {
      opts.cwd = path.resolve(argv[++i] ?? "");
    } else if (arg === "--override") {
      opts.override = (argv[++i] ?? "").trim() || null;
      if (!opts.override) throw new Error("--override requires a reason");
    } else if (arg === "--max-files") {
      opts.limits.maxFiles = parsePositiveInt("--max-files", argv[++i]);
    } else if (arg === "--max-net-loc") {
      opts.limits.maxNetLoc = parsePositiveInt("--max-net-loc", argv[++i]);
    } else if (arg === "--max-contexts") {
      opts.limits.maxContexts = parsePositiveInt("--max-contexts", argv[++i]);
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }
  if (opts.staged && opts.base) {
    throw new Error("Cannot combine --staged with --base");
  }
  if (opts.head && !opts.base) {
    throw new Error("--head requires --base");
  }
  return opts;
}

function formatReport(report, override) {
  const { metrics, limits, violations, warnings } = report;
  const netSign = metrics.prodNetLoc >= 0 ? "+" : "";
  const ctxList =
    metrics.contexts.length > 0 ? metrics.contexts.join(", ") : "none";
  const status = report.ok
    ? "OK"
    : override
      ? `OVERRIDDEN (${override})`
      : "OVER BUDGET";
  const lines = [
    `check-diff-scope: ${status}`,
    `  files:    ${metrics.activeFiles}/${limits.maxFiles} active (${metrics.deletedFiles} deleted, ${metrics.ignoredFiles} ignored)`,
    `  prod LOC: ${netSign}${metrics.prodNetLoc} net (+${metrics.prodAdded}/-${metrics.prodDeleted}, budget +${limits.maxNetLoc})`,
    `  test LOC: +${metrics.testAdded}/-${metrics.testDeleted}`,
    `  contexts: ${metrics.contexts.length}/${limits.maxContexts} (${ctxList})`,
  ];
  for (const violation of violations) {
    lines.push(`  [budget]  ${violation}`);
  }
  for (const warning of warnings) {
    lines.push(`  [warn]    ${warning}`);
  }
  return lines.join("\n");
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const entries = collectGitEntries(opts);
  const report = analyzeDiffEntries(entries, opts.limits);
  const output = { ...report, override: opts.override };
  if (opts.json) {
    console.log(JSON.stringify(output, null, 2));
  } else {
    console.log(formatReport(report, opts.override));
  }
  if (opts.strict && !report.ok && !opts.override) {
    process.exit(1);
  }
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
