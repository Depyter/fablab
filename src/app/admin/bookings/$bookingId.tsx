import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { BookingDetail } from "@/components/admin/bookings/booking-detail";
import { AdminDetailSkeleton } from "@/components/admin/shared/route-skeleton";

function bookingIdFromParam(value: string): Id<"bookings"> {
  return value as Id<"bookings">;
}

export const Route = createFileRoute("/admin/bookings/$bookingId")({
  loader: async ({ context, params }) => {
    const bookingId = bookingIdFromParam(params.bookingId);
    await Promise.allSettled([
      context.queryClient.query({
        ...convexQuery(api.bookings.queries.getBookingDetails, { bookingId }),
        staleTime: "static",
      }),
      context.queryClient.query({
        ...convexQuery(api.bookings.outbox.listDomainEvents, {}),
        staleTime: "static",
      }),
      context.queryClient.query({
        ...convexQuery(api.identity.memberships.listAssignableStaff, {}),
        staleTime: "static",
      }),
    ]);
  },
  head: () => ({
    meta: [{ title: "Booking · FabLab Admin" }],
  }),
  pendingComponent: AdminDetailSkeleton,
  pendingMs: 0,
  pendingMinMs: 200,
  component: BookingDetailPage,
});

function BookingDetailPage() {
  const { bookingId } = Route.useParams();
  return <BookingDetail bookingId={bookingIdFromParam(bookingId)} />;
}
