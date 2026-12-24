// Phase 3 payments: recorded payments/refunds against bookings.
// Recording a payment that covers the booking total transitions it to
// paid through the lifecycle engine (actor "system").
import { ConvexError, v } from "convex/values";
import { assertCents } from "../../shared/money";
import {
  assertPaymentAmountWithinRemaining,
  providerExternalRef,
} from "../../shared/paymentProvider";
import { hasPlatformPrivilege } from "../../shared/policy";
import { evaluateTransition } from "../../shared/workflowEngine";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import {
  claimGatewayFileIds,
  releaseGatewayFileClaimsByStorageIds,
} from "../filesGateway/claims";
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
import { buildPaymentDto } from "./paymentDto";

async function assertOccurrenceNotCancelled(
  ctx: Pick<MutationCtx, "db">,
  booking: Doc<"bookings">,
): Promise<void> {
  if (!booking.occurrenceId) return;
  const occurrence = await ctx.db.get("occurrences", booking.occurrenceId);
  if (
    occurrence &&
    occurrence.organizationId === booking.organizationId &&
    occurrence.status === "cancelled"
  ) {
    throw new ConvexError(
      "Cannot process payments for a booking whose occurrence is cancelled",
    );
  }
}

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

export interface RecordPaymentRecordInput {
  organizationId: Id<"organizations">;
  booking: Doc<"bookings">;
  amountCents: number;
  mode: Doc<"payments">["mode"];
  reference: string;
  status: "recorded" | "unverified";
  recordedBy: Id<"userProfile">;
  proofFileIds?: Array<Id<"fileRecords">>;
  proofNote?: string;
  proofClaim?: {
    actorProfileId: Id<"userProfile">;
    allowedUploaderProfileIds?: Array<Id<"userProfile">>;
    actorIsPlatformAdmin: boolean;
  };
  auditActorProfileId?: Id<"userProfile">;
  transitionActorProfileId: Id<"userProfile">;
  /** Exclude this open payment intent from reservations (its own settlement). */
  excludePaymentIntentId?: Id<"paymentIntents">;
  /** Provenance for provider-settlement-created payments. */
  paymentIntentId?: Id<"paymentIntents">;
}

async function claimProofFileStorageIds(
  ctx: MutationCtx,
  args: {
    fileIds: Array<Id<"fileRecords">>;
    claimedById: string;
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    allowedUploaderProfileIds?: Array<Id<"userProfile">>;
    actorIsPlatformAdmin: boolean;
  },
): Promise<Array<Id<"_storage">>> {
  const uniqueFileIds = [...new Set(args.fileIds)];
  if (uniqueFileIds.length === 0) return [];
  const allowed = args.allowedUploaderProfileIds
    ? [...new Set(args.allowedUploaderProfileIds)]
    : undefined;
  const claimed = await claimGatewayFileIds(ctx, {
    fileIds: uniqueFileIds,
    claimedByType: "payment",
    claimedById: args.claimedById,
    actorProfileId: args.actorProfileId,
    ...(allowed ? { allowedUploaderProfileIds: allowed } : {}),
    actorIsPlatformAdmin: args.actorIsPlatformAdmin,
    organizationId: args.organizationId,
  });
  const storageByFileId = new Map(
    claimed.map((entry) => [entry.fileId, entry.storageId]),
  );
  const storageIds: Array<Id<"_storage">> = [];
  for (const fileId of uniqueFileIds) {
    const storageId = storageByFileId.get(fileId);
    if (!storageId) {
      throw new ConvexError("Failed to claim proof file");
    }
    storageIds.push(storageId);
  }
  return storageIds;
}

const INTENT_PROVIDER_PREFIXES = ["manual", "stub"] as const;

/**
 * Direct payment recording must not consume a provider intent's reserved
 * external reference. Prevents a participant (or any caller) from squatting
 * `provider:intentId` before settlement tries to record it; settlement itself
 * passes the matching paymentIntentId and is allowed through.
 */
async function assertReferenceNotReservedByIntent(
  ctx: MutationCtx,
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
    reference: string;
    allowedIntentId?: Id<"paymentIntents">;
  },
): Promise<void> {
  const bookingIntents = await ctx.db
    .query("paymentIntents")
    .withIndex("by_booking", (q) => q.eq("bookingId", args.bookingId))
    .take(201);
  if (bookingIntents.length > 200) {
    throw new ConvexError("Too many payment intents to validate reference");
  }
  for (const intent of bookingIntents) {
    if (intent.organizationId !== args.organizationId) continue;
    if (intent._id === args.allowedIntentId) continue;
    if (
      intent.externalRef === args.reference ||
      providerExternalRef(intent.provider, intent._id) === args.reference
    ) {
      throw new ConvexError(
        "Payment reference matches a reserved payment intent reference",
      );
    }
  }
  for (const prefix of INTENT_PROVIDER_PREFIXES) {
    const head = `${prefix}:`;
    if (!args.reference.startsWith(head)) continue;
    const rawId = args.reference.slice(head.length);
    const intentId = ctx.db.normalizeId("paymentIntents", rawId);
    if (!intentId || intentId === args.allowedIntentId) continue;
    const intent = await ctx.db.get("paymentIntents", intentId);
    if (!intent || intent.organizationId !== args.organizationId) continue;
    if (
      intent.externalRef === args.reference ||
      providerExternalRef(intent.provider, intent._id) === args.reference
    ) {
      throw new ConvexError(
        "Payment reference matches a reserved payment intent reference",
      );
    }
  }
}

async function updatePaymentMetadataRecord(
  ctx: MutationCtx,
  args: {
    organizationId: Id<"organizations">;
    payment: Doc<"payments">;
    booking: Doc<"bookings">;
    actorProfileId: Id<"userProfile">;
    actorIsPlatformAdmin: boolean;
    reference?: string;
    mode?: Doc<"payments">["mode"];
    proofNote?: string;
    proofFileIds?: Array<Id<"fileRecords">>;
  },
): Promise<Doc<"payments">> {
  const { payment, booking } = args;
  if (
    booking.status === "claimed" ||
    booking.status === "cancelled" ||
    booking.status === "rejected"
  ) {
    throw new ConvexError(
      `Cannot amend payment metadata for a ${booking.status} booking`,
    );
  }
  const patch: Partial<Doc<"payments">> = {};
  const nextReference =
    args.reference !== undefined ? args.reference.trim() : payment.reference;
  if (args.reference !== undefined) {
    if (!nextReference) {
      throw new ConvexError("reference must not be empty");
    }
    patch.reference = nextReference;
  }
  const nextMode = args.mode ?? payment.mode;
  if (args.mode !== undefined) {
    patch.mode = args.mode;
  }
  if (args.reference !== undefined || args.mode !== undefined) {
    const duplicates = await ctx.db
      .query("payments")
      .withIndex("by_org_mode_reference", (q) =>
        q
          .eq("organizationId", args.organizationId)
          .eq("mode", nextMode)
          .eq("reference", nextReference),
      )
      .collect();
    if (
      duplicates.some(
        (p) =>
          p._id !== payment._id && p.kind === "payment" && p.status !== "void",
      )
    ) {
      throw new ConvexError(`Duplicate payment reference: ${nextReference}`);
    }
  }
  if (args.proofNote !== undefined) {
    patch.proofNote = args.proofNote;
  }
  if (args.proofFileIds !== undefined) {
    const nextStorageIds = await claimProofFileStorageIds(ctx, {
      fileIds: args.proofFileIds,
      claimedById: String(payment._id),
      organizationId: args.organizationId,
      actorProfileId: args.actorProfileId,
      allowedUploaderProfileIds: [
        args.actorProfileId,
        args.booking.participantProfileId,
      ],
      actorIsPlatformAdmin: args.actorIsPlatformAdmin,
    });
    patch.proofFileIds = nextStorageIds;
    const removedStorageIds = payment.proofFileIds.filter(
      (storageId) => !nextStorageIds.includes(storageId),
    );
    if (removedStorageIds.length > 0) {
      await releaseGatewayFileClaimsByStorageIds(ctx, {
        storageIds: removedStorageIds,
        claimedByType: "payment",
        claimedById: String(payment._id),
      });
    }
  }
  if (Object.keys(patch).length > 0) {
    await ctx.db.patch("payments", payment._id, patch);
  }
  const fresh = await ctx.db.get("payments", payment._id);
  if (!fresh) throw new ConvexError("Payment not found");
  return fresh;
}

/**
 * Core payment creation shared by direct `recordPayment` and provider
 * settlement. Enforces replay/remaining-balance caps (including open
 * payment-intent reservations), claims proof files, emits the outbox event,
 * audits, and drives the system "paid" transition.
 */
export async function recordPaymentRecord(
  ctx: MutationCtx,
  input: RecordPaymentRecordInput,
): Promise<{
  paymentId: Id<"payments">;
  totalPaidCents: number;
  bookingStatus: string;
  paymentStatus: Doc<"payments">["status"];
  deduplicated: boolean;
  paymentIntentId?: Id<"paymentIntents">;
}> {
  const { booking } = input;
  assertCents(input.amountCents, "amountCents");
  if (input.amountCents <= 0) {
    throw new ConvexError("amountCents must be positive");
  }
  const reference = input.reference.trim();
  if (!reference) throw new ConvexError("reference must not be empty");

  // Replay lookup happens BEFORE booking-status and remaining-balance checks
  // so retrying the same request is idempotent even after staff confirmation
  // (unverified -> recorded) or after the booking auto-transitions to paid.
  const duplicates = await ctx.db
    .query("payments")
    .withIndex("by_org_mode_reference", (q) =>
      q
        .eq("organizationId", input.organizationId)
        .eq("mode", input.mode)
        .eq("reference", reference),
    )
    .collect();
  const duplicate = duplicates.find(
    (p) => p.kind === "payment" && p.status !== "void",
  );
  if (duplicate) {
    if (
      duplicate.bookingId !== booking._id ||
      duplicate.amountCents !== input.amountCents
    ) {
      throw new ConvexError(`Duplicate payment reference: ${reference}`);
    }
    if (duplicate.status !== input.status) {
      throw new ConvexError(
        `Duplicate payment reference: ${reference} (existing payment is ${duplicate.status})`,
      );
    }
    if (
      input.paymentIntentId !== undefined &&
      duplicate.paymentIntentId !== input.paymentIntentId
    ) {
      throw new ConvexError(
        `Payment reference ${reference} is already used by another payment`,
      );
    }
    const totalPaidCents = await recomputeTotalPaid(ctx, booking);
    const currentBooking = await ctx.db.get("bookings", booking._id);
    return {
      paymentId: duplicate._id,
      totalPaidCents,
      bookingStatus: currentBooking?.status ?? booking.status,
      paymentStatus: duplicate.status,
      deduplicated: true,
      ...(duplicate.paymentIntentId !== undefined
        ? { paymentIntentId: duplicate.paymentIntentId }
        : {}),
    };
  }

  await assertOccurrenceNotCancelled(ctx, booking);

  // Deposits may be recorded while pending/approved; the transition to
  // paid (when fully covered) still follows the kind's workflow graph.
  if (!["pending", "approved", "completed"].includes(booking.status)) {
    throw new ConvexError(
      `Booking in status ${booking.status} cannot receive payments`,
    );
  }

  // Untrusted participant submissions must not squat a reserved provider
  // external reference (settlement passes its own paymentIntentId).
  if (input.status === "unverified" && input.paymentIntentId === undefined) {
    await assertReferenceNotReservedByIntent(ctx, {
      organizationId: input.organizationId,
      bookingId: booking._id,
      reference,
    });
  }

  // Remaining-balance caps (recorded + pending-unverified count toward the
  // cap so a payment cannot be double-submitted past the total; unexpired
  // open payment intents also reserve balance).
  const siblings = await ctx.db
    .query("payments")
    .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
    .collect();
  const committedCents = siblings.reduce((sum, p) => {
    if (p.status === "void") return sum;
    return sum + (p.kind === "payment" ? p.amountCents : -p.amountCents);
  }, 0);
  const now = Date.now();
  const intents = await ctx.db
    .query("paymentIntents")
    .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
    .collect();
  let reservedIntentsCents = 0;
  for (const intent of intents) {
    if (intent.organizationId !== input.organizationId) continue;
    if (intent.status !== "requiresAction") continue;
    if (intent.expiresAt <= now) continue;
    if (intent._id === input.excludePaymentIntentId) continue;
    reservedIntentsCents += intent.amountCents;
  }
  try {
    assertPaymentAmountWithinRemaining({
      amountCents: input.amountCents,
      totalCents: booking.totalCents,
      committedCents,
      reservedCents: reservedIntentsCents,
    });
  } catch (e) {
    throw new ConvexError(
      e instanceof Error
        ? e.message
        : "Payment exceeds the remaining booking balance",
    );
  }

  const paymentId = await ctx.db.insert("payments", {
    organizationId: input.organizationId,
    bookingId: booking._id,
    ...(input.paymentIntentId !== undefined
      ? { paymentIntentId: input.paymentIntentId }
      : {}),
    kind: "payment",
    amountCents: input.amountCents,
    mode: input.mode,
    reference,
    status: input.status,
    proofFileIds: [],
    ...(input.proofNote !== undefined ? { proofNote: input.proofNote } : {}),
    recordedBy: input.recordedBy,
  });

  if (input.proofFileIds && input.proofFileIds.length > 0) {
    if (!input.proofClaim) {
      throw new ConvexError("Proof files require a proof uploader identity");
    }
    const storageIds = await claimProofFileStorageIds(ctx, {
      fileIds: input.proofFileIds,
      claimedById: String(paymentId),
      organizationId: input.organizationId,
      actorProfileId: input.proofClaim.actorProfileId,
      allowedUploaderProfileIds: input.proofClaim.allowedUploaderProfileIds,
      actorIsPlatformAdmin: input.proofClaim.actorIsPlatformAdmin,
    });
    await ctx.db.patch("payments", paymentId, {
      proofFileIds: storageIds,
    });
  }

  const totalPaidCents = await recomputeTotalPaid(ctx, booking);
  await emitDomainEvent(ctx, {
    organizationId: input.organizationId,
    aggregateType: "booking",
    aggregateId: booking._id,
    eventType: "payment.recorded",
    payload: {
      bookingId: booking._id,
      paymentId,
      amountCents: input.amountCents,
      reference,
      verified: input.status === "recorded",
    },
    snapshot: JSON.stringify({ verified: input.status === "recorded" }),
  });
  await writeAudit(ctx, {
    organizationId: input.organizationId,
    ...(input.auditActorProfileId !== undefined
      ? { actorProfileId: input.auditActorProfileId }
      : {}),
    action: "payment.recorded",
    targetType: "payment",
    targetId: paymentId,
    details: `${input.amountCents} ${input.mode} ref=${reference} status=${input.status}`,
  });

  const bookingStatus =
    input.status === "recorded"
      ? await maybeTransitionPaid(
          ctx,
          booking,
          totalPaidCents,
          input.transitionActorProfileId,
        )
      : booking.status;
  return {
    paymentId,
    totalPaidCents,
    bookingStatus,
    paymentStatus: input.status,
    deduplicated: false,
    ...(input.paymentIntentId !== undefined
      ? { paymentIntentId: input.paymentIntentId }
      : {}),
  };
}

export const recordPayment = authzMutation({
  rateLimit: "recordPayment",
  args: {
    bookingId: v.id("bookings"),
    amountCents: v.number(),
    mode: modeArg,
    reference: v.string(),
    proofFileIds: v.optional(v.array(v.id("fileRecords"))),
    proofNote: v.optional(v.string()),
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

    // Self-recorded participant payments are UNVERIFIED and do not count
    // toward paid until staff confirms (see confirmPayment).
    const trustedRecorder =
      isStaffTier ||
      hasPlatformPrivilege(ctx.actor.profile.privileges, "platform.admin");
    const status = trustedRecorder ? "recorded" : "unverified";
    const actorIsPlatformAdmin = hasPlatformPrivilege(
      ctx.actor.profile.privileges,
      "platform.admin",
    );

    const result = await recordPaymentRecord(ctx, {
      organizationId: org._id,
      booking,
      amountCents: args.amountCents,
      mode: args.mode,
      reference: args.reference,
      status,
      recordedBy: ctx.actor.profile._id,
      proofFileIds: args.proofFileIds,
      proofNote: args.proofNote,
      proofClaim: {
        actorProfileId: ctx.actor.profile._id,
        allowedUploaderProfileIds: [
          ctx.actor.profile._id,
          booking.participantProfileId,
        ],
        actorIsPlatformAdmin,
      },
      auditActorProfileId: ctx.actor.profile._id,
      transitionActorProfileId: ctx.actor.profile._id,
    });
    if (result.deduplicated) {
      return {
        paymentId: result.paymentId,
        totalPaidCents: result.totalPaidCents,
        bookingStatus: result.bookingStatus,
        paymentStatus: result.paymentStatus,
        deduplicated: true,
      };
    }
    return {
      paymentId: result.paymentId,
      totalPaidCents: result.totalPaidCents,
      bookingStatus: result.bookingStatus,
      paymentStatus: result.paymentStatus,
    };
  },
});

/** Staff confirmation of a participant-submitted (unverified) payment. */
export const confirmPayment = authzMutation({
  rateLimit: "confirmPayment",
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
    if (
      booking.status !== "pending" &&
      booking.status !== "approved" &&
      booking.status !== "completed"
    ) {
      throw new ConvexError(
        `Cannot confirm a payment for a ${booking.status} booking`,
      );
    }
    await assertOccurrenceNotCancelled(ctx, booking);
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
      snapshot: JSON.stringify({ verified: true }),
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

const legacyPaymentModeArg = v.union(
  v.literal("cash"),
  v.literal("gcash"),
  v.literal("bank transfer"),
  v.literal("others"),
);

function mapLegacyPaymentMode(
  mode: "cash" | "gcash" | "bank transfer" | "others",
): Doc<"payments">["mode"] {
  if (mode === "bank transfer") return "bank";
  if (mode === "others") return "other";
  return mode;
}

export const markBookingPaid = authzMutation({
  rateLimit: "markBookingPaid",
  args: {
    bookingId: v.id("bookings"),
    receiptString: v.string(),
    paymentMode: legacyPaymentModeArg,
    proof: v.string(),
    proofFileIds: v.optional(v.array(v.id("fileRecords"))),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "payment.record");
    const booking = await loadBooking(ctx, args.bookingId, org._id);
    const receiptString = args.receiptString.trim();
    if (!receiptString) {
      throw new ConvexError("receiptString must not be empty");
    }
    const proof = args.proof.trim();
    if (!proof) {
      throw new ConvexError("proof must not be empty");
    }
    if (
      booking.status === "claimed" ||
      booking.status === "cancelled" ||
      booking.status === "rejected"
    ) {
      throw new ConvexError(
        `Booking in status ${booking.status} cannot be marked paid`,
      );
    }
    const mode = mapLegacyPaymentMode(args.paymentMode);
    const actorProfileId = ctx.actor.profile._id;
    const actorIsPlatformAdmin = hasPlatformPrivilege(
      ctx.actor.profile.privileges,
      "platform.admin",
    );
    const allowedUploaderProfileIds = [
      ...new Set([actorProfileId, booking.participantProfileId]),
    ];
    const allPayments = await ctx.db
      .query("payments")
      .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
      .collect();
    const payments = allPayments.filter((p) => p.organizationId === org._id);
    const committedCents = payments.reduce((sum, p) => {
      if (p.status === "void") return sum;
      return sum + (p.kind === "payment" ? p.amountCents : -p.amountCents);
    }, 0);
    const recordedPayments = payments.filter(
      (p) => p.kind === "payment" && p.status === "recorded",
    );
    if (booking.totalCents === 0) {
      if (booking.status === "paid") {
        await writeAudit(ctx, {
          organizationId: org._id,
          actorProfileId,
          action: "booking.markedPaid",
          targetType: "booking",
          targetId: booking._id,
          details: `zero-total alreadyPaid ref=${receiptString}`,
        });
        return {
          paymentId: null as Id<"payments"> | null,
          totalPaidCents: booking.totalPaidCents,
          bookingStatus: booking.status,
        };
      }
      const evaluation = evaluateTransition(BOOKING_WORKFLOWS[booking.kind], {
        from: booking.status,
        to: "paid",
        actor: "system",
      });
      if (!evaluation.allowed) {
        throw new ConvexError(
          `Booking in status ${booking.status} cannot be marked paid`,
        );
      }
      const transitioned = await transitionBooking(ctx, {
        booking,
        to: "paid",
        actorKind: "system",
        actorProfileId,
      });
      await writeAudit(ctx, {
        organizationId: org._id,
        actorProfileId,
        action: "booking.markedPaid",
        targetType: "booking",
        targetId: booking._id,
        details: `zero-total ref=${receiptString}`,
      });
      return {
        paymentId: null as Id<"payments"> | null,
        totalPaidCents: booking.totalPaidCents,
        bookingStatus: transitioned.to,
      };
    }
    const remainingCents = booking.totalCents - committedCents;
    if (remainingCents > 0) {
      const result = await recordPaymentRecord(ctx, {
        organizationId: org._id,
        booking,
        amountCents: remainingCents,
        mode,
        reference: receiptString,
        status: "recorded",
        recordedBy: actorProfileId,
        proofFileIds: args.proofFileIds,
        proofNote: proof,
        proofClaim: {
          actorProfileId,
          allowedUploaderProfileIds,
          actorIsPlatformAdmin,
        },
        auditActorProfileId: actorProfileId,
        transitionActorProfileId: actorProfileId,
      });
      await writeAudit(ctx, {
        organizationId: org._id,
        actorProfileId,
        action: "booking.markedPaid",
        targetType: "booking",
        targetId: booking._id,
        details: `payment=${result.paymentId} ref=${receiptString} mode=${mode}`,
      });
      return {
        paymentId: result.paymentId,
        totalPaidCents: result.totalPaidCents,
        bookingStatus: result.bookingStatus,
      };
    }
    const recordedNetCents = payments.reduce((sum, p) => {
      if (p.status !== "recorded") return sum;
      return sum + (p.kind === "payment" ? p.amountCents : -p.amountCents);
    }, 0);
    if (recordedPayments.length > 0 && recordedNetCents >= booking.totalCents) {
      const latest = [...recordedPayments].sort(
        (a, b) =>
          b._creationTime - a._creationTime || b._id.localeCompare(a._id),
      )[0] as Doc<"payments">;
      const updated = await updatePaymentMetadataRecord(ctx, {
        organizationId: org._id,
        payment: latest,
        booking,
        actorProfileId,
        actorIsPlatformAdmin,
        reference: receiptString,
        mode,
        proofNote: proof,
        proofFileIds: args.proofFileIds,
      });
      await writeAudit(ctx, {
        organizationId: org._id,
        actorProfileId,
        action: "booking.markedPaid",
        targetType: "booking",
        targetId: booking._id,
        details: `amended payment=${updated._id} ref=${receiptString} mode=${mode}`,
      });
      const totalPaidCents = await recomputeTotalPaid(ctx, booking);
      const bookingStatus = await maybeTransitionPaid(
        ctx,
        booking,
        totalPaidCents,
        actorProfileId,
      );
      return {
        paymentId: updated._id,
        totalPaidCents,
        bookingStatus,
      };
    }
    throw new ConvexError(
      "Booking total is covered by unverified payments; confirm or void them first",
    );
  },
});

export const amendPaymentMetadata = authzMutation({
  rateLimit: "amendPaymentMetadata",
  args: {
    paymentId: v.id("payments"),
    reference: v.optional(v.string()),
    mode: v.optional(modeArg),
    proofNote: v.optional(v.string()),
    proofFileIds: v.optional(v.array(v.id("fileRecords"))),
  },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "payment.record");
    const payment = await ctx.db.get("payments", args.paymentId);
    if (!payment || payment.organizationId !== org._id) {
      throw new ConvexError("Payment not found in this organization");
    }
    if (payment.kind !== "payment" || payment.status !== "recorded") {
      throw new ConvexError("Only recorded payments can be amended");
    }
    const booking = await loadBooking(ctx, payment.bookingId, org._id);
    const actorProfileId = ctx.actor.profile._id;
    const actorIsPlatformAdmin = hasPlatformPrivilege(
      ctx.actor.profile.privileges,
      "platform.admin",
    );
    const updated = await updatePaymentMetadataRecord(ctx, {
      organizationId: org._id,
      payment,
      booking,
      actorProfileId,
      actorIsPlatformAdmin,
      reference: args.reference,
      mode: args.mode,
      proofNote: args.proofNote,
      proofFileIds: args.proofFileIds,
    });
    const changedFields: string[] = [];
    if (args.reference !== undefined) changedFields.push("reference");
    if (args.mode !== undefined) changedFields.push("mode");
    if (args.proofNote !== undefined) changedFields.push("proofNote");
    if (args.proofFileIds !== undefined) changedFields.push("proofFileIds");
    if (changedFields.length > 0) {
      await writeAudit(ctx, {
        organizationId: org._id,
        actorProfileId,
        action: "payment.metadataAmended",
        targetType: "payment",
        targetId: payment._id,
        details: changedFields.join(","),
      });
    }
    return buildPaymentDto(ctx, updated);
  },
});

/**
 * Staff void of a participant-submitted (unverified) payment. Allowed even
 * after the booking/occurrence is cancelled (so stuck unverified rows can be
 * cleared historically); never touches any payment provider.
 */
export const voidPayment = authzMutation({
  rateLimit: "amendPaymentMetadata",
  args: { paymentId: v.id("payments") },
  handler: async (ctx, args) => {
    const org = requireOrganization(ctx.actor);
    requirePolicy(ctx.actor, "payment.record");
    const payment = await ctx.db.get("payments", args.paymentId);
    if (!payment || payment.organizationId !== org._id) {
      throw new ConvexError("Payment not found in this organization");
    }
    const booking = await loadBooking(ctx, payment.bookingId, org._id);
    if (payment.kind !== "payment") {
      throw new ConvexError("Only payment rows can be voided");
    }
    if (payment.status === "void") {
      return {
        paymentId: payment._id,
        status: "void" as const,
        totalPaidCents: booking.totalPaidCents,
      };
    }
    if (payment.status !== "unverified") {
      throw new ConvexError(
        `Cannot void a payment in status ${payment.status}; only unverified payments can be voided`,
      );
    }
    await ctx.db.patch("payments", payment._id, { status: "void" });
    const totalPaidCents = await recomputeTotalPaid(ctx, booking);
    await writeAudit(ctx, {
      organizationId: org._id,
      actorProfileId: ctx.actor.profile._id,
      action: "payment.voided",
      targetType: "payment",
      targetId: payment._id,
      details: `ref=${payment.reference} booking=${booking._id} amount=${payment.amountCents}`,
    });
    return {
      paymentId: payment._id,
      status: "void" as const,
      totalPaidCents,
    };
  },
});

export const refundPayment = authzMutation({
  rateLimit: "refundPayment",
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
      booking.participantProfileId === ctx.actor.profile._id
        ? "owner"
        : booking.assignedStaffProfileId === ctx.actor.profile._id
          ? "assignee"
          : "none";
    requirePolicy(ctx.actor, "booking.read", relationship);
    const rows = await ctx.db
      .query("payments")
      .withIndex("by_booking", (q) => q.eq("bookingId", booking._id))
      .order("asc")
      .collect();
    const out = [];
    for (const payment of rows) {
      if (payment.organizationId !== org._id) continue;
      out.push(await buildPaymentDto(ctx, payment));
    }
    return out;
  },
});
