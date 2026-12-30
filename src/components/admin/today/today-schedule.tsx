// Today's schedule timeline: a proportional day view of the bookings
// happening today, with lane packing for overlapping windows.

import type { Id } from "@convex/_generated/dataModel";
import {
  computeScheduleGeometry,
  formatScheduleHour,
  formatScheduleRange,
  formatScheduleTime,
  scheduleNextStep,
  type TodayScheduleItem,
} from "@/components/admin/today/today-utils";
import { Badge } from "@/components/ui/badge";
import { bookingTypeColor } from "@/lib/type-colors";
import { cn } from "@/lib/utils";

export function TodayScheduleTimeline({
  items,
  timeZone,
  now,
  onSelectBooking,
}: {
  items: ReadonlyArray<TodayScheduleItem>;
  timeZone: string;
  now: number;
  onSelectBooking: (bookingId: Id<"bookings">) => void;
}) {
  const {
    paneStart,
    pxPerMinute,
    paneHeight,
    scheduleLanes,
    laneCount,
    paneHours,
    nowTop,
  } = computeScheduleGeometry(items, now);

  return (
    <section aria-labelledby="today-schedule-heading" className="min-w-0">
      <div className="overflow-hidden rounded-2xl border border-border bg-card">
        <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-3.5 sm:px-5">
          <h2
            id="today-schedule-heading"
            className="text-base leading-snug font-semibold tracking-[-0.012em]"
          >
            Happening today
          </h2>
          {items.length > 0 ? (
            <span className="rounded-full bg-muted px-1.5 py-0.5 font-mono text-xs leading-snug font-medium text-muted-foreground tabular-nums">
              {items.length}
            </span>
          ) : null}
        </div>
        {items.length === 0 ? (
          <p className="px-5 py-6 text-[13px] text-muted-foreground">
            Nothing scheduled for today.
          </p>
        ) : (
          <ul
            className="relative mx-4 mt-6 mb-4 sm:mx-5 sm:mt-8"
            style={{ height: paneHeight }}
            aria-label="Today schedule timeline"
          >
            {paneHours.map((hour) => (
              <li
                key={hour}
                aria-hidden="true"
                className="absolute inset-x-0 flex items-center"
                style={{
                  top: ((hour - paneStart) / 60_000) * pxPerMinute,
                  height: 1,
                }}
              >
                <span className="w-12 shrink-0 pr-2 text-right text-xs text-muted-foreground tabular-nums">
                  {formatScheduleHour(hour, timeZone)}
                </span>
                <span className="h-px flex-1 bg-border" />
              </li>
            ))}
            {nowTop !== null ? (
              <li
                aria-hidden="true"
                className="absolute right-0 left-12 flex items-center"
                style={{ top: nowTop, height: 1 }}
              >
                <span className="size-2 -translate-x-1 rounded-full bg-destructive" />
                <span className="h-px flex-1 bg-destructive/70" />
              </li>
            ) : null}
            {scheduleLanes.map(({ row, lane }) => {
              const nextStep = scheduleNextStep(row);
              const typeColor = bookingTypeColor(row.kind);
              // Reduce detail as lanes multiply: many lanes shows
              // title only, two lanes adds time + next step, a
              // single lane also shows the participant.
              const showMeta = laneCount < 3;
              const showParticipant = laneCount === 1;
              const showBadge = laneCount < 3;
              const top = ((row.startsAt - paneStart) / 60_000) * pxPerMinute;
              const height = Math.max(
                ((row.endsAt - row.startsAt) / 60_000) * pxPerMinute,
                72,
              );
              return (
                <li
                  key={row.bookingId}
                  className="absolute"
                  style={{
                    top,
                    height,
                    left: `calc(3rem + ${lane} * (100% - 3rem) / ${laneCount} + 3px)`,
                    width: `calc((100% - 3rem) / ${laneCount} - 6px)`,
                  }}
                >
                  <button
                    type="button"
                    aria-haspopup="dialog"
                    aria-label={`${row.title}, ${formatScheduleTime(row.startsAt, timeZone)} to ${formatScheduleTime(row.endsAt, timeZone)}, with ${row.participantName}. Next: ${nextStep.label}`}
                    onClick={() => onSelectBooking(row.bookingId)}
                    style={{
                      backgroundColor: typeColor.hex,
                      color: typeColor.textHex,
                    }}
                    className="flex h-full w-full flex-col items-start gap-0.5 overflow-hidden rounded-lg border border-border p-1.5 text-left transition-colors hover:brightness-95 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    <span
                      className={cn(
                        "w-full text-sm leading-5 font-medium",
                        laneCount >= 3 ? "line-clamp-3" : "line-clamp-1",
                      )}
                    >
                      {row.title}
                    </span>
                    {showMeta ? (
                      <span className="line-clamp-1 w-full text-xs opacity-70 tabular-nums">
                        {formatScheduleRange(
                          row.startsAt,
                          row.endsAt,
                          timeZone,
                        )}
                        {showParticipant ? ` · ${row.participantName}` : ""}
                      </span>
                    ) : null}
                    {showBadge ? (
                      <Badge
                        variant={nextStep.needsAction ? "secondary" : "outline"}
                      >
                        {nextStep.label}
                      </Badge>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
