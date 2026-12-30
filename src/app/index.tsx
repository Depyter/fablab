import { createFileRoute } from "@tanstack/react-router";
import { Component as ComponentIcon, Mail, User } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { SkipLink } from "@/components/admin/shared/skip-link";
import { ShowcaseSection } from "@/components/showcase/section";
import { SECTIONS } from "@/components/showcase/sections";
import { ThemeToggle } from "@/components/theme-toggle";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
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
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { BOOKING_TYPE_COLORS } from "@/lib/type-colors";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Component Showcase · FabLab" },
      {
        name: "description",
        content:
          "Interactive showcase of the FabLab shadcn/ui component library.",
      },
    ],
  }),
  component: ShowcasePage,
});

function subscribeHash(callback: () => void) {
  window.addEventListener("hashchange", callback);
  return () => window.removeEventListener("hashchange", callback);
}

function getHashSection(): string | null {
  const hashId = window.location.hash.replace("#", "");
  return SECTIONS.some((section) => section.id === hashId) ? hashId : null;
}

function getServerHashSection(): string | null {
  return null;
}

function ShowcaseSidebarNav({
  activeSection,
  onNavigate,
}: {
  activeSection: string;
  onNavigate: (id: string) => void;
}) {
  const { isMobile, setOpenMobile } = useSidebar();
  return (
    <SidebarMenu>
      {SECTIONS.map((section) => (
        <SidebarMenuItem key={section.id}>
          <SidebarMenuButton
            asChild
            isActive={activeSection === section.id}
            tooltip={section.name}
          >
            <a
              href={`#${section.id}`}
              aria-current={activeSection === section.id || undefined}
              onClick={(event) => {
                if (
                  event.button !== 0 ||
                  event.metaKey ||
                  event.ctrlKey ||
                  event.shiftKey ||
                  event.altKey
                ) {
                  return;
                }
                event.preventDefault();
                onNavigate(section.id);
                if (isMobile) {
                  setOpenMobile(false);
                }
              }}
            >
              <ComponentIcon />
              <span>{section.name}</span>
            </a>
          </SidebarMenuButton>
        </SidebarMenuItem>
      ))}
    </SidebarMenu>
  );
}

function ShowcasePage() {
  const hashSection = useSyncExternalStore(
    subscribeHash,
    getHashSection,
    getServerHashSection,
  );
  const [scrolledSection, setScrolledSection] = useState<string | null>(null);
  const activeSection =
    scrolledSection ?? hashSection ?? SECTIONS[0]?.id ?? "button";

  // Scroll-spy: track which section cards cross a band below the sticky
  // header (rootMargin top accounts for the h-14 header + scroll-mt-24).
  useEffect(() => {
    const sectionElements = SECTIONS.map((section) =>
      document.getElementById(section.id),
    ).filter((element): element is HTMLElement => element !== null);
    if (sectionElements.length === 0) {
      return;
    }
    const visibleIds = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            visibleIds.add(entry.target.id);
          } else {
            visibleIds.delete(entry.target.id);
          }
        }
        const firstVisible = SECTIONS.find((section) =>
          visibleIds.has(section.id),
        );
        if (firstVisible) {
          setScrolledSection(firstVisible.id);
        }
      },
      { root: null, rootMargin: "-96px 0px -60% 0px", threshold: 0 },
    );
    for (const element of sectionElements) {
      observer.observe(element);
    }
    const onHashChange = () => {
      setScrolledSection(null);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => {
      observer.disconnect();
      window.removeEventListener("hashchange", onHashChange);
    };
  }, []);

  const navigateToSection = (id: string) => {
    setScrolledSection(id);
    document
      .getElementById(id)
      ?.scrollIntoView({ behavior: "smooth", block: "start" });
    window.history.replaceState(null, "", `#${id}`);
  };

  const activeSectionName =
    SECTIONS.find((section) => section.id === activeSection)?.name ??
    SECTIONS[0]?.name ??
    "Button";

  return (
    <TooltipProvider>
      <SidebarProvider>
        <SkipLink />
        <Sidebar collapsible="icon">
          <SidebarHeader className="px-3 pt-3 pb-1">
            <div className="flex items-center gap-2 group-data-[collapsible=icon]:flex-col group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:gap-2">
              <Avatar size="sm" className="shrink-0">
                <AvatarFallback className="bg-primary text-xs font-semibold tracking-wide text-primary-foreground">
                  FL
                </AvatarFallback>
              </Avatar>
              <div className="grid min-w-0 flex-1 leading-tight group-data-[collapsible=icon]:hidden">
                <span className="truncate text-[15px] font-medium tracking-tight">
                  FabLab
                </span>
                <span className="mt-0.5 text-xs tracking-wide text-sidebar-foreground/70">
                  COMPONENT SHOWCASE
                </span>
              </div>
              <SidebarTrigger
                aria-label="Collapse or expand sidebar"
                className="shrink-0 text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
              />
            </div>
          </SidebarHeader>
          <SidebarContent className="px-1 pt-1">
            <SidebarGroup className="p-1">
              <SidebarGroupLabel>Components</SidebarGroupLabel>
              <SidebarGroupContent>
                <ShowcaseSidebarNav
                  activeSection={activeSection}
                  onNavigate={navigateToSection}
                />
              </SidebarGroupContent>
            </SidebarGroup>
          </SidebarContent>
          <SidebarFooter className="px-3 pb-3">
            <div className="flex items-center gap-2.5 py-1 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0">
              <Avatar size="sm" className="shrink-0">
                <AvatarFallback className="bg-primary text-xs font-semibold text-primary-foreground">
                  FL
                </AvatarFallback>
              </Avatar>
              <div className="grid min-w-0 flex-1 leading-tight group-data-[collapsible=icon]:hidden">
                <span className="truncate text-sm font-medium">UI Library</span>
                <span className="mt-0.5 text-xs tracking-wide text-sidebar-foreground/70">
                  {SECTIONS.length} components
                </span>
              </div>
              <ThemeToggle />
            </div>
          </SidebarFooter>
          <SidebarRail />
        </Sidebar>
        <SidebarInset id="main-content" tabIndex={-1} className="min-w-0">
          <header className="sticky top-0 z-20 flex h-14 items-center gap-2 border-b border-border bg-background/95 px-3 backdrop-blur sm:px-6 md:gap-2">
            <SidebarTrigger
              size="icon"
              className="size-11 rounded-full text-foreground hover:bg-muted md:hidden"
              aria-label="Open navigation"
            />
            <span className="truncate text-[15px] font-semibold tracking-tight md:hidden">
              FabLab
            </span>
            <span
              aria-hidden="true"
              className="text-muted-foreground md:hidden"
            >
              /
            </span>
            <span className="min-w-0 truncate text-sm text-muted-foreground md:text-sm md:font-medium md:text-foreground">
              {activeSectionName}
            </span>
            <div className="ml-auto md:hidden">
              <ThemeToggle />
            </div>
            <span className="hidden text-xs font-medium text-muted-foreground sm:block md:ml-auto">
              {SECTIONS.length} components
            </span>
          </header>
          <div className="mx-auto w-full max-w-5xl px-4 py-8 sm:px-6 sm:py-10">
            <header className="mb-10 grid gap-3">
              <p className="text-sm font-medium text-muted-foreground">
                IskoLab · FabLab UP Cebu
              </p>
              <h1 className="text-4xl font-semibold tracking-tight text-balance sm:text-5xl">
                shadcn/ui Showcase
              </h1>
              <p className="max-w-2xl text-base leading-relaxed text-muted-foreground">
                A single-page catalog of every component in{" "}
                <code className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-sm font-medium text-foreground">
                  src/components/ui
                </code>
                . Each section is a live, interactive demo — click, type, and
                toggle away. No backend or sign-in required.
              </p>
              <ul
                className="mt-2 flex flex-wrap gap-x-5 gap-y-2.5"
                aria-label="Booking type colors"
              >
                {Object.values(BOOKING_TYPE_COLORS).map((c) => (
                  <li
                    key={`booking-${c.label}`}
                    className="flex items-center gap-2"
                  >
                    <span
                      aria-hidden="true"
                      className="size-4 rounded-md border border-border"
                      style={{ backgroundColor: c.hex }}
                    />
                    <span className="font-mono text-xs text-muted-foreground">
                      {c.label} {c.hex}
                    </span>
                  </li>
                ))}
              </ul>
            </header>

            <div className="grid gap-6 sm:gap-8">
              {SECTIONS.map((section) => {
                const Demo = section.component;
                return (
                  <ShowcaseSection
                    key={section.id}
                    id={section.id}
                    name={section.name}
                    path={section.path}
                    description={section.description}
                  >
                    <Demo />
                  </ShowcaseSection>
                );
              })}
            </div>

            <footer className="mt-12 flex flex-col gap-4 border-t border-border pt-6 sm:flex-row sm:items-center sm:justify-between">
              <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
                <Mail className="size-4" aria-hidden="true" /> IskoLab shadcn/ui
                showcase — {SECTIONS.length} components, one page.
                <span className="inline-flex items-center gap-1">
                  <User className="size-4" aria-hidden="true" /> No auth, no
                  backend calls.
                </span>
              </p>
              <a
                href="#main-content"
                className="inline-flex min-h-11 w-fit items-center rounded-full px-2 text-sm font-medium text-foreground underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:outline-none"
              >
                Back to top
              </a>
            </footer>
          </div>
        </SidebarInset>
      </SidebarProvider>
    </TooltipProvider>
  );
}
