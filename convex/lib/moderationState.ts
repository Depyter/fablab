// Moderation statuses, single transition rule, and fail-closed visibility gate.
import { ConvexError } from "convex/values";

export const MODERATION_STATUSES = [
  "pending",
  "clean",
  "flagged",
  "failed",
] as const;
export type ModerationStatus = (typeof MODERATION_STATUSES)[number];

export const FILE_MODERATION_STATUSES = [
  ...MODERATION_STATUSES,
  "skipped",
] as const;
export type FileModerationStatus = (typeof FILE_MODERATION_STATUSES)[number];

const CONTENT_STATUS_SET: ReadonlySet<string> = new Set(MODERATION_STATUSES);
const FILE_STATUS_SET: ReadonlySet<string> = new Set(FILE_MODERATION_STATUSES);

export function assertModerationStatus(
  value: unknown,
): asserts value is ModerationStatus {
  if (typeof value !== "string" || !CONTENT_STATUS_SET.has(value)) {
    throw new ConvexError(`Unknown moderation status: ${String(value)}`);
  }
}

function assertTransition(
  from: string | undefined,
  to: string,
  allowed: ReadonlySet<string>,
): void {
  if (!allowed.has(to)) {
    throw new ConvexError(`Unknown moderation status: ${to}`);
  }
  if (from === undefined) return;
  if (!allowed.has(from)) {
    throw new ConvexError(`Unknown moderation status: ${from}`);
  }
  if (from === to || from === "pending" || to === "pending") return;
  throw new ConvexError(
    `Invalid moderation status transition: ${from} -> ${to}`,
  );
}

export function assertModerationTransition(
  from: ModerationStatus | undefined,
  to: ModerationStatus,
): void {
  assertTransition(from, to, CONTENT_STATUS_SET);
}

export function assertFileModerationTransition(
  from: FileModerationStatus | undefined,
  to: FileModerationStatus,
): void {
  assertTransition(from, to, FILE_STATUS_SET);
}

/** Fail-closed: only `clean`, plus explicit `skipped` bypass for files. */
export function isFileModerationVisible(
  status: unknown,
  options: { allowSkipped?: boolean } = {},
): boolean {
  return (
    status === "clean" ||
    (options.allowSkipped === true && status === "skipped")
  );
}

export function isModerationVisible(status: unknown): boolean {
  return status === "clean";
}
