import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import * as React from "react";
import type { DayButtonProps } from "react-day-picker";
import { PageHeader } from "@/components/admin/shared/page-header";
import { ErrorState } from "@/components/admin/shared/states";
import { Calendar, CalendarDayButton } from "@/components/ui/calendar";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { bookingTypeColor, workshopAccent } from "@/lib/type-colors";
import { CalendarDaySheet, resolveItemKind } from "./calendar-day-sheet";
import { CalendarLegend } from "./calendar-legend";
import type { CalendarItemLike, FrameServiceLike } from "./calendar-utils";
import {
  dayKey,
  errorMessage,
  isAvailableSlot,
  isRedactedSlot,
  itemsForDay,
  monthGridRange,
} from "./calendar-utils";

type CalendarTab = "services" | "resources";

export function AdminCalendarPage() {
  const today = React.useMemo(() => new Date(), []);
  const [month, setMonth] = React.useState<Date>(today);
  const [selectedDay, setSelectedDay] = React.useState<Date | undefined>(today);
  const [sheetOpen, setSheetOpen] = React.useState(false);
  const [tab, setTab] = React.useState<CalendarTab>("services");

  const { startTime, endTime } = React.useMemo(
    () => monthGridRange(month),
    [month],
  );

  const bookingsQuery = useQuery(
    convexQuery(api.calendar.booking.getCalendarBookings, {
      startTime,
      endTime,
      tab,
    }),
  );
  const frameQuery = useQuery(
    convexQuery(api.calendar.booking.getCalendarFrame, {}),
  );
  const profileQuery = useQuery(
    convexQuery(api.identity.profiles.getMyProfile, {}),
  );
  const viewerOrgRole = profileQuery.data?.orgRole ?? null;

  const items = React.useMemo<CalendarItemLike[]>(
    () => bookingsQuery.data ?? [],
    [bookingsQuery.data],
  );

  const serviceById = React.useMemo(() => {
    const map = new Map<string, FrameServiceLike>();
    for (const service of frameQuery.data?.services ?? []) {
      map.set(service._id, service);
    }
    return map;
  }, [frameQuery.data]);

  // Up to three type-colored dots per day cell, derived from the items that
  // overlap each day of the visible grid.
  const dotsByDay = React.useMemo(() => {
    const map = new Map<string, string[]>();
    const gridStart = new Date(startTime);
    for (let offset = 0; offset < 42; offset += 1) {
      const day = new Date(gridStart);
      day.setDate(gridStart.getDate() + offset);
      const hexes: string[] = [];
      for (const item of itemsForDay(items, day)) {
        let hex: string;
        if (isRedactedSlot(item)) {
          hex = "var(--muted-foreground)";
        } else if (isAvailableSlot(item)) {
          const service = item.serviceId
            ? serviceById.get(item.serviceId)
            : undefined;
          hex = workshopAccent(service?.slug ?? item.serviceId).hex;
        } else {
          hex = bookingTypeColor(
            resolveItemKind(item, tab, serviceById) ?? "WORKSHOP",
          ).hex;
        }
        if (!hexes.includes(hex) && hexes.length < 3) hexes.push(hex);
      }
      if (hexes.length > 0) map.set(dayKey(day), hexes);
    }
    return map;
  }, [items, serviceById, startTime, tab]);

  const DayButtonWithDots = React.useCallback(
    (props: DayButtonProps) => {
      const { children, day, modifiers, ...rest } = props;
      const dots = dotsByDay.get(dayKey(day.date)) ?? [];
      const count = itemsForDay(items, day.date).length;
      return (
        <CalendarDayButton
          day={day}
          modifiers={modifiers}
          aria-label={
            count > 0
              ? `${day.date.toLocaleDateString("en-PH", { dateStyle: "full" })} — ${count} item${count === 1 ? "" : "s"}`
              : undefined
          }
          {...rest}
        >
          {children}
          {dots.length > 0 ? (
            <span
              aria-hidden
              className="absolute bottom-1 left-1/2 flex -translate-x-1/2 gap-0.5"
            >
              {dots.map((hex) => (
                <span
                  key={hex}
                  className="size-1.5 rounded-full"
                  style={{ backgroundColor: hex }}
                />
              ))}
            </span>
          ) : null}
        </CalendarDayButton>
      );
    },
    [dotsByDay, items],
  );

  const selectedItems = React.useMemo(
    () => (selectedDay ? itemsForDay(items, selectedDay) : []),
    [items, selectedDay],
  );

  const roleNote =
    tab === "services" && viewerOrgRole === "staff"
      ? "Showing bookings assigned to you"
      : tab === "services" &&
          (viewerOrgRole === "owner" || viewerOrgRole === "admin")
        ? "Showing all bookings"
        : null;

  const meta = bookingsQuery.isPending
    ? "Loading the month…"
    : `${items.length} item${items.length === 1 ? "" : "s"} in view${roleNote ? ` · ${roleNote}` : ""}`;

  return (
    <div className="mx-auto w-full max-w-6xl py-2 sm:py-4">
      <PageHeader
        title="Calendar"
        description="Bookings and sessions across the month. Select a day to see its schedule."
        meta={meta}
        actions={
          <Tabs
            value={tab}
            onValueChange={(value) => setTab(value as CalendarTab)}
          >
            <TabsList>
              <TabsTrigger value="services">Services</TabsTrigger>
              <TabsTrigger value="resources">Resources</TabsTrigger>
            </TabsList>
          </Tabs>
        }
      />

      {bookingsQuery.isError ? (
        <ErrorState
          title="Couldn’t load the calendar"
          message={errorMessage(bookingsQuery.error)}
          onRetry={() => void bookingsQuery.refetch()}
          className="mb-4"
        />
      ) : null}

      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_300px]">
        <Card>
          <CardContent className="flex justify-center p-1.5 sm:p-3">
            {bookingsQuery.isPending ? (
              <div className="grid w-full gap-3 p-3">
                <Skeleton className="h-10 w-1/2" />
                <Skeleton className="h-72 w-full rounded-xl" />
              </div>
            ) : (
              <Calendar
                mode="single"
                month={month}
                onMonthChange={setMonth}
                selected={selectedDay}
                onSelect={(date) => {
                  setSelectedDay(date);
                  if (date) setSheetOpen(true);
                }}
                components={{ DayButton: DayButtonWithDots }}
                className="w-full [&_[data-slot=calendar]]:w-full"
              />
            )}
          </CardContent>
        </Card>

        <CalendarLegend
          services={frameQuery.data?.services}
          resources={frameQuery.data?.resources}
          isPending={frameQuery.isPending}
          error={frameQuery.error}
        />
      </div>

      <CalendarDaySheet
        open={sheetOpen}
        onOpenChange={setSheetOpen}
        day={selectedDay}
        items={selectedItems}
        tab={tab}
        serviceById={serviceById}
      />
    </div>
  );
}
