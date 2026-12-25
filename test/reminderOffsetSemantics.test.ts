import { describe, expect, it } from "vitest";
import { computeReminderTimes } from "../shared/notifications";
import { wallPartsAt } from "../shared/zonedTime";

// L6 decision: reminder offsets are absolute-elapsed minutes before the
// event instant (`referenceTime - offset * 60_000`), NOT wall-clock
// subtraction. Across a DST transition the wall-clock fire time shifts by
// the offset change. These tests pin exact epochs and the wall-clock
// reading (America/New_York) so a future "wall-clock" change fails here.
// US DST 2026: spring forward Sun 2026-03-08 02:00 EST -> 03:00 EDT;
// fall back Sun 2026-11-01 02:00 EDT -> 01:00 EST.
const NY = "America/New_York";

function onlyFireAt(eventMs: number, offsetMinutesBefore: number): number {
  const [reminder] = computeReminderTimes(eventMs, [{ offsetMinutesBefore }]);
  if (!reminder) throw new Error("expected exactly one scheduled reminder");
  return reminder.fireAt;
}

describe("reminder offset semantics (absolute elapsed, not wall-clock)", () => {
  it("spring-forward: 1440m before Sun 09:00 EDT fires Sat 08:00 EST wall", () => {
    // Sun 2026-03-08 09:00 EDT = 2026-03-08T13:00:00.000Z.
    const eventMs = 1_772_974_800_000;
    expect(wallPartsAt(eventMs, NY)).toEqual({
      year: 2026,
      month: 3,
      day: 8,
      hour: 9,
      minute: 0,
      second: 0,
    });

    const fireAt = onlyFireAt(eventMs, 1440);
    // Sat 2026-03-07T13:00:00.000Z = 08:00 EST wall (23h day; elapsed != wall).
    expect(fireAt).toBe(1_772_888_400_000);
    expect(fireAt).toBe(eventMs - 1440 * 60_000);
    expect(wallPartsAt(fireAt, NY)).toEqual({
      year: 2026,
      month: 3,
      day: 7,
      hour: 8,
      minute: 0,
      second: 0,
    });
    // Wall-clock subtraction would instead give Sat 09:00 EST
    // (2026-03-07T14:00:00.000Z), one hour later in epoch terms.
    expect(fireAt).not.toBe(1_772_892_000_000);
    expect(1_772_892_000_000 - fireAt).toBe(3_600_000);
  });

  it("spring-forward: 60m before Sun 09:00 EDT stays post-transition (08:00 EDT wall)", () => {
    // Control case: the fire instant is after the 03:00 EDT jump, so
    // elapsed and wall-clock readings coincide at 08:00 EDT.
    const eventMs = 1_772_974_800_000; // Sun 2026-03-08 09:00 EDT
    const fireAt = onlyFireAt(eventMs, 60);
    expect(fireAt).toBe(1_772_971_200_000); // 2026-03-08T12:00:00.000Z
    expect(wallPartsAt(fireAt, NY)).toEqual({
      year: 2026,
      month: 3,
      day: 8,
      hour: 8,
      minute: 0,
      second: 0,
    });
  });

  it("spring-forward gap: 60m before Sun 03:30 EDT fires Sun 01:30 EST wall", () => {
    // Sun 2026-03-08 03:30 EDT = 2026-03-08T07:30:00.000Z. Subtracting
    // 60 elapsed minutes crosses the 02:00->03:00 jump backwards.
    const eventMs = 1_772_955_000_000;
    expect(wallPartsAt(eventMs, NY)).toEqual({
      year: 2026,
      month: 3,
      day: 8,
      hour: 3,
      minute: 30,
      second: 0,
    });

    const fireAt = onlyFireAt(eventMs, 60);
    expect(fireAt).toBe(1_772_951_400_000); // 2026-03-08T06:30:00.000Z
    expect(wallPartsAt(fireAt, NY)).toEqual({
      year: 2026,
      month: 3,
      day: 8,
      hour: 1,
      minute: 30,
      second: 0,
    });
  });

  it("fall-back: 1440m before Sun 09:00 EST fires Sat 10:00 EDT wall", () => {
    // Sun 2026-11-01 09:00 EST = 2026-11-01T14:00:00.000Z.
    const eventMs = 1_793_541_600_000;
    expect(wallPartsAt(eventMs, NY)).toEqual({
      year: 2026,
      month: 11,
      day: 1,
      hour: 9,
      minute: 0,
      second: 0,
    });

    const fireAt = onlyFireAt(eventMs, 1440);
    // Sat 2026-10-31T14:00:00.000Z = 10:00 EDT wall (25h day).
    expect(fireAt).toBe(1_793_455_200_000);
    expect(fireAt).toBe(eventMs - 1440 * 60_000);
    expect(wallPartsAt(fireAt, NY)).toEqual({
      year: 2026,
      month: 10,
      day: 31,
      hour: 10,
      minute: 0,
      second: 0,
    });
    // Wall-clock subtraction would instead give Sat 09:00 EDT
    // (2026-10-31T13:00:00.000Z), one hour earlier in epoch terms.
    expect(fireAt).not.toBe(1_793_451_600_000);
    expect(fireAt - 1_793_451_600_000).toBe(3_600_000);
  });
});
