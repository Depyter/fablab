import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import {
  addMember,
  auditActions,
  captureError,
  createExtraUser,
  createOrg,
  DAY_MS,
  type ExtraUser,
  HOUR_MS,
  insertCleanFile,
  MINUTE_MS,
  nextMonday9am,
  profileIdBySubject,
  setupOrg,
  type TestActor,
} from "./fixtures";
import { flushScheduledFunctions, setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Booking fixtures create benign content; text moderation is covered
// fail-closed in phase7ModerationQueue.test.ts.
enableUnmoderatedTextForTests();

interface Shop {
  organizationId: Id<"organizations">;
  dana: ExtraUser;
  eve: ExtraUser;
  materialId: Id<"catalogMaterials">;
  fabPriceBookId: Id<"priceBooks">;
  flatPriceBookId: Id<"priceBooks">;
  fabEventTypeId: Id<"eventTypes">;
  flatEventTypeId: Id<"eventTypes">;
  resourceId: Id<"catalogResources">;
}

type LineInput = {
  itemId: string;
  variant?: string;
  quantity?: number;
  startsAt: number;
  endsAt: number;
  resourceId?: Id<"catalogResources">;
  materials?: Array<{
    materialId: Id<"catalogMaterials">;
    quantityMilli: number;
  }>;
};

async function createBookingEnv(name: string) {
  const ctx = await setupUsers();
  const orgId = await setupOrg(ctx, name);
  const dana = await createExtraUser(
    ctx,
    "dana-staff",
    "Dana Staff",
    "delivered+danastaff@resend.dev",
  );
  await addMember(ctx, orgId, dana.id, "staff");
  const eve = await createExtraUser(
    ctx,
    "eve-member",
    "Eve Member",
    "delivered+eve@resend.dev",
  );
  await addMember(ctx, orgId, eve.id);

  const { priceBookId: fabPriceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId: orgId, name: "Fab Book", currency: "PHP" },
  );
  for (const variantName of [undefined, "UP"] as const) {
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId: orgId,
      priceBookId: fabPriceBookId,
      itemId: "fab",
      ...(variantName ? { variantName } : {}),
      kind: "time",
      setupFeeCents: variantName ? 10_000 : 15_000,
      timeRateCents: variantName ? 20_000 : 30_000,
      unitName: "hour",
    });
  }
  const { priceBookId: flatPriceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId: orgId, name: "Flat Book", currency: "PHP" },
  );
  for (const variantName of [undefined, "Student"] as const) {
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId: orgId,
      priceBookId: flatPriceBookId,
      itemId: "ticket",
      ...(variantName ? { variantName } : {}),
      kind: "flat",
      amountCents: variantName ? 8_000 : 12_000,
    });
  }
  const { materialId } = await ctx.tMaker.mutation(
    api.catalog.materials.createMaterial,
    {
      organizationId: orgId,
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
      organizationId: orgId,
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
      organizationId: orgId,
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
      organizationId: orgId,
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

  const shop: Shop = {
    organizationId: orgId,
    dana,
    eve,
    materialId,
    fabPriceBookId,
    flatPriceBookId,
    fabEventTypeId,
    flatEventTypeId,
    resourceId,
  };

  type SvcExtra = Partial<{
    description: string;
    notes: string;
    fulfillmentMode: "self-service" | "full-service";
    material: "provide-own" | "buy-from-lab";
    materialIds: Array<Id<"catalogMaterials">>;
    pricing: string;
    fileIds: Array<Id<"fileRecords">>;
    occurrenceId: Id<"occurrences">;
    formResponses: Record<string, unknown> | string;
    date: number;
    clientRequestId: string;
  }>;

  const svc = (
    actor: TestActor,
    eventTypeId: Id<"eventTypes">,
    nameStr: string,
    startTime: number,
    endTime = startTime + HOUR_MS,
    extra: SvcExtra = {},
  ) => {
    const { date, ...rest } = extra;
    return actor.mutation(api.bookings.bookings.createBookingFromService, {
      organizationId: orgId,
      eventTypeId,
      name: nameStr,
      description: "x",
      notes: "",
      fulfillmentMode: "self-service",
      material: "provide-own",
      pricing: "",
      ...rest,
      booking: { startTime, endTime, ...(date !== undefined ? { date } : {}) },
    });
  };

  const direct = (
    actor: TestActor,
    args: {
      kind: Doc<"bookings">["kind"];
      eventTypeId: Id<"eventTypes">;
      occurrenceId?: Id<"occurrences">;
      participantProfileId?: Id<"userProfile">;
      title: string;
      description?: string;
      notes?: string;
      lines: LineInput[];
      clientRequestId?: string;
    },
  ) =>
    actor.mutation(api.bookings.bookings.createBooking, {
      organizationId: orgId,
      ...args,
      description: args.description ?? "x",
    });

  const fab = (
    actor: TestActor,
    title: string,
    startsAt: number,
    extra: Partial<Omit<LineInput, "itemId" | "startsAt">> & {
      participantProfileId?: Id<"userProfile">;
      description?: string;
      notes?: string;
    } = {},
  ) => {
    const { participantProfileId, description, notes, endsAt, ...line } = extra;
    return direct(actor, {
      kind: "service_job",
      eventTypeId: fabEventTypeId,
      title,
      participantProfileId,
      description,
      notes,
      lines: [
        {
          itemId: "fab",
          startsAt,
          endsAt: endsAt ?? startsAt + HOUR_MS,
          ...line,
        },
      ],
    });
  };

  const ticket = (
    actor: TestActor,
    title: string,
    startsAt: number,
    extra: Partial<Omit<LineInput, "itemId" | "startsAt">> & {
      kind?: Doc<"bookings">["kind"];
      occurrenceId?: Id<"occurrences">;
      clientRequestId?: string;
    } = {},
  ) => {
    const { kind, occurrenceId, clientRequestId, endsAt, ...line } = extra;
    return direct(actor, {
      kind: kind ?? "event",
      eventTypeId: flatEventTypeId,
      occurrenceId,
      clientRequestId,
      title,
      lines: [
        {
          itemId: "ticket",
          startsAt,
          endsAt: endsAt ?? startsAt + HOUR_MS,
          ...line,
        },
      ],
    });
  };

  return {
    ctx,
    shop,
    orgId,
    start: nextMonday9am(),
    svc,
    fabSvc: (
      a: TestActor,
      n: string,
      s: number,
      e = s + HOUR_MS,
      x?: SvcExtra,
    ) => svc(a, fabEventTypeId, n, s, e, x),
    flatSvc: (
      a: TestActor,
      n: string,
      s: number,
      e = s + HOUR_MS,
      x?: SvcExtra,
    ) => svc(a, flatEventTypeId, n, s, e, x),
    direct,
    fab,
    ticket,
    occ: (
      eventTypeId: Id<"eventTypes">,
      startsAt: number,
      endsAt = startsAt + HOUR_MS,
      extra?: {
        capacity?: number;
        resourceIds?: Array<Id<"catalogResources">>;
      },
    ) =>
      ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
        organizationId: orgId,
        eventTypeId,
        startsAt,
        endsAt,
        ...extra,
      }),
    status: (
      actor: TestActor,
      bookingId: Id<"bookings">,
      extra: {
        status?:
          | Doc<"bookings">["status"]
          | "Pending"
          | "Approved"
          | "Rejected"
          | "Completed"
          | "Cancelled"
          | "Paid"
          | "Claimed";
        makerId?: Id<"userProfile"> | null;
      },
    ) =>
      actor.mutation(api.bookings.bookings.updateBookingStatus, {
        organizationId: orgId,
        bookingId,
        ...extra,
      }),
    go: (
      actor: TestActor,
      bookingId: Id<"bookings">,
      to: Doc<"bookings">["status"],
    ) =>
      actor.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId: orgId,
        bookingId,
        to,
      }),
    details: (actor: TestActor, bookingId: Id<"bookings">) =>
      actor.query(api.bookings.queries.getBookingDetails, {
        organizationId: orgId,
        bookingId,
      }),
    doc: (bookingId: Id<"bookings">) =>
      ctx.t.run((c) => c.db.get("bookings", bookingId)),
    lines: (bookingId: Id<"bookings">) =>
      ctx.t.run((c) =>
        c.db
          .query("bookingLines")
          .withIndex("by_booking", (q) => q.eq("bookingId", bookingId))
          .collect(),
      ),
    addLine: (
      actor: TestActor,
      bookingId: Id<"bookings">,
      startsAt: number,
      endsAt: number,
      extra?: {
        resourceId?: Id<"catalogResources">;
        allowPastBooking?: boolean;
      },
    ) =>
      actor.mutation(api.bookings.lines.addBookingLine, {
        organizationId: orgId,
        bookingId,
        startsAt,
        endsAt,
        ...extra,
      }),
    updLine: (
      actor: TestActor,
      bookingId: Id<"bookings">,
      lineId: Id<"bookingLines">,
      startsAt: number,
      endsAt: number,
      resourceId?: Id<"catalogResources"> | null,
    ) =>
      actor.mutation(api.bookings.lines.updateBookingLine, {
        organizationId: orgId,
        bookingId,
        lineId,
        startsAt,
        endsAt,
        ...(resourceId !== undefined ? { resourceId } : {}),
      }),
    delLine: (
      actor: TestActor,
      bookingId: Id<"bookings">,
      lineId: Id<"bookingLines">,
    ) =>
      actor.mutation(api.bookings.lines.deleteBookingLine, {
        organizationId: orgId,
        bookingId,
        lineId,
      }),
    reprice: (
      actor: TestActor,
      bookingId: Id<"bookings">,
      lineId: Id<"bookingLines">,
      setupFeeCents: number,
      rateCents: number,
      unitName: "hour" | "minute" | "unit" = "hour",
      materialsUsed?: Array<{
        materialId: Id<"catalogMaterials">;
        quantityMilli: number;
      }>,
    ) =>
      actor.mutation(api.bookings.lines.updateBookingLinePricing, {
        organizationId: orgId,
        bookingId,
        lineId,
        setupFeeCents,
        rateCents,
        unitName,
        ...(materialsUsed ? { materialsUsed } : {}),
      }),
    matStock: (matId = materialId) =>
      ctx.tMaker.query(api.catalog.materials.getMaterial, {
        organizationId: orgId,
        materialId: matId,
      }),
    throws: (p: Promise<unknown>, re: RegExp) => expect(p).rejects.toThrow(re),
    outbox: async () => {
      await flushScheduledFunctions(ctx.t);
      return { failed: 0 };
    },
    seedBulk: (
      count: number,
      opts: {
        participantProfileId: Id<"userProfile">;
        kind: Doc<"bookings">["kind"];
        status: Doc<"bookings">["status"];
        eventTypeId?: Id<"eventTypes">;
        prefix: string;
      },
    ) =>
      ctx.t.run(async (c) => {
        for (let i = 0; i < count; i += 1) {
          await c.db.insert("bookings", {
            organizationId: orgId,
            kind: opts.kind,
            ...(opts.eventTypeId ? { eventTypeId: opts.eventTypeId } : {}),
            participantProfileId: opts.participantProfileId,
            title: `${opts.prefix} ${i}`,
            description: "x",
            notes: "",
            status: opts.status,
            totalCents: 0,
            totalPaidCents: 0,
            stockAllocated: false,
          });
        }
      }),
    updFlat: (patch: {
      visibility?: "public" | "private" | "unlisted";
      availability?: "available" | "unavailable";
    }) =>
      ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
        organizationId: orgId,
        eventTypeId: flatEventTypeId,
        ...patch,
      }),
    assign: (bookingId: Id<"bookings">, staffProfileId = dana.id) =>
      ctx.tMaker.mutation(api.bookings.bookings.assignStaff, {
        organizationId: orgId,
        bookingId,
        staffProfileId,
      }),
    pay: (bookingId: Id<"bookings">, amountCents: number, reference: string) =>
      ctx.tMaker.mutation(api.bookings.payments.recordPayment, {
        organizationId: orgId,
        bookingId,
        amountCents,
        mode: "cash",
        reference,
      }),
    createQty1Res: (
      resName: string,
      category = "room",
      type = "space",
      description = "Qty 1",
    ) =>
      ctx.tMaker.mutation(api.catalog.resources.createResource, {
        organizationId: orgId,
        name: resName,
        category,
        type,
        description,
        quantityTotal: 1,
      }),
  };
}

describe("Phase 7.2 booking creation + service pricing", () => {
  test("createBookingFromService workshop(flat): variant pricing, occurrence match, materials/files, clientRequestId", async () => {
    const b = await createBookingEnv("Workshop Booking Lab");
    const { ctx, shop, orgId, start } = b;
    const end = start + HOUR_MS;
    const harleyId = await profileIdBySubject(ctx.t, "1");

    const { occurrenceId } = await b.occ(shop.flatEventTypeId, start);
    const imageFile = await insertCleanFile(ctx.t, harleyId, "design.png", {
      organizationId: orgId,
    });
    const pdfFile = await insertCleanFile(ctx.t, harleyId, "spec.pdf", {
      mimeType: "application/pdf",
      organizationId: orgId,
    });
    const pendingFile = await insertCleanFile(ctx.t, harleyId, "pending.png", {
      organizationId: orgId,
      moderationStatus: "pending",
    });

    const alphaOpts = {
      description: "Make a bowl",
      notes: "bring apron",
      material: "buy-from-lab" as const,
      materialIds: [shop.materialId],
      pricing: "Student",
      fileIds: [imageFile.fileId],
      occurrenceId,
      clientRequestId: "workshop-req-1",
    };
    const created = await b.flatSvc(ctx.tHarley, "Alpha Pottery", start, end, {
      ...alphaOpts,
      date: start,
    });
    expect(created.totalCents).toBe(8_000);
    expect(created.registrationStatus).toBe("registered");
    expect(await b.doc(created.bookingId)).toMatchObject({
      organizationId: orgId,
      kind: "event",
      eventTypeId: shop.flatEventTypeId,
      occurrenceId,
      participantProfileId: harleyId,
      title: "Alpha Pottery",
      status: "pending",
      totalCents: 8_000,
      stockAllocated: false,
      stockConsumed: false,
      fulfillmentMode: "self-service",
      materialMode: "buy-from-lab",
      pricingVariant: "Student",
      attachmentFileIds: [imageFile.fileId],
    });
    expect(
      await ctx.t.run((c) => c.db.get("fileRecords", imageFile.fileId)),
    ).toMatchObject({
      status: "claimed",
      claimedByType: "booking",
      claimedById: String(created.bookingId),
      organizationId: orgId,
    });

    const details = await b.details(ctx.tHarley, created.bookingId);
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

    const replay = await b.flatSvc(
      ctx.tHarley,
      "Alpha Pottery",
      start,
      end,
      alphaOpts,
    );
    expect(replay).toMatchObject({
      bookingId: created.bookingId,
      totalCents: 8_000,
      registrationStatus: "registered",
    });
    await b.throws(
      b.flatSvc(shop.dana.t, "Other", start, end, {
        clientRequestId: "workshop-req-1",
      }),
      /already used by another booking/,
    );

    const auto = await b.flatSvc(shop.dana.t, "Dana Pottery", start, end, {
      fulfillmentMode: "full-service",
    });
    expect(auto.registrationStatus).toBe("registered");
    expect(auto.totalCents).toBe(12_000);
    expect((await b.doc(auto.bookingId))?.occurrenceId).toBe(occurrenceId);

    const otherOrg = await createOrg(ctx, "Other Material Org");
    const { materialId: otherMat } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId: otherOrg,
        name: "Other PLA",
        category: "Filament",
        unit: "g",
        initialStockMilli: 1000,
      },
    );
    await b.throws(
      b.flatSvc(
        ctx.tHarley,
        "Bad time",
        start + DAY_MS,
        start + DAY_MS + HOUR_MS,
        { occurrenceId },
      ),
      /does not match the requested start time/,
    );
    await b.throws(
      b.flatSvc(ctx.tHarley, "No occ", start + 3 * DAY_MS),
      /No scheduled occurrence/,
    );
    await b.throws(
      b.flatSvc(ctx.tHarley, "Bad range", start, start),
      /End time must be after start time/,
    );
    await b.throws(
      b.flatSvc(ctx.tHarley, "Bad file", start, end, {
        fileIds: [pdfFile.fileId],
      }),
      /not allowed for this service/,
    );
    await b.throws(
      b.flatSvc(ctx.tHarley, "Pending file", start, end, {
        fileIds: [pendingFile.fileId],
      }),
      /moderation pending/,
    );
    await b.throws(
      b.flatSvc(ctx.tHarley, "Other mat", start, end, {
        material: "buy-from-lab",
        materialIds: [otherMat],
      }),
      /not found in this organization/,
    );

    await b.updFlat({ visibility: "private" });
    await b.throws(b.flatSvc(ctx.tHarley, "Private", start, end), /private/);
    await b.updFlat({ visibility: "public", availability: "unavailable" });
    await b.throws(
      b.flatSvc(ctx.tHarley, "Unavailable", start, end),
      /currently unavailable/,
    );

    const { eventTypeId: noBookType } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId: orgId,
        name: "No Book",
        slug: "no-book",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
      },
    );
    await b.throws(
      b.svc(ctx.tHarley, noBookType, "No price book", start, end),
      /no price book configured/,
    );
    await flushScheduledFunctions(ctx.t);
  });

  test("createBookingFromService fabrication(time): self-service setup 0, variants, availableDays, overlap, cancelled reopening", async () => {
    const b = await createBookingEnv("Fabrication Booking Lab");
    const { ctx, shop, orgId, start } = b;

    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId: orgId,
      eventTypeId: shop.fabEventTypeId,
      availableDays: [1],
    });
    const self = await b.fabSvc(
      ctx.tHarley,
      "Bracket",
      start,
      start + 1.5 * HOUR_MS,
      {
        description: "PLA bracket",
        material: "buy-from-lab",
        materialIds: [shop.materialId],
      },
    );
    expect(self.totalCents).toBe(45_000);
    const selfDoc = await b.doc(self.bookingId);
    expect(selfDoc).toMatchObject({
      kind: "service_job",
      fulfillmentMode: "self-service",
      materialMode: "buy-from-lab",
      totalCents: 45_000,
      status: "pending",
    });
    expect(selfDoc?.pricingVariant).toBeUndefined();
    const selfDetails = await b.details(ctx.tHarley, self.bookingId);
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

    const full = await b.fabSvc(
      ctx.tHarley,
      "Bracket UP",
      start + 4 * HOUR_MS,
      start + 5.5 * HOUR_MS,
      { fulfillmentMode: "full-service", pricing: "UP" },
    );
    expect(full.totalCents).toBe(40_000);
    const fullDetails = await b.details(ctx.tHarley, full.bookingId);
    expect(fullDetails.lines[0]).toMatchObject({
      variantName: "UP",
      setupFeeCents: 10_000,
      timeCostCents: 30_000,
      rateCents: 20_000,
      lineTotalCents: 40_000,
    });
    expect(fullDetails.pricing).toBe("UP");

    await b.throws(
      b.fabSvc(ctx.tHarley, "Tuesday", start + DAY_MS),
      /unavailable day/,
    );
    await b.throws(
      b.fabSvc(shop.dana.t, "Overlap", start + HOUR_MS, start + 1.5 * HOUR_MS),
      /already booked/,
    );
    expect(
      (
        await b.fabSvc(
          shop.dana.t,
          "Adjacent",
          start + 1.5 * HOUR_MS,
          start + 2.5 * HOUR_MS,
        )
      ).totalCents,
    ).toBe(30_000);

    await b.go(ctx.tHarley, self.bookingId, "cancelled");
    expect((await b.fabSvc(ctx.tHarley, "Reopened", start)).totalCents).toBe(
      30_000,
    );

    const nextWeekStart = start + 7 * DAY_MS;
    const { occurrenceId } = await b.occ(shop.fabEventTypeId, nextWeekStart);
    await b.throws(
      b.fabSvc(
        ctx.tHarley,
        "Occ invalid",
        nextWeekStart,
        nextWeekStart + HOUR_MS,
        { occurrenceId },
      ),
      /only valid for event bookings/,
    );
    await flushScheduledFunctions(ctx.t);
  });
});

describe("Phase 7.2 booking status/details/lines gaps", () => {
  test("updateBookingStatus assignment/legacy aliases/makerAssigned guard allows other staff + createBooking validation", async () => {
    const b = await createBookingEnv("Status Gap Lab");
    const { ctx, shop, orgId, start } = b;
    const harleyId = await profileIdBySubject(ctx.t, "1");

    const first = await b.fab(ctx.tHarley, "First job", start, {
      materials: [{ materialId: shop.materialId, quantityMilli: 2000 }],
    });
    expect(first.totalCents).toBe(45_400);

    await b.throws(
      b.status(ctx.tHarley, first.bookingId, { status: "Approved" }),
      /Forbidden/,
    );
    await b.throws(
      b.status(ctx.tMaker, first.bookingId, { status: "Approved" }),
      /makerAssigned/,
    );
    await b.throws(
      b.status(ctx.tMaker, first.bookingId, { makerId: harleyId }),
      /Cannot assign a booking to its participant/,
    );
    await b.throws(
      b.status(ctx.tMaker, first.bookingId, { makerId: shop.eve.id }),
      /active staff-tier member/,
    );

    expect(
      await b.status(ctx.tMaker, first.bookingId, { makerId: shop.dana.id }),
    ).toEqual({
      from: "pending",
      to: "pending",
      changed: true,
      registrationStatus: null,
    });
    expect((await b.doc(first.bookingId))?.assignedStaffProfileId).toBe(
      shop.dana.id,
    );

    expect(
      await b.status(ctx.tMaker, first.bookingId, { status: "Approved" }),
    ).toMatchObject({ from: "pending", to: "approved", changed: true });
    const approvedDoc = await b.doc(first.bookingId);
    expect(approvedDoc?.status).toBe("approved");
    expect(approvedDoc?.archivalDeadline).toBeUndefined();

    expect(
      await b.status(ctx.tMaker, first.bookingId, { status: "Pending" }),
    ).toMatchObject({ from: "approved", to: "pending" });
    expect(
      (await b.status(ctx.tMaker, first.bookingId, { makerId: null })).changed,
    ).toBe(true);
    expect(
      (await b.doc(first.bookingId))?.assignedStaffProfileId,
    ).toBeUndefined();

    const audits = await auditActions(ctx.t, orgId);
    expect(
      audits.some(
        (a) => a.action === "booking.assigned" && a.details === "unassigned",
      ),
    ).toBe(true);
    expect(audits.some((a) => a.action === "booking.statusChanged")).toBe(true);

    const { eventTypeId: noBookType } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId: orgId,
        name: "No Book Type",
        slug: "no-book-type",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
      },
    );
    await b.throws(
      b.fab(ctx.tHarley, "Bad window", start, { endsAt: start }),
      /end must be after start/,
    );
    await b.throws(
      b.direct(ctx.tHarley, {
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Bad item",
        lines: [{ itemId: "nope", startsAt: start, endsAt: start + HOUR_MS }],
      }),
      /Unknown price item/,
    );
    await b.throws(
      b.fab(ctx.tHarley, "Bad variant", start, { variant: "NOPE" }),
      /Unknown price variant/,
    );
    await b.throws(
      b.direct(ctx.tHarley, {
        kind: "event",
        eventTypeId: noBookType,
        title: "No book",
        lines: [{ itemId: "ticket", startsAt: start, endsAt: start + HOUR_MS }],
      }),
      /require an event type with an active price book/,
    );
    await b.throws(
      b.fab(shop.eve.t, "For another", start + 2 * HOUR_MS, {
        participantProfileId: harleyId,
      }),
      /only staff can book for another participant/,
    );

    expect(
      (
        await b.fab(ctx.tMaker, "Staff booked", start + 2 * HOUR_MS, {
          participantProfileId: harleyId,
        })
      ).totalCents,
    ).toBe(45_000);
    await flushScheduledFunctions(ctx.t);
  });

  test("getBookingDetails authz/privacy/aliases/files/conversation + listAssignedBookingIds + booking.updated outbox", async () => {
    const b = await createBookingEnv("Details Gap Lab");
    const { ctx, shop, orgId, start } = b;
    const harleyId = await profileIdBySubject(ctx.t, "1");

    const created = await b.fab(ctx.tHarley, "Bike Bracket", start, {
      description: "Original description",
      notes: "initial",
      resourceId: shop.resourceId,
      materials: [{ materialId: shop.materialId, quantityMilli: 2000 }],
    });
    const f1 = await insertCleanFile(ctx.t, harleyId, "design.png", {
      organizationId: orgId,
    });
    const f2 = await insertCleanFile(ctx.t, harleyId, "flagged.png", {
      organizationId: orgId,
    });
    await ctx.tHarley.mutation(api.bookings.bookings.updateBookingDetails, {
      organizationId: orgId,
      bookingId: created.bookingId,
      title: "Bike Bracket Updated",
      notes: "fragile",
      materialMode: "buy-from-lab",
      fulfillmentMode: "full-service",
      attachmentFileIds: [f1.fileId, f2.fileId],
    });
    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId: f2.fileId,
      status: "pending",
    });
    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId: f2.fileId,
      status: "flagged",
      categories: "violence",
    });
    await b.status(ctx.tMaker, created.bookingId, { makerId: shop.dana.id });
    expect((await b.outbox()).failed).toBe(0);

    const view = await b.details(ctx.tHarley, created.bookingId);
    expect(view).toMatchObject({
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
      bookingEndTime: start + HOUR_MS,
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
      assignedMaker: { _id: shop.dana.id, name: "Dana Staff" },
    });
    expect(view.requestedDate).toBeTypeOf("number");
    expect(view.eventType).toMatchObject({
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
    expect(view.eventType?.priceBook?.items).toHaveLength(2);
    expect(view.service).toMatchObject({
      _id: shop.fabEventTypeId,
      name: "Fab Service",
      status: "Available",
      serviceCategory: {
        type: "FABRICATION",
        setupFeeCents: 15_000,
        timeRateCents: 30_000,
        unitName: "hour",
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
      },
    });
    expect(view.lines).toHaveLength(1);
    expect(view.lines[0]).toMatchObject({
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
    expect(view.lines[0]?.materials[0]).toMatchObject({
      materialId: shop.materialId,
      quantityMilli: 2000,
      unitPriceCents: 200,
      lineCostCents: 400,
      name: "PLA Blue",
      unit: "g",
      imageUrl: null,
    });
    expect(view.lines[0]?.materials[0]).not.toHaveProperty("costPerUnitCents");
    expect(view.resourceUsages).toHaveLength(1);
    expect(view.resourceUsages[0]).toMatchObject({
      _id: view.lines[0]?._id,
      lineId: view.lines[0]?._id,
      bookingId: created.bookingId,
      projectId: created.bookingId,
      service: shop.fabEventTypeId,
      itemId: "fab",
      resource: shop.resourceId,
      snapshot: { name: "Fab Service", costAtTime: 45_400, unit: "hour" },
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
    const usageMat = view.resourceUsages[0]?.materialsUsed[0];
    expect(usageMat).toMatchObject({
      materialId: shop.materialId,
      quantityMilli: 2000,
      amountUsed: 2,
      name: "PLA Blue",
      unit: "g",
      lineCostCents: 400,
      snapshot: { name: "PLA Blue", unit: "g", pricePerUnitCents: 200 },
    });
    expect(usageMat?.snapshot).not.toHaveProperty("costPerUnitCents");
    expect(view.files).toHaveLength(1);
    expect(view.files[0]).toMatchObject({
      fileId: f1.fileId,
      originalName: "design.png",
    });
    expect(view.resolvedFiles).toEqual(view.files);
    expect(view.receipt).toBeNull();
    expect(view.payments).toEqual([]);
    expect(view.conversationId).toBeTruthy();
    expect(view.threadId).toBeTruthy();
    expect(view.roomId).toBe(view.conversationId);

    const staffView = await b.details(ctx.tMaker, created.bookingId);
    expect(staffView.client.email).toBe("delivered+harley@resend.dev");
    expect(staffView.lines[0]?.materials[0]).toHaveProperty(
      "costPerUnitCents",
      100,
    );
    expect(
      staffView.resourceUsages[0]?.materialsUsed[0]?.snapshot,
    ).toHaveProperty("costPerUnitCents", 100);

    expect((await b.details(shop.dana.t, created.bookingId)).bookingId).toBe(
      created.bookingId,
    );
    await expect(b.details(shop.eve.t, created.bookingId)).rejects.toThrow(
      /not-owner-or-assignee/,
    );
    await expect(
      shop.eve.t.query(api.bookings.queries.getBookingConversation, {
        organizationId: orgId,
        bookingId: created.bookingId,
      }),
    ).rejects.toThrow(/not-owner-or-assignee/);

    expect(
      await shop.dana.t.query(api.bookings.queries.listAssignedBookingIds, {
        organizationId: orgId,
      }),
    ).toEqual([created.bookingId]);
    expect(
      await ctx.tMaker.query(api.bookings.queries.listAssignedBookingIds, {
        organizationId: orgId,
      }),
    ).toEqual([]);
    expect(
      await ctx.tHarley.query(api.bookings.queries.getBookingConversation, {
        organizationId: orgId,
        bookingId: created.bookingId,
      }),
    ).toEqual({ conversationId: view.conversationId, threadId: view.threadId });

    const messages = await ctx.t.run((c) =>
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
          m.content.startsWith("Booking created: Bike Bracket"),
      ),
    ).toBe(true);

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
    const b = await createBookingEnv("Lines Gap Lab");
    const { ctx, shop, orgId, start } = b;

    const created = await b.fab(ctx.tHarley, "Line job", start, {
      materials: [{ materialId: shop.materialId, quantityMilli: 2000 }],
    });
    await b.status(ctx.tMaker, created.bookingId, { makerId: shop.dana.id });
    await b.go(ctx.tMaker, created.bookingId, "approved");
    expect(await b.matStock()).toMatchObject({ currentStockMilli: 8000 });
    const line1 = (await b.lines(created.bookingId))[0];
    if (!line1) throw new Error("initial line missing");

    await b.throws(
      b.addLine(
        ctx.tHarley,
        created.bookingId,
        start + 2 * HOUR_MS,
        start + 3 * HOUR_MS,
      ),
      /insufficient-role/,
    );
    await b.throws(
      b.reprice(ctx.tHarley, created.bookingId, line1._id, 0, 0),
      /insufficient-role/,
    );

    const added = await b.addLine(
      ctx.tMaker,
      created.bookingId,
      start + 2 * HOUR_MS,
      start + 3.5 * HOUR_MS,
      { resourceId: shop.resourceId },
    );
    expect(added).toMatchObject({
      itemId: "fab",
      setupFeeCents: 15_000,
      timeCostCents: 45_000,
      lineTotalCents: 60_000,
      durationMinutes: 90,
      resourceId: shop.resourceId,
    });
    expect((await b.doc(created.bookingId))?.totalCents).toBe(105_400);

    const pastStart = Date.now() - 2 * HOUR_MS;
    await b.throws(
      b.addLine(ctx.tMaker, created.bookingId, pastStart, pastStart + HOUR_MS),
      /past/,
    );
    const pastLine = await b.addLine(
      ctx.tMaker,
      created.bookingId,
      pastStart,
      pastStart + HOUR_MS,
      { allowPastBooking: true },
    );
    await b.delLine(ctx.tMaker, created.bookingId, pastLine.lineId);
    expect((await b.doc(created.bookingId))?.totalCents).toBe(105_400);

    const updated = await b.updLine(
      ctx.tMaker,
      created.bookingId,
      added.lineId,
      start + 4 * HOUR_MS,
      start + 6 * HOUR_MS,
      null,
    );
    expect(updated).toMatchObject({
      startsAt: start + 4 * HOUR_MS,
      endsAt: start + 6 * HOUR_MS,
      timeCostCents: 60_000,
      lineTotalCents: 75_000,
    });
    expect(updated.resourceId).toBeUndefined();
    expect((await b.doc(created.bookingId))?.totalCents).toBe(45_400 + 75_000);

    const repriced = await b.reprice(
      ctx.tMaker,
      created.bookingId,
      line1._id,
      20_000,
      30_000,
      "hour",
      [{ materialId: shop.materialId, quantityMilli: 3000 }],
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
    expect(await b.matStock()).toMatchObject({ currentStockMilli: 7000 });

    await b.reprice(
      ctx.tMaker,
      created.bookingId,
      line1._id,
      20_000,
      30_000,
      "hour",
      [{ materialId: shop.materialId, quantityMilli: 1000 }],
    );
    expect(await b.matStock()).toMatchObject({ currentStockMilli: 9000 });

    await b.throws(
      b.reprice(
        ctx.tMaker,
        created.bookingId,
        line1._id,
        20_000,
        30_000,
        "hour",
        [{ materialId: shop.materialId, quantityMilli: 20_000 }],
      ),
      /Insufficient stock/,
    );
    const afterFail = await ctx.t.run(async (c) => ({
      materials: await c.db
        .query("bookingMaterials")
        .withIndex("by_line", (q) => q.eq("bookingLineId", line1._id))
        .collect(),
      booking: await c.db.get("bookings", created.bookingId),
    }));
    expect(afterFail.materials[0]?.quantityMilli).toBe(1000);
    expect(afterFail.booking?.totalCents).toBe(50_200 + 75_000);
    expect(await b.matStock()).toMatchObject({ currentStockMilli: 9000 });

    await b.throws(
      b.reprice(ctx.tMaker, created.bookingId, line1._id, 0, 0, "hour", [
        { materialId: shop.materialId, quantityMilli: 100 },
        { materialId: shop.materialId, quantityMilli: 200 },
      ]),
      /Duplicate material/,
    );
    await b.throws(
      b.reprice(ctx.tMaker, created.bookingId, line1._id, -1, 0),
      /non-negative/,
    );

    expect(
      await b.delLine(ctx.tMaker, created.bookingId, added.lineId),
    ).toEqual({
      deleted: true,
      totalCents: 50_200,
    });
    await b.delLine(ctx.tMaker, created.bookingId, line1._id);
    expect(await b.matStock()).toMatchObject({ currentStockMilli: 10_000 });
    expect((await b.doc(created.bookingId))?.totalCents).toBe(0);

    const second = await b.fab(
      ctx.tHarley,
      "Consumed job",
      start + 8 * HOUR_MS,
      {
        materials: [{ materialId: shop.materialId, quantityMilli: 2000 }],
      },
    );
    await b.status(ctx.tMaker, second.bookingId, { makerId: shop.dana.id });
    await b.go(ctx.tMaker, second.bookingId, "approved");
    await b.go(ctx.tMaker, second.bookingId, "completed");
    const secondLine = (await b.lines(second.bookingId))[0];
    if (!secondLine) throw new Error("second line missing");

    for (const op of [
      () =>
        b.reprice(
          ctx.tMaker,
          second.bookingId,
          secondLine._id,
          15_000,
          30_000,
          "hour",
          [{ materialId: shop.materialId, quantityMilli: 3000 }],
        ),
      () =>
        b.reprice(ctx.tMaker, second.bookingId, secondLine._id, 16_000, 30_000),
      () =>
        b.addLine(
          ctx.tMaker,
          second.bookingId,
          start + 10 * HOUR_MS,
          start + 11 * HOUR_MS,
        ),
      () =>
        b.updLine(
          ctx.tMaker,
          second.bookingId,
          secondLine._id,
          start + 9 * HOUR_MS,
          start + 10 * HOUR_MS,
        ),
      () => b.delLine(ctx.tMaker, second.bookingId, secondLine._id),
    ]) {
      await expect(op()).rejects.toThrow(/stock has been consumed/);
    }

    const audits = await auditActions(ctx.t, orgId);
    for (const action of [
      "bookingLine.added",
      "bookingLine.updated",
      "bookingLine.pricingUpdated",
      "bookingLine.deleted",
    ]) {
      expect(audits.some((a) => a.action === action)).toBe(true);
    }
    await flushScheduledFunctions(ctx.t);
  });
});

describe("Phase 7.2 bookings review regression fixes", () => {
  test("createBooking clientRequestId scoping, availability, resource capacity, quantity pricing", async () => {
    const b = await createBookingEnv("Create Guards Lab");
    const { ctx, shop, start } = b;
    const harleyId = await profileIdBySubject(ctx.t, "1");

    const { occurrenceId } = await b.occ(shop.flatEventTypeId, start);
    const first = await b.ticket(ctx.tHarley, "Idem booking", start, {
      occurrenceId,
      clientRequestId: "cb-idem-1",
    });
    expect(first.registrationStatus).toBe("registered");
    expect(
      await b.ticket(ctx.tHarley, "Idem booking", start, {
        occurrenceId,
        clientRequestId: "cb-idem-1",
      }),
    ).toMatchObject({
      bookingId: first.bookingId,
      totalCents: first.totalCents,
      registrationStatus: "registered",
      deduplicated: true,
    });

    const crossErr = await captureError(() =>
      b.ticket(shop.eve.t, "Collision", start, {
        occurrenceId,
        clientRequestId: "cb-idem-1",
      }),
    );
    const crossMessage =
      crossErr instanceof Error ? crossErr.message : String(crossErr);
    expect(crossMessage).toMatch(/already used by another booking/);
    expect(crossMessage).not.toContain(String(first.bookingId));

    await b.updFlat({ availability: "unavailable" });
    await expect(
      b.ticket(ctx.tHarley, "Unavailable", start + 2 * HOUR_MS),
    ).rejects.toThrow(/currently unavailable/);
    await b.updFlat({ availability: "available" });

    const { resourceId: singleResource } = await b.createQty1Res(
      "Single Booth",
      "room",
      "space",
      "capacity 1",
    );
    const firstUse = await b.fab(
      ctx.tHarley,
      "First resource use",
      start + 2 * HOUR_MS,
      {
        resourceId: singleResource,
      },
    );
    await b.go(ctx.tHarley, firstUse.bookingId, "cancelled");
    expect(
      (
        await b.fab(ctx.tHarley, "Reuse after cancel", start + 2 * HOUR_MS, {
          resourceId: singleResource,
        })
      ).bookingId,
    ).toBeTruthy();
    await expect(
      b.direct(ctx.tHarley, {
        kind: "service_job",
        eventTypeId: shop.fabEventTypeId,
        title: "Two overlapping lines",
        lines: [
          {
            itemId: "fab",
            startsAt: start + 4 * HOUR_MS,
            endsAt: start + 5 * HOUR_MS,
            resourceId: singleResource,
          },
          {
            itemId: "fab",
            startsAt: start + 4.5 * HOUR_MS,
            endsAt: start + 5.5 * HOUR_MS,
            resourceId: singleResource,
          },
        ],
      }),
    ).rejects.toThrow(/over capacity/);

    const qtyBooking = await b.fab(
      ctx.tHarley,
      "Quantity job",
      start + 6 * HOUR_MS,
      {
        quantity: 2,
        materials: [{ materialId: shop.materialId, quantityMilli: 2000 }],
      },
    );
    expect(qtyBooking.totalCents).toBe(90_400);
    const qtyLines = await b.lines(qtyBooking.bookingId);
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
    const b = await createBookingEnv("Material Image Lab");
    const { ctx, shop, orgId, start } = b;
    const harleyId = await profileIdBySubject(ctx.t, "1");

    const cleanFile = await insertCleanFile(
      ctx.t,
      ctx.makerId,
      "clean-mat.png",
      {
        organizationId: orgId,
      },
    );
    const pendingFile = await insertCleanFile(
      ctx.t,
      harleyId,
      "pending-mat.png",
      {
        organizationId: orgId,
        moderationStatus: "pending",
      },
    );
    const { materialId: cleanMatId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId: orgId,
        name: "Clean Material",
        category: "Filament",
        unit: "g",
        initialStockMilli: 5000,
        unitPriceCents: 100,
        imageFileId: cleanFile.fileId,
      },
    );
    const pendingMatId = await ctx.t.run((c) =>
      c.db.insert("catalogMaterials", {
        organizationId: orgId,
        name: "Pending Material",
        category: "Filament",
        unit: "g",
        currentStockMilli: 5000,
        unitPriceCents: 100,
        imageFileId: pendingFile.storageId,
      }),
    );
    const booking = await b.fab(ctx.tHarley, "Image job", start, {
      materials: [
        { materialId: cleanMatId, quantityMilli: 1000 },
        { materialId: pendingMatId, quantityMilli: 1000 },
      ],
    });
    const details = await b.details(ctx.tHarley, booking.bookingId);
    const byMat = new Map(
      details.lines[0]?.materials.map((m) => [m.materialId, m]),
    );
    expect(byMat.get(cleanMatId)?.imageUrl).toEqual(expect.any(String));
    expect(byMat.get(pendingMatId)?.imageUrl).toBeNull();
    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId: cleanFile.fileId,
      status: "pending",
    });
    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId: cleanFile.fileId,
      status: "flagged",
      categories: "violence",
    });
    expect(
      (
        await b.details(ctx.tHarley, booking.bookingId)
      ).lines[0]?.materials.find((m) => m.materialId === cleanMatId)?.imageUrl,
    ).toBeNull();

    await b.seedBulk(205, {
      participantProfileId: harleyId,
      kind: "event",
      status: "rejected",
      prefix: "Old rejected",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const targetPendingId = await ctx.t.run((c) =>
      c.db.insert("bookings", {
        organizationId: orgId,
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
    const list = (actor: TestActor, status?: Doc<"bookings">["status"]) =>
      actor.query(api.bookings.bookings.listBookings, {
        organizationId: orgId,
        ...(status ? { status } : {}),
      });
    const staffList = await list(ctx.tMaker);
    expect(staffList).toHaveLength(200);
    expect(staffList.some((row) => row._id === targetPendingId)).toBe(true);
    expect(staffList[0]?._id).toBe(targetPendingId);
    expect((await list(ctx.tMaker, "pending")).map((row) => row._id)).toContain(
      targetPendingId,
    );
    expect(await list(ctx.tMaker, "rejected")).toHaveLength(200);
    expect(await list(shop.eve.t)).toEqual([]);
    await flushScheduledFunctions(ctx.t);
  });

  test("createBookingFromService validates past/end/formResponses and scans beyond 500 bookings", async () => {
    const b = await createBookingEnv("Service Validation Lab");
    const { ctx, shop, orgId, start } = b;
    const harleyId = await profileIdBySubject(ctx.t, "1");

    await expect(
      b.fabSvc(
        ctx.tHarley,
        "Past job",
        Date.now() - 2 * HOUR_MS,
        Date.now() - HOUR_MS,
      ),
    ).rejects.toThrow(/past/);

    const { occurrenceId } = await b.occ(shop.flatEventTypeId, start);
    await expect(
      b.flatSvc(ctx.tHarley, "Mismatched end", start, start + 2 * HOUR_MS, {
        occurrenceId,
      }),
    ).rejects.toThrow(/end time does not match/);

    const { eventTypeId: formTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId: orgId,
        name: "Form Event",
        slug: "form-event",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId: shop.flatPriceBookId,
        formFields: [
          { key: "meal", label: "Meal", type: "text", required: true },
        ],
      },
    );
    const { occurrenceId: formOccId } = await b.occ(
      formTypeId,
      start + 2 * HOUR_MS,
    );
    const formBooking = await b.svc(
      ctx.tHarley,
      formTypeId,
      "Form booking",
      start + 2 * HOUR_MS,
      start + 3 * HOUR_MS,
      { occurrenceId: formOccId, formResponses: { meal: "veg" } },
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

    const { occurrenceId: formOcc2 } = await b.occ(
      formTypeId,
      start + 4 * HOUR_MS,
    );
    await expect(
      b.svc(
        ctx.tHarley,
        formTypeId,
        "Missing form",
        start + 4 * HOUR_MS,
        start + 5 * HOUR_MS,
        { occurrenceId: formOcc2 },
      ),
    ).rejects.toThrow(/Invalid registration form/);

    await b.seedBulk(505, {
      participantProfileId: harleyId,
      kind: "service_job",
      eventTypeId: shop.fabEventTypeId,
      status: "pending",
      prefix: "Old filler",
    });
    const conflict = await b.fab(
      ctx.tHarley,
      "Conflict booking",
      start + 6 * HOUR_MS,
    );
    await expect(
      b.fabSvc(
        shop.dana.t,
        "Overlap beyond cap",
        start + 6.5 * HOUR_MS,
        start + 7.5 * HOUR_MS,
      ),
    ).rejects.toThrow(/already booked/);
    await b.go(ctx.tHarley, conflict.bookingId, "cancelled");
    expect(
      (
        await b.fabSvc(
          shop.dana.t,
          "After cancel",
          start + 6.5 * HOUR_MS,
          start + 7.5 * HOUR_MS,
        )
      ).bookingId,
    ).toBeTruthy();
    await flushScheduledFunctions(ctx.t);
  });

  test("lifecycle: prepaid service job auto-pays on completion + maker guard roles", async () => {
    const b = await createBookingEnv("Lifecycle Rules Lab");
    const { ctx, shop, orgId, start } = b;
    const frank = await createExtraUser(
      ctx,
      "frank-staff",
      "Frank Staff",
      "delivered+frankstaff@resend.dev",
    );
    await addMember(ctx, orgId, frank.id, "staff");
    const alex = await createExtraUser(
      ctx,
      "alex-admin",
      "Alex Admin",
      "delivered+alexadmin@resend.dev",
    );
    await addMember(ctx, orgId, alex.id, "admin");

    const job = await b.fab(ctx.tHarley, "Prepaid job", start, {
      materials: [{ materialId: shop.materialId, quantityMilli: 2000 }],
    });
    await b.pay(job.bookingId, job.totalCents, "prepay-complete-1");
    await b.assign(job.bookingId);
    expect(
      (await b.status(ctx.tMaker, job.bookingId, { status: "Approved" })).to,
    ).toBe("approved");
    expect((await b.go(ctx.tMaker, job.bookingId, "completed")).to).toBe(
      "paid",
    );
    expect(await b.doc(job.bookingId)).toMatchObject({
      status: "paid",
      stockConsumed: true,
      totalPaidCents: job.totalCents,
    });

    const second = await b.fab(ctx.tHarley, "Guard job", start + 2 * HOUR_MS);
    await b.assign(second.bookingId);
    await expect(
      b.status(frank.t, second.bookingId, { status: "Approved" }),
    ).rejects.toThrow(/makerAssigned|guard-failed/);
    expect(
      (await b.status(shop.dana.t, second.bookingId, { status: "Approved" }))
        .to,
    ).toBe("approved");

    const third = await b.fab(
      ctx.tHarley,
      "Admin approval job",
      start + 4 * HOUR_MS,
    );
    await b.assign(third.bookingId);
    expect(
      (await b.status(alex.t, third.bookingId, { status: "Approved" })).to,
    ).toBe("approved");
    await flushScheduledFunctions(ctx.t);
  });

  test("booking lines respect quantity/flat pricing, terminal guards and paid floor", async () => {
    const b = await createBookingEnv("Line Rules Lab");
    const { ctx, start } = b;

    const qtyBooking = await b.fab(ctx.tHarley, "Qty line", start, {
      quantity: 2,
    });
    const qtyLine = (await b.lines(qtyBooking.bookingId))[0];
    if (!qtyLine) throw new Error("qty line missing");
    expect(qtyLine).toMatchObject({
      quantity: 2,
      setupFeeCents: 30_000,
      timeCostCents: 60_000,
      lineTotalCents: 90_000,
    });
    expect(
      await b.reprice(
        ctx.tMaker,
        qtyBooking.bookingId,
        qtyLine._id,
        10_000,
        20_000,
      ),
    ).toMatchObject({
      setupFeeCents: 20_000,
      timeCostCents: 40_000,
      lineTotalCents: 60_000,
      rateCents: 20_000,
    });
    expect(
      await b.updLine(
        ctx.tMaker,
        qtyBooking.bookingId,
        qtyLine._id,
        start,
        start + 2 * HOUR_MS,
      ),
    ).toMatchObject({
      durationMinutes: 120,
      setupFeeCents: 20_000,
      timeCostCents: 80_000,
      lineTotalCents: 100_000,
    });

    const flatBooking = await b.ticket(
      ctx.tHarley,
      "Flat line",
      start + 3 * HOUR_MS,
    );
    const flatLine = (await b.lines(flatBooking.bookingId))[0];
    if (!flatLine) throw new Error("flat line missing");
    expect(
      await b.reprice(
        ctx.tMaker,
        flatBooking.bookingId,
        flatLine._id,
        9_000,
        0,
        "unit",
      ),
    ).toMatchObject({
      setupFeeCents: 9_000,
      timeCostCents: 0,
      lineTotalCents: 9_000,
      rateCents: 0,
      unitName: "unit",
    });
    await b.throws(
      b.reprice(
        ctx.tMaker,
        flatBooking.bookingId,
        flatLine._id,
        9_000,
        0,
        "hour",
      ),
      /Flat booking lines cannot use a time unit/,
    );
    await b.throws(
      b.reprice(
        ctx.tMaker,
        flatBooking.bookingId,
        flatLine._id,
        9_000,
        1000,
        "unit",
      ),
      /Flat booking lines cannot have a time rate/,
    );

    const paidBooking = await b.fab(
      ctx.tHarley,
      "Paid floor",
      start + 5 * HOUR_MS,
    );
    await b.pay(paidBooking.bookingId, 10_000, "floor-payment-1");
    const paidLine = (await b.lines(paidBooking.bookingId))[0];
    if (!paidLine) throw new Error("paid line missing");
    await b.throws(
      b.reprice(ctx.tMaker, paidBooking.bookingId, paidLine._id, 0, 0),
      /less than the amount already paid/,
    );
    await b.throws(
      b.delLine(ctx.tMaker, paidBooking.bookingId, paidLine._id),
      /less than the amount already paid/,
    );

    const terminalBooking = await b.fab(
      ctx.tHarley,
      "Terminal line",
      start + 7 * HOUR_MS,
    );
    const terminalLine = (await b.lines(terminalBooking.bookingId))[0];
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
      for (const op of [
        () =>
          b.addLine(
            ctx.tMaker,
            terminalBooking.bookingId,
            start + 9 * HOUR_MS,
            start + 10 * HOUR_MS,
          ),
        () =>
          b.updLine(
            ctx.tMaker,
            terminalBooking.bookingId,
            terminalLine._id,
            start + 7.5 * HOUR_MS,
            start + 8.5 * HOUR_MS,
          ),
        () =>
          b.reprice(
            ctx.tMaker,
            terminalBooking.bookingId,
            terminalLine._id,
            1_000,
            1_000,
          ),
        () =>
          b.delLine(ctx.tMaker, terminalBooking.bookingId, terminalLine._id),
      ]) {
        await expect(op()).rejects.toThrow(/Cannot modify booking lines/);
      }
    }
    await flushScheduledFunctions(ctx.t);
  });

  test("outbox: reschedule updates only matching lines; cancellation notifies completed linked booking and survives removed actor", async () => {
    const b = await createBookingEnv("Outbox Edge Lab");
    const { ctx, shop, orgId, start } = b;
    const harleyId = await profileIdBySubject(ctx.t, "1");

    const { occurrenceId } = await b.occ(shop.flatEventTypeId, start);
    const booking = await b.ticket(ctx.tHarley, "Reschedule lines", start, {
      occurrenceId,
    });
    await ctx.t.run((c) =>
      c.db.insert("bookingLines", {
        organizationId: orgId,
        bookingId: booking.bookingId,
        itemId: "ticket",
        kind: "flat",
        description: "ticket",
        startsAt: start + 2 * HOUR_MS,
        endsAt: start + 3 * HOUR_MS,
        quantity: 1,
        setupFeeCents: 0,
        timeCostCents: 0,
        materialCostCents: 0,
        lineTotalCents: 0,
        rateCents: 0,
        unitName: "unit",
        durationMinutes: 60,
      }),
    );
    await b.outbox();
    const beforeTotal = (await b.doc(booking.bookingId))?.totalCents;
    const newStart = start + 4 * HOUR_MS;
    const newEnd = start + 6 * HOUR_MS;
    await ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
      organizationId: orgId,
      occurrenceId,
      startsAt: newStart,
      endsAt: newEnd,
    });
    expect((await b.outbox()).failed).toBe(0);
    const lines = await b.lines(booking.bookingId);
    expect(lines.find((l) => l.startsAt === newStart)).toMatchObject({
      endsAt: newEnd,
      durationMinutes: 120,
    });
    expect(lines.find((l) => l.startsAt === start + 2 * HOUR_MS)).toMatchObject(
      {
        startsAt: start + 2 * HOUR_MS,
        endsAt: start + 3 * HOUR_MS,
        durationMinutes: 60,
      },
    );
    expect((await b.doc(booking.bookingId))?.totalCents).toBe(beforeTotal);

    const { occurrenceId: completedOcc } = await b.occ(
      shop.flatEventTypeId,
      start + DAY_MS,
    );
    const completedBooking = await b.ticket(
      ctx.tHarley,
      "Completed seat",
      start + DAY_MS,
      { occurrenceId: completedOcc },
    );
    await b.go(ctx.tMaker, completedBooking.bookingId, "approved");
    await b.go(ctx.tMaker, completedBooking.bookingId, "completed");
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId: orgId,
      occurrenceId: completedOcc,
    });
    await b.outbox();
    const notifications = await ctx.t.run((c) =>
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
    expect((await b.doc(completedBooking.bookingId))?.status).toBe("completed");

    const { occurrenceId: removedActorOcc } = await b.occ(
      shop.flatEventTypeId,
      start + 2 * DAY_MS,
    );
    const pendingBooking = await b.ticket(
      ctx.tHarley,
      "Pending seat",
      start + 2 * DAY_MS,
      { occurrenceId: removedActorOcc },
    );
    await shop.dana.t.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId: orgId,
      occurrenceId: removedActorOcc,
    });
    const danaMembership = await ctx.t.run((c) =>
      c.db
        .query("memberships")
        .withIndex("by_org_user", (q) =>
          q.eq("organizationId", orgId).eq("userProfileId", shop.dana.id),
        )
        .first(),
    );
    if (!danaMembership) throw new Error("dana membership missing");
    await ctx.tMaker.mutation(api.identity.memberships.removeMember, {
      organizationId: orgId,
      membershipId: danaMembership._id,
    });
    expect((await b.outbox()).failed).toBe(0);
    expect((await b.doc(pendingBooking.bookingId))?.status).toBe("cancelled");
    await flushScheduledFunctions(ctx.t);
  });

  test("getBookedTimeSlots privacy, cancelled/rejected exclusion and >500 bookings/>200 lines caps", async () => {
    const b = await createBookingEnv("Availability Caps Lab");
    const { ctx, shop, start } = b;
    const harleyId = await profileIdBySubject(ctx.t, "1");

    const active = await b.ticket(ctx.tHarley, "Active slot", start);
    const cancelled = await b.ticket(
      ctx.tHarley,
      "Cancelled slot",
      start + HOUR_MS,
    );
    await b.go(ctx.tHarley, cancelled.bookingId, "cancelled");
    const rejected = await b.ticket(
      ctx.tHarley,
      "Rejected slot",
      start + 2 * HOUR_MS,
    );
    await b.go(ctx.tMaker, rejected.bookingId, "rejected");

    const getSlots = () =>
      ctx.t.query(api.bookings.availability.getBookedTimeSlots, {
        eventTypeId: shop.flatEventTypeId,
        date: start,
      });
    expect(
      (await getSlots()).map((s) => [s.startTime, s.endTime, s.source]),
    ).toEqual([[start, start + HOUR_MS, "bookingLine"]]);
    expect(active.bookingId).toBeTypeOf("string");

    for (const [visibility, expectedCount] of [
      ["private", 0],
      ["unlisted", 1],
      ["public", 1],
    ] as const) {
      await b.updFlat({ visibility });
      expect(await getSlots()).toHaveLength(expectedCount);
    }

    await b.seedBulk(505, {
      participantProfileId: harleyId,
      kind: "event",
      eventTypeId: shop.flatEventTypeId,
      status: "pending",
      prefix: "Old booking",
    });
    const capBooking = await b.ticket(
      ctx.tHarley,
      "Cap slot",
      start + 5 * HOUR_MS,
    );
    expect(
      (await getSlots()).some(
        (s) =>
          s.startTime === start + 5 * HOUR_MS &&
          s.endTime === start + 6 * HOUR_MS,
      ),
    ).toBe(true);
    expect(capBooking.bookingId).toBeTypeOf("string");
    await flushScheduledFunctions(ctx.t);
  });

  test("getBookedTimeSlots reads beyond the 200-line per-booking scan cap", async () => {
    const b = await createBookingEnv("Availability Line Cap Lab");
    const { ctx, shop, orgId, start } = b;
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const targetLineId = await ctx.t.run(async (c) => {
      const bookingId = await c.db.insert("bookings", {
        organizationId: orgId,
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
        const lineStart = start - 10 * DAY_MS + i * MINUTE_MS;
        await c.db.insert("bookingLines", {
          organizationId: orgId,
          bookingId,
          itemId: "ticket",
          description: "old line",
          startsAt: lineStart,
          endsAt: lineStart + MINUTE_MS,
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
        organizationId: orgId,
        bookingId,
        itemId: "ticket",
        description: "target line",
        startsAt: start + 7 * HOUR_MS,
        endsAt: start + 8 * HOUR_MS,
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
    const b = await createBookingEnv("Reactivation Guard Lab");
    const { ctx, shop, orgId, start } = b;
    const { resourceId: singleRes } = await b.createQty1Res(
      "Solo Laser",
      "laser",
      "machine",
    );
    const b1 = await b.ticket(ctx.tHarley, "B1", start, {
      kind: "resource_booking",
      resourceId: singleRes,
    });
    await b.go(shop.dana.t, b1.bookingId, "cancelled");
    await b.ticket(ctx.tHarley, "B2", start, {
      kind: "resource_booking",
      resourceId: singleRes,
    });
    await b.throws(b.go(shop.dana.t, b1.bookingId, "pending"), /over capacity/);

    const { resourceId: maintRes } = await b.createQty1Res(
      "Maint Laser",
      "laser",
      "machine",
    );
    const b3 = await b.ticket(ctx.tHarley, "B3", start + 2 * HOUR_MS, {
      kind: "resource_booking",
      resourceId: maintRes,
    });
    await b.go(shop.dana.t, b3.bookingId, "cancelled");
    await ctx.tMaker.mutation(api.catalog.resources.updateResource, {
      organizationId: orgId,
      resourceId: maintRes,
      status: "maintenance",
    });
    await b.throws(b.go(shop.dana.t, b3.bookingId, "pending"), /maintenance/);

    const sStart = start + 4 * HOUR_MS;
    const s1 = await b.fab(ctx.tHarley, "S1", sStart);
    await b.go(shop.dana.t, s1.bookingId, "cancelled");
    await b.fab(ctx.tHarley, "S2", sStart);
    await b.throws(
      b.go(shop.dana.t, s1.bookingId, "pending"),
      /already booked/,
    );

    await flushScheduledFunctions(ctx.t);
  });

  test("createBooking validates line.quantity and resource status even when occurrenceOwnsResource is true", async () => {
    const b = await createBookingEnv("Occurrence Resource Qty Lab");
    const { ctx, shop, start } = b;
    const end = start + HOUR_MS;

    const { resourceId: singleResId } = await b.createQty1Res(
      "Workshop Bench",
      "bench",
      "space",
    );
    const { occurrenceId } = await b.occ(shop.flatEventTypeId, start, end, {
      capacity: 5,
      resourceIds: [singleResId],
    });

    await b.throws(
      b.ticket(ctx.tHarley, "Excess qty", start, {
        occurrenceId,
        resourceId: singleResId,
        quantity: 5,
      }),
      /over capacity/,
    );

    await b.throws(
      b.direct(ctx.tHarley, {
        kind: "event",
        eventTypeId: shop.flatEventTypeId,
        occurrenceId,
        title: "Cumulative excess",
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
      /over capacity/,
    );

    expect(
      (
        await b.ticket(ctx.tHarley, "Valid single qty", start, {
          occurrenceId,
          resourceId: singleResId,
          quantity: 1,
        })
      ).bookingId,
    ).toBeTypeOf("string");

    await ctx.t.run((c) =>
      c.db.patch("catalogResources", singleResId, { status: "maintenance" }),
    );
    await b.throws(
      b.ticket(shop.eve.t, "Maintenance resource", start, {
        occurrenceId,
        resourceId: singleResId,
        quantity: 1,
      }),
      /maintenance/,
    );

    await flushScheduledFunctions(ctx.t);
  });

  test("createBookingFromService validates eventTypeResources capacity across services and persists resourceId on time lines", async () => {
    const b = await createBookingEnv("Cross Service Resource Lab");
    const { ctx, shop, orgId, start } = b;
    const end = start + HOUR_MS;

    const { resourceId: sharedPrinterId } = await b.createQty1Res(
      "Shared Resin Printer",
      "printer",
      "machine",
      "Shared across two services",
    );
    const { eventTypeId: secondFabId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId: orgId,
        name: "Fab Service Two",
        slug: "fab-service-two",
        description: "Second fabrication service",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId: shop.fabPriceBookId,
      },
    );
    for (const eventTypeId of [shop.fabEventTypeId, secondFabId]) {
      await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
        eventTypeId,
        resourceIds: [sharedPrinterId],
      });
    }

    const first = await b.fabSvc(ctx.tHarley, "Service A Print", start, end, {
      description: "Print A",
      pricing: "Default",
    });
    const lines = await b.lines(first.bookingId);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.resourceId).toBe(sharedPrinterId);

    await b.throws(
      b.svc(shop.eve.t, secondFabId, "Service B Print", start, end, {
        description: "Print B",
        pricing: "Default",
      }),
      /over capacity/,
    );
    await b.throws(
      b.ticket(shop.eve.t, "Direct Overlap", start, {
        kind: "resource_booking",
        resourceId: sharedPrinterId,
      }),
      /over capacity/,
    );

    const subMinuteStart = start + 3 * HOUR_MS;
    expect(
      (
        await b.fabSvc(
          ctx.tHarley,
          "Exact Ms Print",
          subMinuteStart,
          subMinuteStart + 100,
          { description: "Exact ms", pricing: "Default" },
        )
      ).totalCents,
    ).toBe(1);

    await flushScheduledFunctions(ctx.t);
  });
});
