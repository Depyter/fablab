// Phase 4 notify: org-scoped notification templates stored as data, with
// built-in defaults from templateData.ts as fallback. Template management
// is owner/admin (org.update); listing is staff-tier.
import { ConvexError, v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { writeAudit } from "../lib/audit";
import {
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  DEFAULT_NOTIFICATION_TEMPLATES,
  extractTemplatePlaceholders,
  type NotificationTemplateData,
  renderTemplate,
  TEMPLATE_VARIABLES,
} from "./templateData";

export type NotificationChannel = "email" | "inApp";

const channelArg = v.union(v.literal("email"), v.literal("inApp"));

function isStaffTier(role: string | null): boolean {
  return role === "owner" || role === "admin" || role === "staff";
}

function assertTemplateField(value: string, field: string): string {
  if (!value.trim()) throw new ConvexError(`${field} must not be empty`);
  if (value.length > 5000) {
    throw new ConvexError(`${field} must be at most 5000 characters`);
  }
  return value;
}

export async function resolveTemplate(
  ctx: { db: QueryCtx["db"] },
  organizationId: Id<"organizations">,
  key: string,
  channel: NotificationChannel,
): Promise<NotificationTemplateData> {
  const row = await ctx.db
    .query("notificationTemplates")
    .withIndex("by_org_key_channel", (q) =>
      q
        .eq("organizationId", organizationId)
        .eq("key", key)
        .eq("channel", channel),
    )
    .first();
  if (row && row.status === "active") {
    return {
      subjectTemplate: row.subjectTemplate,
      bodyTemplate: row.bodyTemplate,
    };
  }
  const fallback = Object.hasOwn(DEFAULT_NOTIFICATION_TEMPLATES, key)
    ? DEFAULT_NOTIFICATION_TEMPLATES[key]
    : undefined;
  if (!fallback) {
    throw new ConvexError(`No notification template for key: ${key}`);
  }
  return fallback;
}

function validateTemplatePlaceholders(
  template: string,
  field: string,
  allowed: ReadonlyArray<string>,
): void {
  let placeholders: string[];
  try {
    placeholders = extractTemplatePlaceholders(template);
  } catch (e) {
    throw new ConvexError(
      `${field}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const allowedSet = new Set(allowed);
  for (const key of placeholders) {
    if (!allowedSet.has(key)) {
      throw new ConvexError(
        `${field} uses unknown placeholder: ${key} (allowed: ${allowed.join(", ")})`,
      );
    }
  }
}

export const upsertNotificationTemplate = authzMutation({
  args: {
    key: v.string(),
    channel: channelArg,
    subjectTemplate: v.string(),
    bodyTemplate: v.string(),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.update");
    const key = args.key.trim();
    if (!key || key.length > 100 || !/^[a-zA-Z0-9._-]+$/.test(key)) {
      throw new ConvexError(
        "Template key must be 1-100 chars of letters, digits, dot, underscore or dash",
      );
    }
    if (!Object.hasOwn(DEFAULT_NOTIFICATION_TEMPLATES, key)) {
      throw new ConvexError(`Unknown notification template key: ${key}`);
    }
    const allowed = Object.hasOwn(TEMPLATE_VARIABLES, key)
      ? (TEMPLATE_VARIABLES[key] as readonly string[])
      : [];
    const subjectTemplate = assertTemplateField(
      args.subjectTemplate,
      "subjectTemplate",
    );
    const bodyTemplate = assertTemplateField(args.bodyTemplate, "bodyTemplate");
    validateTemplatePlaceholders(subjectTemplate, "subjectTemplate", allowed);
    validateTemplatePlaceholders(bodyTemplate, "bodyTemplate", allowed);
    // Render once against placeholder-shaped dummy values so strict parser
    // errors surface before saving an unusable template.
    const dummyVars = Object.fromEntries(allowed.map((k) => [k, "x"]));
    try {
      renderTemplate(subjectTemplate, dummyVars);
      renderTemplate(bodyTemplate, dummyVars);
    } catch (e) {
      throw new ConvexError(
        `Invalid notification template: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    const existing = await ctx.db
      .query("notificationTemplates")
      .withIndex("by_org_key_channel", (q) =>
        q
          .eq("organizationId", org._id)
          .eq("key", key)
          .eq("channel", args.channel),
      )
      .first();
    let templateId: Id<"notificationTemplates">;
    if (existing) {
      await ctx.db.patch("notificationTemplates", existing._id, {
        subjectTemplate,
        bodyTemplate,
        status: "active",
        updatedBy: ctx.actor.profile._id,
      });
      templateId = existing._id;
    } else {
      templateId = await ctx.db.insert("notificationTemplates", {
        organizationId: org._id,
        key,
        channel: args.channel,
        subjectTemplate,
        bodyTemplate,
        status: "active",
        updatedBy: ctx.actor.profile._id,
      });
    }
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "notificationTemplate.upserted",
      targetType: "notificationTemplate",
      targetId: templateId,
      details: `${key}:${args.channel}`,
    });
    return { templateId };
  },
});

export const archiveNotificationTemplate = authzMutation({
  args: { templateId: v.id("notificationTemplates") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.update");
    const template = await ctx.db.get("notificationTemplates", args.templateId);
    if (!template || template.organizationId !== org._id) {
      throw new ConvexError("Notification template not found");
    }
    await ctx.db.patch("notificationTemplates", template._id, {
      status: "archived",
      updatedBy: ctx.actor.profile._id,
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "notificationTemplate.archived",
      targetType: "notificationTemplate",
      targetId: template._id,
      details: `${template.key}:${template.channel}`,
    });
  },
});

export const listNotificationTemplates = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    if (!isStaffTier(ctx.actor.orgRole)) {
      throw new ConvexError("Forbidden: insufficient-role");
    }
    return ctx.db
      .query("notificationTemplates")
      .withIndex("by_org_created", (q) => q.eq("organizationId", org._id))
      .order("desc")
      .take(200);
  },
});
