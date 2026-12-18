"use strict";

// Path containment for the internal tools. A tool may only touch a path
// inside the session working directory. No working directory means no
// access: the caller must bind one.
const path = require("node:path");

function workingRoot(ctx) {
  const raw = ctx && typeof ctx.workingDir === "string" ? ctx.workingDir.trim() : "";
  return raw ? path.resolve(raw) : "";
}

function resolveInside(root, candidate) {
  if (!root) return null;
  const base = path.resolve(root);
  const target = path.resolve(base, String(candidate || "."));
  if (target !== base && !target.startsWith(base + path.sep)) return null;
  return target;
}

module.exports = { workingRoot, resolveInside };
