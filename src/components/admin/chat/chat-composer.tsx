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
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import {
  COMPOSER_STATUS_CHECK_ERROR_MESSAGE,
  canSendComposer,
  resolveComposerModeration,
  shouldShowComposerStatusError,
} from "@/components/admin/shared/moderation-ui";
import { useAdminAction } from "@/components/admin/shared/use-admin-action";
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
const UNATTACHABLE = "Can’t attach this file.";
const ATTACH_ICON_WRAP =
  "flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border bg-muted/50 text-muted-foreground";
const PREVIEW_IMG = { className: "size-full object-cover" } as const;
const REMOVE_ATTACH_BTN =
  "flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50 sm:size-7";
const STATUS_ROW = "flex items-center gap-1 truncate text-xs";
const ATTACHMENT_BASE =
  "flex min-w-0 items-center gap-2.5 rounded-xl border px-2.5 py-2";
const attachmentClass = (failed: boolean) =>
  cn(
    ATTACHMENT_BASE,
    failed ? "border-destructive/30 bg-destructive/5" : "border-border bg-card",
  );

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
  blocked: UNATTACHABLE,
  error: UNATTACHABLE,
};

function randomId(prefix: string): string {
  const id =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}-${id}`;
}

function uploadToStorage(
  file: File,
  url: string,
  contentType: string,
  onProgress: (percent: number) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) {
        onProgress(Math.min(100, Math.round((e.loaded / e.total) * 100)));
      }
    };
    xhr.onerror = () =>
      reject(new Error("Network connection dropped during upload"));
    xhr.onabort = () => reject(new Error("Upload was cancelled"));
    xhr.onload = () => {
      if (xhr.status < 200 || xhr.status >= 300) {
        const status = `${xhr.status}${xhr.statusText ? ` ${xhr.statusText}` : ""}`;
        reject(new Error(`Upload failed (${status})`));
        return;
      }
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
    };
    xhr.open("POST", url);
    xhr.setRequestHeader("Content-Type", contentType);
    xhr.send(file);
  });
}

function useAttachmentUploads() {
  const generateUploadUrl = useMutation(
    api.filesGateway.mutations.generateUploadUrl,
  );
  const trackUpload = useAction(api.filesGateway.actions.trackUpload);
  const [pending, setPending] = useState<Array<PendingAttachment>>([]);
  const previewUrlsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const urls = previewUrlsRef.current;
    return () => {
      for (const url of urls) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, []);

  const releasePreview = (url: string | null) => {
    if (url && previewUrlsRef.current.delete(url)) URL.revokeObjectURL(url);
  };

  const fileIds = pending.flatMap((a) => (a.fileId ? [a.fileId] : []));
  const statusQuery = useQuery(
    convexQuery(
      api.filesGateway.queries.getFileStatuses,
      fileIds.length > 0 ? { fileIds } : "skip",
    ),
  );
  const statusByFileId = new Map(
    (statusQuery.data ?? []).map((row) => [row.fileId, row] as const),
  );
  const statusLoaded = !statusQuery.isPending && statusQuery.data !== undefined;
  const attachments = pending.map((a): PendingAttachment => {
    if (!a.fileId || a.status !== "moderating") return a;
    const status = statusByFileId.get(a.fileId);
    const resolved =
      status !== undefined && status.moderationStatus !== "pending";
    const outcome = resolveComposerModeration({
      statusQueryFailed: statusQuery.isError && !resolved,
      statusQueryLoaded: statusLoaded,
      status,
    });
    if (outcome.state === "ready") return { ...a, status: "ready" };
    if (outcome.state === "pending") return a;
    return { ...a, status: "blocked", error: outcome.message };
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
    const patch = (updates: Partial<PendingAttachment>) =>
      setPending((prev) =>
        prev.map((item) =>
          item.localId === id ? { ...item, ...updates } : item,
        ),
      );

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
      patch({ fileId: tracked.fileId, status: "moderating", progress: 100 });
    } catch (error) {
      const message = cleanErrorMessage(error);
      patch({ status: "error", error: message });
      toast.error(`${file.name}: ${message}`);
    }
  };

  const handleFiles = (files: FileList | Array<File> | null) => {
    const incoming = files ? Array.from(files) : [];
    if (incoming.length === 0) return;
    const remaining = MAX_ATTACHMENTS - pending.length;
    if (remaining <= 0) {
      toast.error(`You can attach up to ${MAX_ATTACHMENTS} files per message.`);
      return;
    }
    if (incoming.length > remaining) {
      toast.error(
        `Only ${remaining} more attachment${remaining === 1 ? "" : "s"} can be added (max ${MAX_ATTACHMENTS}).`,
      );
    }
    for (const file of incoming.slice(0, remaining)) void uploadFile(file);
  };

  const removeAttachment = (a: PendingAttachment) => {
    releasePreview(a.previewUrl);
    setPending((prev) => prev.filter((p) => p.localId !== a.localId));
  };

  return {
    pending,
    setPending,
    attachments,
    statusQueryFailed: statusQuery.isError,
    uploadingOrModerating: attachments.some((a) =>
      WORKING_STATUSES.has(a.status),
    ),
    readyAttachmentFileIds: attachments.flatMap((a) =>
      a.status === "ready" && a.fileId !== undefined ? [a.fileId] : [],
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
  const sendMessage = useMutation(api.comms.mutations.sendMessage);
  const { pending: sending, run } = useAdminAction();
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
    setText("");
    setPending([]);
    const sent = await run(
      async () => {
        await sendMessage({
          conversationId,
          threadId,
          content,
          ...(attachmentFileIds.length > 0 ? { attachmentFileIds } : {}),
          clientRequestId,
        });
        return true;
      },
      {
        invalidate: false,
        onError: () => {
          setText(snapshotText);
          setPending(snapshotPending);
        },
      },
    );
    if (!sent) return;
    for (const attachment of snapshotPending) {
      releasePreview(attachment.previewUrl);
    }
    lastAttemptRef.current = null;
    onSent?.();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter" || event.shiftKey) return;
    if (event.nativeEvent.isComposing) return;
    event.preventDefault();
    void handleSend();
  };

  const hintId = "chat-composer-hint";

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        void handleSend();
      }}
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
      onDrop={(event) => {
        event.preventDefault();
        setIsDragging(false);
        if (!sending) handleFiles(event.dataTransfer.files);
      }}
      className="grid gap-2 border-t border-border bg-card px-3 py-2.5 sm:px-4 sm:py-3"
    >
      {attachments.length > 0 ? (
        <ul
          aria-label="Pending attachments"
          className="grid max-h-40 gap-2 overflow-y-auto sm:grid-cols-2"
        >
          {attachments.map((a) => {
            const failed = FAILED_STATUSES.has(a.status);
            const working = WORKING_STATUSES.has(a.status);
            const statusText =
              a.status === "uploading"
                ? `Uploading ${a.progress}%`
                : failed
                  ? (a.error ?? STATUS_TEXT[a.status])
                  : STATUS_TEXT[a.status];
            return (
              <li key={a.localId} className={attachmentClass(failed)}>
                <span aria-hidden className={ATTACH_ICON_WRAP}>
                  {a.previewUrl ? (
                    <img src={a.previewUrl} alt="" {...PREVIEW_IMG} />
                  ) : a.fileType.startsWith("image/") ? (
                    <ImageIcon className="size-4" />
                  ) : (
                    <FileIcon className="size-4" />
                  )}
                </span>
                <span className="grid min-w-0 flex-1 gap-0.5">
                  <span className="truncate text-xs font-medium">
                    {a.fileName}
                  </span>
                  <span
                    className={cn(
                      STATUS_ROW,
                      failed ? "text-destructive" : "text-muted-foreground",
                    )}
                  >
                    {working ? (
                      <Loader2 className="size-3 shrink-0 animate-spin" />
                    ) : null}
                    {statusText}
                    {!failed && !working ? (
                      <span className="text-muted-foreground/70">
                        · {formatFileSize(a.fileSize)}
                      </span>
                    ) : null}
                  </span>
                </span>
                <button
                  type="button"
                  aria-label={`Remove ${a.fileName}`}
                  onClick={() => removeAttachment(a)}
                  disabled={sending}
                  className={REMOVE_ATTACH_BTN}
                >
                  <X className="size-4" />
                </button>
              </li>
            );
          })}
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
                <Paperclip />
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
          aria-hidden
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
          {sending ? <Loader2 className="animate-spin" /> : <Send />}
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
