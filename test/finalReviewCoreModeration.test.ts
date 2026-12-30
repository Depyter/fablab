import { afterEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import type { ActionCtx, MutationCtx } from "../convex/_generated/server";
import { sanitizeModerationErrorMessage } from "../convex/content/service/moderation";
import {
  enqueueFileModerationTask,
  enqueueTargetModeration,
  processModerationTask,
  retryTargetModeration,
} from "../convex/content/service/moderationQueue";
import { writeAudit } from "../convex/lib/audit";
import {
  sanitizeProviderErrorMessage,
  TransientProviderError,
} from "../convex/lib/providers/errors";
import {
  getProviderEmailStatus,
  type ResendEmailMessage,
  sendEmail,
} from "../convex/lib/providers/resend";
import { withAbortableTimeout } from "../convex/lib/providers/timeout";
import { zonedDayBounds } from "../shared/zonedTime";
import {
  captureError,
  createOrg,
  DAY_MS,
  HOUR_MS,
  insertCleanFile,
  insertModerationTask,
  moderationResponse,
  type TestSetup,
} from "./fixtures";
import { setupUsers, withFakeClock } from "./helper";
import { withEnv } from "./testEnv";

const openaiMock = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("openai", () => ({
  default: class MockOpenAI {
    moderations = { create: openaiMock.create };
  },
}));

const QUEUE_ENV = {
  OPENAI_API_KEY: "test-key",
  ALLOW_UNMODERATED_TEXT: undefined,
  ALLOW_UNMODERATED_FILES: undefined,
} as const;

const RESEND_MESSAGE: ResendEmailMessage = {
  from: "Iskolab <notifications@example.test>",
  to: "delivered+fixture@resend.dev",
  subject: "Hello",
  html: "<p>Hello</p>",
  text: "Hello",
  idempotencyKey: "fixture-key",
};

afterEach(() => {
  vi.restoreAllMocks();
  openaiMock.create.mockReset();
});

function mockOpenAiClean(onCall?: () => void) {
  openaiMock.create.mockImplementation(async (params: unknown) => {
    onCall?.();
    const input =
      typeof params === "object" &&
      params !== null &&
      "input" in params &&
      Array.isArray((params as { input?: unknown }).input)
        ? (params as { input: unknown[] }).input
        : [];
    return moderationResponse(input.map(() => ({ flagged: false })));
  });
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

const hasScheduledContinuation = async (ctx: TestSetup, needle: string) =>
  (
    await ctx.t.run((c) => c.db.system.query("_scheduled_functions").collect())
  ).some((j) => String(j.name).includes(needle));

async function insertLineBookingInTx(
  c: MutationCtx,
  makerId: Id<"userProfile">,
  organizationId: Id<"organizations">,
  title: string,
  status: Doc<"bookings">["status"],
  startsAt: number,
  endsAt: number,
) {
  const bookingId = await c.db.insert("bookings", {
    organizationId,
    kind: "service_job",
    participantProfileId: makerId,
    title,
    description: "final review today schedule fixture",
    notes: "",
    status,
    totalCents: 10_000,
    totalPaidCents: 0,
    stockAllocated: false,
  });
  await c.db.insert("bookingLines", {
    organizationId,
    bookingId,
    itemId: "laser",
    description: "Laser time",
    startsAt,
    endsAt,
    quantity: 60,
    setupFeeCents: 0,
    timeCostCents: 10_000,
    materialCostCents: 0,
    lineTotalCents: 10_000,
    rateCents: 10_000,
    unitName: "minute",
    durationMinutes: 60,
  });
  return bookingId;
}

const addLineBooking = (
  ctx: TestSetup,
  organizationId: Id<"organizations">,
  title: string,
  status: Doc<"bookings">["status"],
  startsAt: number,
  endsAt: number,
) =>
  ctx.t.run((c) =>
    insertLineBookingInTx(
      c,
      ctx.makerId,
      organizationId,
      title,
      status,
      startsAt,
      endsAt,
    ),
  );

const getTask = (ctx: TestSetup, taskId: Id<"moderationTasks">) =>
  ctx.t.query(internal.content.moderationQueue.getModerationTask, { taskId });

const processDue = (ctx: TestSetup, now: number, limit = 25) =>
  ctx.t.action(internal.content.moderationQueue.processDueModerationTasks, {
    limit,
    now,
  });

const applyTask = (
  ctx: TestSetup,
  taskId: Id<"moderationTasks">,
  leaseUntil: number,
  mimeType?: string,
) =>
  ctx.t.mutation(internal.content.moderationQueue.applyModerationTaskResult, {
    taskId,
    flagged: false,
    categories: "",
    leaseUntil,
    ...(mimeType ? { mimeType } : {}),
  });

async function seedResourceTasks(
  ctx: TestSetup,
  organizationId: Id<"organizations">,
  count: number,
  prefix: string,
  leasedCount = 0,
  baseNow = Date.now(),
) {
  return await ctx.t.run(async (c) => {
    const ids: Array<Id<"moderationTasks">> = [];
    for (let i = 0; i < count; i += 1) {
      const resourceId = await c.db.insert("catalogResources", {
        organizationId,
        name: `${prefix} Resource ${i}`,
        category: "machine",
        type: "laser",
        description: "fixture",
        status: "available",
        quantityTotal: 1,
        imageFileIds: [],
        moderationStatus: "pending",
      });
      const taskId = await c.db.insert("moderationTasks", {
        organizationId,
        targetType: "catalogResource",
        targetId: resourceId,
        texts: [`${prefix.toLowerCase()} text ${i}`],
        status: "pending",
        attempts: 0,
        nextAttemptAt: 0,
        ...(i < leasedCount ? { leaseUntil: baseNow + 60_000 } : {}),
      });
      await c.db.patch("catalogResources", resourceId, {
        moderationTaskId: taskId,
      });
      ids.push(taskId);
    }
    return ids;
  });
}

async function withUnhandledTracker(
  fn: (unhandled: unknown[]) => Promise<void>,
): Promise<void> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    await fn(unhandled);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
}

describe("final review: admin inbox today schedule bounds", () => {
  test("includes a booking line overlapping today that started more than 24h earlier", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrg(ctx, "Final Review 31d Lookback");
    const bounds = zonedDayBounds("Asia/Manila", Date.now());
    const startsAt = bounds.startMs - 30 * DAY_MS;
    const endsAt = bounds.startMs + HOUR_MS;
    const bookingId = await addLineBooking(
      ctx,
      orgId,
      "Long Span Job",
      "approved",
      startsAt,
      endsAt,
    );
    const inbox = await ctx.tMaker.query(api.admin.inbox.getStaffInbox, {
      organizationId: orgId,
    });
    expect(
      inbox.todaySchedule.items.find((r) => r.bookingId === bookingId),
    ).toMatchObject({ startsAt, endsAt });
  });

  test("todayScheduleCutByLimit ignores cancelled/rejected/missing rows after the cap and reports a real 26th visible row", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrg(ctx, "Final Review Today Truncation");
    const bounds = zonedDayBounds("Asia/Manila", Date.now());

    for (let i = 0; i < 25; i += 1) {
      const s = bounds.startMs + 60_000 + i * 1_000;
      await addLineBooking(
        ctx,
        orgId,
        `Visible ${i}`,
        "approved",
        s,
        s + HOUR_MS,
      );
    }
    const base = bounds.startMs + 85_000;
    await addLineBooking(
      ctx,
      orgId,
      "Cancelled",
      "cancelled",
      base,
      base + HOUR_MS,
    );
    await addLineBooking(
      ctx,
      orgId,
      "Rejected",
      "rejected",
      base + 1_000,
      base + HOUR_MS + 1_000,
    );
    const deletedId = await addLineBooking(
      ctx,
      orgId,
      "Missing",
      "approved",
      base + 2_000,
      base + HOUR_MS + 2_000,
    );
    await ctx.t.run((c) => c.db.delete("bookings", deletedId));

    let inbox = await ctx.tMaker.query(api.admin.inbox.getStaffInbox, {
      organizationId: orgId,
    });
    expect(inbox.todaySchedule.items).toHaveLength(25);
    expect(inbox.truncated.todaySchedule).toBe(false);

    await addLineBooking(
      ctx,
      orgId,
      "Visible 26th",
      "approved",
      base + 3_000,
      base + HOUR_MS + 3_000,
    );
    inbox = await ctx.tMaker.query(api.admin.inbox.getStaffInbox, {
      organizationId: orgId,
    });
    expect(inbox.todaySchedule.items).toHaveLength(25);
    expect(inbox.truncated.todaySchedule).toBe(true);
  });

  test("historical booking lines in the 31-day lookback do not starve today's rows", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrg(ctx, "Final Review Today Starvation");
    const bounds = zonedDayBounds("Asia/Manila", Date.now());
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 205; i += 1) {
        const s = bounds.startMs - 30 * DAY_MS + i * 60_000;
        await insertLineBookingInTx(
          c,
          ctx.makerId,
          orgId,
          `Historical ${i}`,
          "approved",
          s,
          s + HOUR_MS,
        );
      }
    });
    const todayStart = bounds.startMs + 12 * HOUR_MS;
    const todayId = await addLineBooking(
      ctx,
      orgId,
      "Today Survives Historical Flood",
      "approved",
      todayStart,
      todayStart + HOUR_MS,
    );
    const inbox = await ctx.tMaker.query(api.admin.inbox.getStaffInbox, {
      organizationId: orgId,
    });
    expect(inbox.todaySchedule.items.some((r) => r.bookingId === todayId)).toBe(
      true,
    );
  });
});

describe("final review: UTF-16 bounded persistence", () => {
  test("audit field bounding never exceeds UTF-16 maxLength or splits surrogate pairs", async () => {
    const makeAuditCtx = (rows: Array<Record<string, unknown>>) =>
      ({
        db: {
          insert: async (
            _table: "auditEvents",
            row: Record<string, unknown>,
          ) => {
            rows.push(row);
            return `audit_${rows.length}` as Id<"auditEvents">;
          },
        },
      }) as unknown as Pick<MutationCtx, "db">;

    const emoji = "😀";
    const inserted: Array<Record<string, unknown>> = [];
    await writeAudit(makeAuditCtx(inserted), {
      action: emoji.repeat(100),
      targetType: emoji.repeat(100),
      targetId: emoji.repeat(300),
      details: emoji.repeat(1_200),
    });
    expect(inserted).toHaveLength(1);
    const row = inserted[0];
    if (!row) throw new Error("missing audit row");
    const boundedDetails = row.details as string;
    expect(boundedDetails.length).toBeLessThanOrEqual(2_000);
    expect(boundedDetails.endsWith("...[truncated]")).toBe(true);
    expect(hasLoneSurrogate(boundedDetails)).toBe(false);
    for (const [field, max] of [
      ["action", 128],
      ["targetType", 64],
      ["targetId", 256],
    ] as const) {
      const value = row[field] as string;
      expect(value.length, field).toBeLessThanOrEqual(max);
      expect(hasLoneSurrogate(value), field).toBe(false);
    }

    const boundaryRows: Array<Record<string, unknown>> = [];
    await writeAudit(makeAuditCtx(boundaryRows), {
      action: "a".repeat(200),
      targetType: "t".repeat(100),
      targetId: "id".repeat(300),
      details: `a${emoji.repeat(1_100)}`,
    });
    const bounded = boundaryRows[0]?.details as string;
    expect(bounded.length).toBe(1_999);
    expect(bounded.endsWith("...[truncated]")).toBe(true);
    expect(hasLoneSurrogate(bounded)).toBe(false);
  });

  test("moderation/provider persisted error sanitizers keep emoji output bounded and surrogate-safe", () => {
    const emojiRun = "😀".repeat(600);
    for (const msg of [
      sanitizeModerationErrorMessage(new Error(emojiRun), 101),
      sanitizeProviderErrorMessage(emojiRun, { maxLength: 101 }),
    ]) {
      expect(msg.length).toBeLessThanOrEqual(101);
      expect(hasLoneSurrogate(msg)).toBe(false);
      expect(msg).toBe("😀".repeat(50));
    }
    const tiny = sanitizeProviderErrorMessage("😀", { maxLength: 1 });
    expect(tiny.length).toBeLessThanOrEqual(1);
    expect(hasLoneSurrogate(tiny)).toBe(false);
    expect(tiny).not.toBe("");
  });
});

describe("final review: uniform moderation retry and malformed tasks", () => {
  test("retryTargetModeration returns one uniform not-found error for missing and foreign targets without org probes", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const orgA = await createOrg(ctx, "Retry Uniform Org A");
      const orgB = await createOrg(ctx, "Retry Uniform Org B");
      const { conversationId } = await ctx.tMaker.mutation(
        api.comms.chat.createConversation,
        { organizationId: orgB, title: "Retry Uniform Chat" },
      );
      const { threadId } = await ctx.tMaker.mutation(
        api.comms.chat.createThread,
        { organizationId: orgB, conversationId, title: "Retry Uniform Thread" },
      );

      const insertTargets = async (c: MutationCtx, tag: string) => ({
        eventType: await c.db.insert("eventTypes", {
          organizationId: orgB,
          name: `${tag} Event`,
          slug: `${tag}-retry-event`,
          description: "fixture",
          timeZone: "Asia/Manila",
          durationMinutes: 60,
          capacity: 5,
          visibility: "public",
          status: "active",
          moderationStatus: "failed",
        }),
        catalogResource: await c.db.insert("catalogResources", {
          organizationId: orgB,
          name: `${tag} Resource`,
          category: "machine",
          type: "laser",
          description: "fixture",
          status: "available",
          quantityTotal: 1,
          imageFileIds: [],
          moderationStatus: "failed",
        }),
        catalogMaterial: await c.db.insert("catalogMaterials", {
          organizationId: orgB,
          name: `${tag} Material`,
          category: "Filament",
          unit: "g",
          currentStockMilli: 1000,
          moderationStatus: "failed",
        }),
        booking: await c.db.insert("bookings", {
          organizationId: orgB,
          kind: "service_job",
          participantProfileId: ctx.makerId,
          title: `${tag} Booking`,
          description: "fixture",
          notes: "",
          status: "pending",
          totalCents: 0,
          totalPaidCents: 0,
          stockAllocated: false,
          moderationStatus: "failed",
        }),
        commsMessage: await c.db.insert("commsMessages", {
          organizationId: orgB,
          conversationId,
          threadId,
          senderKind: "system",
          content: `${tag} retry`,
          moderationStatus: "failed",
          createdAt: Date.now(),
        }),
      });

      const fixtures = await ctx.t.run(async (c) => {
        const present = await insertTargets(c, "foreign");
        const missing = await insertTargets(c, "missing");
        await c.db.delete("eventTypes", missing.eventType);
        await c.db.delete("catalogResources", missing.catalogResource);
        await c.db.delete("catalogMaterials", missing.catalogMaterial);
        await c.db.delete("bookings", missing.booking);
        await c.db.delete("commsMessages", missing.commsMessage);
        return { present, missing };
      });

      const runRetry = (
        targetType:
          | "eventType"
          | "catalogResource"
          | "catalogMaterial"
          | "booking"
          | "commsMessage",
        targetId: string,
      ) =>
        ctx.t.run(async (c) => {
          let queries = 0;
          const dbProxy = new Proxy(c.db, {
            get(target, prop, receiver) {
              if (prop === "query") {
                return (...args: unknown[]) => {
                  queries += 1;
                  return Reflect.apply(target.query, target, args);
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          });
          let message = "";
          try {
            await retryTargetModeration(
              { ...c, db: dbProxy } as unknown as MutationCtx,
              {
                organizationId: orgA,
                actorProfileId: ctx.makerId,
                targetType,
                targetId,
              },
            );
          } catch (error) {
            message = error instanceof Error ? error.message : String(error);
          }
          return { message, queries };
        });

      for (const targetType of [
        "eventType",
        "catalogResource",
        "catalogMaterial",
        "booking",
        "commsMessage",
      ] as const) {
        const foreign = await runRetry(
          targetType,
          fixtures.present[targetType],
        );
        const missing = await runRetry(
          targetType,
          fixtures.missing[targetType],
        );
        expect(foreign.queries, `${targetType} foreign queries`).toBe(0);
        expect(missing.queries, `${targetType} missing queries`).toBe(0);
        expect(foreign.message, `${targetType} foreign message`).toBe(
          "Moderation target not found in this organization",
        );
        expect(missing.message, `${targetType} missing message`).toBe(
          foreign.message,
        );
        expect(foreign.message).not.toContain("organization mismatch");
      }
    });
  });

  test("malformed text moderation tasks terminal-fail without provider calls and require organizationId at enqueue/claim/apply", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const orgId = await createOrg(ctx, "Malformed Task Org");
      const resourceId = await ctx.t.run((c) =>
        c.db.insert("catalogResources", {
          organizationId: orgId,
          name: "Malformed Target",
          category: "machine",
          type: "laser",
          description: "fixture",
          status: "available",
          quantityTotal: 1,
          imageFileIds: [],
          moderationStatus: "pending",
        }),
      );
      mockOpenAiClean();

      await expect(
        ctx.t.run((c) =>
          enqueueTargetModeration(c, {
            organizationId: undefined as unknown as Id<"organizations">,
            targetType: "catalogResource",
            targetId: resourceId,
            texts: ["malformed org enqueue"],
          }),
        ),
      ).rejects.toThrow(/organizationId is required/);
      expect(openaiMock.create).not.toHaveBeenCalled();

      const taskId = await insertModerationTask(ctx.t, {
        targetType: "catalogResource",
        targetId: resourceId,
        texts: ["malformed sweep text"],
      });
      await ctx.t.run((c) =>
        c.db.patch("catalogResources", resourceId, {
          moderationTaskId: taskId,
        }),
      );
      expect((await processDue(ctx, Date.now() + 1_000)).skipped).toBe(1);
      expect(openaiMock.create).not.toHaveBeenCalled();
      const failed = await getTask(ctx, taskId);
      expect(failed).toMatchObject({
        status: "failed",
        attempts: 1,
        lastError: "Moderation task is malformed: missing organizationId",
        texts: [],
      });
      expect(failed?.leaseUntil).toBeUndefined();
      expect(await hasScheduledContinuation(ctx, "processModerationTask")).toBe(
        false,
      );
      await processDue(ctx, Date.now() + 2_000);
      expect(openaiMock.create).not.toHaveBeenCalled();

      const claimTaskId = await insertModerationTask(ctx.t, {
        targetType: "catalogResource",
        targetId: resourceId,
        texts: ["malformed claim"],
      });
      expect(
        await ctx.t.mutation(
          internal.content.moderationQueue.claimModerationTask,
          { taskId: claimTaskId, now: Date.now(), leaseMs: 60_000 },
        ),
      ).toEqual({ claimed: false });
      expect(await getTask(ctx, claimTaskId)).toMatchObject({
        status: "failed",
        texts: [],
      });

      const applyLease = Date.now() + 60_000;
      const applyTaskId = await insertModerationTask(ctx.t, {
        targetType: "catalogResource",
        targetId: resourceId,
        texts: ["malformed apply"],
        leaseUntil: applyLease,
      });
      await expect(applyTask(ctx, applyTaskId, applyLease)).resolves.toEqual({
        applied: false,
      });
      expect(await getTask(ctx, applyTaskId)).toMatchObject({
        status: "failed",
        texts: [],
      });
      expect(
        await ctx.t.run((c) => c.db.get("catalogResources", resourceId)),
      ).toMatchObject({ moderationStatus: "pending" });
      expect(openaiMock.create).not.toHaveBeenCalled();

      const invalidTargetTaskId = await insertModerationTask(ctx.t, {
        organizationId: orgId,
        targetType: "catalogResource",
        targetId: "not-a-valid-id",
        texts: ["malformed target"],
      });
      await processDue(ctx, Date.now() + 3_000);
      expect(openaiMock.create).not.toHaveBeenCalled();
      expect(await getTask(ctx, invalidTargetTaskId)).toMatchObject({
        status: "failed",
        lastError: "Moderation task is malformed: invalid targetId",
        texts: [],
      });

      const { fileId } = await insertCleanFile(
        ctx.t,
        ctx.makerId,
        "untagged.png",
        { moderationStatus: "pending" },
      );
      const untaggedTaskId = await ctx.t.run((c) =>
        enqueueFileModerationTask(c, { fileId }),
      );
      expect(
        (await getTask(ctx, untaggedTaskId))?.organizationId,
      ).toBeUndefined();
      const fileClaim = await ctx.t.mutation(
        internal.content.moderationQueue.claimModerationTask,
        { taskId: untaggedTaskId, now: Date.now(), leaseMs: 60_000 },
      );
      expect(fileClaim.claimed).toBe(true);
      if (!fileClaim.claimed) throw new Error("expected file claim");
      await expect(
        applyTask(ctx, untaggedTaskId, fileClaim.leaseUntil, "image/png"),
      ).resolves.toEqual({ applied: true });
      expect(
        await ctx.t.run((c) => c.db.get("fileRecords", fileId)),
      ).toMatchObject({
        moderationStatus: "clean",
        moderationTaskId: untaggedTaskId,
      });
    });
  });
});

describe("final review: moderation batch budgets and file errors", () => {
  test("processDueModerationTasks stops at the task budget and schedules continuation", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const orgId = await createOrg(ctx, "Batch Budget Org");
      const totalTasks = 12;
      const taskIds = await seedResourceTasks(ctx, orgId, totalTasks, "Budget");
      mockOpenAiClean();

      const now = Date.now() + 1_000;
      const first = await processDue(ctx, now, 200);
      expect(first.processed).toBeGreaterThan(0);
      expect(first.processed).toBeLessThan(totalTasks);
      expect(openaiMock.create).toHaveBeenCalledTimes(first.processed);
      expect(
        await hasScheduledContinuation(ctx, "processDueModerationTasks"),
      ).toBe(true);

      const afterFirst = await ctx.t.run((c) =>
        Promise.all(taskIds.map((id) => c.db.get("moderationTasks", id))),
      );
      const pendingCount = afterFirst.filter(
        (r) => r?.status === "pending",
      ).length;
      expect(pendingCount).toBeGreaterThan(0);
      expect(pendingCount).toBe(totalTasks - first.processed);

      const second = await processDue(ctx, now, 200);
      expect(second.processed).toBe(pendingCount);
      expect(openaiMock.create).toHaveBeenCalledTimes(totalTasks);
    });
  });

  test("processDueModerationTasks skips actively leased rows without hot-looping or starving unleased tasks", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const orgId = await createOrg(ctx, "Leased Prefix Org");
      const base = Date.now();
      const taskIds = await seedResourceTasks(
        ctx,
        orgId,
        12,
        "Leased",
        11,
        base,
      );
      mockOpenAiClean();

      const lastTaskId = taskIds[11];
      if (!lastTaskId) throw new Error("missing unleased task fixture");
      const due = await ctx.t.query(
        internal.content.moderationQueue.getDueModerationTasks,
        { now: base, limit: 200 },
      );
      expect(due.map((r) => r._id)).toEqual([lastTaskId]);

      expect(await processDue(ctx, base, 200)).toEqual({
        processed: 1,
        skipped: 0,
        errors: 0,
      });
      expect(openaiMock.create).toHaveBeenCalledTimes(1);
      expect(
        await hasScheduledContinuation(ctx, "processDueModerationTasks"),
      ).toBe(false);

      await ctx.t.run((c) =>
        c.db.patch("moderationTasks", lastTaskId, {
          leaseUntil: base + 60_000,
        }),
      );
      expect(await processDue(ctx, base, 200)).toEqual({
        processed: 0,
        skipped: 0,
        errors: 0,
      });
      expect(
        await hasScheduledContinuation(ctx, "processDueModerationTasks"),
      ).toBe(false);
    });
  });

  test("processDueModerationTasks stops at the wall-clock budget and schedules continuation", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const orgId = await createOrg(ctx, "Wall Clock Budget Org");
      const base = Date.now();
      await seedResourceTasks(ctx, orgId, 5, "Wall");
      mockOpenAiClean(() => {
        vi.setSystemTime(Date.now() + 30_000);
      });

      await withFakeClock(base, async () => {
        const result = await processDue(ctx, base, 200);
        expect(result.processed).toBe(2);
        expect(openaiMock.create).toHaveBeenCalledTimes(2);
      });
      expect(
        await hasScheduledContinuation(ctx, "processDueModerationTasks"),
      ).toBe(true);
    });
  });

  test("direct file processing errors are wrapped like text task failures", async () => {
    const fileTask = {
      _id: "task_file_error" as Id<"moderationTasks">,
      _creationTime: 1,
      targetType: "fileRecord",
      targetId: "file_target" as Id<"fileRecords">,
      texts: [],
      status: "pending",
      attempts: 0,
      nextAttemptAt: 0,
    } as Doc<"moderationTasks">;
    let queryCalls = 0;
    const ctx = {
      runQuery: async () => {
        queryCalls += 1;
        return fileTask;
      },
      runMutation: async () => {
        throw new Error("synthetic file worker failure");
      },
    } as unknown as ActionCtx;
    const result = await processModerationTask(ctx, { taskId: fileTask._id });
    expect(queryCalls).toBe(1);
    expect(result).toMatchObject({
      processed: false,
      status: "skipped",
      error: "synthetic file worker failure",
    });
  });
});

describe("final review: timeout early-settlement abort and Resend abort plumbing", () => {
  test("withAbortableTimeout aborts the controller on every settlement without unhandled rejection", async () => {
    const runTimeout = <T>(
      operation: (signal: AbortSignal) => Promise<T>,
      timeoutMs = 1_000,
    ) =>
      withAbortableTimeout({
        provider: "test",
        timeoutMs,
        message: "timed out",
        operation,
      });

    let resolvedSignal: AbortSignal | undefined;
    await expect(
      runTimeout(async (signal) => {
        resolvedSignal = signal;
        return "ok";
      }),
    ).resolves.toBe("ok");
    expect(resolvedSignal?.aborted).toBe(true);

    let rejectedSignal: AbortSignal | undefined;
    await expect(
      runTimeout(async (signal) => {
        rejectedSignal = signal;
        throw new Error("operation failed early");
      }),
    ).rejects.toThrow("operation failed early");
    expect(rejectedSignal?.aborted).toBe(true);

    await withUnhandledTracker(async (unhandled) => {
      let rejectLate: ((error: unknown) => void) | undefined;
      await expect(
        runTimeout(
          () =>
            new Promise((_, reject) => {
              rejectLate = reject;
            }),
          5,
        ),
      ).rejects.toThrow("timed out");
      rejectLate?.(new Error("late rejection after timeout"));
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(unhandled).toEqual([]);
    });
  });

  test("withAbortableTimeout early sibling failure aborts the other operation without leaking unhandled rejections", async () => {
    let siblingAborted = false;
    let siblingStarted = false;
    await withUnhandledTracker(async (unhandled) => {
      await expect(
        withAbortableTimeout({
          provider: "test",
          timeoutMs: 5_000,
          message: "timed out",
          operation: (signal) =>
            Promise.all([
              Promise.reject(new Error("early failure")),
              new Promise<string>((_, reject) => {
                siblingStarted = true;
                signal.addEventListener(
                  "abort",
                  () => {
                    siblingAborted = true;
                    reject(new Error("sibling aborted"));
                  },
                  { once: true },
                );
              }),
            ]),
        }),
      ).rejects.toThrow(/early failure/);
      expect(siblingStarted).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(siblingAborted).toBe(true);
      expect(unhandled).toEqual([]);
    });
  });

  test("Resend adapter plumbs abort signals to sender/status reader and stays single-attempt", async () => {
    let sendAttempts = 0;
    let sendSignal: AbortSignal | undefined;
    const timeoutError = await captureError(() =>
      sendEmail(
        {
          sendEmail: async (_message, options) => {
            sendAttempts += 1;
            sendSignal = options?.signal;
            return await new Promise<unknown>(() => undefined);
          },
        },
        RESEND_MESSAGE,
        { timeoutMs: 5 },
      ),
    );
    expect(timeoutError).toBeInstanceOf(TransientProviderError);
    expect(sendAttempts).toBe(1);
    expect(sendSignal?.aborted).toBe(true);

    const controller = new AbortController();
    let outerSignal: AbortSignal | undefined;
    const pending = sendEmail(
      {
        sendEmail: async (_message, options) => {
          outerSignal = options?.signal;
          return await new Promise<unknown>((_resolve, reject) => {
            options?.signal?.addEventListener(
              "abort",
              () => reject(new Error("sender aborted")),
              { once: true },
            );
          });
        },
      },
      RESEND_MESSAGE,
      { timeoutMs: 1_000, signal: controller.signal },
    );
    await new Promise((resolve) => setTimeout(resolve, 1));
    controller.abort();
    const abortError = await captureError(() => pending);
    expect(abortError).toBeInstanceOf(TransientProviderError);
    expect(String((abortError as Error).message)).toContain("aborted");
    expect(outerSignal?.aborted).toBe(true);

    let statusSignal: AbortSignal | undefined;
    const statusError = await captureError(() =>
      getProviderEmailStatus(
        {
          status: async (_emailId, options) => {
            statusSignal = options?.signal;
            return await new Promise<unknown>(() => undefined);
          },
        },
        "email_timeout",
        { timeoutMs: 5 },
      ),
    );
    expect(statusError).toBeInstanceOf(TransientProviderError);
    expect(statusSignal?.aborted).toBe(true);
  });
});
