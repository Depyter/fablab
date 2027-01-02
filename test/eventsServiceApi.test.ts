import { describe, expect, test } from "vitest";
import type { Doc, Id } from "../convex/_generated/dataModel";
import * as eventsService from "../convex/events/service";
import {
  applyEventTypeModerationState,
  clearEventTypeModerationTaskReference,
  getEventTypeBySlug,
  getEventTypeBySlugRaw,
  getEventTypeModerationTextsById,
  hasEventTypesReferencingPriceBook,
  listEventTypeDocsByOrgStatusVisibility,
  listEventTypeDocsForOrgByStatus,
  listEventTypeMaterialDocs,
  listEventTypeMaterialDocsByMaterial,
  listEventTypeResourceDocs,
  listEventTypeResourceDocsByResource,
  MAX_EVENT_TYPE_LINK_SCAN,
  MAX_EVENT_TYPE_PRICE_BOOK_REF_SCAN,
  MAX_EVENT_TYPE_SCAN,
} from "../convex/events/service/eventTypes";
import { MAX_FEEDBACK_SCAN } from "../convex/events/service/feedback";
import {
  countScheduledFutureOccurrencesForOrg,
  getOccurrenceById,
  listOccurrenceDocsByOrgWindow,
  listOccurrenceDocsByTypeWindow,
  MAX_OCCURRENCE_SCAN,
} from "../convex/events/service/occurrences";
import {
  countSeatHolding,
  getMyRegistrations,
  listRegistrationDocsByOccurrence,
  listRegistrationDocsByOrgStatus,
  MAX_LIST_SCAN,
  MAX_REGISTRATION_SCAN,
} from "../convex/events/service/registrations";
import { listWorkshopEventsForViewer } from "../convex/events/service/workshopEvents";
import {
  DAY_MS,
  HOUR_MS,
  type InsertEventTypeArgs,
  insertEventType,
  insertModerationTask,
  insertOrg,
  insertPriceBook,
} from "./fixtures";
import { setupUsers, type TestConvex } from "./helper";

const BASE = Date.now() + 7 * DAY_MS;

const seedEventType = (t: TestConvex, args: InsertEventTypeArgs) =>
  insertEventType(t, { capacity: 10, ...args });

const insertOccurrence = (
  t: TestConvex,
  args: {
    organizationId: Id<"organizations">;
    eventTypeId: Id<"eventTypes">;
    startsAt: number;
    status?: Doc<"occurrences">["status"];
  },
) =>
  t.run(async (c) => {
    const eventSeriesId = await c.db.insert("eventSeries", {
      organizationId: args.organizationId,
      eventTypeId: args.eventTypeId,
      firstStartTime: args.startsAt,
      firstEndTime: args.startsAt + HOUR_MS,
      mode: "single",
      status: "active",
    });
    return await c.db.insert("occurrences", {
      organizationId: args.organizationId,
      eventSeriesId,
      eventTypeId: args.eventTypeId,
      startsAt: args.startsAt,
      endsAt: args.startsAt + HOUR_MS,
      capacity: 10,
      registeredCount: 0,
      status: args.status ?? "scheduled",
      resourceIds: [],
      materialIds: [],
    });
  });

const insertRegistration = (
  t: TestConvex,
  args: {
    organizationId: Id<"organizations">;
    occurrenceId: Id<"occurrences">;
    eventTypeId: Id<"eventTypes">;
    participantProfileId: Id<"userProfile">;
    status: Doc<"registrations">["status"];
  },
) => t.run((c) => c.db.insert("registrations", args));

const expectInvalidLimits = async (
  badValues: ReadonlyArray<number>,
  run: (limit: number) => Promise<unknown>,
) => {
  for (const bad of badValues) {
    await expect(run(bad)).rejects.toThrow(/limit must be an integer/);
  }
};

describe("events service barrel", () => {
  test("re-exports event type, occurrence, registration, feedback, and workshop APIs", () => {
    for (const fn of [
      eventsService.getEventTypeById,
      eventsService.applyEventTypeModerationState,
      eventsService.listEventTypeDocsForOrgByStatus,
      eventsService.listEventTypeDocsByOrgStatusVisibility,
      eventsService.getEventTypeBySlugRaw,
      eventsService.hasEventTypesReferencingPriceBook,
      eventsService.getOccurrenceById,
      eventsService.listOccurrenceDocsByOrgWindow,
      eventsService.listOccurrenceDocsByTypeWindow,
      eventsService.countScheduledFutureOccurrencesForOrg,
      eventsService.getRegistrationById,
      eventsService.listRegistrationDocsByOrgStatus,
      eventsService.listRegistrationDocsByOccurrence,
      eventsService.countSeatHolding,
      eventsService.submitFeedback,
      eventsService.summarizeFeedbackForOrg,
      eventsService.listWorkshopEventsForViewer,
    ]) {
      expect(typeof fn).toBe("function");
    }
    expect(eventsService.MAX_EVENT_TYPE_SCAN).toBe(MAX_EVENT_TYPE_SCAN);
    expect(eventsService.MAX_OCCURRENCE_SCAN).toBe(MAX_OCCURRENCE_SCAN);
    expect(eventsService.MAX_REGISTRATION_SCAN).toBe(MAX_REGISTRATION_SCAN);
    expect(eventsService.MAX_FEEDBACK_SCAN).toBe(MAX_FEEDBACK_SCAN);
  });
});

describe("events service event type APIs", () => {
  test("bounded org/status and visibility scans filter, cap, and reject invalid limits", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "API EventTypes Org");
    const otherOrg = await insertOrg(ctx.t, "API EventTypes Other");
    const [publicOne, publicTwo, privateOne] = await Promise.all([
      seedEventType(ctx.t, {
        organizationId: org,
        slug: "public-one",
        visibility: "public",
      }),
      seedEventType(ctx.t, {
        organizationId: org,
        slug: "public-two",
        visibility: "public",
      }),
      seedEventType(ctx.t, {
        organizationId: org,
        slug: "private-one",
        visibility: "private",
      }),
      seedEventType(ctx.t, {
        organizationId: org,
        slug: "archived-one",
        status: "archived",
        visibility: "public",
      }),
      seedEventType(ctx.t, {
        organizationId: otherOrg,
        slug: "other-org-public",
        visibility: "public",
      }),
    ]);

    const listByStatus = (status: "active" | "archived", limit?: number) =>
      ctx.t.run((c) =>
        listEventTypeDocsForOrgByStatus(c, {
          organizationId: org,
          status,
          ...(limit !== undefined ? { limit } : {}),
        }),
      );
    const listByVis = (visibility: "public" | "private", limit?: number) =>
      ctx.t.run((c) =>
        listEventTypeDocsByOrgStatusVisibility(c, {
          organizationId: org,
          status: "active",
          visibility,
          ...(limit !== undefined ? { limit } : {}),
        }),
      );

    const active = await listByStatus("active");
    expect(active.truncated).toBe(false);
    expect(active.rows.map((r) => r._id).sort()).toEqual(
      [publicOne, publicTwo, privateOne].sort(),
    );

    const activeLimited = await listByStatus("active", 2);
    expect(activeLimited.rows).toHaveLength(2);
    expect(activeLimited.truncated).toBe(true);

    const archived = await listByStatus("archived");
    expect(archived.rows).toHaveLength(1);
    expect(archived.truncated).toBe(false);

    const publicActive = await listByVis("public");
    expect(publicActive.rows.map((r) => r._id).sort()).toEqual(
      [publicOne, publicTwo].sort(),
    );
    expect(publicActive.truncated).toBe(false);

    const publicLimited = await listByVis("public", 1);
    expect(publicLimited.rows).toHaveLength(1);
    expect(publicLimited.truncated).toBe(true);

    expect((await listByVis("private")).rows.map((r) => r._id)).toEqual([
      privateOne,
    ]);

    const badLimits = [0, -1, 1.5, Number.NaN, MAX_EVENT_TYPE_SCAN + 1];
    await expectInvalidLimits(badLimits, (limit) =>
      listByStatus("active", limit),
    );
    await expectInvalidLimits(badLimits, (limit) => listByVis("public", limit));
  });

  test("raw slug lookup trims and stays organization-scoped and status-neutral", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "API Slug Org");
    const otherOrg = await insertOrg(ctx.t, "API Slug Other");
    const [activeId, archivedId] = await Promise.all([
      seedEventType(ctx.t, { organizationId: org, slug: "slug-active" }),
      seedEventType(ctx.t, {
        organizationId: org,
        slug: "slug-archived",
        status: "archived",
      }),
      seedEventType(ctx.t, { organizationId: otherOrg, slug: "slug-other" }),
    ]);

    const getRaw = (slug: string) =>
      ctx.t.run((c) => getEventTypeBySlugRaw(c, { organizationId: org, slug }));
    expect((await getRaw("  slug-active  "))?._id).toBe(activeId);
    expect((await getRaw("slug-archived"))?._id).toBe(archivedId);
    expect(
      await Promise.all([
        getRaw("  "),
        getRaw("missing"),
        getRaw("slug-other"),
      ]),
    ).toEqual([null, null, null]);
  });

  test("join doc helpers are bounded, ordered, and dedupe ids without reordering", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "API Links Org");
    const eventTypeId = await seedEventType(ctx.t, {
      organizationId: org,
      slug: "links-event",
    });
    const { resourceOne, materialOne, materialTwo } = await ctx.t.run(
      async (c) => {
        const mkRes = (name: string) =>
          c.db.insert("catalogResources", {
            organizationId: org,
            name,
            category: "Fabrication",
            type: "Machine",
            description: `${name} description`,
            status: "available",
            quantityTotal: 2,
            imageFileIds: [],
          });
        const mkMat = (name: string) =>
          c.db.insert("catalogMaterials", {
            organizationId: org,
            name,
            category: "Supplies",
            unit: "sheet",
            currentStockMilli: 10_000,
          });
        const resourceOne = await mkRes("Laser");
        const resourceTwo = await mkRes("Printer");
        const materialOne = await mkMat("Plywood");
        const materialTwo = await mkMat("Acrylic");
        for (const resourceId of [resourceOne, resourceTwo, resourceOne]) {
          await c.db.insert("eventTypeResources", { eventTypeId, resourceId });
        }
        for (const materialId of [materialOne, materialTwo]) {
          await c.db.insert("eventTypeMaterials", { eventTypeId, materialId });
        }
        return { resourceOne, materialOne, materialTwo };
      },
    );

    const resources = await ctx.t.run((c) =>
      listEventTypeResourceDocs(c, { eventTypeId }),
    );
    expect(resources.rows).toHaveLength(3);
    expect(resources.truncated).toBe(false);

    const resourceByRes = await ctx.t.run((c) =>
      listEventTypeResourceDocsByResource(c, { resourceId: resourceOne }),
    );
    expect(resourceByRes.rows).toHaveLength(2);
    expect(resourceByRes.rows.every((r) => r.resourceId === resourceOne)).toBe(
      true,
    );

    const resourceLimited = await ctx.t.run((c) =>
      listEventTypeResourceDocs(c, { eventTypeId, limit: 2 }),
    );
    expect(resourceLimited.rows).toHaveLength(2);
    expect(resourceLimited.truncated).toBe(true);

    const materials = await ctx.t.run((c) =>
      listEventTypeMaterialDocs(c, { eventTypeId }),
    );
    expect(materials.rows).toHaveLength(2);
    expect(materials.truncated).toBe(false);

    const materialByMat = await ctx.t.run((c) =>
      listEventTypeMaterialDocsByMaterial(c, { materialId: materialTwo }),
    );
    expect(materialByMat.rows.map((r) => r.materialId)).toEqual([materialTwo]);

    const badLinkLimits = [0, 1.5, MAX_EVENT_TYPE_LINK_SCAN + 1];
    await expectInvalidLimits(badLinkLimits, (limit) =>
      ctx.t.run((c) => listEventTypeResourceDocs(c, { eventTypeId, limit })),
    );
    await expectInvalidLimits(badLinkLimits, (limit) =>
      ctx.t.run((c) =>
        listEventTypeMaterialDocsByMaterial(c, {
          materialId: materialOne,
          limit,
        }),
      ),
    );
    expect(MAX_EVENT_TYPE_LINK_SCAN).toBe(1000);
  });

  test("hasEventTypesReferencingPriceBook checks active and archived statuses with org scoping", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "API PriceBook Org");
    const otherOrg = await insertOrg(ctx.t, "API PriceBook Other");
    const [activeBook, archivedBook, otherBook, unusedBook] = await Promise.all(
      [
        insertPriceBook(ctx.t, org, "Active Ref Book"),
        insertPriceBook(ctx.t, org, "Archived Ref Book"),
        insertPriceBook(ctx.t, otherOrg, "Other Ref Book"),
        insertPriceBook(ctx.t, org, "Unused Book"),
      ],
    );
    await Promise.all([
      seedEventType(ctx.t, {
        organizationId: org,
        slug: "active-book-ref",
        priceBookId: activeBook,
      }),
      seedEventType(ctx.t, {
        organizationId: org,
        slug: "archived-book-ref",
        status: "archived",
        priceBookId: archivedBook,
      }),
      seedEventType(ctx.t, {
        organizationId: otherOrg,
        slug: "other-org-book-ref",
        priceBookId: otherBook,
      }),
    ]);

    const hasRef = (
      organizationId: Id<"organizations">,
      priceBookId: Id<"priceBooks">,
    ) =>
      ctx.t.run((c) =>
        hasEventTypesReferencingPriceBook(c, { organizationId, priceBookId }),
      );
    expect({
      active: await hasRef(org, activeBook),
      archived: await hasRef(org, archivedBook),
      otherFromOrg: await hasRef(org, otherBook),
      otherFromOtherOrg: await hasRef(otherOrg, otherBook),
      unused: await hasRef(org, unusedBook),
    }).toEqual({
      active: true,
      archived: true,
      otherFromOrg: false,
      otherFromOtherOrg: true,
      unused: false,
    });
    expect(MAX_EVENT_TYPE_PRICE_BOOK_REF_SCAN).toBe(500);
  });

  test("moderation state updates respect org scope, explicit task clearing, and task ownership", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "API Moderation Org");
    const otherOrg = await insertOrg(ctx.t, "API Moderation Other");
    const taskOne = await insertModerationTask(ctx.t, {
      organizationId: org,
      targetId: "pending-target",
      texts: ["moderation text"],
    });
    const taskTwo = await insertModerationTask(ctx.t, {
      organizationId: org,
      targetId: "pending-target",
      texts: ["moderation text"],
    });
    const eventTypeId = await seedEventType(ctx.t, {
      organizationId: org,
      slug: "moderated-event",
      moderationStatus: "pending",
      moderationTaskId: taskOne,
    });

    const applyMod = (
      args: Omit<
        Parameters<typeof applyEventTypeModerationState>[1],
        "eventTypeId"
      >,
    ) =>
      ctx.t.run((c) =>
        applyEventTypeModerationState(c, { eventTypeId, ...args }),
      );
    const getDoc = () => ctx.t.run((c) => c.db.get("eventTypes", eventTypeId));

    expect(
      await applyMod({
        organizationId: otherOrg,
        moderationStatus: "clean",
        moderationCategory: "safe",
      }),
    ).toBe(false);
    expect(await getDoc()).toMatchObject({
      moderationStatus: "pending",
      moderationTaskId: taskOne,
    });

    expect(
      await applyMod({
        organizationId: org,
        moderationStatus: "flagged",
        moderationCategory: "violence",
      }),
    ).toBe(true);
    expect(await getDoc()).toMatchObject({
      moderationStatus: "flagged",
      moderationCategory: "violence",
      moderationTaskId: taskOne,
    });

    await applyMod({
      organizationId: org,
      moderationStatus: "clean",
      moderationCategory: undefined,
      moderationTaskId: taskTwo,
    });
    const retasked = await getDoc();
    expect(retasked?.moderationStatus).toBe("clean");
    expect(retasked?.moderationCategory).toBeUndefined();
    expect(retasked?.moderationTaskId).toBe(taskTwo);

    expect(
      await ctx.t.run((c) =>
        clearEventTypeModerationTaskReference(c, {
          eventTypeId,
          moderationTaskId: taskOne,
        }),
      ),
    ).toBe(false);
    expect(
      await ctx.t.run((c) =>
        clearEventTypeModerationTaskReference(c, {
          eventTypeId,
          moderationTaskId: taskTwo,
        }),
      ),
    ).toBe(true);
    expect((await getDoc())?.moderationTaskId).toBeUndefined();

    await applyMod({
      moderationStatus: "failed",
      moderationCategory: undefined,
      moderationTaskId: taskOne,
    });
    expect(
      await applyMod({
        organizationId: org,
        moderationStatus: "clean",
        moderationCategory: "safe",
        moderationTaskId: undefined,
      }),
    ).toBe(true);
    expect((await getDoc())?.moderationTaskId).toBeUndefined();

    const texts = await ctx.t.run(async (c) => ({
      own: await getEventTypeModerationTextsById(c, {
        organizationId: org,
        eventTypeId,
      }),
      other: await getEventTypeModerationTextsById(c, {
        organizationId: otherOrg,
        eventTypeId,
      }),
    }));
    expect(texts.own?.some((t) => t.includes("moderated-event"))).toBe(true);
    expect(texts.other).toBeNull();
  });
});

describe("events service occurrence APIs", () => {
  test("bounded org/type window scans filter status, order, bounds, and caps", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "API Occurrence Org");
    const otherOrg = await insertOrg(ctx.t, "API Occurrence Other");
    const [typeOne, typeTwo, otherType] = await Promise.all([
      seedEventType(ctx.t, { organizationId: org, slug: "occ-type-one" }),
      seedEventType(ctx.t, { organizationId: org, slug: "occ-type-two" }),
      seedEventType(ctx.t, {
        organizationId: otherOrg,
        slug: "occ-other-type",
      }),
    ]);
    const [
      scheduledOne,
      scheduledTwo,
      scheduledThree,
      cancelled,
      completed,
      otherScheduled,
    ] = await Promise.all([
      insertOccurrence(ctx.t, {
        organizationId: org,
        eventTypeId: typeOne,
        startsAt: BASE + 1000,
      }),
      insertOccurrence(ctx.t, {
        organizationId: org,
        eventTypeId: typeTwo,
        startsAt: BASE + 1500,
      }),
      insertOccurrence(ctx.t, {
        organizationId: org,
        eventTypeId: typeOne,
        startsAt: BASE + 2000,
      }),
      insertOccurrence(ctx.t, {
        organizationId: org,
        eventTypeId: typeOne,
        startsAt: BASE + 3000,
        status: "cancelled",
      }),
      insertOccurrence(ctx.t, {
        organizationId: org,
        eventTypeId: typeOne,
        startsAt: BASE + 4000,
        status: "completed",
      }),
      insertOccurrence(ctx.t, {
        organizationId: otherOrg,
        eventTypeId: otherType,
        startsAt: BASE + 2500,
      }),
    ]);

    expect(
      (
        await ctx.t.run((c) =>
          getOccurrenceById(c, {
            organizationId: org,
            occurrenceId: scheduledOne,
          }),
        )
      )?._id,
    ).toBe(scheduledOne);
    expect(
      await ctx.t.run((c) =>
        getOccurrenceById(c, {
          organizationId: org,
          occurrenceId: otherScheduled,
        }),
      ),
    ).toBeNull();

    const listOrgWin = (
      args: Omit<
        Parameters<typeof listOccurrenceDocsByOrgWindow>[1],
        "organizationId"
      >,
    ) =>
      ctx.t.run((c) =>
        listOccurrenceDocsByOrgWindow(c, { organizationId: org, ...args }),
      );
    const listTypeWin = (
      args: Omit<
        Parameters<typeof listOccurrenceDocsByTypeWindow>[1],
        "eventTypeId"
      >,
    ) =>
      ctx.t.run((c) =>
        listOccurrenceDocsByTypeWindow(c, { eventTypeId: typeOne, ...args }),
      );

    const win = await listOrgWin({
      rangeStart: BASE + 1000,
      rangeEndExclusive: BASE + 3000,
    });
    expect(win.rows.map((r) => r._id)).toEqual([
      scheduledOne,
      scheduledTwo,
      scheduledThree,
    ]);
    expect(win.truncated).toBe(false);

    expect(
      (
        await listOrgWin({
          rangeStart: BASE + 1000,
          rangeEndExclusive: BASE + 3000,
          order: "desc",
        })
      ).rows.map((r) => r.startsAt),
    ).toEqual([BASE + 2000, BASE + 1500, BASE + 1000]);

    const limitedWindow = await listOrgWin({
      rangeStart: BASE + 1000,
      rangeEndExclusive: BASE + 3000,
      limit: 2,
    });
    expect(limitedWindow.rows.map((r) => r.startsAt)).toEqual([
      BASE + 1000,
      BASE + 1500,
    ]);
    expect(limitedWindow.truncated).toBe(true);

    expect(
      (await listOrgWin({ status: "cancelled" })).rows.map((r) => r._id),
    ).toEqual([cancelled]);

    const typeWindow = await listTypeWin({
      organizationId: org,
      status: "scheduled",
      rangeStart: BASE,
      rangeEndExclusive: BASE + 3000,
    });
    expect(typeWindow.rows.map((r) => r._id)).toEqual([
      scheduledOne,
      scheduledThree,
    ]);
    expect(typeWindow.truncated).toBe(false);

    expect(
      (await listTypeWin({ organizationId: otherOrg, status: "scheduled" }))
        .rows,
    ).toEqual([]);
    expect((await listTypeWin({})).rows.map((r) => r._id).sort()).toEqual(
      [scheduledOne, scheduledThree, cancelled, completed].sort(),
    );

    const typeLimited = await listTypeWin({ limit: 1 });
    expect(typeLimited.rows).toHaveLength(1);
    expect(typeLimited.truncated).toBe(true);

    await expect(
      listOrgWin({ rangeStart: BASE + 2000, rangeEndExclusive: BASE + 2000 }),
    ).rejects.toThrow(/rangeStart must be before rangeEndExclusive/);
    await expect(listOrgWin({ rangeStart: 1.5 })).rejects.toThrow(
      /rangeStart must be a safe-integer/,
    );
    const badOccLimits = [0, -1, 1.5, MAX_OCCURRENCE_SCAN + 1];
    await expectInvalidLimits(badOccLimits, (limit) => listOrgWin({ limit }));
    await expectInvalidLimits(badOccLimits, (limit) => listTypeWin({ limit }));
    await expect(listOrgWin({ order: "sideways" as "asc" })).rejects.toThrow(
      /order must be asc or desc/,
    );
  });

  test("scheduled occurrence counts enforce window bounds, strict future semantics, and caps", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "API Occurrence Count Org");
    const otherOrg = await insertOrg(ctx.t, "API Occurrence Count Other");
    const eventTypeId = await seedEventType(ctx.t, {
      organizationId: org,
      slug: "count-event",
    });
    const otherTypeId = await seedEventType(ctx.t, {
      organizationId: otherOrg,
      slug: "count-event-other",
    });
    for (const offset of [0, 1000, 2000, 3000]) {
      await insertOccurrence(ctx.t, {
        organizationId: org,
        eventTypeId,
        startsAt: BASE + offset,
      });
    }
    await Promise.all([
      insertOccurrence(ctx.t, {
        organizationId: org,
        eventTypeId,
        startsAt: BASE + 2500,
        status: "cancelled",
      }),
      insertOccurrence(ctx.t, {
        organizationId: org,
        eventTypeId,
        startsAt: BASE + 3500,
        status: "completed",
      }),
      insertOccurrence(ctx.t, {
        organizationId: otherOrg,
        eventTypeId: otherTypeId,
        startsAt: BASE + 1500,
      }),
    ]);

    const countFuture = (now: number, limit?: number) =>
      ctx.t.run((c) =>
        countScheduledFutureOccurrencesForOrg(c, {
          organizationId: org,
          now,
          ...(limit !== undefined ? { limit } : {}),
        }),
      );
    expect(await countFuture(BASE + 2000)).toEqual({
      count: 1,
      truncated: false,
    });
    expect(await countFuture(BASE, 2)).toEqual({ count: 2, truncated: true });

    await expect(countFuture(1.5)).rejects.toThrow(
      /now must be a safe-integer/,
    );
    await expectInvalidLimits([0, 1.5, MAX_OCCURRENCE_SCAN + 1], (limit) =>
      countFuture(BASE, limit),
    );
  });
});

describe("events service registration APIs", () => {
  test("bounded org/occurrence registration scans filter, order, cap, and reject invalid inputs", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "API Registration Org");
    const otherOrg = await insertOrg(ctx.t, "API Registration Other");
    const eventTypeId = await seedEventType(ctx.t, {
      organizationId: org,
      slug: "registration-event",
    });
    const [occurrenceOne, occurrenceTwo, otherOccurrence] = await Promise.all([
      insertOccurrence(ctx.t, {
        organizationId: org,
        eventTypeId,
        startsAt: BASE,
      }),
      insertOccurrence(ctx.t, {
        organizationId: org,
        eventTypeId,
        startsAt: BASE + HOUR_MS,
      }),
      insertOccurrence(ctx.t, {
        organizationId: otherOrg,
        eventTypeId,
        startsAt: BASE,
      }),
    ]);

    const regRegistered = await insertRegistration(ctx.t, {
      organizationId: org,
      occurrenceId: occurrenceOne,
      eventTypeId,
      participantProfileId: ctx.harleyId,
      status: "registered",
    });
    for (const [participantProfileId, status] of [
      [ctx.aeraId, "confirmed"],
      [ctx.makerId, "checkedIn"],
      [ctx.harleyId, "attended"],
      [ctx.aeraId, "attended"],
      [ctx.makerId, "waitlisted"],
      [ctx.harleyId, "cancelled"],
      [ctx.aeraId, "pendingApproval"],
      [ctx.makerId, "noShow"],
    ] as const) {
      await insertRegistration(ctx.t, {
        organizationId: org,
        occurrenceId: occurrenceOne,
        eventTypeId,
        participantProfileId,
        status,
      });
    }
    const [regOtherOccurrence, regOtherOrg] = await Promise.all([
      insertRegistration(ctx.t, {
        organizationId: org,
        occurrenceId: occurrenceTwo,
        eventTypeId,
        participantProfileId: ctx.harleyId,
        status: "registered",
      }),
      insertRegistration(ctx.t, {
        organizationId: otherOrg,
        occurrenceId: otherOccurrence,
        eventTypeId,
        participantProfileId: ctx.harleyId,
        status: "registered",
      }),
    ]);

    const listOrgRegs = (
      args: Omit<
        Parameters<typeof listRegistrationDocsByOrgStatus>[1],
        "organizationId"
      >,
    ) =>
      ctx.t.run((c) =>
        listRegistrationDocsByOrgStatus(c, { organizationId: org, ...args }),
      );
    const listOccRegs = (
      args: Omit<
        Parameters<typeof listRegistrationDocsByOccurrence>[1],
        "occurrenceId"
      >,
    ) =>
      ctx.t.run((c) =>
        listRegistrationDocsByOccurrence(c, {
          occurrenceId: occurrenceOne,
          ...args,
        }),
      );

    const pendingApprovals = await listOrgRegs({ status: "pendingApproval" });
    expect(pendingApprovals.rows).toHaveLength(1);
    expect(pendingApprovals.rows[0]?.status).toBe("pendingApproval");

    const registeredOrg = await listOrgRegs({ status: "registered" });
    expect(registeredOrg.rows.map((r) => r._id).sort()).toEqual(
      [regRegistered, regOtherOccurrence].sort(),
    );
    expect(registeredOrg.truncated).toBe(false);

    const allOrg = await listOrgRegs({});
    expect(allOrg.rows).toHaveLength(10);
    expect(allOrg.rows.some((r) => r._id === regOtherOrg)).toBe(false);
    expect(allOrg.rows.every((r) => r.organizationId === org)).toBe(true);
    const ascStatuses = allOrg.rows.map((r) => r.status);
    expect(ascStatuses).toEqual([...ascStatuses].sort());

    const descStatuses = (await listOrgRegs({ order: "desc" })).rows.map(
      (r) => r.status,
    );
    expect(descStatuses).toEqual([...descStatuses].sort().reverse());

    const limitedOrg = await listOrgRegs({ status: "registered", limit: 1 });
    expect(limitedOrg.rows).toHaveLength(1);
    expect(limitedOrg.truncated).toBe(true);

    const occurrenceRegs = await listOccRegs({});
    expect(occurrenceRegs.rows).toHaveLength(9);
    expect(occurrenceRegs.truncated).toBe(false);
    expect(
      occurrenceRegs.rows.every((r) => r.occurrenceId === occurrenceOne),
    ).toBe(true);
    expect(
      (await listOccRegs({ status: "registered" })).rows.map((r) => r._id),
    ).toEqual([regRegistered]);

    const occurrenceLimited = await listOccRegs({ limit: 3 });
    expect(occurrenceLimited.rows).toHaveLength(3);
    expect(occurrenceLimited.truncated).toBe(true);

    const occDescStatuses = (await listOccRegs({ order: "desc" })).rows.map(
      (r) => r.status,
    );
    expect(occDescStatuses).toEqual([...occDescStatuses].sort().reverse());

    expect(await ctx.t.run((c) => countSeatHolding(c, occurrenceOne))).toBe(5);

    const badRegLimits = [0, -1, 1.5, MAX_REGISTRATION_SCAN + 1];
    await expectInvalidLimits(badRegLimits, (limit) => listOrgRegs({ limit }));
    await expectInvalidLimits(badRegLimits, (limit) => listOccRegs({ limit }));
    await expect(listOrgRegs({ order: "sideways" as "asc" })).rejects.toThrow(
      /order must be asc or desc/,
    );
    await expect(listOccRegs({ order: "sideways" as "asc" })).rejects.toThrow(
      /order must be asc or desc/,
    );
  });
});

describe("events service feedback APIs", () => {
  test("getEventTypeBySlug hydrates org-scoped price book and hides foreign price books", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Events Hydration Lab");
    const otherOrg = await insertOrg(ctx.t, "Events Other Lab");
    const book = await insertPriceBook(ctx.t, org, "Hydration Book");
    const foreignBook = await insertPriceBook(ctx.t, otherOrg, "Foreign Book");

    const fixture = await ctx.t.run(async (c) => {
      for (const item of [
        { itemId: "z-item", amountCents: 500 },
        { itemId: "a-item", variantName: "B", amountCents: 600 },
        { itemId: "a-item", variantName: "A", amountCents: 700 },
      ]) {
        await c.db.insert("priceItems", {
          priceBookId: book,
          kind: "flat",
          ...item,
        });
      }
      const resourceId = await c.db.insert("catalogResources", {
        organizationId: org,
        name: "Hydration Kiln",
        category: "room",
        type: "space",
        description: "kiln",
        status: "available",
        quantityTotal: 1,
        imageFileIds: [],
        moderationStatus: "clean",
      });
      const materialId = await c.db.insert("catalogMaterials", {
        organizationId: org,
        name: "Hydration Clay",
        category: "supplies",
        unit: "kg",
        currentStockMilli: 5_000,
        moderationStatus: "clean",
      });
      const baseType = {
        organizationId: org,
        description: "hydration",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        visibility: "public" as const,
        status: "active" as const,
        moderationStatus: "clean" as const,
      };
      const eventTypeId = await c.db.insert("eventTypes", {
        ...baseType,
        name: "Hydration Event",
        slug: "hydration-event",
        priceBookId: book,
      });
      await c.db.insert("eventTypeResources", { eventTypeId, resourceId });
      await c.db.insert("eventTypeMaterials", { eventTypeId, materialId });
      await c.db.insert("eventTypes", {
        ...baseType,
        name: "Foreign Book Event",
        slug: "foreign-book-event",
        priceBookId: foreignBook,
      });
      return { resourceId, materialId };
    });

    const detail = await ctx.t.run((c) =>
      getEventTypeBySlug(c, { organizationId: org, slug: "hydration-event" }),
    );
    expect(detail.priceBook?._id).toBe(book);
    expect(
      detail.priceBook?.items.map((item) => [
        item.itemId,
        item.variantName ?? "",
      ]),
    ).toEqual([
      ["a-item", "A"],
      ["a-item", "B"],
      ["z-item", ""],
    ]);
    expect(detail.resourceIds).toEqual([fixture.resourceId]);
    expect(detail.materialIds).toEqual([fixture.materialId]);

    const foreignBookDetail = await ctx.t.run((c) =>
      getEventTypeBySlug(c, {
        organizationId: org,
        slug: "foreign-book-event",
      }),
    );
    expect(foreignBookDetail.priceBook).toBeNull();
  });

  test("listWorkshopEventsForViewer resolves attendees, locators, and catalog names", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "Workshop View Lab");
    const now = Date.now();
    const fixture = await ctx.t.run(async (c) => {
      const addUser = (userId: string, name: string, email: string) =>
        c.db.insert("userProfile", {
          userId,
          name,
          email,
          privileges: [],
          accountStatus: "active",
        });
      const staffId = await addUser(
        "workshop-view-staff",
        "Workshop Staff",
        "workshop-staff@example.test",
      );
      const participantId = await addUser(
        "workshop-view-participant",
        "Workshop Participant",
        "workshop-participant@example.test",
      );
      const resourceId = await c.db.insert("catalogResources", {
        organizationId: org,
        name: "Workshop Kiln",
        category: "room",
        type: "space",
        description: "kiln",
        status: "available",
        quantityTotal: 2,
        imageFileIds: [],
        moderationStatus: "clean",
      });
      const materialId = await c.db.insert("catalogMaterials", {
        organizationId: org,
        name: "Workshop Clay",
        category: "supplies",
        unit: "kg",
        currentStockMilli: 5_000,
        moderationStatus: "clean",
      });
      const eventTypeId = await c.db.insert("eventTypes", {
        organizationId: org,
        name: "Workshop Session",
        slug: "workshop-session",
        description: "workshop",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        visibility: "public",
        status: "active",
        moderationStatus: "clean",
      });
      const startsAt = now + DAY_MS;
      const endsAt = startsAt + HOUR_MS;
      const eventSeriesId = await c.db.insert("eventSeries", {
        organizationId: org,
        eventTypeId,
        firstStartTime: startsAt,
        firstEndTime: endsAt,
        mode: "single",
        status: "active",
      });
      const occurrenceId = await c.db.insert("occurrences", {
        organizationId: org,
        eventSeriesId,
        eventTypeId,
        startsAt,
        endsAt,
        originalStartsAt: startsAt,
        capacity: 5,
        registeredCount: 1,
        status: "scheduled",
        resourceIds: [resourceId],
        materialIds: [materialId],
      });
      const bookingId = await c.db.insert("bookings", {
        organizationId: org,
        kind: "event",
        eventTypeId,
        occurrenceId,
        participantProfileId: participantId,
        title: "Workshop Booking",
        description: "booking",
        notes: "",
        status: "approved",
        totalCents: 0,
        totalPaidCents: 0,
        stockAllocated: false,
      });
      const conversationId = await c.db.insert("commsConversations", {
        organizationId: org,
        title: "Workshop Room",
        kind: "linked",
        visibility: "private",
        linkedType: "booking",
        linkedId: String(bookingId),
        archived: false,
      });
      const threadId = await c.db.insert("commsThreads", {
        organizationId: org,
        conversationId,
        title: "Updates",
        archived: false,
        messageCount: 0,
      });
      return {
        staffId,
        participantId,
        resourceId,
        materialId,
        occurrenceId,
        bookingId,
        conversationId,
        threadId,
      };
    });

    const view = await ctx.t.run((c) =>
      listWorkshopEventsForViewer(c, {
        organizationId: org,
        organizationTimeZone: "Asia/Manila",
        viewerProfileId: fixture.staffId,
        viewerIsStaff: true,
        status: "upcoming",
      }),
    );
    expect(view.upcoming).toHaveLength(1);
    const session = view.upcoming[0];
    expect(session?.sessionId).toBe(fixture.occurrenceId);
    expect(session?.resources).toEqual([
      { _id: fixture.resourceId, name: "Workshop Kiln" },
    ]);
    expect(session?.availableMaterials).toEqual([
      { _id: fixture.materialId, name: "Workshop Clay" },
    ]);
    expect(session?.attendees[0]).toMatchObject({
      bookingId: fixture.bookingId,
      userId: fixture.participantId,
      name: "Workshop Participant",
      email: "workshop-participant@example.test",
      status: "approved",
      roomId: fixture.conversationId,
      threadId: fixture.threadId,
      conversationId: fixture.conversationId,
    });
  });

  test("getMyRegistrations enforces exact scan cap and fails past it", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx.t, "Registration Cap Org A");
    const orgB = await insertOrg(ctx.t, "Registration Cap Org B");
    const eventTypeId = await seedEventType(ctx.t, {
      organizationId: orgA,
      name: "Cap Registration Event",
      slug: "cap-registration-event",
    });
    const occurrenceId = await insertOccurrence(ctx.t, {
      organizationId: orgA,
      eventTypeId,
      startsAt: BASE,
    });
    const insertRegistrationRow = () =>
      ctx.t.run((c) =>
        c.db.insert("registrations", {
          organizationId: orgA,
          occurrenceId,
          eventTypeId,
          participantProfileId: ctx.harleyId,
          status: "registered",
        }),
      );
    await ctx.t.run(async (c) => {
      for (let i = 0; i < MAX_LIST_SCAN; i += 1) {
        await c.db.insert("registrations", {
          organizationId: orgA,
          occurrenceId,
          eventTypeId,
          participantProfileId: ctx.harleyId,
          status: "registered",
        });
      }
    });
    await expect(
      ctx.t.run((c) =>
        getMyRegistrations(c, {
          organizationId: orgB,
          participantProfileId: ctx.harleyId,
        }),
      ),
    ).resolves.toEqual([]);
    await insertRegistrationRow();
    await expect(
      ctx.t.run((c) =>
        getMyRegistrations(c, {
          organizationId: orgB,
          participantProfileId: ctx.harleyId,
        }),
      ),
    ).rejects.toThrow(/Too many registrations for this participant/);
  }, 30_000);
});
