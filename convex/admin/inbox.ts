// Staff inbox aggregate for the admin shell: one bounded, org-scoped read
// that groups everything waiting on a person_oldest bookings awaiting a
// decision, unverified money, pending registration approvals, payment
// intents about to expire, dead-lettered deliveries, flagged files, and
// the bookings scheduled for today in the org timezone.
// Severity ordering is a frontend concern; this query only collects the
// bounded sections. Staff tier only (owner/admin/staff, or a platform
// admin), mirroring filesGateway/admin.
import { ConvexError } from "convex/values";
import { hasPlatformPrivilege } from "../../shared/policy";
import { zonedDayBounds } from "../../shared/zonedTime";
import type { Doc, Id } from "../_generated/dataModel";
import {
  type Actor,
  authzQuery,
  requireOrganization,
  resolveDefaultOrganizationMembership,
} from "../lib/authz";
import { isSuspendedProfile } from "../lib/profileHelpers";

const SECTION_LIMIT = 25;
const EXPIRING_WINDOW_MS = 10 * 60 * 1000;
const EXPIRING_SCAN_LIMIT = 500;
const SCAN_LIMIT = 200;
const NOTIFICATION_SCAN_LIMIT = 100;

function requireStaffTier(actor: Actor): void {
  if (hasPlatformPrivilege(actor.profile.privileges, "platform.admin")) {
    return;
  }
  if (
    actor.orgRole !== "owner" &&
    actor.orgRole !== "admin" &&
    actor.orgRole !== "staff"
  ) {
    throw new ConvexError("Forbidden: insufficient-role");
  }
}

export const getStaffInbox = authzQuery({
  args: {},
  handler: async (ctx, _args) => {
    const org = requireOrganization(ctx.actor);
    requireStaffTier(ctx.actor);
    const now = Date.now();

    const profileName = async (
      profileId: Id<"userProfile">,
    ): Promise<string> => {
      const profile = await ctx.db.get("userProfile", profileId);
      return profile?.name ?? "Unknown";
    };

    // Decisions: pending bookings, oldest first (longest waiting wins).
    const pendingBookings = await ctx.db
      .query("bookings")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", org._id).eq("status", "pending"),
      )
      .order("asc")
      .take(SECTION_LIMIT);
    const decisions = [];
    for (const booking of pendingBookings) {
      decisions.push({
        bookingId: booking._id,
        title: booking.title,
        kind: booking.kind,
        participantName: await profileName(booking.participantProfileId),
        waitingSince: booking._creationTime,
      });
    }

    // Money to verify: participant-submitted payments awaiting staff
    // confirmation, newest first, via the bounded org+status+kind index.
    // Refund-kind rows are excluded by the index predicate: they are
    // staff-issued, never participant-submitted money to verify.
    const unverifiedPayments = await ctx.db
      .query("payments")
      .withIndex("by_org_status_kind", (q) =>
        q
          .eq("organizationId", org._id)
          .eq("status", "unverified")
          .eq("kind", "payment"),
      )
      .order("desc")
      .take(SECTION_LIMIT);
    const moneyToVerify = [];
    for (const payment of unverifiedPayments) {
      const booking = await ctx.db.get("bookings", payment.bookingId);
      if (!booking || booking.organizationId !== org._id) continue;
      moneyToVerify.push({
        participantName: await profileName(booking.participantProfileId),
        paymentId: payment._id,
        bookingId: payment.bookingId,
        title: booking.title,
        amountCents: payment.amountCents,
        reference: payment.reference,
        mode: payment.mode,
        kind: payment.kind,
        bookingStatus: booking.status,
        createdAt: payment._creationTime,
      });
    }

    // Pending approvals: registrations waiting on staff approval. The
    // occurrence/eventType joins are org-checked and fall back to null so
    // the UI can disable Approve with an honest reason instead of acting
    // on a session that has passed or an event that is no longer active.
    const pendingRegistrations = await ctx.db
      .query("registrations")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", org._id).eq("status", "pendingApproval"),
      )
      .order("asc")
      .take(SECTION_LIMIT);
    const pendingApprovals = [];
    for (const registration of pendingRegistrations) {
      const eventType = await ctx.db.get(
        "eventTypes",
        registration.eventTypeId,
      );
      const occurrence = await ctx.db.get(
        "occurrences",
        registration.occurrenceId,
      );
      const occurrenceInOrg =
        occurrence?.organizationId === org._id ? occurrence : null;
      pendingApprovals.push({
        registrationId: registration._id,
        occurrenceId: registration.occurrenceId,
        eventTypeName:
          eventType?.organizationId === org._id
            ? eventType.name
            : "Unknown event",
        participantId: registration.participantProfileId,
        participantName: await profileName(registration.participantProfileId),
        occurrenceStatus: occurrenceInOrg?.status ?? null,
        occurrenceStartsAt: occurrenceInOrg?.startsAt ?? null,
        eventTypeStatus:
          eventType?.organizationId === org._id ? eventType.status : null,
        createdAt: registration._creationTime,
      });
    }

    // Expiring intents: open payment holds expiring within 10 minutes
    // (already-expired holds included), soonest expiry first. The scan
    // walks newest-created-first so a long tail of old requiresAction
    // rows cannot crowd out recently-created holds about to expire.
    const openIntents = await ctx.db
      .query("paymentIntents")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", org._id).eq("status", "requiresAction"),
      )
      .order("desc")
      .take(EXPIRING_SCAN_LIMIT);
    const expiringIntents = [];
    const soonExpiring = openIntents
      .filter((intent) => intent.expiresAt <= now + EXPIRING_WINDOW_MS)
      .sort((a, b) => a.expiresAt - b.expiresAt)
      .slice(0, SECTION_LIMIT);
    for (const intent of soonExpiring) {
      const booking = await ctx.db.get("bookings", intent.bookingId);
      expiringIntents.push({
        intentId: intent._id,
        bookingId: intent.bookingId,
        bookingTitle:
          booking?.organizationId === org._id
            ? booking.title
            : "Unknown booking",
        amountCents: intent.amountCents,
        expiresAt: intent.expiresAt,
        provider: intent.provider,
      });
    }

    // Happening today: bookings whose lines (or linked occurrence) start
    // today in the org timezone, deduped per booking and sorted by start.
    // Cancelled/rejected bookings are dropped; completion/payment state
    // rides along so the UI can derive the single next step per row.
    const todayBounds = zonedDayBounds(org.timeZone, now);
    const scheduleByBooking = new Map<
      Id<"bookings">,
      { startsAt: number; endsAt: number }
    >();
    const mergeScheduleWindow = (
      bookingId: Id<"bookings">,
      startsAt: number,
      endsAt: number,
    ) => {
      const existing = scheduleByBooking.get(bookingId);
      if (!existing) {
        scheduleByBooking.set(bookingId, { startsAt, endsAt });
        return;
      }
      existing.startsAt = Math.min(existing.startsAt, startsAt);
      existing.endsAt = Math.max(existing.endsAt, endsAt);
    };
    const todayLines = await ctx.db
      .query("bookingLines")
      .withIndex("by_org_start", (q) =>
        q
          .eq("organizationId", org._id)
          .gte("startsAt", todayBounds.startMs)
          .lt("startsAt", todayBounds.endMs),
      )
      .take(200);
    for (const line of todayLines) {
      mergeScheduleWindow(line.bookingId, line.startsAt, line.endsAt);
    }
    const todayOccurrences = await ctx.db
      .query("occurrences")
      .withIndex("by_org_start", (q) =>
        q
          .eq("organizationId", org._id)
          .gte("startsAt", todayBounds.startMs)
          .lt("startsAt", todayBounds.endMs),
      )
      .take(50);
    for (const occurrence of todayOccurrences) {
      if (occurrence.status === "cancelled") continue;
      const occurrenceBookings = await ctx.db
        .query("bookings")
        .withIndex("by_occurrence", (q) => q.eq("occurrenceId", occurrence._id))
        .take(25);
      for (const booking of occurrenceBookings) {
        mergeScheduleWindow(
          booking._id,
          occurrence.startsAt,
          occurrence.endsAt,
        );
      }
    }
    const todayScheduleItems = [];
    const sortedSchedule = [...scheduleByBooking.entries()].sort(
      (a, b) => a[1].startsAt - b[1].startsAt || a[0].localeCompare(b[0]),
    );
    for (const [bookingId, window] of sortedSchedule) {
      if (todayScheduleItems.length >= SECTION_LIMIT) break;
      const booking = await ctx.db.get("bookings", bookingId);
      if (!booking || booking.organizationId !== org._id) continue;
      if (booking.status === "cancelled" || booking.status === "rejected") {
        continue;
      }
      todayScheduleItems.push({
        bookingId: booking._id,
        title: booking.title,
        kind: booking.kind,
        participantName: await profileName(booking.participantProfileId),
        startsAt: window.startsAt,
        endsAt: window.endsAt,
        status: booking.status,
        totalCents: booking.totalCents,
        totalPaidCents: booking.totalPaidCents,
        assignedStaffProfileId: booking.assignedStaffProfileId ?? null,
        assignedStaffName: booking.assignedStaffProfileId
          ? await profileName(booking.assignedStaffProfileId)
          : null,
      });
    }

    // Delivery failures: dead-lettered domain events (explicit
    // deadLetteredAt marker; legacy fallback covers rows dead-lettered before
    // that marker existed — consumedAt set, attempts exhausted, lastError
    // present), failed/dead webhook deliveries, and dead-lettered
    // notifications. Counts are bounded by the scan window: countsCapped is
    // true when any candidate scan hit its take cap, in which case the counts
    // describe only the recent window scanned.
    const recentDomainEvents = await ctx.db
      .query("domainEvents")
      .withIndex("by_org", (q) => q.eq("organizationId", org._id))
      .order("desc")
      .take(SCAN_LIMIT);
    const deadDomainEvents = recentDomainEvents.filter(
      (event) =>
        event.deadLetteredAt !== undefined ||
        (event.consumedAt !== 0 &&
          event.attempts >= 5 &&
          Boolean(event.lastError)),
    );

    const recentWebhookDeliveries = await ctx.db
      .query("webhookDeliveries")
      .withIndex("by_org", (q) => q.eq("organizationId", org._id))
      .order("desc")
      .take(SCAN_LIMIT);
    const failedWebhookDeliveries = recentWebhookDeliveries.filter(
      (delivery) =>
        delivery.status === "failed" || delivery.status === "deadLetter",
    );

    const deadNotifications = await ctx.db
      .query("notifications")
      .withIndex("by_org_status", (q) =>
        q.eq("organizationId", org._id).eq("status", "deadLetter"),
      )
      .order("desc")
      .take(NOTIFICATION_SCAN_LIMIT);

    const deliveryCountsCapped =
      recentDomainEvents.length >= SCAN_LIMIT ||
      recentWebhookDeliveries.length >= SCAN_LIMIT ||
      deadNotifications.length >= NOTIFICATION_SCAN_LIMIT;

    // Files attention: flagged uploads (never claimable/servable) plus a
    // pending-moderation count so the queue size stays visible. Counts
    // are bounded: each candidate scan is capped (tagged by_org desc,
    // untagged by_status desc), so flaggedCount/pendingCount describe the
    // scanned windows only and countsCapped flags a hit cap. Untagged
    // (pre-claim) uploads count only when the uploader profile exists and is
    // not suspended AND the uploader's default active organization (oldest
    // active membership in an active org, mirroring authz default resolution)
    // is the staff org; platform admins retain visibility. Tagged files from
    // another organization are never included.
    const taggedFiles = await ctx.db
      .query("fileRecords")
      .withIndex("by_org", (q) => q.eq("organizationId", org._id))
      .order("desc")
      .take(SCAN_LIMIT);
    const untaggedFlaggedCandidates = await ctx.db
      .query("fileRecords")
      .withIndex("by_status", (q) => q.eq("status", "flagged"))
      .order("desc")
      .take(SCAN_LIMIT);
    const untaggedPendingCandidates = await ctx.db
      .query("fileRecords")
      .withIndex("by_status", (q) => q.eq("status", "pending"))
      .order("desc")
      .take(SCAN_LIMIT);
    const filesCountsCapped =
      taggedFiles.length >= SCAN_LIMIT ||
      untaggedFlaggedCandidates.length >= SCAN_LIMIT ||
      untaggedPendingCandidates.length >= SCAN_LIMIT;

    const platformAdmin = hasPlatformPrivilege(
      ctx.actor.profile.privileges,
      "platform.admin",
    );
    const untaggedVisibilityCache = new Map<Id<"userProfile">, boolean>();
    const canStaffSeeUntaggedUpload = async (
      uploaderId: Id<"userProfile">,
    ): Promise<boolean> => {
      const cached = untaggedVisibilityCache.get(uploaderId);
      if (cached !== undefined) return cached;
      const uploader = await ctx.db.get("userProfile", uploaderId);
      let visible = false;
      if (uploader && !isSuspendedProfile(uploader)) {
        if (platformAdmin) {
          visible = true;
        } else {
          const defaultOrg = await resolveDefaultOrganizationMembership(
            ctx,
            uploaderId,
          );
          visible = defaultOrg?.organization._id === org._id;
        }
      }
      untaggedVisibilityCache.set(uploaderId, visible);
      return visible;
    };

    const flaggedById = new Map<string, Doc<"fileRecords">>();
    for (const file of taggedFiles) {
      if (file.moderationStatus === "flagged") {
        flaggedById.set(file._id, file);
      }
    }
    for (const file of untaggedFlaggedCandidates) {
      if (file.organizationId !== undefined) continue;
      if (file.moderationStatus !== "flagged") continue;
      if (!(await canStaffSeeUntaggedUpload(file.uploadedBy))) continue;
      flaggedById.set(file._id, file);
    }
    const flaggedCombined = [...flaggedById.values()].sort(
      (a, b) =>
        b._creationTime - a._creationTime ||
        (a._id < b._id ? 1 : a._id > b._id ? -1 : 0),
    );
    const flagged: Array<{
      fileId: Id<"fileRecords">;
      originalName: string;
      mimeType: string;
      uploadedByName: string;
      createdAt: number;
    }> = [];
    for (const file of flaggedCombined.slice(0, 10)) {
      flagged.push({
        fileId: file._id,
        originalName: file.originalName,
        mimeType: file.mimeType,
        uploadedByName: await profileName(file.uploadedBy),
        createdAt: file._creationTime,
      });
    }

    let pendingFileCount = taggedFiles.filter(
      (file) => file.moderationStatus === "pending",
    ).length;
    for (const file of untaggedPendingCandidates) {
      if (file.organizationId !== undefined) continue;
      if (file.moderationStatus !== "pending") continue;
      if (!(await canStaffSeeUntaggedUpload(file.uploadedBy))) continue;
      pendingFileCount++;
    }

    return {
      decisions,
      moneyToVerify,
      pendingApprovals,
      expiringIntents,
      deliveryFailures: {
        countsCapped: deliveryCountsCapped,
        domainEvents: {
          count: deadDomainEvents.length,
          recent: deadDomainEvents
            .slice(0, 10)
            .map((event: Doc<"domainEvents">) => ({
              eventId: event._id,
              eventType: event.eventType,
              attempts: event.attempts,
              lastError: event.lastError ?? null,
              createdAt: event._creationTime,
            })),
        },
        webhooks: {
          count: failedWebhookDeliveries.length,
          recent: failedWebhookDeliveries
            .slice(0, 10)
            .map((delivery: Doc<"webhookDeliveries">) => ({
              deliveryId: delivery._id,
              eventId: delivery.eventId,
              eventType: delivery.eventType,
              status: delivery.status,
              attempts: delivery.attempts,
              lastError: delivery.lastError ?? null,
              createdAt: delivery._creationTime,
            })),
        },
        notifications: {
          count: deadNotifications.length,
          recent: deadNotifications
            .slice(0, 5)
            .map((notification: Doc<"notifications">) => ({
              notificationId: notification._id,
              templateKey: notification.templateKey,
              channel: notification.channel,
              attempts: notification.attempts,
              lastError: notification.lastError ?? null,
              createdAt: notification._creationTime,
            })),
        },
      },
      filesAttention: {
        flagged,
        flaggedCount: flaggedCombined.length,
        pendingCount: pendingFileCount,
        countsCapped: filesCountsCapped,
      },
      todaySchedule: {
        timeZone: org.timeZone,
        dayStart: todayBounds.startMs,
        dayEnd: todayBounds.endMs,
        items: todayScheduleItems,
      },
      generatedAt: now,
    };
  },
});
