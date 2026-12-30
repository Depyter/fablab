// DEV ONLY holistic dummy data seeder. Fails closed unless VITE_ENV is
// development, the deployment is not prod, ENABLE_DUMMY_SEEDER=true, and the
// caller is an owner or platform admin. Never run against production.
import { ConvexError } from "convex/values";
import { zonedDayBounds } from "../../shared/zonedTime";
import type { DataModel, Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { writeAudit } from "../lib/audit";
import {
  type Actor,
  actorIsOwner,
  actorIsPlatformAdmin,
  authzMutation,
  requireOrganization,
} from "../lib/authz";
import { getDummySeederDisabledReasons } from "../lib/config";

const HOUR = 3_600_000;
const MINUTE = 60_000;
const DUMMY_IMAGE_MIME = "image/svg+xml";
function dummyImageSvg(
  title: string,
  caption: string,
  accent: string,
  background: string,
): string {
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" width="960" height="600" viewBox="0 0 960 600">',
    `<rect width="960" height="600" fill="${background}"/>`,
    `<circle cx="816" cy="116" r="148" fill="${accent}" opacity="0.16"/>`,
    `<circle cx="120" cy="520" r="190" fill="${accent}" opacity="0.10"/>`,
    `<rect x="48" y="48" width="864" height="504" rx="28" fill="none" stroke="${accent}" stroke-width="6" stroke-dasharray="18 12"/>`,
    `<text x="480" y="292" text-anchor="middle" font-family="Inter, Arial, sans-serif" font-size="48" font-weight="700" fill="#1c1930">${title}</text>`,
    `<text x="480" y="348" text-anchor="middle" font-family="Inter, Arial, sans-serif" font-size="24" fill="${accent}">${caption}</text>`,
    "</svg>",
  ].join("");
}
function requireDevOnly(): void {
  const problems = getDummySeederDisabledReasons();
  if (problems.length > 0) {
    throw new ConvexError(
      `Dummy data seeder is disabled: ${problems.join("; ")}`,
    );
  }
}
function requireOwnerOrPlatformAdmin(actor: Actor): void {
  if (!actorIsOwner(actor) && !actorIsPlatformAdmin(actor)) {
    throw new ConvexError("Forbidden: insufficient-role");
  }
}
function requireFixture<T>(value: T | undefined, label: string): T {
  if (value === undefined) {
    throw new ConvexError(`Dummy data fixture missing: ${label}`);
  }
  return value;
}
function parseRows(text: string): Array<Array<string>> {
  return text
    .trim()
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => line.split("|").map((part) => part.trim()));
}
function cell(row: ReadonlyArray<string>, index: number): string {
  const value = row[index];
  if (value === undefined) {
    throw new ConvexError(`Dummy data fixture missing field ${index}`);
  }
  return value;
}
function num(row: ReadonlyArray<string>, index: number): number {
  const value = Number(cell(row, index));
  if (!Number.isFinite(value)) {
    throw new ConvexError(`Dummy data fixture field ${index} is not numeric`);
  }
  return value;
}
type TableNames = keyof DataModel;
async function deleteDocs<TableName extends TableNames>(
  ctx: MutationCtx,
  table: TableName,
  docs: ReadonlyArray<Doc<TableName>>,
): Promise<number> {
  for (const doc of docs) await ctx.db.delete(table, doc._id);
  return docs.length;
}
function addCount(
  counts: Record<string, number>,
  key: string,
  count: number,
): void {
  counts[key] = (counts[key] ?? 0) + count;
}
async function deleteAndCount<TableName extends TableNames>(
  ctx: MutationCtx,
  counts: Record<string, number>,
  table: TableName,
  docs: ReadonlyArray<Doc<TableName>>,
): Promise<number> {
  const count = await deleteDocs(ctx, table, docs);
  addCount(counts, table, count);
  return count;
}
const PROFILE_REF_TABLES =
  "memberships:userProfileId invitations:invitedBy,acceptedBy auditEvents:actorProfileId registrations:participantProfileId eventFeedback:participantProfileId stockMovements:actorProfileId fileRecords:uploadedBy bookings:participantProfileId,assignedStaffProfileId,createdByProfileId payments:recordedBy paymentIntents:createdBy commsConversations:createdBy commsMembers:userProfileId commsThreads:createdBy commsMessages:senderProfileId commsReads:userProfileId commsPresence:userProfileId commsAnnouncements:sentBy notificationTemplates:updatedBy notificationSettings:updatedBy notifications:recipientProfileId reminders:recipientProfileId notificationPreferences:userProfileId"
    .split(" ")
    .map((entry) => {
      const [table, fields] = entry.split(":");
      return {
        table: requireFixture(table, "profile ref table") as TableNames,
        fields: requireFixture(fields, "profile ref fields").split(","),
      };
    });
async function collectReferencedProfileIds(
  ctx: MutationCtx,
): Promise<Set<Id<"userProfile">>> {
  const referenced = new Set<Id<"userProfile">>();
  for (const { table, fields } of PROFILE_REF_TABLES) {
    for (const row of await ctx.db.query(table).collect()) {
      for (const field of fields) {
        const value: unknown = Reflect.get(row, field);
        if (typeof value === "string") {
          referenced.add(value as Id<"userProfile">);
        }
      }
    }
  }
  return referenced;
}
async function collectWhere(
  ctx: MutationCtx,
  table: TableNames,
  index: string,
  field: string,
  value: unknown,
  field2?: string,
  value2?: unknown,
): Promise<Array<Doc<TableNames>>> {
  return await ctx.db
    .query(table)
    .withIndex(index as never, (q) => {
      const base = q.eq(field as never, value as never);
      return field2 === undefined
        ? base
        : base.eq(field2 as never, value2 as never);
    })
    .collect();
}
async function wipeOrganizationData(
  ctx: MutationCtx,
  organizationId: Id<"organizations">,
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const org = organizationId;
  const del = async (
    table: TableNames,
    docs: ReadonlyArray<Doc<TableNames>>,
  ): Promise<void> => {
    await deleteAndCount<TableNames>(ctx, counts, table, docs);
  };
  const wipe = async (
    table: TableNames,
    index: string,
    field: string,
    value: unknown,
    field2?: string,
    value2?: unknown,
  ): Promise<void> => {
    await del(
      table,
      await collectWhere(ctx, table, index, field, value, field2, value2),
    );
  };
  const wipeStatuses = async (
    table: TableNames,
    statuses: ReadonlyArray<string>,
  ): Promise<void> => {
    for (const status of statuses) {
      await wipe(
        table,
        "by_org_status",
        "organizationId",
        org,
        "status",
        status,
      );
    }
  };
  const findOrg = (table: TableNames, index: string) =>
    collectWhere(ctx, table, index, "organizationId", org);
  const findRel = (
    table: TableNames,
    index: string,
    field: string,
    value: unknown,
  ) => collectWhere(ctx, table, index, field, value);
  // Comms (deepest first, via conversations).
  const conversations = await findOrg("commsConversations", "by_org_activity");
  for (const conversation of conversations) {
    const threads = await findRel(
      "commsThreads",
      "by_conversation",
      "conversationId",
      conversation._id,
    );
    for (const thread of threads) {
      await wipe("commsReads", "by_thread_user", "threadId", thread._id);
      await wipe("commsMessages", "by_thread", "threadId", thread._id);
    }
    await del("commsThreads", threads);
    await wipe(
      "commsPresence",
      "by_conversation_user",
      "conversationId",
      conversation._id,
    );
    await wipe(
      "commsMembers",
      "by_conversation_user",
      "conversationId",
      conversation._id,
    );
  }
  await del("commsConversations", conversations);
  await wipe("commsMessages", "by_org_idempotency", "organizationId", org);
  // Bookings' children, then bookings/lines.
  const lines = await findOrg("bookingLines", "by_org_start");
  for (const line of lines) {
    await wipe("bookingMaterials", "by_line", "bookingLineId", line._id);
  }
  await del("bookingLines", lines);
  const bookings = await findOrg("bookings", "by_org_status");
  for (const booking of bookings) {
    await wipe("payments", "by_booking", "bookingId", booking._id);
    await wipe("paymentIntents", "by_booking", "bookingId", booking._id);
  }
  await del("bookings", bookings);
  // Money/platform rows.
  await wipe("domainEvents", "by_org", "organizationId", org);
  const notifications = await findOrg("notifications", "by_org_created");
  for (const notification of notifications) {
    await wipe(
      "notificationDeliveries",
      "by_notification",
      "notificationId",
      notification._id,
    );
  }
  await del("notifications", notifications);
  await wipe("reminders", "by_org_created", "organizationId", org);
  await wipe("webhookDeliveries", "by_org", "organizationId", org);
  await wipe("webhookEndpoints", "by_org", "organizationId", org);
  // moderationTasks has no by_org_status index, so page per status with a
  // creation-time keyset cursor over by_status (bounded batches, no
  // collect) and filter by org inside each page. Paging past other-org rows
  // keeps >500 foreign tasks of one status from starving this org's tasks
  // behind a fixed take() cap. Every schema status is included (notably
  // "skipped", which terminal-task retention also sweeps).
  const MODERATION_TASK_PAGE_SIZE = 500;
  for (const status of [
    "pending",
    "clean",
    "flagged",
    "failed",
    "skipped",
    "superseded",
  ] as const) {
    let cursor: { creationTime: number; id: Id<"moderationTasks"> } | null =
      null;
    for (;;) {
      const raw = await ctx.db
        .query("moderationTasks")
        .withIndex("by_status", (q) => {
          const base = q.eq("status", status);
          return cursor !== null
            ? base.gte("_creationTime", cursor.creationTime)
            : base;
        })
        .order("asc")
        // Keyset cursor tie-break skips same-key rows after the cursor; the
        // index range already seeks to the cursor key.
        // eslint-disable-next-line @convex-dev/no-filter-in-query
        .filter((q) => {
          if (cursor === null) return true;
          return q.or(
            q.gt(q.field("_creationTime"), cursor.creationTime),
            q.and(
              q.eq(q.field("_creationTime"), cursor.creationTime),
              q.gt(q.field("_id"), cursor.id),
            ),
          );
        })
        .take(MODERATION_TASK_PAGE_SIZE + 1);
      const pageRows =
        raw.length > MODERATION_TASK_PAGE_SIZE
          ? raw.slice(0, MODERATION_TASK_PAGE_SIZE)
          : raw;
      await del(
        "moderationTasks",
        pageRows.filter((task) => task.organizationId === org),
      );
      if (raw.length <= MODERATION_TASK_PAGE_SIZE) break;
      const last = pageRows[pageRows.length - 1];
      if (last === undefined) break;
      cursor = { creationTime: last._creationTime, id: last._id };
    }
  }
  await wipe("auditEvents", "by_org", "organizationId", org);
  // Files (rows + blobs).
  const files = (await findOrg("fileRecords", "by_org")) as Array<
    Doc<"fileRecords">
  >;
  const removedFileIds = new Set<Id<"fileRecords">>(
    files.map((file) => file._id),
  );
  const fileClaimsToDelete = new Map<Id<"fileClaims">, Doc<"fileClaims">>();
  for (const file of files) {
    const claims = (await findRel(
      "fileClaims",
      "by_file",
      "fileId",
      file._id,
    )) as Array<Doc<"fileClaims">>;
    for (const claim of claims) fileClaimsToDelete.set(claim._id, claim);
  }
  const orgClaims = (await findOrg("fileClaims", "by_org")) as Array<
    Doc<"fileClaims">
  >;
  for (const claim of orgClaims) {
    if (fileClaimsToDelete.has(claim._id)) continue;
    if (removedFileIds.has(claim.fileId)) {
      fileClaimsToDelete.set(claim._id, claim);
      continue;
    }
    const claimFile = await ctx.db.get("fileRecords", claim.fileId);
    if (claimFile === null || claimFile.organizationId === org) {
      fileClaimsToDelete.set(claim._id, claim);
    }
  }
  await del("fileClaims", [...fileClaimsToDelete.values()]);
  const MAX_BLOB_SIBLING_SCAN = 200;
  for (const file of files) {
    const siblings = await ctx.db
      .query("fileRecords")
      .withIndex("by_storage", (q) => q.eq("storageId", file.storageId))
      .take(MAX_BLOB_SIBLING_SCAN + 1);
    if (
      siblings.length > MAX_BLOB_SIBLING_SCAN ||
      siblings.some((sibling) => sibling.organizationId !== org)
    ) {
      continue;
    }
    try {
      await ctx.storage.delete(file.storageId);
    } catch {
      // Blob already gone; row deletion below is what matters.
    }
  }
  await del("fileRecords", files);
  // Events / catalog.
  await wipe("stockMovements", "by_org", "organizationId", org);
  await wipeStatuses(
    "registrations",
    "registered waitlisted confirmed checkedIn attended cancelled noShow pendingApproval".split(
      " ",
    ),
  );
  await wipe("eventFeedback", "by_org", "organizationId", org);
  await del(
    "commsAnnouncements",
    (await ctx.db.query("commsAnnouncements").collect()).filter(
      (row) => row.organizationId === org,
    ),
  );
  await wipe("occurrences", "by_org_start", "organizationId", org);
  await wipeStatuses("eventSeries", "active completed cancelled".split(" "));
  const eventTypes = await findOrg("eventTypes", "by_org_status");
  for (const eventType of eventTypes) {
    await wipe("eventTypeResources", "by_type", "eventTypeId", eventType._id);
    await wipe("eventTypeMaterials", "by_type", "eventTypeId", eventType._id);
  }
  await del("eventTypes", eventTypes);
  const priceBooks = await findOrg("priceBooks", "by_org_status");
  for (const book of priceBooks) {
    await wipe("priceItems", "by_book", "priceBookId", book._id);
  }
  await del("priceBooks", priceBooks);
  await wipeStatuses(
    "catalogResources",
    "available unavailable maintenance".split(" "),
  );
  await wipe("catalogMaterials", "by_org_category", "organizationId", org);
  // Settings / templates / invitations.
  await wipe("notificationTemplates", "by_org_created", "organizationId", org);
  await wipe("notificationSettings", "by_org", "organizationId", org);
  await wipe("notificationPreferences", "by_org_user", "organizationId", org);
  await wipeStatuses(
    "invitations",
    "pending accepted revoked expired".split(" "),
  );
  // Dummy memberships + profiles only; real people are preserved.
  const candidateDummyProfileIds = new Set<Id<"userProfile">>();
  for (const role of ["owner", "admin", "staff", "member"] as const) {
    const rows = (await collectWhere(
      ctx,
      "memberships",
      "by_org_role",
      "organizationId",
      org,
      "role",
      role,
    )) as Array<Doc<"memberships">>;
    const dummyRows: Array<Doc<"memberships">> = [];
    for (const row of rows) {
      const profile = await ctx.db.get("userProfile", row.userProfileId);
      if (profile?.userId.startsWith("dummy-")) {
        candidateDummyProfileIds.add(profile._id);
        dummyRows.push(row);
      }
    }
    await del("memberships", dummyRows);
  }
  // uploadIntents has no org/uploader index; page the status index with a
  // (createdAt, _creationTime, _id) keyset cursor and delete org-tagged rows
  // plus untagged rows owned by candidate dummy profiles before those profiles
  // disappear.
  const UPLOAD_INTENT_PAGE_SIZE = 500;
  for (const status of ["pending", "tracked", "rejected", "expired"] as const) {
    let cursor: {
      createdAt: number;
      creationTime: number;
      id: Id<"uploadIntents">;
    } | null = null;
    for (;;) {
      const raw = await ctx.db
        .query("uploadIntents")
        .withIndex("by_status_createdAt", (q) => {
          const base = q.eq("status", status);
          return cursor !== null
            ? base.gte("createdAt", cursor.createdAt)
            : base;
        })
        .order("asc")
        // eslint-disable-next-line @convex-dev/no-filter-in-query
        .filter((q) => {
          if (cursor === null) return true;
          return q.or(
            q.gt(q.field("createdAt"), cursor.createdAt),
            q.and(
              q.eq(q.field("createdAt"), cursor.createdAt),
              q.gt(q.field("_creationTime"), cursor.creationTime),
            ),
            q.and(
              q.eq(q.field("createdAt"), cursor.createdAt),
              q.eq(q.field("_creationTime"), cursor.creationTime),
              q.gt(q.field("_id"), cursor.id),
            ),
          );
        })
        .take(UPLOAD_INTENT_PAGE_SIZE + 1);
      const pageRows =
        raw.length > UPLOAD_INTENT_PAGE_SIZE
          ? raw.slice(0, UPLOAD_INTENT_PAGE_SIZE)
          : raw;
      await del(
        "uploadIntents",
        pageRows.filter(
          (intent) =>
            intent.organizationId === org ||
            (intent.organizationId === undefined &&
              candidateDummyProfileIds.has(intent.uploadedBy)),
        ),
      );
      if (raw.length <= UPLOAD_INTENT_PAGE_SIZE) break;
      const last = pageRows[pageRows.length - 1];
      if (last === undefined) break;
      cursor = {
        createdAt: last.createdAt,
        creationTime: last._creationTime,
        id: last._id,
      };
    }
  }
  const referencedProfileIds =
    candidateDummyProfileIds.size > 0
      ? await collectReferencedProfileIds(ctx)
      : new Set<Id<"userProfile">>();
  let deletedProfiles = 0;
  for (const profileId of candidateDummyProfileIds) {
    if (referencedProfileIds.has(profileId)) continue;
    await ctx.db.delete("userProfile", profileId);
    deletedProfiles++;
  }
  counts.userProfile = deletedProfiles;
  return counts;
}
async function ensureProfile(
  ctx: MutationCtx,
  subject: string,
  name: string,
  email: string,
): Promise<Id<"userProfile">> {
  const existing = await ctx.db
    .query("userProfile")
    .withIndex("by_userId", (q) => q.eq("userId", subject))
    .first();
  if (existing) return existing._id;
  return await ctx.db.insert("userProfile", {
    userId: subject,
    email,
    name,
    privileges: [],
    platformAdmin: false,
    accountStatus: "active",
  });
}
export const clearDummyData = authzMutation({
  args: {},
  handler: async (ctx) => {
    requireDevOnly();
    const org = requireOrganization(ctx.actor);
    requireOwnerOrPlatformAdmin(ctx.actor);
    const deleted = await wipeOrganizationData(ctx, org._id);
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "dummyData.cleared",
      targetType: "organization",
      targetId: org._id,
      details: JSON.stringify({ deleted }),
    });
    return { organizationId: org._id, deleted };
  },
});
interface SeedBase {
  organizationId: Id<"organizations">;
  timeZone: string;
  now: number;
  actorId: Id<"userProfile">;
  at: (dayOffset: number, hour: number, minute?: number) => number;
}
interface SeedPeople {
  priyaId: Id<"userProfile">;
  mayaId: Id<"userProfile">;
  joseId: Id<"userProfile">;
  anaId: Id<"userProfile">;
}
interface SeedCatalog {
  resourceIds: Record<string, Id<"catalogResources">>;
  materialIds: Record<string, Id<"catalogMaterials">>;
  resourceCount: number;
  materialCount: number;
}
interface SeedServices {
  serviceIds: Record<string, Id<"eventTypes">>;
  serviceCapacityBySlug: Map<string, number>;
  serviceCount: number;
}
interface SeedEvents {
  occ3dToday: Id<"occurrences">;
  occLaserTomorrow: Id<"occurrences">;
  occurrenceIds: Array<Id<"occurrences">>;
  registrationIds: Array<Id<"registrations">>;
}
interface SeedFiles {
  projectPhotoStorageId: Id<"_storage">;
  trophyDetailStorageId: Id<"_storage">;
  signageProofStorageId: Id<"_storage">;
  mugMockupStorageId: Id<"_storage">;
  laserSampleStorageId: Id<"_storage">;
  gcashReceiptStorageId: Id<"_storage">;
}
interface SeedBookings {
  bookingIds: Array<Id<"bookings">>;
  bPending: Id<"bookings">;
  bEvent: Id<"bookings">;
  cancelledBookingId: Id<"bookings">;
  reminderBookingStartsAt: number;
}
async function seedPeople(
  ctx: MutationCtx,
  base: SeedBase,
): Promise<SeedPeople> {
  const ids: Array<Id<"userProfile">> = [];
  for (const row of parseRows(`
dummy-staff-priya|Priya Nair|priya.nair@dummy.example
dummy-member-maya|Maya Reyes|maya.reyes@dummy.example
dummy-member-jose|Jose Santos|jose.santos@dummy.example
dummy-member-ana|Ana Lim|ana.lim@dummy.example
`)) {
    ids.push(
      await ensureProfile(ctx, cell(row, 0), cell(row, 1), cell(row, 2)),
    );
  }
  const priyaId = requireFixture(ids[0], "priya");
  const mayaId = requireFixture(ids[1], "maya");
  const joseId = requireFixture(ids[2], "jose");
  const anaId = requireFixture(ids[3], "ana");
  for (const [profileId, role] of [
    [priyaId, "staff"],
    [mayaId, "member"],
    [joseId, "member"],
    [anaId, "member"],
  ] as const) {
    await ctx.db.insert("memberships", {
      organizationId: base.organizationId,
      userProfileId: profileId,
      role,
      status: "active",
    });
  }
  await ctx.db.insert("invitations", {
    organizationId: base.organizationId,
    email: "new.maker@dummy.example",
    role: "member",
    invitedBy: base.actorId,
    status: "pending",
    expiresAt: base.now + 7 * 86_400_000,
  });
  return { priyaId, mayaId, joseId, anaId };
}
async function seedCatalog(
  ctx: MutationCtx,
  base: SeedBase,
): Promise<SeedCatalog> {
  const resourceIds: Record<string, Id<"catalogResources">> = {};
  const resourceRows = parseRows(`
Laser Cutter 80W|Machine|Laser|CO2 laser cutter for sheet goods.|available|1
3D Printer Ender|Machine|3D Printer|FDM 3D printer, PLA only.|available|2
Vinyl Cutter|Machine|Cutter|Vinyl cutter for stickers and shirts.|maintenance|1
Descomm Room|Room|Workspace|Small group workspace, seats 8.|available|1
`);
  for (const row of resourceRows) {
    const name = cell(row, 0);
    resourceIds[name] = await ctx.db.insert("catalogResources", {
      organizationId: base.organizationId,
      name,
      category: cell(row, 1),
      type: cell(row, 2),
      description: cell(row, 3),
      status: cell(row, 4) as "available" | "maintenance",
      quantityTotal: num(row, 5),
      imageFileIds: [],
      moderationStatus: "clean",
    });
  }
  const materialIds: Record<string, Id<"catalogMaterials">> = {};
  const materialRows = parseRows(`
PLA Red Filament|Filament|g|250000|50000|200|150
Polywood Sheet 3mm|Sheet Goods|sheet|12000|3000|85000|60000
Acrylic Sheet Clear|Sheet Goods|sheet|2000|4000|120000|90000
Cotton Fabric|Textiles|m|15000|5000|45000|30000
`);
  for (const row of materialRows) {
    const name = cell(row, 0);
    const materialId = await ctx.db.insert("catalogMaterials", {
      organizationId: base.organizationId,
      name,
      category: cell(row, 1),
      unit: cell(row, 2),
      currentStockMilli: num(row, 3),
      reorderThresholdMilli: num(row, 4),
      unitPriceCents: num(row, 5),
      costPerUnitCents: num(row, 6),
      moderationStatus: "clean",
    });
    materialIds[name] = materialId;
    await ctx.db.insert("stockMovements", {
      organizationId: base.organizationId,
      materialId,
      deltaMilli: num(row, 3),
      reason: "initial",
      actorProfileId: base.actorId,
      referenceId: "dummy-opening-stock",
    });
  }
  return {
    resourceIds,
    materialIds,
    resourceCount: resourceRows.length,
    materialCount: materialRows.length,
  };
}
async function seedServices(
  ctx: MutationCtx,
  base: SeedBase,
  catalog: SeedCatalog,
): Promise<SeedServices> {
  const serviceIds: Record<string, Id<"eventTypes">> = {};
  const serviceCapacityBySlug = new Map<string, number>();
  const serviceRows = parseRows(`
Laser Cutting|laser-cutting|Fabrication time on the CO2 laser cutter for your own sheet designs.|60|1|15000|1200|0
3D Printing|3d-printing|FDM print time on the Ender printers with staff setup help.|60|2|10000|800|0
Vinyl Cutting|vinyl-cutting|Cut vinyl decals and shirt transfers on the vinyl cutter.|45|1|8000|1500|0
Intro to Laser Cutting|intro-to-laser-cutting|Hands-on orientation: safety, file prep, and your first cut.|120|8|0|0|120000
Intro to 3D Printing|intro-to-3d-printing|Model, slice, and start your first print with staff guidance.|120|12|0|0|95000
Mug Glazing Workshop|mug-glazing-workshop|Glaze a pair of handmade mugs to take home.|90|10|0|0|75000
`);
  for (const row of serviceRows) {
    const name = cell(row, 0);
    const slug = cell(row, 1);
    const category = slug.startsWith("intro-");
    const isTime = num(row, 5) > 0;
    const capability = num(row, 4);
    const priceBookId = await ctx.db.insert("priceBooks", {
      organizationId: base.organizationId,
      name: `${name} price book`,
      currency: "PHP",
      version: 1,
      status: "active",
    });
    serviceCapacityBySlug.set(slug, capability);
    await ctx.db.insert("priceItems", {
      priceBookId,
      itemId: slug,
      kind: isTime ? "time" : "flat",
      amountCents: isTime ? undefined : num(row, 7),
      setupFeeCents: isTime ? num(row, 5) : undefined,
      timeRateCents: isTime ? num(row, 6) : undefined,
      unitName: isTime ? "minute" : undefined,
    });
    serviceIds[slug] = await ctx.db.insert("eventTypes", {
      organizationId: base.organizationId,
      name,
      slug,
      description: cell(row, 2),
      timeZone: base.timeZone,
      durationMinutes: num(row, 3),
      capacity: capability,
      visibility: "public",
      registrationMode:
        slug === "intro-to-laser-cutting" ? "approval" : undefined,
      recurrenceFreq: category ? "weekly" : undefined,
      priceBookId,
      status: "active",
      moderationStatus: "clean",
    });
  }
  const laserCutterId = requireFixture(
    catalog.resourceIds["Laser Cutter 80W"],
    "Laser Cutter 80W",
  );
  for (const slug of ["laser-cutting", "intro-to-laser-cutting"]) {
    await ctx.db.insert("eventTypeResources", {
      eventTypeId: requireFixture(serviceIds[slug], slug),
      resourceId: laserCutterId,
    });
  }
  await ctx.db.insert("eventTypeMaterials", {
    eventTypeId: requireFixture(serviceIds["laser-cutting"], "laser-cutting"),
    materialId: requireFixture(
      catalog.materialIds["Acrylic Sheet Clear"],
      "Acrylic Sheet Clear",
    ),
  });
  return {
    serviceIds,
    serviceCapacityBySlug,
    serviceCount: serviceRows.length,
  };
}
async function seedOccurrencesAndRegistrations(
  ctx: MutationCtx,
  base: SeedBase,
  args: { people: SeedPeople; services: SeedServices },
): Promise<SeedEvents> {
  const { mayaId, joseId, anaId } = args.people;
  const { serviceIds, serviceCapacityBySlug } = args.services;
  const occurrenceIds: Array<Id<"occurrences">> = [];
  const registrationIds: Array<Id<"registrations">> = [];
  const occByKey = new Map<string, Id<"occurrences">>();
  const eventTypeByOcc = new Map<string, Id<"eventTypes">>();
  const timeAt = (day: number, hhmm: number): number =>
    base.at(day, Math.floor(hhmm / 100), hhmm % 100);
  const occRows = parseRows(`
laserToday|intro-to-laser-cutting|0|1000|1200|scheduled|3
3dToday|intro-to-3d-printing|0|1530|1700|scheduled|2
mugToday|mug-glazing-workshop|0|1300|1430|scheduled|1
laserTomorrow|intro-to-laser-cutting|1|1000|1200|scheduled|1
future3d|intro-to-3d-printing|3|1530|1700|scheduled|0
mugYesterday|mug-glazing-workshop|-1|1300|1430|completed|6
`);
  for (const row of occRows) {
    const key = cell(row, 0);
    const slug = cell(row, 1);
    const eventTypeId = requireFixture(serviceIds[slug], `service ${slug}`);
    const startsAt = timeAt(num(row, 2), num(row, 3));
    const endsAt = timeAt(num(row, 2), num(row, 4));
    const seriesId = await ctx.db.insert("eventSeries", {
      organizationId: base.organizationId,
      eventTypeId,
      firstStartTime: startsAt,
      firstEndTime: endsAt,
      status: "active",
    });
    const occurrenceId = await ctx.db.insert("occurrences", {
      organizationId: base.organizationId,
      eventSeriesId: seriesId,
      eventTypeId,
      startsAt,
      endsAt,
      capacity: requireFixture(
        serviceCapacityBySlug.get(slug),
        `capacity for ${slug}`,
      ),
      registeredCount: num(row, 6),
      status: cell(row, 5) as "scheduled" | "completed",
      resourceIds: [],
      materialIds: [],
    });
    occurrenceIds.push(occurrenceId);
    occByKey.set(key, occurrenceId);
    eventTypeByOcc.set(key, eventTypeId);
  }
  const peopleByKey: Record<string, Id<"userProfile">> = {
    maya: mayaId,
    jose: joseId,
    ana: anaId,
  };
  const regRows = parseRows(`
laserToday|maya|confirmed
laserToday|jose|checkedIn
laserToday|ana|registered
3dToday|jose|confirmed
3dToday|maya|registered
mugToday|ana|confirmed
laserTomorrow|maya|pendingApproval
laserTomorrow|ana|waitlisted
`);
  for (const row of regRows) {
    const occurrenceKey = cell(row, 0);
    registrationIds.push(
      await ctx.db.insert("registrations", {
        organizationId: base.organizationId,
        occurrenceId: requireFixture(
          occByKey.get(occurrenceKey),
          occurrenceKey,
        ),
        eventTypeId: requireFixture(
          eventTypeByOcc.get(occurrenceKey),
          occurrenceKey,
        ),
        participantProfileId: requireFixture(
          peopleByKey[cell(row, 1)],
          cell(row, 1),
        ),
        status: cell(row, 2) as
          | "registered"
          | "confirmed"
          | "checkedIn"
          | "waitlisted"
          | "pendingApproval",
      }),
    );
  }
  return {
    occ3dToday: requireFixture(occByKey.get("3dToday"), "3dToday"),
    occLaserTomorrow: requireFixture(
      occByKey.get("laserTomorrow"),
      "laserTomorrow",
    ),
    occurrenceIds,
    registrationIds,
  };
}
async function seedFiles(
  ctx: MutationCtx,
  base: SeedBase,
  people: SeedPeople,
): Promise<SeedFiles> {
  const store = async (spec: string): Promise<Id<"_storage">> => {
    const p = spec.split("|");
    return await ctx.storage.store(
      new Blob(
        [dummyImageSvg(cell(p, 0), cell(p, 1), cell(p, 2), cell(p, 3))],
        { type: DUMMY_IMAGE_MIME },
      ),
    );
  };
  await ctx.db.insert("fileRecords", {
    organizationId: base.organizationId,
    storageId: await store("Flagged Upload|Held by moderation|#9d1a58|#fceef4"),
    originalName: "wallpaper-suspicious.svg",
    mimeType: DUMMY_IMAGE_MIME,
    status: "flagged",
    moderationStatus: "flagged",
    moderationCategories: "spam",
    uploadedBy: people.mayaId,
  });
  await ctx.db.insert("fileRecords", {
    organizationId: base.organizationId,
    storageId: await store("Receipt Scan|Awaiting moderation|#ebaa57|#fff8ec"),
    originalName: "receipt-scan.svg",
    mimeType: DUMMY_IMAGE_MIME,
    status: "pending",
    moderationStatus: "pending",
    uploadedBy: people.joseId,
  });
  const ids: Record<string, Id<"_storage">> = {};
  for (const row of parseRows(`
projectPhoto|Acrylic Trophies|Laser cut · engraved · finished|#0fa896|#f0fbf8
trophyDetail|Engraving Detail|Close-up for approval|#9d1a58|#fdf2f7
signageProof|Signage Plates|Vector proof · 3 mm polywood|#ebaa57|#fff8ec
mugMockup|Laser Mug Wrap|Customer reference artwork|#534ab7|#f4f2ff
laserSample|Laser Cut Sample|Finished cut · acrylic|#0fa896|#f1fbf9
gcashReceipt|GCash Receipt|Ref DUMMY-PAY-SEG2 · PHP 1,480.00|#9d1a58|#fdf4f8
`)) {
    ids[cell(row, 0)] = await store(row.slice(1).join("|"));
  }
  const id = (key: string): Id<"_storage"> =>
    requireFixture(ids[key], `storage ${key}`);
  return {
    projectPhotoStorageId: id("projectPhoto"),
    trophyDetailStorageId: id("trophyDetail"),
    signageProofStorageId: id("signageProof"),
    mugMockupStorageId: id("mugMockup"),
    laserSampleStorageId: id("laserSample"),
    gcashReceiptStorageId: id("gcashReceipt"),
  };
}
async function seedBookings(
  ctx: MutationCtx,
  base: SeedBase,
  args: {
    people: SeedPeople;
    services: SeedServices;
    catalog: SeedCatalog;
    events: SeedEvents;
    files: SeedFiles;
  },
): Promise<SeedBookings> {
  const { mayaId, joseId, anaId, priyaId } = args.people;
  const people: Record<string, Id<"userProfile">> = {
    actor: base.actorId,
    priya: priyaId,
    maya: mayaId,
    jose: joseId,
    ana: anaId,
  };
  const storageIds: Record<string, Id<"_storage">> = {
    projectPhoto: args.files.projectPhotoStorageId,
    trophyDetail: args.files.trophyDetailStorageId,
    signageProof: args.files.signageProofStorageId,
    mugMockup: args.files.mugMockupStorageId,
    laserSample: args.files.laserSampleStorageId,
    gcashReceipt: args.files.gcashReceiptStorageId,
  };
  const occurrences: Record<string, Id<"occurrences">> = {
    "3dToday": args.events.occ3dToday,
  };
  const bookingIds: Array<Id<"bookings">> = [];
  // title|kind|slug|participant|staff|status|total|paid|day|startHHMM|endHHMM|resource|occ|material|attachments
  for (const row of parseRows(`
Early bird laser cut|service_job|laser-cutting|jose|actor|completed|87000|87000|0|800|900|Laser Cutter 80W|-|Acrylic Sheet Clear|laserSample:laser-cut-sample.svg
Laser mug set|service_job|laser-cutting|maya|-|pending|125000|0|0|900|1100|Laser Cutter 80W|-|-|mugMockup:mug-wrap-mockup.svg
Signage plates|service_job|laser-cutting|jose|-|approved|248000|100000|0|1030|1200|Laser Cutter 80W|-|Polywood Sheet 3mm|signageProof:signage-plates-proof.svg
Acrylic trophies|service_job|laser-cutting|maya|priya|approved|96000|96000|0|1300|1500|-|-|-|projectPhoto:acrylic-trophies-project.svg,trophyDetail:acrylic-trophies-detail.svg
Intro to 3D printing seat|event|intro-to-3d-printing|jose|-|approved|95000|95000|0|1530|1700|-|3dToday|-|-
3D printer Ender session|resource_booking|3d-printing|maya|-|claimed|30000|30000|0|1600|1730|3D Printer Ender|-|-|-
Future signage job|service_job|laser-cutting|ana|-|pending|64000|0|1|1000|1100|-|-|-|-
Wooden name plates|service_job|laser-cutting|ana|priya|paid|72000|72000|2|1400|1600|-|-|-|-
Cancelled practice cut|service_job|laser-cutting|jose|-|cancelled|15000|0|-1|1100|1200|-|-|-|-
`)) {
    const title = cell(row, 0);
    const participantProfileId = requireFixture(
      people[cell(row, 3)],
      cell(row, 3),
    );
    const staffKey = cell(row, 4);
    const assignedStaffProfileId =
      staffKey === "-" ? undefined : requireFixture(people[staffKey], staffKey);
    const status = cell(row, 5) as
      | "pending"
      | "approved"
      | "claimed"
      | "completed"
      | "cancelled"
      | "paid";
    const startsAt = base.at(
      num(row, 8),
      Math.floor(num(row, 9) / 100),
      num(row, 9) % 100,
    );
    const endsAt = base.at(
      num(row, 8),
      Math.floor(num(row, 10) / 100),
      num(row, 10) % 100,
    );
    const resourceKey = cell(row, 11);
    const resourceId =
      resourceKey === "-"
        ? undefined
        : requireFixture(args.catalog.resourceIds[resourceKey], resourceKey);
    const occKey = cell(row, 12);
    const occurrenceId =
      occKey === "-" ? undefined : requireFixture(occurrences[occKey], occKey);
    const materialName = cell(row, 13) === "-" ? undefined : cell(row, 13);
    const attachRaw = cell(row, 14);
    const attachments =
      attachRaw === "-"
        ? []
        : attachRaw.split(",").map((spec) => {
            const [key, name] = spec.split(":");
            const safeKey = requireFixture(key, spec);
            return {
              storageId: requireFixture(storageIds[safeKey], safeKey),
              name: requireFixture(name, spec),
            };
          });
    const bookingId = await ctx.db.insert("bookings", {
      organizationId: base.organizationId,
      kind: cell(row, 1) as "service_job" | "event" | "resource_booking",
      eventTypeId: args.services.serviceIds[cell(row, 2)],
      occurrenceId,
      participantProfileId,
      assignedStaffProfileId,
      title,
      description: `Dummy booking: ${title}.`,
      notes: "",
      status,
      totalCents: num(row, 6),
      totalPaidCents: num(row, 7),
      stockAllocated: false,
      ...(status === "cancelled"
        ? { archivalDeadline: base.now + 24 * HOUR }
        : {}),
      attachmentFileIds: [],
    });
    bookingIds.push(bookingId);
    const attachmentFileIds: Array<Id<"fileRecords">> = [];
    for (const attachment of attachments) {
      attachmentFileIds.push(
        await ctx.db.insert("fileRecords", {
          organizationId: base.organizationId,
          storageId: attachment.storageId,
          originalName: attachment.name,
          mimeType: DUMMY_IMAGE_MIME,
          status: "claimed",
          moderationStatus: "clean",
          uploadedBy: participantProfileId,
          claimedByType: "booking",
          claimedById: bookingId,
        }),
      );
    }
    if (attachmentFileIds.length > 0) {
      await ctx.db.patch("bookings", bookingId, { attachmentFileIds });
    }
    const minutes = Math.round((endsAt - startsAt) / MINUTE);
    const lineId = await ctx.db.insert("bookingLines", {
      organizationId: base.organizationId,
      bookingId,
      itemId: cell(row, 2),
      description: title,
      startsAt,
      endsAt,
      resourceId,
      quantity: Math.max(1, minutes),
      setupFeeCents: 0,
      timeCostCents: num(row, 6),
      materialCostCents: 0,
      lineTotalCents: num(row, 6),
      rateCents: num(row, 6),
      unitName: "minute",
      durationMinutes: minutes,
    });
    if (materialName) {
      await ctx.db.insert("bookingMaterials", {
        organizationId: base.organizationId,
        bookingLineId: lineId,
        materialId: requireFixture(
          args.catalog.materialIds[materialName],
          materialName,
        ),
        quantityMilli: 2_000,
        unitPriceCents: 500,
        costPerUnitCents: 400,
        lineCostCents: 1_000,
      });
    }
  }
  const bId = (i: number): Id<"bookings"> =>
    requireFixture(bookingIds[i], `booking ${i}`);
  const bPending = bId(1);
  const bEvent = bId(4);
  let eventPaymentId: Id<"payments"> | undefined;
  // bookingIndex|amount|mode|reference|status|proofKey|recordedBy|proofNote
  for (const row of parseRows(`
2|100000|cash|DUMMY-CASH-1|recorded|-|actor|-
2|148000|gcash|DUMMY-PAY-SEG2|unverified|gcashReceipt|jose|-
4|95000|cash|DUMMY-EVENT-1|recorded|-|jose|-
0|500|other|DUMMY-VOID-1|void|-|actor|Duplicate entry (dummy)
`)) {
    const proofKey = cell(row, 5);
    const note = cell(row, 7);
    const reference = cell(row, 3);
    const paymentId = await ctx.db.insert("payments", {
      organizationId: base.organizationId,
      bookingId: bId(num(row, 0)),
      kind: "payment",
      amountCents: num(row, 1),
      mode: cell(row, 2) as "cash" | "gcash" | "other",
      reference,
      status: cell(row, 4) as "recorded" | "unverified" | "void",
      proofFileIds:
        proofKey === "-"
          ? []
          : [requireFixture(storageIds[proofKey], proofKey)],
      ...(note !== "-" ? { proofNote: note } : {}),
      recordedBy: requireFixture(people[cell(row, 6)], cell(row, 6)),
    });
    if (reference === "DUMMY-PAY-SEG2") {
      await ctx.db.insert("fileRecords", {
        organizationId: base.organizationId,
        storageId: args.files.gcashReceiptStorageId,
        originalName: "gcash-receipt.svg",
        mimeType: DUMMY_IMAGE_MIME,
        status: "claimed",
        moderationStatus: "clean",
        uploadedBy: joseId,
        claimedByType: "payment",
        claimedById: paymentId,
      });
    }
    if (reference === "DUMMY-EVENT-1") eventPaymentId = paymentId;
  }
  for (const row of parseRows(`
1|50000|requiresAction|maya|9|-
4|95000|succeeded|jose|-60|DUMMY-EVENT-1
`)) {
    const settledRef = cell(row, 5);
    await ctx.db.insert("paymentIntents", {
      organizationId: base.organizationId,
      bookingId: bId(num(row, 0)),
      provider: "stub",
      amountCents: num(row, 1),
      status: cell(row, 2) as "requiresAction" | "succeeded",
      createdBy: requireFixture(people[cell(row, 3)], cell(row, 3)),
      expiresAt: base.now + num(row, 4) * MINUTE,
      ...(settledRef === "-"
        ? {}
        : { settledPaymentId: requireFixture(eventPaymentId, settledRef) }),
    });
  }
  return {
    bookingIds,
    bPending,
    bEvent,
    cancelledBookingId: bId(8),
    reminderBookingStartsAt: base.at(0, 9),
  };
}
async function seedComms(
  ctx: MutationCtx,
  base: SeedBase,
  args: { people: SeedPeople; events: SeedEvents; bookings: SeedBookings },
): Promise<void> {
  const people: Record<string, Id<"userProfile">> = {
    actor: base.actorId,
    priya: args.people.priyaId,
    maya: args.people.mayaId,
    jose: args.people.joseId,
    ana: args.people.anaId,
  };
  const linkedBookings: Record<string, Id<"bookings">> = {
    pending: args.bookings.bPending,
    cancelled: args.bookings.cancelledBookingId,
  };
  const convByKey = new Map<string, Id<"commsConversations">>();
  // key|title|kind|visibility|createdBy|lastOffsetMin|linkedBooking|members
  for (const row of parseRows(`
lab|Lab Updates|channel|org|actor|-8|-|actor,priya,maya,jose,ana
front|Front desk|direct|private|actor|-160|-|actor,priya
booking|Booking: Laser mug set|linked|private|actor|-6|pending|actor,maya
cancelled|Booking: Cancelled practice cut|linked|private|actor|-1440|cancelled|actor,jose
`)) {
    const linked = cell(row, 6);
    const conversationId = await ctx.db.insert("commsConversations", {
      organizationId: base.organizationId,
      title: cell(row, 1),
      kind: cell(row, 2) as "channel" | "direct" | "linked",
      visibility: cell(row, 3) as "org" | "private",
      ...(linked === "-"
        ? {}
        : {
            linkedType: "booking" as const,
            linkedId: requireFixture(linkedBookings[linked], linked),
          }),
      createdBy: requireFixture(people[cell(row, 4)], cell(row, 4)),
      archived: false,
      lastMessageAt: base.now + num(row, 5) * MINUTE,
    });
    convByKey.set(cell(row, 0), conversationId);
    for (const key of cell(row, 7).split(",")) {
      await ctx.db.insert("commsMembers", {
        organizationId: base.organizationId,
        conversationId,
        userProfileId: requireFixture(people[key], key),
      });
    }
  }
  // threadKey|sender|content|offsetMin|marker
  const msgRows = parseRows(`
welcome|actor|Welcome! New laser and 3D printing workshops are open for booking this week.|-120|
welcome|maya|Excited for the intro laser session tomorrow — do we bring our own files?|-60|
welcome|priya|Yes, bring your design files on a USB drive. We will cover file prep in the session.|-30|
equipment|priya|The laser cutter chiller is topped up and ready for today’s bookings.|-22|
equipment|jose|Thanks! I’ll finish the acrylic trophies this afternoon.|-8|
old|priya|The old pricing notice has moved to the catalogue price books.|-7200|
frontdesk|priya|A walk-in student asked about the laser cutter tomorrow — do we have an open slot?|-180|
frontdesk|actor|Tomorrow morning is open. Point them to the intro workshop listing.|-160|
booking|-|Booking created: Laser mug set.|-120|system
booking|maya|Hi! Can I bring my own 3mm acrylic sheet for this job?|-25|
booking|maya|Here’s the label artwork and the jig model for reference.|-6|artwork
cancelled|-|Booking cancelled: Cancelled practice cut.|-1440|system
`);
  const threadByKey = new Map<string, Id<"commsThreads">>();
  const threadConv = new Map<string, Id<"commsConversations">>();
  // key|conv|title|createdBy|archived|lastOffsetMin
  for (const row of parseRows(`
welcome|lab|Welcome to the lab|actor|0|-30
equipment|lab|Equipment status|priya|0|-8
old|lab|Old announcements|actor|1|-7200
frontdesk|front|Walk-in requests|priya|0|-160
booking|booking|Updates|actor|0|-6
cancelled|cancelled|Updates|actor|0|-1440
`)) {
    const key = cell(row, 0);
    const convKey = cell(row, 1);
    const conversationId = requireFixture(convByKey.get(convKey), convKey);
    threadConv.set(key, conversationId);
    threadByKey.set(
      key,
      await ctx.db.insert("commsThreads", {
        organizationId: base.organizationId,
        conversationId,
        title: cell(row, 2),
        createdBy: requireFixture(people[cell(row, 3)], cell(row, 3)),
        archived: cell(row, 4) === "1",
        lastMessageAt: base.now + num(row, 5) * MINUTE,
        messageCount: msgRows.filter((m) => cell(m, 0) === key).length,
      }),
    );
  }
  let artworkMessageId: Id<"commsMessages"> | undefined;
  for (const row of msgRows) {
    const threadKey = cell(row, 0);
    const senderKey = cell(row, 1);
    const senderProfileId =
      senderKey === "-" ? null : requireFixture(people[senderKey], senderKey);
    const messageId = await ctx.db.insert("commsMessages", {
      organizationId: base.organizationId,
      conversationId: requireFixture(threadConv.get(threadKey), threadKey),
      threadId: requireFixture(threadByKey.get(threadKey), threadKey),
      senderKind:
        senderProfileId === null && row[4] !== "artwork" ? "system" : "user",
      ...(senderProfileId !== null ? { senderProfileId } : {}),
      content: cell(row, 2),
      moderationStatus: "clean",
      createdAt: base.now + num(row, 3) * MINUTE,
    });
    if (row[4] === "artwork") artworkMessageId = messageId;
  }
  const artworkId = requireFixture(artworkMessageId, "artwork message");
  const artworkStorageId = await ctx.storage.store(
    new Blob(
      [
        `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360"><rect width="640" height="360" fill="#f5f3ff"/><rect x="40" y="40" width="560" height="280" rx="18" fill="none" stroke="#6d28d9" stroke-width="6" stroke-dasharray="18 10"/><text x="320" y="185" text-anchor="middle" font-family="sans-serif" font-size="42" font-weight="700" fill="#3b0764">Maya · Mug Set</text><text x="320" y="235" text-anchor="middle" font-family="sans-serif" font-size="22" fill="#6d28d9">laser cut preview</text></svg>`,
      ],
      { type: "image/svg+xml" },
    ),
  );
  const artworkFileId = await ctx.db.insert("fileRecords", {
    organizationId: base.organizationId,
    storageId: artworkStorageId,
    originalName: "mug-label-preview.svg",
    mimeType: "image/svg+xml",
    status: "claimed",
    moderationStatus: "clean",
    uploadedBy: args.people.mayaId,
    claimedByType: "commsMessage",
    claimedById: artworkId,
  });
  const jigStorageId = await ctx.storage.store(
    new Blob(
      [
        [
          "solid jig",
          "  facet normal 0 0 1",
          "    outer loop",
          "      vertex 0 0 0",
          "      vertex 40 0 0",
          "      vertex 0 20 0",
          "    endloop",
          "  endfacet",
          "endsolid jig",
          "",
        ].join("\n"),
      ],
      { type: "model/stl" },
    ),
  );
  const jigFileId = await ctx.db.insert("fileRecords", {
    organizationId: base.organizationId,
    storageId: jigStorageId,
    originalName: "mug-jig.stl",
    mimeType: "model/stl",
    status: "claimed",
    moderationStatus: "clean",
    uploadedBy: args.people.mayaId,
    claimedByType: "commsMessage",
    claimedById: artworkId,
  });
  await ctx.db.patch("commsMessages", artworkId, {
    attachmentFileIds: [artworkFileId, jigFileId],
  });
  // threadKey|lastReadMessageCount|lastReadOffsetMin
  for (const row of parseRows(`
welcome|3|0
old|1|-5760
frontdesk|2|-150
booking|2|-20
cancelled|1|-1440
`)) {
    await ctx.db.insert("commsReads", {
      organizationId: base.organizationId,
      threadId: requireFixture(threadByKey.get(cell(row, 0)), cell(row, 0)),
      userProfileId: base.actorId,
      lastReadMessageCount: num(row, 1),
      lastReadAt: base.now + num(row, 2) * MINUTE,
    });
  }
  // profileKey|lastSeenOffsetMs
  for (const row of parseRows(`
priya|12000
maya|28000
`)) {
    await ctx.db.insert("commsPresence", {
      organizationId: base.organizationId,
      conversationId: requireFixture(convByKey.get("lab"), "lab"),
      userProfileId: requireFixture(people[cell(row, 0)], cell(row, 0)),
      lastSeenAt: base.now - num(row, 1),
      expiresAt: base.now + 12 * HOUR,
    });
  }
  await ctx.db.insert("commsAnnouncements", {
    organizationId: base.organizationId,
    occurrenceId: args.events.occLaserTomorrow,
    sentBy: base.actorId,
    title: "Tomorrow: Intro to Laser Cutting",
    message: "Please arrive 10 minutes early and bring your design files.",
  });
}
async function seedSettingsAndNotifications(
  ctx: MutationCtx,
  base: SeedBase,
  args: { people: SeedPeople; bookings: SeedBookings },
): Promise<void> {
  const { mayaId, joseId } = args.people;
  const { bPending, bEvent, reminderBookingStartsAt } = args.bookings;
  for (const row of parseRows(`
booking.created|email|Booking confirmed: {{title}}|Your booking {{title}} is confirmed. See you at the lab!
payment.recorded|inApp|Payment recorded|We recorded your payment of {{amount}}.
`)) {
    await ctx.db.insert("notificationTemplates", {
      organizationId: base.organizationId,
      key: cell(row, 0),
      channel: cell(row, 1) as "email" | "inApp",
      subjectTemplate: cell(row, 2),
      bodyTemplate: cell(row, 3),
      status: "active",
      updatedBy: base.actorId,
    });
  }
  await ctx.db.insert("notificationSettings", {
    organizationId: base.organizationId,
    quietHoursEnabled: false,
    quietHoursStartMinute: 22 * 60,
    quietHoursEndMinute: 7 * 60,
    reminderOffsetsMinutes: [1440, 120],
    updatedBy: base.actorId,
  });
  await ctx.db.insert("notificationPreferences", {
    organizationId: base.organizationId,
    userProfileId: mayaId,
    remindersOptOut: false,
    announcementsOptOut: true,
  });
  await ctx.db.insert("reminders", {
    organizationId: base.organizationId,
    recipientProfileId: mayaId,
    aggregateType: "booking",
    aggregateId: String(bPending),
    reminderKey: "booking.startsSoon",
    referenceTime: reminderBookingStartsAt,
    offsetMinutesBefore: 120,
    fireAt: reminderBookingStartsAt - 120 * MINUTE,
    channel: "email",
    status: "scheduled",
    idempotencyKey: "dummy-reminder-booking-1",
    context: "{}",
  });
  const people: Record<string, Id<"userProfile">> = {
    maya: mayaId,
    jose: joseId,
  };
  const aggregates: Record<string, Id<"bookings">> = {
    bEvent,
    bPending,
  };
  const notificationIds = new Map<string, Id<"notifications">>();
  // key|recipient|aggregate|subject|body|status|idempotency|fireOffset|nextOffset|attempts|sentOffset|lastError
  for (const row of parseRows(`
sent|jose|bEvent|Booking confirmed: Intro to 3D printing seat|Your seat is confirmed.|sent|dummy-notif-sent-1|-120|-120|1|-120|-
dead|maya|bPending|Booking received: Laser mug set|We received your booking request.|deadLetter|dummy-notif-dead-1|-60|0|5|-|Dummy downstream timeout (503)
`)) {
    const sentOffset = cell(row, 10);
    const lastError = cell(row, 11);
    const recipient = cell(row, 1);
    const aggregateKey = cell(row, 2);
    const id = await ctx.db.insert("notifications", {
      organizationId: base.organizationId,
      recipientProfileId: requireFixture(people[recipient], recipient),
      channel: "email",
      templateKey: "booking.created",
      eventType: "booking.created",
      aggregateType: "booking",
      aggregateId: String(
        requireFixture(aggregates[aggregateKey], aggregateKey),
      ),
      subject: cell(row, 3),
      body: cell(row, 4),
      payload: "{}",
      status: cell(row, 5) as "sent" | "deadLetter",
      idempotencyKey: cell(row, 6),
      fireAt: base.now + num(row, 7) * MINUTE,
      nextAttemptAt: base.now + num(row, 8) * MINUTE,
      attempts: num(row, 9),
      ...(sentOffset !== "-"
        ? { sentAt: base.now + num(row, 10) * MINUTE }
        : {}),
      ...(lastError !== "-" ? { lastError } : {}),
    });
    notificationIds.set(cell(row, 0), id);
  }
  // notificationKey|attempt|status|messageId|providerStatus|statusUpdatedOffset|error
  for (const row of parseRows(`
sent|1|sent|dummy-msg-1|delivered|-120|-
dead|5|failed|-|-|-|Dummy downstream timeout (503)
`)) {
    const key = cell(row, 0);
    const providerMessageId = cell(row, 3);
    const providerStatus = cell(row, 4);
    const statusUpdatedOffset = cell(row, 5);
    const error = cell(row, 6);
    await ctx.db.insert("notificationDeliveries", {
      organizationId: base.organizationId,
      notificationId: requireFixture(notificationIds.get(key), key),
      attempt: num(row, 1),
      provider: "resend",
      status: cell(row, 2) as "sent" | "failed",
      ...(providerMessageId !== "-" ? { providerMessageId } : {}),
      ...(providerStatus !== "-" ? { providerStatus } : {}),
      ...(statusUpdatedOffset !== "-"
        ? {
            providerStatusUpdatedAt: base.now + num(row, 5) * MINUTE,
          }
        : {}),
      ...(error !== "-" ? { error } : {}),
    });
  }
  await ctx.db.insert("domainEvents", {
    organizationId: base.organizationId,
    aggregateType: "booking",
    aggregateId: String(bPending),
    eventType: "booking.created",
    payload: "{}",
    consumedAt: base.now,
    attempts: 5,
    nextAttemptAt: base.now,
    lastError: "Dummy downstream timeout (503)",
    deadLetteredAt: base.now,
  });
}
async function seedWebhooks(ctx: MutationCtx, base: SeedBase): Promise<void> {
  const ordersEndpointId = await ctx.db.insert("webhookEndpoints", {
    organizationId: base.organizationId,
    url: "https://hooks.example.com/fablab/orders",
    description: "Orders system (dummy)",
    secret: "d".repeat(32),
    active: true,
    events: ["booking.created", "payment.recorded"],
  });
  await ctx.db.insert("webhookEndpoints", {
    organizationId: base.organizationId,
    url: "https://legacy.example.com/pos",
    description: "Legacy POS (dummy, disabled)",
    secret: "e".repeat(32),
    active: false,
    events: ["booking.created"],
  });
  await ctx.db.insert("webhookDeliveries", {
    organizationId: base.organizationId,
    endpointId: ordersEndpointId,
    eventId: "dummy-wh-failed-1",
    eventType: "booking.created",
    payload: "{}",
    status: "failed",
    attempts: 3,
    lastError: "Dummy downstream timeout (503)",
    nextAttemptAt: base.now,
  });
  await ctx.db.insert("webhookDeliveries", {
    organizationId: base.organizationId,
    endpointId: ordersEndpointId,
    eventId: "dummy-wh-delivered-1",
    eventType: "payment.recorded",
    payload: "{}",
    status: "delivered",
    attempts: 1,
    nextAttemptAt: base.now - HOUR,
  });
}
export const seedDummyData = authzMutation({
  args: {},
  handler: async (ctx) => {
    requireDevOnly();
    const org = requireOrganization(ctx.actor);
    requireOwnerOrPlatformAdmin(ctx.actor);
    const deleted = await wipeOrganizationData(ctx, org._id);
    const now = Date.now();
    const bounds = zonedDayBounds(org.timeZone, now);
    const base: SeedBase = {
      organizationId: org._id,
      timeZone: org.timeZone,
      now,
      actorId: ctx.actor.profile._id,
      at: (dayOffset, hour, minute = 0) =>
        bounds.startMs + dayOffset * 86_400_000 + hour * HOUR + minute * MINUTE,
    };
    const people = await seedPeople(ctx, base);
    const catalog = await seedCatalog(ctx, base);
    const services = await seedServices(ctx, base, catalog);
    const events = await seedOccurrencesAndRegistrations(ctx, base, {
      people,
      services,
    });
    const files = await seedFiles(ctx, base, people);
    const bookings = await seedBookings(ctx, base, {
      people,
      services,
      catalog,
      events,
      files,
    });
    await seedComms(ctx, base, { people, events, bookings });
    await seedSettingsAndNotifications(ctx, base, { people, bookings });
    await seedWebhooks(ctx, base);
    const seededFiles = await ctx.db
      .query("fileRecords")
      .withIndex("by_org", (q) => q.eq("organizationId", org._id))
      .collect();
    const created = {
      profiles: 4,
      services: services.serviceCount,
      resources: catalog.resourceCount,
      materials: catalog.materialCount,
      occurrences: events.occurrenceIds.length,
      registrations: events.registrationIds.length,
      bookings: bookings.bookingIds.length,
      files: seededFiles.length,
    };
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: base.actorId,
      action: "dummyData.seeded",
      targetType: "organization",
      targetId: org._id,
      details: JSON.stringify({ deleted, created }),
    });
    return {
      deleted,
      created,
      organizationId: org._id,
      timeZone: org.timeZone,
    };
  },
});
