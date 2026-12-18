// Live-boot check for Phase AF: boot the real server on PORT 5050
// with a fresh temp DATA_DIR, prove /health is ok, the pusher is
// wired at boot (channel mission-barisal, zero subscribers, caps from
// env SSOT), and GET /api/events without auth is 401. No provider
// key is set. Cleans up its temp dirs.
//
// Run: node tools/live-boot-check-af.js
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5173;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-af-boot-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "phase-af-boot-model";

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.APP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-af-boot-root-"));
process.env.DATA_DIR = DATA_DIR;
process.env.DB_SQLITE_PATH = DB_PATH;
process.env.ZC_MODEL = REAL_MODEL;
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = REAL_MODEL;
process.env.GROQ_BASE = "http://127.0.0.1:9/v1";
process.env.GEMINI_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_CLOUD_BASE = "http://127.0.0.1:9";
// TRANSPORT_UDS_ENABLED is deliberately NOT set: the default must
// be off, and no socket file may appear.
delete process.env.TRANSPORT_UDS_ENABLED;

const { main, state } = require("../api");

const canned = httpCreateServer();

function httpCreateServer() {
  const http = require("http");
  return http.createServer((req, res) => {
    const text = JSON.stringify({ object: "list", data: [{ id: REAL_MODEL, object: "model" }] });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
    res.end(text);
  });
}

async function mainCheck() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();

  const health = await fetch("http://127.0.0.1:" + TEST_PORT + "/health", { headers: { connection: "close" } });
  const healthBody = await health.json().catch(() => ({}));
  console.log("health: " + health.status + " ok=" + (healthBody && healthBody.ok));
  console.log("pusher wired at boot: " + !!state.pusher);
  const desc = state.pusher ? state.pusher.describe() : null;
  if (desc) {
    console.log("pusher channel: " + desc.channel);
    console.log("pusher subscribers: " + desc.subscribers);
    console.log("pusher maxSubscribers: " + desc.maxSubscribers + " maxQueue: " + desc.maxQueue);
  }

  const events = await fetch("http://127.0.0.1:" + TEST_PORT + "/api/events", { headers: { connection: "close" } });
  console.log("events without auth: " + events.status);
  await events.text().catch(() => {});

  await state.transport.close();
  try {
    server.close();
  } catch (_) {}
  canned.close();
  fs.rmSync(process.env.APP_ROOT, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  const ok =
    health.status === 200 && healthBody.ok === true &&
    !!state.pusher &&
    desc.channel === "mission-barisal" &&
    desc.subscribers === 0 &&
    desc.maxSubscribers === 100 &&
    desc.maxQueue === 50 &&
    events.status === 401;
  console.log(ok ? "LIVE_BOOT_AF_OK" : "LIVE_BOOT_AF_FAILED");
  if (!ok) process.exitCode = 1;
}

mainCheck().catch((e) => {
  console.error("LIVE_BOOT_AF_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
