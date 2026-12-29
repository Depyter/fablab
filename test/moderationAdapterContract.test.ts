import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import type { MutationCtx } from "../convex/_generated/server";
import * as endpointModeration from "../convex/content/moderation";
import * as moderationService from "../convex/content/service/moderation";
import {
  isModerationStaff,
  MODERATION_LIMITS,
  moderateTextItems,
  validateTextContent,
} from "../convex/content/service/moderation";
import { getModerationTargetAdapter } from "../convex/content/service/moderationTargets";
import { setupUsers } from "./helper";
import { withEnv } from "./testEnv";

const openaiMock = vi.hoisted(() => ({
  create: vi.fn(),
}));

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
    for (const orgRole of ["owner", "admin", "staff"] as const) {
      expect(isModerationStaff({ orgRole, profile: { privileges: [] } })).toBe(
        true,
      );
    }
    expect(
      isModerationStaff({ orgRole: "member", profile: { privileges: [] } }),
    ).toBe(false);
    expect(
      isModerationStaff({
        orgRole: "member",
        profile: { privileges: ["platform.admin"] },
      }),
    ).toBe(true);
    // Platform admins still need org membership (no cross-org bypass).
    expect(
      isModerationStaff({
        orgRole: null,
        profile: { privileges: ["platform.admin"] },
      }),
    ).toBe(false);
    expect(
      isModerationStaff({
        orgRole: "member",
        platformAdmin: true,
        profile: { privileges: [] },
      }),
    ).toBe(true);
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

      // Contradictory provider response (flagged: false with a true category)
      // must fail closed as malformed rather than silently passing.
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
      expect(String((sdkError as Error).message)).toBe(
        "OpenAI moderation request failed with status 503",
      );
      expect(String((sdkError as Error).message)).not.toContain(
        "provider exploded",
      );
      expect(String((sdkError as Error).message)).not.toContain("secret-body");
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
        await expect(
          validateTextContent(Array.from({ length: 51 }, () => "x")),
        ).rejects.toThrow(/at most 50/);
        await expect(validateTextContent(["x".repeat(10_001)])).rejects.toThrow(
          /at most 10000/,
        );
        await expect(
          validateTextContent([
            ...Array.from({ length: 5 }, () => "y".repeat(10_000)),
            "x",
          ]),
        ).rejects.toThrow(/at most 50000 characters in total/);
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
    const logged = consoleError.mock.calls
      .flat()
      .map((part) => String(part))
      .join(" ");
    expect(logged).toContain("Text content validation failed");
    expect(logged).toContain("OpenAI moderation request failed");
    expect(logged).not.toContain("boom");
  });

  test("text target applyState is strictly O(1) without scanning organizations and fails closed on omitted/mismatched org", async () => {
    const ctx = await setupUsers();
    const orgA = (
      await ctx.tMaker.mutation(api.identity.organizations.createOrganization, {
        name: "O1 Adapter Org A",
      })
    ).organizationId as Id<"organizations">;
    const orgB = (
      await ctx.tMaker.mutation(api.identity.organizations.createOrganization, {
        name: "O1 Adapter Org B",
      })
    ).organizationId as Id<"organizations">;

    const { conversationId } = await ctx.tMaker.mutation(
      api.comms.chat.createConversation,
      { organizationId: orgA, title: "O1 Adapter Chat" },
    );
    const { threadId } = await ctx.tMaker.mutation(
      api.comms.chat.createThread,
      {
        organizationId: orgA,
        conversationId,
        title: "O1 Adapter Thread",
      },
    );

    const ids = await ctx.t.run(async (c) => {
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
      return { eventTypeId, resourceId, materialId, bookingId, messageId };
    });

    const targets = [
      {
        targetType: "eventType" as const,
        targetId: ids.eventTypeId,
        read: () => ctx.t.run((rc) => rc.db.get("eventTypes", ids.eventTypeId)),
      },
      {
        targetType: "catalogResource" as const,
        targetId: ids.resourceId,
        read: () =>
          ctx.t.run((rc) => rc.db.get("catalogResources", ids.resourceId)),
      },
      {
        targetType: "catalogMaterial" as const,
        targetId: ids.materialId,
        read: () =>
          ctx.t.run((rc) => rc.db.get("catalogMaterials", ids.materialId)),
      },
      {
        targetType: "booking" as const,
        targetId: ids.bookingId,
        read: () => ctx.t.run((rc) => rc.db.get("bookings", ids.bookingId)),
      },
      {
        targetType: "commsMessage" as const,
        targetId: ids.messageId,
        read: () =>
          ctx.t.run((rc) => rc.db.get("commsMessages", ids.messageId)),
      },
    ];

    const withDbCounters = async <T>(
      fn: (wrappedCtx: MutationCtx) => Promise<T>,
    ): Promise<{ result: T; queries: number; gets: number }> => {
      let queries = 0;
      let gets = 0;
      const result = await ctx.t.run(async (c) => {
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
        const wrappedCtx = { ...c, db: dbProxy } as unknown as MutationCtx;
        return await fn(wrappedCtx);
      });
      return { result, queries, gets };
    };

    for (const fixture of targets) {
      const adapter = getModerationTargetAdapter(fixture.targetType);
      const before = JSON.stringify(await fixture.read());

      // Omitted organizationId fails closed with zero DB reads.
      const omitted = await withDbCounters((c) =>
        adapter.applyState(c, fixture.targetId, {
          moderationStatus: "clean",
          moderationCategory: undefined,
        }),
      );
      expect(omitted, `${fixture.targetType} omitted org`).toEqual({
        result: false,
        queries: 0,
        gets: 0,
      });
      expect(JSON.stringify(await fixture.read())).toBe(before);

      // Mismatched organizationId fails closed in a single O(1) get, no scans.
      const mismatched = await withDbCounters((c) =>
        adapter.applyState(
          c,
          fixture.targetId,
          { moderationStatus: "clean", moderationCategory: undefined },
          orgB,
        ),
      );
      expect(mismatched, `${fixture.targetType} mismatched org`).toEqual({
        result: false,
        queries: 0,
        gets: 1,
      });
      expect(JSON.stringify(await fixture.read())).toBe(before);

      // Valid organizationId succeeds without scanning organizations.
      const valid = await withDbCounters((c) =>
        adapter.applyState(
          c,
          fixture.targetId,
          { moderationStatus: "clean", moderationCategory: undefined },
          orgA,
        ),
      );
      expect(valid.result, `${fixture.targetType} valid org`).toBe(true);
      expect(valid.queries, `${fixture.targetType} valid org queries`).toBe(0);
      expect(JSON.stringify(await fixture.read())).toContain(
        '"moderationStatus":"clean"',
      );

      // Illegal transition still throws without scanning organizations.
      let illegalQueries = 0;
      await expect(
        ctx.t.run(async (c) => {
          const dbProxy = new Proxy(c.db, {
            get(target, prop, receiver) {
              if (prop === "query") {
                return (...args: unknown[]) => {
                  illegalQueries += 1;
                  return Reflect.apply(target.query, target, args);
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          });
          return await adapter.applyState(
            { ...c, db: dbProxy } as unknown as MutationCtx,
            fixture.targetId,
            { moderationStatus: "flagged", moderationCategory: "hate" },
            orgA,
          );
        }),
        `${fixture.targetType} illegal transition`,
      ).rejects.toThrow();
      expect(illegalQueries).toBe(0);
    }
  });
});
