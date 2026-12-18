// Phase AQ tests: mission executor — the ONE mission implementation.
// executeMission is async; the model is an async stub returning canned
// evidence-bearing answers, so the executor's wiring — not any provider
// — is what gets tested. Pool fixture: the real 9 persona JSONs.
// Proves, per item: debate + challenge answers are KEPT and fed to the
// combiner (D-12), the budget refuses before any call, the call ceiling
// holds, empty answers fail closed, sanitize is required and applied,
// and [CALL:] resolution is sanitized again (Phase AO F-01).
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ex = require("./mission-executor.js");
const router = require("./mission-router.js");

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

// The fake real model name the stub "leaks"; sanitize must strip it.
const FAKE_REAL = "vendor/fake-model-9b";
const sanitize = (s) => String(s).split(FAKE_REAL).join("alias-model");

// Stub agent: answers by phase (the second message names it), counts
// every call. The combiner echoes the context it was given, so the test
// can see exactly what reached it. The stub owns the counter like a
// real runAgent: one increment per call it makes.
function makeStub() {
  const calls = [];
  const seen = [];
  const runAgent = async (agentId, messages, counter) => {
    calls.push(agentId);
    seen.push({ agentId, messages });
    if (counter) counter.callsUsed += 1;
    const second = messages && messages[1] ? String(messages[1].content || "") : "";
    const evidence = "In `src/app.js` line 42 the fix is verified: unit tests ran and the output passed for agent " + agentId + ".";
    if (second.indexOf("Debate:") !== -1) {
      return { ok: true, answer: "DEBATE-ONLY-MARKER from " + agentId + ": I disagree with the phase-1 answer because " + evidence };
    }
    if (second.indexOf("Challenge the claims") !== -1) {
      return { ok: true, answer: "CHALLENGE-ONLY-MARKER from " + agentId + ": the claim needs a test in `src/app.js` line 42, " + evidence };
    }
    if (second.indexOf("Combine these verified answers") !== -1) {
      return { ok: true, answer: "FINAL-COMBINE: " + second };
    }
    return { ok: true, answer: evidence + " Mentions " + FAKE_REAL + " once." };
  };
  runAgent.calls = calls;
  runAgent.seen = seen;
  return runAgent;
}

const INPUT = "fix the slow checkout: it crashes, memory leak, security vulnerability, and needs tests";

async function main() {
  // ── Mission runs, debate answers reach the combiner (D-12) ──────────
  let stub = makeStub();
  let out = await ex.executeMission(INPUT, POOL, stub, { sanitize });
  ok(out.ok && out.kind === "mission", "mission runs and returns the mission kind");
  ok(out.agents.length >= 2, "mission uses more than one agent (not the old single path)");
  ok(out.agents.includes("qa-tyrant"), "mission includes the quality combiner");
  ok(out.combiner === "qa-tyrant", "combiner is the quality-role agent");
  ok(out.callsUsed <= out.maxCalls, "mission stays inside its call budget");
  ok(out.callsUsed === out.agents.length * 3 + 1, "mission call count is phase1 N + debate N + challenge N + combine 1");
  ok(out.phases.phase1.length === out.agents.length, "phase1 has one answer per agent");
  ok(out.phases.phase1.every((p) => Array.isArray(p.codeIssues)), "phase1 answers carry their code-claim issues");
  ok(out.phases.phase2.debateRounds === ex.MAX_DEBATE_ROUNDS, "debate runs its named round limit");
  ok(out.phases.phase2.challengeRounds === ex.MAX_CHALLENGE_ROUNDS, "challenge runs its named round limit");
  ok(out.phases.phase2.debate.length === out.agents.length, "debate answers are kept (one per agent)");
  ok(out.phases.phase2.challenge.length === out.agents.length, "challenge answers are kept (one per agent)");
  ok(out.final.indexOf("DEBATE-ONLY-MARKER") !== -1, "D-12: the final contains debate answers (they reach the combiner)");
  ok(out.final.indexOf("CHALLENGE-ONLY-MARKER") !== -1, "D-12: the final contains challenge answers (they reach the combiner)");
  ok(typeof out.final === "string" && out.final.length > 0, "phase3 combiner produces a final answer");
  ok(Array.isArray(out.finalIssues), "final answer carries its code-claim issues");
  ok(out.calls.max === 5 * out.agents.length + 2, "budget ceiling is still the measured 5N+2");
  ok(out.final.indexOf(FAKE_REAL) === -1, "sanitize strips the leaked name from the final");
  ok(out.phases.phase1.every((p) => p.answer.indexOf(FAKE_REAL) === -1), "sanitize strips the leaked name from phase-1 answers");

  // ── [CALL:] resolution is sanitized again (Phase AO F-01) ────────────
  stub = makeStub();
  out = await ex.executeMission(INPUT, POOL, stub, {
    sanitize,
    resolveCalls: async (finalRaw) => ({ text: finalRaw + " delegated says " + FAKE_REAL, agentCalls: [{ agentId: "team-heart", ok: true }] }),
  });
  ok(out.final.indexOf(FAKE_REAL) === -1, "F-01: a leaked name in a delegated answer is sanitized in the final");
  ok(Array.isArray(out.agentCalls) && out.agentCalls.length === 1, "resolveCalls agent calls travel with the result");

  // ── Budget refusal happens before any call ────────────────────────────
  stub = makeStub();
  out = await ex.executeMission(INPUT, POOL, stub, { sanitize, budget: { maxAgents: 2, maxCalls: 1 } });
  ok(!out.ok && out.reason === "over-call-budget", "over-budget mission is refused");
  ok(stub.calls.length === 0, "refused mission makes zero agent calls");

  // ── Call ceiling holds even with a tiny budget ────────────────────────
  // The upfront check refuses a mission whose 5N+2 ceiling exceeds
  // maxCalls, so a tiny budget is refused before any call. The
  // mid-mission ceiling is defense-in-depth (actual cost 3N+1 is below
  // the 5N+2 ceiling); test the guard directly through callAgent.
  stub = makeStub();
  out = await ex.executeMission(INPUT, POOL, stub, { sanitize, budget: { maxAgents: 4, maxCalls: 6 } });
  ok(!out.ok && out.reason === "over-call-budget", "tiny budget is refused up front");
  ok(out.callsUsed === 0 && stub.calls.length === 0, "refused mission makes zero agent calls");

  const counter = { callsUsed: 0, maxCalls: 2 };
  const guardStub = async (agentId, messages, c) => {
    if (c) c.callsUsed += 1;
    return { ok: true, answer: "answer" };
  };
  ok((await ex.callAgent(guardStub, "code-guru", [], counter)).ok, "callAgent allows calls under the ceiling");
  ok((await ex.callAgent(guardStub, "code-guru", [], counter)).ok, "callAgent allows the last call under the ceiling");
  const blocked = await ex.callAgent(guardStub, "code-guru", [], counter);
  ok(!blocked.ok && blocked.reason === "call-budget-exceeded", "callAgent blocks the call past the ceiling");
  ok(counter.callsUsed === 2, "calls used never exceed the ceiling");

  // ── Empty agent answer fails closed ───────────────────────────────────
  const emptyStub = async () => ({ ok: true, answer: "" });
  out = await ex.executeMission(INPUT, POOL, emptyStub, { sanitize });
  ok(!out.ok && out.reason === "empty-agent-answer", "mission path fails on an empty agent answer");
  const failedStub = async () => ({ ok: false, reason: "provider-failed" });
  out = await ex.executeMission(INPUT, POOL, failedStub, { sanitize });
  ok(!out.ok && out.reason === "provider-failed", "mission path surfaces a failed provider call");

  // ── Bad input fails instead of guessing ──────────────────────────────
  await assert.rejects(
    () => ex.executeMission(INPUT, POOL, null, { sanitize }),
    /runAgent must be a function/,
    "missing runAgent throws",
  );
  pass += 1;
  await assert.rejects(
    () => ex.executeMission(INPUT, POOL, makeStub(), {}),
    /opts.sanitize must be a function/,
    "missing sanitize throws",
  );
  pass += 1;

  // ── Named constants, not hardcoded rounds ─────────────────────────────
  ok(ex.MAX_DEBATE_ROUNDS === 1 && ex.MAX_CHALLENGE_ROUNDS === 1, "round limits are named constants");
  ok(router.DEFAULT_BUDGET.maxCalls === 22, "default budget still caps at 22 calls");

  console.log("\n" + pass + " PASS, 0 fail");
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
