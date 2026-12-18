// Tests for Phase AH (GET /api/pusher-config, gap #88). Boots the real
// server on PORT 5050 with a fresh temp DATA_DIR and a canned
// provider, then proves the in-house pusher config end to end: the
// route is admin-only (401 without a key, 403 for a non-admin user),
// it returns the pusher's live describe() state (SSE endpoint
// /api/events, channel mission-barisal, the four event names, caps
// from the env SSOT, live subscriber count), and the body carries no
// Pusher.com key or cluster, no absolute server path, no provider or
// model name, and no secret. No provider key is set; the canned
// provider is keyless loopback.
//
// Run: node tests/test-phase-ah.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5172;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ah-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ah-data-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "phase-ah-model";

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

  const admin = state.auth.createUser({ name: "phaseah-admin", role: "admin" });
  check("test admin created", admin.ok);
  const adminKey = admin.apiKey;
  const plain = state.auth.createUser({ name: "phaseah-user", role: "user" });
  check("test non-admin created", plain.ok);

  // ── The pusher is wired at boot ──
  check("pusher wired at boot", !!state.pusher);
  const live = state.pusher.describe();
  check("pusher channel is mission-barisal", live.channel === "mission-barisal");
  check("pusher caps come from the env SSOT", live.maxSubscribers === 100 && live.maxQueue === 50);

  // ── Auth gate: admin-only ──
  // The old route answered the admin panel alone (panel token in
  // the old e2e check); its equivalent here is requireAdmin().
  const noAuth = await req("GET", "/api/pusher-config", {});
  check("pusher-config without key is 401", noAuth.status === 401);
  const badKey = await req("GET", "/api/pusher-config", { key: "zc_wrongkey" });
  check("pusher-config with a bad key is 401", badKey.status === 401);
  const nonAdmin = await req("GET", "/api/pusher-config", { key: plain.apiKey });
  check("pusher-config for a non-admin user is 403", nonAdmin.status === 403);
  let nonAdminBody = {};
  try {
    nonAdminBody = JSON.parse(nonAdmin.text);
  } catch (_) {}
  check("non-admin 403 names the reason", nonAdminBody.reason === "admin-role-required");

  // ── The config itself ──
  const res = await req("GET", "/api/pusher-config", { key: adminKey });
  check("pusher-config for admin is 200", res.status === 200);
  let body = {};
  try {
    body = JSON.parse(res.text);
  } catch (_) {}
  check("config ok", body.ok === true);
  check("config has generated_at", typeof body.generated_at === "string" && body.generated_at.length > 0);
  check("config enabled is true", body.enabled === true);
  check("config transport is in-house sse", body.transport === "sse");
  check("config endpoint is the SSE route", body.endpoint === "/api/events");
  check("config channel is mission-barisal", body.channel === "mission-barisal");
  check(
    "config lists the four pusher events",
    Array.isArray(body.events) &&
      body.events.length === 4 &&
      body.events.indexOf("mission-log") !== -1 &&
      body.events.indexOf("agent-status") !== -1 &&
      body.events.indexOf("mission-output") !== -1 &&
      body.events.indexOf("mission-done") !== -1,
  );
  check("config caps match the live pusher", body.maxSubscribers === 100 && body.maxQueue === 50 && body.keepAliveMs === 30000);
  check("config starts with no subscribers", body.subscribers === 0);
  check("config counters start at zero", body.delivered === 0 && body.dropped === 0 && body.eventsSent === 0);
  // Every field matches describe() exactly — the route reports the
  // live pusher, it does not keep its own copy of the config.
  const d2 = state.pusher.describe();
  check(
    "config matches describe()",
    body.channel === d2.channel &&
      body.maxSubscribers === d2.maxSubscribers &&
      body.maxQueue === d2.maxQueue &&
      body.keepAliveMs === d2.keepAliveMs &&
      body.subscribers === d2.subscribers &&
      body.delivered === d2.delivered &&
      body.dropped === d2.dropped &&
      body.eventsSent === d2.events,
  );

  // ── Nothing leaks: no Pusher.com key/cluster, no path, no model ──
  check("config carries no pusher key field", body.key === undefined);
  check("config carries no cluster field", body.cluster === undefined);
  check("config body has no cluster text", res.text.indexOf("cluster") === -1);
  check("config body has no pusher.com text", res.text.indexOf("pusher.com") === -1);
  check("config carries no temp root path", res.text.indexOf(TMP) === -1);
  check("config carries no data dir path", res.text.indexOf(DATA_DIR) === -1);
  check("config carries no real model name", res.text.indexOf(REAL_MODEL) === -1);

  // ── The route is discoverable ──
  const root = await req("GET", "/", {});
  check("root lists GET /api/pusher-config", root.text.indexOf("GET /api/pusher-config") !== -1);

  // ── Subscriber count is live, not a snapshot ──
  const client = await subscribeEvents(adminKey);
  check("subscribe answers 200", client.status === 200);
  check("first frame is the subscribed event", await waitFor(client, (f) => f.indexOf("event: subscribed") === 0, 5000));
  check("one subscriber registered", state.pusher.subscriberCount() === 1);
  const res2 = await req("GET", "/api/pusher-config", { key: adminKey });
  let body2 = {};
  try {
    body2 = JSON.parse(res2.text);
  } catch (_) {}
  check("config shows the live subscriber", body2.subscribers === 1);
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
  const res3 = await req("GET", "/api/pusher-config", { key: adminKey });
  let body3 = {};
  try {
    body3 = JSON.parse(res3.text);
  } catch (_) {}
  check("config shows zero subscribers again", body3.subscribers === 0);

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
