import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import type { QueryCtx } from "../convex/_generated/server";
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
import { setupUsers } from "./helper";

async function collectAllPages<T>(
  fetchPage: (cursor?: string) => Promise<{
    items: T[];
    hasMore: boolean;
    truncated: boolean;
    nextCursor?: string;
  }>,
): Promise<{ items: T[]; pageCount: number }> {
  const all: T[] = [];
  let cursor: string | undefined;
  let pageCount = 0;
  while (true) {
    const page = await fetchPage(cursor);
    pageCount += 1;
    all.push(...page.items);
    expect(page.hasMore).toBe(page.truncated);
    if (!page.hasMore) {
      expect(page.nextCursor).toBeUndefined();
      break;
    }
    expect(typeof page.nextCursor).toBe("string");
    cursor = page.nextCursor;
    if (pageCount > 50) {
      throw new Error("pagination loop exceeded safety guard");
    }
  }
  return { items: all, pageCount };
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

    const fixture = await t.run(async (ctx) => {
      const organizationId = await ctx.db.insert("organizations", {
        name: "Pagination Org Primary",
        slug: "pagination-org-primary",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      const eventTypeId = await ctx.db.insert("eventTypes", {
        organizationId,
        name: "Pagination Type",
        slug: "pagination-type",
        description: "cursor pagination fixture",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 100,
        visibility: "public",
        status: "active",
        moderationStatus: "clean",
      });
      const startsAt = Date.now() + 86_400_000;
      const eventSeriesId = await ctx.db.insert("eventSeries", {
        organizationId,
        eventTypeId,
        firstStartTime: startsAt,
        firstEndTime: startsAt + 3_600_000,
        mode: "single",
        status: "active",
      });

      const occurrenceIds: Array<Id<"occurrences">> = [];
      for (let i = 0; i < total; i += 1) {
        occurrenceIds.push(
          await ctx.db.insert("occurrences", {
            organizationId,
            eventSeriesId,
            eventTypeId,
            startsAt: startsAt + i * 60_000,
            endsAt: startsAt + i * 60_000 + 3_600_000,
            capacity: 100,
            registeredCount: 0,
            status: "scheduled",
            resourceIds: [],
            materialIds: [],
          }),
        );
      }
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
            status: statuses[i % statuses.length] as
              | "registered"
              | "confirmed"
              | "waitlisted",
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
        const profileId = await ctx.db.insert("userProfile", {
          userId: `page-user-${i}`,
          name: `Page User ${i}`,
          email: `page-user-${i}@example.test`,
          privileges: [],
          accountStatus: "active",
        });
        orgMembershipIds.push(
          await ctx.db.insert("memberships", {
            organizationId,
            userProfileId: profileId,
            role: "member",
            status: "active",
          }),
        );
        const orgId = await ctx.db.insert("organizations", {
          name: `My Org ${i}`,
          slug: `my-org-page-${i}`,
          timeZone: "Asia/Manila",
          currency: "PHP",
          status: "active",
        });
        myOrgIds.push(orgId);
        await ctx.db.insert("memberships", {
          organizationId: orgId,
          userProfileId: makerId,
          role: "member",
          status: "active",
        });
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

    // 1. listOccurrencesBySeriesPage
    const occPages = await collectAllPages((cursor) =>
      t.run((ctx) =>
        listOccurrencesBySeriesPage(ctx, {
          organizationId: fixture.organizationId,
          viewerIsStaff: true,
          seriesId: fixture.eventSeriesId,
          limit: pageSize,
          cursor,
        }),
      ),
    );
    expect(occPages.pageCount).toBe(4);
    expect(occPages.items.map((o) => o._id)).toEqual(fixture.occurrenceIds);
    const occExact = await t.run((ctx) =>
      listOccurrencesBySeriesPage(ctx, {
        organizationId: fixture.organizationId,
        viewerIsStaff: true,
        seriesId: fixture.eventSeriesId,
        limit: total,
      }),
    );
    expect(occExact.items).toHaveLength(total);
    expect(occExact.hasMore).toBe(false);
    expect(occExact.truncated).toBe(false);

    // 2. listRegistrationsForOccurrencePage (staff across mixed statuses)
    const regPages = await collectAllPages((cursor) =>
      t.run((ctx) =>
        listRegistrationsForOccurrencePage(ctx, {
          organizationId: fixture.organizationId,
          occurrenceId: fixture.occurrenceId,
          viewerProfileId: makerId,
          viewerIsStaff: true,
          limit: pageSize,
          cursor,
        }),
      ),
    );
    expect(regPages.pageCount).toBe(4);
    expect(new Set(regPages.items.map((r) => r._id))).toEqual(
      new Set(fixture.registrationIds),
    );
    expect(regPages.items).toHaveLength(total);

    // Non-staff sees only their own rows via by_occurrence_participant.
    const harleyRegPages = await collectAllPages((cursor) =>
      t.run((ctx) =>
        listRegistrationsForOccurrencePage(ctx, {
          organizationId: fixture.organizationId,
          occurrenceId: fixture.occurrenceId,
          viewerProfileId: harleyId,
          viewerIsStaff: false,
          limit: 3,
          cursor,
        }),
      ),
    );
    expect(harleyRegPages.items).toHaveLength(7);
    expect(
      harleyRegPages.items.every((r) => r.participantProfileId === harleyId),
    ).toBe(true);
    expect(harleyRegPages.items.every((r) => r.participantEmail === null)).toBe(
      true,
    );

    // 3. getMyRegistrationsPage
    const myRegPages = await collectAllPages((cursor) =>
      t.run((ctx) =>
        getMyRegistrationsPage(ctx, {
          organizationId: fixture.organizationId,
          participantProfileId: makerId,
          limit: 3,
          cursor,
        }),
      ),
    );
    expect(myRegPages.items).toHaveLength(8);
    expect(new Set(myRegPages.items.map((r) => r._id)).size).toBe(8);

    // 4. listFeedbackForOccurrencePage
    const fbPages = await collectAllPages((cursor) =>
      t.run((ctx) =>
        listFeedbackForOccurrencePage(ctx, {
          organizationId: fixture.organizationId,
          occurrenceId: fixture.occurrenceId,
          limit: pageSize,
          cursor,
        }),
      ),
    );
    expect(fbPages.pageCount).toBe(4);
    expect(new Set(fbPages.items.map((f) => f._id))).toEqual(
      new Set(fixture.feedbackIds),
    );
    const firstFbPage = await t.run((ctx) =>
      listFeedbackForOccurrencePage(ctx, {
        organizationId: fixture.organizationId,
        occurrenceId: fixture.occurrenceId,
        limit: pageSize,
      }),
    );
    expect(firstFbPage.summary).toEqual({
      count: total,
      averageRating: 3,
      truncated: false,
    });
    const secondFbPage = await t.run((ctx) =>
      listFeedbackForOccurrencePage(ctx, {
        organizationId: fixture.organizationId,
        occurrenceId: fixture.occurrenceId,
        limit: pageSize,
        cursor: firstFbPage.nextCursor,
      }),
    );
    expect(secondFbPage.summary).toBeNull();
    const secondFbPageWithSummary = await t.run((ctx) =>
      listFeedbackForOccurrencePage(ctx, {
        organizationId: fixture.organizationId,
        occurrenceId: fixture.occurrenceId,
        limit: pageSize,
        cursor: firstFbPage.nextCursor,
        includeSummary: true,
      }),
    );
    expect(secondFbPageWithSummary.summary).toEqual({
      count: total,
      averageRating: 3,
      truncated: false,
    });

    // 5. listOrgMembershipsPage
    const orgMemberPages = await collectAllPages((cursor) =>
      t.run((ctx) =>
        listOrgMembershipsPage(ctx, {
          organizationId: fixture.organizationId,
          limit: pageSize,
          cursor,
        }),
      ),
    );
    expect(orgMemberPages.pageCount).toBe(4);
    expect(new Set(orgMemberPages.items.map((m) => m._id))).toEqual(
      new Set(fixture.orgMembershipIds),
    );

    // 6. listMyOrganizationsPage
    const myOrgPages = await collectAllPages((cursor) =>
      t.run((ctx) =>
        listMyOrganizationsPage(ctx, {
          userProfileId: makerId,
          limit: pageSize,
          cursor,
        }),
      ),
    );
    expect(myOrgPages.pageCount).toBe(4);
    expect(myOrgPages.items.map((o) => o._id)).toEqual(fixture.myOrgIds);
  });

  test("all 6 list endpoints and service helpers never crash when >1000 rows exist and traverse completely", async () => {
    const { t, tMaker, makerId } = await setupUsers();
    const cap = EVENTS_MAX_LIST_SCAN;
    const total = cap + 3;

    const fixture = await t.run(async (ctx) => {
      const organizationId = await ctx.db.insert("organizations", {
        name: "Collect Discipline Org",
        slug: "collect-discipline-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      await ctx.db.insert("memberships", {
        organizationId,
        userProfileId: makerId,
        role: "owner",
        status: "active",
      });
      const eventTypeId = await ctx.db.insert("eventTypes", {
        organizationId,
        name: "Collect Discipline Type",
        slug: "collect-discipline-type",
        description: "bounded pagination fixture",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: total + 10,
        visibility: "public",
        status: "active",
        moderationStatus: "clean",
      });
      const startsAt = Date.now() + 86_400_000;
      const eventSeriesId = await ctx.db.insert("eventSeries", {
        organizationId,
        eventTypeId,
        firstStartTime: startsAt,
        firstEndTime: startsAt + 3_600_000,
        mode: "single",
        status: "active",
      });
      let occurrenceId: Id<"occurrences"> | undefined;
      for (let index = 0; index < total; index += 1) {
        const inserted = await ctx.db.insert("occurrences", {
          organizationId,
          eventSeriesId,
          eventTypeId,
          startsAt: startsAt + index * 60_000,
          endsAt: startsAt + index * 60_000 + 3_600_000,
          capacity: total + 10,
          registeredCount: 0,
          status: "scheduled",
          resourceIds: [],
          materialIds: [],
        });
        if (occurrenceId === undefined) occurrenceId = inserted;
      }
      if (occurrenceId === undefined) {
        throw new Error("missing occurrence fixture");
      }

      let registrationId: Id<"registrations"> | undefined;
      for (let index = 0; index < total; index += 1) {
        const inserted = await ctx.db.insert("registrations", {
          organizationId,
          occurrenceId,
          eventTypeId,
          participantProfileId: makerId,
          status: "registered",
        });
        if (registrationId === undefined) registrationId = inserted;
      }
      if (registrationId === undefined) {
        throw new Error("missing registration fixture");
      }

      for (let index = 0; index < total; index += 1) {
        await ctx.db.insert("eventFeedback", {
          organizationId,
          occurrenceId,
          registrationId,
          participantProfileId: makerId,
          rating: 5,
          comment: `feedback-${index}`,
        });
      }

      // Already inserted 1 owner membership above; add total - 1 more so total rows exist.
      for (let index = 1; index < total; index += 1) {
        await ctx.db.insert("memberships", {
          organizationId,
          userProfileId: makerId,
          role: "member",
          status: "active",
        });
      }

      return { organizationId, eventSeriesId, occurrenceId };
    });
    const { organizationId, eventSeriesId, occurrenceId } = fixture;

    // 1. listOccurrencesBySeries (endpoint + paginated traversal)
    const occFirst = await tMaker.query(
      api.events.occurrences.listOccurrencesBySeries,
      { organizationId, seriesId: eventSeriesId },
    );
    expect(occFirst).toHaveLength(cap);
    const occAll = await collectAllPages((cursor) =>
      t.run((ctx) =>
        listOccurrencesBySeriesPage(ctx, {
          organizationId,
          viewerIsStaff: true,
          seriesId: eventSeriesId,
          cursor,
        }),
      ),
    );
    expect(occAll.pageCount).toBe(2);
    expect(occAll.items).toHaveLength(total);
    expect(new Set(occAll.items.map((o) => o._id)).size).toBe(total);
    await expect(
      t.run((ctx) =>
        listOccurrencesBySeries(ctx, {
          organizationId,
          viewerIsStaff: true,
          seriesId: eventSeriesId,
        }),
      ),
    ).resolves.toHaveLength(cap);

    // 2. listRegistrationsForOccurrence
    const regFirst = await tMaker.query(
      api.events.registrations.listRegistrationsForOccurrence,
      { organizationId, occurrenceId },
    );
    expect(regFirst).toHaveLength(cap);
    const regAll = await collectAllPages((cursor) =>
      t.run((ctx) =>
        listRegistrationsForOccurrencePage(ctx, {
          organizationId,
          occurrenceId,
          viewerProfileId: makerId,
          viewerIsStaff: true,
          cursor,
        }),
      ),
    );
    expect(regAll.pageCount).toBe(2);
    expect(regAll.items).toHaveLength(total);
    expect(new Set(regAll.items.map((r) => r._id)).size).toBe(total);
    await expect(
      t.run((ctx) =>
        listRegistrationsForOccurrence(ctx, {
          organizationId,
          occurrenceId,
          viewerProfileId: makerId,
          viewerIsStaff: true,
        }),
      ),
    ).resolves.toHaveLength(cap);

    // 3. getMyRegistrations
    const myRegFirst = await tMaker.query(
      api.events.registrations.getMyRegistrations,
      { organizationId },
    );
    expect(myRegFirst).toHaveLength(cap);
    const myRegAll = await collectAllPages((cursor) =>
      t.run((ctx) =>
        getMyRegistrationsPage(ctx, {
          organizationId,
          participantProfileId: makerId,
          cursor,
        }),
      ),
    );
    expect(myRegAll.pageCount).toBe(2);
    expect(myRegAll.items).toHaveLength(total);
    expect(new Set(myRegAll.items.map((r) => r._id)).size).toBe(total);
    await expect(
      t.run((ctx) =>
        getMyRegistrations(ctx, {
          organizationId,
          participantProfileId: makerId,
        }),
      ),
    ).resolves.toHaveLength(cap);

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
    expect(new Set(fbAll.items.map((f) => f._id)).size).toBe(total);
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
    await expect(
      t.run((ctx) => listOrgMemberships(ctx, organizationId)),
    ).resolves.toHaveLength(cap);
    const orgMembersAll = await collectAllPages((cursor) =>
      t.run((ctx) =>
        listOrgMembershipsPage(ctx, {
          organizationId,
          cursor,
        }),
      ),
    );
    expect(orgMembersAll.pageCount).toBe(2);
    expect(orgMembersAll.items).toHaveLength(total);
    expect(new Set(orgMembersAll.items.map((m) => m._id)).size).toBe(total);

    // 6. listMyOrganizations
    const myOrgsFirst = await tMaker.query(
      api.identity.organizations.listMyOrganizations,
      {},
    );
    expect(myOrgsFirst).toHaveLength(cap);
    await expect(
      t.run((ctx) => listMyOrganizations(ctx, { userProfileId: makerId })),
    ).resolves.toHaveLength(cap);
    const myOrgsAll = await collectAllPages((cursor) =>
      t.run((ctx) =>
        listMyOrganizationsPage(ctx, {
          userProfileId: makerId,
          cursor,
        }),
      ),
    );
    expect(myOrgsAll.pageCount).toBe(2);
    expect(myOrgsAll.items).toHaveLength(total);
  }, 30_000);

  test("listFeedback summary caps strictly at MAX_FEEDBACK_SUMMARY_SCAN (2000) and reports summary.truncated", async () => {
    const { t, tMaker, makerId } = await setupUsers();
    const { organizationId, occurrenceId, registrationId } = await t.run(
      async (ctx) => {
        const orgId = await ctx.db.insert("organizations", {
          name: "Feedback Summary Cap Org",
          slug: "feedback-summary-cap-org",
          timeZone: "Asia/Manila",
          currency: "PHP",
          status: "active",
        });
        await ctx.db.insert("memberships", {
          organizationId: orgId,
          userProfileId: makerId,
          role: "owner",
          status: "active",
        });
        const eventTypeId = await ctx.db.insert("eventTypes", {
          organizationId: orgId,
          name: "Summary Cap Workshop",
          slug: "summary-cap-workshop",
          description: "fixture",
          timeZone: "Asia/Manila",
          durationMinutes: 60,
          capacity: 5000,
          visibility: "public",
          status: "active",
          moderationStatus: "clean",
        });
        const startsAt = Date.now() - 7_200_000;
        const seriesId = await ctx.db.insert("eventSeries", {
          organizationId: orgId,
          eventTypeId,
          firstStartTime: startsAt,
          firstEndTime: startsAt + 3_600_000,
          mode: "single",
          status: "active",
        });
        const occId = await ctx.db.insert("occurrences", {
          organizationId: orgId,
          eventSeriesId: seriesId,
          eventTypeId,
          startsAt,
          endsAt: startsAt + 3_600_000,
          capacity: 5000,
          registeredCount: 1,
          status: "completed",
          resourceIds: [],
          materialIds: [],
        });
        const regId = await ctx.db.insert("registrations", {
          organizationId: orgId,
          occurrenceId: occId,
          eventTypeId,
          participantProfileId: makerId,
          status: "attended",
        });
        for (let i = 0; i < MAX_FEEDBACK_SUMMARY_SCAN; i += 1) {
          await ctx.db.insert("eventFeedback", {
            organizationId: orgId,
            occurrenceId: occId,
            registrationId: regId,
            participantProfileId: makerId,
            rating: 4,
            comment: `fb-${i}`,
          });
        }
        return {
          organizationId: orgId,
          occurrenceId: occId,
          registrationId: regId,
        };
      },
    );

    expect(MAX_FEEDBACK_SUMMARY_SCAN).toBe(2000);
    const exactAtCap = await tMaker.query(api.events.feedback.listFeedback, {
      organizationId,
      occurrenceId,
      limit: 5,
    });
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
    const overCap = await tMaker.query(api.events.feedback.listFeedback, {
      organizationId,
      occurrenceId,
      limit: 5,
    });
    expect(overCap.rows).toHaveLength(5);
    expect(overCap.summary).toEqual({
      count: MAX_FEEDBACK_SUMMARY_SCAN,
      averageRating: 4,
      truncated: true,
    });
    const noSummary = await tMaker.query(api.events.feedback.listFeedback, {
      organizationId,
      occurrenceId,
      limit: 5,
      includeSummary: false,
    });
    expect(noSummary.summary).toBeNull();
  }, 30_000);

  test("listOrgMemberProfileIds fails closed past cap while listOrgMemberProfileIdsPage paginates past suspended/duplicate rows", async () => {
    const { t } = await setupUsers();
    const orgId = await t.run((ctx) =>
      ctx.db.insert("organizations", {
        name: "Member Profile Ids Org",
        slug: "member-profile-ids-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      }),
    );
    const seeded = await t.run(async (ctx) => {
      const activeIds: Array<Id<"userProfile">> = [];
      for (let i = 0; i < 12; i += 1) {
        const profileId = await ctx.db.insert("userProfile", {
          userId: `member-id-user-${i}`,
          name: `Member ${i}`,
          email: `member-id-${i}@example.test`,
          privileges: [],
          accountStatus: "active",
        });
        if (i % 3 === 0) {
          // Suspended rows must be skipped without stalling pagination.
          await ctx.db.insert("memberships", {
            organizationId: orgId,
            userProfileId: profileId,
            role: "member",
            status: "suspended",
          });
        } else {
          activeIds.push(profileId);
          await ctx.db.insert("memberships", {
            organizationId: orgId,
            userProfileId: profileId,
            role: "member",
            status: "active",
          });
          // Duplicate active membership for same profile must be deduplicated across pages.
          if (i % 2 === 0) {
            await ctx.db.insert("memberships", {
              organizationId: orgId,
              userProfileId: profileId,
              role: "staff",
              status: "active",
            });
          }
        }
      }
      return {
        expected: [...activeIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      };
    });

    const unpaged = await t.run((ctx) => listOrgMemberProfileIds(ctx, orgId));
    expect(unpaged).toEqual(seeded.expected);

    const paged = await collectAllPages((cursor) =>
      t.run((ctx) =>
        listOrgMemberProfileIdsPage(ctx, {
          organizationId: orgId,
          limit: 2,
          cursor,
        }),
      ),
    );
    expect(paged.items).toEqual(seeded.expected);
    expect(new Set(paged.items).size).toBe(seeded.expected.length);

    // Past cap (>1000 memberships): listOrgMemberProfileIds fails closed instead of silently dropping.
    const bigOrgId = await t.run(async (ctx) => {
      const id = await ctx.db.insert("organizations", {
        name: "Big Member Ids Org",
        slug: "big-member-ids-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      for (let i = 0; i < MAX_ORG_MEMBERSHIP_LIST_LIMIT + 2; i += 1) {
        const pid = await ctx.db.insert("userProfile", {
          userId: `big-member-${i}`,
          name: `Big ${i}`,
          email: `big-${i}@example.test`,
          privileges: [],
          accountStatus: "active",
        });
        await ctx.db.insert("memberships", {
          organizationId: id,
          userProfileId: pid,
          role: "member",
          status: "active",
        });
      }
      return id;
    });
    await expect(
      t.run((ctx) => listOrgMemberProfileIds(ctx, bigOrgId)),
    ).rejects.toThrow(/use listOrgMemberProfileIdsPage/);
    const bigPaged = await collectAllPages((cursor) =>
      t.run((ctx) =>
        listOrgMemberProfileIdsPage(ctx, {
          organizationId: bigOrgId,
          cursor,
        }),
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
      const targetOrg = await ctx.db.insert("organizations", {
        name: "Target Reg Org",
        slug: "target-reg-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      const otherOrg = await ctx.db.insert("organizations", {
        name: "Other Reg Org",
        slug: "other-reg-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      const targetType = await ctx.db.insert("eventTypes", {
        organizationId: targetOrg,
        name: "Target Workshop",
        slug: "target-workshop",
        description: "fixture",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 100,
        visibility: "public",
        status: "active",
        moderationStatus: "clean",
      });
      const otherType = await ctx.db.insert("eventTypes", {
        organizationId: otherOrg,
        name: "Other Workshop",
        slug: "other-workshop",
        description: "fixture",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 100,
        visibility: "public",
        status: "active",
        moderationStatus: "clean",
      });
      const startsAt = Date.now() + 86_400_000;
      const targetSeries = await ctx.db.insert("eventSeries", {
        organizationId: targetOrg,
        eventTypeId: targetType,
        firstStartTime: startsAt,
        firstEndTime: startsAt + 3_600_000,
        mode: "single",
        status: "active",
      });
      const otherSeries = await ctx.db.insert("eventSeries", {
        organizationId: otherOrg,
        eventTypeId: otherType,
        firstStartTime: startsAt,
        firstEndTime: startsAt + 3_600_000,
        mode: "single",
        status: "active",
      });
      const targetOcc = await ctx.db.insert("occurrences", {
        organizationId: targetOrg,
        eventSeriesId: targetSeries,
        eventTypeId: targetType,
        startsAt,
        endsAt: startsAt + 3_600_000,
        capacity: 100,
        registeredCount: 0,
        status: "scheduled",
        resourceIds: [],
        materialIds: [],
      });
      const otherOcc = await ctx.db.insert("occurrences", {
        organizationId: otherOrg,
        eventSeriesId: otherSeries,
        eventTypeId: otherType,
        startsAt,
        endsAt: startsAt + 3_600_000,
        capacity: 100,
        registeredCount: 0,
        status: "scheduled",
        resourceIds: [],
        materialIds: [],
      });

      // Descending order will visit newest -> oldest:
      // 3 trailing foreign rows (oldest), then 1 target match, then 10 foreign rows, then 2 target matches (newest).
      for (let i = 0; i < 3; i += 1) {
        await ctx.db.insert("registrations", {
          organizationId: otherOrg,
          occurrenceId: otherOcc,
          eventTypeId: otherType,
          participantProfileId: makerId,
          status: "registered",
        });
      }
      const matchOldest = await ctx.db.insert("registrations", {
        organizationId: targetOrg,
        occurrenceId: targetOcc,
        eventTypeId: targetType,
        participantProfileId: makerId,
        status: "registered",
      });
      for (let i = 0; i < 10; i += 1) {
        await ctx.db.insert("registrations", {
          organizationId: otherOrg,
          occurrenceId: otherOcc,
          eventTypeId: otherType,
          participantProfileId: makerId,
          status: "registered",
        });
      }
      const matchMid = await ctx.db.insert("registrations", {
        organizationId: targetOrg,
        occurrenceId: targetOcc,
        eventTypeId: targetType,
        participantProfileId: makerId,
        status: "registered",
      });
      const matchNewest = await ctx.db.insert("registrations", {
        organizationId: targetOrg,
        occurrenceId: targetOcc,
        eventTypeId: targetType,
        participantProfileId: makerId,
        status: "registered",
      });

      // listMyOrganizationsPage: interleave deleted-org dangling memberships and trailing dangling memberships.
      const myUser = await ctx.db.insert("userProfile", {
        userId: "dangling-org-user",
        name: "Dangling User",
        email: "dangling@example.test",
        privileges: [],
        accountStatus: "active",
      });
      const liveOrg1 = await ctx.db.insert("organizations", {
        name: "Live Org 1",
        slug: "live-org-1",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      await ctx.db.insert("memberships", {
        organizationId: liveOrg1,
        userProfileId: myUser,
        role: "member",
        status: "active",
      });
      // Dangling middle memberships (org deleted)
      const deletedOrg = await ctx.db.insert("organizations", {
        name: "Deleted Org",
        slug: "deleted-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      await ctx.db.delete("organizations", deletedOrg);
      for (let i = 0; i < 8; i += 1) {
        await ctx.db.insert("memberships", {
          organizationId: deletedOrg,
          userProfileId: myUser,
          role: "member",
          status: "active",
        });
      }
      const liveOrg2 = await ctx.db.insert("organizations", {
        name: "Live Org 2",
        slug: "live-org-2",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      await ctx.db.insert("memberships", {
        organizationId: liveOrg2,
        userProfileId: myUser,
        role: "member",
        status: "active",
      });
      // Trailing dangling memberships after the last live org
      for (let i = 0; i < 5; i += 1) {
        await ctx.db.insert("memberships", {
          organizationId: deletedOrg,
          userProfileId: myUser,
          role: "member",
          status: "active",
        });
      }
      return {
        targetOrg,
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
      listMyOrganizationsPage(ctx, {
        userProfileId: fixture.myUser,
        limit: 1,
      }),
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
      const organizationId = await ctx.db.insert("organizations", {
        name: "Cursor Validation Org",
        slug: "cursor-validation-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      const eventTypeId = await ctx.db.insert("eventTypes", {
        organizationId,
        name: "Cursor Validation Type",
        slug: "cursor-validation-type",
        description: "fixture",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 10,
        visibility: "public",
        status: "active",
        moderationStatus: "clean",
      });
      const startsAt = Date.now() + 86_400_000;
      const seriesId = await ctx.db.insert("eventSeries", {
        organizationId,
        eventTypeId,
        firstStartTime: startsAt,
        firstEndTime: startsAt + 3_600_000,
        mode: "single",
        status: "active",
      });
      const occurrenceId = await ctx.db.insert("occurrences", {
        organizationId,
        eventSeriesId: seriesId,
        eventTypeId,
        startsAt,
        endsAt: startsAt + 3_600_000,
        capacity: 10,
        registeredCount: 2,
        status: "scheduled",
        resourceIds: [],
        materialIds: [],
      });
      for (let i = 0; i < 2; i += 1) {
        await ctx.db.insert("registrations", {
          organizationId,
          occurrenceId,
          eventTypeId,
          participantProfileId: harleyId,
          status: "registered",
        });
      }
      return { organizationId, seriesId, occurrenceId };
    });

    // Capture a valid staff cursor and valid participant cursor to verify scope rejection.
    const staffRegPage = await t.run((ctx) =>
      listRegistrationsForOccurrencePage(ctx, {
        organizationId: fixture.organizationId,
        occurrenceId: fixture.occurrenceId,
        viewerProfileId: makerId,
        viewerIsStaff: true,
        limit: 1,
      }),
    );
    const participantRegPage = await t.run((ctx) =>
      listRegistrationsForOccurrencePage(ctx, {
        organizationId: fixture.organizationId,
        occurrenceId: fixture.occurrenceId,
        viewerProfileId: harleyId,
        viewerIsStaff: false,
        limit: 1,
      }),
    );
    expect(staffRegPage.nextCursor).toBeDefined();
    expect(participantRegPage.nextCursor).toBeDefined();

    await expect(
      t.run((ctx) =>
        listRegistrationsForOccurrencePage(ctx, {
          organizationId: fixture.organizationId,
          occurrenceId: fixture.occurrenceId,
          viewerProfileId: harleyId,
          viewerIsStaff: false,
          limit: 1,
          cursor: staffRegPage.nextCursor,
        }),
      ),
    ).rejects.toThrow(/Invalid registration page cursor/);
    await expect(
      t.run((ctx) =>
        listRegistrationsForOccurrencePage(ctx, {
          organizationId: fixture.organizationId,
          occurrenceId: fixture.occurrenceId,
          viewerProfileId: makerId,
          viewerIsStaff: true,
          limit: 1,
          cursor: participantRegPage.nextCursor,
        }),
      ),
    ).rejects.toThrow(/Invalid registration page cursor/);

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
    const badLimits = [0, -1, 1.5, EVENTS_MAX_LIST_SCAN + 1];

    for (const badCursor of badCursors) {
      await expect(
        t.run((ctx) =>
          listOccurrencesBySeriesPage(ctx, {
            organizationId: fixture.organizationId,
            viewerIsStaff: true,
            seriesId: fixture.seriesId,
            cursor: badCursor,
          }),
        ),
      ).rejects.toThrow(/Invalid occurrence page cursor/);
      await expect(
        t.run((ctx) =>
          listRegistrationsForOccurrencePage(ctx, {
            organizationId: fixture.organizationId,
            occurrenceId: fixture.occurrenceId,
            viewerProfileId: makerId,
            viewerIsStaff: true,
            cursor: badCursor,
          }),
        ),
      ).rejects.toThrow(/Invalid registration page cursor/);
      await expect(
        t.run((ctx) =>
          getMyRegistrationsPage(ctx, {
            organizationId: fixture.organizationId,
            participantProfileId: harleyId,
            cursor: badCursor,
          }),
        ),
      ).rejects.toThrow(/Invalid participant registration page cursor/);
      await expect(
        t.run((ctx) =>
          listFeedbackForOccurrencePage(ctx, {
            organizationId: fixture.organizationId,
            occurrenceId: fixture.occurrenceId,
            cursor: badCursor,
          }),
        ),
      ).rejects.toThrow(/Invalid feedback page cursor/);
      await expect(
        t.run((ctx) =>
          listOrgMembershipsPage(ctx, {
            organizationId: fixture.organizationId,
            cursor: badCursor,
          }),
        ),
      ).rejects.toThrow(/Invalid organization membership page cursor/);
      await expect(
        t.run((ctx) =>
          listOrgMemberProfileIdsPage(ctx, {
            organizationId: fixture.organizationId,
            cursor: badCursor,
          }),
        ),
      ).rejects.toThrow(/Invalid organization member profile ids cursor/);
      await expect(
        t.run((ctx) =>
          listMyOrganizationsPage(ctx, {
            userProfileId: makerId,
            cursor: badCursor,
          }),
        ),
      ).rejects.toThrow(/Invalid my-organizations page cursor/);
    }

    for (const badLimit of badLimits) {
      await expect(
        t.run((ctx) =>
          listOccurrencesBySeriesPage(ctx, {
            organizationId: fixture.organizationId,
            viewerIsStaff: true,
            seriesId: fixture.seriesId,
            limit: badLimit,
          }),
        ),
      ).rejects.toThrow(/limit must be an integer/);
      await expect(
        t.run((ctx) =>
          listRegistrationsForOccurrencePage(ctx, {
            organizationId: fixture.organizationId,
            occurrenceId: fixture.occurrenceId,
            viewerProfileId: makerId,
            viewerIsStaff: true,
            limit: badLimit,
          }),
        ),
      ).rejects.toThrow(/limit must be an integer/);
      await expect(
        t.run((ctx) =>
          getMyRegistrationsPage(ctx, {
            organizationId: fixture.organizationId,
            participantProfileId: harleyId,
            limit: badLimit,
          }),
        ),
      ).rejects.toThrow(/limit must be an integer/);
      await expect(
        t.run((ctx) =>
          listFeedbackForOccurrencePage(ctx, {
            organizationId: fixture.organizationId,
            occurrenceId: fixture.occurrenceId,
            limit: badLimit,
          }),
        ),
      ).rejects.toThrow(/limit must be an integer/);
      await expect(
        t.run((ctx) =>
          listOrgMembershipsPage(ctx, {
            organizationId: fixture.organizationId,
            limit: badLimit,
          }),
        ),
      ).rejects.toThrow(/limit must be an integer/);
      await expect(
        t.run((ctx) =>
          listOrgMemberProfileIdsPage(ctx, {
            organizationId: fixture.organizationId,
            limit: badLimit,
          }),
        ),
      ).rejects.toThrow(/limit must be an integer/);
      await expect(
        t.run((ctx) =>
          listMyOrganizationsPage(ctx, {
            userProfileId: makerId,
            limit: badLimit,
          }),
        ),
      ).rejects.toThrow(/limit must be an integer/);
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
  | { kind: "and"; expressions: Array<TieFilterExpr> }
  | { kind: "or"; expressions: Array<TieFilterExpr> };

function tieCompareValues(left: unknown, right: unknown): number {
  if (left === right) return 0;
  if (typeof left === "number" && typeof right === "number") {
    return left < right ? -1 : 1;
  }
  const l = String(left);
  const r = String(right);
  return l < r ? -1 : l > r ? 1 : 0;
}

function tieMatchesOp(op: TieCompOp, cmp: number): boolean {
  if (op === "eq") return cmp === 0;
  if (op === "gt") return cmp > 0;
  if (op === "gte") return cmp >= 0;
  if (op === "lt") return cmp < 0;
  return cmp <= 0;
}

function tieEvalExpr(
  doc: Record<string, unknown>,
  expr: TieFilterExpr | boolean,
): boolean {
  if (typeof expr === "boolean") return expr;
  if (expr.kind === "and") {
    return expr.expressions.every((e) => tieEvalExpr(doc, e));
  }
  if (expr.kind === "or") {
    return expr.expressions.some((e) => tieEvalExpr(doc, e));
  }
  const resolve = (v: TieFilterVal) =>
    typeof v === "object" ? doc[v.name] : v;
  return tieMatchesOp(
    expr.op,
    tieCompareValues(resolve(expr.left), resolve(expr.right)),
  );
}

function createFakeMultiTableCtx(args: {
  tables: Record<string, ReadonlyArray<Record<string, unknown>>>;
  indexFields: Record<string, ReadonlyArray<string>>;
}): Pick<QueryCtx, "db"> {
  const getById = (table: string, id: string) =>
    (args.tables[table] ?? []).find((row) => row._id === id) ?? null;

  class RangeBuilder {
    readonly filters: Array<{ op: TieCompOp; field: string; value: TieVal }> =
      [];
    private add(op: TieCompOp, field: string, value: TieVal) {
      this.filters.push({ op, field, value });
      return this;
    }
    eq(field: string, value: TieVal) {
      return this.add("eq", field, value);
    }
    gt(field: string, value: TieVal) {
      return this.add("gt", field, value);
    }
    gte(field: string, value: TieVal) {
      return this.add("gte", field, value);
    }
    lt(field: string, value: TieVal) {
      return this.add("lt", field, value);
    }
    lte(field: string, value: TieVal) {
      return this.add("lte", field, value);
    }
  }

  class FilterBuilder {
    field(name: string): TieFilterVal {
      return { kind: "field", name };
    }
    eq(left: TieFilterVal, right: TieFilterVal): TieFilterExpr {
      return { kind: "compare", op: "eq", left, right };
    }
    gt(left: TieFilterVal, right: TieFilterVal): TieFilterExpr {
      return { kind: "compare", op: "gt", left, right };
    }
    gte(left: TieFilterVal, right: TieFilterVal): TieFilterExpr {
      return { kind: "compare", op: "gte", left, right };
    }
    lt(left: TieFilterVal, right: TieFilterVal): TieFilterExpr {
      return { kind: "compare", op: "lt", left, right };
    }
    lte(left: TieFilterVal, right: TieFilterVal): TieFilterExpr {
      return { kind: "compare", op: "lte", left, right };
    }
    and(...expressions: Array<TieFilterExpr>): TieFilterExpr {
      return { kind: "and", expressions };
    }
    or(...expressions: Array<TieFilterExpr>): TieFilterExpr {
      return { kind: "or", expressions };
    }
  }

  const db = {
    async get(table: string, id: string) {
      return getById(table, id);
    },
    query(table: string) {
      return {
        withIndex(
          indexName: string,
          rangeFn: (q: RangeBuilder) => RangeBuilder,
        ) {
          const builder = new RangeBuilder();
          rangeFn(builder);
          const fields = args.indexFields[`${table}:${indexName}`];
          if (!fields) {
            throw new Error(
              `Missing fake index definition ${table}:${indexName}`,
            );
          }
          const makeQ = (
            order: "asc" | "desc",
            pred: ((doc: Record<string, unknown>) => boolean) | null,
          ) => ({
            order(dir: "asc" | "desc") {
              return makeQ(dir, pred);
            },
            filter(fn: (q: FilterBuilder) => TieFilterExpr | boolean) {
              const expr = fn(new FilterBuilder());
              return makeQ(order, (doc) => tieEvalExpr(doc, expr));
            },
            async take(count: number) {
              const dir = order === "asc" ? 1 : -1;
              const docs = (args.tables[table] ?? [])
                .filter((doc) =>
                  builder.filters.every((f) =>
                    tieMatchesOp(f.op, tieCompareValues(doc[f.field], f.value)),
                  ),
                )
                .sort((a, b) => {
                  for (const field of fields) {
                    const cmp = tieCompareValues(a[field], b[field]);
                    if (cmp !== 0) return cmp * dir;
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
      };
    },
  };
  return { db } as unknown as Pick<QueryCtx, "db">;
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

    const eventTypeDoc: Doc<"eventTypes"> = {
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
    };
    const seriesDoc: Doc<"eventSeries"> = {
      _id: seriesId,
      _creationTime: 1,
      organizationId: orgId,
      eventTypeId,
      firstStartTime: 1_000,
      firstEndTime: 2_000,
      mode: "single",
      status: "active",
    };

    // Equal startsAt=5000 AND equal _creationTime=100 across 4 distinct _ids,
    // plus another tie at startsAt=5000 with _creationTime=200.
    const occDocs: Array<Doc<"occurrences">> = [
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
    }));

    // Equal _creationTime=500 across 5 feedback rows with distinct _ids.
    const fbDocs: Array<Doc<"eventFeedback">> = [
      "fb_003",
      "fb_001",
      "fb_005",
      "fb_002",
      "fb_004",
    ].map((id) => ({
      _id: id as Id<"eventFeedback">,
      _creationTime: 500,
      organizationId: orgId,
      occurrenceId,
      registrationId: regId,
      participantProfileId: profileA,
      rating: 5,
      comment: `comment-${id}`,
    }));

    // Equal userProfileId AND equal _creationTime=300 across 3 rows + 2 rows for profileB.
    const memDocs: Array<Doc<"memberships">> = [
      { id: "mem_003", pid: profileA, ts: 300 },
      { id: "mem_001", pid: profileA, ts: 300 },
      { id: "mem_002", pid: profileA, ts: 300 },
      { id: "mem_005", pid: profileB, ts: 300 },
      { id: "mem_004", pid: profileB, ts: 300 },
    ].map((entry) => ({
      _id: entry.id as Id<"memberships">,
      _creationTime: entry.ts,
      organizationId: orgId,
      userProfileId: entry.pid,
      role: "member",
      status: "active",
    }));

    const profileDocs: Array<Doc<"userProfile">> = [
      {
        _id: profileA,
        _creationTime: 1,
        userId: "u_a",
        name: "Alice",
        email: "alice@example.test",
        privileges: [],
        accountStatus: "active",
      },
      {
        _id: profileB,
        _creationTime: 2,
        userId: "u_b",
        name: "Bob",
        email: "bob@example.test",
        privileges: [],
        accountStatus: "active",
      },
    ];

    const fakeCtx = createFakeMultiTableCtx({
      tables: {
        eventTypes: [eventTypeDoc],
        eventSeries: [seriesDoc],
        occurrences: occDocs,
        eventFeedback: fbDocs,
        memberships: memDocs,
        userProfile: profileDocs,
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

    for (const pageSize of [1, 2]) {
      const occPaged = await collectAllPages((cursor) =>
        listOccurrencesBySeriesPage(fakeCtx, {
          organizationId: orgId,
          viewerIsStaff: true,
          seriesId,
          limit: pageSize,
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
          limit: pageSize,
          cursor,
        }),
      );
      // Descending by (_creationTime, _id)
      expect(fbPaged.items.map((f) => f._id)).toEqual([
        "fb_005",
        "fb_004",
        "fb_003",
        "fb_002",
        "fb_001",
      ]);

      const memPaged = await collectAllPages((cursor) =>
        listOrgMembershipsPage(fakeCtx, {
          organizationId: orgId,
          limit: pageSize,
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
