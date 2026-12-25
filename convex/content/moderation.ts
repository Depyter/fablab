// Phase 7 text moderation endpoint: thin authenticated preflight wrapper over
// the content moderation service. Preflight is fail-closed: it throws when the
// provider key is missing or the provider call fails. The explicit
// ALLOW_UNMODERATED_TEXT=true flag is the only text-moderation bypass (separate
// from ALLOW_UNMODERATED_FILES).
import { v } from "convex/values";
import { authzAction, requireOrganization, requirePolicy } from "../lib/authz";
import { rateLimiter } from "../ratelimit";
import { validateTextContent as validateTextContentService } from "./service/moderation";

export {
  assertMaxLength,
  isModerationStaff,
  MODERATION_LIMITS,
  moderateTextItems,
  normalizeBoundedText,
  sameTextList,
  stripModerationMetadata,
  textModerationBypassEnabled,
} from "./service/moderation";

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
    return await validateTextContentService(args.texts);
  },
});
