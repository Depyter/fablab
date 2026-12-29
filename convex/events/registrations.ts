// Phase 2 events registration endpoints (capacity, waitlist promotion,
// check-in, attendance) and bookings-facing record helpers. Thin endpoints:
// authz + args validators; all table access and business rules live in
// service/registrations.ts.
import { v } from "convex/values";
import {
  actorIsStaffTier,
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  approveRegistration as approveRegistrationService,
  cancelRegistration as cancelRegistrationService,
  checkInByCode as checkInByCodeService,
  checkInRegistration as checkInRegistrationService,
  confirmRegistration as confirmRegistrationService,
  exportOccurrenceCsv as exportOccurrenceCsvService,
  getMyRegistrations as getMyRegistrationsService,
  getRegistrationForOrganization,
  listRegistrationsForOccurrence as listRegistrationsForOccurrenceService,
  markAttendedRegistration as markAttendedRegistrationService,
  markNoShowRegistration as markNoShowRegistrationService,
  registerForOccurrence as registerForOccurrenceService,
  rejectRegistration as rejectRegistrationService,
  transferRegistration as transferRegistrationService,
} from "./service/registrations";

export {
  approvePendingRegistrationRecord,
  cancelRegistrationRecord,
  countSeatHolding,
  createRegistrationRecord,
  recountAndPromote,
  SEAT_HOLDING,
} from "./service/registrations";

export const registerForOccurrence = authzMutation({
  rateLimit: "registerForOccurrence",
  args: {
    occurrenceId: v.id("occurrences"),
    formResponses: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "booking.create");
    return await registerForOccurrenceService(ctx, {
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
  args: { registrationId: v.id("registrations") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const registration = await getRegistrationForOrganization(ctx, {
      organizationId: org._id,
      registrationId: args.registrationId,
    });
    const relationship =
      registration.participantProfileId === ctx.actor.profile._id
        ? "owner"
        : "none";
    requirePolicy(ctx.actor, "booking.manage", relationship);
    return await cancelRegistrationService(ctx, {
      organizationId: org._id,
      registration,
      actorProfileId: ctx.actor.profile._id,
    });
  },
});

export const approveRegistration = authzMutation({
  args: { registrationId: v.id("registrations") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    return await approveRegistrationService(ctx, {
      organizationId: org._id,
      registrationId: args.registrationId,
      actorProfileId: ctx.actor.profile._id,
    });
  },
});

export const rejectRegistration = authzMutation({
  args: { registrationId: v.id("registrations") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    return await rejectRegistrationService(ctx, {
      organizationId: org._id,
      registrationId: args.registrationId,
      actorProfileId: ctx.actor.profile._id,
    });
  },
});

export const transferRegistration = authzMutation({
  rateLimit: "transferRegistration",
  args: {
    registrationId: v.id("registrations"),
    targetProfileId: v.id("userProfile"),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const registration = await getRegistrationForOrganization(ctx, {
      organizationId: org._id,
      registrationId: args.registrationId,
    });
    const relationship =
      registration.participantProfileId === ctx.actor.profile._id
        ? "owner"
        : "none";
    requirePolicy(ctx.actor, "booking.manage", relationship);
    return await transferRegistrationService(ctx, {
      organizationId: org._id,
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
    return await checkInByCodeService(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      code: args.code,
    });
  },
});

export const confirmRegistration = authzMutation({
  args: { registrationId: v.id("registrations") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    await confirmRegistrationService(ctx, {
      organizationId: org._id,
      registrationId: args.registrationId,
      actorProfileId: ctx.actor.profile._id,
    });
  },
});

export const checkInRegistration = authzMutation({
  args: { registrationId: v.id("registrations") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    await checkInRegistrationService(ctx, {
      organizationId: org._id,
      registrationId: args.registrationId,
      actorProfileId: ctx.actor.profile._id,
    });
  },
});

export const markAttendedRegistration = authzMutation({
  args: { registrationId: v.id("registrations") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    await markAttendedRegistrationService(ctx, {
      organizationId: org._id,
      registrationId: args.registrationId,
      actorProfileId: ctx.actor.profile._id,
    });
  },
});

export const markNoShowRegistration = authzMutation({
  args: { registrationId: v.id("registrations") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    await markNoShowRegistrationService(ctx, {
      organizationId: org._id,
      registrationId: args.registrationId,
      actorProfileId: ctx.actor.profile._id,
    });
  },
});

export const listRegistrationsForOccurrence = authzQuery({
  args: {
    occurrenceId: v.id("occurrences"),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    return await listRegistrationsForOccurrenceService(ctx, {
      organizationId: org._id,
      occurrenceId: args.occurrenceId,
      viewerProfileId: ctx.actor.profile._id,
      viewerIsStaff: actorIsStaffTier(ctx.actor),
      limit: args.limit,
    });
  },
});

export const getMyRegistrations = authzQuery({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return await getMyRegistrationsService(ctx, {
      organizationId: org._id,
      participantProfileId: ctx.actor.profile._id,
      limit: args.limit,
    });
  },
});

export const exportOccurrenceCsv = authzQuery({
  args: { occurrenceId: v.id("occurrences") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");
    return await exportOccurrenceCsvService(ctx, {
      organizationId: org._id,
      occurrenceId: args.occurrenceId,
    });
  },
});
