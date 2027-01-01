/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as admin_dummyData from "../admin/dummyData.js";
import type * as admin_inbox from "../admin/inbox.js";
import type * as admin_service_inbox from "../admin/service/inbox.js";
import type * as auth from "../auth.js";
import type * as bookings_availability from "../bookings/availability.js";
import type * as bookings_bookings from "../bookings/bookings.js";
import type * as bookings_lines from "../bookings/lines.js";
import type * as bookings_outbox from "../bookings/outbox.js";
import type * as bookings_paymentIntents from "../bookings/paymentIntents.js";
import type * as bookings_payments from "../bookings/payments.js";
import type * as bookings_queries from "../bookings/queries.js";
import type * as bookings_service from "../bookings/service.js";
import type * as bookings_service_availability from "../bookings/service/availability.js";
import type * as bookings_service_bookingAudit from "../bookings/service/bookingAudit.js";
import type * as bookings_service_bookingsCreate from "../bookings/service/bookingsCreate.js";
import type * as bookings_service_bookingsManage from "../bookings/service/bookingsManage.js";
import type * as bookings_service_lifecycle from "../bookings/service/lifecycle.js";
import type * as bookings_service_lineWindowGuards from "../bookings/service/lineWindowGuards.js";
import type * as bookings_service_lines from "../bookings/service/lines.js";
import type * as bookings_service_moneyGuards from "../bookings/service/moneyGuards.js";
import type * as bookings_service_paymentDto from "../bookings/service/paymentDto.js";
import type * as bookings_service_paymentIntents from "../bookings/service/paymentIntents.js";
import type * as bookings_service_paymentMath from "../bookings/service/paymentMath.js";
import type * as bookings_service_payments from "../bookings/service/payments.js";
import type * as bookings_service_queries from "../bookings/service/queries.js";
import type * as bookings_service_resourceCapacity from "../bookings/service/resourceCapacity.js";
import type * as bookings_service_resourceCoverage from "../bookings/service/resourceCoverage.js";
import type * as bookings_service_servicePricing from "../bookings/service/servicePricing.js";
import type * as calendar_booking from "../calendar/booking.js";
import type * as calendar_service_booking from "../calendar/service/booking.js";
import type * as catalog_materials from "../catalog/materials.js";
import type * as catalog_priceBooks from "../catalog/priceBooks.js";
import type * as catalog_resources from "../catalog/resources.js";
import type * as catalog_service from "../catalog/service.js";
import type * as catalog_service_helpers from "../catalog/service/helpers.js";
import type * as catalog_service_materials from "../catalog/service/materials.js";
import type * as catalog_service_priceBooks from "../catalog/service/priceBooks.js";
import type * as catalog_service_resources from "../catalog/service/resources.js";
import type * as comms_chat from "../comms/chat.js";
import type * as comms_presence from "../comms/presence.js";
import type * as comms_service from "../comms/service.js";
import type * as comms_service_access from "../comms/service/access.js";
import type * as comms_service_chatCore from "../comms/service/chatCore.js";
import type * as comms_service_chatMessages from "../comms/service/chatMessages.js";
import type * as comms_service_chatSystem from "../comms/service/chatSystem.js";
import type * as comms_service_presence from "../comms/service/presence.js";
import type * as constants from "../constants.js";
import type * as content_moderation from "../content/moderation.js";
import type * as content_moderationQueue from "../content/moderationQueue.js";
import type * as content_service from "../content/service.js";
import type * as content_service_limits from "../content/service/limits.js";
import type * as content_service_moderation from "../content/service/moderation.js";
import type * as content_service_moderationPurge from "../content/service/moderationPurge.js";
import type * as content_service_moderationQueue from "../content/service/moderationQueue.js";
import type * as content_service_moderationTargets from "../content/service/moderationTargets.js";
import type * as content_service_moderationWorkpool from "../content/service/moderationWorkpool.js";
import type * as crons from "../crons.js";
import type * as events_eventTypes from "../events/eventTypes.js";
import type * as events_feedback from "../events/feedback.js";
import type * as events_occurrences from "../events/occurrences.js";
import type * as events_registrations from "../events/registrations.js";
import type * as events_service from "../events/service.js";
import type * as events_service_eventTypes from "../events/service/eventTypes.js";
import type * as events_service_feedback from "../events/service/feedback.js";
import type * as events_service_occurrences from "../events/service/occurrences.js";
import type * as events_service_registrations from "../events/service/registrations.js";
import type * as events_service_workshopEvents from "../events/service/workshopEvents.js";
import type * as events_workshopEvents from "../events/workshopEvents.js";
import type * as filesGateway_admin from "../filesGateway/admin.js";
import type * as filesGateway_claims from "../filesGateway/claims.js";
import type * as filesGateway_files from "../filesGateway/files.js";
import type * as filesGateway_moderationPolicy from "../filesGateway/moderationPolicy.js";
import type * as filesGateway_service from "../filesGateway/service.js";
import type * as filesGateway_service_admin from "../filesGateway/service/admin.js";
import type * as filesGateway_service_claims from "../filesGateway/service/claims.js";
import type * as filesGateway_service_files from "../filesGateway/service/files.js";
import type * as filesGateway_service_storage from "../filesGateway/service/storage.js";
import type * as http from "../http.js";
import type * as identity_memberships from "../identity/memberships.js";
import type * as identity_organizations from "../identity/organizations.js";
import type * as identity_profiles from "../identity/profiles.js";
import type * as identity_service from "../identity/service.js";
import type * as identity_service_memberships from "../identity/service/memberships.js";
import type * as identity_service_organizations from "../identity/service/organizations.js";
import type * as identity_service_profiles from "../identity/service/profiles.js";
import type * as lib_audit from "../lib/audit.js";
import type * as lib_authz from "../lib/authz.js";
import type * as lib_boundedRows from "../lib/boundedRows.js";
import type * as lib_config from "../lib/config.js";
import type * as lib_displayRole from "../lib/displayRole.js";
import type * as lib_invariants from "../lib/invariants.js";
import type * as lib_moderationState from "../lib/moderationState.js";
import type * as lib_pagination from "../lib/pagination.js";
import type * as lib_profileHelpers from "../lib/profileHelpers.js";
import type * as lib_providers_errors from "../lib/providers/errors.js";
import type * as lib_providers_openai from "../lib/providers/openai.js";
import type * as lib_providers_resend from "../lib/providers/resend.js";
import type * as lib_providers_timeout from "../lib/providers/timeout.js";
import type * as lib_readBudget from "../lib/readBudget.js";
import type * as lib_scheduling from "../lib/scheduling.js";
import type * as lib_text from "../lib/text.js";
import type * as notify_announcements from "../notify/announcements.js";
import type * as notify_emailEvents from "../notify/emailEvents.js";
import type * as notify_preferences from "../notify/preferences.js";
import type * as notify_queue from "../notify/queue.js";
import type * as notify_reminders from "../notify/reminders.js";
import type * as notify_resend from "../notify/resend.js";
import type * as notify_service from "../notify/service.js";
import type * as notify_service_aggregateCancellation from "../notify/service/aggregateCancellation.js";
import type * as notify_service_announcements from "../notify/service/announcements.js";
import type * as notify_service_emailEvents from "../notify/service/emailEvents.js";
import type * as notify_service_preferences from "../notify/service/preferences.js";
import type * as notify_service_providerStatus from "../notify/service/providerStatus.js";
import type * as notify_service_queue from "../notify/service/queue.js";
import type * as notify_service_reminders from "../notify/service/reminders.js";
import type * as notify_service_settings from "../notify/service/settings.js";
import type * as notify_service_templates from "../notify/service/templates.js";
import type * as notify_settings from "../notify/settings.js";
import type * as notify_templateData from "../notify/templateData.js";
import type * as notify_templates from "../notify/templates.js";
import type * as outbox_service from "../outbox/service.js";
import type * as outbox_service_emitter from "../outbox/service/emitter.js";
import type * as outbox_service_handlers from "../outbox/service/handlers.js";
import type * as outbox_service_lanes from "../outbox/service/lanes.js";
import type * as outbox_service_outbox from "../outbox/service/outbox.js";
import type * as outbox_service_providers from "../outbox/service/providers.js";
import type * as outbox_service_read from "../outbox/service/read.js";
import type * as outbox_service_runtime from "../outbox/service/runtime.js";
import type * as publishing_discovery from "../publishing/discovery.js";
import type * as publishing_service_discovery from "../publishing/service/discovery.js";
import type * as ratelimit from "../ratelimit.js";
import type * as reconciliation from "../reconciliation.js";
import type * as reconciliation_service from "../reconciliation/service.js";
import type * as reporting_exports from "../reporting/exports.js";
import type * as reporting_service_exports from "../reporting/service/exports.js";
import type * as webhooks_delivery from "../webhooks/delivery.js";
import type * as webhooks_endpoints from "../webhooks/endpoints.js";
import type * as webhooks_service from "../webhooks/service.js";
import type * as webhooks_service_delivery from "../webhooks/service/delivery.js";
import type * as webhooks_service_endpoints from "../webhooks/service/endpoints.js";
import type * as webhooks_service_webhookWorkpool from "../webhooks/service/webhookWorkpool.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  "admin/dummyData": typeof admin_dummyData;
  "admin/inbox": typeof admin_inbox;
  "admin/service/inbox": typeof admin_service_inbox;
  auth: typeof auth;
  "bookings/availability": typeof bookings_availability;
  "bookings/bookings": typeof bookings_bookings;
  "bookings/lines": typeof bookings_lines;
  "bookings/outbox": typeof bookings_outbox;
  "bookings/paymentIntents": typeof bookings_paymentIntents;
  "bookings/payments": typeof bookings_payments;
  "bookings/queries": typeof bookings_queries;
  "bookings/service": typeof bookings_service;
  "bookings/service/availability": typeof bookings_service_availability;
  "bookings/service/bookingAudit": typeof bookings_service_bookingAudit;
  "bookings/service/bookingsCreate": typeof bookings_service_bookingsCreate;
  "bookings/service/bookingsManage": typeof bookings_service_bookingsManage;
  "bookings/service/lifecycle": typeof bookings_service_lifecycle;
  "bookings/service/lineWindowGuards": typeof bookings_service_lineWindowGuards;
  "bookings/service/lines": typeof bookings_service_lines;
  "bookings/service/moneyGuards": typeof bookings_service_moneyGuards;
  "bookings/service/paymentDto": typeof bookings_service_paymentDto;
  "bookings/service/paymentIntents": typeof bookings_service_paymentIntents;
  "bookings/service/paymentMath": typeof bookings_service_paymentMath;
  "bookings/service/payments": typeof bookings_service_payments;
  "bookings/service/queries": typeof bookings_service_queries;
  "bookings/service/resourceCapacity": typeof bookings_service_resourceCapacity;
  "bookings/service/resourceCoverage": typeof bookings_service_resourceCoverage;
  "bookings/service/servicePricing": typeof bookings_service_servicePricing;
  "calendar/booking": typeof calendar_booking;
  "calendar/service/booking": typeof calendar_service_booking;
  "catalog/materials": typeof catalog_materials;
  "catalog/priceBooks": typeof catalog_priceBooks;
  "catalog/resources": typeof catalog_resources;
  "catalog/service": typeof catalog_service;
  "catalog/service/helpers": typeof catalog_service_helpers;
  "catalog/service/materials": typeof catalog_service_materials;
  "catalog/service/priceBooks": typeof catalog_service_priceBooks;
  "catalog/service/resources": typeof catalog_service_resources;
  "comms/chat": typeof comms_chat;
  "comms/presence": typeof comms_presence;
  "comms/service": typeof comms_service;
  "comms/service/access": typeof comms_service_access;
  "comms/service/chatCore": typeof comms_service_chatCore;
  "comms/service/chatMessages": typeof comms_service_chatMessages;
  "comms/service/chatSystem": typeof comms_service_chatSystem;
  "comms/service/presence": typeof comms_service_presence;
  constants: typeof constants;
  "content/moderation": typeof content_moderation;
  "content/moderationQueue": typeof content_moderationQueue;
  "content/service": typeof content_service;
  "content/service/limits": typeof content_service_limits;
  "content/service/moderation": typeof content_service_moderation;
  "content/service/moderationPurge": typeof content_service_moderationPurge;
  "content/service/moderationQueue": typeof content_service_moderationQueue;
  "content/service/moderationTargets": typeof content_service_moderationTargets;
  "content/service/moderationWorkpool": typeof content_service_moderationWorkpool;
  crons: typeof crons;
  "events/eventTypes": typeof events_eventTypes;
  "events/feedback": typeof events_feedback;
  "events/occurrences": typeof events_occurrences;
  "events/registrations": typeof events_registrations;
  "events/service": typeof events_service;
  "events/service/eventTypes": typeof events_service_eventTypes;
  "events/service/feedback": typeof events_service_feedback;
  "events/service/occurrences": typeof events_service_occurrences;
  "events/service/registrations": typeof events_service_registrations;
  "events/service/workshopEvents": typeof events_service_workshopEvents;
  "events/workshopEvents": typeof events_workshopEvents;
  "filesGateway/admin": typeof filesGateway_admin;
  "filesGateway/claims": typeof filesGateway_claims;
  "filesGateway/files": typeof filesGateway_files;
  "filesGateway/moderationPolicy": typeof filesGateway_moderationPolicy;
  "filesGateway/service": typeof filesGateway_service;
  "filesGateway/service/admin": typeof filesGateway_service_admin;
  "filesGateway/service/claims": typeof filesGateway_service_claims;
  "filesGateway/service/files": typeof filesGateway_service_files;
  "filesGateway/service/storage": typeof filesGateway_service_storage;
  http: typeof http;
  "identity/memberships": typeof identity_memberships;
  "identity/organizations": typeof identity_organizations;
  "identity/profiles": typeof identity_profiles;
  "identity/service": typeof identity_service;
  "identity/service/memberships": typeof identity_service_memberships;
  "identity/service/organizations": typeof identity_service_organizations;
  "identity/service/profiles": typeof identity_service_profiles;
  "lib/audit": typeof lib_audit;
  "lib/authz": typeof lib_authz;
  "lib/boundedRows": typeof lib_boundedRows;
  "lib/config": typeof lib_config;
  "lib/displayRole": typeof lib_displayRole;
  "lib/invariants": typeof lib_invariants;
  "lib/moderationState": typeof lib_moderationState;
  "lib/pagination": typeof lib_pagination;
  "lib/profileHelpers": typeof lib_profileHelpers;
  "lib/providers/errors": typeof lib_providers_errors;
  "lib/providers/openai": typeof lib_providers_openai;
  "lib/providers/resend": typeof lib_providers_resend;
  "lib/providers/timeout": typeof lib_providers_timeout;
  "lib/readBudget": typeof lib_readBudget;
  "lib/scheduling": typeof lib_scheduling;
  "lib/text": typeof lib_text;
  "notify/announcements": typeof notify_announcements;
  "notify/emailEvents": typeof notify_emailEvents;
  "notify/preferences": typeof notify_preferences;
  "notify/queue": typeof notify_queue;
  "notify/reminders": typeof notify_reminders;
  "notify/resend": typeof notify_resend;
  "notify/service": typeof notify_service;
  "notify/service/aggregateCancellation": typeof notify_service_aggregateCancellation;
  "notify/service/announcements": typeof notify_service_announcements;
  "notify/service/emailEvents": typeof notify_service_emailEvents;
  "notify/service/preferences": typeof notify_service_preferences;
  "notify/service/providerStatus": typeof notify_service_providerStatus;
  "notify/service/queue": typeof notify_service_queue;
  "notify/service/reminders": typeof notify_service_reminders;
  "notify/service/settings": typeof notify_service_settings;
  "notify/service/templates": typeof notify_service_templates;
  "notify/settings": typeof notify_settings;
  "notify/templateData": typeof notify_templateData;
  "notify/templates": typeof notify_templates;
  "outbox/service": typeof outbox_service;
  "outbox/service/emitter": typeof outbox_service_emitter;
  "outbox/service/handlers": typeof outbox_service_handlers;
  "outbox/service/lanes": typeof outbox_service_lanes;
  "outbox/service/outbox": typeof outbox_service_outbox;
  "outbox/service/providers": typeof outbox_service_providers;
  "outbox/service/read": typeof outbox_service_read;
  "outbox/service/runtime": typeof outbox_service_runtime;
  "publishing/discovery": typeof publishing_discovery;
  "publishing/service/discovery": typeof publishing_service_discovery;
  ratelimit: typeof ratelimit;
  reconciliation: typeof reconciliation;
  "reconciliation/service": typeof reconciliation_service;
  "reporting/exports": typeof reporting_exports;
  "reporting/service/exports": typeof reporting_service_exports;
  "webhooks/delivery": typeof webhooks_delivery;
  "webhooks/endpoints": typeof webhooks_endpoints;
  "webhooks/service": typeof webhooks_service;
  "webhooks/service/delivery": typeof webhooks_service_delivery;
  "webhooks/service/endpoints": typeof webhooks_service_endpoints;
  "webhooks/service/webhookWorkpool": typeof webhooks_service_webhookWorkpool;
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
  moderationWorkpool: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"moderationWorkpool">;
  webhookWorkpool: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"webhookWorkpool">;
};
