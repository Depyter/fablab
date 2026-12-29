import { describe, expect, it } from "vitest";
import { slugifyGeneric } from "./platformConfig";

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : -1;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("slugifyGeneric", () => {
  it("keeps existing normalized outputs", () => {
    expect(slugifyGeneric("José Rizal — Café!")).toBe("jose-rizal-cafe");
    expect(slugifyGeneric("你好 世界 café")).toBe("你好-世界-cafe");
    expect(slugifyGeneric("  Café  ")).toBe("cafe");
    expect(slugifyGeneric("ABC DEF", 4)).toBe("abc");
  });

  it("truncates by Unicode code points without lone surrogates", () => {
    const astral = "\u{20000}\u{20001}\u{20002}";
    const truncated = slugifyGeneric(astral, 2);
    expect(truncated).toBe("\u{20000}\u{20001}");
    expect(Array.from(truncated)).toHaveLength(2);
    expect(truncated).toHaveLength(4);
    expect(hasLoneSurrogate(truncated)).toBe(false);

    const single = slugifyGeneric(astral, 1);
    expect(single).toBe("\u{20000}");
    expect(hasLoneSurrogate(single)).toBe(false);
  });

  it("rejects invalid maxLength values", () => {
    for (const maxLength of [
      -1,
      0,
      Number.NaN,
      1.5,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() => slugifyGeneric("abc", maxLength)).toThrow(/maxLength/);
    }
  });
});
