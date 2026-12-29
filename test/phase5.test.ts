import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { checkInCodeFor } from "../shared/checkin";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import { resolveTestSubject, setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Phase 5 publishing/registration fixtures create benign event/catalog text;
// text moderation is covered fail-closed in phase7ModerationQueue.test.ts.
enableUnmoderatedTextForTests();

const HOUR = 3600_000;
const DAY = 86_400_000;

function nextMonday9am(offsetMinutes = 480): number {
  const today = startOfDayWithOffset(Date.now(), offsetMinutes);
  const dow = weekdayWithOffset(today, offsetMinutes);
  const diff = (1 - dow + 7) % 7;
  let candidate = today + diff * DAY + 9 * HOUR;
  if (candidate <= Date.now()) candidate += 7 * DAY;
  return candidate;
}

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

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

async function createOrg(
  ctx: Ctx,
  name: string,
  owner: Ctx["tMaker"] = ctx.tMaker,
): Promise<Id<"organizations">> {
  const created = await owner.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function inviteMember(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  email: string,
  role: "member" | "staff",
  _accepter:
    | Ctx["tHarley"]
    | Ctx["tAera"]
    | Ctx["tMaker"]
    | ReturnType<Ctx["t"]["withIdentity"]>,
) {
  // Fixture membership: registration/feedback tests exercise event ops, not
  // Better Auth invitation acceptance.
  await ctx.t.run(async (c) => {
    const profiles = await c.db.query("userProfile").collect();
    const profile = profiles.find(
      (p) => p.email.trim().toLowerCase() === email.trim().toLowerCase(),
    );
    if (!profile) throw new Error(`profile missing for ${email}`);
    const existing = await c.db
      .query("memberships")
      .withIndex("by_org_user", (q) =>
        q.eq("organizationId", organizationId).eq("userProfileId", profile._id),
      )
      .first();
    if (existing) return;
    await c.db.insert("memberships", {
      organizationId,
      userProfileId: profile._id,
      role,
      status: "active",
    });
  });
}

async function createExtraUser(
  ctx: Ctx,
  userId: string,
  name: string,
  email: string,
) {
  await ctx.t.run((c) =>
    c.db.insert("userProfile", {
      userId,
      name,
      email,
      privileges: [],
      accountStatus: "active",
    }),
  );
  return {
    id: await profileIdBySubject(ctx.t, userId),
    t: ctx.t.withIdentity({ subject: userId, name }),
  };
}

async function setupOrgWithMember(ctx: Ctx) {
  const organizationId = await createOrg(ctx, "Phase 5 Lab");
  await inviteMember(
    ctx,
    organizationId,
    "delivered+harley@resend.dev",
    "member",
    ctx.tHarley,
  );
  return organizationId;
}

interface EventOptions {
  slug: string;
  name?: string;
  description?: string;
  capacity?: number;
  visibility?: "public" | "unlisted" | "private";
  category?: string;
  tags?: string[];
  registrationMode?: "open" | "approval";
  firstStart?: number;
}

async function createEvent(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  options: EventOptions,
) {
  const { eventTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: options.name ?? options.slug,
      slug: options.slug,
      description: options.description ?? "Event description",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: options.capacity ?? 5,
      ...(options.visibility !== undefined
        ? { visibility: options.visibility }
        : {}),
      ...(options.category !== undefined ? { category: options.category } : {}),
      ...(options.tags !== undefined ? { tags: options.tags } : {}),
      ...(options.registrationMode !== undefined
        ? { registrationMode: options.registrationMode }
        : {}),
    },
  );
  const firstStart = options.firstStart ?? nextMonday9am();
  const { seriesId } = await ctx.tMaker.mutation(
    api.events.occurrences.createEventSeries,
    {
      organizationId,
      eventTypeId,
      firstStartTime: firstStart,
      firstEndTime: firstStart + HOUR,
    },
  );
  const occurrences = await ctx.tMaker.query(
    api.events.occurrences.listOccurrencesBySeries,
    { organizationId, seriesId },
  );
  const occurrence = occurrences[0];
  if (!occurrence) throw new Error("occurrence missing");
  return { eventTypeId, seriesId, occurrence, occurrences };
}

async function auditActions(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
): Promise<string[]> {
  return t.run(async (ctx) => {
    const rows = await ctx.db
      .query("auditEvents")
      .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
      .collect();
    return rows.map((row) => row.action);
  });
}

async function registrationDoc(
  t: Ctx["t"],
  registrationId: Id<"registrations">,
) {
  return t.run(async (ctx) => ctx.db.get("registrations", registrationId));
}

describe("Phase 5 publishing & discovery", () => {
  test("organization publishing profile: update validation, clearing, public DTO", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx);

    await expect(
      ctx.tMaker.mutation(api.identity.organizations.updateOrganization, {
        organizationId,
        description: "x".repeat(2001),
      }),
    ).rejects.toThrow(/description/);
    await expect(
      ctx.tMaker.mutation(api.identity.organizations.updateOrganization, {
        organizationId,
        websiteUrl: "ftp://example.org",
      }),
    ).rejects.toThrow(/http/);
    await expect(
      ctx.tMaker.mutation(api.identity.organizations.updateOrganization, {
        organizationId,
        websiteUrl: "not a url",
      }),
    ).rejects.toThrow(/valid http/);
    await expect(
      ctx.tMaker.mutation(api.identity.organizations.updateOrganization, {
        organizationId,
        websiteUrl: "https://user:pass@example.org",
      }),
    ).rejects.toThrow(/credentials/);
    await expect(
      ctx.tMaker.mutation(api.identity.organizations.updateOrganization, {
        organizationId,
        websiteUrl: "https://user@example.org",
      }),
    ).rejects.toThrow(/credentials/);
    await expect(
      ctx.tMaker.mutation(api.identity.organizations.updateOrganization, {
        organizationId,
        websiteUrl: "https://example.org/\npath",
      }),
    ).rejects.toThrow(/control/);
    await expect(
      ctx.tHarley.mutation(api.identity.organizations.updateOrganization, {
        organizationId,
        description: "member edit",
      }),
    ).rejects.toThrow(/Forbidden/);

    await ctx.tMaker.mutation(api.identity.organizations.updateOrganization, {
      organizationId,
      description: "  A community workshop  ",
      websiteUrl: " https://example.org/lab ",
    });
    const org = await ctx.tMaker.query(
      api.identity.organizations.getOrganization,
      { organizationId },
    );
    expect(org.description).toBe("A community workshop");
    expect(org.websiteUrl).toBe("https://example.org/lab");
    const mine = await ctx.tMaker.query(
      api.identity.organizations.listMyOrganizations,
      {},
    );
    expect(mine[0]).toMatchObject({
      description: "A community workshop",
      websiteUrl: "https://example.org/lab",
    });

    // Public endpoint works unauthenticated and returns a strict DTO.
    const publicOrg = await ctx.t.query(
      api.publishing.discovery.getPublicOrganization,
      { orgSlug: "phase-5-lab" },
    );
    expect(publicOrg).toEqual({
      name: "Phase 5 Lab",
      slug: "phase-5-lab",
      description: "A community workshop",
      websiteUrl: "https://example.org/lab",
      timeZone: "Asia/Manila",
      publicEventTypeCount: 0,
      truncated: false,
    });
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicOrganization, {
        orgSlug: "missing-org",
      }),
    ).toBeNull();

    // Canonicalized URL output (host lowercased, trailing slash added).
    await ctx.tMaker.mutation(api.identity.organizations.updateOrganization, {
      organizationId,
      websiteUrl: "https://Example.ORG",
    });
    const canonicalOrg = await ctx.tMaker.query(
      api.identity.organizations.getOrganization,
      { organizationId },
    );
    expect(canonicalOrg.websiteUrl).toBe("https://example.org/");

    await createEvent(ctx, organizationId, {
      slug: "public-class",
      name: "Public Class",
      category: "craft",
      tags: ["clay"],
    });
    await createEvent(ctx, organizationId, {
      slug: "unlisted-class",
      name: "Unlisted Class",
      visibility: "unlisted",
    });
    await createEvent(ctx, organizationId, {
      slug: "private-class",
      name: "Private Class",
      visibility: "private",
    });
    const afterTypes = await ctx.t.query(
      api.publishing.discovery.getPublicOrganization,
      { orgSlug: "phase-5-lab" },
    );
    expect(afterTypes?.publicEventTypeCount).toBe(1);

    // Empty strings clear optional fields.
    await ctx.tMaker.mutation(api.identity.organizations.updateOrganization, {
      organizationId,
      description: "",
      websiteUrl: "   ",
    });
    const cleared = await ctx.t.query(
      api.publishing.discovery.getPublicOrganization,
      { orgSlug: "phase-5-lab" },
    );
    expect(cleared?.description).toBeNull();
    expect(cleared?.websiteUrl).toBeNull();

    await ctx.tMaker.mutation(api.identity.organizations.archiveOrganization, {
      organizationId,
    });
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicOrganization, {
        orgSlug: "phase-5-lab",
      }),
    ).toBeNull();
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
        orgSlug: "phase-5-lab",
      }),
    ).toEqual([]);
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicEventType, {
        orgSlug: "phase-5-lab",
        slug: "public-class",
      }),
    ).toBeNull();
    await expect(
      ctx.t.query(api.publishing.discovery.getPublicEventIcal, {
        orgSlug: "phase-5-lab",
      }),
    ).rejects.toThrow(/Organization not found/);
  });

  test("event type category/tags/registrationMode validation and updates", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx);

    await expect(
      ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
        organizationId,
        name: "Bad Tags",
        slug: "bad-tags",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        tags: ["clay", " clay "],
      }),
    ).rejects.toThrow(/Duplicate tag/);
    await expect(
      ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
        organizationId,
        name: "Too Many",
        slug: "too-many",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        tags: Array.from({ length: 21 }, (_, i) => `tag-${i}`),
      }),
    ).rejects.toThrow(/at most 20/);
    await expect(
      ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
        organizationId,
        name: "Long Tag",
        slug: "long-tag",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        tags: ["x".repeat(51)],
      }),
    ).rejects.toThrow(/tag/);
    await expect(
      ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
        organizationId,
        name: "Empty Tag",
        slug: "empty-tag",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        tags: ["  "],
      }),
    ).rejects.toThrow(/empty/);
    await expect(
      ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
        organizationId,
        name: "Long Category",
        slug: "long-category",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        category: "c".repeat(101),
      }),
    ).rejects.toThrow(/category/);

    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Categorised",
        slug: "categorised",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        category: "  Craft  ",
        tags: [" clay ", "3d"],
        registrationMode: "approval",
      },
    );
    const created = await ctx.tMaker.query(api.events.eventTypes.getEventType, {
      organizationId,
      eventTypeId,
    });
    expect(created).toMatchObject({
      category: "Craft",
      tags: ["clay", "3d"],
      registrationMode: "approval",
    });

    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId,
      eventTypeId,
      category: "Digital",
      tags: ["laser"],
      registrationMode: "open",
    });
    const updated = await ctx.tMaker.query(api.events.eventTypes.getEventType, {
      organizationId,
      eventTypeId,
    });
    expect(updated).toMatchObject({
      category: "Digital",
      tags: ["laser"],
      registrationMode: "open",
    });
    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId,
      eventTypeId,
      category: "",
    });
    const cleared = await ctx.tMaker.query(api.events.eventTypes.getEventType, {
      organizationId,
      eventTypeId,
    });
    expect(cleared.category).toBeUndefined();
  });

  test("public discovery: filters, strict DTOs, unlisted/private/archived privacy, ical", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Discovery Lab");
    await ctx.tMaker.mutation(api.identity.organizations.updateOrganization, {
      organizationId,
      description: "Discover us",
      websiteUrl: "https://discovery.example.org",
    });
    const start = nextMonday9am();
    const alpha = await createEvent(ctx, organizationId, {
      slug: "alpha",
      name: "Alpha Pottery",
      description: "Clay workshop for beginners",
      category: "craft",
      tags: ["clay", "beginner"],
      firstStart: start,
    });
    await createEvent(ctx, organizationId, {
      slug: "beta",
      name: "Beta Printing",
      description: "3D printing basics",
      category: "digital",
      tags: ["3d"],
      firstStart: start,
    });
    await createEvent(ctx, organizationId, {
      slug: "unlisted",
      name: "Secret Sale",
      description: "Members only",
      category: "craft",
      visibility: "unlisted",
      firstStart: start,
    });
    await createEvent(ctx, organizationId, {
      slug: "private",
      name: "Private Club",
      description: "Hidden",
      category: "craft",
      visibility: "private",
      firstStart: start,
    });
    const archived = await createEvent(ctx, organizationId, {
      slug: "archived",
      name: "Old Class",
      description: "Archived",
      category: "craft",
      firstStart: start,
    });
    await ctx.tMaker.mutation(api.events.eventTypes.archiveEventType, {
      organizationId,
      eventTypeId: archived.eventTypeId,
    });

    const all = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "discovery-lab" },
    );
    expect(all.map((t) => t.slug)).toEqual(["alpha", "beta"]);
    const first = all[0];
    if (!first) throw new Error("expected first event type");
    expect(Object.keys(first).sort()).toEqual(
      [
        "_id",
        "name",
        "slug",
        "description",
        "durationMinutes",
        "capacity",
        "category",
        "tags",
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
      ].sort(),
    );
    expect(first).toEqual({
      _id: alpha.eventTypeId,
      name: "Alpha Pottery",
      slug: "alpha",
      description: "Clay workshop for beginners",
      durationMinutes: 60,
      capacity: 5,
      category: "craft",
      tags: ["clay", "beginner"],
      visibility: "public",
      kind: null,
      status: "Available",
      pricing: null,
      images: [],
      samples: [],
      requirements: [],
      fileTypes: [],
      availableDays: [],
      materials: [],
      resources: [],
      truncated: false,
    });
    // Public DTO must not leak inventory or internal cost fields.
    expect(first).not.toHaveProperty("costPerUnitCents");
    expect(first).not.toHaveProperty("currentStockMilli");
    expect(JSON.stringify(first)).not.toMatch(
      /costPerUnitCents|currentStockMilli|organizationId|priceBookId/,
    );

    const craft = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "discovery-lab", category: "craft" },
    );
    expect(craft.map((t) => t.slug)).toEqual(["alpha"]);
    const craftUpper = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "discovery-lab", category: "  CRAFT " },
    );
    expect(craftUpper.map((t) => t.slug)).toEqual(["alpha"]);
    const tagged = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "discovery-lab", tag: "3d" },
    );
    expect(tagged.map((t) => t.slug)).toEqual(["beta"]);
    const taggedUpper = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "discovery-lab", tag: " CLAY " },
    );
    expect(taggedUpper.map((t) => t.slug)).toEqual(["alpha"]);
    const searched = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "discovery-lab", search: "CLAY" },
    );
    expect(searched.map((t) => t.slug)).toEqual(["alpha"]);
    const none = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "discovery-lab", category: "digital", tag: "clay" },
    );
    expect(none).toEqual([]);
    await expect(
      ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
        orgSlug: "discovery-lab",
        limit: 0,
      }),
    ).rejects.toThrow(/limit/);
    await expect(
      ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
        orgSlug: "discovery-lab",
        limit: 101,
      }),
    ).rejects.toThrow(/limit/);
    await expect(
      ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
        orgSlug: "discovery-lab",
        limit: 1.5,
      }),
    ).rejects.toThrow(/limit/);
    await expect(
      ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
        orgSlug: "discovery-lab",
        search: "x".repeat(201),
      }),
    ).rejects.toThrow(/search/);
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
    const limited = await ctx.t.query(
      api.publishing.discovery.listPublicEventTypes,
      { orgSlug: "discovery-lab", limit: 1 },
    );
    expect(limited.map((t) => t.slug)).toEqual(["alpha"]);

    const publicDetail = await ctx.t.query(
      api.publishing.discovery.getPublicEventType,
      { orgSlug: "discovery-lab", slug: "alpha" },
    );
    expect(publicDetail?.visibility).toBe("public");
    expect(publicDetail?.upcomingOccurrences).toEqual([
      {
        _id: alpha.occurrence._id,
        startsAt: start,
        endsAt: start + HOUR,
        capacity: 5,
        remainingCapacity: 5,
        truncated: false,
      },
    ]);
    expect(
      Object.keys(publicDetail?.upcomingOccurrences[0] ?? {}).sort(),
    ).toEqual(
      [
        "_id",
        "capacity",
        "endsAt",
        "remainingCapacity",
        "startsAt",
        "truncated",
      ].sort(),
    );
    const unlistedDetail = await ctx.t.query(
      api.publishing.discovery.getPublicEventType,
      { orgSlug: "discovery-lab", slug: "unlisted" },
    );
    expect(unlistedDetail?.visibility).toBe("unlisted");
    expect(unlistedDetail?.name).toBe("Secret Sale");
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicEventType, {
        orgSlug: "discovery-lab",
        slug: "private",
      }),
    ).toBeNull();
    // Private type's description must not leak through error text either.
    expect(JSON.stringify(publicDetail)).not.toMatch(
      /priceBookId|organizationId|createdBy|memberships|email/,
    );
    expect(JSON.stringify(unlistedDetail)).not.toContain(
      /priceBookId|organizationId|createdBy|memberships|email/,
    );

    const feed = await ctx.t.query(
      api.publishing.discovery.getPublicEventIcal,
      { orgSlug: "discovery-lab" },
    );
    expect(feed.filename).toBe("discovery-lab.ics");
    expect(feed.ics.startsWith("BEGIN:VCALENDAR\r\n")).toBe(true);
    expect(feed.ics).toContain("SUMMARY:Alpha Pottery");
    expect(feed.ics).toContain("SUMMARY:Beta Printing");
    expect(feed.ics).toContain("LOCATION:Discovery Lab");
    expect(feed.ics).not.toContain("Secret Sale");
    expect(feed.ics).not.toContain("Private Club");
    expect(feed.ics).not.toContain("Old Class");
    expect(feed.ics.match(/BEGIN:VEVENT/g)?.length).toBe(2);
    const dtstart = new Date(start);
    const pad = (n: number) => String(n).padStart(2, "0");
    const expectedStamp = `${dtstart.getUTCFullYear()}${pad(
      dtstart.getUTCMonth() + 1,
    )}${pad(dtstart.getUTCDate())}T${pad(dtstart.getUTCHours())}${pad(
      dtstart.getUTCMinutes(),
    )}${pad(dtstart.getUTCSeconds())}Z`;
    expect(feed.ics).toContain(`DTSTART:${expectedStamp}`);

    const unlistedFeed = await ctx.t.query(
      api.publishing.discovery.getPublicEventIcal,
      { orgSlug: "discovery-lab", eventTypeSlug: "unlisted" },
    );
    expect(unlistedFeed.filename).toBe("discovery-lab-unlisted.ics");
    expect(unlistedFeed.ics).toContain("SUMMARY:Secret Sale");
    expect(unlistedFeed.ics).not.toContain("Alpha Pottery");
    await expect(
      ctx.t.query(api.publishing.discovery.getPublicEventIcal, {
        orgSlug: "discovery-lab",
        eventTypeSlug: "private",
      }),
    ).rejects.toThrow(/Event type not found/);
    await expect(
      ctx.t.query(api.publishing.discovery.getPublicEventIcal, {
        orgSlug: "discovery-lab",
        eventTypeSlug: "missing",
      }),
    ).rejects.toThrow(/Event type not found/);
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicEventType, {
        orgSlug: "discovery-lab",
        slug: "archived",
      }),
    ).toBeNull();
    await expect(
      ctx.t.query(api.publishing.discovery.getPublicEventIcal, {
        orgSlug: "discovery-lab",
        eventTypeSlug: "archived",
      }),
    ).rejects.toThrow(/Event type not found/);

    // Upcoming occurrences expose remainingCapacity and exclude cancelled rows.
    const beforeRegistration = await ctx.t.query(
      api.publishing.discovery.getPublicEventType,
      { orgSlug: "discovery-lab", slug: "alpha" },
    );
    expect(beforeRegistration?.upcomingOccurrences[0]?.remainingCapacity).toBe(
      5,
    );
    await ctx.tMaker.mutation(api.events.registrations.registerForOccurrence, {
      organizationId,
      occurrenceId: alpha.occurrence._id,
    });
    const afterRegistration = await ctx.t.query(
      api.publishing.discovery.getPublicEventType,
      { orgSlug: "discovery-lab", slug: "alpha" },
    );
    expect(afterRegistration?.upcomingOccurrences[0]?.remainingCapacity).toBe(
      4,
    );
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId: alpha.occurrence._id,
    });
    const afterCancel = await ctx.t.query(
      api.publishing.discovery.getPublicEventType,
      { orgSlug: "discovery-lab", slug: "alpha" },
    );
    expect(afterCancel?.upcomingOccurrences).toEqual([]);

    // Archived org is fully hidden from discovery and ical.
    const archivedOrgId = await createOrg(ctx, "Archived Discovery");
    await createEvent(ctx, archivedOrgId, {
      slug: "hidden",
      name: "Hidden Event",
    });
    await ctx.tMaker.mutation(api.identity.organizations.archiveOrganization, {
      organizationId: archivedOrgId,
    });
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicOrganization, {
        orgSlug: "archived-discovery",
      }),
    ).toBeNull();
    expect(
      await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
        orgSlug: "archived-discovery",
      }),
    ).toEqual([]);
    expect(
      await ctx.t.query(api.publishing.discovery.getPublicEventType, {
        orgSlug: "archived-discovery",
        slug: "hidden",
      }),
    ).toBeNull();
    await expect(
      ctx.t.query(api.publishing.discovery.getPublicEventIcal, {
        orgSlug: "archived-discovery",
      }),
    ).rejects.toThrow(/Organization not found/);
  });
});

describe("Phase 5 registration ops", () => {
  test("approval mode: pendingApproval holds no seat; approve/reject/cancel transitions + authz", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx);
    const dana = await createExtraUser(
      ctx,
      "4",
      "Dana",
      "delivered+dana@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+dana@resend.dev",
      "member",
      dana.t,
    );
    const sofia = await createExtraUser(
      ctx,
      "6",
      "Sofia",
      "delivered+sofia@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+sofia@resend.dev",
      "staff",
      sofia.t,
    );
    const { eventTypeId, seriesId, occurrence } = await createEvent(
      ctx,
      organizationId,
      {
        slug: "approval-class",
        name: "Approval Class",
        capacity: 1,
        registrationMode: "approval",
      },
    );

    const harleyReg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
    expect(harleyReg.status).toBe("pendingApproval");
    const makerReg = await ctx.tMaker.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
    expect(makerReg.status).toBe("pendingApproval");
    await expect(
      ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
        organizationId,
        occurrenceId: occurrence._id,
      }),
    ).rejects.toThrow(/already has an active registration/);

    const beforeApprove = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId },
    );
    expect(beforeApprove[0]?.registeredCount).toBe(0);
    expect(beforeApprove[0]?.remainingCapacity).toBe(1);

    await expect(
      ctx.tHarley.mutation(api.events.registrations.approveRegistration, {
        organizationId,
        registrationId: harleyReg.registrationId,
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tHarley.mutation(api.events.registrations.rejectRegistration, {
        organizationId,
        registrationId: harleyReg.registrationId,
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tAera.mutation(api.events.registrations.approveRegistration, {
        organizationId,
        registrationId: harleyReg.registrationId,
      }),
    ).rejects.toThrow(/Not a member/);

    const approved = await ctx.tMaker.mutation(
      api.events.registrations.approveRegistration,
      { organizationId, registrationId: harleyReg.registrationId },
    );
    expect(approved.status).toBe("registered");
    // Self-approval is rejected even for staff-tier actors.
    await expect(
      ctx.tMaker.mutation(api.events.registrations.approveRegistration, {
        organizationId,
        registrationId: makerReg.registrationId,
      }),
    ).rejects.toThrow(/You cannot approve your own registration/);
    const second = await sofia.t.mutation(
      api.events.registrations.approveRegistration,
      { organizationId, registrationId: makerReg.registrationId },
    );
    expect(second.status).toBe("waitlisted");
    const afterApprove = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId },
    );
    expect(afterApprove[0]?.registeredCount).toBe(1);
    await expect(
      ctx.tMaker.mutation(api.events.registrations.approveRegistration, {
        organizationId,
        registrationId: makerReg.registrationId,
      }),
    ).rejects.toThrow(/Cannot approve/);
    await expect(
      ctx.tMaker.mutation(api.events.registrations.rejectRegistration, {
        organizationId,
        registrationId: makerReg.registrationId,
      }),
    ).rejects.toThrow(/Cannot reject/);

    // Pending approval can be rejected by staff.
    const danaReg = await dana.t.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
    expect(danaReg.status).toBe("pendingApproval");
    const rejected = await ctx.tMaker.mutation(
      api.events.registrations.rejectRegistration,
      { organizationId, registrationId: danaReg.registrationId },
    );
    expect(rejected.status).toBe("cancelled");
    await expect(
      ctx.tMaker.mutation(api.events.registrations.rejectRegistration, {
        organizationId,
        registrationId: danaReg.registrationId,
      }),
    ).rejects.toThrow(/Cannot reject/);

    // Pending approval can be cancelled with no seat side effects.
    const danaAgain = await dana.t.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
    const cancelledPending = await dana.t.mutation(
      api.events.registrations.cancelRegistration,
      { organizationId, registrationId: danaAgain.registrationId },
    );
    expect(cancelledPending.promotedRegistrationId).toBeNull();
    const afterCancelPending = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId },
    );
    expect(afterCancelPending[0]?.registeredCount).toBe(1);

    // Cancelling the seated registration does not auto-promote waitlisted
    // rows while the event type is in approval mode.
    const cancelledSeat = await ctx.tHarley.mutation(
      api.events.registrations.cancelRegistration,
      { organizationId, registrationId: harleyReg.registrationId },
    );
    expect(cancelledSeat.promotedRegistrationId).toBeNull();
    expect(
      (await registrationDoc(ctx.t, makerReg.registrationId))?.status,
    ).toBe("waitlisted");
    const afterPromotion = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId },
    );
    expect(afterPromotion[0]?.registeredCount).toBe(0);

    const actions = await auditActions(ctx.t, organizationId);
    expect(actions).toContain("registration.approved");
    expect(actions).toContain("registration.rejected");
    expect(actions).toContain("registration.pendingApproval");

    // Cross-org isolation: passing another org id fails org-scoped lookup.
    const otherOrg = await createOrg(ctx, "Other Approval Org");
    await expect(
      ctx.tMaker.mutation(api.events.registrations.approveRegistration, {
        organizationId: otherOrg,
        registrationId: danaReg.registrationId,
      }),
    ).rejects.toThrow(/not found in this organization/);

    // Approval mode can be switched back to open on the event type.
    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId,
      eventTypeId,
      registrationMode: "open",
    });
    const updatedType = await ctx.tMaker.query(
      api.events.eventTypes.getEventType,
      { organizationId, eventTypeId },
    );
    expect(updatedType.registrationMode).toBe("open");
  });

  test("approveRegistration guards: started occurrence and archived event type", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx);

    const started = await createEvent(ctx, organizationId, {
      slug: "approval-started",
      capacity: 2,
      registrationMode: "approval",
    });
    const startedReg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: started.occurrence._id },
    );
    expect(startedReg.status).toBe("pendingApproval");
    await ctx.t.run(async (c) => {
      await c.db.patch("occurrences", started.occurrence._id, {
        startsAt: Date.now() - 1000,
      });
    });
    await expect(
      ctx.tMaker.mutation(api.events.registrations.approveRegistration, {
        organizationId,
        registrationId: startedReg.registrationId,
      }),
    ).rejects.toThrow(/already started/);

    const archived = await createEvent(ctx, organizationId, {
      slug: "approval-archived",
      capacity: 2,
      registrationMode: "approval",
    });
    const archivedReg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: archived.occurrence._id },
    );
    expect(archivedReg.status).toBe("pendingApproval");
    await ctx.t.run(async (c) => {
      await c.db.patch("eventTypes", archived.eventTypeId, {
        status: "archived",
      });
    });
    await expect(
      ctx.tMaker.mutation(api.events.registrations.approveRegistration, {
        organizationId,
        registrationId: archivedReg.registrationId,
      }),
    ).rejects.toThrow(/archived/);
  });

  test("approval-mode event booking: booking approval approves linked registration; full occurrence rolls back", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx);
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const dana = await createExtraUser(
      ctx,
      "4",
      "Dana",
      "delivered+dana@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+dana@resend.dev",
      "member",
      dana.t,
    );
    const { eventTypeId, seriesId, occurrence } = await createEvent(
      ctx,
      organizationId,
      {
        slug: "booking-approval",
        capacity: 1,
        registrationMode: "approval",
      },
    );

    const harleyBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        occurrenceId: occurrence._id,
        title: "Approval seat",
        description: "x",
        lines: [],
      },
    );
    expect(harleyBooking.registrationStatus).toBe("pendingApproval");
    const approved = await ctx.tMaker.mutation(
      api.bookings.bookings.transitionBookingStatus,
      { organizationId, bookingId: harleyBooking.bookingId, to: "approved" },
    );
    expect(approved.registrationStatus).toBe("registered");
    const regsAfterApprove = await ctx.tMaker.query(
      api.events.registrations.listRegistrationsForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
    expect(
      regsAfterApprove.find((r) => r.participantProfileId === harleyId)?.status,
    ).toBe("registered");

    // Second participant books the same capacity-1 occurrence: approving
    // their booking fails the seat gate (registration would be waitlisted)
    // and the whole transition rolls back without corrupting state.
    const danaBooking = await dana.t.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId,
        kind: "event",
        eventTypeId,
        occurrenceId: occurrence._id,
        title: "Approval seat 2",
        description: "x",
        lines: [],
      },
    );
    expect(danaBooking.registrationStatus).toBe("pendingApproval");
    await expect(
      ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId,
        bookingId: danaBooking.bookingId,
        to: "approved",
      }),
    ).rejects.toThrow(/does not hold a seat/);
    const danaBookingAfter = await ctx.tMaker.query(
      api.bookings.bookings.getBooking,
      { organizationId, bookingId: danaBooking.bookingId },
    );
    expect(danaBookingAfter.status).toBe("pending");
    const regsAfterFailure = await ctx.tMaker.query(
      api.events.registrations.listRegistrationsForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
    expect(
      regsAfterFailure.find((r) => r.participantProfileId === dana.id)?.status,
    ).toBe("pendingApproval");
    const occsAfterFailure = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId },
    );
    expect(occsAfterFailure[0]?.registeredCount).toBe(1);
  });

  test("checkInCode derivation + checkInByCode staff flow and guards", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx);
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const { occurrence } = await createEvent(ctx, organizationId, {
      slug: "open-class",
      name: "Open Class",
      capacity: 2,
    });
    const reg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
    expect(reg.status).toBe("registered");
    const doc = await registrationDoc(ctx.t, reg.registrationId);
    const expectedCode = checkInCodeFor(reg.registrationId, harleyId);
    expect(doc?.checkInCode).toBe(expectedCode);
    expect(expectedCode).toMatch(/^[0-9a-f]{16}$/);

    await expect(
      ctx.tHarley.mutation(api.events.registrations.checkInByCode, {
        organizationId,
        code: expectedCode,
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tMaker.mutation(api.events.registrations.checkInByCode, {
        organizationId,
        code: "",
      }),
    ).rejects.toThrow(/required/);
    await expect(
      ctx.tMaker.mutation(api.events.registrations.checkInByCode, {
        organizationId,
        code: "0000000000000000",
      }),
    ).rejects.toThrow(/not found/);

    const checked = await ctx.tMaker.mutation(
      api.events.registrations.checkInByCode,
      { organizationId, code: expectedCode },
    );
    expect(checked).toEqual({
      registrationId: reg.registrationId,
      occurrenceId: occurrence._id,
    });
    const after = await ctx.tMaker.query(
      api.events.registrations.listRegistrationsForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
    expect(after.find((r) => r._id === reg.registrationId)?.status).toBe(
      "checkedIn",
    );
    await expect(
      ctx.tMaker.mutation(api.events.registrations.checkInByCode, {
        organizationId,
        code: expectedCode,
      }),
    ).rejects.toThrow(/Cannot move registration from checkedIn to checkedIn/);

    // Cancelled registration code gives a status-specific error.
    const makerReg = await ctx.tMaker.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
    const makerCode = (await registrationDoc(ctx.t, makerReg.registrationId))
      ?.checkInCode;
    if (!makerCode) throw new Error("maker code missing");
    await ctx.tMaker.mutation(api.events.registrations.cancelRegistration, {
      organizationId,
      registrationId: makerReg.registrationId,
    });
    await expect(
      ctx.tMaker.mutation(api.events.registrations.checkInByCode, {
        organizationId,
        code: makerCode,
      }),
    ).rejects.toThrow(/Cannot move registration from cancelled to checkedIn/);

    // Org-scoped lookup: same code in another org is not found.
    const otherOrg = await createOrg(ctx, "Other Checkin Org");
    await expect(
      ctx.tMaker.mutation(api.events.registrations.checkInByCode, {
        organizationId: otherOrg,
        code: expectedCode,
      }),
    ).rejects.toThrow(/not found/);
    expect(await auditActions(ctx.t, organizationId)).toContain(
      "registration.checkedIn",
    );
  });

  test("transferRegistration: ownership/staff authz, code rotation, target guards, statuses", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx);
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const dana = await createExtraUser(
      ctx,
      "4",
      "Dana",
      "delivered+dana@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+dana@resend.dev",
      "member",
      dana.t,
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+aera@resend.dev",
      "member",
      ctx.tAera,
    );
    const eve = await createExtraUser(
      ctx,
      "5",
      "Eve",
      "delivered+eve@resend.dev",
    );
    const sofia = await createExtraUser(
      ctx,
      "6",
      "Sofia",
      "delivered+sofia@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+sofia@resend.dev",
      "staff",
      sofia.t,
    );

    const { occurrence, seriesId } = await createEvent(ctx, organizationId, {
      slug: "transfer-class",
      name: "Transfer Class",
      capacity: 5,
    });
    const reg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
    const original = await registrationDoc(ctx.t, reg.registrationId);
    const oldCode = original?.checkInCode;
    if (!oldCode) throw new Error("original code missing");
    expect(oldCode).toBe(checkInCodeFor(reg.registrationId, harleyId));

    // Ordinary member (not participant, not staff) cannot transfer.
    await expect(
      dana.t.mutation(api.events.registrations.transferRegistration, {
        organizationId,
        registrationId: reg.registrationId,
        targetProfileId: ctx.makerId,
      }),
    ).rejects.toThrow(/Forbidden/);
    await expect(
      ctx.tHarley.mutation(api.events.registrations.transferRegistration, {
        organizationId,
        registrationId: reg.registrationId,
        targetProfileId: harleyId,
      }),
    ).rejects.toThrow(/already the participant/);
    await expect(
      ctx.tHarley.mutation(api.events.registrations.transferRegistration, {
        organizationId,
        registrationId: reg.registrationId,
        targetProfileId: eve.id,
      }),
    ).rejects.toThrow(/Target is not eligible for this transfer/);

    const transferred = await ctx.tHarley.mutation(
      api.events.registrations.transferRegistration,
      {
        organizationId,
        registrationId: reg.registrationId,
        targetProfileId: dana.id,
      },
    );
    expect(transferred.status).toBe("registered");
    const moved = await registrationDoc(ctx.t, reg.registrationId);
    expect(moved?.participantProfileId).toBe(dana.id);
    expect(moved?.checkInCode).toBe(
      checkInCodeFor(reg.registrationId, dana.id),
    );
    expect(moved?.checkInCode).not.toBe(oldCode);
    expect(moved?.status).toBe("registered");
    const occAfter = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId },
    );
    expect(occAfter[0]?.registeredCount).toBe(1);

    await expect(
      dana.t.mutation(api.events.registrations.transferRegistration, {
        organizationId,
        registrationId: reg.registrationId,
        targetProfileId: dana.id,
      }),
    ).rejects.toThrow(/already the participant/);

    // Target already has an active registration.
    const makerReg = await ctx.tMaker.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
    await expect(
      ctx.tMaker.mutation(api.events.registrations.transferRegistration, {
        organizationId,
        registrationId: makerReg.registrationId,
        targetProfileId: dana.id,
      }),
    ).rejects.toThrow(/Target is not eligible for this transfer/);

    // Suspended profile target.
    await ctx.t.run(async (c) => {
      await c.db.patch("userProfile", dana.id, { accountStatus: "suspended" });
    });
    await expect(
      sofia.t.mutation(api.events.registrations.transferRegistration, {
        organizationId,
        registrationId: makerReg.registrationId,
        targetProfileId: dana.id,
      }),
    ).rejects.toThrow(/Target is not eligible for this transfer/);
    await ctx.t.run(async (c) => {
      await c.db.patch("userProfile", dana.id, { accountStatus: "active" });
    });

    // Suspended membership target.
    await ctx.tMaker.mutation(api.identity.memberships.suspendMember, {
      organizationId,
      membershipId: await ctx.t.run(async (c) => {
        const m = await c.db
          .query("memberships")
          .withIndex("by_org_user", (q) =>
            q.eq("organizationId", organizationId).eq("userProfileId", dana.id),
          )
          .first();
        if (!m) throw new Error("dana membership missing");
        return m._id;
      }),
    });
    await expect(
      ctx.tMaker.mutation(api.events.registrations.transferRegistration, {
        organizationId,
        registrationId: makerReg.registrationId,
        targetProfileId: dana.id,
      }),
    ).rejects.toThrow(/Target is not eligible for this transfer/);
    await ctx.t.run(async (c) => {
      const m = await c.db
        .query("memberships")
        .withIndex("by_org_user", (q) =>
          q.eq("organizationId", organizationId).eq("userProfileId", dana.id),
        )
        .first();
      if (!m) throw new Error("dana membership missing");
      await c.db.patch("memberships", m._id, { status: "active" });
    });

    // Cancelled status cannot transfer.
    await ctx.tMaker.mutation(api.events.registrations.cancelRegistration, {
      organizationId,
      registrationId: makerReg.registrationId,
    });
    await expect(
      ctx.tMaker.mutation(api.events.registrations.transferRegistration, {
        organizationId,
        registrationId: makerReg.registrationId,
        targetProfileId: eve.id,
      }),
    ).rejects.toThrow(/Cannot transfer/);

    // Checked-in status cannot transfer.
    const second = await createEvent(ctx, organizationId, {
      slug: "transfer-checked-in",
      name: "Transfer Checked In",
      capacity: 5,
    });
    const checkedReg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: second.occurrence._id },
    );
    await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
      organizationId,
      registrationId: checkedReg.registrationId,
    });
    await expect(
      ctx.tMaker.mutation(api.events.registrations.transferRegistration, {
        organizationId,
        registrationId: checkedReg.registrationId,
        targetProfileId: dana.id,
      }),
    ).rejects.toThrow(/Cannot transfer/);

    // Waitlisted transfer stays waitlisted and rotates code.
    const waitlistEvent = await createEvent(ctx, organizationId, {
      slug: "transfer-waitlist",
      name: "Transfer Waitlist",
      capacity: 1,
    });
    await ctx.tHarley.mutation(api.events.registrations.registerForOccurrence, {
      organizationId,
      occurrenceId: waitlistEvent.occurrence._id,
    });
    const waitReg = await dana.t.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: waitlistEvent.occurrence._id },
    );
    expect(waitReg.status).toBe("waitlisted");
    const waitCodeBefore = (
      await registrationDoc(ctx.t, waitReg.registrationId)
    )?.checkInCode;
    const waitMoved = await dana.t.mutation(
      api.events.registrations.transferRegistration,
      {
        organizationId,
        registrationId: waitReg.registrationId,
        targetProfileId: ctx.makerId,
      },
    );
    expect(waitMoved.status).toBe("waitlisted");
    expect(
      (await registrationDoc(ctx.t, waitReg.registrationId))?.checkInCode,
    ).not.toBe(waitCodeBefore);

    // PendingApproval transfer is allowed and keeps status.
    const pendingEvent = await createEvent(ctx, organizationId, {
      slug: "transfer-pending",
      name: "Transfer Pending",
      capacity: 3,
      registrationMode: "approval",
    });
    const pendingReg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: pendingEvent.occurrence._id },
    );
    expect(pendingReg.status).toBe("pendingApproval");
    const pendingMoved = await ctx.tHarley.mutation(
      api.events.registrations.transferRegistration,
      {
        organizationId,
        registrationId: pendingReg.registrationId,
        targetProfileId: dana.id,
      },
    );
    expect(pendingMoved.status).toBe("pendingApproval");
    expect(
      (await registrationDoc(ctx.t, pendingReg.registrationId))
        ?.participantProfileId,
    ).toBe(dana.id);

    // Private event: non-staff participant owner cannot transfer; staff can.
    const privateEvent = await createEvent(ctx, organizationId, {
      slug: "transfer-private",
      name: "Transfer Private",
      capacity: 5,
      visibility: "private",
    });
    const privateRegId = await ctx.t.run(async (c) => {
      const id = await c.db.insert("registrations", {
        organizationId,
        occurrenceId: privateEvent.occurrence._id,
        eventTypeId: privateEvent.eventTypeId,
        participantProfileId: harleyId,
        status: "registered",
      });
      await c.db.patch("registrations", id, {
        checkInCode: checkInCodeFor(id, harleyId),
      });
      return id;
    });
    await expect(
      ctx.tHarley.mutation(api.events.registrations.transferRegistration, {
        organizationId,
        registrationId: privateRegId,
        targetProfileId: dana.id,
      }),
    ).rejects.toThrow(/private/);
    const privateMoved = await sofia.t.mutation(
      api.events.registrations.transferRegistration,
      {
        organizationId,
        registrationId: privateRegId,
        targetProfileId: dana.id,
      },
    );
    expect(privateMoved.status).toBe("registered");

    // Cancelled occurrence cannot transfer.
    const cancelledOccEvent = await createEvent(ctx, organizationId, {
      slug: "transfer-cancelled-occ",
      name: "Transfer Cancelled Occ",
      capacity: 5,
    });
    const cancelledOccReg = await dana.t.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: cancelledOccEvent.occurrence._id },
    );
    await ctx.t.run(async (c) => {
      await c.db.patch("occurrences", cancelledOccEvent.occurrence._id, {
        status: "cancelled",
      });
    });
    await expect(
      dana.t.mutation(api.events.registrations.transferRegistration, {
        organizationId,
        registrationId: cancelledOccReg.registrationId,
        targetProfileId: ctx.makerId,
      }),
    ).rejects.toThrow(/not open for transfer/);

    // Archived event type cannot transfer.
    const archivedTypeEvent = await createEvent(ctx, organizationId, {
      slug: "transfer-archived-type",
      name: "Transfer Archived Type",
      capacity: 5,
    });
    const archivedTypeReg = await dana.t.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: archivedTypeEvent.occurrence._id },
    );
    await ctx.t.run(async (c) => {
      await c.db.patch("eventTypes", archivedTypeEvent.eventTypeId, {
        status: "archived",
      });
    });
    await expect(
      dana.t.mutation(api.events.registrations.transferRegistration, {
        organizationId,
        registrationId: archivedTypeReg.registrationId,
        targetProfileId: ctx.makerId,
      }),
    ).rejects.toThrow(/archived/);

    const actions = await auditActions(ctx.t, organizationId);
    expect(actions).toContain("registration.transferred");

    // Platform-admin org member is allowed on transfer despite member role.
    const adminEvent = await createEvent(ctx, organizationId, {
      slug: "transfer-platform-admin",
      name: "Transfer Platform Admin",
      capacity: 5,
    });
    const adminReg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: adminEvent.occurrence._id },
    );
    const adminMoved = await ctx.tAera.mutation(
      api.events.registrations.transferRegistration,
      {
        organizationId,
        registrationId: adminReg.registrationId,
        targetProfileId: dana.id,
      },
    );
    expect(adminMoved.status).toBe("registered");

    // Cross-org isolation.
    const otherOrg = await createOrg(ctx, "Other Transfer Org");
    await expect(
      ctx.tMaker.mutation(api.events.registrations.transferRegistration, {
        organizationId: otherOrg,
        registrationId: reg.registrationId,
        targetProfileId: dana.id,
      }),
    ).rejects.toThrow(/not found in this organization/);
  });

  test("archiveEventType preserves attended rows and sets registeredCount cache to attended count", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx);
    const dana = await createExtraUser(
      ctx,
      "4",
      "Dana",
      "delivered+dana@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+dana@resend.dev",
      "member",
      dana.t,
    );
    const { eventTypeId, seriesId, occurrence } = await createEvent(
      ctx,
      organizationId,
      { slug: "archive-attended", capacity: 1 },
    );
    const attendedReg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
    await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
      organizationId,
      registrationId: attendedReg.registrationId,
    });
    await ctx.tMaker.mutation(
      api.events.registrations.markAttendedRegistration,
      { organizationId, registrationId: attendedReg.registrationId },
    );
    const waitlistedReg = await dana.t.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
    expect(waitlistedReg.status).toBe("waitlisted");

    await ctx.tMaker.mutation(api.events.eventTypes.archiveEventType, {
      organizationId,
      eventTypeId,
    });
    const occs = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId },
    );
    expect(occs[0]?.status).toBe("cancelled");
    expect(occs[0]?.registeredCount).toBe(1);
    expect(
      (await registrationDoc(ctx.t, attendedReg.registrationId))?.status,
    ).toBe("attended");
    expect(
      (await registrationDoc(ctx.t, waitlistedReg.registrationId))?.status,
    ).toBe("cancelled");
  });

  test("recountAndPromote skips auto-promotion in approval mode", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx);
    const { eventTypeId, seriesId, occurrence } = await createEvent(
      ctx,
      organizationId,
      { slug: "approval-waitlist", capacity: 1 },
    );
    const seatedReg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
    expect(seatedReg.status).toBe("registered");
    const waitReg = await ctx.tMaker.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
    expect(waitReg.status).toBe("waitlisted");

    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId,
      eventTypeId,
      registrationMode: "approval",
    });
    const cancelled = await ctx.tHarley.mutation(
      api.events.registrations.cancelRegistration,
      { organizationId, registrationId: seatedReg.registrationId },
    );
    expect(cancelled.promotedRegistrationId).toBeNull();
    expect((await registrationDoc(ctx.t, waitReg.registrationId))?.status).toBe(
      "waitlisted",
    );
    const occs = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId },
    );
    expect(occs[0]?.registeredCount).toBe(0);
  });

  test("pendingApproval cascades: cancel/complete occurrence and archive event type", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx);

    const cancelEvent = await createEvent(ctx, organizationId, {
      slug: "pending-cancel",
      capacity: 3,
      registrationMode: "approval",
    });
    const cancelReg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: cancelEvent.occurrence._id },
    );
    expect(cancelReg.status).toBe("pendingApproval");
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId: cancelEvent.occurrence._id,
    });
    expect(
      (await registrationDoc(ctx.t, cancelReg.registrationId))?.status,
    ).toBe("cancelled");
    const cancelledOccs = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId: cancelEvent.seriesId },
    );
    expect(cancelledOccs[0]?.status).toBe("cancelled");
    expect(cancelledOccs[0]?.registeredCount).toBe(0);

    const completeEvent = await createEvent(ctx, organizationId, {
      slug: "pending-complete",
      capacity: 3,
      registrationMode: "approval",
    });
    const completeReg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: completeEvent.occurrence._id },
    );
    expect(completeReg.status).toBe("pendingApproval");
    await ctx.tMaker.mutation(api.events.occurrences.completeOccurrence, {
      organizationId,
      occurrenceId: completeEvent.occurrence._id,
    });
    expect(
      (await registrationDoc(ctx.t, completeReg.registrationId))?.status,
    ).toBe("cancelled");
    const completedOccs = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId: completeEvent.seriesId },
    );
    expect(completedOccs[0]?.status).toBe("completed");
    expect(completedOccs[0]?.registeredCount).toBe(0);

    const archiveEvent = await createEvent(ctx, organizationId, {
      slug: "pending-archive",
      capacity: 3,
      registrationMode: "approval",
    });
    const archiveReg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: archiveEvent.occurrence._id },
    );
    expect(archiveReg.status).toBe("pendingApproval");
    await ctx.tMaker.mutation(api.events.eventTypes.archiveEventType, {
      organizationId,
      eventTypeId: archiveEvent.eventTypeId,
    });
    expect(
      (await registrationDoc(ctx.t, archiveReg.registrationId))?.status,
    ).toBe("cancelled");
    const archivedOccs = await ctx.tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId: archiveEvent.seriesId },
    );
    expect(archivedOccs[0]?.status).toBe("cancelled");
    expect(archivedOccs[0]?.registeredCount).toBe(0);
  });

  test("exportOccurrenceCsv: staff-only, org-scoped, RFC4180 + formula mitigation", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx);
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const { occurrence } = await createEvent(ctx, organizationId, {
      slug: "csv-class",
      name: "CSV Class",
      capacity: 5,
    });
    const reg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
    const doc = await registrationDoc(ctx.t, reg.registrationId);
    const maliciousName = '=HYPERLINK("http://evil","x"),Doe';
    const maliciousEmail = "  =SUM(A1)\n@evil.test";
    await ctx.t.run(async (c) => {
      await c.db.patch("userProfile", harleyId, {
        name: maliciousName,
        email: maliciousEmail,
      });
    });

    const exported = await ctx.tMaker.query(
      api.events.registrations.exportOccurrenceCsv,
      { organizationId, occurrenceId: occurrence._id },
    );
    expect(exported.filename).toBe(`occurrence-${occurrence._id}.csv`);
    expect(exported.csv.endsWith("\r\n")).toBe(true);
    const lines = exported.csv.trimEnd().split("\r\n");
    expect(lines[0]).toBe(
      "registrationId,participantName,participantEmail,status,checkInCode,registrationCreatedAt",
    );
    expect(lines).toHaveLength(2);
    const row = lines[1] ?? "";
    expect(row).toContain(
      `${reg.registrationId},"'=HYPERLINK(""http://evil"",""x""),Doe","'  =SUM(A1)\n@evil.test",registered,`,
    );
    expect(row).toContain(doc?.checkInCode ?? "__missing__");
    expect(row).toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    await expect(
      ctx.tHarley.query(api.events.registrations.exportOccurrenceCsv, {
        organizationId,
        occurrenceId: occurrence._id,
      }),
    ).rejects.toThrow(/insufficient-role/);
    await expect(
      ctx.tAera.query(api.events.registrations.exportOccurrenceCsv, {
        organizationId,
        occurrenceId: occurrence._id,
      }),
    ).rejects.toThrow(/Not a member/);
    const otherOrg = await createOrg(ctx, "Other CSV Org");
    await expect(
      ctx.tMaker.query(api.events.registrations.exportOccurrenceCsv, {
        organizationId: otherOrg,
        occurrenceId: occurrence._id,
      }),
    ).rejects.toThrow(/not found in this organization/);
  });
});

describe("Phase 5 authz wrappers", () => {
  test("new authed endpoints reject anonymous and suspended actors", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx);
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const { occurrence } = await createEvent(ctx, organizationId, {
      slug: "authz-class",
      name: "Authz Class",
      capacity: 5,
    });
    const reg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );

    await expect(
      ctx.t.query(api.events.registrations.getMyRegistrations, {}),
    ).rejects.toThrow(/Unauthenticated/);
    await expect(
      ctx.t.mutation(api.events.registrations.registerForOccurrence, {
        organizationId,
        occurrenceId: occurrence._id,
      }),
    ).rejects.toThrow(/Unauthenticated/);
    await expect(
      ctx.t.mutation(api.events.feedback.submitFeedback, {
        organizationId,
        occurrenceId: occurrence._id,
        rating: 5,
        comment: "anon",
      }),
    ).rejects.toThrow(/Unauthenticated/);
    await expect(
      ctx.t.query(api.events.registrations.exportOccurrenceCsv, {
        organizationId,
        occurrenceId: occurrence._id,
      }),
    ).rejects.toThrow(/Unauthenticated/);
    await expect(
      ctx.t.mutation(api.events.registrations.approveRegistration, {
        organizationId,
        registrationId: reg.registrationId,
      }),
    ).rejects.toThrow(/Unauthenticated/);
    await expect(
      ctx.t.mutation(api.events.registrations.rejectRegistration, {
        organizationId,
        registrationId: reg.registrationId,
      }),
    ).rejects.toThrow(/Unauthenticated/);
    await expect(
      ctx.t.mutation(api.events.registrations.transferRegistration, {
        organizationId,
        registrationId: reg.registrationId,
        targetProfileId: ctx.makerId,
      }),
    ).rejects.toThrow(/Unauthenticated/);
    await expect(
      ctx.t.mutation(api.events.registrations.checkInByCode, {
        organizationId,
        code: "0000000000000000",
      }),
    ).rejects.toThrow(/Unauthenticated/);
    await expect(
      ctx.t.query(api.events.feedback.listFeedback, {
        organizationId,
        occurrenceId: occurrence._id,
      }),
    ).rejects.toThrow(/Unauthenticated/);
    await expect(
      ctx.t.query(api.events.feedback.getMyFeedback, {
        organizationId,
        occurrenceId: occurrence._id,
      }),
    ).rejects.toThrow(/Unauthenticated/);

    await ctx.t.mutation(internal.identity.profiles.setProfileBanState, {
      profileId: harleyId,
      suspended: true,
      reason: "test suspension",
    });
    await expect(
      ctx.tHarley.query(api.events.registrations.getMyRegistrations, {}),
    ).rejects.toThrow(/suspended/);
    await expect(
      ctx.tHarley.mutation(api.events.feedback.submitFeedback, {
        organizationId,
        occurrenceId: occurrence._id,
        rating: 5,
        comment: "suspended",
      }),
    ).rejects.toThrow(/suspended/);
    await expect(
      ctx.tHarley.query(api.events.registrations.exportOccurrenceCsv, {
        organizationId,
        occurrenceId: occurrence._id,
      }),
    ).rejects.toThrow(/suspended/);
    await expect(
      ctx.tHarley.mutation(api.events.registrations.approveRegistration, {
        organizationId,
        registrationId: reg.registrationId,
      }),
    ).rejects.toThrow(/suspended/);
    await expect(
      ctx.tHarley.mutation(api.events.registrations.rejectRegistration, {
        organizationId,
        registrationId: reg.registrationId,
      }),
    ).rejects.toThrow(/suspended/);
    await expect(
      ctx.tHarley.mutation(api.events.registrations.transferRegistration, {
        organizationId,
        registrationId: reg.registrationId,
        targetProfileId: ctx.makerId,
      }),
    ).rejects.toThrow(/suspended/);
    await expect(
      ctx.tHarley.mutation(api.events.registrations.checkInByCode, {
        organizationId,
        code: "0000000000000000",
      }),
    ).rejects.toThrow(/suspended/);
    await expect(
      ctx.tHarley.query(api.events.feedback.listFeedback, {
        organizationId,
        occurrenceId: occurrence._id,
      }),
    ).rejects.toThrow(/suspended/);
    await expect(
      ctx.tHarley.query(api.events.feedback.getMyFeedback, {
        organizationId,
        occurrenceId: occurrence._id,
      }),
    ).rejects.toThrow(/suspended/);
    expect(reg.status).toBe("registered");
  });
});

describe("Phase 5 feedback surveys", () => {
  test("submit/list/getMyFeedback: timing, attendee gate, validation, duplicate, privacy, isolation", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx);
    const dana = await createExtraUser(
      ctx,
      "4",
      "Dana",
      "delivered+dana@resend.dev",
    );
    await inviteMember(
      ctx,
      organizationId,
      "delivered+dana@resend.dev",
      "member",
      dana.t,
    );
    const { occurrence } = await createEvent(ctx, organizationId, {
      slug: "feedback-class",
      name: "Feedback Class",
      capacity: 5,
    });
    const reg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );
    const danaReg = await dana.t.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: occurrence._id },
    );

    await expect(
      ctx.tAera.mutation(api.events.feedback.submitFeedback, {
        organizationId,
        occurrenceId: occurrence._id,
        rating: 5,
        comment: "Not a member",
      }),
    ).rejects.toThrow(/Not a member/);
    await expect(
      dana.t.mutation(api.events.feedback.submitFeedback, {
        organizationId,
        occurrenceId: occurrence._id,
        rating: 5,
        comment: "Too early",
      }),
    ).rejects.toThrow(/Feedback opens after the occurrence ends/);

    await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
      organizationId,
      registrationId: reg.registrationId,
    });
    await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
      organizationId,
      registrationId: danaReg.registrationId,
    });
    await ctx.tMaker.mutation(
      api.events.registrations.markAttendedRegistration,
      { organizationId, registrationId: danaReg.registrationId },
    );

    // Checked-in/attended before the occurrence ends is still rejected.
    await expect(
      ctx.tHarley.mutation(api.events.feedback.submitFeedback, {
        organizationId,
        occurrenceId: occurrence._id,
        rating: 5,
        comment: "Not over yet",
      }),
    ).rejects.toThrow(/Feedback opens after the occurrence ends/);

    for (const [rating, comment] of [
      [0, "bad"],
      [6, "bad"],
    ] as const) {
      await expect(
        ctx.tHarley.mutation(api.events.feedback.submitFeedback, {
          organizationId,
          occurrenceId: occurrence._id,
          rating,
          comment,
        }),
      ).rejects.toThrow(/rating|comment/);
    }
    for (const [rating, comment] of [
      [3.5, "bad"],
      [5, "x".repeat(2001)],
    ] as const) {
      await expect(
        dana.t.mutation(api.events.feedback.submitFeedback, {
          organizationId,
          occurrenceId: occurrence._id,
          rating,
          comment,
        }),
      ).rejects.toThrow(/rating|comment/);
    }

    // Completing the occurrence keeps checkedIn/attended rows and opens feedback.
    await ctx.tMaker.mutation(api.events.occurrences.completeOccurrence, {
      organizationId,
      occurrenceId: occurrence._id,
    });
    const submitted = await ctx.tHarley.mutation(
      api.events.feedback.submitFeedback,
      {
        organizationId,
        occurrenceId: occurrence._id,
        rating: 5,
        comment: "Great workshop",
      },
    );
    expect(submitted.feedbackId).toBeDefined();
    await expect(
      ctx.tHarley.mutation(api.events.feedback.submitFeedback, {
        organizationId,
        occurrenceId: occurrence._id,
        rating: 4,
        comment: "Duplicate",
      }),
    ).rejects.toThrow(/already submitted/);

    const mine = await ctx.tHarley.query(api.events.feedback.getMyFeedback, {
      organizationId,
      occurrenceId: occurrence._id,
    });
    expect(mine).toMatchObject({
      rating: 5,
      comment: "Great workshop",
      occurrenceId: occurrence._id,
    });
    expect(
      await dana.t.query(api.events.feedback.getMyFeedback, {
        organizationId,
        occurrenceId: occurrence._id,
      }),
    ).toBeNull();

    // Completed occurrence still rejects non-attendees.
    await expect(
      ctx.tMaker.mutation(api.events.feedback.submitFeedback, {
        organizationId,
        occurrenceId: occurrence._id,
        rating: 5,
        comment: "Not registered",
      }),
    ).rejects.toThrow(/checked-in or attended/);

    // Attended participant also qualifies.
    await dana.t.mutation(api.events.feedback.submitFeedback, {
      organizationId,
      occurrenceId: occurrence._id,
      rating: 4,
      comment: "Good",
    });

    await expect(
      ctx.tHarley.query(api.events.feedback.listFeedback, {
        organizationId,
        occurrenceId: occurrence._id,
      }),
    ).rejects.toThrow(/insufficient-role/);
    const listed = await ctx.tMaker.query(api.events.feedback.listFeedback, {
      organizationId,
      occurrenceId: occurrence._id,
    });
    expect(listed.summary).toEqual({
      count: 2,
      averageRating: 4.5,
      truncated: false,
    });
    expect(listed.truncated).toBe(false);
    expect(listed.hasMore).toBe(false);
    expect(listed.rows).toHaveLength(2);
    const harleyRow = listed.rows.find((r) => r.participantName === "Harley");
    expect(harleyRow).toMatchObject({
      rating: 5,
      comment: "Great workshop",
    });
    expect(typeof harleyRow?.createdAt).toBe("number");
    for (const row of listed.rows) {
      expect(Object.keys(row).sort()).toEqual(
        ["_id", "participantName", "rating", "comment", "createdAt"].sort(),
      );
    }
    const serialized = JSON.stringify(listed);
    expect(serialized).not.toContain("resend.dev");
    expect(serialized).not.toContain("participantProfileId");
    expect(serialized).not.toContain("registrationId");

    const emptyEvent = await createEvent(ctx, organizationId, {
      slug: "no-feedback",
      name: "No Feedback",
      capacity: 5,
    });
    const empty = await ctx.tMaker.query(api.events.feedback.listFeedback, {
      organizationId,
      occurrenceId: emptyEvent.occurrence._id,
    });
    expect(empty).toEqual({
      rows: [],
      summary: { count: 0, averageRating: null, truncated: false },
      truncated: false,
      hasMore: false,
    });

    const actions = await auditActions(ctx.t, organizationId);
    expect(actions.filter((a) => a === "feedback.submitted")).toHaveLength(2);

    // Org isolation and non-member rejection.
    await expect(
      ctx.tAera.query(api.events.feedback.listFeedback, {
        organizationId,
        occurrenceId: occurrence._id,
      }),
    ).rejects.toThrow(/Not a member/);
    await expect(
      ctx.tAera.query(api.events.feedback.getMyFeedback, {
        organizationId,
        occurrenceId: occurrence._id,
      }),
    ).rejects.toThrow(/Not a member/);
    const otherOrg = await createOrg(ctx, "Other Feedback Org");
    await expect(
      ctx.tMaker.query(api.events.feedback.listFeedback, {
        organizationId: otherOrg,
        occurrenceId: occurrence._id,
      }),
    ).rejects.toThrow(/not found in this organization/);
    await expect(
      ctx.tMaker.query(api.events.feedback.getMyFeedback, {
        organizationId: otherOrg,
        occurrenceId: occurrence._id,
      }),
    ).rejects.toThrow(/not found in this organization/);
  });

  test("submitFeedback rejects cancelled occurrence and accepts scheduled occurrence after endsAt", async () => {
    const ctx = await setupUsers();
    const organizationId = await setupOrgWithMember(ctx);
    const cancelledEvent = await createEvent(ctx, organizationId, {
      slug: "feedback-cancelled",
      name: "Feedback Cancelled",
      capacity: 5,
    });
    const cancelledReg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: cancelledEvent.occurrence._id },
    );
    await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
      organizationId,
      registrationId: cancelledReg.registrationId,
    });
    await ctx.tMaker.mutation(
      api.events.registrations.markAttendedRegistration,
      { organizationId, registrationId: cancelledReg.registrationId },
    );
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId,
      occurrenceId: cancelledEvent.occurrence._id,
    });
    await expect(
      ctx.tHarley.mutation(api.events.feedback.submitFeedback, {
        organizationId,
        occurrenceId: cancelledEvent.occurrence._id,
        rating: 5,
        comment: "Cancelled",
      }),
    ).rejects.toThrow(/Feedback is closed for this occurrence/);

    const endedEvent = await createEvent(ctx, organizationId, {
      slug: "feedback-ended",
      name: "Feedback Ended",
      capacity: 5,
    });
    const endedReg = await ctx.tHarley.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId: endedEvent.occurrence._id },
    );
    await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
      organizationId,
      registrationId: endedReg.registrationId,
    });
    await ctx.t.run(async (c) => {
      await c.db.patch("occurrences", endedEvent.occurrence._id, {
        endsAt: Date.now() - 1000,
      });
    });
    const submitted = await ctx.tHarley.mutation(
      api.events.feedback.submitFeedback,
      {
        organizationId,
        occurrenceId: endedEvent.occurrence._id,
        rating: 4,
        comment: "Ended scheduled occurrence",
      },
    );
    expect(submitted.feedbackId).toBeDefined();
  });
});
