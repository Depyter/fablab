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
        "mb-4 flex flex-wrap items-end justify-between gap-x-4 gap-y-3",
        className,
      )}
    >
      <div className="min-w-0">
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">
          {title}
        </h1>
        {description ? (
          <p className="mt-2 max-w-2xl text-base text-muted-foreground">
            {description}
          </p>
        ) : null}
        {meta ? (
          <p className="mt-2 text-sm text-muted-foreground tabular-nums">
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
