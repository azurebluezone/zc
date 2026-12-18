"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { workingRoot, resolveInside } = require("../path-guard");

const TOOL = {
  marker: "ZC_TOOL",
  name: "write",
  description: "Write a UTF-8 file inside the session working directory.",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path, relative to the working directory." },
      content: { type: "string", description: "File content." },
    },
    required: ["path", "content"],
    additionalProperties: false,
  },
  handler: async function (args, ctx) {
    if (!ctx || ctx.privilegedAllowed !== true) {
      return { ok: false, reason: "privileged-required" };
    }
    const root = workingRoot(ctx);
    const target = resolveInside(root, args && args.path);
    if (!target) return { ok: false, reason: "path-outside-working-dir" };
    const content = typeof args.content === "string" ? args.content : "";
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, "utf8");
      return { ok: true, result: { path: target, bytes: Buffer.byteLength(content, "utf8") } };
    } catch (error) {
      return { ok: false, reason: "write-failed", error: String(error && error.message ? error.message : error) };
    }
  },
};

module.exports = TOOL;
