// Shared attachment gallery for booking files and payment proof uploads.
// Images/videos render inline previews (through gateway-resolved URLs);
// other files render as openable file rows. Missing URLs stay visible as
// unavailable placeholders.
import {
  Box,
  ExternalLink,
  File as FileIcon,
  FileText,
  Image as ImageIcon,
  Video,
} from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export type AttachmentFileView = {
  fileId: string;
  url?: string | null;
  originalName: string;
  mimeType?: string | null;
};

type ResolvedAttachment = AttachmentFileView & { url: string };

export function isImageMime(mimeType?: string | null): boolean {
  return mimeType?.startsWith("image/") ?? false;
}

export function isVideoMime(mimeType?: string | null): boolean {
  return mimeType?.startsWith("video/") ?? false;
}

export function AttachmentIcon({ mimeType }: { mimeType?: string | null }) {
  if (!mimeType) return <FileIcon className="size-4" />;
  if (mimeType.startsWith("model/") || mimeType === "application/step") {
    return <Box className="size-4" />;
  }
  if (mimeType === "application/pdf") return <FileText className="size-4" />;
  return <FileIcon className="size-4" />;
}

function AttachmentCaption({
  file,
  icon,
}: {
  file: ResolvedAttachment;
  icon: ReactNode;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2 border-t border-border px-3 py-2">
      <span aria-hidden="true" className="shrink-0 text-muted-foreground">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium break-all">
          {file.originalName}
        </span>
        <span className="block text-xs text-muted-foreground">
          {file.mimeType ?? "File"}
        </span>
      </span>
      <ExternalLink
        aria-hidden="true"
        className="size-4 shrink-0 text-muted-foreground"
      />
    </span>
  );
}

function PreviewCard({
  file,
  kind,
  compact,
}: {
  file: ResolvedAttachment;
  kind: "image" | "video";
  compact: boolean;
}) {
  const commonClass =
    "group grid min-w-0 overflow-hidden rounded-xl border border-border bg-card transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";
  const media =
    kind === "image" ? (
      <img
        src={file.url}
        alt={file.originalName}
        loading="lazy"
        className={cn(
          "w-full object-contain",
          compact ? "max-h-36" : "max-h-64",
        )}
      />
    ) : (
      // biome-ignore lint/a11y/useMediaCaption: User uploads don't ship caption tracks; the file name labels the video.
      <video
        controls
        preload="metadata"
        src={file.url}
        aria-label={file.originalName}
        className={cn("w-full bg-black", compact ? "max-h-36" : "max-h-64")}
      />
    );

  return (
    <a href={file.url} target="_blank" rel="noreferrer" className={commonClass}>
      <span className="flex min-h-20 items-center justify-center overflow-hidden bg-muted/30">
        {media}
      </span>
      <AttachmentCaption
        file={file}
        icon={
          kind === "image" ? (
            <ImageIcon className="size-4" />
          ) : (
            <Video className="size-4" />
          )
        }
      />
    </a>
  );
}

function FileRowContent({
  file,
  available,
}: {
  file: AttachmentFileView;
  available: boolean;
}) {
  return (
    <>
      <span
        aria-hidden="true"
        className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"
      >
        <AttachmentIcon mimeType={file.mimeType} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium break-all">
          {file.originalName}
        </span>
        <span
          className={cn("block text-xs", available && "text-muted-foreground")}
        >
          {file.mimeType ?? "File"}
          {available ? null : " · unavailable"}
        </span>
      </span>
      {available ? (
        <ExternalLink
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground"
        />
      ) : null}
    </>
  );
}

const FILE_ROW_LINK_CLASS =
  "flex min-h-11 min-w-0 items-center gap-3 rounded-xl border border-border bg-card px-3 py-2.5 transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";

const FILE_ROW_UNAVAILABLE_CLASS =
  "flex min-w-0 items-center gap-3 rounded-xl border border-dashed border-border bg-muted/20 px-3 py-2.5 text-muted-foreground";

export function FileAttachmentGallery({
  files,
  compact = false,
}: {
  files: ReadonlyArray<AttachmentFileView>;
  compact?: boolean;
}) {
  if (files.length === 0) return null;
  const withUrl = files.filter(
    (file): file is ResolvedAttachment =>
      typeof file.url === "string" && file.url.length > 0,
  );
  const images = withUrl.filter((file) => isImageMime(file.mimeType));
  const videos = withUrl.filter((file) => isVideoMime(file.mimeType));
  const otherFiles = files.filter(
    (file) =>
      !(
        typeof file.url === "string" &&
        file.url.length > 0 &&
        (isImageMime(file.mimeType) || isVideoMime(file.mimeType))
      ),
  );
  const previewGridClass = (count: number) =>
    cn("grid gap-2", count > 1 && "sm:grid-cols-2", !compact && "gap-3");

  return (
    <div className="grid gap-3">
      {images.length > 0 ? (
        <ul className={previewGridClass(images.length)}>
          {images.map((file) => (
            <li key={file.fileId} className="min-w-0">
              <PreviewCard file={file} kind="image" compact={compact} />
            </li>
          ))}
        </ul>
      ) : null}
      {videos.length > 0 ? (
        <ul className={previewGridClass(videos.length)}>
          {videos.map((file) => (
            <li key={file.fileId} className="min-w-0">
              <PreviewCard file={file} kind="video" compact={compact} />
            </li>
          ))}
        </ul>
      ) : null}
      {otherFiles.length > 0 ? (
        <ul className="grid gap-2">
          {otherFiles.map((file) =>
            file.url ? (
              <li key={file.fileId} className="min-w-0">
                <a
                  href={file.url}
                  target="_blank"
                  rel="noreferrer"
                  className={FILE_ROW_LINK_CLASS}
                >
                  <FileRowContent file={file} available />
                </a>
              </li>
            ) : (
              <li key={file.fileId} className="min-w-0">
                <div className={FILE_ROW_UNAVAILABLE_CLASS}>
                  <FileRowContent file={file} available={false} />
                </div>
              </li>
            ),
          )}
        </ul>
      ) : null}
    </div>
  );
}
