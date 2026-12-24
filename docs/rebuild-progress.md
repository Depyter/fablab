# Rebuild Progress — Intermediary Working Log

Branch: `rebuild/backend-v2` (off `rewrite/move-to-tanstack-start`)
Maintained by the agent across sessions. Read `convex/README.md` (current
backend guide), `docs/system-diagram.md` (implemented architecture),
`docs/formal-verification.md` (verification rig), and the archived pre-rebuild
map at `docs/archive/legacy-backend.md` for the full picture.

## Status

- [x] **Phase 0 — FabLab kernel** — ported workflow/pricing/labTime to `shared/` (commit `932d959` includes 0.5)
- [x] **Phase 0.5 — Generalized Event Kernel** — generic engines in `shared/`; FabLab rules isolated to `shared/presets/fablab/` (swappable)
- [x] **Dependency upgrade** — latest compatible (commit `f3c63e5`); TS pinned to 6.x (typescript-eslint has no TS7 parser yet); Cloudflare config via `cloudflare.config.ts`
- [x] **Phase 1 — Tenancy, Identity, AuthZ** — orgs/memberships/invites/audit, privilege-gated org creation, org-scoped + global suspension, Better Auth trigger sync (create/update/delete), legacy global `role` dropped after live backfill. Verification closed: both sub-agent reviews (logic + security) completed and all findings fixed (adapter-based ban mirror + session revocation, privileges↔BA role sync, effective-owner guards, exact-email invites + email-verification check + revoke, archive cascades, audit gaps, validation), regression tests added, `spec/phase1-protocol.qnt` TLC exhaustive pass (237,378 distinct states, depth 17).
- [x] Phase 2 — Domain services (events/scheduling, catalog/inventory, files/moderation) — generic eventTypes/series/occurrences with zoned recurrence and resource-capacity checks, registrations with waitlist/check-in, catalog resources/materials (stock ledger)/price books quoted through the kernel, files gateway (magic-byte MIME sniffing, fail-closed all-results moderation, org-bound claims, grace purge). Two sub-agent reviews (logic + security); all P1/P2 findings fixed with regression tests. Formal: `spec/phase2-protocol.qnt` — TLC exhaustive pass (1,294,920 distinct states, depth 17), Apalache depth 6, 1000-trace simulation, mutant-kill check.
- [x] Phase 3 — Bookings core (projects/lines/payments/lifecycle/outbox) — generic bookings with frozen centavo line snapshots, occurrence seat sync (sessionId FK via registrations), stock allocation at approval with consumed-at-completion semantics, payments (unverified participant payments + staff confirmation, replay/remaining-balance caps, refund repair), declarative per-kind workflows with actor/guard rules, domain-event outbox. Two sub-agent reviews (logic + security); all High/Medium findings fixed with regression tests. Formal: `spec/phase3-bookings.qnt` — TLC exhaustive pass (4,282 states, depth 15), simulation pass; spec updated to final lifecycle semantics (stockConsumed history bit).
- [x] Phase 4 — Comms + Notify — generic org-scoped comms (conversations/members/threads/messages/read cursors, authenticated presence, system messages), notify (templates as data with strict validated rendering + HTML escaping, settings/quiet-hours, idempotent notification queue with retry/dead-letter, reminder scheduling/dispatch), real outbox consumers with atomic per-event processing, backoff + dead-lettering + trust checks, cron wiring for all workers. Two sub-agent reviews (logic + security); all High/Medium findings fixed (squatting blocked, member gate, read-cursor race, own-message unread, offboarding cancellation, poison-pill isolation, quiet-hours delivery recheck + DST fix, notification ordering index, deterministic reference time, template validation/escaping, rate limits/audit) with regression tests. Formal: `spec/phase4-protocol.qnt` — TLC exhaustive pass (64,998 distinct states, depth 22) + 1000-trace simulation + mutant kill.
- [x] Phase 5 — Publishing & discovery + registration ops — public org/event discovery with strict DTOs, visibility public/unlisted/private, category/tag/search (case-insensitive), RFC5545 iCal kernel + feed, approval-mode registrations (pendingApproval, approve/reject, shared approval helper wired into booking approval), transfers (privacy/state guards, code rotation, unified errors, rate limits), QR-ready check-in codes (length-prefixed derivation) + staff check-in-by-code + legacy code backfill, RFC4180 CSV export kernel with formula-injection mitigation, event feedback kernel + endpoints (post-occurrence gated). Two sub-agent reviews (logic + security); all findings fixed with regression tests. Formal: `spec/phase5-protocol.qnt` — TLC exhaustive pass (15,072 distinct states, depth 16) + 1000-trace simulation + mutant kills.
- [x] Phase 6 — Comms product + money/platform — announcements (bounded fanout, control-char validation, idempotent per recipient; `announcement.generic` template + `commsAnnouncements`), notification preferences/opt-out center enforced at queue delivery + reminder dispatch, org analytics summary + bookings/payments CSV exports (staff-only, bounded, formula-safe), webhooks (owner/admin `webhooks.manage` policy, https-only SSRF-blocked URLs, 32+ char secrets + rotation, signed body envelope + timestamp freshness verify kernel with RFC 4231 vectors, deduped outbox fan-out, leased claim-based delivery worker with fair quotas + backoff/dead-letter + 10s timeout/manual redirects, cron), provider payment intents (15-min expiry reservations, create/cancel/settle/fail sharing guarded `recordPaymentRecord`, auto-paid on approval). Two sub-agent reviews (logic + security); all findings fixed with regression tests. Formal: `spec/phase6-protocol.qnt` — TLC exhaustive pass (515,520 distinct states, depth 21) + 1000-trace simulation + mutant kills.
- [x] **Phase 7 — Legacy cutover & retirement** — completed in the final cutover commit:
  - **Decoupled + gap-filled rebuilt backend:** new modules now use `convex/lib/profileHelpers.ts`/`authz` only; gateway `fileRecords` claims/resolve; default-org resolution + `authzAction`; extended profile/role context + member-only auto-join + assignable-staff query; public catalog DTOs (pricing/kind/images/materials/resources/occurrences) + orgSlug default; eventType media/requirements/get-by-slug; occurrence single-create/update/cancel cascades + resource-line capacity + reschedule time-pricing guard + outbox `occurrence.rescheduled`/`occurrence.cancelled`/booking archival; public booked-slot availability; booking details/line CRUD/pricing/stock deltas/create-booking-from-service/status/details/payment partial+amend/proof uploads/cancelled-occurrence payment guard/intent expiry; chat nested linked conversations, paginated messages by immutable createdAt ordering, attachments + moderation, addable/search/title/thread-status, deadline-guarded archival/reactivation, presence DTO; calendar frame/bookings queries with privacy redaction; real Resend notification delivery with strict plain-text subjects + escaped HTML bodies + recipient validation; authenticated text-moderation action; analytics/CSV stay staff-only; immutable `domainEvents.snapshot` for payment verification race + trusted persisted payment values.
  - **Frontend migrated:** 41 `src/` files moved from legacy `api.*` to rebuilt endpoints; zero legacy API module references, zero legacy table ID types, `@convex-dev/presence/react` removed; `src/` typecheck clean.
  - **Dev data migrated and reconciled:** full legacy backup saved before writes; preflight → backfill → reconcile → second idempotent run (created nothing). **Money reconciles exactly at 3,897,000 cents** (legacy invoices = migrated bookings = booking lines, zero per-project deltas; zero payment deltas); stock/occurrence/chat/file counts reconcile cleanly. Ten pre-existing legacy dangling/unmatched references (references to deleted services, 2 threads whose projects were missing, 1 workshop project whose service/tuple was missing, 1 orphan receipt) were preserved/reported for manual follow-up rather than silently dropped. Temporary backfill/reconcile tooling and `phase7MigrationMap` were then deleted.
  - **Legacy retired:** 25 legacy convex module files, legacy cron (`cleanOrphanedFiles`), presence component, 10 obsolete legacy test files, and all 13 legacy tables (+ temp map) removed; dev verified at exactly the 39 rebuilt schema tables (748 docs / 104 storage files preserved; legacy tables physically cleared via filtered import after backup). `test/helper.ts` rewritten to seed profiles directly; rate-limit buckets renamed to generic names; unused `@convex-dev/presence`/`@react-email/*`/`react-email`/`wrangler` deps/config removed; Next plugin removed from `tsconfig`; lint config now error-clean with no legacy downgrades.
  - **Reviews + formal:** logic and security sub-agent reviews over the full 7.x backend gaps; all High/Medium findings fixed with regression tests (archiveEventType cascade parity, upload rate-limit placement, listBookings ordering, gateway material images/profile pics, moderation bypass explicit flag, catalog price/deletion integrity, registration org scoping/availability, notification escaping/double-escape/subject injection, migration stock rerun/reconcile/map collisions/owner/duplicate reads, cross-user idempotent image claims; createBooking idempotency/capacity/quantity pricing, createBookingFromService validations/overlap, service-job auto-paid on completion, assignment approval roles, flat-line/quantity/terminal-state line guards, partial markBookingPaid, intent expiry, outbox cancel notify + reschedule line filter + payment snapshot race, chat archive/reactivation, calendar privacy, windowed availability). Formal: `spec/phase7-protocol.qnt` (active model: current occurrence reschedule/cancel outbox; deleted legacy migration Part A is archived out of the active spec) — TLC exhaustive pass (25 distinct states, depth 7), wired into `verify:quint`. Accepted residuals documented below.
  - **Docs refreshed:** `convex/README.md` rewritten as current backend guide; root `README.md` updated; `convex/backend.md` archived to `docs/archive/legacy-backend.md`; `docs/system-diagram.md`, `docs/rules.md`, `docs/formal-verification.md`, `AGENTS.md` updated.

- [x] **Phase 7 residual hardening** — resolved remaining backend review caveats:
  - **Resend delivery events:** `POST /resend-webhook` with dynamic `RESEND_WEBHOOK_SECRET` verification (404 unconfigured / 413 oversized / generic 400), fresh Resend client per request, monotonic/deduped provider statuses (`sent`/`delivery_delayed` < `delivered` < `complained` < `bounced`/`failed`; opened/clicked ignored), `notificationDeliveries.providerStatus`/`providerStatusUpdatedAt` exposed in staff delivery DTO, terminal-event audits without PII, signed Svix webhook + `onEmailEvent` test.
  - **Raw storage IDs stripped:** cross-entity DTOs now expose only `fileId` + gateway-resolved URLs (no `storageId`/raw storage arrays on upload status, event types, catalog resources/materials, booking details/files/receipts, payments, chat); `getMyProfile` strips raw `profilePic`; frontend upload/status/receipt/project/workshop mappings adapted; recursive leak test added.
  - **Queued server-side text moderation:** `moderationTasks` + `content/moderationQueue.ts` for eventType/catalog resource/material/booking free text with strict stored-text bounds (no truncation bypass), lease-based claim (no duplicate execution), immediate schedule + 1m cron retry/backoff, bounded supersede, terminal text clearing, 30-day retention purge cron, terminal failed target status + audit + staff `retryTargetModeration`, separate `ALLOW_UNMODERATED_TEXT` fail-closed policy, org binding, rate limits on booking create/details update, changed-text-only enqueue; public discovery/availability hide pending/flagged/failed content, non-staff reads strip/filter moderation metadata, booking/registration writes reject non-visible event types, staff retain moderation metadata.
  - Two focused logic + security sub-agent reviews of these residual changes; all High/Medium/Low findings fixed with regression tests (suite total at this point: 58 files / 782 tests after subsystem regression expansion).

### Round-1 + Round-2 review hardening (`backend-review`, 2026-12-24)

- **Auth/identity:** removed the Better Auth admin plugin and first-user platform-admin auto-promotion; platform-admin bootstrap is now the explicit comma-separated `PLATFORM_ADMIN_EMAILS` allowlist (trimmed/lowercased, empty entries ignored, fail closed when unset/empty, audited `profile.bootstrapAdmin`, idempotent) and Better Auth roles never grant app privileges. Expired temp bans clean persisted state on unban; owner/member suspension rules, bounded case-insensitive invite lookup, audit-gap fixes, and removed-member comms cleanup hardened.
- **Money + bookings:** BigInt `mulDivRoundHalfUp` plus checked `safeAddMoney`/`safeMulMoney`/`assertSafeMoney` and exact time-rate rounding guards replace float-prone paths; payment-intent settlement validates/links the matching recorded payment and rejects conflicting rows, staff `voidPayment` voids unverified payments with totals recomputed, and line edits respect open intent reservations; lifecycle/completion guards and outbox processing hardened.
- **Events/catalog/calendar:** occurrence reschedule validates resource capacity for moved lines (own-line counted once), moves flat linked booking lines eagerly in the same transaction, and blocks time-priced quote loss; catalog price-book/resource/material guards, bounded discovery with explicit `truncated` flags and moderation-hidden filtering, bounded iCal/calendar ranges + privacy redaction, and staff-only analytics/CSV exports hardened.
- **Files/comms/webhooks/outbox:** gateway moderation fails closed on malformed provider results, MIME mismatch and oversize samples; failed uploads stay ineligible and retryable via `retryFileModeration`; purge sweeps stale failed rows. Chat moderation states `pending|clean|flagged|failed` hide non-clean content; file-claim release helpers run on replace/delete/update; webhook endpoint URL validation (https-only, private/local host + IPv4/IPv6 literal rejection), per-send revalidation, blocked redirects + 10s timeout, and pending/failed delivery cleanup on endpoint update hardened. Domain-event outbox enforces per-aggregate ordering (older unconsumed event defers newer), dead-letters after 5 attempts with `deadLetteredAt` + audit, and exposes staff requeue (`requeueDeadLetterEvent`).
- **New deployment env:** `PLATFORM_ADMIN_EMAILS` (explicit platform-admin bootstrap allowlist; fail closed when unset) and `ENABLE_DUMMY_SEEDER` (dev-only seeder gate requiring exactly `"true"` plus `VITE_ENV=development`, non-prod deployment, and an owner or platform-admin caller). Documented in `.env.example`, `convex/README.md`, and root README env notes.
- **Residual honest limits:** webhook URL validation is pure (no DNS pinning/IP check at connect time), so a hostname resolving to a private address remains reachable unless egress is network-restricted at the platform level; idempotency keys persisted before the length-prefixed key encoding change are not migrated; Dafny is absent locally here (`verify:lemma` recorded `blocked:no-dafny-on-path`; CI installs Dafny 4.11.0); public read endpoints (`publicQuery`: discovery/iCal/booked slots) are bounded-scan but not app-rate-limited; old legacy rows/tables remain removed with no migration code.

## Verification evidence (current)

- `bun run verify:kernel` — **23 test files / 324 tests** (fast-check properties + exhaustive finite checks, incl. 2040-combination policy matrix + `zonedDayBounds` DST tests + shared subsystem regression suites for money/media/platformConfig/forms/time/workflow/catalog/comms/webhook/utilities)
- `bun run verify:z3` — **5 spec proofs** (T1–T5; each antecedent satisfiability-checked; ~0.9s)
- `bun run verify:lemma` — LemmaScript→Dafny proof (`shared/verified/basisPoints.ts`); locally **blocked:no-dafny-on-path** (Dafny not installed locally; CI installs Dafny 4.11.0) — not re-verified locally
- `bun run test:once` — **58 files / 782 tests pass** (Phases 1–7 rebuilt integration/regression + Round-1/Round-2 review-hardening suites + per-subsystem regression suites in `test/subsystem-*.test.ts` / `shared/*Regression.test.ts` + conformance suite + pure frontend/shared tests; legacy characterization tests removed/rewritten) — recorded 2026-12-25 in `verification/results.json` (observed from the gates above; counts below are machine-compared against that file by `verify:conformance`; re-run `verify:conformance:heavy` to refresh all heavy fields together)
- `bun run verify:quint` — all **7** specs TLC exhaustive passes (local run 2026-12-24, `No violation found` each; recorded in `verification/results.json`): Phase 1 (237,378 states, depth 17), Phase 2 (1,294,920 states, depth 17), Phase 3 (4,282 states, depth 15), Phase 4 (64,998 distinct states, depth 22), Phase 5 (15,072 distinct states, depth 16), Phase 6 (515,520 distinct states, depth 21), Phase 7 (25 states, depth 7)
- `bun run verify:conformance` — standalone internal conformance tool (`@fablab/verify-conformance`, repo `Depyter/fablab-verify-conformance`, vendored tarball `vendor/fablab-verify-conformance-0.1.1.tgz`; config `verify-conformance.config.mjs`, shim `tools/verify-conformance.mjs`): static audit green (0 FAIL, 1 accepted WARN `coverage/internal-endpoints`), seeded Quint simulation, spec↔code drift checks; `verify:conformance:selftest` — **52/52 tool axioms hold** (`verification/tool-axioms.md`); packaging demo (tarball → fresh consumer project) green in the tool repo. Findings already landed: Z3 T5 maps to the inclusive carve-out in `quotePriceBook` (not `taxExclusiveCents`); T4 is now the real half-open overlap/witness theorem (the clean tree no longer emits the tautology WARN; A5 injects a tautological And-commutativity fixture to prove the detector still WARNs)
- `bun run test:coverage` — **96.97% statements / 92.95% branches / 99.53% functions / 98.14% lines** across `convex/` + `shared/` (convex 95.32/97.91/100/96.15, shared 98.26/97.09/99.60/99.10); subsystem-by-subsystem map and regression anchors in `docs/testing.md` (8 parallel test agents added `test/subsystem-*.test.ts` + `shared/*Regression.test.ts`; conformance tool repo adds 124 Bun unit tests + its packaging demo).
- `bunx tsc --noEmit` — **0 errors**; `bunx tsc --noEmit -p convex/tsconfig.json` — **0 errors**
- `bun run check` — **0 errors, 0 warnings** (Biome + ESLint; no legacy rule downgrades)
- `bun run build` — passes (Vite client + SSR; only chunk-size warning for 3D model viewer)
- `bun run verify:hygiene` — passes (proof-hygiene grep + LemmaScript-files.txt coverage)
- `bunx convex dev --once` — exit 0: `Convex functions ready! (13.55s)`; schema/functions synced to the dev deployment and generated files refreshed (no migration code remains)
- Runtime probe in real Convex isolate (2026-12-20): Intl/DST/TextDecoder/BigInt all present and correct; probe removed after use

## Cutover migration evidence (Phase 7)

- Backup of legacy + identity/org tables before writes: `/tmp/opencode/fablab-phase7-backup-20261221-042636` (local ephemeral backup); reports under `/tmp/opencode/phase7-{preflight,backfill,backfill-2,reconcile,reconcile-2}.json`.
- Preflight counts: 8 projects, 5 services, 2 resources, 2 materials, 10 resourceUsage lines, 1 workshopSession, 1 receipt, 1 room / 11 threads / 74 messages / 11 reads, 40 file rows, 3 profiles.
- First backfill migrated all mapped entities; reconcile money: legacy invoice total `3,897,000` = migrated bookings total `3,897,000` = booking lines total `3,897,000` cents, zero per-project deltas, zero payment delta. Stock opening movements and chat counts/timestamps/read cursors reconcile.
- Second `runBackfill` pass created no new rows (idempotent); reconcile result identical.
- Reconcile `ok:false` was solely 10 legacy dangling/unmatched references reported for manual follow-up: 7 references from legacy projects/resourceUsage to deleted services, 2 legacy threads referencing missing projects, 1 legacy workshop project tuple whose service was missing. Mapped rows are preserved; no data was discarded silently. Orphan legacy receipt has no project link and is preserved in the backup for manual handling.
- After cutover, temporary migration module/test/map table and legacy tables/modules were removed; dev still holds the 39 rebuilt tables with all migrated rows/storage intact.

## Resolved assumptions / decisions

1. **Single-org-first, multi-tenant-ready:** `organizations` + `memberships` from day one; org-scoped endpoints resolve the oldest active membership as default org when `organizationId` is omitted; explicit org id wins. New profiles auto-join only orgs with explicit `autoJoinRole: "member"` (member-only, never staff); otherwise invite-only.
2. **Org creation is privilege-gated:** requires `org.create` or `platform.admin` on profile (generic-first), creator becomes owner. Org roles `owner > admin > staff > member`; global legacy `role` was dropped after live backfill. Legacy-compatible UI role derived for compatibility (`platform.admin → admin`, `org.create → maker/staff`, org owner/admin → admin, staff → maker, member → client).
3. **Suspension blocks everything;** mirrored on profile + Better Auth ban/session revocation. Org owners/admins can suspend org members (`suspendMember`).
4. **Invitations:** email-only, 7-day expiry, roles admin/staff/member (owner granted in-app only), matching profile email required.
5. **Money/quantities:** prices frozen at booking time in integer centavos; materials in integer milli-units with append-only stock ledger.
6. **Payments:** manual/stub provider intents with 15-minute reservation expiry; unverified participant payments confirmed by staff; all booking-linked payment recording blocked on cancelled occurrences; refunds remain available.
7. **Workshop sessions require a session** in the generalized model; occurrences link registrations/bookings via FK.
8. **Files:** gateway `fileRecords` by `fileId` with magic-byte sniffing, fail-closed moderation, org-bound/uploader-checked claims; only explicit server env `ALLOW_UNMODERATED_FILES=true` enables skipped-moderation eligibility (never auto-derived from `VITE_ENV`). Cross-entity DTOs never expose raw `_storage` IDs (only `fileId` + gateway-resolved URLs).
9. **Notify email:** real Resend component delivery plus signed `POST /resend-webhook` delivery events (monotonic provider statuses on `notificationDeliveries`, terminal audits). Production must set `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET`, and configure the Resend dashboard webhook URL; `sent` still means accepted by the component, while delivery/bounce/complaint status comes from the webhook. No `ALLOW_UNMODERATED_*` flags in production.
10. **Text moderation:** catalog/booking/eventType/resource/material free text is queued server-side (`moderationTasks`) with bounded input, lease claims, retries/backoff, 30-day task retention, fail-closed behavior when `OPENAI_API_KEY` is missing/failing (unless explicit non-prod `ALLOW_UNMODERATED_TEXT=true`), public/non-staff visibility gating, staff moderation metadata + retry endpoint, and booking/registration blocks for non-visible event types.
11. **Remaining historical/data notes (not runtime code caveats):** (a) 10 pre-existing legacy dangling/unmatched references remain in dev history (preserved/reported; backup retained locally) for manual product cleanup; (b) the dev deployment's removed presence component may retain empty component-side metadata (0 rows; no code/config registers it — dashboard cleanup only); (c) calendar staff-tier resource-tab visibility includes all org bookings by design; (d) production legacy data has not been migrated (dev only; temporary migration tooling was removed after cutover).

## Remaining non-blocking follow-ups / open product questions

1. UI role naming: keep FabLab words (Maker/Client) via presets vs generic Staff/Member? (preset mapping exists; product decision pending)
2. Manual data cleanup for the 10 pre-existing legacy dangling references (deleted service refs / missing projects / orphan receipt) — engineering cutover intentionally preserved/reported rather than inventing records.
3. Six placeholder dashboard routes remain (`projects`, `inventory`, `reports`, `services/index|add|$slug.edit`) and `/dashboard/users` link has no route; these are product UI follow-ups, not legacy API dependencies.
4. Optional staff moderation UI for `retryTargetModeration` / failed moderation tasks (backend endpoint + audit exist; no dashboard screen yet).

## Admin + showcase web-standards redesign (`feat/admin-web-standards-redesign`, 2026-12-21)

Branch off `rebuild/backend-v2` (`9faefbc`). Every page redesigned to web
standards (WCAG-minded): semantic heading outline (one `h1`, `h2` card/section
titles, `h3` nested), skip link to a single `<main id="main-content">` on `/`
and every admin route, visible focus rings, opaque semantic color pairs with
≥4.5:1 text contrast (danger/teal/category tokens in `globals.css`), mobile
touch targets ≥44px (buttons, tabs, select items, dialog/sheet/alert-dialog
footers, calendar days 44×44, sidebar menu buttons), no text under 12px, no
horizontal overflow at 390×844, per-route `<title>`s, and accessible names on
all inputs (incl. `aria-labelledby` on the showcase radio group, verified via
`getByRole("radio", { name: "Standard" })`).

- **Scope:** admin shell + Today, Calendar, Bookings queue + detail (incl.
  payment dialogs and destructive AlertDialog styling), Catalogue (all 4
  tabs + dialogs), Files, Money, People, Settings (all 4 tabs; webhooks now
  permission-gated with a clean notice instead of a raw `Forbidden` error),
  and the public `/` component showcase (hydration fixed: nested `<main>`
  removed via `SidebarInset as="div"`, SSR-safe calendar date +
  deterministic `en-US` formatting, `useIsMobile` rewritten on
  `useSyncExternalStore`). Shared `PageHeader`/`EmptyState`/`ErrorState`
  primitives added; the 27 customized `src/components/ui/` primitives were
  adjusted in place (APIs preserved), never blindly overwritten.
- **Evidence (2026-12-21):** Playwright audit over 10 routes × 3 viewports
  (1440×900, 1024×768, 390×844): no console errors, no overflow, one `h1` +
  one `<main>` + skip link everywhere, no heading-level skips, no unnamed
  inputs, no <12px text; mobile dialog flows verified (new occurrence,
  record payment, mark paid, reject-confirm cancelled without mutating —
  booking remained Pending; all footer/close buttons 44px). Gates:
  `bun run check` — Biome + ESLint **0 errors / 0 warnings**;
  `bun run test:once` — **32 files / 289 tests pass**; `bun run build` —
  passes.
- **Harsh-review residuals (accepted, documented):** (1) showcase demo
  native checkbox (24px box in a 44px label row) and radios (20px box,
  44px pseudo-element hit area) rely on the wrapping label/row for the full
  target — bounding-box audits flag the controls themselves; (2) the Today
  sidebar-badge contrast flag is an audit false positive (dark text on the
  active item's cream pill, a sibling background ancestor-walking checkers
  cannot see — verified visually); (3) Money breakdown/status pills are
  non-interactive but pill-styled (affordance gripe, left as-is);
  (4) owner/admin-only flows (org save, invite submit, webhook/template
  CRUD) could not be exercised live — the demo login is staff, so those
  were verified as read-only renderings plus code review against the
  shared dialog primitives.

### Admin chat workspace (2026-12-22)

- Added `/admin/chat` (sidebar "Chat" entry + live unread badge from
  `listConversations`) as an edge-to-edge full-height workspace matching the
  Calendar shell bypass, with an sr-only `h1` and no page heading. Conversation
  list: search + All/Unread filters, collapsible conversations, real thread
  links with unread badges/archived labels, compact single-column
  new-conversation side sheet and new-thread dialog
  (`createConversation`, `createThread`). Thread pane: `getMessagesPaginated`
  history with load-older and stable scroll-to-latest, day dividers, grouped
  sender rows, system cards, flagged-message notice, image/video/file
  attachments; composer with `clientRequestId` idempotency, Enter-to-send /
  Shift+Enter newline, click/drag uploads through `generateUploadUrl` +
  `trackUpload` + `getFileStatuses` eligibility gating. Presence heartbeat
  (`heartbeat`/`listPresence`), read cursor (`markThreadRead`),
  `getThreadStatus` closed-booking banner, archived read-only states. Details
  sheet: rename (`updateConversationTitle`), member list/add/remove with
  confirm (`listConversationMembers`, `listAddableMembers`,
  `addConversationMember`, `removeConversationMember`), linked-booking link.
  Global base rule gives all enabled buttons/`role="button"` pointer cursors.
- **Evidence (2026-12-22):** Playwright 1440×900 desktop, 390×844 mobile (list,
  thread, details sheet, new-conversation/new-thread dialogs), and dark mode:
  0 console/page errors, 0 horizontal overflow, workspace fills the viewport
  with no page scroll, one sr-only `h1`, no <12px text; exercised thread/message
  creation (single + multi-line), attachment upload+send, rename, add/remove
  member confirm, search/unread filters, archived/cancelled read-only states,
  and pointer cursors on all enabled controls. Gates: `bun run check` — 0
  errors/warnings; `bunx tsc --noEmit` — 0 errors; `bun run test:once` — 32
  files / 290 tests pass; `bun run build` — passes. Dev dummy seeder
  (`convex/admin/dummyData.ts`) extended with read/unread, archived, direct
  private, pending-booking linked (clean SVG+STL attachments), and
  cancelled-booking linked conversations; reseeded after verification.

## Working agreements

> Canonical rulebook: [`docs/rules.md`](rules.md) (architecture, testing,
> formal-verification, review, and commit rules). The summary below is kept
> in sync with it.

- Generic kernel first; FabLab specifics only in `shared/presets/fablab/`.
- Every kernel primitive ships with tests; money/time/workflow invariants get property/exhaustive/Z3/Lemma treatment per `docs/formal-verification.md`.
- Review (tests + lint + build) before marking a phase done; commit per completed phase.
- Check `node_modules/convex/docs/` (installed version) before using unfamiliar Convex APIs; probe the real deployment for runtime questions when a definitive answer matters.

## Standing rule: formal verification + sub-agent review for EVERY phase

No phase is "done" until all of these are recorded in the phase commit:

1. **Sub-agent reviews (parallel):** at least one logic/correctness review and one security/policy review of the new code, findings fixed or explicitly accepted with rationale.
2. **Formal spec for stateful protocols:** a Quint spec (`spec/`) modeling the phase's cross-entity invariants (capacity, lifecycle, ledger balances, file states, payment states…), typechecked and simulation/model-checked as far as tooling allows; violations found are fixed in code/spec or documented.
3. **Pure-logic verification:** kernel functions get property/exhaustive tests; money/time/workflow arithmetic gets Z3 and/or LemmaScript-Dafny proofs where feasible (new verified functions go through `shared/verified/` + `lemmascript`).
4. **Runtime verification:** unfamiliar Convex/runtime APIs are checked against installed docs and, where behaviour is uncertain, probed on the real deployment (temporary probe, removed after use).
5. **Gates:** `verify:kernel`, `verify:z3`, `verify:lemma` (where applicable), full `test:once`, `check`, `build`, Convex sync — all green before the phase commit.
6. **Progress log:** this file updated (status, decisions, evidence) in the same commit.
