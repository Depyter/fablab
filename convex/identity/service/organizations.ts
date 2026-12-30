import { ConvexError } from "convex/values";
import { slugifyGeneric } from "../../../shared/platformConfig";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { writeAudit } from "../../lib/audit";
import type { Actor } from "../../lib/authz";
import { assertBoundedRows } from "../../lib/boundedRows";
import {
  compareByCreationAsc,
  normalizeOptionalDescription,
  resolveScanLimit,
} from "../../lib/invariants";
import {
  collectFilteredKeysetPage,
  createScopedTimeIdCursorCodec,
  normalizeCursorId,
  type TimeIdCursor,
  timeIdTieBreakFilter,
  toLookaheadRowsPage,
} from "../../lib/pagination";

const MAX_ORG_DESCRIPTION_LENGTH = 2000;
const MAX_ORG_WEBSITE_URL_LENGTH = 500;
export const MAX_ACTIVE_ORGANIZATIONS_LIST = 500;
const MAX_ARCHIVE_INVITATION_SCAN = 1000;
export const MAX_LIST_SCAN = 1000;
type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
export interface MyOrganizationSummary {
  _id: Id<"organizations">;
  name: string;
  slug: string;
  description: string | null;
  websiteUrl: string | null;
  timeZone: string;
  currency: string;
  status: Doc<"organizations">["status"];
  role: Doc<"memberships">["role"];
  membershipStatus: Doc<"memberships">["status"];
}
/** Raw org source helper (returns null when missing; archived rows included). */
export async function getOrganizationById(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
): Promise<Doc<"organizations"> | null> {
  return await ctx.db.get("organizations", organizationId);
}
export async function getOrganizationBySlug(
  ctx: DbCtx,
  slug: string,
): Promise<Doc<"organizations"> | null> {
  return await ctx.db
    .query("organizations")
    .withIndex("by_slug", (q) => q.eq("slug", slug))
    .first();
}
export async function getActiveOrganizationBySlug(
  ctx: DbCtx,
  orgSlug: string | undefined,
): Promise<Doc<"organizations"> | null> {
  if (orgSlug === undefined) return null;
  const slug = orgSlug.trim();
  if (!slug) return null;
  const organization = await getOrganizationBySlug(ctx, slug);
  return isOrganizationActive(organization) ? organization : null;
}
export type ListActiveOrganizationsArgs = { limit: number; cursor?: string };
export interface ListActiveOrganizationsResult {
  organizations: Array<Doc<"organizations">>;
  truncated: boolean;
  nextCursor?: string;
}
const organizationCursorCodec = createScopedTimeIdCursorCodec<"organizations">(
  "organization page cursor",
);
export async function listActiveOrganizations(
  ctx: DbCtx,
  args: ListActiveOrganizationsArgs,
): Promise<ListActiveOrganizationsResult> {
  const limit = resolveScanLimit(args.limit, MAX_ACTIVE_ORGANIZATIONS_LIST);
  const cursor =
    args.cursor !== undefined
      ? organizationCursorCodec.decode(args.cursor, {
          normalizeId: (id) =>
            normalizeCursorId(
              id,
              "Invalid organization page cursor",
              typeof ctx.db.normalizeId === "function"
                ? (value) => ctx.db.normalizeId("organizations", value)
                : undefined,
            ),
        })
      : null;
  const raw = await ctx.db
    .query("organizations")
    .withIndex("by_status", (q) => {
      const base = q.eq("status", "active");
      return cursor !== null
        ? base.gte("_creationTime", cursor.creationTime)
        : base;
    })
    .order("asc")
    // eslint-disable-next-line @convex-dev/no-filter-in-query
    .filter((q) => (cursor === null ? true : timeIdTieBreakFilter(q, cursor)))
    .take(limit + 1);
  const page = toLookaheadRowsPage(
    [...raw].sort(compareByCreationAsc),
    limit,
    (organization) => organizationCursorCodec.encode(organization),
  );
  return {
    organizations: page.rows,
    truncated: page.truncated,
    ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
  };
}
export async function getOldestActiveOrganization(
  ctx: DbCtx,
  scanLimit?: number,
): Promise<Doc<"organizations"> | null> {
  const query = ctx.db
    .query("organizations")
    .withIndex("by_status", (q) => q.eq("status", "active"))
    .order("asc");
  if (scanLimit === undefined) return await query.first();
  const rows = await query.take(
    resolveScanLimit(scanLimit, MAX_ACTIVE_ORGANIZATIONS_LIST, {
      field: "scanLimit",
    }),
  );
  return [...rows].sort(compareByCreationAsc)[0] ?? null;
}
export const isOrganizationActive = (
  organization: Doc<"organizations"> | null | undefined,
): boolean => organization?.status === "active";
export function getOrganizationForActor(actor: Actor): Doc<"organizations"> {
  if (!actor.organization) throw new ConvexError("Organization required");
  return actor.organization;
}
function validateTimeZone(timeZone: string): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new ConvexError(`Invalid time zone: ${timeZone}`);
  }
  return timeZone;
}
function validateCurrency(currency: string): string {
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new ConvexError("Currency must be a 3-letter uppercase ISO code");
  }
  return currency;
}
function normalizeWebsiteUrl(websiteUrl: string): string | undefined {
  const trimmed = websiteUrl.trim();
  if (trimmed === "") return undefined;
  if (trimmed.length > MAX_ORG_WEBSITE_URL_LENGTH) {
    throw new ConvexError(
      `websiteUrl must be at most ${MAX_ORG_WEBSITE_URL_LENGTH} characters`,
    );
  }
  if (/[\p{Cc}]/u.test(websiteUrl)) {
    throw new ConvexError("websiteUrl must not contain control characters");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ConvexError("websiteUrl must be a valid http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConvexError("websiteUrl must use http or https");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ConvexError("websiteUrl must not contain credentials");
  }
  return parsed.toString();
}
function validateOrganizationName(raw: string): string {
  const name = raw.trim();
  if (!name) throw new ConvexError("Organization name must not be empty");
  if (name.length > 200) {
    throw new ConvexError("Organization name must be at most 200 characters");
  }
  return name;
}
export interface CreateOrganizationArgs {
  actorProfileId: Id<"userProfile">;
  name: string;
  slug?: string;
  timeZone?: string;
  currency?: string;
}
export async function createOrganization(
  ctx: Pick<MutationCtx, "db">,
  args: CreateOrganizationArgs,
): Promise<{ organizationId: Id<"organizations">; slug: string }> {
  const name = validateOrganizationName(args.name);
  let slug: string;
  if (args.slug !== undefined) {
    slug = slugifyGeneric(args.slug);
    if (!slug) {
      throw new ConvexError("Organization slug must not be empty");
    }
  } else {
    slug = slugifyGeneric(name) || `org-${Date.now().toString(36)}`;
  }
  const timeZone = validateTimeZone(args.timeZone ?? "Asia/Manila");
  const currency = validateCurrency(args.currency ?? "PHP");
  if (await getOrganizationBySlug(ctx, slug)) {
    throw new ConvexError(`Organization slug already taken: ${slug}`);
  }
  const organizationId = await ctx.db.insert("organizations", {
    name,
    slug,
    timeZone,
    currency,
    status: "active",
  });
  await ctx.db.insert("memberships", {
    organizationId,
    userProfileId: args.actorProfileId,
    role: "owner",
    status: "active",
  });
  await writeAudit(ctx, {
    organizationId,
    actorProfileId: args.actorProfileId,
    action: "org.created",
    targetType: "organization",
    targetId: organizationId,
    details: name,
  });
  return { organizationId, slug };
}
const myOrganizationsCursorCodec = createScopedTimeIdCursorCodec<"memberships">(
  "my-organizations page cursor",
);
function resolveMyOrganizationsLimit(limit: number | undefined): number {
  return resolveScanLimit(limit, MAX_LIST_SCAN);
}
export interface ListMyOrganizationsPageArgs {
  userProfileId: Id<"userProfile">;
  limit?: number;
  cursor?: string;
}
export interface ListMyOrganizationsPageResult {
  items: MyOrganizationSummary[];
  truncated: boolean;
  hasMore: boolean;
  nextCursor?: string;
}
const MY_ORGANIZATIONS_LOOKAHEAD_BATCH = 64;
const MY_ORGANIZATIONS_PROBE_LIMIT = 32;
async function queryUserMembershipBatch(
  ctx: Pick<QueryCtx, "db">,
  userProfileId: Id<"userProfile">,
  cursor: TimeIdCursor<Id<"memberships">> | null,
  batchSize: number,
): Promise<Array<Doc<"memberships">>> {
  return await ctx.db
    .query("memberships")
    .withIndex("by_user", (q) => {
      const base = q.eq("userProfileId", userProfileId);
      return cursor !== null
        ? base.gte("_creationTime", cursor.creationTime)
        : base;
    })
    .order("asc")
    // eslint-disable-next-line @convex-dev/no-filter-in-query
    .filter((q) => (cursor === null ? true : timeIdTieBreakFilter(q, cursor)))
    .take(batchSize);
}
export async function listMyOrganizationsPage(
  ctx: Pick<QueryCtx, "db">,
  args: ListMyOrganizationsPageArgs,
): Promise<ListMyOrganizationsPageResult> {
  const limit = resolveMyOrganizationsLimit(args.limit);
  const initialCursor =
    args.cursor !== undefined
      ? myOrganizationsCursorCodec.decodeScoped(
          args.cursor,
          "myOrganizations",
          {
            normalizeId: (id) =>
              normalizeCursorId(
                id,
                "Invalid my-organizations page cursor",
                typeof ctx.db.normalizeId === "function"
                  ? (value) => ctx.db.normalizeId("memberships", value)
                  : undefined,
              ),
          },
        )
      : null;
  const orgCache = new Map<Id<"organizations">, Doc<"organizations"> | null>();
  const loadOrg = async (
    organizationId: Id<"organizations">,
  ): Promise<Doc<"organizations"> | null> => {
    if (!orgCache.has(organizationId)) {
      orgCache.set(
        organizationId,
        await ctx.db.get("organizations", organizationId),
      );
    }
    return orgCache.get(organizationId) ?? null;
  };
  return await collectFilteredKeysetPage({
    initialCursor,
    limit,
    maxScan: MAX_LIST_SCAN,
    batchSize: MY_ORGANIZATIONS_LOOKAHEAD_BATCH,
    probeLimit: MY_ORGANIZATIONS_PROBE_LIMIT,
    fetchBatch: (cursor, take) =>
      queryUserMembershipBatch(ctx, args.userProfileId, cursor, take),
    predicate: async (membership) =>
      (await loadOrg(membership.organizationId)) !== null,
    map: async (membership): Promise<MyOrganizationSummary> => {
      const org = await loadOrg(membership.organizationId);
      if (!org) {
        throw new Error("Unreachable: filtered membership has no organization");
      }
      return {
        _id: org._id,
        name: org.name,
        slug: org.slug,
        description: org.description ?? null,
        websiteUrl: org.websiteUrl ?? null,
        timeZone: org.timeZone,
        currency: org.currency,
        status: org.status,
        role: membership.role,
        membershipStatus: membership.status,
      };
    },
    encodeCursor: (membership) =>
      myOrganizationsCursorCodec.encode(membership, "myOrganizations"),
  });
}
export async function listMyOrganizations(
  ctx: Pick<QueryCtx, "db">,
  args: { userProfileId: Id<"userProfile">; limit?: number },
): Promise<MyOrganizationSummary[]> {
  const limit = resolveMyOrganizationsLimit(args.limit);
  const page = await listMyOrganizationsPage(ctx, { ...args, limit });
  if (page.truncated && page.items.length < limit) {
    throw new ConvexError(
      `Too many memberships for this profile (max ${MAX_LIST_SCAN}); use listMyOrganizationsPage`,
    );
  }
  return page.items;
}
export interface UpdateOrganizationArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
  name?: string;
  timeZone?: string;
  currency?: string;
  description?: string;
  websiteUrl?: string;
}
export async function updateOrganization(
  ctx: Pick<MutationCtx, "db">,
  args: UpdateOrganizationArgs,
): Promise<void> {
  const patch = {
    ...(args.name !== undefined
      ? { name: validateOrganizationName(args.name) }
      : {}),
    ...(args.timeZone !== undefined
      ? { timeZone: validateTimeZone(args.timeZone) }
      : {}),
    ...(args.currency !== undefined
      ? { currency: validateCurrency(args.currency) }
      : {}),
    ...(args.description !== undefined
      ? {
          description: normalizeOptionalDescription(args.description, {
            maxLength: MAX_ORG_DESCRIPTION_LENGTH,
          }),
        }
      : {}),
    ...(args.websiteUrl !== undefined
      ? { websiteUrl: normalizeWebsiteUrl(args.websiteUrl) }
      : {}),
  };
  if (Object.keys(patch).length === 0) return;
  await ctx.db.patch("organizations", args.organizationId, patch);
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "org.updated",
    targetType: "organization",
    targetId: args.organizationId,
    details: Object.keys(patch).join(","),
  });
}
export interface ArchiveOrganizationArgs {
  organizationId: Id<"organizations">;
  actorProfileId: Id<"userProfile">;
}
export async function archiveOrganization(
  ctx: Pick<MutationCtx, "db">,
  args: ArchiveOrganizationArgs,
): Promise<void> {
  await ctx.db.patch("organizations", args.organizationId, {
    status: "archived",
  });
  const pendingInvitations = assertBoundedRows(
    await ctx.db
      .query("invitations")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", args.organizationId).eq("status", "pending"),
      )
      .take(MAX_ARCHIVE_INVITATION_SCAN + 1),
    MAX_ARCHIVE_INVITATION_SCAN,
    "Pending invitations for organization archive",
  );
  for (const invitation of pendingInvitations) {
    await ctx.db.patch("invitations", invitation._id, { status: "expired" });
  }
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "org.archived",
    targetType: "organization",
    targetId: args.organizationId,
  });
}
