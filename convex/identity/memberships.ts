// Phase 1 memberships: email invitations, role management with
// last-owner guards, org-scoped suspension, and member listing.
import { ConvexError, v } from "convex/values";
import { hasPlatformPrivilege } from "../../shared/policy";
import type { Id } from "../_generated/dataModel";
import { authComponent } from "../auth";
import { writeAudit } from "../lib/audit";
import {
  authzMutation,
  authzQuery,
  countEffectiveMembersWithRole,
  getMembership,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  getSafeProfilePicUrl,
  isSuspendedProfile,
} from "../lib/profileHelpers";

const INVITE_TTL_MS = 7 * 24 * 3600_000;

function isStaffTier(role: string | null): boolean {
  return role === "owner" || role === "admin" || role === "staff";
}

function normalizeEmail(email: string): string {
  const normalized = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    throw new ConvexError("Invalid email address");
  }
  return normalized;
}

export const inviteMember = authzMutation({
  args: {
    email: v.string(),
    role: v.union(v.literal("admin"), v.literal("staff"), v.literal("member")),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "member.invite");
    const email = normalizeEmail(args.email);

    // Exact case-insensitive email match (search index can return partial
    // token matches/false positives).
    const profiles = await ctx.db.query("userProfile").collect();
    const matchingProfiles = profiles.filter(
      (p) => p.email.trim().toLowerCase() === email,
    );
    for (const orgProfile of matchingProfiles) {
      const existing = await getMembership(ctx, org._id, orgProfile._id);
      if (existing)
        throw new ConvexError("User is already a member of this organization");
    }

    const now = Date.now();
    const pending = await ctx.db
      .query("invitations")
      .withIndex("by_org_email", (q) =>
        q.eq("organizationId", org._id).eq("email", email),
      )
      .collect();
    if (pending.some((i) => i.status === "pending" && i.expiresAt > now)) {
      throw new ConvexError(
        "A pending invitation already exists for this email",
      );
    }

    const invitationId = await ctx.db.insert("invitations", {
      organizationId: org._id,
      email,
      role: args.role,
      invitedBy: ctx.actor.profile._id,
      status: "pending",
      expiresAt: now + INVITE_TTL_MS,
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "member.invited",
      targetType: "invitation",
      targetId: invitationId,
      details: `${email} as ${args.role}`,
    });
    return { invitationId };
  },
});

export const acceptInvitation = authzMutation({
  args: { invitationId: v.id("invitations") },
  handler: async (ctx, args) => {
    const invitation = await ctx.db.get("invitations", args.invitationId);
    if (!invitation) throw new ConvexError("Invitation not found");
    if (invitation.status !== "pending") {
      throw new ConvexError("Invitation is no longer pending");
    }
    if (invitation.expiresAt <= Date.now()) {
      // Keep status pending; throwing rolls back any write in this mutation.
      throw new ConvexError("Invitation has expired");
    }
    const invitationEmail = invitation.email.trim().toLowerCase();
    if (ctx.actor.profile.email.trim().toLowerCase() !== invitationEmail) {
      throw new ConvexError("Invitation email does not match your account");
    }
    const authUser = await authComponent.getAnyUserById(
      ctx,
      ctx.actor.profile.userId,
    );
    if (authUser && authUser.emailVerified === false) {
      throw new ConvexError(
        "Email must be verified before accepting invitations",
      );
    }
    const org = await ctx.db.get("organizations", invitation.organizationId);
    if (!org) throw new ConvexError("Organization not found");
    if (org.status !== "active") throw new ConvexError("Organization archived");

    const existing = await getMembership(ctx, org._id, ctx.actor.profile._id);
    if (existing) {
      await ctx.db.patch("invitations", invitation._id, {
        status: "accepted",
        acceptedBy: ctx.actor.profile._id,
      });
      return { membershipId: existing._id, alreadyMember: true };
    }

    const membershipId = await ctx.db.insert("memberships", {
      organizationId: org._id,
      userProfileId: ctx.actor.profile._id,
      role: invitation.role,
      status: "active",
    });
    await ctx.db.patch("invitations", invitation._id, {
      status: "accepted",
      acceptedBy: ctx.actor.profile._id,
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "member.joined",
      targetType: "membership",
      targetId: membershipId,
      details: invitation.role,
    });
    return { membershipId, alreadyMember: false };
  },
});

export const revokeInvitation = authzMutation({
  args: { invitationId: v.id("invitations") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "member.invite");
    const invitation = await ctx.db.get("invitations", args.invitationId);
    if (!invitation || invitation.organizationId !== org._id) {
      throw new ConvexError("Invitation not found in this organization");
    }
    if (invitation.status !== "pending") {
      throw new ConvexError("Invitation is no longer pending");
    }
    await ctx.db.patch("invitations", invitation._id, { status: "revoked" });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "member.invitationRevoked",
      targetType: "invitation",
      targetId: invitation._id,
      details: invitation.email,
    });
  },
});

export const listMembers = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const showEmails =
      ctx.actor.orgRole === "owner" ||
      ctx.actor.orgRole === "admin" ||
      ctx.actor.orgRole === "staff";
    const memberships = await ctx.db
      .query("memberships")
      .withIndex("by_org_user", (q) => q.eq("organizationId", org._id))
      .collect();
    const out = [];
    for (const m of memberships) {
      const profile = await ctx.db.get("userProfile", m.userProfileId);
      if (!profile) continue;
      out.push({
        membershipId: m._id,
        userProfileId: profile._id,
        name: profile.name,
        email: showEmails ? profile.email : null,
        role: m.role,
        status: m.status,
        profilePicUrl: await getSafeProfilePicUrl(ctx, profile.profilePic),
      });
    }
    return out;
  },
});

export const listAssignableStaff = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    if (!isStaffTier(ctx.actor.orgRole)) {
      throw new ConvexError("Forbidden: insufficient-role");
    }
    const memberships = await ctx.db
      .query("memberships")
      .withIndex("by_org_user", (q) => q.eq("organizationId", org._id))
      .collect();
    const seen = new Set<string>();
    const out: Array<{
      _id: Id<"userProfile">;
      userProfileId: Id<"userProfile">;
      name: string;
      profilePicUrl: string | null;
    }> = [];
    for (const membership of memberships) {
      if (membership.status !== "active") continue;
      if (
        membership.role !== "owner" &&
        membership.role !== "admin" &&
        membership.role !== "staff"
      ) {
        continue;
      }
      if (seen.has(membership.userProfileId)) continue;
      const profile = await ctx.db.get("userProfile", membership.userProfileId);
      if (!profile || isSuspendedProfile(profile)) continue;
      seen.add(profile._id);
      out.push({
        _id: profile._id,
        userProfileId: profile._id,
        name: profile.name,
        profilePicUrl: await getSafeProfilePicUrl(ctx, profile.profilePic),
      });
    }
    out.sort((a, b) => {
      if (a.name < b.name) return -1;
      if (a.name > b.name) return 1;
      if (a.userProfileId < b.userProfileId) return -1;
      if (a.userProfileId > b.userProfileId) return 1;
      return 0;
    });
    return out;
  },
});

export const updateMemberRole = authzMutation({
  args: {
    membershipId: v.id("memberships"),
    role: v.union(
      v.literal("owner"),
      v.literal("admin"),
      v.literal("staff"),
      v.literal("member"),
    ),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const isPlatformAdmin = hasPlatformPrivilege(
      ctx.actor.profile.privileges,
      "platform.admin",
    );
    if (!isPlatformAdmin) requirePolicy(ctx.actor, "member.role");
    const target = await ctx.db.get("memberships", args.membershipId);
    if (!target || target.organizationId !== org._id) {
      throw new ConvexError("Membership not found in this organization");
    }
    if (target.role === args.role) return;
    const actorIsOwner = ctx.actor.orgRole === "owner";
    if (args.role === "owner" && !actorIsOwner && !isPlatformAdmin) {
      throw new ConvexError("Only an owner can grant the owner role");
    }
    if (target.role === "owner" && args.role !== "owner") {
      if (!actorIsOwner && !isPlatformAdmin) {
        throw new ConvexError("Only an owner can change an owner's role");
      }
      const otherOwners = await countEffectiveMembersWithRole(
        ctx,
        org._id,
        "owner",
        target._id,
      );
      if (otherOwners === 0) {
        throw new ConvexError(
          "Cannot demote the last owner of an organization",
        );
      }
    }
    await ctx.db.patch("memberships", target._id, { role: args.role });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "member.roleUpdated",
      targetType: "membership",
      targetId: target._id,
      details: `${target.role} -> ${args.role}`,
    });
  },
});

export const removeMember = authzMutation({
  args: { membershipId: v.id("memberships") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const isPlatformAdmin = hasPlatformPrivilege(
      ctx.actor.profile.privileges,
      "platform.admin",
    );
    if (!isPlatformAdmin) requirePolicy(ctx.actor, "member.remove");
    const target = await ctx.db.get("memberships", args.membershipId);
    if (!target || target.organizationId !== org._id) {
      throw new ConvexError("Membership not found in this organization");
    }
    const actorIsOwner = ctx.actor.orgRole === "owner";
    if (target.role === "owner") {
      if (!actorIsOwner && !isPlatformAdmin) {
        throw new ConvexError("Only an owner can remove an owner");
      }
      const otherOwners = await countEffectiveMembersWithRole(
        ctx,
        org._id,
        "owner",
        target._id,
      );
      if (otherOwners === 0) {
        throw new ConvexError(
          "Cannot remove the last owner of an organization",
        );
      }
    }
    await ctx.db.delete("memberships", target._id);
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "member.removed",
      targetType: "membership",
      targetId: target._id,
    });
  },
});

export const suspendMember = authzMutation({
  args: { membershipId: v.id("memberships") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const isPlatformAdmin = hasPlatformPrivilege(
      ctx.actor.profile.privileges,
      "platform.admin",
    );
    if (!isPlatformAdmin && ctx.actor.orgRole !== "owner") {
      throw new ConvexError("Forbidden: insufficient-role");
    }
    const target = await ctx.db.get("memberships", args.membershipId);
    if (!target || target.organizationId !== org._id) {
      throw new ConvexError("Membership not found in this organization");
    }
    if (target.userProfileId === ctx.actor.profile._id) {
      throw new ConvexError("You cannot suspend yourself");
    }
    if (target.status === "suspended") return;
    if (target.role === "owner") {
      const actorIsOwner = ctx.actor.orgRole === "owner";
      if (!actorIsOwner && !isPlatformAdmin) {
        throw new ConvexError("Forbidden: insufficient-role");
      }
      const otherOwners = await countEffectiveMembersWithRole(
        ctx,
        org._id,
        "owner",
        target._id,
      );
      if (otherOwners === 0) {
        throw new ConvexError(
          "Cannot suspend the last owner of an organization",
        );
      }
    }
    await ctx.db.patch("memberships", target._id, { status: "suspended" });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "member.suspended",
      targetType: "membership",
      targetId: target._id,
    });
  },
});

export const unsuspendMember = authzMutation({
  args: { membershipId: v.id("memberships") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const isPlatformAdmin = hasPlatformPrivilege(
      ctx.actor.profile.privileges,
      "platform.admin",
    );
    const authorized =
      isPlatformAdmin ||
      ctx.actor.orgRole === "owner" ||
      ctx.actor.orgRole === "admin";
    if (!authorized) throw new ConvexError("Forbidden: insufficient-role");
    const target = await ctx.db.get("memberships", args.membershipId);
    if (!target || target.organizationId !== org._id) {
      throw new ConvexError("Membership not found in this organization");
    }
    if (
      target.role === "owner" &&
      ctx.actor.orgRole !== "owner" &&
      !isPlatformAdmin
    ) {
      throw new ConvexError("Forbidden: insufficient-role");
    }
    if (target.status === "active") return;
    await ctx.db.patch("memberships", target._id, { status: "active" });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "member.unsuspended",
      targetType: "membership",
      targetId: target._id,
    });
  },
});
