// Pure helpers for moderation presentation across the admin UI:
// - moderation-queue badge descriptors (pending/failed/skipped/clean/flagged)
// - chat composer attachment moderation outcomes and send readiness.
// Kept framework-free for direct unit testing.

export type FileModerationStatusValue =
  "pending" | "clean" | "flagged" | "failed" | "skipped" | (string & {});

export interface ModerationFileLike {
  status?: string;
  moderationStatus: FileModerationStatusValue;
}

export type ModerationBadgeVariant =
  "default" | "destructive" | "outline" | "secondary";

export interface ModerationBadgeDescriptor {
  label: string;
  variant: ModerationBadgeVariant;
  state: "flagged" | "clean" | "failed" | "skipped" | "pending";
}

/**
 * Distinct, accurate badge descriptors for every file moderation status.
 * `failed` (transient provider error) and `skipped` (moderation not
 * configured) must never collapse into the same "Waiting" badge as
 * `pending`.
 */
export function moderationQueueBadge(
  file: ModerationFileLike,
): ModerationBadgeDescriptor {
  if (file.moderationStatus === "flagged" || file.status === "flagged") {
    return { label: "Blocked", variant: "destructive", state: "flagged" };
  }
  switch (file.moderationStatus) {
    case "clean":
      return { label: "Ready", variant: "outline", state: "clean" };
    case "failed":
      return { label: "Failed", variant: "destructive", state: "failed" };
    case "skipped":
      return { label: "Skipped", variant: "secondary", state: "skipped" };
    case "pending":
      return { label: "Waiting", variant: "outline", state: "pending" };
    default:
      return { label: "Waiting", variant: "outline", state: "pending" };
  }
}

export interface FileStatusLike {
  status?: string;
  moderationStatus: FileModerationStatusValue;
  eligible: boolean;
}

export type ComposerModerationOutcome =
  | { state: "ready" }
  | { state: "pending" }
  | { state: "blocked"; message: string };

export const COMPOSER_STATUS_CHECK_ERROR_MESSAGE =
  "Couldn’t check attachment moderation status. Remove the file and try again.";

export const COMPOSER_MODERATION_MESSAGES = {
  flagged: "Removed by content moderation.",
  failed:
    "Moderation check failed. Remove the file and try uploading it again.",
  skipped:
    "Attachments aren’t available because moderation isn’t configured on this deployment.",
  unavailable: "This file isn’t available right now.",
} as const;

/**
 * Resolve what the chat composer should do with an attachment given its
 * moderation status row (or a failed/loaded status query). Preserves the
 * existing bypass semantics where an eligible `skipped` file is ready, while
 * checking `flagged` and `failed` before `eligible`, distinguishing `failed`
 * from `skipped` (unconfigured), blocking files omitted from a loaded status
 * response, and surfacing a query error instead of hanging on
 * "Checking moderation…".
 */
export function resolveComposerModeration(input: {
  statusQueryFailed: boolean;
  statusQueryLoaded?: boolean;
  status?: FileStatusLike;
}): ComposerModerationOutcome {
  if (input.statusQueryFailed) {
    return {
      state: "blocked",
      message: COMPOSER_STATUS_CHECK_ERROR_MESSAGE,
    };
  }
  const status = input.status;
  if (!status) {
    if (input.statusQueryLoaded) {
      return {
        state: "blocked",
        message: COMPOSER_MODERATION_MESSAGES.unavailable,
      };
    }
    return { state: "pending" };
  }
  if (status.status === "flagged" || status.moderationStatus === "flagged") {
    return {
      state: "blocked",
      message: COMPOSER_MODERATION_MESSAGES.flagged,
    };
  }
  if (status.moderationStatus === "failed") {
    return {
      state: "blocked",
      message: COMPOSER_MODERATION_MESSAGES.failed,
    };
  }
  if (status.moderationStatus === "pending") return { state: "pending" };
  if (status.eligible) return { state: "ready" };
  if (status.moderationStatus === "skipped") {
    return {
      state: "blocked",
      message: COMPOSER_MODERATION_MESSAGES.skipped,
    };
  }
  return {
    state: "blocked",
    message: COMPOSER_MODERATION_MESSAGES.unavailable,
  };
}

/**
 * Show the status-check query error alert only when the failed query actually
 * caused an attachment to be blocked (never misattributing a legitimate
 * flagged/failed/skipped/unavailable moderation outcome).
 */
export function shouldShowComposerStatusError(input: {
  statusQueryFailed: boolean;
  attachments: ReadonlyArray<{
    fileId?: string;
    status: string;
    error?: string;
  }>;
}): boolean {
  if (!input.statusQueryFailed) return false;
  return input.attachments.some(
    (attachment) =>
      attachment.fileId !== undefined &&
      attachment.status === "blocked" &&
      attachment.error === COMPOSER_STATUS_CHECK_ERROR_MESSAGE,
  );
}

export interface ComposerReadinessInput {
  sending: boolean;
  uploadingOrModerating: boolean;
  hasText: boolean;
  readyAttachmentCount: number;
}

/** Whether the chat composer's send button should be enabled. */
export function canSendComposer(input: ComposerReadinessInput): boolean {
  return (
    !input.sending &&
    !input.uploadingOrModerating &&
    (input.hasText || input.readyAttachmentCount > 0)
  );
}
