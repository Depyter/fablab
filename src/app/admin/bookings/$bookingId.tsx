import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { createFileRoute } from "@tanstack/react-router";
import { BookingDetail } from "@/components/admin/bookings/booking-detail";
import { AdminDetailSkeleton } from "@/components/admin/shared/route-skeleton";
import { prefetchStatic } from "../-queries";

function bookingIdFromParam(value: string): Id<"bookings"> {
  return value as Id<"bookings">;
}
export const Route = createFileRoute("/admin/bookings/$bookingId")({
  loader: async ({ context, params }) => {
    const bookingId = bookingIdFromParam(params.bookingId);
    await Promise.allSettled([
      prefetchStatic(context, api.bookings.queries.getBookingDetails, {
        bookingId,
      }),
      prefetchStatic(context, api.bookings.queries.listBookingAuditEvents, {
        bookingId,
      }),
      prefetchStatic(context, api.identity.memberships.listAssignableStaff, {}),
    ]);
  },
  head: () => ({ meta: [{ title: "Booking · FabLab Admin" }] }),
  pendingComponent: AdminDetailSkeleton,
  pendingMs: 0,
  pendingMinMs: 200,
  component: BookingDetailPage,
});
function BookingDetailPage() {
  const { bookingId } = Route.useParams();
  return <BookingDetail bookingId={bookingIdFromParam(bookingId)} />;
}
