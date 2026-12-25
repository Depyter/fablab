#!/usr/bin/env node
// Generate deterministic per-endpoint auth-matrix contract tests.
//
// Zero-dependency scanner over convex/**/*.ts wrapper exports
// (authzQuery/authzMutation/authzAction/publicQuery). The curated auth tier and
// notes live in test/authMatrixContract.ts; this script only generates the
// inventory tests in test/generatedAuthMatrix.test.ts.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const GENERATED_TEST_RELATIVE_PATH = "test/generatedAuthMatrix.test.ts";
export const AUTH_MATRIX_TEST_RELATIVE_PATH = "test/authMatrix.test.ts";

export const CLIENT_WRAPPER_KINDS = [
  "authzQuery",
  "authzMutation",
  "authzAction",
  "publicQuery",
];
const RAW_WRAPPER_KINDS = ["query", "mutation", "action"];

// Deterministic UTF-16 code-unit comparator (never locale-dependent).
export function compareCodePoints(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Exclude only generated/vendor code plus the wrapper implementation module
// itself. Do not exclude all of convex/lib/ — helper wrappers there still need
// to be audited if they export client-callable functions.
export function isExcludedConvexRelativePath(rel) {
  return (
    rel.startsWith("_generated/") ||
    rel.startsWith("betterAuth/") ||
    rel === "lib/authz.ts"
  );
}

// The only destructured component-API exports allowed to bypass the raw
// export scan are Better Auth's internal user triggers in convex/auth.ts.
// They are registered as internal functions (visible via `internal.auth.*`,
// never via the public `api`), so they are not client-callable endpoints.
// Every other clientApi()/triggersApi() export is flagged as raw.
export const AUTH_TRIGGER_EXPORT_ALLOWLIST = Object.freeze({
  "auth.ts": Object.freeze(["onCreate", "onDelete", "onUpdate"]),
});

/**
 * Strip comments and string/template literal contents from TypeScript source
 * while preserving newlines and token separators. Used before any wrapper or
 * reference regex so comments and literal text cannot create false positives.
 */
export function stripCommentsAndStrings(source) {
  return stripLexicalNoise(source, true);
}

/**
 * Strip comments only, preserving string literals. Used for parsing
 * re-export specifiers and runtime-matrix `ref: "..."` object entries.
 */
export function stripComments(source) {
  return stripLexicalNoise(source, false);
}

function stripLexicalNoise(source, stripStrings) {
  let out = "";
  let i = 0;
  const n = source.length;
  const blank = (ch) =>
    ch === "\n" || ch === "\r" ? ch : ch === "\t" ? "\t" : " ";
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (!stripStrings && (ch === '"' || ch === "'" || ch === "`")) {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < n) {
        const inner = source[i];
        if (inner === "\\" && i + 1 < n) {
          out += inner + source[i + 1];
          i += 2;
          continue;
        }
        out += inner;
        i += 1;
        if (inner === quote) break;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      out += "  ";
      i += 2;
      while (i < n && source[i] !== "\n" && source[i] !== "\r") {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        out += blank(source[i]);
        i += 1;
      }
      if (i < n) {
        out += "  ";
        i += 2;
      }
      continue;
    }
    if (stripStrings && (ch === '"' || ch === "'" || ch === "`")) {
      const quote = ch;
      out += " ";
      i += 1;
      while (i < n) {
        const inner = source[i];
        if (inner === "\\" && i + 1 < n) {
          out += "  ";
          i += 2;
          continue;
        }
        if (inner === quote) {
          out += " ";
          i += 1;
          break;
        }
        out += blank(inner);
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function toPosix(filePath) {
  return filePath.split(path.sep).join("/");
}

function currentModulePath() {
  const url = import.meta.url;
  if (typeof url !== "string") return url;
  if (url.startsWith("file://")) {
    return decodeURIComponent(new URL(url).pathname);
  }
  return url;
}

export function resolveRepoRoot() {
  const modulePath = currentModulePath();
  if (
    typeof modulePath === "string" &&
    toPosix(modulePath).endsWith("/scripts/generate-auth-matrix.mjs")
  ) {
    return path.dirname(path.dirname(modulePath));
  }
  return process.cwd();
}

function walkConvexFiles(dir) {
  const out = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  const sorted = [...entries].sort((a, b) => compareCodePoints(a.name, b.name));
  for (const entry of sorted) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkConvexFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      out.push(fullPath);
    }
  }
  return out;
}

function skipWhitespace(source, index) {
  let i = index;
  while (i < source.length && /\s/.test(source[i])) i += 1;
  return i;
}

function skipTypeAnnotation(source, index) {
  let i = index;
  let parens = 0;
  let braces = 0;
  let brackets = 0;
  let angles = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "=" && source[i + 1] === ">") {
      i += 2;
      continue;
    }
    if (
      ch === "=" &&
      parens === 0 &&
      braces === 0 &&
      brackets === 0 &&
      angles === 0
    ) {
      return i;
    }
    if (
      ch === ";" &&
      parens === 0 &&
      braces === 0 &&
      brackets === 0 &&
      angles === 0
    ) {
      return i;
    }
    if (ch === "(") parens += 1;
    else if (ch === ")" && parens > 0) parens -= 1;
    else if (ch === "{") braces += 1;
    else if (ch === "}" && braces > 0) braces -= 1;
    else if (ch === "[") brackets += 1;
    else if (ch === "]" && brackets > 0) brackets -= 1;
    else if (ch === "<") angles += 1;
    else if (ch === ">" && source[i - 1] !== "=" && angles > 0) angles -= 1;
    i += 1;
  }
  return i;
}

function skipGenericArguments(source, index) {
  if (source[index] !== "<") return index;
  let i = index + 1;
  let angles = 1;
  let parens = 0;
  let braces = 0;
  let brackets = 0;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "=" && source[i + 1] === ">") {
      i += 2;
      continue;
    }
    if (ch === "<") {
      angles += 1;
    } else if (ch === ">" && source[i - 1] !== "=" && angles > 0) {
      angles -= 1;
      if (angles === 0) return i + 1;
    } else if (ch === "(") {
      parens += 1;
    } else if (ch === ")" && parens > 0) {
      parens -= 1;
    } else if (ch === "{") {
      braces += 1;
    } else if (ch === "}" && braces > 0) {
      braces -= 1;
    } else if (ch === "[") {
      brackets += 1;
    } else if (ch === "]" && brackets > 0) {
      brackets -= 1;
    }
    i += 1;
  }
  return -1;
}

const EXPORT_CONST_DECL_RE = /\bexport\s+const\s+([A-Za-z_$][\w$]*)/g;

function scanExportedWrappers(source, wrapperKinds) {
  const stripped = stripCommentsAndStrings(source);
  const out = [];
  const declRe = new RegExp(EXPORT_CONST_DECL_RE.source, "g");
  while (true) {
    const match = declRe.exec(stripped);
    if (match === null) break;
    const exportName = match[1];
    if (!exportName) continue;
    let i = skipWhitespace(stripped, declRe.lastIndex);
    if (stripped[i] === ":") {
      i = skipTypeAnnotation(stripped, i + 1);
      i = skipWhitespace(stripped, i);
    }
    if (stripped[i] !== "=") continue;
    if (stripped[i + 1] === "=" || stripped[i + 1] === ">") continue;
    i = skipWhitespace(stripped, i + 1);
    let matchedWrapper = null;
    for (const kind of wrapperKinds) {
      if (
        stripped.startsWith(kind, i) &&
        !/[A-Za-z0-9_$]/.test(stripped[i + kind.length] ?? "")
      ) {
        matchedWrapper = kind;
        break;
      }
    }
    if (!matchedWrapper) continue;
    i = skipWhitespace(stripped, i + matchedWrapper.length);
    if (stripped[i] === "<") {
      const afterGenerics = skipGenericArguments(stripped, i);
      if (afterGenerics < 0) continue;
      i = skipWhitespace(stripped, afterGenerics);
    }
    if (stripped[i] !== "(") continue;
    out.push({ exportName, wrapper: matchedWrapper });
    declRe.lastIndex = i + 1;
  }
  return out;
}

function parseDestructuredExportNames(block) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i <= block.length; i += 1) {
    const ch = block[i];
    if (i === block.length || (ch === "," && depth === 0)) {
      parts.push(block.slice(start, i));
      start = i + 1;
      continue;
    }
    if (ch === "{" || ch === "(" || ch === "[") depth += 1;
    else if (ch === "}" || ch === ")" || ch === "]") depth -= 1;
  }
  const names = [];
  for (const raw of parts) {
    let part = raw.trim();
    if (!part || part.startsWith("...")) continue;
    if (part.startsWith("type ")) part = part.slice("type ".length).trim();
    const match =
      /^([A-Za-z_$][\w$]*)(?:\s*:\s*([A-Za-z_$][\w$]*))?(?:\s*=.*)?$/s.exec(
        part,
      );
    if (!match) continue;
    const exportedName = match[2] ?? match[1];
    if (exportedName) names.push(exportedName);
  }
  return names;
}

function componentApiWrapperInRhs(rhs) {
  const match = /\.\s*(clientApi|triggersApi)\s*(?:\(|<)/.exec(rhs);
  return match?.[1] ?? null;
}

/**
 * Scan `export const` declarations whose initializer calls a component
 * `clientApi()`/`triggersApi()` factory, in both plain
 * (`export const x = c.clientApi().x`) and destructured
 * (`export const { x } = c.clientApi()`) forms. The destructured form was
 * the auth.ts blind spot: no wrapper-name regex over `export const NAME =`
 * can see it.
 */
export function scanComponentApiExports(source) {
  const stripped = stripCommentsAndStrings(source);
  const out = [];
  const declRe = /\bexport\s+const\s*/g;
  while (true) {
    const match = declRe.exec(stripped);
    if (match === null) break;
    let i = skipWhitespace(stripped, declRe.lastIndex);
    const exportNames = [];
    if (stripped[i] === "{") {
      let depth = 0;
      let j = i;
      for (; j < stripped.length; j += 1) {
        if (stripped[j] === "{") depth += 1;
        else if (stripped[j] === "}") {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      if (j >= stripped.length) continue;
      exportNames.push(
        ...parseDestructuredExportNames(stripped.slice(i + 1, j)),
      );
      declRe.lastIndex = j + 1;
      i = skipWhitespace(stripped, j + 1);
    } else {
      const nameMatch = /^[A-Za-z_$][\w$]*/.exec(stripped.slice(i));
      if (!nameMatch?.[0]) continue;
      exportNames.push(nameMatch[0]);
      i = skipWhitespace(stripped, i + nameMatch[0].length);
      if (stripped[i] === ":") {
        i = skipTypeAnnotation(stripped, i + 1);
        i = skipWhitespace(stripped, i);
      }
    }
    if (stripped[i] !== "=") continue;
    if (stripped[i + 1] === "=" || stripped[i + 1] === ">") continue;
    i += 1;
    const semi = stripped.indexOf(";", i);
    const rhs = stripped.slice(
      i,
      semi === -1 ? Math.min(stripped.length, i + 500) : semi,
    );
    const wrapper = componentApiWrapperInRhs(rhs);
    if (!wrapper) continue;
    for (const exportName of exportNames) {
      out.push({ exportName, wrapper });
    }
  }
  return out;
}

/**
 * Raw (non-authz) client-callable exports in a single source file, given its
 * convex-relative posix path. Includes destructured/raw component-API
 * exports; the only suppression is the internal Better Auth trigger
 * allowlist in AUTH_TRIGGER_EXPORT_ALLOWLIST.
 */
export function scanRawExportsInSource(source, rel) {
  return [
    ...scanExportedWrappers(source, RAW_WRAPPER_KINDS),
    ...scanComponentApiExports(source),
  ].filter((entry) => {
    if (entry.wrapper !== "triggersApi") return true;
    const allowlisted = AUTH_TRIGGER_EXPORT_ALLOWLIST[rel];
    return !allowlisted?.includes(entry.exportName);
  });
}

const RE_EXPORT_BLOCK_RE =
  /\bexport\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']\s*;?/g;

function parseReExportSpecifiers(block) {
  const specs = [];
  for (const raw of block.split(",")) {
    const part = raw.trim();
    if (!part || part.startsWith("type ")) continue;
    const match = /^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/.exec(
      part,
    );
    if (!match) continue;
    const sourceName = match[1];
    const exportedName = match[2] ?? sourceName;
    if (sourceName && exportedName) {
      specs.push({ sourceName, exportedName });
    }
  }
  return specs;
}

function scanClientEndpointInventory(rootDir) {
  const convexDir = path.join(rootDir, "convex");
  const files = walkConvexFiles(convexDir);
  const directByRel = new Map();
  const originalByRel = new Map();
  for (const file of files) {
    const rel = toPosix(path.relative(convexDir, file));
    if (isExcludedConvexRelativePath(rel)) continue;
    const source = readFileSync(file, "utf8");
    originalByRel.set(rel, source);
    directByRel.set(rel, scanExportedWrappers(source, CLIENT_WRAPPER_KINDS));
  }

  // Resolve simple `export { name as alias } from "./module"` re-exports so a
  // public endpoint surfaced through a barrel file is not silently missed.
  const exportsByRel = new Map();
  for (const [rel, entries] of directByRel) {
    const map = new Map();
    for (const entry of entries) map.set(entry.exportName, entry.wrapper);
    exportsByRel.set(rel, map);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [rel, source] of originalByRel) {
      const cleaned = stripComments(source);
      const targetMap = exportsByRel.get(rel) ?? new Map();
      const re = new RegExp(RE_EXPORT_BLOCK_RE.source, "g");
      while (true) {
        const match = re.exec(cleaned);
        if (match === null) break;
        const block = match[1] ?? "";
        const specifier = match[2];
        if (!specifier?.startsWith(".")) continue;
        const base = path.posix.dirname(rel);
        const normalizedTarget = path.posix.normalize(
          path.posix.join(base, specifier),
        );
        const candidates = [
          `${normalizedTarget}.ts`,
          `${normalizedTarget}/index.ts`,
        ];
        for (const candidate of candidates) {
          if (!exportsByRel.has(candidate)) continue;
          const sourceMap = exportsByRel.get(candidate);
          for (const spec of parseReExportSpecifiers(block)) {
            const wrapper = sourceMap.get(spec.sourceName);
            if (!wrapper) continue;
            if (targetMap.get(spec.exportedName) === wrapper) continue;
            targetMap.set(spec.exportedName, wrapper);
            changed = true;
          }
        }
      }
      exportsByRel.set(rel, targetMap);
    }
  }

  const endpoints = [];
  for (const [rel, exportMap] of exportsByRel) {
    const moduleName = rel.replace(/\.ts$/, "").replaceAll("/", ".");
    for (const [exportName, wrapper] of exportMap) {
      endpoints.push({
        ref: `api.${moduleName}.${exportName}`,
        module: moduleName,
        file: `convex/${rel}`,
        exportName,
        wrapper,
        public: wrapper === "publicQuery",
      });
    }
  }
  return endpoints;
}

/**
 * Scan convex/**\/*.ts for exported client-callable wrapper endpoints.
 * Deterministic: sorted by endpoint ref using a locale-independent comparator.
 */
export function scanClientEndpoints(rootDir = resolveRepoRoot()) {
  return scanClientEndpointInventory(rootDir).sort((a, b) =>
    compareCodePoints(a.ref, b.ref),
  );
}

/**
 * Scan convex/**\/*.ts for raw exports that bypass the authz wrappers: raw
 * query/mutation/action plus destructured/raw component clientApi() and
 * triggersApi() exports. Excludes only generated/vendor code plus the
 * wrapper definitions (convex/lib/authz.ts). convex/auth.ts is scanned like
 * every other module; the sole suppression is the internal Better Auth
 * trigger allowlist (AUTH_TRIGGER_EXPORT_ALLOWLIST).
 */
export function scanRawWrapperExports(rootDir = resolveRepoRoot()) {
  const convexDir = path.join(rootDir, "convex");
  const out = [];
  for (const file of walkConvexFiles(convexDir)) {
    const rel = toPosix(path.relative(convexDir, file));
    if (isExcludedConvexRelativePath(rel)) continue;
    const source = readFileSync(file, "utf8");
    for (const entry of scanRawExportsInSource(source, rel)) {
      out.push({
        file: `convex/${rel}`,
        exportName: entry.exportName,
        wrapper: entry.wrapper,
      });
    }
  }
  return out.sort(
    (a, b) =>
      compareCodePoints(a.file, b.file) ||
      compareCodePoints(a.exportName, b.exportName),
  );
}

function renderEndpointEntry(endpoint) {
  return [
    "  {",
    `    ref: ${JSON.stringify(endpoint.ref)},`,
    `    module: ${JSON.stringify(endpoint.module)},`,
    `    file: ${JSON.stringify(endpoint.file)},`,
    `    exportName: ${JSON.stringify(endpoint.exportName)},`,
    `    wrapper: ${JSON.stringify(endpoint.wrapper)},`,
    `    public: ${endpoint.public},`,
    "  },",
  ].join("\n");
}

function renderModuleDescribe(moduleName, endpoints) {
  const lines = [`describe(${JSON.stringify(moduleName)}, () => {`];
  for (const endpoint of endpoints) {
    const ref = JSON.stringify(endpoint.ref);
    const oneLine = `    assertEndpointContract(BY_REF[${ref}]);`;
    const assertion =
      oneLine.length <= 80
        ? oneLine
        : `    assertEndpointContract(\n      BY_REF[${ref}],\n    );`;
    lines.push(
      `  test(${JSON.stringify(
        `${endpoint.exportName} matches the auth-matrix contract`,
      )}, () => {`,
      assertion,
      "  });",
    );
  }
  lines.push("});");
  return lines.join("\n");
}

/**
 * Render the full generated test module for an endpoint inventory.
 * Deterministic: identical inventory always yields identical bytes.
 */
export function renderGeneratedAuthMatrix(endpoints) {
  const sorted = [...endpoints].sort((a, b) => compareCodePoints(a.ref, b.ref));
  const endpointEntries = sorted.map(renderEndpointEntry).join("\n");
  const modules = new Map();
  for (const endpoint of sorted) {
    const group = modules.get(endpoint.module) ?? [];
    group.push(endpoint);
    modules.set(endpoint.module, group);
  }
  const moduleBlocks = [...modules.entries()]
    .sort(([a], [b]) => compareCodePoints(a, b))
    .map(([moduleName, group]) => renderModuleDescribe(moduleName, group))
    .join("\n\n");
  return `// AUTO-GENERATED FILE. DO NOT EDIT BY HAND.
// Regenerate with: node scripts/generate-auth-matrix.mjs
//
// Per-endpoint auth-matrix contract tests. The inventory is scanned from
// convex/**/*.ts wrappers; curated auth tiers live in test/authMatrixContract.ts.

import { describe, expect, test } from "vitest";
import {
  assertEndpointContract,
  assertGeneratedInventoryFresh,
  assertModuleRuntimeRepresentatives,
  assertPublicEndpointContract,
  type GeneratedAuthMatrixEndpoint,
  PUBLIC_ENDPOINT_ALLOWLIST,
  validateAuthMatrixContract,
} from "./authMatrixContract";

const GENERATED_AUTH_MATRIX: ReadonlyArray<GeneratedAuthMatrixEndpoint> = [
${endpointEntries}
];

const BY_REF: Readonly<Record<string, GeneratedAuthMatrixEndpoint>> =
  Object.fromEntries(
    GENERATED_AUTH_MATRIX.map((endpoint) => [endpoint.ref, endpoint]),
  );

describe("generated auth matrix inventory contract", () => {
  test("contract rows are unique, ordered, and internally consistent", () => {
    validateAuthMatrixContract();
  });

  test("public endpoints are explicit, runtimeCovered, and in runtime matrix", () => {
    assertPublicEndpointContract();
  });

  test("every contract module has a runtime-matrix representative", () => {
    assertModuleRuntimeRepresentatives();
  });

  test("publicQuery endpoints match the exact reviewed allowlist", () => {
    expect(
      GENERATED_AUTH_MATRIX.filter(
        (endpoint) => endpoint.wrapper === "publicQuery",
      ).map((endpoint) => endpoint.ref),
    ).toEqual([...PUBLIC_ENDPOINT_ALLOWLIST]);
  });

  test("inventory and contract are fresh vs convex wrappers", () => {
    assertGeneratedInventoryFresh(GENERATED_AUTH_MATRIX);
  });
});

${moduleBlocks}
`;
}

function main(argv = process.argv.slice(2)) {
  const rootDir = resolveRepoRoot();
  const checkOnly = argv.includes("--check");
  const endpoints = scanClientEndpoints(rootDir);
  const rendered = renderGeneratedAuthMatrix(endpoints);
  const outputPath = path.join(rootDir, GENERATED_TEST_RELATIVE_PATH);
  const modules = new Set(endpoints.map((endpoint) => endpoint.module)).size;
  const publicCount = endpoints.filter((endpoint) => endpoint.public).length;
  const summary = `${endpoints.length} endpoints across ${modules} modules (${publicCount} publicQuery)`;
  if (checkOnly) {
    let existing = "";
    try {
      existing = readFileSync(outputPath, "utf8");
    } catch {
      existing = "";
    }
    if (existing !== rendered) {
      console.error(
        `Auth matrix generated test is stale (${summary}); run: node scripts/generate-auth-matrix.mjs`,
      );
      process.exitCode = 1;
      return;
    }
    console.log(
      `Auth matrix generated test is up to date: ${summary} -> ${GENERATED_TEST_RELATIVE_PATH}`,
    );
    return;
  }
  writeFileSync(outputPath, rendered);
  console.log(
    `Generated auth matrix test: ${summary} -> ${GENERATED_TEST_RELATIVE_PATH}`,
  );
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const modulePath = currentModulePath();
if (invokedPath !== "" && path.resolve(modulePath) === invokedPath) {
  main();
}
