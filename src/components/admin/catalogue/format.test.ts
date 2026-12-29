import { describe, expect, it } from "vitest";
import { parseUnitsToMilli } from "./format";

describe("parseUnitsToMilli", () => {
  it("parses valid signed decimals with up to 3 fraction digits", () => {
    expect(parseUnitsToMilli("0")).toBe(0);
    expect(parseUnitsToMilli("00")).toBe(0);
    expect(parseUnitsToMilli("0.5")).toBe(500);
    expect(parseUnitsToMilli("1")).toBe(1000);
    expect(parseUnitsToMilli("1.5")).toBe(1500);
    expect(parseUnitsToMilli("2.25")).toBe(2250);
    expect(parseUnitsToMilli("1.234")).toBe(1234);
    expect(parseUnitsToMilli("0.001")).toBe(1);
    expect(parseUnitsToMilli(" 10.500 ")).toBe(10500);
    expect(parseUnitsToMilli("-1.5")).toBe(-1500);
    expect(parseUnitsToMilli("-0.001")).toBe(-1);
    expect(parseUnitsToMilli("+2.25")).toBe(2250);
    expect(parseUnitsToMilli("-0")).toBe(0);
  });

  it("supports thousands separators without accepting malformed grouping", () => {
    expect(parseUnitsToMilli("1,250.5")).toBe(1250500);
    expect(parseUnitsToMilli("1,234.56")).toBe(1234560);
    expect(parseUnitsToMilli("1,234,567.89")).toBe(1234567890);
    expect(parseUnitsToMilli("12,34")).toBeNull();
    expect(parseUnitsToMilli("1,2345")).toBeNull();
    expect(parseUnitsToMilli("1234,567")).toBeNull();
    expect(parseUnitsToMilli("000,001")).toBeNull();
    expect(parseUnitsToMilli("0,001")).toBeNull();
    expect(parseUnitsToMilli("\u00A05")).toBeNull();
    expect(parseUnitsToMilli("5\u00A0")).toBeNull();
  });

  it("avoids floating-point drift at milli boundaries", () => {
    expect(parseUnitsToMilli("0.1")).toBe(100);
    expect(parseUnitsToMilli("0.3")).toBe(300);
    expect(parseUnitsToMilli("1.005")).toBe(1005);
    expect(parseUnitsToMilli("19.999")).toBe(19999);
    expect(parseUnitsToMilli("1.000")).toBe(1000);
  });

  it("rejects precision beyond milli (more than 3 decimal places)", () => {
    expect(parseUnitsToMilli("1.2345")).toBeNull();
    expect(parseUnitsToMilli("0.0001")).toBeNull();
    expect(parseUnitsToMilli("12.")).toBeNull();
    expect(parseUnitsToMilli(".5")).toBeNull();
    expect(parseUnitsToMilli("1..2")).toBeNull();
  });

  it("rejects scientific notation, Infinity, NaN, and trailing junk", () => {
    expect(parseUnitsToMilli("1e5")).toBeNull();
    expect(parseUnitsToMilli("1E+3")).toBeNull();
    expect(parseUnitsToMilli("1e-3")).toBeNull();
    expect(parseUnitsToMilli("Infinity")).toBeNull();
    expect(parseUnitsToMilli("-Infinity")).toBeNull();
    expect(parseUnitsToMilli("NaN")).toBeNull();
    expect(parseUnitsToMilli("0x10")).toBeNull();
    expect(parseUnitsToMilli("0b10")).toBeNull();
    expect(parseUnitsToMilli("12abc")).toBeNull();
    expect(parseUnitsToMilli("12.5kg")).toBeNull();
    expect(parseUnitsToMilli("--1")).toBeNull();
    expect(parseUnitsToMilli("")).toBeNull();
    expect(parseUnitsToMilli("   ")).toBeNull();
  });

  it("accepts the exact MAX_SAFE_INTEGER boundary and rejects overflow", () => {
    expect(parseUnitsToMilli("9007199254740.991")).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    expect(parseUnitsToMilli("-9007199254740.991")).toBe(
      -Number.MAX_SAFE_INTEGER,
    );
    expect(parseUnitsToMilli("9007199254740.992")).toBeNull();
    expect(parseUnitsToMilli("9007199254741")).toBeNull();
    expect(parseUnitsToMilli("999999999999999999999999")).toBeNull();
    expect(parseUnitsToMilli("-999999999999999999999999")).toBeNull();
  });
});
