import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import { setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Fixtures exercise DTO projection only; no moderation provider calls occur.
enableUnmoderatedTextForTests();

const HOUR = 3_600_000;
const DAY = 86_400_000;

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

const BOOKING_SUMMARY_KEYS = [
  "_id",
  "_creationTime",
  "organizationId",
  "kind",
  "eventTypeId",
  "occurrenceId",
  "participantProfileId",
  "assignedStaffProfileId",
  "title",
  "status",
  "totalCents",
  "totalPaidCents",
  "stockAllocated",
  "stockConsumed",
  "fulfillmentMode",
  "materialMode",
  "pricingVariant",
  "createdAt",
  "archivalDeadline",
];

const BOOKING_DETAIL_KEYS = [
  ...BOOKING_SUMMARY_KEYS,
  "description",
  "notes",
  "lines",
  "truncated",
];

const BOOKING_LINE_KEYS = [
  "_id",
  "_creationTime",
  "organizationId",
  "bookingId",
  "itemId",
  "variantName",
  "kind",
  "description",
  "startsAt",
  "endsAt",
  "resourceId",
  "quantity",
  "setupFeeCents",
  "timeCostCents",
  "materialCostCents",
  "lineTotalCents",
  "rateCents",
  "unitName",
  "durationMinutes",
  "materials",
];

const BOOKING_MATERIAL_KEYS = [
  "_id",
  "_creationTime",
  "organizationId",
  "bookingLineId",
  "materialId",
  "quantityMilli",
  "unitPriceCents",
  "lineCostCents",
];

const BOOKING_FORBIDDEN_KEYS = [
  "clientRequestId",
  "formResponses",
  "createdByProfileId",
  "attachmentFileIds",
  "moderationTaskId",
  "payload",
  "snapshot",
];

const OCCURRENCE_REGISTRATION_KEYS = [
  "_id",
  "_creationTime",
  "organizationId",
  "occurrenceId",
  "eventTypeId",
  "participantProfileId",
  "status",
  "participantName",
  "participantEmail",
];

const MY_REGISTRATION_KEYS = [
  "_id",
  "_creationTime",
  "organizationId",
  "occurrenceId",
  "eventTypeId",
  "participantProfileId",
  "status",
  "occurrenceStartsAt",
  "occurrenceStatus",
  "eventTypeName",
];

const BOOKING_DETAILS_TRUNCATION_KEYS = [
  "eventTypeLinks",
  "lines",
  "materials",
  "payments",
];

const CALENDAR_BOOKINGS_ENVELOPE_KEYS = ["items", "truncated"];

const CALENDAR_BOOKING_ITEM_KEYS = [
  "_id",
  "clientName",
  "endTime",
  "projectAlias",
  "projectId",
  "projectStatus",
  "resourceId",
  "serviceId",
  "startTime",
];

const REGISTRATION_FORBIDDEN_KEYS = [
  "formResponses",
  "checkInCode",
  "bookingId",
  "moderationStatus",
  "moderationCategory",
  "moderationTaskId",
  "payload",
  "snapshot",
];

function sorted(keys: ReadonlyArray<string>): Array<string> {
  return [...keys].sort();
}

function assertForbiddenKeysAbsent(
  row: Record<string, unknown>,
  forbiddenKeys: ReadonlyArray<string>,
): void {
  for (const key of forbiddenKeys) {
    expect(row).not.toHaveProperty(key);
  }
}

async function setupDtoFixture(ctx: Ctx) {
  const { organizationId } = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name: "DTO Allowlist Boundary Lab" },
  );
  await ctx.t.run((c) =>
    c.db.insert("memberships", {
      organizationId,
      userProfileId: ctx.harleyId,
      role: "member",
      status: "active",
    }),
  );

  const now = Date.now();
  const startsAt = now + HOUR;
  const endsAt = startsAt + HOUR;
  const createdAt = now - 1_000;
  const archivalDeadline = now + 30 * DAY;
  const lineStartsAt = startsAt;
  const lineEndsAt = startsAt + HOUR;

  const ids = await ctx.t.run(async (c) => {
    const moderationTaskId = await c.db.insert("moderationTasks", {
      organizationId,
      targetType: "booking",
      targetId: "dto-allowlist-target",
      texts: ["DTO input"],
      status: "pending",
      attempts: 0,
      nextAttemptAt: now,
    });
    const eventTypeId = await c.db.insert("eventTypes", {
      organizationId,
      name: "DTO Workshop",
      slug: "dto-workshop",
      description: "DTO fixture event type",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      visibility: "public",
      status: "active",
      moderationStatus: "clean",
    });
    const eventSeriesId = await c.db.insert("eventSeries", {
      organizationId,
      eventTypeId,
      firstStartTime: startsAt,
      firstEndTime: endsAt,
      mode: "single",
      status: "active",
    });
    const occurrenceId = await c.db.insert("occurrences", {
      organizationId,
      eventSeriesId,
      eventTypeId,
      startsAt,
      endsAt,
      capacity: 5,
      registeredCount: 2,
      status: "scheduled",
      resourceIds: [],
      materialIds: [],
    });
    const resourceId = await c.db.insert("catalogResources", {
      organizationId,
      name: "DTO Resource",
      category: "room",
      type: "space",
      description: "DTO fixture resource",
      status: "available",
      quantityTotal: 1,
      imageFileIds: [],
    });
    const materialId = await c.db.insert("catalogMaterials", {
      organizationId,
      name: "DTO Material",
      category: "filament",
      unit: "g",
      currentStockMilli: 10_000,
      unitPriceCents: 200,
      costPerUnitCents: 100,
    });
    const bookingId = await c.db.insert("bookings", {
      organizationId,
      kind: "service_job",
      eventTypeId,
      occurrenceId,
      participantProfileId: ctx.harleyId,
      assignedStaffProfileId: ctx.makerId,
      createdByProfileId: ctx.harleyId,
      title: "DTO Booking",
      description: "Participant-visible description",
      notes: "Participant-visible notes",
      status: "pending",
      formResponses: JSON.stringify({ secret: "internal-form-answer" }),
      clientRequestId: "internal-client-request-id",
      totalCents: 12_345,
      totalPaidCents: 2_500,
      stockAllocated: true,
      stockConsumed: false,
      fulfillmentMode: "full-service",
      materialMode: "buy-from-lab",
      pricingVariant: "Standard",
      attachmentFileIds: [],
      archivalDeadline,
      createdAt,
      moderationStatus: "pending",
      moderationCategory: "spam",
      moderationTaskId,
    });
    const bookingLineId = await c.db.insert("bookingLines", {
      organizationId,
      bookingId,
      itemId: "fab",
      variantName: "UP",
      kind: "time",
      description: "DTO frozen line",
      startsAt: lineStartsAt,
      endsAt: lineEndsAt,
      resourceId,
      quantity: 1,
      setupFeeCents: 1_500,
      timeCostCents: 3_000,
      materialCostCents: 400,
      lineTotalCents: 4_900,
      rateCents: 3_000,
      unitName: "hour",
      durationMinutes: 60,
    });
    const bookingMaterialId = await c.db.insert("bookingMaterials", {
      organizationId,
      bookingLineId,
      materialId,
      quantityMilli: 2_000,
      unitPriceCents: 200,
      costPerUnitCents: 100,
      lineCostCents: 400,
    });
    const registrationId = await c.db.insert("registrations", {
      organizationId,
      occurrenceId,
      eventTypeId,
      participantProfileId: ctx.harleyId,
      status: "registered",
      bookingId,
      formResponses: JSON.stringify({ meal: "veg" }),
      checkInCode: "0123456789abcdef",
    });
    const staffRegistrationId = await c.db.insert("registrations", {
      organizationId,
      occurrenceId,
      eventTypeId,
      participantProfileId: ctx.makerId,
      status: "confirmed",
      formResponses: JSON.stringify({ meal: "none" }),
      checkInCode: "fedcba9876543210",
    });
    return {
      moderationTaskId,
      eventTypeId,
      occurrenceId,
      resourceId,
      materialId,
      bookingId,
      bookingLineId,
      bookingMaterialId,
      registrationId,
      staffRegistrationId,
    };
  });

  return {
    organizationId,
    ...ids,
    startsAt,
    endsAt,
    createdAt,
    archivalDeadline,
    lineStartsAt,
    lineEndsAt,
  };
}

describe("strict allowlist DTO boundary", () => {
  test("getBooking/listBookings project explicit booking, line, and material fields and hide internal pointers", async () => {
    const ctx = await setupUsers();
    const fixture = await setupDtoFixture(ctx);

    const memberDetail = await ctx.tHarley.query(
      api.bookings.bookings.getBooking,
      { organizationId: fixture.organizationId, bookingId: fixture.bookingId },
    );
    expect(Object.keys(memberDetail).sort()).toEqual(
      sorted(BOOKING_DETAIL_KEYS),
    );
    assertForbiddenKeysAbsent(
      memberDetail as unknown as Record<string, unknown>,
      BOOKING_FORBIDDEN_KEYS,
    );
    expect(memberDetail).not.toHaveProperty("moderationStatus");
    expect(memberDetail).not.toHaveProperty("moderationCategory");
    expect(memberDetail.totalCents).toBe(12_345);
    expect(memberDetail.totalPaidCents).toBe(2_500);
    expect(Number.isInteger(memberDetail.totalCents)).toBe(true);
    expect(Number.isInteger(memberDetail.totalPaidCents)).toBe(true);
    expect(memberDetail.createdAt).toBe(fixture.createdAt);
    expect(memberDetail.archivalDeadline).toBe(fixture.archivalDeadline);
    expect(memberDetail.truncated).toBe(false);

    const memberLine = memberDetail.lines[0];
    if (!memberLine) throw new Error("member booking line missing");
    expect(Object.keys(memberLine).sort()).toEqual(sorted(BOOKING_LINE_KEYS));
    expect(memberLine.startsAt).toBe(fixture.lineStartsAt);
    expect(memberLine.endsAt).toBe(fixture.lineEndsAt);
    expect(memberLine.lineTotalCents).toBe(4_900);
    expect(Number.isInteger(memberLine.lineTotalCents)).toBe(true);

    const memberMaterial = memberLine.materials[0];
    if (!memberMaterial) throw new Error("member booking material missing");
    expect(Object.keys(memberMaterial).sort()).toEqual(
      sorted(BOOKING_MATERIAL_KEYS),
    );
    expect(memberMaterial).not.toHaveProperty("costPerUnitCents");
    expect(memberMaterial.unitPriceCents).toBe(200);
    expect(memberMaterial.lineCostCents).toBe(400);
    expect(memberMaterial.quantityMilli).toBe(2_000);
    expect(Number.isInteger(memberMaterial.unitPriceCents)).toBe(true);
    expect(Number.isInteger(memberMaterial.lineCostCents)).toBe(true);

    const staffDetail = await ctx.tMaker.query(
      api.bookings.bookings.getBooking,
      { organizationId: fixture.organizationId, bookingId: fixture.bookingId },
    );
    expect(Object.keys(staffDetail).sort()).toEqual(
      sorted([
        ...BOOKING_DETAIL_KEYS,
        "moderationStatus",
        "moderationCategory",
      ]),
    );
    assertForbiddenKeysAbsent(
      staffDetail as unknown as Record<string, unknown>,
      BOOKING_FORBIDDEN_KEYS,
    );
    expect(staffDetail).toMatchObject({
      moderationStatus: "pending",
      moderationCategory: "spam",
      truncated: false,
    });
    const staffLine = staffDetail.lines[0];
    if (!staffLine) throw new Error("staff booking line missing");
    const staffMaterial = staffLine.materials[0];
    if (!staffMaterial) throw new Error("staff booking material missing");
    expect(Object.keys(staffMaterial).sort()).toEqual(
      sorted([...BOOKING_MATERIAL_KEYS, "costPerUnitCents"]),
    );
    expect(staffMaterial.costPerUnitCents).toBe(100);

    const memberList = await ctx.tHarley.query(
      api.bookings.bookings.listBookings,
      { organizationId: fixture.organizationId },
    );
    expect(memberList).toHaveLength(1);
    const memberRow = memberList[0];
    if (!memberRow) throw new Error("member booking list row missing");
    expect(Object.keys(memberRow).sort()).toEqual(sorted(BOOKING_SUMMARY_KEYS));
    assertForbiddenKeysAbsent(
      memberRow as unknown as Record<string, unknown>,
      BOOKING_FORBIDDEN_KEYS,
    );
    expect(memberRow).not.toHaveProperty("moderationStatus");
    expect(memberRow).not.toHaveProperty("moderationCategory");
    expect(memberRow).not.toHaveProperty("description");
    expect(memberRow).not.toHaveProperty("notes");
    expect(memberRow).not.toHaveProperty("lines");
    expect(memberRow).toMatchObject({
      _id: fixture.bookingId,
      title: "DTO Booking",
      status: "pending",
      participantProfileId: ctx.harleyId,
      totalCents: 12_345,
      totalPaidCents: 2_500,
    });

    const staffList = await ctx.tMaker.query(
      api.bookings.bookings.listBookings,
      { organizationId: fixture.organizationId },
    );
    expect(staffList).toHaveLength(1);
    const staffRow = staffList[0];
    if (!staffRow) throw new Error("staff booking list row missing");
    expect(Object.keys(staffRow).sort()).toEqual(
      sorted([
        ...BOOKING_SUMMARY_KEYS,
        "moderationStatus",
        "moderationCategory",
      ]),
    );
    assertForbiddenKeysAbsent(
      staffRow as unknown as Record<string, unknown>,
      BOOKING_FORBIDDEN_KEYS,
    );
    expect(staffRow).toMatchObject({
      moderationStatus: "pending",
      moderationCategory: "spam",
    });

    const staffPendingList = await ctx.tMaker.query(
      api.bookings.bookings.listBookings,
      { organizationId: fixture.organizationId, status: "pending" },
    );
    expect(staffPendingList.map((row) => row._id)).toEqual([fixture.bookingId]);
    expect(Object.keys(staffPendingList[0] ?? {}).sort()).toEqual(
      sorted([
        ...BOOKING_SUMMARY_KEYS,
        "moderationStatus",
        "moderationCategory",
      ]),
    );
  });

  test("listRegistrationsForOccurrence/getMyRegistrations project explicit registration fields without internal pointers", async () => {
    const ctx = await setupUsers();
    const fixture = await setupDtoFixture(ctx);

    const memberList = await ctx.tHarley.query(
      api.events.registrations.listRegistrationsForOccurrence,
      {
        organizationId: fixture.organizationId,
        occurrenceId: fixture.occurrenceId,
      },
    );
    expect(memberList).toHaveLength(1);
    const memberRow = memberList[0];
    if (!memberRow) throw new Error("member registration row missing");
    expect(Object.keys(memberRow).sort()).toEqual(
      sorted(OCCURRENCE_REGISTRATION_KEYS),
    );
    assertForbiddenKeysAbsent(
      memberRow as unknown as Record<string, unknown>,
      REGISTRATION_FORBIDDEN_KEYS,
    );
    expect(memberRow).toMatchObject({
      _id: fixture.registrationId,
      organizationId: fixture.organizationId,
      occurrenceId: fixture.occurrenceId,
      eventTypeId: fixture.eventTypeId,
      participantProfileId: ctx.harleyId,
      status: "registered",
      participantName: "Harley",
      participantEmail: null,
    });

    const staffList = await ctx.tMaker.query(
      api.events.registrations.listRegistrationsForOccurrence,
      {
        organizationId: fixture.organizationId,
        occurrenceId: fixture.occurrenceId,
      },
    );
    expect(staffList).toHaveLength(2);
    for (const row of staffList) {
      expect(Object.keys(row).sort()).toEqual(
        sorted(OCCURRENCE_REGISTRATION_KEYS),
      );
      assertForbiddenKeysAbsent(
        row as unknown as Record<string, unknown>,
        REGISTRATION_FORBIDDEN_KEYS,
      );
      expect(typeof row.participantEmail).toBe("string");
    }
    expect(
      staffList.find((row) => row._id === fixture.registrationId),
    ).toMatchObject({
      participantName: "Harley",
      participantEmail: "delivered+harley@resend.dev",
    });
    expect(
      staffList.find((row) => row._id === fixture.staffRegistrationId),
    ).toMatchObject({
      participantName: "Maker",
      participantEmail: "delivered+maker@resend.dev",
      status: "confirmed",
    });

    const mine = await ctx.tHarley.query(
      api.events.registrations.getMyRegistrations,
      {},
    );
    expect(mine).toHaveLength(1);
    const myRow = mine[0];
    if (!myRow) throw new Error("my registration row missing");
    expect(Object.keys(myRow).sort()).toEqual(sorted(MY_REGISTRATION_KEYS));
    assertForbiddenKeysAbsent(
      myRow as unknown as Record<string, unknown>,
      REGISTRATION_FORBIDDEN_KEYS,
    );
    expect(myRow).toMatchObject({
      _id: fixture.registrationId,
      organizationId: fixture.organizationId,
      occurrenceId: fixture.occurrenceId,
      eventTypeId: fixture.eventTypeId,
      participantProfileId: ctx.harleyId,
      status: "registered",
      occurrenceStartsAt: fixture.startsAt,
      occurrenceStatus: "scheduled",
      eventTypeName: "DTO Workshop",
    });
  });

  test("getBookingDetails exposes exact truncation object shape and getCalendarBookings exposes { items, truncated } with 9-key items", async () => {
    const ctx = await setupUsers();
    const fixture = await setupDtoFixture(ctx);

    const memberDetails = await ctx.tHarley.query(
      api.bookings.queries.getBookingDetails,
      { organizationId: fixture.organizationId, bookingId: fixture.bookingId },
    );
    expect(memberDetails.truncated).toBe(false);
    expect(sorted(Object.keys(memberDetails.truncation))).toEqual(
      sorted(BOOKING_DETAILS_TRUNCATION_KEYS),
    );
    expect(memberDetails.truncation).toEqual({
      lines: false,
      materials: false,
      payments: false,
      eventTypeLinks: false,
    });
    assertForbiddenKeysAbsent(
      memberDetails as unknown as Record<string, unknown>,
      BOOKING_FORBIDDEN_KEYS,
    );

    const staffDetails = await ctx.tMaker.query(
      api.bookings.queries.getBookingDetails,
      { organizationId: fixture.organizationId, bookingId: fixture.bookingId },
    );
    expect(staffDetails.truncated).toBe(false);
    expect(sorted(Object.keys(staffDetails.truncation))).toEqual(
      sorted(BOOKING_DETAILS_TRUNCATION_KEYS),
    );
    expect(staffDetails.truncation).toEqual({
      lines: false,
      materials: false,
      payments: false,
      eventTypeLinks: false,
    });

    // Make booking moderation clean so non-staff calendar also projects it.
    await ctx.t.run((c) =>
      c.db.patch("bookings", fixture.bookingId, { moderationStatus: "clean" }),
    );
    const range = {
      organizationId: fixture.organizationId,
      startTime: fixture.startsAt - HOUR,
      endTime: fixture.endsAt + HOUR,
    };

    for (const tab of ["services", "resources"] as const) {
      const staffCal = await ctx.tMaker.query(
        api.calendar.booking.getCalendarBookings,
        { ...range, tab },
      );
      expect(sorted(Object.keys(staffCal))).toEqual(
        sorted(CALENDAR_BOOKINGS_ENVELOPE_KEYS),
      );
      expect(staffCal.truncated).toBe(false);
      expect(staffCal.items.length).toBeGreaterThan(0);
      for (const item of staffCal.items) {
        expect(sorted(Object.keys(item))).toEqual(
          sorted(CALENDAR_BOOKING_ITEM_KEYS),
        );
        expect(item).not.toHaveProperty("truncated");
      }

      const memberCal = await ctx.tHarley.query(
        api.calendar.booking.getCalendarBookings,
        { ...range, tab },
      );
      expect(sorted(Object.keys(memberCal))).toEqual(
        sorted(CALENDAR_BOOKINGS_ENVELOPE_KEYS),
      );
      expect(memberCal.truncated).toBe(false);
      expect(memberCal.items.length).toBeGreaterThan(0);
      for (const item of memberCal.items) {
        expect(sorted(Object.keys(item))).toEqual(
          sorted(CALENDAR_BOOKING_ITEM_KEYS),
        );
        expect(item).not.toHaveProperty("truncated");
      }
    }
  });
});
