import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { checkInCodeFor } from "../convex/events/service/registrations";

describe("checkin kernel", () => {
  it("derives deterministic lowercase 16-hex codes", () => {
    const code = checkInCodeFor("reg_123", "profile_abc");
    expect(code).toMatch(/^[0-9a-f]{16}$/);
    expect(checkInCodeFor("reg_123", "profile_abc")).toBe(code);
    expect(checkInCodeFor("reg_124", "profile_abc")).not.toBe(code);
    expect(checkInCodeFor("reg_123", "profile_abd")).not.toBe(code);
  });
  it("rotates when the participant changes (transfer) but stays stable otherwise", () => {
    const before = checkInCodeFor("registration-1", "participant-a");
    const after = checkInCodeFor("registration-1", "participant-b");
    expect(after).not.toBe(before);
    expect(checkInCodeFor("registration-1", "participant-b")).toBe(after);
  });
  it("is separator-safe across part boundaries", () => {
    for (const [left, right] of [
      ["ab", "c"],
      ["a", "bc"],
    ] as const) {
      // paired below with separator variants
      expect(checkInCodeFor(left, right)).toMatch(/^[0-9a-f]{16}$/);
    }
    expect(checkInCodeFor("ab", "c")).not.toBe(checkInCodeFor("a", "bc"));
    expect(checkInCodeFor("a|b", "c")).not.toBe(checkInCodeFor("a", "b|c"));
    expect(checkInCodeFor("a\u001fb", "c")).not.toBe(
      checkInCodeFor("a", "b\u001fc"),
    );
    expect(checkInCodeFor("a\u001fb", "c")).toMatch(/^[0-9a-f]{16}$/);
  });
  it("handles full-range UTF-16 inputs deterministically", async () => {
    const nonBlank = fc.string({ maxLength: 32 }).map((suffix) => `x${suffix}`);
    await fc.assert(
      fc.property(
        nonBlank,
        nonBlank,
        (registrationId, participantProfileId) => {
          const first = checkInCodeFor(registrationId, participantProfileId);
          const second = checkInCodeFor(registrationId, participantProfileId);
          return /^[0-9a-f]{16}$/.test(first) && first === second;
        },
      ),
      { numRuns: 200, seed: 20261221 },
    );
  });
  it("rejects empty/non-string inputs", () => {
    expect(() => checkInCodeFor("", "profile")).toThrow(/registrationId/);
    expect(() => checkInCodeFor("   ", "profile")).toThrow(/registrationId/);
    expect(() => checkInCodeFor("reg", "")).toThrow(/participantProfileId/);
    expect(() => checkInCodeFor("reg", undefined as never)).toThrow(
      /participantProfileId/,
    );
  });
});
