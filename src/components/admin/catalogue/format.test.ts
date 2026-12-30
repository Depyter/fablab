import { describe, expect, it } from "vitest";
import { parseUnitsToMilli } from "./format";

const p = parseUnitsToMilli;
const ok = (m: Record<string, number>) => {
  for (const [k, v] of Object.entries(m)) expect(p(k)).toBe(v);
};
const nil = (...xs: string[]) => {
  for (const x of xs) expect(p(x)).toBeNull();
};

describe("parseUnitsToMilli", () => {
  it("parses valid signed decimals with up to 3 fraction digits", () => {
    ok({ "0": 0, "00": 0, "0.5": 500, "1": 1000, "1.5": 1500, "2.25": 2250 });
    ok({ "1.234": 1234, "0.001": 1, " 10.500 ": 10500, "-1.5": -1500 });
    ok({ "-0.001": -1, "+2.25": 2250, "-0": 0 });
  });

  it("supports thousands separators without accepting malformed grouping", () => {
    ok({ "1,250.5": 1250500, "1,234.56": 1234560, "1,234,567.89": 1234567890 });
    nil(
      "12,34",
      "1,2345",
      "1234,567",
      "000,001",
      "0,001",
      "\u00A05",
      "5\u00A0",
    );
  });

  it("avoids floating-point drift at milli boundaries", () => {
    ok({
      "0.1": 100,
      "0.3": 300,
      "1.005": 1005,
      "19.999": 19999,
      "1.000": 1000,
    });
  });

  it("rejects precision beyond milli (more than 3 decimal places)", () => {
    nil("1.2345", "0.0001", "12.", ".5", "1..2");
  });

  it("rejects scientific notation, Infinity, NaN, and trailing junk", () => {
    nil("1e5", "1E+3", "1e-3", "Infinity", "-Infinity", "NaN", "0x10", "0b10");
    nil("12abc", "12.5kg", "--1", "", "   ");
  });

  it("accepts the exact MAX_SAFE_INTEGER boundary and rejects overflow", () => {
    expect(p("9007199254740.991")).toBe(Number.MAX_SAFE_INTEGER);
    expect(p("-9007199254740.991")).toBe(-Number.MAX_SAFE_INTEGER);
    nil("9007199254740.992", "9007199254741");
    nil("999999999999999999999999", "-999999999999999999999999");
  });
});
