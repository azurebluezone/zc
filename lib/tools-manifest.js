/**
 * tools-manifest.js — manifest derived from the live tool registry.
 *
 * Every number here comes from the tools the process exposes and from
 * each tool's JSON Schema (inputSchema). Nothing is hardcoded and no
 * external document is consulted.
 *
 * Classification:
 *   core      tool name has no "<server>__" prefix (built into the app)
 *   shipped   MCP server prefix listed in SHIPPED_EXTERNAL_MCP
 *   pluggable any other "<server>__<tool>" entry or unknown server
 */
"use strict";

/** External MCP servers that ship with the project. */
const SHIPPED_EXTERNAL_MCP = ["ocr", "screen-recorder", "tts"];

/** Operator-added MCP servers; availability varies per install. */
const PLUGGABLE_MCP_PREFIXES = ["public-api", "combined", "facebook-ads", "zombie-mini", "skill"];

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Validate one tool's inputSchema. Returns error strings, empty = valid. */
function validateInputSchema(schema) {
  if (!isPlainObject(schema)) return ["inputSchema must be an object"];
  const errors = [];
  if (schema.type !== "object") errors.push("inputSchema.type must be object");
  if (!isPlainObject(schema.properties)) errors.push("inputSchema.properties must be an object");
  if (schema.required !== undefined && !Array.isArray(schema.required)) {
    errors.push("inputSchema.required must be an array");
  }
  return errors;
}

function normalize(item) {
  if (typeof item === "string") return { name: item, inputSchema: null };
  if (!isPlainObject(item)) return { name: null, inputSchema: null };
  const name = typeof item.fullName === "string" && item.fullName ? item.fullName : item.name;
  return { name: typeof name === "string" ? name : null, inputSchema: item.inputSchema || null };
}

/** Split tool names into core / shipped / pluggable buckets. */
function classify(toolNames) {
  const core = [];
  const shipped = [];
  const pluggable = [];
  for (const name of toolNames || []) {
    if (!name.includes("__")) {
      core.push(name);
      continue;
    }
    const server = name.split("__")[0];
    if (SHIPPED_EXTERNAL_MCP.includes(server)) shipped.push(name);
    else pluggable.push(name);
  }
  return { core, shipped, pluggable };
}

/**
 * @param {Array<string|{name?:string, fullName?:string, inputSchema?:object}>} tools
 * @returns manifest computed from the provided tools and their schemas
 */
function manifest(tools) {
  const list = (tools || []).map(normalize).filter((tool) => tool.name);
  const names = list.map((tool) => tool.name);
  const { core, shipped, pluggable } = classify(names);
  const invalid = [];
  for (const tool of list) {
    const errors = validateInputSchema(tool.inputSchema);
    if (errors.length) invalid.push({ tool: tool.name, errors });
  }
  return {
    source: "schema",
    total_exposed: list.length,
    schema_valid: list.length - invalid.length,
    schema_invalid: invalid,
    core: { count: core.length, tools: core },
    shipped_external: { count: shipped.length, tools: shipped },
    pluggable: { count: pluggable.length, tools: pluggable },
  };
}

module.exports = {
  SHIPPED_EXTERNAL_MCP,
  PLUGGABLE_MCP_PREFIXES,
  validateInputSchema,
  classify,
  manifest,
};
