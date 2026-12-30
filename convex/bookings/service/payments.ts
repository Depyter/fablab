// Payments domain service: owns payments table access and business rules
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
import { assertBoundedRows } from "../../lib/boundedRows";
import { compareByCreationAsc, resolveSortOrder } from "../../lib/invariants";
import { emitBookingEvent, writeBookingAudit } from "./bookingAudit";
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
function fail(message: string): never {
  throw new ConvexError(message);
}
function resolveBookingPaymentLimit(limit: number | undefined): number {
  return limit === undefined
    ? MAX_BOOKING_CHILD_ROWS
    : Math.min(resolvePaymentScanLimit(limit), MAX_BOOKING_CHILD_ROWS);
}
export async function getPaymentById(
  ctx: DbCtx,
  args: { organizationId: Id<"organizations">; paymentId: Id<"payments"> },
): Promise<Doc<"payments"> | null> {
  const payment = await ctx.db.get("payments", args.paymentId);
  if (!payment || payment.organizationId !== args.organizationId) return null;
  return payment;
}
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
  const { organizationId, status, kind } = args;
  if (status === undefined && kind !== undefined) {
    fail("kind filter requires status");
  }
  if (status !== undefined) {
    return await ctx.db
      .query("payments")
      .withIndex("by_org_status_kind", (q) => {
        const base = q
          .eq("organizationId", organizationId)
          .eq("status", status);
        return kind !== undefined ? base.eq("kind", kind) : base;
      })
      .order(order)
      .take(limit);
  }
  return await ctx.db
    .query("payments")
    .withIndex("by_org", (q) => q.eq("organizationId", organizationId))
    .order(order)
    .take(limit);
}
export async function listPaymentDocsByOrgStatusKind(
  ctx: DbCtx,
  args: ListPaymentDocsByOrgArgs & {
    status: Doc<"payments">["status"];
    kind: Doc<"payments">["kind"];
  },
): Promise<Array<Doc<"payments">>> {
  return await listPaymentDocsByOrg(ctx, args);
}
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
export async function listPaymentsByBooking(
  ctx: DbCtx,
  args: {
    organizationId: Id<"organizations">;
    bookingId: Id<"bookings">;
    limit?: number;
  },
): Promise<Array<Doc<"payments">>> {
  const page = await listPaymentDocsPageByBooking(ctx, {
    organizationId: args.organizationId,
    bookingId: args.bookingId,
    order: "asc",
    limit: resolveBookingPaymentLimit(args.limit),
  });
  return page.rows;
}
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
export async function getPaymentBookingForOrganization(
  ctx: DbCtx,
  args: { organizationId: Id<"organizations">; bookingId: Id<"bookings"> },
): Promise<Doc<"bookings">> {
  return await loadBooking(ctx, args.bookingId, args.organizationId);
}
async function requirePaymentInOrganization(
  ctx: DbCtx,
  args: { organizationId: Id<"organizations">; paymentId: Id<"payments"> },
): Promise<Doc<"payments">> {
  const payment = await getPaymentById(ctx, args);
  if (!payment) fail("Payment not found in this organization");
  return payment;
}
async function requirePaymentAndBooking(
  ctx: DbCtx,
  organizationId: Id<"organizations">,
  paymentId: Id<"payments">,
): Promise<{ payment: Doc<"payments">; booking: Doc<"bookings"> }> {
  const payment = await requirePaymentInOrganization(ctx, {
    organizationId,
    paymentId,
  });
  const booking = await loadBooking(ctx, payment.bookingId, organizationId);
  return { payment, booking };
}
async function requirePaymentThenBooking(
  ctx: MutationCtx,
  args: { organizationId: Id<"organizations">; paymentId: Id<"payments"> },
  validate: (payment: Doc<"payments">) => void,
): Promise<{ payment: Doc<"payments">; booking: Doc<"bookings"> }> {
  const payment = await requirePaymentInOrganization(ctx, args);
  validate(payment);
  const booking = await loadBooking(
    ctx,
    payment.bookingId,
    args.organizationId,
  );
  return { payment, booking };
}
async function listPaymentsByOrgModeReference(
  ctx: Pick<MutationCtx, "db">,
  organizationId: Id<"organizations">,
  mode: Doc<"payments">["mode"],
  reference: string,
  overflowMessage: string,
): Promise<Array<Doc<"payments">>> {
  return assertBoundedRows(
    await ctx.db
      .query("payments")
      .withIndex("by_org_mode_reference", (q) =>
        q
          .eq("organizationId", organizationId)
          .eq("mode", mode)
          .eq("reference", reference),
      )
      .take(MAX_BOOKING_REFERENCE_ROWS + 1),
    MAX_BOOKING_REFERENCE_ROWS,
    overflowMessage,
  );
}
export interface RepairBookingTotalPaidCentsArgs {
  organizationId: Id<"organizations">;
  bookingId: Id<"bookings">;
  expectedTotalPaidCents: number;
}
export async function repairBookingTotalPaidCents(
  ctx: Pick<MutationCtx, "db">,
  args: RepairBookingTotalPaidCentsArgs,
): Promise<{ expected: number; actual: number; repaired: boolean }> {
  if (
    !Number.isSafeInteger(args.expectedTotalPaidCents) ||
    args.expectedTotalPaidCents < 0
  ) {
    fail("expectedTotalPaidCents must be a non-negative safe integer");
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
    fail("Cannot process payments for a booking whose occurrence is cancelled");
  }
}
async function recomputeTotalPaid(
  ctx: { db: MutationCtx["db"] },
  booking: Doc<"bookings">,
): Promise<number> {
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
    booking.totalCents <= 0 ||
    totalPaidCents < booking.totalCents ||
    booking.status === "paid"
  ) {
    return booking.status;
  }
  const fresh = await ctx.db.get("bookings", booking._id);
  if (!fresh) return booking.status;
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
  excludePaymentIntentId?: Id<"paymentIntents">;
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
    if (!storageId) fail("Failed to claim proof file");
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
    fail(`Cannot amend payment metadata for a ${booking.status} booking`);
  }
  const patch: Partial<Doc<"payments">> = {};
  const nextReference =
    args.reference !== undefined ? args.reference.trim() : payment.reference;
  if (args.reference !== undefined) {
    if (!nextReference) fail("reference must not be empty");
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
  if (args.mode !== undefined) patch.mode = args.mode;
  if (args.reference !== undefined || args.mode !== undefined) {
    const duplicates = await listPaymentsByOrgModeReference(
      ctx,
      args.organizationId,
      nextMode,
      nextReference,
      "Payment reference matches",
    );
    if (
      duplicates.some(
        (p) =>
          p._id !== payment._id && p.kind === "payment" && p.status !== "void",
      )
    ) {
      fail(`Duplicate payment reference: ${nextReference}`);
    }
  }
  if (args.proofNote !== undefined) patch.proofNote = args.proofNote;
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
  if (!fresh) fail("Payment not found");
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
  const duplicates = await listPaymentsByOrgModeReference(
    ctx,
    input.organizationId,
    input.mode,
    reference,
    "Payment reference matches",
  );
  const duplicate = duplicates.find(
    (payment) => payment.kind === "payment" && payment.status !== "void",
  );
  if (!duplicate) return null;
  if (
    duplicate.bookingId !== booking._id ||
    duplicate.amountCents !== input.amountCents
  ) {
    fail(`Duplicate payment reference: ${reference}`);
  }
  const statusCompatible =
    duplicate.status === input.status ||
    (input.status === "unverified" && duplicate.status === "recorded");
  if (!statusCompatible) {
    fail(
      `Duplicate payment reference: ${reference} (existing payment is ${duplicate.status})`,
    );
  }
  if (
    input.paymentIntentId !== undefined &&
    duplicate.paymentIntentId !== input.paymentIntentId
  ) {
    fail(`Payment reference ${reference} is already used by another payment`);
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
  if (!["pending", "approved", "completed"].includes(booking.status)) {
    fail(`Booking in status ${booking.status} cannot receive payments`);
  }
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
    fail(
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
  if (!input.proofClaim) fail("Proof files require a proof uploader identity");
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
    fail("Recorded payment total exceeds safe integer range");
  }
  if (booking.totalPaidCents !== totalPaidCents) {
    await ctx.db.patch("bookings", booking._id, { totalPaidCents });
  }
  await emitBookingEvent(
    ctx,
    input.organizationId,
    booking._id,
    "payment.recorded",
    {
      bookingId: booking._id,
      paymentId,
      amountCents: input.amountCents,
      reference,
      verified: input.status === "recorded",
    },
    JSON.stringify({ verified: input.status === "recorded" }),
  );
  await writeBookingAudit(
    ctx,
    input.organizationId,
    input.auditActorProfileId,
    "payment.recorded",
    "payment",
    paymentId,
    `${input.amountCents} ${input.mode} ref=${reference} status=${input.status}`,
  );
  return totalPaidCents;
}
export async function recordPaymentRecord(
  ctx: MutationCtx,
  input: RecordPaymentRecordInput,
): Promise<RecordPaymentRecordResult> {
  const { booking } = input;
  assertCents(input.amountCents, "amountCents");
  if (input.amountCents <= 0) fail("amountCents must be positive");
  const reference = input.reference.trim();
  if (!reference) fail("reference must not be empty");
  // Replay lookup precedes status/balance guards so retries stay idempotent
  // after confirmation or auto-transition to paid.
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
  // Self-recorded participant payments stay unverified until staff confirms.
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
  return {
    paymentId: result.paymentId,
    totalPaidCents: result.totalPaidCents,
    bookingStatus: result.bookingStatus,
    paymentStatus: result.paymentStatus,
    ...(result.deduplicated ? { deduplicated: true as const } : {}),
  };
}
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
  const { payment, booking } = await requirePaymentThenBooking(
    ctx,
    { organizationId: args.organizationId, paymentId: args.paymentId },
    (p) => {
      if (p.status !== "unverified") {
        fail(`Payment is ${p.status}, not unverified`);
      }
    },
  );
  if (
    booking.status !== "pending" &&
    booking.status !== "approved" &&
    booking.status !== "completed"
  ) {
    fail(`Cannot confirm a payment for a ${booking.status} booking`);
  }
  await assertOccurrenceNotCancelled(ctx, booking);
  await ctx.db.patch("payments", payment._id, { status: "recorded" });
  const totalPaidCents = await recomputeTotalPaid(ctx, booking);
  await emitBookingEvent(
    ctx,
    args.organizationId,
    booking._id,
    "payment.recorded",
    {
      bookingId: booking._id,
      paymentId: payment._id,
      amountCents: payment.amountCents,
      reference: payment.reference,
      verified: true,
    },
    JSON.stringify({ verified: true }),
  );
  await writeBookingAudit(
    ctx,
    args.organizationId,
    args.actorProfileId,
    "payment.confirmed",
    "payment",
    payment._id,
    `ref=${payment.reference} booking=${booking._id}`,
  );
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
  organizationId: Id<"organizations">,
  actorProfileId: Id<"userProfile">,
  bookingId: Id<"bookings">,
  details: string,
): Promise<void> {
  await writeBookingAudit(
    ctx,
    organizationId,
    actorProfileId,
    "booking.markedPaid",
    "booking",
    bookingId,
    details,
  );
}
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
  if (!receiptString) fail("receiptString must not be empty");
  const proof = args.proof.trim();
  if (!proof) fail("proof must not be empty");
  if (
    booking.status === "claimed" ||
    booking.status === "cancelled" ||
    booking.status === "rejected"
  ) {
    fail(`Booking in status ${booking.status} cannot be marked paid`);
  }
  const mode = mapLegacyPaymentMode(args.paymentMode);
  const actorProfileId = args.actorProfileId;
  const actorIsPlatformAdmin = args.actorIsPlatformAdmin;
  const allowedUploaderProfileIds = [
    ...new Set([actorProfileId, booking.participantProfileId]),
  ];
  const ledger = await scanBookingPaymentLedger(ctx, {
    bookingId: booking._id,
    organizationId: booking.organizationId,
  });
  if (booking.totalCents === 0) {
    if (booking.status === "paid") {
      await auditMarkedPaid(
        ctx,
        args.organizationId,
        actorProfileId,
        booking._id,
        `zero-total alreadyPaid ref=${receiptString}`,
      );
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
      fail(`Booking in status ${booking.status} cannot be marked paid`);
    }
    const transitioned = await transitionBooking(ctx, {
      booking,
      to: "paid",
      actorKind: "system",
      actorProfileId,
    });
    await auditMarkedPaid(
      ctx,
      args.organizationId,
      actorProfileId,
      booking._id,
      `zero-total ref=${receiptString}`,
    );
    return {
      paymentId: null,
      totalPaidCents: booking.totalPaidCents,
      bookingStatus: transitioned.to,
    };
  }
  const remainingCents = booking.totalCents - ledger.committedCents;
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
    await auditMarkedPaid(
      ctx,
      args.organizationId,
      actorProfileId,
      booking._id,
      `payment=${result.paymentId} ref=${receiptString} mode=${mode}`,
    );
    return {
      paymentId: result.paymentId,
      totalPaidCents: result.totalPaidCents,
      bookingStatus: result.bookingStatus,
    };
  }
  const latest = ledger.latestRecordedPayment;
  if (latest !== null && ledger.recordedCents >= booking.totalCents) {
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
    await auditMarkedPaid(
      ctx,
      args.organizationId,
      actorProfileId,
      booking._id,
      `amended payment=${updated._id} ref=${receiptString} mode=${mode}`,
    );
    const totalPaidCents = await recomputeTotalPaid(ctx, booking);
    const bookingStatus = await maybeTransitionPaid(
      ctx,
      booking,
      totalPaidCents,
      actorProfileId,
    );
    return { paymentId: updated._id, totalPaidCents, bookingStatus };
  }
  fail(
    "Booking total is covered by unverified payments; confirm or void them first",
  );
}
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
  const { payment, booking } = await requirePaymentThenBooking(
    ctx,
    { organizationId: args.organizationId, paymentId: args.paymentId },
    (p) => {
      if (p.kind !== "payment" || p.status !== "recorded") {
        fail("Only recorded payments can be amended");
      }
    },
  );
  const updated = await updatePaymentMetadataRecord(ctx, {
    organizationId: args.organizationId,
    payment,
    booking,
    actorProfileId: args.actorProfileId,
    actorIsPlatformAdmin: args.actorIsPlatformAdmin,
    reference: args.reference,
    mode: args.mode,
    proofNote: args.proofNote,
    proofFileIds: args.proofFileIds,
  });
  const changedFields: Array<string> = [];
  if (args.reference !== undefined) changedFields.push("reference");
  if (args.mode !== undefined) changedFields.push("mode");
  if (args.proofNote !== undefined) changedFields.push("proofNote");
  if (args.proofFileIds !== undefined) changedFields.push("proofFileIds");
  if (changedFields.length > 0) {
    await writeBookingAudit(
      ctx,
      args.organizationId,
      args.actorProfileId,
      "payment.metadataAmended",
      "payment",
      payment._id,
      changedFields.join(","),
    );
  }
  return buildPaymentDto(ctx, updated);
}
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
  const { payment, booking } = await requirePaymentAndBooking(
    ctx,
    args.organizationId,
    args.paymentId,
  );
  if (payment.kind !== "payment") fail("Only payment rows can be voided");
  if (payment.status === "void") {
    return {
      paymentId: payment._id,
      status: "void",
      totalPaidCents: booking.totalPaidCents,
    };
  }
  if (payment.status !== "unverified") {
    fail(
      `Cannot void a payment in status ${payment.status}; only unverified payments can be voided`,
    );
  }
  await ctx.db.patch("payments", payment._id, { status: "void" });
  const totalPaidCents = await recomputeTotalPaid(ctx, booking);
  await writeBookingAudit(
    ctx,
    args.organizationId,
    args.actorProfileId,
    "payment.voided",
    "payment",
    payment._id,
    `ref=${payment.reference} booking=${booking._id} amount=${payment.amountCents}`,
  );
  return { paymentId: payment._id, status: "void", totalPaidCents };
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
    fail("reference must not be empty");
  }
  const clientRequestId =
    args.clientRequestId === undefined
      ? undefined
      : args.clientRequestId.trim();
  if (args.clientRequestId !== undefined && !clientRequestId) {
    fail("clientRequestId must not be empty");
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
      await listPaymentsByOrgModeReference(
        ctx,
        args.organizationId,
        args.payment.mode,
        key,
        "Refund reference matches",
      )
    )
      .filter((p) => p.kind === "refund" && p.status === "recorded")
      .sort(compareByCreationAsc);
    if (candidates.length === 0) continue;
    const matching = candidates.find(args.matchesReplay);
    if (!matching) fail(`Duplicate refund reference: ${key}`);
    if (existingRefund && existingRefund._id !== matching._id) {
      fail(`Duplicate refund reference: ${key}`);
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
  const key = args.explicitReference ?? args.clientDerivedReference;
  if (args.partialCandidateCount > 1) {
    fail(`Duplicate refund reference: ${key}`);
  }
  if (args.partialReplayMatch !== null) return args.partialReplayMatch;
  if (args.hasPartialCandidate) fail(`Duplicate refund reference: ${key}`);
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
    fail(
      `Refund amount must be in (0, ${args.refundable}]: this payment has ${formatted} (${args.refundable} minor units) remaining refundable balance`,
    );
  }
  if (!args.explicitReference && !args.clientDerivedReference) {
    if (args.recordedRefundAmounts.has(amountCents)) {
      const organization = await getOrganizationById(ctx, args.organizationId);
      const formatted = formatMinorUnits(amountCents, organization?.currency);
      fail(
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
  await transitionBooking(ctx, {
    booking: fresh,
    to: fresh.kind === "service_job" ? "completed" : "approved",
    actorKind: "staff",
    actorProfileId,
  });
}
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
  const { payment, booking } = await requirePaymentThenBooking(
    ctx,
    { organizationId: args.organizationId, paymentId: args.paymentId },
    (p) => {
      if (p.kind !== "payment" || p.status !== "recorded") {
        fail("Only a recorded payment can be refunded");
      }
    },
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
    return {
      refundId: existingRefund._id,
      totalPaidCents: await recomputeTotalPaid(ctx, booking),
      deduplicated: true,
    };
  }
  if (booking.status === "claimed") {
    fail("Cannot refund a claimed booking; revert the claim first");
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
  await emitBookingEvent(
    ctx,
    args.organizationId,
    booking._id,
    "payment.refunded",
    { bookingId: booking._id, refundId, amountCents },
  );
  await writeBookingAudit(
    ctx,
    args.organizationId,
    args.actorProfileId,
    "payment.refunded",
    "payment",
    refundId,
    `${amountCents} of ${payment._id} booking=${booking._id} ref=${payment.reference}`,
  );
  return { refundId, totalPaidCents, deduplicated: false };
}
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
  const page = await listPaymentDocsPageByBooking(ctx, {
    organizationId: args.organizationId,
    bookingId: args.booking._id,
    limit: resolveBookingPaymentLimit(args.limit),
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
