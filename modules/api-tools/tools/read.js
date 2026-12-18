"use strict";

const fs = require("node:fs");
const { workingRoot, resolveInside } = require("../path-guard");

const MAX_BYTES = 1024 * 1024;

const TOOL = {
  marker: "ZC_TOOL",
  name: "read",
  description: "Read a UTF-8 file inside the session working directory.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path, relative to the working directory." },
      max_bytes: { type: "number", description: "Optional read cap, default 1048576." },
    },
    required: ["path"],
    additionalProperties: false,
  },
  handler: async function (args, ctx) {
    const root = workingRoot(ctx);
    const target = resolveInside(root, args && args.path);
    if (!target) return { ok: false, reason: "path-outside-working-dir" };
    let stat;
    try {
      stat = fs.statSync(target);
    } catch (_) {
      return { ok: false, reason: "not-found" };
    }
    if (!stat.isFile()) return { ok: false, reason: "not-a-file" };
    const cap = Number.isFinite(args && args.max_bytes) && args.max_bytes > 0
      ? Math.min(Math.floor(args.max_bytes), MAX_BYTES)
      : MAX_BYTES;
    try {
      const content = fs.readFileSync(target, "utf8").slice(0, cap);
      return { ok: true, result: { path: target, bytes: stat.size, content } };
    } catch (error) {
      return { ok: false, reason: "read-failed", error: String(error && error.message ? error.message : error) };
    }
  },
};

module.exports = TOOL;
