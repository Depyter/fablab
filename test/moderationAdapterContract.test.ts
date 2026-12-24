import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import * as endpointModeration from "../convex/content/moderation";
import * as moderationService from "../convex/content/service/moderation";
import {
  isModerationStaff,
  MODERATION_LIMITS,
  moderateTextItems,
  validateTextContent,
} from "../convex/content/service/moderation";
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
          { flagged: false, categories: { violence: true } },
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
});
