// Shared webhook delivery workpool (bounded parallelism + transient retries).
import { Workpool } from "@convex-dev/workpool";
import { components } from "../../_generated/api";

export const WEBHOOK_RETRY_BEHAVIOR = {
  maxAttempts: 5,
  initialBackoffMs: 30_000,
  base: 2,
} as const;

export const webhookWorkpool = new Workpool(components.webhookWorkpool, {
  maxParallelism: 5,
  retryActionsByDefault: true,
  defaultRetryBehavior: WEBHOOK_RETRY_BEHAVIOR,
});
