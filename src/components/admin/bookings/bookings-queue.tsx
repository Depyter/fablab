// Bookings queue: staff-wide list with status filter tabs and a
// client-side title/participant search. Rows link to the booking detail.
import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Search } from "lucide-react";
import { useMemo, useState } from "react";
import {
  BookingStatusPill,
  BookingTypeBadge,
} from "@/components/admin/shared/badges";
import { formatDateTime, formatPHP } from "@/components/admin/shared/format";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";

const STATUS_FILTERS = [
  { value: "all", label: "All" },
  { value: "pending", label: "Pending" },
  { value: "approved", label: "Approved" },
  { value: "completed", label: "Completed" },
  { value: "paid", label: "Paid" },
  { value: "cancelled", label: "Cancelled" },
  { value: "rejected", label: "Rejected" },
  { value: "claimed", label: "Claimed" },
] as const;

type StatusFilter = (typeof STATUS_FILTERS)[number]["value"];

export function BookingsQueue() {
  const navigate = useNavigate();
  const [filter, setFilter] = useState<StatusFilter>("all");
  const [search, setSearch] = useState("");

  const bookingsQuery = useQuery(
    convexQuery(
      api.bookings.bookings.listBookings,
      filter === "all" ? {} : { status: filter },
    ),
  );
  const membersQuery = useQuery(
    convexQuery(api.identity.memberships.listMembers, {}),
  );

  const nameByProfileId = useMemo(() => {
    const map = new Map<string, string>();
    for (const member of membersQuery.data ?? []) {
      map.set(member.userProfileId, member.name);
    }
    return map;
  }, [membersQuery.data]);

  const visibleBookings = useMemo(() => {
    const bookings = bookingsQuery.data ?? [];
    const query = search.trim().toLowerCase();
    if (!query) return bookings;
    return bookings.filter((booking) => {
      const participantName =
        nameByProfileId.get(booking.participantProfileId) ?? "";
      return (
        booking.title.toLowerCase().includes(query) ||
        participantName.toLowerCase().includes(query)
      );
    });
  }, [bookingsQuery.data, nameByProfileId, search]);

  return (
    <div className="grid gap-6">
      <header className="grid gap-1">
        <h1 className="text-3xl font-medium tracking-tight">Bookings</h1>
        <p className="font-mono text-[11px] tracking-widest text-muted-foreground">
          MAIN LAB · QUEUE
          {bookingsQuery.data ? ` · ${visibleBookings.length} SHOWN` : ""}
        </p>
      </header>

      <div className="flex flex-wrap items-center gap-3">
        <Tabs
          value={filter}
          onValueChange={(value) => setFilter(value as StatusFilter)}
          className="min-w-0"
        >
          <TabsList className="group-data-horizontal/tabs:h-auto h-auto flex-wrap justify-start">
            {STATUS_FILTERS.map((item) => (
              <TabsTrigger key={item.value} value={item.value}>
                {item.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <div className="relative ml-auto w-full max-w-xs">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search title or participant…"
            aria-label="Search bookings"
            className="pl-9"
          />
        </div>
      </div>

      {bookingsQuery.isPending ? (
        <Card className="rounded-2xl">
          <CardContent className="grid gap-3 px-4 py-4">
            <Skeleton className="h-12 rounded-xl" />
            <Skeleton className="h-12 rounded-xl" />
            <Skeleton className="h-12 rounded-xl" />
            <Skeleton className="h-12 rounded-xl" />
          </CardContent>
        </Card>
      ) : bookingsQuery.isError ? (
        <Card className="rounded-2xl border-destructive/40">
          <CardContent className="grid gap-3 px-4 py-6">
            <p className="font-medium text-destructive">
              Couldn&apos;t load bookings.
            </p>
            <p className="text-sm text-muted-foreground">
              {bookingsQuery.error instanceof Error
                ? bookingsQuery.error.message
                : "Please try again."}
            </p>
            <div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  void bookingsQuery.refetch();
                }}
              >
                Try again
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : visibleBookings.length === 0 ? (
        <Card className="rounded-2xl">
          <CardContent className="px-4 py-10 text-center">
            <p className="font-medium">No bookings match.</p>
            <p className="mt-1 text-sm text-muted-foreground">
              {search.trim()
                ? "Try a different search, or clear the status filter."
                : "Bookings in this status will show up here."}
            </p>
          </CardContent>
        </Card>
      ) : (
        <Card className="overflow-hidden rounded-2xl">
          <div className="relative">
            <div className="overflow-x-auto">
              <table className="w-full min-w-160 text-sm">
                <thead>
                  <tr className="border-b border-border text-left">
                    <th className="px-4 py-3 font-mono text-[11px] font-medium tracking-wide text-muted-foreground">
                      BOOKING
                    </th>
                    <th className="px-4 py-3 font-mono text-[11px] font-medium tracking-wide text-muted-foreground">
                      PARTICIPANT
                    </th>
                    <th className="px-4 py-3 font-mono text-[11px] font-medium tracking-wide text-muted-foreground">
                      CREATED
                    </th>
                    <th className="px-4 py-3 text-right font-mono text-[11px] font-medium tracking-wide text-muted-foreground">
                      TOTAL
                    </th>
                    <th className="px-4 py-3 font-mono text-[11px] font-medium tracking-wide text-muted-foreground">
                      STATUS
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {visibleBookings.map((booking) => (
                    <tr
                      key={booking._id}
                      className="cursor-pointer border-b border-border transition-colors last:border-b-0 hover:bg-muted/50"
                      onClick={() => {
                        void navigate({
                          to: "/admin/bookings/$bookingId",
                          params: { bookingId: booking._id },
                        });
                      }}
                    >
                      <td className="px-4 py-3">
                        <Link
                          to="/admin/bookings/$bookingId"
                          params={{ bookingId: booking._id }}
                          className="font-medium hover:underline"
                          onClick={(event) => event.stopPropagation()}
                        >
                          {booking.title}
                        </Link>
                        <div className="mt-1">
                          <BookingTypeBadge kind={booking.kind} />
                        </div>
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">
                        <span title={booking.participantProfileId}>
                          {nameByProfileId.get(booking.participantProfileId) ??
                            (membersQuery.data ? "Former member" : "—")}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-muted-foreground">
                        {formatDateTime(
                          booking.createdAt ?? booking._creationTime,
                        )}
                      </td>
                      <td className="px-4 py-3 text-right font-medium tabular-nums">
                        {formatPHP(booking.totalCents)}
                      </td>
                      <td className="px-4 py-3">
                        <BookingStatusPill status={booking.status} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 right-0 w-10 bg-gradient-to-l from-card to-transparent sm:hidden"
            />
          </div>
        </Card>
      )}
    </div>
  );
}
