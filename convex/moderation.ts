import { v } from "convex/values";
import OpenAI from "openai";
import { internalAction, internalMutation } from "./_generated/server";
import { FileStatus, MODERATION_CATEGORY_LABELS } from "./constants";
import { authAction } from "./helper";

// ---------------------------------------------------------------------------
// OpenAI client — instantiated lazily so the module doesn't fail at import
// time when OPENAI_API_KEY is missing from the environment.
// ---------------------------------------------------------------------------

let openaiClient: OpenAI | null = null;
function getOpenAI(): OpenAI {
  if (!openaiClient) {
    openaiClient = new OpenAI({
      apiKey: process.env.OPENAI_API_KEY,
    });
  }
  return openaiClient;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A single item to submit to the moderation API. */
export type ModerationInputItem =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface ModerationResult {
  flagged: boolean;
  /** Human-readable comma-separated list of violated categories. */
  categories: string;
}

// ---------------------------------------------------------------------------
// Shared internal action — callable from any other internal function.
// ---------------------------------------------------------------------------

export const moderateContent = internalAction({
  args: {
    /** Text string(s) and/or image URLs to classify. */
    items: v.array(
      v.union(
        v.object({ type: v.literal("text"), text: v.string() }),
        v.object({
          type: v.literal("image_url"),
          image_url: v.object({ url: v.string() }),
        }),
      ),
    ),
  },
  handler: async (_ctx, args): Promise<ModerationResult> => {
    if (args.items.length === 0) {
      return { flagged: false, categories: "" };
    }

    try {
      const openai = getOpenAI();

      const response = await openai.moderations.create({
        model: "omni-moderation-latest",
        input: args.items as OpenAI.ModerationCreateParams["input"],
      });

      // Aggregate across ALL items (previously only results[0] was checked,
      // so a flagged image/second text with a clean first item passed).
      const flaggedCategories: string[] = [];
      let flagged = false;
      for (const result of response.results) {
        if (!result.flagged) continue;
        flagged = true;
        const cats = result.categories as unknown as Record<string, boolean>;
        for (const [key, val] of Object.entries(cats)) {
          if (val) {
            const label = MODERATION_CATEGORY_LABELS[key] ?? key;
            if (!flaggedCategories.includes(label))
              flaggedCategories.push(label);
          }
        }
      }

      return {
        flagged,
        categories: flaggedCategories.join(", "),
      };
    } catch (error) {
      // Fail closed: propagate so callers leave content unmoderated/pending
      // rather than silently marking it clean.
      console.error("OpenAI moderation request failed:", error);
      throw error;
    }
  },
});

// ---------------------------------------------------------------------------
// Shared handler for file moderation results
// ---------------------------------------------------------------------------

export const handleFileModerationResult = internalMutation({
  args: {
    fileId: v.id("files"),
    flagged: v.boolean(),
    categories: v.string(),
  },
  handler: async (ctx, args) => {
    const file = await ctx.db.get(args.fileId);
    if (!file) return;

    if (args.flagged) {
      // Mark database record as flagged first (atomic), then purge storage.
      await ctx.db.patch(args.fileId, {
        status: FileStatus.FLAGGED,
        moderationCategory: args.categories,
        moderatedAt: Date.now(),
      });
      // Delete from storage after the DB record is updated — if this fails
      // the file is still marked flagged and `getUrl` blocks access.
      await ctx.storage.delete(file.storageId);
    } else {
      // Mark as clean so the frontend can differentiate "not yet
      // moderated" from "moderated and clean".
      await ctx.db.patch(args.fileId, {
        moderatedAt: Date.now(),
      });
    }
  },
});

// ---------------------------------------------------------------------------
// Shared handler for message moderation results
// ---------------------------------------------------------------------------

export const handleMessageModerationResult = internalMutation({
  args: {
    messageId: v.id("messages"),
    flagged: v.boolean(),
    categories: v.string(),
  },
  handler: async (ctx, args) => {
    const message = await ctx.db.get(args.messageId);
    if (!message) return;

    if (args.flagged) {
      await ctx.db.patch(args.messageId, {
        moderationStatus: "flagged",
        moderationCategory: args.categories,
        content: "[This message was removed for violating content policies]",
        file: undefined, // Strip attachments from flagged messages.
      });
    } else {
      await ctx.db.patch(args.messageId, {
        moderationStatus: "clean",
      });
    }
  },
});

// ---------------------------------------------------------------------------
// Pre-flight validation action — call from the frontend *before* creating
// or updating an entity so flagged content is caught before any side effects.
// ---------------------------------------------------------------------------

export const validateTextContent = authAction({
  rateLimit: "validateText",
  args: {
    texts: v.array(v.string()),
  },
  handler: async (_ctx, args): Promise<ModerationResult> => {
    // If the API key isn't configured, allow everything through.
    if (!process.env.OPENAI_API_KEY) {
      return { flagged: false, categories: "" };
    }

    const items = args.texts
      .filter((t) => t.trim().length > 0)
      .map((text) => ({ type: "text" as const, text }));

    if (items.length === 0) return { flagged: false, categories: "" };

    try {
      const openai = getOpenAI();
      const response = await openai.moderations.create({
        model: "omni-moderation-latest",
        input: items,
      });

      const flaggedCategories: string[] = [];
      let flagged = false;
      for (const result of response.results) {
        if (!result.flagged) continue;
        flagged = true;
        const cats = result.categories as unknown as Record<string, boolean>;
        for (const [key, val] of Object.entries(cats)) {
          if (val) {
            const label = MODERATION_CATEGORY_LABELS[key] ?? key;
            if (!flaggedCategories.includes(label))
              flaggedCategories.push(label);
          }
        }
      }
      return { flagged, categories: flaggedCategories.join(", ") };
    } catch (error) {
      console.error("Text content validation failed:", error);
      // Fail open — don't block when the API is down.
      return { flagged: false, categories: "" };
    }
  },
});
