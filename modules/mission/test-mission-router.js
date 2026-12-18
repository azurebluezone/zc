// Phase D tests: mission router + debate budget + single verification.
// Pool fixture: the real 9 persona JSONs from foundation/personas (domain +
// triggers from Phase A). No synthetic personas — routing must work on the
// real pool the server seeds from.
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const r = require("./mission-router.js");

const POOL = fs
  .readdirSync(path.join(__dirname, "..", "..", "lib", "foundation", "personas"))
  .filter((f) => f.endsWith(".json"))
  .map((f) => JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "lib", "foundation", "personas", f), "utf8")));

let pass = 0;
function ok(cond, label) {
  assert.ok(cond, label);
  pass += 1;
  console.log("  PASS " + label);
}

ok(POOL.length === 9, "pool has the real 9 personas");
ok(POOL.every((p) => Array.isArray(p.triggers) && p.triggers.length > 0), "every persona has triggers");

// ── Single-agent routing ──────────────────────────────────────────────────
let route = r.routeSingle("please refactor this function to follow SOLID design pattern", POOL);
ok(route.ok && route.agentId === "code-guru", "refactor + SOLID routes to code-guru");
ok(route.reason === "trigger-match" && route.matched.includes("SOLID"), "route reason names the trigger");

route = r.routeSingle("found an XSS vulnerability in the login form, possible injection", POOL);
ok(route.agentId === "security-hero", "XSS + injection routes to security-hero");

route = r.routeSingle("the app crashes on startup, stack trace shows a null pointer, find the root cause", POOL);
ok(route.agentId === "bug-hunter", "crash + stack trace routes to bug-hunter");

route = r.routeSingle("write unit tests and check coverage before release", POOL);
ok(route.agentId === "qa-tyrant", "tests + coverage routes to qa-tyrant");

route = r.routeSingle("my order is late, what is the delivery status and price?", POOL);
ok(route.agentId === "customer-experience-specialist", "delivery + price routes to cx specialist");

route = r.routeSingle("hello, how are you today?", POOL);
ok(route.agentId === "team-heart", "no trigger match falls back to the general agent");
ok(route.reason === "no-trigger-match:general-fallback", "fallback reason is explicit, not silent");

route = r.routeSingle("refactor the code", POOL, { agentId: "perf-wizard" });
ok(route.ok && route.agentId === "perf-wizard" && route.reason === "explicit-agent", "explicit agent id wins");

route = r.routeSingle("refactor the code", POOL, { agentId: "no-such-agent" });
ok(!route.ok && route.reason === "unknown-agent", "unknown explicit agent fails instead of guessing");

route = r.routeSingle("the checkout is slow and uses too much memory, profile the latency", POOL);
ok(route.agentId === "perf-wizard", "latency + memory routes to perf-wizard");

// ── Mission selection + debate budget ─────────────────────────────────────
let mission = r.selectMissionAgents("fix the slow checkout: it crashes, memory leak, security vulnerability, and needs tests", POOL);
ok(mission.ok, "multi-domain mission fits the budget");
ok(mission.agents.includes("bug-hunter"), "mission includes bug-hunter");
ok(mission.agents.includes("perf-wizard"), "mission includes perf-wizard");
ok(mission.agents.includes("security-hero"), "mission includes security-hero");
ok(mission.agents.includes("qa-tyrant"), "mission always includes the quality combiner");
ok(mission.agents.length <= r.DEFAULT_BUDGET.maxAgents, "mission capped at maxAgents");
ok(mission.combiner === "qa-tyrant", "combiner is the quality agent");
ok(mission.calls.max === 5 * mission.agents.length + 2, "call budget follows 5N+2");

const calls9 = r.estimateMissionCalls(9);
ok(calls9.max === 47 && calls9.min === 10, "9 agents cost up to 47 model calls (5N+2)");
const calls4 = r.estimateMissionCalls(4);
ok(calls4.max === 22 && calls4.min === 5, "4 agents cost up to 22 model calls");

let over = r.checkMissionBudget(9, r.DEFAULT_BUDGET);
ok(!over.ok && over.reason === "too-many-agents", "9 agents refused by the default budget");
over = r.checkMissionBudget(4, r.DEFAULT_BUDGET);
ok(over.ok && over.calls.max === 22, "4 agents pass the default budget");

mission = r.selectMissionAgents("hello", POOL);
ok(mission.ok && mission.agents.length === 3, "no match fields a mission: 2 by priority + the combiner");
ok(mission.reason === "no-trigger-match:priority-fill", "priority fill reason is explicit");
ok(mission.agents.includes("qa-tyrant"), "priority-fill mission still has the combiner");
ok(mission.agents.includes("code-guru") && mission.agents.includes("bug-hunter"), "priority fill takes priority 1 and 2");

assert.throws(() => r.missionBudget({ maxAgents: 1 }), /maxAgents/, "maxAgents below 2 is rejected");
assert.throws(() => r.missionBudget({ maxDebateRounds: 0 }), /maxDebateRounds/, "zero debate rounds rejected");
ok(r.missionBudget({}).maxDebateRounds === 1, "debate is one round by default — no loop");

// ── Deterministic single verification ─────────────────────────────────────
const goodCode =
  "Fixed the crash in `server/api.js` at line 142. The null check was missing; " +
  "verified by running the test suite — 18 tests passed, output shown above. " +
  "According to the stack trace, the root cause was the missing guard.";
let v = r.verifySingle(goodCode, "fix the crash in server/api.js");
ok(v.passed, "code answer with path + line + test evidence passes");
ok(v.checks.every((c) => c.passed), "every check passes on the good answer");

const badCode = "Trust me, it will work. I fixed the bug, definitely works now.";
v = r.verifySingle(badCode, "fix the bug in the checkout code");
ok(!v.passed, "unsupported claim with no path/line/test fails");
ok(v.checks.find((c) => c.check === "no_unsupported_claim" && !c.passed), "unsupported claim check fails");
ok(v.checks.find((c) => c.check === "code_has_path_ref" && !c.passed), "missing path ref fails");
ok(v.checks.find((c) => c.check === "code_has_line_ref" && !c.passed), "missing line ref fails");
ok(v.checks.find((c) => c.check === "code_has_test_evidence" && !c.passed), "missing test evidence fails");

v = r.verifySingle("Yes, the price is 500. No, the price is not 500.", "what is the price?");
ok(v.checks.find((c) => c.check === "self_consistency" && !c.passed), "yes/no contradiction fails self-consistency");

v = r.verifySingle("short", "what is the price?");
ok(!v.passed && v.checks.find((c) => c.check === "goal_achieved" && !c.passed), "too-short answer fails goal check");

v = r.verifySingle("", "anything");
ok(!v.passed, "empty answer fails verification");

const leak = "This was generated running on gpt-4, and it works.";
ok(r.verifyCodeClaims(leak).some((i) => i.startsWith("model identity leak")), "model identity leak detected");
ok(r.verifySingle(leak, "write code").checks.find((c) => c.check === "no_model_leak" && !c.passed), "leak fails single verification");

// Real model names (Step 3, L5): the regex only knows the well-known
// families, so a served name like gemma/qwen/nemotron is passed in by the
// caller (api.js reads it from the models table).
const realLeak = "This was generated by gemma4-coding-Q4_K_M, and it works.";
ok(!r.verifyCodeClaims(realLeak).some((i) => i.startsWith("model identity leak")), "served name missed without realNames");
ok(r.verifyCodeClaims(realLeak, ["gemma4-coding-Q4_K_M"]).some((i) => i.startsWith("model identity leak")), "served name caught with realNames");
ok(r.verifySingle(realLeak, "write code", ["gemma4-coding-Q4_K_M"]).checks.find((c) => c.check === "no_model_leak" && !c.passed), "served name fails single verification with realNames");

const dangerous = "Run this fix:\n```sh\nrm -rf /tmp && mkfs /dev/sda\n```\nSee `server/api.js` line 10, tested.";
v = r.verifySingle(dangerous, "fix the disk script");
ok(v.checks.find((c) => c.check === "code_safe" && !c.passed), "destructive shell pattern fails code safety");

const honest = "I could not verify this — UNTESTED. The fix is in `server/api.js` line 10, but no test was run.";
ok(r.verifyCodeClaims(honest).length === 0, "UNTESTED marker is honest, no completion-claim issue");
v = r.verifySingle(honest, "fix the bug in server/api.js");
ok(v.checks.find((c) => c.check === "code_has_test_evidence" && c.passed), "UNTESTED counts as test evidence");

// ── UX: what the user / operator sees ─────────────────────────────────────
route = r.routeSingle("my order never arrived, delivery is late", POOL);
ok(typeof route.reason === "string" && route.reason.length > 0, "route always explains itself");
mission = r.selectMissionAgents("checkout is slow and crashes", POOL);
ok(Array.isArray(mission.agents) && mission.agents.length >= 2, "mission plan lists its agents");
ok(typeof mission.calls.max === "number", "mission plan states its max model calls");
v = r.verifySingle(goodCode, "fix the crash");
ok(v.checks.every((c) => typeof c.detail === "string"), "every verification check explains itself");

console.log("\n" + pass + " PASS, 0 fail");
