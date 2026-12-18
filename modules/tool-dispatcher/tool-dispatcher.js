// Tool dispatcher: the model sees ONE tool per session, never the catalog.
// The dispatcher routes a validated call to the real tool, fail-closed.
// Keyword matches auto-return a candidate before any model call.
// Zero dependencies. Node >= 18.
"use strict";

const path = require("node:path");

const DISPATCH_TOOL_NAME = "dispatch_tool";

const surfacePolicy = require("../surface-policy");
const PRIVILEGED_TOOLS = new Set(surfacePolicy.PRIVILEGED_TOOLS);
const WEB_CHAT_TOOLS = new Set(surfacePolicy.WEB_CHAT_TOOLS);

// Parameter names that carry filesystem paths (MCP_TOOLS definitions).
const PATH_PARAMS = new Set(["path", "directory", "from", "to"]);

// Destructive shell patterns. Denylist on top of the fail-closed allowlist:
// it only ever removes calls, never grants one. terminal/exec only.
const DENIED_COMMAND_PATTERNS = [
  { re: /(^|[\s;|&])rm\s+(-[a-z]*r[a-z]*\s+)?\/(\s|;|$)/, reason: "denied-pattern:rm-root" },
  { re: /(^|[\s;|&])mkfs(\.\w+)?\s/, reason: "denied-pattern:mkfs" },
  { re: /(^|[\s;|&])dd\s+[^\n]*\bof=\/dev\//, reason: "denied-pattern:dd-device" },
  { re: />\s*\/dev\/sd[a-z]/, reason: "denied-pattern:redirect-disk" },
  { re: /\|\s*(sh|bash|zsh)\s*$/, reason: "denied-pattern:pipe-to-shell" },
  { re: /:\(\)\s*\{\s*:\|:\s*&\s*\};:/, reason: "denied-pattern:fork-bomb" },
];

function fail(message) {
  throw new Error("tool-dispatcher: " + message);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkType(value, type) {
  if (type === "string") return typeof value === "string";
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "boolean") return typeof value === "boolean";
  if (type === "array") return Array.isArray(value);
  if (type === "object") return isPlainObject(value);
  return true; // unknown type name: schema is wrong, not the call
}

function escapesWorkingDir(value, workingDir) {
  const base = path.resolve(workingDir);
  const resolved = path.resolve(base, String(value));
  return resolved !== base && !resolved.startsWith(base + path.sep);
}

/**
 * Build one session's allowlist from the tool catalog.
 * @param {object} opts
 * @param {Array}  opts.tools  [{name, description, required:[...], params:{name:type}}]
 * @param {string} [opts.workingDir]  session working directory (containment root)
 * @param {string} [opts.surface]     "web-chat" | "mission" | "editor" (default "editor")
 * @param {boolean} [opts.privilegedAllowed]  admin credential present (default false)
 * @param {string[]} [opts.disabled]  admin-panel disabled tool names
 * @returns {object} session
 */
function createSession(opts) {
  const options = opts || {};
  if (!Array.isArray(options.tools)) fail("tools array required");
  const surface = options.surface || "editor";
  const privilegedAllowed = options.privilegedAllowed === true;
  const disabled = new Set(options.disabled || []);
  const workingDir = options.workingDir ? path.resolve(String(options.workingDir)) : null;
  const tools = new Map();
  for (const def of options.tools) {
    if (!def || typeof def.name !== "string" || !def.name) continue;
    if (disabled.has(def.name)) continue;
    if (surface === "web-chat" && !WEB_CHAT_TOOLS.has(def.name)) continue;
    if (PRIVILEGED_TOOLS.has(def.name) && !privilegedAllowed) continue;
    tools.set(def.name, {
      name: def.name,
      description: def.description || "",
      required: Array.isArray(def.required) ? def.required.slice() : [],
      params: isPlainObject(def.params) ? def.params : {},
      privileged: PRIVILEGED_TOOLS.has(def.name),
    });
  }
  return {
    tools,
    workingDir,
    surface,
    privilegedAllowed,
    disabled,
    counter: 0,
    allowedNames: Array.from(tools.keys()).sort(),
  };
}

/**
 * The ONE tool schema the model sees in this session. Names only — the
 * descriptions stay server-side, so the prompt stays small.
 * Returns null when the session allows no tool at all (send no tools).
 */
function buildDispatcherTool(session) {
  if (!session || session.allowedNames.length === 0) return null;
  return {
    type: "function",
    function: {
      name: DISPATCH_TOOL_NAME,
      description:
        "Call one allowed tool. Allowed tools: " +
        session.allowedNames.join(", ") +
        ". Pick exactly one tool and its arguments.",
      parameters: {
        type: "object",
        properties: {
          tool: { type: "string", enum: session.allowedNames.slice() },
          args: { type: "object", description: "Arguments for the chosen tool." },
        },
        required: ["tool", "args"],
      },
    },
  };
}

function deniedCommand(command) {
  const text = String(command || "");
  for (const entry of DENIED_COMMAND_PATTERNS) {
    if (entry.re.test(text)) return entry.reason;
  }
  return null;
}

/**
 * Route one dispatcher call to a real tool. Fail-closed: every rejection
 * names its reason, nothing is guessed. Does NOT execute anything — the
 * caller executes the returned call record.
 * @param {object} session  from createSession
 * @param {object} call     {tool, args} or {name, arguments} (arguments may be a JSON string)
 * @returns {{ok:true, call:{id, name, args}} | {ok:false, reason, detail?}}
 */
function dispatch(session, call) {
  if (!session || !session.tools) return { ok: false, reason: "no-session" };
  if (!call || typeof call !== "object") return { ok: false, reason: "bad-call" };
  const name = call.tool || call.name;
  if (typeof name !== "string" || !name) return { ok: false, reason: "bad-call" };
  if (session.disabled.has(name)) return { ok: false, reason: "tool-disabled" };
  const def = session.tools.get(name);
  if (!def) return { ok: false, reason: "unknown-tool" };
  if (def.privileged && !session.privilegedAllowed) {
    return { ok: false, reason: "privileged-denied" };
  }
  let args = call.args !== undefined ? call.args : call.arguments;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch (_) {
      return { ok: false, reason: "bad-args" };
    }
  }
  if (!isPlainObject(args)) return { ok: false, reason: "bad-args" };
  const missing = def.required.filter((key) => args[key] === undefined || args[key] === null);
  if (missing.length) return { ok: false, reason: "missing-required", detail: missing };
  const badTypes = [];
  for (const key of Object.keys(args)) {
    const type = def.params[key];
    if (type && !checkType(args[key], type)) badTypes.push(key);
  }
  if (badTypes.length) return { ok: false, reason: "bad-type", detail: badTypes };
  if (PATH_PARAMS.size) {
    for (const key of Object.keys(args)) {
      if (!PATH_PARAMS.has(key) || typeof args[key] !== "string") continue;
      if (!session.workingDir) return { ok: false, reason: "no-working-dir" };
      if (escapesWorkingDir(args[key], session.workingDir)) {
        return { ok: false, reason: "path-escape", detail: key };
      }
    }
  }
  if ((name === "terminal" || name === "exec") && typeof args.command === "string") {
    const denied = deniedCommand(args.command);
    if (denied) return { ok: false, reason: denied };
  }
  session.counter += 1;
  return { ok: true, call: { id: "disp_" + session.counter, name, args } };
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Keyword table auto-return: match user text against the keyword table
 * BEFORE any model call. Returns candidates, longest keyword first.
 * A candidate is auto-runnable only when its tool takes no required
 * argument and is not privileged; otherwise the caller pre-selects the
 * tool for the model (saves the choosing round-trip, still needs args).
 * @param {string} text   user input
 * @param {Array}  table  [{tool, keywords:[...]}] (keywords.json)
 * @param {Map|object} [defs]  tool defs by name, for required/privileged
 * @returns {{matches: [{tool, keyword, autoRunnable, needsArgs}]}} 
 */
function matchKeywords(text, table, defs) {
  const input = String(text || "");
  const lower = input.toLowerCase();
  const byTool = new Map();
  for (const entry of table || []) {
    if (!entry || typeof entry.tool !== "string") continue;
    for (const keyword of entry.keywords || []) {
      if (typeof keyword !== "string" || !keyword) continue;
      const re = new RegExp("\\b" + escapeRegExp(keyword.toLowerCase()) + "\\b");
      if (!re.test(lower)) continue;
      const prev = byTool.get(entry.tool);
      if (!prev || keyword.length > prev.keyword.length) {
        byTool.set(entry.tool, { tool: entry.tool, keyword });
      }
    }
  }
  const getDef = (name) => {
    if (!defs) return null;
    if (defs instanceof Map) return defs.get(name) || null;
    return defs[name] || null;
  };
  const matches = Array.from(byTool.values())
    .sort((a, b) => {
      if (b.keyword.length !== a.keyword.length) return b.keyword.length - a.keyword.length;
      return a.tool < b.tool ? -1 : 1;
    })
    .map((m) => {
      const def = getDef(m.tool);
      const required = def && Array.isArray(def.required) ? def.required : null;
      const privileged = def ? Boolean(def.privileged) || PRIVILEGED_TOOLS.has(m.tool) : false;
      return {
        tool: m.tool,
        keyword: m.keyword,
        autoRunnable: required !== null && required.length === 0 && !privileged,
        needsArgs: required === null ? null : required.slice(),
      };
    });
  return { matches };
}

module.exports = {
  DISPATCH_TOOL_NAME,
  PRIVILEGED_TOOLS,
  WEB_CHAT_TOOLS,
  PATH_PARAMS,
  createSession,
  buildDispatcherTool,
  dispatch,
  matchKeywords,
};
