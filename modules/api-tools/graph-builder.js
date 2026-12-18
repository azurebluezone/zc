"use strict";

const fs = require("node:fs");
const path = require("node:path");

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".zombiecoder",
  "data",
  "logs",
  "cache",
  "dist",
  "tmp",
  ".verify",
]);

const REQUIRE_RE = /require\(\s*["'](\.[^"']+)["']\s*\)/g;
const MAX_FILES = 5000;

function resolveLocal(fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec);
  for (const candidate of [base, base + ".js", base + ".json", path.join(base, "index.js")]) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch (_) {
      // not this candidate
    }
  }
  return null;
}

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
    } else if (ent.isFile() && ent.name.endsWith(".js")) {
      out.push(full);
    }
  }
}

/**
 * Build a module dependency graph under `root`.
 * Returns { root, nodes, edges, missing }.
 */
function buildGraph(root) {
  const files = [];
  walk(root, files);
  const all = new Set(files);
  const nodes = [];
  const edges = [];
  const missing = [];
  for (const file of files) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    nodes.push(rel);
    let src;
    try {
      src = fs.readFileSync(file, "utf8");
    } catch (_) {
      continue;
    }
    let m;
    REQUIRE_RE.lastIndex = 0;
    while ((m = REQUIRE_RE.exec(src))) {
      const target = resolveLocal(file, m[1]);
      if (!target || !all.has(target)) {
        missing.push({ from: rel, require: m[1] });
      } else {
        edges.push({ from: rel, to: path.relative(root, target).split(path.sep).join("/") });
      }
    }
  }
  return { root, nodes, edges, missing, fileCount: files.length };
}

module.exports = { buildGraph, SKIP_DIRS };
