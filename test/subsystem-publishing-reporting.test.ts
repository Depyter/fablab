import { describe, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { formatIcalUtc } from "../shared/ical";
import { setupUsers } from "./helper";

const HOUR = 3_600_000;
const DAY = 86_400_000;

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type Role = "owner" | "admin" | "staff" | "member";
type Visibility = "public" | "unlisted" | "private";
type EventModeration = "pending" | "clean" | "flagged" | "failed";
type OccurrenceStatus = "scheduled" | "cancelled" | "completed";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Minimal RFC 4180 parser used only to verify export round-trips. */
function parseCsv(csv: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  let i = 0;
  while (i < csv.length) {
    const ch = csv[i];
    if (quoted) {
      if (ch === '"') {
        if (csv[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i += 1;
        continue;
      }
      field += ch ?? "";
      i += 1;
      continue;
    }
    if (ch === '"' && field === "") {
      quoted = true;
      i += 1;
      continue;
    }
    if (ch === ",") {
      record.push(field);
      field = "";
      i += 1;
      continue;
    }
    if (ch === "\r" && csv[i + 1] === "\n") {
      record.push(field);
      records.push(record);
      record = [];
      field = "";
      i += 2;
      continue;
    }
    field += ch ?? "";
    i += 1;
  }
  if (field !== "" || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  return records;
}

function needsFormulaPrefix(text: string): boolean {
  if (text.length === 0) return false;
  for (const char of text) {
    if (char === "\t" || char === "\r" || char === "\n") return true;
    if (/^[\s\p{Cc}\p{Cf}]$/u.test(char)) continue;
    return char === "=" || char === "+" || char === "-" || char === "@";
  }
  return false;
}

function expectedCsvString(text: string): string {
  return needsFormulaPrefix(text) ? `'${text}` : text;
}

function unfoldIcal(ics: string): string[] {
  expect(ics.endsWith("\r\n")).toBe(true);
  const unfolded = ics.replace(/\r\n[ \t]/g, "");
  expect(unfolded.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
  const body = unfolded.endsWith("\r\n") ? unfolded.slice(0, -2) : unfolded;
  return body.split("\r\n");
}

function unescapeIcalText(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch !== "\\") {
      out += ch ?? "";
      continue;
    }
    const next = value[i + 1];
    i += 1;
    if (next === undefined) out += "\\";
    else if (next === "n" || next === "N") out += "\n";
    else out += next;
  }
  return out;
}

function parseIcs(ics: string): {
  headers: Record<string, string>;
  events: Array<Record<string, string>>;
  lines: string[];
} {
  const lines = unfoldIcal(ics);
  const headers: Record<string, string> = {};
  const events: Array<Record<string, string>> = [];
  let current: Record<string, string> | null = null;
  for (const line of lines) {
    if (line === "BEGIN:VEVENT") {
      current = {};
      continue;
    }
    if (line === "END:VEVENT") {
      if (!current) throw new Error("END:VEVENT without BEGIN");
      events.push(current);
      current = null;
      continue;
    }
    if (
      line === "BEGIN:VCALENDAR" ||
      line === "END:VCALENDAR" ||
      line === "VERSION:2.0" ||
      line === "PRODID:-//Generic Events//EN" ||
      line === "CALSCALE:GREGORIAN"
    ) {
      continue;
    }
    const colon = line.indexOf(":");
    if (colon === -1) throw new Error(`Malformed line: ${line}`);
    const key = line.slice(0, colon);
    const value = line.slice(colon + 1);
    if (current) current[key] = value;
    else headers[key] = value;
  }
  return { headers, events, lines };
}

async function insertOrg(
  t: Ctx["t"],
  args: {
    name: string;
    slug: string;
    status?: "active" | "archived";
    description?: string;
    websiteUrl?: string;
    timeZone?: string;
    currency?: string;
  },
): Promise<Id<"organizations">> {
  return await t.run((ctx) =>
    ctx.db.insert("organizations", {
      name: args.name,
      slug: args.slug,
      timeZone: args.timeZone ?? "Asia/Manila",
      currency: args.currency ?? "PHP",
      status: args.status ?? "active",
      ...(args.description !== undefined
        ? { description: args.description }
        : {}),
      ...(args.websiteUrl !== undefined ? { websiteUrl: args.websiteUrl } : {}),
    }),
  );
}

async function addMembership(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
  role: Role,
  status: "active" | "suspended" = "active",
): Promise<Id<"memberships">> {
  return await t.run((ctx) =>
    ctx.db.insert("memberships", {
      organizationId,
      userProfileId,
      role,
      status,
    }),
  );
}

async function createActor(
  ctx: Ctx,
  userId: string,
  name: string,
  email: string,
  privileges: Array<"platform.admin" | "org.create"> = [],
  accountStatus: "active" | "suspended" = "active",
) {
  const id = await ctx.t.run((c) =>
    c.db.insert("userProfile", {
      userId,
      name,
      email,
      privileges,
      accountStatus,
    }),
  );
  return {
    id,
    t: ctx.t.withIdentity({ subject: userId, name }),
  };
}

async function insertEventType(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    name: string;
    slug: string;
    description?: string;
    visibility?: Visibility;
    status?: "active" | "archived";
    moderationStatus?: EventModeration;
    category?: string;
    tags?: string[];
    durationMinutes?: number;
    capacity?: number;
    priceBookId?: Id<"priceBooks">;
    availability?: "available" | "unavailable";
    requirements?: string[];
    fileTypes?: string[];
    availableDays?: number[];
    imagesStorageIds?: Id<"_storage">[];
    sampleStorageIds?: Id<"_storage">[];
    recurrenceFreq?: "daily" | "weekly" | "monthly" | "yearly";
  },
): Promise<Id<"eventTypes">> {
  return await t.run((ctx) =>
    ctx.db.insert("eventTypes", {
      organizationId: args.organizationId,
      name: args.name,
      slug: args.slug,
      description: args.description ?? "Description",
      timeZone: "Asia/Manila",
      durationMinutes: args.durationMinutes ?? 60,
      capacity: args.capacity ?? 5,
      visibility: args.visibility ?? "public",
      status: args.status ?? "active",
      ...(args.moderationStatus !== undefined
        ? { moderationStatus: args.moderationStatus }
        : {}),
      ...(args.category !== undefined ? { category: args.category } : {}),
      ...(args.tags !== undefined ? { tags: args.tags } : {}),
      ...(args.priceBookId !== undefined
        ? { priceBookId: args.priceBookId }
        : {}),
      ...(args.availability !== undefined
        ? { availability: args.availability }
        : {}),
      ...(args.requirements !== undefined
        ? { requirements: args.requirements }
        : {}),
      ...(args.fileTypes !== undefined ? { fileTypes: args.fileTypes } : {}),
      ...(args.availableDays !== undefined
        ? { availableDays: args.availableDays }
        : {}),
      ...(args.imagesStorageIds !== undefined
        ? { imagesStorageIds: args.imagesStorageIds }
        : {}),
      ...(args.sampleStorageIds !== undefined
        ? { sampleStorageIds: args.sampleStorageIds }
        : {}),
      ...(args.recurrenceFreq !== undefined
        ? { recurrenceFreq: args.recurrenceFreq }
        : {}),
    }),
  );
}

async function insertSeries(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    eventTypeId: Id<"eventTypes">;
    firstStartTime?: number;
    status?: "active" | "completed" | "cancelled";
  },
): Promise<Id<"eventSeries">> {
  const first = args.firstStartTime ?? Date.now() + DAY;
  return await t.run((ctx) =>
    ctx.db.insert("eventSeries", {
      organizationId: args.organizationId,
      eventTypeId: args.eventTypeId,
      firstStartTime: first,
      firstEndTime: first + HOUR,
      mode: "single",
      status: args.status ?? "active",
    }),
  );
}

async function insertOccurrence(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    eventTypeId: Id<"eventTypes">;
    eventSeriesId: Id<"eventSeries">;
    startsAt: number;
    endsAt?: number;
    status?: OccurrenceStatus;
    capacity?: number;
    registeredCount?: number;
  },
): Promise<Id<"occurrences">> {
  return await t.run((ctx) =>
    ctx.db.insert("occurrences", {
      organizationId: args.organizationId,
      eventSeriesId: args.eventSeriesId,
      eventTypeId: args.eventTypeId,
      startsAt: args.startsAt,
      endsAt: args.endsAt ?? args.startsAt + HOUR,
      capacity: args.capacity ?? 5,
      registeredCount: args.registeredCount ?? 0,
      status: args.status ?? "scheduled",
      resourceIds: [],
      materialIds: [],
    }),
  );
}

async function storeGatewayFile(
  t: Ctx["t"],
  args: {
    uploaderId: Id<"userProfile">;
    organizationId?: Id<"organizations">;
    originalName: string;
    mimeType?: string;
    status?: "pending" | "claimed" | "flagged";
    moderationStatus?: "pending" | "clean" | "flagged" | "failed" | "skipped";
  },
): Promise<{ fileId: Id<"fileRecords">; storageId: Id<"_storage"> }> {
  return await t.run(async (ctx) => {
    const storageId = await ctx.storage.store(
      new Blob([args.originalName], { type: args.mimeType ?? "image/png" }),
    );
    const fileId = await ctx.db.insert("fileRecords", {
      ...(args.organizationId ? { organizationId: args.organizationId } : {}),
      storageId,
      originalName: args.originalName,
      mimeType: args.mimeType ?? "image/png",
      status: args.status ?? "claimed",
      moderationStatus: args.moderationStatus ?? "clean",
      uploadedBy: args.uploaderId,
    });
    return { fileId, storageId };
  });
}

async function storeBlobOnly(
  t: Ctx["t"],
  content: string,
): Promise<Id<"_storage">> {
  return await t.run((ctx) =>
    ctx.storage.store(new Blob([content], { type: "image/png" })),
  );
}

async function insertPriceBook(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    name?: string;
    currency?: string;
    version?: number;
    status?: "active" | "archived";
  },
): Promise<Id<"priceBooks">> {
  return await t.run((ctx) =>
    ctx.db.insert("priceBooks", {
      organizationId: args.organizationId,
      name: args.name ?? "Book",
      currency: args.currency ?? "PHP",
      version: args.version ?? 1,
      status: args.status ?? "active",
    }),
  );
}

async function insertPriceItem(
  t: Ctx["t"],
  args: {
    priceBookId: Id<"priceBooks">;
    itemId: string;
    kind: "flat" | "time";
    variantName?: string;
    amountCents?: number;
    setupFeeCents?: number;
    timeRateCents?: number;
    unitName?: "minute" | "hour" | "day";
  },
): Promise<Id<"priceItems">> {
  return await t.run((ctx) =>
    ctx.db.insert("priceItems", {
      priceBookId: args.priceBookId,
      itemId: args.itemId,
      kind: args.kind,
      ...(args.variantName !== undefined
        ? { variantName: args.variantName }
        : {}),
      ...(args.amountCents !== undefined
        ? { amountCents: args.amountCents }
        : {}),
      ...(args.setupFeeCents !== undefined
        ? { setupFeeCents: args.setupFeeCents }
        : {}),
      ...(args.timeRateCents !== undefined
        ? { timeRateCents: args.timeRateCents }
        : {}),
      ...(args.unitName !== undefined ? { unitName: args.unitName } : {}),
    }),
  );
}

async function insertMaterial(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    name: string;
    category?: string;
    unit?: string;
    unitPriceCents?: number;
    costPerUnitCents?: number;
    color?: string;
    imageFileId?: Id<"_storage">;
    moderationStatus?: EventModeration;
    currentStockMilli?: number;
  },
): Promise<Id<"catalogMaterials">> {
  return await t.run((ctx) =>
    ctx.db.insert("catalogMaterials", {
      organizationId: args.organizationId,
      name: args.name,
      category: args.category ?? "Material",
      unit: args.unit ?? "g",
      currentStockMilli: args.currentStockMilli ?? 5000,
      ...(args.unitPriceCents !== undefined
        ? { unitPriceCents: args.unitPriceCents }
        : {}),
      ...(args.costPerUnitCents !== undefined
        ? { costPerUnitCents: args.costPerUnitCents }
        : {}),
      ...(args.color !== undefined ? { color: args.color } : {}),
      ...(args.imageFileId !== undefined
        ? { imageFileId: args.imageFileId }
        : {}),
      ...(args.moderationStatus !== undefined
        ? { moderationStatus: args.moderationStatus }
        : {}),
    }),
  );
}

async function insertResource(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    name: string;
    category?: string;
    type?: string;
    description?: string;
    status?: "available" | "unavailable" | "maintenance";
    quantityTotal?: number;
    moderationStatus?: EventModeration;
  },
): Promise<Id<"catalogResources">> {
  return await t.run((ctx) =>
    ctx.db.insert("catalogResources", {
      organizationId: args.organizationId,
      name: args.name,
      category: args.category ?? "room",
      type: args.type ?? "space",
      description: args.description ?? "Description",
      status: args.status ?? "available",
      quantityTotal: args.quantityTotal ?? 1,
      imageFileIds: [],
      ...(args.moderationStatus !== undefined
        ? { moderationStatus: args.moderationStatus }
        : {}),
    }),
  );
}

async function insertBooking(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    participantProfileId: Id<"userProfile">;
    title?: string;
    description?: string;
    notes?: string;
    kind?: "event" | "service_job" | "resource_booking";
    status?:
      | "pending"
      | "approved"
      | "rejected"
      | "completed"
      | "cancelled"
      | "paid"
      | "claimed";
    totalCents?: number;
    totalPaidCents?: number;
    eventTypeId?: Id<"eventTypes">;
    occurrenceId?: Id<"occurrences">;
  },
): Promise<Id<"bookings">> {
  return await t.run((ctx) =>
    ctx.db.insert("bookings", {
      organizationId: args.organizationId,
      kind: args.kind ?? "event",
      participantProfileId: args.participantProfileId,
      title: args.title ?? "Booking",
      description: args.description ?? "",
      notes: args.notes ?? "",
      status: args.status ?? "pending",
      totalCents: args.totalCents ?? 0,
      totalPaidCents: args.totalPaidCents ?? 0,
      stockAllocated: false,
      ...(args.eventTypeId !== undefined
        ? { eventTypeId: args.eventTypeId }
        : {}),
      ...(args.occurrenceId !== undefined
        ? { occurrenceId: args.occurrenceId }
        : {}),
    }),
  );
}

async function insertPayment(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
    kind?: "payment" | "refund";
    amountCents?: number;
    mode?: "cash" | "gcash" | "card" | "bank" | "other";
    reference?: string;
    status?: "recorded" | "unverified" | "void";
    recordedBy: Id<"userProfile">;
    relatedPaymentId?: Id<"payments">;
    paymentIntentId?: Id<"paymentIntents">;
  },
): Promise<Id<"payments">> {
  return await t.run((ctx) =>
    ctx.db.insert("payments", {
      organizationId: args.organizationId,
      bookingId: args.bookingId,
      kind: args.kind ?? "payment",
      amountCents: args.amountCents ?? 0,
      mode: args.mode ?? "cash",
      reference: args.reference ?? "",
      status: args.status ?? "recorded",
      recordedBy: args.recordedBy,
      proofFileIds: [],
      ...(args.relatedPaymentId !== undefined
        ? { relatedPaymentId: args.relatedPaymentId }
        : {}),
      ...(args.paymentIntentId !== undefined
        ? { paymentIntentId: args.paymentIntentId }
        : {}),
    }),
  );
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
  return await t.run((ctx) =>
    ctx.db.insert("registrations", {
      organizationId: args.organizationId,
      occurrenceId: args.occurrenceId,
      eventTypeId: args.eventTypeId,
      participantProfileId: args.participantProfileId,
      status: args.status,
    }),
  );
}

async function insertNotification(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    recipientProfileId: Id<"userProfile">;
    status: "pending" | "sent" | "deadLetter" | "cancelled";
    idempotencyKey: string;
  },
): Promise<Id<"notifications">> {
  const now = Date.now();
  return await t.run((ctx) =>
    ctx.db.insert("notifications", {
      organizationId: args.organizationId,
      recipientProfileId: args.recipientProfileId,
      channel: "email",
      templateKey: "test",
      eventType: "test.event",
      subject: "Subject",
      body: "Body",
      payload: "{}",
      status: args.status,
      idempotencyKey: args.idempotencyKey,
      fireAt: now,
      nextAttemptAt: now,
      attempts: 0,
    }),
  );
}

async function insertPaymentIntent(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
    createdBy: Id<"userProfile">;
    status: "requiresAction" | "succeeded" | "failed" | "cancelled";
    provider?: "manual" | "stub";
    amountCents?: number;
  },
): Promise<Id<"paymentIntents">> {
  return await t.run((ctx) =>
    ctx.db.insert("paymentIntents", {
      organizationId: args.organizationId,
      bookingId: args.bookingId,
      provider: args.provider ?? "manual",
      amountCents: args.amountCents ?? 100,
      status: args.status,
      createdBy: args.createdBy,
      expiresAt: Date.now() + 15 * 60_000,
    }),
  );
}

async function makeFeedbackRefs(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
  participantProfileId: Id<"userProfile">,
): Promise<{
  occurrenceId: Id<"occurrences">;
  registrationId: Id<"registrations">;
}> {
  return await t.run(async (ctx) => {
    const eventTypeId = await ctx.db.insert("eventTypes", {
      organizationId,
      name: "Feedback Ref Type",
      slug: "feedback-ref-type",
      description: "ref",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      visibility: "public",
      status: "active",
      moderationStatus: "clean",
    });
    const seriesId = await ctx.db.insert("eventSeries", {
      organizationId,
      eventTypeId,
      firstStartTime: Date.now() - 2 * DAY,
      firstEndTime: Date.now() - 2 * DAY + HOUR,
      mode: "single",
      status: "active",
    });
    const occurrenceId = await ctx.db.insert("occurrences", {
      organizationId,
      eventSeriesId: seriesId,
      eventTypeId,
      startsAt: Date.now() - 2 * DAY,
      endsAt: Date.now() - 2 * DAY + HOUR,
      capacity: 5,
      registeredCount: 0,
      status: "completed",
      resourceIds: [],
      materialIds: [],
    });
    const registrationId = await ctx.db.insert("registrations", {
      organizationId,
      occurrenceId,
      eventTypeId,
      participantProfileId,
      status: "cancelled",
    });
    await ctx.db.delete("registrations", registrationId);
    await ctx.db.delete("occurrences", occurrenceId);
    await ctx.db.delete("eventSeries", seriesId);
    await ctx.db.delete("eventTypes", eventTypeId);
    return { occurrenceId, registrationId };
  });
}

function publicEventTypeKeys(includeRecurrence: boolean): string[] {
  return [
    "_id",
    "name",
    "slug",
    "description",
    "durationMinutes",
    "capacity",
    "category",
    "tags",
    ...(includeRecurrence ? ["recurrenceFreq"] : []),
    "visibility",
    "kind",
    "status",
    "pricing",
    "images",
    "samples",
    "requirements",
    "fileTypes",
    "availableDays",
    "materials",
    "resources",
    "truncated",
  ].sort();
}

describe("publishing discovery regression", () => {
  test("org resolution: explicit slug trimming, archived exclusion, default oldest active, empty universe", async () => {
    const ctx = await setupUsers();
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicOrganization, {}),
    ).toBeNull();
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicOrganization, {
        orgSlug: "   ",
      }),
    ).toBeNull();
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicOrganization, {
        orgSlug: "missing",
      }),
    ).toBeNull();
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {}),
    ).toEqual([]);
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
        orgSlug: " ",
      }),
    ).toEqual([]);
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicEventType, {
        slug: "anything",
      }),
    ).toBeNull();
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicEventType, {
        orgSlug: "",
        slug: "anything",
      }),
    ).toBeNull();
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicOccurrences, {}),
    ).toEqual([]);
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicOccurrences, {
        orgSlug: "  ",
      }),
    ).toEqual([]);
    await expect(
      ctx.t.query(api.publishing.discovery.getPublicEventIcal, {}),
    ).rejects.toThrow(/Organization not found/);
    await expect(
      ctx.t.query(api.publishing.discovery.getPublicEventIcal, {
        orgSlug: "missing",
      }),
    ).rejects.toThrow(/Organization not found/);
    await expect(
      ctx.t.query(api.publishing.discovery.getPublicEventIcal, {
        orgSlug: "   ",
      }),
    ).rejects.toThrow(/Organization not found/);

    const alpha = await insertOrg(ctx.t, {
      name: "Alpha Lab",
      slug: "alpha-lab",
      description: "Desc;\\,",
      websiteUrl: "https://alpha.example.org",
      timeZone: "Asia/Manila",
    });
    await sleep(5);
    const beta = await insertOrg(ctx.t, {
      name: "Beta Lab",
      slug: "beta-lab",
      currency: "PHP",
    });
    await insertOrg(ctx.t, {
      name: "Archived Lab",
      slug: "archived-lab",
      status: "archived",
    });
    const alphaType = await insertEventType(ctx.t, {
      organizationId: alpha,
      name: "Alpha Event",
      slug: "alpha-event",
      moderationStatus: "clean",
    });
    const betaType = await insertEventType(ctx.t, {
      organizationId: beta,
      name: "Beta Event",
      slug: "beta-event",
      moderationStatus: "clean",
    });

    const publicOrg = await ctx.t.query(
      api.publishing.discovery.getPublicOrganization,
      { orgSlug: "  alpha-lab  " },
    );
    expect(publicOrg).toEqual({
      name: "Alpha Lab",
      slug: "alpha-lab",
      description: "Desc;\\,",
      websiteUrl: "https://alpha.example.org",
      timeZone: "Asia/Manila",
      publicEventTypeCount: 1,
      truncated: false,
    });
    expect(Object.keys(publicOrg ?? {}).sort()).toEqual(
      [
        "name",
        "slug",
        "description",
        "websiteUrl",
        "timeZone",
        "publicEventTypeCount",
        "truncated",
      ].sort(),
    );
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicOrganization, {}),
    ).toMatchObject({ slug: "alpha-lab" });
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicOrganization, {
        orgSlug: "archived-lab",
      }),
    ).toBeNull();
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicOrganization, {
        orgSlug: "  archived-lab  ",
      }),
    ).toBeNull();
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
        orgSlug: "archived-lab",
      }),
    ).toEqual([]);
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicEventType, {
        orgSlug: "archived-lab",
        slug: "alpha-event",
      }),
    ).toBeNull();
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicOccurrences, {
        orgSlug: "archived-lab",
      }),
    ).toEqual([]);
    await expect(
      ctx.t.query(api.publishing.discovery.getPublicEventIcal, {
        orgSlug: "archived-lab",
      }),
    ).rejects.toThrow(/Organization not found/);

    // Default orgSlug resolves the oldest active org (alpha), not beta/archived.
    expect(
      (
        await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {})
      ).map((row) => row.slug),
    ).toEqual(["alpha-event"]);
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicEventType, {
        slug: "beta-event",
      }),
    ).toBeNull();
    expect(
      (await ctx.t.query(api.publishing.discovery.getPublicEventIcal, {}))
        .filename,
    ).toBe("alpha-lab.ics");
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicOccurrences, {
        eventTypeId: betaType,
      }),
    ).toEqual([]);
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicOccurrences, {
        eventTypeId: alphaType,
      }),
    ).toEqual([]);

    await ctx.t.run((c) =>
      c.db.patch("organizations", alpha, { status: "archived" }),
    );
    expect(
      (await ctx.t.query(api.publishing.discovery.getPublicOrganization, {}))
        ?.slug,
    ).toBe("beta-lab");
    expect(
      (
        await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {})
      ).map((row) => row.slug),
    ).toEqual(["beta-event"]);
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicEventType, {
        slug: "beta-event",
      }),
    ).not.toBeNull();
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicEventType, {
        slug: "alpha-event",
      }),
    ).toBeNull();
    expect(
      (await ctx.t.query(api.publishing.discovery.getPublicEventIcal, {}))
        .filename,
    ).toBe("beta-lab.ics");

    await ctx.t.run((c) =>
      c.db.patch("organizations", beta, { status: "archived" }),
    );
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicOrganization, {}),
    ).toBeNull();
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {}),
    ).toEqual([]);
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicEventType, {
        slug: "beta-event",
      }),
    ).toBeNull();
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicOccurrences, {}),
    ).toEqual([]);
    await expect(
      ctx.t.query(api.publishing.discovery.getPublicEventIcal, {}),
    ).rejects.toThrow(/Organization not found/);
  });

  test("event type visibility, moderation gating, filters, sorting, limits and strict DTO privacy", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, {
      name: "Discovery Lab",
      slug: "discovery-lab",
      description: "Org description",
      websiteUrl: "https://discovery.example.org",
    });
    await sleep(5);
    const otherOrg = await insertOrg(ctx.t, {
      name: "Other Lab",
      slug: "other-lab",
    });

    const alpha = await insertEventType(ctx.t, {
      organizationId: org,
      name: "Alpha Pottery",
      slug: "alpha",
      description: "Clay workshop for beginners",
      category: "Craft",
      tags: ["clay", "Beginner"],
      requirements: ["apron"],
      fileTypes: ["Images"],
      availableDays: [1, 3],
      moderationStatus: "clean",
      recurrenceFreq: "weekly",
    });
    const alphaSecond = await insertEventType(ctx.t, {
      organizationId: org,
      name: "Alpha Pottery",
      slug: "alpha-a",
      description: "Second craft workshop",
      category: "craft",
      tags: ["clay"],
      moderationStatus: "clean",
    });
    const beta = await insertEventType(ctx.t, {
      organizationId: org,
      name: "Beta Printing",
      slug: "beta",
      description: "3D printing basics",
      category: "digital",
      tags: ["3d"],
      moderationStatus: "clean",
    });
    await insertEventType(ctx.t, {
      organizationId: org,
      name: "Pending Type",
      slug: "pending",
      moderationStatus: "pending",
    });
    await insertEventType(ctx.t, {
      organizationId: org,
      name: "Flagged Type",
      slug: "flagged",
      moderationStatus: "flagged",
    });
    await insertEventType(ctx.t, {
      organizationId: org,
      name: "Failed Type",
      slug: "failed",
      moderationStatus: "failed",
    });
    await insertEventType(ctx.t, {
      organizationId: org,
      name: "Unlisted Sale",
      slug: "unlisted",
      visibility: "unlisted",
      category: "Craft",
      tags: ["clay"],
      moderationStatus: "clean",
    });
    await insertEventType(ctx.t, {
      organizationId: org,
      name: "Private Club",
      slug: "private",
      visibility: "private",
      moderationStatus: "clean",
    });
    await insertEventType(ctx.t, {
      organizationId: org,
      name: "Old Class",
      slug: "archived",
      status: "archived",
      moderationStatus: "clean",
    });
    await insertEventType(ctx.t, {
      organizationId: otherOrg,
      name: "Other Lab Event",
      slug: "other-event",
      moderationStatus: "clean",
    });
    await insertEventType(ctx.t, {
      organizationId: otherOrg,
      name: "Other Alpha",
      slug: "alpha",
      moderationStatus: "clean",
    });

    const orgDto = await ctx.t.query(
      api.publishing.discovery.getPublicOrganization,
      { orgSlug: "discovery-lab" },
    );
    expect(orgDto).toEqual({
      name: "Discovery Lab",
      slug: "discovery-lab",
      description: "Org description",
      websiteUrl: "https://discovery.example.org",
      timeZone: "Asia/Manila",
      publicEventTypeCount: 3,
      truncated: false,
    });

    const all = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "discovery-lab" },
    );
    expect(all.map((row) => row.slug)).toEqual(["alpha", "alpha-a", "beta"]);
    const alphaDto = all[0];
    if (!alphaDto) throw new Error("missing alpha DTO");
    expect(Object.keys(alphaDto).sort()).toEqual(publicEventTypeKeys(true));
    expect(alphaDto).toMatchObject({
      _id: alpha,
      name: "Alpha Pottery",
      slug: "alpha",
      description: "Clay workshop for beginners",
      durationMinutes: 60,
      capacity: 5,
      category: "Craft",
      tags: ["clay", "Beginner"],
      recurrenceFreq: "weekly",
      visibility: "public",
      kind: null,
      status: "Available",
      pricing: null,
      images: [],
      samples: [],
      requirements: ["apron"],
      fileTypes: ["Images"],
      availableDays: [1, 3],
      materials: [],
      resources: [],
      truncated: false,
    });
    const betaDto = all[2];
    if (!betaDto) throw new Error("missing beta DTO");
    expect(Object.keys(betaDto).sort()).toEqual(publicEventTypeKeys(false));
    expect(betaDto).toMatchObject({
      _id: beta,
      name: "Beta Printing",
      slug: "beta",
      category: "digital",
      tags: ["3d"],
      kind: null,
      status: "Available",
    });
    expect(JSON.stringify(all)).not.toMatch(
      /organizationId|moderationStatus|moderationCategory|moderationTaskId|createdBy|memberships|email|costPerUnitCents|currentStockMilli|storageId/i,
    );

    // Case-insensitive, trimmed category/tag/search filters.
    expect(
      (
        await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
          orgSlug: "discovery-lab",
          category: "  CRAFT ",
        })
      ).map((row) => row.slug),
    ).toEqual(["alpha", "alpha-a"]);
    expect(
      (
        await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
          orgSlug: "discovery-lab",
          tag: " BEGINNER ",
        })
      ).map((row) => row.slug),
    ).toEqual(["alpha"]);
    expect(
      (
        await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
          orgSlug: "discovery-lab",
          tag: "CLAY",
        })
      ).map((row) => row.slug),
    ).toEqual(["alpha", "alpha-a"]);
    expect(
      (
        await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
          orgSlug: "discovery-lab",
          search: "BASICS",
        })
      ).map((row) => row.slug),
    ).toEqual(["beta"]);
    expect(
      (
        await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
          orgSlug: "discovery-lab",
          search: "  clay  ",
        })
      ).map((row) => row.slug),
    ).toEqual(["alpha"]);
    expect(
      (
        await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
          orgSlug: "discovery-lab",
          search: "ALPHA",
        })
      ).map((row) => row.slug),
    ).toEqual(["alpha", "alpha-a"]);
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
        orgSlug: "discovery-lab",
        category: "digital",
        tag: "clay",
      }),
    ).toEqual([]);
    expect(
      (
        await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
          orgSlug: "discovery-lab",
          category: "  ",
          tag: "",
          search: " ",
        })
      ).map((row) => row.slug),
    ).toEqual(["alpha", "alpha-a", "beta"]);

    // Limits and filter length bounds.
    expect(
      (
        await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
          orgSlug: "discovery-lab",
          limit: 1,
        })
      ).map((row) => row.slug),
    ).toEqual(["alpha"]);
    expect(
      (
        await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
          orgSlug: "discovery-lab",
          limit: 2,
        })
      ).map((row) => row.slug),
    ).toEqual(["alpha", "alpha-a"]);
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
        orgSlug: "discovery-lab",
        limit: 100,
      }),
    ).toHaveLength(3);
    for (const limit of [0, 101, 1.5, -1]) {
      await expect(
        ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
          orgSlug: "discovery-lab",
          limit,
        }),
      ).rejects.toThrow(/limit/);
    }
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
        orgSlug: "discovery-lab",
        category: "c".repeat(100),
      }),
    ).toEqual([]);
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
        orgSlug: "discovery-lab",
        tag: "t".repeat(50),
      }),
    ).toEqual([]);
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
        orgSlug: "discovery-lab",
        search: "s".repeat(200),
      }),
    ).toEqual([]);
    await expect(
      ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
        orgSlug: "discovery-lab",
        category: "c".repeat(101),
      }),
    ).rejects.toThrow(/category/);
    await expect(
      ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
        orgSlug: "discovery-lab",
        tag: "t".repeat(51),
      }),
    ).rejects.toThrow(/tag/);
    await expect(
      ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
        orgSlug: "discovery-lab",
        search: "s".repeat(201),
      }),
    ).rejects.toThrow(/search/);

    // Detail lookup: trimmed slug, public/unlisted reachable, hidden states null.
    const alphaDetail = await ctx.t.query(
      api.publishing.discovery.getPublicEventType,
      { orgSlug: "discovery-lab", slug: "  alpha  " },
    );
    expect(alphaDetail).toMatchObject({
      _id: alpha,
      visibility: "public",
      name: "Alpha Pottery",
      recurrenceFreq: "weekly",
      kind: null,
      status: "Available",
      upcomingOccurrences: [],
      truncated: false,
    });
    expect(alphaDetail).not.toHaveProperty("organizationId");
    const unlistedDetail = await ctx.t.query(
      api.publishing.discovery.getPublicEventType,
      { orgSlug: "discovery-lab", slug: "unlisted" },
    );
    expect(unlistedDetail).toMatchObject({
      name: "Unlisted Sale",
      visibility: "unlisted",
    });
    for (const hiddenSlug of [
      "pending",
      "flagged",
      "failed",
      "private",
      "archived",
      "missing",
    ]) {
      expect(
        await ctx.t.query(api.publishing.discovery.getPublicEventType, {
          orgSlug: "discovery-lab",
          slug: hiddenSlug,
        }),
      ).toBeNull();
    }
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicEventType, {
        orgSlug: "discovery-lab",
        slug: "   ",
      }),
    ).toBeNull();
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicEventType, {
        orgSlug: "discovery-lab",
        slug: "other-event",
      }),
    ).toBeNull();
    const otherAlpha = await ctx.t.query(
      api.publishing.discovery.getPublicEventType,
      { orgSlug: "other-lab", slug: "alpha" },
    );
    expect(otherAlpha).toMatchObject({
      name: "Other Alpha",
      _id: expect.any(String),
    });
    expect(otherAlpha?._id).not.toBe(alpha);
    // Default org resolution in detail still favors oldest active org.
    expect(
      (
        await ctx.t.query(api.publishing.discovery.getPublicEventType, {
          slug: "alpha",
        })
      )?._id,
    ).toBe(alpha);
    expect(
      (
        await ctx.t.query(api.publishing.discovery.getPublicEventType, {
          slug: "alpha",
        })
      )?._id,
    ).not.toBe(alphaSecond);
    // Unauthenticated reads are repeatable (no app-level public rate limiter).
    const repeated = await Promise.all(
      Array.from({ length: 4 }, () =>
        ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
          orgSlug: "discovery-lab",
          limit: 2,
        }),
      ),
    );
    expect(repeated.map((rows) => rows.map((row) => row.slug))).toEqual(
      Array.from({ length: 4 }, () => ["alpha", "alpha-a"]),
    );
  });

  test("public DTO pricing, images, materials and resources hydrate strictly and fail closed", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, {
      name: "Hydration Lab",
      slug: "hydration-lab",
    });
    const otherOrg = await insertOrg(ctx.t, {
      name: "Other Hydration Lab",
      slug: "other-hydration-lab",
    });

    const cleanImage = await storeGatewayFile(ctx.t, {
      uploaderId: ctx.makerId,
      organizationId: org,
      originalName: "event.png",
    });
    const cleanSample = await storeGatewayFile(ctx.t, {
      uploaderId: ctx.makerId,
      organizationId: org,
      originalName: "sample.png",
    });
    const pendingFile = await storeGatewayFile(ctx.t, {
      uploaderId: ctx.makerId,
      organizationId: org,
      originalName: "pending.png",
      status: "pending",
      moderationStatus: "pending",
    });
    const flaggedFile = await storeGatewayFile(ctx.t, {
      uploaderId: ctx.makerId,
      organizationId: org,
      originalName: "flagged.png",
      status: "flagged",
      moderationStatus: "flagged",
    });
    const skippedFile = await storeGatewayFile(ctx.t, {
      uploaderId: ctx.makerId,
      organizationId: org,
      originalName: "skipped.png",
      status: "pending",
      moderationStatus: "skipped",
    });
    const orphanStorageId = await storeBlobOnly(ctx.t, "orphan");
    const materialImage = await storeGatewayFile(ctx.t, {
      uploaderId: ctx.makerId,
      organizationId: org,
      originalName: "material.png",
    });

    const book = await insertPriceBook(ctx.t, {
      organizationId: org,
      name: "Workshop Book",
    });
    await insertPriceItem(ctx.t, {
      priceBookId: book,
      itemId: "ticket",
      kind: "flat",
      amountCents: 12_000,
    });
    await sleep(3);
    await insertPriceItem(ctx.t, {
      priceBookId: book,
      itemId: "towel",
      kind: "flat",
      amountCents: 500,
    });
    await insertPriceItem(ctx.t, {
      priceBookId: book,
      itemId: "ticket",
      variantName: "Zeta",
      kind: "flat",
      amountCents: 9000,
    });
    await insertPriceItem(ctx.t, {
      priceBookId: book,
      itemId: "ticket",
      variantName: "Alpha",
      kind: "flat",
      amountCents: 8000,
    });
    await insertPriceItem(ctx.t, {
      priceBookId: book,
      itemId: "towel",
      variantName: "Large",
      kind: "flat",
      amountCents: 700,
    });

    const timeBook = await insertPriceBook(ctx.t, {
      organizationId: org,
      name: "Fabrication Book",
    });
    await insertPriceItem(ctx.t, {
      priceBookId: timeBook,
      itemId: "fab",
      kind: "time",
      setupFeeCents: 15_000,
      timeRateCents: 30_000,
      unitName: "hour",
    });
    await insertPriceItem(ctx.t, {
      priceBookId: timeBook,
      itemId: "fab",
      variantName: "UP",
      kind: "time",
      setupFeeCents: 10_000,
      timeRateCents: 20_000,
      unitName: "hour",
    });

    const archivedBook = await insertPriceBook(ctx.t, {
      organizationId: org,
      status: "archived",
    });
    await insertPriceItem(ctx.t, {
      priceBookId: archivedBook,
      itemId: "x",
      kind: "flat",
      amountCents: 100,
    });
    const otherOrgBook = await insertPriceBook(ctx.t, {
      organizationId: otherOrg,
    });
    await insertPriceItem(ctx.t, {
      priceBookId: otherOrgBook,
      itemId: "x",
      kind: "flat",
      amountCents: 100,
    });
    const badCurrencyBook = await insertPriceBook(ctx.t, {
      organizationId: org,
      currency: "php",
    });
    await insertPriceItem(ctx.t, {
      priceBookId: badCurrencyBook,
      itemId: "x",
      kind: "flat",
      amountCents: 100,
    });
    const emptyBook = await insertPriceBook(ctx.t, {
      organizationId: org,
      name: "Empty",
    });
    const variantOnlyBook = await insertPriceBook(ctx.t, {
      organizationId: org,
      name: "Variant Only",
    });
    await insertPriceItem(ctx.t, {
      priceBookId: variantOnlyBook,
      itemId: "x",
      variantName: "Only",
      kind: "flat",
      amountCents: 100,
    });
    const doubleBaseBook = await insertPriceBook(ctx.t, {
      organizationId: org,
      name: "Double Base",
    });
    await insertPriceItem(ctx.t, {
      priceBookId: doubleBaseBook,
      itemId: "x",
      kind: "flat",
      amountCents: 100,
    });
    await insertPriceItem(ctx.t, {
      priceBookId: doubleBaseBook,
      itemId: "x",
      kind: "flat",
      amountCents: 200,
    });
    const mixedKindBook = await insertPriceBook(ctx.t, {
      organizationId: org,
      name: "Mixed Kind",
    });
    await insertPriceItem(ctx.t, {
      priceBookId: mixedKindBook,
      itemId: "x",
      kind: "flat",
      amountCents: 100,
    });
    await insertPriceItem(ctx.t, {
      priceBookId: mixedKindBook,
      itemId: "x",
      variantName: "Bad",
      kind: "time",
      setupFeeCents: 50,
      timeRateCents: 10,
      unitName: "minute",
    });
    const missingBookId = await insertPriceBook(ctx.t, {
      organizationId: org,
      name: "Deleted",
    });
    await ctx.t.run((c) => c.db.delete("priceBooks", missingBookId));

    const cleanMaterial = await insertMaterial(ctx.t, {
      organizationId: org,
      name: "Clay Blue",
      category: "Filament",
      unit: "g",
      unitPriceCents: 250,
      costPerUnitCents: 100,
      color: "blue",
      imageFileId: materialImage.storageId,
      moderationStatus: "clean",
      currentStockMilli: 5000,
    });
    const cleanMinimalMaterial = await insertMaterial(ctx.t, {
      organizationId: org,
      name: "Clay A",
      category: "Raw",
      unit: "kg",
      moderationStatus: "clean",
    });
    const hiddenImageMaterial = await insertMaterial(ctx.t, {
      organizationId: org,
      name: "Clay Hidden Image",
      moderationStatus: "clean",
      imageFileId: flaggedFile.storageId,
    });
    const pendingMaterial = await insertMaterial(ctx.t, {
      organizationId: org,
      name: "Pending Material",
      moderationStatus: "pending",
    });
    const flaggedMaterial = await insertMaterial(ctx.t, {
      organizationId: org,
      name: "Flagged Material",
      moderationStatus: "flagged",
    });
    const failedMaterial = await insertMaterial(ctx.t, {
      organizationId: org,
      name: "Failed Material",
      moderationStatus: "failed",
    });
    const wrongOrgMaterial = await insertMaterial(ctx.t, {
      organizationId: otherOrg,
      name: "Foreign Material",
      moderationStatus: "clean",
    });
    const orphanMaterial = await insertMaterial(ctx.t, {
      organizationId: org,
      name: "Orphan Material",
      moderationStatus: "clean",
    });

    const cleanResource = await insertResource(ctx.t, {
      organizationId: org,
      name: "Studio A",
      status: "available",
      description: "Main studio",
      moderationStatus: "clean",
    });
    const maintenanceResource = await insertResource(ctx.t, {
      organizationId: org,
      name: "Printer B",
      category: "machine",
      type: "equipment",
      status: "maintenance",
      description: "Under repair",
      moderationStatus: "clean",
    });
    const pendingResource = await insertResource(ctx.t, {
      organizationId: org,
      name: "Pending Resource",
      moderationStatus: "pending",
    });
    const flaggedResource = await insertResource(ctx.t, {
      organizationId: org,
      name: "Flagged Resource",
      moderationStatus: "flagged",
    });
    const failedResource = await insertResource(ctx.t, {
      organizationId: org,
      name: "Failed Resource",
      moderationStatus: "failed",
    });
    const wrongOrgResource = await insertResource(ctx.t, {
      organizationId: otherOrg,
      name: "Foreign Resource",
      moderationStatus: "clean",
    });
    const orphanResource = await insertResource(ctx.t, {
      organizationId: org,
      name: "Orphan Resource",
      moderationStatus: "clean",
    });

    const detailedType = await insertEventType(ctx.t, {
      organizationId: org,
      name: "Detailed Workshop",
      slug: "detailed-workshop",
      description: "Full details",
      category: "Craft",
      tags: ["clay"],
      priceBookId: book,
      imagesStorageIds: [
        cleanImage.storageId,
        pendingFile.storageId,
        flaggedFile.storageId,
        skippedFile.storageId,
        orphanStorageId,
      ],
      sampleStorageIds: [cleanSample.storageId, flaggedFile.storageId],
      moderationStatus: "clean",
    });
    await ctx.t.run(async (c) => {
      const materialLinks = [
        cleanMaterial,
        cleanMinimalMaterial,
        hiddenImageMaterial,
        pendingMaterial,
        flaggedMaterial,
        failedMaterial,
        wrongOrgMaterial,
        orphanMaterial,
        cleanMaterial,
      ];
      for (const materialId of materialLinks) {
        await c.db.insert("eventTypeMaterials", {
          eventTypeId: detailedType,
          materialId,
        });
      }
      const resourceLinks = [
        cleanResource,
        maintenanceResource,
        pendingResource,
        flaggedResource,
        failedResource,
        wrongOrgResource,
        orphanResource,
        cleanResource,
      ];
      for (const resourceId of resourceLinks) {
        await c.db.insert("eventTypeResources", {
          eventTypeId: detailedType,
          resourceId,
        });
      }
      await c.db.delete("catalogMaterials", orphanMaterial);
      await c.db.delete("catalogResources", orphanResource);
    });

    await insertEventType(ctx.t, {
      organizationId: org,
      name: "Time Fabrication",
      slug: "time-fabrication",
      priceBookId: timeBook,
      moderationStatus: "clean",
    });
    const twinType = await insertEventType(ctx.t, {
      organizationId: org,
      name: "Twin Workshop",
      slug: "twin-workshop",
      priceBookId: book,
      moderationStatus: "clean",
    });

    const detail = await ctx.t.query(
      api.publishing.discovery.getPublicEventType,
      { orgSlug: "hydration-lab", slug: "detailed-workshop" },
    );
    if (!detail) throw new Error("missing detailed event type");
    expect(detail.kind).toBe("WORKSHOP");
    expect(detail.status).toBe("Available");
    expect(detail.pricing).toEqual({
      priceBookId: book,
      currency: "PHP",
      version: 1,
      primaryItemId: "ticket",
      kind: "WORKSHOP",
      amountCents: 12_000,
      variants: [
        { name: "Alpha", amountCents: 8000 },
        { name: "Zeta", amountCents: 9000 },
      ],
      items: [
        {
          itemId: "ticket",
          kind: "WORKSHOP",
          base: { amountCents: 12_000 },
          variants: [
            { name: "Alpha", amountCents: 8000 },
            { name: "Zeta", amountCents: 9000 },
          ],
        },
        {
          itemId: "towel",
          kind: "WORKSHOP",
          base: { amountCents: 500 },
          variants: [{ name: "Large", amountCents: 700 }],
        },
      ],
    });
    expect(detail.images).toHaveLength(1);
    expect(typeof detail.images[0]).toBe("string");
    expect(detail.images[0]).toMatch(/^https?:\/\//);
    expect(detail.samples).toHaveLength(1);
    expect(typeof detail.samples[0]).toBe("string");
    expect(detail.materials).toEqual([
      {
        _id: cleanMinimalMaterial,
        name: "Clay A",
        category: "Raw",
        unit: "kg",
        unitPriceCents: null,
        color: null,
        imageUrl: null,
      },
      {
        _id: cleanMaterial,
        name: "Clay Blue",
        category: "Filament",
        unit: "g",
        unitPriceCents: 250,
        color: "blue",
        imageUrl: expect.any(String),
      },
      {
        _id: hiddenImageMaterial,
        name: "Clay Hidden Image",
        category: "Material",
        unit: "g",
        unitPriceCents: null,
        color: null,
        imageUrl: null,
      },
    ]);
    expect(detail.resources).toEqual([
      {
        _id: maintenanceResource,
        name: "Printer B",
        category: "machine",
        type: "equipment",
        status: "maintenance",
        description: "Under repair",
      },
      {
        _id: cleanResource,
        name: "Studio A",
        category: "room",
        type: "space",
        status: "available",
        description: "Main studio",
      },
    ]);
    expect(detail.truncated).toBe(false);
    expect(JSON.stringify(detail)).not.toMatch(
      /costPerUnitCents|currentStockMilli|organizationId|moderationStatus|moderationCategory|moderationTaskId|imagesStorageIds|sampleStorageIds|storageId/,
    );
    expect(detail.materials[1]).not.toHaveProperty("costPerUnitCents");

    const list = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "hydration-lab" },
    );
    const twin = list.find((row) => row._id === twinType);
    expect(twin?.pricing).toEqual(detail.pricing);
    const listedDetail = list.find((row) => row._id === detailedType);
    expect(listedDetail).toEqual(
      expect.objectContaining({
        pricing: detail.pricing,
        images: detail.images,
        samples: detail.samples,
        materials: detail.materials,
        resources: detail.resources,
      }),
    );

    const timeDetail = await ctx.t.query(
      api.publishing.discovery.getPublicEventType,
      { orgSlug: "hydration-lab", slug: "time-fabrication" },
    );
    expect(timeDetail?.kind).toBe("FABRICATION");
    expect(timeDetail?.status).toBe("Available");
    expect(timeDetail?.pricing).toEqual({
      priceBookId: timeBook,
      currency: "PHP",
      version: 1,
      primaryItemId: "fab",
      kind: "FABRICATION",
      setupFeeCents: 15_000,
      timeRateCents: 30_000,
      unitName: "hour",
      variants: [
        {
          name: "UP",
          setupFeeCents: 10_000,
          timeRateCents: 20_000,
          unitName: "hour",
        },
      ],
      items: [
        {
          itemId: "fab",
          kind: "FABRICATION",
          base: {
            setupFeeCents: 15_000,
            timeRateCents: 30_000,
            unitName: "hour",
          },
          variants: [
            {
              name: "UP",
              setupFeeCents: 10_000,
              timeRateCents: 20_000,
              unitName: "hour",
            },
          ],
        },
      ],
    });

    const corruptCases: Array<{
      slug: string;
      priceBookId?: Id<"priceBooks">;
      availability?: "available" | "unavailable";
      expectStatus: "Available" | "Unavailable";
    }> = [
      {
        slug: "bad-archived",
        priceBookId: archivedBook,
        expectStatus: "Unavailable",
      },
      {
        slug: "bad-other-org",
        priceBookId: otherOrgBook,
        expectStatus: "Unavailable",
      },
      {
        slug: "bad-currency",
        priceBookId: badCurrencyBook,
        expectStatus: "Unavailable",
      },
      {
        slug: "bad-empty",
        priceBookId: emptyBook,
        expectStatus: "Unavailable",
      },
      {
        slug: "bad-variant-only",
        priceBookId: variantOnlyBook,
        expectStatus: "Unavailable",
      },
      {
        slug: "bad-double-base",
        priceBookId: doubleBaseBook,
        expectStatus: "Unavailable",
      },
      {
        slug: "bad-mixed-kind",
        priceBookId: mixedKindBook,
        expectStatus: "Unavailable",
      },
      {
        slug: "bad-missing-book",
        priceBookId: missingBookId,
        expectStatus: "Unavailable",
      },
      {
        slug: "no-book-unavailable",
        availability: "unavailable",
        expectStatus: "Unavailable",
      },
      { slug: "no-book-available", expectStatus: "Available" },
    ];
    for (const item of corruptCases) {
      await insertEventType(ctx.t, {
        organizationId: org,
        name: `Corrupt ${item.slug}`,
        slug: item.slug,
        ...(item.priceBookId !== undefined
          ? { priceBookId: item.priceBookId }
          : {}),
        ...(item.availability !== undefined
          ? { availability: item.availability }
          : {}),
        moderationStatus: "clean",
      });
    }
    for (const item of corruptCases) {
      const row = await ctx.t.query(
        api.publishing.discovery.getPublicEventType,
        { orgSlug: "hydration-lab", slug: item.slug },
      );
      expect(row?.pricing, item.slug).toBeNull();
      expect(row?.kind, item.slug).toBeNull();
      expect(row?.status, item.slug).toBe(item.expectStatus);
    }
  });

  test("type/hydration scan caps surface truncated honestly; moderation lookahead and private types", async () => {
    const ctx = await setupUsers();
    const capOrg = await insertOrg(ctx.t, {
      name: "Type Cap Lab",
      slug: "type-cap-lab",
    });
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 501; index += 1) {
        await c.db.insert("eventTypes", {
          organizationId: capOrg,
          name: `Cap Type ${String(index).padStart(3, "0")}`,
          slug: `cap-type-${index}`,
          description: "cap",
          timeZone: "Asia/Manila",
          durationMinutes: 60,
          capacity: 5,
          visibility: "public",
          status: "active",
          moderationStatus: "clean",
        });
      }
    });
    const capOrgDto = await ctx.t.query(
      api.publishing.discovery.getPublicOrganization,
      { orgSlug: "type-cap-lab" },
    );
    // Filter-then-count over the bounded look-ahead set (500-row page + 1
    // look-ahead row), so the count is the visible total within that scan
    // window; `truncated` signals more rows may exist beyond it.
    expect(capOrgDto).toMatchObject({
      publicEventTypeCount: 501,
      truncated: true,
    });
    const cappedList = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "type-cap-lab", limit: 5 },
    );
    expect(cappedList).toHaveLength(5);
    expect(cappedList.every((row) => row.truncated)).toBe(true);
    const capIcal = await ctx.t.query(
      api.publishing.discovery.getPublicEventIcal,
      { orgSlug: "type-cap-lab" },
    );
    expect(capIcal.filename).toBe("type-cap-lab.ics");
    expect(capIcal.truncated).toBe(true);
    expect(capIcal.ics.match(/BEGIN:VEVENT/g)).toBeNull();

    // Hydration caps: price items, materials joins and resources joins.
    const hydrateOrg = await insertOrg(ctx.t, {
      name: "Hydration Cap Lab",
      slug: "hydration-cap-lab",
    });
    const capBook = await insertPriceBook(ctx.t, {
      organizationId: hydrateOrg,
      name: "Cap Book",
    });
    await ctx.t.run(async (c) => {
      await c.db.insert("priceItems", {
        priceBookId: capBook,
        itemId: "base",
        kind: "flat",
        amountCents: 1000,
      });
      for (let index = 0; index < 500; index += 1) {
        await c.db.insert("priceItems", {
          priceBookId: capBook,
          itemId: "base",
          variantName: `V${String(index).padStart(3, "0")}`,
          kind: "flat",
          amountCents: 1000 + index,
        });
      }
    });
    const capMaterial = await insertMaterial(ctx.t, {
      organizationId: hydrateOrg,
      name: "Cap Material",
      moderationStatus: "clean",
    });
    const capResource = await insertResource(ctx.t, {
      organizationId: hydrateOrg,
      name: "Cap Resource",
      moderationStatus: "clean",
    });
    const hydratedType = await insertEventType(ctx.t, {
      organizationId: hydrateOrg,
      name: "Hydration Cap Event",
      slug: "hydration-cap-event",
      priceBookId: capBook,
      moderationStatus: "clean",
    });
    const normalType = await insertEventType(ctx.t, {
      organizationId: hydrateOrg,
      name: "Normal Hydration Event",
      slug: "normal-hydration-event",
      moderationStatus: "clean",
    });
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 501; index += 1) {
        await c.db.insert("eventTypeMaterials", {
          eventTypeId: hydratedType,
          materialId: capMaterial,
        });
        await c.db.insert("eventTypeResources", {
          eventTypeId: hydratedType,
          resourceId: capResource,
        });
      }
    });
    const hydrateDetail = await ctx.t.query(
      api.publishing.discovery.getPublicEventType,
      { orgSlug: "hydration-cap-lab", slug: "hydration-cap-event" },
    );
    expect(hydrateDetail?.truncated).toBe(true);
    expect(hydrateDetail?.pricing).not.toBeNull();
    expect(hydrateDetail?.pricing?.variants).toHaveLength(499);
    expect(hydrateDetail?.materials).toHaveLength(1);
    expect(hydrateDetail?.resources).toHaveLength(1);
    const hydrateOrgDto = await ctx.t.query(
      api.publishing.discovery.getPublicOrganization,
      { orgSlug: "hydration-cap-lab" },
    );
    expect(hydrateOrgDto).toMatchObject({
      publicEventTypeCount: 2,
      truncated: false,
    });
    const normalDetail = await ctx.t.query(
      api.publishing.discovery.getPublicEventType,
      { orgSlug: "hydration-cap-lab", slug: "normal-hydration-event" },
    );
    expect(normalDetail?.truncated).toBe(false);
    expect(normalDetail?._id).toBe(normalType);
    const hydratedList = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "hydration-cap-lab" },
    );
    expect(
      hydratedList.find((row) => row._id === hydratedType)?.truncated,
    ).toBe(true);
    expect(hydratedList.find((row) => row._id === normalType)?.truncated).toBe(
      true,
    );

    // Moderation-hidden public types are post-filtered with a look-ahead row.
    const lookaheadOrg = await insertOrg(ctx.t, {
      name: "Lookahead Lab",
      slug: "lookahead-lab",
    });
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 500; index += 1) {
        await c.db.insert("eventTypes", {
          organizationId: lookaheadOrg,
          name: `Pending Public ${String(index).padStart(3, "0")}`,
          slug: `pending-public-${index}`,
          description: "pending",
          timeZone: "Asia/Manila",
          durationMinutes: 60,
          capacity: 5,
          visibility: "public",
          status: "active",
          moderationStatus: "pending",
        });
      }
    });
    await sleep(5);
    await insertEventType(ctx.t, {
      organizationId: lookaheadOrg,
      name: "Visible Last",
      slug: "visible-last",
      moderationStatus: "clean",
    });
    const lookaheadList = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "lookahead-lab" },
    );
    expect(lookaheadList.map((row) => row.slug)).toEqual(["visible-last"]);
    expect(lookaheadList[0]?.truncated).toBe(true);
    const lookaheadIcal = await ctx.t.query(
      api.publishing.discovery.getPublicEventIcal,
      { orgSlug: "lookahead-lab" },
    );
    expect(lookaheadIcal.truncated).toBe(true);
    const lookaheadOrgDto = await ctx.t.query(
      api.publishing.discovery.getPublicOrganization,
      { orgSlug: "lookahead-lab" },
    );
    expect(lookaheadOrgDto?.truncated).toBe(true);

    // Private event types never consume the public type scan budget.
    const privateOrg = await insertOrg(ctx.t, {
      name: "Private Flood Lab",
      slug: "private-flood-lab",
    });
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 505; index += 1) {
        await c.db.insert("eventTypes", {
          organizationId: privateOrg,
          name: `Private ${index}`,
          slug: `private-${index}`,
          description: "hidden",
          timeZone: "Asia/Manila",
          durationMinutes: 60,
          capacity: 5,
          visibility: "private",
          status: "active",
          moderationStatus: "clean",
        });
      }
    });
    await insertEventType(ctx.t, {
      organizationId: privateOrg,
      name: "Visible One",
      slug: "visible-one",
      moderationStatus: "clean",
    });
    await insertEventType(ctx.t, {
      organizationId: privateOrg,
      name: "Visible Two",
      slug: "visible-two",
      moderationStatus: "clean",
    });
    const privateList = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "private-flood-lab" },
    );
    expect(privateList.map((row) => row.slug)).toEqual([
      "visible-one",
      "visible-two",
    ]);
    expect(privateList.every((row) => row.truncated === false)).toBe(true);
    const privateOrgDto = await ctx.t.query(
      api.publishing.discovery.getPublicOrganization,
      { orgSlug: "private-flood-lab" },
    );
    expect(privateOrgDto).toMatchObject({
      publicEventTypeCount: 2,
      truncated: false,
    });
  }, 30_000);

  test("occurrence listing visibility, filters, past/cancelled separation, balancing and cross-org isolation", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, {
      name: "Occurrence Lab",
      slug: "occurrence-lab",
    });
    const otherOrg = await insertOrg(ctx.t, {
      name: "Occurrence Other",
      slug: "occurrence-other",
    });
    const publicType = await insertEventType(ctx.t, {
      organizationId: org,
      name: "Public Type",
      slug: "p",
      moderationStatus: "clean",
    });
    const unlistedType = await insertEventType(ctx.t, {
      organizationId: org,
      name: "Unlisted Type",
      slug: "u",
      visibility: "unlisted",
      moderationStatus: "clean",
    });
    const privateType = await insertEventType(ctx.t, {
      organizationId: org,
      name: "Private Type",
      slug: "x",
      visibility: "private",
      moderationStatus: "clean",
    });
    const pendingType = await insertEventType(ctx.t, {
      organizationId: org,
      name: "Pending Type",
      slug: "pending-occ",
      moderationStatus: "pending",
    });
    const flaggedType = await insertEventType(ctx.t, {
      organizationId: org,
      name: "Flagged Type",
      slug: "flagged-occ",
      moderationStatus: "flagged",
    });
    const failedType = await insertEventType(ctx.t, {
      organizationId: org,
      name: "Failed Type",
      slug: "failed-occ",
      moderationStatus: "failed",
    });
    const archivedType = await insertEventType(ctx.t, {
      organizationId: org,
      name: "Archived Type",
      slug: "archived-occ",
      status: "archived",
      moderationStatus: "clean",
    });
    const otherType = await insertEventType(ctx.t, {
      organizationId: otherOrg,
      name: "Other Org Type",
      slug: "other-occ",
      moderationStatus: "clean",
    });

    const publicSeries = await insertSeries(ctx.t, {
      organizationId: org,
      eventTypeId: publicType,
    });
    const unlistedSeries = await insertSeries(ctx.t, {
      organizationId: org,
      eventTypeId: unlistedType,
    });
    const privateSeries = await insertSeries(ctx.t, {
      organizationId: org,
      eventTypeId: privateType,
    });
    const pendingSeries = await insertSeries(ctx.t, {
      organizationId: org,
      eventTypeId: pendingType,
    });
    const flaggedSeries = await insertSeries(ctx.t, {
      organizationId: org,
      eventTypeId: flaggedType,
    });
    const failedSeries = await insertSeries(ctx.t, {
      organizationId: org,
      eventTypeId: failedType,
    });
    const archivedSeries = await insertSeries(ctx.t, {
      organizationId: org,
      eventTypeId: archivedType,
    });
    const otherSeries = await insertSeries(ctx.t, {
      organizationId: otherOrg,
      eventTypeId: otherType,
    });

    const now = Date.now();
    const f1 = await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: publicType,
      eventSeriesId: publicSeries,
      startsAt: now + DAY,
      capacity: 5,
      registeredCount: 7,
    });
    const f2 = await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: publicType,
      eventSeriesId: publicSeries,
      startsAt: now + 2 * DAY,
      capacity: 4,
      registeredCount: 1,
    });
    const cancelledFuture = await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: publicType,
      eventSeriesId: publicSeries,
      startsAt: now + 3 * DAY,
      status: "cancelled",
    });
    const pastScheduled: Id<"occurrences">[] = [];
    for (let index = 0; index < 5; index += 1) {
      pastScheduled.push(
        await insertOccurrence(ctx.t, {
          organizationId: org,
          eventTypeId: publicType,
          eventSeriesId: publicSeries,
          startsAt: now - (index + 1) * DAY,
        }),
      );
    }
    const pastCompleted = await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: publicType,
      eventSeriesId: publicSeries,
      startsAt: now - 6 * DAY,
      status: "completed",
    });
    const pastCancelled = await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: publicType,
      eventSeriesId: publicSeries,
      startsAt: now - 7 * DAY,
      status: "cancelled",
    });
    const unlistedOccurrence = await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: unlistedType,
      eventSeriesId: unlistedSeries,
      startsAt: now + 1.5 * DAY,
    });
    const hiddenOccurrences: Id<"occurrences">[] = [];
    for (const [typeId, seriesId] of [
      [privateType, privateSeries],
      [pendingType, pendingSeries],
      [flaggedType, flaggedSeries],
      [failedType, failedSeries],
      [archivedType, archivedSeries],
    ] as const) {
      hiddenOccurrences.push(
        await insertOccurrence(ctx.t, {
          organizationId: org,
          eventTypeId: typeId,
          eventSeriesId: seriesId,
          startsAt: now + 2 * HOUR,
        }),
      );
    }
    const otherOccurrence = await insertOccurrence(ctx.t, {
      organizationId: otherOrg,
      eventTypeId: otherType,
      eventSeriesId: otherSeries,
      startsAt: now + 3 * HOUR,
    });
    // Malformed pending row referencing this org's public type from another org.
    const crossOrgMalformed = await insertOccurrence(ctx.t, {
      organizationId: otherOrg,
      eventTypeId: publicType,
      eventSeriesId: publicSeries,
      startsAt: now + 4 * HOUR,
    });

    const listed = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      { orgSlug: "occurrence-lab" },
    );
    expect(listed.map((row) => row._id)).toEqual([f1, f2]);
    expect(Object.keys(listed[0] ?? {}).sort()).toEqual(
      [
        "_id",
        "eventTypeId",
        "startsAt",
        "endsAt",
        "capacity",
        "registeredCount",
        "remainingCapacity",
        "status",
        "truncated",
      ].sort(),
    );
    expect(listed[0]).toMatchObject({
      _id: f1,
      eventTypeId: publicType,
      startsAt: now + DAY,
      endsAt: now + DAY + HOUR,
      capacity: 5,
      registeredCount: 7,
      remainingCapacity: 0,
      status: "scheduled",
      truncated: false,
    });
    expect(listed[1]).toMatchObject({
      _id: f2,
      remainingCapacity: 3,
      truncated: false,
    });

    const unlistedDirect = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      { orgSlug: "occurrence-lab", eventTypeSlug: " u " },
    );
    expect(unlistedDirect.map((row) => row._id)).toEqual([unlistedOccurrence]);
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicOccurrences, {
        orgSlug: "occurrence-lab",
        eventTypeSlug: "x",
      }),
    ).toEqual([]);
    for (const hiddenType of [
      pendingType,
      flaggedType,
      failedType,
      archivedType,
      otherType,
    ]) {
      expect(
        await ctx.t.query(api.publishing.discovery.listPublicOccurrences, {
          orgSlug: "occurrence-lab",
          eventTypeId: hiddenType,
        }),
      ).toEqual([]);
    }
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicOccurrences, {
        orgSlug: "occurrence-lab",
        eventTypeSlug: "missing",
      }),
    ).toEqual([]);
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicOccurrences, {
        orgSlug: "occurrence-lab",
        eventTypeSlug: "   ",
      }),
    ).toEqual([]);
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicOccurrences, {
        orgSlug: "occurrence-lab",
        eventTypeId: publicType,
        eventTypeSlug: "p",
      }),
    ).toEqual(listed);
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicOccurrences, {
        orgSlug: "occurrence-lab",
        eventTypeId: publicType,
        eventTypeSlug: "wrong",
      }),
    ).toEqual([]);
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicOccurrences, {
        orgSlug: "occurrence-lab",
        eventTypeId: publicType,
      }),
    ).toEqual(listed);

    const withCancelled = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      {
        orgSlug: "occurrence-lab",
        eventTypeId: publicType,
        includeCancelled: true,
      },
    );
    expect(withCancelled.map((row) => row._id)).toEqual([
      f1,
      f2,
      cancelledFuture,
    ]);
    expect(withCancelled[2]?.status).toBe("cancelled");
    expect(withCancelled.every((row) => row.truncated === false)).toBe(true);

    const withPast = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      { orgSlug: "occurrence-lab", includePast: true },
    );
    const withPastIds = withPast.map((row) => row._id);
    expect(withPastIds).toHaveLength(8);
    expect(withPastIds).toContain(pastCompleted);
    for (const id of pastScheduled) expect(withPastIds).toContain(id);
    expect(withPastIds).toContain(f1);
    expect(withPastIds).toContain(f2);
    expect(withPastIds).not.toContain(pastCancelled);
    expect(withPastIds).not.toContain(cancelledFuture);
    expect(withPastIds).not.toContain(unlistedOccurrence);
    for (const id of hiddenOccurrences) expect(withPastIds).not.toContain(id);
    expect(withPastIds).not.toContain(otherOccurrence);
    expect(withPastIds).not.toContain(crossOrgMalformed);
    expect(withPast.find((row) => row._id === pastCompleted)?.status).toBe(
      "completed",
    );
    for (let index = 1; index < withPast.length; index += 1) {
      const previous = withPast[index - 1];
      const current = withPast[index];
      if (!previous || !current) throw new Error("missing row");
      expect(previous.startsAt).toBeLessThanOrEqual(current.startsAt);
    }

    const withPastCancelled = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      {
        orgSlug: "occurrence-lab",
        eventTypeId: publicType,
        includePast: true,
        includeCancelled: true,
      },
    );
    const pastCancelledRow = withPastCancelled.find(
      (row) => row._id === pastCancelled,
    );
    expect(pastCancelledRow).toMatchObject({ status: "cancelled" });
    expect(
      withPastCancelled.find((row) => row._id === cancelledFuture)?.status,
    ).toBe("cancelled");

    const balanced = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      {
        orgSlug: "occurrence-lab",
        eventTypeId: publicType,
        includePast: true,
        limit: 2,
      },
    );
    expect(balanced).toHaveLength(2);
    expect(balanced.some((row) => row.startsAt < now)).toBe(true);
    expect(balanced.some((row) => row.startsAt >= now)).toBe(true);
    expect(balanced[0]?.startsAt).toBeLessThan(balanced[1]?.startsAt ?? 0);
    const limitedPastOnly = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      {
        orgSlug: "occurrence-lab",
        eventTypeId: publicType,
        includePast: true,
        limit: 1,
      },
    );
    expect(limitedPastOnly).toHaveLength(1);
    expect(limitedPastOnly[0]?.startsAt).toBeLessThan(now);

    const limited = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      { orgSlug: "occurrence-lab", limit: 1 },
    );
    expect(limited.map((row) => row._id)).toEqual([f1]);
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicOccurrences, {
        orgSlug: "occurrence-lab",
        limit: 200,
      }),
    ).toHaveLength(2);
    for (const limit of [0, 201, 1.5, -1]) {
      await expect(
        ctx.t.query(api.publishing.discovery.listPublicOccurrences, {
          orgSlug: "occurrence-lab",
          limit,
        }),
      ).rejects.toThrow(/limit/);
    }
  });

  test("occurrence scan caps, upcoming cap and cancelled rows excluded from scan budget", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, {
      name: "Occurrence Cap Lab",
      slug: "occurrence-cap-lab",
    });
    const type = await insertEventType(ctx.t, {
      organizationId: org,
      name: "Cap Occurrence Type",
      slug: "cap-occ",
      moderationStatus: "clean",
    });
    const series = await insertSeries(ctx.t, {
      organizationId: org,
      eventTypeId: type,
    });
    const base = Date.now() + DAY;
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 1000; index += 1) {
        const startsAt = base + index * 1000;
        await c.db.insert("occurrences", {
          organizationId: org,
          eventSeriesId: series,
          eventTypeId: type,
          startsAt,
          endsAt: startsAt + HOUR,
          capacity: 5,
          registeredCount: 0,
          status: "scheduled",
          resourceIds: [],
          materialIds: [],
        });
      }
    });
    const exactOrgList = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      { orgSlug: "occurrence-cap-lab", limit: 200 },
    );
    expect(exactOrgList).toHaveLength(200);
    // Visible rows beyond the requested limit are reported as truncated even
    // when the underlying 1000-row scan itself did not overflow.
    expect(exactOrgList.every((row) => row.truncated === true)).toBe(true);
    const exactTypeList = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      {
        orgSlug: "occurrence-cap-lab",
        eventTypeId: type,
        limit: 5,
      },
    );
    expect(exactTypeList).toHaveLength(5);
    expect(exactTypeList.every((row) => row.truncated === true)).toBe(true);

    await ctx.t.run(async (c) => {
      const startsAt = base + 1000 * 1000;
      await c.db.insert("occurrences", {
        organizationId: org,
        eventSeriesId: series,
        eventTypeId: type,
        startsAt,
        endsAt: startsAt + HOUR,
        capacity: 5,
        registeredCount: 0,
        status: "scheduled",
        resourceIds: [],
        materialIds: [],
      });
    });
    const overOrgList = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      { orgSlug: "occurrence-cap-lab", limit: 200 },
    );
    expect(overOrgList).toHaveLength(200);
    expect(overOrgList.every((row) => row.truncated === true)).toBe(true);
    const overTypeList = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      {
        orgSlug: "occurrence-cap-lab",
        eventTypeId: type,
        limit: 5,
      },
    );
    expect(overTypeList).toHaveLength(5);
    expect(overTypeList.every((row) => row.truncated === true)).toBe(true);

    // Upcoming occurrence cap in getPublicEventType is 50 (exact then +1).
    const fiftyType = await insertEventType(ctx.t, {
      organizationId: org,
      name: "Fifty Upcoming",
      slug: "fifty",
      moderationStatus: "clean",
    });
    const fiftySeries = await insertSeries(ctx.t, {
      organizationId: org,
      eventTypeId: fiftyType,
    });
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 50; index += 1) {
        const startsAt = base + index * HOUR;
        await c.db.insert("occurrences", {
          organizationId: org,
          eventSeriesId: fiftySeries,
          eventTypeId: fiftyType,
          startsAt,
          endsAt: startsAt + HOUR,
          capacity: 5,
          registeredCount: 0,
          status: "scheduled",
          resourceIds: [],
          materialIds: [],
        });
      }
    });
    const detailFifty = await ctx.t.query(
      api.publishing.discovery.getPublicEventType,
      { orgSlug: "occurrence-cap-lab", slug: "fifty" },
    );
    expect(detailFifty?.upcomingOccurrences).toHaveLength(50);
    expect(
      detailFifty?.upcomingOccurrences.every((row) => row.truncated === false),
    ).toBe(true);
    expect(detailFifty?.truncated).toBe(false);
    await ctx.t.run(async (c) => {
      const startsAt = base + 100 * HOUR;
      await c.db.insert("occurrences", {
        organizationId: org,
        eventSeriesId: fiftySeries,
        eventTypeId: fiftyType,
        startsAt,
        endsAt: startsAt + HOUR,
        capacity: 5,
        registeredCount: 0,
        status: "scheduled",
        resourceIds: [],
        materialIds: [],
      });
    });
    const detailFiftyOne = await ctx.t.query(
      api.publishing.discovery.getPublicEventType,
      { orgSlug: "occurrence-cap-lab", slug: "fifty" },
    );
    expect(detailFiftyOne?.upcomingOccurrences).toHaveLength(50);
    expect(
      detailFiftyOne?.upcomingOccurrences.every(
        (row) => row.truncated === true,
      ),
    ).toBe(true);
    expect(detailFiftyOne?.truncated).toBe(true);

    // Cancelled occurrences never consume the future scheduled scan budget.
    const cancelOrg = await insertOrg(ctx.t, {
      name: "Cancelled Budget Lab",
      slug: "cancelled-budget-lab",
    });
    const cancelType = await insertEventType(ctx.t, {
      organizationId: cancelOrg,
      name: "Cancel Budget Type",
      slug: "cancel-budget",
      moderationStatus: "clean",
    });
    const cancelSeries = await insertSeries(ctx.t, {
      organizationId: cancelOrg,
      eventTypeId: cancelType,
    });
    const cancelBase = Date.now() + DAY;
    const oneScheduled = await insertOccurrence(ctx.t, {
      organizationId: cancelOrg,
      eventTypeId: cancelType,
      eventSeriesId: cancelSeries,
      startsAt: cancelBase + 10 * DAY,
    });
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 1005; index += 1) {
        const startsAt = cancelBase + index * 1000;
        await c.db.insert("occurrences", {
          organizationId: cancelOrg,
          eventSeriesId: cancelSeries,
          eventTypeId: cancelType,
          startsAt,
          endsAt: startsAt + HOUR,
          capacity: 5,
          registeredCount: 0,
          status: "cancelled",
          resourceIds: [],
          materialIds: [],
        });
      }
    });
    const cancelList = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      { orgSlug: "cancelled-budget-lab", eventTypeId: cancelType },
    );
    expect(cancelList.map((row) => row._id)).toEqual([oneScheduled]);
    expect(cancelList[0]?.truncated).toBe(false);
    const cancelDetail = await ctx.t.query(
      api.publishing.discovery.getPublicEventType,
      { orgSlug: "cancelled-budget-lab", slug: "cancel-budget" },
    );
    expect(cancelDetail?.upcomingOccurrences.map((row) => row._id)).toEqual([
      oneScheduled,
    ]);
    expect(cancelDetail?.upcomingOccurrences[0]?.truncated).toBe(false);
    const withCancelled = await ctx.t.query(
      api.publishing.discovery.listPublicOccurrences,
      {
        orgSlug: "cancelled-budget-lab",
        eventTypeId: cancelType,
        includeCancelled: true,
        limit: 200,
      },
    );
    expect(withCancelled).toHaveLength(200);
    expect(withCancelled.every((row) => row.truncated === true)).toBe(true);
  }, 30_000);

  test("iCal feed: 90-day horizon edges, visibility, escaping/folding, single vs org-wide and errors", async () => {
    const ctx = await setupUsers();
    const orgName = "Ical; Lab, One\\Two\nNext";
    const org = await insertOrg(ctx.t, {
      name: orgName,
      slug: "ical-lab",
    });
    await insertOrg(ctx.t, {
      name: "Archived Ical",
      slug: "archived-ical",
      status: "archived",
    });
    const otherOrg = await insertOrg(ctx.t, {
      name: "Other Ical",
      slug: "other-ical",
    });

    const publicOne = await insertEventType(ctx.t, {
      organizationId: org,
      name: "Public; One, Event\nLine",
      slug: "public-one",
      description: `Desc; with, \\special\r\nline ${"😀é ".repeat(20)}`,
      moderationStatus: "clean",
    });
    const publicTwo = await insertEventType(ctx.t, {
      organizationId: org,
      name: "Public Two",
      slug: "public-two",
      description: "",
      moderationStatus: "clean",
    });
    const unlisted = await insertEventType(ctx.t, {
      organizationId: org,
      name: "Unlisted One",
      slug: "unlisted-one",
      description: "U desc",
      visibility: "unlisted",
      moderationStatus: "clean",
    });
    const privateType = await insertEventType(ctx.t, {
      organizationId: org,
      name: "Private One",
      slug: "private-one",
      description: "P desc",
      visibility: "private",
      moderationStatus: "clean",
    });
    const pendingType = await insertEventType(ctx.t, {
      organizationId: org,
      name: "Pending One",
      slug: "pending-one",
      moderationStatus: "pending",
    });
    const flaggedType = await insertEventType(ctx.t, {
      organizationId: org,
      name: "Flagged One",
      slug: "flagged-one",
      moderationStatus: "flagged",
    });
    const failedType = await insertEventType(ctx.t, {
      organizationId: org,
      name: "Failed One",
      slug: "failed-one",
      moderationStatus: "failed",
    });
    const archivedType = await insertEventType(ctx.t, {
      organizationId: org,
      name: "Archived One",
      slug: "archived-one",
      status: "archived",
      moderationStatus: "clean",
    });
    const otherType = await insertEventType(ctx.t, {
      organizationId: otherOrg,
      name: "Other Org One",
      slug: "other-one",
      moderationStatus: "clean",
    });

    const fixedNow = Date.now() + 5_000;
    const horizonEnd = fixedNow + 90 * DAY;
    const series = await insertSeries(ctx.t, {
      organizationId: org,
      eventTypeId: publicOne,
    });
    const publicTwoSeries = await insertSeries(ctx.t, {
      organizationId: org,
      eventTypeId: publicTwo,
    });
    const unlistedSeries = await insertSeries(ctx.t, {
      organizationId: org,
      eventTypeId: unlisted,
    });
    const privateSeries = await insertSeries(ctx.t, {
      organizationId: org,
      eventTypeId: privateType,
    });
    const pendingSeries = await insertSeries(ctx.t, {
      organizationId: org,
      eventTypeId: pendingType,
    });
    const flaggedSeries = await insertSeries(ctx.t, {
      organizationId: org,
      eventTypeId: flaggedType,
    });
    const failedSeries = await insertSeries(ctx.t, {
      organizationId: org,
      eventTypeId: failedType,
    });
    const archivedSeries = await insertSeries(ctx.t, {
      organizationId: org,
      eventTypeId: archivedType,
    });
    const otherSeries = await insertSeries(ctx.t, {
      organizationId: otherOrg,
      eventTypeId: otherType,
    });

    const atNow = await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: publicOne,
      eventSeriesId: series,
      startsAt: fixedNow,
    });
    const plusOneHour = await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: publicOne,
      eventSeriesId: series,
      startsAt: fixedNow + HOUR,
    });
    const atHorizon = await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: publicOne,
      eventSeriesId: series,
      startsAt: horizonEnd,
    });
    await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: publicOne,
      eventSeriesId: series,
      startsAt: fixedNow - 1,
    });
    await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: publicOne,
      eventSeriesId: series,
      startsAt: horizonEnd + 1,
    });
    await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: publicOne,
      eventSeriesId: series,
      startsAt: fixedNow + 2 * HOUR,
      status: "cancelled",
    });
    await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: publicOne,
      eventSeriesId: series,
      startsAt: fixedNow + 3 * HOUR,
      status: "completed",
    });
    const crossOrgMalformed = await insertOccurrence(ctx.t, {
      organizationId: otherOrg,
      eventTypeId: publicOne,
      eventSeriesId: series,
      startsAt: fixedNow + 4 * HOUR,
    });
    const publicTwoOccurrence = await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: publicTwo,
      eventSeriesId: publicTwoSeries,
      startsAt: fixedNow + 5 * HOUR,
    });
    const unlistedOccurrence = await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: unlisted,
      eventSeriesId: unlistedSeries,
      startsAt: fixedNow + 6 * HOUR,
    });
    await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: privateType,
      eventSeriesId: privateSeries,
      startsAt: fixedNow + 7 * HOUR,
    });
    await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: pendingType,
      eventSeriesId: pendingSeries,
      startsAt: fixedNow + 8 * HOUR,
    });
    await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: flaggedType,
      eventSeriesId: flaggedSeries,
      startsAt: fixedNow + 9 * HOUR,
    });
    await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: failedType,
      eventSeriesId: failedSeries,
      startsAt: fixedNow + 10 * HOUR,
    });
    await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: archivedType,
      eventSeriesId: archivedSeries,
      startsAt: fixedNow + 11 * HOUR,
    });
    await insertOccurrence(ctx.t, {
      organizationId: otherOrg,
      eventTypeId: otherType,
      eventSeriesId: otherSeries,
      startsAt: fixedNow + 12 * HOUR,
    });

    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(fixedNow);
    try {
      const feed = await ctx.t.query(
        api.publishing.discovery.getPublicEventIcal,
        { orgSlug: "ical-lab" },
      );
      expect(feed.filename).toBe("ical-lab.ics");
      expect(feed.truncated).toBe(false);
      expect(feed.ics.endsWith("\r\n")).toBe(true);
      const physicalLines = feed.ics.slice(0, -2).split("\r\n");
      for (const line of physicalLines) {
        expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
      }
      const parsed = parseIcs(feed.ics);
      expect(unescapeIcalText(parsed.headers["X-WR-CALNAME"] ?? "")).toBe(
        orgName.replace(/\r\n|\r/g, "\n"),
      );
      expect(parsed.events.map((event) => event.UID)).toEqual([
        `ical-lab.public-one.${atNow}`,
        `ical-lab.public-one.${plusOneHour}`,
        `ical-lab.public-two.${publicTwoOccurrence}`,
        `ical-lab.public-one.${atHorizon}`,
      ]);
      const expectedLoc = orgName.replace(/\r\n|\r|\n/g, "\n");
      const normalizedDescription = `Desc; with, \\special\nline ${"😀é ".repeat(20)}`;
      for (const event of parsed.events) {
        expect(event.DTSTAMP).toBe(formatIcalUtc(fixedNow));
        expect(unescapeIcalText(event.LOCATION ?? "")).toBe(expectedLoc);
      }
      const firstEvent = parsed.events[0];
      if (!firstEvent) throw new Error("missing first event");
      expect(firstEvent.DTSTART).toBe(formatIcalUtc(fixedNow));
      expect(firstEvent.DTEND).toBe(formatIcalUtc(fixedNow + HOUR));
      expect(unescapeIcalText(firstEvent.SUMMARY ?? "")).toBe(
        "Public; One, Event\nLine",
      );
      expect(unescapeIcalText(firstEvent.DESCRIPTION ?? "")).toBe(
        normalizedDescription,
      );
      const secondEvent = parsed.events[1];
      if (!secondEvent) throw new Error("missing second event");
      expect(secondEvent.DTSTART).toBe(formatIcalUtc(fixedNow + HOUR));
      const eventTwo = parsed.events[2];
      if (!eventTwo) throw new Error("missing event two");
      expect(unescapeIcalText(eventTwo.SUMMARY ?? "")).toBe("Public Two");
      expect(eventTwo).not.toHaveProperty("DESCRIPTION");
      const horizonEvent = parsed.events[3];
      if (!horizonEvent) throw new Error("missing horizon event");
      expect(horizonEvent.DTSTART).toBe(formatIcalUtc(horizonEnd));
      expect(horizonEvent.DTEND).toBe(formatIcalUtc(horizonEnd + HOUR));
      expect(feed.ics).not.toContain("Unlisted One");
      expect(feed.ics).not.toContain("Private One");
      expect(feed.ics).not.toContain("Pending One");
      expect(feed.ics).not.toContain("Flagged One");
      expect(feed.ics).not.toContain("Failed One");
      expect(feed.ics).not.toContain("Archived One");
      expect(feed.ics).not.toContain("Other Org One");
      expect(feed.ics).not.toContain(crossOrgMalformed);
      expect(feed.ics).not.toContain("VALARM");

      const single = await ctx.t.query(
        api.publishing.discovery.getPublicEventIcal,
        { orgSlug: "ical-lab", eventTypeSlug: "  public-one  " },
      );
      expect(single.filename).toBe("ical-lab-public-one.ics");
      expect(single.truncated).toBe(false);
      const parsedSingle = parseIcs(single.ics);
      expect(unescapeIcalText(parsedSingle.headers["X-WR-CALNAME"] ?? "")).toBe(
        `${orgName} - Public; One, Event\nLine`.replace(/\r\n|\r|\n/g, "\n"),
      );
      expect(parsedSingle.events.map((event) => event.UID)).toEqual([
        `ical-lab.public-one.${atNow}`,
        `ical-lab.public-one.${plusOneHour}`,
        `ical-lab.public-one.${atHorizon}`,
      ]);
      expect(single.ics).not.toContain(crossOrgMalformed);
      expect(single.ics).not.toContain("Public Two");

      const singleUnlisted = await ctx.t.query(
        api.publishing.discovery.getPublicEventIcal,
        { orgSlug: "ical-lab", eventTypeSlug: "unlisted-one" },
      );
      expect(singleUnlisted.filename).toBe("ical-lab-unlisted-one.ics");
      expect(singleUnlisted.truncated).toBe(false);
      const parsedUnlisted = parseIcs(singleUnlisted.ics);
      expect(parsedUnlisted.events.map((event) => event.UID)).toEqual([
        `ical-lab.unlisted-one.${unlistedOccurrence}`,
      ]);
      const unlistedEvent = parsedUnlisted.events[0];
      if (!unlistedEvent) throw new Error("missing unlisted event");
      expect(unescapeIcalText(unlistedEvent.SUMMARY ?? "")).toBe(
        "Unlisted One",
      );
      expect(unescapeIcalText(unlistedEvent.DESCRIPTION ?? "")).toBe("U desc");

      const singleNoDescription = await ctx.t.query(
        api.publishing.discovery.getPublicEventIcal,
        { orgSlug: "ical-lab", eventTypeSlug: "public-two" },
      );
      const parsedNoDescription = parseIcs(singleNoDescription.ics);
      expect(parsedNoDescription.events).toHaveLength(1);
      expect(parsedNoDescription.events[0]).not.toHaveProperty("DESCRIPTION");

      for (const hiddenSlug of [
        "   ",
        "missing",
        "private-one",
        "pending-one",
        "flagged-one",
        "failed-one",
        "archived-one",
        "other-one",
      ]) {
        await expect(
          ctx.t.query(api.publishing.discovery.getPublicEventIcal, {
            orgSlug: "ical-lab",
            eventTypeSlug: hiddenSlug,
          }),
        ).rejects.toThrow(/Event type not found/);
      }
      await expect(
        ctx.t.query(api.publishing.discovery.getPublicEventIcal, {
          orgSlug: "missing",
          eventTypeSlug: "public-one",
        }),
      ).rejects.toThrow(/Organization not found/);
      await expect(
        ctx.t.query(api.publishing.discovery.getPublicEventIcal, {
          orgSlug: "archived-ical",
        }),
      ).rejects.toThrow(/Organization not found/);
    } finally {
      nowSpy.mockRestore();
    }
  }, 30_000);

  test("iCal caps: type scan, document scan and 1000-event cap set truncated", async () => {
    const ctx = await setupUsers();
    const typeCapOrg = await insertOrg(ctx.t, {
      name: "Ical Type Cap",
      slug: "ical-type-cap",
    });
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 501; index += 1) {
        await c.db.insert("eventTypes", {
          organizationId: typeCapOrg,
          name: `Ical Cap ${index}`,
          slug: `ical-cap-${index}`,
          description: "cap",
          timeZone: "Asia/Manila",
          durationMinutes: 60,
          capacity: 5,
          visibility: "public",
          status: "active",
          moderationStatus: "clean",
        });
      }
    });
    const typeCapFeed = await ctx.t.query(
      api.publishing.discovery.getPublicEventIcal,
      { orgSlug: "ical-type-cap" },
    );
    expect(typeCapFeed.filename).toBe("ical-type-cap.ics");
    expect(typeCapFeed.truncated).toBe(true);
    expect(typeCapFeed.ics.match(/BEGIN:VEVENT/g)).toBeNull();

    const occOrg = await insertOrg(ctx.t, {
      name: "Ical Occ Cap",
      slug: "ical-occ-cap",
    });
    const type = await insertEventType(ctx.t, {
      organizationId: occOrg,
      name: "Ical Cap Event",
      slug: "cap-event",
      moderationStatus: "clean",
    });
    const series = await insertSeries(ctx.t, {
      organizationId: occOrg,
      eventTypeId: type,
    });
    const base = Date.now() + DAY;
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 2001; index += 1) {
        const startsAt = base + index * 1000;
        await c.db.insert("occurrences", {
          organizationId: occOrg,
          eventSeriesId: series,
          eventTypeId: type,
          startsAt,
          endsAt: startsAt + HOUR,
          capacity: 5,
          registeredCount: 0,
          status: "scheduled",
          resourceIds: [],
          materialIds: [],
        });
      }
    });
    const orgFeed = await ctx.t.query(
      api.publishing.discovery.getPublicEventIcal,
      { orgSlug: "ical-occ-cap" },
    );
    expect(orgFeed.filename).toBe("ical-occ-cap.ics");
    expect(orgFeed.truncated).toBe(true);
    expect(orgFeed.ics.match(/BEGIN:VEVENT/g)).toHaveLength(1000);
    const singleFeed = await ctx.t.query(
      api.publishing.discovery.getPublicEventIcal,
      { orgSlug: "ical-occ-cap", eventTypeSlug: "cap-event" },
    );
    expect(singleFeed.filename).toBe("ical-occ-cap-cap-event.ics");
    expect(singleFeed.truncated).toBe(true);
    expect(singleFeed.ics.match(/BEGIN:VEVENT/g)).toHaveLength(1000);
  }, 30_000);
});

describe("reporting exports regression", () => {
  test("analytics summary math, org isolation, zero rows and default org resolution", async () => {
    const ctx = await setupUsers();
    const orgA = await insertOrg(ctx.t, {
      name: "Analytics Lab",
      slug: "analytics-lab",
    });
    await sleep(5);
    const orgB = await insertOrg(ctx.t, {
      name: "Other Analytics",
      slug: "other-analytics",
    });
    const orgC = await insertOrg(ctx.t, {
      name: "Empty Analytics",
      slug: "empty-analytics",
    });
    await addMembership(ctx.t, orgA, ctx.makerId, "owner");
    await sleep(5);
    await addMembership(ctx.t, orgB, ctx.makerId, "owner");
    await addMembership(ctx.t, orgC, ctx.makerId, "owner");

    const bookingIds: Id<"bookings">[] = [];
    const bookingStatuses = [
      "pending",
      "pending",
      "approved",
      "rejected",
      "completed",
      "cancelled",
      "paid",
      "claimed",
    ] as const;
    for (const status of bookingStatuses) {
      bookingIds.push(
        await insertBooking(ctx.t, {
          organizationId: orgA,
          participantProfileId: ctx.harleyId,
          title: `Booking ${status}`,
          status,
          totalCents: 1000,
        }),
      );
    }
    const firstBooking = bookingIds[0];
    if (!firstBooking) throw new Error("missing booking");
    const payment1 = await insertPayment(ctx.t, {
      organizationId: orgA,
      bookingId: firstBooking,
      kind: "payment",
      amountCents: 10_000,
      reference: "p1",
      recordedBy: ctx.makerId,
    });
    await insertPayment(ctx.t, {
      organizationId: orgA,
      bookingId: firstBooking,
      kind: "payment",
      amountCents: 2500,
      reference: "p2",
      recordedBy: ctx.makerId,
    });
    await insertPayment(ctx.t, {
      organizationId: orgA,
      bookingId: firstBooking,
      kind: "refund",
      relatedPaymentId: payment1,
      amountCents: 1500,
      reference: "r1",
      recordedBy: ctx.makerId,
    });
    await insertPayment(ctx.t, {
      organizationId: orgA,
      bookingId: firstBooking,
      kind: "refund",
      amountCents: 500,
      reference: "r2",
      recordedBy: ctx.makerId,
    });
    await insertPayment(ctx.t, {
      organizationId: orgA,
      bookingId: firstBooking,
      kind: "payment",
      amountCents: 9999,
      status: "unverified",
      reference: "u1",
      recordedBy: ctx.makerId,
    });
    await insertPayment(ctx.t, {
      organizationId: orgA,
      bookingId: firstBooking,
      kind: "payment",
      amountCents: 8888,
      status: "void",
      reference: "v1",
      recordedBy: ctx.makerId,
    });
    await insertPayment(ctx.t, {
      organizationId: orgA,
      bookingId: firstBooking,
      kind: "refund",
      amountCents: 777,
      status: "unverified",
      reference: "ur",
      recordedBy: ctx.makerId,
    });

    const eventType = await insertEventType(ctx.t, {
      organizationId: orgA,
      name: "Analytics Event",
      slug: "analytics-event",
      moderationStatus: "clean",
    });
    const series = await insertSeries(ctx.t, {
      organizationId: orgA,
      eventTypeId: eventType,
    });
    const futureOccurrence = await insertOccurrence(ctx.t, {
      organizationId: orgA,
      eventTypeId: eventType,
      eventSeriesId: series,
      startsAt: Date.now() + DAY,
    });
    await insertOccurrence(ctx.t, {
      organizationId: orgA,
      eventTypeId: eventType,
      eventSeriesId: series,
      startsAt: Date.now() + 2 * DAY,
    });
    await insertOccurrence(ctx.t, {
      organizationId: orgA,
      eventTypeId: eventType,
      eventSeriesId: series,
      startsAt: Date.now() + 3 * DAY,
      status: "cancelled",
    });
    await insertOccurrence(ctx.t, {
      organizationId: orgA,
      eventTypeId: eventType,
      eventSeriesId: series,
      startsAt: Date.now() + 4 * DAY,
      status: "completed",
    });
    await insertOccurrence(ctx.t, {
      organizationId: orgA,
      eventTypeId: eventType,
      eventSeriesId: series,
      startsAt: Date.now() - DAY,
    });

    const registrationStatuses = [
      "registered",
      "confirmed",
      "checkedIn",
      "attended",
      "pendingApproval",
      "waitlisted",
      "cancelled",
      "noShow",
    ] as const;
    let registrationId: Id<"registrations"> | undefined;
    for (const status of registrationStatuses) {
      const id = await insertRegistration(ctx.t, {
        organizationId: orgA,
        occurrenceId: futureOccurrence,
        eventTypeId: eventType,
        participantProfileId: ctx.harleyId,
        status,
      });
      if (status === "registered") registrationId = id;
    }
    if (!registrationId) throw new Error("missing registration");
    await ctx.t.run((c) =>
      c.db.insert("eventFeedback", {
        organizationId: orgA,
        occurrenceId: futureOccurrence,
        registrationId: registrationId as Id<"registrations">,
        participantProfileId: ctx.harleyId,
        rating: 5,
        comment: "Great",
      }),
    );
    await ctx.t.run((c) =>
      c.db.insert("eventFeedback", {
        organizationId: orgA,
        occurrenceId: futureOccurrence,
        registrationId: registrationId as Id<"registrations">,
        participantProfileId: ctx.harleyId,
        rating: 4,
        comment: "Good",
      }),
    );

    for (const [index, status] of [
      "pending",
      "sent",
      "sent",
      "deadLetter",
      "cancelled",
    ].entries()) {
      await insertNotification(ctx.t, {
        organizationId: orgA,
        recipientProfileId: ctx.harleyId,
        status: status as "pending" | "sent" | "deadLetter" | "cancelled",
        idempotencyKey: `notif-${index}`,
      });
    }
    for (const [index, status] of [
      "requiresAction",
      "requiresAction",
      "succeeded",
      "failed",
      "cancelled",
    ].entries()) {
      await insertPaymentIntent(ctx.t, {
        organizationId: orgA,
        bookingId: firstBooking,
        createdBy: ctx.makerId,
        status: status as
          | "requiresAction"
          | "succeeded"
          | "failed"
          | "cancelled",
        provider: index % 2 === 0 ? "manual" : "stub",
      });
    }

    // Org B independent fixtures ensure org isolation.
    const orgBBooking = await insertBooking(ctx.t, {
      organizationId: orgB,
      participantProfileId: ctx.harleyId,
      title: "B booking",
      status: "pending",
    });
    await insertPayment(ctx.t, {
      organizationId: orgB,
      bookingId: orgBBooking,
      kind: "payment",
      amountCents: 3000,
      reference: "b1",
      recordedBy: ctx.makerId,
    });
    await insertNotification(ctx.t, {
      organizationId: orgB,
      recipientProfileId: ctx.harleyId,
      status: "sent",
      idempotencyKey: "b-notif",
    });
    const orgBType = await insertEventType(ctx.t, {
      organizationId: orgB,
      name: "Org B Type",
      slug: "org-b-type",
      moderationStatus: "clean",
    });
    const orgBSeries = await insertSeries(ctx.t, {
      organizationId: orgB,
      eventTypeId: orgBType,
    });
    await insertOccurrence(ctx.t, {
      organizationId: orgB,
      eventTypeId: orgBType,
      eventSeriesId: orgBSeries,
      startsAt: Date.now() + DAY,
    });

    const expectedA = {
      bookingsByStatus: {
        pending: 2,
        approved: 1,
        rejected: 1,
        completed: 1,
        cancelled: 1,
        paid: 1,
        claimed: 1,
      },
      totalBookings: 8,
      totalRevenueCents: 10_500,
      recordedPaymentsCents: 12_500,
      refundsCents: 2000,
      upcomingScheduledOccurrences: 2,
      activeRegistrations: 4,
      feedbackCount: 2,
      averageFeedbackRating: 4.5,
      notificationsByStatus: {
        pending: 1,
        sent: 2,
        deadLetter: 1,
        cancelled: 1,
      },
      openPaymentIntents: 2,
      truncated: false,
    };
    const summaryA = await ctx.tMaker.query(
      api.reporting.exports.getOrgAnalyticsSummary,
      { organizationId: orgA },
    );
    expect(summaryA).toEqual(expectedA);
    // Default org resolution (no organizationId) picks oldest active membership (A).
    expect(
      await ctx.tMaker.query(api.reporting.exports.getOrgAnalyticsSummary, {}),
    ).toEqual(expectedA);
    const summaryB = await ctx.tMaker.query(
      api.reporting.exports.getOrgAnalyticsSummary,
      { organizationId: orgB },
    );
    expect(summaryB).toMatchObject({
      bookingsByStatus: {
        pending: 1,
        approved: 0,
        rejected: 0,
        completed: 0,
        cancelled: 0,
        paid: 0,
        claimed: 0,
      },
      totalBookings: 1,
      totalRevenueCents: 3000,
      recordedPaymentsCents: 3000,
      refundsCents: 0,
      upcomingScheduledOccurrences: 1,
      activeRegistrations: 0,
      feedbackCount: 0,
      averageFeedbackRating: null,
      notificationsByStatus: {
        pending: 0,
        sent: 1,
        deadLetter: 0,
        cancelled: 0,
      },
      openPaymentIntents: 0,
      truncated: false,
    });
    expect(
      await ctx.tMaker.query(api.reporting.exports.getOrgAnalyticsSummary, {
        organizationId: orgC,
      }),
    ).toEqual({
      bookingsByStatus: {
        pending: 0,
        approved: 0,
        rejected: 0,
        completed: 0,
        cancelled: 0,
        paid: 0,
        claimed: 0,
      },
      totalBookings: 0,
      totalRevenueCents: 0,
      recordedPaymentsCents: 0,
      refundsCents: 0,
      upcomingScheduledOccurrences: 0,
      activeRegistrations: 0,
      feedbackCount: 0,
      averageFeedbackRating: null,
      notificationsByStatus: {
        pending: 0,
        sent: 0,
        deadLetter: 0,
        cancelled: 0,
      },
      openPaymentIntents: 0,
      truncated: false,
    });
  });

  test("reporting authz matrix: anon, suspended, member, staff, admin, owner, platform-admin, nonmember", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, {
      name: "Authz Reporting Lab",
      slug: "authz-reporting-lab",
    });
    const otherOrg = await insertOrg(ctx.t, {
      name: "Authz Reporting Other",
      slug: "authz-reporting-other",
    });
    const archivedOrg = await insertOrg(ctx.t, {
      name: "Authz Reporting Archived",
      slug: "authz-reporting-archived",
      status: "archived",
    });
    const staff = await createActor(
      ctx,
      "reporting-staff",
      "Reporting Staff",
      "reporting-staff@example.test",
    );
    const admin = await createActor(
      ctx,
      "reporting-admin",
      "Reporting Admin",
      "reporting-admin@example.test",
    );
    const suspendedProfile = await createActor(
      ctx,
      "reporting-suspended",
      "Suspended Reporter",
      "suspended@example.test",
      [],
      "suspended",
    );
    const stranger = await createActor(
      ctx,
      "reporting-stranger",
      "Stranger",
      "stranger@example.test",
    );

    await addMembership(ctx.t, org, ctx.makerId, "owner");
    await addMembership(ctx.t, archivedOrg, ctx.makerId, "owner");
    await addMembership(ctx.t, org, staff.id, "staff");
    await addMembership(ctx.t, org, admin.id, "admin");
    await addMembership(ctx.t, org, ctx.harleyId, "member");
    await addMembership(ctx.t, org, ctx.aeraId, "member");
    await addMembership(ctx.t, org, suspendedProfile.id, "staff");

    const endpoints = [
      {
        name: "summary",
        call: (
          actor: ReturnType<Ctx["t"]["withIdentity"]>,
          organizationId?: Id<"organizations">,
        ) =>
          actor.query(
            api.reporting.exports.getOrgAnalyticsSummary,
            organizationId ? { organizationId } : {},
          ),
      },
      {
        name: "bookingsCsv",
        call: (
          actor: ReturnType<Ctx["t"]["withIdentity"]>,
          organizationId?: Id<"organizations">,
        ) =>
          actor.query(
            api.reporting.exports.exportBookingsCsv,
            organizationId ? { organizationId } : {},
          ),
      },
      {
        name: "paymentsCsv",
        call: (
          actor: ReturnType<Ctx["t"]["withIdentity"]>,
          organizationId?: Id<"organizations">,
        ) =>
          actor.query(
            api.reporting.exports.exportPaymentsCsv,
            organizationId ? { organizationId } : {},
          ),
      },
    ] as const;

    // Owner, admin, staff and platform-admin org member are allowed.
    for (const endpoint of endpoints) {
      await expect(
        endpoint.call(ctx.tMaker, org),
        `owner ${endpoint.name}`,
      ).resolves.toBeDefined();
      await expect(
        endpoint.call(admin.t, org),
        `admin ${endpoint.name}`,
      ).resolves.toBeDefined();
      await expect(
        endpoint.call(staff.t, org),
        `staff ${endpoint.name}`,
      ).resolves.toBeDefined();
      await expect(
        endpoint.call(ctx.tAera, org),
        `platform admin member ${endpoint.name}`,
      ).resolves.toBeDefined();
    }

    // Anonymous denied everywhere.
    for (const endpoint of endpoints) {
      await expect(
        endpoint.call(ctx.t, org),
        `anonymous ${endpoint.name}`,
      ).rejects.toThrow(/Unauthenticated/);
    }
    // Suspended profile denied even with active membership.
    for (const endpoint of endpoints) {
      await expect(
        endpoint.call(suspendedProfile.t, org),
        `suspended profile ${endpoint.name}`,
      ).rejects.toThrow(/Account suspended/);
      await expect(
        endpoint.call(suspendedProfile.t),
        `suspended profile default ${endpoint.name}`,
      ).rejects.toThrow(/Account suspended/);
    }
    // Plain org member denied insufficient-role on all endpoints.
    for (const endpoint of endpoints) {
      await expect(
        endpoint.call(ctx.tHarley, org),
        `member ${endpoint.name}`,
      ).rejects.toThrow(/insufficient-role/);
    }
    // Non-member explicit org: platform admin and stranger both blocked.
    for (const endpoint of endpoints) {
      await expect(
        endpoint.call(ctx.tAera, otherOrg),
        `platform admin nonmember ${endpoint.name}`,
      ).rejects.toThrow(/Not a member/);
      await expect(
        endpoint.call(stranger.t, org),
        `stranger ${endpoint.name}`,
      ).rejects.toThrow(/Not a member/);
    }
    // Archived org is rejected before role checks.
    for (const endpoint of endpoints) {
      await expect(
        endpoint.call(ctx.tMaker, archivedOrg),
        `archived org ${endpoint.name}`,
      ).rejects.toThrow(/Organization archived/);
    }
    // No membership and no organizationId -> Organization required.
    for (const endpoint of endpoints) {
      await expect(
        endpoint.call(stranger.t),
        `stranger default ${endpoint.name}`,
      ).rejects.toThrow(/Organization required/);
    }
    // Suspended membership is rejected explicitly and ignored for default org.
    const harleyMembership = await ctx.t.run((c) =>
      c.db
        .query("memberships")
        .withIndex("by_org_user", (q) =>
          q.eq("organizationId", org).eq("userProfileId", ctx.harleyId),
        )
        .first(),
    );
    if (!harleyMembership) throw new Error("missing harley membership");
    await ctx.t.run((c) =>
      c.db.patch("memberships", harleyMembership._id, {
        status: "suspended",
      }),
    );
    for (const endpoint of endpoints) {
      await expect(
        endpoint.call(ctx.tHarley, org),
        `suspended membership ${endpoint.name}`,
      ).rejects.toThrow(/Account suspended/);
      await expect(
        endpoint.call(ctx.tHarley),
        `suspended membership default ${endpoint.name}`,
      ).rejects.toThrow(/Organization required/);
    }
  });

  test("CSV exports: formula injection, RFC4180 escaping, deterministic sort, unknown participant and org isolation", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, {
      name: "CSV Lab",
      slug: "csv-lab",
    });
    const otherOrg = await insertOrg(ctx.t, {
      name: "CSV Other",
      slug: "csv-other",
    });
    await addMembership(ctx.t, org, ctx.makerId, "owner");
    await addMembership(ctx.t, otherOrg, ctx.makerId, "owner");

    const pEq = await createActor(
      ctx,
      "csv-eq",
      '=Bob, "Jr"\nLab',
      "csv-eq@example.test",
    );
    const pPlus = await createActor(
      ctx,
      "csv-plus",
      "+Alice",
      "csv-plus@example.test",
    );
    const pMinus = await createActor(
      ctx,
      "csv-minus",
      "-Carol",
      "csv-minus@example.test",
    );
    const pAt = await createActor(
      ctx,
      "csv-at",
      "@Dave",
      "csv-at@example.test",
    );
    const pTab = await createActor(
      ctx,
      "csv-tab",
      "\tEve",
      "csv-tab@example.test",
    );
    const tempProfileId = await ctx.t.run((c) =>
      c.db.insert("userProfile", {
        userId: "csv-missing",
        name: "Temporary",
        email: "temp@example.test",
        privileges: [],
        accountStatus: "active",
      }),
    );
    await ctx.t.run((c) => c.db.delete("userProfile", tempProfileId));

    const bookingSeed: Array<{
      title: string;
      participantId: Id<"userProfile">;
      kind: "event" | "service_job" | "resource_booking";
      status:
        | "pending"
        | "approved"
        | "rejected"
        | "completed"
        | "cancelled"
        | "paid"
        | "claimed";
      totalCents: number;
      totalPaidCents: number;
      expectedName: string;
    }> = [
      {
        title: "=SUM(A1)",
        participantId: pEq.id,
        kind: "event",
        status: "pending",
        totalCents: 10_000,
        totalPaidCents: 0,
        expectedName: `'=Bob, "Jr"\nLab`,
      },
      {
        title: "+cmd",
        participantId: pPlus.id,
        kind: "service_job",
        status: "approved",
        totalCents: 500,
        totalPaidCents: 250,
        expectedName: "'+Alice",
      },
      {
        title: "-2+3",
        participantId: pMinus.id,
        kind: "resource_booking",
        status: "paid",
        totalCents: 1200,
        totalPaidCents: 1200,
        expectedName: "'-Carol",
      },
      {
        title: "@HYPERLINK",
        participantId: pAt.id,
        kind: "event",
        status: "completed",
        totalCents: 0,
        totalPaidCents: 0,
        expectedName: "'@Dave",
      },
      {
        title: "\t=tab",
        participantId: pTab.id,
        kind: "event",
        status: "rejected",
        totalCents: 300,
        totalPaidCents: 0,
        expectedName: "'\tEve",
      },
      {
        title: 'line1\r\nline2, "q"',
        participantId: tempProfileId,
        kind: "service_job",
        status: "cancelled",
        totalCents: 999,
        totalPaidCents: 0,
        expectedName: "Unknown",
      },
      {
        title: " =space",
        participantId: ctx.makerId,
        kind: "event",
        status: "claimed",
        totalCents: 50,
        totalPaidCents: 25,
        expectedName: "Maker",
      },
      {
        title: "\r=cr",
        participantId: pEq.id,
        kind: "event",
        status: "pending",
        totalCents: 10,
        totalPaidCents: 5,
        expectedName: `'=Bob, "Jr"\nLab`,
      },
      {
        title: "\n=lf",
        participantId: pPlus.id,
        kind: "event",
        status: "pending",
        totalCents: 20,
        totalPaidCents: 10,
        expectedName: "'+Alice",
      },
    ];
    const first = bookingSeed[0];
    if (!first) throw new Error("missing booking seed");
    const firstBookingId = await insertBooking(ctx.t, {
      organizationId: org,
      participantProfileId: first.participantId,
      title: first.title,
      notes: "=notesNotExported",
      kind: first.kind,
      status: first.status,
      totalCents: first.totalCents,
      totalPaidCents: first.totalPaidCents,
    });
    await sleep(3);
    for (const booking of bookingSeed.slice(1)) {
      await insertBooking(ctx.t, {
        organizationId: org,
        participantProfileId: booking.participantId,
        title: booking.title,
        notes: "=notesNotExported",
        kind: booking.kind,
        status: booking.status,
        totalCents: booking.totalCents,
        totalPaidCents: booking.totalPaidCents,
      });
    }
    const otherBookingId = await insertBooking(ctx.t, {
      organizationId: otherOrg,
      participantProfileId: ctx.makerId,
      title: "Other Org Secret",
      status: "pending",
    });
    await insertPayment(ctx.t, {
      organizationId: otherOrg,
      bookingId: otherBookingId,
      kind: "payment",
      amountCents: 400,
      reference: "other-ref",
      recordedBy: ctx.makerId,
    });

    const allBookings = await ctx.t.run((c) =>
      c.db.query("bookings").collect(),
    );
    const orgBookings = allBookings.filter(
      (booking) => booking.organizationId === org,
    );
    const expectedBookingOrder = [...orgBookings].sort(
      (a, b) =>
        a._creationTime - b._creationTime ||
        (a._id < b._id ? -1 : a._id > b._id ? 1 : 0),
    );
    expect(expectedBookingOrder).toHaveLength(bookingSeed.length);

    const bookingExport = await ctx.tMaker.query(
      api.reporting.exports.exportBookingsCsv,
      { organizationId: org },
    );
    expect(bookingExport.filename).toBe(`bookings-${org}.csv`);
    expect(bookingExport.csv.endsWith("\r\n")).toBe(true);
    const bookingTable = parseCsv(bookingExport.csv);
    expect(bookingTable[0]).toEqual([
      "bookingId",
      "title",
      "kind",
      "status",
      "totalCents",
      "totalPaidCents",
      "participantName",
      "createdAt",
    ]);
    expect(bookingTable).toHaveLength(bookingSeed.length + 1);
    const seedByTitle = new Map(
      bookingSeed.map((seed) => [seed.title, seed] as const),
    );
    for (let index = 0; index < expectedBookingOrder.length; index += 1) {
      const booking = expectedBookingOrder[index];
      if (!booking) throw new Error("ordering mismatch");
      const seed = seedByTitle.get(booking.title);
      if (!seed) throw new Error("missing seed for booking");
      const row = bookingTable[index + 1];
      if (!row) throw new Error("missing csv row");
      expect(row).toEqual([
        booking._id,
        expectedCsvString(booking.title),
        booking.kind,
        booking.status,
        String(booking.totalCents),
        String(booking.totalPaidCents),
        seed.expectedName,
        new Date(booking._creationTime).toISOString(),
      ]);
    }
    expect(bookingExport.csv).not.toContain("CSV Other");
    expect(bookingExport.csv).not.toContain("other-ref");
    expect(bookingExport.csv).not.toContain("=notesNotExported");
    const bookingExportAgain = await ctx.tMaker.query(
      api.reporting.exports.exportBookingsCsv,
      { organizationId: org },
    );
    expect(bookingExportAgain.csv).toBe(bookingExport.csv);
    const otherBookingsExport = await ctx.tMaker.query(
      api.reporting.exports.exportBookingsCsv,
      { organizationId: otherOrg },
    );
    expect(parseCsv(otherBookingsExport.csv)).toHaveLength(2);
    expect(otherBookingsExport.csv).toContain("Other Org Secret");
    expect(otherBookingsExport.csv).not.toContain("=SUM(A1)");

    const paymentSeed: Array<{
      kind: "payment" | "refund";
      amountCents: number;
      mode: "cash" | "gcash" | "card" | "bank" | "other";
      reference: string;
      status: "recorded" | "unverified" | "void";
    }> = [
      {
        kind: "payment",
        amountCents: 6000,
        mode: "cash",
        reference: "=1+1",
        status: "recorded",
      },
      {
        kind: "refund",
        amountCents: 1000,
        mode: "cash",
        reference: "refund:=1+1,ref",
        status: "recorded",
      },
      {
        kind: "payment",
        amountCents: 200,
        mode: "gcash",
        reference: "+cmd",
        status: "recorded",
      },
      {
        kind: "payment",
        amountCents: 300,
        mode: "card",
        reference: "-2+3",
        status: "recorded",
      },
      {
        kind: "payment",
        amountCents: 400,
        mode: "bank",
        reference: "@SUM(A1)",
        status: "recorded",
      },
      {
        kind: "payment",
        amountCents: 500,
        mode: "other",
        reference: "\t=tab",
        status: "recorded",
      },
      {
        kind: "payment",
        amountCents: 700,
        mode: "cash",
        reference: 'line1\nline2, "q"',
        status: "unverified",
      },
      {
        kind: "payment",
        amountCents: 800,
        mode: "cash",
        reference: " =space",
        status: "void",
      },
    ];
    const firstPaymentSeed = paymentSeed[0];
    if (!firstPaymentSeed) throw new Error("missing payment seed");
    const firstPaymentId = await insertPayment(ctx.t, {
      organizationId: org,
      bookingId: firstBookingId,
      kind: firstPaymentSeed.kind,
      amountCents: firstPaymentSeed.amountCents,
      mode: firstPaymentSeed.mode,
      reference: firstPaymentSeed.reference,
      status: firstPaymentSeed.status,
      recordedBy: ctx.makerId,
    });
    await sleep(3);
    for (const payment of paymentSeed.slice(1)) {
      await insertPayment(ctx.t, {
        organizationId: org,
        bookingId: firstBookingId,
        kind: payment.kind,
        amountCents: payment.amountCents,
        mode: payment.mode,
        reference: payment.reference,
        status: payment.status,
        recordedBy: ctx.makerId,
        ...(payment.kind === "refund"
          ? { relatedPaymentId: firstPaymentId }
          : {}),
      });
    }
    const allPayments = await ctx.t.run((c) =>
      c.db.query("payments").collect(),
    );
    const orgPayments = allPayments.filter(
      (payment) => payment.organizationId === org,
    );
    const expectedPaymentOrder = [...orgPayments].sort(
      (a, b) =>
        a._creationTime - b._creationTime ||
        (a._id < b._id ? -1 : a._id > b._id ? 1 : 0),
    );
    expect(expectedPaymentOrder).toHaveLength(paymentSeed.length);
    const paymentExport = await ctx.tMaker.query(
      api.reporting.exports.exportPaymentsCsv,
      { organizationId: org },
    );
    expect(paymentExport.filename).toBe(`payments-${org}.csv`);
    expect(paymentExport.csv.endsWith("\r\n")).toBe(true);
    const paymentTable = parseCsv(paymentExport.csv);
    expect(paymentTable[0]).toEqual([
      "paymentId",
      "bookingId",
      "kind",
      "relatedPaymentId",
      "amountCents",
      "mode",
      "reference",
      "status",
      "recordedBy",
      "createdAt",
    ]);
    expect(paymentTable).toHaveLength(paymentSeed.length + 1);
    for (let index = 0; index < expectedPaymentOrder.length; index += 1) {
      const payment = expectedPaymentOrder[index];
      if (!payment) throw new Error("missing payment");
      const row = paymentTable[index + 1];
      if (!row) throw new Error("missing payment row");
      expect(row).toEqual([
        payment._id,
        payment.bookingId,
        payment.kind,
        payment.relatedPaymentId ?? "",
        String(payment.amountCents),
        payment.mode,
        expectedCsvString(payment.reference),
        payment.status,
        payment.recordedBy,
        new Date(payment._creationTime).toISOString(),
      ]);
    }
    expect(paymentExport.csv).not.toContain("other-ref");
    const paymentExportAgain = await ctx.tMaker.query(
      api.reporting.exports.exportPaymentsCsv,
      { organizationId: org },
    );
    expect(paymentExportAgain.csv).toBe(paymentExport.csv);
    const otherPaymentsExport = await ctx.tMaker.query(
      api.reporting.exports.exportPaymentsCsv,
      { organizationId: otherOrg },
    );
    expect(parseCsv(otherPaymentsExport.csv)).toHaveLength(2);
    expect(otherPaymentsExport.csv).toContain("other-ref");
    expect(otherPaymentsExport.csv).not.toContain("=1+1");
  });

  test("analytics caps at 2000 rows and reports truncated", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, {
      name: "Analytics Cap Lab",
      slug: "analytics-cap-lab",
    });
    await addMembership(ctx.t, org, ctx.makerId, "owner");
    const bookingId = await insertBooking(ctx.t, {
      organizationId: org,
      participantProfileId: ctx.harleyId,
      title: "Cap Booking",
      status: "pending",
    });
    await ctx.t.run(async (c) => {
      for (let index = 1; index < 2001; index += 1) {
        await c.db.insert("bookings", {
          organizationId: org,
          kind: "event",
          participantProfileId: ctx.harleyId,
          title: `Cap Booking ${index}`,
          description: "",
          notes: "",
          status: "pending",
          totalCents: 0,
          totalPaidCents: 0,
          stockAllocated: false,
        });
      }
      for (let index = 0; index < 2001; index += 1) {
        await c.db.insert("payments", {
          organizationId: org,
          bookingId,
          kind: "payment",
          amountCents: 5,
          mode: "cash",
          reference: `cap-${index}`,
          status: "recorded",
          recordedBy: ctx.makerId,
          proofFileIds: [],
        });
      }
    });
    const feedbackRefs = await makeFeedbackRefs(ctx.t, org, ctx.harleyId);
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 2001; index += 1) {
        await c.db.insert("eventFeedback", {
          organizationId: org,
          occurrenceId: feedbackRefs.occurrenceId,
          registrationId: feedbackRefs.registrationId,
          participantProfileId: ctx.harleyId,
          rating: 5,
          comment: `fb-${index}`,
        });
      }
    });
    const summary = await ctx.tMaker.query(
      api.reporting.exports.getOrgAnalyticsSummary,
      { organizationId: org },
    );
    expect(summary.truncated).toBe(true);
    expect(summary.totalBookings).toBe(2000);
    expect(summary.bookingsByStatus.pending).toBe(2000);
    expect(summary.recordedPaymentsCents).toBe(10_000);
    expect(summary.refundsCents).toBe(0);
    expect(summary.totalRevenueCents).toBe(10_000);
    expect(summary.feedbackCount).toBe(2000);
    expect(summary.averageFeedbackRating).toBe(5);
  }, 60_000);

  test("analytics caps at 2000 rows for occurrences, registrations, notifications and intents", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, {
      name: "Analytics Cap Two",
      slug: "analytics-cap-two",
    });
    await addMembership(ctx.t, org, ctx.makerId, "owner");
    const bookingId = await insertBooking(ctx.t, {
      organizationId: org,
      participantProfileId: ctx.harleyId,
      title: "Cap Booking",
      status: "pending",
    });
    const type = await insertEventType(ctx.t, {
      organizationId: org,
      name: "Cap Type",
      slug: "cap-type",
      moderationStatus: "clean",
    });
    const series = await insertSeries(ctx.t, {
      organizationId: org,
      eventTypeId: type,
    });
    const base = Date.now() + DAY;
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 2001; index += 1) {
        const startsAt = base + index * 1000;
        await c.db.insert("occurrences", {
          organizationId: org,
          eventSeriesId: series,
          eventTypeId: type,
          startsAt,
          endsAt: startsAt + HOUR,
          capacity: 5,
          registeredCount: 0,
          status: "scheduled",
          resourceIds: [],
          materialIds: [],
        });
      }
    });
    const occurrence = await insertOccurrence(ctx.t, {
      organizationId: org,
      eventTypeId: type,
      eventSeriesId: series,
      startsAt: base + 10 * DAY,
    });
    await ctx.t.run(async (c) => {
      for (let index = 0; index < 2001; index += 1) {
        await c.db.insert("registrations", {
          organizationId: org,
          occurrenceId: occurrence,
          eventTypeId: type,
          participantProfileId: ctx.harleyId,
          status: "registered",
        });
      }
      for (let index = 0; index < 2001; index += 1) {
        await c.db.insert("notifications", {
          organizationId: org,
          recipientProfileId: ctx.harleyId,
          channel: "email",
          templateKey: "cap",
          eventType: "cap.event",
          subject: "Subject",
          body: "Body",
          payload: "{}",
          status: "sent",
          idempotencyKey: `cap-${index}`,
          fireAt: base,
          nextAttemptAt: base,
          attempts: 0,
        });
      }
      for (let index = 0; index < 2001; index += 1) {
        await c.db.insert("paymentIntents", {
          organizationId: org,
          bookingId,
          provider: "manual",
          amountCents: 100,
          status: "requiresAction",
          createdBy: ctx.makerId,
          expiresAt: base,
        });
      }
    });
    const summary = await ctx.tMaker.query(
      api.reporting.exports.getOrgAnalyticsSummary,
      { organizationId: org },
    );
    expect(summary.truncated).toBe(true);
    expect(summary.totalBookings).toBe(1);
    expect(summary.upcomingScheduledOccurrences).toBe(2000);
    expect(summary.activeRegistrations).toBe(2000);
    expect(summary.notificationsByStatus.sent).toBe(2000);
    expect(summary.openPaymentIntents).toBe(2000);
  }, 60_000);

  test("CSV exports allow exactly 5000 rows and error over the cap", async () => {
    const ctx = await setupUsers();
    const org = await insertOrg(ctx.t, {
      name: "Export Cap Lab",
      slug: "export-cap-lab",
    });
    await addMembership(ctx.t, org, ctx.makerId, "owner");
    const firstBookingId = await insertBooking(ctx.t, {
      organizationId: org,
      participantProfileId: ctx.harleyId,
      title: "Seed Booking",
      status: "pending",
    });
    await ctx.t.run(async (c) => {
      for (let index = 1; index < 5000; index += 1) {
        await c.db.insert("bookings", {
          organizationId: org,
          kind: "event",
          participantProfileId: ctx.harleyId,
          title: `Booking ${index}`,
          description: "",
          notes: "",
          status: "pending",
          totalCents: index,
          totalPaidCents: 0,
          stockAllocated: false,
        });
      }
    });
    const bookingsAtCap = await ctx.tMaker.query(
      api.reporting.exports.exportBookingsCsv,
      { organizationId: org },
    );
    expect(bookingsAtCap.filename).toBe(`bookings-${org}.csv`);
    expect(bookingsAtCap.csv.endsWith("\r\n")).toBe(true);
    expect(bookingsAtCap.csv.trimEnd().split("\r\n")).toHaveLength(5001);
    await insertBooking(ctx.t, {
      organizationId: org,
      participantProfileId: ctx.harleyId,
      title: "Over Cap Booking",
      status: "pending",
    });
    await expect(
      ctx.tMaker.query(api.reporting.exports.exportBookingsCsv, {
        organizationId: org,
      }),
    ).rejects.toThrow(/Booking export exceeds the maximum of 5000 rows/);

    await ctx.t.run(async (c) => {
      for (let index = 0; index < 5000; index += 1) {
        await c.db.insert("payments", {
          organizationId: org,
          bookingId: firstBookingId,
          kind: "payment",
          amountCents: index,
          mode: "cash",
          reference: `pay-${index}`,
          status: "recorded",
          recordedBy: ctx.makerId,
          proofFileIds: [],
        });
      }
    });
    const paymentsAtCap = await ctx.tMaker.query(
      api.reporting.exports.exportPaymentsCsv,
      { organizationId: org },
    );
    expect(paymentsAtCap.filename).toBe(`payments-${org}.csv`);
    expect(paymentsAtCap.csv.endsWith("\r\n")).toBe(true);
    expect(paymentsAtCap.csv.trimEnd().split("\r\n")).toHaveLength(5001);
    await insertPayment(ctx.t, {
      organizationId: org,
      bookingId: firstBookingId,
      kind: "payment",
      amountCents: 1,
      reference: "over-cap",
      status: "recorded",
      recordedBy: ctx.makerId,
    });
    await expect(
      ctx.tMaker.query(api.reporting.exports.exportPaymentsCsv, {
        organizationId: org,
      }),
    ).rejects.toThrow(/Payment export exceeds the maximum of 5000 rows/);
  }, 90_000);
});
