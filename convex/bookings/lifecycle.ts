// Phase 3 bookings lifecycle engine compatibility surface. All table access
// and business logic live in service/lifecycle.ts; this module re-exports the
// workflow definitions, helpers, and transition engine for existing callers,
// outbox jobs, and tests.

export type {
  BookingActorKind,
  BookingKind,
  BookingStatus,
  TransitionBookingArgs,
  TransitionBookingResult,
} from "./service/lifecycle";
export {
  actorKindFor,
  BOOKING_WORKFLOWS,
  EVENT_WORKFLOW,
  getBookingWorkflow,
  RESOURCE_BOOKING_WORKFLOW,
  SERVICE_JOB_WORKFLOW,
  stockReference,
  transitionBooking,
} from "./service/lifecycle";
