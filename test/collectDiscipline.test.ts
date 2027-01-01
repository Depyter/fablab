import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../convex/_generated/server";
import {
  MAX_LIST_SCAN as EVENTS_MAX_LIST_SCAN,
  getMyRegistrations,
  getMyRegistrationsPage,
  listFeedbackForOccurrence,
  listFeedbackForOccurrencePage,
  listOccurrencesBySeries,
  listOccurrencesBySeriesPage,
  listRegistrationsForOccurrence,
  listRegistrationsForOccurrencePage,
  MAX_FEEDBACK_SUMMARY_SCAN,
} from "../convex/events/service";
import {
  MAX_LIST_SCAN as IDENTITY_MAX_LIST_SCAN,
  listMyOrganizations,
  listMyOrganizationsPage,
  listOrgMemberProfileIds,
  listOrgMemberProfileIdsPage,
  listOrgMemberships,
  listOrgMembershipsPage,
  MAX_ORG_MEMBERSHIP_LIST_LIMIT,
} from "../convex/identity/service";
import { collectAllPages, DAY_MS, HOUR_MS, MINUTE_MS } from "./fixtures";
import { setupUsers } from "./helper";

const insertUser = (
  c: MutationCtx,
  userId: string,
  name: string,
  email: string,
) =>
  c.db.insert("userProfile", {
    userId,
    name,
    email,
    privileges: [],
    accountStatus: "active",
  });

const insertActiveOrg = (c: MutationCtx, name: string, slug: string) =>
  c.db.insert("organizations", {
    name,
    slug,
    timeZone: "Asia/Manila",
    currency: "PHP",
    status: "active",
  });

const insertMem = (
  c: MutationCtx,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
  role: Doc<"memberships">["role"] = "member",
  status: Doc<"memberships">["status"] = "active",
) =>
  c.db.insert("memberships", { organizationId, userProfileId, role, status });

async function seedEventGraph(
  c: MutationCtx,
  opts: {
    name: string;
    slug: string;
    capacity?: number;
    startsAt?: number;
    endsAt?: number;
    occurrenceCount?: number;
    ownerId?: Id<"userProfile">;
  },
) {
  const organizationId = await insertActiveOrg(c, opts.name, opts.slug);
  if (opts.ownerId) await insertMem(c, organizationId, opts.ownerId, "owner");
  const eventTypeId = await c.db.insert("eventTypes", {
    organizationId,
    name: `${opts.name} Type`,
    slug: `${opts.slug}-type`,
    description: "fixture",
    timeZone: "Asia/Manila",
    durationMinutes: 60,
    capacity: opts.capacity ?? 100,
    visibility: "public",
    status: "active",
    moderationStatus: "clean",
  });
  const startsAt = opts.startsAt ?? Date.now() + DAY_MS;
  const endsAt = opts.endsAt ?? startsAt + HOUR_MS;
  const eventSeriesId = await c.db.insert("eventSeries", {
    organizationId,
    eventTypeId,
    firstStartTime: startsAt,
    firstEndTime: endsAt,
    mode: "single",
    status: "active",
  });
  const occurrenceIds: Array<Id<"occurrences">> = [];
  for (let i = 0; i < (opts.occurrenceCount ?? 1); i += 1) {
    occurrenceIds.push(
      await c.db.insert("occurrences", {
        organizationId,
        eventSeriesId,
        eventTypeId,
        startsAt: startsAt + i * MINUTE_MS,
        endsAt: endsAt + i * MINUTE_MS,
        capacity: opts.capacity ?? 100,
        registeredCount: 0,
        status: "scheduled",
        resourceIds: [],
        materialIds: [],
      }),
    );
  }
  return { organizationId, eventTypeId, eventSeriesId, occurrenceIds };
}

describe("bounded cursor-paginated client-facing lists", () => {
  test("bounded list scan constants stay aligned at 1000", () => {
    expect(EVENTS_MAX_LIST_SCAN).toBe(1000);
    expect(IDENTITY_MAX_LIST_SCAN).toBe(1000);
    expect(MAX_ORG_MEMBERSHIP_LIST_LIMIT).toBe(1000);
  });

  test("multi-page cursor pagination traverses disjoint pages with exact-cap look-ahead", async () => {
    const { t, makerId, harleyId } = await setupUsers();
    const total = 15;
    const pageSize = 4;
    const allPages = <T>(
      fn: (
        ctx: QueryCtx,
        cursor?: string,
      ) => Promise<{
        items: T[];
        hasMore: boolean;
        truncated: boolean;
        nextCursor?: string;
      }>,
    ) => collectAllPages((cursor) => t.run((ctx) => fn(ctx, cursor)));

    const fixture = await t.run(async (ctx) => {
      const { organizationId, eventTypeId, eventSeriesId, occurrenceIds } =
        await seedEventGraph(ctx, {
          name: "Pagination Org Primary",
          slug: "pagination-org-primary",
          occurrenceCount: total,
        });
      const occurrenceId = occurrenceIds[0];
      if (!occurrenceId) throw new Error("missing occurrence fixture");

      const statuses = ["registered", "confirmed", "waitlisted"] as const;
      const registrationIds: Array<Id<"registrations">> = [];
      for (let i = 0; i < total; i += 1) {
        registrationIds.push(
          await ctx.db.insert("registrations", {
            organizationId,
            occurrenceId,
            eventTypeId,
            participantProfileId: i % 2 === 0 ? makerId : harleyId,
            status: statuses[i % statuses.length] ?? "registered",
          }),
        );
      }
      const registrationId = registrationIds[0];
      if (!registrationId) throw new Error("missing registration fixture");

      const feedbackIds: Array<Id<"eventFeedback">> = [];
      for (let i = 0; i < total; i += 1) {
        feedbackIds.push(
          await ctx.db.insert("eventFeedback", {
            organizationId,
            occurrenceId,
            registrationId,
            participantProfileId: makerId,
            rating: (i % 5) + 1,
            comment: `feedback-${i}`,
          }),
        );
      }

      // 15 memberships in the primary org across distinct profiles + 15 orgs
      // for makerId so both listOrgMembershipsPage and listMyOrganizationsPage
      // span multiple pages.
      const orgMembershipIds: Array<Id<"memberships">> = [];
      const myOrgIds: Array<Id<"organizations">> = [];
      for (let i = 0; i < total; i += 1) {
        const pid = await insertUser(
          ctx,
          `page-user-${i}`,
          `Page User ${i}`,
          `page-user-${i}@example.test`,
        );
        orgMembershipIds.push(await insertMem(ctx, organizationId, pid));
        const orgId = await insertActiveOrg(
          ctx,
          `My Org ${i}`,
          `my-org-page-${i}`,
        );
        myOrgIds.push(orgId);
        await insertMem(ctx, orgId, makerId);
      }

      return {
        organizationId,
        eventSeriesId,
        occurrenceId,
        occurrenceIds,
        registrationIds,
        feedbackIds,
        orgMembershipIds,
        myOrgIds,
      };
    });

    const {
      organizationId,
      eventSeriesId,
      occurrenceId,
      occurrenceIds,
      registrationIds,
      feedbackIds,
      orgMembershipIds,
      myOrgIds,
    } = fixture;

    // 1. listOccurrencesBySeriesPage
    const occPages = await allPages((ctx, cursor) =>
      listOccurrencesBySeriesPage(ctx, {
        organizationId,
        viewerIsStaff: true,
        seriesId: eventSeriesId,
        limit: pageSize,
        cursor,
      }),
    );
    expect(occPages.pageCount).toBe(4);
    expect(occPages.items.map((o) => o._id)).toEqual(occurrenceIds);
    const occExact = await t.run((ctx) =>
      listOccurrencesBySeriesPage(ctx, {
        organizationId,
        viewerIsStaff: true,
        seriesId: eventSeriesId,
        limit: total,
      }),
    );
    expect(occExact.items).toHaveLength(total);
    expect(occExact.hasMore).toBe(false);
    expect(occExact.truncated).toBe(false);

    // 2. listRegistrationsForOccurrencePage (staff across mixed statuses)
    const regPages = await allPages((ctx, cursor) =>
      listRegistrationsForOccurrencePage(ctx, {
        organizationId,
        occurrenceId,
        viewerProfileId: makerId,
        viewerIsStaff: true,
        limit: pageSize,
        cursor,
      }),
    );
    expect(regPages.pageCount).toBe(4);
    expect(new Set(regPages.items.map((r) => r._id))).toEqual(
      new Set(registrationIds),
    );
    expect(regPages.items).toHaveLength(total);

    // Non-staff sees only their own rows via by_occurrence_participant.
    const harleyRegPages = await allPages((ctx, cursor) =>
      listRegistrationsForOccurrencePage(ctx, {
        organizationId,
        occurrenceId,
        viewerProfileId: harleyId,
        viewerIsStaff: false,
        limit: 3,
        cursor,
      }),
    );
    expect(harleyRegPages.items).toHaveLength(7);
    expect(
      harleyRegPages.items.every((r) => r.participantProfileId === harleyId),
    ).toBe(true);
    expect(harleyRegPages.items.every((r) => r.participantEmail === null)).toBe(
      true,
    );

    // 3. getMyRegistrationsPage
    const myRegPages = await allPages((ctx, cursor) =>
      getMyRegistrationsPage(ctx, {
        organizationId,
        participantProfileId: makerId,
        limit: 3,
        cursor,
      }),
    );
    expect(myRegPages.items).toHaveLength(8);
    expect(new Set(myRegPages.items.map((r) => r._id)).size).toBe(8);

    // 4. listFeedbackForOccurrencePage
    const fbPages = await allPages((ctx, cursor) =>
      listFeedbackForOccurrencePage(ctx, {
        organizationId,
        occurrenceId,
        limit: pageSize,
        cursor,
      }),
    );
    expect(fbPages.pageCount).toBe(4);
    expect(new Set(fbPages.items.map((feedback) => feedback._id))).toEqual(
      new Set(feedbackIds),
    );
    const fbPage = (cursor?: string, includeSummary?: boolean) =>
      t.run((ctx) =>
        listFeedbackForOccurrencePage(ctx, {
          organizationId,
          occurrenceId,
          limit: pageSize,
          ...(cursor ? { cursor } : {}),
          ...(includeSummary !== undefined ? { includeSummary } : {}),
        }),
      );
    const firstFb = await fbPage();
    expect(firstFb.summary).toEqual({
      count: total,
      averageRating: 3,
      truncated: false,
    });
    expect((await fbPage(firstFb.nextCursor)).summary).toBeNull();
    expect((await fbPage(firstFb.nextCursor, true)).summary).toEqual({
      count: total,
      averageRating: 3,
      truncated: false,
    });

    // 5. listOrgMembershipsPage
    const orgMemberPages = await allPages((ctx, cursor) =>
      listOrgMembershipsPage(ctx, {
        organizationId,
        limit: pageSize,
        cursor,
      }),
    );
    expect(orgMemberPages.pageCount).toBe(4);
    expect(new Set(orgMemberPages.items.map((m) => m._id))).toEqual(
      new Set(orgMembershipIds),
    );

    // 6. listMyOrganizationsPage
    const myOrgPages = await allPages((ctx, cursor) =>
      listMyOrganizationsPage(ctx, {
        userProfileId: makerId,
        limit: pageSize,
        cursor,
      }),
    );
    expect(myOrgPages.pageCount).toBe(4);
    expect(myOrgPages.items.map((o) => o._id)).toEqual(myOrgIds);
  });

  test("all 6 list endpoints and service helpers never crash when >1000 rows exist and traverse completely", async () => {
    const { t, tMaker, makerId } = await setupUsers();
    const cap = EVENTS_MAX_LIST_SCAN;
    const total = cap + 3;

    const { organizationId, eventSeriesId, occurrenceId } = await t.run(
      async (ctx) => {
        const graph = await seedEventGraph(ctx, {
          name: "Collect Discipline Org",
          slug: "collect-discipline-org",
          capacity: total + 10,
          occurrenceCount: total,
          ownerId: makerId,
        });
        const occId = graph.occurrenceIds[0];
        if (!occId) throw new Error("missing occurrence fixture");

        let registrationId: Id<"registrations"> | undefined;
        for (let i = 0; i < total; i += 1) {
          const inserted = await ctx.db.insert("registrations", {
            organizationId: graph.organizationId,
            occurrenceId: occId,
            eventTypeId: graph.eventTypeId,
            participantProfileId: makerId,
            status: "registered",
          });
          registrationId ??= inserted;
        }
        if (!registrationId) throw new Error("missing registration fixture");

        for (let i = 0; i < total; i += 1) {
          await ctx.db.insert("eventFeedback", {
            organizationId: graph.organizationId,
            occurrenceId: occId,
            registrationId,
            participantProfileId: makerId,
            rating: 5,
            comment: `feedback-${i}`,
          });
        }
        // Already inserted 1 owner membership above; add total - 1 more so total rows exist.
        for (let i = 1; i < total; i += 1) {
          await insertMem(ctx, graph.organizationId, makerId);
        }
        return {
          organizationId: graph.organizationId,
          eventSeriesId: graph.eventSeriesId,
          occurrenceId: occId,
        };
      },
    );

    const assertBoundedAndPaged = async <T extends { _id: unknown }>(opts: {
      endpoint?: () => Promise<unknown[]>;
      unpaged: (ctx: QueryCtx) => Promise<unknown[]>;
      paged: (
        ctx: QueryCtx,
        cursor?: string,
      ) => Promise<{
        items: T[];
        hasMore: boolean;
        truncated: boolean;
        nextCursor?: string;
      }>;
      distinct?: boolean;
    }) => {
      if (opts.endpoint) expect(await opts.endpoint()).toHaveLength(cap);
      await expect(t.run(opts.unpaged)).resolves.toHaveLength(cap);
      const all = await collectAllPages((cursor) =>
        t.run((ctx) => opts.paged(ctx, cursor)),
      );
      expect(all.pageCount).toBe(2);
      expect(all.items).toHaveLength(total);
      if (opts.distinct !== false) {
        expect(new Set(all.items.map((r) => r._id)).size).toBe(total);
      }
    };

    // 1. listOccurrencesBySeries (endpoint + paginated traversal)
    await assertBoundedAndPaged({
      endpoint: () =>
        tMaker.query(api.events.occurrences.listOccurrencesBySeries, {
          organizationId,
          seriesId: eventSeriesId,
        }),
      unpaged: (ctx) =>
        listOccurrencesBySeries(ctx, {
          organizationId,
          viewerIsStaff: true,
          seriesId: eventSeriesId,
        }),
      paged: (ctx, cursor) =>
        listOccurrencesBySeriesPage(ctx, {
          organizationId,
          viewerIsStaff: true,
          seriesId: eventSeriesId,
          cursor,
        }),
    });

    // 2. listRegistrationsForOccurrence
    await assertBoundedAndPaged({
      endpoint: () =>
        tMaker.query(api.events.registrations.listRegistrationsForOccurrence, {
          organizationId,
          occurrenceId,
        }),
      unpaged: (ctx) =>
        listRegistrationsForOccurrence(ctx, {
          organizationId,
          occurrenceId,
          viewerProfileId: makerId,
          viewerIsStaff: true,
        }),
      paged: (ctx, cursor) =>
        listRegistrationsForOccurrencePage(ctx, {
          organizationId,
          occurrenceId,
          viewerProfileId: makerId,
          viewerIsStaff: true,
          cursor,
        }),
    });

    // 3. getMyRegistrations
    await assertBoundedAndPaged({
      endpoint: () =>
        tMaker.query(api.events.registrations.getMyRegistrations, {
          organizationId,
        }),
      unpaged: (ctx) =>
        getMyRegistrations(ctx, {
          organizationId,
          participantProfileId: makerId,
        }),
      paged: (ctx, cursor) =>
        getMyRegistrationsPage(ctx, {
          organizationId,
          participantProfileId: makerId,
          cursor,
        }),
    });

    // 4. listFeedbackForOccurrence (public endpoint cursor + bounded summary)
    const fbFirst = await tMaker.query(api.events.feedback.listFeedback, {
      organizationId,
      occurrenceId,
    });
    expect(fbFirst.rows).toHaveLength(cap);
    expect(fbFirst.truncated).toBe(true);
    expect(fbFirst.hasMore).toBe(true);
    expect(typeof fbFirst.nextCursor).toBe("string");
    expect(fbFirst.summary).toEqual({
      count: total,
      averageRating: 5,
      truncated: false,
    });
    const fbSecond = await tMaker.query(api.events.feedback.listFeedback, {
      organizationId,
      occurrenceId,
      cursor: fbFirst.nextCursor,
    });
    expect(fbSecond.rows).toHaveLength(3);
    expect(fbSecond.truncated).toBe(false);
    expect(fbSecond.hasMore).toBe(false);
    expect(fbSecond.nextCursor).toBeUndefined();
    expect(fbSecond.summary).toBeNull();
    const fbAll = await collectAllPages((cursor) =>
      t.run((ctx) =>
        listFeedbackForOccurrencePage(ctx, {
          organizationId,
          occurrenceId,
          cursor,
        }),
      ),
    );
    expect(fbAll.pageCount).toBe(2);
    expect(fbAll.items).toHaveLength(total);
    expect(new Set(fbAll.items.map((feedback) => feedback._id)).size).toBe(
      total,
    );
    await expect(
      t.run((ctx) =>
        listFeedbackForOccurrence(ctx, { organizationId, occurrenceId }),
      ),
    ).resolves.toMatchObject({
      summary: { count: total, averageRating: 5, truncated: false },
      truncated: true,
      hasMore: true,
    });

    // 5. listOrgMemberships
    await assertBoundedAndPaged({
      unpaged: (ctx) => listOrgMemberships(ctx, organizationId),
      paged: (ctx, cursor) =>
        listOrgMembershipsPage(ctx, { organizationId, cursor }),
    });
    // 6. listMyOrganizations
    await assertBoundedAndPaged({
      endpoint: () =>
        tMaker.query(api.identity.organizations.listMyOrganizations, {}),
      unpaged: (ctx) => listMyOrganizations(ctx, { userProfileId: makerId }),
      paged: (ctx, cursor) =>
        listMyOrganizationsPage(ctx, { userProfileId: makerId, cursor }),
      distinct: false,
    });
  }, 30_000);

  test("listFeedback summary caps strictly at MAX_FEEDBACK_SUMMARY_SCAN (2000) and reports summary.truncated", async () => {
    const { t, tMaker, makerId } = await setupUsers();
    const { organizationId, occurrenceId, registrationId } = await t.run(
      async (ctx) => {
        const startsAt = Date.now() - 2 * HOUR_MS;
        const graph = await seedEventGraph(ctx, {
          name: "Feedback Summary Cap Org",
          slug: "feedback-summary-cap-org",
          capacity: 5000,
          startsAt,
          endsAt: startsAt + HOUR_MS,
          ownerId: makerId,
        });
        const occId = graph.occurrenceIds[0];
        if (!occId) throw new Error("missing occurrence");
        await ctx.db.patch("occurrences", occId, {
          registeredCount: 1,
          status: "completed",
        });
        const regId = await ctx.db.insert("registrations", {
          organizationId: graph.organizationId,
          occurrenceId: occId,
          eventTypeId: graph.eventTypeId,
          participantProfileId: makerId,
          status: "attended",
        });
        for (let i = 0; i < MAX_FEEDBACK_SUMMARY_SCAN; i += 1) {
          await ctx.db.insert("eventFeedback", {
            organizationId: graph.organizationId,
            occurrenceId: occId,
            registrationId: regId,
            participantProfileId: makerId,
            rating: 4,
            comment: `fb-${i}`,
          });
        }
        return {
          organizationId: graph.organizationId,
          occurrenceId: occId,
          registrationId: regId,
        };
      },
    );

    expect(MAX_FEEDBACK_SUMMARY_SCAN).toBe(2000);
    const listFb = (includeSummary?: boolean) =>
      tMaker.query(api.events.feedback.listFeedback, {
        organizationId,
        occurrenceId,
        limit: 5,
        ...(includeSummary === undefined ? {} : { includeSummary }),
      });

    const exactAtCap = await listFb();
    expect(exactAtCap.rows).toHaveLength(5);
    expect(exactAtCap.truncated).toBe(true);
    expect(exactAtCap.summary).toEqual({
      count: MAX_FEEDBACK_SUMMARY_SCAN,
      averageRating: 4,
      truncated: false,
    });

    await t.run((ctx) =>
      ctx.db.insert("eventFeedback", {
        organizationId,
        occurrenceId,
        registrationId,
        participantProfileId: makerId,
        rating: 5,
        comment: "fb-overflow",
      }),
    );
    const overCap = await listFb();
    expect(overCap.rows).toHaveLength(5);
    expect(overCap.summary).toEqual({
      count: MAX_FEEDBACK_SUMMARY_SCAN,
      averageRating: 4,
      truncated: true,
    });
    expect((await listFb(false)).summary).toBeNull();
  }, 30_000);

  test("listOrgMemberProfileIds fails closed past cap while listOrgMemberProfileIdsPage paginates past suspended/duplicate rows", async () => {
    const { t } = await setupUsers();
    const { orgId, expected } = await t.run(async (ctx) => {
      const id = await insertActiveOrg(
        ctx,
        "Member Profile Ids Org",
        "member-profile-ids-org",
      );
      const activeIds: Array<Id<"userProfile">> = [];
      for (let i = 0; i < 12; i += 1) {
        const pid = await insertUser(
          ctx,
          `member-id-user-${i}`,
          `Member ${i}`,
          `member-id-${i}@example.test`,
        );
        if (i % 3 === 0) {
          // Suspended rows must be skipped without stalling pagination.
          await insertMem(ctx, id, pid, "member", "suspended");
        } else {
          activeIds.push(pid);
          await insertMem(ctx, id, pid);
          // Duplicate active membership for same profile must be deduplicated across pages.
          if (i % 2 === 0) await insertMem(ctx, id, pid, "staff");
        }
      }
      return {
        orgId: id,
        expected: [...activeIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      };
    });

    expect(await t.run((ctx) => listOrgMemberProfileIds(ctx, orgId))).toEqual(
      expected,
    );
    const paged = await collectAllPages((cursor) =>
      t.run((ctx) =>
        listOrgMemberProfileIdsPage(ctx, {
          organizationId: orgId,
          limit: 2,
          cursor,
        }),
      ),
    );
    expect(paged.items).toEqual(expected);
    expect(new Set(paged.items).size).toBe(expected.length);

    // Exactly at the cap (1000 memberships): the unpaged helper succeeds.
    const bigOrgId = await t.run(async (ctx) => {
      const id = await insertActiveOrg(
        ctx,
        "Big Member Ids Org",
        "big-member-ids-org",
      );
      for (let i = 0; i < MAX_ORG_MEMBERSHIP_LIST_LIMIT; i += 1) {
        const pid = await insertUser(
          ctx,
          `big-member-${i}`,
          `Big ${i}`,
          `big-${i}@example.test`,
        );
        await insertMem(ctx, id, pid);
      }
      return id;
    });
    const atCap = await t.run((ctx) => listOrgMemberProfileIds(ctx, bigOrgId));
    expect(atCap).toHaveLength(MAX_ORG_MEMBERSHIP_LIST_LIMIT);

    // Past cap (>1000 memberships): listOrgMemberProfileIds fails closed instead of silently dropping.
    await t.run(async (ctx) => {
      for (
        let i = MAX_ORG_MEMBERSHIP_LIST_LIMIT;
        i < MAX_ORG_MEMBERSHIP_LIST_LIMIT + 2;
        i += 1
      ) {
        const pid = await insertUser(
          ctx,
          `big-member-${i}`,
          `Big ${i}`,
          `big-${i}@example.test`,
        );
        await insertMem(ctx, bigOrgId, pid);
      }
    });
    await expect(
      t.run((ctx) => listOrgMemberProfileIds(ctx, bigOrgId)),
    ).rejects.toThrow(/use listOrgMemberProfileIdsPage/);
    const bigPaged = await collectAllPages((cursor) =>
      t.run((ctx) =>
        listOrgMemberProfileIdsPage(ctx, { organizationId: bigOrgId, cursor }),
      ),
    );
    expect(bigPaged.items).toHaveLength(MAX_ORG_MEMBERSHIP_LIST_LIMIT + 2);
    expect(new Set(bigPaged.items).size).toBe(
      MAX_ORG_MEMBERSHIP_LIST_LIMIT + 2,
    );
  }, 30_000);

  test("getMyRegistrationsPage and listMyOrganizationsPage advance cursor past skipped rows and avoid false hasMore", async () => {
    const { t, makerId } = await setupUsers();
    const fixture = await t.run(async (ctx) => {
      const target = await seedEventGraph(ctx, {
        name: "Target Reg Org",
        slug: "target-reg-org",
      });
      const other = await seedEventGraph(ctx, {
        name: "Other Reg Org",
        slug: "other-reg-org",
      });
      const targetOcc = target.occurrenceIds[0];
      const otherOcc = other.occurrenceIds[0];
      if (!targetOcc || !otherOcc) throw new Error("missing occurrences");
      const addReg = (g: typeof target, occurrenceId: Id<"occurrences">) =>
        ctx.db.insert("registrations", {
          organizationId: g.organizationId,
          occurrenceId,
          eventTypeId: g.eventTypeId,
          participantProfileId: makerId,
          status: "registered",
        });

      // Descending order will visit newest -> oldest:
      // 3 trailing foreign rows (oldest), then 1 target match, then 10 foreign rows, then 2 target matches (newest).
      for (let i = 0; i < 3; i += 1) await addReg(other, otherOcc);
      const matchOldest = await addReg(target, targetOcc);
      for (let i = 0; i < 10; i += 1) await addReg(other, otherOcc);
      const matchMid = await addReg(target, targetOcc);
      const matchNewest = await addReg(target, targetOcc);

      // listMyOrganizationsPage: interleave deleted-org dangling memberships and trailing dangling memberships.
      const myUser = await insertUser(
        ctx,
        "dangling-org-user",
        "Dangling User",
        "dangling@example.test",
      );
      const liveOrg1 = await insertActiveOrg(ctx, "Live Org 1", "live-org-1");
      await insertMem(ctx, liveOrg1, myUser);
      // Dangling middle memberships (org deleted)
      const deletedOrg = await insertActiveOrg(
        ctx,
        "Deleted Org",
        "deleted-org",
      );
      await ctx.db.delete("organizations", deletedOrg);
      for (let i = 0; i < 8; i += 1) await insertMem(ctx, deletedOrg, myUser);
      const liveOrg2 = await insertActiveOrg(ctx, "Live Org 2", "live-org-2");
      await insertMem(ctx, liveOrg2, myUser);
      // Trailing dangling memberships after the last live org
      for (let i = 0; i < 5; i += 1) await insertMem(ctx, deletedOrg, myUser);

      return {
        targetOrg: target.organizationId,
        expectedRegIds: [matchNewest, matchMid, matchOldest],
        myUser,
        expectedOrgIds: [liveOrg1, liveOrg2],
      };
    });

    // getMyRegistrationsPage: page 1 (limit 2) skips the 10 middle foreign rows,
    // page 2 immediately gets matchOldest and skips the 3 trailing foreign rows => hasMore: false.
    const regP1 = await t.run((ctx) =>
      getMyRegistrationsPage(ctx, {
        organizationId: fixture.targetOrg,
        participantProfileId: makerId,
        limit: 2,
      }),
    );
    expect(regP1.items.map((r) => r._id)).toEqual(
      fixture.expectedRegIds.slice(0, 2),
    );
    expect(regP1.hasMore).toBe(true);
    expect(regP1.nextCursor).toBeDefined();

    const regP2 = await t.run((ctx) =>
      getMyRegistrationsPage(ctx, {
        organizationId: fixture.targetOrg,
        participantProfileId: makerId,
        limit: 2,
        cursor: regP1.nextCursor,
      }),
    );
    expect(regP2.items.map((r) => r._id)).toEqual([fixture.expectedRegIds[2]]);
    expect(regP2.hasMore).toBe(false);
    expect(regP2.truncated).toBe(false);
    expect(regP2.nextCursor).toBeUndefined();

    // listMyOrganizationsPage: page 1 (limit 1) skips the 8 dangling middle rows,
    // page 2 gets liveOrg2 and sees only 5 trailing dangling rows => hasMore: false.
    const orgP1 = await t.run((ctx) =>
      listMyOrganizationsPage(ctx, { userProfileId: fixture.myUser, limit: 1 }),
    );
    expect(orgP1.items.map((o) => o._id)).toEqual([fixture.expectedOrgIds[0]]);
    expect(orgP1.hasMore).toBe(true);
    expect(orgP1.nextCursor).toBeDefined();

    const orgP2 = await t.run((ctx) =>
      listMyOrganizationsPage(ctx, {
        userProfileId: fixture.myUser,
        limit: 1,
        cursor: orgP1.nextCursor,
      }),
    );
    expect(orgP2.items.map((o) => o._id)).toEqual([fixture.expectedOrgIds[1]]);
    expect(orgP2.hasMore).toBe(false);
    expect(orgP2.truncated).toBe(false);
    expect(orgP2.nextCursor).toBeUndefined();
  });

  test("malformed/tampered cursors, wrong scope, and invalid limits reject across all *Page helpers", async () => {
    const { t, makerId, harleyId } = await setupUsers();
    const fixture = await t.run(async (ctx) => {
      const g = await seedEventGraph(ctx, {
        name: "Cursor Validation Org",
        slug: "cursor-validation-org",
        capacity: 10,
      });
      const occurrenceId = g.occurrenceIds[0];
      if (!occurrenceId) throw new Error("missing occurrence");
      await ctx.db.patch("occurrences", occurrenceId, { registeredCount: 2 });
      for (let i = 0; i < 2; i += 1) {
        await ctx.db.insert("registrations", {
          organizationId: g.organizationId,
          occurrenceId,
          eventTypeId: g.eventTypeId,
          participantProfileId: harleyId,
          status: "registered",
        });
      }
      return {
        organizationId: g.organizationId,
        seriesId: g.eventSeriesId,
        occurrenceId,
      };
    });

    const regPage = (
      viewerProfileId: Id<"userProfile">,
      viewerIsStaff: boolean,
      cursor?: string,
    ) =>
      t.run((ctx) =>
        listRegistrationsForOccurrencePage(ctx, {
          organizationId: fixture.organizationId,
          occurrenceId: fixture.occurrenceId,
          viewerProfileId,
          viewerIsStaff,
          limit: 1,
          cursor,
        }),
      );
    // Capture a valid staff cursor and valid participant cursor to verify scope rejection.
    const staffRegPage = await regPage(makerId, true);
    const participantRegPage = await regPage(harleyId, false);
    expect(staffRegPage.nextCursor).toBeDefined();
    expect(participantRegPage.nextCursor).toBeDefined();
    await expect(
      regPage(harleyId, false, staffRegPage.nextCursor),
    ).rejects.toThrow(/Invalid registration page cursor/);
    await expect(
      regPage(makerId, true, participantRegPage.nextCursor),
    ).rejects.toThrow(/Invalid registration page cursor/);

    const pageHelpers: Array<{
      cursorError: RegExp;
      call: (
        ctx: QueryCtx,
        opts: { cursor?: string; limit?: number },
      ) => Promise<unknown>;
    }> = [
      {
        cursorError: /Invalid occurrence page cursor/,
        call: (ctx, opts) =>
          listOccurrencesBySeriesPage(ctx, {
            organizationId: fixture.organizationId,
            viewerIsStaff: true,
            seriesId: fixture.seriesId,
            ...opts,
          }),
      },
      {
        cursorError: /Invalid registration page cursor/,
        call: (ctx, opts) =>
          listRegistrationsForOccurrencePage(ctx, {
            organizationId: fixture.organizationId,
            occurrenceId: fixture.occurrenceId,
            viewerProfileId: makerId,
            viewerIsStaff: true,
            ...opts,
          }),
      },
      {
        cursorError: /Invalid participant registration page cursor/,
        call: (ctx, opts) =>
          getMyRegistrationsPage(ctx, {
            organizationId: fixture.organizationId,
            participantProfileId: harleyId,
            ...opts,
          }),
      },
      {
        cursorError: /Invalid feedback page cursor/,
        call: (ctx, opts) =>
          listFeedbackForOccurrencePage(ctx, {
            organizationId: fixture.organizationId,
            occurrenceId: fixture.occurrenceId,
            ...opts,
          }),
      },
      {
        cursorError: /Invalid organization membership page cursor/,
        call: (ctx, opts) =>
          listOrgMembershipsPage(ctx, {
            organizationId: fixture.organizationId,
            ...opts,
          }),
      },
      {
        cursorError: /Invalid organization member profile ids cursor/,
        call: (ctx, opts) =>
          listOrgMemberProfileIdsPage(ctx, {
            organizationId: fixture.organizationId,
            ...opts,
          }),
      },
      {
        cursorError: /Invalid my-organizations page cursor/,
        call: (ctx, opts) =>
          listMyOrganizationsPage(ctx, { userProfileId: makerId, ...opts }),
      },
    ];

    const badCursors = [
      "not-json",
      "null",
      "[]",
      "{}",
      JSON.stringify({ creationTime: 100, id: "" }),
      JSON.stringify({ startsAt: 100, creationTime: 100, id: "" }),
      JSON.stringify({
        userProfileId: "p1",
        creationTime: 100,
        id: "",
        lastEmittedProfileId: null,
      }),
      JSON.stringify({
        scope: "staff",
        status: "bogus",
        creationTime: 1,
        id: "r1",
      }),
    ];
    for (const cursor of badCursors) {
      for (const helper of pageHelpers) {
        await expect(
          t.run((ctx) => helper.call(ctx, { cursor })),
        ).rejects.toThrow(helper.cursorError);
      }
    }
    for (const limit of [0, -1, 1.5, EVENTS_MAX_LIST_SCAN + 1]) {
      for (const helper of pageHelpers) {
        await expect(
          t.run((ctx) => helper.call(ctx, { limit })),
        ).rejects.toThrow(/limit must be an integer/);
      }
    }
  });
});

// Deterministic fake-context unit tests for equal-timestamp / equal-key tie-breaking
// across page boundaries (follows the test/bookingPaginationSeek.test.ts pattern).
type TieCompOp = "eq" | "gt" | "gte" | "lt" | "lte";
type TieVal = string | number;
type TieFilterVal = { kind: "field"; name: string } | TieVal | boolean;
type TieFilterExpr =
  | { kind: "compare"; op: TieCompOp; left: TieFilterVal; right: TieFilterVal }
  | { kind: "and" | "or"; expressions: Array<TieFilterExpr> };

const tieCmp = (left: unknown, right: unknown): number => {
  if (left === right) return 0;
  if (typeof left === "number" && typeof right === "number") {
    return left < right ? -1 : 1;
  }
  const s = String(left);
  const t = String(right);
  return s < t ? -1 : s > t ? 1 : 0;
};

const tieMatch = (op: TieCompOp, cmp: number): boolean =>
  op === "eq"
    ? cmp === 0
    : op === "gt"
      ? cmp > 0
      : op === "gte"
        ? cmp >= 0
        : op === "lt"
          ? cmp < 0
          : cmp <= 0;

const tieEval = (
  doc: Record<string, unknown>,
  expr: TieFilterExpr | boolean,
): boolean => {
  if (typeof expr === "boolean") return expr;
  if (expr.kind !== "compare") {
    return expr.kind === "and"
      ? expr.expressions.every((e) => tieEval(doc, e))
      : expr.expressions.some((e) => tieEval(doc, e));
  }
  const val = (v: TieFilterVal) => (typeof v === "object" ? doc[v.name] : v);
  return tieMatch(expr.op, tieCmp(val(expr.left), val(expr.right)));
};

function createFakeMultiTableCtx(args: {
  tables: Record<string, ReadonlyArray<Record<string, unknown>>>;
  indexFields: Record<string, ReadonlyArray<string>>;
}): Pick<QueryCtx, "db"> {
  const makeRange = () => {
    const filters: Array<{ op: TieCompOp; field: string; value: TieVal }> = [];
    const add = (op: TieCompOp) => (field: string, value: TieVal) => {
      filters.push({ op, field, value });
      return b;
    };
    const b = {
      filters,
      eq: add("eq"),
      gt: add("gt"),
      gte: add("gte"),
      lt: add("lt"),
      lte: add("lte"),
    };
    return b;
  };
  const cmp =
    (op: TieCompOp) =>
    (left: TieFilterVal, right: TieFilterVal): TieFilterExpr => ({
      kind: "compare",
      op,
      left,
      right,
    });
  const fb = {
    field: (name: string): TieFilterVal => ({ kind: "field", name }),
    eq: cmp("eq"),
    gt: cmp("gt"),
    gte: cmp("gte"),
    lt: cmp("lt"),
    lte: cmp("lte"),
    and: (...expressions: Array<TieFilterExpr>): TieFilterExpr => ({
      kind: "and",
      expressions,
    }),
    or: (...expressions: Array<TieFilterExpr>): TieFilterExpr => ({
      kind: "or",
      expressions,
    }),
  };

  return {
    db: {
      get: async (table: string, id: string) =>
        (args.tables[table] ?? []).find((row) => row._id === id) ?? null,
      query: (table: string) => ({
        withIndex(
          indexName: string,
          rangeFn: (q: ReturnType<typeof makeRange>) => unknown,
        ) {
          const builder = makeRange();
          rangeFn(builder);
          const fields = args.indexFields[`${table}:${indexName}`];
          if (!fields)
            throw new Error(
              `Missing fake index definition ${table}:${indexName}`,
            );
          const makeQ = (
            order: "asc" | "desc",
            pred: ((doc: Record<string, unknown>) => boolean) | null,
          ) => ({
            order: (dir: "asc" | "desc") => makeQ(dir, pred),
            filter: (fn: (q: typeof fb) => TieFilterExpr | boolean) =>
              makeQ(order, (doc) => tieEval(doc, fn(fb))),
            async take(count: number) {
              const dir = order === "asc" ? 1 : -1;
              const docs = (args.tables[table] ?? [])
                .filter((doc) =>
                  builder.filters.every((filter) =>
                    tieMatch(
                      filter.op,
                      tieCmp(doc[filter.field], filter.value),
                    ),
                  ),
                )
                .sort((a, b) => {
                  for (const field of fields) {
                    const c = tieCmp(a[field], b[field]);
                    if (c !== 0) return c * dir;
                  }
                  return 0;
                });
              const out: Array<Record<string, unknown>> = [];
              for (const doc of docs) {
                if (pred === null || pred(doc)) {
                  out.push(doc);
                  if (out.length >= count) break;
                }
              }
              return out;
            },
          });
          return makeQ("asc", null);
        },
      }),
    },
  } as unknown as Pick<QueryCtx, "db">;
}

describe("equal-timestamp / equal-key tie-breaking across page boundaries", () => {
  test("listOccurrencesBySeriesPage, listFeedbackForOccurrencePage, and listOrgMembershipsPage traverse equal-timestamp ties with zero skips/duplicates", async () => {
    const orgId = "org_tie" as Id<"organizations">;
    const eventTypeId = "et_tie" as Id<"eventTypes">;
    const seriesId = "es_tie" as Id<"eventSeries">;
    const occurrenceId = "occ_002" as Id<"occurrences">;
    const profileA = "prof_a" as Id<"userProfile">;
    const profileB = "prof_b" as Id<"userProfile">;
    const regId = "reg_1" as Id<"registrations">;

    const fakeCtx = createFakeMultiTableCtx({
      tables: {
        eventTypes: [
          {
            _id: eventTypeId,
            _creationTime: 1,
            organizationId: orgId,
            name: "Tie Event",
            slug: "tie-event",
            description: "tie",
            timeZone: "Asia/Manila",
            durationMinutes: 60,
            capacity: 10,
            visibility: "public",
            status: "active",
            moderationStatus: "clean",
          },
        ],
        eventSeries: [
          {
            _id: seriesId,
            _creationTime: 1,
            organizationId: orgId,
            eventTypeId,
            firstStartTime: 1_000,
            firstEndTime: 2_000,
            mode: "single",
            status: "active",
          },
        ],
        // Equal startsAt=5000 AND equal _creationTime=100 across 4 distinct _ids,
        // plus another tie at startsAt=5000 with _creationTime=200.
        occurrences: [
          "occ_004",
          "occ_002",
          "occ_001",
          "occ_003",
          "occ_005",
        ].map((id, idx) => ({
          _id: id as Id<"occurrences">,
          _creationTime: idx === 4 ? 200 : 100,
          organizationId: orgId,
          eventSeriesId: seriesId,
          eventTypeId,
          startsAt: 5_000,
          endsAt: 8_600_000,
          capacity: 10,
          registeredCount: 0,
          status: "scheduled",
          resourceIds: [],
          materialIds: [],
        })),
        // Equal _creationTime=500 across 5 feedback rows with distinct _ids.
        eventFeedback: ["fb_003", "fb_001", "fb_005", "fb_002", "fb_004"].map(
          (id) => ({
            _id: id as Id<"eventFeedback">,
            _creationTime: 500,
            organizationId: orgId,
            occurrenceId,
            registrationId: regId,
            participantProfileId: profileA,
            rating: 5,
            comment: `comment-${id}`,
          }),
        ),
        // Equal userProfileId AND equal _creationTime=300 across 3 rows + 2 rows for profileB.
        memberships: [
          ["mem_003", profileA],
          ["mem_001", profileA],
          ["mem_002", profileA],
          ["mem_005", profileB],
          ["mem_004", profileB],
        ].map(([id, userProfileId]) => ({
          _id: id as Id<"memberships">,
          _creationTime: 300,
          organizationId: orgId,
          userProfileId,
          role: "member",
          status: "active",
        })),
        userProfile: [
          [profileA, 1, "u_a", "Alice", "alice@example.test"],
          [profileB, 2, "u_b", "Bob", "bob@example.test"],
        ].map(([_id, _creationTime, userId, name, email]) => ({
          _id,
          _creationTime,
          userId,
          name,
          email,
          privileges: [],
          accountStatus: "active",
        })),
      },
      indexFields: {
        "occurrences:by_series_start": [
          "eventSeriesId",
          "startsAt",
          "_creationTime",
          "_id",
        ],
        "eventFeedback:by_occurrence": ["occurrenceId", "_creationTime", "_id"],
        "memberships:by_org_user": [
          "organizationId",
          "userProfileId",
          "_creationTime",
          "_id",
        ],
      },
    });

    for (const limit of [1, 2]) {
      const occPaged = await collectAllPages((cursor) =>
        listOccurrencesBySeriesPage(fakeCtx, {
          organizationId: orgId,
          viewerIsStaff: true,
          seriesId,
          limit,
          cursor,
        }),
      );
      expect(occPaged.items.map((o) => o._id)).toEqual([
        "occ_001",
        "occ_002",
        "occ_003",
        "occ_004",
        "occ_005",
      ]);

      const fbPaged = await collectAllPages((cursor) =>
        listFeedbackForOccurrencePage(fakeCtx, {
          organizationId: orgId,
          occurrenceId,
          limit,
          cursor,
        }),
      );
      // Descending by (_creationTime, _id)
      expect(fbPaged.items.map((feedback) => feedback._id)).toEqual([
        "fb_005",
        "fb_004",
        "fb_003",
        "fb_002",
        "fb_001",
      ]);

      const memPaged = await collectAllPages((cursor) =>
        listOrgMembershipsPage(fakeCtx, {
          organizationId: orgId,
          limit,
          cursor,
        }),
      );
      expect(memPaged.items.map((m) => m._id)).toEqual([
        "mem_001",
        "mem_002",
        "mem_003",
        "mem_004",
        "mem_005",
      ]);
    }
  });
});
