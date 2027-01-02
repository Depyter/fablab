<!-- BEGIN:convex-agent-rules -->

## This is NOT the Convex you know

<!-- prettier-ignore -->
This version of Convex may differ from your training data: APIs, conventions and
recommended components may all have changed. Before writing any Convex code,
read `node_modules/convex/docs/what-to-use-when.md` first, then the relevant
guide in `node_modules/convex/docs/`. They match the installed version.

<!-- prettier-ignore -->
If your user has no Convex account, `npx convex dev` runs a backend on this
machine only. To put the app online without an account, follow
`node_modules/convex/docs/auth.md`.

`npx convex dev` adds this block back if it's removed, so commit it with your
work.

<!-- To turn this off, run npx convex ai-files disable. -->
<!-- END:convex-agent-rules -->

## Anti-slop circuit breakers (read before writing code)

Do not silently comply with broad, vague, or over-scoped prompts. Stop and push
back _before_ editing files when any trigger below fires:

1. **Blast-radius stop.** Refuse repo-wide rewrites, "unslop everything", or
   "fix all N findings" grab-bags. If a task will touch **>15 non-generated
   files**, **>1 bounded context** (`convex/<ctx>/`), or **>500 net added LOC**,
   stop and ask the user to pick **one vertical slice** first (unless they
   explicitly approve a wider scope after reviewing the plan).
2. **4-line pre-flight (required for non-trivial edits).** Before changing
   code, state:
   - **Goal:** 1 sentence on the user-visible or invariant outcome.
   - **Scope:** exact files / single context to touch.
   - **Reuse / Do NOT:** existing primitive/library reused, and what you will
     explicitly _not_ invent or touch.
   - **Verify:** 1–3 concrete user/API checks that prove it works.

   If the prompt is too vague to fill those 4 lines, ask 1–2 concise questions
   instead of guessing.
3. **Concrete-first (Rule of Three).** Write boring, direct code and use
   platform primitives (Convex `.paginate()`, Web Crypto, stock `shadcn/ui`,
   `Map`, existing service helpers) before inventing custom engines, codecs, or
   generic wrappers. Only extract a new shared abstraction when **3 real call
   sites** prove the exact shape — get sign-off before adding new files under
   `shared/` or `convex/lib/`.
4. **Delete over accrete.** Do not preserve dead internal exports, incidental
   error wording, or unshipped internal wire formats as sacred "parity" unless
   a real user, live deployment, or security invariant depends on them. Prefer
   fixing bugs by simplifying or deleting over-engineered code rather than
   stacking defensive guards.
5. **Never game tests.** Do not weaken, skip, or rewrite existing test
   assertions to make a change pass unless the user explicitly approves a
   behavior change and the reason is stated. For bug fixes, reproduce the
   failure before fixing it.
6. **No unsupervised cheap-model loops.** Do not spin up bulk multi-round
   review→fix→review loops with weak/fast models across large diffs. Keep
   slices small enough for a human to read the full diff.

## Core invariants (non-negotiable)

- **Tooling:** use `bun` / `bunx` and existing `package.json` scripts.
- **Authz & endpoints:** every client-callable endpoint uses
  `convex/lib/authz.ts` wrappers (`authzQuery`/`authzMutation`/`authzAction`/
  `publicQuery`) and `{ args, handler }` shape with an explicit `args`
  validator; every public endpoint module has runtime-matrix coverage in
  `test/authMatrixContract.ts` (`bun run verify:endpoints`). Never trust
  client-supplied user/org IDs; check resource ownership inside the owning
  helper.
- **Bounded contexts:** each table has one owning context (`docs/contexts.md`);
  cross-context calls go through flat `convex/<ctx>/helpers.ts` modules (or
  allowlisted helper siblings) only (`test/contextBoundaries.test.ts`).
- **Storage:** all production `ctx.storage` calls stay inside
  `convex/filesGateway/**`.
- **Money, time, purity, bounds:** integer minor units only (no float money);
  `shared/` is pure (no `Date.now()`, `Math.random()`, DOM, or network); no
  unindexed scans or unbounded `.collect()` in production.
- **UI:** `src/components/ui/` is stock `shadcn/ui` (`radix-maia`, gray
  Tailwind v4 theme, `radix-ui` + `cn`); regenerate with the CLI instead of
  hand-restyling primitives (use the `shadcn` skill). Avoid inline `style`
  props when Tailwind utilities work.

## Split review posture

- **Security & data integrity (pessimistic / adversarial):** authz, tenant
  isolation, DTO privacy, money/stock/seat/ledger invariants, OCC races, SSRF,
  file claims, moderation visibility. Assume flawed until proven; require
  concrete repros.
- **Everything else (simplicity / deletion-seeking):** hunt for unnecessary
  abstractions, dead code, hand-rolled equivalents of platform primitives, and
  defensive meta-slop. Do not invent hypothetical obfuscation or unreachable
  edge cases to pad code with extra branches.

## Core skills (`.opencode/skills/`)

Read the matching skill before starting:

- [`slice`](.opencode/skills/slice/SKILL.md) — scope, pre-flight, implement,
  and verify a single vertical feature or bugfix slice.
- [`review`](.opencode/skills/review/SKILL.md) — split-posture code review
  (adversarial on security/integrity; deletion-seeking everywhere else).
- [`triage`](.opencode/skills/triage/SKILL.md) — classify finding dumps,
  failing tests, or "unslop/cleanup" asks into Fix / Delete / Simplify / Reject
  before touching code.
- [`shadcn`](.opencode/skills/shadcn/SKILL.md) — stock `src/components/ui/`
  primitives, CLI updates, and showcase rules.

## Verification commands

Run before handoff / commit:

- `bun run check:scope` — check blast radius (files, net LOC, contexts,
  existing-test edits, new `shared/` or `convex/lib/` files).
- `bun run ci:checks` — `typecheck` + `verify:endpoints` + Biome/ESLint +
  Vitest.
- `bun run build` — Vite production build (plus `bunx convex dev --once` when
  Convex schema/functions change).

## Reference docs (read only what your slice needs)

- `docs/rules.md` — full architecture, Convex, testing, and lint rulebook.
- `docs/contexts.md` — bounded-context table ownership and import rules.
- `docs/testing.md` — test layers, env sanitization, and harness helpers.
- `docs/shadcn.md` — frontend UI conventions and component catalog.
- `docs/rebuild-progress.md` — open product questions and remaining UI routes.
- `convex/README.md` / `docs/system-diagram.md` — backend map (consult targeted
  sections; do not load whole files unnecessarily).
