import { describe, expect, it } from "vitest";
import { remainingCapacity } from "./index";

describe("capacity", () => {
  it("remainingCapacity is never negative", () => {
    expect(remainingCapacity(0, 0)).toBe(0);
    expect(remainingCapacity(2, 1)).toBe(1);
    expect(remainingCapacity(2, 5)).toBe(0);
    expect(() => remainingCapacity(-1, 0)).toThrow(/capacity/);
  });
});
