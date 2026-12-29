import {
  Box,
  ExternalLink,
  File as FileIcon,
  FileText,
  Info,
} from "lucide-react";
import { initialsOf } from "@/components/admin/shared/format";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import {
  fileExtension,
  formatDayDivider,
  formatLegacyRole,
  formatMessageDateTime,
  formatMessageTime,
  legacyRoleBadgeVariant,
} from "./chat-utils";
import type { ChatMessageDto } from "./types";

type MessageFile = ChatMessageDto["files"][number];

function AttachmentIcon({ fileType }: { fileType: string | null }) {
  if (!fileType) return <FileIcon className="size-4" />;
  if (fileType.startsWith("model/") || fileType === "application/step") {
    return <Box className="size-4" />;
  }
  if (fileType === "application/pdf") {
    return <FileText className="size-4" />;
  }
  return <FileIcon className="size-4" />;
}

function MessageFiles({
  files,
  onMediaLoaded,
}: {
  files: Array<MessageFile>;
  onMediaLoaded?: () => void;
}) {
  if (files.length === 0) return null;
  const images = files.filter((file) => file.fileType?.startsWith("image/"));
  const videos = files.filter((file) => file.fileType?.startsWith("video/"));
  const generic = files.filter(
    (file) =>
      !file.fileType?.startsWith("image/") &&
      !file.fileType?.startsWith("video/"),
  );

  return (
    <div className="mt-2 grid gap-2">
      {images.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {images.map((file) => (
            <a
              key={file.fileId}
              href={file.fileUrl}
              target="_blank"
              rel="noreferrer"
              className="block max-w-full cursor-pointer overflow-hidden rounded-xl border border-border bg-muted/30 transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              <img
                src={file.fileUrl}
                alt={file.originalName ?? "Image attachment"}
                loading="lazy"
                onLoad={onMediaLoaded}
                className="max-h-64 max-w-full object-contain"
              />
            </a>
          ))}
        </div>
      ) : null}
      {videos.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {videos.map((file) => (
            // biome-ignore lint/a11y/useMediaCaption: User-uploaded clips have no caption track; the file name labels the video.
            <video
              key={file.fileId}
              controls
              preload="metadata"
              src={file.fileUrl}
              aria-label={file.originalName ?? "Video attachment"}
              onLoadedMetadata={onMediaLoaded}
              className="max-h-64 max-w-full rounded-xl border border-border bg-black"
            />
          ))}
        </div>
      ) : null}
      {generic.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {generic.map((file) => {
            const name = file.originalName ?? "File attachment";
            const extension = fileExtension(name).toUpperCase();
            return (
              <a
                key={file.fileId}
                href={file.fileUrl}
                target="_blank"
                rel="noreferrer"
                className="flex min-h-11 max-w-full cursor-pointer items-center gap-2.5 rounded-xl border border-border bg-card px-3 py-2.5 text-left transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:max-w-sm"
              >
                <span
                  aria-hidden="true"
                  className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"
                >
                  <AttachmentIcon fileType={file.fileType} />
                </span>
                <span className="grid min-w-0 flex-1">
                  <span className="truncate text-sm font-medium">{name}</span>
                  <span className="text-xs text-muted-foreground">
                    {extension || file.fileType || "File"}
                  </span>
                </span>
                <ExternalLink
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted-foreground"
                />
              </a>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function RemovedNotice() {
  return (
    <p className="border-l-2 border-destructive/40 pl-2.5 text-sm text-muted-foreground italic">
      This message was removed for violating content policies.
    </p>
  );
}

function isSameLocalDay(a: number, b: number): boolean {
  return new Date(a).toDateString() === new Date(b).toDateString();
}

function isFirstMessageInGroup(
  previous: ChatMessageDto | undefined,
  message: ChatMessageDto,
): boolean {
  if (previous?.senderKind !== "user") return true;
  if (previous.senderProfileId !== message.senderProfileId) return true;
  if (!isSameLocalDay(previous.createdAt, message.createdAt)) return true;
  return message.createdAt - previous.createdAt > 5 * 60_000;
}

export function ChatMessages({
  messages,
  currentProfileId,
  onMediaLoaded,
}: {
  messages: Array<ChatMessageDto>;
  currentProfileId: string | undefined;
  onMediaLoaded?: () => void;
}) {
  return (
    <div className="grid pb-4">
      {messages.map((message, index) => {
        const previous = index > 0 ? messages[index - 1] : undefined;
        const showDayDivider =
          !previous || !isSameLocalDay(previous.createdAt, message.createdAt);
        const isUserMessage = message.senderKind === "user";
        const isOwn =
          isUserMessage &&
          currentProfileId !== undefined &&
          message.senderProfileId === currentProfileId;
        const firstInGroup =
          isUserMessage && isFirstMessageInGroup(previous, message);
        const flagged = message.moderationStatus === "flagged";
        const hasContent = message.content.trim().length > 0;

        return (
          <div key={message._id}>
            {showDayDivider ? (
              <div className="flex items-center gap-3 px-4 pt-4 pb-2 sm:px-5">
                <span aria-hidden="true" className="h-px flex-1 bg-border" />
                <span className="rounded-full border border-border bg-card px-2.5 py-1 text-xs font-medium text-muted-foreground">
                  {formatDayDivider(message.createdAt)}
                </span>
                <span aria-hidden="true" className="h-px flex-1 bg-border" />
              </div>
            ) : null}

            {!isUserMessage ? (
              <div className="mx-auto flex w-full max-w-3xl items-start gap-2.5 px-4 py-1.5 sm:px-5">
                <div className="flex w-full items-start gap-2.5 rounded-xl border border-border bg-muted/40 px-3.5 py-2.5 text-sm">
                  <Info
                    aria-hidden="true"
                    className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-medium text-muted-foreground">
                      System · {formatMessageTime(message.createdAt)}
                    </p>
                    <div className="mt-0.5 text-muted-foreground">
                      {flagged ? (
                        <RemovedNotice />
                      ) : hasContent ? (
                        <p className="text-sm leading-relaxed wrap-break-word whitespace-pre-wrap">
                          {message.content}
                        </p>
                      ) : null}
                      <MessageFiles
                        files={message.files}
                        onMediaLoaded={onMediaLoaded}
                      />
                    </div>
                  </div>
                </div>
              </div>
            ) : (
              <div
                className={cn(
                  "group flex items-start gap-3 px-4 transition-colors hover:bg-muted/30 sm:px-5",
                  firstInGroup ? "pt-3" : "pt-0.5",
                )}
              >
                <div className="w-8 shrink-0 pt-0.5">
                  {firstInGroup ? (
                    <Avatar>
                      {message.senderProfilePicUrl ? (
                        <AvatarImage src={message.senderProfilePicUrl} alt="" />
                      ) : null}
                      <AvatarFallback>
                        {initialsOf(message.sender)}
                      </AvatarFallback>
                    </Avatar>
                  ) : null}
                </div>
                <div className="min-w-0 flex-1 pb-0.5">
                  <span className="sr-only">
                    {message.sender}, {formatMessageDateTime(message.createdAt)}
                    :
                  </span>
                  {firstInGroup ? (
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="text-sm font-semibold text-foreground">
                        {message.sender}
                      </span>
                      {isOwn ? (
                        <span className="text-xs text-muted-foreground">
                          you
                        </span>
                      ) : null}
                      {message.senderRole ? (
                        <Badge
                          variant={legacyRoleBadgeVariant(message.senderRole)}
                        >
                          {formatLegacyRole(message.senderRole)}
                        </Badge>
                      ) : null}
                      <time
                        dateTime={new Date(message.createdAt).toISOString()}
                        title={formatMessageDateTime(message.createdAt)}
                        className="text-xs text-muted-foreground tabular-nums"
                      >
                        {formatMessageTime(message.createdAt)}
                      </time>
                    </div>
                  ) : null}
                  <div className="mt-0.5 max-w-3xl">
                    {flagged ? (
                      <RemovedNotice />
                    ) : hasContent ? (
                      <p className="text-sm leading-relaxed wrap-break-word whitespace-pre-wrap">
                        {message.content}
                      </p>
                    ) : null}
                    <MessageFiles
                      files={message.files}
                      onMediaLoaded={onMediaLoaded}
                    />
                  </div>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
