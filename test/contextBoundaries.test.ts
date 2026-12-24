// Static context-boundary guardrails for the rebuilt Convex backend.
//
// Enforces (using the TypeScript compiler AST, not regexes):
// - explicit table ownership per context (one context owns each schema table)
// - only owner-context service files (or the shared lib/audit writer) touch tables
// - no handler/endpoint file outside service paths performs direct db access,
//   including aliases, destructuring, assignments, and db parameters
// - dynamic/non-literal table or index arguments are rejected in production
// - dev-only admin/dummyData.ts is the sole documented table-access exception
// - every production query chain uses withIndex/withSearchIndex and bounded
//   `.take(...)` reads (zero unindexed or unbounded-collect exceptions)
// - every index reference exists on the queried table and every schema index
//   name is referenced by production source (no dead indexes)
// - moderation visibility stays on the single strict fail-closed gate
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, test } from "vitest";
import schema from "../convex/schema";
import { stripCommentsAndStrings } from "../scripts/generate-auth-matrix.mjs";
import {
  ADVERSARIAL_FIXTURES,
  analyzeSource,
  collectChainKey,
  type DbBoundaryRules,
  findDeadSchemaIndexes,
  findDynamicDbAccessViolations,
  findDynamicIndexViolations,
  findTableIndexMismatchViolations,
  findTableOwnershipViolations,
  findUnauthorizedDbUsageViolations,
  findUnboundedCollectViolations,
  findUnindexedQueryViolations,
  findUnknownSchemaIndexViolations,
  isUnboundedCollectChain,
  type SourceAnalysis,
  type TableAccess,
  type TableOwnershipRules,
  unindexedChainKey,
} from "./contextBoundaryGuardFixtures";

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
  filesGateway: ["fileRecords", "fileClaims"],
  bookings: [
    "bookings",
    "bookingLines",
    "bookingMaterials",
    "payments",
    "paymentIntents",
  ],
  outbox: ["domainEvents"],
  comms: [
    "commsConversations",
    "commsMembers",
    "commsThreads",
    "commsMessages",
    "commsReads",
    "commsPresence",
  ],
  notify: [
    "notificationTemplates",
    "notificationSettings",
    "notifications",
    "notificationDeliveries",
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

const DEV_ONLY_TABLE_ACCESS_EXEMPTIONS = ["convex/admin/dummyData.ts"] as const;
const DEV_ONLY_EXEMPTION_SET = new Set<string>(
  DEV_ONLY_TABLE_ACCESS_EXEMPTIONS,
);
const SHARED_AUDIT_WRITER = "convex/lib/audit.ts";
const GENERATED_PREFIXES = ["convex/_generated/", "convex/betterAuth/"];

// Transactional contexts with public service barrels at
// `convex/<context>/service.ts`. Cross-context imports must never bypass a
// barrel with a handler shim or `service/<file>` submodule.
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
  "outbox",
]);

// The root HTTP router is outside domain contexts; its Resend webhook route
// composes the notify transport client directly (documented in docs/contexts.md).
const CROSS_CONTEXT_IMPORT_EXEMPTIONS = new Map<string, string>([
  [
    "convex/http.ts -> ./notify/resend",
    "Root HTTP router composes the Resend webhook transport client; not a domain-context call",
  ],
]);

// Every production query chain is indexed and bounded with `.take(...)`;
// there are no unindexed or unbounded-collect allowlists. See the adversarial
// fixtures below: any new unindexed query or direct unbounded `.collect()`
// fails the guard.

interface SchemaTableShape {
  indexes?: ReadonlyArray<{ indexDescriptor: string }>;
  searchIndexes?: ReadonlyArray<{ indexDescriptor: string }>;
}

const SCHEMA_TABLES = schema.tables as unknown as Record<
  string,
  SchemaTableShape
>;
const SCHEMA_TABLE_INDEXES = new Map<string, Set<string>>();
const SCHEMA_INDEX_NAMES = new Set<string>();
for (const [table, definition] of Object.entries(SCHEMA_TABLES)) {
  const names = new Set<string>([
    ...(definition.indexes ?? []).map((index) => index.indexDescriptor),
    ...(definition.searchIndexes ?? []).map((index) => index.indexDescriptor),
  ]);
  SCHEMA_TABLE_INDEXES.set(table, names);
  for (const name of names) SCHEMA_INDEX_NAMES.add(name);
}

function toRepoRelative(absolutePath: string): string {
  return path.relative(REPO_ROOT, absolutePath).split(path.sep).join("/");
}

function listConvexTsFiles(): string[] {
  const files: string[] = [];
  const visit = (directory: string): void => {
    const entries = readdirSync(directory, { withFileTypes: true }).sort(
      (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    );
    for (const entry of entries) {
      const absolutePath = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(absolutePath);
      else if (entry.isFile() && entry.name.endsWith(".ts")) {
        files.push(toRepoRelative(absolutePath));
      }
    }
  };
  visit(CONVEX_ROOT);
  return files;
}

const ALL_CONVEX_TS_FILES = listConvexTsFiles();
const NON_GENERATED_FILES = ALL_CONVEX_TS_FILES.filter(
  (file) => !GENERATED_PREFIXES.some((prefix) => file.startsWith(prefix)),
);
const PRODUCTION_FILES = NON_GENERATED_FILES.filter(
  (file) => !DEV_ONLY_EXEMPTION_SET.has(file),
);

const rawSourceCache = new Map<string, string>();
const codeOnlySourceCache = new Map<string, string>();

function rawSource(file: string): string {
  let source = rawSourceCache.get(file);
  if (source === undefined) {
    source = readFileSync(path.resolve(REPO_ROOT, file), "utf8");
    rawSourceCache.set(file, source);
  }
  return source;
}

function codeOnlySource(file: string): string {
  let source = codeOnlySourceCache.get(file);
  if (source === undefined) {
    source = stripCommentsAndStrings(rawSource(file));
    codeOnlySourceCache.set(file, source);
  }
  return source;
}

const ANALYSES = new Map<string, SourceAnalysis>();
for (const file of NON_GENERATED_FILES) {
  ANALYSES.set(file, analyzeSource(rawSource(file), file));
}

function analysisFor(file: string): SourceAnalysis {
  const analysis = ANALYSES.get(file);
  if (analysis === undefined) {
    throw new Error(`Missing source analysis for ${file}`);
  }
  return analysis;
}

function topLevelContext(file: string): string | null {
  const parts = file.split("/");
  return parts[0] === "convex" && parts.length >= 3 ? (parts[1] ?? null) : null;
}

function isAnyServiceFile(file: string): boolean {
  return /^convex\/[^/]+\/service(?:\.ts|\/)/.test(file);
}

function isServiceFileForContext(file: string, context: string): boolean {
  return (
    file === `convex/${context}/service.ts` ||
    file.startsWith(`convex/${context}/service/`)
  );
}

interface ModuleSpecifierReference {
  specifier: string;
  line: number;
}

function collectModuleSpecifierReferences(
  sourceFile: ts.SourceFile,
): ModuleSpecifierReference[] {
  const references: ModuleSpecifierReference[] = [];
  const record = (node: ts.StringLiteralLike): void => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(
      node.getStart(sourceFile),
    );
    references.push({ specifier: node.text, line: line + 1 });
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      record(node.moduleSpecifier);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      record(node.moduleSpecifier);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression !== undefined &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      record(node.moduleReference.expression);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0
    ) {
      const argument = node.arguments[0];
      if (argument !== undefined && ts.isStringLiteralLike(argument)) {
        record(argument);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return references;
}

function resolveRelativeModuleTarget(
  sourceFile: string,
  specifier: string,
): string {
  const absoluteTarget = path.resolve(
    REPO_ROOT,
    path.dirname(sourceFile),
    specifier,
  );
  let target = path
    .relative(REPO_ROOT, absoluteTarget)
    .split(path.sep)
    .join("/");
  target = target.replace(/\.(?:[cm]?[jt]sx?)$/, "");
  target = target.replace(/\/index$/, "");
  return target;
}

function knownDomainContextOfPath(file: string): string | null {
  const parts = file.split("/");
  if (parts[0] !== "convex") return null;
  const context = parts[1];
  return context !== undefined && KNOWN_DOMAIN_CONTEXTS.has(context)
    ? context
    : null;
}

function sourceContextOfPath(file: string): string | null {
  const parts = file.split("/");
  return parts[0] === "convex" ? (parts[1] ?? null) : null;
}

function crossContextImportViolation(
  file: string,
  specifier: string,
): string | null {
  if (!specifier.startsWith(".")) return null;
  const targetPath = resolveRelativeModuleTarget(file, specifier);
  const targetContext = knownDomainContextOfPath(targetPath);
  if (targetContext === null) return null;
  if (sourceContextOfPath(file) === targetContext) return null;
  const expectedBarrel = `convex/${targetContext}/service`;
  if (targetPath === expectedBarrel) return null;
  return `${file} imports "${specifier}" (resolves to ${targetPath}); cross-context imports must target "${expectedBarrel}"`;
}

const SYSTEM_TABLE_OWNERS = new Map<string, ContextName>([
  ["_storage", "filesGateway"],
]);

const TABLE_OWNERSHIP_RULES: TableOwnershipRules = {
  ownerOfTable: (access: TableAccess): string | undefined =>
    access.system
      ? SYSTEM_TABLE_OWNERS.get(access.table)
      : TABLE_OWNERS.get(access.table),
  topLevelContext,
  isServiceFileForContext,
  sharedAuditWriter: SHARED_AUDIT_WRITER,
};

const DB_BOUNDARY_RULES: DbBoundaryRules = {
  isServiceFile: isAnyServiceFile,
  sharedAuditWriter: SHARED_AUDIT_WRITER,
  devOnlyExemptions: DEV_ONLY_EXEMPTION_SET,
};

const PRODUCTION_ANALYSES = PRODUCTION_FILES.map(analysisFor);
const PRODUCTION_TABLE_ACCESSES = PRODUCTION_ANALYSES.flatMap(
  (analysis) => analysis.tableAccesses,
);
const QUERY_CHAINS = PRODUCTION_ANALYSES.flatMap(
  (analysis) => analysis.queryChains,
);
const PRODUCTION_INDEX_REFERENCES = PRODUCTION_ANALYSES.flatMap(
  (analysis) => analysis.indexReferences,
);

describe("context boundaries: table ownership", () => {
  test("ownership map covers every schema table exactly once", () => {
    expect([...ALL_OWNED_TABLES].sort()).toEqual(
      Object.keys(SCHEMA_TABLES).sort(),
    );
    expect(new Set(ALL_OWNED_TABLES).size).toBe(ALL_OWNED_TABLES.length);
  });

  test("production table access touches only owner service paths", () => {
    const violations = PRODUCTION_ANALYSES.flatMap((analysis) =>
      findTableOwnershipViolations(
        analysis.file,
        analysis.tableAccesses,
        TABLE_OWNERSHIP_RULES,
      ),
    );
    expect(violations).toEqual([]);
  });

  test("dynamic/non-literal table access is rejected in production", () => {
    expect(
      PRODUCTION_TABLE_ACCESSES.filter((access) => access.dynamic),
    ).toEqual([]);
    expect(findDynamicDbAccessViolations(PRODUCTION_ANALYSES)).toEqual([]);
    expect(
      findDynamicDbAccessViolations(
        [...ANALYSES.values()],
        DEV_ONLY_EXEMPTION_SET,
      ),
    ).toEqual([]);
  });

  test("handler/endpoint files outside service paths perform no direct db access", () => {
    expect([...DEV_ONLY_TABLE_ACCESS_EXEMPTIONS]).toEqual([
      "convex/admin/dummyData.ts",
    ]);
    expect(
      existsSync(path.resolve(REPO_ROOT, "convex/admin/dummyData.ts")),
    ).toBe(true);
    expect(PRODUCTION_FILES).not.toContain("convex/admin/dummyData.ts");
    expect(NON_GENERATED_FILES).toContain("convex/admin/dummyData.ts");

    const dbFilesOutsideServices = NON_GENERATED_FILES.filter((file) => {
      if (isAnyServiceFile(file)) return false;
      if (file === SHARED_AUDIT_WRITER) return false;
      return analysisFor(file).dbUsages.length > 0;
    });
    expect(dbFilesOutsideServices).toEqual([
      ...DEV_ONLY_TABLE_ACCESS_EXEMPTIONS,
    ]);

    const unauthorizedDbUsage = NON_GENERATED_FILES.flatMap((file) =>
      findUnauthorizedDbUsageViolations(
        file,
        analysisFor(file).dbUsages,
        DB_BOUNDARY_RULES,
      ),
    );
    expect(unauthorizedDbUsage).toEqual([]);

    const tableAccessFilesOutsideServices = PRODUCTION_FILES.filter((file) => {
      if (isAnyServiceFile(file)) return false;
      if (file === SHARED_AUDIT_WRITER) return false;
      return analysisFor(file).tableAccesses.length > 0;
    });
    expect(tableAccessFilesOutsideServices).toEqual([]);

    expect(
      analysisFor(SHARED_AUDIT_WRITER).tableAccesses.map(
        (access) => access.table,
      ),
    ).toEqual(["auditEvents"]);
  });
});

describe("context boundaries: service barrel imports", () => {
  test("production cross-context relative imports target only the owner service barrel", () => {
    const violations: string[] = [];
    for (const file of PRODUCTION_FILES) {
      const sourceFile = ts.createSourceFile(
        file,
        rawSource(file),
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS,
      );
      for (const reference of collectModuleSpecifierReferences(sourceFile)) {
        if (
          CROSS_CONTEXT_IMPORT_EXEMPTIONS.has(
            `${file} -> ${reference.specifier}`,
          )
        ) {
          continue;
        }
        const violation = crossContextImportViolation(
          file,
          reference.specifier,
        );
        if (violation !== null) {
          violations.push(`${violation} (line ${reference.line})`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  test("cross-context import rule rejects shims/submodules and allows barrels, same-context helpers, lib, and shared", () => {
    expect(
      crossContextImportViolation(
        "convex/bookings/service/payments.ts",
        "../../filesGateway/service/claims",
      ),
    ).toContain("convex/filesGateway/service");
    expect(
      crossContextImportViolation(
        "convex/events/service/occurrences.ts",
        "../../bookings/events",
      ),
    ).toContain("convex/bookings/service");
    expect(
      crossContextImportViolation(
        "convex/content/service/moderation.ts",
        "../../filesGateway/moderationPolicy",
      ),
    ).toContain("convex/filesGateway/service");
    expect(
      crossContextImportViolation(
        "convex/bookings/service/payments.ts",
        "../../filesGateway/service",
      ),
    ).toBeNull();
    expect(
      crossContextImportViolation(
        "convex/filesGateway/service/files.ts",
        "../moderationPolicy",
      ),
    ).toBeNull();
    expect(
      crossContextImportViolation("convex/lib/authz.ts", "../identity/service"),
    ).toBeNull();
    expect(
      crossContextImportViolation(
        "convex/bookings/service/lines.ts",
        "../../../shared/money",
      ),
    ).toBeNull();
  });

  test("cross-context import exemption list stays pinned and documented", () => {
    expect([...CROSS_CONTEXT_IMPORT_EXEMPTIONS.keys()]).toEqual([
      "convex/http.ts -> ./notify/resend",
    ]);
  });
});

describe("context boundaries: query discipline and schema indexes", () => {
  test("every query chain uses an index with no unindexed global-scan exceptions", () => {
    const unindexedChains = QUERY_CHAINS.filter(
      (chain) => chain.indexNames.length === 0,
    );
    expect(unindexedChains.map(unindexedChainKey)).toEqual([]);
    expect(findUnindexedQueryViolations(QUERY_CHAINS, new Set())).toEqual([]);
  });

  test("no .collect() runs on an unindexed query", () => {
    const directCollectWithoutIndex = QUERY_CHAINS.filter(
      (chain) =>
        chain.methods.includes("collect") && chain.indexNames.length === 0,
    );
    expect(directCollectWithoutIndex.map(unindexedChainKey)).toEqual([]);
  });

  test("every withIndex/withSearchIndex name exists on the queried schema table", () => {
    expect(findDynamicIndexViolations(PRODUCTION_INDEX_REFERENCES)).toEqual([]);
    expect(
      findUnknownSchemaIndexViolations(
        PRODUCTION_INDEX_REFERENCES,
        SCHEMA_INDEX_NAMES,
      ),
    ).toEqual([]);
    expect(
      findTableIndexMismatchViolations(QUERY_CHAINS, SCHEMA_TABLE_INDEXES),
    ).toEqual([]);

    const chainIndexReferenceCount = QUERY_CHAINS.reduce(
      (count, chain) => count + chain.indexNames.length,
      0,
    );
    expect(chainIndexReferenceCount).toBe(PRODUCTION_INDEX_REFERENCES.length);
  });

  test("every schema index name is referenced by production convex source (no dead indexes)", () => {
    expect(
      findDeadSchemaIndexes(PRODUCTION_INDEX_REFERENCES, SCHEMA_INDEX_NAMES),
    ).toEqual([]);
  });

  test("moderation visibility uses only the strict fail-closed gate in production", () => {
    const legacyIdentifiers =
      /\b(?:isLegacyModerationVisible|isLegacyUnmoderatedVisible|isPubliclyVisibleModeration)\b/;
    const legacyReferences = PRODUCTION_FILES.filter((file) =>
      legacyIdentifiers.test(codeOnlySource(file)),
    );
    expect(legacyReferences).toEqual([]);

    const moderationState = codeOnlySource("convex/lib/moderationState.ts");
    expect(moderationState).toMatch(/export function isModerationVisible/);
    expect(moderationState).toMatch(/export function isFileModerationVisible/);
  });
});

describe("context boundaries: collect discipline", () => {
  test("production has no unbounded .collect() chains; bounded take/aggregate reads only", () => {
    const unboundedCollectChains = QUERY_CHAINS.filter(isUnboundedCollectChain);
    expect(unboundedCollectChains.map(collectChainKey)).toEqual([]);
    expect(findUnboundedCollectViolations(QUERY_CHAINS, new Set())).toEqual([]);
    const remainingCollectChains = QUERY_CHAINS.filter((chain) =>
      chain.methods.includes("collect"),
    );
    expect(remainingCollectChains.map(collectChainKey)).toEqual([]);
  });

  test("collect discipline helper rejects new unbounded collect and accepts bounded take chains", () => {
    const indexed = analyzeSource(
      ADVERSARIAL_FIXTURES.indexedUnboundedCollect,
      ADVERSARIAL_FIXTURES.serviceFile,
    );
    expect(indexed.queryChains).toHaveLength(1);
    const indexedChain = indexed.queryChains[0];
    if (indexedChain === undefined) throw new Error("missing collect chain");
    expect(isUnboundedCollectChain(indexedChain)).toBe(true);
    const violations = findUnboundedCollectViolations(
      indexed.queryChains,
      new Set(),
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain(
      "unbounded .collect() on bookings in fixture",
    );
    const allowed = new Set(indexed.queryChains.map(collectChainKey));
    expect(
      findUnboundedCollectViolations(indexed.queryChains, allowed),
    ).toEqual([]);

    const bounded = analyzeSource(
      ADVERSARIAL_FIXTURES.boundedTake,
      ADVERSARIAL_FIXTURES.serviceFile,
    );
    expect(bounded.queryChains).toHaveLength(1);
    const boundedChain = bounded.queryChains[0];
    if (boundedChain === undefined) throw new Error("missing take chain");
    expect(isUnboundedCollectChain(boundedChain)).toBe(false);
    expect(
      findUnboundedCollectViolations(bounded.queryChains, new Set()),
    ).toEqual([]);

    const takeBeforeCollect = analyzeSource(
      `
        export const fixture = async (ctx: any) => {
          return await ctx.db
            .query("bookings")
            .withIndex("by_booking", (q: any) => q.eq("bookingId", "b"))
            .take(5)
            .collect();
        };
      `,
      ADVERSARIAL_FIXTURES.serviceFile,
    );
    expect(takeBeforeCollect.queryChains).toHaveLength(1);
    expect(
      findUnboundedCollectViolations(takeBeforeCollect.queryChains, new Set()),
    ).toEqual([]);
  });
});

describe("context boundaries: adversarial AST self-checks", () => {
  test("single-quoted and template-literal table accesses are recognized and ownership-checked", () => {
    const fixtures = [
      {
        label: "single-quoted table access",
        source: ADVERSARIAL_FIXTURES.singleQuotedAccess,
        method: "get",
      },
      {
        label: "template-literal table access",
        source: ADVERSARIAL_FIXTURES.templateLiteralAccess,
        method: "insert",
      },
    ] as const;

    for (const fixture of fixtures) {
      const analysis = analyzeSource(
        fixture.source,
        ADVERSARIAL_FIXTURES.handlerFile,
      );
      expect(analysis.tableAccesses, fixture.label).toHaveLength(1);
      expect(analysis.tableAccesses[0], fixture.label).toMatchObject({
        table: "organizations",
        method: fixture.method,
        dynamic: false,
      });
      expect(
        findTableOwnershipViolations(
          ADVERSARIAL_FIXTURES.handlerFile,
          analysis.tableAccesses,
          TABLE_OWNERSHIP_RULES,
        ).length,
        fixture.label,
      ).toBeGreaterThan(0);
    }
  });

  test("dynamic table variables and dynamic method accesses are rejected", () => {
    const dynamicTable = analyzeSource(
      ADVERSARIAL_FIXTURES.dynamicTableVariable,
      ADVERSARIAL_FIXTURES.serviceFile,
    );
    expect(dynamicTable.tableAccesses).toHaveLength(1);
    expect(dynamicTable.tableAccesses[0]).toMatchObject({
      dynamic: true,
      method: "delete",
      table: "",
    });
    expect(
      findDynamicDbAccessViolations([dynamicTable]).length,
    ).toBeGreaterThan(0);

    const dynamicTemplate = analyzeSource(
      ADVERSARIAL_FIXTURES.templateSubstitutionTable,
      ADVERSARIAL_FIXTURES.serviceFile,
    );
    expect(dynamicTemplate.tableAccesses).toHaveLength(1);
    expect(dynamicTemplate.tableAccesses[0]?.dynamic).toBe(true);
    expect(
      findDynamicDbAccessViolations([dynamicTemplate]).length,
    ).toBeGreaterThan(0);

    const dynamicMethod = analyzeSource(
      ADVERSARIAL_FIXTURES.dynamicMethodAccess,
      ADVERSARIAL_FIXTURES.handlerFile,
    );
    expect(
      findDynamicDbAccessViolations([dynamicMethod]).length,
    ).toBeGreaterThan(0);
  });

  test("destructured, aliased, assigned, and parameter db usage outside services is rejected", () => {
    const fixtures = [
      [
        "const { db } = ctx destructuring",
        ADVERSARIAL_FIXTURES.destructuredDbInHandler,
      ],
      ["const database = ctx.db alias", ADVERSARIAL_FIXTURES.aliasedDb],
      [
        "({ db: database } = ctx) destructuring assignment",
        ADVERSARIAL_FIXTURES.destructuringAssignment,
      ],
      ["db parameter", ADVERSARIAL_FIXTURES.parameterDb],
    ] as const;

    for (const [label, source] of fixtures) {
      const analysis = analyzeSource(source, ADVERSARIAL_FIXTURES.handlerFile);
      expect(analysis.dbUsages.length, label).toBeGreaterThan(0);
      expect(
        findUnauthorizedDbUsageViolations(
          ADVERSARIAL_FIXTURES.handlerFile,
          analysis.dbUsages,
          DB_BOUNDARY_RULES,
        ).length,
        label,
      ).toBeGreaterThan(0);
      expect(
        analysis.tableAccesses.map((access) => access.table),
        label,
      ).toEqual(["organizations"]);
      expect(
        findTableOwnershipViolations(
          ADVERSARIAL_FIXTURES.handlerFile,
          analysis.tableAccesses,
          TABLE_OWNERSHIP_RULES,
        ).length,
        label,
      ).toBeGreaterThan(0);
    }
  });

  test("unindexed collect, dynamic index, and table/index mismatch fixtures fail", () => {
    const unindexed = analyzeSource(
      ADVERSARIAL_FIXTURES.unindexedCollect,
      ADVERSARIAL_FIXTURES.serviceFile,
    );
    expect(unindexed.queryChains).toHaveLength(1);
    expect(unindexed.queryChains[0]?.indexNames).toEqual([]);
    expect(
      findUnindexedQueryViolations(unindexed.queryChains, new Set()).length,
    ).toBeGreaterThan(0);

    const mismatch = analyzeSource(
      ADVERSARIAL_FIXTURES.queryIndexMismatch,
      ADVERSARIAL_FIXTURES.serviceFile,
    );
    expect(mismatch.queryChains).toHaveLength(1);
    expect(mismatch.queryChains[0]?.indexNames).toEqual(["by_slug"]);
    expect(
      findUnknownSchemaIndexViolations(
        mismatch.indexReferences,
        SCHEMA_INDEX_NAMES,
      ),
    ).toEqual([]);
    expect(
      findTableIndexMismatchViolations(
        mismatch.queryChains,
        SCHEMA_TABLE_INDEXES,
      ).length,
    ).toBeGreaterThan(0);

    const dynamicIndex = analyzeSource(
      `
        export const fixture = async (ctx: any, indexName: string) =>
          await ctx.db
            .query("bookings")
            .withIndex(indexName, (q: any) => q.eq("organizationId", "x"))
            .collect();
      `,
      ADVERSARIAL_FIXTURES.serviceFile,
    );
    expect(
      findDynamicIndexViolations(dynamicIndex.indexReferences).length,
    ).toBeGreaterThan(0);
    expect(
      findUnindexedQueryViolations(dynamicIndex.queryChains, new Set()).length,
    ).toBeGreaterThan(0);
  });
});
