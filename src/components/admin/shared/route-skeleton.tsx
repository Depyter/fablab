// Pending-state skeleton for admin routes. Rendered inside the admin
// layout's SidebarInset content area while a route loader is in flight,
// so it must fill the content column (not the viewport) and lay out
// cleanly at mobile widths: single-column stats, full-width bars/rows,
// no fixed-width elements that could overflow the inset.
import { Skeleton } from "@/components/ui/skeleton";

function ListRouteSkeleton() {
  return (
    <div aria-busy="true" className="grid w-full min-w-0 gap-6">
      <span className="sr-only">Loading…</span>
      <div className="grid gap-2">
        <Skeleton className="h-3 w-28" />
        <Skeleton className="h-8 w-56 max-w-full" />
        <Skeleton className="h-4 w-72 max-w-full" />
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        <Skeleton className="h-28 w-full rounded-2xl" />
        <Skeleton className="h-28 w-full rounded-2xl" />
        <Skeleton className="h-28 w-full rounded-2xl" />
      </div>
      <div className="grid gap-3 rounded-2xl border border-border bg-card p-4">
        <Skeleton className="h-5 w-40 max-w-full" />
        <Skeleton className="h-12 w-full rounded-xl" />
        <Skeleton className="h-12 w-full rounded-xl" />
        <Skeleton className="h-12 w-full rounded-xl" />
        <Skeleton className="h-12 w-full rounded-xl" />
      </div>
    </div>
  );
}

function DetailRouteSkeleton() {
  return (
    <div aria-busy="true" className="grid w-full min-w-0 gap-6">
      <span className="sr-only">Loading…</span>
      <div className="grid gap-3">
        <Skeleton className="h-4 w-24" />
        <Skeleton className="h-8 w-64 max-w-full" />
        <Skeleton className="h-3 w-56 max-w-full" />
      </div>
      <Skeleton className="h-44 w-full rounded-2xl" />
      <div className="grid gap-3 rounded-2xl border border-border bg-card p-4">
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-2/3" />
        <Skeleton className="h-4 w-1/2" />
      </div>
      <div className="grid gap-3 rounded-2xl border border-border bg-card p-4">
        <Skeleton className="h-12 w-full rounded-xl" />
        <Skeleton className="h-12 w-full rounded-xl" />
        <Skeleton className="h-12 w-full rounded-xl" />
      </div>
    </div>
  );
}

export function AdminRouteSkeleton({
  variant = "list",
}: {
  variant?: "list" | "detail";
} = {}) {
  return variant === "detail" ? <DetailRouteSkeleton /> : <ListRouteSkeleton />;
}

export function AdminDetailSkeleton() {
  return <DetailRouteSkeleton />;
}
