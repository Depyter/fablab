import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { PageHeader } from "@/components/admin/shared/page-header";
import { ErrorState } from "@/components/admin/shared/states";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { errorMessage } from "./errors";

type ModeratableFile = {
  fileId: Id<"fileRecords">;
  originalName: string;
  mimeType: string;
  status: "pending" | "claimed" | "flagged";
  moderationStatus: "pending" | "clean" | "flagged" | "failed" | "skipped";
  moderationCategories: string | null;
  uploadedByName: string;
  organizationId: Id<"organizations"> | null;
  createdAt: number;
};

type QueueFilter = "attention" | "flagged" | "pending" | "clean" | "all";

const FILTER_OPTIONS: Array<{ value: QueueFilter; label: string }> = [
  { value: "attention", label: "Needs attention" },
  { value: "flagged", label: "Blocked only" },
  { value: "pending", label: "Waiting only" },
  { value: "clean", label: "Ready (clean)" },
  { value: "all", label: "All files" },
];

function formatWhen(ts: number): string {
  return new Date(ts).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function ModerationPill({ file }: { file: ModeratableFile }) {
  if (file.moderationStatus === "flagged" || file.status === "flagged") {
    return <Badge variant="destructive">Blocked</Badge>;
  }
  if (file.moderationStatus === "clean") {
    return <Badge variant="outline">Ready</Badge>;
  }
  return <Badge variant="outline">Waiting</Badge>;
}

function FileRow({
  file,
  busy,
  onRetry,
  onOpen,
}: {
  file: ModeratableFile;
  busy: boolean;
  onRetry: (file: ModeratableFile) => void;
  onOpen: (file: ModeratableFile) => void;
}) {
  const blocked =
    file.moderationStatus === "flagged" || file.status === "flagged";
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Row click is a pointer enhancement; the file name <button> below is the keyboard path.
    // biome-ignore lint/a11y/useKeyWithClickEvents: Row click is a pointer enhancement; the file name <button> below is the keyboard path.
    <div
      className="grid cursor-pointer gap-3 px-4 py-4 transition-colors hover:bg-muted/50 sm:flex sm:items-center sm:gap-4"
      onClick={() => onOpen(file)}
    >
      <div className="grid min-w-0 flex-1 gap-1">
        <button
          type="button"
          aria-haspopup="dialog"
          className="cursor-pointer text-left font-medium break-all"
          title={file.originalName}
          onClick={(event) => {
            event.stopPropagation();
            onOpen(file);
          }}
        >
          {file.originalName}
        </button>
        <span className="text-xs break-words text-muted-foreground">
          {file.mimeType}
          {file.moderationCategories ? ` · ${file.moderationCategories}` : ""}
        </span>
        <span className="text-sm text-muted-foreground">
          {file.uploadedByName} · {formatWhen(file.createdAt)}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 sm:shrink-0">
        <ModerationPill file={file} />
        {blocked ? (
          <span className="text-xs text-muted-foreground">
            Blob removed when flagged — can&apos;t re-moderate
          </span>
        ) : file.moderationStatus === "clean" ? (
          <span className="text-xs text-muted-foreground">
            Already moderated clean
          </span>
        ) : (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={(event) => {
              event.stopPropagation();
              onRetry(file);
            }}
          >
            <RefreshCw aria-hidden="true" />
            {busy ? "Scheduling…" : "Retry moderation"}
          </Button>
        )}
      </div>
    </div>
  );
}

function FilePeekSheet({
  file,
  busy,
  onRetry,
  onOpenChange,
}: {
  file: ModeratableFile | null;
  busy: boolean;
  onRetry: (file: ModeratableFile) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const blocked =
    file !== null &&
    (file.moderationStatus === "flagged" || file.status === "flagged");
  return (
    <Sheet open={file !== null} onOpenChange={onOpenChange}>
      <SheetContent side="right" wide>
        <SheetHeader>
          <SheetTitle>
            {file ? (
              <span className="break-all">{file.originalName}</span>
            ) : null}
          </SheetTitle>
          <SheetDescription>File details</SheetDescription>
        </SheetHeader>
        {file ? (
          <div className="min-h-0 flex-1">
            <ScrollArea>
              <div className="grid gap-6 px-6 pb-6">
                <dl className="grid gap-3">
                  <div className="grid gap-1">
                    <dt className="text-xs text-muted-foreground">Type</dt>
                    <dd className="break-all">{file.mimeType}</dd>
                  </div>
                  <div className="grid gap-1">
                    <dt className="text-xs text-muted-foreground">
                      Uploaded by
                    </dt>
                    <dd className="break-words">{file.uploadedByName}</dd>
                  </div>
                  <div className="grid gap-1">
                    <dt className="text-xs text-muted-foreground">Uploaded</dt>
                    <dd>{formatWhen(file.createdAt)}</dd>
                  </div>
                  <div className="grid gap-1">
                    <dt className="text-xs text-muted-foreground">
                      Moderation status
                    </dt>
                    <dd>
                      <ModerationPill file={file} />
                    </dd>
                  </div>
                  <div className="grid gap-1">
                    <dt className="text-xs text-muted-foreground">
                      Categories
                    </dt>
                    <dd className="break-words">
                      {file.moderationCategories ?? "None"}
                    </dd>
                  </div>
                </dl>
                <div className="grid gap-2">
                  <h3 className="text-sm font-semibold">Moderation</h3>
                  {blocked ? (
                    <p className="text-sm text-muted-foreground">
                      Blob removed when flagged — can&apos;t re-moderate
                    </p>
                  ) : file.moderationStatus === "clean" ? (
                    <p className="text-sm text-muted-foreground">
                      Already moderated clean
                    </p>
                  ) : (
                    <div>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => onRetry(file)}
                      >
                        <RefreshCw aria-hidden="true" />
                        {busy ? "Scheduling…" : "Retry moderation"}
                      </Button>
                    </div>
                  )}
                </div>
              </div>
            </ScrollArea>
          </div>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

function QueueSection({
  title,
  emptyText,
  isPending,
  isError,
  error,
  onRetry,
  files,
  busyId,
  onRetryFile,
  onOpen,
}: {
  title: string;
  emptyText: string;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  onRetry?: () => void;
  files: Array<ModeratableFile>;
  busyId: string | null;
  onRetryFile: (file: ModeratableFile) => void;
  onOpen: (file: ModeratableFile) => void;
}) {
  return (
    <section className="grid gap-3" aria-label={title}>
      <div className="flex items-center gap-2">
        <h2 className="text-base font-semibold tracking-tight">{title}</h2>
        <Badge variant="outline">{files.length}</Badge>
      </div>
      <Card size="sm">
        <CardContent>
          {isPending ? (
            <div className="grid gap-3 p-4">
              <Skeleton className="h-14 w-full" />
              <Skeleton className="h-14 w-full" />
            </div>
          ) : isError ? (
            <ErrorState
              title={`Couldn’t load ${title.toLowerCase()} files`}
              message={errorMessage(error)}
              onRetry={onRetry}
              className="m-4"
            />
          ) : files.length === 0 ? (
            <p className="p-4 text-sm text-muted-foreground">{emptyText}</p>
          ) : (
            <div className="divide-y divide-border">
              {files.map((file) => (
                <FileRow
                  key={file.fileId}
                  file={file}
                  busy={busyId === file.fileId}
                  onRetry={onRetryFile}
                  onOpen={onOpen}
                />
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </section>
  );
}

function useRetry() {
  const retryFileModeration = useMutation(
    api.filesGateway.admin.retryFileModeration,
  );
  const [busyId, setBusyId] = useState<string | null>(null);

  const handleRetry = (file: ModeratableFile) => {
    setBusyId(file.fileId);
    retryFileModeration({ fileId: file.fileId })
      .then(() => {
        toast.success(`Moderation retry scheduled for ${file.originalName}`);
      })
      .catch((err: unknown) => {
        toast.error(errorMessage(err));
      })
      .finally(() => {
        setBusyId(null);
      });
  };

  return { busyId, handleRetry };
}

function AttentionQueue({
  selectedFile,
  onOpen,
  onOpenChange,
}: {
  selectedFile: ModeratableFile | null;
  onOpen: (file: ModeratableFile) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const { busyId, handleRetry } = useRetry();
  const flaggedQuery = useQuery(
    convexQuery(api.filesGateway.admin.listModeratableFiles, {
      moderationStatus: "flagged",
      limit: 100,
    }),
  );
  const pendingQuery = useQuery(
    convexQuery(api.filesGateway.admin.listModeratableFiles, {
      moderationStatus: "pending",
      limit: 100,
    }),
  );
  const skippedQuery = useQuery(
    convexQuery(api.filesGateway.admin.listModeratableFiles, {
      moderationStatus: "skipped",
      limit: 100,
    }),
  );

  const flagged: Array<ModeratableFile> = flaggedQuery.data ?? [];
  const waiting: Array<ModeratableFile> = [
    ...(pendingQuery.data ?? []),
    ...(skippedQuery.data ?? []),
  ].sort((a, b) => b.createdAt - a.createdAt);

  return (
    <div className="grid gap-6">
      <p className="text-sm text-muted-foreground" aria-live="polite">
        {flaggedQuery.isPending || pendingQuery.isPending
          ? "Loading the moderation queue…"
          : `${flagged.length} blocked · ${waiting.length} waiting on moderation`}
      </p>
      <QueueSection
        title="Flagged"
        emptyText="Nothing is blocked right now. Flagged uploads appear here and their blobs are removed."
        isPending={flaggedQuery.isPending}
        isError={flaggedQuery.isError}
        error={flaggedQuery.error}
        onRetry={() => void flaggedQuery.refetch()}
        files={flagged}
        busyId={busyId}
        onRetryFile={handleRetry}
        onOpen={onOpen}
      />
      <QueueSection
        title="Pending"
        emptyText="No uploads are waiting on moderation."
        isPending={pendingQuery.isPending || skippedQuery.isPending}
        isError={pendingQuery.isError || skippedQuery.isError}
        error={pendingQuery.error ?? skippedQuery.error}
        onRetry={() => {
          void pendingQuery.refetch();
          void skippedQuery.refetch();
        }}
        files={waiting}
        busyId={busyId}
        onRetryFile={handleRetry}
        onOpen={onOpen}
      />
      <FilePeekSheet
        file={selectedFile}
        busy={selectedFile ? busyId === selectedFile.fileId : false}
        onRetry={handleRetry}
        onOpenChange={onOpenChange}
      />
    </div>
  );
}

function SingleQueue({
  moderationStatus,
  title,
  emptyText,
  selectedFile,
  onOpen,
  onOpenChange,
}: {
  moderationStatus: ModeratableFile["moderationStatus"] | undefined;
  title: string;
  emptyText: string;
  selectedFile: ModeratableFile | null;
  onOpen: (file: ModeratableFile) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const { busyId, handleRetry } = useRetry();
  const filesQuery = useQuery(
    convexQuery(api.filesGateway.admin.listModeratableFiles, {
      ...(moderationStatus ? { moderationStatus } : {}),
      limit: 100,
    }),
  );
  const files: Array<ModeratableFile> = filesQuery.data ?? [];

  return (
    <div className="grid gap-3">
      <p className="text-sm text-muted-foreground" aria-live="polite">
        {filesQuery.isPending
          ? "Loading files…"
          : `${files.length} file${files.length === 1 ? "" : "s"} shown`}
      </p>
      <QueueSection
        title={title}
        emptyText={emptyText}
        isPending={filesQuery.isPending}
        isError={filesQuery.isError}
        error={filesQuery.error}
        onRetry={() => void filesQuery.refetch()}
        files={files}
        busyId={busyId}
        onRetryFile={handleRetry}
        onOpen={onOpen}
      />
      <FilePeekSheet
        file={selectedFile}
        busy={selectedFile ? busyId === selectedFile.fileId : false}
        onRetry={handleRetry}
        onOpenChange={onOpenChange}
      />
    </div>
  );
}

export function ModerationQueue() {
  const [filter, setFilter] = useState<QueueFilter>("attention");
  const [selectedFile, setSelectedFile] = useState<ModeratableFile | null>(
    null,
  );
  const handleOpenFile = (file: ModeratableFile) => setSelectedFile(file);
  const handlePeekOpenChange = (open: boolean) => {
    if (!open) setSelectedFile(null);
  };

  return (
    <div className="mx-auto w-full max-w-6xl py-2 sm:py-4">
      <PageHeader
        title="Files"
        description="Moderation queue for uploads across the organization."
        actions={
          <div className="flex items-center gap-2">
            <Label htmlFor="files-filter">Show</Label>
            <Select
              value={filter}
              onValueChange={(value) => setFilter(value as QueueFilter)}
            >
              <SelectTrigger id="files-filter">
                <SelectValue placeholder="Filter files" />
              </SelectTrigger>
              <SelectContent>
                {FILTER_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        }
      />

      <div className="grid gap-6">
        {filter === "attention" ? (
          <AttentionQueue
            selectedFile={selectedFile}
            onOpen={handleOpenFile}
            onOpenChange={handlePeekOpenChange}
          />
        ) : filter === "flagged" ? (
          <SingleQueue
            moderationStatus="flagged"
            title="Flagged"
            emptyText="Nothing is blocked right now."
            selectedFile={selectedFile}
            onOpen={handleOpenFile}
            onOpenChange={handlePeekOpenChange}
          />
        ) : filter === "pending" ? (
          <SingleQueue
            moderationStatus="pending"
            title="Pending"
            emptyText="No uploads are waiting on moderation."
            selectedFile={selectedFile}
            onOpen={handleOpenFile}
            onOpenChange={handlePeekOpenChange}
          />
        ) : filter === "clean" ? (
          <SingleQueue
            moderationStatus="clean"
            title="Ready"
            emptyText="No clean files yet."
            selectedFile={selectedFile}
            onOpen={handleOpenFile}
            onOpenChange={handlePeekOpenChange}
          />
        ) : (
          <SingleQueue
            moderationStatus={undefined}
            title="All files"
            emptyText="No files have been uploaded yet."
            selectedFile={selectedFile}
            onOpen={handleOpenFile}
            onOpenChange={handlePeekOpenChange}
          />
        )}

        <Card size="sm">
          <CardHeader>
            <h2 className="text-sm font-semibold tracking-tight">
              How moderation works
            </h2>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-muted-foreground">
              Uploads are checked before they can be claimed or shared. Flagged
              files have their blob removed, so they can&apos;t be reviewed here
              — only their name, type, and flags are shown. Waiting files can be
              sent back through moderation with “Retry moderation”.
            </p>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
