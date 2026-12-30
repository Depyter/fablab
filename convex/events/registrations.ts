import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import {
  type Actor,
  actorIsStaffTier,
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import {
  approveRegistration as approve,
  markAttendedRegistration as attend,
  checkInByCode as byCode,
  cancelRegistration as cancel,
  checkInRegistration as checkIn,
  confirmRegistration as confirm,
  exportOccurrenceCsv as exportCsv,
  getRegistrationForOrganization as getReg,
  listRegistrationsForOccurrence as listRegs,
  getMyRegistrations as myRegistrations,
  markNoShowRegistration as noShow,
  registerForOccurrence as register,
  rejectRegistration as reject,
  transferRegistration as transfer,
} from "./service/registrations";

export {
  approvePendingRegistrationRecord,
  cancelRegistrationRecord,
  countSeatHolding,
  createRegistrationRecord,
  recountAndPromote,
  SEAT_HOLDING,
} from "./service/registrations";

const registrationIdArgs = { registrationId: v.id("registrations") };
const orgReadLimitArgs = { limit: v.optional(v.number()) };
type Ctx = Parameters<typeof confirm>[0];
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
export const listRegistrationsForOccurrence = authzQuery({
  args: { occurrenceId: v.id("occurrences"), ...orgReadLimitArgs },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    return await listRegs(ctx, {
      organizationId: org._id,
      occurrenceId: args.occurrenceId,
      viewerProfileId: ctx.actor.profile._id,
      viewerIsStaff: actorIsStaffTier(ctx.actor),
      limit: args.limit,
    });
  },
});
export const getMyRegistrations = authzQuery({
  args: orgReadLimitArgs,
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "org.read");
    return await myRegistrations(ctx, {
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
    return await exportCsv(ctx, {
      organizationId: org._id,
      occurrenceId: args.occurrenceId,
    });
  },
});
