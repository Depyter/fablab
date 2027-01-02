---

name: shadcn
description: Work with this repo's stock shadcn/ui components (src/components/ui, radix-maia style, gray Tailwind v4 theme, unified radix-ui + cn packages). Use whenever the user mentions shadcn, adding/updating/restyling/debugging UI components (button, dialog, select, sidebar, calendar, tabs, toast, form fields, etc.), the showcase page, components.json, or wants a new UI component in the frontend — even if they just say "add a dropdown/modal/table/switch/toggle" in UI context.
---

# shadcn (FabLab — stock defaults)

Full reference: `docs/shadcn.md` in repo root. Component list:
`references/component-catalog.md`.

## Setup

- 24 stock primitives in `src/components/ui/`, generated from the shadcn
  `radix-maia` registry (GUI CLI 4.24.1, `gray` base, Tailwind v4 neutral
  oklch tokens in `src/app/globals.css`).
- `@/lib/utils` re-exports `cn` from the official `cn` package; primitives
  import `cn` directly. Unified `radix-ui`; icons `lucide-react`.
- App shell: `src/app/admin/route.tsx` (sidebar + trigger beside org block);
  showcase at `/` (`src/app/index.tsx`).
- Do NOT re-add deleted custom components (`form-section`, `view-header`,
  `push-up-button`) or custom tokens (`--fab-*`, `--cat-*`, `--danger-*`,
  `--teal-*`). Use stock tokens (`background`, `foreground`, `card`,
  `muted`, `primary`, `secondary`, `destructive`, `border`, `input`,
  `ring`, `sidebar-*`) and stock variants.

## Workflows

Add: `bunx shadcn@latest add <name> --overwrite --yes` — then update the
showcase section in `src/app/index.tsx` and verify:
`bunx tsc --noEmit && bun run check && bun run test:once && bun run build`.

Check versions: `bunx shadcn@latest --version`, `bun outdated`,
`bun pm view radix-ui version`. Prefer regenerating a primitive with the CLI
over hand-editing `src/components/ui/*`.

## Conventions

- Badge stock variants: `default`, `outline`, `secondary`, `ghost`,
  `destructive`, `link`. Status/type colors via `variant="outline"` +
  utility classes (`border-sky-200 bg-sky-50 text-sky-800`), centralized in
  `src/lib/type-colors.ts` / `src/components/admin/shared/badges.tsx`.
- Forms: stock `Field*` primitives + `Card` composition. Don't add another
  custom FormSection wrapper.
- Layout: one `<main id="main-content">` per page; stock `SidebarInset` is
  `<main>`; skip link stays.
- Dark mode: `next-themes` `ThemeProvider` (class attribute, system
  default) in `src/app/__root.tsx` + stock `.dark` tokens in
  `globals.css`; toggle via `src/components/theme-toggle.tsx`
  (Light/Dark/System dropdown). No per-page theme conditionals.
- `TooltipProvider` and `Toaster` are mounted once in `src/app/__root.tsx`.
- Biome has a scoped override for `src/components/ui/**` (upstream patterns
  trip a few rules); don't reformat stock primitives by hand.
- Keep app behavior/wiring intact when restyling; verify desktop + mobile
  screenshots per `docs/rules.md` §4.9.
