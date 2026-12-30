import type { ReactNode } from "react";
import { Skeleton } from "@/components/ui/skeleton";

export function MicroLabel({ children }: { children: ReactNode }) {
  return (
    <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
      {children}
    </h3>
  );
}

export function LoadingRows({ rows = 4 }: { rows?: number }) {
  const rowKeys = Array.from({ length: rows }, (_, index) => `row-${index}`);
  return (
    <div className="overflow-hidden rounded-2xl border border-border bg-card">
      <div className="grid gap-4 p-4 sm:p-5">
        {rowKeys.map((rowKey) => (
          <div key={rowKey} className="flex items-center gap-3">
            <Skeleton className="size-9 shrink-0 rounded-full" />
            <div className="grid flex-1 gap-2">
              <Skeleton className="h-4 w-1/3" />
              <Skeleton className="h-3 w-1/2" />
            </div>
            <Skeleton className="h-6 w-16 shrink-0 rounded-full" />
          </div>
        ))}
      </div>
    </div>
  );
}
