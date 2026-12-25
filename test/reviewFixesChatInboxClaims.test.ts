// Regression coverage for review fixes:
// - chat moderation accepts an injected provider client without OPENAI_API_KEY
// - admin inbox truncation flags account for capped recent arrays
// - storage-id file claims create fileClaims rows; entity release handles legacy
//   claimed fileRecords rows that predate fileClaims rows
import { describe, expect, test } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import type { ActionCtx } from "../convex/_generated/server";
import { moderateMessageAction } from "../convex/comms/service/chatMessages";
import {
  listFileClaimsForEntity,
  releaseFileClaimsForEntity,
} from "../convex/filesGateway/claims";
import { claimGatewayFiles } from "../convex/filesGateway/files";
import type { OpenAiModerationClient } from "../convex/lib/providers/openai";
import { setupUsers } from "./helper";
import { withEnv } from "./testEnv";

type Ctx = Awaited<ReturnType<typeof setupUsers>>;

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00,
]);

async function createOrg(ctx: Ctx, name: string): Promise<Id<"organizations">> {
  const created = await ctx.tMaker.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function storeBlob(ctx: Ctx): Promise<Id<"_storage">> {
  return await ctx.t.run((c) =>
    c.storage.store(
      new Blob([PNG_BYTES.slice().buffer as ArrayBuffer], {
        type: "image/png",
      }),
    ),
  );
}

async function insertFile(
  ctx: Ctx,
  args: {
    storageId: Id<"_storage">;
    uploadedBy: Id<"userProfile">;
    organizationId?: Id<"organizations">;
    status?: Doc<"fileRecords">["status"];
    moderationStatus?: Doc<"fileRecords">["moderationStatus"];
    claimedByType?: string;
    claimedById?: string;
  },
): Promise<Id<"fileRecords">> {
  return await ctx.t.run((c) =>
    c.db.insert("fileRecords", {
      storageId: args.storageId,
      originalName: "review-claims.png",
      mimeType: "image/png",
      status: args.status ?? "pending",
      moderationStatus: args.moderationStatus ?? "clean",
      uploadedBy: args.uploadedBy,
      ...(args.organizationId !== undefined
        ? { organizationId: args.organizationId }
        : {}),
      ...(args.claimedByType !== undefined
        ? { claimedByType: args.claimedByType }
        : {}),
      ...(args.claimedById !== undefined
        ? { claimedById: args.claimedById }
        : {}),
    }),
  );
}

async function getFile(
  ctx: Ctx,
  fileId: Id<"fileRecords">,
): Promise<Doc<"fileRecords"> | null> {
  return await ctx.t.run((c) => c.db.get("fileRecords", fileId));
}

describe("review fixes: chat moderation injected client", () => {
  test("moderateMessageAction uses an injected client when OPENAI_API_KEY is unset", async () => {
    await withEnv(
      { ALLOW_UNMODERATED_TEXT: undefined, OPENAI_API_KEY: undefined },
      async () => {
        const messageId = "review-message-1" as Id<"commsMessages">;
        const message: Doc<"commsMessages"> = {
          _id: messageId,
          _creationTime: 1,
          organizationId: "review-org" as Id<"organizations">,
          conversationId: "review-conversation" as Id<"commsConversations">,
          threadId: "review-thread" as Id<"commsThreads">,
          senderKind: "system",
          content: "client moderation regression",
          moderationStatus: "pending",
          createdAt: 1,
        };
        const applied: Array<{ status: string; category?: string }> = [];
        const clientCalls: Array<{ model: string; input: unknown }> = [];
        let scheduled = 0;
        const fakeCtx = {
          runQuery: async () => ({ ...message }),
          runMutation: async (
            _ref: unknown,
            args: {
              messageId: Id<"commsMessages">;
              status: string;
              category?: string;
            },
          ) => {
            applied.push({ status: args.status, category: args.category });
          },
          scheduler: {
            runAfter: async () => {
              scheduled += 1;
            },
          },
        } as unknown as ActionCtx;
        const client: OpenAiModerationClient = {
          moderations: {
            create: async (params) => {
              clientCalls.push({
                model: params.model,
                input: params.input,
              });
              return {
                results: [{ flagged: true, categories: { violence: true } }],
              };
            },
          },
        };

        await moderateMessageAction(
          fakeCtx,
          { messageId, attempt: 0 },
          { client },
        );

        expect(clientCalls).toHaveLength(1);
        expect(clientCalls[0]?.model).toBe("omni-moderation-latest");
        expect(clientCalls[0]?.input).toEqual([
          { type: "text", text: "client moderation regression" },
        ]);
        expect(applied).toEqual([
          { status: "flagged", category: "violent content" },
        ]);
        expect(scheduled).toBe(0);
      },
    );
  });
});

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

    await ctx.t.run((c) =>
      claimGatewayFiles(c, {
        storageIds: [storageId],
        claimedByType: "catalogResource",
        claimedById: "gw-resource-1",
        actorProfileId: ctx.makerId,
        organizationId,
      }),
    );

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
    await ctx.t.run((c) =>
      claimGatewayFiles(c, {
        storageIds: [storageId],
        claimedByType: "catalogResource",
        claimedById: "gw-resource-1",
        actorProfileId: ctx.makerId,
        organizationId,
      }),
    );
    expect(
      await ctx.t.run((c) =>
        c.db
          .query("fileClaims")
          .withIndex("by_file", (q) => q.eq("fileId", fileId))
          .collect(),
      ),
    ).toHaveLength(1);
    await expect(
      ctx.t.run((c) =>
        claimGatewayFiles(c, {
          storageIds: [storageId],
          claimedByType: "catalogMaterial",
          claimedById: "other-entity",
          actorProfileId: ctx.makerId,
          organizationId,
        }),
      ),
    ).rejects.toThrow(/already been claimed/);

    // Missing storage keeps the existing "Untracked file" error.
    const untracked = await storeBlob(ctx);
    await expect(
      ctx.t.run((c) =>
        claimGatewayFiles(c, {
          storageIds: [untracked],
          claimedByType: "catalogResource",
          claimedById: "gw-resource-2",
          actorProfileId: ctx.makerId,
          organizationId,
        }),
      ),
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

    const releasedOrgA = await ctx.t.run((c) =>
      releaseFileClaimsForEntity(c, {
        claimedByType: "booking",
        claimedById: "legacy-b1",
        organizationId: orgA,
      }),
    );
    expect(releasedOrgA).toBe(1);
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

    const releasedRest = await ctx.t.run((c) =>
      releaseFileClaimsForEntity(c, {
        claimedByType: "booking",
        claimedById: "legacy-b1",
      }),
    );
    expect(releasedRest).toBe(1);
    expect(await getFile(ctx, legacyOrgB)).toMatchObject({ status: "pending" });
    expect(
      await ctx.t.run((c) =>
        releaseFileClaimsForEntity(c, {
          claimedByType: "booking",
          claimedById: "legacy-b1",
        }),
      ),
    ).toBe(0);
  });
});
