// Pure project workflow state machine — the single source of truth for
// which status transitions are legal. Ported from src/lib/project-workflow.ts
// (same graphs/labels as production) with no Convex/frontend imports:
// unknown project types now throw instead of silently falling back.

export type ProjectType = "WORKSHOP" | "FABRICATION";

export type ProjectStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "completed"
  | "cancelled"
  | "paid"
  | "claimed";

export const PROJECT_STATUSES: ReadonlyArray<ProjectStatus> = [
  "pending",
  "approved",
  "rejected",
  "completed",
  "cancelled",
  "paid",
  "claimed",
];

export const DEFAULT_STATUS_LABELS: Record<ProjectStatus, string> = {
  pending: "Review",
  approved: "Approved",
  completed: "Completed",
  paid: "Paid",
  claimed: "Claimed",
  rejected: "Rejected",
  cancelled: "Cancelled",
};

export interface ProjectWorkflow {
  type: ProjectType;
  steps: ReadonlyArray<ProjectStatus>;
  statusLabels: Partial<Record<ProjectStatus, string>>;
  payableStatuses: ReadonlyArray<ProjectStatus>;
  transitions: Record<ProjectStatus, ReadonlyArray<ProjectStatus>>;
  approvalRequiresMaker: boolean;
}

export const WORKSHOP_WORKFLOW: ProjectWorkflow = {
  type: "WORKSHOP",
  steps: ["pending", "approved", "paid", "completed"],
  statusLabels: { approved: "Confirmed", paid: "Paid", completed: "Attended" },
  payableStatuses: ["approved", "paid", "completed"],
  transitions: {
    pending: ["approved", "rejected", "cancelled"],
    approved: ["pending", "completed", "paid", "cancelled"],
    paid: ["completed"],
    completed: ["approved", "paid"],
    rejected: ["pending"],
    cancelled: ["pending"],
    claimed: [],
  },
  approvalRequiresMaker: false,
};

export const FABRICATION_WORKFLOW: ProjectWorkflow = {
  type: "FABRICATION",
  steps: ["pending", "approved", "completed", "paid", "claimed"],
  statusLabels: {
    approved: "Fabrication",
    completed: "Payment",
    paid: "Claim",
  },
  payableStatuses: ["completed", "paid", "claimed"],
  transitions: {
    pending: ["approved", "rejected", "cancelled"],
    approved: ["pending", "completed", "cancelled"],
    completed: ["approved", "paid"],
    paid: ["completed", "claimed"],
    claimed: ["paid"],
    rejected: ["pending"],
    cancelled: ["pending"],
  },
  approvalRequiresMaker: true,
};

export const WORKFLOWS: Record<ProjectType, ProjectWorkflow> = {
  WORKSHOP: WORKSHOP_WORKFLOW,
  FABRICATION: FABRICATION_WORKFLOW,
};

export function isKnownType(type: string): type is ProjectType {
  return type === "WORKSHOP" || type === "FABRICATION";
}

/** Returns the workflow for a type. Throws on unknown types (no silent fallback). */
export function getWorkflow(type: string): ProjectWorkflow {
  if (!isKnownType(type)) throw new Error(`Unknown project type: ${type}`);
  return WORKFLOWS[type];
}

export function getStatusLabel(
  workflow: ProjectWorkflow,
  status: ProjectStatus,
): string {
  return workflow.statusLabels[status] ?? DEFAULT_STATUS_LABELS[status];
}

export function isValidTransition(
  workflow: ProjectWorkflow,
  from: ProjectStatus,
  to: ProjectStatus,
): boolean {
  if (!Object.hasOwn(workflow.transitions, from)) return false;
  return workflow.transitions[from].includes(to);
}

export function isPayableStatus(
  workflow: ProjectWorkflow,
  status: ProjectStatus,
): boolean {
  return workflow.payableStatuses.includes(status);
}
