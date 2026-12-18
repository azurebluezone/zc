// Phase J tests: planning module — divide before work.
// Static proof (core has no host imports, no Bengali) + factory
// validation + derived plans (real pool + real router selector) +
// explicit-plan validation (every fail-closed reason) + the gate
// (planGate / assertPlanned / guardedExecute) + executor integration:
// an unplanned request is refused BEFORE any agent call (counting
// stub runAgent proves zero calls), and a planned mission runs.
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const planning = require("./planning.js");
const router = require("../mission/mission-router.js");
const executor = require("../mission/mission-executor.js");

const SRC = fs.readFileSync(path.join(__dirname, "planning.js"), "utf8");

const PERSONA_DIR = path.join(__dirname, "..", "..", "lib", "foundation", "personas");
const POOL = fs
  .readdirSync(PERSONA_DIR)
  .filter((f) => f.endsWith(".json"))
  .sort()
  .map((f) => JSON.parse(fs.readFileSync(path.join(PERSONA_DIR, f), "utf8")));

let pass = 0;
function ok(cond, label) {
  assert.ok(cond, label);
  pass += 1;
  console.log("  PASS " + label);
}

function eq(actual, expected, label) {
  assert.deepEqual(actual, expected, label);
  pass += 1;
  console.log("  PASS " + label);
}

function throwsSync(fn, pattern, label) {
  assert.throws(fn, pattern, label);
  pass += 1;
  console.log("  PASS " + label);
}

function reasonHas(plan, fragment, label) {
  ok(
    plan.reasons.some((r) => String(r).includes(fragment)),
    label + " (reasons: " + plan.reasons.join(" | ") + ")",
  );
}

function makePlanner(overrides = {}) {
  return planning.createPlanner({
    pool: POOL,
    selectMissionAgents: router.selectMissionAgents,
    ...overrides,
  });
}

function countingRunAgent(counter) {
  return async (agentId, _messages, c) => {
    counter.calls.push(agentId);
    if (c) c.callsUsed += 1;
    return { ok: true, answer: "Answer from " + agentId + " with evidence, tested, see `server/api.js` line 12." };
  };
}

// ── Static proof ──────────────────────────────────────────────────────────
ok(!SRC.includes("require("), "static: core has no require calls");
ok(!/[\u0980-\u09FF]/.test(SRC), "static: no Bengali characters in core");

// ── Factory validation ────────────────────────────────────────────────────
throwsSync(() => planning.createPlanner({}), /pool must be a non-empty array/, "factory: missing pool throws");
throwsSync(
  () => planning.createPlanner({ pool: [], selectMissionAgents: router.selectMissionAgents }),
  /pool must be a non-empty array/,
  "factory: empty pool throws",
);
throwsSync(
  () =>
    planning.createPlanner({
      pool: [{ domain: "architecture", triggers: [] }],
      selectMissionAgents: router.selectMissionAgents,
    }),
  /needs a non-empty string id/,
  "factory: pool entry without id throws",
);
throwsSync(
  () =>
    planning.createPlanner({
      pool: [
        { id: "code-guru", domain: "architecture", triggers: [] },
        { id: "code-guru", domain: "security", triggers: [] },
      ],
      selectMissionAgents: router.selectMissionAgents,
    }),
  /duplicate persona id/,
  "factory: duplicate persona id throws",
);
throwsSync(
  () =>
    planning.createPlanner({
      pool: [{ id: "code-guru", domain: "architecture" }],
      selectMissionAgents: router.selectMissionAgents,
    }),
  /needs a triggers array/,
  "factory: pool entry without triggers throws",
);
throwsSync(
  () => planning.createPlanner({ pool: POOL }),
  /selectMissionAgents must be a function/,
  "factory: missing selector throws",
);
throwsSync(
  () => planning.createPlanner({ pool: POOL, selectMissionAgents: "not-a-function" }),
  /selectMissionAgents must be a function/,
  "factory: non-function selector throws",
);
throwsSync(
  () => planning.createPlanner({ pool: POOL, selectMissionAgents: router.selectMissionAgents, budget: { maxAgents: 0 } }),
  /budget.maxAgents must be a positive integer/,
  "factory: maxAgents 0 throws",
);

// ── Derived plans (real pool + real selector) ─────────────────────────────
const planner = makePlanner();
const archGoal = "refactor the architecture following SOLID design pattern";
const archPlan = planner.createPlan(archGoal);
ok(archPlan.valid, "derived: architecture goal yields a valid plan");
eq(archPlan.subtasks.length, 4, "derived: 4 subtasks (3 analysis + combine)");
eq(
  archPlan.subtasks.map((s) => s.owner),
  ["code-guru", "bug-hunter", "qa-tyrant", "qa-tyrant"],
  "derived: owners in selector order, combiner last (also an analysis owner)",
);
eq(archPlan.subtasks[3].kind, "combine", "derived: last subtask is the combine step");
eq(archPlan.subtasks[3].owner, "qa-tyrant", "derived: combiner is qa-tyrant");
eq(archPlan.subtasks[3].dependsOn, ["t1", "t2", "t3"], "derived: combine depends on all analysis subtasks");
eq(archPlan.subtasks[0].verify, "code-claims", "derived: code-guru subtask uses code-claims verification");
eq(archPlan.subtasks[1].verify, "code-claims", "derived: bug-hunter subtask uses code-claims verification");
eq(archPlan.subtasks[2].verify, "evidence", "derived: qa-tyrant analysis subtask uses evidence verification");
eq(archPlan.subtasks[3].verify, "final-combine", "derived: combine subtask uses final-combine verification");
eq(archPlan.totalBudget, 10, "derived: total budget 3N+1 = 10 for 3 agents + combine");
eq(archPlan.ceiling, 17, "derived: ceiling 5N+2 = 17 for 3 distinct owners");
eq(archPlan.combiner, "qa-tyrant", "derived: plan.combiner is qa-tyrant");
eq(archPlan.reasons, [], "derived: no reasons on a valid plan");
ok(
  JSON.stringify(planner.createPlan(archGoal)) === JSON.stringify(archPlan),
  "derived: same goal twice gives the identical plan (deterministic)",
);

const noTrigger = planner.createPlan("hello there friend");
ok(noTrigger.valid, "derived: no-trigger goal is still valid (priority fill)");
ok(noTrigger.subtasks.length >= 3, "derived: no-trigger goal still gets analysis + combine");
eq(noTrigger.subtasks[noTrigger.subtasks.length - 1].kind, "combine", "derived: no-trigger plan ends with combine");

const docPlan = planner.createPlan("write the README documentation and API docs");
ok(docPlan.valid, "derived: documentation goal yields a valid plan");
ok(
  docPlan.subtasks.some((s) => s.owner === "doc-king" && s.verify === "evidence"),
  "derived: doc-king subtask uses evidence verification (not code-claims)",
);

const secPlan = planner.createPlan("fix the security vulnerability and XSS injection");
ok(secPlan.valid, "derived: security goal yields a valid plan");
ok(
  secPlan.subtasks.some((s) => s.owner === "security-hero" && s.verify === "code-claims"),
  "derived: security-hero subtask uses code-claims verification",
);

const perfPlan = planner.createPlan("fix the performance latency and caching");
ok(perfPlan.valid, "derived: performance goal yields a valid plan");
ok(
  perfPlan.subtasks.some((s) => s.owner === "perf-wizard" && s.verify === "code-claims"),
  "derived: perf-wizard subtask uses code-claims verification",
);

// Topological order holds for every derived plan: each dependency is
// listed before the subtask that needs it.
for (const p of [archPlan, noTrigger, docPlan, secPlan, perfPlan]) {
  const seen = new Set();
  for (const s of p.subtasks) {
    ok(s.dependsOn.every((d) => seen.has(d)), "derived: topo order holds for " + p.goal.slice(0, 20));
    seen.add(s.id);
  }
}

// Budget override: maxAgents 2 caps the derived agent set.
const smallPlanner = makePlanner({ budget: { maxAgents: 2 } });
const smallPlan = smallPlanner.createPlan(archGoal);
ok(smallPlan.valid, "derived: budget override maxAgents 2 still yields a valid plan");
eq(smallPlan.agents.length, 2, "derived: budget override caps distinct agents at 2");
eq(smallPlan.totalBudget, 7, "derived: capped plan still costs 3N+1 = 7");

// A planner whose budget cannot run a mission fails closed at derive
// time instead of producing a plan the executor cannot run.
const oneAgentPlanner = makePlanner({ budget: { maxAgents: 1 } });
const oneAgentPlan = oneAgentPlanner.createPlan(archGoal);
ok(!oneAgentPlan.valid, "derived: maxAgents 1 cannot derive a mission plan");
reasonHas(oneAgentPlan, "selection-failed", "derived: maxAgents 1 plan says selection-failed");

// ── Explicit plans: validation ────────────────────────────────────────────
const chain = planner.createPlan("do the thing", {
  subtasks: [
    { id: "b", title: "Second", owner: "doc-king", dependsOn: ["a"], budget: 1 },
    { id: "a", title: "First", owner: "code-guru", dependsOn: [], budget: 1 },
  ],
});
ok(chain.valid, "explicit: reversed chain is valid");
eq(
  chain.subtasks.map((s) => s.id),
  ["a", "b"],
  "explicit: chain is ordered dependency-first, not input order",
);
eq(chain.totalBudget, 2, "explicit: total budget is the sum");
eq(chain.ceiling, 12, "explicit: ceiling 5N+2 = 12 for 2 owners");

const cycle = planner.createPlan("do the thing", {
  subtasks: [
    { id: "a", title: "A", owner: "code-guru", dependsOn: ["b"], budget: 1 },
    { id: "b", title: "B", owner: "doc-king", dependsOn: ["a"], budget: 1 },
  ],
});
ok(!cycle.valid, "explicit: circular dependencies make the plan invalid");
reasonHas(cycle, "circular-dependency", "explicit: cycle reason names the loop");

const selfDep = planner.createPlan("do the thing", {
  subtasks: [{ id: "a", title: "A", owner: "code-guru", dependsOn: ["a"], budget: 1 }],
});
ok(!selfDep.valid, "explicit: self-dependency is invalid");
reasonHas(selfDep, "self-dependency", "explicit: self-dependency reason");

const unknownDep = planner.createPlan("do the thing", {
  subtasks: [{ id: "a", title: "A", owner: "code-guru", dependsOn: ["zzz"], budget: 1 }],
});
ok(!unknownDep.valid, "explicit: dependency on a missing subtask is invalid");
reasonHas(unknownDep, "unknown-dependency", "explicit: unknown-dependency reason");

const unknownOwner = planner.createPlan("do the thing", {
  subtasks: [{ id: "a", title: "A", owner: "ghost", dependsOn: [], budget: 1 }],
});
ok(!unknownOwner.valid, "explicit: unknown owner is invalid");
reasonHas(unknownOwner, "unknown-owner", "explicit: unknown-owner reason");

const noBudget = planner.createPlan("do the thing", {
  subtasks: [{ id: "a", title: "A", owner: "code-guru", dependsOn: [] }],
});
ok(!noBudget.valid, "explicit: subtask without a budget is invalid");
reasonHas(noBudget, "invalid-budget", "explicit: missing budget reason");

const zeroBudget = planner.createPlan("do the thing", {
  subtasks: [{ id: "a", title: "A", owner: "code-guru", dependsOn: [], budget: 0 }],
});
ok(!zeroBudget.valid, "explicit: budget 0 is invalid");
reasonHas(zeroBudget, "invalid-budget", "explicit: zero budget reason");

const fracBudget = planner.createPlan("do the thing", {
  subtasks: [{ id: "a", title: "A", owner: "code-guru", dependsOn: [], budget: 1.5 }],
});
ok(!fracBudget.valid, "explicit: fractional budget is invalid");
reasonHas(fracBudget, "invalid-budget", "explicit: fractional budget reason");

const dupIds = planner.createPlan("do the thing", {
  subtasks: [
    { id: "a", title: "A", owner: "code-guru", dependsOn: [], budget: 1 },
    { id: "a", title: "A again", owner: "doc-king", dependsOn: [], budget: 1 },
  ],
});
ok(!dupIds.valid, "explicit: duplicate subtask ids are invalid");
reasonHas(dupIds, "duplicate-subtask-id", "explicit: duplicate id reason");

const emptyPlan = planner.createPlan("do the thing", { subtasks: [] });
ok(!emptyPlan.valid, "explicit: empty subtask list is invalid");
reasonHas(emptyPlan, "empty-plan", "explicit: empty-plan reason");

const tooMany = planner.createPlan("do the thing", {
  subtasks: [
    { id: "a", title: "A", owner: "code-guru", dependsOn: [], budget: 1 },
    { id: "b", title: "B", owner: "bug-hunter", dependsOn: [], budget: 1 },
    { id: "c", title: "C", owner: "security-hero", dependsOn: [], budget: 1 },
    { id: "d", title: "D", owner: "perf-wizard", dependsOn: [], budget: 1 },
    { id: "e", title: "E", owner: "doc-king", dependsOn: [], budget: 1 },
  ],
});
ok(!tooMany.valid, "explicit: 5 distinct owners exceed the 4-agent cap");
reasonHas(tooMany, "too-many-agents", "explicit: too-many-agents reason");

const overBudget = planner.createPlan("do the thing", {
  subtasks: [{ id: "a", title: "A", owner: "code-guru", dependsOn: [], budget: 8 }],
});
ok(!overBudget.valid, "explicit: total over the 5N+2 ceiling is invalid");
reasonHas(overBudget, "over-call-budget", "explicit: over-call-budget reason");

const noTitle = planner.createPlan("do the thing", {
  subtasks: [{ id: "a", owner: "code-guru", dependsOn: [], budget: 1 }],
});
ok(!noTitle.valid, "explicit: missing title is invalid");
reasonHas(noTitle, "missing-title", "explicit: missing-title reason");

const noId = planner.createPlan("do the thing", {
  subtasks: [{ title: "A", owner: "code-guru", dependsOn: [], budget: 1 }],
});
ok(!noId.valid, "explicit: missing id is invalid");
reasonHas(noId, "missing-subtask-id", "explicit: missing-subtask-id reason");

const badKind = planner.createPlan("do the thing", {
  subtasks: [{ id: "a", title: "A", owner: "code-guru", dependsOn: [], budget: 1, kind: "sideways" }],
});
ok(!badKind.valid, "explicit: unknown kind is invalid");
reasonHas(badKind, "invalid-kind", "explicit: invalid-kind reason");

const badVerify = planner.createPlan("do the thing", {
  subtasks: [{ id: "a", title: "A", owner: "code-guru", dependsOn: [], budget: 1, verify: "vibes" }],
});
ok(!badVerify.valid, "explicit: unknown verify rule is invalid");
reasonHas(badVerify, "invalid-verify", "explicit: invalid-verify reason");

const badSpec = planner.createPlan("do the thing", { subtasks: ["not-an-object"] });
ok(!badSpec.valid, "explicit: non-object spec is invalid");
reasonHas(badSpec, "invalid-subtask", "explicit: invalid-subtask reason");

const emptyGoal = planner.createPlan("   ");
ok(!emptyGoal.valid, "goal: blank goal is invalid");
reasonHas(emptyGoal, "empty-goal", "goal: empty-goal reason");

const nonStringGoal = planner.createPlan(42);
ok(!nonStringGoal.valid, "goal: non-string goal is invalid");
reasonHas(nonStringGoal, "invalid-goal", "goal: non-string goal reason");

const badSubtasks = planner.createPlan("do the thing", { subtasks: "not-an-array" });
ok(!badSubtasks.valid, "explicit: non-array subtasks is invalid");
reasonHas(badSubtasks, "invalid-subtasks", "explicit: invalid-subtasks reason");

// A caller-chosen verify rule is kept, not overwritten by the default.
const keptVerify = planner.createPlan("do the thing", {
  subtasks: [{ id: "a", title: "A", owner: "code-guru", dependsOn: [], budget: 1, verify: "evidence" }],
});
ok(keptVerify.valid, "explicit: caller-chosen verify rule is accepted");
eq(keptVerify.subtasks[0].verify, "evidence", "explicit: caller-chosen verify is kept");

// A single-owner explicit plan is valid: the planner does not force a
// mission shape on a caller who planned one subtask.
const single = planner.createPlan("do the thing", {
  subtasks: [{ id: "a", title: "A", owner: "code-guru", dependsOn: [], budget: 1 }],
});
ok(single.valid, "explicit: one-subtask plan is valid");
eq(single.combiner, null, "explicit: one-subtask plan has no combiner");

// ── The gate ──────────────────────────────────────────────────────────────
const gateOk = planner.planGate(archPlan);
eq(gateOk, { ok: true, reasons: [] }, "gate: valid plan passes");

const gateBad = planner.planGate(cycle);
ok(!gateBad.ok, "gate: circular plan is refused");
ok(gateBad.reasons.some((r) => r.includes("circular-dependency")), "gate: refusal carries the reason");

eq(planner.planGate(null), { ok: false, reasons: ["no-plan"] }, "gate: null plan is refused as no-plan");
eq(planner.planGate("x"), { ok: false, reasons: ["no-plan"] }, "gate: non-object plan is refused as no-plan");
eq(
  planner.planGate({ valid: true, subtasks: [], reasons: [] }),
  { ok: false, reasons: ["empty-plan"] },
  "gate: valid flag with zero subtasks is refused",
);
eq(
  planner.planGate({ valid: true, subtasks: [{ id: "a" }], reasons: ["stale"] }),
  { ok: false, reasons: ["stale"] },
  "gate: valid flag with leftover reasons is refused",
);

eq(planner.assertPlanned(archPlan), archPlan, "gate: assertPlanned returns the valid plan");
throwsSync(() => planner.assertPlanned(cycle), /no valid plan: circular-dependency/, "gate: assertPlanned throws on an invalid plan");

let guardedCalls = 0;
const refused = planner.guardedExecute(cycle, () => {
  guardedCalls += 1;
  return "ran";
});
eq(refused, { ok: false, reason: "no-valid-plan", reasons: cycle.reasons }, "gate: guardedExecute refuses an invalid plan");
eq(guardedCalls, 0, "gate: guardedExecute never calls execute on refusal");

const ran = planner.guardedExecute(archPlan, () => "ran-ok");
eq(ran, "ran-ok", "gate: guardedExecute runs execute on a valid plan and returns its value");
throwsSync(
  () => planner.guardedExecute(archPlan, "not-a-function"),
  /execute must be a function/,
  "gate: guardedExecute throws when execute is not a function",
);

// ── Executor integration (UX): refused before ANY agent call ──────────────
// Phase AQ: the executor is async now, so this section awaits. The gate
// itself stays synchronous — guardedExecute returns the executor's
// promise, and awaiting a refused (non-promise) result is a no-op.
(async () => {
  const missionGoal = "refactor the architecture following SOLID design pattern";
  const missionPlan = planner.createPlan(missionGoal);
  ok(missionPlan.valid, "ux: mission goal plans valid");

  const refusedCounter = { calls: [] };
  const refusedResult = await planner.guardedExecute(cycle, () =>
    executor.executeMission(
      missionGoal,
      POOL,
      countingRunAgent(refusedCounter),
      { sanitize: (s) => s },
    ),
  );
  ok(!refusedResult.ok, "ux: unplanned mission is refused");
  eq(refusedResult.reason, "no-valid-plan", "ux: refusal reason is no-valid-plan");
  eq(refusedCounter.calls.length, 0, "ux: refused mission makes ZERO agent calls");

  const plannedCounter = { calls: [] };
  const plannedResult = await planner.guardedExecute(missionPlan, () =>
    executor.executeMission(
      missionGoal,
      POOL,
      countingRunAgent(plannedCounter),
      { sanitize: (s) => s },
    ),
  );
  ok(plannedResult.ok, "ux: planned mission runs");
  ok(plannedCounter.calls.length > 0, "ux: planned mission actually calls agents");
  ok(
    plannedResult.callsUsed <= missionPlan.ceiling,
    "ux: planned mission callsUsed (" + plannedResult.callsUsed + ") stays inside the plan ceiling (" + missionPlan.ceiling + ")",
  );
  ok(
    typeof plannedResult.final === "string" && plannedResult.final.length > 0,
    "ux: planned mission returns a final answer",
  );

  // Full flow in one breath: goal -> plan -> gate -> execute -> answer.
  const flowCounter = { calls: [] };
  const flowPlan = planner.createPlan("fix the security vulnerability and XSS injection");
  planner.assertPlanned(flowPlan);
  const flowResult = await planner.guardedExecute(flowPlan, () =>
    executor.executeMission(
      "fix the security vulnerability and XSS injection",
      POOL,
      countingRunAgent(flowCounter),
      { sanitize: (s) => s },
    ),
  );
  ok(flowResult.ok, "ux: full flow goal -> plan -> gate -> execute succeeds");
  ok(flowCounter.calls.length > 0, "ux: full flow calls agents");
  eq(
    flowResult.agents.length,
    flowPlan.agents.length,
    "ux: executed agents match the planned agents",
  );

  console.log("\nPlanning: " + pass + " tests passed");
})().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
