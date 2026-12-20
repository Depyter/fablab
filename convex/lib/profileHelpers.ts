// Helpers shared by rebuilt modules: suspension checks and strict
// files-gateway-only lookups. Legacy convex/helper.ts re-exports these until
// legacy modules are retired in Phase 7.4.
import { ConvexError } from "convex/values";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";

/** True when the profile is suspended and the ban has not expired. */
export function isSuspendedProfile(
  profile: { accountStatus?: string; banExpiresAt?: number },
  now: number = Date.now(),
): boolean {
  return (
    profile.accountStatus === "suspended" &&
    (profile.banExpiresAt === undefined || profile.banExpiresAt > now)
  );
}

export function assertNotSuspended(profile: {
  accountStatus?: string;
  banExpiresAt?: number;
}): void {
  if (isSuspendedProfile(profile)) {
    throw new ConvexError("Account suspended");
  }
}

type StorageLookupCtx = {
  db: Pick<QueryCtx, "db">["db"] | Pick<MutationCtx, "db">["db"];
};

/** True when the storage blob has a flagged files-gateway record. */
export async function isStorageFlagged(
  ctx: StorageLookupCtx,
  storageId: Id<"_storage">,
): Promise<boolean> {
  const record = await ctx.db
    .query("fileRecords")
    .withIndex("by_storage", (q) => q.eq("storageId", storageId))
    .first();
  if (!record) return false;
  return record.status === "flagged" || record.moderationStatus === "flagged";
}

/** Storage URL for a profile picture, or null when missing/flagged. */
export async function getSafeProfilePicUrl(
  ctx: StorageLookupCtx & {
    storage: Pick<QueryCtx, "storage">["storage"];
  },
  storageId: Id<"_storage"> | undefined,
): Promise<string | null> {
  if (!storageId) return null;
  const record = await ctx.db
    .query("fileRecords")
    .withIndex("by_storage", (q) => q.eq("storageId", storageId))
    .first();
  if (!record) return null;
  if (record.status === "flagged" || record.moderationStatus === "flagged") {
    return null;
  }
  return await ctx.storage.getUrl(storageId);
}
