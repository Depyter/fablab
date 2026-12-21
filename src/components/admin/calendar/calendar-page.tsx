import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import * as React from "react";
import type { DayButtonProps } from "react-day-picker";
import { Button } from "@/components/ui/button";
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
      return (
        <CalendarDayButton day={day} modifiers={modifiers} {...rest}>
          {children}
          {dots.length > 0 ? (
            <span
              aria-hidden
              className="absolute bottom-1 left-1/2 flex -translate-x-1/2 gap-0.5"
            >
              {dots.map((hex) => (
                <span
                  key={hex}
                  className="size-1 rounded-full"
                  style={{ backgroundColor: hex }}
                />
              ))}
            </span>
          ) : null}
        </CalendarDayButton>
      );
    },
    [dotsByDay],
  );

  const selectedItems = React.useMemo(
    () => (selectedDay ? itemsForDay(items, selectedDay) : []),
    [items, selectedDay],
  );

  return (
    <div className="mx-auto w-full max-w-6xl px-4 py-8 sm:px-6">
      <header className="mb-6 flex flex-wrap items-end justify-between gap-3">
        <div className="grid gap-1">
          <p className="font-mono text-[11px] tracking-widest text-muted-foreground uppercase">
            Admin · Schedule
          </p>
          <h1 className="text-2xl font-medium tracking-tight">Calendar</h1>
          <p className="text-sm text-muted-foreground">
            {bookingsQuery.isPending
              ? "Loading the month…"
              : `${items.length} item${items.length === 1 ? "" : "s"} in view`}
          </p>
          {tab === "services" && viewerOrgRole === "staff" ? (
            <p className="text-sm text-muted-foreground">
              Showing bookings assigned to you
            </p>
          ) : tab === "services" &&
            (viewerOrgRole === "owner" || viewerOrgRole === "admin") ? (
            <p className="text-sm text-muted-foreground">
              Showing all bookings
            </p>
          ) : null}
        </div>
        <Tabs
          value={tab}
          onValueChange={(value) => setTab(value as CalendarTab)}
        >
          <TabsList>
            <TabsTrigger value="services">Services</TabsTrigger>
            <TabsTrigger value="resources">Resources</TabsTrigger>
          </TabsList>
        </Tabs>
      </header>

      <div className="grid items-start gap-4 lg:grid-cols-[1fr_300px]">
        <Card className="rounded-2xl">
          <CardContent className="flex justify-center pt-2 pb-4">
            {bookingsQuery.isPending ? (
              <div className="grid w-full max-w-md gap-3 p-3">
                <Skeleton className="h-8 w-1/2" />
                <Skeleton className="h-64 w-full" />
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

        <div className="grid gap-4">
          {bookingsQuery.error ? (
            <Card className="rounded-2xl">
              <CardContent className="grid gap-3 pt-4">
                <p className="text-sm text-muted-foreground">
                  {errorMessage(bookingsQuery.error)}
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  className="w-fit"
                  onClick={() => void bookingsQuery.refetch()}
                >
                  Retry
                </Button>
              </CardContent>
            </Card>
          ) : null}
          <CalendarLegend
            services={frameQuery.data?.services}
            resources={frameQuery.data?.resources}
            isPending={frameQuery.isPending}
            error={frameQuery.error}
          />
        </div>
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
