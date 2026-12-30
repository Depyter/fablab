import { api } from "@convex/_generated/api";
import { createFileRoute, Outlet, useMatchRoute } from "@tanstack/react-router";
import { BookingsQueue } from "@/components/admin/bookings/bookings-queue";
import { pendingRoute, prefetchStatic } from "./-queries";
export const Route = createFileRoute("/admin/bookings")({
  loader: async ({ context }) => {
    await Promise.allSettled([
      prefetchStatic(context, api.bookings.bookings.listBookings, {}),
      prefetchStatic(context, api.identity.memberships.listMembers, {}),
    ]);
  },
  head: () => ({ meta: [{ title: "Bookings · FabLab Admin" }] }),
  ...pendingRoute,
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
