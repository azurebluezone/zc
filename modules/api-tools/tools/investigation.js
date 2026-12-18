"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { workingRoot, resolveInside } = require("../path-guard");
const { SKIP_DIRS } = require("../graph-builder");

const MAX_FILES = 5000;
const MAX_HITS = 100;
const MAX_FILE_BYTES = 512 * 1024;
const TEXT_EXT = /\.(js|json|sql|md|txt|yml|yaml|sh|html|css)$/i;

function walk(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return;
  }
  for (const ent of entries) {
    if (out.length >= MAX_FILES) return;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (!SKIP_DIRS.has(ent.name)) walk(full, out);
    } else if (ent.isFile() && TEXT_EXT.test(ent.name)) {
      out.push(full);
    }
  }
}

const TOOL = {
  marker: "ZC_TOOL",
  name: "investigation",
  description: "Search text across files inside the working directory and report file:line hits.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "Literal text to find (case-insensitive)." },
      path: { type: "string", description: "Directory, relative to the working directory." },
      max_results: { type: "number", description: "Maximum hits, default 100." },
    },
    required: ["query"],
    additionalProperties: false,
  },
  handler: async function (args, ctx) {
    const root = workingRoot(ctx);
    const target = resolveInside(root, (args && args.path) || ".");
    if (!target) return { ok: false, reason: "path-outside-working-dir" };
    const query = typeof args.query === "string" ? args.query : "";
    if (!query) return { ok: false, reason: "missing-query" };
    const needle = query.toLowerCase();
    const cap = Number.isFinite(args.max_results) && args.max_results > 0
      ? Math.min(Math.floor(args.max_results), MAX_HITS)
      : MAX_HITS;
    const files = [];
    let stat;
    try {
      stat = fs.statSync(target);
    } catch (_) {
      return { ok: false, reason: "path-not-found" };
    }
    if (stat.isDirectory()) walk(target, files);
    else files.push(target);
    const hits = [];
    let scanned = 0;
    for (const file of files) {
      if (hits.length >= cap) break;
      let content;
      try {
        const size = fs.statSync(file).size;
        if (size > MAX_FILE_BYTES) continue;
        content = fs.readFileSync(file, "utf8");
      } catch (_) {
        continue;
      }
      scanned += 1;
      const lines = content.split("\n");
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].toLowerCase().includes(needle)) {
          hits.push({
            file: path.relative(root, file).split(path.sep).join("/"),
            line: i + 1,
            text: lines[i].trim().slice(0, 200),
          });
          if (hits.length >= cap) break;
        }
      }
    }
    return { ok: true, result: { query, scanned, hits } };
  },
};

module.exports = TOOL;
