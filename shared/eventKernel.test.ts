import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  aggregateModerationResults,
  allocateCents,
  applyQuietHoursZoned,
  applyStockMovement,
  canFitQuantity,
  canSubmitWithModeration,
  computeDueTimers,
  computeRefund,
  computeReminderTimes,
  deriveStockStatus,
  evaluateTransition,
  expandRecurrenceZoned,
  getTimezoneOffsetMinutes,
  idempotencyKey,
  maxConcurrentUsage,
  quotePriceBook,
  retryBackoffSeconds,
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

describe("quantity pools", () => {
  it("peak usage and fit checks", () => {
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

  it("property: allocation always sums exactly", async () => {
    await fc.assert(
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
    expect(bad.errors.map((e) => `${e.key}:${e.code}`)).toEqual([
      "extras:option",
      "phone:format",
    ]);
  });
});

describe("notifications / platform / media / ledger", () => {
  it("reminders sorted, past excluded with now, backoff, and idempotency keys", () => {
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

  it("slugifyGeneric normalizes accents and keeps non-Latin letters", () => {
    expect(slugifyGeneric("José Rizal — Café!")).toBe("jose-rizal-cafe");
    expect(slugifyGeneric("你好 世界 café")).toBe("你好-世界-cafe");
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
    // Raw marker text outside a valid ZIP local header is not OOXML.
    expect(
      sniffMimeType(
        new TextEncoder().encode("PK\x03\x04xxxxword/document.xml"),
      ),
    ).toBe("application/zip");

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

  it("ledger: stock movements guard minimum and status derivation", () => {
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
  });
});
