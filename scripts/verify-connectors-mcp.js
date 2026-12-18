#!/usr/bin/env node
"use strict";

/**
 * verify-connectors-mcp.js - connector JSON flow, MCP connector tools, external handshake.
 * Modes: all | connectors | list | logic | handshake
 * Builds a throw-away dist, boots it with a fresh DATA_DIR, and proves the
 * MCP surface and the shared external handshake against the real code.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const net = require("net");
const http = require("http");
const { spawn, spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const TMP_ROOT = path.join("/tmp/opencode", "zc-connectors-" + process.pid);
const MODES = ["all", "connectors", "list", "logic", "handshake"];
const ADMIN = { email: "admin@gmail.com", password: "105585" };
const EXTERNAL_SERVERS = [
  "ocr-mcp.js",
  "screen-recorder-mcp.js",
  "tts-mcp.js",
  "facebook-ads-mcp.js",
  "public-api-mcp.js",
];
const CONNECTOR_TOOLS = [
  "connector_facebook_ads_list_campaigns",
  "connector_facebook_ads_insights",
  "connector_messenger_send_message",
  "connector_whatsapp_send_message",
];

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
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
function json(value) {
  return JSON.stringify(value);
}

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
  expect(built, "fresh build from source");
  if (!built) note(output.trim().split("\n").slice(-5).join(" | "));
  expect(fs.existsSync(path.join(outDir, "lib", "connectors", "mcp-tools.js")), "built dist carries lib/connectors/mcp-tools.js");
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
    body: json(ADMIN),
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
    return await fn({ port, token, dataDir });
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
}

async function mcpCall(port, token, sessionId, payload) {
  const headers = {
    authorization: "Bearer " + token,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  const res = await request({ port, method: "POST", path: "/mcp", headers, body: json(payload) });
  let body = null;
  try {
    body = JSON.parse(res.body);
  } catch (_) {
    body = null;
  }
  return { status: res.status, headers: res.headers, session: res.headers["mcp-session-id"] || sessionId, json: body };
}

async function openSession(port, token) {
  return mcpCall(port, token, null, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "zc-verify", version: "1" } },
  });
}

async function toolCall(port, token, sessionId, name, args) {
  return mcpCall(port, token, sessionId, {
    jsonrpc: "2.0",
    id: 9,
    method: "tools/call",
    params: { name, arguments: args || {} },
  });
}

function toolText(reply) {
  const content = reply && reply.json && reply.json.result && reply.json.result.content;
  return Array.isArray(content) && content[0] ? String(content[0].text || "") : "";
}

function toolError(reply) {
  return !!(reply && reply.json && reply.json.result && reply.json.result.isError);
}

// ─── modes ─────────────────────────────────────────────────────────────────
async function modeConnectors() {
  const passed = await withGateway(async ({ port, token, dataDir }) => {
    const list = await request({
      port,
      path: "/api/admin/connectors",
      headers: { authorization: "Bearer " + token },
    });
    const listed = list.status === 200 ? JSON.parse(list.body).connectors || [] : [];
    expect(listed.length === 3, "registry exposes three connectors (got " + listed.length + ")");
    expect(listed.every((row) => row.connected === false), "a fresh store has no connected connector");

    const secret = "verify-page-token-123";
    const connected = await request({
      port,
      method: "POST",
      path: "/api/admin/connectors/messenger/connect",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: json({ credentials: { pageAccessToken: secret, pageId: "987654321", verifyToken: "verify-verify-token" } }),
    });
    const body = connected.status === 200 ? JSON.parse(connected.body) : {};
    expect(connected.status === 200 && body.ok === true, "admin JSON credential connect returns ok");
    expect(body.connector && body.connector.connected === true, "messenger is connected after the JSON body");
    expect(body.connector.fields.pageId === "987654321", "plaintext identifier pageId is returned");
    expect(body.connector.fields.pageAccessToken === "set", "secret is reported as set, never returned");

    const { DatabaseSync } = require("node:sqlite");
    const dbFile = path.join(dataDir, "models.db");
    const db = new DatabaseSync(dbFile, { readOnly: true });
    let stored = "";
    try {
      const row = db.prepare("SELECT credentials FROM connector_configs WHERE name = ?").get("messenger");
      stored = row && row.credentials ? String(row.credentials) : "";
    } finally {
      db.close();
    }
    expect(stored.includes("enc:v1:"), "credentials are stored encrypted (enc:v1 marker present)");
    expect(stored.length > 0 && !stored.includes(secret), "the plaintext token never reaches the database file");

    const rejected = await request({
      port,
      method: "POST",
      path: "/api/admin/connectors/whatsapp/connect",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: json({ credentials: {} }),
    });
    expect(rejected.status === 400, "an incomplete JSON credential body is rejected");
    return true;
  });
  if (!passed) return false;
  console.log("ZC_CONNECTORS_JSON_OK");
  return true;
}

async function modeList() {
  const passed = await withGateway(async ({ port, token }) => {
    const init = await openSession(port, token);
    const initVersion = init.json && init.json.result && init.json.result.protocolVersion;
    expect(initVersion === "2025-11-25", "MCP initialize negotiates 2025-11-25");
    const protocolHeader = init.headers["mcp-protocol-version"];
    expect(protocolHeader === "2025-11-25", "initialize response carries MCP-Protocol-Version");

    const list = await mcpCall(port, token, init.session, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const tools = (list.json && list.json.result && list.json.result.tools) || [];
    expect(tools.length === 1, "tools/list still exposes one dispatch_tool");
    const schema = tools[0] && tools[0].inputSchema;
    const enumList = (schema && schema.properties && schema.properties.tool && schema.properties.tool.enum) || [];
    note("MCP enum: " + enumList.join(","));
    for (const name of CONNECTOR_TOOLS) {
      expect(enumList.includes(name), "MCP list includes " + name);
    }
    expect(enumList.length === 7, "enum holds 3 builtins, get_working_dir and 4 connector tools (got " + enumList.length + ")");
    const connectorBranch = (schema.allOf || []).find(
      (row) => row.if && row.if.properties && row.if.properties.tool && row.if.properties.tool.const === "connector_messenger_send_message",
    );
    expect(
      !!(connectorBranch && connectorBranch.then && connectorBranch.then.properties && connectorBranch.then.properties.args &&
        (connectorBranch.then.properties.args.required || []).includes("text")),
      "messenger send_message keeps required to+text in the schema",
    );
    return true;
  });
  if (!passed) return false;
  console.log("ZC_CONNECTORS_IN_MCP_LIST_OK");
  return true;
}

async function modeLogic() {
  const passed = await withGateway(async ({ port, token }) => {
    const init = await openSession(port, token);
    const session = init.session;

    const notConnected = await toolCall(port, token, session, "dispatch_tool", {
      tool: "connector_facebook_ads_list_campaigns",
      args: {},
    });
    expect(
      toolError(notConnected) && /connector-not-connected/.test(toolText(notConnected)),
      "an unconnected connector fails closed (got " + JSON.stringify(toolText(notConnected)) + ")",
    );

    const missing = await toolCall(port, token, session, "dispatch_tool", {
      tool: "connector_messenger_send_message",
      args: { to: "12345" },
    });
    expect(
      toolError(missing) && /missing-required/.test(toolText(missing)),
      "missing required connector argument is rejected (got " + JSON.stringify(toolText(missing)) + ")",
    );

    const adminOnly = await toolCall(port, token, session, "dispatch_tool", {
      tool: "connector_facebook_ads_create_campaign",
      args: { name: "x" },
    });
    expect(
      toolError(adminOnly) && /unknown-tool/.test(toolText(adminOnly)),
      "an admin-only registry action is not exposed as an MCP tool",
    );

    const registry = require(path.join(ROOT, "lib", "connectors", "registry"));
    const tools = require(path.join(ROOT, "lib", "connectors", "mcp-tools")).listConnectorTools();
    const exposed = new Set(tools.map((row) => row.action));
    const adminOnlyActions = registry.CONNECTOR_NAMES.flatMap((name) => registry.getConnector(name).adminOnlyActions);
    expect(
      adminOnlyActions.length > 0 && adminOnlyActions.every((action) => !exposed.has(action) || registry.CONNECTOR_NAMES.some((name) => registry.getConnector(name).customerActions.includes(action))),
      "only customerActions become MCP tools",
    );
    return true;
  });
  if (!passed) return false;
  console.log("ZC_CONNECTOR_LOGIC_OK");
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
  const unexpected = [];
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
        } else if (message && message.error) {
          unexpected.push(message.error);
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
      child.stdin.write(json({ jsonrpc: "2.0", id, method, params }) + "\n");
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          resolve(null);
        }
      }, 12000);
    });
  }
  function notify(method) {
    child.stdin.write(json({ jsonrpc: "2.0", method, params: {} }) + "\n");
  }
  function stop() {
    try {
      child.kill("SIGTERM");
    } catch (_) {
      /* already gone */
    }
  }
  return { call, notify, stop, stderr: () => stderr, unexpected: () => unexpected };
}

function httpProbe() {
  return new Promise((resolve) => {
    const seen = [];
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        let message = {};
        try {
          message = JSON.parse(body);
        } catch (_) {
          message = {};
        }
        seen.push({ headers: req.headers, method: message.method });
        if (message.method === "initialize") {
          res.writeHead(200, {
            "content-type": "application/json",
            "mcp-session-id": "sess_verify_1",
            "mcp-protocol-version": "2025-11-25",
          });
          res.end(json({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "probe", version: "1" } } }));
          return;
        }
        if (message.method === "tools/list") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(json({ jsonrpc: "2.0", id: message.id, result: { tools: [] } }));
          return;
        }
        res.writeHead(202);
        res.end();
      });
    });
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, seen }));
  });
}

async function modeHandshake() {
  const protocol = require(path.join(ROOT, "external-mcp", "protocol.js"));
  const cases = [
    ["2025-11-25", "2025-11-25", true],
    ["2025-06-18", "2025-06-18", true],
    ["2024-11-05", "2024-11-05", true],
    ["2026-07-28", "2025-11-25", true],
    ["2020-01-01", "2025-11-25", false],
  ];
  for (const [requested, version, supported] of cases) {
    const got = protocol.negotiationFor(requested);
    expect(got.version === version && got.supported === supported, "shared handshake negotiates " + requested + " -> " + version);
  }
  expect(protocol.PROTOCOL_VERSION === "2025-11-25", "shared handshake names 2025-11-25 as current");

  const duplicated = EXTERNAL_SERVERS.filter((script) => {
    const text = fs.readFileSync(path.join(ROOT, "external-mcp", script), "utf8");
    return !text.includes('require("./protocol.js")') || text.includes("function negotiateProtocolVersion");
  });
  for (const script of duplicated) note("server still carries its own handshake: " + script);
  expect(duplicated.length === 0, "all five external servers share external-mcp/protocol.js");
  const stdioText = fs.readFileSync(path.join(ROOT, "external-mcp", "mcp-stdio-client.js"), "utf8");
  const httpText = fs.readFileSync(path.join(ROOT, "external-mcp", "mcp-client.js"), "utf8");
  expect(stdioText.includes("INITIALIZED_NOTIFICATION"), "stdio client sends notifications/initialized");
  expect(httpText.includes("protocol.requestHeaders"), "HTTP client sends the shared protocol headers");
  expect(httpText.includes("mcp-session-id") && httpText.includes("protocol.requestHeaders(negotiated, sessionId)"), "HTTP client forwards the negotiated session id");

  for (const script of EXTERNAL_SERVERS) {
    const client = stdioClient(script);
    try {
      const init = await client.call("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "verify", version: "1" } });
      const version = init && init.result && init.result.protocolVersion;
      expect(version === "2025-11-25", script + " answers initialize 2025-11-25");
      client.notify("notifications/initialized");
      await sleep(120);
      const list = await client.call("tools/list", {});
      const tools = list && list.result && Array.isArray(list.result.tools) ? list.result.tools.length : 0;
      expect(tools > 0, script + " serves tools/list after the initialized notification (" + tools + ")");
      expect(client.unexpected().length === 0, script + " treats the notification as a notification (no error reply)");
    } finally {
      client.stop();
    }
  }

  const spyDir = mkdir(path.join(TMP_ROOT, "spy"));
  const spyFile = path.join(spyDir, "spy-mcp.js");
  fs.writeFileSync(
    spyFile,
    [
      '"use strict";',
      'process.stdin.setEncoding("utf8");',
      'let buf = "";',
      'process.stdin.on("data", (chunk) => {',
      '  buf += chunk;',
      '  let i;',
      '  while ((i = buf.indexOf("\\n")) >= 0) {',
      '    const line = buf.slice(0, i); buf = buf.slice(i + 1);',
      '    if (!line.trim()) continue;',
      '    const msg = JSON.parse(line);',
      '    process.stderr.write("METHOD " + msg.method + "\\n");',
      '    if (msg.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "spy", version: "1" } } }) + "\\n");',
      '    if (msg.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } }) + "\\n");',
      '  }',
      '});',
    ].join("\n"),
    "utf8",
  );
  const { createStdioClient } = require(path.join(ROOT, "external-mcp", "mcp-stdio-client.js"));
  const client = createStdioClient({ name: "spy", args: [spyFile], cwd: ROOT, timeoutMs: 8000 });
  try {
    const tools = await client.tools();
    expect(Array.isArray(tools), "stdio client completes its handshake against a spy server");
    await sleep(100);
    expect(/METHOD notifications\/initialized/.test(client.stderr()), "stdio client really sends notifications/initialized");
  } finally {
    client.kill();
  }

  const probe = await httpProbe();
  try {
    const { MCPClientManager } = require(path.join(ROOT, "external-mcp", "mcp-client.js"));
    const manager = Object.create(MCPClientManager.prototype);
    manager.log = () => {};
    const result = await manager._request("http://127.0.0.1:" + probe.port + "/mcp", {
      headers: protocol.requestHeaders(),
      body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: protocol.PROTOCOL_VERSION } },
    });
    expect(probe.seen.length === 1, "HTTP client reaches the probe server");
    const header = probe.seen[0] && probe.seen[0].headers["mcp-protocol-version"];
    expect(header === "2025-11-25", "HTTP request carries MCP-Protocol-Version");
    expect(result.headers && result.headers["mcp-session-id"] === "sess_verify_1", "HTTP client reads the session id from the response header");
    expect(result.data && result.data.result && result.data.result.protocolVersion === "2025-11-25", "HTTP client parses the negotiated version");
  } finally {
    probe.server.close();
  }
  if (failures) return false;
  console.log("ZC_EXTERNAL_HANDSHAKE_OK");
  return true;
}

async function main() {
  const mode = process.argv[2] || "all";
  if (!MODES.includes(mode)) {
    console.error("unknown mode: " + mode + " (use " + MODES.join(" | ") + ")");
    process.exit(2);
  }
  mkdir(TMP_ROOT);
  const runners = { connectors: modeConnectors, list: modeList, logic: modeLogic, handshake: modeHandshake };
  const order = mode === "all" ? ["connectors", "list", "logic", "handshake"] : [mode];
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
  if (mode === "all") console.log("ZC_CONNECTORS_MCP_OK");
  process.exitCode = failures ? 1 : 0;
}

main().catch((error) => {
  console.error("FAIL " + (error && error.stack ? error.stack : error));
  process.exitCode = 1;
});
