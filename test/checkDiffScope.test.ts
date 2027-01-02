import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

type DiffEntry = {
  path: string;
  status: string;
  added: number;
  deleted: number;
};

type ScopeReport = {
  ok: boolean;
  metrics: {
    activeFiles: number;
    deletedFiles: number;
    ignoredFiles: number;
    prodAdded: number;
    prodDeleted: number;
    prodNetLoc: number;
    testAdded: number;
    testDeleted: number;
    contexts: string[];
    modifiedExistingTests: string[];
    newAbstractions: string[];
    testAssertionChurn: boolean;
  };
  violations: string[];
  warnings: string[];
};

type CheckDiffScopeModule = {
  analyzeDiffEntries(
    entries: DiffEntry[],
    limits?: { maxFiles?: number; maxNetLoc?: number; maxContexts?: number },
  ): ScopeReport;
  parseNameStatusZ(raw: string): Map<string, string>;
  parseNumstatZ(raw: string, statuses: Map<string, string>): DiffEntry[];
};

const SCRIPT_PATH = path.resolve(process.cwd(), "scripts/check-diff-scope.mjs");
const tempDirs: string[] = [];
let scopeTool: CheckDiffScopeModule;

beforeAll(async () => {
  scopeTool = (await import(
    /* @vite-ignore */ pathToFileURL(SCRIPT_PATH).href
  )) as CheckDiffScopeModule;
});

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("check-diff-scope analysis", () => {
  test("passes a focused single-context vertical slice with new tests", () => {
    const report = scopeTool.analyzeDiffEntries([
      {
        path: "convex/bookings/service/bookingsManage.ts",
        status: "M",
        added: 40,
        deleted: 15,
      },
      {
        path: "src/components/admin/bookings/booking-detail.tsx",
        status: "M",
        added: 20,
        deleted: 5,
      },
      {
        path: "test/bookingsSlice.test.ts",
        status: "A",
        added: 80,
        deleted: 0,
      },
      {
        path: "convex/_generated/api.d.ts",
        status: "M",
        added: 300,
        deleted: 300,
      },
      { path: "bun.lock", status: "M", added: 900, deleted: 200 },
    ]);

    expect(report.ok).toBe(true);
    expect(report.violations).toEqual([]);
    expect(report.warnings).toEqual([]);
    expect(report.metrics.activeFiles).toBe(3);
    expect(report.metrics.ignoredFiles).toBe(2);
    expect(report.metrics.prodNetLoc).toBe(40);
    expect(report.metrics.contexts).toEqual(["bookings"]);
  });

  test("exempts the dev dummy-data seeder from bounded-context counting but not LOC", () => {
    const report = scopeTool.analyzeDiffEntries([
      {
        path: "convex/admin/dummyData.ts",
        status: "M",
        added: 20,
        deleted: 5,
      },
      {
        path: "convex/bookings/service/a.ts",
        status: "M",
        added: 10,
        deleted: 0,
      },
    ]);

    expect(report.ok).toBe(true);
    expect(report.metrics.contexts).toEqual(["bookings"]);
    expect(report.metrics.prodNetLoc).toBe(25);
  });

  test("never penalizes pure deletions even across many files", () => {
    const deletions: DiffEntry[] = Array.from({ length: 25 }, (_, index) => ({
      path: `convex/bookings/service/dead_${index}.ts`,
      status: "D",
      added: 0,
      deleted: 120,
    }));

    const report = scopeTool.analyzeDiffEntries(deletions);

    expect(report.ok).toBe(true);
    expect(report.metrics.activeFiles).toBe(0);
    expect(report.metrics.deletedFiles).toBe(25);
    expect(report.metrics.prodNetLoc).toBe(-3000);
    expect(report.metrics.contexts).toEqual([]);
  });

  test("flags blast-radius violations across files, net LOC, and bounded contexts", () => {
    const report = scopeTool.analyzeDiffEntries(
      [
        {
          path: "convex/bookings/service/a.ts",
          status: "M",
          added: 350,
          deleted: 10,
        },
        {
          path: "convex/events/service/b.ts",
          status: "M",
          added: 250,
          deleted: 0,
        },
        { path: "src/a.ts", status: "M", added: 10, deleted: 0 },
      ],
      { maxFiles: 2, maxNetLoc: 500, maxContexts: 1 },
    );

    expect(report.ok).toBe(false);
    expect(report.violations).toEqual([
      expect.stringMatching(/changed files 3 exceeds budget 2/),
      expect.stringMatching(/net production LOC \+600/),
      expect.stringMatching(/touches 2 bounded contexts \(bookings, events\)/),
    ]);
  });

  test("warns on existing-test assertion churn and new shared/lib abstractions", () => {
    const report = scopeTool.analyzeDiffEntries([
      { path: "convex/lib/newCodec.ts", status: "A", added: 90, deleted: 0 },
      { path: "shared/newEngine.ts", status: "A", added: 60, deleted: 0 },
      {
        path: "test/bookings.test.ts",
        status: "M",
        added: 12,
        deleted: 8,
      },
      {
        path: "test/appendOnly.test.ts",
        status: "M",
        added: 25,
        deleted: 0,
      },
    ]);

    expect(report.ok).toBe(true);
    expect(report.metrics.testAssertionChurn).toBe(true);
    expect(report.metrics.modifiedExistingTests).toEqual([
      "test/bookings.test.ts",
    ]);
    expect(report.metrics.newAbstractions).toEqual([
      "convex/lib/newCodec.ts",
      "shared/newEngine.ts",
    ]);
    expect(report.warnings).toHaveLength(2);
  });

  test("parses git -z name-status and numstat output including renames", () => {
    const statuses = scopeTool.parseNameStatusZ(
      "M\0src/a.ts\0R100\0src/old.ts\0src/new.ts\0A\0shared/x.ts\0",
    );
    const entries = scopeTool.parseNumstatZ(
      "10\t2\tsrc/a.ts\0" +
        "3\t1\t\0src/old.ts\0src/new.ts\0" +
        "-\t-\tpublic/logo.png\0",
      statuses,
    );

    expect(entries).toEqual([
      { path: "src/a.ts", status: "M", added: 10, deleted: 2 },
      { path: "src/new.ts", status: "R", added: 3, deleted: 1 },
      { path: "public/logo.png", status: "M", added: 0, deleted: 0 },
    ]);
  });

  test("CLI rejects --head without --base", () => {
    const result = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--head", "HEAD"],
      { encoding: "utf8" },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--head requires --base");
  });

  test("CLI strict mode fails over budget and honors explicit --override", () => {
    const repo = mkdtempSync(path.join(tmpdir(), "fablab-scope-cli-"));
    tempDirs.push(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.test"], {
      cwd: repo,
    });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
    mkdirSync(path.join(repo, "convex/bookings/service"), { recursive: true });
    mkdirSync(path.join(repo, "convex/events/service"), { recursive: true });
    writeFileSync(
      path.join(repo, "convex/bookings/service/a.ts"),
      "export const a = 1;\n",
    );
    writeFileSync(
      path.join(repo, "convex/events/service/b.ts"),
      "export const b = 1;\n",
    );
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    writeFileSync(
      path.join(repo, "convex/bookings/service/a.ts"),
      "export const a = 2;\n",
    );
    writeFileSync(
      path.join(repo, "convex/events/service/b.ts"),
      "export const b = 2;\n",
    );

    const strictFail = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "--cwd", repo, "--strict", "--json"],
      { encoding: "utf8" },
    );
    expect(strictFail.status).toBe(1);
    const parsed = JSON.parse(strictFail.stdout) as ScopeReport;
    expect(parsed.ok).toBe(false);
    expect(parsed.metrics.contexts).toEqual(["bookings", "events"]);

    const strictOverride = spawnSync(
      process.execPath,
      [
        SCRIPT_PATH,
        "--cwd",
        repo,
        "--strict",
        "--override",
        "intentional cross-context migration",
      ],
      { encoding: "utf8" },
    );
    expect(strictOverride.status).toBe(0);
    expect(strictOverride.stdout).toContain("OVERRIDDEN");
  });
});
