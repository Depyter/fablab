import { AlertTriangle, Check, Inbox } from "lucide-react";
import type * as React from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/**
 * Shared empty / zero state panel. Keeps copy hierarchy, icon treatment, and
 * action spacing identical on every admin list page.
 */
export function EmptyState({
  title,
  titleId,
  titleAs = "h2",
  description,
  action,
  icon,
  tone = "neutral",
  className,
}: {
  title: string;
  titleId?: string;
  titleAs?: "h2" | "h3";
  description?: React.ReactNode;
  action?: React.ReactNode;
  icon?: React.ReactNode;
  tone?: "neutral" | "success";
  className?: string;
}) {
  return (
    <div
      className={cn(
        "grid justify-items-center px-5 py-12 text-center",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "flex size-11 items-center justify-center rounded-full",
          tone === "success"
            ? "bg-primary/10 text-primary"
            : "bg-muted text-muted-foreground",
        )}
      >
        {icon ?? (tone === "success" ? <Check /> : <Inbox />)}
      </span>
      {titleAs === "h3" ? (
        <h3
          id={titleId}
          className="mt-3.5 text-[17px] font-semibold tracking-tight"
        >
          {title}
        </h3>
      ) : (
        <h2
          id={titleId}
          className="mt-3.5 text-[17px] font-semibold tracking-tight"
        >
          {title}
        </h2>
      )}
      {description ? (
        <p className="mt-1.5 max-w-sm text-sm text-muted-foreground">
          {description}
        </p>
      ) : null}
      {action ? (
        <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
          {action}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Inline error panel with a retry action. Used when a query fails so staff
 * can recover without reloading the whole dashboard.
 */
export function ErrorState({
  title,
  message,
  onRetry,
  className,
}: {
  title?: string;
  message: React.ReactNode;
  onRetry?: () => void;
  className?: string;
}) {
  return (
    <div
      role="alert"
      className={cn(
        "grid gap-2 rounded-2xl border border-destructive/20 bg-destructive/10 px-5 py-4 text-sm",
        className,
      )}
    >
      <p className="flex items-center gap-2 font-semibold text-destructive">
        <AlertTriangle aria-hidden="true" className="size-4" />
        {title ?? "Something went wrong"}
      </p>
      <p className="text-destructive">{message}</p>
      {onRetry ? (
        <div>
          <Button
            variant="outline"
            size="sm"
            className="mt-1 bg-card"
            onClick={onRetry}
          >
            Try again
          </Button>
        </div>
      ) : null}
    </div>
  );
}
