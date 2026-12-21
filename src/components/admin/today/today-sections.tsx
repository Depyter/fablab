// Today page blocks in the reference layout anatomy: a flat day
// timeline band (no card), the Waiting / Files & delivery two-card
// row, and the flat quiet-log footer. Presentation only — every
// count here is derived from the staff-inbox payload passed in by
// TodayInbox; no new data is fabricated (timeline markers are real
// occurrences from events.occurrences.listUpcomingOccurrences,
// pre-filtered to today by the caller).

import { Link } from "@tanstack/react-router";
import { ArrowRight, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { BOOKING_TYPE_COLORS, workshopAccent } from "@/lib/type-colors";

type TodayOccurrence = {
  _id: string;
  eventTypeId: string;
  eventTypeName: string;
  startsAt: number;
};

const WINDOW_START_MINUTES = 8 * 60;
const WINDOW_MINUTES = 12 * 60;

function formatClock(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

function windowPercent(startsAt: number): number {
  const date = new Date(startsAt);
  const minutes =
    date.getHours() * 60 + date.getMinutes() + date.getSeconds() / 60;
  const pct = ((minutes - WINDOW_START_MINUTES) / WINDOW_MINUTES) * 100;
  return Math.min(100, Math.max(0, pct));
}

const TICKS = [
  { label: "08:00", pct: 0 },
  { label: "10:00", pct: (2 / 12) * 100 },
  { label: "12:00", pct: (4 / 12) * 100 },
  { label: "14:00", pct: (6 / 12) * 100 },
  { label: "16:00", pct: (8 / 12) * 100 },
  { label: "18:00", pct: (10 / 12) * 100 },
  { label: "20:00", pct: 100 },
];

export function DayTimelineBand({
  occurrences,
  isPending,
  isError,
}: {
  occurrences: Array<TodayOccurrence>;
  isPending: boolean;
  isError: boolean;
}) {
  if (isPending) {
    return (
      <section aria-label="Today's schedule" className="min-w-0">
        <Skeleton className="h-[104px] w-full rounded-xl" />
      </section>
    );
  }

  return (
    <section aria-label="Today's schedule" className="min-w-0">
      <div className="relative h-[76px]">
        <div
          aria-hidden
          className="absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-border"
        />
        {isError ? (
          <p className="absolute inset-0 flex items-center justify-center text-center text-sm text-muted-foreground">
            <span className="bg-background px-2">
              Couldn&apos;t load today&apos;s schedule.
            </span>
          </p>
        ) : occurrences.length === 0 ? (
          <p className="absolute inset-0 flex items-center justify-center text-center text-sm text-muted-foreground">
            <span className="bg-background px-2">Nothing scheduled today.</span>
          </p>
        ) : (
          occurrences.map((occurrence, index) => {
            const pct = windowPercent(occurrence.startsAt);
            const accent = workshopAccent(occurrence.eventTypeId);
            const above = index % 2 === 0;
            const labelTransform =
              pct <= 10
                ? "translateX(0)"
                : pct >= 90
                  ? "translateX(-100%)"
                  : "translateX(-50%)";
            const labelAlign =
              pct <= 10
                ? "text-left"
                : pct >= 90
                  ? "text-right"
                  : "text-center";
            const timeLabel = formatClock(occurrence.startsAt);
            return (
              <span key={occurrence._id}>
                <span
                  aria-hidden
                  className="absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border border-border"
                  style={{
                    left: `${pct}%`,
                    backgroundColor: accent.hex,
                  }}
                />
                <span
                  className={`pointer-events-none absolute z-10 max-w-[132px] ${labelAlign} ${
                    above ? "bottom-[calc(50%+10px)]" : "top-[calc(50%+10px)]"
                  }`}
                  style={{ left: `${pct}%`, transform: labelTransform }}
                >
                  <span
                    role="img"
                    aria-label={`${timeLabel} — ${occurrence.eventTypeName}`}
                    className="block font-mono text-[11px] whitespace-nowrap tabular-nums"
                  >
                    {timeLabel}
                  </span>
                  <span className="block truncate text-[11px] text-muted-foreground">
                    {occurrence.eventTypeName}
                  </span>
                </span>
              </span>
            );
          })
        )}
      </div>
      <div aria-hidden className="relative mt-1 h-4">
        {TICKS.map((tick, index) => (
          <span
            key={tick.label}
            className="absolute top-0 font-mono text-[10px] whitespace-nowrap text-muted-foreground tabular-nums"
            style={{
              left: `${tick.pct}%`,
              transform:
                index === 0
                  ? "translateX(0)"
                  : index === TICKS.length - 1
                    ? "translateX(-100%)"
                    : "translateX(-50%)",
            }}
          >
            {tick.label}
          </span>
        ))}
      </div>
      {!isError && occurrences.length > 0 ? (
        <p className="mt-2 text-xs text-muted-foreground">
          Scheduled today · {occurrences.length}{" "}
          {occurrences.length === 1 ? "session" : "sessions"}
        </p>
      ) : null}
    </section>
  );
}

type WaitingCounts = {
  decisions: number;
  money: number;
  approvals: number;
  expiring: number;
};

export function WaitingSummaryCard({
  counts,
  total,
}: {
  counts: WaitingCounts;
  total: number;
}) {
  const rows: Array<{
    label: string;
    count: number;
    fill: string;
  }> = [
    {
      label: "Decisions",
      count: counts.decisions,
      fill: "var(--primary)",
    },
    {
      label: "Money to verify",
      count: counts.money,
      fill: BOOKING_TYPE_COLORS.fabrication.hex,
    },
    {
      label: "Approvals",
      count: counts.approvals,
      fill: BOOKING_TYPE_COLORS.resource_booking.hex,
    },
    {
      label: "Expiring holds",
      count: counts.expiring,
      fill: BOOKING_TYPE_COLORS.workshop.hex,
    },
  ];

  return (
    <Card className="h-full gap-0 rounded-2xl py-0">
      <div className="flex h-full flex-col px-4 py-4 sm:px-5">
        <a
          href="#needs-person"
          aria-label="Waiting — jump to needs a person"
          className="group flex items-center justify-between gap-3 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <h2 className="text-base font-medium tracking-tight">Waiting</h2>
          <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
        </a>
        <p className="mt-1 text-sm text-muted-foreground">
          Where work is stuck
        </p>
        <ul className="mt-4 grid gap-4">
          {rows.map((row) => {
            const pct = total > 0 ? Math.round((row.count / total) * 100) : 0;
            return (
              <li key={row.label} className="min-w-0">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="text-sm">{row.label}</span>
                  <span
                    className={
                      row.count === 0
                        ? "text-sm text-muted-foreground tabular-nums"
                        : "text-sm font-medium tabular-nums"
                    }
                  >
                    {row.count}
                  </span>
                </div>
                <div
                  role="progressbar"
                  aria-label={`${row.label}: ${row.count} of ${total} waiting`}
                  aria-valuenow={pct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  className="mt-1.5 h-1 overflow-hidden rounded-full bg-muted"
                >
                  <div
                    className="h-full rounded-full"
                    style={{
                      width: `${pct}%`,
                      backgroundColor: row.fill,
                    }}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    </Card>
  );
}

type FilesAttentionCounts = {
  flaggedCount: number;
  pendingCount: number;
  countsCapped?: boolean;
};

export function FilesDeliveryCard({
  files,
  deliveryTotal,
  deliveryCountsCapped,
}: {
  files: FilesAttentionCounts;
  deliveryTotal: number;
  deliveryCountsCapped: boolean;
}) {
  const subtitleBase =
    files.flaggedCount > 0
      ? "Flagged files can't be claimed or served until reviewed."
      : "Uploads and background deliveries at a glance.";
  const subtitle =
    files.countsCapped || deliveryCountsCapped
      ? `${subtitleBase} Counts cover the recent window.`
      : subtitleBase;

  return (
    <Card className="h-full gap-0 rounded-2xl py-0">
      <div className="flex h-full flex-col px-4 py-4 sm:px-5">
        <h2 className="text-base font-medium tracking-tight">
          Files &amp; delivery
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">{subtitle}</p>
        <ul className="mt-3 grid gap-2.5">
          <li className="flex items-baseline justify-between gap-3">
            <span className="text-sm">Flagged files</span>
            <span
              className={
                files.flaggedCount > 0
                  ? "text-sm font-medium text-destructive tabular-nums"
                  : "text-sm text-muted-foreground tabular-nums"
              }
            >
              {files.flaggedCount}
            </span>
          </li>
          <li className="flex items-baseline justify-between gap-3">
            <span className="text-sm">Pending moderation</span>
            <span
              className={
                files.pendingCount > 0
                  ? "text-sm font-medium tabular-nums"
                  : "text-sm text-muted-foreground tabular-nums"
              }
            >
              {files.pendingCount}
            </span>
          </li>
          <li className="flex items-baseline justify-between gap-3">
            <span className="text-sm">Dead-letter deliveries</span>
            <span
              className={
                deliveryTotal > 0
                  ? "text-sm font-medium tabular-nums"
                  : "text-sm text-muted-foreground tabular-nums"
              }
            >
              {deliveryTotal}
            </span>
          </li>
        </ul>
        <div className="mt-auto pt-4">
          <Button variant="outline" asChild className="w-full">
            <Link to="/admin/files">
              Review files
              <ArrowRight />
            </Link>
          </Button>
        </div>
      </div>
    </Card>
  );
}

export function QuietLogSection() {
  // Number-free footer: the total waiting count is stated once, in
  // the page header subtitle above.
  return (
    <section aria-label="Quiet log" className="min-w-0">
      <h2 className="text-base font-medium tracking-tight">Quiet log</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Everything else is quiet — new activity will appear here.
      </p>
    </section>
  );
}
