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
  Settings,
  Shapes,
  Users,
  Wallet,
} from "lucide-react";
import { toast } from "sonner";
import { initialsOf } from "@/components/admin/shared/format";
import { SignInPanel } from "@/components/admin/shell/sign-in-panel";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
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
  component: AdminLayout,
});

type NavItem = {
  label: string;
  href: string;
  icon: LucideIcon;
  /** TanStack typed route for pages owned by this shell; siblings use hrefs. */
  typedTo?: "/admin/today" | "/admin/bookings";
};

const NAV_ITEMS: Array<NavItem> = [
  {
    label: "Today",
    href: "/admin/today",
    icon: Inbox,
    typedTo: "/admin/today",
  },
  { label: "Calendar", href: "/admin/calendar", icon: CalendarDays },
  {
    label: "Bookings",
    href: "/admin/bookings",
    icon: CalendarCheck,
    typedTo: "/admin/bookings",
  },
  { label: "Catalogue", href: "/admin/catalogue", icon: Shapes },
  { label: "People", href: "/admin/people", icon: Users },
  { label: "Money", href: "/admin/money", icon: Wallet },
  { label: "Files", href: "/admin/files", icon: FolderOpen },
  { label: "Settings", href: "/admin/settings", icon: Settings },
];

function pageTitleFor(pathname: string): string {
  if (pathname.startsWith("/admin/bookings/")) return "Booking";
  if (pathname.startsWith("/admin/bookings")) return "Bookings";
  if (pathname.startsWith("/admin/calendar")) return "Calendar";
  if (pathname.startsWith("/admin/catalogue")) return "Catalogue";
  if (pathname.startsWith("/admin/people")) return "People";
  if (pathname.startsWith("/admin/money")) return "Money";
  if (pathname.startsWith("/admin/files")) return "Files";
  if (pathname.startsWith("/admin/settings")) return "Settings";
  return "Today";
}

function isNavActive(item: NavItem, pathname: string): boolean {
  if (item.href === "/admin/today") {
    return pathname === "/admin/today" || pathname === "/admin";
  }
  return pathname === item.href || pathname.startsWith(`${item.href}/`);
}

async function handleSignOut() {
  try {
    const result = await authClient.signOut();
    if (result.error) {
      toast.error("Couldn't sign out. Please try again.");
      return;
    }
    window.location.reload();
  } catch {
    toast.error("Couldn't sign out. Please try again.");
  }
}

function AccessDeniedPanel() {
  return (
    <div className="flex min-h-svh items-center justify-center bg-background p-4">
      <div className="grid w-full max-w-sm gap-4 rounded-2xl border border-border bg-card p-6 text-center">
        <h1 className="text-xl font-medium tracking-tight">No admin access</h1>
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
              void handleSignOut();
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
      <div className="grid w-full max-w-sm gap-4 rounded-2xl border border-border bg-card p-6 text-center">
        <h1 className="text-xl font-medium tracking-tight">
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
              void handleSignOut();
            }}
          >
            <LogOut /> Sign out
          </Button>
        </div>
      </div>
    </div>
  );
}

function AdminNav({ todayBadge }: { todayBadge?: string }) {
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
        const badge = item.href === "/admin/today" ? todayBadge : undefined;
        const inner = (
          <>
            <item.icon />
            <span>{item.label}</span>
          </>
        );
        return (
          <SidebarMenuItem key={item.label}>
            <SidebarMenuButton asChild isActive={active} tooltip={item.label}>
              {item.typedTo ? (
                <Link
                  to={item.typedTo}
                  aria-current={active || undefined}
                  onClick={closeOnMobile}
                >
                  {inner}
                </Link>
              ) : (
                <a
                  href={item.href}
                  aria-current={active || undefined}
                  onClick={closeOnMobile}
                >
                  {inner}
                </a>
              )}
            </SidebarMenuButton>
            {badge ? <SidebarMenuBadge>{badge}</SidebarMenuBadge> : null}
          </SidebarMenuItem>
        );
      })}
    </SidebarMenu>
  );
}

function AdminLayout() {
  const pathname = useRouterState({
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
      inboxQuery.data.pendingApprovals.length
    : undefined;
  const todayBadge =
    badgeSum === undefined
      ? undefined
      : badgeSum >= 75
        ? "75+"
        : badgeSum > 0
          ? String(badgeSum)
          : undefined;

  return (
    <SidebarProvider>
      <Sidebar collapsible="icon">
        <SidebarHeader>
          <div className="flex items-center gap-2 px-2 py-1 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0">
            <Avatar size="sm">
              <AvatarFallback className="bg-sidebar-primary text-sidebar-primary-foreground">
                FL
              </AvatarFallback>
            </Avatar>
            <div className="grid group-data-[collapsible=icon]:hidden">
              <span className="font-medium tracking-tight">FabLab</span>
              <span className="font-mono text-[10px] tracking-widest text-sidebar-foreground/70">
                MAIN LAB · STAFF
              </span>
            </div>
          </div>
        </SidebarHeader>
        <SidebarContent>
          <SidebarGroup>
            <SidebarGroupLabel>Admin</SidebarGroupLabel>
            <SidebarGroupContent>
              <AdminNav todayBadge={todayBadge} />
            </SidebarGroupContent>
          </SidebarGroup>
        </SidebarContent>
        <SidebarFooter>
          <div className="flex items-center gap-2 px-2 py-1 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0">
            <Avatar size="sm">
              {profile.profilePicUrl ? (
                <AvatarImage src={profile.profilePicUrl} alt={profile.name} />
              ) : null}
              <AvatarFallback>{initialsOf(profile.name)}</AvatarFallback>
            </Avatar>
            <div className="grid min-w-0 flex-1 group-data-[collapsible=icon]:hidden">
              <span className="truncate text-sm font-medium">
                {profile.name}
              </span>
              <span className="font-mono text-[10px] tracking-widest text-sidebar-foreground/70">
                {roleCaption}
              </span>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Sign out"
              title="Sign out"
              className="text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground group-data-[collapsible=icon]:hidden"
              onClick={() => {
                void handleSignOut();
              }}
            >
              <LogOut />
            </Button>
          </div>
        </SidebarFooter>
        <SidebarRail />
      </Sidebar>
      <SidebarInset className="min-w-0">
        <header className="sticky top-0 z-20 flex h-14 items-center gap-2 border-b border-border bg-background/95 px-4 backdrop-blur sm:px-6">
          <SidebarTrigger />
          <Separator orientation="vertical" className="h-4" />
          <span className="truncate font-medium">{pageTitleFor(pathname)}</span>
          <span className="ml-auto hidden font-mono text-[11px] tracking-wide text-muted-foreground sm:block">
            FABLAB ADMIN
          </span>
        </header>
        <div className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-6">
          <Outlet />
        </div>
      </SidebarInset>
    </SidebarProvider>
  );
}
