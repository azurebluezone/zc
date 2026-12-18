"use strict";

// ZC_TOOL marker: the registry rejects any definition without this marker.
const TOOL = {
  marker: "ZC_TOOL",
  name: "get_time",
  description: "Current time (ISO).",
  inputSchema: {
    type: "object",
    properties: {},
    required: [],
    additionalProperties: false,
  },
  handler: async function () {
    return { ok: true, result: new Date().toISOString() };
  },
};

module.exports = TOOL;
