import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import {
  createFileRoute,
  Link,
  Outlet,
  useRouterState,
} from "@tanstack/react-router";
import type { LucideIcon } from "lucide-react";
import {
  CalendarCheck,
  CalendarDays,
  FolderOpen,
  Inbox,
  LogOut,
  MessagesSquare,
  Settings,
  Shapes,
  Users,
  Wallet,
} from "lucide-react";
import { useState } from "react";
import { initialsOf } from "@/components/admin/shared/format";
import { SignInPanel } from "@/components/admin/shell/sign-in-panel";
import {
  signOutAndReload,
  UserSettingsDialog,
} from "@/components/admin/shell/user-settings-dialog";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar";
import { Skeleton } from "@/components/ui/skeleton";
import { authClient } from "@/lib/auth-client";

export const Route = createFileRoute("/admin")({
  head: () => ({
    meta: [{ title: "Admin · FabLab" }],
  }),
  component: AdminLayout,
});

type NavItem = {
  label: string;
  icon: LucideIcon;
  /** Typed TanStack route so links preload (viewport) like any other Link. */
  to:
    | "/admin/today"
    | "/admin/chat"
    | "/admin/calendar"
    | "/admin/bookings"
    | "/admin/catalogue"
    | "/admin/people"
    | "/admin/money"
    | "/admin/files"
    | "/admin/settings";
};

const NAV_ITEMS: Array<NavItem> = [
  { label: "Today", to: "/admin/today", icon: Inbox },
  { label: "Chat", to: "/admin/chat", icon: MessagesSquare },
  { label: "Calendar", to: "/admin/calendar", icon: CalendarDays },
  { label: "Bookings", to: "/admin/bookings", icon: CalendarCheck },
  { label: "Catalogue", to: "/admin/catalogue", icon: Shapes },
  { label: "People", to: "/admin/people", icon: Users },
  { label: "Money", to: "/admin/money", icon: Wallet },
  { label: "Files", to: "/admin/files", icon: FolderOpen },
  { label: "Settings", to: "/admin/settings", icon: Settings },
];

function isNavActive(item: NavItem, pathname: string): boolean {
  if (item.to === "/admin/today") {
    return pathname === "/admin/today" || pathname === "/admin";
  }
  return pathname === item.to || pathname.startsWith(`${item.to}/`);
}

function navLabelForPath(pathname: string): string {
  if (pathname.startsWith("/admin/bookings/")) return "Booking";
  const item = NAV_ITEMS.find((entry) => isNavActive(entry, pathname));
  return item?.label ?? "Admin";
}

function AccessDeniedPanel() {
  return (
    <div className="flex min-h-svh items-center justify-center bg-background p-4">
      <div className="grid w-full max-w-sm gap-3 rounded-2xl border border-border bg-card p-6 text-center">
        <h1 className="text-xl font-semibold tracking-tight">
          No admin access
        </h1>
        <p className="text-sm text-muted-foreground">
          The admin dashboard is for FabLab staff, owners and admins. Your
          account is a member account, or it doesn&apos;t belong to an
          organization yet — ask an organization admin to invite you with a
          staff role.
        </p>
        <div className="flex flex-wrap justify-center gap-2">
          <Button variant="outline" asChild>
            <a href="/">Go to showcase</a>
          </Button>
          <Button
            type="button"
            onClick={() => {
              void signOutAndReload();
            }}
          >
            <LogOut /> Sign out
          </Button>
        </div>
      </div>
    </div>
  );
}

function SuspendedPanel() {
  return (
    <div className="flex min-h-svh items-center justify-center bg-background p-4">
      <div className="grid w-full max-w-sm gap-3 rounded-2xl border border-border bg-card p-6 text-center">
        <h1 className="text-xl font-semibold tracking-tight">
          Account suspended
        </h1>
        <p className="text-sm text-muted-foreground">
          Your FabLab account is suspended, so the admin dashboard can&apos;t
          open. If you think this is a mistake, contact a FabLab administrator.
        </p>
        <div className="flex justify-center">
          <Button
            type="button"
            onClick={() => {
              void signOutAndReload();
            }}
          >
            <LogOut /> Sign out
          </Button>
        </div>
      </div>
    </div>
  );
}

function AdminNav({
  todayBadge,
  chatBadge,
}: {
  todayBadge?: string;
  chatBadge?: string;
}) {
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const { isMobile, setOpenMobile } = useSidebar();

  const closeOnMobile = () => {
    if (isMobile) setOpenMobile(false);
  };

  return (
    <SidebarMenu>
      {NAV_ITEMS.map((item) => {
        const active = isNavActive(item, pathname);
        const badge =
          item.to === "/admin/today"
            ? todayBadge
            : item.to === "/admin/chat"
              ? chatBadge
              : undefined;
        const inner = (
          <>
            <item.icon />
            <span>{item.label}</span>
          </>
        );
        return (
          <SidebarMenuItem key={item.label}>
            <SidebarMenuButton asChild isActive={active} tooltip={item.label}>
              <Link
                to={item.to}
                aria-current={active || undefined}
                onClick={closeOnMobile}
              >
                {inner}
              </Link>
            </SidebarMenuButton>
            {badge ? <SidebarMenuBadge>{badge}</SidebarMenuBadge> : null}
          </SidebarMenuItem>
        );
      })}
    </SidebarMenu>
  );
}

function AdminLayout() {
  const [userSettingsOpen, setUserSettingsOpen] = useState(false);
  const currentPathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  // Gate on the Better Auth session first: Convex queries stay pending
  // indefinitely when there is no signed-in session (expectAuth client),
  // so signed-out visitors must not wait on getMyProfile to see sign-in.
  const session = authClient.useSession();
  const profileQuery = useQuery({
    ...convexQuery(api.identity.profiles.getMyProfile, {}),
    retry: false,
  });
  // Quiet by default: the badge only renders when the staff inbox has
  // decisions, unverified money, or pending approvals waiting.
  const inboxQuery = useQuery({
    ...convexQuery(api.admin.inbox.getStaffInbox, {}),
    retry: false,
  });
  const chatUnreadQuery = useQuery({
    ...convexQuery(api.comms.chat.listConversations, {}),
    retry: false,
  });

  if (!session.isPending && !session.data?.user) {
    return (
      <SignInPanel reason="Sign in with a FabLab staff account to open the admin dashboard." />
    );
  }

  if (session.isPending || profileQuery.isPending) {
    return (
      <div className="flex min-h-svh items-center justify-center bg-background p-4">
        <div className="grid w-full max-w-sm gap-4">
          <div className="flex items-center gap-3">
            <Skeleton className="size-12 rounded-full" />
            <div className="grid flex-1 gap-2">
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-3 w-1/3" />
            </div>
          </div>
          <Skeleton className="h-40 rounded-2xl" />
          <Skeleton className="h-10 rounded-full" />
        </div>
      </div>
    );
  }

  const profileErrorMessage =
    profileQuery.error instanceof Error ? profileQuery.error.message : "";
  if (profileQuery.isError && /suspend/i.test(profileErrorMessage)) {
    return <SuspendedPanel />;
  }

  if (profileQuery.isError || !profileQuery.data) {
    return (
      <SignInPanel reason="Sign in with a FabLab staff account to open the admin dashboard." />
    );
  }

  const profile = profileQuery.data;
  const isPlatformAdmin = (profile.privileges ?? []).includes("platform.admin");
  const isStaffTier =
    isPlatformAdmin ||
    profile.orgRole === "owner" ||
    profile.orgRole === "admin" ||
    profile.orgRole === "staff";
  if (!isStaffTier || !profile.defaultOrganizationId) {
    return <AccessDeniedPanel />;
  }

  const roleCaption = (
    profile.orgRole ??
    profile.role ??
    "member"
  ).toUpperCase();
  const badgeSum = inboxQuery.data
    ? inboxQuery.data.decisions.length +
      inboxQuery.data.moneyToVerify.length +
      inboxQuery.data.pendingApprovals.length +
      inboxQuery.data.expiringIntents.length
    : undefined;
  const todayBadge =
    badgeSum === undefined
      ? undefined
      : badgeSum >= 75
        ? "75+"
        : badgeSum > 0
          ? String(badgeSum)
          : undefined;
  const chatUnread = chatUnreadQuery.data?.reduce(
    (sum, conversation) => sum + conversation.unreadCount,
    0,
  );
  const chatBadge =
    chatUnread === undefined
      ? undefined
      : chatUnread >= 75
        ? "75+"
        : chatUnread > 0
          ? String(chatUnread)
          : undefined;

  const isChatRoute =
    currentPathname === "/admin/chat" ||
    currentPathname.startsWith("/admin/chat/");
  const isEdgeToEdge = currentPathname === "/admin/calendar" || isChatRoute;

  return (
    <SidebarProvider>
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[100] focus:rounded-full focus:border focus:border-input focus:bg-card focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-foreground focus:shadow-lg"
      >
        Skip to content
      </a>
      <Sidebar collapsible="icon">
        <SidebarHeader className="px-3 pt-3 pb-1">
          <div className="flex items-center gap-2 group-data-[collapsible=icon]:justify-center">
            <Avatar size="sm" className="group-data-[collapsible=icon]:hidden">
              <AvatarFallback className="bg-primary text-xs font-semibold tracking-wide text-primary-foreground">
                FL
              </AvatarFallback>
            </Avatar>
            <div className="grid min-w-0 flex-1 leading-tight group-data-[collapsible=icon]:hidden">
              <span className="truncate text-[15px] font-medium tracking-tight">
                FabLab
              </span>
            </div>
            <SidebarTrigger aria-label="Collapse or expand sidebar" />
          </div>
        </SidebarHeader>
        <SidebarContent>
          <SidebarGroup>
            <SidebarGroupContent>
              <AdminNav todayBadge={todayBadge} chatBadge={chatBadge} />
            </SidebarGroupContent>
          </SidebarGroup>
        </SidebarContent>
        <SidebarFooter className="px-3 pb-3">
          <button
            type="button"
            aria-haspopup="dialog"
            aria-label="User settings"
            title="User settings"
            onClick={() => setUserSettingsOpen(true)}
            className="flex min-h-11 w-full cursor-pointer items-center gap-2.5 rounded-2xl px-2 py-1.5 text-left transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring focus-visible:outline-none sm:min-h-9 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0"
          >
            <Avatar size="sm">
              {profile.profilePicUrl ? (
                <AvatarImage src={profile.profilePicUrl} alt={profile.name} />
              ) : null}
              <AvatarFallback className="bg-primary text-xs font-semibold text-primary-foreground">
                {initialsOf(profile.name)}
              </AvatarFallback>
            </Avatar>
            <div className="grid min-w-0 flex-1 leading-tight group-data-[collapsible=icon]:hidden">
              <span className="truncate text-sm font-medium">
                {profile.name}
              </span>
              <span className="mt-0.5 text-xs tracking-wide text-sidebar-foreground/70">
                {roleCaption}
              </span>
            </div>
            <Settings
              aria-hidden="true"
              className="size-4 shrink-0 text-sidebar-foreground/70 group-data-[collapsible=icon]:hidden"
            />
          </button>
        </SidebarFooter>
        <SidebarRail />
      </Sidebar>
      <SidebarInset id="main-content" tabIndex={-1} className="min-w-0">
        {!isChatRoute ? (
          <header className="sticky top-0 z-20 flex h-14 items-center gap-1 border-b border-border bg-background/95 px-2 backdrop-blur md:hidden">
            <SidebarTrigger size="icon" aria-label="Open navigation" />
            <span className="ml-1 text-[15px] font-semibold tracking-tight">
              FabLab
            </span>
            <span aria-hidden="true" className="mx-1 text-muted-foreground">
              /
            </span>
            <span className="min-w-0 truncate text-sm text-muted-foreground">
              {navLabelForPath(currentPathname)}
            </span>
            <div className="ml-auto flex items-center gap-1">
              <button
                type="button"
                aria-haspopup="dialog"
                aria-label="User settings"
                title="User settings"
                onClick={() => setUserSettingsOpen(true)}
                className="flex size-11 cursor-pointer items-center justify-center rounded-full transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <Avatar size="sm">
                  {profile.profilePicUrl ? (
                    <AvatarImage
                      src={profile.profilePicUrl}
                      alt={profile.name}
                    />
                  ) : null}
                  <AvatarFallback className="bg-primary text-xs font-semibold text-primary-foreground">
                    {initialsOf(profile.name)}
                  </AvatarFallback>
                </Avatar>
              </button>
            </div>
          </header>
        ) : null}
        <div
          className={
            isEdgeToEdge
              ? "min-w-0"
              : "mx-auto w-full max-w-screen-2xl px-4 py-5 sm:px-6 sm:py-6"
          }
        >
          <Outlet />
        </div>
      </SidebarInset>
      <UserSettingsDialog
        open={userSettingsOpen}
        onOpenChange={setUserSettingsOpen}
        profile={profile}
      />
    </SidebarProvider>
  );
}
