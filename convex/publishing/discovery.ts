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
const MAX_DEFAULT_ORG_SCAN = 500;
const MAX_PRICE_ITEMS_HYDRATION = 500;
const MAX_EVENT_TYPE_LINKS_HYDRATION = 500;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 100;
const MAX_UPCOMING_RETURN = 50;
const DEFAULT_OCCURRENCE_LIMIT = 100;
const MAX_OCCURRENCE_LIMIT = 200;
const MAX_OCCURRENCE_SCAN = 1000;
const ICAL_HORIZON_MS = 90 * 86_400_000;
const ICAL_MAX_TOTAL_EVENTS = 1000;
const ICAL_MAX_SCAN_DOCS = 2000;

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
  // Bounded oldest-active lookup instead of scanning every active org.
  const activeOrgs = await ctx.db
    .query("organizations")
    .withIndex("by_status", (q) => q.eq("status", "active"))
    .order("asc")
    .take(MAX_DEFAULT_ORG_SCAN);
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
  truncated: boolean;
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
      truncated: false,
    },
  };
}

/** Canonical primary/base-row order shared with booking pricing. */
function comparePriceRowsByCreation(
  a: Pick<Doc<"priceItems">, "_creationTime" | "_id">,
  b: Pick<Doc<"priceItems">, "_creationTime" | "_id">,
): number {
  return a._creationTime - b._creationTime || compareStrings(a._id, b._id);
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
    ...(row.unitName !== undefined ? { unitName: row.unitName } : {}),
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
  const raw = await dtoCtx.ctx.db
    .query("priceItems")
    .withIndex("by_book", (q) => q.eq("priceBookId", priceBookId))
    .take(MAX_PRICE_ITEMS_HYDRATION + 1);
  if (raw.length > MAX_PRICE_ITEMS_HYDRATION) {
    dtoCtx.cache.truncated = true;
  }
  const rows = raw.slice(0, MAX_PRICE_ITEMS_HYDRATION);
  dtoCtx.cache.items.set(priceBookId, rows);
  return rows;
}

/**
 * Public pricing DTO. The primary base row follows the canonical booking
 * rule: base rows (variantName undefined) ordered by creation time then id —
 * not itemId sorting — so public kind/price matches quote/booking pricing.
 * Inactive books or inconsistent row sets return null (fail closed).
 */
function buildPricingDto(book: Doc<"priceBooks">, rows: Doc<"priceItems">[]) {
  if (book.status !== "active") return null;
  if (!/^[A-Z]{3}$/.test(book.currency)) return null;
  if (rows.length === 0) return null;
  const sorted = [...rows].sort(comparePriceRowsByCreation);
  const baselineRows = sorted.filter((r) => !r.variantName);
  const primary = baselineRows[0] ?? null;
  if (!primary) return null;
  if (primary.kind !== "flat" && primary.kind !== "time") return null;
  const kind = primary.kind === "flat" ? "WORKSHOP" : "FABRICATION";

  const groups = new Map<string, Doc<"priceItems">[]>();
  for (const row of sorted) {
    const arr = groups.get(row.itemId) ?? [];
    arr.push(row);
    groups.set(row.itemId, arr);
  }
  const itemIds = [...groups.keys()].sort(compareStrings);
  const items = [];
  for (const itemId of itemIds) {
    const group = groups.get(itemId) ?? [];
    const bases = group.filter((r) => !r.variantName);
    if (bases.length !== 1) return null;
    const base = bases[0];
    if (!base) return null;
    if (base.kind !== "flat" && base.kind !== "time") return null;
    if (group.some((r) => r.variantName && r.kind !== base.kind)) return null;
    const itemKind = base.kind === "flat" ? "WORKSHOP" : "FABRICATION";
    const variants = group
      .filter((r) => r.variantName !== undefined && r.variantName !== "")
      .sort(
        (a, b) =>
          compareStrings(a.variantName ?? "", b.variantName ?? "") ||
          compareStrings(a._id, b._id),
      )
      .map(priceVariantDto);
    items.push({
      itemId,
      kind: itemKind,
      base: priceBaseDto(base),
      variants,
    });
  }
  if (!itemIds.includes(primary.itemId)) return null;
  const variants = sorted
    .filter(
      (r) =>
        r.itemId === primary.itemId &&
        r.variantName !== undefined &&
        r.variantName !== "",
    )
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
  const rawJoins = await dtoCtx.ctx.db
    .query("eventTypeMaterials")
    .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
    .take(MAX_EVENT_TYPE_LINKS_HYDRATION + 1);
  if (rawJoins.length > MAX_EVENT_TYPE_LINKS_HYDRATION) {
    dtoCtx.cache.truncated = true;
  }
  const joins = rawJoins.slice(0, MAX_EVENT_TYPE_LINKS_HYDRATION);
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
  const rawJoins = await dtoCtx.ctx.db
    .query("eventTypeResources")
    .withIndex("by_type", (q) => q.eq("eventTypeId", eventType._id))
    .take(MAX_EVENT_TYPE_LINKS_HYDRATION + 1);
  if (rawJoins.length > MAX_EVENT_TYPE_LINKS_HYDRATION) {
    dtoCtx.cache.truncated = true;
  }
  const joins = rawJoins.slice(0, MAX_EVENT_TYPE_LINKS_HYDRATION);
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
  let pricing: ReturnType<typeof buildPricingDto> = null;
  if (eventType.priceBookId) {
    if (
      book &&
      book.organizationId === eventType.organizationId &&
      book.status === "active"
    ) {
      const priceRows = await getCachedPriceItems(dtoCtx, book._id);
      pricing = buildPricingDto(book, priceRows);
    }
  }
  const kind = pricing ? pricing.kind : null;
  const images = await resolveImageUrls(dtoCtx.ctx, eventType.imagesStorageIds);
  const samples = await resolveImageUrls(
    dtoCtx.ctx,
    eventType.sampleStorageIds,
  );
  const materials = await loadPublicMaterials(dtoCtx, eventType);
  const resources = await loadPublicResources(dtoCtx, eventType);
  const pricingUnavailable =
    eventType.priceBookId !== undefined && pricing === null;
  const status =
    eventType.status === "active" &&
    eventType.availability !== "unavailable" &&
    !pricingUnavailable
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

async function scanActivePublicTypes(
  ctx: { db: QueryCtx["db"] },
  organizationId: Id<"organizations">,
): Promise<{ rows: Doc<"eventTypes">[]; truncated: boolean }> {
  const raw = await ctx.db
    .query("eventTypes")
    .withIndex("by_org_status_visibility", (q) =>
      q
        .eq("organizationId", organizationId)
        .eq("status", "active")
        .eq("visibility", "public"),
    )
    .take(MAX_PUBLIC_TYPES_SCAN + 1);
  const truncated = raw.length > MAX_PUBLIC_TYPES_SCAN;
  // Keep the look-ahead row so a single visible row behind a full page of
  // moderation-hidden public rows is still found; `truncated` stays true.
  return { rows: raw, truncated };
}

export const getPublicOrganization = publicQuery({
  args: { orgSlug: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const org = await loadActiveOrganization(ctx, args.orgSlug);
    if (!org) return null;
    const scanned = await scanActivePublicTypes(ctx, org._id);
    const publicEventTypeCount = scanned.rows
      .slice(0, MAX_PUBLIC_TYPES_SCAN)
      .filter((t) => isPubliclyVisibleModeration(t.moderationStatus)).length;
    return {
      name: org.name,
      slug: org.slug,
      description: org.description ?? null,
      websiteUrl: org.websiteUrl ?? null,
      timeZone: org.timeZone,
      publicEventTypeCount,
      truncated: scanned.truncated,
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
    const scanned = await scanActivePublicTypes(ctx, org._id);
    const filtered = scanned.rows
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
    const truncated = scanned.truncated || dtoCtx.cache.truncated;
    return out.map((row) => ({ ...row, truncated }));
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
    const rawOccurrences = await ctx.db
      .query("occurrences")
      .withIndex("by_type_status_start", (q) =>
        q
          .eq("eventTypeId", eventType._id)
          .eq("status", "scheduled")
          .gte("startsAt", now),
      )
      .order("asc")
      .take(MAX_UPCOMING_RETURN + 1);
    const upcomingTruncated = rawOccurrences.length > MAX_UPCOMING_RETURN;
    const occurrenceRows = rawOccurrences
      .slice(0, MAX_UPCOMING_RETURN)
      .filter((o) => o.organizationId === org._id);
    const upcomingOccurrences = occurrenceRows.map((o) => ({
      _id: o._id,
      startsAt: o.startsAt,
      endsAt: o.endsAt,
      capacity: o.capacity,
      remainingCapacity: Math.max(0, o.capacity - o.registeredCount),
      truncated: upcomingTruncated,
    }));
    const dtoCtx = createPublicDtoCtx(ctx);
    const dto = await buildPublicEventTypeDto(
      dtoCtx,
      eventType,
      eventType.visibility === "unlisted" ? "unlisted" : "public",
    );
    return {
      ...dto,
      upcomingOccurrences,
      truncated: upcomingTruncated || dtoCtx.cache.truncated,
    };
  },
});

type OccurrenceStatus = Doc<"occurrences">["status"];

async function queryOccurrenceWindow(
  ctx: { db: QueryCtx["db"] },
  args: {
    organizationId: Id<"organizations">;
    targetEventTypeId?: Id<"eventTypes">;
    status: OccurrenceStatus;
    window: "past" | "future";
    now: number;
  },
): Promise<{ rows: Doc<"occurrences">[]; truncated: boolean }> {
  const takeCount = MAX_OCCURRENCE_SCAN + 1;
  const direction = args.window === "future" ? "asc" : "desc";
  let rows: Doc<"occurrences">[];
  if (args.targetEventTypeId !== undefined) {
    const typeId = args.targetEventTypeId;
    rows = await ctx.db
      .query("occurrences")
      .withIndex("by_type_status_start", (q) => {
        const base = q.eq("eventTypeId", typeId).eq("status", args.status);
        return args.window === "future"
          ? base.gte("startsAt", args.now)
          : base.lt("startsAt", args.now);
      })
      .order(direction)
      .take(takeCount);
  } else {
    const organizationId = args.organizationId;
    rows = await ctx.db
      .query("occurrences")
      .withIndex("by_org_status_start", (q) => {
        const base = q
          .eq("organizationId", organizationId)
          .eq("status", args.status);
        return args.window === "future"
          ? base.gte("startsAt", args.now)
          : base.lt("startsAt", args.now);
      })
      .order(direction)
      .take(takeCount);
  }
  const truncated = rows.length > MAX_OCCURRENCE_SCAN;
  return {
    rows: truncated ? rows.slice(0, MAX_OCCURRENCE_SCAN) : rows,
    truncated,
  };
}

function compareOccurrenceRows(
  a: Doc<"occurrences">,
  b: Doc<"occurrences">,
): number {
  return a.startsAt - b.startsAt || compareStrings(a._id, b._id);
}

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
    let scanTruncated = false;

    const queryStatus = async (
      status: OccurrenceStatus,
      window: "past" | "future",
    ) => {
      const result = await queryOccurrenceWindow(ctx, {
        organizationId: org._id,
        ...(targetEventType ? { targetEventTypeId: targetEventType._id } : {}),
        status,
        window,
        now,
      });
      if (result.truncated) scanTruncated = true;
      return result.rows;
    };

    const typeCache = new Map<Id<"eventTypes">, Doc<"eventTypes"> | null>();
    if (targetEventType) {
      typeCache.set(targetEventType._id, targetEventType);
    }

    const isPublicOccurrence = async (
      occurrence: Doc<"occurrences">,
    ): Promise<boolean> => {
      if (occurrence.organizationId !== org._id) return false;
      if (targetEventType) return true;
      let eventType = typeCache.get(occurrence.eventTypeId);
      if (eventType === undefined) {
        eventType = await ctx.db.get("eventTypes", occurrence.eventTypeId);
        typeCache.set(occurrence.eventTypeId, eventType);
      }
      return (
        !!eventType &&
        eventType.organizationId === org._id &&
        eventType.status === "active" &&
        eventType.visibility === "public" &&
        isPubliclyVisibleModeration(eventType.moderationStatus)
      );
    };

    const futureStatuses: OccurrenceStatus[] = ["scheduled"];
    if (includeCancelled) futureStatuses.push("cancelled");
    if (includePast) futureStatuses.push("completed");

    const futureVisibleRows: Doc<"occurrences">[] = [];
    for (const status of futureStatuses) {
      const rows = await queryStatus(status, "future");
      for (const row of rows) {
        if (await isPublicOccurrence(row)) futureVisibleRows.push(row);
      }
    }
    futureVisibleRows.sort(compareOccurrenceRows);

    const pastVisibleRows: Doc<"occurrences">[] = [];
    if (includePast) {
      const pastStatuses: OccurrenceStatus[] = ["scheduled", "completed"];
      if (includeCancelled) pastStatuses.push("cancelled");
      for (const status of pastStatuses) {
        const rows = await queryStatus(status, "past");
        for (const row of rows) {
          if (await isPublicOccurrence(row)) pastVisibleRows.push(row);
        }
      }
      pastVisibleRows.sort(compareOccurrenceRows);
    }

    const combined = [...pastVisibleRows, ...futureVisibleRows].sort(
      compareOccurrenceRows,
    );
    let selected = combined.slice(0, limit);
    if (
      includePast &&
      limit >= 2 &&
      selected.length >= 2 &&
      pastVisibleRows.length > 0 &&
      futureVisibleRows.length > 0
    ) {
      const hasFuture = selected.some((row) => row.startsAt >= now);
      const hasPast = selected.some((row) => row.startsAt < now);
      if (!hasFuture) {
        const firstFuture = futureVisibleRows[0];
        if (firstFuture) selected[selected.length - 1] = firstFuture;
      } else if (!hasPast) {
        const lastPast = pastVisibleRows[pastVisibleRows.length - 1];
        if (lastPast) selected[0] = lastPast;
      }
      selected = [...selected].sort(compareOccurrenceRows);
    }

    return selected.map((occurrence) => ({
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
      truncated: scanTruncated,
    }));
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
    let single: Doc<"eventTypes"> | undefined;
    let visibleTypes: Doc<"eventTypes">[] = [];
    let typesTruncated = false;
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
      visibleTypes = [eventType];
    } else {
      const scanned = await scanActivePublicTypes(ctx, org._id);
      typesTruncated = scanned.truncated;
      visibleTypes = scanned.rows.filter((t) =>
        isPubliclyVisibleModeration(t.moderationStatus),
      );
    }
    const now = Date.now();
    const horizonEnd = now + ICAL_HORIZON_MS;
    let scanTruncated = false;
    let eventsTruncated = false;
    const events: Array<{
      uid: string;
      startTime: number;
      endTime: number;
      summary: string;
      description?: string;
      location: string;
    }> = [];

    if (single) {
      const raw = await ctx.db
        .query("occurrences")
        .withIndex("by_type_status_start", (q) =>
          q
            .eq("eventTypeId", single._id)
            .eq("status", "scheduled")
            .gte("startsAt", now)
            .lte("startsAt", horizonEnd),
        )
        .order("asc")
        .take(ICAL_MAX_SCAN_DOCS + 1);
      scanTruncated = raw.length > ICAL_MAX_SCAN_DOCS;
      for (const occurrence of raw.slice(0, ICAL_MAX_SCAN_DOCS)) {
        if (occurrence.organizationId !== org._id) continue;
        if (events.length >= ICAL_MAX_TOTAL_EVENTS) {
          eventsTruncated = true;
          break;
        }
        events.push({
          uid: `${org.slug}.${single.slug}.${occurrence._id}`,
          startTime: occurrence.startsAt,
          endTime: occurrence.endsAt,
          summary: single.name,
          description: single.description || undefined,
          location: org.name,
        });
      }
    } else {
      const typeById = new Map(visibleTypes.map((t) => [t._id, t]));
      // Single bounded org occurrence window query (no per-type queries).
      const raw = await ctx.db
        .query("occurrences")
        .withIndex("by_org_status_start", (q) =>
          q
            .eq("organizationId", org._id)
            .eq("status", "scheduled")
            .gte("startsAt", now)
            .lte("startsAt", horizonEnd),
        )
        .order("asc")
        .take(ICAL_MAX_SCAN_DOCS + 1);
      scanTruncated = raw.length > ICAL_MAX_SCAN_DOCS;
      for (const occurrence of raw.slice(0, ICAL_MAX_SCAN_DOCS)) {
        if (occurrence.organizationId !== org._id) continue;
        const eventType = typeById.get(occurrence.eventTypeId);
        if (!eventType) continue;
        if (events.length >= ICAL_MAX_TOTAL_EVENTS) {
          eventsTruncated = true;
          break;
        }
        events.push({
          uid: `${org.slug}.${eventType.slug}.${occurrence._id}`,
          startTime: occurrence.startsAt,
          endTime: occurrence.endsAt,
          summary: eventType.name,
          description: eventType.description || undefined,
          location: org.name,
        });
      }
    }
    const calendarName = single ? `${org.name} - ${single.name}` : org.name;
    const filename = single
      ? `${org.slug}-${single.slug}.ics`
      : `${org.slug}.ics`;
    const ics = buildIcalFeed({ calendarName, dtstamp: now, events });
    return {
      filename,
      ics,
      truncated: typesTruncated || scanTruncated || eventsTruncated,
    };
  },
});
