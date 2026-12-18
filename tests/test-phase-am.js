// Tests for Phase AM (GET /api/config/mcp, gap #112). Boots the real
// server on PORT 5050 with a fresh temp DATA_DIR and a canned
// provider, then proves the MCP config end to end: the route is
// admin-only (401 without a key, 403 for a non-admin user), it returns
// the live MCP connection config (public URL + endpoints + tool names
// + timeout from the auto-setup constant + the live external-MCP
// server list, exactly what externalMcp.getStatus() reports), the
// server list carries no credential and no server-side path (a stdio
// entry whose script does not exist, a remote entry with a token, and
// a dead env URL are all in the config), the route is read-only (POST
// falls through to 404), and the body carries no secret, no path, no
// IP, and no real model name. No provider key is set; the canned
// provider is keyless loopback, and the canned MCP server answers
// initialize + tools/list on the same port.
//
// Run: node tests/test-phase-am.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5172;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-am-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-am-data-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "phase-am-model";
const APP_URL = "https://gateway.example.com";
const SECRET_TOKEN = "phase-am-secret-token";
const MCP_URL = "http://127.0.0.1:" + CANNED_PORT + "/mcp";
const ENV_MCP_URL = "http://127.0.0.1:9/mcp";

let passed = 0;
let failed = 0;
function check(name, cond) {
  if (cond) {
    passed += 1;
  } else {
    failed += 1;
    console.error("FAIL: " + name);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// The MCP config under test: one stdio entry whose script does not
// exist (spawn dies fast — the row must not name the path), one remote
// entry with a token (the token must never surface), plus one dead env
// URL (EXTERNAL_MCP_URLS) for the third source.
const SERVERS_FILE = path.join(TMP, "servers.json");
const STDIO_SCRIPT = path.join(TMP, "mcp", "no-such-server.js");
fs.writeFileSync(SERVERS_FILE, JSON.stringify({ servers: [
  { name: "phase-am-stdio", transport: "stdio", script: STDIO_SCRIPT, autoConnect: true },
  { name: "phase-am-remote", transport: "http", url: MCP_URL, token: SECRET_TOKEN, autoConnect: true },
] }, null, 2), "utf8");

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.APP_ROOT = TMP;
process.env.DATA_DIR = DATA_DIR;
process.env.DB_SQLITE_PATH = DB_PATH;
process.env.UDS_OPENAI = "0";
process.env.ZC_MODEL = REAL_MODEL;
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = REAL_MODEL;
process.env.GROQ_BASE = "http://127.0.0.1:9/v1";
process.env.GEMINI_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_CLOUD_BASE = "http://127.0.0.1:9";
process.env.CORS_ALLOWED_ORIGINS = "https://shop.example.com";
process.env.APP_URL = APP_URL;
process.env.EXTERNAL_MCP_CONFIG = SERVERS_FILE;
process.env.MCP_CLIENTS_FILE = path.join(DATA_DIR, "mcp-clients.json");
process.env.EXTERNAL_MCP_URLS = ENV_MCP_URL;

const { main, state } = require("../api");
const externalMcp = require("../external-mcp/external-mcp");

async function req(method, route, opts) {
  const o = opts || {};
  const headers = { connection: "close" };
  if (o.key) headers["x-api-key"] = o.key;
  if (o.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, {
    method,
    headers,
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
}

// One canned server serves both the provider (models + chat) and the
// remote MCP server (JSON-RPC initialize + tools/list).
const canned = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => {
    raw += c;
  });
  req.on("end", () => {
    let body = {};
    try {
      body = JSON.parse(raw || "{}");
    } catch (_) {
      body = {};
    }
    const send = (status, payload) => {
      const text = JSON.stringify(payload);
      res.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(text),
      });
      res.end(text);
    };
    if (req.method === "GET" && req.url === "/v1/models") {
      return send(200, { object: "list", data: [{ id: REAL_MODEL, object: "model" }] });
    }
    if (typeof body.method === "string") {
      if (body.method === "initialize") {
        return send(200, { jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "phase-am-mcp", version: "1.0.0" } } });
      }
      if (body.method === "tools/list") {
        return send(200, { jsonrpc: "2.0", id: body.id, result: { tools: [{ name: "phase_am_tool", description: "test tool", inputSchema: { type: "object", properties: {} } }] } });
      }
      return send(200, { jsonrpc: "2.0", id: body.id || 0, result: {} });
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      return send(200, {
        id: "chatcmpl-canned",
        object: "chat.completion",
        created: 0,
        model: REAL_MODEL,
        choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
      });
    }
    return send(404, { error: { message: "not found" } });
  });
});

async function waitHealth(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await req("GET", "/health", {});
      if (res.status === 200 && JSON.parse(res.text).ok) return true;
    } catch (_) {
      /* not up yet */
    }
    await sleep(250);
  }
  return false;
}

async function mainTest() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();
  check("gateway boots", await waitHealth(30000));

  const admin = state.auth.createUser({ name: "phaseam-admin", role: "admin" });
  check("test admin created", admin.ok);
  const adminKey = admin.apiKey;
  const plain = state.auth.createUser({ name: "phaseam-user", role: "user" });
  check("test non-admin created", plain.ok);

  // ── The live external-MCP state the route must report ──
  const live = externalMcp.getStatus();
  check("live status has the three configured servers", live.length === 3);

  // ── Auth gate: admin-only ──
  // The old route was public, but its body held no operator config;
  // the live server list (peer URLs, status, errors) is operator
  // config, so this route is admin-only like /api/config/origin,
  // /api/transports and /api/pusher-config.
  const noAuth = await req("GET", "/api/config/mcp", {});
  check("config/mcp without key is 401", noAuth.status === 401);
  const badKey = await req("GET", "/api/config/mcp", { key: "zc_wrongkey" });
  check("config/mcp with a bad key is 401", badKey.status === 401);
  const nonAdmin = await req("GET", "/api/config/mcp", { key: plain.apiKey });
  check("config/mcp for a non-admin user is 403", nonAdmin.status === 403);
  let nonAdminBody = {};
  try {
    nonAdminBody = JSON.parse(nonAdmin.text);
  } catch (_) {}
  check("non-admin 403 names the reason", nonAdminBody.reason === "admin-role-required");

  // ── The config itself ──
  const res = await req("GET", "/api/config/mcp", { key: adminKey });
  check("config/mcp for admin is 200", res.status === 200);
  let body = {};
  try {
    body = JSON.parse(res.text);
  } catch (_) {}
  check("config ok", body.ok === true);
  check("config has generated_at", typeof body.generated_at === "string" && body.generated_at.length > 0);
  check("config name is ZombieCoder", body.name === "ZombieCoder");
  check("config transport is http", body.transport && body.transport.type === "http");
  check("config transport url is the public MCP url", body.transport && body.transport.url === APP_URL + "/mcp");
  check("config transport connect is the public connect url", body.transport && body.transport.connect === APP_URL + "/api/connect");
  check("config endpoints http is the public url", body.endpoints && body.endpoints.http === APP_URL);
  check("config endpoints connect matches", body.endpoints && body.endpoints.connect === APP_URL + "/api/connect");
  check("config endpoints ws is wss for an https public url", body.endpoints && body.endpoints.ws === "wss://gateway.example.com");
  check("config timeout is the auto-setup constant", body.timeout === 300000);
  check("config names its source keys", JSON.stringify(body.source_keys) === JSON.stringify(["EXTERNAL_MCP_CONFIG", "EXTERNAL_MCP_URLS"]));
  check("config is read-only", body.read_only === true);

  // ── Tools: the same names the manifest serves ──
  const manifestRes = await req("GET", "/api/tools/manifest", { key: adminKey });
  check("manifest fetch is 200", manifestRes.status === 200);
  let manifest = {};
  try {
    manifest = JSON.parse(manifestRes.text).manifest || {};
  } catch (_) {}
  const manifestNames = [].concat(manifest.core ? manifest.core.tools : [], manifest.shipped_external ? manifest.shipped_external.tools : [], manifest.pluggable ? manifest.pluggable.tools : []).sort();
  check(
    "config tools match the manifest (same source)",
    Array.isArray(body.tools) && JSON.stringify(body.tools.slice().sort()) === JSON.stringify(manifestNames),
  );
  check("config tools include the remote tool", Array.isArray(body.tools) && body.tools.indexOf("phase-am-remote__phase_am_tool") !== -1);

  // ── Servers: exactly the live module state, no copy ──
  check(
    "config servers match live getStatus()",
    JSON.stringify(body.servers) === JSON.stringify(live),
  );
  check("config servers has three rows", Array.isArray(body.servers) && body.servers.length === 3);
  const stdioRow = (body.servers || []).find((s) => s.name === "phase-am-stdio");
  check("stdio row exists", !!stdioRow);
  check("stdio row reports url stdio, no path", stdioRow && stdioRow.url === "stdio");
  check("stdio row is error status", stdioRow && stdioRow.status === "error");
  check("stdio row error is a string with no tmp path", stdioRow && typeof stdioRow.error === "string" && stdioRow.error.indexOf(TMP) === -1);
  const remoteRow = (body.servers || []).find((s) => s.name === "phase-am-remote");
  check("remote row exists", !!remoteRow);
  check("remote row is connected", remoteRow && remoteRow.status === "connected");
  check("remote row lists its tool", remoteRow && remoteRow.tools === 1);
  check("remote row url is the configured url", remoteRow && remoteRow.url === MCP_URL);
  const envRow = (body.servers || []).find((s) => s.name === "127-0-0-1");
  check("env-url row exists", !!envRow);
  check("env-url row is error status", envRow && envRow.status === "error");
  check("env-url row url is the env url", envRow && envRow.url === ENV_MCP_URL);
  check("no server row carries a token field", !(body.servers || []).some((s) => s.token !== undefined));
  check("no server row carries a secret field", !(body.servers || []).some((s) => s.secret !== undefined || s.env !== undefined));

  // ── The same scrubbed rows already serve /api/mcp-remote ──
  const remoteRes = await req("GET", "/api/mcp-remote", { key: adminKey });
  check("mcp-remote fetch is 200", remoteRes.status === 200);
  let remoteBody = {};
  try {
    remoteBody = JSON.parse(remoteRes.text);
  } catch (_) {}
  check(
    "mcp-remote servers match the config servers (one source)",
    JSON.stringify(remoteBody.servers) === JSON.stringify(body.servers),
  );

  // ── Read-only: no mutation endpoint on this path ──
  const post = await req("POST", "/api/config/mcp", { key: adminKey, body: { servers: [] } });
  check("POST /api/config/mcp is 404", post.status === 404);
  let postBody = {};
  try {
    postBody = JSON.parse(post.text);
  } catch (_) {}
  check("POST 404 names not-found", postBody.error === "not-found");
  check("the server list is unchanged after the POST", JSON.stringify(externalMcp.getStatus()) === JSON.stringify(live));

  // ── Nothing leaks: no path, no IP, no model name, no secret ──
  check("config body has no temp root path", res.text.indexOf(TMP) === -1);
  check("config body has no data dir path", res.text.indexOf(DATA_DIR) === -1);
  check("config body has no stdio script path", res.text.indexOf(STDIO_SCRIPT) === -1);
  check("config body has no secret token", res.text.indexOf(SECRET_TOKEN) === -1);
  check("config body has no real model name", res.text.indexOf(REAL_MODEL) === -1);
  check("config body has no key field", body.key === undefined);

  // ── The route is discoverable ──
  const root = await req("GET", "/", {});
  check("root lists GET /api/config/mcp", root.text.indexOf("GET /api/config/mcp") !== -1);

  await state.transport.close();
  try {
    server.close();
  } catch (_) {}
  canned.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed) process.exitCode = 1;
}

mainTest().catch((e) => {
  console.error("FATAL", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
