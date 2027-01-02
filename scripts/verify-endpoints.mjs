#!/usr/bin/env node
// Lean endpoint-surface guard: generated public FunctionReferences in
// convex/_generated/api.d.ts must match exported authz/public wrapper calls in
// source, and source publicQuery exports must match the reviewed allowlist.
// Convex source-level lint rules live in @convex-dev/eslint-plugin.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WRAPPERS = {
  authzQuery: "query",
  authzMutation: "mutation",
  authzAction: "action",
  publicQuery: "query",
};
const RAW_PUBLIC = new Set(["query", "mutation", "action"]);
const COMPONENT_API = new Set(["clientApi", "triggersApi"]);
const AUTH_TRIGGERS = new Set(["onCreate", "onUpdate", "onDelete"]);
const SKIP_DIRS = new Set(["_generated", "betterAuth", "node_modules"]);
const errors = [];
const fail = (message) => void errors.push(message);
const parseFile = (file) =>
  ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
const isExported = (stmt) =>
  ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ===
  true;
const UNWRAP = [
  ts.isParenthesizedExpression,
  ts.isAsExpression,
  ts.isSatisfiesExpression,
  ts.isNonNullExpression,
  ts.isTypeAssertionExpression,
];
const unwrap = (expr) => {
  let cur = expr;
  while (UNWRAP.some((check) => check(cur))) cur = cur.expression;
  return cur;
};
const calleeName = (expr) => {
  const inner = unwrap(expr);
  if (ts.isIdentifier(inner)) return inner.text;
  return ts.isPropertyAccessExpression(inner) ? inner.name.text : null;
};

function loadContract() {
  const file = path.join(ROOT, "test/authMatrixContract.ts");
  try {
    const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
      fileName: file,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
      },
    });
    const mod = { exports: {} };
    new Function("exports", "module", "require", outputText)(
      mod.exports,
      mod,
      () => {
        throw new Error("contract must remain dependency-free");
      },
    );
    return mod.exports;
  } catch (error) {
    fail(`failed to load authMatrixContract: ${error}`);
    return null;
  }
}

const contract = loadContract() ?? {};
const { AUTH_MATRIX_CONTRACT = {}, PUBLIC_ENDPOINT_ALLOWLIST = [] } = contract;
const compareCodePoints =
  contract.compareCodePoints ?? ((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const sorted = (items) =>
  JSON.stringify(items) === JSON.stringify([...items].sort(compareCodePoints));

function walkConvex(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    compareCodePoints(a.name, b.name),
  )) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && !SKIP_DIRS.has(entry.name))
      out.push(...walkConvex(full));
    else if (entry.isFile() && full.endsWith(".ts")) out.push(full);
  }
  return out;
}

function scanConvexSource(convexDir, outErrors = errors) {
  const endpoints = [];
  for (const file of walkConvex(convexDir)) {
    const rel = path.relative(convexDir, file).split(path.sep).join("/");
    const moduleName = rel.replace(/\.ts$/, "").replaceAll("/", ".");
    for (const stmt of parseFile(file).statements) {
      if (!ts.isVariableStatement(stmt) || !isExported(stmt)) continue;
      for (const decl of stmt.declarationList.declarations) {
        if (!decl.initializer) continue;
        const init = unwrap(decl.initializer);
        if (!ts.isCallExpression(init)) continue;
        const callee = calleeName(init.expression);
        if (callee === null) continue;
        if (ts.isIdentifier(decl.name)) {
          const exportName = decl.name.text;
          if (Object.hasOwn(WRAPPERS, callee)) {
            endpoints.push({
              ref: `api.${moduleName}.${exportName}`,
              wrapper: callee,
              kind: WRAPPERS[callee],
            });
          } else if (RAW_PUBLIC.has(callee)) {
            outErrors.push(
              `raw public wrapper export convex/${rel}:${exportName} = ${callee}(...)`,
            );
          } else if (COMPONENT_API.has(callee)) {
            outErrors.push(`raw ${callee} export convex/${rel}:${exportName}`);
          }
          continue;
        }
        if (!ts.isObjectBindingPattern(decl.name) || !COMPONENT_API.has(callee))
          continue;
        const names = decl.name.elements
          .map((e) => (ts.isIdentifier(e.name) ? e.name.text : ""))
          .filter(Boolean);
        if (
          callee === "triggersApi" &&
          rel === "auth.ts" &&
          names.every((n) => AUTH_TRIGGERS.has(n))
        ) {
          continue;
        }
        outErrors.push(
          `raw ${callee} export convex/${rel}:{${names.join(",")}}`,
        );
      }
    }
  }
  return endpoints.sort((a, b) => compareCodePoints(a.ref, b.ref));
}

export function verifyConvexSourceFixture(convexDir) {
  const fixtureErrors = [];
  const endpoints = scanConvexSource(convexDir, fixtureErrors);
  return { errors: fixtureErrors, endpoints };
}

function deriveTypedPublicInventory() {
  const apiDtsPath = path.join(ROOT, "convex/_generated/api.d.ts");
  if (!existsSync(apiDtsPath))
    return fail("convex/_generated/api.d.ts missing");
  const configPath = ts.findConfigFile(
    ROOT,
    ts.sys.fileExists,
    "tsconfig.json",
  );
  if (!configPath) return fail("tsconfig.json not found");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) return fail("tsconfig.json parse error");
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, ROOT);
  const program = ts.createProgram([apiDtsPath], {
    ...parsed.options,
    noEmit: true,
    incremental: false,
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  const sourceFile = program.getSourceFile(apiDtsPath);
  if (!sourceFile) return fail("api.d.ts missing from TS program");
  let apiDecl;
  const findApi = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "api"
    ) {
      apiDecl = node;
      return;
    }
    ts.forEachChild(node, findApi);
  };
  findApi(sourceFile);
  if (!apiDecl) return fail("exported api constant not found in api.d.ts");
  const typeText = (arg) =>
    typeof arg.value === "string" ? arg.value : checker.typeToString(arg);
  const classify = (type) => {
    const alias = type.aliasSymbol?.getName();
    if (alias === "FunctionReference" || alias === "FunctionReference_future") {
      const [kind, vis] = type.aliasTypeArguments ?? [];
      if (kind && vis)
        return { kind: typeText(kind), visibility: typeText(vis) };
    }
    const match =
      /^FunctionReference(?:_future)?<"(query|mutation|action)",\s*"(public|internal)"/.exec(
        checker.typeToString(type),
      );
    return match?.[1] && match[2]
      ? { kind: match[1], visibility: match[2] }
      : null;
  };
  const endpoints = [];
  const walk = (type, prefix, depth) => {
    if (depth > 8) return fail(`api.${prefix}: exceeded max module depth`);
    for (const prop of checker.getPropertiesOfType(type)) {
      const name = prop.getName();
      if (name.startsWith("__")) continue;
      const propType = checker.getTypeOfSymbolAtLocation(prop, apiDecl);
      const pathName = prefix ? `${prefix}.${name}` : name;
      const info = classify(propType);
      if (!info) {
        if (checker.typeToString(propType).startsWith("{"))
          walk(propType, pathName, depth + 1);
        else fail(`unclassified property on generated api: api.${pathName}`);
        continue;
      }
      if (info.visibility === "public")
        endpoints.push({ ref: `api.${pathName}`, kind: info.kind });
      else fail(`public api exposes non-public ref: api.${pathName}`);
    }
  };
  walk(checker.getTypeAtLocation(apiDecl), "", 0);
  return endpoints.sort((a, b) => compareCodePoints(a.ref, b.ref));
}

function verifyAll() {
  errors.length = 0;
  const typed = deriveTypedPublicInventory() ?? [];
  const source = scanConvexSource(path.join(ROOT, "convex"));
  const typedByRef = new Map(typed.map((e) => [e.ref, e]));
  const sourceByRef = new Map(source.map((e) => [e.ref, e]));
  for (const ep of typed) {
    const src = sourceByRef.get(ep.ref);
    if (!src) fail(`in api.d.ts without authz wrapper source: ${ep.ref}`);
    else if (src.kind !== ep.kind)
      fail(`${ep.ref}: wrapper kind ${src.kind} != generated ${ep.kind}`);
  }
  for (const ep of source)
    if (!typedByRef.has(ep.ref))
      fail(`source endpoint missing from api.d.ts: ${ep.ref}`);
  if (!sorted(Object.keys(AUTH_MATRIX_CONTRACT)))
    fail("AUTH_MATRIX_CONTRACT keys unsorted");
  const allowlist = [...PUBLIC_ENDPOINT_ALLOWLIST];
  if (!sorted(allowlist)) fail("PUBLIC_ENDPOINT_ALLOWLIST unsorted");
  const allowSet = new Set(allowlist);
  for (const ep of source) {
    const isPublic = ep.wrapper === "publicQuery";
    if (isPublic && !allowSet.has(ep.ref))
      fail(`publicQuery not allowlisted: ${ep.ref}`);
    if (!isPublic && allowSet.has(ep.ref))
      fail(`non-public endpoint in allowlist: ${ep.ref}`);
  }
  for (const ref of allowlist)
    if (sourceByRef.get(ref)?.wrapper !== "publicQuery")
      fail(`allowlist entry is not a publicQuery: ${ref}`);
  const runtimeCovered = Object.keys(AUTH_MATRIX_CONTRACT).length;
  if (errors.length > 0) {
    console.error(`verify-endpoints: FAILED (${errors.length} issue(s)):`);
    for (const error of errors) console.error(`  - ${error}`);
    process.exit(1);
  }
  console.log(
    `verify-endpoints: OK (${typed.length} public endpoints verified; ${runtimeCovered} in runtime authMatrix)`,
  );
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  verifyAll();
