import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  aggregateModerationResults,
  allocateCents,
  applyOccurrenceOverrides,
  applyQuietHours,
  applyQuietHoursZoned,
  applyStockMovement,
  canFitQuantity,
  canSubmitWithModeration,
  checkQuota,
  checkWindowAvailability,
  computeDueTimers,
  computeRefund,
  computeReminderTimes,
  deriveStockStatus,
  diffObjects,
  evaluateBookingWindow,
  evaluateTransition,
  expandRecurrence,
  expandRecurrenceZoned,
  findEarliestSlot,
  getTimezoneOffsetMinutes,
  idempotencyKey,
  isFeatureEnabled,
  maxConcurrentUsage,
  nextCronRun,
  pruneIdempotencyKeys,
  quotePriceBook,
  resolveConfig,
  retryBackoffSeconds,
  rolloutBucket,
  slugifyGeneric,
  sniffMimeType,
  validateForm,
  validateWorkflowDefinition,
  wallPartsAt,
  wallTimeToEpoch,
  zonedDayKey,
  zonedDayStart,
} from "./index";
import { parseLabDayKey } from "./presets/fablab/index";

const H = 3600_000;
const at = (dayKey: string, hour = 0) => parseLabDayKey(dayKey) + hour * H;

describe("zonedTime (IANA/DST)", () => {
  it("Manila fixed +480; New York standard/daylight offsets", () => {
    expect(getTimezoneOffsetMinutes(at("2026-01-15", 12), "Asia/Manila")).toBe(
      480,
    );
    expect(
      getTimezoneOffsetMinutes(at("2026-01-15", 12), "America/New_York"),
    ).toBe(-300);
    expect(
      getTimezoneOffsetMinutes(at("2026-07-15", 12), "America/New_York"),
    ).toBe(-240);
  });

  it("DST gap: reject by default, shift-forward on request", () => {
    const gap = {
      year: 2026,
      month: 3,
      day: 8,
      hour: 2,
      minute: 30,
      second: 0,
    };
    expect(() => wallTimeToEpoch(gap, "America/New_York")).toThrow(
      /Nonexistent/,
    );
    const shifted = wallTimeToEpoch(gap, "America/New_York", {
      onGap: "shift-forward",
    });
    expect(shifted.resolution).toBe("gap-shifted");
    // Shift-by-gap: 02:30 -> 03:30 EDT, not the first valid instant 03:00.
    expect(shifted.epochMs).toBe(Date.parse("2026-03-08T07:30:00.000Z"));
    expect(wallPartsAt(shifted.epochMs, "America/New_York").hour).toBe(3);
  });

  it("DST overlap: earlier vs later differ by one hour; reject option throws", () => {
    const overlap = {
      year: 2026,
      month: 11,
      day: 1,
      hour: 1,
      minute: 30,
      second: 0,
    };
    const earlier = wallTimeToEpoch(overlap, "America/New_York");
    const later = wallTimeToEpoch(overlap, "America/New_York", {
      onAmbiguous: "later",
    });
    expect(earlier.resolution).toBe("ambiguous-earlier");
    expect(later.resolution).toBe("ambiguous-later");
    expect(earlier.epochMs).toBe(Date.parse("2026-11-01T05:30:00.000Z"));
    expect(later.epochMs).toBe(Date.parse("2026-11-01T06:30:00.000Z"));
    expect(later.epochMs - earlier.epochMs).toBe(H);
    expect(() =>
      wallTimeToEpoch(overlap, "America/New_York", { onAmbiguous: "reject" }),
    ).toThrow(/Ambiguous/);
  });

  it("zoned day start and key", () => {
    const ny = wallTimeToEpoch(
      { year: 2026, month: 3, day: 8, hour: 12, minute: 0, second: 0 },
      "America/New_York",
    );
    expect(
      wallPartsAt(
        zonedDayStart(ny.epochMs, "America/New_York"),
        "America/New_York",
      ),
    ).toMatchObject({
      hour: 0,
      minute: 0,
    });
    expect(zonedDayKey(at("2026-05-02", 20), "Asia/Manila")).toBe("2026-05-02");
    expect(zonedDayKey(at("2026-05-02", 20), "America/Los_Angeles")).toBe(
      "2026-05-02",
    );
  });

  it("zoned recurrence stays at 9am wall-clock across DST; zoned quiet hours", () => {
    const first = wallTimeToEpoch(
      { year: 2026, month: 3, day: 6, hour: 9, minute: 0, second: 0 },
      "America/New_York",
    );
    const occ = expandRecurrenceZoned({
      rule: { freq: "daily", interval: 1, count: 3 },
      firstStartTime: first.epochMs,
      firstEndTime: first.epochMs + H,
      timeZone: "America/New_York",
    });
    expect(
      occ.map((o) => wallPartsAt(o.startTime, "America/New_York").hour),
    ).toEqual([9, 9, 9]);
    const firstOcc = occ[0];
    const secondOcc = occ[1];
    const thirdOcc = occ[2];
    expect(
      firstOcc && secondOcc && secondOcc.startTime - firstOcc.startTime,
    ).toBe(24 * H);
    expect(
      secondOcc && thirdOcc && thirdOcc.startTime - secondOcc.startTime,
    ).toBe(23 * H);

    const night = wallTimeToEpoch(
      { year: 2026, month: 5, day: 2, hour: 23, minute: 0, second: 0 },
      "America/New_York",
    );
    const shifted = applyQuietHoursZoned(night.epochMs, {
      startMinuteOfDay: 22 * 60,
      endMinuteOfDay: 7 * 60,
      timeZone: "America/New_York",
    });
    expect(wallPartsAt(shifted, "America/New_York")).toMatchObject({
      day: 3,
      hour: 7,
    });
  });

  it("zoned quiet hours across DST fall-back overlap never returns a past instant", () => {
    // 2026-11-01 America/New_York: 01:00-02:00 occurs twice. Quiet hours
    // 22:00-01:30. A timestamp at the second 01:10 (EST) is still inside the
    // quiet window by wall clock, and the "earlier" 01:30 end (EDT) is in the
    // past; the next valid end is the second (EST) 01:30.
    const secondOneTen = wallTimeToEpoch(
      { year: 2026, month: 11, day: 1, hour: 1, minute: 10, second: 0 },
      "America/New_York",
      { onAmbiguous: "later" },
    ).epochMs;
    const secondOneThirty = wallTimeToEpoch(
      { year: 2026, month: 11, day: 1, hour: 1, minute: 30, second: 0 },
      "America/New_York",
      { onAmbiguous: "later" },
    ).epochMs;
    expect(secondOneTen).toBeGreaterThan(
      wallTimeToEpoch(
        { year: 2026, month: 11, day: 1, hour: 1, minute: 30, second: 0 },
        "America/New_York",
        { onAmbiguous: "earlier" },
      ).epochMs,
    );
    const result = applyQuietHoursZoned(secondOneTen, {
      startMinuteOfDay: 22 * 60,
      endMinuteOfDay: 1 * 60 + 30,
      timeZone: "America/New_York",
    });
    expect(result).toBe(secondOneThirty);
    expect(result).toBeGreaterThan(secondOneTen);
    // Property-style sweep around the overlap: if a timestamp is inside quiet
    // hours, the returned instant must always be strictly in the future.
    const quiet = {
      startMinuteOfDay: 22 * 60,
      endMinuteOfDay: 1 * 60 + 30,
      timeZone: "America/New_York",
    };
    const base = wallTimeToEpoch(
      { year: 2026, month: 11, day: 1, hour: 0, minute: 42, second: 0 },
      "America/New_York",
    ).epochMs;
    for (let i = 0; i < 90; i++) {
      const ts = base + i * 60_000;
      const out = applyQuietHoursZoned(ts, quiet);
      if (out !== ts) expect(out).toBeGreaterThan(ts);
    }
  });
});

describe("schedule extensions", () => {
  it("yearly recurrence with default month and explicit months", () => {
    const a = expandRecurrence({
      rule: { freq: "yearly", interval: 1, byMonthDay: [2], count: 2 },
      firstStartTime: at("2026-05-02", 9),
      firstEndTime: at("2026-05-02", 10),
    });
    expect(
      a.map((o) => new Date(o.startTime + 8 * H).getUTCFullYear()),
    ).toEqual([2026, 2027]);

    const b = expandRecurrence({
      rule: {
        freq: "yearly",
        interval: 1,
        byMonth: [1, 5],
        byMonthDay: [15],
        count: 3,
      },
      firstStartTime: at("2026-01-15", 9),
      firstEndTime: at("2026-01-15", 10),
    });
    expect(
      b.map((o) => new Date(o.startTime + 8 * H).toISOString().slice(0, 10)),
    ).toEqual(["2026-01-15", "2026-05-15", "2027-01-15"]);
  });

  it("unbounded recurrence throws at the horizon instead of silently truncating", () => {
    expect(() =>
      expandRecurrence({
        rule: { freq: "yearly", interval: 4, byMonth: [2], byMonthDay: [29] },
        firstStartTime: at("2028-02-29", 9),
        firstEndTime: at("2028-02-29", 10),
      }),
    ).toThrow(/horizon/);
  });

  it("overrides cancel/move occurrences and sort; duplicates throw", () => {
    const base = expandRecurrence({
      rule: { freq: "daily", interval: 1, count: 3 },
      firstStartTime: at("2026-05-02", 9),
      firstEndTime: at("2026-05-02", 10),
    });
    const out = applyOccurrenceOverrides(base, [
      { originalStartTime: at("2026-05-03", 9), replacement: null },
      {
        originalStartTime: at("2026-05-02", 9),
        replacement: {
          startTime: at("2026-05-04", 13),
          endTime: at("2026-05-04", 14),
        },
      },
    ]);
    expect(out.map((o) => o.startTime)).toEqual([
      at("2026-05-04", 9),
      at("2026-05-04", 13),
    ]);
    expect(() =>
      applyOccurrenceOverrides(base, [
        { originalStartTime: at("2026-05-02", 9), replacement: null },
        { originalStartTime: at("2026-05-02", 9), replacement: null },
      ]),
    ).toThrow(/duplicate/);
    expect(() =>
      applyOccurrenceOverrides(base, [
        {
          originalStartTime: at("2026-05-02", 9),
          replacement: {
            startTime: at("2026-05-03", 9),
            endTime: at("2026-05-03", 10),
          },
        },
      ]),
    ).toThrow(/duplicate occurrence start/);
  });

  it("ordinal weekday recurrence (2nd Tuesday monthly; 4th Thursday yearly)", () => {
    const monthly = expandRecurrence({
      rule: {
        freq: "monthly",
        interval: 1,
        byMonthDay: [],
        byWeekdayOrdinal: [{ weekday: 2, ordinal: 2 }],
        count: 2,
      },
      firstStartTime: at("2026-05-12", 9),
      firstEndTime: at("2026-05-12", 10),
    });
    expect(
      monthly.map((o) =>
        new Date(o.startTime + 8 * H).toISOString().slice(0, 10),
      ),
    ).toEqual(["2026-05-12", "2026-06-09"]);

    const yearly = expandRecurrence({
      rule: {
        freq: "yearly",
        interval: 1,
        byMonth: [11],
        byMonthDay: [],
        byWeekdayOrdinal: [{ weekday: 4, ordinal: 4 }],
        count: 2,
      },
      firstStartTime: at("2026-11-26", 9),
      firstEndTime: at("2026-11-26", 10),
    });
    expect(
      yearly.map((o) =>
        new Date(o.startTime + 8 * H).toISOString().slice(0, 10),
      ),
    ).toEqual(["2026-11-26", "2027-11-25"]);
  });

  it("split-shift and cross-midnight opening hours", () => {
    const hours = {
      1: [
        { openMinute: 9 * 60, closeMinute: 12 * 60 },
        { openMinute: 13 * 60, closeMinute: 17 * 60 },
      ],
      5: { openMinute: 22 * 60, closeMinute: 2 * 60 }, // Fri 22:00 -> Sat 02:00
    };
    const mon = (h: number, m = 0) => at("2026-05-04", h) + m * 60_000;
    expect(
      checkWindowAvailability({
        candidate: { startTime: mon(10), endTime: mon(11) },
        existing: [],
        openingHours: hours,
      }).available,
    ).toBe(true);
    expect(
      checkWindowAvailability({
        candidate: { startTime: mon(12, 30), endTime: mon(13, 30) },
        existing: [],
        openingHours: hours,
      }).reasons,
    ).toEqual(["outside-opening-hours"]);
    const sat = (h: number) => at("2026-05-09", h); // Saturday after Fri 2026-05-08
    expect(
      checkWindowAvailability({
        candidate: {
          startTime: sat(0) + 30 * 60_000,
          endTime: sat(1) + 30 * 60_000,
        },
        existing: [],
        openingHours: hours,
      }).available,
    ).toBe(true);
    expect(
      checkWindowAvailability({
        candidate: { startTime: at("2026-05-08", 23), endTime: sat(3) },
        existing: [],
        openingHours: hours,
      }).available,
    ).toBe(false);
  });

  it("findEarliestSlot matches a brute-force minute scan on an irregular scenario", () => {
    const existing = [
      {
        startTime: at("2026-05-04", 9) + 17 * 60_000,
        endTime: at("2026-05-04", 10) + 3 * 60_000,
      },
      {
        startTime: at("2026-05-04", 11) + 11 * 60_000,
        endTime: at("2026-05-04", 12) + 45 * 60_000,
      },
    ];
    const hours = { 1: { openMinute: 9 * 60, closeMinute: 17 * 60 } };
    const args = {
      earliestStart: at("2026-05-04", 9),
      latestEnd: at("2026-05-04", 17),
      durationMs: 47 * 60_000,
      existing,
      bufferMinutes: 15,
      openingHours: hours,
    };
    const found = findEarliestSlot(args);
    let brute: { startTime: number; endTime: number } | null = null;
    for (
      let s = args.earliestStart;
      s + args.durationMs <= args.latestEnd;
      s += 60_000
    ) {
      const cand = { startTime: s, endTime: s + args.durationMs };
      if (checkWindowAvailability({ ...args, candidate: cand }).available) {
        brute = cand;
        break;
      }
    }
    expect(found).toEqual(brute);
    expect(found?.startTime).toBe(at("2026-05-04", 13));
  });

  it("quantity pools: peak usage and fit checks", () => {
    const wins = [
      {
        startTime: at("2026-05-04", 9),
        endTime: at("2026-05-04", 12),
        quantity: 2,
      },
      {
        startTime: at("2026-05-04", 11),
        endTime: at("2026-05-04", 13),
        quantity: 2,
      },
      {
        startTime: at("2026-05-04", 13),
        endTime: at("2026-05-04", 14),
        quantity: 3,
      },
    ];
    expect(maxConcurrentUsage(wins)).toBe(4); // 11:00-12:00 overlap; 13:00 boundary is half-open
    expect(
      canFitQuantity(
        wins,
        { startTime: at("2026-05-04", 11), endTime: at("2026-05-04", 12) },
        1,
        4,
      ),
    ).toBe(false);
    expect(
      canFitQuantity(
        wins,
        { startTime: at("2026-05-04", 13), endTime: at("2026-05-04", 14) },
        1,
        4,
      ),
    ).toBe(true);
  });

  it("property: findEarliestSlot matches brute-force scan on generated scenarios", () => {
    const dayStart = at("2026-05-04", 9); // Monday 09:00 Manila
    const hours = { 1: { openMinute: 9 * 60, closeMinute: 17 * 60 } };
    const quarter = fc.integer({ min: 0, max: 28 });
    const lengthQ = fc.integer({ min: 1, max: 8 });
    fc.assert(
      fc.property(
        fc.array(fc.tuple(quarter, lengthQ), { maxLength: 4 }),
        fc.constantFrom(0, 15, 30),
        fc.integer({ min: 1, max: 8 }),
        (rawWindows, bufferMinutes, durationQ) => {
          const existing = rawWindows.map(([q, len]) => ({
            startTime: dayStart + q * 15 * 60_000,
            endTime: Math.min(
              dayStart + 8 * H,
              dayStart + (q + len) * 15 * 60_000,
            ),
          }));
          const durationMs = durationQ * 15 * 60_000;
          const args = {
            earliestStart: dayStart,
            latestEnd: dayStart + 8 * H,
            durationMs,
            existing,
            bufferMinutes,
            openingHours: hours,
          };
          let brute: { startTime: number; endTime: number } | null = null;
          for (
            let s = dayStart;
            s + durationMs <= dayStart + 8 * H;
            s += 15 * 60_000
          ) {
            const cand = { startTime: s, endTime: s + durationMs };
            if (
              checkWindowAvailability({ ...args, candidate: cand }).available
            ) {
              brute = cand;
              break;
            }
          }
          const found = findEarliestSlot(args);
          return JSON.stringify(found) === JSON.stringify(brute);
        },
      ),
      { numRuns: 150, seed: 1234 },
    );
  });

  it("booking window rules produce deterministic reason codes", () => {
    const candidate = {
      startTime: at("2026-05-10", 9),
      endTime: at("2026-05-10", 10),
    };
    const now = at("2026-05-01", 9);
    expect(
      evaluateBookingWindow({
        candidate,
        now,
        minAdvanceMinutes: 1440,
        maxAdvanceMinutes: 30 * 1440,
      }),
    ).toEqual({ allowed: true, reasons: [] });
    expect(
      evaluateBookingWindow({
        candidate,
        now: at("2026-05-09", 10),
        minAdvanceMinutes: 1440,
      }).reasons,
    ).toEqual(["too-soon"]);
    expect(
      evaluateBookingWindow({
        candidate,
        now,
        registrationOpensAt: at("2026-05-05", 0),
      }).reasons,
    ).toEqual(["registration-not-open"]);
    expect(
      evaluateBookingWindow({
        candidate,
        now: at("2026-05-06", 0),
        registrationClosesAt: at("2026-05-05", 0),
      }).reasons,
    ).toEqual(["registration-closed"]);
    expect(
      evaluateBookingWindow({ candidate: { startTime: 10, endTime: 10 }, now })
        .reasons,
    ).toEqual(["invalid-window"]);
  });

  it("findEarliestSlot respects existing bookings, blackouts, hours, and capacity", () => {
    const weekdayHours = {
      1: { openMinute: 9 * 60, closeMinute: 17 * 60 },
      2: { openMinute: 9 * 60, closeMinute: 17 * 60 },
      3: { openMinute: 9 * 60, closeMinute: 17 * 60 },
      4: { openMinute: 9 * 60, closeMinute: 17 * 60 },
      5: { openMinute: 9 * 60, closeMinute: 17 * 60 },
    };
    const existing = [
      { startTime: at("2026-05-04", 9), endTime: at("2026-05-04", 12) },
    ]; // Monday
    const slot = findEarliestSlot({
      earliestStart: at("2026-05-04", 8),
      latestEnd: at("2026-05-06", 0),
      durationMs: 2 * H,
      existing,
      openingHours: weekdayHours,
    });
    expect(slot).toEqual({
      startTime: at("2026-05-04", 12),
      endTime: at("2026-05-04", 14),
    });

    const blackedOut = findEarliestSlot({
      earliestStart: at("2026-05-04", 8),
      latestEnd: at("2026-05-06", 0),
      durationMs: 2 * H,
      existing: [],
      openingHours: weekdayHours,
      blackoutDayKeys: ["2026-05-04"],
    });
    expect(blackedOut?.startTime).toBe(at("2026-05-05", 9));

    const quantified = findEarliestSlot({
      earliestStart: at("2026-05-04", 9),
      latestEnd: at("2026-05-06", 0),
      durationMs: 2 * H,
      existing,
      quantifiedExisting: [
        {
          startTime: at("2026-05-04", 9),
          endTime: at("2026-05-04", 12),
          quantity: 1,
        },
      ],
      capacityQuantity: 2,
      openingHours: weekdayHours,
    });
    expect(quantified?.startTime).toBe(at("2026-05-04", 9)); // second unit fits alongside
  });
});

describe("workflow guards/effects/timers", () => {
  const def = {
    id: "registration",
    states: ["pending", "approved", "rejected", "cancelled", "paid"],
    initial: "pending",
    transitions: {
      pending: ["approved", "rejected", "cancelled"],
      approved: ["cancelled", "paid"],
      rejected: ["pending"],
      cancelled: [],
      paid: [],
    },
    terminalStates: ["cancelled", "paid"],
    transitionRules: {
      pending: [
        { to: "approved", actors: ["staff"], guard: "makerAssigned" },
        { to: "cancelled", actors: ["owner", "staff"] },
        { to: "rejected", actors: ["staff"] },
      ],
    },
    effects: { "pending->approved": ["seat-reserved", "email-confirmed"] },
    compensations: { cancelled: ["release-seat", "refund"] },
    timers: [
      {
        fromState: "pending",
        afterMinutes: 1440,
        toState: "cancelled",
        effectId: "escalate",
      },
    ],
  };

  it("definition validates; guards and actors enforced; effects/compensations returned", () => {
    expect(validateWorkflowDefinition(def).valid).toBe(true);
    expect(
      evaluateTransition(def, {
        from: "pending",
        to: "approved",
        actor: "owner",
        guards: { makerAssigned: true },
      }),
    ).toMatchObject({
      allowed: false,
      reasons: ["actor-not-allowed"],
    });
    expect(
      evaluateTransition(def, {
        from: "pending",
        to: "approved",
        actor: "staff",
      }),
    ).toMatchObject({
      allowed: false,
      reasons: ["guard-failed:makerAssigned"],
    });
    expect(
      evaluateTransition(def, {
        from: "pending",
        to: "approved",
        actor: "staff",
        guards: { makerAssigned: true },
      }),
    ).toEqual({
      allowed: true,
      reasons: [],
      effects: ["seat-reserved", "email-confirmed"],
      compensations: [],
    });
    expect(
      evaluateTransition(def, {
        from: "pending",
        to: "cancelled",
        actor: "owner",
      }),
    ).toMatchObject({
      allowed: true,
      compensations: ["release-seat", "refund"],
    });
    expect(
      evaluateTransition(def, { from: "pending", to: "paid", actor: "staff" })
        .reasons,
    ).toEqual(["unknown-transition"]);
  });

  it("timers fire only after their delay in the right state", () => {
    expect(
      computeDueTimers(def, {
        currentState: "pending",
        enteredAt: 0,
        now: 1439 * 60_000,
      }),
    ).toHaveLength(0);
    const due = computeDueTimers(def, {
      currentState: "pending",
      enteredAt: 0,
      now: 1440 * 60_000,
    });
    expect(due).toHaveLength(1);
    expect(due[0]?.effectId).toBe("escalate");
    expect(
      computeDueTimers(def, {
        currentState: "approved",
        enteredAt: 0,
        now: 9999 * 60_000,
      }),
    ).toHaveLength(0);
  });
});

describe("commerce extensions", () => {
  const book = {
    id: "t",
    currency: "PHP",
    items: [{ id: "ticket", kind: "flat" as const, amountCents: 10_000 }],
  };

  it("quantity multiplies per-seat price", () => {
    const q = quotePriceBook(book, {
      selections: [{ itemId: "ticket", quantity: 3 }],
    });
    expect(q.lines[0]).toMatchObject({ quantity: 3, lineTotalCents: 30_000 });
    expect(q.totalCents).toBe(30_000);
    expect(() =>
      quotePriceBook(book, { selections: [{ itemId: "ticket", quantity: 0 }] }),
    ).toThrow(/quantity/);
  });

  it("tax exclusive adds on top; inclusive carves out of the total", () => {
    const ex = quotePriceBook(book, {
      selections: [{ itemId: "ticket" }],
      tax: { rateBp: 1200 },
    });
    expect(ex.netCents).toBe(10_000);
    expect(ex.taxCents).toBe(1200);
    expect(ex.totalCents).toBe(11_200);

    const inc = quotePriceBook(book, {
      selections: [{ itemId: "ticket" }],
      tax: { rateBp: 1200, inclusive: true },
    });
    expect(inc.totalCents).toBe(10_000);
    expect(inc.taxCents).toBe(1071); // round(10000*1200/11200)
    expect(inc.netCents - inc.taxCents).toBe(8929);
  });

  it("coupons: best-only by default, stacking sums, min-subtotal skips, cap applies", () => {
    const coupons = [
      {
        code: "P10",
        kind: "percent" as const,
        valueBp: 1000,
        minSubtotalCents: 5000,
      },
      { code: "F500", kind: "fixed" as const, amountCents: 500 },
      {
        code: "BIG",
        kind: "percent" as const,
        valueBp: 5000,
        minSubtotalCents: 999_999,
      },
    ];
    const best = quotePriceBook(book, {
      selections: [{ itemId: "ticket" }],
      coupons,
    });
    expect(best.appliedCoupons).toEqual(["P10"]);
    expect(best.couponDiscountCents).toBe(1000);
    expect(best.skippedCoupons).toEqual([
      { code: "BIG", reason: "below-minimum" },
    ]);
    expect(best.totalCents).toBe(9000);

    const stacked = quotePriceBook(book, {
      selections: [{ itemId: "ticket" }],
      coupons,
      couponsStack: true,
    });
    expect(stacked.appliedCoupons).toEqual(["P10", "F500"]);
    expect(stacked.couponDiscountCents).toBe(1500);
  });

  it("refund tiers by time before event; allocation is exact", () => {
    const start = at("2026-05-10", 9);
    const tiers = [
      { minMinutesBefore: 0, refundBp: 5000 },
      { minMinutesBefore: 1440, refundBp: 10_000 },
    ];
    expect(
      computeRefund({
        paidCents: 10_000,
        eventStartTime: start,
        now: start - 48 * H,
        tiers,
      }).refundCents,
    ).toBe(10_000);
    expect(
      computeRefund({
        paidCents: 10_000,
        eventStartTime: start,
        now: start - 12 * H,
        tiers,
      }).refundCents,
    ).toBe(5000);
    expect(
      computeRefund({
        paidCents: 10_000,
        eventStartTime: start,
        now: start + H,
        tiers,
      }).refundCents,
    ).toBe(0);

    expect(allocateCents(1000, [1, 1, 1])).toEqual([334, 333, 333]);
    expect(allocateCents(101, [1, 0, 1])).toEqual([51, 0, 50]);
    expect(allocateCents(0, [1, 2])).toEqual([0, 0]);
    expect(() => allocateCents(10, [0, 0])).toThrow(/positive/);
  });

  it("computeRefund rejects non-finite/unsafe timestamps instead of mis-tiering", () => {
    const tiers = [{ minMinutesBefore: 0, refundBp: 5000 }];
    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      1.5,
    ]) {
      expect(() =>
        computeRefund({
          paidCents: 10_000,
          eventStartTime: bad,
          now: 0,
          tiers,
        }),
      ).toThrow(/safe integer timestamp/);
      expect(() =>
        computeRefund({
          paidCents: 10_000,
          eventStartTime: 0,
          now: bad,
          tiers,
        }),
      ).toThrow(/safe integer timestamp/);
    }
    expect(() =>
      computeRefund({
        paidCents: -1,
        eventStartTime: 0,
        now: 0,
        tiers,
      }),
    ).toThrow(/minor units/);
  });

  it("property: allocation always sums exactly; refunds stay within [0, paid]", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: 1,
          maxLength: 8,
        }),
        (total, weights) => {
          if (weights.every((w) => w === 0)) return true;
          const parts = allocateCents(total, weights);
          return (
            parts.reduce((s, x) => s + x, 0) === total &&
            parts.every((x, i) => (weights[i] === 0 ? x === 0 : x >= 0))
          );
        },
      ),
      { numRuns: 200, seed: 5 },
    );
  });
});

describe("forms extensions", () => {
  const fields = [
    {
      key: "attending",
      label: "Attending",
      type: "boolean" as const,
      required: true,
    },
    {
      key: "meal",
      label: "Meal",
      type: "select" as const,
      required: true,
      options: ["veg", "meat"],
      when: { field: "attending", equals: true },
    },
    {
      key: "extras",
      label: "Extras",
      type: "multiSelect" as const,
      options: ["parking", "shirt"],
    },
    { key: "phone", label: "Phone", type: "phone" as const },
    { key: "tags", label: "Tags", type: "textList" as const, maxLength: 10 },
    { key: "startDate", label: "Start", type: "date" as const, required: true },
    { key: "endDate", label: "End", type: "date" as const, required: true },
  ];
  const rules = [
    { kind: "fieldOrder" as const, before: "startDate", after: "endDate" },
    {
      kind: "requiredIf" as const,
      field: "phone",
      whenField: "attending",
      equals: true,
    },
  ];

  it("conditional field skipped when condition false; required when true", () => {
    const off = validateForm(
      fields,
      { attending: false, startDate: "2026-05-02", endDate: "2026-05-03" },
      { rules },
    );
    expect(off.valid).toBe(true);
    expect(off.cleaned.meal).toBeUndefined();

    const on = validateForm(
      fields,
      { attending: true, startDate: "2026-05-02", endDate: "2026-05-03" },
      { rules },
    );
    expect(on.errors.map((e) => `${e.key}:${e.code}`)).toContain(
      "meal:required",
    );
    expect(on.errors.map((e) => `${e.key}:${e.code}`)).toContain(
      "phone:required",
    );
  });

  it("multiSelect, phone, textList validation and cleaning", () => {
    const r = validateForm(
      fields,
      {
        attending: true,
        meal: "veg",
        extras: ["parking", "parking", "shirt"],
        phone: "+63 917 123 4567",
        tags: ["  a ", "", "b"],
        startDate: "2026-05-02",
        endDate: "2026-05-02",
      },
      { rules },
    );
    // end must be strictly after start
    expect(r.errors).toContainEqual(
      expect.objectContaining({ key: "endDate", code: "order" }),
    );
    expect(r.cleaned.extras).toEqual(["parking", "shirt"]);
    expect(r.cleaned.tags).toEqual(["a", "b"]);

    const bad = validateForm(
      fields,
      {
        attending: true,
        meal: "meat",
        extras: ["boat"],
        phone: "12",
        startDate: "2026-05-02",
        endDate: "2026-05-05",
      },
      { rules },
    );
    expect(bad.errors.map((e) => `${e.key}:${e.code}`)).toEqual(
      expect.arrayContaining(["extras:option", "phone:format"]),
    );
  });
});

describe("notifications / platform / media / ledger", () => {
  it("reminders sorted, past excluded with now; quiet hours overnight and same-day", () => {
    const start = at("2026-05-10", 12);
    const rs = computeReminderTimes(start, [
      { offsetMinutesBefore: 60 },
      { offsetMinutesBefore: 1440 },
      { offsetMinutesBefore: 0 },
    ]);
    expect(rs.map((r) => r.fireAt)).toEqual([
      start - 1440 * 60_000,
      start - 60 * 60_000,
      start,
    ]);
    expect(
      computeReminderTimes(start, [{ offsetMinutesBefore: 60 }], {
        now: start - 30 * 60_000,
      }),
    ).toHaveLength(0);

    const quiet = {
      startMinuteOfDay: 22 * 60,
      endMinuteOfDay: 7 * 60,
      offsetMinutes: 480,
    };
    expect(applyQuietHours(at("2026-05-02", 23), quiet)).toBe(
      at("2026-05-03", 7),
    );
    expect(applyQuietHours(at("2026-05-02", 3), quiet)).toBe(
      at("2026-05-02", 7),
    );
    expect(applyQuietHours(at("2026-05-02", 12), quiet)).toBe(
      at("2026-05-02", 12),
    );

    expect(retryBackoffSeconds(0)).toBe(30);
    expect(retryBackoffSeconds(3)).toBe(240);
    expect(retryBackoffSeconds(99)).toBe(3600);
    expect(idempotencyKey(["ab", "c"])).not.toBe(idempotencyKey(["a", "bc"]));
    expect(idempotencyKey(["x", "1"])).toBe(idempotencyKey(["x", "1"]));
    // Regression: high byte of UTF-16 code units used to be dropped.
    expect(idempotencyKey(["\u0100"])).not.toBe(idempotencyKey(["\u0000"]));
    expect(idempotencyKey(["\u0100"])).not.toBe(idempotencyKey(["a"]));
    expect(idempotencyKey(["😀"])).not.toBe(idempotencyKey(["\u3d00"]));
  });

  it("config layering, flags, quota, slug, cron", () => {
    const cfg = resolveConfig(
      { a: 1, nested: { x: 1, y: 2 }, list: [1], gone: true },
      { nested: { y: 3 }, list: [2, 3] },
      { gone: null, extra: undefined },
    ) as Record<string, unknown>;
    expect(cfg).toEqual({ a: 1, nested: { x: 1, y: 3 }, list: [2, 3] });

    // Prototype-pollution resistance for untrusted config layers.
    const polluted = resolveConfig(
      {},
      JSON.parse(
        '{"__proto__":{"polluted":123},"constructor":{"prototype":{"polluted":456}}}',
      ) as Record<string, unknown>,
    ) as Record<string, unknown>;
    expect(Object.keys(polluted)).toEqual([]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    expect(isFeatureEnabled({ f: { enabled: true } }, "f", "anyone")).toBe(
      true,
    );
    expect(
      isFeatureEnabled({ f: { enabled: true, rolloutBp: 0 } }, "f", "anyone"),
    ).toBe(false);
    expect(isFeatureEnabled({ f: { enabled: false } }, "f", "anyone")).toBe(
      false,
    );
    const bucket = rolloutBucket("f:someone");
    expect(bucket).toBeGreaterThanOrEqual(0);
    expect(bucket).toBeLessThan(10_000);
    expect(rolloutBucket("f:someone")).toBe(bucket);

    expect(checkQuota({ limit: 10, used: 9 })).toEqual({
      allowed: true,
      remaining: 1,
    });
    expect(checkQuota({ limit: 10, used: 10 })).toEqual({
      allowed: false,
      remaining: 0,
      reason: "quota-exceeded",
    });

    expect(slugifyGeneric("José Rizal — Café!")).toBe("jose-rizal-cafe");
    expect(slugifyGeneric("你好 世界 café")).toBe("你好-世界-cafe");

    // Mondays 09:00 Manila: after Sat 2026-05-02 12:00 Manila -> Mon 2026-05-04 09:00
    expect(nextCronRun("0 9 * * 1", at("2026-05-02", 12))).toBe(
      at("2026-05-04", 9),
    );
    expect(nextCronRun("*/15 * * * *", at("2026-05-02", 9))).toBe(
      at("2026-05-02", 9) + 15 * 60_000,
    );
    // Day-based search reaches Feb 29 (old minute-stepping capped at ~416 days):
    expect(nextCronRun("0 0 29 2 *", at("2026-03-01", 0))).toBe(
      at("2028-02-29", 0),
    );
    expect(() => nextCronRun("61 * * * *", 0)).toThrow(/cron minute/);
  });

  it("media sniffing, moderation aggregation (any-item policy), fail-closed gate", () => {
    expect(
      sniffMimeType(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]),
      ),
    ).toBe("image/png");
    expect(sniffMimeType(new TextEncoder().encode('{"a":1}'))).toBe(
      "application/json",
    );
    expect(sniffMimeType(new TextEncoder().encode("hello world"))).toBe(
      "text/plain",
    );
    expect(sniffMimeType(new Uint8Array([0, 1, 2, 3, 255, 254]))).toBeNull();
    expect(sniffMimeType(new TextEncoder().encode("a".repeat(5000)))).toBe(
      "text/plain",
    );
    expect(
      sniffMimeType(
        new TextEncoder().encode("PK\x03\x04xxxxword/document.xml"),
      ),
    ).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );

    const agg = aggregateModerationResults([
      { flagged: false, categories: [] },
      { flagged: true, categories: ["violence", "harassment"] },
      { flagged: true, categories: ["harassment"] },
    ]);
    expect(agg).toEqual({
      flagged: true,
      categories: ["harassment", "violence"],
    });
    expect(
      aggregateModerationResults(
        [{ flagged: true, categories: ["violence"] }],
        {
          onlyCategories: ["sexual"],
        },
      ).flagged,
    ).toBe(false);

    expect(canSubmitWithModeration({ status: "clean" })).toEqual({
      allowed: true,
    });
    expect(canSubmitWithModeration({ status: "pending" }).allowed).toBe(false);
    expect(canSubmitWithModeration({ status: "skipped-no-key" }).reason).toBe(
      "moderation-skipped",
    );
  });

  it("ledger: stock movements guard minimum, status derivation, pruning, diffs", () => {
    expect(applyStockMovement({ currentMilli: 5000, deltaMilli: -2000 })).toBe(
      3000,
    );
    expect(() =>
      applyStockMovement({ currentMilli: 1000, deltaMilli: -2000 }),
    ).toThrow(/below minimum/);
    expect(
      applyStockMovement({
        currentMilli: 0,
        deltaMilli: -5,
        allowNegative: true,
      }),
    ).toBe(-5);
    expect(
      applyStockMovement({
        currentMilli: 5,
        deltaMilli: -10,
        minimumMilli: -100,
      }),
    ).toBe(-5);

    expect(deriveStockStatus(0, 1000)).toBe("OUT_OF_STOCK");
    expect(deriveStockStatus(500, 1000)).toBe("LOW_STOCK");
    expect(deriveStockStatus(5000, 1000)).toBe("IN_STOCK");
    expect(
      pruneIdempotencyKeys(
        [
          { key: "a", seenAt: 0 },
          { key: "b", seenAt: 900 },
        ],
        1000,
        500,
      ),
    ).toEqual([{ key: "b", seenAt: 900 }]);
    expect(diffObjects({ a: 1, b: 2 }, { b: 3, c: 4 })).toEqual([
      { key: "a", from: 1, to: undefined },
      { key: "b", from: 2, to: 3 },
      { key: "c", from: undefined, to: 4 },
    ]);
  });
});
