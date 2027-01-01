import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import type { MutationCtx } from "../convex/_generated/server";
import * as endpointModeration from "../convex/content/moderation";
import * as moderationService from "../convex/content/service/moderation";
import {
  isModerationStaff,
  MODERATION_LIMITS,
  moderateTextItems,
  validateTextContent,
} from "../convex/content/service/moderation";
import { applyModerationTargetState } from "../convex/content/service/moderationTargets";
import { createOrg } from "./fixtures";
import { setupUsers } from "./helper";
import { withEnv } from "./testEnv";

const openaiMock = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("openai", () => ({
  default: class MockOpenAI {
    moderations = { create: openaiMock.create };
  },
}));

describe("content moderation service adapter contract", () => {
  beforeEach(() => {
    openaiMock.create.mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("endpoint module re-exports shared db-free helpers from the service", () => {
    expect(endpointModeration.MODERATION_LIMITS).toBe(
      moderationService.MODERATION_LIMITS,
    );
    expect(endpointModeration.assertMaxLength).toBe(
      moderationService.assertMaxLength,
    );
    expect(endpointModeration.normalizeBoundedText).toBe(
      moderationService.normalizeBoundedText,
    );
    expect(endpointModeration.sameTextList).toBe(
      moderationService.sameTextList,
    );
    expect(endpointModeration.isModerationStaff).toBe(
      moderationService.isModerationStaff,
    );
    expect(endpointModeration.stripModerationMetadata).toBe(
      moderationService.stripModerationMetadata,
    );
    expect(endpointModeration.moderateTextItems).toBe(
      moderationService.moderateTextItems,
    );
    expect(endpointModeration.textModerationBypassEnabled).toBe(
      moderationService.textModerationBypassEnabled,
    );
    expect(MODERATION_LIMITS.maxTexts).toBe(20);
  });

  test("isModerationStaff delegates to policy for roles and platform admins", () => {
    for (const [input, expected] of [
      [{ orgRole: "owner" as const, profile: { privileges: [] } }, true],
      [{ orgRole: "admin" as const, profile: { privileges: [] } }, true],
      [{ orgRole: "staff" as const, profile: { privileges: [] } }, true],
      [{ orgRole: "member" as const, profile: { privileges: [] } }, false],
      [
        {
          orgRole: "member" as const,
          profile: { privileges: ["platform.admin"] },
        },
        true,
      ],
      [{ orgRole: null, profile: { privileges: ["platform.admin"] } }, false],
      [
        {
          orgRole: "member" as const,
          platformAdmin: true,
          profile: { privileges: [] },
        },
        true,
      ],
    ] as const) {
      expect(isModerationStaff(input)).toBe(expected);
    }
  });

  test("moderateTextItems injects the SDK client into the provider adapter with a single attempt", async () => {
    await withEnv({ OPENAI_API_KEY: "test-key" }, async () => {
      openaiMock.create.mockResolvedValueOnce({
        results: [
          {
            flagged: true,
            categories: { violence: true, unknown_cat: true, hate: false },
          },
          { flagged: false, categories: { violence: false } },
        ],
      });
      await expect(
        moderateTextItems(["alpha", "   ", "beta"]),
      ).resolves.toEqual({
        flagged: true,
        categories: "unknown_cat, violent content",
      });
      expect(openaiMock.create).toHaveBeenCalledTimes(1);
      expect(openaiMock.create.mock.calls[0]?.[0]).toEqual({
        model: "omni-moderation-latest",
        input: [
          { type: "text", text: "alpha" },
          { type: "text", text: "beta" },
        ],
      });

      openaiMock.create.mockReset();
      openaiMock.create.mockResolvedValueOnce({
        results: [{ flagged: false, categories: { violence: true } }],
      });
      await expect(moderateTextItems(["contradictory"])).rejects.toThrow(
        /malformed: flagged is false but category violence is true/,
      );

      openaiMock.create.mockReset();
      openaiMock.create.mockRejectedValueOnce(
        Object.assign(new Error("provider exploded secret-body"), {
          status: 503,
          cause: new Error("raw-provider-cause"),
        }),
      );
      const sdkError = await moderateTextItems(["bad"]).catch(
        (error: unknown) => error,
      );
      expect(sdkError).toBeInstanceOf(Error);
      const message = String((sdkError as Error).message);
      expect(message).toBe("OpenAI moderation request failed with status 503");
      expect(message).not.toContain("provider exploded");
      expect(message).not.toContain("secret-body");
      expect((sdkError as Error).cause).toBeUndefined();
      expect(openaiMock.create).toHaveBeenCalledTimes(1);
    });

    openaiMock.create.mockReset();
    await withEnv({ OPENAI_API_KEY: undefined }, async () => {
      await expect(moderateTextItems(["hello"])).rejects.toThrow(
        /OPENAI_API_KEY is not configured/,
      );
      expect(openaiMock.create).not.toHaveBeenCalled();
    });
  });

  test("validateTextContent service enforces bounds, exact bypass and unavailable mapping", async () => {
    await withEnv(
      { ALLOW_UNMODERATED_TEXT: "true", OPENAI_API_KEY: undefined },
      async () => {
        await expect(validateTextContent(["hello", "  "])).resolves.toEqual({
          flagged: false,
          categories: "",
        });
        for (const [texts, pattern] of [
          [Array.from({ length: 51 }, () => "x"), /at most 50/],
          [["x".repeat(10_001)], /at most 10000/],
          [
            [...Array.from({ length: 5 }, () => "y".repeat(10_000)), "x"],
            /at most 50000 characters in total/,
          ],
        ] as const) {
          await expect(validateTextContent([...texts])).rejects.toThrow(
            pattern,
          );
        }
        expect(openaiMock.create).not.toHaveBeenCalled();
      },
    );

    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    await withEnv({ ALLOW_UNMODERATED_TEXT: "TRUE" }, async () => {
      await expect(validateTextContent(["hello"])).rejects.toThrow(
        /Text moderation is not configured/,
      );
    });
    await withEnv(
      { ALLOW_UNMODERATED_TEXT: undefined, OPENAI_API_KEY: "test-key" },
      async () => {
        openaiMock.create.mockRejectedValueOnce(new Error("boom"));
        await expect(validateTextContent(["hello"])).rejects.toThrow(
          /Text moderation is unavailable/,
        );
      },
    );
    expect(consoleError).toHaveBeenCalled();
    const logged = consoleError.mock.calls.flat().map(String).join(" ");
    expect(logged).toContain("Text content validation failed");
    expect(logged).toContain("OpenAI moderation request failed");
    expect(logged).not.toContain("boom");
  });

  test("text target applyState is strictly O(1) without scanning organizations and fails closed on omitted/mismatched org", async () => {
    const ctx = await setupUsers();
    const orgA = await createOrg(ctx, "O1 Adapter Org A");
    const orgB = await createOrg(ctx, "O1 Adapter Org B");

    const { conversationId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      {
        organizationId: orgA,
        title: "O1 Adapter Chat",
      },
    );
    const { threadId } = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      {
        organizationId: orgA,
        conversationId,
        title: "O1 Adapter Thread",
      },
    );

    const targets = await ctx.t.run(async (c) => {
      const eventTypeId = await c.db.insert("eventTypes", {
        organizationId: orgA,
        name: "O1 Event",
        slug: "o1-event",
        description: "O1 fixture",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        visibility: "public",
        status: "active",
        moderationStatus: "pending",
      });
      const resourceId = await c.db.insert("catalogResources", {
        organizationId: orgA,
        name: "O1 Resource",
        category: "machine",
        type: "laser",
        description: "O1 fixture",
        status: "available",
        quantityTotal: 1,
        imageFileIds: [],
        moderationStatus: "pending",
      });
      const materialId = await c.db.insert("catalogMaterials", {
        organizationId: orgA,
        name: "O1 Material",
        category: "Filament",
        unit: "g",
        currentStockMilli: 1000,
        moderationStatus: "pending",
      });
      const bookingId = await c.db.insert("bookings", {
        organizationId: orgA,
        kind: "service_job",
        participantProfileId: ctx.makerId,
        title: "O1 Booking",
        description: "O1 fixture",
        notes: "notes",
        status: "pending",
        totalCents: 0,
        totalPaidCents: 0,
        stockAllocated: false,
        moderationStatus: "pending",
      });
      const messageId = await c.db.insert("commsMessages", {
        organizationId: orgA,
        conversationId,
        threadId,
        senderKind: "system",
        content: "O1 fixture",
        moderationStatus: "pending",
        createdAt: Date.now(),
      });
      return [
        { targetType: "eventType", table: "eventTypes", targetId: eventTypeId },
        {
          targetType: "catalogResource",
          table: "catalogResources",
          targetId: resourceId,
        },
        {
          targetType: "catalogMaterial",
          table: "catalogMaterials",
          targetId: materialId,
        },
        { targetType: "booking", table: "bookings", targetId: bookingId },
        {
          targetType: "commsMessage",
          table: "commsMessages",
          targetId: messageId,
        },
      ] as const;
    });

    const withDbCounters = async <T>(
      fn: (wrappedCtx: MutationCtx) => Promise<T>,
    ) => {
      let queries = 0;
      let gets = 0;
      let result: T | undefined;
      let error: unknown;
      try {
        result = await ctx.t.run(async (c) => {
          const dbProxy = new Proxy(c.db, {
            get(target, prop, receiver) {
              if (prop === "query") {
                return (...args: unknown[]) => {
                  queries += 1;
                  return Reflect.apply(target.query, target, args);
                };
              }
              if (prop === "get") {
                return (...args: unknown[]) => {
                  gets += 1;
                  return Reflect.apply(target.get, target, args);
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          });
          return await fn({ ...c, db: dbProxy } as unknown as MutationCtx);
        });
      } catch (caught) {
        error = caught;
      }
      return { result, error, queries, gets };
    };

    const cleanState = {
      moderationStatus: "clean" as const,
      moderationCategory: undefined,
    };
    for (const fixture of targets) {
      const readDoc = () =>
        ctx.t.run((rc) => rc.db.get(fixture.table, fixture.targetId));
      const before = JSON.stringify(await readDoc());

      expect(
        await withDbCounters((c) =>
          applyModerationTargetState(
            c,
            fixture.targetType,
            fixture.targetId,
            cleanState,
          ),
        ),
        `${fixture.targetType} omitted org`,
      ).toEqual({ result: false, error: undefined, queries: 0, gets: 0 });
      expect(JSON.stringify(await readDoc())).toBe(before);

      expect(
        await withDbCounters((c) =>
          applyModerationTargetState(
            c,
            fixture.targetType,
            fixture.targetId,
            cleanState,
            orgB,
          ),
        ),
        `${fixture.targetType} mismatched org`,
      ).toEqual({ result: false, error: undefined, queries: 0, gets: 1 });
      expect(JSON.stringify(await readDoc())).toBe(before);

      const valid = await withDbCounters((c) =>
        applyModerationTargetState(
          c,
          fixture.targetType,
          fixture.targetId,
          cleanState,
          orgA,
        ),
      );
      expect(valid.error, `${fixture.targetType} valid org`).toBeUndefined();
      expect(valid.result, `${fixture.targetType} valid org`).toBe(true);
      expect(valid.queries, `${fixture.targetType} valid org queries`).toBe(0);
      expect(JSON.stringify(await readDoc())).toContain(
        '"moderationStatus":"clean"',
      );

      const illegal = await withDbCounters((c) =>
        applyModerationTargetState(
          c,
          fixture.targetType,
          fixture.targetId,
          { moderationStatus: "flagged", moderationCategory: "hate" },
          orgA,
        ),
      );
      expect(
        illegal.error,
        `${fixture.targetType} illegal transition`,
      ).toBeInstanceOf(Error);
      expect(illegal.queries).toBe(0);
    }
  });
});
