// Phase 7 text moderation preflight: authenticated action using the shared
// all-results moderation aggregation. Fail-open on API errors (preflight is a
// UX guard, not the enforcement point); bypasses when moderation is disabled.
import { ConvexError, v } from "convex/values";
import OpenAI from "openai";
import { aggregateModerationResults } from "../../shared/media";
import { MODERATION_CATEGORY_LABELS } from "../constants";
import { moderationBypassEnabled } from "../filesGateway/moderationPolicy";
import { authzAction } from "../lib/authz";

const MAX_TEXTS = 50;
const MAX_TEXT_LENGTH = 10_000;
const MAX_TOTAL_TEXT_LENGTH = 50_000;

let openaiClient: OpenAI | null = null;
function getOpenAI(): OpenAI {
  if (!openaiClient) {
    openaiClient = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  }
  return openaiClient;
}

export const validateTextContent = authzAction({
  rateLimit: "validateTextContent",
  args: { texts: v.array(v.string()) },
  handler: async (
    _ctx,
    args,
  ): Promise<{ flagged: boolean; categories: string }> => {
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
    if (moderationBypassEnabled()) {
      return { flagged: false, categories: "" };
    }
    // Preflight is only a UX guard (not the enforcement point): when no
    // provider key is configured it fails open rather than blocking edits.
    if (!process.env.OPENAI_API_KEY) {
      return { flagged: false, categories: "" };
    }

    const items = args.texts
      .filter((text) => text.trim().length > 0)
      .map((text) => ({ type: "text" as const, text }));
    if (items.length === 0) return { flagged: false, categories: "" };

    try {
      const response = await getOpenAI().moderations.create({
        model: "omni-moderation-latest",
        input: items,
      });
      const aggregated = aggregateModerationResults(
        response.results.map((r) => ({
          flagged: r.flagged,
          categories: Object.entries(
            r.categories as unknown as Record<string, boolean>,
          )
            .filter(([, value]) => value)
            .map(([key]) => MODERATION_CATEGORY_LABELS[key] ?? key),
        })),
      );
      return {
        flagged: aggregated.flagged,
        categories: aggregated.categories.join(", "),
      };
    } catch (error) {
      console.error("Text content validation failed:", error);
      return { flagged: false, categories: "" };
    }
  },
});
