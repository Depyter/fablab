import { api } from "@convex/_generated/api";
import { createFileRoute } from "@tanstack/react-router";
import { AdminCalendarPage } from "@/components/admin/calendar/calendar-page";
import { weekRange } from "@/components/admin/calendar/calendar-utils";
import { pendingRoute, prefetchStatic } from "./-queries";
export const Route = createFileRoute("/admin/calendar")({
  loader: async ({ context }) => {
    // Same initial week + "services" tab the page component starts with.
    // Fetch the frame first so its organization `timeZone` can bound the
    // prefetched week in the org zone; if the frame fails, fall back to
    // the browser-local week (the page recomputes once data arrives).
    let timeZone: string | undefined;
    try {
      const frame = await prefetchStatic(
        context,
        api.calendar.queries.getCalendarFrame,
        {},
      );
      timeZone = frame.timeZone;
    } catch {
      timeZone = undefined;
    }
    const { startTime, endTime } = weekRange(new Date(), timeZone);
    await Promise.allSettled([
      prefetchStatic(context, api.calendar.queries.getCalendarBookings, {
        startTime,
        endTime,
        tab: "services",
      }),
    ]);
  },
  head: () => ({ meta: [{ title: "Calendar · FabLab Admin" }] }),
  ...pendingRoute,
  component: AdminCalendarPage,
});
