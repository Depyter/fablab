import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  addMember,
  createEventType,
  createOrg,
  HOUR_MS,
  nextMonday9am,
} from "./fixtures";
import { setupUsers, type TestActor, type TestSetup } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Moderation visibility is controlled by patching moderationStatus directly.
enableUnmoderatedTextForTests();

const STRICT_HIDDEN_STATUSES = [
  undefined,
  "pending",
  "flagged",
  "failed",
] as const;
const ALL_GATE_STATUSES = [...STRICT_HIDDEN_STATUSES, "clean"] as const;
type GateStatus = (typeof ALL_GATE_STATUSES)[number];
type OrgId = Id<"organizations">;

const throws = (p: Promise<unknown>, rx: RegExp) =>
  expect(p).rejects.toThrow(rx);

const patchMod = (
  ctx: TestSetup,
  table: "eventTypes" | "catalogResources" | "catalogMaterials" | "bookings",
  id: Id<"eventTypes" | "catalogResources" | "catalogMaterials" | "bookings">,
  moderationStatus: GateStatus,
) => {
  switch (table) {
    case "eventTypes":
      return ctx.t.run((c) =>
        c.db.patch("eventTypes", id as Id<"eventTypes">, { moderationStatus }),
      );
    case "catalogResources":
      return ctx.t.run((c) =>
        c.db.patch("catalogResources", id as Id<"catalogResources">, {
          moderationStatus,
        }),
      );
    case "catalogMaterials":
      return ctx.t.run((c) =>
        c.db.patch("catalogMaterials", id as Id<"catalogMaterials">, {
          moderationStatus,
        }),
      );
    case "bookings":
      return ctx.t.run((c) =>
        c.db.patch("bookings", id as Id<"bookings">, { moderationStatus }),
      );
  }
};

const createOcc = (
  ctx: TestSetup,
  org: OrgId,
  eventTypeId: Id<"eventTypes">,
  startsAt: number,
  extra?: {
    resourceIds?: Array<Id<"catalogResources">>;
    materialIds?: Array<Id<"catalogMaterials">>;
  },
) =>
  ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
    organizationId: org,
    eventTypeId,
    startsAt,
    endsAt: startsAt + HOUR_MS,
    ...extra,
  });

const mkResAndMat = async (
  ctx: TestSetup,
  org: OrgId,
  resName: string,
  matName: string,
) => {
  const { resourceId } = await ctx.tMaker.mutation(
    api.catalog.resources.createResource,
    {
      organizationId: org,
      name: resName,
      category: "room",
      type: "space",
      description: "x",
      quantityTotal: 1,
    },
  );
  const { materialId } = await ctx.tMaker.mutation(
    api.catalog.materials.createMaterial,
    {
      organizationId: org,
      name: matName,
      category: "Material",
      unit: "kg",
      initialStockMilli: 1000,
    },
  );
  return { resourceId, materialId };
};

describe("strict moderation gate parity", () => {
  test("createBooking hides undefined/pending/flagged/failed and allows clean on event type + occurrence paths", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Strict Booking Gate Lab");
    await addMember(ctx, org, ctx.harleyId);
    const et = await createEventType(ctx, org, {
      name: "Gate Booking Event",
      slug: "gate-booking-event",
    });
    const { occurrenceId: occ } = await createOcc(
      ctx,
      org,
      et,
      nextMonday9am(),
    );
    const callBooking = (args: {
      eventTypeId?: Id<"eventTypes">;
      occurrenceId?: Id<"occurrences">;
      title: string;
    }) =>
      ctx.tHarley.mutation(api.bookings.bookings.createBooking, {
        organizationId: org,
        kind: "event",
        description: "x",
        lines: [],
        ...args,
      });

    for (const status of STRICT_HIDDEN_STATUSES) {
      await patchMod(ctx, "eventTypes", et, status);
      await throws(
        callBooking({ eventTypeId: et, title: `hidden-${String(status)}` }),
        /Event type is not available/,
      );
      await throws(
        callBooking({
          occurrenceId: occ,
          title: `hidden-occurrence-${String(status)}`,
        }),
        /Event type is not available/,
      );
    }

    await patchMod(ctx, "eventTypes", et, "clean");
    for (const args of [
      { eventTypeId: et, title: "clean-direct" },
      { occurrenceId: occ, title: "clean-occurrence" },
    ]) {
      await expect(callBooking(args)).resolves.toMatchObject({
        bookingId: expect.any(String),
      });
    }
  });

  test("createBookingFromService rejects undefined/pending/flagged/failed event types and allows clean", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Strict Service Gate Lab");
    await addMember(ctx, org, ctx.harleyId);
    const { priceBookId } = await ctx.tMaker.mutation(
      api.catalog.priceBooks.createPriceBook,
      { organizationId: org, name: "Service Gate Book", currency: "PHP" },
    );
    await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
      organizationId: org,
      priceBookId,
      itemId: "fab",
      kind: "time",
      setupFeeCents: 10_000,
      timeRateCents: 20_000,
      unitName: "hour",
    });
    const et = await createEventType(ctx, org, {
      name: "Gate Service Event",
      slug: "gate-service-event",
      priceBookId,
    });
    const start = nextMonday9am();
    const callService = (actor: TestActor, label: string) =>
      actor.mutation(api.bookings.bookings.createBookingFromService, {
        organizationId: org,
        eventTypeId: et,
        name: `Service ${label}`,
        description: "x",
        notes: "",
        fulfillmentMode: "self-service",
        material: "provide-own",
        pricing: "",
        booking: { startTime: start, endTime: start + HOUR_MS },
      });

    for (const status of STRICT_HIDDEN_STATUSES) {
      await patchMod(ctx, "eventTypes", et, status);
      await throws(
        callService(ctx.tHarley, String(status)),
        /Event type is not available/,
      );
    }

    await patchMod(ctx, "eventTypes", et, "clean");
    await expect(callService(ctx.tMaker, "clean")).resolves.toMatchObject({
      bookingId: expect.any(String),
    });
  });

  test("workshop events hide undefined/pending/flagged/failed event types/resource/material names from members", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Strict Workshop Gate Lab");
    await addMember(ctx, org, ctx.harleyId);
    const { resourceId, materialId } = await mkResAndMat(
      ctx,
      org,
      "Gate Resource",
      "Gate Material",
    );
    const et = await createEventType(ctx, org, {
      name: "Gate Workshop",
      slug: "gate-workshop",
    });
    const { occurrenceId } = await createOcc(ctx, org, et, nextMonday9am(), {
      resourceIds: [resourceId],
      materialIds: [materialId],
    });
    const memberView = async () => {
      const res = await ctx.tHarley.query(
        api.events.workshopEvents.listWorkshopEvents,
        { organizationId: org, status: "all" },
      );
      return [...res.upcoming, ...res.past].find(
        (row) => row.sessionId === occurrenceId,
      );
    };

    for (const status of STRICT_HIDDEN_STATUSES) {
      await patchMod(ctx, "eventTypes", et, status);
      expect(await memberView(), String(status)).toBeUndefined();
    }
    await patchMod(ctx, "eventTypes", et, "clean");
    expect(await memberView()).toBeDefined();

    for (const status of ALL_GATE_STATUSES) {
      await patchMod(ctx, "catalogResources", resourceId, status);
      await patchMod(ctx, "catalogMaterials", materialId, status);
      const view = await memberView();
      expect(view, String(status)).toBeDefined();
      expect(view?.resources).toEqual(
        status === "clean" ? [{ _id: resourceId, name: "Gate Resource" }] : [],
      );
      expect(view?.availableMaterials).toEqual(
        status === "clean" ? [{ _id: materialId, name: "Gate Material" }] : [],
      );
    }
  });

  test("public discovery hides undefined/pending/flagged/failed event types/resources/materials and allows clean", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Strict Discovery Gate Lab");
    await addMember(ctx, org, ctx.harleyId);
    const orgSlug = await ctx.t.run(async (c) => {
      const row = await c.db.get("organizations", org);
      if (!row) throw new Error("org missing");
      return row.slug;
    });
    const { resourceId, materialId } = await mkResAndMat(
      ctx,
      org,
      "Gate Studio",
      "Gate Clay",
    );
    const et = await createEventType(ctx, org, {
      name: "Gate Public Event",
      slug: "gate-public-event",
    });
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
      organizationId: org,
      eventTypeId: et,
      resourceIds: [resourceId],
    });
    await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
      organizationId: org,
      eventTypeId: et,
      materialIds: [materialId],
    });
    const { occurrenceId } = await createOcc(ctx, org, et, nextMonday9am(), {
      resourceIds: [resourceId],
      materialIds: [materialId],
    });

    const d = api.publishing.discovery;
    void d;
    const oq = { orgSlug };
    const etQ = { orgSlug, slug: "gate-public-event" };
    for (const status of ALL_GATE_STATUSES) {
      await patchMod(ctx, "eventTypes", et, status);
      const [orgDto, listed, detail, occs, ical] = await Promise.all([
        ctx.t.query(api.publishing.discovery.getPublicOrganization, oq),
        ctx.t.query(api.publishing.discovery.listPublicEventTypes, oq),
        ctx.t.query(api.publishing.discovery.getPublicEventType, etQ),
        ctx.t.query(api.publishing.discovery.listPublicOccurrences, {
          orgSlug,
          eventTypeId: et,
        }),
        ctx.t.query(api.publishing.discovery.getPublicEventIcal, oq),
      ]);
      const bySlug = () =>
        ctx.t.query(api.publishing.discovery.getPublicEventIcal, {
          orgSlug,
          eventTypeSlug: "gate-public-event",
        });
      if (status === "clean") {
        expect(orgDto?.publicEventTypeCount).toBe(1);
        expect(listed.map((r) => r._id)).toEqual([et]);
        expect(detail?._id).toBe(et);
        expect(occs.map((r) => r._id)).toEqual([occurrenceId]);
        expect(ical.ics).toContain("BEGIN:VEVENT");
        expect((await bySlug()).ics).toContain("BEGIN:VEVENT");
      } else {
        expect(orgDto?.publicEventTypeCount).toBe(0);
        expect(listed).toEqual([]);
        expect(detail).toBeNull();
        expect(occs).toEqual([]);
        expect(ical.ics).not.toContain("BEGIN:VEVENT");
        await throws(bySlug(), /Event type not found/);
      }
    }

    for (const status of ALL_GATE_STATUSES) {
      await patchMod(ctx, "catalogResources", resourceId, status);
      await patchMod(ctx, "catalogMaterials", materialId, status);
      const detail = await ctx.t.query(
        api.publishing.discovery.getPublicEventType,
        etQ,
      );
      expect(detail?.resources.map((r) => r._id)).toEqual(
        status === "clean" ? [resourceId] : [],
      );
      expect(detail?.materials.map((r) => r._id)).toEqual(
        status === "clean" ? [materialId] : [],
      );
    }
  });
});

describe("legacy registration bookingId adoption", () => {
  test("reserve adopts legacy active registration on return and pendingApproval approval", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Legacy Adoption Lab");
    await addMember(ctx, org, ctx.harleyId);
    const et = await createEventType(ctx, org, {
      name: "Adoption Event",
      slug: "adoption-event",
    });
    const start = nextMonday9am();

    for (const [offset, status] of [
      [0, "registered"],
      [HOUR_MS, "pendingApproval"],
    ] as const) {
      const { occurrenceId } = await createOcc(ctx, org, et, start + offset);
      const { bookingId } = await ctx.tHarley.mutation(
        api.bookings.bookings.createBooking,
        {
          organizationId: org,
          kind: "event",
          eventTypeId: et,
          title: `Legacy ${status}`,
          description: "x",
          lines: [],
        },
      );
      await ctx.t.run((c) =>
        c.db.patch("bookings", bookingId, { occurrenceId }),
      );
      const regId = await ctx.t.run((c) =>
        c.db.insert("registrations", {
          organizationId: org,
          occurrenceId,
          eventTypeId: et,
          participantProfileId: ctx.harleyId,
          status,
        }),
      );
      const transition = await ctx.tMaker.mutation(
        api.bookings.bookings.transitionBookingStatus,
        { organizationId: org, bookingId, to: "approved" },
      );
      expect(transition.registrationStatus).toBe("registered");
      expect(
        await ctx.t.run((c) => c.db.get("registrations", regId)),
      ).toMatchObject({ bookingId, status: "registered" });
    }
  });
});

describe("moderation gate role consistency", () => {
  test("platform admin member gets staff-tier booking reads/edits/private access and org-admin maker guard", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Role Consistency Lab");
    await addMember(ctx, org, ctx.harleyId, "member");
    await addMember(ctx, org, ctx.aeraId, "member");
    const et = await createEventType(ctx, org, {
      name: "Role Event",
      slug: "role-event",
    });
    const { bookingId } = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: org,
        kind: "service_job",
        eventTypeId: et,
        title: "Role booking",
        description: "x",
        lines: [],
      },
    );
    await patchMod(ctx, "bookings", bookingId, "pending");

    const ob = { organizationId: org, bookingId };
    expect(
      (await ctx.tAera.query(api.bookings.bookings.getBooking, ob))
        .moderationStatus,
    ).toBe("pending");
    expect(
      await ctx.tHarley.query(api.bookings.bookings.getBooking, ob),
    ).not.toHaveProperty("moderationStatus");
    expect(
      (
        await ctx.tAera.query(api.bookings.bookings.listBookings, {
          organizationId: org,
        })
      ).map((r) => r._id),
    ).toContain(bookingId);

    await ctx.tAera.mutation(api.bookings.bookings.updateBookingDetails, {
      ...ob,
      title: "Platform admin edited",
    });
    expect(
      (await ctx.t.run((c) => c.db.get("bookings", bookingId)))?.title,
    ).toBe("Platform admin edited");

    await ctx.tAera.mutation(api.bookings.bookings.assignStaff, {
      ...ob,
      staffProfileId: ctx.makerId,
    });
    expect(
      (
        await ctx.tAera.mutation(api.bookings.bookings.updateBookingStatus, {
          ...ob,
          status: "approved",
        })
      ).to,
    ).toBe("approved");

    await ctx.t.run((c) =>
      c.db.patch("eventTypes", et, { visibility: "private" }),
    );
    await expect(
      ctx.tAera.mutation(api.bookings.bookings.createBooking, {
        organizationId: org,
        kind: "service_job",
        eventTypeId: et,
        title: "Platform private booking",
        description: "x",
        lines: [],
      }),
    ).resolves.toMatchObject({ bookingId: expect.any(String) });
  });
});
