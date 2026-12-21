# shadcn/ui Reference — FabLab Frontend

Canonical reference for the shadcn/ui setup in this repo. Read this before
adding, updating, restyling, or debugging any component in
`src/components/ui/`. The agent skill at `.opencode/skills/shadcn/SKILL.md`
(user-level copy: `~/.agents/skills/shadcn/`) points back here.

## 1. Setup facts (verified against this tree)

| Item          | Value                                                                                                                                                            |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CLI package   | `shadcn` ^4.24.1 (current latest; invoke as `bunx shadcn@latest …`)                                                                                              |
| Style         | `radix-maia` (see `components.json`)                                                                                                                             |
| Base color    | `gray`, CSS variables on, no prefix                                                                                                                              |
| Tailwind      | v4 — CSS-first config in `src/app/globals.css` (`@import "tailwindcss"`, `@import "shadcn/tailwind.css"`, `tw-animate-css`, `@plugin "@tailwindcss/typography"`) |
| Icons         | `lucide-react` (`iconLibrary: lucide`)                                                                                                                           |
| UI primitives | Unified `radix-ui` package ^1.9.1 (imports like `import { Slot } from "radix-ui"`) — **not** per-package `@radix-ui/react-*`                                     |
| Utils         | `cn()` from `@/lib/utils` (clsx + tailwind-merge)                                                                                                                |
| Aliases       | `@/components/ui` → `src/components/ui`, `@/lib/utils`, `@/hooks` (see `components.json` + `tsconfig.json` paths)                                                |
| RSC           | `rsc: true` in config, but this is TanStack Start (SSR), not Next.js — no `"use client"` semantics needed                                                        |
| Showcase      | `src/app/index.tsx` (`/`) — live demo of every component below                                                                                                   |

## 2. The critical caveat: customized components

The 27 files in `src/components/ui/` are **current-generation shadcn
structure/APIs with FabLab styling layered on top**. Examples:

- `button.tsx`: square corners, 2px black borders, hard offset shadows,
  `font-black uppercase tracking-wider` (vs. upstream `rounded-4xl` pills).
- Theme tokens in `globals.css` add FabLab colors (`--fab-teal #0fa896`,
  `--fab-magenta #9d1a58`, `--fab-amber #ebaa57`, `--fab-purple`, timeline
  colors) on top of the gray base.
- Custom non-upstream files: `form-section.tsx` (`FormSection`),
  `view-header.tsx` (`ViewHeader*`), `push-up-button.tsx` (`GsapArrowButton`
  — GSAP arrow button, not stock shadcn).

**Never run `shadcn add --overwrite` blindly.** It will replace FabLab
styling with stock radix-maia classes. To refresh a component from upstream:

1. Fetch the current registry file, e.g.
   `https://ui.shadcn.com/r/styles/radix-maia/button.json`.
2. Diff structurally (exports, variants, sizes, props, a11y attributes) —
   take upstream **behavior/API** changes only.
3. Re-apply FabLab classes on top; keep `data-slot` attributes and Radix
   composition untouched unless upstream changed them.
4. Re-check the showcase section for that component (`bun run dev`, `/`).

There is no `shadcn outdated` — component freshness = (CLI version) +
(registry diff) + (`radix-ui` package version). As of preparation:
CLI 4.24.1 = latest, `radix-ui` 1.9.1 = latest, component APIs match the
live registry generation.

## 3. Component catalog (27 files)

All live in `src/components/ui/`; all are demoed on `/`. Import from
`@/components/ui/<name>`.

| File                 | Key exports                                                                                                                                                                                                                                     | Notes                                                                                                                                                                               |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `alert-dialog.tsx`   | `AlertDialog*` (Root via `AlertDialog`, Trigger, Portal, Overlay, Content, Header, Footer, Title, Description, Media, Action, Cancel)                                                                                                           |                                                                                                                                                                                     |
| `avatar.tsx`         | `Avatar, AvatarImage, AvatarFallback, AvatarBadge, AvatarGroup, AvatarGroupCount`                                                                                                                                                               |                                                                                                                                                                                     |
| `badge.tsx`          | `Badge, badgeVariants`                                                                                                                                                                                                                          |                                                                                                                                                                                     |
| `button.tsx`         | `Button, buttonVariants`                                                                                                                                                                                                                        | FabLab-themed; variants `default/outline/secondary/ghost/destructive/link`, sizes `xs/sm/default/lg/icon/icon-xs/icon-sm/icon-lg`; supports `asChild` (`Slot.Root` from `radix-ui`) |
| `calendar.tsx`       | `Calendar, CalendarDayButton`                                                                                                                                                                                                                   | `react-day-picker` based; style overrides live in this file                                                                                                                         |
| `card.tsx`           | `Card, CardHeader, CardTitle, CardDescription, CardAction, CardContent, CardFooter`                                                                                                                                                             |                                                                                                                                                                                     |
| `dialog.tsx`         | `Dialog, DialogTrigger, DialogPortal, DialogOverlay, DialogClose, DialogContent, DialogHeader, DialogFooter, DialogTitle, DialogDescription`                                                                                                    |                                                                                                                                                                                     |
| `dropdown-menu.tsx`  | `DropdownMenu*` full set (Content, Item, CheckboxItem, RadioGroup/RadioItem, Label, Separator, Shortcut, Sub/SubTrigger/SubContent, Group, Portal)                                                                                              |                                                                                                                                                                                     |
| `field.tsx`          | `Field, FieldGroup, FieldSet, FieldLegend, FieldLabel, FieldTitle, FieldDescription, FieldError, FieldSeparator, FieldContent`                                                                                                                  | Form-field composition primitives; prefer these over ad-hoc label wrappers                                                                                                          |
| `form-section.tsx`   | `FormSection`                                                                                                                                                                                                                                   | **Custom (not upstream)** — card section wrapping `FieldGroup`; keep                                                                                                                |
| `input-group.tsx`    | `InputGroup, InputGroupInput, InputGroupTextarea, InputGroupAddon, InputGroupButton, InputGroupText`                                                                                                                                            |                                                                                                                                                                                     |
| `input.tsx`          | `Input`                                                                                                                                                                                                                                         |                                                                                                                                                                                     |
| `label.tsx`          | `Label`                                                                                                                                                                                                                                         | Radix `label` primitive                                                                                                                                                             |
| `popover.tsx`        | `Popover, PopoverTrigger, PopoverContent, PopoverAnchor, PopoverHeader, PopoverTitle, PopoverDescription`                                                                                                                                       |                                                                                                                                                                                     |
| `push-up-button.tsx` | `GsapArrowButton`                                                                                                                                                                                                                               | **Custom (not upstream)** — GSAP hover arrow button; keep                                                                                                                           |
| `radio-group.tsx`    | `RadioGroup, RadioGroupItem`                                                                                                                                                                                                                    |                                                                                                                                                                                     |
| `scroll-area.tsx`    | `ScrollArea, ScrollBar`                                                                                                                                                                                                                         |                                                                                                                                                                                     |
| `select.tsx`         | `Select, SelectTrigger, SelectValue, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectSeparator, SelectScrollUpButton, SelectScrollDownButton`                                                                                        |                                                                                                                                                                                     |
| `separator.tsx`      | `Separator`                                                                                                                                                                                                                                     |                                                                                                                                                                                     |
| `sheet.tsx`          | `Sheet, SheetTrigger, SheetClose, SheetContent, SheetHeader, SheetFooter, SheetTitle, SheetDescription`                                                                                                                                         | Dialog primitives with side variants                                                                                                                                                |
| `sidebar.tsx`        | `SidebarProvider, Sidebar, SidebarTrigger, SidebarRail, SidebarInset, SidebarHeader/Footer/Content, SidebarGroup(+Action/Label/Content), SidebarMenu(+Item/Button/Action/Badge/Sub/SubItem/SubButton/Skeleton), SidebarInput, SidebarSeparator` | Uses `@/hooks/use-mobile`; stock sidebar is `fixed inset-y-0 h-svh` — embed in a framed container with `collapsible="none"` for demos                                               |
| `skeleton.tsx`       | `Skeleton`                                                                                                                                                                                                                                      |                                                                                                                                                                                     |
| `sonner.tsx`         | `Toaster`                                                                                                                                                                                                                                       | Mounted once in `src/app/__root.tsx`; fire toasts with `import { toast } from "sonner"`                                                                                             |
| `tabs.tsx`           | `Tabs, TabsList, TabsTrigger, TabsContent, tabsListVariants`                                                                                                                                                                                    |                                                                                                                                                                                     |
| `textarea.tsx`       | `Textarea`                                                                                                                                                                                                                                      |                                                                                                                                                                                     |
| `tooltip.tsx`        | `TooltipProvider, Tooltip, TooltipTrigger, TooltipContent`                                                                                                                                                                                      | Wrap triggers in `TooltipProvider` (showcase wraps the whole page)                                                                                                                  |
| `view-header.tsx`    | `ViewHeader, ViewHeaderRow, ViewHeaderLeading, ViewHeaderMain`                                                                                                                                                                                  | **Custom (not upstream)** — page-header composition; keep                                                                                                                           |

Components **not** present (deleted Phase 7.1 as dead code; re-add via CLI
only if a real consumer appears): `aspect-ratio`, `breadcrumb`,
`collapsible`, `combobox`, `switch`, `table`, plus newer registry-only
items (accordion, alert, checkbox, command, context-menu, drawer, hover-card,
menubar, navigation-menu, pagination, progress, resizable, slider, toggle,
toggle-group, chart, datatable, etc.). If adding one, follow §4 and add a
showcase section.

## 4. Adding a new component

```bash
# Install (writes into src/components/ui per components.json aliases):
bunx shadcn@latest add <component-name>

# Then ALWAYS:
# 1. Re-apply FabLab styling conventions (see §5) to the generated file.
# 2. Add a demo section to src/app/index.tsx (the showcase).
# 3. Verify: bunx tsc --noEmit && bun run check && bun run build
```

Notes:

- The CLI may try to install per-package `@radix-ui/react-*` deps for some
  components. This repo uses the unified `radix-ui` package — after adding,
  rewrite imports to `radix-ui` (as the existing 27 files do) and remove any
  `@radix-ui/*` packages the CLI added, unless the component genuinely needs
  a non-Radix dep.
- New components must work with Tailwind v4 `@theme` tokens — no
  `tailwind.config.js` editing (config is CSS-first; `tailwind.config` in
  `components.json` is intentionally empty).
- Dark mode uses the `.dark` custom variant in `globals.css`; don't add a
  `dark:` class strategy change.

## 5. Styling conventions (FabLab design tokens — clean theme)

> **Supersedes the previous loud FabLab styling.** The old square-corner,
> 2px-black-border, hard-offset-shadow, `font-black uppercase` treatment is
> gone. The current conventions below come from the Figma FabLab design
> tokens (file `4KTk2VDFq6r4dwncAhAzD7`, pages “06 Tokens” + “09 Ops First
> Principles”) with one user override: Helvetica-style type (Inter), not
> Figma’s DM Sans. **Never run `shadcn add --overwrite` blindly** (§2) — it
> would replace this theme with stock radix-maia classes; port upstream
> behavior only and re-apply these conventions.

### 5.1 Color tokens (`src/app/globals.css`)

Semantic shadcn tokens map to FabLab hexes in `:root` / `.dark`:

| Token                                            | Light (`:root`) | Dark (`.dark`)        |
| ------------------------------------------------ | --------------- | --------------------- |
| `--background` (bg/default)                      | `#F4F6EC`       | `#302D43`             |
| `--foreground` (text/primary)                    | `#302D43`       | `#F4F6EC`             |
| `--card`, `--popover`                            | `#FFFFFF`       | `#37334C`             |
| `--card-foreground`, `--popover-foreground`      | `#302D43`       | `#F4F6EC`             |
| `--primary` (accent/primary)                     | `#9D1A58`       | `#9D1A58`             |
| `--primary-foreground`                           | `#F4F6EC`       | `#F4F6EC`             |
| `--secondary`, `--muted`, `--accent` (bg/subtle) | `#ECEAF1`       | `#37334C`             |
| `--secondary-foreground`, `--accent-foreground`  | `#302D43`       | `#F4F6EC`             |
| `--muted-foreground` (text/secondary)            | `#5A5770`       | `#9A97AB`             |
| `--destructive` (status/error)                   | `#C02A1A`       | `#E0584A`             |
| `--destructive-foreground`                       | `#F4F6EC`       | `#F4F6EC`             |
| `--border`, `--input`                            | `#DCD9E4`       | `#C9C6D9` / `#45415E` |
| `--ring` (focus/ring)                            | `#302D43`       | `#F4F6EC`             |
| `--sidebar` (bg/inverse navy)                    | `#302D43`       | `#2B2842`             |
| `--sidebar-foreground`                           | `#F4F6EC`       | `#F4F6EC`             |
| `--sidebar-primary`                              | `#9D1A58`       | `#9D1A58`             |
| `--sidebar-accent` (hover, derived)              | `#3B3752`       | `#37334C`             |
| `--sidebar-accent-foreground`                    | `#F4F6EC`       | `#F4F6EC`             |
| `--sidebar-border` (derived)                     | `#45415E`       | `#45415E`             |
| `--sidebar-ring`                                 | `#F4F6EC`       | `#F4F6EC`             |

- **Charts** (`--chart-1…5`, poster `content/*` colors, charts only):
  `#9D1A58`, `#1A7F52`, `#7AD8FF`, `#EBAA57`, `#B9A7FF` (`--chart-6` is a
  derived neutral `#5A5770` / `#9A97AB`).
- **Status colors** (reserved for status UI): success `#1A7F52`, error
  `#C02A1A`, warning text `#7A5200` on an `#EBAA57` tint, sky `#7AD8FF`.
  `badge.tsx` currently has **no** `success`/`warning`/`info` variants —
  don’t invent variant names; if one is ever added, map it to these tints.
- Legacy `--fab-*` tokens remain in `globals.css` for non-showcase app code;
  new showcase/UI work uses the semantic tokens above, not `bg-fab-*` classes.

### 5.2 Radius

- `--radius: 1rem` (16px) in `:root`; `--radius-sm: 0.5rem` (8px) for
  controls, `--radius-md/lg/xl/2xl/…` derive from `--radius` as before.
- Cards/dialogs/popovers/menus: `rounded-lg` (= 16px) with
  `border border-border`, no drop/hard shadows (`shadow-sm` at most).
- Inputs/textarea/select trigger/input-group: `rounded-sm` (8px),
  `border-input`, `bg-background`, focus `ring-2 ring-ring/30` style tokens.

### 5.3 Typography

- `--font-sans: "Inter", "Helvetica Neue", Helvetica, Arial, ui-sans-system,
  sans-serif` (Inter 400/500/600/700 loaded in `__root.tsx`).
- `--font-mono: "JetBrains Mono", ui-monospace, "SF Mono", Menlo, monospace`
  (JetBrains Mono 400/500).
- Headings: `font-medium` (never `font-black`), `tracking-tight`,
  sentence case. Buttons/badges: `font-medium`, normal case,
  `tracking-normal` (badges `text-xs`). No uppercase display type; the only
  tolerated uppercase is a pre-existing 12px muted mono micro-label.

### 5.4 Shape & emphasis

- **Buttons are pills** (`rounded-full`), **badges are pills**; sidebar menu
  items are pills with the active item `bg-background` (off-white) on the
  navy sidebar. Avatar is circular.
- No black borders, no hard offset shadows (`shadow-[…_#000]`), no hover
  translate/press effects. Quiet token borders (`border-border` /
  `border-input`) and `shadow-sm`-or-none on overlays.
- Variants: button `default` = `bg-primary`, `outline` = bordered
  transparent → `hover:bg-accent`, `secondary` = `bg-secondary`, `ghost` =
  `hover:bg-accent`, `destructive` = subtle `bg-destructive/10
  text-destructive`, `link` = underlined primary.
- **Composition:** prefer `Field*` primitives for forms, `InputGroup*` for
  adorned inputs, `buttonVariants` reuse via `asChild` for links styled as
  buttons. Use `cn()` from `@/lib/utils` for conditional classes.
- **Icons:** `lucide-react` only (`iconLibrary: lucide`).
- Keep `data-slot="…"` attributes — the showcase/tests/styles may key off them.

## 6. Updating existing components

1. Check versions: `bun outdated` (packages), `bunx shadcn@latest --version`
   (CLI; currently 4.24.1), `bun pm view radix-ui version`.
2. Fetch registry JSON for the component(s) in question (§2.1) and diff.
3. Port **behavior/API** deltas only; preserve FabLab classes (§5) and the
   unified `radix-ui` imports.
4. Run gates: `bunx tsc --noEmit`, `bun run check`, `bun run test:once`,
   `bun run build`; eyeball the component on `/` via `bun run dev`.
5. No component-file update is needed for CLI-only bumps.

## 7. Docs & registry links

- Component docs/examples: https://ui.shadcn.com/docs/components/radix/<name>
  (e.g. `.../radix/button`) and the v4 examples linked from each registry JSON.
- Registry item JSON (source of truth for generation):
  `https://ui.shadcn.com/r/styles/radix-maia/<name>.json`
- Theming (Tailwind v4): https://ui.shadcn.com/docs/theming
- CLI: https://ui.shadcn.com/docs/cli (`add`, `info`, `view`, `build`)
- Radix primitives: https://www.radix-ui.com/primitives

## 8. Pitfalls

- **Blind `--overwrite` destroys FabLab styling** (see §2). This is the #1 footgun.
- **Sidebar is viewport-fixed** (`fixed inset-y-0 h-svh`): page-level demos
  must frame it (`collapsible="none"` in a height-bounded container, as the
  showcase does); real app sidebars use it as the page shell via
  `SidebarProvider` + `SidebarInset`.
- **`Toaster` mounts once** in `__root.tsx`; don't mount another in pages.
  `Tooltip` needs a `TooltipProvider` ancestor.
- **Calendar styling** lives partly in `calendar.tsx` overrides + globals;
  check both before restyling day cells.
- **No `tailwind.config.js`**: v4 CSS-first. Theme edits go in
  `src/app/globals.css` (`@theme inline` tokens + `:root`/`.dark` values).
- **`radix-ui` unified package:** if the CLI adds `@radix-ui/react-*`, migrate
  imports back to `radix-ui` and drop the extra packages (§4).
- Dev server: `bunx vite dev --host` (port 3000); showcase at `/`, Vite
  debug/explorer at `/__debug` and `/cdn-cgi/local/explorer/api`.

## 9. Mobile verification (required for every UI change)

Per `docs/rules.md` §4.9: every frontend change ships with **both** desktop
and mobile (~390×844) verification — screenshots of each touched page/state
plus interaction checks (sidebar sheet open/close, collapse trigger,
dialog degrade, menus). Watch specifically for: horizontal page overflow,
table overflow escaping its card, sheet/dialog white-border or rounded-
corner artifacts against the scrim, stray scrollbars on navy rails
(`no-scrollbar` must win over the layered global scrollbar rules), and
tap targets < 44px. When the available browser tooling cannot emulate a
390px viewport, do a responsive code audit (breakpoints, `min-w-0`,
`overflow-x-auto` table wrappers, sheet widths) and state that limitation
in the summary instead of skipping mobile silently.
