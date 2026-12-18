// Tests for Phase AG (GET /api/transports, gap #79). Boots the real
// server on PORT 5050 with a fresh temp DATA_DIR and a canned
// provider, then proves the transport inventory end to end: the
// route is admin-only (401 without a key, 403 for a non-admin user),
// it returns the adapter's live describePublic() state (TCP
// listening on the env port, WS paths + origin gate, UDS off) plus
// the pusher's describe() (channel mission-barisal, live subscriber
// count), and the body carries no absolute server path, no provider
// or model name, and no secret. No provider key is set; the canned
// provider is keyless loopback.
//
// Run: node tests/test-phase-ag.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5172;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ag-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ag-data-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "phase-ag-model";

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
process.env.UDS_OPENAI = "0";
process.env.ZC_MODEL = REAL_MODEL;
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = REAL_MODEL;
process.env.GROQ_BASE = "http://127.0.0.1:9/v1";
process.env.GEMINI_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_CLOUD_BASE = "http://127.0.0.1:9";
// UDS stays off (the default) — the inventory must say so, and no
// socket file may appear.

const { main, state } = require("../api");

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

// Opens GET /api/events and collects SSE frames as they arrive.
// The stream stays open until client.destroy() is called.
function subscribeEvents(key) {
  return new Promise((resolve, reject) => {
    const client = { status: 0, frames: [], req: null, res: null };
    const request = http.request(
      {
        host: "127.0.0.1",
        port: TEST_PORT,
        path: "/api/events",
        method: "GET",
        headers: key ? { "x-api-key": key } : {},
      },
      (res) => {
        client.status = res.statusCode;
        client.res = res;
        let buf = "";
        res.on("data", (c) => {
          buf += c.toString("utf8");
          let idx;
          while ((idx = buf.indexOf("\n\n")) !== -1) {
            client.frames.push(buf.slice(0, idx));
            buf = buf.slice(idx + 2);
          }
        });
        resolve(client);
      },
    );
    client.req = request;
    request.on("error", reject);
    request.end();
  });
}

function destroyClient(client) {
  try {
    if (client.res) client.res.destroy();
  } catch (_) {}
  try {
    if (client.req) client.req.destroy();
  } catch (_) {}
}

async function waitFor(client, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (client.frames.some(predicate)) return true;
    await sleep(100);
  }
  return false;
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

  const admin = state.auth.createUser({ name: "phaseag-admin", role: "admin" });
  check("test admin created", admin.ok);
  const adminKey = admin.apiKey;
  const plain = state.auth.createUser({ name: "phaseag-user", role: "user" });
  check("test non-admin created", plain.ok);

  // ── The adapter is wired at boot ──
  check("transport wired at boot", !!state.transport);
  const pub = state.transport.describePublic();
  check("adapter tcp listening on the env port", pub.listeners.tcp.listening === true && pub.listeners.tcp.port === TEST_PORT);
  check("adapter uds off at boot", pub.listeners.uds.enabled === false && pub.listeners.uds.listening === false);
  check("pusher wired at boot", !!state.pusher);

  // ── Auth gate: admin-only ──
  const noAuth = await req("GET", "/api/transports", {});
  check("transports without key is 401", noAuth.status === 401);
  const badKey = await req("GET", "/api/transports", { key: "zc_wrongkey" });
  check("transports with a bad key is 401", badKey.status === 401);
  const nonAdmin = await req("GET", "/api/transports", { key: plain.apiKey });
  check("transports for a non-admin user is 403", nonAdmin.status === 403);
  let nonAdminBody = {};
  try {
    nonAdminBody = JSON.parse(nonAdmin.text);
  } catch (_) {}
  check("non-admin 403 names the reason", nonAdminBody.reason === "admin-role-required");

  // ── The inventory itself ──
  const res = await req("GET", "/api/transports", { key: adminKey });
  check("transports for admin is 200", res.status === 200);
  let body = {};
  try {
    body = JSON.parse(res.text);
  } catch (_) {}
  check("inventory ok", body.ok === true);
  check("inventory has generated_at", typeof body.generated_at === "string" && body.generated_at.length > 0);
  check("tcp listener live on the env port", body.transports && body.transports.listeners.tcp.listening === true && body.transports.listeners.tcp.port === TEST_PORT);
  check("tcp host is loopback", body.transports && body.transports.listeners.tcp.host === "127.0.0.1");
  check("ws lists its paths", body.transports && Array.isArray(body.transports.listeners.ws.paths) && body.transports.listeners.ws.paths.indexOf("/ws") !== -1);
  check("ws origin gate + auth first", body.transports && body.transports.listeners.ws.originGate === true && body.transports.listeners.ws.authFirst === true);
  check("uds off in the inventory", body.transports && body.transports.listeners.uds.enabled === false && body.transports.listeners.uds.listening === false);
  check("uds carries no path", body.transports && body.transports.listeners.uds.paths === undefined && body.transports.listeners.uds.boundPath === undefined);
  check("modes list http + sse", body.transports && body.transports.modes.http.handler === "single" && body.transports.modes.sse.mode === "http-response");
  const conns = body.transports && body.transports.connections;
  check("connection counts sum to the total", !!conns && conns.total === conns.byType.tcp + conns.byType.ws + conns.byType.uds);
  check("pusher channel is mission-barisal", body.pusher && body.pusher.channel === "mission-barisal");
  check("pusher starts with no subscribers", body.pusher && body.pusher.subscribers === 0);
  // (Connections move between two reads — the admin's own request
  // socket opens and closes — so the live part is compared by
  // shape above; listeners and modes must match exactly.)
  const live = state.transport.describePublic();
  check("inventory listeners match describePublic()", JSON.stringify(body.transports.listeners) === JSON.stringify(live.listeners));
  check("inventory modes match describePublic()", JSON.stringify(body.transports.modes) === JSON.stringify(live.modes));

  // ── Nothing leaks: no absolute path, no real model name ──
  check("inventory carries no temp root path", res.text.indexOf(TMP) === -1);
  check("inventory carries no data dir path", res.text.indexOf(DATA_DIR) === -1);
  check("inventory carries no real model name", res.text.indexOf(REAL_MODEL) === -1);
  check("inventory has no providers block", res.text.indexOf('"providers"') === -1);

  // ── The route is discoverable ──
  const root = await req("GET", "/", {});
  check("root lists GET /api/transports", root.text.indexOf("GET /api/transports") !== -1);

  // ── Pusher subscriber count is live, not a snapshot ──
  const client = await subscribeEvents(adminKey);
  check("subscribe answers 200", client.status === 200);
  check("first frame is the subscribed event", await waitFor(client, (f) => f.indexOf("event: subscribed") === 0, 5000));
  check("one subscriber registered", state.pusher.subscriberCount() === 1);
  const res2 = await req("GET", "/api/transports", { key: adminKey });
  let body2 = {};
  try {
    body2 = JSON.parse(res2.text);
  } catch (_) {}
  check("inventory shows the live subscriber", body2.pusher && body2.pusher.subscribers === 1);
  destroyClient(client);
  let gone = false;
  for (let i = 0; i < 20; i += 1) {
    await sleep(100);
    if (state.pusher.subscriberCount() === 0) {
      gone = true;
      break;
    }
  }
  check("disconnected subscriber is unsubscribed", gone);
  const res3 = await req("GET", "/api/transports", { key: adminKey });
  let body3 = {};
  try {
    body3 = JSON.parse(res3.text);
  } catch (_) {}
  check("inventory shows zero subscribers again", body3.pusher && body3.pusher.subscribers === 0);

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
