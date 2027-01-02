// Deterministic fake-Date helper for Convex tests.
//
// Fakes ONLY `Date`, leaving real `setTimeout` intact so convex-test's
// `flushScheduledFunctions` (which awaits a `setTimeout(0)` tick) resolves
// cleanly while `Date.now()` inside Convex handlers remains pinned.
import { vi } from "vitest";

export async function withFakeClock<T>(
  startMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  if (!Number.isSafeInteger(startMs)) {
    throw new RangeError(`startMs must be a safe integer; received ${startMs}`);
  }
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(startMs);
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}
