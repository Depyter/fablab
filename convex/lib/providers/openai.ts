// OpenAI moderation helper over the stock SDK: one request, no SDK retries,
// fail-closed response validation, and secret-free normalized errors.
import OpenAI from "openai";
import {
  aggregateModerationResults,
  assertModerationResultsComplete,
} from "../../../shared/media";
import { isRecord } from "../../../shared/primitives";
import { MODERATION_CATEGORY_LABELS } from "../../constants";
import { getOpenAiConfig } from "../config";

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

export class ModerationRequestError extends Error {
  readonly retryable: boolean;
  readonly status: number | undefined;

  constructor(
    message: string,
    options: { retryable: boolean; status?: number },
  ) {
    super(message);
    this.name = "ModerationRequestError";
    this.retryable = options.retryable;
    this.status = options.status;
  }
}

export function isPermanentModerationError(error: unknown): boolean {
  return error instanceof ModerationRequestError && !error.retryable;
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
    cachedClient = new OpenAI({
      apiKey,
      timeout: timeoutMs,
      maxRetries: 0,
    });
    cachedClientKey = apiKey;
    cachedClientTimeoutMs = timeoutMs;
  }
  return cachedClient;
}

function permanent(message: string): ModerationRequestError {
  return new ModerationRequestError(message, { retryable: false });
}

function statusCodeFromUnknown(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined;
  const response = error.response;
  for (const candidate of [
    error.status,
    error.statusCode,
    error.httpStatus,
    isRecord(response) ? response.status : undefined,
  ]) {
    if (
      typeof candidate === "number" &&
      Number.isInteger(candidate) &&
      candidate >= 100 &&
      candidate <= 599
    ) {
      return candidate;
    }
  }
  return undefined;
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

function normalizeProviderError(error: unknown): ModerationRequestError {
  if (error instanceof ModerationRequestError) return error;
  const status = statusCodeFromUnknown(error);
  if (status !== undefined) {
    return new ModerationRequestError(
      `OpenAI moderation request failed with status ${status}`,
      { retryable: isTransientHttpStatus(status), status },
    );
  }
  const name = error instanceof Error ? error.name : "";
  const message = error instanceof Error ? error.message : "";
  if (
    name.includes("Timeout") ||
    /\btimed?\s*out\b|\btimeout\b/i.test(message)
  ) {
    return new ModerationRequestError("OpenAI moderation request timed out", {
      retryable: true,
    });
  }
  return new ModerationRequestError("OpenAI moderation request failed", {
    retryable: true,
  });
}

function validateInputs(
  inputs: ReadonlyArray<ModerationInput>,
): ModerationInput[] {
  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw permanent("OpenAI moderation requires at least one input");
  }
  return inputs.map((input, index) => {
    if (!isRecord(input)) {
      throw permanent(`Moderation input ${index} is malformed`);
    }
    if (input.type === "text") {
      if (typeof input.text !== "string") {
        throw permanent(`Moderation input ${index} is malformed`);
      }
      return { type: "text", text: input.text };
    }
    if (input.type === "image_url") {
      const imageUrl = input.image_url;
      if (
        !isRecord(imageUrl) ||
        typeof imageUrl.url !== "string" ||
        imageUrl.url.length === 0
      ) {
        throw permanent(`Moderation input ${index} is malformed`);
      }
      return { type: "image_url", image_url: { url: imageUrl.url } };
    }
    throw permanent(
      `Moderation input ${index} is malformed: unsupported type ${String(input.type)}`,
    );
  });
}

/** Validate provider payload (fail-closed) and normalize verdicts/labels. */
export function parseModerationResponse(
  response: unknown,
  expectedCount: number,
  categoryLabels: Record<string, string> = MODERATION_CATEGORY_LABELS,
): ModerationResult {
  const results =
    isRecord(response) && "results" in response ? response.results : undefined;
  try {
    assertModerationResultsComplete(results, expectedCount);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw permanent(message);
  }
  const normalized: ModerationVerdict[] = results.map((result) => {
    const categories = Object.entries(result.categories ?? {})
      .filter(([, value]) => value)
      .map(([key]) => categoryLabels[key] ?? key);
    return {
      flagged: result.flagged,
      categories: [...new Set(categories)].sort(),
    };
  });
  const aggregated = aggregateModerationResults(normalized);
  return { ...aggregated, results: normalized };
}

export async function moderateInputs(
  inputs: ReadonlyArray<ModerationInput>,
  options: { apiKey?: string; timeoutMs?: number } = {},
): Promise<ModerationResult> {
  const normalizedInputs = validateInputs(inputs);
  const apiKey = (options.apiKey ?? getOpenAiConfig().apiKey)?.trim();
  if (!apiKey) {
    throw permanent("OPENAI_API_KEY is not configured");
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

/** Filter blank texts; skip the provider entirely when nothing remains. */
export async function moderateTexts(
  texts: ReadonlyArray<string>,
  options: { apiKey?: string; timeoutMs?: number } = {},
): Promise<ModerationResult> {
  if (!Array.isArray(texts)) {
    throw permanent("texts must be an array");
  }
  const inputs: ModerationInput[] = [];
  for (const text of texts) {
    if (typeof text !== "string") {
      throw permanent("moderation texts must be strings");
    }
    if (text.trim().length > 0) inputs.push({ type: "text", text });
  }
  if (inputs.length === 0) {
    return { flagged: false, categories: [], results: [] };
  }
  return await moderateInputs(inputs, options);
}
