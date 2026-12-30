import type { ComponentType } from "react";
import {
  AvatarDemo,
  BadgeDemo,
  ButtonDemo,
  CardDemo,
  FieldDemo,
  InputDemo,
  InputGroupDemo,
  LabelDemo,
  RadioGroupDemo,
  SelectDemo,
  TextareaDemo,
} from "./demos-basics";
import {
  AlertDialogDemo,
  CalendarDemo,
  DialogDemo,
  DropdownMenuDemo,
  PopoverDemo,
  ScrollAreaDemo,
  SeparatorDemo,
  SheetDemo,
  SkeletonDemo,
  SonnerDemo,
  TabsDemo,
  TooltipDemo,
} from "./demos-overlays";
import { SidebarDemo } from "./demos-sidebar";

export type ShowcaseSectionDefinition = {
  id: string;
  name: string;
  path: string;
  description: string;
  component: ComponentType;
};

export const SECTIONS: Array<ShowcaseSectionDefinition> = [
  {
    id: "button",
    name: "Button",
    path: "button",
    description: "Variants, sizes, disabled state, and asChild composition.",
    component: ButtonDemo,
  },
  {
    id: "badge",
    name: "Badge",
    path: "badge",
    description: "All badge variants, plus asChild rendering a link.",
    component: BadgeDemo,
  },
  {
    id: "avatar",
    name: "Avatar",
    path: "avatar",
    description:
      "Fallback initials at every size, presence badge, and a stacked group with count.",
    component: AvatarDemo,
  },
  {
    id: "card",
    name: "Card",
    path: "card",
    description:
      "Full composition: CardHeader, CardTitle, CardDescription, CardAction, CardContent, CardFooter.",
    component: CardDemo,
  },
  {
    id: "input",
    name: "Input",
    path: "input",
    description: "Controlled text input with a live value readout.",
    component: InputDemo,
  },
  {
    id: "textarea",
    name: "Textarea",
    path: "textarea",
    description: "Multi-line input with a character count.",
    component: TextareaDemo,
  },
  {
    id: "label",
    name: "Label",
    path: "label",
    description:
      "Labels bound to inputs via htmlFor, including a checkbox row.",
    component: LabelDemo,
  },
  {
    id: "field",
    name: "Field",
    path: "field",
    description:
      "Field, FieldLabel, FieldDescription, FieldError, FieldSeparator, and horizontal orientation.",
    component: FieldDemo,
  },
  {
    id: "input-group",
    name: "Input Group",
    path: "input-group",
    description:
      "InputGroup with inline addons, adornment text, a button addon, and a textarea variant.",
    component: InputGroupDemo,
  },
  {
    id: "select",
    name: "Select",
    path: "select",
    description:
      "Grouped items with a placeholder, a disabled item, and a controlled value.",
    component: SelectDemo,
  },
  {
    id: "radio-group",
    name: "Radio Group",
    path: "radio-group",
    description: "Controlled radio group with labelled options.",
    component: RadioGroupDemo,
  },
  {
    id: "calendar",
    name: "Calendar",
    path: "calendar",
    description:
      "Single-date picker with selected-date state (react-day-picker under the hood).",
    component: CalendarDemo,
  },
  {
    id: "popover",
    name: "Popover",
    path: "popover",
    description: "A date-picker popover and a simple informational popover.",
    component: PopoverDemo,
  },
  {
    id: "tooltip",
    name: "Tooltip",
    path: "tooltip",
    description: "Hover/focus tooltips on buttons, wrapped in TooltipProvider.",
    component: TooltipDemo,
  },
  {
    id: "dropdown-menu",
    name: "Dropdown Menu",
    path: "dropdown-menu",
    description:
      "Labelled menu with shortcuts, separator, a checkbox item, and a destructive item.",
    component: DropdownMenuDemo,
  },
  {
    id: "dialog",
    name: "Dialog",
    path: "dialog",
    description:
      "Modal dialog with header, description, fields, and footer actions.",
    component: DialogDemo,
  },
  {
    id: "alert-dialog",
    name: "Alert Dialog",
    path: "alert-dialog",
    description:
      "Confirmation dialog; the outcome is reported back to the page.",
    component: AlertDialogDemo,
  },
  {
    id: "sheet",
    name: "Sheet",
    path: "sheet",
    description: "Slide-over panels from every edge.",
    component: SheetDemo,
  },
  {
    id: "tabs",
    name: "Tabs",
    path: "tabs",
    description: "Three tab panels with triggers and content.",
    component: TabsDemo,
  },
  {
    id: "scroll-area",
    name: "Scroll Area",
    path: "scroll-area",
    description:
      "Fixed-height vertical scrolling plus a horizontal strip with a ScrollBar.",
    component: ScrollAreaDemo,
  },
  {
    id: "separator",
    name: "Separator",
    path: "separator",
    description: "Horizontal and vertical dividers.",
    component: SeparatorDemo,
  },
  {
    id: "skeleton",
    name: "Skeleton",
    path: "skeleton",
    description: "Loading placeholders you can toggle against real content.",
    component: SkeletonDemo,
  },
  {
    id: "sonner",
    name: "Sonner (Toaster)",
    path: "sonner",
    description:
      "Toast notifications via toast() from sonner; the Toaster itself lives in __root.",
    component: SonnerDemo,
  },
  {
    id: "sidebar",
    name: "Sidebar",
    path: "sidebar",
    description:
      "Framed mini-app: SidebarProvider, Sidebar with header/input/group/menu/footer, and a content area with trigger (this page itself uses SidebarInset as its main landmark). Click items to swap inset content; the trigger collapses to icons with tooltips inside the frame.",
    component: SidebarDemo,
  },
];
