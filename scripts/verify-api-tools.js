#!/usr/bin/env node
"use strict";

// Release check for the API tool registry. Modes:
//   python   no .py file and no python invocation anywhere in the source
//   tests    tools/ is gone and its test scripts live under tests/
//   registry every individual tool carries ZC_TOOL and matches schema.json
//   live     a throw-away gateway serves the registry over MCP tools/list
//            and tools/call (dispatch_tool and the direct name)
//   clean    no legacy junk, no Bengali or emoji in code comments
//   (none)   runs every mode and prints ZC_API_TOOLS_OK last
//
// The live mode boots its own api.js on a free port with a throw-away
// APP_ROOT/DATA_DIR, so it never depends on the running gateway.
const assert = require("node:assert");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const MODE = process.argv[2] || "all";
const MODES = ["all", "python", "tests", "registry", "live", "clean"];
if (!MODES.includes(MODE)) {
  console.error("usage: node scripts/verify-api-tools.js [" + MODES.slice(1).join("|") + "]");
  process.exit(2);
}

const SKIP_DIRS = new Set(["node_modules", ".git", ".zombiecoder", ".verify", "dist", "logs", "data", "cache", "locks"]);
const BENGALI = new RegExp("[\\u0980-\\u09FF]", "u");
const EMOJI = new RegExp("[\\u{1F000}-\\u{1FAFF}\\u{2600}-\\u{27BF}\\u{FE0F}]", "u");
const PYTHON_INVOCATION = /\bpython3\b|\bpython\b\s+-[cm]\b|spawn(?:Sync)?\(\s*["']python["']/;

function walk(dir, files) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), files);
    } else if (entry.isFile()) {
      files.push(path.join(dir, entry.name));
    }
  }
  return files;
}

function sourceFiles() {
  return walk(ROOT, []).filter((file) => /\.(js|sh)$/.test(file) && !file.startsWith(path.join(ROOT, "public")));
}

// Comment text of one line. Strings are ignored so a Bengali message is not
// mistaken for a Bengali comment. Block comments persist across lines.
function commentText(line, state, hashComments) {
  let out = "";
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    const next = line[i + 1];
    if (state.block) {
      if (ch === "*" && next === "/") {
        state.block = false;
        i += 1;
      } else {
        out += ch;
      }
      continue;
    }
    if (state.quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === state.quote) state.quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      state.quote = ch;
      continue;
    }
    if (hashComments && ch === "#") return out + line.slice(i + 1);
    if (ch === "/" && next === "/") return out + line.slice(i + 2);
    if (ch === "/" && next === "*") {
      state.block = true;
      i += 1;
      continue;
    }
    out += ch;
  }
  if (state.quote === '"' || state.quote === "'") state.quote = null;
  return out;
}

function checkPython() {
  const files = walk(ROOT, []);
  const pyFiles = files.filter((file) => file.endsWith(".py"));
  assert.strictEqual(pyFiles.length, 0, "python files remain: " + pyFiles.map((f) => path.relative(ROOT, f)).join(", "));
  const offenders = [];
  for (const file of files.filter((f) => /\.(js|sh|json)$/.test(f))) {
    const text = fs.readFileSync(file, "utf8");
    if (PYTHON_INVOCATION.test(text)) offenders.push(path.relative(ROOT, file));
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const scripts = Object.values(pkg.scripts || {}).join(" ");
  if (PYTHON_INVOCATION.test(scripts)) offenders.push("package.json scripts");
  assert.deepStrictEqual(offenders, [], "python invocation remains: " + offenders.join(", "));
  console.log("PASS zero .py files and no python invocation");
  console.log("ZC_NO_PYTHON_OK");
}

function checkTests() {
  assert.ok(!fs.existsSync(path.join(ROOT, "tools")), "tools/ still exists");
  const required = [
    "tests/live-verify-e2e.js",
    "tests/frontend-shape-check-at.js",
    "tests/run-all-tests.sh",
  ];
  for (const rel of required) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), "missing moved test script: " + rel);
  }
  const bootChecks = fs.readdirSync(path.join(ROOT, "tests")).filter((name) => /^live-boot-check-.*\.js$/.test(name));
  assert.ok(bootChecks.length >= 10, "live-boot checks under tests/ = " + bootChecks.length);
  const junk = walk(ROOT, []).filter((file) => /New Folder/.test(file));
  assert.deepStrictEqual(junk, [], "legacy junk remains: " + junk.map((f) => path.relative(ROOT, f)).join(", "));
  console.log("PASS tools/ removed; test scripts live under tests/ (" + bootChecks.length + " boot checks)");
  console.log("ZC_TESTS_MOVED_OK");
}

function checkRegistry() {
  const registry = require(path.join(ROOT, "modules/api-tools/registry"));
  assert.strictEqual(registry.schemaPath, path.join(ROOT, "modules/api-tools/schema.json"), "registry schema is not schema.json");
  assert.ok(fs.existsSync(registry.schemaPath), "schema.json missing");
  assert.strictEqual(registry.MARKER, "ZC_TOOL", "marker is not ZC_TOOL");
  assert.ok(registry.tools.length >= 2, "registry tools = " + registry.tools.length);
  for (const tool of registry.tools) {
    assert.strictEqual(tool.marker, "ZC_TOOL", tool.name + " has no ZC_TOOL marker");
    const definition = {
      marker: tool.marker,
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    };
    assert.deepStrictEqual(registry.validateDefinition(definition), [], tool.name + " does not match schema.json");
    assert.strictEqual(typeof tool.handler, "function", tool.name + " has no handler");
  }
  const calculate = registry.get("calculate");
  assert.ok(calculate, "calculate is not registered");
  assert.ok(calculate.inputSchema.properties.expression, "calculate.expression missing");
  assert.ok(calculate.inputSchema.required.includes("expression"), "calculate.expression is not required");
  assert.ok(registry.has("get_time"), "get_time is not registered");

  const registryDir = path.join(ROOT, "modules/api-tools");
  const schemaFiles = walk(registryDir, []).filter((file) => file.endsWith(".json"));
  assert.deepStrictEqual(schemaFiles, [path.join(registryDir, "schema.json")], "more than one authentic schema file");
  for (const file of walk(path.join(registryDir, "tools"), [])) {
    const text = fs.readFileSync(file, "utf8");
    assert.ok(text.includes("marker: \"ZC_TOOL\""), path.basename(file) + " does not declare the ZC_TOOL marker");
    assert.ok(!text.includes("/*"), path.basename(file) + " uses a multi-line comment");
  }

  return registry;
}

async function runRegistryBehavior(registry) {
  const time = await registry.execute({ name: "get_time", args: {} });
  assert.strictEqual(time.ok, true, "get_time failed");
  assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(time.result), "get_time result = " + time.result);
  const calc = await registry.execute({ name: "calculate", args: { expression: "(12 + 8) * 3" } });
  assert.deepStrictEqual(calc, { ok: true, result: 60 }, "calculate result = " + JSON.stringify(calc));
  const missing = await registry.execute({ name: "calculate", args: {} });
  assert.strictEqual(missing.reason, "missing-required", "empty args reason = " + missing.reason);
  const unknown = await registry.execute({ name: "no_such_tool", args: {} });
  assert.strictEqual(unknown.reason, "unknown-tool", "unknown name reason = " + unknown.reason);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function httpJson(port, requestPath, method, body, headers, timeoutMs) {
  return new Promise((resolve) => {
    const payload = body == null ? null : JSON.stringify(body);
    const requestHeaders = Object.assign({}, headers || {});
    if (payload) {
      requestHeaders["Content-Type"] = "application/json";
      requestHeaders["Content-Length"] = Buffer.byteLength(payload);
    }
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: requestPath,
        method,
        headers: requestHeaders,
        timeout: timeoutMs || 15000,
      },
      (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk.toString()));
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(text);
          } catch (_) {
            json = null;
          }
          resolve({ status: res.statusCode, json, text, headers: res.headers });
        });
      },
    );
    req.on("error", (error) => resolve({ status: 0, json: null, text: error.message }));
    req.on("timeout", () => {
      req.destroy();
      resolve({ status: 0, json: null, text: "timeout" });
    });
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitHealth(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await httpJson(port, "/health", "GET", null, null, 2000);
    if (res.status === 200 && res.json && (res.json.ok === true || res.json.healthy === true)) {
      return res.json;
    }
    await sleep(250);
  }
  return null;
}

async function startGateway() {
  const base = path.join(os.tmpdir(), "opencode", "api-tools-" + process.pid);
  const dataDir = path.join(base, "data");
  const logDir = path.join(base, "logs");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });

  const { loadProcessEnv, DEFAULTS } = require(path.join(ROOT, "lib/env"));
  loadProcessEnv({ root: ROOT });
  const adminEmail = process.env.ADMIN_EMAIL || DEFAULTS.ADMIN_EMAIL;
  const adminPassword = process.env.ADMIN_PASSWORD || DEFAULTS.ADMIN_PASSWORD;

  const port = await freePort();
  const env = Object.assign({}, process.env, {
    PORT: String(port),
    BIND_HOST: "127.0.0.1",
    APP_ROOT: base,
    DATA_DIR: dataDir,
    LOG_DIR: logDir,
    DB_SQLITE_PATH: path.join(dataDir, "models.db"),
    DB_BOOTSTRAP: "1",
    GRPC: "0",
    HTTPS_PORT: String(await freePort()),
    UDS_PORT: String(await freePort()),
    UDS_OPENAI: "0",
    INSTANCE_ID: "api-tools-" + Date.now(),
    ADMIN_EMAIL: adminEmail,
    ADMIN_PASSWORD: adminPassword,
    ADMIN_ALLOW_UNAUTHENTICATED: "false",
    EXTERNAL_MCP_CONFIG: "",
    EXTERNAL_MCP_URLS: "",
    REMOTE_MCP_SERVERS: "",
    OPENCODE_ENABLED: "false",
    GROQ_BASE: "http://127.0.0.1:9/v1",
    GEMINI_BASE: "http://127.0.0.1:9",
    OLLAMA_BASE: "http://127.0.0.1:9",
    OLLAMA_CLOUD_BASE: "http://127.0.0.1:9",
  });

  const child = spawn(process.execPath, [path.join(ROOT, "api.js")], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk.toString()));
  child.stderr.on("data", (chunk) => (output += chunk.toString()));

  const health = await waitHealth(port, 60000);
  if (!health) {
    child.kill("SIGKILL");
    throw new Error("gateway did not answer /health\n" + output.slice(-3000));
  }
  return {
    port,
    adminEmail,
    adminPassword,
    stop: () => {
      try {
        child.kill("SIGTERM");
      } catch (_) {
        // already gone
      }
    },
  };
}

async function login(gateway) {
  const res = await httpJson(
    gateway.port,
    "/api/auth/login",
    "POST",
    { email: gateway.adminEmail, password: gateway.adminPassword },
    null,
    15000,
  );
  assert.strictEqual(res.status, 200, "login status=" + res.status);
  assert.ok(res.json && typeof res.json.token === "string" && res.json.token, "login did not return a token");
  return res.json.token;
}

async function mcpRpc(port, token, payload, sessionId) {
  const headers = { Authorization: "Bearer " + token };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const res = await httpJson(port, "/mcp", "POST", payload, headers, 20000);
  assert.strictEqual(res.status, 200, "MCP status=" + res.status + " body=" + String(res.text).slice(0, 300));
  const sid = res.headers && res.headers["mcp-session-id"];
  return { body: res.json, sessionId: sid || sessionId };
}

async function openSession(gateway, token) {
  const init = await mcpRpc(gateway.port, token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "verify-api-tools", version: "1" },
    },
  });
  assert.ok(init.sessionId, "initialize did not return mcp-session-id");
  return init.sessionId;
}

async function listTools(gateway, token, sessionId) {
  const listed = await mcpRpc(gateway.port, token, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, sessionId);
  const tools = listed.body && listed.body.result && listed.body.result.tools;
  assert.ok(Array.isArray(tools), "tools/list did not return tools");
  return tools;
}

async function callTool(gateway, token, sessionId, name, args, id) {
  const res = await mcpRpc(
    gateway.port,
    token,
    { jsonrpc: "2.0", id: id || 3, method: "tools/call", params: { name, arguments: args || {} } },
    sessionId,
  );
  return res.body && res.body.result;
}

function textOf(result) {
  const parts = (result && Array.isArray(result.content) && result.content) || [];
  return parts.filter((part) => part && part.type === "text").map((part) => part.text).join("");
}

async function checkLive(registry) {
  await runRegistryBehavior(registry);
  const apiSource = fs.readFileSync(path.join(ROOT, "api.js"), "utf8");
  assert.ok(apiSource.includes('require("./modules/api-tools/registry")'), "api.js does not import the registry");
  const loopSource = fs.readFileSync(path.join(ROOT, "modules/tool-loop/tool-loop.js"), "utf8");
  assert.ok(!loopSource.includes('name: "get_time"'), "tool-loop still defines builtin tools inline");
  assert.ok(loopSource.includes("apiTools.definitions"), "tool-loop does not read the registry definitions");

  let gateway = null;
  try {
    gateway = await startGateway();
    const token = await login(gateway);
    const sessionId = await openSession(gateway, token);
    const tools = await listTools(gateway, token, sessionId);
    assert.strictEqual(tools.length, 1, "tools/list must expose exactly one tool, got " + tools.length);
    assert.strictEqual(tools[0].name, "dispatch_tool", "tool name=" + tools[0].name);
    const schema = tools[0].inputSchema;
    assert.ok(schema && schema.properties && schema.properties.args, "dispatch_tool args schema missing");
    assert.ok(Array.isArray(schema.properties.tool.enum) && schema.properties.tool.enum.includes("calculate"), "calculate missing from enum");
    assert.ok(schema.properties.args.properties.expression, "calculate.expression missing from args schema");
    const branch = (schema.allOf || []).find(
      (entry) => entry && entry.if && entry.if.properties && entry.if.properties.tool && entry.if.properties.tool.const === "calculate",
    );
    assert.ok(branch && branch.then && branch.then.properties.args, "no conditional branch for calculate");
    assert.ok(branch.then.properties.args.required.includes("expression"), "expression is not conditionally required");

    const dispatched = await callTool(gateway, token, sessionId, "dispatch_tool", {
      tool: "calculate",
      args: { expression: "(12 + 8) * 3" },
    }, 3);
    assert.strictEqual(textOf(dispatched), "60", "dispatch_tool calculate returned " + JSON.stringify(dispatched));

    const direct = await callTool(gateway, token, sessionId, "calculate", { expression: "(12 + 8) * 3" }, 4);
    assert.strictEqual(textOf(direct), "60", "direct calculate returned " + JSON.stringify(direct));

    const missing = await callTool(gateway, token, sessionId, "dispatch_tool", { tool: "calculate", args: {} }, 5);
    assert.strictEqual(missing && missing.isError, true, "empty calculate args did not fail");

    const time = await callTool(gateway, token, sessionId, "dispatch_tool", { tool: "get_time", args: {} }, 6);
    assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(textOf(time)), "get_time returned " + textOf(time));
  } finally {
    if (gateway) gateway.stop();
  }
  console.log("PASS live MCP tools/list + tools/call serve the registry");
  console.log("ZC_LIVE_REGISTRY_OK");
}

function checkClean() {
  const files = walk(ROOT, []);
  const junk = files.filter((file) => /(^|[\\/])New Folder([\\/]|$)|\.(bak|orig|old|swp|swo)$|~$/.test(path.relative(ROOT, file)));
  assert.deepStrictEqual(junk, [], "junk files remain: " + junk.map((f) => path.relative(ROOT, f)).join(", "));

  const bengali = [];
  const emoji = [];
  for (const file of sourceFiles()) {
    const rel = path.relative(ROOT, file);
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    const state = { block: false, quote: null };
    const hash = file.endsWith(".sh");
    for (let i = 0; i < lines.length; i += 1) {
      const comment = commentText(lines[i], state, hash);
      if (BENGALI.test(comment)) bengali.push(rel + ":" + (i + 1));
      if (EMOJI.test(comment)) emoji.push(rel + ":" + (i + 1));
    }
  }
  assert.deepStrictEqual(bengali, [], "Bengali in comments: " + bengali.join(", "));
  assert.deepStrictEqual(emoji, [], "emoji in comments: " + emoji.join(", "));

  const registryDir = path.join(ROOT, "modules/api-tools");
  for (const file of walk(registryDir, []).filter((f) => f.endsWith(".js"))) {
    assert.ok(!fs.readFileSync(file, "utf8").includes("/*"), path.relative(ROOT, file) + " uses a multi-line comment");
  }
  console.log("PASS no legacy junk, no Bengali or emoji in comments");
  console.log("ZC_CODE_CLEAN_OK");
}

async function main() {
  try {
    if (MODE === "all" || MODE === "python") checkPython();
    if (MODE === "all" || MODE === "tests") checkTests();
    let registry = null;
    if (MODE === "all" || MODE === "registry" || MODE === "live") {
      registry = checkRegistry();
      if (MODE === "registry") {
        await runRegistryBehavior(registry);
        console.log("PASS individual ZC_TOOL modules validate against schema.json");
        console.log("ZC_REGISTRY_OK");
      }
    }
    if (MODE === "all" || MODE === "clean") checkClean();
    if (MODE === "all" || MODE === "live") await checkLive(registry);
    if (MODE === "all") {
      console.log("ZC_API_TOOLS_OK");
    }
    process.exit(0);
  } catch (error) {
    console.error("FAIL " + (error && error.message ? error.message : String(error)));
    process.exit(1);
  }
}

main();
