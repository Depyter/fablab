import { describe, expect, test } from "vitest";
import { idempotencyKey } from "../convex/lib/notifications";

describe("shared notifications idempotency keys", () => {
  test("idempotencyKey is delimiter-safe, surrogate-safe and injective on sampled parts", () => {
    expect(idempotencyKey([])).toMatch(/^[0-9a-f]{32}$/);
    expect(idempotencyKey([])).not.toBe(idempotencyKey([""]));
    expect(idempotencyKey(["a", "b"])).not.toBe(idempotencyKey(["ab"]));
    expect(idempotencyKey(["a\u001fb"])).not.toBe(
      idempotencyKey(["a\u001f", "b"]),
    );
    expect(idempotencyKey(["a\u0000b"])).not.toBe(idempotencyKey(["a", "b"]));
    expect(idempotencyKey(["😀"])).not.toBe(
      idempotencyKey(["\ud83d", "\ude00"]),
    );
    expect(idempotencyKey(["null"])).not.toBe(idempotencyKey(["\u001f"]));
    expect(idempotencyKey(["a"])).toBe(idempotencyKey(["a"]));
    expect(idempotencyKey(["a", "b"])).not.toBe(idempotencyKey(["b", "a"]));
    expect(idempotencyKey(["\u0100"])).not.toBe(idempotencyKey(["\u0000"]));
    expect(idempotencyKey(["\u0100"])).not.toBe(idempotencyKey(["a"]));
    expect(idempotencyKey(["😀"])).not.toBe(idempotencyKey(["\u3d00"]));
    const tokens = [
      "",
      "a",
      "\u0000",
      "\u001f",
      "null",
      "undefined",
      "😀",
      "\ud800",
      "\udc00",
      "a\u001fb",
      "a\u0000b",
    ];
    const seen = new Map<string, string[]>();
    for (const a of tokens) {
      for (const b of tokens) {
        for (const list of [[a], [a, b], ["", a, b], [a, "", b]]) {
          const key = idempotencyKey(list);
          expect(key).toMatch(/^[0-9a-f]{32}$/);
          const previous = seen.get(key);
          if (previous) expect(previous).toEqual(list);
          else seen.set(key, list);
        }
      }
    }
  });
});
