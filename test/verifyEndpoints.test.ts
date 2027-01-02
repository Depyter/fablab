import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

type FixtureResult = {
  errors: string[];
  endpoints: Array<{
    ref: string;
    wrapper: string;
    kind: string;
  }>;
};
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
    const target = path.join(convexDir, name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, source);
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

describe("verify-endpoints lean guard", () => {
  test("collects exported authz/public wrappers with their generated kinds", () => {
    const result = runFixture({
      "bookings/queries.ts": [
        'import { authzQuery, publicQuery } from "../lib/authz";',
        "export const listBookings = authzQuery({ args: {}, handler: async () => [] });",
        "export const getPublic = publicQuery({ args: {}, handler: async () => null });",
      ].join("\n"),
      "auth.ts": [
        "export const getCurrentUser = authzQuery({ args: {}, handler: async () => null });",
        "export const { onCreate, onUpdate, onDelete } = authComponent.triggersApi();",
      ].join("\n"),
    });
    expect(result.errors).toEqual([]);
    expect(result.endpoints.map((e) => [e.ref, e.wrapper, e.kind])).toEqual([
      ["api.auth.getCurrentUser", "authzQuery", "query"],
      ["api.bookings.queries.getPublic", "publicQuery", "query"],
      ["api.bookings.queries.listBookings", "authzQuery", "query"],
    ]);
  });

  test("rejects malformed wrapper calls and handler time/random calls", () => {
    const cases: Array<[string, RegExp]> = [
      [
        "export const badMissingArgs = authzQuery({ handler: async () => Date.now() + Math.random() });",
        /must declare an explicit args validator/,
      ],
      [
        "export const badFnSyntax = authzMutation(async (_ctx) => Math.random());",
        /must be called with a single object literal/,
      ],
      [
        "export const badRandom = authzMutation({ args: {}, handler: async () => Math.random() });",
        /must not call Math\.random\(\)/,
      ],
      [
        "export const badPublicTime = publicQuery({ args: {}, handler: async () => Date.now() });",
        /must not call Date\.now\(\)/,
      ],
      [
        "const evilHandler = async () => Date.now();\nexport const badPublicTimeAlias = publicQuery({ args: {}, handler: evilHandler });",
        /must not call Date\.now\(\)/,
      ],
    ];
    for (const [source, pattern] of cases) {
      const result = runFixture({ "probe.ts": source });
      expect(result.errors.join("\n"), source).toMatch(pattern);
    }
    const missingArgs = runFixture({
      "probe.ts":
        "export const badMissingArgs = authzQuery({ handler: async () => null });",
    });
    expect(missingArgs.errors.join("\n")).not.toMatch(/must not call/);
  });

  test("accepts method shorthand, shorthand handlers, and authzQuery Date.now()", () => {
    const result = runFixture({
      "probe.ts": [
        "export const methodShorthand = authzMutation({",
        "  args: {},",
        "  async handler(ctx) { return ctx; },",
        "});",
        "const args = {};",
        "const handler = async () => Date.now();",
        "export const shorthand = authzQuery({ args, handler });",
      ].join("\n"),
    });
    expect(result.errors).toEqual([]);
    expect(result.endpoints.map((e) => e.ref)).toEqual([
      "api.probe.methodShorthand",
      "api.probe.shorthand",
    ]);
  });

  test("rejects Math.random inside method shorthand and cyclic handler aliases", () => {
    const methodRandom = runFixture({
      "probe.ts":
        "export const bad = authzMutation({ args: {}, async handler() { return Math.random(); } });",
    });
    expect(methodRandom.errors.join("\n")).toMatch(
      /must not call Math\.random\(\)/,
    );
    const cyclic = runFixture({
      "probe.ts": [
        "const a = b;",
        "const b = a;",
        "export const bad = authzQuery({ args: {}, handler: a });",
      ].join("\n"),
    });
    expect(cyclic.errors.join("\n")).toMatch(
      /must declare an inline or locally declared handler/,
    );
  });

  test("rejects raw public wrappers and component API exports", () => {
    for (const source of [
      [
        'import { query } from "../_generated/server";',
        "export const evil = query({ args: {}, handler: async () => null });",
      ].join("\n"),
      [
        'import * as server from "../_generated/server";',
        "export const evil = server.mutation({ args: {}, handler: async () => null });",
      ].join("\n"),
    ]) {
      const result = runFixture({ "probe.ts": source });
      expect(result.endpoints).toEqual([]);
      expect(result.errors).toEqual([
        expect.stringMatching(
          /^raw public wrapper export convex\/probe\.ts:evil = /,
        ),
      ]);
    }

    for (const source of [
      "export const evil = authComponent.clientApi();",
      "export const { onCreate } = authComponent.triggersApi();",
      "export const evil = authComponent.triggersApi();",
    ]) {
      const result = runFixture({ "probe.ts": source });
      expect(result.endpoints).toEqual([]);
      expect(result.errors).toEqual([
        expect.stringMatching(
          /^raw (clientApi|triggersApi) export convex\/probe\.ts:/,
        ),
      ]);
    }
  });

  test("CLI entrypoint runs the full verification and exits zero", () => {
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
