// Shared moderation workpool instance (bounded parallelism + transient retries).
import { Workpool } from "@convex-dev/workpool";
import { components } from "../../_generated/api";

export const MODERATION_RETRY_BEHAVIOR = {
  maxAttempts: 3,
  initialBackoffMs: 30_000,
  base: 4,
} as const;

export const moderationWorkpool = new Workpool(components.moderationWorkpool, {
  maxParallelism: 5,
  retryActionsByDefault: true,
  defaultRetryBehavior: MODERATION_RETRY_BEHAVIOR,
});
