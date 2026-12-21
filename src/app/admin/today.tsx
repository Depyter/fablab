import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { AdminRouteSkeleton } from "@/components/admin/shared/route-skeleton";
import { TodayInbox } from "@/components/admin/today/today-inbox";

export const Route = createFileRoute("/admin/today")({
  loader: async ({ context }) => {
    await Promise.allSettled([
      context.queryClient.ensureQueryData(
        convexQuery(api.admin.inbox.getStaffInbox, {}),
      ),
      context.queryClient.ensureQueryData(
        convexQuery(api.events.occurrences.listUpcomingOccurrences, {
          limit: 100,
        }),
      ),
    ]);
  },
  pendingComponent: AdminRouteSkeleton,
  pendingMs: 0,
  pendingMinMs: 200,
  component: TodayPage,
});

function TodayPage() {
  return <TodayInbox />;
}
