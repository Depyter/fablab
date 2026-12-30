// Shared outbox runtime constants and wake-up scheduling helper.
import { internal } from "../../_generated/api";
import type { MutationCtx } from "../../_generated/server";

export const OUTBOX_WAKEUP_DELAY_MS = 1_000;
export const MAX_EVENT_ATTEMPTS = 5;

type OutboxWakeupCtx = {
  scheduler?: Pick<MutationCtx["scheduler"], "runAfter">;
};

export async function scheduleOutboxWakeup(
  ctx: OutboxWakeupCtx,
  delayMs: number = OUTBOX_WAKEUP_DELAY_MS,
): Promise<void> {
  if (!ctx.scheduler) return;
  await ctx.scheduler.runAfter(
    delayMs,
    internal.bookings.outbox.processDomainEvents,
    {},
  );
}
