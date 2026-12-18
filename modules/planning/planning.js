// Planning module — Phase J.
// REFERENCE-ONLY (Phase AR, audit 16 / review F-03): api.js never
// requires this module — no plan gate runs before live work. It is kept
// as the reference implementation of plan-before-work (planGate /
// assertPlanned / guardedExecute). Wiring it means calling planGate
// from the mission executor before its first agent call. Do not assume
// it runs in the live gateway.
// Divides a goal into ordered subtasks BEFORE any work starts. No work
// starts without a plan: the planner is the gate the executor calls
// before its first agent call (planGate / assertPlanned / guardedExecute).
//
// Deterministic: same goal in -> same plan out. No model call, no clock,
// no randomness. The planner never calls an agent and never runs a
// subtask; it only plans. Phase K (build) runs one subtask at a time.
//
// How a goal becomes subtasks (derived path): the planner asks the
// injected mission selector (mission mission-router selectMissionAgents)
// which agents match the goal, then makes one analysis subtask per agent
// plus one combine subtask owned by the combiner, depending on all
// analysis subtasks. The selector is injected so the trigger-matching
// rule lives in exactly one place (the router); this file never
// re-implements scoring. The persona pool is injected the same way.
//
// Budgets follow the Phase D mission shape: one agent costs at most 3
// calls (phase1 + debate + challenge) and the combiner costs 1 more
// (phase3), so a derived plan for N agents costs 3N+1 — inside the
// 5N+2 mission ceiling (mission-router estimateMissionCalls). The
// ceiling constants are copied here with a citation; a shared budget
// module is a puzzle note, not this phase's scope.
//
// A plan is valid only when every check passes. Anything else returns
// valid: false with reasons — never a silently runnable plan.
"use strict";

// Mission budget constants, copied from mission mission-router.js
// (DEFAULT_BUDGET + estimateMissionCalls: 5N+2). Shared budget module
// is an open puzzle note; until then the numbers live in both places
// and the tests pin them equal.
const MAX_PLAN_AGENTS = 4;
const MAX_PLAN_CALLS = 22;
const CALLS_PER_AGENT = 5;
const CALLS_BASE = 2;
// Executor cost per agent: phase1 + debate + challenge (mission-executor).
const ANALYSIS_CALLS = 3;
// Combiner cost: phase3 only.
const COMBINE_CALLS = 1;

const KIND_ANALYSIS = "analysis";
const KIND_COMBINE = "combine";
const KINDS = [KIND_ANALYSIS, KIND_COMBINE];

const VERIFY_EVIDENCE = "evidence";
const VERIFY_CODE_CLAIMS = "code-claims";
const VERIFY_FINAL_COMBINE = "final-combine";
const VERIFY_RULES = [VERIFY_EVIDENCE, VERIFY_CODE_CLAIMS, VERIFY_FINAL_COMBINE];
// Domains whose work is code: their output is checked with the Phase D
// code-claim rules (path + line + test evidence). Every other domain
// is checked with the shared evidence rule (no claim without proof).
// The mapping is a judgment call, documented in PHASE-J-PLANNING.md.
const CODE_DOMAINS = ["architecture", "debugging", "performance", "security"];

class PlanningError extends Error {
  constructor(message) {
    super("planning: " + message);
    this.name = "PlanningError";
  }
}

function fail(message) {
  throw new PlanningError(message);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isPositiveInt(value) {
  return Number.isInteger(value) && value >= 1;
}

// Mission call ceiling for N distinct agents: 5N+2, capped at maxCalls.
function missionCeiling(agentCount, maxCalls) {
  return Math.min(CALLS_PER_AGENT * agentCount + CALLS_BASE, maxCalls);
}

function verifyFor(persona) {
  return CODE_DOMAINS.includes(persona.domain) ? VERIFY_CODE_CLAIMS : VERIFY_EVIDENCE;
}

function createPlanner(opts = {}) {
  if (!opts || typeof opts !== "object" || Array.isArray(opts)) fail("options must be an object");
  const pool = opts.pool;
  if (!Array.isArray(pool) || pool.length === 0) fail("pool must be a non-empty array");
  const poolById = new Map();
  for (const persona of pool) {
    if (!persona || typeof persona !== "object" || Array.isArray(persona)) {
      fail("pool entries must be objects");
    }
    if (!isNonEmptyString(persona.id)) fail("pool entry needs a non-empty string id");
    if (poolById.has(persona.id)) fail("duplicate persona id in pool: " + persona.id);
    if (!isNonEmptyString(persona.domain)) {
      fail("pool entry " + persona.id + " needs a non-empty string domain");
    }
    if (!Array.isArray(persona.triggers)) {
      fail("pool entry " + persona.id + " needs a triggers array");
    }
    poolById.set(persona.id, persona);
  }
  if (typeof opts.selectMissionAgents !== "function") {
    fail("selectMissionAgents must be a function");
  }
  const selectMissionAgents = opts.selectMissionAgents;
  const budget = { maxAgents: MAX_PLAN_AGENTS, maxCalls: MAX_PLAN_CALLS };
  if (opts.budget !== undefined) {
    if (!opts.budget || typeof opts.budget !== "object" || Array.isArray(opts.budget)) {
      fail("budget must be an object");
    }
    if (opts.budget.maxAgents !== undefined) {
      if (!isPositiveInt(opts.budget.maxAgents)) fail("budget.maxAgents must be a positive integer");
      budget.maxAgents = opts.budget.maxAgents;
    }
    if (opts.budget.maxCalls !== undefined) {
      if (!isPositiveInt(opts.budget.maxCalls)) fail("budget.maxCalls must be a positive integer");
      budget.maxCalls = opts.budget.maxCalls;
    }
  }

  // Normalize one caller-supplied subtask spec. Returns the normalized
  // subtask (null when the spec is not an object at all) plus reasons.
  // Unknown fields are ignored: a spec is data, not a contract, and the
  // fields that matter are all checked below.
  function normalizeSpec(spec) {
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
      return { subtask: null, reasons: ["invalid-subtask"] };
    }
    const reasons = [];
    const out = {};
    if (!isNonEmptyString(spec.id)) reasons.push("missing-subtask-id");
    else out.id = spec.id.trim();
    const label = out.id || "?";
    if (!isNonEmptyString(spec.title)) reasons.push("missing-title: " + label);
    else out.title = spec.title.trim();
    if (!isNonEmptyString(spec.owner)) reasons.push("missing-owner: " + label);
    else if (!poolById.has(spec.owner)) reasons.push("unknown-owner: " + spec.owner);
    else out.owner = spec.owner;
    if (!isPositiveInt(spec.budget)) reasons.push("invalid-budget: " + label);
    else out.budget = spec.budget;
    if (spec.dependsOn === undefined) out.dependsOn = [];
    else if (
      !Array.isArray(spec.dependsOn) ||
      spec.dependsOn.some((d) => typeof d !== "string" || d.trim().length === 0)
    ) {
      reasons.push("invalid-dependsOn: " + label);
    } else {
      out.dependsOn = [...new Set(spec.dependsOn.map((d) => d.trim()))];
    }
    if (spec.kind === undefined) out.kind = KIND_ANALYSIS;
    else if (!KINDS.includes(spec.kind)) reasons.push("invalid-kind: " + label);
    else out.kind = spec.kind;
    if (spec.verify === undefined) {
      out.verify =
        out.kind === KIND_COMBINE
          ? VERIFY_FINAL_COMBINE
          : out.owner
            ? verifyFor(poolById.get(out.owner))
            : VERIFY_EVIDENCE;
    } else if (!VERIFY_RULES.includes(spec.verify)) reasons.push("invalid-verify: " + label);
    else out.verify = spec.verify;
    return { subtask: out, reasons };
  }

  // Structural validation of a normalized subtask list. Returns reasons;
  // empty means the list is structurally sound (ordering is checked
  // separately, because a cycle is only visible while sorting).
  function validateSubtasks(list) {
    const reasons = [];
    if (list.length === 0) {
      reasons.push("empty-plan");
      return reasons;
    }
    const ids = new Set();
    for (const s of list) {
      if (ids.has(s.id)) reasons.push("duplicate-subtask-id: " + s.id);
      ids.add(s.id);
    }
    for (const s of list) {
      for (const dep of s.dependsOn) {
        if (dep === s.id) reasons.push("self-dependency: " + s.id);
        else if (!ids.has(dep)) reasons.push("unknown-dependency: " + s.id + " -> " + dep);
      }
    }
    const owners = new Set(list.map((s) => s.owner));
    if (owners.size > budget.maxAgents) {
      reasons.push("too-many-agents: " + owners.size + " > " + budget.maxAgents);
    }
    const total = list.reduce((sum, s) => sum + s.budget, 0);
    const ceiling = missionCeiling(owners.size, budget.maxCalls);
    if (total > ceiling) {
      reasons.push("over-call-budget: total " + total + " > ceiling " + ceiling);
    }
    return reasons;
  }

  // Kahn's algorithm. Ties break by input order, so the result is
  // deterministic for a given input list. Returns the ordered list plus
  // the ids that could not be emitted (a cycle, or dependents of one).
  function orderSubtasks(list) {
    const emitted = new Set();
    const ordered = [];
    while (ordered.length < list.length) {
      let progressed = false;
      for (const s of list) {
        if (emitted.has(s.id)) continue;
        if (s.dependsOn.every((d) => emitted.has(d))) {
          ordered.push(s);
          emitted.add(s.id);
          progressed = true;
        }
      }
      if (!progressed) break;
    }
    const unresolved = list.filter((s) => !emitted.has(s.id)).map((s) => s.id);
    return { ordered, unresolved };
  }

  // Derived path: selector output -> subtasks. One analysis subtask per
  // selected agent (in selector order), then one combine subtask owned
  // by the combiner, depending on every analysis subtask.
  function deriveSubtasks(goal) {
    let selection;
    try {
      selection = selectMissionAgents(goal, pool, {
        budget: { maxAgents: budget.maxAgents, maxCalls: budget.maxCalls },
      });
    } catch (error) {
      return { subtasks: [], reasons: ["selection-failed: " + error.message] };
    }
    if (!selection || !selection.ok) {
      return {
        subtasks: [],
        reasons: ["selection-failed: " + (selection && selection.reason ? selection.reason : "unknown")],
      };
    }
    const subtasks = [];
    selection.agents.forEach((agentId, index) => {
      const persona = poolById.get(agentId);
      subtasks.push({
        id: "t" + (index + 1),
        title: "Analyze [" + agentId + ": " + persona.domain + "]",
        owner: agentId,
        dependsOn: [],
        budget: ANALYSIS_CALLS,
        kind: KIND_ANALYSIS,
        verify: verifyFor(persona),
      });
    });
    if (selection.combiner) {
      subtasks.push({
        id: "t" + (subtasks.length + 1),
        title: "Combine and verify final answer",
        owner: selection.combiner,
        dependsOn: subtasks.map((s) => s.id),
        budget: COMBINE_CALLS,
        kind: KIND_COMBINE,
        verify: VERIFY_FINAL_COMBINE,
      });
    }
    return { subtasks, reasons: [] };
  }

  function planShape(goal, subtasks, reasons) {
    const owners = [...new Set(subtasks.map((s) => s.owner).filter(Boolean))];
    const totalBudget = subtasks.reduce((sum, s) => sum + (s.budget || 0), 0);
    const combinerSubtask = subtasks.find((s) => s.kind === KIND_COMBINE);
    return {
      valid: reasons.length === 0,
      goal,
      subtasks,
      totalBudget,
      ceiling: missionCeiling(owners.length, budget.maxCalls),
      agents: owners,
      combiner: combinerSubtask ? combinerSubtask.owner : null,
      reasons,
    };
  }

  function invalidPlan(goal, reasons, subtasks = []) {
    return {
      valid: false,
      goal: typeof goal === "string" ? goal : "",
      subtasks,
      totalBudget: subtasks.reduce((sum, s) => sum + (s.budget || 0), 0),
      ceiling: 0,
      agents: [...new Set(subtasks.map((s) => s.owner).filter(Boolean))],
      combiner: null,
      reasons,
    };
  }

  function buildPlan(goal, subtasks) {
    const reasons = validateSubtasks(subtasks);
    let ordered = subtasks;
    if (reasons.length === 0) {
      const sorted = orderSubtasks(subtasks);
      if (sorted.unresolved.length > 0) {
        reasons.push("circular-dependency: " + sorted.unresolved.join(", "));
      } else {
        ordered = sorted.ordered;
      }
    }
    return planShape(goal, ordered, reasons);
  }

  // One entry point. goal is a non-empty string. opts.subtasks, when
  // given, is a caller-supplied spec list (validated, never trusted);
  // when absent, subtasks are derived from the goal via the selector.
  function createPlan(goal, opts = {}) {
    if (typeof goal !== "string") return invalidPlan(goal, ["invalid-goal"]);
    if (goal.trim().length === 0) return invalidPlan(goal, ["empty-goal"]);
    if (opts.subtasks === undefined) {
      const derived = deriveSubtasks(goal);
      if (derived.reasons.length > 0) return invalidPlan(goal, derived.reasons);
      return buildPlan(goal, derived.subtasks);
    }
    if (!Array.isArray(opts.subtasks)) return invalidPlan(goal, ["invalid-subtasks"]);
    const normalized = [];
    const reasons = [];
    for (const spec of opts.subtasks) {
      const entry = normalizeSpec(spec);
      if (entry.subtask) normalized.push(entry.subtask);
      reasons.push(...entry.reasons);
    }
    if (reasons.length > 0) return invalidPlan(goal, reasons, normalized);
    return buildPlan(goal, normalized);
  }

  // The gate the executor calls before its first agent call. Pure check:
  // a plan is runnable only when it says valid, carries reasons: [] and
  // at least one subtask. Anything else is refused with reasons.
  function planGate(plan) {
    if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
      return { ok: false, reasons: ["no-plan"] };
    }
    if (plan.valid !== true) {
      return {
        ok: false,
        reasons:
          Array.isArray(plan.reasons) && plan.reasons.length > 0 ? plan.reasons : ["invalid-plan"],
      };
    }
    if (!Array.isArray(plan.subtasks) || plan.subtasks.length === 0) {
      return { ok: false, reasons: ["empty-plan"] };
    }
    if (Array.isArray(plan.reasons) && plan.reasons.length > 0) {
      return { ok: false, reasons: plan.reasons };
    }
    return { ok: true, reasons: [] };
  }

  // Throwing form of the gate, for callers that want fail-fast.
  function assertPlanned(plan) {
    const gate = planGate(plan);
    if (!gate.ok) fail("no valid plan: " + gate.reasons.join("; "));
    return plan;
  }

  // Runs execute() only when the gate passes. On refusal execute is
  // never called, so no agent call can happen before a valid plan.
  // The executor's wiring is: guardedExecute(plan, () => executeMission(...)).
  function guardedExecute(plan, execute) {
    const gate = planGate(plan);
    if (!gate.ok) return { ok: false, reason: "no-valid-plan", reasons: gate.reasons };
    if (typeof execute !== "function") fail("execute must be a function");
    return execute();
  }

  return { createPlan, planGate, assertPlanned, guardedExecute, validateSubtasks, orderSubtasks };
}

module.exports = {
  PlanningError,
  MAX_PLAN_AGENTS,
  MAX_PLAN_CALLS,
  ANALYSIS_CALLS,
  COMBINE_CALLS,
  VERIFY_EVIDENCE,
  VERIFY_CODE_CLAIMS,
  VERIFY_FINAL_COMBINE,
  createPlanner,
};
