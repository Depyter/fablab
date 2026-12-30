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
const throws = (fn: () => unknown, pattern?: RegExp | string) =>
  expect(fn).toThrow(pattern);
const eq = (actual: unknown, expected: unknown) =>
  expect(actual).toEqual(expected);
describe("pricingEngine", () => {
  const book: PriceBook = {
    id: "fablab-main",
    currency: "PHP",
    items: [
      { id: "ws", kind: "flat", amountCents: 50_000 },
      {
        id: "fab",
        kind: "time",
        setupFeeCents: 15_000,
        timeRateCents: 30_000,
        unitName: "hour",
        variants: [
          { name: "UP", setupFeeCents: 10_000, timeRateCents: 20_000 },
        ],
      },
    ],
  };
  type Req = Parameters<typeof quotePriceBook>[1];
  const quote = (
    b: PriceBook,
    selections: Req["selections"],
    extra: Partial<Omit<Req, "selections">> = {},
  ) => quotePriceBook(b, { selections, ...extra });
  const timeBook = (
    rate: number,
    unit: "minute" | "hour" | "day",
  ): PriceBook => ({
    id: "h",
    currency: "PHP",
    items: [
      {
        id: "t",
        kind: "time",
        setupFeeCents: 0,
        timeRateCents: rate,
        unitName: unit,
      },
    ],
  });
  it("quotes flat + time + materials with discount and deposit, all exact centavos", () => {
    const q = quote(
      book,
      [
        { itemId: "ws" },
        {
          itemId: "fab",
          variant: "UP",
          durationMinutes: 90,
          materials: [
            { unitPriceCents: 333, quantityMilli: 1500 },
            { unitPriceCents: 1000, quantityMilli: 2000 },
          ],
        },
      ],
      { discountBp: 1000, depositBp: 5000 },
    );
    expect(q.lines[0]?.lineTotalCents).toBe(50_000);
    expect(q.lines[1]).toMatchObject({
      baseFeeCents: 10_000,
      timeCostCents: 30_000,
      materialCostCents: 2500,
    });
    expect(q).toMatchObject({
      subtotalCents: 92_500,
      discountCents: 9250,
      totalCents: 83_250,
      depositCents: 41_625,
      balanceDueCents: 41_625,
    });
    expect(q.totalCents + q.discountCents).toBe(q.subtotalCents);
  });
  it("rejects unknown items, bad basis points, and bad quantities", () => {
    throws(() => quote(book, [{ itemId: "nope" }]), /unknown price item/);
    throws(() => quote(book, [], { discountBp: 10001 }), /basis-point/);
    throws(
      () =>
        quote(book, [
          {
            itemId: "ws",
            materials: [{ unitPriceCents: 1, quantityMilli: -5 }],
          },
        ]),
      /quantityMilli/,
    );
    throws(() => quote({ ...book, currency: "php" }, []), /currency/);
  });
  it("100% discount yields 0 total and 0 deposit, never negative", () => {
    const q = quote(book, [{ itemId: "ws" }], {
      discountBp: 10_000,
      depositBp: 5000,
    });
    expect(q).toMatchObject({
      totalCents: 0,
      depositCents: 0,
      balanceDueCents: 0,
    });
  });
  it("regression: exact round-half-up time costs (11min@150/hr=28, 21min@90/hr=32; minute/day exact)", () => {
    for (const [rate, minutes, expected] of [
      [150, 11, 28],
      [90, 21, 32],
      [1, 30, 1],
    ] as const) {
      expect(
        quote(timeBook(rate, "hour"), [
          { itemId: "t", durationMinutes: minutes },
        ]).lines[0]?.timeCostCents,
      ).toBe(expected);
    }
    expect(
      quote(timeBook(150, "minute"), [{ itemId: "t", durationMinutes: 11 }])
        .lines[0]?.timeCostCents,
    ).toBe(1650);
    const dayBook: PriceBook = {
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
    };
    expect(
      quote(dayBook, [{ itemId: "t", durationMinutes: 1440 }]).lines[0],
    ).toMatchObject({
      timeCostCents: 100_000,
      lineTotalCents: 101_000,
    });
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
    for (const [variant, durationMinutes, expected] of [
      [
        "per-min",
        11,
        {
          variant: "per-min",
          baseFeeCents: 500,
          timeCostCents: 1650,
          lineTotalCents: 2150,
        },
      ],
      [
        "per-day",
        60,
        { variant: "per-day", baseFeeCents: 2000, timeCostCents: 4167 },
      ],
      ["hourly-cheap", 90, { baseFeeCents: 0, timeCostCents: 9000 }],
      [
        "Default",
        60,
        { variant: null, baseFeeCents: 1000, timeCostCents: 30_000 },
      ],
      [
        "NOPE",
        60,
        { variant: "NOPE", baseFeeCents: 1000, timeCostCents: 30_000 },
      ],
    ] as const) {
      expect(
        quote(bookWithUnits, [{ itemId: "fab", variant, durationMinutes }])
          .lines[0],
      ).toMatchObject(expected);
    }
    expect(
      quote(bookWithUnits, [
        { itemId: "fab", variant: "per-min", durationMinutes: 11 },
        { itemId: "fab", variant: "per-day", durationMinutes: 1440 },
      ]).lines.map((l) => l.timeCostCents),
    ).toEqual([1650, 100_000]);
  });
  it("rejects unknown time units on base items and variants", () => {
    const base = {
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
    } as never;
    throws(
      () => quote(base, [{ itemId: "t", durationMinutes: 1 }]),
      /Unknown time unit/,
    );
    const variant = {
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
    } as never;
    throws(
      () =>
        quote(variant, [{ itemId: "t", variant: "bad", durationMinutes: 1 }]),
      /Unknown time unit/,
    );
  });
  it("rejects unknown item kinds and unknown coupon kinds", () => {
    const badBook = {
      id: "bad",
      currency: "PHP",
      items: [{ id: "x", kind: "mystery", amountCents: 100 }],
    } as never;
    throws(() => quote(badBook, []), /unknown price item kind/);
    throws(() => quote(badBook, [{ itemId: "x" }]), /unknown price item kind/);
    const badCoupons = [
      { code: "X", kind: "bogus", amountCents: 100, minSubtotalCents: 999_999 },
    ] as never;
    throws(
      () => quote(book, [{ itemId: "ws" }], { coupons: badCoupons }),
      /unknown coupon kind/,
    );
  });
  it("validates every coupon field before the below-minimum skip", () => {
    const quoteWith = (coupon: unknown) =>
      quote(book, [{ itemId: "ws" }], { coupons: [coupon as Coupon] });
    const invalid: Array<[unknown, RegExp]> = [
      [
        {
          code: "P",
          kind: "percent",
          valueBp: 10_001,
          minSubtotalCents: 999_999,
        },
        /basis-point/,
      ],
      [
        { code: "P", kind: "percent", valueBp: -1, minSubtotalCents: 999_999 },
        /basis-point/,
      ],
      [
        { code: "P", kind: "percent", valueBp: 1.5, minSubtotalCents: 999_999 },
        /basis-point/,
      ],
      [
        {
          code: "F",
          kind: "fixed",
          amountCents: -1,
          minSubtotalCents: 999_999,
        },
        /minor units/,
      ],
      [
        {
          code: "F",
          kind: "fixed",
          amountCents: 1.5,
          minSubtotalCents: 999_999,
        },
        /minor units/,
      ],
      [
        { code: "P", kind: "percent", valueBp: 100, minSubtotalCents: -1 },
        /minor units/,
      ],
      [
        { code: "P", kind: "percent", valueBp: 100, maxDiscountCents: -1 },
        /minor units/,
      ],
      [{ code: "", kind: "percent", valueBp: 100 }, /coupon code/],
      [{ code: "   ", kind: "percent", valueBp: 100 }, /coupon code/],
      [{ code: 123, kind: "percent", valueBp: 100 }, /coupon code/],
    ];
    for (const [coupon, pattern] of invalid)
      throws(() => quoteWith(coupon), pattern);
    throws(
      () =>
        quote(book, [{ itemId: "ws" }], {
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
      /duplicate coupon code/,
    );
    const skipped = quote(book, [{ itemId: "ws" }], {
      coupons: [
        {
          code: "BIGFIX",
          kind: "fixed",
          amountCents: 500,
          minSubtotalCents: 999_999,
        },
      ],
    });
    eq(skipped.skippedCoupons, [{ code: "BIGFIX", reason: "below-minimum" }]);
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
    const manyMaterials = Array.from({ length: 2000 }, () => ({
      unitPriceCents: MAX_SAFE,
      quantityMilli: 1,
    }));
    const bigDiscount = 6_000_000_000_000_000;
    const overflowing: Array<() => unknown> = [
      () => quote(flatBook(half), [{ itemId: "x", quantity: 2 }]),
      () =>
        quote(timeBook(half - 1, 1, "minute"), [
          { itemId: "t", quantity: 2, durationMinutes: 1 },
        ]),
      () =>
        quote(timeBook(half, 0, "hour"), [
          { itemId: "t", quantity: 2, durationMinutes: 0 },
        ]),
      () =>
        quote(timeBook(MAX_SAFE, 1, "minute"), [
          { itemId: "t", durationMinutes: 1 },
        ]),
      () =>
        quote(timeBook(0, MAX_SAFE, "minute"), [
          { itemId: "t", durationMinutes: 2 },
        ]),
      () =>
        quote(flatBook(0), [
          {
            itemId: "x",
            materials: [{ unitPriceCents: MAX_SAFE, quantityMilli: 1000 }],
          },
        ]),
      () => quote(flatBook(0), [{ itemId: "x", materials: manyMaterials }]),
      () => quote(flatBook(half), [{ itemId: "x" }, { itemId: "x" }]),
      () =>
        quote(flatBook(9_000_000_000_000_000), [{ itemId: "x" }], {
          couponsStack: true,
          coupons: [
            { code: "A", kind: "fixed", amountCents: bigDiscount },
            { code: "B", kind: "fixed", amountCents: bigDiscount },
          ],
        }),
      () =>
        quote(flatBook(MAX_SAFE - 1), [{ itemId: "x" }], {
          tax: { rateBp: 1 },
        }),
      () =>
        quote(flatBook(MAX_SAFE), [{ itemId: "x" }], {
          tax: { rateBp: 10_001 },
        }),
    ];
    for (const run of overflowing) throws(run, /safe integer/);
    expect(
      quote(flatBook(MAX_SAFE), [{ itemId: "x" }], { discountBp: 10_000 })
        .discountCents,
    ).toBe(MAX_SAFE);
  });
});
describe("workflowEngine", () => {
  const fabDef = {
    id: "fabrication",
    states: Object.keys(WORKFLOWS.FABRICATION.transitions),
    initial: "pending",
    transitions: WORKFLOWS.FABRICATION.transitions,
    terminalStates: [],
    paymentStates: WORKFLOWS.FABRICATION.payableStatuses,
  };
  const wsDef = {
    id: "workshop",
    states: Object.keys(WORKFLOWS.WORKSHOP.transitions),
    initial: "pending",
    transitions: WORKFLOWS.WORKSHOP.transitions,
  };
  it("validates production graphs; workshop 'claimed' is unreachable (warning)", () => {
    expect(validateWorkflowDefinition(fabDef).valid).toBe(true);
    expect(() => buildWorkflow(fabDef)).not.toThrow();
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
    throws(() => buildWorkflow(bad), /Invalid workflow/);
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
    throws(() => getWorkflow("UNKNOWN"), /Unknown project type/);
    eq(WORKFLOWS, {
      WORKSHOP: WORKSHOP_WORKFLOW,
      FABRICATION: FABRICATION_WORKFLOW,
    });
    eq(PROJECT_STATUSES, [
      "pending",
      "approved",
      "rejected",
      "completed",
      "cancelled",
      "paid",
      "claimed",
    ]);
    eq(Object.keys(DEFAULT_STATUS_LABELS).sort(), [...PROJECT_STATUSES].sort());
    for (const status of PROJECT_STATUSES)
      expect(DEFAULT_STATUS_LABELS[status].length).toBeGreaterThan(0);
    for (const workflow of [WORKSHOP_WORKFLOW, FABRICATION_WORKFLOW]) {
      eq(
        Object.keys(workflow.transitions).sort(),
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
    expect(WORKSHOP_WORKFLOW).toMatchObject({
      type: "WORKSHOP",
      approvalRequiresMaker: false,
    });
    expect(FABRICATION_WORKFLOW).toMatchObject({
      type: "FABRICATION",
      approvalRequiresMaker: true,
    });
    for (const [workflow, status, label] of [
      [WORKSHOP_WORKFLOW, "approved", "Confirmed"],
      [WORKSHOP_WORKFLOW, "completed", "Attended"],
      [WORKSHOP_WORKFLOW, "pending", "Review"],
      [FABRICATION_WORKFLOW, "approved", "Fabrication"],
      [FABRICATION_WORKFLOW, "completed", "Payment"],
      [FABRICATION_WORKFLOW, "paid", "Claim"],
    ] as const) {
      expect(getStatusLabel(workflow, status)).toBe(label);
    }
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
  it("accepts and cleans valid input, reports errors, and checks lengths/types", () => {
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
    eq(r.cleaned, {
      name: "Ada",
      email: "ada@example.com",
      seats: 2,
      session: "am",
      date: "2026-02-28",
      waiver: true,
    });
    const bad = validateForm(fields, {
      email: "not-an-email",
      seats: 99,
      session: "evening",
      date: "2026-02-30",
      waiver: "yes",
    });
    expect(bad.valid).toBe(false);
    eq(
      bad.errors.map((e) => `${e.key}:${e.code}`),
      [
        "name:required",
        "email:format",
        "seats:max",
        "session:option",
        "date:format",
        "waiver:type",
      ],
    );
    eq(
      validateForm(fields, {
        name: "A",
        email: "a@b.co",
        seats: 0,
        waiver: false,
      }).errors.map((e) => e.code),
      ["minLength", "min"],
    );
    expect(
      validateForm(fields, {
        name: "Ada",
        email: "a@b.co",
        seats: 1.5,
        waiver: false,
      }).errors,
    ).toContainEqual(expect.objectContaining({ key: "seats", code: "type" }));
    throws(
      () =>
        validateForm([{ key: "x", label: "X", type: "select" as const }], {}),
      /options/,
    );
  });
});
