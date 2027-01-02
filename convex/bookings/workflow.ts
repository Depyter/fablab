// Plain booking transition map: states, actors, and the one guard.
export type BookingActorKind =
  "owner" | "admin" | "staff" | "participant" | "system";

type Rule = { actors: ReadonlyArray<BookingActorKind>; guard?: string };

export interface BookingWorkflow {
  readonly id: string;
  readonly rules: Readonly<Record<string, Readonly<Record<string, Rule>>>>;
}

const STAFF: ReadonlyArray<BookingActorKind> = ["owner", "admin", "staff"];

const STAFF_OR_PARTICIPANT: ReadonlyArray<BookingActorKind> = [
  ...STAFF,
  "participant",
];

const SYSTEM: ReadonlyArray<BookingActorKind> = ["system"];

const staff = (to: string, guard?: string): [string, Rule] => [
  to,
  { actors: STAFF, ...(guard ? { guard } : {}) },
];

const participant = (to: string): [string, Rule] => [
  to,
  { actors: STAFF_OR_PARTICIPANT },
];

const system = (to: string): [string, Rule] => [to, { actors: SYSTEM }];

const defineWorkflow = (
  id: string,
  rules: Record<string, ReadonlyArray<[string, Rule]>>,
): BookingWorkflow => ({
  id,
  rules: Object.fromEntries(
    Object.entries(rules).map(([from, entries]) => [
      from,
      Object.fromEntries(entries),
    ]),
  ),
});

export const SERVICE_JOB_WORKFLOW = defineWorkflow("service-job", {
  pending: [
    staff("approved", "makerAssigned"),
    staff("rejected"),
    participant("cancelled"),
  ],
  approved: [staff("pending"), staff("completed"), participant("cancelled")],
  completed: [staff("approved"), system("paid")],
  paid: [staff("completed"), participant("claimed")],
  claimed: [staff("paid")],
  rejected: [staff("pending")],
  cancelled: [staff("pending")],
});

export const EVENT_WORKFLOW = defineWorkflow("event-booking", {
  pending: [staff("approved"), staff("rejected"), participant("cancelled")],
  approved: [
    staff("pending"),
    staff("completed"),
    system("paid"),
    participant("cancelled"),
  ],
  completed: [staff("approved"), system("paid")],
  paid: [staff("approved"), staff("completed")],
  rejected: [staff("pending")],
  cancelled: [staff("pending")],
});

export const RESOURCE_BOOKING_WORKFLOW = defineWorkflow("resource-booking", {
  pending: [staff("approved"), staff("rejected"), participant("cancelled")],
  approved: [staff("completed"), participant("cancelled"), system("paid")],
  completed: [staff("approved"), system("paid")],
  paid: [staff("approved"), staff("completed")],
  rejected: [staff("pending")],
  cancelled: [staff("pending")],
});

export const BOOKING_WORKFLOWS: Record<string, BookingWorkflow> = {
  service_job: SERVICE_JOB_WORKFLOW,
  event: EVENT_WORKFLOW,
  resource_booking: RESOURCE_BOOKING_WORKFLOW,
};

export function getBookingWorkflow(kind: string): BookingWorkflow {
  const workflow = BOOKING_WORKFLOWS[kind];
  if (!workflow) throw new Error(`Unknown booking kind: ${kind}`);
  return workflow;
}

export function evaluateBookingTransition(
  workflow: BookingWorkflow,
  args: {
    from: string;
    to: string;
    actor?: BookingActorKind;
    guards?: Record<string, boolean>;
  },
): { allowed: boolean; reasons: string[] } {
  const rule = workflow.rules[args.from]?.[args.to];
  if (!rule) return { allowed: false, reasons: ["unknown-transition"] };
  if (!args.actor || !rule.actors.includes(args.actor)) {
    return { allowed: false, reasons: ["actor-not-allowed"] };
  }
  if (rule.guard !== undefined && args.guards?.[rule.guard] !== true) {
    return { allowed: false, reasons: [`guard-failed:${rule.guard}`] };
  }
  return { allowed: true, reasons: [] };
}
