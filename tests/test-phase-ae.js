// Tests for Phase AE (TransportAdapter, gap #68). Boots the real
// server on PORT 5050 with a fresh temp DATA_DIR, a canned provider,
// TRANSPORT_UDS_ENABLED=1 and a UDS path under the temp root, then
// proves the adapter end to end: HTTP and WS and SSE all go through
// it, an unauthenticated request is 401 on every transport, the WS
// upgrade origin gate refuses a bad Origin with 403 (and still needs
// auth after an allowed one), and the UDS socket serves the SAME
// routes under the SAME auth while MCP lines over UDS are refused
// with JSON-RPC -32601. Also proves the start.js fix end to end:
// --config-all from /tmp writes a udsPath under the checkout, not
// under /tmp. No provider key is set; the canned provider is
// keyless loopback.
//
// Run: node tests/test-phase-ae.js
"use strict";

const { execFileSync } = require("child_process");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5170;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ae-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ae-data-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "phase-ae-model";
const UDS_SOCK = path.join(TMP, "mcp.sock");
const ALLOWED_ORIGIN = "https://app.example.com";
const EVIL_ORIGIN = "https://evil.example.com";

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

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.APP_ROOT = TMP;
process.env.DATA_DIR = DATA_DIR;
process.env.DB_SQLITE_PATH = DB_PATH;
process.env.UDS = UDS_SOCK;
process.env.UDS_OPENAI = "0";
process.env.ZC_MODEL = REAL_MODEL;
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = REAL_MODEL;
process.env.GROQ_BASE = "http://127.0.0.1:9/v1";
process.env.GEMINI_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_CLOUD_BASE = "http://127.0.0.1:9";
process.env.CORS_ALLOWED_ORIGINS = ALLOWED_ORIGIN;
process.env.TRANSPORT_UDS_ENABLED = "1";

const { main, state } = require("../api");

async function req(method, route, opts) {
  const o = opts || {};
  const headers = { connection: "close" };
  if (o.origin) headers.origin = o.origin;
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

// Opens a raw socket, sends the upgrade, reads the HTTP status line.
function rawUpgrade(pathname, headers) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port: TEST_PORT });
    let buffer = Buffer.alloc(0);
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        socket.destroy();
      } catch (_) {}
      finish({ socket, status: "timeout", rest: buffer });
    }, 5000);
    socket.on("connect", () => {
      const extra = headers
        ? Object.keys(headers).map((k) => k + ": " + headers[k] + "\r\n").join("")
        : "";
      socket.write(
        "GET " + pathname + " HTTP/1.1\r\n" +
        "Host: 127.0.0.1:" + TEST_PORT + "\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
        "Sec-WebSocket-Version: 13\r\n" + extra + "\r\n",
      );
    });
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf("\r\n\r\n");
      if (end === -1) return;
      clearTimeout(timer);
      const head = buffer.subarray(0, end).toString("latin1");
      finish({ socket, status: head.split("\r\n")[0], rest: buffer.subarray(end + 4) });
    });
    socket.on("error", () => {
      clearTimeout(timer);
      finish({ socket, status: "error", rest: buffer });
    });
    socket.on("close", () => {
      if (!done) {
        clearTimeout(timer);
        finish({ socket, status: "closed", rest: buffer });
      }
    });
  });
}

function udsReq(pathname, headers) {
  return new Promise((resolve, reject) => {
    // connection: close — otherwise the agent's keep-alive socket
    // stays open and the registry counts below go racy (a 5s idle
    // timeout firing mid-check looks like a missing connection).
    const req = http.request(
      { socketPath: UDS_SOCK, path: pathname, method: "GET", headers: { connection: "close", ...(headers || {}) } },
      (res) => {
        let body = "";
        res.on("data", (c) => {
          body += c;
        });
        res.on("end", () => resolve({ status: res.statusCode, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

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
    if (req.method === "POST" && req.url === "/v1/chat/completions" && body.stream === true) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const frame = (delta, finish) => "data: " + JSON.stringify({
        id: "chatcmpl-canned", object: "chat.completion.chunk", created: 0, model: REAL_MODEL,
        choices: [{ index: 0, delta, finish_reason: finish }],
      }) + "\n\n";
      res.write(frame({ content: "hello" }, null));
      res.write(frame({}, "stop"));
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      return send(200, {
        id: "chatcmpl-canned", object: "chat.completion", created: 0, model: REAL_MODEL,
        choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" } ],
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
    } catch (_) { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function mainTest() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();
  check("gateway boots", await waitHealth(30000));

  const admin = state.auth.createUser({ name: "phaseae-admin", role: "admin" });
  check("test admin created", admin.ok);
  const adminKey = admin.apiKey;

  // ── The adapter exists and describes the transports ──
  check("transport adapter wired at boot", !!state.transport);
  const desc = state.transport.describe();
  check("describe tcp listening", desc.listeners.tcp.listening === true);
  check("describe tcp port", desc.listeners.tcp.port === TEST_PORT);
  check("describe ws paths", JSON.stringify(desc.listeners.ws.paths) === JSON.stringify(["/", "/ws"]));
  check("describe ws origin gate on", desc.listeners.ws.originGate === true);
  check("describe ws auth first", desc.listeners.ws.authFirst === true);
  check("describe uds enabled", desc.listeners.uds.enabled === true);
  check("describe uds listening", desc.listeners.uds.listening === true);
  check("describe uds bound path", desc.listeners.uds.boundPath === UDS_SOCK);
  check("describe uds first candidate is the env path", desc.listeners.uds.paths[0] === UDS_SOCK);
  check("describe http is the single handler", desc.modes.http.handler === "single");
  check("describe sse is an http mode", desc.modes.sse.mode === "http-response");

  // ── HTTP through the adapter ──
  const health = await req("GET", "/health", {});
  check("tcp /health is 200", health.status === 200);
  const noAuth = await req("GET", "/api/version", {});
  check("tcp without key is 401", noAuth.status === 401);
  const withAuth = await req("GET", "/api/version", { key: adminKey });
  check("tcp with key is 200", withAuth.status === 200);

  // ── WS upgrade through the adapter: origin gate, then auth ──
  const upNoAuth = await rawUpgrade("/", null);
  check("ws upgrade without auth -> 401", upNoAuth.status.indexOf("401") !== -1);
  upNoAuth.socket.destroy();
  const upBadKey = await rawUpgrade("/", { "x-api-key": "zc_wrongkey" });
  check("ws upgrade with a bad key -> 401", upBadKey.status.indexOf("401") !== -1);
  upBadKey.socket.destroy();
  const upOk = await rawUpgrade("/", { "x-api-key": adminKey });
  check("ws upgrade with key, no origin -> 101", upOk.status.indexOf("101") !== -1);
  upOk.socket.destroy();
  const upAllowed = await rawUpgrade("/", { "x-api-key": adminKey, Origin: ALLOWED_ORIGIN });
  check("ws upgrade with key + allowed origin -> 101", upAllowed.status.indexOf("101") !== -1);
  upAllowed.socket.destroy();
  const upEvil = await rawUpgrade("/", { "x-api-key": adminKey, Origin: EVIL_ORIGIN });
  check("ws upgrade with key + refused origin -> 403", upEvil.status.indexOf("403") !== -1);
  upEvil.socket.destroy();
  const upEvilNoAuth = await rawUpgrade("/", { Origin: EVIL_ORIGIN });
  check("ws upgrade refused origin without auth -> 403 (gate before auth)", upEvilNoAuth.status.indexOf("403") !== -1);
  upEvilNoAuth.socket.destroy();

  // ── SSE through the adapter ──
  const stream = await req("POST", "/v1/chat/completions", {
    key: adminKey,
    body: { messages: [{ role: "user", content: "Say hello" }], stream: true },
  });
  check("sse is 200", stream.status === 200);
  check("sse ends with [DONE]", stream.text.includes("[DONE]"));

  // ── UDS socket serves the SAME routes under the SAME auth ──
  check("uds socket file exists", fs.existsSync(UDS_SOCK) === true);
  const udsHealth = await udsReq("/health");
  check("uds /health is 200 (same routes)", udsHealth.status === 200);
  const udsNoAuth = await udsReq("/api/version");
  check("uds without key is 401 (same auth)", udsNoAuth.status === 401);
  const udsAuth = await udsReq("/api/version", { "x-api-key": adminKey });
  check("uds with key is 200", udsAuth.status === 200);

  // ── MCP lines over UDS are refused, explicitly ──
  const mcpLine = await new Promise((resolve, reject) => {
    const sock = net.createConnection({ path: UDS_SOCK });
    let buf = "";
    sock.on("data", (c) => {
      buf += c.toString("utf8");
      if (buf.indexOf("\n") !== -1) {
        sock.destroy();
        resolve(buf);
      }
    });
    sock.on("error", reject);
    sock.write(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "initialize", params: {} }) + "\n");
  });
  let mcpParsed = null;
  try {
    mcpParsed = JSON.parse(mcpLine.trim());
  } catch (_) {}
  check("uds MCP line refused with -32601", mcpParsed && mcpParsed.error && mcpParsed.error.code === -32601);
  check("uds MCP refusal names the reason", mcpParsed && mcpParsed.error && mcpParsed.error.message === "mcp-over-uds-not-enabled");

  // ── Connection registry: live sockets are listed, closed ones drop ──
  // (Every earlier socket is closed by now — fetch and udsReq both send
  // connection: close, upgrade sockets are destroyed — so the count
  // starts at 0 and the checks below are exact, not relative.)
  await sleep(100);
  check("registry starts empty (no leaked sockets)", state.transport.connectionCount() === 0);
  const before = state.transport.connectionCount();
  const live = net.createConnection({ host: "127.0.0.1", port: TEST_PORT });
  await new Promise((resolve) => live.once("connect", resolve));
  await sleep(50);
  check("registry lists the live tcp socket", state.transport.connectionCount() === before + 1);
  check("registry entry type is tcp", state.transport.listConnections().some((c) => c.type === "tcp"));
  live.destroy();
  await sleep(50);
  check("registry drops the closed socket", state.transport.connectionCount() === before);

  // ── start.js fix end to end: --config-all from /tmp writes a
  // udsPath under the checkout, never under /tmp. Two runs: once
  // with a relative UDS_1 (the resolver branch) and once with every
  // UDS key scrubbed (the fallback branch). Both must land on the
  // canonical default under the checkout.
  const REPO_ROOT = path.join(__dirname, "..");
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ae-home-"));
  const scrubbedEnv = { ...process.env, HOME: fakeHome };
  for (const k of Object.keys(scrubbedEnv)) {
    if (k === "UDS" || k === "UDS_PATH" || k === "UDS_PATHS" || /^UDS(_PATH)?_\d+$/.test(k)) delete scrubbedEnv[k];
  }
  execFileSync("node", [path.join(REPO_ROOT, "start.js"), "--config-all", "-c"], {
    cwd: "/tmp",
    env: { ...scrubbedEnv, UDS_1: "data/run/mcp.sock" },
    stdio: "pipe",
    timeout: 30000,
  });
  const writtenRel = JSON.parse(fs.readFileSync(path.join(fakeHome, ".zombiecoder", "config.json"), "utf8"));
  check("config-all relative UDS_1 from /tmp resolves under the checkout", writtenRel.udsPath === path.join(REPO_ROOT, "data", "run", "mcp.sock"));
  execFileSync("node", [path.join(REPO_ROOT, "start.js"), "--config-all", "-c"], {
    cwd: "/tmp",
    env: scrubbedEnv,
    stdio: "pipe",
    timeout: 30000,
  });
  const writtenFallback = JSON.parse(fs.readFileSync(path.join(fakeHome, ".zombiecoder", "config.json"), "utf8"));
  check("config-all with no UDS keys falls back under the checkout", writtenFallback.udsPath === path.join(REPO_ROOT, "data", "run", "mcp.sock"));
  fs.rmSync(fakeHome, { recursive: true, force: true });

  await state.transport.close();
  try {
    server.close();
  } catch (_) {}
  canned.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed > 0) {
    console.log("TEST_PHASE_AE_FAILED");
    process.exitCode = 1;
  } else {
    console.log("TEST_PHASE_AE_OK");
  }
}

mainTest().catch((e) => {
  console.error("TEST_PHASE_AE_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
