import { describe, expect, it } from "vitest";
import {
  COMPOSER_MODERATION_MESSAGES,
  COMPOSER_STATUS_CHECK_ERROR_MESSAGE,
  canSendComposer,
  moderationQueueBadge,
  resolveComposerModeration,
  shouldShowComposerStatusError,
} from "./shared/moderation-ui";

const msg = COMPOSER_MODERATION_MESSAGES;

describe("moderationQueueBadge", () => {
  it("maps every moderation status to a distinct accurate descriptor", () => {
    for (const [moderationStatus, label, variant] of [
      ["pending", "Waiting", "outline"],
      ["failed", "Failed", "destructive"],
      ["skipped", "Skipped", "secondary"],
      ["clean", "Ready", "outline"],
      ["flagged", "Blocked", "destructive"],
    ] as const) {
      expect(moderationQueueBadge({ moderationStatus })).toEqual({
        label,
        variant,
        state: moderationStatus,
      });
    }
  });

  it("treats file status flagged as blocked regardless of moderation status", () => {
    expect(
      moderationQueueBadge({ status: "flagged", moderationStatus: "pending" }),
    ).toMatchObject({
      label: "Blocked",
      state: "flagged",
    });
  });

  it("does not collapse failed and skipped into Waiting", () => {
    const labels = (
      ["pending", "failed", "skipped", "clean", "flagged"] as const
    ).map(
      (moderationStatus) => moderationQueueBadge({ moderationStatus }).label,
    );
    expect(new Set(labels).size).toBe(5);
  });
});

describe("resolveComposerModeration", () => {
  const resolveStatus = (
    moderationStatus: "pending" | "clean" | "flagged" | "failed" | "skipped",
    eligible = false,
    status: "pending" | "flagged" = "pending",
    statusQueryFailed = false,
  ) =>
    resolveComposerModeration({
      statusQueryFailed,
      status: { status, eligible, moderationStatus },
    });

  it("surfaces a status-query error as blocked, never as infinite pending", () => {
    expect(resolveComposerModeration({ statusQueryFailed: true })).toEqual({
      state: "blocked",
      message: COMPOSER_STATUS_CHECK_ERROR_MESSAGE,
    });
    expect(resolveStatus("pending", false, "pending", true)).toEqual({
      state: "blocked",
      message: COMPOSER_STATUS_CHECK_ERROR_MESSAGE,
    });
  });

  it("distinguishes failed moderation from unconfigured skipped files", () => {
    const failed = resolveStatus("failed");
    const skipped = resolveStatus("skipped");
    expect(failed).toEqual({ state: "blocked", message: msg.failed });
    expect(skipped).toEqual({ state: "blocked", message: msg.skipped });
    expect(failed).not.toEqual(skipped);
    if (failed.state === "blocked" && skipped.state === "blocked") {
      expect(failed.message).not.toBe(skipped.message);
    }
  });

  it("keeps pending files pending and ready files ready", () => {
    expect(resolveStatus("pending")).toEqual({ state: "pending" });
    expect(resolveStatus("clean", true)).toEqual({ state: "ready" });
    expect(resolveStatus("skipped", true)).toEqual({ state: "ready" });
  });

  it("blocks flagged or failed files even if a row claims eligibility", () => {
    expect(resolveStatus("clean", true, "flagged")).toEqual({
      state: "blocked",
      message: msg.flagged,
    });
    expect(resolveStatus("flagged", false)).toEqual({
      state: "blocked",
      message: msg.flagged,
    });
    expect(resolveStatus("failed", true)).toEqual({
      state: "blocked",
      message: msg.failed,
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
    ).toEqual({ state: "blocked", message: msg.unavailable });
  });

  it("blocks clean-but-ineligible files with a generic unavailable message", () => {
    expect(resolveStatus("clean", false)).toEqual({
      state: "blocked",
      message: msg.unavailable,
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
      canSendComposer({ ...base, hasText: true, readyAttachmentCount: 0 }),
    ).toBe(true);
  });
});

describe("shouldShowComposerStatusError", () => {
  const att = (fileId: string, error: string) => ({
    fileId,
    status: "blocked" as const,
    error,
  });

  it("shows the status-check alert only when the query error caused a block", () => {
    expect(
      shouldShowComposerStatusError({
        statusQueryFailed: false,
        attachments: [att("file-1", COMPOSER_STATUS_CHECK_ERROR_MESSAGE)],
      }),
    ).toBe(false);
    expect(
      shouldShowComposerStatusError({
        statusQueryFailed: true,
        attachments: [
          att("file-1", msg.flagged),
          att("file-2", msg.failed),
          att("file-3", msg.skipped),
        ],
      }),
    ).toBe(false);
    expect(
      shouldShowComposerStatusError({
        statusQueryFailed: true,
        attachments: [
          att("file-1", msg.flagged),
          att("file-2", COMPOSER_STATUS_CHECK_ERROR_MESSAGE),
        ],
      }),
    ).toBe(true);
  });
});
