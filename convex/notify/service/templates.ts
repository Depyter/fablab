// Notify templates service: notificationTemplates ownership + resolution.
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

function findTemplateRow(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  key: string,
  channel: NotificationChannel,
) {
  return ctx.db
    .query("notificationTemplates")
    .withIndex("by_org_key_channel", (q) =>
      q
        .eq("organizationId", organizationId)
        .eq("key", key)
        .eq("channel", channel),
    )
    .first();
}

export async function resolveTemplate(
  ctx: { db: QueryCtx["db"] },
  organizationId: Id<"organizations">,
  key: string,
  channel: NotificationChannel,
): Promise<NotificationTemplateData> {
  const row = await findTemplateRow(ctx, organizationId, key, channel);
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
  return { ...fallback };
}

export async function getNotificationTemplateById(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  templateId: Id<"notificationTemplates">,
): Promise<Doc<"notificationTemplates"> | null> {
  const template = await ctx.db.get("notificationTemplates", templateId);
  if (!template || template.organizationId !== organizationId) return null;
  return template;
}

export async function upsertNotificationTemplateForOrg(
  ctx: MutationDbCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    key: string;
    channel: NotificationChannel;
    subjectTemplate: string;
    bodyTemplate: string;
  },
) {
  const key = args.key.trim();
  if (!key || key.length > 100 || !/^[a-zA-Z0-9._-]+$/.test(key)) {
    throw new ConvexError(
      "Template key must be 1-100 chars of letters, digits, dot, underscore or dash",
    );
  }
  if (!Object.hasOwn(DEFAULT_NOTIFICATION_TEMPLATES, key)) {
    throw new ConvexError(`Unknown notification template key: ${key}`);
  }
  const allowed: readonly string[] = Object.hasOwn(TEMPLATE_VARIABLES, key)
    ? (TEMPLATE_VARIABLES[key] ?? [])
    : [];
  const subjectTemplate = assertTemplateField(
    args.subjectTemplate,
    "subjectTemplate",
  );
  const bodyTemplate = assertTemplateField(args.bodyTemplate, "bodyTemplate");
  validateTemplatePlaceholders(subjectTemplate, "subjectTemplate", allowed);
  validateTemplatePlaceholders(bodyTemplate, "bodyTemplate", allowed);
  const dummyVars = Object.fromEntries(allowed.map((k) => [k, "x"]));
  try {
    renderTemplate(subjectTemplate, dummyVars);
    renderTemplate(bodyTemplate, dummyVars);
  } catch (e) {
    throw new ConvexError(
      `Invalid notification template: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  const existing = await findTemplateRow(
    ctx,
    args.organizationId,
    key,
    args.channel,
  );
  const values = {
    subjectTemplate,
    bodyTemplate,
    status: "active" as const,
    updatedBy: args.actorProfileId,
  };
  const templateId = existing
    ? existing._id
    : await ctx.db.insert("notificationTemplates", {
        organizationId: args.organizationId,
        key,
        channel: args.channel,
        ...values,
      });
  if (existing) {
    await ctx.db.patch("notificationTemplates", existing._id, values);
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

export async function archiveNotificationTemplateForOrg(
  ctx: MutationDbCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    templateId: Id<"notificationTemplates">;
  },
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
