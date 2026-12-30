import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { createFileRoute, Outlet, useMatchRoute } from "@tanstack/react-router";
import { BookingsQueue } from "@/components/admin/bookings/bookings-queue";
import { AdminRouteSkeleton } from "@/components/admin/shared/route-skeleton";

export const Route = createFileRoute("/admin/bookings")({
  loader: async ({ context }) => {
    await Promise.allSettled([
      context.queryClient.query({
        ...convexQuery(api.bookings.bookings.listBookings, {}),
        staleTime: "static",
      }),
      context.queryClient.query({
        ...convexQuery(api.identity.memberships.listMembers, {}),
        staleTime: "static",
      }),
    ]);
  },
  head: () => ({
    meta: [{ title: "Bookings · FabLab Admin" }],
  }),
  pendingComponent: AdminRouteSkeleton,
  pendingMs: 0,
  pendingMinMs: 200,
  component: BookingsPage,
});

function BookingsPage() {
  const matchRoute = useMatchRoute();
  const isBookingsIndex = Boolean(
    matchRoute({ to: "/admin/bookings", fuzzy: false }),
  );

  // /admin/bookings/$bookingId is a child route; when it is active this route
  // renders only its Outlet instead of the queue.
  return isBookingsIndex ? <BookingsQueue /> : <Outlet />;
}
