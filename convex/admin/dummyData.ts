// DEV ONLY holistic dummy data seeder. `seedDummyData` wipes every
// org-scoped row in the caller's organization (plus dummy profiles and
// their memberships; real member profiles/auth are preserved) and then
// rebuilds a complete demo dataset: members, services + price books,
// workshops + occurrences + registrations, inventory + stock movements,
// bookings + lines + materials, payments + intents, files, deliveries,
// templates/settings, webhooks, announcements, and a comms channel.
// `clearDummyData` performs the wipe only (leaves the org empty).
//
// Safety: refuses to run unless VITE_ENV is exactly "development", the
// deployment is not prod, and the server-only ENABLE_DUMMY_SEEDER flag is
// exactly "true"; requires an owner or platform admin caller. Never run
// against a production deployment.
import { ConvexError } from "convex/values";
import { hasPlatformPrivilege } from "../../shared/policy";
import { zonedDayBounds } from "../../shared/zonedTime";
import type { DataModel, Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { writeAudit } from "../lib/audit";
import { type Actor, authzMutation, requireOrganization } from "../lib/authz";
import {
  getDummySeederConfig,
  getDummySeederDisabledReasons,
} from "../lib/config";

const HOUR = 3_600_000;
const MINUTE = 60_000;
const DUMMY_IMAGE_MIME = "image/svg+xml";

/** Valid SVG image bytes for dev-only dummy uploads (renders in <img>). */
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
  const problems = getDummySeederDisabledReasons(getDummySeederConfig());
  if (problems.length > 0) {
    throw new ConvexError(
      `Dummy data seeder is disabled: ${problems.join("; ")}`,
    );
  }
}

function requireOwnerOrPlatformAdmin(actor: Actor): void {
  if (hasPlatformPrivilege(actor.profile.privileges, "platform.admin")) {
    return;
  }
  if (actor.orgRole !== "owner") {
    throw new ConvexError("Forbidden: insufficient-role");
  }
}

function requireFixture<T>(value: T | undefined, label: string): T {
  if (value === undefined) {
    throw new ConvexError(`Dummy data fixture missing: ${label}`);
  }
  return value;
}

type TableNames = keyof DataModel;

async function deleteDocs<TableName extends TableNames>(
  ctx: MutationCtx,
  table: TableName,
  docs: ReadonlyArray<Doc<TableName>>,
): Promise<number> {
  for (const doc of docs) {
    await ctx.db.delete(table, doc._id);
  }
  return docs.length;
}

/** Collect every profile id still referenced by any remaining row in any table. */
async function collectReferencedProfileIds(
  ctx: MutationCtx,
): Promise<Set<Id<"userProfile">>> {
  const referenced = new Set<Id<"userProfile">>();
  const add = (id: Id<"userProfile"> | undefined) => {
    if (id !== undefined) referenced.add(id);
  };
  for (const row of await ctx.db.query("memberships").collect()) {
    add(row.userProfileId);
  }
  for (const row of await ctx.db.query("invitations").collect()) {
    add(row.invitedBy);
    add(row.acceptedBy);
  }
  for (const row of await ctx.db.query("auditEvents").collect()) {
    add(row.actorProfileId);
  }
  for (const row of await ctx.db.query("registrations").collect()) {
    add(row.participantProfileId);
  }
  for (const row of await ctx.db.query("eventFeedback").collect()) {
    add(row.participantProfileId);
  }
  for (const row of await ctx.db.query("stockMovements").collect()) {
    add(row.actorProfileId);
  }
  for (const row of await ctx.db.query("fileRecords").collect()) {
    add(row.uploadedBy);
  }
  for (const row of await ctx.db.query("bookings").collect()) {
    add(row.participantProfileId);
    add(row.assignedStaffProfileId);
    add(row.createdByProfileId);
  }
  for (const row of await ctx.db.query("payments").collect()) {
    add(row.recordedBy);
  }
  for (const row of await ctx.db.query("paymentIntents").collect()) {
    add(row.createdBy);
  }
  for (const row of await ctx.db.query("commsConversations").collect()) {
    add(row.createdBy);
  }
  for (const row of await ctx.db.query("commsMembers").collect()) {
    add(row.userProfileId);
  }
  for (const row of await ctx.db.query("commsThreads").collect()) {
    add(row.createdBy);
  }
  for (const row of await ctx.db.query("commsMessages").collect()) {
    add(row.senderProfileId);
  }
  for (const row of await ctx.db.query("commsReads").collect()) {
    add(row.userProfileId);
  }
  for (const row of await ctx.db.query("commsPresence").collect()) {
    add(row.userProfileId);
  }
  for (const row of await ctx.db.query("commsAnnouncements").collect()) {
    add(row.sentBy);
  }
  for (const row of await ctx.db.query("notificationTemplates").collect()) {
    add(row.updatedBy);
  }
  for (const row of await ctx.db.query("notificationSettings").collect()) {
    add(row.updatedBy);
  }
  for (const row of await ctx.db.query("notifications").collect()) {
    add(row.recipientProfileId);
  }
  for (const row of await ctx.db.query("reminders").collect()) {
    add(row.recipientProfileId);
  }
  for (const row of await ctx.db.query("notificationPreferences").collect()) {
    add(row.userProfileId);
  }
  return referenced;
}

/** Wipe every org-scoped row (and unreferenced dummy profiles/memberships). Returns counts. */
async function wipeOrganizationData(
  ctx: MutationCtx,
  organizationId: Id<"organizations">,
): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  const org = organizationId;

  // Comms (deepest first, via conversations).
  const conversations = await ctx.db
    .query("commsConversations")
    .withIndex("by_org_activity", (q) => q.eq("organizationId", org))
    .collect();
  for (const conversation of conversations) {
    const threads = await ctx.db
      .query("commsThreads")
      .withIndex("by_conversation", (q) =>
        q.eq("conversationId", conversation._id),
      )
      .collect();
    for (const thread of threads) {
      counts.commsReads =
        (counts.commsReads ?? 0) +
        (await deleteDocs(
          ctx,
          "commsReads",
          await ctx.db
            .query("commsReads")
            .withIndex("by_thread_user", (q) => q.eq("threadId", thread._id))
            .collect(),
        ));
      counts.commsMessages =
        (counts.commsMessages ?? 0) +
        (await deleteDocs(
          ctx,
          "commsMessages",
          await ctx.db
            .query("commsMessages")
            .withIndex("by_thread", (q) => q.eq("threadId", thread._id))
            .collect(),
        ));
    }
    counts.commsThreads =
      (counts.commsThreads ?? 0) +
      (await deleteDocs(ctx, "commsThreads", threads));
    counts.commsPresence =
      (counts.commsPresence ?? 0) +
      (await deleteDocs(
        ctx,
        "commsPresence",
        await ctx.db
          .query("commsPresence")
          .withIndex("by_conversation_user", (q) =>
            q.eq("conversationId", conversation._id),
          )
          .collect(),
      ));
    counts.commsMembers =
      (counts.commsMembers ?? 0) +
      (await deleteDocs(
        ctx,
        "commsMembers",
        await ctx.db
          .query("commsMembers")
          .withIndex("by_conversation_user", (q) =>
            q.eq("conversationId", conversation._id),
          )
          .collect(),
      ));
  }
  counts.commsConversations = await deleteDocs(
    ctx,
    "commsConversations",
    conversations,
  );
  const strayMessages = await ctx.db
    .query("commsMessages")
    .withIndex("by_org_idempotency", (q) => q.eq("organizationId", org))
    .collect();
  counts.commsMessages =
    (counts.commsMessages ?? 0) +
    (await deleteDocs(ctx, "commsMessages", strayMessages));

  // Bookings’ children, then bookings/lines.
  const lines = await ctx.db
    .query("bookingLines")
    .withIndex("by_org_start", (q) => q.eq("organizationId", org))
    .collect();
  for (const line of lines) {
    counts.bookingMaterials =
      (counts.bookingMaterials ?? 0) +
      (await deleteDocs(
        ctx,
        "bookingMaterials",
        await ctx.db
          .query("bookingMaterials")
          .withIndex("by_line", (q) => q.eq("bookingLineId", line._id))
          .collect(),
      ));
  }
  counts.bookingLines = await deleteDocs(ctx, "bookingLines", lines);
  const bookings: Array<Doc<"bookings">> = [];
  for (const status of [
    "pending",
    "approved",
    "rejected",
    "completed",
    "cancelled",
    "paid",
    "claimed",
  ] as const) {
    bookings.push(
      ...(await ctx.db
        .query("bookings")
        .withIndex("by_org_status", (q) =>
          q.eq("organizationId", org).eq("status", status),
        )
        .collect()),
    );
  }
  for (const booking of bookings) {
    counts.payments =
      (counts.payments ?? 0) +
      (await deleteDocs(
        ctx,
        "payments",
        await ctx.db
          .query("payments")
          .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
          .collect(),
      ));
    counts.paymentIntents =
      (counts.paymentIntents ?? 0) +
      (await deleteDocs(
        ctx,
        "paymentIntents",
        await ctx.db
          .query("paymentIntents")
          .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
          .collect(),
      ));
  }
  counts.bookings = await deleteDocs(ctx, "bookings", bookings);

  // Money/platform rows.
  counts.domainEvents = await deleteDocs(
    ctx,
    "domainEvents",
    (
      await ctx.db
        .query("domainEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", org))
        .collect()
    ).filter((row) => row.organizationId === org),
  );
  const notifications = await ctx.db
    .query("notifications")
    .withIndex("by_org_created", (q) => q.eq("organizationId", org))
    .collect();
  for (const notification of notifications) {
    counts.notificationDeliveries =
      (counts.notificationDeliveries ?? 0) +
      (await deleteDocs(
        ctx,
        "notificationDeliveries",
        await ctx.db
          .query("notificationDeliveries")
          .withIndex("by_notification", (q) =>
            q.eq("notificationId", notification._id),
          )
          .collect(),
      ));
  }
  counts.notifications = await deleteDocs(ctx, "notifications", notifications);
  counts.reminders = await deleteDocs(
    ctx,
    "reminders",
    await ctx.db
      .query("reminders")
      .withIndex("by_org_created", (q) => q.eq("organizationId", org))
      .collect(),
  );
  counts.webhookDeliveries = await deleteDocs(
    ctx,
    "webhookDeliveries",
    await ctx.db
      .query("webhookDeliveries")
      .withIndex("by_org", (q) => q.eq("organizationId", org))
      .collect(),
  );
  counts.webhookEndpoints = await deleteDocs(
    ctx,
    "webhookEndpoints",
    await ctx.db
      .query("webhookEndpoints")
      .withIndex("by_org", (q) => q.eq("organizationId", org))
      .collect(),
  );
  // moderationTasks has no by_org_status index, so page per status with a
  // creation-time keyset cursor over by_status (bounded batches, no
  // collect) and filter by org inside each page. Paging past other-org
  // rows keeps >500 foreign tasks of one status from starving this org's
  // tasks behind a fixed take() cap. Every schema status is included
  // (notably "skipped", which terminal-task retention also sweeps).
  const MODERATION_TASK_PAGE_SIZE = 500;
  for (const status of [
    "pending",
    "clean",
    "flagged",
    "failed",
    "skipped",
    "superseded",
  ] as const) {
    let cursor: { creationTime: number; id: string } | null = null;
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
        // Keyset cursor tie-break skips same-key rows after the cursor;
        // the index range already seeks to the cursor key.
        // eslint-disable-next-line @convex-dev/no-filter-in-query
        .filter((q) => {
          if (cursor === null) return true;
          return q.or(
            q.gt(q.field("_creationTime"), cursor.creationTime),
            q.and(
              q.eq(q.field("_creationTime"), cursor.creationTime),
              q.gt(q.field("_id"), cursor.id as Id<"moderationTasks">),
            ),
          );
        })
        .take(MODERATION_TASK_PAGE_SIZE + 1);
      const pageRows =
        raw.length > MODERATION_TASK_PAGE_SIZE
          ? raw.slice(0, MODERATION_TASK_PAGE_SIZE)
          : raw;
      counts.moderationTasks =
        (counts.moderationTasks ?? 0) +
        (await deleteDocs(
          ctx,
          "moderationTasks",
          pageRows.filter((task) => task.organizationId === org),
        ));
      if (raw.length <= MODERATION_TASK_PAGE_SIZE) break;
      const last = pageRows[pageRows.length - 1];
      if (last === undefined) break;
      cursor = { creationTime: last._creationTime, id: last._id };
    }
  }
  counts.auditEvents = await deleteDocs(
    ctx,
    "auditEvents",
    (
      await ctx.db
        .query("auditEvents")
        .withIndex("by_org", (q) => q.eq("organizationId", org))
        .collect()
    ).filter((row) => row.organizationId === org),
  );

  // Files (rows + blobs). Claim rows for removed files go first, gathered
  // two ways and deduped: every claim on a removed file (by_file, any org
  // tag) and org-tagged claims whose file is removed, already missing, or
  // belongs to this same org. A claim tagged with this org but attached to
  // another org's surviving file is left untouched with that file.
  const files = await ctx.db
    .query("fileRecords")
    .withIndex("by_org", (q) => q.eq("organizationId", org))
    .collect();
  const removedFileIds = new Set<Id<"fileRecords">>(
    files.map((file) => file._id),
  );
  const fileClaimsToDelete = new Map<Id<"fileClaims">, Doc<"fileClaims">>();
  for (const file of files) {
    const claims = await ctx.db
      .query("fileClaims")
      .withIndex("by_file", (q) => q.eq("fileId", file._id))
      .collect();
    for (const claim of claims) fileClaimsToDelete.set(claim._id, claim);
  }
  const orgClaims = await ctx.db
    .query("fileClaims")
    .withIndex("by_org", (q) => q.eq("organizationId", org))
    .collect();
  for (const claim of orgClaims) {
    if (fileClaimsToDelete.has(claim._id)) continue;
    if (removedFileIds.has(claim.fileId)) {
      fileClaimsToDelete.set(claim._id, claim);
      continue;
    }
    const claimFile = await ctx.db.get("fileRecords", claim.fileId);
    // Orphaned org-tagged claims (file already gone) and this org's own
    // files are wiped. Untagged surviving files keep their claims (this
    // wipe only removes org-tagged fileRecords), as do other orgs' files.
    if (claimFile === null || claimFile.organizationId === org) {
      fileClaimsToDelete.set(claim._id, claim);
    }
  }
  counts.fileClaims = await deleteDocs(ctx, "fileClaims", [
    ...fileClaimsToDelete.values(),
  ]);
  for (const file of files) {
    try {
      await ctx.storage.delete(file.storageId);
    } catch {
      // Blob already gone; row deletion below is what matters.
    }
  }
  counts.fileRecords = await deleteDocs(ctx, "fileRecords", files);

  // Events / catalog.
  counts.stockMovements = await deleteDocs(
    ctx,
    "stockMovements",
    await ctx.db
      .query("stockMovements")
      .withIndex("by_org", (q) => q.eq("organizationId", org))
      .collect(),
  );
  for (const status of [
    "registered",
    "waitlisted",
    "confirmed",
    "checkedIn",
    "attended",
    "cancelled",
    "noShow",
    "pendingApproval",
  ] as const) {
    counts.registrations =
      (counts.registrations ?? 0) +
      (await deleteDocs(
        ctx,
        "registrations",
        await ctx.db
          .query("registrations")
          .withIndex("by_org_status", (q) =>
            q.eq("organizationId", org).eq("status", status),
          )
          .collect(),
      ));
  }
  counts.eventFeedback = await deleteDocs(
    ctx,
    "eventFeedback",
    await ctx.db
      .query("eventFeedback")
      .withIndex("by_org", (q) => q.eq("organizationId", org))
      .collect(),
  );
  counts.commsAnnouncements = await deleteDocs(
    ctx,
    "commsAnnouncements",
    (await ctx.db.query("commsAnnouncements").collect()).filter(
      (row) => row.organizationId === org,
    ),
  );
  counts.occurrences = await deleteDocs(
    ctx,
    "occurrences",
    await ctx.db
      .query("occurrences")
      .withIndex("by_org_start", (q) => q.eq("organizationId", org))
      .collect(),
  );
  for (const status of ["active", "completed", "cancelled"] as const) {
    counts.eventSeries =
      (counts.eventSeries ?? 0) +
      (await deleteDocs(
        ctx,
        "eventSeries",
        await ctx.db
          .query("eventSeries")
          .withIndex("by_org_status", (q) =>
            q.eq("organizationId", org).eq("status", status),
          )
          .collect(),
      ));
  }
  const eventTypes: Array<Doc<"eventTypes">> = [];
  for (const status of ["active", "archived"] as const) {
    eventTypes.push(
      ...(await ctx.db
        .query("eventTypes")
        .withIndex("by_org_status", (q) =>
          q.eq("organizationId", org).eq("status", status),
        )
        .collect()),
    );
  }
  for (const eventType of eventTypes) {
    counts.eventTypeResources =
      (counts.eventTypeResources ?? 0) +
      (await deleteDocs(
        ctx,
        "eventTypeResources",
        await ctx.db
          .query("eventTypeResources")
          .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
          .collect(),
      ));
    counts.eventTypeMaterials =
      (counts.eventTypeMaterials ?? 0) +
      (await deleteDocs(
        ctx,
        "eventTypeMaterials",
        await ctx.db
          .query("eventTypeMaterials")
          .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
          .collect(),
      ));
  }
  counts.eventTypes = await deleteDocs(ctx, "eventTypes", eventTypes);

  const priceBooks: Array<Doc<"priceBooks">> = [];
  for (const status of ["active", "archived"] as const) {
    priceBooks.push(
      ...(await ctx.db
        .query("priceBooks")
        .withIndex("by_org_status", (q) =>
          q.eq("organizationId", org).eq("status", status),
        )
        .collect()),
    );
  }
  for (const book of priceBooks) {
    counts.priceItems =
      (counts.priceItems ?? 0) +
      (await deleteDocs(
        ctx,
        "priceItems",
        await ctx.db
          .query("priceItems")
          .withIndex("by_book", (q) => q.eq("priceBookId", book._id))
          .collect(),
      ));
  }
  counts.priceBooks = await deleteDocs(ctx, "priceBooks", priceBooks);

  for (const status of ["available", "unavailable", "maintenance"] as const) {
    counts.catalogResources =
      (counts.catalogResources ?? 0) +
      (await deleteDocs(
        ctx,
        "catalogResources",
        await ctx.db
          .query("catalogResources")
          .withIndex("by_org_status", (q) =>
            q.eq("organizationId", org).eq("status", status),
          )
          .collect(),
      ));
  }
  counts.catalogMaterials = await deleteDocs(
    ctx,
    "catalogMaterials",
    await ctx.db
      .query("catalogMaterials")
      .withIndex("by_org_category", (q) => q.eq("organizationId", org))
      .collect(),
  );

  // Settings / templates / invitations.
  counts.notificationTemplates = await deleteDocs(
    ctx,
    "notificationTemplates",
    await ctx.db
      .query("notificationTemplates")
      .withIndex("by_org_created", (q) => q.eq("organizationId", org))
      .collect(),
  );
  counts.notificationSettings = await deleteDocs(
    ctx,
    "notificationSettings",
    await ctx.db
      .query("notificationSettings")
      .withIndex("by_org", (q) => q.eq("organizationId", org))
      .collect(),
  );
  counts.notificationPreferences = await deleteDocs(
    ctx,
    "notificationPreferences",
    await ctx.db
      .query("notificationPreferences")
      .withIndex("by_org_user", (q) => q.eq("organizationId", org))
      .collect(),
  );
  for (const status of ["pending", "accepted", "revoked", "expired"] as const) {
    counts.invitations =
      (counts.invitations ?? 0) +
      (await deleteDocs(
        ctx,
        "invitations",
        await ctx.db
          .query("invitations")
          .withIndex("by_org_status", (q) =>
            q.eq("organizationId", org).eq("status", status),
          )
          .collect(),
      ));
  }

  // Dummy memberships + profiles only; real people are preserved. Profile
  // cleanup is org-scoped: only dummy-* profiles that had a membership in
  // this org (and have no remaining membership or reference anywhere,
  // including other organizations) are deleted.
  const candidateDummyProfileIds = new Set<Id<"userProfile">>();
  for (const role of ["owner", "admin", "staff", "member"] as const) {
    const rows = await ctx.db
      .query("memberships")
      .withIndex("by_org_role", (q) =>
        q.eq("organizationId", org).eq("role", role),
      )
      .collect();
    const dummyRows: Array<Doc<"memberships">> = [];
    for (const row of rows) {
      const profile = await ctx.db.get("userProfile", row.userProfileId);
      if (profile?.userId.startsWith("dummy-")) {
        candidateDummyProfileIds.add(profile._id);
        dummyRows.push(row);
      }
    }
    counts.memberships =
      (counts.memberships ?? 0) +
      (await deleteDocs(ctx, "memberships", dummyRows));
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

export const seedDummyData = authzMutation({
  args: {},
  handler: async (ctx) => {
    requireDevOnly();
    const org = requireOrganization(ctx.actor);
    requireOwnerOrPlatformAdmin(ctx.actor);
    const deleted = await wipeOrganizationData(ctx, org._id);

    const now = Date.now();
    const bounds = zonedDayBounds(org.timeZone, now);
    const at = (dayOffset: number, hour: number, minute = 0) =>
      bounds.startMs + dayOffset * 86_400_000 + hour * HOUR + minute * MINUTE;
    const actorId = ctx.actor.profile._id;

    // People: dummy staff + members with real memberships.
    const priyaId = await ensureProfile(
      ctx,
      "dummy-staff-priya",
      "Priya Nair",
      "priya.nair@dummy.example",
    );
    const mayaId = await ensureProfile(
      ctx,
      "dummy-member-maya",
      "Maya Reyes",
      "maya.reyes@dummy.example",
    );
    const joseId = await ensureProfile(
      ctx,
      "dummy-member-jose",
      "Jose Santos",
      "jose.santos@dummy.example",
    );
    const anaId = await ensureProfile(
      ctx,
      "dummy-member-ana",
      "Ana Lim",
      "ana.lim@dummy.example",
    );
    for (const [profileId, role] of [
      [priyaId, "staff"],
      [mayaId, "member"],
      [joseId, "member"],
      [anaId, "member"],
    ] as const) {
      await ctx.db.insert("memberships", {
        organizationId: org._id,
        userProfileId: profileId,
        role,
        status: "active",
      });
    }
    await ctx.db.insert("invitations", {
      organizationId: org._id,
      email: "new.maker@dummy.example",
      role: "member",
      invitedBy: actorId,
      status: "pending",
      expiresAt: now + 7 * 86_400_000,
    });

    // Inventory: resources + materials (+ stock ledger openings).
    const resourceSpecs = [
      {
        name: "Laser Cutter 80W",
        category: "Machine",
        type: "Laser",
        description: "CO2 laser cutter for sheet goods.",
        status: "available" as const,
        quantityTotal: 1,
      },
      {
        name: "3D Printer Ender",
        category: "Machine",
        type: "3D Printer",
        description: "FDM 3D printer, PLA only.",
        status: "available" as const,
        quantityTotal: 2,
      },
      {
        name: "Vinyl Cutter",
        category: "Machine",
        type: "Cutter",
        description: "Vinyl cutter for stickers and shirts.",
        status: "maintenance" as const,
        quantityTotal: 1,
      },
      {
        name: "Descomm Room",
        category: "Room",
        type: "Workspace",
        description: "Small group workspace, seats 8.",
        status: "available" as const,
        quantityTotal: 1,
      },
    ];
    const resourceIds: Record<string, Id<"catalogResources">> = {};
    for (const spec of resourceSpecs) {
      resourceIds[spec.name] = await ctx.db.insert("catalogResources", {
        organizationId: org._id,
        name: spec.name,
        category: spec.category,
        type: spec.type,
        description: spec.description,
        status: spec.status,
        quantityTotal: spec.quantityTotal,
        imageFileIds: [],
        moderationStatus: "clean",
      });
    }
    const materialSpecs = [
      {
        name: "PLA Red Filament",
        category: "Filament",
        unit: "g",
        currentStockMilli: 250_000,
        reorderThresholdMilli: 50_000,
        unitPriceCents: 200,
        costPerUnitCents: 150,
      },
      {
        name: "Polywood Sheet 3mm",
        category: "Sheet Goods",
        unit: "sheet",
        currentStockMilli: 12_000,
        reorderThresholdMilli: 3_000,
        unitPriceCents: 85_000,
        costPerUnitCents: 60_000,
      },
      {
        name: "Acrylic Sheet Clear",
        category: "Sheet Goods",
        unit: "sheet",
        currentStockMilli: 2_000,
        reorderThresholdMilli: 4_000,
        unitPriceCents: 120_000,
        costPerUnitCents: 90_000,
      },
      {
        name: "Cotton Fabric",
        category: "Textiles",
        unit: "m",
        currentStockMilli: 15_000,
        reorderThresholdMilli: 5_000,
        unitPriceCents: 45_000,
        costPerUnitCents: 30_000,
      },
    ];
    const materialIds: Record<string, Id<"catalogMaterials">> = {};
    for (const spec of materialSpecs) {
      const materialId = await ctx.db.insert("catalogMaterials", {
        organizationId: org._id,
        name: spec.name,
        category: spec.category,
        unit: spec.unit,
        currentStockMilli: spec.currentStockMilli,
        reorderThresholdMilli: spec.reorderThresholdMilli,
        unitPriceCents: spec.unitPriceCents,
        costPerUnitCents: spec.costPerUnitCents,
        moderationStatus: "clean",
      });
      materialIds[spec.name] = materialId;
      await ctx.db.insert("stockMovements", {
        organizationId: org._id,
        materialId,
        deltaMilli: spec.currentStockMilli,
        reason: "initial",
        actorProfileId: actorId,
        referenceId: "dummy-opening-stock",
      });
    }

    // Services: price book + items, then the event type.
    type ServiceSpec = {
      name: string;
      slug: string;
      description: string;
      durationMinutes: number;
      capacity: number;
      visibility: "public" | "unlisted" | "private";
      registrationMode?: "open" | "approval";
      recurrenceFreq?: "daily" | "weekly" | "monthly" | "yearly";
      item:
        | { kind: "flat"; amountCents: number }
        | {
            kind: "time";
            setupFeeCents: number;
            timeRateCents: number;
            unitName: "minute" | "hour" | "day";
          };
    };
    const serviceSpecs: Array<ServiceSpec> = [
      {
        name: "Laser Cutting",
        slug: "laser-cutting",
        description:
          "Fabrication time on the CO2 laser cutter for your own sheet designs.",
        durationMinutes: 60,
        capacity: 1,
        visibility: "public",
        item: {
          kind: "time",
          setupFeeCents: 15_000,
          timeRateCents: 1_200,
          unitName: "minute",
        },
      },
      {
        name: "3D Printing",
        slug: "3d-printing",
        description:
          "FDM print time on the Ender printers with staff setup help.",
        durationMinutes: 60,
        capacity: 2,
        visibility: "public",
        item: {
          kind: "time",
          setupFeeCents: 10_000,
          timeRateCents: 800,
          unitName: "minute",
        },
      },
      {
        name: "Vinyl Cutting",
        slug: "vinyl-cutting",
        description:
          "Cut vinyl decals and shirt transfers on the vinyl cutter.",
        durationMinutes: 45,
        capacity: 1,
        visibility: "public",
        item: {
          kind: "time",
          setupFeeCents: 8_000,
          timeRateCents: 1_500,
          unitName: "minute",
        },
      },
      {
        name: "Intro to Laser Cutting",
        slug: "intro-to-laser-cutting",
        description:
          "Hands-on orientation: safety, file prep, and your first cut.",
        durationMinutes: 120,
        capacity: 8,
        visibility: "public",
        registrationMode: "approval",
        recurrenceFreq: "weekly",
        item: { kind: "flat", amountCents: 120_000 },
      },
      {
        name: "Intro to 3D Printing",
        slug: "intro-to-3d-printing",
        description:
          "Model, slice, and start your first print with staff guidance.",
        durationMinutes: 120,
        capacity: 12,
        visibility: "public",
        recurrenceFreq: "weekly",
        item: { kind: "flat", amountCents: 95_000 },
      },
      {
        name: "Mug Glazing Workshop",
        slug: "mug-glazing-workshop",
        description: "Glaze a pair of handmade mugs to take home.",
        durationMinutes: 90,
        capacity: 10,
        visibility: "public",
        item: { kind: "flat", amountCents: 75_000 },
      },
    ];
    const serviceIds: Record<string, Id<"eventTypes">> = {};
    const priceBookIds: Record<string, Id<"priceBooks">> = {};
    for (const spec of serviceSpecs) {
      const priceBookId = await ctx.db.insert("priceBooks", {
        organizationId: org._id,
        name: `${spec.name} price book`,
        currency: "PHP",
        version: 1,
        status: "active",
      });
      priceBookIds[spec.slug] = priceBookId;
      await ctx.db.insert("priceItems", {
        priceBookId,
        itemId: spec.slug,
        kind: spec.item.kind,
        amountCents:
          spec.item.kind === "flat" ? spec.item.amountCents : undefined,
        setupFeeCents:
          spec.item.kind === "time" ? spec.item.setupFeeCents : undefined,
        timeRateCents:
          spec.item.kind === "time" ? spec.item.timeRateCents : undefined,
        unitName: spec.item.kind === "time" ? spec.item.unitName : undefined,
      });
      serviceIds[spec.slug] = await ctx.db.insert("eventTypes", {
        organizationId: org._id,
        name: spec.name,
        slug: spec.slug,
        description: spec.description,
        timeZone: org.timeZone,
        durationMinutes: spec.durationMinutes,
        capacity: spec.capacity,
        visibility: spec.visibility,
        registrationMode: spec.registrationMode,
        recurrenceFreq: spec.recurrenceFreq,
        priceBookId,
        status: "active",
        moderationStatus: "clean",
      });
    }
    await ctx.db.insert("eventTypeResources", {
      eventTypeId: requireFixture(serviceIds["laser-cutting"], "laser-cutting"),
      resourceId: requireFixture(
        resourceIds["Laser Cutter 80W"],
        "Laser Cutter 80W",
      ),
    });
    await ctx.db.insert("eventTypeResources", {
      eventTypeId: requireFixture(
        serviceIds["intro-to-laser-cutting"],
        "intro-to-laser-cutting",
      ),
      resourceId: requireFixture(
        resourceIds["Laser Cutter 80W"],
        "Laser Cutter 80W",
      ),
    });
    await ctx.db.insert("eventTypeMaterials", {
      eventTypeId: requireFixture(serviceIds["laser-cutting"], "laser-cutting"),
      materialId: requireFixture(
        materialIds["Acrylic Sheet Clear"],
        "Acrylic Sheet Clear",
      ),
    });

    // Occurrences (workshops): today x3, tomorrow, +3d, yesterday completed.
    const insertOccurrence = async (
      slug: string,
      startsAt: number,
      endsAt: number,
      status: "scheduled" | "completed",
      registeredCount: number,
    ): Promise<Id<"occurrences">> => {
      const eventTypeId = requireFixture(serviceIds[slug], `service ${slug}`);
      const seriesId = await ctx.db.insert("eventSeries", {
        organizationId: org._id,
        eventTypeId,
        firstStartTime: startsAt,
        firstEndTime: endsAt,
        status: "active",
      });
      return await ctx.db.insert("occurrences", {
        organizationId: org._id,
        eventSeriesId: seriesId,
        eventTypeId,
        startsAt,
        endsAt,
        capacity: serviceSpecs.find((s) => s.slug === slug)?.capacity ?? 10,
        registeredCount,
        status,
        resourceIds: [],
        materialIds: [],
      });
    };
    const occLaserToday = await insertOccurrence(
      "intro-to-laser-cutting",
      at(0, 10),
      at(0, 12),
      "scheduled",
      3,
    );
    const occ3dToday = await insertOccurrence(
      "intro-to-3d-printing",
      at(0, 15, 30),
      at(0, 17),
      "scheduled",
      2,
    );
    const occMugToday = await insertOccurrence(
      "mug-glazing-workshop",
      at(0, 13),
      at(0, 14, 30),
      "scheduled",
      1,
    );
    const occLaserTomorrow = await insertOccurrence(
      "intro-to-laser-cutting",
      at(1, 10),
      at(1, 12),
      "scheduled",
      1,
    );
    await insertOccurrence(
      "intro-to-3d-printing",
      at(3, 15, 30),
      at(3, 17),
      "scheduled",
      0,
    );
    await insertOccurrence(
      "mug-glazing-workshop",
      at(-1, 13),
      at(-1, 14, 30),
      "completed",
      6,
    );

    const insertRegistration = async (
      occurrenceId: Id<"occurrences">,
      slug: string,
      participantProfileId: Id<"userProfile">,
      status:
        | "registered"
        | "confirmed"
        | "checkedIn"
        | "waitlisted"
        | "pendingApproval",
    ) =>
      await ctx.db.insert("registrations", {
        organizationId: org._id,
        occurrenceId,
        eventTypeId: requireFixture(serviceIds[slug], `service ${slug}`),
        participantProfileId,
        status,
      });
    await insertRegistration(
      occLaserToday,
      "intro-to-laser-cutting",
      mayaId,
      "confirmed",
    );
    await insertRegistration(
      occLaserToday,
      "intro-to-laser-cutting",
      joseId,
      "checkedIn",
    );
    await insertRegistration(
      occLaserToday,
      "intro-to-laser-cutting",
      anaId,
      "registered",
    );
    await insertRegistration(
      occ3dToday,
      "intro-to-3d-printing",
      joseId,
      "confirmed",
    );
    await insertRegistration(
      occ3dToday,
      "intro-to-3d-printing",
      mayaId,
      "registered",
    );
    await insertRegistration(
      occMugToday,
      "mug-glazing-workshop",
      anaId,
      "confirmed",
    );
    await insertRegistration(
      occLaserTomorrow,
      "intro-to-laser-cutting",
      mayaId,
      "pendingApproval",
    );
    await insertRegistration(
      occLaserTomorrow,
      "intro-to-laser-cutting",
      anaId,
      "waitlisted",
    );

    // Files first so bookings can reference attachments. Every dummy image
    // uses valid SVG bytes so previews render in the UI (not broken <img>).
    const storeImage = async (
      title: string,
      caption: string,
      accent: string,
      background: string,
    ) =>
      await ctx.storage.store(
        new Blob([dummyImageSvg(title, caption, accent, background)], {
          type: DUMMY_IMAGE_MIME,
        }),
      );
    const flaggedFileId = await ctx.db.insert("fileRecords", {
      organizationId: org._id,
      storageId: await storeImage(
        "Flagged Upload",
        "Held by moderation",
        "#9d1a58",
        "#fceef4",
      ),
      originalName: "wallpaper-suspicious.svg",
      mimeType: DUMMY_IMAGE_MIME,
      status: "flagged",
      moderationStatus: "flagged",
      moderationCategories: "spam",
      uploadedBy: mayaId,
    });
    void flaggedFileId;
    await ctx.db.insert("fileRecords", {
      organizationId: org._id,
      storageId: await storeImage(
        "Receipt Scan",
        "Awaiting moderation",
        "#ebaa57",
        "#fff8ec",
      ),
      originalName: "receipt-scan.svg",
      mimeType: DUMMY_IMAGE_MIME,
      status: "pending",
      moderationStatus: "pending",
      uploadedBy: joseId,
    });
    const projectPhotoStorageId = await storeImage(
      "Acrylic Trophies",
      "Laser cut · engraved · finished",
      "#0fa896",
      "#f0fbf8",
    );
    const trophyDetailStorageId = await storeImage(
      "Engraving Detail",
      "Close-up for approval",
      "#9d1a58",
      "#fdf2f7",
    );
    const signageProofStorageId = await storeImage(
      "Signage Plates",
      "Vector proof · 3 mm polywood",
      "#ebaa57",
      "#fff8ec",
    );
    const mugMockupStorageId = await storeImage(
      "Laser Mug Wrap",
      "Customer reference artwork",
      "#534ab7",
      "#f4f2ff",
    );
    const laserSampleStorageId = await storeImage(
      "Laser Cut Sample",
      "Finished cut · acrylic",
      "#0fa896",
      "#f1fbf9",
    );
    const gcashReceiptStorageId = await storeImage(
      "GCash Receipt",
      "Ref DUMMY-PAY-SEG2 · PHP 1,480.00",
      "#9d1a58",
      "#fdf4f8",
    );

    // Bookings (+ lines, materials, payments, intents).
    type BookingSpec = {
      title: string;
      kind: "service_job" | "event" | "resource_booking";
      slug: string;
      participantProfileId: Id<"userProfile">;
      assignedStaffProfileId?: Id<"userProfile">;
      occurrenceId?: Id<"occurrences">;
      status:
        | "pending"
        | "approved"
        | "claimed"
        | "completed"
        | "cancelled"
        | "paid";
      totalCents: number;
      totalPaidCents: number;
      startsAt: number;
      endsAt: number;
      resourceId?: Id<"catalogResources">;
      attachments?: ReadonlyArray<{
        storageId: Id<"_storage">;
        name: string;
      }>;
      materialName?: string;
    };
    const bookingSpecs: Array<BookingSpec> = [
      {
        title: "Early bird laser cut",
        kind: "service_job",
        slug: "laser-cutting",
        participantProfileId: joseId,
        assignedStaffProfileId: actorId,
        status: "completed",
        totalCents: 87_000,
        totalPaidCents: 87_000,
        startsAt: at(0, 8),
        endsAt: at(0, 9),
        resourceId: resourceIds["Laser Cutter 80W"],
        attachments: [
          {
            storageId: laserSampleStorageId,
            name: "laser-cut-sample.svg",
          },
        ],
        materialName: "Acrylic Sheet Clear",
      },
      {
        title: "Laser mug set",
        kind: "service_job",
        slug: "laser-cutting",
        participantProfileId: mayaId,
        status: "pending",
        totalCents: 125_000,
        totalPaidCents: 0,
        startsAt: at(0, 9),
        endsAt: at(0, 11),
        resourceId: resourceIds["Laser Cutter 80W"],
        attachments: [
          {
            storageId: mugMockupStorageId,
            name: "mug-wrap-mockup.svg",
          },
        ],
      },
      {
        title: "Signage plates",
        kind: "service_job",
        slug: "laser-cutting",
        participantProfileId: joseId,
        status: "approved",
        totalCents: 248_000,
        totalPaidCents: 100_000,
        startsAt: at(0, 10, 30),
        endsAt: at(0, 12),
        resourceId: resourceIds["Laser Cutter 80W"],
        attachments: [
          {
            storageId: signageProofStorageId,
            name: "signage-plates-proof.svg",
          },
        ],
        materialName: "Polywood Sheet 3mm",
      },
      {
        title: "Acrylic trophies",
        kind: "service_job",
        slug: "laser-cutting",
        participantProfileId: mayaId,
        assignedStaffProfileId: priyaId,
        status: "approved",
        totalCents: 96_000,
        totalPaidCents: 96_000,
        startsAt: at(0, 13),
        endsAt: at(0, 15),
        attachments: [
          {
            storageId: projectPhotoStorageId,
            name: "acrylic-trophies-project.svg",
          },
          {
            storageId: trophyDetailStorageId,
            name: "acrylic-trophies-detail.svg",
          },
        ],
      },
      {
        title: "Intro to 3D printing seat",
        kind: "event",
        slug: "intro-to-3d-printing",
        participantProfileId: joseId,
        occurrenceId: occ3dToday,
        status: "approved",
        totalCents: 95_000,
        totalPaidCents: 95_000,
        startsAt: at(0, 15, 30),
        endsAt: at(0, 17),
      },
      {
        title: "3D printer Ender session",
        kind: "resource_booking",
        slug: "3d-printing",
        participantProfileId: mayaId,
        status: "claimed",
        totalCents: 30_000,
        totalPaidCents: 30_000,
        startsAt: at(0, 16),
        endsAt: at(0, 17, 30),
        resourceId: resourceIds["3D Printer Ender"],
      },
      {
        title: "Future signage job",
        kind: "service_job",
        slug: "laser-cutting",
        participantProfileId: anaId,
        status: "pending",
        totalCents: 64_000,
        totalPaidCents: 0,
        startsAt: at(1, 10),
        endsAt: at(1, 11),
      },
      {
        title: "Wooden name plates",
        kind: "service_job",
        slug: "laser-cutting",
        participantProfileId: anaId,
        assignedStaffProfileId: priyaId,
        status: "paid",
        totalCents: 72_000,
        totalPaidCents: 72_000,
        startsAt: at(2, 14),
        endsAt: at(2, 16),
      },
      {
        title: "Cancelled practice cut",
        kind: "service_job",
        slug: "laser-cutting",
        participantProfileId: joseId,
        status: "cancelled",
        totalCents: 15_000,
        totalPaidCents: 0,
        startsAt: at(-1, 11),
        endsAt: at(-1, 12),
      },
    ];
    const bookingIds: Array<Id<"bookings">> = [];
    for (const spec of bookingSpecs) {
      const bookingId = await ctx.db.insert("bookings", {
        organizationId: org._id,
        kind: spec.kind,
        eventTypeId: serviceIds[spec.slug],
        occurrenceId: spec.occurrenceId,
        participantProfileId: spec.participantProfileId,
        assignedStaffProfileId: spec.assignedStaffProfileId,
        title: spec.title,
        description: `Dummy booking: ${spec.title}.`,
        notes: "",
        status: spec.status as never,
        totalCents: spec.totalCents,
        totalPaidCents: spec.totalPaidCents,
        stockAllocated: false,
        ...(spec.status === "cancelled"
          ? { archivalDeadline: now + 24 * HOUR }
          : {}),
        attachmentFileIds: [],
      });
      bookingIds.push(bookingId);
      const attachmentFileIds: Array<Id<"fileRecords">> = [];
      for (const attachment of spec.attachments ?? []) {
        attachmentFileIds.push(
          await ctx.db.insert("fileRecords", {
            organizationId: org._id,
            storageId: attachment.storageId,
            originalName: attachment.name,
            mimeType: DUMMY_IMAGE_MIME,
            status: "claimed",
            moderationStatus: "clean",
            uploadedBy: spec.participantProfileId,
            claimedByType: "booking",
            claimedById: bookingId,
          }),
        );
      }
      if (attachmentFileIds.length > 0) {
        await ctx.db.patch("bookings", bookingId, { attachmentFileIds });
      }
      const lineId = await ctx.db.insert("bookingLines", {
        organizationId: org._id,
        bookingId,
        itemId: spec.slug,
        description: spec.title,
        startsAt: spec.startsAt,
        endsAt: spec.endsAt,
        resourceId: spec.resourceId,
        quantity: Math.max(
          1,
          Math.round((spec.endsAt - spec.startsAt) / MINUTE),
        ),
        setupFeeCents: 0,
        timeCostCents: spec.totalCents,
        materialCostCents: 0,
        lineTotalCents: spec.totalCents,
        rateCents: spec.totalCents,
        unitName: "minute",
        durationMinutes: Math.round((spec.endsAt - spec.startsAt) / MINUTE),
      });
      if (spec.materialName) {
        await ctx.db.insert("bookingMaterials", {
          organizationId: org._id,
          bookingLineId: lineId,
          materialId: requireFixture(
            materialIds[spec.materialName],
            spec.materialName,
          ),
          quantityMilli: 2_000,
          unitPriceCents: 500,
          costPerUnitCents: 400,
          lineCostCents: 1_000,
        });
      }
    }
    const bCompleted = requireFixture(bookingIds[0], "booking 0");
    const bPending = requireFixture(bookingIds[1], "booking 1");
    const bPartial = requireFixture(bookingIds[2], "booking 2");
    const bEvent = requireFixture(bookingIds[4], "booking 4");

    await ctx.db.insert("payments", {
      organizationId: org._id,
      bookingId: bPartial,
      kind: "payment",
      amountCents: 100_000,
      mode: "cash",
      reference: "DUMMY-CASH-1",
      status: "recorded",
      proofFileIds: [],
      recordedBy: actorId,
    });
    const gcashPaymentId = await ctx.db.insert("payments", {
      organizationId: org._id,
      bookingId: bPartial,
      kind: "payment",
      amountCents: 148_000,
      mode: "gcash",
      reference: "DUMMY-PAY-SEG2",
      status: "unverified",
      proofFileIds: [gcashReceiptStorageId],
      recordedBy: joseId,
    });
    await ctx.db.insert("fileRecords", {
      organizationId: org._id,
      storageId: gcashReceiptStorageId,
      originalName: "gcash-receipt.svg",
      mimeType: DUMMY_IMAGE_MIME,
      status: "claimed",
      moderationStatus: "clean",
      uploadedBy: joseId,
      claimedByType: "payment",
      claimedById: gcashPaymentId,
    });
    const eventPaymentId = await ctx.db.insert("payments", {
      organizationId: org._id,
      bookingId: bEvent,
      kind: "payment",
      amountCents: 95_000,
      mode: "cash",
      reference: "DUMMY-EVENT-1",
      status: "recorded",
      proofFileIds: [],
      recordedBy: joseId,
    });
    await ctx.db.insert("payments", {
      organizationId: org._id,
      bookingId: bCompleted,
      kind: "payment",
      amountCents: 500,
      mode: "other",
      reference: "DUMMY-VOID-1",
      status: "void",
      proofFileIds: [],
      proofNote: "Duplicate entry (dummy)",
      recordedBy: actorId,
    });
    await ctx.db.insert("paymentIntents", {
      organizationId: org._id,
      bookingId: bPending,
      provider: "stub",
      amountCents: 50_000,
      status: "requiresAction",
      createdBy: mayaId,
      expiresAt: now + 9 * MINUTE,
    });
    await ctx.db.insert("paymentIntents", {
      organizationId: org._id,
      bookingId: bEvent,
      provider: "stub",
      amountCents: 95_000,
      status: "succeeded",
      createdBy: joseId,
      expiresAt: now - HOUR,
      settledPaymentId: eventPaymentId,
    });

    // Comms: an org-wide channel with active + archived threads, a private
    // direct workspace, a booking-linked thread with attachments and an
    // unread update, and a cancelled-booking thread that shows the read-only
    // archival banner. Dummy presence keeps a couple of teammates visible.
    const conversationId = await ctx.db.insert("commsConversations", {
      organizationId: org._id,
      title: "Lab Updates",
      kind: "channel",
      visibility: "org",
      createdBy: actorId,
      archived: false,
      lastMessageAt: now - 8 * MINUTE,
    });
    for (const profileId of [actorId, priyaId, mayaId, joseId, anaId]) {
      await ctx.db.insert("commsMembers", {
        organizationId: org._id,
        conversationId,
        userProfileId: profileId,
      });
    }
    const welcomeThreadId = await ctx.db.insert("commsThreads", {
      organizationId: org._id,
      conversationId,
      title: "Welcome to the lab",
      createdBy: actorId,
      archived: false,
      lastMessageAt: now - 30 * MINUTE,
      messageCount: 3,
    });
    const welcomeMessages: Array<[Id<"userProfile">, string, number]> = [
      [
        actorId,
        "Welcome! New laser and 3D printing workshops are open for booking this week.",
        now - 2 * HOUR,
      ],
      [
        mayaId,
        "Excited for the intro laser session tomorrow — do we bring our own files?",
        now - HOUR,
      ],
      [
        priyaId,
        "Yes, bring your design files on a USB drive. We will cover file prep in the session.",
        now - 30 * MINUTE,
      ],
    ];
    for (const [senderProfileId, content, createdAt] of welcomeMessages) {
      await ctx.db.insert("commsMessages", {
        organizationId: org._id,
        conversationId,
        threadId: welcomeThreadId,
        senderKind: "user",
        senderProfileId,
        content,
        moderationStatus: "clean",
        createdAt,
      });
    }
    await ctx.db.insert("commsReads", {
      organizationId: org._id,
      threadId: welcomeThreadId,
      userProfileId: actorId,
      lastReadMessageCount: 3,
      lastReadAt: now,
    });

    const equipmentThreadId = await ctx.db.insert("commsThreads", {
      organizationId: org._id,
      conversationId,
      title: "Equipment status",
      createdBy: priyaId,
      archived: false,
      lastMessageAt: now - 8 * MINUTE,
      messageCount: 2,
    });
    const equipmentMessages: Array<[Id<"userProfile">, string, number]> = [
      [
        priyaId,
        "The laser cutter chiller is topped up and ready for today’s bookings.",
        now - 22 * MINUTE,
      ],
      [
        joseId,
        "Thanks! I’ll finish the acrylic trophies this afternoon.",
        now - 8 * MINUTE,
      ],
    ];
    for (const [senderProfileId, content, createdAt] of equipmentMessages) {
      await ctx.db.insert("commsMessages", {
        organizationId: org._id,
        conversationId,
        threadId: equipmentThreadId,
        senderKind: "user",
        senderProfileId,
        content,
        moderationStatus: "clean",
        createdAt,
      });
    }

    const oldAnnouncementsThreadId = await ctx.db.insert("commsThreads", {
      organizationId: org._id,
      conversationId,
      title: "Old announcements",
      createdBy: actorId,
      archived: true,
      lastMessageAt: now - 5 * 24 * HOUR,
      messageCount: 1,
    });
    await ctx.db.insert("commsMessages", {
      organizationId: org._id,
      conversationId,
      threadId: oldAnnouncementsThreadId,
      senderKind: "user",
      senderProfileId: priyaId,
      content: "The old pricing notice has moved to the catalogue price books.",
      moderationStatus: "clean",
      createdAt: now - 5 * 24 * HOUR,
    });
    await ctx.db.insert("commsReads", {
      organizationId: org._id,
      threadId: oldAnnouncementsThreadId,
      userProfileId: actorId,
      lastReadMessageCount: 1,
      lastReadAt: now - 4 * 24 * HOUR,
    });

    for (const [profileId, offset] of [
      [priyaId, 12_000],
      [mayaId, 28_000],
    ] as const) {
      await ctx.db.insert("commsPresence", {
        organizationId: org._id,
        conversationId,
        userProfileId: profileId,
        lastSeenAt: now - offset,
        expiresAt: now + 12 * HOUR,
      });
    }

    const frontDeskConversationId = await ctx.db.insert("commsConversations", {
      organizationId: org._id,
      title: "Front desk",
      kind: "direct",
      visibility: "private",
      createdBy: actorId,
      archived: false,
      lastMessageAt: now - 160 * MINUTE,
    });
    for (const profileId of [actorId, priyaId]) {
      await ctx.db.insert("commsMembers", {
        organizationId: org._id,
        conversationId: frontDeskConversationId,
        userProfileId: profileId,
      });
    }
    const frontDeskThreadId = await ctx.db.insert("commsThreads", {
      organizationId: org._id,
      conversationId: frontDeskConversationId,
      title: "Walk-in requests",
      createdBy: priyaId,
      archived: false,
      lastMessageAt: now - 160 * MINUTE,
      messageCount: 2,
    });
    const frontDeskMessages: Array<[Id<"userProfile">, string, number]> = [
      [
        priyaId,
        "A walk-in student asked about the laser cutter tomorrow — do we have an open slot?",
        now - 3 * HOUR,
      ],
      [
        actorId,
        "Tomorrow morning is open. Point them to the intro workshop listing.",
        now - 160 * MINUTE,
      ],
    ];
    for (const [senderProfileId, content, createdAt] of frontDeskMessages) {
      await ctx.db.insert("commsMessages", {
        organizationId: org._id,
        conversationId: frontDeskConversationId,
        threadId: frontDeskThreadId,
        senderKind: "user",
        senderProfileId,
        content,
        moderationStatus: "clean",
        createdAt,
      });
    }
    await ctx.db.insert("commsReads", {
      organizationId: org._id,
      threadId: frontDeskThreadId,
      userProfileId: actorId,
      lastReadMessageCount: 2,
      lastReadAt: now - 150 * MINUTE,
    });

    const pendingBookingId = bPending;
    const bookingConversationId = await ctx.db.insert("commsConversations", {
      organizationId: org._id,
      title: "Booking: Laser mug set",
      kind: "linked",
      visibility: "private",
      linkedType: "booking",
      linkedId: pendingBookingId,
      createdBy: actorId,
      archived: false,
      lastMessageAt: now - 6 * MINUTE,
    });
    for (const profileId of [actorId, mayaId]) {
      await ctx.db.insert("commsMembers", {
        organizationId: org._id,
        conversationId: bookingConversationId,
        userProfileId: profileId,
      });
    }
    const bookingThreadId = await ctx.db.insert("commsThreads", {
      organizationId: org._id,
      conversationId: bookingConversationId,
      title: "Updates",
      createdBy: actorId,
      archived: false,
      lastMessageAt: now - 6 * MINUTE,
      messageCount: 3,
    });
    await ctx.db.insert("commsMessages", {
      organizationId: org._id,
      conversationId: bookingConversationId,
      threadId: bookingThreadId,
      senderKind: "system",
      content: "Booking created: Laser mug set.",
      moderationStatus: "clean",
      createdAt: now - 2 * HOUR,
    });
    await ctx.db.insert("commsMessages", {
      organizationId: org._id,
      conversationId: bookingConversationId,
      threadId: bookingThreadId,
      senderKind: "user",
      senderProfileId: mayaId,
      content: "Hi! Can I bring my own 3mm acrylic sheet for this job?",
      moderationStatus: "clean",
      createdAt: now - 25 * MINUTE,
    });
    const artworkMessageId = await ctx.db.insert("commsMessages", {
      organizationId: org._id,
      conversationId: bookingConversationId,
      threadId: bookingThreadId,
      senderKind: "user",
      senderProfileId: mayaId,
      content: "Here’s the label artwork and the jig model for reference.",
      moderationStatus: "clean",
      createdAt: now - 6 * MINUTE,
    });
    const artworkStorageId = await ctx.storage.store(
      new Blob(
        [
          `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360"><rect width="640" height="360" fill="#f5f3ff"/><rect x="40" y="40" width="560" height="280" rx="18" fill="none" stroke="#6d28d9" stroke-width="6" stroke-dasharray="18 10"/><text x="320" y="185" text-anchor="middle" font-family="sans-serif" font-size="42" font-weight="700" fill="#3b0764">Maya · Mug Set</text><text x="320" y="235" text-anchor="middle" font-family="sans-serif" font-size="22" fill="#6d28d9">laser cut preview</text></svg>`,
        ],
        { type: "image/svg+xml" },
      ),
    );
    const artworkFileId = await ctx.db.insert("fileRecords", {
      organizationId: org._id,
      storageId: artworkStorageId,
      originalName: "mug-label-preview.svg",
      mimeType: "image/svg+xml",
      status: "claimed",
      moderationStatus: "clean",
      uploadedBy: mayaId,
      claimedByType: "commsMessage",
      claimedById: artworkMessageId,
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
      organizationId: org._id,
      storageId: jigStorageId,
      originalName: "mug-jig.stl",
      mimeType: "model/stl",
      status: "claimed",
      moderationStatus: "clean",
      uploadedBy: mayaId,
      claimedByType: "commsMessage",
      claimedById: artworkMessageId,
    });
    await ctx.db.patch("commsMessages", artworkMessageId, {
      attachmentFileIds: [artworkFileId, jigFileId],
    });
    await ctx.db.insert("commsReads", {
      organizationId: org._id,
      threadId: bookingThreadId,
      userProfileId: actorId,
      lastReadMessageCount: 2,
      lastReadAt: now - 20 * MINUTE,
    });

    const cancelledBookingId = requireFixture(bookingIds[8], "booking 8");
    const cancelledConversationId = await ctx.db.insert("commsConversations", {
      organizationId: org._id,
      title: "Booking: Cancelled practice cut",
      kind: "linked",
      visibility: "private",
      linkedType: "booking",
      linkedId: cancelledBookingId,
      createdBy: actorId,
      archived: false,
      lastMessageAt: now - 24 * HOUR,
    });
    for (const profileId of [actorId, joseId]) {
      await ctx.db.insert("commsMembers", {
        organizationId: org._id,
        conversationId: cancelledConversationId,
        userProfileId: profileId,
      });
    }
    const cancelledThreadId = await ctx.db.insert("commsThreads", {
      organizationId: org._id,
      conversationId: cancelledConversationId,
      title: "Updates",
      createdBy: actorId,
      archived: false,
      lastMessageAt: now - 24 * HOUR,
      messageCount: 1,
    });
    await ctx.db.insert("commsMessages", {
      organizationId: org._id,
      conversationId: cancelledConversationId,
      threadId: cancelledThreadId,
      senderKind: "system",
      content: "Booking cancelled: Cancelled practice cut.",
      moderationStatus: "clean",
      createdAt: now - 24 * HOUR,
    });
    await ctx.db.insert("commsReads", {
      organizationId: org._id,
      threadId: cancelledThreadId,
      userProfileId: actorId,
      lastReadMessageCount: 1,
      lastReadAt: now - 24 * HOUR,
    });

    await ctx.db.insert("commsAnnouncements", {
      organizationId: org._id,
      occurrenceId: occLaserTomorrow,
      sentBy: actorId,
      title: "Tomorrow: Intro to Laser Cutting",
      message: "Please arrive 10 minutes early and bring your design files.",
    });

    // Settings: templates, settings row, preferences, reminder.
    await ctx.db.insert("notificationTemplates", {
      organizationId: org._id,
      key: "booking.created",
      channel: "email",
      subjectTemplate: "Booking confirmed: {{title}}",
      bodyTemplate: "Your booking {{title}} is confirmed. See you at the lab!",
      status: "active",
      updatedBy: actorId,
    });
    await ctx.db.insert("notificationTemplates", {
      organizationId: org._id,
      key: "payment.recorded",
      channel: "inApp",
      subjectTemplate: "Payment recorded",
      bodyTemplate: "We recorded your payment of {{amount}}.",
      status: "active",
      updatedBy: actorId,
    });
    await ctx.db.insert("notificationSettings", {
      organizationId: org._id,
      quietHoursEnabled: false,
      quietHoursStartMinute: 22 * 60,
      quietHoursEndMinute: 7 * 60,
      reminderOffsetsMinutes: [1440, 120],
      updatedBy: actorId,
    });
    await ctx.db.insert("notificationPreferences", {
      organizationId: org._id,
      userProfileId: mayaId,
      remindersOptOut: false,
      announcementsOptOut: true,
    });
    const reminderBookingSpec = requireFixture(
      bookingSpecs[1],
      "bookingSpecs[1]",
    );
    await ctx.db.insert("reminders", {
      organizationId: org._id,
      recipientProfileId: mayaId,
      aggregateType: "booking",
      aggregateId: String(bPending),
      reminderKey: "booking.startsSoon",
      referenceTime: reminderBookingSpec.startsAt,
      offsetMinutesBefore: 120,
      fireAt: reminderBookingSpec.startsAt - 120 * MINUTE,
      channel: "email",
      status: "scheduled",
      idempotencyKey: "dummy-reminder-booking-1",
      context: "{}",
    });

    // Notifications + delivery failure set (Today's delivery card).
    const sentNotificationId = await ctx.db.insert("notifications", {
      organizationId: org._id,
      recipientProfileId: joseId,
      channel: "email",
      templateKey: "booking.created",
      eventType: "booking.created",
      aggregateType: "booking",
      aggregateId: String(bEvent),
      subject: "Booking confirmed: Intro to 3D printing seat",
      body: "Your seat is confirmed.",
      payload: "{}",
      status: "sent",
      idempotencyKey: "dummy-notif-sent-1",
      fireAt: now - 2 * HOUR,
      nextAttemptAt: now - 2 * HOUR,
      attempts: 1,
      sentAt: now - 2 * HOUR,
    });
    await ctx.db.insert("notificationDeliveries", {
      organizationId: org._id,
      notificationId: sentNotificationId,
      attempt: 1,
      provider: "resend",
      status: "sent",
      providerMessageId: "dummy-msg-1",
      providerStatus: "delivered",
      providerStatusUpdatedAt: now - 2 * HOUR,
    });
    const deadNotificationId = await ctx.db.insert("notifications", {
      organizationId: org._id,
      recipientProfileId: mayaId,
      channel: "email",
      templateKey: "booking.created",
      eventType: "booking.created",
      aggregateType: "booking",
      aggregateId: String(bPending),
      subject: "Booking received: Laser mug set",
      body: "We received your booking request.",
      payload: "{}",
      status: "deadLetter",
      idempotencyKey: "dummy-notif-dead-1",
      fireAt: now - HOUR,
      nextAttemptAt: now,
      attempts: 5,
      lastError: "Dummy downstream timeout (503)",
    });
    await ctx.db.insert("notificationDeliveries", {
      organizationId: org._id,
      notificationId: deadNotificationId,
      attempt: 5,
      provider: "resend",
      status: "failed",
      error: "Dummy downstream timeout (503)",
    });
    await ctx.db.insert("domainEvents", {
      organizationId: org._id,
      aggregateType: "booking",
      aggregateId: String(bPending),
      eventType: "booking.created",
      payload: "{}",
      consumedAt: now,
      attempts: 5,
      nextAttemptAt: now,
      lastError: "Dummy downstream timeout (503)",
      deadLetteredAt: now,
    });

    // Webhooks: one active endpoint with a failure + a delivered call,
    // one inactive endpoint.
    const ordersEndpointId = await ctx.db.insert("webhookEndpoints", {
      organizationId: org._id,
      url: "https://hooks.example.com/fablab/orders",
      description: "Orders system (dummy)",
      secret: "d".repeat(32),
      active: true,
      events: ["booking.created", "payment.recorded"],
    });
    await ctx.db.insert("webhookEndpoints", {
      organizationId: org._id,
      url: "https://legacy.example.com/pos",
      description: "Legacy POS (dummy, disabled)",
      secret: "e".repeat(32),
      active: false,
      events: ["booking.created"],
    });
    await ctx.db.insert("webhookDeliveries", {
      organizationId: org._id,
      endpointId: ordersEndpointId,
      eventId: "dummy-wh-failed-1",
      eventType: "booking.created",
      payload: "{}",
      status: "failed",
      attempts: 3,
      lastError: "Dummy downstream timeout (503)",
      nextAttemptAt: now,
    });
    await ctx.db.insert("webhookDeliveries", {
      organizationId: org._id,
      endpointId: ordersEndpointId,
      eventId: "dummy-wh-delivered-1",
      eventType: "payment.recorded",
      payload: "{}",
      status: "delivered",
      attempts: 1,
      nextAttemptAt: now - HOUR,
    });

    const seededFiles = await ctx.db
      .query("fileRecords")
      .withIndex("by_org", (q) => q.eq("organizationId", org._id))
      .collect();
    const created = {
      profiles: 4,
      services: serviceSpecs.length,
      resources: resourceSpecs.length,
      materials: materialSpecs.length,
      occurrences: 6,
      registrations: 8,
      bookings: bookingIds.length,
      files: seededFiles.length,
    };
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: actorId,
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
