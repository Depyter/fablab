import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import {
  File as FileIcon,
  Image as ImageIcon,
  Loader2,
  Paperclip,
  Send,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { formatFileSize, resolveUploadType } from "./chat-utils";
import { chatErrorMessage } from "./errors";

const MAX_ATTACHMENTS = 10;
const MAX_FILE_SIZE_BYTES = 100 * 1024 * 1024;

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

function localId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `att-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function requestId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return `msg-${crypto.randomUUID()}`;
  }
  return `msg-${Date.now()}-${Math.random().toString(36).slice(2)}`;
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
          const parsed = JSON.parse(xhr.responseText) as unknown;
          if (
            typeof parsed === "object" &&
            parsed !== null &&
            "storageId" in parsed &&
            typeof (parsed as { storageId: unknown }).storageId === "string"
          ) {
            resolve((parsed as { storageId: string }).storageId);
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

function AttachmentChip({
  attachment,
  onRemove,
  disabled,
}: {
  attachment: PendingAttachment;
  onRemove: () => void;
  disabled: boolean;
}) {
  const failed =
    attachment.status === "blocked" || attachment.status === "error";
  const working =
    attachment.status === "uploading" || attachment.status === "moderating";
  const statusText = failed
    ? (attachment.error ?? "Can’t attach this file.")
    : attachment.status === "uploading"
      ? `Uploading ${attachment.progress}%`
      : attachment.status === "moderating"
        ? "Checking moderation…"
        : "Ready";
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
  const generateUploadUrl = useMutation(
    api.filesGateway.files.generateUploadUrl,
  );
  const trackUpload = useMutation(api.filesGateway.files.trackUpload);

  const [text, setText] = useState("");
  const [pending, setPending] = useState<Array<PendingAttachment>>([]);
  const [sending, setSending] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const previewUrlsRef = useRef<Set<string>>(new Set());
  const lastAttemptRef = useRef<{ key: string; requestId: string } | null>(
    null,
  );

  const fileIds = useMemo(
    () =>
      pending.flatMap((attachment) =>
        attachment.fileId ? [attachment.fileId] : [],
      ),
    [pending],
  );

  const statusesQuery = useQuery({
    ...convexQuery(api.filesGateway.files.getFileStatuses, { fileIds }),
    enabled: fileIds.length > 0,
  });

  const releasePreview = useCallback((url: string | null) => {
    if (!url) return;
    if (previewUrlsRef.current.has(url)) {
      URL.revokeObjectURL(url);
      previewUrlsRef.current.delete(url);
    }
  }, []);

  useEffect(() => {
    const previewUrls = previewUrlsRef.current;
    return () => {
      for (const url of previewUrls) {
        URL.revokeObjectURL(url);
      }
      previewUrls.clear();
    };
  }, []);

  useEffect(() => {
    const statuses = statusesQuery.data;
    if (!statuses || statuses.length === 0) return;
    const byId = new Map(statuses.map((status) => [status.fileId, status]));
    setPending((prev) => {
      let changed = false;
      const next = prev.map((attachment) => {
        if (!attachment.fileId || attachment.status !== "moderating") {
          return attachment;
        }
        const status = byId.get(attachment.fileId);
        if (!status) return attachment;
        if (status.eligible && status.moderationStatus !== "flagged") {
          changed = true;
          return { ...attachment, status: "ready" as const };
        }
        if (status.moderationStatus === "pending") return attachment;
        changed = true;
        return {
          ...attachment,
          status: "blocked" as const,
          error:
            status.moderationStatus === "flagged"
              ? "Removed by content moderation."
              : "Attachments aren’t available because moderation isn’t configured on this deployment.",
        };
      });
      return changed ? next : prev;
    });
  }, [statusesQuery.data]);

  const uploadFile = useCallback(
    async (file: File) => {
      const id = localId();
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
          error: "File exceeds the 100 MB limit.",
        });
        toast.error(`${file.name} exceeds the 100 MB limit.`);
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
        const message = chatErrorMessage(error);
        patch({ status: "error", error: message });
        toast.error(`${file.name}: ${message}`);
      }
    },
    [generateUploadUrl, trackUpload],
  );

  const handleFiles = useCallback(
    (files: FileList | Array<File> | null) => {
      if (!files) return;
      const incoming = Array.from(files);
      if (incoming.length === 0) return;
      const remaining = MAX_ATTACHMENTS - pending.length;
      if (remaining <= 0) {
        toast.error(
          `You can attach up to ${MAX_ATTACHMENTS} files per message.`,
        );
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
    },
    [pending.length, uploadFile],
  );

  const removeAttachment = (attachment: PendingAttachment) => {
    releasePreview(attachment.previewUrl);
    setPending((prev) =>
      prev.filter((item) => item.localId !== attachment.localId),
    );
  };

  const uploadingOrModerating = pending.some(
    (attachment) =>
      attachment.status === "uploading" || attachment.status === "moderating",
  );
  const readyAttachments = pending.filter(
    (attachment) =>
      attachment.status === "ready" && attachment.fileId !== undefined,
  );
  const canSend =
    !sending &&
    !uploadingOrModerating &&
    (text.trim().length > 0 || readyAttachments.length > 0);

  const handleSend = async () => {
    if (!canSend) return;
    const content = text.trim();
    const attachmentFileIds = readyAttachments.map(
      (attachment) => attachment.fileId,
    ) as Array<Id<"fileRecords">>;
    const attemptKey = `${content}|${attachmentFileIds.join(",")}`;
    if (lastAttemptRef.current?.key !== attemptKey) {
      lastAttemptRef.current = { key: attemptKey, requestId: requestId() };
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
      toast.error(chatErrorMessage(error));
    } finally {
      setSending(false);
    }
  };

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    void handleSend();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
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
        if (event.currentTarget.contains(event.relatedTarget as Node)) return;
        setIsDragging(false);
      }}
      onDrop={handledDrop}
      className="grid gap-2 border-t border-border bg-card px-3 py-2.5 sm:px-4 sm:py-3"
    >
      {pending.length > 0 ? (
        <ul
          aria-label="Pending attachments"
          className="grid max-h-40 gap-2 overflow-y-auto sm:grid-cols-2"
        >
          {pending.map((attachment) => (
            <AttachmentChip
              key={attachment.localId}
              attachment={attachment}
              disabled={sending}
              onRemove={() => removeAttachment(attachment)}
            />
          ))}
        </ul>
      ) : null}
      <div className="flex items-end gap-2">
        <div
          className={cn(
            "relative min-w-0 flex-1 rounded-xl transition-shadow",
            isDragging && "ring-2 ring-ring ring-offset-2 ring-offset-card",
          )}
        >
          <label htmlFor="chat-message-input" className="sr-only">
            Message
          </label>
          <Textarea
            id="chat-message-input"
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={
              isDragging ? "Drop files to attach…" : "Write a message…"
            }
            maxLength={4000}
            rows={2}
            disabled={sending}
            aria-describedby={hintId}
          />
          {text.length > 3500 ? (
            <span className="pointer-events-none absolute right-3 bottom-2 text-xs text-muted-foreground tabular-nums">
              {text.length}/4000
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="*/*"
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(event) => {
              handleFiles(event.target.files);
              event.target.value = "";
            }}
          />
          <button
            type="button"
            aria-label="Attach files"
            title="Attach files"
            onClick={() => fileInputRef.current?.click()}
            disabled={sending}
            className="flex size-11 cursor-pointer items-center justify-center rounded-full border border-input bg-card text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50 sm:size-9"
          >
            <Paperclip aria-hidden="true" className="size-4" />
          </button>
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
      </div>
      <p id={hintId} className="sr-only">
        Attach files, or press Enter to send; Shift+Enter adds a new line.
      </p>
      {uploadingOrModerating ? (
        <p className="text-xs text-muted-foreground" role="status">
          Waiting for attachments to finish before sending…
        </p>
      ) : null}
    </form>
  );
}
