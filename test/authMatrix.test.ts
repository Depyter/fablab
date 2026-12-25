import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  AUTH_TRIGGER_EXPORT_ALLOWLIST,
  compareCodePoints,
  resolveRepoRoot,
  scanClientEndpoints,
  scanRawExportsInSource,
  scanRawWrapperExports,
} from "../scripts/generate-auth-matrix.mjs";
import {
  AUTH_MATRIX_CONTRACT,
  type AuthTier,
  isStaticallyReferenced,
  PUBLIC_ENDPOINT_ALLOWLIST,
} from "./authMatrixContract";
import { resolveTestSubject, setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Auth-matrix fixtures create benign event/catalog/booking content; text
// moderation itself is exercised fail-closed in phase7ModerationQueue.test.ts.
enableUnmoderatedTextForTests();

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type Actor = {
  query: Ctx["t"]["query"];
  mutation: Ctx["t"]["mutation"];
  action: Ctx["t"]["action"];
};

type MatrixActors = {
  anon: Actor;
  member: Actor;
  owner: Actor;
  orgAdmin: Actor;
  platformAdminMember: Actor;
  staff: Actor;
  suspendedProfile: Actor;
  expiredBan: Actor;
  nonMember: Actor;
  otherOrgMember: Actor;
};

type MatrixFixture = {
  ctx: Ctx;
  organizationId: Id<"organizations">;
  otherOrganizationId: Id<"organizations">;
  orgSlug: string;
  eventTypeId: Id<"eventTypes">;
  eventTypeSlug: string;
  privateEventTypeId: Id<"eventTypes">;
  privateEventTypeSlug: string;
  unlistedEventTypeId: Id<"eventTypes">;
  unlistedEventTypeSlug: string;
  hiddenEventTypeId: Id<"eventTypes">;
  hiddenEventTypeSlug: string;
  archivedEventTypeId: Id<"eventTypes">;
  archivedEventTypeSlug: string;
  archivedOrgSlug: string;
  priceBookId: Id<"priceBooks">;
  memberBookingId: Id<"bookings">;
  memberBookingLineId: Id<"bookingLines">;
  occurrenceId: Id<"occurrences">;
  occurrenceStartsAt: number;
  occurrenceEndsAt: number;
  unlistedOccurrenceId: Id<"occurrences">;
  hiddenOccurrenceId: Id<"occurrences">;
  memberProfileId: Id<"userProfile">;
  victimMembershipId: Id<"memberships">;
  materialId: Id<"catalogMaterials">;
  conversationId: Id<"commsConversations">;
  threadId: Id<"commsThreads">;
  uploadStorageId: Id<"_storage">;
  memberStorageId: Id<"_storage">;
  memberFileId: Id<"fileRecords">;
  nextUnique: (prefix: string) => string;
  actors: MatrixActors;
};

type EndpointCase = {
  ref: string;
  access: AuthTier;
  call: (actor: Actor, fx: MatrixFixture) => Promise<unknown>;
  assertAllowed?: (result: unknown, fx: MatrixFixture) => void;
  expiredBanAllowed?: boolean;
  isolated?: boolean;
  resourceScoped?: boolean;
};

async function profileBySubject(
  ctx: Ctx["t"],
  subject: string,
): Promise<Id<"userProfile">> {
  const profile = await ctx.run(async (c) =>
    c.db
      .query("userProfile")
      .withIndex("by_userId", (q) =>
        q.eq("userId", resolveTestSubject(ctx, subject)),
      )
      .first(),
  );
  if (!profile) throw new Error(`Missing profile ${subject}`);
  return profile._id;
}

async function setupMatrix(): Promise<MatrixFixture> {
  const ctx = await setupUsers();
  const { organizationId } = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name: "Auth Matrix Lab", slug: "auth-matrix-lab" },
  );

  const inviteAndAccept = async (
    accepter: Pick<Actor, "mutation">,
    email: string,
  ) => {
    const { invitationId } = await ctx.tMaker.mutation(
      api.identity.memberships.inviteMember,
      { organizationId, email, role: "member" },
    );
    await accepter.mutation(api.identity.memberships.acceptInvitation, {
      invitationId,
    });
  };
  await inviteAndAccept(ctx.tHarley, "delivered+harley@resend.dev");
  await inviteAndAccept(ctx.tAera, "delivered+aera@resend.dev");

  const seeded = await ctx.t.run(async (c) => {
    const makerId = await c.db
      .query("userProfile")
      .withIndex("by_userId", (q) =>
        q.eq("userId", resolveTestSubject(ctx.t, "3")),
      )
      .first()
      .then((p) => {
        if (!p) throw new Error("Missing maker profile");
        return p._id;
      });
    const staffId = await c.db.insert("userProfile", {
      userId: "ws-d-staff",
      name: "Matrix Staff",
      email: "matrix-staff@example.test",
      privileges: [],
      platformAdmin: false,
      accountStatus: "active",
    });
    const suspendedId = await c.db.insert("userProfile", {
      userId: "ws-d-suspended",
      name: "Matrix Suspended",
      email: "matrix-suspended@example.test",
      privileges: [],
      platformAdmin: false,
      accountStatus: "suspended",
    });
    const expiredId = await c.db.insert("userProfile", {
      userId: "ws-d-expired-ban",
      name: "Matrix Expired Ban",
      email: "matrix-expired@example.test",
      privileges: [],
      platformAdmin: false,
      accountStatus: "suspended",
      banExpiresAt: Date.now() - 60_000,
    });
    await c.db.insert("userProfile", {
      userId: "ws-d-non-member",
      name: "Matrix Non Member",
      email: "matrix-nonmember@example.test",
      privileges: [],
      platformAdmin: false,
      accountStatus: "active",
    });
    await c.db.insert("userProfile", {
      userId: "ws-d-other-org",
      name: "Matrix Other Org",
      email: "matrix-other@example.test",
      privileges: ["org.create"],
      platformAdmin: false,
      accountStatus: "active",
    });
    const victimId = await c.db.insert("userProfile", {
      userId: "ws-d-victim",
      name: "Matrix Victim",
      email: "matrix-victim@example.test",
      privileges: [],
      platformAdmin: false,
      accountStatus: "active",
    });
    const adminId = await c.db.insert("userProfile", {
      userId: "ws-d-admin",
      name: "Matrix Admin",
      email: "matrix-admin@example.test",
      privileges: [],
      platformAdmin: false,
      accountStatus: "active",
    });
    for (const userProfileId of [
      staffId,
      suspendedId,
      expiredId,
      victimId,
      adminId,
    ]) {
      await c.db.insert("memberships", {
        organizationId,
        userProfileId,
        role:
          userProfileId === staffId
            ? "staff"
            : userProfileId === adminId
              ? "admin"
              : "member",
        status: "active",
      });
    }
    const victimMembership = await c.db
      .query("memberships")
      .withIndex("by_org_user", (q) =>
        q.eq("organizationId", organizationId).eq("userProfileId", victimId),
      )
      .first();
    if (!victimMembership) throw new Error("Missing victim membership");
    return {
      makerId,
      staffId,
      adminId,
      victimMembershipId: victimMembership._id,
    };
  });

  const harleyId = await profileBySubject(ctx.t, "1");
  const aeraId = await profileBySubject(ctx.t, "2");

  const tOther = ctx.t.withIdentity({
    subject: "ws-d-other-org",
    name: "Matrix Other Org",
  });
  const { organizationId: otherOrganizationId } = await tOther.mutation(
    api.identity.organizations.createOrganization,
    { name: "Auth Matrix Other Org", slug: "auth-matrix-other-org" },
  );
  const archivedOrgSlug = "auth-matrix-archived-org";
  await ctx.t.run((c) =>
    c.db.insert("organizations", {
      name: "Auth Matrix Archived Org",
      slug: archivedOrgSlug,
      timeZone: "Asia/Manila",
      currency: "PHP",
      status: "archived",
    }),
  );

  const { priceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBookWithItem,
    {
      organizationId,
      name: "Auth Matrix Pricing",
      currency: "PHP",
      items: [{ itemId: "ticket", kind: "flat", amountCents: 50_000 }],
    },
  );

  const eventTypeSlug = "auth-matrix-workshop";
  const { eventTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: "Auth Matrix Workshop",
      slug: eventTypeSlug,
      description: "Auth matrix workshop",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 10,
      priceBookId,
      category: "Workshop",
      tags: ["matrix"],
    },
  );
  const privateEventTypeSlug = "auth-matrix-private";
  const { eventTypeId: privateEventTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: "Auth Matrix Private Workshop",
      slug: privateEventTypeSlug,
      description: "Private auth matrix workshop",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 4,
      visibility: "private",
      priceBookId,
    },
  );
  const unlistedEventTypeSlug = "auth-matrix-unlisted";
  const { eventTypeId: unlistedEventTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: "Auth Matrix Unlisted Workshop",
      slug: unlistedEventTypeSlug,
      description: "Unlisted auth matrix workshop",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 6,
      visibility: "unlisted",
      priceBookId,
    },
  );
  const hiddenEventTypeSlug = "auth-matrix-hidden";
  const { eventTypeId: hiddenEventTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: "Auth Matrix Hidden Workshop",
      slug: hiddenEventTypeSlug,
      description: "Moderation-hidden auth matrix workshop",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 6,
      visibility: "public",
    },
  );
  await ctx.t.run((c) =>
    c.db.patch("eventTypes", hiddenEventTypeId, {
      moderationStatus: "pending",
      moderationCategory: "spam",
    }),
  );
  const archivedEventTypeSlug = "auth-matrix-archived";
  const { eventTypeId: archivedEventTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: "Auth Matrix Archived Workshop",
      slug: archivedEventTypeSlug,
      description: "Archived auth matrix workshop",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 6,
      visibility: "public",
    },
  );
  await ctx.tMaker.mutation(api.events.eventTypes.archiveEventType, {
    organizationId,
    eventTypeId: archivedEventTypeId,
  });
  const startTime = Date.now() + 7 * 86_400_000;
  const occurrenceEndsAt = startTime + 3_600_000;
  const { occurrenceId } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId,
      eventTypeId,
      startsAt: startTime,
      endsAt: occurrenceEndsAt,
    },
  );
  const { occurrenceId: unlistedOccurrenceId } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId,
      eventTypeId: unlistedEventTypeId,
      startsAt: startTime,
      endsAt: occurrenceEndsAt,
    },
  );
  const { occurrenceId: hiddenOccurrenceId } = await ctx.tMaker.mutation(
    api.events.occurrences.createOccurrence,
    {
      organizationId,
      eventTypeId: hiddenEventTypeId,
      startsAt: startTime,
      endsAt: occurrenceEndsAt,
    },
  );
  await ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
    organizationId,
    eventTypeId: privateEventTypeId,
    startsAt: startTime,
    endsAt: occurrenceEndsAt,
  });
  const { bookingId: memberBookingId } = await ctx.tHarley.mutation(
    api.bookings.bookings.createBooking,
    {
      organizationId,
      kind: "event",
      eventTypeId,
      title: "Auth Matrix Member Booking",
      description: "Auth matrix member booking",
      lines: [
        {
          itemId: "ticket",
          startsAt: startTime + 7_200_000,
          endsAt: startTime + 10_800_000,
        },
      ],
    },
  );
  const memberBookingLine = await ctx.t.run((c) =>
    c.db
      .query("bookingLines")
      .withIndex("by_booking", (q) => q.eq("bookingId", memberBookingId))
      .first(),
  );
  if (!memberBookingLine) throw new Error("Missing member booking line");
  const { materialId } = await ctx.tMaker.mutation(
    api.catalog.materials.createMaterial,
    {
      organizationId,
      name: "Auth Matrix PLA",
      category: "Filament",
      unit: "g",
      initialStockMilli: 1000,
    },
  );
  await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
    organizationId,
    eventTypeId,
    materialIds: [materialId],
  });

  const chatAndFiles = await ctx.t.run(async (c) => {
    const conversationId = await c.db.insert("commsConversations", {
      organizationId,
      title: "Auth Matrix Chat",
      kind: "channel",
      visibility: "private",
      createdBy: seeded.makerId,
      archived: false,
    });
    const threadId = await c.db.insert("commsThreads", {
      organizationId,
      conversationId,
      title: "General",
      createdBy: seeded.makerId,
      archived: false,
      messageCount: 0,
    });
    for (const userProfileId of [
      seeded.makerId,
      harleyId,
      aeraId,
      seeded.staffId,
    ]) {
      await c.db.insert("commsMembers", {
        organizationId,
        conversationId,
        userProfileId,
      });
    }
    const uploadStorageId = await c.storage.store(
      new Blob(["matrix upload"], { type: "image/png" }),
    );
    const memberStorageId = await c.storage.store(
      new Blob(["member clean"], { type: "image/png" }),
    );
    const memberFileId = await c.db.insert("fileRecords", {
      organizationId,
      storageId: memberStorageId,
      originalName: "member-clean.png",
      mimeType: "image/png",
      status: "pending",
      moderationStatus: "clean",
      uploadedBy: harleyId,
    });
    return {
      conversationId,
      threadId,
      uploadStorageId,
      memberStorageId,
      memberFileId,
    };
  });

  let sequence = 0;
  const actors: MatrixActors = {
    anon: ctx.t,
    member: ctx.tHarley,
    owner: ctx.tMaker,
    orgAdmin: ctx.t.withIdentity({
      subject: "ws-d-admin",
      name: "Matrix Admin",
    }),
    platformAdminMember: ctx.tAera,
    staff: ctx.t.withIdentity({
      subject: "ws-d-staff",
      name: "Matrix Staff",
    }),
    suspendedProfile: ctx.t.withIdentity({
      subject: "ws-d-suspended",
      name: "Matrix Suspended",
    }),
    expiredBan: ctx.t.withIdentity({
      subject: "ws-d-expired-ban",
      name: "Matrix Expired Ban",
    }),
    nonMember: ctx.t.withIdentity({
      subject: "ws-d-non-member",
      name: "Matrix Non Member",
    }),
    otherOrgMember: tOther,
  };

  return {
    ctx,
    organizationId,
    otherOrganizationId,
    orgSlug: "auth-matrix-lab",
    eventTypeId,
    eventTypeSlug,
    privateEventTypeId,
    privateEventTypeSlug,
    unlistedEventTypeId,
    unlistedEventTypeSlug,
    hiddenEventTypeId,
    hiddenEventTypeSlug,
    archivedEventTypeId,
    archivedEventTypeSlug,
    archivedOrgSlug,
    priceBookId,
    memberBookingId,
    memberBookingLineId: memberBookingLine._id,
    victimMembershipId: seeded.victimMembershipId,
    occurrenceId,
    occurrenceStartsAt: startTime,
    occurrenceEndsAt,
    unlistedOccurrenceId,
    hiddenOccurrenceId,
    memberProfileId: harleyId,
    materialId,
    conversationId: chatAndFiles.conversationId,
    threadId: chatAndFiles.threadId,
    uploadStorageId: chatAndFiles.uploadStorageId,
    memberStorageId: chatAndFiles.memberStorageId,
    memberFileId: chatAndFiles.memberFileId,
    nextUnique: (prefix) => `${prefix}-${++sequence}`,
    actors,
  };
}

const PUBLIC_FORBIDDEN_KEYS = new Set([
  "moderationStatus",
  "moderationCategory",
  "moderationCategories",
  "moderationTaskId",
  "moderatedAt",
  "createdBy",
  "createdByProfileId",
  "updatedBy",
  "uploadedBy",
  "recordedBy",
  "senderProfileId",
  "sentBy",
  "organizationId",
  "participantProfileId",
  "assignedStaffProfileId",
  "targetProfileId",
  "profileId",
  "userId",
  "priceBookId",
  "storageId",
  "uploadStorageId",
  "memberStorageId",
  "imagesStorageIds",
  "sampleStorageIds",
  "fileId",
  "email",
  "originalName",
  "mimeType",
  "costPerUnitCents",
  "currentStockMilli",
  "costCents",
  "lineCostCents",
  "membershipId",
  "memberships",
  "privileges",
  "banReason",
  "banExpiresAt",
  "accountStatus",
]);
// The public pricing DTO intentionally exposes the active price book id for
// client-side quote/booking correlation; every other location must stay hidden.
const PUBLIC_FORBIDDEN_ALLOWED_PATHS = new Set(["pricing.priceBookId"]);

const PUBLIC_ORGANIZATION_KEYS = [
  "description",
  "name",
  "publicEventTypeCount",
  "slug",
  "timeZone",
  "truncated",
  "websiteUrl",
].sort(compareCodePoints);
const PUBLIC_EVENT_TYPE_BASE_KEYS = [
  "_id",
  "availableDays",
  "capacity",
  "category",
  "description",
  "durationMinutes",
  "fileTypes",
  "images",
  "kind",
  "materials",
  "name",
  "pricing",
  "requirements",
  "resources",
  "samples",
  "slug",
  "status",
  "tags",
  "visibility",
];
const PUBLIC_EVENT_TYPE_LIST_KEYS = [
  ...PUBLIC_EVENT_TYPE_BASE_KEYS,
  "truncated",
].sort(compareCodePoints);
const PUBLIC_EVENT_TYPE_DETAIL_KEYS = [
  ...PUBLIC_EVENT_TYPE_BASE_KEYS,
  "truncated",
  "upcomingOccurrences",
].sort(compareCodePoints);
const PUBLIC_UPCOMING_OCCURRENCE_KEYS = [
  "_id",
  "capacity",
  "endsAt",
  "remainingCapacity",
  "startsAt",
  "truncated",
].sort(compareCodePoints);
const PUBLIC_OCCURRENCE_KEYS = [
  "_id",
  "capacity",
  "endsAt",
  "eventTypeId",
  "registeredCount",
  "remainingCapacity",
  "startsAt",
  "status",
  "truncated",
].sort(compareCodePoints);
const PUBLIC_BOOKED_SLOT_KEYS = [
  "endTime",
  "source",
  "startTime",
  "usageId",
].sort(compareCodePoints);
const PUBLIC_ICAL_KEYS = ["filename", "ics", "truncated"].sort(
  compareCodePoints,
);
const PUBLIC_PRICING_KEYS = [
  "amountCents",
  "currency",
  "items",
  "kind",
  "priceBookId",
  "primaryItemId",
  "variants",
  "version",
].sort(compareCodePoints);
const PUBLIC_MATERIAL_KEYS = [
  "_id",
  "category",
  "color",
  "imageUrl",
  "name",
  "unit",
  "unitPriceCents",
].sort(compareCodePoints);
const DOMAIN_EVENT_LIST_KEYS = [
  "_id",
  "_creationTime",
  "organizationId",
  "aggregateType",
  "aggregateId",
  "eventType",
  "sequence",
  "lane",
  "attempts",
  "consumedAt",
  "nextAttemptAt",
  "lastError",
  "deadLetteredAt",
].sort(compareCodePoints);

function sortedObjectKeys(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.keys(value as Record<string, unknown>).sort(compareCodePoints);
}

function collectForbiddenPublicKeys(value: unknown, prefix: string): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) =>
      collectForbiddenPublicKeys(item, `${prefix}[${index}]`),
    );
  }
  if (!value || typeof value !== "object") return [];
  const leaks: string[] = [];
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const childPath = prefix === "" ? key : `${prefix}.${key}`;
    if (
      PUBLIC_FORBIDDEN_KEYS.has(key) &&
      !PUBLIC_FORBIDDEN_ALLOWED_PATHS.has(childPath)
    ) {
      leaks.push(childPath);
    }
    leaks.push(...collectForbiddenPublicKeys(child, childPath));
  }
  return leaks;
}

function expectPublicPayloadSafe(
  payload: unknown,
  fx: Pick<MatrixFixture, "uploadStorageId" | "memberStorageId">,
  label: string,
): void {
  expect(
    collectForbiddenPublicKeys(payload, ""),
    `${label} private keys`,
  ).toEqual([]);
  const serialized = JSON.stringify(payload);
  expect(serialized, `${label} raw upload storage id`).not.toContain(
    fx.uploadStorageId,
  );
  expect(serialized, `${label} raw member storage id`).not.toContain(
    fx.memberStorageId,
  );
  expect(serialized, `${label} email leak`).not.toMatch(
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
  );
  expect(serialized, `${label} private marker leak`).not.toMatch(
    /delivered\+|imagesStorageIds|sampleStorageIds|moderationStatus|moderationCategory|moderationTaskId|createdByProfileId|organizationId|participantProfileId|storageId|costPerUnitCents|currentStockMilli/i,
  );
}

const ORG_SCOPED_TIERS: ReadonlyArray<AuthTier> = [
  "member",
  "staff",
  "admin",
  "owner",
  "platform-admin",
];

const MATRIX_ENDPOINTS: ReadonlyArray<EndpointCase> = [
  {
    ref: "api.admin.dummyData.clearDummyData",
    access: "owner",
    isolated: true,
    call: (actor, fx) =>
      actor.mutation(api.admin.dummyData.clearDummyData, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result, fx) =>
      expect(result).toMatchObject({
        organizationId: fx.organizationId,
        deleted: expect.any(Object),
      }),
  },
  {
    ref: "api.admin.inbox.getStaffInbox",
    access: "staff",
    call: (actor, fx) =>
      actor.query(api.admin.inbox.getStaffInbox, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({
        decisions: expect.any(Array),
        moneyToVerify: expect.any(Array),
        generatedAt: expect.any(Number),
      }),
  },
  {
    ref: "api.auth.getCurrentUser",
    access: "authenticated",
    call: (actor) => actor.query(api.auth.getCurrentUser, {}),
    assertAllowed: (result) =>
      expect(result).toMatchObject({ subject: expect.any(String) }),
  },
  {
    ref: "api.bookings.availability.getBookedTimeSlots",
    access: "public",
    call: (actor, fx) =>
      actor.query(api.bookings.availability.getBookedTimeSlots, {
        orgSlug: fx.orgSlug,
        eventTypeId: fx.eventTypeId,
        date: fx.occurrenceStartsAt,
      }),
    assertAllowed: (result, fx) => {
      expect(Array.isArray(result)).toBe(true);
      const slots = result as Array<Record<string, unknown>>;
      expect(
        slots.some(
          (slot) =>
            slot.usageId === fx.occurrenceId && slot.source === "occurrence",
        ),
      ).toBe(true);
      for (const slot of slots) {
        expect(sortedObjectKeys(slot)).toEqual(PUBLIC_BOOKED_SLOT_KEYS);
        expectPublicPayloadSafe(slot, fx, "getBookedTimeSlots endpoint");
      }
    },
  },
  {
    ref: "api.bookings.bookings.createBooking",
    access: "member",
    expiredBanAllowed: true,
    call: (actor, fx) =>
      actor.mutation(api.bookings.bookings.createBooking, {
        organizationId: fx.organizationId,
        kind: "resource_booking",
        title: "Auth matrix booking",
        description: "Matrix booking",
        lines: [],
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({ bookingId: expect.any(String) }),
  },
  {
    ref: "api.bookings.bookings.getBooking",
    access: "member",
    call: (actor, fx) =>
      actor.query(api.bookings.bookings.getBooking, {
        organizationId: fx.organizationId,
        bookingId: fx.memberBookingId,
      }),
    assertAllowed: (result, fx) =>
      expect(result).toMatchObject({
        _id: fx.memberBookingId,
        title: "Auth Matrix Member Booking",
      }),
  },
  {
    ref: "api.bookings.bookings.updateBookingDetails",
    access: "member",
    call: (actor, fx) =>
      actor.mutation(api.bookings.bookings.updateBookingDetails, {
        organizationId: fx.organizationId,
        bookingId: fx.memberBookingId,
        notes: `Auth matrix notes ${fx.nextUnique("notes")}`,
      }),
    assertAllowed: (result) => expect(result).toBeNull(),
  },
  {
    ref: "api.bookings.lines.updateBookingLine",
    access: "staff",
    call: (actor, fx) =>
      actor.mutation(api.bookings.lines.updateBookingLine, {
        organizationId: fx.organizationId,
        bookingId: fx.memberBookingId,
        lineId: fx.memberBookingLineId,
      }),
    assertAllowed: (result, fx) =>
      expect(result).toMatchObject({ lineId: fx.memberBookingLineId }),
  },
  {
    ref: "api.bookings.outbox.listDomainEvents",
    access: "staff",
    call: (actor, fx) =>
      actor.query(api.bookings.outbox.listDomainEvents, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result, fx) => {
      expect(Array.isArray(result)).toBe(true);
      const rows = result as Array<Record<string, unknown>>;
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.length).toBeLessThanOrEqual(100);
      for (const row of rows) {
        expect(sortedObjectKeys(row)).toEqual(DOMAIN_EVENT_LIST_KEYS);
        expect(row.organizationId).toBe(fx.organizationId);
        expect(row).not.toHaveProperty("payload");
        expect(row).not.toHaveProperty("snapshot");
      }
    },
  },
  {
    ref: "api.bookings.paymentIntents.createPaymentIntent",
    access: "member",
    call: (actor, fx) =>
      actor.mutation(api.bookings.paymentIntents.createPaymentIntent, {
        organizationId: fx.organizationId,
        bookingId: fx.memberBookingId,
        amountCents: 100,
        provider: "stub",
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({
        intentId: expect.any(String),
        status: "requiresAction",
        externalRef: expect.any(String),
      }),
  },
  {
    ref: "api.bookings.payments.listPayments",
    access: "member",
    call: (actor, fx) =>
      actor.query(api.bookings.payments.listPayments, {
        organizationId: fx.organizationId,
        bookingId: fx.memberBookingId,
      }),
    assertAllowed: (result) => expect(Array.isArray(result)).toBe(true),
  },
  {
    ref: "api.bookings.queries.getBookingDetails",
    access: "member",
    call: (actor, fx) =>
      actor.query(api.bookings.queries.getBookingDetails, {
        organizationId: fx.organizationId,
        bookingId: fx.memberBookingId,
      }),
    assertAllowed: (result, fx) =>
      expect(result).toMatchObject({
        _id: fx.memberBookingId,
        bookingId: fx.memberBookingId,
        title: "Auth Matrix Member Booking",
      }),
  },
  {
    ref: "api.calendar.booking.getCalendarFrame",
    access: "member",
    expiredBanAllowed: true,
    call: (actor, fx) =>
      actor.query(api.calendar.booking.getCalendarFrame, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result) => {
      expect(result).toMatchObject({
        services: expect.any(Array),
        resources: expect.any(Array),
      });
      expect(["client", "maker", "admin"]).toContain(
        (result as { role?: unknown }).role,
      );
    },
  },
  {
    ref: "api.catalog.materials.adjustStock",
    access: "staff",
    call: (actor, fx) =>
      actor.mutation(api.catalog.materials.adjustStock, {
        organizationId: fx.organizationId,
        materialId: fx.materialId,
        deltaMilli: 100,
        reason: "adjustment",
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({ currentStockMilli: expect.any(Number) }),
  },
  {
    ref: "api.catalog.materials.listMaterials",
    access: "member",
    call: (actor, fx) =>
      actor.query(api.catalog.materials.listMaterials, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result) => expect(Array.isArray(result)).toBe(true),
  },
  {
    ref: "api.catalog.priceBooks.listPriceBooks",
    access: "member",
    call: (actor, fx) =>
      actor.query(api.catalog.priceBooks.listPriceBooks, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result) =>
      expect(result).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "Auth Matrix Pricing" }),
        ]),
      ),
  },
  {
    ref: "api.catalog.resources.createResource",
    access: "staff",
    call: (actor, fx) =>
      actor.mutation(api.catalog.resources.createResource, {
        organizationId: fx.organizationId,
        name: "Auth Matrix Resource",
        category: "machine",
        type: "laser",
        description: "Matrix resource",
        quantityTotal: 1,
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({ resourceId: expect.any(String) }),
  },
  {
    ref: "api.catalog.resources.listResources",
    access: "member",
    call: (actor, fx) =>
      actor.query(api.catalog.resources.listResources, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result) => expect(Array.isArray(result)).toBe(true),
  },
  {
    ref: "api.comms.chat.createConversation",
    access: "member",
    call: (actor, fx) =>
      actor.mutation(api.comms.chat.createConversation, {
        organizationId: fx.organizationId,
        title: "Auth Matrix Conversation",
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({ conversationId: expect.any(String) }),
  },
  {
    ref: "api.comms.chat.sendMessage",
    access: "member",
    call: (actor, fx) =>
      actor.mutation(api.comms.chat.sendMessage, {
        organizationId: fx.organizationId,
        conversationId: fx.conversationId,
        threadId: fx.threadId,
        content: "Auth matrix message",
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({
        messageId: expect.any(String),
        deduplicated: false,
      }),
  },
  {
    ref: "api.comms.presence.heartbeat",
    access: "member",
    call: (actor, fx) =>
      actor.mutation(api.comms.presence.heartbeat, {
        organizationId: fx.organizationId,
        conversationId: fx.conversationId,
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({ expiresAt: expect.any(Number) }),
  },
  {
    ref: "api.content.moderation.validateTextContent",
    access: "member",
    expiredBanAllowed: true,
    call: (actor, fx) =>
      actor.action(api.content.moderation.validateTextContent, {
        organizationId: fx.organizationId,
        texts: ["auth matrix text"],
      }),
    assertAllowed: (result) =>
      expect(result).toEqual({ flagged: false, categories: "" }),
  },
  {
    ref: "api.content.moderationQueue.retryTargetModeration",
    access: "staff",
    call: async (actor, fx) => {
      await fx.ctx.t.run((c) =>
        c.db.patch("eventTypes", fx.privateEventTypeId, {
          moderationStatus: "failed",
          moderationCategory: undefined,
          moderationTaskId: undefined,
        }),
      );
      return actor.mutation(api.content.moderationQueue.retryTargetModeration, {
        organizationId: fx.organizationId,
        targetType: "eventType",
        targetId: fx.privateEventTypeId,
      });
    },
    assertAllowed: (result) =>
      expect(result).toMatchObject({ taskId: null, bypassed: true }),
  },
  {
    ref: "api.events.eventTypes.getEventTypeBySlug",
    access: "staff",
    call: (actor, fx) =>
      actor.query(api.events.eventTypes.getEventTypeBySlug, {
        organizationId: fx.organizationId,
        slug: fx.eventTypeSlug,
      }),
    assertAllowed: (result, fx) =>
      expect(result).toMatchObject({
        _id: fx.eventTypeId,
        slug: fx.eventTypeSlug,
      }),
  },
  {
    ref: "api.events.eventTypes.listEventTypes",
    access: "member",
    call: (actor, fx) =>
      actor.query(api.events.eventTypes.listEventTypes, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result, fx) =>
      expect(result).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ _id: fx.eventTypeId }),
        ]),
      ),
  },
  {
    ref: "api.events.feedback.getMyFeedback",
    access: "member",
    call: (actor, fx) =>
      actor.query(api.events.feedback.getMyFeedback, {
        organizationId: fx.organizationId,
        occurrenceId: fx.occurrenceId,
      }),
    assertAllowed: (result) => expect(result).toBeNull(),
  },
  {
    ref: "api.events.occurrences.listUpcomingOccurrences",
    access: "member",
    call: (actor, fx) =>
      actor.query(api.events.occurrences.listUpcomingOccurrences, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result, fx) =>
      expect(result).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ _id: fx.occurrenceId }),
        ]),
      ),
  },
  {
    ref: "api.events.registrations.exportOccurrenceCsv",
    access: "staff",
    call: (actor, fx) =>
      actor.query(api.events.registrations.exportOccurrenceCsv, {
        organizationId: fx.organizationId,
        occurrenceId: fx.occurrenceId,
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({
        filename: expect.stringContaining(".csv"),
        csv: expect.any(String),
      }),
  },
  {
    ref: "api.events.registrations.registerForOccurrence",
    access: "member",
    expiredBanAllowed: true,
    call: (actor, fx) =>
      actor.mutation(api.events.registrations.registerForOccurrence, {
        organizationId: fx.organizationId,
        occurrenceId: fx.occurrenceId,
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({
        registrationId: expect.any(String),
        status: "registered",
      }),
  },
  {
    ref: "api.events.workshopEvents.listWorkshopEvents",
    access: "member",
    call: (actor, fx) =>
      actor.query(api.events.workshopEvents.listWorkshopEvents, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({
        upcoming: expect.any(Array),
        past: expect.any(Array),
      }),
  },
  {
    ref: "api.filesGateway.admin.listModeratableFiles",
    access: "staff",
    call: (actor, fx) =>
      actor.query(api.filesGateway.admin.listModeratableFiles, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result) => expect(Array.isArray(result)).toBe(true),
  },
  {
    ref: "api.filesGateway.files.generateUploadUrl",
    access: "authenticated",
    call: (actor) =>
      actor.mutation(api.filesGateway.files.generateUploadUrl, {}),
    assertAllowed: (result) => expect(typeof result).toBe("string"),
  },
  {
    ref: "api.filesGateway.files.getFileUrl",
    access: "authenticated",
    resourceScoped: true,
    call: (actor, fx) =>
      actor.query(api.filesGateway.files.getFileUrl, {
        fileId: fx.memberFileId,
      }),
    assertAllowed: (result) => expect(typeof result).toBe("string"),
  },
  {
    ref: "api.filesGateway.files.trackUpload",
    access: "authenticated",
    call: async (actor, fx) => {
      const upload = await fx.ctx.t.run((c) =>
        c.storage.store(
          new Blob(["auth matrix upload"], { type: "image/png" }),
        ),
      );
      return actor.action(api.filesGateway.files.trackUpload, {
        originalName: `${fx.nextUnique("matrix-upload")}.png`,
        upload,
        size: 18,
        type: "image/png",
      });
    },
    assertAllowed: (result) =>
      expect(result).toMatchObject({ fileId: expect.any(String) }),
  },
  {
    ref: "api.identity.memberships.inviteMember",
    access: "admin",
    call: (actor, fx) =>
      actor.mutation(api.identity.memberships.inviteMember, {
        organizationId: fx.organizationId,
        email: `${fx.nextUnique("invite")}@example.test`,
        role: "member",
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({ invitationId: expect.any(String) }),
  },
  {
    ref: "api.identity.memberships.listAssignableStaff",
    access: "staff",
    call: (actor, fx) =>
      actor.query(api.identity.memberships.listAssignableStaff, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result) => expect(Array.isArray(result)).toBe(true),
  },
  {
    ref: "api.identity.memberships.listMembers",
    access: "member",
    call: (actor, fx) =>
      actor.query(api.identity.memberships.listMembers, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result) => expect(Array.isArray(result)).toBe(true),
  },
  {
    ref: "api.identity.memberships.suspendMember",
    access: "admin",
    call: (actor, fx) =>
      actor.mutation(api.identity.memberships.suspendMember, {
        organizationId: fx.organizationId,
        membershipId: fx.victimMembershipId,
      }),
    assertAllowed: (result) => expect(result).toBeNull(),
  },
  {
    ref: "api.identity.organizations.archiveOrganization",
    access: "owner",
    isolated: true,
    call: (actor, fx) =>
      actor.mutation(api.identity.organizations.archiveOrganization, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result) => expect(result).toBeNull(),
  },
  {
    ref: "api.identity.organizations.createOrganization",
    access: "org-create",
    call: (actor, fx) => {
      const suffix = fx.nextUnique("org");
      return actor.mutation(api.identity.organizations.createOrganization, {
        name: `Auth Matrix Created ${suffix}`,
        slug: `auth-matrix-created-${suffix}`,
      });
    },
    assertAllowed: (result) =>
      expect(result).toMatchObject({
        organizationId: expect.any(String),
        slug: expect.stringContaining("auth-matrix-created-"),
      }),
  },
  {
    ref: "api.identity.organizations.getOrganization",
    access: "member",
    call: (actor, fx) =>
      actor.query(api.identity.organizations.getOrganization, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result, fx) =>
      expect(result).toMatchObject({
        _id: fx.organizationId,
        slug: fx.orgSlug,
      }),
  },
  {
    ref: "api.identity.organizations.updateOrganization",
    access: "admin",
    call: (actor, fx) =>
      actor.mutation(api.identity.organizations.updateOrganization, {
        organizationId: fx.organizationId,
        description: "Auth matrix update",
      }),
    assertAllowed: (result) => expect(result).toBeNull(),
  },
  {
    ref: "api.identity.profiles.getMyProfile",
    access: "authenticated",
    call: (actor) => actor.query(api.identity.profiles.getMyProfile, {}),
    assertAllowed: (result) =>
      expect(result).toMatchObject({
        role: expect.any(String),
        memberships: expect.any(Array),
      }),
  },
  {
    ref: "api.identity.profiles.requestBanUser",
    access: "platform-admin",
    call: (actor, fx) =>
      actor.mutation(api.identity.profiles.requestBanUser, {
        organizationId: fx.organizationId,
        profileId: fx.memberProfileId,
        reason: "auth matrix probe",
      }),
    assertAllowed: (result) => expect(result).toBeNull(),
  },
  {
    ref: "api.identity.profiles.requestUnbanUser",
    access: "platform-admin",
    call: (actor, fx) =>
      actor.mutation(api.identity.profiles.requestUnbanUser, {
        organizationId: fx.organizationId,
        profileId: fx.memberProfileId,
      }),
    assertAllowed: (result) => expect(result).toBeNull(),
  },
  {
    ref: "api.notify.announcements.sendAnnouncement",
    access: "staff",
    call: (actor, fx) =>
      actor.mutation(api.notify.announcements.sendAnnouncement, {
        organizationId: fx.organizationId,
        occurrenceId: fx.occurrenceId,
        title: `Auth Matrix Announcement ${fx.nextUnique("announcement")}`,
        message: "Auth matrix announcement body",
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({
        announcementId: expect.any(String),
        recipientCount: expect.any(Number),
      }),
  },
  {
    ref: "api.notify.preferences.getMyNotificationPreferences",
    access: "member",
    call: (actor, fx) =>
      actor.query(api.notify.preferences.getMyNotificationPreferences, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result) =>
      expect(result).toEqual({
        remindersOptOut: false,
        announcementsOptOut: false,
      }),
  },
  {
    ref: "api.notify.preferences.setMyNotificationPreferences",
    access: "member",
    expiredBanAllowed: true,
    call: (actor, fx) =>
      actor.mutation(api.notify.preferences.setMyNotificationPreferences, {
        organizationId: fx.organizationId,
        remindersOptOut: true,
        announcementsOptOut: false,
      }),
    assertAllowed: (result) =>
      expect(result).toEqual({
        remindersOptOut: true,
        announcementsOptOut: false,
      }),
  },
  {
    ref: "api.notify.queue.listMyNotifications",
    access: "member",
    call: (actor, fx) =>
      actor.query(api.notify.queue.listMyNotifications, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result) => expect(Array.isArray(result)).toBe(true),
  },
  {
    ref: "api.notify.queue.listNotifications",
    access: "staff",
    call: (actor, fx) =>
      actor.query(api.notify.queue.listNotifications, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result) => expect(Array.isArray(result)).toBe(true),
  },
  {
    ref: "api.notify.reminders.listReminders",
    access: "staff",
    call: (actor, fx) =>
      actor.query(api.notify.reminders.listReminders, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result) => expect(Array.isArray(result)).toBe(true),
  },
  {
    ref: "api.notify.settings.getNotificationSettings",
    access: "staff",
    call: (actor, fx) =>
      actor.query(api.notify.settings.getNotificationSettings, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({
        quietHoursEnabled: expect.any(Boolean),
        reminderOffsetsMinutes: expect.any(Array),
      }),
  },
  {
    ref: "api.notify.settings.upsertNotificationSettings",
    access: "admin",
    call: (actor, fx) =>
      actor.mutation(api.notify.settings.upsertNotificationSettings, {
        organizationId: fx.organizationId,
        quietHoursEnabled: false,
        quietHoursStartMinute: 1320,
        quietHoursEndMinute: 420,
        reminderOffsetsMinutes: [30],
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({
        quietHoursEnabled: false,
        reminderOffsetsMinutes: [30],
      }),
  },
  {
    ref: "api.notify.templates.listNotificationTemplates",
    access: "staff",
    call: (actor, fx) =>
      actor.query(api.notify.templates.listNotificationTemplates, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result) => expect(Array.isArray(result)).toBe(true),
  },
  {
    ref: "api.notify.templates.upsertNotificationTemplate",
    access: "admin",
    call: (actor, fx) =>
      actor.mutation(api.notify.templates.upsertNotificationTemplate, {
        organizationId: fx.organizationId,
        key: "booking.created",
        channel: "email",
        subjectTemplate: "Auth matrix template",
        bodyTemplate: "Auth matrix template body",
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({ templateId: expect.any(String) }),
  },
  {
    ref: "api.publishing.discovery.getPublicOrganization",
    access: "public",
    call: (actor, fx) =>
      actor.query(api.publishing.discovery.getPublicOrganization, {
        orgSlug: fx.orgSlug,
      }),
    assertAllowed: (result, fx) => {
      const org = result as Record<string, unknown>;
      expect(org).toMatchObject({
        name: "Auth Matrix Lab",
        slug: "auth-matrix-lab",
        publicEventTypeCount: 1,
      });
      expect(sortedObjectKeys(org)).toEqual(PUBLIC_ORGANIZATION_KEYS);
      expectPublicPayloadSafe(org, fx, "getPublicOrganization endpoint");
    },
  },
  {
    ref: "api.publishing.discovery.listPublicEventTypes",
    access: "public",
    call: (actor, fx) =>
      actor.query(api.publishing.discovery.listPublicEventTypes, {
        orgSlug: fx.orgSlug,
      }),
    assertAllowed: (result, fx) => {
      expect(Array.isArray(result)).toBe(true);
      const types = result as Array<Record<string, unknown>>;
      expect(types.map((type) => type.slug)).toEqual([fx.eventTypeSlug]);
      expect(types).toMatchObject([
        { visibility: "public", name: "Auth Matrix Workshop" },
      ]);
      for (const type of types) {
        expect(sortedObjectKeys(type)).toEqual(PUBLIC_EVENT_TYPE_LIST_KEYS);
        expectPublicPayloadSafe(type, fx, "listPublicEventTypes endpoint");
      }
    },
  },
  {
    ref: "api.publishing.discovery.getPublicEventType",
    access: "public",
    call: (actor, fx) =>
      actor.query(api.publishing.discovery.getPublicEventType, {
        orgSlug: fx.orgSlug,
        slug: fx.eventTypeSlug,
      }),
    assertAllowed: (result, fx) => {
      expect(result).toMatchObject({
        _id: fx.eventTypeId,
        slug: fx.eventTypeSlug,
        visibility: "public",
        name: "Auth Matrix Workshop",
        upcomingOccurrences: expect.any(Array),
      });
      expect(sortedObjectKeys(result)).toEqual(PUBLIC_EVENT_TYPE_DETAIL_KEYS);
      expectPublicPayloadSafe(result, fx, "getPublicEventType endpoint");
      expect(result).toMatchObject({
        upcomingOccurrences: expect.arrayContaining([
          expect.objectContaining({ _id: fx.occurrenceId }),
        ]),
      });
    },
  },
  {
    ref: "api.publishing.discovery.listPublicOccurrences",
    access: "public",
    call: (actor, fx) =>
      actor.query(api.publishing.discovery.listPublicOccurrences, {
        orgSlug: fx.orgSlug,
      }),
    assertAllowed: (result, fx) => {
      expect(Array.isArray(result)).toBe(true);
      const rows = result as Array<Record<string, unknown>>;
      expect(rows).toMatchObject([
        { _id: fx.occurrenceId, eventTypeId: fx.eventTypeId },
      ]);
      for (const row of rows) {
        expect(sortedObjectKeys(row)).toEqual(PUBLIC_OCCURRENCE_KEYS);
        expectPublicPayloadSafe(row, fx, "listPublicOccurrences endpoint");
      }
    },
  },
  {
    ref: "api.publishing.discovery.getPublicEventIcal",
    access: "public",
    call: (actor, fx) =>
      actor.query(api.publishing.discovery.getPublicEventIcal, {
        orgSlug: fx.orgSlug,
        eventTypeSlug: fx.eventTypeSlug,
      }),
    assertAllowed: (result, fx) => {
      const ical = result as {
        filename: string;
        ics: string;
        truncated: boolean;
      };
      expect(sortedObjectKeys(ical)).toEqual(PUBLIC_ICAL_KEYS);
      expect(ical.filename).toBe(`${fx.orgSlug}-${fx.eventTypeSlug}.ics`);
      expect(ical.truncated).toBe(false);
      expect(ical.ics).toContain("BEGIN:VCALENDAR");
      expect(ical.ics).toContain("Auth Matrix Workshop");
      expectPublicPayloadSafe(ical, fx, "getPublicEventIcal endpoint");
    },
  },
  {
    ref: "api.reporting.exports.exportBookingsCsv",
    access: "staff",
    call: (actor, fx) =>
      actor.query(api.reporting.exports.exportBookingsCsv, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({
        filename: expect.any(String),
        csv: expect.any(String),
      }),
  },
  {
    ref: "api.reporting.exports.getOrgAnalyticsSummary",
    access: "staff",
    call: (actor, fx) =>
      actor.query(api.reporting.exports.getOrgAnalyticsSummary, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({
        totalBookings: expect.any(Number),
        totalRevenueCents: expect.any(Number),
        truncated: expect.any(Boolean),
      }),
  },
  {
    ref: "api.webhooks.endpoints.createWebhookEndpoint",
    access: "admin",
    call: (actor, fx) =>
      actor.mutation(api.webhooks.endpoints.createWebhookEndpoint, {
        organizationId: fx.organizationId,
        url: `https://example.org/auth-matrix-${fx.nextUnique("hook")}`,
        secret: "auth-matrix-secret-0123456789abcdefghijkl",
      }),
    assertAllowed: (result) =>
      expect(result).toMatchObject({
        endpointId: expect.any(String),
        secret: expect.any(String),
      }),
  },
  {
    ref: "api.webhooks.endpoints.listWebhookEndpoints",
    access: "admin",
    call: (actor, fx) =>
      actor.query(api.webhooks.endpoints.listWebhookEndpoints, {
        organizationId: fx.organizationId,
      }),
    assertAllowed: (result) => expect(Array.isArray(result)).toBe(true),
  },
];

function isOrgScoped(endpoint: EndpointCase): boolean {
  return ORG_SCOPED_TIERS.includes(endpoint.access);
}

function sharedEndpoints(): EndpointCase[] {
  return MATRIX_ENDPOINTS.filter((endpoint) => !endpoint.isolated);
}

function endpointByRef(ref: string): EndpointCase {
  const found = MATRIX_ENDPOINTS.find((endpoint) => endpoint.ref === ref);
  if (!found) throw new Error(`Missing runtime auth matrix endpoint: ${ref}`);
  return found;
}

function rejectionPattern(endpoint: EndpointCase): RegExp {
  if (endpoint.access === "platform-admin") {
    return /Forbidden: platform\.admin required/;
  }
  if (endpoint.access === "org-create") {
    return /Forbidden: org\.create privilege required/;
  }
  return /Forbidden: insufficient-role/;
}

async function expectRejected(
  ref: string,
  promise: Promise<unknown>,
  pattern: RegExp,
): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  expect(caught, `${ref} should reject`).toBeInstanceOf(Error);
  expect((caught as Error).message, ref).toMatch(pattern);
}

type SeederEnvKey = "VITE_ENV" | "ENABLE_DUMMY_SEEDER" | "CONVEX_DEPLOYMENT";

async function withDummySeederEnv<T>(fn: () => Promise<T>): Promise<T> {
  const keys: SeederEnvKey[] = [
    "VITE_ENV",
    "ENABLE_DUMMY_SEEDER",
    "CONVEX_DEPLOYMENT",
  ];
  const previous = new Map<SeederEnvKey, string | undefined>();
  for (const key of keys) {
    previous.set(key, process.env[key]);
  }
  process.env.VITE_ENV = "development";
  process.env.ENABLE_DUMMY_SEEDER = "true";
  delete process.env.CONVEX_DEPLOYMENT;
  try {
    return await fn();
  } finally {
    for (const key of keys) {
      const value = previous.get(key);
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

async function withDisabledDummySeederEnv<T>(fn: () => Promise<T>): Promise<T> {
  const keys: SeederEnvKey[] = [
    "VITE_ENV",
    "ENABLE_DUMMY_SEEDER",
    "CONVEX_DEPLOYMENT",
  ];
  const previous = new Map<SeederEnvKey, string | undefined>();
  for (const key of keys) {
    previous.set(key, process.env[key]);
    delete process.env[key];
  }
  try {
    return await fn();
  } finally {
    for (const key of keys) {
      const value = previous.get(key);
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

describe("runtime authz wrapper matrix", () => {
  test("runtime matrix matches the curated contract for every endpoint and module", () => {
    const matrixRefs = new Set<string>();
    const runtimeModules = new Set<string>();
    for (const endpoint of MATRIX_ENDPOINTS) {
      expect(matrixRefs.has(endpoint.ref), `duplicate ${endpoint.ref}`).toBe(
        false,
      );
      matrixRefs.add(endpoint.ref);
      const contract = AUTH_MATRIX_CONTRACT[endpoint.ref];
      expect(contract, `missing contract entry ${endpoint.ref}`).toBeDefined();
      if (!contract) continue;
      expect(endpoint.access, `${endpoint.ref} tier`).toBe(contract.tier);
      expect(contract.runtimeCovered, `${endpoint.ref} runtimeCovered`).toBe(
        true,
      );
      runtimeModules.add(contract.module);
    }
    const coveredRefs = Object.values(AUTH_MATRIX_CONTRACT)
      .filter((entry) => entry.runtimeCovered)
      .map((entry) => entry.ref)
      .sort(compareCodePoints);
    expect([...matrixRefs].sort(compareCodePoints)).toEqual(coveredRefs);
    const contractModules = new Set(
      Object.values(AUTH_MATRIX_CONTRACT).map((entry) => entry.module),
    );
    expect([...runtimeModules].sort(compareCodePoints)).toEqual(
      [...contractModules].sort(compareCodePoints),
    );
  });

  test("publicQuery endpoints allow anonymous access and return public-only DTOs", async () => {
    const fx = await setupMatrix();
    const anon = fx.actors.anon;
    const publicCases = PUBLIC_ENDPOINT_ALLOWLIST.map((ref) => {
      const contract = AUTH_MATRIX_CONTRACT[ref];
      expect(
        contract,
        `contract entry for public endpoint ${ref}`,
      ).toBeDefined();
      if (!contract) throw new Error(`Missing contract ${ref}`);
      expect(contract.wrapper, `${ref} wrapper`).toBe("publicQuery");
      expect(contract.tier, `${ref} tier`).toBe("public");
      expect(contract.runtimeCovered, `${ref} runtimeCovered`).toBe(true);
      return endpointByRef(ref);
    });
    for (const endpoint of publicCases) {
      expect(endpoint.access, `${endpoint.ref} runtime tier`).toBe("public");
      const result = await endpoint.call(anon, fx);
      endpoint.assertAllowed?.(result, fx);
    }
    expect(
      sharedEndpoints()
        .filter((endpoint) => endpoint.access === "public")
        .map((endpoint) => endpoint.ref)
        .sort(compareCodePoints),
    ).toEqual([...PUBLIC_ENDPOINT_ALLOWLIST]);

    // Public organization DTO: exact key set, public count only.
    const publicOrganization = await anon.query(
      api.publishing.discovery.getPublicOrganization,
      { orgSlug: fx.orgSlug },
    );
    expect(sortedObjectKeys(publicOrganization)).toEqual(
      PUBLIC_ORGANIZATION_KEYS,
    );
    expect(publicOrganization).toMatchObject({
      name: "Auth Matrix Lab",
      slug: fx.orgSlug,
      publicEventTypeCount: 1,
    });
    expectPublicPayloadSafe(publicOrganization, fx, "getPublicOrganization");

    // Public listing DTO: exact row and nested material/pricing key sets;
    // only the public moderation-visible event type is returned.
    const publicTypes = await anon.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: fx.orgSlug },
    );
    expect(publicTypes.map((type) => type.slug)).toEqual([fx.eventTypeSlug]);
    const publicType = publicTypes[0];
    if (!publicType) throw new Error("Missing listed public event type");
    expect(sortedObjectKeys(publicType)).toEqual(PUBLIC_EVENT_TYPE_LIST_KEYS);
    expect(publicType).toMatchObject({
      _id: fx.eventTypeId,
      visibility: "public",
      name: "Auth Matrix Workshop",
      pricing: { kind: "WORKSHOP", priceBookId: fx.priceBookId },
    });
    expect(sortedObjectKeys(publicType.pricing)).toEqual(PUBLIC_PRICING_KEYS);
    expect(publicType.materials).toHaveLength(1);
    expect(sortedObjectKeys(publicType.materials[0])).toEqual(
      PUBLIC_MATERIAL_KEYS,
    );
    expectPublicPayloadSafe(publicType, fx, "listPublicEventTypes row");

    // Public detail DTO plus upcoming occurrence projection.
    const publicDetail = await anon.query(
      api.publishing.discovery.getPublicEventType,
      { orgSlug: fx.orgSlug, slug: fx.eventTypeSlug },
    );
    expect(sortedObjectKeys(publicDetail)).toEqual(
      PUBLIC_EVENT_TYPE_DETAIL_KEYS,
    );
    expect(publicDetail).toMatchObject({
      _id: fx.eventTypeId,
      slug: fx.eventTypeSlug,
      visibility: "public",
      name: "Auth Matrix Workshop",
      pricing: { kind: "WORKSHOP", priceBookId: fx.priceBookId },
    });
    expect(publicDetail?.upcomingOccurrences).toHaveLength(1);
    const upcoming = publicDetail?.upcomingOccurrences[0];
    if (!upcoming) throw new Error("Missing public upcoming occurrence");
    expect(upcoming._id).toBe(fx.occurrenceId);
    expect(sortedObjectKeys(upcoming)).toEqual(PUBLIC_UPCOMING_OCCURRENCE_KEYS);
    expectPublicPayloadSafe(publicDetail, fx, "getPublicEventType public");

    // Unlisted visibility is reachable only by explicit slug/id, never from
    // listing/counts; private, moderation-hidden and archived are not exposed.
    const unlistedDetail = await anon.query(
      api.publishing.discovery.getPublicEventType,
      { orgSlug: fx.orgSlug, slug: fx.unlistedEventTypeSlug },
    );
    expect(sortedObjectKeys(unlistedDetail)).toEqual(
      PUBLIC_EVENT_TYPE_DETAIL_KEYS,
    );
    expect(unlistedDetail).toMatchObject({
      _id: fx.unlistedEventTypeId,
      slug: fx.unlistedEventTypeSlug,
      visibility: "unlisted",
      name: "Auth Matrix Unlisted Workshop",
    });
    expect(
      unlistedDetail?.upcomingOccurrences.map((occurrence) => occurrence._id),
    ).toContain(fx.unlistedOccurrenceId);
    expectPublicPayloadSafe(unlistedDetail, fx, "getPublicEventType unlisted");
    for (const slug of [
      fx.privateEventTypeSlug,
      fx.hiddenEventTypeSlug,
      fx.archivedEventTypeSlug,
    ]) {
      expect(
        await anon.query(api.publishing.discovery.getPublicEventType, {
          orgSlug: fx.orgSlug,
          slug,
        }),
        `getPublicEventType hides ${slug}`,
      ).toBeNull();
    }

    // Public occurrences: unfiltered list exposes only public visible types;
    // explicit unlisted filter works; private/hidden/archived return nothing.
    const publicOccurrences = await anon.query(
      api.publishing.discovery.listPublicOccurrences,
      { orgSlug: fx.orgSlug },
    );
    expect(publicOccurrences.map((row) => row._id)).toEqual([fx.occurrenceId]);
    const publicOccurrence = publicOccurrences[0];
    if (!publicOccurrence) throw new Error("Missing public occurrence");
    expect(sortedObjectKeys(publicOccurrence)).toEqual(PUBLIC_OCCURRENCE_KEYS);
    expectPublicPayloadSafe(publicOccurrence, fx, "listPublicOccurrences row");
    const unlistedOccurrences = await anon.query(
      api.publishing.discovery.listPublicOccurrences,
      { orgSlug: fx.orgSlug, eventTypeId: fx.unlistedEventTypeId },
    );
    expect(unlistedOccurrences.map((row) => row._id)).toEqual([
      fx.unlistedOccurrenceId,
    ]);
    for (const eventTypeId of [
      fx.privateEventTypeId,
      fx.hiddenEventTypeId,
      fx.archivedEventTypeId,
    ]) {
      expect(
        await anon.query(api.publishing.discovery.listPublicOccurrences, {
          orgSlug: fx.orgSlug,
          eventTypeId,
        }),
        `listPublicOccurrences hides ${eventTypeId}`,
      ).toEqual([]);
    }

    // Public availability: explicit unlisted id is readable, while private,
    // moderation-hidden and archived event types never expose slots.
    const unlistedSlots = await anon.query(
      api.bookings.availability.getBookedTimeSlots,
      {
        orgSlug: fx.orgSlug,
        eventTypeId: fx.unlistedEventTypeId,
        date: fx.occurrenceStartsAt,
      },
    );
    expect(Array.isArray(unlistedSlots)).toBe(true);
    expect(
      unlistedSlots.some(
        (slot) =>
          slot.usageId === fx.unlistedOccurrenceId &&
          slot.source === "occurrence",
      ),
    ).toBe(true);
    for (const slot of unlistedSlots) {
      expect(sortedObjectKeys(slot)).toEqual(PUBLIC_BOOKED_SLOT_KEYS);
    }
    for (const eventTypeId of [
      fx.privateEventTypeId,
      fx.hiddenEventTypeId,
      fx.archivedEventTypeId,
    ]) {
      expect(
        await anon.query(api.bookings.availability.getBookedTimeSlots, {
          orgSlug: fx.orgSlug,
          eventTypeId,
          date: fx.occurrenceStartsAt,
        }),
        `getBookedTimeSlots hides ${eventTypeId}`,
      ).toEqual([]);
    }

    // Public iCal: explicit public/unlisted feed works; private, hidden and
    // archived slugs fail closed; all-types feed omits non-public types.
    const publicIcal = await anon.query(
      api.publishing.discovery.getPublicEventIcal,
      { orgSlug: fx.orgSlug, eventTypeSlug: fx.eventTypeSlug },
    );
    expect(sortedObjectKeys(publicIcal)).toEqual(PUBLIC_ICAL_KEYS);
    expect(publicIcal).toMatchObject({
      filename: `${fx.orgSlug}-${fx.eventTypeSlug}.ics`,
      truncated: false,
    });
    expect(publicIcal.ics).toContain("Auth Matrix Workshop");
    expectPublicPayloadSafe(publicIcal, fx, "getPublicEventIcal public");
    const unlistedIcal = await anon.query(
      api.publishing.discovery.getPublicEventIcal,
      { orgSlug: fx.orgSlug, eventTypeSlug: fx.unlistedEventTypeSlug },
    );
    expect(sortedObjectKeys(unlistedIcal)).toEqual(PUBLIC_ICAL_KEYS);
    expect(unlistedIcal.filename).toBe(
      `${fx.orgSlug}-${fx.unlistedEventTypeSlug}.ics`,
    );
    expect(unlistedIcal.ics).toContain("Auth Matrix Unlisted Workshop");
    expectPublicPayloadSafe(unlistedIcal, fx, "getPublicEventIcal unlisted");
    for (const slug of [
      fx.privateEventTypeSlug,
      fx.hiddenEventTypeSlug,
      fx.archivedEventTypeSlug,
    ]) {
      await expectRejected(
        `hidden event ical ${slug}`,
        anon.query(api.publishing.discovery.getPublicEventIcal, {
          orgSlug: fx.orgSlug,
          eventTypeSlug: slug,
        }),
        /Event type not found/,
      );
    }
    const allIcal = await anon.query(
      api.publishing.discovery.getPublicEventIcal,
      { orgSlug: fx.orgSlug },
    );
    expect(sortedObjectKeys(allIcal)).toEqual(PUBLIC_ICAL_KEYS);
    expect(allIcal.filename).toBe(`${fx.orgSlug}.ics`);
    expect(allIcal.ics).toContain("Auth Matrix Workshop");
    expect(allIcal.ics).not.toMatch(
      /Auth Matrix Unlisted Workshop|Auth Matrix Private Workshop|Auth Matrix Hidden Workshop|Auth Matrix Archived Workshop/,
    );
    expectPublicPayloadSafe(allIcal, fx, "getPublicEventIcal all");

    // Unknown and archived organizations expose no data and cannot be probed.
    for (const orgSlug of ["missing-auth-matrix-org", fx.archivedOrgSlug]) {
      expect(
        await anon.query(api.publishing.discovery.getPublicOrganization, {
          orgSlug,
        }),
      ).toBeNull();
      expect(
        await anon.query(api.publishing.discovery.listPublicEventTypes, {
          orgSlug,
        }),
      ).toEqual([]);
      expect(
        await anon.query(api.publishing.discovery.getPublicEventType, {
          orgSlug,
          slug: fx.eventTypeSlug,
        }),
      ).toBeNull();
      expect(
        await anon.query(api.publishing.discovery.listPublicOccurrences, {
          orgSlug,
        }),
      ).toEqual([]);
      expect(
        await anon.query(api.bookings.availability.getBookedTimeSlots, {
          orgSlug,
          eventTypeId: fx.eventTypeId,
          date: fx.occurrenceStartsAt,
        }),
      ).toEqual([]);
      await expectRejected(
        `inactive org ical ${orgSlug}`,
        anon.query(api.publishing.discovery.getPublicEventIcal, { orgSlug }),
        /Organization not found/,
      );
    }
  });

  test("anonymous, suspended, non-member, and other-org actor states are enforced", async () => {
    const fx = await setupMatrix();
    const endpoints = sharedEndpoints();

    for (const endpoint of endpoints) {
      if (endpoint.access === "public") continue;
      await expectRejected(
        `${endpoint.ref} (anonymous)`,
        endpoint.call(fx.actors.anon, fx),
        /Unauthenticated call/,
      );
      await expectRejected(
        `${endpoint.ref} (suspended profile)`,
        endpoint.call(fx.actors.suspendedProfile, fx),
        /Account suspended/,
      );
    }

    for (const endpoint of endpoints) {
      if (!isOrgScoped(endpoint)) continue;
      for (const [label, actor] of [
        ["non-member explicit org", fx.actors.nonMember],
        ["member of another org", fx.actors.otherOrgMember],
      ] as const) {
        await expectRejected(
          `${endpoint.ref} (${label})`,
          endpoint.call(actor, fx),
          /Not a member of this organization/,
        );
      }
    }

    // Active profiles without org membership can use self/identity endpoints.
    for (const endpoint of endpoints) {
      if (endpoint.access !== "authenticated" || endpoint.resourceScoped) {
        continue;
      }
      for (const actor of [fx.actors.nonMember, fx.actors.otherOrgMember]) {
        const result = await endpoint.call(actor, fx);
        endpoint.assertAllowed?.(result, fx);
      }
    }

    // Resource-scoped authenticated endpoints still deny unrelated active
    // profiles at the handler ownership gate.
    for (const endpoint of endpoints) {
      if (endpoint.access !== "authenticated" || !endpoint.resourceScoped) {
        continue;
      }
      for (const [label, actor] of [
        ["non-member", fx.actors.nonMember],
        ["other-org member", fx.actors.otherOrgMember],
      ] as const) {
        await expectRejected(
          `${endpoint.ref} (${label} resource gate)`,
          endpoint.call(actor, fx),
          /Unauthorized: you do not have access to this file/,
        );
      }
    }

    // org.create is a profile privilege, not org membership: the other-org
    // owner fixture (privilege org.create) is allowed, a plain member is not.
    const createOrg = endpointByRef(
      "api.identity.organizations.createOrganization",
    );
    const created = await createOrg.call(fx.actors.otherOrgMember, fx);
    createOrg.assertAllowed?.(created, fx);

    // A platform.admin org member still needs membership in the target org:
    // explicit otherOrganizationId is denied on every org-scoped endpoint.
    const foreignFx = { ...fx, organizationId: fx.otherOrganizationId };
    for (const endpoint of endpoints) {
      if (!isOrgScoped(endpoint)) continue;
      await expectRejected(
        `${endpoint.ref} (platform admin in another org)`,
        endpoint.call(fx.actors.platformAdminMember, foreignFx),
        /Not a member of this organization/,
      );
    }
    await expectRejected(
      "platform.admin non-member explicit org update",
      fx.actors.platformAdminMember.mutation(
        api.identity.organizations.updateOrganization,
        {
          organizationId: fx.otherOrganizationId,
          description: "platform admin cannot bypass org membership",
        },
      ),
      /Not a member of this organization/,
    );
  });

  test("role tiers: member, staff, org admin, owner, expired ban, platform admin", async () => {
    const fx = await setupMatrix();
    const endpoints = sharedEndpoints();

    // Plain member: member/authenticated endpoints allowed; all privileged
    // tiers rejected with the tier's specific gate.
    for (const endpoint of endpoints) {
      if (endpoint.access === "public") continue;
      if (endpoint.access === "member" || endpoint.access === "authenticated") {
        const result = await endpoint.call(fx.actors.member, fx);
        endpoint.assertAllowed?.(result, fx);
      } else {
        await expectRejected(
          `${endpoint.ref} (member)`,
          endpoint.call(fx.actors.member, fx),
          rejectionPattern(endpoint),
        );
      }
    }

    // Staff allowed on member/authenticated/staff tiers; rejected on admin,
    // owner, platform-admin and org-create tiers.
    for (const endpoint of endpoints) {
      if (endpoint.access === "public") continue;
      if (endpoint.access === "member" || endpoint.access === "authenticated") {
        const contract = AUTH_MATRIX_CONTRACT[endpoint.ref];
        expect(
          contract?.platformAdminAllowed,
          `${endpoint.ref} privileged actor on ${endpoint.access}`,
        ).toBe(true);
        const result = await endpoint.call(fx.actors.staff, fx);
        endpoint.assertAllowed?.(result, fx);
      } else if (endpoint.access === "staff") {
        const result = await endpoint.call(fx.actors.staff, fx);
        endpoint.assertAllowed?.(result, fx);
      } else {
        await expectRejected(
          `${endpoint.ref} (staff)`,
          endpoint.call(fx.actors.staff, fx),
          rejectionPattern(endpoint),
        );
      }
    }

    // Org admin allowed on member/authenticated/staff/admin tiers; rejected on
    // owner-only and privilege-gated tiers (org.create/platform.admin).
    for (const endpoint of endpoints) {
      if (endpoint.access === "public") continue;
      if (endpoint.access === "member" || endpoint.access === "authenticated") {
        const contract = AUTH_MATRIX_CONTRACT[endpoint.ref];
        expect(
          contract?.platformAdminAllowed,
          `${endpoint.ref} privileged actor on ${endpoint.access}`,
        ).toBe(true);
        const result = await endpoint.call(fx.actors.orgAdmin, fx);
        endpoint.assertAllowed?.(result, fx);
      } else if (endpoint.access === "staff" || endpoint.access === "admin") {
        const result = await endpoint.call(fx.actors.orgAdmin, fx);
        endpoint.assertAllowed?.(result, fx);
      } else {
        await expectRejected(
          `${endpoint.ref} (org admin)`,
          endpoint.call(fx.actors.orgAdmin, fx),
          rejectionPattern(endpoint),
        );
      }
    }

    // Owner allowed on member/authenticated/staff/admin/owner/org-create
    // tiers; rejected on platform-admin-only endpoints.
    for (const endpoint of endpoints) {
      if (endpoint.access === "public") continue;
      if (endpoint.access === "member" || endpoint.access === "authenticated") {
        const contract = AUTH_MATRIX_CONTRACT[endpoint.ref];
        expect(
          contract?.platformAdminAllowed,
          `${endpoint.ref} privileged actor on ${endpoint.access}`,
        ).toBe(true);
        const result = await endpoint.call(fx.actors.owner, fx);
        endpoint.assertAllowed?.(result, fx);
      } else if (
        endpoint.access === "staff" ||
        endpoint.access === "admin" ||
        endpoint.access === "owner" ||
        endpoint.access === "org-create"
      ) {
        const result = await endpoint.call(fx.actors.owner, fx);
        endpoint.assertAllowed?.(result, fx);
      } else if (endpoint.access === "platform-admin") {
        await expectRejected(
          `${endpoint.ref} (owner)`,
          endpoint.call(fx.actors.owner, fx),
          rejectionPattern(endpoint),
        );
      }
    }

    // Expired ban is logically lifted by isSuspendedProfile(now), so flagged
    // active-member endpoints succeed for the expired-ban actor.
    const expiredEndpoints = endpoints.filter(
      (endpoint) => endpoint.expiredBanAllowed,
    );
    expect(expiredEndpoints.length).toBeGreaterThan(0);
    for (const endpoint of expiredEndpoints) {
      const result = await endpoint.call(fx.actors.expiredBan, fx);
      endpoint.assertAllowed?.(result, fx);
    }

    // Platform-admin org member: allowed on every member/authenticated tier
    // (and wherever the contract records a platform-admin bypass); denied only
    // on role-only staff checks; allowed on privilege-required endpoints.
    for (const endpoint of endpoints) {
      if (endpoint.access === "public") continue;
      const contract = AUTH_MATRIX_CONTRACT[endpoint.ref];
      expect(contract, `missing contract entry ${endpoint.ref}`).toBeDefined();
      if (!contract) continue;
      if (endpoint.access === "member" || endpoint.access === "authenticated") {
        expect(
          contract.platformAdminAllowed,
          `${endpoint.ref} platform.admin allowed on ${endpoint.access}`,
        ).toBe(true);
        const result = await endpoint.call(fx.actors.platformAdminMember, fx);
        endpoint.assertAllowed?.(result, fx);
      } else if (
        endpoint.access === "staff" &&
        !contract.platformAdminAllowed
      ) {
        await expectRejected(
          `${endpoint.ref} (platform admin role-only)`,
          endpoint.call(fx.actors.platformAdminMember, fx),
          /Forbidden: insufficient-role/,
        );
      } else {
        expect(
          contract.platformAdminAllowed,
          `${endpoint.ref} platformAdminAllowed must allow bypass`,
        ).toBe(true);
        const result = await endpoint.call(fx.actors.platformAdminMember, fx);
        endpoint.assertAllowed?.(result, fx);
      }
    }
  });

  test("isolated owner tier: dev-only dummyData clear enforces owner/platform-admin and dev env", async () => {
    const endpoint = endpointByRef("api.admin.dummyData.clearDummyData");
    const fx = await setupMatrix();
    await withDisabledDummySeederEnv(async () => {
      for (const [label, actor] of [
        ["owner", fx.actors.owner],
        ["platform admin", fx.actors.platformAdminMember],
      ] as const) {
        await expectRejected(
          `${endpoint.ref} (${label}, seeder disabled)`,
          endpoint.call(actor, fx),
          /Dummy data seeder is disabled/,
        );
      }
    });
    await withDummySeederEnv(async () => {
      for (const [label, actor, pattern] of [
        ["anonymous", fx.actors.anon, /Unauthenticated call/],
        ["suspended profile", fx.actors.suspendedProfile, /Account suspended/],
        [
          "non-member explicit org",
          fx.actors.nonMember,
          /Not a member of this organization/,
        ],
        [
          "member of another org",
          fx.actors.otherOrgMember,
          /Not a member of this organization/,
        ],
        ["plain member", fx.actors.member, /Forbidden: insufficient-role/],
        ["staff", fx.actors.staff, /Forbidden: insufficient-role/],
        ["org admin", fx.actors.orgAdmin, /Forbidden: insufficient-role/],
      ] as const) {
        await expectRejected(
          `${endpoint.ref} (${label})`,
          endpoint.call(actor, fx),
          pattern,
        );
      }
      const ownerResult = await endpoint.call(fx.actors.owner, fx);
      endpoint.assertAllowed?.(ownerResult, fx);
      const platformAdminResult = await endpoint.call(
        fx.actors.platformAdminMember,
        fx,
      );
      endpoint.assertAllowed?.(platformAdminResult, fx);
    });
  });

  test("isolated owner tier: archiveOrganization is owner/platform-admin only", async () => {
    const endpoint = endpointByRef(
      "api.identity.organizations.archiveOrganization",
    );
    const fx = await setupMatrix();
    for (const [label, actor, pattern] of [
      ["anonymous", fx.actors.anon, /Unauthenticated call/],
      ["suspended profile", fx.actors.suspendedProfile, /Account suspended/],
      [
        "non-member explicit org",
        fx.actors.nonMember,
        /Not a member of this organization/,
      ],
      [
        "member of another org",
        fx.actors.otherOrgMember,
        /Not a member of this organization/,
      ],
      ["plain member", fx.actors.member, /Forbidden: insufficient-role/],
      ["staff", fx.actors.staff, /Forbidden: insufficient-role/],
      ["org admin", fx.actors.orgAdmin, /Forbidden: insufficient-role/],
    ] as const) {
      await expectRejected(
        `${endpoint.ref} (${label})`,
        endpoint.call(actor, fx),
        pattern,
      );
    }
    const ownerResult = await endpoint.call(fx.actors.owner, fx);
    endpoint.assertAllowed?.(ownerResult, fx);
    const archived = await fx.ctx.t.run((c) =>
      c.db.get("organizations", fx.organizationId),
    );
    expect(archived?.status).toBe("archived");

    // platform.admin org member retains the owner-tier bypass.
    const fxPlatformAdmin = await setupMatrix();
    const platformResult = await endpoint.call(
      fxPlatformAdmin.actors.platformAdminMember,
      fxPlatformAdmin,
    );
    endpoint.assertAllowed?.(platformResult, fxPlatformAdmin);
    const archivedByPlatformAdmin = await fxPlatformAdmin.ctx.t.run((c) =>
      c.db.get("organizations", fxPlatformAdmin.organizationId),
    );
    expect(archivedByPlatformAdmin?.status).toBe("archived");
  });
});

// --- static endpoint coverage / raw wrapper inventory ----------------------

describe("static endpoint coverage", () => {
  test("every client-callable endpoint is referenced in tests/src or allowlisted", () => {
    const endpoints = scanClientEndpoints(resolveRepoRoot());
    expect(endpoints.length).toBeGreaterThan(100);

    const allowlist = JSON.parse(
      readFileSync(path.resolve("tools/verify-allowlist.json"), "utf8"),
    ) as { endpoints?: Record<string, string> };
    const allowlisted = allowlist.endpoints ?? {};

    const missing = endpoints.filter(
      (endpoint) =>
        !isStaticallyReferenced(endpoint.ref) &&
        !Object.hasOwn(allowlisted, endpoint.ref),
    );

    expect(
      missing.map((endpoint) => `${endpoint.ref} (${endpoint.wrapper})`),
      // Fail loudly with the exact uncovered endpoints.
      "client-callable endpoints missing from test/shared/src references and allowlist",
    ).toEqual([]);
  });

  test("no raw exports outside authz.ts and generated/vendor code (auth.ts included)", () => {
    const violations = scanRawWrapperExports(resolveRepoRoot()).map(
      (entry) => `${entry.file}: ${entry.exportName} = ${entry.wrapper}(`,
    );
    expect(violations).toEqual([]);
  });

  test("raw scanner flags destructured and plain clientApi exports, including in auth.ts", () => {
    expect(
      scanRawExportsInSource(
        "export const { getAuthUser } = authComponent.clientApi();",
        "auth.ts",
      ),
    ).toEqual([{ exportName: "getAuthUser", wrapper: "clientApi" }]);
    expect(
      scanRawExportsInSource(
        "export const { getAuthUser: rawUser } = c.clientApi();",
        "auth.ts",
      ),
    ).toEqual([{ exportName: "rawUser", wrapper: "clientApi" }]);
    expect(
      scanRawExportsInSource(
        "export const getAuthUser = c.clientApi().getAuthUser;",
        "auth.ts",
      ),
    ).toEqual([{ exportName: "getAuthUser", wrapper: "clientApi" }]);
    // auth.ts is no longer blanket-excluded: a raw wrapper there is flagged.
    expect(
      scanRawExportsInSource(
        "export const raw = mutation({ handler: async () => null });",
        "auth.ts",
      ),
    ).toEqual([{ exportName: "raw", wrapper: "mutation" }]);
  });

  test("raw scanner allowlists only the internal Better Auth triggers in auth.ts", () => {
    expect(AUTH_TRIGGER_EXPORT_ALLOWLIST).toEqual({
      "auth.ts": ["onCreate", "onDelete", "onUpdate"],
    });
    expect(
      scanRawExportsInSource(
        "export const { onCreate, onUpdate, onDelete } = authComponent.triggersApi();",
        "auth.ts",
      ),
    ).toEqual([]);
    // The same names anywhere else, or any other trigger export, stay raw.
    expect(
      scanRawExportsInSource(
        "export const { onCreate } = c.triggersApi();",
        "other.ts",
      ),
    ).toEqual([{ exportName: "onCreate", wrapper: "triggersApi" }]);
    expect(
      scanRawExportsInSource(
        "export const { onSomethingElse } = c.triggersApi();",
        "auth.ts",
      ),
    ).toEqual([{ exportName: "onSomethingElse", wrapper: "triggersApi" }]);
    // Comments and string contents cannot manufacture (or hide) an export.
    expect(
      scanRawExportsInSource(
        '// export const { getAuthUser } = c.clientApi();\nconst s = "clientApi()";',
        "auth.ts",
      ),
    ).toEqual([]);
  });
});
