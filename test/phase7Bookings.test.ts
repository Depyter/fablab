import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import {
  flushScheduledFunctions,
  resolveTestSubject,
  setupUsers,
} from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Booking fixtures create benign content; text moderation is covered
// fail-closed in phase7ModerationQueue.test.ts.
enableUnmoderatedTextForTests();

const HOUR = 3_600_000;
const DAY = 86_400_000;

function nextMonday9am(offsetMinutes = 480): number {
  const today = startOfDayWithOffset(Date.now(), offsetMinutes);
  const dow = weekdayWithOffset(today, offsetMinutes);
  const diff = (1 - dow + 7) % 7;
  let candidate = today + diff * DAY + 9 * HOUR;
  if (candidate <= Date.now()) candidate += 7 * DAY;
  return candidate;
}

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

async function profileIdBySubject(
  t: Ctx["t"],
  subject: string,
): Promise<Id<"userProfile">> {
  const id = await t.run(async (ctx) => {
    const profile = await ctx.db
      .query("userProfile")
      .withIndex("by_userId", (q) =>
        q.eq("userId", resolveTestSubject(t, subject)),
      )
      .first();
    return profile?._id;
  });
  if (!id) throw new Error(`no profile for subject ${subject}`);
  return id;
}

async function createExtraUser(
  ctx: Ctx,
  userId: string,
  name: string,
  email: string,
) {
  const id = await ctx.t.run(async (c) =>
    c.db.insert("userProfile", {
      userId,
      name,
      email,
      privileges: [],
      accountStatus: "active",
    }),
  );
  return { id, t: ctx.t.withIdentity({ subject: userId, name }) };
}

async function createOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function inviteMember(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  email: string,
  role: "member" | "staff" | "admin",
  _accepter:
    | Ctx["tHarley"]
    | Ctx["tAera"]
    | Ctx["tMaker"]
    | ReturnType<Ctx["t"]["withIdentity"]>,
) {
  await ctx.t.run(async (c) => {
    const rows = await c.db.query("userProfile").collect();
    const profile = rows.find(
      (row) => row.email.trim().toLowerCase() === email.trim().toLowerCase(),
    );
    if (!profile) throw new Error(`profile missing for ${email}`);
    await c.db.insert("memberships", {
      organizationId,
      userProfileId: profile._id,
      role,
      status: "active",
    });
  });
}

interface SetupResult {
  organizationId: Id<"organizations">;
  dana: { id: Id<"userProfile">; t: ReturnType<Ctx["t"]["withIdentity"]> };
  eve: { id: Id<"userProfile">; t: ReturnType<Ctx["t"]["withIdentity"]> };
  materialId: Id<"catalogMaterials">;
  fabPriceBookId: Id<"priceBooks">;
  flatPriceBookId: Id<"priceBooks">;
  fabEventTypeId: Id<"eventTypes">;
  flatEventTypeId: Id<"eventTypes">;
  resourceId: Id<"catalogResources">;
}

async function setupShop(
  ctx: Ctx,
  name = "Booking Gap Lab",
): Promise<SetupResult> {
  const organizationId = await createOrg(ctx, name);
  await inviteMember(
    ctx,
    organizationId,
    "delivered+harley@resend.dev",
    "member",
    ctx.tHarley,
  );
  const dana = await createExtraUser(
    ctx,
    "dana-staff",
    "Dana Staff",
    "delivered+danastaff@resend.dev",
  );
  await inviteMember(
    ctx,
    organizationId,
    "delivered+danastaff@resend.dev",
    "staff",
    dana.t,
  );
  const eve = await createExtraUser(
    ctx,
    "eve-member",
    "Eve Member",
    "delivered+eve@resend.dev",
  );
  await inviteMember(
    ctx,
    organizationId,
    "delivered+eve@resend.dev",
    "member",
    eve.t,
  );

  const { priceBookId: fabPriceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId, name: "Fab Book", currency: "PHP" },
  );
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId,
    priceBookId: fabPriceBookId,
    itemId: "fab",
    kind: "time",
    setupFeeCents: 15_000,
    timeRateCents: 30_000,
    unitName: "hour",
  });
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId,
    priceBookId: fabPriceBookId,
    itemId: "fab",
    variantName: "UP",
    kind: "time",
    setupFeeCents: 10_000,
    timeRateCents: 20_000,
    unitName: "hour",
  });
  const { priceBookId: flatPriceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId, name: "Flat Book", currency: "PHP" },
  );
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId,
    priceBookId: flatPriceBookId,
    itemId: "ticket",
    kind: "flat",
    amountCents: 12_000,
  });
  await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
    organizationId,
    priceBookId: flatPriceBookId,
    itemId: "ticket",
    variantName: "Student",
    kind: "flat",
    amountCents: 8_000,
  });
  const { materialId } = await ctx.tMaker.mutation(
    api.catalog.materials.createMaterial,
    {
      organizationId,
      name: "PLA Blue",
      category: "Filament",
      unit: "g",
      initialStockMilli: 10_000,
      unitPriceCents: 200,
      costPerUnitCents: 100,
    },
  );
  const { resourceId } = await ctx.tMaker.mutation(
    api.catalog.resources.createResource,
    {
      organizationId,
      name: "Room R",
      category: "room",
      type: "space",
      description: "Resource room",
      quantityTotal: 3,
    },
  );
  const { eventTypeId: fabEventTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: "Fab Service",
      slug: "fab-service",
      description: "Fabrication",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      priceBookId: fabPriceBookId,
    },
  );
  const { eventTypeId: flatEventTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: "Workshop Service",
      slug: "workshop-service",
      description: "Workshop",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      priceBookId: flatPriceBookId,
      fileTypes: ["Images"],
    },
  );
  return {
    organizationId,
    dana,
    eve,
    materialId,
    fabPriceBookId,
    flatPriceBookId,
    fabEventTypeId,
    flatEventTypeId,
    resourceId,
  };
}

async function insertCleanFile(
  t: Ctx["t"],
  uploaderId: Id<"userProfile">,
  name: string,
  options: {
    mimeType?: string;
    organizationId?: Id<"organizations">;
    moderationStatus?: "clean" | "pending" | "flagged";
  } = {},
): Promise<{ fileId: Id<"fileRecords">; storageId: Id<"_storage"> }> {
  return await t.run(async (ctx) => {
    const mimeType = options.mimeType ?? "image/png";
    const storageId = await ctx.storage.store(
      new Blob([name], { type: mimeType }),
    );
    const moderationStatus = options.moderationStatus ?? "clean";
    const fileId = await ctx.db.insert("fileRecords", {
      ...(options.organizationId
        ? { organizationId: options.organizationId }
        : {}),
      storageId,
      originalName: name,
      mimeType,
      status: moderationStatus === "flagged" ? "flagged" : "pending",
      moderationStatus,
      uploadedBy: uploaderId,
    });
    return { fileId, storageId };
  });
}

async function auditActions(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
): Promise<Array<{ action: string; details?: string; targetId: string }>> {
  return t.run(async (ctx) => {
    const rows = await ctx.db
      .query("auditEvents")
      .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
      .collect();
    return rows.map((row) => ({
      action: row.action,
      details: row.details,
      targetId: row.targetId,
    }));
  });
}

describe("Phase 7.2 booking creation + service pricing", () => {
  test("createBookingFromService workshop(flat): variant pricing, occurrence match, materials/files, clientRequestId", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Workshop Booking Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const start = nextMonday9am();
    const end = start + HOUR;

    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId: shop.organizationId,
        eventTypeId: shop.flatEventTypeId,
        startsAt: start,
        endsAt: end,
      },
    );
    const imageFile = await insertCleanFile(ctx.t, harleyId, "design.png", {
      organizationId: shop.organizationId,
    });
    const pdfFile = await insertCleanFile(ctx.t, harleyId, "spec.pdf", {
      mimeType: "application/pdf",
      organizationId: shop.organizationId,
    });
    const pendingFile = await insertCleanFile(ctx.t, harleyId, "pending.png", {
      organizationId: shop.organizationId,
      moderationStatus: "pending",
    });

    const created = await ctx.tHarley.mutation(
      api.bookings.bookings.createBookingFromService,
      {
        organizationId: shop.organizationId,
        eventTypeId: shop.flatEventTypeId,
        name: "Alpha Pottery",
        description: "Make a bowl",
        notes: "bring apron",
        fulfillmentMode: "self-service",
        material: "buy-from-lab",
        materialIds: [shop.materialId],
        pricing: "Student",
        fileIds: [imageFile.fileId],
        occurrenceId,
        booking: { startTime: start, endTime: end, date: start },
        clientRequestId: "workshop-req-1",
      },
    );
    expect(created.totalCents).toBe(8_000);
    expect(created.registrationStatus).toBe("registered");
    const bookingDoc = await ctx.t.run((c) =>
      c.db.get("bookings", created.bookingId),
    );
    expect(bookingDoc).toMatchObject({
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.flatEventTypeId,
      occurrenceId,
      participantProfileId: harleyId,
      title: "Alpha Pottery",
      status: "pending",
      totalCents: 8_000,
      fulfillmentMode: "self-service",
      materialMode: "buy-from-lab",
      pricingVariant: "Student",
      attachmentFileIds: [imageFile.fileId],
    });
    const claimedFile = await ctx.t.run((c) =>
      c.db.get("fileRecords", imageFile.fileId),
    );
    expect(claimedFile).toMatchObject({
      status: "claimed",
      claimedByType: "booking",
      claimedById: String(created.bookingId),
      organizationId: shop.organizationId,
    });

    // Materials selected on the request are preserved as zero-quantity
    // requested rows and line pricing uses the selected variant.
    const details = await ctx.tHarley.query(
      api.bookings.queries.getBookingDetails,
      { organizationId: shop.organizationId, bookingId: created.bookingId },
    );
    expect(details).toMatchObject({
      type: "WORKSHOP",
      kind: "event",
      pricing: "Student",
      fulfillmentMode: "self-service",
      material: "buy-from-lab",
      totalCents: 8_000,
      occurrenceId,
      bookingStartTime: start,
      bookingEndTime: end,
    });
    expect(details.lines).toHaveLength(1);
    expect(details.lines[0]).toMatchObject({
      itemId: "ticket",
      variantName: "Student",
      setupFeeCents: 8_000,
      timeCostCents: 0,
      lineTotalCents: 8_000,
    });
    expect(details.lines[0]?.materials).toHaveLength(1);
    expect(details.lines[0]?.materials[0]).toMatchObject({
      materialId: shop.materialId,
      quantityMilli: 0,
      unitPriceCents: 200,
      name: "PLA Blue",
      unit: "g",
    });
    expect(details.files).toHaveLength(1);
    expect(details.files[0]).toMatchObject({
      fileId: imageFile.fileId,
      originalName: "design.png",
      mimeType: "image/png",
    });
    expect(typeof details.files[0]?.url).toBe("string");

    // Replay with same clientRequestId returns the same booking.
    const replay = await ctx.tHarley.mutation(
      api.bookings.bookings.createBookingFromService,
      {
        organizationId: shop.organizationId,
        eventTypeId: shop.flatEventTypeId,
        name: "Alpha Pottery",
        description: "Make a bowl",
        notes: "bring apron",
        fulfillmentMode: "self-service",
        material: "buy-from-lab",
        materialIds: [shop.materialId],
        pricing: "Student",
        fileIds: [imageFile.fileId],
        occurrenceId,
        booking: { startTime: start, endTime: end },
        clientRequestId: "workshop-req-1",
      },
    );
    expect(replay).toMatchObject({
      bookingId: created.bookingId,
      totalCents: 8_000,
      registrationStatus: "registered",
    });
    // Another participant cannot reuse the same clientRequestId.
    await expect(
      shop.dana.t.mutation(api.bookings.bookings.createBookingFromService, {
        organizationId: shop.organizationId,
        eventTypeId: shop.flatEventTypeId,
        name: "Other",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        booking: { startTime: start, endTime: end },
        clientRequestId: "workshop-req-1",
      }),
    ).rejects.toThrow(/already used by another booking/);

    // Omitting occurrenceId auto-matches a scheduled occurrence by start.
    const autoMatched = await shop.dana.t.mutation(
      api.bookings.bookings.createBookingFromService,
      {
        organizationId: shop.organizationId,
        eventTypeId: shop.flatEventTypeId,
        name: "Dana Pottery",
        description: "x",
        notes: "",
        fulfillmentMode: "full-service",
        material: "provide-own",
        pricing: "",
        booking: { startTime: start, endTime: end },
      },
    );
    expect(autoMatched.registrationStatus).toBe("registered");
    expect(autoMatched.totalCents).toBe(12_000);
    const danaDoc = await ctx.t.run((c) =>
      c.db.get("bookings", autoMatched.bookingId),
    );
    expect(danaDoc?.occurrenceId).toBe(occurrenceId);

    // Occurrence mismatch / missing occurrence / validation errors.
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBookingFromService, {
        organizationId: shop.organizationId,
        eventTypeId: shop.flatEventTypeId,
        name: "Bad time",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        occurrenceId,
        booking: { startTime: start + DAY, endTime: start + DAY + HOUR },
      }),
    ).rejects.toThrow(/does not match the requested start time/);
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBookingFromService, {
        organizationId: shop.organizationId,
        eventTypeId: shop.flatEventTypeId,
        name: "No occurrence",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        booking: {
          startTime: start + 3 * DAY,
          endTime: start + 3 * DAY + HOUR,
        },
      }),
    ).rejects.toThrow(/No scheduled occurrence/);
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBookingFromService, {
        organizationId: shop.organizationId,
        eventTypeId: shop.flatEventTypeId,
        name: "Bad range",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        booking: { startTime: start, endTime: start },
      }),
    ).rejects.toThrow(/End time must be after start time/);
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBookingFromService, {
        organizationId: shop.organizationId,
        eventTypeId: shop.flatEventTypeId,
        name: "Bad file",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        fileIds: [pdfFile.fileId],
        booking: { startTime: start, endTime: end },
      }),
    ).rejects.toThrow(/not allowed for this service/);
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBookingFromService, {
        organizationId: shop.organizationId,
        eventTypeId: shop.flatEventTypeId,
        name: "Pending file",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        fileIds: [pendingFile.fileId],
        booking: { startTime: start, endTime: end },
      }),
    ).rejects.toThrow(/moderation pending/);
    const otherOrg = await createOrg(ctx, "Other Material Org");
    const { materialId: otherMaterial } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId: otherOrg,
        name: "Other PLA",
        category: "Filament",
        unit: "g",
        initialStockMilli: 1000,
      },
    );
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBookingFromService, {
        organizationId: shop.organizationId,
        eventTypeId: shop.flatEventTypeId,
        name: "Other material",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "buy-from-lab",
        materialIds: [otherMaterial],
        pricing: "",
        booking: { startTime: start, endTime: end },
      }),
    ).rejects.toThrow(/not found in this organization/);

    // Private event types are hidden from members; unavailable types reject.
    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatEventTypeId,
      visibility: "private",
    });
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBookingFromService, {
        organizationId: shop.organizationId,
        eventTypeId: shop.flatEventTypeId,
        name: "Private",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        booking: { startTime: start, endTime: end },
      }),
    ).rejects.toThrow(/private/);
    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatEventTypeId,
      visibility: "public",
      availability: "unavailable",
    });
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBookingFromService, {
        organizationId: shop.organizationId,
        eventTypeId: shop.flatEventTypeId,
        name: "Unavailable",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        booking: { startTime: start, endTime: end },
      }),
    ).rejects.toThrow(/currently unavailable/);

    const { eventTypeId: noBookType } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId: shop.organizationId,
        name: "No Book",
        slug: "no-book",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
      },
    );
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBookingFromService, {
        organizationId: shop.organizationId,
        eventTypeId: noBookType,
        name: "No price book",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        booking: { startTime: start, endTime: end },
      }),
    ).rejects.toThrow(/no price book configured/);
    await flushScheduledFunctions(ctx.t);
  });

  test("createBookingFromService fabrication(time): self-service setup 0, variants, availableDays, overlap, cancelled reopening", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Fabrication Booking Lab");
    const start = nextMonday9am();

    // Mark Monday only as bookable.
    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId: shop.organizationId,
      eventTypeId: shop.fabEventTypeId,
      availableDays: [1],
    });
    const selfService = await ctx.tHarley.mutation(
      api.bookings.bookings.createBookingFromService,
      {
        organizationId: shop.organizationId,
        eventTypeId: shop.fabEventTypeId,
        name: "Bracket",
        description: "PLA bracket",
        notes: "",
        fulfillmentMode: "self-service",
        material: "buy-from-lab",
        materialIds: [shop.materialId],
        pricing: "",
        booking: {
          startTime: start,
          endTime: start + 1.5 * HOUR,
        },
      },
    );
    expect(selfService.totalCents).toBe(45_000);
    const selfDoc = await ctx.t.run((c) =>
      c.db.get("bookings", selfService.bookingId),
    );
    expect(selfDoc).toMatchObject({
      kind: "service_job",
      fulfillmentMode: "self-service",
      materialMode: "buy-from-lab",
      totalCents: 45_000,
      status: "pending",
    });
    expect(selfDoc?.pricingVariant).toBeUndefined();
    const selfDetails = await ctx.tHarley.query(
      api.bookings.queries.getBookingDetails,
      {
        organizationId: shop.organizationId,
        bookingId: selfService.bookingId,
      },
    );
    expect(selfDetails.lines[0]).toMatchObject({
      itemId: "fab",
      setupFeeCents: 0,
      timeCostCents: 45_000,
      rateCents: 30_000,
      unitName: "hour",
      durationMinutes: 90,
      lineTotalCents: 45_000,
    });
    expect(selfDetails.lines[0]?.materials).toHaveLength(1);

    const fullService = await ctx.tHarley.mutation(
      api.bookings.bookings.createBookingFromService,
      {
        organizationId: shop.organizationId,
        eventTypeId: shop.fabEventTypeId,
        name: "Bracket UP",
        description: "x",
        notes: "",
        fulfillmentMode: "full-service",
        material: "provide-own",
        pricing: "UP",
        booking: {
          startTime: start + 4 * HOUR,
          endTime: start + 5.5 * HOUR,
        },
      },
    );
    // UP setup 10000 + 1.5h * 20000 = 40000.
    expect(fullService.totalCents).toBe(40_000);
    const fullDetails = await ctx.tHarley.query(
      api.bookings.queries.getBookingDetails,
      {
        organizationId: shop.organizationId,
        bookingId: fullService.bookingId,
      },
    );
    expect(fullDetails.lines[0]).toMatchObject({
      variantName: "UP",
      setupFeeCents: 10_000,
      timeCostCents: 30_000,
      rateCents: 20_000,
      lineTotalCents: 40_000,
    });
    expect(fullDetails.pricing).toBe("UP");

    // availableDays validation (Tuesday disallowed).
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBookingFromService, {
        organizationId: shop.organizationId,
        eventTypeId: shop.fabEventTypeId,
        name: "Tuesday",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        booking: {
          startTime: start + DAY,
          endTime: start + DAY + HOUR,
        },
      }),
    ).rejects.toThrow(/unavailable day/);

    // Overlap rejection; touching intervals are allowed.
    await expect(
      shop.dana.t.mutation(api.bookings.bookings.createBookingFromService, {
        organizationId: shop.organizationId,
        eventTypeId: shop.fabEventTypeId,
        name: "Overlap",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        booking: {
          startTime: start + HOUR,
          endTime: start + 1.5 * HOUR,
        },
      }),
    ).rejects.toThrow(/already booked/);
    const adjacent = await shop.dana.t.mutation(
      api.bookings.bookings.createBookingFromService,
      {
        organizationId: shop.organizationId,
        eventTypeId: shop.fabEventTypeId,
        name: "Adjacent",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        booking: {
          startTime: start + 1.5 * HOUR,
          endTime: start + 2.5 * HOUR,
        },
      },
    );
    expect(adjacent.totalCents).toBe(30_000);

    // Cancelled booking no longer blocks the slot.
    await ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: selfService.bookingId,
      to: "cancelled",
    });
    const reopened = await ctx.tHarley.mutation(
      api.bookings.bookings.createBookingFromService,
      {
        organizationId: shop.organizationId,
        eventTypeId: shop.fabEventTypeId,
        name: "Reopened",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        booking: { startTime: start, endTime: start + HOUR },
      },
    );
    expect(reopened.totalCents).toBe(30_000);

    // occurrenceId is rejected for time-based services.
    const nextWeekStart = start + 7 * DAY;
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId: shop.organizationId,
        eventTypeId: shop.fabEventTypeId,
        startsAt: nextWeekStart,
        endsAt: nextWeekStart + HOUR,
      },
    );
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBookingFromService, {
        organizationId: shop.organizationId,
        eventTypeId: shop.fabEventTypeId,
        name: "Occurrence invalid",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        occurrenceId,
        booking: {
          startTime: nextWeekStart,
          endTime: nextWeekStart + HOUR,
        },
      }),
    ).rejects.toThrow(/only valid for event bookings/);
    await flushScheduledFunctions(ctx.t);
  });
});

describe("Phase 7.2 booking status/details/lines gaps", () => {
  test("updateBookingStatus assignment/legacy aliases/makerAssigned guard allows other staff + createBooking validation", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Status Gap Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const start = nextMonday9am();

    const first = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "First job",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start,
            endsAt: start + HOUR,
            materials: [{ materialId: shop.materialId, quantityMilli: 2000 }],
          },
        ],
      },
    );
    expect(first.totalCents).toBe(45_400);

    // Member cannot call staff-only updateBookingStatus.
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.updateBookingStatus, {
        organizationId: shop.organizationId,
        bookingId: first.bookingId,
        status: "Approved",
      }),
    ).rejects.toThrow(/Forbidden/);

    // Unassigned approval is blocked by makerAssigned guard.
    await expect(
      ctx.tMaker.mutation(api.bookings.bookings.updateBookingStatus, {
        organizationId: shop.organizationId,
        bookingId: first.bookingId,
        status: "Approved",
      }),
    ).rejects.toThrow(/makerAssigned/);

    // Assignment validation.
    await expect(
      ctx.tMaker.mutation(api.bookings.bookings.updateBookingStatus, {
        organizationId: shop.organizationId,
        bookingId: first.bookingId,
        makerId: harleyId,
      }),
    ).rejects.toThrow(/Cannot assign a booking to its participant/);
    await expect(
      ctx.tMaker.mutation(api.bookings.bookings.updateBookingStatus, {
        organizationId: shop.organizationId,
        bookingId: first.bookingId,
        makerId: shop.eve.id,
      }),
    ).rejects.toThrow(/active staff-tier member/);

    const assigned = await ctx.tMaker.mutation(
      api.bookings.bookings.updateBookingStatus,
      {
        organizationId: shop.organizationId,
        bookingId: first.bookingId,
        makerId: shop.dana.id,
      },
    );
    expect(assigned).toEqual({
      from: "pending",
      to: "pending",
      changed: true,
      registrationStatus: null,
    });
    const assignedDoc = await ctx.t.run((c) =>
      c.db.get("bookings", first.bookingId),
    );
    expect(assignedDoc?.assignedStaffProfileId).toBe(shop.dana.id);

    // Another staff actor (owner tMaker, not the assignee) can now approve
    // via the legacy status alias while assignment satisfies the guard.
    const approved = await ctx.tMaker.mutation(
      api.bookings.bookings.updateBookingStatus,
      {
        organizationId: shop.organizationId,
        bookingId: first.bookingId,
        status: "Approved",
      },
    );
    expect(approved).toMatchObject({
      from: "pending",
      to: "approved",
      changed: true,
    });
    const approvedDoc = await ctx.t.run((c) =>
      c.db.get("bookings", first.bookingId),
    );
    expect(approvedDoc?.status).toBe("approved");
    expect(approvedDoc?.archivalDeadline).toBeUndefined();

    // Legacy "Pending" alias moves back; unassign clears maker with audit.
    const back = await ctx.tMaker.mutation(
      api.bookings.bookings.updateBookingStatus,
      {
        organizationId: shop.organizationId,
        bookingId: first.bookingId,
        status: "Pending",
      },
    );
    expect(back).toMatchObject({ from: "approved", to: "pending" });
    const unassigned = await ctx.tMaker.mutation(
      api.bookings.bookings.updateBookingStatus,
      {
        organizationId: shop.organizationId,
        bookingId: first.bookingId,
        makerId: null,
      },
    );
    expect(unassigned.changed).toBe(true);
    const unassignedDoc = await ctx.t.run((c) =>
      c.db.get("bookings", first.bookingId),
    );
    expect(unassignedDoc?.assignedStaffProfileId).toBeUndefined();

    const audits = await auditActions(ctx.t, shop.organizationId);
    expect(
      audits.some(
        (a) => a.action === "booking.assigned" && a.details === "unassigned",
      ),
    ).toBe(true);
    expect(audits.some((a) => a.action === "booking.statusChanged")).toBe(true);

    // createBooking validation: window, item/variant, pricebook, participant.
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Bad window",
        description: "x",
        lines: [{ itemId: "fab", startsAt: start, endsAt: start }],
      }),
    ).rejects.toThrow(/end must be after start/);
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Bad item",
        description: "x",
        lines: [{ itemId: "nope", startsAt: start, endsAt: start + HOUR }],
      }),
    ).rejects.toThrow(/Unknown price item/);
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Bad variant",
        description: "x",
        lines: [
          {
            itemId: "fab",
            variant: "NOPE",
            startsAt: start,
            endsAt: start + HOUR,
          },
        ],
      }),
    ).rejects.toThrow(/Unknown price variant/);

    const { eventTypeId: noBookType } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId: shop.organizationId,
        name: "No Book Type",
        slug: "no-book-type",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
      },
    );
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: noBookType,
        title: "No book",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      }),
    ).rejects.toThrow(/require an event type with an active price book/);

    // Member can't create bookings for another participant; staff can.
    await expect(
      shop.eve.t.mutation(api.bookings.bookings.createBooking, {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        participantProfileId: harleyId,
        title: "For another",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start + 2 * HOUR,
            endsAt: start + 3 * HOUR,
          },
        ],
      }),
    ).rejects.toThrow(/only staff can book for another participant/);
    const forHarley = await ctx.tMaker.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        participantProfileId: harleyId,
        title: "Staff booked",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start + 2 * HOUR,
            endsAt: start + 3 * HOUR,
          },
        ],
      },
    );
    expect(forHarley.totalCents).toBe(45_000);
    await flushScheduledFunctions(ctx.t);
  });

  test("getBookingDetails authz/privacy/aliases/files/conversation + listAssignedBookingIds + booking.updated outbox", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Details Gap Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const start = nextMonday9am();

    const created = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Bike Bracket",
        description: "Original description",
        notes: "initial",
        lines: [
          {
            itemId: "fab",
            startsAt: start,
            endsAt: start + HOUR,
            resourceId: shop.resourceId,
            materials: [{ materialId: shop.materialId, quantityMilli: 2000 }],
          },
        ],
      },
    );
    const f1 = await insertCleanFile(ctx.t, harleyId, "design.png", {
      organizationId: shop.organizationId,
    });
    const f2 = await insertCleanFile(ctx.t, harleyId, "flagged.png", {
      organizationId: shop.organizationId,
    });
    await ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
      organizationId: shop.organizationId,
      bookingId: created.bookingId,
      title: "Bike Bracket Updated",
      notes: "fragile",
      materialMode: "buy-from-lab",
      fulfillmentMode: "full-service",
      attachmentFileIds: [f1.fileId, f2.fileId],
    });
    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId: f2.fileId,
      status: "flagged",
      categories: "violence",
    });
    await ctx.tMaker.mutation(api.bookings.bookings.updateBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: created.bookingId,
      makerId: shop.dana.id,
    });

    // Outbox consumer posts a system message on booking.updated.
    const processed = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(processed.failed).toBe(0);

    const participantView = await ctx.tHarley.query(
      api.bookings.queries.getBookingDetails,
      { organizationId: shop.organizationId, bookingId: created.bookingId },
    );
    expect(participantView).toMatchObject({
      _id: created.bookingId,
      bookingId: created.bookingId,
      title: "Bike Bracket Updated",
      name: "Bike Bracket Updated",
      description: "Original description",
      notes: "fragile",
      type: "FABRICATION",
      kind: "service_job",
      status: "pending",
      fulfillmentMode: "full-service",
      material: "buy-from-lab",
      pricing: "Default",
      totalCents: 45_400,
      totalPaidCents: 0,
      occurrenceId: null,
      participantProfileId: harleyId,
      assignedStaffProfileId: shop.dana.id,
      archivalDeadline: null,
      bookingStartTime: start,
      bookingEndTime: start + HOUR,
      totalInvoice: {
        subtotalCents: 45_400,
        taxCents: 0,
        totalCents: 45_400,
        subtotal: 45_400,
        tax: 0,
        total: 45_400,
      },
      pricingSnapshot: {
        setupFeeCents: 15_000,
        timeCostCents: 30_000,
        materialCostCents: 400,
        totalCents: 45_400,
        durationMinutes: 60,
        rateCents: 30_000,
        unitName: "hour",
        setupFee: 15_000,
        timeCost: 30_000,
        materialCost: 400,
        total: 45_400,
        duration: 1,
        rate: 30_000,
      },
      client: {
        _id: harleyId,
        name: "Harley",
        email: "delivered+harley@resend.dev",
      },
      assignedMaker: {
        _id: shop.dana.id,
        name: "Dana Staff",
      },
    });
    expect(participantView.requestedDate).toBeTypeOf("number");
    expect(participantView.eventType).toMatchObject({
      _id: shop.fabEventTypeId,
      name: "Fab Service",
      slug: "fab-service",
      priceBookId: shop.fabPriceBookId,
      visibility: "public",
      availability: "available",
      priceBook: {
        _id: shop.fabPriceBookId,
        name: "Fab Book",
        currency: "PHP",
        version: 1,
        status: "active",
      },
    });
    expect(participantView.eventType?.priceBook?.items).toHaveLength(2);
    expect(participantView.service).toMatchObject({
      _id: shop.fabEventTypeId,
      name: "Fab Service",
      status: "Available",
      serviceCategory: {
        type: "FABRICATION",
        setupFeeCents: 15_000,
        timeRateCents: 30_000,
        unitName: "hour",
      },
    });
    expect(participantView.service?.serviceCategory).toMatchObject({
      setupFee: 15_000,
      timeRate: 30_000,
      variants: [
        {
          name: "UP",
          setupFeeCents: 10_000,
          timeRateCents: 20_000,
          setupFee: 10_000,
          timeRate: 20_000,
        },
      ],
    });
    expect(participantView.lines).toHaveLength(1);
    expect(participantView.lines[0]).toMatchObject({
      itemId: "fab",
      quantity: 1,
      setupFeeCents: 15_000,
      timeCostCents: 30_000,
      materialCostCents: 400,
      lineTotalCents: 45_400,
      resourceId: shop.resourceId,
      resourceDetails: {
        _id: shop.resourceId,
        name: "Room R",
        category: "room",
        type: "space",
        status: "available",
        description: "Resource room",
      },
    });
    expect(participantView.lines[0]?.materials[0]).toMatchObject({
      materialId: shop.materialId,
      quantityMilli: 2000,
      unitPriceCents: 200,
      lineCostCents: 400,
      name: "PLA Blue",
      unit: "g",
      imageUrl: null,
    });
    expect(participantView.lines[0]?.materials[0]).not.toHaveProperty(
      "costPerUnitCents",
    );
    expect(participantView.resourceUsages).toHaveLength(1);
    expect(participantView.resourceUsages[0]).toMatchObject({
      _id: participantView.lines[0]?._id,
      lineId: participantView.lines[0]?._id,
      bookingId: created.bookingId,
      projectId: created.bookingId,
      service: shop.fabEventTypeId,
      itemId: "fab",
      resource: shop.resourceId,
      snapshot: {
        name: "Fab Service",
        costAtTime: 45_400,
        unit: "hour",
      },
      pricingSnapshot: {
        duration: 1,
        rate: 30_000,
        timeCost: 30_000,
        materialCost: 400,
        setupFeePortion: 15_000,
        subtotal: 45_400,
        unitName: "hour",
        pricingVariant: "Default",
        durationMinutes: 60,
        totalCents: 45_400,
      },
    });
    const usageMaterial = participantView.resourceUsages[0]?.materialsUsed[0];
    expect(usageMaterial).toMatchObject({
      materialId: shop.materialId,
      quantityMilli: 2000,
      amountUsed: 2,
      name: "PLA Blue",
      unit: "g",
      lineCostCents: 400,
      snapshot: {
        name: "PLA Blue",
        unit: "g",
        pricePerUnitCents: 200,
      },
    });
    expect(usageMaterial?.snapshot).not.toHaveProperty("costPerUnitCents");
    expect(participantView.files).toHaveLength(1);
    expect(participantView.files[0]).toMatchObject({
      fileId: f1.fileId,
      originalName: "design.png",
    });
    expect(participantView.resolvedFiles).toEqual(participantView.files);
    expect(participantView.receipt).toBeNull();
    expect(participantView.payments).toEqual([]);
    expect(participantView.conversationId).toBeTruthy();
    expect(participantView.threadId).toBeTruthy();
    expect(participantView.roomId).toBe(participantView.conversationId);

    // Staff sees internal cost fields and client email.
    const staffView = await ctx.tMaker.query(
      api.bookings.queries.getBookingDetails,
      { organizationId: shop.organizationId, bookingId: created.bookingId },
    );
    expect(staffView.client.email).toBe("delivered+harley@resend.dev");
    expect(staffView.lines[0]?.materials[0]).toHaveProperty(
      "costPerUnitCents",
      100,
    );
    expect(
      staffView.resourceUsages[0]?.materialsUsed[0]?.snapshot,
    ).toHaveProperty("costPerUnitCents", 100);

    // Assigned staff and other staff can read; another member cannot.
    const danaView = await shop.dana.t.query(
      api.bookings.queries.getBookingDetails,
      { organizationId: shop.organizationId, bookingId: created.bookingId },
    );
    expect(danaView.bookingId).toBe(created.bookingId);
    await expect(
      shop.eve.t.query(api.bookings.queries.getBookingDetails, {
        organizationId: shop.organizationId,
        bookingId: created.bookingId,
      }),
    ).rejects.toThrow(/not-owner-or-assignee/);
    await expect(
      shop.eve.t.query(api.bookings.queries.getBookingConversation, {
        organizationId: shop.organizationId,
        bookingId: created.bookingId,
      }),
    ).rejects.toThrow(/not-owner-or-assignee/);

    // listAssignedBookingIds + getBookingConversation.
    expect(
      await shop.dana.t.query(api.bookings.queries.listAssignedBookingIds, {
        organizationId: shop.organizationId,
      }),
    ).toEqual([created.bookingId]);
    expect(
      await ctx.tMaker.query(api.bookings.queries.listAssignedBookingIds, {
        organizationId: shop.organizationId,
      }),
    ).toEqual([]);
    const convo = await ctx.tHarley.query(
      api.bookings.queries.getBookingConversation,
      { organizationId: shop.organizationId, bookingId: created.bookingId },
    );
    expect(convo).toEqual({
      conversationId: participantView.conversationId,
      threadId: participantView.threadId,
    });

    const messages = await ctx.t.run(async (c) =>
      c.db.query("commsMessages").collect(),
    );
    expect(
      messages.some(
        (m) =>
          m.senderKind === "system" && m.content === "Booking details updated.",
      ),
    ).toBe(true);
    expect(
      messages.some(
        (m) =>
          m.senderKind === "system" &&
          m.content.includes("Booking created: Bike Bracket Updated."),
      ),
    ).toBe(true);

    // Another org cannot read this booking.
    const otherOrg = await createOrg(ctx, "Details Other Org");
    await expect(
      ctx.tMaker.query(api.bookings.queries.getBookingDetails, {
        organizationId: otherOrg,
        bookingId: created.bookingId,
      }),
    ).rejects.toThrow(/Booking not found in this organization/);
    await flushScheduledFunctions(ctx.t);
  });

  test("booking lines: staff authz, add/update/pricing/delete, stock deltas, insufficient/consumed guards, totals", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Lines Gap Lab");
    const start = nextMonday9am();

    const created = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Line job",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start,
            endsAt: start + HOUR,
            materials: [{ materialId: shop.materialId, quantityMilli: 2000 }],
          },
        ],
      },
    );
    await ctx.tMaker.mutation(api.bookings.bookings.updateBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: created.bookingId,
      makerId: shop.dana.id,
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: created.bookingId,
      to: "approved",
    });
    const stockAfterApprove = await ctx.tMaker.query(
      api.catalog.materials.getMaterial,
      { organizationId: shop.organizationId, materialId: shop.materialId },
    );
    expect(stockAfterApprove).toMatchObject({ currentStockMilli: 8000 });
    const initialLines = await ctx.t.run(async (c) =>
      c.db
        .query("bookingLines")
        .withIndex("by_booking", (q) => q.eq("bookingId", created.bookingId))
        .collect(),
    );
    const line1 = initialLines[0];
    if (!line1) throw new Error("initial line missing");

    // Members lack catalog.manage.
    await expect(
      ctx.tHarley.mutation(api.bookings.lines.addBookingLine, {
        organizationId: shop.organizationId,
        bookingId: created.bookingId,
        startsAt: start + 2 * HOUR,
        endsAt: start + 3 * HOUR,
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tHarley.mutation(api.bookings.lines.updateBookingLinePricing, {
        organizationId: shop.organizationId,
        bookingId: created.bookingId,
        lineId: line1._id,
        setupFeeCents: 0,
        rateCents: 0,
        unitName: "hour",
      }),
    ).rejects.toThrow(/insufficient-role/);

    // Add a 90-minute line with resource.
    const added = await ctx.tMaker.mutation(api.bookings.lines.addBookingLine, {
      organizationId: shop.organizationId,
      bookingId: created.bookingId,
      startsAt: start + 2 * HOUR,
      endsAt: start + 3.5 * HOUR,
      resourceId: shop.resourceId,
    });
    expect(added).toMatchObject({
      itemId: "fab",
      setupFeeCents: 15_000,
      timeCostCents: 45_000,
      lineTotalCents: 60_000,
      durationMinutes: 90,
      resourceId: shop.resourceId,
    });
    let bookingDoc = await ctx.t.run((c) =>
      c.db.get("bookings", created.bookingId),
    );
    expect(bookingDoc?.totalCents).toBe(105_400);

    const pastStart = Date.now() - 2 * HOUR;
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.addBookingLine, {
        organizationId: shop.organizationId,
        bookingId: created.bookingId,
        startsAt: pastStart,
        endsAt: pastStart + HOUR,
      }),
    ).rejects.toThrow(/past/);
    const pastLine = await ctx.tMaker.mutation(
      api.bookings.lines.addBookingLine,
      {
        organizationId: shop.organizationId,
        bookingId: created.bookingId,
        startsAt: pastStart,
        endsAt: pastStart + HOUR,
        allowPastBooking: true,
      },
    );
    await ctx.tMaker.mutation(api.bookings.lines.deleteBookingLine, {
      organizationId: shop.organizationId,
      bookingId: created.bookingId,
      lineId: pastLine.lineId,
    });
    bookingDoc = await ctx.t.run((c) =>
      c.db.get("bookings", created.bookingId),
    );
    expect(bookingDoc?.totalCents).toBe(105_400);

    // Update window -> reprices time and total; resource cleared.
    const updated = await ctx.tMaker.mutation(
      api.bookings.lines.updateBookingLine,
      {
        organizationId: shop.organizationId,
        bookingId: created.bookingId,
        lineId: added.lineId,
        startsAt: start + 4 * HOUR,
        endsAt: start + 6 * HOUR,
        resourceId: null,
      },
    );
    expect(updated).toMatchObject({
      startsAt: start + 4 * HOUR,
      endsAt: start + 6 * HOUR,
      timeCostCents: 60_000,
      lineTotalCents: 75_000,
    });
    expect(updated.resourceId).toBeUndefined();
    bookingDoc = await ctx.t.run((c) =>
      c.db.get("bookings", created.bookingId),
    );
    expect(bookingDoc?.totalCents).toBe(45_400 + 75_000);

    // Pricing update with material delta: 2000 -> 3000 consumes 1000.
    const repriced = await ctx.tMaker.mutation(
      api.bookings.lines.updateBookingLinePricing,
      {
        organizationId: shop.organizationId,
        bookingId: created.bookingId,
        lineId: line1._id,
        setupFeeCents: 20_000,
        rateCents: 30_000,
        unitName: "hour",
        materialsUsed: [{ materialId: shop.materialId, quantityMilli: 3000 }],
      },
    );
    expect(repriced).toMatchObject({
      setupFeeCents: 20_000,
      timeCostCents: 30_000,
      materialCostCents: 600,
      lineTotalCents: 50_600,
      totalCents: 50_600 + 75_000,
    });
    expect(repriced.materials).toHaveLength(1);
    expect(repriced.materials[0]).toMatchObject({
      materialId: shop.materialId,
      quantityMilli: 3000,
      lineCostCents: 600,
      costPerUnitCents: 100,
    });
    expect(
      await ctx.tMaker.query(api.catalog.materials.getMaterial, {
        organizationId: shop.organizationId,
        materialId: shop.materialId,
      }),
    ).toMatchObject({ currentStockMilli: 7000 });

    // Reducing quantity restores stock.
    await ctx.tMaker.mutation(api.bookings.lines.updateBookingLinePricing, {
      organizationId: shop.organizationId,
      bookingId: created.bookingId,
      lineId: line1._id,
      setupFeeCents: 20_000,
      rateCents: 30_000,
      unitName: "hour",
      materialsUsed: [{ materialId: shop.materialId, quantityMilli: 1000 }],
    });
    expect(
      await ctx.tMaker.query(api.catalog.materials.getMaterial, {
        organizationId: shop.organizationId,
        materialId: shop.materialId,
      }),
    ).toMatchObject({ currentStockMilli: 9000 });

    // Insufficient stock rolls back the pricing/materials update.
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.updateBookingLinePricing, {
        organizationId: shop.organizationId,
        bookingId: created.bookingId,
        lineId: line1._id,
        setupFeeCents: 20_000,
        rateCents: 30_000,
        unitName: "hour",
        materialsUsed: [{ materialId: shop.materialId, quantityMilli: 20_000 }],
      }),
    ).rejects.toThrow(/Insufficient stock/);
    const afterFail = await ctx.t.run(async (c) => ({
      materials: await c.db
        .query("bookingMaterials")
        .withIndex("by_line", (q) => q.eq("bookingLineId", line1._id))
        .collect(),
      booking: await c.db.get("bookings", created.bookingId),
    }));
    expect(afterFail.materials[0]?.quantityMilli).toBe(1000);
    expect(afterFail.booking?.totalCents).toBe(50_200 + 75_000);
    expect(
      await ctx.tMaker.query(api.catalog.materials.getMaterial, {
        organizationId: shop.organizationId,
        materialId: shop.materialId,
      }),
    ).toMatchObject({ currentStockMilli: 9000 });

    await expect(
      ctx.tMaker.mutation(api.bookings.lines.updateBookingLinePricing, {
        organizationId: shop.organizationId,
        bookingId: created.bookingId,
        lineId: line1._id,
        setupFeeCents: 0,
        rateCents: 0,
        unitName: "hour",
        materialsUsed: [
          { materialId: shop.materialId, quantityMilli: 100 },
          { materialId: shop.materialId, quantityMilli: 200 },
        ],
      }),
    ).rejects.toThrow(/Duplicate material/);
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.updateBookingLinePricing, {
        organizationId: shop.organizationId,
        bookingId: created.bookingId,
        lineId: line1._id,
        setupFeeCents: -1,
        rateCents: 0,
        unitName: "hour",
      }),
    ).rejects.toThrow(/non-negative/);

    // Deleting the second line recomputes totals; deleting line1 restores
    // its allocated material stock.
    const deleted2 = await ctx.tMaker.mutation(
      api.bookings.lines.deleteBookingLine,
      {
        organizationId: shop.organizationId,
        bookingId: created.bookingId,
        lineId: added.lineId,
      },
    );
    expect(deleted2).toEqual({ deleted: true, totalCents: 50_200 });
    await ctx.tMaker.mutation(api.bookings.lines.deleteBookingLine, {
      organizationId: shop.organizationId,
      bookingId: created.bookingId,
      lineId: line1._id,
    });
    expect(
      await ctx.tMaker.query(api.catalog.materials.getMaterial, {
        organizationId: shop.organizationId,
        materialId: shop.materialId,
      }),
    ).toMatchObject({ currentStockMilli: 10_000 });
    bookingDoc = await ctx.t.run((c) =>
      c.db.get("bookings", created.bookingId),
    );
    expect(bookingDoc?.totalCents).toBe(0);

    // Consumed stock blocks material changes but not pure pricing edits.
    const second = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Consumed job",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start + 8 * HOUR,
            endsAt: start + 9 * HOUR,
            materials: [{ materialId: shop.materialId, quantityMilli: 2000 }],
          },
        ],
      },
    );
    await ctx.tMaker.mutation(api.bookings.bookings.updateBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: second.bookingId,
      makerId: shop.dana.id,
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: second.bookingId,
      to: "approved",
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: second.bookingId,
      to: "completed",
    });
    const secondLines = await ctx.t.run(async (c) =>
      c.db
        .query("bookingLines")
        .withIndex("by_booking", (q) => q.eq("bookingId", second.bookingId))
        .collect(),
    );
    const secondLine = secondLines[0];
    if (!secondLine) throw new Error("second line missing");
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.updateBookingLinePricing, {
        organizationId: shop.organizationId,
        bookingId: second.bookingId,
        lineId: secondLine._id,
        setupFeeCents: 15_000,
        rateCents: 30_000,
        unitName: "hour",
        materialsUsed: [{ materialId: shop.materialId, quantityMilli: 3000 }],
      }),
    ).rejects.toThrow(/stock has been consumed/);
    // Any pricing field change is rejected once stock has been consumed.
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.updateBookingLinePricing, {
        organizationId: shop.organizationId,
        bookingId: second.bookingId,
        lineId: secondLine._id,
        setupFeeCents: 16_000,
        rateCents: 30_000,
        unitName: "hour",
      }),
    ).rejects.toThrow(/stock has been consumed/);
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.addBookingLine, {
        organizationId: shop.organizationId,
        bookingId: second.bookingId,
        startsAt: start + 10 * HOUR,
        endsAt: start + 11 * HOUR,
      }),
    ).rejects.toThrow(/stock has been consumed/);
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.updateBookingLine, {
        organizationId: shop.organizationId,
        bookingId: second.bookingId,
        lineId: secondLine._id,
        startsAt: start + 9 * HOUR,
        endsAt: start + 10 * HOUR,
      }),
    ).rejects.toThrow(/stock has been consumed/);
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.deleteBookingLine, {
        organizationId: shop.organizationId,
        bookingId: second.bookingId,
        lineId: secondLine._id,
      }),
    ).rejects.toThrow(/stock has been consumed/);
    const audits = await auditActions(ctx.t, shop.organizationId);
    expect(audits.some((a) => a.action === "bookingLine.added")).toBe(true);
    expect(audits.some((a) => a.action === "bookingLine.updated")).toBe(true);
    expect(audits.some((a) => a.action === "bookingLine.pricingUpdated")).toBe(
      true,
    );
    expect(audits.some((a) => a.action === "bookingLine.deleted")).toBe(true);
    await flushScheduledFunctions(ctx.t);
  });
});

describe("Phase 7.2 bookings review regression fixes", () => {
  test("createBooking clientRequestId scoping, availability, resource capacity, quantity pricing", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Create Guards Lab");
    const start = nextMonday9am();
    const harleyId = await profileIdBySubject(ctx.t, "1");

    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId: shop.organizationId,
        eventTypeId: shop.flatEventTypeId,
        startsAt: start,
        endsAt: start + HOUR,
      },
    );
    const first = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: shop.flatEventTypeId,
        occurrenceId,
        title: "Idem booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
        clientRequestId: "cb-idem-1",
      },
    );
    expect(first.registrationStatus).toBe("registered");
    const replay = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: shop.flatEventTypeId,
        occurrenceId,
        title: "Idem booking",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
        clientRequestId: "cb-idem-1",
      },
    );
    expect(replay).toMatchObject({
      bookingId: first.bookingId,
      totalCents: first.totalCents,
      registrationStatus: "registered",
      deduplicated: true,
    });
    let crossMessage = "";
    try {
      await shop.eve.t.mutation(api.bookings.bookings.createBooking, {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: shop.flatEventTypeId,
        occurrenceId,
        title: "Collision",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
        clientRequestId: "cb-idem-1",
      });
    } catch (e) {
      crossMessage = e instanceof Error ? e.message : String(e);
    }
    expect(crossMessage).toMatch(/already used by another booking/);
    expect(crossMessage).not.toContain(String(first.bookingId));

    // Unavailable event types cannot be booked.
    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatEventTypeId,
      availability: "unavailable",
    });
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: shop.flatEventTypeId,
        title: "Unavailable",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start + 2 * HOUR,
            endsAt: start + 3 * HOUR,
          },
        ],
      }),
    ).rejects.toThrow(/currently unavailable/);
    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatEventTypeId,
      availability: "available",
    });

    // Resource capacity ignores cancelled booking lines and aggregates
    // overlapping lines within the same request.
    const { resourceId: singleResource } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId: shop.organizationId,
        name: "Single Booth",
        category: "room",
        type: "space",
        description: "capacity 1",
        quantityTotal: 1,
      },
    );
    const firstUse = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "First resource use",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start + 2 * HOUR,
            endsAt: start + 3 * HOUR,
            resourceId: singleResource,
          },
        ],
      },
    );
    await ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: firstUse.bookingId,
      to: "cancelled",
    });
    const reused = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Reuse after cancel",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start + 2 * HOUR,
            endsAt: start + 3 * HOUR,
            resourceId: singleResource,
          },
        ],
      },
    );
    expect(reused.bookingId).toBeTruthy();
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Two overlapping lines",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start + 4 * HOUR,
            endsAt: start + 5 * HOUR,
            resourceId: singleResource,
          },
          {
            itemId: "fab",
            startsAt: start + 4.5 * HOUR,
            endsAt: start + 5.5 * HOUR,
            resourceId: singleResource,
          },
        ],
      }),
    ).rejects.toThrow(/over capacity/);

    // Quantity > 1 stores quantity-scaled components summing to lineTotal.
    const qtyBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Quantity job",
        description: "x",
        lines: [
          {
            itemId: "fab",
            quantity: 2,
            startsAt: start + 6 * HOUR,
            endsAt: start + 7 * HOUR,
            materials: [{ materialId: shop.materialId, quantityMilli: 2000 }],
          },
        ],
      },
    );
    expect(qtyBooking.totalCents).toBe(90_400);
    const qtyLines = await ctx.t.run(async (c) =>
      c.db
        .query("bookingLines")
        .withIndex("by_booking", (q) => q.eq("bookingId", qtyBooking.bookingId))
        .collect(),
    );
    expect(qtyLines[0]).toMatchObject({
      quantity: 2,
      setupFeeCents: 30_000,
      timeCostCents: 60_000,
      materialCostCents: 400,
      lineTotalCents: 90_400,
      rateCents: 30_000,
      unitName: "hour",
    });
    expect(
      (qtyLines[0]?.setupFeeCents ?? 0) +
        (qtyLines[0]?.timeCostCents ?? 0) +
        (qtyLines[0]?.materialCostCents ?? 0),
    ).toBe(qtyLines[0]?.lineTotalCents);
    expect(harleyId).toBeTypeOf("string");
    await flushScheduledFunctions(ctx.t);
  });

  test("getBookingDetails material images use gateway eligibility and listBookings cap/order", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Material Image Lab");
    const start = nextMonday9am();
    const harleyId = await profileIdBySubject(ctx.t, "1");

    const cleanFile = await insertCleanFile(
      ctx.t,
      ctx.makerId,
      "clean-mat.png",
      {
        organizationId: shop.organizationId,
      },
    );
    const pendingFile = await insertCleanFile(
      ctx.t,
      harleyId,
      "pending-mat.png",
      { organizationId: shop.organizationId, moderationStatus: "pending" },
    );
    const { materialId: cleanMaterialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId: shop.organizationId,
        name: "Clean Material",
        category: "Filament",
        unit: "g",
        initialStockMilli: 5000,
        unitPriceCents: 100,
        imageFileId: cleanFile.fileId,
      },
    );
    const pendingMaterialId = await ctx.t.run((c) =>
      c.db.insert("catalogMaterials", {
        organizationId: shop.organizationId,
        name: "Pending Material",
        category: "Filament",
        unit: "g",
        currentStockMilli: 5000,
        unitPriceCents: 100,
        imageFileId: pendingFile.storageId,
      }),
    );
    const booking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Image job",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start,
            endsAt: start + HOUR,
            materials: [
              { materialId: cleanMaterialId, quantityMilli: 1000 },
              { materialId: pendingMaterialId, quantityMilli: 1000 },
            ],
          },
        ],
      },
    );
    const details = await ctx.tHarley.query(
      api.bookings.queries.getBookingDetails,
      { organizationId: shop.organizationId, bookingId: booking.bookingId },
    );
    const byMaterial = new Map(
      details.lines[0]?.materials.map((m) => [m.materialId, m]),
    );
    expect(byMaterial.get(cleanMaterialId)?.imageUrl).toEqual(
      expect.any(String),
    );
    expect(byMaterial.get(pendingMaterialId)?.imageUrl).toBeNull();
    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId: cleanFile.fileId,
      status: "flagged",
      categories: "violence",
    });
    const afterFlag = await ctx.tHarley.query(
      api.bookings.queries.getBookingDetails,
      { organizationId: shop.organizationId, bookingId: booking.bookingId },
    );
    expect(
      afterFlag.lines[0]?.materials.find(
        (m) => m.materialId === cleanMaterialId,
      )?.imageUrl,
    ).toBeNull();

    // Seed >200 bookings in a lexically later status, then a newer pending row.
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 205; i++) {
        await c.db.insert("bookings", {
          organizationId: shop.organizationId,
          kind: "event",
          participantProfileId: harleyId,
          title: `Old rejected ${i}`,
          description: "x",
          notes: "",
          status: "rejected",
          totalCents: 0,
          totalPaidCents: 0,
          stockAllocated: false,
        });
      }
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const targetPendingId = await ctx.t.run((c) =>
      c.db.insert("bookings", {
        organizationId: shop.organizationId,
        kind: "event",
        participantProfileId: harleyId,
        title: "Newest pending",
        description: "x",
        notes: "",
        status: "pending",
        totalCents: 0,
        totalPaidCents: 0,
        stockAllocated: false,
      }),
    );
    const staffList = await ctx.tMaker.query(
      api.bookings.bookings.listBookings,
      {
        organizationId: shop.organizationId,
      },
    );
    expect(staffList).toHaveLength(200);
    expect(staffList.some((b) => b._id === targetPendingId)).toBe(true);
    expect(staffList[0]?._id).toBe(targetPendingId);
    const pendingOnly = await ctx.tMaker.query(
      api.bookings.bookings.listBookings,
      { organizationId: shop.organizationId, status: "pending" },
    );
    expect(pendingOnly.map((b) => b._id)).toContain(targetPendingId);
    const rejectedOnly = await ctx.tMaker.query(
      api.bookings.bookings.listBookings,
      { organizationId: shop.organizationId, status: "rejected" },
    );
    expect(rejectedOnly).toHaveLength(200);
    const memberView = await shop.eve.t.query(
      api.bookings.bookings.listBookings,
      { organizationId: shop.organizationId },
    );
    expect(memberView).toEqual([]);
    await flushScheduledFunctions(ctx.t);
  });

  test("createBookingFromService validates past/end/formResponses and scans beyond 500 bookings", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Service Validation Lab");
    const start = nextMonday9am();
    const harleyId = await profileIdBySubject(ctx.t, "1");

    // Past service-job time rejected.
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBookingFromService, {
        organizationId: shop.organizationId,
        eventTypeId: shop.fabEventTypeId,
        name: "Past job",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        booking: {
          startTime: Date.now() - 2 * HOUR,
          endTime: Date.now() - HOUR,
        },
      }),
    ).rejects.toThrow(/past/);

    // Flat occurrence end must match occurrence.endsAt.
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId: shop.organizationId,
        eventTypeId: shop.flatEventTypeId,
        startsAt: start,
        endsAt: start + HOUR,
      },
    );
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBookingFromService, {
        organizationId: shop.organizationId,
        eventTypeId: shop.flatEventTypeId,
        name: "Mismatched end",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        occurrenceId,
        booking: { startTime: start, endTime: start + 2 * HOUR },
      }),
    ).rejects.toThrow(/end time does not match/);

    // Form responses (object or JSON string) flow to registration.
    const { eventTypeId: formTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId: shop.organizationId,
        name: "Form Event",
        slug: "form-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId: shop.flatPriceBookId,
        formFields: [
          {
            key: "meal",
            label: "Meal",
            type: "text",
            required: true,
          },
        ],
      },
    );
    const { occurrenceId: formOccId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId: shop.organizationId,
        eventTypeId: formTypeId,
        startsAt: start + 2 * HOUR,
        endsAt: start + 3 * HOUR,
      },
    );
    const formBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBookingFromService,
      {
        organizationId: shop.organizationId,
        eventTypeId: formTypeId,
        name: "Form booking",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        occurrenceId: formOccId,
        formResponses: { meal: "veg" },
        booking: { startTime: start + 2 * HOUR, endTime: start + 3 * HOUR },
      },
    );
    expect(formBooking.registrationStatus).toBe("registered");
    const formDocs = await ctx.t.run(async (c) => ({
      booking: await c.db.get("bookings", formBooking.bookingId),
      registrations: await c.db
        .query("registrations")
        .withIndex("by_occurrence_participant", (q) =>
          q.eq("occurrenceId", formOccId).eq("participantProfileId", harleyId),
        )
        .collect(),
    }));
    expect(formDocs.booking?.formResponses).toBe(
      JSON.stringify({ meal: "veg" }),
    );
    expect(formDocs.registrations[0]?.formResponses).toContain("veg");
    const { occurrenceId: formOcc2 } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId: shop.organizationId,
        eventTypeId: formTypeId,
        startsAt: start + 4 * HOUR,
        endsAt: start + 5 * HOUR,
      },
    );
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBookingFromService, {
        organizationId: shop.organizationId,
        eventTypeId: formTypeId,
        name: "Missing form",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        occurrenceId: formOcc2,
        booking: { startTime: start + 4 * HOUR, endTime: start + 5 * HOUR },
      }),
    ).rejects.toThrow(/Invalid registration form/);

    // Overlap scan finds conflicts beyond the old 500-booking scan cap and
    // ignores cancelled bookings.
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 505; i++) {
        await c.db.insert("bookings", {
          organizationId: shop.organizationId,
          kind: "service_job",
          eventTypeId: shop.fabEventTypeId,
          participantProfileId: harleyId,
          title: `Old filler ${i}`,
          description: "x",
          notes: "",
          status: "pending",
          totalCents: 0,
          totalPaidCents: 0,
          stockAllocated: false,
        });
      }
    });
    const conflict = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Conflict booking",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start + 6 * HOUR,
            endsAt: start + 7 * HOUR,
          },
        ],
      },
    );
    await expect(
      shop.dana.t.mutation(api.bookings.bookings.createBookingFromService, {
        organizationId: shop.organizationId,
        eventTypeId: shop.fabEventTypeId,
        name: "Overlap beyond cap",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        booking: {
          startTime: start + 6.5 * HOUR,
          endTime: start + 7.5 * HOUR,
        },
      }),
    ).rejects.toThrow(/already booked/);
    await ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: conflict.bookingId,
      to: "cancelled",
    });
    const reopened = await shop.dana.t.mutation(
      api.bookings.bookings.createBookingFromService,
      {
        organizationId: shop.organizationId,
        eventTypeId: shop.fabEventTypeId,
        name: "After cancel",
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        booking: {
          startTime: start + 6.5 * HOUR,
          endTime: start + 7.5 * HOUR,
        },
      },
    );
    expect(reopened.bookingId).toBeTruthy();
    await flushScheduledFunctions(ctx.t);
  });

  test("lifecycle: prepaid service job auto-pays on completion + maker guard roles", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Lifecycle Rules Lab");
    const start = nextMonday9am();
    const frank = await createExtraUser(
      ctx,
      "frank-staff",
      "Frank Staff",
      "delivered+frankstaff@resend.dev",
    );
    await inviteMember(
      ctx,
      shop.organizationId,
      "delivered+frankstaff@resend.dev",
      "staff",
      frank.t,
    );
    const alex = await createExtraUser(
      ctx,
      "alex-admin",
      "Alex Admin",
      "delivered+alexadmin@resend.dev",
    );
    await inviteMember(
      ctx,
      shop.organizationId,
      "delivered+alexadmin@resend.dev",
      "admin",
      alex.t,
    );

    const job = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Prepaid job",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start,
            endsAt: start + HOUR,
            materials: [{ materialId: shop.materialId, quantityMilli: 2000 }],
          },
        ],
      },
    );
    await ctx.tMaker.mutation(api.bookings.payments.recordPayment, {
      organizationId: shop.organizationId,
      bookingId: job.bookingId,
      amountCents: job.totalCents,
      mode: "cash",
      reference: "prepay-complete-1",
    });
    await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
      organizationId: shop.organizationId,
      bookingId: job.bookingId,
      staffProfileId: shop.dana.id,
    });
    const approved = await ctx.tMaker.mutation(
      api.bookings.bookings.updateBookingStatus,
      {
        organizationId: shop.organizationId,
        bookingId: job.bookingId,
        status: "Approved",
      },
    );
    expect(approved.to).toBe("approved");
    const completed = await ctx.tMaker.mutation(
      api.bookings.bookings.transitionBookingStatus,
      {
        organizationId: shop.organizationId,
        bookingId: job.bookingId,
        to: "completed",
      },
    );
    expect(completed.to).toBe("paid");
    const jobDoc = await ctx.t.run((c) => c.db.get("bookings", job.bookingId));
    expect(jobDoc).toMatchObject({
      status: "paid",
      stockConsumed: true,
      totalPaidCents: job.totalCents,
    });

    // Non-assigned staff cannot approve; assigned staff can; owner/admin can.
    const second = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Guard job",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start + 2 * HOUR,
            endsAt: start + 3 * HOUR,
          },
        ],
      },
    );
    await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
      organizationId: shop.organizationId,
      bookingId: second.bookingId,
      staffProfileId: shop.dana.id,
    });
    await expect(
      frank.t.mutation(api.bookings.bookings.updateBookingStatus, {
        organizationId: shop.organizationId,
        bookingId: second.bookingId,
        status: "Approved",
      }),
    ).rejects.toThrow(/makerAssigned|guard-failed/);
    const assignedApproved = await shop.dana.t.mutation(
      api.bookings.bookings.updateBookingStatus,
      {
        organizationId: shop.organizationId,
        bookingId: second.bookingId,
        status: "Approved",
      },
    );
    expect(assignedApproved.to).toBe("approved");

    // Org admin role can approve a booking assigned to another staff member.
    const third = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Admin approval job",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start + 4 * HOUR,
            endsAt: start + 5 * HOUR,
          },
        ],
      },
    );
    await ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
      organizationId: shop.organizationId,
      bookingId: third.bookingId,
      staffProfileId: shop.dana.id,
    });
    const adminApproved = await alex.t.mutation(
      api.bookings.bookings.updateBookingStatus,
      {
        organizationId: shop.organizationId,
        bookingId: third.bookingId,
        status: "Approved",
      },
    );
    expect(adminApproved.to).toBe("approved");
    await flushScheduledFunctions(ctx.t);
  });

  test("booking lines respect quantity/flat pricing, terminal guards and paid floor", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Line Rules Lab");
    const start = nextMonday9am();

    const qtyBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Qty line",
        description: "x",
        lines: [
          { itemId: "fab", quantity: 2, startsAt: start, endsAt: start + HOUR },
        ],
      },
    );
    const qtyLine = await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("bookingLines")
        .withIndex("by_booking", (q) => q.eq("bookingId", qtyBooking.bookingId))
        .collect();
      return rows[0];
    });
    if (!qtyLine) throw new Error("qty line missing");
    expect(qtyLine).toMatchObject({
      quantity: 2,
      setupFeeCents: 30_000,
      timeCostCents: 60_000,
      lineTotalCents: 90_000,
    });
    const repriced = await ctx.tMaker.mutation(
      api.bookings.lines.updateBookingLinePricing,
      {
        organizationId: shop.organizationId,
        bookingId: qtyBooking.bookingId,
        lineId: qtyLine._id,
        setupFeeCents: 10_000,
        rateCents: 20_000,
        unitName: "hour",
      },
    );
    expect(repriced).toMatchObject({
      setupFeeCents: 20_000,
      timeCostCents: 40_000,
      lineTotalCents: 60_000,
      rateCents: 20_000,
    });
    const widened = await ctx.tMaker.mutation(
      api.bookings.lines.updateBookingLine,
      {
        organizationId: shop.organizationId,
        bookingId: qtyBooking.bookingId,
        lineId: qtyLine._id,
        startsAt: start,
        endsAt: start + 2 * HOUR,
      },
    );
    expect(widened).toMatchObject({
      durationMinutes: 120,
      setupFeeCents: 20_000,
      timeCostCents: 80_000,
      lineTotalCents: 100_000,
    });

    // Flat line pricing works without a time unit; time unit/rate rejected.
    const flatBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: shop.flatEventTypeId,
        title: "Flat line",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start + 3 * HOUR,
            endsAt: start + 4 * HOUR,
          },
        ],
      },
    );
    const flatLine = await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("bookingLines")
        .withIndex("by_booking", (q) =>
          q.eq("bookingId", flatBooking.bookingId),
        )
        .collect();
      return rows[0];
    });
    if (!flatLine) throw new Error("flat line missing");
    const flatPriced = await ctx.tMaker.mutation(
      api.bookings.lines.updateBookingLinePricing,
      {
        organizationId: shop.organizationId,
        bookingId: flatBooking.bookingId,
        lineId: flatLine._id,
        setupFeeCents: 9_000,
        rateCents: 0,
        unitName: "unit",
      },
    );
    expect(flatPriced).toMatchObject({
      setupFeeCents: 9_000,
      timeCostCents: 0,
      lineTotalCents: 9_000,
      rateCents: 0,
      unitName: "unit",
    });
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.updateBookingLinePricing, {
        organizationId: shop.organizationId,
        bookingId: flatBooking.bookingId,
        lineId: flatLine._id,
        setupFeeCents: 9_000,
        rateCents: 0,
        unitName: "hour",
      }),
    ).rejects.toThrow(/Flat booking lines cannot use a time unit/);
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.updateBookingLinePricing, {
        organizationId: shop.organizationId,
        bookingId: flatBooking.bookingId,
        lineId: flatLine._id,
        setupFeeCents: 9_000,
        rateCents: 1000,
        unitName: "unit",
      }),
    ).rejects.toThrow(/Flat booking lines cannot have a time rate/);

    // Total cannot drop below committed paid amount.
    const paidBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Paid floor",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start + 5 * HOUR,
            endsAt: start + 6 * HOUR,
          },
        ],
      },
    );
    await ctx.tMaker.mutation(api.bookings.payments.recordPayment, {
      organizationId: shop.organizationId,
      bookingId: paidBooking.bookingId,
      amountCents: 10_000,
      mode: "cash",
      reference: "floor-payment-1",
    });
    const paidLine = await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("bookingLines")
        .withIndex("by_booking", (q) =>
          q.eq("bookingId", paidBooking.bookingId),
        )
        .collect();
      return rows[0];
    });
    if (!paidLine) throw new Error("paid line missing");
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.updateBookingLinePricing, {
        organizationId: shop.organizationId,
        bookingId: paidBooking.bookingId,
        lineId: paidLine._id,
        setupFeeCents: 0,
        rateCents: 0,
        unitName: "hour",
      }),
    ).rejects.toThrow(/less than the amount already paid/);
    await expect(
      ctx.tMaker.mutation(api.bookings.lines.deleteBookingLine, {
        organizationId: shop.organizationId,
        bookingId: paidBooking.bookingId,
        lineId: paidLine._id,
      }),
    ).rejects.toThrow(/less than the amount already paid/);

    // Terminal statuses reject every line mutation.
    const terminalBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Terminal line",
        description: "x",
        lines: [
          {
            itemId: "fab",
            startsAt: start + 7 * HOUR,
            endsAt: start + 8 * HOUR,
          },
        ],
      },
    );
    const terminalLine = await ctx.t.run(async (c) => {
      const rows = await c.db
        .query("bookingLines")
        .withIndex("by_booking", (q) =>
          q.eq("bookingId", terminalBooking.bookingId),
        )
        .collect();
      return rows[0];
    });
    if (!terminalLine) throw new Error("terminal line missing");
    for (const status of [
      "cancelled",
      "rejected",
      "paid",
      "claimed",
      "completed",
    ] as const) {
      await ctx.t.run((c) =>
        c.db.patch("bookings", terminalBooking.bookingId, { status }),
      );
      await expect(
        ctx.tMaker.mutation(api.bookings.lines.addBookingLine, {
          organizationId: shop.organizationId,
          bookingId: terminalBooking.bookingId,
          startsAt: start + 9 * HOUR,
          endsAt: start + 10 * HOUR,
        }),
      ).rejects.toThrow(/Cannot modify booking lines/);
      await expect(
        ctx.tMaker.mutation(api.bookings.lines.updateBookingLine, {
          organizationId: shop.organizationId,
          bookingId: terminalBooking.bookingId,
          lineId: terminalLine._id,
          startsAt: start + 7.5 * HOUR,
          endsAt: start + 8.5 * HOUR,
        }),
      ).rejects.toThrow(/Cannot modify booking lines/);
      await expect(
        ctx.tMaker.mutation(api.bookings.lines.updateBookingLinePricing, {
          organizationId: shop.organizationId,
          bookingId: terminalBooking.bookingId,
          lineId: terminalLine._id,
          setupFeeCents: 1_000,
          rateCents: 1_000,
          unitName: "hour",
        }),
      ).rejects.toThrow(/Cannot modify booking lines/);
      await expect(
        ctx.tMaker.mutation(api.bookings.lines.deleteBookingLine, {
          organizationId: shop.organizationId,
          bookingId: terminalBooking.bookingId,
          lineId: terminalLine._id,
        }),
      ).rejects.toThrow(/Cannot modify booking lines/);
    }
    await flushScheduledFunctions(ctx.t);
  });

  test("outbox: reschedule updates only matching lines; cancellation notifies completed linked booking and survives removed actor", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Outbox Edge Lab");
    const start = nextMonday9am();
    const harleyId = await profileIdBySubject(ctx.t, "1");

    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId: shop.organizationId,
        eventTypeId: shop.flatEventTypeId,
        startsAt: start,
        endsAt: start + HOUR,
      },
    );
    const booking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: shop.flatEventTypeId,
        occurrenceId,
        title: "Reschedule lines",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    // Intentional non-occurrence line seeded directly (API creation now
    // requires linked line windows to match the occurrence window).
    await ctx.t.run(async (c) => {
      await c.db.insert("bookingLines", {
        organizationId: shop.organizationId,
        bookingId: booking.bookingId,
        itemId: "ticket",
        kind: "flat",
        description: "ticket",
        startsAt: start + 2 * HOUR,
        endsAt: start + 3 * HOUR,
        quantity: 1,
        setupFeeCents: 0,
        timeCostCents: 0,
        materialCostCents: 0,
        lineTotalCents: 0,
        rateCents: 0,
        unitName: "unit",
        durationMinutes: 60,
      });
    });
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const beforeTotal = (
      await ctx.t.run((c) => c.db.get("bookings", booking.bookingId))
    )?.totalCents;
    const newStart = start + 4 * HOUR;
    const newEnd = start + 6 * HOUR;
    await ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
      organizationId: shop.organizationId,
      occurrenceId,
      startsAt: newStart,
      endsAt: newEnd,
    });
    const rescheduleProcess = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(rescheduleProcess.failed).toBe(0);
    const lines = await ctx.t.run(async (c) =>
      c.db
        .query("bookingLines")
        .withIndex("by_booking", (q) => q.eq("bookingId", booking.bookingId))
        .collect(),
    );
    const moved = lines.find((l) => l.startsAt === newStart);
    const untouched = lines.find((l) => l.startsAt === start + 2 * HOUR);
    expect(moved).toMatchObject({
      endsAt: newEnd,
      durationMinutes: 120,
    });
    expect(untouched).toMatchObject({
      startsAt: start + 2 * HOUR,
      endsAt: start + 3 * HOUR,
      durationMinutes: 60,
    });
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", booking.bookingId)))
        ?.totalCents,
    ).toBe(beforeTotal);

    // Completed linked booking participant still receives occurrence.cancelled.
    const { occurrenceId: completedOcc } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId: shop.organizationId,
        eventTypeId: shop.flatEventTypeId,
        startsAt: start + DAY,
        endsAt: start + DAY + HOUR,
      },
    );
    const completedBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: shop.flatEventTypeId,
        occurrenceId: completedOcc,
        title: "Completed seat",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start + DAY,
            endsAt: start + DAY + HOUR,
          },
        ],
      },
    );
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: completedBooking.bookingId,
      to: "approved",
    });
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: completedBooking.bookingId,
      to: "completed",
    });
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId: shop.organizationId,
      occurrenceId: completedOcc,
    });
    await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
    const notifications = await ctx.t.run(async (c) =>
      c.db.query("notifications").collect(),
    );
    expect(
      notifications.filter(
        (n) =>
          n.templateKey === "occurrence.cancelled" &&
          n.recipientProfileId === harleyId &&
          n.aggregateId === completedOcc,
      ),
    ).toHaveLength(1);
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", completedBooking.bookingId)))
        ?.status,
    ).toBe("completed");

    // Removed staff actor still cancels pending linked booking (no deadletter).
    const { occurrenceId: removedActorOcc } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId: shop.organizationId,
        eventTypeId: shop.flatEventTypeId,
        startsAt: start + 2 * DAY,
        endsAt: start + 2 * DAY + HOUR,
      },
    );
    const pendingBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: shop.flatEventTypeId,
        occurrenceId: removedActorOcc,
        title: "Pending seat",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start + 2 * DAY,
            endsAt: start + 2 * DAY + HOUR,
          },
        ],
      },
    );
    await shop.dana.t.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId: shop.organizationId,
      occurrenceId: removedActorOcc,
    });
    const danaMembership = await ctx.t.run((c) =>
      c.db
        .query("memberships")
        .withIndex("by_org_user", (q) =>
          q
            .eq("organizationId", shop.organizationId)
            .eq("userProfileId", shop.dana.id),
        )
        .first(),
    );
    if (!danaMembership) throw new Error("dana membership missing");
    await ctx.tMaker.mutation(api.identity.memberships.removeMember, {
      organizationId: shop.organizationId,
      membershipId: danaMembership._id,
    });
    const removedActorProcess = await ctx.t.action(
      internal.bookings.outbox.processDomainEvents,
      {},
    );
    expect(removedActorProcess.failed).toBe(0);
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", pendingBooking.bookingId)))
        ?.status,
    ).toBe("cancelled");
    await flushScheduledFunctions(ctx.t);
  });

  test("getBookedTimeSlots privacy, cancelled/rejected exclusion and >500 bookings/>200 lines caps", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Availability Caps Lab");
    const start = nextMonday9am();
    const harleyId = await profileIdBySubject(ctx.t, "1");

    const active = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: shop.flatEventTypeId,
        title: "Active slot",
        description: "x",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR }],
      },
    );
    const cancelled = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: shop.flatEventTypeId,
        title: "Cancelled slot",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start + HOUR,
            endsAt: start + 2 * HOUR,
          },
        ],
      },
    );
    await ctx.tHarley.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: cancelled.bookingId,
      to: "cancelled",
    });
    const rejected = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: shop.flatEventTypeId,
        title: "Rejected slot",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start + 2 * HOUR,
            endsAt: start + 3 * HOUR,
          },
        ],
      },
    );
    await ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: rejected.bookingId,
      to: "rejected",
    });
    const before = await ctx.t.query(
      api.bookings.availability.getBookedTimeSlots,
      { eventTypeId: shop.flatEventTypeId, date: start },
    );
    expect(before.map((s) => [s.startTime, s.endTime, s.source])).toEqual([
      [start, start + HOUR, "bookingLine"],
    ]);
    expect(active.bookingId).toBeTypeOf("string");

    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatEventTypeId,
      visibility: "private",
    });
    expect(
      await ctx.t.query(api.bookings.availability.getBookedTimeSlots, {
        eventTypeId: shop.flatEventTypeId,
        date: start,
      }),
    ).toEqual([]);
    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatEventTypeId,
      visibility: "unlisted",
    });
    expect(
      (
        await ctx.t.query(api.bookings.availability.getBookedTimeSlots, {
          eventTypeId: shop.flatEventTypeId,
          date: start,
        })
      ).length,
    ).toBe(1);
    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId: shop.organizationId,
      eventTypeId: shop.flatEventTypeId,
      visibility: "public",
    });

    // 505 older bookings do not hide a newer booking/line.
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 505; i++) {
        await c.db.insert("bookings", {
          organizationId: shop.organizationId,
          kind: "event",
          eventTypeId: shop.flatEventTypeId,
          participantProfileId: harleyId,
          title: `Old booking ${i}`,
          description: "x",
          notes: "",
          status: "pending",
          totalCents: 0,
          totalPaidCents: 0,
          stockAllocated: false,
        });
      }
    });
    const capBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: shop.flatEventTypeId,
        title: "Cap slot",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start + 5 * HOUR,
            endsAt: start + 6 * HOUR,
          },
        ],
      },
    );
    const capSlots = await ctx.t.query(
      api.bookings.availability.getBookedTimeSlots,
      { eventTypeId: shop.flatEventTypeId, date: start },
    );
    expect(
      capSlots.some(
        (s) =>
          s.startTime === start + 5 * HOUR && s.endTime === start + 6 * HOUR,
      ),
    ).toBe(true);
    expect(capBooking.bookingId).toBeTypeOf("string");
    await flushScheduledFunctions(ctx.t);
  });

  test("getBookedTimeSlots reads beyond the 200-line per-booking scan cap", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Availability Line Cap Lab");
    const start = nextMonday9am();
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const targetLineId = await ctx.t.run(async (c) => {
      const bookingId = await c.db.insert("bookings", {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: shop.flatEventTypeId,
        participantProfileId: harleyId,
        title: "Many lines",
        description: "x",
        notes: "",
        status: "pending",
        moderationStatus: "clean",
        totalCents: 0,
        totalPaidCents: 0,
        stockAllocated: false,
      });
      for (let i = 0; i < 200; i++) {
        const lineStart = start - 10 * DAY + i * 60_000;
        await c.db.insert("bookingLines", {
          organizationId: shop.organizationId,
          bookingId,
          itemId: "ticket",
          description: "old line",
          startsAt: lineStart,
          endsAt: lineStart + 60_000,
          quantity: 1,
          setupFeeCents: 0,
          timeCostCents: 0,
          materialCostCents: 0,
          lineTotalCents: 0,
          rateCents: 0,
          unitName: "unit",
          durationMinutes: 1,
        });
      }
      return await c.db.insert("bookingLines", {
        organizationId: shop.organizationId,
        bookingId,
        itemId: "ticket",
        description: "target line",
        startsAt: start + 7 * HOUR,
        endsAt: start + 8 * HOUR,
        quantity: 1,
        setupFeeCents: 10_000,
        timeCostCents: 0,
        materialCostCents: 0,
        lineTotalCents: 10_000,
        rateCents: 0,
        unitName: "unit",
        durationMinutes: 60,
      });
    });
    const slots = await ctx.t.query(
      api.bookings.availability.getBookedTimeSlots,
      { eventTypeId: shop.flatEventTypeId, date: start },
    );
    expect(slots.some((s) => s.usageId === targetLineId)).toBe(true);
    await flushScheduledFunctions(ctx.t);
  });

  test("reactivating cancelled bookings rejects resource capacity conflicts, maintenance resources, and overlapping time service_jobs", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Reactivation Guard Lab");
    const start = nextMonday9am();
    const end = start + HOUR;

    const { resourceId: singleResourceId } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId: shop.organizationId,
        name: "Solo Laser",
        category: "laser",
        type: "machine",
        description: "Qty 1",
        quantityTotal: 1,
      },
    );

    // 1. Resource booking B1 -> cancel -> B2 takes slot -> B1 reactivation rejected.
    const b1 = await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "resource_booking",
      eventTypeId: shop.flatEventTypeId,
      title: "B1",
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: start,
          endsAt: end,
          resourceId: singleResourceId,
        },
      ],
    });
    await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: b1.bookingId,
      to: "cancelled",
    });
    await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "resource_booking",
      eventTypeId: shop.flatEventTypeId,
      title: "B2",
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: start,
          endsAt: end,
          resourceId: singleResourceId,
        },
      ],
    });
    await expect(
      shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId: shop.organizationId,
        bookingId: b1.bookingId,
        to: "pending",
      }),
    ).rejects.toThrow(/over capacity/);

    // 2. Resource in maintenance -> reactivation rejected.
    const { resourceId: maintResourceId } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId: shop.organizationId,
        name: "Maint Laser",
        category: "laser",
        type: "machine",
        description: "Qty 1",
        quantityTotal: 1,
      },
    );
    const b3Start = start + 2 * HOUR;
    const b3End = b3Start + HOUR;
    const b3 = await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "resource_booking",
      eventTypeId: shop.flatEventTypeId,
      title: "B3",
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: b3Start,
          endsAt: b3End,
          resourceId: maintResourceId,
        },
      ],
    });
    await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: b3.bookingId,
      to: "cancelled",
    });
    await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
      organizationId: shop.organizationId,
      resourceId: maintResourceId,
      status: "maintenance",
    });
    await expect(
      shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId: shop.organizationId,
        bookingId: b3.bookingId,
        to: "pending",
      }),
    ).rejects.toThrow(/maintenance/);

    // 3. Time-based service_job without resourceId -> cancel -> S2 takes timeslot -> S1 reactivation rejected.
    const sStart = start + 4 * HOUR;
    const sEnd = sStart + HOUR;
    const s1 = await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "service_job",
      eventTypeId: shop.fabEventTypeId,
      title: "S1",
      description: "x",
      lines: [{ itemId: "fab", startsAt: sStart, endsAt: sEnd }],
    });
    await shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
      organizationId: shop.organizationId,
      bookingId: s1.bookingId,
      to: "cancelled",
    });
    await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "service_job",
      eventTypeId: shop.fabEventTypeId,
      title: "S2",
      description: "x",
      lines: [{ itemId: "fab", startsAt: sStart, endsAt: sEnd }],
    });
    await expect(
      shop.dana.t.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId: shop.organizationId,
        bookingId: s1.bookingId,
        to: "pending",
      }),
    ).rejects.toThrow(/already booked/);

    await flushScheduledFunctions(ctx.t);
  });

  test("createBooking validates line.quantity and resource status even when occurrenceOwnsResource is true", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Occurrence Resource Qty Lab");
    const start = nextMonday9am();
    const end = start + HOUR;

    const { resourceId: singleResId } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId: shop.organizationId,
        name: "Workshop Bench",
        category: "bench",
        type: "space",
        description: "Qty 1",
        quantityTotal: 1,
      },
    );
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId: shop.organizationId,
        eventTypeId: shop.flatEventTypeId,
        startsAt: start,
        endsAt: end,
        capacity: 5,
        resourceIds: [singleResId],
      },
    );

    // quantity: 5 on quantityTotal: 1 resource must be rejected even though occurrence owns resource.
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: shop.flatEventTypeId,
        occurrenceId,
        title: "Excess qty",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start,
            endsAt: end,
            resourceId: singleResId,
            quantity: 5,
          },
        ],
      }),
    ).rejects.toThrow(/over capacity/);

    // Cumulative quantity across two lines in the same request (>1 on qty 1) must be rejected.
    await expect(
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: shop.flatEventTypeId,
        occurrenceId,
        title: "Cumulative excess",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start,
            endsAt: end,
            resourceId: singleResId,
            quantity: 1,
          },
          {
            itemId: "ticket",
            startsAt: start,
            endsAt: end,
            resourceId: singleResId,
            quantity: 1,
          },
        ],
      }),
    ).rejects.toThrow(/over capacity/);

    // quantity: 1 shares the occurrence's 1 unit and succeeds.
    const ok = await ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
      organizationId: shop.organizationId,
      kind: "event",
      eventTypeId: shop.flatEventTypeId,
      occurrenceId,
      title: "Valid single qty",
      description: "x",
      lines: [
        {
          itemId: "ticket",
          startsAt: start,
          endsAt: end,
          resourceId: singleResId,
          quantity: 1,
        },
      ],
    });
    expect(ok.bookingId).toBeTypeOf("string");

    // If the resource enters maintenance, even quantity: 1 is rejected.
    await ctx.t.run(async (c) => {
      await c.db.patch("catalogResources", singleResId, {
        status: "maintenance",
      });
    });
    await expect(
      shop.eve.t.mutation(api.bookings.bookings.createBooking, {
        organizationId: shop.organizationId,
        kind: "event",
        eventTypeId: shop.flatEventTypeId,
        occurrenceId,
        title: "Maintenance resource",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start,
            endsAt: end,
            resourceId: singleResId,
            quantity: 1,
          },
        ],
      }),
    ).rejects.toThrow(/maintenance/);

    await flushScheduledFunctions(ctx.t);
  });

  test("createBookingFromService validates eventTypeResources capacity across services and persists resourceId on time lines", async () => {
    const ctx = await setupUsers();
    const shop = await setupShop(ctx, "Cross Service Resource Lab");
    const start = nextMonday9am();
    const end = start + HOUR;

    const { resourceId: sharedPrinterId } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId: shop.organizationId,
        name: "Shared Resin Printer",
        category: "printer",
        type: "machine",
        description: "Shared across two services",
        quantityTotal: 1,
      },
    );
    const { eventTypeId: secondFabEventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId: shop.organizationId,
        name: "Fab Service Two",
        slug: "fab-service-two",
        description: "Second fabrication service",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId: shop.fabPriceBookId,
      },
    );
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      eventTypeId: shop.fabEventTypeId,
      resourceIds: [sharedPrinterId],
    });
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      eventTypeId: secondFabEventTypeId,
      resourceIds: [sharedPrinterId],
    });

    const first = await ctx.tHarley.mutation(
      api.bookings.bookings.createBookingFromService,
      {
        organizationId: shop.organizationId,
        eventTypeId: shop.fabEventTypeId,
        name: "Service A Print",
        description: "Print A",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "Default",
        booking: { startTime: start, endTime: end },
      },
    );
    const lines = await ctx.t.run(async (c) =>
      c.db
        .query("bookingLines")
        .withIndex("by_booking", (q) => q.eq("bookingId", first.bookingId))
        .collect(),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]?.resourceId).toBe(sharedPrinterId);

    // Cross-service booking via createBookingFromService on the same window must fail.
    await expect(
      shop.eve.t.mutation(api.bookings.bookings.createBookingFromService, {
        organizationId: shop.organizationId,
        eventTypeId: secondFabEventTypeId,
        name: "Service B Print",
        description: "Print B",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "Default",
        booking: { startTime: start, endTime: end },
      }),
    ).rejects.toThrow(/over capacity/);

    // Direct createBooking targeting the same resource also sees the reservation.
    await expect(
      shop.eve.t.mutation(api.bookings.bookings.createBooking, {
        organizationId: shop.organizationId,
        kind: "resource_booking",
        eventTypeId: shop.flatEventTypeId,
        title: "Direct Overlap",
        description: "x",
        lines: [
          {
            itemId: "ticket",
            startsAt: start,
            endsAt: end,
            resourceId: sharedPrinterId,
          },
        ],
      }),
    ).rejects.toThrow(/over capacity/);

    // Also verify exact integer durationMs pricing (100ms span would lose precision via durationMinutes).
    const subMinuteStart = start + 3 * HOUR;
    const subMinute = await ctx.tHarley.mutation(
      api.bookings.bookings.createBookingFromService,
      {
        organizationId: shop.organizationId,
        eventTypeId: shop.fabEventTypeId,
        name: "Exact Ms Print",
        description: "Exact ms",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "Default",
        booking: { startTime: subMinuteStart, endTime: subMinuteStart + 100 },
      },
    );
    expect(subMinute.totalCents).toBe(1);

    await flushScheduledFunctions(ctx.t);
  });
});
