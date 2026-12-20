// Phase 1 memberships: email invitations, role management with
// last-owner guards, org-scoped suspension, and member listing.
import { ConvexError, v } from "convex/values";
import { hasPlatformPrivilege } from "../../shared/policy";
import { writeAudit } from "../lib/audit";
import {
  authzMutation,
  authzQuery,
  countMembersWithRole,
  getMembership,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";

const INVITE_TTL_MS = 7 * 24 * 3600_000;

function normalizeEmail(email: string): string {
  const normalized = email.trim().toLowerCase();
  if (!normalized.includes("@") || normalized.length < 3) {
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

    const orgProfile = await ctx.db
      .query("userProfile")
      .withSearchIndex("search_email", (q) => q.search("email", email))
      .first();
    if (orgProfile) {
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
      await ctx.db.patch("invitations", invitation._id, { status: "expired" });
      throw new ConvexError("Invitation has expired");
    }
    if (ctx.actor.profile.email.trim().toLowerCase() !== invitation.email) {
      throw new ConvexError("Invitation email does not match your account");
    }
    const org = await ctx.db.get("organizations", invitation.organizationId);
    if (!org) throw new ConvexError("Organization not found");
    if (org.status !== "active") throw new ConvexError("Organization archived");

    const existing = await getMembership(ctx, org._id, ctx.actor.profile._id);
    if (existing) {
      if (invitation.status === "pending") {
        await ctx.db.patch("invitations", invitation._id, {
          status: "accepted",
          acceptedBy: ctx.actor.profile._id,
        });
      }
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
        profilePicUrl: profile.profilePic
          ? await ctx.storage.getUrl(profile.profilePic)
          : null,
      });
    }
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
    requirePolicy(ctx.actor, "member.role");
    const target = await ctx.db.get("memberships", args.membershipId);
    if (!target || target.organizationId !== org._id) {
      throw new ConvexError("Membership not found in this organization");
    }
    const actorIsOwner = ctx.actor.orgRole === "owner";
    const isPlatformAdmin = hasPlatformPrivilege(
      ctx.actor.profile.privileges,
      "platform.admin",
    );
    if (args.role === "owner" && !actorIsOwner && !isPlatformAdmin) {
      throw new ConvexError("Only an owner can grant the owner role");
    }
    if (target.role === "owner" && args.role !== "owner") {
      if (!actorIsOwner && !isPlatformAdmin) {
        throw new ConvexError("Only an owner can change an owner's role");
      }
      if ((await countMembersWithRole(ctx, org._id, "owner")) <= 1) {
        throw new ConvexError(
          "Cannot demote the last owner of an organization",
        );
      }
    }
    if (target.role === args.role) return;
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
    requirePolicy(ctx.actor, "member.remove");
    const target = await ctx.db.get("memberships", args.membershipId);
    if (!target || target.organizationId !== org._id) {
      throw new ConvexError("Membership not found in this organization");
    }
    const actorIsOwner = ctx.actor.orgRole === "owner";
    const isPlatformAdmin = hasPlatformPrivilege(
      ctx.actor.profile.privileges,
      "platform.admin",
    );
    if (target.role === "owner") {
      if (!actorIsOwner && !isPlatformAdmin) {
        throw new ConvexError("Only an owner can remove an owner");
      }
      if ((await countMembersWithRole(ctx, org._id, "owner")) <= 1) {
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
    const target = await ctx.db.get("memberships", args.membershipId);
    if (!target || target.organizationId !== org._id) {
      throw new ConvexError("Membership not found in this organization");
    }
    const authorized =
      ctx.actor.orgRole === "owner" ||
      hasPlatformPrivilege(ctx.actor.profile.privileges, "platform.admin");
    if (!authorized) throw new ConvexError("Forbidden: insufficient-role");
    if (target.userProfileId === ctx.actor.profile._id) {
      throw new ConvexError("You cannot suspend yourself");
    }
    if (target.role === "owner") {
      const actorIsOwner = ctx.actor.orgRole === "owner";
      const isPlatformAdmin = hasPlatformPrivilege(
        ctx.actor.profile.privileges,
        "platform.admin",
      );
      if (!actorIsOwner && !isPlatformAdmin) {
        throw new ConvexError("Forbidden: insufficient-role");
      }
      if ((await countMembersWithRole(ctx, org._id, "owner")) <= 1) {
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
    const target = await ctx.db.get("memberships", args.membershipId);
    if (!target || target.organizationId !== org._id) {
      throw new ConvexError("Membership not found in this organization");
    }
    const authorized =
      ctx.actor.orgRole === "owner" ||
      ctx.actor.orgRole === "admin" ||
      hasPlatformPrivilege(ctx.actor.profile.privileges, "platform.admin");
    if (!authorized) throw new ConvexError("Forbidden: insufficient-role");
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
