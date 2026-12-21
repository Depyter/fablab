import {
  EmptyState as SharedEmptyState,
  ErrorState as SharedErrorState,
} from "@/components/admin/shared/states";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

export function MicroLabel({ children }: { children: React.ReactNode }) {
  return (
    <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
      {children}
    </h3>
  );
}

const ROW_KEYS = ["r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8"];

export function LoadingRows({ rows = 4 }: { rows?: number }) {
  return (
    <Card>
      <CardContent className="grid gap-4 pt-4">
        {ROW_KEYS.slice(0, rows).map((key) => (
          <div key={key} className="flex items-center gap-3">
            <Skeleton className="size-9 shrink-0 rounded-full" />
            <div className="grid flex-1 gap-2">
              <Skeleton className="h-4 w-1/3" />
              <Skeleton className="h-3 w-1/2" />
            </div>
            <Skeleton className="h-6 w-16 shrink-0 rounded-full" />
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

export function ErrorState({
  message,
  onRetry,
}: {
  message: string;
  onRetry?: () => void;
}) {
  return (
    <SharedErrorState
      title="Couldn’t load this list"
      message={message}
      onRetry={onRetry}
    />
  );
}

export function EmptyState({
  title,
  description,
}: {
  title: string;
  description?: string;
}) {
  return (
    <Card>
      <SharedEmptyState
        title={title}
        description={description}
        className="py-10"
      />
    </Card>
  );
}
