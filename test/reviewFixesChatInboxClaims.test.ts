// Regression coverage for review fixes:
// - admin inbox truncation flags account for capped recent arrays
// - storage-id file claims create fileClaims rows; entity release handles legacy
//   claimed fileRecords rows that predate fileClaims rows
import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Id } from "../convex/_generated/dataModel";
import {
  listFileClaimsForEntity,
  releaseFileClaimsForEntity,
} from "../convex/filesGateway/claims";
import { claimGatewayFiles } from "../convex/filesGateway/files";
import { createOrg, getFile, insertFile, storeBlob } from "./fixtures";
import { setupUsers } from "./helper";

describe("review fixes: admin inbox truncation flags", () => {
  test("deliveryFailures is truncated when recent failure arrays are capped under scan caps", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Review Inbox Delivery");
    const now = Date.now();
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 11; i++) {
        await c.db.insert("domainEvents", {
          organizationId,
          aggregateType: "booking",
          aggregateId: `review-event-${i}`,
          eventType: "booking.reviewDead",
          payload: "{}",
          consumedAt: now + i,
          attempts: 5,
          lastError: "dead",
          deadLetteredAt: now + i,
        });
      }
      const endpointId = await c.db.insert("webhookEndpoints", {
        organizationId,
        url: "https://example.test/review-hook",
        secret: "s".repeat(32),
        active: true,
        events: ["booking.created"],
      });
      for (let i = 0; i < 11; i++) {
        await c.db.insert("webhookDeliveries", {
          organizationId,
          endpointId,
          eventId: `review-delivery-${i}`,
          eventType: "booking.created",
          payload: "{}",
          status: i % 2 === 0 ? "failed" : "deadLetter",
          attempts: 2,
          lastError: "failed",
          nextAttemptAt: now,
        });
      }
      for (let i = 0; i < 11; i++) {
        await c.db.insert("notifications", {
          organizationId,
          recipientProfileId: ctx.harleyId,
          channel: "email",
          templateKey: "booking.created",
          eventType: "booking.created",
          subject: "Subject",
          body: "Body",
          payload: "{}",
          status: "deadLetter",
          idempotencyKey: `review-dead-${i}`,
          fireAt: now,
          nextAttemptAt: now,
          attempts: 5,
          lastError: "dead",
        });
      }
    });

    const inbox = await ctx.tMaker.query(api.admin.inbox.getStaffInbox, {
      organizationId,
    });
    expect(inbox.deliveryFailures.countsCapped).toBe(false);
    expect(inbox.truncated.deliveryFailures).toBe(true);
    expect(inbox.deliveryFailures.domainEvents.count).toBe(11);
    expect(inbox.deliveryFailures.domainEvents.recent).toHaveLength(10);
    expect(inbox.deliveryFailures.webhooks.count).toBe(11);
    expect(inbox.deliveryFailures.webhooks.recent).toHaveLength(10);
    expect(inbox.deliveryFailures.notifications.count).toBe(11);
    expect(inbox.deliveryFailures.notifications.recent).toHaveLength(5);
  });

  test("filesAttention is truncated when recent flagged files are capped under scan caps", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Review Inbox Files");
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 11; i++) {
        const storageId = await c.storage.store(
          new Blob([`flagged-${i}`], { type: "image/png" }),
        );
        await c.db.insert("fileRecords", {
          organizationId,
          storageId,
          originalName: `flagged-${i}.png`,
          mimeType: "image/png",
          status: "flagged",
          moderationStatus: "flagged",
          uploadedBy: ctx.harleyId,
        });
      }
    });

    const inbox = await ctx.tMaker.query(api.admin.inbox.getStaffInbox, {
      organizationId,
    });
    expect(inbox.filesAttention.countsCapped).toBe(false);
    expect(inbox.truncated.filesAttention).toBe(true);
    expect(inbox.filesAttention.flaggedCount).toBe(11);
    expect(inbox.filesAttention.flagged).toHaveLength(10);
  });
});

describe("review fixes: file claims gateway routing and legacy release", () => {
  test("claimGatewayFiles and claimFilesInternal create claim rows visible to listFileClaimsForEntity", async () => {
    const ctx = await setupUsers();
    const organizationId = await createOrg(ctx, "Review Gateway Claims");
    const storageId = await storeBlob(ctx);
    const fileId = await insertFile(ctx, {
      storageId,
      uploadedBy: ctx.makerId,
      organizationId,
    });
    const claim = (
      claimedByType: string,
      claimedById: string,
      storageIds: Array<Id<"_storage">> = [storageId],
    ) =>
      ctx.t.run((c) =>
        claimGatewayFiles(c, {
          storageIds,
          claimedByType,
          claimedById,
          actorProfileId: ctx.makerId,
          organizationId,
        }),
      );

    await claim("catalogResource", "gw-resource-1");
    expect(await getFile(ctx, fileId)).toMatchObject({
      status: "claimed",
      claimedByType: "catalogResource",
      claimedById: "gw-resource-1",
    });
    const claims = await ctx.t.run((c) =>
      listFileClaimsForEntity(c, {
        claimedByType: "catalogResource",
        claimedById: "gw-resource-1",
      }),
    );
    expect(claims).toHaveLength(1);
    expect(claims[0]).toMatchObject({
      fileId,
      organizationId,
      claimedByType: "catalogResource",
      claimedById: "gw-resource-1",
    });

    // Idempotent retry keeps one claim row; another entity is rejected.
    await claim("catalogResource", "gw-resource-1");
    expect(
      await ctx.t.run((c) =>
        c.db
          .query("fileClaims")
          .withIndex("by_file", (q) => q.eq("fileId", fileId))
          .collect(),
      ),
    ).toHaveLength(1);
    await expect(claim("catalogMaterial", "other-entity")).rejects.toThrow(
      /already been claimed/,
    );

    // Missing storage keeps the existing "Untracked file" error.
    const untracked = await storeBlob(ctx);
    await expect(
      claim("catalogResource", "gw-resource-2", [untracked]),
    ).rejects.toThrow("Untracked file");

    // Internal mutation endpoint routes through the same claim-row service.
    const internalStorage = await storeBlob(ctx);
    const internalFile = await insertFile(ctx, {
      storageId: internalStorage,
      uploadedBy: ctx.makerId,
      organizationId,
    });
    await ctx.t.mutation(internal.filesGateway.files.claimFilesInternal, {
      storageIds: [internalStorage],
      claimedByType: "booking",
      claimedById: "gw-booking-1",
      actorProfileId: ctx.makerId,
      organizationId,
    });
    const bookingClaims = await ctx.t.run((c) =>
      listFileClaimsForEntity(c, {
        claimedByType: "booking",
        claimedById: "gw-booking-1",
      }),
    );
    expect(bookingClaims.map((row) => row.fileId)).toEqual([internalFile]);
  });

  test("releaseFileClaimsForEntity releases legacy claimed fileRecords without claim rows and respects organizationId", async () => {
    const ctx = await setupUsers();
    const orgA = await createOrg(ctx, "Review Legacy Release A");
    const orgB = await createOrg(ctx, "Review Legacy Release B");
    const legacyOrgA = await insertFile(ctx, {
      storageId: await storeBlob(ctx),
      uploadedBy: ctx.makerId,
      organizationId: orgA,
      status: "claimed",
      claimedByType: "booking",
      claimedById: "legacy-b1",
    });
    const legacyOrgB = await insertFile(ctx, {
      storageId: await storeBlob(ctx),
      uploadedBy: ctx.makerId,
      organizationId: orgB,
      status: "claimed",
      claimedByType: "booking",
      claimedById: "legacy-b1",
    });
    const legacyOther = await insertFile(ctx, {
      storageId: await storeBlob(ctx),
      uploadedBy: ctx.makerId,
      organizationId: orgA,
      status: "claimed",
      claimedByType: "booking",
      claimedById: "legacy-other",
    });
    const release = (organizationId?: Id<"organizations">) =>
      ctx.t.run((c) =>
        releaseFileClaimsForEntity(c, {
          claimedByType: "booking",
          claimedById: "legacy-b1",
          ...(organizationId !== undefined ? { organizationId } : {}),
        }),
      );

    expect(await release(orgA)).toBe(1);
    const releasedLegacyA = await getFile(ctx, legacyOrgA);
    expect(releasedLegacyA).toMatchObject({ status: "pending" });
    expect(releasedLegacyA?.claimedByType).toBeUndefined();
    expect(releasedLegacyA?.claimedById).toBeUndefined();
    expect(await getFile(ctx, legacyOrgB)).toMatchObject({
      status: "claimed",
      claimedById: "legacy-b1",
    });
    expect(await getFile(ctx, legacyOther)).toMatchObject({
      status: "claimed",
      claimedById: "legacy-other",
    });

    expect(await release()).toBe(1);
    expect(await getFile(ctx, legacyOrgB)).toMatchObject({ status: "pending" });
    expect(await release()).toBe(0);
  });
});
