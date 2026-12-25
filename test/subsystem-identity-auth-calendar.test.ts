import { describe, expect, test } from "vitest";
import { api, components, internal } from "../convex/_generated/api";
import type { Doc, Id } from "../convex/_generated/dataModel";
import { createAuth, createAuthOptions } from "../convex/auth";
import {
  countEffectiveMembersWithRole,
  countMembersWithRole,
  resolveDefaultOrganizationMembership,
} from "../convex/lib/authz";
import {
  assertNotSuspended,
  getSafeProfilePicUrl,
  isStorageFlagged,
  isSuspendedProfile,
} from "../convex/lib/profileHelpers";
import { evaluatePolicy, hasPlatformPrivilege } from "../shared/policy";
import { createBetterAuthUser, setupUsers } from "./helper";
import { enableUnmoderatedTextForTests, withEnv } from "./testEnv";

// Calendar fixtures create benign event/booking content; moderation behavior
// itself is asserted through explicit moderationStatus fixtures below.
enableUnmoderatedTextForTests();

const HOUR = 3_600_000;
const DAY = 86_400_000;

type Ctx = Awaited<ReturnType<typeof setupUsers>>;
type TestActor = ReturnType<Ctx["t"]["withIdentity"]>;

// testEnv.withEnv only exposes the curated TestEnvKey union. Several auth
// configuration variables are intentionally not part of that fixture surface,
// so scoped tests use this small local saver/restorer for them.
async function withEnvValues<T>(
  values: Record<string, string | undefined>,
  fn: () => T | Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

async function createProfileOnly(
  t: Ctx["t"],
  data: {
    userId: string;
    name: string;
    email: string;
    privileges?: Array<"platform.admin" | "org.create">;
    accountStatus?: "active" | "suspended";
    banReason?: string;
    banExpiresAt?: number;
    accountDeletedAt?: number;
  },
): Promise<Id<"userProfile">> {
  return await t.run((ctx) => {
    const privileges = data.privileges ?? [];
    return ctx.db.insert("userProfile", {
      userId: data.userId,
      name: data.name,
      email: data.email,
      privileges,
      platformAdmin: privileges.includes("platform.admin"),
      accountStatus: data.accountStatus ?? "active",
      ...(data.banReason !== undefined ? { banReason: data.banReason } : {}),
      ...(data.banExpiresAt !== undefined
        ? { banExpiresAt: data.banExpiresAt }
        : {}),
      ...(data.accountDeletedAt !== undefined
        ? { accountDeletedAt: data.accountDeletedAt }
        : {}),
    });
  });
}

async function createAuthUser(
  ctx: Ctx,
  data: {
    name: string;
    email: string;
    emailVerified?: boolean;
    privileges?: Array<"platform.admin" | "org.create">;
    role?: string;
  },
) {
  const authId = await createBetterAuthUser(ctx.t, {
    name: data.name,
    email: data.email,
    emailVerified: data.emailVerified,
    role: data.role,
  });
  const profileId = await createProfileOnly(ctx.t, {
    userId: authId,
    name: data.name,
    email: data.email,
    privileges: data.privileges,
  });
  return {
    authId,
    profileId,
    t: ctx.t.withIdentity({ subject: authId, name: data.name }),
  };
}

async function createOrg(
  ctx: Ctx,
  name: string,
  owner: TestActor = ctx.tMaker,
): Promise<Id<"organizations">> {
  const created = await owner.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return created.organizationId as Id<"organizations">;
}

async function insertMembership(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
  role: Doc<"memberships">["role"],
  status: Doc<"memberships">["status"] = "active",
): Promise<Id<"memberships">> {
  return await t.run((c) =>
    c.db.insert("memberships", {
      organizationId,
      userProfileId,
      role,
      status,
    }),
  );
}

async function findMembership(
  t: Ctx["t"],
  organizationId: Id<"organizations">,
  userProfileId: Id<"userProfile">,
): Promise<Id<"memberships">> {
  const membership = await t.run((c) =>
    c.db
      .query("memberships")
      .withIndex("by_org_user", (q) =>
        q
          .eq("organizationId", organizationId)
          .eq("userProfileId", userProfileId),
      )
      .first(),
  );
  if (!membership) throw new Error("expected membership fixture");
  return membership._id;
}

async function auditEventsFor(
  ctx: Ctx,
  filter: {
    action?: string;
    targetId?: string;
    organizationId?: string;
  } = {},
) {
  return await ctx.t.run(async (c) => {
    const rows = await c.db.query("auditEvents").collect();
    return rows.filter(
      (row) =>
        (filter.action === undefined || row.action === filter.action) &&
        (filter.targetId === undefined || row.targetId === filter.targetId) &&
        (filter.organizationId === undefined ||
          row.organizationId === filter.organizationId),
    );
  });
}

async function countSessions(t: Ctx["t"], userId: string): Promise<number> {
  return await t.run(async (c) => {
    let cursor: string | null = null;
    let total = 0;
    for (;;) {
      const result = (await c.runQuery(components.betterAuth.adapter.findMany, {
        model: "session",
        where: [{ field: "userId", value: userId }],
        paginationOpts: { cursor, numItems: 100 },
      })) as { page: unknown[]; isDone: boolean; continueCursor: string };
      total += result.page.length;
      if (result.isDone) break;
      cursor = result.continueCursor;
    }
    return total;
  });
}

async function insertFileRecord(
  t: Ctx["t"],
  data: {
    uploadedBy: Id<"userProfile">;
    moderationStatus: "pending" | "clean" | "flagged" | "failed" | "skipped";
    status?: "pending" | "claimed" | "flagged";
    originalName?: string;
    organizationId?: Id<"organizations">;
  },
): Promise<{ fileId: Id<"fileRecords">; storageId: Id<"_storage"> }> {
  return await t.run(async (c) => {
    const storageId = await c.storage.store(
      new Blob([data.originalName ?? data.moderationStatus], {
        type: "image/png",
      }),
    );
    const fileId = await c.db.insert("fileRecords", {
      ...(data.organizationId ? { organizationId: data.organizationId } : {}),
      storageId,
      originalName: data.originalName ?? `${data.moderationStatus}.png`,
      mimeType: "image/png",
      status:
        data.status ??
        (data.moderationStatus === "flagged" ? "flagged" : "pending"),
      moderationStatus: data.moderationStatus,
      uploadedBy: data.uploadedBy,
    });
    return { fileId, storageId };
  });
}

async function insertEventTypeFixture(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    name: string;
    slug: string;
    visibility?: "public" | "unlisted" | "private";
    status?: "active" | "archived";
    availability?: "available" | "unavailable";
    moderationStatus?: "pending" | "clean" | "flagged" | "failed";
    priceBookId?: Id<"priceBooks">;
  },
): Promise<Id<"eventTypes">> {
  return await t.run((c) =>
    c.db.insert("eventTypes", {
      organizationId: args.organizationId,
      name: args.name,
      slug: args.slug,
      description: "calendar fixture",
      timeZone: "Asia/Manila",
      durationMinutes: 60,
      capacity: 5,
      visibility: args.visibility ?? "public",
      status: args.status ?? "active",
      moderationStatus: args.moderationStatus ?? "clean",
      ...(args.availability ? { availability: args.availability } : {}),
      ...(args.priceBookId ? { priceBookId: args.priceBookId } : {}),
    }),
  );
}

async function insertResourceFixture(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    name: string;
    status?: "available" | "unavailable" | "maintenance";
  },
): Promise<Id<"catalogResources">> {
  return await t.run((c) =>
    c.db.insert("catalogResources", {
      organizationId: args.organizationId,
      name: args.name,
      category: "room",
      type: "space",
      description: "calendar fixture",
      status: args.status ?? "available",
      quantityTotal: 1,
      imageFileIds: [],
    }),
  );
}

async function insertOccurrenceFixture(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    eventTypeId: Id<"eventTypes">;
    startsAt: number;
    endsAt: number;
    capacity?: number;
    registeredCount?: number;
    status?: Doc<"occurrences">["status"];
    resourceIds?: Array<Id<"catalogResources">>;
  },
): Promise<Id<"occurrences">> {
  return await t.run(async (c) => {
    const eventSeriesId = await c.db.insert("eventSeries", {
      organizationId: args.organizationId,
      eventTypeId: args.eventTypeId,
      firstStartTime: args.startsAt,
      firstEndTime: args.endsAt,
      mode: "single",
      status: "active",
    });
    return await c.db.insert("occurrences", {
      organizationId: args.organizationId,
      eventSeriesId,
      eventTypeId: args.eventTypeId,
      startsAt: args.startsAt,
      endsAt: args.endsAt,
      capacity: args.capacity ?? 5,
      registeredCount: args.registeredCount ?? 0,
      status: args.status ?? "scheduled",
      resourceIds: args.resourceIds ?? [],
      materialIds: [],
    });
  });
}

async function insertBookingFixture(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    participantProfileId: Id<"userProfile">;
    title: string;
    status?: Doc<"bookings">["status"];
    moderationStatus?: Doc<"bookings">["moderationStatus"];
    eventTypeId?: Id<"eventTypes">;
    occurrenceId?: Id<"occurrences">;
    kind?: Doc<"bookings">["kind"];
  },
  lines: Array<{
    startsAt: number;
    endsAt: number;
    itemId?: string;
    resourceId?: Id<"catalogResources">;
  }> = [],
): Promise<{ bookingId: Id<"bookings">; lineIds: Array<Id<"bookingLines">> }> {
  return await t.run(async (c) => {
    const bookingId = await c.db.insert("bookings", {
      organizationId: args.organizationId,
      kind: args.kind ?? "event",
      ...(args.eventTypeId ? { eventTypeId: args.eventTypeId } : {}),
      ...(args.occurrenceId ? { occurrenceId: args.occurrenceId } : {}),
      participantProfileId: args.participantProfileId,
      title: args.title,
      description: "calendar booking fixture",
      notes: "",
      status: args.status ?? "pending",
      totalCents: 0,
      totalPaidCents: 0,
      stockAllocated: false,
      moderationStatus: args.moderationStatus ?? "clean",
    });
    const lineIds: Array<Id<"bookingLines">> = [];
    for (const line of lines) {
      const itemId = line.itemId ?? "type-a";
      const lineId = await c.db.insert("bookingLines", {
        organizationId: args.organizationId,
        bookingId,
        itemId,
        description: itemId,
        startsAt: line.startsAt,
        endsAt: line.endsAt,
        ...(line.resourceId ? { resourceId: line.resourceId } : {}),
        quantity: 1,
        setupFeeCents: 0,
        timeCostCents: 0,
        materialCostCents: 0,
        lineTotalCents: 0,
        rateCents: 0,
        unitName: "unit",
        durationMinutes: Math.max(
          1,
          Math.round((line.endsAt - line.startsAt) / 60_000),
        ),
      });
      lineIds.push(lineId);
    }
    return { bookingId, lineIds };
  });
}

async function insertLineRow(
  t: Ctx["t"],
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
    startsAt: number;
    endsAt: number;
    itemId?: string;
    resourceId?: Id<"catalogResources">;
  },
): Promise<Id<"bookingLines">> {
  const itemId = args.itemId ?? "type-a";
  return await t.run((c) =>
    c.db.insert("bookingLines", {
      organizationId: args.organizationId,
      bookingId: args.bookingId,
      itemId,
      description: itemId,
      startsAt: args.startsAt,
      endsAt: args.endsAt,
      ...(args.resourceId ? { resourceId: args.resourceId } : {}),
      quantity: 1,
      setupFeeCents: 0,
      timeCostCents: 0,
      materialCostCents: 0,
      lineTotalCents: 0,
      rateCents: 0,
      unitName: "unit",
      durationMinutes: Math.max(
        1,
        Math.round((args.endsAt - args.startsAt) / 60_000),
      ),
    }),
  );
}

type AuthOptionsShape = {
  baseURL?: string;
  secret?: string;
  rateLimit?: {
    enabled?: boolean;
    customRules?: Record<string, unknown>;
  };
  onAPIError?: { errorURL?: string };
  emailAndPassword?: {
    enabled?: boolean;
    requireEmailVerification?: boolean;
    autoSignIn?: boolean;
    minPasswordLength?: number;
  };
  socialProviders?: {
    google?: {
      clientId?: string;
      clientSecret?: string;
      prompt?: string;
    };
  };
  plugins?: Array<{ id?: string }>;
  databaseHooks?: unknown;
};

describe("Auth config and Better Auth triggers", () => {
  test("createAuthOptions env matrix, Google/email-password toggles, rate rules, plugin list, getCurrentUser", async () => {
    await withEnvValues(
      {
        VITE_ENV: undefined,
        CURRENT_SITE_URL: "https://calendar.example.test",
        BETTER_AUTH_SECRET: "test-secret-0123456789abcdefghijklmnop",
        GOOGLE_CLIENT_ID: "google-client-id",
        GOOGLE_CLIENT_SECRET: "google-client-secret",
      },
      async () => {
        const production = createAuthOptions({} as never) as AuthOptionsShape;
        expect(production.baseURL).toBe("https://calendar.example.test");
        expect(production.secret).toBe(
          "test-secret-0123456789abcdefghijklmnop",
        );
        expect(production.rateLimit).toEqual({
          enabled: true,
          customRules: {
            "/sign-in/social": { window: 60, max: 10 },
            "/callback/*": { window: 60, max: 10 },
          },
        });
        expect(production.onAPIError).toEqual({ errorURL: "/login" });
        expect(production.emailAndPassword).toEqual({
          enabled: false,
          requireEmailVerification: false,
          autoSignIn: true,
          minPasswordLength: 8,
        });
        expect(production.socialProviders).toEqual({
          google: {
            clientId: "google-client-id",
            clientSecret: "google-client-secret",
            prompt: "select_account",
          },
        });
        expect(production.plugins).toHaveLength(1);
        expect(
          production.plugins?.some((plugin) => plugin.id === "admin"),
        ).toBe(false);
        expect(production.databaseHooks).toBeUndefined();

        // createAuth builds a Better Auth instance from these options.
        const instance = createAuth({} as never);
        expect(instance.options.baseURL).toBe("https://calendar.example.test");

        for (const env of ["preview", "development"] as const) {
          await withEnvValues({ VITE_ENV: env }, async () => {
            const preview = createAuthOptions({} as never) as AuthOptionsShape;
            expect(preview.rateLimit).toEqual({
              enabled: true,
              customRules: {
                "/sign-in/email": { window: 60, max: 5 },
                "/sign-up/email": { window: 60, max: 3 },
                "/callback/*": { window: 60, max: 10 },
              },
            });
            expect(preview.emailAndPassword).toMatchObject({
              enabled: true,
              requireEmailVerification: false,
              autoSignIn: true,
              minPasswordLength: 8,
            });
            expect(preview.socialProviders).toEqual({});
            expect(preview.plugins).toHaveLength(1);
            expect(
              preview.plugins?.some((plugin) => plugin.id === "admin"),
            ).toBe(false);
            expect(preview.databaseHooks).toBeUndefined();
            expect(preview.secret).toBe(
              "test-secret-0123456789abcdefghijklmnop",
            );
          });
        }

        await withEnvValues(
          {
            VITE_ENV: "production",
            GOOGLE_CLIENT_ID: undefined,
            GOOGLE_CLIENT_SECRET: undefined,
          },
          async () => {
            const explicitProduction = createAuthOptions(
              {} as never,
            ) as AuthOptionsShape;
            expect(explicitProduction.emailAndPassword?.enabled).toBe(false);
            expect(explicitProduction.socialProviders).toEqual({
              google: {
                clientId: undefined,
                clientSecret: undefined,
                prompt: "select_account",
              },
            });
            expect(explicitProduction.rateLimit?.customRules).toEqual({
              "/sign-in/social": { window: 60, max: 10 },
              "/callback/*": { window: 60, max: 10 },
            });
          },
        );
      },
    );

    const ctx = await setupUsers();
    await expect(ctx.t.query(api.auth.getCurrentUser, {})).rejects.toThrow(
      /Unauthenticated call/,
    );
    await expect(
      ctx.tMaker.query(api.auth.getCurrentUser, {}),
    ).resolves.toMatchObject({
      subject: ctx.makerAuthId,
      name: "Maker",
    });
  });

  test("Better Auth onUpdate/onDelete triggers mirror profile fields, bans, and delete tombstones", async () => {
    const ctx = await setupUsers();
    const authId = await createBetterAuthUser(ctx.t, {
      name: "Trigger User",
      email: "trigger@example.test",
    });
    const profileId = await createProfileOnly(ctx.t, {
      userId: authId,
      name: "Trigger User",
      email: "trigger@example.test",
    });
    const futureExpiry = Date.now() + HOUR;

    await ctx.t.mutation(internal.auth.onUpdate, {
      model: "user",
      oldDoc: { _id: authId },
      newDoc: {
        _id: authId,
        name: "Renamed Trigger",
        email: "renamed-trigger@example.test",
        banned: true,
        banReason: "trigger ban",
        banExpires: futureExpiry,
      },
    });
    let profile = await ctx.t.run((c) => c.db.get("userProfile", profileId));
    expect(profile).toMatchObject({
      name: "Renamed Trigger",
      email: "renamed-trigger@example.test",
      accountStatus: "suspended",
      banReason: "trigger ban",
      banExpiresAt: futureExpiry,
    });

    // Missing ban fields/nullish expiry collapse to undefined => ignored by sync.
    await ctx.t.mutation(internal.auth.onUpdate, {
      model: "user",
      oldDoc: {},
      newDoc: {
        _id: authId,
        name: "Renamed Trigger",
        email: "renamed-trigger@example.test",
      },
    });
    profile = await ctx.t.run((c) => c.db.get("userProfile", profileId));
    expect(profile).toMatchObject({
      accountStatus: "suspended",
      banReason: "trigger ban",
      banExpiresAt: futureExpiry,
    });

    // banned:true with null reason/expiry => permanent default reason.
    await ctx.t.mutation(internal.auth.onUpdate, {
      model: "user",
      oldDoc: {},
      newDoc: {
        _id: authId,
        name: "Renamed Trigger",
        email: "renamed-trigger@example.test",
        banned: true,
        banReason: null,
        banExpires: null,
      },
    });
    profile = await ctx.t.run((c) => c.db.get("userProfile", profileId));
    expect(profile).toMatchObject({
      accountStatus: "suspended",
      banReason: "No reason provided",
    });
    expect(profile?.banExpiresAt).toBeUndefined();

    // Local suspension stays authoritative: BA banned:false cannot clear it.
    await ctx.t.mutation(internal.identity.profiles.setProfileBanState, {
      profileId,
      suspended: true,
      reason: "local suspension",
      expiresAt: futureExpiry,
    });
    await ctx.t.mutation(internal.auth.onUpdate, {
      model: "user",
      oldDoc: {},
      newDoc: {
        _id: authId,
        name: "Renamed Trigger",
        email: "renamed-trigger@example.test",
        banned: false,
        banReason: null,
        banExpires: null,
      },
    });
    profile = await ctx.t.run((c) => c.db.get("userProfile", profileId));
    expect(profile).toMatchObject({
      accountStatus: "suspended",
      banReason: "local suspension",
      banExpiresAt: futureExpiry,
    });

    // onUpdate for a missing profile is a no-op.
    await ctx.t.mutation(internal.auth.onUpdate, {
      model: "user",
      oldDoc: {},
      newDoc: {
        _id: "missing-trigger-auth",
        name: "Ghost",
        email: "ghost-trigger@example.test",
        banned: true,
      },
    });

    // onDelete tombstones the profile and blocks unban.
    await ctx.t.mutation(internal.auth.onDelete, {
      model: "user",
      doc: { _id: authId },
    });
    profile = await ctx.t.run((c) => c.db.get("userProfile", profileId));
    expect(profile).toMatchObject({
      accountStatus: "suspended",
      banReason: "Account deleted",
    });
    expect(profile?.banExpiresAt).toBeUndefined();
    expect(profile?.accountDeletedAt).toEqual(expect.any(Number));
    await expect(
      ctx.tAera.mutation(api.identity.profiles.requestUnbanUser, {
        profileId,
      }),
    ).rejects.toThrow(/deleted account/);

    // onDelete for an unknown user is a no-op.
    await ctx.t.mutation(internal.auth.onDelete, {
      model: "user",
      doc: { _id: "missing-delete-auth" },
    });
  });

  test("internal profile sync handlers handle missing profiles, applyProfileBanState, and subject lookup", async () => {
    const ctx = await setupUsers();

    await ctx.t.mutation(internal.identity.profiles.syncProfileFromAuthUpdate, {
      authUserId: "missing-sync-subject",
      name: "Missing",
      email: "missing-sync@example.test",
      banned: true,
    });
    await ctx.t.mutation(
      internal.identity.profiles.suspendProfileOnAuthDelete,
      { authUserId: "missing-delete-subject" },
    );
    expect(
      await ctx.t.query(
        internal.identity.profiles.getProfileByAuthSubjectInternal,
        { subject: "missing-subject" },
      ),
    ).toBeNull();
    const found = await ctx.t.query(
      internal.identity.profiles.getProfileByAuthSubjectInternal,
      { subject: ctx.makerAuthId },
    );
    expect(found?._id).toBe(ctx.makerId);

    const authId = await createBetterAuthUser(ctx.t, {
      name: "Direct Sync",
      email: "direct-sync@example.test",
    });
    const profileId = await createProfileOnly(ctx.t, {
      userId: authId,
      name: "Direct Sync",
      email: "direct-sync@example.test",
    });

    await ctx.t.mutation(internal.identity.profiles.syncProfileFromAuthUpdate, {
      authUserId: authId,
      name: "Direct Sync Renamed",
      email: "direct-sync-renamed@example.test",
    });
    let profile = await ctx.t.run((c) => c.db.get("userProfile", profileId));
    expect(profile).toMatchObject({
      name: "Direct Sync Renamed",
      email: "direct-sync-renamed@example.test",
      accountStatus: "active",
    });

    const expiry = Date.now() + 60_000;
    await ctx.t.mutation(internal.identity.profiles.syncProfileFromAuthUpdate, {
      authUserId: authId,
      name: "Direct Sync Renamed",
      email: "direct-sync-renamed@example.test",
      banned: true,
      banReason: null,
      banExpiresAt: expiry,
    });
    profile = await ctx.t.run((c) => c.db.get("userProfile", profileId));
    expect(profile).toMatchObject({
      accountStatus: "suspended",
      banReason: "No reason provided",
      banExpiresAt: expiry,
    });

    await ctx.t.mutation(internal.identity.profiles.applyProfileBanState, {
      profileId,
      suspended: false,
    });
    profile = await ctx.t.run((c) => c.db.get("userProfile", profileId));
    expect(profile?.accountStatus).toBe("active");
    expect(profile?.banReason).toBeUndefined();
    expect(profile?.banExpiresAt).toBeUndefined();

    const deletedProfileId = await createProfileOnly(ctx.t, {
      userId: "apply-missing-profile",
      name: "Apply Missing",
      email: "apply-missing@example.test",
    });
    await ctx.t.run((c) => c.db.delete("userProfile", deletedProfileId));
    await expect(
      ctx.t.mutation(internal.identity.profiles.applyProfileBanState, {
        profileId: deletedProfileId,
        suspended: true,
      }),
    ).rejects.toThrow(/User profile not found/);
    await expect(
      ctx.t.mutation(internal.identity.profiles.setProfileBanState, {
        profileId: deletedProfileId,
        suspended: false,
      }),
    ).rejects.toThrow(/User profile not found/);
  });
});

describe("Profile helpers, authz wrappers, and policy", () => {
  test("profileHelpers suspension boundary, assertNotSuspended, flagged checks, safe profile pic URL", async () => {
    expect(isSuspendedProfile({ accountStatus: "active" })).toBe(false);
    expect(
      isSuspendedProfile({
        accountStatus: "active",
        banExpiresAt: Date.now() + HOUR,
      }),
    ).toBe(false);
    expect(isSuspendedProfile({})).toBe(false);
    expect(isSuspendedProfile({ accountStatus: "suspended" })).toBe(true);
    expect(
      isSuspendedProfile({ accountStatus: "suspended", banExpiresAt: 1000 }),
    ).toBe(false);
    expect(
      isSuspendedProfile(
        { accountStatus: "suspended", banExpiresAt: 1000 },
        999,
      ),
    ).toBe(true);
    expect(
      isSuspendedProfile(
        { accountStatus: "suspended", banExpiresAt: 1000 },
        1000,
      ),
    ).toBe(false);
    expect(
      isSuspendedProfile(
        { accountStatus: "suspended", banExpiresAt: 1000 },
        1001,
      ),
    ).toBe(false);

    expect(() => assertNotSuspended({ accountStatus: "active" })).not.toThrow();
    expect(() =>
      assertNotSuspended({
        accountStatus: "suspended",
        banExpiresAt: Date.now() - HOUR,
      }),
    ).not.toThrow();
    expect(() =>
      assertNotSuspended({
        accountStatus: "suspended",
        banExpiresAt: Date.now() + HOUR,
      }),
    ).toThrow(/Account suspended/);
    expect(() => assertNotSuspended({ accountStatus: "suspended" })).toThrow(
      /Account suspended/,
    );

    const ctx = await setupUsers();
    const storage = await ctx.t.run(async (c) => {
      const missing = await c.storage.store(
        new Blob(["missing"], { type: "image/png" }),
      );
      const clean = await c.storage.store(
        new Blob(["clean"], { type: "image/png" }),
      );
      const flaggedModeration = await c.storage.store(
        new Blob(["flagged-mod"], { type: "image/png" }),
      );
      const flaggedStatus = await c.storage.store(
        new Blob(["flagged-status"], { type: "image/png" }),
      );
      const pending = await c.storage.store(
        new Blob(["pending"], { type: "image/png" }),
      );
      const skipped = await c.storage.store(
        new Blob(["skipped"], { type: "image/png" }),
      );
      const failed = await c.storage.store(
        new Blob(["failed"], { type: "image/png" }),
      );
      const base = {
        originalName: "profile.png",
        mimeType: "image/png",
        uploadedBy: ctx.makerId,
      };
      await c.db.insert("fileRecords", {
        ...base,
        storageId: clean,
        status: "pending",
        moderationStatus: "clean",
      });
      await c.db.insert("fileRecords", {
        ...base,
        storageId: flaggedModeration,
        status: "pending",
        moderationStatus: "flagged",
      });
      await c.db.insert("fileRecords", {
        ...base,
        storageId: flaggedStatus,
        status: "flagged",
        moderationStatus: "clean",
      });
      await c.db.insert("fileRecords", {
        ...base,
        storageId: pending,
        status: "pending",
        moderationStatus: "pending",
      });
      await c.db.insert("fileRecords", {
        ...base,
        storageId: skipped,
        status: "pending",
        moderationStatus: "skipped",
      });
      await c.db.insert("fileRecords", {
        ...base,
        storageId: failed,
        status: "pending",
        moderationStatus: "failed",
      });
      return {
        missing,
        clean,
        flaggedModeration,
        flaggedStatus,
        pending,
        skipped,
        failed,
      };
    });

    expect(await ctx.t.run((c) => isStorageFlagged(c, storage.missing))).toBe(
      false,
    );
    expect(await ctx.t.run((c) => isStorageFlagged(c, storage.clean))).toBe(
      false,
    );
    expect(
      await ctx.t.run((c) => isStorageFlagged(c, storage.flaggedModeration)),
    ).toBe(true);
    expect(
      await ctx.t.run((c) => isStorageFlagged(c, storage.flaggedStatus)),
    ).toBe(true);
    expect(await ctx.t.run((c) => isStorageFlagged(c, storage.failed))).toBe(
      false,
    );

    expect(
      await ctx.t.run((c) => getSafeProfilePicUrl(c, undefined)),
    ).toBeNull();
    expect(
      await ctx.t.run((c) => getSafeProfilePicUrl(c, storage.missing)),
    ).toBeNull();
    expect(
      await ctx.t.run((c) => getSafeProfilePicUrl(c, storage.clean)),
    ).toEqual(expect.any(String));
    expect(
      await ctx.t.run((c) => getSafeProfilePicUrl(c, storage.pending)),
    ).toBeNull();
    expect(
      await ctx.t.run((c) => getSafeProfilePicUrl(c, storage.skipped)),
    ).toBeNull();
    await withEnv({ ALLOW_UNMODERATED_FILES: "true" }, async () => {
      expect(
        await ctx.t.run((c) => getSafeProfilePicUrl(c, storage.skipped)),
      ).toEqual(expect.any(String));
    });

    await ctx.t.run((c) =>
      c.db.patch("userProfile", ctx.makerId, { profilePic: storage.missing }),
    );
    const profile = await ctx.tMaker.query(
      api.identity.profiles.getMyProfile,
      {},
    );
    expect(profile.profilePicUrl).toBeNull();
    expect(profile).not.toHaveProperty("profilePic");
    expect(JSON.stringify(profile)).not.toContain(storage.missing);
  });

  test("authz default-org resolution, explicit org errors, ghost profiles, effective member counts, platform admin policy", async () => {
    const ctx = await setupUsers();
    const org1 = await createOrg(ctx, "Authz Edge One");
    const org2 = await createOrg(ctx, "Authz Edge Two");
    const org3 = await createOrg(ctx, "Authz Edge Three");
    const org4 = await createOrg(ctx, "Authz Edge Four");

    await ctx.t.run(async (c) => {
      await c.db.insert("memberships", {
        organizationId: org1,
        userProfileId: ctx.harleyId,
        role: "member",
        status: "suspended",
      });
      await c.db.insert("memberships", {
        organizationId: org2,
        userProfileId: ctx.harleyId,
        role: "member",
        status: "active",
      });
      await c.db.insert("memberships", {
        organizationId: org3,
        userProfileId: ctx.harleyId,
        role: "staff",
        status: "active",
      });
      await c.db.insert("memberships", {
        organizationId: org4,
        userProfileId: ctx.harleyId,
        role: "member",
        status: "active",
      });
      await c.db.patch("organizations", org2, { status: "archived" });
    });

    const resolved = await ctx.t.run((c) =>
      resolveDefaultOrganizationMembership(c, ctx.harleyId),
    );
    expect(resolved?.organization._id).toBe(org3);
    expect(resolved?.membership.role).toBe("staff");

    const profile = await ctx.tHarley.query(
      api.identity.profiles.getMyProfile,
      {},
    );
    expect(profile.defaultOrganizationId).toBe(org3);
    expect(profile.organization?._id).toBe(org3);
    expect(profile.memberships.map((m) => m.organizationId)).toEqual([
      org1,
      org3,
      org4,
    ]);
    expect(profile.memberships.map((m) => m.status)).toEqual([
      "suspended",
      "active",
      "active",
    ]);
    expect(
      (await ctx.tHarley.query(api.identity.organizations.getOrganization, {}))
        ._id,
    ).toBe(org3);

    await expect(
      ctx.tHarley.query(api.identity.organizations.getOrganization, {
        organizationId: org1,
      }),
    ).rejects.toThrow(/Account suspended/);
    await expect(
      ctx.tHarley.query(api.identity.organizations.getOrganization, {
        organizationId: org2,
      }),
    ).rejects.toThrow(/Organization archived/);
    await expect(
      ctx.tHarley.query(api.identity.organizations.getOrganization, {
        organizationId: org4,
      }),
    ).resolves.toMatchObject({ _id: org4 });

    const org5 = await createOrg(ctx, "Authz Edge Five");
    await expect(
      ctx.tHarley.query(api.identity.profiles.getMyProfile, {
        organizationId: org5,
      }),
    ).rejects.toThrow(/Not a member of this organization/);

    const deletedOrg = await createOrg(ctx, "Authz Edge Deleted");
    await ctx.t.run((c) => c.db.delete("organizations", deletedOrg));
    await expect(
      ctx.tHarley.query(api.identity.organizations.getOrganization, {
        organizationId: deletedOrg,
      }),
    ).rejects.toThrow(/Organization not found/);

    const tGhost = ctx.t.withIdentity({
      subject: "ghost-authz-subject",
      name: "Ghost",
    });
    await expect(
      tGhost.query(api.identity.profiles.getMyProfile, {}),
    ).rejects.toThrow(/User profile not found/);
    await expect(
      tGhost.mutation(api.identity.organizations.updateOrganization, {
        organizationId: org3,
        name: "Nope",
      }),
    ).rejects.toThrow(/User profile not found/);

    const orphanProfileId = await createProfileOnly(ctx.t, {
      userId: "authz-orphan-profile",
      name: "Orphan Authz",
      email: "orphan-authz@example.test",
    });
    await ctx.t.run(async (c) => {
      await c.db.insert("memberships", {
        organizationId: org2,
        userProfileId: orphanProfileId,
        role: "member",
        status: "active",
      });
      await c.db.insert("memberships", {
        organizationId: deletedOrg,
        userProfileId: orphanProfileId,
        role: "member",
        status: "active",
      });
    });
    expect(
      await ctx.t.run((c) =>
        resolveDefaultOrganizationMembership(c, orphanProfileId),
      ),
    ).toBeNull();

    const brokenOwnerProfileId = await createProfileOnly(ctx.t, {
      userId: "authz-broken-owner",
      name: "Broken Owner",
      email: "broken-owner@example.test",
    });
    await insertMembership(
      ctx.t,
      org1,
      brokenOwnerProfileId,
      "owner",
      "active",
    );
    await ctx.t.run((c) => c.db.delete("userProfile", brokenOwnerProfileId));
    expect(
      await ctx.t.run((c) => countEffectiveMembersWithRole(c, org1, "owner")),
    ).toBe(1);
    expect(await ctx.t.run((c) => countMembersWithRole(c, org1, "owner"))).toBe(
      1,
    );

    // platform.admin only grants privileges inside organizations the profile
    // actually belongs to, even when its org role is a plain member.
    await expect(
      ctx.tAera.mutation(api.identity.organizations.updateOrganization, {
        organizationId: org5,
        description: "non-member platform admin",
      }),
    ).rejects.toThrow(/Not a member of this organization/);
    await insertMembership(ctx.t, org5, ctx.aeraId, "member");
    await ctx.tAera.mutation(api.identity.organizations.updateOrganization, {
      organizationId: org5,
      description: "platform admin org member",
    });
    const updatedOrg = await ctx.t.run((c) => c.db.get("organizations", org5));
    expect(updatedOrg?.description).toBe("platform admin org member");
  });

  test("authzAction/internal actor context handles ghost, suspension, expiry, org errors, and rate limits", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Action Authz Lab");
    const deletedOrg = await createOrg(ctx, "Action Authz Deleted");
    await ctx.t.run((c) => c.db.delete("organizations", deletedOrg));
    const archivedOrg = await createOrg(ctx, "Action Authz Archived");
    await ctx.t.run((c) =>
      c.db.patch("organizations", archivedOrg, { status: "archived" }),
    );
    const now = Date.now();

    expect(
      await ctx.t.query(internal.lib.authz.getActorContextInternal, {
        subject: "ghost-action-subject",
        now,
      }),
    ).toBeNull();
    await expect(
      ctx.t.query(internal.lib.authz.getActorContextInternal, {
        subject: ctx.makerAuthId,
        organizationId: deletedOrg,
        now,
      }),
    ).rejects.toThrow(/Organization not found/);
    await expect(
      ctx.t.query(internal.lib.authz.getActorContextInternal, {
        subject: ctx.makerAuthId,
        organizationId: archivedOrg,
        now,
      }),
    ).rejects.toThrow(/Organization archived/);
    await expect(
      ctx.t.query(internal.lib.authz.getActorContextInternal, {
        subject: ctx.harleyAuthId,
        organizationId: org,
        now,
      }),
    ).rejects.toThrow(/Not a member of this organization/);

    await insertMembership(ctx.t, org, ctx.harleyId, "member", "suspended");
    await expect(
      ctx.t.query(internal.lib.authz.getActorContextInternal, {
        subject: ctx.harleyAuthId,
        organizationId: org,
        now,
      }),
    ).rejects.toThrow(/Account suspended/);

    const defaultContext = await ctx.t.query(
      internal.lib.authz.getActorContextInternal,
      { subject: ctx.makerAuthId, now },
    );
    expect(defaultContext?.organization?._id).toBe(org);
    expect(defaultContext?.membership?.role).toBe("owner");

    const suspendedProfileId = await createProfileOnly(ctx.t, {
      userId: "action-suspended-profile",
      name: "Suspended Action",
      email: "suspended-action@example.test",
      accountStatus: "suspended",
      banExpiresAt: now + 10_000,
    });
    await expect(
      ctx.t.query(internal.lib.authz.getActorContextInternal, {
        subject: "action-suspended-profile",
        now: now + 9_999,
      }),
    ).rejects.toThrow(/Account suspended/);
    const afterExpiry = await ctx.t.query(
      internal.lib.authz.getActorContextInternal,
      { subject: "action-suspended-profile", now: now + 10_000 },
    );
    expect(afterExpiry?.profile._id).toBe(suspendedProfileId);

    const tGhost = ctx.t.withIdentity({
      subject: "ghost-action-subject",
      name: "Ghost Action",
    });
    await expect(
      tGhost.action(api.content.moderation.validateTextContent, {
        organizationId: org,
        texts: ["hello"],
      }),
    ).rejects.toThrow(/User profile not found/);

    const tSuspended = ctx.t.withIdentity({
      subject: "action-suspended-profile",
      name: "Suspended Action",
    });
    await expect(
      tSuspended.action(api.content.moderation.validateTextContent, {
        texts: ["hello"],
      }),
    ).rejects.toThrow(/Account suspended/);

    await withEnv({ ALLOW_UNMODERATED_TEXT: "true" }, async () => {
      await expect(
        ctx.tMaker.action(api.content.moderation.validateTextContent, {
          texts: ["hello"],
        }),
      ).resolves.toEqual({ flagged: false, categories: "" });
    });

    const expiredAuthId = await createBetterAuthUser(ctx.t, {
      name: "Expired Action",
      email: "expired-action@example.test",
    });
    await createProfileOnly(ctx.t, {
      userId: expiredAuthId,
      name: "Expired Action",
      email: "expired-action@example.test",
      accountStatus: "suspended",
      banExpiresAt: now - 1_000,
    });
    await insertMembership(
      ctx.t,
      org,
      await ctx.t.run(async (c) => {
        const profile = await c.db
          .query("userProfile")
          .withIndex("by_userId", (q) => q.eq("userId", expiredAuthId))
          .first();
        if (!profile) throw new Error("expired profile missing");
        return profile._id;
      }),
      "member",
    );
    const tExpired = ctx.t.withIdentity({
      subject: expiredAuthId,
      name: "Expired Action",
    });
    await withEnv({ ALLOW_UNMODERATED_TEXT: "true" }, async () => {
      await expect(
        tExpired.action(api.content.moderation.validateTextContent, {
          organizationId: org,
          texts: ["expired ban lifted"],
        }),
      ).resolves.toEqual({ flagged: false, categories: "" });
    });

    // Handler-level action limiter (validateTextContent bucket).
    const rateCtx = await setupUsers();
    const rateOrg = await createOrg(rateCtx, "Action Rate Lab");
    await withEnv({ ALLOW_UNMODERATED_TEXT: "true" }, async () => {
      let allowed = 0;
      let limited = 0;
      for (let i = 0; i < 16; i++) {
        try {
          await rateCtx.tMaker.action(
            api.content.moderation.validateTextContent,
            {
              organizationId: rateOrg,
              texts: [`rate text ${i}`],
            },
          );
          allowed++;
        } catch (error) {
          limited++;
          expect(String(error)).toMatch(/RateLimited|rate/i);
        }
      }
      expect(allowed).toBeGreaterThan(0);
      expect(limited).toBeGreaterThan(0);
    });

    // Wrapper-level mutation limiter commits quota alongside successful
    // mutations and rejects once the memberManagement bucket is exhausted.
    const limitCtx = await setupUsers();
    const limitOrg = await createOrg(limitCtx, "Action Rate Mutation Lab");
    let allowedMutation = 0;
    let limitedMutation = 0;
    for (let i = 0; i < 15; i++) {
      try {
        await limitCtx.tMaker.mutation(api.identity.memberships.inviteMember, {
          organizationId: limitOrg,
          email: `rate-invite-${i}@example.test`,
          role: "member",
        });
        allowedMutation++;
      } catch (error) {
        limitedMutation++;
        expect(String(error)).toMatch(/RateLimited|rate/i);
      }
    }
    expect(allowedMutation).toBeGreaterThan(0);
    expect(limitedMutation).toBeGreaterThan(0);
  });

  test("policy engine fails closed on unknown enums and keeps platform admin membership-bound", () => {
    const base = { actorStatus: "active", orgRole: "owner" } as const;
    expect(() =>
      evaluatePolicy({ ...base, actorStatus: "unknown" as never }, "org.read"),
    ).toThrow(/actorStatus/);
    expect(() =>
      evaluatePolicy({ ...base, orgRole: "superadmin" as never }, "org.read"),
    ).toThrow(/orgRole/);
    expect(() =>
      evaluatePolicy({ ...base, relationship: "friend" as never }, "org.read"),
    ).toThrow(/relationship/);
    expect(() =>
      evaluatePolicy({ ...base, platformAdmin: "yes" as never }, "org.read"),
    ).toThrow(/platformAdmin/);
    expect(() => evaluatePolicy(base, "org.delete" as never)).toThrow(/action/);
    expect(() => evaluatePolicy(null as never, "org.read")).toThrow(/object/);
    expect(
      evaluatePolicy(
        { actorStatus: "active", orgRole: null, platformAdmin: true },
        "org.archive",
      ),
    ).toEqual({ allowed: false, reason: "not-a-member" });
    expect(
      evaluatePolicy(
        { actorStatus: "active", orgRole: "member", platformAdmin: true },
        "org.archive",
      ),
    ).toEqual({ allowed: true, reason: "ok" });
    expect(
      evaluatePolicy(
        { actorStatus: "suspended", orgRole: "owner", platformAdmin: true },
        "org.read",
      ),
    ).toEqual({ allowed: false, reason: "suspended" });
    expect(hasPlatformPrivilege(["platform.admin"], "org.create")).toBe(true);
    expect(hasPlatformPrivilege(["org.create"], "platform.admin")).toBe(false);
  });
});

describe("Organizations endpoints", () => {
  test("validation, website/description normalization, slug fallback, no-op updates, list filtering, archive cascade and audits", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Org Edge Lab");

    await expect(
      ctx.tMaker.mutation(api.identity.organizations.createOrganization, {
        name: "   ",
      }),
    ).rejects.toThrow(/name must not be empty/);
    const fallback = await ctx.tMaker.mutation(
      api.identity.organizations.createOrganization,
      { name: "!!!" },
    );
    expect(fallback.slug).toMatch(/^org-/);
    expect(
      (
        await auditEventsFor(ctx, {
          action: "org.created",
          targetId: fallback.organizationId,
        })
      ).length,
    ).toBe(1);

    const beforeUpdates = (
      await auditEventsFor(ctx, { action: "org.updated", targetId: org })
    ).length;
    const invalidUpdates: Array<Record<string, string>> = [
      { description: "x".repeat(2001) },
      { websiteUrl: `https://example.test/${"a".repeat(500)}` },
      { websiteUrl: "https://example.test/\n" },
      { websiteUrl: "not a url" },
      { websiteUrl: "ftp://example.test" },
      { websiteUrl: "https://user:pass@example.test" },
      { name: "   " },
    ];
    for (const invalid of invalidUpdates) {
      await expect(
        ctx.tMaker.mutation(api.identity.organizations.updateOrganization, {
          organizationId: org,
          ...invalid,
        }),
      ).rejects.toThrow();
    }
    expect(
      (await auditEventsFor(ctx, { action: "org.updated", targetId: org }))
        .length,
    ).toBe(beforeUpdates);

    await ctx.tMaker.mutation(api.identity.organizations.updateOrganization, {
      organizationId: org,
      description: "  About us  ",
      websiteUrl: "  https://Example.COM/Path  ",
    });
    let updated = await ctx.t.run((c) => c.db.get("organizations", org));
    expect(updated?.description).toBe("About us");
    expect(updated?.websiteUrl).toBe("https://example.com/Path");
    const validAudits = await auditEventsFor(ctx, {
      action: "org.updated",
      targetId: org,
    });
    expect(validAudits.at(-1)?.details).toBe("description,websiteUrl");

    await ctx.tMaker.mutation(api.identity.organizations.updateOrganization, {
      organizationId: org,
      description: "   ",
      websiteUrl: "   ",
    });
    updated = await ctx.t.run((c) => c.db.get("organizations", org));
    expect(updated?.description).toBeUndefined();
    expect(updated?.websiteUrl).toBeUndefined();
    const listed = await ctx.tMaker.query(
      api.identity.organizations.listMyOrganizations,
      {},
    );
    expect(listed.find((row) => row._id === org)).toMatchObject({
      description: null,
      websiteUrl: null,
    });

    const beforeNoop = (
      await auditEventsFor(ctx, { action: "org.updated", targetId: org })
    ).length;
    await ctx.tMaker.mutation(api.identity.organizations.updateOrganization, {
      organizationId: org,
    });
    expect(
      (await auditEventsFor(ctx, { action: "org.updated", targetId: org }))
        .length,
    ).toBe(beforeNoop);

    const deletedOrg = await createOrg(ctx, "Org Edge Deleted Membership");
    await ctx.t.run((c) => c.db.delete("organizations", deletedOrg));
    const listedAfterDelete = await ctx.tMaker.query(
      api.identity.organizations.listMyOrganizations,
      {},
    );
    expect(listedAfterDelete.some((row) => row._id === deletedOrg)).toBe(false);

    const pendingInvite = await ctx.tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId: org,
        email: "archive-expire@example.test",
        role: "member",
      },
    );
    const adminProfileId = await createProfileOnly(ctx.t, {
      userId: "org-edge-admin",
      name: "Org Edge Admin",
      email: "org-edge-admin@example.test",
    });
    await insertMembership(ctx.t, org, adminProfileId, "admin");
    const tAdmin = ctx.t.withIdentity({
      subject: "org-edge-admin",
      name: "Org Edge Admin",
    });
    await expect(
      tAdmin.mutation(api.identity.organizations.archiveOrganization, {
        organizationId: org,
      }),
    ).rejects.toThrow(/insufficient-role/);
    await tAdmin.mutation(api.identity.organizations.updateOrganization, {
      organizationId: org,
      currency: "USD",
    });

    await ctx.tMaker.mutation(api.identity.organizations.archiveOrganization, {
      organizationId: org,
    });
    expect(
      (
        await ctx.t.run((c) =>
          c.db.get("invitations", pendingInvite.invitationId),
        )
      )?.status,
    ).toBe("expired");
    expect(
      (await ctx.t.run((c) => c.db.get("organizations", org)))?.status,
    ).toBe("archived");
    expect(
      (
        await auditEventsFor(ctx, {
          action: "org.archived",
          targetId: org,
        })
      ).length,
    ).toBe(1);
    await expect(
      ctx.tMaker.mutation(api.identity.organizations.updateOrganization, {
        organizationId: org,
        name: "Archived Rename",
      }),
    ).rejects.toThrow(/Organization archived/);
  });
});

describe("Memberships endpoints", () => {
  test("invitation fail-closed cases: duplicate pending, expiry boundary, missing invite, profile/auth mismatch, orphan, unverified, archived/deleted org, revoke twice", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Invites Edge Lab");

    const firstInvite = await ctx.tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId: org,
        email: "  Pending.Edge@Example.Test  ",
        role: "staff",
      },
    );
    expect(
      (
        await ctx.t.run((c) =>
          c.db.get("invitations", firstInvite.invitationId),
        )
      )?.email,
    ).toBe("pending.edge@example.test");
    await expect(
      ctx.tMaker.mutation(api.identity.memberships.inviteMember, {
        organizationId: org,
        email: "pending.edge@example.test",
        role: "member",
      }),
    ).rejects.toThrow(/pending invitation already exists/);
    expect(
      (
        await auditEventsFor(ctx, {
          action: "member.invited",
          organizationId: org,
        })
      ).length,
    ).toBe(1);

    await ctx.t.run((c) =>
      c.db.patch("invitations", firstInvite.invitationId, {
        expiresAt: Date.now() - 1_000,
      }),
    );
    const secondInvite = await ctx.tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId: org,
        email: "pending.edge@example.test",
        role: "member",
      },
    );
    expect(secondInvite.invitationId).not.toBe(firstInvite.invitationId);
    await expect(
      ctx.tMaker.mutation(api.identity.memberships.acceptInvitation, {
        invitationId: firstInvite.invitationId,
      }),
    ).rejects.toThrow(/expired/);
    expect(
      (
        await ctx.t.run((c) =>
          c.db.get("invitations", firstInvite.invitationId),
        )
      )?.status,
    ).toBe("pending");

    await ctx.t.run((c) =>
      c.db.patch("invitations", secondInvite.invitationId, {
        expiresAt: Date.now(),
      }),
    );
    await expect(
      ctx.tMaker.mutation(api.identity.memberships.acceptInvitation, {
        invitationId: secondInvite.invitationId,
      }),
    ).rejects.toThrow(/expired/);

    const deletedInvite = await ctx.tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId: org,
        email: "deleted-invite@example.test",
        role: "member",
      },
    );
    await ctx.t.run((c) =>
      c.db.delete("invitations", deletedInvite.invitationId),
    );
    await expect(
      ctx.tMaker.mutation(api.identity.memberships.acceptInvitation, {
        invitationId: deletedInvite.invitationId,
      }),
    ).rejects.toThrow(/Invitation not found/);

    const mismatch = await createAuthUser(ctx, {
      name: "Profile Mismatch",
      email: "invited-profile@example.test",
    });
    await ctx.t.run((c) =>
      c.db.patch("userProfile", mismatch.profileId, {
        email: "different-profile@example.test",
      }),
    );
    const mismatchInvite = await ctx.tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId: org,
        email: "invited-profile@example.test",
        role: "member",
      },
    );
    await expect(
      mismatch.t.mutation(api.identity.memberships.acceptInvitation, {
        invitationId: mismatchInvite.invitationId,
      }),
    ).rejects.toThrow(/does not match your account/);

    const orphanUserId = "orphan-invite-subject";
    const orphanProfileId = await createProfileOnly(ctx.t, {
      userId: orphanUserId,
      name: "Orphan Invitee",
      email: "orphan-invite@example.test",
    });
    const orphanInvite = await ctx.tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId: org,
        email: "orphan-invite@example.test",
        role: "member",
      },
    );
    const tOrphan = ctx.t.withIdentity({
      subject: orphanUserId,
      name: "Orphan Invitee",
    });
    await expect(
      tOrphan.mutation(api.identity.memberships.acceptInvitation, {
        invitationId: orphanInvite.invitationId,
      }),
    ).rejects.toThrow(/Account not found/);
    expect(
      (
        await ctx.t.run((c) =>
          c.db.get("invitations", orphanInvite.invitationId),
        )
      )?.status,
    ).toBe("pending");
    expect(
      await ctx.t.run((c) =>
        c.db
          .query("memberships")
          .withIndex("by_org_user", (q) =>
            q.eq("organizationId", org).eq("userProfileId", orphanProfileId),
          )
          .collect(),
      ),
    ).toHaveLength(0);

    const unverified = await createAuthUser(ctx, {
      name: "Unverified Invitee",
      email: "unverified-invite@example.test",
      emailVerified: false,
    });
    const unverifiedInvite = await ctx.tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId: org,
        email: "unverified-invite@example.test",
        role: "member",
      },
    );
    await expect(
      unverified.t.mutation(api.identity.memberships.acceptInvitation, {
        invitationId: unverifiedInvite.invitationId,
      }),
    ).rejects.toThrow(/verified/);

    const revokeInvite = await ctx.tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId: org,
        email: "revoke-twice@example.test",
        role: "member",
      },
    );
    await ctx.tMaker.mutation(api.identity.memberships.revokeInvitation, {
      organizationId: org,
      invitationId: revokeInvite.invitationId,
    });
    await expect(
      ctx.tMaker.mutation(api.identity.memberships.revokeInvitation, {
        organizationId: org,
        invitationId: revokeInvite.invitationId,
      }),
    ).rejects.toThrow(/no longer pending/);
    expect(
      (
        await auditEventsFor(ctx, {
          action: "member.invitationRevoked",
          targetId: revokeInvite.invitationId,
        })
      ).length,
    ).toBe(1);
  });

  test("invitation acceptance rejects missing and archived organizations", async () => {
    const ctx = await setupUsers();
    const deletedOrgUser = await createAuthUser(ctx, {
      name: "Missing Org Invitee",
      email: "missing-org@example.test",
    });
    const tempOrg = await createOrg(ctx, "Invite Temp Deleted Org");
    const missingOrgInvite = await ctx.tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId: tempOrg,
        email: "missing-org@example.test",
        role: "member",
      },
    );
    await ctx.t.run((c) => c.db.delete("organizations", tempOrg));
    await expect(
      deletedOrgUser.t.mutation(api.identity.memberships.acceptInvitation, {
        invitationId: missingOrgInvite.invitationId,
      }),
    ).rejects.toThrow(/Organization not found/);

    const archivedOrgUser = await createAuthUser(ctx, {
      name: "Archived Org Invitee",
      email: "archived-org@example.test",
    });
    const archivedOrg = await createOrg(ctx, "Invite Temp Archived Org");
    const archivedInvite = await ctx.tMaker.mutation(
      api.identity.memberships.inviteMember,
      {
        organizationId: archivedOrg,
        email: "archived-org@example.test",
        role: "member",
      },
    );
    await ctx.t.run((c) =>
      c.db.patch("organizations", archivedOrg, { status: "archived" }),
    );
    await expect(
      archivedOrgUser.t.mutation(api.identity.memberships.acceptInvitation, {
        invitationId: archivedInvite.invitationId,
      }),
    ).rejects.toThrow(/Organization archived/);
  });

  test("listMembers email privacy, missing profiles, and listAssignableStaff dedup/order", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Membership Listing Lab");

    const admin = await createAuthUser(ctx, {
      name: "Admin C",
      email: "admin-c@example.test",
    });
    const staffA = await createAuthUser(ctx, {
      name: "Same Name",
      email: "staff-a@example.test",
    });
    const staffB = await createAuthUser(ctx, {
      name: "Same Name",
      email: "staff-b@example.test",
    });
    const member = await createAuthUser(ctx, {
      name: "Member D",
      email: "member-d@example.test",
    });
    const suspendedStaff = await createAuthUser(ctx, {
      name: "Suspended Staff",
      email: "suspended-staff@example.test",
    });
    await ctx.t.run((c) =>
      c.db.patch("userProfile", suspendedStaff.profileId, {
        accountStatus: "suspended",
      }),
    );
    const missingProfile = await createProfileOnly(ctx.t, {
      userId: "missing-listing-profile",
      name: "Missing Profile",
      email: "missing-listing@example.test",
    });

    await insertMembership(ctx.t, org, admin.profileId, "admin");
    await insertMembership(ctx.t, org, staffA.profileId, "staff");
    await insertMembership(ctx.t, org, staffA.profileId, "staff");
    await insertMembership(ctx.t, org, staffB.profileId, "staff");
    await insertMembership(ctx.t, org, member.profileId, "member");
    await insertMembership(ctx.t, org, suspendedStaff.profileId, "staff");
    await insertMembership(ctx.t, org, missingProfile, "member");
    await insertMembership(ctx.t, org, ctx.aeraId, "member");
    await ctx.t.run((c) => c.db.delete("userProfile", missingProfile));

    const ownerView = await ctx.tMaker.query(
      api.identity.memberships.listMembers,
      { organizationId: org },
    );
    expect(ownerView.some((row) => row.userProfileId === missingProfile)).toBe(
      false,
    );
    expect(
      ownerView.find((row) => row.userProfileId === staffA.profileId)?.email,
    ).toBe("staff-a@example.test");

    const memberView = await member.t.query(
      api.identity.memberships.listMembers,
      { organizationId: org },
    );
    expect(memberView.length).toBeGreaterThan(0);
    expect(memberView.every((row) => row.email === null)).toBe(true);

    const platformAdminMemberView = await ctx.tAera.query(
      api.identity.memberships.listMembers,
      { organizationId: org },
    );
    expect(
      platformAdminMemberView.find(
        (row) => row.userProfileId === member.profileId,
      )?.email,
    ).toBe("member-d@example.test");

    const assignable = await ctx.tMaker.query(
      api.identity.memberships.listAssignableStaff,
      { organizationId: org },
    );
    const assignableIds = assignable.map((entry) => entry.userProfileId);
    expect(assignableIds.filter((id) => id === staffA.profileId)).toHaveLength(
      1,
    );
    expect(assignableIds).not.toContain(member.profileId);
    expect(assignableIds).not.toContain(suspendedStaff.profileId);
    expect(assignableIds).not.toContain(missingProfile);
    expect(assignableIds).not.toContain(ctx.aeraId);
    const expectedOrder = [...assignable].sort((a, b) => {
      if (a.name < b.name) return -1;
      if (a.name > b.name) return 1;
      if (a.userProfileId < b.userProfileId) return -1;
      if (a.userProfileId > b.userProfileId) return 1;
      return 0;
    });
    expect(assignable.map((entry) => entry.userProfileId)).toEqual(
      expectedOrder.map((entry) => entry.userProfileId),
    );
    expect(assignable.every((entry) => !("email" in entry))).toBe(true);
    await expect(
      member.t.query(api.identity.memberships.listAssignableStaff, {
        organizationId: org,
      }),
    ).rejects.toThrow(/insufficient-role/);
  });

  test("membership guards: wrong-org targets, role no-op, last-owner remove/suspend, self-suspend, suspend no-op, unsuspend", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Membership Guards Lab");
    const orgOther = await createOrg(ctx, "Membership Guards Other Lab");
    const orgSole = await createOrg(ctx, "Membership Guards Sole Lab");

    const admin = await createAuthUser(ctx, {
      name: "Guards Admin",
      email: "guards-admin@example.test",
    });
    const member = await createAuthUser(ctx, {
      name: "Guards Member",
      email: "guards-member@example.test",
    });
    await insertMembership(ctx.t, org, admin.profileId, "admin");
    const memberMembershipId = await insertMembership(
      ctx.t,
      org,
      member.profileId,
      "member",
    );
    const ownerMembershipId = await findMembership(ctx.t, org, ctx.makerId);
    const otherOwnerMembershipId = await findMembership(
      ctx.t,
      orgOther,
      ctx.makerId,
    );

    for (const call of [
      () =>
        admin.t.mutation(api.identity.memberships.updateMemberRole, {
          organizationId: org,
          membershipId: otherOwnerMembershipId,
          role: "member",
        }),
      () =>
        admin.t.mutation(api.identity.memberships.removeMember, {
          organizationId: org,
          membershipId: otherOwnerMembershipId,
        }),
      () =>
        admin.t.mutation(api.identity.memberships.suspendMember, {
          organizationId: org,
          membershipId: otherOwnerMembershipId,
        }),
      () =>
        admin.t.mutation(api.identity.memberships.unsuspendMember, {
          organizationId: org,
          membershipId: otherOwnerMembershipId,
        }),
    ]) {
      await expect(call()).rejects.toThrow(
        /Membership not found in this organization/,
      );
    }

    const roleAuditsBefore = (
      await auditEventsFor(ctx, {
        action: "member.roleUpdated",
        targetId: ownerMembershipId,
      })
    ).length;
    await ctx.tMaker.mutation(api.identity.memberships.updateMemberRole, {
      organizationId: org,
      membershipId: ownerMembershipId,
      role: "owner",
    });
    expect(
      (
        await auditEventsFor(ctx, {
          action: "member.roleUpdated",
          targetId: ownerMembershipId,
        })
      ).length,
    ).toBe(roleAuditsBefore);

    const soleOwnerMembershipId = await findMembership(
      ctx.t,
      orgSole,
      ctx.makerId,
    );
    const brokenOwnerProfileId = await createProfileOnly(ctx.t, {
      userId: "guard-broken-owner",
      name: "Broken Owner",
      email: "guard-broken-owner@example.test",
    });
    await insertMembership(ctx.t, orgSole, brokenOwnerProfileId, "owner");
    await ctx.t.run((c) => c.db.delete("userProfile", brokenOwnerProfileId));
    await expect(
      ctx.tMaker.mutation(api.identity.memberships.removeMember, {
        organizationId: orgSole,
        membershipId: soleOwnerMembershipId,
      }),
    ).rejects.toThrow(/Cannot remove the last owner/);

    await expect(
      ctx.tMaker.mutation(api.identity.memberships.suspendMember, {
        organizationId: org,
        membershipId: ownerMembershipId,
      }),
    ).rejects.toThrow(/cannot suspend yourself/);

    await ctx.tMaker.mutation(api.identity.memberships.suspendMember, {
      organizationId: org,
      membershipId: memberMembershipId,
    });
    const suspendAuditsAfterFirst = (
      await auditEventsFor(ctx, {
        action: "member.suspended",
        targetId: memberMembershipId,
      })
    ).length;
    expect(suspendAuditsAfterFirst).toBe(1);
    await ctx.tMaker.mutation(api.identity.memberships.suspendMember, {
      organizationId: org,
      membershipId: memberMembershipId,
    });
    expect(
      (
        await auditEventsFor(ctx, {
          action: "member.suspended",
          targetId: memberMembershipId,
        })
      ).length,
    ).toBe(suspendAuditsAfterFirst);

    await insertMembership(ctx.t, orgSole, ctx.aeraId, "member");
    await expect(
      ctx.tAera.mutation(api.identity.memberships.suspendMember, {
        organizationId: orgSole,
        membershipId: soleOwnerMembershipId,
      }),
    ).rejects.toThrow(/Cannot suspend the last owner/);

    await ctx.tMaker.mutation(api.identity.memberships.unsuspendMember, {
      organizationId: org,
      membershipId: memberMembershipId,
    });
    expect(
      (await ctx.t.run((c) => c.db.get("memberships", memberMembershipId)))
        ?.status,
    ).toBe("active");
    const unsuspendAudits = (
      await auditEventsFor(ctx, {
        action: "member.unsuspended",
        targetId: memberMembershipId,
      })
    ).length;
    await ctx.tMaker.mutation(api.identity.memberships.unsuspendMember, {
      organizationId: org,
      membershipId: memberMembershipId,
    });
    expect(
      (
        await auditEventsFor(ctx, {
          action: "member.unsuspended",
          targetId: memberMembershipId,
        })
      ).length,
    ).toBe(unsuspendAudits);
  });

  test("removeMember cleans comms memberships and audits known/unknown profile snapshots", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Membership Offboard Lab");
    const target = await createAuthUser(ctx, {
      name: "Offboard Target",
      email: "offboard-target@example.test",
    });
    const targetMembershipId = await insertMembership(
      ctx.t,
      org,
      target.profileId,
      "member",
    );
    await ctx.t.run(async (c) => {
      const conversationId = await c.db.insert("commsConversations", {
        organizationId: org,
        title: "Private Offboard Chat",
        kind: "channel",
        visibility: "private",
        createdBy: ctx.makerId,
        archived: false,
      });
      await c.db.insert("commsMembers", {
        organizationId: org,
        conversationId,
        userProfileId: target.profileId,
      });
    });

    await ctx.tMaker.mutation(api.identity.memberships.removeMember, {
      organizationId: org,
      membershipId: targetMembershipId,
    });
    expect(
      await ctx.t.run((c) =>
        c.db
          .query("commsMembers")
          .withIndex("by_org_user", (q) =>
            q.eq("organizationId", org).eq("userProfileId", target.profileId),
          )
          .collect(),
      ),
    ).toHaveLength(0);
    const removedAudit = await auditEventsFor(ctx, {
      action: "member.removed",
      targetId: targetMembershipId,
    });
    expect(removedAudit).toHaveLength(1);
    expect(removedAudit[0]?.details).toContain(
      "email=offboard-target@example.test",
    );
    expect(removedAudit[0]?.details).toContain("role=member");

    const missingProfileId = await createProfileOnly(ctx.t, {
      userId: "offboard-missing-profile",
      name: "Offboard Missing",
      email: "offboard-missing@example.test",
    });
    const missingMembershipId = await insertMembership(
      ctx.t,
      org,
      missingProfileId,
      "member",
    );
    await ctx.t.run((c) => c.db.delete("userProfile", missingProfileId));
    await ctx.tMaker.mutation(api.identity.memberships.removeMember, {
      organizationId: org,
      membershipId: missingMembershipId,
    });
    const missingAudit = await auditEventsFor(ctx, {
      action: "member.removed",
      targetId: missingMembershipId,
    });
    expect(missingAudit[0]?.details).toContain("email=unknown");
  });
});

describe("Profiles, allowlist bootstrap, and platform bans", () => {
  test("PLATFORM_ADMIN_EMAILS bootstrap edge cases: empty allowlist, existing promotion idempotency, blocked states, expired-ban lift, autojoin order", async () => {
    const ctx = await setupUsers();

    await withEnvValues({ PLATFORM_ADMIN_EMAILS: "  ,  " }, async () => {
      const blankId = await ctx.t.mutation(
        internal.identity.profiles.upsertProfileFromAuthUser,
        {
          authUserId: "allowlist-blank-email",
          name: "Blank Email",
          email: "   ",
        },
      );
      const blankProfile = await ctx.t.run((c) =>
        c.db.get("userProfile", blankId),
      );
      expect(blankProfile?.privileges ?? []).toEqual([]);
      const normalId = await ctx.t.mutation(
        internal.identity.profiles.upsertProfileFromAuthUser,
        {
          authUserId: "allowlist-empty-entries",
          name: "Normal Email",
          email: "nobody@example.test",
        },
      );
      const normalProfile = await ctx.t.run((c) =>
        c.db.get("userProfile", normalId),
      );
      expect(normalProfile?.privileges ?? []).toEqual([]);
      expect(
        await auditEventsFor(ctx, {
          action: "profile.bootstrapAdmin",
          targetId: normalId,
        }),
      ).toHaveLength(0);
      expect(
        await auditEventsFor(ctx, {
          action: "profile.bootstrapAdmin",
          targetId: blankId,
        }),
      ).toHaveLength(0);
    });

    const existingId = await withEnvValues(
      { PLATFORM_ADMIN_EMAILS: undefined },
      async () =>
        await ctx.t.mutation(
          internal.identity.profiles.upsertProfileFromAuthUser,
          {
            authUserId: "allowlist-existing",
            name: "Promote Existing",
            email: "promote@example.test",
          },
        ),
    );
    expect(
      (await ctx.t.run((c) => c.db.get("userProfile", existingId)))
        ?.privileges ?? [],
    ).toEqual([]);

    await withEnvValues(
      {
        PLATFORM_ADMIN_EMAILS:
          " Promote@Example.test, priv@example.test, tombstone@example.test, suspended@example.test, expired@example.test , ,",
      },
      async () => {
        const promoted = await ctx.t.mutation(
          internal.identity.profiles.upsertProfileFromAuthUser,
          {
            authUserId: "allowlist-existing",
            name: "Promote Existing Updated",
            email: "promote@example.test",
            emailVerified: true,
          },
        );
        expect(promoted).toBe(existingId);
        const profile = await ctx.t.run((c) =>
          c.db.get("userProfile", existingId),
        );
        expect(profile).toMatchObject({
          name: "Promote Existing Updated",
          privileges: ["platform.admin", "org.create"],
        });
        const bootstrapAudits = await auditEventsFor(ctx, {
          action: "profile.bootstrapAdmin",
          targetId: existingId,
        });
        expect(bootstrapAudits).toHaveLength(1);
        expect(bootstrapAudits[0]?.details).toBe("promote@example.test");

        // Same name/email replay is a pure no-op and does not re-audit.
        await ctx.t.mutation(
          internal.identity.profiles.upsertProfileFromAuthUser,
          {
            authUserId: "allowlist-existing",
            name: "Promote Existing Updated",
            email: "promote@example.test",
            emailVerified: true,
          },
        );
        expect(
          await auditEventsFor(ctx, {
            action: "profile.bootstrapAdmin",
            targetId: existingId,
          }),
        ).toHaveLength(1);

        const alreadyPrivilegedId = await createProfileOnly(ctx.t, {
          userId: "already-privileged",
          name: "Already Privileged",
          email: "priv@example.test",
          privileges: ["org.create"],
        });
        await ctx.t.mutation(
          internal.identity.profiles.upsertProfileFromAuthUser,
          {
            authUserId: "already-privileged",
            name: "Already Privileged",
            email: "priv@example.test",
          },
        );
        expect(
          (await ctx.t.run((c) => c.db.get("userProfile", alreadyPrivilegedId)))
            ?.privileges,
        ).toEqual(["org.create"]);

        const tombstoneId = await createProfileOnly(ctx.t, {
          userId: "allowlist-tombstone",
          name: "Tombstone",
          email: "tombstone@example.test",
          accountDeletedAt: Date.now(),
        });
        await ctx.t.mutation(
          internal.identity.profiles.upsertProfileFromAuthUser,
          {
            authUserId: "allowlist-tombstone",
            name: "Tombstone",
            email: "tombstone@example.test",
          },
        );
        expect(
          (await ctx.t.run((c) => c.db.get("userProfile", tombstoneId)))
            ?.privileges ?? [],
        ).toEqual([]);

        const suspendedId = await createProfileOnly(ctx.t, {
          userId: "allowlist-suspended",
          name: "Suspended",
          email: "suspended@example.test",
          accountStatus: "suspended",
        });
        await ctx.t.mutation(
          internal.identity.profiles.upsertProfileFromAuthUser,
          {
            authUserId: "allowlist-suspended",
            name: "Suspended",
            email: "suspended@example.test",
          },
        );
        expect(
          (await ctx.t.run((c) => c.db.get("userProfile", suspendedId)))
            ?.privileges ?? [],
        ).toEqual([]);

        const expiredBanId = await createProfileOnly(ctx.t, {
          userId: "allowlist-expired-ban",
          name: "Expired Ban",
          email: "expired@example.test",
          accountStatus: "suspended",
          banExpiresAt: Date.now() - 1_000,
        });
        await ctx.t.mutation(
          internal.identity.profiles.upsertProfileFromAuthUser,
          {
            authUserId: "allowlist-expired-ban",
            name: "Expired Ban",
            email: "expired@example.test",
            emailVerified: true,
          },
        );
        expect(
          (await ctx.t.run((c) => c.db.get("userProfile", expiredBanId)))
            ?.privileges,
        ).toEqual(["platform.admin", "org.create"]);
        expect(
          await auditEventsFor(ctx, {
            action: "profile.bootstrapAdmin",
            targetId: expiredBanId,
          }),
        ).toHaveLength(1);
      },
    );

    const earlyOrg = await createOrg(ctx, "Auto Join Early");
    const lateOrg = await createOrg(ctx, "Auto Join Late");
    await ctx.t.run(async (c) => {
      await c.db.patch("organizations", earlyOrg, { autoJoinRole: "member" });
      await c.db.patch("organizations", lateOrg, { autoJoinRole: "member" });
    });
    const autoId = await withEnvValues(
      { PLATFORM_ADMIN_EMAILS: " auto@example.test " },
      async () =>
        await ctx.t.mutation(
          internal.identity.profiles.upsertProfileFromAuthUser,
          {
            authUserId: "autojoin-new-profile",
            name: "Auto Join New",
            email: "auto@example.test",
          },
        ),
    );
    const autoMemberships = await ctx.t.run((c) =>
      c.db
        .query("memberships")
        .withIndex("by_user", (q) => q.eq("userProfileId", autoId))
        .collect(),
    );
    expect(autoMemberships.map((m) => m.organizationId)).toEqual([
      earlyOrg,
      lateOrg,
    ]);
    expect(
      autoMemberships.every(
        (m) => m.role === "member" && m.status === "active",
      ),
    ).toBe(true);
    const autoAudits = await ctx.t.run(async (c) => {
      const rows = await c.db.query("auditEvents").collect();
      return rows.filter(
        (r) => r.action === "member.autoJoined" && r.actorProfileId === autoId,
      );
    });
    expect(autoAudits).toHaveLength(2);
    expect(autoAudits.map((a) => a.organizationId)).toEqual([
      earlyOrg,
      lateOrg,
    ]);
  });

  test("platform ban/unban edges: non-admin, self, missing target, default reason, admin counts, session pagination, applyProfileBanState", async () => {
    const ctx = await setupUsers();

    await expect(
      ctx.tHarley.mutation(api.identity.profiles.requestBanUser, {
        profileId: ctx.makerId,
      }),
    ).rejects.toThrow(/platform.admin required/);
    await expect(
      ctx.tHarley.mutation(api.identity.profiles.requestUnbanUser, {
        profileId: ctx.makerId,
      }),
    ).rejects.toThrow(/platform.admin required/);
    await expect(
      ctx.tAera.mutation(api.identity.profiles.requestBanUser, {
        profileId: ctx.aeraId,
      }),
    ).rejects.toThrow(/yourself/);

    const missingProfileId = await createProfileOnly(ctx.t, {
      userId: "ban-missing-target",
      name: "Ban Missing",
      email: "ban-missing@example.test",
    });
    await ctx.t.run((c) => c.db.delete("userProfile", missingProfileId));
    await expect(
      ctx.tAera.mutation(api.identity.profiles.requestBanUser, {
        profileId: missingProfileId,
      }),
    ).rejects.toThrow(/User profile not found/);
    await expect(
      ctx.tAera.mutation(api.identity.profiles.requestUnbanUser, {
        profileId: missingProfileId,
      }),
    ).rejects.toThrow(/User profile not found/);

    await ctx.tAera.mutation(api.identity.profiles.requestBanUser, {
      profileId: ctx.makerId,
    });
    let makerProfile = await ctx.t.run((c) =>
      c.db.get("userProfile", ctx.makerId),
    );
    expect(makerProfile).toMatchObject({
      accountStatus: "suspended",
      banReason: "No reason provided",
    });
    const makerAuth = await ctx.t.run(async (c) => {
      const user = await c.runQuery(components.betterAuth.adapter.findOne, {
        model: "user",
        where: [{ field: "_id", value: ctx.makerAuthId }],
      });
      return user as {
        banned?: boolean | null;
        banReason?: string | null;
        banExpires?: number | null;
      } | null;
    });
    expect(makerAuth?.banned).toBe(true);
    expect(makerAuth?.banReason).toBe("No reason provided");
    expect(makerAuth?.banExpires).toBeNull();
    const banAudit = await auditEventsFor(ctx, {
      action: "profile.ban",
      targetId: ctx.makerId,
    });
    expect(banAudit.at(-1)?.details).toBe("No reason provided");

    await ctx.tAera.mutation(api.identity.profiles.requestUnbanUser, {
      profileId: ctx.makerId,
    });
    makerProfile = await ctx.t.run((c) => c.db.get("userProfile", ctx.makerId));
    expect(makerProfile?.accountStatus).toBe("active");
    expect(makerProfile?.banReason).toBeUndefined();
    const unbanAudit = await auditEventsFor(ctx, {
      action: "profile.unban",
      targetId: ctx.makerId,
    });
    expect(unbanAudit.at(-1)?.details).toBe("No reason provided");

    const activeAdmin = await createAuthUser(ctx, {
      name: "Active Second Admin",
      email: "active-admin@example.test",
      privileges: ["platform.admin"],
    });
    const expiredAdminId = await createProfileOnly(ctx.t, {
      userId: "expired-platform-admin",
      name: "Expired Platform Admin",
      email: "expired-admin@example.test",
      privileges: ["platform.admin"],
      accountStatus: "suspended",
      banExpiresAt: Date.now() - 1_000,
    });
    const suspendedAdminId = await createProfileOnly(ctx.t, {
      userId: "suspended-platform-admin",
      name: "Suspended Platform Admin",
      email: "suspended-admin@example.test",
      privileges: ["platform.admin"],
      accountStatus: "suspended",
    });
    expect(expiredAdminId).toBeDefined();

    await ctx.tAera.mutation(api.identity.profiles.requestBanUser, {
      profileId: activeAdmin.profileId,
      reason: "admin cleanup",
    });
    expect(
      (await ctx.t.run((c) => c.db.get("userProfile", activeAdmin.profileId)))
        ?.accountStatus,
    ).toBe("suspended");

    // Re-banning an already-suspended platform admin skips the last-admin count.
    await ctx.tAera.mutation(api.identity.profiles.requestBanUser, {
      profileId: suspendedAdminId,
      reason: "still suspended",
    });
    expect(
      (await ctx.t.run((c) => c.db.get("userProfile", suspendedAdminId)))
        ?.banReason,
    ).toBe("still suspended");

    const sessionUser = await createAuthUser(ctx, {
      name: "Session Pagination",
      email: "session-pagination@example.test",
    });
    await ctx.t.run(async (c) => {
      for (let i = 0; i < 105; i++) {
        await c.runMutation(components.betterAuth.adapter.create, {
          input: {
            model: "session",
            data: {
              userId: sessionUser.authId,
              token: `session-pagination-${i}`,
              expiresAt: Date.now() + HOUR,
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
          },
        });
      }
    });
    expect(await countSessions(ctx.t, sessionUser.authId)).toBe(105);
    await ctx.tAera.mutation(api.identity.profiles.requestBanUser, {
      profileId: sessionUser.profileId,
      reason: "revoke all sessions",
    });
    expect(await countSessions(ctx.t, sessionUser.authId)).toBe(0);

    await ctx.t.mutation(internal.identity.profiles.applyProfileBanState, {
      profileId: ctx.harleyId,
      suspended: true,
      reason: "apply test",
      expiresAt: Date.now() + 60_000,
    });
    expect(
      (await ctx.t.run((c) => c.db.get("userProfile", ctx.harleyId)))
        ?.accountStatus,
    ).toBe("suspended");
    await ctx.t.mutation(internal.identity.profiles.applyProfileBanState, {
      profileId: ctx.harleyId,
      suspended: false,
    });
    expect(
      (await ctx.t.run((c) => c.db.get("userProfile", ctx.harleyId)))
        ?.accountStatus,
    ).toBe("active");
    await expect(
      ctx.t.mutation(internal.identity.profiles.applyProfileBanState, {
        profileId: missingProfileId,
        suspended: true,
      }),
    ).rejects.toThrow(/User profile not found/);
  });

  test("updateMyProfile fileId claiming, replacement release, validation errors, no-op, and rate limiting", async () => {
    const ctx = await setupUsers();
    const clean1 = await insertFileRecord(ctx.t, {
      uploadedBy: ctx.makerId,
      moderationStatus: "clean",
      originalName: "clean-one.png",
    });
    const clean2 = await insertFileRecord(ctx.t, {
      uploadedBy: ctx.makerId,
      moderationStatus: "clean",
      originalName: "clean-two.png",
    });

    await ctx.tMaker.mutation(api.identity.profiles.updateMyProfile, {
      profilePicFileId: clean1.fileId,
    });
    expect(
      (await ctx.t.run((c) => c.db.get("fileRecords", clean1.fileId)))?.status,
    ).toBe("claimed");
    expect(
      (await ctx.t.run((c) => c.db.get("userProfile", ctx.makerId)))
        ?.profilePic,
    ).toBe(clean1.storageId);
    const profileDto = await ctx.tMaker.query(
      api.identity.profiles.getMyProfile,
      {},
    );
    expect(profileDto.profilePicUrl).toEqual(expect.any(String));
    expect(profileDto).not.toHaveProperty("profilePic");

    await ctx.tMaker.mutation(api.identity.profiles.updateMyProfile, {
      profilePicFileId: clean2.fileId,
    });
    const firstAfterReplace = await ctx.t.run((c) =>
      c.db.get("fileRecords", clean1.fileId),
    );
    expect(firstAfterReplace?.status).toBe("pending");
    expect(firstAfterReplace?.claimedByType).toBeUndefined();
    expect(firstAfterReplace?.claimedById).toBeUndefined();
    expect(
      (await ctx.t.run((c) => c.db.get("fileRecords", clean2.fileId)))?.status,
    ).toBe("claimed");
    expect(
      (await ctx.t.run((c) => c.db.get("userProfile", ctx.makerId)))
        ?.profilePic,
    ).toBe(clean2.storageId);

    // Idempotent same-entity re-claim keeps the claim.
    await ctx.tMaker.mutation(api.identity.profiles.updateMyProfile, {
      profilePicFileId: clean2.fileId,
    });
    expect(
      (await ctx.t.run((c) => c.db.get("fileRecords", clean2.fileId)))?.status,
    ).toBe("claimed");
    const auditsBeforeErrors = (
      await auditEventsFor(ctx, {
        action: "profile.updated",
        targetId: ctx.makerId,
      })
    ).length;
    expect(auditsBeforeErrors).toBe(3);

    await expect(
      ctx.tMaker.mutation(api.identity.profiles.updateMyProfile, {
        profilePic: clean1.storageId,
        profilePicFileId: clean2.fileId,
      }),
    ).rejects.toThrow(/Specify only one/);

    const deletedFile = await insertFileRecord(ctx.t, {
      uploadedBy: ctx.makerId,
      moderationStatus: "clean",
    });
    await ctx.t.run((c) => c.db.delete("fileRecords", deletedFile.fileId));
    await expect(
      ctx.tMaker.mutation(api.identity.profiles.updateMyProfile, {
        profilePicFileId: deletedFile.fileId,
      }),
    ).rejects.toThrow(/File not found/);

    const failedFile = await insertFileRecord(ctx.t, {
      uploadedBy: ctx.makerId,
      moderationStatus: "failed",
    });
    await expect(
      ctx.tMaker.mutation(api.identity.profiles.updateMyProfile, {
        profilePicFileId: failedFile.fileId,
      }),
    ).rejects.toThrow(/moderation failed/);

    const skippedFile = await insertFileRecord(ctx.t, {
      uploadedBy: ctx.makerId,
      moderationStatus: "skipped",
    });
    await expect(
      ctx.tMaker.mutation(api.identity.profiles.updateMyProfile, {
        profilePicFileId: skippedFile.fileId,
      }),
    ).rejects.toThrow(/skipped/);

    await ctx.tMaker.mutation(api.identity.profiles.updateMyProfile, {});
    expect(
      (
        await auditEventsFor(ctx, {
          action: "profile.updated",
          targetId: ctx.makerId,
        })
      ).length,
    ).toBe(auditsBeforeErrors);

    await expect(
      ctx.tMaker.mutation(api.identity.profiles.updateMyProfile, {
        name: "x".repeat(201),
      }),
    ).rejects.toThrow(/at most 200/);
    await expect(
      ctx.tMaker.mutation(api.identity.profiles.updateMyProfile, {
        name: "Bad\nName",
      }),
    ).rejects.toThrow(/control characters/);
    await expect(
      ctx.tMaker.mutation(api.identity.profiles.updateMyProfile, {
        name: "   ",
      }),
    ).rejects.toThrow(/empty/);
  });

  test("updateMyProfile enforces the per-user rate limit", async () => {
    const ctx = await setupUsers();
    let allowed = 0;
    let limited = 0;
    for (let i = 0; i < 16; i++) {
      try {
        await ctx.tHarley.mutation(api.identity.profiles.updateMyProfile, {
          name: `Rate Name ${i}`,
        });
        allowed++;
      } catch (error) {
        limited++;
        expect(String(error)).toMatch(/RateLimited|rate/i);
      }
    }
    expect(allowed).toBeGreaterThan(0);
    expect(limited).toBeGreaterThan(0);
  });
});

describe("Calendar frame and read model", () => {
  test("calendar authn/authz matrix and display-only roles", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Calendar Authz Edge Lab");
    await insertMembership(ctx.t, org, ctx.harleyId, "member");
    await insertResourceFixture(ctx.t, {
      organizationId: org,
      name: "Calendar Authz Room",
    });

    const admin = await createProfileOnly(ctx.t, {
      userId: "calendar-authz-admin",
      name: "Calendar Admin",
      email: "calendar-admin@example.test",
    });
    const staff = await createProfileOnly(ctx.t, {
      userId: "calendar-authz-staff",
      name: "Calendar Staff",
      email: "calendar-staff@example.test",
    });
    const platformAdmin = await createProfileOnly(ctx.t, {
      userId: "calendar-authz-platform",
      name: "Calendar Platform",
      email: "calendar-platform@example.test",
      privileges: ["platform.admin"],
    });
    const orgCreator = await createProfileOnly(ctx.t, {
      userId: "calendar-authz-creator",
      name: "Calendar Creator",
      email: "calendar-creator@example.test",
      privileges: ["org.create"],
    });
    const suspended = await createProfileOnly(ctx.t, {
      userId: "calendar-authz-suspended",
      name: "Calendar Suspended",
      email: "calendar-suspended@example.test",
      accountStatus: "suspended",
    });
    const expired = await createProfileOnly(ctx.t, {
      userId: "calendar-authz-expired",
      name: "Calendar Expired",
      email: "calendar-expired@example.test",
      accountStatus: "suspended",
      banExpiresAt: Date.now() - 1_000,
    });
    const suspendedMembership = await createProfileOnly(ctx.t, {
      userId: "calendar-authz-suspended-membership",
      name: "Calendar Suspended Membership",
      email: "calendar-suspended-membership@example.test",
    });
    await createProfileOnly(ctx.t, {
      userId: "calendar-authz-nonmember",
      name: "Calendar NonMember",
      email: "calendar-nonmember@example.test",
    });
    await insertMembership(ctx.t, org, admin, "admin");
    await insertMembership(ctx.t, org, staff, "staff");
    await insertMembership(ctx.t, org, platformAdmin, "member");
    await insertMembership(ctx.t, org, orgCreator, "member");
    await insertMembership(ctx.t, org, suspended, "member");
    await insertMembership(ctx.t, org, expired, "member");
    await insertMembership(
      ctx.t,
      org,
      suspendedMembership,
      "member",
      "suspended",
    );

    const archivedOrg = await createOrg(ctx, "Calendar Authz Archived Org");
    await ctx.t.run((c) =>
      c.db.patch("organizations", archivedOrg, { status: "archived" }),
    );
    const deletedOrg = await createOrg(ctx, "Calendar Authz Deleted Org");
    await ctx.t.run((c) => c.db.delete("organizations", deletedOrg));

    const base = Date.now() + 2 * DAY;
    const start = base;
    const end = base + DAY;
    const tAdmin = ctx.t.withIdentity({
      subject: "calendar-authz-admin",
      name: "Calendar Admin",
    });
    const tStaff = ctx.t.withIdentity({
      subject: "calendar-authz-staff",
      name: "Calendar Staff",
    });
    const tPlatform = ctx.t.withIdentity({
      subject: "calendar-authz-platform",
      name: "Calendar Platform",
    });
    const tCreator = ctx.t.withIdentity({
      subject: "calendar-authz-creator",
      name: "Calendar Creator",
    });
    const tSuspended = ctx.t.withIdentity({
      subject: "calendar-authz-suspended",
      name: "Calendar Suspended",
    });
    const tExpired = ctx.t.withIdentity({
      subject: "calendar-authz-expired",
      name: "Calendar Expired",
    });
    const tSuspendedMembership = ctx.t.withIdentity({
      subject: "calendar-authz-suspended-membership",
      name: "Calendar Suspended Membership",
    });
    const tNonMember = ctx.t.withIdentity({
      subject: "calendar-authz-nonmember",
      name: "Calendar NonMember",
    });
    const tGhost = ctx.t.withIdentity({
      subject: "calendar-authz-ghost",
      name: "Calendar Ghost",
    });

    await expect(
      ctx.t.query(api.calendar.booking.getCalendarFrame, {
        organizationId: org,
      }),
    ).rejects.toThrow(/Unauthenticated call/);
    await expect(
      ctx.t.query(api.calendar.booking.getCalendarBookings, {
        organizationId: org,
        startTime: start,
        endTime: end,
        tab: "services",
      }),
    ).rejects.toThrow(/Unauthenticated call/);
    await expect(
      tGhost.query(api.calendar.booking.getCalendarFrame, {
        organizationId: org,
      }),
    ).rejects.toThrow(/User profile not found/);
    await expect(
      tNonMember.query(api.calendar.booking.getCalendarFrame, {
        organizationId: org,
      }),
    ).rejects.toThrow(/Not a member of this organization/);
    await expect(
      tSuspendedMembership.query(api.calendar.booking.getCalendarFrame, {
        organizationId: org,
      }),
    ).rejects.toThrow(/Account suspended/);
    await expect(
      tSuspended.query(api.calendar.booking.getCalendarFrame, {
        organizationId: org,
      }),
    ).rejects.toThrow(/Account suspended/);
    await expect(
      ctx.tMaker.query(api.calendar.booking.getCalendarFrame, {
        organizationId: archivedOrg,
      }),
    ).rejects.toThrow(/Organization archived/);
    await expect(
      ctx.tMaker.query(api.calendar.booking.getCalendarBookings, {
        organizationId: archivedOrg,
        startTime: start,
        endTime: end,
        tab: "resources",
      }),
    ).rejects.toThrow(/Organization archived/);
    await expect(
      ctx.tMaker.query(api.calendar.booking.getCalendarFrame, {
        organizationId: deletedOrg,
      }),
    ).rejects.toThrow(/Organization not found/);
    await expect(
      ctx.tAera.query(api.calendar.booking.getCalendarFrame, {
        organizationId: org,
      }),
    ).rejects.toThrow(/Not a member of this organization/);

    const roleCases: Array<[string, TestActor, string, number]> = [
      ["owner", ctx.tMaker, "admin", 1],
      ["admin", tAdmin, "admin", 1],
      ["staff", tStaff, "maker", 1],
      ["platform admin member", tPlatform, "admin", 1],
      ["org.create member", tCreator, "maker", 0],
      ["member", ctx.tHarley, "client", 0],
      ["expired ban member", tExpired, "client", 0],
    ];
    for (const [label, actor, role, resourceCount] of roleCases) {
      const frame = await actor.query(api.calendar.booking.getCalendarFrame, {
        organizationId: org,
      });
      expect(frame.role, label).toBe(role);
      expect(frame.resources, label).toHaveLength(resourceCount);
      await expect(
        actor.query(api.calendar.booking.getCalendarBookings, {
          organizationId: org,
          startTime: start,
          endTime: end,
          tab: "services",
        }),
      ).resolves.toEqual([]);
      await expect(
        actor.query(api.calendar.booking.getCalendarBookings, {
          organizationId: org,
          startTime: start,
          endTime: end,
          tab: "resources",
        }),
      ).resolves.toEqual([]);
    }

    const defaultMemberFrame = await ctx.tHarley.query(
      api.calendar.booking.getCalendarFrame,
      {},
    );
    expect(defaultMemberFrame.role).toBe("client");
    await expect(
      tNonMember.query(api.calendar.booking.getCalendarFrame, {}),
    ).rejects.toThrow(/Organization required/);
    await expect(
      tSuspendedMembership.query(api.calendar.booking.getCalendarFrame, {}),
    ).rejects.toThrow(/Organization required/);
  });

  test("calendar frame sorting, service category derivation, visibility, moderation, and unavailable status", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Calendar Frame Edge Lab");
    await insertMembership(ctx.t, org, ctx.harleyId, "member");

    const resourceBeta = await insertResourceFixture(ctx.t, {
      organizationId: org,
      name: "beta room",
      status: "available",
    });
    const resourceAlpha1 = await insertResourceFixture(ctx.t, {
      organizationId: org,
      name: "Alpha Room",
      status: "unavailable",
    });
    const resourceAlpha2 = await insertResourceFixture(ctx.t, {
      organizationId: org,
      name: "alpha room",
      status: "maintenance",
    });

    const books = await ctx.t.run(async (c) => {
      const flat = await c.db.insert("priceBooks", {
        organizationId: org,
        name: "Calendar Flat Book",
        currency: "PHP",
        version: 1,
        status: "active",
      });
      await c.db.insert("priceItems", {
        priceBookId: flat,
        itemId: "flat-item",
        kind: "flat",
        amountCents: 10_000,
      });
      const time = await c.db.insert("priceBooks", {
        organizationId: org,
        name: "Calendar Time Book",
        currency: "PHP",
        version: 1,
        status: "active",
      });
      await c.db.insert("priceItems", {
        priceBookId: time,
        itemId: "time-item",
        kind: "time",
        setupFeeCents: 10_000,
        timeRateCents: 20_000,
        unitName: "hour",
      });
      const empty = await c.db.insert("priceBooks", {
        organizationId: org,
        name: "Calendar Empty Book",
        currency: "PHP",
        version: 1,
        status: "active",
      });
      return { flat, time, empty };
    });

    const eBeta = await insertEventTypeFixture(ctx.t, {
      organizationId: org,
      name: "beta workshop",
      slug: "beta-workshop",
      priceBookId: books.flat,
    });
    const eSame2 = await insertEventTypeFixture(ctx.t, {
      organizationId: org,
      name: "same name",
      slug: "same-name-2",
      priceBookId: books.flat,
    });
    const eAlpha = await insertEventTypeFixture(ctx.t, {
      organizationId: org,
      name: "Alpha Workshop",
      slug: "alpha-workshop",
      priceBookId: books.time,
    });
    const eSame1 = await insertEventTypeFixture(ctx.t, {
      organizationId: org,
      name: "Same Name",
      slug: "same-name-1",
      priceBookId: books.empty,
    });
    const eUnlisted = await insertEventTypeFixture(ctx.t, {
      organizationId: org,
      name: "Unlisted",
      slug: "unlisted",
      visibility: "unlisted",
    });
    const eUnavailable = await insertEventTypeFixture(ctx.t, {
      organizationId: org,
      name: "Unavailable",
      slug: "unavailable",
      availability: "unavailable",
    });
    await insertEventTypeFixture(ctx.t, {
      organizationId: org,
      name: "Private",
      slug: "private",
      visibility: "private",
    });
    await insertEventTypeFixture(ctx.t, {
      organizationId: org,
      name: "Pending",
      slug: "pending",
      moderationStatus: "pending",
    });
    await insertEventTypeFixture(ctx.t, {
      organizationId: org,
      name: "Flagged",
      slug: "flagged",
      moderationStatus: "flagged",
    });
    await insertEventTypeFixture(ctx.t, {
      organizationId: org,
      name: "Failed",
      slug: "failed",
      moderationStatus: "failed",
    });
    await insertEventTypeFixture(ctx.t, {
      organizationId: org,
      name: "Archived",
      slug: "archived",
      status: "archived",
    });

    const ownerFrame = await ctx.tMaker.query(
      api.calendar.booking.getCalendarFrame,
      { organizationId: org },
    );
    expect(ownerFrame.resources).toEqual([
      {
        _id: resourceAlpha1,
        name: "Alpha Room",
        category: "room",
        description: "calendar fixture",
        status: "Unavailable",
      },
      {
        _id: resourceAlpha2,
        name: "alpha room",
        category: "room",
        description: "calendar fixture",
        status: "Under Maintenance",
      },
      {
        _id: resourceBeta,
        name: "beta room",
        category: "room",
        description: "calendar fixture",
        status: "Available",
      },
    ]);
    const expectedStaffNames = [
      "Alpha Workshop",
      "beta workshop",
      "Failed",
      "Flagged",
      "Pending",
      "Private",
      "same name",
      "Same Name",
      "Unavailable",
      "Unlisted",
    ];
    expect(ownerFrame.services.map((s) => s.name)).toEqual(expectedStaffNames);
    expect(ownerFrame.services.slice(0, 2).map((s) => s._id)).toEqual([
      eAlpha,
      eBeta,
    ]);

    const memberFrame = await ctx.tHarley.query(
      api.calendar.booking.getCalendarFrame,
      { organizationId: org },
    );
    expect(memberFrame.resources).toEqual([]);
    expect(memberFrame.services.map((s) => s._id)).toEqual([
      eAlpha,
      eBeta,
      eSame2,
      eSame1,
      eUnavailable,
      eUnlisted,
    ]);
    expect(memberFrame.services.find((s) => s._id === eAlpha)).toMatchObject({
      status: "Available",
      serviceCategoryType: "FABRICATION",
    });
    expect(memberFrame.services.find((s) => s._id === eSame1)).toMatchObject({
      status: "Available",
      serviceCategoryType: "WORKSHOP",
    });
    expect(
      memberFrame.services.find((s) => s._id === eUnavailable),
    ).toMatchObject({
      status: "Unavailable",
      serviceCategoryType: "WORKSHOP",
    });

    const staffFrame = await ctx.tMaker.query(
      api.calendar.booking.getCalendarFrame,
      { organizationId: org },
    );
    expect(staffFrame.services.map((s) => s.name)).toEqual(expectedStaffNames);
  });

  test("calendar services tab: occurrences, legacy lines, moderation, member privacy, placeholders, ordering, Unknown Client", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Calendar Services Edge Lab");
    await insertMembership(ctx.t, org, ctx.harleyId, "member");
    const danaProfileId = await createProfileOnly(ctx.t, {
      userId: "calendar-dana-profile",
      name: "Dana Member",
      email: "dana-calendar@example.test",
    });
    await insertMembership(ctx.t, org, danaProfileId, "member");
    const tDana = ctx.t.withIdentity({
      subject: "calendar-dana-profile",
      name: "Dana Member",
    });
    const orgOther = await createOrg(ctx, "Calendar Services Other Org");

    const typeA = await insertEventTypeFixture(ctx.t, {
      organizationId: org,
      name: "Type A",
      slug: "type-a",
    });
    const typeP = await insertEventTypeFixture(ctx.t, {
      organizationId: org,
      name: "Type P",
      slug: "type-p",
      visibility: "private",
    });
    const typeU = await insertEventTypeFixture(ctx.t, {
      organizationId: org,
      name: "Type U",
      slug: "type-u",
      visibility: "unlisted",
    });
    const typeArch = await insertEventTypeFixture(ctx.t, {
      organizationId: org,
      name: "Type Arch",
      slug: "type-arch",
      status: "archived",
    });
    const deletedType = await insertEventTypeFixture(ctx.t, {
      organizationId: org,
      name: "Deleted Type",
      slug: "deleted-type",
    });
    await ctx.t.run((c) => c.db.delete("eventTypes", deletedType));
    const typeOtherOrg = await insertEventTypeFixture(ctx.t, {
      organizationId: orgOther,
      name: "Other Org Type",
      slug: "other-org-type",
    });

    const now = Date.now();
    const base = now + 5 * DAY;
    const rangeStart = now - DAY;
    const rangeEnd = base + 32 * DAY;

    const occMain = await insertOccurrenceFixture(ctx.t, {
      organizationId: org,
      eventTypeId: typeA,
      startsAt: base,
      endsAt: base + HOUR,
      capacity: 1,
      registeredCount: 0,
    });
    const occFull = await insertOccurrenceFixture(ctx.t, {
      organizationId: org,
      eventTypeId: typeA,
      startsAt: base + 2 * HOUR,
      endsAt: base + 3 * HOUR,
      capacity: 2,
      registeredCount: 5,
    });
    await insertOccurrenceFixture(ctx.t, {
      organizationId: org,
      eventTypeId: typeA,
      startsAt: now - 30 * 60_000,
      endsAt: now - 10 * 60_000,
    });
    await insertOccurrenceFixture(ctx.t, {
      organizationId: org,
      eventTypeId: typeA,
      startsAt: base + 4 * HOUR,
      endsAt: base + 5 * HOUR,
      status: "cancelled",
    });
    await insertOccurrenceFixture(ctx.t, {
      organizationId: org,
      eventTypeId: typeA,
      startsAt: base + 6 * HOUR,
      endsAt: base + 7 * HOUR,
      status: "completed",
    });
    await insertOccurrenceFixture(ctx.t, {
      organizationId: org,
      eventTypeId: typeA,
      startsAt: rangeStart - 2 * DAY,
      endsAt: rangeStart + HOUR,
    });
    await insertOccurrenceFixture(ctx.t, {
      organizationId: org,
      eventTypeId: deletedType,
      startsAt: base + 8 * HOUR,
      endsAt: base + 9 * HOUR,
      capacity: 2,
    });
    const occOutside = await insertOccurrenceFixture(ctx.t, {
      organizationId: org,
      eventTypeId: typeA,
      startsAt: rangeStart - 40 * DAY,
      endsAt: rangeStart - 39 * DAY,
    });
    const deletedOccurrence = await insertOccurrenceFixture(ctx.t, {
      organizationId: org,
      eventTypeId: typeA,
      startsAt: base + 25 * DAY,
      endsAt: base + 25 * DAY + HOUR,
    });
    const otherOrgOccurrence = await insertOccurrenceFixture(ctx.t, {
      organizationId: orgOther,
      eventTypeId: typeOtherOrg,
      startsAt: base + 26 * DAY,
      endsAt: base + 26 * DAY + HOUR,
    });

    const bMainOcc = await insertBookingFixture(ctx.t, {
      organizationId: org,
      participantProfileId: ctx.harleyId,
      title: "Harley Main Occurrence",
      occurrenceId: occMain,
      eventTypeId: typeA,
    });
    const bDanaOcc = await insertBookingFixture(ctx.t, {
      organizationId: org,
      participantProfileId: danaProfileId,
      title: "Dana Occurrence",
      occurrenceId: occFull,
      eventTypeId: typeA,
    });
    const bDanaFallbackOccurrence = await insertBookingFixture(ctx.t, {
      organizationId: org,
      participantProfileId: danaProfileId,
      title: "Dana Fallback Occurrence",
      occurrenceId: occMain,
    });
    const bRejected = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: ctx.harleyId,
        title: "Harley Rejected",
        status: "rejected",
        eventTypeId: typeA,
      },
      [{ startsAt: base + 10 * DAY, endsAt: base + 10 * DAY + HOUR }],
    );
    const bCancelled = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: ctx.harleyId,
        title: "Harley Cancelled",
        status: "cancelled",
        eventTypeId: typeA,
      },
      [{ startsAt: base + 11 * DAY, endsAt: base + 11 * DAY + HOUR }],
    );
    const bPendingMod = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: ctx.harleyId,
        title: "Harley Pending Moderation",
        moderationStatus: "pending",
        eventTypeId: typeA,
      },
      [{ startsAt: base + 12 * DAY, endsAt: base + 12 * DAY + HOUR }],
    );
    const bFlaggedMod = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: ctx.harleyId,
        title: "Harley Flagged Moderation",
        moderationStatus: "flagged",
        eventTypeId: typeA,
      },
      [{ startsAt: base + 12.5 * DAY, endsAt: base + 12.5 * DAY + HOUR }],
    );
    const bFailedMod = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: ctx.harleyId,
        title: "Harley Failed Moderation",
        moderationStatus: "failed",
        eventTypeId: typeA,
      },
      [{ startsAt: base + 13 * DAY, endsAt: base + 13 * DAY + HOUR }],
    );
    const bPrivate = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: ctx.harleyId,
        title: "Harley Private Type",
        eventTypeId: typeP,
      },
      [{ startsAt: base + 14 * DAY, endsAt: base + 14 * DAY + HOUR }],
    );
    const bArchived = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: ctx.harleyId,
        title: "Harley Archived Type",
        eventTypeId: typeArch,
      },
      [{ startsAt: base + 15 * DAY, endsAt: base + 15 * DAY + HOUR }],
    );
    const bUnlisted = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: ctx.harleyId,
        title: "Harley Unlisted Type",
        eventTypeId: typeU,
      },
      [{ startsAt: base + 16 * DAY, endsAt: base + 16 * DAY + HOUR }],
    );
    const bDangling1 = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: ctx.harleyId,
        title: "Harley Dangling Type One",
        eventTypeId: deletedType,
      },
      [{ startsAt: base + 17 * DAY, endsAt: base + 17 * DAY + HOUR }],
    );
    const bDangling2 = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: ctx.harleyId,
        title: "Harley Dangling Type Two",
        eventTypeId: deletedType,
      },
      [{ startsAt: base + 17.5 * DAY, endsAt: base + 17.5 * DAY + HOUR }],
    );
    const bLegacySlug = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: ctx.harleyId,
        title: "Harley Legacy Slug",
      },
      [
        {
          itemId: "type-a",
          startsAt: base + 20 * DAY,
          endsAt: base + 20 * DAY + HOUR,
        },
        {
          itemId: "type-a",
          startsAt: base + 19 * DAY,
          endsAt: base + 19 * DAY + 2 * HOUR,
        },
        {
          itemId: "type-a",
          startsAt: base + 21 * DAY,
          endsAt: base + 22 * DAY,
        },
      ],
    );
    const bLegacyUnknown = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: ctx.harleyId,
        title: "Harley Legacy Unknown",
      },
      [
        {
          itemId: "missing-slug",
          startsAt: base + 23 * DAY,
          endsAt: base + 23 * DAY + HOUR,
        },
      ],
    );
    const bOccurrenceOutside = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: ctx.harleyId,
        title: "Harley Occurrence Outside",
        eventTypeId: typeA,
        occurrenceId: occOutside,
      },
      [{ startsAt: base + 24 * DAY, endsAt: base + 24 * DAY + HOUR }],
    );
    const bOccurrenceDeleted = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: ctx.harleyId,
        title: "Harley Occurrence Deleted",
        eventTypeId: typeA,
        occurrenceId: deletedOccurrence,
      },
      [{ startsAt: base + 25 * DAY, endsAt: base + 25 * DAY + HOUR }],
    );
    await ctx.t.run((c) => c.db.delete("occurrences", deletedOccurrence));
    const bOccurrenceOtherOrg = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: ctx.harleyId,
        title: "Harley Occurrence Other Org",
        eventTypeId: typeA,
        occurrenceId: otherOrgOccurrence,
      },
      [{ startsAt: base + 26 * DAY, endsAt: base + 26 * DAY + HOUR }],
    );
    const bDanglingBooking = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: ctx.harleyId,
        title: "Harley Deleted Booking",
        eventTypeId: typeA,
      },
      [
        { startsAt: base + 27 * DAY, endsAt: base + 27 * DAY + HOUR },
        { startsAt: base + 27.5 * DAY, endsAt: base + 27.5 * DAY + HOUR },
      ],
    );
    await ctx.t.run((c) => c.db.delete("bookings", bDanglingBooking.bookingId));
    await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: ctx.harleyId,
        title: "Harley Out Of Range Line",
        eventTypeId: typeA,
      },
      [
        {
          startsAt: rangeStart - 10 * DAY,
          endsAt: rangeStart - 9 * DAY,
        },
      ],
    );
    await ctx.t.run((c) =>
      c.db.insert("bookings", {
        organizationId: orgOther,
        kind: "event",
        eventTypeId: typeOtherOrg,
        occurrenceId: occMain,
        participantProfileId: danaProfileId,
        title: "Cross Org Occurrence Booking",
        description: "calendar fixture",
        notes: "",
        status: "pending",
        totalCents: 0,
        totalPaidCents: 0,
        stockAllocated: false,
      }),
    );
    const missingProfile = await createProfileOnly(ctx.t, {
      userId: "calendar-unknown-client",
      name: "Unknown Client Source",
      email: "unknown-client@example.test",
    });
    const bUnknownClient = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: missingProfile,
        title: "Harley Unknown Client",
        eventTypeId: typeA,
      },
      [{ startsAt: base + 28 * DAY, endsAt: base + 28 * DAY + HOUR }],
    );
    await ctx.t.run((c) => c.db.delete("userProfile", missingProfile));
    const bSameParticipantSecond = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: ctx.harleyId,
        title: "Harley Same Participant",
        eventTypeId: typeA,
      },
      [{ startsAt: base + 29 * DAY, endsAt: base + 29 * DAY + HOUR }],
    );

    const range = { startTime: rangeStart, endTime: rangeEnd };

    const staffServices = await ctx.tMaker.query(
      api.calendar.booking.getCalendarBookings,
      { organizationId: org, ...range, tab: "services" },
    );
    const expectedStaffIds = [
      bMainOcc.bookingId,
      bDanaOcc.bookingId,
      bDanaFallbackOccurrence.bookingId,
      bPendingMod.bookingId,
      bFlaggedMod.bookingId,
      bFailedMod.bookingId,
      bPrivate.bookingId,
      bArchived.bookingId,
      bUnlisted.bookingId,
      bDangling1.bookingId,
      bDangling2.bookingId,
      bLegacySlug.bookingId,
      bOccurrenceDeleted.bookingId,
      bOccurrenceOtherOrg.bookingId,
      bUnknownClient.bookingId,
      bSameParticipantSecond.bookingId,
      `available-ws-${occMain}`,
      `available-ws-${occFull}`,
    ].sort();
    expect(staffServices.map((item) => item._id).sort()).toEqual(
      expectedStaffIds,
    );
    for (const excluded of [
      bRejected.bookingId,
      bCancelled.bookingId,
      bLegacyUnknown.bookingId,
      bOccurrenceOutside.bookingId,
      bDanglingBooking.bookingId,
    ]) {
      expect(staffServices.some((item) => item._id === excluded)).toBe(false);
    }
    expect(
      staffServices.find((i) => i._id === bMainOcc.bookingId),
    ).toMatchObject({
      startTime: base,
      endTime: base + HOUR,
      projectId: bMainOcc.bookingId,
      projectAlias: "Harley Main Occurrence",
      projectStatus: "pending",
      clientName: "Harley",
      serviceId: typeA,
      resourceId: null,
    });
    expect(
      staffServices.find((i) => i._id === `available-ws-${occMain}`),
    ).toMatchObject({
      startTime: base,
      endTime: base + HOUR,
      projectId: null,
      projectAlias: "Type A",
      projectStatus: "approved",
      clientName: "1 slot available",
      serviceId: typeA,
      resourceId: null,
    });
    expect(
      staffServices.find((i) => i._id === `available-ws-${occFull}`),
    ).toMatchObject({ clientName: "Full" });
    expect(
      staffServices.find((i) => i._id === bLegacySlug.bookingId),
    ).toMatchObject({
      startTime: base + 19 * DAY,
      endTime: base + 22 * DAY,
      serviceId: typeA,
    });
    expect(
      staffServices.find((i) => i._id === bUnknownClient.bookingId),
    ).toMatchObject({ clientName: "Unknown Client" });
    expect(
      staffServices.find((i) => i._id === bDanaFallbackOccurrence.bookingId),
    ).toMatchObject({ serviceId: typeA, clientName: "Dana Member" });
    expect(
      staffServices.find((i) => i._id === bDangling1.bookingId),
    ).toMatchObject({ serviceId: deletedType });
    expect(
      staffServices.find((i) => i._id === bDangling2.bookingId),
    ).toMatchObject({ serviceId: deletedType });
    expect(
      staffServices.find((i) => i._id === bOccurrenceDeleted.bookingId),
    ).toMatchObject({
      startTime: base + 25 * DAY,
      endTime: base + 25 * DAY + HOUR,
      serviceId: typeA,
    });
    expect(
      staffServices.find((i) => i._id === bOccurrenceOtherOrg.bookingId),
    ).toMatchObject({
      startTime: base + 26 * DAY,
      endTime: base + 26 * DAY + HOUR,
      serviceId: typeA,
    });

    const sortedStaff = [...staffServices].sort((a, b) => {
      if (a.startTime !== b.startTime) return a.startTime - b.startTime;
      if (a._id < b._id) return -1;
      if (a._id > b._id) return 1;
      return 0;
    });
    expect(staffServices).toEqual(sortedStaff);
    const calendarKeys = [
      "_id",
      "clientName",
      "endTime",
      "projectAlias",
      "projectId",
      "projectStatus",
      "resourceId",
      "serviceId",
      "startTime",
    ];
    for (const item of staffServices) {
      expect(Object.keys(item).sort()).toEqual(calendarKeys);
    }
    expect(JSON.stringify(staffServices)).not.toContain(
      "dana-calendar@example.test",
    );

    const harleyServices = await ctx.tHarley.query(
      api.calendar.booking.getCalendarBookings,
      { organizationId: org, ...range, tab: "services" },
    );
    expect(harleyServices.map((item) => item._id).sort()).toEqual(
      [
        bMainOcc.bookingId,
        bUnlisted.bookingId,
        bLegacySlug.bookingId,
        bOccurrenceDeleted.bookingId,
        bOccurrenceOtherOrg.bookingId,
        bSameParticipantSecond.bookingId,
      ].sort(),
    );
    expect(JSON.stringify(harleyServices)).not.toContain("Dana");
    expect(JSON.stringify(harleyServices)).not.toContain("Unknown Client");
    expect(
      harleyServices.some((item) => item._id.startsWith("available-ws-")),
    ).toBe(false);
    expect(
      harleyServices.some((item) => item._id === bPendingMod.bookingId),
    ).toBe(false);
    expect(
      harleyServices.some((item) => item._id === bFlaggedMod.bookingId),
    ).toBe(false);
    expect(
      harleyServices.some((item) => item._id === bFailedMod.bookingId),
    ).toBe(false);

    const danaServices = await tDana.query(
      api.calendar.booking.getCalendarBookings,
      { organizationId: org, ...range, tab: "services" },
    );
    expect(danaServices.map((item) => item._id).sort()).toEqual(
      [bDanaOcc.bookingId, bDanaFallbackOccurrence.bookingId].sort(),
    );
  });

  test("calendar resources tab: detailed/redacted slots, private/moderation hiding, legacy slug, occurrence fallback, placeholders, ordering, privacy", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Calendar Resources Edge Lab");
    await insertMembership(ctx.t, org, ctx.harleyId, "member");
    const danaProfileId = await createProfileOnly(ctx.t, {
      userId: "calendar-res-dana",
      name: "Dana Resource",
      email: "dana-resource@example.test",
    });
    await insertMembership(ctx.t, org, danaProfileId, "member");
    const tDana = ctx.t.withIdentity({
      subject: "calendar-res-dana",
      name: "Dana Resource",
    });
    const orgOther = await createOrg(ctx, "Calendar Resources Other Org");

    const r1 = await insertResourceFixture(ctx.t, {
      organizationId: org,
      name: "Resource One",
    });
    const r2 = await insertResourceFixture(ctx.t, {
      organizationId: org,
      name: "Resource Two",
    });
    const r3 = await insertResourceFixture(ctx.t, {
      organizationId: org,
      name: "Resource Three",
    });
    const typeA = await insertEventTypeFixture(ctx.t, {
      organizationId: org,
      name: "Resource Type A",
      slug: "res-type-a",
    });
    const typeP = await insertEventTypeFixture(ctx.t, {
      organizationId: org,
      name: "Resource Type Private",
      slug: "res-type-p",
      visibility: "private",
    });
    const typeArch = await insertEventTypeFixture(ctx.t, {
      organizationId: org,
      name: "Resource Type Archived",
      slug: "res-type-arch",
      status: "archived",
    });
    const typeFlag = await insertEventTypeFixture(ctx.t, {
      organizationId: org,
      name: "Resource Type Flagged",
      slug: "res-type-flag",
      moderationStatus: "flagged",
    });
    const deletedType = await insertEventTypeFixture(ctx.t, {
      organizationId: org,
      name: "Resource Type Deleted",
      slug: "res-type-deleted",
    });
    await ctx.t.run((c) => c.db.delete("eventTypes", deletedType));
    const typeOtherOrg = await insertEventTypeFixture(ctx.t, {
      organizationId: orgOther,
      name: "Resource Other Org Type",
      slug: "res-other-org-type",
    });

    const now = Date.now();
    const base = now + 5 * DAY;
    const rangeStart = now - DAY;
    const rangeEnd = base + 32 * DAY;

    const occRes = await insertOccurrenceFixture(ctx.t, {
      organizationId: org,
      eventTypeId: typeA,
      startsAt: base + 16 * DAY,
      endsAt: base + 16 * DAY + HOUR,
    });
    const deletedOcc = await insertOccurrenceFixture(ctx.t, {
      organizationId: org,
      eventTypeId: typeA,
      startsAt: base + 17 * DAY,
      endsAt: base + 17 * DAY + HOUR,
    });
    await ctx.t.run((c) => c.db.delete("occurrences", deletedOcc));
    const otherOrgOcc = await insertOccurrenceFixture(ctx.t, {
      organizationId: orgOther,
      eventTypeId: typeOtherOrg,
      startsAt: base + 18 * DAY,
      endsAt: base + 18 * DAY + HOUR,
    });

    const occFuture = await insertOccurrenceFixture(ctx.t, {
      organizationId: org,
      eventTypeId: typeA,
      startsAt: base + 20 * DAY,
      endsAt: base + 20 * DAY + HOUR,
      capacity: 2,
      registeredCount: 1,
      resourceIds: [r1, r2, r1],
    });
    const occFullRes = await insertOccurrenceFixture(ctx.t, {
      organizationId: org,
      eventTypeId: typeA,
      startsAt: base + 21 * DAY,
      endsAt: base + 21 * DAY + HOUR,
      capacity: 2,
      registeredCount: 2,
      resourceIds: [r2],
    });
    await insertOccurrenceFixture(ctx.t, {
      organizationId: org,
      eventTypeId: typeA,
      startsAt: base + 21.5 * DAY,
      endsAt: base + 21.5 * DAY + HOUR,
      resourceIds: [],
    });
    await insertOccurrenceFixture(ctx.t, {
      organizationId: org,
      eventTypeId: typeA,
      startsAt: base + 22 * DAY,
      endsAt: base + 22 * DAY + HOUR,
      status: "cancelled",
      resourceIds: [r1],
    });
    await insertOccurrenceFixture(ctx.t, {
      organizationId: org,
      eventTypeId: typeA,
      startsAt: base + 23 * DAY,
      endsAt: base + 23 * DAY + HOUR,
      status: "completed",
      resourceIds: [r1],
    });
    await insertOccurrenceFixture(ctx.t, {
      organizationId: org,
      eventTypeId: typeA,
      startsAt: rangeStart - 2 * DAY,
      endsAt: rangeStart + HOUR,
      resourceIds: [r1],
    });
    await insertOccurrenceFixture(ctx.t, {
      organizationId: org,
      eventTypeId: typeA,
      startsAt: now - 30 * 60_000,
      endsAt: now - 10 * 60_000,
      resourceIds: [r1],
    });
    await insertOccurrenceFixture(ctx.t, {
      organizationId: org,
      eventTypeId: deletedType,
      startsAt: base + 24 * DAY,
      endsAt: base + 24 * DAY + HOUR,
      resourceIds: [r1],
    });

    const rDanaPublic = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: danaProfileId,
        title: "Dana Public Resource",
        eventTypeId: typeA,
      },
      [
        {
          resourceId: r1,
          startsAt: base + 2 * DAY,
          endsAt: base + 2 * DAY + HOUR,
        },
      ],
    );
    const rHarleyOwn = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: ctx.harleyId,
        title: "Harley Own Resource",
        eventTypeId: typeA,
      },
      [
        {
          resourceId: r1,
          startsAt: base + 3 * DAY,
          endsAt: base + 3 * DAY + HOUR,
        },
      ],
    );
    const rDanaPrivate = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: danaProfileId,
        title: "Dana Private Resource",
        eventTypeId: typeP,
      },
      [
        {
          resourceId: r2,
          startsAt: base + 4 * DAY,
          endsAt: base + 4 * DAY + HOUR,
        },
      ],
    );
    const rHarleyPrivate = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: ctx.harleyId,
        title: "Harley Private Resource",
        eventTypeId: typeP,
      },
      [
        {
          resourceId: r2,
          startsAt: base + 4.5 * DAY,
          endsAt: base + 4.5 * DAY + HOUR,
        },
      ],
    );
    const rDanaArchived = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: danaProfileId,
        title: "Dana Archived Resource",
        eventTypeId: typeArch,
      },
      [
        {
          resourceId: r3,
          startsAt: base + 5 * DAY,
          endsAt: base + 5 * DAY + HOUR,
        },
      ],
    );
    const rDanaFlaggedType = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: danaProfileId,
        title: "Dana Flagged Type Resource",
        eventTypeId: typeFlag,
      },
      [
        {
          resourceId: r3,
          startsAt: base + 6 * DAY,
          endsAt: base + 6 * DAY + HOUR,
        },
      ],
    );
    const rDanaBookingPending = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: danaProfileId,
        title: "Dana Pending Resource",
        moderationStatus: "pending",
        eventTypeId: typeA,
      },
      [
        {
          resourceId: r3,
          startsAt: base + 7 * DAY,
          endsAt: base + 7 * DAY + HOUR,
        },
      ],
    );
    const rDanaBookingFailed = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: danaProfileId,
        title: "Dana Failed Resource",
        moderationStatus: "failed",
        eventTypeId: typeA,
      },
      [
        {
          resourceId: r3,
          startsAt: base + 8 * DAY,
          endsAt: base + 8 * DAY + HOUR,
        },
      ],
    );
    const rDanaBookingFlagged = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: danaProfileId,
        title: "Dana Flagged Resource",
        moderationStatus: "flagged",
        eventTypeId: typeA,
      },
      [
        {
          resourceId: r3,
          startsAt: base + 9 * DAY,
          endsAt: base + 9 * DAY + HOUR,
        },
      ],
    );
    const rRejected = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: danaProfileId,
        title: "Dana Rejected Resource",
        status: "rejected",
        eventTypeId: typeA,
      },
      [
        {
          resourceId: r1,
          startsAt: base + 10 * DAY,
          endsAt: base + 10 * DAY + HOUR,
        },
      ],
    );
    const rCancelled = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: danaProfileId,
        title: "Dana Cancelled Resource",
        status: "cancelled",
        eventTypeId: typeA,
      },
      [
        {
          resourceId: r2,
          startsAt: base + 11 * DAY,
          endsAt: base + 11 * DAY + HOUR,
        },
      ],
    );
    await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: danaProfileId,
        title: "Dana No Resource Line",
        eventTypeId: typeA,
      },
      [{ startsAt: base + 12 * DAY, endsAt: base + 12 * DAY + HOUR }],
    );
    await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: danaProfileId,
        title: "Dana Out Of Range Resource",
        eventTypeId: typeA,
      },
      [
        {
          resourceId: r1,
          startsAt: rangeStart - 10 * DAY,
          endsAt: rangeStart - 9 * DAY,
        },
      ],
    );
    const danglingBooking = await insertBookingFixture(ctx.t, {
      organizationId: org,
      participantProfileId: danaProfileId,
      title: "Dana Deleted Booking Resource",
      eventTypeId: typeA,
    });
    await ctx.t.run((c) => c.db.delete("bookings", danglingBooking.bookingId));
    await insertLineRow(ctx.t, {
      organizationId: org,
      bookingId: danglingBooking.bookingId,
      itemId: "res-type-a",
      resourceId: r1,
      startsAt: base + 13 * DAY,
      endsAt: base + 13 * DAY + HOUR,
    });
    const rLegacySlug = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: danaProfileId,
        title: "Dana Legacy Slug Resource",
      },
      [
        {
          itemId: "res-type-a",
          resourceId: r2,
          startsAt: base + 14 * DAY,
          endsAt: base + 14 * DAY + HOUR,
        },
      ],
    );
    await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: danaProfileId,
        title: "Dana Legacy Unknown Resource",
      },
      [
        {
          itemId: "missing-resource-slug",
          resourceId: r2,
          startsAt: base + 15 * DAY,
          endsAt: base + 15 * DAY + HOUR,
        },
      ],
    );
    const rOccurrenceFallback = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: danaProfileId,
        title: "Dana Occurrence Fallback Resource",
        occurrenceId: occRes,
      },
      [
        {
          itemId: "res-type-a",
          resourceId: r3,
          startsAt: base + 16 * DAY,
          endsAt: base + 16 * DAY + HOUR,
        },
        {
          itemId: "res-type-a",
          resourceId: r1,
          startsAt: base + 16.5 * DAY,
          endsAt: base + 16.5 * DAY + HOUR,
        },
      ],
    );
    const rOccurrenceDeleted = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: danaProfileId,
        title: "Dana Occurrence Deleted Resource",
        occurrenceId: deletedOcc,
      },
      [
        {
          itemId: "res-type-a",
          resourceId: r1,
          startsAt: base + 17 * DAY,
          endsAt: base + 17 * DAY + HOUR,
        },
      ],
    );
    const rOccurrenceOtherOrg = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: danaProfileId,
        title: "Dana Occurrence Other Org Resource",
        eventTypeId: typeA,
        occurrenceId: otherOrgOcc,
      },
      [
        {
          resourceId: r2,
          startsAt: base + 18 * DAY,
          endsAt: base + 18 * DAY + HOUR,
        },
      ],
    );
    const otherOrgBooking = await insertBookingFixture(ctx.t, {
      organizationId: orgOther,
      participantProfileId: danaProfileId,
      title: "Other Org Resource Booking",
      eventTypeId: typeOtherOrg,
    });
    await insertLineRow(ctx.t, {
      organizationId: org,
      bookingId: otherOrgBooking.bookingId,
      itemId: "res-type-a",
      resourceId: r2,
      startsAt: base + 18.5 * DAY,
      endsAt: base + 18.5 * DAY + HOUR,
    });
    const rSameStartPlaceholder = await insertBookingFixture(
      ctx.t,
      {
        organizationId: org,
        participantProfileId: danaProfileId,
        title: "Dana Same Start Resource",
        eventTypeId: typeA,
      },
      [
        {
          resourceId: r1,
          startsAt: base + 20 * DAY,
          endsAt: base + 20 * DAY + HOUR,
        },
      ],
    );

    const range = { startTime: rangeStart, endTime: rangeEnd };

    const staffResources = await ctx.tMaker.query(
      api.calendar.booking.getCalendarBookings,
      { organizationId: org, ...range, tab: "resources" },
    );
    const expectedStaffIds = [
      rDanaPublic.lineIds[0],
      rHarleyOwn.lineIds[0],
      rDanaPrivate.lineIds[0],
      rHarleyPrivate.lineIds[0],
      rDanaArchived.lineIds[0],
      rDanaFlaggedType.lineIds[0],
      rDanaBookingPending.lineIds[0],
      rDanaBookingFailed.lineIds[0],
      rDanaBookingFlagged.lineIds[0],
      rLegacySlug.lineIds[0],
      rOccurrenceFallback.lineIds[0],
      rOccurrenceFallback.lineIds[1],
      rOccurrenceDeleted.lineIds[0],
      rOccurrenceOtherOrg.lineIds[0],
      rSameStartPlaceholder.lineIds[0],
      `available-ws-${occFuture}-${r1}`,
      `available-ws-${occFuture}-${r2}`,
      `available-ws-${occFullRes}-${r2}`,
    ].sort();
    expect(staffResources.map((item) => item._id).sort()).toEqual(
      expectedStaffIds,
    );
    expect(
      staffResources.some((item) => item._id === rRejected.lineIds[0]),
    ).toBe(false);
    expect(
      staffResources.some((item) => item._id === rCancelled.lineIds[0]),
    ).toBe(false);
    expect(
      staffResources.some(
        (item) => item.projectAlias === "Dana No Resource Line",
      ),
    ).toBe(false);
    expect(
      staffResources.some(
        (item) => item.projectAlias === "Dana Out Of Range Resource",
      ),
    ).toBe(false);
    expect(
      staffResources.some(
        (item) => item.projectAlias === "Dana Deleted Booking Resource",
      ),
    ).toBe(false);
    expect(
      staffResources.some(
        (item) => item.projectAlias === "Dana Legacy Unknown Resource",
      ),
    ).toBe(false);
    expect(
      staffResources.some(
        (item) => item.projectAlias === "Other Org Resource Booking",
      ),
    ).toBe(false);
    expect(
      staffResources.some(
        (item) => item.projectAlias === "Dana Occurrence Fallback Resource",
      ),
    ).toBe(true);
    expect(
      staffResources.find((item) => item._id === rDanaPublic.lineIds[0]),
    ).toMatchObject({
      startTime: base + 2 * DAY,
      endTime: base + 2 * DAY + HOUR,
      projectId: rDanaPublic.bookingId,
      projectAlias: "Dana Public Resource",
      projectStatus: "pending",
      clientName: "Dana Resource",
      serviceId: typeA,
      resourceId: r1,
    });
    expect(
      staffResources.find((item) => item._id === rLegacySlug.lineIds[0]),
    ).toMatchObject({ serviceId: typeA, resourceId: r2 });
    expect(
      staffResources.find(
        (item) => item._id === rOccurrenceFallback.lineIds[0],
      ),
    ).toMatchObject({ serviceId: typeA, resourceId: r3 });
    expect(
      staffResources.find(
        (item) => item._id === rOccurrenceFallback.lineIds[1],
      ),
    ).toMatchObject({ serviceId: typeA, resourceId: r1 });
    expect(
      staffResources.find((item) => item._id === rOccurrenceDeleted.lineIds[0]),
    ).toMatchObject({ serviceId: typeA, resourceId: r1 });
    expect(
      staffResources.find(
        (item) => item._id === rOccurrenceOtherOrg.lineIds[0],
      ),
    ).toMatchObject({ serviceId: typeA, resourceId: r2 });
    expect(
      staffResources.find(
        (item) => item._id === `available-ws-${occFuture}-${r1}`,
      ),
    ).toMatchObject({
      startTime: base + 20 * DAY,
      endTime: base + 20 * DAY + HOUR,
      projectId: null,
      projectAlias: "Resource Type A",
      projectStatus: "approved",
      clientName: "1 slot available",
      serviceId: typeA,
      resourceId: r1,
    });
    expect(
      staffResources.find(
        (item) => item._id === `available-ws-${occFuture}-${r2}`,
      ),
    ).toMatchObject({
      clientName: "1 slot available",
      resourceId: r2,
    });
    expect(
      staffResources.find(
        (item) => item._id === `available-ws-${occFullRes}-${r2}`,
      ),
    ).toMatchObject({ clientName: "Full", resourceId: r2 });
    expect(
      staffResources.some(
        (item) =>
          item._id.startsWith("available-ws-") &&
          item._id.includes(occFuture) &&
          item.resourceId === r1,
      ),
    ).toBe(true);
    expect(
      staffResources.filter(
        (item) => item._id === `available-ws-${occFuture}-${r1}`,
      ),
    ).toHaveLength(1);

    const sortedStaffResources = [...staffResources].sort((a, b) => {
      if (a.startTime !== b.startTime) return a.startTime - b.startTime;
      if (a._id < b._id) return -1;
      if (a._id > b._id) return 1;
      return 0;
    });
    expect(staffResources).toEqual(sortedStaffResources);
    const calendarKeys = [
      "_id",
      "clientName",
      "endTime",
      "projectAlias",
      "projectId",
      "projectStatus",
      "resourceId",
      "serviceId",
      "startTime",
    ];
    for (const item of staffResources) {
      expect(Object.keys(item).sort()).toEqual(calendarKeys);
    }
    expect(JSON.stringify(staffResources)).not.toContain(
      "dana-resource@example.test",
    );

    const harleyResources = await ctx.tHarley.query(
      api.calendar.booking.getCalendarBookings,
      { organizationId: org, ...range, tab: "resources" },
    );
    expect(
      harleyResources.find((item) => item._id === rHarleyOwn.lineIds[0]),
    ).toMatchObject({
      projectId: rHarleyOwn.bookingId,
      projectAlias: "Harley Own Resource",
      clientName: "Harley",
      serviceId: typeA,
      resourceId: r1,
    });
    const redactedHarley = harleyResources.filter(
      (item) => item.projectAlias === "Reserved Slot",
    );
    expect(redactedHarley).toHaveLength(7);
    expect(new Set(redactedHarley.map((item) => item._id)).size).toBe(7);
    for (const item of redactedHarley) {
      expect(item._id).toMatch(/^reserved-slot-\d+$/);
      expect(item).toMatchObject({
        projectId: null,
        projectStatus: "pending",
        clientName: "Reserved Slot",
        serviceId: null,
      });
    }
    expect(harleyResources).toHaveLength(8);
    expect(
      harleyResources.some((item) => item._id.startsWith("available-ws-")),
    ).toBe(false);
    const harleyJson = JSON.stringify(harleyResources);
    expect(harleyJson).not.toContain("Dana");
    expect(harleyJson).not.toContain("dana-resource@example.test");
    for (const hiddenLine of [
      rDanaPublic.lineIds[0],
      rDanaPrivate.lineIds[0],
      rDanaArchived.lineIds[0],
      rDanaFlaggedType.lineIds[0],
      rDanaBookingPending.lineIds[0],
      rDanaBookingFailed.lineIds[0],
      rDanaBookingFlagged.lineIds[0],
      rLegacySlug.lineIds[0],
      rOccurrenceFallback.lineIds[0],
      rOccurrenceFallback.lineIds[1],
      rOccurrenceDeleted.lineIds[0],
      rOccurrenceOtherOrg.lineIds[0],
      rSameStartPlaceholder.lineIds[0],
    ]) {
      expect(harleyJson).not.toContain(hiddenLine);
    }
    for (const hiddenBooking of [
      rDanaPublic.bookingId,
      rDanaPrivate.bookingId,
      rDanaArchived.bookingId,
      rDanaFlaggedType.bookingId,
      rDanaBookingPending.bookingId,
      rDanaBookingFailed.bookingId,
      rDanaBookingFlagged.bookingId,
      rLegacySlug.bookingId,
      rOccurrenceFallback.bookingId,
      rOccurrenceDeleted.bookingId,
      rOccurrenceOtherOrg.bookingId,
      rSameStartPlaceholder.bookingId,
      rHarleyPrivate.bookingId,
    ]) {
      expect(harleyJson).not.toContain(hiddenBooking);
    }
    const sortedHarleyResources = [...harleyResources].sort((a, b) => {
      if (a.startTime !== b.startTime) return a.startTime - b.startTime;
      if (a._id < b._id) return -1;
      if (a._id > b._id) return 1;
      return 0;
    });
    expect(harleyResources).toEqual(sortedHarleyResources);

    const danaResources = await tDana.query(
      api.calendar.booking.getCalendarBookings,
      { organizationId: org, ...range, tab: "resources" },
    );
    expect(
      danaResources.filter((item) => item.projectAlias === "Reserved Slot"),
    ).toHaveLength(1);
    expect(
      danaResources.some((item) => item._id === rDanaPublic.lineIds[0]),
    ).toBe(true);
    expect(
      danaResources.some((item) => item._id === rHarleyOwn.lineIds[0]),
    ).toBe(false);
    expect(
      danaResources.some((item) => item._id === rDanaPrivate.lineIds[0]),
    ).toBe(false);
    const danaJson = JSON.stringify(danaResources);
    expect(danaJson).not.toContain("dana-resource@example.test");
    expect(danaJson).not.toContain("Harley Own Resource");
  });

  test("calendar range validation, empty results, and bounded caps", async () => {
    const ctx = await setupUsers();
    const org = await createOrg(ctx, "Calendar Bounds Lab");
    await insertMembership(ctx.t, org, ctx.harleyId, "member");
    const base = Date.now() + 10 * DAY;

    await expect(
      ctx.tMaker.query(api.calendar.booking.getCalendarBookings, {
        organizationId: org,
        startTime: base,
        endTime: base,
        tab: "services",
      }),
    ).rejects.toThrow(/endTime must be after startTime/);
    await expect(
      ctx.tMaker.query(api.calendar.booking.getCalendarBookings, {
        organizationId: org,
        startTime: base,
        endTime: base - 1,
        tab: "resources",
      }),
    ).rejects.toThrow(/endTime must be after startTime/);
    await expect(
      ctx.tMaker.query(api.calendar.booking.getCalendarBookings, {
        organizationId: org,
        startTime: base + 0.5,
        endTime: base + 1000,
        tab: "services",
      }),
    ).rejects.toThrow(/safe integer/);
    await expect(
      ctx.tMaker.query(api.calendar.booking.getCalendarBookings, {
        organizationId: org,
        startTime: 2 ** 53,
        endTime: 2 ** 53 + 10,
        tab: "services",
      }),
    ).rejects.toThrow(/safe integer/);
    await expect(
      ctx.tMaker.query(api.calendar.booking.getCalendarBookings, {
        organizationId: org,
        startTime: base,
        endTime: base + 366 * DAY + 1,
        tab: "services",
      }),
    ).rejects.toThrow(/must not exceed 366 days/);

    await expect(
      ctx.tMaker.query(api.calendar.booking.getCalendarBookings, {
        organizationId: org,
        startTime: base,
        endTime: base + 366 * DAY,
        tab: "services",
      }),
    ).resolves.toEqual([]);
    await expect(
      ctx.tHarley.query(api.calendar.booking.getCalendarBookings, {
        organizationId: org,
        startTime: base,
        endTime: base + 366 * DAY,
        tab: "resources",
      }),
    ).resolves.toEqual([]);

    const typeA = await insertEventTypeFixture(ctx.t, {
      organizationId: org,
      name: "Bulk Type",
      slug: "bulk-type",
    });
    const bulkBooking = await insertBookingFixture(ctx.t, {
      organizationId: org,
      participantProfileId: ctx.makerId,
      title: "Bulk Booking",
      eventTypeId: typeA,
    });
    const insertBulkLines = async (startIndex: number, count: number) => {
      await ctx.t.run(async (c) => {
        for (let i = startIndex; i < startIndex + count; i++) {
          await c.db.insert("bookingLines", {
            organizationId: org,
            bookingId: bulkBooking.bookingId,
            itemId: "bulk-type",
            description: "bulk",
            startsAt: base + i,
            endsAt: base + i + 1_000,
            quantity: 1,
            setupFeeCents: 0,
            timeCostCents: 0,
            materialCostCents: 0,
            lineTotalCents: 0,
            rateCents: 0,
            unitName: "unit",
            durationMinutes: 1,
          });
        }
      });
    };
    await insertBulkLines(0, 501);
    await expect(
      ctx.tMaker.query(api.calendar.booking.getCalendarBookings, {
        organizationId: org,
        startTime: base - 1_000,
        endTime: base + 100_000,
        tab: "services",
      }),
    ).rejects.toThrow(/too many items/);
    await insertBulkLines(501, 500);
    await expect(
      ctx.tMaker.query(api.calendar.booking.getCalendarBookings, {
        organizationId: org,
        startTime: base - 1_000,
        endTime: base + 100_000,
        tab: "services",
      }),
    ).rejects.toThrow(/too many items/);
    await expect(
      ctx.tMaker.query(api.calendar.booking.getCalendarBookings, {
        organizationId: org,
        startTime: base - 1_000,
        endTime: base + 100_000,
        tab: "resources",
      }),
    ).rejects.toThrow(/too many items/);

    const occCtx = await setupUsers();
    const occOrg = await createOrg(occCtx, "Calendar Occurrence Cap Lab");
    const occType = await insertEventTypeFixture(occCtx.t, {
      organizationId: occOrg,
      name: "Occurrence Cap Type",
      slug: "occurrence-cap-type",
    });
    await occCtx.t.run(async (c) => {
      const eventSeriesId = await c.db.insert("eventSeries", {
        organizationId: occOrg,
        eventTypeId: occType,
        firstStartTime: base,
        firstEndTime: base + HOUR,
        mode: "single",
        status: "active",
      });
      for (let i = 0; i < 1_001; i++) {
        await c.db.insert("occurrences", {
          organizationId: occOrg,
          eventSeriesId,
          eventTypeId: occType,
          startsAt: base + i * 60_000,
          endsAt: base + i * 60_000 + HOUR,
          capacity: 5,
          registeredCount: 0,
          status: "scheduled",
          resourceIds: [],
          materialIds: [],
        });
      }
    });
    await expect(
      occCtx.tMaker.query(api.calendar.booking.getCalendarBookings, {
        organizationId: occOrg,
        startTime: base - HOUR,
        endTime: base + 30 * DAY,
        tab: "services",
      }),
    ).rejects.toThrow(/too many items/);
    await expect(
      occCtx.tMaker.query(api.calendar.booking.getCalendarBookings, {
        organizationId: occOrg,
        startTime: base - HOUR,
        endTime: base + 30 * DAY,
        tab: "resources",
      }),
    ).rejects.toThrow(/too many items/);
  });
});
