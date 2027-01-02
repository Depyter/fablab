// Edge-level per-client-IP rate limiting for `/api/auth/*` in Cloudflare
// Workers: uses Cloudflare's unspoofable `cf-connecting-ip` before Convex,
// collapses routes into fixed buckets, masks IPv6 to /64, and rejects invalid
// percent-encoding before proxying.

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

const ROUTE_BUCKETS: ReadonlyArray<{
  prefix: string;
  bucket: AuthRateLimitBucket;
}> = [
  { prefix: "/api/auth/sign-in", bucket: "sign-in" },
  { prefix: "/api/auth/sign-up", bucket: "sign-up" },
  { prefix: "/api/auth/callback", bucket: "callback" },
];

const IPV4_MAPPED_PREFIX = [
  "0000",
  "0000",
  "0000",
  "0000",
  "0000",
  "ffff",
] as const;

/** Type guard for Cloudflare's `RateLimit` binding. */
export function isEdgeRateLimiter(value: unknown): value is EdgeRateLimiter {
  return (
    typeof value === "object" &&
    value !== null &&
    "limit" in value &&
    typeof value.limit === "function"
  );
}

/** Decode percent-encoded path segments; `null` on invalid encoding. */
export function decodeAuthPathname(pathname: string): string | null {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return null;
  }
}

/** Collapse slashes, casing, and dot segments into one canonical path. */
export function normalizeAuthRateLimitPath(pathname: string): string {
  const segments: string[] = [];
  for (const segment of pathname
    .replace(/\/+/g, "/")
    .toLowerCase()
    .split("/")) {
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

function matchesPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * Classify a `/api/auth/*` path into a fixed rate-limit bucket, or `null` for
 * exact canonical read/sign-out exemptions.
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
  for (const route of ROUTE_BUCKETS) {
    if (matchesPrefix(normalized, route.prefix)) return route.bucket;
  }
  if (matchesPrefix(normalized, "/api/auth")) return "other";
  if (hasDotSegment(decodedPathname)) {
    const collapsed = decodedPathname.replace(/\/+/g, "/").toLowerCase();
    if (matchesPrefix(collapsed, "/api/auth")) return "other";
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

function ipv4ToHextets(tail: string): string | null {
  const octets = tail.split(".");
  if (octets.length !== 4) return null;
  const values = octets.map((part) => {
    if (!/^\d{1,3}$/.test(part)) return -1;
    const n = Number(part);
    return n >= 0 && n <= 255 ? n : -1;
  });
  if (values.some((n) => n < 0)) return null;
  const [o0 = 0, o1 = 0, o2 = 0, o3 = 0] = values;
  return `${((o0 << 8) | o1).toString(16)}:${((o2 << 8) | o3).toString(16)}`;
}

function expandIpv6Hextets(raw: string): string[] | null {
  const cleaned = raw
    .replace(/^\[|\]$/g, "")
    .split("%")[0]
    ?.toLowerCase();
  if (!cleaned?.includes(":")) return null;

  let normalized = cleaned;
  const lastColon = cleaned.lastIndexOf(":");
  const tail = cleaned.slice(lastColon + 1);
  if (tail.includes(".")) {
    const mapped = ipv4ToHextets(tail);
    if (mapped === null) return null;
    normalized = `${cleaned.slice(0, lastColon + 1)}${mapped}`;
  }

  const doubleColonParts = normalized.split("::");
  if (doubleColonParts.length > 2) return null;
  const parseGroups = (segment: string): string[] | null => {
    if (segment === "") return [];
    const parts = segment.split(":");
    if (!parts.every((part) => /^[0-9a-f]{1,4}$/.test(part))) return null;
    return parts.map((part) => part.padStart(4, "0"));
  };

  if (doubleColonParts.length === 1) {
    const groups = parseGroups(doubleColonParts[0] ?? "");
    return groups && groups.length === 8 ? groups : null;
  }
  const left = parseGroups(doubleColonParts[0] ?? "");
  const right = parseGroups(doubleColonParts[1] ?? "");
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array<string>(missing).fill("0000"), ...right];
}

/**
 * Normalize an IP for rate-limit bucketing: IPv4-mapped IPv6 collapses to
 * IPv4 and IPv6 masks to its `/64` prefix.
 */
export function normalizeRateLimitIp(ip: string): string {
  const lower = ip.trim().toLowerCase();
  if (!lower.includes(":")) return lower;
  const hextets = expandIpv6Hextets(lower);
  if (!hextets) return lower;

  if (IPV4_MAPPED_PREFIX.every((part, index) => hextets[index] === part)) {
    const hi = Number.parseInt(hextets[6] ?? "0", 16);
    const lo = Number.parseInt(hextets[7] ?? "0", 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return `${hextets[0]}:${hextets[1]}:${hextets[2]}:${hextets[3]}::/64`;
}

/** Prefer `cf-connecting-ip`; fall back only to a single-hop XFF value. */
export function extractEdgeClientIp(request: Request): string | null {
  const cfIp = parseSingleIpHeader(request.headers.get("cf-connecting-ip"));
  if (cfIp !== null) return normalizeRateLimitIp(cfIp);
  const xffIp = parseSingleIpHeader(request.headers.get("x-forwarded-for"));
  return xffIp !== null ? normalizeRateLimitIp(xffIp) : null;
}

function jsonNoStore(
  status: number,
  statusText: string,
  body: { code: string; message: string },
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...headers,
    },
  });
}

/**
 * Enforce the edge auth rate limit: 400 on malformed paths, exempt reads,
 * 429 JSON when throttled, or `null` to proceed to Better Auth.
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
    return jsonNoStore(400, "Bad Request", {
      code: "BAD_REQUEST",
      message: "Invalid request path.",
    });
  }

  const bucket = classifyEdgeAuthRateLimitBucket(decodedPathname, rawPathname);
  if (bucket === null || !limiter) return null;

  const clientIp = extractEdgeClientIp(request);
  if (clientIp === null) return null;

  try {
    const outcome = await limiter.limit({ key: `${clientIp}:${bucket}` });
    if (!outcome.success) {
      return jsonNoStore(
        429,
        "Too Many Requests",
        {
          code: "TOO_MANY_REQUESTS",
          message: "Too many requests. Please try again later.",
        },
        { "Retry-After": RETRY_AFTER_SECONDS },
      );
    }
  } catch (err) {
    // Fail open at the edge; Convex's Better Auth backstop still runs.
    console.warn(
      "[auth-edge-rate-limit] binding failed; delegating to Convex backstop",
      err,
    );
  }
  return null;
}
