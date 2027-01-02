import { ConvexQueryClient } from "@convex-dev/react-query";
import { notifyManager, QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { setupRouterSsrQueryIntegration } from "@tanstack/react-router-ssr-query";
import { getGlobalStartContext } from "@tanstack/react-start";
import { AdminRouteSkeleton } from "./components/admin/shared/route-skeleton";
import { DefaultErrorComponent } from "./components/default-error-component";
import { NestedNotFoundComponent } from "./components/showcase/not-found";
import { routeTree } from "./routeTree.gen";

function readSsrNonce(): string | undefined {
  if (typeof document !== "undefined") return undefined;
  try {
    const startContext: unknown = getGlobalStartContext();
    if (
      typeof startContext === "object" &&
      startContext !== null &&
      "nonce" in startContext &&
      typeof startContext.nonce === "string" &&
      startContext.nonce.length > 0
    ) {
      return startContext.nonce;
    }
  } catch {
    // getRouter() called outside TanStack Start request middleware (e.g., tests).
  }
  return undefined;
}

export function getRouter() {
  if (typeof document !== "undefined") {
    notifyManager.setScheduler((cb) => {
      window.requestAnimationFrame(cb);
    });
  }

  const convexUrl = import.meta.env.VITE_CONVEX_URL;
  if (!convexUrl) {
    throw new Error("VITE_CONVEX_URL is not set");
  }

  const convexQueryClient = new ConvexQueryClient(convexUrl, {
    expectAuth: true,
  });

  const queryClient: QueryClient = new QueryClient({
    defaultOptions: {
      queries: {
        queryKeyHashFn: convexQueryClient.hashFn(),
        queryFn: convexQueryClient.queryFn(),
      },
    },
  });
  convexQueryClient.connect(queryClient);

  const ssrNonce = readSsrNonce();

  const router = createRouter({
    routeTree,
    ...(ssrNonce !== undefined ? { ssr: { nonce: ssrNonce } } : {}),
    defaultPreload: "viewport",
    defaultPreloadDelay: 25,
    defaultPreloadStaleTime: 30_000,
    defaultPendingComponent: AdminRouteSkeleton,
    context: { queryClient, convexQueryClient },
    scrollRestoration: true,
    defaultErrorComponent: DefaultErrorComponent,
    defaultNotFoundComponent: NestedNotFoundComponent,
  });

  setupRouterSsrQueryIntegration({
    router,
    queryClient,
  });

  return router;
}
