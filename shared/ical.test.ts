import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildIcalFeed,
  escapeIcalText,
  foldIcalLine,
  formatIcalUtc,
} from "./ical";

function physicalLines(ics: string): string[] {
  expect(ics.endsWith("\r\n")).toBe(true);
  return ics.slice(0, -2).split("\r\n");
}
function unfold(ics: string): string {
  return ics.replace(/\r\n[ \t]/g, "");
}
const encoder = new TextEncoder();
describe("ical kernel", () => {
  const dtstamp = Date.UTC(2026, 0, 2, 3, 4, 5);
  const start = Date.UTC(2026, 5, 1, 9, 30, 0);
  const end = Date.UTC(2026, 5, 1, 11, 0, 0);
  const baseEvent = {
    uid: "u1",
    startTime: start,
    endTime: end,
    summary: "S",
  };
  it("formats UTC timestamps as YYYYMMDDTHHMMSSZ", () => {
    expect(formatIcalUtc(dtstamp)).toBe("20260102T030405Z");
    expect(formatIcalUtc(start)).toBe("20260601T093000Z");
    for (const bad of [Number.NaN, 1.5]) {
      expect(() => formatIcalUtc(bad)).toThrow(/safe integer/);
    }
    expect(() => formatIcalUtc(9e15)).toThrow();
  });
  it("escapes TEXT fields: backslash, semicolon, comma, newlines", () => {
    expect(escapeIcalText("a;b,c\\d\ne\r\nf\rg")).toBe(
      "a\\;b\\,c\\\\d\\ne\\nf\\ng",
    );
    expect(escapeIcalText("plain")).toBe("plain");
  });
  it("strips forbidden C0 controls and DEL instead of emitting them raw", () => {
    expect(
      escapeIcalText("a\u0000b\u0001c\bd\u000Be\u000Cf\u000Eg\u001Fh\u007Fi"),
    ).toBe("abcdefghi");
    expect(
      escapeIcalText(`keep${String.fromCharCode(9)}tab\nand\r\nCRLF`),
    ).toBe(`keep${String.fromCharCode(9)}tab\\nand\\nCRLF`);
    expect(escapeIcalText("\u0000\u000B\u000C\u007F")).toBe("");
  });
  it("buildIcalFeed never emits raw forbidden controls in any text field", () => {
    const ics = buildIcalFeed({
      calendarName: "Cal\u0000endar\u000B",
      dtstamp,
      events: [
        {
          uid: "evt-\u0001@example.test",
          startTime: start,
          endTime: end,
          summary: "Sum\u000Cmary\u007F",
          description: "Desc\u0000ription\nline\u001F",
          location: "Room\u000BA",
        },
      ],
    });
    const hasForbiddenControl = [...ics].some((char) => {
      const code = char.codePointAt(0) ?? 0;
      return (
        (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
        code === 0x7f
      );
    });
    expect(hasForbiddenControl).toBe(false);
    const unfolded = unfold(ics);
    for (const fragment of [
      "X-WR-CALNAME:Calendar",
      "UID:evt-@example.test",
      "SUMMARY:Summary",
      "DESCRIPTION:Description\\nline",
      "LOCATION:RoomA",
    ]) {
      expect(unfolded).toContain(fragment);
    }
  });
  it("builds a complete CRLF calendar with deterministic headers", () => {
    const ics = buildIcalFeed({
      calendarName: "Lab; Calendar",
      dtstamp,
      events: [
        {
          uid: "evt-1@example.test",
          startTime: start,
          endTime: end,
          summary: "Class; Intro, 1",
          description: "Line1\nLine2\\end",
          location: "Room A",
        },
      ],
    });
    expect(ics.endsWith("\r\n")).toBe(true);
    expect(ics).not.toMatch(/[^\r]\n/);
    const lines = physicalLines(ics);
    expect(lines.slice(0, 5)).toEqual([
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Generic Events//EN",
      "CALSCALE:GREGORIAN",
      "X-WR-CALNAME:Lab\\; Calendar",
    ]);
    for (const expected of [
      "BEGIN:VEVENT",
      "UID:evt-1@example.test",
      "DTSTAMP:20260102T030405Z",
      "DTSTART:20260601T093000Z",
      "DTEND:20260601T110000Z",
      "SUMMARY:Class\\; Intro\\, 1",
      "DESCRIPTION:Line1\\nLine2\\\\end",
      "LOCATION:Room A",
      "END:VEVENT",
    ]) {
      expect(lines).toContain(expected);
    }
    expect(lines[lines.length - 1]).toBe("END:VCALENDAR");
  });
  it("omits optional description/location when undefined", () => {
    const ics = buildIcalFeed({
      calendarName: "Cal",
      dtstamp,
      events: [{ uid: "u1", startTime: start, endTime: end, summary: "S" }],
    });
    expect(unfold(ics)).not.toContain("DESCRIPTION");
    expect(unfold(ics)).not.toContain("LOCATION");
  });
  it("formats year 0000 and 9999 boundaries and rejects out-of-range years", () => {
    const dateAt = (
      year: number,
      month: number,
      day: number,
      h = 0,
      m = 0,
      s = 0,
    ) => {
      const d = new Date(0);
      d.setUTCFullYear(year, month, day);
      d.setUTCHours(h, m, s, 0);
      return d.getTime();
    };
    expect(formatIcalUtc(dateAt(0, 0, 1))).toBe("00000101T000000Z");
    expect(formatIcalUtc(dateAt(9999, 11, 31, 23, 59, 59))).toBe(
      "99991231T235959Z",
    );
    expect(() => formatIcalUtc(dateAt(10000, 0, 1))).toThrow(
      /year must be in \[0, 9999\]/,
    );
    expect(() => formatIcalUtc(dateAt(-1, 11, 31, 23, 59, 59))).toThrow(/year/);
    expect(() => formatIcalUtc(8.64e15 + 1)).toThrow(/not a valid date/);
    expect(() => formatIcalUtc(8.64e15)).toThrow(/year/);
  });
  it("rejects control-char-only required text and duplicate UIDs after stripping", () => {
    for (const calendarName of ["\u0000\u000B\u000C\u007F", "\u0000   "]) {
      expect(() =>
        buildIcalFeed({ calendarName, dtstamp, events: [] }),
      ).toThrow(/calendarName/);
    }
    for (const summary of ["\u0000\u000B\u000C\u007F", "\u0000   "]) {
      expect(() =>
        buildIcalFeed({
          calendarName: "Cal",
          dtstamp,
          events: [{ ...baseEvent, summary }],
        }),
      ).toThrow(/summary/);
    }
    expect(() =>
      buildIcalFeed({
        calendarName: "Cal",
        dtstamp,
        events: [{ ...baseEvent, uid: "\u0001" }],
      }),
    ).toThrow(/uid/);
    expect(() =>
      buildIcalFeed({
        calendarName: "Cal",
        dtstamp,
        events: [
          { ...baseEvent, uid: "evt-1" },
          {
            ...baseEvent,
            uid: "evt-\u00011",
            startTime: start + 1,
            endTime: end + 1,
          },
        ],
      }),
    ).toThrow(/Duplicate event uid: evt-1/);
    for (const [firstUid, secondUid] of [
      ["a\nb", "a\rb"],
      ["a\nb", "a\r\nb"],
      ["a\rb", "a\r\nb"],
    ] as const) {
      expect(() =>
        buildIcalFeed({
          calendarName: "Cal",
          dtstamp,
          events: [
            { ...baseEvent, uid: firstUid },
            {
              ...baseEvent,
              uid: secondUid,
              startTime: start + 1,
              endTime: end + 1,
            },
          ],
        }),
      ).toThrow(/Duplicate event uid: a\\nb/);
    }
  });
  it("folds physical lines at 75 UTF-8 octets with space continuations", () => {
    const longSummary = `${"A".repeat(70)} éé 😀 ${"B".repeat(120)}`;
    const ics = buildIcalFeed({
      calendarName: "Fold Test",
      dtstamp,
      events: [
        {
          uid: "fold-1",
          startTime: start,
          endTime: end,
          summary: longSummary,
          description: "D".repeat(300),
        },
      ],
    });
    const lines = physicalLines(ics);
    for (const line of lines) {
      expect(encoder.encode(line).length).toBeLessThanOrEqual(75);
      expect(
        new TextDecoder("utf-8", { fatal: true }).decode(encoder.encode(line)),
      ).toBe(line);
    }
    expect(lines.some((line) => line.startsWith(" "))).toBe(true);
    expect(unfold(ics)).toContain(`SUMMARY:${longSummary}`);
    expect(unfold(ics)).toContain(`DESCRIPTION:${"D".repeat(300)}`);
  });
  it("sorts events deterministically by startTime then uid", () => {
    const events = [
      { uid: "b", startTime: start, endTime: end, summary: "B" },
      { uid: "a", startTime: start, endTime: end, summary: "A" },
      { uid: "z", startTime: start - 3600_000, endTime: end, summary: "Z" },
    ];
    const forward = buildIcalFeed({ calendarName: "Cal", dtstamp, events });
    const reverse = buildIcalFeed({
      calendarName: "Cal",
      dtstamp,
      events: [...events].reverse(),
    });
    expect(forward).toBe(reverse);
    const unfolded = unfold(forward);
    expect(unfolded.indexOf("UID:z")).toBeLessThan(unfolded.indexOf("UID:a"));
    expect(unfolded.indexOf("UID:a")).toBeLessThan(unfolded.indexOf("UID:b"));
  });
  it("rejects malformed events and feed inputs", () => {
    expect(() =>
      buildIcalFeed({ calendarName: "", dtstamp, events: [] }),
    ).toThrow(/calendarName/);
    expect(() =>
      buildIcalFeed({ calendarName: "Cal", dtstamp: Number.NaN, events: [] }),
    ).toThrow(/dtstamp/);
    expect(() =>
      buildIcalFeed({
        calendarName: "Cal",
        dtstamp,
        events: [{ ...baseEvent, endTime: start }],
      }),
    ).toThrow(/after startTime/);
    for (const [field, value, pattern] of [
      ["uid", "", /uid/],
      ["summary", "   ", /summary/],
    ] as const) {
      expect(() =>
        buildIcalFeed({
          calendarName: "Cal",
          dtstamp,
          events: [{ ...baseEvent, [field]: value }],
        }),
      ).toThrow(pattern);
    }
    expect(() =>
      buildIcalFeed({
        calendarName: "Cal",
        dtstamp,
        events: [baseEvent, { ...baseEvent }],
      }),
    ).toThrow(/Duplicate event uid/);
  });
  it("property: every physical line is <= 75 UTF-8 octets and unfoldable", async () => {
    const referenceStrip = (value: string) =>
      [...value]
        .filter((char) => {
          const code = char.codePointAt(0) ?? 0;
          return !(
            (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
            code === 0x7f
          );
        })
        .join("");
    const referenceEscape = (value: string) =>
      referenceStrip(value)
        .replace(/\\/g, "\\\\")
        .replace(/;/g, "\\;")
        .replace(/,/g, "\\,")
        .replace(/\r\n|\r|\n/g, "\\n");
    await fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 200 }),
        fc.string({ maxLength: 200 }),
        (summary, description) => {
          const expectedSummary =
            referenceStrip(summary).trim() === "" ? "Fallback" : summary;
          const ics = buildIcalFeed({
            calendarName: "Cal",
            dtstamp,
            events: [
              {
                uid: `uid-${summary.length}`,
                startTime: start,
                endTime: end,
                summary: expectedSummary,
                description,
                location: "Loc, 1",
              },
            ],
          });
          if (!ics.endsWith("\r\n") || !ics.includes("\r\n")) return false;
          if (ics.replace(/\r\n/g, "").includes("\n")) return false;
          if (ics.replace(/\r\n/g, "").includes("\r")) return false;
          const lines = ics.slice(0, -2).split("\r\n");
          for (const line of lines) {
            if (encoder.encode(line).length > 75) return false;
          }
          const logicalSummary = unfold(ics)
            .split("\r\n")
            .find((line) => line.startsWith("SUMMARY:"));
          if (!logicalSummary) return false;
          return (
            logicalSummary === `SUMMARY:${referenceEscape(expectedSummary)}`
          );
        },
      ),
      { numRuns: 150, seed: 20261221 },
    );
  });
  it("foldIcalLine preserves content and respects custom limits", () => {
    const line = "DESCRIPTION:abcdefghij";
    const folded = foldIcalLine(line, 10);
    const parts = folded.split("\r\n");
    expect(parts.every((part) => part.length <= 10)).toBe(true);
    expect(folded.replace(/\r\n /g, "")).toBe(line);
    expect(() => foldIcalLine("x", 1)).toThrow(/maxOctets/);
  });
  it("foldIcalLine folds 4-byte emoji within small and large custom limits", () => {
    const line = `SUMMARY:${"😀".repeat(20)}`;
    for (const maxOctets of [5, 10, 75]) {
      const folded = foldIcalLine(line, maxOctets);
      expect(folded).toContain("\r\n");
      expect(folded.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
      const parts = folded.split("\r\n");
      for (const part of parts) {
        expect(encoder.encode(part).length).toBeLessThanOrEqual(maxOctets);
        expect(
          new TextDecoder("utf-8", { fatal: true }).decode(
            encoder.encode(part),
          ),
        ).toBe(part);
      }
      expect(parts.slice(1).every((part) => part.startsWith(" "))).toBe(true);
      expect(folded.replace(/\r\n /g, "")).toBe(line);
    }
    expect(foldIcalLine("😀😀", 5)).toBe("😀\r\n 😀");
    expect(foldIcalLine(line, 1000)).toBe(line);
    expect(() => foldIcalLine("x", 4)).toThrow(/maxOctets/);
    expect(() => foldIcalLine("x", 2)).toThrow(/maxOctets/);
  });
});
