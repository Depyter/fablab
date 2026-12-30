// Bounded outbox read-model projections over `domainEvents` (privacy-safe:
// metadata and error string only, never payload/snapshot).
import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { resolveScanLimit, sliceLookaheadPage } from "../../lib/invariants";
import { MAX_EVENT_ATTEMPTS } from "./runtime";

type ReadCtx = Pick<QueryCtx, "db">;

const MAX_DOMAIN_EVENT_FAILURE_SCAN_LIMIT = 200;
const DEFAULT_DOMAIN_EVENT_FAILURE_RECENT_LIMIT = 10;
const MAX_DOMAIN_EVENT_FAILURE_RECENT_LIMIT = 200;

/**
 * Single shared dead-letter predicate for domain events. A row is dead only
 * once consumed (`consumedAt !== 0`): explicit `deadLetteredAt` marker or the
 * legacy attempts+lastError fallback.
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
      (event.attempts >= MAX_EVENT_ATTEMPTS && Boolean(event.lastError)))
  );
}

export async function listDomainEventFailureProjectionForOrg(
  ctx: ReadCtx,
  args: {
    organizationId: Id<"organizations">;
    scanLimit?: number;
    recentLimit?: number;
  },
) {
  const scanLimit = resolveScanLimit(
    args.scanLimit,
    MAX_DOMAIN_EVENT_FAILURE_SCAN_LIMIT,
    {
      defaultLimit: MAX_DOMAIN_EVENT_FAILURE_SCAN_LIMIT,
      field: "scanLimit",
    },
  );
  const recentLimit = resolveScanLimit(
    args.recentLimit,
    MAX_DOMAIN_EVENT_FAILURE_RECENT_LIMIT,
    {
      defaultLimit: DEFAULT_DOMAIN_EVENT_FAILURE_RECENT_LIMIT,
      field: "recentLimit",
    },
  );
  const raw = await ctx.db
    .query("domainEvents")
    .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
    .order("desc")
    .take(scanLimit + 1);
  const { rows: bounded, truncated: countsCapped } = sliceLookaheadPage(
    raw,
    scanLimit,
  );
  const items = bounded.filter(isDeadLetteredDomainEvent).map((event) => ({
    eventId: event._id,
    eventType: event.eventType,
    attempts: event.attempts,
    lastError: event.lastError ?? null,
    createdAt: event._creationTime,
  }));
  const recentTruncated = items.length > recentLimit;
  return {
    items,
    recent: items.slice(0, recentLimit),
    count: items.length,
    scanned: bounded.length,
    countsCapped,
    recentTruncated,
    truncated: countsCapped || recentTruncated,
  };
}
