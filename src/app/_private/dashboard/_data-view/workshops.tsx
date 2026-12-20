import { api } from "@convex/_generated/api";
import type { Id } from "@convex/_generated/dataModel";
import { convexQuery } from "@convex-dev/react-query";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import type { FunctionReturnType } from "convex/server";
import {
  Calendar,
  ChevronDown,
  ChevronUp,
  Clock,
  Edit,
  FolderOpen,
  PackageOpen,
  Plus,
  Users,
} from "lucide-react";
import type * as React from "react";
import { useCallback, useMemo, useState } from "react";
import {
  BrandCard,
  BrandSkeleton,
  CapacityBar,
  GridBackground,
} from "@/components/brand/primitives";
import { DataViewPageHeader } from "@/components/manage/data-view-page-header";
import { ProjectDetails } from "@/components/projects/project-details";
import { useProfile } from "@/components/sidebar/profile-context";
import { Button } from "@/components/ui/button";
import { AddSessionDialog } from "@/components/workshops/add-session-dialog";
import { EditSessionDialog } from "@/components/workshops/edit-session-dialog";
import { WorkshopAttendeeRow } from "@/components/workshops/workshop-attendee-row";
import {
  formatLabDate,
  formatLabTime,
  getLabDayStartTimestamp,
} from "@/lib/lab-time";
import { cn } from "@/lib/utils";

export const Route = createFileRoute(
  "/_private/dashboard/_data-view/workshops",
)({
  component: RouteComponent,
  loader: (opts) => {
    opts.context.queryClient.prefetchQuery(
      convexQuery(api.events.occurrences.listUpcomingOccurrences, {}),
    );
    opts.context.queryClient.prefetchQuery(
      convexQuery(api.events.workshopEvents.listWorkshopEvents, {
        status: "all",
      }),
    );
    opts.context.queryClient.prefetchQuery(
      convexQuery(api.events.eventTypes.listEventTypes),
    );
    opts.context.queryClient.prefetchQuery(
      convexQuery(api.catalog.priceBooks.listPriceBooks),
    );
  },
});

function RouteComponent() {
  const { profile } = useProfile();
  const isClient = profile?.role === "client";

  const [activeTab, setActiveTab] = useState<Tab>("upcoming");
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [preselectedServiceId, setPreselectedServiceId] = useState<
    string | undefined
  >(undefined);
  const [selectedProjectId, setSelectedProjectId] =
    useState<Id<"bookings"> | null>(null);
  const [editSessionOpen, setEditSessionOpen] = useState(false);
  const [selectedSession, setSelectedSession] = useState<{
    _id: string;
    serviceId: string;
    date: number;
    startTime: number;
    endTime: number;
    maxSlots: number;
    usedUpSlots: number;
    resources?: string[];
    availableMaterials?: string[];
  } | null>(null);

  // ── Data ──────────────────────────────────────────────────────────────
  const { data: upcomingSessions, isPending: isUpcomingSessionsPending } =
    useQuery(convexQuery(api.events.occurrences.listUpcomingOccurrences, {}));

  const { data: workshopEvents, isPending: isWorkshopEventsPending } = useQuery(
    convexQuery(api.events.workshopEvents.listWorkshopEvents, {
      status: "all",
    }),
  );

  const { data: eventTypes, isPending: isServicesPending } = useQuery(
    convexQuery(api.events.eventTypes.listEventTypes),
  );
  const { data: priceBooks, isPending: isPriceBooksPending } = useQuery(
    convexQuery(api.catalog.priceBooks.listPriceBooks),
  );

  const workshopServices = useMemo(() => {
    const booksById = new Map(
      (priceBooks ?? []).map((book) => [book._id, book]),
    );
    return (eventTypes ?? [])
      .filter((eventType) => {
        if (!eventType.priceBookId) return true;
        const book = booksById.get(eventType.priceBookId);
        if (!book) return false;
        const baseItem =
          book.items.find((item) => item.variantName === undefined) ??
          book.items[0];
        return !baseItem || baseItem.kind === "flat";
      })
      .map((eventType) => ({
        _id: eventType._id,
        name: eventType.name,
        slug: eventType.slug,
        description: eventType.description,
        imageUrls: [] as Array<string>,
      }));
  }, [eventTypes, priceBooks]);

  const upcomingEvents = useMemo(
    () => workshopEvents?.upcoming ?? [],
    [workshopEvents],
  );
  const pastEvents = useMemo(
    () => workshopEvents?.past ?? [],
    [workshopEvents],
  );

  // Build a map of serviceId → upcoming sessions for the "All workshops" tab
  const sessionsByService = useMemo(() => {
    const map = new Map<string, SessionWithService[]>();
    if (upcomingSessions) {
      for (const occurrence of upcomingSessions) {
        const session: SessionWithService = {
          _id: occurrence._id,
          serviceId: occurrence.eventTypeId,
          date: getLabDayStartTimestamp(occurrence.startsAt),
          startTime: occurrence.startsAt,
          endTime: occurrence.endsAt,
          maxSlots: occurrence.capacity,
          usedUpSlots: occurrence.registeredCount,
          status: occurrence.status,
          resources: occurrence.resourceIds,
          availableMaterials: occurrence.materialIds,
          serviceName: occurrence.eventTypeName,
          serviceSlug: "",
        };
        const list = map.get(session.serviceId) ?? [];
        list.push(session);
        map.set(session.serviceId, list);
      }
    }
    return map;
  }, [upcomingSessions]);

  // ── Loading state ─────────────────────────────────────────────────────
  const isLoading =
    isUpcomingSessionsPending ||
    isWorkshopEventsPending ||
    isServicesPending ||
    isPriceBooksPending;

  // ── Handlers ──────────────────────────────────────────────────────────
  const openAddSession = useCallback((serviceId?: string) => {
    setPreselectedServiceId(serviceId);
    setAddDialogOpen(true);
  }, []);

  const handleDialogOpenChange = useCallback((open: boolean) => {
    setAddDialogOpen(open);
    if (!open) {
      setPreselectedServiceId(undefined);
    }
  }, []);

  // ── Render ────────────────────────────────────────────────────────────
  return (
    <div className="relative flex h-full min-h-0 w-full min-w-0 flex-1 flex-col bg-background">
      <GridBackground />

      <div className="relative z-10 flex flex-1 flex-col overflow-hidden">
        {/* ── Header / Topbar ─────────────────────────────────────────── */}
        <DataViewPageHeader hideBorder>
          {/* Tabs */}
          <div className="flex shrink-0 gap-1 border-2 border-black bg-white p-0.5 shadow-[2px_2px_0_0_#000]">
            <TabButton
              active={activeTab === "upcoming"}
              onClick={() => setActiveTab("upcoming")}
              count={upcomingSessions?.length ?? 0}
            >
              Upcoming
            </TabButton>
            <TabButton
              active={activeTab === "all"}
              onClick={() => setActiveTab("all")}
              count={workshopServices.length}
            >
              All Workshops
            </TabButton>
          </div>

          {/* Spacer */}
          <div className="flex-1" />

          {/* Action buttons */}
          {!isClient && (
            <div className="flex shrink-0 items-center gap-2">
              <Link to="/dashboard/workshops/add">
                <Button className="inline-flex h-8 items-center gap-1.5 border-2 border-black bg-fab-teal px-3 text-[10px] font-black uppercase tracking-wider text-white shadow-[2px_2px_0_0_#000] transition-all hover:translate-x-1 hover:translate-y-1 hover:shadow-none">
                  <Plus className="h-3.5 w-3.5" strokeWidth={3} />
                  Add Workshop
                </Button>
              </Link>
              <Button
                onClick={() => openAddSession()}
                className="inline-flex h-8 items-center gap-1.5 border-2 border-black bg-white px-3 text-[10px] font-black uppercase tracking-wider text-black shadow-[2px_2px_0_0_#000] transition-all hover:translate-x-1 hover:translate-y-1 hover:shadow-none"
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={3} />
                Add Session
              </Button>
            </div>
          )}
        </DataViewPageHeader>

        {/* ── Content area ────────────────────────────────────────────── */}
        <div className="flex-1 overflow-y-auto">
          <div className="mx-auto max-w-5xl px-4 py-8 sm:px-6 lg:px-8">
            {isLoading ? (
              <div className="space-y-4">
                {LOADING_SKELETON_KEYS.map((key) => (
                  <BrandSkeleton key={key} className="h-20" />
                ))}
              </div>
            ) : activeTab === "upcoming" ? (
              <UpcomingTab
                upcomingEvents={upcomingEvents}
                pastEvents={pastEvents}
                readOnly={isClient}
                onOpenProjectDetails={(projectId) =>
                  setSelectedProjectId(projectId as Id<"bookings">)
                }
                onEditSession={(raw) => {
                  const event = raw as WorkshopEvent & {
                    sessionId: string;
                    resources?: Array<{ _id: string; name: string }>;
                    availableMaterials?: Array<{ _id: string; name: string }>;
                  };
                  setSelectedSession({
                    _id: event.sessionId,
                    serviceId: event.serviceId,
                    date: event.date,
                    startTime: event.startTime,
                    endTime: event.endTime,
                    maxSlots: event.maxSlots,
                    usedUpSlots: event.usedSlots,
                    resources: event.resources?.map((r) => r._id) ?? [],
                    availableMaterials:
                      event.availableMaterials?.map((m) => m._id) ?? [],
                  });
                  setEditSessionOpen(true);
                }}
              />
            ) : (
              <AllWorkshopsTab
                services={workshopServices}
                sessionsByService={sessionsByService}
                readOnly={isClient}
                onAddSession={openAddSession}
              />
            )}
          </div>
        </div>
      </div>

      {/* Project Details Dialog */}
      <ProjectDetails
        projectId={selectedProjectId as Id<"bookings"> | undefined}
        open={selectedProjectId !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedProjectId(null);
        }}
        hideTrigger
      />

      {/* Edit Session Dialog */}
      {selectedSession && (
        <EditSessionDialog
          open={editSessionOpen}
          onOpenChange={(open) => {
            setEditSessionOpen(open);
            if (!open) setSelectedSession(null);
          }}
          session={selectedSession}
        />
      )}

      {/* Add Session Dialog */}
      <AddSessionDialog
        open={addDialogOpen}
        onOpenChange={handleDialogOpenChange}
        preselectedServiceId={preselectedServiceId}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Workshop event type (from getWorkshopEvents)
// ---------------------------------------------------------------------------

type WorkshopEvent = NonNullable<
  FunctionReturnType<typeof api.events.workshopEvents.listWorkshopEvents>
>["upcoming"][number];

// ---------------------------------------------------------------------------
// Expandable Session Card
// ---------------------------------------------------------------------------

function ExpandableSessionCard({
  event,
  readOnly,
  variant = "upcoming",
  onOpenProjectDetails,
  onEditSession,
}: {
  event: WorkshopEvent;
  readOnly: boolean;
  variant?: "upcoming" | "past";
  onOpenProjectDetails?: (projectId: string) => void;
  onEditSession?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div
      className={cn(
        "group border-4 border-black bg-white shadow-[6px_6px_0_0_#000] transition-all",
        variant === "past" ? "opacity-60" : "",
      )}
    >
      {/* Header — clickable to expand */}
      <button
        type="button"
        className="flex w-full items-center gap-4 px-5 py-4 sm:px-6 text-left"
        onClick={() => setExpanded((v) => !v)}
      >
        <ServiceChip
          serviceId={event.serviceId}
          serviceName={event.serviceName}
        />

        <div className="min-w-0 flex-1">
          <h3 className="truncate text-lg font-black uppercase tracking-tighter text-black">
            {event.serviceName}
          </h3>
          <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs font-bold text-black/60">
            <span className="inline-flex items-center gap-1">
              <Calendar
                className="h-3.5 w-3.5 text-fab-amber"
                strokeWidth={2.5}
              />
              {formatLabDate(event.date, {
                weekday: "short",
                month: "short",
                day: "numeric",
                year: "numeric",
              })}
            </span>
            <span className="inline-flex items-center gap-1">
              <Clock className="h-3.5 w-3.5 text-fab-teal" strokeWidth={2.5} />
              {formatLabTime(event.startTime)} – {formatLabTime(event.endTime)}
            </span>
            <span className="inline-flex items-center gap-1">
              <Users
                className="h-3.5 w-3.5 text-fab-magenta"
                strokeWidth={2.5}
              />
              {event.registrationCount}/{event.maxSlots} attendees
            </span>
          </div>
        </div>

        {/* Capacity bar / Past indicator */}
        {variant === "past" ? (
          <span className="hidden shrink-0 sm:inline-flex items-center gap-1 text-xs font-black uppercase tracking-wider text-black/40">
            Completed
          </span>
        ) : (
          <div className="hidden w-36 shrink-0 sm:block">
            <CapacityBar
              usedSlots={event.registrationCount}
              maxSlots={event.maxSlots}
            />
          </div>
        )}

        {/* Edit button */}
        {!readOnly && onEditSession && (
          <Button
            tabIndex={0}
            onClick={(e) => {
              e.stopPropagation();
              onEditSession();
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.stopPropagation();
                onEditSession();
              }
            }}
            className="inline-flex shrink-0 cursor-pointer items-center rounded border-2 border-black bg-fab-amber/10 px-2 py-1 text-[9px] font-black uppercase tracking-wider text-black transition-all hover:bg-fab-amber/20 hover:-translate-x-0.5 hover:-translate-y-0.5 hover:shadow-[2px_2px_0_0_#000] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-black"
          >
            <Edit className="h-3 w-3 inline mr-0.5" strokeWidth={3} />
            Edit
          </Button>
        )}

        {/* Expand toggle */}
        <div className="shrink-0 text-black/30 transition-transform">
          {expanded ? (
            <ChevronUp className="h-5 w-5" strokeWidth={3} />
          ) : (
            <ChevronDown className="h-5 w-5" strokeWidth={3} />
          )}
        </div>
      </button>

      {/* Attendee list — visible when expanded */}
      {expanded && (
        <div className="border-t-4 border-black">
          {event.attendees.length === 0 ? (
            <div className="px-5 py-6 text-center sm:px-6">
              <p className="text-xs font-bold text-black/40">
                No attendees registered yet.
              </p>
            </div>
          ) : (
            <div className="divide-y-2 divide-black/10">
              {event.attendees.map((attendee) => (
                <WorkshopAttendeeRow
                  key={attendee.projectId}
                  attendee={attendee}
                  readOnly={readOnly}
                  onOpenProjectDetails={onOpenProjectDetails}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tab: Upcoming
// ---------------------------------------------------------------------------

function UpcomingTab({
  upcomingEvents,
  pastEvents,
  readOnly,
  onOpenProjectDetails,
  onEditSession,
}: {
  upcomingEvents: WorkshopEvent[];
  pastEvents: WorkshopEvent[];
  readOnly: boolean;
  onOpenProjectDetails?: (projectId: string) => void;
  onEditSession?: (event: WorkshopEvent) => void;
}) {
  if (upcomingEvents.length === 0 && pastEvents.length === 0) {
    return (
      <BrandCard className="px-6 py-16 text-center shadow-[8px_8px_0_0_#000]">
        <div className="flex flex-col items-center justify-center">
          <Calendar
            className="mb-4 h-14 w-14 text-black/20"
            strokeWidth={1.5}
          />
          <h3 className="text-2xl font-black uppercase tracking-tighter text-black">
            No upcoming sessions
          </h3>
          <p className="mt-2 max-w-md text-sm font-bold text-black/50">
            There are no upcoming workshop sessions scheduled. Add a session to
            get started.
          </p>
        </div>
      </BrandCard>
    );
  }

  return (
    <div className="space-y-6">
      {/* Upcoming sessions */}
      {upcomingEvents.length > 0 && (
        <div className="space-y-4">
          {upcomingEvents.map((event) => (
            <ExpandableSessionCard
              key={`${event.serviceId}-${event.startTime}`}
              event={event}
              readOnly={readOnly}
              onOpenProjectDetails={onOpenProjectDetails}
              onEditSession={
                onEditSession ? () => onEditSession(event) : undefined
              }
            />
          ))}
        </div>
      )}

      {/* Past sessions divider */}
      {pastEvents.length > 0 && (
        <>
          <div className="flex items-center gap-3">
            <div className="h-0.5 flex-1 bg-black/20" />
            <span className="shrink-0 text-[10px] font-black uppercase tracking-[0.15em] text-black/40">
              Past sessions
            </span>
            <div className="h-0.5 flex-1 bg-black/20" />
          </div>

          {/* Past sessions at reduced opacity */}
          <div className="space-y-3">
            {pastEvents.map((event) => (
              <ExpandableSessionCard
                key={`${event.serviceId}-${event.startTime}`}
                event={event}
                readOnly
                variant="past"
                onOpenProjectDetails={onOpenProjectDetails}
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tab: All Workshops (grid of service cards with session strips)
// ---------------------------------------------------------------------------

function AllWorkshopsTab({
  services,
  sessionsByService,
  readOnly,
  onAddSession,
}: {
  services: Array<{
    _id: string;
    name: string;
    slug: string;
    description: string;
    imageUrls: string[];
  }>;
  sessionsByService: Map<string, SessionWithService[]>;
  readOnly: boolean;
  onAddSession: (serviceId: string) => void;
}) {
  if (services.length === 0) {
    return (
      <BrandCard className="px-6 py-16 text-center shadow-[8px_8px_0_0_#000]">
        <div className="flex flex-col items-center justify-center">
          <FolderOpen
            className="mb-4 h-14 w-14 text-black/20"
            strokeWidth={1.5}
          />
          <h3 className="text-2xl font-black uppercase tracking-tighter text-black">
            No workshops yet
          </h3>
          <p className="mt-2 max-w-md text-sm font-bold text-black/50">
            Create your first workshop service to make it available for clients
            to book.
          </p>
        </div>
      </BrandCard>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3">
      {services.map((service) => (
        <WorkshopCard
          key={service._id}
          service={service}
          sessions={sessionsByService.get(service._id) ?? []}
          readOnly={readOnly}
          onAddSession={onAddSession}
        />
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Tab = "upcoming" | "all";

/** Session returned by listUpcoming / listPast with attached service info */
type SessionWithService = {
  _id: string;
  serviceId: string;
  date: number;
  startTime: number;
  endTime: number;
  maxSlots: number;
  usedUpSlots: number;
  status: string;
  resources?: string[];
  availableMaterials?: string[];
  serviceName: string;
  serviceSlug: string;
};

// ---------------------------------------------------------------------------
// Chips — colored abbreviation badges for workshop services
// ---------------------------------------------------------------------------

const CHIP_COLORS = [
  { bg: "bg-fab-teal/15", text: "text-fab-teal", ring: "ring-fab-teal/40" },
  { bg: "bg-fab-amber/15", text: "text-fab-amber", ring: "ring-fab-amber/40" },
  {
    bg: "bg-fab-magenta/15",
    text: "text-fab-magenta",
    ring: "ring-fab-magenta/40",
  },
  { bg: "bg-blue-100", text: "text-blue-700", ring: "ring-blue-300" },
  { bg: "bg-purple-100", text: "text-purple-700", ring: "ring-purple-300" },
  { bg: "bg-emerald-100", text: "text-emerald-700", ring: "ring-emerald-300" },
  { bg: "bg-rose-100", text: "text-rose-700", ring: "ring-rose-300" },
  { bg: "bg-cyan-100", text: "text-cyan-700", ring: "ring-cyan-300" },
];

const LOADING_SKELETON_KEYS = [
  "workshop-loading-1",
  "workshop-loading-2",
  "workshop-loading-3",
  "workshop-loading-4",
];

function getServiceColorIndex(serviceId: string) {
  let hash = 0;
  for (let i = 0; i < serviceId.length; i++) {
    hash = (hash * 31 + serviceId.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % CHIP_COLORS.length;
}

function getAbbreviation(name: string) {
  const words = name.trim().split(/\s+/);
  if (words.length >= 2) {
    return words
      .slice(0, 3)
      .map((w) => w[0])
      .join("")
      .toUpperCase();
  }
  // Single word — take first 2-3 characters
  const cleaned = name.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
  return cleaned.slice(0, Math.min(3, cleaned.length));
}

function ServiceChip({
  serviceId,
  serviceName,
}: {
  serviceId: string;
  serviceName: string;
}) {
  const color = CHIP_COLORS[getServiceColorIndex(serviceId)];
  const abbr = getAbbreviation(serviceName);
  return (
    <span
      className={cn(
        "inline-flex h-8 w-8 shrink-0 items-center justify-center border-2 border-black text-[10px] font-black uppercase leading-none ring-1",
        color.bg,
        color.text,
        color.ring,
      )}
      title={serviceName}
    >
      {abbr}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Workshop Card (used in "All workshops" tab)
// ---------------------------------------------------------------------------

function WorkshopCard({
  service,
  sessions,
  readOnly,
  onAddSession,
}: {
  service: {
    _id: string;
    name: string;
    slug: string;
    description: string;
    imageUrls: string[];
  };
  sessions: SessionWithService[];
  readOnly?: boolean;
  onAddSession: (serviceId: string) => void;
}) {
  const activeSessions = sessions.filter((s) => s.status !== "cancelled");
  const upcomingSessions = activeSessions.slice(0, 2);
  const upcomingCount = activeSessions.length;
  const totalCount = sessions.length;

  const editUrl = `/dashboard/workshops/${service.slug}/edit`;

  return (
    <BrandCard className="flex flex-col">
      {/* Cover */}
      {readOnly ? (
        <div className="relative h-36 w-full overflow-hidden bg-black/5">
          {service.imageUrls[0] ? (
            <img
              src={service.imageUrls[0]}
              alt={service.name}
              className="h-full w-full object-cover"
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center bg-fab-amber/10">
              <PackageOpen
                className="h-10 w-10 text-black/20"
                strokeWidth={1.5}
              />
            </div>
          )}
        </div>
      ) : (
        <Link to={editUrl}>
          <div className="relative h-36 w-full overflow-hidden bg-black/5">
            {service.imageUrls[0] ? (
              <img
                src={service.imageUrls[0]}
                alt={service.name}
                className="h-full w-full object-cover"
              />
            ) : (
              <div className="flex h-full w-full items-center justify-center bg-fab-amber/10">
                <PackageOpen
                  className="h-10 w-10 text-black/20"
                  strokeWidth={1.5}
                />
              </div>
            )}
            {/* Edit badge */}
            <span className="absolute top-2.5 right-2.5 inline-flex items-center gap-1 border-2 border-black bg-white px-2 py-1 text-[9px] font-black uppercase tracking-wider shadow-[1px_1px_0_0_#000]">
              <Edit className="h-2.5 w-2.5" strokeWidth={3} />
              Edit
            </span>
          </div>
        </Link>
      )}

      {/* Body */}
      <div className="flex flex-1 flex-col p-4">
        {readOnly ? (
          <h3 className="text-base font-black uppercase tracking-tighter text-black">
            {service.name}
          </h3>
        ) : (
          <Link to={editUrl} className="group">
            <h3 className="text-base font-black uppercase tracking-tighter text-black transition-colors group-hover:text-fab-teal">
              {service.name}
            </h3>
          </Link>
        )}
        {service.description && (
          <p className="mt-1.5 line-clamp-2 text-xs font-bold leading-relaxed text-black/60">
            {service.description}
          </p>
        )}

        {/* Spacer */}
        <div className="flex-1" />

        {/* Stats row */}
        <div className="mt-3 grid grid-cols-2 gap-2">
          <div className="border-2 border-black bg-fab-teal/10 px-2 py-1.5 text-center">
            <p className="text-sm font-black leading-none text-black">
              {upcomingCount}
            </p>
            <p className="mt-0.5 text-[8px] font-bold uppercase tracking-wider text-black/50">
              Upcoming
            </p>
          </div>
          <div className="border-2 border-black bg-fab-amber/10 px-2 py-1.5 text-center">
            <p className="text-sm font-black leading-none text-black">
              {totalCount}
            </p>
            <p className="mt-0.5 text-[8px] font-bold uppercase tracking-wider text-black/50">
              Total
            </p>
          </div>
        </div>

        {/* Session strip */}
        <div className="mt-3 border-t-4 border-black pt-3">
          <p className="mb-2 text-[9px] font-black uppercase tracking-[0.25em] text-black/40">
            Upcoming sessions
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            {upcomingSessions.length > 0 ? (
              upcomingSessions.map((s) =>
                readOnly ? (
                  <span
                    key={s._id}
                    className="inline-flex items-center gap-1 border-2 border-black bg-fab-amber/10 px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-black"
                  >
                    <Calendar className="h-2.5 w-2.5" strokeWidth={3} />
                    {formatLabDate(s.date, {
                      month: "short",
                      day: "numeric",
                    })}
                    {" · "}
                    {formatLabTime(s.startTime)}
                  </span>
                ) : (
                  <Link
                    key={s._id}
                    to={editUrl}
                    className="inline-flex items-center gap-1 border-2 border-black bg-fab-amber/10 px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-black transition-all hover:-translate-x-0.5 hover:-translate-y-0.5 hover:shadow-[1px_1px_0_0_#000]"
                  >
                    <Calendar className="h-2.5 w-2.5" strokeWidth={3} />
                    {formatLabDate(s.date, {
                      month: "short",
                      day: "numeric",
                    })}
                    {" · "}
                    {formatLabTime(s.startTime)}
                  </Link>
                ),
              )
            ) : (
              <span className="text-[10px] font-bold text-black/30">
                No upcoming sessions
              </span>
            )}

            {!readOnly && (
              <button
                type="button"
                onClick={() => onAddSession(service._id)}
                className="inline-flex items-center gap-1 border-2 border-dashed border-black/30 px-2 py-1 text-[10px] font-black uppercase tracking-wider text-black/50 transition-all hover:border-black hover:text-black"
              >
                <Plus className="h-2.5 w-2.5" strokeWidth={3} />
                Session
              </button>
            )}
          </div>
        </div>
      </div>
    </BrandCard>
  );
}

// ---------------------------------------------------------------------------
// Tab button
// ---------------------------------------------------------------------------

function TabButton({
  active,
  onClick,
  count,
  children,
}: {
  active: boolean;
  onClick: () => void;
  count?: number;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex items-center gap-1.5 px-4 py-1.5 text-xs font-black uppercase tracking-wider transition-all",
        active
          ? "bg-fab-teal text-white"
          : "bg-white text-black hover:bg-black/5",
      )}
    >
      {children}
      {count !== undefined && (
        <span
          className={cn(
            "inline-flex items-center justify-center rounded-full px-1.5 py-0.5 text-[9px] font-black leading-none",
            active ? "bg-white/20 text-white" : "bg-black/10 text-black/70",
          )}
        >
          {count}
        </span>
      )}
    </button>
  );
}
