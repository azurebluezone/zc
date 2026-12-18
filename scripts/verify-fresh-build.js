#!/usr/bin/env node
"use strict";

/**
 * verify-fresh-build.js - one gate for the fresh-build MCP contract.
 * Modes: all | duplicates | build | count | mcp | version | external
 * Builds a throw-away dist, boots it on a free port with a fresh DATA_DIR,
 * checks the MCP handshake end to end, and reports duplicate/junk files.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const http = require("http");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const TMP_ROOT = path.join("/tmp/opencode", "zc-fresh-build-" + process.pid);
const MODES = ["all", "duplicates", "build", "count", "mcp", "version", "external"];
const EXTERNAL_SERVERS = [
  "ocr-mcp.js",
  "screen-recorder-mcp.js",
  "tts-mcp.js",
  "facebook-ads-mcp.js",
  "public-api-mcp.js",
];
const ADMIN = { email: "admin@gmail.com", password: "105585" };

let failures = 0;
function ok(message) {
  console.log("PASS " + message);
}
function bad(message) {
  failures += 1;
  console.error("FAIL " + message);
}
function expect(condition, message) {
  if (condition) ok(message);
  else bad(message);
}
function note(message) {
  console.log("     " + message);
}

function mkdir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function rmrf(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (_) {
    /* best effort */
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function request({ port, method = "GET", path: route = "/", headers = {}, body = "" }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, method, path: route, headers, timeout: 20000 },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
      },
    );
    req.on("timeout", () => req.destroy(new Error("request timeout")));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function jsonBody(value) {
  return JSON.stringify(value);
}

// ─── filesystem audit ──────────────────────────────────────────────────────
function walk(dir, skip, found) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(ROOT, full).split(path.sep).join("/");
    if (entry.isDirectory()) {
      if (skip.some((part) => rel === part || rel.startsWith(part + "/"))) continue;
      walk(full, skip, found);
    } else if (entry.isFile()) {
      found.push(rel);
    }
  }
}

function sourceFiles() {
  const files = [];
  walk(ROOT, ["node_modules", ".git", "dist", ".zombiecoder"], files);
  return files;
}

function modeDuplicates() {
  const files = sourceFiles();
  const byHash = new Map();
  for (const rel of files) {
    if (/^\.tmp-/.test(rel)) continue;
    const hash = crypto.createHash("sha256").update(fs.readFileSync(path.join(ROOT, rel))).digest("hex");
    if (!byHash.has(hash)) byHash.set(hash, []);
    byHash.get(hash).push(rel);
  }
  const groups = [...byHash.values()].filter((group) => group.length > 1);
  for (const group of groups) note("identical: " + group.join(" == "));
  expect(groups.length === 0, "no byte-identical source files");

  const testNames = new Map();
  for (const rel of files) {
    const base = path.basename(rel);
    if (!/^test-.*\.js$/.test(base)) continue;
    if (!testNames.has(base)) testNames.set(base, []);
    testNames.get(base).push(rel);
  }
  const duplicatedTests = [...testNames.entries()].filter(([, list]) => list.length > 1);
  for (const [base, list] of duplicatedTests) note("duplicate test basename: " + base + " -> " + list.join(", "));
  expect(duplicatedTests.length === 0, "no duplicated test file basenames");

  const junk = files.filter((rel) =>
    /(^|\/)(\.tmp-|.*\.(bak|orig|old|rej|swp|py)$|New Folder|Copy of )/.test(rel) || /~$/.test(rel),
  );
  for (const rel of junk) note("junk: " + rel);
  expect(junk.length === 0, "no temp, backup, python or copy files");
  expect(!fs.existsSync(path.join(ROOT, "tools")), "tools/ directory is gone");
  expect(files.length > 100, "source tree still holds the real project files (" + files.length + ")");

  if (failures) return false;
  console.log("ZC_NO_DUPLICATES_OK");
  return true;
}

// ─── fresh build ───────────────────────────────────────────────────────────
function buildFresh(outDir) {
  rmrf(outDir);
  const res = spawnSync(process.execPath, [path.join(ROOT, "scripts", "build.js")], {
    cwd: ROOT,
    env: { ...process.env, BUILD_OUT: outDir },
    encoding: "utf8",
    timeout: 240000,
  });
  const output = (res.stdout || "") + (res.stderr || "");
  const built = res.status === 0 && /BUILD_OK dist=/.test(output);
  expect(built, "fresh build from source (exit " + res.status + ")");
  if (!built) note(output.trim().split("\n").slice(-6).join(" | "));
  expect(fs.existsSync(path.join(outDir, "api.js")), "built dist has api.js");
  expect(fs.existsSync(path.join(outDir, "modules", "api-tools", "registry.js")), "built dist carries the api-tools registry");
  return built;
}

function startGateway(distDir, dataDir, port) {
  mkdir(dataDir);
  const child = spawn(process.execPath, [path.join(distDir, "api.js")], {
    cwd: distDir,
    env: {
      ...process.env,
      PORT: String(port),
      BIND_HOST: "127.0.0.1",
      DATA_DIR: dataDir,
      APP_ROOT: distDir,
      ADMIN_EMAIL: ADMIN.email,
      ADMIN_PASSWORD: ADMIN.password,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (chunk) => (log += chunk));
  child.stderr.on("data", (chunk) => (log += chunk));
  return { child, log: () => log };
}

async function waitHealth(port, gateway) {
  for (let i = 0; i < 120; i += 1) {
    if (gateway.child.exitCode !== null) return null;
    try {
      const res = await request({ port, path: "/health" });
      if (res.status === 200) return JSON.parse(res.body);
    } catch (_) {
      /* booting */
    }
    await sleep(200);
  }
  return null;
}

async function login(port) {
  const res = await request({
    port,
    method: "POST",
    path: "/api/auth/login",
    headers: { "content-type": "application/json" },
    body: jsonBody(ADMIN),
  });
  if (res.status !== 200) return null;
  try {
    return JSON.parse(res.body).token || null;
  } catch (_) {
    return null;
  }
}

async function withGateway(fn) {
  mkdir(TMP_ROOT);
  const dist = path.join(TMP_ROOT, "dist");
  const dataDir = path.join(TMP_ROOT, "data");
  rmrf(dataDir);
  if (!buildFresh(dist)) return false;
  const port = await freePort();
  const gateway = startGateway(dist, dataDir, port);
  let result = false;
  try {
    const health = await waitHealth(port, gateway);
    if (!health) {
      bad("gateway did not answer /health");
      note(gateway.log().trim().split("\n").slice(-4).join(" | "));
      return false;
    }
    const token = await login(port);
    if (!token) {
      bad("admin login failed");
      return false;
    }
    result = await fn({ port, token, health, dist, dataDir });
  } finally {
    try {
      gateway.child.kill("SIGTERM");
    } catch (_) {
      /* already gone */
    }
    await sleep(300);
    if (gateway.child.exitCode === null) {
      try {
        gateway.child.kill("SIGKILL");
      } catch (_) {
        /* already gone */
      }
    }
  }
  return result;
}

// ─── MCP client ────────────────────────────────────────────────────────────
async function mcpCall(port, token, sessionId, payload) {
  const headers = {
    authorization: "Bearer " + token,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const res = await request({ port, method: "POST", path: "/mcp", headers, body: jsonBody(payload) });
  let json = null;
  try {
    json = JSON.parse(res.body);
  } catch (_) {
    json = null;
  }
  return { status: res.status, session: res.headers["mcp-session-id"] || sessionId, json };
}

async function initialize(port, token, version) {
  return mcpCall(port, token, null, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: version, capabilities: {}, clientInfo: { name: "zc-verify", version: "1.0.0" } },
  });
}

async function listTools(port, token, sessionId) {
  return mcpCall(port, token, sessionId, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
}

async function callTool(port, token, sessionId, name, args) {
  return mcpCall(port, token, sessionId, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name, arguments: args || {} },
  });
}

function toolText(reply) {
  const content = reply && reply.json && reply.json.result && reply.json.result.content;
  return Array.isArray(content) && content[0] ? String(content[0].text || "") : "";
}

// ─── modes ─────────────────────────────────────────────────────────────────
async function modeBuild() {
  const passed = await withGateway(async ({ health }) => {
    expect(health.ok === true, "/health returns ok");
    expect(health.version === PKG.version, "/health version is " + PKG.version + " (got " + health.version + ")");
    ok("fresh dist booted on a throw-away port with a fresh DATA_DIR");
    return true;
  });
  if (!passed) return false;
  console.log("ZC_FRESH_BUILD_OK");
  return true;
}

async function modeCount() {
  const registry = require(path.join(ROOT, "modules", "api-tools", "registry"));
  const registryNames = registry.definitions.map((tool) => tool.name);
  const external = await countExternalTools();
  const passed = await withGateway(async ({ port, token }) => {
    const init = await initialize(port, token, "2025-11-25");
    const list = await listTools(port, token, init.session);
    const tools = (list.json && list.json.result && list.json.result.tools) || [];
    expect(tools.length === 1, "MCP exposes exactly one entry (got " + tools.length + ")");
    const schema = tools[0] && tools[0].inputSchema;
    const enumList = (schema && schema.properties && schema.properties.tool && schema.properties.tool.enum) || [];
    const executable = enumList.length;
    const total = new Set([...registryNames, ...enumList]).size + external.total;
    note("TOOL_COUNT registry=" + registryNames.length + " [" + registryNames.join(",") + "]");
    note("TOOL_COUNT mcp_entry=" + tools.length + " executable_in_schema=" + executable + " [" + enumList.join(",") + "]");
    note("TOOL_COUNT external_servers=" + external.servers.length + " external_tools=" + external.total);
    for (const row of external.servers) note("TOOL_COUNT   " + row.script + "=" + row.tools);
    note("TOOL_COUNT unique_executable=" + total);
    expect(registryNames.length >= 2, "api-tools registry holds the ZC_TOOL modules");
    expect(enumList.includes("calculate") && enumList.includes("get_time"), "MCP schema lists calculate and get_time");
    expect(external.total > 60, "external stdio servers advertise their tools");
    return external.total > 60;
  });
  if (!passed) return false;
  console.log("ZC_TOOL_COUNT_OK");
  return true;
}

async function modeMcp() {
  const passed = await withGateway(async ({ port, token }) => {
    const init = await initialize(port, token, "2025-11-25");
    expect(init.status === 200 && init.json && init.json.result, "initialize over POST /mcp");
    const session = init.session;
    const list = await listTools(port, token, session);
    const tools = (list.json && list.json.result && list.json.result.tools) || [];
    expect(tools.length === 1, "tools/list returns one dispatch_tool");
    const schema = tools[0].inputSchema;
    const enumList = schema.properties.tool.enum || [];
    expect(enumList.length >= 2, "dispatch schema exposes every tool in tool.enum");
    const branch = (schema.allOf || []).find(
      (row) => row.if && row.if.properties && row.if.properties.tool && row.if.properties.tool.const === "calculate",
    );
    expect(
      !!(branch && branch.then && branch.then.properties && branch.then.properties.args &&
        (branch.then.properties.args.required || []).includes("expression")),
      "calculate.expression is conditionally required in allOf",
    );

    const good = await callTool(port, token, session, "dispatch_tool", {
      tool: "calculate",
      args: { expression: "6*7" },
    });
    expect(toolText(good).includes("42"), "valid call calculate(6*7) returns 42 (got " + JSON.stringify(toolText(good)) + ")");

    const missing = await callTool(port, token, session, "dispatch_tool", { tool: "calculate", args: {} });
    expect(
      !!(missing.json && missing.json.result && missing.json.result.isError) && /missing-required/.test(toolText(missing)),
      "missing required expression is rejected (got " + JSON.stringify(toolText(missing)) + ")",
    );

    const unknown = await callTool(port, token, session, "dispatch_tool", { tool: "nope", args: {} });
    expect(
      !!(unknown.json && unknown.json.result && unknown.json.result.isError) && /unknown-tool/.test(toolText(unknown)),
      "unknown tool name is rejected (got " + JSON.stringify(toolText(unknown)) + ")",
    );
    return true;
  });
  if (!passed) return false;
  console.log("ZC_MCP_SCHEMA_ARGS_OK");
  return true;
}

async function modeVersion() {
  const { negotiateProtocolVersion } = require(path.join(ROOT, "modules", "mcp-protocol"));
  const cases = [
    ["2025-11-25", "2025-11-25", true],
    ["2025-06-18", "2025-06-18", true],
    ["2024-11-05", "2024-11-05", true],
    ["2026-07-28", "2025-11-25", true],
    ["2020-01-01", "2025-11-25", false],
  ];
  for (const [requested, version, supported] of cases) {
    const got = negotiateProtocolVersion(requested);
    expect(
      got.version === version && got.supported === supported,
      "negotiate " + requested + " -> " + version + " supported=" + supported,
    );
  }
  const passed = await withGateway(async ({ port, token }) => {
    for (const version of ["2025-11-25", "2025-06-18", "2024-11-05"]) {
      const reply = await initialize(port, token, version);
      const got = reply.json && reply.json.result && reply.json.result.protocolVersion;
      expect(got === version, "live initialize " + version + " echoes " + version + " (got " + got + ")");
    }
    const forward = await initialize(port, token, "2026-07-28");
    const gotForward = forward.json && forward.json.result && forward.json.result.protocolVersion;
    expect(gotForward === "2025-11-25", "live initialize 2026-07-28 answers 2025-11-25 (got " + gotForward + ")");
    const old = await initialize(port, token, "2020-01-01");
    const oldError = old.json && old.json.error && old.json.error.code;
    expect(oldError === -32602, "live initialize 2020-01-01 is rejected (-32602, got " + oldError + ")");
    return true;
  });
  if (!passed) return false;
  console.log("ZC_MCP_VERSION_OK");
  return true;
}

function stdioClient(script, env) {
  const child = spawn(process.execPath, [path.join(ROOT, "external-mcp", script)], {
    cwd: ROOT,
    env: { ...process.env, MCP_TRANSPORT: "stdio", ...(env || {}) },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  let stderr = "";
  let nextId = 0;
  const pending = new Map();
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) {
        let message = null;
        try {
          message = JSON.parse(line);
        } catch (_) {
          message = null;
        }
        if (message && message.id && pending.has(message.id)) {
          const resolve = pending.get(message.id);
          pending.delete(message.id);
          resolve(message);
        }
      }
      index = buffer.indexOf("\n");
    }
  });
  child.stderr.on("data", (chunk) => (stderr += chunk));
  function call(method, params) {
    const id = (nextId += 1);
    return new Promise((resolve) => {
      pending.set(id, resolve);
      child.stdin.write(jsonBody({ jsonrpc: "2.0", id, method, params }) + "\n");
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          resolve(null);
        }
      }, 12000);
    });
  }
  function stop() {
    try {
      child.kill("SIGTERM");
    } catch (_) {
      /* already gone */
    }
  }
  return { call, stop, stderr: () => stderr };
}

async function countExternalTools() {
  const rows = [];
  let total = 0;
  for (const script of EXTERNAL_SERVERS) {
    const client = stdioClient(script);
    try {
      await client.call("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "zc-verify", version: "1.0.0" },
      });
      const list = await client.call("tools/list", {});
      const tools = list && list.result && Array.isArray(list.result.tools) ? list.result.tools.length : 0;
      rows.push({ script, tools });
      total += tools;
    } finally {
      client.stop();
    }
  }
  return { servers: rows, total };
}

async function modeExternal() {
  for (const script of EXTERNAL_SERVERS) {
    const client = stdioClient(script);
    try {
      const init = await client.call("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "zc-verify", version: "1.0.0" },
      });
      const version = init && init.result && init.result.protocolVersion;
      expect(version === "2025-11-25", script + " stdio initialize 2025-11-25 (got " + version + ")");
      const old = await client.call("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "zc-verify", version: "1.0.0" },
      });
      const oldVersion = old && old.result && old.result.protocolVersion;
      expect(oldVersion === "2025-06-18", script + " accepts 2025-06-18 (got " + oldVersion + ")");
      const forward = await client.call("initialize", {
        protocolVersion: "2026-07-28",
        capabilities: {},
        clientInfo: { name: "zc-verify", version: "1.0.0" },
      });
      const forwardVersion = forward && forward.result && forward.result.protocolVersion;
      expect(forwardVersion === "2025-11-25", script + " answers a newer date with 2025-11-25 (got " + forwardVersion + ")");
      const list = await client.call("tools/list", {});
      const tools = list && list.result && Array.isArray(list.result.tools) ? list.result.tools.length : 0;
      expect(tools > 0, script + " advertises tools over stdio (" + tools + ")");
    } finally {
      client.stop();
    }
  }

  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, "external-mcp", "tts-mcp.js")], {
    cwd: ROOT,
    env: { ...process.env, TTS_MCP_PORT: String(port), MCP_TRANSPORT: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (chunk) => (log += chunk));
  child.stderr.on("data", (chunk) => (log += chunk));
  try {
    let ready = false;
    for (let i = 0; i < 50; i += 1) {
      try {
        const res = await request({
          port,
          method: "POST",
          path: "/mcp",
          headers: { "content-type": "application/json" },
          body: jsonBody({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }),
        });
        const json = JSON.parse(res.body);
        ready = json && json.result && json.result.protocolVersion === "2025-11-25";
        break;
      } catch (_) {
        await sleep(200);
      }
    }
    expect(ready, "HTTP mode still serves initialize on a free port");
    if (!ready) note(log.trim().split("\n").slice(-3).join(" | "));
  } finally {
    try {
      child.kill("SIGTERM");
    } catch (_) {
      /* already gone */
    }
  }
  if (failures) return false;
  console.log("ZC_EXTERNAL_MCP_OK");
  return true;
}

async function main() {
  const mode = process.argv[2] || "all";
  if (!MODES.includes(mode)) {
    console.error("unknown mode: " + mode + " (use " + MODES.join(" | ") + ")");
    process.exit(2);
  }
  mkdir(TMP_ROOT);
  const runners = {
    duplicates: modeDuplicates,
    build: modeBuild,
    count: modeCount,
    mcp: modeMcp,
    version: modeVersion,
    external: modeExternal,
  };
  const order = mode === "all" ? ["duplicates", "build", "count", "mcp", "version", "external"] : [mode];
  try {
    for (const name of order) {
      const result = await runners[name]();
      if (!result) {
        console.error("MODE_FAILED " + name);
        process.exitCode = 1;
        return;
      }
    }
  } finally {
    rmrf(TMP_ROOT);
  }
  if (mode === "all") console.log("ZC_FRESH_BUILD_MCP_OK");
  process.exitCode = failures ? 1 : 0;
}

main().catch((error) => {
  console.error("FAIL " + (error && error.stack ? error.stack : error));
  process.exitCode = 1;
});
