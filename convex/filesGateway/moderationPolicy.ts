// Fail-closed file eligibility. Only ALLOW_UNMODERATED_FILES bypasses skipped
// file moderation; missing keys or preview/dev env never bypass.
// ALLOW_UNMODERATED_TEXT is text-only and never affects files.
import type { Doc } from "../_generated/dataModel";
import {
  isUnmoderatedFilesAllowed,
  isUnmoderatedTextAllowed,
} from "../lib/config";
import { isFileModerationVisible } from "../lib/moderationState";
export function moderationBypassEnabled(): boolean {
  return isUnmoderatedFilesAllowed();
}
export function textModerationBypassEnabled(): boolean {
  return isUnmoderatedTextAllowed();
}
export function isFileEligible(
  record: Pick<Doc<"fileRecords">, "status" | "moderationStatus">,
): boolean {
  if (record.status === "flagged") return false;
  return isFileModerationVisible(record.moderationStatus, {
    allowSkipped: moderationBypassEnabled(),
  });
}
