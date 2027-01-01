import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import {
  AUTH_MATRIX_CONTRACT,
  type AuthTier,
  compareCodePoints,
  PUBLIC_ENDPOINT_ALLOWLIST,
} from "./authMatrixContract";
import {
  addMember,
  createEventType,
  createExtraUser,
  DAY_MS,
  HOUR_MS,
  insertFile,
  insertOrg,
  storeBlob,
} from "./fixtures";
import { setupUsers } from "./helper";
import { enableUnmoderatedTextForTests, withEnv } from "./testEnv";

enableUnmoderatedTextForTests();

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type Actor = {
  query: Ctx["t"]["query"];
  mutation: Ctx["t"]["mutation"];
  action: Ctx["t"]["action"];
};
type MatrixActors = Record<
  | "anon"
  | "member"
  | "owner"
  | "orgAdmin"
  | "platformAdminMember"
  | "staff"
  | "suspendedProfile"
  | "expiredBan"
  | "nonMember"
  | "otherOrgMember",
  Actor
>;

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

async function setupMatrix(): Promise<MatrixFixture> {
  const ctx = await setupUsers();
  const { organizationId } = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name: "Auth Matrix Lab", slug: "auth-matrix-lab" },
  );
  await addMember(ctx, organizationId, ctx.harleyId, "member");
  await addMember(ctx, organizationId, ctx.aeraId, "member");

  const extraSpecs: Array<{
    key: string;
    name: string;
    email: string;
    role?: Doc<"memberships">["role"];
    overrides?: Partial<Omit<Doc<"userProfile">, "_id" | "_creationTime">>;
  }> = [
    {
      key: "ws-d-staff",
      name: "Matrix Staff",
      email: "matrix-staff@example.test",
      role: "staff",
    },
    {
      key: "ws-d-suspended",
      name: "Matrix Suspended",
      email: "matrix-suspended@example.test",
      role: "member",
      overrides: { accountStatus: "suspended" },
    },
    {
      key: "ws-d-expired-ban",
      name: "Matrix Expired Ban",
      email: "matrix-expired@example.test",
      role: "member",
      overrides: {
        accountStatus: "suspended",
        banExpiresAt: Date.now() - 60_000,
      },
    },
    {
      key: "ws-d-non-member",
      name: "Matrix Non Member",
      email: "matrix-nonmember@example.test",
    },
    {
      key: "ws-d-other-org",
      name: "Matrix Other Org",
      email: "matrix-other@example.test",
      overrides: { privileges: ["org.create"] },
    },
    {
      key: "ws-d-victim",
      name: "Matrix Victim",
      email: "matrix-victim@example.test",
      role: "member",
    },
    {
      key: "ws-d-admin",
      name: "Matrix Admin",
      email: "matrix-admin@example.test",
      role: "admin",
    },
  ];
  const extras = new Map<string, Awaited<ReturnType<typeof createExtraUser>>>();
  for (const spec of extraSpecs) {
    const user = await createExtraUser(ctx, spec.key, spec.name, spec.email, {
      privileges: [],
      platformAdmin: false,
      ...spec.overrides,
    });
    extras.set(spec.key, user);
    if (spec.role) await addMember(ctx, organizationId, user.id, spec.role);
  }
  const mustExtra = (key: string) => {
    const u = extras.get(key);
    if (!u) throw new Error(`Missing extra ${key}`);
    return u;
  };
  const staffUser = mustExtra("ws-d-staff");
  const victimUser = mustExtra("ws-d-victim");
  const victimMembership = await ctx.t.run((c) =>
    c.db
      .query("memberships")
      .withIndex("by_org_user", (q) =>
        q
          .eq("organizationId", organizationId)
          .eq("userProfileId", victimUser.id),
      )
      .first(),
  );
  if (!victimMembership) throw new Error("Missing victim membership");

  const tOther = mustExtra("ws-d-other-org").t;
  const { organizationId: otherOrganizationId } = await tOther.mutation(
    api.identity.organizations.createOrganization,
    { name: "Auth Matrix Other Org", slug: "auth-matrix-other-org" },
  );
  const archivedOrgSlug = "auth-matrix-archived-org";
  const archivedOrgId = await insertOrg(
    ctx,
    "Auth Matrix Archived Org",
    archivedOrgSlug,
  );
  await ctx.t.run((c) =>
    c.db.patch("organizations", archivedOrgId, { status: "archived" }),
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
  const privateEventTypeSlug = "auth-matrix-private";
  const unlistedEventTypeSlug = "auth-matrix-unlisted";
  const hiddenEventTypeSlug = "auth-matrix-hidden";
  const archivedEventTypeSlug = "auth-matrix-archived";
  const eventTypeId = await createEventType(ctx, {
    organizationId,
    name: "Auth Matrix Workshop",
    slug: eventTypeSlug,
    description: "Auth matrix workshop",
    capacity: 10,
    priceBookId,
    category: "Workshop",
    tags: ["matrix"],
  });
  const privateEventTypeId = await createEventType(ctx, {
    organizationId,
    name: "Auth Matrix Private Workshop",
    slug: privateEventTypeSlug,
    description: "Private auth matrix workshop",
    capacity: 4,
    visibility: "private",
    priceBookId,
  });
  const unlistedEventTypeId = await createEventType(ctx, {
    organizationId,
    name: "Auth Matrix Unlisted Workshop",
    slug: unlistedEventTypeSlug,
    description: "Unlisted auth matrix workshop",
    capacity: 6,
    visibility: "unlisted",
    priceBookId,
  });
  const hiddenEventTypeId = await createEventType(ctx, {
    organizationId,
    name: "Auth Matrix Hidden Workshop",
    slug: hiddenEventTypeSlug,
    description: "Moderation-hidden auth matrix workshop",
    capacity: 6,
    visibility: "public",
  });
  await ctx.t.run((c) =>
    c.db.patch("eventTypes", hiddenEventTypeId, {
      moderationStatus: "pending",
      moderationCategory: "spam",
    }),
  );
  const archivedEventTypeId = await createEventType(ctx, {
    organizationId,
    name: "Auth Matrix Archived Workshop",
    slug: archivedEventTypeSlug,
    description: "Archived auth matrix workshop",
    capacity: 6,
    visibility: "public",
  });
  await ctx.tMaker.mutation(api.events.eventTypes.archiveEventType, {
    organizationId,
    eventTypeId: archivedEventTypeId,
  });

  const startTime = Date.now() + 7 * DAY_MS;
  const occurrenceEndsAt = startTime + HOUR_MS;
  const makeOcc = async (etId: Id<"eventTypes">) =>
    (
      await ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
        organizationId,
        eventTypeId: etId,
        startsAt: startTime,
        endsAt: occurrenceEndsAt,
      })
    ).occurrenceId;
  const [occurrenceId, unlistedOccurrenceId, hiddenOccurrenceId] =
    await Promise.all([
      makeOcc(eventTypeId),
      makeOcc(unlistedEventTypeId),
      makeOcc(hiddenEventTypeId),
    ]);
  await makeOcc(privateEventTypeId);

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
          startsAt: startTime + 2 * HOUR_MS,
          endsAt: startTime + 3 * HOUR_MS,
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
      createdBy: ctx.makerId,
      archived: false,
    });
    const threadId = await c.db.insert("commsThreads", {
      organizationId,
      conversationId,
      title: "General",
      createdBy: ctx.makerId,
      archived: false,
      messageCount: 0,
    });
    for (const userProfileId of [
      ctx.makerId,
      ctx.harleyId,
      ctx.aeraId,
      staffUser.id,
    ]) {
      await c.db.insert("commsMembers", {
        organizationId,
        conversationId,
        userProfileId,
      });
    }
    return { conversationId, threadId };
  });
  const uploadStorageId = await storeBlob(ctx, "matrix upload", "image/png");
  const memberStorageId = await storeBlob(ctx, "member clean", "image/png");
  const memberFileId = await insertFile(ctx, {
    organizationId,
    storageId: memberStorageId,
    originalName: "member-clean.png",
    uploadedBy: ctx.harleyId,
    moderationStatus: "clean",
  });

  let sequence = 0;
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
    victimMembershipId: victimMembership._id,
    occurrenceId,
    occurrenceStartsAt: startTime,
    occurrenceEndsAt,
    unlistedOccurrenceId,
    hiddenOccurrenceId,
    memberProfileId: ctx.harleyId,
    materialId,
    conversationId: chatAndFiles.conversationId,
    threadId: chatAndFiles.threadId,
    uploadStorageId,
    memberStorageId,
    memberFileId,
    nextUnique: (prefix) => `${prefix}-${++sequence}`,
    actors: {
      anon: ctx.t,
      member: ctx.tHarley,
      owner: ctx.tMaker,
      orgAdmin: mustExtra("ws-d-admin").t,
      platformAdminMember: ctx.tAera,
      staff: staffUser.t,
      suspendedProfile: mustExtra("ws-d-suspended").t,
      expiredBan: mustExtra("ws-d-expired-ban").t,
      nonMember: mustExtra("ws-d-non-member").t,
      otherOrgMember: tOther,
    },
  };
}

const PUBLIC_FORBIDDEN_KEYS = new Set(
  "moderationStatus moderationCategory moderationCategories moderationTaskId moderatedAt createdBy createdByProfileId updatedBy uploadedBy recordedBy senderProfileId sentBy organizationId participantProfileId assignedStaffProfileId targetProfileId profileId userId priceBookId storageId uploadStorageId memberStorageId imagesStorageIds sampleStorageIds fileId email originalName mimeType costPerUnitCents currentStockMilli costCents lineCostCents membershipId memberships privileges banReason banExpiresAt accountStatus".split(
    " ",
  ),
);
const PUBLIC_FORBIDDEN_ALLOWED_PATHS = new Set(["pricing.priceBookId"]);
const sortedKeys = (s: string) => s.split(" ").sort(compareCodePoints);

const PUBLIC_ORGANIZATION_KEYS = sortedKeys(
  "description name publicEventTypeCount slug timeZone truncated websiteUrl",
);
const PUBLIC_EVENT_TYPE_BASE =
  "_id availableDays capacity category description durationMinutes fileTypes images kind materials name pricing requirements resources samples slug status tags visibility";
const PUBLIC_EVENT_TYPE_LIST_KEYS = sortedKeys(
  `${PUBLIC_EVENT_TYPE_BASE} truncated`,
);
const PUBLIC_EVENT_TYPE_DETAIL_KEYS = sortedKeys(
  `${PUBLIC_EVENT_TYPE_BASE} truncated upcomingOccurrences`,
);
const PUBLIC_UPCOMING_OCCURRENCE_KEYS = sortedKeys(
  "_id capacity endsAt remainingCapacity startsAt truncated",
);
const PUBLIC_OCCURRENCE_KEYS = sortedKeys(
  "_id capacity endsAt eventTypeId registeredCount remainingCapacity startsAt status truncated",
);
const PUBLIC_BOOKED_SLOT_KEYS = sortedKeys("endTime source startTime usageId");
const PUBLIC_ICAL_KEYS = sortedKeys("filename ics truncated");
const PUBLIC_PRICING_KEYS = sortedKeys(
  "amountCents currency items kind priceBookId primaryItemId variants version",
);
const PUBLIC_MATERIAL_KEYS = sortedKeys(
  "_id category color imageUrl name unit unitPriceCents",
);
const DOMAIN_EVENT_LIST_KEYS = sortedKeys(
  "_id _creationTime organizationId aggregateType aggregateId eventType sequence lane attempts consumedAt nextAttemptAt lastError deadLetteredAt",
);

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

const orgArg = (fx: MatrixFixture) => ({ organizationId: fx.organizationId });
const expectId = (k: string) => (r: unknown) =>
  expect(r).toMatchObject({ [k]: expect.any(String) });
const expectArr = (r: unknown) => expect(Array.isArray(r)).toBe(true);
const expectNull = (r: unknown) => expect(r).toBeNull();

const MATRIX_ENDPOINTS: ReadonlyArray<EndpointCase> = [
  {
    ref: "api.admin.dummyData.clearDummyData",
    access: "owner",
    isolated: true,
    call: (a, fx) => a.mutation(api.admin.dummyData.clearDummyData, orgArg(fx)),
    assertAllowed: (r, fx) =>
      expect(r).toMatchObject({
        organizationId: fx.organizationId,
        deleted: expect.any(Object),
      }),
  },
  {
    ref: "api.admin.inbox.getStaffInbox",
    access: "staff",
    call: (a, fx) => a.query(api.admin.inbox.getStaffInbox, orgArg(fx)),
    assertAllowed: (r) =>
      expect(r).toMatchObject({
        decisions: expect.any(Array),
        moneyToVerify: expect.any(Array),
        generatedAt: expect.any(Number),
      }),
  },
  {
    ref: "api.auth.getCurrentUser",
    access: "authenticated",
    call: (a) => a.query(api.auth.getCurrentUser, {}),
    assertAllowed: expectId("subject"),
  },
  {
    ref: "api.bookings.availability.getBookedTimeSlots",
    access: "public",
    call: (a, fx) =>
      a.query(api.bookings.availability.getBookedTimeSlots, {
        orgSlug: fx.orgSlug,
        eventTypeId: fx.eventTypeId,
        date: fx.occurrenceStartsAt,
      }),
    assertAllowed: (r, fx) => {
      expectArr(r);
      const slots = r as Array<Record<string, unknown>>;
      expect(
        slots.some(
          (s) => s.usageId === fx.occurrenceId && s.source === "occurrence",
        ),
      ).toBe(true);
      for (const s of slots) {
        expect(sortedObjectKeys(s)).toEqual(PUBLIC_BOOKED_SLOT_KEYS);
        expectPublicPayloadSafe(s, fx, "getBookedTimeSlots endpoint");
      }
    },
  },
  {
    ref: "api.bookings.bookings.createBooking",
    access: "member",
    expiredBanAllowed: true,
    call: (a, fx) =>
      a.mutation(api.bookings.bookings.createBooking, {
        ...orgArg(fx),
        kind: "resource_booking",
        title: "Auth matrix booking",
        description: "Matrix booking",
        lines: [],
      }),
    assertAllowed: expectId("bookingId"),
  },
  {
    ref: "api.bookings.bookings.getBooking",
    access: "member",
    call: (a, fx) =>
      a.query(api.bookings.bookings.getBooking, {
        ...orgArg(fx),
        bookingId: fx.memberBookingId,
      }),
    assertAllowed: (r, fx) =>
      expect(r).toMatchObject({
        _id: fx.memberBookingId,
        title: "Auth Matrix Member Booking",
      }),
  },
  {
    ref: "api.bookings.bookings.updateBookingDetails",
    access: "member",
    call: (a, fx) =>
      a.mutation(api.bookings.bookings.updateBookingDetails, {
        ...orgArg(fx),
        bookingId: fx.memberBookingId,
        notes: `Auth matrix notes ${fx.nextUnique("notes")}`,
      }),
    assertAllowed: expectNull,
  },
  {
    ref: "api.bookings.lines.updateBookingLine",
    access: "staff",
    call: (a, fx) =>
      a.mutation(api.bookings.lines.updateBookingLine, {
        ...orgArg(fx),
        bookingId: fx.memberBookingId,
        lineId: fx.memberBookingLineId,
      }),
    assertAllowed: (r, fx) =>
      expect(r).toMatchObject({ lineId: fx.memberBookingLineId }),
  },
  {
    ref: "api.bookings.outbox.listDomainEvents",
    access: "staff",
    call: (a, fx) => a.query(api.bookings.outbox.listDomainEvents, orgArg(fx)),
    assertAllowed: (r, fx) => {
      expectArr(r);
      const rows = r as Array<Record<string, unknown>>;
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
    call: (a, fx) =>
      a.mutation(api.bookings.paymentIntents.createPaymentIntent, {
        ...orgArg(fx),
        bookingId: fx.memberBookingId,
        amountCents: 100,
        provider: "stub",
      }),
    assertAllowed: (r) =>
      expect(r).toMatchObject({
        intentId: expect.any(String),
        status: "requiresAction",
        externalRef: expect.any(String),
      }),
  },
  {
    ref: "api.bookings.payments.listPayments",
    access: "member",
    call: (a, fx) =>
      a.query(api.bookings.payments.listPayments, {
        ...orgArg(fx),
        bookingId: fx.memberBookingId,
      }),
    assertAllowed: expectArr,
  },
  {
    ref: "api.bookings.queries.getBookingDetails",
    access: "member",
    call: (a, fx) =>
      a.query(api.bookings.queries.getBookingDetails, {
        ...orgArg(fx),
        bookingId: fx.memberBookingId,
      }),
    assertAllowed: (r, fx) =>
      expect(r).toMatchObject({
        _id: fx.memberBookingId,
        bookingId: fx.memberBookingId,
        title: "Auth Matrix Member Booking",
      }),
  },
  {
    ref: "api.calendar.booking.getCalendarFrame",
    access: "member",
    expiredBanAllowed: true,
    call: (a, fx) => a.query(api.calendar.booking.getCalendarFrame, orgArg(fx)),
    assertAllowed: (r) => {
      expect(r).toMatchObject({
        services: expect.any(Array),
        resources: expect.any(Array),
      });
      expect(["client", "maker", "admin"]).toContain(
        (r as { role?: unknown }).role,
      );
    },
  },
  {
    ref: "api.catalog.materials.adjustStock",
    access: "staff",
    call: (a, fx) =>
      a.mutation(api.catalog.materials.adjustStock, {
        ...orgArg(fx),
        materialId: fx.materialId,
        deltaMilli: 100,
        reason: "adjustment",
      }),
    assertAllowed: (r) =>
      expect(r).toMatchObject({ currentStockMilli: expect.any(Number) }),
  },
  {
    ref: "api.catalog.materials.listMaterials",
    access: "member",
    call: (a, fx) => a.query(api.catalog.materials.listMaterials, orgArg(fx)),
    assertAllowed: expectArr,
  },
  {
    ref: "api.catalog.priceBooks.listPriceBooks",
    access: "member",
    call: (a, fx) => a.query(api.catalog.priceBooks.listPriceBooks, orgArg(fx)),
    assertAllowed: (r) =>
      expect(r).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "Auth Matrix Pricing" }),
        ]),
      ),
  },
  {
    ref: "api.catalog.resources.createResource",
    access: "staff",
    call: (a, fx) =>
      a.mutation(api.catalog.resources.createResource, {
        ...orgArg(fx),
        name: "Auth Matrix Resource",
        category: "machine",
        type: "laser",
        description: "Matrix resource",
        quantityTotal: 1,
      }),
    assertAllowed: expectId("resourceId"),
  },
  {
    ref: "api.catalog.resources.listResources",
    access: "member",
    call: (a, fx) => a.query(api.catalog.resources.listResources, orgArg(fx)),
    assertAllowed: expectArr,
  },
  {
    ref: "api.comms.chat.createConversation",
    access: "member",
    call: (a, fx) =>
      a.mutation(api.comms.chat.createConversation, {
        ...orgArg(fx),
        title: "Auth Matrix Conversation",
      }),
    assertAllowed: expectId("conversationId"),
  },
  {
    ref: "api.comms.chat.sendMessage",
    access: "member",
    call: (a, fx) =>
      a.mutation(api.comms.chat.sendMessage, {
        ...orgArg(fx),
        conversationId: fx.conversationId,
        threadId: fx.threadId,
        content: "Auth matrix message",
      }),
    assertAllowed: (r) =>
      expect(r).toMatchObject({
        messageId: expect.any(String),
        deduplicated: false,
      }),
  },
  {
    ref: "api.comms.presence.disconnect",
    access: "authenticated",
    call: (a) =>
      a.mutation(api.comms.presence.disconnect, {
        sessionToken: "auth-matrix-session-token",
      }),
    assertAllowed: (r) => expect(r).toBeNull(),
  },
  {
    ref: "api.comms.presence.heartbeat",
    access: "member",
    call: (a, fx) =>
      a.mutation(api.comms.presence.heartbeat, {
        ...orgArg(fx),
        conversationId: fx.conversationId,
      }),
    assertAllowed: (r) =>
      expect(r).toMatchObject({ sessionToken: expect.any(String) }),
  },
  {
    ref: "api.content.moderation.validateTextContent",
    access: "member",
    expiredBanAllowed: true,
    call: (a, fx) =>
      a.action(api.content.moderation.validateTextContent, {
        ...orgArg(fx),
        texts: ["auth matrix text"],
      }),
    assertAllowed: (r) => expect(r).toEqual({ flagged: false, categories: "" }),
  },
  {
    ref: "api.content.moderationQueue.retryTargetModeration",
    access: "staff",
    call: async (a, fx) => {
      await fx.ctx.t.run((c) =>
        c.db.patch("eventTypes", fx.privateEventTypeId, {
          moderationStatus: "failed",
          moderationCategory: undefined,
          moderationTaskId: undefined,
        }),
      );
      return a.mutation(api.content.moderationQueue.retryTargetModeration, {
        ...orgArg(fx),
        targetType: "eventType",
        targetId: fx.privateEventTypeId,
      });
    },
    assertAllowed: (r) =>
      expect(r).toMatchObject({ taskId: null, bypassed: true }),
  },
  {
    ref: "api.events.eventTypes.getEventTypeBySlug",
    access: "staff",
    call: (a, fx) =>
      a.query(api.events.eventTypes.getEventTypeBySlug, {
        ...orgArg(fx),
        slug: fx.eventTypeSlug,
      }),
    assertAllowed: (r, fx) =>
      expect(r).toMatchObject({
        _id: fx.eventTypeId,
        slug: fx.eventTypeSlug,
      }),
  },
  {
    ref: "api.events.eventTypes.listEventTypes",
    access: "member",
    call: (a, fx) => a.query(api.events.eventTypes.listEventTypes, orgArg(fx)),
    assertAllowed: (r, fx) =>
      expect(r).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ _id: fx.eventTypeId }),
        ]),
      ),
  },
  {
    ref: "api.events.feedback.getMyFeedback",
    access: "member",
    call: (a, fx) =>
      a.query(api.events.feedback.getMyFeedback, {
        ...orgArg(fx),
        occurrenceId: fx.occurrenceId,
      }),
    assertAllowed: expectNull,
  },
  {
    ref: "api.events.occurrences.listUpcomingOccurrences",
    access: "member",
    call: (a, fx) =>
      a.query(api.events.occurrences.listUpcomingOccurrences, orgArg(fx)),
    assertAllowed: (r, fx) =>
      expect(r).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ _id: fx.occurrenceId }),
        ]),
      ),
  },
  {
    ref: "api.events.registrations.exportOccurrenceCsv",
    access: "staff",
    call: (a, fx) =>
      a.query(api.events.registrations.exportOccurrenceCsv, {
        ...orgArg(fx),
        occurrenceId: fx.occurrenceId,
      }),
    assertAllowed: (r) =>
      expect(r).toMatchObject({
        filename: expect.stringContaining(".csv"),
        csv: expect.any(String),
      }),
  },
  {
    ref: "api.events.registrations.registerForOccurrence",
    access: "member",
    expiredBanAllowed: true,
    call: (a, fx) =>
      a.mutation(api.events.registrations.registerForOccurrence, {
        ...orgArg(fx),
        occurrenceId: fx.occurrenceId,
      }),
    assertAllowed: (r) =>
      expect(r).toMatchObject({
        registrationId: expect.any(String),
        status: "registered",
      }),
  },
  {
    ref: "api.events.workshopEvents.listWorkshopEvents",
    access: "member",
    call: (a, fx) =>
      a.query(api.events.workshopEvents.listWorkshopEvents, orgArg(fx)),
    assertAllowed: (r) =>
      expect(r).toMatchObject({
        upcoming: expect.any(Array),
        past: expect.any(Array),
      }),
  },
  {
    ref: "api.filesGateway.admin.listModeratableFiles",
    access: "staff",
    call: (a, fx) =>
      a.query(api.filesGateway.admin.listModeratableFiles, orgArg(fx)),
    assertAllowed: expectArr,
  },
  {
    ref: "api.filesGateway.files.generateUploadUrl",
    access: "authenticated",
    call: (a) => a.mutation(api.filesGateway.files.generateUploadUrl, {}),
    assertAllowed: (r) => expect(typeof r).toBe("string"),
  },
  {
    ref: "api.filesGateway.files.getFileUrl",
    access: "authenticated",
    resourceScoped: true,
    call: (a, fx) =>
      a.query(api.filesGateway.files.getFileUrl, { fileId: fx.memberFileId }),
    assertAllowed: (r) => expect(typeof r).toBe("string"),
  },
  {
    ref: "api.filesGateway.files.trackUpload",
    access: "authenticated",
    call: async (a, fx) =>
      a.action(api.filesGateway.files.trackUpload, {
        originalName: `${fx.nextUnique("matrix-upload")}.png`,
        upload: await storeBlob(fx.ctx, "auth matrix upload", "image/png"),
        size: 18,
        type: "image/png",
      }),
    assertAllowed: expectId("fileId"),
  },
  {
    ref: "api.identity.memberships.inviteMember",
    access: "admin",
    call: (a, fx) =>
      a.mutation(api.identity.memberships.inviteMember, {
        ...orgArg(fx),
        email: `${fx.nextUnique("invite")}@example.test`,
        role: "member",
      }),
    assertAllowed: expectId("invitationId"),
  },
  {
    ref: "api.identity.memberships.listAssignableStaff",
    access: "staff",
    call: (a, fx) =>
      a.query(api.identity.memberships.listAssignableStaff, orgArg(fx)),
    assertAllowed: expectArr,
  },
  {
    ref: "api.identity.memberships.listMembers",
    access: "member",
    call: (a, fx) => a.query(api.identity.memberships.listMembers, orgArg(fx)),
    assertAllowed: expectArr,
  },
  {
    ref: "api.identity.memberships.suspendMember",
    access: "admin",
    call: (a, fx) =>
      a.mutation(api.identity.memberships.suspendMember, {
        ...orgArg(fx),
        membershipId: fx.victimMembershipId,
      }),
    assertAllowed: expectNull,
  },
  {
    ref: "api.identity.organizations.archiveOrganization",
    access: "owner",
    isolated: true,
    call: (a, fx) =>
      a.mutation(api.identity.organizations.archiveOrganization, orgArg(fx)),
    assertAllowed: expectNull,
  },
  {
    ref: "api.identity.organizations.createOrganization",
    access: "org-create",
    call: (a, fx) => {
      const suffix = fx.nextUnique("org");
      return a.mutation(api.identity.organizations.createOrganization, {
        name: `Auth Matrix Created ${suffix}`,
        slug: `auth-matrix-created-${suffix}`,
      });
    },
    assertAllowed: (r) =>
      expect(r).toMatchObject({
        organizationId: expect.any(String),
        slug: expect.stringContaining("auth-matrix-created-"),
      }),
  },
  {
    ref: "api.identity.organizations.getOrganization",
    access: "member",
    call: (a, fx) =>
      a.query(api.identity.organizations.getOrganization, orgArg(fx)),
    assertAllowed: (r, fx) =>
      expect(r).toMatchObject({ _id: fx.organizationId, slug: fx.orgSlug }),
  },
  {
    ref: "api.identity.organizations.updateOrganization",
    access: "admin",
    call: (a, fx) =>
      a.mutation(api.identity.organizations.updateOrganization, {
        ...orgArg(fx),
        description: "Auth matrix update",
      }),
    assertAllowed: expectNull,
  },
  {
    ref: "api.identity.profiles.getMyProfile",
    access: "authenticated",
    call: (a) => a.query(api.identity.profiles.getMyProfile, {}),
    assertAllowed: (r) =>
      expect(r).toMatchObject({
        role: expect.any(String),
        memberships: expect.any(Array),
      }),
  },
  {
    ref: "api.identity.profiles.requestBanUser",
    access: "platform-admin",
    call: (a, fx) =>
      a.mutation(api.identity.profiles.requestBanUser, {
        ...orgArg(fx),
        profileId: fx.memberProfileId,
        reason: "auth matrix probe",
      }),
    assertAllowed: expectNull,
  },
  {
    ref: "api.identity.profiles.requestUnbanUser",
    access: "platform-admin",
    call: (a, fx) =>
      a.mutation(api.identity.profiles.requestUnbanUser, {
        ...orgArg(fx),
        profileId: fx.memberProfileId,
      }),
    assertAllowed: expectNull,
  },
  {
    ref: "api.notify.announcements.sendAnnouncement",
    access: "staff",
    call: (a, fx) =>
      a.mutation(api.notify.announcements.sendAnnouncement, {
        ...orgArg(fx),
        occurrenceId: fx.occurrenceId,
        title: `Auth Matrix Announcement ${fx.nextUnique("announcement")}`,
        message: "Auth matrix announcement body",
      }),
    assertAllowed: (r) =>
      expect(r).toMatchObject({
        announcementId: expect.any(String),
        recipientCount: expect.any(Number),
      }),
  },
  {
    ref: "api.notify.preferences.getMyNotificationPreferences",
    access: "member",
    call: (a, fx) =>
      a.query(api.notify.preferences.getMyNotificationPreferences, orgArg(fx)),
    assertAllowed: (r) =>
      expect(r).toEqual({
        remindersOptOut: false,
        announcementsOptOut: false,
      }),
  },
  {
    ref: "api.notify.preferences.setMyNotificationPreferences",
    access: "member",
    expiredBanAllowed: true,
    call: (a, fx) =>
      a.mutation(api.notify.preferences.setMyNotificationPreferences, {
        ...orgArg(fx),
        remindersOptOut: true,
        announcementsOptOut: false,
      }),
    assertAllowed: (r) =>
      expect(r).toEqual({ remindersOptOut: true, announcementsOptOut: false }),
  },
  {
    ref: "api.notify.queue.listMyNotifications",
    access: "member",
    call: (a, fx) => a.query(api.notify.queue.listMyNotifications, orgArg(fx)),
    assertAllowed: expectArr,
  },
  {
    ref: "api.notify.queue.listNotifications",
    access: "staff",
    call: (a, fx) => a.query(api.notify.queue.listNotifications, orgArg(fx)),
    assertAllowed: expectArr,
  },
  {
    ref: "api.notify.reminders.listReminders",
    access: "staff",
    call: (a, fx) => a.query(api.notify.reminders.listReminders, orgArg(fx)),
    assertAllowed: expectArr,
  },
  {
    ref: "api.notify.settings.getNotificationSettings",
    access: "staff",
    call: (a, fx) =>
      a.query(api.notify.settings.getNotificationSettings, orgArg(fx)),
    assertAllowed: (r) =>
      expect(r).toMatchObject({
        quietHoursEnabled: expect.any(Boolean),
        reminderOffsetsMinutes: expect.any(Array),
      }),
  },
  {
    ref: "api.notify.settings.upsertNotificationSettings",
    access: "admin",
    call: (a, fx) =>
      a.mutation(api.notify.settings.upsertNotificationSettings, {
        ...orgArg(fx),
        quietHoursEnabled: false,
        quietHoursStartMinute: 1320,
        quietHoursEndMinute: 420,
        reminderOffsetsMinutes: [30],
      }),
    assertAllowed: (r) =>
      expect(r).toMatchObject({
        quietHoursEnabled: false,
        reminderOffsetsMinutes: [30],
      }),
  },
  {
    ref: "api.notify.templates.listNotificationTemplates",
    access: "staff",
    call: (a, fx) =>
      a.query(api.notify.templates.listNotificationTemplates, orgArg(fx)),
    assertAllowed: expectArr,
  },
  {
    ref: "api.notify.templates.upsertNotificationTemplate",
    access: "admin",
    call: (a, fx) =>
      a.mutation(api.notify.templates.upsertNotificationTemplate, {
        ...orgArg(fx),
        key: "booking.created",
        channel: "email",
        subjectTemplate: "Auth matrix template",
        bodyTemplate: "Auth matrix template body",
      }),
    assertAllowed: expectId("templateId"),
  },
  {
    ref: "api.publishing.discovery.getPublicOrganization",
    access: "public",
    call: (a, fx) =>
      a.query(api.publishing.discovery.getPublicOrganization, {
        orgSlug: fx.orgSlug,
      }),
    assertAllowed: (r, fx) => {
      expect(r).toMatchObject({
        name: "Auth Matrix Lab",
        slug: "auth-matrix-lab",
        publicEventTypeCount: 1,
      });
      expect(sortedObjectKeys(r)).toEqual(PUBLIC_ORGANIZATION_KEYS);
      expectPublicPayloadSafe(r, fx, "getPublicOrganization endpoint");
    },
  },
  {
    ref: "api.publishing.discovery.listPublicEventTypes",
    access: "public",
    call: (a, fx) =>
      a.query(api.publishing.discovery.listPublicEventTypes, {
        orgSlug: fx.orgSlug,
      }),
    assertAllowed: (r, fx) => {
      expectArr(r);
      const types = r as Array<Record<string, unknown>>;
      expect(types.map((t) => t.slug)).toEqual([fx.eventTypeSlug]);
      expect(types).toMatchObject([
        { visibility: "public", name: "Auth Matrix Workshop" },
      ]);
      for (const t of types) {
        expect(sortedObjectKeys(t)).toEqual(PUBLIC_EVENT_TYPE_LIST_KEYS);
        expectPublicPayloadSafe(t, fx, "listPublicEventTypes endpoint");
      }
    },
  },
  {
    ref: "api.publishing.discovery.getPublicEventType",
    access: "public",
    call: (a, fx) =>
      a.query(api.publishing.discovery.getPublicEventType, {
        orgSlug: fx.orgSlug,
        slug: fx.eventTypeSlug,
      }),
    assertAllowed: (r, fx) => {
      expect(r).toMatchObject({
        _id: fx.eventTypeId,
        slug: fx.eventTypeSlug,
        visibility: "public",
        name: "Auth Matrix Workshop",
        upcomingOccurrences: expect.arrayContaining([
          expect.objectContaining({ _id: fx.occurrenceId }),
        ]),
      });
      expect(sortedObjectKeys(r)).toEqual(PUBLIC_EVENT_TYPE_DETAIL_KEYS);
      expectPublicPayloadSafe(r, fx, "getPublicEventType endpoint");
    },
  },
  {
    ref: "api.publishing.discovery.listPublicOccurrences",
    access: "public",
    call: (a, fx) =>
      a.query(api.publishing.discovery.listPublicOccurrences, {
        orgSlug: fx.orgSlug,
      }),
    assertAllowed: (r, fx) => {
      expectArr(r);
      const rows = r as Array<Record<string, unknown>>;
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
    call: (a, fx) =>
      a.query(api.publishing.discovery.getPublicEventIcal, {
        orgSlug: fx.orgSlug,
        eventTypeSlug: fx.eventTypeSlug,
      }),
    assertAllowed: (r, fx) => {
      const ical = r as { filename: string; ics: string; truncated: boolean };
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
    call: (a, fx) =>
      a.query(api.reporting.exports.exportBookingsCsv, orgArg(fx)),
    assertAllowed: (r) =>
      expect(r).toMatchObject({
        filename: expect.any(String),
        csv: expect.any(String),
      }),
  },
  {
    ref: "api.reporting.exports.getOrgAnalyticsSummary",
    access: "staff",
    call: (a, fx) =>
      a.query(api.reporting.exports.getOrgAnalyticsSummary, orgArg(fx)),
    assertAllowed: (r) =>
      expect(r).toMatchObject({
        totalBookings: expect.any(Number),
        totalRevenueCents: expect.any(Number),
        truncated: expect.any(Boolean),
      }),
  },
  {
    ref: "api.webhooks.endpoints.createWebhookEndpoint",
    access: "admin",
    call: (a, fx) =>
      a.mutation(api.webhooks.endpoints.createWebhookEndpoint, {
        ...orgArg(fx),
        url: `https://example.org/auth-matrix-${fx.nextUnique("hook")}`,
        secret: "auth-matrix-secret-0123456789abcdefghijkl",
      }),
    assertAllowed: (r) =>
      expect(r).toMatchObject({
        endpointId: expect.any(String),
        secret: expect.any(String),
      }),
  },
  {
    ref: "api.webhooks.endpoints.listWebhookEndpoints",
    access: "admin",
    call: (a, fx) =>
      a.query(api.webhooks.endpoints.listWebhookEndpoints, orgArg(fx)),
    assertAllowed: expectArr,
  },
];

const isOrgScoped = (e: EndpointCase) => ORG_SCOPED_TIERS.includes(e.access);
const sharedEndpoints = () => MATRIX_ENDPOINTS.filter((e) => !e.isolated);
const endpointByRef = (ref: string) => {
  const found = MATRIX_ENDPOINTS.find((e) => e.ref === ref);
  if (!found) throw new Error(`Missing runtime auth matrix endpoint: ${ref}`);
  return found;
};
const rejectionPattern = (e: EndpointCase) =>
  e.access === "platform-admin"
    ? /Forbidden: platform\.admin required/
    : e.access === "org-create"
      ? /Forbidden: org\.create privilege required/
      : /Forbidden: insufficient-role/;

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

const isolatedOwnerRejections = (fx: MatrixFixture) =>
  [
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
  ] as const;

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
    for (const ref of PUBLIC_ENDPOINT_ALLOWLIST) {
      const contract = AUTH_MATRIX_CONTRACT[ref];
      expect(
        contract,
        `contract entry for public endpoint ${ref}`,
      ).toBeDefined();
      if (!contract) throw new Error(`Missing contract ${ref}`);
      expect(contract.wrapper, `${ref} wrapper`).toBe("publicQuery");
      expect(contract.tier, `${ref} tier`).toBe("public");
      expect(contract.runtimeCovered, `${ref} runtimeCovered`).toBe(true);
      const endpoint = endpointByRef(ref);
      expect(endpoint.access, `${endpoint.ref} runtime tier`).toBe("public");
      endpoint.assertAllowed?.(await endpoint.call(anon, fx), fx);
    }
    expect(
      sharedEndpoints()
        .filter((e) => e.access === "public")
        .map((e) => e.ref)
        .sort(compareCodePoints),
    ).toEqual([...PUBLIC_ENDPOINT_ALLOWLIST]);

    const publicOrg = await anon.query(
      api.publishing.discovery.getPublicOrganization,
      { orgSlug: fx.orgSlug },
    );
    expect(sortedObjectKeys(publicOrg)).toEqual(PUBLIC_ORGANIZATION_KEYS);
    expect(publicOrg).toMatchObject({
      name: "Auth Matrix Lab",
      slug: fx.orgSlug,
      publicEventTypeCount: 1,
    });
    expectPublicPayloadSafe(publicOrg, fx, "getPublicOrganization");

    const publicTypes = await anon.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: fx.orgSlug },
    );
    expect(publicTypes.map((t) => t.slug)).toEqual([fx.eventTypeSlug]);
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
    expect(unlistedDetail?.upcomingOccurrences.map((o) => o._id)).toContain(
      fx.unlistedOccurrenceId,
    );
    expectPublicPayloadSafe(unlistedDetail, fx, "getPublicEventType unlisted");

    const hiddenSlugs = [
      fx.privateEventTypeSlug,
      fx.hiddenEventTypeSlug,
      fx.archivedEventTypeSlug,
    ];
    for (const slug of hiddenSlugs) {
      expect(
        await anon.query(api.publishing.discovery.getPublicEventType, {
          orgSlug: fx.orgSlug,
          slug,
        }),
        `getPublicEventType hides ${slug}`,
      ).toBeNull();
    }

    const publicOccurrences = await anon.query(
      api.publishing.discovery.listPublicOccurrences,
      { orgSlug: fx.orgSlug },
    );
    expect(publicOccurrences.map((r) => r._id)).toEqual([fx.occurrenceId]);
    if (!publicOccurrences[0]) throw new Error("Missing public occurrence");
    expect(sortedObjectKeys(publicOccurrences[0])).toEqual(
      PUBLIC_OCCURRENCE_KEYS,
    );
    expectPublicPayloadSafe(
      publicOccurrences[0],
      fx,
      "listPublicOccurrences row",
    );
    expect(
      (
        await anon.query(api.publishing.discovery.listPublicOccurrences, {
          orgSlug: fx.orgSlug,
          eventTypeId: fx.unlistedEventTypeId,
        })
      ).map((r) => r._id),
    ).toEqual([fx.unlistedOccurrenceId]);

    const hiddenIds = [
      fx.privateEventTypeId,
      fx.hiddenEventTypeId,
      fx.archivedEventTypeId,
    ];
    for (const eventTypeId of hiddenIds) {
      expect(
        await anon.query(api.publishing.discovery.listPublicOccurrences, {
          orgSlug: fx.orgSlug,
          eventTypeId,
        }),
        `listPublicOccurrences hides ${eventTypeId}`,
      ).toEqual([]);
      expect(
        await anon.query(api.bookings.availability.getBookedTimeSlots, {
          orgSlug: fx.orgSlug,
          eventTypeId,
          date: fx.occurrenceStartsAt,
        }),
        `getBookedTimeSlots hides ${eventTypeId}`,
      ).toEqual([]);
    }

    const unlistedSlots = await anon.query(
      api.bookings.availability.getBookedTimeSlots,
      {
        orgSlug: fx.orgSlug,
        eventTypeId: fx.unlistedEventTypeId,
        date: fx.occurrenceStartsAt,
      },
    );
    expectArr(unlistedSlots);
    expect(
      unlistedSlots.some(
        (s) =>
          s.usageId === fx.unlistedOccurrenceId && s.source === "occurrence",
      ),
    ).toBe(true);
    for (const s of unlistedSlots) {
      expect(sortedObjectKeys(s)).toEqual(PUBLIC_BOOKED_SLOT_KEYS);
    }

    for (const [slug, name, label] of [
      [fx.eventTypeSlug, "Auth Matrix Workshop", "public"],
      [fx.unlistedEventTypeSlug, "Auth Matrix Unlisted Workshop", "unlisted"],
    ] as const) {
      const ical = await anon.query(
        api.publishing.discovery.getPublicEventIcal,
        { orgSlug: fx.orgSlug, eventTypeSlug: slug },
      );
      expect(sortedObjectKeys(ical)).toEqual(PUBLIC_ICAL_KEYS);
      expect(ical).toMatchObject({
        filename: `${fx.orgSlug}-${slug}.ics`,
        truncated: false,
      });
      expect(ical.ics).toContain(name);
      expectPublicPayloadSafe(ical, fx, `getPublicEventIcal ${label}`);
    }
    for (const slug of hiddenSlugs) {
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
      if (isOrgScoped(endpoint)) {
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
      if (endpoint.access === "authenticated") {
        for (const [label, actor] of [
          ["non-member", fx.actors.nonMember],
          ["other-org member", fx.actors.otherOrgMember],
        ] as const) {
          if (endpoint.resourceScoped) {
            await expectRejected(
              `${endpoint.ref} (${label} resource gate)`,
              endpoint.call(actor, fx),
              /Unauthorized: you do not have access to this file/,
            );
          } else {
            endpoint.assertAllowed?.(await endpoint.call(actor, fx), fx);
          }
        }
      }
    }

    const createOrgEp = endpointByRef(
      "api.identity.organizations.createOrganization",
    );
    createOrgEp.assertAllowed?.(
      await createOrgEp.call(fx.actors.otherOrgMember, fx),
      fx,
    );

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

    const tiers: Array<[string, Actor, ReadonlyArray<AuthTier>, boolean]> = [
      ["member", fx.actors.member, ["member", "authenticated"], false],
      ["staff", fx.actors.staff, ["member", "authenticated", "staff"], true],
      [
        "org admin",
        fx.actors.orgAdmin,
        ["member", "authenticated", "staff", "admin"],
        true,
      ],
      [
        "owner",
        fx.actors.owner,
        ["member", "authenticated", "staff", "admin", "owner", "org-create"],
        true,
      ],
    ];
    for (const [label, actor, allowed, checkPrivileged] of tiers) {
      for (const endpoint of endpoints) {
        if (endpoint.access === "public") continue;
        if (allowed.includes(endpoint.access)) {
          if (
            checkPrivileged &&
            (endpoint.access === "member" ||
              endpoint.access === "authenticated")
          ) {
            expect(
              AUTH_MATRIX_CONTRACT[endpoint.ref]?.platformAdminAllowed,
              `${endpoint.ref} privileged actor on ${endpoint.access}`,
            ).toBe(true);
          }
          endpoint.assertAllowed?.(await endpoint.call(actor, fx), fx);
        } else {
          await expectRejected(
            `${endpoint.ref} (${label})`,
            endpoint.call(actor, fx),
            rejectionPattern(endpoint),
          );
        }
      }
    }

    const expiredEndpoints = endpoints.filter((e) => e.expiredBanAllowed);
    expect(expiredEndpoints.length).toBeGreaterThan(0);
    for (const endpoint of expiredEndpoints) {
      endpoint.assertAllowed?.(
        await endpoint.call(fx.actors.expiredBan, fx),
        fx,
      );
    }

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
        endpoint.assertAllowed?.(
          await endpoint.call(fx.actors.platformAdminMember, fx),
          fx,
        );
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
        endpoint.assertAllowed?.(
          await endpoint.call(fx.actors.platformAdminMember, fx),
          fx,
        );
      }
    }
  });

  test("isolated owner tier: dev-only dummyData clear enforces owner/platform-admin and dev env", async () => {
    const endpoint = endpointByRef("api.admin.dummyData.clearDummyData");
    const fx = await setupMatrix();
    await withEnv(
      {
        VITE_ENV: undefined,
        ENABLE_DUMMY_SEEDER: undefined,
        CONVEX_DEPLOYMENT: undefined,
      },
      async () => {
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
      },
    );
    await withEnv(
      {
        VITE_ENV: "development",
        ENABLE_DUMMY_SEEDER: "true",
        CONVEX_DEPLOYMENT: undefined,
      },
      async () => {
        for (const [label, actor, pattern] of isolatedOwnerRejections(fx)) {
          await expectRejected(
            `${endpoint.ref} (${label})`,
            endpoint.call(actor, fx),
            pattern,
          );
        }
        for (const actor of [fx.actors.owner, fx.actors.platformAdminMember]) {
          endpoint.assertAllowed?.(await endpoint.call(actor, fx), fx);
        }
      },
    );
  });

  test("isolated owner tier: archiveOrganization is owner/platform-admin only", async () => {
    const endpoint = endpointByRef(
      "api.identity.organizations.archiveOrganization",
    );
    const fx = await setupMatrix();
    for (const [label, actor, pattern] of isolatedOwnerRejections(fx)) {
      await expectRejected(
        `${endpoint.ref} (${label})`,
        endpoint.call(actor, fx),
        pattern,
      );
    }
    endpoint.assertAllowed?.(await endpoint.call(fx.actors.owner, fx), fx);
    expect(
      (await fx.ctx.t.run((c) => c.db.get("organizations", fx.organizationId)))
        ?.status,
    ).toBe("archived");

    const fxPlatformAdmin = await setupMatrix();
    endpoint.assertAllowed?.(
      await endpoint.call(
        fxPlatformAdmin.actors.platformAdminMember,
        fxPlatformAdmin,
      ),
      fxPlatformAdmin,
    );
    expect(
      (
        await fxPlatformAdmin.ctx.t.run((c) =>
          c.db.get("organizations", fxPlatformAdmin.organizationId),
        )
      )?.status,
    ).toBe("archived");
  });
});
