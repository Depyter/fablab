// Phase 1 authz wrappers: authentication + profile suspension + org
// membership resolution, enforced before any handler runs. Fine-grained
// policy decisions stay in handlers via requirePolicy (shared/policy.ts).
import { makeFunctionReference, type UserIdentity } from "convex/server";
import { ConvexError, v } from "convex/values";
import {
  customAction,
  customMutation,
  customQuery,
} from "convex-helpers/server/customFunctions";
import type {
  OrgRole,
  PlatformPrivilege,
  PolicyAction,
  PolicyDecision,
  PolicyInput,
  Relationship,
} from "../../shared/policy";
import {
  evaluatePolicy,
  hasPlatformPrivilege,
  isAdminRole,
  isOwnerRole,
  isStaffRole,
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
  countEffectiveMembersWithRole as countEffectiveMembersWithRoleService,
  countMembersWithRole as countMembersWithRoleService,
  getMembershipForOrgUser,
  getOrganizationById,
  getProfileByUserId,
  isProfileSuspendedProfile,
  resolveDefaultOrganizationMembershipForProfile,
} from "../identity/service";
import { type RateLimitName, rateLimiter } from "../ratelimit";

/**
 * Active, non-suspended actor context populated by the authz wrappers.
 * Anonymous callers, suspended profiles, and suspended memberships are
 * rejected before handlers run, so there is no suspended Actor state.
 * `effectiveOrgRole` and `orgRole` are equal aliases (kept for compatibility);
 * `platformAdmin` is derived once from profile privileges.
 */
export interface Actor {
  user: UserIdentity;
  profile: Doc<"userProfile">;
  membership: Doc<"memberships"> | null;
  /** Compatibility alias for effectiveOrgRole. */
  orgRole: OrgRole | null;
  /** Role used for policy evaluation (equals orgRole). */
  effectiveOrgRole: OrgRole | null;
  /** True when the profile holds the platform.admin privilege. */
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

/**
 * Canonical actor builder: stamps the derived policy snapshot fields
 * (`effectiveOrgRole`, `platformAdmin`) once from the loaded membership and
 * profile privileges so all wrappers produce the same shape.
 */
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
 * Resolve the actor's default organization membership: the oldest active
 * membership (by memberships._creationTime, then _id) whose organization is
 * active. Returns null when none exists. Delegates to the identity service.
 */
export async function resolveDefaultOrganizationMembership(
  ctx: DbCtx,
  userProfileId: Id<"userProfile">,
): Promise<{
  membership: Doc<"memberships">;
  organization: Doc<"organizations">;
} | null> {
  return await resolveDefaultOrganizationMembershipForProfile(
    ctx,
    userProfileId,
  );
}

/**
 * Single actor resolution path shared by authzQuery/authzMutation (direct db)
 * and authzAction (through getActorContextInternal). The fixed order keeps
 * semantics aligned across wrappers:
 *   1. profile suspension (expired bans lift at `banExpiresAt <= now`)
 *   2. explicit organization: exists -> not archived -> member -> active
 *      membership (suspended membership rejects with "Account suspended")
 *   3. default organization: oldest active membership in an active org,
 *      skipping archived organizations and suspended memberships (or null)
 */
async function resolveActorContext(
  ctx: DbCtx,
  profile: Doc<"userProfile">,
  organizationId: Id<"organizations"> | undefined,
  getNow: () => number,
): Promise<ResolvedActorContext> {
  // Tombstone gate: a deleted account is rejected centrally regardless of
  // ban expiry/status, so an expired timed ban (or a cleared ban row) can
  // never resurrect it. Checked before suspension for a distinct error.
  if (profile.accountDeletedAt !== undefined) {
    throw new ConvexError("Account deleted");
  }
  // Avoid invoking `getNow()` for active users and indefinite bans so all
  // authzQuery subscriptions remain deterministic and cacheable in Convex.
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

/**
 * Minimal actor snapshot accepted by role/platform helpers. Every canonical
 * `Actor` matches it; partial legacy snapshots resolve through the same
 * fallback rules (stamped fields first, then membership/profile sources).
 */
export type ActorPolicySnapshot = {
  effectiveOrgRole?: OrgRole | null;
  orgRole?: OrgRole | null;
  platformAdmin?: boolean;
  membership?: { role?: OrgRole } | null;
  profile?: { privileges?: ReadonlyArray<string> };
};

/**
 * Canonical effective org role snapshot: prefers the stamped
 * `effectiveOrgRole`, falling back to `membership.role` and the compatibility
 * `orgRole` alias for partial/legacy actor shapes.
 */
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

/** True when the actor profile holds platform.admin (snapshot or fallback). */
export function actorIsPlatformAdmin(actor: ActorPolicySnapshot): boolean {
  return resolveActorPlatformAdmin(actor);
}

/**
 * True when the actor holds a platform privilege. `platform.admin` implies
 * every other privilege, matching `hasPlatformPrivilege` in shared policy.
 */
export function actorHasPlatformPrivilege(
  actor: ActorPolicySnapshot,
  privilege: PlatformPrivilege,
): boolean {
  return (
    resolveActorPlatformAdmin(actor) ||
    hasPlatformPrivilege(actor.profile?.privileges, privilege)
  );
}

/**
 * True when the actor's effective org role is owner (pure role check mirroring
 * `isOwnerRole`). Platform-admin privilege stays separate: callers that allow
 * platform admins combine this with `actorIsPlatformAdmin` or evaluate through
 * `actorCan`/`requirePolicy` so membership rules remain in shared policy.
 */
export function actorIsOwner(actor: ActorPolicySnapshot): boolean {
  const role = actorEffectiveOrgRole(actor);
  return role !== null && isOwnerRole(role);
}

/**
 * Effective org role from a membership row: only active memberships confer a
 * role; suspended or missing memberships resolve to null.
 */
export function activeMembershipOrgRole(
  membership: Pick<Doc<"memberships">, "role" | "status"> | null | undefined,
): OrgRole | null {
  return membership?.status === "active" ? membership.role : null;
}

/** Workflow actor kind derived from an effective org role. */
export type OrgActorKind = "owner" | "admin" | "staff" | "participant";

/**
 * Map an effective org role to a workflow actor kind through the shared policy
 * role predicates. Owner/admin are checked before staff because staff-tier
 * classification includes both; non-staff roles map to `participant`.
 */
export function orgActorKindForRole(role: OrgRole | null): OrgActorKind {
  if (role === null) return "participant";
  if (isOwnerRole(role)) return "owner";
  if (isAdminRole(role)) return "admin";
  if (isStaffRole(role)) return "staff";
  return "participant";
}

function policyInputForActor(
  actor: Actor,
  relationship: Relationship,
): PolicyInput {
  // Actor is active-only by construction; wrappers reject anonymous and
  // suspended callers before actors reach handlers. Snapshot fields stamped
  // by buildActor are used when present; legacy/partial actor shapes fall
  // back to profile privileges and membership.role.
  return {
    actorStatus: "active",
    orgRole: actorEffectiveOrgRole(actor),
    relationship,
    platformAdmin: resolveActorPlatformAdmin(actor),
  };
}

function evaluateActorPolicy(
  actor: Actor,
  action: PolicyAction,
  relationship: Relationship,
): PolicyDecision {
  return evaluatePolicy(policyInputForActor(actor, relationship), action);
}

/**
 * Convenience boolean form of the shared policy engine using the actor's
 * effectiveOrgRole/platformAdmin fields.
 */
export function actorCan(
  actor: Actor,
  action: PolicyAction,
  relationship: Relationship = "none",
): boolean {
  return evaluateActorPolicy(actor, action, relationship).allowed;
}

export function requirePolicy(
  actor: Actor,
  action: PolicyAction,
  relationship: Relationship = "none",
): void {
  const decision = evaluateActorPolicy(actor, action, relationship);
  if (!decision.allowed) {
    throw new ConvexError(`Forbidden: ${decision.reason}`);
  }
}

/**
 * Representative policy actions for staff/admin tier gates. Reusing existing
 * actions keeps the PolicyAction union (and exhaustive test counts) stable
 * while routing every decision through evaluatePolicy.
 */
const STAFF_TIER_POLICY_ACTION: PolicyAction = "session.manage";
const ORG_ADMIN_POLICY_ACTION: PolicyAction = "org.update";

/**
 * Staff-tier operational gate: owner/admin/staff or platform.admin inside an
 * active org membership, evaluated through the shared policy engine. Platform
 * admins without org membership are denied (no cross-org bypass).
 */
export function actorIsStaffTier(actor: Actor): boolean {
  return actorCan(actor, STAFF_TIER_POLICY_ACTION);
}

/** Throws normalized "Forbidden: insufficient-role" on any denial. */
export function requireStaffTier(actor: Actor): void {
  if (!actorIsStaffTier(actor)) {
    throw new ConvexError("Forbidden: insufficient-role");
  }
}

/** Org-admin gate: owner/admin or platform.admin inside active membership. */
export function actorIsOrgAdmin(actor: Actor): boolean {
  return actorCan(actor, ORG_ADMIN_POLICY_ACTION);
}

/** Throws normalized "Forbidden: insufficient-role" on any denial. */
export function requireOrgAdmin(actor: Actor): void {
  if (!actorIsOrgAdmin(actor)) {
    throw new ConvexError("Forbidden: insufficient-role");
  }
}

/**
 * Email visibility in org member listings/DTOs: staff tier (owner/admin/staff
 * role or platform.admin) inside active org membership. Matches the historical
 * listMembers isStaffActor gate; chat DTO helpers currently check role only
 * (missing platform.admin with a member role) and should adopt this helper.
 */
export function actorCanViewEmails(actor: Actor): boolean {
  return actorIsStaffTier(actor);
}

export async function getMembership(
  ctx: Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
): Promise<Doc<"memberships"> | null> {
  return await getMembershipForOrgUser(ctx, organizationId, userProfileId);
}

/**
 * Count effective members with a role: active membership, existing profile,
 * and profile not currently suspended (raw accountStatus is not enough —
 * expired bans lift via isProfileSuspendedProfile). Optionally excludes one
 * membership row (the mutation target) for target-aware last-owner guards.
 * Delegates to the identity service.
 */
export async function countEffectiveMembersWithRole(
  ctx: Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">,
  organizationId: Id<"organizations">,
  role: OrgRole,
  excludeMembershipId?: Id<"memberships">,
): Promise<number> {
  return await countEffectiveMembersWithRoleService(
    ctx,
    organizationId,
    role,
    excludeMembershipId,
  );
}

/** Backwards-compatible alias for effective member counting. */
export async function countMembersWithRole(
  ctx: Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">,
  organizationId: Id<"organizations">,
  role: OrgRole,
): Promise<number> {
  return await countMembersWithRoleService(ctx, organizationId, role);
}

const orgIdArg = { organizationId: v.optional(v.id("organizations")) };

/**
 * Wrapper ordering (identical actor semantics across query/mutation/action):
 * authentication -> profile lookup/suspension -> organization/membership
 * resolution -> optional wrapper rate limit -> handler. `authzQuery` has no
 * wrapper rate-limit option. Wrapper rate limits run only after the shared
 * actor resolution succeeds, so invalid org/membership callers receive the
 * resolution error (not a rate-limit error) and do not consume quota.
 */
export const authzQuery = customQuery(query, {
  args: orgIdArg,
  input: async (ctx, args) => ({
    ctx: { actor: await loadActor(ctx, args.organizationId) },
    args,
  }),
});

/** Public (unauthenticated) query wrapper requiring object syntax & args validator. */
export const publicQuery = customQuery(query, {
  args: {},
  input: (_ctx, args) => ({ ctx: {}, args }),
});

/** Internal actor-context lookup used by authzAction (actions have no db). */
export const getActorContextInternal = internalQuery({
  args: {
    subject: v.string(),
    organizationId: v.optional(v.id("organizations")),
    // Passed by the action wrapper so the query never reads the clock (and
    // therefore stays cacheable/deterministic).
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
  {
    profile: Doc<"userProfile">;
    membership: Doc<"memberships"> | null;
    organization: Doc<"organizations"> | null;
  } | null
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
    // Same ordering as authzMutation: getActorContextInternal performs the
    // shared resolution (suspension + org/membership checks) before wrapper
    // rate limiting and handler execution.
    if (opts.rateLimit) {
      await rateLimiter.limit(ctx, opts.rateLimit, {
        key: context.profile._id,
        throws: true,
      });
    }
    const actor = buildActor({ user, ...context });
    return { ctx: { actor }, args };
  },
});

export const authzMutation = customMutation(mutation, {
  args: orgIdArg,
  input: async (ctx, args, opts: { rateLimit?: RateLimitName }) => {
    const { user, context } = await resolveAuthenticatedActor(
      ctx,
      args.organizationId,
    );
    // Same ordering as authzAction: resolution (auth, suspension,
    // org/membership) first, wrapper rate limit second, handler last.
    if (opts.rateLimit) {
      await rateLimiter.limit(ctx, opts.rateLimit, {
        key: context.profile._id,
        throws: true,
      });
    }
    const actor = buildActor({ user, ...context });
    return { ctx: { actor }, args };
  },
});
