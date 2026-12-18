// Tests for Phase Z (agent-call parsing, gap #39). Unit only — no
// provider, no server: callModel / buildSystemPrompt / findAgent are
// injected fakes. The end-to-end path lives in tests/test-phase-z.js.
//
// Run: node modules/agent-call/test-agent-call.js
"use strict";

const {
  parseAgentCalls,
  stripMissionChatArtifacts,
  createAgentCaller,
} = require("./agent-call");

let passed = 0;
let failed = 0;
function check(name, cond) {
  if (cond) {
    passed += 1;
  } else {
    failed += 1;
    console.error("FAIL: " + name);
  }
}

const AGENTS = {
  "code-guru": { id: "code-guru", name: "Code Guru" },
  "bug-hunter": { id: "bug-hunter", name: "Bug Hunter" },
  "qa-tyrant": { id: "qa-tyrant", name: "QA Tyrant" },
};

function fakeSystem(agentId, opts) {
  return "PERSONA:" + agentId + (opts && opts.mode ? " mode=" + opts.mode : "");
}

// Fake callModel: answers "TARGET-ANSWER ok" when the task starts with
// TASK:, echoes a marker when the task is NEST (for the depth test),
// and counts every call against the counter like the real one. A
// USE-TOOL task returns a dispatcher tool_call on its first round and
// the target answer on the next (for the tool-loop path).
function fakeCallModelFactory(seen) {
  return async (agentId, messages, counter, tools, opts) => {
    seen.calls.push({ agentId, messages, tools, systemPrompt: opts && opts.systemPrompt });
    counter.callsUsed += 1;
    const task = messages && messages[0] ? messages[0].content : "";
    if (task === "USE-TOOL") {
      const round = seen.calls.filter((c) => c.messages[0] && c.messages[0].content === "USE-TOOL").length;
      if (round === 1) {
        return {
          ok: true,
          answer: "",
          tool_calls: [{
            id: "c1", type: "function",
            function: { name: "dispatch_tool", arguments: JSON.stringify({ tool: "get_time", args: {} }) },
          }],
        };
      }
      return { ok: true, answer: "TARGET-ANSWER ok" };
    }
    if (task === "NEST") {
      return { ok: true, answer: "nested [CALL:qa-tyrant]TASK: deep[/CALL] end" };
    }
    if (typeof task === "string" && task.indexOf("TASK:") === 0) {
      return { ok: true, answer: "TARGET-ANSWER ok" };
    }
    if (task === "EMPTY") return { ok: true, answer: "   " };
    if (task === "BOOM") return { ok: false, reason: "provider-failed" };
    return { ok: true, answer: "echo: " + task };
  };
}

function makeCaller(seen, overrides) {
  return createAgentCaller({
    callModel: fakeCallModelFactory(seen),
    buildSystemPrompt: fakeSystem,
    findAgent: (id) => AGENTS[id] || null,
    ...(overrides || {}),
  });
}

async function main() {
  // ── parseAgentCalls ──
  {
    const r = parseAgentCalls("Plan. [CALL:code-guru] fix the bug [/CALL] done.");
    check("parser: one valid marker", r.calls.length === 1 && r.skipped.length === 0);
    check("parser: hyphenated id parses", r.calls[0].targetAgent === "code-guru");
    check("parser: task trimmed", r.calls[0].task === "fix the bug");
    check("parser: fullMatch exact", r.calls[0].fullMatch === "[CALL:code-guru] fix the bug [/CALL]");
    check("parser: start/end offsets", r.calls[0].start === 6 && r.calls[0].end === 6 + r.calls[0].fullMatch.length);
  }
  {
    const r = parseAgentCalls("[CALL:code-guru] first [/CALL] mid [CALL:bug-hunter] second [/CALL]");
    check("parser: multiple calls in order", r.calls.length === 2 && r.calls[0].targetAgent === "code-guru" && r.calls[1].targetAgent === "bug-hunter");
  }
  {
    const r = parseAgentCalls("[call:code-guru] lower [/call]");
    check("parser: tags case-insensitive", r.calls.length === 1 && r.calls[0].targetAgent === "code-guru");
  }
  {
    const r = parseAgentCalls("[CALL:code-guru]   \n  [/CALL]");
    check("parser: empty task skipped", r.calls.length === 0 && r.skipped.length === 1 && r.skipped[0].reason === "empty-task");
  }
  {
    const r = parseAgentCalls("before [CALL:code-guru] never closed");
    check("parser: unclosed marker skipped", r.calls.length === 0 && r.skipped.some((s) => s.reason === "unclosed-marker"));
  }
  {
    const r = parseAgentCalls("[CALL:] no id [/CALL]");
    check("parser: empty agent skipped", r.calls.length === 0 && r.skipped.some((s) => s.reason === "empty-agent"));
  }
  {
    const r = parseAgentCalls("[CALL:code guru] space in id [/CALL]");
    check("parser: bad open tag skipped", r.calls.length === 0 && r.skipped.some((s) => s.reason === "bad-open-tag"));
  }
  {
    const r = parseAgentCalls("text [/CALL] more");
    check("parser: unmatched close skipped", r.calls.length === 0 && r.skipped.some((s) => s.reason === "unmatched-close"));
  }
  {
    const r = parseAgentCalls("literal \\[CALL:code-guru] not a call [/CALL] end");
    check("parser: escaped marker skipped", r.calls.length === 0 && r.skipped.some((s) => s.reason === "escaped-marker"));
    check("parser: escaped marker leaves no unmatched close", !r.skipped.some((s) => s.reason === "unmatched-close"));
  }
  {
    const r = parseAgentCalls("[CALL:code-guru] do [CALL:bug-hunter] x [/CALL] done [/CALL]");
    check("parser: nested open stays literal task text", r.calls.length === 1 && r.calls[0].task === "do [CALL:bug-hunter] x");
    check("parser: nested trailing close reported", r.skipped.some((s) => s.reason === "unmatched-close"));
  }
  {
    const r = parseAgentCalls("[CALL:code-guru]\n  multi\n  line task\n[/CALL]");
    check("parser: multiline task kept, trimmed", r.calls.length === 1 && r.calls[0].task === "multi\n  line task");
  }
  {
    const r = parseAgentCalls("plain text, no markers");
    check("parser: no markers is empty", r.calls.length === 0 && r.skipped.length === 0);
  }
  {
    const r = parseAgentCalls("");
    check("parser: empty string is empty", r.calls.length === 0 && r.skipped.length === 0);
  }
  {
    const r = parseAgentCalls(null);
    check("parser: non-string is not-a-string", r.calls.length === 0 && r.skipped[0].reason === "not-a-string");
  }
  {
    const r = parseAgentCalls("```\n[CALL:code-guru] in code [/CALL]\n```");
    check("parser: no code-block awareness (documented)", r.calls.length === 1);
  }

  // ── stripMissionChatArtifacts ──
  check("strip: translation chatter line dropped",
    stripMissionChatArtifacts("The user asked \"hi\" which is Bengali for \"hallo\"\nReal answer.") === "Real answer.");
  check("strip: bengali-intent line dropped",
    stripMissionChatArtifacts("Since the user is asking in Bengali, I should answer in Bengali.\nReal answer.") === "Real answer.");
  check("strip: agents-reports line dropped",
    stripMissionChatArtifacts("I need to check the agents' reports.\nReal answer.") === "Real answer.");
  check("strip: normal lines untouched",
    stripMissionChatArtifacts("First line.\nSecond line.") === "First line.\nSecond line.");
  check("strip: Let me lines are kept (not ported)",
    stripMissionChatArtifacts("Let me check the file.\nReal answer.") === "Let me check the file.\nReal answer.");
  check("strip: empty passes through", stripMissionChatArtifacts("") === "");
  check("strip: null passes through", stripMissionChatArtifacts(null) === null);

  // ── executeAgentCall ──
  const source = { id: "bug-hunter", name: "Bug Hunter" };
  {
    const seen = { calls: [] };
    const caller = makeCaller(seen);
    const r = await caller.executeAgentCall(source, "no-such-agent", "TASK: x", "s1", []);
    check("execute: unknown agent is unknown-agent", !r.success && r.reason === "unknown-agent");
    check("execute: unknown agent makes no model call", seen.calls.length === 0);
  }
  {
    const seen = { calls: [] };
    const caller = makeCaller(seen);
    const r = await caller.executeAgentCall(source, "bug-hunter", "TASK: x", "s1", []);
    check("execute: self-call refused", !r.success && r.reason === "self-call");
    check("execute: self-call makes no model call", seen.calls.length === 0);
  }
  {
    const seen = { calls: [] };
    const caller = makeCaller(seen);
    const r = await caller.executeAgentCall(source, "code-guru", "   ", "s1", []);
    check("execute: empty task refused", !r.success && r.reason === "empty-task");
  }
  {
    const seen = { calls: [] };
    const caller = makeCaller(seen);
    const r = await caller.executeAgentCall(source, "", "TASK: x", "s1", []);
    check("execute: empty target refused", !r.success && r.reason === "bad-target");
  }
  {
    const seen = { calls: [] };
    const caller = makeCaller(seen);
    const r = await caller.executeAgentCall(null, "code-guru", "TASK: x", "s1", []);
    check("execute: bad source refused", !r.success && r.reason === "bad-source");
  }
  {
    const seen = { calls: [] };
    const caller = makeCaller(seen);
    const counter = { callsUsed: 0, maxCalls: 6 };
    const tools = [{ name: "get_time" }];
    const r = await caller.executeAgentCall(source, "code-guru", "TASK: what time?", "s1", tools, { counter });
    check("execute: success returns content + agent name", r.success && r.content === "TARGET-ANSWER ok" && r.agent === "Code Guru");
    check("execute: task is the user message", seen.calls[0].messages.length === 1 && seen.calls[0].messages[0].content === "TASK: what time?");
    check("execute: system prompt has persona + mode + CRITICAL",
      seen.calls[0].systemPrompt.indexOf("PERSONA:code-guru") === 0 &&
      seen.calls[0].systemPrompt.indexOf("mode=agent_call") !== -1 &&
      seen.calls[0].systemPrompt.indexOf("Complete ONLY the task") !== -1 &&
      seen.calls[0].systemPrompt.indexOf("Bug Hunter") !== -1);
    check("execute: only the passed tools reach the model", seen.calls[0].tools === tools);
    check("execute: call counts against the counter", counter.callsUsed === 1);
  }
  {
    const seen = { calls: [] };
    const caller = makeCaller(seen);
    const r = await caller.executeAgentCall(source, "code-guru", "BOOM", "s1", []);
    check("execute: provider failure passes its reason", !r.success && r.reason === "provider-failed");
  }
  {
    const seen = { calls: [] };
    const caller = makeCaller(seen);
    const r = await caller.executeAgentCall(source, "code-guru", "EMPTY", "s1", []);
    check("execute: empty answer is empty-agent-answer", !r.success && r.reason === "empty-agent-answer");
  }
  {
    const seen = { calls: [] };
    const caller = makeCaller(seen);
    const r = await caller.executeAgentCall(source, "code-guru", "TASK: x", "s1", []);
    check("execute: works without a caller counter", r.success && seen.calls.length === 1);
  }
  {
    const seen = { calls: [] };
    const caller = makeCaller(seen);
    const r = await caller.executeAgentCall(source, "code-guru", "TASK: x", "s1", "not-an-array");
    check("execute: non-array tools refused", !r.success && r.reason === "bad-tools");
  }
  {
    // Tool-loop path: the target calls the dispatcher tool, the loop
    // runs it, and the second round answers.
    const seen = { calls: [] };
    const caller = makeCaller(seen);
    const dispatched = [];
    const executed = [];
    const counter = { callsUsed: 0, maxCalls: 6 };
    const dispatcherTool = { type: "function", function: { name: "dispatch_tool", description: "d" } };
    const r = await caller.executeAgentCall(source, "code-guru", "USE-TOOL", "s1", [dispatcherTool], {
      counter,
      dispatch: (call) => { dispatched.push(call); return { ok: true, call: { id: "d1", name: call.tool, args: call.args } }; },
      execute: async (call) => { executed.push(call); return { ok: true, result: "2026-12-06T00:00:00.000Z" }; },
    });
    check("execute loop: tool use ends in the target answer", r.success && r.content === "TARGET-ANSWER ok" && r.agent === "Code Guru");
    check("execute loop: dispatcher routed get_time", dispatched.length === 1 && dispatched[0].tool === "get_time");
    check("execute loop: executor ran once", executed.length === 1 && executed[0].name === "get_time");
    check("execute loop: two model rounds count against the counter", counter.callsUsed === 2);
    check("execute loop: dispatcher tool offered to the model", seen.calls[0].tools && seen.calls[0].tools[0] === dispatcherTool);
  }
  {
    // Tools without dispatch/execute: single call, tools pass through.
    const seen = { calls: [] };
    const caller = makeCaller(seen);
    const tool = { type: "function", function: { name: "dispatch_tool" } };
    const r = await caller.executeAgentCall(source, "code-guru", "TASK: x", "s1", [tool]);
    check("execute: tools without a loop still pass through", r.success && seen.calls[0].tools[0] === tool);
  }
  {
    let threw = false;
    try {
      createAgentCaller({ buildSystemPrompt: fakeSystem, findAgent: () => null });
    } catch (_) { threw = true; }
    check("factory: missing callModel throws", threw);
  }
  {
    const caller = makeCaller({ calls: [] });
    check("factory: caps come from env defaults", caller.maxCallsPerTurn === 3 && caller.maxDepth === 2);
  }

  // ── resolveAgentCalls ──
  {
    const seen = { calls: [] };
    const caller = makeCaller(seen);
    const counter = { callsUsed: 0, maxCalls: 6 };
    const r = await caller.resolveAgentCalls(
      "Plan ready. [CALL:code-guru]TASK: what time?[/CALL] end.",
      source, { counter, tools: [] },
    );
    check("resolve: marker replaced by the target answer",
      r.text.indexOf("[CALL:") === -1 && r.text.indexOf("TARGET-ANSWER ok") !== -1);
    check("resolve: replacement names the agent", r.text.indexOf("[Reply from Code Guru]") !== -1);
    check("resolve: surrounding text kept", r.text.indexOf("Plan ready.") === 0 && r.text.indexOf("end.") !== -1);
    check("resolve: one successful call recorded", r.calls.length === 1 && r.calls[0].ok === true && r.calls[0].targetAgent === "code-guru");
    check("resolve: no stop", r.stopped === null);
  }
  {
    const seen = { calls: [] };
    const caller = makeCaller(seen);
    const counter = { callsUsed: 0, maxCalls: 6 };
    const r = await caller.resolveAgentCalls(
      "[CALL:code-guru]TASK: a[/CALL] [CALL:bug-hunter]TASK: b[/CALL]",
      { id: "qa-tyrant", name: "QA Tyrant" }, { counter, tools: [] },
    );
    check("resolve: two markers both replaced", r.calls.length === 2 && r.calls.every((c) => c.ok) && (r.text.match(/TARGET-ANSWER ok/g) || []).length === 2);
  }
  {
    const seen = { calls: [] };
    const caller = makeCaller(seen);
    const counter = { callsUsed: 0, maxCalls: 6 };
    const r = await caller.resolveAgentCalls(
      "Plan. [CALL:no-such-agent]TASK: x[/CALL] end.",
      source, { counter, tools: [] },
    );
    check("resolve: failed call leaves its marker", r.text.indexOf("[CALL:no-such-agent]") !== -1);
    check("resolve: failure recorded with reason", r.calls.length === 1 && r.calls[0].ok === false && r.calls[0].reason === "unknown-agent");
    check("resolve: failed marker not retried (one model call, none made)", seen.calls.length === 0);
    check("resolve: no stop on a failed call", r.stopped === null);
  }
  {
    const seen = { calls: [] };
    const caller = makeCaller(seen, { maxCallsPerTurn: 1 });
    const counter = { callsUsed: 0, maxCalls: 6 };
    const r = await caller.resolveAgentCalls(
      "[CALL:code-guru]TASK: a[/CALL] [CALL:bug-hunter]TASK: b[/CALL]",
      { id: "qa-tyrant", name: "QA Tyrant" }, { counter, tools: [] },
    );
    check("resolve: per-turn cap stops with agent-call-cap",
      r.stopped === "agent-call-cap" && r.calls.length === 1 && r.text.indexOf("[CALL:bug-hunter]") !== -1);
  }
  {
    const seen = { calls: [] };
    const caller = makeCaller(seen, { maxCallsPerTurn: 5, maxDepth: 1 });
    const counter = { callsUsed: 0, maxCalls: 6 };
    const r = await caller.resolveAgentCalls(
      "Start [CALL:code-guru]NEST[/CALL] end.",
      source, { counter, tools: [] },
    );
    check("resolve: depth cap stops with agent-call-depth-cap",
      r.stopped === "agent-call-depth-cap" && r.text.indexOf("[CALL:qa-tyrant]") !== -1);
  }
  {
    const seen = { calls: [] };
    const caller = makeCaller(seen, { maxCallsPerTurn: 5, maxDepth: 2 });
    const counter = { callsUsed: 0, maxCalls: 6 };
    const r = await caller.resolveAgentCalls(
      "Start [CALL:code-guru]NEST[/CALL] end.",
      source, { counter, tools: [] },
    );
    check("resolve: nested result marker resolved on depth 2",
      r.stopped === null && r.text.indexOf("[CALL:") === -1 && r.text.indexOf("TARGET-ANSWER ok") !== -1);
    check("resolve: two model calls across depths", seen.calls.length === 2);
  }
  {
    const seen = { calls: [] };
    const caller = makeCaller(seen);
    const counter = { callsUsed: 6, maxCalls: 6 };
    const r = await caller.resolveAgentCalls(
      "[CALL:code-guru]TASK: a[/CALL]",
      source, { counter, tools: [] },
    );
    check("resolve: spent counter stops with call-budget-exceeded",
      r.stopped === "call-budget-exceeded" && r.text.indexOf("[CALL:code-guru]") !== -1 && seen.calls.length === 0);
  }
  {
    const seen = { calls: [] };
    const caller = makeCaller(seen);
    const counter = { callsUsed: 0, maxCalls: 6 };
    const r = await caller.resolveAgentCalls(
      "The user asked \"hi\" which is Bengali for \"hallo\"\nPlan. [CALL:code-guru]TASK: x[/CALL]",
      source, { counter, tools: [] },
    );
    check("resolve: chatter stripped before parsing",
      r.text.indexOf("The user asked") === -1 && r.text.indexOf("TARGET-ANSWER ok") !== -1);
  }
  {
    const seen = { calls: [] };
    const caller = makeCaller(seen);
    const r = await caller.resolveAgentCalls(null, source, { tools: [] });
    check("resolve: non-string answer is not-a-string", r.text === "" && r.skipped[0].reason === "not-a-string");
  }
  {
    const seen = { calls: [] };
    const caller = makeCaller(seen);
    const counter = { callsUsed: 0, maxCalls: 6 };
    const r = await caller.resolveAgentCalls("plain answer, no markers", source, { counter, tools: [] });
    check("resolve: marker-free answer passes through", r.text === "plain answer, no markers" && r.calls.length === 0 && r.stopped === null);
  }

  console.log("AGENT-CALL TESTS: " + passed + " passed, " + failed + " failed");
  process.exitCode = failed ? 1 : 0;
}

main().catch((e) => {
  console.error("test crashed: " + (e && e.message ? e.message : String(e)));
  process.exitCode = 1;
});
