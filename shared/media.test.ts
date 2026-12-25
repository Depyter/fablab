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
  });

  test("classifies large valid UTF-8 text windows", () => {
    const text = "a".repeat(5000) + "€".repeat(1000);
    expect(sniffMimeType(bytesOf(text))).toBe("text/plain");
    const json = `{"payload":"${"x".repeat(5000)}"}`;
    expect(sniffMimeType(bytesOf(json))).toBe("application/json");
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

  test("detects OOXML markers after 4 KiB within the 64 KiB window", () => {
    const makeZip = (marker: string) => {
      const header = [0x50, 0x4b, 0x03, 0x04];
      const body = new Uint8Array(5000 + marker.length);
      body.set(header, 0);
      body.set(bytesOf(marker), 5000);
      return body;
    };
    expect(sniffMimeType(makeZip("word/document.xml"))).toBe(
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(sniffMimeType(makeZip("xl/workbook.xml"))).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    expect(sniffMimeType(makeZip("ppt/presentation.xml"))).toBe(
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    );
    expect(sniffMimeType(makeZip("mimetype"))).toBe("application/zip");
  });

  test("discriminates ISO-BMFF major brands (avif/avis, qt, otherwise mp4)", () => {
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
  });

  test("detects the 3MF zip marker and STEP text headers", () => {
    const zip3mf = new Uint8Array(4 + "3D/3dmodel.model".length);
    zip3mf.set([0x50, 0x4b, 0x03, 0x04], 0);
    zip3mf.set(bytesOf("3D/3dmodel.model"), 4);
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
    ]) {
      expect(() => assertModerationResultsComplete(bad, 1)).toThrow(
        /malformed/,
      );
    }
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
