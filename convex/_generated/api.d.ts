/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as auth from "../auth.js";
import type * as bookings_bookings from "../bookings/bookings.js";
import type * as bookings_lifecycle from "../bookings/lifecycle.js";
import type * as bookings_outbox from "../bookings/outbox.js";
import type * as bookings_paymentIntents from "../bookings/paymentIntents.js";
import type * as bookings_payments from "../bookings/payments.js";
import type * as calendar_helper from "../calendar/helper.js";
import type * as calendar_query from "../calendar/query.js";
import type * as catalog_materials from "../catalog/materials.js";
import type * as catalog_priceBooks from "../catalog/priceBooks.js";
import type * as catalog_resources from "../catalog/resources.js";
import type * as chat_helper from "../chat/helper.js";
import type * as chat_mutate from "../chat/mutate.js";
import type * as chat_query from "../chat/query.js";
import type * as comms_chat from "../comms/chat.js";
import type * as comms_presence from "../comms/presence.js";
import type * as constants from "../constants.js";
import type * as crons from "../crons.js";
import type * as emails_FabLabEmail from "../emails/FabLabEmail.js";
import type * as emails_emails from "../emails/emails.js";
import type * as emails_send from "../emails/send.js";
import type * as events_eventTypes from "../events/eventTypes.js";
import type * as events_feedback from "../events/feedback.js";
import type * as events_occurrences from "../events/occurrences.js";
import type * as events_registrations from "../events/registrations.js";
import type * as files from "../files.js";
import type * as filesGateway_files from "../filesGateway/files.js";
import type * as helper from "../helper.js";
import type * as http from "../http.js";
import type * as identity_memberships from "../identity/memberships.js";
import type * as identity_organizations from "../identity/organizations.js";
import type * as identity_profiles from "../identity/profiles.js";
import type * as lib_audit from "../lib/audit.js";
import type * as lib_authz from "../lib/authz.js";
import type * as lib_profileHelpers from "../lib/profileHelpers.js";
import type * as materials_mutate from "../materials/mutate.js";
import type * as materials_query from "../materials/query.js";
import type * as moderation from "../moderation.js";
import type * as notify_announcements from "../notify/announcements.js";
import type * as notify_preferences from "../notify/preferences.js";
import type * as notify_queue from "../notify/queue.js";
import type * as notify_reminders from "../notify/reminders.js";
import type * as notify_settings from "../notify/settings.js";
import type * as notify_templateData from "../notify/templateData.js";
import type * as notify_templates from "../notify/templates.js";
import type * as presence from "../presence.js";
import type * as projects_helper from "../projects/helper.js";
import type * as projects_mutate from "../projects/mutate.js";
import type * as projects_query from "../projects/query.js";
import type * as publishing_discovery from "../publishing/discovery.js";
import type * as ratelimit from "../ratelimit.js";
import type * as reporting_exports from "../reporting/exports.js";
import type * as reports_query from "../reports/query.js";
import type * as resource_helper from "../resource/helper.js";
import type * as resource_mutate from "../resource/mutate.js";
import type * as resource_query from "../resource/query.js";
import type * as services_mutate from "../services/mutate.js";
import type * as services_query from "../services/query.js";
import type * as users from "../users.js";
import type * as webhooks_delivery from "../webhooks/delivery.js";
import type * as webhooks_endpoints from "../webhooks/endpoints.js";
import type * as workshopSessions_mutate from "../workshopSessions/mutate.js";
import type * as workshopSessions_query from "../workshopSessions/query.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  auth: typeof auth;
  "bookings/bookings": typeof bookings_bookings;
  "bookings/lifecycle": typeof bookings_lifecycle;
  "bookings/outbox": typeof bookings_outbox;
  "bookings/paymentIntents": typeof bookings_paymentIntents;
  "bookings/payments": typeof bookings_payments;
  "calendar/helper": typeof calendar_helper;
  "calendar/query": typeof calendar_query;
  "catalog/materials": typeof catalog_materials;
  "catalog/priceBooks": typeof catalog_priceBooks;
  "catalog/resources": typeof catalog_resources;
  "chat/helper": typeof chat_helper;
  "chat/mutate": typeof chat_mutate;
  "chat/query": typeof chat_query;
  "comms/chat": typeof comms_chat;
  "comms/presence": typeof comms_presence;
  constants: typeof constants;
  crons: typeof crons;
  "emails/FabLabEmail": typeof emails_FabLabEmail;
  "emails/emails": typeof emails_emails;
  "emails/send": typeof emails_send;
  "events/eventTypes": typeof events_eventTypes;
  "events/feedback": typeof events_feedback;
  "events/occurrences": typeof events_occurrences;
  "events/registrations": typeof events_registrations;
  files: typeof files;
  "filesGateway/files": typeof filesGateway_files;
  helper: typeof helper;
  http: typeof http;
  "identity/memberships": typeof identity_memberships;
  "identity/organizations": typeof identity_organizations;
  "identity/profiles": typeof identity_profiles;
  "lib/audit": typeof lib_audit;
  "lib/authz": typeof lib_authz;
  "lib/profileHelpers": typeof lib_profileHelpers;
  "materials/mutate": typeof materials_mutate;
  "materials/query": typeof materials_query;
  moderation: typeof moderation;
  "notify/announcements": typeof notify_announcements;
  "notify/preferences": typeof notify_preferences;
  "notify/queue": typeof notify_queue;
  "notify/reminders": typeof notify_reminders;
  "notify/settings": typeof notify_settings;
  "notify/templateData": typeof notify_templateData;
  "notify/templates": typeof notify_templates;
  presence: typeof presence;
  "projects/helper": typeof projects_helper;
  "projects/mutate": typeof projects_mutate;
  "projects/query": typeof projects_query;
  "publishing/discovery": typeof publishing_discovery;
  ratelimit: typeof ratelimit;
  "reporting/exports": typeof reporting_exports;
  "reports/query": typeof reports_query;
  "resource/helper": typeof resource_helper;
  "resource/mutate": typeof resource_mutate;
  "resource/query": typeof resource_query;
  "services/mutate": typeof services_mutate;
  "services/query": typeof services_query;
  users: typeof users;
  "webhooks/delivery": typeof webhooks_delivery;
  "webhooks/endpoints": typeof webhooks_endpoints;
  "workshopSessions/mutate": typeof workshopSessions_mutate;
  "workshopSessions/query": typeof workshopSessions_query;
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
  presence: import("@convex-dev/presence/_generated/component.js").ComponentApi<"presence">;
  rateLimiter: import("@convex-dev/rate-limiter/_generated/component.js").ComponentApi<"rateLimiter">;
  resend: import("@convex-dev/resend/_generated/component.js").ComponentApi<"resend">;
};
