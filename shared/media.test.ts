import { describe, expect, test } from "vitest";
import {
  aggregateModerationResults,
  assertModerationResultsComplete,
  canSubmitWithModeration,
  MEDIA_SNIFF_WINDOW_BYTES,
  sniffMimeType,
} from "./media";

function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** Spec-compliant PKWARE §4.3.7 ZIP local file header (name before extra field). */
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
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * Minimal spec-compliant ZIP placing `name` at `nameOffset` (when > 30, via a
 * preceding dummy entry so the second entry's name starts at `nameOffset`).
 */
function zipWithEntry(
  name: string,
  nameOffset = 30,
  extraLength = 0,
): Uint8Array {
  if (nameOffset === 30) {
    return zipLocalHeader(name, { extraLength });
  }
  const padHeaderStart = 0;
  const targetHeaderStart = nameOffset - 30;
  const padEntryBytes = targetHeaderStart - padHeaderStart;
  const padName = "p";
  const padDataLength = padEntryBytes - 30 - padName.length;
  if (padDataLength < 0) {
    throw new Error("nameOffset must be 30 or >= 61");
  }
  const padEntry = zipLocalHeader(padName, {
    data: new Uint8Array(padDataLength),
  });
  return concatBytes(padEntry, zipLocalHeader(name, { extraLength }));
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

    const truncatedAtEof = new Uint8Array([0x61, 0x62, 0x63, 0xe2]);
    expect(sniffMimeType(truncatedAtEof)).toBeNull();
  });

  test("trims only an incomplete UTF-8 sequence split at the 64 KiB sample boundary", () => {
    const prefix = new Uint8Array(MEDIA_SNIFF_WINDOW_BYTES - 1).fill(0x61);
    const euro = new TextEncoder().encode("€");
    const combined = new Uint8Array(prefix.length + euro.length);
    combined.set(prefix, 0);
    combined.set(euro, prefix.length);
    expect(sniffMimeType(combined)).toBe("text/plain");

    const split2 = new Uint8Array(MEDIA_SNIFF_WINDOW_BYTES + 1).fill(0x61);
    split2[MEDIA_SNIFF_WINDOW_BYTES - 1] = 0xc3;
    split2[MEDIA_SNIFF_WINDOW_BYTES] = 0xa9;
    expect(sniffMimeType(split2)).toBe("text/plain");

    const split4 = new Uint8Array(MEDIA_SNIFF_WINDOW_BYTES + 3).fill(0x61);
    split4.set([0xf0, 0x9f, 0x98], MEDIA_SNIFF_WINDOW_BYTES - 3);
    split4[MEDIA_SNIFF_WINDOW_BYTES] = 0x80;
    expect(sniffMimeType(split4)).toBe("text/plain");

    const invalidLead = new Uint8Array(MEDIA_SNIFF_WINDOW_BYTES + 1).fill(0x61);
    invalidLead[MEDIA_SNIFF_WINDOW_BYTES - 1] = 0xff;
    expect(sniffMimeType(invalidLead)).toBeNull();
  });

  test("classifies large valid UTF-8 text windows and rejects fake JSON", () => {
    const text = "a".repeat(5000) + "€".repeat(1000);
    expect(sniffMimeType(bytesOf(text))).toBe("text/plain");
    const json = `{"payload":"${"x".repeat(5000)}"}`;
    expect(sniffMimeType(bytesOf(json))).toBe("application/json");
    expect(sniffMimeType(bytesOf("{not json at all"))).toBe("text/plain");
    expect(sniffMimeType(bytesOf("[not json]"))).toBe("text/plain");
    expect(sniffMimeType(bytesOf("{ not json }"))).toBe("text/plain");
    expect(sniffMimeType(bytesOf("[]"))).toBe("application/json");
  });

  test("detects SVG case-insensitively through BOM, XML declaration, comments and whitespace", () => {
    expect(
      sniffMimeType(bytesOf("<SVG xmlns='http://www.w3.org/2000/svg'/>")),
    ).toBe("image/svg+xml");
    expect(
      sniffMimeType(
        bytesOf(
          '\uFEFF  <?xml version="1.0" encoding="UTF-8"?>\n<!-- leading comment -->\n  <svg viewBox="0 0 10 10"></svg>',
        ),
      ),
    ).toBe("image/svg+xml");
    expect(
      sniffMimeType(
        bytesOf(
          '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg></svg>',
        ),
      ),
    ).toBe("image/svg+xml");
    expect(sniffMimeType(bytesOf("hello <svg> not a root"))).toBe("text/plain");
  });

  test("detects padded whitespace SVG beyond the old 4 KiB sniff window", () => {
    const padded = `${" ".repeat(5000)}<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`;
    expect(sniffMimeType(bytesOf(padded))).toBe("image/svg+xml");
    const paddedUppercase = `${"\n".repeat(5000)}<SVG></SVG>`;
    expect(sniffMimeType(bytesOf(paddedUppercase))).toBe("image/svg+xml");
  });

  test("detects SVG through arbitrarily long comment/PI prologs", () => {
    const sixteen = `${"<!-- x -->\n".repeat(16)}<svg></svg>`;
    expect(sniffMimeType(bytesOf(sixteen))).toBe("image/svg+xml");
    const seventeen = `${"<!-- x -->\n".repeat(17)}<svg></svg>`;
    expect(sniffMimeType(bytesOf(seventeen))).toBe("image/svg+xml");
    const hundreds = `${"<?pi?><!-- c -->".repeat(200)}<SVG/>`;
    expect(sniffMimeType(bytesOf(hundreds))).toBe("image/svg+xml");
    expect(sniffMimeType(bytesOf("<!-- unterminated <svg>"))).toBe(
      "text/plain",
    );
    expect(sniffMimeType(bytesOf('<?xml version="1.0" <svg>'))).toBe(
      "text/plain",
    );
    // DOCTYPE internal subsets containing `>`, comments, PIs, and quotes.
    expect(
      sniffMimeType(bytesOf('<!DOCTYPE svg [<!ENTITY x "y">]><svg></svg>')),
    ).toBe("image/svg+xml");
    expect(
      sniffMimeType(bytesOf("<!DOCTYPE svg [<!-- > -->]><svg></svg>")),
    ).toBe("image/svg+xml");
    expect(
      sniffMimeType(bytesOf("<!DOCTYPE svg [<!-- ] -->]><svg></svg>")),
    ).toBe("image/svg+xml");
    expect(
      sniffMimeType(bytesOf('<!DOCTYPE svg [<!ENTITY x "]">]><svg></svg>')),
    ).toBe("image/svg+xml");
    expect(
      sniffMimeType(bytesOf("<!DOCTYPE svg [<?pi > ?>]><svg></svg>")),
    ).toBe("image/svg+xml");
    expect(
      sniffMimeType(
        bytesOf('<!DOCTYPE svg PUBLIC "-//W3C//DTD>SVG//EN" "x"><svg></svg>'),
      ),
    ).toBe("image/svg+xml");
    // Unclosed DOCTYPE fails closed safely as text/plain.
    expect(
      sniffMimeType(bytesOf('<!DOCTYPE svg [<!ENTITY x "y"><svg></svg>')),
    ).toBe("text/plain");
    expect(
      sniffMimeType(bytesOf('<!DOCTYPE svg PUBLIC "unclosed <svg></svg>')),
    ).toBe("text/plain");
  });

  test("detects OOXML markers in ZIP local headers within the 64 KiB window", () => {
    expect(sniffMimeType(zipWithEntry("word/document.xml", 5000))).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(sniffMimeType(zipWithEntry("xl/workbook.xml", 5000))).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    expect(sniffMimeType(zipWithEntry("ppt/presentation.xml", 5000))).toBe(
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    );
    expect(sniffMimeType(zipWithEntry("mimetype", 5000))).toBe(
      "application/zip",
    );
    // Raw marker substrings outside a local-file header must not spoof OOXML.
    expect(sniffMimeType(bytesOf("PK\x03\x04xxxxword/document.xml"))).toBe(
      "application/zip",
    );
    const spoofed = new Uint8Array(4 + 50);
    spoofed.set([0x50, 0x4b, 0x03, 0x04], 0);
    const longerName = bytesOf("evil_word/document.xml");
    spoofed[26] = longerName.length;
    spoofed.set(longerName, 30);
    expect(sniffMimeType(spoofed)).toBe("application/zip");
    // Exact 64 KiB boundary: marker fully inside is detected; one byte past is not.
    const docx = "word/document.xml";
    const inside = MEDIA_SNIFF_WINDOW_BYTES - docx.length;
    expect(sniffMimeType(zipWithEntry(docx, inside))).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(sniffMimeType(zipWithEntry(docx, inside + 1))).toBe(
      "application/zip",
    );
    // Non-zero extraLength: spec-compliant headers detect DOCX/3MF, while
    // spec-violating spoof headers (extra bytes before name) do NOT.
    expect(sniffMimeType(zipWithEntry("word/document.xml", 30, 4))).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(sniffMimeType(zipWithEntry("3D/3dmodel.model", 30, 2))).toBe(
      "application/vnd.ms-3mfdocument",
    );
    expect(
      sniffMimeType(spoofedZipExtraBeforeName("word/document.xml", 4)),
    ).toBe("application/zip");
    expect(
      sniffMimeType(spoofedZipExtraBeforeName("3D/3dmodel.model", 2)),
    ).toBe("application/zip");
    // Streamed first entry (data descriptor flag 0x08, compressedSize === 0)
    // followed by a real OOXML / 3MF entry is still detected.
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
    ).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(
      sniffMimeType(
        concatBytes(
          streamedFirst,
          zipLocalHeader("3D/3dmodel.model", { extraLength: 2 }),
        ),
      ),
    ).toBe("application/vnd.ms-3mfdocument");
    // Streamed entry with no subsequent header terminates cleanly.
    expect(sniffMimeType(streamedFirst)).toBe("application/zip");
    // Non-streamed entry with fake PK\x03\x04 inside compressed data must NOT spoof OOXML.
    const fakeInner = zipLocalHeader("word/document.xml");
    const nonStreamedWithFake = zipLocalHeader("payload.bin", {
      data: fakeInner,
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
    expect(sniffMimeType(ftyp("avif"))).toBe("image/avif");
    expect(sniffMimeType(ftyp("avis"))).toBe("image/avif");
    expect(sniffMimeType(ftyp("qt  "))).toBe("video/quicktime");
    expect(sniffMimeType(ftyp("isom"))).toBe("video/mp4");
    expect(sniffMimeType(ftyp("mp42"))).toBe("video/mp4");
    expect(sniffMimeType(ftyp("heic"))).toBe("image/heic");
    expect(sniffMimeType(ftyp("mif1"))).toBe("image/heif");
    expect(sniffMimeType(ftyp("qt x"))).toBeNull();
    expect(sniffMimeType(ftyp("xxxx"))).toBeNull();
  });

  test("detects the 3MF zip marker and STEP text headers", () => {
    const zip3mf = zipWithEntry("3D/3dmodel.model");
    expect(sniffMimeType(zip3mf)).toBe("application/vnd.ms-3mfdocument");
    expect(sniffMimeType(bytesOf("ISO-10303-21;\nHEADER;\nENDSEC;\n"))).toBe(
      "application/step",
    );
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
    expect(() => assertModerationResultsComplete([], 1)).toThrow(/incomplete/);
    expect(() =>
      assertModerationResultsComplete([{ flagged: false }], 2),
    ).toThrow(/incomplete/);
    expect(() =>
      assertModerationResultsComplete(
        [{ flagged: false }, { flagged: false }],
        1,
      ),
    ).toThrow(/incomplete/);
    expect(() => assertModerationResultsComplete(null, 1)).toThrow(
      /incomplete|non-array/,
    );
    expect(() => assertModerationResultsComplete({ results: [] }, 1)).toThrow(
      /incomplete|non-array/,
    );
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
    expect(canSubmitWithModeration({ status: "clean" })).toEqual({
      allowed: true,
    });
    expect(canSubmitWithModeration({ status: "pending" })).toEqual({
      allowed: false,
      reason: "moderation-pending",
    });
    expect(canSubmitWithModeration({ status: "flagged" })).toEqual({
      allowed: false,
      reason: "moderation-flagged",
    });
    expect(canSubmitWithModeration({ status: "skipped-no-key" })).toEqual({
      allowed: false,
      reason: "moderation-skipped",
    });
  });

  test("fail-closed for unknown status values (regression)", () => {
    expect(() => canSubmitWithModeration({ status: "bogus" } as never)).toThrow(
      /Unknown moderation status/,
    );
    expect(() =>
      canSubmitWithModeration({ status: undefined } as never),
    ).toThrow(/Unknown moderation status/);
  });
});
