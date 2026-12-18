// Tool execution loop (P0 gap #23) + agent-call parsing (P2 gap #39).
//
// Note (Phase Z): parseAgentCall here only reads OpenAI-shaped
// tool_calls — it never reads [CALL:...] markers. The marker parser
// for gap #39 lives in modules/agent-call/agent-call.js.

// The model sees ONE dispatcher tool (tool-dispatcher). This loop runs the calls:
//   chat -> tool_calls -> parse -> dispatch (validate) -> execute
//   -> tool result back to the model -> chat ... until the model answers.
// It never guesses: a bad call becomes an error tool result, never an
// execution. A provider failure stops the loop (retrying a dead provider
// is the fallback's job, provider-health, not the loop's).
//
// The core loop has no provider dependency: chat, dispatch and execute are
// injected seams, so tests run without a provider or a dispatcher session.
// The only require is the tool registry, which owns the builtin definitions.
"use strict";

const apiTools = require("../api-tools/registry");
const { safeCalculate } = require("../api-tools/safe-calculate");

const MAX_ITERATIONS_DEFAULT = 5;

function fail(message) {
  throw new Error("tool-loop: " + message);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseArguments(raw) {
  if (raw === undefined || raw === null) return { ok: true, args: {} };
  if (isPlainObject(raw)) return { ok: true, args: raw };
  if (typeof raw === "string") {
    if (!raw.trim()) return { ok: true, args: {} };
    try {
      const parsed = JSON.parse(raw);
      if (!isPlainObject(parsed)) return { ok: false, reason: "bad-args" };
      return { ok: true, args: parsed };
    } catch (_) {
      return { ok: false, reason: "bad-args" };
    }
  }
  return { ok: false, reason: "bad-args" };
}

/**
 * Parse one OpenAI-shaped tool_call into {tool, args}.
 * Handles both shapes the model can return:
 * - the dispatcher wrapper: name "dispatch_tool", arguments
 *   {"tool": "<name>", "args": {...}} — the tool-dispatcher design;
 * - a direct call: any other name IS the tool, arguments are its args.
 * The inner args of a wrapper call pass through as-is (object or string);
 * the dispatcher validates them. A wrapper naming "dispatch_tool" again
 * is a bad call, never a recursion.
 * @returns {{ok:true, id, tool, args} | {ok:false, reason, id}}
 */
function parseAgentCall(toolCall) {
  if (!toolCall || typeof toolCall !== "object") return { ok: false, reason: "bad-call", id: null };
  const fn = toolCall.function || toolCall;
  if (!fn || typeof fn.name !== "string" || !fn.name) {
    return { ok: false, reason: "bad-call", id: null };
  }
  const id = typeof toolCall.id === "string" ? toolCall.id : null;
  if (fn.name === "dispatch_tool") {
    const parsed = parseArguments(fn.arguments);
    if (!parsed.ok) return { ok: false, reason: parsed.reason, id };
    const inner = parsed.args;
    if (typeof inner.tool !== "string" || !inner.tool) {
      return { ok: false, reason: "bad-call", id };
    }
    if (inner.tool === "dispatch_tool") return { ok: false, reason: "bad-call", id };
    return { ok: true, id, tool: inner.tool, args: inner.args === undefined ? {} : inner.args };
  }
  const parsed = parseArguments(fn.arguments);
  if (!parsed.ok) return { ok: false, reason: parsed.reason, id };
  return { ok: true, id, tool: fn.name, args: parsed.args };
}

// ─── Built-in safe tools (the registry owns the definitions) ──────────
// Every builtin is an individual ZC_TOOL module under modules/api-tools/tools.
// Privileged tools (write_file, terminal, ...) are NOT registered: they need
// an admin credential and a working directory, which the gateway handles.
const BUILTIN_TOOLS = apiTools.definitions;

function createBuiltinExecutor() {
  return apiTools.createExecutor();
}

// ─── The loop ──────────────────────────────────────────────────────────
/**
 * @param {object} opts
 * @param {Function} opts.chat      async (messages, tools) -> {ok, content, tool_calls, error}
 * @param {Function} opts.dispatch  (call) -> {ok, call:{id,name,args}} | {ok:false, reason}
 * @param {Function} opts.execute   async (call) -> {ok, result} | {ok:false, reason}
 * @param {number}   [opts.maxIterations]  model rounds, default 5
 * @returns {{run(messages, tools)}}
 * run() returns {ok:true, answer, callsUsed, toolCalls:[{name, args, ok, result|reason, id}], usage, promptEstimate}
 * or {ok:false, reason, callsUsed, toolCalls, usage, promptEstimate}. When tools is null/empty
 * it is a single chat call, exactly the old path. Phase AS: each record keeps
 * the parsed args and the provider call id, so the gateway can answer the
 * client with OpenAI-shaped tool_calls (the tool that actually ran, not the
 * dispatcher wrapper); usage is summed across rounds (a round without a
 * usage report contributes nothing, never an invented count).
 */
function createToolLoop(opts) {
  const options = opts || {};
  if (typeof options.chat !== "function") fail("chat function required");
  if (typeof options.dispatch !== "function") fail("dispatch function required");
  if (typeof options.execute !== "function") fail("execute function required");
  const maxIterations =
    Number.isInteger(options.maxIterations) && options.maxIterations > 0
      ? options.maxIterations
      : MAX_ITERATIONS_DEFAULT;
  return {
    run: (messages, tools) => runLoop(options, maxIterations, messages, tools),
  };
}

async function runLoop(opts, maxIterations, messages, tools) {
  const history = Array.isArray(messages) ? messages.slice() : [];
  const toolCalls = [];
  let callsUsed = 0;
  // Phase AS: usage is summed across rounds — prompt + completion +
  // total, numbers only. A round whose provider reports no usage adds
  // nothing; the sum is never padded to look complete. promptEstimate
  // is the LAST round's prompt-token estimate (history is re-sent every
  // round, so summing it would triple-count); the gateway uses it only
  // when the provider reports no usage at all.
  let usage = null;
  let promptEstimate = null;
  const addUsage = (u) => {
    if (!u || typeof u !== "object") return;
    if (!usage) usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    for (const key of ["prompt_tokens", "completion_tokens", "total_tokens"]) {
      if (Number.isFinite(u[key])) usage[key] += u[key];
    }
  };
  const addPromptEstimate = (n) => {
    if (Number.isFinite(n)) promptEstimate = n;
  };
  const toolList = Array.isArray(tools) && tools.length > 0 ? tools : null;

  if (!toolList) {
    const first = await opts.chat(history, null);
    callsUsed += 1;
    if (!first || !first.ok) {
      return { ok: false, reason: (first && first.error) || "provider-failed", callsUsed, toolCalls, usage, promptEstimate };
    }
    addUsage(first.usage);
    addPromptEstimate(first.promptEstimate);
    const text = typeof first.content === "string" ? first.content : "";
    if (!text.trim()) return { ok: false, reason: "empty-agent-answer", callsUsed, toolCalls, usage, promptEstimate };
    return { ok: true, answer: text, callsUsed, toolCalls, usage, promptEstimate };
  }

  for (let iter = 0; iter < maxIterations; iter += 1) {
    const res = await opts.chat(history, toolList);
    callsUsed += 1;
    if (!res || !res.ok) {
      return { ok: false, reason: (res && res.error) || "provider-failed", callsUsed, toolCalls, usage, promptEstimate };
    }
    addUsage(res.usage);
    addPromptEstimate(res.promptEstimate);
    const calls = Array.isArray(res.tool_calls) ? res.tool_calls : [];
    const text = typeof res.content === "string" ? res.content : "";
    if (calls.length === 0) {
      if (!text.trim()) return { ok: false, reason: "empty-agent-answer", callsUsed, toolCalls, usage, promptEstimate };
      return { ok: true, answer: text, callsUsed, toolCalls, usage, promptEstimate };
    }
    history.push({ role: "assistant", content: text, tool_calls: calls });
    for (const tc of calls) {
      const callId = (tc && typeof tc.id === "string" && tc.id) || "loop_call_" + toolCalls.length;
      const parsed = parseAgentCall(tc);
      if (!parsed.ok) {
        toolCalls.push({ name: null, ok: false, reason: parsed.reason, id: callId });
        history.push({
          role: "tool",
          tool_call_id: callId,
          content: JSON.stringify({ error: parsed.reason }),
        });
        continue;
      }
      const routed = opts.dispatch({ tool: parsed.tool, args: parsed.args });
      if (!routed.ok) {
        toolCalls.push({ name: parsed.tool, args: parsed.args, ok: false, reason: routed.reason, id: callId });
        history.push({
          role: "tool",
          tool_call_id: callId,
          content: JSON.stringify({ error: routed.reason }),
        });
        continue;
      }
      let executed;
      try {
        executed = await opts.execute(routed.call);
      } catch (e) {
        executed = { ok: false, reason: e && e.message ? e.message : String(e) };
      }
      if (!executed || !executed.ok) {
        const reason = (executed && executed.reason) || "tool-failed";
        toolCalls.push({ name: parsed.tool, args: parsed.args, ok: false, reason, id: callId });
        history.push({
          role: "tool",
          tool_call_id: callId,
          content: JSON.stringify({ error: reason }),
        });
        continue;
      }
      toolCalls.push({ name: parsed.tool, args: parsed.args, ok: true, result: executed.result, id: callId });
      history.push({
        role: "tool",
        tool_call_id: callId,
        content:
          typeof executed.result === "string"
            ? executed.result
            : JSON.stringify(executed.result),
      });
    }
  }
  return { ok: false, reason: "tool-loop-budget-exceeded", callsUsed, toolCalls, usage, promptEstimate };
}

module.exports = {
  MAX_ITERATIONS_DEFAULT,
  BUILTIN_TOOLS,
  parseAgentCall,
  safeCalculate,
  createBuiltinExecutor,
  createToolLoop,
};
