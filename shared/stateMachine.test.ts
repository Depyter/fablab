import { describe, expect, test } from "vitest";
import {
  buildWorkflow,
  canTransition,
  evaluateTransition,
  isPaymentState,
  isTerminalState,
  transitionOrThrow,
  validateWorkflowDefinition,
  type WorkflowDefinition,
} from "./workflowEngine";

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
  effects: { "new->review": ["notify-review"], "review->done": ["archive"] },
  compensations: { rejected: ["release-hold"] },
};
describe("shared workflowEngine transition state machine", () => {
  test("terminal state rejects authoritative transitionRules exits", () => {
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
  test("canTransition enforces rules and fails closed on omitted actor", () => {
    for (const [from, to, actor, expected] of [
      ["new", "review", undefined, false],
      ["new", "review", "staff", true],
      ["new", "review", "owner", false],
      ["new", "rejected", "owner", true],
      ["new", "rejected", "member", false],
      ["new", "done", "staff", false],
      ["review", "done", undefined, true],
      ["ghost", "done", undefined, false],
    ] as const) {
      expect(canTransition(valid, from, to, actor)).toBe(expected);
    }
    expect(
      evaluateTransition(valid, { from: "new", to: "review" }).reasons,
    ).toEqual(["actor-not-allowed"]);
    const openRule: WorkflowDefinition = {
      id: "open",
      states: ["a", "b"],
      initial: "a",
      transitions: { a: ["b"], b: [] },
      transitionRules: { a: [{ to: "b" }] },
    };
    expect(canTransition(openRule, "a", "b")).toBe(true);
  });
  test("evaluateTransition returns defensive copies of effects and compensations", () => {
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
    expect(compensated.compensations).toEqual(["release-hold"]);
    compensated.compensations.push("mutated");
    expect(valid.compensations?.rejected).toEqual(["release-hold"]);
    expect(
      evaluateTransition(valid, { from: "new", to: "review", actor: "staff" })
        .reasons,
    ).toEqual(["guard-failed:assigned"]);
  });
  test("transitionOrThrow returns the target or throws an invalid-transition error", () => {
    for (const [from, to, actor, expected] of [
      ["new", "review", "staff", "review"],
      ["new", "rejected", "owner", "rejected"],
      ["review", "done", undefined, "done"],
    ] as const) {
      expect(transitionOrThrow(valid, from, to, actor)).toBe(expected);
    }
    for (const [from, to, message] of [
      [
        "new",
        "review",
        "Invalid transition in workflow 'intake': new -> review",
      ],
      ["new", "done", "Invalid transition in workflow 'intake': new -> done"],
    ] as const) {
      expect(() => transitionOrThrow(valid, from, to)).toThrow(message);
    }
    expect(() => transitionOrThrow(valid, "ghost", "done")).toThrow(
      /Invalid transition in workflow 'intake': ghost -> done/,
    );
  });
  test("isTerminalState and isPaymentState respect optional declarations", () => {
    for (const [state, terminal, payment] of [
      ["done", true, true],
      ["rejected", true, false],
      ["new", false, false],
      ["review", false, false],
      ["ghost", false, false],
    ] as const) {
      expect(isTerminalState(valid, state)).toBe(terminal);
      expect(isPaymentState(valid, state)).toBe(payment);
    }
    const minimal: WorkflowDefinition = {
      id: "cyclic",
      states: ["a", "b"],
      initial: "a",
      transitions: { a: ["b"], b: ["a"] },
    };
    expect(isTerminalState(minimal, "a")).toBe(false);
    expect(isPaymentState(minimal, "a")).toBe(false);
  });
  test("warns on unreachable states and non-terminal dead ends while staying valid", () => {
    const def: WorkflowDefinition = {
      id: "warnings",
      states: ["start", "dead", "orphan"],
      initial: "start",
      transitions: { start: ["dead"], dead: [], orphan: [] },
      terminalStates: [],
    };
    const v = validateWorkflowDefinition(def);
    expect(v.valid).toBe(true);
    expect(v.errors).toEqual([]);
    for (const warning of [
      "state 'orphan' is unreachable from initial 'start'",
      "state 'dead' has no outgoing transitions and is not declared terminal",
      "state 'orphan' has no outgoing transitions and is not declared terminal",
    ]) {
      expect(v.warnings).toContain(warning);
    }
    expect(buildWorkflow(def)).toBe(def);
  });
});
