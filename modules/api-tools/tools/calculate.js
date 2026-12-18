"use strict";

const { safeCalculate } = require("../safe-calculate");

// ZC_TOOL marker: the registry rejects any definition without this marker.
const TOOL = {
  marker: "ZC_TOOL",
  name: "calculate",
  description: "Evaluate an arithmetic expression.",
  inputSchema: {
    type: "object",
    properties: {
      expression: { type: "string", description: "Arithmetic expression to evaluate." },
    },
    required: ["expression"],
    additionalProperties: false,
  },
  handler: async function (args) {
    const expression = args && typeof args.expression === "string" ? args.expression : "";
    if (!expression) return { ok: false, reason: "missing-required" };
    const calc = safeCalculate(expression);
    if (!calc.ok) return { ok: false, reason: calc.reason };
    return { ok: true, result: calc.result };
  },
};

module.exports = TOOL;
