// Phase 4/7 comms domain service barrel: single cross-domain entry point for
// comms reads/writes. Re-exports access (conversation/member gates, active org
// member checks, member trace cleanup, offboarding membership removal),
// chatCore (conversation/thread/member DTOs and actor operations), chatMessages
// (messages, pagination, moderation state/actions), chatSystem (entity
// conversation/locator helpers, system messages, booking archival), and
// presence services. Cross-domain modules should import from here instead of
// handler shims or another domain's tables.
export * from "./service/access";
export * from "./service/chatCore";
export * from "./service/chatMessages";
export * from "./service/chatSystem";
export * from "./service/presence";
