// Stateful model test for moderation task leases, retries, supersession,
// visibility gating, and retention purge. Generated action sequences drive
// the real moderationQueue internal mutations / retry endpoint and compare
// every persisted field against a pure reference model.
//
// Time is controlled through Vitest fake timers (`vi.setSystemTime`) so the
// service's internal Date.now() reads (failure backoff, retry, purge cutoff)
// stay deterministic and no worker timers are ever advanced.
import * as fc from "fast-check";
import { describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { MODERATION_RETRY_DELAYS_MS } from "../convex/lib/moderationState";
import { setupUsers } from "./helper";
import { withEnv } from "./testEnv";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type TaskStatus = Doc<"moderationTasks">["status"];
type TargetStatus = NonNullable<Doc<"eventTypes">["moderationStatus"]>;

type TaskModel = {
  id: Id<"moderationTasks">;
  creationTime: number;
  status: TaskStatus;
  attempts: number;
  nextAttemptAt: number;
  leaseUntil: number | undefined;
  previousLeaseUntil: number | undefined;
  texts: string[];
  categories: string | undefined;
  lastError: string | undefined;
};

type TargetModel = {
  moderationStatus: TargetStatus;
  moderationTaskId: Id<"moderationTasks"> | undefined;
  moderationCategory: string | undefined;
  description: string;
};

type Op =
  | { kind: "enqueue"; nonce: number }
  | { kind: "claim"; taskRef: number; leaseMs: number }
  | { kind: "advance"; delta: number }
  | {
      kind: "apply";
      taskRef: number;
      token: "valid" | "stale";
      flagged: boolean;
      category: string;
    }
  | { kind: "fail"; taskRef: number; token: "valid" | "stale"; error: string }
  | { kind: "attemptFailure"; taskRef: number; error: string }
  | { kind: "retry" }
  | { kind: "purge"; maxAgeMs: number };

const TERMINAL_TASK_STATUSES = new Set<TaskStatus>([
  "clean",
  "flagged",
  "failed",
  "superseded",
]);

const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("enqueue" as const),
      nonce: fc.integer({ min: 1, max: 9 }),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("claim" as const),
      taskRef: fc.integer({ min: 0, max: 7 }),
      leaseMs: fc.constantFrom(5_000, 30_000, 60_000),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("advance" as const),
      delta: fc.constantFrom(1_000, 5_000, 30_000, 120_000),
    }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("apply" as const),
      taskRef: fc.integer({ min: 0, max: 7 }),
      token: fc.constantFrom("valid" as const, "stale" as const),
      flagged: fc.boolean(),
      category: fc.constantFrom("", "violence", "harassment"),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("fail" as const),
      taskRef: fc.integer({ min: 0, max: 7 }),
      token: fc.constantFrom("valid" as const, "stale" as const),
      error: fc.constantFrom("provider-timeout", "provider-500", "bad-output"),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("attemptFailure" as const),
      taskRef: fc.integer({ min: 0, max: 7 }),
      error: fc.constantFrom("provider-timeout", "provider-500", "bad-output"),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant("retry" as const) }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("purge" as const),
      maxAgeMs: fc.constantFrom(0, 60_000, 5_000_000),
    }),
  },
);

const opsArb = fc.array(opArb, { minLength: 6, maxLength: 18 });

// Every action advances the clock by at least 7s so the staff retry token
// bucket (10/min, capacity 5) refills between retries; explicit `advance`
// actions still exercise lease expiry and retry backoff boundaries.
const ACTION_TICK_MS = 7_000;
const LEASE_RETRY_DELAYS = MODERATION_RETRY_DELAYS_MS;

function expectRejects(
  promise: Promise<unknown>,
  pattern: RegExp,
  label: string,
): Promise<void> {
  return promise.then(
    () => {
      throw new Error(`${label}: expected rejection ${pattern}`);
    },
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (!pattern.test(message)) {
        throw new Error(
          `${label}: expected ${pattern.source}, got: ${message}`,
        );
      }
    },
  );
}

async function taskDocsForTarget(
  ctx: Ctx,
  targetId: string,
): Promise<Array<Doc<"moderationTasks">>> {
  const rows = await ctx.t.run(async (c) => {
    const indexed = await c.db
      .query("moderationTasks")
      .withIndex("by_target_status", (q) =>
        q.eq("targetType", "eventType").eq("targetId", targetId),
      )
      .collect();
    return indexed;
  });
  return rows.sort(
    (a, b) =>
      a._creationTime - b._creationTime ||
      (a._id < b._id ? -1 : a._id > b._id ? 1 : 0),
  );
}

describe("stateful moderation lease model (fast-check)", () => {
  test("generated enqueue/claim/apply/fail/retry/purge traces obey the lease state machine", async () => {
    expect(MODERATION_RETRY_DELAYS_MS).toEqual([30_000, 120_000]);
    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_TEXT: undefined,
        ALLOW_UNMODERATED_FILES: undefined,
      },
      async () => {
        vi.useFakeTimers();
        try {
          const ctx = await setupUsers();
          const { organizationId } = await ctx.tMaker.mutation(
            api.identity.organizations.createOrganization,
            {
              name: "Stateful Moderation Lease Lab",
              slug: "stateful-moderation-lease-lab",
            },
          );

          // Monotonic per-run bases keep purge retention windows meaningful
          // across fast-check runs (and shrinking replays) while the shared
          // org accumulates independent targets.
          let nextRunBase = 1_800_000_000_000;
          let nextRunId = 0;
          const coverage = {
            duplicateClaimRejected: 0,
            expiredLeaseReclaimed: 0,
            staleLeaseRejected: 0,
            expiredLeaseRejected: 0,
            cleanApplied: 0,
            flaggedApplied: 0,
            failureRetry: 0,
            failureExhausted: 0,
            superseded: 0,
            staleAppliedIgnored: 0,
            retried: 0,
            purgedTasks: 0,
          };

          await fc.assert(
            fc.property(opsArb, async (ops) => {
              const runId = nextRunId++;
              let clock = nextRunBase;
              nextRunBase += 10_000_000;
              vi.setSystemTime(clock);

              const name = `Stateful Moderation ${runId}`;
              const slug = `stateful-moderation-${runId}`;
              const initialDescription = `desc-${runId}-v0`;
              const created = await ctx.tMaker.mutation(
                api.events.eventTypes.createEventType,
                {
                  organizationId,
                  name,
                  slug,
                  description: initialDescription,
                  timeZone: "Asia/Manila",
                  durationMinutes: 60,
                  capacity: 5,
                },
              );
              const targetId = created.eventTypeId as string;

              const initialTasks = await taskDocsForTarget(ctx, targetId);
              expect(initialTasks).toHaveLength(1);
              const initialTask = initialTasks[0];
              if (!initialTask)
                throw new Error("initial moderation task missing");
              expect(initialTask).toMatchObject({
                status: "pending",
                attempts: 0,
                texts: [name, initialDescription],
              });

              let modelTasks: Array<TaskModel> = [
                {
                  id: initialTask._id,
                  creationTime: initialTask._creationTime,
                  status: "pending",
                  attempts: 0,
                  nextAttemptAt: initialTask.nextAttemptAt,
                  leaseUntil: undefined,
                  previousLeaseUntil: undefined,
                  texts: [name, initialDescription],
                  categories: undefined,
                  lastError: undefined,
                },
              ];
              const modelTarget: TargetModel = {
                moderationStatus: "pending",
                moderationTaskId: initialTask._id,
                moderationCategory: undefined,
                description: initialDescription,
              };

              const pickTask = (ref: number): TaskModel => {
                const task = modelTasks[ref % modelTasks.length];
                if (!task) throw new Error("no moderation task to select");
                return task;
              };

              const tokenFor = (
                task: TaskModel,
                kind: "valid" | "stale",
              ): number => {
                if (kind === "valid") {
                  return task.leaseUntil ?? task.previousLeaseUntil ?? 0;
                }
                if (
                  task.previousLeaseUntil !== undefined &&
                  task.previousLeaseUntil !== task.leaseUntil
                ) {
                  return task.previousLeaseUntil;
                }
                return task.leaseUntil !== undefined ? task.leaseUntil + 1 : 1;
              };

              const assertConsistent = async (where: string) => {
                const target = await ctx.t.run((c) =>
                  c.db.get("eventTypes", created.eventTypeId),
                );
                if (!target) {
                  throw new Error(`${where}: target disappeared`);
                }
                expect(
                  {
                    moderationStatus: target.moderationStatus,
                    moderationTaskId: target.moderationTaskId,
                    moderationCategory: target.moderationCategory,
                    description: target.description,
                  },
                  `${where}: target state`,
                ).toEqual(modelTarget);

                const docs = await taskDocsForTarget(ctx, targetId);
                expect(
                  docs.map((d) => d._id),
                  `${where}: task set/order`,
                ).toEqual(modelTasks.map((m) => m.id));
                const modelById = new Map(modelTasks.map((m) => [m.id, m]));
                for (const doc of docs) {
                  const m = modelById.get(doc._id);
                  if (!m) throw new Error(`${where}: unexpected task`);
                  expect(
                    {
                      status: doc.status,
                      attempts: doc.attempts,
                      nextAttemptAt: doc.nextAttemptAt,
                      leaseUntil: doc.leaseUntil,
                      texts: doc.texts,
                      categories: doc.categories,
                      lastError: doc.lastError,
                    },
                    `${where}: task ${m.id} state`,
                  ).toEqual({
                    status: m.status,
                    attempts: m.attempts,
                    nextAttemptAt: m.nextAttemptAt,
                    leaseUntil: m.leaseUntil,
                    texts: m.texts,
                    categories: m.categories,
                    lastError: m.lastError,
                  });
                  expect(
                    doc._creationTime,
                    `${where}: task ${m.id} creation time`,
                  ).toBe(m.creationTime);
                  if (m.status !== "pending") {
                    expect(
                      doc.texts,
                      `${where}: terminal task ${m.id} texts cleared`,
                    ).toEqual([]);
                    expect(
                      doc.leaseUntil,
                      `${where}: terminal task ${m.id} lease cleared`,
                    ).toBeUndefined();
                  } else {
                    expect(
                      doc.texts,
                      `${where}: pending task holds current target texts`,
                    ).toEqual([name, modelTarget.description]);
                  }
                }

                // At most one pending task (and therefore at most one active
                // lease) can exist per target under this state machine.
                const pending = docs.filter((d) => d.status === "pending");
                expect(
                  pending.length,
                  `${where}: at most one pending task per target`,
                ).toBeLessThanOrEqual(1);
                const activeLeases = pending.filter(
                  (d) => d.leaseUntil !== undefined && d.leaseUntil > clock,
                );
                expect(
                  activeLeases.length,
                  `${where}: at most one active lease per target`,
                ).toBeLessThanOrEqual(1);
                if (pending.length === 0) {
                  expect(
                    docs.some(
                      (d) => d.leaseUntil !== undefined && d.leaseUntil > clock,
                    ),
                    `${where}: no active lease without pending task`,
                  ).toBe(false);
                }
                for (const doc of docs) {
                  if (doc.status === "pending") continue;
                  expect(
                    TERMINAL_TASK_STATUSES.has(doc.status),
                    `${where}: non-pending status terminal`,
                  ).toBe(true);
                }

                // The public visibility gate is the strict clean-only gate.
                const publicDoc = await ctx.t.query(
                  api.publishing.discovery.getPublicEventType,
                  { slug },
                );
                expect(
                  publicDoc !== null,
                  `${where}: public visibility for ${String(modelTarget.moderationStatus)}`,
                ).toBe(modelTarget.moderationStatus === "clean");
              };

              await assertConsistent("init");

              const knownIds = new Set<string>(modelTasks.map((m) => m.id));
              for (const [index, op] of ops.entries()) {
                const where = `${JSON.stringify(op)}@${index}`;
                clock += ACTION_TICK_MS;
                vi.setSystemTime(clock);

                if (op.kind === "enqueue") {
                  const newDescription = `desc-${runId}-v${index}-${op.nonce}`;
                  await ctx.tMaker.mutation(
                    api.events.eventTypes.updateEventType,
                    {
                      organizationId,
                      eventTypeId: created.eventTypeId,
                      description: newDescription,
                    },
                  );
                  for (const task of modelTasks) {
                    if (task.status === "pending" || task.status === "failed") {
                      coverage.superseded++;
                      task.status = "superseded";
                      task.texts = [];
                      task.leaseUntil = undefined;
                      task.lastError = undefined;
                    }
                  }
                  modelTarget.description = newDescription;
                  const docs = await taskDocsForTarget(ctx, targetId);
                  const createdDocs = docs.filter((d) => !knownIds.has(d._id));
                  expect(
                    createdDocs.length,
                    `${where}: exactly one fresh task`,
                  ).toBe(1);
                  const fresh = createdDocs[0];
                  if (!fresh) throw new Error("fresh moderation task missing");
                  expect(
                    fresh._creationTime,
                    `${where}: fresh task created at clock`,
                  ).toBe(clock);
                  knownIds.add(fresh._id);
                  modelTasks.push({
                    id: fresh._id,
                    creationTime: fresh._creationTime,
                    status: "pending",
                    attempts: 0,
                    nextAttemptAt: clock,
                    leaseUntil: undefined,
                    previousLeaseUntil: undefined,
                    texts: [name, newDescription],
                    categories: undefined,
                    lastError: undefined,
                  });
                  modelTarget.moderationStatus = "pending";
                  modelTarget.moderationTaskId = fresh._id;
                  modelTarget.moderationCategory = undefined;
                } else if (op.kind === "claim") {
                  if (modelTasks.length === 0) {
                    await assertConsistent(where);
                    continue;
                  }
                  const task = pickTask(op.taskRef);
                  const expectedClaimed =
                    task.status === "pending" &&
                    task.nextAttemptAt <= clock &&
                    !(task.leaseUntil !== undefined && task.leaseUntil > clock);
                  if (
                    task.status === "pending" &&
                    task.leaseUntil !== undefined &&
                    task.leaseUntil > clock
                  ) {
                    coverage.duplicateClaimRejected++;
                  }
                  if (
                    task.status === "pending" &&
                    task.leaseUntil !== undefined &&
                    task.leaseUntil <= clock
                  ) {
                    coverage.expiredLeaseReclaimed++;
                  }
                  const result = await ctx.t.mutation(
                    internal.content.moderationQueue.claimModerationTask,
                    { taskId: task.id, now: clock, leaseMs: op.leaseMs },
                  );
                  expect(result.claimed, `${where}: claim outcome`).toBe(
                    expectedClaimed,
                  );
                  if (result.claimed) {
                    const leaseUntil = clock + op.leaseMs;
                    expect(result.leaseUntil, `${where}: lease deadline`).toBe(
                      leaseUntil,
                    );
                    expect(result.task.leaseUntil).toBe(leaseUntil);
                    task.previousLeaseUntil = task.leaseUntil;
                    task.leaseUntil = leaseUntil;
                  }
                } else if (op.kind === "advance") {
                  clock += op.delta;
                  vi.setSystemTime(clock);
                } else if (op.kind === "apply") {
                  if (modelTasks.length === 0) {
                    await assertConsistent(where);
                    continue;
                  }
                  const task = pickTask(op.taskRef);
                  const token = tokenFor(task, op.token);
                  if (task.status === "pending") {
                    if (
                      task.leaseUntil === undefined ||
                      token !== task.leaseUntil
                    ) {
                      coverage.staleLeaseRejected++;
                      await expectRejects(
                        ctx.t.mutation(
                          internal.content.moderationQueue
                            .applyModerationTaskResult,
                          {
                            taskId: task.id,
                            flagged: op.flagged,
                            categories: op.category,
                            leaseUntil: token,
                          },
                        ),
                        /stale/i,
                        `${where}: apply with stale lease`,
                      );
                    } else if (task.leaseUntil <= clock) {
                      coverage.expiredLeaseRejected++;
                      await expectRejects(
                        ctx.t.mutation(
                          internal.content.moderationQueue
                            .applyModerationTaskResult,
                          {
                            taskId: task.id,
                            flagged: op.flagged,
                            categories: op.category,
                            leaseUntil: token,
                          },
                        ),
                        /expired/i,
                        `${where}: apply with expired lease`,
                      );
                    } else {
                      const status = op.flagged ? "flagged" : "clean";
                      if (op.flagged) coverage.flaggedApplied++;
                      else coverage.cleanApplied++;
                      const applied = modelTarget.moderationTaskId === task.id;
                      const result = await ctx.t.mutation(
                        internal.content.moderationQueue
                          .applyModerationTaskResult,
                        {
                          taskId: task.id,
                          flagged: op.flagged,
                          categories: op.category,
                          leaseUntil: token,
                        },
                      );
                      expect(result, `${where}: apply result`).toEqual({
                        applied,
                      });
                      task.status = status;
                      task.categories = op.category;
                      task.texts = [];
                      task.leaseUntil = undefined;
                      task.lastError = undefined;
                      task.attempts = 0;
                      if (applied) {
                        modelTarget.moderationStatus = status;
                        modelTarget.moderationCategory = op.flagged
                          ? op.category || undefined
                          : undefined;
                      }
                    }
                  } else {
                    coverage.staleAppliedIgnored++;
                    const result = await ctx.t.mutation(
                      internal.content.moderationQueue
                        .applyModerationTaskResult,
                      {
                        taskId: task.id,
                        flagged: op.flagged,
                        categories: op.category,
                        leaseUntil: token,
                      },
                    );
                    expect(result, `${where}: terminal apply ignored`).toEqual({
                      applied: false,
                    });
                  }
                } else if (op.kind === "fail") {
                  if (modelTasks.length === 0) {
                    await assertConsistent(where);
                    continue;
                  }
                  const task = pickTask(op.taskRef);
                  const token = tokenFor(task, op.token);
                  if (task.status !== "pending") {
                    const result = await ctx.t.mutation(
                      internal.content.moderationQueue.recordModerationFailure,
                      { taskId: task.id, error: op.error, leaseUntil: token },
                    );
                    expect(
                      result,
                      `${where}: terminal failure ignored`,
                    ).toEqual({ attempts: task.attempts, status: task.status });
                  } else if (
                    task.leaseUntil === undefined ||
                    token !== task.leaseUntil
                  ) {
                    coverage.staleLeaseRejected++;
                    await expectRejects(
                      ctx.t.mutation(
                        internal.content.moderationQueue
                          .recordModerationFailure,
                        { taskId: task.id, error: op.error, leaseUntil: token },
                      ),
                      /stale/i,
                      `${where}: failure with stale lease`,
                    );
                  } else if (task.leaseUntil <= clock) {
                    coverage.expiredLeaseRejected++;
                    await expectRejects(
                      ctx.t.mutation(
                        internal.content.moderationQueue
                          .recordModerationFailure,
                        { taskId: task.id, error: op.error, leaseUntil: token },
                      ),
                      /expired/i,
                      `${where}: failure with expired lease`,
                    );
                  } else {
                    const attempts = task.attempts + 1;
                    const nextAttemptAt =
                      attempts >= 3
                        ? task.nextAttemptAt
                        : clock + LEASE_RETRY_DELAYS[attempts === 1 ? 0 : 1];
                    const result = await ctx.t.mutation(
                      internal.content.moderationQueue.recordModerationFailure,
                      { taskId: task.id, error: op.error, leaseUntil: token },
                    );
                    expect(result, `${where}: failure result`).toEqual({
                      attempts,
                      status: attempts >= 3 ? "failed" : "pending",
                    });
                    task.attempts = attempts;
                    task.lastError = op.error;
                    task.leaseUntil = undefined;
                    if (attempts >= 3) {
                      coverage.failureExhausted++;
                      task.status = "failed";
                      task.texts = [];
                      if (modelTarget.moderationTaskId === task.id) {
                        modelTarget.moderationStatus = "failed";
                        modelTarget.moderationCategory = undefined;
                      }
                    } else {
                      coverage.failureRetry++;
                      expect(
                        nextAttemptAt,
                        `${where}: backoff monotonic over prior schedule`,
                      ).toBeGreaterThanOrEqual(task.nextAttemptAt);
                      task.nextAttemptAt = nextAttemptAt;
                    }
                  }
                } else if (op.kind === "attemptFailure") {
                  if (modelTasks.length === 0) {
                    await assertConsistent(where);
                    continue;
                  }
                  const task = pickTask(op.taskRef);
                  if (task.status !== "pending") {
                    const result = await ctx.t.mutation(
                      internal.content.moderationQueue.recordModerationFailure,
                      {
                        taskId: task.id,
                        error: op.error,
                        leaseUntil: tokenFor(task, "valid"),
                      },
                    );
                    expect(
                      result,
                      `${where}: terminal failure ignored`,
                    ).toEqual({ attempts: task.attempts, status: task.status });
                  } else {
                    if (
                      task.leaseUntil !== undefined &&
                      task.leaseUntil > clock
                    ) {
                      clock = task.leaseUntil;
                      vi.setSystemTime(clock);
                    }
                    if (task.nextAttemptAt > clock) {
                      clock = task.nextAttemptAt;
                      vi.setSystemTime(clock);
                    }
                    const claimed = await ctx.t.mutation(
                      internal.content.moderationQueue.claimModerationTask,
                      { taskId: task.id, now: clock, leaseMs: 30_000 },
                    );
                    expect(
                      claimed.claimed,
                      `${where}: due task claim for failure`,
                    ).toBe(true);
                    if (!claimed.claimed) {
                      throw new Error(`${where}: claim unexpectedly failed`);
                    }
                    const leaseUntil = claimed.leaseUntil;
                    expect(leaseUntil).toBe(clock + 30_000);
                    task.previousLeaseUntil = task.leaseUntil;
                    task.leaseUntil = leaseUntil;
                    const attempts = task.attempts + 1;
                    const expectedNextAttemptAt =
                      attempts >= 3
                        ? task.nextAttemptAt
                        : clock + LEASE_RETRY_DELAYS[attempts === 1 ? 0 : 1];
                    const result = await ctx.t.mutation(
                      internal.content.moderationQueue.recordModerationFailure,
                      { taskId: task.id, error: op.error, leaseUntil },
                    );
                    expect(result, `${where}: failure result`).toEqual({
                      attempts,
                      status: attempts >= 3 ? "failed" : "pending",
                    });
                    const persistedAfterFailure = await ctx.t.run((c) =>
                      c.db.get("moderationTasks", task.id),
                    );
                    expect(
                      persistedAfterFailure?.nextAttemptAt,
                      `${where}: persisted nextAttemptAt matches backoff schedule`,
                    ).toBe(expectedNextAttemptAt);
                    task.attempts = attempts;
                    task.lastError = op.error;
                    task.leaseUntil = undefined;
                    if (attempts >= 3) {
                      coverage.failureExhausted++;
                      task.status = "failed";
                      task.texts = [];
                      if (modelTarget.moderationTaskId === task.id) {
                        modelTarget.moderationStatus = "failed";
                        modelTarget.moderationCategory = undefined;
                      }
                    } else {
                      coverage.failureRetry++;
                      task.nextAttemptAt = expectedNextAttemptAt;
                    }
                  }
                } else if (op.kind === "retry") {
                  const targetEligible =
                    modelTarget.moderationStatus === "failed" ||
                    modelTarget.moderationStatus === "pending";
                  const activeLease = modelTasks.some(
                    (task) =>
                      task.status === "pending" &&
                      task.leaseUntil !== undefined &&
                      task.leaseUntil > clock,
                  );
                  if (!targetEligible) {
                    await expectRejects(
                      ctx.tMaker.mutation(
                        api.content.moderationQueue.retryTargetModeration,
                        {
                          organizationId,
                          targetType: "eventType",
                          targetId,
                        },
                      ),
                      /Only pending or failed moderation targets/,
                      `${where}: retry clean/flagged target`,
                    );
                  } else if (activeLease) {
                    await expectRejects(
                      ctx.tMaker.mutation(
                        api.content.moderationQueue.retryTargetModeration,
                        {
                          organizationId,
                          targetType: "eventType",
                          targetId,
                        },
                      ),
                      /currently leased/i,
                      `${where}: retry under active lease`,
                    );
                  } else {
                    coverage.retried++;
                    const preferred = modelTasks.find(
                      (task) =>
                        task.id === modelTarget.moderationTaskId &&
                        (task.status === "pending" || task.status === "failed"),
                    );
                    const candidates = modelTasks
                      .filter(
                        (task) =>
                          task.status === "pending" || task.status === "failed",
                      )
                      .sort(
                        (a, b) =>
                          b.creationTime - a.creationTime ||
                          (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
                      );
                    const selected = preferred ?? candidates[0];
                    const result = await ctx.tMaker.mutation(
                      api.content.moderationQueue.retryTargetModeration,
                      {
                        organizationId,
                        targetType: "eventType",
                        targetId,
                      },
                    );
                    let retriedTask = selected;
                    const previousIds = new Set(
                      modelTasks.map((task) => task.id),
                    );
                    if (selected) {
                      for (const task of modelTasks) {
                        if (
                          task.id !== selected.id &&
                          (task.status === "pending" ||
                            task.status === "failed")
                        ) {
                          coverage.superseded++;
                          task.status = "superseded";
                          task.texts = [];
                          task.leaseUntil = undefined;
                          task.lastError = undefined;
                        }
                      }
                      selected.status = "pending";
                      selected.attempts = 0;
                      selected.nextAttemptAt = clock;
                      selected.leaseUntil = undefined;
                      selected.lastError = undefined;
                      selected.categories = undefined;
                      selected.texts = [name, modelTarget.description];
                    } else {
                      const docs = await taskDocsForTarget(ctx, targetId);
                      const freshDoc = docs.find(
                        (d) => !previousIds.has(d._id),
                      );
                      if (!freshDoc) {
                        throw new Error(`${where}: fresh retry task missing`);
                      }
                      knownIds.add(freshDoc._id);
                      retriedTask = {
                        id: freshDoc._id,
                        creationTime: freshDoc._creationTime,
                        status: "pending",
                        attempts: 0,
                        nextAttemptAt: clock,
                        leaseUntil: undefined,
                        previousLeaseUntil: undefined,
                        texts: [name, modelTarget.description],
                        categories: undefined,
                        lastError: undefined,
                      };
                      modelTasks.push(retriedTask);
                    }
                    if (!retriedTask) {
                      throw new Error(`${where}: retry returned no task`);
                    }
                    expect(result, `${where}: retry result`).toEqual({
                      taskId: retriedTask.id,
                    });
                    modelTarget.moderationStatus = "pending";
                    modelTarget.moderationTaskId = retriedTask.id;
                    modelTarget.moderationCategory = undefined;
                  }
                } else {
                  const result = await ctx.t.mutation(
                    internal.content.moderationQueue.purgeModerationTasks,
                    { maxAgeMs: op.maxAgeMs, limit: 1_000 },
                  );
                  const cutoff = clock - op.maxAgeMs;
                  const purged = modelTasks.filter(
                    (task) =>
                      TERMINAL_TASK_STATUSES.has(task.status) &&
                      task.creationTime < cutoff,
                  );
                  const purgedIds = new Set(purged.map((task) => task.id));
                  coverage.purgedTasks += purged.length;
                  expect(
                    result.deleted,
                    `${where}: purge deletes at least this run's expired rows`,
                  ).toBeGreaterThanOrEqual(purgedIds.size);
                  // Verify every expired task was physically deleted from DB
                  // while every non-expired model task survived untouched.
                  for (const id of purgedIds) {
                    expect(
                      await ctx.t.run((c) => c.db.get("moderationTasks", id)),
                      `${where}: purged task ${id} removed from DB`,
                    ).toBeNull();
                  }
                  modelTasks = modelTasks.filter(
                    (task) => !purgedIds.has(task.id),
                  );
                  for (const surviving of modelTasks) {
                    expect(
                      await ctx.t.run((c) =>
                        c.db.get("moderationTasks", surviving.id),
                      ),
                      `${where}: surviving task ${surviving.id} preserved in DB`,
                    ).not.toBeNull();
                  }
                  if (
                    modelTarget.moderationTaskId !== undefined &&
                    purgedIds.has(modelTarget.moderationTaskId)
                  ) {
                    modelTarget.moderationTaskId = undefined;
                  }
                }

                await assertConsistent(where);
              }
            }),
            {
              seed: 20261225,
              numRuns: 60,
            },
          );

          // Fixed seed + fixed numRuns make these coverage assertions
          // deterministic: they fail if the generated traces stop exercising
          // the critical lease/retry/supersede/purge branches.
          expect(coverage.duplicateClaimRejected).toBeGreaterThan(0);
          expect(coverage.expiredLeaseReclaimed).toBeGreaterThan(0);
          expect(coverage.staleLeaseRejected).toBeGreaterThan(0);
          expect(coverage.expiredLeaseRejected).toBeGreaterThan(0);
          expect(coverage.cleanApplied).toBeGreaterThan(0);
          expect(coverage.flaggedApplied).toBeGreaterThan(0);
          expect(coverage.failureRetry).toBeGreaterThan(0);
          expect(coverage.failureExhausted).toBeGreaterThan(0);
          expect(coverage.superseded).toBeGreaterThan(0);
          expect(coverage.staleAppliedIgnored).toBeGreaterThan(0);
          expect(coverage.retried).toBeGreaterThan(0);
          expect(coverage.purgedTasks).toBeGreaterThan(0);
        } finally {
          vi.useRealTimers();
        }
      },
    );
  }, 60_000);
});
