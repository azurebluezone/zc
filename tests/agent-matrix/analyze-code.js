"use strict";
/**
 * Code-level feature analysis: counts are measured from the source tree,
 * never written from memory. Nothing here calls a model or touches a secret.
 *   node tests/agent-matrix/analyze-code.js [--out tests/agent-matrix/code-analysis.json]
 */
const fs = require("node:fs");
const path = require("node:path");
const { loadAgentFiles } = require("../../agent/index.js");

const APP = path.join(__dirname, "..", "..");
const OUT = process.argv.includes("--out")
  ? process.argv[process.argv.indexOf("--out") + 1]
  : path.join(__dirname, "code-analysis.json");

function read(rel) {
  try { return fs.readFileSync(path.join(APP, rel), "utf8"); } catch (_) { return ""; }
}

// Collect the literal route paths api.js dispatches on. The thin entry keys
// off `url.pathname === "..."` and regexes; both forms are counted so the
// number is a measured floor, not a guess.
function measureRoutes() {
  const src = read("api.js");
  const exact = new Set();
  const re = /url\.pathname === "([^"]+)"/g;
  let m;
  while ((m = re.exec(src))) exact.add(m[1]);
  const startsWith = new Set();
  const re2 = /url\.pathname\.startsWith\("([^"]+)"\)/g;
  while ((m = re2.exec(src))) startsWith.add(m[1]);
  const patterns = [];
  const re3 = /url\.pathname,?\s*(\/\^[^/]+\/[a-z]*)/g;
  while ((m = re3.exec(src))) patterns.push(m[1]);
  return {
    exact: [...exact].sort(),
    prefixes: [...startsWith].sort(),
    patterns: [...new Set(patterns)].sort(),
    measuredCount: exact.size + startsWith.size + new Set(patterns).size,
    adminRoutesRegisteredInModule: (read("lib/admin-routes.js").match(/isRoutingRoute|method === "(GET|POST|DELETE|PUT)"/g) || []).length,
  };
}

function measureTools() {
  const loop = read("modules/tool-loop/tool-loop.js");
  const builtin = [...loop.matchAll(/\{\s*name:\s*"([a-z_]+)",\s*description:/g)].map((x) => x[1]);
  let external = 0;
  try {
    const mcp = require("../../external-mcp/external-mcp.js");
    if (typeof mcp.getAllTools === "function") external = mcp.getAllTools().length;
  } catch (_) { /* measured 0 when the manager cannot load standalone */ }
  return { builtinTools: builtin, builtinCount: builtin.length, extraMcpTool: "get_working_dir", externalMcpToolsLoaded: external };
}

function measureProviders() {
  const dir = path.join(APP, "provider");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".js") && !["index.js", "transport.js", "validator.js", "capabilities.js", "tools.js", "defaults.js"].includes(f));
  return files.map((f) => {
    const src = read(path.join("provider", f));
    return {
      file: "provider/" + f,
      hasChat: /function chat\s*\(|chat\s*:\s*async|async function chat/.test(src),
      hasStream: /chatStream/.test(src),
      lines: src.split("\n").length,
    };
  });
}

function measureModules() {
  const dir = path.join(APP, "modules");
  const out = [];
  const walk = (d, prefix) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full, prefix + e.name + "/");
      else if (e.name.endsWith(".js") && !e.name.startsWith("test-") && !e.name.includes(".test.")) {
        out.push({ module: prefix + e.name, lines: fs.readFileSync(full, "utf8").split("\n").length });
      }
    }
  };
  walk(dir, "");
  return out.sort((a, b) => b.lines - a.lines);
}

function measureMcpContract() {
  const src = read("modules/mcp-protocol.js");
  const versions = /SUPPORTED_PROTOCOL_VERSIONS\s*=\s*\[([^\]]+)\]/.exec(src);
  return {
    file: "modules/mcp-protocol.js",
    supportedVersions: versions ? versions[1].split(",").map((s) => s.trim().replace(/"/g, "")) : [],
    currentVersion: (/PROTOCOL_VERSION\s*=\s*"([^"]+)"/.exec(src) || [])[1] || null,
    headers: [...src.matchAll(/const HEADER_\w+\s*=\s*"([^"]+)"/g)].map((m) => m[1]),
  };
}

function measurePersonas() {
  const dir = path.join(APP, "lib", "foundation", "personas");
  return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => {
    const p = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    return { id: p.id, domain: p.domain, role: p.role, priority: p.priority, triggers: (p.triggers || []).length, forbidden: (p.forbidden || []).length, tools: (p.tools || []).length, provider: p.provider ?? null };
  });
}

const report = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  agents: loadAgentFiles().map((a) => ({ id: a.id, role: a.role, priority: a.priority, tags: a.tags, personaChars: a.persona.length, modelSet: !!a.model })),
  personas: measurePersonas(),
  routes: measureRoutes(),
  tools: measureTools(),
  providers: measureProviders(),
  mcp: measureMcpContract(),
  modules: measureModules(),
  entryLines: { "api.js": read("api.js").split("\n").length, "start.js": read("start.js").split("\n").length },
  testFiles: fs.readdirSync(path.join(APP, "tests")).filter((f) => f.endsWith(".js")).length,
};
fs.writeFileSync(OUT, JSON.stringify(report, null, 1));
console.log(JSON.stringify({ wrote: OUT, routes: report.routes.measuredCount, agents: report.agents.length, providers: report.providers.length, modules: report.modules.length }));
