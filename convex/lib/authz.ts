// Authz wrappers: authentication + profile suspension + org membership
// resolution before handlers run. Fine-grained policy lives in shared/policy.
import { makeFunctionReference, type UserIdentity } from "convex/server";
import { ConvexError, v } from "convex/values";
import {
  customAction,
  customMutation,
  customQuery,
} from "convex-helpers/server/customFunctions";
import {
  evaluatePolicy,
  hasPlatformPrivilege,
  isAdminRole,
  isOwnerRole,
  isStaffRole,
  type OrgRole,
  type PlatformPrivilege,
  type PolicyAction,
  type PolicyDecision,
  type PolicyInput,
  type Relationship,
} from "../../shared/policy";
import type { Doc, Id } from "../_generated/dataModel";
import {
  action,
  internalQuery,
  type MutationCtx,
  mutation,
  type QueryCtx,
  query,
} from "../_generated/server";
import {
  getMembershipForOrgUser,
  getOrganizationById,
  getProfileByUserId,
  isProfileSuspendedProfile,
  resolveDefaultOrganizationMembershipForProfile,
} from "../identity/service";
import { type RateLimitName, rateLimiter } from "../ratelimit";

/**
 * Active, non-suspended actor from the authz wrappers. `effectiveOrgRole` and
 * `orgRole` are equal aliases; `platformAdmin` is derived once from privileges.
 */
export interface Actor {
  user: UserIdentity;
  profile: Doc<"userProfile">;
  membership: Doc<"memberships"> | null;
  orgRole: OrgRole | null;
  effectiveOrgRole: OrgRole | null;
  platformAdmin: boolean;
  organization: Doc<"organizations"> | null;
}

type ActorCtx =
  Pick<QueryCtx, "db" | "auth"> | Pick<MutationCtx, "db" | "auth">;
type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
type ActorBase = { user: UserIdentity; profile: Doc<"userProfile"> };
type ResolvedActorContext = {
  profile: Doc<"userProfile">;
  membership: Doc<"memberships"> | null;
  organization: Doc<"organizations"> | null;
};

function buildActor(input: {
  user: UserIdentity;
  profile: Doc<"userProfile">;
  membership: Doc<"memberships"> | null;
  organization: Doc<"organizations"> | null;
}): Actor {
  const orgRole = input.membership?.role ?? null;
  return {
    user: input.user,
    profile: input.profile,
    membership: input.membership,
    orgRole,
    effectiveOrgRole: orgRole,
    platformAdmin: hasPlatformPrivilege(
      input.profile.privileges,
      "platform.admin",
    ),
    organization: input.organization,
  };
}

async function loadActorBase(ctx: ActorCtx): Promise<ActorBase> {
  const user = await ctx.auth.getUserIdentity();
  if (!user) throw new ConvexError("Unauthenticated call");
  const profile = await getProfileByUserId(ctx, user.subject);
  if (!profile) throw new ConvexError("User profile not found");
  return { user, profile };
}

/**
 * Shared resolution order: deleted tombstone -> suspension (expired bans lift
 * at `banExpiresAt <= now`) -> explicit org/membership checks or default
 * active-membership org lookup.
 */
async function resolveActorContext(
  ctx: DbCtx,
  profile: Doc<"userProfile">,
  organizationId: Id<"organizations"> | undefined,
  getNow: () => number,
): Promise<ResolvedActorContext> {
  if (profile.accountDeletedAt !== undefined) {
    throw new ConvexError("Account deleted");
  }
  // Avoid `getNow()` for active users/indefinite bans so query subscriptions
  // stay deterministic and cacheable in Convex.
  if (profile.accountStatus === "suspended") {
    const checkNow = profile.banExpiresAt === undefined ? 0 : getNow();
    if (isProfileSuspendedProfile(profile, checkNow)) {
      throw new ConvexError("Account suspended");
    }
  }

  if (!organizationId) {
    const resolved = await resolveDefaultOrganizationMembershipForProfile(
      ctx,
      profile._id,
    );
    return {
      profile,
      membership: resolved?.membership ?? null,
      organization: resolved?.organization ?? null,
    };
  }

  const organization = await getOrganizationById(ctx, organizationId);
  if (!organization) throw new ConvexError("Organization not found");
  if (organization.status === "archived") {
    throw new ConvexError("Organization archived");
  }
  const membership = await getMembershipForOrgUser(
    ctx,
    organizationId,
    profile._id,
  );
  if (!membership) throw new ConvexError("Not a member of this organization");
  if (membership.status !== "active") {
    throw new ConvexError("Account suspended");
  }
  return { profile, membership, organization };
}

async function resolveAuthenticatedActor(
  ctx: ActorCtx,
  organizationId?: Id<"organizations">,
): Promise<{ user: UserIdentity; context: ResolvedActorContext }> {
  const base = await loadActorBase(ctx);
  const context = await resolveActorContext(
    ctx,
    base.profile,
    organizationId,
    () => Date.now(),
  );
  return { user: base.user, context };
}

export async function loadActor(
  ctx: ActorCtx,
  organizationId?: Id<"organizations">,
): Promise<Actor> {
  const { user, context } = await resolveAuthenticatedActor(
    ctx,
    organizationId,
  );
  return buildActor({ user, ...context });
}

export function requireOrganization(actor: Actor): Doc<"organizations"> {
  if (!actor.organization) throw new ConvexError("Organization required");
  return actor.organization;
}

/** Minimal actor snapshot accepted by pure role/platform policy helpers. */
interface ActorPolicySnapshot {
  effectiveOrgRole?: OrgRole | null;
  orgRole?: OrgRole | null;
  platformAdmin?: boolean;
  membership?: { role?: OrgRole } | null;
  profile?: { privileges?: ReadonlyArray<string> };
}

export function actorEffectiveOrgRole(
  actor: ActorPolicySnapshot,
): OrgRole | null {
  if (actor.effectiveOrgRole !== undefined) return actor.effectiveOrgRole;
  return actor.membership?.role ?? actor.orgRole ?? null;
}

function resolveActorPlatformAdmin(actor: ActorPolicySnapshot): boolean {
  if (typeof actor.platformAdmin === "boolean") return actor.platformAdmin;
  return hasPlatformPrivilege(actor.profile?.privileges, "platform.admin");
}

export function actorIsPlatformAdmin(actor: ActorPolicySnapshot): boolean {
  return resolveActorPlatformAdmin(actor);
}

export function actorHasPlatformPrivilege(
  actor: ActorPolicySnapshot,
  privilege: PlatformPrivilege,
): boolean {
  return (
    resolveActorPlatformAdmin(actor) ||
    hasPlatformPrivilege(actor.profile?.privileges, privilege)
  );
}

export function actorIsOwner(actor: ActorPolicySnapshot): boolean {
  const role = actorEffectiveOrgRole(actor);
  return role !== null && isOwnerRole(role);
}

export function activeMembershipOrgRole(
  membership: Pick<Doc<"memberships">, "role" | "status"> | null | undefined,
): OrgRole | null {
  return membership?.status === "active" ? membership.role : null;
}

type OrgActorKind = "owner" | "admin" | "staff" | "participant";

export function orgActorKindForRole(role: OrgRole | null): OrgActorKind {
  if (role === null) return "participant";
  if (isOwnerRole(role)) return "owner";
  if (isAdminRole(role)) return "admin";
  if (isStaffRole(role)) return "staff";
  return "participant";
}

function evaluateActorPolicy(
  actor: Actor,
  actionName: PolicyAction,
  relationship: Relationship,
): PolicyDecision {
  const input: PolicyInput = {
    actorStatus: "active",
    orgRole: actorEffectiveOrgRole(actor),
    relationship,
    platformAdmin: resolveActorPlatformAdmin(actor),
  };
  return evaluatePolicy(input, actionName);
}

export function actorCan(
  actor: Actor,
  actionName: PolicyAction,
  relationship: Relationship = "none",
): boolean {
  return evaluateActorPolicy(actor, actionName, relationship).allowed;
}

export function requirePolicy(
  actor: Actor,
  actionName: PolicyAction,
  relationship: Relationship = "none",
): void {
  const decision = evaluateActorPolicy(actor, actionName, relationship);
  if (!decision.allowed) {
    throw new ConvexError(`Forbidden: ${decision.reason}`);
  }
}

// Reusing existing actions keeps the PolicyAction union stable.
const STAFF_TIER_POLICY_ACTION: PolicyAction = "session.manage";
const ORG_ADMIN_POLICY_ACTION: PolicyAction = "org.update";

/** Staff-tier gate: staff role or platform.admin inside active membership. */
export function actorIsStaffTier(actor: Actor): boolean {
  return actorCan(actor, STAFF_TIER_POLICY_ACTION);
}

export function requireStaffTier(actor: Actor): void {
  if (!actorIsStaffTier(actor)) {
    throw new ConvexError("Forbidden: insufficient-role");
  }
}

export function actorIsOrgAdmin(actor: Actor): boolean {
  return actorCan(actor, ORG_ADMIN_POLICY_ACTION);
}

export function requireOrgAdmin(actor: Actor): void {
  if (!actorIsOrgAdmin(actor)) {
    throw new ConvexError("Forbidden: insufficient-role");
  }
}

export function actorCanViewEmails(actor: Actor): boolean {
  return actorIsStaffTier(actor);
}

const orgIdArg = { organizationId: v.optional(v.id("organizations")) };

/**
 * Wrapper ordering: auth -> profile/suspension -> org/membership resolution ->
 * optional rate limit -> handler. Rate limits run only after resolution so
 * invalid callers receive resolution errors and do not consume quota.
 */
export const authzQuery = customQuery(query, {
  args: orgIdArg,
  input: async (ctx, args) => ({
    ctx: { actor: await loadActor(ctx, args.organizationId) },
    args,
  }),
});

export const publicQuery = customQuery(query, {
  args: {},
  input: (_ctx, args) => ({ ctx: {}, args }),
});

/** Internal actor-context lookup used by authzAction (actions have no db). */
export const getActorContextInternal = internalQuery({
  args: {
    subject: v.string(),
    organizationId: v.optional(v.id("organizations")),
    // Passed by the action wrapper so this query never reads the clock.
    now: v.number(),
  },
  handler: async (ctx, args) => {
    const profile = await getProfileByUserId(ctx, args.subject);
    if (!profile) return null;
    return await resolveActorContext(
      ctx,
      profile,
      args.organizationId,
      () => args.now,
    );
  },
});

const actorContextRef = makeFunctionReference<
  "query",
  {
    subject: string;
    organizationId?: Id<"organizations">;
    now: number;
  },
  ResolvedActorContext | null
>("lib/authz:getActorContextInternal");

export const authzAction = customAction(action, {
  args: orgIdArg,
  input: async (ctx, args, opts: { rateLimit?: RateLimitName }) => {
    const user = await ctx.auth.getUserIdentity();
    if (!user) throw new ConvexError("Unauthenticated call");
    const context = await ctx.runQuery(actorContextRef, {
      subject: user.subject,
      now: Date.now(),
      ...(args.organizationId !== undefined
        ? { organizationId: args.organizationId }
        : {}),
    });
    if (!context) throw new ConvexError("User profile not found");
    if (opts.rateLimit) {
      await rateLimiter.limit(ctx, opts.rateLimit, {
        key: context.profile._id,
        throws: true,
      });
    }
    return { ctx: { actor: buildActor({ user, ...context }) }, args };
  },
});

export const authzMutation = customMutation(mutation, {
  args: orgIdArg,
  input: async (ctx, args, opts: { rateLimit?: RateLimitName }) => {
    const { user, context } = await resolveAuthenticatedActor(
      ctx,
      args.organizationId,
    );
    if (opts.rateLimit) {
      await rateLimiter.limit(ctx, opts.rateLimit, {
        key: context.profile._id,
        throws: true,
      });
    }
    return { ctx: { actor: buildActor({ user, ...context }) }, args };
  },
});
