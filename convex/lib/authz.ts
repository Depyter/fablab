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
import { type RateLimitName, rateLimiter } from "../ratelimit";
import { isSuspendedProfile } from "./profileHelpers";

export interface Actor {
  user: UserIdentity;
  profile: Doc<"userProfile">;
  membership: Doc<"memberships"> | null;
  orgRole: OrgRole | null;
  organization: Doc<"organizations"> | null;
}

type ActorCtx =
  Pick<QueryCtx, "db" | "auth"> | Pick<MutationCtx, "db" | "auth">;

type ActorBase = { user: UserIdentity; profile: Doc<"userProfile"> };

async function loadActorBase(ctx: ActorCtx): Promise<ActorBase> {
  const user = await ctx.auth.getUserIdentity();
  if (!user) throw new ConvexError("Unauthenticated call");

  const profile = await ctx.db
    .query("userProfile")
    .withIndex("by_userId", (q) => q.eq("userId", user.subject))
    .first();
  if (!profile) throw new ConvexError("User profile not found");

  if (isSuspendedProfile(profile)) throw new ConvexError("Account suspended");
  return { user, profile };
}

async function loadActorWithOrganization(
  ctx: ActorCtx,
  base: ActorBase,
  organizationId?: Id<"organizations">,
): Promise<Actor> {
  const { user, profile } = base;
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

export async function loadActor(
  ctx: ActorCtx,
  organizationId?: Id<"organizations">,
): Promise<Actor> {
  const base = await loadActorBase(ctx);
  return loadActorWithOrganization(ctx, base, organizationId);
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

/**
 * Count effective members with a role: active membership, existing profile,
 * and profile not currently suspended (raw accountStatus is not enough —
 * expired bans lift via isSuspendedProfile). Optionally excludes one
 * membership row (the mutation target) for target-aware last-owner guards.
 */
export async function countEffectiveMembersWithRole(
  ctx: Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">,
  organizationId: Id<"organizations">,
  role: OrgRole,
  excludeMembershipId?: Id<"memberships">,
): Promise<number> {
  const rows = await ctx.db
    .query("memberships")
    .withIndex("by_org_role", (q) =>
      q.eq("organizationId", organizationId).eq("role", role),
    )
    .collect();
  let count = 0;
  for (const row of rows) {
    if (row._id === excludeMembershipId) continue;
    if (row.status !== "active") continue;
    const profile = await ctx.db.get("userProfile", row.userProfileId);
    if (!profile) continue;
    if (isSuspendedProfile(profile)) continue;
    count++;
  }
  return count;
}

/** Backwards-compatible alias for effective member counting. */
export async function countMembersWithRole(
  ctx: Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">,
  organizationId: Id<"organizations">,
  role: OrgRole,
): Promise<number> {
  return countEffectiveMembersWithRole(ctx, organizationId, role);
}

const orgIdArg = { organizationId: v.optional(v.id("organizations")) };

export const authzQuery = customQuery(query, {
  args: orgIdArg,
  input: async (ctx, args) => ({
    ctx: { actor: await loadActor(ctx, args.organizationId) },
    args,
  }),
});

/** Public (unauthenticated) query wrapper for rebuilt modules. */
export const publicQuery = query;

export const authzMutation = customMutation(mutation, {
  args: orgIdArg,
  input: async (ctx, args, opts: { rateLimit?: RateLimitName } = {}) => {
    // Rate limiting runs immediately after profile load, before any
    // membership/organization lookups.
    const base = await loadActorBase(ctx);
    if (opts.rateLimit) {
      await rateLimiter.limit(ctx, opts.rateLimit, {
        key: base.profile._id,
        throws: true,
      });
    }
    const actor = await loadActorWithOrganization(
      ctx,
      base,
      args.organizationId,
    );
    return { ctx: { actor }, args };
  },
});
