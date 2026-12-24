// Staff inbox aggregate for the admin shell: one bounded, org-scoped read
// that groups everything waiting on a person — oldest bookings awaiting a
// decision, unverified money, pending registration approvals, payment intents
// about to expire, dead-lettered deliveries, flagged files, and the bookings
// scheduled for today in the org timezone.
// Severity ordering is a frontend concern; this query only collects the
// bounded sections. Staff tier only (owner/admin/staff, or a platform admin),
// mirroring filesGateway/admin.
//
// Thin endpoint: authz gate + args validator; all table reads, joins, bounds,
// dead-letter predicates, visibility checks, and allowlist DTO projection live
// in service/inbox.ts.
import {
  actorIsPlatformAdmin,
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
      actorIsPlatformAdmin: actorIsPlatformAdmin(ctx.actor),
      now: Date.now(),
    });
  },
});
