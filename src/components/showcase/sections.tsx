import type { ComponentType } from "react";
import * as basics from "./demos-basics";
import * as overlays from "./demos-overlays";
import { SidebarDemo } from "./demos-sidebar";

export type ShowcaseSectionDefinition = {
  id: string;
  name: string;
  path: string;
  description: string;
  component: ComponentType;
};

const COMPONENTS: Record<string, ComponentType> = {
  ...basics,
  ...overlays,
  SidebarDemo,
};

const SECTION_ROWS = [
  "button|Button|Variants, sizes, disabled state, and asChild composition.",
  "badge|Badge|All badge variants, plus asChild rendering a link.",
  "avatar|Avatar|Fallback initials at every size, presence badge, and a stacked group with count.",
  "card|Card|Full composition: CardHeader, CardTitle, CardDescription, CardAction, CardContent, CardFooter.",
  "input|Input|Controlled text input with a live value readout.",
  "textarea|Textarea|Multi-line input with a character count.",
  "label|Label|Labels bound to inputs via htmlFor, including a checkbox row.",
  "field|Field|Field, FieldLabel, FieldDescription, FieldError, FieldSeparator, and horizontal orientation.",
  "input-group|Input Group|InputGroup with inline addons, adornment text, a button addon, and a textarea variant.",
  "select|Select|Grouped items with a placeholder, a disabled item, and a controlled value.",
  "radio-group|Radio Group|Controlled radio group with labelled options.",
  "calendar|Calendar|Single-date picker with selected-date state (react-day-picker under the hood).",
  "popover|Popover|A date-picker popover and a simple informational popover.",
  "tooltip|Tooltip|Hover/focus tooltips on buttons, wrapped in TooltipProvider.",
  "dropdown-menu|Dropdown Menu|Labelled menu with shortcuts, separator, a checkbox item, and a destructive item.",
  "dialog|Dialog|Modal dialog with header, description, fields, and footer actions.",
  "alert-dialog|Alert Dialog|Confirmation dialog; the outcome is reported back to the page.",
  "sheet|Sheet|Slide-over panels from every edge.",
  "tabs|Tabs|Three tab panels with triggers and content.",
  "scroll-area|Scroll Area|Fixed-height vertical scrolling plus a horizontal strip with a ScrollBar.",
  "separator|Separator|Horizontal and vertical dividers.",
  "skeleton|Skeleton|Loading placeholders you can toggle against real content.",
  "sonner|Sonner (Toaster)|Toast notifications via toast() from sonner; the Toaster itself lives in __root.",
  "sidebar|Sidebar|Framed mini-app: SidebarProvider, Sidebar with header/input/group/menu/footer, and a content area with trigger (this page itself uses SidebarInset as its main landmark). Click items to swap inset content; the trigger collapses to icons with tooltips inside the frame.",
];

const pascal = (id: string) =>
  id
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");

const componentFor = (id: string): ComponentType => {
  const Component = COMPONENTS[`${pascal(id)}Demo`];
  if (!Component) throw new Error(`Missing showcase demo for ${id}`);
  return Component;
};

export const SECTIONS: Array<ShowcaseSectionDefinition> = SECTION_ROWS.map(
  (row) => {
    const [id = "", name = "", description = ""] = row.split("|");
    return {
      id,
      name,
      path: id,
      description,
      component: componentFor(id),
    };
  },
);
