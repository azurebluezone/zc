// Hardened tool-call extractor kept as the reference implementation.
// REFERENCE-ONLY (Phase AR, audit 16 / review F-13): the live dispatcher
// (modules/tool-dispatcher/tool-dispatcher.js) uses its own sanitizer,
// not this file - this hardened extractor has no production caller. It is
// kept as the reference implementation (allowlist required, bare-JSON off,
// object args only, cap on all dialects, deterministic ids). Wiring it
// means swapping it into the dispatcher and re-running the dispatcher
// tests against the live path. Do not assume it runs in the live gateway.
// Differences from the original (commit 04a5867), each a found gap:
//   1. Allowlist is REQUIRED. The original accepted any tool name when no
//      allowlist was given (allowset null) — an open door, now fail-closed.
//   2. Bare-JSON fallback (D5) is OFF by default. Any JSON-looking object
//      with name+arguments in prose became a tool call — an injection door.
//      Opt in with allowBareJson: true, knowing the risk.
//   3. Arguments must be a JSON object. The original wrapped a string arg
//      as {input: text} — silent invention, now rejected (bad-args).
//   4. Call cap applies to ALL dialects (default 5), not only D5.
//   5. Call ids are deterministic (san_1, san_2, ...) — the original used
//      Date.now(), which collides inside one millisecond.
//   6. cleaned strips ALL marker regions found, not only the first dialect.
//   7. Every dropped candidate is reported in rejected[] with its reason.
//   8. A path-escape candidate fails the whole extraction (ok:false, no
//      calls) — one hostile marker must not ride along with good ones.
// Zero dependencies. Node >= 18.
"use strict";

const path = require("node:path");

const CLOSE_INVOKE = "<" + "/invoke>";

const FENCE_RE = /```(tool_call|toolcalls|tool_calls|function_call)\s*\n([\s\S]*?)```/g;
const INVOKE_RE = new RegExp(
  '<invoke\\s+name="([^"]+)"\\s*>([\\s\\S]*?)' + CLOSE_INVOKE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  "g",
);
const FL_RE = /\[\[FL\]\]([\s\S]*?)\[\[\/FL\]\]/g;

// Parameter names that carry filesystem paths (same set as tool-dispatcher).
const PATH_PARAMS = new Set(["path", "directory", "from", "to"]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function escapesWorkingDir(value, workingDir) {
  const base = path.resolve(workingDir);
  const resolved = path.resolve(base, String(value));
  return resolved !== base && !resolved.startsWith(base + path.sep);
}

function balancedJson(text, from) {
  const start = text.indexOf("{", from);
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (esc) { esc = false; continue; }
    if (ch === "\\") { esc = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return { json: text.slice(start, i + 1), end: i + 1 };
    }
  }
  return null;
}

/**
 * Extract tool calls from plain model text.
 * @param {string} text
 * @param {string[]} allowlist  REQUIRED — names of tools actually sent
 * @param {object} [opts]
 * @param {number} [opts.maxCalls=5]
 * @param {boolean} [opts.allowBareJson=false]  D5 fallback, off by default
 * @param {string} [opts.workingDir]  reject path args escaping this dir
 * @param {string} [opts.idPrefix="san"]
 * @returns {{ok, reason?, tool_calls, cleaned, dialect, rejected}}
 */
function extractToolCalls(text, allowlist, opts) {
  const options = opts || {};
  const maxCalls = Number.isFinite(options.maxCalls) && options.maxCalls > 0
    ? Math.floor(options.maxCalls) : 5;
  const idPrefix = options.idPrefix || "san";
  const empty = { ok: false, tool_calls: [], cleaned: text || "", dialect: null, rejected: [] };
  if (!text || typeof text !== "string") return { ...empty, reason: "no-text" };
  if (!Array.isArray(allowlist) || allowlist.length === 0) {
    return { ...empty, reason: "allowlist-required" };
  }
  const allowset = new Set(allowlist);
  const workingDir = options.workingDir ? path.resolve(String(options.workingDir)) : null;

  const calls = [];
  const rejected = [];
  let dialect = null;
  let counter = 0;
  let pathEscape = false;

  function collectOne(item, fromDialect) {
    if (!item || typeof item !== "object") return;
    if (typeof item.name !== "string" || !item.name) {
      rejected.push({ reason: "no-name", dialect: fromDialect });
      return;
    }
    if (!allowset.has(item.name)) {
      rejected.push({ name: item.name, reason: "not-allowed", dialect: fromDialect });
      return;
    }
    const rawArgs = item.arguments !== undefined ? item.arguments
      : item.args !== undefined ? item.args
      : item.parameters !== undefined ? item.parameters
      : {};
    if (!isPlainObject(rawArgs)) {
      rejected.push({ name: item.name, reason: "bad-args", dialect: fromDialect });
      return;
    }
    if (workingDir) {
      for (const key of Object.keys(rawArgs)) {
        if (PATH_PARAMS.has(key) && typeof rawArgs[key] === "string"
          && escapesWorkingDir(rawArgs[key], workingDir)) {
          rejected.push({ name: item.name, reason: "path-escape", dialect: fromDialect });
          pathEscape = true;
          return;
        }
      }
    }
    if (calls.length >= maxCalls) {
      rejected.push({ name: item.name, reason: "over-cap", dialect: fromDialect });
      return;
    }
    counter += 1;
    calls.push({
      id: idPrefix + "_" + counter,
      type: "function",
      function: { name: item.name, arguments: JSON.stringify(rawArgs) },
    });
  }

  function parsePayload(payload, fromDialect) {
    let data;
    try {
      data = JSON.parse(String(payload).trim());
    } catch (_) {
      rejected.push({ reason: "bad-json", dialect: fromDialect });
      return;
    }
    const items = Array.isArray(data) ? data : [data];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const wrapped = item.invoke || item.function_calls;
      if (Array.isArray(wrapped)) {
        for (const w of wrapped) collectOne(w, fromDialect);
        continue;
      }
      collectOne(item, fromDialect);
    }
  }

  let m;
  let fenceFound = false;
  FENCE_RE.lastIndex = 0;
  while ((m = FENCE_RE.exec(text)) !== null) {
    fenceFound = true;
    parsePayload(m[2], "fenced");
  }
  if (fenceFound) dialect = "fenced";

  let invokeFound = false;
  INVOKE_RE.lastIndex = 0;
  while ((m = INVOKE_RE.exec(text)) !== null) {
    invokeFound = true;
    let argsObj = {};
    const raw = m[2].trim();
    if (raw) {
      try {
        argsObj = JSON.parse(raw);
      } catch (_) {
        rejected.push({ name: m[1], reason: "bad-args", dialect: "invoke" });
        continue;
      }
    }
    collectOne({ name: m[1], arguments: argsObj }, "invoke");
  }
  if (invokeFound && !dialect) dialect = "invoke";

  let flFound = false;
  FL_RE.lastIndex = 0;
  while ((m = FL_RE.exec(text)) !== null) {
    flFound = true;
    parsePayload(m[1], "FL");
  }
  if (flFound && !dialect) dialect = "FL";

  // D5 — bare balanced JSON, ONLY with explicit opt-in.
  if (options.allowBareJson && !calls.length) {
    let idx = 0;
    while (idx < text.length && calls.length < maxCalls) {
      const bal = balancedJson(text, idx);
      if (!bal) break;
      try {
        const obj = JSON.parse(bal.json);
        if (obj && typeof obj.name === "string"
          && (obj.arguments !== undefined || obj.args !== undefined || obj.parameters !== undefined)) {
          const before = calls.length;
          collectOne(obj, "bare");
          if (calls.length > before && !dialect) dialect = "bare";
        }
      } catch (_) {}
      idx = bal.end;
    }
  }

  // A path-escape attempt fails the whole extraction: no call rides along.
  if (pathEscape) {
    return {
      ok: false,
      reason: "path-escape",
      tool_calls: [],
      cleaned: text,
      dialect,
      rejected,
    };
  }
  if (!calls.length) {
    return { ok: false, reason: rejected.length ? "all-rejected" : "no-calls", tool_calls: [], cleaned: text, dialect, rejected };
  }

  // Clean: strip every marker region found, all dialects.
  let cleaned = text;
  FENCE_RE.lastIndex = 0;
  cleaned = cleaned.replace(FENCE_RE, "");
  INVOKE_RE.lastIndex = 0;
  cleaned = cleaned.replace(INVOKE_RE, "");
  FL_RE.lastIndex = 0;
  cleaned = cleaned.replace(FL_RE, "");
  cleaned = cleaned.trim();

  return { ok: true, tool_calls: calls, cleaned, dialect, rejected };
}

/**
 * One-line instruction to append to a prompt when a custom provider is
 * asked to use tools but cannot emit native tool_calls.
 */
function formatHint(tools) {
  const names = (tools || [])
    .map((t) => (t && t.function && t.function.name) || (t && t.name))
    .filter(Boolean);
  if (!names.length) return "";
  return (
    "If you cannot emit native tool_calls, reply with EXACTLY this marker format " +
    "(one per call): [[FL]]" + JSON.stringify({ name: "TOOL_NAME", arguments: {} }) +
    "[[/FL]] — available tools: " + names.join(", ") + "."
  );
}

module.exports = { extractToolCalls, formatHint, PATH_PARAMS };
