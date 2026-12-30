// Payments domain service: owns payments table access and business rules
// (recorded/unverified payments, refunds, voids, metadata amendments,
// proof-file claims, remaining-balance caps with payment-intent reservations,
// ledger recomputation, paid transitions, audit, and outbox emission). Convex
// endpoints in ../payments.ts stay thin authz/validator wrappers over these
// functions and cross-domain read APIs exported below.
//
// Cross-domain reads route through provider domain service APIs: occurrences
// through the events service, proof-file claims/releases through the
// files-gateway service, and booking lookups through the bookings service.
// Bookings, payments, and payment-intent table access stays local to bookings.
import { ConvexError } from "convex/values";
import { assertCents, currencyExponent } from "../../../shared/money";
import { assertPaymentAmountWithinRemaining } from "../../../shared/paymentProvider";
import { evaluateTransition } from "../../../shared/workflowEngine";
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { getOccurrenceById } from "../../events/service";
import {
  claimGatewayFileIds,
  releaseGatewayFileClaimsByStorageIds,
} from "../../filesGateway/service";
import { getOrganizationById } from "../../identity/service";
import { writeAudit } from "../../lib/audit";
import { assertBoundedRows } from "../../lib/boundedRows";
import { compareByCreationAsc, resolveSortOrder } from "../../lib/invariants";
import { emitDomainEvent } from "../../outbox/service";
import {
  listPaymentDocsPageByBooking,
  loadBooking,
  MAX_BOOKING_CHILD_ROWS,
  MAX_BOOKING_REFERENCE_ROWS,
} from "./bookingsManage";
import { BOOKING_WORKFLOWS, transitionBooking } from "./lifecycle";
import { buildPaymentDto, type PaymentDto } from "./paymentDto";
import {
  assertReferenceNotReservedByIntent,
  resolvePaymentScanLimit,
  scanBookingPaymentLedger,
  scanBookingRefundGuard,
  sumRecordedPaymentsByBooking,
  sumReservedIntentCentsByBooking,
} from "./paymentMath";

export {
  sumCommittedPayments,
  sumRecordedPayments,
  sumRecordedPaymentsByBooking,
} from "./paymentMath";

type DbCtx = Pick<QueryCtx, "db"> | Pick<MutationCtx, "db">;
type ReadStorageCtx = Pick<QueryCtx, "db" | "storage">;

/**
 * Load a payment by id scoped to an organization.
 *
 * Returns `null` when the payment does not exist or belongs to another
 * organization. Cross-domain callers (outbox, notify, paymentIntents) should
 * use this source helper instead of reading the `payments` table directly.
 */
export async function getPaymentById(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    paymentId: Id<"payments">;
  },
): Promise<Doc<"payments"> | null> {
  const payment = await ctx.db.get("payments", args.paymentId);
  if (!payment || payment.organizationId !== args.organizationId) {
    return null;
  }
  return payment;
}

/**
 * Bounded raw organization payment/refund scan for cross-domain read models
 * (reporting exports/analytics, staff inbox, reconciliation). Uses `by_org`
 * (creation/index order) by default; supplying `status` uses
 * `by_org_status_kind`, and adding `kind` narrows that index further.
 * `order` defaults to ascending to match direct `by_org` scans; inbox callers
 * that need newest-first pass `order: "desc"`. Returns raw documents for the
 * caller's explicit allowlist projection — callers must not expose raw
 * `proofFileIds` storage ids or other non-DTO fields directly.
 */
export interface ListPaymentDocsByOrgArgs {
  organizationId: Id<"organizations">;
  status?: Doc<"payments">["status"];
  kind?: Doc<"payments">["kind"];
  order?: "asc" | "desc";
  limit?: number;
}

export async function listPaymentDocsByOrg(
  ctx: DbCtx,
  args: ListPaymentDocsByOrgArgs,
): Promise<Array<Doc<"payments">>> {
  const limit = resolvePaymentScanLimit(args.limit);
  const order = resolveSortOrder(args.order);
  const status = args.status;
  const kind = args.kind;
  if (status === undefined && kind !== undefined) {
    throw new ConvexError("kind filter requires status");
  }
  if (status !== undefined && kind !== undefined) {
    return await ctx.db
      .query("payments")
      .withIndex("by_org_status_kind", (q) =>
        q
          .eq("organizationId", args.organizationId)
          .eq("status", status)
          .eq("kind", kind),
      )
      .order(order)
      .take(limit);
  }
  if (status !== undefined) {
    return await ctx.db
      .query("payments")
      .withIndex("by_org_status_kind", (q) =>
        q.eq("organizationId", args.organizationId).eq("status", status),
      )
      .order(order)
      .take(limit);
  }
  return await ctx.db
    .query("payments")
    .withIndex("by_org", (q) => q.eq("organizationId", args.organizationId))
    .order(order)
    .take(limit);
}

/** Convenience wrapper for status+kind filtered bounded org payment scans. */
export async function listPaymentDocsByOrgStatusKind(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    status: Doc<"payments">["status"];
    kind: Doc<"payments">["kind"];
    order?: "asc" | "desc";
    limit?: number;
  },
): Promise<Array<Doc<"payments">>> {
  return await listPaymentDocsByOrg(ctx, args);
}

/**
 * Bounded scan of participant-submitted unverified payments awaiting staff
 * review, newest-first by default (matches the staff inbox's `by_org_status_kind`
 * query).
 */
export async function listUnverifiedPaymentDocsForOrg(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    order?: "asc" | "desc";
    limit?: number;
  },
): Promise<Array<Doc<"payments">>> {
  return await listPaymentDocsByOrg(ctx, {
    organizationId: args.organizationId,
    status: "unverified",
    kind: "payment",
    order: args.order ?? "desc",
    limit: args.limit,
  });
}

/**
 * List raw payment/refund rows for a booking, scoped to its organization and
 * ordered ascending by creation/index order. Returns a bounded first page of
 * up to `MAX_BOOKING_CHILD_ROWS` rows without crashing past the cap; callers
 * needing subsequent pages should use `listPaymentDocsPageByBooking`, and
 * money aggregates should stream via `paymentMath` helpers.
 */
export async function listPaymentsByBooking(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
    limit?: number;
  },
): Promise<Array<Doc<"payments">>> {
  const limit =
    args.limit === undefined
      ? MAX_BOOKING_CHILD_ROWS
      : Math.min(resolvePaymentScanLimit(args.limit), MAX_BOOKING_CHILD_ROWS);
  const page = await listPaymentDocsPageByBooking(ctx, {
    organizationId: args.organizationId,
    bookingId: args.bookingId,
    order: "asc",
    limit,
  });
  return page.rows;
}

/**
 * Cross-domain alias for {@link listPaymentsByBooking} with an optional output
 * cap (applied after organization scoping while preserving ascending order).
 */
export async function listPaymentDocsByBooking(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
    limit?: number;
  },
): Promise<Array<Doc<"payments">>> {
  return await listPaymentsByBooking(ctx, args);
}

/**
 * Load the booking a payments endpoint acts on, scoped to the organization.
 * Throws the standard not-found error when missing or owned by another
 * organization. Endpoint handlers use this for relationship-based authz
 * before delegating to the payment service.
 */
export async function getPaymentBookingForOrganization(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
  },
): Promise<Doc<"bookings">> {
  return await loadBooking(ctx, args.bookingId, args.organizationId);
}

async function requirePaymentInOrganization(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    paymentId: Id<"payments">;
  },
): Promise<Doc<"payments">> {
  const payment = await getPaymentById(ctx, args);
  if (!payment) {
    throw new ConvexError("Payment not found in this organization");
  }
  return payment;
}

async function listPaymentsByOrgModeReference(
  ctx: Pick<MutationCtx, "db">,
  args: {
    organizationId: Id<"organizations">;
    mode: Doc<"payments">["mode"];
    reference: string;
    overflowMessage: string;
  },
): Promise<Array<Doc<"payments">>> {
  return assertBoundedRows(
    await ctx.db
      .query("payments")
      .withIndex("by_org_mode_reference", (q) =>
        q
          .eq("organizationId", args.organizationId)
          .eq("mode", args.mode)
          .eq("reference", args.reference),
      )
      .take(MAX_BOOKING_REFERENCE_ROWS + 1),
    MAX_BOOKING_REFERENCE_ROWS,
    args.overflowMessage,
  );
}

export interface RepairBookingTotalPaidCentsArgs {
  organizationId: Id<"organizations">;
  bookingId: Id<"bookings">;
  /** Precomputed net recorded payment total in integer centavos. */
  expectedTotalPaidCents: number;
}

/**
 * Reconcile a booking's cached `totalPaidCents` to the caller-computed
 * recorded payment/refund ledger total. Fails closed on missing/foreign
 * bookings or negative/unsafe expected totals; does not write payments,
 * transition booking status, or write audit rows.
 */
export async function repairBookingTotalPaidCents(
  ctx: Pick<MutationCtx, "db">,
  args: RepairBookingTotalPaidCentsArgs,
): Promise<{ expected: number; actual: number; repaired: boolean }> {
  if (
    !Number.isSafeInteger(args.expectedTotalPaidCents) ||
    args.expectedTotalPaidCents < 0
  ) {
    throw new ConvexError(
      "expectedTotalPaidCents must be a non-negative safe integer",
    );
  }
  const booking = await loadBooking(ctx, args.bookingId, args.organizationId);
  const actual = booking.totalPaidCents;
  if (actual === args.expectedTotalPaidCents) {
    return { expected: args.expectedTotalPaidCents, actual, repaired: false };
  }
  await ctx.db.patch("bookings", booking._id, {
    totalPaidCents: args.expectedTotalPaidCents,
  });
  return { expected: args.expectedTotalPaidCents, actual, repaired: true };
}

async function assertOccurrenceNotCancelled(
  ctx: Pick<MutationCtx, "db">,
  booking: Doc<"bookings">,
): Promise<void> {
  if (!booking.occurrenceId) return;
  const occurrence = await getOccurrenceById(ctx, {
    organizationId: booking.organizationId,
    occurrenceId: booking.occurrenceId,
  });
  if (occurrence?.status === "cancelled") {
    throw new ConvexError(
      "Cannot process payments for a booking whose occurrence is cancelled",
    );
  }
}

async function recomputeTotalPaid(
  ctx: { db: MutationCtx["db"] },
  booking: Doc<"bookings">,
): Promise<number> {
  // Streamed recorded-only aggregate scoped to the booking's organization:
  // void/unverified history of any size is skipped in batches and foreign-org
  // corruption rows sharing the bookingId can never affect the total.
  const total = await sumRecordedPaymentsByBooking(ctx, {
    bookingId: booking._id,
    organizationId: booking.organizationId,
  });
  await ctx.db.patch("bookings", booking._id, { totalPaidCents: total });
  return total;
}

async function maybeTransitionPaid(
  ctx: { db: MutationCtx["db"] },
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
        knownTotalPaidCents: totalPaidCents,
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
    await assertReferenceNotReservedByIntent(ctx, {
      organizationId: args.organizationId,
      bookingId: booking._id,
      reference: nextReference,
      ...(payment.paymentIntentId !== undefined
        ? { allowedIntentId: payment.paymentIntentId }
        : {}),
    });
    patch.reference = nextReference;
  }
  const nextMode = args.mode ?? payment.mode;
  if (args.mode !== undefined) {
    patch.mode = args.mode;
  }
  if (args.reference !== undefined || args.mode !== undefined) {
    const duplicates = await listPaymentsByOrgModeReference(ctx, {
      organizationId: args.organizationId,
      mode: nextMode,
      reference: nextReference,
      overflowMessage: "Payment reference matches",
    });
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

type RecordPaymentRecordResult = {
  paymentId: Id<"payments">;
  totalPaidCents: number;
  bookingStatus: string;
  paymentStatus: Doc<"payments">["status"];
  deduplicated: boolean;
  paymentIntentId?: Id<"paymentIntents">;
};

async function findDuplicatePaymentRecord(
  ctx: MutationCtx,
  input: RecordPaymentRecordInput,
  reference: string,
  booking: Doc<"bookings">,
): Promise<RecordPaymentRecordResult | null> {
  const duplicates = await listPaymentsByOrgModeReference(ctx, {
    organizationId: input.organizationId,
    mode: input.mode,
    reference,
    overflowMessage: "Payment reference matches",
  });
  const duplicate = duplicates.find(
    (payment) => payment.kind === "payment" && payment.status !== "void",
  );
  if (!duplicate) return null;
  if (
    duplicate.bookingId !== booking._id ||
    duplicate.amountCents !== input.amountCents
  ) {
    throw new ConvexError(`Duplicate payment reference: ${reference}`);
  }
  const statusCompatible =
    duplicate.status === input.status ||
    (input.status === "unverified" && duplicate.status === "recorded");
  if (!statusCompatible) {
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
  const freshBooking = await ctx.db.get("bookings", booking._id);
  return {
    paymentId: duplicate._id,
    totalPaidCents,
    bookingStatus: freshBooking?.status ?? booking.status,
    paymentStatus: duplicate.status,
    deduplicated: true,
    ...(duplicate.paymentIntentId !== undefined
      ? { paymentIntentId: duplicate.paymentIntentId }
      : {}),
  };
}

async function assertPaymentRecordingAllowed(
  ctx: MutationCtx,
  input: RecordPaymentRecordInput,
  reference: string,
): Promise<void> {
  const { booking } = input;
  await assertOccurrenceNotCancelled(ctx, booking);
  // Deposits may be recorded while pending/approved; the transition to paid
  // still follows the kind's workflow graph.
  if (!["pending", "approved", "completed"].includes(booking.status)) {
    throw new ConvexError(
      `Booking in status ${booking.status} cannot receive payments`,
    );
  }
  // Direct/unverified submissions and staff payments must not squat a reserved
  // provider external reference (settlement passes its own paymentIntentId).
  if (input.paymentIntentId === undefined) {
    await assertReferenceNotReservedByIntent(ctx, {
      organizationId: input.organizationId,
      bookingId: booking._id,
      reference,
    });
  }
}

async function assertPaymentWithinRemainingBalance(
  ctx: MutationCtx,
  input: RecordPaymentRecordInput,
): Promise<Awaited<ReturnType<typeof scanBookingPaymentLedger>>> {
  const { booking } = input;
  // Remaining-balance caps: recorded + pending-unverified count toward the
  // cap and unexpired open payment intents also reserve balance.
  const ledger = await scanBookingPaymentLedger(ctx, {
    bookingId: booking._id,
    organizationId: booking.organizationId,
  });
  const reservedIntentsCents = await sumReservedIntentCentsByBooking(ctx, {
    bookingId: booking._id,
    now: Date.now(),
    organizationId: booking.organizationId,
    ...(input.excludePaymentIntentId !== undefined
      ? { excludeIntentId: input.excludePaymentIntentId }
      : {}),
  });
  try {
    assertPaymentAmountWithinRemaining({
      amountCents: input.amountCents,
      totalCents: booking.totalCents,
      committedCents: ledger.committedCents,
      reservedCents: reservedIntentsCents,
    });
  } catch (e) {
    throw new ConvexError(
      e instanceof Error
        ? e.message
        : "Payment exceeds the remaining booking balance",
    );
  }
  return ledger;
}

async function insertRecordedPaymentRow(
  ctx: MutationCtx,
  input: RecordPaymentRecordInput,
  reference: string,
): Promise<Id<"payments">> {
  return await ctx.db.insert("payments", {
    organizationId: input.organizationId,
    bookingId: input.booking._id,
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
}

async function attachProofFilesToPayment(
  ctx: MutationCtx,
  paymentId: Id<"payments">,
  input: RecordPaymentRecordInput,
): Promise<void> {
  if (!input.proofFileIds || input.proofFileIds.length === 0) return;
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
  await ctx.db.patch("payments", paymentId, { proofFileIds: storageIds });
}

async function applyRecordedPaymentLedgerEffects(
  ctx: MutationCtx,
  args: {
    input: RecordPaymentRecordInput;
    paymentId: Id<"payments">;
    reference: string;
    recordedCents: number;
  },
): Promise<number> {
  const { input, paymentId, reference } = args;
  const { booking } = input;
  const totalPaidCents =
    args.recordedCents + (input.status === "recorded" ? input.amountCents : 0);
  if (!Number.isSafeInteger(totalPaidCents)) {
    throw new ConvexError("Recorded payment total exceeds safe integer range");
  }
  if (booking.totalPaidCents !== totalPaidCents) {
    await ctx.db.patch("bookings", booking._id, { totalPaidCents });
  }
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
  return totalPaidCents;
}

/**
 * Core payment creation shared by direct `recordPayment` and provider
 * settlement. Enforces replay/remaining-balance caps (including open
 * payment-intent reservations), claims proof files, emits the outbox event,
 * audits, and drives the system "paid" transition. Cross-domain callers
 * (paymentIntents settlement) should use this service API instead of writing
 * the payments ledger directly.
 */
export async function recordPaymentRecord(
  ctx: MutationCtx,
  input: RecordPaymentRecordInput,
): Promise<RecordPaymentRecordResult> {
  const { booking } = input;
  assertCents(input.amountCents, "amountCents");
  if (input.amountCents <= 0) {
    throw new ConvexError("amountCents must be positive");
  }
  const reference = input.reference.trim();
  if (!reference) throw new ConvexError("reference must not be empty");

  // Replay lookup happens before status/balance guards so retries are
  // idempotent after confirmation or auto-transition to paid.
  const duplicateResult = await findDuplicatePaymentRecord(
    ctx,
    input,
    reference,
    booking,
  );
  if (duplicateResult) return duplicateResult;

  await assertPaymentRecordingAllowed(ctx, input, reference);
  const ledger = await assertPaymentWithinRemainingBalance(ctx, input);
  const paymentId = await insertRecordedPaymentRow(ctx, input, reference);
  await attachProofFilesToPayment(ctx, paymentId, input);
  const totalPaidCents = await applyRecordedPaymentLedgerEffects(ctx, {
    input,
    paymentId,
    reference,
    recordedCents: ledger.recordedCents,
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

/**
 * Direct payment recording endpoint service. Marks the payment unverified for
 * participant self-submissions and recorded for trusted staff/platform-admin
 * recorders, then delegates to `recordPaymentRecord` and strips provider
 * provenance from the public response.
 */
export async function recordPayment(
  ctx: MutationCtx,
  args: {
    organizationId: Id<"organizations">;
    booking: Doc<"bookings">;
    actorProfileId: Id<"userProfile">;
    actorIsPlatformAdmin: boolean;
    actorIsTrustedRecorder: boolean;
    amountCents: number;
    mode: Doc<"payments">["mode"];
    reference: string;
    proofFileIds?: Array<Id<"fileRecords">>;
    proofNote?: string;
  },
): Promise<{
  paymentId: Id<"payments">;
  totalPaidCents: number;
  bookingStatus: string;
  paymentStatus: Doc<"payments">["status"];
  deduplicated?: true;
}> {
  // Self-recorded participant payments are UNVERIFIED and do not count
  // toward paid until staff confirms (see confirmPayment).
  const status = args.actorIsTrustedRecorder ? "recorded" : "unverified";
  const result = await recordPaymentRecord(ctx, {
    organizationId: args.organizationId,
    booking: args.booking,
    amountCents: args.amountCents,
    mode: args.mode,
    reference: args.reference,
    status,
    recordedBy: args.actorProfileId,
    proofFileIds: args.proofFileIds,
    proofNote: args.proofNote,
    proofClaim: {
      actorProfileId: args.actorProfileId,
      allowedUploaderProfileIds: [
        args.actorProfileId,
        args.booking.participantProfileId,
      ],
      actorIsPlatformAdmin: args.actorIsPlatformAdmin,
    },
    auditActorProfileId: args.actorProfileId,
    transitionActorProfileId: args.actorProfileId,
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
}

/**
 * Staff confirmation of a participant-submitted (unverified) payment:
 * transitions the row to recorded, recomputes the booking ledger, emits the
 * verified payment event, audits, and drives the system paid transition.
 */
export async function confirmPayment(
  ctx: MutationCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    paymentId: Id<"payments">;
  },
): Promise<{
  paymentId: Id<"payments">;
  totalPaidCents: number;
  bookingStatus: string;
}> {
  const payment = await requirePaymentInOrganization(ctx, {
    organizationId: args.organizationId,
    paymentId: args.paymentId,
  });
  if (payment.status !== "unverified") {
    throw new ConvexError(`Payment is ${payment.status}, not unverified`);
  }
  const booking = await loadBooking(
    ctx,
    payment.bookingId,
    args.organizationId,
  );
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
    organizationId: args.organizationId,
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
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "payment.confirmed",
    targetType: "payment",
    targetId: payment._id,
    details: `ref=${payment.reference} booking=${booking._id}`,
  });
  const bookingStatus = await maybeTransitionPaid(
    ctx,
    booking,
    totalPaidCents,
    args.actorProfileId,
  );
  return { paymentId: payment._id, totalPaidCents, bookingStatus };
}

type LegacyPaymentMode = "cash" | "gcash" | "bank transfer" | "others";

function mapLegacyPaymentMode(
  mode: LegacyPaymentMode,
): Doc<"payments">["mode"] {
  if (mode === "bank transfer") return "bank";
  if (mode === "others") return "other";
  return mode;
}

async function auditMarkedPaid(
  ctx: MutationCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    bookingId: Id<"bookings">;
    details: string;
  },
): Promise<void> {
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "booking.markedPaid",
    targetType: "booking",
    targetId: args.bookingId,
    details: args.details,
  });
}

/**
 * Legacy mark-paid flow: records the remaining balance when uncovered,
 * transitions zero-total bookings, or amends the latest recorded payment's
 * receipt metadata when the total is already covered by recorded payments.
 */
export async function markBookingPaid(
  ctx: MutationCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    actorIsPlatformAdmin: boolean;
    bookingId: Id<"bookings">;
    receiptString: string;
    paymentMode: LegacyPaymentMode;
    proof: string;
    proofFileIds?: Array<Id<"fileRecords">>;
  },
): Promise<{
  paymentId: Id<"payments"> | null;
  totalPaidCents: number;
  bookingStatus: string;
}> {
  const booking = await loadBooking(ctx, args.bookingId, args.organizationId);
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
  const actorProfileId = args.actorProfileId;
  const actorIsPlatformAdmin = args.actorIsPlatformAdmin;
  const allowedUploaderProfileIds = [
    ...new Set([actorProfileId, booking.participantProfileId]),
  ];
  // Single streamed pass for committed/recorded nets plus the latest
  // recorded payment without materializing history.
  const ledger = await scanBookingPaymentLedger(ctx, {
    bookingId: booking._id,
    organizationId: booking.organizationId,
  });
  const committedCents = ledger.committedCents;
  if (booking.totalCents === 0) {
    if (booking.status === "paid") {
      await auditMarkedPaid(ctx, {
        organizationId: args.organizationId,
        actorProfileId,
        bookingId: booking._id,
        details: `zero-total alreadyPaid ref=${receiptString}`,
      });
      return {
        paymentId: null,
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
    await auditMarkedPaid(ctx, {
      organizationId: args.organizationId,
      actorProfileId,
      bookingId: booking._id,
      details: `zero-total ref=${receiptString}`,
    });
    return {
      paymentId: null,
      totalPaidCents: booking.totalPaidCents,
      bookingStatus: transitioned.to,
    };
  }
  const remainingCents = booking.totalCents - committedCents;
  if (remainingCents > 0) {
    const result = await recordPaymentRecord(ctx, {
      organizationId: args.organizationId,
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
    await auditMarkedPaid(ctx, {
      organizationId: args.organizationId,
      actorProfileId,
      bookingId: booking._id,
      details: `payment=${result.paymentId} ref=${receiptString} mode=${mode}`,
    });
    return {
      paymentId: result.paymentId,
      totalPaidCents: result.totalPaidCents,
      bookingStatus: result.bookingStatus,
    };
  }
  const recordedNetCents = ledger.recordedCents;
  if (
    ledger.latestRecordedPayment !== null &&
    recordedNetCents >= booking.totalCents
  ) {
    const latest = ledger.latestRecordedPayment;
    const updated = await updatePaymentMetadataRecord(ctx, {
      organizationId: args.organizationId,
      payment: latest,
      booking,
      actorProfileId,
      actorIsPlatformAdmin,
      reference: receiptString,
      mode,
      proofNote: proof,
      proofFileIds: args.proofFileIds,
    });
    await auditMarkedPaid(ctx, {
      organizationId: args.organizationId,
      actorProfileId,
      bookingId: booking._id,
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
}

/**
 * Amend receipt metadata (reference, mode, proof note/files) on a recorded
 * payment, releasing replaced proof-file claims and auditing changed fields.
 * Returns the privacy-safe payment DTO.
 */
export async function amendPaymentMetadata(
  ctx: MutationCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    actorIsPlatformAdmin: boolean;
    paymentId: Id<"payments">;
    reference?: string;
    mode?: Doc<"payments">["mode"];
    proofNote?: string;
    proofFileIds?: Array<Id<"fileRecords">>;
  },
) {
  const payment = await requirePaymentInOrganization(ctx, {
    organizationId: args.organizationId,
    paymentId: args.paymentId,
  });
  if (payment.kind !== "payment" || payment.status !== "recorded") {
    throw new ConvexError("Only recorded payments can be amended");
  }
  const booking = await loadBooking(
    ctx,
    payment.bookingId,
    args.organizationId,
  );
  const actorProfileId = args.actorProfileId;
  const updated = await updatePaymentMetadataRecord(ctx, {
    organizationId: args.organizationId,
    payment,
    booking,
    actorProfileId,
    actorIsPlatformAdmin: args.actorIsPlatformAdmin,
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
      organizationId: args.organizationId,
      actorProfileId,
      action: "payment.metadataAmended",
      targetType: "payment",
      targetId: payment._id,
      details: changedFields.join(","),
    });
  }
  return buildPaymentDto(ctx, updated);
}

/**
 * Staff void of a participant-submitted (unverified) payment. Allowed even
 * after the booking/occurrence is cancelled (so stuck unverified rows can be
 * cleared historically); never touches any payment provider.
 */
export async function voidPayment(
  ctx: MutationCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    paymentId: Id<"payments">;
  },
): Promise<{
  paymentId: Id<"payments">;
  status: "void";
  totalPaidCents: number;
}> {
  const payment = await requirePaymentInOrganization(ctx, {
    organizationId: args.organizationId,
    paymentId: args.paymentId,
  });
  const booking = await loadBooking(
    ctx,
    payment.bookingId,
    args.organizationId,
  );
  if (payment.kind !== "payment") {
    throw new ConvexError("Only payment rows can be voided");
  }
  if (payment.status === "void") {
    return {
      paymentId: payment._id,
      status: "void",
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
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "payment.voided",
    targetType: "payment",
    targetId: payment._id,
    details: `ref=${payment.reference} booking=${booking._id} amount=${payment.amountCents}`,
  });
  return {
    paymentId: payment._id,
    status: "void",
    totalPaidCents,
  };
}

function formatMinorUnits(
  amountCents: number,
  currency: string | undefined,
): string {
  if (!currency) return `${amountCents} minor units`;
  const code = currency.toUpperCase();
  const exponent = currencyExponent(code);
  return `${(amountCents / 10 ** exponent).toFixed(exponent)} ${code}`;
}

function parseRefundReferences(args: {
  reference?: string;
  clientRequestId?: string;
}): {
  explicitReference: string | undefined;
  clientDerivedReference: string | undefined;
  compositeReference: string | undefined;
} {
  const explicitReference =
    args.reference === undefined ? undefined : args.reference.trim();
  if (args.reference !== undefined && !explicitReference) {
    throw new ConvexError("reference must not be empty");
  }
  const clientRequestId =
    args.clientRequestId === undefined
      ? undefined
      : args.clientRequestId.trim();
  if (args.clientRequestId !== undefined && !clientRequestId) {
    throw new ConvexError("clientRequestId must not be empty");
  }
  const clientDerivedReference = clientRequestId
    ? `refund-request:${clientRequestId}`
    : undefined;
  const compositeReference =
    explicitReference && clientDerivedReference
      ? `${explicitReference}::${clientDerivedReference}`
      : undefined;
  return { explicitReference, clientDerivedReference, compositeReference };
}

function refundReplayMatcher(args: {
  booking: Doc<"bookings">;
  payment: Doc<"payments">;
  amountCents?: number;
}): (row: Doc<"payments">) => boolean {
  return (row) =>
    row.bookingId === args.booking._id &&
    row.relatedPaymentId === args.payment._id &&
    (args.amountCents === undefined || row.amountCents === args.amountCents);
}

async function findExistingRefundByKeys(
  ctx: MutationCtx,
  args: {
    organizationId: Id<"organizations">;
    payment: Doc<"payments">;
    lookupKeys: ReadonlyArray<string>;
    matchesReplay: (row: Doc<"payments">) => boolean;
  },
): Promise<Doc<"payments"> | undefined> {
  let existingRefund: Doc<"payments"> | undefined;
  for (const key of args.lookupKeys) {
    const candidates = (
      await listPaymentsByOrgModeReference(ctx, {
        organizationId: args.organizationId,
        mode: args.payment.mode,
        reference: key,
        overflowMessage: "Refund reference matches",
      })
    )
      .filter((p) => p.kind === "refund" && p.status === "recorded")
      .sort(compareByCreationAsc);
    if (candidates.length === 0) continue;
    const matching = candidates.find(args.matchesReplay);
    if (!matching) {
      throw new ConvexError(`Duplicate refund reference: ${key}`);
    }
    if (existingRefund && existingRefund._id !== matching._id) {
      throw new ConvexError(`Duplicate refund reference: ${key}`);
    }
    existingRefund = matching;
  }
  return existingRefund;
}

function resolvePartialRefundReplay(
  existingRefund: Doc<"payments"> | undefined,
  args: {
    explicitReference: string | undefined;
    clientDerivedReference: string | undefined;
    partialCandidateCount: number;
    hasPartialCandidate: boolean;
    partialReplayMatch: Doc<"payments"> | null;
  },
): Doc<"payments"> | undefined {
  if (
    existingRefund ||
    (!args.explicitReference && !args.clientDerivedReference)
  ) {
    return existingRefund;
  }
  // Partial-key replay within this booking: the original call may have stored
  // the composite reference while the retry supplies only one key.
  if (args.partialCandidateCount > 1) {
    throw new ConvexError(
      `Duplicate refund reference: ${args.explicitReference ?? args.clientDerivedReference}`,
    );
  }
  if (args.partialReplayMatch !== null) {
    return args.partialReplayMatch;
  }
  if (args.hasPartialCandidate) {
    throw new ConvexError(
      `Duplicate refund reference: ${args.explicitReference ?? args.clientDerivedReference}`,
    );
  }
  return existingRefund;
}

async function resolveRefundAmount(
  ctx: MutationCtx,
  args: {
    organizationId: Id<"organizations">;
    requestedAmount?: number;
    refundable: number;
    explicitReference: string | undefined;
    clientDerivedReference: string | undefined;
    recordedRefundAmounts: ReadonlySet<number>;
  },
): Promise<number> {
  const amountCents = args.requestedAmount ?? args.refundable;
  assertCents(amountCents, "amountCents");
  if (amountCents <= 0 || amountCents > args.refundable) {
    const organization = await getOrganizationById(ctx, args.organizationId);
    const formatted = formatMinorUnits(args.refundable, organization?.currency);
    throw new ConvexError(
      `Refund amount must be in (0, ${args.refundable}]: this payment has ${formatted} (${args.refundable} minor units) remaining refundable balance`,
    );
  }
  if (!args.explicitReference && !args.clientDerivedReference) {
    if (args.recordedRefundAmounts.has(amountCents)) {
      const organization = await getOrganizationById(ctx, args.organizationId);
      const formatted = formatMinorUnits(amountCents, organization?.currency);
      throw new ConvexError(
        `Duplicate keyless refund amount (${formatted}) for this payment; supply a reference or clientRequestId to confirm an intentional repeat refund`,
      );
    }
  }
  return amountCents;
}

async function revertPaidBookingAfterRefund(
  ctx: MutationCtx,
  booking: Doc<"bookings">,
  totalPaidCents: number,
  actorProfileId: Id<"userProfile">,
): Promise<void> {
  if (booking.status !== "paid" || totalPaidCents >= booking.totalCents) return;
  const fresh = await ctx.db.get("bookings", booking._id);
  if (!fresh) return;
  const revertTo = fresh.kind === "service_job" ? "completed" : "approved";
  await transitionBooking(ctx, {
    booking: fresh,
    to: revertTo,
    actorKind: "staff",
    actorProfileId,
  });
}

async function emitRefundLedgerSideEffects(
  ctx: MutationCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    booking: Doc<"bookings">;
    payment: Doc<"payments">;
    refundId: Id<"payments">;
    amountCents: number;
  },
): Promise<void> {
  await emitDomainEvent(ctx, {
    organizationId: args.organizationId,
    aggregateType: "booking",
    aggregateId: args.booking._id,
    eventType: "payment.refunded",
    payload: {
      bookingId: args.booking._id,
      refundId: args.refundId,
      amountCents: args.amountCents,
    },
  });
  await writeAudit(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    action: "payment.refunded",
    targetType: "payment",
    targetId: args.refundId,
    details: `${args.amountCents} of ${args.payment._id} booking=${args.booking._id} ref=${args.payment.reference}`,
  });
}

/**
 * Refund a recorded payment up to its remaining refundable balance. Inserts a
 * recorded refund row, recomputes the booking ledger, reverts a fully covered
 * paid booking when the refund drops it below the total, emits the outbox
 * event, and audits. Explicit `reference`/`clientRequestId` keys make retries
 * idempotent; keyless repeats of the same amount are rejected as likely
 * double-clicks.
 */
export async function refundPayment(
  ctx: MutationCtx,
  args: {
    organizationId: Id<"organizations">;
    actorProfileId: Id<"userProfile">;
    paymentId: Id<"payments">;
    amountCents?: number;
    reference?: string;
    clientRequestId?: string;
  },
): Promise<{
  refundId: Id<"payments">;
  totalPaidCents: number;
  deduplicated: boolean;
}> {
  const payment = await requirePaymentInOrganization(ctx, {
    organizationId: args.organizationId,
    paymentId: args.paymentId,
  });
  if (payment.kind !== "payment" || payment.status !== "recorded") {
    throw new ConvexError("Only a recorded payment can be refunded");
  }
  const booking = await loadBooking(
    ctx,
    payment.bookingId,
    args.organizationId,
  );
  const { explicitReference, clientDerivedReference, compositeReference } =
    parseRefundReferences(args);
  if (args.amountCents !== undefined) {
    assertCents(args.amountCents, "amountCents");
  }
  const refundScan = await scanBookingRefundGuard(ctx, {
    bookingId: booking._id,
    organizationId: booking.organizationId,
    paymentId: payment._id,
    mode: payment.mode,
    ...(explicitReference !== undefined ? { explicitReference } : {}),
    ...(clientDerivedReference !== undefined ? { clientDerivedReference } : {}),
    ...(args.amountCents !== undefined
      ? { expectedAmountCents: args.amountCents }
      : {}),
  });
  const refundable = payment.amountCents - refundScan.alreadyRefundedCents;
  const matchesReplay = refundReplayMatcher({
    booking,
    payment,
    ...(args.amountCents !== undefined
      ? { amountCents: args.amountCents }
      : {}),
  });
  const lookupKeys = [
    ...new Set(
      [compositeReference, explicitReference, clientDerivedReference].filter(
        (key): key is string => key !== undefined,
      ),
    ),
  ];
  // Replay lookup happens before claimed/amount guards so retries are
  // idempotent after the first call consumed the balance or reverted status.
  const existingByKey = await findExistingRefundByKeys(ctx, {
    organizationId: args.organizationId,
    payment,
    lookupKeys,
    matchesReplay,
  });
  const existingRefund = resolvePartialRefundReplay(existingByKey, {
    explicitReference,
    clientDerivedReference,
    partialCandidateCount: refundScan.partialCandidateCount,
    hasPartialCandidate: refundScan.hasPartialCandidate,
    partialReplayMatch: refundScan.partialReplayMatch,
  });
  if (existingRefund) {
    const totalPaidCents = await recomputeTotalPaid(ctx, booking);
    return {
      refundId: existingRefund._id,
      totalPaidCents,
      deduplicated: true,
    };
  }
  if (booking.status === "claimed") {
    throw new ConvexError(
      "Cannot refund a claimed booking; revert the claim first",
    );
  }
  const amountCents = await resolveRefundAmount(ctx, {
    organizationId: args.organizationId,
    ...(args.amountCents !== undefined
      ? { requestedAmount: args.amountCents }
      : {}),
    refundable,
    explicitReference,
    clientDerivedReference,
    recordedRefundAmounts: refundScan.recordedRefundAmounts,
  });
  const reference =
    compositeReference ??
    explicitReference ??
    clientDerivedReference ??
    `refund:${payment.reference}:${refundScan.recordedRefundCount}:${Date.now()}`;
  const refundId = await ctx.db.insert("payments", {
    organizationId: args.organizationId,
    bookingId: booking._id,
    kind: "refund",
    relatedPaymentId: payment._id,
    amountCents,
    mode: payment.mode,
    reference,
    status: "recorded",
    proofFileIds: [],
    recordedBy: args.actorProfileId,
  });
  const totalPaidCents = await recomputeTotalPaid(ctx, booking);
  await revertPaidBookingAfterRefund(
    ctx,
    booking,
    totalPaidCents,
    args.actorProfileId,
  );
  await emitRefundLedgerSideEffects(ctx, {
    organizationId: args.organizationId,
    actorProfileId: args.actorProfileId,
    booking,
    payment,
    refundId,
    amountCents,
  });
  return { refundId, totalPaidCents, deduplicated: false };
}

/**
 * Cursor-paginated list of payments for a booking as privacy-safe DTOs with
 * honest `+1` look-ahead truncation and continuation cursor. Never crashes
 * when a booking has >`MAX_BOOKING_CHILD_ROWS` payment rows.
 */
export async function listPaymentsForBookingPage(
  ctx: ReadStorageCtx,
  args: {
    organizationId: Id<"organizations">;
    booking: Doc<"bookings">;
    limit?: number;
    cursor?: string;
    order?: "asc" | "desc";
  },
) {
  const limit =
    args.limit === undefined
      ? MAX_BOOKING_CHILD_ROWS
      : Math.min(resolvePaymentScanLimit(args.limit), MAX_BOOKING_CHILD_ROWS);
  const page = await listPaymentDocsPageByBooking(ctx, {
    organizationId: args.organizationId,
    bookingId: args.booking._id,
    limit,
    cursor: args.cursor,
    order: args.order ?? "asc",
  });
  const items: Array<PaymentDto> = [];
  for (const payment of page.rows) {
    items.push(await buildPaymentDto(ctx, payment));
  }
  return {
    items,
    truncated: page.truncated,
    hasMore: page.truncated,
    ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
  };
}

/**
 * List payments for a booking in ascending ledger order as privacy-safe DTOs
 * (gateway-resolved proof files without raw storage ids; flagged proof files
 * omitted). Callers must have authorized `booking.read` for the booking.
 * Returns a bounded first page of up to `limit` (default `MAX_BOOKING_CHILD_ROWS`)
 * rows without crashing past the cap.
 */
export async function listPaymentsForBooking(
  ctx: ReadStorageCtx,
  args: {
    organizationId: Id<"organizations">;
    booking: Doc<"bookings">;
    limit?: number;
  },
) {
  const page = await listPaymentsForBookingPage(ctx, args);
  return page.items;
}
