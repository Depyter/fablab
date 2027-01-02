import { afterEach, describe, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import {
  addMember,
  createEventType,
  createExtraUser,
  createOrg,
  HOUR_MS as HOUR,
  insertFile,
  nextMonday9am,
  storeBlob,
} from "./fixtures";
import { flushScheduledFunctions, setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

enableUnmoderatedTextForTests();

async function burst(fn: (index: number) => Promise<unknown>) {
  let allowed = 0;
  let limited = 0;
  for (let i = 0; i < 30; i++) {
    try {
      await fn(i);
      allowed++;
    } catch (error) {
      limited++;
      expect(String(error)).toMatch(/rate|RateLimited|limit/i);
    }
  }
  expect(allowed).toBeGreaterThan(0);
  expect(limited).toBeGreaterThan(0);
}

describe("per-endpoint rate limit buckets", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("transferRegistration enforces token bucket capacity 5", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Transfer Rate Org");
    const u1 = await createExtraUser(
      ctx,
      "rl-tr-1",
      "Transfer U1",
      "rl-tr-1@example.test",
    );
    const u2 = await createExtraUser(
      ctx,
      "rl-tr-2",
      "Transfer U2",
      "rl-tr-2@example.test",
    );
    const staff = await createExtraUser(
      ctx,
      "rl-tr-staff",
      "Transfer Staff",
      "rl-tr-staff@example.test",
    );
    await addMember(ctx, organizationId, u1.id);
    await addMember(ctx, organizationId, u2.id);
    await addMember(ctx, organizationId, staff.id, "staff");

    const eventTypeId = await createEventType(ctx, organizationId, {
      name: "Transfer Rate Class",
      slug: "transfer-rate-class",
    });
    const start = nextMonday9am();
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start,
        endsAt: start + HOUR,
      },
    );
    const reg = await u1.t.mutation(
      api.events.registrations.registerForOccurrence,
      { organizationId, occurrenceId },
    );

    for (let i = 0; i < 5; i++) {
      await staff.t.mutation(api.events.registrations.transferRegistration, {
        organizationId,
        registrationId: reg.registrationId,
        targetProfileId: i % 2 === 0 ? u2.id : u1.id,
      });
    }
    await expect(
      staff.t.mutation(api.events.registrations.transferRegistration, {
        organizationId,
        registrationId: reg.registrationId,
        targetProfileId: u1.id,
      }),
    ).rejects.toThrow(/RateLimited|rate|limit/i);
    await flushScheduledFunctions(ctx.t);
  });

  test("submitFeedback enforces token bucket capacity 5", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Feedback Rate Org");
    const limiter = await createExtraUser(
      ctx,
      "rl-fb-user",
      "Feedback Limiter",
      "rl-fb@example.test",
    );
    await addMember(ctx, organizationId, limiter.id);
    const eventTypeId = await createEventType(ctx, organizationId, {
      name: "Feedback Rate Class",
      slug: "feedback-rate-class",
    });
    const start = nextMonday9am();
    for (let i = 0; i < 6; i++) {
      const { occurrenceId } = await ctx.tMaker.mutation(
        api.events.occurrences.createOccurrence,
        {
          organizationId,
          eventTypeId,
          startsAt: start + i * HOUR,
          endsAt: start + (i + 1) * HOUR,
        },
      );
      const reg = await limiter.t.mutation(
        api.events.registrations.registerForOccurrence,
        { organizationId, occurrenceId },
      );
      await ctx.t.run(async (c) => {
        await c.db.patch("registrations", reg.registrationId, {
          status: "checkedIn",
        });
        await c.db.patch("occurrences", occurrenceId, { status: "completed" });
      });
      if (i < 5) {
        await limiter.t.mutation(api.events.feedback.submitFeedback, {
          organizationId,
          occurrenceId,
          rating: 5,
          comment: `ok ${i}`,
        });
      } else {
        await expect(
          limiter.t.mutation(api.events.feedback.submitFeedback, {
            organizationId,
            occurrenceId,
            rating: 5,
            comment: "over limit",
          }),
        ).rejects.toThrow(/RateLimited|rate|limit/i);
      }
    }
    await flushScheduledFunctions(ctx.t);
  });

  test("sendAnnouncement enforces per-sender token bucket capacity 20", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Announce Rate Org");
    const eventTypeId = await createEventType(ctx, organizationId, {
      name: "Announce Rate Class",
      slug: "announce-rate-class",
    });
    const start = nextMonday9am();
    const { occurrenceId } = await ctx.tMaker.mutation(
      api.events.occurrences.createOccurrence,
      {
        organizationId,
        eventTypeId,
        startsAt: start,
        endsAt: start + HOUR,
      },
    );

    for (let i = 0; i < 20; i++) {
      await ctx.tMaker.mutation(api.notify.announcements.sendAnnouncement, {
        organizationId,
        occurrenceId,
        title: `Burst ${i}`,
        message: "Body",
      });
    }
    await expect(
      ctx.tMaker.mutation(api.notify.announcements.sendAnnouncement, {
        organizationId,
        occurrenceId,
        title: "Overflow",
        message: "Body",
      }),
    ).rejects.toThrow(/rate|limit|too many/i);
    await flushScheduledFunctions(ctx.t);
  });

  test("retryFileModeration enforces staff retry token bucket", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Retry File Rate Org");
    vi.useFakeTimers();
    const storageId = await storeBlob(ctx.t, "retry", "image/png");
    const fileId = await insertFile(ctx.t, {
      organizationId,
      storageId,
      originalName: "retry.png",
      status: "pending",
      moderationStatus: "failed",
      moderationCategories: "moderation-unavailable",
      uploadedBy: ctx.makerId,
    });

    for (let i = 0; i < 5; i++) {
      await expect(
        ctx.tMaker.mutation(api.filesGateway.mutations.retryFileModeration, {
          organizationId,
          fileId,
        }),
      ).resolves.toEqual({ fileId, scheduled: true });
    }
    await expect(
      ctx.tMaker.mutation(api.filesGateway.mutations.retryFileModeration, {
        organizationId,
        fileId,
      }),
    ).rejects.toThrow(/RateLimited|rate limit/i);
  });

  test("createResource, adjustStock, and createPriceBook enforce catalog write rate limits", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Catalog Rate Org");
    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.mutations.createMaterial,
      {
        organizationId,
        name: "Rate Material",
        category: "Filament",
        unit: "g",
        initialStockMilli: 100_000,
      },
    );

    await burst((i) =>
      ctx.tMaker.mutation(api.catalog.mutations.createResource, {
        organizationId,
        name: `Rate Resource ${i}`,
        category: "room",
        type: "space",
        description: "x",
        quantityTotal: 1,
      }),
    );
    await burst((i) =>
      ctx.tMaker.mutation(api.catalog.mutations.adjustStock, {
        organizationId,
        materialId,
        deltaMilli: 1,
        reason: "adjustment",
        referenceId: `stock-rate-${i}`,
      }),
    );
    await flushScheduledFunctions(ctx.t);
  });

  test("createPriceBook enforces catalog write rate limit", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "PriceBook Rate Org");

    await burst((i) =>
      ctx.tMaker.mutation(api.catalog.mutations.createPriceBook, {
        organizationId,
        name: `Rate Book ${i}`,
        currency: "PHP",
      }),
    );
    await flushScheduledFunctions(ctx.t);
  });
});
