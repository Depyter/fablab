import { describe, expect, test } from "vitest";
import type { Id } from "../convex/_generated/dataModel";
import {
  MAX_LIST_SCAN as EVENTS_MAX_LIST_SCAN,
  getMyRegistrations,
  listFeedbackForOccurrence,
  listOccurrencesBySeries,
  listRegistrationsForOccurrence,
} from "../convex/events/service";
import {
  MAX_LIST_SCAN as IDENTITY_MAX_LIST_SCAN,
  listMyOrganizations,
  listOrgMemberships,
  MAX_ORG_MEMBERSHIP_LIST_LIMIT,
} from "../convex/identity/service";
import { setupUsers } from "./helper";

describe("bounded client-facing list discipline", () => {
  test("bounded list scan constants stay aligned at 1000", () => {
    expect(EVENTS_MAX_LIST_SCAN).toBe(1000);
    expect(IDENTITY_MAX_LIST_SCAN).toBe(1000);
    expect(MAX_ORG_MEMBERSHIP_LIST_LIMIT).toBe(1000);
  });

  test("all client-facing list functions fail closed instead of truncating past MAX_LIST_SCAN", async () => {
    const { t, makerId } = await setupUsers();
    const cap = EVENTS_MAX_LIST_SCAN;

    const fixture = await t.run(async (ctx) => {
      const organizationId = await ctx.db.insert("organizations", {
        name: "Collect Discipline Org",
        slug: "collect-discipline-org",
        timeZone: "Asia/Manila",
        currency: "PHP",
        status: "active",
      });
      const eventTypeId = await ctx.db.insert("eventTypes", {
        organizationId,
        name: "Collect Discipline Type",
        slug: "collect-discipline-type",
        description: "bounded collect fixture",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: cap + 10,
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
      for (let index = 0; index < cap + 1; index += 1) {
        const inserted = await ctx.db.insert("occurrences", {
          organizationId,
          eventSeriesId,
          eventTypeId,
          startsAt: startsAt + index * 60_000,
          endsAt: startsAt + index * 60_000 + 3_600_000,
          capacity: cap + 10,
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
      for (let index = 0; index < cap + 1; index += 1) {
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

      for (let index = 0; index < cap + 1; index += 1) {
        await ctx.db.insert("eventFeedback", {
          organizationId,
          occurrenceId,
          registrationId,
          participantProfileId: makerId,
          rating: 5,
          comment: `feedback-${index}`,
        });
      }

      for (let index = 0; index < cap + 1; index += 1) {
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

    await expect(
      t.run((ctx) =>
        listOccurrencesBySeries(ctx, {
          organizationId,
          viewerIsStaff: true,
          seriesId: eventSeriesId,
        }),
      ),
    ).rejects.toThrow(/Too many occurrences for this series \(max 1000\)/);

    await expect(
      t.run((ctx) =>
        listRegistrationsForOccurrence(ctx, {
          organizationId,
          occurrenceId,
          viewerProfileId: makerId,
          viewerIsStaff: true,
        }),
      ),
    ).rejects.toThrow(
      /Too many registrations for this occurrence \(max 1000\)/,
    );

    await expect(
      t.run((ctx) =>
        getMyRegistrations(ctx, {
          organizationId,
          participantProfileId: makerId,
        }),
      ),
    ).rejects.toThrow(
      /Too many registrations for this participant \(max 1000\)/,
    );

    await expect(
      t.run((ctx) =>
        listFeedbackForOccurrence(ctx, { organizationId, occurrenceId }),
      ),
    ).rejects.toThrow(
      /Too many feedback entries for this occurrence \(max 1000\)/,
    );

    await expect(
      t.run((ctx) => listOrgMemberships(ctx, organizationId)),
    ).rejects.toThrow(
      /Too many memberships for this organization \(max 1000\)/,
    );

    await expect(
      t.run((ctx) => listMyOrganizations(ctx, { userProfileId: makerId })),
    ).rejects.toThrow(/Too many memberships for this profile \(max 1000\)/);
  }, 30_000);
});
