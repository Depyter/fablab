// Phase 6 provider payments: payment intents reserve remaining booking
// balance until settled/cancelled/failed. Settlement reuses the shared
// recordPaymentRecord transaction path so ledger/caps/outbox/audit stay
// identical to manual payment recording.
import { ConvexError, v } from "convex/values";
import { assertCents } from "../../shared/money";
import {
  assertPaymentAmountWithinRemaining,
  canTransitionPaymentIntent,
  paymentModeForProvider,
  providerExternalRef,
} from "../../shared/paymentProvider";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { writeAudit } from "../lib/audit";
import {
  authzMutation,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import { loadBooking } from "./bookings";
import { recordPaymentRecord } from "./payments";

const PAYMENT_INTENT_TTL_MS = 15 * 60_000;

async function committedPaymentCents(
  ctx: { db: MutationCtx["db"] },
  bookingId: Id<"bookings">,
): Promise<number> {
  const payments = await ctx.db
    .query("payments")
    .withIndex("by_booking", (q) => q.eq("bookingId", bookingId))
    .collect();
  return payments.reduce((sum, payment) => {
    if (payment.status === "void") return sum;
    return (
      sum +
      (payment.kind === "payment" ? payment.amountCents : -payment.amountCents)
    );
  }, 0);
}

async function reservedIntentCents(
  ctx: { db: MutationCtx["db"] },
  organizationId: Id<"organizations">,
  bookingId: Id<"bookings">,
): Promise<number> {
  const now = Date.now();
  const intents = await ctx.db
    .query("paymentIntents")
    .withIndex("by_booking", (q) => q.eq("bookingId", bookingId))
    .collect();
  return intents
    .filter(
      (intent) =>
        intent.organizationId === organizationId &&
        intent.status === "requiresAction" &&
        intent.expiresAt > now,
    )
    .reduce((sum, intent) => sum + intent.amountCents, 0);
}

export const createPaymentIntent = authzMutation({
  rateLimit: "createPaymentIntent",
  args: {
    bookingId: v.id("bookings"),
    amountCents: v.number(),
    provider: v.union(v.literal("manual"), v.literal("stub")),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const booking = await loadBooking(ctx, args.bookingId, org._id);
    const isSelf = booking.participantProfileId === ctx.actor.profile._id;
    if (!isSelf) {
      requirePolicy(ctx.actor, "payment.record");
    }
    assertCents(args.amountCents, "amountCents");
    if (args.amountCents <= 0) {
      throw new ConvexError("amountCents must be positive");
    }
    if (!["pending", "approved", "completed"].includes(booking.status)) {
      throw new ConvexError(
        `Booking in status ${booking.status} cannot receive payments`,
      );
    }
    if (booking.occurrenceId) {
      const occurrence = await ctx.db.get("occurrences", booking.occurrenceId);
      if (
        occurrence &&
        occurrence.organizationId === org._id &&
        occurrence.status === "cancelled"
      ) {
        throw new ConvexError(
          "Cannot create a payment intent for a booking whose occurrence is cancelled",
        );
      }
    }
    const committedCents = await committedPaymentCents(ctx, booking._id);
    const reservedCents = await reservedIntentCents(ctx, org._id, booking._id);
    try {
      assertPaymentAmountWithinRemaining({
        amountCents: args.amountCents,
        totalCents: booking.totalCents,
        committedCents,
        reservedCents,
      });
    } catch (e) {
      throw new ConvexError(
        e instanceof Error
          ? e.message
          : "Payment exceeds the remaining booking balance",
      );
    }

    const intentId = await ctx.db.insert("paymentIntents", {
      organizationId: org._id,
      bookingId: booking._id,
      provider: args.provider,
      amountCents: args.amountCents,
      status: "requiresAction",
      createdBy: ctx.actor.profile._id,
      expiresAt: Date.now() + PAYMENT_INTENT_TTL_MS,
    });
    const externalRef = providerExternalRef(args.provider, intentId);
    await ctx.db.patch("paymentIntents", intentId, { externalRef });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "paymentIntent.created",
      targetType: "paymentIntent",
      targetId: intentId,
      details: `booking=${booking._id} amount=${args.amountCents} provider=${args.provider} ref=${externalRef}`,
    });
    return { intentId, status: "requiresAction" as const, externalRef };
  },
});

export const cancelPaymentIntent = authzMutation({
  args: { intentId: v.id("paymentIntents") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const intent = await ctx.db.get("paymentIntents", args.intentId);
    if (!intent || intent.organizationId !== org._id) {
      throw new ConvexError("Payment intent not found in this organization");
    }
    const booking = await loadBooking(ctx, intent.bookingId, org._id);
    const isOwner =
      booking.participantProfileId === ctx.actor.profile._id ||
      intent.createdBy === ctx.actor.profile._id;
    if (!isOwner) {
      requirePolicy(ctx.actor, "payment.record");
    }
    if (!canTransitionPaymentIntent(intent.status, "cancelled")) {
      throw new ConvexError(
        `Cannot cancel payment intent in status ${intent.status}`,
      );
    }
    await ctx.db.patch("paymentIntents", intent._id, { status: "cancelled" });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "paymentIntent.cancelled",
      targetType: "paymentIntent",
      targetId: intent._id,
      details: `booking=${intent.bookingId} amount=${intent.amountCents}`,
    });
    return { intentId: intent._id, status: "cancelled" as const };
  },
});

export const settlePaymentIntent = internalMutation({
  args: {
    intentId: v.id("paymentIntents"),
    actorProfileId: v.optional(v.id("userProfile")),
  },
  handler: async (ctx, args) => {
    const intent = await ctx.db.get("paymentIntents", args.intentId);
    if (!intent) throw new ConvexError("Payment intent not found");
    if (intent.status === "succeeded") {
      // Idempotent replay: return the already-settled recorded payment row.
      if (!intent.settledPaymentId) {
        throw new ConvexError(
          "Settled payment intent is missing its payment row",
        );
      }
      const settledPayment = await ctx.db.get(
        "payments",
        intent.settledPaymentId,
      );
      if (
        settledPayment?.kind !== "payment" ||
        settledPayment.status !== "recorded" ||
        settledPayment.organizationId !== intent.organizationId ||
        settledPayment.bookingId !== intent.bookingId ||
        settledPayment.amountCents !== intent.amountCents
      ) {
        throw new ConvexError(
          "Settled payment intent is not backed by a matching recorded payment",
        );
      }
      const booking = await ctx.db.get("bookings", intent.bookingId);
      return {
        intentId: intent._id,
        status: "succeeded" as const,
        paymentId: intent.settledPaymentId,
        totalPaidCents: booking?.totalPaidCents ?? 0,
        bookingStatus: booking?.status ?? "unknown",
        deduplicated: true,
      };
    }
    if (!canTransitionPaymentIntent(intent.status, "succeeded")) {
      throw new ConvexError(
        `Cannot settle payment intent in status ${intent.status}`,
      );
    }
    if (intent.status === "requiresAction" && intent.expiresAt <= Date.now()) {
      throw new ConvexError("Payment intent has expired");
    }
    const booking = await ctx.db.get("bookings", intent.bookingId);
    if (!booking || booking.organizationId !== intent.organizationId) {
      throw new ConvexError("Booking not found in this organization");
    }
    const mode = paymentModeForProvider(intent.provider);
    const reference =
      intent.externalRef ?? providerExternalRef(intent.provider, intent._id);
    const intentPayments = await ctx.db
      .query("payments")
      .withIndex("by_payment_intent", (q) =>
        q.eq("paymentIntentId", intent._id),
      )
      .take(2);
    let existingPayment: Doc<"payments"> | null = null;
    if (intentPayments.length > 0) {
      const recorded = intentPayments.filter(
        (payment) =>
          payment.kind === "payment" &&
          payment.status === "recorded" &&
          payment.organizationId === intent.organizationId &&
          payment.bookingId === booking._id &&
          payment.amountCents === intent.amountCents,
      );
      if (intentPayments.length !== 1 || recorded.length !== 1) {
        throw new ConvexError(
          "Payment intent is associated with conflicting payment rows",
        );
      }
      existingPayment = recorded[0] as Doc<"payments">;
    }
    const result = await recordPaymentRecord(ctx, {
      organizationId: intent.organizationId,
      booking,
      amountCents: intent.amountCents,
      mode: existingPayment?.mode ?? mode,
      reference: existingPayment?.reference ?? reference,
      status: "recorded",
      recordedBy: intent.createdBy,
      transitionActorProfileId: intent.createdBy,
      excludePaymentIntentId: intent._id,
      paymentIntentId: intent._id,
    });
    if (
      result.paymentStatus !== "recorded" ||
      (result.paymentIntentId !== intent._id &&
        result.paymentId !== intent.settledPaymentId)
    ) {
      throw new ConvexError(
        "Payment intent cannot settle against a payment that is not recorded for this intent",
      );
    }
    if (existingPayment !== null && result.paymentId !== existingPayment._id) {
      throw new ConvexError(
        "Payment intent settlement conflicted with its existing payment row",
      );
    }
    await ctx.db.patch("paymentIntents", intent._id, {
      status: "succeeded",
      settledPaymentId: result.paymentId,
      lastError: undefined,
    });
    await writeAudit(ctx, {
      organizationId: intent.organizationId,
      ...(args.actorProfileId !== undefined
        ? { actorProfileId: args.actorProfileId }
        : {}),
      action: "paymentIntent.settled",
      targetType: "paymentIntent",
      targetId: intent._id,
      details: `booking=${intent.bookingId} payment=${result.paymentId} amount=${intent.amountCents} provider=${intent.provider}`,
    });
    return {
      intentId: intent._id,
      status: "succeeded" as const,
      paymentId: result.paymentId,
      totalPaidCents: result.totalPaidCents,
      bookingStatus: result.bookingStatus,
      deduplicated: result.deduplicated,
    };
  },
});

export const failPaymentIntent = internalMutation({
  args: {
    intentId: v.id("paymentIntents"),
    reason: v.optional(v.string()),
    actorProfileId: v.optional(v.id("userProfile")),
  },
  handler: async (ctx, args) => {
    const intent = await ctx.db.get("paymentIntents", args.intentId);
    if (!intent) throw new ConvexError("Payment intent not found");
    if (!canTransitionPaymentIntent(intent.status, "failed")) {
      throw new ConvexError(
        `Cannot fail payment intent in status ${intent.status}`,
      );
    }
    const reason =
      args.reason?.trim().slice(0, 500) || "Provider reported failure";
    await ctx.db.patch("paymentIntents", intent._id, {
      status: "failed",
      lastError: reason,
    });
    await writeAudit(ctx, {
      organizationId: intent.organizationId,
      ...(args.actorProfileId !== undefined
        ? { actorProfileId: args.actorProfileId }
        : {}),
      action: "paymentIntent.failed",
      targetType: "paymentIntent",
      targetId: intent._id,
      details: `booking=${intent.bookingId} reason=${reason} provider=${intent.provider}`,
    });
    return { intentId: intent._id, status: "failed" as const };
  },
});
