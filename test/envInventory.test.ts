// Environment-variable inventory guard.
//
// Fails closed on drift between three sources of truth:
// 1. the env literals actually read by convex/lib/config.ts
//    (readEnv / readNonEmptyEnv / process.env accessors),
// 2. the keys documented in .env.example, and
// 3. readers somewhere in convex/, src/, or shared/ production source.
//
// Lists below are explicit on purpose: adding a config reader or a
// documented key must update this file in the same change.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";

const REPO_ROOT = process.cwd();

// Every env literal parsed from convex/lib/config.ts today (sorted).
const EXPECTED_CONFIG_ENV_KEYS = [
  "ALLOW_UNMODERATED_FILES",
  "ALLOW_UNMODERATED_TEXT",
  "BETTER_AUTH_SECRET",
  "CONVEX_DEPLOYMENT",
  "CURRENT_SITE_URL",
  "ENABLE_DUMMY_SEEDER",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "OPENAI_API_KEY",
  "PLATFORM_ADMIN_EMAILS",
  "RESEND_API_KEY",
  "RESEND_TEST_MODE",
  "RESEND_WEBHOOK_SECRET",
  "VITE_ENV",
] as const;

// Injected by the Convex runtime itself, so operators never set it in
// .env.example. config.ts reads it (dummy-seeder gate / prod detection),
// hence it is parsed above but exempt from the documented-keys assertion.
const PLATFORM_INJECTED_ENV_KEYS = ["CONVEX_DEPLOYMENT"] as const;

// Every key documented in .env.example today (sorted).
const EXPECTED_DOCUMENTED_ENV_KEYS = [
  "ALLOW_UNMODERATED_FILES",
  "ALLOW_UNMODERATED_TEXT",
  "BETTER_AUTH_SECRET",
  "CONVEX_DEPLOY_KEY",
  "CURRENT_SITE_URL",
  "DISABLE_SCHEDULED_EMAILS",
  "ENABLE_DUMMY_SEEDER",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "OPENAI_API_KEY",
  "PLATFORM_ADMIN_EMAILS",
  "RESEND_API_KEY",
  "RESEND_TEST_MODE",
  "RESEND_WEBHOOK_SECRET",
  "VITE_ENV",
] as const;

// Documented keys that are not runtime config readers:
// - CONVEX_DEPLOY_KEY: consumed by the Convex deploy CLI / CI workflows,
//   never by application code.
// - DISABLE_SCHEDULED_EMAILS: test-harness suppression flag installed by
//   test/testEnv.ts + test/helper.ts (see the reader test below); there is
//   deliberately no convex/src/shared reader for it today.
const NON_RUNTIME_DOCUMENTED_ENV_KEYS = [
  "CONVEX_DEPLOY_KEY",
  "DISABLE_SCHEDULED_EMAILS",
] as const;

// Formerly documented keys with no reader anywhere; they must stay removed.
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
    if (entry.name === "_generated" || entry.name === "node_modules") {
      continue;
    }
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
  const roots = ["convex", "src", "shared"].map((name) =>
    path.resolve(REPO_ROOT, name),
  );
  const files = roots.flatMap((root) => walkProductionSourceFiles(root));
  expect(files.length).toBeGreaterThan(0);
  return files.map((file) => readFileSync(file, "utf8")).join("\n");
}

// A real reader: quoted literal (config getters) or env member access.
// Bare prose mentions (comments/docs) do not count.
function hasEnvReader(corpus: string, key: string): boolean {
  const reader = new RegExp(
    `["']${key}["']|process\\.env\\.${key}(?![A-Z0-9_])|` +
      `import\\.meta\\.env\\.${key}(?![A-Z0-9_])`,
  );
  return reader.test(corpus);
}

function hasWord(corpus: string, key: string): boolean {
  return new RegExp(`(?<![A-Z0-9_])${key}(?![A-Z0-9_])`).test(corpus);
}

describe("environment inventory", () => {
  test("config.ts env literals match the explicit expected list", () => {
    const parsed = parseConfigEnvKeys(readRepoFile("convex/lib/config.ts"));
    expect(parsed).toEqual([...EXPECTED_CONFIG_ENV_KEYS]);
  });

  test("every runtime-required config key is documented in .env.example", () => {
    const runtimeRequired = EXPECTED_CONFIG_ENV_KEYS.filter(
      (key) => !(PLATFORM_INJECTED_ENV_KEYS as readonly string[]).includes(key),
    );
    const documented = parseEnvExampleKeys(readRepoFile(".env.example"));

    // No duplicates, exact documented set, and removed keys stay removed.
    expect(new Set(documented).size).toBe(documented.length);
    expect([...documented].sort()).toEqual([...EXPECTED_DOCUMENTED_ENV_KEYS]);
    for (const removed of REMOVED_UNREAD_ENV_KEYS) {
      expect(documented, removed).not.toContain(removed);
      expect(EXPECTED_CONFIG_ENV_KEYS, removed).not.toContain(removed);
    }

    // Platform-injected keys are the only config readers exempt from
    // documentation; everything else documented must be a runtime reader.
    for (const injected of PLATFORM_INJECTED_ENV_KEYS) {
      expect(EXPECTED_CONFIG_ENV_KEYS).toContain(injected);
      expect(documented, injected).not.toContain(injected);
    }
    const documentedRuntimeKeys = [...documented]
      .filter(
        (key) =>
          !(NON_RUNTIME_DOCUMENTED_ENV_KEYS as readonly string[]).includes(key),
      )
      .sort();
    expect(documentedRuntimeKeys).toEqual([...runtimeRequired].sort());
  });

  test("every documented key is read in convex/src/shared (deploy CLI key excepted)", () => {
    const corpus = productionSourceCorpus();

    for (const key of EXPECTED_DOCUMENTED_ENV_KEYS) {
      if (key === "CONVEX_DEPLOY_KEY") continue;
      if (key === "DISABLE_SCHEDULED_EMAILS") continue;
      expect(hasEnvReader(corpus, key), `${key} reader`).toBe(true);
    }

    // The deploy CLI key is consumed by CI workflows, not app code.
    const workflowCorpus = [
      readRepoFile(".github/workflows/deploy.yml"),
      readRepoFile(".github/workflows/preview.yml"),
    ].join("\n");
    expect(hasWord(workflowCorpus, "CONVEX_DEPLOY_KEY")).toBe(true);

    // DISABLE_SCHEDULED_EMAILS is the other explicit exception: verify it
    // in the test harness files that install it (not by walking test/, which
    // would self-match this inventory), and keep it out of production
    // readers until/unless app code starts consuming it.
    const harnessCorpus = [
      readRepoFile("test/testEnv.ts"),
      readRepoFile("test/helper.ts"),
    ].join("\n");
    expect(hasEnvReader(harnessCorpus, "DISABLE_SCHEDULED_EMAILS")).toBe(true);
    expect(hasEnvReader(corpus, "DISABLE_SCHEDULED_EMAILS")).toBe(false);
  });

  test("removed unread keys have no production reader", () => {
    const corpus = productionSourceCorpus();
    for (const removed of REMOVED_UNREAD_ENV_KEYS) {
      expect(hasEnvReader(corpus, removed), removed).toBe(false);
    }
  });
});
