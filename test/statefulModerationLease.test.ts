// Stateful model test for moderation task leases, retries, supersession,
// visibility gating, and retention purge. Time uses Vitest fake timers so
// internal Date.now() reads stay deterministic without advancing worker timers.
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

const mkTask = (
  id: Id<"moderationTasks">,
  creationTime: number,
  nextAttemptAt: number,
  texts: string[],
): TaskModel => ({
  id,
  creationTime,
  status: "pending",
  attempts: 0,
  nextAttemptAt,
  leaseUntil: undefined,
  previousLeaseUntil: undefined,
  texts,
  categories: undefined,
  lastError: undefined,
});

type TaskState = Pick<
  TaskModel,
  | "status"
  | "attempts"
  | "nextAttemptAt"
  | "leaseUntil"
  | "texts"
  | "categories"
  | "lastError"
>;
const taskState = (x: {
  status: TaskStatus;
  attempts: number;
  nextAttemptAt: number;
  leaseUntil?: number;
  texts: string[];
  categories?: string;
  lastError?: string;
}): TaskState => ({
  status: x.status,
  attempts: x.attempts,
  nextAttemptAt: x.nextAttemptAt,
  leaseUntil: x.leaseUntil,
  texts: x.texts,
  categories: x.categories,
  lastError: x.lastError,
});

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

const taskRefArb = fc.integer({ min: 0, max: 7 });
const tokenArb = fc.constantFrom("valid" as const, "stale" as const);
const errorArb = fc.constantFrom(
  "provider-timeout",
  "provider-500",
  "bad-output",
);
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
      taskRef: taskRefArb,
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
      taskRef: taskRefArb,
      token: tokenArb,
      flagged: fc.boolean(),
      category: fc.constantFrom("", "violence", "harassment"),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("fail" as const),
      taskRef: taskRefArb,
      token: tokenArb,
      error: errorArb,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("attemptFailure" as const),
      taskRef: taskRefArb,
      error: errorArb,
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
// Advance >=7s per action so the staff retry token bucket (10/min, cap 5) refills.
const ACTION_TICK_MS = 7_000;
const LEASE_RETRY_DELAYS = MODERATION_RETRY_DELAYS_MS;

function rej(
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

async function docsFor(
  ctx: Ctx,
  targetId: string,
): Promise<Array<Doc<"moderationTasks">>> {
  const rows = await ctx.t.run((c) =>
    c.db
      .query("moderationTasks")
      .withIndex("by_target_status", (q) =>
        q.eq("targetType", "eventType").eq("targetId", targetId),
      )
      .collect(),
  );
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

          let runBase = 1_800_000_000_000;
          let runIdSeq = 0;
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

          const claim = (
            taskId: Id<"moderationTasks">,
            now: number,
            leaseMs: number,
          ) =>
            ctx.t.mutation(
              internal.content.moderationQueue.claimModerationTask,
              { taskId, now, leaseMs },
            );
          const apply = (
            taskId: Id<"moderationTasks">,
            leaseUntil: number,
            flagged: boolean,
            categories: string,
          ) =>
            ctx.t.mutation(
              internal.content.moderationQueue.applyModerationTaskResult,
              { taskId, flagged, categories, leaseUntil },
            );
          const recFail = (
            taskId: Id<"moderationTasks">,
            leaseUntil: number,
            error: string,
          ) =>
            ctx.t.mutation(
              internal.content.moderationQueue.recordModerationFailure,
              { taskId, error, leaseUntil },
            );

          await fc.assert(
            fc.property(opsArb, async (ops) => {
              const runId = runIdSeq++;
              let clock = runBase;
              runBase += 10_000_000;
              vi.setSystemTime(clock);

              const name = `Stateful Moderation ${runId}`;
              const slug = `stateful-moderation-${runId}`;
              const desc0 = `desc-${runId}-v0`;
              const created = await ctx.tMaker.mutation(
                api.events.eventTypes.createEventType,
                {
                  organizationId,
                  name,
                  slug,
                  description: desc0,
                  timeZone: "Asia/Manila",
                  durationMinutes: 60,
                  capacity: 5,
                },
              );
              const targetId = created.eventTypeId as string;
              const initTasks = await docsFor(ctx, targetId);
              expect(initTasks).toHaveLength(1);
              const task0 = initTasks[0];
              if (!task0) throw new Error("initial moderation task missing");
              expect(task0).toMatchObject({
                status: "pending",
                attempts: 0,
                texts: [name, desc0],
              });

              let tasks: Array<TaskModel> = [
                mkTask(task0._id, task0._creationTime, task0.nextAttemptAt, [
                  name,
                  desc0,
                ]),
              ];
              const targetModel: TargetModel = {
                moderationStatus: "pending",
                moderationTaskId: task0._id,
                moderationCategory: undefined,
                description: desc0,
              };

              const pick = (ref: number): TaskModel => {
                const task = tasks[ref % tasks.length];
                if (!task) throw new Error("no moderation task to select");
                return task;
              };

              const leaseToken = (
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

              const retry = () =>
                ctx.tMaker.mutation(
                  api.content.moderationQueue.retryTargetModeration,
                  { organizationId, targetType: "eventType", targetId },
                );

              const failModel = async (
                task: TaskModel,
                leaseUntil: number,
                error: string,
                w: string,
                verifyPersisted: boolean,
              ) => {
                const attempts = task.attempts + 1;
                const nextAttemptAt =
                  attempts >= 3
                    ? task.nextAttemptAt
                    : clock + LEASE_RETRY_DELAYS[attempts === 1 ? 0 : 1];
                const result = await recFail(task.id, leaseUntil, error);
                expect(result, w).toEqual({
                  attempts,
                  status: attempts >= 3 ? "failed" : "pending",
                });
                if (verifyPersisted) {
                  const persisted = await ctx.t.run((c) =>
                    c.db.get("moderationTasks", task.id),
                  );
                  expect(persisted?.nextAttemptAt, w).toBe(nextAttemptAt);
                }
                task.attempts = attempts;
                task.lastError = error;
                task.leaseUntil = undefined;
                if (attempts >= 3) {
                  coverage.failureExhausted++;
                  task.status = "failed";
                  task.texts = [];
                  if (targetModel.moderationTaskId === task.id) {
                    targetModel.moderationStatus = "failed";
                    targetModel.moderationCategory = undefined;
                  }
                } else {
                  coverage.failureRetry++;
                  if (!verifyPersisted) {
                    expect(nextAttemptAt, w).toBeGreaterThanOrEqual(
                      task.nextAttemptAt,
                    );
                  }
                  task.nextAttemptAt = nextAttemptAt;
                }
              };

              const check = async (w: string) => {
                const target = await ctx.t.run((c) =>
                  c.db.get("eventTypes", created.eventTypeId),
                );
                if (!target) throw new Error(w);
                const {
                  moderationStatus,
                  moderationTaskId,
                  moderationCategory,
                  description,
                } = target;
                expect(
                  {
                    moderationStatus,
                    moderationTaskId,
                    moderationCategory,
                    description,
                  },
                  w,
                ).toEqual(targetModel);

                const docs = await docsFor(ctx, targetId);
                expect(
                  docs.map((d) => d._id),
                  w,
                ).toEqual(tasks.map((m) => m.id));
                const byId = new Map(tasks.map((m) => [m.id, m]));
                for (const doc of docs) {
                  const m = byId.get(doc._id);
                  if (!m) throw new Error(w);
                  expect(taskState(doc), w).toEqual(taskState(m));
                  expect(doc._creationTime, w).toBe(m.creationTime);
                  if (m.status !== "pending") {
                    expect(
                      {
                        texts: doc.texts,
                        leaseUntil: doc.leaseUntil,
                        terminal: TERMINAL_TASK_STATUSES.has(doc.status),
                      },
                      w,
                    ).toEqual({
                      texts: [],
                      leaseUntil: undefined,
                      terminal: true,
                    });
                  } else {
                    expect(doc.texts, w).toEqual([
                      name,
                      targetModel.description,
                    ]);
                  }
                }

                const pending = docs.filter((d) => d.status === "pending");
                expect(pending.length, w).toBeLessThanOrEqual(1);
                expect(
                  pending.filter(
                    (d) => d.leaseUntil !== undefined && d.leaseUntil > clock,
                  ).length,
                  w,
                ).toBeLessThanOrEqual(1);
                if (pending.length === 0) {
                  expect(
                    docs.some(
                      (d) => d.leaseUntil !== undefined && d.leaseUntil > clock,
                    ),
                    w,
                  ).toBe(false);
                }

                const publicDoc = await ctx.t.query(
                  api.publishing.discovery.getPublicEventType,
                  { slug },
                );
                expect(publicDoc !== null, w).toBe(
                  targetModel.moderationStatus === "clean",
                );
              };

              await check("init");

              const known = new Set<string>(tasks.map((m) => m.id));
              for (const [index, op] of ops.entries()) {
                const w = `${JSON.stringify(op)}@${index}`;
                clock += ACTION_TICK_MS;
                vi.setSystemTime(clock);

                if (
                  (op.kind === "claim" ||
                    op.kind === "apply" ||
                    op.kind === "fail" ||
                    op.kind === "attemptFailure") &&
                  tasks.length === 0
                ) {
                  await check(w);
                  continue;
                }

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
                  for (const task of tasks) {
                    if (task.status === "pending" || task.status === "failed") {
                      coverage.superseded++;
                      task.status = "superseded";
                      task.texts = [];
                      task.leaseUntil = undefined;
                      task.lastError = undefined;
                    }
                  }
                  targetModel.description = newDescription;
                  const docs = await docsFor(ctx, targetId);
                  const createdDocs = docs.filter((d) => !known.has(d._id));
                  expect(createdDocs.length, w).toBe(1);
                  const fresh = createdDocs[0];
                  if (!fresh) throw new Error("fresh moderation task missing");
                  expect(fresh._creationTime, w).toBe(clock);
                  known.add(fresh._id);
                  tasks.push(
                    mkTask(fresh._id, fresh._creationTime, clock, [
                      name,
                      newDescription,
                    ]),
                  );
                  targetModel.moderationStatus = "pending";
                  targetModel.moderationTaskId = fresh._id;
                  targetModel.moderationCategory = undefined;
                } else if (op.kind === "claim") {
                  const task = pick(op.taskRef);
                  const active =
                    task.leaseUntil !== undefined && task.leaseUntil > clock;
                  const expectedClaimed =
                    task.status === "pending" &&
                    task.nextAttemptAt <= clock &&
                    !active;
                  if (
                    task.status === "pending" &&
                    task.leaseUntil !== undefined
                  ) {
                    if (active) coverage.duplicateClaimRejected++;
                    else coverage.expiredLeaseReclaimed++;
                  }
                  const result = await claim(task.id, clock, op.leaseMs);
                  expect(result.claimed, w).toBe(expectedClaimed);
                  if (result.claimed) {
                    const leaseUntil = clock + op.leaseMs;
                    expect(result.leaseUntil, w).toBe(leaseUntil);
                    expect(result.task.leaseUntil).toBe(leaseUntil);
                    task.previousLeaseUntil = task.leaseUntil;
                    task.leaseUntil = leaseUntil;
                  }
                } else if (op.kind === "advance") {
                  clock += op.delta;
                  vi.setSystemTime(clock);
                } else if (op.kind === "apply") {
                  const task = pick(op.taskRef);
                  const token = leaseToken(task, op.token);
                  if (task.status !== "pending") {
                    coverage.staleAppliedIgnored++;
                    expect(
                      await apply(task.id, token, op.flagged, op.category),
                      w,
                    ).toEqual({ applied: false });
                  } else if (
                    task.leaseUntil === undefined ||
                    token !== task.leaseUntil
                  ) {
                    coverage.staleLeaseRejected++;
                    await rej(
                      apply(task.id, token, op.flagged, op.category),
                      /stale/i,
                      w,
                    );
                  } else if (task.leaseUntil <= clock) {
                    coverage.expiredLeaseRejected++;
                    await rej(
                      apply(task.id, token, op.flagged, op.category),
                      /expired/i,
                      w,
                    );
                  } else {
                    const status = op.flagged ? "flagged" : "clean";
                    if (op.flagged) coverage.flaggedApplied++;
                    else coverage.cleanApplied++;
                    const applied = targetModel.moderationTaskId === task.id;
                    expect(
                      await apply(task.id, token, op.flagged, op.category),
                      w,
                    ).toEqual({ applied });
                    task.status = status;
                    task.categories = op.category;
                    task.texts = [];
                    task.leaseUntil = undefined;
                    task.lastError = undefined;
                    task.attempts = 0;
                    if (applied) {
                      targetModel.moderationStatus = status;
                      targetModel.moderationCategory = op.flagged
                        ? op.category || undefined
                        : undefined;
                    }
                  }
                } else if (op.kind === "fail") {
                  const task = pick(op.taskRef);
                  const token = leaseToken(task, op.token);
                  if (task.status !== "pending") {
                    expect(await recFail(task.id, token, op.error), w).toEqual({
                      attempts: task.attempts,
                      status: task.status,
                    });
                  } else if (
                    task.leaseUntil === undefined ||
                    token !== task.leaseUntil
                  ) {
                    coverage.staleLeaseRejected++;
                    await rej(recFail(task.id, token, op.error), /stale/i, w);
                  } else if (task.leaseUntil <= clock) {
                    coverage.expiredLeaseRejected++;
                    await rej(recFail(task.id, token, op.error), /expired/i, w);
                  } else {
                    await failModel(task, token, op.error, w, false);
                  }
                } else if (op.kind === "attemptFailure") {
                  const task = pick(op.taskRef);
                  if (task.status !== "pending") {
                    expect(
                      await recFail(
                        task.id,
                        leaseToken(task, "valid"),
                        op.error,
                      ),
                      w,
                    ).toEqual({ attempts: task.attempts, status: task.status });
                  } else {
                    const nextClock = Math.max(
                      clock,
                      task.leaseUntil ?? clock,
                      task.nextAttemptAt,
                    );
                    if (nextClock !== clock) {
                      clock = nextClock;
                      vi.setSystemTime(clock);
                    }
                    const claimed = await claim(task.id, clock, 30_000);
                    expect(claimed.claimed, w).toBe(true);
                    if (!claimed.claimed) {
                      throw new Error(w);
                    }
                    expect(claimed.leaseUntil).toBe(clock + 30_000);
                    task.previousLeaseUntil = task.leaseUntil;
                    task.leaseUntil = claimed.leaseUntil;
                    await failModel(
                      task,
                      claimed.leaseUntil,
                      op.error,
                      w,
                      true,
                    );
                  }
                } else if (op.kind === "retry") {
                  const targetEligible =
                    targetModel.moderationStatus === "failed" ||
                    targetModel.moderationStatus === "pending";
                  const activeLease = tasks.some(
                    (t) =>
                      t.status === "pending" &&
                      t.leaseUntil !== undefined &&
                      t.leaseUntil > clock,
                  );
                  if (!targetEligible) {
                    await rej(
                      retry(),
                      /Only pending or failed moderation targets/,
                      w,
                    );
                  } else if (activeLease) {
                    await rej(retry(), /currently leased/i, w);
                  } else {
                    coverage.retried++;
                    const preferred = tasks.find(
                      (t) =>
                        t.id === targetModel.moderationTaskId &&
                        (t.status === "pending" || t.status === "failed"),
                    );
                    const candidates = tasks
                      .filter(
                        (t) => t.status === "pending" || t.status === "failed",
                      )
                      .sort(
                        (a, b) =>
                          b.creationTime - a.creationTime ||
                          (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
                      );
                    const selected = preferred ?? candidates[0];
                    const result = await retry();
                    let retriedTask = selected;
                    const previousIds = new Set(tasks.map((t) => t.id));
                    if (selected) {
                      for (const task of tasks) {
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
                      Object.assign(selected, {
                        status: "pending",
                        attempts: 0,
                        nextAttemptAt: clock,
                        leaseUntil: undefined,
                        lastError: undefined,
                        categories: undefined,
                        texts: [name, targetModel.description],
                      });
                    } else {
                      const freshDoc = (await docsFor(ctx, targetId)).find(
                        (d) => !previousIds.has(d._id),
                      );
                      if (!freshDoc) {
                        throw new Error(w);
                      }
                      known.add(freshDoc._id);
                      retriedTask = mkTask(
                        freshDoc._id,
                        freshDoc._creationTime,
                        clock,
                        [name, targetModel.description],
                      );
                      tasks.push(retriedTask);
                    }
                    if (!retriedTask) {
                      throw new Error(w);
                    }
                    expect(result, w).toEqual({
                      taskId: retriedTask.id,
                    });
                    targetModel.moderationStatus = "pending";
                    targetModel.moderationTaskId = retriedTask.id;
                    targetModel.moderationCategory = undefined;
                  }
                } else {
                  const result = await ctx.t.mutation(
                    internal.content.moderationQueue.purgeModerationTasks,
                    { maxAgeMs: op.maxAgeMs, limit: 1_000 },
                  );
                  const cutoff = clock - op.maxAgeMs;
                  const purged = tasks.filter(
                    (t) =>
                      TERMINAL_TASK_STATUSES.has(t.status) &&
                      t.creationTime < cutoff,
                  );
                  const purgedIds = new Set(purged.map((t) => t.id));
                  coverage.purgedTasks += purged.length;
                  expect(result.deleted, w).toBeGreaterThanOrEqual(
                    purgedIds.size,
                  );
                  for (const id of purgedIds) {
                    expect(
                      await ctx.t.run((c) => c.db.get("moderationTasks", id)),
                      w,
                    ).toBeNull();
                  }
                  tasks = tasks.filter((t) => !purgedIds.has(t.id));
                  for (const surviving of tasks) {
                    expect(
                      await ctx.t.run((c) =>
                        c.db.get("moderationTasks", surviving.id),
                      ),
                      w,
                    ).not.toBeNull();
                  }
                  if (
                    targetModel.moderationTaskId !== undefined &&
                    purgedIds.has(targetModel.moderationTaskId)
                  ) {
                    targetModel.moderationTaskId = undefined;
                  }
                }

                await check(w);
              }
            }),
            { seed: 20261225, numRuns: 60 },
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
