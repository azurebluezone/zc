// Tests for Phase AF (Pusher/SSE push, gap #72). Boots the real
// server on PORT 5050 with a fresh temp DATA_DIR and a canned
// provider, then proves the in-house pusher end to end: the pusher
// is wired at boot (channel mission-barisal, caps from env SSOT),
// GET /api/events needs auth (401 without a key, 400 for an unknown
// channel), an authenticated subscriber receives the mission events
// (mission-log, agent-status, mission-output, mission-done) when a
// real mission runs, a disconnected subscriber is unsubscribed, and
// no pushed frame ever carries the real model name. No provider key
// is set; the canned provider is keyless loopback.
//
// Run: node tests/test-phase-af.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5172;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-af-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-af-data-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "phase-af-model";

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
// UDS stays off (the default) — this phase is about the SSE push.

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
function subscribeEvents(key, channel) {
  return new Promise((resolve, reject) => {
    const client = { status: 0, frames: [], req: null, res: null };
    const q = channel ? "?channel=" + encodeURIComponent(channel) : "";
    const request = http.request(
      {
        host: "127.0.0.1",
        port: TEST_PORT,
        path: "/api/events" + q,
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

function eventNames(client) {
  return client.frames
    .map((f) => f.split("\n")[0])
    .filter((line) => line.indexOf("event: ") === 0)
    .map((line) => line.slice("event: ".length));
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

  const admin = state.auth.createUser({ name: "phaseaf-admin", role: "admin" });
  check("test admin created", admin.ok);
  const adminKey = admin.apiKey;

  // ── The pusher is wired at boot ──
  check("pusher wired at boot", !!state.pusher);
  const desc = state.pusher.describe();
  check("pusher channel is mission-barisal", desc.channel === "mission-barisal");
  check("pusher starts with no subscribers", desc.subscribers === 0);
  check("pusher maxSubscribers from env SSOT", desc.maxSubscribers === 100);
  check("pusher maxQueue from env SSOT", desc.maxQueue === 50);

  // ── Auth gate: no key, no stream ──
  const noAuth = await req("GET", "/api/events", {});
  check("events without key is 401", noAuth.status === 401);
  const badKey = await req("GET", "/api/events", { key: "zc_wrongkey" });
  check("events with a bad key is 401", badKey.status === 401);
  const badChannel = await req("GET", "/api/events?channel=nope", { key: adminKey });
  check("events with an unknown channel is 400", badChannel.status === 400);

  // ── A real mission pushes its progress to a subscriber ──
  const client = await subscribeEvents(adminKey);
  check("subscribe answers 200", client.status === 200);
  check("first frame is the subscribed event", await waitFor(client, (f) => f.indexOf("event: subscribed") === 0, 5000));
  check("one subscriber registered", state.pusher.subscriberCount() === 1);

  const mission = await req("POST", "/v1/mission", {
    key: adminKey,
    body: { input: "Say hello" },
  });
  check("mission runs", mission.status === 200);
  check("mission-done pushed", await waitFor(client, (f) => f.indexOf("event: mission-done") === 0, 15000));
  const names = eventNames(client);
  check("mission-log pushed", names.includes("mission-log"));
  check("agent-status pushed", names.includes("agent-status"));
  check("mission-output pushed", names.includes("mission-output"));
  check("mission-done pushed (event list)", names.includes("mission-done"));
  const doneFrame = client.frames.find((f) => f.indexOf("event: mission-done") === 0);
  const doneData = JSON.parse(doneFrame.split("data: ")[1]);
  check("mission-done payload carries stats", doneData.stats && doneData.stats.callsUsed > 0);
  const outputFrame = client.frames.find((f) => f.indexOf("event: mission-output") === 0);
  const outputData = JSON.parse(outputFrame.split("data: ")[1]);
  check("mission-output payload carries the final answer", typeof outputData.output === "string" && outputData.output.length > 0);
  check(
    "no pushed frame carries the real model name",
    !client.frames.some((f) => f.indexOf(REAL_MODEL) !== -1),
  );

  // ── Disconnect cleanup: the subscriber is gone, a new one still works ──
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

  const client2 = await subscribeEvents(adminKey);
  check("second subscribe answers 200", client2.status === 200);
  check("one subscriber registered again", state.pusher.subscriberCount() === 1);
  const mission2 = await req("POST", "/v1/mission", {
    key: adminKey,
    body: { input: "Say hello again" },
  });
  check("second mission runs", mission2.status === 200);
  check(
    "second subscriber still receives pushes",
    await waitFor(client2, (f) => f.indexOf("event: mission-done") === 0, 15000),
  );
  destroyClient(client2);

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
