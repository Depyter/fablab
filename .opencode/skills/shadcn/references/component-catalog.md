# Stock shadcn components catalog (`src/components/ui/`, 24 files)

All are stock radix-maia registry outputs (no local restyling); all are
demoed on the showcase page (`src/app/index.tsx`, route `/`) and import
`cn` from the `cn` package, Radix primitives from `radix-ui`, icons from
`lucide-react`.

| File                | Notes                                                                                                                                           |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `alert-dialog.tsx`  | `AlertDialog*`                                                                                                                                  |
| `avatar.tsx`        | `Avatar, AvatarImage, AvatarFallback, AvatarBadge, AvatarGroup, AvatarGroupCount`                                                               |
| `badge.tsx`         | `Badge, badgeVariants` — variants: default, outline, secondary, ghost, destructive, link                                                        |
| `button.tsx`        | `Button, buttonVariants` — variants: default, outline, secondary, ghost, destructive, link; sizes xs/sm/default/lg/icon/icon-xs/icon-sm/icon-lg |
| `calendar.tsx`      | `Calendar, CalendarDayButton` (react-day-picker)                                                                                                |
| `card.tsx`          | `Card, CardHeader, CardTitle, CardDescription, CardAction, CardContent, CardFooter`                                                             |
| `dialog.tsx`        | `Dialog*`                                                                                                                                       |
| `dropdown-menu.tsx` | `DropdownMenu*`                                                                                                                                 |
| `field.tsx`         | `Field, FieldGroup, FieldSet, FieldLegend, FieldLabel, FieldTitle, FieldDescription, FieldError, FieldSeparator, FieldContent`                  |
| `input-group.tsx`   | `InputGroup*`                                                                                                                                   |
| `input.tsx`         | `Input`                                                                                                                                         |
| `label.tsx`         | `Label`                                                                                                                                         |
| `popover.tsx`       | `Popover*`                                                                                                                                      |
| `radio-group.tsx`   | `RadioGroup, RadioGroupItem`                                                                                                                    |
| `scroll-area.tsx`   | `ScrollArea, ScrollBar`                                                                                                                         |
| `select.tsx`        | `Select*`                                                                                                                                       |
| `separator.tsx`     | `Separator`                                                                                                                                     |
| `sheet.tsx`         | `Sheet*`                                                                                                                                        |
| `sidebar.tsx`       | `Sidebar*` (uses `@/hooks/use-mobile`; `SidebarInset` renders `<main>`)                                                                         |
| `skeleton.tsx`      | `Skeleton`                                                                                                                                      |
| `sonner.tsx`        | `Toaster` (next-themes)                                                                                                                         |
| `tabs.tsx`          | `Tabs, TabsList, TabsTrigger, TabsContent`                                                                                                      |
| `textarea.tsx`      | `Textarea`                                                                                                                                      |
| `tooltip.tsx`       | `Tooltip*` (needs `TooltipProvider`)                                                                                                            |

Removed non-upstream files: `form-section.tsx`, `view-header.tsx`,
`push-up-button.tsx` (use stock `Card`/`Field`/`Button` instead).
