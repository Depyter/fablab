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
const wall = (
  year: number,
  month: number,
  day: number,
  hour: number,
  minute = 0,
  second = 0,
) => ({
  year,
  month,
  day,
  hour,
  minute,
  second,
});
const eq = (actual: unknown, expected: unknown) =>
  expect(actual).toEqual(expected);
const throws = (fn: () => unknown, pattern?: RegExp | string) =>
  expect(fn).toThrow(pattern);
describe("zonedTime (IANA/DST)", () => {
  it("Manila fixed +480; New York standard/daylight offsets", () => {
    for (const [day, hour, zone, expected] of [
      ["2026-01-15", 12, "Asia/Manila", 480],
      ["2026-01-15", 12, "America/New_York", -300],
      ["2026-07-15", 12, "America/New_York", -240],
    ] as const) {
      expect(getTimezoneOffsetMinutes(at(day, hour), zone)).toBe(expected);
    }
  });
  it("DST gap: reject by default, shift-forward on request", () => {
    const gap = wall(2026, 3, 8, 2, 30);
    throws(() => wallTimeToEpoch(gap, "America/New_York"), /Nonexistent/);
    const shifted = wallTimeToEpoch(gap, "America/New_York", {
      onGap: "shift-forward",
    });
    expect(shifted.resolution).toBe("gap-shifted");
    expect(shifted.epochMs).toBe(Date.parse("2026-03-08T07:30:00.000Z"));
    expect(wallPartsAt(shifted.epochMs, "America/New_York").hour).toBe(3);
  });
  it("DST overlap: earlier vs later differ by one hour; reject option throws", () => {
    const overlap = wall(2026, 11, 1, 1, 30);
    const earlier = wallTimeToEpoch(overlap, "America/New_York");
    const later = wallTimeToEpoch(overlap, "America/New_York", {
      onAmbiguous: "later",
    });
    eq(earlier, {
      epochMs: Date.parse("2026-11-01T05:30:00.000Z"),
      resolution: "ambiguous-earlier",
    });
    eq(later, {
      epochMs: Date.parse("2026-11-01T06:30:00.000Z"),
      resolution: "ambiguous-later",
    });
    expect(later.epochMs - earlier.epochMs).toBe(H);
    throws(
      () =>
        wallTimeToEpoch(overlap, "America/New_York", { onAmbiguous: "reject" }),
      /Ambiguous/,
    );
  });
  it("zoned day start and key", () => {
    const ny = wallTimeToEpoch(wall(2026, 3, 8, 12), "America/New_York");
    expect(
      wallPartsAt(
        zonedDayStart(ny.epochMs, "America/New_York"),
        "America/New_York",
      ),
    ).toMatchObject({ hour: 0, minute: 0 });
    expect(zonedDayKey(at("2026-05-02", 20), "Asia/Manila")).toBe("2026-05-02");
    expect(zonedDayKey(at("2026-05-02", 20), "America/Los_Angeles")).toBe(
      "2026-05-02",
    );
  });
  it("zoned recurrence stays at 9am wall-clock across DST; zoned quiet hours", () => {
    const first = wallTimeToEpoch(wall(2026, 3, 6, 9), "America/New_York");
    const occ = expandRecurrenceZoned({
      rule: { freq: "daily", interval: 1, count: 3 },
      firstStartTime: first.epochMs,
      firstEndTime: first.epochMs + H,
      timeZone: "America/New_York",
    });
    eq(
      occ.map((o) => wallPartsAt(o.startTime, "America/New_York").hour),
      [9, 9, 9],
    );
    const [firstOcc, secondOcc, thirdOcc] = occ;
    expect(
      firstOcc && secondOcc && secondOcc.startTime - firstOcc.startTime,
    ).toBe(24 * H);
    expect(
      secondOcc && thirdOcc && thirdOcc.startTime - secondOcc.startTime,
    ).toBe(23 * H);
    const night = wallTimeToEpoch(wall(2026, 5, 2, 23), "America/New_York");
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
    const secondOneTen = wallTimeToEpoch(
      wall(2026, 11, 1, 1, 10),
      "America/New_York",
      {
        onAmbiguous: "later",
      },
    ).epochMs;
    const secondOneThirty = wallTimeToEpoch(
      wall(2026, 11, 1, 1, 30),
      "America/New_York",
      {
        onAmbiguous: "later",
      },
    ).epochMs;
    expect(secondOneTen).toBeGreaterThan(
      wallTimeToEpoch(wall(2026, 11, 1, 1, 30), "America/New_York", {
        onAmbiguous: "earlier",
      }).epochMs,
    );
    const result = applyQuietHoursZoned(secondOneTen, {
      startMinuteOfDay: 22 * 60,
      endMinuteOfDay: 1 * 60 + 30,
      timeZone: "America/New_York",
    });
    expect(result).toBe(secondOneThirty);
    expect(result).toBeGreaterThan(secondOneTen);
    const quiet = {
      startMinuteOfDay: 22 * 60,
      endMinuteOfDay: 1 * 60 + 30,
      timeZone: "America/New_York",
    };
    const base = wallTimeToEpoch(
      wall(2026, 11, 1, 0, 42),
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
    expect(maxConcurrentUsage(wins)).toBe(4);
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
    ).toMatchObject({ allowed: false, reasons: ["actor-not-allowed"] });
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
    eq(
      evaluateTransition(def, {
        from: "pending",
        to: "approved",
        actor: "staff",
        guards: { makerAssigned: true },
      }),
      {
        allowed: true,
        reasons: [],
        effects: ["seat-reserved", "email-confirmed"],
        compensations: [],
      },
    );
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
    eq(
      evaluateTransition(def, { from: "pending", to: "paid", actor: "staff" })
        .reasons,
      ["unknown-transition"],
    );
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
    throws(
      () =>
        quotePriceBook(book, {
          selections: [{ itemId: "ticket", quantity: 0 }],
        }),
      /quantity/,
    );
  });
  it("tax exclusive adds on top; inclusive carves out of the total", () => {
    const ex = quotePriceBook(book, {
      selections: [{ itemId: "ticket" }],
      tax: { rateBp: 1200 },
    });
    expect(ex).toMatchObject({
      netCents: 10_000,
      taxCents: 1200,
      totalCents: 11_200,
    });
    const inc = quotePriceBook(book, {
      selections: [{ itemId: "ticket" }],
      tax: { rateBp: 1200, inclusive: true },
    });
    expect(inc).toMatchObject({
      totalCents: 10_000,
      netCents: 10_000,
      taxCents: 1071,
    });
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
    eq(best.appliedCoupons, ["P10"]);
    expect(best.couponDiscountCents).toBe(1000);
    eq(best.skippedCoupons, [{ code: "BIG", reason: "below-minimum" }]);
    expect(best.totalCents).toBe(9000);
    const stacked = quotePriceBook(book, {
      selections: [{ itemId: "ticket" }],
      coupons,
      couponsStack: true,
    });
    eq(stacked.appliedCoupons, ["P10", "F500"]);
    expect(stacked.couponDiscountCents).toBe(1500);
  });
  it("refund tiers by time before event; allocation is exact", () => {
    const start = at("2026-05-10", 9);
    const tiers = [
      { minMinutesBefore: 0, refundBp: 5000 },
      { minMinutesBefore: 1440, refundBp: 10_000 },
    ];
    for (const [offsetHours, expected] of [
      [-48, 10_000],
      [-12, 5000],
      [1, 0],
    ] as const) {
      expect(
        computeRefund({
          paidCents: 10_000,
          eventStartTime: start,
          now: start + offsetHours * H,
          tiers,
        }).refundCents,
      ).toBe(expected);
    }
    eq(allocateCents(1000, [1, 1, 1]), [334, 333, 333]);
    eq(allocateCents(101, [1, 0, 1]), [51, 0, 50]);
    eq(allocateCents(0, [1, 2]), [0, 0]);
    throws(() => allocateCents(10, [0, 0]), /positive/);
  });
  it("computeRefund rejects non-finite/unsafe timestamps instead of mis-tiering", () => {
    const tiers = [{ minMinutesBefore: 0, refundBp: 5000 }];
    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      1.5,
    ]) {
      throws(
        () =>
          computeRefund({
            paidCents: 10_000,
            eventStartTime: bad,
            now: 0,
            tiers,
          }),
        /safe integer timestamp/,
      );
      throws(
        () =>
          computeRefund({
            paidCents: 10_000,
            eventStartTime: 0,
            now: bad,
            tiers,
          }),
        /safe integer timestamp/,
      );
    }
    throws(
      () => computeRefund({ paidCents: -1, eventStartTime: 0, now: 0, tiers }),
      /minor units/,
    );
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
    expect(r.errors).toContainEqual(
      expect.objectContaining({ key: "endDate", code: "order" }),
    );
    eq(r.cleaned.extras, ["parking", "shirt"]);
    eq(r.cleaned.tags, ["a", "b"]);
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
    eq(
      bad.errors.map((e) => `${e.key}:${e.code}`),
      ["extras:option", "phone:format"],
    );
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
    eq(
      rs.map((r) => r.fireAt),
      [start - 1440 * 60_000, start - 60 * 60_000, start],
    );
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
    expect(
      sniffMimeType(
        new TextEncoder().encode("PK\x03\x04xxxxword/document.xml"),
      ),
    ).toBe("application/zip");
    eq(
      aggregateModerationResults([
        { flagged: false, categories: [] },
        { flagged: true, categories: ["violence", "harassment"] },
        { flagged: true, categories: ["harassment"] },
      ]),
      { flagged: true, categories: ["harassment", "violence"] },
    );
    expect(
      aggregateModerationResults(
        [{ flagged: true, categories: ["violence"] }],
        {
          onlyCategories: ["sexual"],
        },
      ).flagged,
    ).toBe(false);
    eq(canSubmitWithModeration({ status: "clean" }), { allowed: true });
    expect(canSubmitWithModeration({ status: "pending" }).allowed).toBe(false);
    expect(canSubmitWithModeration({ status: "skipped-no-key" }).reason).toBe(
      "moderation-skipped",
    );
  });
  it("ledger: stock movements guard minimum and status derivation", () => {
    expect(applyStockMovement({ currentMilli: 5000, deltaMilli: -2000 })).toBe(
      3000,
    );
    throws(
      () => applyStockMovement({ currentMilli: 1000, deltaMilli: -2000 }),
      /below minimum/,
    );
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
