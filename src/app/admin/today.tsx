import { api } from "@convex/_generated/api";
import { createFileRoute } from "@tanstack/react-router";
import { TodayInbox } from "@/components/admin/today/today-inbox";
import { pendingRoute, prefetchStatic } from "./-queries";
export const Route = createFileRoute("/admin/today")({
  loader: async ({ context }) => {
    await Promise.allSettled([
      prefetchStatic(context, api.admin.queries.getStaffInbox, {}),
    ]);
  },
  head: () => ({ meta: [{ title: "Today · FabLab Admin" }] }),
  ...pendingRoute,
  component: TodayInbox,
});
