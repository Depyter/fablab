import type * as React from "react";
import { cn } from "@/lib/utils";

/**
 * Shared page title block for admin routes. Every admin page renders exactly
 * one <h1> through this component so heading size, spacing, and wrapping stay
 * consistent across the shell.
 */
export function PageHeader({
  title,
  description,
  meta,
  actions,
  className,
}: {
  title: React.ReactNode;
  description?: React.ReactNode;
  meta?: React.ReactNode;
  actions?: React.ReactNode;
  className?: string;
}) {
  return (
    <header
      className={cn(
        "mb-6 flex flex-wrap items-end justify-between gap-x-4 gap-y-3",
        className,
      )}
    >
      <div className="min-w-0">
        <h1 className="text-[1.625rem] leading-tight font-medium tracking-tight sm:text-[1.875rem]">
          {title}
        </h1>
        {description ? (
          <p className="mt-1.5 max-w-2xl text-sm text-muted-foreground">
            {description}
          </p>
        ) : null}
        {meta ? (
          <p className="mt-1.5 text-[13px] text-muted-foreground tabular-nums">
            {meta}
          </p>
        ) : null}
      </div>
      {actions ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {actions}
        </div>
      ) : null}
    </header>
  );
}
