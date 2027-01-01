import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { listFeedbackForOccurrence } from "../convex/events/service/feedback";
import { checkInCodeFor } from "../convex/events/service/registrations";
import {
  auditActions,
  createEventType,
  createExtraUser,
  createOrg,
  HOUR_MS,
  inviteMember,
  nextMonday9am,
  profileIdBySubject,
  setupOrg,
  type TestActor,
  type TestSetup,
} from "./fixtures";
import { setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

// Phase 5 publishing/registration fixtures create benign event/catalog text;
// text moderation is covered fail-closed in phase7ModerationQueue.test.ts.
enableUnmoderatedTextForTests();

const rejects = (p: Promise<unknown>, pat: RegExp) =>
  expect(p).rejects.toThrow(pat);

const addUser = async (
  ctx: TestSetup,
  orgId: Id<"organizations">,
  userId: string,
  name: string,
  email: string,
  role: "member" | "staff" = "member",
) => {
  const user = await createExtraUser(ctx, userId, name, email, {
    privileges: [],
  });
  await inviteMember(ctx, orgId, email, role, user.t);
  return user;
};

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
  ctx: TestSetup,
  orgId: Id<"organizations">,
  options: EventOptions,
) {
  const eventTypeId = await createEventType(ctx, {
    organizationId: orgId,
    name: options.name ?? options.slug,
    slug: options.slug,
    description: options.description ?? "Event description",
    capacity: options.capacity ?? 5,
    ...(options.visibility !== undefined
      ? { visibility: options.visibility }
      : {}),
    ...(options.category !== undefined ? { category: options.category } : {}),
    ...(options.tags !== undefined ? { tags: options.tags } : {}),
    ...(options.registrationMode !== undefined
      ? { registrationMode: options.registrationMode }
      : {}),
  });
  const firstStart = options.firstStart ?? nextMonday9am();
  const { seriesId } = await ctx.tMaker.mutation(
    api.events.occurrences.createEventSeries,
    {
      organizationId: orgId,
      eventTypeId,
      firstStartTime: firstStart,
      firstEndTime: firstStart + HOUR_MS,
    },
  );
  const occurrences = await listSeries(ctx, orgId, seriesId);
  const occurrence = occurrences[0];
  if (!occurrence) throw new Error("occurrence missing");
  return { eventTypeId, seriesId, occurrence, occurrences };
}

const auditNames = async (ctx: TestSetup, orgId: Id<"organizations">) =>
  (await auditActions(ctx.t, orgId)).map((row) => row.action);

const regDoc = (ctx: TestSetup, id: Id<"registrations">) =>
  ctx.t.run((c) => c.db.get("registrations", id));

const listSeries = (
  ctx: TestSetup,
  orgId: Id<"organizations">,
  seriesId: Id<"eventSeries">,
) =>
  ctx.tMaker.query(api.events.occurrences.listOccurrencesBySeries, {
    organizationId: orgId,
    seriesId,
  });

const listOccRegs = (
  ctx: TestSetup,
  orgId: Id<"organizations">,
  occurrenceId: Id<"occurrences">,
) =>
  ctx.tMaker.query(api.events.registrations.listRegistrationsForOccurrence, {
    organizationId: orgId,
    occurrenceId,
  });

const register = (
  actor: TestActor,
  orgId: Id<"organizations">,
  occurrenceId: Id<"occurrences">,
) =>
  actor.mutation(api.events.registrations.registerForOccurrence, {
    organizationId: orgId,
    occurrenceId,
  });

const approveReg = (
  actor: TestActor,
  orgId: Id<"organizations">,
  registrationId: Id<"registrations">,
) =>
  actor.mutation(api.events.registrations.approveRegistration, {
    organizationId: orgId,
    registrationId,
  });

const rejectReg = (
  actor: TestActor,
  orgId: Id<"organizations">,
  registrationId: Id<"registrations">,
) =>
  actor.mutation(api.events.registrations.rejectRegistration, {
    organizationId: orgId,
    registrationId,
  });

const cancelReg = (
  actor: TestActor,
  orgId: Id<"organizations">,
  registrationId: Id<"registrations">,
) =>
  actor.mutation(api.events.registrations.cancelRegistration, {
    organizationId: orgId,
    registrationId,
  });

const transferReg = (
  actor: TestActor,
  orgId: Id<"organizations">,
  registrationId: Id<"registrations">,
  targetProfileId: Id<"userProfile">,
) =>
  actor.mutation(api.events.registrations.transferRegistration, {
    organizationId: orgId,
    registrationId,
    targetProfileId,
  });

const checkInByCode = (
  actor: TestActor,
  orgId: Id<"organizations">,
  code: string,
) =>
  actor.mutation(api.events.registrations.checkInByCode, {
    organizationId: orgId,
    code,
  });

const submitFb = (
  actor: TestActor,
  orgId: Id<"organizations">,
  occurrenceId: Id<"occurrences">,
  rating: number,
  comment: string,
) =>
  actor.mutation(api.events.feedback.submitFeedback, {
    organizationId: orgId,
    occurrenceId,
    rating,
    comment,
  });

const myFb = (
  actor: TestActor,
  orgId: Id<"organizations">,
  occurrenceId: Id<"occurrences">,
) =>
  actor.query(api.events.feedback.getMyFeedback, {
    organizationId: orgId,
    occurrenceId,
  });

const listFb = (
  actor: TestActor,
  orgId: Id<"organizations">,
  occurrenceId: Id<"occurrences">,
) =>
  actor.query(api.events.feedback.listFeedback, {
    organizationId: orgId,
    occurrenceId,
    paginationOpts: { numItems: 100, cursor: null },
  });

const pubOrg = (ctx: TestSetup, orgSlug: string) =>
  ctx.t.query(api.publishing.discovery.getPublicOrganization, { orgSlug });

const pubTypes = (
  ctx: TestSetup,
  orgSlug: string,
  extra: {
    category?: string;
    tag?: string;
    search?: string;
    limit?: number;
  } = {},
) =>
  ctx.t.query(api.publishing.discovery.listPublicEventTypes, {
    orgSlug,
    ...extra,
  });

const pubType = (ctx: TestSetup, orgSlug: string, slug: string) =>
  ctx.t.query(api.publishing.discovery.getPublicEventType, { orgSlug, slug });

const pubIcal = (ctx: TestSetup, orgSlug: string, eventTypeSlug?: string) =>
  ctx.t.query(api.publishing.discovery.getPublicEventIcal, {
    orgSlug,
    ...(eventTypeSlug !== undefined ? { eventTypeSlug } : {}),
  });

const patchDoc = <T extends "occurrences" | "eventTypes" | "userProfile">(
  ctx: TestSetup,
  table: T,
  id: Id<T>,
  patch: Partial<Doc<T>>,
) => ctx.t.run((c) => c.db.patch(table, id, patch));

async function expectArchivedOrgHidden(
  ctx: TestSetup,
  orgSlug: string,
  eventSlug: string,
) {
  expect(await pubOrg(ctx, orgSlug)).toBeNull();
  expect(await pubTypes(ctx, orgSlug)).toEqual([]);
  expect(await pubType(ctx, orgSlug, eventSlug)).toBeNull();
  await rejects(pubIcal(ctx, orgSlug), /Organization not found/);
}

describe("Phase 5 publishing & discovery", () => {
  test("organization publishing profile: update validation, clearing, public DTO", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 5 Lab");

    for (const [actor, args, pattern] of [
      [ctx.tMaker, { description: "x".repeat(2001) }, /description/],
      [ctx.tMaker, { websiteUrl: "ftp://example.org" }, /http/],
      [ctx.tMaker, { websiteUrl: "not a url" }, /valid http/],
      [
        ctx.tMaker,
        { websiteUrl: "https://user:pass@example.org" },
        /credentials/,
      ],
      [ctx.tMaker, { websiteUrl: "https://user@example.org" }, /credentials/],
      [ctx.tMaker, { websiteUrl: "https://example.org/\npath" }, /control/],
      [ctx.tHarley, { description: "member edit" }, /Forbidden/],
    ] as const) {
      await rejects(
        actor.mutation(api.identity.organizations.updateOrganization, {
          organizationId: orgId,
          ...args,
        }),
        pattern,
      );
    }

    await ctx.tMaker.mutation(api.identity.organizations.updateOrganization, {
      organizationId: orgId,
      description: "  A community workshop  ",
      websiteUrl: " https://example.org/lab ",
    });
    expect(
      await ctx.tMaker.query(api.identity.organizations.getOrganization, {
        organizationId: orgId,
      }),
    ).toMatchObject({
      description: "A community workshop",
      websiteUrl: "https://example.org/lab",
    });
    expect(
      (
        await ctx.tMaker.query(
          api.identity.organizations.listMyOrganizations,
          {},
        )
      )[0],
    ).toMatchObject({
      description: "A community workshop",
      websiteUrl: "https://example.org/lab",
    });

    expect(await pubOrg(ctx, "phase-5-lab")).toEqual({
      name: "Phase 5 Lab",
      slug: "phase-5-lab",
      description: "A community workshop",
      websiteUrl: "https://example.org/lab",
      timeZone: "Asia/Manila",
      publicEventTypeCount: 0,
      truncated: false,
    });
    expect(await pubOrg(ctx, "missing-org")).toBeNull();

    await ctx.tMaker.mutation(api.identity.organizations.updateOrganization, {
      organizationId: orgId,
      websiteUrl: "https://Example.ORG",
    });
    expect(
      (
        await ctx.tMaker.query(api.identity.organizations.getOrganization, {
          organizationId: orgId,
        })
      ).websiteUrl,
    ).toBe("https://example.org/");

    await createEvent(ctx, orgId, {
      slug: "public-class",
      name: "Public Class",
      category: "craft",
      tags: ["clay"],
    });
    await createEvent(ctx, orgId, {
      slug: "unlisted-class",
      name: "Unlisted Class",
      visibility: "unlisted",
    });
    await createEvent(ctx, orgId, {
      slug: "private-class",
      name: "Private Class",
      visibility: "private",
    });
    expect((await pubOrg(ctx, "phase-5-lab"))?.publicEventTypeCount).toBe(1);

    await ctx.tMaker.mutation(api.identity.organizations.updateOrganization, {
      organizationId: orgId,
      description: "",
      websiteUrl: "   ",
    });
    const cleared = await pubOrg(ctx, "phase-5-lab");
    expect(cleared?.description).toBeNull();
    expect(cleared?.websiteUrl).toBeNull();

    await ctx.tMaker.mutation(api.identity.organizations.archiveOrganization, {
      organizationId: orgId,
    });
    await expectArchivedOrgHidden(ctx, "phase-5-lab", "public-class");
  });

  test("event type category/tags/registrationMode validation and updates", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 5 Lab");

    for (const [name, slug, extra, pattern] of [
      ["Bad Tags", "bad-tags", { tags: ["clay", " clay "] }, /Duplicate tag/],
      [
        "Too Many",
        "too-many",
        { tags: Array.from({ length: 21 }, (_, i) => `tag-${i}`) },
        /at most 20/,
      ],
      ["Long Tag", "long-tag", { tags: ["x".repeat(51)] }, /tag/],
      ["Empty Tag", "empty-tag", { tags: ["  "] }, /empty/],
      [
        "Long Category",
        "long-category",
        { category: "c".repeat(101) },
        /category/,
      ],
    ] as const) {
      await rejects(
        ctx.tMaker.mutation(api.events.eventTypes.createEventType, {
          organizationId: orgId,
          name,
          slug,
          description: "x",
          timeZone: "Asia/Manila",
          durationMinutes: 60,
          capacity: 5,
          ...("tags" in extra ? { tags: [...extra.tags] } : {}),
          ...("category" in extra ? { category: extra.category } : {}),
        }),
        pattern,
      );
    }

    const eventTypeId = await createEventType(ctx, {
      organizationId: orgId,
      name: "Categorised",
      slug: "categorised",
      category: "  Craft  ",
      tags: [" clay ", "3d"],
      registrationMode: "approval",
    });
    expect(
      await ctx.tMaker.query(api.events.eventTypes.getEventType, {
        organizationId: orgId,
        eventTypeId,
      }),
    ).toMatchObject({
      category: "Craft",
      tags: ["clay", "3d"],
      registrationMode: "approval",
    });

    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId: orgId,
      eventTypeId,
      category: "Digital",
      tags: ["laser"],
      registrationMode: "open",
    });
    expect(
      await ctx.tMaker.query(api.events.eventTypes.getEventType, {
        organizationId: orgId,
        eventTypeId,
      }),
    ).toMatchObject({
      category: "Digital",
      tags: ["laser"],
      registrationMode: "open",
    });

    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId: orgId,
      eventTypeId,
      category: "",
    });
    expect(
      (
        await ctx.tMaker.query(api.events.eventTypes.getEventType, {
          organizationId: orgId,
          eventTypeId,
        })
      ).category,
    ).toBeUndefined();
  });

  test("public discovery: filters, strict DTOs, unlisted/private/archived privacy, ical", async () => {
    const ctx = await setupUsers();
    const orgId = await createOrg(ctx, "Discovery Lab");
    await ctx.tMaker.mutation(api.identity.organizations.updateOrganization, {
      organizationId: orgId,
      description: "Discover us",
      websiteUrl: "https://discovery.example.org",
    });
    const start = nextMonday9am();
    const alpha = await createEvent(ctx, orgId, {
      slug: "alpha",
      name: "Alpha Pottery",
      description: "Clay workshop for beginners",
      category: "craft",
      tags: ["clay", "beginner"],
      firstStart: start,
    });
    await createEvent(ctx, orgId, {
      slug: "beta",
      name: "Beta Printing",
      description: "3D printing basics",
      category: "digital",
      tags: ["3d"],
      firstStart: start,
    });
    await createEvent(ctx, orgId, {
      slug: "unlisted",
      name: "Secret Sale",
      description: "Members only",
      category: "craft",
      visibility: "unlisted",
      firstStart: start,
    });
    await createEvent(ctx, orgId, {
      slug: "private",
      name: "Private Club",
      description: "Hidden",
      category: "craft",
      visibility: "private",
      firstStart: start,
    });
    const archived = await createEvent(ctx, orgId, {
      slug: "archived",
      name: "Old Class",
      description: "Archived",
      category: "craft",
      firstStart: start,
    });
    await ctx.tMaker.mutation(api.events.eventTypes.archiveEventType, {
      organizationId: orgId,
      eventTypeId: archived.eventTypeId,
    });

    const all = await pubTypes(ctx, "discovery-lab");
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
    expect(first).not.toHaveProperty("costPerUnitCents");
    expect(first).not.toHaveProperty("currentStockMilli");
    expect(JSON.stringify(first)).not.toMatch(
      /costPerUnitCents|currentStockMilli|organizationId|priceBookId/,
    );

    for (const [filter, expected] of [
      [{ category: "craft" }, ["alpha"]],
      [{ category: "  CRAFT " }, ["alpha"]],
      [{ tag: "3d" }, ["beta"]],
      [{ tag: " CLAY " }, ["alpha"]],
      [{ search: "CLAY" }, ["alpha"]],
      [{ category: "digital", tag: "clay" }, []],
      [{ limit: 1 }, ["alpha"]],
    ] as const) {
      expect(
        (await pubTypes(ctx, "discovery-lab", filter)).map((t) => t.slug),
      ).toEqual(expected);
    }

    for (const [bad, pattern] of [
      [{ limit: 0 }, /limit/],
      [{ limit: 101 }, /limit/],
      [{ limit: 1.5 }, /limit/],
      [{ search: "x".repeat(201) }, /search/],
      [{ category: "c".repeat(101) }, /category/],
      [{ tag: "t".repeat(51) }, /tag/],
    ] as const) {
      await rejects(pubTypes(ctx, "discovery-lab", bad), pattern);
    }

    const publicDetail = await pubType(ctx, "discovery-lab", "alpha");
    expect(publicDetail?.visibility).toBe("public");
    expect(publicDetail?.upcomingOccurrences).toEqual([
      {
        _id: alpha.occurrence._id,
        startsAt: start,
        endsAt: start + HOUR_MS,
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
    const unlistedDetail = await pubType(ctx, "discovery-lab", "unlisted");
    expect(unlistedDetail).toMatchObject({
      visibility: "unlisted",
      name: "Secret Sale",
    });
    for (const hiddenSlug of ["private", "archived"]) {
      expect(await pubType(ctx, "discovery-lab", hiddenSlug)).toBeNull();
    }
    expect(JSON.stringify(publicDetail)).not.toMatch(
      /priceBookId|organizationId|createdBy|memberships|email/,
    );
    expect(JSON.stringify(unlistedDetail)).not.toMatch(
      /priceBookId|organizationId|createdBy|memberships|email/,
    );

    const feed = await pubIcal(ctx, "discovery-lab");
    expect(feed.filename).toBe("discovery-lab.ics");
    expect(feed.ics.startsWith("BEGIN:VCALENDAR\r\n")).toBe(true);
    expect(feed.ics).toContain("SUMMARY:Alpha Pottery");
    expect(feed.ics).toContain("SUMMARY:Beta Printing");
    expect(feed.ics).toContain("LOCATION:Discovery Lab");
    for (const hidden of ["Secret Sale", "Private Club", "Old Class"]) {
      expect(feed.ics).not.toContain(hidden);
    }
    expect(feed.ics.match(/BEGIN:VEVENT/g)?.length).toBe(2);
    const dt = new Date(start);
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp = `${dt.getUTCFullYear()}${pad(dt.getUTCMonth() + 1)}${pad(
      dt.getUTCDate(),
    )}T${pad(dt.getUTCHours())}${pad(dt.getUTCMinutes())}${pad(
      dt.getUTCSeconds(),
    )}Z`;
    expect(feed.ics).toContain(`DTSTART:${stamp}`);

    const unlistedFeed = await pubIcal(ctx, "discovery-lab", "unlisted");
    expect(unlistedFeed.filename).toBe("discovery-lab-unlisted.ics");
    expect(unlistedFeed.ics).toContain("SUMMARY:Secret Sale");
    expect(unlistedFeed.ics).not.toContain("Alpha Pottery");
    for (const slug of ["private", "missing", "archived"]) {
      await rejects(
        pubIcal(ctx, "discovery-lab", slug),
        /Event type not found/,
      );
    }

    expect(
      (await pubType(ctx, "discovery-lab", "alpha"))?.upcomingOccurrences[0]
        ?.remainingCapacity,
    ).toBe(5);
    await register(ctx.tMaker, orgId, alpha.occurrence._id);
    expect(
      (await pubType(ctx, "discovery-lab", "alpha"))?.upcomingOccurrences[0]
        ?.remainingCapacity,
    ).toBe(4);
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId: orgId,
      occurrenceId: alpha.occurrence._id,
    });
    expect(
      (await pubType(ctx, "discovery-lab", "alpha"))?.upcomingOccurrences,
    ).toEqual([]);

    const archivedOrgId = await createOrg(ctx, "Archived Discovery");
    await createEvent(ctx, archivedOrgId, {
      slug: "hidden",
      name: "Hidden Event",
    });
    await ctx.tMaker.mutation(api.identity.organizations.archiveOrganization, {
      organizationId: archivedOrgId,
    });
    await expectArchivedOrgHidden(ctx, "archived-discovery", "hidden");
  });
});

describe("Phase 5 registration ops", () => {
  test("approval mode: pendingApproval holds no seat; approve/reject/cancel transitions + authz", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 5 Lab");
    const dana = await addUser(
      ctx,
      orgId,
      "4",
      "Dana",
      "delivered+dana@resend.dev",
    );
    const sofia = await addUser(
      ctx,
      orgId,
      "6",
      "Sofia",
      "delivered+sofia@resend.dev",
      "staff",
    );
    const { eventTypeId, seriesId, occurrence } = await createEvent(
      ctx,
      orgId,
      {
        slug: "approval-class",
        name: "Approval Class",
        capacity: 1,
        registrationMode: "approval",
      },
    );

    const harleyReg = await register(ctx.tHarley, orgId, occurrence._id);
    expect(harleyReg.status).toBe("pendingApproval");
    const makerReg = await register(ctx.tMaker, orgId, occurrence._id);
    expect(makerReg.status).toBe("pendingApproval");
    await rejects(
      register(ctx.tHarley, orgId, occurrence._id),
      /already has an active registration/,
    );

    expect((await listSeries(ctx, orgId, seriesId))[0]).toMatchObject({
      registeredCount: 0,
      remainingCapacity: 1,
    });

    await rejects(
      approveReg(ctx.tHarley, orgId, harleyReg.registrationId),
      /insufficient-role/,
    );
    await rejects(
      rejectReg(ctx.tHarley, orgId, harleyReg.registrationId),
      /insufficient-role/,
    );
    await rejects(
      approveReg(ctx.tAera, orgId, harleyReg.registrationId),
      /Not a member/,
    );

    expect(
      (await approveReg(ctx.tMaker, orgId, harleyReg.registrationId)).status,
    ).toBe("registered");
    await rejects(
      approveReg(ctx.tMaker, orgId, makerReg.registrationId),
      /You cannot approve your own registration/,
    );
    expect(
      (await approveReg(sofia.t, orgId, makerReg.registrationId)).status,
    ).toBe("waitlisted");
    expect((await listSeries(ctx, orgId, seriesId))[0]?.registeredCount).toBe(
      1,
    );
    await rejects(
      approveReg(ctx.tMaker, orgId, makerReg.registrationId),
      /Cannot approve/,
    );
    await rejects(
      rejectReg(ctx.tMaker, orgId, makerReg.registrationId),
      /Cannot reject/,
    );

    const danaReg = await register(dana.t, orgId, occurrence._id);
    expect(danaReg.status).toBe("pendingApproval");
    expect(
      (await rejectReg(ctx.tMaker, orgId, danaReg.registrationId)).status,
    ).toBe("cancelled");
    await rejects(
      rejectReg(ctx.tMaker, orgId, danaReg.registrationId),
      /Cannot reject/,
    );

    const danaAgain = await register(dana.t, orgId, occurrence._id);
    expect(
      (await cancelReg(dana.t, orgId, danaAgain.registrationId))
        .promotedRegistrationId,
    ).toBeNull();
    expect((await listSeries(ctx, orgId, seriesId))[0]?.registeredCount).toBe(
      1,
    );

    expect(
      (await cancelReg(ctx.tHarley, orgId, harleyReg.registrationId))
        .promotedRegistrationId,
    ).toBeNull();
    expect((await regDoc(ctx, makerReg.registrationId))?.status).toBe(
      "waitlisted",
    );
    expect((await listSeries(ctx, orgId, seriesId))[0]?.registeredCount).toBe(
      0,
    );

    const actions = await auditNames(ctx, orgId);
    for (const action of [
      "registration.approved",
      "registration.rejected",
      "registration.pendingApproval",
    ]) {
      expect(actions).toContain(action);
    }

    const otherOrg = await createOrg(ctx, "Other Approval Org");
    await rejects(
      approveReg(ctx.tMaker, otherOrg, danaReg.registrationId),
      /not found in this organization/,
    );

    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId: orgId,
      eventTypeId,
      registrationMode: "open",
    });
    expect(
      (
        await ctx.tMaker.query(api.events.eventTypes.getEventType, {
          organizationId: orgId,
          eventTypeId,
        })
      ).registrationMode,
    ).toBe("open");
  });

  test("approveRegistration guards: started occurrence and archived event type", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 5 Lab");

    const started = await createEvent(ctx, orgId, {
      slug: "approval-started",
      capacity: 2,
      registrationMode: "approval",
    });
    const startedReg = await register(
      ctx.tHarley,
      orgId,
      started.occurrence._id,
    );
    expect(startedReg.status).toBe("pendingApproval");
    await patchDoc(ctx, "occurrences", started.occurrence._id, {
      startsAt: Date.now() - 1000,
    });
    await rejects(
      approveReg(ctx.tMaker, orgId, startedReg.registrationId),
      /already started/,
    );

    const archived = await createEvent(ctx, orgId, {
      slug: "approval-archived",
      capacity: 2,
      registrationMode: "approval",
    });
    const archivedReg = await register(
      ctx.tHarley,
      orgId,
      archived.occurrence._id,
    );
    expect(archivedReg.status).toBe("pendingApproval");
    await patchDoc(ctx, "eventTypes", archived.eventTypeId, {
      status: "archived",
    });
    await rejects(
      approveReg(ctx.tMaker, orgId, archivedReg.registrationId),
      /archived/,
    );
  });

  test("approval-mode event booking: booking approval approves linked registration; full occurrence rolls back", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 5 Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const dana = await addUser(
      ctx,
      orgId,
      "4",
      "Dana",
      "delivered+dana@resend.dev",
    );
    const { eventTypeId, seriesId, occurrence } = await createEvent(
      ctx,
      orgId,
      {
        slug: "booking-approval",
        capacity: 1,
        registrationMode: "approval",
      },
    );

    const harleyBooking = await ctx.tHarley.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: orgId,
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
      {
        organizationId: orgId,
        bookingId: harleyBooking.bookingId,
        to: "approved",
      },
    );
    expect(approved.registrationStatus).toBe("registered");
    expect(
      (await listOccRegs(ctx, orgId, occurrence._id)).find(
        (r) => r.participantProfileId === harleyId,
      )?.status,
    ).toBe("registered");

    const danaBooking = await dana.t.mutation(
      api.bookings.bookings.createBooking,
      {
        organizationId: orgId,
        kind: "event",
        eventTypeId,
        occurrenceId: occurrence._id,
        title: "Approval seat 2",
        description: "x",
        lines: [],
      },
    );
    expect(danaBooking.registrationStatus).toBe("pendingApproval");
    await rejects(
      ctx.tMaker.mutation(api.bookings.bookings.transitionBookingStatus, {
        organizationId: orgId,
        bookingId: danaBooking.bookingId,
        to: "approved",
      }),
      /does not hold a seat/,
    );
    expect(
      (
        await ctx.tMaker.query(api.bookings.bookings.getBooking, {
          organizationId: orgId,
          bookingId: danaBooking.bookingId,
        })
      ).status,
    ).toBe("pending");
    expect(
      (await listOccRegs(ctx, orgId, occurrence._id)).find(
        (r) => r.participantProfileId === dana.id,
      )?.status,
    ).toBe("pendingApproval");
    expect((await listSeries(ctx, orgId, seriesId))[0]?.registeredCount).toBe(
      1,
    );
  });

  test("checkInCode derivation + checkInByCode staff flow and guards", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 5 Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const { occurrence } = await createEvent(ctx, orgId, {
      slug: "open-class",
      name: "Open Class",
      capacity: 2,
    });
    const reg = await register(ctx.tHarley, orgId, occurrence._id);
    expect(reg.status).toBe("registered");
    const doc = await regDoc(ctx, reg.registrationId);
    const expectedCode = checkInCodeFor(reg.registrationId, harleyId);
    expect(doc?.checkInCode).toBe(expectedCode);
    expect(expectedCode).toMatch(/^[0-9a-f]{16}$/);

    await rejects(
      checkInByCode(ctx.tHarley, orgId, expectedCode),
      /insufficient-role/,
    );
    await rejects(checkInByCode(ctx.tMaker, orgId, ""), /required/);
    await rejects(
      checkInByCode(ctx.tMaker, orgId, "0000000000000000"),
      /not found/,
    );

    expect(await checkInByCode(ctx.tMaker, orgId, expectedCode)).toEqual({
      registrationId: reg.registrationId,
      occurrenceId: occurrence._id,
    });
    expect(
      (await listOccRegs(ctx, orgId, occurrence._id)).find(
        (r) => r._id === reg.registrationId,
      )?.status,
    ).toBe("checkedIn");
    await rejects(
      checkInByCode(ctx.tMaker, orgId, expectedCode),
      /Cannot move registration from checkedIn to checkedIn/,
    );

    const makerReg = await register(ctx.tMaker, orgId, occurrence._id);
    const makerCode = (await regDoc(ctx, makerReg.registrationId))?.checkInCode;
    if (!makerCode) throw new Error("maker code missing");
    await cancelReg(ctx.tMaker, orgId, makerReg.registrationId);
    await rejects(
      checkInByCode(ctx.tMaker, orgId, makerCode),
      /Cannot move registration from cancelled to checkedIn/,
    );

    const otherOrg = await createOrg(ctx, "Other Checkin Org");
    await rejects(
      checkInByCode(ctx.tMaker, otherOrg, expectedCode),
      /not found/,
    );
    expect(await auditNames(ctx, orgId)).toContain("registration.checkedIn");
  });

  test("transferRegistration: ownership/staff authz, code rotation, target guards, statuses", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 5 Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const dana = await addUser(
      ctx,
      orgId,
      "4",
      "Dana",
      "delivered+dana@resend.dev",
    );
    await inviteMember(
      ctx,
      orgId,
      "delivered+aera@resend.dev",
      "member",
      ctx.tAera,
    );
    const eve = await createExtraUser(
      ctx,
      "5",
      "Eve",
      "delivered+eve@resend.dev",
      { privileges: [] },
    );
    const sofia = await addUser(
      ctx,
      orgId,
      "6",
      "Sofia",
      "delivered+sofia@resend.dev",
      "staff",
    );

    const { occurrence, seriesId } = await createEvent(ctx, orgId, {
      slug: "transfer-class",
      name: "Transfer Class",
      capacity: 5,
    });
    const reg = await register(ctx.tHarley, orgId, occurrence._id);
    const oldCode = (await regDoc(ctx, reg.registrationId))?.checkInCode;
    if (!oldCode) throw new Error("original code missing");
    expect(oldCode).toBe(checkInCodeFor(reg.registrationId, harleyId));

    await rejects(
      transferReg(dana.t, orgId, reg.registrationId, ctx.makerId),
      /Forbidden/,
    );
    await rejects(
      transferReg(ctx.tHarley, orgId, reg.registrationId, harleyId),
      /already the participant/,
    );
    await rejects(
      transferReg(ctx.tHarley, orgId, reg.registrationId, eve.id),
      /Target is not eligible for this transfer/,
    );

    expect(
      (await transferReg(ctx.tHarley, orgId, reg.registrationId, dana.id))
        .status,
    ).toBe("registered");
    const moved = await regDoc(ctx, reg.registrationId);
    expect(moved).toMatchObject({
      participantProfileId: dana.id,
      checkInCode: checkInCodeFor(reg.registrationId, dana.id),
      status: "registered",
    });
    expect(moved?.checkInCode).not.toBe(oldCode);
    expect((await listSeries(ctx, orgId, seriesId))[0]?.registeredCount).toBe(
      1,
    );

    await rejects(
      transferReg(dana.t, orgId, reg.registrationId, dana.id),
      /already the participant/,
    );

    const makerReg = await register(ctx.tMaker, orgId, occurrence._id);
    await rejects(
      transferReg(ctx.tMaker, orgId, makerReg.registrationId, dana.id),
      /Target is not eligible for this transfer/,
    );

    await patchDoc(ctx, "userProfile", dana.id, { accountStatus: "suspended" });
    await rejects(
      transferReg(sofia.t, orgId, makerReg.registrationId, dana.id),
      /Target is not eligible for this transfer/,
    );
    await patchDoc(ctx, "userProfile", dana.id, { accountStatus: "active" });

    const danaMembershipId = await ctx.t.run(async (c) => {
      const m = await c.db
        .query("memberships")
        .withIndex("by_org_user", (q) =>
          q.eq("organizationId", orgId).eq("userProfileId", dana.id),
        )
        .first();
      if (!m) throw new Error("dana membership missing");
      return m._id;
    });
    await ctx.tMaker.mutation(api.identity.memberships.suspendMember, {
      organizationId: orgId,
      membershipId: danaMembershipId,
    });
    await rejects(
      transferReg(ctx.tMaker, orgId, makerReg.registrationId, dana.id),
      /Target is not eligible for this transfer/,
    );
    await ctx.t.run((c) =>
      c.db.patch("memberships", danaMembershipId, { status: "active" }),
    );

    await cancelReg(ctx.tMaker, orgId, makerReg.registrationId);
    await rejects(
      transferReg(ctx.tMaker, orgId, makerReg.registrationId, eve.id),
      /Cannot transfer/,
    );

    const second = await createEvent(ctx, orgId, {
      slug: "transfer-checked-in",
      name: "Transfer Checked In",
      capacity: 5,
    });
    const checkedReg = await register(
      ctx.tHarley,
      orgId,
      second.occurrence._id,
    );
    await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
      organizationId: orgId,
      registrationId: checkedReg.registrationId,
    });
    await rejects(
      transferReg(ctx.tMaker, orgId, checkedReg.registrationId, dana.id),
      /Cannot transfer/,
    );

    const waitlistEvent = await createEvent(ctx, orgId, {
      slug: "transfer-waitlist",
      name: "Transfer Waitlist",
      capacity: 1,
    });
    await register(ctx.tHarley, orgId, waitlistEvent.occurrence._id);
    const waitReg = await register(dana.t, orgId, waitlistEvent.occurrence._id);
    expect(waitReg.status).toBe("waitlisted");
    const waitCodeBefore = (await regDoc(ctx, waitReg.registrationId))
      ?.checkInCode;
    expect(
      (await transferReg(dana.t, orgId, waitReg.registrationId, ctx.makerId))
        .status,
    ).toBe("waitlisted");
    expect((await regDoc(ctx, waitReg.registrationId))?.checkInCode).not.toBe(
      waitCodeBefore,
    );

    const pendingEvent = await createEvent(ctx, orgId, {
      slug: "transfer-pending",
      name: "Transfer Pending",
      capacity: 3,
      registrationMode: "approval",
    });
    const pendingReg = await register(
      ctx.tHarley,
      orgId,
      pendingEvent.occurrence._id,
    );
    expect(pendingReg.status).toBe("pendingApproval");
    expect(
      (
        await transferReg(
          ctx.tHarley,
          orgId,
          pendingReg.registrationId,
          dana.id,
        )
      ).status,
    ).toBe("pendingApproval");
    expect(
      (await regDoc(ctx, pendingReg.registrationId))?.participantProfileId,
    ).toBe(dana.id);

    const privateEvent = await createEvent(ctx, orgId, {
      slug: "transfer-private",
      name: "Transfer Private",
      capacity: 5,
      visibility: "private",
    });
    const privateRegId = await ctx.t.run(async (c) => {
      const id = await c.db.insert("registrations", {
        organizationId: orgId,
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
    await rejects(
      transferReg(ctx.tHarley, orgId, privateRegId, dana.id),
      /private/,
    );
    expect(
      (await transferReg(sofia.t, orgId, privateRegId, dana.id)).status,
    ).toBe("registered");

    const cancelledOccEvent = await createEvent(ctx, orgId, {
      slug: "transfer-cancelled-occ",
      name: "Transfer Cancelled Occ",
      capacity: 5,
    });
    const cancelledOccReg = await register(
      dana.t,
      orgId,
      cancelledOccEvent.occurrence._id,
    );
    await patchDoc(ctx, "occurrences", cancelledOccEvent.occurrence._id, {
      status: "cancelled",
    });
    await rejects(
      transferReg(dana.t, orgId, cancelledOccReg.registrationId, ctx.makerId),
      /not open for transfer/,
    );

    const archivedTypeEvent = await createEvent(ctx, orgId, {
      slug: "transfer-archived-type",
      name: "Transfer Archived Type",
      capacity: 5,
    });
    const archivedTypeReg = await register(
      dana.t,
      orgId,
      archivedTypeEvent.occurrence._id,
    );
    await patchDoc(ctx, "eventTypes", archivedTypeEvent.eventTypeId, {
      status: "archived",
    });
    await rejects(
      transferReg(dana.t, orgId, archivedTypeReg.registrationId, ctx.makerId),
      /archived/,
    );

    expect(await auditNames(ctx, orgId)).toContain("registration.transferred");

    const adminEvent = await createEvent(ctx, orgId, {
      slug: "transfer-platform-admin",
      name: "Transfer Platform Admin",
      capacity: 5,
    });
    const adminReg = await register(
      ctx.tHarley,
      orgId,
      adminEvent.occurrence._id,
    );
    expect(
      (await transferReg(ctx.tAera, orgId, adminReg.registrationId, dana.id))
        .status,
    ).toBe("registered");

    const otherOrg = await createOrg(ctx, "Other Transfer Org");
    await rejects(
      transferReg(ctx.tMaker, otherOrg, reg.registrationId, dana.id),
      /not found in this organization/,
    );
  });

  test("archiveEventType preserves attended rows and sets registeredCount cache to attended count", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 5 Lab");
    const dana = await addUser(
      ctx,
      orgId,
      "4",
      "Dana",
      "delivered+dana@resend.dev",
    );
    const { eventTypeId, seriesId, occurrence } = await createEvent(
      ctx,
      orgId,
      {
        slug: "archive-attended",
        capacity: 1,
      },
    );
    const attendedReg = await register(ctx.tHarley, orgId, occurrence._id);
    await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
      organizationId: orgId,
      registrationId: attendedReg.registrationId,
    });
    await ctx.tMaker.mutation(
      api.events.registrations.markAttendedRegistration,
      {
        organizationId: orgId,
        registrationId: attendedReg.registrationId,
      },
    );
    const waitlistedReg = await register(dana.t, orgId, occurrence._id);
    expect(waitlistedReg.status).toBe("waitlisted");

    await ctx.tMaker.mutation(api.events.eventTypes.archiveEventType, {
      organizationId: orgId,
      eventTypeId,
    });
    expect((await listSeries(ctx, orgId, seriesId))[0]).toMatchObject({
      status: "cancelled",
      registeredCount: 1,
    });
    expect((await regDoc(ctx, attendedReg.registrationId))?.status).toBe(
      "attended",
    );
    expect((await regDoc(ctx, waitlistedReg.registrationId))?.status).toBe(
      "cancelled",
    );
  });

  test("recountAndPromote skips auto-promotion in approval mode", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 5 Lab");
    const { eventTypeId, seriesId, occurrence } = await createEvent(
      ctx,
      orgId,
      {
        slug: "approval-waitlist",
        capacity: 1,
      },
    );
    const seatedReg = await register(ctx.tHarley, orgId, occurrence._id);
    expect(seatedReg.status).toBe("registered");
    const waitReg = await register(ctx.tMaker, orgId, occurrence._id);
    expect(waitReg.status).toBe("waitlisted");

    await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
      organizationId: orgId,
      eventTypeId,
      registrationMode: "approval",
    });
    expect(
      (await cancelReg(ctx.tHarley, orgId, seatedReg.registrationId))
        .promotedRegistrationId,
    ).toBeNull();
    expect((await regDoc(ctx, waitReg.registrationId))?.status).toBe(
      "waitlisted",
    );
    expect((await listSeries(ctx, orgId, seriesId))[0]?.registeredCount).toBe(
      0,
    );
  });

  test("pendingApproval cascades: cancel/complete occurrence and archive event type", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 5 Lab");

    for (const [slug, expectedOccStatus, trigger] of [
      [
        "pending-cancel",
        "cancelled",
        (ev: Awaited<ReturnType<typeof createEvent>>) =>
          ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
            organizationId: orgId,
            occurrenceId: ev.occurrence._id,
          }),
      ],
      [
        "pending-complete",
        "completed",
        (ev: Awaited<ReturnType<typeof createEvent>>) =>
          ctx.tMaker.mutation(api.events.occurrences.completeOccurrence, {
            organizationId: orgId,
            occurrenceId: ev.occurrence._id,
          }),
      ],
      [
        "pending-archive",
        "cancelled",
        (ev: Awaited<ReturnType<typeof createEvent>>) =>
          ctx.tMaker.mutation(api.events.eventTypes.archiveEventType, {
            organizationId: orgId,
            eventTypeId: ev.eventTypeId,
          }),
      ],
    ] as const) {
      const ev = await createEvent(ctx, orgId, {
        slug,
        capacity: 3,
        registrationMode: "approval",
      });
      const reg = await register(ctx.tHarley, orgId, ev.occurrence._id);
      expect(reg.status).toBe("pendingApproval");
      await trigger(ev);
      expect((await regDoc(ctx, reg.registrationId))?.status).toBe("cancelled");
      expect((await listSeries(ctx, orgId, ev.seriesId))[0]).toMatchObject({
        status: expectedOccStatus,
        registeredCount: 0,
      });
    }
  });

  test("exportOccurrenceCsv: staff-only, org-scoped, RFC4180 + formula mitigation", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 5 Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const { occurrence } = await createEvent(ctx, orgId, {
      slug: "csv-class",
      name: "CSV Class",
      capacity: 5,
    });
    const reg = await register(ctx.tHarley, orgId, occurrence._id);
    const doc = await regDoc(ctx, reg.registrationId);
    await patchDoc(ctx, "userProfile", harleyId, {
      name: '=HYPERLINK("http://evil","x"),Doe',
      email: "  =SUM(A1)\n@evil.test",
    });

    const exported = await ctx.tMaker.query(
      api.events.registrations.exportOccurrenceCsv,
      { organizationId: orgId, occurrenceId: occurrence._id },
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

    await rejects(
      ctx.tHarley.query(api.events.registrations.exportOccurrenceCsv, {
        organizationId: orgId,
        occurrenceId: occurrence._id,
      }),
      /insufficient-role/,
    );
    await rejects(
      ctx.tAera.query(api.events.registrations.exportOccurrenceCsv, {
        organizationId: orgId,
        occurrenceId: occurrence._id,
      }),
      /Not a member/,
    );
    const otherOrg = await createOrg(ctx, "Other CSV Org");
    await rejects(
      ctx.tMaker.query(api.events.registrations.exportOccurrenceCsv, {
        organizationId: otherOrg,
        occurrenceId: occurrence._id,
      }),
      /not found in this organization/,
    );
  });
});

describe("Phase 5 authz wrappers", () => {
  test("new authed endpoints reject anonymous and suspended actors", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 5 Lab");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    const { occurrence } = await createEvent(ctx, orgId, {
      slug: "authz-class",
      name: "Authz Class",
      capacity: 5,
    });
    const reg = await register(ctx.tHarley, orgId, occurrence._id);

    for (const call of [
      () => ctx.t.query(api.events.registrations.getMyRegistrations, {}),
      () => register(ctx.t, orgId, occurrence._id),
      () => submitFb(ctx.t, orgId, occurrence._id, 5, "anon"),
      () =>
        ctx.t.query(api.events.registrations.exportOccurrenceCsv, {
          organizationId: orgId,
          occurrenceId: occurrence._id,
        }),
      () => approveReg(ctx.t, orgId, reg.registrationId),
      () => rejectReg(ctx.t, orgId, reg.registrationId),
      () => transferReg(ctx.t, orgId, reg.registrationId, ctx.makerId),
      () => checkInByCode(ctx.t, orgId, "0000000000000000"),
      () => listFb(ctx.t, orgId, occurrence._id),
      () => myFb(ctx.t, orgId, occurrence._id),
    ]) {
      await rejects(call(), /Unauthenticated/);
    }

    await ctx.t.mutation(internal.identity.profiles.setProfileBanState, {
      profileId: harleyId,
      suspended: true,
      reason: "test suspension",
    });
    for (const call of [
      () => ctx.tHarley.query(api.events.registrations.getMyRegistrations, {}),
      () => submitFb(ctx.tHarley, orgId, occurrence._id, 5, "suspended"),
      () =>
        ctx.tHarley.query(api.events.registrations.exportOccurrenceCsv, {
          organizationId: orgId,
          occurrenceId: occurrence._id,
        }),
      () => approveReg(ctx.tHarley, orgId, reg.registrationId),
      () => rejectReg(ctx.tHarley, orgId, reg.registrationId),
      () => transferReg(ctx.tHarley, orgId, reg.registrationId, ctx.makerId),
      () => checkInByCode(ctx.tHarley, orgId, "0000000000000000"),
      () => listFb(ctx.tHarley, orgId, occurrence._id),
      () => myFb(ctx.tHarley, orgId, occurrence._id),
    ]) {
      await rejects(call(), /suspended/);
    }
    expect(reg.status).toBe("registered");
  });
});

describe("Phase 5 feedback surveys", () => {
  test("submit/list/getMyFeedback: timing, attendee gate, validation, duplicate, privacy, isolation", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 5 Lab");
    const dana = await addUser(
      ctx,
      orgId,
      "4",
      "Dana",
      "delivered+dana@resend.dev",
    );
    const { occurrence } = await createEvent(ctx, orgId, {
      slug: "feedback-class",
      name: "Feedback Class",
      capacity: 5,
    });
    const reg = await register(ctx.tHarley, orgId, occurrence._id);
    const danaReg = await register(dana.t, orgId, occurrence._id);

    await rejects(
      submitFb(ctx.tAera, orgId, occurrence._id, 5, "Not a member"),
      /Not a member/,
    );
    await rejects(
      submitFb(dana.t, orgId, occurrence._id, 5, "Too early"),
      /Feedback opens after the occurrence ends/,
    );

    for (const registrationId of [reg.registrationId, danaReg.registrationId]) {
      await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
        organizationId: orgId,
        registrationId,
      });
    }
    await ctx.tMaker.mutation(
      api.events.registrations.markAttendedRegistration,
      {
        organizationId: orgId,
        registrationId: danaReg.registrationId,
      },
    );

    await rejects(
      submitFb(ctx.tHarley, orgId, occurrence._id, 5, "Not over yet"),
      /Feedback opens after the occurrence ends/,
    );

    for (const [actor, rating, comment] of [
      [ctx.tHarley, 0, "bad"],
      [ctx.tHarley, 6, "bad"],
      [dana.t, 3.5, "bad"],
      [dana.t, 5, "x".repeat(2001)],
    ] as const) {
      await rejects(
        submitFb(actor, orgId, occurrence._id, rating, comment),
        /rating|comment/,
      );
    }

    await ctx.tMaker.mutation(api.events.occurrences.completeOccurrence, {
      organizationId: orgId,
      occurrenceId: occurrence._id,
    });
    expect(
      (await submitFb(ctx.tHarley, orgId, occurrence._id, 5, "Great workshop"))
        .feedbackId,
    ).toBeDefined();
    await rejects(
      submitFb(ctx.tHarley, orgId, occurrence._id, 4, "Duplicate"),
      /already submitted/,
    );

    expect(await myFb(ctx.tHarley, orgId, occurrence._id)).toMatchObject({
      rating: 5,
      comment: "Great workshop",
      occurrenceId: occurrence._id,
    });
    expect(await myFb(dana.t, orgId, occurrence._id)).toBeNull();

    await rejects(
      submitFb(ctx.tMaker, orgId, occurrence._id, 5, "Not registered"),
      /checked-in or attended/,
    );
    await submitFb(dana.t, orgId, occurrence._id, 4, "Good");

    await rejects(
      listFb(ctx.tHarley, orgId, occurrence._id),
      /insufficient-role/,
    );
    const listed = await listFb(ctx.tMaker, orgId, occurrence._id);
    expect(listed).toMatchObject({
      summary: { count: 2, averageRating: 4.5, truncated: false },
      isDone: true,
    });
    expect(listed.page).toHaveLength(2);
    const harleyRow = listed.page.find((r) => r.participantName === "Harley");
    expect(harleyRow).toMatchObject({ rating: 5, comment: "Great workshop" });
    expect(typeof harleyRow?.createdAt).toBe("number");
    for (const row of listed.page) {
      expect(Object.keys(row).sort()).toEqual(
        ["_id", "participantName", "rating", "comment", "createdAt"].sort(),
      );
    }
    const serialized = JSON.stringify(listed);
    for (const secret of [
      "resend.dev",
      "participantProfileId",
      "registrationId",
    ]) {
      expect(serialized).not.toContain(secret);
    }

    const emptyEvent = await createEvent(ctx, orgId, {
      slug: "no-feedback",
      name: "No Feedback",
      capacity: 5,
    });
    expect(
      await listFb(ctx.tMaker, orgId, emptyEvent.occurrence._id),
    ).toMatchObject({
      page: [],
      summary: { count: 0, averageRating: null, truncated: false },
      isDone: true,
    });

    expect(
      (await auditNames(ctx, orgId)).filter((a) => a === "feedback.submitted"),
    ).toHaveLength(2);

    const pagedEvent = await createEvent(ctx, orgId, {
      slug: "feedback-paged-summary",
      name: "Feedback Paged Summary",
      capacity: 5,
    });
    const pageReg = await register(
      ctx.tMaker,
      orgId,
      pagedEvent.occurrence._id,
    );
    await ctx.t.run(async (c) => {
      for (const [index, rating] of [5, 5, 5, 1, 1].entries()) {
        await c.db.insert("eventFeedback", {
          organizationId: orgId,
          occurrenceId: pagedEvent.occurrence._id,
          registrationId: pageReg.registrationId,
          participantProfileId: ctx.makerId,
          rating,
          comment: `rating-${index}`,
        });
      }
    });
    const firstPage = await ctx.tMaker.query(api.events.feedback.listFeedback, {
      organizationId: orgId,
      occurrenceId: pagedEvent.occurrence._id,
      paginationOpts: { numItems: 3, cursor: null },
    });
    expect(firstPage.isDone).toBe(false);
    const secondPage = await ctx.tMaker.query(
      api.events.feedback.listFeedback,
      {
        organizationId: orgId,
        occurrenceId: pagedEvent.occurrence._id,
        paginationOpts: {
          numItems: 3,
          cursor: firstPage.continueCursor,
        },
        includeSummary: true,
      },
    );
    expect(secondPage).toMatchObject({
      isDone: true,
      summary: { count: 5, averageRating: 3.4, truncated: false },
    });
    expect(secondPage.page).toHaveLength(2);

    const orgKey = "organizations:summary" as Id<"organizations">;
    const occKey = "occurrences:summary" as Id<"occurrences">;
    const profileKey = "userProfile:summary" as Id<"userProfile">;
    const feedbackRows = [5, 5, 5, 1, 1].map((rating, index) => ({
      _id: `eventFeedback:summary-${index}` as Id<"eventFeedback">,
      _creationTime: index,
      organizationId: orgKey,
      occurrenceId: occKey,
      registrationId: "registrations:summary" as Id<"registrations">,
      participantProfileId: profileKey,
      rating,
      comment: `fake-${index}`,
    }));
    const fakeSummaryCtx = {
      db: {
        get: async (table: string) => {
          if (table === "occurrences") {
            return { _id: occKey, organizationId: orgKey };
          }
          if (table === "userProfile") {
            return { _id: profileKey, name: "Participant" };
          }
          return null;
        },
        query: () => {
          const chain = {
            order: () => chain,
            paginate: async () => ({
              page: feedbackRows.slice(0, 3),
              isDone: true,
              continueCursor: "truncated-cursor",
            }),
            take: async (limit: number) =>
              feedbackRows.slice(0, Math.min(limit, feedbackRows.length)),
          };
          return { withIndex: () => chain };
        },
      },
    };
    const endCursorSummary = await listFeedbackForOccurrence(
      fakeSummaryCtx as never,
      {
        organizationId: orgKey,
        occurrenceId: occKey,
        paginationOpts: {
          numItems: 3,
          cursor: null,
          endCursor: "truncated-cursor",
        },
        includeSummary: true,
      },
    );
    expect(endCursorSummary.summary).toEqual({
      count: 5,
      averageRating: 3.4,
      truncated: false,
    });

    await rejects(listFb(ctx.tAera, orgId, occurrence._id), /Not a member/);
    await rejects(myFb(ctx.tAera, orgId, occurrence._id), /Not a member/);
    const otherOrg = await createOrg(ctx, "Other Feedback Org");
    await rejects(
      listFb(ctx.tMaker, otherOrg, occurrence._id),
      /not found in this organization/,
    );
    await rejects(
      myFb(ctx.tMaker, otherOrg, occurrence._id),
      /not found in this organization/,
    );
  });

  test("submitFeedback rejects cancelled occurrence and accepts scheduled occurrence after endsAt", async () => {
    const ctx = await setupUsers();
    const orgId = await setupOrg(ctx, "Phase 5 Lab");
    const cancelledEvent = await createEvent(ctx, orgId, {
      slug: "feedback-cancelled",
      name: "Feedback Cancelled",
      capacity: 5,
    });
    const cancelledReg = await register(
      ctx.tHarley,
      orgId,
      cancelledEvent.occurrence._id,
    );
    await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
      organizationId: orgId,
      registrationId: cancelledReg.registrationId,
    });
    await ctx.tMaker.mutation(
      api.events.registrations.markAttendedRegistration,
      {
        organizationId: orgId,
        registrationId: cancelledReg.registrationId,
      },
    );
    await ctx.tMaker.mutation(api.events.occurrences.cancelOccurrence, {
      organizationId: orgId,
      occurrenceId: cancelledEvent.occurrence._id,
    });
    await rejects(
      submitFb(
        ctx.tHarley,
        orgId,
        cancelledEvent.occurrence._id,
        5,
        "Cancelled",
      ),
      /Feedback is closed for this occurrence/,
    );

    const endedEvent = await createEvent(ctx, orgId, {
      slug: "feedback-ended",
      name: "Feedback Ended",
      capacity: 5,
    });
    const endedReg = await register(
      ctx.tHarley,
      orgId,
      endedEvent.occurrence._id,
    );
    await ctx.tMaker.mutation(api.events.registrations.checkInRegistration, {
      organizationId: orgId,
      registrationId: endedReg.registrationId,
    });
    await patchDoc(ctx, "occurrences", endedEvent.occurrence._id, {
      endsAt: Date.now() - 1000,
    });
    expect(
      (
        await submitFb(
          ctx.tHarley,
          orgId,
          endedEvent.occurrence._id,
          4,
          "Ended scheduled occurrence",
        )
      ).feedbackId,
    ).toBeDefined();
  });
});
