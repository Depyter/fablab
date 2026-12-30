import {
  Box,
  ExternalLink,
  File as FileIcon,
  FileText,
  Image as ImageIcon,
  Video,
} from "lucide-react";
import { cn } from "@/lib/utils";

export type AttachmentFileView = {
  fileId: string;
  url?: string | null;
  originalName: string;
  mimeType?: string | null;
};

type ResolvedAttachment = AttachmentFileView & { url: string };

export const isImageMime = (mimeType?: string | null): boolean =>
  mimeType?.startsWith("image/") ?? false;

export const isVideoMime = (mimeType?: string | null): boolean =>
  mimeType?.startsWith("video/") ?? false;

export function AttachmentIcon({ mimeType }: { mimeType?: string | null }) {
  const Icon =
    mimeType === "application/pdf"
      ? FileText
      : mimeType?.startsWith("model/") || mimeType === "application/step"
        ? Box
        : FileIcon;
  return <Icon className="size-4" />;
}

function Meta({
  file,
  unavailable = false,
}: {
  file: AttachmentFileView;
  unavailable?: boolean;
}) {
  return (
    <span className="min-w-0 flex-1">
      <span className="block text-sm font-medium break-all">
        {file.originalName}
      </span>
      <span
        className={cn("block text-xs", !unavailable && "text-muted-foreground")}
      >
        {file.mimeType ?? "File"}
        {unavailable ? " · unavailable" : ""}
      </span>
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
  const mediaClass = cn(
    "w-full object-contain",
    compact ? "max-h-36" : "max-h-64",
  );
  const PreviewIcon = kind === "image" ? ImageIcon : Video;
  return (
    <a
      href={file.url}
      target="_blank"
      rel="noreferrer"
      className="group grid min-w-0 overflow-hidden rounded-xl border border-border bg-card transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      <span className="flex min-h-20 items-center justify-center overflow-hidden bg-muted/30">
        {kind === "image" ? (
          <img
            src={file.url}
            alt={file.originalName}
            loading="lazy"
            className={mediaClass}
          />
        ) : (
          // biome-ignore lint/a11y/useMediaCaption: User uploads don't ship caption tracks; the file name labels the video.
          <video
            controls
            preload="metadata"
            src={file.url}
            aria-label={file.originalName}
            className={cn(mediaClass, "bg-black")}
          />
        )}
      </span>
      <span className="flex min-w-0 items-center gap-2 border-t border-border px-3 py-2">
        <span aria-hidden="true" className="shrink-0 text-muted-foreground">
          <PreviewIcon className="size-4" />
        </span>
        <Meta file={file} />
        <ExternalLink
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground"
        />
      </span>
    </a>
  );
}

function PreviewSection({
  files,
  kind,
  compact,
}: {
  files: ReadonlyArray<ResolvedAttachment>;
  kind: "image" | "video";
  compact: boolean;
}) {
  if (files.length === 0) return null;
  return (
    <ul
      className={cn(
        "grid gap-2",
        files.length > 1 && "sm:grid-cols-2",
        !compact && "gap-3",
      )}
    >
      {files.map((file) => (
        <li key={file.fileId} className="min-w-0">
          <PreviewCard file={file} kind={kind} compact={compact} />
        </li>
      ))}
    </ul>
  );
}

const FILE_ROW_LINK_CLASS =
  "flex min-h-11 min-w-0 items-center gap-3 rounded-xl border border-border bg-card px-3 py-2.5 transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";

const FILE_ROW_UNAVAILABLE_CLASS =
  "flex min-w-0 items-center gap-3 rounded-xl border border-dashed border-border bg-muted/20 px-3 py-2.5 text-muted-foreground";

function FileRow({
  file,
  url,
}: {
  file: AttachmentFileView;
  url: string | null;
}) {
  const content = (
    <>
      <span
        aria-hidden="true"
        className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"
      >
        <AttachmentIcon mimeType={file.mimeType} />
      </span>
      <Meta file={file} unavailable={url === null} />
      {url !== null ? (
        <ExternalLink
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground"
        />
      ) : null}
    </>
  );
  return url !== null ? (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className={FILE_ROW_LINK_CLASS}
    >
      {content}
    </a>
  ) : (
    <div className={FILE_ROW_UNAVAILABLE_CLASS}>{content}</div>
  );
}

function resolveUrl(file: AttachmentFileView): string | null {
  return typeof file.url === "string" && file.url.length > 0 ? file.url : null;
}

function splitAttachments(files: ReadonlyArray<AttachmentFileView>) {
  const images: ResolvedAttachment[] = [];
  const videos: ResolvedAttachment[] = [];
  const otherFiles: AttachmentFileView[] = [];
  for (const file of files) {
    const url = resolveUrl(file);
    if (url !== null && isImageMime(file.mimeType)) {
      images.push({ ...file, url });
    } else if (url !== null && isVideoMime(file.mimeType)) {
      videos.push({ ...file, url });
    } else {
      otherFiles.push(file);
    }
  }
  return { images, videos, otherFiles };
}

export function FileAttachmentGallery({
  files,
  compact = false,
}: {
  files: ReadonlyArray<AttachmentFileView>;
  compact?: boolean;
}) {
  if (files.length === 0) return null;
  const { images, videos, otherFiles } = splitAttachments(files);
  return (
    <div className="grid gap-3">
      <PreviewSection files={images} kind="image" compact={compact} />
      <PreviewSection files={videos} kind="video" compact={compact} />
      {otherFiles.length > 0 ? (
        <ul className="grid gap-2">
          {otherFiles.map((file) => (
            <li key={file.fileId} className="min-w-0">
              <FileRow file={file} url={resolveUrl(file)} />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
