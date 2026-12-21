import {
  createFileRoute,
  Outlet,
  useRouterState,
} from "@tanstack/react-router";
import { BookingsQueue } from "@/components/admin/bookings/bookings-queue";

export const Route = createFileRoute("/admin/bookings")({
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
