// Content moderation helpers: text bounds/policy helpers and fail-closed error
// sanitization.
import { ConvexError } from "convex/values";
import {
  evaluatePolicy,
  hasPlatformPrivilege,
  type OrgRole,
} from "../../../shared/policy";
import { isRecord } from "../../../shared/primitives";
import { env } from "../../_generated/server";
import { textModerationBypassEnabled } from "../../filesGateway/service";
import { sanitizeProviderErrorMessage } from "../../lib/providers/errors";
import { MODERATION_LIMITS } from "./limits";

export { MODERATION_LIMITS, textModerationBypassEnabled };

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

// Reduces moderation errors to safe classification/status text; arbitrary
// errors have keys redacted, controls stripped, and are bounded.
export function sanitizeModerationErrorMessage(
  error: unknown,
  maxLength: number = MAX_ERROR_MESSAGE_LENGTH,
): string {
  const apiKey = env.OPENAI_API_KEY?.trim() || undefined;
  let raw: string;
  if (
    error instanceof ConvexError &&
    isRecord(error.data) &&
    typeof error.data.message === "string"
  ) {
    raw = error.data.message;
  } else if (error instanceof Error) {
    raw = error.message;
  } else if (typeof error === "string") {
    raw = error;
    if (error.includes("__convexWorkpoolNonRetryable")) {
      try {
        const parsed: unknown = JSON.parse(error);
        if (isRecord(parsed) && typeof parsed.message === "string") {
          raw = parsed.message;
        }
      } catch {
        // Keep raw string when not valid JSON.
      }
    }
  } else {
    raw = "Unknown moderation error";
  }
  return sanitizeProviderErrorMessage(raw, {
    extraSecrets: apiKey ? [apiKey] : [],
    fallback: "Unknown moderation error",
    maxLength,
  });
}
