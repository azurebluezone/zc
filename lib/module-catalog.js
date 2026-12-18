"use strict";

const fs = require("node:fs");
const path = require("node:path");

const AREAS = Object.freeze([
  "modules",
  "provider",
  "normalizer",
  "transport",
  "external-tools",
  "lib",
  "agent",
]);
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".zombiecoder",
  ".zombie",
  "data",
  "logs",
  "cache",
  "dist",
  "tmp",
  ".verify",
]);
const MAX_DESCRIPTION = 180;
const MAX_HEAD_BYTES = 8192;
const MAX_MATCHES = 8;
const STOPWORDS = new Set([
  "a", "about", "all", "an", "and", "any", "are", "as", "ask", "at", "available",
  "be", "by", "can", "chat", "code", "count", "current", "do", "does", "file",
  "files", "for", "from", "has", "have", "how", "in", "into", "is", "it", "its",
  "live", "list", "many", "me", "module", "modules", "of", "on", "or", "please",
  "project", "show", "source", "system", "talk", "tell", "that", "the", "there",
  "these", "this", "those", "to", "total", "what", "which", "with", "work",
  "working", "you", "your", "zombie", "zombiecoder",
]);

function toRel(file, root) {
  return path.relative(root, file).split(path.sep).join("/");
}

function walkJs(dir, root, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walkJs(full, root, out);
    } else if (entry.isFile() && entry.name.endsWith(".js") && !/^test-/.test(entry.name)) {
      out.push(full);
    }
  }
}

function scrubText(text) {
  return String(text || "")
    .replace(/\b(api[_-]?key|token|secret|password|passwd|authorization)\b\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .replace(/\bzc_[A-Za-z0-9_-]{8,}\b/g, "zc_[redacted]")
    .replace(/\bsess_[A-Za-z0-9_-]{8,}\b/g, "sess_[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_DESCRIPTION);
}

function cleanCommentLine(line) {
  return String(line || "")
    .replace(/^\s*(?:\/\/|\/?\*+)\s?/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function usableLine(line) {
  if (!line || line.length < 6) return false;
  if (/^[-=*_#~]{3,}$/.test(line)) return false;
  if (/^@(?:param|returns?|throws?|type|typedef|examples?)\b/i.test(line)) return false;
  return true;
}

function readHead(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(MAX_HEAD_BYTES);
    const n = fs.readSync(fd, buf, 0, MAX_HEAD_BYTES, 0);
    return buf.toString("utf8", 0, n);
  } catch (_) {
    return "";
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) { /* ignore close error */ }
    }
  }
}

function describe(file) {
  const head = readHead(file).replace(/^#![^\n]*\n/, "");
  const blocks = head.match(/\/\*[\s\S]*?\*\//g) || [];
  for (const block of blocks) {
    for (const raw of block.split(/\r?\n/)) {
      const line = cleanCommentLine(raw);
      if (usableLine(line)) return scrubText(line);
    }
  }
  for (const raw of head.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed === '"use strict";' || trimmed === "'use strict';") continue;
    if (trimmed.startsWith("//")) {
      const line = cleanCommentLine(trimmed);
      if (usableLine(line)) return scrubText(line);
      continue;
    }
    break;
  }
  return "";
}

function buildCatalog(root) {
  const base = path.resolve(root || process.cwd());
  const modules = [];
  const areas = [];
  for (const area of AREAS) {
    const files = [];
    walkJs(path.join(base, area), base, files);
    files.sort();
    areas.push({ name: area, files: files.length });
    for (const file of files) {
      const rel = toRel(file, base);
      const name = path.basename(file, ".js");
      modules.push({
        name,
        area,
        path: rel,
        description: describe(file) || ("Runtime JavaScript module in " + area + "."),
      });
    }
  }
  modules.sort((a, b) => a.path.localeCompare(b.path));
  return {
    generatedAt: new Date().toISOString(),
    areas,
    totalModules: modules.length,
    modules,
  };
}

function queryTokens(question) {
  const seen = new Set();
  const out = [];
  for (const raw of String(question || "").toLowerCase().split(/[^\p{L}\p{N}_-]+/u)) {
    const token = raw.replace(/^-+|-+$/g, "");
    if (token.length < 2 || STOPWORDS.has(token) || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

function findMatches(catalog, tokens) {
  if (!tokens.length) return [];
  const scored = [];
  for (const mod of catalog.modules || []) {
    const name = String(mod.name || "").toLowerCase();
    const area = String(mod.area || "").toLowerCase();
    const rel = String(mod.path || "").toLowerCase();
    const desc = String(mod.description || "").toLowerCase();
    let score = 0;
    for (const token of tokens) {
      if (name === token) score += 6;
      else if (name.includes(token)) score += 3;
      if (area === token) score += 4;
      else if (area.includes(token)) score += 2;
      if (rel.includes(token)) score += 2;
      if (desc.includes(token)) score += 1;
    }
    if (score > 0) scored.push({ mod, score });
  }
  scored.sort((a, b) => b.score - a.score || a.mod.path.localeCompare(b.mod.path));
  return scored;
}

function answerQuestion(catalog, question) {
  const areas = Array.isArray(catalog && catalog.areas) ? catalog.areas : [];
  const areaLine = areas.map((a) => a.name + " " + a.files).join(", ");
  const head =
    "Live catalog: " + catalog.totalModules + " JavaScript source modules across " +
    areas.length + " areas (" + areaLine + ").";
  const tokens = queryTokens(question);
  const scored = findMatches(catalog, tokens);
  const matches = scored.slice(0, MAX_MATCHES).map((entry) => entry.mod);
  if (!matches.length) {
    return {
      answer:
        head + " No module metadata matched those keywords. Ask with a module name or " +
        "area such as auth, workspace, mcp-registry, provider, schema-compile, tool-loop, or sessions.",
      matches: [],
      matchCount: 0,
      totalModules: catalog.totalModules,
      areas,
    };
  }
  const detail = matches
    .map((mod) => mod.path + " (" + mod.description + ")")
    .join("; ");
  return {
    answer:
      head + " Found " + scored.length + " matching module" + (scored.length === 1 ? "" : "s") +
      "; showing " + matches.length + ": " + detail + ".",
    matches: matches.map((mod) => ({
      name: mod.name,
      area: mod.area,
      path: mod.path,
      description: mod.description,
    })),
    matchCount: scored.length,
    totalModules: catalog.totalModules,
    areas,
  };
}

module.exports = {
  AREAS,
  buildCatalog,
  answerQuestion,
};
