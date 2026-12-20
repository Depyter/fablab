// Phase 3 domain-event outbox: mutations emit events in the same
// transaction; processDomainEvents dispatches them to consumers.
// Phase 4 adds chat/email consumers — handlers here are logging stubs
// that mark the consumption contract (attempts, lastError, consumedAt).
import { ConvexError, v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { authzQuery, requireOrganization } from "../lib/authz";

export async function emitDomainEvent(
  ctx: Pick<MutationCtx, "db">,
  event: {
    organizationId?: Id<"organizations">;
    aggregateType: string;
    aggregateId: string;
    eventType: string;
    payload: unknown;
  },
): Promise<void> {
  await ctx.db.insert("domainEvents", {
    organizationId: event.organizationId,
    aggregateType: event.aggregateType,
    aggregateId: event.aggregateId,
    eventType: event.eventType,
    payload: JSON.stringify(event.payload),
    consumedAt: 0,
    attempts: 0,
  });
}

type DomainEventHandler = (
  payload: Record<string, unknown>,
  ctx: import("../_generated/server").MutationCtx,
) => void;

// Phase 4 registers real consumers (chat system messages, emails) here.
const HANDLERS: Record<string, DomainEventHandler> = {
  "booking.created": (p) =>
    console.info("[outbox] booking.created", p.bookingId),
  "booking.statusChanged": (p) =>
    console.info(
      "[outbox] booking.statusChanged",
      p.bookingId,
      p.from,
      "->",
      p.to,
    ),
  "booking.cancelled": (p) =>
    console.info("[outbox] booking.cancelled", p.bookingId),
  "payment.recorded": (p) =>
    console.info("[outbox] payment.recorded", p.bookingId),
  "payment.refunded": (p) =>
    console.info("[outbox] payment.refunded", p.bookingId),
};

export const processDomainEvents = internalMutation({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const limit = args.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new ConvexError("limit must be an integer in [1, 200]");
    }
    const pending = await ctx.db
      .query("domainEvents")
      .withIndex("by_consumed", (q) => q.eq("consumedAt", 0))
      .order("asc")
      .take(limit);
    let processed = 0;
    let failed = 0;
    let deadLettered = 0;
    for (const event of pending) {
      try {
        const handler = HANDLERS[event.eventType];
        if (!handler) {
          throw new Error(`No handler registered for ${event.eventType}`);
        }
        const payload = JSON.parse(event.payload) as Record<string, unknown>;
        handler(payload, ctx);
        await ctx.db.patch("domainEvents", event._id, {
          consumedAt: Date.now(),
          attempts: event.attempts + 1,
          lastError: undefined,
        });
        processed++;
      } catch (e) {
        failed++;
        const attempts = event.attempts + 1;
        const dead = attempts >= 5;
        if (dead) deadLettered++;
        await ctx.db.patch("domainEvents", event._id, {
          consumedAt: dead ? Date.now() : 0,
          attempts,
          lastError: dead
            ? `dead-lettered after ${attempts} attempts: ${String(e)}`
            : String(e),
        });
      }
    }
    return { processed, failed, deadLettered, pending: failed };
  },
});

export const listDomainEvents = authzQuery({
  args: {},
  handler: async (ctx) => {
    const org = requireOrganization(ctx.actor);
    const isStaffTier =
      ctx.actor.orgRole === "owner" ||
      ctx.actor.orgRole === "admin" ||
      ctx.actor.orgRole === "staff";
    if (!isStaffTier) throw new ConvexError("Forbidden: insufficient-role");
    return ctx.db
      .query("domainEvents")
      .withIndex("by_org", (q) => q.eq("organizationId", org._id))
      .order("desc")
      .take(100);
  },
});
