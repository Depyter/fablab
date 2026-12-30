// Publishing discovery read model: public projection over active organizations
// and published event types/occurrences. Thin endpoints live in
// convex/publishing/discovery.ts. Responses are strict fixed-key DTOs (never raw
// docs, memberships, payments, emails, moderation metadata, storage ids, or
// private records) with honest `truncated` flags. Cross-domain reads route
// through owner service barrels; no direct table access.
import { ConvexError } from "convex/values";
import { buildIcalFeed, type IcalEvent } from "../../../shared/ical";
import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import {
  getMaterialById,
  getPriceBookById,
  getResourceById,
  listPriceBookRowsPage,
} from "../../catalog/service";
import {
  getEventTypeById,
  getEventTypeBySlugRaw,
  listCleanActivePublicEventTypeDocs,
  listEventTypeMaterialDocs,
  listEventTypeResourceDocs,
  listOccurrenceDocsByOrgWindow,
  listOccurrenceDocsByTypeWindow,
} from "../../events/service";
import { resolveFileRefForStorageId } from "../../filesGateway/service";
import {
  getActiveOrganizationBySlug,
  getOldestActiveOrganization,
} from "../../identity/service";
import { compareByCreationAsc, compareStrings } from "../../lib/invariants";
import { isModerationVisible } from "../../lib/moderationState";

const MAX_SEARCH_LENGTH = 200;
const MAX_CATEGORY_LENGTH = 100;
const MAX_TAG_LENGTH = 50;
const MAX_PUBLIC_TYPES_SCAN = 500;
const MAX_DEFAULT_ORG_SCAN = 500;
const MAX_PRICE_ITEMS_HYDRATION = 500;
const MAX_EVENT_TYPE_LINKS_HYDRATION = 200;
// Response-wide hydration budget: fail closed with `truncated` instead of
// exceeding Convex transaction read limits. Storage resolution reserves the
// worst-case sibling scan cost.
const MAX_PUBLIC_RESPONSE_HYDRATION_READS = 2_000;
const FILE_SIBLING_HYDRATION_READS = 201;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 100;
const MAX_UPCOMING_RETURN = 50;
const DEFAULT_OCCURRENCE_LIMIT = 100;
const MAX_OCCURRENCE_LIMIT = 200;
const MAX_OCCURRENCE_SCAN = 1000;
const ICAL_HORIZON_MS = 90 * 86_400_000;
const ICAL_MAX_TOTAL_EVENTS = 1000;
const ICAL_MAX_SCAN_DOCS = 2000;
type DbCtx = Pick<QueryCtx, "db">;
type ReadCtx = Pick<QueryCtx, "db" | "storage">;
type OccurrenceStatus = Doc<"occurrences">["status"];
type EventTypeVisibility = "public" | "unlisted";
type EventTypeKind = "WORKSHOP" | "FABRICATION";

async function mapSequential<T, R>(
  items: ReadonlyArray<T>,
  project: (item: T) => Promise<R | null>,
): Promise<R[]> {
  const out: R[] = [];
  for (const item of items) {
    const value = await project(item);
    if (value !== null) out.push(value);
  }
  return out;
}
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
async function loadActiveOrganization(
  ctx: DbCtx,
  orgSlug?: string,
): Promise<Doc<"organizations"> | null> {
  if (orgSlug !== undefined) {
    return await getActiveOrganizationBySlug(ctx, orgSlug);
  }
  return await getOldestActiveOrganization(ctx, MAX_DEFAULT_ORG_SCAN);
}
function createPublicDtoCtx(ctx: ReadCtx, orgId: Id<"organizations">) {
  return {
    ctx,
    orgId,
    books: new Map<Id<"priceBooks">, Doc<"priceBooks"> | null>(),
    items: new Map<Id<"priceBooks">, Doc<"priceItems">[]>(),
    truncatedBooks: new Set<Id<"priceBooks">>(),
    materials: new Map<
      Id<"catalogMaterials">,
      Doc<"catalogMaterials"> | null
    >(),
    resources: new Map<
      Id<"catalogResources">,
      Doc<"catalogResources"> | null
    >(),
    fileUrls: new Map<Id<"_storage">, string | null>(),
    fileInFlight: new Map<Id<"_storage">, Promise<string | null>>(),
    readsLeft: MAX_PUBLIC_RESPONSE_HYDRATION_READS,
    truncated: false,
  };
}
type PublicDtoCtx = ReturnType<typeof createPublicDtoCtx>;
function reserveHydrationReads(dtoCtx: PublicDtoCtx, count: number): boolean {
  if (dtoCtx.readsLeft < count) {
    dtoCtx.truncated = true;
    return false;
  }
  dtoCtx.readsLeft -= count;
  return true;
}
function accountHydrationScan(
  dtoCtx: PublicDtoCtx,
  scan: { rows: ReadonlyArray<unknown>; truncated: boolean },
): void {
  const cost = Math.max(1, scan.rows.length + (scan.truncated ? 1 : 0));
  dtoCtx.readsLeft = Math.max(0, dtoCtx.readsLeft - cost);
  if (scan.truncated) dtoCtx.truncated = true;
}
function priceBaseFields(row: Doc<"priceItems"> | null) {
  return {
    ...(row?.amountCents !== undefined && { amountCents: row.amountCents }),
    ...(row?.setupFeeCents !== undefined && {
      setupFeeCents: row.setupFeeCents,
    }),
    ...(row?.timeRateCents !== undefined && {
      timeRateCents: row.timeRateCents,
    }),
    ...(row?.unitName !== undefined && { unitName: row.unitName }),
  };
}
function priceVariantDto(row: Doc<"priceItems">) {
  return { name: row.variantName ?? "", ...priceBaseFields(row) };
}
function toEventTypeKind(kind: unknown): EventTypeKind | null {
  if (kind === "flat") return "WORKSHOP";
  if (kind === "time") return "FABRICATION";
  return null;
}
// Primary base row follows the canonical booking rule (base rows ordered by
// creation time then id) so public kind/price matches quote/booking pricing.
function buildPricingItem(
  itemId: string,
  groups: Map<string, Doc<"priceItems">[]>,
  variantsByItemId: Map<string, Array<ReturnType<typeof priceVariantDto>>>,
) {
  const group = groups.get(itemId) ?? [];
  const bases = group.filter((r) => !r.variantName);
  const base = bases[0];
  if (!base || bases.length !== 1) return null;
  const baseKind = base.kind;
  const itemKind = toEventTypeKind(baseKind);
  if (!itemKind) return null;
  if (group.some((r) => r.variantName && r.kind !== baseKind)) return null;
  const variants = group
    .filter((r) => r.variantName !== undefined && r.variantName !== "")
    .sort(
      (a, b) =>
        compareStrings(a.variantName ?? "", b.variantName ?? "") ||
        compareStrings(a._id, b._id),
    )
    .map(priceVariantDto);
  variantsByItemId.set(itemId, variants);
  return { itemId, kind: itemKind, base: priceBaseFields(base), variants };
}
function buildPricingDto(book: Doc<"priceBooks">, rows: Doc<"priceItems">[]) {
  if (book.status !== "active" || !/^[A-Z]{3}$/.test(book.currency)) {
    return null;
  }
  if (rows.length === 0) return null;
  const sorted = rows.slice().sort(compareByCreationAsc);
  const primary = sorted.find((r) => !r.variantName) ?? null;
  if (!primary) return null;
  const kind = toEventTypeKind(primary.kind);
  if (!kind) return null;
  const groups = new Map<string, Doc<"priceItems">[]>();
  for (const row of sorted)
    groups.set(row.itemId, [...(groups.get(row.itemId) ?? []), row]);
  const itemIds = Array.from(groups.keys()).sort(compareStrings);
  const variantsByItemId = new Map<
    string,
    Array<ReturnType<typeof priceVariantDto>>
  >();
  const items = itemIds.flatMap((itemId) => {
    const item = buildPricingItem(itemId, groups, variantsByItemId);
    return item ? [item] : [];
  });
  if (items.length !== itemIds.length) return null;
  return {
    priceBookId: book._id,
    currency: book.currency,
    version: book.version,
    primaryItemId: primary.itemId,
    kind,
    variants: variantsByItemId.get(primary.itemId) ?? [],
    items,
    ...priceBaseFields(primary),
  };
}
async function resolveCachedFileUrl(
  dtoCtx: PublicDtoCtx,
  storageId: Id<"_storage">,
): Promise<string | null> {
  const cached = dtoCtx.fileUrls.get(storageId);
  if (cached !== undefined) return cached;
  const inFlight = dtoCtx.fileInFlight.get(storageId);
  if (inFlight !== undefined) return await inFlight;
  // Memoize the in-flight promise; budget-exhausted lookups return null
  // without caching a fabricated null for a real blob.
  const task = (async (): Promise<string | null> => {
    if (!reserveHydrationReads(dtoCtx, FILE_SIBLING_HYDRATION_READS)) {
      return null;
    }
    const ref = await resolveFileRefForStorageId(dtoCtx.ctx, storageId, {
      expectedOrganizationId: dtoCtx.orgId,
    });
    const url = ref?.url ?? null;
    dtoCtx.fileUrls.set(storageId, url);
    return url;
  })();
  dtoCtx.fileInFlight.set(storageId, task);
  try {
    return await task;
  } finally {
    dtoCtx.fileInFlight.delete(storageId);
  }
}
async function resolveImageUrls(
  dtoCtx: PublicDtoCtx,
  storageIds: Id<"_storage">[] | undefined,
): Promise<string[]> {
  if (!storageIds || storageIds.length === 0) return [];
  const urls: string[] = [];
  for (const id of storageIds) {
    const url = await resolveCachedFileUrl(dtoCtx, id);
    if (url !== null) urls.push(url);
    // Missing cache entry means budget-skipped (not absent): stop.
    if (!dtoCtx.fileUrls.has(id)) break;
  }
  return urls;
}

async function loadPublicLinkedDocs<
  TJoin,
  TKey extends string,
  TDoc extends {
    _id: string;
    name: string;
    organizationId: Id<"organizations">;
    moderationStatus?: Doc<"catalogResources">["moderationStatus"];
  },
  TDto extends { _id: string; name: string },
>(args: {
  dtoCtx: PublicDtoCtx;
  eventType: Doc<"eventTypes">;
  scanLinks: (limit: number) => Promise<{ rows: TJoin[]; truncated: boolean }>;
  linkKey: (link: TJoin) => TKey;
  cache: Map<TKey, TDoc | null>;
  loadDoc: (key: TKey) => Promise<TDoc | null>;
  project: (doc: TDoc) => Promise<{ dto: TDto | null; stop?: boolean }>;
}): Promise<TDto[]> {
  const { dtoCtx, eventType } = args;
  if (dtoCtx.readsLeft < 2) {
    dtoCtx.truncated = true;
    return [];
  }
  const joinLimit = Math.min(
    MAX_EVENT_TYPE_LINKS_HYDRATION,
    dtoCtx.readsLeft - 1,
  );
  const joinScan = await args.scanLinks(joinLimit);
  accountHydrationScan(dtoCtx, joinScan);
  const seen = new Set<TKey>();
  const out: TDto[] = [];
  for (const join of joinScan.rows) {
    const key = args.linkKey(join);
    if (seen.has(key)) continue;
    seen.add(key);
    let doc = args.cache.get(key);
    if (doc === undefined) {
      if (!reserveHydrationReads(dtoCtx, 1)) break;
      doc = await args.loadDoc(key);
      args.cache.set(key, doc);
    }
    if (!doc || doc.organizationId !== eventType.organizationId) continue;
    if (!isModerationVisible(doc.moderationStatus)) continue;
    const projected = await args.project(doc);
    if (projected.dto !== null) out.push(projected.dto);
    if (projected.stop === true) break;
  }
  out.sort(
    (a, b) => compareStrings(a.name, b.name) || compareStrings(a._id, b._id),
  );
  return out;
}
async function loadPublicMaterials(
  dtoCtx: PublicDtoCtx,
  eventType: Doc<"eventTypes">,
) {
  return await loadPublicLinkedDocs({
    dtoCtx,
    eventType,
    scanLinks: (limit) =>
      listEventTypeMaterialDocs(dtoCtx.ctx, {
        eventTypeId: eventType._id,
        limit,
      }),
    linkKey: (join) => join.materialId,
    cache: dtoCtx.materials,
    loadDoc: (materialId) =>
      getMaterialById(dtoCtx.ctx, {
        organizationId: eventType.organizationId,
        materialId,
      }),
    project: async (material) => {
      let imageUrl: string | null = null;
      if (material.imageFileId) {
        imageUrl = await resolveCachedFileUrl(dtoCtx, material.imageFileId);
        if (imageUrl === null && !dtoCtx.fileUrls.has(material.imageFileId)) {
          return { dto: null, stop: true };
        }
      }
      return {
        dto: {
          _id: material._id,
          name: material.name,
          category: material.category,
          unit: material.unit,
          unitPriceCents: material.unitPriceCents ?? null,
          color: material.color ?? null,
          imageUrl,
        },
      };
    },
  });
}
async function loadPublicResources(
  dtoCtx: PublicDtoCtx,
  eventType: Doc<"eventTypes">,
) {
  return await loadPublicLinkedDocs({
    dtoCtx,
    eventType,
    scanLinks: (limit) =>
      listEventTypeResourceDocs(dtoCtx.ctx, {
        eventTypeId: eventType._id,
        limit,
      }),
    linkKey: (join) => join.resourceId,
    cache: dtoCtx.resources,
    loadDoc: (resourceId) =>
      getResourceById(dtoCtx.ctx, {
        organizationId: eventType.organizationId,
        resourceId,
      }),
    project: (resource) =>
      Promise.resolve({
        dto: {
          _id: resource._id,
          name: resource.name,
          category: resource.category,
          type: resource.type,
          status: resource.status,
          description: resource.description,
        },
      }),
  });
}
async function buildPublicEventTypeDto(
  dtoCtx: PublicDtoCtx,
  eventType: Doc<"eventTypes">,
  visibility: EventTypeVisibility,
  truncated: boolean,
) {
  const priceBookId = eventType.priceBookId;
  let book: Doc<"priceBooks"> | null = null;
  if (priceBookId) {
    if (dtoCtx.books.has(priceBookId)) {
      book = dtoCtx.books.get(priceBookId) ?? null;
    } else if (reserveHydrationReads(dtoCtx, 1)) {
      book = await getPriceBookById(dtoCtx.ctx, {
        organizationId: eventType.organizationId,
        priceBookId,
      });
      dtoCtx.books.set(priceBookId, book);
    }
  }
  let pricing: ReturnType<typeof buildPricingDto> = null;
  if (
    book &&
    book.organizationId === eventType.organizationId &&
    book.status === "active"
  ) {
    let priceRows = dtoCtx.items.get(book._id);
    if (!priceRows) {
      if (dtoCtx.readsLeft < 2) {
        dtoCtx.truncated = true;
        priceRows = [];
      } else {
        const limit = Math.min(MAX_PRICE_ITEMS_HYDRATION, dtoCtx.readsLeft - 1);
        const scan = await listPriceBookRowsPage(dtoCtx.ctx, book._id, limit);
        accountHydrationScan(dtoCtx, scan);
        if (scan.truncated) dtoCtx.truncatedBooks.add(book._id);
        dtoCtx.items.set(book._id, scan.rows);
        priceRows = scan.rows;
      }
    }
    pricing = buildPricingDto(book, priceRows);
  }
  // Sequential hydration keeps the response-wide read budget deterministic.
  const images = await resolveImageUrls(dtoCtx, eventType.imagesStorageIds);
  const samples = await resolveImageUrls(dtoCtx, eventType.sampleStorageIds);
  const materials = await loadPublicMaterials(dtoCtx, eventType);
  const resources = await loadPublicResources(dtoCtx, eventType);
  const pricingUnavailable =
    eventType.priceBookId !== undefined && pricing === null;
  return {
    _id: eventType._id,
    name: eventType.name,
    slug: eventType.slug,
    description: eventType.description,
    durationMinutes: eventType.durationMinutes,
    capacity: eventType.capacity,
    category: eventType.category ?? null,
    tags: eventType.tags ?? [],
    ...(eventType.recurrenceFreq !== undefined && {
      recurrenceFreq: eventType.recurrenceFreq,
    }),
    visibility,
    kind: pricing ? pricing.kind : null,
    status:
      eventType.status === "active" &&
      eventType.availability !== "unavailable" &&
      !pricingUnavailable
        ? "Available"
        : "Unavailable",
    pricing,
    images,
    samples,
    requirements: eventType.requirements ?? [],
    fileTypes: eventType.fileTypes ?? [],
    availableDays: eventType.availableDays ?? [],
    materials,
    resources,
    truncated,
  };
}
async function scanActivePublicTypes(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
) {
  return await listCleanActivePublicEventTypeDocs(ctx, {
    organizationId,
    limit: MAX_PUBLIC_TYPES_SCAN,
  });
}
export async function getPublicOrganization(
  ctx: DbCtx,
  args: { orgSlug?: string },
) {
  const org = await loadActiveOrganization(ctx, args.orgSlug);
  if (!org) return null;
  const scanned = await scanActivePublicTypes(ctx, org._id);
  return {
    name: org.name,
    slug: org.slug,
    description: org.description ?? null,
    websiteUrl: org.websiteUrl ?? null,
    timeZone: org.timeZone,
    publicEventTypeCount: scanned.rows.filter((t) =>
      isModerationVisible(t.moderationStatus),
    ).length,
    truncated: scanned.truncated,
  };
}
export async function listPublicEventTypes(
  ctx: ReadCtx,
  args: {
    orgSlug?: string;
    category?: string;
    tag?: string;
    search?: string;
    limit?: number;
  },
) {
  const category = normalizeFilter(
    args.category,
    "category",
    MAX_CATEGORY_LENGTH,
  );
  const tag = normalizeFilter(args.tag, "tag", MAX_TAG_LENGTH);
  const search = normalizeFilter(args.search, "search", MAX_SEARCH_LENGTH);
  const limit = args.limit ?? DEFAULT_LIST_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
    throw new ConvexError(`limit must be an integer in [1, ${MAX_LIST_LIMIT}]`);
  }
  const org = await loadActiveOrganization(ctx, args.orgSlug);
  if (!org) return [];
  const scanned = await scanActivePublicTypes(ctx, org._id);
  const matches = (t: Doc<"eventTypes">): boolean =>
    isModerationVisible(t.moderationStatus) &&
    (category === undefined ||
      (t.category ?? "").trim().toLowerCase() === category) &&
    (tag === undefined ||
      (t.tags ?? []).some((value) => value.trim().toLowerCase() === tag)) &&
    (search === undefined ||
      t.name.toLowerCase().includes(search) ||
      t.description.toLowerCase().includes(search));
  const visibleSorted = scanned.rows
    .filter(matches)
    .sort(
      (a, b) =>
        compareStrings(a.name, b.name) ||
        compareStrings(a.slug, b.slug) ||
        compareStrings(a._id, b._id),
    );
  const limitTruncated = visibleSorted.length > limit;
  const dtoCtx = createPublicDtoCtx(ctx, org._id);
  return await mapSequential(visibleSorted.slice(0, limit), async (row) => {
    // Per-row hydration truncation does not smear across sibling rows.
    dtoCtx.truncated = false;
    const dto = await buildPublicEventTypeDto(
      dtoCtx,
      row,
      "public",
      scanned.truncated || limitTruncated,
    );
    const priceBookTruncated =
      row.priceBookId !== undefined &&
      dtoCtx.truncatedBooks.has(row.priceBookId);
    dto.truncated =
      scanned.truncated ||
      limitTruncated ||
      dtoCtx.truncated ||
      priceBookTruncated;
    return dto;
  });
}
function isPublishedEventType(
  eventType: Doc<"eventTypes"> | null,
): eventType is Doc<"eventTypes"> & { visibility: EventTypeVisibility } {
  return (
    eventType !== null &&
    eventType.status === "active" &&
    isModerationVisible(eventType.moderationStatus) &&
    (eventType.visibility === "public" || eventType.visibility === "unlisted")
  );
}
export async function getPublicEventType(
  ctx: ReadCtx,
  args: { orgSlug?: string; slug: string },
) {
  const org = await loadActiveOrganization(ctx, args.orgSlug);
  if (!org) return null;
  const eventType = await getEventTypeBySlugRaw(ctx, {
    organizationId: org._id,
    slug: args.slug,
  });
  if (!isPublishedEventType(eventType)) return null;
  const now = Date.now();
  const upcomingScan = await listOccurrenceDocsByTypeWindow(ctx, {
    eventTypeId: eventType._id,
    status: "scheduled",
    rangeStart: now,
    order: "asc",
    limit: MAX_UPCOMING_RETURN,
  });
  const upcomingTruncated = upcomingScan.truncated;
  const upcomingOccurrences = upcomingScan.rows
    .filter((o) => o.organizationId === org._id)
    .map((o) => ({
      _id: o._id,
      startsAt: o.startsAt,
      endsAt: o.endsAt,
      capacity: o.capacity,
      remainingCapacity: Math.max(0, o.capacity - o.registeredCount),
      truncated: upcomingTruncated,
    }));
  const dtoCtx = createPublicDtoCtx(ctx, org._id);
  const dto = await buildPublicEventTypeDto(
    dtoCtx,
    eventType,
    eventType.visibility,
    upcomingTruncated,
  );
  return {
    ...dto,
    upcomingOccurrences,
    truncated: upcomingTruncated || dtoCtx.truncated,
  };
}
function compareOccurrenceRows(
  a: Doc<"occurrences">,
  b: Doc<"occurrences">,
): number {
  return a.startsAt - b.startsAt || compareStrings(a._id, b._id);
}
export async function listPublicOccurrences(
  ctx: DbCtx,
  args: {
    orgSlug?: string;
    eventTypeId?: Id<"eventTypes">;
    eventTypeSlug?: string;
    includeCancelled?: boolean;
    includePast?: boolean;
    limit?: number;
  },
) {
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
  const hasFilter =
    args.eventTypeId !== undefined || args.eventTypeSlug !== undefined;
  let targetEventType: Doc<"eventTypes"> | null = null;
  if (args.eventTypeId !== undefined) {
    targetEventType = await getEventTypeById(ctx, {
      organizationId: org._id,
      eventTypeId: args.eventTypeId,
    });
    if (
      targetEventType &&
      args.eventTypeSlug !== undefined &&
      targetEventType.slug !== args.eventTypeSlug.trim()
    ) {
      targetEventType = null;
    }
  } else if (args.eventTypeSlug !== undefined) {
    const slug = args.eventTypeSlug.trim();
    if (!slug) return [];
    targetEventType = await getEventTypeBySlugRaw(ctx, {
      organizationId: org._id,
      slug,
    });
  }
  if (
    hasFilter &&
    (!isPublishedEventType(targetEventType) ||
      targetEventType.organizationId !== org._id)
  ) {
    return [];
  }
  const now = Date.now();
  const includePast = args.includePast === true;
  const includeCancelled = args.includeCancelled === true;
  let scanTruncated = false;
  const typeCache = new Map<Id<"eventTypes">, Doc<"eventTypes"> | null>();
  if (targetEventType) typeCache.set(targetEventType._id, targetEventType);
  const isPublicOccurrence = async (
    occurrence: Doc<"occurrences">,
  ): Promise<boolean> => {
    if (occurrence.organizationId !== org._id) return false;
    if (targetEventType) return true;
    let eventType = typeCache.get(occurrence.eventTypeId);
    if (eventType === undefined) {
      eventType = await getEventTypeById(ctx, {
        organizationId: org._id,
        eventTypeId: occurrence.eventTypeId,
      });
      typeCache.set(occurrence.eventTypeId, eventType);
    }
    const resolved = eventType ?? null;
    return (
      isPublishedEventType(resolved) &&
      resolved.organizationId === org._id &&
      resolved.visibility === "public"
    );
  };
  const collectVisible = async (
    statuses: OccurrenceStatus[],
    window: "past" | "future",
  ): Promise<Doc<"occurrences">[]> => {
    const visible: Doc<"occurrences">[] = [];
    for (const status of statuses) {
      const order = window === "future" ? "asc" : "desc";
      const range =
        window === "future" ? { rangeStart: now } : { rangeEndExclusive: now };
      const scan = targetEventType
        ? await listOccurrenceDocsByTypeWindow(ctx, {
            eventTypeId: targetEventType._id,
            status,
            order,
            limit: MAX_OCCURRENCE_SCAN,
            ...range,
          })
        : await listOccurrenceDocsByOrgWindow(ctx, {
            organizationId: org._id,
            status,
            order,
            limit: MAX_OCCURRENCE_SCAN,
            ...range,
          });
      if (scan.truncated) scanTruncated = true;
      for (const row of scan.rows) {
        if (await isPublicOccurrence(row)) visible.push(row);
      }
    }
    return visible.sort(compareOccurrenceRows);
  };
  const futureStatuses: OccurrenceStatus[] = ["scheduled"];
  if (includeCancelled) futureStatuses.push("cancelled");
  if (includePast) futureStatuses.push("completed");
  const futureVisibleRows = await collectVisible(futureStatuses, "future");
  let pastVisibleRows: Doc<"occurrences">[] = [];
  if (includePast) {
    const pastStatuses: OccurrenceStatus[] = ["scheduled", "completed"];
    if (includeCancelled) pastStatuses.push("cancelled");
    pastVisibleRows = await collectVisible(pastStatuses, "past");
  }
  const combined = pastVisibleRows
    .concat(futureVisibleRows)
    .sort(compareOccurrenceRows);
  const limitTruncated = combined.length > limit;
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
    selected = selected.slice().sort(compareOccurrenceRows);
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
    truncated: scanTruncated || limitTruncated,
  }));
}
export async function getPublicEventIcal(
  ctx: DbCtx,
  args: { orgSlug?: string; eventTypeSlug?: string },
) {
  const org = await loadActiveOrganization(ctx, args.orgSlug);
  if (!org) throw new ConvexError("Organization not found");
  let singleEventType: Doc<"eventTypes"> | undefined;
  let visibleTypes: Array<Doc<"eventTypes">>;
  let truncated = false;
  if (args.eventTypeSlug !== undefined) {
    const eventType = await getEventTypeBySlugRaw(ctx, {
      organizationId: org._id,
      slug: args.eventTypeSlug,
    });
    if (!isPublishedEventType(eventType)) {
      throw new ConvexError("Event type not found");
    }
    singleEventType = eventType;
    visibleTypes = [eventType];
  } else {
    const scanned = await scanActivePublicTypes(ctx, org._id);
    truncated = scanned.truncated;
    visibleTypes = scanned.rows.filter((t) =>
      isModerationVisible(t.moderationStatus),
    );
  }
  const now = Date.now();
  const horizonEnd = now + ICAL_HORIZON_MS;
  const events: IcalEvent[] = [];
  const typeById = new Map(visibleTypes.map((t) => [t._id, t]));
  const scanWindow = {
    status: "scheduled" as const,
    rangeStart: now,
    rangeEndExclusive: horizonEnd + 1,
    order: "asc" as const,
    limit: ICAL_MAX_SCAN_DOCS,
  };
  const occurrenceScan = singleEventType
    ? await listOccurrenceDocsByTypeWindow(ctx, {
        eventTypeId: singleEventType._id,
        ...scanWindow,
      })
    : await listOccurrenceDocsByOrgWindow(ctx, {
        organizationId: org._id,
        ...scanWindow,
      });
  if (occurrenceScan.truncated) truncated = true;
  for (const occurrence of occurrenceScan.rows) {
    if (occurrence.organizationId !== org._id) continue;
    const eventType = singleEventType ?? typeById.get(occurrence.eventTypeId);
    if (!eventType) continue;
    if (events.length >= ICAL_MAX_TOTAL_EVENTS) {
      truncated = true;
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
  const ics = buildIcalFeed({
    calendarName: singleEventType
      ? `${org.name} - ${singleEventType.name}`
      : org.name,
    dtstamp: now,
    events,
  });
  return {
    filename: singleEventType
      ? `${org.slug}-${singleEventType.slug}.ics`
      : `${org.slug}.ics`,
    ics,
    truncated,
  };
}
