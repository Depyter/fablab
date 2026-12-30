import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

type FixtureResult = { errors: string[]; endpoints: unknown[] };
type VerifyEndpointsModule = {
  verifyConvexSourceFixture(convexDir: string): FixtureResult;
};

const SCRIPT_PATH = path.resolve(process.cwd(), "scripts/verify-endpoints.mjs");
const tempRoots: string[] = [];
let verifyEndpoints: VerifyEndpointsModule;

function runFixture(files: Record<string, string>): FixtureResult {
  const root = mkdtempSync(path.join(tmpdir(), "fablab-verify-endpoints-"));
  tempRoots.push(root);
  const convexDir = path.join(root, "convex");
  mkdirSync(convexDir, { recursive: true });
  for (const [name, source] of Object.entries(files)) {
    writeFileSync(path.join(convexDir, name), source);
  }
  return verifyEndpoints.verifyConvexSourceFixture(convexDir);
}

beforeAll(async () => {
  verifyEndpoints = (await import(
    /* @vite-ignore */ pathToFileURL(SCRIPT_PATH).href
  )) as VerifyEndpointsModule;
});

afterAll(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("verify-endpoints guard regressions", () => {
  test("T01-01: rejects a call through a locally shadowed clientApi binding", () => {
    const result = runFixture({
      "_mutant_probe.ts": [
        "const clientApi = (x: unknown) => x;",
        "export const evil = clientApi({});",
      ].join("\n"),
    });
    expect(result.errors).toContain(
      "raw clientApi export convex/_mutant_probe.ts:evil",
    );
  });

  test("R2-01-01: rejects property access, destructuring, and alias bypasses for clientApi and triggersApi", () => {
    for (const api of ["clientApi", "triggersApi"]) {
      const cases = [
        [
          `const ${api} = ((x: unknown) => x) as any;`,
          `export const evil = ${api}.somePublicMutation;`,
        ],
        [
          `const ${api} = components.rateLimiter as any;`,
          `export const evil = ${api}.somePublicMutation;`,
        ],
        [`export const evil = x.${api}.foo;`],
        [
          `const { ${api} } = components as any;`,
          `export const evil = ${api}.foo;`,
        ],
        [
          `const ${api} = (x: unknown) => x;`,
          `const alias = ${api};`,
          "export const evil = alias({});",
        ],
      ];
      for (const lines of cases) {
        const result = runFixture({
          "_mutant_probe.ts": lines.join("\n"),
        });
        expect(result.errors, lines.join("\n")).toEqual([
          expect.stringMatching(
            new RegExp(`^raw ${api} export convex/_mutant_probe\\.ts:evil`),
          ),
        ]);
      }
    }
  });

  test("T01-02: rejects Math['random']() in a query handler", () => {
    const result = runFixture({
      "_mutant_probe.ts": [
        'import { authzQuery } from "./lib/authz";',
        "export const evil = authzQuery({",
        "  args: {},",
        '  handler: async () => Math["random"](),',
        "});",
      ].join("\n"),
    });
    expect(result.errors).toEqual([
      expect.stringMatching(/handler must not call Math\.random\(\)/),
    ]);
  });

  test("T01-02: resolves identifier handler references and scans their bodies", () => {
    const variableResult = runFixture({
      "_mutant_probe.ts": [
        'import { authzQuery } from "./lib/authz";',
        "const evilHandler = async () => Math.random();",
        "export const evil = authzQuery({ args: {}, handler: evilHandler });",
      ].join("\n"),
    });
    expect(variableResult.errors).toEqual([
      expect.stringMatching(/handler must not call Math\.random\(\)/),
    ]);

    const declarationResult = runFixture({
      "_mutant_probe.ts": [
        'import { publicQuery } from "./lib/authz";',
        "function evilHandler() { return Date.now(); }",
        "export const evil = publicQuery({ args: {}, handler: evilHandler });",
      ].join("\n"),
    });
    expect(declarationResult.errors).toEqual([
      expect.stringMatching(/handler must not call Date\.now\(\)/),
    ]);
  });

  test("T01-02: rejects Math.random() in mutation and action handlers", () => {
    for (const wrapper of ["authzMutation", "authzAction"]) {
      const result = runFixture({
        "_mutant_probe.ts": [
          `import { ${wrapper} } from "./lib/authz";`,
          `export const evil = ${wrapper}({`,
          "  args: {},",
          "  handler: async () => Math.random(),",
          "});",
        ].join("\n"),
      });
      expect(result.errors).toEqual([
        expect.stringMatching(/handler must not call Math\.random\(\)/),
      ]);
    }
  });

  test("T01-02: rejects Date['now']() in publicQuery but allows Date.now() in authzMutation", () => {
    const rejected = runFixture({
      "_mutant_probe.ts": [
        'import { publicQuery } from "./lib/authz";',
        "export const evil = publicQuery({",
        "  args: {},",
        '  handler: async () => Date["now"](),',
        "});",
      ].join("\n"),
    });
    expect(rejected.errors).toEqual([
      expect.stringMatching(/handler must not call Date\.now\(\)/),
    ]);

    const allowed = runFixture({
      "_mutant_probe.ts": [
        'import { authzMutation } from "./lib/authz";',
        "export const ok = authzMutation({",
        "  args: {},",
        "  handler: async () => ({ now: Date.now() }),",
        "});",
      ].join("\n"),
    });
    expect(allowed.errors).toEqual([]);
  });

  test("R2-01-02: resolves transitive handler aliases and rejects non-function landings", () => {
    const aliasResult = runFixture({
      "_mutant_probe.ts": [
        'import { authzQuery } from "./lib/authz";',
        "const inner = async () => Math.random();",
        "const evilHandler = inner;",
        "export const evil = authzQuery({ args: {}, handler: evilHandler });",
      ].join("\n"),
    });
    expect(aliasResult.errors).toEqual([
      expect.stringMatching(/handler must not call Math\.random\(\)/),
    ]);

    const nonFunctionResult = runFixture({
      "_mutant_probe.ts": [
        'import { authzQuery } from "./lib/authz";',
        "const h = Math.random;",
        "export const evil = authzQuery({ args: {}, handler: h });",
      ].join("\n"),
    });
    expect(nonFunctionResult.errors).toEqual([
      expect.stringMatching(
        /handler must be an inline function or a locally declared reference/,
      ),
    ]);
  });

  test("R2-01-02: rejects globalThis.Math.random() and window.Math.random()", () => {
    for (const call of ["globalThis.Math.random()", "window.Math.random()"]) {
      const result = runFixture({
        "_mutant_probe.ts": [
          'import { authzQuery } from "./lib/authz";',
          `export const evil = authzQuery({ args: {}, handler: async () => ${call} });`,
        ].join("\n"),
      });
      expect(result.errors).toEqual([
        expect.stringMatching(/handler must not call Math\.random\(\)/),
      ]);
    }

    const dateResult = runFixture({
      "_mutant_probe.ts": [
        'import { publicQuery } from "./lib/authz";',
        "export const evil = publicQuery({",
        "  args: {},",
        "  handler: async () => globalThis.Date.now(),",
        "});",
      ].join("\n"),
    });
    expect(dateResult.errors).toEqual([
      expect.stringMatching(/handler must not call Date\.now\(\)/),
    ]);
  });

  test("R2-01-03: CLI entrypoint runs the full verification and exits zero", () => {
    const cli = spawnSync(process.execPath, ["scripts/verify-endpoints.mjs"], {
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(cli.error).toBeUndefined();
    expect(cli.status, cli.stderr).toBe(0);
    expect(cli.stdout).toMatch(
      /verify-endpoints: OK \(\d+ public endpoints verified; \d+ in runtime authMatrix\)/,
    );
  }, 120_000);
});
