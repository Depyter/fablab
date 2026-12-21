---

name: shadcn
description: Work with this repo's shadcn/ui components (src/components/ui, radix-maia style, Tailwind v4, unified radix-ui package). Use whenever the user mentions shadcn, adding/updating/restyling/debugging UI components (button, dialog, select, sidebar, calendar, tabs, toast, form fields, etc.), the showcase page, components.json, or wants a new UI component in the frontend — even if they just say "add a dropdown/modal/table/switch/toggle" in UI context. Covers how to add components via the shadcn CLI without destroying the repo's customized FabLab styling, which components already exist, and how to refresh them from the upstream registry safely.
---

# shadcn (FabLab repo)

Full reference: `docs/shadcn.md` in the repo root — read it before any
non-trivial component work. Component-by-component catalog (exports/notes):
`references/component-catalog.md` in this skill folder.

## Non-negotiables

- **Never run `bunx shadcn@latest add --overwrite` blindly.** The 27 files in
  `src/components/ui/` are current-generation shadcn structure with FabLab
  styling layered on (square corners, 2px black borders, hard shadows,
  `font-black uppercase`). Overwriting replaces that theme with stock
  radix-maia. Refresh = fetch registry JSON → port behavior/API deltas →
  re-apply FabLab classes.
- **Unified `radix-ui` package only** (currently ^1.9.1). If the CLI adds
  `@radix-ui/react-*` deps, rewrite imports to `radix-ui` and remove them.
- **Tailwind v4, CSS-first.** No `tailwind.config.js`. Theme tokens live in
  `src/app/globals.css` (`@theme inline` + `:root`/`.dark` values, FabLab
  `--fab-*` colors). Icons: `lucide-react` only.
- **Aliases:** `@/components/ui/<name>`, `@/lib/utils` (`cn()`), `@/hooks`
  (see `components.json`). Import ui components from `@/components/ui/...`.

## Workflow: add a component

```bash
bunx shadcn@latest add <component-name>   # writes src/components/ui/<name>.tsx
```

Then: (1) fix imports to unified `radix-ui` if the CLI added per-package
deps; (2) apply FabLab styling conventions from `docs/shadcn.md` §5;
(3) add a demo section to the showcase page `src/app/index.tsx`;
(4) verify `bunx tsc --noEmit && bun run check && bun run build`.

## Workflow: update/refresh a component

1. Check versions: `bun outdated`, `bunx shadcn@latest --version`
   (pinned `shadcn` package is ^4.24.1), `bun pm view radix-ui version`.
2. Fetch `https://ui.shadcn.com/r/styles/radix-maia/<name>.json`; diff
   structure/APIs against the local file.
3. Port behavior changes only; keep FabLab classes, `data-slot` attributes,
   and unified imports. Keep custom files (`form-section`, `view-header`,
   `push-up-button`) untouched — they are not upstream.
4. Run the gates above and eyeball the component on `/` (`bun run dev`).

## Quick catalog (detail in references/component-catalog.md)

Present (27): alert-dialog, avatar, badge, button, calendar, card, dialog,
dropdown-menu, field, form-section\*, input-group, input, label, popover,
push-up-button\*, radio-group, scroll-area, select, separator, sheet,
sidebar, skeleton, sonner, tabs, textarea, tooltip, view-header\*
(\* = custom, not upstream). All are demoed interactively on the showcase
page (`src/app/index.tsx`, route `/`) — use it as the usage reference before
writing new demos.

Not present (add via CLI only for a real consumer): aspect-ratio, breadcrumb,
collapsible, combobox, switch, table, accordion, alert, checkbox, command,
context-menu, drawer, hover-card, menubar, navigation-menu, pagination,
progress, resizable, slider, toggle, toggle-group, chart.

## Mobile verification (required)

Every UI change must be verified at mobile width (~390×844) in addition to
desktop: screenshot each touched page/state, exercise the sidebar sheet and
dialogs, and confirm no horizontal overflow, clipped borders, stray
scrollbars, or sheet artifacts (see `docs/shadcn.md` §9 and
`docs/rules.md` §4.9). If device emulation is unavailable, do a responsive
code audit and say so explicitly — never skip mobile silently.

## Pitfalls

- Sidebar is viewport-fixed (`fixed inset-y-0 h-svh`): in-page demos need a
  framed container with `collapsible="none"` (see showcase); real shells use
  `SidebarProvider` + `SidebarInset`.
- `Toaster` (sonner) is mounted once in `src/app/__root.tsx` — don't remount;
  call `toast()` from `sonner` directly. `Tooltip` needs a `TooltipProvider`.
- Calendar day styling spans `ui/calendar.tsx` overrides + `globals.css`.
- Forms: prefer `Field*` primitives (`field.tsx`) and `InputGroup*`
  (`input-group.tsx`) over ad-hoc label/input wrappers.
- Dev server: `bunx vite dev --host` (port 3000); showcase at `/`.
