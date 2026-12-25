// Publishing discovery read model: public projection service for active
// organizations and published event types/occurrences. convex/publishing/
// discovery.ts stays a thin publicQuery/validator wrapper.
//
// Projection contract:
// - Every response is an explicit allowlist projection assembled field by
//   field; raw documents are never spread into DTOs. Responses never expose
//   memberships, payments, emails, internal config, moderation metadata, raw
//   storage ids, or private records.
// - Reads are bounded scans with an explicit `truncated` flag. `truncated` is
//   true when any provider scan/hydration cap was reached OR when visible
//   filtered rows exceed the requested `limit` and the listing is sliced. No
//   continuation cursor is exposed: public list endpoints return strict
//   fixed-key array DTOs; callers narrow filters or adjust `limit` within
//   `[1, max]` and inspect `truncated`. Cancelled rows are scanned only when
//   requested so they cannot displace scheduled rows. Future precomputed
//   public projections can replace the loader helpers below without changing
//   the exported DTO shapes or endpoint contracts.
//
// Boundary routing: this read model is a pure projection over provider domain
// service APIs (identity organizations, events event types/occurrences/joins,
// catalog price books/materials/resources, and filesGateway file refs). It
// performs no direct table access.
//
// Index/schema notes:
// - eventTypes public scans use `by_org_status_visibility`; moderationStatus
//   is not indexed, so hidden rows are post-filtered by the caller.
// - organizations default resolution uses `by_status` with a bounded oldest
//   take; occurrences use `by_type_status_start` / `by_org_status_start`.
// - No precomputed public projection tables/indexes exist yet; `truncated`
//   reports when any provider scan cap was reached or when visible list rows
//   were cut by the requested limit.
//
// Moderation visibility uses the strict shared predicate
// `isModerationVisible` (only `clean` is visible; undefined/pending/flagged/
// failed are all hidden).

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
  listEventTypeDocsByOrgStatusVisibilityPage,
  listEventTypeMaterialDocs,
  listEventTypeResourceDocs,
  listOccurrenceDocsByOrgWindow,
  listOccurrenceDocsByTypeWindow,
} from "../../events/service";
import {
  resolveFileRefForStorageId,
  resolveFileRefsForStorageIds,
} from "../../filesGateway/service";
import {
  getActiveOrganizationBySlug,
  getOldestActiveOrganization,
} from "../../identity/service";
import { isModerationVisible } from "../../lib/moderationState";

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

type DbCtx = Pick<QueryCtx, "db">;
type ReadCtx = Pick<QueryCtx, "db" | "storage">;
type OccurrenceStatus = Doc<"occurrences">["status"];
type EventTypeVisibility = "public" | "unlisted";
type EventTypeKind = "WORKSHOP" | "FABRICATION";
type PriceUnitName = NonNullable<Doc<"priceItems">["unitName"]>;
type RecurrenceFrequency = NonNullable<Doc<"eventTypes">["recurrenceFreq"]>;

/** Bounded scan contract: `rows` is capped and `truncated` reports overflow. */
interface BoundedScan<T> {
  rows: T[];
  truncated: boolean;
}

export interface GetPublicOrganizationArgs {
  orgSlug?: string;
}

export interface ListPublicEventTypesArgs {
  orgSlug?: string;
  category?: string;
  tag?: string;
  search?: string;
  limit?: number;
}

export interface GetPublicEventTypeArgs {
  orgSlug?: string;
  slug: string;
}

export interface ListPublicOccurrencesArgs {
  orgSlug?: string;
  eventTypeId?: Id<"eventTypes">;
  eventTypeSlug?: string;
  includeCancelled?: boolean;
  includePast?: boolean;
  limit?: number;
}

export interface GetPublicEventIcalArgs {
  orgSlug?: string;
  eventTypeSlug?: string;
}

export interface PublicOrganizationDto {
  name: string;
  slug: string;
  description: string | null;
  websiteUrl: string | null;
  timeZone: string;
  publicEventTypeCount: number;
  truncated: boolean;
}

export interface PublicPricingBaseDto {
  amountCents?: number;
  setupFeeCents?: number;
  timeRateCents?: number;
  unitName?: PriceUnitName;
}

export interface PublicPricingVariantDto extends PublicPricingBaseDto {
  name: string;
}

export interface PublicPricingItemDto {
  itemId: string;
  kind: EventTypeKind;
  base: PublicPricingBaseDto;
  variants: PublicPricingVariantDto[];
}

export interface PublicPricingDto extends PublicPricingBaseDto {
  priceBookId: Id<"priceBooks">;
  currency: string;
  version: number;
  primaryItemId: string;
  kind: EventTypeKind;
  variants: PublicPricingVariantDto[];
  items: PublicPricingItemDto[];
}

export interface PublicMaterialDto {
  _id: Id<"catalogMaterials">;
  name: string;
  category: string;
  unit: string;
  unitPriceCents: number | null;
  color: string | null;
  imageUrl: string | null;
}

export interface PublicResourceDto {
  _id: Id<"catalogResources">;
  name: string;
  category: string;
  type: string;
  status: Doc<"catalogResources">["status"];
  description: string;
}

export interface PublicEventTypeDto {
  _id: Id<"eventTypes">;
  name: string;
  slug: string;
  description: string;
  durationMinutes: number;
  capacity: number;
  category: string | null;
  tags: string[];
  recurrenceFreq?: RecurrenceFrequency;
  visibility: EventTypeVisibility;
  kind: EventTypeKind | null;
  status: "Available" | "Unavailable";
  pricing: PublicPricingDto | null;
  images: string[];
  samples: string[];
  requirements: string[];
  fileTypes: string[];
  availableDays: number[];
  materials: PublicMaterialDto[];
  resources: PublicResourceDto[];
  /**
   * True when any scan/hydration cap in this response was reached or when
   * visible filtered list rows exceeded the requested limit and were cut.
   */
  truncated: boolean;
}

export interface PublicUpcomingOccurrenceDto {
  _id: Id<"occurrences">;
  startsAt: number;
  endsAt: number;
  capacity: number;
  remainingCapacity: number;
  /** True when the upcoming-occurrence scan cap was reached. */
  truncated: boolean;
}

export interface PublicEventTypeDetailDto extends PublicEventTypeDto {
  upcomingOccurrences: PublicUpcomingOccurrenceDto[];
}

export interface PublicOccurrenceDto {
  _id: Id<"occurrences">;
  eventTypeId: Id<"eventTypes">;
  startsAt: number;
  endsAt: number;
  capacity: number;
  registeredCount: number;
  remainingCapacity: number;
  status: OccurrenceStatus;
  /**
   * True when any occurrence window scan cap was reached or when visible
   * filtered occurrences exceeded the requested limit and were cut.
   */
  truncated: boolean;
}

export interface PublicEventIcalDto {
  filename: string;
  ics: string;
  truncated: boolean;
}

interface PublicEventTypeDtoWithOptionalDetail extends PublicEventTypeDto {
  upcomingOccurrences?: PublicUpcomingOccurrenceDto[];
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

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

async function loadActiveOrganization(
  ctx: DbCtx,
  orgSlug?: string,
): Promise<Doc<"organizations"> | null> {
  if (orgSlug !== undefined) {
    return await getActiveOrganizationBySlug(ctx, orgSlug);
  }
  // Bounded oldest-active lookup instead of scanning every active org.
  return await getOldestActiveOrganization(ctx, MAX_DEFAULT_ORG_SCAN);
}

interface PublicDtoCache {
  books: Map<Id<"priceBooks">, Doc<"priceBooks"> | null>;
  items: Map<Id<"priceBooks">, Doc<"priceItems">[]>;
  materials: Map<Id<"catalogMaterials">, Doc<"catalogMaterials"> | null>;
  resources: Map<Id<"catalogResources">, Doc<"catalogResources"> | null>;
  truncated: boolean;
}

interface PublicDtoCtx {
  ctx: ReadCtx;
  cache: PublicDtoCache;
}

function createPublicDtoCtx(ctx: ReadCtx): PublicDtoCtx {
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

function assignPriceBaseFields(
  target: PublicPricingBaseDto,
  row: Doc<"priceItems"> | null,
): void {
  if (row?.amountCents !== undefined) target.amountCents = row.amountCents;
  if (row?.setupFeeCents !== undefined) {
    target.setupFeeCents = row.setupFeeCents;
  }
  if (row?.timeRateCents !== undefined) {
    target.timeRateCents = row.timeRateCents;
  }
  if (row?.unitName !== undefined) target.unitName = row.unitName;
}

function priceBaseDto(row: Doc<"priceItems"> | null): PublicPricingBaseDto {
  const dto: PublicPricingBaseDto = {};
  assignPriceBaseFields(dto, row);
  return dto;
}

function priceVariantDto(row: Doc<"priceItems">): PublicPricingVariantDto {
  const dto: PublicPricingVariantDto = { name: row.variantName ?? "" };
  assignPriceBaseFields(dto, row);
  return dto;
}

async function getCachedBook(
  dtoCtx: PublicDtoCtx,
  organizationId: Id<"organizations">,
  priceBookId: Id<"priceBooks">,
): Promise<Doc<"priceBooks"> | null> {
  if (dtoCtx.cache.books.has(priceBookId)) {
    return dtoCtx.cache.books.get(priceBookId) ?? null;
  }
  const book = await getPriceBookById(dtoCtx.ctx, {
    organizationId,
    priceBookId,
  });
  dtoCtx.cache.books.set(priceBookId, book);
  return book;
}

async function getCachedPriceItems(
  dtoCtx: PublicDtoCtx,
  priceBookId: Id<"priceBooks">,
): Promise<Doc<"priceItems">[]> {
  const cached = dtoCtx.cache.items.get(priceBookId);
  if (cached) return cached;
  const scan = await listPriceBookRowsPage(
    dtoCtx.ctx,
    priceBookId,
    MAX_PRICE_ITEMS_HYDRATION,
  );
  if (scan.truncated) {
    dtoCtx.cache.truncated = true;
  }
  dtoCtx.cache.items.set(priceBookId, scan.rows);
  return scan.rows;
}

/**
 * Public pricing DTO. The primary base row follows the canonical booking
 * rule: base rows (variantName undefined) ordered by creation time then id —
 * not itemId sorting — so public kind/price matches quote/booking pricing.
 * Inactive books or inconsistent row sets return null (fail closed).
 */
function buildPricingDto(
  book: Doc<"priceBooks">,
  rows: Doc<"priceItems">[],
): PublicPricingDto | null {
  if (book.status !== "active") return null;
  if (!/^[A-Z]{3}$/.test(book.currency)) return null;
  if (rows.length === 0) return null;
  const sorted = rows.slice().sort(comparePriceRowsByCreation);
  const baselineRows = sorted.filter((r) => !r.variantName);
  const primary = baselineRows[0] ?? null;
  if (!primary) return null;
  if (primary.kind !== "flat" && primary.kind !== "time") return null;
  const kind: EventTypeKind =
    primary.kind === "flat" ? "WORKSHOP" : "FABRICATION";

  const groups = new Map<string, Doc<"priceItems">[]>();
  for (const row of sorted) {
    const arr = groups.get(row.itemId) ?? [];
    arr.push(row);
    groups.set(row.itemId, arr);
  }
  const itemIds = Array.from(groups.keys()).sort(compareStrings);
  const items: PublicPricingItemDto[] = [];
  for (const itemId of itemIds) {
    const group = groups.get(itemId) ?? [];
    const bases = group.filter((r) => !r.variantName);
    if (bases.length !== 1) return null;
    const base = bases[0];
    if (!base) return null;
    if (base.kind !== "flat" && base.kind !== "time") return null;
    if (group.some((r) => r.variantName && r.kind !== base.kind)) return null;
    const itemKind: EventTypeKind =
      base.kind === "flat" ? "WORKSHOP" : "FABRICATION";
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

  const pricing: PublicPricingDto = {
    priceBookId: book._id,
    currency: book.currency,
    version: book.version,
    primaryItemId: primary.itemId,
    kind,
    variants,
    items,
  };
  assignPriceBaseFields(pricing, primary);
  return pricing;
}

async function resolveImageUrls(
  ctx: ReadCtx,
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
): Promise<PublicMaterialDto[]> {
  const joinScan = await listEventTypeMaterialDocs(dtoCtx.ctx, {
    eventTypeId: eventType._id,
    limit: MAX_EVENT_TYPE_LINKS_HYDRATION,
  });
  if (joinScan.truncated) {
    dtoCtx.cache.truncated = true;
  }
  const seen = new Set<string>();
  const out: PublicMaterialDto[] = [];
  for (const join of joinScan.rows) {
    if (seen.has(join.materialId)) continue;
    seen.add(join.materialId);
    let material = dtoCtx.cache.materials.get(join.materialId);
    if (material === undefined) {
      material = await getMaterialById(dtoCtx.ctx, {
        organizationId: eventType.organizationId,
        materialId: join.materialId,
      });
      dtoCtx.cache.materials.set(join.materialId, material);
    }
    if (!material || material.organizationId !== eventType.organizationId) {
      continue;
    }
    if (!isModerationVisible(material.moderationStatus)) continue;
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
): Promise<PublicResourceDto[]> {
  const joinScan = await listEventTypeResourceDocs(dtoCtx.ctx, {
    eventTypeId: eventType._id,
    limit: MAX_EVENT_TYPE_LINKS_HYDRATION,
  });
  if (joinScan.truncated) {
    dtoCtx.cache.truncated = true;
  }
  const seen = new Set<string>();
  const out: PublicResourceDto[] = [];
  for (const join of joinScan.rows) {
    if (seen.has(join.resourceId)) continue;
    seen.add(join.resourceId);
    let resource = dtoCtx.cache.resources.get(join.resourceId);
    if (resource === undefined) {
      resource = await getResourceById(dtoCtx.ctx, {
        organizationId: eventType.organizationId,
        resourceId: join.resourceId,
      });
      dtoCtx.cache.resources.set(join.resourceId, resource);
    }
    if (!resource || resource.organizationId !== eventType.organizationId) {
      continue;
    }
    if (!isModerationVisible(resource.moderationStatus)) continue;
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
  visibility: EventTypeVisibility,
  options: { truncated: boolean },
): Promise<PublicEventTypeDto>;
async function buildPublicEventTypeDto(
  dtoCtx: PublicDtoCtx,
  eventType: Doc<"eventTypes">,
  visibility: EventTypeVisibility,
  options: {
    truncated: boolean;
    upcomingOccurrences: PublicUpcomingOccurrenceDto[];
  },
): Promise<PublicEventTypeDetailDto>;
async function buildPublicEventTypeDto(
  dtoCtx: PublicDtoCtx,
  eventType: Doc<"eventTypes">,
  visibility: EventTypeVisibility,
  options: {
    truncated: boolean;
    upcomingOccurrences?: PublicUpcomingOccurrenceDto[];
  },
): Promise<PublicEventTypeDto | PublicEventTypeDetailDto> {
  const book = eventType.priceBookId
    ? await getCachedBook(
        dtoCtx,
        eventType.organizationId,
        eventType.priceBookId,
      )
    : null;
  let pricing: PublicPricingDto | null = null;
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

  const dto: PublicEventTypeDtoWithOptionalDetail = {
    _id: eventType._id,
    name: eventType.name,
    slug: eventType.slug,
    description: eventType.description,
    durationMinutes: eventType.durationMinutes,
    capacity: eventType.capacity,
    category: eventType.category ?? null,
    tags: eventType.tags ?? [],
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
    truncated: options.truncated,
  };
  if (eventType.recurrenceFreq !== undefined) {
    dto.recurrenceFreq = eventType.recurrenceFreq;
  }
  if (options.upcomingOccurrences !== undefined) {
    dto.upcomingOccurrences = options.upcomingOccurrences;
  }
  return dto;
}

async function scanActivePublicTypes(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
): Promise<BoundedScan<Doc<"eventTypes">>> {
  // Keep the overflow look-ahead row so a visible row behind a full page of
  // moderation-hidden public rows is still found; `truncated` stays true.
  const scan = await listEventTypeDocsByOrgStatusVisibilityPage(ctx, {
    organizationId,
    status: "active",
    visibility: "public",
    limit: MAX_PUBLIC_TYPES_SCAN,
  });
  return { rows: scan.rows, truncated: scan.truncated };
}

export async function getPublicOrganization(
  ctx: DbCtx,
  args: GetPublicOrganizationArgs,
): Promise<PublicOrganizationDto | null> {
  const org = await loadActiveOrganization(ctx, args.orgSlug);
  if (!org) return null;
  const scanned = await scanActivePublicTypes(ctx, org._id);
  // Filter-then-count over the full bounded look-ahead set (at most
  // `MAX_PUBLIC_TYPES_SCAN + 1` scanned rows): slicing before filtering would
  // exclude a visible row sitting just past a full page of hidden rows and
  // disagree with `listPublicEventTypes`, which filters the same set first.
  // When `truncated` is set the count is the visible total within that
  // bounded scan window only.
  const publicEventTypeCount = scanned.rows.filter((t) =>
    isModerationVisible(t.moderationStatus),
  ).length;
  return {
    name: org.name,
    slug: org.slug,
    description: org.description ?? null,
    websiteUrl: org.websiteUrl ?? null,
    timeZone: org.timeZone,
    publicEventTypeCount,
    truncated: scanned.truncated,
  };
}

export async function listPublicEventTypes(
  ctx: ReadCtx,
  args: ListPublicEventTypesArgs,
): Promise<PublicEventTypeDto[]> {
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
  const visibleSorted = scanned.rows
    .filter((t) => isModerationVisible(t.moderationStatus))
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
    );
  const limitTruncated = visibleSorted.length > limit;
  const page = visibleSorted.slice(0, limit);
  const dtoCtx = createPublicDtoCtx(ctx);
  const out: PublicEventTypeDto[] = [];
  for (const row of page) {
    out.push(
      await buildPublicEventTypeDto(dtoCtx, row, "public", {
        truncated: scanned.truncated || limitTruncated,
      }),
    );
  }
  const truncated =
    scanned.truncated || limitTruncated || dtoCtx.cache.truncated;
  for (const row of out) {
    row.truncated = truncated;
  }
  return out;
}

export async function getPublicEventType(
  ctx: ReadCtx,
  args: GetPublicEventTypeArgs,
): Promise<PublicEventTypeDetailDto | null> {
  const org = await loadActiveOrganization(ctx, args.orgSlug);
  if (!org) return null;
  const eventType = await getEventTypeBySlugRaw(ctx, {
    organizationId: org._id,
    slug: args.slug,
  });
  if (eventType?.status !== "active") return null;
  if (!isModerationVisible(eventType.moderationStatus)) return null;
  if (
    eventType.visibility !== "public" &&
    eventType.visibility !== "unlisted"
  ) {
    return null;
  }
  const now = Date.now();
  const upcomingScan = await listOccurrenceDocsByTypeWindow(ctx, {
    eventTypeId: eventType._id,
    status: "scheduled",
    rangeStart: now,
    order: "asc",
    limit: MAX_UPCOMING_RETURN,
  });
  const upcomingTruncated = upcomingScan.truncated;
  const upcomingOccurrences: PublicUpcomingOccurrenceDto[] = upcomingScan.rows
    .filter((o) => o.organizationId === org._id)
    .map((o) => ({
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
    {
      truncated: upcomingTruncated,
      upcomingOccurrences,
    },
  );
  dto.truncated = upcomingTruncated || dtoCtx.cache.truncated;
  return dto;
}

async function queryOccurrenceWindow(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    targetEventTypeId?: Id<"eventTypes">;
    status: OccurrenceStatus;
    window: "past" | "future";
    now: number;
  },
): Promise<BoundedScan<Doc<"occurrences">>> {
  const direction = args.window === "future" ? "asc" : "desc";
  const range =
    args.window === "future"
      ? { rangeStart: args.now }
      : { rangeEndExclusive: args.now };
  if (args.targetEventTypeId !== undefined) {
    const scan = await listOccurrenceDocsByTypeWindow(ctx, {
      eventTypeId: args.targetEventTypeId,
      status: args.status,
      order: direction,
      limit: MAX_OCCURRENCE_SCAN,
      ...range,
    });
    return { rows: scan.rows, truncated: scan.truncated };
  }
  const scan = await listOccurrenceDocsByOrgWindow(ctx, {
    organizationId: args.organizationId,
    status: args.status,
    order: direction,
    limit: MAX_OCCURRENCE_SCAN,
    ...range,
  });
  return { rows: scan.rows, truncated: scan.truncated };
}

function compareOccurrenceRows(
  a: Doc<"occurrences">,
  b: Doc<"occurrences">,
): number {
  return a.startsAt - b.startsAt || compareStrings(a._id, b._id);
}

export async function listPublicOccurrences(
  ctx: DbCtx,
  args: ListPublicOccurrencesArgs,
): Promise<PublicOccurrenceDto[]> {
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
  if (hasEventTypeFilter) {
    if (
      !targetEventType ||
      targetEventType.organizationId !== org._id ||
      targetEventType.status !== "active" ||
      !isModerationVisible(targetEventType.moderationStatus) ||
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
  ): Promise<Doc<"occurrences">[]> => {
    const result = await queryOccurrenceWindow(
      ctx,
      targetEventType
        ? {
            organizationId: org._id,
            targetEventTypeId: targetEventType._id,
            status,
            window,
            now,
          }
        : { organizationId: org._id, status, window, now },
    );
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
      eventType = await getEventTypeById(ctx, {
        organizationId: org._id,
        eventTypeId: occurrence.eventTypeId,
      });
      typeCache.set(occurrence.eventTypeId, eventType);
    }
    return (
      !!eventType &&
      eventType.organizationId === org._id &&
      eventType.status === "active" &&
      eventType.visibility === "public" &&
      isModerationVisible(eventType.moderationStatus)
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
  args: GetPublicEventIcalArgs,
): Promise<PublicEventIcalDto> {
  const org = await loadActiveOrganization(ctx, args.orgSlug);
  if (!org) throw new ConvexError("Organization not found");
  let single: Doc<"eventTypes"> | undefined;
  let visibleTypes: Doc<"eventTypes">[] = [];
  let typesTruncated = false;
  if (args.eventTypeSlug !== undefined) {
    const eventType = await getEventTypeBySlugRaw(ctx, {
      organizationId: org._id,
      slug: args.eventTypeSlug,
    });
    if (
      eventType?.status !== "active" ||
      !isModerationVisible(eventType.moderationStatus) ||
      (eventType.visibility !== "public" && eventType.visibility !== "unlisted")
    ) {
      throw new ConvexError("Event type not found");
    }
    single = eventType;
    visibleTypes = [eventType];
  } else {
    const scanned = await scanActivePublicTypes(ctx, org._id);
    typesTruncated = scanned.truncated;
    visibleTypes = scanned.rows.filter((t) =>
      isModerationVisible(t.moderationStatus),
    );
  }
  const now = Date.now();
  const horizonEnd = now + ICAL_HORIZON_MS;
  let scanTruncated = false;
  let eventsTruncated = false;
  const events: IcalEvent[] = [];

  if (single) {
    const occurrenceScan = await listOccurrenceDocsByTypeWindow(ctx, {
      eventTypeId: single._id,
      status: "scheduled",
      rangeStart: now,
      rangeEndExclusive: horizonEnd + 1,
      order: "asc",
      limit: ICAL_MAX_SCAN_DOCS,
    });
    scanTruncated = occurrenceScan.truncated;
    for (const occurrence of occurrenceScan.rows) {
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
    const occurrenceScan = await listOccurrenceDocsByOrgWindow(ctx, {
      organizationId: org._id,
      status: "scheduled",
      rangeStart: now,
      rangeEndExclusive: horizonEnd + 1,
      order: "asc",
      limit: ICAL_MAX_SCAN_DOCS,
    });
    scanTruncated = occurrenceScan.truncated;
    for (const occurrence of occurrenceScan.rows) {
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
}
