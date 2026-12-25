// Files-gateway domain service barrel: single cross-domain entry point for
// fileRecords/fileClaims reads, writes, claims, and staff moderation helpers.
// Re-exports files (upload tracking, metadata, moderation, purge), claims
// (ref-counted fileClaims lifecycle and resolvers), admin (moderation queue
// visibility/list/retry), and pure moderation-eligibility policy helpers
// (isFileEligible, moderationBypassEnabled, textModerationBypassEnabled).
// Cross-domain modules should import from here instead of reading
// files-gateway tables, moderationPolicy, or service submodules directly.
export * from "./moderationPolicy";
export * from "./service/admin";
export * from "./service/claims";
export * from "./service/files";
