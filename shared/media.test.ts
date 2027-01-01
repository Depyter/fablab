import { describe, expect, test } from "vitest";
import {
  aggregateModerationResults,
  assertModerationResultsComplete,
  canSubmitWithModeration,
  MEDIA_SNIFF_WINDOW_BYTES,
  sniffMimeType,
} from "./media";

const enc = new TextEncoder();
const bytesOf = (text: string): Uint8Array => enc.encode(text);
const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PPTX =
  "application/vnd.openxmlformats-officedocument.presentationml.presentation";
/** Spec-compliant PKWARE §4.3.7 ZIP local file header (name before extra). */
function zipLocalHeader(
  name: string,
  options?: { extraLength?: number; flags?: number; data?: Uint8Array },
): Uint8Array {
  const nameBytes = bytesOf(name);
  const extraLength = options?.extraLength ?? 0;
  const flags = options?.flags ?? 0;
  const data = options?.data ?? new Uint8Array(0);
  if (extraLength < 0 || extraLength > 0xffff) {
    throw new Error("invalid extra length");
  }
  const compressedSize = (flags & 0x08) !== 0 ? 0 : data.length;
  const out = new Uint8Array(30 + nameBytes.length + extraLength + data.length);
  out.set([0x50, 0x4b, 0x03, 0x04], 0);
  out[6] = flags & 0xff;
  out[7] = (flags >> 8) & 0xff;
  out[18] = compressedSize & 0xff;
  out[19] = (compressedSize >> 8) & 0xff;
  out[20] = (compressedSize >> 16) & 0xff;
  out[21] = (compressedSize >> 24) & 0xff;
  out[26] = nameBytes.length & 0xff;
  out[27] = (nameBytes.length >> 8) & 0xff;
  out[28] = extraLength & 0xff;
  out[29] = (extraLength >> 8) & 0xff;
  out.set(nameBytes, 30);
  out.set(data, 30 + nameBytes.length + extraLength);
  return out;
}
function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
/** Minimal spec-compliant ZIP placing `name` at `nameOffset`. */
function zipWithEntry(
  name: string,
  nameOffset = 30,
  extraLength = 0,
): Uint8Array {
  if (nameOffset === 30) return zipLocalHeader(name, { extraLength });
  const padName = "p";
  const padDataLength = nameOffset - 30 - 30 - padName.length;
  if (padDataLength < 0) throw new Error("nameOffset must be 30 or >= 61");
  return concatBytes(
    zipLocalHeader(padName, { data: new Uint8Array(padDataLength) }),
    zipLocalHeader(name, { extraLength }),
  );
}
/** Intentionally spec-violating spoof header placing extra bytes before name. */
function spoofedZipExtraBeforeName(
  name: string,
  extraLength: number,
): Uint8Array {
  const nameBytes = bytesOf(name);
  const out = new Uint8Array(30 + extraLength + nameBytes.length);
  out.set([0x50, 0x4b, 0x03, 0x04], 0);
  out[26] = nameBytes.length & 0xff;
  out[27] = (nameBytes.length >> 8) & 0xff;
  out[28] = extraLength & 0xff;
  out[29] = (extraLength >> 8) & 0xff;
  out.set(nameBytes, 30 + extraLength);
  return out;
}
describe("shared/media sniffMimeType", () => {
  test("rejects binary bytes appended after 5000 bytes of text (no prefix retry)", () => {
    const bytes = new Uint8Array(5001).fill(0x61);
    bytes[5000] = 0xff;
    expect(sniffMimeType(bytes)).toBeNull();
  });
  test("validates the bounded window once and rejects invalid UTF-8 inside it", () => {
    const invalid = new Uint8Array(200);
    invalid.fill(0x61);
    invalid[100] = 0xff;
    expect(sniffMimeType(invalid)).toBeNull();
    expect(sniffMimeType(new Uint8Array([0x61, 0x62, 0x63, 0xe2]))).toBeNull();
  });
  test("trims only an incomplete UTF-8 sequence split at the 64 KiB sample boundary", () => {
    const W = MEDIA_SNIFF_WINDOW_BYTES;
    const prefix = new Uint8Array(W - 1).fill(0x61);
    const euro = enc.encode("€");
    const combined = new Uint8Array(prefix.length + euro.length);
    combined.set(prefix, 0);
    combined.set(euro, prefix.length);
    expect(sniffMimeType(combined)).toBe("text/plain");
    const split2 = new Uint8Array(W + 1).fill(0x61);
    split2[W - 1] = 0xc3;
    split2[W] = 0xa9;
    expect(sniffMimeType(split2)).toBe("text/plain");
    const split4 = new Uint8Array(W + 3).fill(0x61);
    split4.set([0xf0, 0x9f, 0x98], W - 3);
    split4[W] = 0x80;
    expect(sniffMimeType(split4)).toBe("text/plain");
    const invalidLead = new Uint8Array(W + 1).fill(0x61);
    invalidLead[W - 1] = 0xff;
    expect(sniffMimeType(invalidLead)).toBeNull();
  });
  test("classifies large valid UTF-8 text windows and rejects fake JSON", () => {
    expect(sniffMimeType(bytesOf("a".repeat(5000) + "€".repeat(1000)))).toBe(
      "text/plain",
    );
    const json = `{"payload":"${"x".repeat(5000)}"}`;
    expect(sniffMimeType(bytesOf(json))).toBe("application/json");
    for (const fake of ["{not json at all", "[not json]", "{ not json }"]) {
      expect(sniffMimeType(bytesOf(fake))).toBe("text/plain");
    }
    expect(sniffMimeType(bytesOf("[]"))).toBe("application/json");
  });
  test("detects SVG case-insensitively through BOM, XML declaration, comments and whitespace", () => {
    for (const svg of [
      "<SVG xmlns='http://www.w3.org/2000/svg'/>",
      '\uFEFF  <?xml version="1.0" encoding="UTF-8"?>\n<!-- leading comment -->\n  <svg viewBox="0 0 10 10"></svg>',
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg></svg>',
    ]) {
      expect(sniffMimeType(bytesOf(svg))).toBe("image/svg+xml");
    }
    expect(sniffMimeType(bytesOf("hello <svg> not a root"))).toBe("text/plain");
  });
  test("detects padded whitespace SVG beyond the old 4 KiB sniff window", () => {
    expect(
      sniffMimeType(
        bytesOf(
          `${" ".repeat(5000)}<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`,
        ),
      ),
    ).toBe("image/svg+xml");
    expect(sniffMimeType(bytesOf(`${"\n".repeat(5000)}<SVG></SVG>`))).toBe(
      "image/svg+xml",
    );
  });
  test("detects SVG through arbitrarily long comment/PI prologs", () => {
    for (const prefix of [
      "<!-- x -->\n".repeat(16),
      "<!-- x -->\n".repeat(17),
      "<?pi?><!-- c -->".repeat(200),
    ]) {
      expect(sniffMimeType(bytesOf(`${prefix}<svg></svg>`))).toBe(
        "image/svg+xml",
      );
    }
    expect(sniffMimeType(bytesOf("<!-- unterminated <svg>"))).toBe(
      "text/plain",
    );
    expect(sniffMimeType(bytesOf('<?xml version="1.0" <svg>'))).toBe(
      "text/plain",
    );
    for (const doctype of [
      '<!DOCTYPE svg [<!ENTITY x "y">]><svg></svg>',
      "<!DOCTYPE svg [<!-- > -->]><svg></svg>",
      "<!DOCTYPE svg [<!-- ] -->]><svg></svg>",
      '<!DOCTYPE svg [<!ENTITY x "]">]><svg></svg>',
      "<!DOCTYPE svg [<?pi > ?>]><svg></svg>",
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD>SVG//EN" "x"><svg></svg>',
    ]) {
      expect(sniffMimeType(bytesOf(doctype))).toBe("image/svg+xml");
    }
    for (const unclosed of [
      '<!DOCTYPE svg [<!ENTITY x "y"><svg></svg>',
      '<!DOCTYPE svg PUBLIC "unclosed <svg></svg>',
    ]) {
      expect(sniffMimeType(bytesOf(unclosed))).toBe("text/plain");
    }
  });
  test("detects OOXML markers in ZIP local headers within the 64 KiB window", () => {
    for (const [entry, expected] of [
      ["word/document.xml", DOCX],
      ["xl/workbook.xml", XLSX],
      ["ppt/presentation.xml", PPTX],
      ["mimetype", "application/zip"],
    ] as const) {
      expect(sniffMimeType(zipWithEntry(entry, 5000))).toBe(expected);
    }
    expect(sniffMimeType(bytesOf("PK\x03\x04xxxxword/document.xml"))).toBe(
      "application/zip",
    );
    const spoofed = new Uint8Array(4 + 50);
    spoofed.set([0x50, 0x4b, 0x03, 0x04], 0);
    const longerName = bytesOf("evil_word/document.xml");
    spoofed[26] = longerName.length;
    spoofed.set(longerName, 30);
    expect(sniffMimeType(spoofed)).toBe("application/zip");
    const docx = "word/document.xml";
    const inside = MEDIA_SNIFF_WINDOW_BYTES - docx.length;
    expect(sniffMimeType(zipWithEntry(docx, inside))).toBe(DOCX);
    expect(sniffMimeType(zipWithEntry(docx, inside + 1))).toBe(
      "application/zip",
    );
    expect(sniffMimeType(zipWithEntry("word/document.xml", 30, 4))).toBe(DOCX);
    expect(sniffMimeType(zipWithEntry("3D/3dmodel.model", 30, 2))).toBe(
      "application/vnd.ms-3mfdocument",
    );
    expect(
      sniffMimeType(spoofedZipExtraBeforeName("word/document.xml", 4)),
    ).toBe("application/zip");
    expect(
      sniffMimeType(spoofedZipExtraBeforeName("3D/3dmodel.model", 2)),
    ).toBe("application/zip");
    const streamedFirst = zipLocalHeader("[Content_Types].xml", {
      flags: 0x08,
      extraLength: 4,
      data: bytesOf(
        "compressed-bytes\x50\x4b\x07\x08\x00\x00\x00\x00\x10\x00\x00\x00\x10\x00\x00\x00",
      ),
    });
    expect(
      sniffMimeType(
        concatBytes(
          streamedFirst,
          zipLocalHeader("word/document.xml", { extraLength: 4 }),
        ),
      ),
    ).toBe(DOCX);
    expect(
      sniffMimeType(
        concatBytes(
          streamedFirst,
          zipLocalHeader("3D/3dmodel.model", { extraLength: 2 }),
        ),
      ),
    ).toBe("application/vnd.ms-3mfdocument");
    expect(sniffMimeType(streamedFirst)).toBe("application/zip");
    const nonStreamedWithFake = zipLocalHeader("payload.bin", {
      data: zipLocalHeader("word/document.xml"),
    });
    expect(sniffMimeType(nonStreamedWithFake)).toBe("application/zip");
  });
  test("discriminates ISO-BMFF brands (avif/heif/heic/qt/mp4) and rejects unknown brands", () => {
    const ftyp = (brand: string) =>
      new Uint8Array([
        0,
        0,
        0,
        0x18,
        0x66,
        0x74,
        0x79,
        0x70,
        ...brand.split("").map((ch) => ch.charCodeAt(0)),
        0,
        0,
        0,
        0,
      ]);
    for (const [brand, expected] of [
      ["avif", "image/avif"],
      ["avis", "image/avif"],
      ["qt  ", "video/quicktime"],
      ["isom", "video/mp4"],
      ["mp42", "video/mp4"],
      ["heic", "image/heic"],
      ["mif1", "image/heif"],
      ["qt x", null],
      ["xxxx", null],
    ] as const) {
      expect(sniffMimeType(ftyp(brand))).toBe(expected);
    }
  });
  test("detects the 3MF zip marker and STEP text headers", () => {
    expect(sniffMimeType(zipWithEntry("3D/3dmodel.model"))).toBe(
      "application/vnd.ms-3mfdocument",
    );
    expect(sniffMimeType(bytesOf("ISO-10303-21;\nHEADER;\nENDSEC;\n"))).toBe(
      "application/step",
    );
    for (const suffix of ["\u00a0", "\u2028", "\ufeff"]) {
      expect(sniffMimeType(bytesOf(`ISO-10303-21${suffix}`))).toBe(
        "text/plain",
      );
    }
  });
  test("keeps existing binary magic-byte detection", () => {
    expect(
      sniffMimeType(
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]),
      ),
    ).toBe("image/png");
    expect(sniffMimeType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe(
      "image/jpeg",
    );
    expect(sniffMimeType(bytesOf("%PDF-1.7"))).toBe("application/pdf");
    expect(sniffMimeType(bytesOf("GIF89a"))).toBe("image/gif");
    expect(sniffMimeType(new Uint8Array([0, 1, 2, 255]))).toBeNull();
  });
});
describe("shared/media assertModerationResultsComplete", () => {
  test("accepts complete well-formed results and narrows the type", () => {
    const results: unknown = [
      { flagged: false, categories: { violence: false } },
      { flagged: true },
    ];
    assertModerationResultsComplete(results, 2);
    expect(results.map((entry) => entry.flagged)).toEqual([false, true]);
    expect(
      aggregateModerationResults([{ flagged: true, categories: ["hate"] }]),
    ).toEqual({ flagged: true, categories: ["hate"] });
  });
  test("rejects empty, short, long and non-array provider responses", () => {
    for (const [results, expectedCount, pattern] of [
      [[], 1, /incomplete/],
      [[{ flagged: false }], 2, /incomplete/],
      [[{ flagged: false }, { flagged: false }], 1, /incomplete/],
      [null, 1, /incomplete|non-array/],
      [{ results: [] }, 1, /incomplete|non-array/],
    ] as const) {
      expect(() =>
        assertModerationResultsComplete(results, expectedCount),
      ).toThrow(pattern);
    }
  });
  test("rejects malformed entries and invalid expected counts", () => {
    for (const bad of [
      [null],
      ["clean"],
      [[]],
      [{}],
      [{ flagged: "false" }],
      [{ flagged: 0 }],
      [{ flagged: false, categories: null }],
      [{ flagged: false, categories: [] }],
      [{ flagged: false, categories: "violence" }],
      [{ flagged: false, categories: { violence: "yes" } }],
      [{ flagged: false, categories: { violence: 1 } }],
      [{ flagged: false, categories: { violence: undefined } }],
      [{ flagged: false, categories: { violence: true } }],
      [{ flagged: false, categories: { violence: true, hate: false } }],
    ]) {
      expect(() => assertModerationResultsComplete(bad, 1)).toThrow(
        /malformed/,
      );
    }
    expect(() =>
      assertModerationResultsComplete(
        [{ flagged: true, categories: { violence: true, hate: false } }],
        1,
      ),
    ).not.toThrow();
    for (const badCount of [0, -1, 1.5, Number.NaN]) {
      expect(() =>
        assertModerationResultsComplete([{ flagged: false }], badCount),
      ).toThrow(/positive count/);
    }
  });
});
describe("shared/media canSubmitWithModeration", () => {
  test("allows only clean and fails closed on every other known status", () => {
    for (const [status, expected] of [
      ["clean", { allowed: true }],
      ["pending", { allowed: false, reason: "moderation-pending" }],
      ["flagged", { allowed: false, reason: "moderation-flagged" }],
      ["skipped-no-key", { allowed: false, reason: "moderation-skipped" }],
    ] as const) {
      expect(canSubmitWithModeration({ status })).toEqual(expected);
    }
  });
  test("fail-closed for unknown status values (regression)", () => {
    for (const status of ["bogus", undefined]) {
      expect(() => canSubmitWithModeration({ status } as never)).toThrow(
        /Unknown moderation status/,
      );
    }
  });
});
