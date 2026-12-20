# Rebuild Progress — Intermediary Working Log

Branch: `rebuild/backend-v2` (off `rewrite/move-to-tanstack-start`)
Maintained by the agent across sessions. Read `convex/backend.md` (as-is map),
`docs/system-diagram.md` (target architecture), and `docs/formal-verification.md`
(verification rig) for the full picture.

## Status

- [x] **Phase 0 — FabLab kernel** — ported workflow/pricing/labTime to `shared/` (commit `932d959` includes 0.5)
- [x] **Phase 0.5 — Generalized Event Kernel** — generic engines in `shared/`; FabLab rules isolated to `shared/presets/fablab/` (swappable)
- [x] **Dependency upgrade** — latest compatible (commit `f3c63e5`); TS pinned to 6.x (typescript-eslint has no TS7 parser yet)
- [x] **Phase 1 — Tenancy, Identity, AuthZ** — orgs/memberships/invites/audit, privilege-gated org creation, org-scoped + global suspension, Better Auth trigger sync (create/update/delete), legacy `role` dropped after live backfill. Verification closed: both sub-agent reviews (logic + security) completed and all findings fixed (adapter-based ban mirror + session revocation, privileges↔BA role sync, effective-owner guards, exact-email invites + email-verification check + revoke, archive cascades, audit gaps, validation), regression tests added, `spec/phase1-protocol.qnt` TLC exhaustive pass (174,666 states, depth 17).
- [x] Phase 2 — Domain services (events/scheduling, catalog/inventory, files/moderation) — generic eventTypes/series/occurrences with zoned recurrence and resource-capacity checks, registrations with waitlist/check-in, catalog resources/materials (stock ledger)/price books quoted through the kernel, files gateway (magic-byte MIME sniffing, fail-closed all-results moderation, org-bound claims, grace purge). Two sub-agent reviews (logic + security); all P1/P2 findings fixed with regression tests. Formal: `spec/phase2-protocol.qnt` — TLC exhaustive pass (792k states, depth 17), Apalache depth 6, 1000-trace simulation, mutant-kill check.
- [x] Phase 3 — Bookings core (projects/lines/payments/lifecycle/outbox) — generic bookings with frozen centavo line snapshots, occurrence seat sync (sessionId FK via registrations), stock allocation at approval with consumed-at-completion semantics, payments (unverified participant payments + staff confirmation, replay/remaining-balance caps, refund repair), declarative per-kind workflows with actor/guard rules, domain-event outbox. Two sub-agent reviews (logic + security); all High/Medium findings fixed with regression tests. Formal: `spec/phase3-bookings.qnt` — TLC exhaustive pass (5,571 states, depth 15), simulation pass; spec updated to final lifecycle semantics (stockConsumed history bit).
- [x] Phase 4 — Comms + Notify — generic org-scoped comms (conversations/members/threads/messages/read cursors, authenticated presence, system messages), notify (templates as data with strict validated rendering + HTML escaping, settings/quiet-hours, idempotent notification queue with retry/dead-letter, reminder scheduling/dispatch), real outbox consumers with atomic per-event processing, backoff + dead-lettering + trust checks, cron wiring for all workers. Two sub-agent reviews (logic + security); all High/Medium findings fixed (squatting blocked, member gate, read-cursor race, own-message unread, offboarding cancellation, poison-pill isolation, quiet-hours delivery recheck + DST fix, notification ordering index, deterministic reference time, template validation/escaping, rate limits/audit) with regression tests. Formal: `spec/phase4-protocol.qnt` — TLC exhaustive pass (64,998 distinct states, depth 23) + 1000-trace simulation + mutant kill.
- [x] Phase 5 — Publishing & discovery + registration ops — public org/event discovery with strict DTOs, visibility public/unlisted/private, category/tag/search (case-insensitive), RFC5545 iCal kernel + feed, approval-mode registrations (pendingApproval, approve/reject, shared approval helper wired into booking approval), transfers (privacy/state guards, code rotation, unified errors, rate limits), QR-ready check-in codes (length-prefixed derivation) + staff check-in-by-code + legacy code backfill, RFC4180 CSV export kernel with formula-injection mitigation, event feedback kernel + endpoints (post-occurrence gated). Two sub-agent reviews (logic + security); all findings fixed with regression tests. Formal: `spec/phase5-protocol.qnt` — TLC exhaustive pass (15,072 distinct states, depth 16) + 1000-trace simulation + mutant kills.
- [x] Phase 6 — Comms product + money/platform — announcements (bounded fanout, control-char validation, idempotent per recipient; `announcement.generic` template + `commsAnnouncements`), notification preferences/opt-out center enforced at queue delivery + reminder dispatch, org analytics summary + bookings/payments CSV exports (staff-only, bounded, formula-safe), webhooks (owner/admin `webhooks.manage` policy, https-only SSRF-blocked URLs, 32+ char secrets + rotation, signed body envelope + timestamp freshness verify kernel with RFC 4231 vectors, deduped outbox fan-out, leased claim-based delivery worker with fair quotas + backoff/dead-letter + 10s timeout/manual redirects, cron), provider payment intents (15-min expiry reservations, create/cancel/settle/fail sharing guarded `recordPaymentRecord`, auto-paid on approval). Two sub-agent reviews (logic + security); all findings fixed with regression tests. Formal: `spec/phase6-protocol.qnt` — TLC exhaustive pass (515,520 distinct states, depth 21) + 1000-trace simulation + mutant kills.
- [ ] Phase 7 — Legacy cutover: untangle new code from legacy helpers/constants/tables, fill frontend-required backend gaps, migrate frontend to rebuilt API, delete 25 legacy convex modules + 13 legacy tables + legacy tests, refresh docs
- [ ] Phase 7 — Legacy cutover: migrate frontend to rebuild API, delete legacy convex modules/tables, regenerate docs

## Verification evidence (current)

- `bun run verify:kernel` — 108 tests (fast-check properties + exhaustive finite checks, incl. 900-combination policy matrix)
- `bun run verify:z3` — 5 spec proofs (T1–T5)
- `bun run verify:lemma` — Dafny proves `shared/verified/basisPoints.ts` (6 verified; needs `dafny` on PATH locally, CI installs it)
- `bun run test:once` — 394/394 pass (35 files; incl. Phase 1–6 integration tests)
- `bun run verify:quint` — Phase 1 (174,666 states, depth 17), Phase 2 (792,000 states, depth 17), Phase 3 (5,571 states, depth 15), Phase 4 (64,998 distinct states, depth 23), Phase 5 (15,072 distinct states, depth 16), Phase 6 (515,520 distinct states, depth 21) TLC exhaustive passes
- `bun run check` — 0 errors (199 warnings: legacy convex rules downgraded to warn)
- `bun run build` + `cf deploy --dry-run` (prod + preview modes) — pass
- Runtime probe in real Convex isolate (2026-12-20): Intl/DST/TextDecoder/BigInt all present and correct; probe removed after use

## Assumptions made while user sleeps (please confirm/correct)

1. **Single-org-first, multi-tenant-ready:** `organizations` table + `orgId` on memberships from day one; FabLab will be the first org created via UI/admin flow. No org billing/quotas yet.
2. **Org roles:** `owner > admin > staff > member` (legacy maker→staff, client→member). Platform-level legacy `role` on `userProfile` stays during transition; membership role is authoritative for new endpoints.
3. **Org creation:** any authenticated active user can create an organization and becomes its owner.
4. **Invitations:** email-based, 7-day expiry, roles admin/staff/member only (owner is granted in-app, never by invite). Accept requires matching profile email.
5. **Suspension:** mirrored onto `userProfile` (`accountStatus`, `banReason`, `banExpiresAt`); expired bans auto-lift logically in wrappers. Ban/unban is legacy-admin only, synced to Better Auth best-effort via a scheduled internal action.
6. **Phase 1 lands additively in `convex/`** (new `identity/` + `lib/authz.ts` + additive schema tables); legacy endpoints untouched until cutover phases.
7. **Workshop sessions require a session** in the generalized model (from earlier discussion; legacy behavior preserved until Phase 2/3 cutover).

## Open questions for the user (answered = update this file)

1. Org creation: anyone-authenticated (assumed) vs admin-only? Should FabLab's own org be seeded as a fixed slug (`fablab`) at deploy time?
2. Role naming in UI: keep FabLab words (Maker/Client) via presets, or generic Staff/Member everywhere?
3. Invitations: email-only (assumed) vs also direct-add by user search once profiles exist?
4. Suspension: hard-block everything (assumed) vs read-only access while suspended?
5. Should the legacy global `role` on `userProfile` be dropped at Phase 1→2 cutover once memberships carry roles, or kept as platform-admin flag only?
6. Phase 2 order preference: Events/Scheduling first, or Catalog/Inventory first?
7. Payments in generalized model: manual recording only (assumed for now), or card provider integration scoped into Phase 3?

## Working agreements

> Canonical rulebook: [`docs/rules.md`](rules.md) (architecture, testing,
> formal-verification, review, and commit rules). The summary below is kept
> in sync with it.

- Generic kernel first; FabLab specifics only in `shared/presets/fablab/` (and later `convex/presets` equivalents if any).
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
