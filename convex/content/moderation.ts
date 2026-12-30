// Text moderation preflight endpoint: thin authz wrapper over service/moderation.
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
  handler: async (ctx, args) => {
    requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    await rateLimiter.limit(ctx, "validateTextContent", {
      key: ctx.actor.profile._id,
      throws: true,
    });
    return await validateTextContentService(args.texts);
  },
});
