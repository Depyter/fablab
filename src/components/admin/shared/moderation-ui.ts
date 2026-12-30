// Framework-free moderation presentation helpers (unit tested directly).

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

const MODERATION_BADGES = {
  clean: { label: "Ready", variant: "outline" },
  failed: { label: "Failed", variant: "destructive" },
  skipped: { label: "Skipped", variant: "secondary" },
  pending: { label: "Waiting", variant: "outline" },
} satisfies Record<
  "clean" | "failed" | "skipped" | "pending",
  { label: string; variant: ModerationBadgeVariant }
>;

function badgeFor(
  state: "clean" | "failed" | "skipped" | "pending",
): ModerationBadgeDescriptor {
  return { ...MODERATION_BADGES[state], state };
}

/** Distinct badge descriptor for every file moderation status. */
export function moderationQueueBadge(
  file: ModerationFileLike,
): ModerationBadgeDescriptor {
  if (file.moderationStatus === "flagged" || file.status === "flagged") {
    return { label: "Blocked", variant: "destructive", state: "flagged" };
  }
  if (file.moderationStatus === "clean") return badgeFor("clean");
  if (file.moderationStatus === "failed") return badgeFor("failed");
  if (file.moderationStatus === "skipped") return badgeFor("skipped");
  return badgeFor("pending");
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

function blocked(message: string): ComposerModerationOutcome {
  return { state: "blocked", message };
}

/** Resolve the chat composer's attachment verdict from its moderation row. */
export function resolveComposerModeration(input: {
  statusQueryFailed: boolean;
  statusQueryLoaded?: boolean;
  status?: FileStatusLike;
}): ComposerModerationOutcome {
  if (input.statusQueryFailed) {
    return blocked(COMPOSER_STATUS_CHECK_ERROR_MESSAGE);
  }
  const status = input.status;
  if (!status) {
    return input.statusQueryLoaded
      ? blocked(COMPOSER_MODERATION_MESSAGES.unavailable)
      : { state: "pending" };
  }
  if (status.status === "flagged" || status.moderationStatus === "flagged") {
    return blocked(COMPOSER_MODERATION_MESSAGES.flagged);
  }
  if (status.moderationStatus === "failed") {
    return blocked(COMPOSER_MODERATION_MESSAGES.failed);
  }
  if (status.moderationStatus === "pending") return { state: "pending" };
  if (status.eligible) return { state: "ready" };
  if (status.moderationStatus === "skipped") {
    return blocked(COMPOSER_MODERATION_MESSAGES.skipped);
  }
  return blocked(COMPOSER_MODERATION_MESSAGES.unavailable);
}

/** Show the status-check error only when it actually blocked an attachment. */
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
