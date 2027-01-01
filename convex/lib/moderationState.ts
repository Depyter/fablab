// Pure moderation status guards, strict transition matrix, and fail-closed
// visibility gate. No ctx/db/env/clock reads.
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

const MODERATION_STATUS_SET: ReadonlySet<string> = new Set(MODERATION_STATUSES);
const FILE_MODERATION_STATUS_SET: ReadonlySet<string> = new Set(
  FILE_MODERATION_STATUSES,
);

export function isModerationStatus(value: unknown): value is ModerationStatus {
  return typeof value === "string" && MODERATION_STATUS_SET.has(value);
}

export function isFileModerationStatus(
  value: unknown,
): value is FileModerationStatus {
  return typeof value === "string" && FILE_MODERATION_STATUS_SET.has(value);
}

export function assertModerationStatus(
  value: unknown,
): asserts value is ModerationStatus {
  if (!isModerationStatus(value)) {
    throw new ConvexError(`Unknown moderation status: ${String(value)}`);
  }
}

export function assertFileModerationStatus(
  value: unknown,
): asserts value is FileModerationStatus {
  if (!isFileModerationStatus(value)) {
    throw new ConvexError(`Unknown moderation status: ${String(value)}`);
  }
}

const CONTENT_TRANSITIONS: Readonly<
  Record<ModerationStatus, readonly ModerationStatus[]>
> = {
  pending: ["clean", "flagged", "failed"],
  clean: ["pending"],
  flagged: ["pending"],
  failed: ["pending"],
};

const FILE_TRANSITIONS: Readonly<
  Record<FileModerationStatus, readonly FileModerationStatus[]>
> = {
  pending: ["clean", "flagged", "failed", "skipped"],
  clean: ["pending"],
  flagged: ["pending"],
  failed: ["pending"],
  skipped: ["pending"],
};

function assertTransition<T extends string>(
  from: T | undefined,
  to: T,
  assertValid: (value: unknown) => asserts value is T,
  transitions: Readonly<Record<T, readonly T[]>>,
): void {
  assertValid(to);
  if (from === undefined) return;
  assertValid(from);
  if (from === to) return;
  if (!transitions[from].includes(to)) {
    throw new ConvexError(
      `Invalid moderation status transition: ${from} -> ${to}`,
    );
  }
}

export function assertModerationTransition(
  from: ModerationStatus | undefined,
  to: ModerationStatus,
): void {
  assertTransition(from, to, assertModerationStatus, CONTENT_TRANSITIONS);
}

export function assertFileModerationTransition(
  from: FileModerationStatus | undefined,
  to: FileModerationStatus,
): void {
  assertTransition(from, to, assertFileModerationStatus, FILE_TRANSITIONS);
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
