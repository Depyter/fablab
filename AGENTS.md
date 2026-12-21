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

## Project rules (read before writing code)

Full canonical rulebook: `docs/rules.md` — generic-first architecture,
kernel purity, Convex-specific rules, testing requirements, formal
verification requirements (Z3 / LemmaScript / Quint per phase), review
checklist, and commit conventions. Progress + open questions for the user
live in `docs/rebuild-progress.md`. The current backend guide is
`convex/README.md`; current architecture is `docs/system-diagram.md`. The
pre-rebuild backend map is archived at `docs/archive/legacy-backend.md`.
For frontend UI work, read `docs/shadcn.md` (and use the `shadcn` skill):
`src/components/ui/` is stock shadcn/ui (radix-maia, 24 components, gray
Tailwind v4 theme, unified `radix-ui` + `cn` packages); regenerate with
the CLI instead of hand-restyling primitives.
Review posture is pessimistic and harsh (docs/rules.md §6.5): assume the
work is flawed until proven otherwise, lead with defects and evidence,
never praise without criteria.
