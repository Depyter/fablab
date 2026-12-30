import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import {
  addMember,
  createOrg,
  DAY_MS,
  HOUR_MS,
  insertEventType,
  insertModerationTask,
} from "./fixtures";
import { setupUsers, type TestActor, type TestSetup } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

enableUnmoderatedTextForTests();

const SUMMARY_KEYS =
  "_id _creationTime organizationId kind eventTypeId occurrenceId participantProfileId assignedStaffProfileId title status totalCents totalPaidCents stockAllocated stockConsumed fulfillmentMode materialMode pricingVariant createdAt archivalDeadline".split(
    " ",
  );
const DETAIL_KEYS = [
  ...SUMMARY_KEYS,
  "description",
  "notes",
  "lines",
  "truncated",
];
const LINE_KEYS =
  "_id _creationTime organizationId bookingId itemId variantName kind description startsAt endsAt resourceId quantity setupFeeCents timeCostCents materialCostCents lineTotalCents rateCents unitName durationMinutes materials".split(
    " ",
  );
const MATERIAL_KEYS =
  "_id _creationTime organizationId bookingLineId materialId quantityMilli unitPriceCents lineCostCents".split(
    " ",
  );
const BOOKING_FORBIDDEN =
  "clientRequestId formResponses createdByProfileId attachmentFileIds moderationTaskId payload snapshot".split(
    " ",
  );
const OCC_REG_KEYS =
  "_id _creationTime organizationId occurrenceId eventTypeId participantProfileId status participantName participantEmail".split(
    " ",
  );
const MY_REG_KEYS =
  "_id _creationTime organizationId occurrenceId eventTypeId participantProfileId status occurrenceStartsAt occurrenceStatus eventTypeName".split(
    " ",
  );
const TRUNC_KEYS = "eventTypeLinks lines materials payments".split(" ");
const CAL_ENV_KEYS = ["items", "truncated"];
const CAL_ITEM_KEYS =
  "_id clientName endTime projectAlias projectId projectStatus resourceId serviceId startTime".split(
    " ",
  );
const REG_FORBIDDEN =
  "formResponses checkInCode bookingId moderationStatus moderationCategory moderationTaskId payload snapshot".split(
    " ",
  );

function expectNoKeys(row: object, forbidden: readonly string[]) {
  for (const key of forbidden) expect(row).not.toHaveProperty(key);
}

function expectDto(
  row: object,
  keys: readonly string[],
  forbidden: readonly string[],
  match?: object,
) {
  expect(Object.keys(row).sort()).toEqual([...keys].sort());
  expectNoKeys(row, forbidden);
  if (match) expect(row).toMatchObject(match);
}

async function setupDtoFixture(ctx: TestSetup) {
  const organizationId = await createOrg(ctx, "DTO Allowlist Boundary Lab");
  await addMember(ctx, organizationId, ctx.harleyId);
  const now = Date.now();
  const startsAt = now + HOUR_MS;
  const endsAt = startsAt + HOUR_MS;
  const createdAt = now - 1_000;
  const archivalDeadline = now + 30 * DAY_MS;

  const moderationTaskId = await insertModerationTask(ctx.t, {
    organizationId,
    targetType: "booking",
    targetId: "dto-allowlist-target",
    texts: ["DTO input"],
    nextAttemptAt: now,
  });
  const eventTypeId = await insertEventType(ctx.t, {
    organizationId,
    name: "DTO Workshop",
    slug: "dto-workshop",
    description: "DTO fixture event type",
  });

  const ids = await ctx.t.run(async (c) => {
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
      startsAt,
      endsAt,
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
    await c.db.insert("bookingMaterials", {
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
    return { occurrenceId, bookingId, registrationId, staffRegistrationId };
  });

  return {
    organizationId,
    eventTypeId,
    ...ids,
    startsAt,
    endsAt,
    createdAt,
    archivalDeadline,
  };
}

describe("strict allowlist DTO boundary", () => {
  test("getBooking/listBookings project explicit booking, line, and material fields and hide internal pointers", async () => {
    const ctx = await setupUsers();
    const fixture = await setupDtoFixture(ctx);
    const getBook = (a: TestActor) =>
      a.query(api.bookings.bookings.getBooking, {
        organizationId: fixture.organizationId,
        bookingId: fixture.bookingId,
      });
    const listBooks = (a: TestActor, status?: "pending") =>
      a.query(api.bookings.bookings.listBookings, {
        organizationId: fixture.organizationId,
        ...(status ? { status } : {}),
      });

    const mDetail = await getBook(ctx.tHarley);
    expectDto(
      mDetail,
      DETAIL_KEYS,
      [...BOOKING_FORBIDDEN, "moderationStatus", "moderationCategory"],
      {
        totalCents: 12_345,
        totalPaidCents: 2_500,
        createdAt: fixture.createdAt,
        archivalDeadline: fixture.archivalDeadline,
        truncated: false,
      },
    );
    expect(Number.isInteger(mDetail.totalCents)).toBe(true);
    expect(Number.isInteger(mDetail.totalPaidCents)).toBe(true);

    const mLine = mDetail.lines[0];
    if (!mLine) throw new Error("member booking line missing");
    expectDto(mLine, LINE_KEYS, [], {
      startsAt: fixture.startsAt,
      endsAt: fixture.endsAt,
      lineTotalCents: 4_900,
    });
    expect(Number.isInteger(mLine.lineTotalCents)).toBe(true);

    const mMat = mLine.materials[0];
    if (!mMat) throw new Error("member booking material missing");
    expectDto(mMat, MATERIAL_KEYS, ["costPerUnitCents"], {
      unitPriceCents: 200,
      lineCostCents: 400,
      quantityMilli: 2_000,
    });
    expect(Number.isInteger(mMat.unitPriceCents)).toBe(true);
    expect(Number.isInteger(mMat.lineCostCents)).toBe(true);

    const sDetail = await getBook(ctx.tMaker);
    expectDto(
      sDetail,
      [...DETAIL_KEYS, "moderationStatus", "moderationCategory"],
      BOOKING_FORBIDDEN,
      {
        moderationStatus: "pending",
        moderationCategory: "spam",
        truncated: false,
      },
    );
    const sMat = sDetail.lines[0]?.materials[0];
    if (!sMat) throw new Error("staff booking material missing");
    expectDto(sMat, [...MATERIAL_KEYS, "costPerUnitCents"], [], {
      costPerUnitCents: 100,
    });

    const mList = await listBooks(ctx.tHarley);
    expect(mList).toHaveLength(1);
    if (!mList[0]) throw new Error("member booking list row missing");
    expectDto(
      mList[0],
      SUMMARY_KEYS,
      [
        ...BOOKING_FORBIDDEN,
        "moderationStatus",
        "moderationCategory",
        "description",
        "notes",
        "lines",
      ],
      {
        _id: fixture.bookingId,
        title: "DTO Booking",
        status: "pending",
        participantProfileId: ctx.harleyId,
        totalCents: 12_345,
        totalPaidCents: 2_500,
      },
    );

    const sList = await listBooks(ctx.tMaker);
    expect(sList).toHaveLength(1);
    if (!sList[0]) throw new Error("staff booking list row missing");
    expectDto(
      sList[0],
      [...SUMMARY_KEYS, "moderationStatus", "moderationCategory"],
      BOOKING_FORBIDDEN,
      {
        moderationStatus: "pending",
        moderationCategory: "spam",
      },
    );

    const sPending = await listBooks(ctx.tMaker, "pending");
    expect(sPending.map((r) => r._id)).toEqual([fixture.bookingId]);
    expectDto(
      sPending[0] ?? {},
      [...SUMMARY_KEYS, "moderationStatus", "moderationCategory"],
      [],
    );
  });

  test("listRegistrationsForOccurrence/getMyRegistrations project explicit registration fields without internal pointers", async () => {
    const ctx = await setupUsers();
    const fixture = await setupDtoFixture(ctx);
    const listRegs = (a: TestActor) =>
      a.query(api.events.registrations.listRegistrationsForOccurrence, {
        organizationId: fixture.organizationId,
        occurrenceId: fixture.occurrenceId,
      });

    const mList = await listRegs(ctx.tHarley);
    expect(mList).toHaveLength(1);
    if (!mList[0]) throw new Error("member registration row missing");
    expectDto(mList[0], OCC_REG_KEYS, REG_FORBIDDEN, {
      _id: fixture.registrationId,
      organizationId: fixture.organizationId,
      occurrenceId: fixture.occurrenceId,
      eventTypeId: fixture.eventTypeId,
      participantProfileId: ctx.harleyId,
      status: "registered",
      participantName: "Harley",
      participantEmail: null,
    });

    const sList = await listRegs(ctx.tMaker);
    expect(sList).toHaveLength(2);
    for (const r of sList) {
      expectDto(r, OCC_REG_KEYS, REG_FORBIDDEN);
      expect(typeof r.participantEmail).toBe("string");
    }
    expect(sList.find((r) => r._id === fixture.registrationId)).toMatchObject({
      participantName: "Harley",
      participantEmail: "delivered+harley@resend.dev",
    });
    expect(
      sList.find((r) => r._id === fixture.staffRegistrationId),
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
    if (!mine[0]) throw new Error("my registration row missing");
    expectDto(mine[0], MY_REG_KEYS, REG_FORBIDDEN, {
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

    for (const actor of [ctx.tHarley, ctx.tMaker]) {
      const details = await actor.query(
        api.bookings.queries.getBookingDetails,
        {
          organizationId: fixture.organizationId,
          bookingId: fixture.bookingId,
        },
      );
      expect(details.truncated).toBe(false);
      expectDto(details.truncation, TRUNC_KEYS, [], {
        lines: false,
        materials: false,
        payments: false,
        eventTypeLinks: false,
      });
      if (actor === ctx.tHarley) expectNoKeys(details, BOOKING_FORBIDDEN);
    }

    await ctx.t.run((c) =>
      c.db.patch("bookings", fixture.bookingId, { moderationStatus: "clean" }),
    );
    const range = {
      organizationId: fixture.organizationId,
      startTime: fixture.startsAt - HOUR_MS,
      endTime: fixture.endsAt + HOUR_MS,
    };
    for (const tab of ["services", "resources"] as const) {
      for (const actor of [ctx.tMaker, ctx.tHarley]) {
        const cal = await actor.query(
          api.calendar.booking.getCalendarBookings,
          { ...range, tab },
        );
        expectDto(cal, CAL_ENV_KEYS, [], { truncated: false });
        expect(cal.items.length).toBeGreaterThan(0);
        for (const item of cal.items)
          expectDto(item, CAL_ITEM_KEYS, ["truncated"]);
      }
    }
  });
});
