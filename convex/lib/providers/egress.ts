// Outbound egress policy adapter: pure URL validation + DNS resolution +
// resolved-IP validation + bounded resolution timeout. Domain callers inject
// a HostResolver; createDefaultEgressResolver() prefers Node DNS when
// available and otherwise uses fetch-based DNS-over-HTTPS (see ./doh), so
// hostname endpoints never silently bypass resolved-IP validation.
//
// Residual DNS-rebinding risk: resolving here and then calling a normal
// fetch/connect re-resolves DNS, so a hostname that answers publicly during
// validation could answer privately during connection. This module exposes
// the validated EgressDecision/addresses so callers can pin a connection, and
// fetchWithEgressPolicy allows injecting a pinned fetchImpl; without a pinned
// connection the policy is still enforced against the validated lookup, but
// platform-level outbound egress controls remain required for full protection.
import {
  validateResolvedAddresses,
  validateWebhookUrl,
} from "../../../shared/webhook";
import {
  createDohResolver,
  DEFAULT_DOH_ENDPOINT,
  DEFAULT_DOH_TIMEOUT_MS,
  type DohFetchImpl,
  type DohResolver,
  type DohResolverOptions,
} from "./doh";
import {
  classifyProviderError,
  PermanentProviderError,
  ProviderError,
  TransientProviderError,
} from "./errors";

export {
  createDohResolver,
  DEFAULT_DOH_ENDPOINT,
  DEFAULT_DOH_TIMEOUT_MS,
  type DohFetchImpl,
  type DohResolver,
  type DohResolverOptions,
};

export const DEFAULT_EGRESS_DNS_TIMEOUT_MS = 5_000;

export interface HostResolver {
  resolve(
    hostname: string,
    options?: { signal?: AbortSignal },
  ): Promise<string[]>;
}

export interface EgressDecision {
  /** Canonical validated URL. */
  url: string;
  hostname: string;
  addresses: string[];
}

export interface AssertEgressOptions {
  timeoutMs?: number;
}

export type EgressFetchImpl = (
  input: string | URL | Request,
  init?: RequestInit,
  decision?: EgressDecision,
) => Promise<Response>;

export interface EgressFetchPolicyOptions extends AssertEgressOptions {
  init?: RequestInit;
  fetchImpl?: EgressFetchImpl;
}

export interface NodeDnsLookupAddress {
  address: string;
  family?: number;
}

export interface NodeDnsPromisesLike {
  lookup(
    hostname: string,
    options: { all: true; verbatim: true },
  ): Promise<NodeDnsLookupAddress[]>;
}

function resolveTimeoutMs(options: AssertEgressOptions): number {
  const timeoutMs = options.timeoutMs ?? DEFAULT_EGRESS_DNS_TIMEOUT_MS;
  if (
    typeof timeoutMs !== "number" ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0
  ) {
    throw new Error("timeoutMs must be a positive finite number");
  }
  return timeoutMs;
}

async function resolveWithTimeout(
  resolver: HostResolver,
  hostname: string,
  timeoutMs: number,
): Promise<string[]> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(
        new TransientProviderError(
          `DNS resolution for ${hostname} timed out after ${timeoutMs}ms`,
          { provider: "egress", code: "timeout" },
        ),
      );
    }, timeoutMs);
  });
  try {
    const resolutionPromise = Promise.resolve().then(() =>
      resolver.resolve(hostname, { signal: controller.signal }),
    );
    const addresses = await Promise.race([resolutionPromise, timeoutPromise]);
    if (!Array.isArray(addresses)) {
      throw new PermanentProviderError(
        `DNS resolution for ${hostname} returned malformed results`,
        { provider: "egress" },
      );
    }
    return addresses;
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw classifyProviderError("egress", error, {
      fallbackKind: "transient",
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Translate pure shared policy errors into the permanent egress error class. */
function rethrowValidationAsPermanent(error: unknown): never {
  if (error instanceof ProviderError) throw error;
  throw new PermanentProviderError(
    error instanceof Error ? error.message : String(error),
    { provider: "egress", cause: error },
  );
}

/**
 * Full egress gate: validate URL shape (https only, no credentials/local
 * hostnames/IP literals), resolve hostnames with a timeout, and require every
 * resolved address to be public per shared/webhook's special-use IP policy.
 * URL/address validation failures (invalid, blocked, empty, malformed) throw
 * PermanentProviderError; DNS transport/timeouts throw TransientProviderError.
 * Returned addresses are trimmed/normalized by validateResolvedAddresses.
 */
export async function assertEgressAllowed(
  url: string,
  resolver: HostResolver,
  options: AssertEgressOptions = {},
): Promise<EgressDecision> {
  if (
    typeof resolver !== "object" ||
    resolver === null ||
    typeof resolver.resolve !== "function"
  ) {
    throw new PermanentProviderError("Host resolver is not configured", {
      provider: "egress",
    });
  }
  const timeoutMs = resolveTimeoutMs(options);
  let canonicalUrl: string;
  try {
    canonicalUrl = validateWebhookUrl(url);
  } catch (error) {
    rethrowValidationAsPermanent(error);
  }
  const parsed = new URL(canonicalUrl);
  const hostname = parsed.hostname.toLowerCase();
  const unbracketed = hostname.endsWith(".") ? hostname.slice(0, -1) : hostname;
  const isIpLiteral =
    hostname.startsWith("[") ||
    hostname.includes(":") ||
    /^[\d.]+$/.test(unbracketed);
  if (isIpLiteral) {
    const literal =
      hostname.startsWith("[") && hostname.endsWith("]")
        ? hostname.slice(1, -1)
        : unbracketed;
    let validated: string[];
    try {
      validated = validateResolvedAddresses(literal, [literal]);
    } catch (error) {
      rethrowValidationAsPermanent(error);
    }
    return { url: canonicalUrl, hostname, addresses: [...validated] };
  }
  const addresses = await resolveWithTimeout(resolver, hostname, timeoutMs);
  let validated: string[];
  try {
    validated = validateResolvedAddresses(hostname, addresses);
  } catch (error) {
    rethrowValidationAsPermanent(error);
  }
  return { url: canonicalUrl, hostname, addresses: [...validated] };
}

/**
 * Validate/resolve the target with assertEgressAllowed before invoking fetch.
 * Validation failures always reject (PermanentProviderError) before fetchImpl
 * is called. The validated EgressDecision is passed as the third argument so
 * callers can supply a pinned fetchImpl that connects to decision.addresses;
 * the default global fetch ignores it and retains the documented DNS
 * rebinding residual risk.
 */
export async function fetchWithEgressPolicy(
  url: string,
  resolver: HostResolver,
  options: EgressFetchPolicyOptions = {},
): Promise<Response> {
  const decision = await assertEgressAllowed(url, resolver, options);
  const fetchImpl: EgressFetchImpl | undefined =
    options.fetchImpl ??
    (typeof fetch === "function"
      ? (input, init) => fetch(input, init)
      : undefined);
  if (fetchImpl === undefined) {
    throw new PermanentProviderError("fetch is not available", {
      provider: "egress",
    });
  }
  try {
    return await fetchImpl(decision.url, options.init, decision);
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw classifyProviderError("egress", error, {
      fallbackKind: "transient",
    });
  }
}

function waitForAbortableLookup(
  lookupPromise: Promise<NodeDnsLookupAddress[]>,
  signal: AbortSignal | undefined,
): Promise<string[]> {
  return new Promise<string[]>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => {
      finish(() =>
        reject(
          new TransientProviderError("DNS resolution aborted", {
            provider: "egress",
            code: "timeout",
          }),
        ),
      );
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    lookupPromise.then(
      (rows) => {
        finish(() => {
          if (!Array.isArray(rows)) {
            reject(
              new TransientProviderError(
                "DNS resolver returned malformed results",
                { provider: "egress" },
              ),
            );
            return;
          }
          resolve(
            rows.map((row) =>
              typeof row === "object" &&
              row !== null &&
              typeof row.address === "string"
                ? row.address
                : "",
            ),
          );
        });
      },
      (error: unknown) => {
        finish(() => reject(error));
      },
    );
  });
}

/**
 * Node DNS resolver adapter. The module specifier is resolved lazily so this
 * file stays importable in non-Node/edge tests and callers can inject a fake
 * dns module without loading node:dns/promises.
 */
export function createNodeDnsResolver(
  dnsModule?: NodeDnsPromisesLike,
): HostResolver {
  return {
    async resolve(hostname, options) {
      if (options?.signal?.aborted) {
        throw new TransientProviderError("DNS resolution aborted", {
          provider: "egress",
          code: "timeout",
        });
      }
      let resolverModule = dnsModule;
      if (resolverModule === undefined) {
        if (typeof process === "undefined" || !process.versions?.node) {
          throw new PermanentProviderError(
            "Node DNS resolver is unavailable in this runtime",
            { provider: "egress" },
          );
        }
        const moduleSpecifier: string = "node:dns/promises";
        resolverModule = (await import(
          moduleSpecifier
        )) as unknown as NodeDnsPromisesLike;
      }
      const lookup = resolverModule.lookup.bind(resolverModule);
      const lookupPromise = lookup(hostname, { all: true, verbatim: true });
      return await waitForAbortableLookup(lookupPromise, options?.signal);
    },
  };
}

export interface DefaultEgressResolverOptions {
  /** Override runtime detection (tests or callers with known capabilities). */
  nodeDnsAvailable?: boolean;
  nodeDnsModule?: NodeDnsPromisesLike;
  /** Options forwarded to the DoH resolver when Node DNS is unavailable. */
  doh?: DohResolverOptions;
}

function runtimeHasNodeDns(): boolean {
  return (
    typeof process !== "undefined" &&
    process.versions !== undefined &&
    typeof process.versions.node === "string"
  );
}

/**
 * Build the runtime-appropriate fail-closed resolver: Node DNS when available,
 * otherwise fetch-based DoH. Neither path permits skipping DNS for hostname
 * endpoints; resolution failures reject and are classified as transient
 * (transport/timeout/SERVFAIL) or permanent (blocked/malformed/NXDOMAIN).
 *
 * This selection intentionally ignores NODE_ENV, VITEST, and every other
 * environment flag: production validation must never be bypassed by a leaked
 * test-mode variable. Tests that need deterministic address resolution must
 * explicitly inject a resolver through their harness/hook instead.
 *
 * Residual DNS-rebinding risk: the validated addresses can differ from the
 * addresses re-resolved when the underlying fetch connects (unless the caller
 * supplies a pinned fetchImpl or proxy), so platform-level egress controls
 * remain required; the validation itself is never skipped by environment
 * detection.
 */
export function createDefaultEgressResolver(
  options: DefaultEgressResolverOptions = {},
): HostResolver {
  const nodeDnsAvailable = options.nodeDnsAvailable ?? runtimeHasNodeDns();
  if (nodeDnsAvailable) return createNodeDnsResolver(options.nodeDnsModule);
  return createDohResolver(options.doh);
}
