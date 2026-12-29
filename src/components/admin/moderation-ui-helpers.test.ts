import { describe, expect, it } from "vitest";
import {
  COMPOSER_MODERATION_MESSAGES,
  COMPOSER_STATUS_CHECK_ERROR_MESSAGE,
  canSendComposer,
  moderationQueueBadge,
  resolveComposerModeration,
  shouldShowComposerStatusError,
} from "./shared/moderation-ui";

describe("moderationQueueBadge", () => {
  it("maps every moderation status to a distinct accurate descriptor", () => {
    expect(moderationQueueBadge({ moderationStatus: "pending" })).toEqual({
      label: "Waiting",
      variant: "outline",
      state: "pending",
    });
    expect(moderationQueueBadge({ moderationStatus: "failed" })).toEqual({
      label: "Failed",
      variant: "destructive",
      state: "failed",
    });
    expect(moderationQueueBadge({ moderationStatus: "skipped" })).toEqual({
      label: "Skipped",
      variant: "secondary",
      state: "skipped",
    });
    expect(moderationQueueBadge({ moderationStatus: "clean" })).toEqual({
      label: "Ready",
      variant: "outline",
      state: "clean",
    });
    expect(moderationQueueBadge({ moderationStatus: "flagged" })).toEqual({
      label: "Blocked",
      variant: "destructive",
      state: "flagged",
    });
  });

  it("treats file status flagged as blocked regardless of moderation status", () => {
    expect(
      moderationQueueBadge({
        status: "flagged",
        moderationStatus: "pending",
      }),
    ).toMatchObject({ label: "Blocked", state: "flagged" });
  });

  it("does not collapse failed and skipped into Waiting", () => {
    const labels = (
      ["pending", "failed", "skipped", "clean", "flagged"] as const
    )
      .map((moderationStatus) => moderationQueueBadge({ moderationStatus }))
      .map((badge) => badge.label);
    expect(new Set(labels).size).toBe(5);
  });
});

describe("resolveComposerModeration", () => {
  it("surfaces a status-query error as blocked, never as infinite pending", () => {
    expect(resolveComposerModeration({ statusQueryFailed: true })).toEqual({
      state: "blocked",
      message: COMPOSER_STATUS_CHECK_ERROR_MESSAGE,
    });
    expect(
      resolveComposerModeration({
        statusQueryFailed: true,
        status: { eligible: false, moderationStatus: "pending" },
      }),
    ).toEqual({
      state: "blocked",
      message: COMPOSER_STATUS_CHECK_ERROR_MESSAGE,
    });
  });

  it("distinguishes failed moderation from unconfigured skipped files", () => {
    const failed = resolveComposerModeration({
      statusQueryFailed: false,
      status: {
        status: "pending",
        eligible: false,
        moderationStatus: "failed",
      },
    });
    const skipped = resolveComposerModeration({
      statusQueryFailed: false,
      status: {
        status: "pending",
        eligible: false,
        moderationStatus: "skipped",
      },
    });
    expect(failed).toEqual({
      state: "blocked",
      message: COMPOSER_MODERATION_MESSAGES.failed,
    });
    expect(skipped).toEqual({
      state: "blocked",
      message: COMPOSER_MODERATION_MESSAGES.skipped,
    });
    expect(failed).not.toEqual(skipped);
    if (failed.state === "blocked" && skipped.state === "blocked") {
      expect(failed.message).not.toBe(skipped.message);
    }
  });

  it("keeps pending files pending and ready files ready", () => {
    expect(
      resolveComposerModeration({
        statusQueryFailed: false,
        status: {
          status: "pending",
          eligible: false,
          moderationStatus: "pending",
        },
      }),
    ).toEqual({ state: "pending" });
    expect(
      resolveComposerModeration({
        statusQueryFailed: false,
        status: {
          status: "pending",
          eligible: true,
          moderationStatus: "clean",
        },
      }),
    ).toEqual({ state: "ready" });
    // ALLOW_UNMODERATED_FILES bypass: eligible skipped files are ready.
    expect(
      resolveComposerModeration({
        statusQueryFailed: false,
        status: {
          status: "pending",
          eligible: true,
          moderationStatus: "skipped",
        },
      }),
    ).toEqual({ state: "ready" });
  });

  it("blocks flagged or failed files even if a row claims eligibility", () => {
    expect(
      resolveComposerModeration({
        statusQueryFailed: false,
        status: {
          status: "flagged",
          eligible: true,
          moderationStatus: "clean",
        },
      }),
    ).toEqual({
      state: "blocked",
      message: COMPOSER_MODERATION_MESSAGES.flagged,
    });
    expect(
      resolveComposerModeration({
        statusQueryFailed: false,
        status: {
          status: "pending",
          eligible: false,
          moderationStatus: "flagged",
        },
      }),
    ).toEqual({
      state: "blocked",
      message: COMPOSER_MODERATION_MESSAGES.flagged,
    });
    expect(
      resolveComposerModeration({
        statusQueryFailed: false,
        status: {
          status: "pending",
          eligible: true,
          moderationStatus: "failed",
        },
      }),
    ).toEqual({
      state: "blocked",
      message: COMPOSER_MODERATION_MESSAGES.failed,
    });
  });

  it("blocks files omitted after the status query loads instead of hanging pending", () => {
    expect(
      resolveComposerModeration({
        statusQueryFailed: false,
        statusQueryLoaded: false,
        status: undefined,
      }),
    ).toEqual({ state: "pending" });
    expect(
      resolveComposerModeration({
        statusQueryFailed: false,
        statusQueryLoaded: true,
        status: undefined,
      }),
    ).toEqual({
      state: "blocked",
      message: COMPOSER_MODERATION_MESSAGES.unavailable,
    });
  });

  it("blocks clean-but-ineligible files with a generic unavailable message", () => {
    expect(
      resolveComposerModeration({
        statusQueryFailed: false,
        status: {
          status: "pending",
          eligible: false,
          moderationStatus: "clean",
        },
      }),
    ).toEqual({
      state: "blocked",
      message: COMPOSER_MODERATION_MESSAGES.unavailable,
    });
  });
});

describe("canSendComposer", () => {
  const base = {
    sending: false,
    uploadingOrModerating: false,
    hasText: false,
    readyAttachmentCount: 0,
  };

  it("enables send only when idle and there is text or a ready attachment", () => {
    expect(canSendComposer(base)).toBe(false);
    expect(canSendComposer({ ...base, hasText: true })).toBe(true);
    expect(canSendComposer({ ...base, readyAttachmentCount: 1 })).toBe(true);
  });

  it("stays disabled while sending or while attachments are still working", () => {
    expect(canSendComposer({ ...base, sending: true, hasText: true })).toBe(
      false,
    );
    expect(
      canSendComposer({
        ...base,
        uploadingOrModerating: true,
        readyAttachmentCount: 1,
      }),
    ).toBe(false);
  });

  it("can send text even when status-query-blocked attachments are not ready", () => {
    expect(
      canSendComposer({
        ...base,
        hasText: true,
        readyAttachmentCount: 0,
      }),
    ).toBe(true);
  });
});

describe("shouldShowComposerStatusError", () => {
  it("shows the status-check alert only when the query error caused a block", () => {
    expect(
      shouldShowComposerStatusError({
        statusQueryFailed: false,
        attachments: [
          {
            fileId: "file-1",
            status: "blocked",
            error: COMPOSER_STATUS_CHECK_ERROR_MESSAGE,
          },
        ],
      }),
    ).toBe(false);

    expect(
      shouldShowComposerStatusError({
        statusQueryFailed: true,
        attachments: [
          {
            fileId: "file-1",
            status: "blocked",
            error: COMPOSER_MODERATION_MESSAGES.flagged,
          },
          {
            fileId: "file-2",
            status: "blocked",
            error: COMPOSER_MODERATION_MESSAGES.failed,
          },
          {
            fileId: "file-3",
            status: "blocked",
            error: COMPOSER_MODERATION_MESSAGES.skipped,
          },
        ],
      }),
    ).toBe(false);

    expect(
      shouldShowComposerStatusError({
        statusQueryFailed: true,
        attachments: [
          {
            fileId: "file-1",
            status: "blocked",
            error: COMPOSER_MODERATION_MESSAGES.flagged,
          },
          {
            fileId: "file-2",
            status: "blocked",
            error: COMPOSER_STATUS_CHECK_ERROR_MESSAGE,
          },
        ],
      }),
    ).toBe(true);
  });
});
