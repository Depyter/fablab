// Invariants: DST-01 to DST-06 (docs/invariants.md). Keep this comment and docs/invariants.md in sync with the assertions below.
// Unit tests for the shared deterministic simulation harness
// (./harness): seeded PRNG bounds/determinism, virtual + fake clocks,
// canonical serialization, and trace hashing/recording stability.
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  canonicalize,
  chance,
  createSeededRng,
  createVirtualClock,
  pick,
  randInt,
  TraceRecorder,
  traceHash,
  withFakeClock,
} from "./harness";

function drawMany(rng: () => number, count: number): number[] {
  return Array.from({ length: count }, () => rng());
}

// Mirrors flushScheduledFunctions in test/helper.ts (a real
// `setTimeout(0)` tick, then convex-test's finishAllScheduledFunctions).
async function flushLikeExistingHelper(t: {
  finishAllScheduledFunctions: (advanceTimers: () => void) => Promise<void>;
}): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  await t.finishAllScheduledFunctions(() => {});
}

describe("createSeededRng (mulberry32)", () => {
  test("same seed produces an identical first 20 values", () => {
    expect(drawMany(createSeededRng(42), 20)).toEqual(
      drawMany(createSeededRng(42), 20),
    );
  });

  test("different seeds produce different sequences", () => {
    expect(drawMany(createSeededRng(1), 20)).not.toEqual(
      drawMany(createSeededRng(2), 20),
    );
    expect(drawMany(createSeededRng(42), 20)).not.toEqual(
      drawMany(createSeededRng(43), 20),
    );
  });

  test("matches known mulberry32 vectors", () => {
    expect(createSeededRng(42)()).toBe(0.6011037519201636);
    expect(createSeededRng(0)()).toBe(0.26642920868471265);
    expect(createSeededRng(1)()).toBe(0.6270739405881613);
  });

  test("all draws are in [0, 1)", () => {
    for (const seed of [0, 1, 42, -1, 123456789]) {
      for (const value of drawMany(createSeededRng(seed), 1000)) {
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThan(1);
      }
    }
  });

  test("seed is coerced via ToUint32", () => {
    expect(drawMany(createSeededRng(-1), 5)).toEqual(
      drawMany(createSeededRng(0xffffffff), 5),
    );
    expect(drawMany(createSeededRng(42.9), 5)).toEqual(
      drawMany(createSeededRng(42), 5),
    );
  });

  test("rejects non-finite and non-number seeds", () => {
    expect(() => createSeededRng(Number.NaN)).toThrow(RangeError);
    expect(() => createSeededRng(Number.POSITIVE_INFINITY)).toThrow(RangeError);
    expect(() => createSeededRng("42" as unknown as number)).toThrow(TypeError);
  });
});

describe("randInt", () => {
  test("draws stay within inclusive bounds", () => {
    const rng = createSeededRng(7);
    for (let i = 0; i < 1000; i++) {
      const value = randInt(rng, -5, 5);
      expect(value).toBeGreaterThanOrEqual(-5);
      expect(value).toBeLessThanOrEqual(5);
      expect(Number.isInteger(value)).toBe(true);
    }
  });

  test("min === max always returns that value", () => {
    const rng = createSeededRng(7);
    for (let i = 0; i < 10; i++) {
      expect(randInt(rng, 3, 3)).toBe(3);
    }
  });

  test("is deterministic for the same seed", () => {
    const draws = (seed: number) => {
      const rng = createSeededRng(seed);
      return Array.from({ length: 20 }, () => randInt(rng, 1, 6));
    };
    expect(draws(9)).toEqual(draws(9));
    expect(draws(9)).not.toEqual(draws(10));
  });

  test("stub RNGs hit both endpoints (and clamp a draw of exactly 1)", () => {
    expect(randInt(() => 0, 10, 20)).toBe(10);
    expect(randInt(() => 0.999999999, 10, 20)).toBe(20);
    expect(randInt(() => 1, 10, 20)).toBe(20);
    expect(randInt(() => 0.5, 0, 9)).toBe(5);
  });

  test("validates bounds and RNG without consuming a draw", () => {
    let draws = 0;
    const counting = () => {
      draws += 1;
      return 0.5;
    };
    expect(() => randInt(counting, 6, 5)).toThrow(RangeError);
    expect(() => randInt(counting, 1.5, 5)).toThrow(RangeError);
    expect(() => randInt(counting, 1, Number.NaN)).toThrow(RangeError);
    expect(() => randInt(counting, 1, Number.POSITIVE_INFINITY)).toThrow(
      RangeError,
    );
    expect(draws).toBe(0);
    expect(() => randInt(() => Number.NaN, 1, 5)).toThrow(RangeError);
    expect(() => randInt("x" as unknown as () => number, 1, 5)).toThrow(
      TypeError,
    );
  });
});

describe("pick", () => {
  const items = ["a", "b", "c", "d"] as const;

  test("stub RNGs pick the first/last element", () => {
    expect(pick(() => 0, items)).toBe("a");
    expect(pick(() => 0.999999999, items)).toBe("d");
    expect(pick(() => 1, items)).toBe("d");
  });

  test("is deterministic for the same seed", () => {
    const picks = (seed: number) => {
      const rng = createSeededRng(seed);
      return Array.from({ length: 20 }, () => pick(rng, items));
    };
    expect(picks(3)).toEqual(picks(3));
    expect(picks(3)).not.toEqual(picks(4));
    for (const value of picks(3)) {
      expect(items).toContain(value);
    }
  });

  test("single-element array always picks that element", () => {
    expect(pick(createSeededRng(1), ["only"])).toBe("only");
  });

  test("throws on an empty array and on non-arrays", () => {
    expect(() => pick(createSeededRng(1), [])).toThrow(RangeError);
    expect(() => pick(createSeededRng(1), [])).toThrow(/empty/);
    expect(() =>
      pick(createSeededRng(1), "abc" as unknown as readonly string[]),
    ).toThrow(TypeError);
  });
});

describe("chance", () => {
  test("p = 0 is always false and p = 1 is always true", () => {
    const rng = createSeededRng(11);
    for (let i = 0; i < 100; i++) {
      expect(chance(rng, 0)).toBe(false);
      expect(chance(rng, 1)).toBe(true);
    }
    expect(chance(() => 1, 1)).toBe(true);
    expect(chance(() => 0, 0)).toBe(false);
  });

  test("boundary is strict: a draw equal to p is false", () => {
    expect(chance(() => 0.5, 0.5)).toBe(false);
    expect(chance(() => 0.4999, 0.5)).toBe(true);
    expect(chance(() => 0, 0.5)).toBe(true);
  });

  test("is deterministic for the same seed", () => {
    const run = (seed: number) => {
      const rng = createSeededRng(seed);
      return Array.from({ length: 20 }, () => chance(rng, 0.5));
    };
    expect(run(5)).toEqual(run(5));
  });

  test("validates p and RNG output", () => {
    const rng = createSeededRng(1);
    expect(() => chance(rng, -0.1)).toThrow(RangeError);
    expect(() => chance(rng, 1.1)).toThrow(RangeError);
    expect(() => chance(rng, Number.NaN)).toThrow(RangeError);
    expect(() => chance(rng, "0.5" as unknown as number)).toThrow(TypeError);
    expect(() => chance(() => Number.NaN, 0.5)).toThrow(RangeError);
  });
});

describe("createVirtualClock", () => {
  test("now/advance/set move the clock", () => {
    const clock = createVirtualClock(1000);
    expect(clock.now()).toBe(1000);
    clock.advance(250);
    expect(clock.now()).toBe(1250);
    clock.advance(0);
    expect(clock.now()).toBe(1250);
    clock.set(500);
    expect(clock.now()).toBe(500);
    clock.set(-1000);
    expect(clock.now()).toBe(-1000);
  });

  test("instances are independent", () => {
    const a = createVirtualClock(0);
    const b = createVirtualClock(0);
    a.advance(10);
    expect(b.now()).toBe(0);
  });

  test("validates startMs as a safe integer", () => {
    expect(() => createVirtualClock(Number.NaN)).toThrow(RangeError);
    expect(() => createVirtualClock(1.5)).toThrow(RangeError);
    expect(() => createVirtualClock(Number.POSITIVE_INFINITY)).toThrow(
      RangeError,
    );
    expect(() => createVirtualClock(2 ** 53)).toThrow(RangeError);
    expect(() => createVirtualClock("0" as unknown as number)).toThrow(
      TypeError,
    );
  });

  test("advance rejects negative/non-integer/overflow without mutating", () => {
    const clock = createVirtualClock(100);
    expect(() => clock.advance(-1)).toThrow(RangeError);
    expect(() => clock.advance(1.5)).toThrow(RangeError);
    expect(() => clock.advance(Number.NaN)).toThrow(RangeError);
    expect(clock.now()).toBe(100);

    const edge = createVirtualClock(Number.MAX_SAFE_INTEGER - 5);
    expect(() => edge.advance(10)).toThrow(RangeError);
    expect(edge.now()).toBe(Number.MAX_SAFE_INTEGER - 5);
    edge.advance(5);
    expect(edge.now()).toBe(Number.MAX_SAFE_INTEGER);
  });

  test("set rejects invalid values without mutating", () => {
    const clock = createVirtualClock(100);
    expect(() => clock.set(1.5)).toThrow(RangeError);
    expect(() => clock.set(Number.NaN)).toThrow(RangeError);
    expect(clock.now()).toBe(100);
  });
});

describe("withFakeClock", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("pins Date.now() inside and returns the fn result", async () => {
    const start = 1_700_000_000_000;
    const result = await withFakeClock(start, async () => {
      expect(Date.now()).toBe(start);
      expect(new Date().toISOString()).toBe(new Date(start).toISOString());
      return "done";
    });
    expect(result).toBe("done");
  });

  test("the fake date can be moved inside fn", async () => {
    const start = 1_700_000_000_000;
    await withFakeClock(start, async () => {
      vi.setSystemTime(start + 5000);
      expect(Date.now()).toBe(start + 5000);
      vi.advanceTimersByTime(1000);
      expect(Date.now()).toBe(start + 6000);
    });
  });

  test("restores real timers after success", async () => {
    const start = 1_700_000_000_000;
    await withFakeClock(start, async () => Date.now());
    expect(vi.isFakeTimers()).toBe(false);
    expect(Date.now()).not.toBe(start);
  });

  test("restores real timers after fn throws", async () => {
    const start = 1_700_000_000_000;
    await expect(
      withFakeClock(start, async () => {
        expect(Date.now()).toBe(start);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(vi.isFakeTimers()).toBe(false);
    expect(Date.now()).not.toBe(start);
  });

  test("composes with convex-test style scheduled flushing", async () => {
    const start = 1_700_000_000_000;
    let flushed = false;
    const fakeConvexTest = {
      finishAllScheduledFunctions: async () => {
        flushed = true;
      },
    };
    await withFakeClock(start, async () => {
      // The helper's real setTimeout(0) tick must resolve while the
      // date is pinned, instead of hanging on a faked setTimeout.
      await flushLikeExistingHelper(fakeConvexTest);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      expect(Date.now()).toBe(start);
    });
    expect(flushed).toBe(true);
  });

  test("validates inputs before installing fake timers", async () => {
    await expect(withFakeClock(Number.NaN, async () => 1)).rejects.toThrow(
      RangeError,
    );
    await expect(
      withFakeClock(0, null as unknown as () => Promise<number>),
    ).rejects.toThrow(TypeError);
    expect(vi.isFakeTimers()).toBe(false);
  });
});

describe("canonicalize", () => {
  test("sorts object keys recursively, independent of insertion order", () => {
    expect(canonicalize({ b: 1, a: { d: 4, c: 3 } })).toBe(
      '{"a":{"c":3,"d":4},"b":1}',
    );
    expect(canonicalize({ b: 1, a: { d: 4, c: 3 } })).toBe(
      canonicalize({ a: { c: 3, d: 4 }, b: 1 }),
    );
  });

  test("preserves array order and sorts keys inside array objects", () => {
    expect(canonicalize([3, 1, 2])).toBe("[3,1,2]");
    expect(canonicalize([{ b: 1, a: 2 }])).toBe('[{"a":2,"b":1}]');
    expect(canonicalize([1, 2])).not.toBe(canonicalize([2, 1]));
  });

  test("drops undefined object fields but encodes null; arrays use null", () => {
    expect(canonicalize({ a: undefined, b: 1 })).toBe('{"b":1}');
    expect(canonicalize({ a: null, b: 1 })).toBe('{"a":null,"b":1}');
    expect(canonicalize([undefined, null, 1])).toBe("[null,null,1]");
    expect(canonicalize(undefined)).toBe("null");
    expect(canonicalize({ nested: { gone: undefined } })).toBe('{"nested":{}}');
  });

  test("encodes scalars via JSON", () => {
    expect(canonicalize(null)).toBe("null");
    expect(canonicalize(true)).toBe("true");
    expect(canonicalize(1.5)).toBe("1.5");
    expect(canonicalize(-0)).toBe("0");
    expect(canonicalize('a"b')).toBe('"a\\"b"');
    expect(canonicalize(Number.NaN)).toBe("null");
    expect(canonicalize(Number.POSITIVE_INFINITY)).toBe("null");
  });

  test("encodes Date via toJSON and allows shared references", () => {
    expect(canonicalize(new Date(0))).toBe('"1970-01-01T00:00:00.000Z"');
    const shared = { x: 1 };
    expect(canonicalize({ a: shared, b: shared })).toBe(
      '{"a":{"x":1},"b":{"x":1}}',
    );
  });

  test("throws on bigint and circular structures", () => {
    expect(() => canonicalize(10n)).toThrow(TypeError);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => canonicalize(circular)).toThrow(TypeError);
    expect(() => canonicalize(circular)).toThrow(/circular/i);
  });
});

describe("traceHash", () => {
  test("matches known FNV-1a vectors and the empty trace", () => {
    expect(traceHash([])).toBe("811c9dc5:0");
    expect(traceHash(["a"])).toBe("e40c292c:1");
    expect(traceHash(["hello"])).toBe("4f9f2cab:1");
    expect(traceHash(["a", "b"])).toBe("28e4c710:2");
  });

  test("is deterministic and formatted as hex:count", () => {
    const events = ["start:null", 'tick:{"n":1}'];
    expect(traceHash(events)).toBe(traceHash(events));
    expect(traceHash(events)).toMatch(/^[0-9a-f]{8}:\d+$/);
    expect(traceHash(events).endsWith(":2")).toBe(true);
  });

  test("is sensitive to content, order, and segmentation", () => {
    expect(traceHash(["a", "b"])).not.toBe(traceHash(["b", "a"]));
    expect(traceHash(["a", "b"])).not.toBe(traceHash(["a", "c"]));
    expect(traceHash(["a", "b"])).not.toBe(traceHash(["a\nb"]));
    expect(traceHash(["a"])).not.toBe(traceHash(["a", "a"]));
  });

  test("validates its input", () => {
    expect(() => traceHash("a" as unknown as readonly string[])).toThrow(
      TypeError,
    );
    expect(() => traceHash([1] as unknown as readonly string[])).toThrow(
      TypeError,
    );
  });
});

describe("TraceRecorder", () => {
  test("records label + canonical data (null when omitted)", () => {
    const recorder = new TraceRecorder();
    recorder.record("start");
    recorder.record("tick", { b: 1, a: 2 });
    expect(recorder.events).toEqual(["start:null", 'tick:{"a":2,"b":1}']);
    expect(recorder.toString()).toBe('start:null\ntick:{"a":2,"b":1}');
  });

  test("empty recorder hashes as the empty trace", () => {
    const recorder = new TraceRecorder();
    expect(recorder.events).toEqual([]);
    expect(recorder.toString()).toBe("");
    expect(recorder.hash()).toBe("811c9dc5:0");
    expect(recorder.hash()).toBe(traceHash([]));
  });

  test("hash is stable under object key order", () => {
    const first = new TraceRecorder();
    first.record("event", { a: 1, b: { c: 2, d: 3 } });
    const second = new TraceRecorder();
    second.record("event", { b: { d: 3, c: 2 }, a: 1 });
    expect(second.events).toEqual(first.events);
    expect(second.hash()).toBe(first.hash());
    expect(first.hash()).toBe(traceHash(first.events));
  });

  test("hash is sensitive to data, label, and record order", () => {
    const base = new TraceRecorder();
    base.record("event", { n: 1 });
    const changedData = new TraceRecorder();
    changedData.record("event", { n: 2 });
    const changedLabel = new TraceRecorder();
    changedLabel.record("other", { n: 1 });
    expect(changedData.hash()).not.toBe(base.hash());
    expect(changedLabel.hash()).not.toBe(base.hash());

    const forward = new TraceRecorder();
    forward.record("a");
    forward.record("b");
    const reversed = new TraceRecorder();
    reversed.record("b");
    reversed.record("a");
    expect(reversed.hash()).not.toBe(forward.hash());
  });

  test("rejects non-string labels", () => {
    const recorder = new TraceRecorder();
    expect(() => recorder.record(1 as unknown as string)).toThrow(TypeError);
    expect(recorder.events).toEqual([]);
  });
});
