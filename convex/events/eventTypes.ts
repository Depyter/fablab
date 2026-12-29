// Phase 2 events: generic event types (the template every occurrence and
// registration hangs off). FabLab "WORKSHOP/FABRICATION services" become
// event types in the generalized model.
// Thin endpoints: authz + args validators; domain logic and table access live
// in service/eventTypes.ts.
import { v } from "convex/values";
import {
  actorIsPlatformAdmin,
  actorIsStaffTier,
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
  requireStaffTier,
} from "../lib/authz";
import {
  archiveEventType as archiveEventTypeService,
  createEventType as createEventTypeService,
  getEventTypeBySlug as getEventTypeBySlugService,
  getEventTypeForViewer,
  listEventTypesForViewer,
  setEventTypeMaterials as setEventTypeMaterialsService,
  setEventTypeResources as setEventTypeResourcesService,
  updateEventType as updateEventTypeService,
} from "./service/eventTypes";

export { loadEventType } from "./service/eventTypes";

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
  min: v.optional(v.number()),
  max: v.optional(v.number()),
  minLength: v.optional(v.number()),
  maxLength: v.optional(v.number()),
  when: v.optional(
    v.object({
      field: v.string(),
      equals: v.union(v.string(), v.number(), v.boolean()),
    }),
  ),
});

const registrationModeArg = v.optional(
  v.union(v.literal("open"), v.literal("approval")),
);

const availabilityArg = v.optional(
  v.union(v.literal("available"), v.literal("unavailable")),
);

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
    return await createEventTypeService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      actorIsPlatformAdmin: actorIsPlatformAdmin(ctx.actor),
      ...args,
    });
  },
});

export const listEventTypes = authzQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return await listEventTypesForViewer(ctx, {
      organizationId: org._id,
      viewerIsStaff: actorIsStaffTier(ctx.actor),
      limit: args.limit,
    });
  },
});

export const getEventType = authzQuery({
  args: { eventTypeId: v.id("eventTypes") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return await getEventTypeForViewer(ctx, {
      organizationId: org._id,
      eventTypeId: args.eventTypeId,
      viewerIsStaff: actorIsStaffTier(ctx.actor),
    });
  },
});

export const getEventTypeBySlug = authzQuery({
  args: { slug: v.string() },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    requireStaffTier(ctx.actor);
    return await getEventTypeBySlugService(ctx, {
      organizationId: org._id,
      slug: args.slug,
    });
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
    await updateEventTypeService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      actorIsPlatformAdmin: actorIsPlatformAdmin(ctx.actor),
      ...args,
    });
  },
});

export const archiveEventType = authzMutation({
  args: { eventTypeId: v.id("eventTypes") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    await archiveEventTypeService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      eventTypeId: args.eventTypeId,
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
    await setEventTypeResourcesService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      eventTypeId: args.eventTypeId,
      resourceIds: args.resourceIds,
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
    await setEventTypeMaterialsService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      eventTypeId: args.eventTypeId,
      materialIds: args.materialIds,
    });
  },
});
