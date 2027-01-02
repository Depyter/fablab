// Fail-closed file eligibility. Only ALLOW_UNMODERATED_FILES bypasses skipped
// file moderation; missing keys or preview/dev env never bypass.
// ALLOW_UNMODERATED_TEXT is text-only and never affects files.
import type { Doc } from "../_generated/dataModel";
import { env } from "../_generated/server";
import { isFileModerationVisible } from "../lib/moderationState";
export function moderationBypassEnabled(): boolean {
  return env.ALLOW_UNMODERATED_FILES === "true";
}
export function textModerationBypassEnabled(): boolean {
  return env.ALLOW_UNMODERATED_TEXT === "true";
}
export function isFileEligible(
  record: Pick<Doc<"fileRecords">, "status" | "moderationStatus">,
): boolean {
  if (record.status === "flagged") return false;
  return isFileModerationVisible(record.moderationStatus, {
    allowSkipped: moderationBypassEnabled(),
  });
}
