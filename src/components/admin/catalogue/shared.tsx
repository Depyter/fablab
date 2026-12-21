import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

export function MicroLabel({ children }: { children: React.ReactNode }) {
  return (
    <p className="font-mono text-[11px] tracking-widest text-muted-foreground uppercase">
      {children}
    </p>
  );
}

const ROW_KEYS = ["r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8"];

export function LoadingRows({ rows = 4 }: { rows?: number }) {
  return (
    <Card className="rounded-2xl">
      <CardContent className="grid gap-3 pt-4">
        {ROW_KEYS.slice(0, rows).map((key) => (
          <div key={key} className="flex items-center gap-3">
            <Skeleton className="size-9 rounded-full" />
            <div className="grid flex-1 gap-2">
              <Skeleton className="h-4 w-1/3" />
              <Skeleton className="h-3 w-1/2" />
            </div>
            <Skeleton className="h-6 w-16 rounded-full" />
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
    <Card className="rounded-2xl">
      <CardContent className="grid gap-3 pt-4">
        <p className="text-sm text-muted-foreground">{message}</p>
        {onRetry ? (
          <Button
            variant="outline"
            size="sm"
            className="w-fit"
            onClick={() => void onRetry()}
          >
            Retry
          </Button>
        ) : null}
      </CardContent>
    </Card>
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
    <Card className="rounded-2xl">
      <CardContent className="grid gap-1 pt-4 pb-4">
        <p className="font-medium">{title}</p>
        {description ? (
          <p className="text-sm text-muted-foreground">{description}</p>
        ) : null}
      </CardContent>
    </Card>
  );
}
