"use strict";

/**
 * lib/connectors/mcp-tools.js - connector customer actions as MCP tools.
 * One entry per action the connector registry already allows for customers.
 * Credentials never appear here; execution goes through the connector store
 * and actions.js, so an unconnected connector fails closed at call time.
 */

const { listConnectors } = require("./registry");

// Argument shape per customer action. Types match the tool dispatcher.
const ACTION_SHAPES = Object.freeze({
  "facebook-ads": Object.freeze({
    list_campaigns: Object.freeze({ params: Object.freeze({}), required: Object.freeze([]) }),
    insights: Object.freeze({ params: Object.freeze({}), required: Object.freeze([]) }),
  }),
  messenger: Object.freeze({
    send_message: Object.freeze({
      params: Object.freeze({ to: "string", text: "string" }),
      required: Object.freeze(["to", "text"]),
    }),
  }),
  whatsapp: Object.freeze({
    send_message: Object.freeze({
      params: Object.freeze({ to: "string", text: "string", template: "string", templateLanguage: "string" }),
      required: Object.freeze(["to"]),
    }),
  }),
});

function toolName(connector, action) {
  return "connector_" + connector.replace(/-/g, "_") + "_" + action;
}

function listConnectorTools() {
  const rows = [];
  for (const def of listConnectors()) {
    const shapes = ACTION_SHAPES[def.name] || {};
    for (const action of def.customerActions) {
      const shape = shapes[action];
      if (!shape) continue;
      rows.push({
        name: toolName(def.name, action),
        connector: def.name,
        action,
        description: def.label + " " + action + " via the " + def.name + " connector",
        params: Object.assign({}, shape.params),
        required: shape.required.slice(),
      });
    }
  }
  return rows;
}

function resolveConnectorTool(name) {
  const wanted = String(name || "");
  return listConnectorTools().find((row) => row.name === wanted) || null;
}

module.exports = { toolName, listConnectorTools, resolveConnectorTool };
