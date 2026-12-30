// Content moderation helpers: text bounds/policy helpers, fail-closed error
// sanitization, and OpenAI text moderation through the shared adapter.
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
function requireString(value: string, field: string): string {
  if (typeof value !== "string") {
    throw new ConvexError(`${field} must be a string`);
  }
  return value;
}
export function assertMaxLength(
  value: string,
  field: string,
  maxLength: number,
): void {
  if (requireString(value, field).length > maxLength) {
    throw new ConvexError(`${field} must be at most ${maxLength} characters`);
  }
}
export function normalizeBoundedText(
  value: string,
  field: string,
  maxLength: number,
): string {
  const trimmed = requireString(value, field).trim();
  if (trimmed.length > maxLength) {
    throw new ConvexError(`${field} must be at most ${maxLength} characters`);
  }
  return trimmed;
}
export function sameTextList(
  a: ReadonlyArray<string>,
  b: ReadonlyArray<string>,
): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}
type ModerationStaffActor = {
  orgRole: OrgRole | null;
  effectiveOrgRole?: OrgRole | null;
  platformAdmin?: boolean;
  profile: { privileges?: ReadonlyArray<string> };
};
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
// Reduces ProviderErrors to safe classification/status text; arbitrary errors
// have keys redacted, controls stripped, and are bounded.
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
export async function moderateTextItems(
  texts: string[],
): Promise<{ flagged: boolean; categories: string }> {
  const { apiKey } = getOpenAiConfig();
  if (!apiKey) throw new ConvexError("OPENAI_API_KEY is not configured");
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
    const safeMessage =
      error instanceof ProviderError
        ? sanitizeModerationErrorMessage(error)
        : "unexpected moderation error";
    console.error("Text content validation failed:", safeMessage);
    throw new ConvexError("Text moderation is unavailable");
  }
}
