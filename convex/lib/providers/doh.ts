// Fetch-based DNS-over-HTTPS resolver for runtimes without node:dns (Convex's
// default V8 isolate). Queries both A and AAAA JSON records and fails closed:
// transport/timeout/SERVFAIL errors are transient, NXDOMAIN/malformed responses
// are permanent, and the caller still validates every returned address against
// the shared special-use IP policy before any outbound request is made.
//
// Residual DNS-rebinding risk: the DoH lookup validates the addresses visible
// at dispatch time, but a normal fetch re-resolves the hostname when connecting
// unless the caller supplies a pinned fetchImpl. Platform-level egress controls
// remain required for full protection.
import {
  classifyProviderError,
  isTransientHttpStatus,
  PermanentProviderError,
  ProviderError,
  TransientProviderError,
} from "./errors";

export const DEFAULT_DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";
export const DEFAULT_DOH_TIMEOUT_MS = 5_000;

export type DohFetchImpl = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface DohResolverOptions {
  /** JSON DoH endpoint base URL. Defaults to Cloudflare's dns-query. */
  endpoint?: string;
  /** Injected/global fetch implementation used for DoH JSON queries. */
  fetchImpl?: DohFetchImpl;
  /** Per-lookup timeout for the combined A/AAAA DoH queries. */
  timeoutMs?: number;
}

export interface DohResolver {
  resolve(
    hostname: string,
    options?: { signal?: AbortSignal },
  ): Promise<string[]>;
}

interface DnsJsonAnswer {
  name?: unknown;
  type?: unknown;
  data?: unknown;
}

interface DnsJsonPayload {
  Status?: unknown;
  Answer?: unknown;
}

function resolveTimeoutMs(timeoutMs: number | undefined): number {
  const value = timeoutMs ?? DEFAULT_DOH_TIMEOUT_MS;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error("timeoutMs must be a positive finite number");
  }
  return value;
}

function buildQueryUrl(
  endpoint: string,
  hostname: string,
  type: "A" | "AAAA",
): string {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch (error) {
    throw new PermanentProviderError("DoH endpoint must be a valid URL", {
      provider: "egress",
      cause: error,
    });
  }
  if (url.protocol !== "https:") {
    throw new PermanentProviderError("DoH endpoint must use https", {
      provider: "egress",
    });
  }
  url.searchParams.set("name", hostname);
  url.searchParams.set("type", type);
  return url.toString();
}

function classifyDnsStatus(hostname: string, status: number): never {
  if (status === 3) {
    throw new PermanentProviderError(
      `DoH lookup for ${hostname} failed: NXDOMAIN`,
      { provider: "egress", code: "NXDOMAIN" },
    );
  }
  if (status === 2 || status === 5) {
    throw new TransientProviderError(
      `DoH lookup for ${hostname} failed: DNS status ${status}`,
      { provider: "egress", code: `DNS_STATUS_${status}` },
    );
  }
  throw new PermanentProviderError(
    `DoH lookup for ${hostname} failed: DNS status ${status}`,
    { provider: "egress", code: `DNS_STATUS_${status}` },
  );
}

function normalizeDnsName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase().replace(/\.+$/, "");
  if (!normalized || /[\s\p{Cc}]/u.test(normalized)) return null;
  return normalized;
}

function parseIPv4Strict(text: string): number[] | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (!Number.isSafeInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function parseIPv6Groups(textRaw: string): number[] | null {
  let text = textRaw.trim().toLowerCase();
  if (
    !text.includes(":") ||
    text.includes("%") ||
    text.startsWith("[") ||
    text.includes("]")
  ) {
    return null;
  }
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    const octets = parseIPv4Strict(tail);
    if (!octets) return null;
    const high = ((octets[0] as number) << 8) | (octets[1] as number);
    const low = ((octets[2] as number) << 8) | (octets[3] as number);
    text = `${text.slice(0, lastColon + 1)}${high.toString(16)}:${low.toString(16)}`;
  }
  const firstDouble = text.indexOf("::");
  if (firstDouble !== -1 && firstDouble !== text.lastIndexOf("::")) {
    return null;
  }
  const parseGroup = (part: string): number | null =>
    /^[0-9a-f]{1,4}$/.test(part) ? Number.parseInt(part, 16) : null;
  if (firstDouble === -1) {
    const parts = text.split(":");
    if (parts.length !== 8) return null;
    const parsed: number[] = [];
    for (const part of parts) {
      const value = parseGroup(part);
      if (value === null) return null;
      parsed.push(value);
    }
    return parsed;
  }
  const leftText = text.slice(0, firstDouble);
  const rightText = text.slice(firstDouble + 2);
  const leftParts = leftText === "" ? [] : leftText.split(":");
  const rightParts = rightText === "" ? [] : rightText.split(":");
  if (
    leftParts.includes("") ||
    rightParts.includes("") ||
    leftParts.length + rightParts.length >= 8
  ) {
    return null;
  }
  const parsedLeft: number[] = [];
  for (const part of leftParts) {
    const value = parseGroup(part);
    if (value === null) return null;
    parsedLeft.push(value);
  }
  const parsedRight: number[] = [];
  for (const part of rightParts) {
    const value = parseGroup(part);
    if (value === null) return null;
    parsedRight.push(value);
  }
  return [
    ...parsedLeft,
    ...new Array<number>(8 - parsedLeft.length - parsedRight.length).fill(0),
    ...parsedRight,
  ];
}

function malformedDohAnswer(
  hostname: string,
  responseType: "A" | "AAAA",
  detail: string,
): PermanentProviderError {
  return new PermanentProviderError(
    `DoH lookup for ${hostname} returned a malformed ${responseType} answer (blocked): ${detail}`,
    { provider: "egress" },
  );
}

function extractAddresses(
  hostname: string,
  responseType: "A" | "AAAA",
  expectedType: 1 | 28,
  payload: unknown,
): string[] {
  if (
    typeof payload !== "object" ||
    payload === null ||
    Array.isArray(payload)
  ) {
    throw new PermanentProviderError(
      `DoH lookup for ${hostname} returned a malformed JSON response`,
      { provider: "egress" },
    );
  }
  const record = payload as DnsJsonPayload;
  const status = record.Status;
  if (status !== 0) {
    if (
      typeof status !== "number" ||
      !Number.isFinite(status) ||
      !Number.isInteger(status)
    ) {
      throw new PermanentProviderError(
        `DoH lookup for ${hostname} returned a malformed DNS status`,
        { provider: "egress" },
      );
    }
    classifyDnsStatus(hostname, status);
  }
  const answers = record.Answer;
  if (!Array.isArray(answers)) {
    throw new PermanentProviderError(
      `DoH lookup for ${hostname} returned malformed ${responseType} answers`,
      { provider: "egress" },
    );
  }
  const queried = normalizeDnsName(hostname);
  if (queried === null) {
    throw malformedDohAnswer(
      hostname,
      responseType,
      "invalid queried hostname",
    );
  }
  // Names an address entry may legitimately carry: the queried hostname,
  // plus any CNAME target chained from it (type 5 entries themselves are
  // never accepted as addresses). Case/trailing-dot normalized.
  const allowedNames = new Set<string>([queried]);
  const addresses: string[] = [];
  for (const rawEntry of answers as DnsJsonAnswer[]) {
    if (
      typeof rawEntry !== "object" ||
      rawEntry === null ||
      Array.isArray(rawEntry)
    ) {
      throw malformedDohAnswer(
        hostname,
        responseType,
        "entry is not an object",
      );
    }
    const entry = rawEntry as DnsJsonAnswer;
    const name = normalizeDnsName(entry.name);
    if (name === null || !allowedNames.has(name)) {
      throw malformedDohAnswer(
        hostname,
        responseType,
        "entry name does not match queried hostname",
      );
    }
    if (typeof entry.type !== "number" || !Number.isInteger(entry.type)) {
      throw malformedDohAnswer(hostname, responseType, "entry type is missing");
    }
    if (typeof entry.data !== "string" || entry.data.trim().length === 0) {
      throw malformedDohAnswer(hostname, responseType, "entry data is missing");
    }
    const data = entry.data.trim();
    if (entry.type === 5) {
      const target = normalizeDnsName(data);
      if (target === null) {
        throw malformedDohAnswer(
          hostname,
          responseType,
          "CNAME target is malformed",
        );
      }
      allowedNames.add(target);
      continue;
    }
    if (entry.type !== expectedType) {
      throw malformedDohAnswer(
        hostname,
        responseType,
        `unexpected entry type ${entry.type}`,
      );
    }
    const familyOk =
      responseType === "A"
        ? parseIPv4Strict(data) !== null
        : parseIPv6Groups(data) !== null;
    if (!familyOk) {
      throw malformedDohAnswer(
        hostname,
        responseType,
        "entry data does not match queried address family",
      );
    }
    addresses.push(data);
  }
  return addresses;
}

async function queryDoh(
  fetchImpl: DohFetchImpl,
  endpoint: string,
  hostname: string,
  responseType: "A" | "AAAA",
  expectedType: 1 | 28,
  signal: AbortSignal,
): Promise<string[]> {
  const url = buildQueryUrl(endpoint, hostname, responseType);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/dns-json" },
      signal,
    });
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw classifyProviderError("egress", error, {
      fallbackKind: "transient",
    });
  }
  if (!response.ok) {
    const message = `DoH query for ${hostname} failed with HTTP ${response.status}`;
    if (isTransientHttpStatus(response.status)) {
      throw new TransientProviderError(message, {
        provider: "egress",
        status: response.status,
      });
    }
    throw new PermanentProviderError(message, {
      provider: "egress",
      status: response.status,
    });
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    // Omit cause: JSON parse errors can echo a prefix of the untrusted body.
    throw new PermanentProviderError(
      `DoH lookup for ${hostname} returned invalid JSON`,
      { provider: "egress" },
    );
  }
  return extractAddresses(hostname, responseType, expectedType, payload);
}

/**
 * Create a DNS-over-HTTPS HostResolver. Uses the JSON DNS API (Cloudflare by
 * default; Google's `https://dns.google/resolve` is also compatible) through
 * an injected or global fetch. Both A and AAAA records are queried; any
 * transport/HTTP/DNS failure rejects rather than returning an empty success so
 * callers fail closed.
 */
export function createDohResolver(
  options: DohResolverOptions = {},
): DohResolver {
  const endpoint = options.endpoint ?? DEFAULT_DOH_ENDPOINT;
  const timeoutMs = resolveTimeoutMs(options.timeoutMs);
  return {
    async resolve(hostname, resolveOptions) {
      if (typeof hostname !== "string" || hostname.trim().length === 0) {
        throw new PermanentProviderError("DoH hostname must be non-empty", {
          provider: "egress",
        });
      }
      const outerSignal = resolveOptions?.signal;
      if (outerSignal?.aborted) {
        throw new TransientProviderError("DoH resolution aborted", {
          provider: "egress",
          code: "timeout",
        });
      }
      const fetchImpl =
        options.fetchImpl ??
        (typeof fetch === "function"
          ? (input, init) => fetch(input, init)
          : undefined);
      if (fetchImpl === undefined) {
        throw new PermanentProviderError(
          "DoH resolver fetch is not available",
          { provider: "egress" },
        );
      }
      const controller = new AbortController();
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let rejectOuterAbort: ((error: unknown) => void) | undefined;
      const outerAbortError = new Promise<never>((_, reject) => {
        rejectOuterAbort = reject;
      });
      const onOuterAbort = () => {
        controller.abort();
        rejectOuterAbort?.(
          new TransientProviderError("DoH resolution aborted", {
            provider: "egress",
            code: "timeout",
          }),
        );
      };
      outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
      const timeoutError = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          reject(
            new TransientProviderError(
              `DoH resolution for ${hostname} timed out after ${timeoutMs}ms`,
              { provider: "egress", code: "timeout" },
            ),
          );
        }, timeoutMs);
      });
      const lookup = Promise.all([
        queryDoh(fetchImpl, endpoint, hostname, "A", 1, controller.signal),
        queryDoh(fetchImpl, endpoint, hostname, "AAAA", 28, controller.signal),
      ]).then(([ipv4, ipv6]) => [...new Set([...ipv4, ...ipv6])]);
      try {
        return await Promise.race([lookup, timeoutError, outerAbortError]);
      } catch (error) {
        if (error instanceof ProviderError) throw error;
        if (timedOut || outerSignal?.aborted) {
          throw new TransientProviderError("DoH resolution aborted", {
            provider: "egress",
            code: "timeout",
          });
        }
        throw classifyProviderError("egress", error, {
          fallbackKind: "transient",
        });
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        outerSignal?.removeEventListener("abort", onOuterAbort);
      }
    },
  };
}
