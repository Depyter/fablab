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
import { cn } from "@/lib/utils";

export type AttachmentFileView = {
  fileId: string;
  url?: string | null;
  originalName: string;
  mimeType?: string | null;
};

type ResolvedAttachment = AttachmentFileView & { url: string };

function isImage(file: AttachmentFileView): boolean {
  return file.mimeType?.startsWith("image/") ?? false;
}

function isVideo(file: AttachmentFileView): boolean {
  return file.mimeType?.startsWith("video/") ?? false;
}

function AttachmentIcon({ mimeType }: { mimeType?: string | null }) {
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
  file: AttachmentFileView;
  icon: React.ReactNode;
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
      {file.url ? (
        <ExternalLink
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground"
        />
      ) : (
        <span className="shrink-0 text-xs text-muted-foreground">
          Unavailable
        </span>
      )}
    </span>
  );
}

function PreviewCard({
  file,
  kind,
  compact,
}: {
  file: AttachmentFileView;
  kind: "image" | "video";
  compact: boolean;
}) {
  const commonClass =
    "group grid min-w-0 overflow-hidden rounded-xl border border-border bg-card transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";
  const media =
    kind === "image" ? (
      <img
        src={file.url ?? undefined}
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
        src={file.url ?? undefined}
        aria-label={file.originalName}
        className={cn("w-full bg-black", compact ? "max-h-36" : "max-h-64")}
      />
    );
  const caption = (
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
  );

  if (!file.url) {
    return (
      <div className={cn(commonClass, "cursor-default hover:bg-card")}>
        <span className="flex min-h-20 items-center justify-center bg-muted/30 text-xs text-muted-foreground">
          {file.originalName}
        </span>
        {caption}
      </div>
    );
  }

  return (
    <a href={file.url} target="_blank" rel="noreferrer" className={commonClass}>
      <span className="flex min-h-20 items-center justify-center overflow-hidden bg-muted/30">
        {media}
      </span>
      {caption}
    </a>
  );
}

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
  const images = withUrl.filter(isImage);
  const videos = withUrl.filter(isVideo);
  const otherFiles = files.filter(
    (file) =>
      !(
        typeof file.url === "string" &&
        file.url.length > 0 &&
        (isImage(file) || isVideo(file))
      ),
  );
  const previewGridClass = (count: number) =>
    cn(
      "grid gap-2",
      count > 1 && (compact ? "sm:grid-cols-2" : "sm:grid-cols-2"),
      !compact && "gap-3",
    );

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
                  className="flex min-h-11 min-w-0 items-center gap-3 rounded-xl border border-border bg-card px-3 py-2.5 transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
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
                    <span className="block text-xs text-muted-foreground">
                      {file.mimeType ?? "File"}
                    </span>
                  </span>
                  <ExternalLink
                    aria-hidden="true"
                    className="size-4 shrink-0 text-muted-foreground"
                  />
                </a>
              </li>
            ) : (
              <li key={file.fileId} className="min-w-0">
                <div className="flex min-w-0 items-center gap-3 rounded-xl border border-dashed border-border bg-muted/20 px-3 py-2.5 text-muted-foreground">
                  <span
                    aria-hidden="true"
                    className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted"
                  >
                    <AttachmentIcon mimeType={file.mimeType} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium break-all">
                      {file.originalName}
                    </span>
                    <span className="block text-xs">
                      {file.mimeType ?? "File"} · unavailable
                    </span>
                  </span>
                </div>
              </li>
            ),
          )}
        </ul>
      ) : null}
    </div>
  );
}
