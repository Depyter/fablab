// Phase 6 provider payments: payment intents reserve remaining booking
// balance until settled/cancelled/failed. Settlement reuses the shared
// recordPaymentRecord transaction path so ledger/caps/outbox/audit stay
// identical to manual payment recording.
// Thin endpoints: authz wrappers + args validators; table access and domain
// logic live in service/paymentIntents.ts.
import { v } from "convex/values";
import { internalMutation } from "../_generated/server";
import { authzMutation } from "../lib/authz";
import {
  cancelPaymentIntent as cancelPaymentIntentService,
  createPaymentIntent as createPaymentIntentService,
  failPaymentIntent as failPaymentIntentService,
  settlePaymentIntent as settlePaymentIntentService,
} from "./service/paymentIntents";

export const createPaymentIntent = authzMutation({
  rateLimit: "createPaymentIntent",
  args: {
    bookingId: v.id("bookings"),
    amountCents: v.number(),
    provider: v.union(v.literal("manual"), v.literal("stub")),
  },
  handler: async (ctx, args) => await createPaymentIntentService(ctx, args),
});

export const cancelPaymentIntent = authzMutation({
  args: { intentId: v.id("paymentIntents") },
  handler: async (ctx, args) => await cancelPaymentIntentService(ctx, args),
});

export const settlePaymentIntent = internalMutation({
  args: {
    intentId: v.id("paymentIntents"),
    actorProfileId: v.optional(v.id("userProfile")),
  },
  handler: async (ctx, args) => await settlePaymentIntentService(ctx, args),
});

export const failPaymentIntent = internalMutation({
  args: {
    intentId: v.id("paymentIntents"),
    reason: v.optional(v.string()),
    actorProfileId: v.optional(v.id("userProfile")),
  },
  handler: async (ctx, args) => await failPaymentIntentService(ctx, args),
});
