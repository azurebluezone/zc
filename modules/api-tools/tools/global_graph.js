"use strict";

const path = require("node:path");
const { workingRoot, resolveInside } = require("../path-guard");
const { buildGraph } = require("../graph-builder");

const TOOL = {
  marker: "ZC_TOOL",
  name: "global_graph",
  description: "Build the whole-project dependency summary grouped by top-level directory.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Project root, relative to the working directory." },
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
      const byDirectory = {};
      for (const node of graph.nodes) {
        const top = node.includes("/") ? node.slice(0, node.indexOf("/")) : ".";
        if (!byDirectory[top]) byDirectory[top] = { files: 0, edges: 0 };
        byDirectory[top].files += 1;
      }
      for (const edge of graph.edges) {
        const top = edge.from.includes("/") ? edge.from.slice(0, edge.from.indexOf("/")) : ".";
        if (byDirectory[top]) byDirectory[top].edges += 1;
      }
      return {
        ok: true,
        result: {
          root: path.basename(graph.root),
          files: graph.nodes.length,
          edges: graph.edges.length,
          missing: graph.missing.length,
          byDirectory,
        },
      };
    } catch (error) {
      return { ok: false, reason: "graph-failed", error: String(error && error.message ? error.message : error) };
    }
  },
};

module.exports = TOOL;
