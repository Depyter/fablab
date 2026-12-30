// Publishing & discovery endpoints: unauthenticated read-only public views
// over active organizations and published event types/occurrences. All table
// access, DTO projection, and bounded projection logic live in
// ./service/discovery.ts; this module only declares validators and delegates.
// Responses use strict DTOs — never expose memberships, payments, emails,
// internal config, or private records. Unlisted event types are reachable only
// by direct slug lookup (or an explicit iCal slug request).
import { v } from "convex/values";
import { publicQuery } from "../lib/authz";
import {
  getPublicEventIcal as getPublicEventIcalService,
  getPublicEventType as getPublicEventTypeService,
  getPublicOrganization as getPublicOrganizationService,
  listPublicEventTypes as listPublicEventTypesService,
  listPublicOccurrences as listPublicOccurrencesService,
} from "./service/discovery";

export const getPublicOrganization = publicQuery({
  args: { orgSlug: v.optional(v.string()) },
  handler: async (ctx, args) => {
    return await getPublicOrganizationService(ctx, args);
  },
});

export const listPublicEventTypes = publicQuery({
  args: {
    orgSlug: v.optional(v.string()),
    category: v.optional(v.string()),
    tag: v.optional(v.string()),
    search: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    return await listPublicEventTypesService(ctx, args);
  },
});

export const getPublicEventType = publicQuery({
  args: { orgSlug: v.optional(v.string()), slug: v.string() },
  handler: async (ctx, args) => {
    return await getPublicEventTypeService(ctx, args);
  },
});

export const listPublicOccurrences = publicQuery({
  args: {
    orgSlug: v.optional(v.string()),
    eventTypeId: v.optional(v.id("eventTypes")),
    eventTypeSlug: v.optional(v.string()),
    includeCancelled: v.optional(v.boolean()),
    includePast: v.optional(v.boolean()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    return await listPublicOccurrencesService(ctx, args);
  },
});

export const getPublicEventIcal = publicQuery({
  args: {
    orgSlug: v.optional(v.string()),
    eventTypeSlug: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    return await getPublicEventIcalService(ctx, args);
  },
});
