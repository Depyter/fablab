import { describe, expect, test } from "vitest";
import {
  aggregateModerationResults,
  assertModerationResultsComplete,
  canSubmitWithModeration,
  MEDIA_SNIFF_WINDOW_BYTES,
  sniffMimeType,
} from "./media";

function encode(text: string): Uint8Array {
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

function bytesOfLength(length: number, fill = 0x61): Uint8Array {
  return new Uint8Array(length).fill(fill);
}

function zipWithMarker(marker: string, offset = 4): Uint8Array {
  const markerBytes = encode(marker);
  const body = bytesOfLength(offset + markerBytes.length, 0x20);
  body.set([0x50, 0x4b, 0x03, 0x04], 0);
  body.set(markerBytes, offset);
  return body;
}

function paddedWindowWithTail(
  prefixLength: number,
  inWindowTail: number[],
  beyondWindowTail: number[],
): Uint8Array {
  const out = bytesOfLength(
    prefixLength + inWindowTail.length + beyondWindowTail.length,
  );
  out.set(inWindowTail, prefixLength);
  out.set(beyondWindowTail, prefixLength + inWindowTail.length);
  return out;
}

describe("shared media magic-byte sniff matrix", () => {
  test("keeps the bounded sniff window at 64 KiB", () => {
    expect(MEDIA_SNIFF_WINDOW_BYTES).toBe(64 * 1024);
  });

  test("matches exact magic signatures and rejects truncated or mismatched prefixes", () => {
    const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    expect(sniffMimeType(new Uint8Array(png))).toBe("image/png");
    expect(sniffMimeType(new Uint8Array([...png, 0x00]))).toBe("image/png");
    expect(sniffMimeType(new Uint8Array(png.slice(0, 7)))).toBeNull();
    expect(
      sniffMimeType(new Uint8Array([...png.slice(0, 7), 0x0b])),
    ).toBeNull();

    expect(sniffMimeType(new Uint8Array([0xff, 0xd8, 0xff]))).toBe(
      "image/jpeg",
    );
    expect(sniffMimeType(new Uint8Array([0xff, 0xd8]))).toBeNull();

    expect(sniffMimeType(encode("GIF87a"))).toBe("image/gif");
    expect(sniffMimeType(encode("GIF89a"))).toBe("image/gif");
    expect(sniffMimeType(encode("GIF88a"))).toBe("text/plain");
    expect(sniffMimeType(encode("GIF89"))).toBe("text/plain");

    expect(
      sniffMimeType(
        concatBytes(encode("RIFF"), new Uint8Array(4), encode("WEBP")),
      ),
    ).toBe("image/webp");
    expect(
      sniffMimeType(
        concatBytes(encode("RIFF"), encode("1234"), encode("WEBQ")),
      ),
    ).toBe("text/plain");
    expect(sniffMimeType(encode("RIFFxxxxWEB"))).toBe("text/plain");

    expect(sniffMimeType(encode("%PDF-1.4"))).toBe("application/pdf");
    expect(sniffMimeType(encode("%PDF"))).toBe("text/plain");

    expect(sniffMimeType(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))).toBe(
      "application/zip",
    );
    expect(sniffMimeType(new Uint8Array([0x50, 0x4b, 0x03]))).toBeNull();
  });

  test("discriminates ISO-BMFF brands, 3MF zip entries and STEP headers", () => {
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
        ...encode(brand),
        0,
        0,
        0,
        0,
      ]);
    expect(sniffMimeType(ftyp("avif"))).toBe("image/avif");
    expect(sniffMimeType(ftyp("avis"))).toBe("image/avif");
    expect(sniffMimeType(ftyp("qt  "))).toBe("video/quicktime");
    expect(sniffMimeType(ftyp("qt x"))).toBe("video/mp4");
    expect(sniffMimeType(ftyp("heic"))).toBe("video/mp4");
    expect(sniffMimeType(ftyp("avif").slice(0, 11))).toBeNull();

    expect(sniffMimeType(zipWithMarker("3D/3dmodel.model", 5120))).toBe(
      "application/vnd.ms-3mfdocument",
    );
    expect(sniffMimeType(encode("ISO-10303-21;"))).toBe("application/step");
    expect(sniffMimeType(encode("\uFEFF ISO-10303-21;\nHEADER;"))).toBe(
      "application/step",
    );
    expect(sniffMimeType(encode("ISO-10303-210;"))).toBe("text/plain");
  });

  test("detects MP4 and MP3 signatures including edge lengths", () => {
    const mp4 = new Uint8Array([
      0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
    ]);
    expect(sniffMimeType(mp4)).toBe("video/mp4");
    expect(sniffMimeType(mp4.slice(0, 11))).toBeNull();
    expect(
      sniffMimeType(
        new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x71, 0, 0, 0, 0]),
      ),
    ).toBeNull();

    expect(sniffMimeType(new Uint8Array([0x49, 0x44, 0x33, 0x04]))).toBe(
      "audio/mpeg",
    );
    expect(sniffMimeType(encode("ID3"))).toBe("text/plain");

    for (const second of [0xfb, 0xf3, 0xf2]) {
      expect(sniffMimeType(new Uint8Array([0xff, second]))).toBe("audio/mpeg");
    }
    expect(sniffMimeType(new Uint8Array([0xff, 0xfa]))).toBeNull();
    expect(sniffMimeType(new Uint8Array([0xff]))).toBeNull();
    expect(sniffMimeType(new Uint8Array([0x00, 0x00, 0x00, 0x00]))).toBeNull();
  });

  test("detects OOXML markers at the 64 KiB boundary and keeps zip precedence", () => {
    expect(
      sniffMimeType(
        zipWithMarker(
          "word/document.xml",
          MEDIA_SNIFF_WINDOW_BYTES - "word/document.xml".length,
        ),
      ),
    ).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(
      sniffMimeType(
        zipWithMarker(
          "word/document.xml",
          MEDIA_SNIFF_WINDOW_BYTES - "word/document.xml".length + 1,
        ),
      ),
    ).toBe("application/zip");
    expect(sniffMimeType(zipWithMarker("xl/workbook.xml", 5120))).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    expect(sniffMimeType(zipWithMarker("ppt/presentation.xml", 5120))).toBe(
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    );
    const bothMarkers = concatBytes(
      zipWithMarker("xl/workbook.xml", 4),
      encode("word/document.xml"),
    );
    expect(sniffMimeType(bothMarkers)).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
  });

  test("classifies JSON/text with BOM, whitespace, control bytes and invalid UTF-8", () => {
    expect(sniffMimeType(new Uint8Array())).toBeNull();
    expect(sniffMimeType(encode("\t\r\n  hello"))).toBe("text/plain");
    expect(sniffMimeType(encode("a\u0000b"))).toBeNull();
    expect(sniffMimeType(encode("a\u0001b"))).toBeNull();
    expect(sniffMimeType(encode("  [1, 2, 3]"))).toBe("application/json");
    expect(sniffMimeType(encode('\uFEFF  {"a":1}'))).toBe("application/json");
    expect(sniffMimeType(encode(' \uFEFF{"a":1}'))).toBe("application/json");
    expect(sniffMimeType(encode('x \uFEFF{"a":1}'))).toBe("text/plain");
    expect(sniffMimeType(encode("\uFEFFplain"))).toBe("text/plain");
    expect(sniffMimeType(encode('prefix {"a":1}'))).toBe("text/plain");

    expect(sniffMimeType(new Uint8Array([0x61, 0xff, 0x62]))).toBeNull();
    expect(sniffMimeType(new Uint8Array([0x80]))).toBeNull();
    expect(sniffMimeType(new Uint8Array([0xc0, 0x80]))).toBeNull();
    expect(sniffMimeType(new Uint8Array([0x61, 0xe2, 0x82]))).toBeNull();
    expect(sniffMimeType(new Uint8Array([0xf4, 0x90, 0x80, 0x80]))).toBeNull();
    expect(sniffMimeType(new Uint8Array([0xed, 0xa0, 0x80]))).toBeNull();
  });

  test("validates the bounded window once and trims only split multi-byte code points", () => {
    const exactWindow = bytesOfLength(MEDIA_SNIFF_WINDOW_BYTES);
    expect(sniffMimeType(exactWindow)).toBe("text/plain");

    const invalidBeyondWindow = bytesOfLength(MEDIA_SNIFF_WINDOW_BYTES + 10);
    invalidBeyondWindow[MEDIA_SNIFF_WINDOW_BYTES + 5] = 0xff;
    expect(sniffMimeType(invalidBeyondWindow)).toBe("text/plain");

    const split2 = paddedWindowWithTail(
      MEDIA_SNIFF_WINDOW_BYTES - 1,
      [0xc3],
      [0xa9],
    );
    expect(sniffMimeType(split2)).toBe("text/plain");

    const complete2 = paddedWindowWithTail(
      MEDIA_SNIFF_WINDOW_BYTES - 2,
      [0xc3, 0xa9],
      [0xff],
    );
    expect(sniffMimeType(complete2)).toBe("text/plain");

    const split3 = paddedWindowWithTail(
      MEDIA_SNIFF_WINDOW_BYTES - 2,
      [0xe2, 0x82],
      [0xac],
    );
    expect(sniffMimeType(split3)).toBe("text/plain");

    const split4 = paddedWindowWithTail(
      MEDIA_SNIFF_WINDOW_BYTES - 3,
      [0xf0, 0x9f, 0x98],
      [0x80],
    );
    expect(sniffMimeType(split4)).toBe("text/plain");

    const complete4 = paddedWindowWithTail(
      MEDIA_SNIFF_WINDOW_BYTES - 4,
      [0xf0, 0x9f, 0x98, 0x80],
      [0xff],
    );
    expect(sniffMimeType(complete4)).toBe("text/plain");

    const invalidLeadAtWindowEnd = paddedWindowWithTail(
      MEDIA_SNIFF_WINDOW_BYTES - 1,
      [0xff],
      [0x61],
    );
    expect(sniffMimeType(invalidLeadAtWindowEnd)).toBeNull();

    const overlongLeadAtWindowEnd = paddedWindowWithTail(
      MEDIA_SNIFF_WINDOW_BYTES - 1,
      [0xc0],
      [0x80],
    );
    expect(sniffMimeType(overlongLeadAtWindowEnd)).toBeNull();

    const allContinuations = new Uint8Array(MEDIA_SNIFF_WINDOW_BYTES + 4).fill(
      0x80,
    );
    expect(sniffMimeType(allContinuations)).toBeNull();

    const multiByteText = encode("€".repeat(1000));
    expect(sniffMimeType(multiByteText)).toBe("text/plain");
  });

  test("SVG prolog supports BOM, XML decls, comments, doctypes, upper case and 16-step guard", () => {
    expect(sniffMimeType(encode("<svg/>"))).toBe("image/svg+xml");
    expect(sniffMimeType(encode("<SVG viewBox='0 0 1 1'></SVG>"))).toBe(
      "image/svg+xml",
    );
    expect(sniffMimeType(encode("<svg:root/>"))).toBe("image/svg+xml");
    expect(sniffMimeType(encode("<svgx/>"))).toBe("text/plain");
    expect(sniffMimeType(encode("<svg-foo/>"))).toBe("text/plain");
    expect(
      sniffMimeType(
        encode(
          '\uFEFF <?xml version="1.0"?>\n<!-- a --><!-- b -->\n<!doctype svg>\n<?pi data?>\n<SVG>',
        ),
      ),
    ).toBe("image/svg+xml");
    expect(
      sniffMimeType(
        encode('<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN"><svg></svg>'),
      ),
    ).toBe("image/svg+xml");
    expect(sniffMimeType(encode('<?xml version="1.0" <svg>'))).toBe(
      "text/plain",
    );
    expect(sniffMimeType(encode("<!-- unterminated <svg>"))).toBe("text/plain");
    expect(sniffMimeType(encode("<!DOCTYPE svg unterminated"))).toBe(
      "text/plain",
    );

    const sixteenComments = `${"<!-- x -->\n".repeat(16)}<svg></svg>`;
    expect(sniffMimeType(encode(sixteenComments))).toBe("image/svg+xml");
    const seventeenComments = `${"<!-- x -->\n".repeat(17)}<svg></svg>`;
    expect(sniffMimeType(encode(seventeenComments))).toBe("text/plain");
  });
});

describe("shared media moderation aggregation and completeness", () => {
  test("aggregates empty, unflagged and flagged results with sorted deduped categories", () => {
    expect(aggregateModerationResults([])).toEqual({
      flagged: false,
      categories: [],
    });
    expect(
      aggregateModerationResults([
        { flagged: false, categories: ["violence", "hate"] },
      ]),
    ).toEqual({ flagged: false, categories: [] });
    expect(
      aggregateModerationResults([
        { flagged: true, categories: ["violence", "hate"] },
        { flagged: false, categories: ["sexual"] },
        { flagged: true, categories: ["hate", "unknown-label"] },
        { flagged: true, categories: [] },
      ]),
    ).toEqual({
      flagged: true,
      categories: ["hate", "unknown-label", "violence"],
    });
  });

  test("applies onlyCategories allowlists including empty lists and unflagged items", () => {
    expect(
      aggregateModerationResults(
        [
          { flagged: true, categories: ["hate", "violence"] },
          { flagged: false, categories: ["hate"] },
        ],
        { onlyCategories: ["hate"] },
      ),
    ).toEqual({ flagged: true, categories: ["hate"] });

    expect(
      aggregateModerationResults(
        [{ flagged: true, categories: ["violence"] }],
        { onlyCategories: ["hate"] },
      ),
    ).toEqual({ flagged: false, categories: [] });

    expect(
      aggregateModerationResults([{ flagged: true, categories: ["hate"] }], {
        onlyCategories: [],
      }),
    ).toEqual({ flagged: false, categories: [] });

    expect(
      aggregateModerationResults([{ flagged: true, categories: ["hate"] }], {}),
    ).toEqual({ flagged: true, categories: ["hate"] });
  });

  test("accepts well-formed provider results with optional categories", () => {
    const results: unknown = [
      { flagged: false },
      { flagged: true, categories: { violence: true, hate: false } },
      { flagged: false, categories: undefined },
    ];
    assertModerationResultsComplete(results, 3);
    expect(results.map((entry) => entry.flagged)).toEqual([false, true, false]);
    expect(results[0]).toEqual({ flagged: false });
  });

  test("rejects invalid expected counts, non-arrays, cardinality and malformed entries", () => {
    for (const badCount of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() =>
        assertModerationResultsComplete([{ flagged: false }], badCount),
      ).toThrow(/positive count/);
    }
    for (const bad of [null, undefined, {}, "[]", 5, true]) {
      expect(() => assertModerationResultsComplete(bad, 1)).toThrow(
        /non-array/,
      );
    }
    expect(() => assertModerationResultsComplete([], 1)).toThrow(
      /expected 1 results, received 0/,
    );
    expect(() =>
      assertModerationResultsComplete(
        [{ flagged: false }, { flagged: false }],
        1,
      ),
    ).toThrow(/expected 1 results, received 2/);
    for (const entry of [null, "clean", 1, [], {}, true]) {
      expect(() => assertModerationResultsComplete([entry], 1)).toThrow(
        /is malformed/,
      );
    }
    for (const flagged of ["false", 0, 1, null, undefined, {}]) {
      expect(() => assertModerationResultsComplete([{ flagged }], 1)).toThrow(
        /flagged must be boolean/,
      );
    }
    for (const categories of [null, [], "violence", 0, true]) {
      expect(() =>
        assertModerationResultsComplete([{ flagged: false, categories }], 1),
      ).toThrow(/categories must be an object/);
    }
    for (const categories of [
      { violence: "yes" },
      { violence: 1 },
      { violence: null },
      { violence: undefined },
      { violence: true, hate: "false" },
    ]) {
      expect(() =>
        assertModerationResultsComplete([{ flagged: false, categories }], 1),
      ).toThrow(/category .* must be boolean/);
    }
    expect(() =>
      assertModerationResultsComplete(
        [{ flagged: false, categories: { violence: true, hate: false } }],
        1,
      ),
    ).not.toThrow();
    expect(() =>
      assertModerationResultsComplete(
        [{ flagged: false }, { flagged: "yes" }],
        2,
      ),
    ).toThrow(/result 1 is malformed: flagged must be boolean/);
  });

  test("canSubmitWithModeration allows only clean and throws on unknown statuses", () => {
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

    const submitFor = (status: unknown) =>
      canSubmitWithModeration({ status } as never);
    for (const status of [
      "bogus",
      "",
      "clean ",
      "CLEAN",
      "skipped",
      null,
      0,
      undefined,
    ]) {
      expect(() => submitFor(status)).toThrow(/Unknown moderation status/);
    }
    expect(() => submitFor("bogus")).toThrow(
      "Unknown moderation status: bogus",
    );
  });
});
