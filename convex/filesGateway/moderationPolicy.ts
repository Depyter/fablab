// Files-gateway eligibility policy. A file is servable/claimable only when
// moderation completed clean, or when moderation was skipped and the
// deployment explicitly allows unmoderated files.
//
// Environment documentation:
// - ALLOW_UNMODERATED_FILES=true: the ONLY bypass, for deployments that
//   intentionally run without moderation.
// - OPENAI_API_KEY absence or VITE_ENV=preview|development is NOT a bypass:
//   skipped moderation stays ineligible (fail closed) unless the explicit
//   server flag above is set.
// Pending and flagged files are never eligible regardless of environment.
import type { Doc } from "../_generated/dataModel";

export function moderationBypassEnabled(): boolean {
  return process.env.ALLOW_UNMODERATED_FILES === "true";
}

export function isFileEligible(
  record: Pick<Doc<"fileRecords">, "status" | "moderationStatus">,
): boolean {
  if (record.status === "flagged" || record.moderationStatus === "flagged") {
    return false;
  }
  if (record.moderationStatus === "pending") return false;
  if (record.moderationStatus === "clean") return true;
  if (record.moderationStatus === "skipped") return moderationBypassEnabled();
  return false;
}
