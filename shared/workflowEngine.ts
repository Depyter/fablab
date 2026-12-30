// Generic, data-driven workflow engine. A workflow definition is plain data
// (states + transitions); FabLab's WORKSHOP/FABRICATION graphs are presets
// validated through this engine, and future event types can define their
// own pipelines without code changes.

export interface TransitionRule {
  to: string;
  /** Actor kinds allowed to fire this transition. Undefined = any actor. */
  actors?: ReadonlyArray<string>;
  /** Named guard id; the caller supplies guard results in evaluateTransition. */
  guard?: string;
}

export interface WorkflowTimer {
  fromState: string;
  /** Fire once the workflow has been in `fromState` for this many minutes. */
  afterMinutes: number;
  toState?: string;
  effectId?: string;
}

export interface WorkflowDefinition {
  id: string;
  states: ReadonlyArray<string>;
  initial: string;
  transitions: Record<string, ReadonlyArray<string>>;
  terminalStates?: ReadonlyArray<string>;
  paymentStates?: ReadonlyArray<string>;
  /**
   * Optional per-transition rules (actors/guards). When rules exist for a
   * source state they are authoritative for that source: a target with no
   * rule is not allowed, even if listed in `transitions`.
   */
  transitionRules?: Record<string, ReadonlyArray<TransitionRule>>;
  /** Effects emitted on allowed transitions, keyed "from->to". */
  effects?: Record<string, ReadonlyArray<string>>;
  /** Compensation effects emitted when entering the keyed state (e.g. on cancel). */
  compensations?: Record<string, ReadonlyArray<string>>;
  timers?: ReadonlyArray<WorkflowTimer>;
}

export interface WorkflowValidation {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

function validateIdentity(
  def: WorkflowDefinition,
  stateSet: Set<string>,
  errors: string[],
): void {
  if (!def.id) errors.push("id must not be empty");
  if (def.states.length === 0) errors.push("states must not be empty");
  if (stateSet.size !== def.states.length)
    errors.push("states contain duplicates");
  if (!stateSet.has(def.initial))
    errors.push(`initial state '${def.initial}' is not in states`);
}

function validateTransitions(
  def: WorkflowDefinition,
  stateSet: Set<string>,
  errors: string[],
): void {
  for (const [from, targets] of Object.entries(def.transitions)) {
    if (!stateSet.has(from))
      errors.push(`transition source '${from}' is not a state`);
    for (const to of targets) {
      if (!stateSet.has(to))
        errors.push(
          `transition target '${to}' (from '${from}') is not a state`,
        );
    }
    if (new Set(targets).size !== targets.length) {
      errors.push(`transition targets from '${from}' contain duplicates`);
    }
  }
}

function validateTerminalStates(
  def: WorkflowDefinition,
  stateSet: Set<string>,
  errors: string[],
): void {
  for (const s of def.terminalStates ?? []) {
    if (!stateSet.has(s)) errors.push(`terminal state '${s}' is not a state`);
    if (
      (def.transitions[s] ?? []).length > 0 ||
      (def.transitionRules?.[s] ?? []).length > 0
    ) {
      errors.push(`terminal state '${s}' must not have outgoing transitions`);
    }
  }
}

function validatePaymentStates(
  def: WorkflowDefinition,
  stateSet: Set<string>,
  errors: string[],
): void {
  for (const s of def.paymentStates ?? []) {
    if (!stateSet.has(s)) errors.push(`payment state '${s}' is not a state`);
  }
}

function validateTransitionRules(
  def: WorkflowDefinition,
  stateSet: Set<string>,
  errors: string[],
): void {
  for (const [from, rules] of Object.entries(def.transitionRules ?? {})) {
    if (!stateSet.has(from))
      errors.push(`transitionRules source '${from}' is not a state`);
    const seenTargets = new Set<string>();
    for (const rule of rules) {
      if (!stateSet.has(rule.to)) {
        errors.push(
          `transitionRules target '${rule.to}' (from '${from}') is not a state`,
        );
      } else if (!(def.transitions[from] ?? []).includes(rule.to)) {
        errors.push(
          `transitionRules target '${rule.to}' (from '${from}') is not in transitions`,
        );
      }
      if (seenTargets.has(rule.to)) {
        errors.push(
          `transitionRules targets from '${from}' contain duplicates`,
        );
      }
      seenTargets.add(rule.to);
      if (rule.actors !== undefined && rule.actors.length === 0) {
        errors.push(
          `transitionRules ${from}->${rule.to} declares an empty actors list`,
        );
      }
    }
  }
}

function validateStatePairKey(
  kind: string,
  key: string,
  stateSet: Set<string>,
  errors: string[],
): void {
  const parts = key.split("->");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    errors.push(`${kind} key '${key}' must look like 'from->to'`);
    return;
  }
  if (!stateSet.has(parts[0]))
    errors.push(`${kind} key '${key}' source is not a state`);
  if (!stateSet.has(parts[1]))
    errors.push(`${kind} key '${key}' target is not a state`);
}

function validateEffects(
  def: WorkflowDefinition,
  stateSet: Set<string>,
  errors: string[],
): void {
  for (const key of Object.keys(def.effects ?? {})) {
    validateStatePairKey("effects", key, stateSet, errors);
  }
}

function validateCompensations(
  def: WorkflowDefinition,
  stateSet: Set<string>,
  errors: string[],
): void {
  for (const key of Object.keys(def.compensations ?? {})) {
    if (!stateSet.has(key))
      errors.push(`compensations key '${key}' is not a state`);
  }
}

function validateTimers(
  def: WorkflowDefinition,
  stateSet: Set<string>,
  errors: string[],
): void {
  for (const timer of def.timers ?? []) {
    if (!stateSet.has(timer.fromState)) {
      errors.push(`timer fromState '${timer.fromState}' is not a state`);
    }
    if (!Number.isInteger(timer.afterMinutes) || timer.afterMinutes < 1) {
      errors.push(
        `timer afterMinutes must be a positive integer, got ${timer.afterMinutes}`,
      );
    }
    if (timer.toState !== undefined) {
      if (!stateSet.has(timer.toState)) {
        errors.push(`timer toState '${timer.toState}' is not a state`);
      } else if (
        !(def.transitions[timer.fromState] ?? []).includes(timer.toState)
      ) {
        errors.push(
          `timer transition ${timer.fromState}->${timer.toState} is not in transitions`,
        );
      }
    }
  }
}

function collectWorkflowWarnings(
  def: WorkflowDefinition,
  warnings: string[],
): void {
  const reachable = new Set(reachableStates(def, def.initial));
  for (const s of def.states) {
    if (!reachable.has(s))
      warnings.push(
        `state '${s}' is unreachable from initial '${def.initial}'`,
      );
    if (
      (def.transitions[s] ?? []).length === 0 &&
      (def.transitionRules?.[s] ?? []).length === 0 &&
      !(def.terminalStates ?? []).includes(s)
    ) {
      warnings.push(
        `state '${s}' has no outgoing transitions and is not declared terminal`,
      );
    }
  }
}

export function validateWorkflowDefinition(
  def: WorkflowDefinition,
): WorkflowValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  const stateSet = new Set(def.states);

  validateIdentity(def, stateSet, errors);
  validateTransitions(def, stateSet, errors);
  validateTerminalStates(def, stateSet, errors);
  validatePaymentStates(def, stateSet, errors);
  validateTransitionRules(def, stateSet, errors);
  validateEffects(def, stateSet, errors);
  validateCompensations(def, stateSet, errors);
  validateTimers(def, stateSet, errors);
  collectWorkflowWarnings(def, warnings);

  return { valid: errors.length === 0, errors, warnings };
}

/** Throws if the definition has errors (warnings are allowed). Returns the definition. */
export function buildWorkflow(def: WorkflowDefinition): WorkflowDefinition {
  const v = validateWorkflowDefinition(def);
  if (!v.valid) {
    throw new Error(`Invalid workflow '${def.id}': ${v.errors.join("; ")}`);
  }
  return def;
}

function findRule(
  rules: ReadonlyArray<TransitionRule> | undefined,
  to: string,
): TransitionRule | undefined {
  return rules?.find((rule) => rule.to === to);
}

function isActorAllowed(
  rule: TransitionRule,
  actor: string | undefined,
): boolean {
  if (rule.actors === undefined) return true;
  return actor !== undefined && rule.actors.includes(actor);
}

/**
 * True when the transition is structurally declared and, for actor-restricted
 * rules, the supplied actor is allowed. Actor-restricted rules fail closed
 * when no actor is supplied, matching evaluateTransition.
 */
export function canTransition(
  def: WorkflowDefinition,
  from: string,
  to: string,
  actor?: string,
): boolean {
  const rules = def.transitionRules?.[from];
  if (rules) {
    const rule = findRule(rules, to);
    if (!rule) return false;
    return isActorAllowed(rule, actor);
  }
  return (def.transitions[from] ?? []).includes(to);
}

export type TransitionDenial =
  "unknown-transition" | "actor-not-allowed" | `guard-failed:${string}`;

export interface TransitionEvaluation {
  allowed: boolean;
  reasons: TransitionDenial[];
  effects: string[];
  compensations: string[];
}

/**
 * Full transition evaluation: structural legality + actor + named guards
 * (caller supplies guard booleans). On success, returns the declared
 * effects for this transition plus compensations for entering `to`.
 */
export function evaluateTransition(
  def: WorkflowDefinition,
  args: {
    from: string;
    to: string;
    actor?: string;
    guards?: Record<string, boolean>;
  },
): TransitionEvaluation {
  const denied = (reasons: TransitionDenial[]): TransitionEvaluation => ({
    allowed: false,
    reasons,
    effects: [],
    compensations: [],
  });
  const rules = def.transitionRules?.[args.from];
  if (rules) {
    const rule = findRule(rules, args.to);
    if (!rule) return denied(["unknown-transition"]);
    if (!isActorAllowed(rule, args.actor)) {
      return denied(["actor-not-allowed"]);
    }
    if (rule.guard !== undefined && args.guards?.[rule.guard] !== true) {
      return denied([`guard-failed:${rule.guard}`]);
    }
  } else if (!(def.transitions[args.from] ?? []).includes(args.to)) {
    return denied(["unknown-transition"]);
  }
  return {
    allowed: true,
    reasons: [],
    effects: [...(def.effects?.[`${args.from}->${args.to}`] ?? [])],
    compensations: [...(def.compensations?.[args.to] ?? [])],
  };
}

/** Timers due at `now` given the workflow entered `currentState` at `enteredAt`. */
export function computeDueTimers(
  def: WorkflowDefinition,
  args: { currentState: string; enteredAt: number; now: number },
): Array<WorkflowTimer & { dueAt: number }> {
  return (def.timers ?? [])
    .filter((t) => t.fromState === args.currentState)
    .map((t) => ({ ...t, dueAt: args.enteredAt + t.afterMinutes * 60_000 }))
    .filter((t) => args.now >= t.dueAt)
    .sort((a, b) => a.dueAt - b.dueAt);
}

export function transitionOrThrow(
  def: WorkflowDefinition,
  from: string,
  to: string,
  actor?: string,
): string {
  if (!canTransition(def, from, to, actor)) {
    throw new Error(
      `Invalid transition in workflow '${def.id}': ${from} -> ${to}`,
    );
  }
  return to;
}

export function isTerminalState(
  def: WorkflowDefinition,
  state: string,
): boolean {
  return (def.terminalStates ?? []).includes(state);
}

export function isPaymentState(
  def: WorkflowDefinition,
  state: string,
): boolean {
  return (def.paymentStates ?? []).includes(state);
}

/** All states reachable from `from` (including `from`), in definition order. */
export function reachableStates(
  def: WorkflowDefinition,
  from: string,
): string[] {
  const seen = new Set<string>([from]);
  const queue = [from];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur === undefined) break;
    for (const next of def.transitions[cur] ?? []) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(next);
      }
    }
  }
  return def.states.filter((s) => seen.has(s));
}
