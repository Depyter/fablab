// Independent client-endpoint inventory, derived from the generated Convex
// API types rather than from the authz*-wrapper source scanner in
// scripts/generate-auth-matrix.mjs.
//
// Derivation: load convex/_generated/api.d.ts with the TypeScript compiler,
// take its exported `api` constant (`FilterApi<..., FunctionReference<any,
// "public">>`), and walk the resulting type. Every leaf whose type is a
// `FunctionReference<kind, "public", ...>` is a client-callable endpoint,
// regardless of how the underlying export was written (authz wrappers, raw
// query/mutation/action, destructured clientApi()/triggersApi() exports,
// re-exports, ...). This is the check that must catch a raw export such as
// `api.auth.getAuthUser` if it ever reappears: it is a public
// FunctionReference but has no auth-matrix contract row.
//
// Residual gap: the module list itself comes from the checked-in generated
// api.d.ts, so a brand-new module only appears here after `convex dev`
// regenerates api.d.ts. The authz-wrapper scanner remains the complementary
// check for new modules; this suite is the independent cross-check on the
// generated public surface.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, test } from "vitest";
import {
  compareCodePoints,
  resolveRepoRoot,
} from "../scripts/generate-auth-matrix.mjs";
import { AUTH_MATRIX_CONTRACT } from "./authMatrixContract";

/**
 * Reviewed public refs that intentionally have no auth-matrix contract row.
 * Every entry needs a rationale here; an entry stops failing only while the
 * ref is actually present in the generated public API and absent from the
 * contract. Currently empty: every public FunctionReference in the generated
 * API must be covered by test/authMatrixContract.ts.
 */
const REVIEWED_INVENTORY_ALLOWLIST: Readonly<Record<string, string>> = {};

interface TypedPublicEndpoint {
  readonly ref: string;
  readonly kind: string;
}

interface TypedInventory {
  readonly endpoints: TypedPublicEndpoint[];
  readonly nonPublicRefs: string[];
  readonly unclassifiedRefs: string[];
}

let cachedInventory: TypedInventory | undefined;

function literalValue(type: ts.Type): string | undefined {
  const value = (type as { value?: unknown }).value;
  return typeof value === "string" ? value : undefined;
}

function classifyFunctionReference(
  checker: ts.TypeChecker,
  type: ts.Type,
): { readonly kind: string; readonly visibility: string } | null {
  const aliasName = type.aliasSymbol?.getName();
  if (
    aliasName === "FunctionReference" ||
    aliasName === "FunctionReference_future"
  ) {
    const args = type.aliasTypeArguments ?? [];
    const kindArg = args[0];
    const visibilityArg = args[1];
    if (kindArg && visibilityArg) {
      return {
        kind: literalValue(kindArg) ?? checker.typeToString(kindArg),
        visibility:
          literalValue(visibilityArg) ?? checker.typeToString(visibilityArg),
      };
    }
  }
  // Fallback for aliased types the checker does not surface directly: the
  // rendered public type still names its kind and visibility up front.
  const rendered = checker.typeToString(type);
  const match =
    /^FunctionReference(?:_future)?<"(query|mutation|action)",\s*"(public|internal)"/.exec(
      rendered,
    );
  if (match?.[1] && match[2]) {
    return { kind: match[1], visibility: match[2] };
  }
  return null;
}

function deriveTypedPublicInventory(): TypedInventory {
  if (cachedInventory) return cachedInventory;

  const root = resolveRepoRoot();
  const apiDtsPath = path.join(root, "convex/_generated/api.d.ts");
  expect(existsSync(apiDtsPath), "generated api.d.ts must exist").toBe(true);

  const configPath = ts.findConfigFile(
    root,
    ts.sys.fileExists,
    "tsconfig.json",
  );
  expect(configPath, "tsconfig.json must be discoverable").toBeTruthy();
  const configFile = ts.readConfigFile(configPath as string, ts.sys.readFile);
  expect(configFile.error, "tsconfig.json must parse").toBeUndefined();
  const parsed = ts.parseJsonConfigFileContent(
    configFile.config as Parameters<typeof ts.parseJsonConfigFileContent>[0],
    ts.sys,
    root,
  );
  const program = ts.createProgram([apiDtsPath], {
    ...parsed.options,
    noEmit: true,
    incremental: false,
    skipLibCheck: true,
  });
  const checker = program.getTypeChecker();
  const sourceFile = program.getSourceFile(apiDtsPath);
  expect(sourceFile, "api.d.ts must be part of the program").toBeDefined();

  let apiDeclaration: ts.VariableDeclaration | undefined;
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText(sourceFile) === "api"
    ) {
      apiDeclaration = node;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile as ts.SourceFile);
  expect(apiDeclaration, "generated api constant must exist").toBeDefined();
  const apiType = checker.getTypeAtLocation(
    apiDeclaration as ts.VariableDeclaration,
  );

  const endpoints: TypedPublicEndpoint[] = [];
  const nonPublicRefs: string[] = [];
  const unclassifiedRefs: string[] = [];

  const walk = (type: ts.Type, prefix: string, depth: number): void => {
    if (depth > 8) {
      unclassifiedRefs.push(`api.${prefix} (exceeded max module depth)`);
      return;
    }
    for (const property of checker.getPropertiesOfType(type)) {
      const name = property.getName();
      if (name.startsWith("__")) continue;
      const propertyType = checker.getTypeOfSymbolAtLocation(
        property,
        apiDeclaration as ts.VariableDeclaration,
      );
      const ref = prefix === "" ? `api.${name}` : `api.${prefix}.${name}`;
      const classification = classifyFunctionReference(checker, propertyType);
      if (classification) {
        if (classification.visibility === "public") {
          endpoints.push({ ref, kind: classification.kind });
        } else {
          nonPublicRefs.push(ref);
        }
        continue;
      }
      // A module namespace renders as an object type; leaf non-function
      // exports must not be silently skipped, because a miss here is a
      // miss in the inventory.
      if (checker.typeToString(propertyType).startsWith("{")) {
        walk(
          propertyType,
          prefix === "" ? name : `${prefix}.${name}`,
          depth + 1,
        );
      } else {
        unclassifiedRefs.push(ref);
      }
    }
  };
  walk(apiType, "", 0);

  endpoints.sort((a, b) => compareCodePoints(a.ref, b.ref));
  cachedInventory = { endpoints, nonPublicRefs, unclassifiedRefs };
  return cachedInventory;
}

describe("generated API endpoint inventory (independent of the authz scanner)", () => {
  test("derives a non-trivial, public-only, fully classified inventory from api.d.ts", {
    timeout: 180_000,
  }, () => {
    const inventory = deriveTypedPublicInventory();
    const refs = inventory.endpoints.map((endpoint) => endpoint.ref);
    expect(refs.length, "typed public endpoint count").toBeGreaterThan(100);
    expect(new Set(refs).size, "typed public refs must be unique").toBe(
      refs.length,
    );
    expect(refs, "typed public refs must be sorted").toEqual(
      [...refs].sort(compareCodePoints),
    );
    expect(
      new Set(inventory.endpoints.map((endpoint) => endpoint.kind)),
      "endpoint kinds",
    ).toEqual(new Set(["query", "mutation", "action"]));
    expect(
      inventory.nonPublicRefs,
      "public api type must not expose internal function references",
    ).toEqual([]);
    expect(
      inventory.unclassifiedRefs,
      "every generated api property must classify as a function reference or a module",
    ).toEqual([]);
    expect(refs).toContain("api.auth.getCurrentUser");
  });

  test("every typed public ref is in the auth contract or the reviewed allowlist", () => {
    const refs = deriveTypedPublicInventory().endpoints.map(
      (endpoint) => endpoint.ref,
    );
    const uncovered = refs.filter(
      (ref) =>
        !Object.hasOwn(AUTH_MATRIX_CONTRACT, ref) &&
        !Object.hasOwn(REVIEWED_INVENTORY_ALLOWLIST, ref),
    );
    expect(
      uncovered,
      "generated public endpoints without a contract row or reviewed allowlist entry",
    ).toEqual([]);
  }, 60_000);

  test("every contract ref exists in the generated public API", () => {
    const typedRefs = new Set(
      deriveTypedPublicInventory().endpoints.map((endpoint) => endpoint.ref),
    );
    const contractOnly = Object.keys(AUTH_MATRIX_CONTRACT).filter(
      (ref) => !typedRefs.has(ref),
    );
    expect(contractOnly, "contract rows with no generated public ref").toEqual(
      [],
    );
  }, 60_000);

  test("reviewed inventory allowlist stays sorted, justified, and non-stale", () => {
    const typedRefs = new Set(
      deriveTypedPublicInventory().endpoints.map((endpoint) => endpoint.ref),
    );
    const allowlisted = Object.keys(REVIEWED_INVENTORY_ALLOWLIST);
    expect(allowlisted, "allowlist must be sorted").toEqual(
      [...allowlisted].sort(compareCodePoints),
    );
    for (const ref of allowlisted) {
      expect(
        REVIEWED_INVENTORY_ALLOWLIST[ref]?.trim().length,
        `${ref} allowlist rationale`,
      ).toBeGreaterThan(0);
      expect(
        Object.hasOwn(AUTH_MATRIX_CONTRACT, ref),
        `${ref} must not be both allowlisted and contracted`,
      ).toBe(false);
      expect(
        typedRefs.has(ref),
        `${ref} allowlist entry must match a present generated public ref`,
      ).toBe(true);
    }
  }, 60_000);

  test("the raw Better Auth clientApi query is not a public endpoint", () => {
    // Regression pin for the destructured-export blind spot: the raw
    // clientApi() user query bypassed the authz wrappers and the matrix
    // scanner. The supported replacement is api.auth.getCurrentUser.
    const refs = deriveTypedPublicInventory().endpoints.map(
      (endpoint) => endpoint.ref,
    );
    expect(refs).not.toContain("api.auth.getAuthUser");
    expect(refs).toContain("api.auth.getCurrentUser");
  }, 60_000);

  test("api.d.ts on disk names the auth module the walk started from", () => {
    const root = resolveRepoRoot();
    const text = readFileSync(
      path.join(root, "convex/_generated/api.d.ts"),
      "utf8",
    );
    expect(text).toContain('import type * as auth from "../auth.js"');
    expect(text).toContain("auth: typeof auth");
  });
});
