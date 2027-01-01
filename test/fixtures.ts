import { expect } from "vitest";
import { api } from "../convex/_generated/api";
import type { DataModel, Doc, Id } from "../convex/_generated/dataModel";
import type { TestActor, TestConvex, TestSetup } from "./helper";
import { resolveTestSubject } from "./helper";

export type { TestActor, TestConvex, TestSetup };

type Target = TestConvex | TestSetup;
type NewDoc<T extends keyof DataModel> = Omit<Doc<T>, "_id" | "_creationTime">;
type OrgRole = Doc<"memberships">["role"];
export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const asConvex = (target: Target): TestConvex =>
  "t" in target ? target.t : target;
const slugify = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
const MANILA_OFFSET_MINUTES = 480;
function startOfDayWithOffset(ts: number, offsetMinutes: number): number {
  const offsetMs = offsetMinutes * MINUTE_MS;
  return Math.floor((ts + offsetMs) / DAY_MS) * DAY_MS - offsetMs;
}
function weekdayWithOffset(ts: number, offsetMinutes: number): number {
  return new Date(ts + offsetMinutes * MINUTE_MS).getUTCDay();
}
export function nextMonday9am(offsetMinutes = MANILA_OFFSET_MINUTES): number {
  const now = Date.now();
  const today = startOfDayWithOffset(now, offsetMinutes);
  const dow = weekdayWithOffset(today, offsetMinutes);
  const diff = (1 - dow + 7) % 7;
  let candidate = today + diff * DAY_MS + 9 * HOUR_MS;
  if (candidate <= now) candidate += 7 * DAY_MS;
  return candidate;
}
export async function profileIdBySubject(target: Target, subject: string) {
  const t = asConvex(target);
  const userId = resolveTestSubject(t, subject);
  const profile = await t.run((c) =>
    c.db
      .query("userProfile")
      .withIndex("by_userId", (q) => q.eq("userId", userId))
      .first(),
  );
  if (!profile) throw new Error(`no profile for subject ${subject}`);
  return profile._id;
}
export type ExtraUser = { id: Id<"userProfile">; t: TestActor; userId: string };
export async function createExtraUser(
  ctx: TestSetup,
  userId: string,
  name: string,
  email = `delivered+${userId}@resend.dev`,
  overrides: Partial<NewDoc<"userProfile">> = {},
): Promise<ExtraUser> {
  const id = await ctx.t.run((c) =>
    c.db.insert("userProfile", {
      userId,
      name,
      email,
      privileges: [],
      accountStatus: "active",
      ...overrides,
    }),
  );
  return { id, t: ctx.t.withIdentity({ subject: userId, name }), userId };
}
export const createOrg = async (
  ctx: TestSetup,
  name: string,
  owner: TestActor = ctx.tMaker,
): Promise<Id<"organizations">> => {
  const { organizationId } = await owner.mutation(
    api.identity.organizations.createOrganization,
    { name },
  );
  return organizationId;
};
export type InsertOrgArgs = { name: string; slug: string };
export const insertOrg = async (
  target: Target,
  nameOrArgs: string | InsertOrgArgs,
  slugArg?: string,
): Promise<Id<"organizations">> => {
  const args =
    typeof nameOrArgs === "string"
      ? { name: nameOrArgs, slug: slugArg ?? slugify(nameOrArgs) }
      : nameOrArgs;
  return await asConvex(target).run((c) =>
    c.db.insert("organizations", {
      name: args.name,
      slug: args.slug,
      timeZone: "Asia/Manila",
      currency: "PHP",
      status: "active",
    }),
  );
};
export const addMember = async (
  ctx: TestSetup,
  orgId: Id<"organizations">,
  profileId: Id<"userProfile">,
  role: OrgRole = "member",
): Promise<void> => {
  await ctx.t.run((c) =>
    c.db.insert("memberships", {
      organizationId: orgId,
      userProfileId: profileId,
      role,
      status: "active",
    }),
  );
};
export const inviteMember = async (
  ctx: TestSetup,
  organizationId: Id<"organizations">,
  email: string,
  role: OrgRole,
  _accepter?: TestActor,
): Promise<void> => {
  // Direct-insert fixture (not the invite mutation); idempotent per org+user.
  const profileId = await ctx.t.run(async (c) => {
    const lower = email.trim().toLowerCase();
    const rows = await c.db.query("userProfile").collect();
    const profile = rows.find((p) => p.email.trim().toLowerCase() === lower);
    if (!profile) throw new Error(`profile missing for ${email}`);
    return profile._id;
  });
  const existing = await ctx.t.run((c) =>
    c.db
      .query("memberships")
      .withIndex("by_org_user", (q) =>
        q.eq("organizationId", organizationId).eq("userProfileId", profileId),
      )
      .first(),
  );
  if (existing) return;
  await addMember(ctx, organizationId, profileId, role);
};
export const setupOrg = async (
  ctx: TestSetup,
  name = "Test Lab",
  role: OrgRole = "member",
): Promise<Id<"organizations">> => {
  const organizationId = await createOrg(ctx, name);
  const harleyId = await profileIdBySubject(ctx.t, "1");
  await addMember(ctx, organizationId, harleyId, role);
  return organizationId;
};
export const insertPriceBook = async (
  target: Target,
  organizationId: Id<"organizations">,
  name: string,
): Promise<Id<"priceBooks">> => {
  return await asConvex(target).run((c) =>
    c.db.insert("priceBooks", {
      organizationId,
      name,
      currency: "PHP",
      version: 1,
      status: "active",
    }),
  );
};
export type InsertEventTypeArgs = Partial<NewDoc<"eventTypes">> &
  Pick<NewDoc<"eventTypes">, "organizationId" | "slug">;
export const insertEventType = async (
  target: Target,
  args: InsertEventTypeArgs,
): Promise<Id<"eventTypes">> => {
  return await asConvex(target).run((c) =>
    c.db.insert("eventTypes", {
      ...args,
      name: args.name ?? `Event ${args.slug}`,
      description: args.description ?? `Description for ${args.slug}`,
      timeZone: args.timeZone ?? "Asia/Manila",
      durationMinutes: args.durationMinutes ?? 60,
      capacity: args.capacity ?? 5,
      visibility: args.visibility ?? "public",
      status: args.status ?? "active",
      moderationStatus: args.moderationStatus ?? "clean",
    }),
  );
};
type EventTypeInput = Partial<NewDoc<"eventTypes">> & {
  organizationId?: Id<"organizations">;
};
export const createEventType = async (
  ctx: TestSetup,
  orgOrArgs: Id<"organizations"> | EventTypeInput,
  maybeArgs?: Partial<NewDoc<"eventTypes">>,
): Promise<Id<"eventTypes">> => {
  const base =
    typeof orgOrArgs === "string"
      ? { ...maybeArgs, organizationId: orgOrArgs }
      : orgOrArgs;
  const { organizationId, ...args } = base;
  if (!organizationId) throw new Error("organizationId is required");
  const { eventTypeId } = await ctx.tMaker.mutation(
    api.events.eventTypes.createEventType,
    {
      ...args,
      organizationId,
      name: args.name ?? "Workshop",
      slug: args.slug ?? slugify(args.name ?? "Workshop"),
      description: args.description ?? "x",
      timeZone: args.timeZone ?? "Asia/Manila",
      durationMinutes: args.durationMinutes ?? 60,
      capacity: args.capacity ?? 5,
    },
  );
  return eventTypeId;
};
export type InsertBookingArgs = Partial<NewDoc<"bookings">> &
  Pick<NewDoc<"bookings">, "organizationId" | "participantProfileId">;
export const insertBooking = async (
  target: Target,
  args: InsertBookingArgs,
): Promise<Id<"bookings">> => {
  return await asConvex(target).run((c) =>
    c.db.insert("bookings", {
      ...args,
      title: args.title ?? "Review booking",
      kind: args.kind ?? "service_job",
      status: args.status ?? "pending",
      description: args.description ?? "",
      notes: args.notes ?? "",
      totalCents: args.totalCents ?? 10_000,
      totalPaidCents: args.totalPaidCents ?? 0,
      stockAllocated: args.stockAllocated ?? false,
      moderationStatus: args.moderationStatus ?? "clean",
      createdAt: args.createdAt ?? Date.now(),
    }),
  );
};
export const storeBlob = async (
  target: Target,
  content: string | Uint8Array = PNG,
  type?: string,
): Promise<Id<"_storage">> => {
  const part = content as BlobPart;
  const mime = type ?? (content === PNG ? "image/png" : undefined);
  return await asConvex(target).run((c) =>
    c.storage.store(new Blob([part], mime ? { type: mime } : undefined)),
  );
};
export const blobExists = (target: Target, storageId: Id<"_storage">) =>
  asConvex(target).run(async (c) => (await c.storage.get(storageId)) !== null);
export type InsertFileArgs = Partial<NewDoc<"fileRecords">> &
  Pick<NewDoc<"fileRecords">, "uploadedBy" | "storageId">;
export const insertFile = async (
  target: Target,
  args: InsertFileArgs,
): Promise<Id<"fileRecords">> => {
  const mod = args.moderationStatus ?? "clean";
  const status = args.status ?? (mod === "flagged" ? "flagged" : "pending");
  return await asConvex(target).run((c) =>
    c.db.insert("fileRecords", {
      ...args,
      originalName: args.originalName ?? "fixture.png",
      mimeType: args.mimeType ?? "image/png",
      status,
      moderationStatus: mod,
    }),
  );
};
export const insertCleanFile = async (
  target: Target,
  uploaderId: Id<"userProfile">,
  name = "clean.png",
  options: Partial<
    Pick<InsertFileArgs, "mimeType" | "organizationId" | "moderationStatus">
  > = {},
): Promise<{ fileId: Id<"fileRecords">; storageId: Id<"_storage"> }> => {
  const mimeType = options.mimeType ?? "image/png";
  const storageId = await storeBlob(target, name, mimeType);
  const fileId = await insertFile(target, {
    storageId,
    uploadedBy: uploaderId,
    originalName: name,
    mimeType,
    moderationStatus: options.moderationStatus ?? "clean",
    organizationId: options.organizationId,
  });
  return { fileId, storageId };
};
export const getFile = (target: Target, fileId: Id<"fileRecords">) =>
  asConvex(target).run((c) => c.db.get("fileRecords", fileId));
export type InsertModerationTaskArgs = Partial<NewDoc<"moderationTasks">> & {
  targetId: string;
};
export const insertModerationTask = async (
  target: Target,
  args: InsertModerationTaskArgs,
): Promise<Id<"moderationTasks">> => {
  return await asConvex(target).run((c) =>
    c.db.insert("moderationTasks", {
      ...args,
      targetType: args.targetType ?? "eventType",
      targetId: args.targetId,
      texts: args.texts ?? [],
      status: args.status ?? "pending",
      attempts: args.attempts ?? 0,
      nextAttemptAt: args.nextAttemptAt ?? 0,
    }),
  );
};
export type InsertNotificationArgs = Partial<NewDoc<"notifications">> & {
  organizationId: Id<"organizations">;
};
let notificationFixtureSequence = 0;
const nextNotificationFixtureKey = () => {
  notificationFixtureSequence += 1;
  return `fixture-notification-${notificationFixtureSequence}`;
};
export const insertNotification = async (
  ctx: TestSetup,
  args: InsertNotificationArgs,
): Promise<Id<"notifications">> => {
  const fireAt = args.fireAt ?? Date.now();
  const status = args.status ?? "pending";
  return await ctx.t.run((c) =>
    c.db.insert("notifications", {
      ...args,
      organizationId: args.organizationId,
      recipientProfileId: args.recipientProfileId ?? ctx.makerId,
      channel: args.channel ?? "email",
      templateKey: args.templateKey ?? "booking.created",
      eventType: args.eventType ?? "booking.created",
      subject: args.subject ?? "Subject",
      body: args.body ?? "Body",
      payload: args.payload ?? "{}",
      status,
      idempotencyKey: args.idempotencyKey ?? nextNotificationFixtureKey(),
      fireAt,
      nextAttemptAt: args.nextAttemptAt ?? fireAt,
      attempts: args.attempts ?? (status === "pending" ? 0 : 1),
    }),
  );
};
export const moderationResponse = (
  entries: Array<{ flagged: boolean; categories?: Record<string, boolean> }>,
) => ({
  results: entries.map((e) => ({ ...e, categories: e.categories ?? {} })),
});
export const auditActions = (
  target: Target,
  organizationId: Id<"organizations">,
) =>
  asConvex(target).run((c) =>
    c.db
      .query("auditEvents")
      .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
      .collect(),
  );
export const captureError = (fn: () => Promise<unknown>) =>
  fn().then(
    () => Promise.reject(new Error("Expected function to reject")),
    (error) => error,
  );
export const collectAllPages = async <T>(
  fetchPage: (cursor?: string) => Promise<{
    items: T[];
    hasMore: boolean;
    truncated: boolean;
    nextCursor?: string;
  }>,
): Promise<{ items: T[]; pageCount: number }> => {
  const items: T[] = [];
  let cursor: string | undefined;
  for (let pageCount = 1; ; pageCount += 1) {
    const page = await fetchPage(cursor);
    items.push(...page.items);
    expect(page.hasMore).toBe(page.truncated);
    if (!page.hasMore) {
      expect(page.nextCursor).toBeUndefined();
      return { items, pageCount };
    }
    expect(typeof page.nextCursor).toBe("string");
    cursor = page.nextCursor;
    if (pageCount > 50) {
      throw new Error("pagination loop exceeded safety guard");
    }
  }
};
