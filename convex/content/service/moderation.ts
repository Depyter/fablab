// Phase 7 content moderation domain service: db-free text bounds/helpers,
// moderation-staff DTO visibility policy, and OpenAI text moderation through
// the shared provider adapter. Convex endpoints in ../moderation.ts and the
// queued worker in ../moderationQueue.ts call these helpers; preflight stays
// fail-closed unless the explicit ALLOW_UNMODERATED_TEXT=true bypass is set.
import { ConvexError } from "convex/values";
import OpenAI from "openai";
import {
  evaluatePolicy,
  hasPlatformPrivilege,
  type OrgRole,
} from "../../../shared/policy";
import { textModerationBypassEnabled } from "../../filesGateway/service";
import { getOpenAiConfig } from "../../lib/config";
import { ProviderError } from "../../lib/providers/errors";
import {
  moderateTexts,
  type OpenAiModerationClient,
} from "../../lib/providers/openai";
import { truncateUtf16Safe } from "../../lib/text";

export { textModerationBypassEnabled };

const MAX_TEXTS = 50;
const MAX_TEXT_LENGTH = 10_000;
const MAX_TOTAL_TEXT_LENGTH = 50_000;
const MODERATION_TIMEOUT_MS = 10_000;
const MAX_ERROR_MESSAGE_LENGTH = 500;

/**
 * Shared input bounds. Content mutations must reject text beyond these limits
 * so every stored text fits the moderation queue without truncation.
 */
export const MODERATION_LIMITS = {
  maxTexts: 20,
  maxTextLength: 10_000,
  maxTotalTextLength: 50_000,
  maxTitleLength: 200,
  maxDescriptionLength: 5_000,
  maxCategoryLength: 100,
  maxTypeLength: 100,
  maxUnitLength: 50,
  maxColorLength: 100,
  maxTags: 20,
  maxTagLength: 50,
  maxRequirements: 20,
  maxRequirementLength: 500,
  maxNotesLength: 5_000,
  maxFormResponsesLength: 10_000,
} as const;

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
>(doc: T): T {
  const {
    moderationStatus: _moderationStatus,
    moderationCategory: _moderationCategory,
    moderationTaskId: _moderationTaskId,
    ...rest
  } = doc;
  return rest as T;
}

let openaiClient: OpenAI | null = null;
let openaiClientKey: string | undefined;
function getOpenAI(apiKey: string): OpenAI {
  if (!openaiClient || openaiClientKey !== apiKey) {
    openaiClient = new OpenAI({
      apiKey,
      timeout: MODERATION_TIMEOUT_MS,
    });
    openaiClientKey = apiKey;
  }
  return openaiClient;
}

function redactModerationSecrets(value: string): string {
  let redacted = value;
  const apiKey = getOpenAiConfig().apiKey;
  if (apiKey) {
    redacted = redacted.split(apiKey).join("[redacted]");
  }
  return redacted
    .replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, "[redacted]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]");
}

function stripControlCharacters(value: string): string {
  let out = "";
  for (const char of value) {
    const code = char.charCodeAt(0);
    out += code < 32 || code === 127 ? " " : char;
  }
  return out;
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
 * keys/Bearer tokens redacted, control characters stripped, and are bounded.
 */
export function sanitizeModerationErrorMessage(
  error: unknown,
  maxLength: number = MAX_ERROR_MESSAGE_LENGTH,
): string {
  let raw: string;
  if (error instanceof ProviderError) {
    raw = providerSafeMessage(error);
  } else if (error instanceof Error) {
    raw = redactModerationSecrets(error.message);
  } else if (typeof error === "string") {
    raw = redactModerationSecrets(error);
  } else {
    raw = "Unknown moderation error";
  }
  const normalized = stripControlCharacters(raw).replace(/\s+/g, " ").trim();
  const bounded = normalized || "Unknown moderation error";
  return truncateUtf16Safe(bounded, maxLength);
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

  const sdk = getOpenAI(apiKey);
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
