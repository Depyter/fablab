import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type CsvCell, toCsv } from "./csv";

/** Minimal RFC 4180 parser used only to verify round-trips in tests. */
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
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (ch === '"' && field === "") {
      quoted = true;
      i++;
      continue;
    }
    if (ch === ",") {
      record.push(field);
      field = "";
      i++;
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
    field += ch;
    i++;
  }
  if (field !== "" || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  return records;
}

describe("csv kernel", () => {
  it("emits deterministic header order, CRLF endings, and typed values", () => {
    const csv = toCsv(
      [
        { b: 2, a: "x", c: true, d: null, e: undefined },
        { a: "y", b: 0, c: false, d: "z" },
      ],
      ["a", "b", "c", "d", "e"],
    );
    expect(csv).toBe("a,b,c,d,e\r\nx,2,true,,\r\ny,0,false,z,\r\n");
    expect(csv.endsWith("\r\n")).toBe(true);
  });

  it("escapes commas, quotes, CR and LF per RFC 4180", () => {
    const csv = toCsv(
      [
        {
          plain: "hello",
          comma: "a,b",
          quote: 'he said "hi"',
          newline: "line1\nline2",
          crlf: "a\r\nb",
        },
      ],
      ["plain", "comma", "quote", "newline", "crlf"],
    );
    expect(csv).toBe(
      'plain,comma,quote,newline,crlf\r\nhello,"a,b","he said ""hi""","line1\nline2","a\r\nb"\r\n',
    );
  });

  it("mitigates formula prefixes = + - @ TAB and CR with a leading quote", () => {
    const csv = toCsv(
      [
        {
          eq: "=1+1",
          plus: "+cmd",
          minus: "-2+3",
          at: "@SUM(A1)",
          tab: "\tcell",
          cr: "\rcell",
          negativeNumber: -5,
          negativeDecimal: -12.34,
          safe: "plain",
        },
      ],
      [
        "eq",
        "plus",
        "minus",
        "at",
        "tab",
        "cr",
        "negativeNumber",
        "negativeDecimal",
        "safe",
      ],
    );
    expect(csv).toBe(
      "eq,plus,minus,at,tab,cr,negativeNumber,negativeDecimal,safe\r\n" +
        "'=1+1,'+cmd,'-2+3,'@SUM(A1),'\tcell,\"'\rcell\",-5,-12.34,plain\r\n",
    );
    const parsed = parseCsv(csv);
    expect(parsed[1]).toEqual([
      "'=1+1",
      "'+cmd",
      "'-2+3",
      "'@SUM(A1)",
      "'\tcell",
      "'\rcell",
      "-5",
      "-12.34",
      "plain",
    ]);
  });

  it("keeps plain negative numeric literals while neutralizing numeric-prefixed formulas", () => {
    const csv = toCsv(
      [
        {
          number: -5,
          stringNumber: "-12.34",
          negSciLarge: -1e21,
          negSciSmall: -1e-7,
          negSciString: "-1e5",
          negSciBad: "-1e+cmd",
          minusCommand: "-1+cmd",
          minusAt: "-@A1",
          eqSci: "=1e5",
          plusSci: "+1e5",
          spacedCommand: " -cmd",
          spacedFormula: " =1",
        },
      ],
      [
        "number",
        "stringNumber",
        "negSciLarge",
        "negSciSmall",
        "negSciString",
        "negSciBad",
        "minusCommand",
        "minusAt",
        "eqSci",
        "plusSci",
        "spacedCommand",
        "spacedFormula",
      ],
    );
    expect(csv).toBe(
      "number,stringNumber,negSciLarge,negSciSmall,negSciString,negSciBad,minusCommand,minusAt,eqSci,plusSci,spacedCommand,spacedFormula\r\n" +
        "-5,-12.34,-1e+21,-1e-7,-1e5,'-1e+cmd,'-1+cmd,'-@A1,'=1e5,'+1e5,' -cmd,' =1\r\n",
    );
  });

  it("applies formula mitigation to headers and handles prototype-named keys safely", () => {
    expect(toCsv([], ["=evil"])).toBe("'=evil\r\n");
    expect(toCsv([], [" =evil", "\t=evil"])).toBe("' =evil,'\t=evil\r\n");
    expect(toCsv([], ["a,b", 'q"q', "line\nbreak"])).toBe(
      '"a,b","q""q","line\nbreak"\r\n',
    );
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

  it("mitigates formulas after leading whitespace/control and unicode", () => {
    const csv = toCsv(
      [
        {
          space: " =1+1",
          lf: "\n=cmd",
          nbsp: "\u00a0=cmd",
          zwsp: "\u200b=cmd",
          safe: "  plain",
          emoji: "😀=1",
        },
      ],
      ["space", "lf", "nbsp", "zwsp", "safe", "emoji"],
    );
    const parsed = parseCsv(csv);
    expect(parsed[1]).toEqual([
      "' =1+1",
      "'\n=cmd",
      "'\u00a0=cmd",
      "'\u200b=cmd",
      "  plain",
      "😀=1",
    ]);
  });

  it("quotes formula-mitigated fields that also contain commas/quotes", () => {
    const csv = toCsv([{ name: '=HYPERLINK("http://x","click")' }], ["name"]);
    expect(csv).toBe('name\r\n"\'=HYPERLINK(""http://x"",""click"")"\r\n');
  });

  it("handles header-only rows and missing keys (including prototype keys)", () => {
    expect(toCsv([], ["a", "b"])).toBe("a,b\r\n");
    expect(toCsv([{ a: 1 }], ["a", "b"])).toBe("a,b\r\n1,\r\n");
    expect(
      toCsv([{ a: "x" }], ["a", "toString", "__proto__", "constructor"]),
    ).toBe("a,toString,__proto__,constructor\r\nx,,,\r\n");
  });

  it("rejects invalid columns, rows and values", () => {
    expect(() => toCsv([], [])).toThrow(/columns/);
    expect(() => toCsv([], ["a", "a"])).toThrow(/Duplicate column/);
    expect(() => toCsv([], [""])).toThrow(/column names/);
    expect(() => toCsv([{ a: Number.NaN }], ["a"])).toThrow(/finite/);
    expect(() => toCsv([{ a: Infinity }], ["a"])).toThrow(/finite/);
    expect(() => toCsv([{ a: {} as unknown as CsvCell }], ["a"])).toThrow(
      /unsupported value type/,
    );
    expect(() =>
      toCsv([null as unknown as Record<string, CsvCell>], ["a"]),
    ).toThrow(/must be an object/);
  });

  it("property: parser round-trip preserves mitigated cell strings", async () => {
    const expectsFormulaPrefix = (text: string): boolean => {
      if (text.length === 0) return false;
      if (/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text)) return false;
      for (const char of text) {
        if (char === "\t" || char === "\r" || char === "\n") return true;
        if (/^[\s\p{Cc}\p{Cf}]$/u.test(char)) continue;
        return char === "=" || char === "+" || char === "-" || char === "@";
      }
      return false;
    };
    const cell = fc.oneof(
      fc.string({ maxLength: 40 }),
      fc.integer({ min: -1000, max: 1000 }),
      fc.boolean(),
      fc.constant(null),
      fc.constant(undefined),
    );
    await fc.assert(
      fc.property(
        fc.array(fc.record({ a: cell, b: cell, c: cell }), { maxLength: 8 }),
        (rows) => {
          const columns = ["a", "b", "c"];
          const csv = toCsv(rows, columns);
          if (!csv.endsWith("\r\n")) return false;
          const parsed = parseCsv(csv);
          if (parsed.length !== rows.length + 1) return false;
          if (parsed[0]?.join(",") !== "a,b,c") return false;
          for (let r = 0; r < rows.length; r++) {
            const row = rows[r];
            if (!row) return false;
            for (let c = 0; c < columns.length; c++) {
              const key = columns[c] as "a" | "b" | "c";
              const raw = row[key];
              let expected: string;
              if (raw === null || raw === undefined) expected = "";
              else if (typeof raw === "boolean") expected = String(raw);
              else expected = String(raw);
              if (expectsFormulaPrefix(expected)) {
                expected = `'${expected}`;
              }
              if (parsed[r + 1]?.[c] !== expected) return false;
            }
          }
          return true;
        },
      ),
      { numRuns: 200, seed: 20261221 },
    );
  });
});
