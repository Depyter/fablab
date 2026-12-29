// Pure moderation gate, state machine, and retry/lease helpers.
// No ctx/db/env/clock reads: callers pass `now` explicitly. Domain handlers
// keep ownership of persistence/audit; this module is the shared policy kernel.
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
 * Direct-helper transition matrices. `undefined` represents initial/legacy
 * rows without a stored status and may enter any status on first write.
 * These permissive matrices cover the dedicated domain apply helpers and
 * explicit manual override/test correction paths (e.g. staff flagging a clean
 * message, file corrections, direct event/catalog state helper tests), so they
 * accept every non-self transition. Self-transitions are rejected (callers
 * should no-op instead of re-patching).
 *
 * Queue/worker target adapters do NOT use these permissive matrices: they call
 * the stricter `MODERATION_ADAPTER_TRANSITIONS` /
 * `FILE_MODERATION_ADAPTER_TRANSITIONS` helpers below (or through
 * `content/service/moderationTargets`) so terminal outcomes can only reopen
 * through `pending`.
 *
 * Generic content statuses exclude `skipped`; only the `*File*` helpers accept
 * `skipped` (the unmoderated file marker) and use FILE_MODERATION_TRANSITIONS.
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

/**
 * Strict queue/worker target adapter transition matrices:
 * - pending -> any outcome status (worker verdict/dead-letter/skip)
 * - any terminal status -> pending only (explicit re-moderation on content
 *   edit/enqueue, staff retry, or bypass via pending then clean)
 * - outcome -> outcome transitions are illegal (e.g. clean -> flagged);
 *   same-status metadata/pointer patches are idempotent and handled by the
 *   adapter before consulting the matrix.
 */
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
  if (from === undefined) return;
  if (!canTransitionWithMatrix(isValid, matrix, from, to)) {
    throw new ConvexError(
      `Invalid moderation status transition: ${from} -> ${to}`,
    );
  }
}

/** Generic content moderation transition check (`skipped` is invalid). */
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

/** File moderation transition check (`skipped` allowed for fileRecords). */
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

/** Strict generic adapter transition check (terminal outcomes reopen via pending only). */
export function canModerationAdapterTransition(
  from: ModerationStatus | undefined,
  to: ModerationStatus,
): boolean {
  return canTransitionWithMatrix(
    isModerationStatus,
    MODERATION_ADAPTER_TRANSITIONS,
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

/** Strict file adapter transition check including `skipped`. */
export function canFileModerationAdapterTransition(
  from: FileModerationStatus | undefined,
  to: FileModerationStatus,
): boolean {
  return canTransitionWithMatrix(
    isFileModerationStatus,
    FILE_MODERATION_ADAPTER_TRANSITIONS,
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
 * Shared visibility gate core (fail-closed): content is visible ONLY when
 * moderation completed `clean`. Pending, flagged, failed, skipped, unknown,
 * and legacy undefined all stay hidden. File eligibility may additionally
 * allow the explicit `skipped` bypass when the deployment opted into
 * `ALLOW_UNMODERATED_FILES=true`; that opt-in is passed by the file policy,
 * never inferred from the status alone.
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

/**
 * Public visibility gate (fail-closed): content/files are visible ONLY when
 * moderation completed `clean`. Pending, flagged, failed, skipped, unknown,
 * and legacy undefined all stay hidden.
 */
export function isModerationVisible(status: unknown): boolean {
  return isFileModerationVisible(status);
}

/**
 * True when moderation work is finished (success, terminal failure, or file
 * skip). Explicit re-moderation/retry transitions may still reopen `pending`.
 */
export function isTerminalModerationStatus(status: unknown): boolean {
  return (
    status === "clean" ||
    status === "flagged" ||
    status === "failed" ||
    status === "skipped"
  );
}

export const MODERATION_MAX_ATTEMPTS = 3;
export const MODERATION_LEASE_MS = 60_000;

/** Compute a bounded lease deadline, validating both inputs. */
export function moderationLeaseUntil(
  now: number,
  leaseMs: number = MODERATION_LEASE_MS,
): number {
  if (typeof now !== "number" || !Number.isSafeInteger(now) || now < 0) {
    throw new Error("now must be a non-negative safe integer");
  }
  if (
    typeof leaseMs !== "number" ||
    !Number.isSafeInteger(leaseMs) ||
    leaseMs < 1
  ) {
    throw new Error("leaseMs must be a positive safe integer");
  }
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
  if (leaseUntil === undefined) return false;
  return leaseUntil > now;
}

export function isModerationAttemptExhausted(attempts: number): boolean {
  return attempts >= MODERATION_MAX_ATTEMPTS;
}

/**
 * Moderation failure backoff schedule in milliseconds, matching
 * moderationQueue's existing FAILURE_BACKOFF_MS semantics: first failure
 * (attempts=1) retries after 30s; second failure (attempts=2, the final
 * retryable one with MODERATION_MAX_ATTEMPTS=3) retries after 120s.
 */
export const MODERATION_RETRY_DELAYS_MS = [30_000, 120_000] as const;

/**
 * Earliest retry timestamp after a moderation failure. `attempts` is the
 * 1-based count of failures already recorded (matching moderationQueue, which
 * increments task.attempts before scheduling): attempts=1 => +30s, attempts>=2
 * => +120s. Attempts must be a positive safe integer.
 */
export function moderationRetryAt(now: number, attempts: number): number {
  if (typeof now !== "number" || !Number.isSafeInteger(now) || now < 0) {
    throw new Error("now must be a non-negative safe integer");
  }
  if (
    typeof attempts !== "number" ||
    !Number.isSafeInteger(attempts) ||
    attempts < 1
  ) {
    throw new Error("attempts must be a positive safe integer");
  }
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

/**
 * File-gateway retry schedule in milliseconds (30s, 60s, ... capped at 1h),
 * preserving the existing gateway worker backoff while centralizing the
 * timing policy alongside the rest of the moderation state helpers.
 * `attempt` is the zero-based retry attempt index passed to `moderateFileRecord`.
 */
export function fileModerationRetryAt(now: number, attempt: number): number {
  if (typeof now !== "number" || !Number.isSafeInteger(now) || now < 0) {
    throw new Error("now must be a non-negative safe integer");
  }
  if (
    typeof attempt !== "number" ||
    !Number.isSafeInteger(attempt) ||
    attempt < 0
  ) {
    throw new Error("attempt must be a non-negative safe integer");
  }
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
