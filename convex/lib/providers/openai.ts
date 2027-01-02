// OpenAI moderation helper over the stock SDK: one request, no SDK retries,
// fail-closed response validation, and secret-free Workpool error mapping.
import { isNonRetryableError, NonRetryableError } from "@convex-dev/workpool";
import OpenAI from "openai";
import {
  aggregateModerationResults,
  assertModerationResultsComplete,
} from "../../../shared/media";
import { isRecord } from "../../../shared/primitives";
import { env } from "../../_generated/server";
import { MODERATION_CATEGORY_LABELS } from "../../constants";

export const OPENAI_MODERATION_MODEL = "omni-moderation-latest";
export const DEFAULT_OPENAI_MODERATION_TIMEOUT_MS = 10_000;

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

let cachedClient: OpenAI | null = null;
let cachedClientKey: string | undefined;
let cachedClientTimeoutMs: number | undefined;

function getClient(apiKey: string, timeoutMs: number): OpenAI {
  if (
    cachedClient === null ||
    cachedClientKey !== apiKey ||
    cachedClientTimeoutMs !== timeoutMs
  ) {
    cachedClient = new OpenAI({ apiKey, timeout: timeoutMs, maxRetries: 0 });
    cachedClientKey = apiKey;
    cachedClientTimeoutMs = timeoutMs;
  }
  return cachedClient;
}

function isTransientHttpStatus(status: number): boolean {
  return (
    status === 408 ||
    status === 409 ||
    status === 425 ||
    status === 429 ||
    status >= 500
  );
}

function httpStatusOf(error: unknown): number | undefined {
  let candidate: unknown;
  if (
    typeof OpenAI.APIError === "function" &&
    error instanceof OpenAI.APIError
  ) {
    candidate = error.status;
  } else if (isRecord(error)) {
    candidate =
      error.status ??
      (isRecord(error.response) ? error.response.status : undefined);
  }
  return typeof candidate === "number" &&
    Number.isInteger(candidate) &&
    candidate >= 100 &&
    candidate <= 599
    ? candidate
    : undefined;
}

function normalizeProviderError(error: unknown): Error {
  if (isNonRetryableError(error) && error instanceof Error) return error;
  const status = httpStatusOf(error);
  if (status !== undefined) {
    const message = `OpenAI moderation request failed with status ${status}`;
    return isTransientHttpStatus(status)
      ? new Error(message)
      : new NonRetryableError(message);
  }
  if (
    (typeof OpenAI.APIConnectionTimeoutError === "function" &&
      error instanceof OpenAI.APIConnectionTimeoutError) ||
    (error instanceof Error &&
      (error.name.includes("Timeout") ||
        /\btimed?\s*out\b|\btimeout\b/i.test(error.message)))
  ) {
    return new Error("OpenAI moderation request timed out");
  }
  return new Error("OpenAI moderation request failed");
}

function validateInputs(
  inputs: ReadonlyArray<ModerationInput>,
): ModerationInput[] {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw new NonRetryableError(
      "OpenAI moderation requires at least one input",
    );
  }
  return inputs.map((input, index) => {
    if (!isRecord(input)) {
      throw new NonRetryableError(`Moderation input ${index} is malformed`);
    }
    if (input.type === "text" && typeof input.text === "string") {
      return { type: "text", text: input.text };
    }
    if (
      input.type === "image_url" &&
      isRecord(input.image_url) &&
      typeof input.image_url.url === "string" &&
      input.image_url.url.length > 0
    ) {
      return { type: "image_url", image_url: { url: input.image_url.url } };
    }
    throw new NonRetryableError(`Moderation input ${index} is malformed`);
  });
}

function parseModerationResponse(
  response: unknown,
  expectedCount: number,
): ModerationResult {
  const results =
    isRecord(response) && "results" in response ? response.results : undefined;
  try {
    assertModerationResultsComplete(results, expectedCount);
  } catch (error) {
    throw new NonRetryableError(
      error instanceof Error ? error.message : String(error),
    );
  }
  const normalized: ModerationVerdict[] = results.map((result) => {
    const categories = Object.entries(result.categories ?? {})
      .filter(([, value]) => value)
      .map(([key]) => MODERATION_CATEGORY_LABELS[key] ?? key);
    return {
      flagged: result.flagged,
      categories: [...new Set(categories)].sort(),
    };
  });
  return { ...aggregateModerationResults(normalized), results: normalized };
}

export async function moderateInputs(
  inputs: ReadonlyArray<ModerationInput>,
  options: { apiKey?: string; timeoutMs?: number } = {},
): Promise<ModerationResult> {
  const normalizedInputs = validateInputs(inputs);
  const apiKey = (options.apiKey ?? env.OPENAI_API_KEY)?.trim();
  if (!apiKey) {
    throw new NonRetryableError("OPENAI_API_KEY is not configured");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_OPENAI_MODERATION_TIMEOUT_MS;
  try {
    const response = await getClient(apiKey, timeoutMs).moderations.create({
      model: OPENAI_MODERATION_MODEL,
      input: normalizedInputs,
    });
    return parseModerationResponse(response, normalizedInputs.length);
  } catch (error) {
    throw normalizeProviderError(error);
  }
}
