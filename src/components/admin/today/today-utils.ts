// Pure helpers for the Today page: schedule timeline geometry, next-step
// labels, cached time formatters, and registration approval predicates.

import type { Id } from "@convex/_generated/dataModel";
import { cachedFormatter, formatPHP } from "@/components/admin/shared/format";

const HOUR_MS = 3_600_000;

export interface TodayScheduleItem {
  bookingId: Id<"bookings">;
  title: string;
  kind: string;
  participantName: string;
  startsAt: number;
  endsAt: number;
  status: string;
  totalCents: number;
  totalPaidCents: number;
  assignedStaffProfileId: Id<"userProfile"> | null;
}

interface ScheduleNextStep {
  label: string;
  needsAction: boolean;
}

export function scheduleNextStep(row: TodayScheduleItem): ScheduleNextStep {
  if (row.status === "completed") {
    return { label: "Completed", needsAction: false };
  }
  if (row.status === "pending") {
    return { label: "Review booking", needsAction: true };
  }
  if (row.totalPaidCents < row.totalCents) {
    return {
      label: `Collect ${formatPHP(row.totalCents - row.totalPaidCents)}`,
      needsAction: true,
    };
  }
  if (row.kind === "service_job" && !row.assignedStaffProfileId) {
    return { label: "Assign staff", needsAction: true };
  }
  if (row.status === "claimed") {
    return { label: "Claimed", needsAction: false };
  }
  return { label: "Ready", needsAction: false };
}

const timeFormatters = new Map<string, Intl.DateTimeFormat>();
const hourFormatters = new Map<string, Intl.DateTimeFormat>();

export function formatScheduleTime(ts: number, timeZone: string): string {
  const formatter = cachedFormatter(
    timeFormatters,
    timeZone || "__local__",
    () =>
      new Intl.DateTimeFormat(undefined, {
        hour: "numeric",
        minute: "2-digit",
        ...(timeZone ? { timeZone } : {}),
      }),
  );
  return formatter.format(ts);
}

export function formatScheduleHour(ts: number, timeZone: string): string {
  return cachedFormatter(
    hourFormatters,
    timeZone || "__local__",
    () =>
      new Intl.DateTimeFormat(undefined, {
        hour: "numeric",
        ...(timeZone ? { timeZone } : {}),
      }),
  ).format(ts);
}

export function formatScheduleRange(
  start: number,
  end: number,
  timeZone: string,
): string {
  const format = (ts: number) =>
    new Date(ts).getMinutes() === 0
      ? formatScheduleHour(ts, timeZone)
      : formatScheduleTime(ts, timeZone);
  return `${format(start)}–${format(end)}`;
}

interface ScheduleLane {
  row: TodayScheduleItem;
  lane: number;
}

interface ScheduleGeometry {
  paneStart: number;
  paneEnd: number;
  pxPerMinute: number;
  paneHeight: number;
  scheduleLanes: Array<ScheduleLane>;
  laneCount: number;
  paneHours: Array<number>;
  nowTop: number | null;
}

// Vertical day timeline geometry: hour-floored window spanning the
// day's bookings, items placed proportionally with lane assignment for
// overlaps (greedy first-fit by start time).
export function computeScheduleGeometry(
  items: ReadonlyArray<TodayScheduleItem>,
  now: number,
): ScheduleGeometry {
  const paneStart =
    items.length > 0
      ? Math.floor(Math.min(...items.map((row) => row.startsAt)) / HOUR_MS) *
        HOUR_MS
      : 0;
  const paneEnd =
    items.length > 0
      ? Math.ceil(Math.max(...items.map((row) => row.endsAt)) / HOUR_MS) *
        HOUR_MS
      : 0;
  const paneMinutes = Math.max((paneEnd - paneStart) / 60_000, 60);
  const pxPerMinute = Math.min(1.2, 720 / paneMinutes);
  const paneHeight = paneMinutes * pxPerMinute;

  const scheduleLanes: Array<ScheduleLane> = [];
  const laneEnds: Array<number> = [];
  for (const row of items) {
    let lane = laneEnds.findIndex((end) => end <= row.startsAt);
    if (lane === -1) {
      lane = laneEnds.length;
      laneEnds.push(row.endsAt);
    } else {
      laneEnds[lane] = row.endsAt;
    }
    scheduleLanes.push({ row, lane });
  }
  const laneCount = Math.max(laneEnds.length, 1);

  const paneHours: Array<number> = [];
  for (let t = paneStart; t <= paneEnd; t += HOUR_MS) paneHours.push(t);

  const nowTop =
    items.length > 0 && now >= paneStart && now <= paneEnd
      ? ((now - paneStart) / 60_000) * pxPerMinute
      : null;

  return {
    paneStart,
    paneEnd,
    pxPerMinute,
    paneHeight,
    scheduleLanes,
    laneCount,
    paneHours,
    nowTop,
  };
}

interface PendingApprovalRowLike {
  participantId: string;
  occurrenceStatus: string | null;
  occurrenceStartsAt: number | null;
  eventTypeStatus: string | null;
}

export function approvalBlockedReason(
  row: PendingApprovalRowLike,
  currentProfileId: string | null | undefined,
  now: number,
): string | null {
  if (currentProfileId && row.participantId === currentProfileId) {
    return "You can't approve your own registration.";
  }
  if (row.eventTypeStatus === null) return "Event unavailable";
  if (row.eventTypeStatus !== "active") {
    return "This event is no longer active.";
  }
  if (row.occurrenceStatus === null) return "This session is unavailable.";
  if (row.occurrenceStatus !== "scheduled") {
    return "This session is no longer scheduled.";
  }
  if (row.occurrenceStartsAt !== null && row.occurrenceStartsAt <= now) {
    return "This session has already started.";
  }
  return null;
}
