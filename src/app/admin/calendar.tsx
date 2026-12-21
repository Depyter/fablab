import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { AdminCalendarPage } from "@/components/admin/calendar/calendar-page";
import { monthGridRange } from "@/components/admin/calendar/calendar-utils";
import { AdminRouteSkeleton } from "@/components/admin/shared/route-skeleton";

export const Route = createFileRoute("/admin/calendar")({
  loader: async ({ context }) => {
    // Same initial month + "services" tab the page component starts with.
    const { startTime, endTime } = monthGridRange(new Date());
    await Promise.allSettled([
      context.queryClient.ensureQueryData(
        convexQuery(api.calendar.booking.getCalendarBookings, {
          startTime,
          endTime,
          tab: "services",
        }),
      ),
      context.queryClient.ensureQueryData(
        convexQuery(api.calendar.booking.getCalendarFrame, {}),
      ),
    ]);
  },
  head: () => ({
    meta: [{ title: "Calendar · FabLab Admin" }],
  }),
  pendingComponent: AdminRouteSkeleton,
  pendingMs: 0,
  pendingMinMs: 200,
  component: AdminCalendarPage,
});
