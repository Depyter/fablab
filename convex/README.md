# Convex Backend Guide

The rebuilt, generic-first Convex backend for FabLab lives in this directory. It runs on Convex (database, storage, scheduler, crons, actions, HTTP routes) and is consumed by the TanStack Start frontend in `src/` through the generated API in `convex/_generated/api`. A Better Auth component (`convex/betterAuth/`) provides authentication and stays in-tree; generated files are never hand-edited.

The backend was rebuilt in Phases 0–7 on `rebuild/backend-v2`. The pre-rebuild backend map is archived at [`docs/archive/legacy-backend.md`](../docs/archive/legacy-backend.md) for historical reference only.

## Architecture

- **Shared pure kernel** (`shared/`): generic TS modules with no React, Convex APIs, I/O, or hidden clocks. FabLab-specific rules live in `shared/presets/fablab/`; verified arithmetic lives in `shared/verified/`. Both `src/` and `convex/` import `shared/`.
- **Convex components** (`convex.config.ts`): `betterAuth`, `rateLimiter` (`@convex-dev/rate-limiter`), and `resend` (`@convex-dev/resend`). Chat presence is an app table (`commsPresence`), not a Convex component.
- **HTTP routes** (`http.ts`): Better Auth component routes (`/api/auth/*`) plus `POST /resend-webhook` for signed Resend delivery events (verified via `RESEND_WEBHOOK_SECRET`; returns generic 404 when unconfigured, 413 for oversized bodies, generic 400 on verification errors). Organization webhooks are outbound deliveries.
- **Background work** (`crons.ts` + scheduler/outbox): domain-event outbox worker, notification delivery, reminder dispatch, webhook delivery, files-gateway purge, queued text moderation (immediate scheduled actions + cron retries), and daily moderation-task retention purge.
- **Cutover status**: legacy backend modules and legacy tables are removed; no migration code remains. The temporary Phase 7 backfill/reconciliation tooling was run on dev and deleted after cutover (8 legacy projects / 3,897,000 cents reconciled exactly; a second run was idempotent). Pre-existing legacy dangling references (deleted service references, 2 missing-project threads, 1 orphan receipt, 1 unmatched workshop tuple) were reported and accepted for manual follow-up.

### Environment variables

| Variable                                    | Use                                                                                                                                                               |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CURRENT_SITE_URL`                          | Better Auth base URL                                                                                                                                              |
| `BETTER_AUTH_SECRET`                        | Better Auth secret (same value across prod/preview)                                                                                                               |
| `VITE_ENV`                                  | `preview`/`development` enables email+password auth; production uses Google OAuth                                                                                 |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Google OAuth provider (production)                                                                                                                                |
| `OPENAI_API_KEY`                            | File/chat/catalog/booking moderation; absence leaves files `skipped` (ineligible) and text moderation tasks fail closed (targets stay hidden/pending or `failed`) |
| `ALLOW_UNMODERATED_FILES`                   | Only explicit bypass when exactly `true`; makes `skipped` files eligible (does not bypass text moderation)                                                        |
| `ALLOW_UNMODERATED_TEXT`                    | Explicit non-prod bypass for queued catalog/booking text moderation only                                                                                          |
| `RESEND_API_KEY` / `RESEND_TEST_MODE`       | Resend email delivery via the component (test mode supported)                                                                                                     |
| `RESEND_WEBHOOK_SECRET`                     | Svix secret verifying `POST /resend-webhook` delivery events (configure URL in Resend dashboard)                                                                  |
| `VITE_POSTHOG_TOKEN` / `VITE_POSTHOG_HOST`  | Frontend PostHog config (consumed by `src/`)                                                                                                                      |

## Files gateway flow

1. `generateUploadUrl` → client uploads bytes directly to Convex storage.
2. `trackUpload` validates the authoritative storage metadata (100 MB cap, allowlisted MIME), deduplicates by `storageId`, inserts `fileRecords` (`status: pending`, `moderationStatus: pending`), and schedules `moderateFileRecord` when `OPENAI_API_KEY` is configured (otherwise `moderationStatus: skipped`).
3. `moderateFileRecord` sniffs magic bytes (`shared/media.ts`), checks all moderation results with OpenAI `omni-moderation-latest` (images also get image URL; SVG gets a text sample; non-images judged by filename), retries transient failures with backoff, and applies `clean` or `flagged`. Flagged blobs are deleted unless another record claims the same blob.
4. Feature mutations claim files in-transaction through `filesGateway/claims.ts` (`claimGatewayFileIds` / `claimGatewayFiles`) — enforcing org match, uploader ownership (platform admin exception), eligibility, and same-entity idempotent retries. Read queries resolve DTO URLs through `resolveFileRef*` helpers; ineligible records return `url: null`, flagged records are omitted.
5. `purgeOrphanedFiles` (daily cron, 03:05 UTC) deletes `pending` uploads older than 24 hours and stale `flagged` rows older than 30 days.

## Auth, organizations, and authorization

- **Authentication**: Better Auth lives in `convex/betterAuth/` and is wired in `auth.ts` via `@convex-dev/better-auth`. Triggers (`onCreate`/`onUpdate`/`onDelete`) idempotently sync `userProfile` rows; `user.banned` / ban expiry mirror into `userProfile.accountStatus`, `banReason`, and `banExpiresAt`. Platform bans in `identity/profiles.ts` also mirror to Better Auth and revoke sessions. Preview/development (`VITE_ENV=preview|development`) enables email+password; production uses Google OAuth. The first auth user receives the `platform.admin` privilege (guarded so an existing platform admin is not re-armed).
- **Organizations**: all business data is org-scoped (`organizationId`). Org roles are `owner`, `admin`, `staff`, `member`; platform privileges are `platform.admin` (implies all privileges) and `org.create` (gates `createOrganization`). The legacy `admin/maker/client` role returned by `getMyProfile`/`getMyRole` is a derived UI compatibility view only.
- **Authz wrappers** (`lib/authz.ts`):
  - `authzQuery` / `authzMutation` load the actor from `ctx.auth.getUserIdentity()`, resolve `userProfile` by `userId` (= auth subject), reject suspended profiles, and resolve an organization membership. An optional `organizationId` argument overrides the default org. Without it, `resolveDefaultOrganizationMembership` picks the oldest active membership (by `_creationTime`, then `_id`) whose organization is active. Explicit orgs reject archived orgs, non-members, and suspended memberships.
  - `authzAction` resolves the same actor context through `getActorContextInternal` (actions have no `db`) and applies rate limits when configured.
  - `publicQuery` is the raw `query` wrapper for intentionally unauthenticated endpoints; public handlers return strict DTOs only.
  - Handlers make fine-grained decisions with `requirePolicy(ctx.actor, action, relationship)` from `shared/policy.ts` (`evaluatePolicy` is a total function over role × relationship × action). Domain handlers still check resource ownership/relationship directly.
  - `writeAudit` (`lib/audit.ts`) writes `auditEvents` rows on privileged mutations.
  - Suspension is checked inside wrappers before handlers; expired bans lift logically via `isSuspendedProfile` (`lib/profileHelpers.ts`).
- **Rate limits**: `ratelimit.ts` configures token buckets (chat sends, upload tracking, presence heartbeat, conversation/thread/member changes, registration transfer/check-in, feedback, announcements, payment intents, notification preference updates, webhook secret rotation, text preflight, service/generic bookings, booking detail updates). Lists live in `convex/ratelimit.ts`.

## Schema tables (`convex/schema.ts`)

The schema contains the rebuilt generic tables only. All tables are indexed for their querying call sites; explicit table ids (`db.get("table", id)`, `db.patch("table", id, …)`) are the house style.

| Group                        | Tables                                                                                                                                                            |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tenancy / identity           | `organizations`, `memberships`, `invitations`, `auditEvents`, `userProfile`                                                                                       |
| Events / scheduling          | `eventTypes`, `eventSeries`, `occurrences`, `registrations`, `eventFeedback`, `eventTypeResources`, `eventTypeMaterials`                                          |
| Catalog / inventory          | `catalogResources`, `catalogMaterials`, `stockMovements`, `priceBooks`, `priceItems`                                                                              |
| Files                        | `fileRecords`                                                                                                                                                     |
| Bookings / payments / outbox | `bookings`, `bookingLines`, `bookingMaterials`, `payments`, `paymentIntents`, `domainEvents`                                                                      |
| Comms                        | `commsConversations`, `commsMembers`, `commsThreads`, `commsMessages`, `commsReads`, `commsPresence`                                                              |
| Notifications                | `notificationTemplates`, `notificationSettings`, `notifications`, `notificationDeliveries`, `reminders`, `commsAnnouncements`, `notificationPreferences`          |
| Webhooks                     | `webhookEndpoints`, `webhookDeliveries`                                                                                                                           |
| Moderation                   | `moderationTasks` (leased queue + retention); optional moderation status/category/task fields on `eventTypes`, `catalogResources`, `catalogMaterials`, `bookings` |

Legacy tables (`services`, `resources`, `materials`, `resourceUsage`, `projects`, `workshopSessions`, `receipts`, `rooms`, `roomMembers`, `threads`, `threadReads`, `messages`, `files`, and the temporary migration map) were dropped in the Phase 7 cutover.

## Module map and endpoints

| Root module                  | Purpose                                                                                                        |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `schema.ts`                  | Rebuilt tables, indexes, search indexes                                                                        |
| `auth.ts` / `auth.config.ts` | Better Auth component client/triggers and `getCurrentUser` query                                               |
| `http.ts`                    | Better Auth HTTP routes + signed Resend delivery-event webhook                                                 |
| `crons.ts`                   | Scheduled workers (files purge, outbox, notifications, reminders, webhooks, text moderation + retention purge) |
| `convex.config.ts`           | Component registration (`betterAuth`, `rateLimiter`, `resend`)                                                 |
| `ratelimit.ts`               | Rate-limiter component config and named buckets                                                                |
| `constants.ts`               | Compatibility enums/labels/MIME allowlists for frontend and file gateway                                       |
| `betterAuth/`                | Better Auth component (`auth.ts`, `adapter.ts`, `schema.ts`, generated files)                                  |

All authenticated query/mutation exports below accept an optional `organizationId` argument through `authzQuery`/`authzMutation`; omitting it uses the default-org resolution above. `internal*` exports are server-only (crons, outbox, moderation, settlement, cleanup) and are not callable from the client.

### `identity/`

- `organizations.ts`: `createOrganization`, `listMyOrganizations`, `getOrganization`, `updateOrganization`, `archiveOrganization` (expires pending invitations).
- `memberships.ts`: `inviteMember` (email + role `admin|staff|member`, 7-day expiry, exact email match), `acceptInvitation`, `revokeInvitation`, `listMembers`, `listAssignableStaff`, `updateMemberRole`, `removeMember`, `suspendMember`, `unsuspendMember` (last-owner guards and email privacy).
- `profiles.ts`: auth trigger internals (`upsertProfileFromAuthUser`, `syncProfileFromAuthUpdate`, `suspendProfileOnAuthDelete`), platform ban/unban internals (`syncBanToBetterAuth`, `applyProfileBanState`, `setProfileBanState`, `syncAuthUserRole`, `syncAuthUserName`), profile endpoints `getMyProfile`, `getMyRole`, `updateMyProfile`, and platform-admin `requestBanUser` / `requestUnbanUser` (no self-ban; no banning the last effective platform admin). `getProfileByAuthSubjectInternal` is internal.

### `events/`

- `eventTypes.ts`: `createEventType`, `listEventTypes`, `getEventType`, `getEventTypeBySlug`, `updateEventType`, `archiveEventType` (cascades occurrence cancellation), `setEventTypeResources`, `setEventTypeMaterials`. Event types model FabLab services with data-driven form fields, recurrence rules, visibility `public|unlisted|private`, `registrationMode: open|approval`, availability, pricing via `priceBookId`, and imaged/sample `fileRecords`.
- `occurrences.ts`: `createOccurrence`, `updateOccurrence` (capacity floor checks, resource-capacity validation, reschedule cascade restrictions + `occurrence.rescheduled` event), `createEventSeries`, `materializeOccurrences` (zoned recurrence expansion, resource capacity via kernel quantity pools), `listUpcomingOccurrences`, `listOccurrencesBySeries`, `cancelOccurrence` (blocks paid/claimed or positively-paid occurrences; cancels registrations/bookings, cancels notifications, emits `occurrence.cancelled`), `completeOccurrence` (marks un-attended registrations `noShow`/cancelled). `cancelOccurrenceRecord` is shared with `archiveEventType`.
- `registrations.ts`: `registerForOccurrence`, `cancelRegistration`, `approveRegistration`, `rejectRegistration`, `transferRegistration`, `checkInByCode`, `confirmRegistration`, `checkInRegistration`, `markAttendedRegistration`, `markNoShowRegistration`, `listRegistrationsForOccurrence`, `getMyRegistrations`, `exportOccurrenceCsv`. Seat-holding statuses are `registered`, `confirmed`, `checkedIn`, `attended`; waitlist promotion is FIFO via `recountAndPromote`; seat count and `registeredCount` cache update in the same mutation. Helpers `createRegistrationRecord`, `cancelRegistrationRecord`, `approvePendingRegistrationRecord`, `countSeatHolding` are reused by bookings.
- `feedback.ts`: `submitFeedback`, `listFeedback`, `getMyFeedback` (post-occurrence gated, one per participant/occurrence).
- `workshopEvents.ts`: `listWorkshopEvents` (staff/member schedule view with attendee DTOs, privacy-scoped emails, resource/material data, chat locators).

### `catalog/`

- `resources.ts`: `createResource`, `updateResource`, `setResourceImages`, `deleteResource`, `listResources`, `getResource` (quantity pools, status `available|unavailable|maintenance`, gateway-resolved images).
- `materials.ts`: `createMaterial`, `updateMaterial`, `adjustStock`, `deleteMaterial`, `listMaterials`, `getMaterial`, `listStockMovements`; internal `reconcileMaterialStock`. Stock is an append-only `stockMovements` ledger; `currentStockMilli` is a cache; status is derived; `applyStockDelta` enforces non-negative stock and replay-safe `referenceId`s. Staff see cost/threshold/stock fields; members get a reduced DTO.
- `priceBooks.ts`: `createPriceBook`, `archivePriceBook`, `addPriceItem`, `updatePriceItem`, `deletePriceItem`, `listPriceBooks`, `quote`. Prices are integer centavos; `toKernelBook` feeds `shared/pricingEngine.ts` (`flat` vs `time` items with variants).

### `bookings/`

- `bookings.ts`: `createBooking` (generic `event|service_job|resource_booking`, frozen line quotes, optional occurrence registration, client-request idempotency), `createBookingFromService` (FabLab-compatible service flow, rate-limited, file/type/availability checks, attachments claimed through gateway), `getBooking`, `listBookings` (role-scoped), `assignStaff`, `updateBookingStatus`, `updateBookingDetails`, `transitionBookingStatus`. Helpers: `loadBooking`, `emitDomainEvent`/outbox integration.
- `queries.ts`: `getBookingDetails` (staff/participant detail DTO with compatibility aliases, payments, files, service category, chat locators), `listAssignedBookingIds`, `getBookingConversation`.
- `lines.ts`: staff-only `addBookingLine`, `updateBookingLine`, `updateBookingLinePricing`, `deleteBookingLine`; keeps invoice = sum of frozen lines, validates resource capacity/availability, and applies material stock deltas in the same transaction where applicable. Terminal/stock-consumed bookings cannot be edited.
- `payments.ts`: `recordPayment` (staff/trusted records verified `recorded`; participant records `unverified`), `confirmPayment`, `markBookingPaid` (legacy-compatible receipt/payment path), `amendPaymentMetadata`, `refundPayment`, `listPayments`; `recordPaymentRecord` enforces payment/refund caps and replay/idempotency safely. Payments are integer centavos; refunds are `kind: refund` rows; `totalPaidCents` is recomputed from recorded rows; full payment can trigger the system `paid` transition.
- `paymentIntents.ts`: `createPaymentIntent` (15-minute reservation of remaining balance; providers `manual|stub`), `cancelPaymentIntent`; internals `settlePaymentIntent` / `failPaymentIntent`. Settlement reuses `recordPaymentRecord`.
- `lifecycle.ts`: declarative per-kind workflows (`SERVICE_JOB_WORKFLOW`, `EVENT_WORKFLOW`, `RESOURCE_BOOKING_WORKFLOW`) and the single `transitionBooking` engine. It enforces actor/guard rules, rejects self-approval, allocates service-job material stock at `pending→approved` and releases on cancel/reject, consumes stock on `completed` (`stockConsumed`), syncs occurrence seat/registration state, schedules 24h conversation archival on terminal `cancelled|rejected|claimed`, and emits `booking.statusChanged`/`booking.cancelled` events.
- `outbox.ts` + `events.ts`: `emitDomainEvent` writes `domainEvents` rows transactionally; `processDomainEvents` internal action (cron, 30s) claims due events, applies handlers one event per mutation, retries with exponential backoff, dead-letters after 5 attempts with audit. Handlers create/ensure booking conversations and system messages, enqueue email notifications, schedule/cancel reminders, cascade occurrence rescheduling/cancellation, and enqueue deduped outbound webhook deliveries. `listDomainEvents` is staff-tier.
- `availability.ts`: public `getBookedTimeSlots` (opaque slots only; no customer/booking data).
- `paymentDto.ts`, `servicePricing.ts`: shared DTO/price-book resolution helpers; `convex/calendar/booking.ts` provides `getCalendarFrame` and `getCalendarBookings` for services/resources tabs with role-scoped privacy and bounded ranges.

### `comms/`

- `chat.ts`: org-scoped `createConversation`, `addConversationMember`, `removeConversationMember`, `listConversationMembers`, `listAddableMembers`, `updateConversationTitle`, `listConversations`, `createThread`, `listThreads`, `listMessages`, `getMessagesPaginated`, `sendMessage` (optional `clientRequestId` idempotency + gateway-claimed attachments), `markThreadRead`, `getThreadStatus`. Every path awaits org/conversation membership gates; private conversations are member-only for non-staff; DTOs hide emails from non-staff. Internal helpers `requireConversationForActor`, `isActiveOrgMemberProfile`, `ensureEntityConversation`, `postSystemMessage`, `getMessageInternal`, `applyMessageModeration`, `moderateMessage` (OpenAI text moderation for messages), `archiveConversationForBooking`; `deleteMemberTraces` removes read/presence rows when a member is removed.
- `presence.ts`: `heartbeat` and `listPresence`; identity is always the authenticated profile id, keys carry TTL (5–600s), both require the same conversation gate, and presence rows expire/PII is filtered to active org members.

### `notify/`

- `queue.ts`: `enqueueNotification` (idempotent per org key, strict template rendering, quiet-hours deferral via zoned kernel), `cancelNotificationsForAggregate`, internal `enqueueNotificationInternal` and `deliverDueNotifications`, authz `listNotifications`, `listMyNotifications`, `listNotificationDeliveries` (includes `providerStatus`/`providerStatusUpdatedAt`). Delivery skips/cancels suspended or non-member recipients, honours opt-out preferences, sends real email through `@convex-dev/resend` (`resend.ts`, `RESEND_TEST_MODE` supported; in-app provider `inApp`), records `notificationDeliveries` attempts/provider ids, retries up to 5 attempts with backoff, and dead-letters. `resend.ts` wires `onEmailEvent` to `emailEvents.ts`; `emailEvents.ts` applies monotonic provider statuses (sent/delivery_delayed < delivered < complained < bounced/failed), ignores opened/clicked and out-of-order/duplicate events, marks bounced/failed deliveries failed with truncated errors, and audits applied terminal events without PII. `http.ts` serves `POST /resend-webhook` using a fresh client with the current `RESEND_WEBHOOK_SECRET` per request.
- `templates.ts` / `templateData.ts`: data-driven templates with built-in defaults (`booking.created`, `booking.statusChanged`, `booking.cancelled`, `booking.rescheduled`, `occurrence.rescheduled`, `occurrence.cancelled`, `payment.recorded`, `payment.submitted`, `payment.refunded`, `reminder.upcoming`, `announcement.generic`), strict placeholder validation, HTML escaping, header/recipient sanitization. `resolveTemplate`, `upsertNotificationTemplate`, `archiveNotificationTemplate`, `listNotificationTemplates`.
- `settings.ts`: `getNotificationSettings`, `upsertNotificationSettings` (quiet hours, reminder offsets; defaults in code).
- `reminders.ts`: `scheduleReminders`, `cancelRemindersForAggregate`, internal `dispatchDueReminders`, authz `listReminders`. Reminder dispatch rechecks recipient membership/suspension/opt-out/quiet-hours and enqueues `reminder.upcoming` with idempotent keys; delayed reminders past their reference time cancel instead of firing.
- `announcements.ts`: `sendAnnouncement` (staff-tier, bounded 500-recipient fanout to seat-holding active members who did not opt out, per-announcement idempotency keys, `commsAnnouncements` row).
- `preferences.ts`: `getMyNotificationPreferences`, `setMyNotificationPreferences` (all-opt-in defaults; enforced in queue/reminders).

### `publishing/`, `reporting/`, `webhooks/`, `content/`, `filesGateway/`

- `publishing/discovery.ts`: unauthenticated `publicQuery` DTOs — `getPublicOrganization`, `listPublicEventTypes` (bounded scan, category/tag/search filters), `getPublicEventType` (public or unlisted slug), `listPublicOccurrences`, `getPublicEventIcal` (RFC 5545 feed, 90-day horizon). Never exposes emails, memberships, payments, private types, or internal costs.
- `reporting/exports.ts`: staff-only `getOrgAnalyticsSummary` (bounded, reports `truncated` at caps), `exportBookingsCsv`, `exportPaymentsCsv` (RFC 4180, formula-injection-safe via `shared/csv.ts`).
- `webhooks/endpoints.ts`: owner/admin (`webhooks.manage`) `createWebhookEndpoint` (https-only SSRF-hardened URL validation, 32+ char secret returned once), `listWebhookEndpoints`, `updateWebhookEndpoint`, `rotateWebhookSecret`, `deleteWebhookEndpoint` (cascade cleanup scheduled), `listWebhookDeliveries`. `delivery.ts`: internal `claimDueWebhookDeliveries` (lease/fair quotas), `recordWebhookDeliveryResult` (attempt/backoff/dead-letter), `dispatchDueWebhookDeliveries` action (signed HTTP POST with body envelope, event/delivery/signature headers, timestamp, 10s timeout, redirects blocked). Delivery dead-letters after 5 failed attempts.
- `content/moderation.ts` + `content/moderationQueue.ts`: `validateTextContent` is an authenticated, org-scoped, rate-limited preflight action using all-results OpenAI aggregation; when `OPENAI_API_KEY` is missing or the provider fails it fails closed with a clear error unless `ALLOW_UNMODERATED_TEXT=true`. Catalog/booking/eventType/resource/material text writes enqueue `moderationTasks` with field-length bounds (no silent truncation), lease-based atomic claiming, immediate scheduling + cron retry/backoff, bounded supersede, terminal text clearing, retention purge, terminal failure status + audit, and staff `retryTargetModeration`. Public discovery/availability hide `pending`/`flagged`/`failed` content; non-staff read paths filter hidden content and strip moderation metadata; booking/registration writes reject non-visible event types. `ALLOW_UNMODERATED_TEXT=true` bypasses only text moderation; `ALLOW_UNMODERATED_FILES=true` bypasses only skipped file eligibility.
- `filesGateway/files.ts`: `generateUploadUrl`, `trackUpload` (server storage metadata authoritative, 100MB/type limits, one record per blob, idempotent retry), `getFileUrl` (owner/staff/platform-admin + eligibility checks), `getFileStatuses`; internal `claimFilesInternal`, `getRecordInternal`, `applyModerationInternal`, `setFileModeration`, `moderateFileRecord` action (magic-byte MIME sniff via `shared/media.ts`, OpenAI `omni-moderation-latest` all-results, retries, fail-closed pending on errors; skipped when `OPENAI_API_KEY` absent), `purgeOrphanedFiles` (24h grace for pending uploads, 30d stale flagged sweep). `claims.ts`: transactional `claimGatewayFileIds` / `resolveFileRef` / `resolveFileRefForStorageId` / `resolveFileRefsForStorageIds`; claims enforce org match, uploader ownership (unless platform admin), moderation-clean eligibility, and same-entity idempotency. `moderationPolicy.ts`: `isFileEligible`, `moderationBypassEnabled`.
- **Moderation posture**: pending/flagged files are never eligible; `clean` files are eligible; `skipped` (no OpenAI key) files remain ineligible unless `ALLOW_UNMODERATED_FILES=true` is explicitly set on the deployment. Flagged blobs are deleted unless another record claims the same blob. `getFileUrl` and resolution helpers never leak flagged records; missing/ineligible refs resolve with `url: null`. Cross-entity DTOs expose `fileId` + gateway-resolved URLs only (never raw `_storage` IDs); `trackUpload`/`getFileStatuses` return `fileId` only, and `getMyProfile` strips raw `profilePic`. Text moderation fails closed when `OPENAI_API_KEY` is absent/failing unless `ALLOW_UNMODERATED_TEXT=true`; pending/flagged/failed catalog/booking text is hidden from public and non-staff views and blocked for new bookings/registrations.

## Domain events handled by the outbox

`domainEvents` carries `organizationId`, `aggregateType`, `aggregateId`, `eventType`, `payload`, optional immutable `snapshot`, `consumedAt` (0 = pending or dead-letter time), `attempts`, `nextAttemptAt`, and `lastError`. Handlers in `bookings/outbox.ts` currently cover:

- `booking.created` → ensure linked conversation + system message, enqueue `booking.created` email, schedule reminders from occurrence/earliest line start.
- `booking.statusChanged` → system message, status email, reminder schedule/cancel/restore, schedule conversation archival for terminal `cancelled|rejected|claimed`.
- `booking.cancelled` → cancel reminders + notifications, system message, email.
- `booking.updated` → system message.
- `payment.recorded` (including unverified submissions via snapshot) → `payment.submitted` or `payment.recorded` notification + system message.
- `payment.refunded` → refund notification + system message.
- `occurrence.rescheduled` → update linked booking line windows (flat lines only; rescheduling is blocked in-mutation when linked time-priced lines would lose frozen quotes), notify/remind linked participants and other seat-holders.
- `occurrence.cancelled` → cancel linked active bookings, notify affected participants/registrations, cancel occurrence notifications.

Every event also fans out to active matching `webhookEndpoints` as deduped `webhookDeliveries` (internal routing hints such as `notifyProfileIds` are stripped from webhook payloads).

## Invariants and conventions

1. **Generic-first kernel**: reusable rules live in `shared/`; FabLab-specific names/presets live only in `shared/presets/fablab/`. `convex/` must not import `src/` or React.
2. **Explicit table ids** everywhere (`db.get("table", id)`, `db.patch(...)`, `db.delete(...)`), and no `db.query` without an index where one is provisioned; generated `_generated/` files are never edited (`bunx convex dev --once` regenerates them).
3. **Authz first**: every rebuilt endpoint goes through `authzQuery`/`authzMutation`/`authzAction` (or `publicQuery` for strict public DTOs) and enforces org isolation + resource relationship. Wrappers enforce suspension and org membership before handlers.
4. **Money and quantities**: all money is integer minor units — centavos for PHP (`*Cents` fields, `assertCents`); material quantities are integer milli-units (`*Milli`, `quantityMilli`, `currentStockMilli`). No float money.
5. **Single lifecycle engine**: all booking status changes go through `bookings/lifecycle.ts`; side effects (stock, seats, notifications, system messages, reminders, webhooks, archival) derive from `domainEvents` outbox handlers, never fire-and-forget writes. Outbox consumers validate persisted aggregate ownership and payload consistency.
6. **Transactional capacity/counters**: seats, stock ledger writes, occurrence seats, booking invoice lines, and payment caps are checked and written in the same mutation (OCC-safe).
7. **Files gateway only**: upload tracking, moderation, claims, and URL resolution go through `filesGateway/`; no direct storage URLs on user uploads in feature modules.
8. **Events are data**: templates, workflows, price books, form fields, recurrence, quiet hours, and policy rules are stored/parameterized data where practical.
9. **Audit and rate limits**: privileged mutations write `auditEvents`; sensitive endpoints use `ratelimit.ts` buckets after authn.
10. **Crons** must not run at minute 0 (the gateway purge runs daily at 03:05 UTC; workers use interval schedules).
11. **No legacy modules/tables**: legacy `services/`, `projects/`, `chat/`, `files.ts`, `emails/`, etc. are gone; do not reintroduce legacy paths. `constants.ts` remains only for compatibility constants.

## Crons (`convex/crons.ts`)

- Daily 03:05 UTC: `filesGateway.files.purgeOrphanedFiles` (pending uploads older than 24h, flagged rows older than 30d).
- Daily 04:15 UTC: `content.moderationQueue.purgeModerationTasks` (terminal moderation tasks older than 30 days, batches of 200).
- Every 30s: `bookings.outbox.processDomainEvents`.
- Every minute: `notify.queue.deliverDueNotifications`, `notify.reminders.dispatchDueReminders`, `webhooks.delivery.dispatchDueWebhookDeliveries`, `content.moderationQueue.processDueModerationTasks`.

## Testing, verification, and gates

- **Unit/kernel tests** (`shared/*.test.ts`): pure functions, exhaustive finite checks (workflow/policy matrices), fast-check properties; run with `bun run verify:kernel`.
- **Integration tests** (`test/*.test.ts`, `convex-test`): Phase 1–7 authz/integration coverage, plus domain/kernel suites; run with `bun run test:once` (watch: `bun run test`). Tests use relative dates (`test/helper.ts`), flush scheduled functions, and exercise full auth/failure matrix cases.
- **Formal verification**: `bun run verify:z3` (Z3 spec proofs T1–T5 in `verification/z3-proofs.mjs`), `bun run verify:lemma` (LemmaScript→Dafny proof in `shared/verified/basisPoints.ts` + `.dfy` artifacts), `bun run verify:quint` (Quint/TLC model checking for `spec/phase1-protocol.qnt` … `spec/phase7-protocol.qnt`). CI workflow `.github/workflows/verify.yml` installs Dafny and runs the verify commands.
- **Repo gates**: `bun run check` (Biome + ESLint), `bun run test:once`, `bun run verify:kernel`, `bun run verify:z3`, `bun run verify:lemma` (where Dafny is installed), `bun run verify:quint`, `bun run build`, and `bunx convex dev --once` / `bun run ci:checks`. See [`docs/rules.md`](../docs/rules.md) for the canonical rulebook and [`docs/formal-verification.md`](../docs/formal-verification.md) for verification methodology.
- **Sync/generation**: `bun run convex` (`bunx convex dev --once`) pushes schema/functions and regenerates `convex/_generated/` and `convex/betterAuth/_generated/`; never hand-edit generated files. `bun run dev:convex` runs Convex dev concurrently with Vite (`vite dev` on port 3000).
