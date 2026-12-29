import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { AdminCalendarPage } from "@/components/admin/calendar/calendar-page";
import { weekRange } from "@/components/admin/calendar/calendar-utils";
import { AdminRouteSkeleton } from "@/components/admin/shared/route-skeleton";

export const Route = createFileRoute("/admin/calendar")({
  loader: async ({ context }) => {
    // Same initial week + "services" tab the page component starts with.
    // Fetch the frame first so its organization `timeZone` can bound the
    // prefetched week in the org zone; if the frame fails, fall back to
    // the browser-local week (the page recomputes once data arrives) and
    // never fail the loader, matching the previous allSettled behavior.
    let timeZone: string | undefined;
    try {
      const frame = await context.queryClient.query({
        ...convexQuery(api.calendar.booking.getCalendarFrame, {}),
        staleTime: "static",
      });
      timeZone = frame.timeZone;
    } catch {
      timeZone = undefined;
    }
    const { startTime, endTime } = weekRange(new Date(), timeZone);
    await Promise.allSettled([
      context.queryClient.query({
        ...convexQuery(api.calendar.booking.getCalendarBookings, {
          startTime,
          endTime,
          tab: "services",
        }),
        staleTime: "static",
      }),
      context.queryClient.query({
        ...convexQuery(api.calendar.booking.getCalendarFrame, {}),
        staleTime: "static",
      }),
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
