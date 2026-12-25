// Bookings queue: staff-wide list with status filter chips and a
// client-side title/participant search. Rows link to the booking detail.
import { api } from "@convex/_generated/api";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { ChevronRight, Search, X } from "lucide-react";
import { useMemo, useState } from "react";
import {
  BookingStatusPill,
  BookingTypeBadge,
} from "@/components/admin/shared/badges";
import { formatDateTime, formatPHP } from "@/components/admin/shared/format";
import { PageHeader } from "@/components/admin/shared/page-header";
import { EmptyState, ErrorState } from "@/components/admin/shared/states";
import { Button } from "@/components/ui/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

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

function FilterChip({
  label,
  active,
  onClick,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "inline-flex h-11 items-center rounded-full border px-3.5 text-[13px] leading-none font-medium whitespace-nowrap transition-colors sm:h-8 sm:px-3",
        active
          ? "border-foreground bg-foreground text-background hover:border-foreground hover:bg-foreground"
          : "border-input bg-card text-foreground hover:border-foreground/40 hover:bg-muted",
      )}
    >
      {label}
    </button>
  );
}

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

  const participantName = (participantProfileId: string): string =>
    nameByProfileId.get(participantProfileId) ??
    (membersQuery.data ? "Former member" : "—");

  const filterLabel =
    STATUS_FILTERS.find((item) => item.value === filter)?.label ?? "All";
  const hasActiveFilter = filter !== "all" || search.trim() !== "";

  const meta = bookingsQuery.isPending
    ? "Loading bookings…"
    : `${visibleBookings.length} booking${visibleBookings.length === 1 ? "" : "s"} shown${filter !== "all" ? ` · ${filterLabel}` : ""}`;

  const clearFilters = () => {
    setFilter("all");
    setSearch("");
  };

  return (
    <div className="mx-auto w-full max-w-6xl py-2 sm:py-4">
      <PageHeader
        title="Bookings"
        description="Review, approve, and track every booking in the lab."
        meta={meta}
      />

      <div className="mb-4 grid gap-3">
        <fieldset className="min-w-0">
          <legend className="sr-only">Filter bookings by status</legend>
          <div className="flex flex-wrap gap-2">
            {STATUS_FILTERS.map((item) => (
              <FilterChip
                key={item.value}
                label={item.label}
                active={filter === item.value}
                onClick={() => setFilter(item.value)}
              />
            ))}
          </div>
        </fieldset>
        <div className="w-full sm:max-w-sm">
          <InputGroup>
            <InputGroupAddon>
              <Search aria-hidden="true" />
            </InputGroupAddon>
            <InputGroupInput
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search title or participant…"
              aria-label="Search bookings"
            />
            {search ? (
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  size="icon-xs"
                  aria-label="Clear search"
                  onClick={() => setSearch("")}
                >
                  <X aria-hidden="true" />
                </InputGroupButton>
              </InputGroupAddon>
            ) : null}
          </InputGroup>
        </div>
      </div>

      <section aria-label="Bookings list" aria-live="polite">
        {bookingsQuery.isPending ? (
          <div className="overflow-hidden rounded-[1.25rem] border border-border bg-card">
            <div className="grid gap-3 p-4 sm:p-5">
              <Skeleton className="h-14 rounded-xl" />
              <Skeleton className="h-14 rounded-xl" />
              <Skeleton className="h-14 rounded-xl" />
              <Skeleton className="h-14 rounded-xl" />
            </div>
          </div>
        ) : bookingsQuery.isError ? (
          <ErrorState
            title="Couldn’t load bookings"
            message={
              bookingsQuery.error instanceof Error
                ? bookingsQuery.error.message
                : "Please try again."
            }
            onRetry={() => void bookingsQuery.refetch()}
          />
        ) : visibleBookings.length === 0 ? (
          <div className="overflow-hidden rounded-[1.25rem] border border-border bg-card">
            <EmptyState
              title={
                search.trim()
                  ? "No bookings match your search"
                  : "No bookings here yet"
              }
              description={
                search.trim()
                  ? "Try a different search, or clear the status filter."
                  : filter === "all"
                    ? "New bookings will show up here as they come in."
                    : "Bookings in this status will show up here."
              }
              action={
                hasActiveFilter ? (
                  <Button variant="outline" onClick={clearFilters}>
                    Clear filters
                  </Button>
                ) : undefined
              }
            />
          </div>
        ) : (
          <div className="overflow-hidden rounded-[1.25rem] border border-border bg-card">
            {/* Mobile: stacked list rows */}
            <ul className="divide-y divide-border md:hidden">
              {visibleBookings.map((booking) => (
                <li key={booking._id}>
                  <Link
                    to="/admin/bookings/$bookingId"
                    params={{ bookingId: booking._id }}
                    className="flex min-h-11 items-start gap-3 px-4 py-4 transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block font-medium text-foreground">
                        {booking.title}
                      </span>
                      <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        <BookingTypeBadge kind={booking.kind} />
                        <BookingStatusPill status={booking.status} />
                      </span>
                      <span className="mt-2 block text-[13px] text-muted-foreground">
                        {participantName(booking.participantProfileId)} ·{" "}
                        {formatDateTime(
                          booking.createdAt ?? booking._creationTime,
                        )}
                      </span>
                      <span className="mt-1 block text-sm font-medium text-foreground tabular-nums">
                        {formatPHP(booking.totalCents)}
                      </span>
                    </span>
                    <ChevronRight
                      aria-hidden="true"
                      className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                    />
                  </Link>
                </li>
              ))}
            </ul>

            {/* Desktop: table */}
            <div className="hidden md:block">
              <table className="w-full text-sm">
                <caption className="sr-only">
                  Bookings, filter: {filterLabel}
                </caption>
                <thead>
                  <tr className="border-b border-border text-left">
                    <th
                      scope="col"
                      className="px-4 py-3 text-xs font-semibold text-muted-foreground"
                    >
                      Booking
                    </th>
                    <th
                      scope="col"
                      className="px-4 py-3 text-xs font-semibold text-muted-foreground"
                    >
                      Participant
                    </th>
                    <th
                      scope="col"
                      className="px-4 py-3 text-xs font-semibold text-muted-foreground"
                    >
                      Created
                    </th>
                    <th
                      scope="col"
                      className="px-4 py-3 text-right text-xs font-semibold text-muted-foreground"
                    >
                      Total
                    </th>
                    <th
                      scope="col"
                      className="px-4 py-3 text-xs font-semibold text-muted-foreground"
                    >
                      Status
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {visibleBookings.map((booking) => (
                    <tr
                      key={booking._id}
                      onClick={() =>
                        void navigate({
                          to: "/admin/bookings/$bookingId",
                          params: { bookingId: booking._id },
                        })
                      }
                      className="cursor-pointer border-b border-border transition-colors last:border-b-0 hover:bg-muted/50"
                    >
                      <td className="px-4 py-3.5">
                        <Link
                          to="/admin/bookings/$bookingId"
                          params={{ bookingId: booking._id }}
                          onClick={(event) => event.stopPropagation()}
                          className="rounded-sm font-medium text-foreground underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:outline-none"
                        >
                          {booking.title}
                        </Link>
                        <div className="mt-1">
                          <BookingTypeBadge kind={booking.kind} />
                        </div>
                      </td>
                      <td className="px-4 py-3.5 text-muted-foreground">
                        {participantName(booking.participantProfileId)}
                      </td>
                      <td className="px-4 py-3.5 whitespace-nowrap text-muted-foreground">
                        {formatDateTime(
                          booking.createdAt ?? booking._creationTime,
                        )}
                      </td>
                      <td className="px-4 py-3.5 text-right font-medium tabular-nums">
                        {formatPHP(booking.totalCents)}
                      </td>
                      <td className="px-4 py-3.5">
                        <BookingStatusPill status={booking.status} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
