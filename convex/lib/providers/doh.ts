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

function extractAddresses(
  hostname: string,
  responseType: "A" | "AAAA",
  expectedType: 1 | 28,
  payload: unknown,
): string[] {
  if (typeof payload !== "object" || payload === null) {
    throw new PermanentProviderError(
      `DoH lookup for ${hostname} returned a malformed JSON response`,
      { provider: "egress" },
    );
  }
  const record = payload as DnsJsonPayload;
  const status = record.Status;
  if (status !== undefined) {
    if (typeof status !== "number" || !Number.isFinite(status)) {
      throw new PermanentProviderError(
        `DoH lookup for ${hostname} returned a malformed DNS status`,
        { provider: "egress" },
      );
    }
    if (status !== 0) classifyDnsStatus(hostname, status);
  }
  const answers = record.Answer;
  if (answers === undefined || answers === null) return [];
  if (!Array.isArray(answers)) {
    throw new PermanentProviderError(
      `DoH lookup for ${hostname} returned malformed ${responseType} answers`,
      { provider: "egress" },
    );
  }
  const addresses: string[] = [];
  for (const entry of answers as DnsJsonAnswer[]) {
    if (typeof entry !== "object" || entry === null) {
      throw new PermanentProviderError(
        `DoH lookup for ${hostname} returned a malformed ${responseType} answer`,
        { provider: "egress" },
      );
    }
    if (entry.type !== undefined && entry.type !== expectedType) continue;
    if (typeof entry.data !== "string") {
      throw new PermanentProviderError(
        `DoH lookup for ${hostname} returned a malformed ${responseType} address`,
        { provider: "egress" },
      );
    }
    addresses.push(entry.data);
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
  } catch (error) {
    throw new PermanentProviderError(
      `DoH lookup for ${hostname} returned invalid JSON`,
      { provider: "egress", cause: error },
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
