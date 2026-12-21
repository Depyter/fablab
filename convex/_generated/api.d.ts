/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as admin_dummyToday from "../admin/dummyToday.js";
import type * as admin_inbox from "../admin/inbox.js";
import type * as auth from "../auth.js";
import type * as bookings_availability from "../bookings/availability.js";
import type * as bookings_bookings from "../bookings/bookings.js";
import type * as bookings_events from "../bookings/events.js";
import type * as bookings_lifecycle from "../bookings/lifecycle.js";
import type * as bookings_lines from "../bookings/lines.js";
import type * as bookings_outbox from "../bookings/outbox.js";
import type * as bookings_paymentDto from "../bookings/paymentDto.js";
import type * as bookings_paymentIntents from "../bookings/paymentIntents.js";
import type * as bookings_payments from "../bookings/payments.js";
import type * as bookings_queries from "../bookings/queries.js";
import type * as bookings_servicePricing from "../bookings/servicePricing.js";
import type * as calendar_booking from "../calendar/booking.js";
import type * as catalog_materials from "../catalog/materials.js";
import type * as catalog_priceBooks from "../catalog/priceBooks.js";
import type * as catalog_resources from "../catalog/resources.js";
import type * as comms_chat from "../comms/chat.js";
import type * as comms_presence from "../comms/presence.js";
import type * as constants from "../constants.js";
import type * as content_moderation from "../content/moderation.js";
import type * as content_moderationQueue from "../content/moderationQueue.js";
import type * as crons from "../crons.js";
import type * as events_eventTypes from "../events/eventTypes.js";
import type * as events_feedback from "../events/feedback.js";
import type * as events_occurrences from "../events/occurrences.js";
import type * as events_registrations from "../events/registrations.js";
import type * as events_workshopEvents from "../events/workshopEvents.js";
import type * as filesGateway_admin from "../filesGateway/admin.js";
import type * as filesGateway_claims from "../filesGateway/claims.js";
import type * as filesGateway_files from "../filesGateway/files.js";
import type * as filesGateway_moderationPolicy from "../filesGateway/moderationPolicy.js";
import type * as http from "../http.js";
import type * as identity_memberships from "../identity/memberships.js";
import type * as identity_organizations from "../identity/organizations.js";
import type * as identity_profiles from "../identity/profiles.js";
import type * as lib_audit from "../lib/audit.js";
import type * as lib_authz from "../lib/authz.js";
import type * as lib_profileHelpers from "../lib/profileHelpers.js";
import type * as notify_announcements from "../notify/announcements.js";
import type * as notify_emailEvents from "../notify/emailEvents.js";
import type * as notify_preferences from "../notify/preferences.js";
import type * as notify_queue from "../notify/queue.js";
import type * as notify_reminders from "../notify/reminders.js";
import type * as notify_resend from "../notify/resend.js";
import type * as notify_settings from "../notify/settings.js";
import type * as notify_templateData from "../notify/templateData.js";
import type * as notify_templates from "../notify/templates.js";
import type * as publishing_discovery from "../publishing/discovery.js";
import type * as ratelimit from "../ratelimit.js";
import type * as reporting_exports from "../reporting/exports.js";
import type * as webhooks_delivery from "../webhooks/delivery.js";
import type * as webhooks_endpoints from "../webhooks/endpoints.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  "admin/dummyToday": typeof admin_dummyToday;
  "admin/inbox": typeof admin_inbox;
  auth: typeof auth;
  "bookings/availability": typeof bookings_availability;
  "bookings/bookings": typeof bookings_bookings;
  "bookings/events": typeof bookings_events;
  "bookings/lifecycle": typeof bookings_lifecycle;
  "bookings/lines": typeof bookings_lines;
  "bookings/outbox": typeof bookings_outbox;
  "bookings/paymentDto": typeof bookings_paymentDto;
  "bookings/paymentIntents": typeof bookings_paymentIntents;
  "bookings/payments": typeof bookings_payments;
  "bookings/queries": typeof bookings_queries;
  "bookings/servicePricing": typeof bookings_servicePricing;
  "calendar/booking": typeof calendar_booking;
  "catalog/materials": typeof catalog_materials;
  "catalog/priceBooks": typeof catalog_priceBooks;
  "catalog/resources": typeof catalog_resources;
  "comms/chat": typeof comms_chat;
  "comms/presence": typeof comms_presence;
  constants: typeof constants;
  "content/moderation": typeof content_moderation;
  "content/moderationQueue": typeof content_moderationQueue;
  crons: typeof crons;
  "events/eventTypes": typeof events_eventTypes;
  "events/feedback": typeof events_feedback;
  "events/occurrences": typeof events_occurrences;
  "events/registrations": typeof events_registrations;
  "events/workshopEvents": typeof events_workshopEvents;
  "filesGateway/admin": typeof filesGateway_admin;
  "filesGateway/claims": typeof filesGateway_claims;
  "filesGateway/files": typeof filesGateway_files;
  "filesGateway/moderationPolicy": typeof filesGateway_moderationPolicy;
  http: typeof http;
  "identity/memberships": typeof identity_memberships;
  "identity/organizations": typeof identity_organizations;
  "identity/profiles": typeof identity_profiles;
  "lib/audit": typeof lib_audit;
  "lib/authz": typeof lib_authz;
  "lib/profileHelpers": typeof lib_profileHelpers;
  "notify/announcements": typeof notify_announcements;
  "notify/emailEvents": typeof notify_emailEvents;
  "notify/preferences": typeof notify_preferences;
  "notify/queue": typeof notify_queue;
  "notify/reminders": typeof notify_reminders;
  "notify/resend": typeof notify_resend;
  "notify/settings": typeof notify_settings;
  "notify/templateData": typeof notify_templateData;
  "notify/templates": typeof notify_templates;
  "publishing/discovery": typeof publishing_discovery;
  ratelimit: typeof ratelimit;
  "reporting/exports": typeof reporting_exports;
  "webhooks/delivery": typeof webhooks_delivery;
  "webhooks/endpoints": typeof webhooks_endpoints;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  betterAuth: import("../betterAuth/_generated/component.js").ComponentApi<"betterAuth">;
  rateLimiter: import("@convex-dev/rate-limiter/_generated/component.js").ComponentApi<"rateLimiter">;
  resend: import("@convex-dev/resend/_generated/component.js").ComponentApi<"resend">;
};
