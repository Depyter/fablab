// Bounded, org-scoped staff inbox aggregate endpoint (thin authz wrapper).
import {
  authzQuery,
  requireOrganization,
  requirePolicy,
  requireStaffTier,
} from "../lib/authz";
import { getStaffInbox as getStaffInboxService } from "./service/inbox";

export const getStaffInbox = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    requireStaffTier(ctx.actor);
    return await getStaffInboxService(ctx, {
      organizationId: org._id,
      timeZone: org.timeZone,
      now: Date.now(),
    });
  },
});
