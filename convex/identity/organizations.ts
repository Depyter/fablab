// Phase 1 tenancy: organization creation (privilege-gated), membership
// listing, update, and archival.
import { ConvexError, v } from "convex/values";
import { slugifyGeneric } from "../../shared/platformConfig";
import { hasPlatformPrivilege } from "../../shared/policy";
import { writeAudit } from "../lib/audit";
import {
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";

function validateTimeZone(timeZone: string): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new ConvexError(`Invalid time zone: ${timeZone}`);
  }
  return timeZone;
}

function validateCurrency(currency: string): string {
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new ConvexError("Currency must be a 3-letter uppercase ISO code");
  }
  return currency;
}

export const createOrganization = authzMutation({
  args: {
    name: v.string(),
    slug: v.optional(v.string()),
    timeZone: v.optional(v.string()),
    currency: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    if (!hasPlatformPrivilege(ctx.actor.profile.privileges, "org.create")) {
      throw new ConvexError("Forbidden: org.create privilege required");
    }
    const name = args.name.trim();
    if (!name) throw new ConvexError("Organization name must not be empty");
    let slug: string;
    if (args.slug !== undefined) {
      slug = slugifyGeneric(args.slug);
      if (!slug) {
        throw new ConvexError("Organization slug must not be empty");
      }
    } else {
      slug = slugifyGeneric(name) || `org-${Date.now().toString(36)}`;
    }
    const timeZone = validateTimeZone(args.timeZone ?? "Asia/Manila");
    const currency = validateCurrency(args.currency ?? "PHP");
    const existing = await ctx.db
      .query("organizations")
      .withIndex("by_slug", (q) => q.eq("slug", slug))
      .first();
    if (existing)
      throw new ConvexError(`Organization slug already taken: ${slug}`);

    const organizationId = await ctx.db.insert("organizations", {
      name,
      slug,
      timeZone,
      currency,
      status: "active",
    });
    await ctx.db.insert("memberships", {
      organizationId,
      userProfileId: ctx.actor.profile._id,
      role: "owner",
      status: "active",
    });
    await writeAudit(ctx, {
      organizationId,
      actorProfileId: ctx.actor.profile._id,
      action: "org.created",
      targetType: "organization",
      targetId: organizationId,
      details: name,
    });
    return { organizationId, slug };
  },
});

export const listMyOrganizations = authzQuery({
  args: {},
  handler: async (ctx) => {
    const memberships = await ctx.db
      .query("memberships")
      .withIndex("by_user", (q) => q.eq("userProfileId", ctx.actor.profile._id))
      .collect();
    const out = [];
    for (const m of memberships) {
      const org = await ctx.db.get("organizations", m.organizationId);
      if (!org) continue;
      out.push({
        _id: org._id,
        name: org.name,
        slug: org.slug,
        timeZone: org.timeZone,
        currency: org.currency,
        status: org.status,
        role: m.role,
        membershipStatus: m.status,
      });
    }
    return out;
  },
});

export const getOrganization = authzQuery({
  args: {},
  handler: async (ctx) => {
    return requireOrganization(ctx.actor);
  },
});

export const updateOrganization = authzMutation({
  args: {
    name: v.optional(v.string()),
    timeZone: v.optional(v.string()),
    currency: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.update");
    const patch: { name?: string; timeZone?: string; currency?: string } = {};
    if (args.name !== undefined) {
      const name = args.name.trim();
      if (!name) throw new ConvexError("Organization name must not be empty");
      patch.name = name;
    }
    if (args.timeZone !== undefined) {
      patch.timeZone = validateTimeZone(args.timeZone);
    }
    if (args.currency !== undefined) {
      patch.currency = validateCurrency(args.currency);
    }
    if (Object.keys(patch).length === 0) return;
    await ctx.db.patch("organizations", org._id, patch);
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "org.updated",
      targetType: "organization",
      targetId: org._id,
      details: Object.keys(patch).join(","),
    });
  },
});

export const archiveOrganization = authzMutation({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.archive");
    await ctx.db.patch("organizations", org._id, { status: "archived" });
    // Expire pending invitations in the same transaction so archived orgs
    // cannot be joined with stale invites.
    const pendingInvitations = await ctx.db
      .query("invitations")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", org._id).eq("status", "pending"),
      )
      .collect();
    for (const invitation of pendingInvitations) {
      await ctx.db.patch("invitations", invitation._id, { status: "expired" });
    }
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "org.archived",
      targetType: "organization",
      targetId: org._id,
    });
  },
});
