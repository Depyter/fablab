import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { MoneyPage } from "@/components/admin/money/money-page";
import { AdminRouteSkeleton } from "@/components/admin/shared/route-skeleton";

export const Route = createFileRoute("/admin/money")({
  loader: async ({ context }) => {
    await Promise.allSettled([
      context.queryClient.query({
        ...convexQuery(api.reporting.exports.getOrgAnalyticsSummary, {}),
        staleTime: "static",
      }),
      context.queryClient.query({
        ...convexQuery(api.bookings.bookings.listBookings, {
          status: "approved",
        }),
        staleTime: "static",
      }),
      context.queryClient.query({
        ...convexQuery(api.bookings.bookings.listBookings, {
          status: "pending",
        }),
        staleTime: "static",
      }),
      context.queryClient.query({
        ...convexQuery(api.bookings.bookings.listBookings, {
          status: "completed",
        }),
        staleTime: "static",
      }),
    ]);
  },
  head: () => ({
    meta: [{ title: "Money · FabLab Admin" }],
  }),
  pendingComponent: AdminRouteSkeleton,
  pendingMs: 0,
  pendingMinMs: 200,
  component: MoneyPage,
});
