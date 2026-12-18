// Mission executor — the ONE mission implementation (Phase AQ, D-19).
// The live mission used to live twice: this module (synchronous, test-only)
// and a second copy in api.js handleMission. A fix in one never reached
// the other. Now api.js handleMission is a thin wrapper that injects the
// live dependencies (provider call, sanitization, pusher, [CALL:]
// resolution) and this module owns the whole 3-phase flow. There is no
// second copy: grep for executeMission finds only this one.
//
// What the mission IS (the user's philosophy, 2026-12-09): if each agent
// works properly the mission works automatically — the mission is nothing
// but the orchestration logic that makes the agents debate and check each
// other. Shared persona means each agent shares the data of its own
// specific section; everyone divides their own work; then a choreography,
// debate happens, checking runs — that is all. Mission is
// NOT outside chat-completion execution; it is kept separate only because
// running many agents is not always needed. The single-agent path is NOT
// here — that is runChatLoop in api.js.
//
// Flow (all deterministic except the injected agent calls):
//   - selection: selectMissionAgents (budget check BEFORE any model call)
//   - phase1: each selected agent answers once
//   - phase2: debate, then challenge — and the answers are KEPT (Phase AQ,
//     D-12): every round's answers are recorded in phases.phase2 and fed
//     back into the context, so the combiner actually sees the debate.
//     The old code burned these calls and threw the answers away.
//   - phase3: the combiner writes the final answer from the full context.
// The model is injected as runAgent(agentId, messages, counter) ->
// Promise<{ok, answer, reason?}>. This file never calls a provider; the
// caller owns runAgent (provider call, budget counter) and the sanitize
// function (required — a real model name in an answer is a leak, and the
// caller owns the alias map; see Phase AO F-01).
"use strict";

const router = require("./mission-router.js");

// Named round limits. The budget check and the loops both read them.
const MAX_DEBATE_ROUNDS = 1;
const MAX_CHALLENGE_ROUNDS = 1;
// Debate notes fed back to the model are bounded: one answer is capped,
// and the whole debate section is capped. The full answers stay in the
// returned phases record (observable); only the model's context is cut.
const DEBATE_NOTE_CHARS = 1500;
const DEBATE_CONTEXT_CHARS = 4000;

function fail(message) {
  throw new Error("mission-executor: " + message);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

// One debate/challenge note, capped for the model's context. The record
// keeps the full answer; this is only the copy fed back in.
function truncateNote(answer) {
  if (answer.length <= DEBATE_NOTE_CHARS) return answer;
  return answer.slice(0, DEBATE_NOTE_CHARS) + "\n…[debate note cut]";
}

// The context every agent call sees: phase-1 answers, then the debate
// and challenge notes so far (newest kept when the cap bites — the
// oldest notes are dropped first, never the phase-1 base).
function buildMissionContext(phase1, notes) {
  const base = phase1.map((p) => "[" + p.agentId + "] " + p.answer).join("\n");
  if (!notes.length) return base;
  const render = (list) =>
    list.map((n) => "[" + n.agentId + " " + n.kind + "] " + truncateNote(n.answer)).join("\n");
  let kept = notes.slice();
  let text = base + "\n" + render(kept);
  while (kept.length > 1 && text.length > DEBATE_CONTEXT_CHARS) {
    kept = kept.slice(1);
    text = base + "\n" + render(kept);
  }
  if (text.length <= DEBATE_CONTEXT_CHARS) return text;
  return text.slice(0, DEBATE_CONTEXT_CHARS) + "\n…[mission context cut]";
}

// A push never throws and never breaks the mission.
async function safePush(pusher, fn) {
  if (!pusher) return;
  try {
    await fn(pusher);
  } catch (_) {
    // The mission continues; the push is best-effort by design.
  }
}

// The single agent-call seam. Every agent call in every phase goes
// through here, so the call ceiling is enforced in exactly one place.
// The COUNTER belongs to runAgent: it increments counter.callsUsed once
// per provider call it makes (callModel does — including fallbacks, so
// the count is real attempts, not wishes). The executor only checks the
// ceiling before each call and validates the answer after; it never
// increments, or one call would count twice.
async function callAgent(runAgent, agentId, messages, counter) {
  if (counter.callsUsed >= counter.maxCalls) {
    return { ok: false, reason: "call-budget-exceeded", callsUsed: counter.callsUsed };
  }
  const called = await runAgent(agentId, messages, counter);
  if (!called || !called.ok) {
    return {
      ok: false,
      reason: (called && called.reason) || "provider-failed",
      agentId,
      callsUsed: counter.callsUsed,
    };
  }
  if (!isNonEmptyString(called.answer)) {
    return { ok: false, reason: "empty-agent-answer", agentId, callsUsed: counter.callsUsed };
  }
  return { ok: true, answer: called.answer, callsUsed: counter.callsUsed };
}

// Mission path. Refuses before the first call when the budget does not
// fit; every later step counts its calls against the same ceiling.
async function executeMission(input, pool, runAgent, opts = {}) {
  if (typeof runAgent !== "function") fail("runAgent must be a function");
  if (!opts || typeof opts.sanitize !== "function") fail("opts.sanitize must be a function");
  const sanitize = opts.sanitize;
  const verify = typeof opts.verify === "function" ? opts.verify : router.verifyCodeClaims;
  const pusher = opts.pusher || null;
  const selection = router.selectMissionAgents(input, pool, { budget: opts.budget });
  if (!selection.ok) {
    return {
      ok: false,
      kind: "mission",
      reason: selection.budgetCheck.reason,
      agents: selection.agents,
      calls: selection.calls,
      callsUsed: 0,
    };
  }
  const budget = selection.budget;
  const counter = { callsUsed: 0, maxCalls: budget.maxCalls };
  const text = String(input);

  await safePush(pusher, (p) => p.pushLog("start", "mission started: " + selection.agents.join(", ")));

  // Phase 1: each selected agent answers once (parallel in the live server).
  const phase1 = [];
  for (const agentId of selection.agents) {
    await safePush(pusher, (p) => p.pushAgentStatus(agentId, "working"));
    const called = await callAgent(runAgent, agentId, [{ role: "user", content: text }], counter);
    if (!called.ok) {
      return { ok: false, kind: "mission", reason: called.reason, agentId, agents: selection.agents, callsUsed: counter.callsUsed };
    }
    // Strip real model names before the answer is kept or returned.
    const answer = sanitize(called.answer);
    if (typeof opts.onAgentAnswer === "function") {
      try {
        await opts.onAgentAnswer(agentId, answer);
      } catch (_) {
        // Saving memory never breaks the mission.
      }
    }
    phase1.push({ agentId, answer, codeIssues: verify(answer) });
  }
  await safePush(pusher, (p) => p.pushLog("phase", "phase1 done: " + phase1.length + " agents"));

  // Phase 2: debate, then challenge. Each round gives every agent one
  // call with the context so far — and the answers are KEPT: they join
  // the notes, the context is rebuilt, and the combiner sees them. The
  // loop is bounded by the named round constants AND by the call
  // ceiling; whichever hits first stops it. A runaway agent cannot
  // add calls.
  const phase2 = { debateRounds: 0, challengeRounds: 0, stopped: null, debate: [], challenge: [] };
  const notes = [];
  const context = () => buildMissionContext(phase1, notes);
  for (let round = 0; round < MAX_DEBATE_ROUNDS; round += 1) {
    if (counter.callsUsed >= counter.maxCalls) { phase2.stopped = "call-budget-exceeded"; break; }
    let failed = null;
    const roundAnswers = [];
    for (const agentId of selection.agents) {
      const called = await callAgent(runAgent, agentId, [
        { role: "user", content: text },
        { role: "user", content: "Other agents said:\n" + context() + "\nDebate: agree, disagree with evidence, or correct." },
      ], counter);
      if (!called.ok) { failed = called.reason; break; }
      const answer = sanitize(called.answer);
      roundAnswers.push({ agentId, answer, codeIssues: verify(answer) });
    }
    if (failed) { phase2.stopped = failed; break; }
    for (const a of roundAnswers) notes.push({ agentId: a.agentId, answer: a.answer, kind: "debate" });
    phase2.debate.push(...roundAnswers);
    phase2.debateRounds += 1;
  }
  if (!phase2.stopped) {
    for (let round = 0; round < MAX_CHALLENGE_ROUNDS; round += 1) {
      if (counter.callsUsed >= counter.maxCalls) { phase2.stopped = "call-budget-exceeded"; break; }
      let failed = null;
      const roundAnswers = [];
      for (const agentId of selection.agents) {
        const called = await callAgent(runAgent, agentId, [
          { role: "user", content: text },
          { role: "user", content: "Challenge the claims so far with evidence. Context:\n" + context() },
        ], counter);
        if (!called.ok) { failed = called.reason; break; }
        const answer = sanitize(called.answer);
        roundAnswers.push({ agentId, answer, codeIssues: verify(answer) });
      }
      if (failed) { phase2.stopped = failed; break; }
      for (const a of roundAnswers) notes.push({ agentId: a.agentId, answer: a.answer, kind: "challenge" });
      phase2.challenge.push(...roundAnswers);
      phase2.challengeRounds += 1;
    }
  }

  // Phase 3: the combiner writes the final answer from the full context
  // (phase-1 answers + debate + challenge notes). Its own claims are
  // checked too.
  const combinerId = selection.combiner || selection.agents[0];
  const combined = await callAgent(runAgent, combinerId, [
    { role: "user", content: text },
    { role: "user", content: "Combine these verified answers into one final answer. Keep file/path/line references and test evidence; drop unsupported claims.\n" + context() },
  ], counter);
  if (!combined.ok) {
    return { ok: false, kind: "mission", reason: combined.reason, agentId: combinerId, agents: selection.agents, callsUsed: counter.callsUsed };
  }
  // Strip real model names from the final answer too — and sanitize
  // AGAIN after [CALL:] resolution (Phase AO F-01): the delegated
  // answers spliced in by resolveCalls are raw provider text.
  const finalRaw = sanitize(combined.answer);
  let final = finalRaw;
  let agentCalls;
  if (typeof opts.resolveCalls === "function") {
    const resolved = await opts.resolveCalls(finalRaw, combinerId, counter);
    final = sanitize(resolved.text);
    agentCalls = resolved.agentCalls;
  }
  const finalIssues = verify(final);
  await safePush(pusher, (p) => p.pushOutput(final));
  await safePush(pusher, (p) => p.pushDone({ callsUsed: counter.callsUsed, maxCalls: budget.maxCalls, agents: selection.agents }));
  return {
    ok: true,
    kind: "mission",
    agents: selection.agents,
    combiner: combinerId,
    reason: selection.reason,
    dropped: selection.dropped,
    calls: selection.calls,
    callsUsed: counter.callsUsed,
    maxCalls: budget.maxCalls,
    phases: { phase1, phase2 },
    final,
    finalIssues,
    agentCalls,
  };
}

module.exports = {
  MAX_DEBATE_ROUNDS,
  MAX_CHALLENGE_ROUNDS,
  DEBATE_NOTE_CHARS,
  DEBATE_CONTEXT_CHARS,
  callAgent,
  buildMissionContext,
  executeMission,
};
