# FabLab Management System

> A full-lifecycle web app for university fabrication labs — from public service discovery and workshop registration to fabrication bookings, payments, chat, and reporting.

## Tech Stack

**Frontend**
![TanStack Start](https://img.shields.io/badge/TanStack_Start-FF4154?style=flat-square&logo=react&logoColor=white)
![Vite](https://img.shields.io/badge/Vite-646CFF?style=flat-square&logo=vite&logoColor=white)
![React 19](https://img.shields.io/badge/React_19-20232A?style=flat-square&logo=react&logoColor=61DAFB)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Tailwind CSS v4](https://img.shields.io/badge/Tailwind_v4-38B2AC?style=flat-square&logo=tailwind-css&logoColor=white)
![shadcn/ui](https://img.shields.io/badge/shadcn%2Fui-000000?style=flat-square&logo=shadcnui&logoColor=white)
![TanStack Query](https://img.shields.io/badge/TanStack_Query-FF4154?style=flat-square&logo=react-query&logoColor=white)
![TanStack Form](https://img.shields.io/badge/TanStack_Form-FF4154?style=flat-square&logo=react-query&logoColor=white)
![Three.js](https://img.shields.io/badge/Three.js-black?style=flat-square&logo=three.js)

**Backend & Auth**
![Convex](https://img.shields.io/badge/Convex-EE342F?style=flat-square&logo=convex&logoColor=white)
![Better Auth](https://img.shields.io/badge/Better_Auth-4F46E5?style=flat-square&logo=auth0&logoColor=white)
![Resend](https://img.shields.io/badge/Resend-000000?style=flat-square&logo=resend&logoColor=white)

**Infrastructure & Observability**
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare_Workers-F38020?style=flat-square&logo=cloudflare&logoColor=white)
![PostHog](https://img.shields.io/badge/PostHog-000000?style=flat-square&logo=posthog&logoColor=white)

**Tooling**
![Bun](https://img.shields.io/badge/Bun-000000?style=flat-square&logo=bun&logoColor=white)
![Vitest](https://img.shields.io/badge/Vitest-6E9F18?style=flat-square&logo=vitest&logoColor=white)
![Biome](https://img.shields.io/badge/Biome-60A5FA?style=flat-square&logo=biome&logoColor=white)

---

## Roles & Permissions

The rebuilt backend is organization-scoped and generic-first. Organization roles are `owner`, `admin`, `staff`, and `member`; platform privileges (`platform.admin`, `org.create`) live on the user profile. The UI's legacy labels (`admin` / `maker` / `client`) are derived from the active organization role for compatibility.

| Role     | Public Discovery | Book / Register | Own Bookings & Chat | Manage Catalog & Events | Manage Bookings & Payments | Org Settings, Members & Webhooks | Archive Org |
| -------- | :--------------: | :-------------: | :-----------------: | :---------------------: | :------------------------: | :------------------------------: | :---------: |
| `member` |        ✅        |       ✅        |         ✅          |            —            |             —              |                —                 |      —      |
| `staff`  |        ✅        |       ✅        |         ✅          |           ✅            |             ✅             |                —                 |      —      |
| `admin`  |        ✅        |       ✅        |         ✅          |           ✅            |             ✅             |                ✅                |      —      |
| `owner`  |        ✅        |       ✅        |         ✅          |           ✅            |             ✅             |                ✅                |     ✅      |

Creating an organization requires the `org.create` platform privilege; `platform.admin` implies all platform privileges and enables platform user management (ban/unban with guards).

---

## Rebuild Status

The generic-first backend rebuild and legacy cutover are complete (originally on `rebuild/backend-v2`; current branch `backend-review`):

- **Phase 0–6**: shared pure kernel + presets, generic tenancy/identity/authz, events/registrations, catalog/stock ledger/price books, files gateway, bookings/payments/outbox, comms/notify, publishing/discovery, reporting/exports, webhooks.
- **Phase 7**: frontend migrated to the rebuilt API; legacy Convex modules and legacy tables removed; dev legacy data migrated and reconciled exactly (8 projects / 3,897,000 cents; second run idempotent); temporary backfill/reconciliation tooling deleted; pre-existing legacy dangling references reported for manual follow-up. No migration code remains.
- **Backend hardening**: per-context service barrels with AST-enforced table ownership/import/collect guards, two-lane ordered outbox, daily reconciliation + provider-status reconciliation, unified moderation target registry with durable tasks and a strict clean-only visibility gate, ref-counted file claims, typed config/provider adapters, standalone endpoint-contract verification (`verify:endpoints` against checked-in `api.d.ts`), Vitest `setupFiles` env sanitization + env-inventory guard, deploy/preview gating on the reusable verify workflow (Bun pinned 1.3.14), two-phase `uploadIntents` rejected-upload cleanup, webhook `revision` fields, aging-bounded provider reconciliation, and streaming payment aggregates.

See [`docs/rebuild-progress.md`](docs/rebuild-progress.md) for current status and open product questions, [`docs/contexts.md`](docs/contexts.md) for the canonical context ownership/import map, [`docs/testing.md`](docs/testing.md) for test conventions, and [`convex/README.md`](convex/README.md) for the backend guide.

---

## Architecture

```mermaid
graph TD
    Client["Browser / PWA"]
    Edge["Cloudflare Workers<br/>TanStack Start + Vite SSR"]
    PostHog["PostHog"]

    subgraph Frontend["src/ — TanStack Start"]
        Routes["File-based routes<br/>_public · _private dashboard"]
        Hooks["Hooks & components<br/>booking · calendar · chat · uploads"]
        AuthProxy["/api/auth/* handler<br/>Better Auth proxy"]
    end

    subgraph Shared["shared/ — pure kernel"]
        Kernel["Generic TS kernel<br/>money · time · workflow · availability<br/>pricing · policy · schedule · webhooks"]
        Preset["presets/fablab/"]
    end

    subgraph Convex["convex/ — Convex deployment"]
        Fns["Queries · mutations · actions<br/>thin authz wrappers → context service barrels"]
        Components["Components<br/>betterAuth · rateLimiter · resend"]
        Workers["Crons · scheduler<br/>outbox state/effect lanes · notifications · reminders · webhooks · moderation · reconciliation · purge"]
        DB[("Convex database<br/>rebuilt tables")]
        Storage[("Convex storage")]
    end

    subgraph Externals["External services"]
        Google["Google OAuth"]
        OpenAI["OpenAI moderation"]
        ResendAPI["Resend API"]
    end

    Client --> Edge
    Edge --> Routes
    Routes --> Hooks
    Hooks -->|"api.* typed calls"| Fns
    Routes --> AuthProxy -->|"/api/auth/*"| Components
    Google --> Components
    Fns --> DB
    Fns --> Storage
    Fns --> Workers
    Workers --> Components
    Components --> ResendAPI
    Fns --> OpenAI
    Kernel --> Fns
    Preset --> Kernel
    Kernel --> Routes
    Client --> PostHog
```

---

## Project Structure

```text
src/
  app/                    # TanStack Router routes (__root.tsx, _public/, _private/ pathless layouts, api/auth/$)
  components/             # UI: booking, calendar, chat, file-upload, inventory, projects, services, workshops, ui
  hooks/                  # Frontend hooks (debounce, mobile, PostHog identify)
  lib/                    # Client auth/upload/calendar helpers; shared rules come from shared/
convex/
  identity/               # Organizations, memberships/invitations, profiles, Better Auth trigger sync, bans (+ service/)
  events/                 # Event types, series/occurrences, registrations, feedback, workshop schedule view (+ service/)
  catalog/                # Resources, materials + stock ledger, price books/quotes (+ service/)
  bookings/               # Bookings, lines, payments, payment intents, lifecycle, queries, availability (+ service/)
  outbox/                 # domainEvents emitter, state/effect lanes, ordered worker, requeue, failure projection
  reconciliation.ts       # Daily ledger/cache/claim repair + cursor continuation (reconciliation/service.ts)
  comms/                  # Chat conversations/threads/messages/reads + authenticated presence (+ service/)
  notify/                 # Templates, settings, queue + Resend delivery/status reconciliation, reminders, announcements, preferences (+ service/)
  filesGateway/           # Two-phase upload tracking (uploadIntents), moderation policy, ref-counted fileClaims, upload URLs/status (+ service/)
  publishing/             # Public discovery DTOs + iCal feed (service/ read model)
  reporting/              # Staff analytics summary + CSV exports (service/ read model)
  admin/                  # Bounded staff inbox read model + dev-only dummy seeder
  webhooks/               # Org webhook endpoints + signed leased delivery worker (+ service/)
  content/                # Text moderation preflight, unified target registry, durable moderationTasks queue (+ service/)
  calendar/               # Booking calendar read model (service/)
  lib/                    # authz/policy wrappers, typed config, audit, displayRole, moderationState, providers/ (OpenAI/Resend/timeout/errors)
  betterAuth/             # Better Auth Convex component (generated files included)
  schema.ts               # Rebuilt schema and indexes
  auth.ts / auth.config.ts
  http.ts                 # Better Auth HTTP routes + Resend delivery-event webhook
  crons.ts                # Purges (files/moderation/presence), outbox, notifications, reminders, webhooks, moderation tasks, reconciliation
  constants.ts            # Compatibility enums/labels/MIME allowlists
  convex.config.ts        # betterAuth + rateLimiter + resend components
shared/                   # Pure TS kernel + shared/presets/fablab/ + pure unit/property tests
scripts/                  # verify-endpoints.mjs (api.d.ts vs authMatrixContract.ts)
test/                     # convex-test integration, adversarial, stateful model, and guard suites
docs/                     # contexts, testing, system-diagram, rules, shadcn, rebuild-progress
public/                   # Static assets
```

---

## Getting Started

**Prerequisites:** [Bun](https://bun.sh/) and a Convex deployment (a Convex account or self-hosted deployment; `convex dev` can also run a local backend without an account). Google OAuth, Resend, and OpenAI keys are optional for local work depending on the features you exercise.

```sh
# 1. Install dependencies
bun install

# 2. Configure environment
cp .env.example .env.local
# Fill in Convex URLs, Better Auth, and OAuth values for your deployment.
# Frontend: VITE_CONVEX_URL, VITE_CONVEX_SITE_URL, VITE_ENV, PostHog vars
# Convex deployment env: CURRENT_SITE_URL, BETTER_AUTH_SECRET,
#   VITE_ENV, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, OPENAI_API_KEY,
#   RESEND_API_KEY / RESEND_WEBHOOK_SECRET (optional RESEND_TEST_MODE / ALLOW_UNMODERATED_FILES / ALLOW_UNMODERATED_TEXT),
#   PLATFORM_ADMIN_EMAILS (explicit platform-admin bootstrap allowlist; fail closed when unset),
#   ENABLE_DUMMY_SEEDER (dev-only seeder gate; must be "true" with VITE_ENV=development on non-prod)

# 3. Start Convex + Vite dev server
bun run dev:convex   # convex dev --start 'vite dev' → http://localhost:3000
```

`bun run dev` starts only the Vite dev server (when Convex is already running elsewhere). `bun run convex` runs `convex dev --once` to push schema/functions once.

### Environment notes

- **Auth**: `VITE_ENV=preview|development` enables email+password auth alongside Google OAuth (via Better Auth's `oAuthProxy` plugin when `OAUTH_PROXY_PRODUCTION_URL` is set, routing callbacks through production and returning to the preview origin); production uses Google OAuth only. Register the production callback URL `https://fablab.harleyvan.com/api/auth/callback/google`. Platform-admin bootstrap is the explicit comma-separated `PLATFORM_ADMIN_EMAILS` allowlist of **verified** emails (trimmed/lowercased; unset/empty/unverified fails closed — no first-user auto-promotion; Better Auth admin plugin is not registered and Better Auth roles never grant app privileges). `.env.example` keys are pinned against `convex/lib/config.ts` readers by `test/envInventory.test.ts`, and Vitest `setupFiles` sanitizes inherited test env fail-closed.
- **Dev dummy data**: `admin.dummyData` seed/clear mutations are dev-only and require `ENABLE_DUMMY_SEEDER=true` plus `VITE_ENV=development`, a non-prod deployment, and an owner or platform-admin caller; never set it in production.
- **Files moderation**: with no `OPENAI_API_KEY`, files are marked moderation-`skipped` and stay **ineligible** (fail closed). `ALLOW_UNMODERATED_FILES=true` is the explicit deployment bypass for intentionally unmoderated local/dev setups.
- **Text moderation**: catalog/booking free text is queued for server-side OpenAI moderation; with no key (or provider failures) it fails closed unless `ALLOW_UNMODERATED_TEXT=true` is set for local/dev. Public and non-staff views hide pending/flagged/failed content.
- **Email**: notifications are delivered via `@convex-dev/resend` from the notification queue; `RESEND_TEST_MODE=true` uses the Resend component's test mode. Configure `RESEND_WEBHOOK_SECRET` and point a Resend webhook at `<deployment>.convex.site/resend-webhook` for delivery/bounce/complaint events.

---

## Scripts

| Command                             | Description                                                    |
| ----------------------------------- | -------------------------------------------------------------- |
| `bun run dev`                       | Start Vite frontend dev server                                 |
| `bun run dev:convex`                | Start Convex dev with Vite (`convex dev --start 'vite dev'`)   |
| `bun run convex`                    | Push Convex schema/functions once (`convex dev --once`)        |
| `bun run build`                     | Build TanStack Start app for Cloudflare Workers                |
| `bun run build:preview`             | Build preview mode (`vite build --mode preview`)               |
| `bun run preview` / `preview:cf`    | Preview build locally                                          |
| `bun run deploy` / `deploy:preview` | Deploy to Cloudflare Workers (production / preview version)    |
| `bun run start`                     | Run built server (`node .output/server/index.mjs`)             |
| `bun run test` / `test:once`        | Vitest watch / single run (`shared/`, `src/`, `test/`)         |
| `bun run test:coverage`             | Tests with coverage report                                     |
| `bun run typecheck`                 | TypeScript check (app + `convex/tsconfig.json`)                |
| `bun run verify:endpoints`          | Verify `convex/_generated/api.d.ts` vs `authMatrixContract.ts` |
| `bun run check`                     | Biome check + ESLint                                           |
| `bun run check:fix` / `format`      | Format/fix with Biome (`format:check` for CI)                  |
| `bun run ci:checks`                 | `typecheck` + `verify:endpoints` + `check` + `test:once`       |
| `bun run ci`                        | `ci:checks` + `build`                                          |

---

## Verification & Quality

- **Canonical rules**: [`docs/rules.md`](docs/rules.md) — generic-first architecture, kernel purity, Convex/schema/security rules, testing, reviews, commits.
- **Context boundaries**: [`docs/contexts.md`](docs/contexts.md) — canonical table ownership map, service-barrel import rule, bounded-read discipline, and static guardrails enforced by `test/contextBoundaries.test.ts`.
- **Testing**: [`docs/testing.md`](docs/testing.md) — pure kernel tests (`shared/`), frontend helper unit tests (`src/`), `convex-test` integration/adversarial/stateful model suites (`test/`), and `bun run verify:endpoints`.
- **CI**: `.github/workflows/verify.yml` runs `typecheck`, `verify:endpoints`, `check`, `test:once`, and `build` on pushes and pull requests, and is the reusable release gate (`workflow_call`; Bun pinned 1.3.14) that `preview.yml` and `deploy.yml` invoke before deploying.

---

## Deployment

Three GitHub Actions workflows manage delivery:

- **Verify** (`.github/workflows/verify.yml`) — runs `typecheck`, `verify:endpoints`, `check`, `test:once`, and `build` for pushes and pull requests. It is also the reusable release gate (`workflow_call`, no inputs/secrets; callers grant `contents: read`): Preview and Production Deploy invoke it and deploy only after it passes (Bun pinned 1.3.14 in verify/deploy/preview).
- **Preview Deploy** (`.github/workflows/preview.yml`) — gated on the reusable Verify workflow, then for same-repo pull requests: creates a Convex preview deployment (`CONVEX_PREVIEW_DEPLOY_KEY`), builds with `bun run build:preview`, sets preview `CURRENT_SITE_URL`/`VITE_ENV`/`OAUTH_PROXY_PRODUCTION_URL`, uploads a Cloudflare preview Worker version via `bun run deploy:preview --preview-alias pr-<number>`, and comments the preview URL on the PR.
- **Production Deploy** (`.github/workflows/deploy.yml`) — gated on the reusable Verify workflow, then on pushes to `main`: deploys the self-hosted Convex production backend (`CONVEX_SELF_HOSTED_ADMIN_KEY`, `CONVEX_SELF_HOSTED_URL`), builds with `bun run build`, then deploys the Cloudflare Worker via `bun run deploy`.

Deployment configuration lives in `cloudflare.config.ts` (Workers `fablab` production / `fablab-preview`), with Cloudflare deployment driven by `cf` and Vite-based builds/previews. Required GitHub repository secrets:

- `CONVEX_PREVIEW_DEPLOY_KEY`
- `CONVEX_SELF_HOSTED_ADMIN_KEY`, `CONVEX_SELF_HOSTED_URL`
- `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`

Configure `BETTER_AUTH_SECRET` per environment and prefer a dedicated `OAUTH_PROXY_SECRET` (plus `OAUTH_PROXY_ALLOWED_ORIGINS` on production) so production session/JWKS keys stay isolated from preview deployments; if `OAUTH_PROXY_SECRET` is unset, `oAuthProxy` falls back to `BETTER_AUTH_SECRET` (which then must match between prod and preview). Preview deployments using Google OAuth via `oAuthProxy` must configure the same `GOOGLE_CLIENT_ID` and a non-empty `GOOGLE_CLIENT_SECRET` as production (avoid copying production secrets onto local developer laptops). Also configure `CURRENT_SITE_URL`, `VITE_ENV`, `RESEND_API_KEY`, `RESEND_WEBHOOK_SECRET` (with the Resend dashboard webhook URL), `OPENAI_API_KEY`, and `PLATFORM_ADMIN_EMAILS` per environment. Do not set `ALLOW_UNMODERATED_FILES`, `ALLOW_UNMODERATED_TEXT`, or `ENABLE_DUMMY_SEEDER` in production.

---

## Documentation

- [`convex/README.md`](convex/README.md) — current backend architecture, modules/endpoints, schema tables, invariants, testing.
- [`docs/contexts.md`](docs/contexts.md) — canonical bounded-context ownership map, service-barrel import rules, and static guardrails.
- [`docs/testing.md`](docs/testing.md) — test suite architecture, harness hygiene, and verification commands.
- [`docs/system-diagram.md`](docs/system-diagram.md) — current system diagrams, data model, lifecycle/invariants, and completed rebuild plan.
- [`docs/rules.md`](docs/rules.md) — canonical engineering rules.
- [`docs/shadcn.md`](docs/shadcn.md) — frontend UI primitive conventions.
- [`docs/rebuild-progress.md`](docs/rebuild-progress.md) — current status and open product questions.
