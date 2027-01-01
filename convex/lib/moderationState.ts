// Pure moderation state machine, visibility gate, and retry/lease helpers.
// No ctx/db/env/clock reads: callers pass `now` explicitly.
import { ConvexError } from "convex/values";

export const MODERATION_STATUSES = [
  "pending",
  "clean",
  "flagged",
  "failed",
] as const;
export type ModerationStatus = (typeof MODERATION_STATUSES)[number];

export const FILE_MODERATION_STATUSES = [
  "pending",
  "clean",
  "flagged",
  "failed",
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

/**
 * Permissive direct-helper matrices (`undefined` legacy rows enter any status;
 * every non-self transition allowed). Queue/worker adapters use the strict
 * `MODERATION_ADAPTER_TRANSITIONS` / `FILE_MODERATION_ADAPTER_TRANSITIONS`
 * matrices below so terminal outcomes only reopen through `pending`.
 */
export const MODERATION_TRANSITIONS: Readonly<
  Record<ModerationStatus, readonly ModerationStatus[]>
> = {
  pending: ["clean", "flagged", "failed"],
  clean: ["pending", "flagged", "failed"],
  flagged: ["pending", "clean", "failed"],
  failed: ["pending", "clean", "flagged"],
};

export const FILE_MODERATION_TRANSITIONS: Readonly<
  Record<FileModerationStatus, readonly FileModerationStatus[]>
> = {
  pending: ["clean", "flagged", "failed", "skipped"],
  clean: ["pending", "flagged", "failed", "skipped"],
  flagged: ["pending", "clean", "failed", "skipped"],
  failed: ["pending", "clean", "flagged", "skipped"],
  skipped: ["pending", "clean", "flagged", "failed"],
};

/** Strict adapter matrices: pending -> outcome; outcome -> pending only. */
export const MODERATION_ADAPTER_TRANSITIONS: Readonly<
  Record<ModerationStatus, readonly ModerationStatus[]>
> = {
  pending: ["clean", "flagged", "failed"],
  clean: ["pending"],
  flagged: ["pending"],
  failed: ["pending"],
};

export const FILE_MODERATION_ADAPTER_TRANSITIONS: Readonly<
  Record<FileModerationStatus, readonly FileModerationStatus[]>
> = {
  pending: ["clean", "flagged", "failed", "skipped"],
  clean: ["pending"],
  flagged: ["pending"],
  failed: ["pending"],
  skipped: ["pending"],
};

function canTransitionWithMatrix<T extends string>(
  isValid: (value: unknown) => value is T,
  matrix: Readonly<Record<T, readonly T[]>>,
  from: T | undefined,
  to: T,
): boolean {
  if (!isValid(to)) return false;
  if (from === undefined) return true;
  if (!isValid(from)) return false;
  return matrix[from].includes(to);
}

function assertTransitionWithMatrix<T extends string>(
  isValid: (value: unknown) => value is T,
  assertValid: (value: unknown) => asserts value is T,
  matrix: Readonly<Record<T, readonly T[]>>,
  from: T | undefined,
  to: T,
): void {
  if (from !== undefined) assertValid(from);
  assertValid(to);
  if (
    from !== undefined &&
    !canTransitionWithMatrix(isValid, matrix, from, to)
  ) {
    throw new ConvexError(
      `Invalid moderation status transition: ${from} -> ${to}`,
    );
  }
}

export function canModerationTransition(
  from: ModerationStatus | undefined,
  to: ModerationStatus,
): boolean {
  return canTransitionWithMatrix(
    isModerationStatus,
    MODERATION_TRANSITIONS,
    from,
    to,
  );
}

export function assertModerationTransition(
  from: ModerationStatus | undefined,
  to: ModerationStatus,
): void {
  assertTransitionWithMatrix(
    isModerationStatus,
    assertModerationStatus,
    MODERATION_TRANSITIONS,
    from,
    to,
  );
}

export function canFileModerationTransition(
  from: FileModerationStatus | undefined,
  to: FileModerationStatus,
): boolean {
  return canTransitionWithMatrix(
    isFileModerationStatus,
    FILE_MODERATION_TRANSITIONS,
    from,
    to,
  );
}

export function assertFileModerationTransition(
  from: FileModerationStatus | undefined,
  to: FileModerationStatus,
): void {
  assertTransitionWithMatrix(
    isFileModerationStatus,
    assertFileModerationStatus,
    FILE_MODERATION_TRANSITIONS,
    from,
    to,
  );
}

export function assertModerationAdapterTransition(
  from: ModerationStatus | undefined,
  to: ModerationStatus,
): void {
  assertTransitionWithMatrix(
    isModerationStatus,
    assertModerationStatus,
    MODERATION_ADAPTER_TRANSITIONS,
    from,
    to,
  );
}

export function assertFileModerationAdapterTransition(
  from: FileModerationStatus | undefined,
  to: FileModerationStatus,
): void {
  assertTransitionWithMatrix(
    isFileModerationStatus,
    assertFileModerationStatus,
    FILE_MODERATION_ADAPTER_TRANSITIONS,
    from,
    to,
  );
}

/**
 * Fail-closed visibility gate: only `clean` is visible. `skipped` is visible
 * only through the explicit `allowSkipped` file bypass (opt-in, never inferred).
 */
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
  return isFileModerationVisible(status);
}

const TERMINAL_MODERATION_STATUSES: ReadonlySet<string> = new Set([
  "clean",
  "flagged",
  "failed",
  "skipped",
]);

export function isTerminalModerationStatus(status: unknown): boolean {
  return typeof status === "string" && TERMINAL_MODERATION_STATUSES.has(status);
}

export const MODERATION_MAX_ATTEMPTS = 3;
export const MODERATION_LEASE_MS = 60_000;

function assertSafeInteger(value: number, name: string, min: number): void {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min
  ) {
    throw new Error(
      `${name} must be a ${min >= 1 ? "positive" : "non-negative"} safe integer`,
    );
  }
}

export function moderationLeaseUntil(
  now: number,
  leaseMs: number = MODERATION_LEASE_MS,
): number {
  assertSafeInteger(now, "now", 0);
  assertSafeInteger(leaseMs, "leaseMs", 1);
  const leaseUntil = now + leaseMs;
  if (!Number.isSafeInteger(leaseUntil)) {
    throw new Error("lease deadline exceeds safe integer range");
  }
  return leaseUntil;
}

export function isModerationLeaseActive(
  leaseUntil: number | undefined,
  now: number,
): boolean {
  return leaseUntil !== undefined && leaseUntil > now;
}

export function isModerationAttemptExhausted(attempts: number): boolean {
  return attempts >= MODERATION_MAX_ATTEMPTS;
}

/** Failure backoff delays: first failure +30s, later failures +120s. */
export const MODERATION_RETRY_DELAYS_MS = [30_000, 120_000] as const;

export function moderationRetryAt(now: number, attempts: number): number {
  assertSafeInteger(now, "now", 0);
  assertSafeInteger(attempts, "attempts", 1);
  const delayMs =
    attempts === 1
      ? MODERATION_RETRY_DELAYS_MS[0]
      : MODERATION_RETRY_DELAYS_MS[1];
  const retryAt = now + delayMs;
  if (!Number.isSafeInteger(retryAt)) {
    throw new Error("retry time exceeds safe integer range");
  }
  return retryAt;
}

export const FILE_MODERATION_RETRY_BASE_MS = 30_000;
export const FILE_MODERATION_RETRY_MAX_MS = 3_600_000;

/** File-gateway retry schedule: 30s * 2^attempt, capped at 1h. */
export function fileModerationRetryAt(now: number, attempt: number): number {
  assertSafeInteger(now, "now", 0);
  assertSafeInteger(attempt, "attempt", 0);
  const delayMs = Math.min(
    FILE_MODERATION_RETRY_MAX_MS,
    FILE_MODERATION_RETRY_BASE_MS * 2 ** attempt,
  );
  if (!Number.isSafeInteger(delayMs)) {
    throw new Error("retry delay exceeds safe integer range");
  }
  const retryAt = now + delayMs;
  if (!Number.isSafeInteger(retryAt)) {
    throw new Error("retry time exceeds safe integer range");
  }
  return retryAt;
}
