#!/usr/bin/env node
// Proof-hygiene gate: forbidden proof escape hatches must never land in the
// proof/kernel trees, and every LemmaScript-verified TS file must be tracked
// by LemmaScript-files.txt so `bun run verify:lemma` actually checks it.

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const ROOTS = ["shared", "convex", "verification", "spec"];
const FORBIDDEN = ["assume {:axiom}", "//@ assume"];
const LEMMA_SCRIPT_FILES = "LemmaScript-files.txt";
const VERIFIED_DIR = "shared/verified";

// This document is the autonomous axiom/mutation catalog; its table row
// intentionally quotes the attack string as test documentation, not as proof
// code. Every other text file in the scanned roots is checked verbatim.
const EXEMPT_FILES = new Set(["verification/tool-axioms.md"]);

function toPosix(filePath) {
  return filePath.split(path.sep).join("/");
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      walk(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function isTextFile(buffer) {
  const sampleLength = Math.min(buffer.length, 4096);
  for (let i = 0; i < sampleLength; i++) {
    if (buffer[i] === 0) return false;
  }
  return true;
}

const errors = [];
let scanned = 0;

for (const root of ROOTS) {
  let stats;
  try {
    stats = statSync(root);
  } catch {
    errors.push(`${root}: expected directory is missing`);
    continue;
  }
  if (!stats.isDirectory()) {
    errors.push(`${root}: expected directory`);
    continue;
  }
  for (const file of walk(root)) {
    const rel = toPosix(file);
    if (EXEMPT_FILES.has(rel)) continue;
    const buffer = readFileSync(file);
    if (!isTextFile(buffer)) continue;
    scanned++;
    const lines = buffer.toString("utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      for (const needle of FORBIDDEN) {
        if (line.includes(needle)) {
          errors.push(
            `${rel}:${i + 1}: forbidden proof escape hatch ${JSON.stringify(needle)}`,
          );
        }
      }
    }
  }
}

let listed = new Set();
try {
  const raw = readFileSync(LEMMA_SCRIPT_FILES, "utf8");
  listed = new Set(
    raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .filter(
        (line) =>
          !line.startsWith("#") &&
          !line.startsWith("//") &&
          !line.startsWith("--"),
      )
      .map((line) => toPosix(path.normalize(line))),
  );
} catch {
  errors.push(`${LEMMA_SCRIPT_FILES}: file is missing or unreadable`);
}

let verifiedTs = [];
try {
  verifiedTs = readdirSync(VERIFIED_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => toPosix(path.join(VERIFIED_DIR, entry.name)))
    .sort();
} catch {
  errors.push(`${VERIFIED_DIR}: expected directory is missing`);
}

for (const file of verifiedTs) {
  if (!listed.has(file)) {
    errors.push(
      `${file}: verified TS file is not listed in ${LEMMA_SCRIPT_FILES}`,
    );
  }
}

if (errors.length > 0) {
  console.error("Proof hygiene check FAILED:");
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}

console.log(
  `Proof hygiene OK: scanned ${scanned} text file(s) under ${ROOTS.join(", ")}; ${verifiedTs.length} verified TS file(s) listed in ${LEMMA_SCRIPT_FILES}.`,
);
