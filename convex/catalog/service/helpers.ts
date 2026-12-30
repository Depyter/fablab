// Shared catalog validation helpers (no table access).
import { ConvexError } from "convex/values";
import { isCents } from "../../../shared/money";
import { MAX_WINDOW_DURATION_MS } from "../../../shared/primitives";
import type { Id } from "../../_generated/dataModel";
import type { ModerationStatus } from "../../lib/moderationState";

/** Maximum span for an occurrence or booking line (31 days). */
export const MAX_OCCURRENCE_DURATION_MS = MAX_WINDOW_DURATION_MS;

export function assertImageFileMimes(
  files: ReadonlyArray<{ mimeType: string; originalName: string }>,
  label: string,
): void {
  for (const file of files) {
    const mime = file.mimeType.toLowerCase();
    if (!mime.startsWith("image/")) {
      throw new ConvexError(
        `${label} must be image files (got ${file.mimeType} for ${file.originalName})`,
      );
    }
  }
}

export function assertCurrencyCode(currency: string, label = "currency"): void {
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new ConvexError(`${label} must be a 3-letter uppercase code`);
  }
}

export function assertNonNegativeCents(
  value: number | undefined,
  field: string,
): void {
  if (value === undefined) return;
  if (!isCents(value)) {
    throw new ConvexError(`${field} must be a non-negative safe integer`);
  }
}

export function buildModerationStatePatch(args: {
  moderationStatus: ModerationStatus;
  moderationCategory?: string | undefined;
  moderationTaskId?: Id<"moderationTasks"> | undefined;
}): {
  moderationStatus: ModerationStatus;
  moderationCategory: string | undefined;
  moderationTaskId?: Id<"moderationTasks"> | undefined;
} {
  const patch: {
    moderationStatus: ModerationStatus;
    moderationCategory: string | undefined;
    moderationTaskId?: Id<"moderationTasks"> | undefined;
  } = {
    moderationStatus: args.moderationStatus,
    moderationCategory: args.moderationCategory,
  };
  if (Object.hasOwn(args, "moderationTaskId")) {
    patch.moderationTaskId = args.moderationTaskId;
  }
  return patch;
}
