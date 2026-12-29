import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import {
  createFileRoute,
  Outlet,
  useRouterState,
} from "@tanstack/react-router";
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
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });

  // /admin/bookings/$bookingId is a sibling route; when it is active this
  // route renders only its Outlet instead of the queue.
  if (pathname !== "/admin/bookings") {
    return <Outlet />;
  }

  return <BookingsQueue />;
}
