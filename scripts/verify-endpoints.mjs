#!/usr/bin/env node
// Fast parity gate across convex/_generated/api.d.ts, source wrapper exports,
// test/authMatrixContract.ts, and runtime matrix/code references.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLIENT_WRAPPERS = new Set(
  "authzQuery authzMutation authzAction publicQuery".split(" "),
);
const RAW_WRAPPERS = new Set(["query", "mutation", "action"]);
const ALLOWED_RAW_TRIGGERS = new Map([
  ["auth.ts", new Set(["onCreate", "onDelete", "onUpdate"])],
]);
const IGNORED_CONVEX_DIRS = new Set(["_generated", "betterAuth"]);
const IGNORED_CONVEX_FILES = new Set(["lib/authz.ts"]);
const errors = [];
const fail = (message) => void errors.push(message);
const failIf = (condition, message) => condition && fail(message);
const anyKind = (node, predicates) => predicates.some((p) => p(node));
const UNWRAP = [
  ts.isParenthesizedExpression,
  ts.isAsExpression,
  ts.isSatisfiesExpression,
  ts.isNonNullExpression,
  ts.isTypeAssertionExpression,
];
const DECLS = [
  ts.isFunctionDeclaration,
  ts.isClassDeclaration,
  ts.isInterfaceDeclaration,
  ts.isTypeAliasDeclaration,
  ts.isEnumDeclaration,
];
const EMPTY_CONTRACT_MODULE = Object.freeze({
  AUTH_MATRIX_CONTRACT: {},
  AUTH_TIERS: [],
  PUBLIC_ENDPOINT_ALLOWLIST: [],
  compareCodePoints: (a, b) => (a < b ? -1 : a > b ? 1 : 0),
});

// Transpile the dependency-free contract to CommonJS and evaluate in-process
// so verification works identically on Node 18/20/22/24 and Bun.
function loadAuthMatrixContract() {
  const contractPath = path.join(ROOT, "test/authMatrixContract.ts");
  if (!existsSync(contractPath)) {
    fail("test/authMatrixContract.ts does not exist");
    return EMPTY_CONTRACT_MODULE;
  }
  const compilerOptions = {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2020,
    esModuleInterop: true,
  };
  const { outputText } = ts.transpileModule(
    readFileSync(contractPath, "utf8"),
    { fileName: contractPath, compilerOptions },
  );
  const mod = { exports: {} };
  try {
    new Function("exports", "module", "require", outputText)(
      mod.exports,
      mod,
      () => {
        throw new Error("contract must remain dependency-free");
      },
    );
  } catch (error) {
    fail(
      `failed to evaluate authMatrixContract: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const out = mod.exports;
  const keys = [
    "AUTH_MATRIX_CONTRACT",
    "AUTH_TIERS",
    "PUBLIC_ENDPOINT_ALLOWLIST",
  ];
  const ok =
    typeof out === "object" &&
    out !== null &&
    keys.every((k) => Boolean(out[k])) &&
    typeof out.compareCodePoints === "function";
  if (!ok) {
    fail("failed to load expected exports from test/authMatrixContract.ts");
    return EMPTY_CONTRACT_MODULE;
  }
  return out;
}

const {
  AUTH_MATRIX_CONTRACT,
  AUTH_TIERS,
  compareCodePoints,
  PUBLIC_ENDPOINT_ALLOWLIST,
} = loadAuthMatrixContract();

function parseFile(file) {
  return ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}
const collator = (a, b) => compareCodePoints(a.name, b.name);
const sorted = (items) =>
  JSON.stringify(items) === JSON.stringify([...items].sort(compareCodePoints));

function walkFiles(dir, predicate) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort(
    collator,
  )) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const skip =
        entry.name === "node_modules" ||
        entry.name === "_generated" ||
        (dir === path.join(ROOT, "convex") &&
          IGNORED_CONVEX_DIRS.has(entry.name));
      if (!skip) out.push(...walkFiles(full, predicate));
    } else if (entry.isFile() && predicate(full)) out.push(full);
  }
  return out;
}

// --- 1. Walk convex/_generated/api.d.ts via TS TypeChecker ---

function deriveTypedPublicInventory() {
  const abort = (message) => {
    fail(message);
    return [];
  };
  const apiDtsPath = path.join(ROOT, "convex/_generated/api.d.ts");
  if (!existsSync(apiDtsPath))
    return abort("convex/_generated/api.d.ts missing");
  const configPath = ts.findConfigFile(
    ROOT,
    ts.sys.fileExists,
    "tsconfig.json",
  );
  if (!configPath) return abort("tsconfig.json not found");
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  if (configFile.error) {
    return abort(`tsconfig.json parse error: ${configFile.error.messageText}`);
  }
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, ROOT);
  const options = parsed.options;
  Object.assign(options, {
    noEmit: true,
    incremental: false,
    skipLibCheck: true,
  });
  const program = ts.createProgram([apiDtsPath], options);
  const checker = program.getTypeChecker();
  const sourceFile = program.getSourceFile(apiDtsPath);
  if (!sourceFile)
    return abort("convex/_generated/api.d.ts missing from TS program");
  let apiDecl;
  const isApi = (node) =>
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    node.name.text === "api";
  const findApi = (node) => {
    if (isApi(node)) apiDecl = node;
    else ts.forEachChild(node, findApi);
  };
  findApi(sourceFile);
  if (!apiDecl) return abort("exported api constant not found in api.d.ts");
  const text = (arg) =>
    typeof arg.value === "string" ? arg.value : checker.typeToString(arg);
  const classify = (type) => {
    const name = type.aliasSymbol?.getName();
    if (name === "FunctionReference" || name === "FunctionReference_future") {
      const [kind, vis] = type.aliasTypeArguments ?? [];
      if (kind && vis) return { kind: text(kind), visibility: text(vis) };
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
  endpoints.sort((a, b) => compareCodePoints(a.ref, b.ref));
  return endpoints;
}

// --- 2. AST scan convex/**/*.ts for wrapper exports & forbidden raw exports ---

const SAFE_CLASS = { kind: "safe" };
const UNVERIFIED_CLASS = { kind: "unverified" };
const MAX_EXPR_DEPTH = 12;
const MAX_HANDLER_DEPTH = 16;
const isComponentName = (name) =>
  name === "clientApi" || name === "triggersApi";
const FUNCTION_LIKE_NODES = [
  ts.isArrowFunction,
  ts.isFunctionExpression,
  ts.isMethodDeclaration,
  ts.isFunctionDeclaration,
];
const lineOf = (sf, node) =>
  sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
const hasExportModifier = (node) =>
  ts.canHaveModifiers(node) &&
  Boolean(
    ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
  );

function unwrapExpr(rawExpr) {
  let expr = rawExpr;
  while (anyKind(expr, UNWRAP)) expr = expr.expression;
  return expr;
}

function propertyNameOfExpr(rawExpr) {
  const expr = unwrapExpr(rawExpr);
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  const arg = ts.isElementAccessExpression(expr)
    ? expr.argumentExpression
    : null;
  return arg && ts.isStringLiteralLike(arg) ? arg.text : null;
}

const ARG_NODES = [ts.isPropertyAssignment, ts.isShorthandPropertyAssignment];
const HANDLER_NODES = [ts.isPropertyAssignment, ts.isMethodDeclaration];
const ENDPOINT_KINDS = new Set(["raw", "client", "component"]);
const keyName = (node) =>
  node &&
  (ts.isIdentifier(node) ||
    ts.isStringLiteralLike(node) ||
    ts.isNumericLiteral(node))
    ? node.text
    : null;

function wrapperClass(name) {
  if (RAW_WRAPPERS.has(name)) return { kind: "raw-fn", name };
  if (CLIENT_WRAPPERS.has(name)) return { kind: "client-fn", name };
  return isComponentName(name) ? { kind: "component-fn", name } : null;
}

function classifyExpr(rawExpr, bindings, depth = 0) {
  if (depth > MAX_EXPR_DEPTH) {
    fail(`expression nesting exceeded max depth (${MAX_EXPR_DEPTH})`);
    return UNVERIFIED_CLASS;
  }
  const expr = unwrapExpr(rawExpr);
  if (ts.isIdentifier(expr)) {
    if (isComponentName(expr.text))
      return { kind: "component-fn", name: expr.text };
    return bindings.get(expr.text) ?? wrapperClass(expr.text) ?? SAFE_CLASS;
  }
  if (
    ts.isPropertyAccessExpression(expr) ||
    ts.isElementAccessExpression(expr)
  ) {
    const prop = propertyNameOfExpr(expr);
    if (prop === null) return SAFE_CLASS;
    if (isComponentName(prop)) return { kind: "component-fn", name: prop };
    const base = classifyExpr(expr.expression, bindings, depth + 1);
    if (base.kind === "component") return { ...base, member: prop };
    if (base.kind === "component-fn")
      return { kind: "component", component: base.name, member: prop };
    if (base.kind === "raw-fn" || base.kind === "client-fn") return base;
    return base.kind === "unverified" ? UNVERIFIED_CLASS : SAFE_CLASS;
  }
  if (!ts.isCallExpression(expr)) return SAFE_CLASS;
  const cls = classifyExpr(expr.expression, bindings, depth + 1);
  if (cls.kind === "raw-fn") return { kind: "raw", callee: cls.name };
  if (cls.kind === "client-fn")
    return { kind: "client", wrapper: cls.name, callNode: expr };
  if (cls.kind === "component-fn")
    return { kind: "component", component: cls.name };
  if (cls.kind === "component" || cls.kind === "unverified") return cls;
  const callee = unwrapExpr(expr.expression);
  const name = ts.isIdentifier(callee)
    ? callee.text
    : propertyNameOfExpr(callee);
  if (name === null) return SAFE_CLASS;
  if (CLIENT_WRAPPERS.has(name))
    return { kind: "client", wrapper: name, callNode: expr };
  if (RAW_WRAPPERS.has(name)) return { kind: "raw", callee: name };
  if (isComponentName(name)) return { kind: "component", component: name };
  return SAFE_CLASS;
}

function visitAst(node, visitor) {
  visitor(node);
  ts.forEachChild(node, (child) => visitAst(child, visitor));
}

function callTargetName(rawCallee) {
  const parts = [];
  let node = unwrapExpr(rawCallee);
  while (true) {
    if (ts.isPropertyAccessExpression(node)) {
      parts.unshift(node.name.text);
      node = unwrapExpr(node.expression);
    } else if (ts.isElementAccessExpression(node)) {
      const arg = unwrapExpr(node.argumentExpression);
      if (!arg || !ts.isStringLiteralLike(arg)) return null;
      parts.unshift(arg.text);
      node = unwrapExpr(node.expression);
    } else if (ts.isIdentifier(node)) {
      return [node.text, ...parts].join(".");
    } else {
      return null;
    }
  }
}

function resolveHandlerNode(handler, sf, visited = new Set(), depth = 0) {
  if (depth > MAX_HANDLER_DEPTH) return null;
  const node = unwrapExpr(handler);
  if (anyKind(node, FUNCTION_LIKE_NODES)) return node;
  if (!ts.isIdentifier(node)) return null;
  if (visited.has(node.text)) return null;
  visited.add(node.text);
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === node.text) {
      return stmt;
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === node.text) {
          if (!decl.initializer) return null;
          return resolveHandlerNode(decl.initializer, sf, visited, depth + 1);
        }
      }
    }
  }
  return null;
}

function validateClientEndpointCall(ref, wrapper, callNode, file, sf) {
  const at = (node) => `${ref} (${file}:${lineOf(sf, node)}): ${wrapper}`;
  if (!callNode || !ts.isCallExpression(callNode)) {
    return fail(`${ref} (${file}): ${wrapper} must be a direct call`);
  }
  const arg = callNode.arguments[0] ? unwrapExpr(callNode.arguments[0]) : null;
  if (!arg || !ts.isObjectLiteralExpression(arg)) {
    return fail(`${at(callNode)} must use object syntax { args, handler }`);
  }
  const prop = (k, ks) =>
    arg.properties.findLast(
      (p) =>
        !ts.isSpreadAssignment(p) && keyName(p.name) === k && anyKind(p, ks),
    );
  const hasArgs = Boolean(prop("args", ARG_NODES));
  const handlerProp = prop("handler", HANDLER_NODES);
  if (!hasArgs) fail(`${at(arg)} must declare an explicit args validator`);
  if (!handlerProp) return fail(`${at(arg)} must declare a handler`);
  const handler = handlerProp.initializer ?? handlerProp;
  const resolvedHandler = resolveHandlerNode(handler, sf);
  if (resolvedHandler === null) {
    return fail(
      `${at(handler)} handler must be an inline function or a locally declared reference`,
    );
  }
  visitAst(resolvedHandler, (node) => {
    if (!ts.isCallExpression(node)) return;
    const call = callTargetName(node.expression);
    if (call === null) return;
    const canonical = call.replace(/^(?:globalThis|window)\./, "");
    const banned =
      canonical === "Math.random" ||
      (wrapper === "publicQuery" && canonical === "Date.now");
    if (banned) fail(`${at(node)} handler must not call ${canonical}()`);
  });
}

function collectBindings(sf, b) {
  for (const stmt of sf.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteralLike(stmt.moduleSpecifier)
    ) {
      const clause = stmt.importClause;
      if (clause?.isTypeOnly) continue;
      if (clause?.name) b.set(clause.name.text, SAFE_CLASS);
      const named = clause?.namedBindings;
      if (named && ts.isNamedImports(named)) {
        for (const el of named.elements) {
          if (el.isTypeOnly) continue;
          const imported = (el.propertyName ?? el.name).text;
          b.set(el.name.text, wrapperClass(imported) ?? SAFE_CLASS);
        }
      } else if (named && ts.isNamespaceImport(named)) {
        b.set(named.name.text, SAFE_CLASS);
      }
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        const cls = decl.initializer
          ? classifyExpr(decl.initializer, b)
          : SAFE_CLASS;
        if (ts.isIdentifier(decl.name)) b.set(decl.name.text, cls);
        else if (ts.isObjectBindingPattern(decl.name)) {
          for (const el of decl.name.elements) {
            if (!ts.isIdentifier(el.name)) continue;
            const member = keyName(el.propertyName) ?? el.name.text;
            const value = isComponentName(member)
              ? { kind: "component-fn", name: member }
              : cls.kind === "component"
                ? { kind: "component", component: cls.component, member }
                : SAFE_CLASS;
            b.set(el.name.text, value);
          }
        }
      }
    } else if (anyKind(stmt, DECLS) && stmt.name) {
      b.set(stmt.name.text, SAFE_CLASS);
    } else if (ts.isExpressionStatement(stmt)) {
      const expr = unwrapExpr(stmt.expression);
      if (
        ts.isBinaryExpression(expr) &&
        expr.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(expr.left)
      ) {
        b.set(expr.left.text, classifyExpr(expr.right, b));
      }
    }
  }
}

function collectExports(sf, b, direct, reexports) {
  const setLocal = (name) => direct.set(name, b.get(name) ?? SAFE_CLASS);
  const record = (star, namespace, exportedName, importedName, spec, line) =>
    reexports.push({ star, namespace, exportedName, importedName, spec, line });
  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt) && hasExportModifier(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) setLocal(decl.name.text);
        else if (ts.isObjectBindingPattern(decl.name)) {
          for (const el of decl.name.elements) {
            if (ts.isIdentifier(el.name)) setLocal(el.name.text);
          }
        }
      }
    } else if (anyKind(stmt, DECLS) && hasExportModifier(stmt) && stmt.name) {
      direct.set(stmt.name.text, SAFE_CLASS);
    } else if (ts.isExportAssignment(stmt)) {
      direct.set("default", classifyExpr(stmt.expression, b));
    } else if (ts.isExportDeclaration(stmt)) {
      if (stmt.isTypeOnly) continue;
      const clause = stmt.exportClause;
      const spec =
        stmt.moduleSpecifier && ts.isStringLiteralLike(stmt.moduleSpecifier)
          ? stmt.moduleSpecifier.text
          : null;
      const line = lineOf(sf, stmt);
      if (spec === null) {
        if (clause && ts.isNamedExports(clause)) {
          for (const el of clause.elements) {
            if (el.isTypeOnly) continue;
            const local = (el.propertyName ?? el.name).text;
            direct.set(el.name.text, b.get(local) ?? SAFE_CLASS);
          }
        } else if (clause && ts.isNamespaceExport(clause)) {
          direct.set(clause.name.text, SAFE_CLASS);
        }
      } else if (clause === undefined)
        record(true, false, null, null, spec, line);
      else if (ts.isNamespaceExport(clause))
        record(false, true, clause.name.text, null, spec, line);
      else if (ts.isNamedExports(clause)) {
        for (const el of clause.elements) {
          if (!el.isTypeOnly) {
            const imported = (el.propertyName ?? el.name).text;
            record(false, false, el.name.text, imported, spec, line);
          }
        }
      }
    }
  }
}

function scanConvexSourceExports(convexDir = path.join(ROOT, "convex")) {
  const modules = new Map();
  for (const file of walkFiles(convexDir, (f) => /\.tsx?$/.test(f))) {
    const rel = path.relative(convexDir, file).split(path.sep).join("/");
    if (IGNORED_CONVEX_FILES.has(rel)) continue;
    const key = rel.replace(/\.tsx?$/, "");
    const sf = parseFile(file);
    const b = new Map();
    const directExports = new Map();
    const reexports = [];
    collectBindings(sf, b);
    collectExports(sf, b, directExports, reexports);
    const name = key.replaceAll("/", ".");
    modules.set(key, {
      rel,
      name,
      file: `convex/${rel}`,
      sf,
      directExports,
      reexports,
    });
  }
  const resolveModule = (fromKey, specifier) => {
    if (!specifier.startsWith(".")) return null;
    const base = path.posix
      .normalize(path.posix.join(path.posix.dirname(fromKey), specifier))
      .replace(/\.(?:[cm]?[jt]sx?)$/, "");
    if (base.startsWith("../") || base === ".." || base.startsWith("/"))
      return null;
    if (modules.has(base)) return base;
    return modules.has(`${base}/index`) ? `${base}/index` : null;
  };
  const cache = new Map();
  const resolving = new Set();
  const resolveExports = (moduleKey) => {
    if (cache.has(moduleKey)) return cache.get(moduleKey);
    const info = modules.get(moduleKey);
    if (!info) return new Map();
    if (resolving.has(moduleKey)) {
      fail(`circular re-export involving ${info.file}`);
      return new Map();
    }
    resolving.add(moduleKey);
    try {
      const result = new Map(info.directExports);
      for (const pending of info.reexports) {
        const targetKey = resolveModule(moduleKey, pending.spec);
        if (!targetKey) {
          fail(`unverified re-export in ${info.file}:${pending.line}`);
          continue;
        }
        const target = resolveExports(targetKey);
        if (pending.star) {
          for (const [name, cls] of target)
            if (name !== "default" && !result.has(name)) result.set(name, cls);
        } else if (pending.namespace) {
          const endpoint = [...target.values()].find((c) =>
            ENDPOINT_KINDS.has(c.kind),
          );
          result.set(pending.exportedName, endpoint ?? SAFE_CLASS);
        } else {
          const cls = target.get(pending.importedName);
          if (!cls) {
            fail(`unverified re-export in ${info.file}:${pending.line}`);
            continue;
          }
          result.set(pending.exportedName, cls);
        }
      }
      cache.set(moduleKey, result);
      return result;
    } finally {
      resolving.delete(moduleKey);
    }
  };
  const endpoints = [];
  for (const [moduleKey, info] of modules) {
    for (const [exportName, cls] of resolveExports(moduleKey)) {
      const where = `${info.file}:${exportName}`;
      if (cls.kind === "client") {
        const ref = `api.${info.name}.${exportName}`;
        const { wrapper, callNode } = cls;
        validateClientEndpointCall(ref, wrapper, callNode, info.file, info.sf);
        endpoints.push({
          ref,
          module: info.name,
          file: info.file,
          exportName,
          wrapper,
        });
      } else if (cls.kind === "raw")
        fail(`raw wrapper export ${where} = ${cls.callee}(...)`);
      else if (["raw-fn", "client-fn", "component-fn"].includes(cls.kind))
        fail(`raw wrapper function export ${where} = ${cls.name}`);
      else if (cls.kind === "unverified")
        fail(`unverified wrapper export ${where}`);
      else if (cls.kind === "component") {
        const allowed = ALLOWED_RAW_TRIGGERS.get(info.rel);
        const ok =
          cls.component === "triggersApi" &&
          cls.member !== undefined &&
          allowed?.has(exportName) === true &&
          allowed.has(cls.member);
        if (!ok)
          fail(
            `raw ${cls.component} export ${where}${cls.member === undefined ? "" : ` (${cls.member})`}`,
          );
      }
    }
  }
  endpoints.sort((a, b) => compareCodePoints(a.ref, b.ref));
  return endpoints;
}

// --- 3. Parse runtime matrix refs & test/src/shared code references ---

function collectRuntimeMatrixRefs() {
  const matrixPath = path.join(ROOT, "test/authMatrix.test.ts");
  if (!existsSync(matrixPath)) {
    fail("test/authMatrix.test.ts does not exist");
    return new Set();
  }
  const sf = parseFile(matrixPath);
  let initializer = null;
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (
        ts.isIdentifier(decl.name) &&
        decl.name.text === "MATRIX_ENDPOINTS" &&
        decl.initializer
      )
        initializer = decl.initializer;
    }
  }
  if (!initializer) {
    fail("MATRIX_ENDPOINTS not found in test/authMatrix.test.ts");
    return new Set();
  }
  const refs = new Set();
  visitAst(unwrapExpr(initializer), (node) => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "ref" &&
      ts.isStringLiteralLike(node.initializer) &&
      node.initializer.text.startsWith("api.")
    )
      refs.add(node.initializer.text);
  });
  return refs;
}

function collectReferencedApiRefs() {
  const files = [
    ...walkFiles(path.join(ROOT, "test"), (f) => f.endsWith(".test.ts")),
    ...walkFiles(path.join(ROOT, "src"), (f) => /\.tsx?$/.test(f)),
    ...walkFiles(path.join(ROOT, "shared"), (f) => /\.tsx?$/.test(f)),
  ];
  const refs = new Set();
  for (const file of files) {
    const sf = parseFile(file);
    visitAst(sf, (node) => {
      const parent = node.parent;
      if (
        !ts.isPropertyAccessExpression(node) ||
        (ts.isPropertyAccessExpression(parent) && parent.expression === node)
      )
        return;
      const parts = [];
      let cur = node;
      while (ts.isPropertyAccessExpression(cur)) {
        parts.push(cur.name.text);
        cur = cur.expression;
      }
      if (ts.isIdentifier(cur) && cur.text === "api" && parts.length >= 2) {
        refs.add(["api", ...parts.reverse()].join("."));
      }
    });
  }
  return refs;
}

// --- 4. Verify contract & 1:1 parity across all 4 sources ---

function verifyAll() {
  const typedEndpoints = deriveTypedPublicInventory();
  const sourceEndpoints = scanConvexSourceExports();
  const runtimeRefs = collectRuntimeMatrixRefs();
  const referencedRefs = collectReferencedApiRefs();
  const typedRefs = typedEndpoints.map((e) => e.ref);
  const typedSet = new Set(typedRefs);
  const sourceByRef = new Map(sourceEndpoints.map((e) => [e.ref, e]));
  const contractEntries = Object.values(AUTH_MATRIX_CONTRACT);
  const contractRefs = Object.keys(AUTH_MATRIX_CONTRACT);
  const contractSet = new Set(contractRefs);
  const allowlist = [...PUBLIC_ENDPOINT_ALLOWLIST];
  const allowlistSet = new Set(allowlist);
  const tierSet = new Set(AUTH_TIERS);

  if (typedRefs.length <= 100) fail(`expected >100, got ${typedRefs.length}`);
  if (typedSet.has("api.auth.getAuthUser")) fail("raw getAuthUser forbidden");
  if (!typedSet.has("api.auth.getCurrentUser")) fail("getCurrentUser missing");
  failIf(!sorted(contractRefs), "AUTH_MATRIX_CONTRACT keys unsorted");
  failIf(!sorted(allowlist), "PUBLIC_ENDPOINT_ALLOWLIST unsorted");
  for (const ref of typedRefs) {
    if (!sourceByRef.has(ref)) fail(`in api.d.ts, missing source: ${ref}`);
    if (!contractSet.has(ref)) fail(`missing from authMatrixContract: ${ref}`);
  }
  for (const ep of sourceEndpoints)
    if (!typedSet.has(ep.ref)) fail(`source-only endpoint: ${ep.ref}`);
  for (const ref of contractRefs)
    if (!typedSet.has(ref)) fail(`stale contract entry: ${ref}`);

  const coverage = new Map();
  for (const entry of contractEntries) {
    const { ref, module, exportName, wrapper, tier } = entry;
    const expected = `api.${module}.${exportName}`;
    const isPublic = wrapper === "publicQuery";
    const src = sourceByRef.get(ref);
    const inMatrix = runtimeRefs.has(ref);
    const problems = [
      ref !== expected && `ref mismatch (expected ${expected})`,
      !tierSet.has(tier) && `invalid tier "${tier}"`,
      !entry.note?.trim() && "missing rationale note",
      src && src.wrapper !== wrapper && `wrapper mismatch (${wrapper})`,
      src && src.file !== entry.file && `file mismatch (${entry.file})`,
      (tier === "public") !== isPublic && `tier ${tier} mismatches ${wrapper}`,
      isPublic && !allowlistSet.has(ref) && "publicQuery not allowlisted",
      !isPublic && allowlistSet.has(ref) && "non-public in allowlist",
      isPublic && !entry.runtimeCovered && "public needs runtimeCovered=true",
      tier !== "staff" && !entry.platformAdminAllowed && "admin needed",
      entry.runtimeCovered !== inMatrix && "runtimeCovered mismatch",
      !referencedRefs.has(ref) && "no code reference in test/src/shared",
    ];
    for (const problem of problems) if (problem) fail(`${ref}: ${problem}`);
    const prev = coverage.get(module) ?? 0;
    coverage.set(module, prev + Number(entry.runtimeCovered));
  }
  for (const r of allowlist) if (!contractSet.has(r)) fail(`bad ref ${r}`);
  for (const [m, n] of coverage) if (n === 0) fail(`uncovered ${m}`);
  if (errors.length > 0) {
    console.error(
      `verify-endpoints: FAILED (${errors.length} issue${errors.length === 1 ? "" : "s"}):`,
    );
    for (const err of errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  console.log(
    `verify-endpoints: OK (${typedRefs.length} public endpoints verified; ${runtimeRefs.size} in runtime authMatrix)`,
  );
}

export function verifyConvexSourceFixture(convexDir) {
  errors.length = 0;
  const endpoints = scanConvexSourceExports(convexDir);
  return { errors: [...errors], endpoints };
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  verifyAll();
}
