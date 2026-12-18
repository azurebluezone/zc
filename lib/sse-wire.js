"use strict";
// ─── lib/sse-wire.js ──────────────────────────────────────────────────
// Raw SSE tap + OpenAI chat-completions event validator.
//
// Why: a strict OpenAI client (OpenCode's chat-completions route) decodes
// every `data:` payload with a schema where `choices`, `usage`, `error`,
// `delta` and every nested field are optional-but-typed. One unexpected
// type (an error string instead of an error object, a number where a
// string belongs) rejects the *whole* stream as
// "Invalid <route> stream event" — and the client never says which frame.
//
// This module mirrors that event schema so the gateway can point at the
// exact frame, provider, model, agent and chunk index before the client
// gives up. It also records the raw upstream line when a provider sends
// something that is not JSON, instead of dropping it silently.
//
// Logging policy:
//   • a schema violation is ALWAYS written (that is the bug we chase);
//   • every frame is written only when ZC_SSE_DEBUG=1.
// Output: logs/sse-raw.log, one JSON object per line.

const fs = require("fs");
const path = require("path");

const DEFAULT_LOG = path.join(__dirname, "..", "logs", "sse-raw.log");

function typeName(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function violation(list, at, expected, actual) {
  list.push({ path: at, expected, actual: typeName(actual) });
}

function optionalString(obj, key, at, list) {
  const value = obj[key];
  if (value === undefined || value === null) return;
  if (typeof value !== "string") violation(list, at + "." + key, "string|null", value);
}

function optionalNumber(obj, key, at, list) {
  const value = obj[key];
  if (value === undefined || value === null) return;
  if (typeof value !== "number" || Number.isNaN(value)) {
    violation(list, at + "." + key, "number|null", value);
  }
}

function checkUsage(usage, at, list) {
  if (usage === undefined || usage === null) return;
  if (typeof usage !== "object" || Array.isArray(usage)) {
    violation(list, at, "object|null", usage);
    return;
  }
  [
    "prompt_tokens", "completion_tokens", "total_tokens",
    "cached_tokens", "prompt_cache_hit_tokens",
    "cache_read_input_tokens", "cache_created_input_tokens",
    "reasoning_tokens",
  ].forEach((key) => optionalNumber(usage, key, at, list));
  ["prompt_tokens_details", "completion_tokens_details"].forEach((key) => {
    const detail = usage[key];
    if (detail === undefined || detail === null) return;
    if (typeof detail !== "object" || Array.isArray(detail)) {
      violation(list, at + "." + key, "object|null", detail);
      return;
    }
    ["cached_tokens", "cache_write_tokens", "reasoning_tokens",
      "accepted_prediction_tokens", "rejected_prediction_tokens"]
      .forEach((inner) => optionalNumber(detail, inner, at + "." + key, list));
  });
}

function checkToolCallDelta(call, at, list) {
  if (call === null || typeof call !== "object" || Array.isArray(call)) {
    violation(list, at, "object", call);
    return;
  }
  optionalNumber(call, "index", at, list);
  optionalString(call, "id", at, list);
  const fn = call.function;
  if (fn !== undefined && fn !== null) {
    if (typeof fn !== "object" || Array.isArray(fn)) {
      violation(list, at + ".function", "object|null", fn);
    } else {
      optionalString(fn, "name", at + ".function", list);
      optionalString(fn, "arguments", at + ".function", list);
    }
  }
  const custom = call.custom;
  if (custom !== undefined && custom !== null) {
    if (typeof custom !== "object" || Array.isArray(custom)) {
      violation(list, at + ".custom", "object|null", custom);
    } else {
      optionalString(custom, "name", at + ".custom", list);
      optionalString(custom, "input", at + ".custom", list);
    }
  }
}

function checkDelta(delta, at, list) {
  if (delta === undefined || delta === null) return;
  if (typeof delta !== "object" || Array.isArray(delta)) {
    violation(list, at, "object|null", delta);
    return;
  }
  [
    "content", "refusal", "reasoning_content", "reasoning",
    "reasoning_text", "reasoning_opaque",
  ].forEach((key) => optionalString(delta, key, at, list));
  const calls = delta.tool_calls;
  if (calls !== undefined && calls !== null) {
    if (!Array.isArray(calls)) {
      violation(list, at + ".tool_calls", "array|null", calls);
    } else {
      calls.forEach((call, i) => checkToolCallDelta(call, at + ".tool_calls[" + i + "]", list));
    }
  }
}

function checkChoice(choice, at, list) {
  if (choice === null || typeof choice !== "object" || Array.isArray(choice)) {
    violation(list, at, "object", choice);
    return;
  }
  checkDelta(choice.delta, at + ".delta", list);
  optionalString(choice, "finish_reason", at, list);
  optionalString(choice, "native_finish_reason", at, list);
  checkUsage(choice.usage, at + ".usage", list);
}

function checkError(err, at, list) {
  if (err === undefined || err === null) return;
  if (typeof err !== "object" || Array.isArray(err)) {
    // The proven breaker: {error:"provider-failed"} rejects the stream.
    violation(list, at, "object|null", err);
    return;
  }
  // message is required by the client schema (Schema.String).
  if (typeof err.message !== "string") {
    violation(list, at + ".message", "string", err.message);
  }
  const code = err.code;
  if (code !== undefined && code !== null && typeof code !== "string" && typeof code !== "number") {
    violation(list, at + ".code", "string|number|null", code);
  }
}

// Validate one decoded SSE payload against the OpenAI chat-completions
// event schema (choices/usage/error optional, inner fields typed).
function validateChatEvent(value) {
  if (value === "[DONE]") return { ok: true, violations: [] };
  const list = [];
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    violation(list, "$", "object", value);
    return { ok: false, violations: list };
  }
  const choices = value.choices;
  if (choices !== undefined && choices !== null) {
    if (!Array.isArray(choices)) {
      violation(list, "choices", "array|null", choices);
    } else {
      choices.forEach((choice, i) => checkChoice(choice, "choices[" + i + "]", list));
    }
  }
  checkUsage(value.usage, "usage", list);
  checkError(value.error, "error", list);
  return { ok: list.length === 0, violations: list };
}

function parseJsonOption(raw) {
  if (raw === "[DONE]") return { ok: true, value: "[DONE]" };
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function debugEnabled() {
  return process.env.ZC_SSE_DEBUG === "1";
}

function open(options) {
  const opts = options || {};
  const logFile = opts.logFile || DEFAULT_LOG;
  const route = opts.route || "chat-completions";
  const meta = { provider: null, model: null, agent: null };
  let chunk = 0;
  let closed = false;

  function write(entry) {
    if (closed) return;
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.appendFileSync(logFile, JSON.stringify(entry) + "\n");
    } catch (_) {
      // Logging must never break a live stream.
    }
  }

  // Record one outgoing SSE payload (the exact string after `data: `).
  function emitRaw(raw, info) {
    chunk += 1;
    const info2 = info || {};
    const parsed = parseJsonOption(raw);
    const result = parsed.ok
      ? validateChatEvent(parsed.value)
      : { ok: false, violations: [{ path: "$", expected: "json", actual: "unparseable: " + parsed.error }] };
    const entry = {
      ts: new Date().toISOString(),
      level: result.ok ? "SSE_FRAME" : "SSE_INVALID_FRAME",
      route,
      event: info2.event || "data",
      chunk,
      provider: meta.provider,
      model: meta.model,
      agent: meta.agent,
      valid: result.ok,
      violations: result.violations,
      raw,
    };
    if (!result.ok || debugEnabled()) write(entry);
    return result;
  }

  function emitFrame(frame, info) {
    return emitRaw(JSON.stringify(frame), info);
  }

  // Provider/model are known only after the router picks a candidate. The
  // chat loop calls setProvider() before tokens flow, so later frames carry
  // the real attribution.
  function setProvider(provider, model) {
    if (provider) meta.provider = provider;
    if (model) meta.model = model;
  }

  function setMeta(patch) {
    if (!patch) return;
    if (patch.provider !== undefined) meta.provider = patch.provider;
    if (patch.model !== undefined) meta.model = patch.model;
    if (patch.agent !== undefined) meta.agent = patch.agent;
  }

  function close() {
    closed = true;
  }

  return { emitRaw, emitFrame, setProvider, setMeta, close, logFile, meta };
}

// An upstream provider line that is not JSON (truncated frame, HTML error
// page, multi-line data) is currently dropped silently in the adapter. This
// records the exact line with its provider and model so the failure has a
// location instead of an empty answer.
function upstreamParseFail(info) {
  const data = info || {};
  const target = data.logFile || DEFAULT_LOG;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.appendFileSync(target, JSON.stringify({
      ts: new Date().toISOString(),
      level: "SSE_UPSTREAM_PARSE_FAIL",
      provider: data.provider || null,
      model: data.model || null,
      error: data.error || "invalid JSON",
      raw: String(data.raw == null ? "" : data.raw),
    }) + "\n");
  } catch (_) {
    // Never break the stream for a log write.
  }
}

module.exports = {
  validateChatEvent,
  parseJsonOption,
  open,
  upstreamParseFail,
  debugEnabled,
  DEFAULT_LOG,
};
