// Outbox read-model projections over `domainEvents`.
//
// Keeps bounded admin/reporting reads (dead-letter counts and recent failure
// rows) in the outbox context so other domains never query `domainEvents`
// directly. Projections are privacy-safe: they expose event metadata and the
// error string only, never payload or snapshot contents.
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";

type ReadCtx = Pick<QueryCtx, "db">;

const DEFAULT_DOMAIN_EVENT_FAILURE_SCAN_LIMIT = 200;
const MAX_DOMAIN_EVENT_FAILURE_SCAN_LIMIT = 200;
const DEFAULT_DOMAIN_EVENT_FAILURE_RECENT_LIMIT = 10;
const MAX_DOMAIN_EVENT_FAILURE_RECENT_LIMIT = 200;
const DOMAIN_EVENT_DEAD_LETTER_ATTEMPTS = 5;

function resolveFailureScanLimit(scanLimit: number | undefined): number {
  const resolved = scanLimit ?? DEFAULT_DOMAIN_EVENT_FAILURE_SCAN_LIMIT;
  if (
    !Number.isSafeInteger(resolved) ||
    resolved < 1 ||
    resolved > MAX_DOMAIN_EVENT_FAILURE_SCAN_LIMIT
  ) {
    throw new ConvexError(
      `scanLimit must be an integer in [1, ${MAX_DOMAIN_EVENT_FAILURE_SCAN_LIMIT}]`,
    );
  }
  return resolved;
}

function resolveFailureRecentLimit(recentLimit: number | undefined): number {
  const resolved = recentLimit ?? DEFAULT_DOMAIN_EVENT_FAILURE_RECENT_LIMIT;
  if (
    !Number.isSafeInteger(resolved) ||
    resolved < 1 ||
    resolved > MAX_DOMAIN_EVENT_FAILURE_RECENT_LIMIT
  ) {
    throw new ConvexError(
      `recentLimit must be an integer in [1, ${MAX_DOMAIN_EVENT_FAILURE_RECENT_LIMIT}]`,
    );
  }
  return resolved;
}

/**
 * Single shared dead-letter predicate for domain events, used by this read
 * projection and by staff requeue so the two can never drift. A row is dead
 * only once consumed (`consumedAt !== 0`, which the dead-letter writer always
 * sets together with the marker): either the persisted `deadLetteredAt`
 * marker, or the legacy fallback for rows dead-lettered before that marker
 * existed (attempts exhausted and a recorded error). A malformed marker-only
 * row (`deadLetteredAt` set but `consumedAt === 0`) is still pending/due,
 * not dead, in both projections.
 */
export function isDeadLetteredDomainEvent(
  event: Pick<
    Doc<"domainEvents">,
    "deadLetteredAt" | "consumedAt" | "attempts" | "lastError"
  >,
): boolean {
  return (
    event.consumedAt !== 0 &&
    (event.deadLetteredAt !== undefined ||
      (event.attempts >= DOMAIN_EVENT_DEAD_LETTER_ATTEMPTS &&
        Boolean(event.lastError)))
  );
}

/** Recent dead-lettered domain event row projected for staff failure UI. */
export interface DomainEventFailureProjectionEntry {
  eventId: Id<"domainEvents">;
  eventType: string;
  attempts: number;
  lastError: string | null;
  createdAt: number;
}

/** Arguments for bounded organization domain-event failure projection. */
export interface ListDomainEventFailureProjectionForOrgArgs {
  organizationId: Id<"organizations">;
  /** Scan cap/window over newest org events (default 200, max 200). */
  scanLimit?: number;
  /** Number of newest dead letters returned in `recent` (default 10, max 200). */
  recentLimit?: number;
}

/** Bounded dead-letter domain-event counts and recent rows. */
export interface DomainEventFailureProjection {
  /** All dead-lettered entries within the bounded scan window, newest-first. */
  items: DomainEventFailureProjectionEntry[];
  /** Newest `recentLimit` entries from `items`. */
  recent: DomainEventFailureProjectionEntry[];
  /** Dead-lettered entries within the bounded scan window. */
  count: number;
  /** Organization event rows scanned within the bounded window. */
  scanned: number;
  /**
   * True only when the look-ahead scan overflowed (`raw > scanLimit`); an
   * exact-cap scan with no further rows is not capped.
   */
  countsCapped: boolean;
  /** True when dead letters exist beyond `recent`. */
  recentTruncated: boolean;
  /** True when counts are capped or `recent` omits dead letters. */
  truncated: boolean;
}

/**
 * Read an organization's recent domain events newest-first through `by_org`
 * and project dead-lettered rows (explicit marker or legacy fallback) as a
 * privacy-safe failure projection. Scans at most `scanLimit + 1` rows (default
 * 200); `countsCapped` is true only when that look-ahead row exists, while
 * `recent` returns at most `recentLimit` rows (default 10). Never includes
 * payload or snapshot.
 */
export async function listDomainEventFailureProjectionForOrg(
  ctx: ReadCtx,
  args: ListDomainEventFailureProjectionForOrgArgs,
): Promise<DomainEventFailureProjection> {
  const scanLimit = resolveFailureScanLimit(args.scanLimit);
  const recentLimit = resolveFailureRecentLimit(args.recentLimit);
  const raw = await ctx.db
    .query("domainEvents")
    .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
    .order("desc")
    .take(scanLimit + 1);
  const bounded = raw.length > scanLimit ? raw.slice(0, scanLimit) : raw;
  const scanned = bounded.length;
  const deadLetters = bounded.filter(isDeadLetteredDomainEvent);
  const items = deadLetters.map((event) => ({
    eventId: event._id,
    eventType: event.eventType,
    attempts: event.attempts,
    lastError: event.lastError ?? null,
    createdAt: event._creationTime,
  }));
  const countsCapped = raw.length > scanLimit;
  const recentTruncated = items.length > recentLimit;
  return {
    items,
    recent: items.slice(0, recentLimit),
    count: items.length,
    scanned,
    countsCapped,
    recentTruncated,
    truncated: countsCapped || recentTruncated,
  };
}
