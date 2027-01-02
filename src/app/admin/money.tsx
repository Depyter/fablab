import { api } from "@convex/_generated/api";
import { createFileRoute } from "@tanstack/react-router";
import { MoneyPage } from "@/components/admin/money/money-page";
import { pendingRoute, prefetchStatic } from "./-queries";
export const Route = createFileRoute("/admin/money")({
  loader: async ({ context }) => {
    await Promise.allSettled([
      prefetchStatic(context, api.reporting.queries.getOrgAnalyticsSummary, {}),
      prefetchStatic(context, api.bookings.bookings.listBookings, {
        status: "approved",
      }),
      prefetchStatic(context, api.bookings.bookings.listBookings, {
        status: "pending",
      }),
      prefetchStatic(context, api.bookings.bookings.listBookings, {
        status: "completed",
      }),
    ]);
  },
  head: () => ({ meta: [{ title: "Money · FabLab Admin" }] }),
  ...pendingRoute,
  component: MoneyPage,
});
