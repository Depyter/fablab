// Lean AST-based architectural guardrails for the Convex backend.
//
// Enforces (using the TypeScript compiler AST):
// 1. Explicit schema table ownership (one context per table) and owner-only
//    service table access (plus lib/audit.ts and dev-only admin/dummyData.ts).
// 2. Zero direct ctx.db access outside service paths and zero dynamic table/index args.
// 3. Cross-context relative imports target only the owner's service barrel.
// 4. Every query uses withIndex/withSearchIndex on a valid index for that table,
//    no unbounded .collect() or unindexed query iteration, no dead schema indexes.
// 5. ctx.storage.* stays inside convex/filesGateway/service/**.
// 6. Moderation visibility uses only the strict fail-closed gate.
// 7. No convex/*/service/** module imports endpoint wrappers from convex/lib/authz
//    (and read-model/pure services never import convex/lib/authz at all).
// 8. No process.env reads in convex/**.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, test } from "vitest";
import schema from "../convex/schema";

const REPO_ROOT = process.cwd();
const CONVEX_ROOT = path.resolve(REPO_ROOT, "convex");

const CONTEXT_TABLES = {
  identity: ["organizations", "memberships", "invitations", "userProfile"],
  events: [
    "eventTypes",
    "eventSeries",
    "occurrences",
    "registrations",
    "eventFeedback",
    "eventTypeResources",
    "eventTypeMaterials",
  ],
  catalog: [
    "catalogResources",
    "catalogMaterials",
    "stockMovements",
    "priceBooks",
    "priceItems",
  ],
  filesGateway: ["fileRecords", "fileClaims", "uploadIntents"],
  bookings: ["bookings", "bookingLines", "bookingMaterials", "payments"],
  comms: [
    "commsConversations",
    "commsMembers",
    "commsThreads",
    "commsMessages",
    "commsReads",
  ],
  notify: [
    "notificationTemplates",
    "notificationSettings",
    "notifications",
    "reminders",
    "commsAnnouncements",
    "notificationPreferences",
  ],
  webhooks: ["webhookEndpoints", "webhookDeliveries"],
  content: ["moderationTasks"],
  lib: ["auditEvents"],
} as const;

type ContextName = keyof typeof CONTEXT_TABLES;

const TABLE_OWNERS = new Map<string, ContextName>();
const ALL_OWNED_TABLES: string[] = [];
for (const context of Object.keys(CONTEXT_TABLES) as ContextName[]) {
  for (const table of CONTEXT_TABLES[context]) {
    TABLE_OWNERS.set(table, context);
    ALL_OWNED_TABLES.push(table);
  }
}
const SYSTEM_TABLE_OWNERS = new Map<string, ContextName>([
  ["_storage", "filesGateway"],
]);

const DEV_ONLY_EXEMPTIONS = new Set(["convex/admin/dummyData.ts"]);
const SHARED_AUDIT_WRITER = "convex/lib/audit.ts";
const GENERATED_PREFIXES = ["convex/_generated/", "convex/betterAuth/"];

const KNOWN_DOMAIN_CONTEXTS = new Set([
  "identity",
  "events",
  "catalog",
  "filesGateway",
  "comms",
  "notify",
  "webhooks",
  "content",
  "bookings",
  "reporting",
  "calendar",
  "publishing",
  "admin",
]);

// Flat per-domain helper modules allowed to replace the legacy service/
// layout. Endpoint modules (queries/mutations/actions) are never valid
// cross-context import targets and must contain no direct table access.
const FLAT_HELPER_FILES = new Set([
  "convex/reporting/helpers",
  "convex/calendar/helpers",
  "convex/publishing/helpers",
  "convex/admin/helpers",
  "convex/identity/helpers",
  "convex/comms/helpers",
  "convex/catalog/helpers",
  "convex/webhooks/helpers",
  "convex/content/helpers",
  "convex/filesGateway/helpers",
  "convex/filesGateway/moderationPolicy",
  "convex/notify/helpers",
  "convex/notify/templateData",
  "convex/events/helpers",
  "convex/events/effects",
  "convex/bookings/helpers",
  "convex/bookings/effects",
  "convex/bookings/workflow",
  "convex/bookings/paymentMath",
  "convex/bookings/resourceCapacity",
  "convex/bookings/paymentDto",
  "convex/bookings/lifecycle",
  "convex/bookings/bookingLines",
  "convex/bookings/bookingPayments",
  "convex/bookings/bookingsCreate",
  "convex/bookings/bookingsManage",
  "convex/bookings/bookingQueries",
]);

const CROSS_CONTEXT_IMPORT_EXEMPTIONS = new Set([
  "convex/http.ts -> ./notify/resend",
]);

const DEAD_TABLE_INDEX_EXEMPTIONS = new Set([
  "auditEvents.by_org",
  "eventSeries.by_org_status",
  "stockMovements.by_org",
]);

// Service modules permitted to import pure Actor/policy helper utilities from
// convex/lib/authz (never endpoint wrappers or DB-loading functions). All
// other services (events, catalog, notify, webhooks, content, calendar,
// publishing, reporting, admin, reconciliation) must not import
// convex/lib/authz at all.
const SERVICE_AUTHZ_HELPER_ALLOWLIST = new Set([
  "convex/bookings/service/lifecycle.ts",
  "convex/bookings/lifecycle.ts",
  "convex/comms/service/access.ts",
  "convex/comms/service/chatCore.ts",
  "convex/comms/service/chatMessages.ts",
  "convex/comms/service/presence.ts",
  "convex/comms/helpers.ts",
  "convex/events/effects.ts",
]);

// Strict allowlist of pure, non-DB-reading helpers/types permitted in the
// allowlisted service files above.
const SAFE_SERVICE_AUTHZ_HELPERS = new Set([
  "Actor",
  "actorEffectiveOrgRole",
  "orgActorKindForRole",
  "requireOrganization",
  "requirePolicy",
  "actorIsStaffTier",
  "actorCanViewEmails",
  "activeMembershipOrgRole",
  "requireStaffTier",
]);

const DB_TABLE_METHODS = new Set([
  "get",
  "query",
  "insert",
  "patch",
  "replace",
  "delete",
]);
const QUERY_TERMINAL_METHODS = new Set([
  "collect",
  "take",
  "first",
  "unique",
  "paginate",
]);
const MAX_TAKE_LITERAL = 10_000;
const RELATIONSHIP_HELPERS = new Set([
  "getAll",
  "getAllOrThrow",
  "getOneFrom",
  "getOneFromOrThrow",
  "getManyFrom",
]);

interface SchemaTableShape {
  indexes?: ReadonlyArray<{ indexDescriptor: string }>;
  searchIndexes?: ReadonlyArray<{ indexDescriptor: string }>;
}
const SCHEMA_TABLES = schema.tables as unknown as Record<
  string,
  SchemaTableShape
>;
const SCHEMA_TABLE_INDEXES = new Map<string, Set<string>>();
for (const [table, def] of Object.entries(SCHEMA_TABLES)) {
  SCHEMA_TABLE_INDEXES.set(
    table,
    new Set([
      ...(def.indexes ?? []).map((i) => i.indexDescriptor),
      ...(def.searchIndexes ?? []).map((i) => i.indexDescriptor),
    ]),
  );
}

function listConvexTsFiles(): string[] {
  const out: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(abs);
      else if (entry.isFile() && entry.name.endsWith(".ts")) {
        out.push(path.relative(REPO_ROOT, abs).split(path.sep).join("/"));
      }
    }
  };
  visit(CONVEX_ROOT);
  return out;
}

const NON_GENERATED_FILES = listConvexTsFiles().filter(
  (file) => !GENERATED_PREFIXES.some((prefix) => file.startsWith(prefix)),
);
const PRODUCTION_FILES = NON_GENERATED_FILES.filter(
  (file) => !DEV_ONLY_EXEMPTIONS.has(file),
);

function parseFile(file: string): ts.SourceFile {
  const source = readFileSync(path.resolve(REPO_ROOT, file), "utf8");
  return ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
}

const PARSED_FILES = new Map<string, ts.SourceFile>(
  NON_GENERATED_FILES.map((file) => [file, parseFile(file)]),
);

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function isLegacyServiceFile(file: string): boolean {
  return /^convex\/[^/]+\/service(?:\.ts|\/)/.test(file);
}

function isFlatHelperFile(file: string): boolean {
  return FLAT_HELPER_FILES.has(file.replace(/\.ts$/, ""));
}

function isAnyHelperFile(file: string): boolean {
  return isLegacyServiceFile(file) || isFlatHelperFile(file);
}

function isHelperFileForContext(file: string, context: string): boolean {
  if (
    file === `convex/${context}/service.ts` ||
    file.startsWith(`convex/${context}/service/`)
  ) {
    return true;
  }
  return file.startsWith(`convex/${context}/`) && isFlatHelperFile(file);
}

function resolveRelativeTarget(file: string, specifier: string): string {
  const abs = path.resolve(REPO_ROOT, path.dirname(file), specifier);
  return path
    .relative(REPO_ROOT, abs)
    .split(path.sep)
    .join("/")
    .replace(/\.(?:[cm]?[jt]sx?)$/, "")
    .replace(/\/index$/, "");
}

function parseSnippet(file: string, source: string): ts.SourceFile {
  return ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
}

function collectServiceAuthzViolations(
  file: string,
  sf: ts.SourceFile,
): string[] {
  const violations: string[] = [];
  if (!isAnyHelperFile(file)) return violations;
  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      resolveRelativeTarget(file, node.moduleSpecifier.text) ===
        "convex/lib/authz"
    ) {
      const clause = node.importClause;
      if (clause?.isTypeOnly) return;
      if (clause === undefined) {
        violations.push(
          `${file}:${lineOf(sf, node)} side-effect imports convex/lib/authz`,
        );
        return;
      }
      if (clause.name !== undefined) {
        violations.push(
          `${file}:${lineOf(sf, node)} default-imports from convex/lib/authz`,
        );
      }
      const bindings = clause.namedBindings;
      if (bindings !== undefined && ts.isNamespaceImport(bindings)) {
        violations.push(
          `${file}:${lineOf(sf, node)} namespace-imports from convex/lib/authz`,
        );
        return;
      }
      const importedNames: string[] = [];
      if (bindings !== undefined && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          if (!el.isTypeOnly) {
            importedNames.push((el.propertyName ?? el.name).text);
          }
        }
      }
      if (importedNames.length === 0) return;
      if (!SERVICE_AUTHZ_HELPER_ALLOWLIST.has(file)) {
        violations.push(
          `${file}:${lineOf(sf, node)} imports runtime symbols [${importedNames.join(", ")}] from convex/lib/authz`,
        );
        return;
      }
      const disallowed = importedNames.filter(
        (name) => !SAFE_SERVICE_AUTHZ_HELPERS.has(name),
      );
      if (disallowed.length > 0) {
        violations.push(
          `${file}:${lineOf(sf, node)} imports disallowed symbols [${disallowed.join(", ")}] from convex/lib/authz`,
        );
      }
      return;
    }
    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      resolveRelativeTarget(file, node.moduleSpecifier.text) ===
        "convex/lib/authz"
    ) {
      if (node.isTypeOnly) return;
      const clause = node.exportClause;
      if (clause === undefined) {
        violations.push(
          `${file}:${lineOf(sf, node)} re-exports all symbols from convex/lib/authz`,
        );
      } else if (ts.isNamespaceExport(clause)) {
        violations.push(
          `${file}:${lineOf(sf, node)} namespace-re-exports from convex/lib/authz`,
        );
      } else if (ts.isNamedExports(clause)) {
        const runtimeNames = clause.elements
          .filter((el) => !el.isTypeOnly)
          .map((el) => (el.propertyName ?? el.name).text);
        if (runtimeNames.length > 0) {
          violations.push(
            `${file}:${lineOf(sf, node)} re-exports runtime symbols [${runtimeNames.join(", ")}] from convex/lib/authz`,
          );
        }
      }
      return;
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0
    ) {
      const arg = node.arguments[0];
      if (
        arg !== undefined &&
        ts.isStringLiteralLike(arg) &&
        resolveRelativeTarget(file, arg.text) === "convex/lib/authz"
      ) {
        violations.push(
          `${file}:${lineOf(sf, node)} dynamically imports convex/lib/authz`,
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

function unwrapTsExpr(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function propertyNameOf(node: ts.Expression): string | null {
  const inner = unwrapTsExpr(node);
  if (ts.isPropertyAccessExpression(inner)) return inner.name.text;
  if (
    ts.isElementAccessExpression(inner) &&
    inner.argumentExpression !== undefined &&
    ts.isStringLiteralLike(inner.argumentExpression)
  ) {
    return inner.argumentExpression.text;
  }
  return null;
}

function bindingPropertyName(
  name: ts.PropertyName | undefined,
  fallback: string,
): string {
  if (name === undefined) return fallback;
  if (
    ts.isIdentifier(name) ||
    ts.isStringLiteralLike(name) ||
    ts.isNumericLiteral(name)
  ) {
    return name.text;
  }
  return fallback;
}

function isGlobalThisExpr(expr: ts.Expression): boolean {
  const inner = unwrapTsExpr(expr);
  return ts.isIdentifier(inner) && inner.text === "globalThis";
}

type AliasKind = "db" | "storage" | "process";

interface Scope {
  parent: Scope | null;
  dbAliases: Set<string>;
  storageAliases: Set<string>;
  processAliases: Set<string>;
  queryVars: Map<string, QueryChainFact>;
}

function createScope(parent: Scope | null): Scope {
  return {
    parent,
    dbAliases: new Set<string>(),
    storageAliases: new Set<string>(),
    processAliases: new Set<string>(),
    queryVars: new Map<string, QueryChainFact>(),
  };
}

function hasAlias(scope: Scope, kind: AliasKind, name: string): boolean {
  for (
    let current: Scope | null = scope;
    current !== null;
    current = current.parent
  ) {
    const aliases =
      kind === "db"
        ? current.dbAliases
        : kind === "storage"
          ? current.storageAliases
          : current.processAliases;
    if (aliases.has(name)) return true;
  }
  return false;
}

function lookupQueryVar(scope: Scope, name: string): QueryChainFact | null {
  for (
    let current: Scope | null = scope;
    current !== null;
    current = current.parent
  ) {
    const found = current.queryVars.get(name);
    if (found !== undefined) return found;
  }
  return null;
}

function resolveAliasKind(
  rawExpr: ts.Expression,
  scope: Scope,
): AliasKind | null {
  const expr = unwrapTsExpr(rawExpr);
  if (ts.isIdentifier(expr)) {
    if (expr.text === "process" || hasAlias(scope, "process", expr.text)) {
      return "process";
    }
    if (expr.text === "db" || hasAlias(scope, "db", expr.text)) return "db";
    if (hasAlias(scope, "storage", expr.text)) return "storage";
    return null;
  }
  if (
    ts.isPropertyAccessExpression(expr) ||
    ts.isElementAccessExpression(expr)
  ) {
    const prop = propertyNameOf(expr);
    if (prop === "db") return "db";
    if (prop === "storage") return "storage";
    if (prop === "process" && isGlobalThisExpr(expr.expression)) {
      return "process";
    }
  }
  return null;
}

function isDbExpr(expr: ts.Expression, scope: Scope): boolean {
  const inner = unwrapTsExpr(expr);
  if (ts.isIdentifier(inner)) {
    return inner.text === "db" || hasAlias(scope, "db", inner.text);
  }
  const prop = propertyNameOf(inner);
  if (prop === "db") return true;
  if (
    prop === "system" &&
    (ts.isPropertyAccessExpression(inner) ||
      ts.isElementAccessExpression(inner))
  ) {
    return isDbExpr(inner.expression, scope);
  }
  return false;
}

function isSystemDbExpr(expr: ts.Expression, scope: Scope): boolean {
  const inner = unwrapTsExpr(expr);
  const prop = propertyNameOf(inner);
  if (
    prop === "system" &&
    (ts.isPropertyAccessExpression(inner) ||
      ts.isElementAccessExpression(inner))
  ) {
    return isDbExpr(inner.expression, scope);
  }
  return false;
}

function evalConstantNumber(
  rawExpr: ts.Expression,
  constants: Map<string, number>,
  depth = 0,
): number | null {
  if (depth > 20) return null;
  const expr = unwrapTsExpr(rawExpr);
  if (ts.isNumericLiteral(expr)) {
    const value = Number(expr.text.replaceAll("_", ""));
    return Number.isFinite(value) ? value : null;
  }
  if (ts.isIdentifier(expr)) {
    if (expr.text === "Infinity") return Number.POSITIVE_INFINITY;
    return constants.get(expr.text) ?? null;
  }
  if (ts.isPrefixUnaryExpression(expr)) {
    const operand = evalConstantNumber(expr.operand, constants, depth + 1);
    if (operand === null) return null;
    if (expr.operator === ts.SyntaxKind.MinusToken) return -operand;
    if (expr.operator === ts.SyntaxKind.PlusToken) return operand;
    return null;
  }
  if (ts.isBinaryExpression(expr)) {
    const left = evalConstantNumber(expr.left, constants, depth + 1);
    const right = evalConstantNumber(expr.right, constants, depth + 1);
    if (left === null || right === null) return null;
    switch (expr.operatorToken.kind) {
      case ts.SyntaxKind.PlusToken:
        return left + right;
      case ts.SyntaxKind.MinusToken:
        return left - right;
      case ts.SyntaxKind.AsteriskToken:
        return left * right;
      case ts.SyntaxKind.SlashToken:
        return left / right;
      case ts.SyntaxKind.PercentToken:
        return left % right;
      case ts.SyntaxKind.AsteriskAsteriskToken:
        return left ** right;
      default:
        return null;
    }
  }
  if (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    expr.expression.text === "Number"
  ) {
    if (expr.name.text === "MAX_SAFE_INTEGER") {
      return Number.MAX_SAFE_INTEGER;
    }
    if (expr.name.text === "MAX_VALUE") return Number.MAX_VALUE;
  }
  return null;
}

function collectTopLevelNumericConstants(
  sf: ts.SourceFile,
): Map<string, number> {
  const constants = new Map<string, number>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const stmt of sf.statements) {
      if (!ts.isVariableStatement(stmt)) continue;
      for (const decl of stmt.declarationList.declarations) {
        if (
          decl.initializer === undefined ||
          !ts.isIdentifier(decl.name) ||
          constants.has(decl.name.text)
        ) {
          continue;
        }
        const value = evalConstantNumber(decl.initializer, constants);
        if (value !== null && !Number.isNaN(value)) {
          constants.set(decl.name.text, value);
          changed = true;
        }
      }
    }
  }
  return constants;
}

interface QueryChainFact {
  table: string | null;
  line: number;
  indexes: Array<{ name: string | null; line: number }>;
  hasCollect: boolean;
  hasTerminal: boolean;
  hugeTakes: Array<{ value: number; line: number }>;
}

interface FileFacts {
  file: string;
  dbUsages: string[];
  tableAccesses: Array<{
    table: string | null;
    system: boolean;
    method: string;
    line: number;
  }>;
  storageUsages: string[];
  queryChains: QueryChainFact[];
  queryIterations: string[];
  unboundedRelationshipCalls: string[];
  processEnvUsages: string[];
  identifiers: Set<string>;
}

function analyzeFile(file: string, sf: ts.SourceFile): FileFacts {
  const facts: FileFacts = {
    file,
    dbUsages: [],
    tableAccesses: [],
    storageUsages: [],
    queryChains: [],
    queryIterations: [],
    unboundedRelationshipCalls: [],
    processEnvUsages: [],
    identifiers: new Set(),
  };
  const topLevelConstants = collectTopLevelNumericConstants(sf);

  const relationshipBindings = new Map<string, string>();
  const relationshipNamespaces = new Set<string>();
  for (const stmt of sf.statements) {
    if (
      !ts.isImportDeclaration(stmt) ||
      stmt.importClause === undefined ||
      stmt.importClause.isTypeOnly ||
      !ts.isStringLiteralLike(stmt.moduleSpecifier) ||
      stmt.moduleSpecifier.text !== "convex-helpers/server/relationships"
    ) {
      continue;
    }
    const bindings = stmt.importClause.namedBindings;
    if (bindings === undefined) continue;
    if (ts.isNamespaceImport(bindings)) {
      relationshipNamespaces.add(bindings.name.text);
    } else if (ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        if (el.isTypeOnly) continue;
        relationshipBindings.set(
          el.name.text,
          (el.propertyName ?? el.name).text,
        );
      }
    }
  }
  const relationshipCallInfo = (
    call: ts.CallExpression,
  ): { name: string; line: number } | null => {
    const callee = unwrapTsExpr(call.expression);
    if (ts.isIdentifier(callee)) {
      const name = relationshipBindings.get(callee.text);
      return name !== undefined && RELATIONSHIP_HELPERS.has(name)
        ? { name, line: lineOf(sf, call) }
        : null;
    }
    if (
      ts.isPropertyAccessExpression(callee) ||
      ts.isElementAccessExpression(callee)
    ) {
      const prop = propertyNameOf(callee);
      if (prop === null || !RELATIONSHIP_HELPERS.has(prop)) return null;
      const receiver = unwrapTsExpr(callee.expression);
      return ts.isIdentifier(receiver) &&
        relationshipNamespaces.has(receiver.text)
        ? { name: prop, line: lineOf(sf, call) }
        : null;
    }
    return null;
  };

  const rootScope = createScope(null);
  rootScope.dbAliases.add("db");
  let currentScope = rootScope;

  const isScopeBoundary = (node: ts.Node): boolean =>
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isBlock(node);

  const registerDeclarationAliases = (decl: ts.VariableDeclaration): void => {
    if (decl.initializer === undefined) return;
    const initializer = decl.initializer;
    if (ts.isIdentifier(decl.name)) {
      const kind = resolveAliasKind(initializer, currentScope);
      if (kind === "db") currentScope.dbAliases.add(decl.name.text);
      else if (kind === "storage") {
        currentScope.storageAliases.add(decl.name.text);
      } else if (kind === "process") {
        currentScope.processAliases.add(decl.name.text);
      }
      return;
    }
    if (!ts.isObjectBindingPattern(decl.name)) return;
    const sourceKind = resolveAliasKind(initializer, currentScope);
    const checkNestedProcessBinding = (
      pattern: ts.ObjectBindingPattern,
      kind: AliasKind | "globalThis" | null,
    ): void => {
      for (const el of pattern.elements) {
        const propName = ts.isIdentifier(el.name)
          ? bindingPropertyName(el.propertyName, el.name.text)
          : el.propertyName && ts.isIdentifier(el.propertyName)
            ? el.propertyName.text
            : el.propertyName && ts.isStringLiteralLike(el.propertyName)
              ? el.propertyName.text
              : null;
        if (ts.isIdentifier(el.name)) {
          if (propName === "db") {
            currentScope.dbAliases.add(el.name.text);
          } else if (propName === "storage") {
            currentScope.storageAliases.add(el.name.text);
          } else if (propName === "env" && kind === "process") {
            facts.processEnvUsages.push(`${file}:${lineOf(sf, decl)}`);
          } else if (propName === "process" && kind === "globalThis") {
            currentScope.processAliases.add(el.name.text);
          }
        } else if (ts.isObjectBindingPattern(el.name)) {
          if (propName === "env" && kind === "process") {
            facts.processEnvUsages.push(`${file}:${lineOf(sf, decl)}`);
          } else if (propName === "process" && kind === "globalThis") {
            checkNestedProcessBinding(el.name, "process");
          }
        }
      }
    };
    checkNestedProcessBinding(
      decl.name,
      sourceKind ?? (isGlobalThisExpr(initializer) ? "globalThis" : null),
    );
  };

  const isStreamHelperExpr = (
    rawExpr: ts.Expression,
    scope: Scope,
  ): boolean => {
    const expr = unwrapTsExpr(rawExpr);
    if (!ts.isCallExpression(expr)) return false;
    const helper = unwrapTsExpr(expr.expression);
    if (
      !ts.isIdentifier(helper) ||
      (helper.text !== "stream" && helper.text !== "paginator")
    ) {
      return false;
    }
    const source = expr.arguments[0];
    return source !== undefined && isDbExpr(source, scope);
  };

  const decomposeQueryChain = (
    root: ts.CallExpression,
    scope: Scope,
  ):
    | {
        kind: "direct";
        queryCall: ts.CallExpression;
        steps: Array<{ method: string; call: ts.CallExpression }>;
      }
    | {
        kind: "var";
        varName: string;
        steps: Array<{ method: string; call: ts.CallExpression }>;
      }
    | null => {
    const steps: Array<{ method: string; call: ts.CallExpression }> = [];
    let current: ts.Expression = root;
    while (ts.isCallExpression(current)) {
      const callee = current.expression;
      const method = propertyNameOf(callee);
      if (
        method === null ||
        (!ts.isPropertyAccessExpression(callee) &&
          !ts.isElementAccessExpression(callee))
      ) {
        return null;
      }
      if (
        method === "query" &&
        (isDbExpr(callee.expression, scope) ||
          isStreamHelperExpr(callee.expression, scope))
      ) {
        steps.reverse();
        return { kind: "direct", queryCall: current, steps };
      }
      steps.push({ method, call: current });
      current = callee.expression;
    }
    if (ts.isIdentifier(current) && lookupQueryVar(scope, current.text)) {
      steps.reverse();
      return { kind: "var", varName: current.text, steps };
    }
    return null;
  };

  const applyChainSteps = (
    chain: QueryChainFact,
    steps: Array<{ method: string; call: ts.CallExpression }>,
  ): void => {
    for (const step of steps) {
      if (step.method === "withIndex" || step.method === "withSearchIndex") {
        const idxArg = step.call.arguments[0];
        chain.indexes.push({
          name:
            idxArg !== undefined && ts.isStringLiteralLike(idxArg)
              ? idxArg.text
              : null,
          line: lineOf(sf, step.call),
        });
      } else if (step.method === "collect") {
        chain.hasCollect = true;
        chain.hasTerminal = true;
      } else if (step.method === "take") {
        chain.hasTerminal = true;
        const takeArg = step.call.arguments[0];
        if (takeArg !== undefined) {
          const num = evalConstantNumber(takeArg, topLevelConstants);
          if (num !== null && num > MAX_TAKE_LITERAL) {
            chain.hugeTakes.push({ value: num, line: lineOf(sf, step.call) });
          }
        }
      } else if (QUERY_TERMINAL_METHODS.has(step.method)) {
        chain.hasTerminal = true;
      }
    }
  };

  const visitedQueryCalls = new Set<ts.Node>();

  const visit = (node: ts.Node): void => {
    if (isScopeBoundary(node)) {
      const previousScope = currentScope;
      currentScope = createScope(previousScope);
      try {
        ts.forEachChild(node, visit);
      } finally {
        currentScope = previousScope;
      }
      return;
    }

    if (ts.isIdentifier(node)) {
      facts.identifiers.add(node.text);
    }

    if (ts.isVariableDeclaration(node)) {
      registerDeclarationAliases(node);
    }

    if (
      ts.isPropertyAccessExpression(node) ||
      ts.isElementAccessExpression(node)
    ) {
      const prop = propertyNameOf(node);
      if (
        prop === "env" &&
        resolveAliasKind(node.expression, currentScope) === "process"
      ) {
        facts.processEnvUsages.push(`${file}:${lineOf(sf, node)}`);
      }
      if (prop === "storage") {
        // Ignore type nodes.
        if (!ts.isTypeNode(node.parent)) {
          facts.storageUsages.push(`${file}:${lineOf(sf, node)}`);
        }
      } else if (
        ts.isIdentifier(node.expression) &&
        resolveAliasKind(node.expression, currentScope) === "storage"
      ) {
        if (!ts.isTypeNode(node.parent)) {
          facts.storageUsages.push(`${file}:${lineOf(sf, node)}`);
        }
      }
      if (prop === "db" && !ts.isTypeNode(node.parent)) {
        facts.dbUsages.push(`${file}:${lineOf(sf, node)}`);
      }
    }

    // Reject bare `await query` consumption of unbounded query builders.
    if (ts.isAwaitExpression(node)) {
      const operand = unwrapTsExpr(node.expression);
      if (ts.isIdentifier(operand)) {
        if (lookupQueryVar(currentScope, operand.text) !== null) {
          facts.queryIterations.push(`${file}:${lineOf(sf, node)}`);
        }
      } else if (ts.isCallExpression(operand)) {
        const parsed = decomposeQueryChain(operand, currentScope);
        if (parsed !== null) {
          const hasTerminal = parsed.steps.some((step) =>
            QUERY_TERMINAL_METHODS.has(step.method),
          );
          if (!hasTerminal) {
            facts.queryIterations.push(`${file}:${lineOf(sf, node)}`);
          }
        }
      }
    }

    // Allow indexed query async iteration; flag unindexed for-await loops.
    if (ts.isForOfStatement(node) && node.awaitModifier !== undefined) {
      const expr = unwrapTsExpr(node.expression);
      if (ts.isIdentifier(expr)) {
        const chain = lookupQueryVar(currentScope, expr.text);
        if (chain !== null && chain.indexes.length === 0) {
          facts.queryIterations.push(`${file}:${lineOf(sf, node)}`);
        }
      } else if (ts.isCallExpression(expr)) {
        const parsed = decomposeQueryChain(expr, currentScope);
        if (parsed !== null) {
          const hasIndex =
            parsed.kind === "direct"
              ? parsed.steps.some(
                  (step) =>
                    step.method === "withIndex" ||
                    step.method === "withSearchIndex",
                )
              : (lookupQueryVar(currentScope, parsed.varName)?.indexes.length ??
                  0) > 0 ||
                parsed.steps.some(
                  (step) =>
                    step.method === "withIndex" ||
                    step.method === "withSearchIndex",
                );
          if (!hasIndex) {
            facts.queryIterations.push(`${file}:${lineOf(sf, node)}`);
          }
        }
      }
    }

    // Track direct db table calls and fluent query chains.
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const method = propertyNameOf(callee);
      if (
        method !== null &&
        DB_TABLE_METHODS.has(method) &&
        (ts.isPropertyAccessExpression(callee) ||
          ts.isElementAccessExpression(callee)) &&
        isDbExpr(callee.expression, currentScope)
      ) {
        facts.dbUsages.push(`${file}:${lineOf(sf, node)}`);
        const firstArg = node.arguments[0];
        const table =
          firstArg !== undefined && ts.isStringLiteralLike(firstArg)
            ? firstArg.text
            : null;
        facts.tableAccesses.push({
          table,
          system: isSystemDbExpr(callee.expression, currentScope),
          method,
          line: lineOf(sf, node),
        });
      }

      const relationship = relationshipCallInfo(node);
      if (relationship !== null) {
        if (relationship.name === "getManyFrom") {
          facts.unboundedRelationshipCalls.push(
            `${file}:${relationship.line} (getManyFrom)`,
          );
        }
        const dbArg = node.arguments[0];
        const tableArg = node.arguments[1];
        const table =
          tableArg !== undefined && ts.isStringLiteralLike(tableArg)
            ? tableArg.text
            : null;
        facts.tableAccesses.push({
          table,
          system: dbArg !== undefined && isSystemDbExpr(dbArg, currentScope),
          method: `relationships.${relationship.name}`,
          line: relationship.line,
        });
      }

      // Only analyze outermost CallExpression of a fluent query chain.
      const isOuterCall = !(
        (ts.isPropertyAccessExpression(node.parent) ||
          ts.isElementAccessExpression(node.parent)) &&
        ts.isCallExpression(node.parent.parent) &&
        node.parent.parent.expression === node.parent
      );
      if (isOuterCall && !visitedQueryCalls.has(node)) {
        const parsed = decomposeQueryChain(node, currentScope);
        if (parsed !== null) {
          visitedQueryCalls.add(node);
          if (parsed.kind === "direct") {
            const tableArg = parsed.queryCall.arguments[0];
            const chain: QueryChainFact = {
              table:
                tableArg !== undefined && ts.isStringLiteralLike(tableArg)
                  ? tableArg.text
                  : null,
              line: lineOf(sf, parsed.queryCall),
              indexes: [],
              hasCollect: false,
              hasTerminal: false,
              hugeTakes: [],
            };
            applyChainSteps(chain, parsed.steps);
            facts.queryChains.push(chain);
            if (
              ts.isVariableDeclaration(node.parent) &&
              ts.isIdentifier(node.parent.name)
            ) {
              currentScope.queryVars.set(node.parent.name.text, chain);
            } else if (
              ts.isBinaryExpression(node.parent) &&
              node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
              ts.isIdentifier(node.parent.left)
            ) {
              currentScope.queryVars.set(node.parent.left.text, chain);
            }
          } else {
            const existing = lookupQueryVar(currentScope, parsed.varName);
            if (existing !== null) {
              applyChainSteps(existing, parsed.steps);
            }
          }
        }
      }
    }

    ts.forEachChild(node, visit);
  };
  visit(sf);
  return facts;
}

const FILE_FACTS = new Map<string, FileFacts>(
  NON_GENERATED_FILES.map((file) => {
    const sf = PARSED_FILES.get(file);
    if (!sf) throw new Error(`Missing parsed source for ${file}`);
    return [file, analyzeFile(file, sf)];
  }),
);
const PROD_FACTS = PRODUCTION_FILES.map((file) => {
  const f = FILE_FACTS.get(file);
  if (!f) throw new Error(`Missing facts for ${file}`);
  return f;
});

function collectTableOwnershipViolations(
  factsList: ReadonlyArray<FileFacts>,
): string[] {
  const violations: string[] = [];
  for (const facts of factsList) {
    if (!isAnyHelperFile(facts.file) && facts.file !== SHARED_AUDIT_WRITER) {
      if (facts.dbUsages.length > 0) {
        violations.push(
          `direct db access outside helpers: ${facts.dbUsages[0]}`,
        );
      }
    }
    for (const access of facts.tableAccesses) {
      if (access.table === null) {
        violations.push(
          `dynamic table arg in ${facts.file}:${access.line} (${access.method})`,
        );
        continue;
      }
      const owner = access.system
        ? SYSTEM_TABLE_OWNERS.get(access.table)
        : TABLE_OWNERS.get(access.table);
      if (owner === undefined) {
        violations.push(
          `unowned table "${access.table}" in ${facts.file}:${access.line}`,
        );
        continue;
      }
      if (
        facts.file === SHARED_AUDIT_WRITER &&
        access.table === "auditEvents"
      ) {
        continue;
      }
      if (!isHelperFileForContext(facts.file, owner)) {
        violations.push(
          `${facts.file}:${access.line} touches "${access.table}" owned by ${owner}`,
        );
      }
    }
  }
  return violations;
}

describe("context boundaries: table ownership & db isolation", () => {
  test("ownership map covers every schema table exactly once", () => {
    expect([...ALL_OWNED_TABLES].sort()).toEqual(
      Object.keys(SCHEMA_TABLES).sort(),
    );
    expect(new Set(ALL_OWNED_TABLES).size).toBe(ALL_OWNED_TABLES.length);
  });

  test("only owner-context service files (plus lib/audit and dev-only dummyData) access tables", () => {
    expect(collectTableOwnershipViolations(PROD_FACTS)).toEqual([]);
    expect(
      existsSync(path.resolve(REPO_ROOT, "convex/admin/dummyData.ts")),
    ).toBe(true);
  });

  test("production code does not use unbounded getManyFrom relationship helper", () => {
    expect(
      PROD_FACTS.flatMap((facts) => facts.unboundedRelationshipCalls),
    ).toEqual([]);
  });
});

describe("context boundaries: imports & service/authz isolation", () => {
  test("cross-context relative imports target only the owner service barrel", () => {
    const violations: string[] = [];
    for (const file of PRODUCTION_FILES) {
      const sf = PARSED_FILES.get(file);
      if (!sf) continue;
      const sourceContext = file.split("/")[1] ?? null;
      const checkSpecifier = (specifier: string, line: number): void => {
        if (!specifier.startsWith(".")) return;
        if (CROSS_CONTEXT_IMPORT_EXEMPTIONS.has(`${file} -> ${specifier}`)) {
          return;
        }
        const target = resolveRelativeTarget(file, specifier);
        const targetContext = target.startsWith("convex/")
          ? (target.split("/")[1] ?? null)
          : null;
        if (
          targetContext === null ||
          !KNOWN_DOMAIN_CONTEXTS.has(targetContext)
        ) {
          return;
        }
        if (sourceContext === targetContext) return;
        const isLegacyBarrel = target === `convex/${targetContext}/service`;
        const isAllowedHelper = isFlatHelperFile(target);
        if (!isLegacyBarrel && !isAllowedHelper) {
          violations.push(
            `${file}:${line} imports "${specifier}" (${target}); must target convex/${targetContext}/helpers or a flat helper sibling`,
          );
        }
      };
      const visit = (node: ts.Node): void => {
        if (
          ts.isImportDeclaration(node) &&
          ts.isStringLiteralLike(node.moduleSpecifier)
        ) {
          checkSpecifier(node.moduleSpecifier.text, lineOf(sf, node));
        } else if (
          ts.isExportDeclaration(node) &&
          node.moduleSpecifier !== undefined &&
          ts.isStringLiteralLike(node.moduleSpecifier)
        ) {
          checkSpecifier(node.moduleSpecifier.text, lineOf(sf, node));
        } else if (
          ts.isCallExpression(node) &&
          node.expression.kind === ts.SyntaxKind.ImportKeyword &&
          node.arguments.length > 0
        ) {
          const arg = node.arguments[0];
          if (arg !== undefined && ts.isStringLiteralLike(arg)) {
            checkSpecifier(arg.text, lineOf(sf, node));
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
    expect(violations).toEqual([]);
  });

  test("cross-context import exemptions are non-stale", () => {
    for (const exemption of CROSS_CONTEXT_IMPORT_EXEMPTIONS) {
      const [file, specifier] = exemption.split(" -> ");
      const sf = file !== undefined ? PARSED_FILES.get(file) : undefined;
      expect(sf, `stale cross-context exemption: ${exemption}`).toBeDefined();
      let found = false;
      const visit = (node: ts.Node): void => {
        if (
          (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
          node.moduleSpecifier !== undefined &&
          ts.isStringLiteralLike(node.moduleSpecifier) &&
          node.moduleSpecifier.text === specifier
        ) {
          found = true;
        } else if (
          ts.isCallExpression(node) &&
          node.expression.kind === ts.SyntaxKind.ImportKeyword &&
          node.arguments.length > 0
        ) {
          const arg = node.arguments[0];
          if (
            arg !== undefined &&
            ts.isStringLiteralLike(arg) &&
            arg.text === specifier
          ) {
            found = true;
          }
        }
        ts.forEachChild(node, visit);
      };
      if (sf) visit(sf);
      expect(found, `stale cross-context exemption: ${exemption}`).toBe(true);
    }
  });

  test("no service module (including service.ts barrels) imports or re-exports runtime lib/authz values", () => {
    const violations = PRODUCTION_FILES.filter(isAnyHelperFile).flatMap(
      (file) => {
        const sf = PARSED_FILES.get(file);
        return sf ? collectServiceAuthzViolations(file, sf) : [];
      },
    );
    expect(violations).toEqual([]);
  });
});

describe("context boundaries: query discipline & schema indexes", () => {
  test("every production query uses a valid table index, no .collect(), no unindexed iteration, and bounded take literals", () => {
    const unindexed: string[] = [];
    const collects: string[] = [];
    const dynamicOrUnknownIndexes: string[] = [];
    const hugeTakes: string[] = [];
    const iterations: string[] = [];
    const usedPairs = new Set<string>();

    for (const facts of PROD_FACTS) {
      iterations.push(...facts.queryIterations);
      for (const chain of facts.queryChains) {
        if (chain.indexes.length === 0) {
          unindexed.push(`${facts.file}:${chain.line} (${chain.table})`);
        }
        if (chain.hasCollect) {
          collects.push(`${facts.file}:${chain.line} (${chain.table})`);
        }
        for (const ht of chain.hugeTakes) {
          hugeTakes.push(`${facts.file}:${ht.line} (.take(${ht.value}))`);
        }
        const allowedIndexes =
          chain.table !== null ? SCHEMA_TABLE_INDEXES.get(chain.table) : null;
        for (const idx of chain.indexes) {
          if (idx.name === null) {
            dynamicOrUnknownIndexes.push(
              `${facts.file}:${idx.line} dynamic index on ${chain.table}`,
            );
          } else if (
            allowedIndexes !== null &&
            allowedIndexes !== undefined &&
            !allowedIndexes.has(idx.name)
          ) {
            dynamicOrUnknownIndexes.push(
              `${facts.file}:${idx.line} unknown index "${idx.name}" on ${chain.table}`,
            );
          } else if (chain.table !== null) {
            usedPairs.add(`${chain.table}.${idx.name}`);
          }
        }
      }
    }

    expect(unindexed).toEqual([]);
    expect(collects).toEqual([]);
    expect(iterations).toEqual([]);
    expect(dynamicOrUnknownIndexes).toEqual([]);
    expect(hugeTakes).toEqual([]);

    const deadPairs: string[] = [];
    for (const [table, indexes] of SCHEMA_TABLE_INDEXES) {
      for (const index of indexes) {
        const pair = `${table}.${index}`;
        if (!usedPairs.has(pair) && !DEAD_TABLE_INDEX_EXEMPTIONS.has(pair)) {
          deadPairs.push(pair);
        }
      }
    }
    expect(deadPairs).toEqual([]);

    const staleIndexExemptions = [...DEAD_TABLE_INDEX_EXEMPTIONS].filter(
      (pair) => {
        const [table, index] = pair.split(".");
        return (
          table === undefined ||
          index === undefined ||
          SCHEMA_TABLE_INDEXES.get(table)?.has(index) !== true ||
          usedPairs.has(pair)
        );
      },
    );
    expect(staleIndexExemptions).toEqual([]);
  });
});

describe("context boundaries: storage, moderation gate, and env centralization", () => {
  test("ctx.storage.* stays inside convex/filesGateway/service/**", () => {
    const violations = PROD_FACTS.filter(
      (f) => !f.file.startsWith("convex/filesGateway/service/"),
    ).flatMap((f) => f.storageUsages);
    expect(violations).toEqual([]);
    expect(
      PROD_FACTS.some(
        (f) =>
          f.file.startsWith("convex/filesGateway/service/") &&
          f.storageUsages.length > 0,
      ),
    ).toBe(true);
  });

  test("moderation visibility stays on the strict fail-closed gate", () => {
    const legacyNames = [
      "isLegacyModerationVisible",
      "isLegacyUnmoderatedVisible",
      "isPubliclyVisibleModeration",
    ];
    const legacyHits = PROD_FACTS.filter((f) =>
      legacyNames.some((name) => f.identifiers.has(name)),
    ).map((f) => f.file);
    expect(legacyHits).toEqual([]);

    const modState = FILE_FACTS.get("convex/lib/moderationState.ts");
    expect(modState?.identifiers.has("isModerationVisible")).toBe(true);
    expect(modState?.identifiers.has("isFileModerationVisible")).toBe(true);
  });

  test("no process.env reads exist in convex/**", () => {
    const violations = NON_GENERATED_FILES.flatMap(
      (file) => FILE_FACTS.get(file)?.processEnvUsages ?? [],
    );
    expect(violations).toEqual([]);
  });
});

describe("context boundaries: AST analyzer self-tests", () => {
  test("flags service authz namespace imports, re-exports, and dynamic imports", () => {
    const file = "convex/events/service/leak.ts";
    for (const source of [
      `import * as authz from "../../lib/authz";`,
      `export { requirePolicy } from "../../lib/authz";`,
      `const authz = import("../../lib/authz");`,
    ]) {
      expect(
        collectServiceAuthzViolations(file, parseSnippet(file, source)).length,
      ).toBeGreaterThan(0);
    }
  });

  test("flags process.env access variants", () => {
    const file = "convex/events/service/env.ts";
    const facts = analyzeFile(
      file,
      parseSnippet(
        file,
        [
          `process.env.A;`,
          `process["env"].B;`,
          `const { env } = process;`,
          `const p = process; p.env.C;`,
          `globalThis.process.env.D;`,
          `globalThis.process["env"].E;`,
        ].join("\n"),
      ),
    );
    expect(facts.processEnvUsages).toHaveLength(6);
  });

  test("follows transitive db aliases and scopes query vars per function", () => {
    const file = "convex/events/service/db.ts";
    const facts = analyzeFile(
      file,
      parseSnippet(
        file,
        [
          `function one(ctx: any) {`,
          `  const a = ctx.db;`,
          `  const b = a;`,
          `  b.query("bookings");`,
          `}`,
          `function two(ctx: any) {`,
          `  const q = ctx.db.query("bookings");`,
          `  await q;`,
          `  return q;`,
          `}`,
          `function three(q: any) {`,
          `  q.take(50_001);`,
          `}`,
        ].join("\n"),
      ),
    );
    expect(facts.tableAccesses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ table: "bookings", method: "query" }),
      ]),
    );
    expect(facts.queryIterations).toHaveLength(1);
    expect(facts.queryChains.flatMap((c) => c.hugeTakes)).toHaveLength(0);
  });

  test("allows indexed query async iteration but flags unindexed for-await", () => {
    const file = "convex/notify/service/sample.ts";
    const facts = analyzeFile(
      file,
      parseSnippet(
        file,
        [
          `async function indexed(ctx: any) {`,
          `  for await (const row of ctx.db.query("notifications").withIndex("by_org", (q: any) => q.eq("organizationId", "x"))) {`,
          `    void row;`,
          `  }`,
          `}`,
          `async function unindexed(ctx: any) {`,
          `  for await (const row of ctx.db.query("notifications")) {`,
          `    void row;`,
          `  }`,
          `}`,
        ].join("\n"),
      ),
    );
    expect(facts.queryIterations).toHaveLength(1);
  });

  test("flags huge take bounds via constants and constant arithmetic", () => {
    const file = "convex/events/service/take.ts";
    const facts = analyzeFile(
      file,
      parseSnippet(
        file,
        [
          `const BIG = 50_000;`,
          `function one(db: any) {`,
          `  return db.query("bookings").withIndex("by_org", (q: any) => q.eq("organizationId", "x")).take(BIG);`,
          `}`,
          `function two(db: any) {`,
          `  return db.query("bookings").withIndex("by_org", (q: any) => q.eq("organizationId", "x")).take(10_000 + 1);`,
          `}`,
        ].join("\n"),
      ),
    );
    expect(facts.queryChains.flatMap((c) => c.hugeTakes)).toHaveLength(2);
  });

  test("enforces table ownership for relationships helpers and flags getManyFrom", () => {
    const crossContextFile = "convex/admin/service/inbox.ts";
    const crossContextFacts = analyzeFile(
      crossContextFile,
      parseSnippet(
        crossContextFile,
        [
          `import { getAll, getManyFrom } from "convex-helpers/server/relationships";`,
          `async function read(ctx: any) {`,
          `  await getAll(ctx.db, "bookings", []);`,
          `  await getManyFrom(ctx.db, "eventTypeResources", "by_type", "x", "eventTypeId");`,
          `}`,
        ].join("\n"),
      ),
    );
    expect(crossContextFacts.tableAccesses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          table: "bookings",
          method: "relationships.getAll",
        }),
        expect.objectContaining({
          table: "eventTypeResources",
          method: "relationships.getManyFrom",
        }),
      ]),
    );
    expect(collectTableOwnershipViolations([crossContextFacts])).toEqual(
      expect.arrayContaining([
        expect.stringContaining('touches "bookings" owned by bookings'),
        expect.stringContaining('touches "eventTypeResources" owned by events'),
      ]),
    );
    expect(crossContextFacts.unboundedRelationshipCalls).toHaveLength(1);

    const ownedFile = "convex/identity/helpers.ts";
    const ownedFacts = analyzeFile(
      ownedFile,
      parseSnippet(
        ownedFile,
        [
          `import { getAll } from "convex-helpers/server/relationships";`,
          `async function read(ctx: any, ids: any) {`,
          `  return await getAll(ctx.db, "userProfile", ids);`,
          `}`,
        ].join("\n"),
      ),
    );
    expect(collectTableOwnershipViolations([ownedFacts])).toEqual([]);
  });
});
