import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { ALLOWED_MIME_TYPES, MAX_FILE_SIZE_BYTES } from "../convex/constants";
import {
  assertMaxLength,
  isModerationStaff,
  MODERATION_LIMITS,
  moderateTextItems,
  normalizeBoundedText,
  sameTextList,
  stripModerationMetadata,
} from "../convex/content/moderation";
import {
  bookingModerationTexts,
  catalogMaterialModerationTexts,
  catalogResourceModerationTexts,
  enqueueTargetModeration,
  eventTypeModerationTexts,
  gatherTargetTexts,
  normalizeModerationTexts,
} from "../convex/content/moderationQueue";
import {
  claimGatewayFileIds,
  releaseGatewayFileClaims,
  releaseGatewayFileClaimsByStorageIds,
  resolveFileRef,
  resolveFileRefForStorageId,
  resolveFileRefsForStorageIds,
} from "../convex/filesGateway/claims";
import {
  resolveUploadMetadata,
  validateUploadMetadata,
} from "../convex/filesGateway/files";
import {
  isFileEligible,
  moderationBypassEnabled,
  textModerationBypassEnabled,
} from "../convex/filesGateway/moderationPolicy";
import { isModerationVisible } from "../convex/lib/moderationState";
import { zonedDayBounds } from "../shared/zonedTime";
import {
  flushScheduledFunctions,
  resolveTestSubject,
  setupUsers,
} from "./helper";
import { withEnv } from "./testEnv";

const openaiMock = vi.hoisted(() => ({
  create: vi.fn(),
}));

vi.mock("openai", () => ({
  default: class MockOpenAI {
    moderations = { create: openaiMock.create };
  },
}));

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type FileModerationStatus = Doc<"fileRecords">["moderationStatus"];
const DAY = 86_400_000;
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00,
]);

function requireRow<T>(row: T | null | undefined, label: string): T {
  if (row === null || row === undefined) {
    throw new Error(`Missing ${label}`);
  }
  return row;
}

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

async function createExtraUser(
  ctx: Ctx,
  userId: string,
  name: string,
  email: string,
  options: {
    privileges?: Array<"platform.admin" | "org.create">;
    accountStatus?: "active" | "suspended";
    banExpiresAt?: number;
  } = {},
) {
  const id = await ctx.t.run(async (c) =>
    c.db.insert("userProfile", {
      userId,
      name,
      email,
      privileges: options.privileges ?? [],
      accountStatus: options.accountStatus ?? "active",
      ...(options.banExpiresAt !== undefined
        ? { banExpiresAt: options.banExpiresAt }
        : {}),
    }),
  );
  return {
    id,
    userId,
    t: ctx.t.withIdentity({ subject: userId, name }),
  };
}

async function createOrg(
  ctx: Ctx,
  name: string,
  owner: Ctx["tMaker"] | Ctx["tAera"] = ctx.tMaker,
): Promise<Id<"organizations">> {
  const created = await owner.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function addMembership(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
  role: "owner" | "admin" | "staff" | "member",
  status: "active" | "suspended" = "active",
): Promise<Id<"memberships">> {
  return await ctx.t.run(async (c) =>
    c.db.insert("memberships", {
      organizationId,
      userProfileId,
      role,
      status,
    }),
  );
}

async function storeBlob(
  ctx: Ctx,
  content: string | Uint8Array,
  type?: string,
): Promise<Id<"_storage">> {
  const part: BlobPart =
    typeof content === "string"
      ? content
      : (content.slice().buffer as ArrayBuffer);
  return await ctx.t.run((c) =>
    c.storage.store(
      new Blob([part], type !== undefined ? { type } : undefined),
    ),
  );
}

async function blobExists(
  ctx: Ctx,
  storageId: Id<"_storage">,
): Promise<boolean> {
  return await ctx.t.run(
    async (c) => (await c.storage.get(storageId)) !== null,
  );
}

async function insertFileRecord(
  ctx: Ctx,
  args: {
    uploadedBy: Id<"userProfile">;
    storageId?: Id<"_storage">;
    content?: string | Uint8Array;
    contentType?: string;
    originalName?: string;
    mimeType?: string;
    organizationId?: Id<"organizations">;
    status?: Doc<"fileRecords">["status"];
    moderationStatus?: FileModerationStatus;
    moderationCategories?: string;
    moderatedAt?: number;
    claimedByType?: string;
    claimedById?: string;
  },
): Promise<{ fileId: Id<"fileRecords">; storageId: Id<"_storage"> }> {
  const mimeType = args.mimeType ?? "image/png";
  const storageId =
    args.storageId ??
    (await storeBlob(
      ctx,
      args.content ?? PNG_BYTES,
      args.contentType ?? mimeType,
    ));
  const fileId = await ctx.t.run(async (c) =>
    c.db.insert("fileRecords", {
      ...(args.organizationId !== undefined
        ? { organizationId: args.organizationId }
        : {}),
      storageId,
      originalName: args.originalName ?? "file.png",
      mimeType,
      status: args.status ?? "pending",
      moderationStatus: args.moderationStatus ?? "pending",
      ...(args.moderationCategories !== undefined
        ? { moderationCategories: args.moderationCategories }
        : {}),
      ...(args.moderatedAt !== undefined
        ? { moderatedAt: args.moderatedAt }
        : {}),
      uploadedBy: args.uploadedBy,
      ...(args.claimedByType !== undefined
        ? { claimedByType: args.claimedByType }
        : {}),
      ...(args.claimedById !== undefined
        ? { claimedById: args.claimedById }
        : {}),
    }),
  );
  return { fileId, storageId };
}

async function getFileRecord(
  ctx: Ctx,
  fileId: Id<"fileRecords">,
): Promise<Doc<"fileRecords"> | null> {
  return await ctx.t.run((c) => c.db.get("fileRecords", fileId));
}

async function allAuditEvents(ctx: Ctx): Promise<Array<Doc<"auditEvents">>> {
  return await ctx.t.run((c) => c.db.query("auditEvents").collect());
}

function moderationResponse(
  entries: Array<{
    flagged: boolean;
    categories?: Record<string, boolean>;
  }>,
) {
  return {
    results: entries.map((entry) => ({
      flagged: entry.flagged,
      categories: entry.categories ?? {},
    })),
  };
}

async function patchStorageSize(
  ctx: Ctx,
  storageId: Id<"_storage">,
  size: number,
): Promise<void> {
  await ctx.t.run(async (c) => {
    const writable = c.db as unknown as {
      patch: (
        table: string,
        id: string,
        value: Record<string, unknown>,
      ) => Promise<void>;
    };
    await writable.patch("_storage", storageId, { size });
  });
}

async function insertEventTypeDoc(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  options: {
    name?: string;
    description?: string;
    moderationStatus?: "pending" | "clean" | "flagged" | "failed";
    moderationTaskId?: Id<"moderationTasks">;
  } = {},
): Promise<Id<"eventTypes">> {
  return await ctx.t.run((c) =>
    c.db.insert("eventTypes", {
      organizationId,
      name: options.name ?? "Doc Event",
      slug: "doc-event",
      description: options.description ?? "doc description",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      visibility: "public",
      status: "active",
      moderationStatus: options.moderationStatus ?? "pending",
      ...(options.moderationTaskId !== undefined
        ? { moderationTaskId: options.moderationTaskId }
        : {}),
    }),
  );
}

async function insertResourceDoc(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  options: {
    name?: string;
    description?: string;
    moderationStatus?: "pending" | "clean" | "flagged" | "failed";
    moderationTaskId?: Id<"moderationTasks">;
  } = {},
): Promise<Id<"catalogResources">> {
  return await ctx.t.run((c) =>
    c.db.insert("catalogResources", {
      organizationId,
      name: options.name ?? "Doc Resource",
      category: "machine",
      type: "laser",
      description: options.description ?? "doc description",
      status: "available",
      quantityTotal: 1,
      imageFileIds: [],
      moderationStatus: options.moderationStatus ?? "pending",
      ...(options.moderationTaskId !== undefined
        ? { moderationTaskId: options.moderationTaskId }
        : {}),
    }),
  );
}

async function insertMaterialDoc(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  options: {
    name?: string;
    moderationStatus?: "pending" | "clean" | "flagged" | "failed";
    moderationTaskId?: Id<"moderationTasks">;
  } = {},
): Promise<Id<"catalogMaterials">> {
  return await ctx.t.run((c) =>
    c.db.insert("catalogMaterials", {
      organizationId,
      name: options.name ?? "Doc Material",
      category: "Filament",
      unit: "g",
      currentStockMilli: 1000,
      moderationStatus: options.moderationStatus ?? "pending",
      ...(options.moderationTaskId !== undefined
        ? { moderationTaskId: options.moderationTaskId }
        : {}),
    }),
  );
}

async function insertBookingDoc(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  options: {
    name?: string;
    moderationStatus?: "pending" | "clean" | "flagged" | "failed";
    moderationTaskId?: Id<"moderationTasks">;
  } = {},
): Promise<Id<"bookings">> {
  return await ctx.t.run((c) =>
    c.db.insert("bookings", {
      organizationId,
      kind: "service_job",
      participantProfileId: ctx.makerId,
      title: options.name ?? "Doc Booking",
      description: "doc description",
      notes: "doc notes",
      status: "pending",
      totalCents: 0,
      totalPaidCents: 0,
      stockAllocated: false,
      moderationStatus: options.moderationStatus ?? "pending",
      ...(options.moderationTaskId !== undefined
        ? { moderationTaskId: options.moderationTaskId }
        : {}),
    }),
  );
}

async function insertTaskDoc(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    targetType: Doc<"moderationTasks">["targetType"];
    targetId: string;
    texts?: string[];
    status?: Doc<"moderationTasks">["status"];
    attempts?: number;
    nextAttemptAt?: number;
    leaseUntil?: number;
    categories?: string;
    lastError?: string;
  },
): Promise<Id<"moderationTasks">> {
  return await ctx.t.run((c) =>
    c.db.insert("moderationTasks", {
      organizationId: args.organizationId,
      targetType: args.targetType,
      targetId: args.targetId,
      texts: args.texts ?? ["text"],
      status: args.status ?? "pending",
      attempts: args.attempts ?? 0,
      nextAttemptAt: args.nextAttemptAt ?? 0,
      ...(args.leaseUntil !== undefined ? { leaseUntil: args.leaseUntil } : {}),
      ...(args.categories !== undefined ? { categories: args.categories } : {}),
      ...(args.lastError !== undefined ? { lastError: args.lastError } : {}),
    }),
  );
}

async function moderationTasksFor(
  ctx: Ctx,
  targetType: Doc<"moderationTasks">["targetType"],
  targetId: string,
): Promise<Array<Doc<"moderationTasks">>> {
  const rows = await ctx.t.run(async (c) =>
    c.db
      .query("moderationTasks")
      .withIndex("by_target_status", (q) =>
        q.eq("targetType", targetType).eq("targetId", targetId),
      )
      .collect(),
  );
  return rows.sort((a, b) => a._creationTime - b._creationTime);
}

async function setupModerationOrg(
  ctx: Ctx,
  name: string,
): Promise<Id<"organizations">> {
  const organizationId = await createOrg(ctx, name);
  const harleyId = await profileIdBySubject(ctx.t, "1");
  await addMembership(ctx, organizationId, harleyId, "member");
  return organizationId;
}

describe("files gateway unit helpers and moderation policy", () => {
  beforeEach(() => {
    openaiMock.create.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("resolveUploadMetadata covers success, absent syscall, null metadata, errors and convex-test fallback", async () => {
    const storageId = "storage-id" as Id<"_storage">;
    const asUploadCtx = (value: unknown) =>
      value as Parameters<typeof resolveUploadMetadata>[0];

    const nosyscall = asUploadCtx({
      storage: {},
      db: {
        system: {
          get: async () => ({ size: 12, contentType: undefined }),
        },
      },
    });
    await expect(resolveUploadMetadata(nosyscall, storageId)).resolves.toEqual({
      size: 12,
      contentType: null,
    });

    const nosyscallMissing = asUploadCtx({
      storage: {},
      db: { system: { get: async () => null } },
    });
    await expect(
      resolveUploadMetadata(nosyscallMissing, storageId),
    ).resolves.toBeNull();

    const direct = asUploadCtx({
      storage: {
        getMetadata: async () => ({
          size: 7,
          contentType: "IMAGE/PNG; charset=x",
        }),
      },
      db: {
        system: {
          get: async () => {
            throw new Error("must not fall back");
          },
        },
      },
    });
    await expect(resolveUploadMetadata(direct, storageId)).resolves.toEqual({
      size: 7,
      contentType: "IMAGE/PNG; charset=x",
    });

    const directNoType = asUploadCtx({
      storage: {
        getMetadata: async () => ({ size: 7, contentType: undefined }),
      },
      db: { system: { get: async () => null } },
    });
    await expect(
      resolveUploadMetadata(directNoType, storageId),
    ).resolves.toEqual({ size: 7, contentType: null });

    const emptyMetadata = asUploadCtx({
      storage: { getMetadata: async () => null },
      db: { system: { get: async () => null } },
    });
    await expect(
      resolveUploadMetadata(emptyMetadata, storageId),
    ).resolves.toBeNull();

    const genericError = asUploadCtx({
      storage: {
        getMetadata: async () => {
          throw new Error("storage backend exploded");
        },
      },
      db: { system: { get: async () => null } },
    });
    await expect(
      resolveUploadMetadata(genericError, storageId),
    ).rejects.toThrow(/Unable to verify uploaded file metadata/);

    const testFallback = asUploadCtx({
      storage: {
        getMetadata: async () => {
          throw new Error(
            '`convexTest` does not support async syscall: "1.0/storageGetMetadata"',
          );
        },
      },
      db: {
        system: {
          get: async () => ({ size: 9, contentType: undefined }),
        },
      },
    });
    await expect(
      resolveUploadMetadata(testFallback, storageId),
    ).resolves.toEqual({ size: 9, contentType: null });

    const testFallbackNull = asUploadCtx({
      storage: {
        getMetadata: async () => {
          throw new Error(
            '`convexTest` does not support async syscall: "1.0/storageGetMetadata"',
          );
        },
      },
      db: { system: { get: async () => null } },
    });
    await expect(
      resolveUploadMetadata(testFallbackNull, storageId),
    ).resolves.toBeNull();
  });

  test("validateUploadMetadata enforces boundaries, canonical MIME and every allowed type", () => {
    for (const allowed of ALLOWED_MIME_TYPES) {
      expect(validateUploadMetadata({ size: 1, contentType: allowed })).toEqual(
        { size: 1, mimeType: allowed },
      );
    }
    expect(
      validateUploadMetadata({
        size: MAX_FILE_SIZE_BYTES,
        contentType: " IMAGE/PNG ; charset=binary",
      }),
    ).toEqual({ size: MAX_FILE_SIZE_BYTES, mimeType: "image/png" });
    expect(() =>
      validateUploadMetadata({
        size: MAX_FILE_SIZE_BYTES + 1,
        contentType: "image/png",
      }),
    ).toThrow(/100 MB/);
    for (const badSize of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() =>
        validateUploadMetadata({ size: badSize, contentType: "image/png" }),
      ).toThrow(/size is invalid/);
    }
    for (const contentType of [null, "", "   ", "\t"]) {
      expect(() => validateUploadMetadata({ size: 1, contentType })).toThrow(
        /content type could not be verified/,
      );
    }
    const undefinedType = undefined as unknown as string;
    expect(() =>
      validateUploadMetadata({ size: 1, contentType: undefinedType }),
    ).toThrow(/content type could not be verified/);
    expect(() =>
      validateUploadMetadata({ size: 1, contentType: "a".repeat(256) }),
    ).toThrow(/content type is invalid/);
    expect(() =>
      validateUploadMetadata({
        size: 1,
        contentType: "application/x-msdownload",
      }),
    ).toThrow(/File type not allowed: application\/x-msdownload/);
  });

  test("moderation policy env flags require exact true and isFileEligible covers every combination", async () => {
    for (const value of [undefined, "", "TRUE", "1", "true "]) {
      await withEnv({ ALLOW_UNMODERATED_FILES: value }, () => {
        expect(moderationBypassEnabled()).toBe(false);
      });
      await withEnv({ ALLOW_UNMODERATED_TEXT: value }, () => {
        expect(textModerationBypassEnabled()).toBe(false);
      });
    }
    await withEnv(
      { ALLOW_UNMODERATED_FILES: "true", ALLOW_UNMODERATED_TEXT: "true" },
      () => {
        expect(moderationBypassEnabled()).toBe(true);
        expect(textModerationBypassEnabled()).toBe(true);
      },
    );

    const statuses: Array<Doc<"fileRecords">["status"]> = [
      "pending",
      "claimed",
      "flagged",
    ];
    const moderationStatuses: FileModerationStatus[] = [
      "pending",
      "clean",
      "flagged",
      "failed",
      "skipped",
    ];
    for (const bypass of [undefined, "true"]) {
      await withEnv({ ALLOW_UNMODERATED_FILES: bypass }, () => {
        for (const status of statuses) {
          for (const moderationStatus of moderationStatuses) {
            const expected =
              status !== "flagged" &&
              moderationStatus !== "flagged" &&
              (moderationStatus === "clean" ||
                (moderationStatus === "skipped" && bypass === "true"));
            expect(isFileEligible({ status, moderationStatus })).toBe(expected);
          }
        }
      });
    }
  });

  test("shared moderation text helpers validate and strip metadata", () => {
    expect(() => assertMaxLength(123 as unknown as string, "field", 5)).toThrow(
      /field must be a string/,
    );
    expect(() => assertMaxLength("abcdef", "name", 5)).toThrow(
      /name must be at most 5/,
    );
    expect(() => assertMaxLength("abcde", "name", 5)).not.toThrow();

    expect(() =>
      normalizeBoundedText(123 as unknown as string, "field", 5),
    ).toThrow(/field must be a string/);
    expect(normalizeBoundedText("  abcde  ", "name", 5)).toBe("abcde");
    expect(() => normalizeBoundedText("abcdef", "name", 5)).toThrow(
      /name must be at most 5/,
    );

    expect(sameTextList([], [])).toBe(true);
    expect(sameTextList(["a", "b"], ["a", "b"])).toBe(true);
    expect(sameTextList(["a"], ["a", "b"])).toBe(false);
    expect(sameTextList(["a", "b"], ["a", "c"])).toBe(false);

    expect(
      stripModerationMetadata({
        _id: "x",
        moderationStatus: "pending",
        moderationCategory: "hate",
        moderationTaskId: "task",
        name: "kept",
      }),
    ).toEqual({ _id: "x", name: "kept" });

    expect(
      isModerationStaff({
        orgRole: "owner",
        profile: { privileges: [] },
      }),
    ).toBe(true);
    expect(
      isModerationStaff({
        orgRole: "admin",
        profile: { privileges: [] },
      }),
    ).toBe(true);
    expect(
      isModerationStaff({
        orgRole: "staff",
        profile: { privileges: [] },
      }),
    ).toBe(true);
    expect(
      isModerationStaff({
        orgRole: "member",
        profile: { privileges: [] },
      }),
    ).toBe(false);
    expect(
      isModerationStaff({
        orgRole: null,
        profile: {},
      }),
    ).toBe(false);
    expect(
      isModerationStaff({
        orgRole: "member",
        profile: { privileges: ["platform.admin"] },
      }),
    ).toBe(true);
    expect(MODERATION_LIMITS.maxTexts).toBe(20);
  });
});

describe("files gateway upload tracking", () => {
  beforeEach(() => {
    openaiMock.create.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("generateUploadUrl requires authentication and enforces its own rate-limit bucket", async () => {
    const ctx = await setupUsers();
    await expect(
      ctx.t.mutation(api.filesGateway.files.generateUploadUrl, {}),
    ).rejects.toThrow(/Unauthenticated/);
    const suspended = await createExtraUser(
      ctx,
      "upload-url-suspended",
      "Upload URL Suspended",
      "upload-url-suspended@example.test",
      { accountStatus: "suspended" },
    );
    await expect(
      suspended.t.mutation(api.filesGateway.files.generateUploadUrl, {}),
    ).rejects.toThrow(/Account suspended/);
    let allowed = 0;
    let limited = 0;
    for (let i = 0; i < 35; i += 1) {
      try {
        const url = await ctx.tHarley.mutation(
          api.filesGateway.files.generateUploadUrl,
          {},
        );
        expect(typeof url).toBe("string");
        allowed += 1;
      } catch (error) {
        expect(String(error)).toMatch(/RateLimited|rate limit/i);
        limited += 1;
      }
    }
    expect(allowed).toBeGreaterThan(0);
    expect(limited).toBeGreaterThan(0);
  });

  test("trackUpload server metadata is authoritative and validates filename/type/size hint bounds", async () => {
    const ctx = await setupUsers();
    const authoritativeStorage = await storeBlob(ctx, "abcdef", "image/png");
    const tracked = await ctx.tMaker.action(
      api.filesGateway.files.trackUpload,
      {
        originalName: "photo.png",
        upload: authoritativeStorage,
        type: "application/pdf",
        size: 999,
      },
    );
    expect(tracked).toEqual({ fileId: expect.any(String) });
    const record = await getFileRecord(
      ctx,
      tracked.fileId as Id<"fileRecords">,
    );
    expect(record).toMatchObject({
      originalName: "photo.png",
      mimeType: "image/png",
      status: "pending",
      moderationStatus: "skipped",
      uploadedBy: ctx.makerId,
    });
    expect(record?.organizationId).toBeUndefined();

    const boundaryStorage = await storeBlob(ctx, "a", "image/png");
    const boundary = await ctx.tMaker.action(
      api.filesGateway.files.trackUpload,
      {
        originalName: "b".repeat(255),
        upload: boundaryStorage,
        type: "t".repeat(255),
        size: MAX_FILE_SIZE_BYTES,
      },
    );
    expect(
      (await getFileRecord(ctx, boundary.fileId as Id<"fileRecords">))
        ?.originalName,
    ).toHaveLength(255);

    const badHintCases: Array<{
      args: {
        originalName: string;
        type?: string;
        size?: number;
      };
      expected: RegExp;
    }> = [
      {
        args: { originalName: "a".repeat(256), type: "image/png", size: 1 },
        expected: /at most 255/,
      },
      {
        args: { originalName: "bad\u0000name.png", type: "image/png", size: 1 },
        expected: /control characters/,
      },
      {
        args: { originalName: "bad\u007fname.png", type: "image/png", size: 1 },
        expected: /control characters/,
      },
      {
        args: { originalName: "   ", type: "image/png", size: 1 },
        expected: /non-empty/,
      },
      {
        args: { originalName: "ok.png", type: "t".repeat(256), size: 1 },
        expected: /at most 255/,
      },
      {
        args: { originalName: "ok.png", type: "image/png\u007f", size: 1 },
        expected: /control characters/,
      },
      {
        args: { originalName: "ok.png", type: "image/png", size: 0 },
        expected: /positive safe integer/,
      },
      {
        args: { originalName: "ok.png", type: "image/png", size: 1.5 },
        expected: /positive safe integer/,
      },
      {
        args: { originalName: "ok.png", type: "image/png", size: -1 },
        expected: /positive safe integer/,
      },
      {
        args: { originalName: "ok.png", type: "image/png", size: Number.NaN },
        expected: /positive safe integer/,
      },
      {
        args: {
          originalName: "ok.png",
          type: "image/png",
          size: MAX_FILE_SIZE_BYTES + 1,
        },
        expected: /100 MB/,
      },
    ];
    // Rotate actors: trackUpload is an action now, so each attempt consumes
    // uploadFiles rate-limit quota up front (a throwing mutation used to
    // roll its consumption back) — one bucket cannot cover every case.
    const actors = [ctx.tMaker, ctx.tHarley, ctx.tAera];
    for (const [index, testCase] of badHintCases.entries()) {
      const storageId = await storeBlob(ctx, "abc", "image/png");
      const actor = actors[index % actors.length] ?? ctx.tMaker;
      await expect(
        actor.action(api.filesGateway.files.trackUpload, {
          ...testCase.args,
          upload: storageId,
        }),
      ).rejects.toThrow(testCase.expected);
    }
  });

  test("trackUpload rejects null server content types, missing metadata and size boundaries", async () => {
    const ctx = await setupUsers();
    const nullTypeStorage = await storeBlob(ctx, "abc");
    await expect(
      ctx.tMaker.action(api.filesGateway.files.trackUpload, {
        originalName: "missing-type.png",
        upload: nullTypeStorage,
        size: 3,
        type: "image/png",
      }),
    ).rejects.toThrow(/content type could not be verified/);

    const deletedStorage = await storeBlob(ctx, "gone", "image/png");
    await ctx.t.run((c) => c.storage.delete(deletedStorage));
    await expect(
      ctx.tMaker.action(api.filesGateway.files.trackUpload, {
        originalName: "gone.png",
        upload: deletedStorage,
        size: 4,
        type: "image/png",
      }),
    ).rejects.toThrow(/Uploaded file not found in storage/);

    const maxStorage = await storeBlob(ctx, "x", "image/png");
    await patchStorageSize(ctx, maxStorage, MAX_FILE_SIZE_BYTES);
    const maxTracked = await ctx.tMaker.action(
      api.filesGateway.files.trackUpload,
      { originalName: "max.png", upload: maxStorage },
    );
    expect(
      (await getFileRecord(ctx, maxTracked.fileId as Id<"fileRecords">))
        ?.mimeType,
    ).toBe("image/png");

    const overStorage = await storeBlob(ctx, "y", "image/png");
    await patchStorageSize(ctx, overStorage, MAX_FILE_SIZE_BYTES + 1);
    await expect(
      ctx.tMaker.action(api.filesGateway.files.trackUpload, {
        originalName: "over.png",
        upload: overStorage,
      }),
    ).rejects.toThrow(/100 MB/);

    const invalidSizeStorage = await storeBlob(ctx, "z", "image/png");
    await patchStorageSize(ctx, invalidSizeStorage, 0);
    await expect(
      ctx.tMaker.action(api.filesGateway.files.trackUpload, {
        originalName: "zero.png",
        upload: invalidSizeStorage,
      }),
    ).rejects.toThrow(/size is invalid/);

    const disallowedStorage = await storeBlob(
      ctx,
      "MZ executable",
      "application/x-msdownload",
    );
    await expect(
      ctx.tMaker.action(api.filesGateway.files.trackUpload, {
        originalName: "disguised.png",
        upload: disallowedStorage,
        size: 13,
        type: "image/png",
      }),
    ).rejects.toThrow(/File type not allowed: application\/x-msdownload/);

    const rows = await ctx.t.run((c) => c.db.query("fileRecords").collect());
    expect(rows).toHaveLength(1);
  });

  test("trackUpload dedupe is same-uploader pending only and records org tagging/explicit org overrides", async () => {
    const ctx = await setupUsers();
    const orgA = await createOrg(ctx, "Upload Org A");
    const orgB = await createOrg(ctx, "Upload Org B");
    const orgC = await createOrg(ctx, "Upload Org C");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await addMembership(ctx, orgA, harleyId, "member");
    await addMembership(ctx, orgB, harleyId, "staff");
    const harley = ctx.tHarley;

    const storageId = await storeBlob(ctx, "abc", "image/png");
    const first = await harley.action(api.filesGateway.files.trackUpload, {
      originalName: "dedupe.png",
      upload: storageId,
      size: 3,
      type: "image/png",
    });
    const retry = await harley.action(api.filesGateway.files.trackUpload, {
      originalName: "dedupe-renamed.png",
      upload: storageId,
      size: 3,
      type: "image/png",
    });
    expect(retry).toEqual({ fileId: first.fileId, deduplicated: true });
    expect(
      (await getFileRecord(ctx, first.fileId as Id<"fileRecords">))
        ?.organizationId,
    ).toBe(orgA);

    await expect(
      ctx.tMaker.action(api.filesGateway.files.trackUpload, {
        originalName: "other-user.png",
        upload: storageId,
        size: 3,
        type: "image/png",
      }),
    ).rejects.toThrow(/already tracked/);

    const explicitStorage = await storeBlob(ctx, "def", "image/png");
    const explicit = await harley.action(api.filesGateway.files.trackUpload, {
      organizationId: orgB,
      originalName: "explicit.png",
      upload: explicitStorage,
      size: 3,
      type: "image/png",
    });
    expect(
      (await getFileRecord(ctx, explicit.fileId as Id<"fileRecords">))
        ?.organizationId,
    ).toBe(orgB);
    await expect(
      harley.action(api.filesGateway.files.trackUpload, {
        organizationId: orgC,
        originalName: "nonmember.png",
        upload: await storeBlob(ctx, "ghi", "image/png"),
      }),
    ).rejects.toThrow(/Not a member/);

    const noOrgStorage = await storeBlob(ctx, "jkl", "image/png");
    const untagged = await ctx.tAera.action(
      api.filesGateway.files.trackUpload,
      {
        originalName: "untagged.png",
        upload: noOrgStorage,
        size: 3,
        type: "image/png",
      },
    );
    expect(
      (await getFileRecord(ctx, untagged.fileId as Id<"fileRecords">))
        ?.organizationId,
    ).toBeUndefined();

    await ctx.t.run((c) =>
      c.db.patch("fileRecords", first.fileId as Id<"fileRecords">, {
        status: "claimed",
        claimedByType: "booking",
        claimedById: "b1",
      }),
    );
    await expect(
      harley.action(api.filesGateway.files.trackUpload, {
        originalName: "after-claim.png",
        upload: storageId,
        size: 3,
        type: "image/png",
      }),
    ).rejects.toThrow(/already tracked/);
  });

  test("trackUpload schedules the moderation worker when a provider key is configured", async () => {
    const ctx = await setupUsers();
    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const storageId = await storeBlob(ctx, PNG_BYTES, "image/png");
        openaiMock.create.mockResolvedValue(
          moderationResponse([
            { flagged: false },
            { flagged: false, categories: { violence: false } },
          ]),
        );
        const tracked = await ctx.tMaker.action(
          api.filesGateway.files.trackUpload,
          {
            originalName: "scheduled.png",
            upload: storageId,
            size: PNG_BYTES.length,
            type: "image/png",
          },
        );
        const pendingRecord = await getFileRecord(
          ctx,
          tracked.fileId as Id<"fileRecords">,
        );
        expect(pendingRecord?.moderationStatus).toBe("pending");
        const jobs = await ctx.t.run((c) =>
          c.db.system.query("_scheduled_functions").collect(),
        );
        expect(
          jobs.some((job) => String(job.name).includes("moderateFileRecord")),
        ).toBe(true);

        await flushScheduledFunctions(ctx.t);
        const moderated = await getFileRecord(
          ctx,
          tracked.fileId as Id<"fileRecords">,
        );
        expect(moderated).toMatchObject({
          moderationStatus: "clean",
          mimeType: "image/png",
        });
        expect(openaiMock.create).toHaveBeenCalledTimes(1);
      },
    );
  });
});

describe("files gateway access and file statuses", () => {
  beforeEach(() => {
    openaiMock.create.mockReset();
  });

  test("getFileUrl/getFileStatuses enforce uploader/staff/platform-admin/org/suspension matrix", async () => {
    const ctx = await setupUsers();
    const orgA = await createOrg(ctx, "Access Org A");
    const orgB = await createOrg(ctx, "Access Org B");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await addMembership(ctx, orgA, harleyId, "member");
    const staff = await createExtraUser(
      ctx,
      "access-staff",
      "Access Staff",
      "access-staff@example.test",
    );
    await addMembership(ctx, orgA, staff.id, "staff");
    const member = await createExtraUser(
      ctx,
      "access-member",
      "Access Member",
      "access-member@example.test",
    );
    await addMembership(ctx, orgA, member.id, "member");
    const otherOrgStaff = await createExtraUser(
      ctx,
      "other-org-staff",
      "Other Org Staff",
      "other-org-staff@example.test",
    );
    await addMembership(ctx, orgB, otherOrgStaff.id, "staff");
    const suspendedMember = await createExtraUser(
      ctx,
      "suspended-member",
      "Suspended Member",
      "suspended-member@example.test",
    );
    await addMembership(ctx, orgA, suspendedMember.id, "member", "suspended");
    const suspendedProfileUser = await createExtraUser(
      ctx,
      "suspended-profile",
      "Suspended Profile",
      "suspended-profile@example.test",
      { accountStatus: "suspended" },
    );

    const clean = await insertFileRecord(ctx, {
      uploadedBy: harleyId,
      organizationId: orgA,
      originalName: "clean.png",
      moderationStatus: "clean",
      moderationCategories: "safe",
      moderatedAt: 1234,
    });
    const pending = await insertFileRecord(ctx, {
      uploadedBy: harleyId,
      organizationId: orgA,
      originalName: "pending.png",
      moderationStatus: "pending",
    });
    const failed = await insertFileRecord(ctx, {
      uploadedBy: harleyId,
      organizationId: orgA,
      originalName: "failed.png",
      moderationStatus: "failed",
    });
    const flagged = await insertFileRecord(ctx, {
      uploadedBy: harleyId,
      organizationId: orgA,
      originalName: "flagged.png",
      status: "flagged",
      moderationStatus: "flagged",
      moderationCategories: "sexual/minors",
      moderatedAt: 2000,
    });
    const flaggedCleanStatus = await insertFileRecord(ctx, {
      uploadedBy: harleyId,
      organizationId: orgA,
      originalName: "flagged-status.png",
      status: "flagged",
      moderationStatus: "clean",
    });
    const skipped = await insertFileRecord(ctx, {
      uploadedBy: harleyId,
      organizationId: orgA,
      originalName: "skipped.png",
      moderationStatus: "skipped",
    });

    await expect(
      ctx.t.query(api.filesGateway.files.getFileUrl, { fileId: clean.fileId }),
    ).rejects.toThrow(/Unauthenticated/);
    await expect(
      ctx.tHarley.query(api.filesGateway.files.getFileUrl, {
        fileId: clean.fileId,
      }),
    ).resolves.toEqual(expect.any(String));
    await expect(
      staff.t.query(api.filesGateway.files.getFileUrl, {
        fileId: clean.fileId,
      }),
    ).resolves.toEqual(expect.any(String));
    await expect(
      ctx.tMaker.query(api.filesGateway.files.getFileUrl, {
        fileId: clean.fileId,
      }),
    ).resolves.toEqual(expect.any(String));
    await expect(
      ctx.tAera.query(api.filesGateway.files.getFileUrl, {
        fileId: clean.fileId,
      }),
    ).resolves.toEqual(expect.any(String));
    await expect(
      otherOrgStaff.t.query(api.filesGateway.files.getFileUrl, {
        fileId: clean.fileId,
      }),
    ).rejects.toThrow(/do not have access/);
    await expect(
      member.t.query(api.filesGateway.files.getFileUrl, {
        fileId: clean.fileId,
      }),
    ).rejects.toThrow(/do not have access/);
    await expect(
      suspendedProfileUser.t.query(api.filesGateway.files.getFileUrl, {
        fileId: clean.fileId,
      }),
    ).rejects.toThrow(/Account suspended/);
    await expect(
      suspendedMember.t.query(api.filesGateway.files.getFileUrl, {
        fileId: clean.fileId,
        organizationId: orgA,
      }),
    ).rejects.toThrow(/Account suspended/);

    const uploaderStatuses = await ctx.tHarley.query(
      api.filesGateway.files.getFileStatuses,
      {
        fileIds: [clean.fileId, pending.fileId, failed.fileId, flagged.fileId],
      },
    );
    expect(uploaderStatuses.map((row) => row.fileId)).toEqual([
      clean.fileId,
      pending.fileId,
      failed.fileId,
      flagged.fileId,
    ]);
    expect(uploaderStatuses[0]).toEqual({
      fileId: clean.fileId,
      status: "pending",
      moderationStatus: "clean",
      moderationCategories: "safe",
      moderatedAt: 1234,
      fileName: "clean.png",
      eligible: true,
    });
    expect(uploaderStatuses[1]).toMatchObject({
      moderationCategories: null,
      moderatedAt: null,
      eligible: false,
    });
    expect(uploaderStatuses[2]).toMatchObject({ eligible: false });
    expect(uploaderStatuses[3]).toMatchObject({
      status: "flagged",
      eligible: false,
    });

    expect(
      await otherOrgStaff.t.query(api.filesGateway.files.getFileStatuses, {
        fileIds: [clean.fileId],
      }),
    ).toEqual([]);
    expect(
      await member.t.query(api.filesGateway.files.getFileStatuses, {
        fileIds: [clean.fileId],
      }),
    ).toEqual([]);
    expect(
      (
        await ctx.tAera.query(api.filesGateway.files.getFileStatuses, {
          fileIds: [clean.fileId],
        })
      ).map((row) => row.fileId),
    ).toEqual([clean.fileId]);

    await expect(
      ctx.tHarley.query(api.filesGateway.files.getFileUrl, {
        fileId: flagged.fileId,
      }),
    ).rejects.toThrow(/violating content policies/);
    await expect(
      staff.t.query(api.filesGateway.files.getFileUrl, {
        fileId: flagged.fileId,
      }),
    ).rejects.toThrow(/violating content policies/);
    await expect(
      ctx.tHarley.query(api.filesGateway.files.getFileUrl, {
        fileId: flaggedCleanStatus.fileId,
      }),
    ).rejects.toThrow(/violating content policies/);
    await expect(
      ctx.tHarley.query(api.filesGateway.files.getFileUrl, {
        fileId: pending.fileId,
      }),
    ).rejects.toThrow(/moderation incomplete/);
    await expect(
      ctx.tHarley.query(api.filesGateway.files.getFileUrl, {
        fileId: failed.fileId,
      }),
    ).rejects.toThrow(/moderation incomplete/);
    await expect(
      ctx.tHarley.query(api.filesGateway.files.getFileUrl, {
        fileId: skipped.fileId,
      }),
    ).rejects.toThrow(/moderation incomplete/);

    await withEnv({ ALLOW_UNMODERATED_FILES: "true" }, async () => {
      await expect(
        ctx.tHarley.query(api.filesGateway.files.getFileUrl, {
          fileId: skipped.fileId,
        }),
      ).resolves.toEqual(expect.any(String));
      const statuses = await ctx.tHarley.query(
        api.filesGateway.files.getFileStatuses,
        { fileIds: [skipped.fileId, pending.fileId, failed.fileId] },
      );
      expect(statuses.map((row) => row.eligible)).toEqual([true, false, false]);
      await expect(
        ctx.tHarley.query(api.filesGateway.files.getFileUrl, {
          fileId: pending.fileId,
        }),
      ).rejects.toThrow(/moderation incomplete/);
    });
    expect(
      (
        await ctx.tHarley.query(api.filesGateway.files.getFileStatuses, {
          fileIds: [skipped.fileId],
        })
      )[0]?.eligible,
    ).toBe(false);

    const missing = await insertFileRecord(ctx, {
      uploadedBy: harleyId,
      organizationId: orgA,
    });
    await ctx.t.run((c) => c.db.delete("fileRecords", missing.fileId));
    await expect(
      ctx.tHarley.query(api.filesGateway.files.getFileUrl, {
        fileId: missing.fileId,
      }),
    ).rejects.toThrow(/File not found/);
    expect(
      await ctx.tHarley.query(api.filesGateway.files.getFileStatuses, {
        fileIds: [missing.fileId, clean.fileId],
      }),
    ).toHaveLength(1);
  });
});

describe("files gateway claims, releases and resolution helpers", () => {
  beforeEach(() => {
    openaiMock.create.mockReset();
  });

  test("claimGatewayFileIds enforces missing/flagged/failed/pending/skipped guards and returns metadata", async () => {
    const ctx = await setupUsers();
    const owner = ctx.makerId;
    const other = await createExtraUser(
      ctx,
      "claim-other",
      "Claim Other",
      "claim-other@example.test",
    );
    const temp = await insertFileRecord(ctx, {
      uploadedBy: owner,
      moderationStatus: "clean",
    });
    await ctx.t.run((c) => c.db.delete("fileRecords", temp.fileId));
    const baseArgs = {
      claimedByType: "catalogResource",
      claimedById: "res-1",
      actorProfileId: owner,
    };
    await expect(
      ctx.t.run((c) =>
        claimGatewayFileIds(c, { ...baseArgs, fileIds: [temp.fileId] }),
      ),
    ).rejects.toThrow(/File not found/);

    const flaggedStatus = await insertFileRecord(ctx, {
      uploadedBy: owner,
      status: "flagged",
      moderationStatus: "clean",
    });
    await expect(
      ctx.t.run((c) =>
        claimGatewayFileIds(c, {
          ...baseArgs,
          fileIds: [flaggedStatus.fileId],
        }),
      ),
    ).rejects.toThrow(/flagged and was removed/);

    const flaggedModeration = await insertFileRecord(ctx, {
      uploadedBy: owner,
      status: "pending",
      moderationStatus: "flagged",
    });
    await expect(
      ctx.t.run((c) =>
        claimGatewayFileIds(c, {
          ...baseArgs,
          fileIds: [flaggedModeration.fileId],
        }),
      ),
    ).rejects.toThrow(/flagged and was removed/);

    const failed = await insertFileRecord(ctx, {
      uploadedBy: owner,
      moderationStatus: "failed",
    });
    await expect(
      ctx.t.run((c) =>
        claimGatewayFileIds(c, { ...baseArgs, fileIds: [failed.fileId] }),
      ),
    ).rejects.toThrow(/moderation failed/);

    const pending = await insertFileRecord(ctx, {
      uploadedBy: owner,
      moderationStatus: "pending",
    });
    await expect(
      ctx.t.run((c) =>
        claimGatewayFileIds(c, { ...baseArgs, fileIds: [pending.fileId] }),
      ),
    ).rejects.toThrow(/still being moderated/);

    const skipped = await insertFileRecord(ctx, {
      uploadedBy: owner,
      moderationStatus: "skipped",
    });
    await expect(
      ctx.t.run((c) =>
        claimGatewayFileIds(c, { ...baseArgs, fileIds: [skipped.fileId] }),
      ),
    ).rejects.toThrow(/moderation was skipped/);

    await withEnv({ ALLOW_UNMODERATED_FILES: "true" }, async () => {
      const claimed = await ctx.t.run((c) =>
        claimGatewayFileIds(c, {
          ...baseArgs,
          fileIds: [skipped.fileId],
        }),
      );
      expect(claimed).toEqual([
        {
          fileId: skipped.fileId,
          storageId: skipped.storageId,
          mimeType: "image/png",
          originalName: "file.png",
        },
      ]);
      const record = await getFileRecord(ctx, skipped.fileId);
      expect(record).toMatchObject({
        status: "claimed",
        claimedByType: "catalogResource",
        claimedById: "res-1",
      });
    });

    const empty = await ctx.t.run((c) =>
      claimGatewayFileIds(c, { ...baseArgs, fileIds: [] }),
    );
    expect(empty).toEqual([]);

    const orgA = await createOrg(ctx, "Claim Org A");
    const orgB = await createOrg(ctx, "Claim Org B");
    const orgFile = await insertFileRecord(ctx, {
      uploadedBy: owner,
      organizationId: orgA,
      moderationStatus: "clean",
    });
    await expect(
      ctx.t.run((c) =>
        claimGatewayFileIds(c, {
          ...baseArgs,
          fileIds: [orgFile.fileId],
        }),
      ),
    ).rejects.toThrow(/Organization context required/);
    await expect(
      ctx.t.run((c) =>
        claimGatewayFileIds(c, {
          ...baseArgs,
          fileIds: [orgFile.fileId],
          organizationId: orgB,
        }),
      ),
    ).rejects.toThrow(/different organization/);
    const orgClaimed = await ctx.t.run((c) =>
      claimGatewayFileIds(c, {
        ...baseArgs,
        fileIds: [orgFile.fileId, orgFile.fileId],
        organizationId: orgA,
      }),
    );
    expect(orgClaimed).toHaveLength(1);
    expect(orgClaimed[0]?.fileId).toBe(orgFile.fileId);

    const ownedFile = await insertFileRecord(ctx, {
      uploadedBy: owner,
      moderationStatus: "clean",
    });
    await expect(
      ctx.t.run((c) =>
        claimGatewayFileIds(c, {
          fileIds: [ownedFile.fileId],
          claimedByType: "booking",
          claimedById: "b1",
          actorProfileId: other.id,
        }),
      ),
    ).rejects.toThrow(/did not upload this file/);
    const allowedUploader = await ctx.t.run((c) =>
      claimGatewayFileIds(c, {
        fileIds: [ownedFile.fileId],
        claimedByType: "booking",
        claimedById: "b1",
        actorProfileId: other.id,
        allowedUploaderProfileIds: [owner],
      }),
    );
    expect(allowedUploader[0]?.fileId).toBe(ownedFile.fileId);

    const adminClaimFile = await insertFileRecord(ctx, {
      uploadedBy: owner,
      moderationStatus: "clean",
    });
    const adminClaim = await ctx.t.run((c) =>
      claimGatewayFileIds(c, {
        fileIds: [adminClaimFile.fileId],
        claimedByType: "booking",
        claimedById: "b2",
        actorProfileId: other.id,
        actorIsPlatformAdmin: true,
      }),
    );
    expect(adminClaim[0]?.fileId).toBe(adminClaimFile.fileId);

    const idempotentFile = await insertFileRecord(ctx, {
      uploadedBy: owner,
      moderationStatus: "clean",
    });
    const firstClaim = await ctx.t.run((c) =>
      claimGatewayFileIds(c, {
        fileIds: [idempotentFile.fileId],
        claimedByType: "booking",
        claimedById: "b3",
        actorProfileId: owner,
      }),
    );
    expect(firstClaim[0]?.fileId).toBe(idempotentFile.fileId);
    const repeatedClaim = await ctx.t.run((c) =>
      claimGatewayFileIds(c, {
        fileIds: [idempotentFile.fileId],
        claimedByType: "booking",
        claimedById: "b3",
        actorProfileId: other.id,
        organizationId: orgB,
      }),
    );
    expect(repeatedClaim[0]?.fileId).toBe(idempotentFile.fileId);
    expect(
      (await getFileRecord(ctx, idempotentFile.fileId))?.organizationId,
    ).toBe(orgB);
    await expect(
      ctx.t.run((c) =>
        claimGatewayFileIds(c, {
          fileIds: [idempotentFile.fileId],
          claimedByType: "booking",
          claimedById: "other",
          actorProfileId: owner,
          organizationId: orgB,
        }),
      ),
    ).rejects.toThrow(/already been claimed/);
    await expect(
      ctx.t.run((c) =>
        claimGatewayFileIds(c, {
          fileIds: [idempotentFile.fileId],
          claimedByType: "booking",
          claimedById: "other",
          actorProfileId: other.id,
          organizationId: orgB,
        }),
      ),
    ).rejects.toThrow(/did not upload this file/);

    const multiA = await insertFileRecord(ctx, {
      uploadedBy: owner,
      moderationStatus: "clean",
      originalName: "a.png",
    });
    const multiB = await insertFileRecord(ctx, {
      uploadedBy: owner,
      moderationStatus: "clean",
      originalName: "b.png",
    });
    const ordered = await ctx.t.run((c) =>
      claimGatewayFileIds(c, {
        fileIds: [multiB.fileId, multiA.fileId, multiB.fileId],
        claimedByType: "booking",
        claimedById: "multi",
        actorProfileId: owner,
      }),
    );
    expect(ordered.map((entry) => entry.fileId)).toEqual([
      multiB.fileId,
      multiA.fileId,
    ]);
    expect(ordered.map((entry) => entry.originalName)).toEqual([
      "b.png",
      "a.png",
    ]);
  });

  test("claimGatewayFiles (internal mutation) enforces every guard and idempotent claim", async () => {
    const ctx = await setupUsers();
    const orgA = await createOrg(ctx, "Gateway Claim A");
    const orgB = await createOrg(ctx, "Gateway Claim B");
    const owner = ctx.makerId;
    const other = await createExtraUser(
      ctx,
      "gateway-claim-other",
      "Gateway Other",
      "gateway-other@example.test",
    );
    const claim = async (args: {
      storageIds: Id<"_storage">[];
      claimedByType?: string;
      claimedById?: string;
      actorProfileId?: Id<"userProfile">;
      actorIsPlatformAdmin?: boolean;
      organizationId?: Id<"organizations">;
    }) =>
      await ctx.t.mutation(internal.filesGateway.files.claimFilesInternal, {
        claimedByType: args.claimedByType ?? "catalogResource",
        claimedById: args.claimedById ?? "res-1",
        actorProfileId: args.actorProfileId ?? owner,
        ...(args.actorIsPlatformAdmin !== undefined
          ? { actorIsPlatformAdmin: args.actorIsPlatformAdmin }
          : {}),
        ...(args.organizationId !== undefined
          ? { organizationId: args.organizationId }
          : {}),
        storageIds: args.storageIds,
      });

    const untracked = await storeBlob(ctx, PNG_BYTES, "image/png");
    await expect(claim({ storageIds: [untracked] })).rejects.toThrow(
      /Untracked file/,
    );

    const orgFile = await insertFileRecord(ctx, {
      uploadedBy: owner,
      organizationId: orgA,
      moderationStatus: "clean",
    });
    await expect(claim({ storageIds: [orgFile.storageId] })).rejects.toThrow(
      /Organization context required/,
    );
    await expect(
      claim({ storageIds: [orgFile.storageId], organizationId: orgB }),
    ).rejects.toThrow(/different organization/);
    await claim({ storageIds: [orgFile.storageId], organizationId: orgA });
    expect((await getFileRecord(ctx, orgFile.fileId))?.status).toBe("claimed");

    const flagged = await insertFileRecord(ctx, {
      uploadedBy: owner,
      organizationId: orgA,
      status: "flagged",
      moderationStatus: "clean",
    });
    await expect(
      claim({ storageIds: [flagged.storageId], organizationId: orgA }),
    ).rejects.toThrow(/violating content policies/);
    const flaggedModeration = await insertFileRecord(ctx, {
      uploadedBy: owner,
      organizationId: orgA,
      moderationStatus: "flagged",
    });
    await expect(
      claim({
        storageIds: [flaggedModeration.storageId],
        organizationId: orgA,
      }),
    ).rejects.toThrow(/violating content policies/);

    const failed = await insertFileRecord(ctx, {
      uploadedBy: owner,
      organizationId: orgA,
      moderationStatus: "failed",
    });
    await expect(
      claim({ storageIds: [failed.storageId], organizationId: orgA }),
    ).rejects.toThrow(/moderation failed/);
    const pending = await insertFileRecord(ctx, {
      uploadedBy: owner,
      organizationId: orgA,
      moderationStatus: "pending",
    });
    await expect(
      claim({ storageIds: [pending.storageId], organizationId: orgA }),
    ).rejects.toThrow(/still being moderated/);
    const skipped = await insertFileRecord(ctx, {
      uploadedBy: owner,
      organizationId: orgA,
      moderationStatus: "skipped",
    });
    await expect(
      claim({ storageIds: [skipped.storageId], organizationId: orgA }),
    ).rejects.toThrow(/moderation was skipped/);
    await withEnv({ ALLOW_UNMODERATED_FILES: "true" }, async () => {
      await claim({ storageIds: [skipped.storageId], organizationId: orgA });
      expect((await getFileRecord(ctx, skipped.fileId))?.status).toBe(
        "claimed",
      );
    });

    const untagged = await insertFileRecord(ctx, {
      uploadedBy: owner,
      moderationStatus: "clean",
    });
    await expect(
      claim({
        storageIds: [untagged.storageId],
        actorProfileId: other.id,
        organizationId: orgA,
      }),
    ).rejects.toThrow(/did not upload this file/);
    await expect(
      claim({
        storageIds: [untagged.storageId],
        actorProfileId: other.id,
        actorIsPlatformAdmin: true,
        organizationId: orgA,
      }),
    ).resolves.toBeNull();
    expect((await getFileRecord(ctx, untagged.fileId))?.organizationId).toBe(
      orgA,
    );
    await claim({
      storageIds: [untagged.storageId],
      actorProfileId: owner,
      organizationId: orgA,
    });
    await expect(
      claim({
        storageIds: [untagged.storageId],
        actorProfileId: owner,
        claimedByType: "catalogMaterial",
        claimedById: "other",
        organizationId: orgA,
      }),
    ).rejects.toThrow(/already been claimed/);
  });

  test("releaseGatewayFileClaims and releaseGatewayFileClaimsByStorageIds are idempotent and entity-scoped", async () => {
    const ctx = await setupUsers();
    const owner = ctx.makerId;
    const makeClaimed = async (
      storageId: Id<"_storage">,
      claimedById: string,
      name: string,
      status: "claimed" | "pending" = "claimed",
    ) =>
      await insertFileRecord(ctx, {
        storageId,
        uploadedBy: owner,
        moderationStatus: "clean",
        originalName: name,
        status,
        ...(status === "claimed"
          ? { claimedByType: "booking", claimedById }
          : {}),
      });

    const storageA = await storeBlob(ctx, PNG_BYTES, "image/png");
    const fileMatch = await makeClaimed(storageA, "b1", "match.png");
    const fileMismatch = await makeClaimed(storageA, "b2", "other.png");
    const filePending = await makeClaimed(
      storageA,
      "b1",
      "pending.png",
      "pending",
    );
    const missing = await insertFileRecord(ctx, {
      uploadedBy: owner,
      moderationStatus: "clean",
    });
    await ctx.t.run((c) => c.db.delete("fileRecords", missing.fileId));
    const released = await ctx.t.run((c) =>
      releaseGatewayFileClaims(c, {
        fileIds: [fileMatch.fileId, missing.fileId, fileMatch.fileId],
        claimedByType: "booking",
        claimedById: "b1",
      }),
    );
    expect(released).toBe(1);
    expect(await getFileRecord(ctx, fileMatch.fileId)).toMatchObject({
      status: "pending",
    });
    expect(
      (await getFileRecord(ctx, fileMatch.fileId))?.claimedByType,
    ).toBeUndefined();
    expect(
      (await getFileRecord(ctx, fileMatch.fileId))?.claimedById,
    ).toBeUndefined();
    expect(await blobExists(ctx, storageA)).toBe(true);
    expect((await getFileRecord(ctx, fileMismatch.fileId))?.status).toBe(
      "claimed",
    );
    expect((await getFileRecord(ctx, filePending.fileId))?.status).toBe(
      "pending",
    );
    expect(
      await ctx.t.run((c) =>
        releaseGatewayFileClaims(c, {
          fileIds: [fileMatch.fileId],
          claimedByType: "booking",
          claimedById: "b1",
        }),
      ),
    ).toBe(0);

    const storageB = await storeBlob(ctx, PNG_BYTES, "image/png");
    const sharedA = await makeClaimed(storageB, "b3", "shared-a.png");
    const sharedB = await makeClaimed(storageB, "b3", "shared-b.png");
    const sharedOther = await makeClaimed(storageB, "b9", "shared-other.png");
    const otherStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    const otherClaim = await makeClaimed(otherStorage, "b3", "other.png");
    const unusedStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    expect(
      await ctx.t.run((c) =>
        releaseGatewayFileClaimsByStorageIds(c, {
          storageIds: [storageB, otherStorage, storageB, unusedStorage],
          claimedByType: "booking",
          claimedById: "b3",
        }),
      ),
    ).toBe(3);
    expect((await getFileRecord(ctx, sharedA.fileId))?.status).toBe("pending");
    expect((await getFileRecord(ctx, sharedB.fileId))?.status).toBe("pending");
    expect((await getFileRecord(ctx, otherClaim.fileId))?.status).toBe(
      "pending",
    );
    expect((await getFileRecord(ctx, sharedOther.fileId))?.status).toBe(
      "claimed",
    );
    expect(await blobExists(ctx, storageB)).toBe(true);
    expect(
      await ctx.t.run((c) =>
        releaseGatewayFileClaimsByStorageIds(c, {
          storageIds: [storageB, otherStorage],
          claimedByType: "booking",
          claimedById: "b3",
        }),
      ),
    ).toBe(0);
    // Released files can be claimed by another entity.
    await ctx.t.run((c) =>
      claimGatewayFileIds(c, {
        fileIds: [sharedA.fileId],
        claimedByType: "booking",
        claimedById: "b4",
        actorProfileId: owner,
      }),
    );
    expect(await getFileRecord(ctx, sharedA.fileId)).toMatchObject({
      status: "claimed",
      claimedByType: "booking",
      claimedById: "b4",
    });
  });

  test("resolveFileRef, resolveFileRefForStorageId and resolveFileRefsForStorageIds handle all states deterministically", async () => {
    const ctx = await setupUsers();
    const owner = ctx.makerId;
    const missing = await insertFileRecord(ctx, {
      uploadedBy: owner,
      moderationStatus: "clean",
    });
    await ctx.t.run((c) => c.db.delete("fileRecords", missing.fileId));
    expect(
      await ctx.t.run((c) => resolveFileRef(c, missing.fileId)),
    ).toBeNull();

    const flagged = await insertFileRecord(ctx, {
      uploadedBy: owner,
      status: "flagged",
      moderationStatus: "flagged",
    });
    expect(
      await ctx.t.run((c) => resolveFileRef(c, flagged.fileId)),
    ).toBeNull();
    const flaggedPending = await insertFileRecord(ctx, {
      uploadedBy: owner,
      moderationStatus: "flagged",
    });
    expect(
      await ctx.t.run((c) => resolveFileRef(c, flaggedPending.fileId)),
    ).toBeNull();

    const pending = await insertFileRecord(ctx, {
      uploadedBy: owner,
      moderationStatus: "pending",
      originalName: "pending.png",
    });
    const pendingRef = await ctx.t.run((c) =>
      resolveFileRef(c, pending.fileId),
    );
    expect(pendingRef).toMatchObject({
      fileId: pending.fileId,
      storageId: pending.storageId,
      url: null,
      originalName: "pending.png",
      mimeType: "image/png",
      status: "pending",
      moderationStatus: "pending",
    });

    const failed = await insertFileRecord(ctx, {
      uploadedBy: owner,
      moderationStatus: "failed",
    });
    expect(
      await ctx.t.run((c) => resolveFileRef(c, failed.fileId)),
    ).toMatchObject({
      url: null,
      moderationStatus: "failed",
    });

    const skipped = await insertFileRecord(ctx, {
      uploadedBy: owner,
      moderationStatus: "skipped",
    });
    expect(
      await ctx.t.run((c) => resolveFileRef(c, skipped.fileId)),
    ).toMatchObject({ url: null, moderationStatus: "skipped" });
    await withEnv({ ALLOW_UNMODERATED_FILES: "true" }, async () => {
      expect(
        await ctx.t.run((c) => resolveFileRef(c, skipped.fileId)),
      ).toMatchObject({ url: expect.any(String), moderationStatus: "skipped" });
    });

    const clean = await insertFileRecord(ctx, {
      uploadedBy: owner,
      moderationStatus: "clean",
    });
    expect(
      await ctx.t.run((c) => resolveFileRef(c, clean.fileId)),
    ).toMatchObject({
      url: expect.any(String),
      status: "pending",
      moderationStatus: "clean",
    });

    const storageMissing = await storeBlob(ctx, PNG_BYTES, "image/png");
    expect(
      await ctx.t.run((c) => resolveFileRefForStorageId(c, storageMissing)),
    ).toBeNull();

    const allFlaggedStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    await insertFileRecord(ctx, {
      storageId: allFlaggedStorage,
      uploadedBy: owner,
      status: "flagged",
      moderationStatus: "flagged",
    });
    await insertFileRecord(ctx, {
      storageId: allFlaggedStorage,
      uploadedBy: owner,
      moderationStatus: "flagged",
    });
    expect(
      await ctx.t.run((c) => resolveFileRefForStorageId(c, allFlaggedStorage)),
    ).toBeNull();

    const multiStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    const olderIneligible = await insertFileRecord(ctx, {
      storageId: multiStorage,
      uploadedBy: owner,
      moderationStatus: "pending",
      originalName: "older-pending.png",
    });
    const eligible = await insertFileRecord(ctx, {
      storageId: multiStorage,
      uploadedBy: owner,
      moderationStatus: "clean",
      originalName: "newer-clean.png",
    });
    expect(
      await ctx.t.run((c) => resolveFileRefForStorageId(c, multiStorage)),
    ).toMatchObject({
      fileId: eligible.fileId,
      url: expect.any(String),
      originalName: "newer-clean.png",
    });
    await ctx.t.run(async (c) => {
      const choice = await resolveFileRefForStorageId(c, multiStorage);
      expect(choice?.fileId).not.toBe(olderIneligible.fileId);
    });

    const ineligibleOnlyStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    const oldestPending = await insertFileRecord(ctx, {
      storageId: ineligibleOnlyStorage,
      uploadedBy: owner,
      moderationStatus: "pending",
      originalName: "oldest.png",
    });
    await insertFileRecord(ctx, {
      storageId: ineligibleOnlyStorage,
      uploadedBy: owner,
      moderationStatus: "failed",
      originalName: "newer-failed.png",
    });
    expect(
      await ctx.t.run((c) =>
        resolveFileRefForStorageId(c, ineligibleOnlyStorage),
      ),
    ).toMatchObject({
      fileId: oldestPending.fileId,
      url: null,
      originalName: "oldest.png",
    });

    const mixedFlaggedStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    await insertFileRecord(ctx, {
      storageId: mixedFlaggedStorage,
      uploadedBy: owner,
      status: "flagged",
      moderationStatus: "flagged",
      originalName: "old-flagged.png",
    });
    const nonFlaggedPending = await insertFileRecord(ctx, {
      storageId: mixedFlaggedStorage,
      uploadedBy: owner,
      moderationStatus: "pending",
      originalName: "pending.png",
    });
    expect(
      await ctx.t.run((c) =>
        resolveFileRefForStorageId(c, mixedFlaggedStorage),
      ),
    ).toMatchObject({
      fileId: nonFlaggedPending.fileId,
      url: null,
    });

    const cleanStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    const cleanForList = await insertFileRecord(ctx, {
      storageId: cleanStorage,
      uploadedBy: owner,
      moderationStatus: "clean",
      originalName: "clean-list.png",
    });
    const flaggedStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    await insertFileRecord(ctx, {
      storageId: flaggedStorage,
      uploadedBy: owner,
      status: "flagged",
      moderationStatus: "flagged",
    });
    const pendingStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    const pendingForList = await insertFileRecord(ctx, {
      storageId: pendingStorage,
      uploadedBy: owner,
      moderationStatus: "pending",
      originalName: "pending-list.png",
    });
    const missingStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    const resolved = await ctx.t.run((c) =>
      resolveFileRefsForStorageIds(c, [
        cleanStorage,
        missingStorage,
        flaggedStorage,
        pendingStorage,
      ]),
    );
    expect(resolved.map((entry) => entry.fileId)).toEqual([
      cleanForList.fileId,
      pendingForList.fileId,
    ]);
    expect(resolved.map((entry) => entry.url)).toEqual([
      expect.any(String),
      null,
    ]);
  });
});

async function moderateFile(
  ctx: Ctx,
  fileId: Id<"fileRecords">,
  attempt?: number,
): Promise<void> {
  await ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
    fileId,
    ...(attempt !== undefined ? { attempt } : {}),
  });
}

describe("files gateway moderation action and purge", () => {
  beforeEach(() => {
    openaiMock.create.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("moderateFileRecord validates attempts and no-ops for missing, moderated or non-pending records", async () => {
    const ctx = await setupUsers();
    const file = await insertFileRecord(ctx, {
      uploadedBy: ctx.makerId,
      moderationStatus: "pending",
    });
    for (const attempt of [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      await expect(
        ctx.t.action(internal.filesGateway.files.moderateFileRecord, {
          fileId: file.fileId,
          attempt,
        }),
      ).rejects.toThrow(/attempt must be a non-negative integer/);
    }
    expect(openaiMock.create).not.toHaveBeenCalled();

    const missing = await insertFileRecord(ctx, {
      uploadedBy: ctx.makerId,
      moderationStatus: "pending",
    });
    await ctx.t.run((c) => c.db.delete("fileRecords", missing.fileId));
    await moderateFile(ctx, missing.fileId);

    const moderated = await insertFileRecord(ctx, {
      uploadedBy: ctx.makerId,
      moderationStatus: "pending",
      moderatedAt: 1234,
    });
    await moderateFile(ctx, moderated.fileId);
    expect(await getFileRecord(ctx, moderated.fileId)).toMatchObject({
      moderationStatus: "pending",
      moderatedAt: 1234,
    });

    const clean = await insertFileRecord(ctx, {
      uploadedBy: ctx.makerId,
      moderationStatus: "pending",
    });
    await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
      fileId: clean.fileId,
      status: "clean",
    });
    await moderateFile(ctx, clean.fileId);
    expect(await getFileRecord(ctx, clean.fileId)).toMatchObject({
      moderationStatus: "clean",
    });
    expect(openaiMock.create).not.toHaveBeenCalled();
  });

  test("moderateFileRecord without a provider key marks skipped with audit", async () => {
    await withEnv(
      {
        OPENAI_API_KEY: undefined,
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const file = await insertFileRecord(ctx, {
          uploadedBy: ctx.makerId,
          organizationId: await createOrg(ctx, "Skip Audit Org"),
          moderationStatus: "pending",
        });
        await moderateFile(ctx, file.fileId);
        const record = await getFileRecord(ctx, file.fileId);
        expect(record).toMatchObject({
          status: "pending",
          moderationStatus: "skipped",
        });
        expect(record?.moderatedAt).toBeTypeOf("number");
        expect(record?.moderationCategories).toBeUndefined();
        const audits = await allAuditEvents(ctx);
        expect(
          audits.find(
            (row) =>
              row.action === "files.moderationSkipped" &&
              row.targetId === file.fileId &&
              row.details === "previous=pending",
          ),
        ).toBeDefined();
        expect(openaiMock.create).not.toHaveBeenCalled();
      },
    );
  });

  test("moderateFileRecord executes image, filename and text moderation plans", async () => {
    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const org = await createOrg(ctx, "Plans Org");
        const createFile = async (
          content: string | Uint8Array,
          mimeType: string,
          originalName = "probe.bin",
        ) =>
          await insertFileRecord(ctx, {
            uploadedBy: ctx.makerId,
            organizationId: org,
            content,
            contentType: mimeType,
            mimeType,
            originalName,
            moderationStatus: "pending",
          });
        const lastRequest = () => {
          const calls = openaiMock.create.mock.calls;
          return calls[calls.length - 1]?.[0] as {
            model?: string;
            input?: Array<{
              type?: string;
              text?: string;
              image_url?: { url?: string };
            }>;
          };
        };

        const binaryImage = await createFile(
          new Uint8Array([0xff, 0x00, 0x01]),
          "image/png",
          "binary-image.png",
        );
        openaiMock.create.mockResolvedValueOnce(
          moderationResponse([
            { flagged: false },
            { flagged: false, categories: {} },
          ]),
        );
        await moderateFile(ctx, binaryImage.fileId);
        expect(openaiMock.create).toHaveBeenCalledTimes(1);
        const imageRequest = lastRequest();
        expect(imageRequest.model).toBe("omni-moderation-latest");
        expect(imageRequest.input).toHaveLength(2);
        expect(imageRequest.input?.[0]).toMatchObject({
          type: "text",
          text: "binary-image.png",
        });
        expect(imageRequest.input?.[1]?.type).toBe("image_url");
        expect(typeof imageRequest.input?.[1]?.image_url?.url).toBe("string");
        expect(await getFileRecord(ctx, binaryImage.fileId)).toMatchObject({
          mimeType: "image/png",
          moderationStatus: "clean",
        });

        const binaryPdf = await createFile(
          new Uint8Array([0xff, 0x00, 0x02]),
          "application/pdf",
          "binary.pdf",
        );
        openaiMock.create.mockResolvedValueOnce(
          moderationResponse([{ flagged: false }]),
        );
        await moderateFile(ctx, binaryPdf.fileId);
        const pdfRequest = lastRequest();
        expect(pdfRequest.input).toHaveLength(1);
        expect(pdfRequest.input?.[0]).toMatchObject({
          type: "text",
          text: "binary.pdf",
        });
        expect(await getFileRecord(ctx, binaryPdf.fileId)).toMatchObject({
          mimeType: "application/pdf",
          moderationStatus: "clean",
        });

        const objText = "v 0 0 0\nf 1 2 3\n";
        const objFile = await createFile(objText, "model/obj", "cube.obj");
        openaiMock.create.mockResolvedValueOnce(
          moderationResponse([
            { flagged: false },
            { flagged: false, categories: {} },
          ]),
        );
        await moderateFile(ctx, objFile.fileId);
        const objRequest = lastRequest();
        expect(objRequest.input).toHaveLength(2);
        expect(objRequest.input?.[1]?.text).toBe(objText);
        expect(await getFileRecord(ctx, objFile.fileId)).toMatchObject({
          mimeType: "model/obj",
          moderationStatus: "clean",
        });

        const jsonText = '{"ok":true}';
        const jsonFile = await createFile(
          jsonText,
          "application/json",
          "data.json",
        );
        openaiMock.create.mockResolvedValueOnce(
          moderationResponse([
            { flagged: false },
            { flagged: false, categories: {} },
          ]),
        );
        await moderateFile(ctx, jsonFile.fileId);
        expect(lastRequest().input?.[1]?.text).toBe(jsonText);
        expect(await getFileRecord(ctx, jsonFile.fileId)).toMatchObject({
          mimeType: "application/json",
          moderationStatus: "clean",
        });

        const csvFile = await createFile(jsonText, "text/csv", "data.csv");
        openaiMock.create.mockResolvedValueOnce(
          moderationResponse([
            { flagged: false },
            { flagged: false, categories: {} },
          ]),
        );
        await moderateFile(ctx, csvFile.fileId);
        expect(lastRequest().input?.[1]?.text).toBe(jsonText);
        expect(await getFileRecord(ctx, csvFile.fileId)).toMatchObject({
          mimeType: "text/csv",
          moderationStatus: "clean",
        });

        const maxText = "a".repeat(10_000);
        const maxTextFile = await createFile(
          maxText,
          " TEXT/PLAIN ; charset=x",
          "max.txt",
        );
        openaiMock.create.mockResolvedValueOnce(
          moderationResponse([
            { flagged: false },
            { flagged: false, categories: {} },
          ]),
        );
        await moderateFile(ctx, maxTextFile.fileId);
        expect(lastRequest().input?.[1]?.text).toHaveLength(10_000);
        expect(await getFileRecord(ctx, maxTextFile.fileId)).toMatchObject({
          mimeType: "text/plain",
          moderationStatus: "clean",
        });

        const mp4Bytes = new Uint8Array([
          0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
        ]);
        const mp4File = await createFile(mp4Bytes, "video/mp4", "clip.mp4");
        openaiMock.create.mockResolvedValueOnce(
          moderationResponse([{ flagged: false }]),
        );
        await moderateFile(ctx, mp4File.fileId);
        expect(lastRequest().input).toHaveLength(1);
        expect(await getFileRecord(ctx, mp4File.fileId)).toMatchObject({
          mimeType: "video/mp4",
          moderationStatus: "clean",
        });
        const audits = await allAuditEvents(ctx);
        expect(
          audits.filter((row) => row.action === "files.moderationClean"),
        ).toHaveLength(7);

        const unknownCategoryFile = await createFile(
          PNG_BYTES,
          "image/png",
          "unknown-label.png",
        );
        openaiMock.create.mockResolvedValueOnce({
          results: [
            {
              flagged: true,
              categories: { unknown_cat: true },
            },
            { flagged: false },
          ],
        });
        await moderateFile(ctx, unknownCategoryFile.fileId);
        expect(
          await getFileRecord(ctx, unknownCategoryFile.fileId),
        ).toMatchObject({
          status: "flagged",
          moderationStatus: "flagged",
          moderationCategories: "unknown_cat",
        });
      },
    );
  });

  test("moderateFileRecord permanently fails mismatches, unsupported types and unreadable/oversized text", async () => {
    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const expectPermanentFailure = async (
          content: string | Uint8Array,
          mimeType: string,
          expectedCategory: string,
        ) => {
          const file = await insertFileRecord(ctx, {
            uploadedBy: ctx.makerId,
            content,
            contentType: mimeType,
            mimeType,
            originalName: "probe.bin",
            moderationStatus: "pending",
          });
          openaiMock.create.mockClear();
          await moderateFile(ctx, file.fileId);
          const record = requireRow(
            await getFileRecord(ctx, file.fileId),
            "failed record",
          );
          expect(record.moderationStatus).toBe("failed");
          expect(record.moderationCategories).toBe(expectedCategory);
          expect(record.moderatedAt).toBeTypeOf("number");
          expect(record.status).toBe("pending");
          expect(await blobExists(ctx, file.storageId)).toBe(true);
          expect(openaiMock.create).not.toHaveBeenCalled();
        };

        const binary = new Uint8Array([0xff, 0x00, 0x01]);
        await expectPermanentFailure(
          binary,
          "application/x-msdownload",
          "unsupported-mime",
        );
        await expectPermanentFailure(binary, "", "unsupported-mime");
        await expectPermanentFailure(
          new Uint8Array([0xff, 0xfe]),
          "text/plain",
          "unreadable-text",
        );
        await expectPermanentFailure(
          "abc\u0000def",
          "text/plain",
          "unreadable-text",
        );
        await expectPermanentFailure("", "text/plain", "unreadable-text");
        await expectPermanentFailure('{"x":1}', "image/png", "mime-mismatch");
        await expectPermanentFailure(
          new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]),
          "image/png",
          "unsupported-mime",
        );
        await expectPermanentFailure(
          PNG_BYTES,
          "application/x-msdownload",
          "unsupported-mime",
        );
        await expectPermanentFailure(PNG_BYTES, "text/csv", "mime-mismatch");
        await expectPermanentFailure(PNG_BYTES, "image/jpeg", "mime-mismatch");
        await expectPermanentFailure(
          "a".repeat(40_001),
          "text/plain",
          "content-too-large",
        );
        await expectPermanentFailure(
          "a".repeat(10_001),
          "text/plain",
          "content-too-large",
        );
        await expectPermanentFailure('{"x":1}', "", "mime-mismatch");
        await expectPermanentFailure(PNG_BYTES, "", "unsupported-mime");
        const mp4Bytes = new Uint8Array([
          0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32,
        ]);
        await expectPermanentFailure(mp4Bytes, "image/png", "mime-mismatch");
        const audits = await allAuditEvents(ctx);
        expect(
          audits.filter((row) => row.action === "files.moderationFailed"),
        ).toHaveLength(15);
      },
    );
  });

  test("moderateFileRecord terminal-fails malformed provider responses at the last attempt", async () => {
    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const responses: unknown[] = [
          null,
          undefined,
          { results: [] },
          { results: [{ flagged: false, categories: {} }] },
          { results: [{ flagged: "no", categories: {} }] },
        ];
        for (const response of responses) {
          const file = await insertFileRecord(ctx, {
            uploadedBy: ctx.makerId,
            content: "hello",
            contentType: "text/plain",
            mimeType: "text/plain",
            moderationStatus: "pending",
          });
          openaiMock.create.mockResolvedValueOnce(response);
          await moderateFile(ctx, file.fileId, 2);
          const record = await getFileRecord(ctx, file.fileId);
          expect(record).toMatchObject({
            moderationStatus: "failed",
            moderationCategories: "moderation-unavailable",
            status: "pending",
          });
          expect(record?.moderatedAt).toBeTypeOf("number");
        }
        expect(openaiMock.create).toHaveBeenCalledTimes(responses.length);
      },
    );
  });

  test("moderateFileRecord retries transient provider errors with backoff then marks failed", async () => {
    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const file = await insertFileRecord(ctx, {
          uploadedBy: ctx.makerId,
          organizationId: await createOrg(ctx, "Retry Backoff Org"),
          content: PNG_BYTES,
          contentType: "image/png",
          mimeType: "image/png",
          moderationStatus: "pending",
        });
        openaiMock.create.mockRejectedValue(new Error("provider 503"));

        const beforeFirst = Date.now();
        await moderateFile(ctx, file.fileId, 0);
        const afterFirst = Date.now();
        expect(await getFileRecord(ctx, file.fileId)).toMatchObject({
          moderationStatus: "pending",
        });
        const jobsAfterFirst = await ctx.t.run((c) =>
          c.db.system.query("_scheduled_functions").collect(),
        );
        const firstJobs = jobsAfterFirst.filter((job) =>
          String(job.name).includes("moderateFileRecord"),
        );
        expect(firstJobs).toHaveLength(1);
        expect(firstJobs[0]?.scheduledTime).toBeGreaterThanOrEqual(
          beforeFirst + 29_000,
        );
        expect(firstJobs[0]?.scheduledTime).toBeLessThanOrEqual(
          afterFirst + 31_000,
        );

        const beforeSecond = Date.now();
        await moderateFile(ctx, file.fileId, 1);
        const afterSecond = Date.now();
        const jobsAfterSecond = await ctx.t.run((c) =>
          c.db.system.query("_scheduled_functions").collect(),
        );
        const retryJobs = jobsAfterSecond.filter((job) =>
          String(job.name).includes("moderateFileRecord"),
        );
        expect(retryJobs).toHaveLength(2);
        const latestJob = retryJobs.reduce((latest, job) =>
          job.scheduledTime > latest.scheduledTime ? job : latest,
        );
        expect(latestJob.scheduledTime).toBeGreaterThanOrEqual(
          beforeSecond + 59_000,
        );
        expect(latestJob.scheduledTime).toBeLessThanOrEqual(
          afterSecond + 61_000,
        );

        const jobsBeforeTerminal = retryJobs.length;
        await moderateFile(ctx, file.fileId, 2);
        const terminal = requireRow(
          await getFileRecord(ctx, file.fileId),
          "terminal record",
        );
        expect(terminal).toMatchObject({
          moderationStatus: "failed",
          moderationCategories: "moderation-unavailable",
          status: "pending",
        });
        expect(terminal.moderatedAt).toBeTypeOf("number");
        expect(await blobExists(ctx, file.storageId)).toBe(true);
        const jobsAfterTerminal = await ctx.t.run((c) =>
          c.db.system.query("_scheduled_functions").collect(),
        );
        expect(
          jobsAfterTerminal.filter((job) =>
            String(job.name).includes("moderateFileRecord"),
          ),
        ).toHaveLength(jobsBeforeTerminal);
        expect(openaiMock.create).toHaveBeenCalledTimes(3);
        const audits = await allAuditEvents(ctx);
        expect(
          audits.find(
            (row) =>
              row.action === "files.moderationFailed" &&
              row.targetId === file.fileId,
          ),
        ).toBeDefined();
      },
    );
  });

  test("flagged files delete blobs only when unclaimed and audit once without content", async () => {
    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const sharedStorage = await storeBlob(ctx, "bad words", "text/plain");
        const sharedFile = await insertFileRecord(ctx, {
          storageId: sharedStorage,
          uploadedBy: ctx.makerId,
          mimeType: "text/plain",
          originalName: "bad.txt",
          moderationStatus: "pending",
        });
        const keeperFile = await insertFileRecord(ctx, {
          storageId: sharedStorage,
          uploadedBy: ctx.makerId,
          mimeType: "text/plain",
          originalName: "keeper.txt",
          status: "claimed",
          moderationStatus: "clean",
          claimedByType: "booking",
          claimedById: "b1",
        });
        openaiMock.create.mockResolvedValueOnce(
          moderationResponse([
            {
              flagged: true,
              categories: { violence: true, hate: false },
            },
            { flagged: false, categories: {} },
          ]),
        );
        await moderateFile(ctx, sharedFile.fileId);
        expect(await getFileRecord(ctx, sharedFile.fileId)).toMatchObject({
          status: "flagged",
          moderationStatus: "flagged",
          moderationCategories: "violent content",
        });
        expect(await blobExists(ctx, sharedStorage)).toBe(true);
        expect(await getFileRecord(ctx, keeperFile.fileId)).toMatchObject({
          status: "claimed",
          moderationStatus: "clean",
        });
        let audits = await allAuditEvents(ctx);
        const sharedAudits = audits.filter(
          (row) =>
            row.action === "files.moderationFlagged" &&
            row.targetId === sharedFile.fileId,
        );
        expect(sharedAudits).toHaveLength(1);
        expect(sharedAudits[0]?.details).toContain(
          "previous=pending categories=violent content blobDeleted=false",
        );
        expect(sharedAudits[0]?.details).not.toContain("bad words");
        expect(sharedAudits[0]?.details).not.toContain("bad.txt");

        await ctx.t.mutation(internal.filesGateway.files.setFileModeration, {
          fileId: sharedFile.fileId,
          status: "flagged",
          categories: "hate",
        });
        expect(await getFileRecord(ctx, sharedFile.fileId)).toMatchObject({
          moderationStatus: "flagged",
          moderationCategories: "hate",
        });
        audits = await allAuditEvents(ctx);
        expect(
          audits.filter(
            (row) =>
              row.action === "files.moderationFlagged" &&
              row.targetId === sharedFile.fileId,
          ),
        ).toHaveLength(1);
        expect(await blobExists(ctx, sharedStorage)).toBe(true);

        const ownStorage = await storeBlob(ctx, "bad", "text/plain");
        const ownFile = await insertFileRecord(ctx, {
          storageId: ownStorage,
          uploadedBy: ctx.makerId,
          mimeType: "text/plain",
          originalName: "secret.txt",
          moderationStatus: "pending",
        });
        openaiMock.create.mockResolvedValueOnce(
          moderationResponse([
            { flagged: true, categories: {} },
            { flagged: false, categories: {} },
          ]),
        );
        await moderateFile(ctx, ownFile.fileId);
        expect(await getFileRecord(ctx, ownFile.fileId)).toMatchObject({
          status: "flagged",
          moderationStatus: "flagged",
        });
        expect(
          (await getFileRecord(ctx, ownFile.fileId))?.moderationCategories,
        ).toBeUndefined();
        expect(await blobExists(ctx, ownStorage)).toBe(false);
        audits = await allAuditEvents(ctx);
        const ownAudit = audits.find(
          (row) =>
            row.action === "files.moderationFlagged" &&
            row.targetId === ownFile.fileId,
        );
        expect(ownAudit?.details).toBe(
          "previous=pending categories= blobDeleted=true",
        );
        expect(ownAudit?.details).not.toContain("secret.txt");
      },
    );
  });

  test("applyModerationInternal guards mime types, clears timestamps and audits transitions", async () => {
    const ctx = await setupUsers();
    const missing = await insertFileRecord(ctx, {
      uploadedBy: ctx.makerId,
      moderationStatus: "pending",
    });
    await ctx.t.run((c) => c.db.delete("fileRecords", missing.fileId));
    await ctx.t.mutation(internal.filesGateway.files.applyModerationInternal, {
      fileId: missing.fileId,
      status: "clean",
    });

    const disallowed = await insertFileRecord(ctx, {
      uploadedBy: ctx.makerId,
      moderationStatus: "pending",
    });
    await ctx.t.mutation(internal.filesGateway.files.applyModerationInternal, {
      fileId: disallowed.fileId,
      status: "clean",
      mimeType: "application/x-msdownload",
    });
    expect(await getFileRecord(ctx, disallowed.fileId)).toMatchObject({
      moderationStatus: "failed",
      moderationCategories: "unsupported-mime",
    });

    const explicitCategory = await insertFileRecord(ctx, {
      uploadedBy: ctx.makerId,
      moderationStatus: "pending",
    });
    await ctx.t.mutation(internal.filesGateway.files.applyModerationInternal, {
      fileId: explicitCategory.fileId,
      status: "clean",
      categories: "explicit",
      mimeType: "application/x-msdownload",
    });
    expect(await getFileRecord(ctx, explicitCategory.fileId)).toMatchObject({
      moderationStatus: "failed",
      moderationCategories: "explicit",
    });

    const textMime = await insertFileRecord(ctx, {
      uploadedBy: ctx.makerId,
      moderationStatus: "pending",
      mimeType: "image/png",
    });
    await ctx.t.mutation(internal.filesGateway.files.applyModerationInternal, {
      fileId: textMime.fileId,
      status: "clean",
      mimeType: "TEXT/PLAIN; charset=x",
    });
    expect(await getFileRecord(ctx, textMime.fileId)).toMatchObject({
      moderationStatus: "clean",
      mimeType: "text/plain",
    });
    expect((await getFileRecord(ctx, textMime.fileId))?.moderatedAt).toBeTypeOf(
      "number",
    );
    expect(
      (await allAuditEvents(ctx)).filter(
        (row) =>
          row.action === "files.moderationClean" &&
          row.targetId === textMime.fileId,
      ),
    ).toHaveLength(1);

    const emptyMime = await insertFileRecord(ctx, {
      uploadedBy: ctx.makerId,
      moderationStatus: "pending",
      mimeType: "image/png",
    });
    await ctx.t.mutation(internal.filesGateway.files.applyModerationInternal, {
      fileId: emptyMime.fileId,
      status: "clean",
      mimeType: "",
    });
    expect(await getFileRecord(ctx, emptyMime.fileId)).toMatchObject({
      moderationStatus: "failed",
      moderationCategories: "unsupported-mime",
    });

    const noMime = await insertFileRecord(ctx, {
      uploadedBy: ctx.makerId,
      moderationStatus: "pending",
      mimeType: "image/png",
    });
    await ctx.t.mutation(internal.filesGateway.files.applyModerationInternal, {
      fileId: noMime.fileId,
      status: "clean",
    });
    await ctx.t.mutation(internal.filesGateway.files.applyModerationInternal, {
      fileId: noMime.fileId,
      status: "clean",
    });
    const noMimeRecord = await getFileRecord(ctx, noMime.fileId);
    expect(noMimeRecord).toMatchObject({
      moderationStatus: "clean",
      mimeType: "image/png",
    });
    expect(
      (await allAuditEvents(ctx)).filter(
        (row) =>
          row.action === "files.moderationClean" &&
          row.targetId === noMime.fileId,
      ),
    ).toHaveLength(1);

    const transitions = await insertFileRecord(ctx, {
      uploadedBy: ctx.makerId,
      moderationStatus: "pending",
    });
    await ctx.t.mutation(internal.filesGateway.files.applyModerationInternal, {
      fileId: transitions.fileId,
      status: "skipped",
      categories: "no-key",
    });
    let transitionRecord = await getFileRecord(ctx, transitions.fileId);
    expect(transitionRecord).toMatchObject({
      moderationStatus: "skipped",
      moderationCategories: "no-key",
    });
    expect(transitionRecord?.moderatedAt).toBeTypeOf("number");
    await ctx.t.mutation(internal.filesGateway.files.applyModerationInternal, {
      fileId: transitions.fileId,
      status: "pending",
    });
    transitionRecord = await getFileRecord(ctx, transitions.fileId);
    expect(transitionRecord?.moderationStatus).toBe("pending");
    expect(transitionRecord?.moderatedAt).toBeUndefined();
    expect(transitionRecord?.moderationCategories).toBeUndefined();
    await ctx.t.mutation(internal.filesGateway.files.applyModerationInternal, {
      fileId: transitions.fileId,
      status: "failed",
      categories: "boom",
    });
    expect(await getFileRecord(ctx, transitions.fileId)).toMatchObject({
      moderationStatus: "failed",
      moderationCategories: "boom",
    });
    const transitionAudits = (await allAuditEvents(ctx)).filter(
      (row) => row.targetId === transitions.fileId,
    );
    expect(
      transitionAudits.filter(
        (row) => row.action === "files.moderationSkipped",
      ),
    ).toHaveLength(1);
    expect(
      transitionAudits.filter((row) => row.action === "files.moderationFailed"),
    ).toHaveLength(1);
  });

  test("purgeOrphanedFiles validates graceMs and purges pending rows only past the exact grace boundary", async () => {
    const ctx = await setupUsers();
    for (const bad of [-1, 1.5, Number.NaN, 30 * DAY + 1]) {
      await expect(
        ctx.t.mutation(internal.filesGateway.files.purgeOrphanedFiles, {
          graceMs: bad,
        }),
      ).rejects.toThrow(/graceMs must be an integer in \[0, 30 days\]/);
    }
    expect(
      await ctx.t.mutation(internal.filesGateway.files.purgeOrphanedFiles, {
        graceMs: 0,
      }),
    ).toEqual({ purged: 0, flaggedSwept: 0 });
    expect(
      await ctx.t.mutation(internal.filesGateway.files.purgeOrphanedFiles, {
        graceMs: 30 * DAY,
      }),
    ).toEqual({ purged: 0, flaggedSwept: 0 });
    expect(
      await ctx.t.mutation(internal.filesGateway.files.purgeOrphanedFiles, {}),
    ).toEqual({ purged: 0, flaggedSwept: 0 });

    const oldStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    const sharedStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    const boundaryStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    vi.useFakeTimers();
    const base = 4_000_000_000_000;
    vi.setSystemTime(base);
    const oldFailed = await insertFileRecord(ctx, {
      uploadedBy: ctx.makerId,
      storageId: oldStorage,
      moderationStatus: "failed",
    });
    const sharedFailed = await insertFileRecord(ctx, {
      uploadedBy: ctx.makerId,
      storageId: sharedStorage,
      moderationStatus: "failed",
    });
    const claimedOwner = await insertFileRecord(ctx, {
      uploadedBy: ctx.makerId,
      storageId: sharedStorage,
      status: "claimed",
      moderationStatus: "clean",
      claimedByType: "booking",
      claimedById: "b1",
    });
    vi.setSystemTime(base + 10);
    const boundary = await insertFileRecord(ctx, {
      uploadedBy: ctx.makerId,
      storageId: boundaryStorage,
      moderationStatus: "failed",
    });

    vi.setSystemTime(base + 1010);
    expect(
      await ctx.t.mutation(internal.filesGateway.files.purgeOrphanedFiles, {
        graceMs: 1000,
      }),
    ).toEqual({ purged: 2, flaggedSwept: 0 });
    expect(await getFileRecord(ctx, oldFailed.fileId)).toBeNull();
    expect(await getFileRecord(ctx, sharedFailed.fileId)).toBeNull();
    expect(await getFileRecord(ctx, claimedOwner.fileId)).not.toBeNull();
    expect(await getFileRecord(ctx, boundary.fileId)).not.toBeNull();
    expect(await blobExists(ctx, oldStorage)).toBe(false);
    expect(await blobExists(ctx, sharedStorage)).toBe(true);
    expect(await blobExists(ctx, boundaryStorage)).toBe(true);
    let audits = await allAuditEvents(ctx);
    let purgeAudits = audits.filter((row) => row.action === "files.purged");
    expect(purgeAudits).toHaveLength(1);
    expect(purgeAudits[0]).toMatchObject({
      targetType: "fileRecords",
      targetId: "batch",
      details: "purged=2 flaggedSwept=0",
    });

    vi.setSystemTime(base + 1011);
    expect(
      await ctx.t.mutation(internal.filesGateway.files.purgeOrphanedFiles, {
        graceMs: 1000,
      }),
    ).toEqual({ purged: 1, flaggedSwept: 0 });
    expect(await getFileRecord(ctx, boundary.fileId)).toBeNull();
    expect(await blobExists(ctx, boundaryStorage)).toBe(false);
    audits = await allAuditEvents(ctx);
    purgeAudits = audits.filter((row) => row.action === "files.purged");
    expect(purgeAudits).toHaveLength(2);
    expect(purgeAudits[1]?.details).toBe("purged=1 flaggedSwept=0");

    expect(
      await ctx.t.mutation(internal.filesGateway.files.purgeOrphanedFiles, {
        graceMs: 1000,
      }),
    ).toEqual({ purged: 0, flaggedSwept: 0 });
    audits = await allAuditEvents(ctx);
    expect(audits.filter((row) => row.action === "files.purged")).toHaveLength(
      2,
    );
  });

  test("purgeOrphanedFiles sweeps flagged rows past 30 days and honors the default 24h grace boundary", async () => {
    const ctx = await setupUsers();
    const oldFlagStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    const newFlagStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    const defaultStorage = await storeBlob(ctx, PNG_BYTES, "image/png");
    vi.useFakeTimers();
    const base = 4_000_000_000_000;
    vi.setSystemTime(base - 30 * DAY);
    const oldFlagged = await insertFileRecord(ctx, {
      uploadedBy: ctx.makerId,
      storageId: oldFlagStorage,
      status: "flagged",
      moderationStatus: "flagged",
    });
    vi.setSystemTime(base);
    const newFlagged = await insertFileRecord(ctx, {
      uploadedBy: ctx.makerId,
      storageId: newFlagStorage,
      status: "flagged",
      moderationStatus: "flagged",
    });
    vi.setSystemTime(base + 1);
    expect(
      await ctx.t.mutation(internal.filesGateway.files.purgeOrphanedFiles, {
        graceMs: 0,
      }),
    ).toEqual({ purged: 0, flaggedSwept: 1 });
    expect(await getFileRecord(ctx, oldFlagged.fileId)).toBeNull();
    expect(await getFileRecord(ctx, newFlagged.fileId)).not.toBeNull();
    expect(await blobExists(ctx, oldFlagStorage)).toBe(true);
    let audits = await allAuditEvents(ctx);
    expect(audits.find((row) => row.action === "files.purged")?.details).toBe(
      "purged=0 flaggedSwept=1",
    );

    vi.setSystemTime(base + 1000);
    const defaultBoundary = await insertFileRecord(ctx, {
      uploadedBy: ctx.makerId,
      storageId: defaultStorage,
      moderationStatus: "failed",
    });
    vi.setSystemTime(base + 1000 + DAY);
    const atDefaultBoundary = await ctx.t.mutation(
      internal.filesGateway.files.purgeOrphanedFiles,
      {},
    );
    expect(atDefaultBoundary).toEqual({ purged: 0, flaggedSwept: 0 });
    expect(await getFileRecord(ctx, defaultBoundary.fileId)).not.toBeNull();

    vi.setSystemTime(base + 1001 + DAY);
    const pastDefaultBoundary = await ctx.t.mutation(
      internal.filesGateway.files.purgeOrphanedFiles,
      {},
    );
    expect(pastDefaultBoundary).toEqual({ purged: 1, flaggedSwept: 0 });
    expect(await getFileRecord(ctx, defaultBoundary.fileId)).toBeNull();
    expect(await blobExists(ctx, defaultStorage)).toBe(false);
    expect(await getFileRecord(ctx, newFlagged.fileId)).not.toBeNull();
    audits = await allAuditEvents(ctx);
    expect(audits.filter((row) => row.action === "files.purged")).toHaveLength(
      2,
    );
    expect(
      audits
        .filter((row) => row.action === "files.purged")
        .map((row) => row.details),
    ).toContain("purged=1 flaggedSwept=0");
  });
});

describe("content moderation pure helpers", () => {
  test("normalizeModerationTexts enforces every queue bound and trims blanks", () => {
    expect(() =>
      normalizeModerationTexts(Array.from({ length: 21 }, () => "x")),
    ).toThrow(/at most 20/);
    expect(() => normalizeModerationTexts([123 as unknown as string])).toThrow(
      /must be strings/,
    );
    expect(() => normalizeModerationTexts(["x".repeat(10_001)])).toThrow(
      /at most 10000/,
    );
    expect(() =>
      normalizeModerationTexts(
        Array.from({ length: 6 }, () => "x".repeat(9000)),
      ),
    ).toThrow(/at most 50000 characters in total/);
    expect(normalizeModerationTexts(["  ", " ok ", "a\nb"])).toEqual([
      "ok",
      "a\nb",
    ]);
    expect(normalizeModerationTexts(["x".repeat(10_000)])).toEqual([
      "x".repeat(10_000),
    ]);
    expect(
      normalizeModerationTexts(
        Array.from({ length: 5 }, () => "y".repeat(10_000)),
      ),
    ).toHaveLength(5);
    expect(
      normalizeModerationTexts(Array.from({ length: 20 }, () => "  ")),
    ).toEqual([]);
  });

  test("event type/catalog/booking moderation text builders cover chunking and optional fields", () => {
    const exactRequirement = `${"a".repeat(5000)}\n${"b".repeat(4999)}`;
    expect(
      eventTypeModerationTexts({
        name: "N",
        description: "D",
        requirements: ["a".repeat(5000), "b".repeat(4999)],
        tags: ["t1", "t2"],
        category: "Cat",
        formFields: [
          { label: "Field", options: ["Opt1", "Opt2"] },
          { label: "NoOpt" },
        ],
        fileTypes: ["pdf", "svg"],
      }),
    ).toEqual([
      "N",
      "D",
      exactRequirement,
      "t1 t2",
      "Cat",
      "Field\nOpt1\nOpt2\nNoOpt",
      "pdf\nsvg",
    ]);
    const overflow = eventTypeModerationTexts({
      name: "N",
      description: "D",
      requirements: ["x".repeat(6000), "y".repeat(6000), "z".repeat(6000)],
    });
    expect(overflow.slice(2, 5)).toEqual([
      "x".repeat(6000),
      "y".repeat(6000),
      "z".repeat(6000),
    ]);
    expect(eventTypeModerationTexts({ name: "N", description: "D" })).toEqual([
      "N",
      "D",
      "",
      "",
      "",
    ]);
    expect(
      eventTypeModerationTexts({
        name: "N",
        description: "D",
        formFields: [{ label: "Only" }],
        fileTypes: [],
      }),
    ).toEqual(["N", "D", "", "", "", "Only"]);
    expect(
      catalogResourceModerationTexts({
        name: "R",
        description: "D",
        category: "C",
        type: "T",
      }),
    ).toEqual(["R", "D", "C", "T"]);
    expect(
      catalogMaterialModerationTexts({
        name: "M",
        category: "C",
        unit: "g",
      }),
    ).toEqual(["M", "C", "g", ""]);
    expect(
      catalogMaterialModerationTexts({
        name: "M",
        category: "C",
        unit: "g",
        color: "red",
      }),
    ).toEqual(["M", "C", "g", "red"]);
    expect(
      bookingModerationTexts({
        title: "T",
        description: "D",
        notes: "N",
      }),
    ).toEqual(["T", "D", "N", ""]);
    expect(
      bookingModerationTexts({
        title: "T",
        description: "D",
        notes: "N",
        formResponses: "{}",
      }),
    ).toEqual(["T", "D", "N", "{}"]);
  });

  test("gatherTargetTexts and isModerationVisible cover all target types and missing ids", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Gather Lab");
    const fixture = await ctx.t.run(async (c) => {
      const eventTypeId = await c.db.insert("eventTypes", {
        organizationId: org,
        name: "ET Name",
        slug: "et-name",
        description: "ET Desc",
        timeZone: "Asia/Manila",
        durationMinutes: 60,
        capacity: 5,
        visibility: "public",
        status: "active",
        category: "Cat",
        tags: ["tag"],
        requirements: ["req1", "req2"],
        moderationStatus: "pending",
      });
      const resourceId = await c.db.insert("catalogResources", {
        organizationId: org,
        name: "Res",
        category: "Cat",
        type: "Type",
        description: "Res Desc",
        status: "available",
        quantityTotal: 1,
        imageFileIds: [],
        moderationStatus: "pending",
      });
      const materialId = await c.db.insert("catalogMaterials", {
        organizationId: org,
        name: "Mat",
        category: "Fil",
        unit: "g",
        currentStockMilli: 100,
        moderationStatus: "pending",
      });
      const bookingId = await c.db.insert("bookings", {
        organizationId: org,
        kind: "service_job",
        participantProfileId: ctx.makerId,
        title: "Book",
        description: "Book Desc",
        notes: "Notes",
        formResponses: "{}",
        status: "pending",
        totalCents: 0,
        totalPaidCents: 0,
        stockAllocated: false,
        moderationStatus: "pending",
      });
      return { eventTypeId, resourceId, materialId, bookingId };
    });
    expect(
      await ctx.t.run((c) =>
        gatherTargetTexts(c, "eventType", fixture.eventTypeId),
      ),
    ).toEqual(["ET Name", "ET Desc", "req1\nreq2", "tag", "Cat"]);
    expect(
      await ctx.t.run((c) =>
        gatherTargetTexts(c, "catalogResource", fixture.resourceId),
      ),
    ).toEqual(["Res", "Res Desc", "Cat", "Type"]);
    expect(
      await ctx.t.run((c) =>
        gatherTargetTexts(c, "catalogMaterial", fixture.materialId),
      ),
    ).toEqual(["Mat", "Fil", "g", ""]);
    expect(
      await ctx.t.run((c) =>
        gatherTargetTexts(c, "booking", fixture.bookingId),
      ),
    ).toEqual(["Book", "Book Desc", "Notes", "{}"]);
    for (const targetType of [
      "eventType",
      "catalogResource",
      "catalogMaterial",
      "booking",
    ] as const) {
      expect(
        await ctx.t.run((c) => gatherTargetTexts(c, targetType, "not-an-id")),
      ).toBeNull();
    }
    await ctx.t.run((c) => c.db.delete("bookings", fixture.bookingId));
    expect(
      await ctx.t.run((c) =>
        gatherTargetTexts(c, "booking", fixture.bookingId),
      ),
    ).toBeNull();
    expect(isModerationVisible(undefined)).toBe(false);
    expect(isModerationVisible("clean")).toBe(true);
    expect(isModerationVisible("pending")).toBe(false);
    expect(isModerationVisible("flagged")).toBe(false);
    expect(isModerationVisible("failed")).toBe(false);
    expect(isModerationVisible("skipped")).toBe(false);
  });
});

describe("content moderation provider helpers and validateTextContent action", () => {
  beforeEach(() => {
    openaiMock.create.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("moderateTextItems fails closed without key and skips provider for whitespace-only input", async () => {
    await withEnv({ OPENAI_API_KEY: undefined }, async () => {
      await expect(moderateTextItems(["hello"])).rejects.toThrow(
        /OPENAI_API_KEY is not configured/,
      );
      expect(openaiMock.create).not.toHaveBeenCalled();
    });
    await withEnv({ OPENAI_API_KEY: "test-key" }, async () => {
      await expect(moderateTextItems(["  ", "\n\t"])).resolves.toEqual({
        flagged: false,
        categories: "",
      });
      expect(openaiMock.create).not.toHaveBeenCalled();
    });
  });

  test("moderateTextItems aggregates all provider results, maps categories and propagates errors", async () => {
    await withEnv({ OPENAI_API_KEY: "test-key" }, async () => {
      openaiMock.create.mockResolvedValueOnce({
        results: [
          { flagged: false, categories: { violence: false } },
          { flagged: false },
        ],
      });
      await expect(
        moderateTextItems(["alpha", "   ", "beta"]),
      ).resolves.toEqual({ flagged: false, categories: "" });
      const request = openaiMock.create.mock.calls[0]?.[0] as {
        model?: string;
        input?: Array<{ type?: string; text?: string }>;
      };
      expect(request.model).toBe("omni-moderation-latest");
      expect(request.input).toEqual([
        { type: "text", text: "alpha" },
        { type: "text", text: "beta" },
      ]);

      openaiMock.create.mockResolvedValueOnce({
        results: [
          {
            flagged: true,
            categories: {
              violence: true,
              hate: false,
              "sexual/minors": true,
              unknown_cat: true,
            },
          },
        ],
      });
      await expect(moderateTextItems(["bad"])).resolves.toEqual({
        flagged: true,
        categories:
          "sexual content involving minors, unknown_cat, violent content",
      });

      openaiMock.create.mockResolvedValueOnce({
        results: [{ flagged: true }],
      });
      await expect(moderateTextItems(["bad"])).resolves.toEqual({
        flagged: true,
        categories: "",
      });

      const badResponses: unknown[] = [
        undefined,
        null,
        {},
        { results: [] },
        { results: [{ flagged: false, categories: {} }] },
        {
          results: [
            { flagged: false, categories: {} },
            { flagged: false, categories: {} },
            { flagged: false, categories: {} },
          ],
        },
        {
          results: [
            { flagged: "no", categories: {} },
            { flagged: false, categories: {} },
          ],
        },
        {
          results: [
            { flagged: false, categories: [] },
            { flagged: false, categories: {} },
          ],
        },
      ];
      for (const response of badResponses) {
        openaiMock.create.mockResolvedValueOnce(response);
        await expect(moderateTextItems(["a", "b"])).rejects.toThrow(
          /incomplete|malformed/,
        );
      }
      openaiMock.create.mockRejectedValueOnce(new Error("provider exploded"));
      await expect(moderateTextItems(["a"])).rejects.toThrow(
        /OpenAI moderation request failed/,
      );
    });
  });

  test("validateTextContent enforces auth, org binding and suspension before moderation", async () => {
    const ctx = await setupUsers();
    const orgA = await createOrg(ctx, "Validate Org A");
    const orgB = await createOrg(ctx, "Validate Org B");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await addMembership(ctx, orgA, harleyId, "member");

    await expect(
      ctx.t.action(api.content.moderation.validateTextContent, {
        texts: ["hello"],
      }),
    ).rejects.toThrow(/Unauthenticated/);

    const noOrg = await createExtraUser(
      ctx,
      "mod-no-org",
      "Mod No Org",
      "mod-no-org@example.test",
    );
    await expect(
      noOrg.t.action(api.content.moderation.validateTextContent, {
        texts: ["hello"],
      }),
    ).rejects.toThrow(/Organization required/);
    await expect(
      ctx.tHarley.action(api.content.moderation.validateTextContent, {
        organizationId: orgB,
        texts: ["hello"],
      }),
    ).rejects.toThrow(/Not a member/);

    const archivedOrg = await createOrg(ctx, "Archived Validate Org");
    await addMembership(ctx, archivedOrg, harleyId, "member");
    await ctx.tMaker.mutation(api.identity.organizations.archiveOrganization, {
      organizationId: archivedOrg,
    });
    await expect(
      ctx.tHarley.action(api.content.moderation.validateTextContent, {
        organizationId: archivedOrg,
        texts: ["hello"],
      }),
    ).rejects.toThrow(/Organization archived/);

    await addMembership(ctx, orgB, harleyId, "member", "suspended");
    await expect(
      ctx.tHarley.action(api.content.moderation.validateTextContent, {
        organizationId: orgB,
        texts: ["hello"],
      }),
    ).rejects.toThrow(/Account suspended/);

    const suspended = await createExtraUser(
      ctx,
      "mod-suspended",
      "Mod Suspended",
      "mod-suspended@example.test",
      { accountStatus: "suspended" },
    );
    await expect(
      suspended.t.action(api.content.moderation.validateTextContent, {
        texts: ["hello"],
      }),
    ).rejects.toThrow(/Account suspended/);
  });

  test("validateTextContent bounds, bypass exactness, rate limit and fail-closed provider errors", async () => {
    await withEnv(
      { ALLOW_UNMODERATED_TEXT: "true", OPENAI_API_KEY: undefined },
      async () => {
        const ctx = await setupUsers();
        const org = await createOrg(ctx, "Validate Bounds Org");
        const harleyId = await profileIdBySubject(ctx.t, "1");
        await addMembership(ctx, org, harleyId, "member");
        await expect(
          ctx.tHarley.action(api.content.moderation.validateTextContent, {
            texts: ["hello world", "  "],
          }),
        ).resolves.toEqual({ flagged: false, categories: "" });
        expect(openaiMock.create).not.toHaveBeenCalled();

        await expect(
          ctx.tHarley.action(api.content.moderation.validateTextContent, {
            texts: Array.from({ length: 51 }, (_, i) => `text ${i}`),
          }),
        ).rejects.toThrow(/at most 50/);
        const fifty = Array.from({ length: 50 }, (_, i) => `t${i}`);
        await expect(
          ctx.tHarley.action(api.content.moderation.validateTextContent, {
            texts: fifty,
          }),
        ).resolves.toEqual({ flagged: false, categories: "" });
        await expect(
          ctx.tHarley.action(api.content.moderation.validateTextContent, {
            texts: ["x".repeat(10_001)],
          }),
        ).rejects.toThrow(/at most 10000/);
        await expect(
          ctx.tHarley.action(api.content.moderation.validateTextContent, {
            texts: ["x".repeat(10_000)],
          }),
        ).resolves.toEqual({ flagged: false, categories: "" });
        await expect(
          ctx.tHarley.action(api.content.moderation.validateTextContent, {
            texts: Array.from({ length: 5 }, () => "y".repeat(10_000)),
          }),
        ).resolves.toEqual({ flagged: false, categories: "" });
        await expect(
          ctx.tHarley.action(api.content.moderation.validateTextContent, {
            texts: [
              ...Array.from({ length: 5 }, () => "y".repeat(10_000)),
              "x",
            ],
          }),
        ).rejects.toThrow(/at most 50000 characters in total/);
      },
    );

    await withEnv(
      {
        ALLOW_UNMODERATED_TEXT: "TRUE",
        ALLOW_UNMODERATED_FILES: undefined,
        OPENAI_API_KEY: "test-key",
      },
      async () => {
        const ctx = await setupUsers();
        const org = await createOrg(ctx, "Validate Exact Org");
        const harleyId = await profileIdBySubject(ctx.t, "1");
        await addMembership(ctx, org, harleyId, "member");
        openaiMock.create.mockResolvedValueOnce({
          results: [{ flagged: false, categories: {} }],
        });
        await expect(
          ctx.tHarley.action(api.content.moderation.validateTextContent, {
            texts: ["hello"],
          }),
        ).resolves.toEqual({ flagged: false, categories: "" });
        expect(openaiMock.create).toHaveBeenCalledTimes(1);
      },
    );

    openaiMock.create.mockClear();
    await withEnv(
      {
        ALLOW_UNMODERATED_TEXT: undefined,
        ALLOW_UNMODERATED_FILES: undefined,
        OPENAI_API_KEY: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const org = await createOrg(ctx, "Validate Fail Closed Org");
        const harleyId = await profileIdBySubject(ctx.t, "1");
        await addMembership(ctx, org, harleyId, "member");
        await expect(
          ctx.tHarley.action(api.content.moderation.validateTextContent, {
            texts: ["hello"],
          }),
        ).rejects.toThrow(/Text moderation is not configured/);
      },
    );
    await withEnv(
      {
        ALLOW_UNMODERATED_TEXT: undefined,
        ALLOW_UNMODERATED_FILES: "true",
        OPENAI_API_KEY: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const org = await createOrg(ctx, "Validate Files Flag Org");
        const harleyId = await profileIdBySubject(ctx.t, "1");
        await addMembership(ctx, org, harleyId, "member");
        await expect(
          ctx.tHarley.action(api.content.moderation.validateTextContent, {
            texts: ["hello"],
          }),
        ).rejects.toThrow(/Text moderation is not configured/);
      },
    );
    expect(openaiMock.create).not.toHaveBeenCalled();

    await withEnv(
      {
        ALLOW_UNMODERATED_TEXT: undefined,
        ALLOW_UNMODERATED_FILES: undefined,
        OPENAI_API_KEY: "test-key",
      },
      async () => {
        const ctx = await setupUsers();
        const org = await createOrg(ctx, "Validate Provider Org");
        const harleyId = await profileIdBySubject(ctx.t, "1");
        await addMembership(ctx, org, harleyId, "member");
        openaiMock.create.mockResolvedValueOnce({
          results: [
            {
              flagged: true,
              categories: { violence: true, hate: true },
            },
          ],
        });
        await expect(
          ctx.tHarley.action(api.content.moderation.validateTextContent, {
            texts: ["bad"],
          }),
        ).resolves.toEqual({
          flagged: true,
          categories: "hateful content, violent content",
        });
        openaiMock.create.mockRejectedValueOnce(new Error("boom"));
        await expect(
          ctx.tHarley.action(api.content.moderation.validateTextContent, {
            texts: ["a"],
          }),
        ).rejects.toThrow(/Text moderation is unavailable/);
        openaiMock.create.mockResolvedValueOnce({ results: [] });
        await expect(
          ctx.tHarley.action(api.content.moderation.validateTextContent, {
            texts: ["a"],
          }),
        ).rejects.toThrow(/Text moderation is unavailable/);
        openaiMock.create.mockResolvedValueOnce({
          results: [{ flagged: "no", categories: {} }],
        });
        await expect(
          ctx.tHarley.action(api.content.moderation.validateTextContent, {
            texts: ["a"],
          }),
        ).rejects.toThrow(/Text moderation is unavailable/);
      },
    );

    await withEnv(
      { ALLOW_UNMODERATED_TEXT: "true", OPENAI_API_KEY: undefined },
      async () => {
        const ctx = await setupUsers();
        const org = await createOrg(ctx, "Validate Rate Limit Org");
        const harleyId = await profileIdBySubject(ctx.t, "1");
        await addMembership(ctx, org, harleyId, "member");
        let allowed = 0;
        let limited = 0;
        for (let i = 0; i < 35; i += 1) {
          try {
            const result = await ctx.tHarley.action(
              api.content.moderation.validateTextContent,
              { texts: ["hello"] },
            );
            expect(result).toEqual({ flagged: false, categories: "" });
            allowed += 1;
          } catch (error) {
            expect(String(error)).toMatch(/RateLimited|rate limit/i);
            limited += 1;
          }
        }
        expect(allowed).toBeGreaterThan(0);
        expect(limited).toBeGreaterThan(0);
      },
    );
  });
});

async function createEventTypeViaApi(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  overrides: {
    name?: string;
    slug?: string;
    description?: string;
  } = {},
): Promise<Id<"eventTypes">> {
  const created = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      organizationId,
      name: overrides.name ?? "Queue Event",
      slug: overrides.slug ?? "queue-event",
      description: overrides.description ?? "queue description",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
    },
  );
  return created.eventTypeId;
}

async function createResourceViaApi(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  options: { name?: string; description?: string } = {},
): Promise<Id<"catalogResources">> {
  const created = await ctx.tMaker.mutation(
    api.catalog.resources.createResource,
    {
      organizationId,
      name: options.name ?? "Queue Resource",
      category: "machine",
      type: "laser",
      description: options.description ?? "queue description",
      quantityTotal: 1,
    },
  );
  return created.resourceId;
}

describe("queued content moderation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    openaiMock.create.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("enqueue supersedes pending and failed tasks, binds org, and bypass reconciles cleanly", async () => {
    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const org = await setupModerationOrg(ctx, "Queue Enqueue Org");
        const eventTypeId = await createEventTypeViaApi(ctx, org, {
          name: "Queue Enqueue Event",
          slug: "queue-enqueue-event",
        });
        let tasks = await moderationTasksFor(ctx, "eventType", eventTypeId);
        expect(tasks).toHaveLength(1);
        const first = requireRow(tasks[0], "initial task");
        expect(first).toMatchObject({
          organizationId: org,
          targetType: "eventType",
          targetId: eventTypeId,
          status: "pending",
          attempts: 0,
        });
        expect(first.texts).toEqual([
          "Queue Enqueue Event",
          "queue description",
        ]);
        const failedTaskId = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "eventType",
          targetId: eventTypeId,
          status: "failed",
          attempts: 3,
          nextAttemptAt: 1000,
          leaseUntil: 123,
          lastError: "old failure",
          texts: ["stale"],
        });

        await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
          organizationId: org,
          eventTypeId,
          description: "changed description",
        });
        tasks = await moderationTasksFor(ctx, "eventType", eventTypeId);
        expect(tasks).toHaveLength(3);
        const supersededPending = requireRow(
          tasks.find((task) => task._id === first._id),
          "superseded pending",
        );
        expect(supersededPending).toMatchObject({
          status: "superseded",
          texts: [],
        });
        expect(supersededPending.leaseUntil).toBeUndefined();
        const supersededFailed = requireRow(
          tasks.find((task) => task._id === failedTaskId),
          "superseded failed",
        );
        expect(supersededFailed).toMatchObject({
          status: "superseded",
          texts: [],
        });
        expect(supersededFailed.leaseUntil).toBeUndefined();
        expect(supersededFailed.lastError).toBeUndefined();
        const active = requireRow(
          tasks.find((task) => task.status === "pending"),
          "active pending task",
        );
        expect(active.texts).toContain("changed description");
        const target = await ctx.t.run((c) =>
          c.db.get("eventTypes", eventTypeId),
        );
        expect(target).toMatchObject({
          moderationStatus: "pending",
          moderationTaskId: active._id,
        });

        await expect(
          ctx.t.run((c) =>
            enqueueTargetModeration(c, {
              organizationId: org,
              targetType: "catalogResource",
              targetId: "not-an-id",
              texts: ["x"],
            }),
          ),
        ).rejects.toThrow(/Moderation target not found in this organization/);
        const orgB = await createOrg(ctx, "Queue Enqueue Org B");
        const resourceB = await insertResourceDoc(ctx, orgB);
        await expect(
          ctx.t.run((c) =>
            enqueueTargetModeration(c, {
              organizationId: org,
              targetType: "catalogResource",
              targetId: resourceB,
              texts: ["x"],
            }),
          ),
        ).rejects.toThrow(/Moderation target not found in this organization/);

        await withEnv(
          {
            ALLOW_UNMODERATED_TEXT: "true",
            OPENAI_API_KEY: "test-key",
            ALLOW_UNMODERATED_FILES: undefined,
          },
          async () => {
            await ctx.tMaker.mutation(api.events.eventTypes.updateEventType, {
              organizationId: org,
              eventTypeId,
              name: "Bypassed Event",
            });
            tasks = await moderationTasksFor(ctx, "eventType", eventTypeId);
            expect(
              tasks.filter(
                (task) => task.status === "pending" || task.status === "failed",
              ),
            ).toEqual([]);
            expect(tasks.every((task) => task.status === "superseded")).toBe(
              true,
            );
            const cleanTarget = await ctx.t.run((c) =>
              c.db.get("eventTypes", eventTypeId),
            );
            expect(cleanTarget).toMatchObject({ moderationStatus: "clean" });
            expect(cleanTarget?.moderationCategory).toBeUndefined();
            expect(cleanTarget?.moderationTaskId).toBeUndefined();
          },
        );
      },
    );
  });

  test("claimModerationTask validates inputs, lease boundaries and applyModerationTaskResult guards", async () => {
    vi.setSystemTime(1000);
    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const org = await setupModerationOrg(ctx, "Queue Claim Org");
        const orgB = await createOrg(ctx, "Queue Claim Org B");
        const resourceId = await insertResourceDoc(ctx, org);
        const taskId = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: resourceId,
          nextAttemptAt: 1000,
        });
        const taskId2 = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: resourceId,
          nextAttemptAt: 0,
        });

        for (const now of [
          Number.NaN,
          Number.POSITIVE_INFINITY,
          Number.NEGATIVE_INFINITY,
        ]) {
          await expect(
            ctx.t.mutation(
              internal.content.moderationQueue.claimModerationTask,
              { taskId, now, leaseMs: 1000 },
            ),
          ).rejects.toThrow(/now must be a finite timestamp/);
        }
        for (const leaseMs of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
          await expect(
            ctx.t.mutation(
              internal.content.moderationQueue.claimModerationTask,
              { taskId, now: 1000, leaseMs },
            ),
          ).rejects.toThrow(/leaseMs must be a positive integer/);
        }
        const beforeDue = await ctx.t.mutation(
          internal.content.moderationQueue.claimModerationTask,
          { taskId, now: 999, leaseMs: 1000 },
        );
        expect(beforeDue.claimed).toBe(false);
        const claimed = await ctx.t.mutation(
          internal.content.moderationQueue.claimModerationTask,
          { taskId, now: 1000, leaseMs: 5000 },
        );
        expect(claimed.claimed).toBe(true);
        if (!claimed.claimed) throw new Error("claim failed");
        expect(claimed.leaseUntil).toBe(6000);
        expect(claimed.task.leaseUntil).toBe(6000);
        const duringLease = await ctx.t.mutation(
          internal.content.moderationQueue.claimModerationTask,
          { taskId, now: 1500, leaseMs: 5000 },
        );
        expect(duringLease.claimed).toBe(false);
        const atLeaseBoundary = await ctx.t.mutation(
          internal.content.moderationQueue.claimModerationTask,
          { taskId, now: 6000, leaseMs: 1000 },
        );
        expect(atLeaseBoundary.claimed).toBe(true);
        if (!atLeaseBoundary.claimed) throw new Error("reclaim failed");
        expect(atLeaseBoundary.leaseUntil).toBe(7000);

        const nonPending = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: resourceId,
          status: "clean",
        });
        expect(
          (
            await ctx.t.mutation(
              internal.content.moderationQueue.claimModerationTask,
              { taskId: nonPending, now: 10000, leaseMs: 1000 },
            )
          ).claimed,
        ).toBe(false);
        const deletedTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: resourceId,
        });
        await ctx.t.run((c) => c.db.delete("moderationTasks", deletedTask));
        expect(
          (
            await ctx.t.mutation(
              internal.content.moderationQueue.claimModerationTask,
              { taskId: deletedTask, now: 10000, leaseMs: 1000 },
            )
          ).claimed,
        ).toBe(false);

        await expect(
          ctx.t.mutation(
            internal.content.moderationQueue.applyModerationTaskResult,
            {
              taskId,
              flagged: false,
              categories: "",
              leaseUntil: claimed.leaseUntil,
            },
          ),
        ).rejects.toThrow(/stale/);
        await expect(
          ctx.t.mutation(
            internal.content.moderationQueue.recordModerationFailure,
            {
              taskId,
              error: "stale",
              leaseUntil: claimed.leaseUntil,
            },
          ),
        ).rejects.toThrow(/stale/);

        const missingTargetTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "booking",
          targetId: resourceId,
        });
        const missingClaim = await ctx.t.mutation(
          internal.content.moderationQueue.claimModerationTask,
          { taskId: missingTargetTask, now: 1000, leaseMs: 1000 },
        );
        if (!missingClaim.claimed) throw new Error("missing claim failed");
        await expect(
          ctx.t.mutation(
            internal.content.moderationQueue.applyModerationTaskResult,
            {
              taskId: missingTargetTask,
              flagged: false,
              categories: "",
              leaseUntil: missingClaim.leaseUntil,
            },
          ),
        ).resolves.toEqual({ applied: false });
        expect(
          await ctx.t.query(
            internal.content.moderationQueue.getModerationTask,
            { taskId: missingTargetTask },
          ),
        ).toMatchObject({ status: "clean", texts: [] });

        const mismatchResource = await insertResourceDoc(ctx, orgB);
        const mismatchTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: mismatchResource,
        });
        const mismatchClaim = await ctx.t.mutation(
          internal.content.moderationQueue.claimModerationTask,
          { taskId: mismatchTask, now: 1000, leaseMs: 1000 },
        );
        if (!mismatchClaim.claimed) throw new Error("mismatch claim failed");
        await expect(
          ctx.t.mutation(
            internal.content.moderationQueue.applyModerationTaskResult,
            {
              taskId: mismatchTask,
              flagged: false,
              categories: "",
              leaseUntil: mismatchClaim.leaseUntil,
            },
          ),
        ).rejects.toThrow(/organization mismatch/);

        const otherTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: resourceId,
          status: "superseded",
        });
        const staleTargetResource = await insertResourceDoc(ctx, org, {
          moderationTaskId: otherTask,
        });
        const staleTargetTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: staleTargetResource,
        });
        const staleTargetClaim = await ctx.t.mutation(
          internal.content.moderationQueue.claimModerationTask,
          { taskId: staleTargetTask, now: 1000, leaseMs: 1000 },
        );
        if (!staleTargetClaim.claimed) throw new Error("stale claim failed");
        await expect(
          ctx.t.mutation(
            internal.content.moderationQueue.applyModerationTaskResult,
            {
              taskId: staleTargetTask,
              flagged: true,
              categories: "hate",
              leaseUntil: staleTargetClaim.leaseUntil,
            },
          ),
        ).resolves.toEqual({ applied: false });
        expect(
          await ctx.t.run((c) =>
            c.db.get("catalogResources", staleTargetResource),
          ),
        ).toMatchObject({ moderationStatus: "pending" });

        const cleanResource = await insertResourceDoc(ctx, org, {
          moderationStatus: "pending",
          moderationTaskId: taskId2,
        });
        const cleanTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: cleanResource,
          texts: ["to clean"],
        });
        await ctx.t.run((c) =>
          c.db.patch("catalogResources", cleanResource, {
            moderationTaskId: cleanTask,
          }),
        );
        const cleanClaim = await ctx.t.mutation(
          internal.content.moderationQueue.claimModerationTask,
          { taskId: cleanTask, now: 1000, leaseMs: 1000 },
        );
        if (!cleanClaim.claimed) throw new Error("clean claim failed");
        await expect(
          ctx.t.mutation(
            internal.content.moderationQueue.applyModerationTaskResult,
            {
              taskId: cleanTask,
              flagged: false,
              categories: "ignored",
              leaseUntil: cleanClaim.leaseUntil,
            },
          ),
        ).resolves.toEqual({ applied: true });
        expect(
          await ctx.t.run((c) => c.db.get("moderationTasks", cleanTask)),
        ).toMatchObject({
          status: "clean",
          categories: "ignored",
          texts: [],
          attempts: 0,
        });
        expect(
          await ctx.t.run((c) => c.db.get("catalogResources", cleanResource)),
        ).toMatchObject({
          moderationStatus: "clean",
        });
        expect(
          (await ctx.t.run((c) => c.db.get("catalogResources", cleanResource)))
            ?.moderationCategory,
        ).toBeUndefined();

        const flaggedResource = await insertResourceDoc(ctx, org);
        const flaggedTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: flaggedResource,
        });
        await ctx.t.run((c) =>
          c.db.patch("catalogResources", flaggedResource, {
            moderationTaskId: flaggedTask,
          }),
        );
        const flaggedClaim = await ctx.t.mutation(
          internal.content.moderationQueue.claimModerationTask,
          { taskId: flaggedTask, now: 1000, leaseMs: 1000 },
        );
        if (!flaggedClaim.claimed) throw new Error("flag claim failed");
        await expect(
          ctx.t.mutation(
            internal.content.moderationQueue.applyModerationTaskResult,
            {
              taskId: flaggedTask,
              flagged: true,
              categories: "hate",
              leaseUntil: flaggedClaim.leaseUntil,
            },
          ),
        ).resolves.toEqual({ applied: true });
        expect(
          await ctx.t.run((c) => c.db.get("catalogResources", flaggedResource)),
        ).toMatchObject({
          moderationStatus: "flagged",
          moderationCategory: "hate",
        });
        let audits = await allAuditEvents(ctx);
        expect(
          audits.find(
            (row) =>
              row.action === "moderation.flagged" &&
              row.targetType === "catalogResource" &&
              row.targetId === flaggedResource,
          )?.details,
        ).toBe("categories=hate");

        const emptyFlaggedResource = await insertResourceDoc(ctx, org);
        const emptyFlaggedTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: emptyFlaggedResource,
        });
        await ctx.t.run((c) =>
          c.db.patch("catalogResources", emptyFlaggedResource, {
            moderationTaskId: emptyFlaggedTask,
          }),
        );
        const emptyFlaggedClaim = await ctx.t.mutation(
          internal.content.moderationQueue.claimModerationTask,
          { taskId: emptyFlaggedTask, now: 1000, leaseMs: 1000 },
        );
        if (!emptyFlaggedClaim.claimed) {
          throw new Error("empty flag claim failed");
        }
        await ctx.t.mutation(
          internal.content.moderationQueue.applyModerationTaskResult,
          {
            taskId: emptyFlaggedTask,
            flagged: true,
            categories: "",
            leaseUntil: emptyFlaggedClaim.leaseUntil,
          },
        );
        const emptyFlaggedRecord = await ctx.t.run((c) =>
          c.db.get("catalogResources", emptyFlaggedResource),
        );
        expect(emptyFlaggedRecord).toMatchObject({
          moderationStatus: "flagged",
        });
        expect(emptyFlaggedRecord?.moderationCategory).toBeUndefined();
        audits = await allAuditEvents(ctx);
        expect(
          audits.find(
            (row) =>
              row.action === "moderation.flagged" &&
              row.targetId === emptyFlaggedResource,
          )?.details,
        ).toBe("categories=");

        const bypassResource = await insertResourceDoc(ctx, org, {
          moderationStatus: "pending",
        });
        const bypassTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: bypassResource,
        });
        await ctx.t.run((c) =>
          c.db.patch("catalogResources", bypassResource, {
            moderationTaskId: bypassTask,
          }),
        );
        const bypassClaim = await ctx.t.mutation(
          internal.content.moderationQueue.claimModerationTask,
          { taskId: bypassTask, now: 1000, leaseMs: 1000 },
        );
        if (!bypassClaim.claimed) throw new Error("bypass claim failed");
        await expect(
          ctx.t.mutation(
            internal.content.moderationQueue.applyModerationTaskResult,
            {
              taskId: bypassTask,
              flagged: false,
              categories: "",
              leaseUntil: bypassClaim.leaseUntil,
              bypassed: true,
            },
          ),
        ).resolves.toEqual({ applied: true });
        expect(
          await ctx.t.run((c) => c.db.get("catalogResources", bypassResource)),
        ).toMatchObject({ moderationStatus: "clean" });
        audits = await allAuditEvents(ctx);
        expect(
          audits.find(
            (row) =>
              row.action === "moderation.bypassed" &&
              row.targetId === bypassResource,
          )?.details,
        ).toBe("ALLOW_UNMODERATED_TEXT=true");

        await expect(
          ctx.t.mutation(
            internal.content.moderationQueue.applyModerationTaskResult,
            {
              taskId: deletedTask,
              flagged: false,
              categories: "",
              leaseUntil: 0,
            },
          ),
        ).resolves.toEqual({ applied: false });
        await expect(
          ctx.t.mutation(
            internal.content.moderationQueue.applyModerationTaskResult,
            {
              taskId: cleanTask,
              flagged: false,
              categories: "",
              leaseUntil: 0,
            },
          ),
        ).resolves.toEqual({ applied: false });
      },
    );
  });

  test("recordModerationFailure backs off, exhausts, redacts audit errors and enforces org binding", async () => {
    vi.setSystemTime(0);
    await withEnv(
      {
        OPENAI_API_KEY: "sk-moderation-secret",
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const org = await setupModerationOrg(ctx, "Queue Failure Org");
        const orgB = await createOrg(ctx, "Queue Failure Org B");
        const targetId = await insertResourceDoc(ctx, org);
        const taskId = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId,
        });
        await ctx.t.run((c) =>
          c.db.patch("catalogResources", targetId, {
            moderationTaskId: taskId,
          }),
        );

        const nonPendingTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId,
          status: "clean",
          attempts: 2,
        });
        const nonPendingResult = await ctx.t.mutation(
          internal.content.moderationQueue.recordModerationFailure,
          {
            taskId: nonPendingTask,
            error: "ignored",
            leaseUntil: 0,
          },
        );
        expect(nonPendingResult).toEqual({ attempts: 2, status: "clean" });
        const deletedTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId,
        });
        await ctx.t.run((c) => c.db.delete("moderationTasks", deletedTask));
        expect(
          await ctx.t.mutation(
            internal.content.moderationQueue.recordModerationFailure,
            {
              taskId: deletedTask,
              error: "missing",
              leaseUntil: 0,
            },
          ),
        ).toEqual({ attempts: 0, status: "failed" });

        const mismatchTarget = await insertResourceDoc(ctx, orgB);
        const mismatchTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: mismatchTarget,
        });
        const mismatchClaim = await ctx.t.mutation(
          internal.content.moderationQueue.claimModerationTask,
          { taskId: mismatchTask, now: 1000, leaseMs: 1000 },
        );
        if (!mismatchClaim.claimed) throw new Error("mismatch claim failed");
        await expect(
          ctx.t.mutation(
            internal.content.moderationQueue.recordModerationFailure,
            {
              taskId: mismatchTask,
              error: "mismatch",
              leaseUntil: mismatchClaim.leaseUntil,
            },
          ),
        ).rejects.toThrow(/organization mismatch/);

        const now1 = 1000;
        const claim1 = await ctx.t.mutation(
          internal.content.moderationQueue.claimModerationTask,
          { taskId, now: now1, leaseMs: 1000 },
        );
        if (!claim1.claimed) throw new Error("claim1 failed");
        const beforeFirst = Date.now();
        const first = await ctx.t.mutation(
          internal.content.moderationQueue.recordModerationFailure,
          {
            taskId,
            error: "first failure",
            leaseUntil: claim1.leaseUntil,
          },
        );
        const afterFirst = Date.now();
        expect(first).toEqual({ attempts: 1, status: "pending" });
        let taskAfter = requireRow(
          await ctx.t.query(
            internal.content.moderationQueue.getModerationTask,
            { taskId },
          ),
          "task after first failure",
        );
        expect(taskAfter).toMatchObject({
          attempts: 1,
          status: "pending",
          lastError: "first failure",
        });
        expect(taskAfter.leaseUntil).toBeUndefined();
        expect(taskAfter.nextAttemptAt).toBeGreaterThanOrEqual(
          beforeFirst + 29_000,
        );
        expect(taskAfter.nextAttemptAt).toBeLessThanOrEqual(
          afterFirst + 31_000,
        );
        const jobAfterFirst = await ctx.t.run((c) =>
          c.db.system.query("_scheduled_functions").collect(),
        );
        const failureJobs = jobAfterFirst.filter((job) =>
          String(job.name).includes("processModerationTask"),
        );
        expect(failureJobs).toHaveLength(1);
        expect(failureJobs[0]?.scheduledTime).toBeGreaterThanOrEqual(
          beforeFirst + 29_000,
        );

        const secondClaim = await ctx.t.mutation(
          internal.content.moderationQueue.claimModerationTask,
          {
            taskId,
            now: taskAfter.nextAttemptAt,
            leaseMs: 1000,
          },
        );
        if (!secondClaim.claimed) throw new Error("claim2 failed");
        const beforeSecond = Date.now();
        const second = await ctx.t.mutation(
          internal.content.moderationQueue.recordModerationFailure,
          {
            taskId,
            error: "second failure",
            leaseUntil: secondClaim.leaseUntil,
          },
        );
        const afterSecond = Date.now();
        expect(second).toEqual({ attempts: 2, status: "pending" });
        taskAfter = requireRow(
          await ctx.t.query(
            internal.content.moderationQueue.getModerationTask,
            { taskId },
          ),
          "task after second failure",
        );
        expect(taskAfter).toMatchObject({ attempts: 2, status: "pending" });
        expect(taskAfter.nextAttemptAt).toBeGreaterThanOrEqual(
          beforeSecond + 119_000,
        );
        expect(taskAfter.nextAttemptAt).toBeLessThanOrEqual(
          afterSecond + 121_000,
        );

        const thirdClaim = await ctx.t.mutation(
          internal.content.moderationQueue.claimModerationTask,
          {
            taskId,
            now: taskAfter.nextAttemptAt,
            leaseMs: 1000,
          },
        );
        if (!thirdClaim.claimed) throw new Error("claim3 failed");
        const secretError = `boom sk-moderation-secret ${"z".repeat(600)}`;
        const third = await ctx.t.mutation(
          internal.content.moderationQueue.recordModerationFailure,
          {
            taskId,
            error: secretError,
            leaseUntil: thirdClaim.leaseUntil,
          },
        );
        expect(third).toEqual({ attempts: 3, status: "failed" });
        taskAfter = requireRow(
          await ctx.t.query(
            internal.content.moderationQueue.getModerationTask,
            { taskId },
          ),
          "task after terminal failure",
        );
        expect(taskAfter).toMatchObject({
          attempts: 3,
          status: "failed",
          texts: [],
        });
        expect(taskAfter.lastError).toHaveLength(500);
        expect(taskAfter.leaseUntil).toBeUndefined();
        expect(
          await ctx.t.run((c) => c.db.get("catalogResources", targetId)),
        ).toMatchObject({ moderationStatus: "failed" });
        const audits = await allAuditEvents(ctx);
        const failureAudit = requireRow(
          audits.find(
            (row) =>
              row.action === "moderation.failed" && row.targetId === taskId,
          ) ??
            audits.find(
              (row) =>
                row.action === "moderation.failed" && row.targetId === targetId,
            ),
          "failure audit",
        );
        expect(failureAudit.details).toContain("error=boom [redacted]");
        expect(failureAudit.details).not.toContain("sk-moderation-secret");
        expect(failureAudit.details).toHaveLength(6 + 300);
        expect(
          await ctx.t.mutation(
            internal.content.moderationQueue.recordModerationFailure,
            {
              taskId,
              error: "late",
              leaseUntil: 0,
            },
          ),
        ).toEqual({ attempts: 3, status: "failed" });

        const deletedTarget = await insertEventTypeDoc(ctx, org);
        await ctx.t.run((c) => c.db.delete("eventTypes", deletedTarget));
        const missingTargetTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "eventType",
          targetId: deletedTarget,
          texts: ["x"],
        });
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const current = await ctx.t.query(
            internal.content.moderationQueue.getModerationTask,
            { taskId: missingTargetTask },
          );
          const claim = await ctx.t.mutation(
            internal.content.moderationQueue.claimModerationTask,
            {
              taskId: missingTargetTask,
              now: current?.nextAttemptAt ?? 0,
              leaseMs: 1000,
            },
          );
          if (!claim.claimed) throw new Error("missing target claim failed");
          await ctx.t.mutation(
            internal.content.moderationQueue.recordModerationFailure,
            {
              taskId: missingTargetTask,
              error: `failure ${attempt}`,
              leaseUntil: claim.leaseUntil,
            },
          );
        }
        expect(
          await ctx.t.query(
            internal.content.moderationQueue.getModerationTask,
            { taskId: missingTargetTask },
          ),
        ).toMatchObject({ status: "failed", attempts: 3, texts: [] });
        const missingAudit = (await allAuditEvents(ctx)).find(
          (row) =>
            row.action === "moderation.failed" &&
            row.targetId === deletedTarget,
        );
        expect(missingAudit).toBeDefined();
      },
    );
  });

  test("processModerationTask worker handles clean, flagged, bypass, skipped and failure paths", async () => {
    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const org = await setupModerationOrg(ctx, "Worker Outcomes Org");
        const orgB = await createOrg(ctx, "Worker Outcomes Org B");

        const cleanTarget = await insertResourceDoc(ctx, org);
        const cleanTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: cleanTarget,
          texts: ["hello"],
        });
        await ctx.t.run((c) =>
          c.db.patch("catalogResources", cleanTarget, {
            moderationTaskId: cleanTask,
          }),
        );
        openaiMock.create.mockResolvedValueOnce({
          results: [{ flagged: false, categories: { violence: false } }],
        });
        await expect(
          ctx.t.action(internal.content.moderationQueue.processModerationTask, {
            taskId: cleanTask,
          }),
        ).resolves.toMatchObject({
          processed: true,
          status: "clean",
          flagged: false,
          applied: true,
        });
        expect(
          await ctx.t.run((c) => c.db.get("moderationTasks", cleanTask)),
        ).toMatchObject({ status: "clean", texts: [], attempts: 0 });
        expect(
          await ctx.t.run((c) => c.db.get("catalogResources", cleanTarget)),
        ).toMatchObject({ moderationStatus: "clean" });
        expect(openaiMock.create).toHaveBeenCalledTimes(1);

        const flaggedTarget = await insertEventTypeDoc(ctx, org);
        const flaggedTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "eventType",
          targetId: flaggedTarget,
          texts: ["bad"],
        });
        await ctx.t.run((c) =>
          c.db.patch("eventTypes", flaggedTarget, {
            moderationTaskId: flaggedTask,
          }),
        );
        openaiMock.create.mockResolvedValueOnce({
          results: [
            {
              flagged: true,
              categories: { hate: true, violence: false },
            },
          ],
        });
        await expect(
          ctx.t.action(internal.content.moderationQueue.processModerationTask, {
            taskId: flaggedTask,
          }),
        ).resolves.toMatchObject({
          processed: true,
          status: "flagged",
          flagged: true,
          applied: true,
        });
        expect(
          await ctx.t.run((c) => c.db.get("eventTypes", flaggedTarget)),
        ).toMatchObject({
          moderationStatus: "flagged",
          moderationCategory: "hateful content",
        });
        let audits = await allAuditEvents(ctx);
        expect(
          audits.find(
            (row) =>
              row.action === "moderation.flagged" &&
              row.targetId === flaggedTarget,
          )?.details,
        ).toBe("categories=hateful content");

        const bypassTarget = await insertResourceDoc(ctx, org);
        const bypassTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: bypassTarget,
          texts: ["bypass me"],
        });
        await ctx.t.run((c) =>
          c.db.patch("catalogResources", bypassTarget, {
            moderationTaskId: bypassTask,
          }),
        );
        await withEnv(
          {
            ALLOW_UNMODERATED_TEXT: "true",
            OPENAI_API_KEY: "test-key",
            ALLOW_UNMODERATED_FILES: undefined,
          },
          async () => {
            await expect(
              ctx.t.action(
                internal.content.moderationQueue.processModerationTask,
                { taskId: bypassTask },
              ),
            ).resolves.toMatchObject({
              processed: true,
              status: "clean",
              flagged: false,
              applied: true,
            });
          },
        );
        expect(openaiMock.create).toHaveBeenCalledTimes(2);
        expect(
          await ctx.t.run((c) => c.db.get("catalogResources", bypassTarget)),
        ).toMatchObject({ moderationStatus: "clean" });
        audits = await allAuditEvents(ctx);
        expect(
          audits.find(
            (row) =>
              row.action === "moderation.bypassed" &&
              row.targetId === bypassTarget,
          )?.details,
        ).toBe("ALLOW_UNMODERATED_TEXT=true");

        const futureTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "eventType",
          targetId: "not-an-id",
          texts: ["waiting"],
          nextAttemptAt: Date.now() + 1_000_000,
        });
        await expect(
          ctx.t.action(internal.content.moderationQueue.processModerationTask, {
            taskId: futureTask,
          }),
        ).resolves.toEqual({ processed: false, status: "skipped" });

        const deletedTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "eventType",
          targetId: "not-an-id",
          texts: ["missing"],
        });
        await ctx.t.run((c) => c.db.delete("moderationTasks", deletedTask));
        await expect(
          ctx.t.action(internal.content.moderationQueue.processModerationTask, {
            taskId: deletedTask,
          }),
        ).resolves.toEqual({ processed: false, status: "skipped" });

        const failureTarget = await insertResourceDoc(ctx, org);
        const failureTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: failureTarget,
          texts: ["fail"],
        });
        openaiMock.create.mockRejectedValueOnce(
          new Error("provider failed test-key"),
        );
        const failureResult = await ctx.t.action(
          internal.content.moderationQueue.processModerationTask,
          { taskId: failureTask },
        );
        expect(failureResult).toMatchObject({
          processed: false,
          status: "pending",
          error: "OpenAI moderation request failed",
        });
        const failureTaskAfter = await ctx.t.run((c) =>
          c.db.get("moderationTasks", failureTask),
        );
        expect(failureTaskAfter).toMatchObject({
          attempts: 1,
          status: "pending",
          lastError: "OpenAI moderation request failed",
        });
        expect(failureTaskAfter?.lastError).not.toContain("test-key");
        expect(
          await ctx.t.run((c) => c.db.get("catalogResources", failureTarget)),
        ).toMatchObject({ moderationStatus: "pending" });

        const mismatchTarget = await insertResourceDoc(ctx, orgB);
        const mismatchTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: mismatchTarget,
          texts: ["mismatch"],
        });
        openaiMock.create.mockRejectedValueOnce(new Error("provider fail"));
        const mismatchResult = await ctx.t.action(
          internal.content.moderationQueue.processModerationTask,
          { taskId: mismatchTask },
        );
        expect(mismatchResult).toMatchObject({
          processed: false,
          status: "skipped",
        });
        expect(String(mismatchResult.error)).toMatch(/organization mismatch/);
        expect(
          await ctx.t.run((c) => c.db.get("moderationTasks", mismatchTask)),
        ).toMatchObject({ status: "pending", attempts: 0 });
      },
    );
  });

  test("processDueModerationTasks caps due work, counts outcomes and validates limit", async () => {
    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const org = await setupModerationOrg(ctx, "Due Process Org");
        const now = Date.now();
        const first = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "booking",
          targetId: "not-an-id",
          texts: ["one"],
          nextAttemptAt: now - 200,
        });
        const second = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "booking",
          targetId: "not-an-id",
          texts: ["two"],
          nextAttemptAt: now - 100,
        });
        const future = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "booking",
          targetId: "not-an-id",
          texts: ["later"],
          nextAttemptAt: now + 100_000,
        });
        openaiMock.create.mockResolvedValue({
          results: [{ flagged: false, categories: {} }],
        });
        await expect(
          ctx.t.action(
            internal.content.moderationQueue.processDueModerationTasks,
            { now, limit: 10 },
          ),
        ).resolves.toEqual({ processed: 2, skipped: 0, errors: 0 });
        expect(openaiMock.create).toHaveBeenCalledTimes(2);
        expect(
          await ctx.t.run((c) => c.db.get("moderationTasks", first)),
        ).toMatchObject({ status: "clean" });
        expect(
          await ctx.t.run((c) => c.db.get("moderationTasks", second)),
        ).toMatchObject({ status: "clean" });
        expect(
          await ctx.t.run((c) => c.db.get("moderationTasks", future)),
        ).toMatchObject({ status: "pending" });

        for (const badLimit of [0, -1, 1.5, 201]) {
          await expect(
            ctx.t.action(
              internal.content.moderationQueue.processDueModerationTasks,
              { now, limit: badLimit },
            ),
          ).rejects.toThrow(/limit must be an integer in \[1, 200\]/);
          await expect(
            ctx.t.query(
              internal.content.moderationQueue.getDueModerationTasks,
              { now, limit: badLimit },
            ),
          ).rejects.toThrow(/limit must be an integer in \[1, 200\]/);
        }
      },
    );

    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const org = await setupModerationOrg(ctx, "Due Skipped Org");
        const now = Date.now();
        const taskId = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "booking",
          targetId: "not-an-id",
          texts: ["waiting"],
          nextAttemptAt: now + 500_000,
        });
        await expect(
          ctx.t.action(
            internal.content.moderationQueue.processDueModerationTasks,
            { now: now + 1_000_000 },
          ),
        ).resolves.toEqual({ processed: 0, skipped: 1, errors: 0 });
        expect(
          await ctx.t.run((c) => c.db.get("moderationTasks", taskId)),
        ).toMatchObject({ status: "pending", attempts: 0 });
      },
    );

    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const org = await setupModerationOrg(ctx, "Due Errors Org");
        const taskId = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "booking",
          targetId: "not-an-id",
          texts: ["explode"],
          nextAttemptAt: 0,
        });
        openaiMock.create.mockRejectedValueOnce(new Error("provider down"));
        await expect(
          ctx.t.action(
            internal.content.moderationQueue.processDueModerationTasks,
            { limit: 10 },
          ),
        ).resolves.toEqual({ processed: 0, skipped: 0, errors: 1 });
        expect(
          await ctx.t.run((c) => c.db.get("moderationTasks", taskId)),
        ).toMatchObject({ status: "pending", attempts: 1 });
      },
    );
  });

  test("retryTargetModeration enforces authz, org, and state guards", async () => {
    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const org = await setupModerationOrg(ctx, "Retry Guards Org");
        const otherOrg = await createOrg(ctx, "Retry Guards Other Org");
        const cleanTarget = await insertResourceDoc(ctx, org, {
          moderationStatus: "clean",
        });
        const flaggedTarget = await insertResourceDoc(ctx, org, {
          moderationStatus: "flagged",
        });
        const otherTarget = await insertResourceDoc(ctx, otherOrg);

        await expect(
          ctx.tHarley.mutation(
            api.content.moderationQueue.retryTargetModeration,
            {
              organizationId: org,
              targetType: "catalogResource",
              targetId: cleanTarget,
            },
          ),
        ).rejects.toThrow(/insufficient-role/);
        await expect(
          ctx.t.mutation(api.content.moderationQueue.retryTargetModeration, {
            organizationId: org,
            targetType: "catalogResource",
            targetId: cleanTarget,
          }),
        ).rejects.toThrow(/Unauthenticated/);
        await expect(
          ctx.tMaker.mutation(
            api.content.moderationQueue.retryTargetModeration,
            {
              organizationId: org,
              targetType: "catalogResource",
              targetId: "not-an-id",
            },
          ),
        ).rejects.toThrow(/not found in this organization/);
        await expect(
          ctx.tMaker.mutation(
            api.content.moderationQueue.retryTargetModeration,
            {
              organizationId: org,
              targetType: "catalogResource",
              targetId: otherTarget,
            },
          ),
        ).rejects.toThrow(/not found in this organization/);
        await expect(
          ctx.tMaker.mutation(
            api.content.moderationQueue.retryTargetModeration,
            {
              organizationId: org,
              targetType: "catalogResource",
              targetId: cleanTarget,
            },
          ),
        ).rejects.toThrow(/Only pending or failed/);
        await expect(
          ctx.tMaker.mutation(
            api.content.moderationQueue.retryTargetModeration,
            {
              organizationId: org,
              targetType: "catalogResource",
              targetId: flaggedTarget,
            },
          ),
        ).rejects.toThrow(/Only pending or failed/);
      },
    );
  });

  test("retryTargetModeration revives a leased task, supersedes siblings, rebuilds texts and audits", async () => {
    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const org = await setupModerationOrg(ctx, "Retry Revive Org");
        const resourceId = await createResourceViaApi(ctx, org, {
          name: "Retry Resource",
          description: "first description",
        });
        const tasks = await moderationTasksFor(
          ctx,
          "catalogResource",
          resourceId,
        );
        const task = requireRow(tasks[0], "retry task");
        const failedSibling = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: resourceId,
          status: "failed",
          attempts: 3,
          lastError: "old",
          texts: ["old"],
        });
        const activeClaim = await ctx.t.mutation(
          internal.content.moderationQueue.claimModerationTask,
          { taskId: task._id, now: Date.now() + 1000, leaseMs: 60_000 },
        );
        expect(activeClaim.claimed).toBe(true);
        await expect(
          ctx.tMaker.mutation(
            api.content.moderationQueue.retryTargetModeration,
            {
              organizationId: org,
              targetType: "catalogResource",
              targetId: resourceId,
            },
          ),
        ).rejects.toThrow(/currently leased/i);
        await ctx.t.run((c) =>
          c.db.patch("moderationTasks", task._id, {
            leaseUntil: Date.now() - 1,
          }),
        );
        await ctx.t.run((c) =>
          c.db.patch("catalogResources", resourceId, {
            description: "updated description",
          }),
        );
        await expect(
          ctx.tMaker.mutation(
            api.content.moderationQueue.retryTargetModeration,
            {
              organizationId: org,
              targetType: "catalogResource",
              targetId: resourceId,
            },
          ),
        ).resolves.toEqual({ taskId: task._id });
        const revivedTask = await ctx.t.query(
          internal.content.moderationQueue.getModerationTask,
          { taskId: task._id },
        );
        expect(revivedTask).toMatchObject({
          status: "pending",
          attempts: 0,
          texts: ["Retry Resource", "updated description", "machine", "laser"],
        });
        expect(revivedTask?.leaseUntil).toBeUndefined();
        expect(revivedTask?.lastError).toBeUndefined();
        expect(revivedTask?.categories).toBeUndefined();
        const siblingAfter = await ctx.t.run((c) =>
          c.db.get("moderationTasks", failedSibling),
        );
        expect(siblingAfter).toMatchObject({
          status: "superseded",
          texts: [],
        });
        const targetAfter = await ctx.t.run((c) =>
          c.db.get("catalogResources", resourceId),
        );
        expect(targetAfter).toMatchObject({
          moderationStatus: "pending",
          moderationTaskId: task._id,
        });
        expect(targetAfter?.moderationCategory).toBeUndefined();
        const audits = await allAuditEvents(ctx);
        expect(
          audits.find(
            (row) =>
              row.action === "moderation.retried" &&
              row.targetType === "catalogResource" &&
              row.targetId === resourceId,
          ),
        ).toMatchObject({ actorProfileId: ctx.makerId });

        await ctx.t.run((c) =>
          c.db.patch("catalogResources", resourceId, {
            moderationStatus: "clean",
          }),
        );
        await expect(
          ctx.tMaker.mutation(
            api.content.moderationQueue.retryTargetModeration,
            {
              organizationId: org,
              targetType: "catalogResource",
              targetId: resourceId,
            },
          ),
        ).rejects.toThrow(/Only pending or failed/);
      },
    );
  });

  test("retryTargetModeration handles fresh tasks, fallback candidates, org filtering, lease expiry and bounds", async () => {
    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const org = await setupModerationOrg(ctx, "Retry Fresh Org");
        const orgB = await createOrg(ctx, "Retry Fresh Org B");

        const freshTarget = await insertResourceDoc(ctx, org, {
          name: "Fresh Target",
          description: "fresh desc",
          moderationStatus: "failed",
        });
        const fresh = await ctx.tMaker.mutation(
          api.content.moderationQueue.retryTargetModeration,
          {
            organizationId: org,
            targetType: "catalogResource",
            targetId: freshTarget,
          },
        );
        expect(fresh.taskId).toBeTruthy();
        if (!fresh.taskId) throw new Error("fresh task missing");
        const freshTask = await ctx.t.query(
          internal.content.moderationQueue.getModerationTask,
          { taskId: fresh.taskId },
        );
        expect(freshTask).toMatchObject({
          status: "pending",
          attempts: 0,
          texts: ["Fresh Target", "fresh desc", "machine", "laser"],
        });
        expect(
          await ctx.t.run((c) => c.db.get("catalogResources", freshTarget)),
        ).toMatchObject({
          moderationStatus: "pending",
          moderationTaskId: fresh.taskId,
        });

        const fallbackTarget = await insertResourceDoc(ctx, org, {
          name: "Fallback Target",
          moderationStatus: "failed",
        });
        const failedOld = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: fallbackTarget,
          status: "failed",
          attempts: 3,
          texts: ["old"],
        });
        const failedNew = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: fallbackTarget,
          status: "failed",
          attempts: 3,
          texts: ["new"],
        });
        const fallback = await ctx.tMaker.mutation(
          api.content.moderationQueue.retryTargetModeration,
          {
            organizationId: org,
            targetType: "catalogResource",
            targetId: fallbackTarget,
          },
        );
        expect(fallback).toEqual({ taskId: failedNew });
        expect(
          await ctx.t.query(
            internal.content.moderationQueue.getModerationTask,
            { taskId: failedNew },
          ),
        ).toMatchObject({ status: "pending", attempts: 0 });
        expect(
          await ctx.t.query(
            internal.content.moderationQueue.getModerationTask,
            { taskId: failedOld },
          ),
        ).toMatchObject({ status: "superseded", texts: [] });

        const wrongOrgTarget = await insertResourceDoc(ctx, org, {
          name: "Wrong Org Target",
          moderationStatus: "failed",
        });
        const wrongOrgTask = await insertTaskDoc(ctx, {
          organizationId: orgB,
          targetType: "catalogResource",
          targetId: wrongOrgTarget,
          status: "failed",
          texts: ["wrong org"],
        });
        const wrongOrgRetry = await ctx.tMaker.mutation(
          api.content.moderationQueue.retryTargetModeration,
          {
            organizationId: org,
            targetType: "catalogResource",
            targetId: wrongOrgTarget,
          },
        );
        expect(wrongOrgRetry.taskId).toBeTruthy();
        expect(wrongOrgRetry.taskId).not.toBe(wrongOrgTask);
        expect(
          await ctx.t.run((c) => c.db.get("moderationTasks", wrongOrgTask)),
        ).toMatchObject({ status: "superseded" });

        const expiredTarget = await insertResourceDoc(ctx, org, {
          name: "Expired Lease Target",
          moderationStatus: "failed",
        });
        const expiredTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: expiredTarget,
          leaseUntil: Date.now() - 1,
          texts: ["old"],
        });
        const expiredRetry = await ctx.tMaker.mutation(
          api.content.moderationQueue.retryTargetModeration,
          {
            organizationId: org,
            targetType: "catalogResource",
            targetId: expiredTarget,
          },
        );
        expect(expiredRetry).toEqual({ taskId: expiredTask });

        const boundsTarget = await insertResourceDoc(ctx, org, {
          name: "n".repeat(10_001),
          moderationStatus: "failed",
        });
        await expect(
          ctx.tMaker.mutation(
            api.content.moderationQueue.retryTargetModeration,
            {
              organizationId: org,
              targetType: "catalogResource",
              targetId: boundsTarget,
            },
          ),
        ).rejects.toThrow(/at most 10000/);
      },
    );
  });

  test("retryTargetModeration bypass branch and rate limit bucket", async () => {
    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const org = await setupModerationOrg(ctx, "Retry Bypass Org");
        const target = await insertResourceDoc(ctx, org, {
          moderationStatus: "failed",
        });
        const pendingTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: target,
        });
        const failedTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: target,
          status: "failed",
          attempts: 3,
          texts: ["x"],
        });
        await withEnv(
          {
            ALLOW_UNMODERATED_TEXT: "true",
            OPENAI_API_KEY: "test-key",
            ALLOW_UNMODERATED_FILES: undefined,
          },
          async () => {
            await expect(
              ctx.tMaker.mutation(
                api.content.moderationQueue.retryTargetModeration,
                {
                  organizationId: org,
                  targetType: "catalogResource",
                  targetId: target,
                },
              ),
            ).resolves.toEqual({ taskId: null, bypassed: true });
          },
        );
        const targetAfter = await ctx.t.run((c) =>
          c.db.get("catalogResources", target),
        );
        expect(targetAfter).toMatchObject({ moderationStatus: "clean" });
        expect(targetAfter?.moderationCategory).toBeUndefined();
        expect(targetAfter?.moderationTaskId).toBeUndefined();
        expect(
          await ctx.t.run((c) => c.db.get("moderationTasks", pendingTask)),
        ).toMatchObject({ status: "superseded", texts: [] });
        expect(
          await ctx.t.run((c) => c.db.get("moderationTasks", failedTask)),
        ).toMatchObject({ status: "superseded", texts: [] });
        const audits = await allAuditEvents(ctx);
        expect(
          audits.find(
            (row) =>
              row.action === "moderation.retried" && row.targetId === target,
          )?.details,
        ).toBe("bypassed=ALLOW_UNMODERATED_TEXT");
        expect(openaiMock.create).not.toHaveBeenCalled();
      },
    );

    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const org = await setupModerationOrg(ctx, "Retry Rate Org");
        const target = await insertResourceDoc(ctx, org, {
          moderationStatus: "pending",
        });
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const result = await ctx.tMaker.mutation(
            api.content.moderationQueue.retryTargetModeration,
            {
              organizationId: org,
              targetType: "catalogResource",
              targetId: target,
            },
          );
          expect(result.taskId).toBeTruthy();
        }
        await expect(
          ctx.tMaker.mutation(
            api.content.moderationQueue.retryTargetModeration,
            {
              organizationId: org,
              targetType: "catalogResource",
              targetId: target,
            },
          ),
        ).rejects.toThrow(/RateLimited|rate limit/i);
      },
    );
  });

  test("purgeModerationTasks validates args, enforces cutoff and caps per-status batches", async () => {
    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const org = await setupModerationOrg(ctx, "Purge Queue Org");
        for (const badMax of [
          -1,
          1.5,
          Number.NaN,
          Number.MAX_SAFE_INTEGER + 1,
        ]) {
          await expect(
            ctx.t.mutation(
              internal.content.moderationQueue.purgeModerationTasks,
              { maxAgeMs: badMax },
            ),
          ).rejects.toThrow(/maxAgeMs must be a non-negative integer/);
        }
        for (const badLimit of [0, -1, 1.5, 1001]) {
          await expect(
            ctx.t.mutation(
              internal.content.moderationQueue.purgeModerationTasks,
              { maxAgeMs: 0, limit: badLimit },
            ),
          ).rejects.toThrow(/limit must be an integer in \[1, 1000\]/);
        }
        await expect(
          ctx.t.mutation(
            internal.content.moderationQueue.purgeModerationTasks,
            { maxAgeMs: 0 },
          ),
        ).resolves.toEqual({ deleted: 0 });

        const base = 4_000_000_000_000;
        vi.setSystemTime(base);
        const oldTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: "not-an-id",
          status: "clean",
          texts: [],
        });
        vi.setSystemTime(base + 5);
        await expect(
          ctx.t.mutation(
            internal.content.moderationQueue.purgeModerationTasks,
            { maxAgeMs: 5 },
          ),
        ).resolves.toEqual({ deleted: 0 });
        await expect(
          ctx.t.mutation(
            internal.content.moderationQueue.purgeModerationTasks,
            { maxAgeMs: 4 },
          ),
        ).resolves.toEqual({ deleted: 1 });
        expect(
          await ctx.t.run((c) => c.db.get("moderationTasks", oldTask)),
        ).toBeNull();

        vi.setSystemTime(base + 1000);
        await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: "not-an-id",
          status: "clean",
          texts: [],
        });
        await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: "not-an-id",
          status: "clean",
          texts: [],
        });
        const keepPending = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "catalogResource",
          targetId: "not-an-id",
          status: "pending",
          texts: ["keep"],
        });
        vi.setSystemTime(base + 1005);
        await expect(
          ctx.t.mutation(
            internal.content.moderationQueue.purgeModerationTasks,
            { maxAgeMs: 0, limit: 1 },
          ),
        ).resolves.toEqual({ deleted: 1 });
        await expect(
          ctx.t.mutation(
            internal.content.moderationQueue.purgeModerationTasks,
            { maxAgeMs: 0 },
          ),
        ).resolves.toEqual({ deleted: 1 });
        const remaining = await ctx.t.run((c) =>
          c.db.query("moderationTasks").collect(),
        );
        expect(remaining.map((task) => task._id)).toEqual([keepPending]);
      },
    );
  });

  test("purgeModerationTasks clears matching target task refs for all target types", async () => {
    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const org = await setupModerationOrg(ctx, "Purge Refs Org");
        vi.setSystemTime(4_000_000_000_000);

        const sentinelTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "eventType",
          targetId: "not-an-id",
          status: "superseded",
          texts: [],
        });
        const specs = [
          {
            targetType: "eventType" as const,
            create: () =>
              insertEventTypeDoc(ctx, org, { moderationStatus: "failed" }),
            invalidType: "eventType" as const,
            remove: (id: string) =>
              ctx.t.run((c) =>
                c.db.delete("eventTypes", id as Id<"eventTypes">),
              ),
          },
          {
            targetType: "catalogResource" as const,
            create: () =>
              insertResourceDoc(ctx, org, { moderationStatus: "failed" }),
            invalidType: "catalogResource" as const,
            remove: (id: string) =>
              ctx.t.run((c) =>
                c.db.delete("catalogResources", id as Id<"catalogResources">),
              ),
          },
          {
            targetType: "catalogMaterial" as const,
            create: () =>
              insertMaterialDoc(ctx, org, { moderationStatus: "failed" }),
            invalidType: "catalogMaterial" as const,
            remove: (id: string) =>
              ctx.t.run((c) =>
                c.db.delete("catalogMaterials", id as Id<"catalogMaterials">),
              ),
          },
          {
            targetType: "booking" as const,
            create: () =>
              insertBookingDoc(ctx, org, { moderationStatus: "failed" }),
            invalidType: "booking" as const,
            remove: (id: string) =>
              ctx.t.run((c) => c.db.delete("bookings", id as Id<"bookings">)),
          },
        ];
        const setTaskRef = async (
          targetType: string,
          targetId: string,
          taskId: Id<"moderationTasks"> | undefined,
        ) => {
          await ctx.t.run(async (c) => {
            switch (targetType) {
              case "eventType":
                await c.db.patch("eventTypes", targetId as Id<"eventTypes">, {
                  moderationTaskId: taskId,
                });
                break;
              case "catalogResource":
                await c.db.patch(
                  "catalogResources",
                  targetId as Id<"catalogResources">,
                  { moderationTaskId: taskId },
                );
                break;
              case "catalogMaterial":
                await c.db.patch(
                  "catalogMaterials",
                  targetId as Id<"catalogMaterials">,
                  { moderationTaskId: taskId },
                );
                break;
              case "booking":
                await c.db.patch("bookings", targetId as Id<"bookings">, {
                  moderationTaskId: taskId,
                });
                break;
              default:
                break;
            }
          });
        };
        const getTaskRef = async (targetType: string, targetId: string) =>
          await ctx.t.run(async (c) => {
            switch (targetType) {
              case "eventType":
                return (
                  await c.db.get("eventTypes", targetId as Id<"eventTypes">)
                )?.moderationTaskId;
              case "catalogResource":
                return (
                  await c.db.get(
                    "catalogResources",
                    targetId as Id<"catalogResources">,
                  )
                )?.moderationTaskId;
              case "catalogMaterial":
                return (
                  await c.db.get(
                    "catalogMaterials",
                    targetId as Id<"catalogMaterials">,
                  )
                )?.moderationTaskId;
              case "booking":
                return (await c.db.get("bookings", targetId as Id<"bookings">))
                  ?.moderationTaskId;
              default:
                return undefined;
            }
          });

        const matching: Array<{
          targetType: string;
          targetId: string;
          taskId: Id<"moderationTasks">;
        }> = [];
        const mismatched: Array<{ targetType: string; targetId: string }> = [];
        const terminalStatuses = [
          "clean",
          "flagged",
          "failed",
          "superseded",
        ] as const;
        let statusIndex = 0;
        let expectedDeleted = 1;
        for (const spec of specs) {
          const matchTarget = await spec.create();
          const matchTask = await insertTaskDoc(ctx, {
            organizationId: org,
            targetType: spec.invalidType,
            targetId: matchTarget,
            status: terminalStatuses[statusIndex % terminalStatuses.length],
            texts: [],
          });
          statusIndex += 1;
          expectedDeleted += 1;
          await setTaskRef(spec.targetType, matchTarget, matchTask);
          matching.push({
            targetType: spec.targetType,
            targetId: matchTarget,
            taskId: matchTask,
          });

          const mismatchTarget = await spec.create();
          const mismatchTask = await insertTaskDoc(ctx, {
            organizationId: org,
            targetType: spec.invalidType,
            targetId: mismatchTarget,
            status: "clean",
            texts: [],
          });
          expectedDeleted += 1;
          await setTaskRef(spec.targetType, mismatchTarget, sentinelTask);
          await ctx.t.run((c) =>
            c.db.patch("moderationTasks", mismatchTask, {
              categories: "keep mismatch",
            }),
          );
          mismatched.push({
            targetType: spec.targetType,
            targetId: mismatchTarget,
          });

          await insertTaskDoc(ctx, {
            organizationId: org,
            targetType: spec.invalidType,
            targetId: "not-an-id",
            status: "clean",
            texts: [],
          });
          expectedDeleted += 1;

          const deletedTarget = await spec.create();
          await spec.remove(deletedTarget);
          await insertTaskDoc(ctx, {
            organizationId: org,
            targetType: spec.invalidType,
            targetId: deletedTarget,
            status: "clean",
            texts: [],
          });
          expectedDeleted += 1;
        }

        vi.setSystemTime(Date.now() + 10);
        const purged = await ctx.t.mutation(
          internal.content.moderationQueue.purgeModerationTasks,
          { maxAgeMs: 0, limit: 1000 },
        );
        expect(purged).toEqual({ deleted: expectedDeleted });
        for (const entry of matching) {
          expect(await getTaskRef(entry.targetType, entry.targetId)).toBeNull();
        }
        for (const entry of mismatched) {
          expect(await getTaskRef(entry.targetType, entry.targetId)).toBe(
            sentinelTask,
          );
        }
        expect(
          await ctx.t.run((c) => c.db.query("moderationTasks").collect()),
        ).toEqual([]);
      },
    );
  });
});

async function applyModerationResultDirect(
  ctx: Ctx,
  taskId: Id<"moderationTasks">,
  flagged: boolean,
  categories = "",
): Promise<{ applied: boolean }> {
  const now = Date.now() + 1_000_000;
  const claim = await ctx.t.mutation(
    internal.content.moderationQueue.claimModerationTask,
    { taskId, now, leaseMs: 60_000 },
  );
  if (!claim.claimed) throw new Error("Unable to claim moderation task");
  return await ctx.t.mutation(
    internal.content.moderationQueue.applyModerationTaskResult,
    { taskId, flagged, categories, leaseUntil: claim.leaseUntil },
  );
}

async function insertPaidBookingForInbox(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    participantProfileId: Id<"userProfile">;
    title: string;
    status?: Doc<"bookings">["status"];
    totalCents?: number;
    totalPaidCents?: number;
    assignedStaffProfileId?: Id<"userProfile">;
  },
): Promise<Id<"bookings">> {
  return await ctx.t.run((c) =>
    c.db.insert("bookings", {
      organizationId: args.organizationId,
      kind: "service_job",
      participantProfileId: args.participantProfileId,
      ...(args.assignedStaffProfileId
        ? { assignedStaffProfileId: args.assignedStaffProfileId }
        : {}),
      title: args.title,
      description: "Inbox fixture booking",
      notes: "",
      status: args.status ?? "pending",
      totalCents: args.totalCents ?? 10_000,
      totalPaidCents: args.totalPaidCents ?? 0,
      stockAllocated: false,
    }),
  );
}

async function insertBookingLineForInbox(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
    startsAt: number;
    endsAt?: number;
    itemId?: string;
  },
): Promise<Id<"bookingLines">> {
  return await ctx.t.run((c) =>
    c.db.insert("bookingLines", {
      organizationId: args.organizationId,
      bookingId: args.bookingId,
      itemId: args.itemId ?? "laser",
      description: "Inbox fixture line",
      startsAt: args.startsAt,
      endsAt: args.endsAt ?? args.startsAt + 3_600_000,
      quantity: 60,
      setupFeeCents: 0,
      timeCostCents: 10_000,
      materialCostCents: 0,
      lineTotalCents: 10_000,
      rateCents: 10_000,
      unitName: "minute",
      durationMinutes: 60,
    }),
  );
}

async function insertOccurrenceForInbox(
  ctx: Ctx,
  args: {
    organizationId: Id<"organizations">;
    startsAt: number;
    endsAt?: number;
    status?: "scheduled" | "cancelled" | "completed";
  },
): Promise<{
  eventTypeId: Id<"eventTypes">;
  occurrenceId: Id<"occurrences">;
}> {
  return await ctx.t.run(async (c) => {
    const eventTypeId = await c.db.insert("eventTypes", {
      organizationId: args.organizationId,
      name: "Inbox Fixture Event",
      slug: "inbox-fixture-event",
      description: "fixture",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      visibility: "public",
      status: "active",
    });
    const seriesId = await c.db.insert("eventSeries", {
      organizationId: args.organizationId,
      eventTypeId,
      firstStartTime: args.startsAt,
      firstEndTime: args.endsAt ?? args.startsAt + 3_600_000,
      status: "active",
    });
    const occurrenceId = await c.db.insert("occurrences", {
      organizationId: args.organizationId,
      eventSeriesId: seriesId,
      eventTypeId,
      startsAt: args.startsAt,
      endsAt: args.endsAt ?? args.startsAt + 3_600_000,
      capacity: 5,
      registeredCount: 0,
      status: args.status ?? "scheduled",
      resourceIds: [],
      materialIds: [],
    });
    return { eventTypeId, occurrenceId };
  });
}

async function insertTargetVisibilityFixture(
  ctx: Ctx,
  organizationId: Id<"organizations">,
  args: {
    startsAt: number;
    endsAt: number;
    moderationStatus: "pending" | "clean" | "flagged" | "failed";
    moderationTaskId?: Id<"moderationTasks">;
    participantProfileId: Id<"userProfile">;
    itemId?: string;
  },
): Promise<{ bookingId: Id<"bookings">; lineId: Id<"bookingLines"> }> {
  return await ctx.t.run(async (c) => {
    const bookingId = await c.db.insert("bookings", {
      organizationId,
      kind: "service_job",
      participantProfileId: args.participantProfileId,
      title: "Visibility Calendar Booking",
      description: "fixture",
      notes: "",
      status: "approved",
      totalCents: 10_000,
      totalPaidCents: 0,
      stockAllocated: false,
      moderationStatus: args.moderationStatus,
      ...(args.moderationTaskId !== undefined
        ? { moderationTaskId: args.moderationTaskId }
        : {}),
    });
    const lineId = await c.db.insert("bookingLines", {
      organizationId,
      bookingId,
      itemId: args.itemId ?? "laser",
      description: "Visibility line",
      startsAt: args.startsAt,
      endsAt: args.endsAt,
      quantity: 60,
      setupFeeCents: 0,
      timeCostCents: 10_000,
      materialCostCents: 0,
      lineTotalCents: 10_000,
      rateCents: 10_000,
      unitName: "minute",
      durationMinutes: 60,
    });
    return { bookingId, lineId };
  });
}

describe("admin files queue hardening", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("listModeratableFiles handles missing/suspended uploaders, platform admin, unknown names and sorting", async () => {
    const ctx = await setupUsers();
    const orgA = await createOrg(ctx, "Admin Files Org A");
    const orgB = await createOrg(ctx, "Admin Files Org B");
    const staffA = await createExtraUser(
      ctx,
      "admin-files-staff-a",
      "Files Staff A",
      "files-staff-a@example.test",
    );
    await addMembership(ctx, orgA, staffA.id, "staff");
    const staffB = await createExtraUser(
      ctx,
      "admin-files-staff-b",
      "Files Staff B",
      "files-staff-b@example.test",
    );
    await addMembership(ctx, orgB, staffB.id, "staff");
    const aeraId = await profileIdBySubject(ctx.t, "2");
    await addMembership(ctx, orgA, aeraId, "member");
    const uploaderA = await createExtraUser(
      ctx,
      "admin-files-uploader-a",
      "Uploader A",
      "uploader-a@example.test",
    );
    await addMembership(ctx, orgA, uploaderA.id, "member");
    await addMembership(ctx, orgB, uploaderA.id, "member");
    const uploaderB = await createExtraUser(
      ctx,
      "admin-files-uploader-b",
      "Uploader B",
      "uploader-b@example.test",
    );
    await addMembership(ctx, orgB, uploaderB.id, "member");
    const suspendedUploader = await createExtraUser(
      ctx,
      "admin-files-suspended",
      "Suspended Uploader",
      "suspended-uploader@example.test",
      { accountStatus: "suspended" },
    );
    await addMembership(ctx, orgA, suspendedUploader.id, "member");
    const deletedUploader = await createExtraUser(
      ctx,
      "admin-files-deleted",
      "Deleted Uploader",
      "deleted-uploader@example.test",
    );

    const taggedOrgA = await insertFileRecord(ctx, {
      uploadedBy: deletedUploader.id,
      organizationId: orgA,
      originalName: "tagged-a.png",
      moderationStatus: "pending",
    });
    await ctx.t.run((c) => c.db.delete("userProfile", deletedUploader.id));
    const taggedOrgB = await insertFileRecord(ctx, {
      uploadedBy: uploaderB.id,
      organizationId: orgB,
      originalName: "tagged-b.png",
      moderationStatus: "pending",
    });
    const missingUploader = await insertFileRecord(ctx, {
      uploadedBy: deletedUploader.id,
      originalName: "missing-uploader.png",
      moderationStatus: "flagged",
      status: "flagged",
    });
    const suspendedFile = await insertFileRecord(ctx, {
      uploadedBy: suspendedUploader.id,
      originalName: "suspended.png",
      moderationStatus: "pending",
    });
    const untaggedA = await insertFileRecord(ctx, {
      uploadedBy: uploaderA.id,
      originalName: "untagged-a.png",
      moderationStatus: "flagged",
      status: "flagged",
    });
    const untaggedB = await insertFileRecord(ctx, {
      uploadedBy: uploaderB.id,
      originalName: "untagged-b.png",
      moderationStatus: "pending",
    });
    const oddFlagged = await insertFileRecord(ctx, {
      uploadedBy: uploaderA.id,
      originalName: "odd-flagged.png",
      status: "flagged",
      moderationStatus: "clean",
    });

    const staffRows = await staffA.t.query(
      api.filesGateway.admin.listModeratableFiles,
      { organizationId: orgA },
    );
    const staffIds = staffRows.map((row) => row.fileId);
    expect(staffIds).toContain(taggedOrgA.fileId);
    expect(staffIds).toContain(untaggedA.fileId);
    expect(staffIds).toContain(oddFlagged.fileId);
    expect(staffIds).not.toContain(taggedOrgB.fileId);
    expect(staffIds).not.toContain(missingUploader.fileId);
    expect(staffIds).not.toContain(suspendedFile.fileId);
    expect(staffIds).not.toContain(untaggedB.fileId);
    const unknownRow = requireRow(
      staffRows.find((row) => row.fileId === taggedOrgA.fileId),
      "unknown uploader row",
    );
    expect(unknownRow).toMatchObject({
      originalName: "tagged-a.png",
      uploadedByName: "Unknown uploader",
      organizationId: orgA,
    });
    expect(unknownRow).not.toHaveProperty("storageId");
    for (let i = 1; i < staffRows.length; i += 1) {
      expect(
        (staffRows[i - 1]?.createdAt ?? 0) >= (staffRows[i]?.createdAt ?? 0),
      ).toBe(true);
    }

    const flaggedRows = await staffA.t.query(
      api.filesGateway.admin.listModeratableFiles,
      { organizationId: orgA, status: "flagged" },
    );
    expect(flaggedRows.map((row) => row.fileId)).toEqual(
      expect.arrayContaining([untaggedA.fileId, oddFlagged.fileId]),
    );
    expect(flaggedRows.map((row) => row.fileId)).not.toContain(
      taggedOrgA.fileId,
    );
    const cleanFlaggedRows = await staffA.t.query(
      api.filesGateway.admin.listModeratableFiles,
      {
        organizationId: orgA,
        status: "flagged",
        moderationStatus: "clean",
      },
    );
    expect(cleanFlaggedRows.map((row) => row.fileId)).toEqual([
      oddFlagged.fileId,
    ]);
    const pendingRows = await staffA.t.query(
      api.filesGateway.admin.listModeratableFiles,
      { organizationId: orgA, moderationStatus: "pending" },
    );
    expect(pendingRows.map((row) => row.fileId)).toEqual([taggedOrgA.fileId]);
    const limitedRows = await staffA.t.query(
      api.filesGateway.admin.listModeratableFiles,
      { organizationId: orgA, limit: 1 },
    );
    expect(limitedRows).toHaveLength(1);

    const adminRows = await ctx.tAera.query(
      api.filesGateway.admin.listModeratableFiles,
      { organizationId: orgA },
    );
    const adminIds = adminRows.map((row) => row.fileId);
    expect(adminIds).toContain(untaggedB.fileId);
    expect(adminIds).toContain(taggedOrgA.fileId);
    expect(adminIds).not.toContain(missingUploader.fileId);
    expect(adminIds).not.toContain(suspendedFile.fileId);
    expect(adminIds).not.toContain(taggedOrgB.fileId);

    const staffBRows = await staffB.t.query(
      api.filesGateway.admin.listModeratableFiles,
      { organizationId: orgB },
    );
    const staffBIds = staffBRows.map((row) => row.fileId);
    expect(staffBIds).toContain(taggedOrgB.fileId);
    expect(staffBIds).toContain(untaggedB.fileId);
    expect(staffBIds).not.toContain(untaggedA.fileId);
    expect(staffBIds).not.toContain(taggedOrgA.fileId);

    for (const badLimit of [0, -1, 1.5, 101]) {
      await expect(
        staffA.t.query(api.filesGateway.admin.listModeratableFiles, {
          organizationId: orgA,
          limit: badLimit,
        }),
      ).rejects.toThrow(/limit/);
    }
    await expect(
      staffA.t.mutation(api.filesGateway.admin.retryFileModeration, {
        organizationId: orgA,
        fileId: taggedOrgB.fileId,
      }),
    ).rejects.toThrow(/File not found in this organization/);
  });

  test("retryFileModeration rate limit bucket caps repeated staff retries", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Admin Files Rate Org");
    vi.useFakeTimers();
    const file = await insertFileRecord(ctx, {
      uploadedBy: ctx.makerId,
      organizationId: org,
      moderationStatus: "failed",
      moderationCategories: "moderation-unavailable",
    });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(
        ctx.tMaker.mutation(api.filesGateway.admin.retryFileModeration, {
          organizationId: org,
          fileId: file.fileId,
        }),
      ).resolves.toEqual({ fileId: file.fileId, scheduled: true });
    }
    await expect(
      ctx.tMaker.mutation(api.filesGateway.admin.retryFileModeration, {
        organizationId: org,
        fileId: file.fileId,
      }),
    ).rejects.toThrow(/RateLimited|rate limit/i);
  });
});

describe("admin inbox subsystem coverage", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("decisions, moneyToVerify, approvals and expiringIntents join bounds and fallbacks", async () => {
    const ctx = await setupUsers();
    const orgA = await createOrg(ctx, "Inbox Coverage Org A");
    const orgB = await createOrg(ctx, "Inbox Coverage Org B");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await addMembership(ctx, orgA, harleyId, "member");
    const staff = await createExtraUser(
      ctx,
      "inbox-coverage-staff",
      "Inbox Coverage Staff",
      "inbox-staff@example.test",
    );
    await addMembership(ctx, orgA, staff.id, "staff");
    const eve = await createExtraUser(
      ctx,
      "inbox-coverage-eve",
      "Inbox Eve",
      "inbox-eve@example.test",
    );
    await addMembership(ctx, orgA, eve.id, "member");
    const orphanParticipant = await createExtraUser(
      ctx,
      "inbox-orphan-participant",
      "Orphan Participant",
      "orphan-participant@example.test",
    );
    const orphanBooking = await insertPaidBookingForInbox(ctx, {
      organizationId: orgA,
      participantProfileId: orphanParticipant.id,
      title: "Orphan Participant Decision",
    });
    await ctx.t.run((c) => c.db.delete("userProfile", orphanParticipant.id));
    const decisions = await staff.t.query(api.admin.inbox.getStaffInbox, {
      organizationId: orgA,
    });
    expect(
      decisions.decisions.find((row) => row.bookingId === orphanBooking),
    ).toMatchObject({
      title: "Orphan Participant Decision",
      participantName: "Unknown",
    });

    const moneyBooking = await insertPaidBookingForInbox(ctx, {
      organizationId: orgA,
      participantProfileId: eve.id,
      title: "Inbox Money Booking",
      status: "pending",
    });
    for (let i = 0; i < 27; i += 1) {
      await ctx.t.run((c) =>
        c.db.insert("payments", {
          organizationId: orgA,
          bookingId: moneyBooking,
          kind: "payment",
          amountCents: 1000 + i,
          mode: "gcash",
          reference: `PAY-${String(i).padStart(2, "0")}`,
          status: "unverified",
          proofFileIds: [],
          recordedBy: eve.id,
        }),
      );
    }
    await ctx.t.run((c) =>
      c.db.insert("payments", {
        organizationId: orgA,
        bookingId: moneyBooking,
        kind: "refund",
        amountCents: 500,
        mode: "gcash",
        reference: "REFUND-1",
        status: "unverified",
        proofFileIds: [],
        recordedBy: eve.id,
      }),
    );
    const orgBBookingForPayment = await insertPaidBookingForInbox(ctx, {
      organizationId: orgB,
      participantProfileId: ctx.makerId,
      title: "Other Org Payment Booking",
    });
    await ctx.t.run((c) =>
      c.db.insert("payments", {
        organizationId: orgA,
        bookingId: orgBBookingForPayment,
        kind: "payment",
        amountCents: 5000,
        mode: "cash",
        reference: "CROSS-1",
        status: "unverified",
        proofFileIds: [],
        recordedBy: eve.id,
      }),
    );
    const deletedBooking = await insertPaidBookingForInbox(ctx, {
      organizationId: orgA,
      participantProfileId: eve.id,
      title: "Deleted Booking Payment",
    });
    await ctx.t.run((c) => c.db.delete("bookings", deletedBooking));
    await ctx.t.run((c) =>
      c.db.insert("payments", {
        organizationId: orgA,
        bookingId: deletedBooking,
        kind: "payment",
        amountCents: 5000,
        mode: "cash",
        reference: "DELETED-1",
        status: "unverified",
        proofFileIds: [],
        recordedBy: eve.id,
      }),
    );

    const now = Date.now();
    const orgAOccurrence = await insertOccurrenceForInbox(ctx, {
      organizationId: orgA,
      startsAt: now + 3_600_000,
    });
    const orgBOccurrence = await insertOccurrenceForInbox(ctx, {
      organizationId: orgB,
      startsAt: now + 4_600_000,
    });
    await ctx.t.run(async (c) => {
      await c.db.insert("registrations", {
        organizationId: orgA,
        occurrenceId: orgAOccurrence.occurrenceId,
        eventTypeId: orgAOccurrence.eventTypeId,
        participantProfileId: eve.id,
        status: "pendingApproval",
      });
      await c.db.insert("registrations", {
        organizationId: orgA,
        occurrenceId: orgBOccurrence.occurrenceId,
        eventTypeId: orgBOccurrence.eventTypeId,
        participantProfileId: eve.id,
        status: "pendingApproval",
      });
    });
    const expiredIntent = await ctx.t.run((c) =>
      c.db.insert("paymentIntents", {
        organizationId: orgA,
        bookingId: moneyBooking,
        provider: "stub",
        amountCents: 5000,
        status: "requiresAction",
        createdBy: eve.id,
        expiresAt: now - 60_000,
      }),
    );
    const boundaryIntent = await ctx.t.run((c) =>
      c.db.insert("paymentIntents", {
        organizationId: orgA,
        bookingId: moneyBooking,
        provider: "stub",
        amountCents: 5000,
        status: "requiresAction",
        createdBy: eve.id,
        expiresAt: now + 10 * 60_000,
      }),
    );
    const crossOrgIntent = await ctx.t.run((c) =>
      c.db.insert("paymentIntents", {
        organizationId: orgA,
        bookingId: orgBBookingForPayment,
        provider: "stub",
        amountCents: 5000,
        status: "requiresAction",
        createdBy: eve.id,
        expiresAt: now + 60_000,
      }),
    );
    const futureIntent = await ctx.t.run((c) =>
      c.db.insert("paymentIntents", {
        organizationId: orgA,
        bookingId: moneyBooking,
        provider: "stub",
        amountCents: 5000,
        status: "requiresAction",
        createdBy: eve.id,
        expiresAt: now + 11 * 60_000,
      }),
    );
    const succeededIntent = await ctx.t.run((c) =>
      c.db.insert("paymentIntents", {
        organizationId: orgA,
        bookingId: moneyBooking,
        provider: "stub",
        amountCents: 5000,
        status: "succeeded",
        createdBy: eve.id,
        expiresAt: now + 30_000,
      }),
    );
    const orgBIntent = await ctx.t.run((c) =>
      c.db.insert("paymentIntents", {
        organizationId: orgB,
        bookingId: orgBBookingForPayment,
        provider: "stub",
        amountCents: 5000,
        status: "requiresAction",
        createdBy: ctx.makerId,
        expiresAt: now,
      }),
    );
    void futureIntent;
    void succeededIntent;
    void orgBIntent;

    const inbox = await staff.t.query(api.admin.inbox.getStaffInbox, {
      organizationId: orgA,
    });
    expect(inbox.decisions.length).toBeLessThanOrEqual(25);
    // The bounded 25-row index window includes the two newest invalid joins,
    // which are skipped by the org/booking join guard.
    expect(inbox.moneyToVerify).toHaveLength(23);
    expect(inbox.moneyToVerify[0]).toMatchObject({
      reference: "PAY-26",
      bookingId: moneyBooking,
      participantName: "Inbox Eve",
      kind: "payment",
    });
    expect(inbox.moneyToVerify[22]).toMatchObject({ reference: "PAY-04" });
    const refs = inbox.moneyToVerify.map((row) => row.reference);
    expect(refs).not.toContain("REFUND-1");
    expect(refs).not.toContain("CROSS-1");
    expect(refs).not.toContain("DELETED-1");

    expect(inbox.pendingApprovals).toHaveLength(2);
    const crossApproval = requireRow(
      inbox.pendingApprovals.find(
        (row) => row.occurrenceId === orgBOccurrence.occurrenceId,
      ),
      "cross org approval",
    );
    expect(crossApproval).toMatchObject({
      eventTypeName: "Unknown event",
      occurrenceStatus: null,
      occurrenceStartsAt: null,
      eventTypeStatus: null,
    });
    const normalApproval = requireRow(
      inbox.pendingApprovals.find(
        (row) => row.occurrenceId === orgAOccurrence.occurrenceId,
      ),
      "normal approval",
    );
    expect(normalApproval).toMatchObject({
      eventTypeName: "Inbox Fixture Event",
      occurrenceStatus: "scheduled",
      occurrenceStartsAt: now + 3_600_000,
      eventTypeStatus: "active",
    });

    const intentIds = inbox.expiringIntents.map((row) => row.intentId);
    expect(intentIds).toContain(expiredIntent);
    expect(intentIds).toContain(boundaryIntent);
    expect(intentIds).toContain(crossOrgIntent);
    expect(intentIds).not.toContain(futureIntent);
    expect(intentIds).not.toContain(succeededIntent);
    expect(intentIds).not.toContain(orgBIntent);
    expect(inbox.expiringIntents[0]?.intentId).toBe(expiredIntent);
    const crossIntent = requireRow(
      inbox.expiringIntents.find((row) => row.intentId === crossOrgIntent),
      "cross intent",
    );
    expect(crossIntent.bookingTitle).toBe("Unknown booking");
    const expiries = inbox.expiringIntents.map((row) => row.expiresAt);
    expect(expiries).toEqual([...expiries].sort((a, b) => a - b));

    const orgBInbox = await ctx.tMaker.query(api.admin.inbox.getStaffInbox, {
      organizationId: orgB,
    });
    expect(orgBInbox.expiringIntents.map((row) => row.intentId)).toEqual([
      orgBIntent,
    ]);
  });

  test("delivery failures filter dead letters, nullable errors and org isolation", async () => {
    const ctx = await setupUsers();
    const orgA = await createOrg(ctx, "Inbox Delivery Org A");
    const orgB = await createOrg(ctx, "Inbox Delivery Org B");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await addMembership(ctx, orgA, harleyId, "member");
    const staff = await createExtraUser(
      ctx,
      "inbox-delivery-staff",
      "Delivery Staff",
      "delivery-staff@example.test",
    );
    await addMembership(ctx, orgA, staff.id, "staff");
    const eve = await createExtraUser(
      ctx,
      "inbox-delivery-eve",
      "Delivery Eve",
      "delivery-eve@example.test",
    );
    const now = Date.now();

    const insertEvent = async (args: {
      organizationId: Id<"organizations">;
      eventType: string;
      consumedAt: number;
      attempts: number;
      lastError?: string;
      deadLetteredAt?: number;
    }) =>
      await ctx.t.run((c) =>
        c.db.insert("domainEvents", {
          organizationId: args.organizationId,
          aggregateType: "booking",
          aggregateId: args.eventType,
          eventType: args.eventType,
          payload: "{}",
          consumedAt: args.consumedAt,
          attempts: args.attempts,
          ...(args.lastError !== undefined
            ? { lastError: args.lastError }
            : {}),
          ...(args.deadLetteredAt !== undefined
            ? { deadLetteredAt: args.deadLetteredAt }
            : {}),
        }),
      );
    const explicitZero = await insertEvent({
      organizationId: orgA,
      eventType: "ev.explicitZero",
      consumedAt: 0,
      attempts: 1,
      deadLetteredAt: now,
    });
    const legacyDead = await insertEvent({
      organizationId: orgA,
      eventType: "ev.legacy",
      consumedAt: now,
      attempts: 5,
      lastError: "smtp down",
    });
    const explicitWithError = await insertEvent({
      organizationId: orgA,
      eventType: "ev.explicitError",
      consumedAt: now,
      attempts: 5,
      lastError: "boom",
      deadLetteredAt: now,
    });
    await insertEvent({
      organizationId: orgA,
      eventType: "ev.zeroNoMarker",
      consumedAt: 0,
      attempts: 5,
      lastError: "x",
    });
    await insertEvent({
      organizationId: orgA,
      eventType: "ev.noError",
      consumedAt: now,
      attempts: 5,
    });
    await insertEvent({
      organizationId: orgA,
      eventType: "ev.fourAttempts",
      consumedAt: now,
      attempts: 4,
      lastError: "x",
    });
    await insertEvent({
      organizationId: orgA,
      eventType: "ev.ok",
      consumedAt: now,
      attempts: 1,
    });
    const orgBEvent = await insertEvent({
      organizationId: orgB,
      eventType: "ev.otherOrg",
      consumedAt: now,
      attempts: 5,
      lastError: "other",
      deadLetteredAt: now,
    });

    const endpointA = await ctx.t.run((c) =>
      c.db.insert("webhookEndpoints", {
        organizationId: orgA,
        url: "https://example.com/hook",
        secret: "s".repeat(32),
        active: true,
        events: ["booking.created"],
      }),
    );
    const endpointB = await ctx.t.run((c) =>
      c.db.insert("webhookEndpoints", {
        organizationId: orgB,
        url: "https://example.com/hook-b",
        secret: "t".repeat(32),
        active: true,
        events: ["booking.created"],
      }),
    );
    const insertDelivery = async (args: {
      organizationId: Id<"organizations">;
      endpointId: Id<"webhookEndpoints">;
      eventId: string;
      status: "pending" | "delivered" | "failed" | "deadLetter";
      lastError?: string;
    }) =>
      await ctx.t.run((c) =>
        c.db.insert("webhookDeliveries", {
          organizationId: args.organizationId,
          endpointId: args.endpointId,
          eventId: args.eventId,
          eventType: "booking.created",
          payload: "{}",
          status: args.status,
          attempts: 2,
          nextAttemptAt: now,
          ...(args.lastError !== undefined
            ? { lastError: args.lastError }
            : {}),
        }),
      );
    const webhookFailed = await insertDelivery({
      organizationId: orgA,
      endpointId: endpointA,
      eventId: "wh-failed",
      status: "failed",
    });
    const webhookDead = await insertDelivery({
      organizationId: orgA,
      endpointId: endpointA,
      eventId: "wh-dead",
      status: "deadLetter",
      lastError: "dead hook",
    });
    await insertDelivery({
      organizationId: orgA,
      endpointId: endpointA,
      eventId: "wh-ok",
      status: "delivered",
    });
    await insertDelivery({
      organizationId: orgA,
      endpointId: endpointA,
      eventId: "wh-pending",
      status: "pending",
    });
    const webhookOrgB = await insertDelivery({
      organizationId: orgB,
      endpointId: endpointB,
      eventId: "wh-other",
      status: "failed",
      lastError: "other",
    });

    const insertNotification = async (args: {
      organizationId: Id<"organizations">;
      status: "deadLetter" | "sent";
      idempotencyKey: string;
      lastError?: string;
    }) =>
      await ctx.t.run((c) =>
        c.db.insert("notifications", {
          organizationId: args.organizationId,
          recipientProfileId: eve.id,
          channel: "email",
          templateKey: "booking.created",
          eventType: "booking.created",
          subject: "Subject",
          body: "Body",
          payload: "{}",
          status: args.status,
          idempotencyKey: args.idempotencyKey,
          fireAt: now,
          nextAttemptAt: now,
          attempts: 5,
          ...(args.lastError !== undefined
            ? { lastError: args.lastError }
            : {}),
        }),
      );
    const notificationDead = await insertNotification({
      organizationId: orgA,
      status: "deadLetter",
      idempotencyKey: "notif-dead-null",
    });
    const notificationDeadError = await insertNotification({
      organizationId: orgA,
      status: "deadLetter",
      idempotencyKey: "notif-dead-error",
      lastError: "bounce",
    });
    await insertNotification({
      organizationId: orgA,
      status: "sent",
      idempotencyKey: "notif-sent",
    });

    const inbox = await staff.t.query(api.admin.inbox.getStaffInbox, {
      organizationId: orgA,
    });
    const events = inbox.deliveryFailures.domainEvents;
    // Marker-only row (deadLetteredAt set, consumedAt 0) is malformed/still
    // pending under the shared predicate, so it is not a dead letter here
    // (and cannot be requeued either).
    expect(events.count).toBe(2);
    expect(events.recent.map((row) => row.eventId)).toEqual(
      expect.arrayContaining([legacyDead, explicitWithError]),
    );
    expect(events.recent.map((row) => row.eventId)).not.toContain(orgBEvent);
    expect(events.recent.map((row) => row.eventId)).not.toContain(explicitZero);
    expect(
      events.recent.find((row) => row.eventId === legacyDead)?.lastError,
    ).toBe("smtp down");
    const webhooks = inbox.deliveryFailures.webhooks;
    expect(webhooks.count).toBe(2);
    expect(webhooks.recent.map((row) => row.deliveryId)).toEqual(
      expect.arrayContaining([webhookFailed, webhookDead]),
    );
    expect(webhooks.recent.map((row) => row.deliveryId)).not.toContain(
      webhookOrgB,
    );
    expect(
      webhooks.recent.find((row) => row.deliveryId === webhookFailed)
        ?.lastError,
    ).toBeNull();
    expect(
      webhooks.recent.find((row) => row.deliveryId === webhookDead)?.lastError,
    ).toBe("dead hook");
    const notifications = inbox.deliveryFailures.notifications;
    expect(notifications.count).toBe(2);
    expect(notifications.recent.map((row) => row.notificationId)).toEqual(
      expect.arrayContaining([notificationDead, notificationDeadError]),
    );
    expect(
      notifications.recent.find(
        (row) => row.notificationId === notificationDead,
      )?.lastError,
    ).toBeNull();
    expect(
      notifications.recent.find(
        (row) => row.notificationId === notificationDeadError,
      )?.lastError,
    ).toBe("bounce");
    expect(inbox.deliveryFailures.countsCapped).toBe(false);

    const orgBInbox = await ctx.tMaker.query(api.admin.inbox.getStaffInbox, {
      organizationId: orgB,
    });
    expect(orgBInbox.deliveryFailures.domainEvents.count).toBe(1);
    expect(orgBInbox.deliveryFailures.domainEvents.recent[0]?.eventId).toBe(
      orgBEvent,
    );
    expect(orgBInbox.deliveryFailures.webhooks.count).toBe(1);
    expect(orgBInbox.deliveryFailures.notifications.count).toBe(0);
  });

  test("todaySchedule merges windows, skips cancelled/cross-org rows and caps at 25", async () => {
    const ctx = await setupUsers();
    const orgA = await createOrg(ctx, "Inbox Schedule Org A");
    const orgB = await createOrg(ctx, "Inbox Schedule Org B");
    const harleyId = await profileIdBySubject(ctx.t, "1");
    await addMembership(ctx, orgA, harleyId, "member");
    const eve = await createExtraUser(
      ctx,
      "inbox-schedule-eve",
      "Schedule Eve",
      "schedule-eve@example.test",
    );
    await addMembership(ctx, orgA, eve.id, "member");
    const assigned = await createExtraUser(
      ctx,
      "inbox-schedule-assigned",
      "Assigned Staff",
      "assigned-staff@example.test",
    );
    const bounds = zonedDayBounds("Asia/Manila", Date.now());
    const dayStart = bounds.startMs;

    const bookingA = await insertPaidBookingForInbox(ctx, {
      organizationId: orgA,
      participantProfileId: eve.id,
      title: "Merged Window Booking",
      status: "approved",
      totalCents: 15_000,
      totalPaidCents: 5_000,
      assignedStaffProfileId: assigned.id,
    });
    await insertBookingLineForInbox(ctx, {
      organizationId: orgA,
      bookingId: bookingA,
      startsAt: dayStart + 3000,
      endsAt: dayStart + 4000,
    });
    await insertBookingLineForInbox(ctx, {
      organizationId: orgA,
      bookingId: bookingA,
      startsAt: dayStart + 1000,
      endsAt: dayStart + 5000,
    });

    const occurrence = await insertOccurrenceForInbox(ctx, {
      organizationId: orgA,
      startsAt: dayStart + 5000,
      endsAt: dayStart + 6500,
    });
    const occurrenceBooking = await ctx.t.run((c) =>
      c.db.insert("bookings", {
        organizationId: orgA,
        kind: "event",
        eventTypeId: occurrence.eventTypeId,
        occurrenceId: occurrence.occurrenceId,
        participantProfileId: eve.id,
        title: "Occurrence Schedule Booking",
        description: "d",
        notes: "",
        status: "approved",
        totalCents: 20_000,
        totalPaidCents: 10_000,
        stockAllocated: false,
      }),
    );
    const cancelledOccurrence = await insertOccurrenceForInbox(ctx, {
      organizationId: orgA,
      startsAt: dayStart + 7000,
      endsAt: dayStart + 8000,
      status: "cancelled",
    });
    await ctx.t.run((c) =>
      c.db.insert("bookings", {
        organizationId: orgA,
        kind: "event",
        eventTypeId: cancelledOccurrence.eventTypeId,
        occurrenceId: cancelledOccurrence.occurrenceId,
        participantProfileId: eve.id,
        title: "Cancelled Occurrence Booking",
        description: "d",
        notes: "",
        status: "approved",
        totalCents: 1000,
        totalPaidCents: 0,
        stockAllocated: false,
      }),
    );

    const cancelledBooking = await insertPaidBookingForInbox(ctx, {
      organizationId: orgA,
      participantProfileId: eve.id,
      title: "Cancelled Line Booking",
      status: "cancelled",
    });
    await insertBookingLineForInbox(ctx, {
      organizationId: orgA,
      bookingId: cancelledBooking,
      startsAt: dayStart + 1000,
    });
    const rejectedBooking = await insertPaidBookingForInbox(ctx, {
      organizationId: orgA,
      participantProfileId: eve.id,
      title: "Rejected Line Booking",
      status: "rejected",
    });
    await insertBookingLineForInbox(ctx, {
      organizationId: orgA,
      bookingId: rejectedBooking,
      startsAt: dayStart + 1200,
    });
    const crossOrgBooking = await insertPaidBookingForInbox(ctx, {
      organizationId: orgB,
      participantProfileId: eve.id,
      title: "Cross Org Schedule Booking",
    });
    await insertBookingLineForInbox(ctx, {
      organizationId: orgA,
      bookingId: crossOrgBooking,
      startsAt: dayStart + 1500,
    });
    const orphanParticipant = await createExtraUser(
      ctx,
      "inbox-schedule-orphan",
      "Orphan Schedule",
      "orphan-schedule@example.test",
    );
    const orphanBooking = await insertPaidBookingForInbox(ctx, {
      organizationId: orgA,
      participantProfileId: orphanParticipant.id,
      title: "Orphan Schedule Booking",
      status: "approved",
      assignedStaffProfileId: assigned.id,
    });
    await ctx.t.run((c) => c.db.delete("userProfile", orphanParticipant.id));
    await insertBookingLineForInbox(ctx, {
      organizationId: orgA,
      bookingId: orphanBooking,
      startsAt: dayStart + 6000,
    });

    const capBookingIds: Array<Id<"bookings">> = [];
    for (let i = 0; i < 26; i += 1) {
      const bookingId = await insertPaidBookingForInbox(ctx, {
        organizationId: orgA,
        participantProfileId: eve.id,
        title: `Cap Booking ${String(i).padStart(2, "0")}`,
        status: "approved",
      });
      capBookingIds.push(bookingId);
      await insertBookingLineForInbox(ctx, {
        organizationId: orgA,
        bookingId,
        startsAt: dayStart + 20_000 + i * 1000,
        endsAt: dayStart + 20_000 + i * 1000 + 3_600_000,
      });
    }

    const inbox = await ctx.tMaker.query(api.admin.inbox.getStaffInbox, {
      organizationId: orgA,
    });
    const schedule = inbox.todaySchedule;
    expect(schedule.timeZone).toBe("Asia/Manila");
    expect(schedule.dayStart).toBeLessThanOrEqual(Date.now());
    expect(schedule.dayEnd).toBeGreaterThan(Date.now());
    expect(schedule.items).toHaveLength(25);
    expect(schedule.items[0]).toMatchObject({
      bookingId: bookingA,
      title: "Merged Window Booking",
      startsAt: dayStart + 1000,
      endsAt: dayStart + 5000,
      status: "approved",
      totalCents: 15_000,
      totalPaidCents: 5_000,
      participantName: "Schedule Eve",
      assignedStaffProfileId: assigned.id,
      assignedStaffName: "Assigned Staff",
    });
    const occurrenceItem = requireRow(
      schedule.items.find((row) => row.bookingId === occurrenceBooking),
      "occurrence schedule item",
    );
    expect(occurrenceItem).toMatchObject({
      startsAt: dayStart + 5000,
      endsAt: dayStart + 6500,
      title: "Occurrence Schedule Booking",
      assignedStaffProfileId: null,
      assignedStaffName: null,
    });
    const orphanItem = requireRow(
      schedule.items.find((row) => row.bookingId === orphanBooking),
      "orphan schedule item",
    );
    expect(orphanItem.participantName).toBe("Unknown");
    expect(orphanItem.assignedStaffName).toBe("Assigned Staff");
    const titles = schedule.items.map((row) => row.title);
    expect(titles).not.toContain("Cancelled Occurrence Booking");
    expect(titles).not.toContain("Cancelled Line Booking");
    expect(titles).not.toContain("Rejected Line Booking");
    expect(titles).not.toContain("Cross Org Schedule Booking");
    const starts = schedule.items.map((row) => row.startsAt);
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
    expect(schedule.items[schedule.items.length - 1]?.bookingId).toBe(
      capBookingIds[21],
    );
    expect(titles).not.toContain("Cap Booking 22");
  });

  test("filesAttention counts untagged default-org uploads, platform admin visibility and odd status rows", async () => {
    const ctx = await setupUsers();
    const orgA = await createOrg(ctx, "Inbox Files Org A");
    const orgB = await createOrg(ctx, "Inbox Files Org B");
    const staffA = await createExtraUser(
      ctx,
      "inbox-files-staff-a",
      "Files Attention Staff A",
      "files-attention-a@example.test",
    );
    await addMembership(ctx, orgA, staffA.id, "staff");
    const staffB = await createExtraUser(
      ctx,
      "inbox-files-staff-b",
      "Files Attention Staff B",
      "files-attention-b@example.test",
    );
    await addMembership(ctx, orgB, staffB.id, "staff");
    const aeraId = await profileIdBySubject(ctx.t, "2");
    await addMembership(ctx, orgA, aeraId, "member");
    const uploaderA = await createExtraUser(
      ctx,
      "inbox-files-uploader-a",
      "Files Uploader A",
      "files-uploader-a@example.test",
    );
    await addMembership(ctx, orgA, uploaderA.id, "member");
    await addMembership(ctx, orgB, uploaderA.id, "member");
    const uploaderB = await createExtraUser(
      ctx,
      "inbox-files-uploader-b",
      "Files Uploader B",
      "files-uploader-b@example.test",
    );
    await addMembership(ctx, orgB, uploaderB.id, "member");
    const uploaderSuspended = await createExtraUser(
      ctx,
      "inbox-files-suspended",
      "Files Suspended",
      "files-suspended@example.test",
      { accountStatus: "suspended" },
    );
    await addMembership(ctx, orgA, uploaderSuspended.id, "member");
    const uploaderDeleted = await createExtraUser(
      ctx,
      "inbox-files-deleted",
      "Files Deleted",
      "files-deleted@example.test",
    );

    const taggedFlagA = await insertFileRecord(ctx, {
      uploadedBy: uploaderA.id,
      organizationId: orgA,
      originalName: "tagged-flag-a.png",
      status: "flagged",
      moderationStatus: "flagged",
    });
    const taggedPendingA = await insertFileRecord(ctx, {
      uploadedBy: uploaderA.id,
      organizationId: orgA,
      originalName: "tagged-pending-a.png",
      moderationStatus: "pending",
    });
    const taggedFlagB = await insertFileRecord(ctx, {
      uploadedBy: uploaderB.id,
      organizationId: orgB,
      originalName: "tagged-flag-b.png",
      status: "flagged",
      moderationStatus: "flagged",
    });
    const untaggedFlagA = await insertFileRecord(ctx, {
      uploadedBy: uploaderA.id,
      originalName: "untagged-flag-a.png",
      status: "flagged",
      moderationStatus: "flagged",
    });
    const untaggedFlagB = await insertFileRecord(ctx, {
      uploadedBy: uploaderB.id,
      originalName: "untagged-flag-b.png",
      status: "flagged",
      moderationStatus: "flagged",
    });
    const untaggedFlagSuspended = await insertFileRecord(ctx, {
      uploadedBy: uploaderSuspended.id,
      originalName: "untagged-suspended.png",
      status: "flagged",
      moderationStatus: "flagged",
    });
    await ctx.t.run((c) => c.db.delete("userProfile", uploaderDeleted.id));
    const untaggedFlagDeleted = await insertFileRecord(ctx, {
      uploadedBy: uploaderDeleted.id,
      originalName: "untagged-deleted.png",
      status: "flagged",
      moderationStatus: "flagged",
    });
    await insertFileRecord(ctx, {
      uploadedBy: uploaderA.id,
      originalName: "untagged-flag-wrong-mod.png",
      status: "flagged",
      moderationStatus: "clean",
    });
    const untaggedPendingA = await insertFileRecord(ctx, {
      uploadedBy: uploaderA.id,
      originalName: "untagged-pending-a.png",
      moderationStatus: "pending",
    });
    await insertFileRecord(ctx, {
      uploadedBy: uploaderA.id,
      originalName: "untagged-pending-wrong-mod.png",
      status: "pending",
      moderationStatus: "clean",
    });
    await insertFileRecord(ctx, {
      uploadedBy: uploaderSuspended.id,
      originalName: "untagged-pending-suspended.png",
      moderationStatus: "pending",
    });
    const untaggedPendingB = await insertFileRecord(ctx, {
      uploadedBy: uploaderB.id,
      originalName: "untagged-pending-b.png",
      moderationStatus: "pending",
    });

    const staffAInbox = await staffA.t.query(api.admin.inbox.getStaffInbox, {
      organizationId: orgA,
    });
    expect(staffAInbox.filesAttention.flaggedCount).toBe(2);
    expect(staffAInbox.filesAttention.flagged.map((row) => row.fileId)).toEqual(
      expect.arrayContaining([taggedFlagA.fileId, untaggedFlagA.fileId]),
    );
    expect(
      staffAInbox.filesAttention.flagged.map((row) => row.fileId),
    ).not.toContain(untaggedFlagB.fileId);
    expect(
      staffAInbox.filesAttention.flagged.map((row) => row.fileId),
    ).not.toContain(untaggedFlagSuspended.fileId);
    expect(
      staffAInbox.filesAttention.flagged.map((row) => row.fileId),
    ).not.toContain(untaggedFlagDeleted.fileId);
    expect(staffAInbox.filesAttention.pendingCount).toBe(2);
    for (const row of staffAInbox.filesAttention.flagged) {
      expect(row).not.toHaveProperty("storageId");
      expect(typeof row.createdAt).toBe("number");
    }

    const adminInbox = await ctx.tAera.query(api.admin.inbox.getStaffInbox, {
      organizationId: orgA,
    });
    expect(adminInbox.filesAttention.flaggedCount).toBe(3);
    expect(adminInbox.filesAttention.flagged.map((row) => row.fileId)).toEqual(
      expect.arrayContaining([
        taggedFlagA.fileId,
        untaggedFlagA.fileId,
        untaggedFlagB.fileId,
      ]),
    );
    expect(
      adminInbox.filesAttention.flagged.map((row) => row.fileId),
    ).not.toContain(untaggedFlagSuspended.fileId);
    expect(
      adminInbox.filesAttention.flagged.map((row) => row.fileId),
    ).not.toContain(untaggedFlagDeleted.fileId);
    expect(adminInbox.filesAttention.pendingCount).toBe(3);
    void taggedPendingA;
    void taggedFlagB;
    void untaggedPendingA;
    void untaggedPendingB;

    const staffBInbox = await staffB.t.query(api.admin.inbox.getStaffInbox, {
      organizationId: orgB,
    });
    expect(staffBInbox.filesAttention.flaggedCount).toBe(2);
    expect(staffBInbox.filesAttention.flagged.map((row) => row.fileId)).toEqual(
      expect.arrayContaining([taggedFlagB.fileId, untaggedFlagB.fileId]),
    );
    expect(
      staffBInbox.filesAttention.flagged.map((row) => row.fileId),
    ).not.toContain(untaggedFlagA.fileId);
    expect(staffBInbox.filesAttention.pendingCount).toBe(1);
    void untaggedPendingB;
  });
});

const RAW_ENV_KEYS = ["ENABLE_DUMMY_SEEDER", "CONVEX_DEPLOYMENT"] as const;
type RawEnvKey = (typeof RAW_ENV_KEYS)[number];

async function withRawEnv<T>(
  overrides: Partial<Record<RawEnvKey, string | undefined>>,
  fn: () => T | Promise<T>,
): Promise<T> {
  const previous = new Map<RawEnvKey, string | undefined>();
  for (const key of RAW_ENV_KEYS) {
    previous.set(key, process.env[key]);
    const value = overrides[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const key of RAW_ENV_KEYS) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function withSeederEnv<T>(
  env: {
    viteEnv?: string | undefined;
    enabled?: string | undefined;
    deployment?: string | undefined;
  },
  fn: () => T | Promise<T>,
): Promise<T> {
  return await withEnv(
    { VITE_ENV: env.viteEnv },
    async () =>
      await withRawEnv(
        {
          ENABLE_DUMMY_SEEDER: env.enabled,
          CONVEX_DEPLOYMENT: env.deployment,
        },
        fn,
      ),
  );
}

describe("dummy data seeder safety and wipe scope", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("fail-closed env combinations block writes and restore environment", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Seeder Guard Org");
    const bookingId = await insertPaidBookingForInbox(ctx, {
      organizationId: org,
      participantProfileId: ctx.makerId,
      title: "Guard Booking",
    });
    const priorEnabled = process.env.ENABLE_DUMMY_SEEDER;
    const priorDeployment = process.env.CONVEX_DEPLOYMENT;
    const priorVite = process.env.VITE_ENV;

    const cases: Array<{
      env: {
        viteEnv?: string;
        enabled?: string;
        deployment?: string;
      };
      pattern: RegExp;
    }> = [
      { env: {}, pattern: /VITE_ENV.*ENABLE_DUMMY_SEEDER/ },
      {
        env: { viteEnv: "production", enabled: "true" },
        pattern: /VITE_ENV/,
      },
      {
        env: { viteEnv: "preview", enabled: "true", deployment: "prod:acme" },
        pattern: /VITE_ENV.*production/,
      },
      {
        env: { viteEnv: "development" },
        pattern: /ENABLE_DUMMY_SEEDER/,
      },
      {
        env: { viteEnv: "development", enabled: "false" },
        pattern: /ENABLE_DUMMY_SEEDER/,
      },
      {
        env: { viteEnv: "development", enabled: "TRUE" },
        pattern: /ENABLE_DUMMY_SEEDER/,
      },
      {
        env: { viteEnv: "development", enabled: "true " },
        pattern: /ENABLE_DUMMY_SEEDER/,
      },
      {
        env: {
          viteEnv: "development",
          enabled: "true",
          deployment: "prod:acme",
        },
        pattern: /production/,
      },
      {
        env: {
          viteEnv: "preview",
          enabled: "false",
          deployment: "prod:acme",
        },
        pattern: /VITE_ENV.*production.*ENABLE_DUMMY_SEEDER/,
      },
    ];
    for (const testCase of cases) {
      await withSeederEnv(testCase.env, async () => {
        await expect(
          ctx.tMaker.mutation(api.admin.dummyData.clearDummyData, {
            organizationId: org,
          }),
        ).rejects.toThrow(testCase.pattern);
        await expect(
          ctx.tMaker.mutation(api.admin.dummyData.seedDummyData, {
            organizationId: org,
          }),
        ).rejects.toThrow(testCase.pattern);
      });
    }
    expect(
      await ctx.t.run((c) => c.db.get("bookings", bookingId)),
    ).not.toBeNull();
    const audits = await allAuditEvents(ctx);
    expect(audits.some((row) => row.action.startsWith("dummyData."))).toBe(
      false,
    );
    const dummyProfiles = await ctx.t.run((c) =>
      c.db
        .query("userProfile")
        .collect()
        .then((rows) => rows.filter((row) => row.userId.startsWith("dummy-"))),
    );
    expect(dummyProfiles).toEqual([]);
    expect(process.env.ENABLE_DUMMY_SEEDER).toBe(priorEnabled);
    expect(process.env.CONVEX_DEPLOYMENT).toBe(priorDeployment);
    expect(process.env.VITE_ENV).toBe(priorVite);

    await withSeederEnv(
      {
        viteEnv: "development",
        enabled: "true",
        deployment: "preview:acme",
      },
      async () => {
        const cleared = await ctx.tMaker.mutation(
          api.admin.dummyData.clearDummyData,
          { organizationId: org },
        );
        expect(cleared.organizationId).toBe(org);
        expect(cleared.deleted.bookings).toBeGreaterThanOrEqual(1);
      },
    );
    expect(await ctx.t.run((c) => c.db.get("bookings", bookingId))).toBeNull();
  });

  test("requires owner or platform admin, audits counts and wipes only the target organization", async () => {
    const ctx = await setupUsers();
    const orgA = await createOrg(ctx, "Seeder Scope Org A");
    const orgB = await createOrg(ctx, "Seeder Scope Org B");
    const staff = await createExtraUser(
      ctx,
      "seeder-staff",
      "Seeder Staff",
      "seeder-staff@example.test",
    );
    await addMembership(ctx, orgA, staff.id, "staff");
    const admin = await createExtraUser(
      ctx,
      "seeder-admin",
      "Seeder Admin",
      "seeder-admin@example.test",
    );
    await addMembership(ctx, orgA, admin.id, "admin");
    const member = await createExtraUser(
      ctx,
      "seeder-member",
      "Seeder Member",
      "seeder-member@example.test",
    );
    await addMembership(ctx, orgA, member.id, "member");
    const aeraId = await profileIdBySubject(ctx.t, "2");
    await addMembership(ctx, orgA, aeraId, "member");
    await addMembership(ctx, orgB, aeraId, "member");

    await withSeederEnv(
      { viteEnv: "development", enabled: "true", deployment: undefined },
      async () => {
        for (const actor of [staff.t, admin.t, member.t]) {
          await expect(
            actor.mutation(api.admin.dummyData.seedDummyData, {
              organizationId: orgA,
            }),
          ).rejects.toThrow(/Forbidden|insufficient-role/);
          await expect(
            actor.mutation(api.admin.dummyData.clearDummyData, {
              organizationId: orgA,
            }),
          ).rejects.toThrow(/Forbidden|insufficient-role/);
        }

        const seeded = await ctx.tMaker.mutation(
          api.admin.dummyData.seedDummyData,
          { organizationId: orgA },
        );
        expect(seeded.organizationId).toBe(orgA);
        expect(seeded.created.profiles).toBe(4);
        expect(seeded.created.bookings).toBeGreaterThan(0);
        expect(seeded.created.files).toBeGreaterThan(0);
        let audits = await allAuditEvents(ctx);
        const seedAudit = requireRow(
          audits.find(
            (row) =>
              row.action === "dummyData.seeded" && row.organizationId === orgA,
          ),
          "seed audit",
        );
        expect(seedAudit).toMatchObject({
          actorProfileId: ctx.makerId,
          targetType: "organization",
          targetId: orgA,
        });
        const seedDetails = JSON.parse(seedAudit.details ?? "{}") as {
          created?: Record<string, number>;
          deleted?: Record<string, number>;
        };
        expect(seedDetails.created).toEqual(seeded.created);
        expect(typeof seedDetails.deleted?.memberships).toBe("number");

        const storeCustomBlob = async (name: string) =>
          await storeBlob(ctx, name, "image/png");
        const orgABlob = await storeCustomBlob("org-a-custom");
        const orgBBlob = await storeCustomBlob("org-b-custom");
        const customOrgABooking = await insertPaidBookingForInbox(ctx, {
          organizationId: orgA,
          participantProfileId: ctx.makerId,
          title: "Custom Org A Booking",
        });
        const customOrgAFile = await insertFileRecord(ctx, {
          uploadedBy: ctx.makerId,
          storageId: orgABlob,
          organizationId: orgA,
          originalName: "org-a-custom.png",
          moderationStatus: "clean",
        });
        const customOrgATask = await insertTaskDoc(ctx, {
          organizationId: orgA,
          targetType: "catalogResource",
          targetId: "not-an-id",
          status: "clean",
          texts: [],
        });
        await ctx.t.run((c) =>
          c.db.insert("auditEvents", {
            organizationId: orgA,
            actorProfileId: ctx.makerId,
            action: "custom.orgA",
            targetType: "organization",
            targetId: orgA,
          }),
        );
        const customOrgBBooking = await insertPaidBookingForInbox(ctx, {
          organizationId: orgB,
          participantProfileId: ctx.makerId,
          title: "Custom Org B Booking",
        });
        const customOrgBFile = await insertFileRecord(ctx, {
          uploadedBy: ctx.makerId,
          storageId: orgBBlob,
          organizationId: orgB,
          originalName: "org-b-custom.png",
          moderationStatus: "clean",
        });
        const customOrgBTask = await insertTaskDoc(ctx, {
          organizationId: orgB,
          targetType: "catalogResource",
          targetId: "not-an-id",
          status: "clean",
          texts: [],
        });
        await ctx.t.run((c) =>
          c.db.insert("auditEvents", {
            organizationId: orgB,
            actorProfileId: ctx.makerId,
            action: "custom.orgB",
            targetType: "organization",
            targetId: orgB,
          }),
        );

        const cleared = await ctx.tAera.mutation(
          api.admin.dummyData.clearDummyData,
          { organizationId: orgA },
        );
        expect(cleared.organizationId).toBe(orgA);
        expect(cleared.deleted.userProfile).toBe(4);
        expect(cleared.deleted.bookings).toBeGreaterThanOrEqual(
          seeded.created.bookings + 1,
        );
        expect(cleared.deleted.fileRecords).toBeGreaterThanOrEqual(
          seeded.created.files + 1,
        );
        expect(cleared.deleted.moderationTasks).toBeGreaterThanOrEqual(1);
        expect(
          await ctx.t.run((c) => c.db.get("bookings", customOrgABooking)),
        ).toBeNull();
        expect(
          await ctx.t.run((c) =>
            c.db.get("fileRecords", customOrgAFile.fileId),
          ),
        ).toBeNull();
        expect(
          await ctx.t.run((c) => c.db.get("moderationTasks", customOrgATask)),
        ).toBeNull();
        expect(await blobExists(ctx, orgABlob)).toBe(false);
        expect(
          await ctx.t.run((c) => c.db.get("bookings", customOrgBBooking)),
        ).not.toBeNull();
        expect(
          await ctx.t.run((c) =>
            c.db.get("fileRecords", customOrgBFile.fileId),
          ),
        ).not.toBeNull();
        expect(
          await ctx.t.run((c) => c.db.get("moderationTasks", customOrgBTask)),
        ).not.toBeNull();
        expect(await blobExists(ctx, orgBBlob)).toBe(true);
        audits = await allAuditEvents(ctx);
        const orgAAudits = audits.filter((row) => row.organizationId === orgA);
        expect(orgAAudits.some((row) => row.action === "custom.orgA")).toBe(
          false,
        );
        expect(
          orgAAudits.some((row) => row.action === "dummyData.seeded"),
        ).toBe(false);
        const clearAudit = requireRow(
          orgAAudits.find((row) => row.action === "dummyData.cleared"),
          "clear audit",
        );
        expect(clearAudit).toMatchObject({
          actorProfileId: aeraId,
          targetType: "organization",
          targetId: orgA,
        });
        const clearDetails = JSON.parse(clearAudit.details ?? "{}") as {
          deleted?: Record<string, number>;
        };
        expect(clearDetails.deleted).toEqual(cleared.deleted);
        expect(
          audits.some(
            (row) =>
              row.organizationId === orgB && row.action === "custom.orgB",
          ),
        ).toBe(true);
        const dummyProfilesAfter = await ctx.t.run((c) =>
          c.db
            .query("userProfile")
            .collect()
            .then((rows) =>
              rows.filter((row) => row.userId.startsWith("dummy-")),
            ),
        );
        expect(dummyProfilesAfter).toEqual([]);
        expect(
          await ctx.t.run((c) => c.db.get("userProfile", ctx.makerId)),
        ).not.toBeNull();
        const ownerMembership = await ctx.t.run((c) =>
          c.db
            .query("memberships")
            .withIndex("by_org_user", (q) =>
              q.eq("organizationId", orgA).eq("userProfileId", ctx.makerId),
            )
            .first(),
        );
        expect(ownerMembership).not.toBeNull();

        const seededB = await ctx.tAera.mutation(
          api.admin.dummyData.seedDummyData,
          { organizationId: orgB },
        );
        expect(seededB.created.profiles).toBe(4);
        audits = await allAuditEvents(ctx);
        const seedAuditB = requireRow(
          audits.find(
            (row) =>
              row.organizationId === orgB && row.action === "dummyData.seeded",
          ),
          "seed audit b",
        );
        expect(seedAuditB.actorProfileId).toBe(aeraId);
      },
    );
  });

  test("cross-org profile safety keeps dummy profiles referenced outside the wiped org", async () => {
    const ctx = await setupUsers();
    const orgA = await createOrg(ctx, "Seeder Ref Org A");
    const orgB = await createOrg(ctx, "Seeder Ref Org B");
    await withSeederEnv(
      { viteEnv: "development", enabled: "true", deployment: undefined },
      async () => {
        await ctx.tMaker.mutation(api.admin.dummyData.seedDummyData, {
          organizationId: orgA,
        });
        const profileIdByUserId = async (userId: string) =>
          await ctx.t.run(async (c) => {
            const profile = await c.db
              .query("userProfile")
              .withIndex("by_userId", (q) => q.eq("userId", userId))
              .first();
            return profile?._id ?? null;
          });
        const mayaId = requireRow(
          await profileIdByUserId("dummy-member-maya"),
          "maya",
        );
        const anaId = requireRow(
          await profileIdByUserId("dummy-member-ana"),
          "ana",
        );
        expect(await profileIdByUserId("dummy-staff-priya")).not.toBeNull();
        await ctx.t.run(async (c) => {
          const occurrence = await c.db.query("occurrences").first();
          const registration = await c.db.query("registrations").first();
          if (!occurrence || !registration) {
            throw new Error("seeded occurrence/registration missing");
          }
          await c.db.insert("eventFeedback", {
            organizationId: orgB,
            occurrenceId: occurrence._id,
            registrationId: registration._id,
            participantProfileId: mayaId,
            rating: 5,
            comment: "cross-org reference",
          });
          await c.db.insert("auditEvents", {
            organizationId: orgB,
            actorProfileId: anaId,
            action: "crossOrg.keep",
            targetType: "userProfile",
            targetId: anaId,
          });
        });
        const cleared = await ctx.tMaker.mutation(
          api.admin.dummyData.clearDummyData,
          { organizationId: orgA },
        );
        expect(cleared.deleted.userProfile).toBe(2);
        expect(await profileIdByUserId("dummy-member-maya")).toBe(mayaId);
        expect(await profileIdByUserId("dummy-member-ana")).toBe(anaId);
        expect(await profileIdByUserId("dummy-staff-priya")).toBeNull();
        expect(await profileIdByUserId("dummy-member-jose")).toBeNull();
        const feedback = await ctx.t.run((c) =>
          c.db.query("eventFeedback").collect(),
        );
        expect(feedback).toHaveLength(1);
        expect(feedback[0]).toMatchObject({
          organizationId: orgB,
          participantProfileId: mayaId,
        });
        const orgBAudits = await ctx.t.run((c) =>
          c.db
            .query("auditEvents")
            .withIndex("by_org", (q) => q.eq("organizationId", orgB))
            .collect(),
        );
        expect(
          orgBAudits.some(
            (row) =>
              row.action === "crossOrg.keep" && row.actorProfileId === anaId,
          ),
        ).toBe(true);
      },
    );
  });
});

describe("moderation target visibility gating", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    openaiMock.create.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("pending/clean/flagged moderation gates event types, catalog and booking reads", async () => {
    await withEnv(
      {
        OPENAI_API_KEY: "test-key",
        ALLOW_UNMODERATED_FILES: undefined,
        ALLOW_UNMODERATED_TEXT: undefined,
      },
      async () => {
        const ctx = await setupUsers();
        const org = await setupModerationOrg(ctx, "Visibility Gating Org");
        const harleyId = await profileIdBySubject(ctx.t, "1");

        const eventTypeId = await createEventTypeViaApi(ctx, org, {
          name: "Visibility Event",
          slug: "visibility-event",
        });
        expect(
          await ctx.t.query(api.publishing.discovery.listPublicEventTypes, {}),
        ).toEqual([]);
        expect(
          await ctx.t.query(api.publishing.discovery.getPublicEventType, {
            slug: "visibility-event",
          }),
        ).toBeNull();
        const eventTasks = await moderationTasksFor(
          ctx,
          "eventType",
          eventTypeId,
        );
        await expect(
          applyModerationResultDirect(
            ctx,
            requireRow(eventTasks[0], "event task")._id,
            false,
          ),
        ).resolves.toEqual({ applied: true });
        const publicList = await ctx.t.query(
          api.publishing.discovery.listPublicEventTypes,
          {},
        );
        expect(publicList.map((row) => row.slug)).toContain("visibility-event");

        const resourceId = await createResourceViaApi(ctx, org, {
          name: "Visibility Resource",
        });
        expect(
          await ctx.tHarley.query(api.catalog.resources.listResources, {
            organizationId: org,
          }),
        ).toEqual([]);
        await expect(
          ctx.tHarley.query(api.catalog.resources.getResource, {
            organizationId: org,
            resourceId,
          }),
        ).rejects.toThrow(/not available/);
        const staffResources = await ctx.tMaker.query(
          api.catalog.resources.listResources,
          { organizationId: org },
        );
        expect(
          staffResources.find((row) => row._id === resourceId),
        ).toMatchObject({ moderationStatus: "pending" });
        const resourceTasks = await moderationTasksFor(
          ctx,
          "catalogResource",
          resourceId,
        );
        await expect(
          applyModerationResultDirect(
            ctx,
            requireRow(resourceTasks[0], "resource task")._id,
            false,
          ),
        ).resolves.toEqual({ applied: true });
        const memberResources = await ctx.tHarley.query(
          api.catalog.resources.listResources,
          { organizationId: org },
        );
        const visibleResource = requireRow(
          memberResources.find((row) => row._id === resourceId),
          "visible resource",
        );
        expect(visibleResource).not.toHaveProperty("moderationStatus");
        expect(visibleResource).not.toHaveProperty("moderationTaskId");

        const materialCreated = await ctx.tMaker.mutation(
          api.catalog.materials.createMaterial,
          {
            organizationId: org,
            name: "Visibility Material",
            category: "Filament",
            unit: "g",
            initialStockMilli: 1000,
          },
        );
        const materialId = materialCreated.materialId as Id<"catalogMaterials">;
        expect(
          await ctx.tHarley.query(api.catalog.materials.listMaterials, {
            organizationId: org,
          }),
        ).toEqual([]);
        const materialTasks = await moderationTasksFor(
          ctx,
          "catalogMaterial",
          materialId,
        );
        await expect(
          applyModerationResultDirect(
            ctx,
            requireRow(materialTasks[0], "material task")._id,
            true,
            "hate",
          ),
        ).resolves.toEqual({ applied: true });
        expect(
          await ctx.tHarley.query(api.catalog.materials.listMaterials, {
            organizationId: org,
          }),
        ).toEqual([]);
        expect(
          await ctx.tMaker.query(api.catalog.materials.getMaterial, {
            organizationId: org,
            materialId,
          }),
        ).toMatchObject({
          moderationStatus: "flagged",
          moderationCategory: "hate",
        });

        const now = Date.now();
        const bookingFixture = await insertTargetVisibilityFixture(ctx, org, {
          startsAt: now,
          endsAt: now + 3_600_000,
          moderationStatus: "pending",
          participantProfileId: harleyId,
          itemId: "visibility-event",
        });
        const bookingTask = await insertTaskDoc(ctx, {
          organizationId: org,
          targetType: "booking",
          targetId: bookingFixture.bookingId,
          texts: ["Visibility Calendar Booking"],
        });
        await ctx.t.run((c) =>
          c.db.patch("bookings", bookingFixture.bookingId, {
            moderationTaskId: bookingTask,
          }),
        );
        const range = {
          organizationId: org,
          startTime: now - 3_600_000,
          endTime: now + 7_200_000,
          tab: "services" as const,
        };
        expect(
          await ctx.tHarley.query(
            api.calendar.booking.getCalendarBookings,
            range,
          ),
        ).toEqual([]);
        const staffCalendar = await ctx.tMaker.query(
          api.calendar.booking.getCalendarBookings,
          range,
        );
        expect(
          staffCalendar.some(
            (item) => item.projectId === bookingFixture.bookingId,
          ),
        ).toBe(true);
        await expect(
          applyModerationResultDirect(ctx, bookingTask, false),
        ).resolves.toEqual({ applied: true });
        const memberCalendar = await ctx.tHarley.query(
          api.calendar.booking.getCalendarBookings,
          range,
        );
        expect(
          memberCalendar.some(
            (item) => item.projectId === bookingFixture.bookingId,
          ),
        ).toBe(true);
        const memberBooking = await ctx.tHarley.query(
          api.bookings.bookings.getBooking,
          { organizationId: org, bookingId: bookingFixture.bookingId },
        );
        expect(memberBooking).not.toHaveProperty("moderationStatus");
        expect(memberBooking).not.toHaveProperty("moderationTaskId");
        expect(
          await ctx.tMaker.query(api.bookings.bookings.getBooking, {
            organizationId: org,
            bookingId: bookingFixture.bookingId,
          }),
        ).toMatchObject({ moderationStatus: "clean" });
      },
    );
  });
});
