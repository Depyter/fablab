import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** Canonical label/value pair for definition lists in detail panels. */
export function DetailItem({
  label,
  value,
  mono = false,
  className,
}: {
  label: string;
  value: ReactNode;
  mono?: boolean;
  className?: string;
}) {
  return (
    <div className={cn("grid gap-0.5", className)}>
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd
        className={cn(
          "text-sm font-medium wrap-break-word",
          mono && "font-mono",
        )}
      >
        {value}
      </dd>
    </div>
  );
}
