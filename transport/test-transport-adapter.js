// Unit tests for the transport adapter (Phase AE, P2 gap #68).
// No gateway boot here: the adapter is tested against a fake HTTP
// handler and a fake WS upgrade handler, plus one real HTTP server
// on an ephemeral port for the TCP registry and one real UDS socket
// for the UDS bind. The fake handler mimics the real gate shape
// (public /health, everything else needs x-api-key) to prove the
// SAME handler runs over TCP and over UDS.
//
// Run: node transport/test-transport-adapter.js
"use strict";

const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");

const { createTransportAdapter, parseUdsEnabled, TRANSPORTS } = require("./transport-adapter");
const { createCors } = require("../modules/cors/cors");

const TEST_PORT = 5170;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ae-unit-"));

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

// Fake handler: public /health, everything else needs x-api-key.
// The point is the SAME function serves TCP and UDS.
function fakeHandler(req, res) {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/health") {
    const body = JSON.stringify({ ok: true });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
    return;
  }
  if (!req.headers["x-api-key"]) {
    const body = JSON.stringify({ error: "unauthorized" });
    res.writeHead(401, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
    return;
  }
  const body = JSON.stringify({ ok: true, path: url.pathname });
  res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function fakeWsHandlerFactory(calls) {
  return (req, socket, head) => {
    calls.push({ url: req.url, origin: req.headers.origin || "" });
    try {
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    } catch (_) {}
  };
}

function fakeSocket() {
  const writes = [];
  return {
    writes,
    destroyed: false,
    write(chunk) {
      writes.push(String(chunk));
      return true;
    },
    destroy() {
      this.destroyed = true;
    },
    once() {},
    on() {},
  };
}

function fakeReq(origin) {
  return { url: "/ws", headers: origin === undefined ? {} : { origin }, socket: { remoteAddress: "127.0.0.1" } };
}

async function mainTest() {
  const cors = createCors({ allowedOrigins: "https://app.example.com", appUrl: "" });

  // ── parseUdsEnabled: only an explicit yes enables ──
  check("parse 1 -> true", parseUdsEnabled("1") === true);
  check("parse true -> true", parseUdsEnabled("true") === true);
  check("parse TRUE -> true", parseUdsEnabled("TRUE") === true);
  check("parse yes -> true", parseUdsEnabled("yes") === true);
  check("parse on -> true", parseUdsEnabled("on") === true);
  check("parse 0 -> false", parseUdsEnabled("0") === false);
  check("parse empty -> false", parseUdsEnabled("") === false);
  check("parse undefined -> false", parseUdsEnabled(undefined) === false);
  check("parse false -> false", parseUdsEnabled("false") === false);
  check("parse garbage -> false", parseUdsEnabled("maybe") === false);

  // ── The five transport names ──
  check("TRANSPORTS has all five", ["http", "tcp", "ws", "sse", "uds"].every((t) => TRANSPORTS.indexOf(t) !== -1));
  check("TRANSPORTS frozen", Object.isFrozen(TRANSPORTS));

  // ── Constructor validation: fail-closed ──
  let threw = false;
  try {
    createTransportAdapter({});
  } catch (_) {
    threw = true;
  }
  check("no cors throws", threw === true);
  threw = false;
  try {
    createTransportAdapter({ cors: { getCorsOrigin: () => "" } });
  } catch (_) {
    threw = true;
  }
  check("cors without logRefused throws", threw === true);

  const adapter = createTransportAdapter({ cors, udsPaths: [], udsEnabled: "" });
  check("uds off by default", adapter.udsEnabled === false);
  check("udsPaths empty", adapter.udsPaths.length === 0);
  check("not listening before listen", adapter.listening === false);

  // ── attach validation ──
  threw = false;
  try {
    adapter.attach(null, { httpHandler: fakeHandler, wsUpgradeHandler: () => {} });
  } catch (_) {
    threw = true;
  }
  check("attach without server throws", threw === true);
  threw = false;
  try {
    adapter.attach(http.createServer(), { wsUpgradeHandler: () => {} });
  } catch (_) {
    threw = true;
  }
  check("attach without httpHandler throws", threw === true);
  threw = false;
  try {
    adapter.attach(http.createServer(), { httpHandler: fakeHandler });
  } catch (_) {
    threw = true;
  }
  check("attach without wsUpgradeHandler throws", threw === true);
  threw = false;
  try {
    adapter.handleUpgrade(fakeReq(), fakeSocket(), Buffer.alloc(0));
  } catch (_) {
    threw = true;
  }
  check("handleUpgrade before attach throws", threw === true);
  let listenThrew = false;
  try {
    await adapter.listen(http.createServer(), { host: "127.0.0.1", port: TEST_PORT });
  } catch (_) {
    listenThrew = true;
  }
  check("listen before attach throws", listenThrew === true);

  // ── WS upgrade origin gate (unit, fake socket) ──
  const wsCalls = [];
  const server = http.createServer(fakeHandler);
  adapter.attach(server, { httpHandler: fakeHandler, wsUpgradeHandler: fakeWsHandlerFactory(wsCalls) });

  const warned = [];
  const realWarn = console.warn;
  console.warn = (...args) => {
    warned.push(args.join(" "));
  };
  try {
    const s1 = fakeSocket();
    check("upgrade no origin delegates", adapter.handleUpgrade(fakeReq(undefined), s1, Buffer.alloc(0)) === true);
    check("upgrade no origin reaches ws handler", wsCalls.length === 1);
    check("upgrade no origin does not destroy", s1.destroyed === false);

    const s2 = fakeSocket();
    check("upgrade allowed origin delegates", adapter.handleUpgrade(fakeReq("https://app.example.com"), s2, Buffer.alloc(0)) === true);
    check("upgrade allowed origin reaches ws handler", wsCalls.length === 2);

    const s3 = fakeSocket();
    check("upgrade refused origin returns false", adapter.handleUpgrade(fakeReq("https://evil.example.com"), s3, Buffer.alloc(0)) === false);
    check("upgrade refused origin writes 403", s3.writes.join("").indexOf("403 Forbidden") !== -1);
    check("upgrade refused origin destroys socket", s3.destroyed === true);
    check("upgrade refused origin never reaches ws handler", wsCalls.length === 2);
    check("upgrade refused origin logs server-side", warned.some((w) => w.indexOf("ORIGIN_GATE_DENIED") !== -1));

    const s4 = fakeSocket();
    check("upgrade malformed origin refused", adapter.handleUpgrade(fakeReq("not-a-url"), s4, Buffer.alloc(0)) === false);
    check("upgrade malformed origin destroys socket", s4.destroyed === true);
    check("upgrade malformed origin never reaches ws handler", wsCalls.length === 2);
  } finally {
    console.warn = realWarn;
  }

  // ── describe(): listeners + modes, uds off ──
  const d0 = adapter.describe();
  check("describe lists tcp listener", d0.listeners.tcp !== undefined);
  check("describe lists ws listener", d0.listeners.ws.originGate === true && d0.listeners.ws.authFirst === true);
  check("describe lists uds disabled", d0.listeners.uds.enabled === false && d0.listeners.uds.listening === false);
  check("describe lists http mode", d0.modes.http.handler === "single");
  check("describe lists sse as http mode", d0.modes.sse.mode === "http-response");
  check("describeLine says uds off", adapter.describeLine().indexOf("uds off") !== -1);

  // ── describePublic() (Phase AG, #79): the safe projection ──
  const p0 = adapter.describePublic();
  check("describePublic lists tcp listener", p0.listeners.tcp.listening === false && p0.listeners.tcp.port === 0);
  check("describePublic lists ws gate", p0.listeners.ws.originGate === true && p0.listeners.ws.authFirst === true);
  check("describePublic uds off, no paths", p0.listeners.uds.enabled === false && p0.listeners.uds.listening === false && p0.listeners.uds.paths === undefined && p0.listeners.uds.boundPath === undefined);
  check("describePublic lists modes", p0.modes.http.handler === "single" && p0.modes.sse.mode === "http-response");
  check("describePublic connections sum to the total", p0.connections.total === p0.connections.byType.tcp + p0.connections.byType.ws + p0.connections.byType.uds && p0.connections.byType.tcp === 0 && p0.connections.byType.uds === 0);

  // ── TCP listen + connection registry ──
  const bound = await adapter.listen(server, { host: "127.0.0.1", port: TEST_PORT });
  check("listen returns tcp bound", bound.tcp.host === "127.0.0.1" && bound.tcp.port === TEST_PORT);
  check("listen returns uds null when off", bound.uds === null);
  check("listening after listen", adapter.listening === true);
  check("describe tcp listening", adapter.describe().listeners.tcp.listening === true);

  const health = await fetch("http://127.0.0.1:" + TEST_PORT + "/health", { headers: { connection: "close" } });
  check("tcp /health is 200", health.status === 200);
  await health.text();
  await sleep(50);
  const beforeRaw = adapter.connectionCount();

  const raw = net.createConnection({ host: "127.0.0.1", port: TEST_PORT });
  await new Promise((resolve) => raw.once("connect", resolve));
  await sleep(50);
  const conns = adapter.listConnections();
  check("registry has the open tcp socket", adapter.connectionCount() === beforeRaw + 1);
  check("registry entry type is tcp", conns.some((c) => c.type === "tcp"));
  raw.destroy();
  await sleep(50);
  check("registry drops the closed socket", adapter.connectionCount() === beforeRaw);

  const pBeforeLive = adapter.describePublic();
  const raw2 = net.createConnection({ host: "127.0.0.1", port: TEST_PORT });
  await new Promise((resolve) => raw2.once("connect", resolve));
  await sleep(50);
  const pLive = adapter.describePublic();
  check("describePublic tcp listening with port", pLive.listeners.tcp.listening === true && pLive.listeners.tcp.port === TEST_PORT);
  check("describePublic counts the live tcp socket", pLive.connections.total === pBeforeLive.connections.total + 1 && pLive.connections.byType.tcp === pBeforeLive.connections.byType.tcp + 1);
  raw2.destroy();
  await sleep(50);

  // ── UDS disabled: no socket file is created ──
  const udsPathOff = path.join(TMP, "off.sock");
  const offAdapter = createTransportAdapter({
    cors,
    udsPaths: [udsPathOff],
    udsEnabled: "0",
  });
  const offServer = http.createServer(fakeHandler);
  offAdapter.attach(offServer, { httpHandler: fakeHandler, wsUpgradeHandler: fakeWsHandlerFactory([]) });
  const offBound = await offAdapter.listen(offServer, { host: "127.0.0.1", port: TEST_PORT + 1 });
  check("uds-off listen returns uds null", offBound.uds === null);
  check("uds-off creates no socket file", fs.existsSync(udsPathOff) === false);
  await offAdapter.close();

  // ── UDS enabled: same handler, same auth, MCP lines refused ──
  const udsPath = path.join(TMP, "on.sock");
  const onAdapter = createTransportAdapter({
    cors,
    udsPaths: [udsPath],
    udsEnabled: "1",
  });
  const onServer = http.createServer(fakeHandler);
  onAdapter.attach(onServer, { httpHandler: fakeHandler, wsUpgradeHandler: fakeWsHandlerFactory([]) });
  const onBound = await onAdapter.listen(onServer, { host: "127.0.0.1", port: TEST_PORT + 2 });
  check("uds-on listen returns bound path", onBound.uds === udsPath);
  check("uds-on socket file exists", fs.existsSync(udsPath) === true);
  check("uds-on describe boundPath", onAdapter.describe().listeners.uds.boundPath === udsPath);
  const pOn = onAdapter.describePublic();
  check("describePublic uds-on enabled+listening", pOn.listeners.uds.enabled === true && pOn.listeners.uds.listening === true);
  check("describePublic never leaks the socket path", JSON.stringify(pOn).indexOf(udsPath) === -1);
  check("describePublic never leaks the temp dir", JSON.stringify(pOn).indexOf(TMP) === -1);
  check("uds-on describeLine names uds", onAdapter.describeLine().indexOf("uds (1 candidate path)") !== -1);

  function udsReq(pathname, headers) {
    return new Promise((resolve, reject) => {
      const req = http.request({ socketPath: udsPath, path: pathname, method: "GET", headers: headers || {} }, (res) => {
        let body = "";
        res.on("data", (c) => {
          body += c;
        });
        res.on("end", () => resolve({ status: res.statusCode, body }));
      });
      req.on("error", reject);
      req.end();
    });
  }
  const udsHealth = await udsReq("/health");
  check("uds /health is 200 (same routes)", udsHealth.status === 200);
  const udsNoAuth = await udsReq("/api/version");
  check("uds without key is 401 (same auth)", udsNoAuth.status === 401);
  const udsAuth = await udsReq("/api/version", { "x-api-key": "zc_test" });
  check("uds with key is 200", udsAuth.status === 200);

  const mcpLine = await new Promise((resolve, reject) => {
    const sock = net.createConnection({ path: udsPath });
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
  check("uds MCP refusal keeps the id", mcpParsed && mcpParsed.id === 7);

  await onAdapter.close();
  check("uds close removes the socket file", fs.existsSync(udsPath) === false);
  check("uds close clears the registry", onAdapter.connectionCount() === 0);

  // ── UDS enabled but no paths: fail-closed ──
  const noPathAdapter = createTransportAdapter({ cors, udsPaths: [], udsEnabled: "1" });
  const noPathServer = http.createServer(fakeHandler);
  noPathAdapter.attach(noPathServer, { httpHandler: fakeHandler, wsUpgradeHandler: fakeWsHandlerFactory([]) });
  let noPathThrew = false;
  try {
    await noPathAdapter.listen(noPathServer, { host: "127.0.0.1", port: TEST_PORT + 3 });
  } catch (e) {
    noPathThrew = String((e && e.message) || "").indexOf("no UDS path") !== -1;
  }
  check("uds enabled with no paths throws", noPathThrew === true);
  check("failed uds bind leaves tcp closed", noPathAdapter.listening === false);
  try {
    await noPathAdapter.close();
  } catch (_) {}

  // ── start.js pin: the UDS path resolves against the checkout root,
  // never the shell's cwd (the bug: --config-all from /tmp wrote
  // /tmp/zombiecoder/mcp.sock).
  const startSrc = fs.readFileSync(path.join(__dirname, "..", "start.js"), "utf8");
  check("start.js no longer resolves UDS against cwd", startSrc.indexOf("collectUdsPaths(process.env, process.cwd())") === -1);
  check("start.js resolves UDS against __dirname", startSrc.indexOf("collectUdsPaths(process.env, __dirname)") !== -1);

  await adapter.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed > 0) {
    console.log("TEST_TRANSPORT_ADAPTER_FAILED");
    process.exitCode = 1;
  } else {
    console.log("TEST_TRANSPORT_ADAPTER_OK");
  }
}

mainTest().catch((e) => {
  console.error("TEST_TRANSPORT_ADAPTER_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
