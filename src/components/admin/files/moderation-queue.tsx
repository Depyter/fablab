import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { useMutation } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { DetailItem } from "@/components/admin/shared/detail-item";
import { cleanErrorMessage } from "@/components/admin/shared/errors";
import {
  EnumSelect,
  type EnumSelectOption,
} from "@/components/admin/shared/form-controls";
import { formatShortDateTime, plural } from "@/components/admin/shared/format";
import { moderationQueueBadge } from "@/components/admin/shared/moderation-ui";
import { PageHeader } from "@/components/admin/shared/page-header";
import { ErrorState } from "@/components/admin/shared/states";
import { useAdminAction } from "@/components/admin/shared/use-admin-action";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

const fileQueries = api.filesGateway.queries;
const fileMutations = api.filesGateway.mutations;
type ModeratableFile = FunctionReturnType<
  typeof fileQueries.listModeratableFiles
>[number];
type QueueFilter =
  "attention" | "flagged" | "failed" | "skipped" | "pending" | "clean" | "all";
const FILTER_OPTIONS: ReadonlyArray<EnumSelectOption<QueueFilter>> = [
  { value: "attention", label: "Needs attention" },
  { value: "flagged", label: "Blocked only" },
  { value: "failed", label: "Failed only" },
  { value: "skipped", label: "Skipped only" },
  { value: "pending", label: "Waiting only" },
  { value: "clean", label: "Ready (clean)" },
  { value: "all", label: "All files" },
];
type StatusQueueFilter = Exclude<QueueFilter, "attention">;
const STATUS_QUEUES: ReadonlyArray<
  readonly [StatusQueueFilter, string, string]
> = [
  ["flagged", "Flagged", "Nothing is blocked right now."],
  ["failed", "Failed", "No uploads failed moderation."],
  ["skipped", "Skipped", "No uploads skipped moderation."],
  ["pending", "Pending", "No uploads are waiting on moderation."],
  ["clean", "Ready", "No clean files yet."],
  ["all", "All files", "No files have been uploaded yet."],
];
type QueueQuery = {
  isPending: boolean;
  isError: boolean;
  error: unknown;
  refetch: () => Promise<unknown>;
};
type QueueSectionSpec = {
  title: string;
  emptyText: string;
  query: QueueQuery;
  files: Array<ModeratableFile>;
};
type FileHandler = (file: ModeratableFile) => void;
type ModerationActionProps = {
  file: ModeratableFile;
  busy: boolean;
  onRetry: FileHandler;
  className?: string;
};
type FileRowProps = {
  file: ModeratableFile;
  timeZone?: string;
  busy: boolean;
  onRetry: FileHandler;
  onOpen: FileHandler;
};
type FilePeekSheetProps = {
  file: ModeratableFile | null;
  timeZone?: string;
  busy: boolean;
  onRetry: FileHandler;
  onOpenChange: (open: boolean) => void;
};
type QueueSectionProps = QueueSectionSpec & {
  timeZone?: string;
  busyIds: ReadonlySet<string>;
  onRetryFile: FileHandler;
  onOpen: FileHandler;
};
function ModerationPill({ file }: { file: ModeratableFile }) {
  const badge = moderationQueueBadge(file);
  return <Badge variant={badge.variant}>{badge.label}</Badge>;
}
function ModerationAction({
  file,
  busy,
  onRetry,
  className,
}: ModerationActionProps) {
  const notice =
    file.moderationStatus === "flagged" || file.status === "flagged"
      ? "Blob removed when flagged — can't re-moderate"
      : file.moderationStatus === "clean"
        ? "Already moderated clean"
        : null;
  if (notice) {
    return (
      <span className={cn("text-xs text-muted-foreground", className)}>
        {notice}
      </span>
    );
  }
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={busy}
      onClick={() => onRetry(file)}
    >
      <RefreshCw aria-hidden="true" />
      {busy ? "Scheduling…" : "Retry moderation"}
    </Button>
  );
}
function FileRow({ file, timeZone, busy, onRetry, onOpen }: FileRowProps) {
  return (
    <div className="flex flex-wrap items-center gap-3 px-4 py-4 transition-colors hover:bg-muted/50 sm:flex-nowrap sm:gap-4">
      <button
        type="button"
        aria-haspopup="dialog"
        className="grid w-full min-w-0 cursor-pointer gap-1 rounded-md text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:w-auto sm:flex-1"
        title={file.originalName}
        onClick={() => onOpen(file)}
      >
        <span className="font-medium break-all">{file.originalName}</span>
        <span className="text-xs wrap-break-word text-muted-foreground">
          {file.mimeType}
          {file.moderationCategories ? ` · ${file.moderationCategories}` : ""}
        </span>
        <span className="text-sm text-muted-foreground">
          {file.uploadedByName} ·{" "}
          {formatShortDateTime(file.createdAt, timeZone)}
        </span>
      </button>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 sm:shrink-0">
        <ModerationPill file={file} />
        <ModerationAction file={file} busy={busy} onRetry={onRetry} />
      </div>
    </div>
  );
}
function FilePeekSheet({
  file,
  timeZone,
  busy,
  onRetry,
  onOpenChange,
}: FilePeekSheetProps) {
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
                  <DetailItem
                    label="Type"
                    value={<span className="break-all">{file.mimeType}</span>}
                  />
                  <DetailItem label="Uploaded by" value={file.uploadedByName} />
                  <DetailItem
                    label="Uploaded"
                    value={formatShortDateTime(file.createdAt, timeZone)}
                  />
                  <DetailItem
                    label="Moderation status"
                    value={<ModerationPill file={file} />}
                  />
                  <DetailItem
                    label="Categories"
                    value={file.moderationCategories ?? "None"}
                  />
                </dl>
                <div className="grid gap-2">
                  <h3 className="text-sm font-semibold">Moderation</h3>
                  <ModerationAction
                    file={file}
                    busy={busy}
                    onRetry={onRetry}
                    className="text-sm"
                  />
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
  query,
  files,
  timeZone,
  busyIds,
  onRetryFile,
  onOpen,
}: QueueSectionProps) {
  const { isPending, isError, error, refetch } = query;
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
              message={cleanErrorMessage(error)}
              onRetry={() => void refetch()}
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
                  timeZone={timeZone}
                  busy={busyIds.has(file.fileId)}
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
  const retryFileModeration = useMutation(fileMutations.retryFileModeration);
  const { run } = useAdminAction();
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const markBusy = (fileId: string, busy: boolean) => {
    setBusyIds((current) => {
      const next = new Set(current);
      if (busy) {
        next.add(fileId);
      } else {
        next.delete(fileId);
      }
      return next;
    });
  };
  const handleRetry = (file: ModeratableFile) => {
    const pending = run(() => retryFileModeration({ fileId: file.fileId }), {
      actionKey: file.fileId,
      successMessage: `Moderation retry scheduled for ${file.originalName}`,
    });
    if (!pending) return;
    markBusy(file.fileId, true);
    const clearBusy = () => markBusy(file.fileId, false);
    void pending.then(clearBusy, clearBusy);
  };
  return { busyIds, handleRetry };
}
function useStatusQuery(
  moderationStatus: ModeratableFile["moderationStatus"] | undefined,
  enabled: boolean,
) {
  return useQuery({
    ...convexQuery(fileQueries.listModeratableFiles, {
      ...(moderationStatus ? { moderationStatus } : {}),
      limit: 100,
    }),
    enabled,
  });
}
export function ModerationQueue() {
  const [filter, setFilter] = useState<QueueFilter>("attention");
  const [selectedFile, setSelectedFile] = useState<ModeratableFile | null>(
    null,
  );
  const organizationQuery = useQuery(
    convexQuery(api.identity.queries.getOrganization, {}),
  );
  const orgTimeZone = organizationQuery.data?.timeZone;
  const { busyIds, handleRetry } = useRetry();
  const isAttention = filter === "attention";
  const singleConfig = isAttention
    ? null
    : STATUS_QUEUES.find(([key]) => key === filter);
  const singleStatus =
    singleConfig && singleConfig[0] !== "all" ? singleConfig[0] : undefined;
  const flaggedQuery = useStatusQuery("flagged", isAttention);
  const failedQuery = useStatusQuery("failed", isAttention);
  const skippedQuery = useStatusQuery("skipped", isAttention);
  const pendingQuery = useStatusQuery("pending", isAttention);
  const singleQuery = useStatusQuery(singleStatus, !isAttention);
  const flagged: Array<ModeratableFile> = flaggedQuery.data ?? [];
  const failed: Array<ModeratableFile> = failedQuery.data ?? [];
  const skipped: Array<ModeratableFile> = skippedQuery.data ?? [];
  const pending: Array<ModeratableFile> = pendingQuery.data ?? [];
  const singleFiles: Array<ModeratableFile> = singleQuery.data ?? [];
  const attentionQueries = [
    flaggedQuery,
    failedQuery,
    skippedQuery,
    pendingQuery,
  ];
  const isAnyPending = attentionQueries.some((query) => query.isPending);
  const spec = (
    title: string,
    emptyText: string,
    query: QueueQuery,
    files: Array<ModeratableFile>,
  ): QueueSectionSpec => ({ title, emptyText, query, files });
  const sections: Array<QueueSectionSpec> = isAttention
    ? [
        spec(
          "Flagged",
          "Nothing is blocked right now. Flagged uploads appear here and their blobs are removed.",
          flaggedQuery,
          flagged,
        ),
        spec("Failed", "No uploads failed moderation.", failedQuery, failed),
        spec(
          "Skipped",
          "No uploads skipped moderation.",
          skippedQuery,
          skipped,
        ),
        spec(
          "Pending",
          "No uploads are waiting on moderation.",
          pendingQuery,
          pending,
        ),
      ]
    : singleConfig
      ? [spec(singleConfig[1], singleConfig[2], singleQuery, singleFiles)]
      : [];
  const summary = isAttention
    ? isAnyPending
      ? "Loading the moderation queue…"
      : `${flagged.length} blocked · ${failed.length} failed · ${skipped.length} skipped · ${pending.length} waiting on moderation`
    : singleQuery.isPending
      ? "Loading files…"
      : `${plural(singleFiles.length, "file")} shown`;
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
            <EnumSelect
              id="files-filter"
              value={filter}
              onValueChange={setFilter}
              options={FILTER_OPTIONS}
              fallback="attention"
              placeholder="Filter files"
            />
          </div>
        }
      />
      <div className="grid gap-6">
        <div className={isAttention ? "grid gap-6" : "grid gap-3"}>
          <p className="text-sm text-muted-foreground" aria-live="polite">
            {summary}
          </p>
          {sections.map((spec) => (
            <QueueSection
              key={spec.title}
              title={spec.title}
              emptyText={spec.emptyText}
              query={spec.query}
              files={spec.files}
              timeZone={orgTimeZone}
              busyIds={busyIds}
              onRetryFile={handleRetry}
              onOpen={handleOpenFile}
            />
          ))}
        </div>
        <FilePeekSheet
          file={selectedFile}
          timeZone={orgTimeZone}
          busy={selectedFile ? busyIds.has(selectedFile.fileId) : false}
          onRetry={handleRetry}
          onOpenChange={handlePeekOpenChange}
        />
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
