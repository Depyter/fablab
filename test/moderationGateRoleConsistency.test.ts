import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import { setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Fixtures below create benign text; moderation visibility is controlled by
// patching moderationStatus directly so all strict gate states are exercised.
enableUnmoderatedTextForTests();

const HOUR = 3_600_000;
const DAY = 86_400_000;

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

const STRICT_HIDDEN_STATUSES = [
  undefined,
  "pending",
  "flagged",
  "failed",
] as const;
const ALL_GATE_STATUSES = [...STRICT_HIDDEN_STATUSES, "clean"] as const;

function nextMonday9am(): number {
  const today = startOfDayWithOffset(Date.now(), 480);
  const dow = weekdayWithOffset(today, 480);
  const diff = (1 - dow + 7) % 7;
  let candidate = today + diff * DAY + 9 * HOUR;
  if (candidate <= Date.now()) candidate += 7 * DAY;
  return candidate;
}

async function createOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function addMember(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
  role: "owner" | "admin" | "staff" | "member" = "member",
): Promise<void> {
  await ctx.t.run((c) =>
    c.db.insert("memberships", {
      organizationId,
      userProfileId,
      role,
      status: "active",
    }),
  );
}

async function createEventType(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  args: {
    name: string;
    slug: string;
    priceBookId?: Id<"priceBooks">;
  },
): Promise<Id<"eventTypes">> {
  const { eventTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: args.name,
      slug: args.slug,
      description: "x",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      ...(args.priceBookId !== undefined
        ? { priceBookId: args.priceBookId }
        : {}),
    },
  );
  return eventTypeId;
}

describe("strict moderation gate parity", () => {
  test("createBooking hides undefined/pending/flagged/failed and allows clean on event type + occurrence paths", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Strict Booking Gate Lab");
    await addMember(ctx, organizationId, ctx.harleyId);
    const eventTypeId = await createEventType(ctx, organizationId, {
      name: "Gate Booking Event",
      slug: "gate-booking-event",
    });
    const start = nextMonday9am();
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start,
        endsAt: start + HOUR,
      },
    );

    const callCreateBooking = (args: {
      eventTypeId?: Id<"eventTypes">;
      occurrenceId?: Id<"occurrences">;
      title: string;
    }) =>
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "event",
        title: args.title,
        description: "x",
        lines: [],
        ...(args.eventTypeId !== undefined
          ? { eventTypeId: args.eventTypeId }
          : {}),
        ...(args.occurrenceId !== undefined
          ? { occurrenceId: args.occurrenceId }
          : {}),
      });

    for (const status of STRICT_HIDDEN_STATUSES) {
      await ctx.t.run((c) =>
        c.db.patch("eventTypes", eventTypeId, { moderationStatus: status }),
      );
      await expect(
        callCreateBooking({ eventTypeId, title: `hidden-${String(status)}` }),
      ).rejects.toThrow(/Event type is not available/);
      await expect(
        callCreateBooking({
          occurrenceId,
          title: `hidden-occurrence-${String(status)}`,
        }),
      ).rejects.toThrow(/Event type is not available/);
    }

    await ctx.t.run((c) =>
      c.db.patch("eventTypes", eventTypeId, { moderationStatus: "clean" }),
    );
    await expect(
      callCreateBooking({ eventTypeId, title: "clean-direct" }),
    ).resolves.toMatchObject({ bookingId: expect.any(String) });
    await expect(
      callCreateBooking({ occurrenceId, title: "clean-occurrence" }),
    ).resolves.toMatchObject({ bookingId: expect.any(String) });
  });

  test("createBookingFromService rejects undefined/pending/flagged/failed event types and allows clean", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Strict Service Gate Lab");
    await addMember(ctx, organizationId, ctx.harleyId);
    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId, name: "Service Gate Book", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId,
      priceBookId,
      itemId: "fab",
      kind: "time",
      setupFeeCents: 10_000,
      timeRateCents: 20_000,
      unitName: "hour",
    });
    const eventTypeId = await createEventType(ctx, organizationId, {
      name: "Gate Service Event",
      slug: "gate-service-event",
      priceBookId,
    });
    const start = nextMonday9am();
    const callService = (
      actor: Ctx["tHarley"] | Ctx["tMaker"],
      label: string,
    ) =>
      actor.mutation(api.bookings.bookings.createBookingFromService, {
        organizationId,
        eventTypeId,
        name: `Service ${label}`,
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        booking: { startTime: start, endTime: start + HOUR },
      });

    // Use Harley for hidden attempts (4 calls) and Maker for the clean call to
    // stay comfortably inside the fixed-window createServiceBooking quota.
    for (const status of STRICT_HIDDEN_STATUSES) {
      await ctx.t.run((c) =>
        c.db.patch("eventTypes", eventTypeId, { moderationStatus: status }),
      );
      await expect(callService(ctx.tHarley, String(status))).rejects.toThrow(
        /Event type is not available/,
      );
    }

    await ctx.t.run((c) =>
      c.db.patch("eventTypes", eventTypeId, { moderationStatus: "clean" }),
    );
    await expect(callService(ctx.tMaker, "clean")).resolves.toMatchObject({
      bookingId: expect.any(String),
    });
  });

  test("workshop events hide undefined/pending/flagged/failed event types/resource/material names from members", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Strict Workshop Gate Lab");
    await addMember(ctx, organizationId, ctx.harleyId);
    const { resourceId } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: "Gate Resource",
        category: "room",
        type: "space",
        description: "x",
        quantityTotal: 1,
      },
    );
    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Gate Material",
        category: "Material",
        unit: "kg",
        initialStockMilli: 1000,
      },
    );
    const eventTypeId = await createEventType(ctx, organizationId, {
      name: "Gate Workshop",
      slug: "gate-workshop",
    });
    const start = nextMonday9am();
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start,
        endsAt: start + HOUR,
        resourceIds: [resourceId],
        materialIds: [materialId],
      },
    );

    const memberView = async () => {
      const result = await ctx.tHarley.query(
        api.events.workshopEvents.listWorkshopEvents,
        { organizationId, status: "all" },
      );
      return [...result.upcoming, ...result.past].find(
        (row) => row.sessionId === occurrenceId,
      );
    };

    for (const status of STRICT_HIDDEN_STATUSES) {
      await ctx.t.run((c) =>
        c.db.patch("eventTypes", eventTypeId, { moderationStatus: status }),
      );
      expect(await memberView(), String(status)).toBeUndefined();
    }
    await ctx.t.run((c) =>
      c.db.patch("eventTypes", eventTypeId, { moderationStatus: "clean" }),
    );
    expect(await memberView()).toBeDefined();

    for (const status of ALL_GATE_STATUSES) {
      await ctx.t.run(async (c) => {
        await c.db.patch("catalogResources", resourceId, {
          moderationStatus: status,
        });
        await c.db.patch("catalogMaterials", materialId, {
          moderationStatus: status,
        });
      });
      const view = await memberView();
      expect(view, String(status)).toBeDefined();
      if (status === "clean") {
        expect(view?.resources).toEqual([
          { _id: resourceId, name: "Gate Resource" },
        ]);
        expect(view?.availableMaterials).toEqual([
          { _id: materialId, name: "Gate Material" },
        ]);
      } else {
        expect(view?.resources).toEqual([]);
        expect(view?.availableMaterials).toEqual([]);
      }
    }
  });

  test("public discovery hides undefined/pending/flagged/failed event types/resources/materials and allows clean", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Strict Discovery Gate Lab");
    await addMember(ctx, organizationId, ctx.harleyId);
    const orgSlug = await ctx.t.run(async (c) => {
      const org = await c.db.get("organizations", organizationId);
      if (!org) throw new Error("org missing");
      return org.slug;
    });
    const { resourceId } = await ctx.tMaker.mutation(
      api.catalog.resources.createResource,
      {
        organizationId,
        name: "Gate Studio",
        category: "room",
        type: "space",
        description: "x",
        quantityTotal: 1,
      },
    );
    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Gate Clay",
        category: "Material",
        unit: "kg",
        initialStockMilli: 1000,
      },
    );
    const eventTypeId = await createEventType(ctx, organizationId, {
      name: "Gate Public Event",
      slug: "gate-public-event",
    });
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      organizationId,
      eventTypeId,
      resourceIds: [resourceId],
    });
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
      organizationId,
      eventTypeId,
      materialIds: [materialId],
    });
    const start = nextMonday9am();
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start,
        endsAt: start + HOUR,
        resourceIds: [resourceId],
        materialIds: [materialId],
      },
    );

    for (const status of ALL_GATE_STATUSES) {
      await ctx.t.run((c) =>
        c.db.patch("eventTypes", eventTypeId, { moderationStatus: status }),
      );
      const orgDto = await ctx.t.query(
        api.publishing.discovery.getPublicOrganization,
        { orgSlug },
      );
      const listed = await ctx.t.query(
        api.publishing.discovery.listPublicEventTypes,
        { orgSlug },
      );
      const detail = await ctx.t.query(
        api.publishing.discovery.getPublicEventType,
        { orgSlug, slug: "gate-public-event" },
      );
      const occurrences = await ctx.t.query(
        api.publishing.discovery.listPublicOccurrences,
        { orgSlug, eventTypeId },
      );
      if (status === "clean") {
        expect(orgDto?.publicEventTypeCount).toBe(1);
        expect(listed.map((row) => row._id)).toEqual([eventTypeId]);
        expect(detail?._id).toBe(eventTypeId);
        expect(occurrences.map((row) => row._id)).toEqual([occurrenceId]);
        const ical = await ctx.t.query(
          api.publishing.discovery.getPublicEventIcal,
          { orgSlug },
        );
        expect(ical.ics).toContain("BEGIN:VEVENT");
        const singleIcal = await ctx.t.query(
          api.publishing.discovery.getPublicEventIcal,
          { orgSlug, eventTypeSlug: "gate-public-event" },
        );
        expect(singleIcal.ics).toContain("BEGIN:VEVENT");
      } else {
        expect(orgDto?.publicEventTypeCount).toBe(0);
        expect(listed).toEqual([]);
        expect(detail).toBeNull();
        expect(occurrences).toEqual([]);
        const ical = await ctx.t.query(
          api.publishing.discovery.getPublicEventIcal,
          { orgSlug },
        );
        expect(ical.ics).not.toContain("BEGIN:VEVENT");
        await expect(
          ctx.t.query(api.publishing.discovery.getPublicEventIcal, {
            orgSlug,
            eventTypeSlug: "gate-public-event",
          }),
        ).rejects.toThrow(/Event type not found/);
      }
    }

    for (const status of ALL_GATE_STATUSES) {
      await ctx.t.run(async (c) => {
        await c.db.patch("catalogResources", resourceId, {
          moderationStatus: status,
        });
        await c.db.patch("catalogMaterials", materialId, {
          moderationStatus: status,
        });
      });
      const publicDetail = await ctx.t.query(
        api.publishing.discovery.getPublicEventType,
        { orgSlug, slug: "gate-public-event" },
      );
      if (status === "clean") {
        expect(publicDetail?.resources.map((row) => row._id)).toEqual([
          resourceId,
        ]);
        expect(publicDetail?.materials.map((row) => row._id)).toEqual([
          materialId,
        ]);
      } else {
        expect(publicDetail?.resources).toEqual([]);
        expect(publicDetail?.materials).toEqual([]);
      }
    }
  });
});

describe("legacy registration bookingId adoption", () => {
  test("reserve adopts legacy active registration on return and pendingApproval approval", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Legacy Adoption Lab");
    await addMember(ctx, organizationId, ctx.harleyId);
    const eventTypeId = await createEventType(ctx, organizationId, {
      name: "Adoption Event",
      slug: "adoption-event",
    });
    const start = nextMonday9am();

    const setupLegacyScenario = async (
      startsAt: number,
      status: "registered" | "pendingApproval",
    ) => {
      const { occurrenceId } = await ctx.tMaker.mutation(
        api.events.occurrences.createOccurrence,
        {
          organizationId,
          eventTypeId,
          startsAt,
          endsAt: startsAt + HOUR,
        },
      );
      const { bookingId } = await ctx.tHarley.mutation(
        api.bookings.bookings.createBooking,
        {
          organizationId,
          kind: "event",
          eventTypeId,
          title: `Legacy ${status}`,
          description: "x",
          lines: [],
        },
      );
      await ctx.t.run((c) =>
        c.db.patch("bookings", bookingId, { occurrenceId }),
      );
      const registrationId = await ctx.t.run((c) =>
        c.db.insert("registrations", {
          organizationId,
          occurrenceId,
          eventTypeId,
          participantProfileId: ctx.harleyId,
          status,
        }),
      );
      return { occurrenceId, bookingId, registrationId };
    };

    const returned = await setupLegacyScenario(start, "registered");
    const approval = await setupLegacyScenario(start + HOUR, "pendingApproval");

    const returnedTransition = await ctx.tMaker.mutation(
      api.bookings.bookings.transitionBookingStatus,
      { organizationId, bookingId: returned.bookingId, to: "approved" },
    );
    expect(returnedTransition.registrationStatus).toBe("registered");
    const returnedReg = await ctx.t.run((c) =>
      c.db.get("registrations", returned.registrationId),
    );
    expect(returnedReg).toMatchObject({
      bookingId: returned.bookingId,
      status: "registered",
    });

    const approvalTransition = await ctx.tMaker.mutation(
      api.bookings.bookings.transitionBookingStatus,
      { organizationId, bookingId: approval.bookingId, to: "approved" },
    );
    expect(approvalTransition.registrationStatus).toBe("registered");
    const approvalReg = await ctx.t.run((c) =>
      c.db.get("registrations", approval.registrationId),
    );
    expect(approvalReg).toMatchObject({
      bookingId: approval.bookingId,
      status: "registered",
    });
  });
});

describe("moderation gate role consistency", () => {
  test("platform admin member gets staff-tier booking reads/edits/private access and org-admin maker guard", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Role Consistency Lab");
    await addMember(ctx, organizationId, ctx.harleyId, "member");
    await addMember(ctx, organizationId, ctx.aeraId, "member");
    const eventTypeId = await createEventType(ctx, organizationId, {
      name: "Role Event",
      slug: "role-event",
    });
    const { bookingId } = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "service_job",
        eventTypeId,
        title: "Role booking",
        description: "x",
        lines: [],
      },
    );
    await ctx.t.run((c) =>
      c.db.patch("bookings", bookingId, { moderationStatus: "pending" }),
    );

    const adminView = await ctx.tAera.query(api.bookings.bookings.getBooking, {
      organizationId,
      bookingId,
    });
    expect(adminView.moderationStatus).toBe("pending");
    const memberView = await ctx.tHarley.query(
      api.bookings.bookings.getBooking,
      { organizationId, bookingId },
    );
    expect(memberView).not.toHaveProperty("moderationStatus");
    const adminList = await ctx.tAera.query(
      api.bookings.bookings.listBookings,
      { organizationId },
    );
    expect(adminList.map((row) => row._id)).toContain(bookingId);

    await ctx.tAera.mutation(api.bookings.bookings.updateBookingDetails, {
      organizationId,
      bookingId,
      title: "Platform admin edited",
    });
    const edited = await ctx.t.run((c) => c.db.get("bookings", bookingId));
    expect(edited?.title).toBe("Platform admin edited");

    await ctx.tAera.mutation(api.bookings.bookings.assignStaff, {
      organizationId,
      bookingId,
      staffProfileId: ctx.makerId,
    });
    const approved = await ctx.tAera.mutation(
      api.bookings.bookings.updateBookingStatus,
      { organizationId, bookingId, status: "approved" },
    );
    expect(approved.to).toBe("approved");

    await ctx.t.run((c) =>
      c.db.patch("eventTypes", eventTypeId, { visibility: "private" }),
    );
    await expect(
      ctx.tAera.mutation(api.bookings.bookings.createBooking, {
        organizationId,
        kind: "service_job",
        eventTypeId,
        title: "Platform private booking",
        description: "x",
        lines: [],
      }),
    ).resolves.toMatchObject({ bookingId: expect.any(String) });
  });
});
