"use strict";

/**
 * modules/mcp-dispatch/mcp-dispatch.js — the ONE MCP tool route.
 *
 * MCP clients (POST /mcp, the WebSocket `mcp` frame) get a single
 * `dispatch_tool` whose inputSchema is generated from the live tool
 * register, so every parameter is visible and its required set is
 * enforced by the same dispatcher the chat path already uses.
 *
 * Two call shapes, one loop:
 *   {tool:"dispatch_tool", args:{tool:"calculate", args:{expression:"2+2"}}}
 *   {tool:"calculate", args:{expression:"2+2"}}  (legacy compatibility)
 * Both unwrap to the same {tool, args} record, go through
 * tool-dispatcher.dispatch (validation, fail-closed) and then the same
 * executor branch. No second execution path exists.
 *
 * Zero dependencies. Node >= 18.
 */

const path = require("node:path");
const { createSession, dispatch, DISPATCH_TOOL_NAME } = require("../tool-dispatcher/tool-dispatcher");

const SCHEMA_TYPES = new Set(["string", "number", "integer", "boolean", "array", "object"]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function schemaType(type) {
  return SCHEMA_TYPES.has(type) ? type : "string";
}

function normalizeExternal(tool) {
  const schema = isPlainObject(tool.inputSchema) ? tool.inputSchema : {};
  const properties = isPlainObject(schema.properties) ? schema.properties : {};
  const params = {};
  for (const key of Object.keys(properties)) {
    params[key] = properties[key] && properties[key].type ? properties[key].type : "string";
  }
  const required = Array.isArray(schema.required)
    ? schema.required.filter((key) => typeof key === "string")
    : [];
  return {
    name: tool.fullName || tool.name,
    callName: tool.fullName || tool.name,
    description: String(tool.description || "External MCP tool " + (tool.fullName || tool.name)).slice(0, 300),
    required,
    params,
    kind: "external",
  };
}

/**
 * Normalize the available tools into one register.
 * @param {object} opts
 * @param {Array}  [opts.builtins]        [{name, description, required, params}]
 * @param {Array}  [opts.externalTools]   external-mcp getAllTools() rows
 * @param {boolean}[opts.includeWorkingDir]
 * @returns {Array<{name, callName, description, required, params, kind}>}
 */
function buildToolRegister(opts) {
  const options = opts || {};
  const register = [];
  for (const tool of options.builtins || []) {
    if (!tool || typeof tool.name !== "string" || !tool.name) continue;
    register.push({
      name: tool.name,
      callName: tool.name,
      description: tool.description || "",
      required: Array.isArray(tool.required) ? tool.required.filter((k) => typeof k === "string") : [],
      params: isPlainObject(tool.params) ? tool.params : {},
      kind: "builtin",
    });
  }
  if (options.includeWorkingDir) {
    register.push({
      name: "get_working_dir",
      callName: "get_working_dir",
      description: "The bound working directory name.",
      required: [],
      params: {},
      kind: "working-dir",
    });
  }
  for (const tool of options.externalTools || []) {
    if (!tool || typeof tool !== "object") continue;
    const entry = normalizeExternal(tool);
    if (!entry.name) continue;
    register.push(entry);
  }
  for (const tool of options.connectorTools || []) {
    if (!tool || typeof tool.name !== "string" || !tool.name) continue;
    register.push({
      name: tool.name,
      callName: tool.name,
      description: tool.description || "",
      required: Array.isArray(tool.required) ? tool.required.filter((key) => typeof key === "string") : [],
      params: isPlainObject(tool.params) ? tool.params : {},
      kind: "connector",
      connector: tool.connector,
      action: tool.action,
    });
  }
  return register;
}

/**
 * Authentic MCP inputSchema for dispatch_tool, generated from the
 * register. `args` lists every parameter of every tool; `allOf` adds a
 * conditional required list per tool so `calculate` needs `expression`
 * only when `tool` is `calculate`.
 */
function buildDispatchInputSchema(register) {
  const tools = Array.isArray(register) ? register : [];
  const argsProperties = {};
  for (const tool of tools) {
    for (const key of Object.keys(tool.params || {})) {
      if (!argsProperties[key]) {
        argsProperties[key] = { type: schemaType(tool.params[key]), description: "" };
      }
      const note = tool.name + " parameter";
      argsProperties[key].description = argsProperties[key].description
        ? argsProperties[key].description + "; " + note
        : note;
    }
  }
  const schema = {
    type: "object",
    description:
      "One MCP tool call. Pick exactly one tool from `tool` and pass its arguments in `args`.",
    properties: {
      tool: {
        type: "string",
        enum: tools.map((tool) => tool.name),
        description: "The tool to run.",
      },
      args: {
        type: "object",
        description:
          "Arguments for the chosen tool. Required per tool: " +
          (tools
            .filter((tool) => tool.required.length)
            .map((tool) => tool.name + " -> " + tool.required.join(", "))
            .join("; ") || "none"),
        properties: argsProperties,
        additionalProperties: true,
      },
    },
    required: ["tool", "args"],
  };
  const branches = [];
  for (const tool of tools) {
    if (!tool.required.length) continue;
    branches.push({
      if: { properties: { tool: { const: tool.name } }, required: ["tool"] },
      then: { properties: { args: { required: tool.required.slice() } } },
    });
  }
  if (branches.length) schema.allOf = branches;
  return schema;
}

/** The single tools/list entry. */
function buildDispatchTool(register) {
  const tools = Array.isArray(register) ? register : [];
  return {
    name: DISPATCH_TOOL_NAME,
    description:
      "The single MCP tool entry point. Choose one tool and pass its arguments in `args`. " +
      "Available tools: " +
      (tools.map((tool) => tool.name).join(", ") || "none") +
      ". Per-tool required arguments are declared in the schema.",
    inputSchema: buildDispatchInputSchema(tools),
  };
}

function textContent(text) {
  return { content: [{ type: "text", text }] };
}

/**
 * The one dispatch loop. Validates with tool-dispatcher.dispatch and then
 * executes through the matching branch.
 * @param {object} opts
 * @param {Array}  opts.register
 * @param {string|null} opts.workingDir
 * @param {string} opts.tool          dispatch_tool or a legacy tool name
 * @param {object} opts.args
 * @param {Function} [opts.isEnabled] (name) -> boolean
 * @param {Function} [opts.executeBuiltin] async ({name,args}) -> {ok,result|reason}
 * @param {Function} [opts.executeExternal] async ({name,args}) -> {content}|{error}
 * @returns {Promise<{content:Array}|{error:string}>}
 */
async function executeToolCall(opts) {
  const options = opts || {};
  const register = Array.isArray(options.register) ? options.register : [];
  const requestedTool = typeof options.tool === "string" ? options.tool : "";
  const rawArgs = isPlainObject(options.args) ? options.args : {};
  let name = requestedTool;
  let args = rawArgs;
  if (requestedTool === DISPATCH_TOOL_NAME) {
    name = typeof rawArgs.tool === "string" ? rawArgs.tool : "";
    args = isPlainObject(rawArgs.args) ? rawArgs.args : {};
  }
  const session = createSession({
    tools: register.map((tool) => ({
      name: tool.name,
      description: tool.description,
      required: tool.required,
      params: tool.params,
    })),
    workingDir: options.workingDir || null,
    surface: "ws-mcp",
    privilegedAllowed: false,
    disabled: typeof options.disabled === "function" ? options.disabled() : [],
  });
  const checked = dispatch(session, { tool: name, args });
  if (!checked.ok) return { error: checked.reason || "tool-failed" };
  const call = checked.call;
  const entry = register.find((tool) => tool.name === call.name);
  if (!entry) return { error: "unknown-tool" };
  if (options.isEnabled && !options.isEnabled(call.name)) return { error: "tool-disabled" };
  if (entry.kind === "working-dir") {
    if (!options.workingDir) return { error: "no-working-dir" };
    return textContent(path.basename(options.workingDir));
  }
  if (entry.kind === "external") {
    if (typeof options.executeExternal !== "function") return { error: "tool-failed" };
    const reply = await options.executeExternal({ name: entry.callName, args: call.args });
    if (reply && Array.isArray(reply.content)) return { content: reply.content };
    return { error: (reply && reply.error) || "tool-failed" };
  }
  if (entry.kind === "connector") {
    if (typeof options.executeConnector !== "function") return { error: "tool-failed" };
    const reply = await options.executeConnector({
      name: entry.name,
      connector: entry.connector,
      action: entry.action,
      args: call.args,
    });
    if (reply && Array.isArray(reply.content)) return { content: reply.content };
    return { error: (reply && reply.error) || "tool-failed" };
  }
  if (typeof options.executeBuiltin !== "function") return { error: "tool-failed" };
  const executed = await options.executeBuiltin(call);
  if (!executed || !executed.ok) {
    return { error: (executed && executed.reason) || "tool-failed" };
  }
  const text =
    typeof executed.result === "string" ? executed.result : JSON.stringify(executed.result);
  return textContent(text);
}

module.exports = {
  DISPATCH_TOOL_NAME,
  buildToolRegister,
  buildDispatchInputSchema,
  buildDispatchTool,
  executeToolCall,
};
