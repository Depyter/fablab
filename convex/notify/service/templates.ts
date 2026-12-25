// Phase 4 notify templates domain service: owns notificationTemplates table
// access and business rules (key/field/placeholder validation, dummy render,
// active/default resolution, org-scoped CRUD and audit). Convex endpoints in
// ../templates.ts stay thin authz/validator wrappers over these functions;
// other domains should call the exported helpers instead of reading or
// writing notificationTemplates directly.
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { writeAudit } from "../../lib/audit";
import {
  DEFAULT_NOTIFICATION_TEMPLATES,
  extractTemplatePlaceholders,
  type NotificationTemplateData,
  renderTemplate,
  TEMPLATE_VARIABLES,
} from "../templateData";

export type NotificationChannel = "email" | "inApp";

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
type MutationDbCtx = Pick<MutationCtx, "db">;

function assertTemplateField(value: string, field: string): string {
  if (!value.trim()) throw new ConvexError(`${field} must not be empty`);
  if (value.length > 5000) {
    throw new ConvexError(`${field} must be at most 5000 characters`);
  }
  return value;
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

/**
 * Resolve the template for an organization/key/channel: an active custom row
 * wins; otherwise fall back to the built-in default for the key, throwing for
 * unknown keys. Cross-domain callers should use this helper instead of reading
 * `notificationTemplates` directly.
 */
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
  // Defensive copy so callers mutating the result cannot corrupt the shared
  // built-in default template.
  return { ...fallback };
}

/**
 * Load a notification template by id scoped to an organization. Returns
 * `null` when the row does not exist or belongs to another organization.
 * Cross-domain callers should use this source helper instead of reading
 * `notificationTemplates` directly.
 */
export async function getNotificationTemplateById(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  templateId: Id<"notificationTemplates">,
): Promise<Doc<"notificationTemplates"> | null> {
  const template = await ctx.db.get("notificationTemplates", templateId);
  if (!template || template.organizationId !== organizationId) {
    return null;
  }
  return template;
}

export interface UpsertNotificationTemplateForOrgArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  key: string;
  channel: NotificationChannel;
  subjectTemplate: string;
  bodyTemplate: string;
}

/**
 * Validate and upsert an org-scoped template by (key, channel): key charset
 * and builtin-key checks, non-empty <=5000-char subject/body, allowed
 * placeholders only, strict dummy render, patch-existing or insert-new,
 * audited once as `notificationTemplate.upserted`. Returns `{ templateId }`.
 */
export async function upsertNotificationTemplateForOrg(
  ctx: MutationDbCtx,
  args: UpsertNotificationTemplateForOrgArgs,
): Promise<{ templateId: Id<"notificationTemplates"> }> {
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
        .eq("organizationId", args.organizationId)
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
      updatedBy: args.actorProfileId,
    });
    templateId = existing._id;
  } else {
    templateId = await ctx.db.insert("notificationTemplates", {
      organizationId: args.organizationId,
      key,
      channel: args.channel,
      subjectTemplate,
      bodyTemplate,
      status: "active",
      updatedBy: args.actorProfileId,
    });
  }
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "notificationTemplate.upserted",
    targetType: "notificationTemplate",
    targetId: templateId,
    details: `${key}:${args.channel}`,
  });
  return { templateId };
}

export interface ArchiveNotificationTemplateForOrgArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  templateId: Id<"notificationTemplates">;
}

/**
 * Archive an org-scoped template (throws "Notification template not found"
 * for missing/other-org ids) and audit `notificationTemplate.archived`.
 */
export async function archiveNotificationTemplateForOrg(
  ctx: MutationDbCtx,
  args: ArchiveNotificationTemplateForOrgArgs,
): Promise<void> {
  const template = await getNotificationTemplateById(
    ctx,
    args.organizationId,
    args.templateId,
  );
  if (!template) {
    throw new ConvexError("Notification template not found");
  }
  await ctx.db.patch("notificationTemplates", template._id, {
    status: "archived",
    updatedBy: args.actorProfileId,
  });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "notificationTemplate.archived",
    targetType: "notificationTemplate",
    targetId: template._id,
    details: `${template.key}:${template.channel}`,
  });
}

/**
 * List an organization's notification templates newest-first, capped at 200
 * rows. Returns raw rows (id, org, key, channel, templates, status, updatedBy).
 */
export async function listNotificationTemplatesForOrg(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
): Promise<Array<Doc<"notificationTemplates">>> {
  return await ctx.db
    .query("notificationTemplates")
    .withIndex("by_org_created", (q) => q.eq("organizationId", organizationId))
    .order("desc")
    .take(200);
}
