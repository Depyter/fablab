// Compatibility Convex endpoint wrappers for the outbox domain service.
// All implementation and `domainEvents` table ownership live in
// `../outbox/service`; this module preserves the existing `bookings.outbox`
// function paths, argument validators, and export names.
import { v } from "convex/values";
import {
  internalAction,
  internalMutation,
  internalQuery,
} from "../_generated/server";
import { authzMutation, authzQuery } from "../lib/authz";
import {
  applyDomainEventInternalService,
  countDueDomainEventsService,
  listDomainEventsService,
  listDueDomainEventIdsService,
  processDomainEventsService,
  recordDomainEventFailureService,
  requeueDeadLetterEventService,
} from "../outbox/service";

export { emitDomainEvent } from "../outbox/service";

export const listDueDomainEventIds = internalQuery({
  args: { limit: v.number(), now: v.number() },
  handler: async (ctx, args) => await listDueDomainEventIdsService(ctx, args),
});

export const countDueDomainEvents = internalQuery({
  args: { now: v.number() },
  handler: async (ctx, args) => await countDueDomainEventsService(ctx, args),
});

export const applyDomainEventInternal = internalMutation({
  args: {
    eventId: v.id("domainEvents"),
    now: v.optional(v.number()),
  },
  handler: async (ctx, args) =>
    await applyDomainEventInternalService(ctx, args),
});

export const recordDomainEventFailure = internalMutation({
  args: {
    eventId: v.id("domainEvents"),
    error: v.string(),
    now: v.number(),
  },
  handler: async (ctx, args) =>
    await recordDomainEventFailureService(ctx, args),
});

export const requeueDeadLetterEvent = authzMutation({
  args: { eventId: v.id("domainEvents") },
  handler: async (ctx, args) => await requeueDeadLetterEventService(ctx, args),
});

export const processDomainEvents = internalAction({
  args: { limit: v.optional(v.number()), now: v.optional(v.number()) },
  handler: async (ctx, args) => await processDomainEventsService(ctx, args),
});

export const listDomainEvents = authzQuery({
  args: {},
  handler: async (ctx, args) => await listDomainEventsService(ctx, args),
});
