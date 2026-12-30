import { ConvexError } from "convex/values";
import { isCents } from "../../../shared/money";
import { MAX_WINDOW_DURATION_MS } from "../../../shared/primitives";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { assertMaxLength } from "../../content/service";
import {
  getEventTypeById,
  listOccurrenceDocsByOrgWindow,
} from "../../events/service";
import {
  type ClaimGatewayFileIdsArgs,
  claimGatewayFileIds,
} from "../../filesGateway/service";
import { writeAudit } from "../../lib/audit";
import type { ModerationStatus } from "../../lib/moderationState";
export const MAX_OCCURRENCE_DURATION_MS = MAX_WINDOW_DURATION_MS;
export function assertOptionalMaxLength(
  value: string | undefined,
  field: string,
  max: number,
): void {
  if (value !== undefined) assertMaxLength(value, field, max);
}
export function assertImageFileMimes(
  files: ReadonlyArray<{ mimeType: string; originalName: string }>,
  label: string,
): void {
  for (const file of files) {
    if (!file.mimeType.toLowerCase().startsWith("image/")) {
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
  if (value !== undefined && !isCents(value)) {
    throw new ConvexError(`${field} must be a non-negative safe integer`);
  }
}
export function buildModerationStatePatch(args: {
  moderationStatus: ModerationStatus;
  moderationCategory?: string | undefined;
  moderationTaskId?: Id<"moderationTasks"> | undefined;
}) {
  return {
    moderationStatus: args.moderationStatus,
    moderationCategory: args.moderationCategory,
    ...(Object.hasOwn(args, "moderationTaskId")
      ? { moderationTaskId: args.moderationTaskId }
      : {}),
  };
}
export async function claimCatalogImageFiles(
  ctx: Pick<MutationCtx, "db">,
  args: ClaimGatewayFileIdsArgs & { label: string },
): Promise<Array<Id<"_storage">>> {
  const { label, ...claimArgs } = args;
  const claimed = await claimGatewayFileIds(ctx, claimArgs);
  assertImageFileMimes(claimed, label);
  return claimed.map((file) => file.storageId);
}
export async function assertNoEventTypeReferences(
  ctx: Pick<QueryCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    rows: ReadonlyArray<{ eventTypeId: Id<"eventTypes"> }>;
    truncated: boolean;
    maxScan: number;
    label: "Material" | "Resource";
  },
): Promise<void> {
  if (args.truncated) {
    throw new ConvexError(
      `Too many event type references to validate ${args.label.toLowerCase()} deletion (max ${args.maxScan})`,
    );
  }
  for (const join of args.rows) {
    const eventType = await getEventTypeById(ctx, {
      organizationId: args.organizationId,
      eventTypeId: join.eventTypeId,
    });
    if (eventType) {
      throw new ConvexError(
        `${args.label} is referenced by an event type; remove the reference first.`,
      );
    }
  }
}
export async function loadBoundedOrgOccurrences(
  ctx: Pick<QueryCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    rangeStart: number;
    limit: number;
    overflowMessage: string;
    status?: "scheduled";
  },
): Promise<Array<Doc<"occurrences">>> {
  const scan = await listOccurrenceDocsByOrgWindow(ctx, {
    organizationId: args.organizationId,
    ...(args.status !== undefined ? { status: args.status } : {}),
    rangeStart: args.rangeStart,
    limit: args.limit,
  });
  if (scan.truncated) throw new ConvexError(args.overflowMessage);
  return scan.rows;
}
export function assertNoBlockingOccurrence(
  occurrences: ReadonlyArray<Doc<"occurrences">>,
  args: {
    now: number;
    label: "Material" | "Resource";
    matches: (occurrence: Doc<"occurrences">) => boolean;
  },
): void {
  if (
    occurrences.some(
      (o) => o.status !== "cancelled" && o.endsAt > args.now && args.matches(o),
    )
  ) {
    throw new ConvexError(
      `${args.label} is used by upcoming occurrences; cancel those first.`,
    );
  }
}
export async function writeCatalogAudit(
  ctx: Pick<MutationCtx, "db">,
  action: string,
  targetType: string,
  targetId: string,
  fields: {
    organizationId?: Id<"organizations">;
    actorProfileId?: Id<"userProfile">;
    details?: string;
  } = {},
): Promise<void> {
  await writeAudit(ctx, { action, targetType, targetId, ...fields });
}
