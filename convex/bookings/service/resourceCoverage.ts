// Shared attached-resource coverage helpers for service bookings. A service
// booking tied to an event type with attached catalog resources must occupy
// every attached resource in every booked window; otherwise a generic booking
// or line edit could leave an attached resource unpinned while the booking is
// active.
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { listEventTypeResourceDocs } from "../../events/service";

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;

export interface ResourceWindowCoverage {
  startsAt: number;
  endsAt: number;
  resources: Set<Id<"catalogResources">>;
}

/** Load bounded event-type attached resource ids (deduped). */
export async function loadAttachedEventResourceIds(
  ctx: DbCtx,
  eventTypeId: Id<"eventTypes">,
): Promise<Array<Id<"catalogResources">>> {
  const joinScan = await listEventTypeResourceDocs(ctx, { eventTypeId });
  if (joinScan.truncated) {
    throw new ConvexError(
      "Too many event type resources to validate resource availability",
    );
  }
  return [...new Set(joinScan.rows.map((row) => row.resourceId))];
}

/** Group booking lines by their window and collect explicit resources. */
export function coverageFromLines(
  lines: ReadonlyArray<
    Pick<
      Doc<"bookingLines">,
      "organizationId" | "startsAt" | "endsAt" | "resourceId"
    >
  >,
  organizationId: Id<"organizations">,
): Array<ResourceWindowCoverage> {
  const byWindow = new Map<string, ResourceWindowCoverage>();
  for (const line of lines) {
    if (line.organizationId !== organizationId) continue;
    const key = `${line.startsAt}:${line.endsAt}`;
    let coverage = byWindow.get(key);
    if (!coverage) {
      coverage = {
        startsAt: line.startsAt,
        endsAt: line.endsAt,
        resources: new Set<Id<"catalogResources">>(),
      };
      byWindow.set(key, coverage);
    }
    if (line.resourceId !== undefined) {
      coverage.resources.add(line.resourceId);
    }
  }
  return [...byWindow.values()];
}

/** Enforce every attached resource appears in every booked window. */
export function assertAttachedResourcesCovered(
  attachedResourceIds: ReadonlyArray<Id<"catalogResources">>,
  coverages: ReadonlyArray<ResourceWindowCoverage>,
): void {
  if (attachedResourceIds.length === 0) return;
  if (coverages.length === 0) {
    throw new ConvexError(
      "Service bookings for an event type with attached resources require lines covering every attached resource",
    );
  }
  for (const coverage of coverages) {
    for (const resourceId of attachedResourceIds) {
      if (!coverage.resources.has(resourceId)) {
        throw new ConvexError(
          "Service bookings for an event type with attached resources require a line for every attached resource in each booked window",
        );
      }
    }
  }
}
