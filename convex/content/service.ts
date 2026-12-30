// Content domain service barrel: public cross-domain API for text moderation,
// the moderation task queue, and the extensible moderation target registry.
// Other contexts should import moderation helpers from here instead of reading
// or writing target/moderation tables directly.
export { MODERATION_LIMITS } from "./service/limits";
export * from "./service/moderation";
export * from "./service/moderationQueue";
export * from "./service/moderationTargets";
