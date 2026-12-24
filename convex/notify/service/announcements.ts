// Phase 6 comms product: occurrence announcement domain service. Owns
// `commsAnnouncements` writes, occurrence/registration eligibility reads,
// recipient bounds/deduplication, suspended-member and membership/opt-out
// filtering, per-announcement notification idempotency keys, and audit.
// Convex endpoint in ../announcements.ts stays a thin authz/validator wrapper
// over `sendAnnouncementForOrg`.
//
// Cross-domain reads route through the events service (occurrences,
// registrations) and identity service (userProfile, memberships); announcement
// writes and notificationPreferences reads remain owned by the notify service.
import { ConvexError } from "convex/values";
import { idempotencyKey as buildIdempotencyKey } from "../../../shared/notifications";
import type { Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import {
  getOccurrenceById,
  listRegistrationDocsByOccurrence,
} from "../../events/service";
import {
  getMembershipForOrgUser,
  getProfileById,
  isActiveOrgMembership,
  isProfileSuspendedProfile,
} from "../../identity/service";
import { writeAudit } from "../../lib/audit";
import { getPreferencesFor } from "./preferences";
import { enqueueNotification } from "./queue";

const MAX_TITLE_LENGTH = 200;
const MAX_MESSAGE_LENGTH = 4000;
const MAX_ANNOUNCEMENT_RECIPIENTS = 500;
const ANNOUNCEMENT_RECIPIENT_STATUSES = [
  "registered",
  "confirmed",
  "checkedIn",
  "attended",
] as const;

function assertNoDisallowedControlChars(value: string, field: string): void {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    // Newline and tab are allowed in announcement body/title text; all other
    // C0/C1 control characters are rejected.
    if (code === 0x09 || code === 0x0a) continue;
    if ((code >= 0x00 && code <= 0x1f) || (code >= 0x7f && code <= 0x9f)) {
      throw new ConvexError(`${field} must not contain control characters`);
    }
  }
}

/** Arguments for sending one occurrence announcement within an organization. */
export interface SendAnnouncementForOrgArgs {
  organizationId: Id<"organizations">;
  occurrenceId: Id<"occurrences">;
  actorProfileId: Id<"userProfile">;
  title: string;
  message: string;
}

/** Result of a successful announcement send: created row id + notified count. */
export interface SendAnnouncementResult {
  announcementId: Id<"commsAnnouncements">;
  recipientCount: number;
}

/**
 * Send an organization-scoped announcement for an occurrence: trims and
 * validates title/message (control chars, non-empty, length bounds:
 * title 1-200, message 1-4000), requires the occurrence to exist in the
 * organization and not be cancelled, scans at most 500 unique seat-holding
 * registrants (registered/confirmed/checkedIn/attended, org-scoped) and
 * rejects before writing anything when the cap is exceeded, inserts the
 * `commsAnnouncements` row with the actor as sender, enqueues one
 * `announcement.generic` email notification per eligible active org member
 * who is not suspended and has not opted out (idempotency key scoped to
 * announcement+recipient), and writes the `announcement.sent` audit row with
 * occurrence and recipient-count details. Repeated identical announcements are
 * allowed and each creates a new row/recipient keys.
 */
export async function sendAnnouncementForOrg(
  ctx: { db: MutationCtx["db"] },
  args: SendAnnouncementForOrgArgs,
): Promise<SendAnnouncementResult> {
  const title = args.title.trim();
  assertNoDisallowedControlChars(title, "title");
  if (title.length < 1 || title.length > MAX_TITLE_LENGTH) {
    throw new ConvexError(`title must be 1-${MAX_TITLE_LENGTH} characters`);
  }
  const message = args.message.trim();
  assertNoDisallowedControlChars(message, "message");
  if (message.length < 1 || message.length > MAX_MESSAGE_LENGTH) {
    throw new ConvexError(`message must be 1-${MAX_MESSAGE_LENGTH} characters`);
  }

  const occurrence = await getOccurrenceById(ctx, {
    organizationId: args.organizationId,
    occurrenceId: args.occurrenceId,
  });
  if (!occurrence) {
    throw new ConvexError("Occurrence not found in this organization");
  }
  if (occurrence.status === "cancelled") {
    throw new ConvexError("Occurrence is cancelled");
  }

  // Bounded fanout: scan at most cap+1 registrations per seat-holding
  // status and reject before writing anything if there are too many unique
  // recipients for a single transactional announcement.
  const seenRecipients = new Set<Id<"userProfile">>();
  const recipientIds: Array<Id<"userProfile">> = [];
  for (const status of ANNOUNCEMENT_RECIPIENT_STATUSES) {
    const { rows: registrations, truncated } =
      await listRegistrationDocsByOccurrence(ctx, {
        occurrenceId: occurrence._id,
        status,
        limit: MAX_ANNOUNCEMENT_RECIPIENTS,
      });
    if (truncated) {
      throw new ConvexError(
        "Occurrence has too many recipients for a single announcement",
      );
    }
    for (const registration of registrations) {
      if (registration.organizationId !== args.organizationId) continue;
      const participantId = registration.participantProfileId;
      if (seenRecipients.has(participantId)) continue;
      if (seenRecipients.size >= MAX_ANNOUNCEMENT_RECIPIENTS) {
        throw new ConvexError(
          "Occurrence has too many recipients for a single announcement",
        );
      }
      seenRecipients.add(participantId);
      recipientIds.push(participantId);
    }
  }

  const announcementId = await ctx.db.insert("commsAnnouncements", {
    organizationId: args.organizationId,
    occurrenceId: occurrence._id,
    sentBy: args.actorProfileId,
    title,
    message,
  });

  let recipientCount = 0;
  for (const participantId of recipientIds) {
    const profile = await getProfileById(ctx, participantId);
    if (!profile || isProfileSuspendedProfile(profile)) continue;
    const membership = await getMembershipForOrgUser(
      ctx,
      args.organizationId,
      participantId,
    );
    if (!isActiveOrgMembership(membership)) continue;
    const preferences = await getPreferencesFor(
      ctx,
      args.organizationId,
      participantId,
    );
    if (preferences.announcementsOptOut) continue;

    await enqueueNotification(ctx, {
      organizationId: args.organizationId,
      recipientProfileId: participantId,
      channel: "email",
      templateKey: "announcement.generic",
      eventType: "announcement",
      aggregateType: "occurrence",
      aggregateId: occurrence._id,
      payload: { title, message },
      idempotencyKey: buildIdempotencyKey([
        "announcement",
        String(announcementId),
        String(participantId),
      ]),
    });
    recipientCount++;
  }

  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "announcement.sent",
    targetType: "commsAnnouncement",
    targetId: announcementId,
    details: `occurrence=${occurrence._id} recipients=${recipientCount}`,
  });
  return { announcementId, recipientCount };
}
