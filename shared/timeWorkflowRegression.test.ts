import { describe, expect, it } from "vitest";
import type { TimeWindow } from "./availability";
import { type CrossFieldRule, type FieldDef, validateForm } from "./forms";
import { labDayKey, parseLabDayKey } from "./presets/fablab/labTime";
import {
  DEFAULT_STATUS_LABELS,
  FABRICATION_WORKFLOW,
  getStatusLabel,
  getWorkflow,
  isKnownType,
  isPayableStatus,
  isValidTransition,
  PROJECT_STATUSES,
  type ProjectStatus,
  type ProjectWorkflow,
  WORKFLOWS,
  WORKSHOP_WORKFLOW,
} from "./presets/fablab/workflow";
import {
  applyOccurrenceOverrides,
  bufferedWindow,
  checkWindowAvailability,
  DEFAULT_OFFSET_MINUTES,
  dayKeyWithOffset,
  evaluateBookingWindow,
  expandRecurrence,
  findEarliestSlot,
  hasBlackoutOverlap,
  type OpeningHours,
  parseDayKeyWithOffset,
  type RecurrenceRule,
  startOfDayWithOffset,
  validateOpeningHours,
  validateRecurrenceRule,
  weekdayWithOffset,
  windowWithinOpeningHours,
} from "./schedule";
import {
  buildWorkflow,
  canTransition,
  computeDueTimers,
  evaluateTransition,
  isPaymentState,
  isTerminalState,
  reachableStates,
  transitionOrThrow,
  validateWorkflowDefinition,
  type WorkflowDefinition,
} from "./workflowEngine";
import {
  applyQuietHoursZoned,
  expandRecurrenceZoned,
  getTimezoneOffsetMinutes,
  wallPartsAt,
  wallTimeToEpoch,
  zonedDayBounds,
  zonedDayKey,
  zonedDayStart,
} from "./zonedTime";

const H = 3_600_000;
const D = 86_400_000;
const MAX_DATE_MS = 8_640_000_000_000_000;
const at = (dayKey: string, hour = 0, offset = 480) =>
  parseDayKeyWithOffset(dayKey, offset) + hour * H;

function expectThrowsMessage(fn: () => unknown, pattern: RegExp): void {
  expect(fn).toThrow(pattern);
}

type ErrorCase = {
  name: string;
  def: WorkflowDefinition;
  pattern: RegExp;
};

describe("workflowEngine exhaustive validation and transitions", () => {
  const valid: WorkflowDefinition = {
    id: "intake",
    states: ["new", "review", "done", "rejected"],
    initial: "new",
    transitions: {
      new: ["review", "rejected"],
      review: ["done", "rejected"],
      done: [],
      rejected: [],
    },
    terminalStates: ["done", "rejected"],
    paymentStates: ["done"],
    transitionRules: {
      new: [
        { to: "review", actors: ["staff"], guard: "assigned" },
        { to: "rejected", actors: ["staff", "owner"] },
      ],
    },
    effects: {
      "new->review": ["notify-review"],
      "review->done": ["archive"],
    },
    compensations: { rejected: ["release-hold"] },
    timers: [
      {
        fromState: "new",
        afterMinutes: 60,
        toState: "review",
        effectId: "escalate",
      },
    ],
  };

  it("accepts a valid definition with rules/effects/timers and buildWorkflow returns it", () => {
    const result = validateWorkflowDefinition(valid);
    expect(result).toEqual({ valid: true, errors: [], warnings: [] });
    expect(buildWorkflow(valid)).toBe(valid);
  });

  it("reports every invalid definition error with exact messages", () => {
    const cases: ErrorCase[] = [
      {
        name: "empty id",
        def: { ...valid, id: "" },
        pattern: /^id must not be empty$/,
      },
      {
        name: "empty states",
        def: { ...valid, states: [], initial: "new" },
        pattern: /^states must not be empty$/,
      },
      {
        name: "duplicate states",
        def: { ...valid, states: ["new", "new", "done"] },
        pattern: /^states contain duplicates$/,
      },
      {
        name: "missing initial",
        def: { ...valid, initial: "ghost" },
        pattern: /^initial state 'ghost' is not in states$/,
      },
      {
        name: "unknown transition source",
        def: {
          ...valid,
          transitions: { ...valid.transitions, ghost: ["new"] },
        },
        pattern: /^transition source 'ghost' is not a state$/,
      },
      {
        name: "unknown transition target",
        def: {
          ...valid,
          transitions: { ...valid.transitions, new: ["missing"] },
        },
        pattern: /^transition target 'missing' \(from 'new'\) is not a state$/,
      },
      {
        name: "duplicate transition targets",
        def: {
          ...valid,
          transitions: { ...valid.transitions, new: ["review", "review"] },
        },
        pattern: /^transition targets from 'new' contain duplicates$/,
      },
      {
        name: "unknown terminal state",
        def: { ...valid, terminalStates: ["done", "ghost"] },
        pattern: /^terminal state 'ghost' is not a state$/,
      },
      {
        name: "terminal state with outgoing transitions",
        def: {
          ...valid,
          terminalStates: ["review"],
        },
        pattern: /^terminal state 'review' must not have outgoing transitions$/,
      },
      {
        name: "unknown payment state",
        def: { ...valid, paymentStates: ["ghost"] },
        pattern: /^payment state 'ghost' is not a state$/,
      },
      {
        name: "unknown transitionRules source",
        def: {
          ...valid,
          transitionRules: {
            ...valid.transitionRules,
            ghost: [{ to: "new" }],
          },
        },
        pattern: /^transitionRules source 'ghost' is not a state$/,
      },
      {
        name: "unknown transitionRules target",
        def: {
          ...valid,
          transitionRules: {
            ...valid.transitionRules,
            new: [{ to: "ghost" }],
          },
        },
        pattern:
          /^transitionRules target 'ghost' \(from 'new'\) is not a state$/,
      },
      {
        name: "transitionRules target not in transitions",
        def: {
          ...valid,
          transitionRules: {
            ...valid.transitionRules,
            new: [{ to: "done" }],
          },
        },
        pattern:
          /^transitionRules target 'done' \(from 'new'\) is not in transitions$/,
      },
      {
        name: "duplicate transitionRules targets",
        def: {
          ...valid,
          transitionRules: {
            ...valid.transitionRules,
            new: [
              { to: "review", actors: ["staff"] },
              { to: "review", actors: ["owner"] },
            ],
          },
        },
        pattern: /^transitionRules targets from 'new' contain duplicates$/,
      },
      {
        name: "empty actors list",
        def: {
          ...valid,
          transitionRules: {
            ...valid.transitionRules,
            new: [{ to: "review", actors: [] }],
          },
        },
        pattern: /^transitionRules new->review declares an empty actors list$/,
      },
      {
        name: "malformed effect key missing arrow",
        def: { ...valid, effects: { "new review": ["x"] } },
        pattern: /^effects key 'new review' must look like 'from->to'$/,
      },
      {
        name: "malformed effect key extra arrow",
        def: { ...valid, effects: { "new->review->done": ["x"] } },
        pattern: /^effects key 'new->review->done' must look like 'from->to'$/,
      },
      {
        name: "malformed effect key empty source",
        def: { ...valid, effects: { "->review": ["x"] } },
        pattern: /^effects key '->review' must look like 'from->to'$/,
      },
      {
        name: "malformed effect key empty target",
        def: { ...valid, effects: { "new->": ["x"] } },
        pattern: /^effects key 'new->' must look like 'from->to'$/,
      },
      {
        name: "unknown effect source",
        def: { ...valid, effects: { "ghost->done": ["x"] } },
        pattern: /^effects key 'ghost->done' source is not a state$/,
      },
      {
        name: "unknown effect target",
        def: { ...valid, effects: { "new->ghost": ["x"] } },
        pattern: /^effects key 'new->ghost' target is not a state$/,
      },
      {
        name: "unknown compensation state",
        def: { ...valid, compensations: { ghost: ["x"] } },
        pattern: /^compensations key 'ghost' is not a state$/,
      },
      {
        name: "timer unknown fromState",
        def: {
          ...valid,
          timers: [{ fromState: "ghost", afterMinutes: 5 }],
        },
        pattern: /^timer fromState 'ghost' is not a state$/,
      },
      {
        name: "timer zero afterMinutes",
        def: {
          ...valid,
          timers: [{ fromState: "new", afterMinutes: 0 }],
        },
        pattern: /timer afterMinutes must be a positive integer, got 0/,
      },
      {
        name: "timer fractional afterMinutes",
        def: {
          ...valid,
          timers: [{ fromState: "new", afterMinutes: 1.5 }],
        },
        pattern: /timer afterMinutes must be a positive integer, got 1\.5/,
      },
      {
        name: "timer NaN afterMinutes",
        def: {
          ...valid,
          timers: [{ fromState: "new", afterMinutes: Number.NaN }],
        },
        pattern: /timer afterMinutes must be a positive integer, got NaN/,
      },
      {
        name: "timer unknown toState",
        def: {
          ...valid,
          timers: [{ fromState: "new", afterMinutes: 5, toState: "ghost" }],
        },
        pattern: /^timer toState 'ghost' is not a state$/,
      },
      {
        name: "timer edge absent from transitions",
        def: {
          ...valid,
          timers: [{ fromState: "review", afterMinutes: 5, toState: "new" }],
        },
        pattern: /^timer transition review->new is not in transitions$/,
      },
    ];

    for (const errorCase of cases) {
      const result = validateWorkflowDefinition(errorCase.def);
      expect(result.valid, errorCase.name).toBe(false);
      expect(
        result.errors.some((error) => errorCase.pattern.test(error)),
        `${errorCase.name}: ${JSON.stringify(result.errors)}`,
      ).toBe(true);
      expect(() => buildWorkflow(errorCase.def), errorCase.name).toThrow(
        /Invalid workflow/,
      );
    }
  });

  it("collects multiple errors deterministically and joins them in buildWorkflow", () => {
    const def: WorkflowDefinition = {
      id: "",
      states: ["a", "a"],
      initial: "missing",
      transitions: { a: ["ghost"] },
      terminalStates: ["nope"],
    };
    const first = validateWorkflowDefinition(def);
    const second = validateWorkflowDefinition(def);
    expect(first).toEqual(second);
    expect(first.errors).toEqual([
      "id must not be empty",
      "states contain duplicates",
      "initial state 'missing' is not in states",
      "transition target 'ghost' (from 'a') is not a state",
      "terminal state 'nope' is not a state",
    ]);
    expect(() => buildWorkflow(def)).toThrow(
      `Invalid workflow '': id must not be empty; states contain duplicates; initial state 'missing' is not in states; transition target 'ghost' (from 'a') is not a state; terminal state 'nope' is not a state`,
    );
  });

  it("warns on unreachable states and non-terminal dead ends while remaining valid", () => {
    const def: WorkflowDefinition = {
      id: "warn",
      states: ["start", "end", "orphan", "dead", "sparse"],
      initial: "start",
      transitions: { start: ["end"], end: [], orphan: [], dead: [] },
      terminalStates: ["end"],
    };
    const v = validateWorkflowDefinition(def);
    expect(v.valid).toBe(true);
    expect(v.errors).toEqual([]);
    expect(v.warnings).toEqual([
      "state 'orphan' is unreachable from initial 'start'",
      "state 'orphan' has no outgoing transitions and is not declared terminal",
      "state 'dead' is unreachable from initial 'start'",
      "state 'dead' has no outgoing transitions and is not declared terminal",
      "state 'sparse' is unreachable from initial 'start'",
      "state 'sparse' has no outgoing transitions and is not declared terminal",
    ]);
    // Timer without a target validates, and a missing transitions key for a
    // timer source fails as a missing transition edge.
    expect(
      validateWorkflowDefinition({
        id: "no-target-timer",
        states: ["a", "b"],
        initial: "a",
        transitions: { a: ["b"], b: [] },
        terminalStates: ["b"],
        timers: [{ fromState: "a", afterMinutes: 5, effectId: "remind" }],
      }),
    ).toEqual({ valid: true, errors: [], warnings: [] });
    const missingEdge = validateWorkflowDefinition({
      id: "missing-edge-timer",
      states: ["a", "b"],
      initial: "a",
      transitions: {},
      timers: [{ fromState: "a", afterMinutes: 5, toState: "b" }],
    });
    expect(missingEdge.errors).toContain(
      "timer transition a->b is not in transitions",
    );
  });

  it("regression: terminal state must reject authoritative transitionRules exits", () => {
    const def: WorkflowDefinition = {
      id: "terminal-rules",
      states: ["a", "b"],
      initial: "a",
      transitions: { a: ["b"], b: [] },
      terminalStates: ["b"],
      transitionRules: { b: [{ to: "a" }] },
    };
    const v = validateWorkflowDefinition(def);
    expect(v.valid).toBe(false);
    expect(v.errors).toContain(
      "terminal state 'b' must not have outgoing transitions",
    );
    expect(v.errors).toContain(
      "transitionRules target 'a' (from 'b') is not in transitions",
    );
  });

  it("canTransition enforces authoritative rules and fails closed on omitted actor", () => {
    expect(canTransition(valid, "new", "review")).toBe(false);
    expect(canTransition(valid, "new", "review", "staff")).toBe(true);
    expect(canTransition(valid, "new", "review", "owner")).toBe(false);
    expect(canTransition(valid, "new", "rejected")).toBe(false);
    expect(canTransition(valid, "new", "rejected", "staff")).toBe(true);
    expect(canTransition(valid, "new", "rejected", "owner")).toBe(true);
    expect(canTransition(valid, "new", "rejected", "member")).toBe(false);
    // Omitted actor matches evaluateTransition's fail-closed denial.
    expect(
      evaluateTransition(valid, { from: "new", to: "review" }).reasons,
    ).toEqual(["actor-not-allowed"]);
    expect(canTransition(valid, "new", "review")).toBe(false);
    // transitionRules source is authoritative: targets absent from the rules
    // are denied even when listed in `transitions`.
    expect(canTransition(valid, "new", "done")).toBe(false);
    expect(canTransition(valid, "new", "done", "staff")).toBe(false);
    // Sources without rules fall back to the transitions graph.
    expect(canTransition(valid, "review", "done")).toBe(true);
    expect(canTransition(valid, "review", "done", "anyone")).toBe(true);
    expect(canTransition(valid, "review", "new")).toBe(false);
    expect(canTransition(valid, "ghost", "done")).toBe(false);

    const emptyRules: WorkflowDefinition = {
      ...valid,
      transitionRules: { new: [] },
    };
    expect(canTransition(emptyRules, "new", "review")).toBe(false);
    const openRule: WorkflowDefinition = {
      id: "open",
      states: ["a", "b"],
      initial: "a",
      transitions: { a: ["b"], b: [] },
      transitionRules: { a: [{ to: "b" }] },
    };
    expect(canTransition(openRule, "a", "b", "anyone")).toBe(true);
    expect(canTransition(openRule, "a", "b")).toBe(true);
  });

  it("evaluateTransition covers actor/guard matrix, denials, effects and compensations", () => {
    const deniedTransition = evaluateTransition(valid, {
      from: "new",
      to: "review",
      actor: "owner",
      guards: { assigned: true },
    });
    expect(deniedTransition).toEqual({
      allowed: false,
      reasons: ["actor-not-allowed"],
      effects: [],
      compensations: [],
    });
    // Actor is checked before guards.
    expect(
      evaluateTransition(valid, {
        from: "new",
        to: "review",
        actor: "owner",
      }).reasons,
    ).toEqual(["actor-not-allowed"]);
    expect(
      evaluateTransition(valid, {
        from: "new",
        to: "review",
        actor: "staff",
      }).reasons,
    ).toEqual(["guard-failed:assigned"]);
    expect(
      evaluateTransition(valid, {
        from: "new",
        to: "review",
        actor: "staff",
        guards: { assigned: false },
      }).reasons,
    ).toEqual(["guard-failed:assigned"]);
    // Restricted actor rule denies a missing actor in evaluateTransition.
    expect(
      evaluateTransition(valid, {
        from: "new",
        to: "review",
        guards: { assigned: true },
      }).reasons,
    ).toEqual(["actor-not-allowed"]);

    const allowed = evaluateTransition(valid, {
      from: "new",
      to: "review",
      actor: "staff",
      guards: { assigned: true },
    });
    expect(allowed).toEqual({
      allowed: true,
      reasons: [],
      effects: ["notify-review"],
      compensations: [],
    });
    allowed.effects.push("mutated");
    expect(valid.effects?.["new->review"]).toEqual(["notify-review"]);

    const compensated = evaluateTransition(valid, {
      from: "new",
      to: "rejected",
      actor: "owner",
    });
    expect(compensated).toEqual({
      allowed: true,
      reasons: [],
      effects: [],
      compensations: ["release-hold"],
    });
    expect(
      evaluateTransition(valid, {
        from: "new",
        to: "done",
        actor: "staff",
      }).reasons,
    ).toEqual(["unknown-transition"]);
    expect(
      evaluateTransition(valid, {
        from: "ghost",
        to: "done",
      }).reasons,
    ).toEqual(["unknown-transition"]);

    // Rules without actors allow any supplied or omitted actor.
    const guardedRule: WorkflowDefinition = {
      id: "guarded",
      states: ["a", "b"],
      initial: "a",
      transitions: { a: ["b"], b: [] },
      transitionRules: { a: [{ to: "b", guard: "ok" }] },
    };
    expect(
      evaluateTransition(guardedRule, {
        from: "a",
        to: "b",
        guards: { ok: true },
      }),
    ).toEqual({
      allowed: true,
      reasons: [],
      effects: [],
      compensations: [],
    });
    expect(
      evaluateTransition(guardedRule, {
        from: "a",
        to: "b",
        actor: "anyone",
        guards: { ok: false },
      }),
    ).toMatchObject({ allowed: false, reasons: ["guard-failed:ok"] });

    // Source without rules uses transitions + effects/compensations.
    expect(
      evaluateTransition(valid, { from: "review", to: "done", actor: "x" }),
    ).toEqual({
      allowed: true,
      reasons: [],
      effects: ["archive"],
      compensations: [],
    });
    expect(
      evaluateTransition(valid, {
        from: "review",
        to: "rejected",
        actor: "x",
      }),
    ).toEqual({
      allowed: true,
      reasons: [],
      effects: [],
      compensations: ["release-hold"],
    });
  });

  it("transitionOrThrow enforces actor rules and throws exact invalid-transition message", () => {
    expect(transitionOrThrow(valid, "new", "review", "staff")).toBe("review");
    expect(transitionOrThrow(valid, "new", "rejected", "owner")).toBe(
      "rejected",
    );
    expect(transitionOrThrow(valid, "review", "done")).toBe("done");
    expect(() => transitionOrThrow(valid, "new", "review")).toThrow(
      "Invalid transition in workflow 'intake': new -> review",
    );
    expect(() => transitionOrThrow(valid, "new", "review", "owner")).toThrow(
      "Invalid transition in workflow 'intake': new -> review",
    );
    expect(() => transitionOrThrow(valid, "new", "done")).toThrow(
      "Invalid transition in workflow 'intake': new -> done",
    );
    expect(() => transitionOrThrow(valid, "ghost", "done")).toThrow(
      /Invalid transition in workflow 'intake': ghost -> done/,
    );
  });

  it("computeDueTimers filters state, includes exact due boundary and sorts by dueAt", () => {
    const def: WorkflowDefinition = {
      id: "timers",
      states: ["a", "b", "c"],
      initial: "a",
      transitions: { a: ["b", "c"], b: [], c: [] },
      timers: [
        { fromState: "a", afterMinutes: 60, effectId: "late" },
        { fromState: "b", afterMinutes: 1, effectId: "other-state" },
        { fromState: "a", afterMinutes: 30, toState: "b", effectId: "early" },
        { fromState: "a", afterMinutes: 30, toState: "c", effectId: "tie" },
      ],
    };
    const enteredAt = 1_000_000;
    expect(
      computeDueTimers(def, {
        currentState: "a",
        enteredAt,
        now: enteredAt + 30 * 60_000 - 1,
      }).map((timer) => timer.effectId),
    ).toEqual([]);
    const due30 = computeDueTimers(def, {
      currentState: "a",
      enteredAt,
      now: enteredAt + 30 * 60_000,
    });
    expect(due30.map((timer) => timer.effectId)).toEqual(["early", "tie"]);
    expect(
      due30.every((timer) => timer.dueAt === enteredAt + 30 * 60_000),
    ).toBe(true);
    const due60 = computeDueTimers(def, {
      currentState: "a",
      enteredAt,
      now: enteredAt + 120 * 60_000,
    });
    expect(due60.map((timer) => timer.effectId)).toEqual([
      "early",
      "tie",
      "late",
    ]);
    expect(due60.map((timer) => timer.dueAt)).toEqual([
      enteredAt + 30 * 60_000,
      enteredAt + 30 * 60_000,
      enteredAt + 60 * 60_000,
    ]);
    expect(
      computeDueTimers(def, {
        currentState: "c",
        enteredAt,
        now: enteredAt + 10 * D,
      }),
    ).toEqual([]);
    expect(
      computeDueTimers(
        { id: "none", states: ["x"], initial: "x", transitions: { x: [] } },
        { currentState: "x", enteredAt: 0, now: 1 },
      ),
    ).toEqual([]);
  });

  it("reachableStates, terminal/payment predicates handle cycles, unknown states and omitted arrays", () => {
    const cyclic: WorkflowDefinition = {
      id: "cycle",
      states: ["a", "b", "c", "d"],
      initial: "a",
      transitions: { a: ["c"], b: ["a"], c: ["b"], d: [] },
    };
    // Returned in definition order, not traversal order.
    expect(reachableStates(cyclic, "a")).toEqual(["a", "b", "c"]);
    expect(reachableStates(cyclic, "b")).toEqual(["a", "b", "c"]);
    expect(reachableStates(cyclic, "d")).toEqual(["d"]);
    expect(reachableStates(cyclic, "ghost")).toEqual([]);

    expect(isTerminalState(valid, "done")).toBe(true);
    expect(isTerminalState(valid, "new")).toBe(false);
    expect(isTerminalState(cyclic, "a")).toBe(false);
    expect(isPaymentState(valid, "done")).toBe(true);
    expect(isPaymentState(valid, "new")).toBe(false);
    expect(isPaymentState(cyclic, "a")).toBe(false);
  });
});

describe("fablab workflow preset completeness", () => {
  it("resolves known workflows and throws on unknown types without fallback", () => {
    expect(isKnownType("WORKSHOP")).toBe(true);
    expect(isKnownType("FABRICATION")).toBe(true);
    expect(isKnownType("workshop")).toBe(false);
    expect(isKnownType("GIG")).toBe(false);
    expect(getWorkflow("WORKSHOP")).toBe(WORKSHOP_WORKFLOW);
    expect(getWorkflow("FABRICATION")).toBe(FABRICATION_WORKFLOW);
    expect(WORKFLOWS).toEqual({
      WORKSHOP: WORKSHOP_WORKFLOW,
      FABRICATION: FABRICATION_WORKFLOW,
    });
    expect(() => getWorkflow("GIG")).toThrow("Unknown project type: GIG");
  });

  it("covers all statuses with labels and complete transition matrices", () => {
    const workflows: ReadonlyArray<ProjectWorkflow> = [
      WORKSHOP_WORKFLOW,
      FABRICATION_WORKFLOW,
    ];
    for (const workflow of workflows) {
      expect(Object.keys(workflow.transitions).sort()).toEqual(
        [...PROJECT_STATUSES].sort(),
      );
      for (const status of PROJECT_STATUSES) {
        const defaultLabel = DEFAULT_STATUS_LABELS[status];
        expect(defaultLabel.length).toBeGreaterThan(0);
        const label = getStatusLabel(workflow, status);
        expect(label).toBe(workflow.statusLabels[status] ?? defaultLabel);
        expect(label.length).toBeGreaterThan(0);
        for (const to of PROJECT_STATUSES) {
          const expected = (workflow.transitions[status] ?? []).includes(to);
          expect(
            isValidTransition(workflow, status, to),
            `${workflow.type} ${status}->${to}`,
          ).toBe(expected);
        }
        expect(
          isPayableStatus(workflow, status),
          `${workflow.type} payable ${status}`,
        ).toBe(workflow.payableStatuses.includes(status));
      }
      expect(workflow.steps.every((s) => PROJECT_STATUSES.includes(s))).toBe(
        true,
      );
      expect(
        workflow.payableStatuses.every((s) => PROJECT_STATUSES.includes(s)),
      ).toBe(true);
      // Every target in the graph is a known status.
      for (const targets of Object.values(workflow.transitions)) {
        expect(targets.every((s) => PROJECT_STATUSES.includes(s))).toBe(true);
      }
    }
    expect(WORKSHOP_WORKFLOW.type).toBe("WORKSHOP");
    expect(WORKSHOP_WORKFLOW.approvalRequiresMaker).toBe(false);
    expect(FABRICATION_WORKFLOW.type).toBe("FABRICATION");
    expect(FABRICATION_WORKFLOW.approvalRequiresMaker).toBe(true);
    expect(getStatusLabel(WORKSHOP_WORKFLOW, "approved")).toBe("Confirmed");
    expect(getStatusLabel(WORKSHOP_WORKFLOW, "paid")).toBe("Paid");
    expect(getStatusLabel(WORKSHOP_WORKFLOW, "completed")).toBe("Attended");
    expect(getStatusLabel(WORKSHOP_WORKFLOW, "pending")).toBe("Review");
    expect(getStatusLabel(FABRICATION_WORKFLOW, "approved")).toBe(
      "Fabrication",
    );
    expect(getStatusLabel(FABRICATION_WORKFLOW, "completed")).toBe("Payment");
    expect(getStatusLabel(FABRICATION_WORKFLOW, "paid")).toBe("Claim");
    expect(getStatusLabel(FABRICATION_WORKFLOW, "rejected")).toBe("Rejected");
    expect(isValidTransition(WORKSHOP_WORKFLOW, "claimed", "pending")).toBe(
      false,
    );
    expect(isValidTransition(FABRICATION_WORKFLOW, "claimed", "paid")).toBe(
      true,
    );
    expect(isPayableStatus(WORKSHOP_WORKFLOW, "pending")).toBe(false);
    expect(isPayableStatus(FABRICATION_WORKFLOW, "claimed")).toBe(true);
    const sparseWorkflow = {
      ...WORKSHOP_WORKFLOW,
      transitions: {
        ...WORKSHOP_WORKFLOW.transitions,
        pending: undefined as unknown as ReadonlyArray<ProjectStatus>,
      },
    };
    expect(isValidTransition(sparseWorkflow, "pending", "approved")).toBe(
      false,
    );
  });

  it("matches documented lifecycle edges for both presets", () => {
    const workshopEdges: Array<[ProjectStatus, ProjectStatus]> = [
      ["pending", "approved"],
      ["pending", "rejected"],
      ["pending", "cancelled"],
      ["approved", "pending"],
      ["approved", "completed"],
      ["approved", "paid"],
      ["approved", "cancelled"],
      ["paid", "completed"],
      ["completed", "approved"],
      ["completed", "paid"],
      ["rejected", "pending"],
      ["cancelled", "pending"],
    ];
    const fabricationEdges: Array<[ProjectStatus, ProjectStatus]> = [
      ["pending", "approved"],
      ["pending", "rejected"],
      ["pending", "cancelled"],
      ["approved", "pending"],
      ["approved", "completed"],
      ["approved", "cancelled"],
      ["completed", "approved"],
      ["completed", "paid"],
      ["paid", "completed"],
      ["paid", "claimed"],
      ["claimed", "paid"],
      ["rejected", "pending"],
      ["cancelled", "pending"],
    ];
    for (const status of PROJECT_STATUSES) {
      for (const to of PROJECT_STATUSES) {
        const workshopExpected = workshopEdges.some(
          ([from, target]) => from === status && target === to,
        );
        const fabricationExpected = fabricationEdges.some(
          ([from, target]) => from === status && target === to,
        );
        expect(isValidTransition(WORKSHOP_WORKFLOW, status, to)).toBe(
          workshopExpected,
        );
        expect(isValidTransition(FABRICATION_WORKFLOW, status, to)).toBe(
          fabricationExpected,
        );
      }
    }
  });
});

describe("schedule validation, day keys and offsets", () => {
  it("validates day keys including leap years and years 0000-0099", () => {
    expect(parseDayKeyWithOffset("2024-02-29", 0)).toBe(Date.UTC(2024, 1, 29));
    expect(parseDayKeyWithOffset("2000-02-29", 0)).toBe(Date.UTC(2000, 1, 29));
    expect(parseDayKeyWithOffset("0000-02-29", 0)).toBe(
      (() => {
        const d = new Date(0);
        d.setUTCHours(0, 0, 0, 0);
        d.setUTCFullYear(0, 1, 29);
        return d.getTime();
      })(),
    );
    expect(parseDayKeyWithOffset("0004-02-29", 0)).toBe(
      (() => {
        const d = new Date(0);
        d.setUTCHours(0, 0, 0, 0);
        d.setUTCFullYear(4, 1, 29);
        return d.getTime();
      })(),
    );
    expect(parseDayKeyWithOffset("0096-02-29", 0)).toBe(
      (() => {
        const d = new Date(0);
        d.setUTCHours(0, 0, 0, 0);
        d.setUTCFullYear(96, 1, 29);
        return d.getTime();
      })(),
    );
    expect(parseDayKeyWithOffset("0400-02-29", 0)).toBe(
      (() => {
        const d = new Date(0);
        d.setUTCHours(0, 0, 0, 0);
        d.setUTCFullYear(400, 1, 29);
        return d.getTime();
      })(),
    );
    expect(parseDayKeyWithOffset("2026-01-31", 0)).toBe(Date.UTC(2026, 0, 31));
    expect(parseDayKeyWithOffset("0099-12-31", 0)).toBe(
      (() => {
        const d = new Date(0);
        d.setUTCHours(0, 0, 0, 0);
        d.setUTCFullYear(99, 11, 31);
        return d.getTime();
      })(),
    );

    for (const invalid of [
      "2026-02-29",
      "2023-02-29",
      "1900-02-29",
      "2100-02-29",
      "0099-02-29",
      "0100-02-29",
      "2026-04-31",
      "2026-06-31",
      "2026-09-31",
      "2026-11-31",
      "2026-00-10",
      "2026-13-01",
      "2026-01-00",
      "2026-01-32",
      "2026-5-02",
      "2026-05-2",
      "20260502",
      "2026-05-02T00:00:00Z",
      " 2026-05-02",
      "2026/05/02",
      "",
    ]) {
      expectThrowsMessage(
        () => parseDayKeyWithOffset(invalid, 0),
        /Invalid day key/,
      );
    }
  });

  it("parseLabDayKey rejects invalid calendar dates and round-trips years 0000-0099", () => {
    for (const invalid of [
      "2026-02-30",
      "2026-13-01",
      "0099-02-29",
      "2026-02-29",
      "1900-02-29",
      "2026-04-31",
      "2026-00-10",
      "2026-01-32",
    ]) {
      expectThrowsMessage(() => parseLabDayKey(invalid), /Invalid lab day key/);
    }
    // Lab parsing is exactly the generic parser at the +480 offset.
    for (const valid of [
      "0000-02-29",
      "0004-02-29",
      "0099-12-31",
      "2024-02-29",
      "2026-05-02",
    ]) {
      expect(parseLabDayKey(valid)).toBe(parseDayKeyWithOffset(valid, 480));
      expect(labDayKey(parseLabDayKey(valid))).toBe(valid);
    }
  });

  it("rejects non-safe/fractional/NaN timestamps and out-of-range offsets", () => {
    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      MAX_DATE_MS + 1,
      -MAX_DATE_MS - 1,
    ]) {
      expectThrowsMessage(() => startOfDayWithOffset(bad), /safe-integer/);
      expectThrowsMessage(() => dayKeyWithOffset(bad), /safe-integer/);
      expectThrowsMessage(() => weekdayWithOffset(bad), /safe-integer/);
    }
    for (const badOffset of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      480.5,
      841,
      -841,
      Number.MAX_SAFE_INTEGER,
    ]) {
      expectThrowsMessage(
        () => parseDayKeyWithOffset("2026-05-02", badOffset),
        /offsetMinutes must be an integer in \[-840, 840\]/,
      );
      expectThrowsMessage(
        () => startOfDayWithOffset(0, badOffset),
        /offsetMinutes must be an integer in \[-840, 840\]/,
      );
      expectThrowsMessage(
        () => dayKeyWithOffset(0, badOffset),
        /offsetMinutes must be an integer in \[-840, 840\]/,
      );
      expectThrowsMessage(
        () => weekdayWithOffset(0, badOffset),
        /offsetMinutes must be an integer in \[-840, 840\]/,
      );
    }
    const base = parseDayKeyWithOffset("2026-05-02", 0);
    expect(parseDayKeyWithOffset("2026-05-02", 840)).toBe(base - 14 * H);
    expect(parseDayKeyWithOffset("2026-05-02", -840)).toBe(base + 14 * H);
    expect(DEFAULT_OFFSET_MINUTES).toBe(480);
    expect(dayKeyWithOffset(0, 0)).toBe("1970-01-01");
    expect(weekdayWithOffset(0, 0)).toBe(4);
    expect(startOfDayWithOffset(0, 0)).toBe(0);
    expect(startOfDayWithOffset(0, 480)).toBe(-8 * H);
    expect(dayKeyWithOffset(0, 480)).toBe("1970-01-01");
    // Shifting the maximum timestamp past the supported Date range throws.
    expectThrowsMessage(
      () => dayKeyWithOffset(MAX_DATE_MS, 480),
      /outside the supported Date range/,
    );
    expectThrowsMessage(
      () => weekdayWithOffset(MAX_DATE_MS, 480),
      /outside the supported Date range/,
    );
    // Positive offset at the minimum Date is also outside range after shift.
    expectThrowsMessage(
      () => dayKeyWithOffset(-MAX_DATE_MS, -480),
      /outside the supported Date range/,
    );
  });
});

describe("recurrence validation parity and expansion", () => {
  const validFirst = {
    firstStartTime: at("2026-05-02", 9),
    firstEndTime: at("2026-05-02", 10),
  };
  const zonedFirst = (() => {
    const start = wallTimeToEpoch(
      { year: 2026, month: 5, day: 2, hour: 9, minute: 0, second: 0 },
      "America/New_York",
    ).epochMs;
    return {
      firstStartTime: start,
      firstEndTime: start + H,
      timeZone: "America/New_York",
    };
  })();

  const invalidRules: Array<[string, unknown, RegExp]> = [
    ["null rule", null, /recurrence rule must be an object/],
    ["undefined freq", { interval: 1 }, /Unknown recurrence freq: undefined/],
    [
      "unknown freq",
      { freq: "quarterly", interval: 1 },
      /Unknown recurrence freq: quarterly/,
    ],
    ["zero interval", { freq: "daily", interval: 0 }, /interval/],
    ["negative interval", { freq: "daily", interval: -2 }, /interval/],
    ["fractional interval", { freq: "daily", interval: 1.5 }, /interval/],
    ["NaN interval", { freq: "daily", interval: Number.NaN }, /interval/],
    [
      "unsafe interval",
      { freq: "daily", interval: Number.MAX_SAFE_INTEGER + 1 },
      /interval/,
    ],
    [
      "zero count",
      { freq: "daily", interval: 1, count: 0 },
      /count must be a positive integer/,
    ],
    [
      "fractional count",
      { freq: "daily", interval: 1, count: 2.5 },
      /count must be a positive integer/,
    ],
    [
      "NaN until",
      { freq: "daily", interval: 1, until: Number.NaN },
      /until must be a finite safe-integer timestamp/,
    ],
    [
      "infinite until",
      { freq: "daily", interval: 1, until: Number.POSITIVE_INFINITY },
      /until must be a finite safe-integer timestamp/,
    ],
    [
      "fractional until",
      { freq: "daily", interval: 1, until: 1.5 },
      /until must be a finite safe-integer timestamp/,
    ],
    [
      "unsafe until",
      { freq: "daily", interval: 1, until: Number.MAX_SAFE_INTEGER + 1 },
      /until must be a finite safe-integer timestamp/,
    ],
    [
      "out-of-Date-range until",
      { freq: "daily", interval: 1, until: MAX_DATE_MS + 1 },
      /until must be a finite safe-integer timestamp/,
    ],
    [
      "non-array exdates",
      {
        freq: "daily",
        interval: 1,
        exdates: "2026-05-02",
      },
      /exdates must be an array of timestamps/,
    ],
    [
      "invalid exdate",
      { freq: "daily", interval: 1, exdates: [Number.NaN] },
      /exdates must contain safe-integer timestamps/,
    ],
    [
      "weekly missing byWeekday",
      { freq: "weekly", interval: 1 },
      /byWeekday must not be empty/,
    ],
    [
      "weekly empty byWeekday",
      { freq: "weekly", interval: 1, byWeekday: [] },
      /byWeekday must not be empty/,
    ],
    [
      "weekly out-of-range weekday",
      { freq: "weekly", interval: 1, byWeekday: [7] },
      /byWeekday values must be 0\.\.6, got 7/,
    ],
    [
      "weekly negative weekday",
      { freq: "weekly", interval: 1, byWeekday: [-1] },
      /byWeekday values must be 0\.\.6, got -1/,
    ],
    [
      "weekly fractional weekday",
      { freq: "weekly", interval: 1, byWeekday: [1.5] },
      /byWeekday values must be 0\.\.6, got 1\.5/,
    ],
    [
      "weekly duplicate weekday",
      { freq: "weekly", interval: 1, byWeekday: [1, 1] },
      /byWeekday has duplicates/,
    ],
    [
      "monthly non-array byMonthDay",
      { freq: "monthly", interval: 1, byMonthDay: 5 },
      /byMonthDay must be an array/,
    ],
    [
      "monthly empty byMonthDay",
      { freq: "monthly", interval: 1, byMonthDay: [] },
      /byMonthDay must not be empty/,
    ],
    [
      "monthly zero byMonthDay",
      { freq: "monthly", interval: 1, byMonthDay: [0] },
      /byMonthDay values must be in \[-31\.\.-1\] or \[1\.\.31\], got 0/,
    ],
    [
      "monthly out-of-range byMonthDay",
      { freq: "monthly", interval: 1, byMonthDay: [32] },
      /byMonthDay values must be in \[-31\.\.-1\] or \[1\.\.31\], got 32/,
    ],
    [
      "monthly negative out-of-range byMonthDay",
      { freq: "monthly", interval: 1, byMonthDay: [-32] },
      /byMonthDay values must be in \[-31\.\.-1\] or \[1\.\.31\], got -32/,
    ],
    [
      "monthly duplicate byMonthDay",
      { freq: "monthly", interval: 1, byMonthDay: [1, 1] },
      /byMonthDay has duplicates/,
    ],
    [
      "monthly non-array ordinals",
      {
        freq: "monthly",
        interval: 1,
        byMonthDay: [1],
        byWeekdayOrdinal: { weekday: 1, ordinal: 1 },
      },
      /byWeekdayOrdinal must be an array/,
    ],
    [
      "ordinal bad weekday",
      {
        freq: "monthly",
        interval: 1,
        byMonthDay: [],
        byWeekdayOrdinal: [{ weekday: 7, ordinal: 1 }],
      },
      /byWeekdayOrdinal weekday must be 0\.\.6, got 7/,
    ],
    [
      "ordinal zero",
      {
        freq: "monthly",
        interval: 1,
        byMonthDay: [],
        byWeekdayOrdinal: [{ weekday: 1, ordinal: 0 }],
      },
      /byWeekdayOrdinal ordinal must be in \[-5\.\.-1\] or \[1\.\.5\], got 0/,
    ],
    [
      "ordinal out-of-range",
      {
        freq: "monthly",
        interval: 1,
        byMonthDay: [],
        byWeekdayOrdinal: [{ weekday: 1, ordinal: 6 }],
      },
      /byWeekdayOrdinal ordinal must be in \[-5\.\.-1\] or \[1\.\.5\], got 6/,
    ],
    [
      "ordinal duplicate pair",
      {
        freq: "monthly",
        interval: 1,
        byMonthDay: [],
        byWeekdayOrdinal: [
          { weekday: 1, ordinal: 1 },
          { weekday: 1, ordinal: 1 },
        ],
      },
      /byWeekdayOrdinal has duplicates/,
    ],
    [
      "yearly empty byMonth",
      { freq: "yearly", interval: 1, byMonth: [], byMonthDay: [1] },
      /byMonth must not be empty/,
    ],
    [
      "yearly non-array byMonth",
      { freq: "yearly", interval: 1, byMonth: 5, byMonthDay: [1] },
      /byMonth must not be empty/,
    ],
    [
      "yearly bad byMonth",
      { freq: "yearly", interval: 1, byMonth: [13], byMonthDay: [1] },
      /byMonth values must be 1\.\.12, got 13/,
    ],
    [
      "yearly duplicate byMonth",
      { freq: "yearly", interval: 1, byMonth: [1, 1], byMonthDay: [1] },
      /byMonth has duplicates/,
    ],
    [
      "yearly missing byMonthDay",
      { freq: "yearly", interval: 1, byMonth: [1] },
      /byMonthDay must be an array/,
    ],
    [
      "yearly empty byMonthDay",
      { freq: "yearly", interval: 1, byMonthDay: [] },
      /byMonthDay must not be empty/,
    ],
  ];

  it("validates every malformed recurrence rule identically in both kernels", () => {
    for (const [name, rule, pattern] of invalidRules) {
      expectThrowsMessage(
        () => validateRecurrenceRule(rule as RecurrenceRule),
        pattern,
      );
      expectThrowsMessage(
        () =>
          expandRecurrence({
            ...validFirst,
            rule: rule as RecurrenceRule,
          }),
        pattern,
      );
      expectThrowsMessage(
        () =>
          expandRecurrenceZoned({
            ...zonedFirst,
            rule: rule as RecurrenceRule,
          }),
        pattern,
      );
      void name;
    }
    // Empty byMonthDay is allowed when a weekday ordinal is supplied.
    expect(() =>
      validateRecurrenceRule({
        freq: "monthly",
        interval: 1,
        byMonthDay: [],
        byWeekdayOrdinal: [{ weekday: 2, ordinal: -1 }],
      }),
    ).not.toThrow();
    expect(() =>
      validateRecurrenceRule({
        freq: "yearly",
        interval: 1,
        byMonth: [1, 12],
        byMonthDay: [1, -1],
      }),
    ).not.toThrow();
    expect(() =>
      validateRecurrenceRule({
        freq: "daily",
        interval: 2,
        count: 1,
        until: MAX_DATE_MS,
        exdates: [-MAX_DATE_MS, MAX_DATE_MS],
      }),
    ).not.toThrow();
  });

  it("validates expansion arguments and range boundaries", () => {
    const rule: RecurrenceRule = { freq: "daily", interval: 1, count: 2 };
    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      MAX_DATE_MS + 1,
    ]) {
      expectThrowsMessage(
        () =>
          expandRecurrence({
            ...validFirst,
            firstStartTime: bad,
            rule,
          }),
        /firstStartTime must be a safe-integer epoch-ms timestamp/,
      );
      expectThrowsMessage(
        () =>
          expandRecurrence({
            ...validFirst,
            firstEndTime: bad,
            rule,
          }),
        /firstEndTime must be a safe-integer epoch-ms timestamp/,
      );
      expectThrowsMessage(
        () =>
          expandRecurrence({
            ...validFirst,
            rule,
            rangeStart: bad,
          }),
        /rangeStart must be a safe-integer epoch-ms timestamp/,
      );
      expectThrowsMessage(
        () =>
          expandRecurrence({
            ...validFirst,
            rule,
            rangeEndExclusive: bad,
          }),
        /rangeEndExclusive must be a safe-integer epoch-ms timestamp/,
      );
      expectThrowsMessage(
        () =>
          expandRecurrence({
            ...validFirst,
            rule,
            offsetMinutes: bad as number,
          }),
        /offsetMinutes|safe-integer/,
      );
    }
    expectThrowsMessage(
      () =>
        expandRecurrence({
          ...validFirst,
          rule,
          rangeStart: at("2026-05-05", 0),
          rangeEndExclusive: at("2026-05-05", 0),
        }),
      /rangeStart must be before rangeEndExclusive/,
    );
    expectThrowsMessage(
      () =>
        expandRecurrence({
          firstStartTime: at("2026-05-02", 10),
          firstEndTime: at("2026-05-02", 9),
          rule,
        }),
      /first window must satisfy start < end/,
    );
    for (const badMax of [0, -1, 1.5, Number.NaN]) {
      expectThrowsMessage(
        () =>
          expandRecurrence({
            ...validFirst,
            rule,
            maxOccurrences: badMax,
          }),
        /maxOccurrences must be a positive integer/,
      );
    }
    expectThrowsMessage(
      () =>
        expandRecurrence({
          ...validFirst,
          rule: { freq: "daily", interval: 1, count: 3 },
          maxOccurrences: 2,
        }),
      /Recurrence exceeds maxOccurrences \(2\)/,
    );
    expectThrowsMessage(
      () =>
        expandRecurrence({
          ...validFirst,
          offsetMinutes: 900,
          rule,
        }),
      /offsetMinutes/,
    );
    // Range filter uses half-open interval and inclusive end overlap.
    const ranged = expandRecurrence({
      firstStartTime: at("2026-05-02", 9),
      firstEndTime: at("2026-05-02", 10),
      rule: { freq: "daily", interval: 1, until: at("2026-05-05", 9) },
      rangeStart: at("2026-05-03", 10),
      rangeEndExclusive: at("2026-05-05", 0),
    });
    expect(ranged.map((o) => dayKeyWithOffset(o.startTime))).toEqual([
      "2026-05-04",
    ]);
  });

  it("expands weekly/monthly/yearly rules, month-end, leap-day and last weekday", () => {
    const weekly = expandRecurrence({
      firstStartTime: at("2026-05-07", 9),
      firstEndTime: at("2026-05-07", 10),
      rule: {
        freq: "weekly",
        interval: 2,
        byWeekday: [1, 4],
        count: 3,
      },
    });
    expect(weekly.map((o) => dayKeyWithOffset(o.startTime))).toEqual([
      "2026-05-07",
      "2026-05-18",
      "2026-05-21",
    ]);

    const monthEnd = expandRecurrence({
      firstStartTime: at("2026-01-31", 9),
      firstEndTime: at("2026-01-31", 10),
      rule: { freq: "monthly", interval: 1, byMonthDay: [-1], count: 4 },
    });
    expect(monthEnd.map((o) => dayKeyWithOffset(o.startTime))).toEqual([
      "2026-01-31",
      "2026-02-28",
      "2026-03-31",
      "2026-04-30",
    ]);

    const leap = expandRecurrence({
      firstStartTime: at("2028-02-29", 9),
      firstEndTime: at("2028-02-29", 10),
      rule: {
        freq: "yearly",
        interval: 4,
        byMonth: [2],
        byMonthDay: [29],
        count: 2,
      },
    });
    expect(leap.map((o) => dayKeyWithOffset(o.startTime))).toEqual([
      "2028-02-29",
      "2032-02-29",
    ]);

    const lastFriday = expandRecurrence({
      firstStartTime: at("2026-01-30", 9),
      firstEndTime: at("2026-01-30", 10),
      rule: {
        freq: "monthly",
        interval: 1,
        byMonthDay: [],
        byWeekdayOrdinal: [{ weekday: 5, ordinal: -1 }],
        count: 3,
      },
    });
    expect(lastFriday.map((o) => dayKeyWithOffset(o.startTime))).toEqual([
      "2026-01-30",
      "2026-02-27",
      "2026-03-27",
    ]);

    const exdated = expandRecurrence({
      firstStartTime: at("2026-05-02", 9),
      firstEndTime: at("2026-05-02", 10),
      rule: {
        freq: "daily",
        interval: 1,
        count: 3,
        exdates: [at("2026-05-04", 9)],
      },
    });
    expect(exdated.map((o) => dayKeyWithOffset(o.startTime))).toEqual([
      "2026-05-02",
      "2026-05-03",
    ]);

    // until terminates the loop after the inclusive end; weekly skips days
    // earlier in the first week; rangeEnd mid-day filters late starts.
    const until = expandRecurrence({
      firstStartTime: at("2026-05-02", 9),
      firstEndTime: at("2026-05-02", 10),
      rule: { freq: "daily", interval: 1, until: at("2026-05-04", 9) },
    });
    expect(until.map((o) => dayKeyWithOffset(o.startTime))).toEqual([
      "2026-05-02",
      "2026-05-03",
      "2026-05-04",
    ]);
    const weeklySkip = expandRecurrence({
      firstStartTime: at("2026-05-07", 9),
      firstEndTime: at("2026-05-07", 10),
      rule: {
        freq: "weekly",
        interval: 1,
        byWeekday: [1, 4],
        count: 2,
      },
    });
    expect(weeklySkip.map((o) => dayKeyWithOffset(o.startTime))).toEqual([
      "2026-05-07",
      "2026-05-11",
    ]);
    const midDayRange = expandRecurrence({
      firstStartTime: at("2026-05-02", 9),
      firstEndTime: at("2026-05-02", 10),
      rule: { freq: "daily", interval: 1 },
      rangeEndExclusive: at("2026-05-05", 5),
    });
    expect(midDayRange.map((o) => dayKeyWithOffset(o.startTime))).toEqual([
      "2026-05-02",
      "2026-05-03",
      "2026-05-04",
    ]);
    expectThrowsMessage(
      () =>
        expandRecurrence({
          firstStartTime: at("2028-02-29", 9),
          firstEndTime: at("2028-02-29", 10),
          rule: { freq: "yearly", interval: 4, byMonth: [2], byMonthDay: [29] },
        }),
      /horizon/,
    );
  });
});

describe("schedule opening hours, blackouts, buffers and availability", () => {
  const satHours: OpeningHours = {
    6: { openMinute: 9 * 60, closeMinute: 17 * 60 },
  };

  it("validates opening hours shapes and window fields", () => {
    expect(() => validateOpeningHours(null as unknown as OpeningHours)).toThrow(
      /openingHours must be an object keyed by weekday 0\.\.6/,
    );
    expect(() => validateOpeningHours([] as unknown as OpeningHours)).toThrow(
      /openingHours must be an object keyed by weekday 0\.\.6/,
    );
    for (const key of ["7", "01", "-1", "x", "10"]) {
      expectThrowsMessage(
        () =>
          validateOpeningHours({
            [key]: { openMinute: 0, closeMinute: 60 },
          } as unknown as OpeningHours),
        /Invalid opening-hours weekday key/,
      );
    }
    expect(() =>
      validateOpeningHours({
        0: null,
        1: [
          { openMinute: 0, closeMinute: 60 },
          { openMinute: 120, closeMinute: 180 },
        ],
        2: [],
        6: undefined,
      }),
    ).not.toThrow();
    for (const badWindow of [
      "x",
      { openMinute: -1, closeMinute: 60 },
      { openMinute: 1440, closeMinute: 60 },
      { openMinute: 0, closeMinute: -1 },
      { openMinute: 0, closeMinute: 1441 },
      { openMinute: 1.5, closeMinute: 60 },
      { openMinute: 0, closeMinute: 60.5 },
      { openMinute: Number.NaN, closeMinute: 60 },
    ]) {
      expect(() =>
        validateOpeningHours({
          1: badWindow as unknown as {
            openMinute: number;
            closeMinute: number;
          },
        }),
      ).toThrow(/Invalid opening window/);
    }
  });

  it("handles cross-midnight, closeMinute 0, previous-day spillover and multi-day windows", () => {
    const crossMidnight: OpeningHours = {
      // Monday 22:00 -> Tuesday 02:00
      1: { openMinute: 22 * 60, closeMinute: 2 * 60 },
      // Wednesday 00:00 -> 00:00 means full 24h day.
      3: { openMinute: 0, closeMinute: 0 },
      // Friday 22:00 -> 24:00
      5: { openMinute: 22 * 60, closeMinute: 0 },
    };
    expect(
      windowWithinOpeningHours(
        {
          startTime: at("2026-05-05", 1),
          endTime: at("2026-05-05", 2),
        },
        crossMidnight,
      ),
    ).toBe(true);
    expect(
      windowWithinOpeningHours(
        {
          startTime: at("2026-05-04", 22),
          endTime: at("2026-05-05", 1),
        },
        crossMidnight,
      ),
    ).toBe(true);
    expect(
      windowWithinOpeningHours(
        {
          startTime: at("2026-05-05", 0),
          endTime: at("2026-05-05", 3),
        },
        crossMidnight,
      ),
    ).toBe(false);
    // Wednesday full day.
    expect(
      windowWithinOpeningHours(
        {
          startTime: at("2026-05-06", 0),
          endTime: at("2026-05-07", 0),
        },
        crossMidnight,
      ),
    ).toBe(true);
    expect(
      windowWithinOpeningHours(
        {
          startTime: at("2026-05-06", 23),
          endTime: at("2026-05-07", 1),
        },
        crossMidnight,
      ),
    ).toBe(false);
    // Friday 22:00 -> 24:00.
    expect(
      windowWithinOpeningHours(
        {
          startTime: at("2026-05-08", 23),
          endTime: at("2026-05-09", 0),
        },
        crossMidnight,
      ),
    ).toBe(true);
    expect(
      windowWithinOpeningHours(
        {
          startTime: at("2026-05-08", 23),
          endTime: at("2026-05-09", 1),
        },
        crossMidnight,
      ),
    ).toBe(false);
    // Split shift exact boundaries.
    const split: OpeningHours = {
      1: [
        { openMinute: 9 * 60, closeMinute: 12 * 60 },
        { openMinute: 13 * 60, closeMinute: 17 * 60 },
      ],
    };
    expect(
      windowWithinOpeningHours(
        {
          startTime: at("2026-05-04", 9),
          endTime: at("2026-05-04", 12),
        },
        split,
      ),
    ).toBe(true);
    expect(
      windowWithinOpeningHours(
        {
          startTime: at("2026-05-04", 9),
          endTime: at("2026-05-04", 12) + 1,
        },
        split,
      ),
    ).toBe(false);
  });

  it("returns false/throws for invalid windows, offsets and excessive spans", () => {
    expect(
      windowWithinOpeningHours({ startTime: 10, endTime: 10 }, satHours),
    ).toBe(false);
    expect(
      windowWithinOpeningHours(
        { startTime: Number.NaN, endTime: 10 },
        satHours,
      ),
    ).toBe(false);
    expectThrowsMessage(
      () =>
        windowWithinOpeningHours(
          { startTime: at("2026-05-02", 10), endTime: at("2026-05-02", 11) },
          satHours,
          900,
        ),
      /offsetMinutes/,
    );
    expectThrowsMessage(
      () =>
        windowWithinOpeningHours(
          { startTime: at("2026-05-02", 10), endTime: at("2026-05-02", 11) },
          null as unknown as OpeningHours,
        ),
      /openingHours/,
    );
    // More than 20,000 days span is rejected up-front.
    expect(
      windowWithinOpeningHours({ startTime: 0, endTime: 20_001 * D }, satHours),
    ).toBe(false);
  });

  it("blackout overlap enforces validation and half-open day boundaries", () => {
    expect(
      hasBlackoutOverlap({ startTime: Number.NaN, endTime: 10 }, [
        "2026-05-03",
      ]),
    ).toBe(false);
    expect(
      hasBlackoutOverlap({ startTime: 0, endTime: 1.5 }, ["2026-05-03"], 0),
    ).toBe(false);
    expectThrowsMessage(
      () =>
        hasBlackoutOverlap(
          { startTime: at("2026-05-02", 10), endTime: at("2026-05-02", 11) },
          ["2026-05-02"],
          900,
        ),
      /offsetMinutes/,
    );
    expectThrowsMessage(
      () =>
        hasBlackoutOverlap(
          { startTime: at("2026-05-02", 10), endTime: at("2026-05-02", 11) },
          [123 as unknown as string],
        ),
      /blackoutDayKeys must be date strings/,
    );
    expectThrowsMessage(
      () =>
        hasBlackoutOverlap(
          { startTime: at("2026-05-02", 10), endTime: at("2026-05-02", 11) },
          ["2026-02-30"],
        ),
      /Invalid day key/,
    );
    expect(
      hasBlackoutOverlap(
        { startTime: at("2026-05-02", 10), endTime: at("2026-05-02", 11) },
        [],
      ),
    ).toBe(false);
    expect(
      hasBlackoutOverlap(
        { startTime: at("2026-05-02", 10), endTime: at("2026-05-03", 0) },
        ["2026-05-03"],
      ),
    ).toBe(false);
    expect(
      hasBlackoutOverlap(
        {
          startTime: at("2026-05-02", 10),
          endTime: at("2026-05-03", 0) + 1,
        },
        ["2026-05-03"],
      ),
    ).toBe(true);
    expect(
      hasBlackoutOverlap(
        { startTime: at("2026-05-02", 10), endTime: at("2026-05-04", 10) },
        ["2026-05-03", "2026-05-04"],
        0,
      ),
    ).toBe(true);
    // Regression: the old 3660-day iteration cap missed blackouts beyond it
    // in longer windows; overlap must be span-independent.
    const longStart = at("2026-01-01", 0);
    const longEnd = longStart + 4000 * D;
    expect(
      hasBlackoutOverlap({ startTime: longStart, endTime: longEnd }, [
        labDayKey(longStart + 3800 * D),
      ]),
    ).toBe(true);
    expect(
      hasBlackoutOverlap({ startTime: longStart, endTime: longEnd }, [
        labDayKey(longStart + 4000 * D),
      ]),
    ).toBe(false); // window ends at that day's lab midnight (half-open)
    expect(
      hasBlackoutOverlap({ startTime: longStart, endTime: longEnd + 1 }, [
        labDayKey(longStart + 4000 * D),
      ]),
    ).toBe(true);
  });

  it("bufferedWindow validates minutes/windows and catches timestamp overflow", () => {
    const window = {
      startTime: at("2026-05-02", 10),
      endTime: at("2026-05-02", 11),
    };
    expect(bufferedWindow(window, 0)).toEqual(window);
    expect(bufferedWindow(window, 15)).toEqual({
      startTime: window.startTime - 15 * 60_000,
      endTime: window.endTime + 15 * 60_000,
    });
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expectThrowsMessage(
        () => bufferedWindow(window, bad),
        /bufferMinutes must be a non-negative integer/,
      );
    }
    expectThrowsMessage(
      () => bufferedWindow({ startTime: 10, endTime: 10 }, 5),
      /valid half-open interval/,
    );
    expectThrowsMessage(
      () =>
        bufferedWindow(
          { startTime: -MAX_DATE_MS, endTime: -MAX_DATE_MS + 60_000 },
          60 * 24 * 365 * 400,
        ),
      /safe-integer epoch-ms timestamp within Date range/,
    );
  });

  it("checkWindowAvailability combines all reasons in deterministic order", () => {
    const candidate = {
      startTime: at("2026-05-03", 10),
      endTime: at("2026-05-03", 11),
    };
    expect(
      checkWindowAvailability({
        candidate,
        existing: [],
        openingHours: satHours,
        availableDays: [6],
        blackoutDayKeys: ["2026-05-03"],
      }),
    ).toEqual({
      available: false,
      reasons: ["weekday-not-allowed", "blackout", "outside-opening-hours"],
    });
    expect(
      checkWindowAvailability({
        candidate: { startTime: 1, endTime: 1 },
        existing: [],
        openingHours: satHours,
        availableDays: [6],
        blackoutDayKeys: ["2026-05-03"],
      }),
    ).toEqual({ available: false, reasons: ["invalid-window"] });
    expect(
      checkWindowAvailability({
        candidate,
        existing: [
          { startTime: at("2026-05-03", 10), endTime: at("2026-05-03", 11) },
        ],
        openingHours: satHours,
        availableDays: [6],
        blackoutDayKeys: ["2026-05-03"],
      }).reasons,
    ).toEqual([
      "weekday-not-allowed",
      "blackout",
      "outside-opening-hours",
      "overlap",
    ]);
    // Empty availableDays means every weekday is allowed; touching windows
    // and zero buffers do not overlap.
    expect(
      checkWindowAvailability({
        candidate,
        existing: [
          { startTime: at("2026-05-03", 9), endTime: at("2026-05-03", 10) },
          { startTime: at("2026-05-03", 11), endTime: at("2026-05-03", 12) },
        ],
        availableDays: [],
        bufferMinutes: 0,
      }),
    ).toEqual({ available: true, reasons: [] });
    expect(
      checkWindowAvailability({
        candidate,
        existing: [],
        bufferMinutes: 15,
        availableDays: [0],
      }).available,
    ).toBe(true);
    // Existing window beyond half-open end time only overlaps with buffer.
    expect(
      checkWindowAvailability({
        candidate,
        existing: [
          {
            startTime: at("2026-05-03", 11) + 10 * 60_000,
            endTime: at("2026-05-03", 12),
          },
        ],
        bufferMinutes: 0,
      }).available,
    ).toBe(true);
    expect(
      checkWindowAvailability({
        candidate,
        existing: [
          {
            startTime: at("2026-05-03", 11) + 10 * 60_000,
            endTime: at("2026-05-03", 12),
          },
        ],
        bufferMinutes: 15,
      }).reasons,
    ).toEqual(["overlap"]);
    for (const badArgs of [
      { offsetMinutes: 901 },
      { bufferMinutes: -1 },
      { availableDays: [1.5] },
      { availableDays: [7] },
      { openingHours: { 7: { openMinute: 0, closeMinute: 10 } } },
      { existing: [{ startTime: 10, endTime: 5 }] },
    ]) {
      expect(() =>
        checkWindowAvailability({ candidate, existing: [], ...badArgs }),
      ).toThrow();
    }
  });

  it("evaluateBookingWindow covers every reason and exact boundary", () => {
    const candidate = {
      startTime: at("2026-05-10", 9),
      endTime: at("2026-05-10", 10),
    };
    const now = at("2026-05-09", 9);
    expect(
      evaluateBookingWindow({
        candidate,
        now,
        registrationOpensAt: now,
        registrationClosesAt: now,
        minAdvanceMinutes: 1440,
        maxAdvanceMinutes: 1440,
        minDurationMinutes: 60,
        maxDurationMinutes: 60,
      }),
    ).toEqual({ allowed: true, reasons: [] });

    expect(
      evaluateBookingWindow({
        candidate,
        now,
        registrationOpensAt: now + 1,
        registrationClosesAt: now - 1,
        minAdvanceMinutes: 1441,
        maxAdvanceMinutes: 1439,
        minDurationMinutes: 61,
        maxDurationMinutes: 59,
      }),
    ).toEqual({
      allowed: false,
      reasons: [
        "registration-not-open",
        "registration-closed",
        "too-soon",
        "too-far-ahead",
        "too-short",
        "too-long",
      ],
    });
    expect(
      evaluateBookingWindow({
        candidate: { startTime: 10, endTime: 10 },
        now,
      }),
    ).toEqual({ allowed: false, reasons: ["invalid-window"] });
    for (const [field, value] of [
      ["minAdvanceMinutes", Number.NaN],
      ["maxAdvanceMinutes", -1],
      ["minDurationMinutes", Number.POSITIVE_INFINITY],
      ["maxDurationMinutes", -0.5],
    ] as const) {
      expect(() =>
        evaluateBookingWindow({
          candidate,
          now,
          [field]: value,
        }),
      ).toThrow(new RegExp(`${field} must be a non-negative finite number`));
    }
    for (const field of [
      "registrationOpensAt",
      "registrationClosesAt",
    ] as const) {
      expectThrowsMessage(
        () =>
          evaluateBookingWindow({
            candidate,
            now,
            [field]: Number.NaN,
          }),
        new RegExp(`${field} must be a safe-integer`),
      );
    }
    expectThrowsMessage(
      () =>
        evaluateBookingWindow({
          candidate,
          now: Number.NaN,
        }),
      /now must be a safe-integer/,
    );
  });

  it("applyOccurrenceOverrides validates inputs, ignores unknown originals and sorts", () => {
    const windows: TimeWindow[] = [
      { startTime: at("2026-05-02", 9), endTime: at("2026-05-02", 10) },
      { startTime: at("2026-05-03", 9), endTime: at("2026-05-03", 10) },
    ];
    expectThrowsMessage(
      () => applyOccurrenceOverrides([{ startTime: 5, endTime: 5 }], []),
      /windows must satisfy start < end/,
    );
    expectThrowsMessage(
      () =>
        applyOccurrenceOverrides(windows, [
          { originalStartTime: Number.NaN, replacement: null },
        ]),
      /originalStartTime must be a safe-integer epoch-ms timestamp/,
    );
    expectThrowsMessage(
      () =>
        applyOccurrenceOverrides(windows, [
          { originalStartTime: windows[0]?.startTime ?? 0, replacement: null },
          { originalStartTime: windows[0]?.startTime ?? 0, replacement: null },
        ]),
      /duplicate override/,
    );
    expectThrowsMessage(
      () =>
        applyOccurrenceOverrides(windows, [
          {
            originalStartTime: windows[0]?.startTime ?? 0,
            replacement: { startTime: 10, endTime: 5 },
          },
        ]),
      /must satisfy start < end/,
    );
    const out = applyOccurrenceOverrides(windows, [
      {
        originalStartTime: windows[0]?.startTime ?? 0,
        replacement: null,
      },
      {
        originalStartTime: at("2026-05-05", 9),
        replacement: null,
      },
      {
        originalStartTime: windows[1]?.startTime ?? 0,
        replacement: {
          startTime: at("2026-05-02", 12),
          endTime: at("2026-05-02", 13),
        },
      },
    ]);
    expect(out).toEqual([
      { startTime: at("2026-05-02", 12), endTime: at("2026-05-02", 13) },
    ]);
    expectThrowsMessage(
      () =>
        applyOccurrenceOverrides(windows, [
          {
            originalStartTime: windows[0]?.startTime ?? 0,
            replacement: {
              startTime: windows[1]?.startTime ?? 0,
              endTime: (windows[1]?.startTime ?? 0) + H,
            },
          },
        ]),
      /duplicate occurrence start after overrides/,
    );
  });

  it("findEarliestSlot validates arguments and returns null on unsatisfiable ranges", () => {
    const base = {
      earliestStart: at("2026-05-04", 9),
      latestEnd: at("2026-05-04", 17),
      durationMs: H,
      existing: [],
    };
    for (const badDuration of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expectThrowsMessage(
        () => findEarliestSlot({ ...base, durationMs: badDuration }),
        /durationMs must be a positive safe integer/,
      );
    }
    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1.5,
      MAX_DATE_MS + 1,
    ]) {
      expectThrowsMessage(
        () => findEarliestSlot({ ...base, earliestStart: bad }),
        /earliestStart must be a safe-integer epoch-ms timestamp/,
      );
      expectThrowsMessage(
        () => findEarliestSlot({ ...base, latestEnd: bad }),
        /latestEnd must be a safe-integer epoch-ms timestamp/,
      );
    }
    expectThrowsMessage(
      () => findEarliestSlot({ ...base, offsetMinutes: 841 }),
      /offsetMinutes/,
    );
    expectThrowsMessage(
      () => findEarliestSlot({ ...base, bufferMinutes: -1 }),
      /bufferMinutes/,
    );
    expectThrowsMessage(
      () => findEarliestSlot({ ...base, capacityQuantity: -1 }),
      /capacityQuantity must be a non-negative safe integer/,
    );
    expectThrowsMessage(
      () => findEarliestSlot({ ...base, capacityQuantity: 1.5 }),
      /capacityQuantity must be a non-negative safe integer/,
    );
    expectThrowsMessage(
      () =>
        findEarliestSlot({
          ...base,
          existing: [{ startTime: 10, endTime: 5 }],
        }),
      /quantified windows must satisfy start < end/,
    );
    expectThrowsMessage(
      () =>
        findEarliestSlot({
          ...base,
          quantifiedExisting: [
            {
              startTime: base.earliestStart,
              endTime: base.earliestStart + H,
              quantity: -1,
            },
          ],
        }),
      /quantity must be a non-negative safe integer/,
    );
    expectThrowsMessage(
      () => findEarliestSlot({ ...base, availableDays: [7] }),
      /availableDays values must be 0\.\.6/,
    );
    expectThrowsMessage(
      () =>
        findEarliestSlot({
          ...base,
          blackoutDayKeys: [1 as unknown as string],
        }),
      /blackoutDayKeys must be date strings/,
    );
    expectThrowsMessage(
      () => findEarliestSlot({ ...base, blackoutDayKeys: ["2026-02-30"] }),
      /Invalid day key/,
    );
    expectThrowsMessage(
      () =>
        findEarliestSlot({
          ...base,
          openingHours: {
            7: { openMinute: 0, closeMinute: 10 },
          } as unknown as OpeningHours,
        }),
      /weekday/,
    );
    expect(
      findEarliestSlot({ ...base, latestEnd: base.earliestStart }),
    ).toBeNull();
    expect(
      findEarliestSlot({ ...base, latestEnd: base.earliestStart - 1 }),
    ).toBeNull();
    // Closed opening hours and openings shorter than the requested duration.
    expect(findEarliestSlot({ ...base, openingHours: {} })).toBeNull();
    expect(
      findEarliestSlot({
        ...base,
        openingHours: {
          1: { openMinute: 9 * 60, closeMinute: 10 * 60 },
        },
        durationMs: 2 * H,
      }),
    ).toBeNull();
  });

  it("findEarliestSlot exact boundaries, buffers, blackout/weekday/opening jumps and capacity", () => {
    const hours: OpeningHours = {
      1: { openMinute: 9 * 60, closeMinute: 17 * 60 },
      2: { openMinute: 9 * 60, closeMinute: 17 * 60 },
    };
    const monday = at("2026-05-04", 9);
    // Exact opening start and exact closing end.
    expect(
      findEarliestSlot({
        earliestStart: monday,
        latestEnd: monday + 8 * H,
        durationMs: 8 * H,
        existing: [],
        openingHours: hours,
      }),
    ).toEqual({ startTime: monday, endTime: monday + 8 * H });
    // Existing window ending at candidate start does not block; candidate
    // ending at existing start does not block either.
    expect(
      findEarliestSlot({
        earliestStart: monday,
        latestEnd: monday + 10 * H,
        durationMs: H,
        existing: [
          { startTime: monday - H, endTime: monday },
          { startTime: monday + H, endTime: monday + 2 * H },
        ],
        openingHours: hours,
      }),
    ).toEqual({ startTime: monday, endTime: monday + H });
    // Existing window blocking start jumps to its end.
    expect(
      findEarliestSlot({
        earliestStart: monday,
        latestEnd: monday + 4 * H,
        durationMs: H,
        existing: [{ startTime: monday, endTime: monday + 2 * H }],
      }),
    ).toEqual({
      startTime: monday + 2 * H,
      endTime: monday + 3 * H,
    });
    // Buffer pushes candidate away from existing window end.
    expect(
      findEarliestSlot({
        earliestStart: monday,
        latestEnd: monday + 5 * H,
        durationMs: H,
        existing: [{ startTime: monday, endTime: monday + H }],
        bufferMinutes: 30,
      }),
    ).toEqual({
      startTime: monday + 90 * 60_000,
      endTime: monday + 150 * 60_000,
    });
    // Weekday restriction skips Sunday to Monday 09:00 opening.
    expect(
      findEarliestSlot({
        earliestStart: at("2026-05-03", 10),
        latestEnd: at("2026-05-04", 17),
        durationMs: H,
        existing: [],
        openingHours: hours,
        availableDays: [1, 2],
      }),
    ).toEqual({
      startTime: at("2026-05-04", 9),
      endTime: at("2026-05-04", 10),
    });
    // Blackout Monday moves to Tuesday opening.
    expect(
      findEarliestSlot({
        earliestStart: monday,
        latestEnd: at("2026-05-05", 17),
        durationMs: H,
        existing: [],
        openingHours: hours,
        blackoutDayKeys: ["2026-05-04"],
      }),
    ).toEqual({
      startTime: at("2026-05-05", 9),
      endTime: at("2026-05-05", 10),
    });
    // Blackout AND outside opening hours exercises the combined jump path.
    expect(
      findEarliestSlot({
        earliestStart: at("2026-05-04", 8),
        latestEnd: at("2026-05-05", 17),
        durationMs: H,
        existing: [],
        openingHours: hours,
        blackoutDayKeys: ["2026-05-04"],
        availableDays: [1, 2],
      }),
    ).toEqual({
      startTime: at("2026-05-05", 9),
      endTime: at("2026-05-05", 10),
    });
    // Opening-hours jump across a closed day when starting mid-range.
    expect(
      findEarliestSlot({
        earliestStart: at("2026-05-02", 12),
        latestEnd: at("2026-05-05", 17),
        durationMs: H,
        existing: [],
        openingHours: hours,
      }),
    ).toEqual({
      startTime: at("2026-05-04", 9),
      endTime: at("2026-05-04", 10),
    });
    // Quantified capacity: capacity 2 still allows the candidate; capacity 1
    // blocks and jumps to the existing end plus buffer.
    const quantified = [
      {
        startTime: monday,
        endTime: monday + 2 * H,
        quantity: 1,
      },
    ];
    expect(
      findEarliestSlot({
        earliestStart: monday,
        latestEnd: monday + 4 * H,
        durationMs: H,
        existing: [],
        quantifiedExisting: quantified,
        capacityQuantity: 2,
      }),
    ).toEqual({ startTime: monday, endTime: monday + H });
    expect(
      findEarliestSlot({
        earliestStart: monday,
        latestEnd: monday + 5 * H,
        durationMs: H,
        existing: [],
        quantifiedExisting: quantified,
        capacityQuantity: 1,
        bufferMinutes: 15,
      }),
    ).toEqual({
      startTime: monday + 2 * H + 15 * 60_000,
      endTime: monday + 3 * H + 15 * 60_000,
    });
    // Zero capacity with no existing windows takes the 1-minute fallback jump
    // and returns null once latestEnd is exceeded.
    expect(
      findEarliestSlot({
        earliestStart: monday,
        latestEnd: monday + 5 * 60_000,
        durationMs: 60_000,
        existing: [],
        capacityQuantity: 0,
      }),
    ).toBeNull();
  });
});

describe("zonedTime validation and DST/policy coverage", () => {
  const wall = {
    year: 2026,
    month: 5,
    day: 2,
    hour: 9,
    minute: 0,
    second: 0,
  };

  it("validates timestamps, wall fields and enum options across every entry point", () => {
    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      MAX_DATE_MS + 1,
    ]) {
      expectThrowsMessage(() => wallPartsAt(bad, "UTC"), /safe-integer/);
      expectThrowsMessage(
        () => getTimezoneOffsetMinutes(bad, "UTC"),
        /safe-integer/,
      );
      expectThrowsMessage(
        () => zonedDayBounds("UTC", bad),
        /safe-integer epoch-ms timestamp/,
      );
      expectThrowsMessage(() => zonedDayStart(bad, "UTC"), /safe-integer/);
      expectThrowsMessage(
        () =>
          applyQuietHoursZoned(bad, {
            startMinuteOfDay: 0,
            endMinuteOfDay: 60,
            timeZone: "UTC",
          }),
        /safe-integer/,
      );
      expectThrowsMessage(
        () =>
          expandRecurrenceZoned({
            rule: { freq: "daily", interval: 1, count: 1 },
            firstStartTime: bad,
            firstEndTime: bad + H,
            timeZone: "UTC",
          }),
        /firstStartTime must be a finite safe-integer/,
      );
      expectThrowsMessage(
        () =>
          expandRecurrenceZoned({
            rule: { freq: "daily", interval: 1, count: 1 },
            firstStartTime: 0,
            firstEndTime: bad,
            timeZone: "UTC",
          }),
        /firstEndTime must be a finite safe-integer/,
      );
    }
    for (const badWall of [
      { ...wall, year: 275_761 },
      { ...wall, year: 2026.5 },
      { ...wall, month: 0 },
      { ...wall, month: 13 },
      { ...wall, month: 2, day: 29 },
      { ...wall, month: 1, day: 0 },
      { ...wall, month: 1, day: 32 },
      { ...wall, hour: -1 },
      { ...wall, hour: 24 },
      { ...wall, minute: -1 },
      { ...wall, minute: 60 },
      { ...wall, second: -1 },
      { ...wall, second: 60 },
      { ...wall, minute: 1.5 },
    ]) {
      expect(() => wallTimeToEpoch(badWall, "UTC")).toThrow(/wall /);
    }
    expect(
      wallTimeToEpoch(
        { year: 2024, month: 2, day: 29, hour: 0, minute: 0, second: 0 },
        "UTC",
      ).epochMs,
    ).toBe(Date.UTC(2024, 1, 29));
    expect(
      wallTimeToEpoch(
        { year: 2000, month: 2, day: 29, hour: 0, minute: 0, second: 0 },
        "UTC",
      ).epochMs,
    ).toBe(Date.UTC(2000, 1, 29));
    expect(
      wallTimeToEpoch(
        { year: 99, month: 12, day: 31, hour: 23, minute: 59, second: 59 },
        "UTC",
      ).resolution,
    ).toBe("exact");

    expectThrowsMessage(
      () =>
        wallTimeToEpoch(wall, "UTC", {
          onGap: "nope" as unknown as "reject",
        }),
      /Invalid onGap option: nope/,
    );
    expectThrowsMessage(
      () =>
        wallTimeToEpoch(wall, "UTC", {
          onAmbiguous: "nope" as unknown as "earlier",
        }),
      /Invalid onAmbiguous option: nope/,
    );
    expect(() => wallTimeToEpoch(wall, "Not/AZone")).toThrow();
    expect(() => wallPartsAt(0, "Not/AZone")).toThrow();
    expect(() =>
      applyQuietHoursZoned(0, {
        startMinuteOfDay: 0,
        endMinuteOfDay: 60,
        timeZone: "Not/AZone",
      }),
    ).toThrow();
    expect(getTimezoneOffsetMinutes(0, "UTC")).toBe(0);
    expect(getTimezoneOffsetMinutes(0, "Asia/Manila")).toBe(480);
  });

  it("wallTimeToEpoch handles exact, DST gap and DST overlap branches", () => {
    expect(wallTimeToEpoch(wall, "UTC")).toEqual({
      epochMs: Date.UTC(2026, 4, 2, 9),
      resolution: "exact",
    });
    const gap = {
      year: 2026,
      month: 3,
      day: 8,
      hour: 2,
      minute: 30,
      second: 0,
    };
    expect(() => wallTimeToEpoch(gap, "America/New_York")).toThrow(
      /Nonexistent local time/,
    );
    const shifted = wallTimeToEpoch(gap, "America/New_York", {
      onGap: "shift-forward",
    });
    expect(shifted.resolution).toBe("gap-shifted");
    expect(wallPartsAt(shifted.epochMs, "America/New_York")).toMatchObject({
      hour: 3,
      minute: 30,
    });
    const overlap = {
      year: 2026,
      month: 11,
      day: 1,
      hour: 1,
      minute: 30,
      second: 0,
    };
    const earlier = wallTimeToEpoch(overlap, "America/New_York", {
      onAmbiguous: "earlier",
    });
    const later = wallTimeToEpoch(overlap, "America/New_York", {
      onAmbiguous: "later",
    });
    expect(earlier.resolution).toBe("ambiguous-earlier");
    expect(later.resolution).toBe("ambiguous-later");
    expect(later.epochMs - earlier.epochMs).toBe(H);
    expect(() =>
      wallTimeToEpoch(overlap, "America/New_York", {
        onAmbiguous: "reject",
      }),
    ).toThrow(/Ambiguous local time/);
  });

  it("zonedDayStart/Bounds/Key handle skipped midnight, DST days and validation", () => {
    const saoPauloNoon = wallTimeToEpoch(
      { year: 2018, month: 11, day: 4, hour: 12, minute: 0, second: 0 },
      "America/Sao_Paulo",
    ).epochMs;
    const bounds = zonedDayBounds("America/Sao_Paulo", saoPauloNoon);
    expect(new Date(bounds.startMs).toISOString()).toBe(
      "2018-11-04T03:00:00.000Z",
    );
    expect(new Date(bounds.endMs).toISOString()).toBe(
      "2018-11-05T02:00:00.000Z",
    );
    expect(bounds.endMs - bounds.startMs).toBe(23 * H);
    // Skipped local midnight starts at 01:00 local.
    expect(wallPartsAt(bounds.startMs, "America/Sao_Paulo")).toMatchObject({
      hour: 1,
      minute: 0,
    });
    const prevBounds = zonedDayBounds(
      "America/Sao_Paulo",
      wallTimeToEpoch(
        { year: 2018, month: 11, day: 3, hour: 12, minute: 0, second: 0 },
        "America/Sao_Paulo",
      ).epochMs,
    );
    expect(prevBounds.endMs).toBe(bounds.startMs);
    expect(zonedDayStart(saoPauloNoon, "America/Sao_Paulo")).toBe(
      bounds.startMs,
    );
    expect(zonedDayKey(saoPauloNoon, "America/Sao_Paulo")).toBe("2018-11-04");
    expect(
      zonedDayBounds("UTC", Date.UTC(2026, 2, 15, 12, 34, 56, 789)),
    ).toEqual({
      startMs: Date.UTC(2026, 2, 15),
      endMs: Date.UTC(2026, 2, 16),
    });
    expect(
      zonedDayBounds("America/New_York", Date.UTC(2026, 2, 8, 16)),
    ).toEqual({
      startMs: Date.UTC(2026, 2, 8, 5),
      endMs: Date.UTC(2026, 2, 9, 4),
    });
    expect(
      zonedDayBounds("America/New_York", Date.UTC(2026, 10, 1, 17)),
    ).toEqual({
      startMs: Date.UTC(2026, 10, 1, 4),
      endMs: Date.UTC(2026, 10, 2, 5),
    });
  });

  it("applyQuietHoursZoned covers same-day/overnight boundaries, DST gap shifts and validation", () => {
    for (const badMinutes of [
      { startMinuteOfDay: -1, endMinuteOfDay: 60 },
      { startMinuteOfDay: 1440, endMinuteOfDay: 60 },
      { startMinuteOfDay: 0, endMinuteOfDay: -1 },
      { startMinuteOfDay: 0, endMinuteOfDay: 1440 },
      { startMinuteOfDay: 1.5, endMinuteOfDay: 60 },
      { startMinuteOfDay: 0, endMinuteOfDay: 60.5 },
    ]) {
      expect(() =>
        applyQuietHoursZoned(0, { ...badMinutes, timeZone: "UTC" }),
      ).toThrow(/quiet hours minutes must be integers in \[0, 1439\]/);
    }
    const sameDay = {
      startMinuteOfDay: 9 * 60,
      endMinuteOfDay: 17 * 60,
      timeZone: "UTC",
    };
    expect(applyQuietHoursZoned(Date.UTC(2026, 4, 2, 8, 59), sameDay)).toBe(
      Date.UTC(2026, 4, 2, 8, 59),
    );
    expect(applyQuietHoursZoned(Date.UTC(2026, 4, 2, 9, 0), sameDay)).toBe(
      Date.UTC(2026, 4, 2, 17, 0),
    );
    expect(applyQuietHoursZoned(Date.UTC(2026, 4, 2, 16, 59), sameDay)).toBe(
      Date.UTC(2026, 4, 2, 17, 0),
    );
    expect(applyQuietHoursZoned(Date.UTC(2026, 4, 2, 17, 0), sameDay)).toBe(
      Date.UTC(2026, 4, 2, 17, 0),
    );
    const overnight = {
      startMinuteOfDay: 22 * 60,
      endMinuteOfDay: 7 * 60,
      timeZone: "UTC",
    };
    expect(applyQuietHoursZoned(Date.UTC(2026, 4, 2, 22, 0), overnight)).toBe(
      Date.UTC(2026, 4, 3, 7, 0),
    );
    expect(applyQuietHoursZoned(Date.UTC(2026, 4, 2, 3, 0), overnight)).toBe(
      Date.UTC(2026, 4, 2, 7, 0),
    );
    expect(applyQuietHoursZoned(Date.UTC(2026, 4, 2, 7, 0), overnight)).toBe(
      Date.UTC(2026, 4, 2, 7, 0),
    );
    expect(applyQuietHoursZoned(Date.UTC(2026, 4, 2, 12, 0), overnight)).toBe(
      Date.UTC(2026, 4, 2, 12, 0),
    );
    // Quiet end 02:30 falls inside the NY spring-forward gap: shifts to 03:30.
    const gapQuietStart = wallTimeToEpoch(
      { year: 2026, month: 3, day: 8, hour: 1, minute: 0, second: 0 },
      "America/New_York",
    ).epochMs;
    const shifted = applyQuietHoursZoned(gapQuietStart, {
      startMinuteOfDay: 0,
      endMinuteOfDay: 2 * 60 + 30,
      timeZone: "America/New_York",
    });
    expect(wallPartsAt(shifted, "America/New_York")).toMatchObject({
      hour: 3,
      minute: 30,
    });
    // Fall-back second occurrence never returns a past instant.
    const second = wallTimeToEpoch(
      { year: 2026, month: 11, day: 1, hour: 1, minute: 10, second: 0 },
      "America/New_York",
      { onAmbiguous: "later" },
    ).epochMs;
    const end = applyQuietHoursZoned(second, {
      startMinuteOfDay: 22 * 60,
      endMinuteOfDay: 1 * 60 + 30,
      timeZone: "America/New_York",
    });
    expect(end).toBeGreaterThan(second);
    expect(wallPartsAt(end, "America/New_York")).toMatchObject({
      hour: 1,
      minute: 30,
    });
  });

  it("expandRecurrenceZoned validates arguments and matches shared rule validation", () => {
    const first = wallTimeToEpoch(wall, "America/New_York").epochMs;
    const base = {
      firstStartTime: first,
      firstEndTime: first + H,
      timeZone: "America/New_York",
    };
    expectThrowsMessage(
      () =>
        expandRecurrenceZoned({
          ...base,
          firstStartTime: base.firstEndTime,
          firstEndTime: base.firstStartTime,
          rule: { freq: "daily", interval: 1, count: 1 },
        }),
      /first window must satisfy start < end/,
    );
    for (const bad of [Number.NaN, 1.5, MAX_DATE_MS + 1]) {
      expectThrowsMessage(
        () =>
          expandRecurrenceZoned({
            ...base,
            rule: { freq: "daily", interval: 1, count: 1 },
            rangeStart: bad,
          }),
        /rangeStart must be a finite safe-integer/,
      );
      expectThrowsMessage(
        () =>
          expandRecurrenceZoned({
            ...base,
            rule: { freq: "daily", interval: 1, count: 1 },
            rangeEndExclusive: bad,
          }),
        /rangeEndExclusive must be a finite safe-integer/,
      );
    }
    expectThrowsMessage(
      () =>
        expandRecurrenceZoned({
          ...base,
          rule: { freq: "daily", interval: 1, count: 1 },
          rangeStart: base.firstStartTime,
          rangeEndExclusive: base.firstStartTime,
        }),
      /rangeStart must be before rangeEndExclusive/,
    );
    for (const badMax of [0, -1, 1.5, Number.NaN]) {
      expectThrowsMessage(
        () =>
          expandRecurrenceZoned({
            ...base,
            rule: { freq: "daily", interval: 1, count: 1 },
            maxOccurrences: badMax,
          }),
        /maxOccurrences must be a positive integer/,
      );
    }
    expectThrowsMessage(
      () =>
        expandRecurrenceZoned({
          ...base,
          rule: { freq: "daily", interval: 1, count: 3 },
          maxOccurrences: 2,
        }),
      /Recurrence exceeds maxOccurrences \(2\)/,
    );
    expectThrowsMessage(
      () =>
        expandRecurrenceZoned({
          ...base,
          rule: { freq: "yearly", interval: 4, byMonth: [2], byMonthDay: [29] },
          firstStartTime: wallTimeToEpoch(
            { year: 2028, month: 2, day: 29, hour: 9, minute: 0, second: 0 },
            "America/New_York",
          ).epochMs,
          firstEndTime:
            wallTimeToEpoch(
              { year: 2028, month: 2, day: 29, hour: 9, minute: 0, second: 0 },
              "America/New_York",
            ).epochMs + H,
        }),
      /horizon/,
    );
  });

  it("expandRecurrenceZoned keeps wall time, resolves gaps/overlaps, preserves ms and filters ranges", () => {
    // Spring-forward keeps 09:00 wall clock (23h gap day).
    const springFirst = wallTimeToEpoch(
      { year: 2026, month: 3, day: 6, hour: 9, minute: 0, second: 0 },
      "America/New_York",
    ).epochMs;
    const spring = expandRecurrenceZoned({
      rule: { freq: "daily", interval: 1, count: 4 },
      firstStartTime: springFirst,
      firstEndTime: springFirst + H,
      timeZone: "America/New_York",
    });
    expect(
      spring.map((o) => wallPartsAt(o.startTime, "America/New_York")),
    ).toMatchObject([
      { hour: 9, minute: 0 },
      { hour: 9, minute: 0 },
      { hour: 9, minute: 0 },
      { hour: 9, minute: 0 },
    ]);
    expect(spring[2]?.startTime).toBeDefined();
    expect((spring[2]?.startTime ?? 0) - (spring[1]?.startTime ?? 0)).toBe(
      23 * H,
    );

    // Fall-back keeps 09:00 and has a 25h gap.
    const fallFirst = wallTimeToEpoch(
      { year: 2026, month: 10, day: 31, hour: 9, minute: 0, second: 0 },
      "America/New_York",
    ).epochMs;
    const fall = expandRecurrenceZoned({
      rule: { freq: "daily", interval: 1, count: 3 },
      firstStartTime: fallFirst,
      firstEndTime: fallFirst + H,
      timeZone: "America/New_York",
    });
    expect((fall[1]?.startTime ?? 0) - (fall[0]?.startTime ?? 0)).toBe(25 * H);
    expect((fall[2]?.startTime ?? 0) - (fall[1]?.startTime ?? 0)).toBe(24 * H);

    // Gap time 02:30 shifts forward to 03:30 and next day returns to 02:30.
    const gapFirst = wallTimeToEpoch(
      { year: 2026, month: 3, day: 7, hour: 2, minute: 30, second: 0 },
      "America/New_York",
    ).epochMs;
    const gap = expandRecurrenceZoned({
      rule: { freq: "daily", interval: 1, count: 3 },
      firstStartTime: gapFirst,
      firstEndTime: gapFirst + H,
      timeZone: "America/New_York",
    });
    expect(
      gap.map((o) => {
        const p = wallPartsAt(o.startTime, "America/New_York");
        return [p.day, p.hour, p.minute];
      }),
    ).toEqual([
      [7, 2, 30],
      [8, 3, 30],
      [9, 2, 30],
    ]);

    // Ambiguous 01:30 resolves to the earlier instant; objects remain sorted.
    const overlapStart = wallTimeToEpoch(
      { year: 2026, month: 10, day: 30, hour: 1, minute: 30, second: 0 },
      "America/New_York",
    ).epochMs;
    const overlap = expandRecurrenceZoned({
      rule: { freq: "daily", interval: 1, count: 4 },
      firstStartTime: overlapStart,
      firstEndTime: overlapStart + H,
      timeZone: "America/New_York",
    });
    const earlier = wallTimeToEpoch(
      { year: 2026, month: 11, day: 1, hour: 1, minute: 30, second: 0 },
      "America/New_York",
      { onAmbiguous: "earlier" },
    ).epochMs;
    const later = wallTimeToEpoch(
      { year: 2026, month: 11, day: 1, hour: 1, minute: 30, second: 0 },
      "America/New_York",
      { onAmbiguous: "later" },
    ).epochMs;
    expect(overlap).toHaveLength(4);
    expect(overlap[2]?.startTime).toBe(earlier);
    expect(overlap[2]?.startTime).not.toBe(later);
    expect([...overlap].map((o) => o.startTime)).toEqual(
      [...overlap].map((o) => o.startTime).sort((a, b) => a - b),
    );

    // weekly anchored on Wednesday skips Monday earlier in first week.
    const wedFirst = wallTimeToEpoch(
      { year: 2026, month: 5, day: 6, hour: 9, minute: 0, second: 0 },
      "America/New_York",
    ).epochMs;
    const wedWeekly = expandRecurrenceZoned({
      rule: { freq: "weekly", interval: 1, byWeekday: [1, 3], count: 2 },
      firstStartTime: wedFirst,
      firstEndTime: wedFirst + H,
      timeZone: "America/New_York",
    });
    expect(
      wedWeekly.map((o) => {
        const p = wallPartsAt(o.startTime, "America/New_York");
        return `${p.year}-${p.month}-${p.day}`;
      }),
    ).toEqual(["2026-5-6", "2026-5-11"]);
    // until before the first occurrence terminates empty after validation.
    const expiredUntil = expandRecurrenceZoned({
      rule: {
        freq: "daily",
        interval: 1,
        until: springFirst - 10 * D,
      },
      firstStartTime: springFirst,
      firstEndTime: springFirst + H,
      timeZone: "America/New_York",
    });
    expect(expiredUntil).toEqual([]);

    // Millisecond remainder is preserved across expansion.
    const msFirst = springFirst + 123;
    const ms = expandRecurrenceZoned({
      rule: { freq: "daily", interval: 1, count: 2 },
      firstStartTime: msFirst,
      firstEndTime: msFirst + H,
      timeZone: "America/New_York",
    });
    expect(ms.map((o) => o.startTime % 1000)).toEqual([123, 123]);

    // Weekly/monthly/yearly/ordinal, until inclusive, exdates, range filters.
    const weeklyFirst = wallTimeToEpoch(
      { year: 2026, month: 5, day: 4, hour: 9, minute: 0, second: 0 },
      "America/New_York",
    ).epochMs;
    const weekly = expandRecurrenceZoned({
      rule: {
        freq: "weekly",
        interval: 2,
        byWeekday: [1, 3],
        count: 3,
      },
      firstStartTime: weeklyFirst,
      firstEndTime: weeklyFirst + H,
      timeZone: "America/New_York",
    });
    expect(
      weekly.map((o) => {
        const p = wallPartsAt(o.startTime, "America/New_York");
        return `${p.year}-${p.month}-${p.day}`;
      }),
    ).toEqual(["2026-5-4", "2026-5-6", "2026-5-18"]);

    const monthEndFirst = wallTimeToEpoch(
      { year: 2026, month: 1, day: 31, hour: 9, minute: 0, second: 0 },
      "America/New_York",
    ).epochMs;
    const monthEnd = expandRecurrenceZoned({
      rule: { freq: "monthly", interval: 1, byMonthDay: [-1], count: 3 },
      firstStartTime: monthEndFirst,
      firstEndTime: monthEndFirst + H,
      timeZone: "America/New_York",
    });
    expect(
      monthEnd.map((o) => {
        const p = wallPartsAt(o.startTime, "America/New_York");
        return `${p.year}-${p.month}-${p.day}`;
      }),
    ).toEqual(["2026-1-31", "2026-2-28", "2026-3-31"]);

    const yearlyFirst = wallTimeToEpoch(
      { year: 2026, month: 5, day: 12, hour: 9, minute: 0, second: 0 },
      "America/New_York",
    ).epochMs;
    const yearly = expandRecurrenceZoned({
      rule: {
        freq: "yearly",
        interval: 1,
        byMonth: [5],
        byMonthDay: [],
        byWeekdayOrdinal: [{ weekday: 2, ordinal: 2 }],
        count: 2,
      },
      firstStartTime: yearlyFirst,
      firstEndTime: yearlyFirst + H,
      timeZone: "America/New_York",
    });
    expect(
      yearly.map((o) => {
        const p = wallPartsAt(o.startTime, "America/New_York");
        return `${p.year}-${p.month}-${p.day}`;
      }),
    ).toEqual(["2026-5-12", "2027-5-11"]);

    const ex = expandRecurrenceZoned({
      rule: {
        freq: "daily",
        interval: 1,
        count: 3,
        exdates: [spring[1]?.startTime ?? -1],
      },
      firstStartTime: springFirst,
      firstEndTime: springFirst + H,
      timeZone: "America/New_York",
    });
    expect(ex.map((o) => o.startTime)).toEqual([
      spring[0]?.startTime,
      spring[2]?.startTime,
    ]);

    const until = expandRecurrenceZoned({
      rule: {
        freq: "daily",
        interval: 1,
        until: spring[2]?.startTime ?? 0,
      },
      firstStartTime: springFirst,
      firstEndTime: springFirst + H,
      timeZone: "America/New_York",
    });
    expect(until).toHaveLength(3);

    const ranged = expandRecurrenceZoned({
      rule: { freq: "daily", interval: 1, until: spring[3]?.startTime },
      firstStartTime: springFirst,
      firstEndTime: springFirst + H,
      timeZone: "America/New_York",
      rangeStart: spring[1]?.startTime,
      rangeEndExclusive: spring[3]?.startTime,
    });
    expect(ranged.map((o) => o.startTime)).toEqual([
      spring[1]?.startTime,
      spring[2]?.startTime,
    ]);
  });

  it("expandRecurrenceZoned dedupes skipped-date collisions and counts unique starts", () => {
    const first = wallTimeToEpoch(
      { year: 2011, month: 12, day: 28, hour: 9, minute: 0, second: 0 },
      "Pacific/Apia",
    ).epochMs;
    const occ = expandRecurrenceZoned({
      rule: { freq: "daily", interval: 1, count: 4 },
      firstStartTime: first,
      firstEndTime: first + H,
      timeZone: "Pacific/Apia",
    });
    const starts = occ.map((o) => o.startTime);
    expect(starts).toHaveLength(4);
    expect(new Set(starts).size).toBe(4);
    expect([...starts].sort((a, b) => a - b)).toEqual(starts);
    for (let i = 1; i < starts.length; i++) {
      expect(starts[i]).toBeGreaterThan(starts[i - 1] as number);
    }
  });
});

describe("forms exhaustive field and cross-field validation", () => {
  const fields: FieldDef[] = [
    {
      key: "name",
      label: "Name",
      type: "text",
      required: true,
      minLength: 2,
      maxLength: 5,
    },
    {
      key: "email",
      label: "Email",
      type: "email",
      minLength: 5,
      maxLength: 20,
    },
    { key: "phone", label: "Phone", type: "phone" },
    { key: "seats", label: "Seats", type: "integer", min: 1, max: 10 },
    { key: "waiver", label: "Waiver", type: "boolean" },
    { key: "meal", label: "Meal", type: "select", options: ["veg", "meat"] },
    {
      key: "extras",
      label: "Extras",
      type: "multiSelect",
      options: ["parking", "shirt"],
    },
    { key: "date", label: "Date", type: "date" },
    {
      key: "tags",
      label: "Tags",
      type: "textList",
      minLength: 1,
      maxLength: 4,
    },
  ];

  it("rejects invalid field definitions before evaluating values", () => {
    expect(() =>
      validateForm([{ key: "", label: "X", type: "text" }], {}),
    ).toThrow(/field key must not be empty/);
    for (const key of ["__proto__", "constructor", "prototype"]) {
      expect(() =>
        validateForm([{ key, label: "X", type: "text" }], {}),
      ).toThrow(/field key is reserved/);
    }
    expect(() =>
      validateForm(
        [{ key: "x", label: "X", type: "bogus" as unknown as "text" }],
        {},
      ),
    ).toThrow(/unknown field type: bogus/);
    expect(() =>
      validateForm(
        [
          { key: "x", label: "X", type: "text" },
          { key: "x", label: "X2", type: "integer" },
        ],
        {},
      ),
    ).toThrow(/duplicate field key: x/);
    expect(() =>
      validateForm([{ key: "s", label: "S", type: "select" }], {}),
    ).toThrow(/select field 's' must declare options/);
    expect(() =>
      validateForm([{ key: "s", label: "S", type: "select", options: [] }], {}),
    ).toThrow(/select field 's' must declare options/);
    expect(() =>
      validateForm(
        [{ key: "m", label: "M", type: "multiSelect", options: [] }],
        {},
      ),
    ).toThrow(/multiSelect field 'm' must declare options/);
  });

  it("accepts and cleans every field type with boundary values", () => {
    const r = validateForm(fields, {
      name: "  Ada  ",
      email: " ada@example.com ",
      phone: "+63 (917) 123-4567",
      seats: 1,
      waiver: false,
      meal: "veg",
      extras: ["shirt", "parking", "shirt"],
      date: "2024-02-29",
      tags: [" a ", "", " bcd "],
      unknown: "ignored",
    });
    expect(r.valid).toBe(true);
    expect(r.errors).toEqual([]);
    expect(r.cleaned).toEqual({
      name: "Ada",
      email: "ada@example.com",
      phone: "+63 (917) 123-4567",
      seats: 1,
      waiver: false,
      meal: "veg",
      extras: ["shirt", "parking"],
      date: "2024-02-29",
      tags: ["a", "bcd"],
    });
    expect(Object.getPrototypeOf(r.cleaned)).toBeNull();
    // Upper boundaries and integer 0 boundary with min 0.
    const upper = validateForm(
      [
        {
          key: "name",
          label: "Name",
          type: "text",
          minLength: 5,
          maxLength: 5,
        },
        { key: "n", label: "N", type: "integer", min: 0, max: 0 },
        { key: "phone", label: "Phone", type: "phone" },
        { key: "email", label: "Email", type: "email" },
        { key: "d", label: "D", type: "date" },
        { key: "t", label: "T", type: "textList", minLength: 4, maxLength: 4 },
      ],
      {
        name: "12345",
        n: 0,
        phone: "1234567",
        email: "a@b.co",
        d: "0000-02-29",
        t: ["abcd"],
      },
    );
    expect(upper.valid).toBe(true);
    expect(upper.cleaned.n).toBe(0);
    // Optional missing values are omitted, including whitespace-only and
    // empty/whitespace textList arrays.
    const optional = validateForm(
      [
        { key: "a", label: "A", type: "text" },
        { key: "b", label: "B", type: "textList" },
        { key: "c", label: "C", type: "multiSelect", options: ["x"] },
        { key: "d", label: "D", type: "integer" },
        { key: "e", label: "E", type: "boolean" },
      ],
      { a: "   ", b: ["  ", ""], c: [], d: null, e: undefined },
    );
    expect(optional.valid).toBe(true);
    expect(optional.cleaned).toEqual({});
  });

  it("reports required/type/format/option/min/max/minLength/maxLength errors deterministically", () => {
    const missing = validateForm(fields, {});
    expect(missing.valid).toBe(false);
    expect(missing.errors).toEqual([
      { key: "name", code: "required", message: "Name is required" },
    ]);
    const bad = validateForm(fields, {
      name: "A",
      email: "bad",
      phone: "12ab",
      seats: 11,
      waiver: "yes",
      meal: "fish",
      extras: ["boat"],
      date: "2026-02-30",
      tags: ["12345"],
    });
    expect(bad.valid).toBe(false);
    expect(bad.errors.map((e) => `${e.key}:${e.code}`)).toEqual([
      "name:minLength",
      "email:format",
      "phone:format",
      "seats:max",
      "waiver:type",
      "meal:option",
      "extras:option",
      "date:format",
      "tags:minLength",
    ]);
    expect(bad.cleaned).toEqual({});
    expect(
      validateForm(fields, { name: "Ada", seats: 0 }).errors,
    ).toContainEqual(expect.objectContaining({ key: "seats", code: "min" }));
    const tooLong = validateForm(fields, {
      name: "Ada",
      email: "averylongemail@example.com",
    });
    expect(tooLong.errors.map((e) => `${e.key}:${e.code}`)).toEqual([
      "email:maxLength",
    ]);
    expect(validateForm(fields, { name: "Ada", email: "a@b.co" }).valid).toBe(
      true,
    );
    expect(
      validateForm(fields, { name: "Ada", phone: "123456" }).errors,
    ).toContainEqual(expect.objectContaining({ key: "phone", code: "format" }));
    expect(
      validateForm(fields, { name: "Ada", phone: "1234567890123456" }).errors,
    ).toContainEqual(expect.objectContaining({ key: "phone", code: "format" }));
    expect(
      validateForm(fields, { name: "Ada", phone: "123456789012345" }).valid,
    ).toBe(true);
    expect(
      validateForm(fields, { name: "Ada", phone: "+1-234-567" }).valid,
    ).toBe(true);
    expect(
      validateForm(fields, { name: "Ada", phone: "(123) 4567" }).valid,
    ).toBe(true);
    expect(
      validateForm(fields, { name: "Ada", phone: "123+4567" }).errors,
    ).toContainEqual(expect.objectContaining({ key: "phone", code: "format" }));
    // Type errors for non-string / non-number / non-boolean / non-array values.
    const types = validateForm(fields, {
      name: 42,
      email: 7,
      phone: false,
      seats: "2",
      waiver: 1,
      meal: 5,
      extras: "parking",
      date: 20260502,
      tags: "a",
    });
    expect(types.errors.map((e) => `${e.key}:${e.code}`)).toEqual([
      "name:type",
      "email:type",
      "phone:type",
      "seats:type",
      "waiver:type",
      "meal:option",
      "extras:option",
      "date:format",
      "tags:type",
    ]);
    for (const badInt of [Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      expect(
        validateForm(fields, { name: "Ada", seats: badInt }).errors,
      ).toContainEqual(expect.objectContaining({ key: "seats", code: "type" }));
    }
    for (const badDate of [
      "0099-02-29",
      "1900-02-29",
      "2023-02-29",
      "2026-13-01",
      "2026-04-31",
      "2026-5-2",
    ]) {
      expect(
        validateForm(fields, { name: "Ada", date: badDate }).errors,
      ).toContainEqual(
        expect.objectContaining({ key: "date", code: "format" }),
      );
    }
    for (const goodDate of [
      "0099-02-28",
      "0000-02-29",
      "2000-02-29",
      "2026-12-31",
    ]) {
      expect(validateForm(fields, { name: "Ada", date: goodDate }).valid).toBe(
        true,
      );
    }
    expect(
      validateForm(fields, { name: "Ada", extras: ["parking", 2] }).errors,
    ).toContainEqual(
      expect.objectContaining({ key: "extras", code: "option" }),
    );
    expect(
      validateForm(fields, { name: "Ada", tags: ["a", 2] }).errors,
    ).toContainEqual(expect.objectContaining({ key: "tags", code: "type" }));
    expect(
      validateForm(fields, { name: "Ada", tags: ["abcde"] }).errors,
    ).toContainEqual(
      expect.objectContaining({ key: "tags", code: "minLength" }),
    );
    expect(
      validateForm(
        [{ key: "tags", label: "Tags", type: "textList", required: true }],
        { tags: ["   ", "\t"] },
      ).errors,
    ).toContainEqual(
      expect.objectContaining({ key: "tags", code: "required" }),
    );
    expect(
      validateForm(
        [{ key: "tags", label: "Tags", type: "textList", required: true }],
        { tags: [] },
      ).errors,
    ).toContainEqual(
      expect.objectContaining({ key: "tags", code: "required" }),
    );
    expect(
      validateForm(
        [
          {
            key: "tags",
            label: "Tags",
            type: "textList",
            minLength: 2,
            maxLength: 3,
          },
        ],
        { tags: ["a", "abcd"] },
      ).errors,
    ).toContainEqual(
      expect.objectContaining({ key: "tags", code: "minLength" }),
    );
  });

  it("handles conditional when, prototype safety and inherited properties", () => {
    const conditionalFields: FieldDef[] = [
      { key: "attending", label: "Attending", type: "boolean", required: true },
      {
        key: "meal",
        label: "Meal",
        type: "select",
        required: true,
        options: ["veg", "meat"],
        when: { field: "attending", equals: true },
      },
      {
        key: "note",
        label: "Note",
        type: "text",
        when: { field: "role", equals: " speaker " },
      },
    ];
    const off = validateForm(conditionalFields, {
      attending: false,
      meal: "invalid",
    });
    expect(off.valid).toBe(true);
    expect(off.cleaned).toEqual({ attending: false });
    const on = validateForm(conditionalFields, {
      attending: true,
      role: "speaker",
      note: "  hi ",
    });
    expect(on.valid).toBe(false);
    expect(on.errors.map((e) => `${e.key}:${e.code}`)).toEqual([
      "meal:required",
    ]);
    const onValid = validateForm(conditionalFields, {
      attending: true,
      meal: "veg",
      role: "  speaker ",
      note: "  hi ",
    });
    expect(onValid.valid).toBe(true);
    expect(onValid.cleaned).toEqual({
      attending: true,
      meal: "veg",
      note: "hi",
    });
    // Raw value strict equality for non-string conditions.
    const numberCond = validateForm(
      [
        { key: "count", label: "Count", type: "integer" },
        {
          key: "detail",
          label: "Detail",
          type: "text",
          required: true,
          when: { field: "count", equals: 2 },
        },
      ],
      { count: 2 },
    );
    expect(numberCond.errors.map((e) => `${e.key}:${e.code}`)).toEqual([
      "detail:required",
    ]);
    // Reserved when-field lookup is prototype-safe and never matches.
    const reservedWhen = validateForm(
      [
        {
          key: "note",
          label: "Note",
          type: "text",
          required: true,
          when: { field: "__proto__", equals: true },
        },
      ],
      JSON.parse('{"__proto__":true}') as Record<string, unknown>,
    );
    expect(reservedWhen.valid).toBe(true);
    expect(reservedWhen.cleaned).toEqual({});

    const values = JSON.parse(
      '{"name":"Ada","__proto__":{"polluted":true}}',
    ) as Record<string, unknown>;
    const safe = validateForm(
      [{ key: "name", label: "Name", type: "text" }],
      values,
    );
    expect(safe.valid).toBe(true);
    expect(safe.cleaned.name).toBe("Ada");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const inherited = Object.create({ name: "Inherited" }) as Record<
      string,
      unknown
    >;
    const missingInherited = validateForm(
      [{ key: "name", label: "Name", type: "text", required: true }],
      inherited,
    );
    expect(missingInherited.valid).toBe(false);
    expect(missingInherited.errors[0]?.code).toBe("required");
    // Keys outside the reserved set still resolve own values only.
    const own = validateForm(
      [{ key: "toString", label: "ToString", type: "text" }],
      { toString: "own" },
    );
    expect(own.valid).toBe(true);
    expect(own.cleaned.toString).toBe("own");
  });

  it("evaluates fieldOrder and requiredIf rules including when-applicability and duplicates", () => {
    const ruleFields: FieldDef[] = [
      { key: "start", label: "Start", type: "date" },
      { key: "end", label: "End", type: "date" },
      { key: "min", label: "Min", type: "integer" },
      { key: "max", label: "Max", type: "integer" },
      { key: "attending", label: "Attending", type: "boolean" },
      { key: "phone", label: "Phone", type: "phone" },
      {
        key: "meal",
        label: "Meal",
        type: "select",
        options: ["veg"],
        when: { field: "attending", equals: true },
      },
    ];
    const rules: CrossFieldRule[] = [
      { kind: "fieldOrder", before: "start", after: "end" },
      { kind: "fieldOrder", before: "min", after: "max", allowEqual: true },
      {
        kind: "requiredIf",
        field: "phone",
        whenField: "attending",
        equals: true,
      },
      {
        kind: "requiredIf",
        field: "meal",
        whenField: "attending",
        equals: true,
      },
      {
        kind: "requiredIf",
        field: "missingTarget",
        whenField: "attending",
        equals: "yes",
      },
    ];
    const orderError = validateForm(
      ruleFields,
      {
        start: "2026-05-03",
        end: "2026-05-02",
        min: 5,
        max: 4,
      },
      { rules },
    );
    expect(orderError.valid).toBe(false);
    expect(orderError.errors).toEqual([
      expect.objectContaining({ key: "end", code: "order" }),
      expect.objectContaining({ key: "max", code: "order" }),
    ]);
    // allowEqual and string comparison trims only conditions, not dates.
    const orderOk = validateForm(
      ruleFields,
      {
        start: "2026-05-02",
        end: "2026-05-03",
        min: 4,
        max: 4,
      },
      { rules },
    );
    expect(orderOk.valid).toBe(true);
    expect(
      validateForm(
        ruleFields,
        { start: "2026-05-02", end: "2026-05-02" },
        { rules },
      ).errors,
    ).toContainEqual(expect.objectContaining({ key: "end", code: "order" }));
    // Non-string/non-number pairs skip order checks; missing sides skip too.
    expect(
      validateForm(ruleFields, { attending: false }, { rules }).valid,
    ).toBe(true);
    // requiredIf triggers only when condition matches (string trimmed).
    const requiredIf = validateForm(ruleFields, { attending: true }, { rules });
    expect(requiredIf.errors.map((e) => `${e.key}:${e.code}`)).toEqual([
      "phone:required",
      "meal:required",
    ]);
    // requiredIf respects target's own `when` applicability: false -> skip.
    expect(
      validateForm(ruleFields, { attending: false }, { rules }).errors,
    ).toEqual([]);
    // String condition trimming; label resolution and fallback label.
    const stringWhen = validateForm(
      [
        { key: "kind", label: "Kind", type: "text" },
        { key: "detail", label: "Detail", type: "text" },
      ],
      { kind: "  yes  " },
      {
        rules: [
          {
            kind: "requiredIf",
            field: "detail",
            whenField: "kind",
            equals: " yes ",
          },
        ],
      },
    );
    expect(stringWhen.errors).toContainEqual({
      key: "detail",
      code: "required",
      message: "Detail is required",
    });
    const fallback = validateForm(
      [{ key: "a", label: "A", type: "text" }],
      { a: "x" },
      {
        rules: [
          {
            kind: "requiredIf",
            field: "ghost",
            whenField: "a",
            equals: "x",
          },
        ],
      },
    );
    expect(fallback.errors).toContainEqual({
      key: "ghost",
      code: "required",
      message: "ghost is required",
    });
    // A field already required does not get a duplicate requiredIf error.
    const existingRequired = validateForm(
      [
        { key: "kind", label: "Kind", type: "text" },
        { key: "a", label: "A", type: "text", required: true },
      ],
      { kind: "yes" },
      {
        rules: [
          { kind: "requiredIf", field: "a", whenField: "kind", equals: "yes" },
        ],
      },
    );
    expect(existingRequired.errors).toEqual([
      { key: "a", code: "required", message: "A is required" },
    ]);
    // requiredIf satisfied by a cleaned present value does not add an error.
    expect(
      validateForm(
        [
          { key: "kind", label: "Kind", type: "text" },
          { key: "detail", label: "Detail", type: "text" },
        ],
        { kind: "yes", detail: "ok" },
        {
          rules: [
            {
              kind: "requiredIf",
              field: "detail",
              whenField: "kind",
              equals: "yes",
            },
          ],
        },
      ).valid,
    ).toBe(true);
    // requiredIf skips when its target field's own `when` is false even though
    // the rule condition itself matches.
    const targetWhenFalse = validateForm(
      [
        { key: "trigger", label: "Trigger", type: "text" },
        { key: "mode", label: "Mode", type: "text" },
        {
          key: "detail",
          label: "Detail",
          type: "text",
          when: { field: "mode", equals: "on" },
        },
      ],
      { trigger: "yes", mode: "off" },
      {
        rules: [
          {
            kind: "requiredIf",
            field: "detail",
            whenField: "trigger",
            equals: "yes",
          },
        ],
      },
    );
    expect(targetWhenFalse.valid).toBe(true);
    expect(targetWhenFalse.cleaned).toEqual({ trigger: "yes", mode: "off" });
  });
});
