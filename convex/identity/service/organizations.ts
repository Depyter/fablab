// Phase 1 identity organizations domain service: owns organization,
// membership (owner bootstrap), invitation (archive expiry), and audit table
// access and business rules. Convex endpoints in ../organizations.ts stay thin
// authz/validator wrappers over these functions; other domains should call the
// exported source/query helpers instead of reading or writing these tables
// directly.
import { ConvexError } from "convex/values";
import { slugifyGeneric } from "../../../shared/platformConfig";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { writeAudit } from "../../lib/audit";
import type { Actor } from "../../lib/authz";
import { assertBoundedRows } from "../../lib/boundedRows";

const MAX_ORG_DESCRIPTION_LENGTH = 2000;
const MAX_ORG_WEBSITE_URL_LENGTH = 500;
/** Hard cap for bounded active-organization list/scan queries. */
export const MAX_ACTIVE_ORGANIZATIONS_LIST = 500;
/** Fail-closed cap for pending invitations expired by organization archive. */
const MAX_ARCHIVE_INVITATION_SCAN = 1000;

/** Shared hard cap for bounded client-facing list scans (overflow at +1). */
export const MAX_LIST_SCAN = 1000;

function compareOrganizationAge(
  a: Doc<"organizations">,
  b: Doc<"organizations">,
): number {
  return (
    a._creationTime - b._creationTime ||
    (a._id < b._id ? -1 : a._id > b._id ? 1 : 0)
  );
}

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

/**
 * Load an organization by id. Cross-domain callers should use this source
 * helper instead of reading the `organizations` table directly. Returns `null`
 * when the organization does not exist. Raw read caveat: archived organizations
 * are returned too; gate with `isOrganizationActive` or use an active-only
 * helper before exposing or mutating org-scoped data.
 */
export async function getOrganizationById(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
): Promise<Doc<"organizations"> | null> {
  return await ctx.db.get("organizations", organizationId);
}

/**
 * Raw lookup of an organization by exact slug using the `by_slug` index.
 * Does not trim or normalize the slug and returns archived organizations as
 * well as active ones; use `getActiveOrganizationBySlug` for public/active
 * lookups.
 */
export async function getOrganizationBySlug(
  ctx: DbCtx,
  slug: string,
): Promise<Doc<"organizations"> | null> {
  return await ctx.db
    .query("organizations")
    .withIndex("by_slug", (q) => q.eq("slug", slug))
    .first();
}

/**
 * Resolve an active organization by slug: trims the input, treats
 * missing/blank slugs and archived organizations as `null`, and otherwise
 * returns the organization row. Preserves the public discovery/availability
 * lookup semantics.
 */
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

/** Arguments for `listActiveOrganizations`. */
export interface ListActiveOrganizationsArgs {
  /** Maximum number of active organizations to return (1..500). */
  limit: number;
  /** Opaque pagination cursor from a previous page's `nextCursor`. */
  cursor?: string;
}

/** Bounded result of `listActiveOrganizations`. */
export interface ListActiveOrganizationsResult {
  organizations: Array<Doc<"organizations">>;
  /** True when at least one more active organization exists past `limit`. */
  truncated: boolean;
  /** Continuation cursor when `truncated` is true. */
  nextCursor?: string;
}

interface OrganizationPageCursor {
  creationTime: number;
  id: Id<"organizations">;
}

function decodeOrganizationPageCursor(raw: string): OrganizationPageCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConvexError("Invalid organization page cursor");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConvexError("Invalid organization page cursor");
  }
  const obj = parsed as Record<string, unknown>;
  if (
    typeof obj.creationTime !== "number" ||
    !Number.isFinite(obj.creationTime) ||
    typeof obj.id !== "string"
  ) {
    throw new ConvexError("Invalid organization page cursor");
  }
  return {
    creationTime: obj.creationTime,
    id: obj.id as Id<"organizations">,
  };
}

function encodeOrganizationPageCursor(
  organization: Doc<"organizations">,
): string {
  return JSON.stringify({
    creationTime: organization._creationTime,
    id: organization._id,
  });
}

/**
 * List active organizations using the bounded `by_status` index scan (up to
 * `MAX_ACTIVE_ORGANIZATIONS_LIST` rows). Returns the oldest-first page past
 * `cursor` (creationTime/id keyset) and a `truncated` flag plus `nextCursor`
 * when an extra active row exists for explicit overflow handling or cursor
 * continuation. Archived organizations are excluded by the index.
 */
export async function listActiveOrganizations(
  ctx: DbCtx,
  args: ListActiveOrganizationsArgs,
): Promise<ListActiveOrganizationsResult> {
  const { limit } = args;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_ACTIVE_ORGANIZATIONS_LIST
  ) {
    throw new ConvexError(
      `limit must be an integer in [1, ${MAX_ACTIVE_ORGANIZATIONS_LIST}]`,
    );
  }
  const cursor =
    args.cursor !== undefined
      ? decodeOrganizationPageCursor(args.cursor)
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
    // Keyset cursor tie-break skips same-key rows after the cursor;
    // the index range already seeks to the cursor key.
    // eslint-disable-next-line @convex-dev/no-filter-in-query
    .filter((q) => {
      if (cursor === null) return true;
      return q.or(
        q.gt(q.field("_creationTime"), cursor.creationTime),
        q.and(
          q.eq(q.field("_creationTime"), cursor.creationTime),
          q.gt(q.field("_id"), cursor.id),
        ),
      );
    })
    .take(limit + 1);
  const truncated = raw.length > limit;
  const pageRows = truncated ? raw.slice(0, limit) : raw;
  const organizations = [...pageRows].sort(compareOrganizationAge);
  const last = organizations[organizations.length - 1];
  return {
    organizations,
    truncated,
    ...(truncated && last !== undefined
      ? { nextCursor: encodeOrganizationPageCursor(last) }
      : {}),
  };
}

/**
 * Resolve the oldest active organization (by `_creationTime`, then `_id`).
 * Without `scanLimit`, uses the `by_status` index's ascending `.first()` read
 * (availability lookup semantics, no extra scan). With `scanLimit` (1..500),
 * bounds the index scan to `scanLimit` rows before sorting, matching the
 * discovery default-organization scan; archived organizations are excluded by
 * the index and missing/archived-only deployments return `null`.
 */
export async function getOldestActiveOrganization(
  ctx: DbCtx,
  scanLimit?: number,
): Promise<Doc<"organizations"> | null> {
  if (scanLimit === undefined) {
    return await ctx.db
      .query("organizations")
      .withIndex("by_status", (q) => q.eq("status", "active"))
      .order("asc")
      .first();
  }
  if (
    !Number.isSafeInteger(scanLimit) ||
    scanLimit < 1 ||
    scanLimit > MAX_ACTIVE_ORGANIZATIONS_LIST
  ) {
    throw new ConvexError(
      `scanLimit must be an integer in [1, ${MAX_ACTIVE_ORGANIZATIONS_LIST}]`,
    );
  }
  const rows = await ctx.db
    .query("organizations")
    .withIndex("by_status", (q) => q.eq("status", "active"))
    .order("asc")
    .take(scanLimit);
  const sorted = [...rows].sort(compareOrganizationAge);
  return sorted[0] ?? null;
}

/**
 * True when the organization exists and its status is `"active"`.
 */
export function isOrganizationActive(
  organization: Doc<"organizations"> | null | undefined,
): boolean {
  return organization?.status === "active";
}

/**
 * Resolve the current organization from an authz-resolved actor. Throws
 * `Organization required` when the actor has no active organization context.
 */
export function getOrganizationForActor(actor: Actor): Doc<"organizations"> {
  if (!actor.organization) throw new ConvexError("Organization required");
  return actor.organization;
}

/**
 * Validate an IANA time zone string and return it unchanged. Throws
 * `Invalid time zone: <value>` when Intl rejects it.
 */
export function validateTimeZone(timeZone: string): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new ConvexError(`Invalid time zone: ${timeZone}`);
  }
  return timeZone;
}

/**
 * Validate a 3-letter uppercase ISO currency code and return it unchanged.
 * Throws `Currency must be a 3-letter uppercase ISO code` otherwise.
 */
export function validateCurrency(currency: string): string {
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new ConvexError("Currency must be a 3-letter uppercase ISO code");
  }
  return currency;
}

/**
 * Trim an organization description, enforce the 2000-character cap, and
 * collapse blank input to `undefined` so the field is cleared on patch.
 */
export function normalizeDescription(description: string): string | undefined {
  const trimmed = description.trim();
  if (trimmed.length > MAX_ORG_DESCRIPTION_LENGTH) {
    throw new ConvexError(
      `description must be at most ${MAX_ORG_DESCRIPTION_LENGTH} characters`,
    );
  }
  return trimmed === "" ? undefined : trimmed;
}

/**
 * Normalize an optional organization website URL: blank input clears the
 * field, otherwise enforce the length cap, reject control characters and
 * embedded credentials, require http(s), and return the canonical URL string.
 */
export function normalizeWebsiteUrl(websiteUrl: string): string | undefined {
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

export interface CreateOrganizationArgs {
  actorProfileId: Id<"userProfile">;
  name: string;
  slug?: string;
  timeZone?: string;
  currency?: string;
}

/**
 * Create an organization with a unique slug, bootstrap the caller as an active
 * owner membership, and write the `org.created` audit row. Privilege gating
 * (`org.create`) stays at the endpoint authz boundary.
 */
export async function createOrganization(
  ctx: Pick<MutationCtx, "db">,
  args: CreateOrganizationArgs,
): Promise<{ organizationId: Id<"organizations">; slug: string }> {
  const name = args.name.trim();
  if (!name) throw new ConvexError("Organization name must not be empty");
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
  const existing = await ctx.db
    .query("organizations")
    .withIndex("by_slug", (q) => q.eq("slug", slug))
    .first();
  if (existing)
    throw new ConvexError(`Organization slug already taken: ${slug}`);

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

/**
 * List organizations visible through a profile's memberships, skipping
 * memberships whose organization row no longer exists. Includes archived
 * organizations and suspended memberships with their raw statuses. Bounded to
 * `MAX_LIST_SCAN` membership rows through `by_user` and fails closed when a
 * profile exceeds the cap.
 */
export async function listMyOrganizations(
  ctx: Pick<QueryCtx, "db">,
  args: { userProfileId: Id<"userProfile"> },
): Promise<MyOrganizationSummary[]> {
  const memberships = await ctx.db
    .query("memberships")
    .withIndex("by_user", (q) => q.eq("userProfileId", args.userProfileId))
    .take(MAX_LIST_SCAN + 1);
  if (memberships.length > MAX_LIST_SCAN) {
    throw new ConvexError(
      `Too many memberships for this profile (max ${MAX_LIST_SCAN})`,
    );
  }
  const out: MyOrganizationSummary[] = [];
  for (const m of memberships) {
    const org = await ctx.db.get("organizations", m.organizationId);
    if (!org) continue;
    out.push({
      _id: org._id,
      name: org.name,
      slug: org.slug,
      description: org.description ?? null,
      websiteUrl: org.websiteUrl ?? null,
      timeZone: org.timeZone,
      currency: org.currency,
      status: org.status,
      role: m.role,
      membershipStatus: m.status,
    });
  }
  return out;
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

/**
 * Validate and patch organization fields. Returns without writing when no
 * fields were provided; otherwise patches and writes the `org.updated` audit
 * row with the comma-joined patched field names.
 */
export async function updateOrganization(
  ctx: Pick<MutationCtx, "db">,
  args: UpdateOrganizationArgs,
): Promise<void> {
  const patch: {
    name?: string;
    timeZone?: string;
    currency?: string;
    description?: string | undefined;
    websiteUrl?: string | undefined;
  } = {};
  if (args.name !== undefined) {
    const name = args.name.trim();
    if (!name) throw new ConvexError("Organization name must not be empty");
    patch.name = name;
  }
  if (args.timeZone !== undefined) {
    patch.timeZone = validateTimeZone(args.timeZone);
  }
  if (args.currency !== undefined) {
    patch.currency = validateCurrency(args.currency);
  }
  if (args.description !== undefined) {
    patch.description = normalizeDescription(args.description);
  }
  if (args.websiteUrl !== undefined) {
    patch.websiteUrl = normalizeWebsiteUrl(args.websiteUrl);
  }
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

/**
 * Archive an organization, expire all pending invitations in the same
 * transaction so archived orgs cannot be joined with stale invites, and write
 * the `org.archived` audit row.
 */
export async function archiveOrganization(
  ctx: Pick<MutationCtx, "db">,
  args: ArchiveOrganizationArgs,
): Promise<void> {
  await ctx.db.patch("organizations", args.organizationId, {
    status: "archived",
  });
  // Expire pending invitations in the same transaction so archived orgs
  // cannot be joined with stale invites.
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
