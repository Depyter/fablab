import { v } from "convex/values";
import { authzAction } from "../lib/authz";
import { trackUploadAction } from "./helpers";

const uploadFields = {
  originalName: v.string(),
  upload: v.id("_storage"),
  type: v.optional(v.string()),
  size: v.optional(v.number()),
};

export const trackUpload = authzAction({
  rateLimit: "uploadFiles",
  args: uploadFields,
  handler: async (ctx, args) =>
    await trackUploadAction(ctx, {
      ...args,
      actorProfileId: ctx.actor.profile._id,
      organizationId: ctx.actor.organization?._id ?? args.organizationId,
    }),
});
