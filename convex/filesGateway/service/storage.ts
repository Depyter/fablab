// Shared bounded by_storage sibling loading/classification for the files
// gateway. Every resolver validates the whole blob: any flagged sibling,
// ineligible sibling, or overflow past the per-storage cap fails closed.
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { compareByCreationAsc } from "../../lib/invariants";
import { isFileEligible } from "../moderationPolicy";

export const MAX_FILE_RECORDS_PER_STORAGE = 200;
export const FILE_RECORDS_FOR_STORAGE_LABEL = "File records for storage blob";

type StorageCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;

export function isFlaggedFileRecord(
  record: Pick<Doc<"fileRecords">, "status" | "moderationStatus">,
): boolean {
  return record.status === "flagged" || record.moderationStatus === "flagged";
}

/**
 * Load every gateway record bound to one storage blob, capped at
 * `MAX_FILE_RECORDS_PER_STORAGE`. Returns `null` when the blob has no gateway
 * binding or exceeds the cap (fail closed). Sorted oldest first.
 */
export async function loadStorageSiblings(
  ctx: StorageCtx,
  storageId: Id<"_storage">,
): Promise<Array<Doc<"fileRecords">> | null> {
  const records = await ctx.db
    .query("fileRecords")
    .withIndex("by_storage", (q) => q.eq("storageId", storageId))
    .take(MAX_FILE_RECORDS_PER_STORAGE + 1);
  if (records.length === 0 || records.length > MAX_FILE_RECORDS_PER_STORAGE) {
    return null;
  }
  return [...records].sort(compareByCreationAsc);
}

interface StorageSiblingClassification {
  hasFlagged: boolean;
  hasIneligible: boolean;
  allEligible: boolean;
  firstIneligible: Doc<"fileRecords"> | null;
}

/** Pure classification of loaded storage siblings (no storage I/O). */
export function classifyStorageSiblings(
  records: ReadonlyArray<Doc<"fileRecords">>,
): StorageSiblingClassification {
  let hasFlagged = false;
  let firstIneligible: Doc<"fileRecords"> | null = null;
  for (const record of records) {
    if (isFlaggedFileRecord(record)) {
      hasFlagged = true;
    }
    if (firstIneligible === null && !isFileEligible(record)) {
      firstIneligible = record;
    }
  }
  return {
    hasFlagged,
    hasIneligible: firstIneligible !== null,
    allEligible: firstIneligible === null,
    firstIneligible,
  };
}
