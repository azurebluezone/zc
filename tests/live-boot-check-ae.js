// Live-boot check for Phase AE: boot the real server on PORT 5050
// with a fresh temp DATA_DIR, prove /health is ok, the transport
// adapter is wired at boot (describe() shows tcp listening, ws with
// the origin gate, uds OFF by default with no socket file created),
// and a WS upgrade without auth is still 401 through the adapter.
// No provider key is set. Cleans up its temp dirs.
//
// Run: node tools/live-boot-check-ae.js
"use strict";

const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5171;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ae-boot-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "phase-ae-boot-model";

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.APP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ae-boot-root-"));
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
  const desc = state.transport.describe();
  console.log("describe tcp: listening=" + desc.listeners.tcp.listening + " port=" + desc.listeners.tcp.port);
  console.log("describe ws: paths=" + JSON.stringify(desc.listeners.ws.paths) + " originGate=" + desc.listeners.ws.originGate);
  console.log("describe uds: enabled=" + desc.listeners.uds.enabled + " listening=" + desc.listeners.uds.listening + " boundPath=" + desc.listeners.uds.boundPath);
  console.log("describe line: " + state.transport.describeLine());
  console.log("uds socket file exists: " + desc.listeners.uds.paths.some((p) => fs.existsSync(p)));

  // WS upgrade without auth must still be 401 through the adapter.
  const up = await new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port: TEST_PORT });
    let buffer = Buffer.alloc(0);
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    setTimeout(() => {
      try {
        socket.destroy();
      } catch (_) {}
      finish("timeout");
    }, 5000);
    socket.on("connect", () => {
      socket.write(
        "GET / HTTP/1.1\r\n" +
        "Host: 127.0.0.1:" + TEST_PORT + "\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
        "Sec-WebSocket-Version: 13\r\n\r\n",
      );
    });
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf("\r\n\r\n");
      if (end === -1) return;
      const status = buffer.subarray(0, end).toString("latin1").split("\r\n")[0];
      try {
        socket.destroy();
      } catch (_) {}
      finish(status);
    });
    socket.on("error", () => finish("error"));
    socket.on("close", () => {
      if (!done) finish("closed");
    });
  });
  console.log("ws upgrade without auth: " + up);

  await state.transport.close();
  try {
    server.close();
  } catch (_) {}
  canned.close();
  fs.rmSync(process.env.APP_ROOT, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  const ok =
    health.status === 200 && healthBody.ok === true &&
    !!state.transport &&
    desc.listeners.tcp.listening === true &&
    desc.listeners.uds.enabled === false &&
    desc.listeners.uds.listening === false &&
    String(up).indexOf("401") !== -1;
  console.log(ok ? "LIVE_BOOT_AE_OK" : "LIVE_BOOT_AE_FAILED");
  if (!ok) process.exitCode = 1;
}

mainCheck().catch((e) => {
  console.error("LIVE_BOOT_AE_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
