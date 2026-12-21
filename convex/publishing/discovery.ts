// Phase 5 publishing & discovery: unauthenticated read-only public views over
// active organizations and published event types/occurrences. All responses
// use strict DTOs — never expose memberships, payments, emails, internal
// config, or private records. Unlisted event types are reachable only by
// direct slug lookup (or an explicit iCal slug request).
import { ConvexError, v } from "convex/values";
import { buildIcalFeed } from "../../shared/ical";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { isPubliclyVisibleModeration } from "../content/moderationQueue";
import {
  resolveFileRefForStorageId,
  resolveFileRefsForStorageIds,
} from "../filesGateway/claims";
import { publicQuery } from "../lib/authz";

const MAX_SEARCH_LENGTH = 200;
const MAX_CATEGORY_LENGTH = 100;
const MAX_TAG_LENGTH = 50;
const MAX_PUBLIC_TYPES_SCAN = 500;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 100;
const MAX_UPCOMING_SCAN = 200;
const MAX_UPCOMING_RETURN = 50;
const DEFAULT_OCCURRENCE_LIMIT = 100;
const MAX_OCCURRENCE_LIMIT = 200;
const MAX_OCCURRENCE_SCAN = 1000;
const ICAL_HORIZON_MS = 90 * 86_400_000;
const ICAL_MAX_OCCURRENCES_PER_TYPE = 500;
const ICAL_MAX_TOTAL_EVENTS = 1000;

function normalizeFilter(
  value: string | undefined,
  field: string,
  maxLength: number,
): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length > maxLength) {
    throw new ConvexError(`${field} must be at most ${maxLength} characters`);
  }
  const normalized = trimmed.toLowerCase();
  return normalized === "" ? undefined : normalized;
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

async function loadActiveOrganization(
  ctx: { db: QueryCtx["db"] },
  orgSlug?: string,
): Promise<Doc<"organizations"> | null> {
  if (orgSlug !== undefined) {
    const slug = orgSlug.trim();
    if (!slug) return null;
    const org = await ctx.db
      .query("organizations")
      .withIndex("by_slug", (q) => q.eq("slug", slug))
      .first();
    if (org?.status !== "active") return null;
    return org;
  }
  const activeOrgs = await ctx.db
    .query("organizations")
    .withIndex("by_status", (q) => q.eq("status", "active"))
    .collect();
  if (activeOrgs.length === 0) return null;
  activeOrgs.sort(
    (a, b) => a._creationTime - b._creationTime || compareStrings(a._id, b._id),
  );
  return activeOrgs[0] ?? null;
}

interface PublicDtoCache {
  books: Map<Id<"priceBooks">, Doc<"priceBooks"> | null>;
  items: Map<Id<"priceBooks">, Doc<"priceItems">[]>;
  materials: Map<Id<"catalogMaterials">, Doc<"catalogMaterials"> | null>;
  resources: Map<Id<"catalogResources">, Doc<"catalogResources"> | null>;
}

interface PublicDtoCtx {
  ctx: Pick<QueryCtx, "db" | "storage">;
  cache: PublicDtoCache;
}

function createPublicDtoCtx(
  ctx: Pick<QueryCtx, "db" | "storage">,
): PublicDtoCtx {
  return {
    ctx,
    cache: {
      books: new Map(),
      items: new Map(),
      materials: new Map(),
      resources: new Map(),
    },
  };
}

function comparePriceItems(
  a: Pick<Doc<"priceItems">, "itemId" | "variantName" | "_id">,
  b: Pick<Doc<"priceItems">, "itemId" | "variantName" | "_id">,
): number {
  return (
    compareStrings(a.itemId, b.itemId) ||
    compareStrings(a.variantName ?? "", b.variantName ?? "") ||
    compareStrings(a._id, b._id)
  );
}

function priceBaseDto(row: Doc<"priceItems"> | null) {
  return {
    ...(row?.amountCents !== undefined ? { amountCents: row.amountCents } : {}),
    ...(row?.setupFeeCents !== undefined
      ? { setupFeeCents: row.setupFeeCents }
      : {}),
    ...(row?.timeRateCents !== undefined
      ? { timeRateCents: row.timeRateCents }
      : {}),
    ...(row?.unitName !== undefined ? { unitName: row.unitName } : {}),
  };
}

function priceVariantDto(row: Doc<"priceItems">) {
  return {
    name: row.variantName ?? "",
    ...(row.amountCents !== undefined ? { amountCents: row.amountCents } : {}),
    ...(row.setupFeeCents !== undefined
      ? { setupFeeCents: row.setupFeeCents }
      : {}),
    ...(row.timeRateCents !== undefined
      ? { timeRateCents: row.timeRateCents }
      : {}),
  };
}

async function getCachedBook(
  dtoCtx: PublicDtoCtx,
  priceBookId: Id<"priceBooks">,
): Promise<Doc<"priceBooks"> | null> {
  if (dtoCtx.cache.books.has(priceBookId)) {
    return dtoCtx.cache.books.get(priceBookId) ?? null;
  }
  const book = await dtoCtx.ctx.db.get("priceBooks", priceBookId);
  dtoCtx.cache.books.set(priceBookId, book);
  return book;
}

async function getCachedPriceItems(
  dtoCtx: PublicDtoCtx,
  priceBookId: Id<"priceBooks">,
): Promise<Doc<"priceItems">[]> {
  const cached = dtoCtx.cache.items.get(priceBookId);
  if (cached) return cached;
  const rows = await dtoCtx.ctx.db
    .query("priceItems")
    .withIndex("by_book", (q) => q.eq("priceBookId", priceBookId))
    .collect();
  dtoCtx.cache.items.set(priceBookId, rows);
  return rows;
}

function buildPricingDto(book: Doc<"priceBooks">, rows: Doc<"priceItems">[]) {
  if (rows.length === 0) return null;
  const sorted = [...rows].sort(comparePriceItems);
  const baseRows = sorted.filter((r) => r.variantName === undefined);
  const variantRows = sorted.filter((r) => r.variantName !== undefined);
  const primary = baseRows[0] ?? variantRows[0] ?? null;
  if (!primary) return null;
  const kind = primary.kind === "flat" ? "WORKSHOP" : "FABRICATION";

  const groups = new Map<string, Doc<"priceItems">[]>();
  for (const row of sorted) {
    const arr = groups.get(row.itemId) ?? [];
    arr.push(row);
    groups.set(row.itemId, arr);
  }
  const itemIds = [...groups.keys()].sort(compareStrings);
  const items = itemIds.map((itemId) => {
    const group = groups.get(itemId) ?? [];
    const base = group.find((r) => r.variantName === undefined) ?? null;
    const kindSource = base ?? group[0];
    const itemKind = kindSource?.kind === "flat" ? "WORKSHOP" : "FABRICATION";
    const variants = group
      .filter((r) => r.variantName !== undefined)
      .sort(
        (a, b) =>
          compareStrings(a.variantName ?? "", b.variantName ?? "") ||
          compareStrings(a._id, b._id),
      )
      .map(priceVariantDto);
    return {
      itemId,
      kind: itemKind,
      base: priceBaseDto(base),
      variants,
    };
  });
  const variants = sorted
    .filter((r) => r.itemId === primary.itemId && r.variantName !== undefined)
    .sort(
      (a, b) =>
        compareStrings(a.variantName ?? "", b.variantName ?? "") ||
        compareStrings(a._id, b._id),
    )
    .map(priceVariantDto);

  return {
    priceBookId: book._id,
    currency: book.currency,
    version: book.version,
    primaryItemId: primary.itemId,
    kind,
    ...priceBaseDto(primary),
    variants,
    items,
  };
}

async function resolveImageUrls(
  ctx: Pick<QueryCtx, "db" | "storage">,
  storageIds: Id<"_storage">[] | undefined,
): Promise<string[]> {
  if (!storageIds || storageIds.length === 0) return [];
  const refs = await resolveFileRefsForStorageIds(ctx, storageIds);
  const urls: string[] = [];
  for (const ref of refs) {
    if (ref.url !== null) urls.push(ref.url);
  }
  return urls;
}

async function loadPublicMaterials(
  dtoCtx: PublicDtoCtx,
  eventType: Doc<"eventTypes">,
) {
  const joins = await dtoCtx.ctx.db
    .query("eventTypeMaterials")
    .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
    .collect();
  const seen = new Set<string>();
  const out = [];
  for (const join of joins) {
    if (seen.has(join.materialId)) continue;
    seen.add(join.materialId);
    let material = dtoCtx.cache.materials.get(join.materialId);
    if (material === undefined) {
      material = await dtoCtx.ctx.db.get("catalogMaterials", join.materialId);
      dtoCtx.cache.materials.set(join.materialId, material);
    }
    if (!material || material.organizationId !== eventType.organizationId) {
      continue;
    }
    if (!isPubliclyVisibleModeration(material.moderationStatus)) continue;
    let imageUrl: string | null = null;
    if (material.imageFileId) {
      const ref = await resolveFileRefForStorageId(
        dtoCtx.ctx,
        material.imageFileId,
      );
      imageUrl = ref?.url ?? null;
    }
    out.push({
      _id: material._id,
      name: material.name,
      category: material.category,
      unit: material.unit,
      unitPriceCents: material.unitPriceCents ?? null,
      color: material.color ?? null,
      imageUrl,
    });
  }
  out.sort(
    (a, b) => compareStrings(a.name, b.name) || compareStrings(a._id, b._id),
  );
  return out;
}

async function loadPublicResources(
  dtoCtx: PublicDtoCtx,
  eventType: Doc<"eventTypes">,
) {
  const joins = await dtoCtx.ctx.db
    .query("eventTypeResources")
    .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
    .collect();
  const seen = new Set<string>();
  const out = [];
  for (const join of joins) {
    if (seen.has(join.resourceId)) continue;
    seen.add(join.resourceId);
    let resource = dtoCtx.cache.resources.get(join.resourceId);
    if (resource === undefined) {
      resource = await dtoCtx.ctx.db.get("catalogResources", join.resourceId);
      dtoCtx.cache.resources.set(join.resourceId, resource);
    }
    if (!resource || resource.organizationId !== eventType.organizationId) {
      continue;
    }
    if (!isPubliclyVisibleModeration(resource.moderationStatus)) continue;
    out.push({
      _id: resource._id,
      name: resource.name,
      category: resource.category,
      type: resource.type,
      status: resource.status,
      description: resource.description,
    });
  }
  out.sort(
    (a, b) => compareStrings(a.name, b.name) || compareStrings(a._id, b._id),
  );
  return out;
}

async function buildPublicEventTypeDto(
  dtoCtx: PublicDtoCtx,
  eventType: Doc<"eventTypes">,
  visibility: "public" | "unlisted",
) {
  const book = eventType.priceBookId
    ? await getCachedBook(dtoCtx, eventType.priceBookId)
    : null;
  const priceRows = book ? await getCachedPriceItems(dtoCtx, book._id) : [];
  const pricing = book ? buildPricingDto(book, priceRows) : null;
  const kind = pricing ? pricing.kind : null;
  const images = await resolveImageUrls(dtoCtx.ctx, eventType.imagesStorageIds);
  const samples = await resolveImageUrls(
    dtoCtx.ctx,
    eventType.sampleStorageIds,
  );
  const materials = await loadPublicMaterials(dtoCtx, eventType);
  const resources = await loadPublicResources(dtoCtx, eventType);
  const status =
    eventType.status === "active" && eventType.availability !== "unavailable"
      ? "Available"
      : "Unavailable";

  return {
    _id: eventType._id,
    name: eventType.name,
    slug: eventType.slug,
    description: eventType.description,
    durationMinutes: eventType.durationMinutes,
    capacity: eventType.capacity,
    category: eventType.category ?? null,
    tags: eventType.tags ?? [],
    ...(eventType.recurrenceFreq !== undefined
      ? { recurrenceFreq: eventType.recurrenceFreq }
      : {}),
    visibility,
    kind,
    status,
    pricing,
    images,
    samples,
    requirements: eventType.requirements ?? [],
    fileTypes: eventType.fileTypes ?? [],
    availableDays: eventType.availableDays ?? [],
    materials,
    resources,
  };
}

export const getPublicOrganization = publicQuery({
  args: { orgSlug: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const org = await loadActiveOrganization(ctx, args.orgSlug);
    if (!org) return null;
    const types = await ctx.db
      .query("eventTypes")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", org._id).eq("status", "active"),
      )
      .take(MAX_PUBLIC_TYPES_SCAN); // bounded count: scans at most 500 active types
    const publicEventTypeCount = types.filter(
      (t) =>
        t.visibility === "public" &&
        isPubliclyVisibleModeration(t.moderationStatus),
    ).length;
    return {
      name: org.name,
      slug: org.slug,
      description: org.description ?? null,
      websiteUrl: org.websiteUrl ?? null,
      timeZone: org.timeZone,
      publicEventTypeCount,
    };
  },
});

export const listPublicEventTypes = publicQuery({
  args: {
    orgSlug: v.optional(v.string()),
    category: v.optional(v.string()),
    tag: v.optional(v.string()),
    search: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const category = normalizeFilter(
      args.category,
      "category",
      MAX_CATEGORY_LENGTH,
    );
    const tag = normalizeFilter(args.tag, "tag", MAX_TAG_LENGTH);
    const search = normalizeFilter(args.search, "search", MAX_SEARCH_LENGTH);
    const limit = args.limit ?? DEFAULT_LIST_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
      throw new ConvexError(
        `limit must be an integer in [1, ${MAX_LIST_LIMIT}]`,
      );
    }
    const org = await loadActiveOrganization(ctx, args.orgSlug);
    if (!org) return [];
    const rows = await ctx.db
      .query("eventTypes")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", org._id).eq("status", "active"),
      )
      .take(MAX_PUBLIC_TYPES_SCAN); // bounded scan (500 active rows) before filtering
    const filtered = rows
      .filter((t) => t.visibility === "public")
      .filter((t) => isPubliclyVisibleModeration(t.moderationStatus))
      .filter(
        (t) =>
          category === undefined ||
          (t.category ?? "").trim().toLowerCase() === category,
      )
      .filter(
        (t) =>
          tag === undefined ||
          (t.tags ?? []).some((value) => value.trim().toLowerCase() === tag),
      )
      .filter(
        (t) =>
          search === undefined ||
          t.name.toLowerCase().includes(search) ||
          t.description.toLowerCase().includes(search),
      )
      .sort(
        (a, b) =>
          compareStrings(a.name, b.name) ||
          compareStrings(a.slug, b.slug) ||
          compareStrings(a._id, b._id),
      )
      .slice(0, limit);
    const dtoCtx = createPublicDtoCtx(ctx);
    const out = [];
    for (const row of filtered) {
      out.push(await buildPublicEventTypeDto(dtoCtx, row, "public"));
    }
    return out;
  },
});

export const getPublicEventType = publicQuery({
  args: { orgSlug: v.optional(v.string()), slug: v.string() },
  handler: async (ctx, args) => {
    const org = await loadActiveOrganization(ctx, args.orgSlug);
    if (!org) return null;
    const slug = args.slug.trim();
    if (!slug) return null;
    const eventType = await ctx.db
      .query("eventTypes")
      .withIndex("by_org_slug", (q) =>
        q.eq("organizationId", org._id).eq("slug", slug),
      )
      .first();
    if (eventType?.status !== "active") return null;
    if (!isPubliclyVisibleModeration(eventType.moderationStatus)) return null;
    if (
      eventType.visibility !== "public" &&
      eventType.visibility !== "unlisted"
    ) {
      return null;
    }
    const now = Date.now();
    const occurrenceRows = await ctx.db
      .query("occurrences")
      .withIndex("by_type_start", (q) =>
        q.eq("eventTypeId", eventType._id).gte("startsAt", now),
      )
      .order("asc")
      .take(MAX_UPCOMING_SCAN); // bounded scan; cancelled rows filtered out below
    const upcomingOccurrences = occurrenceRows
      .filter((o) => o.status === "scheduled")
      .slice(0, MAX_UPCOMING_RETURN)
      .map((o) => ({
        _id: o._id,
        startsAt: o.startsAt,
        endsAt: o.endsAt,
        capacity: o.capacity,
        remainingCapacity: Math.max(0, o.capacity - o.registeredCount),
      }));
    const dto = await buildPublicEventTypeDto(
      createPublicDtoCtx(ctx),
      eventType,
      eventType.visibility === "unlisted" ? "unlisted" : "public",
    );
    return {
      ...dto,
      upcomingOccurrences,
    };
  },
});

export const listPublicOccurrences = publicQuery({
  args: {
    orgSlug: v.optional(v.string()),
    eventTypeId: v.optional(v.id("eventTypes")),
    eventTypeSlug: v.optional(v.string()),
    includeCancelled: v.optional(v.boolean()),
    includePast: v.optional(v.boolean()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = args.limit ?? DEFAULT_OCCURRENCE_LIMIT;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_OCCURRENCE_LIMIT
    ) {
      throw new ConvexError(
        `limit must be an integer in [1, ${MAX_OCCURRENCE_LIMIT}]`,
      );
    }
    const org = await loadActiveOrganization(ctx, args.orgSlug);
    if (!org) return [];

    const hasEventTypeFilter =
      args.eventTypeId !== undefined || args.eventTypeSlug !== undefined;
    let targetEventType: Doc<"eventTypes"> | null = null;
    if (args.eventTypeId !== undefined) {
      targetEventType = await ctx.db.get("eventTypes", args.eventTypeId);
      if (
        targetEventType &&
        (targetEventType.organizationId !== org._id ||
          (args.eventTypeSlug !== undefined &&
            targetEventType.slug !== args.eventTypeSlug.trim()))
      ) {
        targetEventType = null;
      }
    } else if (args.eventTypeSlug !== undefined) {
      const slug = args.eventTypeSlug.trim();
      if (!slug) return [];
      targetEventType = await ctx.db
        .query("eventTypes")
        .withIndex("by_org_slug", (q) =>
          q.eq("organizationId", org._id).eq("slug", slug),
        )
        .first();
    }
    if (hasEventTypeFilter) {
      if (
        !targetEventType ||
        targetEventType.organizationId !== org._id ||
        targetEventType.status !== "active" ||
        !isPubliclyVisibleModeration(targetEventType.moderationStatus) ||
        (targetEventType.visibility !== "public" &&
          targetEventType.visibility !== "unlisted")
      ) {
        return [];
      }
    }

    const now = Date.now();
    const includePast = args.includePast === true;
    const includeCancelled = args.includeCancelled === true;
    let occurrenceRows: Doc<"occurrences">[];
    if (targetEventType) {
      const eventTypeId = targetEventType._id;
      occurrenceRows = includePast
        ? await ctx.db
            .query("occurrences")
            .withIndex("by_type_start", (q) => q.eq("eventTypeId", eventTypeId))
            .order("asc")
            .take(MAX_OCCURRENCE_SCAN)
        : await ctx.db
            .query("occurrences")
            .withIndex("by_type_start", (q) =>
              q.eq("eventTypeId", eventTypeId).gte("startsAt", now),
            )
            .order("asc")
            .take(MAX_OCCURRENCE_SCAN);
    } else {
      occurrenceRows = includePast
        ? await ctx.db
            .query("occurrences")
            .withIndex("by_org_start", (q) => q.eq("organizationId", org._id))
            .order("asc")
            .take(MAX_OCCURRENCE_SCAN)
        : await ctx.db
            .query("occurrences")
            .withIndex("by_org_start", (q) =>
              q.eq("organizationId", org._id).gte("startsAt", now),
            )
            .order("asc")
            .take(MAX_OCCURRENCE_SCAN);
    }

    const typeCache = new Map<Id<"eventTypes">, Doc<"eventTypes"> | null>();
    if (targetEventType) {
      typeCache.set(targetEventType._id, targetEventType);
    }
    const out: Array<{
      _id: Id<"occurrences">;
      eventTypeId: Id<"eventTypes">;
      startsAt: number;
      endsAt: number;
      capacity: number;
      registeredCount: number;
      remainingCapacity: number;
      status: Doc<"occurrences">["status"];
    }> = [];
    for (const occurrence of occurrenceRows) {
      if (occurrence.organizationId !== org._id) continue;
      if (!includePast && occurrence.startsAt < now) continue;
      if (occurrence.status === "cancelled") {
        if (!includeCancelled) continue;
      } else if (occurrence.status === "completed") {
        if (!includePast) continue;
      } else if (occurrence.status !== "scheduled") {
        continue;
      }
      if (!targetEventType) {
        let eventType = typeCache.get(occurrence.eventTypeId);
        if (eventType === undefined) {
          eventType = await ctx.db.get("eventTypes", occurrence.eventTypeId);
          typeCache.set(occurrence.eventTypeId, eventType);
        }
        if (
          !eventType ||
          eventType.organizationId !== org._id ||
          eventType.status !== "active" ||
          eventType.visibility !== "public" ||
          !isPubliclyVisibleModeration(eventType.moderationStatus)
        ) {
          continue;
        }
      }
      out.push({
        _id: occurrence._id,
        eventTypeId: occurrence.eventTypeId,
        startsAt: occurrence.startsAt,
        endsAt: occurrence.endsAt,
        capacity: occurrence.capacity,
        registeredCount: occurrence.registeredCount,
        remainingCapacity: Math.max(
          0,
          occurrence.capacity - occurrence.registeredCount,
        ),
        status: occurrence.status,
      });
    }
    out.sort((a, b) => a.startsAt - b.startsAt || compareStrings(a._id, b._id));
    return out.slice(0, limit);
  },
});

export const getPublicEventIcal = publicQuery({
  args: {
    orgSlug: v.optional(v.string()),
    eventTypeSlug: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const org = await loadActiveOrganization(ctx, args.orgSlug);
    if (!org) throw new ConvexError("Organization not found");
    let types: Doc<"eventTypes">[];
    let single: Doc<"eventTypes"> | undefined;
    if (args.eventTypeSlug !== undefined) {
      const slug = args.eventTypeSlug.trim();
      const eventType = slug
        ? await ctx.db
            .query("eventTypes")
            .withIndex("by_org_slug", (q) =>
              q.eq("organizationId", org._id).eq("slug", slug),
            )
            .first()
        : null;
      if (
        eventType?.status !== "active" ||
        !isPubliclyVisibleModeration(eventType.moderationStatus) ||
        (eventType.visibility !== "public" &&
          eventType.visibility !== "unlisted")
      ) {
        throw new ConvexError("Event type not found");
      }
      single = eventType;
      types = [eventType];
    } else {
      const rows = await ctx.db
        .query("eventTypes")
        .withIndex("by_org_status", (q) =>
          q.eq("organizationId", org._id).eq("status", "active"),
        )
        .take(MAX_PUBLIC_TYPES_SCAN); // bounded scan (500 active types)
      types = rows.filter(
        (t) =>
          t.visibility === "public" &&
          isPubliclyVisibleModeration(t.moderationStatus),
      );
    }
    const now = Date.now();
    const horizonEnd = now + ICAL_HORIZON_MS;
    const events = [];
    outer: for (const eventType of types) {
      const occurrences = await ctx.db
        .query("occurrences")
        .withIndex("by_type_start", (q) =>
          q
            .eq("eventTypeId", eventType._id)
            .gte("startsAt", now)
            .lte("startsAt", horizonEnd),
        )
        .order("asc")
        .take(ICAL_MAX_OCCURRENCES_PER_TYPE); // per-type cap
      for (const occurrence of occurrences) {
        if (occurrence.status !== "scheduled") continue;
        events.push({
          uid: `${org.slug}.${eventType.slug}.${occurrence._id}`,
          startTime: occurrence.startsAt,
          endTime: occurrence.endsAt,
          summary: eventType.name,
          description: eventType.description || undefined,
          location: org.name,
        });
        if (events.length >= ICAL_MAX_TOTAL_EVENTS) break outer;
      }
    }
    const calendarName = single ? `${org.name} - ${single.name}` : org.name;
    const filename = single
      ? `${org.slug}-${single.slug}.ics`
      : `${org.slug}.ics`;
    const ics = buildIcalFeed({ calendarName, dtstamp: now, events });
    return { filename, ics };
  },
});
