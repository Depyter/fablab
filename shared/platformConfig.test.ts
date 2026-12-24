import { describe, expect, it } from "vitest";
import { nextCronRun, resolveConfig, slugifyGeneric } from "./platformConfig";

/** Local wall-clock time in a fixed-offset zone as epoch ms. */
function atOffset(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  offsetMinutes: number,
): number {
  return Date.UTC(year, month - 1, day, hour, minute) - offsetMinutes * 60_000;
}

/** Manila (UTC+8, default cron offset) wall-clock time as epoch ms. */
function manilaAt(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute = 0,
): number {
  return atOffset(year, month, day, hour, minute, 480);
}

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

describe("resolveConfig", () => {
  it("deep-merges plain objects while preserving Date, Map, and RegExp values", () => {
    const date = new Date("2026-05-02T00:00:00Z");
    const map = new Map<string, number>([["a", 1]]);
    const regex = /abc/gi;
    const cfg = resolveConfig(
      { date, map, regex, nested: { keep: 1 } },
      { nested: { added: 2 }, map: undefined },
    ) as Record<string, unknown>;

    expect(cfg.date).toBe(date);
    expect(cfg.map).toBe(map);
    expect(cfg.regex).toBe(regex);
    expect(cfg.nested).toEqual({ keep: 1, added: 2 });
  });

  it("does not merge non-plain objects into empty objects", () => {
    const date = new Date("2026-05-02T00:00:00Z");
    const only = resolveConfig({ date }) as Record<string, unknown>;
    expect(only.date).toBe(date);

    const replacedByPlain = resolveConfig(
      { value: date },
      { value: { b: 2 } },
    ) as Record<string, unknown>;
    expect(replacedByPlain.value).toEqual({ b: 2 });

    const replacedByDate = resolveConfig(
      { value: { a: 1 } },
      { value: date },
    ) as Record<string, unknown>;
    expect(replacedByDate.value).toBe(date);

    const map = new Map([["k", "v"]]);
    const nestedInArray = resolveConfig({ list: [map] }) as Record<
      string,
      unknown
    >;
    expect((nestedInArray.list as unknown[])[0]).toBe(map);
  });

  it("treats null-prototype objects as plain objects and keeps layering semantics", () => {
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.b = 2;
    const merged = resolveConfig(
      { nested: { a: 1 } },
      { nested: nullProto },
    ) as Record<string, unknown>;
    expect(merged).toEqual({ nested: { a: 1, b: 2 } });

    const cfg = resolveConfig(
      { a: 1, nested: { x: 1, y: 2 }, list: [1], gone: true },
      { nested: { y: 3 }, list: [2, 3] },
      { gone: null, extra: undefined },
    ) as Record<string, unknown>;
    expect(cfg).toEqual({ a: 1, nested: { x: 1, y: 3 }, list: [2, 3] });
  });
});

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

describe("nextCronRun", () => {
  it("supports existing 5-field scheduling and list/range/step syntax", () => {
    expect(nextCronRun("0 9 * * 1", manilaAt(2026, 5, 2, 12))).toBe(
      manilaAt(2026, 5, 4, 9),
    );
    expect(nextCronRun("*/15 * * * *", manilaAt(2026, 5, 2, 9))).toBe(
      manilaAt(2026, 5, 2, 9, 15),
    );
    expect(nextCronRun("5,10 8-9 * * *", manilaAt(2026, 5, 2, 8, 7))).toBe(
      manilaAt(2026, 5, 2, 8, 10),
    );
    expect(nextCronRun("0 0 * * *", Date.UTC(2026, 4, 1, 12), -300)).toBe(
      Date.UTC(2026, 4, 2, 5),
    );
  });

  it("rejects malformed fields strictly", () => {
    const malformed: Array<[string, RegExp]> = [
      ["0,,5 * * * *", /cron minute/],
      [",0 * * * *", /cron minute/],
      ["0, * * * *", /cron minute/],
      ["1-2-3 * * * *", /cron minute/],
      ["1--2 * * * *", /cron minute/],
      ["*/2/3 * * * *", /cron minute/],
      ["*/0 * * * *", /cron minute/],
      ["*/-1 * * * *", /cron minute/],
      ["*/+2 * * * *", /cron minute/],
      ["*/1.5 * * * *", /cron minute/],
      ["*/a * * * *", /cron minute/],
      ["*/ * * * *", /cron minute/],
      ["a * * * *", /cron minute/],
      ["1.5 * * * *", /cron minute/],
      ["-1 * * * *", /cron minute/],
      ["5-1 * * * *", /cron minute/],
      ["60 * * * *", /cron minute/],
      ["0 24 * * *", /cron hour/],
      ["0 0 0 * *", /cron day-of-month/],
      ["0 0 32 * *", /cron day-of-month/],
      ["0 0 * 0 *", /cron month/],
      ["0 0 * 13 *", /cron month/],
      ["0 0 * * 8", /cron day-of-week/],
      ["0 0 * * -1", /cron day-of-week/],
      ["0 0 * *", /5 fields/],
      ["0 0 * * * *", /5 fields/],
      ["", /5 fields/],
      ["   ", /5 fields/],
    ];
    for (const [expression, pattern] of malformed) {
      expect(() => nextCronRun(expression, 0), expression).toThrow(pattern);
    }
  });

  it("supports day-of-week 7 as Sunday and ranges including 7", () => {
    // 2026-05-03 is a Sunday.
    const expected = manilaAt(2026, 5, 3, 9);
    expect(nextCronRun("0 9 * * 7", manilaAt(2026, 5, 2, 12))).toBe(expected);
    expect(nextCronRun("0 9 * * 0", manilaAt(2026, 5, 2, 12))).toBe(expected);
    expect(nextCronRun("0 9 * * 5-7", manilaAt(2026, 5, 2, 12))).toBe(expected);
    // 6-7 = Saturday + Sunday; after Friday noon the next run is Saturday.
    expect(nextCronRun("0 9 * * 6-7", manilaAt(2026, 5, 1, 12))).toBe(
      manilaAt(2026, 5, 2, 9),
    );
  });

  it("searches far enough for the 2096 -> 2104 non-leap-century gap", () => {
    expect(nextCronRun("0 0 29 2 *", Date.UTC(2096, 2, 1), 0)).toBe(
      Date.UTC(2104, 1, 29, 0),
    );
    expect(() => nextCronRun("0 0 31 2 *", Date.UTC(2026, 0, 1), 0)).toThrow(
      /no run/,
    );
  });

  it("validates timestamp and offset inputs", () => {
    for (const timestamp of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() => nextCronRun("* * * * *", timestamp)).toThrow(/afterEpochMs/);
    }
    for (const offset of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      1.5,
    ]) {
      expect(() => nextCronRun("* * * * *", 0, offset)).toThrow(
        /offsetMinutes/,
      );
    }
  });
});
