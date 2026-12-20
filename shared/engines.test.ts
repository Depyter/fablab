import { describe, expect, it } from "vitest";
import {
  buildWorkflow,
  canTransition,
  quotePriceBook,
  reachableStates,
  validateForm,
  validateWorkflowDefinition,
} from "./index";
import { WORKFLOWS } from "./presets/fablab/index";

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
