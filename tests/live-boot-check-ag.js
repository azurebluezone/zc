// Live-boot check for Phase AG: boot the real server on PORT 5050
// with a fresh temp DATA_DIR, prove /health is ok, the transport
// adapter is wired at boot (TCP listening on 5050, UDS off), and
// GET /api/transports without auth is 401 and for a non-admin user
// is 403, while an admin gets the live inventory with no absolute
// path in it. No provider key is set. Cleans up its temp dirs.
//
// Run: node tools/live-boot-check-ag.js
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5173;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ag-boot-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "phase-ag-boot-model";
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ag-boot-root-"));

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.APP_ROOT = TMP;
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
  console.log("transport wired at boot: " + !!state.transport);
  const pub = state.transport ? state.transport.describePublic() : null;
  if (pub) {
    console.log("tcp listening: " + pub.listeners.tcp.listening + " port: " + pub.listeners.tcp.port);
    console.log("uds enabled: " + pub.listeners.uds.enabled + " listening: " + pub.listeners.uds.listening);
  }

  const noAuth = await fetch("http://127.0.0.1:" + TEST_PORT + "/api/transports", { headers: { connection: "close" } });
  console.log("transports without auth: " + noAuth.status);
  await noAuth.text().catch(() => {});

  const admin = state.auth.createUser({ name: "phaseag-boot-admin", role: "admin" });
  const plain = state.auth.createUser({ name: "phaseag-boot-user", role: "user" });
  const nonAdmin = await fetch("http://127.0.0.1:" + TEST_PORT + "/api/transports", {
    headers: { connection: "close", "x-api-key": plain.apiKey },
  });
  console.log("transports for non-admin: " + nonAdmin.status);
  await nonAdmin.text().catch(() => {});

  const inv = await fetch("http://127.0.0.1:" + TEST_PORT + "/api/transports", {
    headers: { connection: "close", "x-api-key": admin.apiKey },
  });
  const invText = await inv.text();
  let invBody = {};
  try {
    invBody = JSON.parse(invText);
  } catch (_) {}
  console.log("transports for admin: " + inv.status);
  console.log("inventory tcp listening: " + (invBody.transports && invBody.transports.listeners.tcp.listening));
  console.log("inventory pusher channel: " + (invBody.pusher && invBody.pusher.channel));
  console.log("inventory leaks tmp path: " + (invText.indexOf(TMP) !== -1));
  console.log("inventory leaks data dir: " + (invText.indexOf(DATA_DIR) !== -1));
  console.log("inventory leaks model name: " + (invText.indexOf(REAL_MODEL) !== -1));

  await state.transport.close();
  try {
    server.close();
  } catch (_) {}
  canned.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  const ok =
    health.status === 200 && healthBody.ok === true &&
    !!state.transport &&
    pub.listeners.tcp.listening === true && pub.listeners.tcp.port === TEST_PORT &&
    pub.listeners.uds.enabled === false && pub.listeners.uds.listening === false &&
    noAuth.status === 401 &&
    nonAdmin.status === 403 &&
    inv.status === 200 && invBody.ok === true &&
    invBody.transports.listeners.tcp.listening === true &&
    invBody.pusher && invBody.pusher.channel === "mission-barisal" &&
    invText.indexOf(TMP) === -1 && invText.indexOf(DATA_DIR) === -1 &&
    invText.indexOf(REAL_MODEL) === -1;
  console.log(ok ? "LIVE_BOOT_AG_OK" : "LIVE_BOOT_AG_FAILED");
  if (!ok) process.exitCode = 1;
}

mainCheck().catch((e) => {
  console.error("LIVE_BOOT_AG_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
