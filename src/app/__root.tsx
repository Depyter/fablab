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
  useRouter,
} from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { ThemeProvider } from "next-themes";
import { Button } from "@/components/ui/button";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { authClient } from "@/lib/auth-client";
import { getToken } from "@/lib/auth-server";
import appCss from "./globals.css?url";

const getAuth = createServerFn({ method: "GET" }).handler(() => getToken());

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
      { title: "FabLab" },
      {
        name: "description",
        content:
          "FabLab — a community fabrication lab in UP Cebu. Book workshops, machines, and project visits.",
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

  shellComponent: RootDocument,
  notFoundComponent: () => {
    return (
      <main
        id="main-content"
        className="relative flex min-h-svh flex-col items-center justify-center overflow-hidden bg-background px-6 py-12 text-center"
      >
        <p
          aria-hidden="true"
          className="text-xs font-semibold tracking-[0.2em] text-muted-foreground uppercase"
        >
          Error 404
        </p>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight sm:text-5xl">
          Page not found
        </h1>
        <p className="mt-3 max-w-md text-base text-muted-foreground">
          The page you&#39;re looking for doesn&#39;t exist or has moved.
        </p>
        <Button asChild className="mt-8">
          <a href="/">Back to home</a>
        </Button>
      </main>
    );
  },
  component: RootComponent,
});

function RootComponent() {
  const context = useRouteContext({ from: Route.id });
  const posthogToken = import.meta.env.VITE_POSTHOG_TOKEN?.trim() || "";
  const posthogHost = import.meta.env.VITE_POSTHOG_HOST?.trim() || undefined;
  const app = (
    <ConvexBetterAuthProvider
      client={context.convexQueryClient.convexClient}
      authClient={authClient}
      initialToken={context.token}
    >
      <TooltipProvider>
        <Outlet />
      </TooltipProvider>
    </ConvexBetterAuthProvider>
  );

  if (!posthogToken) {
    return app;
  }

  return (
    <PostHogProvider
      apiKey={posthogToken}
      options={{
        ...(posthogHost !== undefined ? { api_host: posthogHost } : {}),
        defaults: "2026-01-30",
        capture_exceptions: true,
      }}
    >
      {app}
    </PostHogProvider>
  );
}

function RootDocument({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const ssrNonce = router.options.ssr?.nonce;
  return (
    <html lang="en" className="h-full" suppressHydrationWarning>
      <head>
        <HeadContent />
      </head>
      <body className="h-full">
        <ThemeProvider
          attribute="class"
          defaultTheme="system"
          enableSystem
          disableTransitionOnChange
          {...(ssrNonce !== undefined ? { nonce: ssrNonce } : {})}
        >
          {children}
          <Toaster />
        </ThemeProvider>
        <Scripts />
      </body>
    </html>
  );
}
