import { createFileRoute } from "@tanstack/react-router";
import {
  classifyEdgeAuthRateLimitBucket,
  decodeAuthPathname,
  type EdgeRateLimiter,
  enforceEdgeAuthRateLimit,
  isEdgeRateLimiter,
} from "@/lib/auth-edge-rate-limit";
import { handler } from "@/lib/auth-server";

async function resolveAuthRateLimiter(): Promise<EdgeRateLimiter | undefined> {
  try {
    const workers = await import("cloudflare:workers");
    const candidate: unknown = workers.env.AUTH_RATE_LIMITER;
    return isEdgeRateLimiter(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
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
  return handler(request);
}

export const Route = createFileRoute("/api/auth/$")({
  server: {
    handlers: {
      GET: ({ request }) => handleAuthRequest(request),
      POST: ({ request }) => handleAuthRequest(request),
    },
  },
});
