// OpenAI moderation provider adapter.
//
// One place for request shape, timeout/abort handling, transient-only retries
// with exponential backoff, response cardinality/shape validation, and
// normalized category verdicts. No domain/ctx/db imports: callers inject
// `client` (e.g. OpenAI SDK or test fake) or `fetchImpl` (global fetch/fake).
import {
  aggregateModerationResults,
  assertModerationResultsComplete,
  type ModerationAggregation,
} from "../../../shared/media";
import { MODERATION_CATEGORY_LABELS } from "../../constants";
import { getOpenAiConfig } from "../config";
import {
  classifyProviderError,
  isTransientHttpStatus,
  isTransientProviderError,
  PermanentProviderError,
  ProviderError,
  TransientProviderError,
} from "./errors";

export const OPENAI_MODERATION_MODEL = "omni-moderation-latest";
export const OPENAI_MODERATION_ENDPOINT =
  "https://api.openai.com/v1/moderations";
export const DEFAULT_OPENAI_MODERATION_TIMEOUT_MS = 10_000;
export const DEFAULT_OPENAI_MODERATION_MAX_ATTEMPTS = 3;
export const DEFAULT_OPENAI_MODERATION_RETRY_BASE_MS = 500;
export const DEFAULT_OPENAI_MODERATION_RETRY_MAX_MS = 5_000;

export type ModerationInput =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface ModerationVerdict {
  flagged: boolean;
  categories: string[];
}

export interface ModerationResult extends ModerationVerdict {
  results: ModerationVerdict[];
}

export interface OpenAiModerationClient {
  moderations: {
    create(
      params: { model: string; input: ModerationInput[] },
      options?: { signal?: AbortSignal },
    ): Promise<unknown>;
  };
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface OpenAiModerationOptions {
  /** Explicit API key; falls back to typed config (OPENAI_API_KEY). */
  apiKey?: string;
  /** Injectable SDK-like client. Takes precedence over fetchImpl. */
  client?: OpenAiModerationClient;
  /** Injectable fetch implementation (defaults to globalThis.fetch). */
  fetchImpl?: FetchLike;
  model?: string;
  endpoint?: string;
  timeoutMs?: number;
  maxAttempts?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  sleep?: (delayMs: number) => Promise<void>;
  categoryLabels?: Record<string, string>;
}

interface ResolvedOpenAiModerationConfig {
  apiKey: string | undefined;
  client: OpenAiModerationClient | undefined;
  fetchImpl: FetchLike | undefined;
  model: string;
  endpoint: string;
  timeoutMs: number;
  maxAttempts: number;
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
  sleep: (delayMs: number) => Promise<void>;
  categoryLabels: Record<string, string>;
}

function defaultSleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function defaultFetch(): FetchLike {
  if (typeof fetch !== "function") {
    throw new PermanentProviderError("fetch is not available", {
      provider: "openai",
    });
  }
  return (input, init) => fetch(input, init);
}

function validateCategoryLabels(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("categoryLabels must be a non-null object");
  }
  const labels: Record<string, string> = {};
  for (const [key, label] of Object.entries(value)) {
    if (typeof label !== "string") {
      throw new Error(`categoryLabels.${key} must be a string`);
    }
    labels[key] = label;
  }
  return labels;
}

function positiveNumberOption(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  const resolved = value ?? fallback;
  if (
    typeof resolved !== "number" ||
    !Number.isFinite(resolved) ||
    resolved <= 0
  ) {
    throw new Error(`${name} must be a positive finite number`);
  }
  return resolved;
}

function nonNegativeNumberOption(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  const resolved = value ?? fallback;
  if (
    typeof resolved !== "number" ||
    !Number.isFinite(resolved) ||
    resolved < 0
  ) {
    throw new Error(`${name} must be a non-negative finite number`);
  }
  return resolved;
}

function resolveOptions(
  options: OpenAiModerationOptions,
): ResolvedOpenAiModerationConfig {
  const maxAttempts =
    options.maxAttempts ?? DEFAULT_OPENAI_MODERATION_MAX_ATTEMPTS;
  if (
    typeof maxAttempts !== "number" ||
    !Number.isSafeInteger(maxAttempts) ||
    maxAttempts < 1
  ) {
    throw new Error("maxAttempts must be a positive safe integer");
  }
  const model = options.model ?? OPENAI_MODERATION_MODEL;
  if (typeof model !== "string" || model.trim().length === 0) {
    throw new Error("model must be a non-empty string");
  }
  const endpoint = options.endpoint ?? OPENAI_MODERATION_ENDPOINT;
  if (typeof endpoint !== "string" || endpoint.trim().length === 0) {
    throw new Error("endpoint must be a non-empty string");
  }
  const apiKey =
    options.apiKey !== undefined
      ? options.apiKey.length > 0
        ? options.apiKey
        : undefined
      : getOpenAiConfig().apiKey;
  return {
    apiKey,
    client: options.client,
    fetchImpl:
      options.client === undefined
        ? (options.fetchImpl ?? defaultFetch())
        : undefined,
    model,
    endpoint,
    timeoutMs: positiveNumberOption(
      options.timeoutMs,
      DEFAULT_OPENAI_MODERATION_TIMEOUT_MS,
      "timeoutMs",
    ),
    maxAttempts,
    retryBaseDelayMs: nonNegativeNumberOption(
      options.retryBaseDelayMs,
      DEFAULT_OPENAI_MODERATION_RETRY_BASE_MS,
      "retryBaseDelayMs",
    ),
    retryMaxDelayMs: nonNegativeNumberOption(
      options.retryMaxDelayMs,
      DEFAULT_OPENAI_MODERATION_RETRY_MAX_MS,
      "retryMaxDelayMs",
    ),
    sleep: options.sleep ?? defaultSleep,
    categoryLabels: validateCategoryLabels(
      options.categoryLabels === undefined
        ? MODERATION_CATEGORY_LABELS
        : options.categoryLabels,
    ),
  };
}

function validateInputs(
  inputs: ReadonlyArray<ModerationInput>,
): ModerationInput[] {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new PermanentProviderError(
      "OpenAI moderation requires at least one input",
      { provider: "openai" },
    );
  }
  const normalized: ModerationInput[] = [];
  for (let index = 0; index < inputs.length; index += 1) {
    const input: unknown = inputs[index];
    if (typeof input !== "object" || input === null) {
      throw new PermanentProviderError(
        `Moderation input ${index} is malformed`,
        { provider: "openai" },
      );
    }
    const candidate = input as {
      type?: unknown;
      text?: unknown;
      image_url?: unknown;
    };
    if (candidate.type === "text") {
      if (typeof candidate.text !== "string") {
        throw new PermanentProviderError(
          `Moderation input ${index} is malformed: text must be a string`,
          { provider: "openai" },
        );
      }
      normalized.push({ type: "text", text: candidate.text });
      continue;
    }
    if (candidate.type === "image_url") {
      const imageUrl = candidate.image_url;
      if (
        typeof imageUrl !== "object" ||
        imageUrl === null ||
        typeof (imageUrl as { url?: unknown }).url !== "string" ||
        (imageUrl as { url: string }).url.length === 0
      ) {
        throw new PermanentProviderError(
          `Moderation input ${index} is malformed: image_url.url must be a non-empty string`,
          { provider: "openai" },
        );
      }
      normalized.push({
        type: "image_url",
        image_url: { url: (imageUrl as { url: string }).url },
      });
      continue;
    }
    throw new PermanentProviderError(
      `Moderation input ${index} is malformed: unsupported type ${String(candidate.type)}`,
      { provider: "openai" },
    );
  }
  return normalized;
}

/**
 * Validate the provider payload (fail-closed cardinality/shape) and normalize
 * each item plus the aggregate verdict. Category keys map to human-readable
 * labels (unknown keys fall back to the raw key), sorted deterministically.
 */
export function parseModerationResponse(
  response: unknown,
  expectedCount: number,
  categoryLabels: Record<string, string> = MODERATION_CATEGORY_LABELS,
): ModerationResult {
  const labels = validateCategoryLabels(categoryLabels);
  const results =
    typeof response === "object" && response !== null && "results" in response
      ? (response as { results?: unknown }).results
      : undefined;
  try {
    assertModerationResultsComplete(results, expectedCount);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new PermanentProviderError(message, {
      provider: "openai",
      cause: error,
    });
  }
  const normalizedResults: ModerationVerdict[] = results.map((result) => {
    const categoryObject = (result.categories ?? {}) as Record<string, unknown>;
    const categories = Object.entries(categoryObject)
      .filter(([, value]) => value === true)
      .map(([key]) => labels[key] ?? key);
    const deduped = [...new Set(categories)].sort();
    return {
      // Fail closed even if the provider's flagged bit disagrees with active
      // category labels (`flagged: false` + enabled category => flagged).
      flagged: result.flagged === true || deduped.length > 0,
      categories: deduped,
    };
  });
  const aggregated: ModerationAggregation =
    aggregateModerationResults(normalizedResults);
  return {
    flagged: aggregated.flagged,
    categories: aggregated.categories,
    results: normalizedResults,
  };
}

async function withTimeout<T>(
  timeoutMs: number,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const timeoutError = new TransientProviderError(
        `OpenAI moderation request timed out after ${timeoutMs}ms`,
        { provider: "openai", code: "timeout" },
      );
      // Reject before aborting so a listener-triggered rejection cannot win
      // the race against the timeout classification.
      reject(timeoutError);
      try {
        controller.abort();
      } catch {
        // Ignore synchronous abort listener failures; timeout still wins.
      }
    }, timeoutMs);
  });
  try {
    const operationPromise = Promise.resolve().then(() =>
      operation(controller.signal),
    );
    return await Promise.race([operationPromise, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface ModerationRequest {
  model: string;
  input: ModerationInput[];
}

/**
 * Sanitize errors thrown by an injected SDK-like client: classify with the
 * shared provider rules, then discard the raw message/cause/body so provider
 * response text can never leak into errors or logs.
 */
function sanitizeOpenAiClientError(error: unknown): ProviderError {
  const classified = classifyProviderError("openai", error, {
    fallbackKind: "transient",
  });
  const message =
    classified.status !== undefined
      ? `OpenAI moderation request failed with status ${classified.status}`
      : "OpenAI moderation request failed";
  const options = {
    provider: "openai",
    ...(classified.status !== undefined ? { status: classified.status } : {}),
    ...(classified.code !== undefined ? { code: classified.code } : {}),
  };
  return classified.kind === "transient"
    ? new TransientProviderError(message, options)
    : new PermanentProviderError(message, options);
}

async function invokeOpenAiModeration(
  request: ModerationRequest,
  config: ResolvedOpenAiModerationConfig,
): Promise<ModerationResult> {
  if (config.client !== undefined) {
    const client = config.client;
    let response: unknown;
    try {
      response = await withTimeout(config.timeoutMs, (signal) =>
        client.moderations.create(request, { signal }),
      );
    } catch (error) {
      // The only trusted ProviderError here is our own timeout wrapper (safe,
      // no provider body); anything else is sanitized before surfacing.
      if (error instanceof ProviderError && error.code === "timeout") {
        throw error;
      }
      throw sanitizeOpenAiClientError(error);
    }
    return parseModerationResponse(
      response,
      request.input.length,
      config.categoryLabels,
    );
  }
  const fetchImpl = config.fetchImpl;
  if (fetchImpl === undefined) {
    throw new PermanentProviderError("fetch is not available", {
      provider: "openai",
    });
  }
  if (config.apiKey === undefined) {
    throw new PermanentProviderError("OPENAI_API_KEY is not configured", {
      provider: "openai",
    });
  }
  try {
    // Keep the deadline/AbortController active across both fetch and body
    // consumption (success and error paths) so a stalled response body cannot
    // hang moderation past timeoutMs.
    return await withTimeout(config.timeoutMs, async (signal) => {
      let response: Response;
      try {
        response = await fetchImpl(config.endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${config.apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(request),
          signal,
        });
      } catch (error) {
        // Sanitize fetchImpl-thrown errors exactly like the SDK client path:
        // classify transient/permanent but discard raw message/cause/body
        // (thrown values may be Errors, strings, or plain objects carrying
        // secrets). Our own timeout (code "timeout") can only win the outer
        // race and is preserved there, never here.
        throw sanitizeOpenAiClientError(error);
      }
      if (!response.ok) {
        // Drain/cancel the body best-effort inside the timeout boundary, but
        // never persist or include raw provider response bodies in errors.
        try {
          if (typeof response.text === "function") {
            await response.text();
          }
        } catch {
          // Status code drives classification; body detail is intentionally ignored.
        }
        const message = `OpenAI moderation request failed with status ${response.status}`;
        if (isTransientHttpStatus(response.status)) {
          throw new TransientProviderError(message, {
            provider: "openai",
            status: response.status,
          });
        }
        throw new PermanentProviderError(message, {
          provider: "openai",
          status: response.status,
        });
      }
      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        // Omit cause because JSON parse errors can echo a prefix of the body.
        throw new PermanentProviderError(
          "OpenAI moderation response is malformed: invalid JSON",
          { provider: "openai" },
        );
      }
      return parseModerationResponse(
        payload,
        request.input.length,
        config.categoryLabels,
      );
    });
  } catch (error) {
    // Preserve our own timeout exactly; preserve ProviderErrors constructed
    // by this adapter (status/invalid-JSON/parse errors, already generic).
    // Anything else (e.g. a spoofed response accessor throwing a raw value)
    // is sanitized like the client/fetch paths — never classifyProviderError,
    // which would preserve the raw message and cause.
    if (error instanceof ProviderError) throw error;
    throw sanitizeOpenAiClientError(error);
  }
}

/**
 * Run moderation across text/image inputs with timeout, transient-only retries
 * and backoff, complete-result validation, and normalized verdicts.
 */
export async function moderateInputs(
  inputs: ReadonlyArray<ModerationInput>,
  options: OpenAiModerationOptions = {},
): Promise<ModerationResult> {
  const normalizedInputs = validateInputs(inputs);
  const config = resolveOptions(options);
  if (config.client === undefined && config.apiKey === undefined) {
    throw new PermanentProviderError("OPENAI_API_KEY is not configured", {
      provider: "openai",
    });
  }
  const request: ModerationRequest = {
    model: config.model,
    input: normalizedInputs,
  };
  let lastError: ProviderError | undefined;
  for (let attempt = 0; attempt < config.maxAttempts; attempt += 1) {
    try {
      return await invokeOpenAiModeration(request, config);
    } catch (error) {
      const providerError =
        error instanceof ProviderError
          ? error
          : sanitizeOpenAiClientError(error);
      lastError = providerError;
      if (
        !isTransientProviderError(providerError) ||
        attempt + 1 >= config.maxAttempts
      ) {
        throw providerError;
      }
      const delayMs = Math.min(
        config.retryMaxDelayMs,
        config.retryBaseDelayMs * 2 ** attempt,
      );
      if (delayMs > 0) await config.sleep(delayMs);
    }
  }
  throw (
    lastError ??
    new TransientProviderError("OpenAI moderation request failed", {
      provider: "openai",
    })
  );
}

/** Convenience wrapper: filter blank texts, skip provider when nothing remains. */
export async function moderateTexts(
  texts: ReadonlyArray<string>,
  options: OpenAiModerationOptions = {},
): Promise<ModerationResult> {
  if (!Array.isArray(texts)) {
    throw new PermanentProviderError("texts must be an array", {
      provider: "openai",
    });
  }
  const inputs: ModerationInput[] = [];
  for (const text of texts) {
    if (typeof text !== "string") {
      throw new PermanentProviderError("moderation texts must be strings", {
        provider: "openai",
      });
    }
    if (text.trim().length === 0) continue;
    inputs.push({ type: "text", text });
  }
  if (inputs.length === 0) {
    return { flagged: false, categories: [], results: [] };
  }
  return await moderateInputs(inputs, options);
}
