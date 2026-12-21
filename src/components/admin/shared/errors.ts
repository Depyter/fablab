// Turn a thrown Convex/React error into a short toast-safe message.
// ConvexError messages arrive sometimes wrapped in a
// "[CONVEX ...] Server Error / Uncaught ConvexError:" envelope; strip it,
// keep the first line, and cap the length.
export function cleanErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const marker = "Uncaught ConvexError:";
  const idx = raw.indexOf(marker);
  const text = (idx >= 0 ? raw.slice(idx + marker.length) : raw).trim();
  const firstLine = (text.split("\n")[0] ?? "").trim();
  const cleaned = firstLine
    .replace(/^\[CONVEX[^\]]*\]\s*(Server Error\s*)?/, "")
    .trim();
  if (cleaned.length === 0) {
    return "Something went wrong. Please try again.";
  }
  return cleaned.length > 220 ? `${cleaned.slice(0, 217)}…` : cleaned;
}
