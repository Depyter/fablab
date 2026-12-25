import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { checkInCodeFor } from "./checkin";
import { type CsvCell, toCsv } from "./csv";
import {
  type FeedbackInput,
  MAX_FEEDBACK_COMMENT_LENGTH,
  validateFeedback,
} from "./feedback";
import {
  buildIcalFeed,
  escapeIcalText,
  foldIcalLine,
  formatIcalUtc,
  type IcalEvent,
} from "./ical";
import {
  aggregateModerationResults,
  assertModerationResultsComplete,
  canSubmitWithModeration,
  MEDIA_SNIFF_WINDOW_BYTES,
  sniffMimeType,
} from "./media";
import {
  assertPaymentAmountWithinRemaining,
  canTransitionPaymentIntent,
  nextPaymentIntentStatus,
  PAYMENT_INTENT_STATUSES,
  PAYMENT_INTENT_TRANSITIONS,
  PAYMENT_PROVIDERS,
  paymentModeForProvider,
  providerExternalRef,
  remainingPayableCents,
} from "./paymentProvider";

/** Minimal RFC 4180 parser used only to verify export round-trips. */
function parseCsv(csv: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  let i = 0;
  while (i < csv.length) {
    const ch = csv[i];
    if (quoted) {
      if (ch === '"') {
        if (csv[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i += 1;
        continue;
      }
      field += ch ?? "";
      i += 1;
      continue;
    }
    if (ch === '"' && field === "") {
      quoted = true;
      i += 1;
      continue;
    }
    if (ch === ",") {
      record.push(field);
      field = "";
      i += 1;
      continue;
    }
    if (ch === "\r" && csv[i + 1] === "\n") {
      record.push(field);
      records.push(record);
      record = [];
      field = "";
      i += 2;
      continue;
    }
    field += ch ?? "";
    i += 1;
  }
  if (field !== "" || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  return records;
}

function csvCell(value: CsvCell, column = "v"): string {
  const parsed = parseCsv(toCsv([{ [column]: value }], [column]));
  return parsed[1]?.[0] ?? "";
}

function unfoldIcal(ics: string): string[] {
  expect(ics.endsWith("\r\n")).toBe(true);
  const unfolded = ics.replace(/\r\n[ \t]/g, "");
  expect(unfolded.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
  const body = unfolded.endsWith("\r\n") ? unfolded.slice(0, -2) : unfolded;
  return body.split("\r\n");
}

function unescapeIcalText(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch !== "\\") {
      out += ch ?? "";
      continue;
    }
    const next = value[i + 1];
    i += 1;
    if (next === undefined) out += "\\";
    else if (next === "n" || next === "N") out += "\n";
    else out += next;
  }
  return out;
}

function parseIcalFeed(ics: string): {
  headers: Record<string, string>;
  events: Array<Record<string, string>>;
  lines: string[];
} {
  const lines = unfoldIcal(ics);
  const headers: Record<string, string> = {};
  const events: Array<Record<string, string>> = [];
  let current: Record<string, string> | null = null;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") {
      current = {};
      continue;
    }
    if (line === "END:VEVENT") {
      if (!current) throw new Error("END:VEVENT without BEGIN");
      events.push(current);
      current = null;
      continue;
    }
    if (
      line === "BEGIN:VCALENDAR" ||
      line === "END:VCALENDAR" ||
      line === "VERSION:2.0" ||
      line === "CALSCALE:GREGORIAN"
    ) {
      continue;
    }
    const colon = line.indexOf(":");
    if (colon === -1) throw new Error(`Malformed logical line: ${line}`);
    const key = line.slice(0, colon);
    const value = line.slice(colon + 1);
    if (current) current[key] = value;
    else headers[key] = value;
  }
  return { headers, events, lines };
}

function asciiBytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

describe("ical regression", () => {
  const dtstamp = Date.UTC(2026, 0, 2, 3, 4, 5);
  const start = Date.UTC(2026, 5, 1, 9, 30, 0);
  const end = Date.UTC(2026, 5, 1, 11, 0, 0);

  it("formats UTC timestamps including year bounds and invalid dates", () => {
    expect(formatIcalUtc(0)).toBe("19700101T000000Z");
    expect(formatIcalUtc(-1)).toBe("19691231T235959Z");
    expect(formatIcalUtc(Date.UTC(2024, 1, 29, 23, 59, 59))).toBe(
      "20240229T235959Z",
    );
    const year0 = new Date(0);
    year0.setUTCFullYear(0, 0, 1);
    year0.setUTCHours(0, 0, 0, 0);
    expect(formatIcalUtc(year0.getTime())).toBe("00000101T000000Z");
    const year9999 = new Date(0);
    year9999.setUTCFullYear(9999, 11, 31);
    year9999.setUTCHours(23, 59, 59, 0);
    expect(formatIcalUtc(year9999.getTime())).toBe("99991231T235959Z");
    const year10000 = new Date(0);
    year10000.setUTCFullYear(10000, 0, 1);
    year10000.setUTCHours(0, 0, 0, 0);
    expect(() => formatIcalUtc(year10000.getTime())).toThrow(
      /year must be in \[0, 9999\]/,
    );
    const yearNeg1 = new Date(0);
    yearNeg1.setUTCFullYear(-1, 11, 31);
    yearNeg1.setUTCHours(23, 59, 59, 0);
    expect(() => formatIcalUtc(yearNeg1.getTime())).toThrow(/year/);
    expect(() => formatIcalUtc(8.64e15 + 1)).toThrow(/not a valid date/);
    expect(() => formatIcalUtc(8.64e15)).toThrow(/year/);
    expect(() => formatIcalUtc(Number.NaN, "customField")).toThrow(
      /customField/,
    );
    expect(() => formatIcalUtc(1.25, "startTime")).toThrow(/startTime/);
    expect(() => formatIcalUtc("1" as unknown as number, "endTime")).toThrow(
      /endTime/,
    );
  });

  it("escapes backslash, semicolon, comma and newlines in exact order", () => {
    expect(escapeIcalText("a;b,c\\d")).toBe(String.raw`a\;b\,c\\d`);
    expect(escapeIcalText("\\;")).toBe(String.raw`\\\;`);
    expect(escapeIcalText("\\,")).toBe(String.raw`\\\,`);
    expect(escapeIcalText("\\\n")).toBe(String.raw`\\\n`);
    expect(escapeIcalText("line1\r\nline2\rline3\nline4")).toBe(
      String.raw`line1\nline2\nline3\nline4`,
    );
    expect(escapeIcalText("😀;,\\")).toBe(String.raw`😀\;\,\\`);
    expect(() => escapeIcalText(42 as unknown as string, "summary")).toThrow(
      /summary must be a string/,
    );
    const alphabet = [
      "a",
      ";",
      ",",
      "\\",
      "\n",
      "\r",
      "é",
      "😀",
      " ",
      "=",
      ":",
    ];
    const textArb = fc
      .array(fc.constantFrom(...alphabet), { maxLength: 40 })
      .map((chars) => chars.join(""));
    fc.assert(
      fc.property(textArb, (value) => {
        const escaped = escapeIcalText(value);
        if (/[\r\n]/.test(escaped.replace(/\\n/g, ""))) return false;
        const normalized = value.replace(/\r\n|\r/g, "\n");
        return unescapeIcalText(escaped) === normalized;
      }),
      { numRuns: 150, seed: 20261225 },
    );
  });

  it("folds exact 75-octet ASCII boundaries and continuation limits", () => {
    const exact75 = "A".repeat(75);
    expect(foldIcalLine(exact75)).toBe(exact75);
    expect(foldIcalLine(exact75)).not.toContain("\r\n");
    const over75 = "B".repeat(76);
    const folded75 = foldIcalLine(over75);
    const parts75 = folded75.split("\r\n");
    expect(parts75).toEqual(["B".repeat(75), " B"]);
    expect(folded75.replace(/\r\n /g, "")).toBe(over75);

    const line149 = "C".repeat(149);
    const folded149 = foldIcalLine(line149).split("\r\n");
    expect(folded149).toEqual(["C".repeat(75), ` ${"C".repeat(74)}`]);
    expect(folded149.map((line) => asciiBytes(line).length)).toEqual([75, 75]);

    const line150 = "D".repeat(150);
    const folded150Text = foldIcalLine(line150);
    const folded150 = folded150Text.split("\r\n");
    expect(folded150).toEqual(["D".repeat(75), ` ${"D".repeat(74)}`, " D"]);
    expect(folded150.map((line) => asciiBytes(line).length)).toEqual([
      75, 75, 2,
    ]);
    expect(folded150Text.replace(/\r\n /g, "")).toBe(line150);

    // Continuation lines count their leading space toward the 75-octet limit.
    for (const [limit, line] of [
      [75, "x".repeat(400)],
      [5, "é😀abc".repeat(10)],
      [10, "😀".repeat(20)],
    ] as const) {
      const folded = foldIcalLine(line, limit);
      expect(folded).toContain("\r\n");
      expect(folded.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
      const parts = folded.split("\r\n");
      for (const part of parts) {
        expect(asciiBytes(part).length).toBeLessThanOrEqual(limit);
        expect(
          new TextDecoder("utf-8", { fatal: true }).decode(asciiBytes(part)),
        ).toBe(part);
      }
      expect(parts.slice(1).every((part) => part.startsWith(" "))).toBe(true);
      expect(folded.replace(/\r\n /g, "")).toBe(line);
    }
  });

  it("folds multibyte UTF-8 without splitting code points", () => {
    const exact73e = `${"a".repeat(73)}é`;
    expect(asciiBytes(exact73e).length).toBe(75);
    expect(foldIcalLine(exact73e)).toBe(exact73e);

    const over74e = `${"a".repeat(74)}é`;
    expect(asciiBytes(over74e).length).toBe(76);
    expect(foldIcalLine(over74e).split("\r\n")).toEqual(["a".repeat(74), " é"]);

    const exact71emoji = `${"a".repeat(71)}😀`;
    expect(asciiBytes(exact71emoji).length).toBe(75);
    expect(foldIcalLine(exact71emoji)).toBe(exact71emoji);

    const over72emoji = `${"a".repeat(72)}😀`;
    expect(foldIcalLine(over72emoji).split("\r\n")).toEqual([
      "a".repeat(72),
      " 😀",
    ]);

    expect(foldIcalLine("😀é", 5)).toBe("😀\r\n é");
    expect(foldIcalLine("😀😀", 5)).toBe("😀\r\n 😀");
    expect(foldIcalLine("", 5)).toBe("");
    expect(foldIcalLine("x", 5)).toBe("x");

    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      4,
      4.999,
      5.5,
      "75" as unknown as number,
    ]) {
      expect(() => foldIcalLine("x", bad)).toThrow(/maxOctets/);
    }
  });

  it("validates every feed and event input field", () => {
    const valid: IcalEvent = {
      uid: "u1",
      startTime: start,
      endTime: end,
      summary: "S",
    };
    expect(() =>
      buildIcalFeed(null as unknown as Parameters<typeof buildIcalFeed>[0]),
    ).toThrow(/input must be an object/);
    expect(() =>
      buildIcalFeed({
        calendarName: 1 as unknown as string,
        dtstamp,
        events: [],
      }),
    ).toThrow(/calendarName/);
    expect(() =>
      buildIcalFeed({ calendarName: "   ", dtstamp, events: [] }),
    ).toThrow(/calendarName/);
    expect(() =>
      buildIcalFeed({
        calendarName: "Cal",
        dtstamp,
        events: null as unknown as IcalEvent[],
      }),
    ).toThrow(/events must be an array/);
    expect(() =>
      buildIcalFeed({ calendarName: "Cal", dtstamp: Number.NaN, events: [] }),
    ).toThrow(/dtstamp/);
    expect(() =>
      buildIcalFeed({
        calendarName: "Cal",
        dtstamp: 1.5,
        events: [],
      }),
    ).toThrow(/dtstamp/);
    const year10000 = new Date(0);
    year10000.setUTCFullYear(10000, 0, 1);
    expect(() =>
      buildIcalFeed({
        calendarName: "Cal",
        dtstamp: year10000.getTime(),
        events: [],
      }),
    ).toThrow(/dtstamp|year/);

    const invalidEvents: Array<{
      event: unknown;
      pattern: RegExp;
    }> = [
      { event: null, pattern: /events\[0\] must be an object/ },
      { event: 42, pattern: /events\[0\] must be an object/ },
      { event: { ...valid, uid: undefined }, pattern: /uid/ },
      { event: { ...valid, uid: 7 }, pattern: /uid/ },
      { event: { ...valid, uid: "   " }, pattern: /uid/ },
      { event: { ...valid, summary: undefined }, pattern: /summary/ },
      { event: { ...valid, summary: 7 }, pattern: /summary/ },
      { event: { ...valid, summary: " " }, pattern: /summary/ },
      { event: { ...valid, description: 7 }, pattern: /description/ },
      { event: { ...valid, location: 7 }, pattern: /location/ },
      { event: { ...valid, startTime: Number.NaN }, pattern: /startTime/ },
      { event: { ...valid, startTime: 1.5 }, pattern: /startTime/ },
      { event: { ...valid, endTime: Number.NaN }, pattern: /endTime/ },
      { event: { ...valid, endTime: 1.5 }, pattern: /endTime/ },
      { event: { ...valid, endTime: start }, pattern: /after startTime/ },
      {
        event: { ...valid, endTime: start - 1 },
        pattern: /after startTime/,
      },
      {
        event: { ...valid, startTime: year10000.getTime() },
        pattern: /startTime|year/,
      },
      {
        event: { ...valid, endTime: year10000.getTime() },
        pattern: /endTime|year/,
      },
    ];
    for (const { event, pattern } of invalidEvents) {
      expect(() =>
        buildIcalFeed({
          calendarName: "Cal",
          dtstamp,
          events: [event as IcalEvent],
        }),
      ).toThrow(pattern);
    }
    expect(() =>
      buildIcalFeed({
        calendarName: "Cal",
        dtstamp,
        events: [valid, { ...valid, summary: "x", uid: undefined as never }],
      }),
    ).toThrow(/events\[1\]/);
  });

  it("rejects duplicate UIDs and produces deterministic sorted output", () => {
    const events: IcalEvent[] = [
      { uid: "b", startTime: start, endTime: end, summary: "B" },
      { uid: "a", startTime: start, endTime: end, summary: "A" },
      { uid: "z", startTime: start - 3_600_000, endTime: end, summary: "Z" },
      {
        uid: "c",
        startTime: start + 3_600_000,
        endTime: end + 3_600_000,
        summary: "C",
      },
    ];
    const forward = buildIcalFeed({ calendarName: "Cal", dtstamp, events });
    const reverse = buildIcalFeed({
      calendarName: "Cal",
      dtstamp,
      events: [...events].reverse(),
    });
    const rotated = buildIcalFeed({
      calendarName: "Cal",
      dtstamp,
      events: [events[2], events[1], events[3], events[0]].filter(
        (event): event is IcalEvent => event !== undefined,
      ),
    });
    expect(forward).toBe(reverse);
    expect(forward).toBe(rotated);
    const parsed = parseIcalFeed(forward);
    expect(parsed.events.map((event) => event.UID)).toEqual([
      "z",
      "a",
      "b",
      "c",
    ]);
    expect(parsed.events.map((event) => event.SUMMARY)).toEqual([
      "Z",
      "A",
      "B",
      "C",
    ]);
    expect(() =>
      buildIcalFeed({
        calendarName: "Cal",
        dtstamp,
        events: [validEvent(), { ...validEvent(), startTime: start + 1 }],
      }),
    ).toThrow(/Duplicate event uid: u1/);
    // UIDs are compared verbatim (not trimmed or case-folded).
    const caseDistinct = parseIcalFeed(
      buildIcalFeed({
        calendarName: "Cal",
        dtstamp,
        events: [
          { ...validEvent(), uid: "u1" },
          { ...validEvent(), uid: "U1" },
          { ...validEvent(), uid: " u1 " },
        ],
      }),
    );
    expect(caseDistinct.events.map((event) => event.UID)).toEqual([
      " u1 ",
      "U1",
      "u1",
    ]);
  });

  function validEvent(): IcalEvent {
    return {
      uid: "u1",
      startTime: start,
      endTime: end,
      summary: "Summary",
    };
  }

  it("builds CRLF-only calendars with exact headers and optional fields", () => {
    const ics = buildIcalFeed({
      calendarName: "Lab; Calendar",
      dtstamp,
      events: [
        {
          uid: "evt-1",
          startTime: start,
          endTime: end,
          summary: "Class; Intro, 1",
          description: "",
          location: "",
        },
      ],
    });
    expect(ics.endsWith("\r\n")).toBe(true);
    expect(ics.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
    const parsed = parseIcalFeed(ics);
    expect(parsed.lines.slice(0, 6)).toEqual([
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Generic Events//EN",
      "CALSCALE:GREGORIAN",
      "X-WR-CALNAME:Lab\\; Calendar",
      "BEGIN:VEVENT",
    ]);
    expect(parsed.lines[parsed.lines.length - 1]).toBe("END:VCALENDAR");
    expect(parsed.events).toEqual([
      {
        UID: "evt-1",
        DTSTAMP: "20260102T030405Z",
        DTSTART: "20260601T093000Z",
        DTEND: "20260601T110000Z",
        SUMMARY: "Class\\; Intro\\, 1",
        DESCRIPTION: "",
        LOCATION: "",
      },
    ]);
    expect(parsed.lines).not.toContain("VALARM");

    const noOptional = parseIcalFeed(
      buildIcalFeed({ calendarName: "Cal", dtstamp, events: [validEvent()] }),
    );
    expect(noOptional.events[0]).not.toHaveProperty("DESCRIPTION");
    expect(noOptional.events[0]).not.toHaveProperty("LOCATION");
  });

  it("property: folded feeds unfold to the exact escaped logical fields", () => {
    const alphabet = [
      "a",
      "Z",
      " ",
      ";",
      ",",
      "\\",
      "\n",
      "\r",
      "é",
      "😀",
      "|",
      ":",
    ];
    const textArb = fc
      .array(fc.constantFrom(...alphabet), { maxLength: 60 })
      .map((chars) => chars.join(""));
    fc.assert(
      fc.property(
        textArb,
        fc.option(textArb, { nil: undefined }),
        fc.option(textArb, { nil: undefined }),
        (summarySuffix, description, location) => {
          const summary = `S${summarySuffix}`;
          const events: IcalEvent[] = [
            {
              uid: "evt-1",
              startTime: start,
              endTime: end,
              summary,
              ...(description !== undefined ? { description } : {}),
              ...(location !== undefined ? { location } : {}),
            },
          ];
          const ics = buildIcalFeed({
            calendarName: "Cal;\\,😀",
            dtstamp,
            events,
          });
          const parsed = parseIcalFeed(ics);
          const event = parsed.events[0];
          if (!event) return false;
          const normalize = (value: string) => value.replace(/\r\n|\r/g, "\n");
          if (unescapeIcalText(event.SUMMARY ?? "") !== normalize(summary))
            return false;
          if (unescapeIcalText(event.UID ?? "") !== "evt-1") return false;
          if (
            unescapeIcalText(parsed.headers["X-WR-CALNAME"] ?? "") !==
            "Cal;\\,😀"
          )
            return false;
          if (description !== undefined) {
            if (
              unescapeIcalText(event.DESCRIPTION ?? "") !==
              normalize(description)
            )
              return false;
          } else if ("DESCRIPTION" in event) {
            return false;
          }
          if (location !== undefined) {
            if (unescapeIcalText(event.LOCATION ?? "") !== normalize(location))
              return false;
          } else if ("LOCATION" in event) {
            return false;
          }
          return true;
        },
      ),
      { numRuns: 120, seed: 20261225 },
    );
  });
});

describe("csv regression", () => {
  it("mitigates every formula trigger, control prefix and negative number", () => {
    const dangerous = [
      "=1+1",
      "+cmd",
      "-2+3",
      "@SUM(A1)",
      " =1",
      "\t=1",
      "\r=1",
      "\n=1",
      "\t",
      "\r",
      "\n",
      "\t\t",
      " \t=1",
      "\u000b=1",
      "\u000c=1",
      "\u00a0=1",
      "\u200b=1",
      "\u0000=1",
      "\u0001=1",
      "\u007f=1",
      "\ufeff=1",
      "\u2028=1",
    ];
    for (const input of dangerous) {
      expect(csvCell(input)).toBe(`'${input}`);
      expect(csvCell(input).startsWith("'")).toBe(true);
    }
    // Whitespace-only / control-only prefixes without a trigger are not altered.
    for (const safe of [
      " ",
      "   ",
      "\u00a0",
      "\u200b",
      "\u0000",
      "\u0001",
      "\u000b",
      "\u000c",
      "\u007f",
      "\ufeff",
      "\u2028",
    ]) {
      expect(csvCell(safe)).toBe(safe);
      expect(csvCell(safe).startsWith("'")).toBe(false);
    }
    for (const safe of [
      "a=b",
      "a+b",
      "a-b",
      "a@b",
      "1=1",
      "😀=1",
      "(=1)",
      "safe",
    ]) {
      expect(csvCell(safe)).toBe(safe);
    }
    expect(csvCell(-5)).toBe("'-5");
    expect(csvCell(-0.5)).toBe("'-0.5");
    expect(csvCell(-0)).toBe("0");
    expect(csvCell(0)).toBe("0");
    expect(csvCell(1.25)).toBe("1.25");
    expect(csvCell(-Number.MIN_VALUE)).toBe(`'${String(-Number.MIN_VALUE)}`);
    expect(csvCell(true)).toBe("true");
    expect(csvCell(false)).toBe("false");
    expect(csvCell(null)).toBe("");
    expect(csvCell(undefined)).toBe("");
    expect(csvCell('=HYPERLINK("http://x","click")')).toBe(
      `'=HYPERLINK("http://x","click")`,
    );
    expect(toCsv([{ name: '=HYPERLINK("http://x","click")' }], ["name"])).toBe(
      'name\r\n"\'=HYPERLINK(""http://x"",""click"")"\r\n',
    );
  });

  it("quotes RFC 4180 commas, quotes, CR, LF and CRLF faithfully", () => {
    const row = {
      quote: 'he said "hi"',
      comma: "a,b",
      lf: "line1\nline2",
      cr: "a\rb",
      crlf: "a\r\nb",
      plain: "hello",
    };
    const csv = toCsv([row], ["plain", "comma", "quote", "lf", "cr", "crlf"]);
    expect(csv).toBe(
      'plain,comma,quote,lf,cr,crlf\r\nhello,"a,b","he said ""hi""","line1\nline2","a\rb","a\r\nb"\r\n',
    );
    const parsed = parseCsv(csv);
    expect(parsed[1]).toEqual([
      "hello",
      "a,b",
      'he said "hi"',
      "line1\nline2",
      "a\rb",
      "a\r\nb",
    ]);
    expect(toCsv([{ a: "  padded  " }], ["a"])).toBe("a\r\n  padded  \r\n");
  });

  it("applies formula mitigation and RFC quoting to headers too", () => {
    expect(toCsv([], ["=evil"])).toBe("'=evil\r\n");
    expect(toCsv([], [" =evil", "\t=evil"])).toBe("' =evil,'\t=evil\r\n");
    expect(toCsv([], ["a,b", 'q"q', "line\nbreak"])).toBe(
      '"a,b","q""q","line\nbreak"\r\n',
    );
    expect(csvCell('=a,"b"\n', "name")).toBe('\'=a,"b"\n');
    const parsed = parseCsv(
      toCsv([{ name: '=HYPERLINK("http://x","click")' }], ["name"]),
    );
    expect(parsed[1]?.[0]).toBe('\'=HYPERLINK("http://x","click")');
  });

  it("validates columns, headers, rows and finite numbers", () => {
    expect(() => toCsv([], null as unknown as string[])).toThrow(
      /columns must be a non-empty array/,
    );
    expect(() => toCsv([], undefined as unknown as string[])).toThrow(
      /columns/,
    );
    expect(() => toCsv([], "a" as unknown as string[])).toThrow(/columns/);
    expect(() => toCsv([], [])).toThrow(/columns/);
    expect(() => toCsv([], [""])).toThrow(/column names/);
    expect(() => toCsv([], [1 as unknown as string])).toThrow(/column names/);
    expect(() => toCsv([], ["a", "a"])).toThrow(/Duplicate column: a/);
    expect(() => toCsv([], ["__proto__", "__proto__"])).toThrow(
      /Duplicate column: __proto__/,
    );
    expect(() =>
      toCsv(null as unknown as Array<Record<string, CsvCell>>, ["a"]),
    ).toThrow(/rows must be an array/);
    expect(() => toCsv([], ["a"])).not.toThrow();
    expect(toCsv([], ["a", "b"])).toBe("a,b\r\n");

    for (const row of [null, undefined, 1, "x", true, []]) {
      expect(() =>
        toCsv([row as unknown as Record<string, CsvCell>], ["a"]),
      ).toThrow(/Row 0 must be an object/);
    }
    expect(() =>
      toCsv([{ a: 1 }, null as unknown as Record<string, CsvCell>], ["a"]),
    ).toThrow(/Row 1 must be an object/);

    for (const bad of [Number.NaN, Infinity, -Infinity]) {
      expect(() => toCsv([{ amount: bad }], ["amount"])).toThrow(
        /Row 0 column amount: number must be finite/,
      );
    }
    for (const bad of [{}, [], () => 1, Symbol("x"), 1n, new Date()]) {
      expect(() =>
        toCsv([{ amount: bad as unknown as CsvCell }], ["amount"]),
      ).toThrow(/Row 0 column amount: unsupported value type/);
    }
  });

  it("handles missing, inherited and prototype-named keys safely", () => {
    expect(toCsv([{ a: 1 }], ["a", "b"])).toBe("a,b\r\n1,\r\n");
    expect(toCsv([{ b: 2, a: 1 }], ["a", "b"])).toBe("a,b\r\n1,2\r\n");
    expect(
      toCsv([{ a: "x" }], ["a", "toString", "__proto__", "constructor"]),
    ).toBe("a,toString,__proto__,constructor\r\nx,,,\r\n");
    const inherited = Object.create({ a: "inherited" }) as Record<
      string,
      CsvCell
    >;
    inherited.b = "own";
    expect(toCsv([inherited], ["a", "b"])).toBe("a,b\r\n,own\r\n");
    const ownProto = JSON.parse('{"__proto__":"own"}') as Record<
      string,
      CsvCell
    >;
    expect(toCsv([ownProto], ["__proto__"])).toBe("__proto__\r\nown\r\n");
  });

  it("property: generated cells round-trip with injection safety", () => {
    const pool = [
      "=",
      "+",
      "-",
      "@",
      "\t",
      "\r",
      "\n",
      "\u0000",
      "\u000b",
      "\u000c",
      "\u00a0",
      "\u200b",
      "\ufeff",
      "\u2028",
      " ",
      "a",
      "Z",
      "é",
      "😀",
      ",",
      '"',
      "\\",
      ";",
    ];
    const dangerString = fc
      .array(fc.constantFrom(...pool), { maxLength: 24 })
      .map((chars) => chars.join(""));
    const cellArb = fc.oneof(
      dangerString,
      fc.constantFrom(-1, -0, 0, 1, 1.5, -1.5, 42),
      fc.boolean(),
      fc.constant(null),
      fc.constant(undefined),
    );
    const needsFormulaPrefix = (text: string): boolean => {
      if (text.length === 0) return false;
      for (const char of text) {
        if (char === "\t" || char === "\r" || char === "\n") return true;
        if (/^[\s\p{Cc}\p{Cf}]$/u.test(char)) continue;
        return char === "=" || char === "+" || char === "-" || char === "@";
      }
      return false;
    };
    fc.assert(
      fc.property(
        fc.array(fc.record({ a: cellArb, b: cellArb, c: cellArb }), {
          maxLength: 5,
        }),
        (rows) => {
          const columns = ["a", "b", "c"];
          const csv = toCsv(rows, columns);
          if (!csv.endsWith("\r\n")) return false;
          const parsed = parseCsv(csv);
          if (parsed.length !== rows.length + 1) return false;
          if (parsed[0]?.join(",") !== "a,b,c") return false;
          for (let r = 0; r < rows.length; r += 1) {
            const row = rows[r];
            if (!row) return false;
            for (let c = 0; c < columns.length; c += 1) {
              const key = columns[c] as "a" | "b" | "c";
              const raw = row[key];
              let expected: string;
              if (raw === null || raw === undefined) expected = "";
              else if (typeof raw === "boolean") expected = String(raw);
              else expected = String(raw);
              if (needsFormulaPrefix(expected)) expected = `'${expected}`;
              if (parsed[r + 1]?.[c] !== expected) return false;
            }
          }
          return true;
        },
      ),
      { numRuns: 180, seed: 20261225 },
    );
  });
});

describe("checkin regression", () => {
  it("pins deterministic 16-hex codes for fixed input pairs", () => {
    expect(checkInCodeFor("reg_123", "profile_abc")).toBe("f7811a74c006eb2a");
    expect(checkInCodeFor("registration-1", "participant-a")).toBe(
      "0b3fa77c8ab9ddf2",
    );
    expect(checkInCodeFor("a", "b")).toBe("65d7d88a74c11fa8");
    expect(checkInCodeFor("r😀", "p")).toBe("c442b9fa30ba7b34");
    expect(checkInCodeFor("rég", "p")).toBe("4552e389780f90a7");
  });

  it("derives lowercase fixed-length codes sensitive to arguments and encoding", () => {
    const code = checkInCodeFor("reg_123", "profile_abc");
    expect(typeof code).toBe("string");
    expect(code).toHaveLength(16);
    expect(code).toMatch(/^[0-9a-f]{16}$/);
    expect(checkInCodeFor("reg_123", "profile_abc")).toBe(code);
    expect(checkInCodeFor("profile_abc", "reg_123")).not.toBe(code);
    expect(checkInCodeFor("Reg_123", "profile_abc")).not.toBe(code);
    expect(checkInCodeFor(" reg_123 ", "profile_abc")).not.toBe(code);
    expect(checkInCodeFor("rég", "p")).not.toBe(
      checkInCodeFor("re\u0301g", "p"),
    );
    expect(checkInCodeFor("😀", "p")).not.toBe(checkInCodeFor("?", "p"));
    expect(checkInCodeFor("a".repeat(65_535), "p")).not.toBe(
      checkInCodeFor("a".repeat(65_536), "p"),
    );
  });

  it("is separator-safe across part boundaries and handles long inputs", () => {
    const pairs: Array<[string, string]> = [
      ["ab", "c"],
      ["a", "bc"],
      ["a|b", "c"],
      ["a", "b|c"],
      ["a\u001fb", "c"],
      ["a", "b\u001fc"],
      ["a\u0000b", "c"],
      ["a", "b\u0000c"],
      ["a:b", "c"],
      ["a", "b:c"],
    ];
    const codes = pairs.map(([registrationId, participantProfileId]) =>
      checkInCodeFor(registrationId, participantProfileId),
    );
    expect(new Set(codes).size).toBe(pairs.length);
    expect(codes.every((value) => /^[0-9a-f]{16}$/.test(value))).toBe(true);

    const withSecret = checkInCodeFor(
      "secret-registration-value",
      "secret-participant-value",
    );
    expect(withSecret).not.toContain("secret");
    expect(withSecret).toHaveLength(16);
    const longA = "x".repeat(65_536);
    const longB = "y".repeat(131_072);
    const longCode = checkInCodeFor(longA, longB);
    expect(longCode).toMatch(/^[0-9a-f]{16}$/);
    expect(checkInCodeFor(longA, longB)).toBe(longCode);
  });

  it("rejects blank and non-string identifiers with field-named errors", () => {
    for (const bad of ["", "   ", "\t\n"]) {
      expect(() => checkInCodeFor(bad, "profile")).toThrow(/registrationId/);
      expect(() => checkInCodeFor("reg", bad)).toThrow(/participantProfileId/);
    }
    for (const bad of [undefined, null, 42, {}, [], true]) {
      expect(() => checkInCodeFor(bad as unknown as string, "profile")).toThrow(
        /registrationId/,
      );
      expect(() => checkInCodeFor("reg", bad as unknown as string)).toThrow(
        /participantProfileId/,
      );
    }
  });

  it("property: deterministic string output over arbitrary UTF-16 inputs", () => {
    const nonBlank = fc.string({ maxLength: 40 }).map((suffix) => `x${suffix}`);
    fc.assert(
      fc.property(
        nonBlank,
        nonBlank,
        (registrationId, participantProfileId) => {
          const first = checkInCodeFor(registrationId, participantProfileId);
          const second = checkInCodeFor(registrationId, participantProfileId);
          return (
            typeof first === "string" &&
            first.length === 16 &&
            /^[0-9a-f]{16}$/.test(first) &&
            first === second
          );
        },
      ),
      { numRuns: 150, seed: 20261225 },
    );
  });

  it("produces distinct codes across many fixed input pairs", () => {
    const codes = new Set<string>();
    for (let index = 0; index < 200; index += 1) {
      codes.add(checkInCodeFor(`reg-${index}`, `profile-${index}`));
    }
    expect(codes.size).toBe(200);
  });
});

describe("feedback regression", () => {
  it("accepts every rating 1..5 and preserves comments verbatim", () => {
    expect(MAX_FEEDBACK_COMMENT_LENGTH).toBe(2000);
    for (let rating = 1; rating <= 5; rating += 1) {
      expect(validateFeedback({ rating, comment: "ok" })).toEqual({
        rating,
        comment: "ok",
      });
    }
    const preserved = "  padded\n\twith\r\nwhitespace  ";
    expect(validateFeedback({ rating: 3, comment: preserved })).toEqual({
      rating: 3,
      comment: preserved,
    });
    expect(validateFeedback({ rating: 5, comment: "" })).toEqual({
      rating: 5,
      comment: "",
    });
    const exact = "x".repeat(MAX_FEEDBACK_COMMENT_LENGTH);
    expect(validateFeedback({ rating: 4, comment: exact })).toEqual({
      rating: 4,
      comment: exact,
    });
    const emojiExact = "😀".repeat(1000);
    expect(emojiExact.length).toBe(2000);
    expect(validateFeedback({ rating: 2, comment: emojiExact }).comment).toBe(
      emojiExact,
    );
    const withNul = "a\u0000b";
    expect(validateFeedback({ rating: 1, comment: withNul }).comment).toBe(
      withNul,
    );
  });

  it("rejects non-object inputs, invalid ratings and invalid comments", () => {
    for (const badInput of [null, undefined, "x", 5, true, Symbol("x")]) {
      expect(() =>
        validateFeedback(badInput as unknown as FeedbackInput),
      ).toThrow(/feedback input must be an object/);
    }
    expect(() => validateFeedback([] as unknown as FeedbackInput)).toThrow(
      /rating/,
    );

    for (const rating of [
      0,
      -0,
      6,
      -1,
      3.5,
      5.0000001,
      Number.NaN,
      Infinity,
      -Infinity,
      Number.MAX_SAFE_INTEGER,
      "5",
      null,
      undefined,
      true,
      [],
      {},
    ]) {
      expect(() => validateFeedback({ rating, comment: "x" })).toThrow(
        /rating/,
      );
    }
    expect(() => validateFeedback({ rating: 3.5, comment: "x" })).toThrow(
      /rating must be an integer between 1 and 5/,
    );
    expect(() => validateFeedback({ rating: 0, comment: "x" })).toThrow(
      /rating must be between 1 and 5/,
    );
    expect(() => validateFeedback({ rating: 6, comment: "x" })).toThrow(
      /rating must be between 1 and 5/,
    );

    for (const comment of [
      undefined,
      null,
      123,
      true,
      {},
      [],
      () => "x",
      Symbol("x"),
    ]) {
      expect(() => validateFeedback({ rating: 3, comment })).toThrow(
        /comment must be a string/,
      );
    }
    expect(() =>
      validateFeedback({
        rating: 3,
        comment: "x".repeat(MAX_FEEDBACK_COMMENT_LENGTH + 1),
      }),
    ).toThrow(/at most 2000 characters/);
    expect(() =>
      validateFeedback({ rating: 3, comment: "😀".repeat(1001) }),
    ).toThrow(/at most 2000 characters/);
    expect(() =>
      validateFeedback({
        rating: 3,
        comment: `${"x".repeat(1999)}😀`,
      }),
    ).toThrow(/at most 2000 characters/);
  });

  it("ignores unknown fields and strips them from the return value", () => {
    const result = validateFeedback({
      rating: 4,
      comment: "ok",
      extra: "ignored",
      participantId: "p1",
      ratingOverride: 1,
    } as unknown as FeedbackInput);
    expect(result).toEqual({ rating: 4, comment: "ok" });
    expect(Object.keys(result).sort()).toEqual(["comment", "rating"]);
  });

  it("property: accepted payloads round-trip and trailing fields stay stripped", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5 }),
        fc.string({ maxLength: MAX_FEEDBACK_COMMENT_LENGTH }),
        fc.string({ maxLength: 10 }),
        (rating, comment, extra) => {
          const result = validateFeedback({
            rating,
            comment,
            unknown: extra,
          } as unknown as FeedbackInput);
          const keys = Object.keys(result).sort();
          return (
            result.rating === rating &&
            result.comment === comment &&
            keys.length === 2 &&
            keys[0] === "comment" &&
            keys[1] === "rating"
          );
        },
      ),
      { numRuns: 120, seed: 20261225 },
    );
    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ max: 0 }),
          fc.integer({ min: 6 }),
          fc.constantFrom(3.5, Number.NaN, Infinity, -Infinity),
          fc.string(),
        ),
        fc.string({ maxLength: MAX_FEEDBACK_COMMENT_LENGTH }),
        (rating, comment) => {
          try {
            validateFeedback({ rating, comment });
            return false;
          } catch {
            return true;
          }
        },
      ),
      { numRuns: 100, seed: 20261225 },
    );
    fc.assert(
      fc.property(
        fc.string({
          minLength: MAX_FEEDBACK_COMMENT_LENGTH + 1,
          maxLength: 2100,
        }),
        (comment) => {
          try {
            validateFeedback({ rating: 3, comment });
            return false;
          } catch {
            return true;
          }
        },
      ),
      { numRuns: 40, seed: 20261225 },
    );
  });
});

describe("paymentProvider regression", () => {
  const statuses = ["requiresAction", "succeeded", "failed", "cancelled"];

  it("pins provider/status enums and the exact transition table", () => {
    expect([...PAYMENT_PROVIDERS]).toEqual(["manual", "stub"]);
    expect([...PAYMENT_INTENT_STATUSES]).toEqual(statuses);
    expect(PAYMENT_INTENT_TRANSITIONS).toEqual({
      requiresAction: ["succeeded", "failed", "cancelled"],
      succeeded: [],
      failed: [],
      cancelled: [],
    });
    expect(paymentModeForProvider("manual")).toBe("other");
    expect(paymentModeForProvider("stub")).toBe("card");
    for (const provider of [
      "paypal",
      "Manual",
      " manual ",
      "",
      null,
      undefined,
      1,
      true,
      {},
      [],
    ]) {
      expect(() => paymentModeForProvider(provider)).toThrow(
        /Unknown payment provider/,
      );
    }
  });

  it("exhaustively enforces the full payment-intent transition matrix", () => {
    const allowedEdges = new Set([
      "requiresAction->succeeded",
      "requiresAction->failed",
      "requiresAction->cancelled",
    ]);
    let allowedCount = 0;
    for (const from of statuses) {
      for (const to of statuses) {
        const allowed = allowedEdges.has(`${from}->${to}`);
        expect(canTransitionPaymentIntent(from, to)).toBe(allowed);
        if (allowed) {
          allowedCount += 1;
          expect(nextPaymentIntentStatus(from, to)).toBe(to);
        } else {
          expect(() => nextPaymentIntentStatus(from, to)).toThrow(
            /Invalid payment intent transition/,
          );
        }
      }
    }
    expect(allowedCount).toBe(3);
    for (const status of statuses) {
      expect(canTransitionPaymentIntent(status, status)).toBe(false);
    }
    for (const bad of [
      "unknown",
      "",
      "RequiresAction",
      "SUCCEEDED",
      null,
      undefined,
      0,
      true,
      {},
      [],
    ]) {
      expect(() => canTransitionPaymentIntent(bad, "succeeded")).toThrow(
        /Unknown from status/,
      );
      expect(() => canTransitionPaymentIntent("requiresAction", bad)).toThrow(
        /Unknown to status/,
      );
      expect(() => nextPaymentIntentStatus(bad, "succeeded")).toThrow(
        /Unknown from status/,
      );
      expect(() => nextPaymentIntentStatus("requiresAction", bad)).toThrow(
        /Unknown to status/,
      );
      expect(() => canTransitionPaymentIntent(bad, bad)).toThrow(
        /Unknown from status/,
      );
    }
  });

  it("computes remaining payable and rejects invalid/unsafe balances", () => {
    expect(
      remainingPayableCents({
        totalCents: 10_000,
        committedCents: 2_000,
        reservedCents: 3_000,
      }),
    ).toBe(5_000);
    expect(
      remainingPayableCents({
        totalCents: 0,
        committedCents: 0,
        reservedCents: 0,
      }),
    ).toBe(0);
    expect(
      remainingPayableCents({
        totalCents: 100,
        committedCents: 80,
        reservedCents: 90,
      }),
    ).toBe(-70);
    expect(
      remainingPayableCents({
        totalCents: Number.MAX_SAFE_INTEGER,
        committedCents: Number.MAX_SAFE_INTEGER,
        reservedCents: 0,
      }),
    ).toBe(0);
    expect(() =>
      remainingPayableCents({
        totalCents: 0,
        committedCents: Number.MAX_SAFE_INTEGER,
        reservedCents: Number.MAX_SAFE_INTEGER,
      }),
    ).toThrow(/remaining balance is not a safe integer/);

    const base = { totalCents: 100, committedCents: 20, reservedCents: 10 };
    const badValues: unknown[] = [
      Number.NaN,
      Infinity,
      -Infinity,
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      "10",
      null,
      undefined,
      true,
    ];
    for (const field of [
      "totalCents",
      "committedCents",
      "reservedCents",
    ] as const) {
      for (const bad of badValues) {
        expect(() =>
          remainingPayableCents({ ...base, [field]: bad } as unknown as {
            totalCents: number;
            committedCents: number;
            reservedCents: number;
          }),
        ).toThrow(new RegExp(field));
      }
    }
  });

  it("validates positive payment amounts against the remaining balance", () => {
    expect(
      assertPaymentAmountWithinRemaining({
        amountCents: 5_000,
        totalCents: 10_000,
        committedCents: 2_000,
        reservedCents: 3_000,
      }),
    ).toBe(0);
    expect(
      assertPaymentAmountWithinRemaining({
        amountCents: 1,
        totalCents: 10_000,
        committedCents: 0,
        reservedCents: 0,
      }),
    ).toBe(9_999);
    expect(
      assertPaymentAmountWithinRemaining({
        amountCents: Number.MAX_SAFE_INTEGER,
        totalCents: Number.MAX_SAFE_INTEGER,
        committedCents: 0,
        reservedCents: 0,
      }),
    ).toBe(0);
    expect(() =>
      assertPaymentAmountWithinRemaining({
        amountCents: 5_001,
        totalCents: 10_000,
        committedCents: 2_000,
        reservedCents: 3_000,
      }),
    ).toThrow(/exceeds the remaining booking balance/);
    expect(() =>
      assertPaymentAmountWithinRemaining({
        amountCents: 1,
        totalCents: 10,
        committedCents: 10,
        reservedCents: 10,
      }),
    ).toThrow(/exceeds the remaining booking balance/);
    for (const bad of [
      0,
      -1,
      -0,
      1.5,
      Number.NaN,
      Infinity,
      -Infinity,
      Number.MAX_SAFE_INTEGER + 1,
      "1" as unknown as number,
      null as unknown as number,
      undefined as unknown as number,
    ]) {
      expect(() =>
        assertPaymentAmountWithinRemaining({
          amountCents: bad,
          totalCents: 10_000,
          committedCents: 0,
          reservedCents: 0,
        }),
      ).toThrow(/amountCents must be a positive safe integer/);
    }
    expect(() =>
      assertPaymentAmountWithinRemaining({
        amountCents: 1,
        totalCents: -1,
        committedCents: 0,
        reservedCents: 0,
      }),
    ).toThrow(/totalCents/);
    expect(() =>
      assertPaymentAmountWithinRemaining({
        amountCents: 1,
        totalCents: 0,
        committedCents: Number.MAX_SAFE_INTEGER,
        reservedCents: Number.MAX_SAFE_INTEGER,
      }),
    ).toThrow(/remaining balance is not a safe integer/);
  });

  it("formats and validates deterministic provider external references", () => {
    expect(providerExternalRef("manual", "intent_1")).toBe("manual:intent_1");
    expect(providerExternalRef("stub", "  id  ")).toBe("stub:id");
    expect(providerExternalRef("stub", "  a:b:c  ")).toBe("stub:a:b:c");
    expect(providerExternalRef("manual", "a b")).toBe("manual:a b");
    const ref = providerExternalRef("stub", "  intent:with:colons  ");
    expect(ref.slice(0, ref.indexOf(":"))).toBe("stub");
    expect(ref.slice(ref.indexOf(":") + 1)).toBe("intent:with:colons");
    expect(providerExternalRef("stub", "  intent:with:colons  ")).toBe(ref);
    expect(() => providerExternalRef("stub", "")).toThrow(/intentId/);
    for (const badId of [
      "",
      "   ",
      "\t\n",
      null,
      undefined,
      0,
      false,
      {},
      [],
    ]) {
      expect(() => providerExternalRef("stub", badId)).toThrow(/intentId/);
    }
    for (const badProvider of [
      "paypal",
      "Stub",
      " stub ",
      "",
      null,
      undefined,
      1,
      {},
    ]) {
      expect(() => providerExternalRef(badProvider, "id")).toThrow(
        /Unknown payment provider/,
      );
      expect(() => providerExternalRef(badProvider, "")).toThrow(
        /Unknown payment provider/,
      );
    }
  });
});

describe("media regression", () => {
  it("detects remaining binary magic formats and short prefixes", () => {
    expect(sniffMimeType(new Uint8Array(0))).toBeNull();
    expect(
      sniffMimeType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a])),
    ).toBeNull();
    expect(sniffMimeType(new Uint8Array([0xff, 0xd8]))).toBeNull();
    expect(sniffMimeType(asciiBytes("GIF87a"))).toBe("image/gif");
    expect(sniffMimeType(asciiBytes("GIF89a"))).toBe("image/gif");
    expect(
      sniffMimeType(
        concatBytes(
          asciiBytes("RIFF"),
          new Uint8Array([0x24, 0, 0, 0]),
          asciiBytes("WEBPVP8 "),
        ),
      ),
    ).toBe("image/webp");
    expect(
      sniffMimeType(
        concatBytes(
          asciiBytes("RIFF"),
          new Uint8Array([0x24, 0, 0, 0]),
          asciiBytes("WAVEfmt "),
        ),
      ),
    ).toBeNull();
    expect(
      sniffMimeType(
        concatBytes(new Uint8Array([0, 0, 0, 0x18]), asciiBytes("ftypisom")),
      ),
    ).toBe("video/mp4");
    expect(
      sniffMimeType(new Uint8Array([0x49, 0x44, 0x33, 0x04, 0, 0, 0, 0])),
    ).toBe("audio/mpeg");
    for (const second of [0xfb, 0xf3, 0xf2]) {
      expect(sniffMimeType(new Uint8Array([0xff, second, 0x90, 0x64]))).toBe(
        "audio/mpeg",
      );
    }
    expect(sniffMimeType(new Uint8Array([0xff, 0xf1, 0x50, 0x80]))).toBeNull();
  });

  it("classifies text/json/svg and rejects control or invalid bytes", () => {
    expect(sniffMimeType(asciiBytes("a\tb\r\nc"))).toBe("text/plain");
    expect(sniffMimeType(asciiBytes("  \n"))).toBe("text/plain");
    expect(sniffMimeType(asciiBytes("a\u0001b"))).toBeNull();
    expect(sniffMimeType(asciiBytes("a\u0000b"))).toBeNull();
    expect(sniffMimeType(asciiBytes('\ufeff   {"a":1}'))).toBe(
      "application/json",
    );
    expect(sniffMimeType(asciiBytes("[1,2]"))).toBe("application/json");
    expect(sniffMimeType(asciiBytes("\ufeff   hello"))).toBe("text/plain");
    expect(sniffMimeType(asciiBytes('"hello"'))).toBe("text/plain");
    expect(sniffMimeType(asciiBytes('{"a":"\u0001"}'))).toBeNull();

    expect(
      sniffMimeType(
        asciiBytes(
          '<?xml version="1.0"?><?pi test?><!-- c --><!doctype svg><svg/>',
        ),
      ),
    ).toBe("image/svg+xml");
    expect(sniffMimeType(asciiBytes('<?xml version="1.0"'))).toBe("text/plain");
    expect(sniffMimeType(asciiBytes("<!-- unclosed"))).toBe("text/plain");
    expect(sniffMimeType(asciiBytes("<!DOCTYPE svg"))).toBe("text/plain");
    expect(sniffMimeType(asciiBytes(`${"<?pi?>".repeat(16)}<svg/>`))).toBe(
      "image/svg+xml",
    );
    expect(sniffMimeType(asciiBytes(`${"<?pi?>".repeat(17)}<svg/>`))).toBe(
      "text/plain",
    );
    expect(sniffMimeType(asciiBytes("<svgx/>"))).toBe("text/plain");
    expect(sniffMimeType(asciiBytes("<svg:svg/>"))).toBe("image/svg+xml");
  });

  it("reads OOXML markers only inside the bounded 64 KiB sample window", () => {
    const beyond = new Uint8Array(MEDIA_SNIFF_WINDOW_BYTES + 100);
    beyond.set([0x50, 0x4b, 0x03, 0x04], 0);
    beyond.set(asciiBytes("word/document.xml"), MEDIA_SNIFF_WINDOW_BYTES + 10);
    expect(sniffMimeType(beyond)).toBe("application/zip");

    const justInside = new Uint8Array(6000);
    justInside.set([0x50, 0x4b, 0x03, 0x04], 0);
    justInside.set(asciiBytes("xl/workbook.xml"), 5000);
    expect(sniffMimeType(justInside)).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
  });

  it("clips only incomplete trailing UTF-8 at the sample boundary", () => {
    const euro = asciiBytes("€");
    const split3 = concatBytes(
      new Uint8Array(MEDIA_SNIFF_WINDOW_BYTES - 1).fill(0x61),
      euro,
    );
    expect(sniffMimeType(split3)).toBe("text/plain");

    const split2 = concatBytes(
      new Uint8Array(MEDIA_SNIFF_WINDOW_BYTES - 1).fill(0x61),
      asciiBytes("é"),
    );
    expect(sniffMimeType(split2)).toBe("text/plain");

    const split4 = concatBytes(
      new Uint8Array(MEDIA_SNIFF_WINDOW_BYTES - 1).fill(0x61),
      asciiBytes("😀"),
    );
    expect(sniffMimeType(split4)).toBe("text/plain");

    const fits4 = concatBytes(
      new Uint8Array(MEDIA_SNIFF_WINDOW_BYTES - 4).fill(0x61),
      asciiBytes("😀"),
    );
    expect(fits4.length).toBe(MEDIA_SNIFF_WINDOW_BYTES);
    expect(sniffMimeType(fits4)).toBe("text/plain");

    const trailingContinuations = new Uint8Array(
      MEDIA_SNIFF_WINDOW_BYTES + 1,
    ).fill(0x61);
    trailingContinuations.set([0x80, 0x80, 0x80], MEDIA_SNIFF_WINDOW_BYTES - 3);
    expect(sniffMimeType(trailingContinuations)).toBeNull();

    const invalidInner = new Uint8Array(MEDIA_SNIFF_WINDOW_BYTES + 3).fill(
      0x61,
    );
    invalidInner[100] = 0xff;
    invalidInner.set(euro, MEDIA_SNIFF_WINDOW_BYTES - 1);
    expect(sniffMimeType(invalidInner)).toBeNull();
  });

  it("aggregates moderation results with category filters and fail-closed rules", () => {
    expect(aggregateModerationResults([])).toEqual({
      flagged: false,
      categories: [],
    });
    expect(
      aggregateModerationResults([
        { flagged: false, categories: ["ignored"] },
        { flagged: true, categories: [] },
      ]),
    ).toEqual({ flagged: true, categories: [] });
    expect(
      aggregateModerationResults([
        { flagged: true, categories: ["z", "a"] },
        { flagged: true, categories: ["a", "m"] },
        { flagged: false, categories: ["q"] },
      ]),
    ).toEqual({ flagged: true, categories: ["a", "m", "z"] });
    expect(
      aggregateModerationResults(
        [
          { flagged: true, categories: ["hate", "violence"] },
          { flagged: true, categories: ["spam"] },
        ],
        { onlyCategories: ["violence"] },
      ),
    ).toEqual({ flagged: true, categories: ["violence"] });
    expect(
      aggregateModerationResults([{ flagged: true, categories: ["hate"] }], {
        onlyCategories: ["violence"],
      }),
    ).toEqual({ flagged: false, categories: [] });
    expect(
      aggregateModerationResults([{ flagged: true, categories: [] }], {
        onlyCategories: ["violence"],
      }),
    ).toEqual({ flagged: false, categories: [] });
    expect(
      aggregateModerationResults(
        [{ flagged: true, categories: ["violence"] }],
        { onlyCategories: [] },
      ),
    ).toEqual({ flagged: false, categories: [] });
    expect(
      aggregateModerationResults(
        [
          { flagged: true, categories: ["hate"] },
          { flagged: true, categories: ["spam"] },
        ],
        { onlyCategories: ["spam"] },
      ),
    ).toEqual({ flagged: true, categories: ["spam"] });
  });

  it("accepts complete moderation payloads and rejects malformed shapes", () => {
    const accepted: unknown = [
      { flagged: false, categories: {} },
      { flagged: true, categories: { hate: true }, extra: 1 },
    ];
    assertModerationResultsComplete(accepted, 2);
    expect(accepted.map((entry) => entry.flagged)).toEqual([false, true]);
    expect(accepted[1]).toMatchObject({ extra: 1 });
    for (const bad of [
      null,
      {},
      "results",
      [null],
      ["clean"],
      [[]],
      [{}],
      [{ flagged: 1 }],
      [{ flagged: false, categories: null }],
      [{ flagged: false, categories: [] }],
      [{ flagged: false, categories: "violence" }],
    ]) {
      expect(() => assertModerationResultsComplete(bad, 1)).toThrow(
        /incomplete|malformed|non-array/,
      );
    }
    for (const count of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        assertModerationResultsComplete([{ flagged: false }], count),
      ).toThrow(/positive count/);
    }
    expect(canSubmitWithModeration({ status: "clean" })).toEqual({
      allowed: true,
    });
    for (const status of ["pending", "flagged", "skipped-no-key"] as const) {
      expect(canSubmitWithModeration({ status }).allowed).toBe(false);
    }
    expect(() => canSubmitWithModeration({ status: "bogus" } as never)).toThrow(
      /Unknown moderation status/,
    );
  });
});
