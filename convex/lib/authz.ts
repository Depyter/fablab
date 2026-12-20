// Phase 1 authz wrappers: authentication + profile suspension + org
// membership resolution, enforced before any handler runs. Fine-grained
// policy decisions stay in handlers via requirePolicy (shared/policy.ts).
import type { UserIdentity } from "convex/server";
import { ConvexError, v } from "convex/values";
import {
  customMutation,
  customQuery,
} from "convex-helpers/server/customFunctions";
import type { OrgRole, PolicyAction, Relationship } from "../../shared/policy";
import { evaluatePolicy } from "../../shared/policy";
import type { Doc, Id } from "../_generated/dataModel";
import {
  type MutationCtx,
  mutation,
  type QueryCtx,
  query,
} from "../_generated/server";
import { isSuspendedProfile } from "../helper";
import { type RateLimitName, rateLimiter } from "../ratelimit";

export interface Actor {
  user: UserIdentity;
  profile: Doc<"userProfile">;
  membership: Doc<"memberships"> | null;
  orgRole: OrgRole | null;
  organization: Doc<"organizations"> | null;
}

type ActorCtx =
  Pick<QueryCtx, "db" | "auth"> | Pick<MutationCtx, "db" | "auth">;

export async function loadActor(
  ctx: ActorCtx,
  organizationId?: Id<"organizations">,
): Promise<Actor> {
  const user = await ctx.auth.getUserIdentity();
  if (!user) throw new ConvexError("Unauthenticated call");

  const profile = await ctx.db
    .query("userProfile")
    .withIndex("by_userId", (q) => q.eq("userId", user.subject))
    .first();
  if (!profile) throw new ConvexError("User profile not found");

  if (isSuspendedProfile(profile)) throw new ConvexError("Account suspended");

  if (!organizationId) {
    return {
      user,
      profile,
      membership: null,
      orgRole: null,
      organization: null,
    };
  }

  const organization = await ctx.db.get("organizations", organizationId);
  if (!organization) throw new ConvexError("Organization not found");
  if (organization.status === "archived") {
    throw new ConvexError("Organization archived");
  }

  const membership = await ctx.db
    .query("memberships")
    .withIndex("by_org_user", (q) =>
      q.eq("organizationId", organizationId).eq("userProfileId", profile._id),
    )
    .first();
  if (!membership) throw new ConvexError("Not a member of this organization");
  if (membership.status !== "active") {
    throw new ConvexError("Account suspended");
  }

  return { user, profile, membership, orgRole: membership.role, organization };
}

export function requireOrganization(actor: Actor): Doc<"organizations"> {
  if (!actor.organization) throw new ConvexError("Organization required");
  return actor.organization;
}

export function requirePolicy(
  actor: Actor,
  action: PolicyAction,
  relationship: Relationship = "none",
): void {
  const decision = evaluatePolicy(
    { actorStatus: "active", orgRole: actor.orgRole, relationship },
    action,
  );
  if (!decision.allowed) {
    throw new ConvexError(`Forbidden: ${decision.reason}`);
  }
}

export async function getMembership(
  ctx: Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
) {
  return ctx.db
    .query("memberships")
    .withIndex("by_org_user", (q) =>
      q.eq("organizationId", organizationId).eq("userProfileId", userProfileId),
    )
    .first();
}

export async function countMembersWithRole(
  ctx: Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">,
  organizationId: Id<"organizations">,
  role: OrgRole,
): Promise<number> {
  const rows = await ctx.db
    .query("memberships")
    .withIndex("by_org_role", (q) =>
      q.eq("organizationId", organizationId).eq("role", role),
    )
    .collect();
  return rows.filter((r) => r.status === "active").length;
}

const orgIdArg = { organizationId: v.optional(v.id("organizations")) };

export const authzQuery = customQuery(query, {
  args: orgIdArg,
  input: async (ctx, args) => ({
    ctx: { actor: await loadActor(ctx, args.organizationId) },
    args,
  }),
});

export const authzMutation = customMutation(mutation, {
  args: orgIdArg,
  input: async (ctx, args, opts: { rateLimit?: RateLimitName } = {}) => {
    const actor = await loadActor(ctx, args.organizationId);
    if (opts.rateLimit) {
      await rateLimiter.limit(ctx, opts.rateLimit, {
        key: actor.profile._id,
        throws: true,
      });
    }
    return { ctx: { actor }, args };
  },
});
