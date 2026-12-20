// Phase 5 publishing & discovery: unauthenticated read-only public views over
// active organizations and published event types/occurrences. All responses
// use strict DTOs — never expose memberships, payments, emails, internal
// config, or private records. Unlisted event types are reachable only by
// direct slug lookup (or an explicit iCal slug request).
import { ConvexError, v } from "convex/values";
import { buildIcalFeed } from "../../shared/ical";
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { publicQuery } from "../lib/authz";

const MAX_SEARCH_LENGTH = 200;
const MAX_CATEGORY_LENGTH = 80;
const MAX_TAG_LENGTH = 40;
const MAX_PUBLIC_TYPES_SCAN = 500;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 100;
const MAX_UPCOMING_SCAN = 200;
const MAX_UPCOMING_RETURN = 50;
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

async function loadActiveOrganizationBySlug(
  ctx: { db: QueryCtx["db"] },
  orgSlug: string,
): Promise<Doc<"organizations"> | null> {
  const slug = orgSlug.trim();
  if (!slug) return null;
  const org = await ctx.db
    .query("organizations")
    .withIndex("by_slug", (q) => q.eq("slug", slug))
    .first();
  if (org?.status !== "active") return null;
  return org;
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function toPublicEventTypeDto(
  eventType: Doc<"eventTypes">,
  visibility: "public" | "unlisted",
) {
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
  };
}

export const getPublicOrganization = publicQuery({
  args: { orgSlug: v.string() },
  handler: async (ctx, args) => {
    const org = await loadActiveOrganizationBySlug(ctx, args.orgSlug);
    if (!org) return null;
    const types = await ctx.db
      .query("eventTypes")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", org._id).eq("status", "active"),
      )
      .take(MAX_PUBLIC_TYPES_SCAN); // bounded count: scans at most 500 active types
    const publicEventTypeCount = types.filter(
      (t) => t.visibility === "public",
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
    orgSlug: v.string(),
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
    const org = await loadActiveOrganizationBySlug(ctx, args.orgSlug);
    if (!org) return [];
    const rows = await ctx.db
      .query("eventTypes")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", org._id).eq("status", "active"),
      )
      .take(MAX_PUBLIC_TYPES_SCAN); // bounded scan (500 active rows) before filtering
    return rows
      .filter((t) => t.visibility === "public")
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
      .map((t) => toPublicEventTypeDto(t, "public"))
      .sort(
        (a, b) =>
          compareStrings(a.name, b.name) ||
          compareStrings(a.slug, b.slug) ||
          compareStrings(a._id, b._id),
      )
      .slice(0, limit);
  },
});

export const getPublicEventType = publicQuery({
  args: { orgSlug: v.string(), slug: v.string() },
  handler: async (ctx, args) => {
    const org = await loadActiveOrganizationBySlug(ctx, args.orgSlug);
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
    return {
      ...toPublicEventTypeDto(
        eventType,
        eventType.visibility === "unlisted" ? "unlisted" : "public",
      ),
      upcomingOccurrences,
    };
  },
});

export const getPublicEventIcal = publicQuery({
  args: {
    orgSlug: v.string(),
    eventTypeSlug: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const org = await loadActiveOrganizationBySlug(ctx, args.orgSlug);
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
      types = rows.filter((t) => t.visibility === "public");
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
