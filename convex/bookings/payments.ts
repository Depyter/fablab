// Phase 3 payments: recorded payments/refunds against bookings.
// Recording a payment that covers the booking total transitions it to
// paid through the lifecycle engine (actor "system").
import { ConvexError, v } from "convex/values";
import { assertCents } from "../../shared/money";
import { hasPlatformPrivilege } from "../../shared/policy";
import { evaluateTransition } from "../../shared/workflowEngine";
import type { Doc, Id } from "../_generated/dataModel";
import { claimGatewayFiles } from "../filesGateway/files";
import { writeAudit } from "../lib/audit";
import {
  authzMutation,
  authzQuery,
  requireOrganization,
  requirePolicy,
} from "../lib/authz";
import { loadBooking } from "./bookings";
import { BOOKING_WORKFLOWS, transitionBooking } from "./lifecycle";
import { emitDomainEvent } from "./outbox";

async function recomputeTotalPaid(
  ctx: { db: import("../_generated/server").MutationCtx["db"] },
  booking: Doc<"bookings">,
): Promise<number> {
  const payments = await ctx.db
    .query("payments")
    .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
    .collect();
  const total = payments.reduce(
    (sum, p) =>
      p.status === "recorded"
        ? sum + (p.kind === "payment" ? p.amountCents : -p.amountCents)
        : sum,
    0,
  );
  await ctx.db.patch("bookings", booking._id, { totalPaidCents: total });
  return total;
}

const modeArg = v.union(
  v.literal("cash"),
  v.literal("gcash"),
  v.literal("card"),
  v.literal("bank"),
  v.literal("other"),
);

async function maybeTransitionPaid(
  ctx: { db: import("../_generated/server").MutationCtx["db"] },
  booking: Doc<"bookings">,
  totalPaidCents: number,
  actorProfileId: Id<"userProfile">,
): Promise<string> {
  if (
    booking.totalCents > 0 &&
    totalPaidCents >= booking.totalCents &&
    booking.status !== "paid"
  ) {
    const fresh = await ctx.db.get("bookings", booking._id);
    if (fresh) {
      const evaluation = evaluateTransition(BOOKING_WORKFLOWS[fresh.kind], {
        from: fresh.status,
        to: "paid",
        actor: "system",
      });
      if (!evaluation.allowed) return fresh.status;
      const transitioned = await transitionBooking(ctx, {
        booking: fresh,
        to: "paid",
        actorKind: "system",
        actorProfileId,
      });
      return transitioned.to;
    }
  }
  return booking.status;
}

export const recordPayment = authzMutation({
  args: {
    bookingId: v.id("bookings"),
    amountCents: v.number(),
    mode: modeArg,
    reference: v.string(),
    proofFileIds: v.optional(v.array(v.id("_storage"))),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const booking = await loadBooking(ctx, args.bookingId, org._id);
    const isSelf = booking.participantProfileId === ctx.actor.profile._id;
    const isStaffTier =
      ctx.actor.orgRole === "owner" ||
      ctx.actor.orgRole === "admin" ||
      ctx.actor.orgRole === "staff";
    if (!isSelf) {
      requirePolicy(ctx.actor, "payment.record");
    }
    assertCents(args.amountCents, "amountCents");
    if (args.amountCents <= 0) {
      throw new ConvexError("amountCents must be positive");
    }
    const reference = args.reference.trim();
    if (!reference) throw new ConvexError("reference must not be empty");
    // Deposits may be recorded while pending/approved; the transition to
    // paid (when fully covered) still follows the kind's workflow graph.
    if (!["pending", "approved", "completed"].includes(booking.status)) {
      throw new ConvexError(
        `Booking in status ${booking.status} cannot receive payments`,
      );
    }

    // Replay + remaining-balance caps (recorded + pending-unverified count
    // toward the cap so a payment cannot be double-submitted past the total).
    const siblings = await ctx.db
      .query("payments")
      .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
      .collect();
    const orgPayments = await ctx.db
      .query("payments")
      .withIndex("by_org", (q) => q.eq("organizationId", org._id))
      .collect();
    const duplicate = orgPayments.find(
      (p) =>
        p.mode === args.mode &&
        p.reference === reference &&
        p.status !== "void",
    );
    if (duplicate) {
      // Idempotent retry: same booking + amount + reference returns the
      // original payment instead of double-counting.
      if (
        duplicate.bookingId === booking._id &&
        duplicate.amountCents === args.amountCents &&
        duplicate.kind === "payment"
      ) {
        return {
          paymentId: duplicate._id,
          totalPaidCents: await recomputeTotalPaid(ctx, booking),
          bookingStatus: booking.status,
          paymentStatus: duplicate.status,
          deduplicated: true,
        };
      }
      throw new ConvexError(`Duplicate payment reference: ${reference}`);
    }
    const committedCents = siblings.reduce((sum, p) => {
      if (p.status === "void") return sum;
      return sum + (p.kind === "payment" ? p.amountCents : -p.amountCents);
    }, 0);
    if (args.amountCents > booking.totalCents - committedCents) {
      throw new ConvexError("Payment exceeds the remaining booking balance");
    }

    // Self-recorded participant payments are UNVERIFIED and do not count
    // toward paid until staff confirms (see confirmPayment).
    const trustedRecorder =
      isStaffTier ||
      hasPlatformPrivilege(ctx.actor.profile.privileges, "platform.admin");
    const status = trustedRecorder ? "recorded" : "unverified";

    const paymentId = await ctx.db.insert("payments", {
      organizationId: org._id,
      bookingId: booking._id,
      kind: "payment",
      amountCents: args.amountCents,
      mode: args.mode,
      reference,
      status: status as "recorded" | "unverified",
      proofFileIds: args.proofFileIds ?? [],
      recordedBy: ctx.actor.profile._id,
    });

    if (args.proofFileIds && args.proofFileIds.length > 0) {
      await claimGatewayFiles(ctx, {
        storageIds: args.proofFileIds,
        claimedByType: "payment",
        claimedById: paymentId,
        // Proof is uploaded by the participant; staff recording on their
        // behalf claims with the participant as uploader identity.
        actorProfileId: booking.participantProfileId,
        actorIsPlatformAdmin: hasPlatformPrivilege(
          ctx.actor.profile.privileges,
          "platform.admin",
        ),
        organizationId: org._id,
      });
    }

    const totalPaidCents = await recomputeTotalPaid(ctx, booking);
    await emitDomainEvent(ctx, {
      organizationId: org._id,
      aggregateType: "booking",
      aggregateId: booking._id,
      eventType: "payment.recorded",
      payload: {
        bookingId: booking._id,
        paymentId,
        amountCents: args.amountCents,
        reference,
        verified: status === "recorded",
      },
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "payment.recorded",
      targetType: "payment",
      targetId: paymentId,
      details: `${args.amountCents} ${args.mode} ref=${reference} status=${status}`,
    });

    const bookingStatus =
      status === "recorded"
        ? await maybeTransitionPaid(
            ctx,
            booking,
            totalPaidCents,
            ctx.actor.profile._id,
          )
        : booking.status;
    return { paymentId, totalPaidCents, bookingStatus, paymentStatus: status };
  },
});

/** Staff confirmation of a participant-submitted (unverified) payment. */
export const confirmPayment = authzMutation({
  args: { paymentId: v.id("payments") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "payment.record");
    const payment = await ctx.db.get("payments", args.paymentId);
    if (!payment || payment.organizationId !== org._id) {
      throw new ConvexError("Payment not found in this organization");
    }
    if (payment.status !== "unverified") {
      throw new ConvexError(`Payment is ${payment.status}, not unverified`);
    }
    const booking = await loadBooking(ctx, payment.bookingId, org._id);
    if (booking.status === "claimed") {
      throw new ConvexError(
        "Cannot refund a claimed booking; revert the claim first",
      );
    }
    await ctx.db.patch("payments", payment._id, { status: "recorded" });
    const totalPaidCents = await recomputeTotalPaid(ctx, booking);
    await emitDomainEvent(ctx, {
      organizationId: org._id,
      aggregateType: "booking",
      aggregateId: booking._id,
      eventType: "payment.recorded",
      payload: {
        bookingId: booking._id,
        paymentId: payment._id,
        amountCents: payment.amountCents,
        reference: payment.reference,
        verified: true,
      },
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "payment.confirmed",
      targetType: "payment",
      targetId: payment._id,
      details: `ref=${payment.reference} booking=${booking._id}`,
    });
    const bookingStatus = await maybeTransitionPaid(
      ctx,
      booking,
      totalPaidCents,
      ctx.actor.profile._id,
    );
    return { paymentId: payment._id, totalPaidCents, bookingStatus };
  },
});

export const refundPayment = authzMutation({
  args: {
    paymentId: v.id("payments"),
    amountCents: v.optional(v.number()),
    reference: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "payment.record");
    const payment = await ctx.db.get("payments", args.paymentId);
    if (!payment || payment.organizationId !== org._id) {
      throw new ConvexError("Payment not found in this organization");
    }
    if (payment.kind !== "payment" || payment.status !== "recorded") {
      throw new ConvexError("Only a recorded payment can be refunded");
    }
    const booking = await loadBooking(ctx, payment.bookingId, org._id);
    if (booking.status === "claimed") {
      throw new ConvexError(
        "Cannot refund a claimed booking; revert the claim first",
      );
    }
    const siblings = await ctx.db
      .query("payments")
      .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
      .collect();
    const alreadyRefunded = siblings
      .filter(
        (p) =>
          p.kind === "refund" &&
          p.relatedPaymentId === payment._id &&
          p.status === "recorded",
      )
      .reduce((s, p) => s + p.amountCents, 0);
    const refundable = payment.amountCents - alreadyRefunded;
    const amountCents = args.amountCents ?? refundable;
    assertCents(amountCents, "amountCents");
    if (amountCents <= 0 || amountCents > refundable) {
      throw new ConvexError(`Refund amount must be in (0, ${refundable}]`);
    }

    const refundId = await ctx.db.insert("payments", {
      organizationId: org._id,
      bookingId: booking._id,
      kind: "refund",
      relatedPaymentId: payment._id,
      amountCents,
      mode: payment.mode,
      reference: args.reference ?? `refund:${payment.reference}`,
      status: "recorded",
      proofFileIds: [],
      recordedBy: ctx.actor.profile._id,
    });
    const totalPaidCents = await recomputeTotalPaid(ctx, booking);
    if (booking.status === "paid" && totalPaidCents < booking.totalCents) {
      const fresh = await ctx.db.get("bookings", booking._id);
      if (fresh) {
        await transitionBooking(ctx, {
          booking: fresh,
          to: "completed",
          actorKind: "staff",
          actorProfileId: ctx.actor.profile._id,
        });
      }
    }
    await emitDomainEvent(ctx, {
      organizationId: org._id,
      aggregateType: "booking",
      aggregateId: booking._id,
      eventType: "payment.refunded",
      payload: { bookingId: booking._id, refundId, amountCents },
    });
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "payment.refunded",
      targetType: "payment",
      targetId: refundId,
      details: `${amountCents} of ${payment._id} booking=${booking._id} ref=${payment.reference}`,
    });
    return { refundId, totalPaidCents };
  },
});

export const listPayments = authzQuery({
  args: { bookingId: v.id("bookings") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    const booking = await loadBooking(ctx, args.bookingId, org._id);
    const relationship =
      booking.participantProfileId === ctx.actor.profile._id ? "owner" : "none";
    requirePolicy(ctx.actor, "booking.read", relationship);
    return ctx.db
      .query("payments")
      .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
      .order("asc")
      .collect();
  },
});
