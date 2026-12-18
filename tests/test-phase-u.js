// Tests for Phase U (WebSocket: gap #71). Boots the real server on a
// test port with a fresh temp DATA_DIR and a canned provider (SSE when
// stream:true, so the WS chat stream is real). The WS client is Node 24's
// global WebSocket (headers carry the API key); frame-level abuse
// (unmasked, oversized, fragmented) uses a raw socket. The real internet
// is never touched.
//
// Run: node tests/test-phase-u.js
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");

const TEST_PORT = 5145;
const CANNED_PORT = 5146;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-u-"));
const REAL_MODEL = "nvidia/nemotron-3.5-bolt-e4b";
const CODE_INPUT = "Review this code for a design pattern issue";
const STREAM_TOKENS = [
  "PHASE-U-WS-MARKER ",
  "the answer is long enough to pass the eighty character holdback window, ",
  "I am nvidia/nemotron-3.5-bolt",
  "-e4b, ",
  "and this is the tail.",
];
const STREAM_EXPECTED = STREAM_TOKENS.join("").split(REAL_MODEL).join("code-arch");

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.DATA_DIR = DATA_DIR;
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = [
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  REAL_MODEL,
  "minimaxai/minimax-m3.1-flash",
  "google/gemma-4-31b-it",
  "stepfun-ai/step-5-preview",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
].join(",");

const { main, state } = require("../api");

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

async function get(route, key) {
  const headers = key ? { "x-api-key": key } : {};
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, { headers });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function post(route, key, payload) {
  const headers = { "content-type": "application/json" };
  if (key) headers["x-api-key"] = key;
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

// The canned provider: SSE chunks when stream:true (the real name split
// across two tokens, so the holdback strip is provable), JSON otherwise.
const canned = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch (_) { body = {}; }
    if (body.stream === true) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const frame = (delta, finish) => "data: " + JSON.stringify({
        id: "chatcmpl-canned", object: "chat.completion.chunk", created: 0, model: REAL_MODEL,
        choices: [{ index: 0, delta, finish_reason: finish }],
      }) + "\n\n";
      for (const token of STREAM_TOKENS) {
        res.write(frame({ content: token }, null));
      }
      res.write(frame({}, "stop"));
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "chatcmpl-canned", object: "chat.completion", created: 0, model: REAL_MODEL,
      choices: [{ index: 0, message: { role: "assistant", content: STREAM_TOKENS.join("") }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
});

// ── WS client helpers (global WebSocket) ──
function wsOpen(url, key) {
  return new Promise((resolve) => {
    const headers = key ? { "x-api-key": key } : {};
    const ws = new WebSocket(url, { headers });
    const timer = setTimeout(() => {
      try { ws.close(); } catch (_) {}
      resolve({ ws, opened: false, error: "timeout" });
    }, 5000);
    ws.onopen = () => {
      clearTimeout(timer);
      resolve({ ws, opened: true });
    };
    ws.onerror = () => {
      clearTimeout(timer);
      resolve({ ws, opened: false, error: "error" });
    };
    ws.onclose = () => {
      clearTimeout(timer);
      resolve({ ws, opened: false, error: "closed" });
    };
  });
}

function wsMessages(ws) {
  const seen = [];
  ws.onmessage = (ev) => {
    try {
      seen.push(JSON.parse(String(ev.data)));
    } catch (_) {
      seen.push({ _unparsed: String(ev.data) });
    }
  };
  return seen;
}

function waitFor(seen, pred, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const hit = seen.find(pred);
      if (hit) {
        clearInterval(timer);
        resolve(hit);
      } else if (Date.now() - started > (timeoutMs || 5000)) {
        clearInterval(timer);
        resolve(null);
      }
    }, 10);
  });
}

// ── Raw socket helpers (frame-level abuse) ──
function clientFrame(opcode, payload, opts) {
  const o = opts || {};
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload || ""), "utf8");
  const fin = o.fin === false ? 0x00 : 0x80;
  const masked = o.masked === false ? 0x00 : 0x80;
  const mask = o.masked === false ? null : crypto.randomBytes(4);
  let header;
  if (data.length < 126) {
    header = Buffer.from([fin | opcode, masked | data.length]);
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = fin | opcode;
    header[1] = masked | 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = fin | opcode;
    header[1] = masked | 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  if (!mask) return Buffer.concat([header, data]);
  const maskedData = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) maskedData[i] = data[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, maskedData]);
}

function decodeServerFrames(buf) {
  const frames = [];
  let rest = Buffer.from(buf);
  while (rest.length >= 2) {
    const opcode = rest[0] & 0x0f;
    let len = rest[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (rest.length < 4) break;
      len = rest.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (rest.length < 10) break;
      len = Number(rest.readBigUInt64BE(2));
      offset = 10;
    }
    if (rest.length < offset + len) break;
    frames.push({ opcode, payload: rest.subarray(offset, offset + len) });
    rest = rest.subarray(offset + len);
  }
  return frames;
}

// Opens a raw socket, sends the upgrade, reads the HTTP status line.
// Resolves {socket, status, rest} — `rest` holds bytes after the header.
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
      try { socket.destroy(); } catch (_) {}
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

function waitSocketClose(socket, timeoutMs) {
  return new Promise((resolve) => {
    let closed = false;
    const timer = setTimeout(() => resolve(false), timeoutMs || 5000);
    socket.on("close", () => {
      if (!closed) {
        closed = true;
        clearTimeout(timer);
        resolve(true);
      }
    });
    socket.on("error", () => {
      if (!closed) {
        closed = true;
        clearTimeout(timer);
        resolve(true);
      }
    });
  });
}

async function mainTest() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();

  const admin = state.auth.createUser({ name: "phaseu-admin", role: "admin" });
  const user = state.auth.createUser({ name: "phaseu-user", role: "user" });
  const fresh = state.auth.createUser({ name: "phaseu-fresh", role: "user" });
  check("test users created", admin.ok && user.ok && fresh.ok);
  const adminKey = admin.apiKey;
  const userKey = user.apiKey;
  const freshKey = fresh.apiKey;

  const proj = await state.workingDir.createProject({ name: "phase-u-shop" });
  check("project created", fs.existsSync(proj.workingDir));

  const wsUrl = "ws://127.0.0.1:" + TEST_PORT + "/";
  const wsProjectUrl = "ws://127.0.0.1:" + TEST_PORT + "/?project=phase-u-shop";

  // ── Upgrade + auth ──
  const noAuth = await rawUpgrade("/", null);
  check("upgrade without auth -> 401", noAuth.status.indexOf("401") !== -1);
  try { noAuth.socket.destroy(); } catch (_) {}
  const badKey = await rawUpgrade("/", { "x-api-key": "zc_wrongkey" });
  check("upgrade with a bad key -> 401", badKey.status.indexOf("401") !== -1);
  try { badKey.socket.destroy(); } catch (_) {}
  const badPath = await rawUpgrade("/nope", { "x-api-key": adminKey });
  check("upgrade to an unknown path -> 404", badPath.status.indexOf("404") !== -1);
  try { badPath.socket.destroy(); } catch (_) {}
  const noVersion = await new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port: TEST_PORT });
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => resolve("timeout"), 5000);
    socket.on("connect", () => {
      socket.write(
        "GET / HTTP/1.1\r\nHost: 127.0.0.1:" + TEST_PORT + "\r\n" +
        "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n" +
        "x-api-key: " + adminKey + "\r\n\r\n",
      );
    });
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.indexOf("\r\n\r\n") !== -1) {
        clearTimeout(timer);
        resolve(buffer.toString("latin1").split("\r\n")[0]);
        try { socket.destroy(); } catch (_) {}
      }
    });
  });
  check("upgrade without Sec-WebSocket-Version 13 -> 400", noVersion.indexOf("400") !== -1);

  const adminWs = await wsOpen(wsUrl, adminKey);
  check("upgrade with the admin key -> open", adminWs.opened);
  const userWs = await wsOpen(wsUrl, userKey);
  check("upgrade with a regular user key -> open (upgrade is user-level)", userWs.opened);
  const anonWs = await wsOpen(wsUrl, "");
  check("WebSocket client without auth never opens", !anonWs.opened);

  // ── MCP over WS ──
  const adminSeen = wsMessages(adminWs.ws);
  adminWs.ws.send(JSON.stringify({ type: "mcp", id: 1, tool: "get_time", args: {} }));
  const timeRes = await waitFor(adminSeen, (m) => m.type === "mcp_result" && m.id === 1);
  check(
    "mcp get_time -> mcp_result with a time text",
    !!timeRes && Array.isArray(timeRes.content) && typeof timeRes.content[0].text === "string" &&
      !Number.isNaN(Date.parse(timeRes.content[0].text)),
  );
  adminWs.ws.send(JSON.stringify({ type: "mcp", id: 2, tool: "calculate", args: { expression: "2+3" } }));
  const calcRes = await waitFor(adminSeen, (m) => m.type === "mcp_result" && m.id === 2);
  check("mcp calculate 2+3 -> 5", !!calcRes && calcRes.content[0].text === "5");
  adminWs.ws.send(JSON.stringify({ type: "mcp", id: 3, tool: "calculate", args: {} }));
  const calcErr = await waitFor(adminSeen, (m) => m.type === "mcp_error" && m.id === 3);
  check("mcp calculate without expression -> mcp_error missing-required", !!calcErr && calcErr.error === "missing-required");
  adminWs.ws.send(JSON.stringify({ type: "mcp", id: 4, tool: "nope_tool", args: {} }));
  const unknownErr = await waitFor(adminSeen, (m) => m.type === "mcp_error" && m.id === 4);
  check("mcp unknown tool -> mcp_error unknown-tool", !!unknownErr && unknownErr.error === "unknown-tool");
  adminWs.ws.send(JSON.stringify({ type: "mcp", id: 5, tool: "read_file", args: { path: "x" } }));
  const readErr = await waitFor(adminSeen, (m) => m.type === "mcp_error" && m.id === 5);
  check("mcp read_file is not wired over WS -> mcp_error unknown-tool", !!readErr && readErr.error === "unknown-tool");
  adminWs.ws.send(JSON.stringify({ type: "mcp", id: 6, tool: "get_working_dir", args: {} }));
  const noDirErr = await waitFor(adminSeen, (m) => m.type === "mcp_error" && m.id === 6);
  check("mcp get_working_dir with no bound dir -> mcp_error no-working-dir", !!noDirErr && noDirErr.error === "no-working-dir");

  const projWs = await wsOpen(wsProjectUrl, adminKey);
  check("upgrade with ?project=phase-u-shop -> open", projWs.opened);
  const projSeen = wsMessages(projWs.ws);
  projWs.ws.send(JSON.stringify({ type: "mcp", id: 1, tool: "get_working_dir", args: {} }));
  const dirRes = await waitFor(projSeen, (m) => m.type === "mcp_result" && m.id === 1);
  check(
    "mcp get_working_dir with a project -> the slug basename, never an absolute path",
    !!dirRes && dirRes.content[0].text === "phase-u-shop",
  );

  const freshWs = await wsOpen(wsUrl, freshKey);
  check("upgrade with a fresh user key -> open", freshWs.opened);
  const freshSeen = wsMessages(freshWs.ws);
  freshWs.ws.send(JSON.stringify({ type: "mcp", id: 1, tool: "get_working_dir", args: {} }));
  const freshErr = await waitFor(freshSeen, (m) => m.type === "mcp_error" && m.id === 1);
  check("fresh user with no session -> mcp_error no-working-dir", !!freshErr && freshErr.error === "no-working-dir");

  // ── Chat over WS ──
  const userSeen = wsMessages(userWs.ws);
  userWs.ws.send(JSON.stringify({ type: "chat", id: "c1", message: CODE_INPUT }));
  const done = await waitFor(userSeen, (m) => m.type === "response_done" && m.id === "c1", 15000);
  const deltas = userSeen.filter((m) => m.type === "delta" && m.id === "c1").map((m) => m.delta).join("");
  check("chat streams at least two deltas (holdback proves progress)", userSeen.filter((m) => m.type === "delta" && m.id === "c1").length >= 2);
  check("chat deltas join to the stripped answer", deltas === STREAM_EXPECTED);
  check(
    "response_done carries the stripped answer + alias model",
    !!done && done.data.content === STREAM_EXPECTED && done.model === "code-arch" && done.agentId === "code-guru",
  );
  check(
    "response_done carries a verification object",
    !!done && done.verification && typeof done.verification === "object",
  );
  const wsRawText = JSON.stringify(userSeen);
  check("no WS frame carries the real model name", !wsRawText.includes(REAL_MODEL));
  userWs.ws.send(JSON.stringify({ type: "chat", id: "c2", message: "   " }));
  const emptyErr = await waitFor(userSeen, (m) => m.type === "error" && m.id === "c2");
  check("chat with an empty message -> error frame", !!emptyErr && typeof emptyErr.error === "string");

  // ── Ping / protocol ──
  adminWs.ws.send(JSON.stringify({ type: "ping" }));
  const pong = await waitFor(adminSeen, (m) => m.type === "pong");
  check("message ping -> pong", !!pong && typeof pong.timestamp === "string");
  adminWs.ws.send(JSON.stringify({ type: "auth", token: "x" }));
  const authErr = await waitFor(adminSeen, (m) => m.type === "error" && m.data && m.data.error === "auth-at-upgrade-only");
  check("in-band auth message is rejected", !!authErr);
  adminWs.ws.send(JSON.stringify({ type: "nope" }));
  const unknownType = await waitFor(adminSeen, (m) => m.type === "error" && m.data && String(m.data.error).indexOf("Unknown type") === 0);
  check("unknown message type -> error frame", !!unknownType);
  adminWs.ws.send("not json{");
  const badJson = await waitFor(adminSeen, (m) => m.type === "error" && m.data && m.data.error === "invalid JSON");
  check("bad JSON -> error frame, connection stays open", !!badJson);
  adminWs.ws.send(JSON.stringify({ type: "mcp", id: 99, tool: "get_time", args: {} }));
  const stillOpen = await waitFor(adminSeen, (m) => m.type === "mcp_result" && m.id === 99);
  check("connection still works after bad JSON", !!stillOpen);

  // ── Raw frame abuse ──
  const raw = await rawUpgrade("/", { "x-api-key": adminKey });
  check("raw upgrade with the admin key -> 101", raw.status.indexOf("101") !== -1);
  let rawBuf = Buffer.from(raw.rest);
  const rawFrames = [];
  raw.socket.on("data", (chunk) => {
    rawBuf = Buffer.concat([rawBuf, chunk]);
    for (const f of decodeServerFrames(rawBuf)) rawFrames.push(f);
  });
  raw.socket.write(clientFrame(0x09, "rfc-ping"));
  await new Promise((resolve) => setTimeout(resolve, 300));
  const pongFrame = rawFrames.find((f) => f.opcode === 0x0a);
  check(
    "RFC ping opcode -> pong frame with the same payload",
    !!pongFrame && pongFrame.payload.toString("utf8") === "rfc-ping",
  );
  rawFrames.length = 0;
  const frag = JSON.stringify({ type: "mcp", id: 50, tool: "get_time", args: {} });
  raw.socket.write(clientFrame(0x01, frag.slice(0, 10), { fin: false }));
  raw.socket.write(clientFrame(0x00, frag.slice(10)));
  await new Promise((resolve) => setTimeout(resolve, 300));
  const fragRes = rawFrames.map((f) => {
    try {
      return JSON.parse(f.payload.toString("utf8"));
    } catch (_) {
      return null;
    }
  }).find((m) => m && m.type === "mcp_result" && m.id === 50);
  check("fragmented text message is reassembled and answered", !!fragRes);
  try { raw.socket.destroy(); } catch (_) {}

  const unmasked = await rawUpgrade("/", { "x-api-key": adminKey });
  check("raw upgrade for the unmasked test -> 101", unmasked.status.indexOf("101") !== -1);
  let unmaskedBuf = Buffer.alloc(0);
  let unmaskedClosed = false;
  unmasked.socket.on("data", (chunk) => { unmaskedBuf = Buffer.concat([unmaskedBuf, chunk]); });
  unmasked.socket.on("close", () => { unmaskedClosed = true; });
  unmasked.socket.write(clientFrame(0x01, "plain", { masked: false }));
  const unmaskedGone = await waitSocketClose(unmasked.socket, 5000);
  const unmaskedFrames = decodeServerFrames(unmaskedBuf);
  const unmaskedClose = unmaskedFrames.find((f) => f.opcode === 0x08);
  check(
    "unmasked client frame -> close 1002 + connection ends",
    unmaskedGone && unmaskedClosed && !!unmaskedClose && unmaskedClose.payload.readUInt16BE(0) === 1002,
  );

  const big = await rawUpgrade("/", { "x-api-key": adminKey });
  check("raw upgrade for the oversized test -> 101", big.status.indexOf("101") !== -1);
  let bigBuf = Buffer.alloc(0);
  big.socket.on("data", (chunk) => { bigBuf = Buffer.concat([bigBuf, chunk]); });
  const bigHeader = Buffer.alloc(10);
  bigHeader[0] = 0x81;
  bigHeader[1] = 0x80 | 127;
  bigHeader.writeBigUInt64BE(BigInt(2 * 1024 * 1024), 2);
  big.socket.write(bigHeader);
  const bigGone = await waitSocketClose(big.socket, 5000);
  const bigFrames = decodeServerFrames(bigBuf);
  const bigClose = bigFrames.find((f) => f.opcode === 0x08);
  check(
    "oversized frame header -> close 1009 + connection ends",
    bigGone && !!bigClose && bigClose.payload.readUInt16BE(0) === 1009,
  );

  // ── Admin on/off store applies over WS too ──
  const disabled = await post("/api/admin/tools", adminKey, { tool: "calculate", enabled: false });
  check("admin disables calculate", disabled.status === 200);
  adminWs.ws.send(JSON.stringify({ type: "mcp", id: 100, tool: "calculate", args: { expression: "1+1" } }));
  const disabledErr = await waitFor(adminSeen, (m) => m.type === "mcp_error" && m.id === 100);
  check("disabled tool over WS -> mcp_error tool-disabled", !!disabledErr && disabledErr.error === "tool-disabled");
  const reenabled = await post("/api/admin/tools", adminKey, { tool: "calculate", enabled: true });
  check("admin re-enables calculate", reenabled.status === 200);
  adminWs.ws.send(JSON.stringify({ type: "mcp", id: 101, tool: "calculate", args: { expression: "1+1" } }));
  const calcAgain = await waitFor(adminSeen, (m) => m.type === "mcp_result" && m.id === 101);
  check("re-enabled calculate works again", !!calcAgain && calcAgain.content[0].text === "2");

  // ── HTTP surface still lists WS ──
  const root = await get("/", adminKey);
  check(
    "GET / lists the WebSocket upgrade",
    root.status === 200 && Array.isArray(root.body.endpoints) &&
      root.body.endpoints.some((e) => String(e).indexOf("WebSocket") !== -1),
  );
  const health = await get("/health", "");
  check("GET /health still ok", health.status === 200 && health.body.ok === true);

  try { adminWs.ws.close(); } catch (_) {}
  try { userWs.ws.close(); } catch (_) {}
  try { projWs.ws.close(); } catch (_) {}
  try { freshWs.ws.close(); } catch (_) {}
  try { anonWs.ws.close(); } catch (_) {}
  server.close();
  canned.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed > 0) {
    console.log("TEST_PHASE_U_FAILED");
    process.exitCode = 1;
  } else {
    console.log("TEST_PHASE_U_OK");
  }
}

mainTest().catch((e) => {
  console.error("TEST_PHASE_U_ERROR", e && e.stack ? e.stack : e);
  process.exit(1);
});
