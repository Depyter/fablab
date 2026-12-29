// Edge-level per-client-IP rate limiting for authentication endpoints running
// in Cloudflare Workers (src/app/api/auth/$.ts).
//
// Why this lives at the Worker edge instead of inside Convex:
// When the Worker proxies `/api/auth/*` to `*.convex.site`, Cloudflare rewrites
// `cf-connecting-ip` on the hop to the Worker's shared egress IP, and Better
// Auth rejects multi-hop `x-forwarded-for`. Enforcing per-IP limits here uses
// Cloudflare's unspoofable `cf-connecting-ip` before requests hit Convex,
// collapses buckets by route group to prevent path-suffix spraying, masks IPv6
// to `/64` subnets, and blocks invalid percent-encoding before proxying.

export interface EdgeRateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export type AuthRateLimitBucket = "sign-in" | "sign-up" | "callback" | "other";

const MAX_IP_LENGTH = 128;
const RETRY_AFTER_SECONDS = "60";

const EXEMPT_AUTH_PATHS = new Set<string>([
  "/api/auth/get-session",
  "/api/auth/convex/token",
  "/api/auth/convex/jwks",
  "/api/auth/convex/.well-known/openid-configuration",
  "/api/auth/jwks",
  "/api/auth/sign-out",
]);

/** Type guard for Cloudflare's `RateLimit` binding without unsafe casts. */
export function isEdgeRateLimiter(value: unknown): value is EdgeRateLimiter {
  return (
    typeof value === "object" &&
    value !== null &&
    "limit" in value &&
    typeof value.limit === "function"
  );
}

/**
 * Decode percent-encoded path segments so route matching matches TanStack
 * Start's decoded router dispatch. Returns `null` on invalid percent-encoding.
 */
export function decodeAuthPathname(pathname: string): string | null {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return null;
  }
}

/**
 * Normalize a decoded auth pathname so trailing slashes, repeated slashes,
 * mixed casing, and POSIX `.` / `..` dot segments collapse into the same route
 * group.
 */
export function normalizeAuthRateLimitPath(pathname: string): string {
  const collapsed = pathname.replace(/\/+/g, "/").toLowerCase();
  const segments: string[] = [];
  for (const segment of collapsed.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return `/${segments.join("/")}`;
}

function hasDotSegment(pathname: string): boolean {
  return pathname
    .split("/")
    .some((segment) => segment === "." || segment === "..");
}

/**
 * Classify a decoded `/api/auth/*` pathname into a fixed rate-limit bucket, or
 * return `null` for high-frequency read / sign-out endpoints that must stay
 * unthrottled so SSR auth checks, JWKS discovery, and logouts never 429.
 *
 * Grouping into a finite set of buckets prevents suffix spraying
 * (`/api/auth/callback/a1`, `/a2`, ...) and unthrottled 404 flood write
 * amplification against Convex's `betterAuth:rateLimit` table.
 *
 * Exemptions in `EXEMPT_AUTH_PATHS` are granted ONLY on exact, un-decoded,
 * un-normalized canonical pathnames (when `rawPathname` is supplied) so
 * non-canonical variants like `/api/auth//get-session`, `/api/auth/GET-SESSION`,
 * `/api/auth/%67et-session`, or `/api/auth/get-session/` cannot bypass the edge
 * limiter and trigger 404 writes to Convex's `betterAuth:rateLimit` table.
 * Paths containing `.` or `..` segments also cannot escape `/api/auth/*` to
 * become unthrottled (fail-closed into `"other"`).
 */
export function classifyEdgeAuthRateLimitBucket(
  decodedPathname: string,
  rawPathname?: string,
): AuthRateLimitBucket | null {
  const exemptionTarget = rawPathname ?? decodedPathname;
  if (
    !hasDotSegment(exemptionTarget) &&
    EXEMPT_AUTH_PATHS.has(exemptionTarget)
  ) {
    return null;
  }
  const normalized = normalizeAuthRateLimitPath(decodedPathname);
  const containsDotSegment = hasDotSegment(decodedPathname);
  if (
    normalized === "/api/auth/sign-in" ||
    normalized.startsWith("/api/auth/sign-in/")
  ) {
    return "sign-in";
  }
  if (
    normalized === "/api/auth/sign-up" ||
    normalized.startsWith("/api/auth/sign-up/")
  ) {
    return "sign-up";
  }
  if (
    normalized === "/api/auth/callback" ||
    normalized.startsWith("/api/auth/callback/")
  ) {
    return "callback";
  }
  if (normalized === "/api/auth" || normalized.startsWith("/api/auth/")) {
    return "other";
  }
  if (containsDotSegment) {
    const collapsed = decodedPathname.replace(/\/+/g, "/").toLowerCase();
    if (collapsed === "/api/auth" || collapsed.startsWith("/api/auth/")) {
      return "other";
    }
  }
  return null;
}

function parseSingleIpHeader(raw: string | null): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_IP_LENGTH ||
    trimmed.includes(",") ||
    /\s/.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

function expandIpv6Hextets(raw: string): string[] | null {
  const cleaned = raw
    .replace(/^\[|\]$/g, "")
    .split("%")[0]
    ?.toLowerCase();
  if (!cleaned?.includes(":")) return null;

  // Handle IPv4-embedded IPv6 suffix (e.g. `::ffff:203.0.113.10`).
  let normalized = cleaned;
  const lastColon = cleaned.lastIndexOf(":");
  const tail = cleaned.slice(lastColon + 1);
  if (tail.includes(".")) {
    const octets = tail.split(".");
    if (octets.length !== 4) return null;
    const nums = octets.map((part) => {
      if (!/^\d{1,3}$/.test(part)) return -1;
      const n = Number(part);
      return n >= 0 && n <= 255 ? n : -1;
    });
    if (nums.some((n) => n < 0)) return null;
    const [o0 = 0, o1 = 0, o2 = 0, o3 = 0] = nums;
    const hi = ((o0 << 8) | o1).toString(16);
    const lo = ((o2 << 8) | o3).toString(16);
    normalized = `${cleaned.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = normalized.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseGroups = (segment: string): string[] | null => {
    if (segment === "") return [];
    const parts = segment.split(":");
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    }
    return parts.map((part) => part.padStart(4, "0"));
  };

  if (doubleColonParts.length === 1) {
    const groups = parseGroups(doubleColonParts[0] ?? "");
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseGroups(doubleColonParts[0] ?? "");
  const right = parseGroups(doubleColonParts[1] ?? "");
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<string>(missing).fill("0000"), ...right];
}

/**
 * Normalize an IP address for rate-limit bucketing:
 * - IPv4-mapped IPv6 (`::ffff:203.0.113.10`) collapses to IPv4 (`203.0.113.10`)
 * - IPv6 addresses mask to their `/64` prefix so rotating host IIDs within a
 *   single `/64` allocation cannot mint fresh rate-limit buckets.
 */
export function normalizeRateLimitIp(ip: string): string {
  const lower = ip.trim().toLowerCase();
  if (!lower.includes(":")) return lower;

  const hextets = expandIpv6Hextets(lower);
  if (!hextets) return lower;

  // Collapse IPv4-mapped IPv6 (`0000:0000:0000:0000:0000:ffff:xxxx:xxxx`).
  if (
    hextets[0] === "0000" &&
    hextets[1] === "0000" &&
    hextets[2] === "0000" &&
    hextets[3] === "0000" &&
    hextets[4] === "0000" &&
    hextets[5] === "ffff"
  ) {
    const hi = Number.parseInt(hextets[6] ?? "0", 16);
    const lo = Number.parseInt(hextets[7] ?? "0", 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }

  return `${hextets[0]}:${hextets[1]}:${hextets[2]}:${hextets[3]}::/64`;
}

/**
 * Extract the client IP at the Worker edge. Prefers Cloudflare's authentic
 * `cf-connecting-ip` header; falls back to a single-hop `x-forwarded-for`
 * value only when `cf-connecting-ip` is absent (e.g. local proxy/tests).
 * Multi-hop `x-forwarded-for` values are rejected rather than trusting the
 * left-most entry, which a client can spoof; without a trustworthy edge IP the
 * limiter fails open and Convex's database-backed Better Auth rate-limit
 * backstop still runs downstream.
 */
export function extractEdgeClientIp(request: Request): string | null {
  const cfIp = parseSingleIpHeader(request.headers.get("cf-connecting-ip"));
  if (cfIp !== null) return normalizeRateLimitIp(cfIp);
  const xffIp = parseSingleIpHeader(request.headers.get("x-forwarded-for"));
  return xffIp !== null ? normalizeRateLimitIp(xffIp) : null;
}

/**
 * Check Cloudflare's edge rate limiter for `/api/auth/*` routes.
 * - Rejects malformed percent-encoding with `400 Bad Request`.
 * - Exempts high-frequency read / sign-out endpoints.
 * - Returns a JSON `429 Too Many Requests` response (matching Better Auth's
 *   `@better-fetch/fetch` error payload shape) with `Cache-Control: no-store`
 *   when throttled, or `null` to proceed to Better Auth.
 */
export async function enforceEdgeAuthRateLimit(
  request: Request,
  limiter: EdgeRateLimiter | undefined,
): Promise<Response | null> {
  let rawPathname: string;
  try {
    rawPathname = new URL(request.url).pathname;
  } catch {
    return null;
  }

  const decodedPathname = decodeAuthPathname(rawPathname);
  if (decodedPathname === null) {
    return new Response(
      JSON.stringify({
        code: "BAD_REQUEST",
        message: "Invalid request path.",
      }),
      {
        status: 400,
        statusText: "Bad Request",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      },
    );
  }

  const bucket = classifyEdgeAuthRateLimitBucket(decodedPathname, rawPathname);
  if (bucket === null || !limiter) {
    return null;
  }

  const clientIp = extractEdgeClientIp(request);
  if (clientIp === null) {
    return null;
  }

  try {
    const outcome = await limiter.limit({
      key: `${clientIp}:${bucket}`,
    });
    if (!outcome.success) {
      return new Response(
        JSON.stringify({
          code: "TOO_MANY_REQUESTS",
          message: "Too many requests. Please try again later.",
        }),
        {
          status: 429,
          statusText: "Too Many Requests",
          headers: {
            "Retry-After": RETRY_AFTER_SECONDS,
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          },
        },
      );
    }
  } catch (err) {
    // Fail open at the edge only on unexpected binding errors; Convex's
    // database-backed Better Auth rateLimit backstop still runs downstream.
    console.warn(
      "[auth-edge-rate-limit] binding failed; delegating to Convex backstop",
      err,
    );
  }

  return null;
}
