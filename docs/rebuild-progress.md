# Status & Open Product Questions

The generic-first backend rebuild (Phases 0–7) and legacy cutover are complete.
Legacy modules, legacy tables, and temporary migration tooling have been removed.
See [`convex/README.md`](../convex/README.md) for the current backend guide,
[`docs/contexts.md`](contexts.md) for bounded-context ownership,
[`docs/system-diagram.md`](system-diagram.md) for architecture diagrams, and
[`docs/testing.md`](testing.md) for testing conventions.

## Current status

- Backend: flat per-domain layouts (`queries.ts`/`mutations.ts`/`actions.ts` + `helpers.ts` and cohesive helper siblings) across `identity`, `events`, `catalog`, `filesGateway`, `bookings`, `comms`, `notify`, `webhooks`, `content`; read models (`publishing`, `calendar`, `admin`, `reporting`), unified moderation target registry with durable tasks, ref-counted file claims, two-phase `uploadIntents` action, typed config/provider adapters.
- Frontend: TanStack Start + Vite + Cloudflare Workers migrated to the rebuilt Convex API.
- Verification: `bun run ci:checks` (`typecheck`, `verify:endpoints`, `check`, `test:once`) + `bun run build` in `.github/workflows/verify.yml` (reusable release gate invoked by `preview.yml` and `deploy.yml`).

## Open product questions / follow-ups

1. **UI role naming:** keep FabLab labels (`Maker`/`Client`) via presets or switch to generic `Staff`/`Member`? (Preset mapping exists; product decision pending.)
2. **Legacy dangling data:** 10 pre-existing dev references (deleted service references, 2 missing-project threads, 1 orphan receipt, 1 unmatched workshop tuple) were preserved/reported during cutover for manual cleanup rather than silently dropped.
3. **Placeholder dashboard routes:** six placeholder routes remain (`projects`, `inventory`, `reports`, `services/index|add|$slug.edit`) and a `/dashboard/users` link has no route; these are product UI follow-ups, not legacy API dependencies.
4. **Staff moderation UI:** optional dashboard screen for `retryTargetModeration` / failed moderation tasks (backend endpoint + audit exist).
