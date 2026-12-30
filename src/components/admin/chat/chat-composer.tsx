import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { MAX_FILE_SIZE_BYTES } from "@convex/constants";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useAction, useMutation } from "convex/react";
import {
  File as FileIcon,
  Image as ImageIcon,
  Loader2,
  Paperclip,
  Send,
  X,
} from "lucide-react";
import { type SubmitEvent, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import {
  COMPOSER_STATUS_CHECK_ERROR_MESSAGE,
  canSendComposer,
  resolveComposerModeration,
  shouldShowComposerStatusError,
} from "@/components/admin/shared/moderation-ui";
import { Button } from "@/components/ui/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import { cn } from "@/lib/utils";
import { formatFileSize, resolveUploadType } from "./chat-utils";

const MAX_ATTACHMENTS = 10;
const MAX_FILE_SIZE_MB = MAX_FILE_SIZE_BYTES / (1024 * 1024);
const MAX_MESSAGE_LENGTH = 4000;
const MESSAGE_COUNTER_THRESHOLD = 3500;

type PendingStatus = "uploading" | "moderating" | "ready" | "blocked" | "error";

type PendingAttachment = {
  localId: string;
  fileName: string;
  fileType: string;
  fileSize: number;
  previewUrl: string | null;
  status: PendingStatus;
  progress: number;
  fileId?: Id<"fileRecords">;
  error?: string;
};

const FAILED_STATUSES = new Set<PendingStatus>(["blocked", "error"]);
const WORKING_STATUSES = new Set<PendingStatus>(["uploading", "moderating"]);
const STATUS_TEXT: Record<PendingStatus, string> = {
  uploading: "Uploading",
  moderating: "Checking moderation…",
  ready: "Ready",
  blocked: "Can’t attach this file.",
  error: "Can’t attach this file.",
};

function randomId(prefix: string): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function uploadToStorage(
  file: File,
  uploadUrl: string,
  contentType: string,
  onProgress: (percent: number) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable) {
        onProgress(
          Math.min(100, Math.round((event.loaded / event.total) * 100)),
        );
      }
    });
    xhr.addEventListener("load", () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const parsed: unknown = JSON.parse(xhr.responseText);
          if (
            typeof parsed === "object" &&
            parsed !== null &&
            "storageId" in parsed &&
            typeof parsed.storageId === "string"
          ) {
            resolve(parsed.storageId);
          } else {
            reject(new Error("Upload response missing storageId"));
          }
        } catch {
          reject(new Error("Invalid upload response from server"));
        }
      } else {
        reject(
          new Error(
            `Upload failed (${xhr.status}${xhr.statusText ? ` ${xhr.statusText}` : ""})`,
          ),
        );
      }
    });
    xhr.addEventListener("error", () =>
      reject(new Error("Network connection dropped during upload")),
    );
    xhr.addEventListener("abort", () =>
      reject(new Error("Upload was cancelled")),
    );
    xhr.open("POST", uploadUrl);
    xhr.setRequestHeader("Content-Type", contentType);
    xhr.send(file);
  });
}

function attachmentStatusText(attachment: PendingAttachment): string {
  if (attachment.status === "uploading") {
    return `Uploading ${attachment.progress}%`;
  }
  if (FAILED_STATUSES.has(attachment.status)) {
    return attachment.error ?? STATUS_TEXT[attachment.status];
  }
  return STATUS_TEXT[attachment.status];
}

function AttachmentChip({
  attachment,
  onRemove,
  disabled,
}: {
  attachment: PendingAttachment;
  onRemove: () => void;
  disabled: boolean;
}) {
  const failed = FAILED_STATUSES.has(attachment.status);
  const working = WORKING_STATUSES.has(attachment.status);
  const statusText = attachmentStatusText(attachment);
  return (
    <li
      className={cn(
        "flex min-w-0 items-center gap-2.5 rounded-xl border px-2.5 py-2",
        failed
          ? "border-destructive/30 bg-destructive/5"
          : "border-border bg-card",
      )}
    >
      <span
        aria-hidden="true"
        className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border bg-muted/50 text-muted-foreground"
      >
        {attachment.previewUrl ? (
          <img
            src={attachment.previewUrl}
            alt=""
            className="size-full object-cover"
          />
        ) : attachment.fileType.startsWith("image/") ? (
          <ImageIcon className="size-4" />
        ) : (
          <FileIcon className="size-4" />
        )}
      </span>
      <span className="grid min-w-0 flex-1 gap-0.5">
        <span className="truncate text-xs font-medium">
          {attachment.fileName}
        </span>
        <span
          className={cn(
            "flex items-center gap-1 truncate text-xs",
            failed ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {working ? (
            <Loader2
              aria-hidden="true"
              className="size-3 shrink-0 animate-spin"
            />
          ) : null}
          {statusText}
          {!failed && !working ? (
            <span className="text-muted-foreground/70">
              · {formatFileSize(attachment.fileSize)}
            </span>
          ) : null}
        </span>
      </span>
      <button
        type="button"
        aria-label={`Remove ${attachment.fileName}`}
        onClick={onRemove}
        disabled={disabled}
        className="flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50 sm:size-7"
      >
        <X aria-hidden="true" className="size-4" />
      </button>
    </li>
  );
}

function useAttachmentUploads() {
  const generateUploadUrl = useMutation(
    api.filesGateway.files.generateUploadUrl,
  );
  const trackUpload = useAction(api.filesGateway.files.trackUpload);

  const [pending, setPending] = useState<Array<PendingAttachment>>([]);
  const previewUrlsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const previewUrls = previewUrlsRef.current;
    return () => {
      for (const url of previewUrls) {
        URL.revokeObjectURL(url);
      }
      previewUrls.clear();
    };
  }, []);

  const releasePreview = (url: string | null) => {
    if (!url) return;
    if (previewUrlsRef.current.has(url)) {
      URL.revokeObjectURL(url);
      previewUrlsRef.current.delete(url);
    }
  };

  const fileIds = pending.flatMap((attachment) =>
    attachment.fileId ? [attachment.fileId] : [],
  );
  const statusQuery = useQuery(
    convexQuery(
      api.filesGateway.files.getFileStatuses,
      fileIds.length > 0 ? { fileIds } : "skip",
    ),
  );

  const statusByFileId = new Map(
    (statusQuery.data ?? []).map((row) => [row.fileId, row] as const),
  );
  const statusQueryLoaded =
    !statusQuery.isPending && statusQuery.data !== undefined;
  const attachments: Array<PendingAttachment> = pending.map((attachment) => {
    if (!attachment.fileId || attachment.status !== "moderating") {
      return attachment;
    }
    const status = statusByFileId.get(attachment.fileId);
    const hasResolvedModeration =
      status !== undefined && status.moderationStatus !== "pending";
    const outcome = resolveComposerModeration({
      statusQueryFailed: statusQuery.isError && !hasResolvedModeration,
      statusQueryLoaded,
      status,
    });
    if (outcome.state === "ready") {
      return { ...attachment, status: "ready" };
    }
    if (outcome.state === "pending") {
      return attachment;
    }
    return {
      ...attachment,
      status: "blocked",
      error: outcome.message,
    };
  });

  const uploadFile = async (file: File) => {
    const id = randomId("att");
    const fileType = resolveUploadType(file);
    const previewUrl = fileType.startsWith("image/")
      ? URL.createObjectURL(file)
      : null;
    if (previewUrl) previewUrlsRef.current.add(previewUrl);
    setPending((prev) => [
      ...prev,
      {
        localId: id,
        fileName: file.name,
        fileType,
        fileSize: file.size,
        previewUrl,
        status: "uploading",
        progress: 0,
      },
    ]);

    const patch = (updates: Partial<PendingAttachment>) => {
      setPending((prev) =>
        prev.map((attachment) =>
          attachment.localId === id
            ? { ...attachment, ...updates }
            : attachment,
        ),
      );
    };

    if (file.size > MAX_FILE_SIZE_BYTES) {
      patch({
        status: "error",
        error: `File exceeds the ${MAX_FILE_SIZE_MB} MB limit.`,
      });
      toast.error(`${file.name} exceeds the ${MAX_FILE_SIZE_MB} MB limit.`);
      return;
    }

    try {
      const uploadUrl = await generateUploadUrl({});
      const storageId = await uploadToStorage(
        file,
        uploadUrl,
        fileType,
        (progress) => patch({ progress }),
      );
      const tracked = await trackUpload({
        originalName: file.name,
        upload: storageId as Id<"_storage">,
        type: fileType,
        size: file.size,
      });
      patch({
        fileId: tracked.fileId,
        status: "moderating",
        progress: 100,
      });
    } catch (error) {
      const message = cleanErrorMessage(error);
      patch({ status: "error", error: message });
      toast.error(`${file.name}: ${message}`);
    }
  };

  const handleFiles = (files: FileList | Array<File> | null) => {
    if (!files) return;
    const incoming = Array.from(files);
    if (incoming.length === 0) return;
    const remaining = MAX_ATTACHMENTS - pending.length;
    if (remaining <= 0) {
      toast.error(`You can attach up to ${MAX_ATTACHMENTS} files per message.`);
      return;
    }
    const accepted = incoming.slice(0, remaining);
    if (incoming.length > remaining) {
      toast.error(
        `Only ${remaining} more attachment${remaining === 1 ? "" : "s"} can be added (max ${MAX_ATTACHMENTS}).`,
      );
    }
    for (const file of accepted) {
      void uploadFile(file);
    }
  };

  const removeAttachment = (attachment: PendingAttachment) => {
    releasePreview(attachment.previewUrl);
    setPending((prev) =>
      prev.filter((item) => item.localId !== attachment.localId),
    );
  };

  return {
    pending,
    setPending,
    attachments,
    statusQueryFailed: statusQuery.isError,
    uploadingOrModerating: attachments.some(
      (attachment) =>
        attachment.status === "uploading" || attachment.status === "moderating",
    ),
    readyAttachmentFileIds: attachments.flatMap((attachment) =>
      attachment.status === "ready" && attachment.fileId !== undefined
        ? [attachment.fileId]
        : [],
    ),
    releasePreview,
    handleFiles,
    removeAttachment,
  };
}

export function ChatComposer({
  conversationId,
  threadId,
  onSent,
}: {
  conversationId: Id<"commsConversations">;
  threadId: Id<"commsThreads">;
  onSent?: () => void;
}) {
  const sendMessage = useMutation(api.comms.chat.sendMessage);
  const {
    pending,
    setPending,
    attachments,
    statusQueryFailed,
    uploadingOrModerating,
    readyAttachmentFileIds,
    releasePreview,
    handleFiles,
    removeAttachment,
  } = useAttachmentUploads();

  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const lastAttemptRef = useRef<{ key: string; requestId: string } | null>(
    null,
  );

  const canSend = canSendComposer({
    sending,
    uploadingOrModerating,
    hasText: text.trim().length > 0,
    readyAttachmentCount: readyAttachmentFileIds.length,
  });

  const handleSend = async () => {
    if (!canSend) return;
    const content = text.trim();
    const attachmentFileIds = readyAttachmentFileIds;
    const attemptKey = `${content}|${attachmentFileIds.join(",")}`;
    if (lastAttemptRef.current?.key !== attemptKey) {
      lastAttemptRef.current = { key: attemptKey, requestId: randomId("msg") };
    }
    const clientRequestId = lastAttemptRef.current.requestId;

    const snapshotText = text;
    const snapshotPending = pending;

    setSending(true);
    setText("");
    setPending([]);
    try {
      await sendMessage({
        conversationId,
        threadId,
        content,
        ...(attachmentFileIds.length > 0 ? { attachmentFileIds } : {}),
        clientRequestId,
      });
      for (const attachment of snapshotPending) {
        releasePreview(attachment.previewUrl);
      }
      lastAttemptRef.current = null;
      onSent?.();
    } catch (error) {
      setText(snapshotText);
      setPending(snapshotPending);
      toast.error(cleanErrorMessage(error));
    } finally {
      setSending(false);
    }
  };

  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void handleSend();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter" || event.shiftKey) return;
    if (event.nativeEvent.isComposing) return;
    event.preventDefault();
    void handleSend();
  };

  const handledDrop = (event: React.DragEvent<HTMLFormElement>) => {
    event.preventDefault();
    setIsDragging(false);
    if (sending) return;
    handleFiles(event.dataTransfer.files);
  };

  const hintId = "chat-composer-hint";

  return (
    <form
      onSubmit={handleSubmit}
      onDragOver={(event) => {
        event.preventDefault();
        if (!sending) setIsDragging(true);
      }}
      onDragLeave={(event) => {
        if (
          event.relatedTarget instanceof Node &&
          event.currentTarget.contains(event.relatedTarget)
        ) {
          return;
        }
        setIsDragging(false);
      }}
      onDrop={handledDrop}
      className="grid gap-2 border-t border-border bg-card px-3 py-2.5 sm:px-4 sm:py-3"
    >
      {attachments.length > 0 ? (
        <ul
          aria-label="Pending attachments"
          className="grid max-h-40 gap-2 overflow-y-auto sm:grid-cols-2"
        >
          {attachments.map((attachment) => (
            <AttachmentChip
              key={attachment.localId}
              attachment={attachment}
              disabled={sending}
              onRemove={() => removeAttachment(attachment)}
            />
          ))}
        </ul>
      ) : null}
      <div className="flex items-center gap-2">
        <div
          className={cn(
            "min-w-0 flex-1 rounded-4xl transition-shadow",
            isDragging && "ring-2 ring-ring ring-offset-2 ring-offset-card",
          )}
        >
          <label htmlFor="chat-message-input" className="sr-only">
            Message
          </label>
          <InputGroup>
            <InputGroupAddon>
              <InputGroupButton
                size="icon-sm"
                aria-label="Attach files"
                title="Attach files"
                disabled={sending}
                onClick={() => fileInputRef.current?.click()}
              >
                <Paperclip aria-hidden="true" />
              </InputGroupButton>
            </InputGroupAddon>
            <InputGroupInput
              id="chat-message-input"
              value={text}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={
                isDragging ? "Drop files to attach…" : "Write a message…"
              }
              maxLength={MAX_MESSAGE_LENGTH}
              disabled={sending}
              aria-describedby={hintId}
            />
            {text.length > MESSAGE_COUNTER_THRESHOLD ? (
              <InputGroupAddon align="inline-end">
                <span className="text-xs tabular-nums">
                  {text.length}/{MAX_MESSAGE_LENGTH}
                </span>
              </InputGroupAddon>
            ) : null}
          </InputGroup>
        </div>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="sr-only"
          tabIndex={-1}
          aria-hidden="true"
          onChange={(event) => {
            handleFiles(event.target.files);
            event.target.value = "";
          }}
        />
        <Button
          type="submit"
          size="icon"
          aria-label="Send message"
          title="Send message"
          disabled={!canSend}
        >
          {sending ? (
            <Loader2 aria-hidden="true" className="animate-spin" />
          ) : (
            <Send aria-hidden="true" />
          )}
        </Button>
      </div>
      <p id={hintId} className="sr-only">
        Attach files, or press Enter to send.
      </p>
      {uploadingOrModerating ? (
        <p className="text-xs text-muted-foreground" role="status">
          Waiting for attachments to finish before sending…
        </p>
      ) : shouldShowComposerStatusError({
          statusQueryFailed,
          attachments,
        }) ? (
        <p className="text-xs text-destructive" role="alert">
          {COMPOSER_STATUS_CHECK_ERROR_MESSAGE}
        </p>
      ) : null}
    </form>
  );
}
