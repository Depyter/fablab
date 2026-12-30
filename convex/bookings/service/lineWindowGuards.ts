// Shared booking-line time-window guards: epoch-ms bounds, ordering, and
// maximum line duration.
import { ConvexError } from "convex/values";
import { MAX_WINDOW_DURATION_MS, MS_PER_DAY } from "../../../shared/primitives";
import { assertEpochMs } from "../../lib/invariants";

export const DAY_MS = MS_PER_DAY;
export const MAX_LINE_DURATION_MS = MAX_WINDOW_DURATION_MS;

interface LineWindowGuardOptions {
  startField?: string;
  endField?: string;
  /** Override the epoch-ms validation error message when callers pin one. */
  timestampMessage?: string;
  endNotAfterStart?: string;
  durationOutOfRange?: string;
  durationTooLong?: string;
}

/** Validate a start/end window within Date range and the 31-day line cap. */
export function assertLineWindow(
  startsAt: number,
  endsAt: number,
  options: LineWindowGuardOptions = {},
): void {
  try {
    assertEpochMs(startsAt, options.startField ?? "startsAt");
    assertEpochMs(endsAt, options.endField ?? "endsAt");
  } catch (error) {
    if (options.timestampMessage !== undefined) {
      throw new ConvexError(options.timestampMessage);
    }
    throw error;
  }
  if (endsAt <= startsAt) {
    throw new ConvexError(
      options.endNotAfterStart ?? "End time must be after start time.",
    );
  }
  const durationMs = endsAt - startsAt;
  if (!Number.isSafeInteger(durationMs)) {
    throw new ConvexError(
      options.durationOutOfRange ?? "Booking line duration is out of range",
    );
  }
  if (durationMs > MAX_LINE_DURATION_MS) {
    throw new ConvexError(
      options.durationTooLong ??
        "Booking line duration must not exceed 31 days",
    );
  }
}
