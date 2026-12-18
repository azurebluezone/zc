"use strict";

const { workingRoot, resolveInside } = require("../path-guard");
const { buildGraph } = require("../graph-builder");

const TOOL = {
  marker: "ZC_TOOL",
  name: "graph",
  description: "Build the local module dependency graph of a directory.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Directory, relative to the working directory." },
    },
    required: [],
    additionalProperties: false,
  },
  handler: async function (args, ctx) {
    const root = workingRoot(ctx);
    const target = resolveInside(root, (args && args.path) || ".");
    if (!target) return { ok: false, reason: "path-outside-working-dir" };
    try {
      const graph = buildGraph(target);
      return { ok: true, result: graph };
    } catch (error) {
      return { ok: false, reason: "graph-failed", error: String(error && error.message ? error.message : error) };
    }
  },
};

module.exports = TOOL;
