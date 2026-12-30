import { describe, expect, it } from "vitest";
import type { Coupon, PriceBook } from "./index";
import {
  buildWorkflow,
  canTransition,
  quotePriceBook,
  reachableStates,
  validateForm,
  validateWorkflowDefinition,
} from "./index";
import {
  DEFAULT_STATUS_LABELS,
  FABRICATION_WORKFLOW,
  getStatusLabel,
  getWorkflow,
  isKnownType,
  isPayableStatus,
  isValidTransition,
  PROJECT_STATUSES,
  WORKFLOWS,
  WORKSHOP_WORKFLOW,
} from "./presets/fablab/index";

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

describe("pricingEngine", () => {
  const book = {
    id: "fablab-main",
    currency: "PHP",
    items: [
      { id: "ws", kind: "flat" as const, amountCents: 50_000 },
      {
        id: "fab",
        kind: "time" as const,
        setupFeeCents: 15_000,
        timeRateCents: 30_000,
        unitName: "hour" as const,
        variants: [
          { name: "UP", setupFeeCents: 10_000, timeRateCents: 20_000 },
        ],
      },
    ],
  };

  it("quotes flat + time + materials with discount and deposit, all exact centavos", () => {
    const q = quotePriceBook(book, {
      selections: [
        { itemId: "ws" },
        {
          itemId: "fab",
          variant: "UP",
          durationMinutes: 90, // 1.5h * ₱200 = ₱300
          materials: [
            { unitPriceCents: 333, quantityMilli: 1500 }, // 1.5 * 333 = 499.5 -> 500
            { unitPriceCents: 1000, quantityMilli: 2000 }, // 2 * 1000
          ],
        },
      ],
      discountBp: 1000, // 10%
      depositBp: 5000, // 50% of discounted total
    });
    expect(q.lines[0]?.lineTotalCents).toBe(50_000);
    expect(q.lines[1]).toMatchObject({
      baseFeeCents: 10_000,
      timeCostCents: 30_000,
      materialCostCents: 2500,
    });
    expect(q.subtotalCents).toBe(92_500);
    expect(q.discountCents).toBe(9250);
    expect(q.totalCents).toBe(83_250);
    expect(q.depositCents).toBe(41_625);
    expect(q.balanceDueCents).toBe(41_625);
    expect(q.totalCents + q.discountCents).toBe(q.subtotalCents);
  });

  it("rejects unknown items, bad basis points, and bad quantities", () => {
    expect(() =>
      quotePriceBook(book, { selections: [{ itemId: "nope" }] }),
    ).toThrow(/unknown price item/);
    expect(() =>
      quotePriceBook(book, { selections: [], discountBp: 10001 }),
    ).toThrow(/basis-point/);
    expect(() =>
      quotePriceBook(book, {
        selections: [
          {
            itemId: "ws",
            materials: [{ unitPriceCents: 1, quantityMilli: -5 }],
          },
        ],
      }),
    ).toThrow(/quantityMilli/);
    expect(() =>
      quotePriceBook({ ...book, currency: "php" }, { selections: [] }),
    ).toThrow(/currency/);
  });

  it("100% discount yields 0 total and 0 deposit, never negative", () => {
    const q = quotePriceBook(book, {
      selections: [{ itemId: "ws" }],
      discountBp: 10_000,
      depositBp: 5000,
    });
    expect(q.totalCents).toBe(0);
    expect(q.depositCents).toBe(0);
    expect(q.balanceDueCents).toBe(0);
  });

  it("regression: exact round-half-up time costs (11min@150/hr=28, 21min@90/hr=32; minute/day exact)", () => {
    const hourly = (timeRateCents: number): PriceBook => ({
      id: "h",
      currency: "PHP",
      items: [
        {
          id: "t",
          kind: "time",
          setupFeeCents: 0,
          timeRateCents,
          unitName: "hour",
        },
      ],
    });
    expect(
      quotePriceBook(hourly(150), {
        selections: [{ itemId: "t", durationMinutes: 11 }],
      }).lines[0]?.timeCostCents,
    ).toBe(28);
    expect(
      quotePriceBook(hourly(90), {
        selections: [{ itemId: "t", durationMinutes: 21 }],
      }).lines[0]?.timeCostCents,
    ).toBe(32);

    const minute = quotePriceBook(
      {
        id: "m",
        currency: "PHP",
        items: [
          {
            id: "t",
            kind: "time",
            setupFeeCents: 0,
            timeRateCents: 150,
            unitName: "minute",
          },
        ],
      },
      { selections: [{ itemId: "t", durationMinutes: 11 }] },
    );
    expect(minute.lines[0]?.timeCostCents).toBe(1650);

    const day = quotePriceBook(
      {
        id: "d",
        currency: "PHP",
        items: [
          {
            id: "t",
            kind: "time",
            setupFeeCents: 1000,
            timeRateCents: 100_000,
            unitName: "day",
          },
        ],
      },
      { selections: [{ itemId: "t", durationMinutes: 1440 }] },
    );
    expect(day.lines[0]).toMatchObject({
      timeCostCents: 100_000,
      lineTotalCents: 101_000,
    });
    expect(
      quotePriceBook(hourly(1), {
        selections: [{ itemId: "t", durationMinutes: 30 }],
      }).lines[0]?.timeCostCents,
    ).toBe(1); // exact 0.5 cent rounds half-up
  });

  it("time variant unitName overrides the base unit; overlapping variants price independently", () => {
    const bookWithUnits: PriceBook = {
      id: "units",
      currency: "PHP",
      items: [
        {
          id: "fab",
          kind: "time",
          setupFeeCents: 1000,
          timeRateCents: 30_000,
          unitName: "hour",
          variants: [
            {
              name: "per-min",
              setupFeeCents: 500,
              timeRateCents: 150,
              unitName: "minute",
            },
            {
              name: "per-day",
              setupFeeCents: 2000,
              timeRateCents: 100_000,
              unitName: "day",
            },
            { name: "hourly-cheap", setupFeeCents: 0, timeRateCents: 6000 },
          ],
        },
      ],
    };
    const perMinute = quotePriceBook(bookWithUnits, {
      selections: [{ itemId: "fab", variant: "per-min", durationMinutes: 11 }],
    });
    expect(perMinute.lines[0]).toMatchObject({
      variant: "per-min",
      baseFeeCents: 500,
      timeCostCents: 1650,
      lineTotalCents: 2150,
    });

    // 60 minutes at 100000/day = 4167, not the base hourly 30000.
    const perDay = quotePriceBook(bookWithUnits, {
      selections: [{ itemId: "fab", variant: "per-day", durationMinutes: 60 }],
    });
    expect(perDay.lines[0]).toMatchObject({
      variant: "per-day",
      baseFeeCents: 2000,
      timeCostCents: 4167,
    });

    // Variant without unitName inherits the base "hour" unit.
    const inherited = quotePriceBook(bookWithUnits, {
      selections: [
        { itemId: "fab", variant: "hourly-cheap", durationMinutes: 90 },
      ],
    });
    expect(inherited.lines[0]).toMatchObject({
      baseFeeCents: 0,
      timeCostCents: 9000,
    });

    // Two variant lines in one quote use their own variants/units.
    const both = quotePriceBook(bookWithUnits, {
      selections: [
        { itemId: "fab", variant: "per-min", durationMinutes: 11 },
        { itemId: "fab", variant: "per-day", durationMinutes: 1440 },
      ],
    });
    expect(both.lines.map((l) => l.timeCostCents)).toEqual([1650, 100_000]);

    // Default/absent variant uses base item terms; unknown names keep the
    // documented legacy fallback to base rates.
    const base = quotePriceBook(bookWithUnits, {
      selections: [{ itemId: "fab", variant: "Default", durationMinutes: 60 }],
    });
    expect(base.lines[0]).toMatchObject({
      variant: null,
      baseFeeCents: 1000,
      timeCostCents: 30_000,
    });
    const unknown = quotePriceBook(bookWithUnits, {
      selections: [{ itemId: "fab", variant: "NOPE", durationMinutes: 60 }],
    });
    expect(unknown.lines[0]).toMatchObject({
      variant: "NOPE",
      baseFeeCents: 1000,
      timeCostCents: 30_000,
    });
  });

  it("rejects unknown time units on base items and variants", () => {
    const badBase = {
      id: "bad",
      currency: "PHP",
      items: [
        {
          id: "t",
          kind: "time",
          setupFeeCents: 0,
          timeRateCents: 100,
          unitName: "week",
        },
      ],
    } as unknown as PriceBook;
    expect(() =>
      quotePriceBook(badBase, {
        selections: [{ itemId: "t", durationMinutes: 1 }],
      }),
    ).toThrow(/Unknown time unit/);
    const badVariant = {
      id: "bad",
      currency: "PHP",
      items: [
        {
          id: "t",
          kind: "time",
          setupFeeCents: 0,
          timeRateCents: 100,
          unitName: "hour",
          variants: [
            {
              name: "bad",
              setupFeeCents: 0,
              timeRateCents: 100,
              unitName: "week",
            },
          ],
        },
      ],
    } as unknown as PriceBook;
    expect(() =>
      quotePriceBook(badVariant, {
        selections: [{ itemId: "t", variant: "bad", durationMinutes: 1 }],
      }),
    ).toThrow(/Unknown time unit/);
  });

  it("rejects unknown item kinds and unknown coupon kinds", () => {
    const badBook = {
      id: "bad",
      currency: "PHP",
      items: [{ id: "x", kind: "mystery", amountCents: 100 }],
    } as unknown as PriceBook;
    expect(() => quotePriceBook(badBook, { selections: [] })).toThrow(
      /unknown price item kind/,
    );
    expect(() =>
      quotePriceBook(badBook, { selections: [{ itemId: "x" }] }),
    ).toThrow(/unknown price item kind/);

    const badCoupons: Coupon[] = [
      {
        code: "X",
        kind: "bogus",
        amountCents: 100,
        minSubtotalCents: 999_999,
      } as unknown as Coupon,
    ];
    expect(() =>
      quotePriceBook(book, {
        selections: [{ itemId: "ws" }],
        coupons: badCoupons,
      }),
    ).toThrow(/unknown coupon kind/);
  });

  it("validates every coupon field before the below-minimum skip", () => {
    const quoteWith = (coupon: unknown) =>
      quotePriceBook(book, {
        selections: [{ itemId: "ws" }],
        coupons: [coupon as Coupon],
      });
    expect(() =>
      quoteWith({
        code: "P",
        kind: "percent",
        valueBp: 10_001,
        minSubtotalCents: 999_999,
      }),
    ).toThrow(/basis-point/);
    expect(() =>
      quoteWith({
        code: "P",
        kind: "percent",
        valueBp: -1,
        minSubtotalCents: 999_999,
      }),
    ).toThrow(/basis-point/);
    expect(() =>
      quoteWith({
        code: "P",
        kind: "percent",
        valueBp: 1.5,
        minSubtotalCents: 999_999,
      }),
    ).toThrow(/basis-point/);
    expect(() =>
      quoteWith({
        code: "F",
        kind: "fixed",
        amountCents: -1,
        minSubtotalCents: 999_999,
      }),
    ).toThrow(/minor units/);
    expect(() =>
      quoteWith({
        code: "F",
        kind: "fixed",
        amountCents: 1.5,
        minSubtotalCents: 999_999,
      }),
    ).toThrow(/minor units/);
    expect(() =>
      quoteWith({
        code: "P",
        kind: "percent",
        valueBp: 100,
        minSubtotalCents: -1,
      }),
    ).toThrow(/minor units/);
    expect(() =>
      quoteWith({
        code: "P",
        kind: "percent",
        valueBp: 100,
        maxDiscountCents: -1,
      }),
    ).toThrow(/minor units/);
    expect(() =>
      quoteWith({ code: "", kind: "percent", valueBp: 100 }),
    ).toThrow(/coupon code/);
    expect(() =>
      quoteWith({ code: "   ", kind: "percent", valueBp: 100 }),
    ).toThrow(/coupon code/);
    expect(() =>
      quoteWith({ code: 123, kind: "percent", valueBp: 100 }),
    ).toThrow(/coupon code/);
    expect(() =>
      quotePriceBook(book, {
        selections: [{ itemId: "ws" }],
        coupons: [
          {
            code: "DUP",
            kind: "fixed",
            amountCents: 100,
            minSubtotalCents: 999_999,
          },
          {
            code: "DUP",
            kind: "fixed",
            amountCents: 200,
            minSubtotalCents: 999_999,
          },
        ],
      }),
    ).toThrow(/duplicate coupon code/);

    const skipped = quotePriceBook(book, {
      selections: [{ itemId: "ws" }],
      coupons: [
        {
          code: "BIGFIX",
          kind: "fixed",
          amountCents: 500,
          minSubtotalCents: 999_999,
        },
      ],
    });
    expect(skipped.skippedCoupons).toEqual([
      { code: "BIGFIX", reason: "below-minimum" },
    ]);
    expect(skipped.couponDiscountCents).toBe(0);
  });

  it("throws on unsafe integer overflow across all money arithmetic sites", () => {
    const half = Math.ceil(MAX_SAFE / 2);
    const flatBook = (amountCents: number): PriceBook => ({
      id: "t",
      currency: "PHP",
      items: [{ id: "x", kind: "flat", amountCents }],
    });
    const timeBook = (
      setupFeeCents: number,
      timeRateCents: number,
      unitName: "minute" | "hour",
    ): PriceBook => ({
      id: "t",
      currency: "PHP",
      items: [
        { id: "t", kind: "time", setupFeeCents, timeRateCents, unitName },
      ],
    });

    // flat baseFee * quantity
    expect(() =>
      quotePriceBook(flatBook(half), {
        selections: [{ itemId: "x", quantity: 2 }],
      }),
    ).toThrow(/safe integer/);
    // time (setup + time cost) * quantity (setup*qty alone would fit)
    expect(() =>
      quotePriceBook(timeBook(half - 1, 1, "minute"), {
        selections: [{ itemId: "t", quantity: 2, durationMinutes: 1 }],
      }),
    ).toThrow(/safe integer/);
    // time setup * quantity
    expect(() =>
      quotePriceBook(timeBook(half, 0, "hour"), {
        selections: [{ itemId: "t", quantity: 2, durationMinutes: 0 }],
      }),
    ).toThrow(/safe integer/);
    // setup + time cost per unit
    expect(() =>
      quotePriceBook(timeBook(MAX_SAFE, 1, "minute"), {
        selections: [{ itemId: "t", durationMinutes: 1 }],
      }),
    ).toThrow(/safe integer/);
    // time cost multiplication overflow
    expect(() =>
      quotePriceBook(timeBook(0, MAX_SAFE, "minute"), {
        selections: [{ itemId: "t", durationMinutes: 2 }],
      }),
    ).toThrow(/safe integer/);
    // material product overflow
    expect(() =>
      quotePriceBook(flatBook(0), {
        selections: [
          {
            itemId: "x",
            materials: [{ unitPriceCents: MAX_SAFE, quantityMilli: 1000 }],
          },
        ],
      }),
    ).toThrow(/safe integer/);
    // material accumulation overflow across many individually-safe lines
    const manyMaterials = Array.from({ length: 2000 }, () => ({
      unitPriceCents: MAX_SAFE,
      quantityMilli: 1,
    }));
    expect(() =>
      quotePriceBook(flatBook(0), {
        selections: [{ itemId: "x", materials: manyMaterials }],
      }),
    ).toThrow(/safe integer/);
    // subtotal accumulation overflow
    expect(() =>
      quotePriceBook(flatBook(half), {
        selections: [{ itemId: "x" }, { itemId: "x" }],
      }),
    ).toThrow(/safe integer/);
    // stacked coupon sum overflow
    const bigDiscount = 6_000_000_000_000_000;
    expect(() =>
      quotePriceBook(flatBook(9_000_000_000_000_000), {
        selections: [{ itemId: "x" }],
        couponsStack: true,
        coupons: [
          { code: "A", kind: "fixed", amountCents: bigDiscount },
          { code: "B", kind: "fixed", amountCents: bigDiscount },
        ],
      }),
    ).toThrow(/safe integer/);
    // tax exclusive total overflow (net + tax beyond safe integer)
    expect(() =>
      quotePriceBook(flatBook(MAX_SAFE - 1), {
        selections: [{ itemId: "x" }],
        tax: { rateBp: 1 },
      }),
    ).toThrow(/safe integer/);
    // exclusive tax result overflow (tax alone exceeds safe integer)
    expect(() =>
      quotePriceBook(flatBook(MAX_SAFE), {
        selections: [{ itemId: "x" }],
        tax: { rateBp: 10_001 },
      }),
    ).toThrow(/safe integer/);
    // BigInt basis-point math avoids spurious intermediate overflow for discountBp
    expect(
      quotePriceBook(flatBook(MAX_SAFE), {
        selections: [{ itemId: "x" }],
        discountBp: 10_000,
      }).discountCents,
    ).toBe(MAX_SAFE);
  });
});

describe("workflowEngine", () => {
  const fabDef = {
    id: "fabrication",
    states: Object.keys(WORKFLOWS.FABRICATION.transitions),
    initial: "pending",
    transitions: WORKFLOWS.FABRICATION.transitions,
    // NOTE: 'claimed' is deliberately NOT terminal here — fabrication can revert claimed -> paid.
    terminalStates: [],
    paymentStates: WORKFLOWS.FABRICATION.payableStatuses,
  };

  it("validates the production fabrication graph; workshop 'claimed' is unreachable (warning)", () => {
    expect(validateWorkflowDefinition(fabDef).valid).toBe(true);
    expect(() => buildWorkflow(fabDef)).not.toThrow();

    const wsDef = {
      id: "workshop",
      states: Object.keys(WORKFLOWS.WORKSHOP.transitions),
      initial: "pending",
      transitions: WORKFLOWS.WORKSHOP.transitions,
    };
    const v = validateWorkflowDefinition(wsDef);
    expect(v.valid).toBe(true);
    expect(v.warnings.some((w) => w.includes("'claimed' is unreachable"))).toBe(
      true,
    );
    expect(reachableStates(wsDef, "pending")).not.toContain("claimed");
    expect(reachableStates(fabDef, "pending")).toContain("claimed");
  });

  it("rejects definitions with unknown states and terminal states with outgoing transitions", () => {
    const bad = {
      id: "bad",
      states: ["a", "b"],
      initial: "a",
      transitions: { a: ["nope"] },
    };
    const v = validateWorkflowDefinition(bad);
    expect(v.valid).toBe(false);
    expect(v.errors.some((e) => e.includes("'nope'"))).toBe(true);
    expect(() => buildWorkflow(bad)).toThrow(/Invalid workflow/);

    const badTerminal = { ...fabDef, terminalStates: ["pending"] };
    expect(
      validateWorkflowDefinition(badTerminal).errors.some((e) =>
        e.includes("must not have outgoing"),
      ),
    ).toBe(true);
    expect(canTransition(fabDef, "paid", "claimed")).toBe(true);
  });

  it("fablab workflow preset exports maintain status, label, and transition invariants", () => {
    expect(isKnownType("WORKSHOP")).toBe(true);
    expect(isKnownType("FABRICATION")).toBe(true);
    expect(isKnownType("workshop")).toBe(false);
    expect(isKnownType("GIG")).toBe(false);
    expect(getWorkflow("WORKSHOP")).toBe(WORKSHOP_WORKFLOW);
    expect(getWorkflow("FABRICATION")).toBe(FABRICATION_WORKFLOW);
    expect(() => getWorkflow("UNKNOWN")).toThrow(/Unknown project type/);
    expect(WORKFLOWS).toEqual({
      WORKSHOP: WORKSHOP_WORKFLOW,
      FABRICATION: FABRICATION_WORKFLOW,
    });
    expect(PROJECT_STATUSES).toEqual([
      "pending",
      "approved",
      "rejected",
      "completed",
      "cancelled",
      "paid",
      "claimed",
    ]);
    expect(Object.keys(DEFAULT_STATUS_LABELS).sort()).toEqual(
      [...PROJECT_STATUSES].sort(),
    );
    for (const status of PROJECT_STATUSES) {
      expect(DEFAULT_STATUS_LABELS[status].length).toBeGreaterThan(0);
    }
    for (const workflow of [WORKSHOP_WORKFLOW, FABRICATION_WORKFLOW]) {
      expect(Object.keys(workflow.transitions).sort()).toEqual(
        [...PROJECT_STATUSES].sort(),
      );
      expect(workflow.steps.every((s) => PROJECT_STATUSES.includes(s))).toBe(
        true,
      );
      expect(
        workflow.payableStatuses.every((s) => PROJECT_STATUSES.includes(s)),
      ).toBe(true);
      for (const targets of Object.values(workflow.transitions)) {
        expect(targets.every((s) => PROJECT_STATUSES.includes(s))).toBe(true);
      }
    }
    expect(WORKSHOP_WORKFLOW.type).toBe("WORKSHOP");
    expect(WORKSHOP_WORKFLOW.approvalRequiresMaker).toBe(false);
    expect(FABRICATION_WORKFLOW.type).toBe("FABRICATION");
    expect(FABRICATION_WORKFLOW.approvalRequiresMaker).toBe(true);
    expect(getStatusLabel(WORKSHOP_WORKFLOW, "approved")).toBe("Confirmed");
    expect(getStatusLabel(WORKSHOP_WORKFLOW, "completed")).toBe("Attended");
    expect(getStatusLabel(WORKSHOP_WORKFLOW, "pending")).toBe("Review");
    expect(getStatusLabel(FABRICATION_WORKFLOW, "approved")).toBe(
      "Fabrication",
    );
    expect(getStatusLabel(FABRICATION_WORKFLOW, "completed")).toBe("Payment");
    expect(getStatusLabel(FABRICATION_WORKFLOW, "paid")).toBe("Claim");
    expect(isValidTransition(WORKSHOP_WORKFLOW, "claimed", "pending")).toBe(
      false,
    );
    expect(isValidTransition(FABRICATION_WORKFLOW, "claimed", "paid")).toBe(
      true,
    );
    expect(isPayableStatus(WORKSHOP_WORKFLOW, "pending")).toBe(false);
    expect(isPayableStatus(FABRICATION_WORKFLOW, "claimed")).toBe(true);
  });
});

describe("forms", () => {
  const fields = [
    {
      key: "name",
      label: "Name",
      type: "text" as const,
      required: true,
      minLength: 2,
    },
    { key: "email", label: "Email", type: "email" as const, required: true },
    {
      key: "seats",
      label: "Seats",
      type: "integer" as const,
      required: true,
      min: 1,
      max: 10,
    },
    {
      key: "session",
      label: "Session",
      type: "select" as const,
      options: ["am", "pm"],
    },
    { key: "date", label: "Date", type: "date" as const },
    {
      key: "waiver",
      label: "Waiver",
      type: "boolean" as const,
      required: true,
    },
  ];

  it("accepts and cleans valid input (trimming text, omitting absent optionals)", () => {
    const r = validateForm(fields, {
      name: "  Ada  ",
      email: "ada@example.com",
      seats: 2,
      session: "am",
      date: "2026-02-28",
      waiver: true,
      extra: "ignored",
    });
    expect(r.valid).toBe(true);
    expect(r.cleaned).toEqual({
      name: "Ada",
      email: "ada@example.com",
      seats: 2,
      session: "am",
      date: "2026-02-28",
      waiver: true,
    });
  });

  it("reports every error code deterministically", () => {
    const r = validateForm(fields, {
      // name missing -> required
      email: "not-an-email",
      seats: 99,
      session: "evening",
      date: "2026-02-30",
      waiver: "yes",
    });
    expect(r.valid).toBe(false);
    expect(r.errors.map((e) => `${e.key}:${e.code}`)).toEqual([
      "name:required",
      "email:format",
      "seats:max",
      "session:option",
      "date:format",
      "waiver:type",
    ]);
  });

  it("length, min, and type checks", () => {
    expect(
      validateForm(fields, {
        name: "A",
        email: "a@b.co",
        seats: 0,
        waiver: false,
      }).errors.map((e) => e.code),
    ).toEqual(["minLength", "min"]);
    expect(
      validateForm(fields, {
        name: "Ada",
        email: "a@b.co",
        seats: 1.5,
        waiver: false,
      }).errors,
    ).toContainEqual(expect.objectContaining({ key: "seats", code: "type" }));
    expect(() =>
      validateForm([{ key: "x", label: "X", type: "select" as const }], {}),
    ).toThrow(/options/);
  });
});
