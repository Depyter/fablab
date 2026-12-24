// Phase 2 events: generic event types (the template every occurrence and
// registration hangs off). FabLab "WORKSHOP/FABRICATION services" become
// event types in the generalized model.
import { ConvexError, v } from "convex/values";
import { type FieldDef, validateForm } from "../../shared/forms";
import { slugifyGeneric } from "../../shared/platformConfig";
import { hasPlatformPrivilege } from "../../shared/policy";
import type { Doc, Id } from "../_generated/dataModel";
import {
  assertMaxLength,
  isModerationStaff,
  MODERATION_LIMITS,
  normalizeBoundedText,
  sameTextList,
  stripModerationMetadata,
} from "../content/moderation";
import {
  enqueueTargetModeration,
  eventTypeModerationTexts,
  isPubliclyVisibleModeration,
} from "../content/moderationQueue";
import {
  claimGatewayFileIds,
  resolveFileRefsForStorageIds,
} from "../filesGateway/claims";
import { writeAudit } from "../lib/audit";
import {
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import { cancelOccurrenceRecord } from "./occurrences";
import { countSeatHolding, recountAndPromote } from "./registrations";

export const formFieldArg = v.object({
  key: v.string(),
  label: v.string(),
  type: v.union(
    v.literal("text"),
    v.literal("integer"),
    v.literal("boolean"),
    v.literal("select"),
    v.literal("multiSelect"),
    v.literal("date"),
    v.literal("email"),
    v.literal("phone"),
    v.literal("textList"),
  ),
  required: v.optional(v.boolean()),
  options: v.optional(v.array(v.string())),
});

function assertValidTimeZone(timeZone: string): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new ConvexError(`Invalid IANA time zone: ${timeZone}`);
  }
}

const MAX_FORM_FIELDS = 20;
const MAX_FORM_FIELD_KEY_LENGTH = 64;
const MAX_FORM_FIELD_LABEL_LENGTH = 200;
const MAX_FORM_FIELD_OPTIONS = 20;
const MAX_FORM_FIELD_OPTION_LENGTH = 100;
const MAX_EVENT_FILE_TYPES = 20;
const MAX_EVENT_FILE_TYPE_LENGTH = 100;
const FORM_FIELD_KEY_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
const RESERVED_FORM_FIELD_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function assertFormDefinition(fields: FieldDef[] | undefined): void {
  if (!fields || fields.length === 0) return;
  if (fields.length > MAX_FORM_FIELDS) {
    throw new ConvexError(
      `formFields must contain at most ${MAX_FORM_FIELDS} fields`,
    );
  }
  for (const field of fields) {
    if (
      typeof field.key !== "string" ||
      field.key.length === 0 ||
      field.key.length > MAX_FORM_FIELD_KEY_LENGTH ||
      !FORM_FIELD_KEY_RE.test(field.key) ||
      RESERVED_FORM_FIELD_KEYS.has(field.key)
    ) {
      throw new ConvexError(
        `formFields key must match ${FORM_FIELD_KEY_RE.source} and be at most ${MAX_FORM_FIELD_KEY_LENGTH} characters`,
      );
    }
    if (
      typeof field.label !== "string" ||
      field.label.trim().length === 0 ||
      field.label.length > MAX_FORM_FIELD_LABEL_LENGTH
    ) {
      throw new ConvexError(
        `formFields label must be non-empty and at most ${MAX_FORM_FIELD_LABEL_LENGTH} characters`,
      );
    }
    if (field.options !== undefined) {
      if (!Array.isArray(field.options)) {
        throw new ConvexError("formFields options must be an array");
      }
      if (field.options.length > MAX_FORM_FIELD_OPTIONS) {
        throw new ConvexError(
          `formFields options must contain at most ${MAX_FORM_FIELD_OPTIONS} values`,
        );
      }
      for (const option of field.options) {
        if (
          typeof option !== "string" ||
          option.trim().length === 0 ||
          option.length > MAX_FORM_FIELD_OPTION_LENGTH
        ) {
          throw new ConvexError(
            `formFields options must be non-empty strings of at most ${MAX_FORM_FIELD_OPTION_LENGTH} characters`,
          );
        }
      }
    }
  }
  // validateForm throws on malformed definitions (duplicate keys, select
  // without options); field-level value errors are ignored here.
  validateForm(fields, {});
}

function normalizeFileTypes(fileTypes: string[]): string[] {
  if (fileTypes.length > MAX_EVENT_FILE_TYPES) {
    throw new ConvexError(
      `fileTypes must contain at most ${MAX_EVENT_FILE_TYPES} values`,
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of fileTypes) {
    if (typeof raw !== "string") {
      throw new ConvexError("fileTypes must be strings");
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new ConvexError("fileTypes must not contain empty values");
    }
    if (trimmed.length > MAX_EVENT_FILE_TYPE_LENGTH) {
      throw new ConvexError(
        `each fileType must be at most ${MAX_EVENT_FILE_TYPE_LENGTH} characters`,
      );
    }
    if (seen.has(trimmed)) {
      throw new ConvexError(`Duplicate fileType: ${trimmed}`);
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

const MAX_EVENT_DURATION_MINUTES = 31 * 24 * 60;
const MAX_EVENT_NAME_LENGTH = MODERATION_LIMITS.maxTitleLength;
const MAX_EVENT_DESCRIPTION_LENGTH = MODERATION_LIMITS.maxDescriptionLength;
const MAX_EVENT_CATEGORY_LENGTH = MODERATION_LIMITS.maxCategoryLength;
const MAX_EVENT_TAG_LENGTH = MODERATION_LIMITS.maxTagLength;
const MAX_EVENT_TAGS = MODERATION_LIMITS.maxTags;
const MAX_EVENT_REQUIREMENTS = MODERATION_LIMITS.maxRequirements;
const MAX_EVENT_REQUIREMENT_LENGTH = MODERATION_LIMITS.maxRequirementLength;

const registrationModeArg = v.optional(
  v.union(v.literal("open"), v.literal("approval")),
);

const availabilityArg = v.optional(
  v.union(v.literal("available"), v.literal("unavailable")),
);

function normalizeAvailableDays(days: number[]): number[] {
  const seen = new Set<number>();
  for (const day of days) {
    if (!Number.isInteger(day) || day < 0 || day > 6) {
      throw new ConvexError(`availableDays values must be 0..6, got ${day}`);
    }
    if (seen.has(day)) {
      throw new ConvexError("availableDays has duplicates");
    }
    seen.add(day);
  }
  return days;
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function resolvedFileDtos(
  refs: Array<{
    fileId: Id<"fileRecords">;
    url: string | null;
    originalName: string;
    mimeType: string;
  }>,
) {
  const out: Array<{
    fileId: Id<"fileRecords">;
    url: string;
    originalName: string;
    mimeType: string;
  }> = [];
  for (const ref of refs) {
    if (ref.url === null) continue;
    out.push({
      fileId: ref.fileId,
      url: ref.url,
      originalName: ref.originalName,
      mimeType: ref.mimeType,
    });
  }
  return out;
}

function stripEventTypeStorageIds(eventType: Doc<"eventTypes">) {
  const {
    imagesStorageIds: _imagesStorageIds,
    sampleStorageIds: _sampleStorageIds,
    ...rest
  } = eventType;
  return rest;
}

function normalizeCategory(category: string): string | undefined {
  const trimmed = category.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_EVENT_CATEGORY_LENGTH) {
    throw new ConvexError(
      `category must be at most ${MAX_EVENT_CATEGORY_LENGTH} characters`,
    );
  }
  return trimmed;
}

function normalizeTags(tags: string[]): string[] {
  if (tags.length > MAX_EVENT_TAGS) {
    throw new ConvexError(`tags must contain at most ${MAX_EVENT_TAGS} values`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const tag = raw.trim();
    if (!tag) {
      throw new ConvexError("tags must not contain empty values");
    }
    if (tag.length > MAX_EVENT_TAG_LENGTH) {
      throw new ConvexError(
        `each tag must be at most ${MAX_EVENT_TAG_LENGTH} characters`,
      );
    }
    if (seen.has(tag)) {
      throw new ConvexError(`Duplicate tag: ${tag}`);
    }
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

function normalizeRequirements(requirements: string[]): string[] {
  if (requirements.length > MAX_EVENT_REQUIREMENTS) {
    throw new ConvexError(
      `requirements must contain at most ${MAX_EVENT_REQUIREMENTS} values`,
    );
  }
  for (const requirement of requirements) {
    if (typeof requirement !== "string") {
      throw new ConvexError("requirements must be strings");
    }
    if (requirement.length > MAX_EVENT_REQUIREMENT_LENGTH) {
      throw new ConvexError(
        `each requirement must be at most ${MAX_EVENT_REQUIREMENT_LENGTH} characters`,
      );
    }
  }
  return requirements;
}

function assertRecurrenceFields(args: {
  recurrenceFreq?: string;
  recurrenceInterval?: number;
  byWeekday?: number[];
  byMonthDay?: number[];
  recurrenceCount?: number;
  recurrenceUntil?: number;
}): void {
  if (!args.recurrenceFreq) return;
  if (
    args.recurrenceInterval !== undefined &&
    (!Number.isInteger(args.recurrenceInterval) || args.recurrenceInterval < 1)
  ) {
    throw new ConvexError("recurrenceInterval must be a positive integer");
  }
  if (
    args.recurrenceCount !== undefined &&
    (!Number.isInteger(args.recurrenceCount) || args.recurrenceCount < 1)
  ) {
    throw new ConvexError("recurrenceCount must be a positive integer");
  }
  if (
    args.recurrenceUntil !== undefined &&
    !Number.isFinite(args.recurrenceUntil)
  ) {
    throw new ConvexError("recurrenceUntil must be a finite timestamp");
  }
  if (args.recurrenceFreq === "weekly") {
    if (!args.byWeekday?.length) {
      throw new ConvexError("weekly recurrence requires byWeekday");
    }
    for (const d of args.byWeekday) {
      if (!Number.isInteger(d) || d < 0 || d > 6) {
        throw new ConvexError(`byWeekday values must be 0..6, got ${d}`);
      }
    }
    if (new Set(args.byWeekday).size !== args.byWeekday.length) {
      throw new ConvexError("byWeekday has duplicates");
    }
  }
  if (args.recurrenceFreq === "monthly" || args.recurrenceFreq === "yearly") {
    if (!args.byMonthDay?.length) {
      throw new ConvexError(
        `${args.recurrenceFreq} recurrence requires byMonthDay`,
      );
    }
    for (const d of args.byMonthDay) {
      if (!Number.isInteger(d) || d === 0 || d < -31 || d > 31) {
        throw new ConvexError(
          `byMonthDay values must be in [-31..-1] or [1..31], got ${d}`,
        );
      }
    }
    if (new Set(args.byMonthDay).size !== args.byMonthDay.length) {
      throw new ConvexError("byMonthDay has duplicates");
    }
  }
}

export async function loadEventType(
  ctx: {
    db: {
      get: (
        table: "eventTypes",
        id: Id<"eventTypes">,
      ) => Promise<Doc<"eventTypes"> | null>;
    };
  },
  eventTypeId: Id<"eventTypes">,
  organizationId: Id<"organizations">,
): Promise<Doc<"eventTypes">> {
  const eventType = await ctx.db.get("eventTypes", eventTypeId);
  if (!eventType || eventType.organizationId !== organizationId) {
    throw new ConvexError("Event type not found in this organization");
  }
  return eventType;
}

export const createEventType = authzMutation({
  args: {
    name: v.string(),
    slug: v.optional(v.string()),
    description: v.string(),
    timeZone: v.string(),
    durationMinutes: v.number(),
    capacity: v.number(),
    recurrenceFreq: v.optional(
      v.union(
        v.literal("daily"),
        v.literal("weekly"),
        v.literal("monthly"),
        v.literal("yearly"),
      ),
    ),
    recurrenceInterval: v.optional(v.number()),
    byWeekday: v.optional(v.array(v.number())),
    byMonthDay: v.optional(v.array(v.number())),
    recurrenceCount: v.optional(v.number()),
    recurrenceUntil: v.optional(v.number()),
    priceBookId: v.optional(v.id("priceBooks")),
    visibility: v.optional(
      v.union(v.literal("public"), v.literal("unlisted"), v.literal("private")),
    ),
    category: v.optional(v.string()),
    tags: v.optional(v.array(v.string())),
    registrationMode: registrationModeArg,
    formFields: v.optional(v.array(formFieldArg)),
    requirements: v.optional(v.array(v.string())),
    fileTypes: v.optional(v.array(v.string())),
    availableDays: v.optional(v.array(v.number())),
    availability: availabilityArg,
    imageFileIds: v.optional(v.array(v.id("fileRecords"))),
    sampleFileIds: v.optional(v.array(v.id("fileRecords"))),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    assertValidTimeZone(args.timeZone);
    const category =
      args.category !== undefined
        ? normalizeCategory(args.category)
        : undefined;
    const tags = args.tags !== undefined ? normalizeTags(args.tags) : undefined;
    const requirements =
      args.requirements !== undefined
        ? normalizeRequirements(args.requirements)
        : undefined;
    const availableDays =
      args.availableDays !== undefined
        ? normalizeAvailableDays(args.availableDays)
        : undefined;
    if (
      !Number.isSafeInteger(args.durationMinutes) ||
      args.durationMinutes < 1
    ) {
      throw new ConvexError("durationMinutes must be a positive integer");
    }
    if (!Number.isSafeInteger(args.capacity) || args.capacity < 1) {
      throw new ConvexError("capacity must be a positive integer");
    }
    if (args.durationMinutes > MAX_EVENT_DURATION_MINUTES) {
      throw new ConvexError("durationMinutes must not exceed 31 days");
    }
    assertRecurrenceFields(args);
    if (args.priceBookId) {
      const book = await ctx.db.get("priceBooks", args.priceBookId);
      if (!book || book.organizationId !== org._id) {
        throw new ConvexError("Price book not found in this organization");
      }
      if (book.status !== "active") {
        throw new ConvexError("Price book is archived");
      }
    }
    assertFormDefinition(args.formFields);
    const fileTypes =
      args.fileTypes !== undefined
        ? normalizeFileTypes(args.fileTypes)
        : undefined;
    const name = normalizeBoundedText(args.name, "name", MAX_EVENT_NAME_LENGTH);
    if (!name) throw new ConvexError("Event type name must not be empty");
    assertMaxLength(
      args.description,
      "description",
      MAX_EVENT_DESCRIPTION_LENGTH,
    );
    const slug =
      slugifyGeneric(args.slug ?? name) || `event-${Date.now().toString(36)}`;
    const existing = await ctx.db
      .query("eventTypes")
      .withIndex("by_org_slug", (q) =>
        q.eq("organizationId", org._id).eq("slug", slug),
      )
      .first();
    if (existing)
      throw new ConvexError(`Event type slug already taken: ${slug}`);

    const eventTypeId = await ctx.db.insert("eventTypes", {
      organizationId: org._id,
      name,
      slug,
      description: args.description,
      timeZone: args.timeZone,
      durationMinutes: args.durationMinutes,
      capacity: args.capacity,
      recurrenceFreq: args.recurrenceFreq,
      recurrenceInterval: args.recurrenceInterval,
      byWeekday: args.byWeekday,
      byMonthDay: args.byMonthDay,
      recurrenceCount: args.recurrenceCount,
      recurrenceUntil: args.recurrenceUntil,
      priceBookId: args.priceBookId,
      visibility: args.visibility ?? "public",
      category,
      tags,
      registrationMode: args.registrationMode,
      status: "active",
      formFields: args.formFields,
      requirements,
      fileTypes,
      availableDays,
      availability: args.availability ?? "available",
    });
    const actorIsPlatformAdmin = hasPlatformPrivilege(
      ctx.actor.profile.privileges,
      "platform.admin",
    );
    if (args.imageFileIds !== undefined) {
      const claimed =
        args.imageFileIds.length > 0
          ? await claimGatewayFileIds(ctx, {
              fileIds: args.imageFileIds,
              claimedByType: "eventType",
              claimedById: eventTypeId,
              actorProfileId: ctx.actor.profile._id,
              actorIsPlatformAdmin,
              organizationId: org._id,
            })
          : [];
      await ctx.db.patch("eventTypes", eventTypeId, {
        imagesStorageIds: claimed.map((file) => file.storageId),
      });
    }
    if (args.sampleFileIds !== undefined) {
      const claimed =
        args.sampleFileIds.length > 0
          ? await claimGatewayFileIds(ctx, {
              fileIds: args.sampleFileIds,
              claimedByType: "eventType",
              claimedById: eventTypeId,
              actorProfileId: ctx.actor.profile._id,
              actorIsPlatformAdmin,
              organizationId: org._id,
            })
          : [];
      await ctx.db.patch("eventTypes", eventTypeId, {
        sampleStorageIds: claimed.map((file) => file.storageId),
      });
    }
    await enqueueTargetModeration(ctx, {
      organizationId: org._id,
      targetType: "eventType",
      targetId: eventTypeId,
      texts: eventTypeModerationTexts({
        name,
        description: args.description,
        requirements,
        tags,
        category,
        formFields: args.formFields,
        fileTypes,
      }),
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "eventType.created",
      targetType: "eventType",
      targetId: eventTypeId,
      details: name,
    });
    return { eventTypeId };
  },
});

export const listEventTypes = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const rows = await ctx.db
      .query("eventTypes")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", org._id).eq("status", "active"),
      )
      .collect();
    const staff = isModerationStaff(ctx.actor);
    const visible = staff
      ? rows
      : rows.filter(
          (r) =>
            r.visibility !== "private" &&
            isPubliclyVisibleModeration(r.moderationStatus),
        );
    return visible.map((r) => {
      const stripped = stripEventTypeStorageIds(r);
      return staff ? stripped : stripModerationMetadata(stripped);
    });
  },
});

export const getEventType = authzQuery({
  args: { eventTypeId: v.id("eventTypes") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    const eventType = await loadEventType(ctx, args.eventTypeId, org._id);
    const staff = isModerationStaff(ctx.actor);
    if (!staff) {
      if (eventType.visibility === "private") {
        throw new ConvexError("Forbidden: this event type is private");
      }
      if (!isPubliclyVisibleModeration(eventType.moderationStatus)) {
        throw new ConvexError("Event type is not available");
      }
    }
    const stripped = stripEventTypeStorageIds(eventType);
    return staff ? stripped : stripModerationMetadata(stripped);
  },
});

export const getEventTypeBySlug = authzQuery({
  args: { slug: v.string() },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    if (!isModerationStaff(ctx.actor)) {
      throw new ConvexError("Forbidden: insufficient-role");
    }
    const slug = args.slug.trim();
    if (!slug) {
      throw new ConvexError("Event type not found in this organization");
    }
    const eventType = await ctx.db
      .query("eventTypes")
      .withIndex("by_org_slug", (q) =>
        q.eq("organizationId", org._id).eq("slug", slug),
      )
      .first();
    if (!eventType) {
      throw new ConvexError("Event type not found in this organization");
    }

    let priceBook: {
      _id: Id<"priceBooks">;
      name: string;
      currency: string;
      version: number;
      status: "active" | "archived";
      items: Doc<"priceItems">[];
    } | null = null;
    if (eventType.priceBookId) {
      const book = await ctx.db.get("priceBooks", eventType.priceBookId);
      if (book && book.organizationId === org._id) {
        const items = await ctx.db
          .query("priceItems")
          .withIndex("by_book", (q) => q.eq("priceBookId", book._id))
          .collect();
        items.sort(
          (a, b) =>
            compareStrings(a.itemId, b.itemId) ||
            compareStrings(a.variantName ?? "", b.variantName ?? "") ||
            compareStrings(a._id, b._id),
        );
        priceBook = {
          _id: book._id,
          name: book.name,
          currency: book.currency,
          version: book.version,
          status: book.status,
          items,
        };
      }
    }
    const resourceRows = await ctx.db
      .query("eventTypeResources")
      .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
      .collect();
    const resourceIds = [...new Set(resourceRows.map((row) => row.resourceId))];
    const materialRows = await ctx.db
      .query("eventTypeMaterials")
      .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
      .collect();
    const materialIds = [...new Set(materialRows.map((row) => row.materialId))];
    const images = resolvedFileDtos(
      await resolveFileRefsForStorageIds(ctx, eventType.imagesStorageIds ?? []),
    );
    const samples = resolvedFileDtos(
      await resolveFileRefsForStorageIds(ctx, eventType.sampleStorageIds ?? []),
    );
    return {
      ...stripEventTypeStorageIds(eventType),
      priceBook,
      resourceIds,
      materialIds,
      images,
      samples,
    };
  },
});

export const updateEventType = authzMutation({
  args: {
    eventTypeId: v.id("eventTypes"),
    name: v.optional(v.string()),
    description: v.optional(v.string()),
    timeZone: v.optional(v.string()),
    durationMinutes: v.optional(v.number()),
    capacity: v.optional(v.number()),
    visibility: v.optional(
      v.union(v.literal("public"), v.literal("unlisted"), v.literal("private")),
    ),
    category: v.optional(v.string()),
    tags: v.optional(v.array(v.string())),
    registrationMode: registrationModeArg,
    formFields: v.optional(v.array(formFieldArg)),
    requirements: v.optional(v.array(v.string())),
    fileTypes: v.optional(v.array(v.string())),
    availableDays: v.optional(v.array(v.number())),
    availability: availabilityArg,
    imageFileIds: v.optional(v.array(v.id("fileRecords"))),
    sampleFileIds: v.optional(v.array(v.id("fileRecords"))),
    priceBookId: v.optional(v.id("priceBooks")),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    const eventType = await loadEventType(ctx, args.eventTypeId, org._id);
    const patch: Partial<Doc<"eventTypes">> = {};
    if (args.name !== undefined) {
      const name = normalizeBoundedText(
        args.name,
        "name",
        MAX_EVENT_NAME_LENGTH,
      );
      if (!name) throw new ConvexError("Event type name must not be empty");
      patch.name = name;
    }
    if (args.description !== undefined) {
      assertMaxLength(
        args.description,
        "description",
        MAX_EVENT_DESCRIPTION_LENGTH,
      );
      patch.description = args.description;
    }
    if (args.timeZone !== undefined) {
      assertValidTimeZone(args.timeZone);
      if (args.timeZone !== eventType.timeZone) {
        const existingSeries = await ctx.db
          .query("eventSeries")
          .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
          .first();
        if (existingSeries) {
          throw new ConvexError(
            "timeZone cannot be changed after series have been created",
          );
        }
      }
      patch.timeZone = args.timeZone;
    }
    if (args.durationMinutes !== undefined) {
      if (
        !Number.isSafeInteger(args.durationMinutes) ||
        args.durationMinutes < 1 ||
        args.durationMinutes > MAX_EVENT_DURATION_MINUTES
      ) {
        throw new ConvexError(
          "durationMinutes must be a positive integer up to 31 days",
        );
      }
      // Applies to future series only; existing series keep their anchor duration.
      patch.durationMinutes = args.durationMinutes;
    }
    let capacityTargetOccurrences: Array<Doc<"occurrences">> = [];
    if (args.capacity !== undefined) {
      if (!Number.isSafeInteger(args.capacity) || args.capacity < 1) {
        throw new ConvexError("capacity must be a positive integer");
      }
      patch.capacity = args.capacity;
      const future = await ctx.db
        .query("occurrences")
        .withIndex("by_type_status_start", (q) =>
          q
            .eq("eventTypeId", eventType._id)
            .eq("status", "scheduled")
            .gte("startsAt", Date.now()),
        )
        .take(1001);
      if (future.length > 1000) {
        throw new ConvexError(
          "Too many future occurrences to update capacity safely",
        );
      }
      capacityTargetOccurrences = future;
      let maxSeated = 0;
      for (const occ of capacityTargetOccurrences) {
        const seated = await countSeatHolding(ctx, occ._id);
        if (seated > maxSeated) maxSeated = seated;
      }
      if (args.capacity < maxSeated) {
        throw new ConvexError(
          `capacity cannot be below current registrations (${maxSeated} seated)`,
        );
      }
    }
    if (args.visibility !== undefined) patch.visibility = args.visibility;
    if (args.category !== undefined) {
      patch.category = normalizeCategory(args.category);
    }
    if (args.tags !== undefined) {
      patch.tags = normalizeTags(args.tags);
    }
    if (args.registrationMode !== undefined) {
      patch.registrationMode = args.registrationMode;
    }
    if (args.formFields !== undefined) {
      assertFormDefinition(args.formFields);
      patch.formFields = args.formFields;
    }
    if (args.requirements !== undefined) {
      patch.requirements = normalizeRequirements(args.requirements);
    }
    if (args.fileTypes !== undefined) {
      patch.fileTypes = normalizeFileTypes(args.fileTypes);
    }
    if (args.availableDays !== undefined) {
      patch.availableDays = normalizeAvailableDays(args.availableDays);
    }
    if (args.availability !== undefined) {
      patch.availability = args.availability;
    }
    if (args.priceBookId !== undefined) {
      const book = await ctx.db.get("priceBooks", args.priceBookId);
      if (!book || book.organizationId !== org._id) {
        throw new ConvexError("Price book not found in this organization");
      }
      if (book.status !== "active") {
        throw new ConvexError("Price book is archived");
      }
      patch.priceBookId = args.priceBookId;
    }
    const actorIsPlatformAdmin = hasPlatformPrivilege(
      ctx.actor.profile.privileges,
      "platform.admin",
    );
    if (args.imageFileIds !== undefined) {
      const claimed =
        args.imageFileIds.length > 0
          ? await claimGatewayFileIds(ctx, {
              fileIds: args.imageFileIds,
              claimedByType: "eventType",
              claimedById: eventType._id,
              actorProfileId: ctx.actor.profile._id,
              actorIsPlatformAdmin,
              organizationId: org._id,
            })
          : [];
      patch.imagesStorageIds = claimed.map((file) => file.storageId);
    }
    if (args.sampleFileIds !== undefined) {
      const claimed =
        args.sampleFileIds.length > 0
          ? await claimGatewayFileIds(ctx, {
              fileIds: args.sampleFileIds,
              claimedByType: "eventType",
              claimedById: eventType._id,
              actorProfileId: ctx.actor.profile._id,
              actorIsPlatformAdmin,
              organizationId: org._id,
            })
          : [];
      patch.sampleStorageIds = claimed.map((file) => file.storageId);
    }
    if (Object.keys(patch).length === 0) return;
    await ctx.db.patch("eventTypes", eventType._id, patch);
    const finalEventType = { ...eventType, ...patch };
    const oldTexts = eventTypeModerationTexts(eventType);
    const newTexts = eventTypeModerationTexts(finalEventType);
    if (!sameTextList(oldTexts, newTexts)) {
      await enqueueTargetModeration(ctx, {
        organizationId: org._id,
        targetType: "eventType",
        targetId: eventType._id,
        texts: newTexts,
      });
    }
    if (args.capacity !== undefined) {
      for (const occ of capacityTargetOccurrences) {
        await ctx.db.patch("occurrences", occ._id, { capacity: args.capacity });
      }
      // Freed seats go to the FIFO waitlist immediately, not to later registrants.
      for (const occ of capacityTargetOccurrences) {
        const fresh = await ctx.db.get("occurrences", occ._id);
        if (fresh) await recountAndPromote(ctx, fresh);
      }
    }
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "eventType.updated",
      targetType: "eventType",
      targetId: eventType._id,
      details: Object.keys(patch).join(","),
    });
  },
});

export const archiveEventType = authzMutation({
  args: { eventTypeId: v.id("eventTypes") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    const eventType = await loadEventType(ctx, args.eventTypeId, org._id);
    const futureOccurrences = await ctx.db
      .query("occurrences")
      .withIndex("by_type_start", (q) =>
        q.eq("eventTypeId", eventType._id).gte("startsAt", Date.now()),
      )
      .collect();
    // Reuse full cancellation semantics (payment/paid guard, registrations,
    // occurrence patch, notifications, domain event, audit) for every future
    // scheduled occurrence before archiving; any failure throws before the
    // event type/series are mutated (atomic mutation rollback).
    for (const occ of futureOccurrences) {
      if (occ.status !== "scheduled") continue;
      await cancelOccurrenceRecord(ctx, {
        organizationId: org._id,
        occurrence: occ,
        actorProfileId: ctx.actor.profile._id,
      });
    }
    await ctx.db.patch("eventTypes", eventType._id, { status: "archived" });
    const seriesRows = await ctx.db
      .query("eventSeries")
      .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
      .collect();
    for (const series of seriesRows) {
      if (series.status === "active") {
        await ctx.db.patch("eventSeries", series._id, { status: "cancelled" });
      }
    }
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "eventType.archived",
      targetType: "eventType",
      targetId: eventType._id,
    });
  },
});

export const setEventTypeResources = authzMutation({
  args: {
    eventTypeId: v.id("eventTypes"),
    resourceIds: v.array(v.id("catalogResources")),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    const eventType = await loadEventType(ctx, args.eventTypeId, org._id);
    for (const resourceId of args.resourceIds) {
      const resource = await ctx.db.get("catalogResources", resourceId);
      if (!resource || resource.organizationId !== org._id) {
        throw new ConvexError("Resource not found in this organization");
      }
    }
    const existing = await ctx.db
      .query("eventTypeResources")
      .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
      .collect();
    for (const row of existing) {
      await ctx.db.delete("eventTypeResources", row._id);
    }
    for (const resourceId of [...new Set(args.resourceIds)]) {
      await ctx.db.insert("eventTypeResources", {
        eventTypeId: eventType._id,
        resourceId,
      });
    }
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "eventType.resourcesUpdated",
      targetType: "eventType",
      targetId: eventType._id,
      details: `resources=${args.resourceIds.length}`,
    });
  },
});

export const setEventTypeMaterials = authzMutation({
  args: {
    eventTypeId: v.id("eventTypes"),
    materialIds: v.array(v.id("catalogMaterials")),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "catalog.manage");
    const eventType = await loadEventType(ctx, args.eventTypeId, org._id);
    for (const materialId of args.materialIds) {
      const material = await ctx.db.get("catalogMaterials", materialId);
      if (!material || material.organizationId !== org._id) {
        throw new ConvexError("Material not found in this organization");
      }
    }
    const existing = await ctx.db
      .query("eventTypeMaterials")
      .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
      .collect();
    for (const row of existing) {
      await ctx.db.delete("eventTypeMaterials", row._id);
    }
    for (const materialId of [...new Set(args.materialIds)]) {
      await ctx.db.insert("eventTypeMaterials", {
        eventTypeId: eventType._id,
        materialId,
      });
    }
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "eventType.materialsUpdated",
      targetType: "eventType",
      targetId: eventType._id,
      details: `materials=${args.materialIds.length}`,
    });
  },
});
