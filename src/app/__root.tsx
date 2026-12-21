import { ConvexBetterAuthProvider } from "@convex-dev/better-auth/react";
import type { ConvexQueryClient } from "@convex-dev/react-query";
import { PostHogProvider } from "@posthog/react";
import type { QueryClient } from "@tanstack/react-query";
import { environmentManager } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  HeadContent,
  Outlet,
  Scripts,
  useRouteContext,
} from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { Button } from "@/components/ui/button";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { authClient } from "@/lib/auth-client";
import { getToken } from "@/lib/auth-server";
import appCss from "./globals.css?url";

const getAuth = createServerFn({ method: "GET" }).handler(async () => {
  return await getToken();
});

export const Route = createRootRouteWithContext<{
  queryClient: QueryClient;
  convexQueryClient: ConvexQueryClient;
  isAuthenticated?: boolean;
  token?: string | null;
}>()({
  beforeLoad: async (ctx) => {
    if (!environmentManager.isServer()) return;
    const token = await getAuth();

    if (token) {
      ctx.context.convexQueryClient.serverHttpClient?.setAuth(token);
    }
    return {
      isAuthenticated: !!token,
      token,
    };
  },
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "IskoLab — shadcn/ui Showcase" },
      {
        name: "description",
        content:
          "Interactive showcase of the shadcn/ui components in this repo.",
      },
    ],
    links: [
      // Replaces next/font/google
      {
        rel: "preconnect",
        href: "https://fonts.googleapis.com",
      },
      {
        rel: "stylesheet",
        href: "https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap",
      },
      // Globals CSS
      { rel: "stylesheet", href: appCss },
      { rel: "manifest", href: "/site.webmanifest" },
      { rel: "icon", href: "/fablab.svg", type: "image/svg+xml" },
      { rel: "icon", href: "/ios/16.png", sizes: "16x16", type: "image/png" },
      { rel: "icon", href: "/ios/32.png", sizes: "32x32", type: "image/png" },
      { rel: "apple-touch-icon", href: "/ios/180.png", sizes: "180x180" },
      { rel: "apple-touch-icon", href: "/ios/167.png", sizes: "167x167" },
      { rel: "apple-touch-icon", href: "/ios/152.png", sizes: "152x152" },
      { rel: "apple-touch-icon", href: "/ios/144.png", sizes: "144x144" },
      { rel: "apple-touch-icon", href: "/ios/120.png", sizes: "120x120" },
      { rel: "apple-touch-icon", href: "/ios/114.png", sizes: "114x114" },
    ],
  }),

  notFoundComponent: () => {
    return (
      <div className="relative min-h-screen bg-background overflow-hidden flex flex-col items-center justify-center p-12">
        <div className="pointer-events-none absolute inset-0 z-0 bg-[linear-gradient(to_right,var(--border)_3px,transparent_3px),linear-gradient(to_bottom,var(--border)_3px,transparent_3px)] bg-size-[120px_120px opacity-35" />
        <h1 className="relative z-10 text-6xl font-black uppercase tracking-tighter sm:text-8xl">
          404 - Page Not Found
        </h1>
        <p className="relative z-10 mt-6 text-2xl font-bold uppercase tracking-tighter">
          The page you&#39;re looking for doesn&#39;t exist.
        </p>
        <Button asChild className="relative z-10 mt-8">
          <a href="/">Home</a>
        </Button>
      </div>
    );
  },
  component: RootComponent,
});

function RootComponent() {
  const context = useRouteContext({ from: Route.id });
  return (
    <PostHogProvider
      apiKey={import.meta.env.VITE_POSTHOG_TOKEN}
      options={{
        api_host: import.meta.env.VITE_POSTHOG_HOST,
        defaults: "2026-01-30",
        capture_exceptions: true,
      }}
    >
      <ConvexBetterAuthProvider
        client={context.convexQueryClient.convexClient}
        authClient={authClient}
        initialToken={context.token}
      >
        <RootDocument>
          <TooltipProvider>
            <Outlet />
          </TooltipProvider>
        </RootDocument>
      </ConvexBetterAuthProvider>
    </PostHogProvider>
  );
}

function RootDocument({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="h-full">
      <head>
        <HeadContent />
      </head>
      <body className="h-full">
        {children}
        <Toaster />
        <Scripts />
      </body>
    </html>
  );
}
