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
  effects: {
    "new->review": ["notify-review"],
    "review->done": ["archive"],
  },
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
    expect(canTransition(valid, "new", "review")).toBe(false);
    expect(canTransition(valid, "new", "review", "staff")).toBe(true);
    expect(canTransition(valid, "new", "review", "owner")).toBe(false);
    expect(canTransition(valid, "new", "rejected", "owner")).toBe(true);
    expect(canTransition(valid, "new", "rejected", "member")).toBe(false);
    expect(
      evaluateTransition(valid, { from: "new", to: "review" }).reasons,
    ).toEqual(["actor-not-allowed"]);
    // Sources with rules are authoritative over the transitions graph.
    expect(canTransition(valid, "new", "done", "staff")).toBe(false);
    expect(canTransition(valid, "review", "done")).toBe(true);
    expect(canTransition(valid, "ghost", "done")).toBe(false);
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
      evaluateTransition(valid, {
        from: "new",
        to: "review",
        actor: "staff",
      }).reasons,
    ).toEqual(["guard-failed:assigned"]);
  });

  test("transitionOrThrow returns the target or throws an invalid-transition error", () => {
    expect(transitionOrThrow(valid, "new", "review", "staff")).toBe("review");
    expect(transitionOrThrow(valid, "new", "rejected", "owner")).toBe(
      "rejected",
    );
    expect(transitionOrThrow(valid, "review", "done")).toBe("done");
    expect(() => transitionOrThrow(valid, "new", "review")).toThrow(
      "Invalid transition in workflow 'intake': new -> review",
    );
    expect(() => transitionOrThrow(valid, "new", "done")).toThrow(
      "Invalid transition in workflow 'intake': new -> done",
    );
    expect(() => transitionOrThrow(valid, "ghost", "done")).toThrow(
      /Invalid transition in workflow 'intake': ghost -> done/,
    );
  });

  test("isTerminalState and isPaymentState respect optional declarations", () => {
    expect(isTerminalState(valid, "done")).toBe(true);
    expect(isTerminalState(valid, "rejected")).toBe(true);
    expect(isTerminalState(valid, "new")).toBe(false);
    expect(isTerminalState(valid, "review")).toBe(false);
    expect(isTerminalState(valid, "ghost")).toBe(false);

    expect(isPaymentState(valid, "done")).toBe(true);
    expect(isPaymentState(valid, "new")).toBe(false);
    expect(isPaymentState(valid, "review")).toBe(false);
    expect(isPaymentState(valid, "rejected")).toBe(false);
    expect(isPaymentState(valid, "ghost")).toBe(false);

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
    expect(v.warnings).toContain(
      "state 'orphan' is unreachable from initial 'start'",
    );
    expect(v.warnings).toContain(
      "state 'dead' has no outgoing transitions and is not declared terminal",
    );
    expect(v.warnings).toContain(
      "state 'orphan' has no outgoing transitions and is not declared terminal",
    );
    expect(buildWorkflow(def)).toBe(def);
  });
});
