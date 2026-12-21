import type { Id } from "@convex/_generated/dataModel";
import { createFileRoute } from "@tanstack/react-router";
import { BookingDetail } from "@/components/admin/bookings/booking-detail";

export const Route = createFileRoute("/admin/bookings/$bookingId")({
  component: BookingDetailPage,
});

function BookingDetailPage() {
  const { bookingId } = Route.useParams();
  return <BookingDetail bookingId={bookingId as Id<"bookings">} />;
}
