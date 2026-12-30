// Pure validation for post-event feedback surveys.
export const MAX_FEEDBACK_COMMENT_LENGTH = 2000;
export type FeedbackInput = { rating: unknown; comment: unknown };
export type FeedbackValue = { rating: number; comment: string };
function isObjectInput(value: unknown): value is FeedbackInput {
  return typeof value === "object" && value !== null;
}
export function validateFeedback(input: FeedbackInput): FeedbackValue {
  const rawInput: unknown = input;
  if (!isObjectInput(rawInput)) {
    throw new Error("feedback input must be an object");
  }
  const { rating, comment } = input;
  if (typeof rating !== "number" || !Number.isInteger(rating)) {
    throw new Error("rating must be an integer between 1 and 5");
  }
  if (rating < 1 || rating > 5) {
    throw new Error("rating must be between 1 and 5");
  }
  if (typeof comment !== "string") {
    throw new Error("comment must be a string");
  }
  if (comment.length > MAX_FEEDBACK_COMMENT_LENGTH) {
    throw new Error(
      `comment must be at most ${MAX_FEEDBACK_COMMENT_LENGTH} characters`,
    );
  }
  return { rating, comment };
}
