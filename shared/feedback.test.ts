import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MAX_FEEDBACK_COMMENT_LENGTH, validateFeedback } from "./feedback";

describe("feedback kernel", () => {
  it("accepts every integer rating 1..5 with a string comment", () => {
    for (let rating = 1; rating <= 5; rating++) {
      expect(validateFeedback({ rating, comment: "ok" })).toEqual({
        rating,
        comment: "ok",
      });
    }
    expect(validateFeedback({ rating: 5, comment: "" })).toEqual({
      rating: 5,
      comment: "",
    });
    const maxComment = "x".repeat(MAX_FEEDBACK_COMMENT_LENGTH);
    expect(validateFeedback({ rating: 3, comment: maxComment })).toEqual({
      rating: 3,
      comment: maxComment,
    });
  });

  it("rejects non-integer and out-of-range ratings", () => {
    for (const rating of [0, 6, -1, 3.5, Number.NaN, Infinity, "5", null]) {
      expect(() => validateFeedback({ rating, comment: "x" })).toThrow(
        /rating/,
      );
    }
  });

  it("rejects non-string or over-long comments", () => {
    expect(() =>
      validateFeedback({ rating: 3, comment: 123 as unknown as string }),
    ).toThrow(/comment/);
    expect(() => validateFeedback({ rating: 3, comment: null })).toThrow(
      /comment/,
    );
    expect(() =>
      validateFeedback({
        rating: 3,
        comment: "x".repeat(MAX_FEEDBACK_COMMENT_LENGTH + 1),
      }),
    ).toThrow(/comment/);
  });

  it("property: accepted payloads round-trip unchanged; invalid ratings throw", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5 }),
        fc.string({ maxLength: MAX_FEEDBACK_COMMENT_LENGTH }),
        (rating, comment) => {
          const result = validateFeedback({ rating, comment });
          return result.rating === rating && result.comment === comment;
        },
      ),
      { numRuns: 150, seed: 20261221 },
    );
    await fc.assert(
      fc.property(
        fc.oneof(fc.integer({ max: 0 }), fc.integer({ min: 6 })),
        fc.string(),
        (rating, comment) => {
          try {
            validateFeedback({ rating, comment });
            return false;
          } catch {
            return true;
          }
        },
      ),
      { numRuns: 100, seed: 20261221 },
    );
  });
});
