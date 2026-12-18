"use strict";

// The one API tool registry. Every tool is an individual module under
// modules/api-tools/tools/ carrying the ZC_TOOL marker; this registry loads
// them, validates each definition against schema.json, and provides the one
// executor used by the chat loop and the MCP route.
const fs = require("node:fs");
const path = require("node:path");

const SCHEMA_PATH = path.join(__dirname, "schema.json");
const TOOLS_DIR = path.join(__dirname, "tools");
const MARKER = "ZC_TOOL";
const DEFINITION_KEYS = ["marker", "name", "description", "inputSchema"];
const INPUT_SCHEMA_KEYS = ["type", "properties", "required", "additionalProperties"];

const schema = JSON.parse(fs.readFileSync(SCHEMA_PATH, "utf8"));

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Validate one tool definition against schema.json. Returns error strings.
function validateDefinition(definition) {
  const errors = [];
  if (!isPlainObject(definition)) return ["definition is not an object"];
  for (const key of Object.keys(definition)) {
    if (!DEFINITION_KEYS.includes(key)) errors.push("unknown key: " + key);
  }
  for (const key of schema.required || []) {
    if (!(key in definition)) errors.push("missing " + key);
  }
  if (definition.marker !== MARKER) errors.push("marker must be " + MARKER);
  if (typeof definition.name !== "string" || !/^[a-z][a-z0-9_]*$/.test(definition.name)) {
    errors.push("name must match ^[a-z][a-z0-9_]*$");
  }
  if (typeof definition.description !== "string" || !definition.description.trim()) {
    errors.push("description must be a non-empty string");
  }
  const input = definition.inputSchema;
  if (!isPlainObject(input)) {
    errors.push("inputSchema must be an object");
    return errors;
  }
  for (const key of Object.keys(input)) {
    if (!INPUT_SCHEMA_KEYS.includes(key)) errors.push("unknown inputSchema key: " + key);
  }
  if (input.type !== "object") errors.push("inputSchema.type must be object");
  if (!isPlainObject(input.properties)) {
    errors.push("inputSchema.properties must be an object");
  } else {
    for (const key of Object.keys(input.properties)) {
      const property = input.properties[key];
      if (!isPlainObject(property) || typeof property.type !== "string") {
        errors.push("inputSchema.properties." + key + " must have a string type");
      }
    }
  }
  if (input.required !== undefined) {
    if (!Array.isArray(input.required) || input.required.some((key) => typeof key !== "string")) {
      errors.push("inputSchema.required must be a string array");
    }
  }
  if (input.additionalProperties !== undefined && typeof input.additionalProperties !== "boolean") {
    errors.push("inputSchema.additionalProperties must be a boolean");
  }
  return errors;
}

function loadTools() {
  if (!fs.existsSync(TOOLS_DIR)) return [];
  const files = fs.readdirSync(TOOLS_DIR).filter((file) => file.endsWith(".js")).sort();
  const tools = [];
  const seen = new Set();
  for (const file of files) {
    const loaded = require(path.join(TOOLS_DIR, file));
    const definition = {
      marker: loaded && loaded.marker,
      name: loaded && loaded.name,
      description: loaded && loaded.description,
      inputSchema: loaded && loaded.inputSchema,
    };
    const errors = validateDefinition(definition);
    if (errors.length) {
      throw new Error("api-tools: " + file + ": " + errors.join("; "));
    }
    if (typeof loaded.handler !== "function") {
      throw new Error("api-tools: " + file + ": handler must be a function");
    }
    if (seen.has(definition.name)) {
      throw new Error("api-tools: duplicate tool name " + definition.name);
    }
    seen.add(definition.name);
    const required = Array.isArray(definition.inputSchema.required)
      ? definition.inputSchema.required.slice()
      : [];
    const params = {};
    for (const key of Object.keys(definition.inputSchema.properties)) {
      params[key] = definition.inputSchema.properties[key].type;
    }
    tools.push({
      marker: definition.marker,
      name: definition.name,
      description: definition.description,
      inputSchema: definition.inputSchema,
      required,
      params,
      handler: loaded.handler,
    });
  }
  return tools;
}

// Loaded once per process; a bad definition fails the process at require time.
const tools = loadTools();
const byName = new Map(tools.map((tool) => [tool.name, tool]));

function names() {
  return tools.map((tool) => tool.name);
}

function has(name) {
  return byName.has(name);
}

function get(name) {
  return byName.get(name) || null;
}

async function execute(call, ctx) {
  if (!call || typeof call.name !== "string" || !call.name) {
    return { ok: false, reason: "bad-call" };
  }
  const tool = get(call.name);
  if (!tool) return { ok: false, reason: "unknown-tool" };
  const args = isPlainObject(call.args) ? call.args : {};
  for (const key of tool.required) {
    if (!Object.prototype.hasOwnProperty.call(args, key)) {
      return { ok: false, reason: "missing-required" };
    }
  }
  try {
    const result = await tool.handler(args, ctx || {});
    if (result && typeof result === "object" && "ok" in result) return result;
    return { ok: true, result };
  } catch (error) {
    return { ok: false, reason: "handler-failed", error: String(error && error.message ? error.message : error) };
  }
}

function createExecutor(defaultCtx) {
  return {
    execute: (call, ctx) => execute(call, ctx || defaultCtx || {}),
  };
}

module.exports = {
  MARKER,
  schema,
  schemaPath: SCHEMA_PATH,
  toolsDir: TOOLS_DIR,
  tools,
  definitions: tools,
  names,
  has,
  get,
  execute,
  createExecutor,
  validateDefinition,
};
