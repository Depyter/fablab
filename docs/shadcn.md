# shadcn/ui Reference — FabLab Frontend (stock defaults)

The UI layer is **stock shadcn/ui** (`radix-maia` style, `gray` base, Tailwind v4
CSS variables) generated with `bunx shadcn@latest add`. Do not hand-restyle the
primitives in `src/components/ui/` — customize through composition and utility
classes at the call site, then regenerate when updating.

## Setup facts

| Item       | Value                                                                                                                |
| ---------- | -------------------------------------------------------------------------------------------------------------------- |
| CLI        | `shadcn` ^4.24.1 (`bunx shadcn@latest …`)                                                                            |
| Style      | `radix-maia` (`components.json`)                                                                                     |
| Base color | `gray` (neutral), CSS variables on                                                                                   |
| Tailwind   | v4 CSS-first — `src/app/globals.css` imports `tailwindcss`, `tw-animate-css`, `shadcn/tailwind.css`                  |
| Theme      | Stock shadcn gray palette in `oklch` for light + `.dark` (`--background`, `--primary`, `--sidebar*`, `--chart-1..5`) |
| Icons      | `lucide-react`                                                                                                       |
| Primitives | Unified `radix-ui` package (^1.9.1)                                                                                  |
| Utils      | `src/lib/utils.ts` re-exports `cn` from the official `cn` package; app code imports `@/lib/utils`                    |
| Components | 24 stock files in `src/components/ui/` (list below)                                                                  |
| Fonts      | Inter + JetBrains Mono loaded in `src/app/__root.tsx`, exposed via `--font-sans` / `--font-mono`                     |
| Showcase   | `http://localhost:3000/` (`src/app/index.tsx`) demos all 24 stock components                                         |

## Stock components (`src/components/ui/`)

`alert-dialog`, `avatar`, `badge`, `button`, `calendar`, `card`, `dialog`,
`dropdown-menu`, `field`, `input-group`, `input`, `label`, `popover`,
`radio-group`, `scroll-area`, `select`, `separator`, `sheet`, `sidebar`,
`skeleton`, `sonner`, `tabs`, `textarea`, `tooltip`.

Not included (add only when a consumer needs it): `accordion`, `alert`,
`aspect-ratio`, `breadcrumb`, `checkbox`, `collapsible`, `combobox`, `command`,
`context-menu`, `drawer`, `hover-card`, `menubar`, `navigation-menu`,
`pagination`, `progress`, `resizable`, `slider`, `switch`, `table`, `toggle`,
`toggle-group`, chart, data-table helpers.

## Adding / updating components

```bash
bunx shadcn@latest add <component> --overwrite --yes
# 1. Preserve app callsites; fix only incompatible imports/APIs if the registry changed.
# 2. Run: bunx tsc --noEmit && bun run check && bun run test:once && bun run build
```

- The CLI adds the stock `cn`, `next-themes` (Sonner + dark mode),
  `react-day-picker` and `date-fns` dependencies used by upstream radix-maia
  components.
- To pull an upstream fix for an existing component, re-run `add <name>
  --overwrite`; don't fork component styling in place.
- Keep `components.json` aliases (`@/components/ui`, `@/lib/utils`, `@/hooks`).
- `TooltipProvider` wraps the app in `src/app/__root.tsx`; one `Toaster`
  (sonner) is mounted there too.

## Customizing at call sites

- Colors are stock tokens: `bg-background`, `text-foreground`,
  `bg-card`, `text-muted-foreground`, `border-border`, `bg-primary`,
  `text-primary-foreground`, `bg-secondary`, `text-destructive`, `ring-ring`
  and `sidebar-*`.
- Badge has stock variants only (`default`, `outline`, `secondary`, `ghost`,
  `destructive`, `link`). For colored status/type badges use
  `variant="outline"` + utility classes (e.g. `border-sky-200 bg-sky-50
  text-sky-800`) via `src/lib/type-colors.ts` / helpers in
  `src/components/admin/shared/badges.tsx`.
- Page-level wrappers (`PageHeader`, `EmptyState`, `ErrorState`) live in
  `src/components/admin/shared/` and compose stock primitives only.
- For app forms use stock `Field*` primitives and `Card` composition
  (`Card > CardHeader > CardTitle/CardDescription > CardContent`).
- Do not reintroduce `--fab-*`, `--cat-*`, `--danger-*`, `--teal-*`, or
  deleted custom UI files (`form-section`, `view-header`, `push-up-button`).

## Dark mode

Idiomatic shadcn setup via `next-themes` (already a Sonner dependency):

- `ThemeProvider` (`attribute="class"`, `defaultTheme="system"`,
  `enableSystem`, `disableTransitionOnChange`) wraps the app in
  `src/app/__root.tsx`; `<html>` carries `suppressHydrationWarning`.
- Dark tokens are the stock `.dark` oklch palette in `globals.css`;
  components use `dark:` variants and stock tokens only — no per-page
  theme conditionals. The stock `Toaster` reads `useTheme` automatically.
- `src/components/theme-toggle.tsx` is the docs mode toggle (Sun/Moon
  icon button + Light/Dark/System dropdown, persisted to localStorage).
  Mounted in the admin sidebar footer, the admin mobile header, the
  showcase sidebar footer, and the sign-in screen.

## Pitfalls

- `bun run check` lints stock ui files with a Biome override for
  `src/components/ui/**` (upstream patterns trigger a few style rules); don't
  hand-format those files back into failing styles — let the CLI own them.
- Stock `Sidebar` is the app shell (light sidebar by default); mobile uses the
  Sheet variant automatically under `md`. `SidebarInset` renders `<main>` — use
  it as the single `<main id="main-content">` per page (see admin shell /
  showcase).
- Stock `Button` default radius is pill (`rounded-4xl`); sizes include `xs`,
  `sm`, `default`, `lg`, `icon`, `icon-xs`, `icon-sm`, `icon-lg`.
- `Calendar` uses `react-day-picker`; `sonner` uses `next-themes` — keep those
  dependencies unless the components are replaced.
