import { describe, expect, test } from "vitest";
import { api } from "../convex/_generated/api";
import type { MutationCtx } from "../convex/_generated/server";
import {
  isModerationStaff,
  MODERATION_LIMITS,
} from "../convex/content/service/moderation";
import { applyModerationTargetState } from "../convex/content/service/moderationTargets";
import { createOrg } from "./fixtures";
import { setupUsers } from "./helper";

describe("content moderation service adapter contract", () => {
  test("isModerationStaff delegates to policy for roles and platform admins", () => {
    expect(MODERATION_LIMITS.maxTexts).toBe(20);
    for (const [input, expected] of [
      [{ orgRole: "owner" as const, profile: { privileges: [] } }, true],
      [{ orgRole: "admin" as const, profile: { privileges: [] } }, true],
      [{ orgRole: "staff" as const, profile: { privileges: [] } }, true],
      [{ orgRole: "member" as const, profile: { privileges: [] } }, false],
      [
        {
          orgRole: "member" as const,
          profile: { privileges: ["platform.admin"] },
        },
        true,
      ],
      [{ orgRole: null, profile: { privileges: ["platform.admin"] } }, false],
      [
        {
          orgRole: "member" as const,
          platformAdmin: true,
          profile: { privileges: [] },
        },
        true,
      ],
    ] as const) {
      expect(isModerationStaff(input)).toBe(expected);
    }
  });

  test("text target applyState is strictly O(1) without scanning organizations and fails closed on omitted/mismatched org", async () => {
    const ctx = await setupUsers();
    const orgA = await createOrg(ctx, "O1 Adapter Org A");
    const orgB = await createOrg(ctx, "O1 Adapter Org B");

    const { conversationId } = await ctx.tMaker.mutation(
      api.comms.mutations.createConversation,
      {
        organizationId: orgA,
        title: "O1 Adapter Chat",
      },
    );
    const { threadId } = await ctx.tMaker.mutation(
      api.comms.mutations.createThread,
      {
        organizationId: orgA,
        conversationId,
        title: "O1 Adapter Thread",
      },
    );

    const targets = await ctx.t.run(async (c) => {
      const eventTypeId = await c.db.insert("eventTypes", {
        organizationId: orgA,
        name: "O1 Event",
        slug: "o1-event",
        description: "O1 fixture",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        visibility: "public",
        status: "active",
        moderationStatus: "pending",
      });
      const resourceId = await c.db.insert("catalogResources", {
        organizationId: orgA,
        name: "O1 Resource",
        category: "machine",
        type: "laser",
        description: "O1 fixture",
        status: "available",
        quantityTotal: 1,
        imageFileIds: [],
        moderationStatus: "pending",
      });
      const materialId = await c.db.insert("catalogMaterials", {
        organizationId: orgA,
        name: "O1 Material",
        category: "Filament",
        unit: "g",
        currentStockMilli: 1000,
        moderationStatus: "pending",
      });
      const bookingId = await c.db.insert("bookings", {
        organizationId: orgA,
        kind: "service_job",
        participantProfileId: ctx.makerId,
        title: "O1 Booking",
        description: "O1 fixture",
        notes: "notes",
        status: "pending",
        totalCents: 0,
        totalPaidCents: 0,
        stockAllocated: false,
        moderationStatus: "pending",
      });
      const messageId = await c.db.insert("commsMessages", {
        organizationId: orgA,
        conversationId,
        threadId,
        senderKind: "system",
        content: "O1 fixture",
        moderationStatus: "pending",
        createdAt: Date.now(),
      });
      return [
        { targetType: "eventType", table: "eventTypes", targetId: eventTypeId },
        {
          targetType: "catalogResource",
          table: "catalogResources",
          targetId: resourceId,
        },
        {
          targetType: "catalogMaterial",
          table: "catalogMaterials",
          targetId: materialId,
        },
        { targetType: "booking", table: "bookings", targetId: bookingId },
        {
          targetType: "commsMessage",
          table: "commsMessages",
          targetId: messageId,
        },
      ] as const;
    });

    const withDbCounters = async <T>(
      fn: (wrappedCtx: MutationCtx) => Promise<T>,
    ) => {
      let queries = 0;
      let gets = 0;
      let result: T | undefined;
      let error: unknown;
      try {
        result = await ctx.t.run(async (c) => {
          const dbProxy = new Proxy(c.db, {
            get(target, prop, receiver) {
              if (prop === "query") {
                return (...args: unknown[]) => {
                  queries += 1;
                  return Reflect.apply(target.query, target, args);
                };
              }
              if (prop === "get") {
                return (...args: unknown[]) => {
                  gets += 1;
                  return Reflect.apply(target.get, target, args);
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          });
          return await fn({ ...c, db: dbProxy } as unknown as MutationCtx);
        });
      } catch (caught) {
        error = caught;
      }
      return { result, error, queries, gets };
    };

    const cleanState = {
      moderationStatus: "clean" as const,
      moderationCategory: undefined,
    };
    for (const fixture of targets) {
      const readDoc = () =>
        ctx.t.run((rc) => rc.db.get(fixture.table, fixture.targetId));
      const before = JSON.stringify(await readDoc());

      expect(
        await withDbCounters((c) =>
          applyModerationTargetState(
            c,
            fixture.targetType,
            fixture.targetId,
            cleanState,
          ),
        ),
        `${fixture.targetType} omitted org`,
      ).toEqual({ result: false, error: undefined, queries: 0, gets: 0 });
      expect(JSON.stringify(await readDoc())).toBe(before);

      expect(
        await withDbCounters((c) =>
          applyModerationTargetState(
            c,
            fixture.targetType,
            fixture.targetId,
            cleanState,
            orgB,
          ),
        ),
        `${fixture.targetType} mismatched org`,
      ).toEqual({ result: false, error: undefined, queries: 0, gets: 1 });
      expect(JSON.stringify(await readDoc())).toBe(before);

      const valid = await withDbCounters((c) =>
        applyModerationTargetState(
          c,
          fixture.targetType,
          fixture.targetId,
          cleanState,
          orgA,
        ),
      );
      expect(valid.error, `${fixture.targetType} valid org`).toBeUndefined();
      expect(valid.result, `${fixture.targetType} valid org`).toBe(true);
      expect(valid.queries, `${fixture.targetType} valid org queries`).toBe(0);
      expect(JSON.stringify(await readDoc())).toContain(
        '"moderationStatus":"clean"',
      );

      const illegal = await withDbCounters((c) =>
        applyModerationTargetState(
          c,
          fixture.targetType,
          fixture.targetId,
          { moderationStatus: "flagged", moderationCategory: "hate" },
          orgA,
        ),
      );
      expect(
        illegal.error,
        `${fixture.targetType} illegal transition`,
      ).toBeInstanceOf(Error);
      expect(illegal.queries).toBe(0);
    }
  });
});
