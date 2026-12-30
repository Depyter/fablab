// Content moderation domain service: db-free text bounds/helpers,
// moderation-staff DTO visibility policy, and OpenAI text moderation through
// the shared provider adapter. Convex endpoints in ../moderation.ts and the
// queued worker in ../moderationQueue.ts call these helpers; preflight stays
// fail-closed unless the explicit ALLOW_UNMODERATED_TEXT=true bypass is set.
import { ConvexError } from "convex/values";
import {
  evaluatePolicy,
  hasPlatformPrivilege,
  type OrgRole,
} from "../../../shared/policy";
import { textModerationBypassEnabled } from "../../filesGateway/service";
import { getOpenAiConfig } from "../../lib/config";
import {
  ProviderError,
  sanitizeProviderErrorMessage,
} from "../../lib/providers/errors";
import {
  getOpenAiClient,
  moderateTexts,
  type OpenAiModerationClient,
} from "../../lib/providers/openai";
import { MODERATION_LIMITS } from "./limits";

export { MODERATION_LIMITS, textModerationBypassEnabled };

const MAX_TEXTS = 50;
const MAX_TEXT_LENGTH = 10_000;
const MAX_TOTAL_TEXT_LENGTH = 50_000;
const MODERATION_TIMEOUT_MS = 10_000;
const MAX_ERROR_MESSAGE_LENGTH = 500;

export function assertMaxLength(
  value: string,
  field: string,
  maxLength: number,
): void {
  if (typeof value !== "string") {
    throw new ConvexError(`${field} must be a string`);
  }
  if (value.length > maxLength) {
    throw new ConvexError(`${field} must be at most ${maxLength} characters`);
  }
}

export function normalizeBoundedText(
  value: string,
  field: string,
  maxLength: number,
): string {
  if (typeof value !== "string") {
    throw new ConvexError(`${field} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw new ConvexError(`${field} must be at most ${maxLength} characters`);
  }
  return trimmed;
}

export function sameTextList(
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
): boolean {
  if (a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
}

type ModerationStaffActor = {
  orgRole: OrgRole | null;
  effectiveOrgRole?: OrgRole | null;
  platformAdmin?: boolean;
  profile: { privileges?: ReadonlyArray<string> };
};

/**
 * True for staff-tier viewers who may see all moderation states + fields.
 * Delegates to the shared policy engine (`session.manage`) so staff roles and
 * platform-admin members follow the same rules as every other authz gate.
 */
export function isModerationStaff(actor: ModerationStaffActor): boolean {
  const orgRole =
    actor.effectiveOrgRole !== undefined
      ? actor.effectiveOrgRole
      : actor.orgRole;
  const platformAdmin =
    actor.platformAdmin ??
    hasPlatformPrivilege(actor.profile.privileges, "platform.admin");
  return evaluatePolicy(
    {
      actorStatus: "active",
      orgRole,
      relationship: "none",
      platformAdmin,
    },
    "session.manage",
  ).allowed;
}

/** Remove internal moderation metadata from a DTO for non-staff viewers. */
export function stripModerationMetadata<
  T extends {
    moderationStatus?: unknown;
    moderationCategory?: unknown;
    moderationTaskId?: unknown;
  },
>(
  doc: T,
): Omit<T, "moderationStatus" | "moderationCategory" | "moderationTaskId"> {
  const {
    moderationStatus: _moderationStatus,
    moderationCategory: _moderationCategory,
    moderationTaskId: _moderationTaskId,
    ...rest
  } = doc;
  return rest;
}

const SAFE_OPENAI_VALIDATION_MESSAGES: ReadonlySet<string> = new Set([
  "OPENAI_API_KEY is not configured",
  "OpenAI moderation response is malformed: invalid JSON",
  "OpenAI moderation response is malformed",
]);

function providerSafeMessage(error: ProviderError): string {
  const base =
    error.provider === "openai"
      ? "OpenAI moderation request failed"
      : `${error.provider} request failed`;
  if (
    error.provider === "openai" &&
    error.code === "timeout" &&
    error.status === undefined
  ) {
    return "OpenAI moderation request timed out";
  }
  if (SAFE_OPENAI_VALIDATION_MESSAGES.has(error.message)) {
    return error.message;
  }
  if (
    error.provider === "openai" &&
    (error.message.startsWith("Moderation results incomplete: ") ||
      /^Moderation result \d+ is malformed(?:$|: (?:flagged must be boolean|categories must be an object))$/.test(
        error.message,
      ))
  ) {
    return error.message;
  }
  return error.status !== undefined
    ? `${base} with status ${error.status}`
    : base;
}

/**
 * Fail-closed moderation error formatter for logs, task `lastError`, and audit
 * details. ProviderErrors are reduced to safe classification/status text (never
 * raw SDK bodies, request data, or causes); arbitrary errors have configured
 * keys/secrets redacted, control characters stripped, and are bounded.
 */
export function sanitizeModerationErrorMessage(
  error: unknown,
  maxLength: number = MAX_ERROR_MESSAGE_LENGTH,
): string {
  const apiKey = getOpenAiConfig().apiKey;
  let raw: string;
  if (error instanceof ProviderError) {
    raw = providerSafeMessage(error);
  } else if (error instanceof Error) {
    raw = error.message;
  } else if (typeof error === "string") {
    raw = error;
  } else {
    raw = "Unknown moderation error";
  }
  return sanitizeProviderErrorMessage(raw, {
    extraSecrets: apiKey ? [apiKey] : [],
    fallback: "Unknown moderation error",
    maxLength,
  });
}

/**
 * Run OpenAI text moderation across all provided text items through the shared
 * provider adapter and aggregate every result (all-results policy). Empty or
 * whitespace-only input is clean. Missing provider keys fail closed.
 *
 * Single provider attempt per call: the queued worker owns durable retries via
 * its scheduler, and the preflight action maps provider failures to a generic
 * unavailable error. SDK client errors are sanitized by the provider adapter
 * (`sanitizeOpenAiClientError`) so raw provider bodies/causes never escape.
 */
export async function moderateTextItems(
  texts: string[],
): Promise<{ flagged: boolean; categories: string }> {
  const { apiKey } = getOpenAiConfig();
  if (!apiKey) {
    throw new ConvexError("OPENAI_API_KEY is not configured");
  }
  if (!texts.some((text) => text.trim().length > 0)) {
    return { flagged: false, categories: "" };
  }

  const sdk = getOpenAiClient(apiKey, MODERATION_TIMEOUT_MS);
  const client: OpenAiModerationClient = {
    moderations: {
      create: async (params, options) =>
        await sdk.moderations.create(params, options),
    },
  };

  const result = await moderateTexts(texts, {
    apiKey,
    client,
    maxAttempts: 1,
    timeoutMs: MODERATION_TIMEOUT_MS,
  });
  return {
    flagged: result.flagged,
    categories: result.categories.join(", "),
  };
}

/**
 * Preflight text validation: enforce request bounds, honor the explicit
 * ALLOW_UNMODERATED_TEXT=true bypass, fail closed when the provider key is
 * missing, and translate provider failures into an opaque unavailable error.
 */
export async function validateTextContent(
  texts: string[],
): Promise<{ flagged: boolean; categories: string }> {
  if (texts.length > MAX_TEXTS) {
    throw new ConvexError(`texts must contain at most ${MAX_TEXTS} values`);
  }
  let totalLength = 0;
  for (const text of texts) {
    if (text.length > MAX_TEXT_LENGTH) {
      throw new ConvexError(
        `each text must be at most ${MAX_TEXT_LENGTH} characters`,
      );
    }
    totalLength += text.length;
    if (totalLength > MAX_TOTAL_TEXT_LENGTH) {
      throw new ConvexError(
        `texts must contain at most ${MAX_TOTAL_TEXT_LENGTH} characters in total`,
      );
    }
  }
  if (textModerationBypassEnabled()) {
    return { flagged: false, categories: "" };
  }
  if (!getOpenAiConfig().apiKey) {
    throw new ConvexError("Text moderation is not configured");
  }

  try {
    return await moderateTextItems(texts);
  } catch (error) {
    // Never log raw provider bodies/request details or errors/causes.
    const safeMessage =
      error instanceof ProviderError
        ? sanitizeModerationErrorMessage(error)
        : "unexpected moderation error";
    console.error("Text content validation failed:", safeMessage);
    throw new ConvexError("Text moderation is unavailable");
  }
}
