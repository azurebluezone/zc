// Phase Z: agent-call parsing (P2 gap #39).
//
// The MARKER principle: a small model needs no native tool-call support —
// it writes [CALL:agent-id] task [/CALL] in its answer, and the system
// extracts the marker, routes the task to the named agent, and replaces
// the marker with that agent's reply. Same names as the old code
// (parseAgentCalls / executeAgentCall / stripMissionChatArtifacts),
// same behaviour where the old code was right.
//
// Parser decisions (fail-closed, deterministic, no eval):
// - Tags are case-insensitive ([CALL:..] / [/CALL]); the agent id is
//   matched case-sensitively against the registry when executed.
// - Agent id charset is [A-Za-z0-9_-]: the old regex used \w+ and so
//   silently dropped every hyphenated id (code-guru, bug-hunter, ...).
// - Malformed markers never crash and never invent a call: unclosed,
//   empty task, empty id, a bad open tag, an unmatched close, and a
//   backslash-escaped open are skipped with a reason in `skipped`.
// - Nested markers are NOT supported: the FIRST [/CALL] closes the
//   outer call, the inner open tag stays literal task text, and a
//   trailing [/CALL] is reported as unmatched-close. A call RESULT
//   that itself holds a marker is handled by the depth loop in
//   resolveAgentCalls, never by nesting.
// - Multiple calls parse in document order; the task is trimmed;
//   surrounding whitespace and newlines inside the task are kept.
// - A marker inside a stripped chatter line is lost: stripping runs
//   before parsing (see stripMissionChatArtifacts).
//
// Executor decisions (the Phase C/L dispatcher rules apply):
// - Only agents in the registry (findAgent) are callable; unknown ->
//   {success:false, reason:"unknown-agent"}. No agent is ever invented.
// - A call to the source agent itself is refused ("self-call").
// - The target call reuses callModel + buildSystemPrompt with
//   mode "agent_call" and a CRITICAL "complete ONLY the task"
//   instruction. It runs with ONLY the tools the caller passes in
//   (the session's allowed safe builtins) — never privileged/file
//   tools, and the module never adds any of its own. The tools reach
//   the model ONLY as the one provider-shaped dispatcher tool: the
//   raw builtin defs are not a provider schema, and the boundary
//   validator rejects them before they leave the server (found while
//   testing — passing them raw failed every delegated call and marked
//   the provider down). With a dispatcher tool + dispatch + execute
//   the call runs through the real tool loop (tool-loop.js, never a
//   second loop here); without them it is a single model call with no
//   tools. Either way the target answers from persona + context.
// - Calls count against the caller's counter budget (callModel
//   increments it); a spent budget stops resolution with
//   "call-budget-exceeded". A result may hold a marker, so resolution
//   is capped twice: maxCallsPerTurn total calls and maxDepth rounds
//   (both from lib/env.js DEFAULTS, never a literal elsewhere).
// - A failed call leaves its marker in the text (recorded in `calls`
//   with ok:false); a failed marker is never retried on a later depth.
// - The module never strips real model names itself: the caller
//   (api.js) sanitizes the resolved answer exactly as it sanitizes
//   any model answer, so the alias-only rule has one place.
//
// stripMissionChatArtifacts is a conservative port of the old helper:
// only whole-line generic model chatter is dropped (a "The user asked
// ... which is Bengali for ..." line, a "Since the user is asking in
// Bengali..." line, an "I need to check the agents' reports." line).
// Deliberately NOT ported: the mid-text "Let me ..." removal (it can
// delete real content), the hardcoded agent-name prefix regex
// (hardcoded names break the no-hardcoding rule — names come from the
// registry), and the Bengali chatter patterns (no Bengali in code).
"use strict";

const { DEFAULTS } = require("../../lib/env");
const { createToolLoop } = require("../tool-loop/tool-loop");
const { stripEmoji } = require("../emoji-strip/emoji-strip");

const OPEN_TAG = "[call:";
const CLOSE_TAG = "[/call]";
const ID_CHARS = /[A-Za-z0-9_-]/;
const AGENT_CALL_INSTRUCTION =
  "CRITICAL: You are being called by %s for a specific task. " +
  "Complete ONLY the task below. Be concise and direct.";

// Generic model-chatter lines, dropped whole (see the header note).
const CHATTER_LINES = [
  /^the user asked "[^"]*" which is bengali for "[^"]*"\.?$/i,
  /^since the user is asking in bengali, i should answer in bengali\.?$/i,
  /^i need to check the agents?'? reports\.?$/i,
];

function readPositiveInt(raw, fallback) {
  const n = Number(raw);
  if (Number.isFinite(n) && Number.isInteger(n) && n >= 0) return n;
  return fallback;
}

function snippet(text, at) {
  // Skipped-marker diagnostics quote model output, and they reach the
  // client (agentCalls.skipped). Strip emoji here — the single funnel —
  // so no diagnostic carries emoji; the model answer itself is never
  // touched (see stripEmoji's boundary note).
  return stripEmoji(String(text).slice(at, at + 60));
}

// Index just past the next close tag at or after `from`, or end of text.
function skipPastClose(lower, from) {
  const idx = lower.indexOf(CLOSE_TAG, from);
  return idx === -1 ? lower.length : idx + CLOSE_TAG.length;
}

// Parse every [CALL:agent-id] task [/CALL] marker in `content`.
// Returns { calls: [{targetAgent, task, fullMatch, start, end}],
//           skipped: [{reason, snippet}] }.
// Reasons: not-a-string, unclosed-marker, empty-task, empty-agent,
// bad-open-tag, unmatched-close, escaped-marker.
function parseAgentCalls(content) {
  const calls = [];
  const skipped = [];
  if (typeof content !== "string") {
    skipped.push({ reason: "not-a-string", snippet: "" });
    return { calls, skipped };
  }
  const lower = content.toLowerCase();
  const len = content.length;
  let pos = 0;
  while (pos < len) {
    const openIdx = lower.indexOf(OPEN_TAG, pos);
    const closeIdx = lower.indexOf(CLOSE_TAG, pos);
    if (openIdx === -1 && closeIdx === -1) break;
    if (closeIdx !== -1 && (openIdx === -1 || closeIdx < openIdx)) {
      skipped.push({ reason: "unmatched-close", snippet: snippet(content, closeIdx) });
      pos = closeIdx + CLOSE_TAG.length;
      continue;
    }
    if (openIdx > 0 && content[openIdx - 1] === "\\") {
      skipped.push({ reason: "escaped-marker", snippet: snippet(content, openIdx) });
      pos = skipPastClose(lower, openIdx + OPEN_TAG.length);
      continue;
    }
    const idStart = openIdx + OPEN_TAG.length;
    let idEnd = idStart;
    while (idEnd < len && ID_CHARS.test(content[idEnd])) idEnd += 1;
    if (idEnd === idStart) {
      skipped.push({ reason: "empty-agent", snippet: snippet(content, openIdx) });
      pos = skipPastClose(lower, idEnd);
      continue;
    }
    if (content[idEnd] !== "]") {
      skipped.push({ reason: "bad-open-tag", snippet: snippet(content, openIdx) });
      pos = skipPastClose(lower, idEnd);
      continue;
    }
    const taskStart = idEnd + 1;
    const endIdx = lower.indexOf(CLOSE_TAG, taskStart);
    if (endIdx === -1) {
      skipped.push({ reason: "unclosed-marker", snippet: snippet(content, openIdx) });
      pos = len;
      continue;
    }
    const task = content.slice(taskStart, endIdx).trim();
    if (!task) {
      skipped.push({ reason: "empty-task", snippet: snippet(content, openIdx) });
      pos = endIdx + CLOSE_TAG.length;
      continue;
    }
    calls.push({
      targetAgent: content.slice(idStart, idEnd),
      task,
      fullMatch: content.slice(openIdx, endIdx + CLOSE_TAG.length),
      start: openIdx,
      end: endIdx + CLOSE_TAG.length,
    });
    pos = endIdx + CLOSE_TAG.length;
  }
  return { calls, skipped };
}

// Drop whole-line generic model chatter from mission/chat output.
// Non-string input passes through unchanged; anything else is trimmed.
function stripMissionChatArtifacts(text) {
  if (!text || typeof text !== "string") return text;
  const kept = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed && CHATTER_LINES.some((re) => re.test(trimmed))) continue;
    kept.push(line);
  }
  return kept.join("\n").trim();
}

function createAgentCaller(opts) {
  const o = opts || {};
  if (typeof o.callModel !== "function") throw new Error("createAgentCaller needs callModel");
  if (typeof o.buildSystemPrompt !== "function") throw new Error("createAgentCaller needs buildSystemPrompt");
  if (typeof o.findAgent !== "function") throw new Error("createAgentCaller needs findAgent");
  const maxCallsPerTurn = readPositiveInt(
    o.maxCallsPerTurn !== undefined ? o.maxCallsPerTurn : process.env.AGENT_CALL_MAX_PER_TURN,
    Number(DEFAULTS.AGENT_CALL_MAX_PER_TURN),
  );
  const maxDepth = readPositiveInt(
    o.maxDepth !== undefined ? o.maxDepth : process.env.AGENT_CALL_MAX_DEPTH,
    Number(DEFAULTS.AGENT_CALL_MAX_DEPTH),
  );

  // One agent-to-agent call. `tools` is the provider-shaped tool array
  // to offer (the session's single dispatcher tool, or undefined for
  // no tools); raw builtin defs are NOT accepted here — they are not
  // a provider schema and the boundary validator rejects them.
  // callOpts is {counter, usage, context, dispatch, execute}: with
  // tools + dispatch + execute the call runs through the real tool
  // loop, otherwise it is one model call. Without a counter a
  // throwaway one is used so the call still counts against the
  // per-turn cap. Returns {success, content, agent} or
  // {success:false, reason} — reasons are fixed English codes.
  async function executeAgentCall(sourceAgent, targetAgentId, task, sessionId, tools, callOpts) {
    const cOpts = callOpts || {};
    if (!sourceAgent || typeof sourceAgent !== "object" || typeof sourceAgent.id !== "string" || !sourceAgent.id) {
      return { success: false, reason: "bad-source" };
    }
    if (typeof targetAgentId !== "string" || !targetAgentId) {
      return { success: false, reason: "bad-target" };
    }
    if (typeof task !== "string" || !task.trim()) {
      return { success: false, reason: "empty-task" };
    }
    if (tools !== undefined && !Array.isArray(tools)) {
      return { success: false, reason: "bad-tools" };
    }
    const target = o.findAgent(targetAgentId);
    if (!target) return { success: false, reason: "unknown-agent" };
    if (targetAgentId === sourceAgent.id) return { success: false, reason: "self-call" };
    const counter = cOpts.counter || { callsUsed: 0, maxCalls: maxCallsPerTurn };
    let systemPrompt;
    try {
      const base = o.buildSystemPrompt(targetAgentId, { mode: "agent_call", context: cOpts.context });
      const sourceName = sourceAgent.name || sourceAgent.id;
      systemPrompt = base + "\n\n" + AGENT_CALL_INSTRUCTION.replace("%s", sourceName);
    } catch (_) {
      return { success: false, reason: "prompt-failed" };
    }
    const offered = Array.isArray(tools) && tools.length > 0 ? tools : undefined;
    const canLoop = !!offered && typeof cOpts.dispatch === "function" && typeof cOpts.execute === "function";
    let answer;
    if (canLoop) {
      const chatFn = async (msgs, offeredTools) => {
        const r = await o.callModel(
          targetAgentId, msgs, counter, offeredTools,
          { systemPrompt, usage: cOpts.usage, context: cOpts.context },
        );
        return {
          ok: !!(r && r.ok),
          content: (r && r.answer) || "",
          tool_calls: (r && r.tool_calls) || null,
          error: (r && r.reason) || undefined,
        };
      };
      let looped;
      try {
        const loop = createToolLoop({
          chat: chatFn,
          dispatch: cOpts.dispatch,
          execute: cOpts.execute,
        });
        looped = await loop.run([{ role: "user", content: task }], offered);
      } catch (_) {
        return { success: false, reason: "call-failed" };
      }
      if (!looped || !looped.ok) {
        return { success: false, reason: (looped && looped.reason) || "call-failed" };
      }
      answer = looped.answer;
    } else {
      let result;
      try {
        result = await o.callModel(
          targetAgentId,
          [{ role: "user", content: task }],
          counter,
          offered,
          { systemPrompt, usage: cOpts.usage, context: cOpts.context },
        );
      } catch (_) {
        return { success: false, reason: "call-failed" };
      }
      if (!result || !result.ok) {
        return { success: false, reason: (result && result.reason) || "call-failed" };
      }
      answer = result.answer;
    }
    const content = typeof answer === "string" ? answer : "";
    if (!content.trim()) return { success: false, reason: "empty-agent-answer" };
    return { success: true, content, agent: target.name || targetAgentId };
  }

  // Resolve every marker in `answer`: strip chatter, then parse and
  // execute round by round (a result may hold a marker of its own).
  // A failed call leaves its marker in place and is never retried on
  // a later depth. Stops with stopped "agent-call-cap" (per-turn cap),
  // "agent-call-depth-cap" (markers remain after the last round), or
  // "call-budget-exceeded" (the shared counter is spent).
  // Returns {text, calls, skipped, stopped}.
  async function resolveAgentCalls(answer, sourceAgent, opts2) {
    const rOpts = opts2 || {};
    const out = { text: "", calls: [], skipped: [], stopped: null };
    if (typeof answer !== "string") {
      out.skipped.push({ reason: "not-a-string", snippet: "" });
      return out;
    }
    const maxCalls = rOpts.maxCalls !== undefined
      ? readPositiveInt(rOpts.maxCalls, maxCallsPerTurn)
      : maxCallsPerTurn;
    const depthCap = rOpts.maxDepth !== undefined
      ? readPositiveInt(rOpts.maxDepth, maxDepth)
      : maxDepth;
    let text = stripMissionChatArtifacts(answer);
    const failed = new Set();
    const seenSkipped = new Set();
    const pushSkipped = (reason, snip) => {
      const key = reason + "\0" + snip;
      if (seenSkipped.has(key)) return;
      seenSkipped.add(key);
      out.skipped.push({ reason, snippet: snip });
    };
    let callsMade = 0;
    for (let depth = 0; depth < depthCap; depth += 1) {
      const parsed = parseAgentCalls(text);
      for (const s of parsed.skipped) pushSkipped(s.reason, s.snippet);
      const pending = parsed.calls.filter((c) => !failed.has(c.fullMatch));
      for (const c of parsed.calls) {
        if (failed.has(c.fullMatch)) pushSkipped("failed-earlier", snippet(c.fullMatch, 0));
      }
      if (pending.length === 0) break;
      // Execute in document order, then splice replacements from last
      // to first so earlier offsets stay valid.
      const results = [];
      let hitCap = false;
      for (const call of pending) {
        if (callsMade >= maxCalls) { hitCap = true; break; }
        if (rOpts.counter && rOpts.counter.callsUsed >= rOpts.counter.maxCalls) {
          out.stopped = "call-budget-exceeded";
          break;
        }
        const r = await executeAgentCall(
          sourceAgent, call.targetAgent, call.task,
          rOpts.sessionId, rOpts.tools,
          { counter: rOpts.counter, usage: rOpts.usage, context: rOpts.context, dispatch: rOpts.dispatch, execute: rOpts.execute },
        );
        callsMade += 1;
        results.push({ call, result: r });
        if (r.success) {
          out.calls.push({ targetAgent: call.targetAgent, ok: true, agent: r.agent });
        } else {
          out.calls.push({ targetAgent: call.targetAgent, ok: false, reason: r.reason });
          failed.add(call.fullMatch);
        }
      }
      for (let i = results.length - 1; i >= 0; i -= 1) {
        const { call, result } = results[i];
        if (!result.success) continue;
        const replacement = "\n\n[Reply from " + result.agent + "]\n" + result.content;
        text = text.slice(0, call.start) + replacement + text.slice(call.end);
      }
      if (out.stopped) break;
      if (hitCap) { out.stopped = "agent-call-cap"; break; }
    }
    if (!out.stopped) {
      const rest = parseAgentCalls(text);
      const remaining = rest.calls.filter((c) => !failed.has(c.fullMatch));
      if (remaining.length > 0) out.stopped = "agent-call-depth-cap";
    }
    out.text = text;
    return out;
  }

  return { parseAgentCalls, stripMissionChatArtifacts, executeAgentCall, resolveAgentCalls, maxCallsPerTurn, maxDepth };
}

module.exports = { parseAgentCalls, stripMissionChatArtifacts, createAgentCaller };
