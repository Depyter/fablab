import type { LucideIcon } from "lucide-react";
import {
  Calendar as CalendarIcon,
  Home,
  Inbox,
  Settings,
  Users,
} from "lucide-react";
import { useState } from "react";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInput,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar";

const SIDEBAR_DEMO_OVERVIEW = {
  description:
    "Your FabLab at a glance — upcoming bookings, holds, and anything waiting on you.",
  lines: ["2 upcoming bookings today", "1 booking needs payment verification"],
};

const SIDEBAR_DEMO_PAGES: Record<
  string,
  { description: string; lines: Array<string> }
> = {
  Overview: SIDEBAR_DEMO_OVERVIEW,
  Bookings: {
    description:
      "Reserved machines and workshop seats, from holds awaiting payment to confirmed slots.",
    lines: ["Laser cutter — today 14:00", "Intro workshop — tomorrow 10:00"],
  },
  Inbox: {
    description:
      "Messages from the FabLab team about your bookings, files, and project visits.",
    lines: ["3 unread booking updates", "1 reply about your mug glazing"],
  },
  Team: {
    description: "The makers, staff, and operators you share projects with.",
    lines: ["Juan Dela Cruz — Maker", "FabLab staff — Operators"],
  },
  Settings: {
    description:
      "Profile, notifications, and workspace preferences for this demo account.",
    lines: ["Notifications on", "Theme follows system"],
  },
};

type SidebarDemoItem = {
  label: string;
  icon: LucideIcon;
  badge?: string;
};

const SIDEBAR_DEMO_ITEMS: Array<SidebarDemoItem> = [
  { label: "Overview", icon: Home },
  { label: "Bookings", icon: CalendarIcon, badge: "3" },
  { label: "Inbox", icon: Inbox, badge: "12" },
  { label: "Team", icon: Users },
  { label: "Settings", icon: Settings },
];

function SidebarDemoMenu({
  items,
  active,
  onSelect,
}: {
  items: Array<SidebarDemoItem>;
  active: string;
  onSelect: (label: string) => void;
}) {
  const { isMobile, setOpenMobile } = useSidebar();
  return (
    <SidebarMenu>
      {items.map((item) => (
        <SidebarMenuItem key={item.label}>
          <SidebarMenuButton
            type="button"
            isActive={active === item.label}
            tooltip={item.label}
            onClick={() => {
              onSelect(item.label);
              if (isMobile) setOpenMobile(false);
            }}
          >
            <item.icon />
            <span>{item.label}</span>
          </SidebarMenuButton>
          {item.badge ? (
            <SidebarMenuBadge>{item.badge}</SidebarMenuBadge>
          ) : null}
        </SidebarMenuItem>
      ))}
    </SidebarMenu>
  );
}

export function SidebarDemo() {
  const [active, setActive] = useState("Overview");
  const page = SIDEBAR_DEMO_PAGES[active] ?? SIDEBAR_DEMO_OVERVIEW;
  return (
    <div className="grid gap-3">
      <div className="h-[420px] overflow-hidden rounded-2xl border border-border">
        <SidebarProvider className="h-full min-h-0">
          {/*
            Stock Sidebar renders a fixed, full-viewport container on desktop.
            Inside this 420px frame, override it in-flow: cn/tailwind-merge lets
            these later classes win over `fixed inset-y-0 h-svh`, while the
            --sidebar-width / --sidebar-width-icon vars still drive icon mode.
          */}
          <Sidebar collapsible="icon" className="relative inset-y-auto h-full">
            <SidebarHeader>
              <div className="flex items-center gap-2 px-2 py-1 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0">
                <Avatar size="sm">
                  <AvatarFallback>FL</AvatarFallback>
                </Avatar>
                <span className="font-medium tracking-tight group-data-[collapsible=icon]:hidden">
                  FabLab
                </span>
              </div>
              <div className="group-data-[collapsible=icon]:hidden">
                <SidebarInput
                  aria-label="Search demo sidebar"
                  placeholder="Search…"
                />
              </div>
            </SidebarHeader>
            <SidebarContent>
              <SidebarGroup>
                <SidebarGroupLabel>General</SidebarGroupLabel>
                <SidebarGroupContent>
                  <SidebarDemoMenu
                    items={SIDEBAR_DEMO_ITEMS}
                    active={active}
                    onSelect={setActive}
                  />
                </SidebarGroupContent>
              </SidebarGroup>
            </SidebarContent>
            <SidebarFooter>
              <div className="flex items-center gap-2 px-2 py-1 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0">
                <Avatar size="sm">
                  <AvatarFallback>JD</AvatarFallback>
                </Avatar>
                <div className="grid text-xs group-data-[collapsible=icon]:hidden">
                  <span className="font-medium">Juan Dela Cruz</span>
                  <span className="text-sidebar-foreground/70">Maker</span>
                </div>
              </div>
            </SidebarFooter>
          </Sidebar>
          <div className="relative flex w-full min-w-0 flex-1 flex-col bg-background">
            <header className="flex items-center gap-2 border-b p-3">
              <SidebarTrigger aria-label="Toggle demo sidebar" />
              <span className="font-medium">{active}</span>
            </header>
            <div className="grid gap-3 p-4">
              <p className="text-sm text-muted-foreground">
                {page.description}
              </p>
              <ul className="grid gap-2">
                {page.lines.map((line) => (
                  <li
                    key={line}
                    className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm"
                  >
                    {line}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </SidebarProvider>
      </div>
      <p className="text-sm text-muted-foreground">
        Click a menu item to swap the inset content. On desktop the trigger
        collapses the sidebar to icons; on mobile it opens the sidebar as a
        sheet.
      </p>
    </div>
  );
}
