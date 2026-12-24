// Phase 7 text moderation: shared OpenAI moderation helper for the queued
// server-side moderation worker plus the authenticated preflight action.
// Preflight is fail-closed: it throws when the provider key is missing or the
// provider call fails. The explicit ALLOW_UNMODERATED_TEXT=true flag is the
// only text-moderation bypass (separate from ALLOW_UNMODERATED_FILES).
import { ConvexError, v } from "convex/values";
import OpenAI from "openai";
import {
  aggregateModerationResults,
  assertModerationResultsComplete,
} from "../../shared/media";
import { hasPlatformPrivilege } from "../../shared/policy";
import { MODERATION_CATEGORY_LABELS } from "../constants";
import { textModerationBypassEnabled } from "../filesGateway/moderationPolicy";
import { authzAction, requireOrganization, requirePolicy } from "../lib/authz";
import { rateLimiter } from "../ratelimit";

export { textModerationBypassEnabled };

const MAX_TEXTS = 50;
const MAX_TEXT_LENGTH = 10_000;
const MAX_TOTAL_TEXT_LENGTH = 50_000;
const MODERATION_TIMEOUT_MS = 10_000;

/**
 * Shared input bounds. Content mutations must reject text beyond these limits
 * so every stored text fits the moderation queue without truncation.
 */
export const MODERATION_LIMITS = {
  maxTexts: 20,
  maxTextLength: 10_000,
  maxTotalTextLength: 50_000,
  maxTitleLength: 200,
  maxDescriptionLength: 5_000,
  maxCategoryLength: 100,
  maxTypeLength: 100,
  maxUnitLength: 50,
  maxColorLength: 100,
  maxTags: 20,
  maxTagLength: 50,
  maxRequirements: 20,
  maxRequirementLength: 500,
  maxNotesLength: 5_000,
  maxFormResponsesLength: 10_000,
} as const;

export function assertMaxLength(
  value: string,
  field: string,
  maxLength: number,
): void {
  if (typeof value !== "string") {
    throw new ConvexError(`${field} must be a string`);
  }
  if (value.length > maxLength) {
    throw new ConvexError(`${field} must be at most ${maxLength} characters`);
  }
}

export function normalizeBoundedText(
  value: string,
  field: string,
  maxLength: number,
): string {
  if (typeof value !== "string") {
    throw new ConvexError(`${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw new ConvexError(`${field} must be at most ${maxLength} characters`);
  }
  return trimmed;
}

export function sameTextList(
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
): boolean {
  if (a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

/** True for staff-tier viewers who may see all moderation states + fields. */
export function isModerationStaff(actor: {
  orgRole: string | null;
  profile: { privileges?: ReadonlyArray<string> };
}): boolean {
  if (hasPlatformPrivilege(actor.profile.privileges, "platform.admin")) {
    return true;
  }
  return (
    actor.orgRole === "owner" ||
    actor.orgRole === "admin" ||
    actor.orgRole === "staff"
  );
}

/** Remove internal moderation metadata from a DTO for non-staff viewers. */
export function stripModerationMetadata<
  T extends {
    moderationStatus?: unknown;
    moderationCategory?: unknown;
    moderationTaskId?: unknown;
  },
>(doc: T): T {
  const {
    moderationStatus: _moderationStatus,
    moderationCategory: _moderationCategory,
    moderationTaskId: _moderationTaskId,
    ...rest
  } = doc;
  return rest as T;
}

let openaiClient: OpenAI | null = null;
let openaiClientKey: string | undefined;
function getOpenAI(): OpenAI {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is not configured");
  }
  if (!openaiClient || openaiClientKey !== apiKey) {
    openaiClient = new OpenAI({
      apiKey,
      timeout: MODERATION_TIMEOUT_MS,
    });
    openaiClientKey = apiKey;
  }
  return openaiClient;
}

/**
 * Run OpenAI text moderation across all provided text items and aggregate
 * every result (all-results policy). Empty/whitespace-only input is clean.
 * Throws when the provider key is missing or the moderation call fails.
 */
export async function moderateTextItems(
  texts: string[],
): Promise<{ flagged: boolean; categories: string }> {
  if (!process.env.OPENAI_API_KEY) {
    throw new Error("OPENAI_API_KEY is not configured");
  }
  const items = texts
    .filter((text) => text.trim().length > 0)
    .map((text) => ({ type: "text" as const, text }));
  if (items.length === 0) return { flagged: false, categories: "" };

  const response = await getOpenAI().moderations.create({
    model: "omni-moderation-latest",
    input: items,
  });
  const results: unknown = (
    response as { results?: unknown } | null | undefined
  )?.results;
  assertModerationResultsComplete(results, items.length);
  const aggregated = aggregateModerationResults(
    results.map((r) => ({
      flagged: r.flagged,
      categories: Object.entries(r.categories ?? {})
        .filter(([, value]) => value === true)
        .map(([key]) => MODERATION_CATEGORY_LABELS[key] ?? key),
    })),
  );
  return {
    flagged: aggregated.flagged,
    categories: aggregated.categories.join(", "),
  };
}

export const validateTextContent = authzAction({
  args: { texts: v.array(v.string()) },
  handler: async (
    ctx,
    args,
  ): Promise<{ flagged: boolean; categories: string }> => {
    // Require an active organization membership before consuming provider or
    // rate-limit quota or bypassing moderation.
    requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    await rateLimiter.limit(ctx, "validateTextContent", {
      key: ctx.actor.profile._id,
      throws: true,
    });
    if (args.texts.length > MAX_TEXTS) {
      throw new ConvexError(`texts must contain at most ${MAX_TEXTS} values`);
    }
    let totalLength = 0;
    for (const text of args.texts) {
      if (text.length > MAX_TEXT_LENGTH) {
        throw new ConvexError(
          `each text must be at most ${MAX_TEXT_LENGTH} characters`,
        );
      }
      totalLength += text.length;
      if (totalLength > MAX_TOTAL_TEXT_LENGTH) {
        throw new ConvexError(
          `texts must contain at most ${MAX_TOTAL_TEXT_LENGTH} characters in total`,
        );
      }
    }
    if (textModerationBypassEnabled()) {
      return { flagged: false, categories: "" };
    }
    if (!process.env.OPENAI_API_KEY) {
      throw new ConvexError("Text moderation is not configured");
    }

    try {
      return await moderateTextItems(args.texts);
    } catch (error) {
      console.error("Text content validation failed:", error);
      throw new ConvexError("Text moderation is unavailable");
    }
  },
});
