import { afterEach, describe, expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import { startOfDayWithOffset, weekdayWithOffset } from "../shared/schedule";
import { flushScheduledFunctions, setupUsers } from "./helper";
import { enableUnmoderatedTextForTests } from "./testEnv";

enableUnmoderatedTextForTests();

const HOUR = 3_600_000;
const DAY = 86_400_000;

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

function nextMonday9am(offsetMinutes = 480): number {
  const today = startOfDayWithOffset(Date.now(), offsetMinutes);
  const dow = weekdayWithOffset(today, offsetMinutes);
  const diff = (1 - dow + 7) % 7;
  let candidate = today + diff * DAY + 9 * HOUR;
  if (candidate <= Date.now()) candidate += 7 * DAY;
  return candidate;
}

async function createOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function createExtraUser(
  ctx: Ctx,
  userId: string,
  name: string,
  email: string,
) {
  const id = await ctx.t.run((c) =>
    c.db.insert("userProfile", {
      userId,
      name,
      email,
      privileges: [],
      accountStatus: "active",
    }),
  );
  return { id, t: ctx.t.withIdentity({ subject: userId, name }) };
}

async function addMember(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
  role: "member" | "staff" = "member",
) {
  await ctx.t.run((c) =>
    c.db.insert("memberships", {
      organizationId,
      userProfileId,
      role,
      status: "active",
    }),
  );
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

    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Transfer Rate Class",
        slug: "transfer-rate-class",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
      },
    );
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
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Feedback Rate Class",
        slug: "feedback-rate-class",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
      },
    );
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
    const { eventTypeId } = await ctx.tMaker.mutation(
      api.events.eventTypes.createEventType,
      {
        organizationId,
        name: "Announce Rate Class",
        slug: "announce-rate-class",
        description: "x",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
      },
    );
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
    const fileId = await ctx.t.run(async (c) => {
      const storageId = await c.storage.store(
        new Blob(["retry"], { type: "image/png" }),
      );
      return await c.db.insert("fileRecords", {
        organizationId,
        storageId,
        originalName: "retry.png",
        mimeType: "image/png",
        status: "pending",
        moderationStatus: "failed",
        moderationCategories: "moderation-unavailable",
        uploadedBy: ctx.makerId,
      });
    });

    for (let i = 0; i < 5; i++) {
      await expect(
        ctx.tMaker.mutation(api.filesGateway.admin.retryFileModeration, {
          organizationId,
          fileId,
        }),
      ).resolves.toEqual({ fileId, scheduled: true });
    }
    await expect(
      ctx.tMaker.mutation(api.filesGateway.admin.retryFileModeration, {
        organizationId,
        fileId,
      }),
    ).rejects.toThrow(/RateLimited|rate limit/i);
  });

  test("createResource, adjustStock, and createPriceBook enforce catalog write rate limits", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Catalog Rate Org");
    const { materialId } = await ctx.tMaker.mutation(
      api.catalog.materials.createMaterial,
      {
        organizationId,
        name: "Rate Material",
        category: "Filament",
        unit: "g",
        initialStockMilli: 100_000,
      },
    );

    let resourceAllowed = 0;
    let resourceLimited = 0;
    for (let i = 0; i < 30; i++) {
      try {
        await ctx.tMaker.mutation(api.catalog.resources.createResource, {
          organizationId,
          name: `Rate Resource ${i}`,
          category: "room",
          type: "space",
          description: "x",
          quantityTotal: 1,
        });
        resourceAllowed++;
      } catch (error) {
        resourceLimited++;
        expect(String(error)).toMatch(/rate|RateLimited|limit/i);
      }
    }
    expect(resourceAllowed).toBeGreaterThan(0);
    expect(resourceLimited).toBeGreaterThan(0);

    let stockAllowed = 0;
    let stockLimited = 0;
    for (let i = 0; i < 30; i++) {
      try {
        await ctx.tMaker.mutation(api.catalog.materials.adjustStock, {
          organizationId,
          materialId,
          deltaMilli: 1,
          reason: "adjustment",
          referenceId: `stock-rate-${i}`,
        });
        stockAllowed++;
      } catch (error) {
        stockLimited++;
        expect(String(error)).toMatch(/rate|RateLimited|limit/i);
      }
    }
    expect(stockAllowed).toBeGreaterThan(0);
    expect(stockLimited).toBeGreaterThan(0);
    await flushScheduledFunctions(ctx.t);
  });

  test("createPriceBook enforces catalog write rate limit", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "PriceBook Rate Org");

    let bookAllowed = 0;
    let bookLimited = 0;
    for (let i = 0; i < 30; i++) {
      try {
        await ctx.tMaker.mutation(api.catalog.priceBooks.createPriceBook, {
          organizationId,
          name: `Rate Book ${i}`,
          currency: "PHP",
        });
        bookAllowed++;
      } catch (error) {
        bookLimited++;
        expect(String(error)).toMatch(/rate|RateLimited|limit/i);
      }
    }
    expect(bookAllowed).toBeGreaterThan(0);
    expect(bookLimited).toBeGreaterThan(0);
    await flushScheduledFunctions(ctx.t);
  });
});
