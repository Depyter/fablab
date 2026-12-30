import { ExternalLink, Info } from "lucide-react";
import {
  AttachmentIcon,
  isImageMime,
  isVideoMime,
} from "@/components/admin/shared/attachments";
import {
  formatDateTime,
  isSameLocalDay,
} from "@/components/admin/shared/format";
import { UserAvatar } from "@/components/admin/shared/user-avatar";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import {
  fileExtension,
  formatDayDivider,
  formatLegacyRole,
  formatMessageTime,
  legacyRoleBadgeVariant,
} from "./chat-utils";
import type { ChatMessageDto } from "./types";

type MessageFile = ChatMessageDto["files"][number];

const EXT = { target: "_blank", rel: "noreferrer" } as const;
const IMG_LINK =
  "block max-w-full cursor-pointer overflow-hidden rounded-xl border border-border bg-muted/30 transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";
const GEN_LINK =
  "flex min-h-11 max-w-full cursor-pointer items-center gap-2.5 rounded-xl border border-border bg-card px-3 py-2.5 text-left transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:max-w-sm";
const IMG_PROPS = {
  loading: "lazy",
  className: "max-h-64 max-w-full object-contain",
} as const;
const VIDEO_PROPS = {
  controls: true,
  preload: "metadata",
  className: "max-h-64 max-w-full rounded-xl border border-border bg-black",
} as const;
const ICON_WRAP =
  "flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground";
const DAY_LABEL =
  "rounded-full border border-border bg-card px-2.5 py-1 text-xs font-medium text-muted-foreground";
const USER_ROW =
  "group flex items-start gap-3 px-4 transition-colors hover:bg-muted/30 sm:px-5";
const MSG_TEXT = "text-sm leading-relaxed wrap-break-word whitespace-pre-wrap";

function MessageFiles({
  files,
  onLoad,
}: {
  files: Array<MessageFile>;
  onLoad?: () => void;
}) {
  if (files.length === 0) return null;
  const images = files.filter((f) => isImageMime(f.fileType));
  const videos = files.filter((f) => isVideoMime(f.fileType));
  const generic = files.filter(
    (f) => !isImageMime(f.fileType) && !isVideoMime(f.fileType),
  );

  return (
    <div className="mt-2 grid gap-2">
      {images.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {images.map((f) => {
            const label = f.originalName ?? "Image attachment";
            return (
              <a key={f.fileId} href={f.fileUrl} {...EXT} className={IMG_LINK}>
                <img
                  src={f.fileUrl}
                  alt={label}
                  onLoad={onLoad}
                  {...IMG_PROPS}
                />
              </a>
            );
          })}
        </div>
      ) : null}
      {videos.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {videos.map((f) => (
            <video
              key={f.fileId}
              {...VIDEO_PROPS}
              src={f.fileUrl}
              aria-label={f.originalName ?? "Video attachment"}
              onLoadedMetadata={onLoad}
            />
          ))}
        </div>
      ) : null}
      {generic.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {generic.map((f) => {
            const name = f.originalName ?? "File attachment";
            const ext = fileExtension(name).toUpperCase();
            return (
              <a key={f.fileId} href={f.fileUrl} {...EXT} className={GEN_LINK}>
                <span aria-hidden className={ICON_WRAP}>
                  <AttachmentIcon mimeType={f.fileType} />
                </span>
                <span className="grid min-w-0 flex-1">
                  <span className="truncate text-sm font-medium">{name}</span>
                  <span className="text-xs text-muted-foreground">
                    {ext || f.fileType || "File"}
                  </span>
                </span>
                <ExternalLink className="size-4 shrink-0 text-muted-foreground" />
              </a>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function MessageContent({
  message,
  onMediaLoaded,
  className,
}: {
  message: ChatMessageDto;
  onMediaLoaded: (() => void) | undefined;
  className: string;
}) {
  const flagged = message.moderationStatus === "flagged";
  return (
    <div className={className}>
      {flagged ? (
        <p className="border-l-2 border-destructive/40 pl-2.5 text-sm text-muted-foreground italic">
          This message was removed for violating content policies.
        </p>
      ) : message.content.trim().length > 0 ? (
        <p className={MSG_TEXT}>{message.content}</p>
      ) : null}
      <MessageFiles files={message.files} onLoad={onMediaLoaded} />
    </div>
  );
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
      {messages.map((m, index) => {
        const previous = index > 0 ? messages[index - 1] : undefined;
        const showDayDivider =
          !previous || !isSameLocalDay(previous.createdAt, m.createdAt);
        const isUserMessage = m.senderKind === "user";
        const isOwn =
          isUserMessage &&
          currentProfileId !== undefined &&
          m.senderProfileId === currentProfileId;
        const firstInGroup =
          isUserMessage && isFirstMessageInGroup(previous, m);

        return (
          <div key={m._id}>
            {showDayDivider ? (
              <div className="flex items-center gap-3 px-4 pt-4 pb-2 sm:px-5">
                <span aria-hidden className="h-px flex-1 bg-border" />
                <span className={DAY_LABEL}>
                  {formatDayDivider(m.createdAt)}
                </span>
                <span aria-hidden className="h-px flex-1 bg-border" />
              </div>
            ) : null}

            {isUserMessage ? (
              <div className={cn(USER_ROW, firstInGroup ? "pt-3" : "pt-0.5")}>
                <div className="w-8 shrink-0 pt-0.5">
                  {firstInGroup ? (
                    <UserAvatar name={m.sender} src={m.senderProfilePicUrl} />
                  ) : null}
                </div>
                <div className="min-w-0 flex-1 pb-0.5">
                  <span className="sr-only">
                    {m.sender}, {formatDateTime(m.createdAt)}:
                  </span>
                  {firstInGroup ? (
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="text-sm font-semibold text-foreground">
                        {m.sender}
                      </span>
                      {isOwn ? (
                        <span className="text-xs text-muted-foreground">
                          you
                        </span>
                      ) : null}
                      {m.senderRole ? (
                        <Badge variant={legacyRoleBadgeVariant(m.senderRole)}>
                          {formatLegacyRole(m.senderRole)}
                        </Badge>
                      ) : null}
                      <time
                        dateTime={new Date(m.createdAt).toISOString()}
                        title={formatDateTime(m.createdAt)}
                        className="text-xs text-muted-foreground tabular-nums"
                      >
                        {formatMessageTime(m.createdAt)}
                      </time>
                    </div>
                  ) : null}
                  <MessageContent
                    message={m}
                    onMediaLoaded={onMediaLoaded}
                    className="mt-0.5 max-w-3xl"
                  />
                </div>
              </div>
            ) : (
              <div className="mx-auto flex w-full max-w-3xl items-start gap-2.5 px-4 py-1.5 sm:px-5">
                <div className="flex w-full items-start gap-2.5 rounded-xl border border-border bg-muted/40 px-3.5 py-2.5 text-sm">
                  <Info className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-medium text-muted-foreground">
                      System · {formatMessageTime(m.createdAt)}
                    </p>
                    <MessageContent
                      message={m}
                      onMediaLoaded={onMediaLoaded}
                      className="mt-0.5 text-muted-foreground"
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
