#!/usr/bin/env node
// Standalone fast CLI gate verifying 1:1 parity across:
//   1. Generated Convex public API (convex/_generated/api.d.ts via TS TypeChecker)
//   2. Source-level client wrapper exports (convex/**/*.ts via TS AST)
//   3. Curated authorization contract (test/authMatrixContract.ts)
//   4. Runtime auth-matrix coverage (test/authMatrix.test.ts) & code references
//
// Run via: `node scripts/verify-endpoints.mjs` (or `bun run verify:endpoints`).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const CLIENT_WRAPPERS = new Set([
  "authzQuery",
  "authzMutation",
  "authzAction",
  "publicQuery",
]);
const RAW_WRAPPERS = new Set(["query", "mutation", "action"]);
const ALLOWED_RAW_TRIGGERS = new Map([
  ["auth.ts", new Set(["onCreate", "onDelete", "onUpdate"])],
]);
const IGNORED_CONVEX_DIRS = new Set(["_generated", "betterAuth"]);
const IGNORED_CONVEX_FILES = new Set(["lib/authz.ts"]);

const errors = [];

function fail(message) {
  errors.push(message);
}

const EMPTY_CONTRACT_MODULE = Object.freeze({
  AUTH_MATRIX_CONTRACT: {},
  AUTH_TIERS: [],
  PUBLIC_ENDPOINT_ALLOWLIST: [],
  compareCodePoints: (a, b) => (a < b ? -1 : a > b ? 1 : 0),
});

// Load test/authMatrixContract.ts without relying on Node's experimental
// TypeScript loader (Node 22.6+ only / version-gated). Transpiling to
// CommonJS and evaluating the dependency-free module in-process works
// identically on Node 18/20/22/24 and Bun.
function loadAuthMatrixContract() {
  const contractPath = path.join(REPO_ROOT, "test/authMatrixContract.ts");
  if (!existsSync(contractPath)) {
    fail("test/authMatrixContract.ts does not exist");
    return EMPTY_CONTRACT_MODULE;
  }
  const sourceText = readFileSync(contractPath, "utf8");
  const transpiled = ts.transpileModule(sourceText, {
    fileName: contractPath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  });
  const exportsObject = {};
  const moduleObject = { exports: exportsObject };
  try {
    const evaluate = new Function(
      "exports",
      "module",
      "require",
      transpiled.outputText,
    );
    evaluate(exportsObject, moduleObject, () => {
      throw new Error("test/authMatrixContract.ts must remain dependency-free");
    });
  } catch (error) {
    fail(
      `failed to evaluate test/authMatrixContract.ts: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const mod = moduleObject.exports;
  if (
    !mod ||
    typeof mod !== "object" ||
    !mod.AUTH_MATRIX_CONTRACT ||
    !mod.AUTH_TIERS ||
    !mod.PUBLIC_ENDPOINT_ALLOWLIST ||
    typeof mod.compareCodePoints !== "function"
  ) {
    fail("failed to load expected exports from test/authMatrixContract.ts");
    return EMPTY_CONTRACT_MODULE;
  }
  return mod;
}

const {
  AUTH_MATRIX_CONTRACT,
  AUTH_TIERS,
  compareCodePoints,
  PUBLIC_ENDPOINT_ALLOWLIST,
} = loadAuthMatrixContract();

function walkFiles(dir, predicate) {
  if (!existsSync(dir)) return [];
  const results = [];
  const visit = (current) => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      compareCodePoints(a.name, b.name),
    );
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (
          current === path.join(REPO_ROOT, "convex") &&
          IGNORED_CONVEX_DIRS.has(entry.name)
        ) {
          continue;
        }
        if (entry.name === "node_modules" || entry.name === "_generated") {
          continue;
        }
        visit(full);
      } else if (entry.isFile() && predicate(full)) {
        results.push(full);
      }
    }
  };
  visit(dir);
  return results;
}

// --- 1. Walk convex/_generated/api.d.ts via TS TypeChecker ---

function deriveTypedPublicInventory() {
  const apiDtsPath = path.join(REPO_ROOT, "convex/_generated/api.d.ts");
  if (!existsSync(apiDtsPath)) {
    fail("convex/_generated/api.d.ts does not exist");
    return [];
  }
  const configPath = ts.findConfigFile(
    REPO_ROOT,
    ts.sys.fileExists,
    "tsconfig.json",
  );
  if (!configPath) {
    fail("tsconfig.json not found");
    return [];
  }
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  if (configFile.error) {
    fail(`tsconfig.json parse error: ${configFile.error.messageText}`);
    return [];
  }
  const parsed = ts.parseJsonConfigFileContent(
    configFile.config,
    ts.sys,
    REPO_ROOT,
  );
  const program = ts.createProgram([apiDtsPath], {
    ...parsed.options,
    noEmit: true,
    incremental: false,
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  const sourceFile = program.getSourceFile(apiDtsPath);
  if (!sourceFile) {
    fail("convex/_generated/api.d.ts missing from TS program");
    return [];
  }

  let apiDecl;
  const findApi = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "api"
    ) {
      apiDecl = node;
    }
    ts.forEachChild(node, findApi);
  };
  findApi(sourceFile);
  if (!apiDecl) {
    fail("exported `api` constant not found in convex/_generated/api.d.ts");
    return [];
  }

  const classify = (type) => {
    const aliasName = type.aliasSymbol?.getName();
    if (
      aliasName === "FunctionReference" ||
      aliasName === "FunctionReference_future"
    ) {
      const [kindArg, visArg] = type.aliasTypeArguments ?? [];
      if (kindArg && visArg) {
        const kind =
          typeof kindArg.value === "string"
            ? kindArg.value
            : checker.typeToString(kindArg);
        const visibility =
          typeof visArg.value === "string"
            ? visArg.value
            : checker.typeToString(visArg);
        return { kind, visibility };
      }
    }
    const rendered = checker.typeToString(type);
    const match =
      /^FunctionReference(?:_future)?<"(query|mutation|action)",\s*"(public|internal)"/.exec(
        rendered,
      );
    if (match?.[1] && match[2]) {
      return { kind: match[1], visibility: match[2] };
    }
    return null;
  };

  const endpoints = [];
  const walk = (type, prefix, depth) => {
    if (depth > 8) {
      fail(`api.${prefix}: exceeded max module depth`);
      return;
    }
    for (const prop of checker.getPropertiesOfType(type)) {
      const name = prop.getName();
      if (name.startsWith("__")) continue;
      const propType = checker.getTypeOfSymbolAtLocation(prop, apiDecl);
      const ref = prefix === "" ? `api.${name}` : `api.${prefix}.${name}`;
      const info = classify(propType);
      if (info) {
        if (info.visibility === "public") {
          endpoints.push({ ref, kind: info.kind });
        } else {
          fail(`public api exposes non-public ref: ${ref}`);
        }
        continue;
      }
      if (checker.typeToString(propType).startsWith("{")) {
        walk(propType, prefix === "" ? name : `${prefix}.${name}`, depth + 1);
      } else {
        fail(`unclassified property on generated api: ${ref}`);
      }
    }
  };
  walk(checker.getTypeAtLocation(apiDecl), "", 0);
  endpoints.sort((a, b) => compareCodePoints(a.ref, b.ref));
  return endpoints;
}

// --- 2. AST scan convex/**/*.ts for wrapper exports & forbidden raw exports ---

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function hasExportModifier(node) {
  return (
    ts.canHaveModifiers(node) &&
    (ts
      .getModifiers(node)
      ?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ??
      false)
  );
}

function unwrapExpr(rawExpr) {
  let expr = rawExpr;
  while (
    ts.isParenthesizedExpression(expr) ||
    ts.isAsExpression(expr) ||
    ts.isSatisfiesExpression(expr) ||
    ts.isNonNullExpression(expr) ||
    ts.isTypeAssertionExpression(expr)
  ) {
    expr = expr.expression;
  }
  return expr;
}

function propertyNameOfExpr(rawExpr) {
  const expr = unwrapExpr(rawExpr);
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  if (
    ts.isElementAccessExpression(expr) &&
    expr.argumentExpression !== undefined &&
    ts.isStringLiteralLike(expr.argumentExpression)
  ) {
    return expr.argumentExpression.text;
  }
  return null;
}

function bindingKeyName(nameNode) {
  if (!nameNode) return null;
  if (
    ts.isIdentifier(nameNode) ||
    ts.isStringLiteralLike(nameNode) ||
    ts.isNumericLiteral(nameNode)
  ) {
    return nameNode.text;
  }
  return null;
}

function callCalleeName(expr) {
  const call = unwrapExpr(expr);
  if (!ts.isCallExpression(call)) return null;
  const callee = unwrapExpr(call.expression);
  if (ts.isIdentifier(callee)) return callee.text;
  return propertyNameOfExpr(callee);
}

const SAFE_CLASS = { kind: "safe" };
const UNVERIFIED_CLASS = { kind: "unverified" };
const MAX_EXPR_DEPTH = 12;

function wrapperClassForName(name) {
  if (RAW_WRAPPERS.has(name)) return { kind: "raw-fn", name };
  if (CLIENT_WRAPPERS.has(name)) return { kind: "client-fn", name };
  if (name === "clientApi" || name === "triggersApi") {
    return { kind: "component-fn", name };
  }
  return null;
}

function classifyExpr(rawExpr, bindings, depth = 0) {
  if (depth > MAX_EXPR_DEPTH) {
    fail(
      `expression nesting exceeded max depth (${MAX_EXPR_DEPTH}) while classifying wrapper usage`,
    );
    return UNVERIFIED_CLASS;
  }
  const expr = unwrapExpr(rawExpr);
  if (ts.isIdentifier(expr)) {
    return (
      bindings.get(expr.text) ?? wrapperClassForName(expr.text) ?? SAFE_CLASS
    );
  }
  if (
    ts.isPropertyAccessExpression(expr) ||
    ts.isElementAccessExpression(expr)
  ) {
    const prop = propertyNameOfExpr(expr);
    if (prop === null) return SAFE_CLASS;
    if (prop === "clientApi" || prop === "triggersApi") {
      return { kind: "component-fn", name: prop };
    }
    const base = classifyExpr(expr.expression, bindings, depth + 1);
    if (base.kind === "component") {
      return { kind: "component", component: base.component, member: prop };
    }
    if (base.kind === "raw-fn" || base.kind === "client-fn") return base;
    if (base.kind === "unverified") return UNVERIFIED_CLASS;
    return SAFE_CLASS;
  }
  if (ts.isCallExpression(expr)) {
    const calleeClass = classifyExpr(expr.expression, bindings, depth + 1);
    if (calleeClass.kind === "raw-fn") {
      return { kind: "raw", callee: calleeClass.name };
    }
    if (calleeClass.kind === "client-fn") {
      return { kind: "client", wrapper: calleeClass.name, callNode: expr };
    }
    if (calleeClass.kind === "component-fn") {
      return { kind: "component", component: calleeClass.name };
    }
    if (calleeClass.kind === "component") return calleeClass;
    if (calleeClass.kind === "unverified") return UNVERIFIED_CLASS;
    const name = callCalleeName(expr);
    if (name !== null) {
      if (CLIENT_WRAPPERS.has(name)) {
        return { kind: "client", wrapper: name, callNode: expr };
      }
      if (RAW_WRAPPERS.has(name)) return { kind: "raw", callee: name };
    }
    return SAFE_CLASS;
  }
  return SAFE_CLASS;
}

function validateClientEndpointCall(ref, wrapper, callNode, file, sf) {
  if (!callNode || !ts.isCallExpression(callNode)) {
    fail(
      `${ref} (${file}): ${wrapper} export must be a direct call expression`,
    );
    return;
  }
  const firstArg = callNode.arguments[0]
    ? unwrapExpr(callNode.arguments[0])
    : null;
  if (!firstArg || !ts.isObjectLiteralExpression(firstArg)) {
    fail(
      `${ref} (${file}:${lineOf(sf, callNode)}): ${wrapper} must use object syntax { args, handler }`,
    );
    return;
  }
  let hasArgs = false;
  let handlerNode = null;
  for (const prop of firstArg.properties) {
    if (
      (ts.isPropertyAssignment(prop) ||
        ts.isShorthandPropertyAssignment(prop)) &&
      prop.name &&
      bindingKeyName(prop.name) === "args"
    ) {
      hasArgs = true;
    }
    if (
      (ts.isPropertyAssignment(prop) || ts.isMethodDeclaration(prop)) &&
      prop.name &&
      bindingKeyName(prop.name) === "handler"
    ) {
      handlerNode = ts.isPropertyAssignment(prop) ? prop.initializer : prop;
    }
  }
  if (!hasArgs) {
    fail(
      `${ref} (${file}:${lineOf(sf, firstArg)}): ${wrapper} must declare an explicit args validator (use args: {} when taking no arguments)`,
    );
  }
  if (!handlerNode) {
    fail(
      `${ref} (${file}:${lineOf(sf, firstArg)}): ${wrapper} must declare a handler`,
    );
    return;
  }
  if (wrapper === "authzQuery" || wrapper === "publicQuery") {
    const checkNondeterminism = (node) => {
      if (ts.isCallExpression(node)) {
        const callee = unwrapExpr(node.expression);
        if (ts.isPropertyAccessExpression(callee)) {
          const obj = unwrapExpr(callee.expression);
          if (
            ts.isIdentifier(obj) &&
            obj.text === "Math" &&
            callee.name.text === "random"
          ) {
            fail(
              `${ref} (${file}:${lineOf(sf, node)}): ${wrapper} handler must not call Math.random()`,
            );
          }
          if (
            wrapper === "publicQuery" &&
            ts.isIdentifier(obj) &&
            obj.text === "Date" &&
            callee.name.text === "now"
          ) {
            fail(
              `${ref} (${file}:${lineOf(sf, node)}): publicQuery handler must not call Date.now()`,
            );
          }
        }
      }
      ts.forEachChild(node, checkNondeterminism);
    };
    checkNondeterminism(handlerNode);
  }
}

function scanConvexSourceExports() {
  const convexDir = path.join(REPO_ROOT, "convex");
  const files = walkFiles(
    convexDir,
    (full) => full.endsWith(".ts") || full.endsWith(".tsx"),
  );
  const clientEndpoints = [];
  const modules = new Map();

  for (const absPath of files) {
    const relFromConvex = path
      .relative(convexDir, absPath)
      .split(path.sep)
      .join("/");
    if (IGNORED_CONVEX_FILES.has(relFromConvex)) continue;

    const moduleName = relFromConvex
      .replace(/\.tsx?$/, "")
      .replaceAll("/", ".");
    const moduleKey = relFromConvex.replace(/\.tsx?$/, "");
    const sourceText = readFileSync(absPath, "utf8");
    const sf = ts.createSourceFile(
      absPath,
      sourceText,
      ts.ScriptTarget.Latest,
      true,
      absPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const localBindings = new Map();
    const directExports = new Map();
    const reexports = [];

    // Pass 1: collect top-level local bindings (imports, declarations,
    // destructures, assignments) so all export forms can be resolved.
    for (const stmt of sf.statements) {
      if (
        ts.isImportDeclaration(stmt) &&
        ts.isStringLiteralLike(stmt.moduleSpecifier)
      ) {
        const clause = stmt.importClause;
        if (clause?.isTypeOnly) continue;
        if (clause?.name) {
          localBindings.set(clause.name.text, SAFE_CLASS);
        }
        const bindings = clause?.namedBindings;
        if (bindings !== undefined && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            if (el.isTypeOnly) continue;
            const importedName = (el.propertyName ?? el.name).text;
            const localName = el.name.text;
            if (RAW_WRAPPERS.has(importedName)) {
              localBindings.set(localName, {
                kind: "raw-fn",
                name: importedName,
              });
            } else if (CLIENT_WRAPPERS.has(importedName)) {
              localBindings.set(localName, {
                kind: "client-fn",
                name: importedName,
              });
            } else if (
              importedName === "clientApi" ||
              importedName === "triggersApi"
            ) {
              localBindings.set(localName, {
                kind: "component-fn",
                name: importedName,
              });
            } else {
              localBindings.set(localName, SAFE_CLASS);
            }
          }
        } else if (bindings !== undefined && ts.isNamespaceImport(bindings)) {
          localBindings.set(bindings.name.text, SAFE_CLASS);
        }
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          const cls = decl.initializer
            ? classifyExpr(decl.initializer, localBindings)
            : SAFE_CLASS;
          if (ts.isIdentifier(decl.name)) {
            localBindings.set(decl.name.text, cls);
          } else if (ts.isObjectBindingPattern(decl.name)) {
            if (cls.kind === "component") {
              for (const el of decl.name.elements) {
                if (!ts.isIdentifier(el.name)) continue;
                const member = bindingKeyName(el.propertyName) ?? el.name.text;
                localBindings.set(el.name.text, {
                  kind: "component",
                  component: cls.component,
                  member,
                });
              }
            } else {
              for (const el of decl.name.elements) {
                if (ts.isIdentifier(el.name)) {
                  localBindings.set(el.name.text, SAFE_CLASS);
                }
              }
            }
          }
        }
      } else if (
        (ts.isFunctionDeclaration(stmt) ||
          ts.isClassDeclaration(stmt) ||
          ts.isInterfaceDeclaration(stmt) ||
          ts.isTypeAliasDeclaration(stmt) ||
          ts.isEnumDeclaration(stmt)) &&
        stmt.name
      ) {
        localBindings.set(stmt.name.text, SAFE_CLASS);
      } else if (ts.isExpressionStatement(stmt)) {
        const expr = unwrapExpr(stmt.expression);
        if (
          ts.isBinaryExpression(expr) &&
          expr.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          ts.isIdentifier(expr.left)
        ) {
          localBindings.set(
            expr.left.text,
            classifyExpr(expr.right, localBindings),
          );
        }
      }
    }

    // Pass 2: enumerate every exported name.
    for (const stmt of sf.statements) {
      if (ts.isVariableStatement(stmt) && hasExportModifier(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) {
            directExports.set(
              decl.name.text,
              localBindings.get(decl.name.text) ?? SAFE_CLASS,
            );
          } else if (ts.isObjectBindingPattern(decl.name)) {
            for (const el of decl.name.elements) {
              if (!ts.isIdentifier(el.name)) continue;
              directExports.set(
                el.name.text,
                localBindings.get(el.name.text) ?? SAFE_CLASS,
              );
            }
          }
        }
      } else if (
        (ts.isFunctionDeclaration(stmt) ||
          ts.isClassDeclaration(stmt) ||
          ts.isInterfaceDeclaration(stmt) ||
          ts.isTypeAliasDeclaration(stmt) ||
          ts.isEnumDeclaration(stmt)) &&
        hasExportModifier(stmt) &&
        stmt.name
      ) {
        directExports.set(stmt.name.text, SAFE_CLASS);
      } else if (ts.isExportAssignment(stmt)) {
        directExports.set(
          "default",
          classifyExpr(stmt.expression, localBindings),
        );
      } else if (ts.isExportDeclaration(stmt)) {
        if (stmt.isTypeOnly) continue;
        const clause = stmt.exportClause;
        const moduleSpecifier =
          stmt.moduleSpecifier !== undefined &&
          ts.isStringLiteralLike(stmt.moduleSpecifier)
            ? stmt.moduleSpecifier.text
            : null;
        if (moduleSpecifier === null) {
          if (clause !== undefined && ts.isNamedExports(clause)) {
            for (const el of clause.elements) {
              if (el.isTypeOnly) continue;
              const localName = (el.propertyName ?? el.name).text;
              directExports.set(
                el.name.text,
                localBindings.get(localName) ?? SAFE_CLASS,
              );
            }
          } else if (clause !== undefined && ts.isNamespaceExport(clause)) {
            directExports.set(clause.name.text, SAFE_CLASS);
          }
        } else if (clause === undefined) {
          reexports.push({
            star: true,
            namespace: false,
            exportedName: null,
            importedName: null,
            moduleSpecifier,
            line: lineOf(sf, stmt),
          });
        } else if (ts.isNamespaceExport(clause)) {
          reexports.push({
            star: false,
            namespace: true,
            exportedName: clause.name.text,
            importedName: null,
            moduleSpecifier,
            line: lineOf(sf, stmt),
          });
        } else if (ts.isNamedExports(clause)) {
          for (const el of clause.elements) {
            if (el.isTypeOnly) continue;
            reexports.push({
              star: false,
              namespace: false,
              exportedName: el.name.text,
              importedName: (el.propertyName ?? el.name).text,
              moduleSpecifier,
              line: lineOf(sf, stmt),
            });
          }
        }
      }
    }

    modules.set(moduleKey, {
      relFromConvex,
      moduleName,
      file: `convex/${relFromConvex}`,
      sf,
      directExports,
      reexports,
    });
  }

  const resolveConvexModule = (fromModuleKey, specifier) => {
    if (!specifier.startsWith(".")) return null;
    const base = path.posix
      .normalize(path.posix.join(path.posix.dirname(fromModuleKey), specifier))
      .replace(/\.(?:[cm]?[jt]sx?)$/, "");
    if (base.startsWith("../") || base === ".." || base.startsWith("/")) {
      return null;
    }
    if (modules.has(base)) return base;
    if (modules.has(`${base}/index`)) return `${base}/index`;
    return null;
  };

  const exportCache = new Map();
  const resolving = new Set();
  const resolveModuleExports = (moduleKey) => {
    if (exportCache.has(moduleKey)) return exportCache.get(moduleKey);
    const info = modules.get(moduleKey);
    if (!info) return new Map();
    if (resolving.has(moduleKey)) {
      fail(`circular re-export detected involving ${info.file}`);
      return new Map();
    }
    resolving.add(moduleKey);
    try {
      const result = new Map(info.directExports);
      for (const pending of info.reexports) {
        const targetKey = resolveConvexModule(
          moduleKey,
          pending.moduleSpecifier,
        );
        if (!targetKey) {
          fail(
            `unverified re-export in ${info.file}:${pending.line} from "${pending.moduleSpecifier}"`,
          );
          continue;
        }
        const targetExports = resolveModuleExports(targetKey);
        if (pending.star) {
          for (const [name, cls] of targetExports) {
            if (name === "default" || result.has(name)) continue;
            result.set(name, cls);
          }
        } else if (pending.namespace) {
          const endpointLike = [...targetExports.values()].find(
            (cls) =>
              cls.kind === "raw" ||
              cls.kind === "client" ||
              cls.kind === "component",
          );
          result.set(pending.exportedName, endpointLike ?? SAFE_CLASS);
        } else {
          const cls = targetExports.get(pending.importedName);
          if (!cls) {
            fail(
              `unverified re-export in ${info.file}:${pending.line}: "${pending.importedName}" not found in "${pending.moduleSpecifier}"`,
            );
            continue;
          }
          result.set(pending.exportedName, cls);
        }
      }
      exportCache.set(moduleKey, result);
      return result;
    } finally {
      resolving.delete(moduleKey);
    }
  };

  for (const [moduleKey, info] of modules) {
    const exportsMap = resolveModuleExports(moduleKey);
    for (const [exportName, cls] of exportsMap) {
      if (cls.kind === "client") {
        const ref = `api.${info.moduleName}.${exportName}`;
        validateClientEndpointCall(
          ref,
          cls.wrapper,
          cls.callNode,
          info.file,
          info.sf,
        );
        clientEndpoints.push({
          ref,
          module: info.moduleName,
          file: info.file,
          exportName,
          wrapper: cls.wrapper,
        });
      } else if (cls.kind === "raw") {
        fail(
          `raw Convex wrapper export in ${info.file}: ${exportName} = ${cls.callee}(...)`,
        );
      } else if (
        cls.kind === "raw-fn" ||
        cls.kind === "client-fn" ||
        cls.kind === "component-fn"
      ) {
        fail(
          `raw wrapper function export in ${info.file}: ${exportName} = ${cls.name}`,
        );
      } else if (cls.kind === "component") {
        const allowed = ALLOWED_RAW_TRIGGERS.get(info.relFromConvex);
        const isAllowed =
          cls.component === "triggersApi" &&
          cls.member !== undefined &&
          allowed?.has(exportName) === true &&
          allowed.has(cls.member);
        if (!isAllowed) {
          const memberSuffix =
            cls.member !== undefined ? ` (${cls.member})` : "";
          fail(
            `raw ${cls.component} export in ${info.file}: ${exportName}${memberSuffix}`,
          );
        }
      } else if (cls.kind === "unverified") {
        fail(
          `could not verify wrapper classification in ${info.file}: ${exportName}`,
        );
      }
    }
  }

  clientEndpoints.sort((a, b) => compareCodePoints(a.ref, b.ref));
  return clientEndpoints;
}

// --- 3. Parse test/authMatrix.test.ts runtime refs & test/src code references ---

function collectRuntimeMatrixRefs() {
  const matrixPath = path.join(REPO_ROOT, "test/authMatrix.test.ts");
  if (!existsSync(matrixPath)) {
    fail("test/authMatrix.test.ts does not exist");
    return new Set();
  }
  const sf = ts.createSourceFile(
    matrixPath,
    readFileSync(matrixPath, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  let matrixInitializer = null;
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (
        ts.isIdentifier(decl.name) &&
        decl.name.text === "MATRIX_ENDPOINTS" &&
        decl.initializer !== undefined
      ) {
        matrixInitializer = decl.initializer;
      }
    }
  }
  if (matrixInitializer === null) {
    fail("MATRIX_ENDPOINTS declaration not found in test/authMatrix.test.ts");
    return new Set();
  }
  const refs = new Set();
  const visit = (node) => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "ref" &&
      ts.isStringLiteralLike(node.initializer) &&
      node.initializer.text.startsWith("api.")
    ) {
      refs.add(node.initializer.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(unwrapExpr(matrixInitializer));
  return refs;
}

function collectReferencedApiRefs() {
  const files = [
    ...walkFiles(path.join(REPO_ROOT, "test"), (f) => f.endsWith(".test.ts")),
    ...walkFiles(
      path.join(REPO_ROOT, "src"),
      (f) => f.endsWith(".ts") || f.endsWith(".tsx"),
    ),
    ...walkFiles(
      path.join(REPO_ROOT, "shared"),
      (f) => f.endsWith(".ts") || f.endsWith(".tsx"),
    ),
  ];
  const refs = new Set();

  for (const file of files) {
    const sf = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const visit = (node) => {
      if (ts.isPropertyAccessExpression(node)) {
        // Walk outermost property-access chain rooted at identifier `api`.
        const isOutermost = !(
          ts.isPropertyAccessExpression(node.parent) &&
          node.parent.expression === node
        );
        if (isOutermost) {
          const parts = [];
          let cur = node;
          while (ts.isPropertyAccessExpression(cur)) {
            parts.push(cur.name.text);
            cur = cur.expression;
          }
          if (ts.isIdentifier(cur) && cur.text === "api" && parts.length >= 2) {
            parts.push("api");
            refs.add(parts.reverse().join("."));
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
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

  if (typedRefs.length <= 100) {
    fail(`expected >100 typed public endpoints, got ${typedRefs.length}`);
  }
  if (typedSet.has("api.auth.getAuthUser")) {
    fail("raw Better Auth api.auth.getAuthUser must not be a public endpoint");
  }
  if (!typedSet.has("api.auth.getCurrentUser")) {
    fail("expected api.auth.getCurrentUser in typed public endpoints");
  }

  // Parity: api.d.ts <-> source AST wrapper scan
  for (const ref of typedRefs) {
    if (!sourceByRef.has(ref)) {
      fail(
        `in api.d.ts but missing authz/public wrapper export in source: ${ref}`,
      );
    }
  }
  for (const ep of sourceEndpoints) {
    if (!typedSet.has(ep.ref)) {
      fail(
        `in source (${ep.file}) but missing from api.d.ts (run convex dev): ${ep.ref}`,
      );
    }
  }

  // Parity: api.d.ts <-> AUTH_MATRIX_CONTRACT
  const sortedContractRefs = [...contractRefs].sort(compareCodePoints);
  if (JSON.stringify(contractRefs) !== JSON.stringify(sortedContractRefs)) {
    fail("AUTH_MATRIX_CONTRACT keys are not sorted by codepoint");
  }
  for (const ref of typedRefs) {
    if (!contractSet.has(ref)) {
      fail(`public endpoint missing from test/authMatrixContract.ts: ${ref}`);
    }
  }
  for (const ref of contractRefs) {
    if (!typedSet.has(ref)) {
      fail(`stale entry in test/authMatrixContract.ts not in api.d.ts: ${ref}`);
    }
  }

  // Validate contract metadata & public allowlist
  const allowlist = [...PUBLIC_ENDPOINT_ALLOWLIST];
  const sortedAllowlist = [...allowlist].sort(compareCodePoints);
  if (JSON.stringify(allowlist) !== JSON.stringify(sortedAllowlist)) {
    fail("PUBLIC_ENDPOINT_ALLOWLIST is not sorted by codepoint");
  }
  const allowlistSet = new Set(allowlist);
  const tierSet = new Set(AUTH_TIERS);
  const moduleCoverage = new Map();

  for (const entry of contractEntries) {
    const expectedRef = `api.${entry.module}.${entry.exportName}`;
    if (entry.ref !== expectedRef) {
      fail(
        `${entry.ref}: ref does not match module/exportName (${expectedRef})`,
      );
    }
    if (!tierSet.has(entry.tier)) {
      fail(`${entry.ref}: invalid tier "${entry.tier}"`);
    }
    if (!entry.note || entry.note.trim().length === 0) {
      fail(`${entry.ref}: missing rationale note`);
    }
    const src = sourceByRef.get(entry.ref);
    if (src) {
      if (src.wrapper !== entry.wrapper) {
        fail(
          `${entry.ref}: wrapper mismatch (contract=${entry.wrapper}, source=${src.wrapper})`,
        );
      }
      if (src.file !== entry.file) {
        fail(
          `${entry.ref}: file mismatch (contract=${entry.file}, source=${src.file})`,
        );
      }
    }
    const isPublic = entry.wrapper === "publicQuery";
    if ((entry.tier === "public") !== isPublic) {
      fail(
        `${entry.ref}: tier "${entry.tier}" mismatches wrapper "${entry.wrapper}"`,
      );
    }
    if (isPublic && !allowlistSet.has(entry.ref)) {
      fail(`${entry.ref}: publicQuery missing from PUBLIC_ENDPOINT_ALLOWLIST`);
    }
    if (!isPublic && allowlistSet.has(entry.ref)) {
      fail(
        `${entry.ref}: non-public endpoint listed in PUBLIC_ENDPOINT_ALLOWLIST`,
      );
    }
    if (isPublic && !entry.runtimeCovered) {
      fail(`${entry.ref}: public endpoint must have runtimeCovered=true`);
    }
    if (entry.tier !== "staff" && !entry.platformAdminAllowed) {
      fail(`${entry.ref}: non-staff tier must have platformAdminAllowed=true`);
    }

    const inRuntimeMatrix = runtimeRefs.has(entry.ref);
    if (entry.runtimeCovered !== inRuntimeMatrix) {
      fail(
        `${entry.ref}: runtimeCovered=${entry.runtimeCovered} does not match test/authMatrix.test.ts (${inRuntimeMatrix})`,
      );
    }
    if (!referencedRefs.has(entry.ref)) {
      fail(
        `${entry.ref}: no code reference found in test/**/*.test.ts, src/, or shared/`,
      );
    }

    const prev = moduleCoverage.get(entry.module) ?? 0;
    moduleCoverage.set(entry.module, prev + (entry.runtimeCovered ? 1 : 0));
  }

  for (const ref of allowlist) {
    if (!contractSet.has(ref)) {
      fail(`PUBLIC_ENDPOINT_ALLOWLIST contains unknown ref: ${ref}`);
    }
  }

  for (const [mod, count] of moduleCoverage) {
    if (count === 0) {
      fail(
        `module "${mod}" has zero runtimeCovered representatives in test/authMatrix.test.ts`,
      );
    }
  }

  if (errors.length > 0) {
    console.error(
      `verify-endpoints: FAILED (${errors.length} issue${errors.length === 1 ? "" : "s"}):`,
    );
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log(
    `verify-endpoints: OK (${typedRefs.length} public endpoints verified; ${runtimeRefs.size} in runtime authMatrix)`,
  );
}

verifyAll();
