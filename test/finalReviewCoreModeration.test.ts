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
import { setupUsers, withFakeClock } from "./helper";
import { withEnv } from "./testEnv";

const openaiMock = vi.hoisted(() => ({
  create: vi.fn(),
}));

vi.mock("openai", () => ({
  default: class MockOpenAI {
    moderations = { create: openaiMock.create };
  },
}));

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

const QUEUE_ENV = {
  OPENAI_API_KEY: "test-key",
  ALLOW_UNMODERATED_TEXT: undefined,
  ALLOW_UNMODERATED_FILES: undefined,
} as const;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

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

async function createOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function captureError(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error("Expected promise to reject");
}

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

async function scheduledJobNames(ctx: Ctx): Promise<string[]> {
  return await ctx.t.run(async (c) => {
    const jobs = await c.db.system.query("_scheduled_functions").collect();
    return jobs.map((job) => String(job.name));
  });
}

async function insertBookingWithLine(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    title: string;
    status: Doc<"bookings">["status"];
    startsAt: number;
    endsAt: number;
  },
): Promise<Id<"bookings">> {
  return await ctx.t.run(async (c) => {
    const bookingId = await c.db.insert("bookings", {
      organizationId: args.organizationId,
      kind: "service_job",
      participantProfileId: ctx.makerId,
      title: args.title,
      description: "final review today schedule fixture",
      notes: "",
      status: args.status,
      totalCents: 10_000,
      totalPaidCents: 0,
      stockAllocated: false,
    });
    await c.db.insert("bookingLines", {
      organizationId: args.organizationId,
      bookingId,
      itemId: "laser",
      description: "Laser time",
      startsAt: args.startsAt,
      endsAt: args.endsAt,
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
  });
}

describe("final review: admin inbox today schedule bounds", () => {
  test("includes a booking line overlapping today that started more than 24h earlier", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Final Review 31d Lookback");
    const now = Date.now();
    const bounds = zonedDayBounds("Asia/Manila", now);
    const startsAt = bounds.startMs - 30 * DAY_MS;
    const endsAt = bounds.startMs + HOUR_MS;
    const bookingId = await insertBookingWithLine(ctx, {
      organizationId,
      title: "Long Span Job",
      status: "approved",
      startsAt,
      endsAt,
    });

    const inbox = await ctx.tMaker.query(api.admin.inbox.getStaffInbox, {
      organizationId,
    });
    const item = inbox.todaySchedule.items.find(
      (row) => row.bookingId === bookingId,
    );
    expect(item).toMatchObject({ startsAt, endsAt });
  });

  test("todayScheduleCutByLimit ignores cancelled/rejected/missing rows after the cap and reports a real 26th visible row", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(
      ctx,
      "Final Review Today Truncation",
    );
    const now = Date.now();
    const bounds = zonedDayBounds("Asia/Manila", now);

    for (let index = 0; index < 25; index += 1) {
      const startsAt = bounds.startMs + 60_000 + index * 1_000;
      await insertBookingWithLine(ctx, {
        organizationId,
        title: `Visible ${index}`,
        status: "approved",
        startsAt,
        endsAt: startsAt + HOUR_MS,
      });
    }
    const hiddenBase = bounds.startMs + 60_000 + 25_000;
    await insertBookingWithLine(ctx, {
      organizationId,
      title: "Cancelled After Cap",
      status: "cancelled",
      startsAt: hiddenBase,
      endsAt: hiddenBase + HOUR_MS,
    });
    await insertBookingWithLine(ctx, {
      organizationId,
      title: "Rejected After Cap",
      status: "rejected",
      startsAt: hiddenBase + 1_000,
      endsAt: hiddenBase + HOUR_MS + 1_000,
    });
    // Missing booking row: line remains but its booking was deleted.
    const deletedBookingId = await insertBookingWithLine(ctx, {
      organizationId,
      title: "Missing Booking After Cap",
      status: "approved",
      startsAt: hiddenBase + 2_000,
      endsAt: hiddenBase + HOUR_MS + 2_000,
    });
    await ctx.t.run((c) => c.db.delete("bookings", deletedBookingId));

    let inbox = await ctx.tMaker.query(api.admin.inbox.getStaffInbox, {
      organizationId,
    });
    expect(inbox.todaySchedule.items).toHaveLength(25);
    expect(inbox.truncated.todaySchedule).toBe(false);

    const extraStartsAt = hiddenBase + 3_000;
    await insertBookingWithLine(ctx, {
      organizationId,
      title: "Visible 26th",
      status: "approved",
      startsAt: extraStartsAt,
      endsAt: extraStartsAt + HOUR_MS,
    });
    inbox = await ctx.tMaker.query(api.admin.inbox.getStaffInbox, {
      organizationId,
    });
    expect(inbox.todaySchedule.items).toHaveLength(25);
    expect(inbox.truncated.todaySchedule).toBe(true);
  });

  test("historical booking lines in the 31-day lookback do not starve today's rows", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(
      ctx,
      "Final Review Today Starvation",
    );
    const now = Date.now();
    const bounds = zonedDayBounds("Asia/Manila", now);
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 205; index += 1) {
        const startsAt = bounds.startMs - 30 * DAY_MS + index * 60_000;
        const bookingId = await c.db.insert("bookings", {
          organizationId,
          kind: "service_job",
          participantProfileId: ctx.makerId,
          title: `Historical ${index}`,
          description: "historical fixture",
          notes: "",
          status: "approved",
          totalCents: 10_000,
          totalPaidCents: 0,
          stockAllocated: false,
        });
        await c.db.insert("bookingLines", {
          organizationId,
          bookingId,
          itemId: "laser",
          description: "Historical line",
          startsAt,
          endsAt: startsAt + HOUR_MS,
          quantity: 60,
          setupFeeCents: 0,
          timeCostCents: 10_000,
          materialCostCents: 0,
          lineTotalCents: 10_000,
          rateCents: 10_000,
          unitName: "minute",
          durationMinutes: 60,
        });
      }
    });
    const todayStartsAt = bounds.startMs + 12 * HOUR_MS;
    const todayBookingId = await insertBookingWithLine(ctx, {
      organizationId,
      title: "Today Survives Historical Flood",
      status: "approved",
      startsAt: todayStartsAt,
      endsAt: todayStartsAt + HOUR_MS,
    });
    const inbox = await ctx.tMaker.query(api.admin.inbox.getStaffInbox, {
      organizationId,
    });
    expect(
      inbox.todaySchedule.items.some((row) => row.bookingId === todayBookingId),
    ).toBe(true);
  });
});

describe("final review: UTF-16 bounded persistence", () => {
  test("audit field bounding never exceeds UTF-16 maxLength or splits surrogate pairs", async () => {
    const inserted: Array<Record<string, unknown>> = [];
    const ctx = {
      db: {
        insert: async (_table: "auditEvents", row: Record<string, unknown>) => {
          inserted.push(row);
          return "audit_1" as Id<"auditEvents">;
        },
      },
    } as unknown as Pick<MutationCtx, "db">;

    const emoji = "😀";
    const details = emoji.repeat(1_200);
    await writeAudit(ctx, {
      action: emoji.repeat(100),
      targetType: emoji.repeat(100),
      targetId: emoji.repeat(300),
      details,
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

    // Boundary where the suffix budget lands in the middle of an emoji pair.
    const boundaryRows: Array<Record<string, unknown>> = [];
    const boundaryCtx = {
      db: {
        insert: async (_table: "auditEvents", row: Record<string, unknown>) => {
          boundaryRows.push(row);
          return "audit_2" as Id<"auditEvents">;
        },
      },
    } as unknown as Pick<MutationCtx, "db">;
    const suffix = "...[truncated]";
    const boundaryDetails = `a${emoji.repeat(1_100)}`;
    await writeAudit(boundaryCtx, {
      action: "a".repeat(200),
      targetType: "t".repeat(100),
      targetId: "id".repeat(300),
      details: boundaryDetails,
    });
    const first = boundaryRows[0];
    if (!first) throw new Error("missing boundary audit row");
    const bounded = first.details as string;
    expect(bounded.length).toBeLessThanOrEqual(2_000);
    // The pair boundary falls one code unit before the suffix budget, so the
    // longest surrogate-safe value with the full suffix is 1,999 code units.
    expect(bounded.length).toBe(1_999);
    expect(bounded.endsWith(suffix)).toBe(true);
    expect(hasLoneSurrogate(bounded)).toBe(false);
  });

  test("moderation/provider persisted error sanitizers keep emoji output bounded and surrogate-safe", () => {
    const emojiRun = "😀".repeat(600);
    const moderationMessage = sanitizeModerationErrorMessage(
      new Error(emojiRun),
      101,
    );
    expect(moderationMessage.length).toBeLessThanOrEqual(101);
    expect(hasLoneSurrogate(moderationMessage)).toBe(false);
    expect(moderationMessage).toBe("😀".repeat(50));

    const providerMessage = sanitizeProviderErrorMessage(emojiRun, {
      maxLength: 101,
    });
    expect(providerMessage.length).toBeLessThanOrEqual(101);
    expect(hasLoneSurrogate(providerMessage)).toBe(false);
    expect(providerMessage).toBe("😀".repeat(50));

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
        {
          organizationId: orgB,
          conversationId,
          title: "Retry Uniform Thread",
        },
      );

      const fixtures = await ctx.t.run(async (c) => {
        const eventTypeId = await c.db.insert("eventTypes", {
          organizationId: orgB,
          name: "Foreign Retry Event",
          slug: "foreign-retry-event",
          description: "fixture",
          timeZone: "Asia/Manila",
          durationMinutes: 60,
          capacity: 5,
          visibility: "public",
          status: "active",
          moderationStatus: "failed",
        });
        const resourceId = await c.db.insert("catalogResources", {
          organizationId: orgB,
          name: "Foreign Retry Resource",
          category: "machine",
          type: "laser",
          description: "fixture",
          status: "available",
          quantityTotal: 1,
          imageFileIds: [],
          moderationStatus: "failed",
        });
        const materialId = await c.db.insert("catalogMaterials", {
          organizationId: orgB,
          name: "Foreign Retry Material",
          category: "Filament",
          unit: "g",
          currentStockMilli: 1000,
          moderationStatus: "failed",
        });
        const bookingId = await c.db.insert("bookings", {
          organizationId: orgB,
          kind: "service_job",
          participantProfileId: ctx.makerId,
          title: "Foreign Retry Booking",
          description: "fixture",
          notes: "",
          status: "pending",
          totalCents: 0,
          totalPaidCents: 0,
          stockAllocated: false,
          moderationStatus: "failed",
        });
        const messageId = await c.db.insert("commsMessages", {
          organizationId: orgB,
          conversationId,
          threadId,
          senderKind: "system",
          content: "foreign retry",
          moderationStatus: "failed",
          createdAt: Date.now(),
        });
        const missingIds = {
          eventType: await c.db.insert("eventTypes", {
            organizationId: orgB,
            name: "Missing Event",
            slug: "missing-retry-event",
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
            name: "Missing Resource",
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
            name: "Missing Material",
            category: "Filament",
            unit: "g",
            currentStockMilli: 1000,
            moderationStatus: "failed",
          }),
          booking: await c.db.insert("bookings", {
            organizationId: orgB,
            kind: "service_job",
            participantProfileId: ctx.makerId,
            title: "Missing Booking",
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
            content: "missing retry",
            moderationStatus: "failed",
            createdAt: Date.now(),
          }),
        };
        await c.db.delete("eventTypes", missingIds.eventType);
        await c.db.delete("catalogResources", missingIds.catalogResource);
        await c.db.delete("catalogMaterials", missingIds.catalogMaterial);
        await c.db.delete("bookings", missingIds.booking);
        await c.db.delete("commsMessages", missingIds.commsMessage);
        return {
          present: {
            eventType: eventTypeId,
            catalogResource: resourceId,
            catalogMaterial: materialId,
            booking: bookingId,
            commsMessage: messageId,
          },
          missing: missingIds,
        };
      });

      const runRetry = async (
        targetType:
          | "eventType"
          | "catalogResource"
          | "catalogMaterial"
          | "booking"
          | "commsMessage",
        targetId: string,
      ): Promise<{ message: string; queries: number }> => {
        return await ctx.t.run(async (c) => {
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
          const wrappedCtx = {
            ...c,
            db: dbProxy,
          } as unknown as MutationCtx;
          let message = "";
          try {
            await retryTargetModeration(wrappedCtx, {
              organizationId: orgA,
              actorProfileId: ctx.makerId,
              targetType,
              targetId,
            });
          } catch (error) {
            message = error instanceof Error ? error.message : String(error);
          }
          return { message, queries };
        });
      };

      const targetTypes = [
        "eventType",
        "catalogResource",
        "catalogMaterial",
        "booking",
        "commsMessage",
      ] as const;
      for (const targetType of targetTypes) {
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
      const organizationId = await createOrg(ctx, "Malformed Task Org");
      const resourceId = await ctx.t.run((c) =>
        c.db.insert("catalogResources", {
          organizationId,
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
      openaiMock.create.mockImplementation(async (params: unknown) => {
        const input =
          typeof params === "object" &&
          params !== null &&
          "input" in params &&
          Array.isArray((params as { input?: unknown }).input)
            ? (params as { input: unknown[] }).input
            : [];
        return {
          results: input.map(() => ({ flagged: false, categories: {} })),
        };
      });

      // Enqueue rejects a missing organization for a text target.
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

      // Sweep/claim terminal-fails a malformed task without calling provider.
      const taskId = await ctx.t.run(async (c) => {
        const id = await c.db.insert("moderationTasks", {
          targetType: "catalogResource",
          targetId: resourceId,
          texts: ["malformed sweep text"],
          status: "pending",
          attempts: 0,
          nextAttemptAt: 0,
        });
        await c.db.patch("catalogResources", resourceId, {
          moderationTaskId: id,
        });
        return id;
      });
      const sweep = await ctx.t.action(
        internal.content.moderationQueue.processDueModerationTasks,
        { limit: 25, now: Date.now() + 1_000 },
      );
      expect(sweep.skipped).toBe(1);
      expect(openaiMock.create).not.toHaveBeenCalled();
      const failed = await ctx.t.query(
        internal.content.moderationQueue.getModerationTask,
        { taskId },
      );
      expect(failed).toMatchObject({
        status: "failed",
        attempts: 1,
        lastError: "Moderation task is malformed: missing organizationId",
        texts: [],
      });
      expect(failed?.leaseUntil).toBeUndefined();
      expect(await scheduledJobNames(ctx)).not.toContain(
        expect.stringContaining("processModerationTask"),
      );
      // Second sweep cannot retry or call the provider.
      await ctx.t.action(
        internal.content.moderationQueue.processDueModerationTasks,
        { limit: 25, now: Date.now() + 2_000 },
      );
      expect(openaiMock.create).not.toHaveBeenCalled();

      // Explicit claim on another malformed task also terminal-fails it.
      const claimTaskId = await ctx.t.run((c) =>
        c.db.insert("moderationTasks", {
          targetType: "catalogResource",
          targetId: resourceId,
          texts: ["malformed claim"],
          status: "pending",
          attempts: 0,
          nextAttemptAt: 0,
        }),
      );
      const claim = await ctx.t.mutation(
        internal.content.moderationQueue.claimModerationTask,
        { taskId: claimTaskId, now: Date.now(), leaseMs: 60_000 },
      );
      expect(claim).toEqual({ claimed: false });
      expect(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: claimTaskId,
        }),
      ).toMatchObject({ status: "failed", texts: [] });

      // Apply on a malformed task fails it closed instead of applying results.
      const applyTaskId = await ctx.t.run(async (c) => {
        const now = Date.now();
        return await c.db.insert("moderationTasks", {
          targetType: "catalogResource",
          targetId: resourceId,
          texts: ["malformed apply"],
          status: "pending",
          attempts: 0,
          nextAttemptAt: 0,
          leaseUntil: now + 60_000,
        });
      });
      const applyTask = await ctx.t.run((c) =>
        c.db.get("moderationTasks", applyTaskId),
      );
      if (!applyTask?.leaseUntil) throw new Error("missing lease");
      await expect(
        ctx.t.mutation(
          internal.content.moderationQueue.applyModerationTaskResult,
          {
            taskId: applyTaskId,
            flagged: false,
            categories: "",
            leaseUntil: applyTask.leaseUntil,
          },
        ),
      ).resolves.toEqual({ applied: false });
      expect(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: applyTaskId,
        }),
      ).toMatchObject({ status: "failed", texts: [] });
      expect(
        await ctx.t.run((c) => c.db.get("catalogResources", resourceId)),
      ).toMatchObject({ moderationStatus: "pending" });
      expect(openaiMock.create).not.toHaveBeenCalled();

      // A text task with a valid org but malformed targetId also terminal-fails
      // before any provider call.
      const invalidTargetTaskId = await ctx.t.run((c) =>
        c.db.insert("moderationTasks", {
          organizationId,
          targetType: "catalogResource",
          targetId: "not-a-valid-id",
          texts: ["malformed target"],
          status: "pending",
          attempts: 0,
          nextAttemptAt: 0,
        }),
      );
      await ctx.t.action(
        internal.content.moderationQueue.processDueModerationTasks,
        { limit: 25, now: Date.now() + 3_000 },
      );
      expect(openaiMock.create).not.toHaveBeenCalled();
      expect(
        await ctx.t.query(internal.content.moderationQueue.getModerationTask, {
          taskId: invalidTargetTaskId,
        }),
      ).toMatchObject({
        status: "failed",
        lastError: "Moderation task is malformed: invalid targetId",
        texts: [],
      });

      // Legitimate untagged file tasks still enqueue, claim, and apply clean.
      const fileId = await ctx.t.run(async (c) => {
        const storageId = await c.storage.store(
          new Blob(["untagged-file-bytes"], { type: "image/png" }),
        );
        return await c.db.insert("fileRecords", {
          storageId,
          originalName: "untagged.png",
          mimeType: "image/png",
          status: "pending",
          moderationStatus: "pending",
          uploadedBy: ctx.makerId,
        });
      });
      const untaggedTaskId = await ctx.t.run((c) =>
        enqueueFileModerationTask(c, { fileId }),
      );
      const untaggedTask = await ctx.t.query(
        internal.content.moderationQueue.getModerationTask,
        { taskId: untaggedTaskId },
      );
      expect(untaggedTask?.organizationId).toBeUndefined();
      const fileClaim = await ctx.t.mutation(
        internal.content.moderationQueue.claimModerationTask,
        { taskId: untaggedTaskId, now: Date.now(), leaseMs: 60_000 },
      );
      expect(fileClaim.claimed).toBe(true);
      if (!fileClaim.claimed) throw new Error("expected file claim");
      await expect(
        ctx.t.mutation(
          internal.content.moderationQueue.applyModerationTaskResult,
          {
            taskId: untaggedTaskId,
            flagged: false,
            categories: "",
            leaseUntil: fileClaim.leaseUntil,
            mimeType: "image/png",
          },
        ),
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
      const organizationId = await createOrg(ctx, "Batch Budget Org");
      const totalTasks = 12;
      const taskIds = await ctx.t.run(async (c) => {
        const ids: Array<Id<"moderationTasks">> = [];
        for (let index = 0; index < totalTasks; index += 1) {
          const resourceId = await c.db.insert("catalogResources", {
            organizationId,
            name: `Budget Resource ${index}`,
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
            texts: [`budget text ${index}`],
            status: "pending",
            attempts: 0,
            nextAttemptAt: 0,
          });
          await c.db.patch("catalogResources", resourceId, {
            moderationTaskId: taskId,
          });
          ids.push(taskId);
        }
        return ids;
      });
      openaiMock.create.mockImplementation(async (params: unknown) => {
        const input =
          typeof params === "object" &&
          params !== null &&
          "input" in params &&
          Array.isArray((params as { input?: unknown }).input)
            ? (params as { input: unknown[] }).input
            : [];
        return {
          results: input.map(() => ({ flagged: false, categories: {} })),
        };
      });

      const now = Date.now() + 1_000;
      const first = await ctx.t.action(
        internal.content.moderationQueue.processDueModerationTasks,
        { limit: 200, now },
      );
      expect(first.processed).toBeGreaterThan(0);
      expect(first.processed).toBeLessThan(totalTasks);
      expect(openaiMock.create).toHaveBeenCalledTimes(first.processed);
      const names = await scheduledJobNames(ctx);
      expect(
        names.some((name) => name.includes("processDueModerationTasks")),
      ).toBe(true);

      const afterFirst = await ctx.t.run((c) =>
        Promise.all(taskIds.map((id) => c.db.get("moderationTasks", id))),
      );
      const pendingAfterFirst = afterFirst.filter(
        (row) => row?.status === "pending",
      );
      expect(pendingAfterFirst.length).toBeGreaterThan(0);
      expect(pendingAfterFirst.length).toBe(totalTasks - first.processed);

      const second = await ctx.t.action(
        internal.content.moderationQueue.processDueModerationTasks,
        { limit: 200, now },
      );
      expect(second.processed).toBe(pendingAfterFirst.length);
      expect(openaiMock.create).toHaveBeenCalledTimes(totalTasks);
    });
  });

  test("processDueModerationTasks skips actively leased rows without hot-looping or starving unleased tasks", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Leased Prefix Org");
      const base = Date.now();
      const taskIds = await ctx.t.run(async (c) => {
        const ids: Array<Id<"moderationTasks">> = [];
        for (let index = 0; index < 12; index += 1) {
          const resourceId = await c.db.insert("catalogResources", {
            organizationId,
            name: `Leased Resource ${index}`,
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
            texts: [`leased text ${index}`],
            status: "pending",
            attempts: 0,
            nextAttemptAt: 0,
            // First 11 rows are actively leased; the 12th is claimable.
            ...(index < 11 ? { leaseUntil: base + 60_000 } : {}),
          });
          await c.db.patch("catalogResources", resourceId, {
            moderationTaskId: taskId,
          });
          ids.push(taskId);
        }
        return ids;
      });
      openaiMock.create.mockImplementation(async (params: unknown) => {
        const input =
          typeof params === "object" &&
          params !== null &&
          "input" in params &&
          Array.isArray((params as { input?: unknown }).input)
            ? (params as { input: unknown[] }).input
            : [];
        return {
          results: input.map(() => ({ flagged: false, categories: {} })),
        };
      });

      const lastTaskId = taskIds[11];
      if (!lastTaskId) throw new Error("missing unleased task fixture");
      const due = await ctx.t.query(
        internal.content.moderationQueue.getDueModerationTasks,
        { now: base, limit: 200 },
      );
      expect(due.map((row) => row._id)).toEqual([lastTaskId]);

      const result = await ctx.t.action(
        internal.content.moderationQueue.processDueModerationTasks,
        { limit: 200, now: base },
      );
      expect(result).toEqual({ processed: 1, skipped: 0, errors: 0 });
      expect(openaiMock.create).toHaveBeenCalledTimes(1);
      const names = await scheduledJobNames(ctx);
      expect(
        names.some((name) => name.includes("processDueModerationTasks")),
      ).toBe(false);

      // When every due row is actively leased, no continuation is scheduled.
      await ctx.t.run((c) =>
        c.db.patch("moderationTasks", lastTaskId, {
          leaseUntil: base + 60_000,
        }),
      );
      const leasedOnly = await ctx.t.action(
        internal.content.moderationQueue.processDueModerationTasks,
        { limit: 200, now: base },
      );
      expect(leasedOnly).toEqual({ processed: 0, skipped: 0, errors: 0 });
      const afterNames = await scheduledJobNames(ctx);
      expect(
        afterNames.some((name) => name.includes("processDueModerationTasks")),
      ).toBe(false);
    });
  });

  test("processDueModerationTasks stops at the wall-clock budget and schedules continuation", async () => {
    await withEnv(QUEUE_ENV, async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Wall Clock Budget Org");
      const base = Date.now();
      await ctx.t.run(async (c) => {
        for (let index = 0; index < 5; index += 1) {
          const resourceId = await c.db.insert("catalogResources", {
            organizationId,
            name: `Wall Resource ${index}`,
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
            texts: [`wall text ${index}`],
            status: "pending",
            attempts: 0,
            nextAttemptAt: 0,
          });
          await c.db.patch("catalogResources", resourceId, {
            moderationTaskId: taskId,
          });
        }
      });
      openaiMock.create.mockImplementation(async (params: unknown) => {
        vi.setSystemTime(Date.now() + 30_000);
        const input =
          typeof params === "object" &&
          params !== null &&
          "input" in params &&
          Array.isArray((params as { input?: unknown }).input)
            ? (params as { input: unknown[] }).input
            : [];
        return {
          results: input.map(() => ({ flagged: false, categories: {} })),
        };
      });

      await withFakeClock(base, async () => {
        const result = await ctx.t.action(
          internal.content.moderationQueue.processDueModerationTasks,
          { limit: 200, now: base },
        );
        expect(result.processed).toBe(2);
        expect(openaiMock.create).toHaveBeenCalledTimes(2);
      });
      const names = await scheduledJobNames(ctx);
      expect(
        names.some((name) => name.includes("processDueModerationTasks")),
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
    const result = await processModerationTask(ctx, {
      taskId: fileTask._id,
    });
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
    let resolvedSignal: AbortSignal | undefined;
    await expect(
      withAbortableTimeout({
        provider: "test",
        timeoutMs: 1_000,
        message: "timed out",
        operation: async (signal) => {
          resolvedSignal = signal;
          return "ok";
        },
      }),
    ).resolves.toBe("ok");
    expect(resolvedSignal?.aborted).toBe(true);

    let rejectedSignal: AbortSignal | undefined;
    await expect(
      withAbortableTimeout({
        provider: "test",
        timeoutMs: 1_000,
        message: "timed out",
        operation: async (signal) => {
          rejectedSignal = signal;
          throw new Error("operation failed early");
        },
      }),
    ).rejects.toThrow("operation failed early");
    expect(rejectedSignal?.aborted).toBe(true);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      let rejectLate: ((error: unknown) => void) | undefined;
      await expect(
        withAbortableTimeout({
          provider: "test",
          timeoutMs: 5,
          message: "timed out",
          operation: () =>
            new Promise((_, reject) => {
              rejectLate = reject;
            }),
        }),
      ).rejects.toThrow("timed out");
      rejectLate?.(new Error("late rejection after timeout"));
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("withAbortableTimeout early sibling failure aborts the other operation without leaking unhandled rejections", async () => {
    let siblingAborted = false;
    let siblingStarted = false;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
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
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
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
