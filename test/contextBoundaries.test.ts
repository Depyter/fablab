// Static context-boundary guardrails for the rebuilt Convex backend.
//
// Enforces (using the TypeScript compiler AST, not regexes):
// - explicit table ownership per context (one context owns each schema table)
// - only owner-context service files (or the shared lib/audit writer) touch tables
// - no handler/endpoint file outside service paths performs direct db access,
//   including aliases, destructuring, assignments, and db parameters
// - dynamic/non-literal table or index arguments are rejected in production
// - dev-only admin/dummyData.ts is the sole documented table-access exception
// - every production query chain uses withIndex/withSearchIndex (except the
//   one documented global admin-count scan)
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

// Cross-org platform-admin bootstrap count retains one full-table scan; pinned
// so new unindexed scans fail.
const UNINDEXED_GLOBAL_SCAN_ALLOWLIST = [
  {
    file: "convex/identity/service/profiles.ts",
    enclosingFunction: "countEffectivePlatformAdmins",
    table: "userProfile",
  },
] as const;

// Every remaining unbounded `.collect()` is explicitly pinned by
// `file#enclosingFunction#table` plus call count and rationale. Client-facing
// list functions are capped elsewhere with `.take(MAX_LIST_SCAN + 1)` and
// fail-closed overflow errors; new `.collect()` calls must either be bounded or
// added here with an explicit architecture rationale.
const UNBOUNDED_COLLECT_ALLOWLIST: ReadonlyArray<{
  key: string;
  count: number;
  rationale: string;
}> = [
  {
    key: "convex/bookings/service/bookingsManage.ts#getBooking#bookingLines",
    count: 1,
    rationale: "booking detail child lines keyed by bookingId",
  },
  {
    key: "convex/bookings/service/bookingsManage.ts#getBooking#bookingMaterials",
    count: 1,
    rationale: "booking detail child materials keyed by bookingLineId",
  },
  {
    key: "convex/bookings/service/lines.ts#deleteBookingLine#bookingMaterials",
    count: 1,
    rationale: "line cleanup reads materials keyed by bookingLineId",
  },
  {
    key: "convex/bookings/service/lines.ts#listBookingLinesByBooking#bookingLines",
    count: 1,
    rationale: "parent-keyed booking lines list",
  },
  {
    key: "convex/bookings/service/lines.ts#listBookingMaterialsByLine#bookingMaterials",
    count: 1,
    rationale: "parent-keyed line materials list",
  },
  {
    key: "convex/bookings/service/lines.ts#recomputeBookingTotal#bookingLines",
    count: 1,
    rationale: "transactional booking-total aggregate over booking lines",
  },
  {
    key: "convex/bookings/service/lines.ts#updateBookingLinePricing#bookingMaterials",
    count: 2,
    rationale:
      "transactional line pricing reads existing/fresh materials keyed by line",
  },
  {
    key: "convex/bookings/service/paymentIntents.ts#committedPaymentCents#payments",
    count: 1,
    rationale: "transactional committed-payment aggregate by booking",
  },
  {
    key: "convex/bookings/service/paymentIntents.ts#listPaymentIntentDocsByBooking#paymentIntents",
    count: 2,
    rationale: "parent-keyed payment intents list (asc/desc branches)",
  },
  {
    key: "convex/bookings/service/payments.ts#listPaymentsByBooking#payments",
    count: 1,
    rationale: "parent-keyed booking payments list",
  },
  {
    key: "convex/bookings/service/payments.ts#markBookingPaid#payments",
    count: 1,
    rationale: "mark-paid aggregate reads booking payments",
  },
  {
    key: "convex/bookings/service/payments.ts#recomputeTotalPaid#payments",
    count: 1,
    rationale: "transactional paid-total aggregate by booking",
  },
  {
    key: "convex/bookings/service/payments.ts#recordPaymentRecord#paymentIntents",
    count: 1,
    rationale: "transactional reserved-intent aggregate by booking",
  },
  {
    key: "convex/bookings/service/payments.ts#recordPaymentRecord#payments",
    count: 2,
    rationale:
      "transactional idempotency/committed aggregate over booking payments",
  },
  {
    key: "convex/bookings/service/payments.ts#refundPayment#payments",
    count: 1,
    rationale: "refund guard aggregate reads booking payments",
  },
  {
    key: "convex/bookings/service/payments.ts#updatePaymentMetadataRecord#payments",
    count: 1,
    rationale: "payment reference uniqueness lookup by org/mode/reference",
  },
  {
    key: "convex/bookings/service/queries.ts#getBookingDetailsForViewer#bookingLines",
    count: 1,
    rationale: "booking detail read-model lines keyed by bookingId",
  },
  {
    key: "convex/bookings/service/queries.ts#getBookingDetailsForViewer#bookingMaterials",
    count: 1,
    rationale: "booking detail read-model materials keyed by bookingLineId",
  },
  {
    key: "convex/bookings/service/queries.ts#getBookingDetailsForViewer#payments",
    count: 1,
    rationale: "booking detail read-model payments keyed by bookingId",
  },
  {
    key: "convex/events/service/eventTypes.ts#archiveEventType#eventSeries",
    count: 1,
    rationale: "archive cascade cancels series keyed by eventTypeId",
  },
  {
    key: "convex/events/service/eventTypes.ts#archiveEventType#occurrences",
    count: 1,
    rationale:
      "archive cascade cancels future occurrences keyed by eventTypeId",
  },
  {
    key: "convex/events/service/eventTypes.ts#setEventTypeMaterials#eventTypeMaterials",
    count: 1,
    rationale: "replace-links reads material links keyed by eventTypeId",
  },
  {
    key: "convex/events/service/eventTypes.ts#setEventTypeResources#eventTypeResources",
    count: 1,
    rationale: "replace-links reads resource links keyed by eventTypeId",
  },
  {
    key: "convex/events/service/feedback.ts#submitFeedback#registrations",
    count: 1,
    rationale:
      "submission eligibility/duplicate check keyed by occurrence+participant",
  },
  {
    key: "convex/events/service/occurrences.ts#cancelOccurrenceRecord#registrations",
    count: 1,
    rationale: "cancellation cascade reads occurrence registrations",
  },
  {
    key: "convex/events/service/occurrences.ts#completeOccurrence#registrations",
    count: 1,
    rationale: "completion cascade reads occurrence registrations",
  },
  {
    key: "convex/events/service/occurrences.ts#expandAndInsert#eventTypeMaterials",
    count: 1,
    rationale: "series expansion reads event-type material links",
  },
  {
    key: "convex/events/service/occurrences.ts#expandAndInsert#eventTypeResources",
    count: 1,
    rationale: "series expansion reads event-type resource links",
  },
  {
    key: "convex/events/service/occurrences.ts#expandAndInsert#occurrences",
    count: 1,
    rationale: "series materialization dedupe reads series occurrences",
  },
  {
    key: "convex/events/service/occurrences.ts#joinedMaterialIds#eventTypeMaterials",
    count: 1,
    rationale: "event-type material join rows keyed by eventTypeId",
  },
  {
    key: "convex/events/service/occurrences.ts#joinedResourceIds#eventTypeResources",
    count: 1,
    rationale: "event-type resource join rows keyed by eventTypeId",
  },
  {
    key: "convex/events/service/registrations.ts#checkInByCode#registrations",
    count: 1,
    rationale: "check-in code lookup scoped to organization+code",
  },
  {
    key: "convex/events/service/registrations.ts#createRegistrationRecord#registrations",
    count: 1,
    rationale: "duplicate registration check keyed by occurrence+participant",
  },
  {
    key: "convex/events/service/registrations.ts#exportOccurrenceCsv#registrations",
    count: 1,
    rationale:
      "occurrence CSV export reads registrations keyed by occurrenceId",
  },
  {
    key: "convex/events/service/registrations.ts#transferRegistration#registrations",
    count: 1,
    rationale:
      "transfer target duplicate check keyed by occurrence+participant",
  },
  {
    key: "convex/filesGateway/service/claims.ts#listFileClaimsForEntity#fileClaims",
    count: 1,
    rationale: "entity-scoped claim rows keyed by claim tuple",
  },
  {
    key: "convex/filesGateway/service/claims.ts#listFileClaimsForOrganization#fileClaims",
    count: 1,
    rationale: "organization-scoped claim rows keyed by organizationId",
  },
  {
    key: "convex/filesGateway/service/claims.ts#loadFileClaims#fileClaims",
    count: 1,
    rationale: "file claim projection child rows keyed by fileId",
  },
  {
    key: "convex/filesGateway/service/claims.ts#loadMatchingClaims#fileClaims",
    count: 1,
    rationale: "exact claim-tuple lookup keyed by file+entity",
  },
  {
    key: "convex/filesGateway/service/claims.ts#releaseFileClaimsForEntity#fileClaims",
    count: 1,
    rationale: "entity claim release reads claim rows keyed by entity",
  },
  {
    key: "convex/filesGateway/service/claims.ts#releaseGatewayFileClaimsByStorageIds#fileRecords",
    count: 1,
    rationale: "storage blob records keyed by storageId during claim release",
  },
  {
    key: "convex/filesGateway/service/claims.ts#resolveFileRefForStorageId#fileRecords",
    count: 1,
    rationale: "storage blob ref resolution keyed by storageId",
  },
  {
    key: "convex/filesGateway/service/files.ts#blobClaimedElsewhere#fileRecords",
    count: 1,
    rationale: "storage duplicate-claim guard keyed by storageId",
  },
  {
    key: "convex/filesGateway/service/files.ts#listFileRecordsByStorageId#fileRecords",
    count: 1,
    rationale: "blob record list keyed by storageId",
  },
  {
    key: "convex/filesGateway/service/files.ts#trackUpload#fileRecords",
    count: 1,
    rationale: "upload uniqueness check keyed by storageId",
  },
  {
    key: "convex/identity/service/memberships.ts#countEffectiveMembersWithRole#memberships",
    count: 1,
    rationale:
      "last-owner transactional aggregate over organization role members",
  },
  {
    key: "convex/identity/service/memberships.ts#inviteMember#invitations",
    count: 1,
    rationale: "duplicate invitation check keyed by organization+email",
  },
  {
    key: "convex/identity/service/memberships.ts#resolveDefaultOrganizationMembershipForProfile#memberships",
    count: 1,
    rationale: "authz bootstrap default-org scan over a user's memberships",
  },
  {
    key: "convex/identity/service/organizations.ts#archiveOrganization#invitations",
    count: 1,
    rationale:
      "archive cascade expires pending invitations keyed by org+status",
  },
  {
    key: "convex/identity/service/profiles.ts#countEffectivePlatformAdmins#userProfile",
    count: 1,
    rationale:
      "documented global platform-admin count scan (also unindexed allowlist)",
  },
  {
    key: "convex/identity/service/profiles.ts#getMyProfile#memberships",
    count: 1,
    rationale: "self-profile membership summary keyed by userProfileId",
  },
  {
    key: "convex/identity/service/profiles.ts#upsertProfileFromAuthUser#organizations",
    count: 1,
    rationale:
      "new-profile auto-join scans active organizations keyed by status",
  },
  {
    key: "convex/notify/service/emailEvents.ts#processEmailEvent#notificationDeliveries",
    count: 1,
    rationale: "provider message delivery rows keyed by providerMessageId",
  },
] as const;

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

const ALLOWED_UNINDEXED_CHAIN_KEYS = new Set(
  UNINDEXED_GLOBAL_SCAN_ALLOWLIST.map(
    (entry) => `${entry.file}#${entry.enclosingFunction}#${entry.table}`,
  ),
);
const ALLOWED_UNBOUNDED_COLLECT_KEYS = new Set(
  UNBOUNDED_COLLECT_ALLOWLIST.map((entry) => entry.key),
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
  test("every query chain contains withIndex/withSearchIndex except documented global scans", () => {
    const unindexedChains = QUERY_CHAINS.filter(
      (chain) => chain.indexNames.length === 0,
    );
    expect(unindexedChains.map(unindexedChainKey).sort()).toEqual(
      [...ALLOWED_UNINDEXED_CHAIN_KEYS].sort(),
    );
    expect(
      findUnindexedQueryViolations(QUERY_CHAINS, ALLOWED_UNINDEXED_CHAIN_KEYS),
    ).toEqual([]);
    for (const chain of unindexedChains) {
      expect(chain.methods).toContain("collect");
      expect(chain.table).not.toBe("");
    }
  });

  test("no .collect() runs directly on an unindexed query outside documented global scans", () => {
    const directCollectWithoutIndex = QUERY_CHAINS.filter(
      (chain) =>
        chain.methods.includes("collect") && chain.indexNames.length === 0,
    );
    expect(directCollectWithoutIndex.map(unindexedChainKey).sort()).toEqual(
      [...ALLOWED_UNINDEXED_CHAIN_KEYS].sort(),
    );
    for (const chain of directCollectWithoutIndex) {
      expect(chain.methods.at(-1)).toBe("collect");
    }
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
  test("unbounded collect allowlist entries are unique, counted, and documented", () => {
    const keys = UNBOUNDED_COLLECT_ALLOWLIST.map((entry) => entry.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const entry of UNBOUNDED_COLLECT_ALLOWLIST) {
      expect(entry.key).toMatch(/^convex\/.+\.ts#[^#]+#[^#]+$/);
      expect(Number.isSafeInteger(entry.count)).toBe(true);
      expect(entry.count).toBeGreaterThan(0);
      expect(entry.rationale.trim().length).toBeGreaterThan(0);
    }
  });

  test("every direct .collect() is explicitly allowlisted with exact call counts and rationale", () => {
    const unboundedCollectChains = QUERY_CHAINS.filter(isUnboundedCollectChain);
    expect(
      findUnboundedCollectViolations(
        QUERY_CHAINS,
        ALLOWED_UNBOUNDED_COLLECT_KEYS,
      ),
    ).toEqual([]);

    const actualCounts = new Map<string, number>();
    for (const chain of unboundedCollectChains) {
      const key = collectChainKey(chain);
      actualCounts.set(key, (actualCounts.get(key) ?? 0) + 1);
    }
    const allowlistCounts = new Map(
      UNBOUNDED_COLLECT_ALLOWLIST.map((entry) => [entry.key, entry.count]),
    );
    expect([...actualCounts.keys()].sort()).toEqual(
      [...allowlistCounts.keys()].sort(),
    );
    expect(Object.fromEntries([...actualCounts.entries()].sort())).toEqual(
      Object.fromEntries([...allowlistCounts.entries()].sort()),
    );

    const convertedListKeys = [
      "convex/events/service/occurrences.ts#listOccurrencesBySeries#occurrences",
      "convex/events/service/registrations.ts#listRegistrationsForOccurrence#registrations",
      "convex/events/service/registrations.ts#getMyRegistrations#registrations",
      "convex/events/service/feedback.ts#listFeedbackForOccurrence#eventFeedback",
      "convex/identity/service/memberships.ts#listOrgMemberships#memberships",
      "convex/identity/service/organizations.ts#listMyOrganizations#memberships",
    ];
    for (const key of convertedListKeys) {
      expect(actualCounts.has(key), key).toBe(false);
      expect(ALLOWED_UNBOUNDED_COLLECT_KEYS.has(key), key).toBe(false);
    }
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
