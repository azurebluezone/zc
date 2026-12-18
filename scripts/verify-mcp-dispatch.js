#!/usr/bin/env node
"use strict";

/**
 * scripts/verify-mcp-dispatch.js — release check for the single MCP route.
 *
 * Modes:
 *   schema   tools/list returns exactly one dispatch_tool whose generated
 *            inputSchema exposes calculate.expression and marks it required
 *            only for calculate.                  -> prints MCP_SCHEMA_OK
 *   dispatch tools/call dispatch_tool calculate {expression} returns 8,
 *            an empty args call fails missing-required, and the legacy
 *            direct calculate name returns 8 through the same loop.
 *                                                   -> prints MCP_DISPATCH_OK
 *   (none)   runs both and prints both markers, MCP_DISPATCH_OK last.
 *
 * The script boots its own api.js on a free port with a throw-away
 * APP_ROOT/DATA_DIR, so it never depends on (or disturbs) the running
 * gateway. Exit 0 only when every check passes.
 */

const assert = require("assert");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const { loadProcessEnv, DEFAULTS } = require(path.join(ROOT, "lib/env"));

const MODE = process.argv[2] || "all";
if (!["all", "schema", "dispatch"].includes(MODE)) {
  console.error("usage: node scripts/verify-mcp-dispatch.js [schema|dispatch]");
  process.exit(2);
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
  const base = path.join(os.tmpdir(), "opencode", "mcp-dispatch-" + process.pid);
  const dataDir = path.join(base, "data");
  const logDir = path.join(base, "logs");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });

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
    INSTANCE_ID: "mcp-dispatch-" + Date.now(),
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
    child,
    stop: () => {
      try {
        child.kill("SIGTERM");
      } catch (_) {
        /* already gone */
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
  assert.strictEqual(res.status, 200, "login status=" + res.status + " body=" + String(res.text).slice(0, 200));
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
      clientInfo: { name: "verify-mcp-dispatch", version: "1" },
    },
  });
  assert.ok(init.sessionId, "initialize did not return mcp-session-id");
  assert.ok(init.body && init.body.result && init.body.result.capabilities, "initialize result missing");
  return init.sessionId;
}

async function listTools(gateway, token, sessionId) {
  const listed = await mcpRpc(
    gateway.port,
    token,
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    sessionId,
  );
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
  return parts
    .filter((part) => part && part.type === "text")
    .map((part) => part.text)
    .join("");
}

async function runSchemaChecks(gateway, token, sessionId) {
  const tools = await listTools(gateway, token, sessionId);
  assert.strictEqual(tools.length, 1, "tools/list must expose exactly one tool, got " + tools.length);
  const tool = tools[0];
  assert.strictEqual(tool.name, "dispatch_tool", "tool name=" + tool.name);
  const schema = tool.inputSchema;
  assert.ok(schema && typeof schema === "object", "dispatch_tool has no inputSchema");
  assert.ok(Array.isArray(schema.properties.tool.enum), "tool enum missing");
  assert.ok(schema.properties.tool.enum.includes("calculate"), "calculate missing from tool enum");
  assert.ok(schema.properties.tool.enum.includes("get_time"), "get_time missing from tool enum");
  const argsSchema = schema.properties.args;
  assert.ok(argsSchema && argsSchema.properties, "args properties missing");
  assert.ok(argsSchema.properties.expression, "calculate.expression missing from args schema");
  assert.strictEqual(argsSchema.properties.expression.type, "string", "expression type is not string");
  const branch = (schema.allOf || []).find(
    (entry) => entry && entry.if && entry.if.properties && entry.if.properties.tool && entry.if.properties.tool.const === "calculate",
  );
  assert.ok(branch, "no conditional branch for calculate");
  assert.ok(
    branch.then && branch.then.properties && branch.then.properties.args && Array.isArray(branch.then.properties.args.required),
    "conditional required list missing",
  );
  assert.ok(branch.then.properties.args.required.includes("expression"), "expression is not conditionally required");
}

async function runDispatchChecks(gateway, token, sessionId) {
  const dispatched = await callTool(gateway, token, sessionId, "dispatch_tool", {
    tool: "calculate",
    args: { expression: "2+2*3" },
  }, 3);
  assert.strictEqual(textOf(dispatched), "8", "dispatch_tool calculate returned " + JSON.stringify(dispatched));

  const missing = await callTool(gateway, token, sessionId, "dispatch_tool", { tool: "calculate", args: {} }, 4);
  assert.strictEqual(missing && missing.isError, true, "empty calculate args did not fail");
  assert.ok(textOf(missing).includes("missing-required"), "empty calculate args reason=" + textOf(missing));

  const legacy = await callTool(gateway, token, sessionId, "calculate", { expression: "2+2*3" }, 5);
  assert.strictEqual(textOf(legacy), "8", "legacy calculate returned " + JSON.stringify(legacy));

  const time = await callTool(gateway, token, sessionId, "dispatch_tool", { tool: "get_time", args: {} }, 6);
  assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(textOf(time)), "get_time returned " + textOf(time));

  const unknown = await callTool(gateway, token, sessionId, "dispatch_tool", { tool: "no_such_tool", args: {} }, 7);
  assert.strictEqual(unknown && unknown.isError, true, "unknown tool did not fail");
  assert.ok(textOf(unknown).includes("unknown-tool"), "unknown tool reason=" + textOf(unknown));
}

async function main() {
  let gateway = null;
  try {
    gateway = await startGateway();
    const token = await login(gateway);
    const sessionId = await openSession(gateway, token);

    if (MODE === "all" || MODE === "schema") {
      await runSchemaChecks(gateway, token, sessionId);
      console.log("PASS one dispatch_tool with generated calculate.expression schema");
      console.log("MCP_SCHEMA_OK");
    }
    if (MODE === "all" || MODE === "dispatch") {
      await runDispatchChecks(gateway, token, sessionId);
      console.log("PASS dispatch_tool and legacy names share one dispatch loop");
      console.log("MCP_DISPATCH_OK");
    }
    gateway.stop();
    process.exit(0);
  } catch (error) {
    console.error("FAIL " + (error && error.message ? error.message : String(error)));
    if (gateway) gateway.stop();
    process.exit(1);
  }
}

main();
