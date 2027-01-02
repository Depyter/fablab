import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { Actor } from "../lib/authz";
import {
  actorIsPlatformAdmin,
  actorIsStaffTier,
  authzMutation,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  approveRegistration as approve,
  archiveEventType as archiveEventTypeService,
  markAttendedRegistration as attend,
  checkInByCode as byCode,
  cancelRegistration as cancel,
  cancelOccurrence as cancelOccurrenceService,
  checkInRegistration as checkIn,
  completeOccurrence as completeOccurrenceService,
  confirmRegistration as confirm,
  createEventSeries as createEventSeriesService,
  createEventType as createEventTypeService,
  createOccurrence as createOccurrenceService,
  getRegistrationForOrganization as getReg,
  materializeOccurrences as materializeOccurrencesService,
  markNoShowRegistration as noShow,
  registerForOccurrence as register,
  rejectRegistration as reject,
  setEventTypeMaterials as setEventTypeMaterialsService,
  setEventTypeResources as setEventTypeResourcesService,
  submitFeedback as submitFeedbackService,
  transferRegistration as transfer,
  updateEventType as updateEventTypeService,
  updateOccurrence as updateOccurrenceService,
} from "./helpers";

const formFieldArg = v.object({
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

const sharedOptionalArgs = {
  visibility: v.optional(
    v.union(v.literal("public"), v.literal("unlisted"), v.literal("private")),
  ),
  category: v.optional(v.string()),
  tags: v.optional(v.array(v.string())),
  registrationMode: v.optional(
    v.union(v.literal("open"), v.literal("approval")),
  ),
  formFields: v.optional(v.array(formFieldArg)),
  requirements: v.optional(v.array(v.string())),
  fileTypes: v.optional(v.array(v.string())),
  availableDays: v.optional(v.array(v.number())),
  availability: v.optional(
    v.union(v.literal("available"), v.literal("unavailable")),
  ),
  imageFileIds: v.optional(v.array(v.id("fileRecords"))),
  sampleFileIds: v.optional(v.array(v.id("fileRecords"))),
  priceBookId: v.optional(v.id("priceBooks")),
};

const sharedOccurrenceFields = {
  capacity: v.optional(v.number()),
  resourceIds: v.optional(v.array(v.id("catalogResources"))),
  materialIds: v.optional(v.array(v.id("catalogMaterials"))),
};

const registrationIdArgs = { registrationId: v.id("registrations") };

type Ctx = Parameters<typeof confirm>[0];

async function loadReg(
  ctx: Ctx,
  actor: Actor,
  registrationId: Id<"registrations">,
) {
  const org = requireOrganization(actor);
  const registration = await getReg(ctx, {
    organizationId: org._id,
    registrationId,
  });
  const relationship =
    registration.participantProfileId === actor.profile._id ? "owner" : "none";
  requirePolicy(actor, "booking.manage", relationship);
  return { organizationId: org._id, registration };
}

async function staff<T>(
  ctx: Ctx,
  actor: Actor,
  registrationId: Id<"registrations">,
  run: (ctx: Ctx, args: Parameters<typeof confirm>[1]) => Promise<T>,
): Promise<T> {
  const org = requireOrganization(actor);
  requirePolicy(actor, "session.manage");
  return await run(ctx, {
    organizationId: org._id,
    registrationId,
    actorProfileId: actor.profile._id,
  });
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
    ...sharedOptionalArgs,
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

export const updateEventType = authzMutation({
  args: {
    eventTypeId: v.id("eventTypes"),
    name: v.optional(v.string()),
    description: v.optional(v.string()),
    timeZone: v.optional(v.string()),
    durationMinutes: v.optional(v.number()),
    capacity: v.optional(v.number()),
    ...sharedOptionalArgs,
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

export const submitFeedback = authzMutation({
  rateLimit: "submitFeedback",
  args: {
    occurrenceId: v.id("occurrences"),
    rating: v.number(),
    comment: v.string(),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return await submitFeedbackService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const createOccurrence = authzMutation({
  args: {
    eventTypeId: v.id("eventTypes"),
    startsAt: v.number(),
    endsAt: v.number(),
    ...sharedOccurrenceFields,
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    return await createOccurrenceService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const updateOccurrence = authzMutation({
  args: {
    occurrenceId: v.id("occurrences"),
    startsAt: v.optional(v.number()),
    endsAt: v.optional(v.number()),
    ...sharedOccurrenceFields,
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    return await updateOccurrenceService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const createEventSeries = authzMutation({
  args: {
    eventTypeId: v.id("eventTypes"),
    firstStartTime: v.number(),
    firstEndTime: v.number(),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    return await createEventSeriesService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const materializeOccurrences = authzMutation({
  args: {
    seriesId: v.id("eventSeries"),
    rangeStart: v.optional(v.number()),
    rangeEndExclusive: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    return await materializeOccurrencesService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      ...args,
    });
  },
});

export const cancelOccurrence = authzMutation({
  args: { occurrenceId: v.id("occurrences") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    await cancelOccurrenceService(ctx, {
      organizationId: org._id,
      occurrenceId: args.occurrenceId,
      actorProfileId: ctx.actor.profile._id,
    });
  },
});

export const completeOccurrence = authzMutation({
  args: { occurrenceId: v.id("occurrences") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    await completeOccurrenceService(ctx, {
      organizationId: org._id,
      occurrenceId: args.occurrenceId,
      actorProfileId: ctx.actor.profile._id,
    });
  },
});

export const registerForOccurrence = authzMutation({
  rateLimit: "registerForOccurrence",
  args: {
    occurrenceId: v.id("occurrences"),
    formResponses: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "booking.create");
    return await register(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      actorIsStaffTier: actorIsStaffTier(ctx.actor),
      occurrenceId: args.occurrenceId,
      formResponses: args.formResponses,
    });
  },
});

export const cancelRegistration = authzMutation({
  rateLimit: "registerForOccurrence",
  args: registrationIdArgs,
  handler: async (ctx, args) => {
    const { organizationId, registration } = await loadReg(
      ctx,
      ctx.actor,
      args.registrationId,
    );
    return await cancel(ctx, {
      organizationId,
      registration,
      actorProfileId: ctx.actor.profile._id,
    });
  },
});

export const approveRegistration = authzMutation({
  args: registrationIdArgs,
  handler: (ctx, args) => staff(ctx, ctx.actor, args.registrationId, approve),
});

export const rejectRegistration = authzMutation({
  args: registrationIdArgs,
  handler: (ctx, args) => staff(ctx, ctx.actor, args.registrationId, reject),
});

export const transferRegistration = authzMutation({
  rateLimit: "transferRegistration",
  args: {
    ...registrationIdArgs,
    targetProfileId: v.id("userProfile"),
  },
  handler: async (ctx, args) => {
    const { organizationId, registration } = await loadReg(
      ctx,
      ctx.actor,
      args.registrationId,
    );
    return await transfer(ctx, {
      organizationId,
      registration,
      actorProfileId: ctx.actor.profile._id,
      actorIsStaffTier: actorIsStaffTier(ctx.actor),
      targetProfileId: args.targetProfileId,
    });
  },
});

export const checkInByCode = authzMutation({
  rateLimit: "checkInByCode",
  args: { code: v.string() },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    return await byCode(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      code: args.code,
    });
  },
});

export const confirmRegistration = authzMutation({
  args: registrationIdArgs,
  handler: (ctx, args) => staff(ctx, ctx.actor, args.registrationId, confirm),
});

export const checkInRegistration = authzMutation({
  args: registrationIdArgs,
  handler: (ctx, args) => staff(ctx, ctx.actor, args.registrationId, checkIn),
});

export const markAttendedRegistration = authzMutation({
  args: registrationIdArgs,
  handler: (ctx, args) => staff(ctx, ctx.actor, args.registrationId, attend),
});

export const markNoShowRegistration = authzMutation({
  args: registrationIdArgs,
  handler: (ctx, args) => staff(ctx, ctx.actor, args.registrationId, noShow),
});
