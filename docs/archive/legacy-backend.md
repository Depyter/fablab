# FabLab Convex Backend — Comprehensive Layout (Legacy Archive)

> **Historical archive — pre-rebuild legacy backend.** This document was written on 2026-12-20 against the pre-rebuild `convex/` layout on `rewrite/move-to-tanstack-start` and is retained for historical reference only. The rebuild on `rebuild/backend-v2` completed Phases 1–7 and cut over the frontend; the legacy modules, legacy tables, and temporary migration tooling described below have been removed. See [`convex/README.md`](../../convex/README.md) for the current backend guide and [`docs/system-diagram.md`](../system-diagram.md) for the current architecture. References below to "current", "today", specific file paths, or issue severity describe the retired backend, not the live tree.

> **Branch:** `rewrite/move-to-tanstack-start` (2 local commits ahead of origin at time of writing)
> **Date:** 2026-12-20
> **Scope:** `convex/` backend, mapped by 7 parallel sub-agent investigations (one per system), then consolidated.
> **Note:** the old `convex/README.md` predated this document and was stale (see §10, P2-13). This file documents the pre-rebuild layout (since replaced by the rebuilt backend guide).
> **Visual companion:** [`docs/system-diagram.md`](../system-diagram.md) — as-is + target (rebuild) diagrams, target data model, and phased rebuild plan.

---

## 1. Architecture at a glance

```
Frontend (TanStack Start, src/)
   │  authClient ──► /api/auth/* ──► Convex http.ts ──► Better Auth component
   │  ConvexReactClient (JWT minted by Better Auth convex plugin)
   ▼
convex/  ── custom wrappers: authQuery / authMutation (helper.ts)
   ├── projects/          ← central nexus: bookings, pricing, lifecycle
   │     ├── workshopSessions/, calendar/   (reads/writes projects+usages)
   │     ├── services/, resource/, materials/ (catalog, pricing source)
   │     ├── chat/        (project threads + system messages)
   │     └── emails/      (owner notified on almost every project mutation)
   ├── files.ts + moderation.ts   (upload ledger, OpenAI moderation)
   ├── users.ts + betterAuth/     (identity, roles, bans)
   └── reports/           (staff analytics, read-only)
Components: betterAuth · presence · rateLimiter · resend   (convex.config.ts)
Cron (1): hourly orphaned-file purge
HTTP (1): Better Auth routes only (/api/auth/*)
```

Key structural fact: the backend **imports frontend lib code** — `src/lib/lab-time.ts` (Asia/Manila), `src/lib/project-pricing.ts`, `src/lib/project-workflow.ts` are the pricing/status-machine source of truth for both sides.

**14 tables** (`convex/schema.ts`): `files`, `services`, `resources`, `materials`, `resourceUsage`, `projects`, `workshopSessions`, `receipts`, `rooms`, `roomMembers`, `threads`, `threadReads`, `messages`, `userProfile`. Relations are by-convention `Id<>` only — no FKs, no uniqueness constraints; several indexes exist but are never queried (`resources.by_category`, `materials.by_category/by_status`, `workshopSessions.by_status`, `projects.by_userProfile`).

## 2. Foundation

| Piece              | What it is                                                                                                                                                                                                                 |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `helper.ts`        | `authQuery`/`authMutation` (auth + `userProfile` load by JWT subject + optional role tier + optional rate limit), `checkAuthority`, `claimFiles`/`deleteFiles`, `slugify`, `publicQuery/Mutation` (no auth)                |
| `constants.ts`     | Enum consts (`ProjectStatus`, `UserRole`, `FileStatus`, …), MIME allowlists (25 types, hand-duplicated in two lists), 100 MB cap. Many exports are schema-only or frontend-only; raw literals are duplicated in validators |
| `convex.config.ts` | 4 components: local `betterAuth`, `@convex-dev/presence`, `rateLimiter`, `resend`                                                                                                                                          |
| `crons.ts`         | One hourly job → `internal.services.mutate.cleanOrphanedFiles` (deletes **all** `orphaned` files + blobs, no age cutoff)                                                                                                   |
| `http.ts`          | Only `authComponent.registerRoutes()` — no webhooks (incl. no Resend delivery webhook)                                                                                                                                     |
| `ratelimit.ts`     | 3 buckets only: `sendMessage` 30/min, `uploadFiles` 30/min, `createProject` 5/min — applied _before_ role checks                                                                                                           |

Roles everywhere: `admin > maker > client`. Banned state lives **only** in the Better Auth component and is **never checked** by `authQuery/authMutation`.

## 3. Auth + Users (`auth.ts`, `betterAuth/*`, `users.ts`)

- **Stack:** Better Auth as a local Convex component; app wiring in `auth.ts` (`createClient` + `onCreate` trigger), component instance in `betterAuth/auth.ts` exists only for CLI schema generation. Adapter (`betterAuth/adapter.ts`) bridges Better Auth ↔ component CRUD.
- **Split identity (two sources of truth):** component `user` table (name/email/role/banned/…) vs app `userProfile` (`userId` = component `_id` string = JWT subject, duplicated name/email, `role`, `profilePic`). App role is authoritative; component role is only read by the signup trigger.
- **Environment flip:** `VITE_ENV=preview|development` → email+password, no verification, auto-sign-in; otherwise Google OAuth only. First-ever user is promoted to admin via a `databaseHooks` count check; the trigger then seeds the matching profile. Only `onCreate` is synced — no `onUpdate`/`onDelete`, so renames/deletions never reach `userProfile`, and there is **no production path to create a maker** (`createMaker` is internal, test-only; makers arise via admin `updateUserRole`).
- **`users.ts` API:** `getUserProfile`, `updateProfile`, `getRole`, `getMakers` (live, frontend-wired); `listUserProfiles`, `updateUserRole`, `banUser`, `unbanUser` (admin-only, **zero frontend callers** — backend-only today, no self-ban/self-demote guards, `banExpiresIn: 0` = permanent).

## 4. Catalog (`resource/`, `materials/`, `services/`, `files.ts`)

| Area      | Reads                                                                              | Writes (all `admin/maker`)                                                                              | Notes                                                                                                                                                                                                                                                  |
| --------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Resources | `getResources` (staff, full collect, no filters)                                   | `add/update/deleteResource`, `addImage/deleteImageFromResource`                                         | `updateResource` forces `name+type`, category immutable; delete blocked by **any historical usage**                                                                                                                                                    |
| Materials | `getMaterials` (staff only)                                                        | `add/update/deleteMaterial`                                                                             | Stock/status stored verbatim — real derived-status + deduction logic lives in `projects/helper.ts`; **delete has no reference guard** (dangling IDs in services/sessions)                                                                              |
| Services  | `getServices`, `getService`, `getBookedTimeSlots` — all **public/unauthenticated** | `add/update/deleteService`, granular image/sample mutations (no callers), internal `cleanOrphanedFiles` | Discriminated pricing: WORKSHOP flat `amount` vs FABRICATION `setupFee + timeRate×duration`, variants for both; slug uniqueness app-checked. ⚠️ Public `getService` leaks internal `costPerUnit` + `currentStock`; `Unavailable` services still listed |
| Files     | `getUrl` (owner + flagged-gated), `getFileStatus(es)` (no owner check)             | `generateUploadUrl` (unmetered), `trackUpload` (rate-limited)                                           | Ledger lifecycle `orphaned → claimed/flagged`; client-supplied MIME preferred over storage metadata                                                                                                                                                    |

Critical cross-cutting flaw here: **resource `status` (Available/Unavailable/Under Maintenance) is never enforced at booking** — only service availability and service↔resource membership are checked. Also, several `claimFiles`/`deleteFiles` calls are **not awaited** (resources, services), so failures are swallowed and files stay `orphaned` → hourly purge deletes them.

## 5. Projects (`projects/query|mutate|helper.ts`) — the core system

**Lifecycle** (`src/lib/project-workflow.ts`, enforced in `applyStatusChange`): WORKSHOP `pending→approved→paid→completed`; FABRICATION `pending→approved→completed→paid→claimed` (`approvalRequiresMaker: true`). Entering `cancelled|rejected|claimed` schedules thread archival in 24h.

**Queries:** `getProjects` (3-behavior monster: search-text / date-range / sorted paths with 3 different pagination regimes, fake price/name sorting, unvalidated filter strings), `getProject` (any maker sees any project; rich enrichment), `getAssignedProjectIds`, `getWorkshopEvents` (client vs staff branches with asymmetric caps/shapes; re-implements session grouping inline).

**Mutations:** `createProject` (rate-limited; service must be `Available`; bootstraps chat room+thread, usages, email), `updateProject` (staff status/maker changes), `create/update/deleteUsage`, `updateUsagePricing` (manual pricing + material stock moves), `updateProjectSchedule`, `markProjectPaid` (receipts; **bypasses** `applyStatusChange`), `cancelOwnProject`, `updateOwnProjectDetails` (client edit only while `pending`; skips file-type validation), internal `archiveProjectThread`.

**Side effects of almost every mutation:** invoice re-sync (`syncProjectTotalInvoice` re-derives usage pricing from _current_ service prices — manual overrides survive only their own sync), System chat message, owner email.

Notable rules/gaps: projects are **never hard-deleted** (only usages); workshop bookings with **no matching session are accepted and invisible** in workshop event lists; reschedules increment slots **without capacity re-checks**; headline `bookingStart/EndTime` and usage windows can diverge (`deleteUsage`, fabrication `updateProjectSchedule`); suspected invoice inflation from zero-cost workshop slot usages being re-derived at full session price; fabrication reactivation leaves invoice cleared; `projects.files` is typed `string[]` though it stores storage IDs; `pricing` (variant name) is an unvalidated string.

## 6. Workshop Sessions + Calendar

- **Sessions** (`workshopSessions/`): `create` (staff; no date↔startTime consistency check, no duplicate check), `listByService` (**public**, includes cancelled on request), `listUpcoming/listPast`, `get`. ⚠️ Plain `update` is dangerous: no `start<end` check, no booking sync, no notification, and setting `status:"cancelled"` bypasses the whole cancel cascade — and `update`/`cancel`/`remove`/`get`/`listPast` have **no frontend callers** (live path is `create` + `updateAndNotify`).
- **Booking identity is a tuple, not an ID:** projects join sessions by `(serviceId, bookingStartTime, labDay == session.date)` — there is **no `sessionId` on projects**. Capacity is a denormalized `usedUpSlots` counter moved by tuple-matched ±1 patches; drift is unrecoverable (no recount path). `updateAndNotify` syncs projects/usages + chat + email (but silent `allSettled` failures, and a timezone-broken date string); `cancel` runs `applyStatusChange("cancelled")` per attendee and **fails atomically if any attendee is paid/completed**.
- **Calendar** (`calendar/`): `getCalendarFrame` + `getCalendarBookings` (services vs resources tabs with **different overlap semantics and different privacy models** — resources tab masks non-owned clients as "Reserved Slot", services tab omits them entirely). Workshop availability placeholders include **cancelled/full sessions** and only future ones. No recurrence anywhere; weekly workshop = N rows.

## 7. Chat, Presence, Moderation, Reports

- **Chat** (`chat/`): `rooms → threads → messages` + `roomMembers` + `threadReads` (count-based unread cursors, no per-message receipts). Project creation auto-bootstraps a per-user room + project thread; status events post `sender:"System"` messages. No edit/delete/reactions. 🚨 **Critical auth bug:** `checkRoomMembership` is called **without `await`** in `getRoom`/`getRoomMessages` (rejection swallowed → gate inert), and most endpoints (`sendMessage`, `createThread`, `markThreadRead`, `getThreads`, `getRoomMembers`, `getAddableUsers`, `getThreadProjectStatus`) **never check membership at all** — any authenticated client can post to any thread and enumerate members' emails/userIds. Archival is display-only, not enforced in `sendMessage`.
- **Presence** (`presence.ts`): thin wrapper over `@convex-dev/presence`; all 3 endpoints **unauthenticated**, identity is whatever the caller asserts (frontend passes display _name_ as userId, threadId as room).
- **Moderation** (`moderation.ts`): OpenAI `omni-moderation-latest`, internal-only for files/messages + one **unauthenticated** public `validateTextContent` action (frontend-only enforcement for projects/materials/workshops; backend mutations never re-validate; `projects.moderationCategory/moderatedAt` are dead fields). 🚨 Only `results[0]` is inspected (multi-item payloads pass if the first item is clean), fail-open on any error/missing key, non-image attachments judged by filename only, flagged chat previews not sanitized, no strikes/bans linkage.
- **Reports** (`reports/query.ts`): **analytics, not safety reports** — 4 staff-only aggregations (metrics, revenue, downtime heuristic, daily activity) computed via full-table scans; **zero frontend callers** (tests only).

## 8. Emails (`emails/`)

Resend via `@convex-dev/resend` + React Email. Surface is minimal: one internal action `sendEmail`, one template `FabLabEmail` (7 status variants), one scheduling helper in `projects/helper.ts`. **12 trigger sites** (project create/status/usage/pricing/schedule/payment/cancel/self-edit + workshop reschedule/cancel fan-out) — always to the project owner only, always subject `Update on your project: {name}`. No other email types exist (no welcome/reminders/admin notifications; Better Auth verification disabled). Issues: `dashboardUrl` prop is populated but **never rendered** (styled CTA styles unused; no link in the email), placeholder defaults substitute fake data ("Laser Cutter (CO₂ 60W)", "May 2, 2026") when fields are missing, generic copy for `completed/rejected/cancelled`, email-per-edit spam (no coalescing), no plain-text part, no webhook/`onEmailEvent` (bounces invisible), `RESEND_API_KEY` required in prod but absent from `.env.example`, hardcoded From/subject/domain. Component-level retries (5×, 30s backoff) cover delivery only — render failures lose the email silently. No email crons.

## 9. Cross-system flows

- **Book a fabrication:** `createProject` → resolve service/pricing → overlap+`availableDays` check → insert project+usage → claim files → bootstrap chat → email owner. Staff then drive uses/pricing (stock moves in `updateUsagePricing`) → `markProjectPaid` → `claimed` → thread archives in 24h.
- **Book a workshop:** session lookup by tuple → capacity check (only if session exists) → main usage + per-resource zero-cost usages → `usedUpSlots++`. Session reschedule/cancel fans out to matched projects + chat + email; cancellation cascades through `applyStatusChange` (slot release, stock restore, usage deletion, invoice clear, archive scheduling).
- **Upload:** `generateUploadUrl` → direct storage POST → `trackUpload` (orphaned + async moderation) → frontend polls `getFileStatuses` → later mutation claims it. Unclaimed within the hour → cron deletes it.

## 10. Prioritized issue register (consolidated)

**P0 — security / data-loss**

1. Chat: un-awaited `checkRoomMembership` + missing membership checks on most endpoints (any client reads/posts anywhere; `getRoomMembers`/`getAddableUsers` leak emails + auth subjects).
2. Moderation: `results[0]`-only inspection; fail-open; unauthenticated `validateTextContent` (quota-burn); frontend-only text validation.
3. Presence: fully unauthenticated; identity asserted by caller.
4. Bans not enforced by any `authQuery/authMutation` (valid JWT works until expiry); no `onUpdate` profile sync.
5. Orphan cron deletes files from in-progress forms (no grace period); un-awaited `claimFiles` in services/resources leaves files orphaned for the purge; `claimFiles` can resurrect `flagged` files and ignores ownership.
6. Un-gated storage URLs everywhere (`ctx.storage.getUrl` direct) bypass `files.getUrl` owner/flagged checks; public `getService` leaks `costPerUnit`/`currentStock`.

**P1 — integrity / business logic**

7. Workshop tuple-join fragility: plain `update` desyncs bookings forever; `create` never validates `date` vs `startTime`; date-only reschedule breaks matching; `usedUpSlots` drift unrecoverable; overbooking via reschedule paths; session `cancel` atomically fails with paid attendees; cancelled sessions render as calendar availability.
8. Resource `Unavailable/Under Maintenance` never enforced at booking; material `status↔stock` contradictions accepted at write; negative numbers accepted everywhere (incl. `updateUsagePricing` stock-increasing negatives); `deleteMaterial` unguarded.
9. Pricing fragility: manual overrides discarded by next invoice sync; service price edits reprice history; fabrication reactivation invoice bug; suspected workshop slot-usage double-count.
10. Schedule divergence: headline booking times vs usages (`deleteUsage`, fabrication reschedule, workshop main-only reschedule).
11. Auth: first-user-admin race fragility; no idempotent profile creation; no self-ban/last-admin guards; `VITE_ENV` drift flips prod auth surface; undocumented `RESEND_API_KEY`.

**P2 — debt / dead code**

12. Dead or unwired backend surface: reports queries (no UI), workshop `update/cancel/remove/get/listPast`, admin user functions, `Resource.getBookings`, service granular image mutations, `files.getFileStatus` (singular), `getCurrentUser`, `resource/helper.checkOverlap`, projects-helper event builders (~200 lines duplicated inline in `getWorkshopEvents`), calendar `AVAILABLE_WORKSHOP_ID_PREFIX`, email `dashboardUrl`/CTA styles, `rooms/threads.unreadCount`, `messages.search_content`, `projects.moderation*` fields.
13. `convex/README.md` is materially stale (omits workshopSessions/calendar/reports/moderation entirely, wrong schemas/indexes/ownership).
14. Misc: fake price/name sorting, 3 pagination regimes, stringly-typed fields (`materials.category/unit`, `projects.files`, `receipts.proof`), mixed enum casing, `(PST)` label for Manila time, `slugify` punctuation, email subject/copy/branding inconsistencies.
