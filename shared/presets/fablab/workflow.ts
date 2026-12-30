// Pure project workflow state machine — the single source of truth for
// which status transitions are legal. Unknown project types throw.
export type ProjectType = "WORKSHOP" | "FABRICATION";
export const PROJECT_STATUSES = [
  "pending",
  "approved",
  "rejected",
  "completed",
  "cancelled",
  "paid",
  "claimed",
] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];
export const DEFAULT_STATUS_LABELS: Record<ProjectStatus, string> = {
  pending: "Review",
  approved: "Approved",
  completed: "Completed",
  paid: "Paid",
  claimed: "Claimed",
  rejected: "Rejected",
  cancelled: "Cancelled",
};
export type ProjectWorkflow = {
  type: ProjectType;
  steps: ReadonlyArray<ProjectStatus>;
  statusLabels: Partial<Record<ProjectStatus, string>>;
  payableStatuses: ReadonlyArray<ProjectStatus>;
  transitions: Record<ProjectStatus, ReadonlyArray<ProjectStatus>>;
  approvalRequiresMaker: boolean;
};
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
  return (
    Object.hasOwn(workflow.transitions, from) &&
    workflow.transitions[from].includes(to)
  );
}
export function isPayableStatus(
  workflow: ProjectWorkflow,
  status: ProjectStatus,
): boolean {
  return workflow.payableStatuses.includes(status);
}
