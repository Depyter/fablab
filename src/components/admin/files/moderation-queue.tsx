import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { errorMessage } from "./errors";

type ModeratableFile = {
  fileId: Id<"fileRecords">;
  originalName: string;
  mimeType: string;
  status: "pending" | "claimed" | "flagged";
  moderationStatus: "pending" | "clean" | "flagged" | "skipped";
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
    return <Badge variant="success">Ready</Badge>;
  }
  return <Badge variant="warning">Waiting</Badge>;
}

function FileRow({
  file,
  busy,
  onRetry,
}: {
  file: ModeratableFile;
  busy: boolean;
  onRetry: (file: ModeratableFile) => void;
}) {
  const blocked =
    file.moderationStatus === "flagged" || file.status === "flagged";
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3.5">
      <div className="grid min-w-0 flex-1 basis-56 gap-0.5">
        <span className="truncate font-medium">{file.originalName}</span>
        <span className="truncate font-mono text-xs text-muted-foreground">
          {file.mimeType}
          {file.moderationCategories ? ` · ${file.moderationCategories}` : ""}
        </span>
      </div>
      <div className="grid gap-0.5 text-sm">
        <span>{file.uploadedByName}</span>
        <span className="text-xs text-muted-foreground">
          {formatWhen(file.createdAt)}
        </span>
      </div>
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
          size="xs"
          variant="outline"
          disabled={busy}
          onClick={() => onRetry(file)}
        >
          <RefreshCw />
          {busy ? "Scheduling…" : "Retry moderation"}
        </Button>
      )}
    </div>
  );
}

function QueueSection({
  title,
  emptyText,
  isPending,
  isError,
  error,
  files,
  busyId,
  onRetry,
}: {
  title: string;
  emptyText: string;
  isPending: boolean;
  isError: boolean;
  error: unknown;
  files: Array<ModeratableFile>;
  busyId: string | null;
  onRetry: (file: ModeratableFile) => void;
}) {
  return (
    <section className="grid gap-3">
      <div className="flex items-center gap-2">
        <h2 className="text-base font-medium tracking-tight">{title}</h2>
        <Badge variant="outline">{files.length}</Badge>
      </div>
      <Card size="sm" className="gap-0 py-0">
        <CardContent className="px-0 py-0">
          {isPending ? (
            <div className="grid gap-3 p-4">
              <Skeleton className="h-12 w-full" />
              <Skeleton className="h-12 w-full" />
            </div>
          ) : isError ? (
            <p className="p-4 text-sm text-destructive">
              {errorMessage(error)}
            </p>
          ) : files.length === 0 ? (
            <p className="p-4 text-sm text-muted-foreground">{emptyText}</p>
          ) : (
            <div className="divide-y divide-border/60">
              {files.map((file) => (
                <FileRow
                  key={file.fileId}
                  file={file}
                  busy={busyId === file.fileId}
                  onRetry={onRetry}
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

function AttentionQueue() {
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
      <p className="text-sm text-muted-foreground">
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
        files={flagged}
        busyId={busyId}
        onRetry={handleRetry}
      />
      <QueueSection
        title="Pending"
        emptyText="No uploads are waiting on moderation."
        isPending={pendingQuery.isPending || skippedQuery.isPending}
        isError={pendingQuery.isError || skippedQuery.isError}
        error={pendingQuery.error ?? skippedQuery.error}
        files={waiting}
        busyId={busyId}
        onRetry={handleRetry}
      />
    </div>
  );
}

function SingleQueue({
  moderationStatus,
  title,
  emptyText,
}: {
  moderationStatus: ModeratableFile["moderationStatus"] | undefined;
  title: string;
  emptyText: string;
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
      <p className="text-sm text-muted-foreground">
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
        files={files}
        busyId={busyId}
        onRetry={handleRetry}
      />
    </div>
  );
}

export function ModerationQueue() {
  const [filter, setFilter] = useState<QueueFilter>("attention");

  return (
    <div className="grid gap-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="grid gap-1">
          <p className="font-mono text-[11px] tracking-widest text-muted-foreground uppercase">
            Admin · Files
          </p>
          <h1 className="text-2xl font-medium tracking-tight">
            Moderation queue
          </h1>
        </div>
        <div className="flex items-center gap-2">
          <Label htmlFor="files-filter">Show</Label>
          <Select
            value={filter}
            onValueChange={(value) => setFilter(value as QueueFilter)}
          >
            <SelectTrigger id="files-filter" className="w-44">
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
      </div>

      {filter === "attention" ? (
        <AttentionQueue />
      ) : filter === "flagged" ? (
        <SingleQueue
          moderationStatus="flagged"
          title="Flagged"
          emptyText="Nothing is blocked right now."
        />
      ) : filter === "pending" ? (
        <SingleQueue
          moderationStatus="pending"
          title="Pending"
          emptyText="No uploads are waiting on moderation."
        />
      ) : filter === "clean" ? (
        <SingleQueue
          moderationStatus="clean"
          title="Ready"
          emptyText="No clean files yet."
        />
      ) : (
        <SingleQueue
          moderationStatus={undefined}
          title="All files"
          emptyText="No files have been uploaded yet."
        />
      )}

      <Card size="sm">
        <CardHeader>
          <CardTitle className="text-sm font-medium">
            How moderation works
          </CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground">
            Uploads are checked before they can be claimed or shared. Flagged
            files have their blob removed, so they can&apos;t be reviewed here —
            only their name, type, and flags are shown. Waiting files can be
            sent back through moderation with “Retry moderation”.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
