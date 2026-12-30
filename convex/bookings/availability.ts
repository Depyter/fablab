// Public read-only availability: booked/occupied time windows for an event
import { v } from "convex/values";
import { publicQuery } from "../lib/authz";
import {
  type BookedSlot,
  getBookedTimeSlots as getBookedTimeSlotsService,
} from "./service/availability";

export type {
  BookedSlot,
  GetBookedTimeSlotsArgs,
} from "./service/availability";
export const getBookedTimeSlots = publicQuery({
  args: {
    orgSlug: v.optional(v.string()),
    eventTypeId: v.id("eventTypes"),
    date: v.number(),
    resourceId: v.optional(v.id("catalogResources")),
    excludeLineId: v.optional(v.id("bookingLines")),
  },
  handler: async (ctx, args): Promise<Array<BookedSlot>> =>
    await getBookedTimeSlotsService(ctx, args),
});
