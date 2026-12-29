// Shared payment DTO projection: resolves gateway proof-file references
// without ever exposing raw storage IDs, and decorates the recorder name.
// Compatibility entrypoint ../paymentDto.ts re-exports these helpers; file
// resolution and recorder lookup route through the files-gateway and identity
// service APIs.
import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx } from "../../_generated/server";
import { resolveFileRefForStorageId } from "../../filesGateway/service";
import { getProfileById } from "../../identity/service";

type FileResolveCtx = {
  db: QueryCtx["db"];
  storage: QueryCtx["storage"];
};

export type ResolvedFileRef = NonNullable<
  Awaited<ReturnType<typeof resolveFileRefForStorageId>>
>;

/** Proof-file DTO: gateway-resolved metadata without the raw storage id. */
export type PaymentProofFileDto = Omit<ResolvedFileRef, "storageId">;

function isEligibleFileRef(
  ref: ResolvedFileRef | null,
): ref is ResolvedFileRef {
  return (
    ref !== null &&
    ref.status !== "flagged" &&
    ref.moderationStatus !== "flagged" &&
    typeof ref.url === "string" &&
    ref.url.length > 0
  );
}

/**
 * Resolve proof-file storage ids through the files gateway and project them to
 * privacy-safe DTOs (flagged/unresolvable refs omitted, deduped by file id,
 * raw storage id stripped). Order follows first appearance of eligible rows.
 */
export async function resolveProofFiles(
  ctx: FileResolveCtx,
  storageIds: Array<Id<"_storage">>,
  expectedOrganizationId?: Id<"organizations">,
): Promise<{
  proofFileIds: Array<Id<"fileRecords">>;
  proofFiles: Array<PaymentProofFileDto>;
}> {
  const proofFiles: Array<PaymentProofFileDto> = [];
  const seen = new Set<string>();
  for (const storageId of storageIds) {
    const ref = await resolveFileRefForStorageId(
      ctx,
      storageId,
      expectedOrganizationId !== undefined ? { expectedOrganizationId } : {},
    );
    if (!isEligibleFileRef(ref)) continue;
    if (seen.has(ref.fileId)) continue;
    seen.add(ref.fileId);
    // Never expose the raw gateway storageId in the public payment DTO.
    proofFiles.push({
      fileId: ref.fileId,
      url: ref.url,
      originalName: ref.originalName,
      mimeType: ref.mimeType,
      status: ref.status,
      moderationStatus: ref.moderationStatus,
    });
  }
  return {
    proofFileIds: proofFiles.map((ref) => ref.fileId),
    proofFiles,
  };
}

export interface PaymentDto {
  _id: Id<"payments">;
  organizationId: Id<"organizations">;
  bookingId: Id<"bookings">;
  kind: Doc<"payments">["kind"];
  relatedPaymentId: Id<"payments"> | null;
  amountCents: number;
  mode: Doc<"payments">["mode"];
  reference: string;
  status: Doc<"payments">["status"];
  proofNote: string;
  proof: string;
  proofFileIds: Array<Id<"fileRecords">>;
  proofFiles: Array<PaymentProofFileDto>;
  recordedBy: Id<"userProfile">;
  recordedByName: string;
  createdAt: number;
  _creationTime: number;
}

/**
 * Build the privacy-safe payment DTO: resolve proof files through the
 * gateway, strip raw storage ids, and resolve the recorder's display name.
 */
export async function buildPaymentDto(
  ctx: FileResolveCtx,
  payment: Doc<"payments">,
): Promise<PaymentDto> {
  const resolved = await resolveProofFiles(
    ctx,
    payment.proofFileIds,
    payment.organizationId,
  );
  const recorder = await getProfileById(ctx, payment.recordedBy);
  return {
    _id: payment._id,
    organizationId: payment.organizationId,
    bookingId: payment.bookingId,
    kind: payment.kind,
    relatedPaymentId: payment.relatedPaymentId ?? null,
    amountCents: payment.amountCents,
    mode: payment.mode,
    reference: payment.reference,
    status: payment.status,
    proofNote: payment.proofNote ?? "",
    proof: payment.proofNote ?? "",
    proofFileIds: resolved.proofFileIds,
    proofFiles: resolved.proofFiles,
    recordedBy: payment.recordedBy,
    recordedByName: recorder?.name ?? "Unknown",
    createdAt: payment._creationTime,
    _creationTime: payment._creationTime,
  };
}
