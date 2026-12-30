// Notify occurrence announcements service: commsAnnouncements ownership.
import { ConvexError } from "convex/values";
import { idempotencyKey as buildIdempotencyKey } from "../../../shared/notifications";
import { internal } from "../../_generated/api";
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
import { assertNoControlChars } from "../../lib/invariants";
import { resolveSafeWakeAt } from "../../lib/scheduling";
import { getPreferencesFor } from "./preferences";
import {
  enqueueNotification,
  type RenderedNotification,
  renderNotificationContent,
} from "./queue";

const MAX_TITLE_LENGTH = 200;
const MAX_MESSAGE_LENGTH = 4000;
const MAX_ANNOUNCEMENT_RECIPIENTS = 500;
const ANNOUNCEMENT_RECIPIENT_STATUSES = [
  "registered",
  "confirmed",
  "checkedIn",
  "attended",
] as const;

function normalizeAnnouncementField(
  raw: string,
  field: string,
  maxLength: number,
): string {
  const value = raw.trim();
  assertNoControlChars(value, field, { allowNewlinesAndTabs: true });
  if (value.length < 1 || value.length > maxLength) {
    throw new ConvexError(`${field} must be 1-${maxLength} characters`);
  }
  return value;
}

async function collectAnnouncementRecipients(
  ctx: { db: MutationCtx["db"] },
  organizationId: Id<"organizations">,
  occurrenceId: Id<"occurrences">,
): Promise<Array<Id<"userProfile">>> {
  const seen = new Set<Id<"userProfile">>();
  const recipientIds: Array<Id<"userProfile">> = [];
  for (const status of ANNOUNCEMENT_RECIPIENT_STATUSES) {
    const { rows, truncated } = await listRegistrationDocsByOccurrence(ctx, {
      occurrenceId,
      status,
      limit: MAX_ANNOUNCEMENT_RECIPIENTS,
    });
    if (truncated) {
      throw new ConvexError(
        "Occurrence has too many recipients for a single announcement",
      );
    }
    for (const registration of rows) {
      if (registration.organizationId !== organizationId) continue;
      const participantId = registration.participantProfileId;
      if (seen.has(participantId)) continue;
      if (seen.size >= MAX_ANNOUNCEMENT_RECIPIENTS) {
        throw new ConvexError(
          "Occurrence has too many recipients for a single announcement",
        );
      }
      seen.add(participantId);
      recipientIds.push(participantId);
    }
  }
  return recipientIds;
}

export async function sendAnnouncementForOrg(
  ctx: { db: MutationCtx["db"]; scheduler?: MutationCtx["scheduler"] },
  args: {
    organizationId: Id<"organizations">;
    occurrenceId: Id<"occurrences">;
    actorProfileId: Id<"userProfile">;
    title: string;
    message: string;
  },
) {
  const title = normalizeAnnouncementField(
    args.title,
    "title",
    MAX_TITLE_LENGTH,
  );
  const message = normalizeAnnouncementField(
    args.message,
    "message",
    MAX_MESSAGE_LENGTH,
  );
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
  const recipientIds = await collectAnnouncementRecipients(
    ctx,
    args.organizationId,
    occurrence._id,
  );

  const now = Date.now();
  const payload = { title, message };
  const preRendered: RenderedNotification | undefined =
    recipientIds.length > 0
      ? await renderNotificationContent(ctx, {
          organizationId: args.organizationId,
          templateKey: "announcement.generic",
          channel: "email",
          payload,
          now,
        })
      : undefined;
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
    if (!profile || isProfileSuspendedProfile(profile, now)) continue;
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
      payload,
      idempotencyKey: buildIdempotencyKey([
        "announcement",
        String(announcementId),
        String(participantId),
      ]),
      now,
      preRendered,
      skipSchedule: true,
    });
    recipientCount++;
  }

  if (recipientCount > 0 && ctx.scheduler && preRendered !== undefined) {
    const wakeAt = resolveSafeWakeAt(now, preRendered.fireAt);
    if (wakeAt !== null) {
      await ctx.scheduler.runAt(
        wakeAt,
        internal.notify.queue.deliverDueNotifications,
        {},
      );
    }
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
