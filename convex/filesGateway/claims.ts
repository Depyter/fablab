// Thin public boundary for files-gateway claim/resolve helpers. All
// implementation (ref-counted fileClaims lifecycle, legacy projection,
// reconciliation, and resolution) lives in ./service/claims.ts; existing
// callers keep importing this module unchanged.
export {
  type ClaimedGatewayFile,
  type ClaimGatewayFileIdsArgs,
  claimGatewayFileIds,
  type FileClaimEntityLiveness,
  type FileClaimLivenessTarget,
  type ListFileClaimsForEntityArgs,
  type ListFileClaimsForOrganizationArgs,
  listFileClaimsForEntity,
  listFileClaimsForFile,
  listFileClaimsForOrganization,
  type ReconcileFileClaimsArgs,
  type ReconcileFileClaimsResult,
  type ReleaseFileClaimsForEntityArgs,
  type ReleaseGatewayFileClaimsArgs,
  type ReleaseGatewayFileClaimsByStorageIdsArgs,
  type ResolvedFileRef,
  reconcileFileClaims,
  releaseFileClaimsForEntity,
  releaseGatewayFileClaims,
  releaseGatewayFileClaimsByStorageIds,
  resolveFileRef,
  resolveFileRefForStorageId,
  resolveFileRefsForStorageIds,
} from "./service/claims";
