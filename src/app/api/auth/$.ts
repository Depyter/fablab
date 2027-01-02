import { createFileRoute } from "@tanstack/react-router";
import {
  classifyEdgeAuthRateLimitBucket,
  decodeAuthPathname,
  type EdgeRateLimiter,
  enforceEdgeAuthRateLimit,
  isEdgeRateLimiter,
} from "@/lib/auth-edge-rate-limit";
import { handler } from "@/lib/auth-server";

const PUBLIC_CACHEABLE_AUTH_PATHS = new Set<string>([
  "/api/auth/jwks",
  "/api/auth/convex/jwks",
  "/api/auth/convex/.well-known/openid-configuration",
]);

async function resolveAuthRateLimiter(): Promise<EdgeRateLimiter | undefined> {
  try {
    const workers = await import("cloudflare:workers");
    const candidate: unknown = workers.env.AUTH_RATE_LIMITER;
    if (!isEdgeRateLimiter(candidate)) {
      console.warn(
        "[auth-edge-rate-limit] AUTH_RATE_LIMITER binding missing; delegating to Convex backstop",
      );
      return undefined;
    }
    return candidate;
  } catch {
    return undefined;
  }
}

function applyAuthNoStoreHeaders(
  response: Response,
  rawPathname: string,
): Response {
  if (PUBLIC_CACHEABLE_AUTH_PATHS.has(rawPathname)) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("Pragma", "no-cache");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function handleAuthRequest(request: Request): Promise<Response> {
  let rawPathname = "";
  try {
    rawPathname = new URL(request.url).pathname;
  } catch {
    return handler(request);
  }
  const decoded = decodeAuthPathname(rawPathname);
  const needsRateLimit =
    decoded === null ||
    classifyEdgeAuthRateLimitBucket(decoded, rawPathname) !== null;
  if (needsRateLimit) {
    const limiter =
      decoded === null ? undefined : await resolveAuthRateLimiter();
    const blocked = await enforceEdgeAuthRateLimit(request, limiter);
    if (blocked !== null) {
      return blocked;
    }
  }
  const response = await handler(request);
  return applyAuthNoStoreHeaders(response, rawPathname);
}

export const Route = createFileRoute("/api/auth/$")({
  server: {
    handlers: {
      GET: ({ request }) => handleAuthRequest(request),
      POST: ({ request }) => handleAuthRequest(request),
    },
  },
});
