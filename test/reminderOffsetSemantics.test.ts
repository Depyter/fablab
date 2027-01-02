import { describe, expect, it } from "vitest";
import { computeReminderTimes } from "../convex/lib/notifications";
import { wallPartsAt } from "../shared/zonedTime";

// L6: reminder offsets are absolute-elapsed minutes before the event instant,
// not wall-clock subtraction. US DST 2026: spring 2026-03-08 02:00 EST->03:00 EDT;
// fall 2026-11-01 02:00 EDT->01:00 EST.
const NY = "America/New_York";

function onlyFireAt(eventMs: number, offsetMinutesBefore: number): number {
  const [reminder] = computeReminderTimes(eventMs, [{ offsetMinutesBefore }]);
  if (!reminder) throw new Error("expected exactly one scheduled reminder");
  return reminder.fireAt;
}

const expectWall = (
  ms: number,
  [year, month, day, hour, minute]: [number, number, number, number, number],
) =>
  expect(wallPartsAt(ms, NY)).toEqual({
    year,
    month,
    day,
    hour,
    minute,
    second: 0,
  });

describe("reminder offset semantics (absolute elapsed, not wall-clock)", () => {
  it("spring-forward: 1440m before Sun 09:00 EDT fires Sat 08:00 EST wall", () => {
    const eventMs = 1_772_974_800_000; // Sun 2026-03-08 09:00 EDT
    expectWall(eventMs, [2026, 3, 8, 9, 0]);

    const fireAt = onlyFireAt(eventMs, 1440);
    expect(fireAt).toBe(1_772_888_400_000);
    expect(fireAt).toBe(eventMs - 1440 * 60_000);
    expectWall(fireAt, [2026, 3, 7, 8, 0]);
    expect(fireAt).not.toBe(1_772_892_000_000);
    expect(1_772_892_000_000 - fireAt).toBe(3_600_000);
  });

  it("spring-forward: 60m before Sun 09:00 EDT stays post-transition (08:00 EDT wall)", () => {
    const fireAt = onlyFireAt(1_772_974_800_000, 60);
    expect(fireAt).toBe(1_772_971_200_000);
    expectWall(fireAt, [2026, 3, 8, 8, 0]);
  });

  it("spring-forward gap: 60m before Sun 03:30 EDT fires Sun 01:30 EST wall", () => {
    const eventMs = 1_772_955_000_000; // Sun 2026-03-08 03:30 EDT
    expectWall(eventMs, [2026, 3, 8, 3, 30]);

    const fireAt = onlyFireAt(eventMs, 60);
    expect(fireAt).toBe(1_772_951_400_000);
    expectWall(fireAt, [2026, 3, 8, 1, 30]);
  });

  it("fall-back: 1440m before Sun 09:00 EST fires Sat 10:00 EDT wall", () => {
    const eventMs = 1_793_541_600_000; // Sun 2026-11-01 09:00 EST
    expectWall(eventMs, [2026, 11, 1, 9, 0]);

    const fireAt = onlyFireAt(eventMs, 1440);
    expect(fireAt).toBe(1_793_455_200_000);
    expect(fireAt).toBe(eventMs - 1440 * 60_000);
    expectWall(fireAt, [2026, 10, 31, 10, 0]);
    expect(fireAt).not.toBe(1_793_451_600_000);
    expect(fireAt - 1_793_451_600_000).toBe(3_600_000);
  });
});
