import { describe, expect, it } from "vitest";
import {
  assertEpochMs,
  isWeekdayAllowed,
  overlaps,
  unitToMinutes,
} from "./index";
import {
  addLabDays,
  derivePricing,
  getStatusLabel,
  getWorkflow,
  isPayableStatus,
  isSameLabDay,
  isValidTransition,
  LAB_OFFSET_MS,
  LAB_TIME_ZONE,
  labDayBounds,
  labDayKey,
  labWeekday,
  MS_PER_DAY,
  parseLabDayKey,
  startOfLabDay,
  WORKFLOWS,
} from "./presets/fablab/index";

// Deterministic PRNG so property loops are reproducible without new deps.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
describe("labTime", () => {
  it("Manila midnight boundary: 16:00Z is already the next lab day", () => {
    const ts = Date.parse("2026-05-01T16:30:00Z");
    expect(labDayKey(ts)).toBe("2026-05-02");
    expect(startOfLabDay(ts)).toBe(parseLabDayKey("2026-05-02"));
    expect(labWeekday(ts)).toBe(6);
  });
  it("round-trips day keys and adds days across months", () => {
    expect(labDayKey(parseLabDayKey("2026-01-31"))).toBe("2026-01-31");
    expect(labDayKey(addLabDays(parseLabDayKey("2026-01-31"), 1))).toBe(
      "2026-02-01",
    );
    expect(labDayKey(addLabDays(parseLabDayKey("2026-05-02"), -2))).toBe(
      "2026-04-30",
    );
  });
  it("regression: rejects invalid calendar dates instead of rolling over", () => {
    for (const invalid of [
      "2026-02-30 2026-02-29 2026-13-01 2026-00-10 2026-04-31 2026-01-00",
      "2026-01-32 0099-02-29 1900-02-29 2026-5-02 20260502",
      "2026-05-02T00:00:00Z",
      "",
    ].flatMap((s) => s.split(" "))) {
      expect(() => parseLabDayKey(invalid), invalid).toThrow(
        /Invalid lab day key/,
      );
    }
  });
  it("round-trips valid keys incl. years 0000-0099 (no 1900-offset quirk)", () => {
    const valid = [
      "0000-01-01 0000-02-29 0004-02-29 0096-02-29 0099-02-28 0099-12-31",
      "0100-01-01 0400-02-29 2000-02-29 2024-02-29 2026-12-31 9999-12-31",
    ].flatMap((s) => s.split(" "));
    for (const key of valid) {
      expect(labDayKey(parseLabDayKey(key)), key).toBe(key);
      expect(startOfLabDay(parseLabDayKey(key)), key).toBe(parseLabDayKey(key));
    }
    for (let year = 0; year <= 99; year++) {
      const key = `${String(year).padStart(4, "0")}-02-29`;
      const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
      if (leap) {
        expect(labDayKey(parseLabDayKey(key)), key).toBe(key);
      } else {
        expect(() => parseLabDayKey(key), key).toThrow(/Invalid lab day key/);
      }
    }
    expect(labDayKey(addLabDays(parseLabDayKey("0000-02-28"), 1))).toBe(
      "0000-02-29",
    );
    expect(labDayKey(addLabDays(parseLabDayKey("0099-12-31"), 1))).toBe(
      "0100-01-01",
    );
  });
  it("rejects invalid timestamps with a clear Error (not raw RangeError/NaN)", () => {
    for (const ts of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      8_640_000_000_000_001,
    ]) {
      expect(() => startOfLabDay(ts)).toThrow(/safe-integer epoch-ms/);
      expect(() => labDayKey(ts)).toThrow(/safe-integer epoch-ms/);
      expect(() => labDayBounds(ts)).toThrow(/safe-integer epoch-ms/);
      expect(() => labWeekday(ts)).toThrow(/safe-integer epoch-ms/);
    }
    expect(() => labDayKey(8_640_000_000_000_000)).toThrow(
      /outside the supported Date range/,
    );
    expect(() => labWeekday(8_640_000_000_000_000)).toThrow(
      /outside the supported Date range/,
    );
    expect(() => addLabDays(parseLabDayKey("2026-05-02"), 1.5)).toThrow(
      /days must be a safe integer/,
    );
  });
  it("exports lab constants and groups instants by lab day", () => {
    expect(LAB_TIME_ZONE).toBe("Asia/Manila");
    expect(LAB_OFFSET_MS).toBe(8 * 60 * 60 * 1000);
    expect(MS_PER_DAY).toBe(86_400_000);
    const start = parseLabDayKey("2026-05-02");
    expect(isSameLabDay(start - 1, start)).toBe(false);
    expect(isSameLabDay(start, start + MS_PER_DAY - 1)).toBe(true);
    expect(isSameLabDay(start, start + MS_PER_DAY)).toBe(false);
  });
  it("property: bounds contain ts, are exactly one day, weekday matches key", () => {
    const rand = rng(42);
    for (let i = 0; i < 5000; i++) {
      const ts = Math.floor(rand() * 2 ** 41);
      const { start, endExclusive } = labDayBounds(ts);
      expect(start).toBeLessThanOrEqual(ts);
      expect(ts).toBeLessThan(endExclusive);
      expect(endExclusive - start).toBe(86_400_000);
      expect(parseLabDayKey(labDayKey(ts))).toBe(start);
      expect(labWeekday(ts)).toBe(
        new Date(start + 8 * 3600 * 1000).getUTCDay(),
      );
    }
  });
});
describe("workflow", () => {
  it("workshop graph spot checks", () => {
    const w = getWorkflow("WORKSHOP");
    for (const [from, to, expected] of [
      ["pending", "approved", true],
      ["pending", "paid", false],
      ["paid", "claimed", false],
      ["claimed", "paid", false],
      ["cancelled", "pending", true],
    ] as const) {
      expect(isValidTransition(w, from, to)).toBe(expected);
    }
    expect(isPayableStatus(w, "approved")).toBe(true);
    expect(isPayableStatus(w, "pending")).toBe(false);
  });
  it("fabrication graph spot checks", () => {
    const w = getWorkflow("FABRICATION");
    expect(w.approvalRequiresMaker).toBe(true);
    expect(isValidTransition(w, "approved", "paid")).toBe(false);
    expect(isValidTransition(w, "paid", "claimed")).toBe(true);
    expect(isValidTransition(w, "claimed", "paid")).toBe(true);
    expect(isPayableStatus(w, "completed")).toBe(true);
    expect(isPayableStatus(w, "approved")).toBe(false);
  });
  it("labels fall back to defaults; unknown type throws (no silent fallback)", () => {
    expect(getStatusLabel(getWorkflow("WORKSHOP"), "approved")).toBe(
      "Confirmed",
    );
    expect(getStatusLabel(getWorkflow("WORKSHOP"), "pending")).toBe("Review");
    expect(getStatusLabel(getWorkflow("FABRICATION"), "paid")).toBe("Claim");
    expect(() => getWorkflow("NOPE")).toThrow(/Unknown project type/);
  });
  it("property: every transition target is a known status, graphs are total", () => {
    const all = Object.keys(WORKFLOWS.WORKSHOP.transitions) as Array<
      keyof typeof WORKFLOWS.WORKSHOP.transitions
    >;
    for (const wf of Object.values(WORKFLOWS)) {
      expect(Object.keys(wf.transitions).sort()).toEqual([...all].sort());
      for (const targets of Object.values(wf.transitions)) {
        for (const t of targets) expect(all).toContain(t);
      }
    }
  });
});
describe("pricing (centavos)", () => {
  it("workshop: flat amount, self-service waives it", () => {
    const svc = { type: "WORKSHOP" as const, amountCents: 50_000 };
    expect(
      derivePricing({ servicePricing: svc, serviceType: "full-service" })
        .totalCents,
    ).toBe(50_000);
    expect(
      derivePricing({ servicePricing: svc, serviceType: "self-service" })
        .totalCents,
    ).toBe(0);
    expect(
      derivePricing({
        servicePricing: svc,
        serviceType: "full-service",
        materialCostCents: 123,
      }).totalCents,
    ).toBe(50_123);
  });
  it("fabrication: setup + time (rounded) + materials, variant + fallback", () => {
    const svc = {
      type: "FABRICATION" as const,
      setupFeeCents: 15_000,
      unitName: "hour" as const,
      timeRateCents: 30_000,
      variants: [{ name: "UP", setupFeeCents: 10_000, timeRateCents: 20_000 }],
    };
    const base = derivePricing({
      servicePricing: svc,
      bookingDurationMinutes: 90,
    });
    expect(base).toMatchObject({ timeCostCents: 45_000, totalCents: 60_000 });
    expect(
      derivePricing({
        servicePricing: svc,
        pricingVariant: "UP",
        bookingDurationMinutes: 60,
      }).totalCents,
    ).toBe(30_000);
    expect(
      derivePricing({
        servicePricing: svc,
        pricingVariant: "NOPE",
        bookingDurationMinutes: 60,
      }).totalCents,
    ).toBe(base.totalCents - 15_000);
    expect(
      derivePricing({
        servicePricing: { ...svc, variants: undefined },
        bookingDurationMinutes: 40,
      }).timeCostCents,
    ).toBe(20_000);
  });
  it("rejects bad money and unknown units instead of silently mispricing", () => {
    expect(() => derivePricing({ materialCostCents: -1 })).toThrow(
      /minor units/,
    );
    expect(() =>
      derivePricing({
        servicePricing: {
          type: "FABRICATION",
          setupFeeCents: 0,
          unitName: "week" as never,
          timeRateCents: 1,
        },
      }),
    ).toThrow(/Unknown time unit/);
    expect(unitToMinutes("day")).toBe(1440);
  });
  it("exact round-half-up time cost and variant unitName overrides", () => {
    const svc = {
      type: "FABRICATION" as const,
      setupFeeCents: 0,
      unitName: "hour" as const,
      timeRateCents: 150,
    };
    for (const [rate, minutes, expected] of [
      [150, 11, 28],
      [90, 21, 32],
      [1, 30, 1],
    ] as const) {
      expect(
        derivePricing({
          servicePricing: { ...svc, timeRateCents: rate },
          bookingDurationMinutes: minutes,
        }).timeCostCents,
      ).toBe(expected);
    }
    const withUnits = {
      ...svc,
      variants: [
        {
          name: "min",
          setupFeeCents: 500,
          timeRateCents: 150,
          unitName: "minute" as const,
        },
        {
          name: "day",
          setupFeeCents: 1000,
          timeRateCents: 100_000,
          unitName: "day" as const,
        },
      ],
    };
    expect(
      derivePricing({
        servicePricing: withUnits,
        pricingVariant: "min",
        bookingDurationMinutes: 11,
      }),
    ).toMatchObject({
      setupFeeCents: 500,
      timeCostCents: 1650,
      totalCents: 2150,
      unitName: "minute",
    });
    expect(
      derivePricing({
        servicePricing: withUnits,
        pricingVariant: "day",
        bookingDurationMinutes: 60,
      }),
    ).toMatchObject({
      setupFeeCents: 1000,
      timeCostCents: 4167,
      unitName: "day",
    });
    expect(() =>
      derivePricing({
        servicePricing: { ...svc, timeRateCents: 100 },
        bookingDurationMinutes: 1 / 7,
      }),
    ).toThrow(/whole milliseconds/);
  });
  it("throws on unsafe integer overflow in setup+time+materials totals", () => {
    const maxSafe = Number.MAX_SAFE_INTEGER;
    const overflowing: Array<() => unknown> = [
      () =>
        derivePricing({
          servicePricing: {
            type: "FABRICATION",
            setupFeeCents: maxSafe,
            unitName: "hour",
            timeRateCents: 1,
          },
          bookingDurationMinutes: 60,
          materialCostCents: 1,
        }),
      () =>
        derivePricing({
          servicePricing: { type: "WORKSHOP", amountCents: maxSafe },
          serviceType: "full-service",
          materialCostCents: 1,
        }),
      () =>
        derivePricing({
          servicePricing: {
            type: "FABRICATION",
            setupFeeCents: 0,
            unitName: "minute",
            timeRateCents: maxSafe,
          },
          bookingDurationMinutes: 2,
        }),
    ];
    for (const run of overflowing) expect(run).toThrow(/safe integer/);
    expect(
      derivePricing({
        servicePricing: { type: "WORKSHOP", amountCents: maxSafe },
        serviceType: "self-service",
      }).totalCents,
    ).toBe(0);
  });
  it("property: total always equals setup+time+materials and components are >= 0 integers", () => {
    const rand = rng(7);
    for (let i = 0; i < 5000; i++) {
      const r = derivePricing({
        servicePricing: {
          type: "FABRICATION",
          setupFeeCents: Math.floor(rand() * 100_000),
          unitName: "hour",
          timeRateCents: Math.floor(rand() * 100_000),
        },
        bookingDurationMinutes: Math.floor(rand() * 10_000),
        materialCostCents: Math.floor(rand() * 100_000),
        serviceType: rand() > 0.5 ? "self-service" : "full-service",
      });
      expect(r.totalCents).toBe(
        r.setupFeeCents + r.timeCostCents + r.materialCostCents,
      );
      for (const v of [
        r.setupFeeCents,
        r.timeCostCents,
        r.materialCostCents,
        r.totalCents,
      ]) {
        expect(Number.isSafeInteger(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(0);
      }
    }
  });
});
describe("availability", () => {
  it("half-open overlap: touching intervals do not conflict", () => {
    for (const [a, b, expected] of [
      [{ startTime: 10, endTime: 20 }, { startTime: 20, endTime: 30 }, false],
      [{ startTime: 10, endTime: 20 }, { startTime: 19, endTime: 30 }, true],
      [{ startTime: 10, endTime: 20 }, { startTime: 0, endTime: 10 }, false],
      [{ startTime: 10, endTime: 20 }, { startTime: 12, endTime: 13 }, true],
    ] as const) {
      expect(overlaps(a, b)).toBe(expected);
    }
  });
  it("weekday gate", () => {
    expect(isWeekdayAllowed(6, undefined)).toBe(true);
    expect(isWeekdayAllowed(6, [])).toBe(true);
    expect(isWeekdayAllowed(6, [6])).toBe(true);
    expect(isWeekdayAllowed(0, [6])).toBe(false);
  });
});
describe("primitives", () => {
  it("assertEpochMs keeps the finite safe-integer error contract", () => {
    expect(() => assertEpochMs(Number.NaN)).toThrow(
      "timestamp must be a finite safe-integer epoch-ms timestamp within Date range",
    );
  });
});
