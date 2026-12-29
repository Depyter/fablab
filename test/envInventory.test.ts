// Environment-variable inventory guard.
//
// Keeps convex/lib/config.ts, .env.example, and actual production readers in
// lockstep without duplicate hardcoded key lists. Direct process.env bypasses
// outside convex/lib/config.ts are blocked by test/contextBoundaries.test.ts.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";

const REPO_ROOT = process.cwd();

// Injected by the Convex runtime itself; never documented in .env.example.
const PLATFORM_INJECTED_ENV_KEYS = new Set(["CONVEX_DEPLOYMENT"]);

// Documented keys consumed outside runtime convex/src/shared config readers.
const NON_RUNTIME_DOCUMENTED_ENV_KEYS = new Set([
  "CONVEX_DEPLOY_KEY",
  "DISABLE_SCHEDULED_EMAILS",
]);

// Formerly documented keys with no reader anywhere; must stay removed.
const REMOVED_UNREAD_ENV_KEYS = [
  "BETTER_AUTH_TRUSTED_ORIGINS",
  "BETTER_AUTH_URL",
  "SITE_URL",
] as const;

function readRepoFile(relativePath: string): string {
  const absolutePath = path.resolve(REPO_ROOT, relativePath);
  expect(existsSync(absolutePath), `${relativePath} must exist`).toBe(true);
  return readFileSync(absolutePath, "utf8");
}

function parseConfigEnvKeys(source: string): string[] {
  const keys = new Set<string>();
  const patterns = [
    /\b(?:readEnv|readNonEmptyEnv)\(\s*["']([A-Z][A-Z0-9_]*)["']/g,
    /\bprocess\.env\[\s*["']([A-Z][A-Z0-9_]*)["']\s*\]/g,
    /\bprocess\.env\.([A-Z][A-Z0-9_]*)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const key = match[1];
      if (key !== undefined) keys.add(key);
    }
  }
  return [...keys].sort();
}

function parseEnvExampleKeys(source: string): string[] {
  const keys: string[] = [];
  for (const line of source.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Z][A-Z0-9_]*)=/.exec(trimmed);
    if (match?.[1] !== undefined) keys.push(match[1]);
  }
  return keys;
}

function walkProductionSourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === "_generated" || entry.name === "node_modules") continue;
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkProductionSourceFiles(entryPath));
    } else if (
      /\.(?:ts|tsx|mts|cts)$/.test(entry.name) &&
      !/\.test\.(?:ts|tsx)$/.test(entry.name)
    ) {
      files.push(entryPath);
    }
  }
  return files.sort();
}

function productionSourceCorpus(): string {
  const files = ["convex", "src", "shared"].flatMap((name) =>
    walkProductionSourceFiles(path.resolve(REPO_ROOT, name)),
  );
  expect(files.length).toBeGreaterThan(0);
  return files.map((file) => readFileSync(file, "utf8")).join("\n");
}

function hasEnvReader(corpus: string, key: string): boolean {
  return new RegExp(
    `["']${key}["']|process\\.env\\.${key}(?![A-Z0-9_])|` +
      `import\\.meta\\.env\\.${key}(?![A-Z0-9_])`,
  ).test(corpus);
}

describe("environment inventory", () => {
  test("convex/lib/config.ts keys match .env.example (modulo platform/CI exceptions)", () => {
    const configKeys = parseConfigEnvKeys(readRepoFile("convex/lib/config.ts"));
    const documented = parseEnvExampleKeys(readRepoFile(".env.example"));

    expect(configKeys.length).toBeGreaterThan(0);
    expect(new Set(documented).size).toBe(documented.length);

    for (const removed of REMOVED_UNREAD_ENV_KEYS) {
      expect(documented, removed).not.toContain(removed);
      expect(configKeys, removed).not.toContain(removed);
    }
    for (const injected of PLATFORM_INJECTED_ENV_KEYS) {
      expect(configKeys, injected).toContain(injected);
      expect(documented, injected).not.toContain(injected);
    }

    const runtimeConfigKeys = configKeys
      .filter((key) => !PLATFORM_INJECTED_ENV_KEYS.has(key))
      .sort();
    const documentedRuntimeKeys = documented
      .filter((key) => !NON_RUNTIME_DOCUMENTED_ENV_KEYS.has(key))
      .sort();
    expect(documentedRuntimeKeys).toEqual(runtimeConfigKeys);
  });

  test("every documented key has a real reader and removed keys have none", () => {
    const documented = parseEnvExampleKeys(readRepoFile(".env.example"));
    const corpus = productionSourceCorpus();

    for (const key of documented) {
      if (NON_RUNTIME_DOCUMENTED_ENV_KEYS.has(key)) continue;
      expect(hasEnvReader(corpus, key), `${key} reader`).toBe(true);
    }
    for (const removed of REMOVED_UNREAD_ENV_KEYS) {
      expect(hasEnvReader(corpus, removed), removed).toBe(false);
    }

    const workflowCorpus = [
      readRepoFile(".github/workflows/deploy.yml"),
      readRepoFile(".github/workflows/preview.yml"),
    ].join("\n");
    expect(/\bCONVEX_DEPLOY_KEY\b/.test(workflowCorpus)).toBe(true);

    const harnessCorpus = [
      readRepoFile("test/testEnv.ts"),
      readRepoFile("test/helper.ts"),
    ].join("\n");
    expect(hasEnvReader(harnessCorpus, "DISABLE_SCHEDULED_EMAILS")).toBe(true);
    expect(hasEnvReader(corpus, "DISABLE_SCHEDULED_EMAILS")).toBe(false);
  });
});
