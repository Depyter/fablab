import { describe, expect, test } from "vitest";
import type { Id } from "../convex/_generated/dataModel";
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
  listRegistrationDocsByOccurrence,
  listRegistrationDocsByOrgStatus,
  MAX_REGISTRATION_SCAN,
} from "../convex/events/service/registrations";
import { listWorkshopEventsForViewer } from "../convex/events/service/workshopEvents";
import { setupUsers } from "./helper";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

const HOUR = 3_600_000;
const DAY = 86_400_000;
const BASE = Date.now() + 7 * DAY;

async function insertOrg(
  t: Ctx["t"],
  name: string,
): Promise<Id<"organizations">> {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return await t.run((c) =>
    c.db.insert("organizations", {
      name,
      slug,
      timeZone: "Asia/Manila",
      currency: "PHP",
      status: "active",
    }),
  );
}

async function insertEventType(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    slug: string;
    status?: "active" | "archived";
    visibility?: "public" | "unlisted" | "private";
    priceBookId?: Id<"priceBooks">;
    moderationStatus?: "pending" | "clean" | "flagged" | "failed";
    moderationCategory?: string;
    moderationTaskId?: Id<"moderationTasks">;
    name?: string;
  },
): Promise<Id<"eventTypes">> {
  return await t.run((c) =>
    c.db.insert("eventTypes", {
      organizationId: args.organizationId,
      name: args.name ?? `Event ${args.slug}`,
      slug: args.slug,
      description: `Description for ${args.slug}`,
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 10,
      visibility: args.visibility ?? "public",
      status: args.status ?? "active",
      ...(args.priceBookId !== undefined
        ? { priceBookId: args.priceBookId }
        : {}),
      ...(args.moderationStatus !== undefined
        ? { moderationStatus: args.moderationStatus }
        : {}),
      ...(args.moderationCategory !== undefined
        ? { moderationCategory: args.moderationCategory }
        : {}),
      ...(args.moderationTaskId !== undefined
        ? { moderationTaskId: args.moderationTaskId }
        : {}),
    }),
  );
}

async function insertPriceBook(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
  name: string,
): Promise<Id<"priceBooks">> {
  return await t.run((c) =>
    c.db.insert("priceBooks", {
      organizationId,
      name,
      currency: "PHP",
      version: 1,
      status: "active",
    }),
  );
}

async function insertModerationTask(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
  targetId: string,
): Promise<Id<"moderationTasks">> {
  return await t.run((c) =>
    c.db.insert("moderationTasks", {
      organizationId,
      targetType: "eventType",
      targetId,
      texts: ["moderation text"],
      status: "pending",
      attempts: 0,
      nextAttemptAt: Date.now(),
    }),
  );
}

async function insertCatalogResource(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
  name: string,
): Promise<Id<"catalogResources">> {
  return await t.run((c) =>
    c.db.insert("catalogResources", {
      organizationId,
      name,
      category: "Fabrication",
      type: "Machine",
      description: `${name} description`,
      status: "available",
      quantityTotal: 2,
      imageFileIds: [],
    }),
  );
}

async function insertCatalogMaterial(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
  name: string,
): Promise<Id<"catalogMaterials">> {
  return await t.run((c) =>
    c.db.insert("catalogMaterials", {
      organizationId,
      name,
      category: "Supplies",
      unit: "sheet",
      currentStockMilli: 10_000,
    }),
  );
}

async function insertOccurrence(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    eventTypeId: Id<"eventTypes">;
    startsAt: number;
    status?: "scheduled" | "cancelled" | "completed";
    durationMs?: number;
    capacity?: number;
    registeredCount?: number;
  },
): Promise<Id<"occurrences">> {
  return await t.run(async (c) => {
    const durationMs = args.durationMs ?? HOUR;
    const seriesId = await c.db.insert("eventSeries", {
      organizationId: args.organizationId,
      eventTypeId: args.eventTypeId,
      firstStartTime: args.startsAt,
      firstEndTime: args.startsAt + durationMs,
      mode: "single",
      status: "active",
    });
    return await c.db.insert("occurrences", {
      organizationId: args.organizationId,
      eventSeriesId: seriesId,
      eventTypeId: args.eventTypeId,
      startsAt: args.startsAt,
      endsAt: args.startsAt + durationMs,
      capacity: args.capacity ?? 10,
      registeredCount: args.registeredCount ?? 0,
      status: args.status ?? "scheduled",
      resourceIds: [],
      materialIds: [],
    });
  });
}

async function insertRegistration(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    occurrenceId: Id<"occurrences">;
    eventTypeId: Id<"eventTypes">;
    participantProfileId: Id<"userProfile">;
    status:
      | "registered"
      | "waitlisted"
      | "confirmed"
      | "checkedIn"
      | "attended"
      | "cancelled"
      | "noShow"
      | "pendingApproval";
  },
): Promise<Id<"registrations">> {
  return await t.run((c) =>
    c.db.insert("registrations", {
      organizationId: args.organizationId,
      occurrenceId: args.occurrenceId,
      eventTypeId: args.eventTypeId,
      participantProfileId: args.participantProfileId,
      status: args.status,
    }),
  );
}

describe("events service barrel", () => {
  test("re-exports event type, occurrence, registration, feedback, and workshop APIs", () => {
    expect(typeof eventsService.getEventTypeById).toBe("function");
    expect(typeof eventsService.applyEventTypeModerationState).toBe("function");
    expect(typeof eventsService.listEventTypeDocsForOrgByStatus).toBe(
      "function",
    );
    expect(typeof eventsService.listEventTypeDocsByOrgStatusVisibility).toBe(
      "function",
    );
    expect(typeof eventsService.getEventTypeBySlugRaw).toBe("function");
    expect(typeof eventsService.hasEventTypesReferencingPriceBook).toBe(
      "function",
    );
    expect(typeof eventsService.getOccurrenceById).toBe("function");
    expect(typeof eventsService.listOccurrenceDocsByOrgWindow).toBe("function");
    expect(typeof eventsService.listOccurrenceDocsByTypeWindow).toBe(
      "function",
    );
    expect(typeof eventsService.countScheduledFutureOccurrencesForOrg).toBe(
      "function",
    );
    expect(typeof eventsService.getRegistrationById).toBe("function");
    expect(typeof eventsService.listRegistrationDocsByOrgStatus).toBe(
      "function",
    );
    expect(typeof eventsService.listRegistrationDocsByOccurrence).toBe(
      "function",
    );
    expect(typeof eventsService.countSeatHolding).toBe("function");
    expect(typeof eventsService.submitFeedback).toBe("function");
    expect(typeof eventsService.summarizeFeedbackForOrg).toBe("function");
    expect(typeof eventsService.listWorkshopEventsForViewer).toBe("function");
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
    const publicOne = await insertEventType(ctx.t, {
      organizationId: org,
      slug: "public-one",
      visibility: "public",
    });
    const publicTwo = await insertEventType(ctx.t, {
      organizationId: org,
      slug: "public-two",
      visibility: "public",
    });
    const privateOne = await insertEventType(ctx.t, {
      organizationId: org,
      slug: "private-one",
      visibility: "private",
    });
    await insertEventType(ctx.t, {
      organizationId: org,
      slug: "archived-one",
      status: "archived",
      visibility: "public",
    });
    await insertEventType(ctx.t, {
      organizationId: otherOrg,
      slug: "other-org-public",
      visibility: "public",
    });

    const active = await ctx.t.run((c) =>
      listEventTypeDocsForOrgByStatus(c, {
        organizationId: org,
        status: "active",
      }),
    );
    expect(active.truncated).toBe(false);
    expect(active.rows.map((row) => row._id).sort()).toEqual(
      [publicOne, publicTwo, privateOne].sort(),
    );

    const activeLimited = await ctx.t.run((c) =>
      listEventTypeDocsForOrgByStatus(c, {
        organizationId: org,
        status: "active",
        limit: 2,
      }),
    );
    expect(activeLimited.rows).toHaveLength(2);
    expect(activeLimited.truncated).toBe(true);

    const archived = await ctx.t.run((c) =>
      listEventTypeDocsForOrgByStatus(c, {
        organizationId: org,
        status: "archived",
      }),
    );
    expect(archived.rows).toHaveLength(1);
    expect(archived.truncated).toBe(false);

    const publicActive = await ctx.t.run((c) =>
      listEventTypeDocsByOrgStatusVisibility(c, {
        organizationId: org,
        status: "active",
        visibility: "public",
      }),
    );
    expect(publicActive.rows.map((row) => row._id).sort()).toEqual(
      [publicOne, publicTwo].sort(),
    );
    expect(publicActive.truncated).toBe(false);

    const publicLimited = await ctx.t.run((c) =>
      listEventTypeDocsByOrgStatusVisibility(c, {
        organizationId: org,
        status: "active",
        visibility: "public",
        limit: 1,
      }),
    );
    expect(publicLimited.rows).toHaveLength(1);
    expect(publicLimited.truncated).toBe(true);

    const privateActive = await ctx.t.run((c) =>
      listEventTypeDocsByOrgStatusVisibility(c, {
        organizationId: org,
        status: "active",
        visibility: "private",
      }),
    );
    expect(privateActive.rows.map((row) => row._id)).toEqual([privateOne]);

    for (const bad of [0, -1, 1.5, Number.NaN, MAX_EVENT_TYPE_SCAN + 1]) {
      await expect(
        ctx.t.run((c) =>
          listEventTypeDocsForOrgByStatus(c, {
            organizationId: org,
            status: "active",
            limit: bad,
          }),
        ),
      ).rejects.toThrow(/limit must be an integer/);
      await expect(
        ctx.t.run((c) =>
          listEventTypeDocsByOrgStatusVisibility(c, {
            organizationId: org,
            status: "active",
            visibility: "public",
            limit: bad,
          }),
        ),
      ).rejects.toThrow(/limit must be an integer/);
    }
  });

  test("raw slug lookup trims and stays organization-scoped and status-neutral", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "API Slug Org");
    const otherOrg = await insertOrg(ctx.t, "API Slug Other");
    const activeId = await insertEventType(ctx.t, {
      organizationId: org,
      slug: "slug-active",
    });
    const archivedId = await insertEventType(ctx.t, {
      organizationId: org,
      slug: "slug-archived",
      status: "archived",
    });
    await insertEventType(ctx.t, {
      organizationId: otherOrg,
      slug: "slug-other",
    });

    const active = await ctx.t.run((c) =>
      getEventTypeBySlugRaw(c, {
        organizationId: org,
        slug: "  slug-active  ",
      }),
    );
    expect(active?._id).toBe(activeId);
    const archived = await ctx.t.run((c) =>
      getEventTypeBySlugRaw(c, {
        organizationId: org,
        slug: "slug-archived",
      }),
    );
    expect(archived?._id).toBe(archivedId);

    const missing = await ctx.t.run(async (c) => [
      await getEventTypeBySlugRaw(c, { organizationId: org, slug: "  " }),
      await getEventTypeBySlugRaw(c, { organizationId: org, slug: "missing" }),
      await getEventTypeBySlugRaw(c, {
        organizationId: org,
        slug: "slug-other",
      }),
    ]);
    expect(missing).toEqual([null, null, null]);
  });

  test("join doc helpers are bounded, ordered, and dedupe ids without reordering", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "API Links Org");
    const eventTypeId = await insertEventType(ctx.t, {
      organizationId: org,
      slug: "links-event",
    });
    const resourceOne = await insertCatalogResource(ctx.t, org, "Laser");
    const resourceTwo = await insertCatalogResource(ctx.t, org, "Printer");
    const materialOne = await insertCatalogMaterial(ctx.t, org, "Plywood");
    const materialTwo = await insertCatalogMaterial(ctx.t, org, "Acrylic");
    await ctx.t.run(async (c) => {
      await c.db.insert("eventTypeResources", {
        eventTypeId,
        resourceId: resourceOne,
      });
      await c.db.insert("eventTypeResources", {
        eventTypeId,
        resourceId: resourceTwo,
      });
      await c.db.insert("eventTypeResources", {
        eventTypeId,
        resourceId: resourceOne,
      });
      await c.db.insert("eventTypeMaterials", {
        eventTypeId,
        materialId: materialOne,
      });
      await c.db.insert("eventTypeMaterials", {
        eventTypeId,
        materialId: materialTwo,
      });
    });

    const resources = await ctx.t.run((c) =>
      listEventTypeResourceDocs(c, { eventTypeId }),
    );
    expect(resources.rows).toHaveLength(3);
    expect(resources.truncated).toBe(false);

    const resourceByResource = await ctx.t.run((c) =>
      listEventTypeResourceDocsByResource(c, { resourceId: resourceOne }),
    );
    expect(resourceByResource.rows).toHaveLength(2);
    expect(
      resourceByResource.rows.every((row) => row.resourceId === resourceOne),
    ).toBe(true);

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

    const materialByMaterial = await ctx.t.run((c) =>
      listEventTypeMaterialDocsByMaterial(c, { materialId: materialTwo }),
    );
    expect(materialByMaterial.rows.map((row) => row.materialId)).toEqual([
      materialTwo,
    ]);

    for (const bad of [0, 1.5, MAX_EVENT_TYPE_LINK_SCAN + 1]) {
      await expect(
        ctx.t.run((c) =>
          listEventTypeResourceDocs(c, { eventTypeId, limit: bad }),
        ),
      ).rejects.toThrow(/limit must be an integer/);
      await expect(
        ctx.t.run((c) =>
          listEventTypeMaterialDocsByMaterial(c, {
            materialId: materialOne,
            limit: bad,
          }),
        ),
      ).rejects.toThrow(/limit must be an integer/);
    }
    expect(MAX_EVENT_TYPE_LINK_SCAN).toBe(1000);
  });

  test("hasEventTypesReferencingPriceBook checks active and archived statuses with org scoping", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "API PriceBook Org");
    const otherOrg = await insertOrg(ctx.t, "API PriceBook Other");
    const activeBook = await insertPriceBook(ctx.t, org, "Active Ref Book");
    const archivedBook = await insertPriceBook(ctx.t, org, "Archived Ref Book");
    const otherBook = await insertPriceBook(ctx.t, otherOrg, "Other Ref Book");
    const unusedBook = await insertPriceBook(ctx.t, org, "Unused Book");
    await insertEventType(ctx.t, {
      organizationId: org,
      slug: "active-book-ref",
      priceBookId: activeBook,
    });
    await insertEventType(ctx.t, {
      organizationId: org,
      slug: "archived-book-ref",
      status: "archived",
      priceBookId: archivedBook,
    });
    await insertEventType(ctx.t, {
      organizationId: otherOrg,
      slug: "other-org-book-ref",
      priceBookId: otherBook,
    });

    const results = await ctx.t.run(async (c) => ({
      active: await hasEventTypesReferencingPriceBook(c, {
        organizationId: org,
        priceBookId: activeBook,
      }),
      archived: await hasEventTypesReferencingPriceBook(c, {
        organizationId: org,
        priceBookId: archivedBook,
      }),
      otherFromOrg: await hasEventTypesReferencingPriceBook(c, {
        organizationId: org,
        priceBookId: otherBook,
      }),
      otherFromOtherOrg: await hasEventTypesReferencingPriceBook(c, {
        organizationId: otherOrg,
        priceBookId: otherBook,
      }),
      unused: await hasEventTypesReferencingPriceBook(c, {
        organizationId: org,
        priceBookId: unusedBook,
      }),
    }));
    expect(results).toEqual({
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
    const taskOne = await insertModerationTask(ctx.t, org, "pending-target");
    const taskTwo = await insertModerationTask(ctx.t, org, "pending-target");
    const eventTypeId = await insertEventType(ctx.t, {
      organizationId: org,
      slug: "moderated-event",
      moderationStatus: "pending",
      moderationTaskId: taskOne,
    });

    const wrongOrg = await ctx.t.run((c) =>
      applyEventTypeModerationState(c, {
        organizationId: otherOrg,
        eventTypeId,
        moderationStatus: "clean",
        moderationCategory: "safe",
      }),
    );
    expect(wrongOrg).toBe(false);
    const unchanged = await ctx.t.run((c) =>
      c.db.get("eventTypes", eventTypeId),
    );
    expect(unchanged?.moderationStatus).toBe("pending");
    expect(unchanged?.moderationTaskId).toBe(taskOne);

    const keptTask = await ctx.t.run((c) =>
      applyEventTypeModerationState(c, {
        organizationId: org,
        eventTypeId,
        moderationStatus: "flagged",
        moderationCategory: "violence",
      }),
    );
    expect(keptTask).toBe(true);
    const flagged = await ctx.t.run((c) => c.db.get("eventTypes", eventTypeId));
    expect(flagged?.moderationStatus).toBe("flagged");
    expect(flagged?.moderationCategory).toBe("violence");
    expect(flagged?.moderationTaskId).toBe(taskOne);

    await ctx.t.run((c) =>
      applyEventTypeModerationState(c, {
        organizationId: org,
        eventTypeId,
        moderationStatus: "clean",
        moderationCategory: undefined,
        moderationTaskId: taskTwo,
      }),
    );
    const retasked = await ctx.t.run((c) =>
      c.db.get("eventTypes", eventTypeId),
    );
    expect(retasked?.moderationStatus).toBe("clean");
    expect(retasked?.moderationCategory).toBeUndefined();
    expect(retasked?.moderationTaskId).toBe(taskTwo);

    const wrongTaskClear = await ctx.t.run((c) =>
      clearEventTypeModerationTaskReference(c, {
        eventTypeId,
        moderationTaskId: taskOne,
      }),
    );
    expect(wrongTaskClear).toBe(false);
    const rightTaskClear = await ctx.t.run((c) =>
      clearEventTypeModerationTaskReference(c, {
        eventTypeId,
        moderationTaskId: taskTwo,
      }),
    );
    expect(rightTaskClear).toBe(true);
    const cleared = await ctx.t.run((c) => c.db.get("eventTypes", eventTypeId));
    expect(cleared?.moderationTaskId).toBeUndefined();

    await ctx.t.run((c) =>
      applyEventTypeModerationState(c, {
        eventTypeId,
        moderationStatus: "failed",
        moderationCategory: undefined,
        moderationTaskId: taskOne,
      }),
    );
    const clearedExplicitly = await ctx.t.run((c) =>
      applyEventTypeModerationState(c, {
        organizationId: org,
        eventTypeId,
        moderationStatus: "clean",
        moderationCategory: "safe",
        moderationTaskId: undefined,
      }),
    );
    expect(clearedExplicitly).toBe(true);
    const finalDoc = await ctx.t.run((c) =>
      c.db.get("eventTypes", eventTypeId),
    );
    expect(finalDoc?.moderationTaskId).toBeUndefined();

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
    expect(texts.own?.some((text) => text.includes("moderated-event"))).toBe(
      true,
    );
    expect(texts.other).toBeNull();
  });
});

describe("events service occurrence APIs", () => {
  test("bounded org/type window scans filter status, order, bounds, and caps", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "API Occurrence Org");
    const otherOrg = await insertOrg(ctx.t, "API Occurrence Other");
    const typeOne = await insertEventType(ctx.t, {
      organizationId: org,
      slug: "occ-type-one",
    });
    const typeTwo = await insertEventType(ctx.t, {
      organizationId: org,
      slug: "occ-type-two",
    });
    const otherType = await insertEventType(ctx.t, {
      organizationId: otherOrg,
      slug: "occ-other-type",
    });
    const scheduledOne = await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: typeOne,
      startsAt: BASE + 1000,
    });
    const scheduledTwo = await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: typeTwo,
      startsAt: BASE + 1500,
    });
    const scheduledThree = await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: typeOne,
      startsAt: BASE + 2000,
    });
    const cancelled = await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: typeOne,
      startsAt: BASE + 3000,
      status: "cancelled",
    });
    const completed = await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: typeOne,
      startsAt: BASE + 4000,
      status: "completed",
    });
    const otherScheduled = await insertOccurrence(ctx.t, {
      organizationId: otherOrg,
      eventTypeId: otherType,
      startsAt: BASE + 2500,
    });

    const found = await ctx.t.run((c) =>
      getOccurrenceById(c, { organizationId: org, occurrenceId: scheduledOne }),
    );
    expect(found?._id).toBe(scheduledOne);
    const crossOrg = await ctx.t.run((c) =>
      getOccurrenceById(c, {
        organizationId: org,
        occurrenceId: otherScheduled,
      }),
    );
    expect(crossOrg).toBeNull();

    const window = await ctx.t.run((c) =>
      listOccurrenceDocsByOrgWindow(c, {
        organizationId: org,
        rangeStart: BASE + 1000,
        rangeEndExclusive: BASE + 3000,
      }),
    );
    expect(window.rows.map((row) => row._id)).toEqual([
      scheduledOne,
      scheduledTwo,
      scheduledThree,
    ]);
    expect(window.truncated).toBe(false);

    const descWindow = await ctx.t.run((c) =>
      listOccurrenceDocsByOrgWindow(c, {
        organizationId: org,
        rangeStart: BASE + 1000,
        rangeEndExclusive: BASE + 3000,
        order: "desc",
      }),
    );
    expect(descWindow.rows.map((row) => row.startsAt)).toEqual([
      BASE + 2000,
      BASE + 1500,
      BASE + 1000,
    ]);

    const limitedWindow = await ctx.t.run((c) =>
      listOccurrenceDocsByOrgWindow(c, {
        organizationId: org,
        rangeStart: BASE + 1000,
        rangeEndExclusive: BASE + 3000,
        limit: 2,
      }),
    );
    expect(limitedWindow.rows.map((row) => row.startsAt)).toEqual([
      BASE + 1000,
      BASE + 1500,
    ]);
    expect(limitedWindow.truncated).toBe(true);

    const cancelledWindow = await ctx.t.run((c) =>
      listOccurrenceDocsByOrgWindow(c, {
        organizationId: org,
        status: "cancelled",
      }),
    );
    expect(cancelledWindow.rows.map((row) => row._id)).toEqual([cancelled]);

    const typeWindow = await ctx.t.run((c) =>
      listOccurrenceDocsByTypeWindow(c, {
        eventTypeId: typeOne,
        organizationId: org,
        status: "scheduled",
        rangeStart: BASE,
        rangeEndExclusive: BASE + 3000,
      }),
    );
    expect(typeWindow.rows.map((row) => row._id)).toEqual([
      scheduledOne,
      scheduledThree,
    ]);
    expect(typeWindow.truncated).toBe(false);

    const typeWrongOrg = await ctx.t.run((c) =>
      listOccurrenceDocsByTypeWindow(c, {
        eventTypeId: typeOne,
        organizationId: otherOrg,
        status: "scheduled",
      }),
    );
    expect(typeWrongOrg.rows).toEqual([]);

    const typeAllStatuses = await ctx.t.run((c) =>
      listOccurrenceDocsByTypeWindow(c, { eventTypeId: typeOne }),
    );
    expect(typeAllStatuses.rows.map((row) => row._id).sort()).toEqual(
      [scheduledOne, scheduledThree, cancelled, completed].sort(),
    );

    const typeLimited = await ctx.t.run((c) =>
      listOccurrenceDocsByTypeWindow(c, { eventTypeId: typeOne, limit: 1 }),
    );
    expect(typeLimited.rows).toHaveLength(1);
    expect(typeLimited.truncated).toBe(true);

    await expect(
      ctx.t.run((c) =>
        listOccurrenceDocsByOrgWindow(c, {
          organizationId: org,
          rangeStart: BASE + 2000,
          rangeEndExclusive: BASE + 2000,
        }),
      ),
    ).rejects.toThrow(/rangeStart must be before rangeEndExclusive/);
    await expect(
      ctx.t.run((c) =>
        listOccurrenceDocsByOrgWindow(c, {
          organizationId: org,
          rangeStart: 1.5,
        }),
      ),
    ).rejects.toThrow(/rangeStart must be a safe-integer/);
    for (const bad of [0, -1, 1.5, MAX_OCCURRENCE_SCAN + 1]) {
      await expect(
        ctx.t.run((c) =>
          listOccurrenceDocsByOrgWindow(c, {
            organizationId: org,
            limit: bad,
          }),
        ),
      ).rejects.toThrow(/limit must be an integer/);
      await expect(
        ctx.t.run((c) =>
          listOccurrenceDocsByTypeWindow(c, {
            eventTypeId: typeOne,
            limit: bad,
          }),
        ),
      ).rejects.toThrow(/limit must be an integer/);
    }
    await expect(
      ctx.t.run((c) =>
        listOccurrenceDocsByOrgWindow(c, {
          organizationId: org,
          order: "sideways" as "asc",
        }),
      ),
    ).rejects.toThrow(/order must be asc or desc/);
  });

  test("scheduled occurrence counts enforce window bounds, strict future semantics, and caps", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "API Occurrence Count Org");
    const otherOrg = await insertOrg(ctx.t, "API Occurrence Count Other");
    const eventTypeId = await insertEventType(ctx.t, {
      organizationId: org,
      slug: "count-event",
    });
    const otherTypeId = await insertEventType(ctx.t, {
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
    await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId,
      startsAt: BASE + 2500,
      status: "cancelled",
    });
    await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId,
      startsAt: BASE + 3500,
      status: "completed",
    });
    await insertOccurrence(ctx.t, {
      organizationId: otherOrg,
      eventTypeId: otherTypeId,
      startsAt: BASE + 1500,
    });

    const strictFuture = await ctx.t.run((c) =>
      countScheduledFutureOccurrencesForOrg(c, {
        organizationId: org,
        now: BASE + 2000,
      }),
    );
    expect(strictFuture).toEqual({ count: 1, truncated: false });

    const cappedFuture = await ctx.t.run((c) =>
      countScheduledFutureOccurrencesForOrg(c, {
        organizationId: org,
        now: BASE,
        limit: 2,
      }),
    );
    expect(cappedFuture).toEqual({ count: 2, truncated: true });

    await expect(
      ctx.t.run((c) =>
        countScheduledFutureOccurrencesForOrg(c, {
          organizationId: org,
          now: 1.5,
        }),
      ),
    ).rejects.toThrow(/now must be a safe-integer/);
    for (const bad of [0, 1.5, MAX_OCCURRENCE_SCAN + 1]) {
      await expect(
        ctx.t.run((c) =>
          countScheduledFutureOccurrencesForOrg(c, {
            organizationId: org,
            now: BASE,
            limit: bad,
          }),
        ),
      ).rejects.toThrow(/limit must be an integer/);
    }
  });
});

describe("events service registration APIs", () => {
  test("bounded org/occurrence registration scans filter, order, cap, and reject invalid inputs", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, "API Registration Org");
    const otherOrg = await insertOrg(ctx.t, "API Registration Other");
    const eventTypeId = await insertEventType(ctx.t, {
      organizationId: org,
      slug: "registration-event",
    });
    const occurrenceOne = await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId,
      startsAt: BASE,
    });
    const occurrenceTwo = await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId,
      startsAt: BASE + HOUR,
    });
    const otherOccurrence = await insertOccurrence(ctx.t, {
      organizationId: otherOrg,
      eventTypeId,
      startsAt: BASE,
    });
    const regRegistered = await insertRegistration(ctx.t, {
      organizationId: org,
      occurrenceId: occurrenceOne,
      eventTypeId,
      participantProfileId: ctx.harleyId,
      status: "registered",
    });
    await insertRegistration(ctx.t, {
      organizationId: org,
      occurrenceId: occurrenceOne,
      eventTypeId,
      participantProfileId: ctx.aeraId,
      status: "confirmed",
    });
    await insertRegistration(ctx.t, {
      organizationId: org,
      occurrenceId: occurrenceOne,
      eventTypeId,
      participantProfileId: ctx.makerId,
      status: "checkedIn",
    });
    await insertRegistration(ctx.t, {
      organizationId: org,
      occurrenceId: occurrenceOne,
      eventTypeId,
      participantProfileId: ctx.harleyId,
      status: "attended",
    });
    await insertRegistration(ctx.t, {
      organizationId: org,
      occurrenceId: occurrenceOne,
      eventTypeId,
      participantProfileId: ctx.aeraId,
      status: "attended",
    });
    await insertRegistration(ctx.t, {
      organizationId: org,
      occurrenceId: occurrenceOne,
      eventTypeId,
      participantProfileId: ctx.makerId,
      status: "waitlisted",
    });
    await insertRegistration(ctx.t, {
      organizationId: org,
      occurrenceId: occurrenceOne,
      eventTypeId,
      participantProfileId: ctx.harleyId,
      status: "cancelled",
    });
    await insertRegistration(ctx.t, {
      organizationId: org,
      occurrenceId: occurrenceOne,
      eventTypeId,
      participantProfileId: ctx.aeraId,
      status: "pendingApproval",
    });
    await insertRegistration(ctx.t, {
      organizationId: org,
      occurrenceId: occurrenceOne,
      eventTypeId,
      participantProfileId: ctx.makerId,
      status: "noShow",
    });
    const regOtherOccurrence = await insertRegistration(ctx.t, {
      organizationId: org,
      occurrenceId: occurrenceTwo,
      eventTypeId,
      participantProfileId: ctx.harleyId,
      status: "registered",
    });
    const regOtherOrg = await insertRegistration(ctx.t, {
      organizationId: otherOrg,
      occurrenceId: otherOccurrence,
      eventTypeId,
      participantProfileId: ctx.harleyId,
      status: "registered",
    });

    const pendingApprovals = await ctx.t.run((c) =>
      listRegistrationDocsByOrgStatus(c, {
        organizationId: org,
        status: "pendingApproval",
      }),
    );
    expect(pendingApprovals.rows).toHaveLength(1);
    expect(pendingApprovals.rows[0]?.status).toBe("pendingApproval");

    const registeredOrg = await ctx.t.run((c) =>
      listRegistrationDocsByOrgStatus(c, {
        organizationId: org,
        status: "registered",
      }),
    );
    expect(registeredOrg.rows.map((row) => row._id).sort()).toEqual(
      [regRegistered, regOtherOccurrence].sort(),
    );
    expect(registeredOrg.truncated).toBe(false);

    const allOrg = await ctx.t.run((c) =>
      listRegistrationDocsByOrgStatus(c, { organizationId: org }),
    );
    expect(allOrg.rows).toHaveLength(10);
    expect(allOrg.rows.some((row) => row._id === regOtherOrg)).toBe(false);
    expect(allOrg.rows.every((row) => row.organizationId === org)).toBe(true);
    const ascStatuses = allOrg.rows.map((row) => row.status);
    expect(ascStatuses).toEqual([...ascStatuses].sort());

    const descOrg = await ctx.t.run((c) =>
      listRegistrationDocsByOrgStatus(c, {
        organizationId: org,
        order: "desc",
      }),
    );
    const descStatuses = descOrg.rows.map((row) => row.status);
    expect(descStatuses).toEqual([...descStatuses].sort().reverse());

    const limitedOrg = await ctx.t.run((c) =>
      listRegistrationDocsByOrgStatus(c, {
        organizationId: org,
        status: "registered",
        limit: 1,
      }),
    );
    expect(limitedOrg.rows).toHaveLength(1);
    expect(limitedOrg.truncated).toBe(true);

    const occurrenceRegs = await ctx.t.run((c) =>
      listRegistrationDocsByOccurrence(c, { occurrenceId: occurrenceOne }),
    );
    expect(occurrenceRegs.rows).toHaveLength(9);
    expect(occurrenceRegs.truncated).toBe(false);
    expect(
      occurrenceRegs.rows.every((row) => row.occurrenceId === occurrenceOne),
    ).toBe(true);

    const occurrenceRegistered = await ctx.t.run((c) =>
      listRegistrationDocsByOccurrence(c, {
        occurrenceId: occurrenceOne,
        status: "registered",
      }),
    );
    expect(occurrenceRegistered.rows.map((row) => row._id)).toEqual([
      regRegistered,
    ]);

    const occurrenceLimited = await ctx.t.run((c) =>
      listRegistrationDocsByOccurrence(c, {
        occurrenceId: occurrenceOne,
        limit: 3,
      }),
    );
    expect(occurrenceLimited.rows).toHaveLength(3);
    expect(occurrenceLimited.truncated).toBe(true);

    const occurrenceDesc = await ctx.t.run((c) =>
      listRegistrationDocsByOccurrence(c, {
        occurrenceId: occurrenceOne,
        order: "desc",
      }),
    );
    const occurrenceDescStatuses = occurrenceDesc.rows.map((row) => row.status);
    expect(occurrenceDescStatuses).toEqual(
      [...occurrenceDescStatuses].sort().reverse(),
    );

    const seatCount = await ctx.t.run((c) =>
      countSeatHolding(c, occurrenceOne),
    );
    expect(seatCount).toBe(5);

    for (const bad of [0, -1, 1.5, MAX_REGISTRATION_SCAN + 1]) {
      await expect(
        ctx.t.run((c) =>
          listRegistrationDocsByOrgStatus(c, {
            organizationId: org,
            limit: bad,
          }),
        ),
      ).rejects.toThrow(/limit must be an integer/);
      await expect(
        ctx.t.run((c) =>
          listRegistrationDocsByOccurrence(c, {
            occurrenceId: occurrenceOne,
            limit: bad,
          }),
        ),
      ).rejects.toThrow(/limit must be an integer/);
    }
    await expect(
      ctx.t.run((c) =>
        listRegistrationDocsByOrgStatus(c, {
          organizationId: org,
          order: "sideways" as "asc",
        }),
      ),
    ).rejects.toThrow(/order must be asc or desc/);
    await expect(
      ctx.t.run((c) =>
        listRegistrationDocsByOccurrence(c, {
          occurrenceId: occurrenceOne,
          order: "sideways" as "asc",
        }),
      ),
    ).rejects.toThrow(/order must be asc or desc/);
  });
});

describe("events service feedback APIs", () => {
  test("getEventTypeBySlug hydrates org-scoped price book and hides foreign price books", async () => {
    const ctx = await setupUsers();
    const fixture = await ctx.t.run(async (c) => {
      const org = await c.db.insert("organizations", {
        name: "Events Hydration Lab",
        slug: "events-hydration-lab",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      const otherOrg = await c.db.insert("organizations", {
        name: "Events Other Lab",
        slug: "events-other-lab",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      const book = await c.db.insert("priceBooks", {
        organizationId: org,
        name: "Hydration Book",
        currency: "PHP",
        version: 1,
        status: "active",
      });
      await c.db.insert("priceItems", {
        priceBookId: book,
        itemId: "z-item",
        kind: "flat",
        amountCents: 500,
      });
      await c.db.insert("priceItems", {
        priceBookId: book,
        itemId: "a-item",
        variantName: "B",
        kind: "flat",
        amountCents: 600,
      });
      await c.db.insert("priceItems", {
        priceBookId: book,
        itemId: "a-item",
        variantName: "A",
        kind: "flat",
        amountCents: 700,
      });
      const foreignBook = await c.db.insert("priceBooks", {
        organizationId: otherOrg,
        name: "Foreign Book",
        currency: "PHP",
        version: 1,
        status: "active",
      });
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
      const eventTypeId = await c.db.insert("eventTypes", {
        organizationId: org,
        name: "Hydration Event",
        slug: "hydration-event",
        description: "hydration",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId: book,
        visibility: "public",
        status: "active",
        moderationStatus: "clean",
      });
      await c.db.insert("eventTypeResources", { eventTypeId, resourceId });
      await c.db.insert("eventTypeMaterials", { eventTypeId, materialId });
      await c.db.insert("eventTypes", {
        organizationId: org,
        name: "Foreign Book Event",
        slug: "foreign-book-event",
        description: "hydration",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        priceBookId: foreignBook,
        visibility: "public",
        status: "active",
        moderationStatus: "clean",
      });
      return { org, book, resourceId, materialId };
    });

    const detail = await ctx.t.run((c) =>
      getEventTypeBySlug(c, {
        organizationId: fixture.org,
        slug: "hydration-event",
      }),
    );
    expect(detail.priceBook?._id).toBe(fixture.book);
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
        organizationId: fixture.org,
        slug: "foreign-book-event",
      }),
    );
    expect(foreignBookDetail.priceBook).toBeNull();
  });

  test("listWorkshopEventsForViewer resolves attendees, locators, and catalog names", async () => {
    const ctx = await setupUsers();
    const now = Date.now();
    const fixture = await ctx.t.run(async (c) => {
      const org = await c.db.insert("organizations", {
        name: "Workshop View Lab",
        slug: "workshop-view-lab",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      const staffId = await c.db.insert("userProfile", {
        userId: "workshop-view-staff",
        name: "Workshop Staff",
        email: "workshop-staff@example.test",
        privileges: [],
        accountStatus: "active",
      });
      const participantId = await c.db.insert("userProfile", {
        userId: "workshop-view-participant",
        name: "Workshop Participant",
        email: "workshop-participant@example.test",
        privileges: [],
        accountStatus: "active",
      });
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
      const startsAt = now + DAY;
      const endsAt = startsAt + HOUR;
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
        org,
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
        organizationId: fixture.org,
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
});
