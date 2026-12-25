import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { checkInCodeFor } from "../shared/checkin";
import {
  dayKeyWithOffset,
  startOfDayWithOffset,
  weekdayWithOffset,
} from "../shared/schedule";
import {
  flushScheduledFunctions,
  resolveTestSubject,
  setupUsers,
} from "./helper";
import { enableUnmoderatedTextForTests, withEnv } from "./testEnv";

// Event fixtures create benign event/catalog text; moderation fail-closed
// behavior is exercised explicitly where needed.
enableUnmoderatedTextForTests();

const HOUR = 3_600_000;
const DAY = 86_400_000;
const TEST_TIMEOUT = 45_000;

function nextMonday9am(offsetMinutes = 480): number {
  const today = startOfDayWithOffset(Date.now(), offsetMinutes);
  const dow = weekdayWithOffset(today, offsetMinutes);
  const diff = (1 - dow + 7) % 7;
  let candidate = today + diff * DAY + 9 * HOUR;
  if (candidate <= Date.now()) candidate += 7 * DAY;
  return candidate;
}

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type Identity = ReturnType<Ctx["t"]["withIdentity"]>;

type FormFieldArg = {
  key: string;
  label: string;
  type:
    | "text"
    | "integer"
    | "boolean"
    | "select"
    | "multiSelect"
    | "date"
    | "email"
    | "phone"
    | "textList";
  required?: boolean;
  options?: string[];
};

interface EventTypeOptions {
  name?: string;
  slug?: string;
  description?: string;
  timeZone?: string;
  durationMinutes?: number;
  capacity?: number;
  visibility?: "public" | "unlisted" | "private";
  registrationMode?: "open" | "approval";
  availability?: "available" | "unavailable";
  priceBookId?: Id<"priceBooks">;
  recurrenceFreq?: "daily" | "weekly" | "monthly" | "yearly";
  recurrenceInterval?: number;
  byWeekday?: number[];
  byMonthDay?: number[];
  recurrenceCount?: number;
  recurrenceUntil?: number;
  category?: string;
  tags?: string[];
  requirements?: string[];
  fileTypes?: string[];
  availableDays?: number[];
  formFields?: FormFieldArg[];
  imageFileIds?: Id<"fileRecords">[];
  sampleFileIds?: Id<"fileRecords">[];
}

async function createOrg(
  ctx: Ctx,
  name: string,
  owner: Identity = ctx.tMaker,
): Promise<Id<"organizations">> {
  const created = await owner.mutation(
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
  await ctx.t.run(async (c) => {
    const existing = await c.db
      .query("memberships")
      .withIndex("by_org_user", (q) =>
        q
          .eq("organizationId", organizationId)
          .eq("userProfileId", userProfileId),
      )
      .first();
    if (existing) return;
    await c.db.insert("memberships", {
      organizationId,
      userProfileId,
      role,
      status: "active",
    });
  });
}

async function createExtraUser(
  ctx: Ctx,
  key: string,
  name: string,
  email = `delivered+${key}@resend.dev`,
): Promise<{ id: Id<"userProfile">; t: Identity }> {
  const userId = `extra-user-${key}`;
  const id = await ctx.t.run((c) =>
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

async function createEventType(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  opts: EventTypeOptions = {},
): Promise<Id<"eventTypes">> {
  const { eventTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: opts.name ?? opts.slug ?? "Workshop",
      ...(opts.slug !== undefined ? { slug: opts.slug } : {}),
      description: opts.description ?? "x",
      timeZone: opts.timeZone ?? "Asia/Manila",
      durationMinutes: opts.durationMinutes ?? 60,
      capacity: opts.capacity ?? 5,
      ...(opts.visibility !== undefined ? { visibility: opts.visibility } : {}),
      ...(opts.registrationMode !== undefined
        ? { registrationMode: opts.registrationMode }
        : {}),
      ...(opts.availability !== undefined
        ? { availability: opts.availability }
        : {}),
      ...(opts.priceBookId !== undefined
        ? { priceBookId: opts.priceBookId }
        : {}),
      ...(opts.recurrenceFreq !== undefined
        ? { recurrenceFreq: opts.recurrenceFreq }
        : {}),
      ...(opts.recurrenceInterval !== undefined
        ? { recurrenceInterval: opts.recurrenceInterval }
        : {}),
      ...(opts.byWeekday !== undefined ? { byWeekday: opts.byWeekday } : {}),
      ...(opts.byMonthDay !== undefined ? { byMonthDay: opts.byMonthDay } : {}),
      ...(opts.recurrenceCount !== undefined
        ? { recurrenceCount: opts.recurrenceCount }
        : {}),
      ...(opts.recurrenceUntil !== undefined
        ? { recurrenceUntil: opts.recurrenceUntil }
        : {}),
      ...(opts.category !== undefined ? { category: opts.category } : {}),
      ...(opts.tags !== undefined ? { tags: opts.tags } : {}),
      ...(opts.requirements !== undefined
        ? { requirements: opts.requirements }
        : {}),
      ...(opts.fileTypes !== undefined ? { fileTypes: opts.fileTypes } : {}),
      ...(opts.availableDays !== undefined
        ? { availableDays: opts.availableDays }
        : {}),
      ...(opts.formFields !== undefined ? { formFields: opts.formFields } : {}),
      ...(opts.imageFileIds !== undefined
        ? { imageFileIds: opts.imageFileIds }
        : {}),
      ...(opts.sampleFileIds !== undefined
        ? { sampleFileIds: opts.sampleFileIds }
        : {}),
    },
  );
  return eventTypeId as Id<"eventTypes">;
}

async function createOccurrence(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  eventTypeId: Id<"eventTypes">,
  opts: {
    startsAt: number;
    endsAt?: number;
    capacity?: number;
    resourceIds?: Id<"catalogResources">[];
    materialIds?: Id<"catalogMaterials">[];
  },
  actor: Identity = ctx.tMaker,
): Promise<{
  occurrenceId: Id<"occurrences">;
  eventSeriesId: Id<"eventSeries">;
}> {
  const result = await actor.mutation(api.events.occurrences.createOccurrence, {
    organizationId,
    eventTypeId,
    startsAt: opts.startsAt,
    endsAt: opts.endsAt ?? opts.startsAt + HOUR,
    ...(opts.capacity !== undefined ? { capacity: opts.capacity } : {}),
    ...(opts.resourceIds !== undefined
      ? { resourceIds: opts.resourceIds }
      : {}),
    ...(opts.materialIds !== undefined
      ? { materialIds: opts.materialIds }
      : {}),
  });
  return {
    occurrenceId: result.occurrenceId as Id<"occurrences">,
    eventSeriesId: result.eventSeriesId as Id<"eventSeries">,
  };
}

async function createSeries(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  eventTypeId: Id<"eventTypes">,
  firstStartTime: number,
  firstEndTime = firstStartTime + HOUR,
  actor: Identity = ctx.tMaker,
) {
  return await actor.mutation(api.events.occurrences.createEventSeries, {
    organizationId,
    eventTypeId,
    firstStartTime,
    firstEndTime,
  });
}

async function createResource(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  name: string,
  quantityTotal = 1,
  status: "available" | "unavailable" | "maintenance" = "available",
): Promise<Id<"catalogResources">> {
  const { resourceId } = await ctx.tMaker.mutation(
    api.catalog.resources.createResource,
    {
      organizationId,
      name,
      category: "room",
      type: "space",
      description: "x",
      quantityTotal,
      status,
    },
  );
  return resourceId as Id<"catalogResources">;
}

async function createMaterial(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  name: string,
  initialStockMilli = 5000,
  unit = "g",
): Promise<Id<"catalogMaterials">> {
  const { materialId } = await ctx.tMaker.mutation(
    api.catalog.materials.createMaterial,
    {
      organizationId,
      name,
      category: "Filament",
      unit,
      initialStockMilli,
    },
  );
  return materialId as Id<"catalogMaterials">;
}

async function createPriceBook(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  name: string,
): Promise<Id<"priceBooks">> {
  const { priceBookId } = await ctx.tMaker.mutation(
    api.catalog.priceBooks.createPriceBook,
    { organizationId, name, currency: "PHP" },
  );
  return priceBookId as Id<"priceBooks">;
}

async function createFileRecord(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  uploader: Id<"userProfile">,
  originalName: string,
  mimeType = "image/png",
) {
  const storageId = await ctx.t.run((c) =>
    c.storage.store(new Blob(["file-bytes"], { type: mimeType })),
  );
  const fileId = await ctx.t.run((c) =>
    c.db.insert("fileRecords", {
      organizationId,
      storageId,
      originalName,
      mimeType,
      status: "pending",
      moderationStatus: "clean",
      uploadedBy: uploader,
    }),
  );
  return { fileId, storageId };
}

async function auditRows(ctx: Ctx, organizationId: Id<"organizations">) {
  return ctx.t.run(async (c) =>
    c.db
      .query("auditEvents")
      .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
      .collect(),
  );
}

async function auditActions(
  ctx: Ctx,
  organizationId: Id<"organizations">,
): Promise<string[]> {
  return (await auditRows(ctx, organizationId)).map((row) => row.action);
}

async function getRegistrationDoc(
  ctx: Ctx,
  registrationId: Id<"registrations">,
) {
  return ctx.t.run((c) => c.db.get("registrations", registrationId));
}

async function getOccurrenceDoc(ctx: Ctx, occurrenceId: Id<"occurrences">) {
  return ctx.t.run((c) => c.db.get("occurrences", occurrenceId));
}

async function getEventTypeDoc(ctx: Ctx, eventTypeId: Id<"eventTypes">) {
  return ctx.t.run((c) => c.db.get("eventTypes", eventTypeId));
}

async function seedBaseArgs(organizationId: Id<"organizations">) {
  return {
    organizationId,
    name: "Base Event",
    slug: "base-event",
    description: "x",
    timeZone: "Asia/Manila",
    durationMinutes: 60,
    capacity: 5,
  };
}

describe("events subsystem comprehensive regression", () => {
  test(
    "eventType create validation: timezone/duration/capacity/recurrence/bounds/priceBook/formFields",
    async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Event Validation Lab");
      const otherOrg = await createOrg(ctx, "Event Validation Other");
      const harleyId = await profileIdBySubject(ctx.t, "1");
      await addMember(ctx, organizationId, harleyId);

      const base = await seedBaseArgs(organizationId);
      await expect(
        ctx.tHarley.mutation(api.events.eventTypes.createEventType, base),
      ).rejects.toThrow(/insufficient-role/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...base,
          slug: "bad-tz",
          timeZone: "Not/AZone",
        }),
      ).rejects.toThrow(/Invalid IANA time zone/);
      for (const badDuration of [0, 1.5, 31 * 24 * 60 + 1]) {
        await expect(
          ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
            ...base,
            slug: `bad-duration-${badDuration}`,
            durationMinutes: badDuration,
          }),
        ).rejects.toThrow(/durationMinutes/);
      }
      for (const badCapacity of [0, 2.5, -1]) {
        await expect(
          ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
            ...base,
            slug: `bad-capacity-${badCapacity}`,
            capacity: badCapacity,
          }),
        ).rejects.toThrow(/capacity must be a positive integer/);
      }
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...base,
          slug: "blank-name",
          name: "   ",
        }),
      ).rejects.toThrow(/name must not be empty/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...base,
          slug: "long-desc",
          description: "x".repeat(5001),
        }),
      ).rejects.toThrow(/description must be at most 5000/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...base,
          slug: "long-category",
          category: "c".repeat(101),
        }),
      ).rejects.toThrow(/category must be at most 100/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...base,
          slug: "req-too-many",
          requirements: Array.from({ length: 21 }, (_, i) => `req-${i}`),
        }),
      ).rejects.toThrow(/requirements must contain at most 20/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...base,
          slug: "req-too-long",
          requirements: ["r".repeat(501)],
        }),
      ).rejects.toThrow(/each requirement must be at most 500/);
      for (const badDays of [[7], [-1], [1.5], [1, 1]]) {
        await expect(
          ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
            ...base,
            slug: `bad-days-${badDays.join("-")}`,
            availableDays: badDays,
          }),
        ).rejects.toThrow(/availableDays/);
      }
      const badFileTypeCases = [
        ["  "],
        ["Images", " Images "],
        ["x".repeat(101)],
        Array.from({ length: 21 }, (_, i) => `Type${i}`),
      ];
      for (const [index, badFileTypes] of badFileTypeCases.entries()) {
        await expect(
          ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
            ...base,
            slug: `bad-files-${index}`,
            fileTypes: badFileTypes,
          }),
        ).rejects.toThrow(/fileType/);
      }

      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...base,
          slug: "rec-interval",
          recurrenceFreq: "daily",
          recurrenceInterval: 0,
        }),
      ).rejects.toThrow(/recurrenceInterval/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...base,
          slug: "rec-count",
          recurrenceFreq: "daily",
          recurrenceCount: 0,
        }),
      ).rejects.toThrow(/recurrenceCount/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...base,
          slug: "rec-until",
          recurrenceFreq: "daily",
          recurrenceUntil: Number.POSITIVE_INFINITY,
        }),
      ).rejects.toThrow(/recurrenceUntil must be a finite timestamp/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...base,
          slug: "rec-weekly-missing",
          recurrenceFreq: "weekly",
        }),
      ).rejects.toThrow(/weekly recurrence requires byWeekday/);
      for (const byWeekday of [[7], [1.5], [1, 1]]) {
        await expect(
          ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
            ...base,
            slug: `rec-weekly-${byWeekday.join("-")}`,
            recurrenceFreq: "weekly",
            byWeekday,
          }),
        ).rejects.toThrow(/byWeekday/);
      }
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...base,
          slug: "rec-monthly-missing",
          recurrenceFreq: "monthly",
        }),
      ).rejects.toThrow(/monthly recurrence requires byMonthDay/);
      for (const freq of ["monthly", "yearly"] as const) {
        for (const byMonthDay of [[0], [1.5], [1, 1]]) {
          await expect(
            ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
              ...base,
              slug: `rec-${freq}-${byMonthDay.join("-")}`,
              recurrenceFreq: freq,
              byMonthDay,
            }),
          ).rejects.toThrow(/byMonthDay/);
        }
      }

      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...base,
          slug: "form-too-many",
          formFields: Array.from({ length: 21 }, (_, i) => ({
            key: `field_${i}`,
            label: `Field ${i}`,
            type: "text" as const,
          })),
        }),
      ).rejects.toThrow(/formFields must contain at most 20 fields/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...base,
          slug: "form-duplicate",
          formFields: [
            { key: "dup", label: "One", type: "text" },
            { key: "dup", label: "Two", type: "text" },
          ],
        }),
      ).rejects.toThrow(/duplicate field key: dup/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...base,
          slug: "form-reserved",
          formFields: [{ key: "__proto__", label: "Bad", type: "text" }],
        }),
      ).rejects.toThrow(/formFields key/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...base,
          slug: "form-select-empty",
          formFields: [{ key: "meal", label: "Meal", type: "select" }],
        }),
      ).rejects.toThrow(/must declare options/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...base,
          slug: "form-options-empty",
          formFields: [
            {
              key: "meal",
              label: "Meal",
              type: "select",
              options: ["  "],
            },
          ],
        }),
      ).rejects.toThrow(/formFields options must be non-empty/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...base,
          slug: "form-label-blank",
          formFields: [{ key: "x", label: "  ", type: "text" }],
        }),
      ).rejects.toThrow(/formFields label/);

      const otherBook = await createPriceBook(ctx, otherOrg, "Other Book");
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...base,
          slug: "other-book",
          priceBookId: otherBook,
        }),
      ).rejects.toThrow(/Price book not found in this organization/);
      const archivedBook = await createPriceBook(
        ctx,
        organizationId,
        "Old Book",
      );
      await ctx.tMaker.mutation(api.catalog.priceBooks.archivePriceBook, {
        organizationId,
        priceBookId: archivedBook,
      });
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...base,
          slug: "archived-book",
          priceBookId: archivedBook,
        }),
      ).rejects.toThrow(/Price book is archived/);

      // Valid minimal + rich create with claimed image/sample files.
      const richImage = await createFileRecord(
        ctx,
        organizationId,
        ctx.makerId,
        "rich.png",
      );
      const richSample = await createFileRecord(
        ctx,
        organizationId,
        ctx.makerId,
        "rich.pdf",
        "application/pdf",
      );
      const { eventTypeId } = await ctx.tMaker.mutation(
        api.events.eventTypes.createEventType,
        {
          ...base,
          slug: "valid-rich",
          category: "  Craft  ",
          tags: [" clay ", "3d"],
          requirements: ["Bring apron"],
          availableDays: [0, 6],
          fileTypes: [" Images ", "Docs"],
          formFields: [
            {
              key: "meal",
              label: "Meal",
              type: "select",
              options: ["veg", "meat"],
            },
          ],
          imageFileIds: [richImage.fileId],
          sampleFileIds: [richSample.fileId],
          recurrenceFreq: "weekly",
          recurrenceInterval: 1,
          byWeekday: [1, 3],
          recurrenceCount: 2,
          recurrenceUntil: nextMonday9am() + 60 * DAY,
        },
      );
      const created = await ctx.tMaker.query(
        api.events.eventTypes.getEventType,
        {
          organizationId,
          eventTypeId,
        },
      );
      expect(created).toMatchObject({
        category: "Craft",
        tags: ["clay", "3d"],
        requirements: ["Bring apron"],
        availableDays: [0, 6],
        fileTypes: ["Images", "Docs"],
        visibility: "public",
        availability: "available",
        status: "active",
        recurrenceFreq: "weekly",
        recurrenceInterval: 1,
        byWeekday: [1, 3],
        recurrenceCount: 2,
      });
      expect(
        (await ctx.t.run((c) => c.db.get("fileRecords", richImage.fileId)))
          ?.claimedById,
      ).toBe(eventTypeId);
      expect(
        (await ctx.t.run((c) => c.db.get("fileRecords", richSample.fileId)))
          ?.claimedById,
      ).toBe(eventTypeId);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          ...base,
          name: "Duplicate Slug",
          slug: "valid-rich",
        }),
      ).rejects.toThrow(/Event type slug already taken: valid-rich/);
      // Names with no ascii slug fall back to a generated slug.
      const { eventTypeId: fallbackId } = await ctx.tMaker.mutation(
        api.events.eventTypes.createEventType,
        {
          ...base,
          name: "!!!",
          slug: "!!!",
        },
      );
      const fallback = await getEventTypeDoc(ctx, fallbackId);
      expect(fallback?.slug).toMatch(/^event-/);
    },
    TEST_TIMEOUT,
  );

  test(
    "eventType reads/updates: slug lookup, joins, files, visibility, moderation, timeZone/capacity locks",
    async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Event Read Lab");
      const otherOrg = await createOrg(ctx, "Event Read Other");
      const harleyId = await profileIdBySubject(ctx.t, "1");
      await addMember(ctx, organizationId, harleyId);
      const dana = await createExtraUser(ctx, "read-dana", "Dana Read");
      await addMember(ctx, organizationId, dana.id);

      const priceBookId = await createPriceBook(
        ctx,
        organizationId,
        "Read Book",
      );
      await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId,
        itemId: "ticket",
        kind: "flat",
        amountCents: 1000,
      });
      await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId,
        itemId: "ticket",
        variantName: "vip",
        kind: "flat",
        amountCents: 2000,
      });
      await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId,
        itemId: "alpha",
        kind: "flat",
        amountCents: 500,
      });
      const r1 = await createResource(ctx, organizationId, "Room 1");
      const r2 = await createResource(ctx, organizationId, "Room 2");
      const otherResource = await createResource(ctx, otherOrg, "Other Room");
      const otherPriceBook = await createPriceBook(
        ctx,
        otherOrg,
        "Other Read Book",
      );
      const m1 = await createMaterial(ctx, organizationId, "PLA");
      const m2 = await createMaterial(ctx, organizationId, "PETG");
      const otherMaterial = await createMaterial(ctx, otherOrg, "Other Mat");

      const eventTypeId = await createEventType(ctx, organizationId, {
        name: "Public Pottery",
        slug: "public-pottery",
        priceBookId,
        category: "Craft",
        tags: ["clay"],
        requirements: ["Apron"],
        fileTypes: ["Images"],
        availableDays: [1, 3],
        formFields: [
          {
            key: "meal",
            label: "Meal",
            type: "select",
            options: ["veg", "meat"],
          },
        ],
      });
      const privateTypeId = await createEventType(ctx, organizationId, {
        name: "Private Pottery",
        slug: "private-pottery",
        visibility: "private",
      });
      const otherTypeId = await createEventType(ctx, otherOrg, {
        name: "Other Event",
        slug: "other-event",
      });

      // Set resources/materials with dedupe, reject cross-org, then replace.
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
          organizationId,
          eventTypeId,
          resourceIds: [otherResource],
        }),
      ).rejects.toThrow(/Resource not found in this organization/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
          organizationId,
          eventTypeId,
          materialIds: [otherMaterial],
        }),
      ).rejects.toThrow(/Material not found in this organization/);
      await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
        organizationId,
        eventTypeId,
        resourceIds: [r1, r1, r2],
      });
      await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
        organizationId,
        eventTypeId,
        resourceIds: [r2],
      });
      await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
        organizationId,
        eventTypeId,
        materialIds: [m1, m1, m2],
      });
      await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
        organizationId,
        eventTypeId,
        materialIds: [m2],
      });

      // Claim gateway images/samples on update.
      const image = await createFileRecord(
        ctx,
        organizationId,
        ctx.makerId,
        "hero.png",
      );
      const sample = await createFileRecord(
        ctx,
        organizationId,
        ctx.makerId,
        "sample.pdf",
        "application/pdf",
      );
      await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
        organizationId,
        eventTypeId,
        imageFileIds: [image.fileId],
        sampleFileIds: [sample.fileId],
      });
      const imageRecord = await ctx.t.run((c) =>
        c.db.get("fileRecords", image.fileId),
      );
      const sampleRecord = await ctx.t.run((c) =>
        c.db.get("fileRecords", sample.fileId),
      );
      expect(imageRecord).toMatchObject({
        status: "claimed",
        claimedByType: "eventType",
        claimedById: eventTypeId,
      });
      expect(sampleRecord).toMatchObject({
        status: "claimed",
        claimedByType: "eventType",
        claimedById: eventTypeId,
      });

      // Non-staff cannot use staff-only getEventTypeBySlug.
      await expect(
        ctx.tHarley.query(api.events.eventTypes.getEventTypeBySlug, {
          organizationId,
          slug: "public-pottery",
        }),
      ).rejects.toThrow(/Forbidden: insufficient-role/);
      await expect(
        ctx.tMaker.query(api.events.eventTypes.getEventTypeBySlug, {
          organizationId,
          slug: "   ",
        }),
      ).rejects.toThrow(/Event type not found in this organization/);
      await expect(
        ctx.tMaker.query(api.events.eventTypes.getEventTypeBySlug, {
          organizationId,
          slug: "missing",
        }),
      ).rejects.toThrow(/Event type not found in this organization/);
      const bySlug = await ctx.tMaker.query(
        api.events.eventTypes.getEventTypeBySlug,
        { organizationId, slug: "public-pottery" },
      );
      expect(bySlug).toMatchObject({
        _id: eventTypeId,
        category: "Craft",
        resourceIds: [r2],
        materialIds: [m2],
      });
      expect(bySlug.priceBook).not.toBeNull();
      expect(
        bySlug.priceBook?.items.map((item) => [
          item.itemId,
          item.variantName ?? "Default",
        ]),
      ).toEqual([
        ["alpha", "Default"],
        ["ticket", "Default"],
        ["ticket", "vip"],
      ]);
      expect(bySlug.images).toHaveLength(1);
      expect(bySlug.samples).toHaveLength(1);
      expect(bySlug.images[0]).toMatchObject({
        fileId: image.fileId,
        originalName: "hero.png",
        mimeType: "image/png",
      });
      expect(bySlug.samples[0]).toMatchObject({
        fileId: sample.fileId,
        originalName: "sample.pdf",
      });
      expect(JSON.stringify(bySlug)).not.toContain("imagesStorageIds");
      expect(JSON.stringify(bySlug)).not.toContain("sampleStorageIds");
      // Other-org slug lookup returns not found in this organization.
      await expect(
        ctx.tMaker.query(api.events.eventTypes.getEventTypeBySlug, {
          organizationId: otherOrg,
          slug: "public-pottery",
        }),
      ).rejects.toThrow(/Event type not found/);

      // Non-staff DTO filtering and private visibility.
      const memberList = await ctx.tHarley.query(
        api.events.eventTypes.listEventTypes,
        { organizationId },
      );
      expect(memberList.map((r) => r._id)).toEqual([eventTypeId]);
      expect(memberList[0]).not.toHaveProperty("moderationStatus");
      expect(memberList[0]).not.toHaveProperty("imagesStorageIds");
      const staffList = await ctx.tMaker.query(
        api.events.eventTypes.listEventTypes,
        { organizationId },
      );
      expect(staffList.map((r) => r._id).sort()).toEqual(
        [eventTypeId, privateTypeId].sort(),
      );
      expect(
        staffList.every((r) => typeof r.moderationStatus === "string"),
      ).toBe(true);
      await expect(
        ctx.tHarley.query(api.events.eventTypes.getEventType, {
          organizationId,
          eventTypeId: privateTypeId,
        }),
      ).rejects.toThrow(/private/);
      const privateStaff = await ctx.tMaker.query(
        api.events.eventTypes.getEventType,
        { organizationId, eventTypeId: privateTypeId },
      );
      expect(privateStaff.visibility).toBe("private");
      const publicMember = await ctx.tHarley.query(
        api.events.eventTypes.getEventType,
        { organizationId, eventTypeId },
      );
      expect(publicMember).not.toHaveProperty("moderationStatus");
      await expect(
        ctx.tMaker.query(api.events.eventTypes.getEventType, {
          organizationId,
          eventTypeId: otherTypeId,
        }),
      ).rejects.toThrow(/Event type not found in this organization/);
      await expect(
        ctx.tMaker.query(api.events.eventTypes.getEventTypeBySlug, {
          organizationId: otherOrg,
          slug: "other-event",
        }),
      ).resolves.toMatchObject({ _id: otherTypeId });

      // Update validation, no-op, fields, moderation gating, timezone after series.
      await expect(
        ctx.tHarley.mutation(api.events.eventTypes.updateEventType, {
          organizationId,
          eventTypeId,
          name: "Nope",
        }),
      ).rejects.toThrow(/insufficient-role/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
          organizationId,
          eventTypeId,
          name: "   ",
        }),
      ).rejects.toThrow(/name must not be empty/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
          organizationId,
          eventTypeId,
          description: "d".repeat(5001),
        }),
      ).rejects.toThrow(/description must be at most 5000/);
      for (const badDuration of [0, 1.5, 31 * 24 * 60 + 1]) {
        await expect(
          ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
            organizationId,
            eventTypeId,
            durationMinutes: badDuration,
          }),
        ).rejects.toThrow(/durationMinutes/);
      }
      for (const badCapacity of [0, 1.5]) {
        await expect(
          ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
            organizationId,
            eventTypeId,
            capacity: badCapacity,
          }),
        ).rejects.toThrow(/capacity/);
      }
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
          organizationId,
          eventTypeId,
          timeZone: "Bad/Zone",
        }),
      ).rejects.toThrow(/Invalid IANA time zone/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
          organizationId,
          eventTypeId,
          availableDays: [1, 1],
        }),
      ).rejects.toThrow(/availableDays has duplicates/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
          organizationId,
          eventTypeId,
          requirements: Array.from({ length: 21 }, (_, i) => `r-${i}`),
        }),
      ).rejects.toThrow(/requirements/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
          organizationId,
          eventTypeId,
          fileTypes: ["Docs", " Docs "],
        }),
      ).rejects.toThrow(/Duplicate fileType/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
          organizationId,
          eventTypeId,
          priceBookId: otherPriceBook,
        }),
      ).rejects.toThrow(/Price book not found in this organization/);
      const archivedBook = await createPriceBook(
        ctx,
        organizationId,
        "Archived Read Book",
      );
      await ctx.tMaker.mutation(api.catalog.priceBooks.archivePriceBook, {
        organizationId,
        priceBookId: archivedBook,
      });
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
          organizationId,
          eventTypeId,
          priceBookId: archivedBook,
        }),
      ).rejects.toThrow(/Price book is archived/);
      const auditsBeforeNoop = (await auditRows(ctx, organizationId)).length;
      await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
        organizationId,
        eventTypeId,
      });
      expect((await auditRows(ctx, organizationId)).length).toBe(
        auditsBeforeNoop,
      );
      await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
        organizationId,
        eventTypeId,
        name: "Updated Pottery",
        description: "updated",
        durationMinutes: 90,
        category: "Digital",
        tags: ["laser"],
        requirements: ["Gloves"],
        fileTypes: ["Docs"],
        availableDays: [2],
        availability: "unavailable",
        registrationMode: "approval",
        visibility: "unlisted",
        formFields: [{ key: "note", label: "Note", type: "text" }],
        imageFileIds: [],
        sampleFileIds: [],
      });
      const updated = await ctx.tMaker.query(
        api.events.eventTypes.getEventType,
        { organizationId, eventTypeId },
      );
      expect(updated).toMatchObject({
        name: "Updated Pottery",
        description: "updated",
        durationMinutes: 90,
        category: "Digital",
        tags: ["laser"],
        requirements: ["Gloves"],
        fileTypes: ["Docs"],
        availableDays: [2],
        availability: "unavailable",
        registrationMode: "approval",
        visibility: "unlisted",
        formFields: [{ key: "note", label: "Note", type: "text" }],
      });
      const updatedPriceBook = await createPriceBook(
        ctx,
        organizationId,
        "Updated Price Book",
      );
      await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
        organizationId,
        eventTypeId,
        priceBookId: updatedPriceBook,
        category: "",
      });
      const reassigned = await ctx.tMaker.query(
        api.events.eventTypes.getEventType,
        { organizationId, eventTypeId },
      );
      expect(reassigned.priceBookId).toBe(updatedPriceBook);
      expect(reassigned.category).toBeUndefined();
      // Changing timeZone before any series is allowed; after a series it is locked.
      await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
        organizationId,
        eventTypeId,
        timeZone: "UTC",
      });
      await createSeries(
        ctx,
        organizationId,
        eventTypeId,
        nextMonday9am(),
        nextMonday9am() + 90 * 60_000,
      );
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
          organizationId,
          eventTypeId,
          timeZone: "Asia/Tokyo",
        }),
      ).rejects.toThrow(/timeZone cannot be changed after series/);
      await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
        organizationId,
        eventTypeId,
        timeZone: "UTC",
      });

      // Capacity update propagates to future scheduled occurrences and promotes
      // waitlisted attendees FIFO; past occurrences keep their capacity.
      const capTypeId = await createEventType(ctx, organizationId, {
        name: "Capacity Type",
        slug: "capacity-type",
        capacity: 1,
      });
      const start = nextMonday9am() + 2 * DAY;
      const { occurrenceId: futureOcc } = await createOccurrence(
        ctx,
        organizationId,
        capTypeId,
        { startsAt: start, endsAt: start + HOUR },
      );
      const { occurrenceId: pastOcc } = await createOccurrence(
        ctx,
        organizationId,
        capTypeId,
        { startsAt: start - 10 * DAY, endsAt: start - 10 * DAY + HOUR },
      );
      await ctx.tHarley.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: futureOcc },
      );
      const waitReg = await dana.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: futureOcc },
      );
      expect(waitReg.status).toBe("waitlisted");
      await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
        organizationId,
        eventTypeId: capTypeId,
        capacity: 2,
      });
      const futureDoc = await getOccurrenceDoc(ctx, futureOcc);
      const pastDoc = await getOccurrenceDoc(ctx, pastOcc);
      expect(futureDoc?.capacity).toBe(2);
      expect(futureDoc?.registeredCount).toBe(2);
      expect(pastDoc?.capacity).toBe(1);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
          organizationId,
          eventTypeId: capTypeId,
          capacity: 1,
        }),
      ).rejects.toThrow(/cannot be below current registrations \(2 seated\)/);
      expect((await getOccurrenceDoc(ctx, futureOcc))?.capacity).toBe(2);
      expect(
        (await getRegistrationDoc(ctx, waitReg.registrationId))?.status,
      ).toBe("registered");

      // Fail-closed moderation hides pending event types from non-staff lists/reads.
      await withEnv(
        { OPENAI_API_KEY: undefined, ALLOW_UNMODERATED_TEXT: undefined },
        async () => {
          const pendingId = await createEventType(ctx, organizationId, {
            name: "Pending Mod Type",
            slug: "pending-mod-type",
          });
          expect(
            await ctx.tHarley.query(api.events.eventTypes.listEventTypes, {
              organizationId,
            }),
          ).not.toContainEqual(expect.objectContaining({ _id: pendingId }));
          await expect(
            ctx.tHarley.query(api.events.eventTypes.getEventType, {
              organizationId,
              eventTypeId: pendingId,
            }),
          ).rejects.toThrow(/not available/);
          const staffDoc = await ctx.tMaker.query(
            api.events.eventTypes.getEventType,
            { organizationId, eventTypeId: pendingId },
          );
          expect(staffDoc.moderationStatus).toBe("pending");
        },
      );
    },
    TEST_TIMEOUT,
  );
});

describe("events subsystem occurrences comprehensive", () => {
  test(
    "occurrence create/update validation, series rules, materialize conflicts and listing visibility",
    async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Occurrence Deep Lab");
      const otherOrg = await createOrg(ctx, "Occurrence Deep Other");
      const harleyId = await profileIdBySubject(ctx.t, "1");
      await addMember(ctx, organizationId, harleyId);

      const r1 = await createResource(ctx, organizationId, "Room A");
      const otherResource = await createResource(ctx, otherOrg, "Other Room");
      const maintenanceResource = await createResource(
        ctx,
        organizationId,
        "Maint Room",
        1,
        "maintenance",
      );
      const m1 = await createMaterial(ctx, organizationId, "PLA");
      const emptyMaterial = await createMaterial(
        ctx,
        organizationId,
        "Empty",
        0,
      );
      const otherMaterial = await createMaterial(ctx, otherOrg, "Other Mat");

      const typeId = await createEventType(ctx, organizationId, {
        name: "Single Deep",
        slug: "single-deep",
        capacity: 5,
      });
      await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
        organizationId,
        eventTypeId: typeId,
        resourceIds: [r1],
      });
      await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
        organizationId,
        eventTypeId: typeId,
        materialIds: [m1],
      });
      const otherTypeId = await createEventType(ctx, otherOrg, {
        name: "Other Deep",
        slug: "other-deep",
      });
      const start = nextMonday9am();

      // createOccurrence validation failures.
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
          organizationId,
          eventTypeId: typeId,
          startsAt: start,
          endsAt: start + 31 * DAY + 1,
        }),
      ).rejects.toThrow(/must not exceed 31 days/);
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
          organizationId,
          eventTypeId: typeId,
          startsAt: start,
          endsAt: start + HOUR,
          capacity: 0,
        }),
      ).rejects.toThrow(/capacity must be a positive integer/);
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
          organizationId,
          eventTypeId: typeId,
          startsAt: start,
          endsAt: start + HOUR,
          resourceIds: [otherResource],
        }),
      ).rejects.toThrow(/Resource not found in this organization/);
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
          organizationId,
          eventTypeId: typeId,
          startsAt: start,
          endsAt: start + HOUR,
          resourceIds: [maintenanceResource],
        }),
      ).rejects.toThrow(/is maintenance/);
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
          organizationId,
          eventTypeId: typeId,
          startsAt: start,
          endsAt: start + HOUR,
          materialIds: [otherMaterial],
        }),
      ).rejects.toThrow(/Material not found in this organization/);
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
          organizationId,
          eventTypeId: typeId,
          startsAt: start,
          endsAt: start + HOUR,
          materialIds: [emptyMaterial],
        }),
      ).rejects.toThrow(/out of stock/);
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.createOccurrence, {
          organizationId,
          eventTypeId: otherTypeId,
          startsAt: start,
          endsAt: start + HOUR,
        }),
      ).rejects.toThrow(/Event type not found in this organization/);

      const { occurrenceId: mainOcc } = await createOccurrence(
        ctx,
        organizationId,
        typeId,
        { startsAt: start },
      );
      const mainDoc = await getOccurrenceDoc(ctx, mainOcc);
      expect(mainDoc).toMatchObject({
        capacity: 5,
        registeredCount: 0,
        status: "scheduled",
        resourceIds: [r1],
        materialIds: [m1],
        originalStartsAt: start,
      });
      expect(await auditActions(ctx, organizationId)).toContain(
        "occurrence.created",
      );
      // No-op update writes nothing.
      const auditsBefore = (await auditRows(ctx, organizationId)).length;
      expect(
        await ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
          organizationId,
          occurrenceId: mainOcc,
        }),
      ).toEqual({ occurrenceId: mainOcc, changed: false });
      expect((await auditRows(ctx, organizationId)).length).toBe(auditsBefore);

      // updateOccurrence validation failures.
      const otherOcc = await createOccurrence(ctx, otherOrg, otherTypeId, {
        startsAt: start + 3 * DAY,
      });
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
          organizationId,
          occurrenceId: otherOcc.occurrenceId,
        }),
      ).rejects.toThrow(/Occurrence not found in this organization/);
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
          organizationId,
          occurrenceId: mainOcc,
          capacity: 0,
        }),
      ).rejects.toThrow(/capacity must be a positive integer/);
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
          organizationId,
          occurrenceId: mainOcc,
          startsAt: start,
          endsAt: start + 32 * DAY,
        }),
      ).rejects.toThrow(/must not exceed 31 days/);
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
          organizationId,
          occurrenceId: mainOcc,
          resourceIds: [otherResource],
        }),
      ).rejects.toThrow(/Resource not found in this organization/);
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
          organizationId,
          occurrenceId: mainOcc,
          resourceIds: [maintenanceResource],
        }),
      ).rejects.toThrow(/is maintenance/);
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
          organizationId,
          occurrenceId: mainOcc,
          materialIds: [otherMaterial],
        }),
      ).rejects.toThrow(/Material not found in this organization/);
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
          organizationId,
          occurrenceId: mainOcc,
          materialIds: [emptyMaterial],
        }),
      ).rejects.toThrow(/out of stock/);
      // Cancelled/completed occurrences and archived event types cannot update.
      const { occurrenceId: cancelledOcc } = await createOccurrence(
        ctx,
        organizationId,
        typeId,
        { startsAt: start + 4 * HOUR },
      );
      await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
        organizationId,
        occurrenceId: cancelledOcc,
      });
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
          organizationId,
          occurrenceId: cancelledOcc,
          capacity: 4,
        }),
      ).rejects.toThrow(/Only a scheduled occurrence can be updated/);
      const { occurrenceId: completedOcc } = await createOccurrence(
        ctx,
        organizationId,
        typeId,
        { startsAt: start + 5 * HOUR },
      );
      await ctx.tMaker.mutation(api.events.occurrences.completeOccurrence, {
        organizationId,
        occurrenceId: completedOcc,
      });
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
          organizationId,
          occurrenceId: completedOcc,
          capacity: 4,
        }),
      ).rejects.toThrow(/Only a scheduled occurrence can be updated/);
      const archivedTypeId = await createEventType(ctx, organizationId, {
        name: "Archived Update",
        slug: "archived-update",
      });
      const { occurrenceId: archivedOcc } = await createOccurrence(
        ctx,
        organizationId,
        archivedTypeId,
        { startsAt: start + 6 * HOUR },
      );
      await ctx.t.run((c) =>
        c.db.patch("eventTypes", archivedTypeId, { status: "archived" }),
      );
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.updateOccurrence, {
          organizationId,
          occurrenceId: archivedOcc,
          capacity: 4,
        }),
      ).rejects.toThrow(/Event type is archived/);

      // Weekly, monthly and yearly series recurrence branches.
      const localNow = new Date(Date.now() + 480 * 60_000);
      const localYear = localNow.getUTCFullYear();
      const localMonth = localNow.getUTCMonth();
      const nextMonthFirst = Date.UTC(localYear, localMonth + 1, 1, 1, 0, 0);
      const nextYearFirst = Date.UTC(localYear + 1, 0, 1, 1, 0, 0);
      const weeklyType = await createEventType(ctx, organizationId, {
        name: "Weekly Type",
        slug: "weekly-type",
        recurrenceFreq: "weekly",
        recurrenceInterval: 1,
        byWeekday: [1, 3],
        recurrenceCount: 2,
      });
      const weeklySeries = await createSeries(
        ctx,
        organizationId,
        weeklyType,
        start,
      );
      expect(weeklySeries).toMatchObject({ inserted: 2, skipped: 0 });
      expect(weeklySeries.conflicts).toEqual([]);
      const weeklyOccs = await ctx.tMaker.query(
        api.events.occurrences.listOccurrencesBySeries,
        { organizationId, seriesId: weeklySeries.seriesId },
      );
      expect(weeklyOccs.map((o) => dayKeyWithOffset(o.startsAt))).toEqual([
        dayKeyWithOffset(start),
        dayKeyWithOffset(start + 2 * DAY),
      ]);
      const monthlyType = await createEventType(ctx, organizationId, {
        name: "Monthly Type",
        slug: "monthly-type",
        recurrenceFreq: "monthly",
        recurrenceInterval: 1,
        byMonthDay: [1],
        recurrenceCount: 2,
      });
      const monthlySeries = await createSeries(
        ctx,
        organizationId,
        monthlyType,
        nextMonthFirst,
      );
      expect(monthlySeries.inserted).toBe(2);
      const monthlyOccs = await ctx.tMaker.query(
        api.events.occurrences.listOccurrencesBySeries,
        { organizationId, seriesId: monthlySeries.seriesId },
      );
      expect(monthlyOccs.map((o) => dayKeyWithOffset(o.startsAt))).toEqual([
        dayKeyWithOffset(nextMonthFirst),
        dayKeyWithOffset(Date.UTC(localYear, localMonth + 2, 1, 1, 0, 0)),
      ]);
      const yearlyType = await createEventType(ctx, organizationId, {
        name: "Yearly Type",
        slug: "yearly-type",
        recurrenceFreq: "yearly",
        recurrenceInterval: 1,
        byMonthDay: [1],
        recurrenceCount: 2,
      });
      const yearlySeries = await createSeries(
        ctx,
        organizationId,
        yearlyType,
        nextYearFirst,
      );
      expect(yearlySeries.inserted).toBe(2);
      const yearlyOccs = await ctx.tMaker.query(
        api.events.occurrences.listOccurrencesBySeries,
        { organizationId, seriesId: yearlySeries.seriesId },
      );
      expect(yearlyOccs.map((o) => dayKeyWithOffset(o.startsAt))).toEqual([
        dayKeyWithOffset(nextYearFirst),
        dayKeyWithOffset(Date.UTC(localYear + 2, 0, 1, 1, 0, 0)),
      ]);

      // createEventSeries error branches.
      const archivedSeriesType = await createEventType(ctx, organizationId, {
        name: "Archived Series",
        slug: "archived-series",
      });
      await ctx.t.run((c) =>
        c.db.patch("eventTypes", archivedSeriesType, { status: "archived" }),
      );
      await expect(
        createSeries(ctx, organizationId, archivedSeriesType, start),
      ).rejects.toThrow(/Event type is archived/);
      await expect(
        createSeries(ctx, organizationId, typeId, start, start),
      ).rejects.toThrow(/firstEndTime must be after firstStartTime/);
      await expect(
        createSeries(ctx, organizationId, typeId, start, start + 2 * HOUR),
      ).rejects.toThrow(/durationMinutes/);
      await expect(
        createSeries(
          ctx,
          organizationId,
          typeId,
          Date.now() - HOUR,
          Date.now(),
        ),
      ).rejects.toThrow(/Series cannot start in the past/);
      const weeklyNoMonday = await createEventType(ctx, organizationId, {
        name: "Weekly Anchor",
        slug: "weekly-anchor",
        recurrenceFreq: "weekly",
        recurrenceInterval: 1,
        byWeekday: [1],
        recurrenceCount: 1,
      });
      await expect(
        createSeries(
          ctx,
          organizationId,
          weeklyNoMonday,
          start + DAY,
          start + DAY + HOUR,
        ),
      ).rejects.toThrow(/does not match the recurrence/);
      for (const badTime of [Number.NaN, 9e15]) {
        await expect(
          createSeries(ctx, organizationId, typeId, badTime, badTime + HOUR),
        ).rejects.toThrow(/firstStartTime must be a safe-integer/);
      }

      // Materialize: resource maintenance, material out-of-stock, deleted
      // material, deleted resource, success and idempotent repeat.
      const rConflict = await createResource(ctx, organizationId, "Conflict R");
      const mConflict = await createMaterial(ctx, organizationId, "Conflict M");
      const dailyType = await createEventType(ctx, organizationId, {
        name: "Daily Materialize",
        slug: "daily-materialize",
        recurrenceFreq: "daily",
        recurrenceInterval: 1,
        recurrenceCount: 1,
      });
      await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
        organizationId,
        eventTypeId: dailyType,
        resourceIds: [rConflict],
      });
      await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeMaterials, {
        organizationId,
        eventTypeId: dailyType,
        materialIds: [mConflict],
      });
      const materializeStart = start + 12 * DAY;
      const dailySeries = await createSeries(
        ctx,
        organizationId,
        dailyType,
        materializeStart,
      );
      expect(dailySeries.inserted).toBe(1);
      await ctx.t.run((c) =>
        c.db.patch("eventTypes", dailyType, { recurrenceCount: 2 }),
      );
      await ctx.t.run((c) =>
        c.db.patch("catalogResources", rConflict, { status: "maintenance" }),
      );
      const maintResult = await ctx.tMaker.mutation(
        api.events.occurrences.materializeOccurrences,
        { organizationId, seriesId: dailySeries.seriesId },
      );
      expect(maintResult).toMatchObject({ inserted: 0, skipped: 2 });
      expect(maintResult.conflicts).toHaveLength(1);
      expect(maintResult.conflicts[0]).toMatch(/is maintenance/);
      await ctx.t.run((c) =>
        c.db.patch("catalogResources", rConflict, { status: "available" }),
      );
      await ctx.t.run((c) =>
        c.db.patch("catalogMaterials", mConflict, { currentStockMilli: 0 }),
      );
      const stockResult = await ctx.tMaker.mutation(
        api.events.occurrences.materializeOccurrences,
        { organizationId, seriesId: dailySeries.seriesId },
      );
      expect(stockResult).toMatchObject({ inserted: 0, skipped: 2 });
      expect(stockResult.conflicts[0]).toMatch(/out of stock/);
      await ctx.t.run((c) =>
        c.db.patch("catalogMaterials", mConflict, { currentStockMilli: 5000 }),
      );
      await ctx.t.run((c) => c.db.delete("catalogMaterials", mConflict));
      const deletedMaterialResult = await ctx.tMaker.mutation(
        api.events.occurrences.materializeOccurrences,
        { organizationId, seriesId: dailySeries.seriesId },
      );
      expect(deletedMaterialResult).toMatchObject({ inserted: 0, skipped: 2 });
      expect(deletedMaterialResult.conflicts[0]).toMatch(
        /material .* not found \(deleted\)/,
      );

      const rConflict2 = await createResource(
        ctx,
        organizationId,
        "Conflict R2",
      );
      const dailyType2 = await createEventType(ctx, organizationId, {
        name: "Daily Materialize Deleted",
        slug: "daily-materialize-deleted",
        recurrenceFreq: "daily",
        recurrenceInterval: 1,
        recurrenceCount: 1,
      });
      await ctx.tMaker.mutation(api.events.eventTypes.setEventTypeResources, {
        organizationId,
        eventTypeId: dailyType2,
        resourceIds: [rConflict2],
      });
      const dailySeries2 = await createSeries(
        ctx,
        organizationId,
        dailyType2,
        start + 20 * DAY,
      );
      await ctx.t.run((c) =>
        c.db.patch("eventTypes", dailyType2, { recurrenceCount: 2 }),
      );
      await ctx.t.run((c) => c.db.delete("catalogResources", rConflict2));
      const deletedResourceResult = await ctx.tMaker.mutation(
        api.events.occurrences.materializeOccurrences,
        { organizationId, seriesId: dailySeries2.seriesId },
      );
      expect(deletedResourceResult).toMatchObject({ inserted: 0, skipped: 2 });
      expect(deletedResourceResult.conflicts[0]).toMatch(
        /resource .* not found \(deleted\)/,
      );

      const plainType = await createEventType(ctx, organizationId, {
        name: "Daily Materialize Success",
        slug: "daily-materialize-success",
        recurrenceFreq: "daily",
        recurrenceInterval: 1,
        recurrenceCount: 1,
      });
      const plainStart = start + 30 * DAY;
      const plainSeries = await createSeries(
        ctx,
        organizationId,
        plainType,
        plainStart,
      );
      await ctx.t.run((c) =>
        c.db.patch("eventTypes", plainType, { recurrenceCount: 2 }),
      );
      const insertedResult = await ctx.tMaker.mutation(
        api.events.occurrences.materializeOccurrences,
        { organizationId, seriesId: plainSeries.seriesId },
      );
      expect(insertedResult).toMatchObject({ inserted: 1, skipped: 1 });
      expect(insertedResult.conflicts).toEqual([]);
      const plainOccs = await ctx.tMaker.query(
        api.events.occurrences.listOccurrencesBySeries,
        { organizationId, seriesId: plainSeries.seriesId },
      );
      expect(plainOccs).toHaveLength(2);
      expect(plainOccs[1]?.startsAt).toBe(plainStart + DAY);
      expect(plainOccs[1]?.originalStartsAt).toBe(plainStart + DAY);
      const repeatResult = await ctx.tMaker.mutation(
        api.events.occurrences.materializeOccurrences,
        { organizationId, seriesId: plainSeries.seriesId },
      );
      expect(repeatResult).toMatchObject({ inserted: 0, skipped: 2 });
      const materializedAudits = (await auditRows(ctx, organizationId)).filter(
        (row) => row.action === "occurrence.materialized",
      );
      expect(
        materializedAudits.some((row) => row.details?.includes("inserted=1")),
      ).toBe(true);

      // materializeOccurrences error guards.
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.materializeOccurrences, {
          organizationId,
          seriesId: weeklySeries.seriesId as Id<"eventSeries">,
          rangeStart: Number.NaN,
        }),
      ).rejects.toThrow(/rangeStart must be a safe-integer/);
      const inactiveSeries = await createSeries(
        ctx,
        organizationId,
        plainType,
        start + 40 * DAY,
      );
      await ctx.t.run((c) =>
        c.db.patch("eventSeries", inactiveSeries.seriesId, {
          status: "cancelled",
        }),
      );
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.materializeOccurrences, {
          organizationId,
          seriesId: inactiveSeries.seriesId,
        }),
      ).rejects.toThrow(/Series is not active/);
      const archivedSeries = await createSeries(
        ctx,
        organizationId,
        typeId,
        start + 41 * DAY,
      );
      await ctx.t.run((c) =>
        c.db.patch("eventTypes", typeId, { status: "archived" }),
      );
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.materializeOccurrences, {
          organizationId,
          seriesId: archivedSeries.seriesId,
        }),
      ).rejects.toThrow(/Event type is archived/);
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.materializeOccurrences, {
          organizationId,
          seriesId: otherOcc.eventSeriesId,
        }),
      ).rejects.toThrow(/Series not found in this organization/);

      // listOccurrencesBySeries visibility and staff tier.
      await ctx.t.run((c) =>
        c.db.patch("eventTypes", typeId, { status: "active" }),
      );
      const publicList = await ctx.tHarley.query(
        api.events.occurrences.listOccurrencesBySeries,
        { organizationId, seriesId: archivedSeries.seriesId },
      );
      expect(publicList).toHaveLength(1);
      expect(publicList[0]).toMatchObject({
        eventTypeName: "Single Deep",
        eventTypeVisibility: "public",
        eventTypeStatus: "active",
        remainingCapacity: 5,
      });
      const privateType = await createEventType(ctx, organizationId, {
        name: "Private Occ Type",
        slug: "private-occ-type",
        visibility: "private",
      });
      const privateSeries = await createSeries(
        ctx,
        organizationId,
        privateType,
        start + 42 * DAY,
      );
      await expect(
        ctx.tHarley.query(api.events.occurrences.listOccurrencesBySeries, {
          organizationId,
          seriesId: privateSeries.seriesId,
        }),
      ).rejects.toThrow(/Forbidden: this event is not visible to you/);
      expect(
        await ctx.tMaker.query(api.events.occurrences.listOccurrencesBySeries, {
          organizationId,
          seriesId: privateSeries.seriesId,
        }),
      ).toHaveLength(1);
      const pendingSeries = await createSeries(
        ctx,
        organizationId,
        weeklyNoMonday,
        nextMonday9am() + 7 * DAY,
      );
      await ctx.t.run((c) =>
        c.db.patch("eventTypes", weeklyNoMonday, {
          moderationStatus: "pending",
        }),
      );
      await expect(
        ctx.tHarley.query(api.events.occurrences.listOccurrencesBySeries, {
          organizationId,
          seriesId: pendingSeries.seriesId,
        }),
      ).rejects.toThrow(/not visible/);
      expect(
        await ctx.tMaker.query(api.events.occurrences.listOccurrencesBySeries, {
          organizationId,
          seriesId: pendingSeries.seriesId,
        }),
      ).toHaveLength(1);
      await expect(
        ctx.tMaker.query(api.events.occurrences.listOccurrencesBySeries, {
          organizationId,
          seriesId: otherOcc.eventSeriesId,
        }),
      ).rejects.toThrow(/Series not found in this organization/);

      // listUpcomingOccurrences visibility, ordering, moderation and bounds.
      for (const badLimit of [0, 201, 1.5, Number.NaN]) {
        await expect(
          ctx.tMaker.query(api.events.occurrences.listUpcomingOccurrences, {
            organizationId,
            limit: badLimit,
          }),
        ).rejects.toThrow(/limit must be an integer in \[1, 200\]/);
      }
      const upcomingBase = nextMonday9am() + 60 * DAY;
      const pubType = await createEventType(ctx, organizationId, {
        name: "Upcoming Public",
        slug: "upcoming-public",
      });
      const pubOcc = await createOccurrence(ctx, organizationId, pubType, {
        startsAt: upcomingBase,
      });
      const privUpcomingType = await createEventType(ctx, organizationId, {
        name: "Upcoming Private",
        slug: "upcoming-private",
        visibility: "private",
      });
      const privOcc = await createOccurrence(
        ctx,
        organizationId,
        privUpcomingType,
        { startsAt: upcomingBase + HOUR },
      );
      const modUpcomingType = await createEventType(ctx, organizationId, {
        name: "Upcoming Pending",
        slug: "upcoming-pending",
      });
      await ctx.t.run((c) =>
        c.db.patch("eventTypes", modUpcomingType, {
          moderationStatus: "pending",
        }),
      );
      const modOcc = await createOccurrence(
        ctx,
        organizationId,
        modUpcomingType,
        { startsAt: upcomingBase + 2 * HOUR },
      );
      const archivedUpcomingType = await createEventType(ctx, organizationId, {
        name: "Upcoming Archived",
        slug: "upcoming-archived",
      });
      const archivedUpOcc = await createOccurrence(
        ctx,
        organizationId,
        archivedUpcomingType,
        { startsAt: upcomingBase + 3 * HOUR },
      );
      await ctx.t.run((c) =>
        c.db.patch("eventTypes", archivedUpcomingType, { status: "archived" }),
      );
      const cancelledUpOcc = await createOccurrence(
        ctx,
        organizationId,
        pubType,
        { startsAt: upcomingBase + 4 * HOUR },
      );
      await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
        organizationId,
        occurrenceId: cancelledUpOcc.occurrenceId,
      });
      await createOccurrence(ctx, organizationId, pubType, {
        startsAt: Date.now() - 2 * DAY,
        endsAt: Date.now() - 2 * DAY + HOUR,
      });

      const memberUpcoming = await ctx.tHarley.query(
        api.events.occurrences.listUpcomingOccurrences,
        { organizationId },
      );
      expect(memberUpcoming.map((row) => row._id)).toContain(
        pubOcc.occurrenceId,
      );
      expect(
        memberUpcoming.some((row) => row._id === privOcc.occurrenceId),
      ).toBe(false);
      expect(
        memberUpcoming.some((row) => row._id === modOcc.occurrenceId),
      ).toBe(false);
      expect(
        memberUpcoming.some((row) => row._id === archivedUpOcc.occurrenceId),
      ).toBe(false);
      expect(
        memberUpcoming.some((row) => row._id === cancelledUpOcc.occurrenceId),
      ).toBe(false);
      expect(memberUpcoming.every((row) => row.startsAt >= Date.now())).toBe(
        true,
      );
      const memberLimited = await ctx.tHarley.query(
        api.events.occurrences.listUpcomingOccurrences,
        { organizationId, limit: 1 },
      );
      expect(memberLimited).toHaveLength(1);
      const staffUpcoming = await ctx.tMaker.query(
        api.events.occurrences.listUpcomingOccurrences,
        { organizationId },
      );
      const staffIds = staffUpcoming.map((row) => row._id);
      expect(staffIds).toContain(pubOcc.occurrenceId);
      expect(staffIds).toContain(privOcc.occurrenceId);
      expect(staffIds).toContain(modOcc.occurrenceId);
      expect(staffIds).not.toContain(archivedUpOcc.occurrenceId);
      expect(staffIds).not.toContain(cancelledUpOcc.occurrenceId);
      const pubRow = staffUpcoming.find(
        (row) => row._id === pubOcc.occurrenceId,
      );
      expect(pubRow).toMatchObject({
        eventTypeName: "Upcoming Public",
        eventTypeVisibility: "public",
        eventTypeStatus: "active",
        remainingCapacity: 5,
      });
      const staffLimited = await ctx.tMaker.query(
        api.events.occurrences.listUpcomingOccurrences,
        { organizationId, limit: 1 },
      );
      expect(staffLimited).toHaveLength(1);
    },
    TEST_TIMEOUT,
  );

  test(
    "cancelOccurrence/completeOccurrence status guards, cascades, reminders and registration outcomes",
    async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Occurrence Lifecycle Lab");
      const otherOrg = await createOrg(ctx, "Occurrence Lifecycle Other");
      const harleyId = await profileIdBySubject(ctx.t, "1");
      await addMember(ctx, organizationId, harleyId);
      const dana = await createExtraUser(ctx, "life-dana", "Dana Life");
      const eve = await createExtraUser(ctx, "life-eve", "Eve Life");
      const frank = await createExtraUser(ctx, "life-frank", "Frank Life");
      const grace = await createExtraUser(ctx, "life-grace", "Grace Life");
      for (const user of [dana, eve, frank, grace]) {
        await addMember(ctx, organizationId, user.id);
      }

      const otherTypeId = await createEventType(ctx, otherOrg, {
        name: "Other Life Type",
        slug: "other-life-type",
      });
      const otherOcc = await createOccurrence(ctx, otherOrg, otherTypeId, {
        startsAt: nextMonday9am(),
      });
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
          organizationId,
          occurrenceId: otherOcc.occurrenceId,
        }),
      ).rejects.toThrow(/Occurrence not found in this organization/);
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.completeOccurrence, {
          organizationId,
          occurrenceId: otherOcc.occurrenceId,
        }),
      ).rejects.toThrow(/Occurrence not found in this organization/);

      const typeId = await createEventType(ctx, organizationId, {
        name: "Lifecycle Class",
        slug: "lifecycle-class",
        capacity: 5,
      });
      const start = nextMonday9am();
      const { occurrenceId } = await createOccurrence(
        ctx,
        organizationId,
        typeId,
        { startsAt: start },
      );
      // Staff-only guards.
      const rA = await ctx.tHarley.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId },
      );
      const rB = await dana.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId },
      );
      const rC = await eve.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId },
      );
      const rD = await frank.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId },
      );
      await ctx.tMaker.mutation(api.events.registrations.confirmRegistration, {
        organizationId,
        registrationId: rB.registrationId,
      });
      await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
        organizationId,
        registrationId: rC.registrationId,
      });
      await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
        organizationId,
        registrationId: rD.registrationId,
      });
      await ctx.tMaker.mutation(
        api.events.registrations.markAttendedRegistration,
        { organizationId, registrationId: rD.registrationId },
      );
      await expect(
        ctx.tHarley.mutation(api.events.occurrences.cancelOccurrence, {
          organizationId,
          occurrenceId,
        }),
      ).rejects.toThrow(/insufficient-role/);
      await expect(
        ctx.tHarley.mutation(api.events.occurrences.completeOccurrence, {
          organizationId,
          occurrenceId,
        }),
      ).rejects.toThrow(/insufficient-role/);

      // Seed an occurrence reminder to verify completion cancels it.
      await ctx.t.run((c) =>
        c.db.insert("reminders", {
          organizationId,
          recipientProfileId: dana.id,
          aggregateType: "occurrence",
          aggregateId: occurrenceId,
          reminderKey: "occ-complete",
          referenceTime: start,
          offsetMinutesBefore: 60,
          fireAt: start - HOUR,
          channel: "email",
          status: "scheduled",
          idempotencyKey: "occ-complete-reminder",
          context: "{}",
        }),
      );
      await ctx.tMaker.mutation(api.events.occurrences.completeOccurrence, {
        organizationId,
        occurrenceId,
      });
      const completedDoc = await getOccurrenceDoc(ctx, occurrenceId);
      expect(completedDoc).toMatchObject({
        status: "completed",
        registeredCount: 2,
      });
      expect((await getRegistrationDoc(ctx, rA.registrationId))?.status).toBe(
        "noShow",
      );
      expect((await getRegistrationDoc(ctx, rB.registrationId))?.status).toBe(
        "noShow",
      );
      expect((await getRegistrationDoc(ctx, rC.registrationId))?.status).toBe(
        "checkedIn",
      );
      expect((await getRegistrationDoc(ctx, rD.registrationId))?.status).toBe(
        "attended",
      );
      const reminder = await ctx.t.run(async (c) =>
        (await c.db.query("reminders").collect()).find(
          (row) => row.idempotencyKey === "occ-complete-reminder",
        ),
      );
      expect(reminder?.status).toBe("cancelled");
      expect(await auditActions(ctx, organizationId)).toContain(
        "occurrence.completed",
      );
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.completeOccurrence, {
          organizationId,
          occurrenceId,
        }),
      ).rejects.toThrow(/Only a scheduled occurrence can be completed/);

      // Waitlisted and pendingApproval rows are cancelled on completion.
      const waitType = await createEventType(ctx, organizationId, {
        name: "Waitlist Complete",
        slug: "waitlist-complete",
        capacity: 1,
      });
      const waitStart = start + DAY;
      const { occurrenceId: waitOcc } = await createOccurrence(
        ctx,
        organizationId,
        waitType,
        { startsAt: waitStart, endsAt: waitStart + HOUR },
      );
      const seated = await ctx.tHarley.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: waitOcc },
      );
      const waitlisted = await dana.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: waitOcc },
      );
      expect(seated.status).toBe("registered");
      expect(waitlisted.status).toBe("waitlisted");
      await ctx.tMaker.mutation(api.events.occurrences.completeOccurrence, {
        organizationId,
        occurrenceId: waitOcc,
      });
      expect(
        (await getRegistrationDoc(ctx, waitlisted.registrationId))?.status,
      ).toBe("cancelled");
      expect((await getOccurrenceDoc(ctx, waitOcc))?.registeredCount).toBe(0);

      // Cancelling a completed occurrence throws; cancelling a cancelled one is
      // idempotent and writes no extra audit/domain event.
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
          organizationId,
          occurrenceId,
        }),
      ).rejects.toThrow(/A completed occurrence cannot be cancelled/);

      // Cancel cascade: registered+waitlisted cancel, attended/checkedIn stay,
      // reminders/notifications cancel, and linked claimed bookings block.
      const cancelType = await createEventType(ctx, organizationId, {
        name: "Cancel Lifecycle",
        slug: "cancel-lifecycle",
        capacity: 3,
      });
      const cancelStart = start + 2 * DAY;
      const { occurrenceId: cancelOcc } = await createOccurrence(
        ctx,
        organizationId,
        cancelType,
        { startsAt: cancelStart, endsAt: cancelStart + HOUR },
      );
      const reg1 = await ctx.tHarley.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: cancelOcc },
      );
      const reg2 = await dana.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: cancelOcc },
      );
      const reg3 = await eve.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: cancelOcc },
      );
      await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
        organizationId,
        registrationId: reg3.registrationId,
      });
      const reg4 = await frank.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: cancelOcc },
      );
      expect(reg4.status).toBe("waitlisted");
      const regAttended = await grace.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: cancelOcc },
      );
      expect(regAttended.status).toBe("waitlisted");
      // Fill capacity: cancel? Use capacity 3 seated (reg1, reg2, reg3), reg4/
      // regAttended waitlisted. Mark one attended via direct patch to assert it
      // survives cancellation.
      await ctx.t.run((c) =>
        c.db.patch("registrations", reg2.registrationId, {
          status: "attended",
        }),
      );
      await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
        organizationId,
        occurrenceId: cancelOcc,
      });
      expect(await getOccurrenceDoc(ctx, cancelOcc)).toMatchObject({
        status: "cancelled",
        registeredCount: 1,
      });
      expect((await getRegistrationDoc(ctx, reg1.registrationId))?.status).toBe(
        "cancelled",
      );
      expect((await getRegistrationDoc(ctx, reg2.registrationId))?.status).toBe(
        "attended",
      );
      expect((await getRegistrationDoc(ctx, reg3.registrationId))?.status).toBe(
        "cancelled",
      );
      expect((await getRegistrationDoc(ctx, reg4.registrationId))?.status).toBe(
        "cancelled",
      );
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.completeOccurrence, {
          organizationId,
          occurrenceId: cancelOcc,
        }),
      ).rejects.toThrow(/Only a scheduled occurrence can be completed/);

      // Claimed linked booking blocks cancellation.
      const priceBookId = await createPriceBook(
        ctx,
        organizationId,
        "Claim Book",
      );
      await ctx.tMaker.mutation(api.catalog.priceBooks.addPriceItem, {
        organizationId,
        priceBookId,
        itemId: "ticket",
        kind: "flat",
        amountCents: 1000,
      });
      const claimedType = await createEventType(ctx, organizationId, {
        name: "Claimed Guard",
        slug: "claimed-guard",
        capacity: 5,
        priceBookId,
      });
      const claimedStart = start + 3 * DAY;
      const { occurrenceId: claimedOcc } = await createOccurrence(
        ctx,
        organizationId,
        claimedType,
        { startsAt: claimedStart, endsAt: claimedStart + HOUR },
      );
      const booking = await ctx.tHarley.mutation(
        api.bookings.bookings.createBooking,
        {
          organizationId,
          kind: "event",
          eventTypeId: claimedType,
          occurrenceId: claimedOcc,
          title: "Claimed seat",
          description: "x",
          lines: [
            {
              itemId: "ticket",
              startsAt: claimedStart,
              endsAt: claimedStart + HOUR,
            },
          ],
        },
      );
      await ctx.t.run((c) =>
        c.db.patch("bookings", booking.bookingId, { status: "claimed" }),
      );
      await expect(
        ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
          organizationId,
          occurrenceId: claimedOcc,
        }),
      ).rejects.toThrow(/Refund\/void linked payments/);
      expect((await getOccurrenceDoc(ctx, claimedOcc))?.status).toBe(
        "scheduled",
      );
      await flushScheduledFunctions(ctx.t);
    },
    TEST_TIMEOUT,
  );
});

describe("events subsystem registrations comprehensive", () => {
  test(
    "registrations: formResponses shapes, visibility/availability/archived guards, approval guards",
    async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Registration Forms Lab");
      const otherOrg = await createOrg(ctx, "Registration Forms Other");
      const harleyId = await profileIdBySubject(ctx.t, "1");
      await addMember(ctx, organizationId, harleyId);
      const dana = await createExtraUser(ctx, "reg-dana", "Dana Reg");
      const eve = await createExtraUser(ctx, "reg-eve", "Eve Reg");
      const frank = await createExtraUser(ctx, "reg-frank", "Frank Reg");
      const sofia = await createExtraUser(ctx, "reg-sofia", "Sofia Staff");
      await addMember(ctx, organizationId, dana.id);
      await addMember(ctx, organizationId, eve.id);
      await addMember(ctx, organizationId, frank.id);
      await addMember(ctx, organizationId, sofia.id, "staff");

      const start = nextMonday9am();
      const otherTypeId = await createEventType(ctx, otherOrg, {
        name: "Other Reg Type",
        slug: "other-reg-type",
      });
      const formTypeId = await createEventType(ctx, organizationId, {
        name: "Form Class",
        slug: "form-class",
        capacity: 2,
        formFields: [
          {
            key: "meal",
            label: "Meal",
            type: "select",
            required: true,
            options: ["veg", "meat"],
          },
          { key: "seats", label: "Seats", type: "integer", required: true },
          { key: "tags", label: "Tags", type: "textList" },
        ],
      });
      const { occurrenceId: formOcc } = await createOccurrence(
        ctx,
        organizationId,
        formTypeId,
        { startsAt: start },
      );
      // Cross-org occurrence lookup.
      const otherOcc = await createOccurrence(ctx, otherOrg, otherTypeId, {
        startsAt: start,
      });
      await expect(
        ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
          organizationId,
          occurrenceId: otherOcc.occurrenceId,
        }),
      ).rejects.toThrow(/Occurrence not found in this organization/);

      // Form responses validation paths.
      for (const badJson of ["{", "not-json"]) {
        await expect(
          ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
            organizationId,
            occurrenceId: formOcc,
            formResponses: badJson,
          }),
        ).rejects.toThrow(/formResponses must be valid JSON/);
      }
      for (const nonObject of ["null", "[]", "123"]) {
        await expect(
          ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
            organizationId,
            occurrenceId: formOcc,
            formResponses: nonObject,
          }),
        ).rejects.toThrow(/formResponses must be a JSON object/);
      }
      await expect(
        ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
          organizationId,
          occurrenceId: formOcc,
          formResponses: "{}",
        }),
      ).rejects.toThrow(/Invalid registration form: Meal is required/);
      await expect(
        ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
          organizationId,
          occurrenceId: formOcc,
          formResponses: JSON.stringify({ meal: "veg", seats: "two" }),
        }),
      ).rejects.toThrow(/Invalid registration form: Seats must be an integer/);
      const formReg = await ctx.tHarley.mutation(
        api.events.registrations.registerForOccurrence,
        {
          organizationId,
          occurrenceId: formOcc,
          formResponses: JSON.stringify({
            meal: "veg",
            seats: 2,
            tags: [" a ", ""],
            extra: "stripped",
          }),
        },
      );
      expect(formReg.status).toBe("registered");
      const formRegDoc = await getRegistrationDoc(ctx, formReg.registrationId);
      expect(JSON.parse(formRegDoc?.formResponses ?? "null")).toEqual({
        meal: "veg",
        seats: 2,
        tags: ["a"],
      });
      expect(formRegDoc?.formResponses).not.toContain("stripped");
      const formRegCode = formRegDoc?.checkInCode;
      expect(formRegCode).toBe(
        checkInCodeFor(formReg.registrationId, harleyId),
      );

      // No-form-fields event type: raw JSON object validation/storage.
      const plainTypeId = await createEventType(ctx, organizationId, {
        name: "Plain Class",
        slug: "plain-class",
        capacity: 5,
      });
      const { occurrenceId: plainOcc } = await createOccurrence(
        ctx,
        organizationId,
        plainTypeId,
        { startsAt: start + HOUR },
      );
      await expect(
        dana.t.mutation(api.events.registrations.registerForOccurrence, {
          organizationId,
          occurrenceId: plainOcc,
          formResponses: "not-json",
        }),
      ).rejects.toThrow(/formResponses must be valid JSON/);
      for (const nonObject of ["null", "[]", "42"]) {
        await expect(
          dana.t.mutation(api.events.registrations.registerForOccurrence, {
            organizationId,
            occurrenceId: plainOcc,
            formResponses: nonObject,
          }),
        ).rejects.toThrow(/formResponses must be a JSON object/);
      }
      const plainReg = await dana.t.mutation(
        api.events.registrations.registerForOccurrence,
        {
          organizationId,
          occurrenceId: plainOcc,
          formResponses: ' {"anything":1} ',
        },
      );
      expect(
        (await getRegistrationDoc(ctx, plainReg.registrationId))?.formResponses,
      ).toBe('{"anything":1}');
      const blankFormReg = await eve.t.mutation(
        api.events.registrations.registerForOccurrence,
        {
          organizationId,
          occurrenceId: plainOcc,
          formResponses: "   ",
        },
      );
      expect(
        (await getRegistrationDoc(ctx, blankFormReg.registrationId))
          ?.formResponses,
      ).toBeUndefined();

      // Occurrence/event-type state guards.
      const { occurrenceId: cancelledOcc } = await createOccurrence(
        ctx,
        organizationId,
        plainTypeId,
        { startsAt: start + 2 * HOUR },
      );
      await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
        organizationId,
        occurrenceId: cancelledOcc,
      });
      await expect(
        ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
          organizationId,
          occurrenceId: cancelledOcc,
        }),
      ).rejects.toThrow(/Occurrence is not open for registration/);
      const { occurrenceId: startedOcc } = await createOccurrence(
        ctx,
        organizationId,
        plainTypeId,
        { startsAt: start + 3 * HOUR },
      );
      await ctx.t.run((c) =>
        c.db.patch("occurrences", startedOcc, {
          startsAt: Date.now() - 1000,
          endsAt: Date.now() + HOUR,
        }),
      );
      await expect(
        ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
          organizationId,
          occurrenceId: startedOcc,
        }),
      ).rejects.toThrow(/already started/);

      const archivedTypeId = await createEventType(ctx, organizationId, {
        name: "Archived Reg",
        slug: "archived-reg",
      });
      const archivedOcc = await createOccurrence(
        ctx,
        organizationId,
        archivedTypeId,
        { startsAt: start + 4 * HOUR },
      );
      await ctx.t.run((c) =>
        c.db.patch("eventTypes", archivedTypeId, { status: "archived" }),
      );
      await expect(
        ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
          organizationId,
          occurrenceId: archivedOcc.occurrenceId,
        }),
      ).rejects.toThrow(/Event type is archived/);

      const wrongTypeOcc = await createOccurrence(
        ctx,
        organizationId,
        plainTypeId,
        { startsAt: start + 5 * HOUR },
      );
      await ctx.t.run((c) =>
        c.db.patch("occurrences", wrongTypeOcc.occurrenceId, {
          eventTypeId: otherTypeId,
        }),
      );
      await expect(
        ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
          organizationId,
          occurrenceId: wrongTypeOcc.occurrenceId,
        }),
      ).rejects.toThrow(/Event type not found/);

      const unavailableTypeId = await createEventType(ctx, organizationId, {
        name: "Unavailable Reg",
        slug: "unavailable-reg",
        availability: "unavailable",
      });
      const unavailableOcc = await createOccurrence(
        ctx,
        organizationId,
        unavailableTypeId,
        { startsAt: start + 6 * HOUR },
      );
      await expect(
        ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
          organizationId,
          occurrenceId: unavailableOcc.occurrenceId,
        }),
      ).rejects.toThrow(/unavailable/);

      const pendingTypeId = await createEventType(ctx, organizationId, {
        name: "Pending Reg",
        slug: "pending-reg",
      });
      const pendingOcc = await createOccurrence(
        ctx,
        organizationId,
        pendingTypeId,
        { startsAt: start + 7 * HOUR },
      );
      await ctx.t.run((c) =>
        c.db.patch("eventTypes", pendingTypeId, {
          moderationStatus: "pending",
        }),
      );
      await expect(
        ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
          organizationId,
          occurrenceId: pendingOcc.occurrenceId,
        }),
      ).rejects.toThrow(/Event type is not available/);

      const privateTypeId = await createEventType(ctx, organizationId, {
        name: "Private Reg",
        slug: "private-reg",
        visibility: "private",
      });
      const privateOcc = await createOccurrence(
        ctx,
        organizationId,
        privateTypeId,
        { startsAt: start + 8 * HOUR },
      );
      await expect(
        ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
          organizationId,
          occurrenceId: privateOcc.occurrenceId,
        }),
      ).rejects.toThrow(/private/);
      const staffPrivate = await sofia.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: privateOcc.occurrenceId },
      );
      expect(staffPrivate.status).toBe("registered");

      // Approval mode guards.
      const approvalTypeId = await createEventType(ctx, organizationId, {
        name: "Approval Reg",
        slug: "approval-reg",
        capacity: 1,
        registrationMode: "approval",
      });
      const approvalOcc = await createOccurrence(
        ctx,
        organizationId,
        approvalTypeId,
        { startsAt: start + 9 * HOUR },
      );
      const apprA = await dana.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: approvalOcc.occurrenceId },
      );
      const apprB = await eve.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: approvalOcc.occurrenceId },
      );
      const apprSofia = await sofia.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: approvalOcc.occurrenceId },
      );
      expect(apprA.status).toBe("pendingApproval");
      expect(apprB.status).toBe("pendingApproval");
      expect(apprSofia.status).toBe("pendingApproval");
      expect(
        (await getOccurrenceDoc(ctx, approvalOcc.occurrenceId))
          ?.registeredCount,
      ).toBe(0);
      const approved = await ctx.tMaker.mutation(
        api.events.registrations.approveRegistration,
        { organizationId, registrationId: apprA.registrationId },
      );
      expect(approved.status).toBe("registered");
      const waitApproved = await ctx.tMaker.mutation(
        api.events.registrations.approveRegistration,
        { organizationId, registrationId: apprB.registrationId },
      );
      expect(waitApproved.status).toBe("waitlisted");
      await expect(
        ctx.tMaker.mutation(api.events.registrations.approveRegistration, {
          organizationId,
          registrationId: apprA.registrationId,
        }),
      ).rejects.toThrow(/Cannot approve a registration in status registered/);
      await expect(
        ctx.tMaker.mutation(api.events.registrations.approveRegistration, {
          organizationId,
          registrationId: apprB.registrationId,
        }),
      ).rejects.toThrow(/Cannot approve a registration in status waitlisted/);
      const rejected = await ctx.tMaker.mutation(
        api.events.registrations.rejectRegistration,
        { organizationId, registrationId: apprSofia.registrationId },
      );
      expect(rejected).toEqual({ status: "cancelled" });
      await expect(
        ctx.tMaker.mutation(api.events.registrations.rejectRegistration, {
          organizationId,
          registrationId: apprSofia.registrationId,
        }),
      ).rejects.toThrow(/Cannot reject a registration in status cancelled/);
      const resubmitted = await sofia.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: approvalOcc.occurrenceId },
      );
      await expect(
        sofia.t.mutation(api.events.registrations.approveRegistration, {
          organizationId,
          registrationId: resubmitted.registrationId,
        }),
      ).rejects.toThrow(/You cannot approve your own registration/);

      // Approval endpoints check occurrence/event-type state before approving.
      const { occurrenceId: apprCancelledOcc } = await createOccurrence(
        ctx,
        organizationId,
        approvalTypeId,
        { startsAt: start + 10 * HOUR },
      );
      const pendingOnCancelled = await frank.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: apprCancelledOcc },
      );
      await ctx.t.run((c) =>
        c.db.patch("occurrences", apprCancelledOcc, { status: "cancelled" }),
      );
      await expect(
        ctx.tMaker.mutation(api.events.registrations.approveRegistration, {
          organizationId,
          registrationId: pendingOnCancelled.registrationId,
        }),
      ).rejects.toThrow(/Occurrence is cancelled/);

      const { occurrenceId: apprCompletedOcc } = await createOccurrence(
        ctx,
        organizationId,
        approvalTypeId,
        { startsAt: start + 11 * HOUR },
      );
      const pendingOnCompleted = await dana.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: apprCompletedOcc },
      );
      await ctx.t.run((c) =>
        c.db.patch("occurrences", apprCompletedOcc, { status: "completed" }),
      );
      await expect(
        ctx.tMaker.mutation(api.events.registrations.approveRegistration, {
          organizationId,
          registrationId: pendingOnCompleted.registrationId,
        }),
      ).rejects.toThrow(/Occurrence is not scheduled/);

      const { occurrenceId: apprStartedOcc } = await createOccurrence(
        ctx,
        organizationId,
        approvalTypeId,
        { startsAt: start + 12 * HOUR },
      );
      const pendingOnStarted = await eve.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: apprStartedOcc },
      );
      await ctx.t.run((c) =>
        c.db.patch("occurrences", apprStartedOcc, {
          startsAt: Date.now() - 1000,
          endsAt: Date.now() + HOUR,
        }),
      );
      await expect(
        ctx.tMaker.mutation(api.events.registrations.approveRegistration, {
          organizationId,
          registrationId: pendingOnStarted.registrationId,
        }),
      ).rejects.toThrow(/already started/);

      const { occurrenceId: apprWrongTypeOcc } = await createOccurrence(
        ctx,
        organizationId,
        approvalTypeId,
        { startsAt: start + 13 * HOUR },
      );
      const pendingWrongType = await frank.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: apprWrongTypeOcc },
      );
      await ctx.t.run((c) =>
        c.db.patch("occurrences", apprWrongTypeOcc, {
          eventTypeId: otherTypeId,
        }),
      );
      await expect(
        ctx.tMaker.mutation(api.events.registrations.approveRegistration, {
          organizationId,
          registrationId: pendingWrongType.registrationId,
        }),
      ).rejects.toThrow(/Event type not found in this organization/);

      await ctx.t.run((c) =>
        c.db.patch("eventTypes", approvalTypeId, { status: "archived" }),
      );
      const resubmitSofia2 = resubmitted.registrationId;
      await expect(
        ctx.tMaker.mutation(api.events.registrations.approveRegistration, {
          organizationId,
          registrationId: resubmitSofia2,
        }),
      ).rejects.toThrow(/Event type is archived/);
      await ctx.t.run((c) =>
        c.db.patch("eventTypes", approvalTypeId, { status: "active" }),
      );
      await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
        organizationId,
        eventTypeId: approvalTypeId,
        availability: "unavailable",
      });
      await expect(
        ctx.tMaker.mutation(api.events.registrations.approveRegistration, {
          organizationId,
          registrationId: resubmitSofia2,
        }),
      ).rejects.toThrow(/unavailable/);
      await flushScheduledFunctions(ctx.t);
    },
    TEST_TIMEOUT,
  );
});

describe("registrations transitions, cancellation and listing", () => {
  test(
    "confirm/checkIn/attend/noShow/cancel status transitions, waitlist promotion and member/staff listing",
    async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Registration Ops Lab");
      const otherOrg = await createOrg(ctx, "Registration Ops Other");
      const harleyId = await profileIdBySubject(ctx.t, "1");
      await addMember(ctx, organizationId, harleyId);
      const dana = await createExtraUser(ctx, "ops-dana", "Dana Ops");
      const eve = await createExtraUser(ctx, "ops-eve", "Eve Ops");
      const frank = await createExtraUser(ctx, "ops-frank", "Frank Ops");
      await addMember(ctx, organizationId, dana.id);
      await addMember(ctx, organizationId, eve.id);
      await addMember(ctx, organizationId, frank.id);

      const start = nextMonday9am();
      const typeId = await createEventType(ctx, organizationId, {
        name: "Ops Class",
        slug: "ops-class",
        capacity: 5,
      });
      const { occurrenceId: transOcc } = await createOccurrence(
        ctx,
        organizationId,
        typeId,
        { startsAt: start },
      );
      const regConfirmed = await dana.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: transOcc },
      );
      const regChecked = await eve.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: transOcc },
      );
      const regNoShow = await frank.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: transOcc },
      );
      const regConfirmedNoShow = await ctx.tHarley.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: transOcc },
      );

      await expect(
        dana.t.mutation(api.events.registrations.confirmRegistration, {
          organizationId,
          registrationId: regConfirmed.registrationId,
        }),
      ).rejects.toThrow(/insufficient-role/);
      await ctx.tMaker.mutation(api.events.registrations.confirmRegistration, {
        organizationId,
        registrationId: regConfirmed.registrationId,
      });
      expect(
        (await getRegistrationDoc(ctx, regConfirmed.registrationId))?.status,
      ).toBe("confirmed");
      await expect(
        ctx.tMaker.mutation(api.events.registrations.confirmRegistration, {
          organizationId,
          registrationId: regConfirmed.registrationId,
        }),
      ).rejects.toThrow(/Cannot move registration from confirmed to confirmed/);

      await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
        organizationId,
        registrationId: regChecked.registrationId,
      });
      await expect(
        ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
          organizationId,
          registrationId: regChecked.registrationId,
        }),
      ).rejects.toThrow(/Cannot move registration from checkedIn to checkedIn/);
      await ctx.tMaker.mutation(
        api.events.registrations.markAttendedRegistration,
        { organizationId, registrationId: regChecked.registrationId },
      );
      expect(
        (await getRegistrationDoc(ctx, regChecked.registrationId))?.status,
      ).toBe("attended");
      await expect(
        ctx.tMaker.mutation(api.events.registrations.markAttendedRegistration, {
          organizationId,
          registrationId: regConfirmed.registrationId,
        }),
      ).rejects.toThrow(/Cannot move registration from confirmed to attended/);
      await ctx.tMaker.mutation(
        api.events.registrations.markNoShowRegistration,
        { organizationId, registrationId: regNoShow.registrationId },
      );
      expect(
        (await getRegistrationDoc(ctx, regNoShow.registrationId))?.status,
      ).toBe("noShow");
      await expect(
        ctx.tMaker.mutation(api.events.registrations.markNoShowRegistration, {
          organizationId,
          registrationId: regNoShow.registrationId,
        }),
      ).rejects.toThrow(/Cannot move registration from noShow to noShow/);
      await ctx.tMaker.mutation(api.events.registrations.confirmRegistration, {
        organizationId,
        registrationId: regConfirmedNoShow.registrationId,
      });
      await ctx.tMaker.mutation(
        api.events.registrations.markNoShowRegistration,
        { organizationId, registrationId: regConfirmedNoShow.registrationId },
      );
      expect(
        (await getRegistrationDoc(ctx, regConfirmedNoShow.registrationId))
          ?.status,
      ).toBe("noShow");
      expect(await auditActions(ctx, organizationId)).toEqual(
        expect.arrayContaining([
          "registration.confirmed",
          "registration.checkedIn",
          "registration.attended",
          "registration.noShow",
        ]),
      );

      // Transition attempt on a cancelled occurrence is rejected after status checks.
      const { occurrenceId: cancelledTransOcc } = await createOccurrence(
        ctx,
        organizationId,
        typeId,
        { startsAt: start + 5 * DAY },
      );
      const cancelledOccReg = await dana.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: cancelledTransOcc },
      );
      await ctx.t.run((c) =>
        c.db.patch("occurrences", cancelledTransOcc, { status: "cancelled" }),
      );
      await expect(
        ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
          organizationId,
          registrationId: cancelledOccReg.registrationId,
        }),
      ).rejects.toThrow(/Occurrence is cancelled/);
      // Restore for other assertions not needed here.

      // Waitlist promotion on cancel (including confirmed seat) + idempotence.
      const capTypeId = await createEventType(ctx, organizationId, {
        name: "Capacity One Ops",
        slug: "capacity-one-ops",
        capacity: 1,
      });
      const { occurrenceId: capOcc } = await createOccurrence(
        ctx,
        organizationId,
        capTypeId,
        { startsAt: start + DAY },
      );
      const seated = await ctx.tHarley.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: capOcc },
      );
      await ctx.tMaker.mutation(api.events.registrations.confirmRegistration, {
        organizationId,
        registrationId: seated.registrationId,
      });
      const waiting = await dana.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: capOcc },
      );
      expect(waiting.status).toBe("waitlisted");
      const cancelledSeat = await ctx.tMaker.mutation(
        api.events.registrations.cancelRegistration,
        { organizationId, registrationId: seated.registrationId },
      );
      expect(cancelledSeat.promotedRegistrationId).toBe(waiting.registrationId);
      expect(
        (await getRegistrationDoc(ctx, seated.registrationId))?.status,
      ).toBe("cancelled");
      expect(
        (await getRegistrationDoc(ctx, waiting.registrationId))?.status,
      ).toBe("registered");
      expect((await getOccurrenceDoc(ctx, capOcc))?.registeredCount).toBe(1);
      const auditsBeforeRepeatCancel = (await auditRows(ctx, organizationId))
        .length;
      const cancelledSeatAgain = await ctx.tMaker.mutation(
        api.events.registrations.cancelRegistration,
        { organizationId, registrationId: seated.registrationId },
      );
      expect(cancelledSeatAgain.promotedRegistrationId).toBeNull();
      expect((await auditRows(ctx, organizationId)).length).toBe(
        auditsBeforeRepeatCancel,
      );

      // Cancelling waitlisted does not change registeredCount; staff can cancel
      // another participant's registration; unrelated members cannot.
      const { occurrenceId: listOcc } = await createOccurrence(
        ctx,
        organizationId,
        typeId,
        { startsAt: start + 2 * DAY },
      );
      const listHarley = await ctx.tHarley.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: listOcc },
      );
      const listDana = await dana.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: listOcc },
      );
      const listEve = await eve.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: listOcc },
      );
      await expect(
        eve.t.mutation(api.events.registrations.cancelRegistration, {
          organizationId,
          registrationId: listHarley.registrationId,
        }),
      ).rejects.toThrow(/Forbidden/);
      const staffCancel = await ctx.tMaker.mutation(
        api.events.registrations.cancelRegistration,
        { organizationId, registrationId: listDana.registrationId },
      );
      expect(staffCancel.promotedRegistrationId).toBeNull();
      expect(
        (await getRegistrationDoc(ctx, listDana.registrationId))?.status,
      ).toBe("cancelled");
      const ownCancel = await ctx.tHarley.mutation(
        api.events.registrations.cancelRegistration,
        { organizationId, registrationId: listHarley.registrationId },
      );
      expect(ownCancel.promotedRegistrationId).toBeNull();
      // Waitlisted cancellation leaves the cached seat count untouched.
      const { occurrenceId: waitOcc } = await createOccurrence(
        ctx,
        organizationId,
        capTypeId,
        { startsAt: start + 3 * DAY },
      );
      const waitSeat = await eve.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: waitOcc },
      );
      const waitOnly = await frank.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: waitOcc },
      );
      expect(waitSeat.status).toBe("registered");
      expect(waitOnly.status).toBe("waitlisted");
      const waitCancel = await frank.t.mutation(
        api.events.registrations.cancelRegistration,
        { organizationId, registrationId: waitOnly.registrationId },
      );
      expect(waitCancel.promotedRegistrationId).toBeNull();
      expect((await getOccurrenceDoc(ctx, waitOcc))?.registeredCount).toBe(1);

      // Statuses checkedIn/attended/noShow cannot be cancelled; listing privacy.
      const { occurrenceId: guardOcc } = await createOccurrence(
        ctx,
        organizationId,
        typeId,
        { startsAt: start + 4 * DAY },
      );
      const guardReg = await ctx.tHarley.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: guardOcc },
      );
      await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
        organizationId,
        registrationId: guardReg.registrationId,
      });
      await expect(
        ctx.tHarley.mutation(api.events.registrations.cancelRegistration, {
          organizationId,
          registrationId: guardReg.registrationId,
        }),
      ).rejects.toThrow(/Cannot cancel a registration in status checkedIn/);
      await ctx.tMaker.mutation(
        api.events.registrations.markAttendedRegistration,
        { organizationId, registrationId: guardReg.registrationId },
      );
      await expect(
        ctx.tHarley.mutation(api.events.registrations.cancelRegistration, {
          organizationId,
          registrationId: guardReg.registrationId,
        }),
      ).rejects.toThrow(/Cannot cancel a registration in status attended/);
      await expect(
        ctx.tMaker.mutation(api.events.registrations.cancelRegistration, {
          organizationId,
          registrationId: regNoShow.registrationId,
        }),
      ).rejects.toThrow(/Cannot cancel a registration in status noShow/);
      // Accepted-cancellation audit row includes promoted registration detail.
      const promotedAudit = (await auditRows(ctx, organizationId)).find(
        (row) =>
          row.action === "registration.cancelled" &&
          row.details?.startsWith("promoted="),
      );
      expect(promotedAudit?.targetId).toBe(seated.registrationId);
      expect(promotedAudit?.details).toContain(waiting.registrationId);

      // Member only sees own registration row without email; staff sees all.
      const memberList = await ctx.tHarley.query(
        api.events.registrations.listRegistrationsForOccurrence,
        { organizationId, occurrenceId: guardOcc },
      );
      expect(memberList).toHaveLength(1);
      expect(memberList[0]).toMatchObject({
        _id: guardReg.registrationId,
        participantName: "Harley",
        participantEmail: null,
      });
      const staffList = await ctx.tMaker.query(
        api.events.registrations.listRegistrationsForOccurrence,
        { organizationId, occurrenceId: listOcc },
      );
      expect(staffList).toHaveLength(3);
      expect(staffList.some((row) => row._id === listEve.registrationId)).toBe(
        true,
      );
      const danaRow = staffList.find(
        (row) => row._id === listDana.registrationId,
      );
      expect(danaRow).toMatchObject({
        participantName: "Dana Ops",
        participantEmail: "delivered+ops-dana@resend.dev",
        status: "cancelled",
      });
      expect(
        staffList.every((row) => typeof row.participantEmail === "string"),
      ).toBe(true);
      const otherTypeId = await createEventType(ctx, otherOrg, {
        name: "Other Ops Type",
        slug: "other-ops-type",
      });
      const otherOcc = await createOccurrence(ctx, otherOrg, otherTypeId, {
        startsAt: start,
      });
      await expect(
        ctx.tMaker.query(
          api.events.registrations.listRegistrationsForOccurrence,
          { organizationId: otherOrg, occurrenceId: listOcc },
        ),
      ).rejects.toThrow(/Occurrence not found/);
      void otherOcc;
      await flushScheduledFunctions(ctx.t);
    },
    TEST_TIMEOUT,
  );
});

describe("registrations transfer, check-in codes and export", () => {
  test(
    "transfer guards: cancelled target history, missing/expired-ban targets, deleted occurrence, wrong type, noShow, rate limit",
    async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Transfer Deep Lab");
      const otherOrg = await createOrg(ctx, "Transfer Deep Other");
      const harleyId = await profileIdBySubject(ctx.t, "1");
      await addMember(ctx, organizationId, harleyId);
      const dana = await createExtraUser(ctx, "tr-dana", "Dana Transfer");
      const eve = await createExtraUser(ctx, "tr-eve", "Eve Transfer");
      const ban = await createExtraUser(ctx, "tr-ban", "Ban Expired");
      await addMember(ctx, organizationId, dana.id);
      await addMember(ctx, organizationId, eve.id);
      await addMember(ctx, organizationId, ban.id);

      const start = nextMonday9am();
      const typeId = await createEventType(ctx, organizationId, {
        name: "Transfer Deep Type",
        slug: "transfer-deep-type",
        capacity: 5,
      });
      const otherTypeId = await createEventType(ctx, otherOrg, {
        name: "Other Transfer Type",
        slug: "other-transfer-type",
      });

      // Target with a cancelled prior registration is eligible.
      const { occurrenceId: occ1 } = await createOccurrence(
        ctx,
        organizationId,
        typeId,
        { startsAt: start },
      );
      const targetPrior = await dana.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: occ1 },
      );
      await dana.t.mutation(api.events.registrations.cancelRegistration, {
        organizationId,
        registrationId: targetPrior.registrationId,
      });
      const sourceReg = await ctx.tHarley.mutation(
        api.events.registrations.registerForOccurrence,
        {
          organizationId,
          occurrenceId: occ1,
          formResponses: JSON.stringify({ note: "will clear" }),
        },
      );
      const moved = await ctx.tHarley.mutation(
        api.events.registrations.transferRegistration,
        {
          organizationId,
          registrationId: sourceReg.registrationId,
          targetProfileId: dana.id,
        },
      );
      expect(moved.status).toBe("registered");
      const movedDoc = await getRegistrationDoc(ctx, sourceReg.registrationId);
      expect(movedDoc?.participantProfileId).toBe(dana.id);
      expect(movedDoc?.formResponses).toBeUndefined();
      expect(movedDoc?.checkInCode).toBe(
        checkInCodeFor(sourceReg.registrationId, dana.id),
      );
      await expect(
        dana.t.mutation(api.events.registrations.transferRegistration, {
          organizationId,
          registrationId: sourceReg.registrationId,
          targetProfileId: dana.id,
        }),
      ).rejects.toThrow(/Target is already the participant/);

      // Missing/deleted target profile is ineligible.
      const missingTarget = await createExtraUser(ctx, "tr-missing", "Missing");
      await ctx.t.run((c) => c.db.delete("userProfile", missingTarget.id));
      await expect(
        dana.t.mutation(api.events.registrations.transferRegistration, {
          organizationId,
          registrationId: sourceReg.registrationId,
          targetProfileId: missingTarget.id,
        }),
      ).rejects.toThrow(/Target is not eligible for this transfer/);

      // Expired ban is treated as active (not suspended) and can receive a transfer.
      await ctx.t.run((c) =>
        c.db.patch("userProfile", ban.id, {
          accountStatus: "suspended",
          banExpiresAt: Date.now() - 1000,
        }),
      );
      const { occurrenceId: occ2 } = await createOccurrence(
        ctx,
        organizationId,
        typeId,
        { startsAt: start + HOUR },
      );
      const banSource = await ctx.tHarley.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: occ2 },
      );
      const banMoved = await ctx.tHarley.mutation(
        api.events.registrations.transferRegistration,
        {
          organizationId,
          registrationId: banSource.registrationId,
          targetProfileId: ban.id,
        },
      );
      expect(banMoved.status).toBe("registered");

      // Suspended active membership/profile targets remain ineligible.
      await ctx.t.run((c) =>
        c.db.patch("userProfile", ban.id, { banExpiresAt: Date.now() + DAY }),
      );
      await ctx.tMaker.mutation(api.events.registrations.transferRegistration, {
        organizationId,
        registrationId: banSource.registrationId,
        targetProfileId: dana.id,
      });
      await expect(
        ctx.tMaker.mutation(api.events.registrations.transferRegistration, {
          organizationId,
          registrationId: banSource.registrationId,
          targetProfileId: ban.id,
        }),
      ).rejects.toThrow(/Target is not eligible for this transfer/);

      // Deleted occurrence.
      const { occurrenceId: deletedOcc } = await createOccurrence(
        ctx,
        organizationId,
        typeId,
        { startsAt: start + 2 * HOUR },
      );
      const delReg = await ctx.tHarley.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: deletedOcc },
      );
      await ctx.t.run((c) => c.db.delete("occurrences", deletedOcc));
      await expect(
        ctx.tHarley.mutation(api.events.registrations.transferRegistration, {
          organizationId,
          registrationId: delReg.registrationId,
          targetProfileId: dana.id,
        }),
      ).rejects.toThrow(/Occurrence not found in this organization/);

      // Event type reference missing from org.
      const { occurrenceId: wrongOcc } = await createOccurrence(
        ctx,
        organizationId,
        typeId,
        { startsAt: start + 3 * HOUR },
      );
      const wrongReg = await ctx.tHarley.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: wrongOcc },
      );
      await ctx.t.run((c) =>
        c.db.patch("occurrences", wrongOcc, { eventTypeId: otherTypeId }),
      );
      await expect(
        ctx.tHarley.mutation(api.events.registrations.transferRegistration, {
          organizationId,
          registrationId: wrongReg.registrationId,
          targetProfileId: dana.id,
        }),
      ).rejects.toThrow(/Event type not found/);

      // Cancelled occurrence is not open for transfer.
      const { occurrenceId: cancelledOcc } = await createOccurrence(
        ctx,
        organizationId,
        typeId,
        { startsAt: start + 4 * HOUR },
      );
      const cancelledReg = await ctx.tHarley.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: cancelledOcc },
      );
      await ctx.t.run((c) =>
        c.db.patch("occurrences", cancelledOcc, { status: "cancelled" }),
      );
      await expect(
        ctx.tHarley.mutation(api.events.registrations.transferRegistration, {
          organizationId,
          registrationId: cancelledReg.registrationId,
          targetProfileId: dana.id,
        }),
      ).rejects.toThrow(/Occurrence is not open for transfer/);

      // noShow registration is not transferable.
      const { occurrenceId: noshowOcc } = await createOccurrence(
        ctx,
        organizationId,
        typeId,
        { startsAt: start + 5 * HOUR },
      );
      const noshowReg = await eve.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: noshowOcc },
      );
      await ctx.tMaker.mutation(
        api.events.registrations.markNoShowRegistration,
        { organizationId, registrationId: noshowReg.registrationId },
      );
      await expect(
        eve.t.mutation(api.events.registrations.transferRegistration, {
          organizationId,
          registrationId: noshowReg.registrationId,
          targetProfileId: dana.id,
        }),
      ).rejects.toThrow(/Cannot transfer a registration in status noShow/);

      // Transfer rate limit: token bucket capacity 5.
      const limitUser = await createExtraUser(ctx, "tr-limit", "Limit User");
      const limitOther = await createExtraUser(
        ctx,
        "tr-limit-other",
        "Limit Other",
      );
      const rateStaff = await createExtraUser(
        ctx,
        "tr-rate-staff",
        "Rate Staff",
      );
      await addMember(ctx, organizationId, limitUser.id);
      await addMember(ctx, organizationId, limitOther.id);
      await addMember(ctx, organizationId, rateStaff.id, "staff");
      const { occurrenceId: limitOcc } = await createOccurrence(
        ctx,
        organizationId,
        typeId,
        { startsAt: start + 6 * HOUR },
      );
      const limitReg = await limitUser.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: limitOcc },
      );
      for (let i = 0; i < 5; i++) {
        const target = i % 2 === 0 ? limitOther.id : limitUser.id;
        await rateStaff.t.mutation(
          api.events.registrations.transferRegistration,
          {
            organizationId,
            registrationId: limitReg.registrationId,
            targetProfileId: target,
          },
        );
      }
      const afterLimit = await getRegistrationDoc(ctx, limitReg.registrationId);
      expect(afterLimit?.participantProfileId).toBe(limitOther.id);
      expect(afterLimit?.checkInCode).toBe(
        checkInCodeFor(limitReg.registrationId, limitOther.id),
      );
      let limited = false;
      try {
        await rateStaff.t.mutation(
          api.events.registrations.transferRegistration,
          {
            organizationId,
            registrationId: limitReg.registrationId,
            targetProfileId: limitUser.id,
          },
        );
      } catch (error) {
        limited = true;
        expect(String(error)).toMatch(/RateLimited|rate|limit/i);
      }
      expect(limited).toBe(true);
      await flushScheduledFunctions(ctx.t);
    },
    TEST_TIMEOUT,
  );

  test(
    "check-in collisions/trimming/cancelled occurrence, CSV ordering + legacy missing code + deleted profile",
    async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Checkin Deep Lab");
      const harleyId = await profileIdBySubject(ctx.t, "1");
      await addMember(ctx, organizationId, harleyId);
      const dana = await createExtraUser(ctx, "chk-dana", "Dana Checkin");
      const frank = await createExtraUser(ctx, "chk-frank", "Frank Checkin");
      await addMember(ctx, organizationId, dana.id);
      await addMember(ctx, organizationId, frank.id);

      const start = nextMonday9am();
      const typeId = await createEventType(ctx, organizationId, {
        name: "Checkin Deep Class",
        slug: "checkin-deep-class",
        capacity: 5,
      });
      const { occurrenceId: occ } = await createOccurrence(
        ctx,
        organizationId,
        typeId,
        { startsAt: start },
      );
      const regA = await ctx.tHarley.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: occ },
      );
      const regB = await dana.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: occ },
      );
      const codeA = checkInCodeFor(regA.registrationId, harleyId);
      const codeB = checkInCodeFor(regB.registrationId, dana.id);
      const collision = "deadbeefdeadbeef";
      await ctx.t.run(async (c) => {
        await c.db.patch("registrations", regA.registrationId, {
          checkInCode: collision,
        });
        await c.db.patch("registrations", regB.registrationId, {
          checkInCode: collision,
        });
      });
      await expect(
        ctx.tMaker.mutation(api.events.registrations.checkInByCode, {
          organizationId,
          code: collision,
        }),
      ).rejects.toThrow(/Check-in code is ambiguous/);
      await ctx.t.run((c) =>
        c.db.patch("registrations", regA.registrationId, {
          checkInCode: codeA,
        }),
      );
      const checked = await ctx.tMaker.mutation(
        api.events.registrations.checkInByCode,
        { organizationId, code: `  ${codeA}  ` },
      );
      expect(checked).toEqual({
        registrationId: regA.registrationId,
        occurrenceId: occ,
      });
      expect((await getRegistrationDoc(ctx, regA.registrationId))?.status).toBe(
        "checkedIn",
      );
      // Transition from checkedInByCode again is rejected with status error.
      await expect(
        ctx.tMaker.mutation(api.events.registrations.checkInByCode, {
          organizationId,
          code: codeA,
        }),
      ).rejects.toThrow(/Cannot move registration from checkedIn to checkedIn/);
      // Another participant's code checks in after collision state is fixed.
      await ctx.t.run((c) =>
        c.db.patch("registrations", regB.registrationId, {
          checkInCode: codeB,
        }),
      );
      await ctx.tMaker.mutation(api.events.registrations.checkInByCode, {
        organizationId,
        code: codeB,
      });
      expect((await getRegistrationDoc(ctx, regB.registrationId))?.status).toBe(
        "checkedIn",
      );

      // Check-in code on a cancelled occurrence throws from transition guard.
      const { occurrenceId: cancelledOcc } = await createOccurrence(
        ctx,
        organizationId,
        typeId,
        { startsAt: start + HOUR },
      );
      const cancelledReg = await dana.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: cancelledOcc },
      );
      const cancelledCode = (
        await getRegistrationDoc(ctx, cancelledReg.registrationId)
      )?.checkInCode;
      if (!cancelledCode) throw new Error("check-in code missing");
      await ctx.t.run((c) =>
        c.db.patch("occurrences", cancelledOcc, { status: "cancelled" }),
      );
      await expect(
        ctx.tMaker.mutation(api.events.registrations.checkInByCode, {
          organizationId,
          code: cancelledCode,
        }),
      ).rejects.toThrow(/Occurrence is cancelled/);

      // CSV export deterministic ordering + legacy missing code + deleted profile.
      const { occurrenceId: csvOcc } = await createOccurrence(
        ctx,
        organizationId,
        typeId,
        { startsAt: start + 2 * HOUR },
      );
      const csvHarley = await ctx.tHarley.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: csvOcc },
      );
      const csvDana = await dana.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: csvOcc },
      );
      const csvFrank = await frank.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: csvOcc },
      );
      await ctx.t.run((c) =>
        c.db.patch("registrations", csvDana.registrationId, {
          checkInCode: undefined,
          status: "cancelled",
        }),
      );
      await ctx.t.run((c) => c.db.delete("userProfile", frank.id));
      const exported = await ctx.tMaker.query(
        api.events.registrations.exportOccurrenceCsv,
        { organizationId, occurrenceId: csvOcc },
      );
      expect(exported.filename).toBe(`occurrence-${csvOcc}.csv`);
      const lines = exported.csv.trimEnd().split("\r\n");
      expect(lines[0]).toBe(
        "registrationId,participantName,participantEmail,status,checkInCode,registrationCreatedAt",
      );
      expect(lines).toHaveLength(4);
      const ids = [csvHarley, csvDana, csvFrank].map((r) => r.registrationId);
      const docs = await ctx.t.run((c) =>
        Promise.all(ids.map((id) => c.db.get("registrations", id))),
      );
      const expectedOrder = docs
        .filter((doc): doc is NonNullable<typeof doc> => doc !== null)
        .sort((a, b) =>
          a._creationTime !== b._creationTime
            ? a._creationTime - b._creationTime
            : a._id < b._id
              ? -1
              : a._id > b._id
                ? 1
                : 0,
        )
        .map((doc) => doc._id);
      expect(lines.slice(1).map((line) => line.split(",")[0])).toEqual(
        expectedOrder,
      );
      const danaRow = lines.find((line) =>
        line.startsWith(`${csvDana.registrationId},`),
      );
      if (!danaRow) throw new Error("Dana CSV row missing");
      expect(danaRow).toContain(",cancelled,,");
      expect(danaRow).not.toContain(codeB);
      const frankRow = lines.find((line) =>
        line.startsWith(`${csvFrank.registrationId},`),
      );
      if (!frankRow) throw new Error("Frank CSV row missing");
      expect(frankRow).toContain(",Unknown,,");
      const harleyRow = lines.find((line) =>
        line.startsWith(`${csvHarley.registrationId},`),
      );
      if (!harleyRow) throw new Error("Harley CSV row missing");
      const csvHarleyDoc = await getRegistrationDoc(
        ctx,
        csvHarley.registrationId,
      );
      expect(csvHarleyDoc?.checkInCode).toBe(
        checkInCodeFor(csvHarley.registrationId, harleyId),
      );
      expect(harleyRow).toContain(csvHarleyDoc?.checkInCode ?? "__missing__");
      await flushScheduledFunctions(ctx.t);
    },
    TEST_TIMEOUT,
  );
});

describe("events subsystem feedback", () => {
  test(
    "feedback timing/validation/attendee/duplicate/privacy/isolation and rate limit",
    async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Feedback Deep Lab");
      const otherOrg = await createOrg(ctx, "Feedback Deep Other");
      const harleyId = await profileIdBySubject(ctx.t, "1");
      await addMember(ctx, organizationId, harleyId);
      const dana = await createExtraUser(ctx, "fb-dana", "Dana Feedback");
      const eve = await createExtraUser(ctx, "fb-eve", "Eve Feedback");
      const frank = await createExtraUser(ctx, "fb-frank", "Frank Feedback");
      await addMember(ctx, organizationId, dana.id);
      await addMember(ctx, organizationId, eve.id);
      await addMember(ctx, organizationId, frank.id);

      const start = nextMonday9am();
      const typeId = await createEventType(ctx, organizationId, {
        name: "Feedback Deep Class",
        slug: "feedback-deep-class",
        capacity: 5,
      });
      const { occurrenceId: occ } = await createOccurrence(
        ctx,
        organizationId,
        typeId,
        { startsAt: start },
      );
      const regHarley = await ctx.tHarley.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: occ },
      );
      const regDana = await dana.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: occ },
      );
      const regEve = await eve.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: occ },
      );
      await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
        organizationId,
        registrationId: regHarley.registrationId,
      });
      await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
        organizationId,
        registrationId: regDana.registrationId,
      });
      await ctx.tMaker.mutation(
        api.events.registrations.markAttendedRegistration,
        { organizationId, registrationId: regDana.registrationId },
      );
      await ctx.tMaker.mutation(
        api.events.registrations.markNoShowRegistration,
        { organizationId, registrationId: regEve.registrationId },
      );
      // Before the occurrence ends, checked-in/attended users are rejected.
      await expect(
        ctx.tHarley.mutation(api.events.feedback.submitFeedback, {
          organizationId,
          occurrenceId: occ,
          rating: 5,
          comment: "early",
        }),
      ).rejects.toThrow(/Feedback opens after the occurrence ends/);
      // Non-attendee/NoShow is rejected once feedback opens.
      await ctx.t.run((c) =>
        c.db.patch("occurrences", occ, { endsAt: Date.now() - 1000 }),
      );
      const regFrank = await frank.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: occ },
      );
      expect(regFrank.status).toBe("registered");
      await expect(
        frank.t.mutation(api.events.feedback.submitFeedback, {
          organizationId,
          occurrenceId: occ,
          rating: 4,
          comment: "registered only",
        }),
      ).rejects.toThrow(/Only checked-in or attended/);
      await expect(
        eve.t.mutation(api.events.feedback.submitFeedback, {
          organizationId,
          occurrenceId: occ,
          rating: 4,
          comment: "no show",
        }),
      ).rejects.toThrow(/Only checked-in or attended/);

      // Validation errors at the endpoint.
      for (const [rating, comment] of [
        [0, "bad"],
        [6, "bad"],
        [3.5, "bad"],
        [5, "x".repeat(2001)],
      ] as const) {
        await expect(
          ctx.tHarley.mutation(api.events.feedback.submitFeedback, {
            organizationId,
            occurrenceId: occ,
            rating,
            comment,
          }),
        ).rejects.toThrow(/rating|comment/);
      }
      const submitted = await ctx.tHarley.mutation(
        api.events.feedback.submitFeedback,
        {
          organizationId,
          occurrenceId: occ,
          rating: 5,
          comment: "Great",
        },
      );
      expect(submitted.feedbackId).toBeDefined();
      await expect(
        ctx.tHarley.mutation(api.events.feedback.submitFeedback, {
          organizationId,
          occurrenceId: occ,
          rating: 4,
          comment: "duplicate",
        }),
      ).rejects.toThrow(/already submitted/);
      await dana.t.mutation(api.events.feedback.submitFeedback, {
        organizationId,
        occurrenceId: occ,
        rating: 3,
        comment: "Ok",
      });
      expect(await auditActions(ctx, organizationId)).toContain(
        "feedback.submitted",
      );

      // Privacy: members cannot list; staff summary excludes emails/ids.
      await expect(
        ctx.tHarley.query(api.events.feedback.listFeedback, {
          organizationId,
          occurrenceId: occ,
        }),
      ).rejects.toThrow(/insufficient-role/);
      const listed = await ctx.tMaker.query(api.events.feedback.listFeedback, {
        organizationId,
        occurrenceId: occ,
      });
      expect(listed.summary).toEqual({ count: 2, averageRating: 4 });
      expect(listed.rows).toHaveLength(2);
      for (const row of listed.rows) {
        expect(Object.keys(row).sort()).toEqual(
          ["_id", "participantName", "rating", "comment", "createdAt"].sort(),
        );
      }
      const serialized = JSON.stringify(listed);
      expect(serialized).not.toContain("resend.dev");
      expect(serialized).not.toContain("participantProfileId");
      expect(serialized).not.toContain("registrationId");
      const mine = await ctx.tHarley.query(api.events.feedback.getMyFeedback, {
        organizationId,
        occurrenceId: occ,
      });
      expect(mine).toMatchObject({
        rating: 5,
        comment: "Great",
        occurrenceId: occ,
      });
      expect(mine).not.toHaveProperty("participantProfileId");
      expect(mine).not.toHaveProperty("registrationId");
      expect(
        await frank.t.query(api.events.feedback.getMyFeedback, {
          organizationId,
          occurrenceId: occ,
        }),
      ).toBeNull();

      // Cross-org isolation for all feedback endpoints.
      const otherTypeId = await createEventType(ctx, otherOrg, {
        name: "Other Feedback Type",
        slug: "other-feedback-type",
      });
      const otherOcc = await createOccurrence(ctx, otherOrg, otherTypeId, {
        startsAt: start,
      });
      await expect(
        ctx.tMaker.mutation(api.events.feedback.submitFeedback, {
          organizationId: otherOrg,
          occurrenceId: occ,
          rating: 5,
          comment: "wrong org",
        }),
      ).rejects.toThrow(/Occurrence not found in this organization/);
      await expect(
        ctx.tMaker.query(api.events.feedback.listFeedback, {
          organizationId,
          occurrenceId: otherOcc.occurrenceId,
        }),
      ).rejects.toThrow(/Occurrence not found in this organization/);
      await expect(
        ctx.tMaker.query(api.events.feedback.getMyFeedback, {
          organizationId,
          occurrenceId: otherOcc.occurrenceId,
        }),
      ).rejects.toThrow(/Occurrence not found in this organization/);

      // Cancelled occurrence closes feedback.
      const { occurrenceId: cancelledOcc } = await createOccurrence(
        ctx,
        organizationId,
        typeId,
        { startsAt: start + DAY },
      );
      const cancelReg = await ctx.tHarley.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: cancelledOcc },
      );
      await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
        organizationId,
        registrationId: cancelReg.registrationId,
      });
      await ctx.tMaker.mutation(
        api.events.registrations.markAttendedRegistration,
        { organizationId, registrationId: cancelReg.registrationId },
      );
      await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
        organizationId,
        occurrenceId: cancelledOcc,
      });
      await expect(
        ctx.tHarley.mutation(api.events.feedback.submitFeedback, {
          organizationId,
          occurrenceId: cancelledOcc,
          rating: 5,
          comment: "cancelled",
        }),
      ).rejects.toThrow(/Feedback is closed for this occurrence/);

      // Rate limit: token bucket capacity 5 per actor/occurrence submissions.
      const limiter = await createExtraUser(
        ctx,
        "fb-limit",
        "Feedback Limiter",
      );
      await addMember(ctx, organizationId, limiter.id);
      const limitTypeId = await createEventType(ctx, organizationId, {
        name: "Feedback Limit Type",
        slug: "feedback-limit-type",
        capacity: 5,
      });
      const limitStart = start + 2 * DAY;
      for (let i = 0; i < 6; i++) {
        const { occurrenceId: limitOcc } = await createOccurrence(
          ctx,
          organizationId,
          limitTypeId,
          { startsAt: limitStart + i * HOUR },
        );
        const limitReg = await limiter.t.mutation(
          api.events.registrations.registerForOccurrence,
          { organizationId, occurrenceId: limitOcc },
        );
        await ctx.t.run(async (c) => {
          await c.db.patch("registrations", limitReg.registrationId, {
            status: "checkedIn",
          });
          await c.db.patch("occurrences", limitOcc, { status: "completed" });
        });
        if (i < 5) {
          await limiter.t.mutation(api.events.feedback.submitFeedback, {
            organizationId,
            occurrenceId: limitOcc,
            rating: 5,
            comment: `ok ${i}`,
          });
        } else {
          await expect(
            limiter.t.mutation(api.events.feedback.submitFeedback, {
              organizationId,
              occurrenceId: limitOcc,
              rating: 5,
              comment: "over limit",
            }),
          ).rejects.toThrow(/RateLimited|rate|limit/i);
        }
      }
      await flushScheduledFunctions(ctx.t);
    },
    TEST_TIMEOUT,
  );
});

describe("events subsystem workshop view and platform-admin", () => {
  test(
    "listWorkshopEvents: moderation/private visibility, deleted/pending resources, direct+linked attendees, sorting, bounds",
    async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Workshop Deep Lab");
      const otherOrg = await createOrg(ctx, "Workshop Deep Other");
      const harleyId = await profileIdBySubject(ctx.t, "1");
      await addMember(ctx, organizationId, harleyId);
      const dana = await createExtraUser(ctx, "ws-dana", "Dana Workshop");
      await addMember(ctx, organizationId, dana.id);

      const start = nextMonday9am() + 2 * DAY;
      const rVisible = await createResource(
        ctx,
        organizationId,
        "Visible Room",
        2,
      );
      const rPending = await createResource(
        ctx,
        organizationId,
        "Pending Room",
      );
      const rDeleted = await createResource(
        ctx,
        organizationId,
        "Deleted Room",
      );
      const rOther = await createResource(ctx, otherOrg, "Other Org Room");
      const mVisible = await createMaterial(
        ctx,
        organizationId,
        "Visible Clay",
      );
      const mPending = await createMaterial(
        ctx,
        organizationId,
        "Pending Clay",
      );
      const mDeleted = await createMaterial(
        ctx,
        organizationId,
        "Deleted Clay",
      );
      const mOther = await createMaterial(ctx, otherOrg, "Other Org Clay");
      await ctx.t.run(async (c) => {
        await c.db.patch("catalogResources", rPending, {
          moderationStatus: "pending",
        });
        await c.db.patch("catalogMaterials", mPending, {
          moderationStatus: "pending",
        });
      });

      const publicType = await createEventType(ctx, organizationId, {
        name: "Workshop Public",
        slug: "workshop-public",
        capacity: 5,
      });
      const privateType = await createEventType(ctx, organizationId, {
        name: "Workshop Private",
        slug: "workshop-private",
        visibility: "private",
      });
      const pendingType = await createEventType(ctx, organizationId, {
        name: "Workshop Pending",
        slug: "workshop-pending",
      });
      await ctx.t.run((c) =>
        c.db.patch("eventTypes", pendingType, {
          moderationStatus: "pending",
        }),
      );
      const archivedType = await createEventType(ctx, organizationId, {
        name: "Workshop Archived",
        slug: "workshop-archived",
      });

      const { occurrenceId: publicOcc } = await createOccurrence(
        ctx,
        organizationId,
        publicType,
        {
          startsAt: start,
          resourceIds: [rVisible, rDeleted],
          materialIds: [mVisible, mDeleted],
        },
      );
      await ctx.t.run(async (c) => {
        await c.db.patch("occurrences", publicOcc, {
          resourceIds: [rVisible, rVisible, rPending, rDeleted, rOther],
          materialIds: [mVisible, mPending, mDeleted, mOther, mVisible],
        });
        // Pending material and deleted resource/material rows are hidden.
        await c.db.delete("catalogResources", rDeleted);
        await c.db.delete("catalogMaterials", mDeleted);
      });
      const { occurrenceId: publicOcc2 } = await createOccurrence(
        ctx,
        organizationId,
        publicType,
        { startsAt: start + HOUR },
      );
      const { occurrenceId: privateOcc } = await createOccurrence(
        ctx,
        organizationId,
        privateType,
        { startsAt: start + 2 * HOUR },
      );
      const { occurrenceId: pendingOcc } = await createOccurrence(
        ctx,
        organizationId,
        pendingType,
        { startsAt: start + 3 * HOUR },
      );
      const { occurrenceId: archivedOcc } = await createOccurrence(
        ctx,
        organizationId,
        archivedType,
        { startsAt: start + 4 * HOUR },
      );
      await ctx.t.run((c) =>
        c.db.patch("eventTypes", archivedType, { status: "archived" }),
      );
      const { occurrenceId: cancelledOcc } = await createOccurrence(
        ctx,
        organizationId,
        publicType,
        { startsAt: start + 5 * HOUR },
      );
      await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
        organizationId,
        occurrenceId: cancelledOcc,
      });
      const { occurrenceId: invalidOcc } = await createOccurrence(
        ctx,
        organizationId,
        publicType,
        { startsAt: start + 6 * HOUR },
      );
      await ctx.t.run((c) =>
        c.db.patch("occurrences", invalidOcc, {
          startsAt: start + 6 * HOUR,
          endsAt: start + 6 * HOUR,
        }),
      );

      // Linked booking by Dana with cancelled linked registration (fallback row),
      // plus direct registrations by Harley on both public occurrences.
      const booking = await dana.t.mutation(
        api.bookings.bookings.createBooking,
        {
          organizationId,
          kind: "event",
          eventTypeId: publicType,
          occurrenceId: publicOcc,
          title: "Dana Workshop Seat",
          description: "x",
          lines: [],
        },
      );
      const danaRegistrations = await ctx.t.run((c) =>
        c.db
          .query("registrations")
          .withIndex("by_occurrence_status", (q) =>
            q.eq("occurrenceId", publicOcc),
          )
          .collect(),
      );
      const danaLinkedReg = danaRegistrations.find(
        (r) => r.participantProfileId === dana.id,
      );
      if (!danaLinkedReg) throw new Error("linked registration missing");
      await ctx.t.run((c) =>
        c.db.patch("registrations", danaLinkedReg._id, { status: "cancelled" }),
      );
      const directReg1 = await ctx.tHarley.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: publicOcc },
      );
      const directReg2 = await ctx.tHarley.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: publicOcc2 },
      );
      await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});

      const memberUpcoming = await ctx.tHarley.query(
        api.events.workshopEvents.listWorkshopEvents,
        { organizationId },
      );
      expect(memberUpcoming.upcoming.map((e) => e.sessionId)).toEqual([
        publicOcc,
        publicOcc2,
      ]);
      const memberPublic = memberUpcoming.upcoming.find(
        (e) => e.sessionId === publicOcc,
      );
      if (!memberPublic) throw new Error("member public workshop missing");
      expect(memberPublic.resources).toEqual([
        { _id: rVisible, name: "Visible Room" },
      ]);
      expect(memberPublic.availableMaterials).toEqual([
        { _id: mVisible, name: "Visible Clay" },
      ]);
      expect(memberPublic.attendees).toHaveLength(1);
      expect(memberPublic.attendees[0]).toMatchObject({
        registrationId: directReg1.registrationId,
        bookingId: null,
        userId: harleyId,
        name: "Harley",
        email: "delivered+harley@resend.dev",
        status: "registered",
        pfpUrl: null,
        conversationId: null,
      });
      const memberPublic2 = memberUpcoming.upcoming.find(
        (e) => e.sessionId === publicOcc2,
      );
      expect(memberPublic2?.attendees).toHaveLength(1);
      expect(memberPublic2?.attendees[0]).toMatchObject({
        registrationId: directReg2.registrationId,
        pfpUrl: null,
      });

      const staffUpcoming = await ctx.tMaker.query(
        api.events.workshopEvents.listWorkshopEvents,
        { organizationId },
      );
      expect(staffUpcoming.upcoming.map((e) => e.sessionId)).toEqual([
        publicOcc,
        publicOcc2,
        privateOcc,
        pendingOcc,
        archivedOcc,
      ]);
      const staffPublic = staffUpcoming.upcoming.find(
        (e) => e.sessionId === publicOcc,
      );
      if (!staffPublic) throw new Error("staff public workshop missing");
      expect(staffPublic.resources).toEqual([
        { _id: rVisible, name: "Visible Room" },
        { _id: rPending, name: "Pending Room" },
      ]);
      expect(staffPublic.availableMaterials).toEqual([
        { _id: mVisible, name: "Visible Clay" },
        { _id: mPending, name: "Pending Clay" },
      ]);
      expect(staffPublic.attendees).toHaveLength(2);
      const danaAttendee = staffPublic.attendees.find(
        (a) => a.bookingId === booking.bookingId,
      );
      if (!danaAttendee) throw new Error("Dana booking attendee missing");
      expect(danaAttendee).toMatchObject({
        projectId: booking.bookingId,
        bookingId: booking.bookingId,
        registrationId: danaLinkedReg._id,
        userId: dana.id,
        name: "Dana Workshop",
        email: "delivered+ws-dana@resend.dev",
        status: "pending",
        pfpUrl: null,
      });
      expect(danaAttendee.conversationId).toBeTruthy();
      expect(danaAttendee.roomId).toBe(danaAttendee.conversationId);
      expect(typeof danaAttendee.threadId).toBe("string");
      const staffDirect = staffPublic.attendees.find(
        (a) => a.registrationId === directReg1.registrationId,
      );
      expect(staffDirect).toMatchObject({
        bookingId: null,
        name: "Harley",
        email: "delivered+harley@resend.dev",
        status: "registered",
      });

      // Pending/private types hidden from members but visible/filterable for staff.
      expect(
        (
          await ctx.tHarley.query(
            api.events.workshopEvents.listWorkshopEvents,
            { organizationId, serviceId: pendingType },
          )
        ).upcoming,
      ).toEqual([]);
      const staffPending = await ctx.tMaker.query(
        api.events.workshopEvents.listWorkshopEvents,
        { organizationId, serviceId: pendingType },
      );
      expect(staffPending.upcoming.map((e) => e.sessionId)).toEqual([
        pendingOcc,
      ]);
      const exactStart = await ctx.tHarley.query(
        api.events.workshopEvents.listWorkshopEvents,
        { organizationId, startTime: start },
      );
      expect(exactStart.upcoming.map((e) => e.sessionId)).toEqual([publicOcc]);
      for (const badStart of [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        1.5,
        9e15,
      ]) {
        await expect(
          ctx.tMaker.query(api.events.workshopEvents.listWorkshopEvents, {
            organizationId,
            startTime: badStart,
          }),
        ).rejects.toThrow(/startTime must be a finite safe-integer/);
      }

      // Past ordering (descending start, sessionId tiebreak) and status filters.
      const todayStart =
        startOfDayWithOffset(Date.now() + 480 * 60_000, 0) - 480 * 60_000;
      const pastStart = todayStart - 2 * DAY + 9 * HOUR;
      const earlierStart = todayStart - 3 * DAY + 9 * HOUR;
      const pastPublic = await createOccurrence(
        ctx,
        organizationId,
        publicType,
        { startsAt: pastStart },
      );
      const pastPrivate = await createOccurrence(
        ctx,
        organizationId,
        privateType,
        { startsAt: pastStart },
      );
      const pastEarlier = await createOccurrence(
        ctx,
        organizationId,
        publicType,
        { startsAt: earlierStart },
      );
      const tieOrder = [pastPublic.occurrenceId, pastPrivate.occurrenceId].sort(
        (a, b) => a.localeCompare(b),
      );
      const staffPast = await ctx.tMaker.query(
        api.events.workshopEvents.listWorkshopEvents,
        { organizationId, status: "past" },
      );
      expect(staffPast.upcoming).toEqual([]);
      expect(staffPast.past.map((e) => e.sessionId)).toEqual([
        ...tieOrder,
        pastEarlier.occurrenceId,
      ]);
      const memberPast = await ctx.tHarley.query(
        api.events.workshopEvents.listWorkshopEvents,
        { organizationId, status: "past" },
      );
      expect(memberPast.past.map((e) => e.sessionId)).toEqual([
        pastPublic.occurrenceId,
        pastEarlier.occurrenceId,
      ]);
      const staffAll = await ctx.tMaker.query(
        api.events.workshopEvents.listWorkshopEvents,
        { organizationId, status: "all" },
      );
      expect(staffAll.upcoming).toHaveLength(5);
      expect(staffAll.past).toHaveLength(3);
      expect(staffAll.upcoming.some((e) => e.sessionId === cancelledOcc)).toBe(
        false,
      );
      expect(staffAll.upcoming.some((e) => e.sessionId === invalidOcc)).toBe(
        false,
      );
      await flushScheduledFunctions(ctx.t);
    },
    TEST_TIMEOUT,
  );

  test(
    "platform-admin member gets staff-tier event visibility/policy while non-members and fail-closed moderation stay enforced",
    async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Admin Events Lab");
      const otherOrg = await createOrg(ctx, "Admin Events Other");
      const harleyId = await profileIdBySubject(ctx.t, "1");
      await addMember(ctx, organizationId, harleyId);
      // Aera keeps platform.admin privilege but has only member org role here.
      await addMember(ctx, organizationId, ctx.aeraId, "member");

      const privateType = await createEventType(ctx, organizationId, {
        name: "Admin Private Event",
        slug: "admin-private-event",
        visibility: "private",
      });
      const memberList = await ctx.tHarley.query(
        api.events.eventTypes.listEventTypes,
        { organizationId },
      );
      expect(memberList.some((row) => row._id === privateType)).toBe(false);
      const adminList = await ctx.tAera.query(
        api.events.eventTypes.listEventTypes,
        { organizationId },
      );
      expect(adminList.some((row) => row._id === privateType)).toBe(true);
      expect(
        adminList.find((row) => row._id === privateType)?.moderationStatus,
      ).toBe("clean");
      const adminBySlug = await ctx.tAera.query(
        api.events.eventTypes.getEventTypeBySlug,
        { organizationId, slug: "admin-private-event" },
      );
      expect(adminBySlug._id).toBe(privateType);
      const { eventTypeId: adminCreated } = await ctx.tAera.mutation(
        api.events.eventTypes.createEventType,
        {
          organizationId,
          name: "Admin Created Event",
          slug: "admin-created-event",
          description: "x",
          timeZone: "Asia/Manila",
          durationMinutes: 60,
          capacity: 5,
        },
      );
      const start = nextMonday9am();
      const { occurrenceId: privateOcc } = await createOccurrence(
        ctx,
        organizationId,
        privateType,
        { startsAt: start },
        ctx.tAera,
      );
      const adminWorkshop = await ctx.tAera.query(
        api.events.workshopEvents.listWorkshopEvents,
        { organizationId, serviceId: privateType },
      );
      expect(adminWorkshop.upcoming.map((e) => e.sessionId)).toEqual([
        privateOcc,
      ]);
      expect(adminCreated).toBeDefined();

      // Platform admin with no membership in otherOrg is still rejected.
      await expect(
        ctx.tAera.query(api.events.eventTypes.listEventTypes, {
          organizationId: otherOrg,
        }),
      ).rejects.toThrow(/Not a member of this organization/);
      await expect(
        ctx.tAera.query(api.events.eventTypes.getEventType, {
          organizationId: otherOrg,
          eventTypeId: privateType,
        }),
      ).rejects.toThrow(/Not a member of this organization/);

      // Fail-closed moderation: pending event types hidden from members, visible
      // to moderation staff/platform admin, and registrations blocked.
      await withEnv(
        { OPENAI_API_KEY: undefined, ALLOW_UNMODERATED_TEXT: undefined },
        async () => {
          const pendingType = await createEventType(ctx, organizationId, {
            name: "Admin Pending Event",
            slug: "admin-pending-event",
          });
          const pendingDoc = await getEventTypeDoc(ctx, pendingType);
          expect(pendingDoc?.moderationStatus).toBe("pending");
          expect(
            await ctx.tHarley.query(api.events.eventTypes.listEventTypes, {
              organizationId,
            }),
          ).not.toContainEqual(expect.objectContaining({ _id: pendingType }));
          await expect(
            ctx.tHarley.query(api.events.eventTypes.getEventType, {
              organizationId,
              eventTypeId: pendingType,
            }),
          ).rejects.toThrow(/Event type is not available/);
          const adminPending = await ctx.tAera.query(
            api.events.eventTypes.getEventType,
            { organizationId, eventTypeId: pendingType },
          );
          expect(adminPending.moderationStatus).toBe("pending");
          const { occurrenceId: pendingOcc } = await createOccurrence(
            ctx,
            organizationId,
            pendingType,
            { startsAt: start + HOUR },
          );
          await expect(
            ctx.tHarley.mutation(
              api.events.registrations.registerForOccurrence,
              { organizationId, occurrenceId: pendingOcc },
            ),
          ).rejects.toThrow(/Event type is not available/);
          // A registration that existed before moderation went pending can no
          // longer be transferred.
          await ctx.t.run((c) =>
            c.db.patch("eventTypes", pendingType, {
              moderationStatus: "clean",
            }),
          );
          const pendingCleanReg = await ctx.tAera.mutation(
            api.events.registrations.registerForOccurrence,
            { organizationId, occurrenceId: pendingOcc },
          );
          await ctx.t.run((c) =>
            c.db.patch("eventTypes", pendingType, {
              moderationStatus: "pending",
            }),
          );
          await expect(
            ctx.tAera.mutation(api.events.registrations.transferRegistration, {
              organizationId,
              registrationId: pendingCleanReg.registrationId,
              targetProfileId: harleyId,
            }),
          ).rejects.toThrow(/Event type is not available/);
        },
      );
      await flushScheduledFunctions(ctx.t);
    },
    TEST_TIMEOUT,
  );
});

describe("events subsystem archive regression anchors", () => {
  test(
    "regression: archiveEventType is atomic on paid linked bookings, cancels future occurrences/series/registrations, preserves past",
    async () => {
      const ctx = await setupUsers();
      const organizationId = await createOrg(ctx, "Archive Deep Lab");
      const otherOrg = await createOrg(ctx, "Archive Deep Other");
      const harleyId = await profileIdBySubject(ctx.t, "1");
      await addMember(ctx, organizationId, harleyId);
      const dana = await createExtraUser(ctx, "arch-dana", "Dana Archive");
      await addMember(ctx, organizationId, dana.id);

      const typeId = await createEventType(ctx, organizationId, {
        name: "Archive Deep Type",
        slug: "archive-deep-type",
        capacity: 5,
      });
      const start = nextMonday9am();
      const { occurrenceId: futureOcc, eventSeriesId: futureSeries } =
        await createOccurrence(ctx, organizationId, typeId, {
          startsAt: start,
          endsAt: start + HOUR,
        });
      const regFuture = await ctx.tHarley.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId: futureOcc },
      );
      const paidStart = start + DAY;
      const { occurrenceId: paidOcc } = await createOccurrence(
        ctx,
        organizationId,
        typeId,
        { startsAt: paidStart, endsAt: paidStart + HOUR },
      );
      const paidBooking = await ctx.tHarley.mutation(
        api.bookings.bookings.createBooking,
        {
          organizationId,
          kind: "event",
          eventTypeId: typeId,
          occurrenceId: paidOcc,
          title: "Archive paid seat",
          description: "x",
          lines: [],
        },
      );
      await ctx.t.run((c) =>
        c.db.patch("bookings", paidBooking.bookingId, { status: "paid" }),
      );
      const pastStart = Date.now() - 3 * DAY;
      const { occurrenceId: pastOcc, eventSeriesId: pastSeries } =
        await createOccurrence(ctx, organizationId, typeId, {
          startsAt: pastStart,
          endsAt: pastStart + HOUR,
        });
      await ctx.t.run((c) =>
        c.db.patch("eventSeries", pastSeries, { status: "completed" }),
      );

      // Non-staff and cross-org archive attempts are rejected.
      await expect(
        ctx.tHarley.mutation(api.events.eventTypes.archiveEventType, {
          organizationId,
          eventTypeId: typeId,
        }),
      ).rejects.toThrow(/insufficient-role/);
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.archiveEventType, {
          organizationId: otherOrg,
          eventTypeId: typeId,
        }),
      ).rejects.toThrow(/not found in this organization/);

      // Paid linked booking guard rolls back all earlier cancellations.
      await expect(
        ctx.tMaker.mutation(api.events.eventTypes.archiveEventType, {
          organizationId,
          eventTypeId: typeId,
        }),
      ).rejects.toThrow(/Refund\/void linked payments/);
      expect((await getEventTypeDoc(ctx, typeId))?.status).toBe("active");
      expect((await getOccurrenceDoc(ctx, futureOcc))?.status).toBe(
        "scheduled",
      );
      expect((await getOccurrenceDoc(ctx, paidOcc))?.status).toBe("scheduled");
      expect(
        (await getRegistrationDoc(ctx, regFuture.registrationId))?.status,
      ).toBe("registered");
      expect(
        (await ctx.t.run((c) => c.db.get("eventSeries", futureSeries)))?.status,
      ).toBe("active");

      // Once the linked booking is no longer paid, archive cascades cleanly.
      await ctx.t.run((c) =>
        c.db.patch("bookings", paidBooking.bookingId, { status: "pending" }),
      );
      await ctx.tMaker.mutation(api.events.eventTypes.archiveEventType, {
        organizationId,
        eventTypeId: typeId,
      });
      const archivedType = await getEventTypeDoc(ctx, typeId);
      expect(archivedType?.status).toBe("archived");
      expect((await getOccurrenceDoc(ctx, futureOcc))?.status).toBe(
        "cancelled",
      );
      expect((await getOccurrenceDoc(ctx, paidOcc))?.status).toBe("cancelled");
      expect((await getOccurrenceDoc(ctx, pastOcc))?.status).toBe("scheduled");
      expect(
        (await getRegistrationDoc(ctx, regFuture.registrationId))?.status,
      ).toBe("cancelled");
      expect(
        (await ctx.t.run((c) => c.db.get("eventSeries", futureSeries)))?.status,
      ).toBe("cancelled");
      expect(
        (await ctx.t.run((c) => c.db.get("eventSeries", pastSeries)))?.status,
      ).toBe("completed");
      expect(await auditActions(ctx, organizationId)).toEqual(
        expect.arrayContaining(["eventType.archived", "occurrence.cancelled"]),
      );
      // Archived event type cannot spawn new occurrences.
      await expect(
        createOccurrence(ctx, organizationId, typeId, {
          startsAt: start + 2 * DAY,
        }),
      ).rejects.toThrow(/Event type is archived/);
      // Bookings lifecycle remains usable after archive cancellation outbox.
      await ctx.t.action(internal.bookings.outbox.processDomainEvents, {});
      await flushScheduledFunctions(ctx.t);
    },
    TEST_TIMEOUT,
  );
});
