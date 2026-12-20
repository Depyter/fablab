// Phase 6 comms product: occurrence announcements fanned out to active
// seat-holding registrants who are active org members and have not opted out
// of announcements. Each send creates a commsAnnouncements row whose id seeds
// per-recipient notification idempotency keys (so repeated identical
// announcements are allowed but each announcement sends at most once per user).
import { ConvexError, v } from "convex/values";
import { idempotencyKey as buildIdempotencyKey } from "../../shared/notifications";
import type { Id } from "../_generated/dataModel";
import { writeAudit } from "../lib/audit";
import {
  authzMutation,
  getMembership,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import { isSuspendedProfile } from "../lib/profileHelpers";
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

export const sendAnnouncement = authzMutation({
  rateLimit: "sendAnnouncement",
  args: {
    occurrenceId: v.id("occurrences"),
    title: v.string(),
    message: v.string(),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "session.manage");

    const title = args.title.trim();
    assertNoDisallowedControlChars(title, "title");
    if (title.length < 1 || title.length > MAX_TITLE_LENGTH) {
      throw new ConvexError(`title must be 1-${MAX_TITLE_LENGTH} characters`);
    }
    const message = args.message.trim();
    assertNoDisallowedControlChars(message, "message");
    if (message.length < 1 || message.length > MAX_MESSAGE_LENGTH) {
      throw new ConvexError(
        `message must be 1-${MAX_MESSAGE_LENGTH} characters`,
      );
    }

    const occurrence = await ctx.db.get("occurrences", args.occurrenceId);
    if (!occurrence || occurrence.organizationId !== org._id) {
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
      const registrations = await ctx.db
        .query("registrations")
        .withIndex("by_occurrence_status", (q) =>
          q.eq("occurrenceId", occurrence._id).eq("status", status),
        )
        .take(MAX_ANNOUNCEMENT_RECIPIENTS + 1);
      if (registrations.length > MAX_ANNOUNCEMENT_RECIPIENTS) {
        throw new ConvexError(
          "Occurrence has too many recipients for a single announcement",
        );
      }
      for (const registration of registrations) {
        if (registration.organizationId !== org._id) continue;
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
      organizationId: org._id,
      occurrenceId: occurrence._id,
      sentBy: ctx.actor.profile._id,
      title,
      message,
    });

    let recipientCount = 0;
    for (const participantId of recipientIds) {
      const profile = await ctx.db.get("userProfile", participantId);
      if (!profile || isSuspendedProfile(profile)) continue;
      const membership = await getMembership(ctx, org._id, participantId);
      if (membership?.status !== "active") continue;
      const preferences = await getPreferencesFor(ctx, org._id, participantId);
      if (preferences.announcementsOptOut) continue;

      await enqueueNotification(ctx, {
        organizationId: org._id,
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
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "announcement.sent",
      targetType: "commsAnnouncement",
      targetId: announcementId,
      details: `occurrence=${occurrence._id} recipients=${recipientCount}`,
    });
    return { announcementId, recipientCount };
  },
});
