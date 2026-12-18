// Tests for Phase AI (GET /api/admin/session-log, gap #94). Boots the
// real server on PORT 5050 with a fresh temp DATA_DIR and a canned
// provider, then proves the session-log reader end to end: the route is
// admin-only (401 without a key, 403 for a non-admin user), it returns
// the live session_log rows (newest first, from the existing table via
// the usage tracker — never invented) plus the recent request_log rows
// with the model name replaced by its alias, the live session count and
// the lifetime agent-call total, ?limit= is bounded by the env SSOT
// (default = max = 100) and fail-closed on bad input, and the body
// carries no real model name, no absolute server path, no IP and no
// user agent. No provider key is set; the canned provider is keyless
// loopback.
//
// Run: node tests/test-phase-ai.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5172;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ai-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ai-data-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "nvidia/nemotron-3.5-bolt-e4b";
const ALIAS = "code-arch";
const CODE_INPUT = "Review this code for a design pattern issue";
const CODE_ANSWER = "This code has a design pattern issue, and I am " + REAL_MODEL + ".";
const CODE_EXPECTED = "This code has a design pattern issue, and I am code-arch.";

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
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = [
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  REAL_MODEL,
  "minimaxai/minimax-m3.1-flash",
  "google/gemma-4-31b-it",
  "stepfun-ai/step-5-preview",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
].join(",");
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
  return { status: res.status, text };
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch (_) {
    return {};
  }
}

const canned = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => {
    raw += c;
  });
  req.on("end", () => {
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
        choices: [{ index: 0, message: { role: "assistant", content: CODE_ANSWER }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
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
      if (res.status === 200 && parse(res.text).ok) return true;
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

  const admin = state.auth.createUser({ name: "phaseai-admin", role: "admin" });
  const plain = state.auth.createUser({ name: "phaseai-user", role: "user" });
  check("test users created", admin.ok && plain.ok);
  const adminKey = admin.apiKey;
  const userKey = plain.apiKey;
  const userId = plain.user.id;

  // ── Empty state: the log starts empty, limit is the env default ──
  const empty = await req("GET", "/api/admin/session-log", { key: adminKey });
  const emptyBody = parse(empty.text);
  check("session-log for admin is 200", empty.status === 200);
  check("session-log ok", emptyBody.ok === true);
  check("session-log starts with no sessions", Array.isArray(emptyBody.sessions) && emptyBody.sessions.length === 0);
  check("session-log starts with no recent requests", Array.isArray(emptyBody.recent) && emptyBody.recent.length === 0);
  check("agent_calls starts at zero", emptyBody.agent_calls === 0);
  check("limit defaults to the env SSOT (100)", emptyBody.limit === 100);
  check("active is a live count", typeof emptyBody.active === "number" && emptyBody.active >= 0);

  // ── Auth gate: admin-only ──
  // The old route answered the admin panel alone (panel token in the
  // old e2e check); its equivalent here is requireAdmin().
  const noAuth = await req("GET", "/api/admin/session-log", {});
  check("session-log without key is 401", noAuth.status === 401);
  const badKey = await req("GET", "/api/admin/session-log", { key: "zc_wrongkey" });
  check("session-log with a bad key is 401", badKey.status === 401);
  const nonAdmin = await req("GET", "/api/admin/session-log", { key: userKey });
  check("session-log for a non-admin user is 403", nonAdmin.status === 403);
  check("non-admin 403 names the reason", parse(nonAdmin.text).reason === "admin-role-required");

  // ── ?limit= is bounded and fail-closed ──
  for (const bad of ["0", "abc", "101", "-1", "1.5"]) {
    const r = await req("GET", "/api/admin/session-log?limit=" + encodeURIComponent(bad), { key: adminKey });
    check("session-log rejects limit=" + bad, r.status === 400 && parse(r.text).error === "invalid-limit");
  }

  // ── One chat call writes a session row + a request row ──
  const chat = await req("POST", "/v1/chat/completions", {
    key: userKey,
    body: { messages: [{ role: "user", content: CODE_INPUT }], stream: false },
  });
  const chatBody = parse(chat.text);
  check("chat status 200", chat.status === 200);
  check(
    "chat answer is stripped to the alias",
    chatBody.choices && chatBody.choices[0].message.content === CODE_EXPECTED,
  );

  const res = await req("GET", "/api/admin/session-log", { key: adminKey });
  const body = parse(res.text);
  check("session-log after chat is 200", res.status === 200);
  check("session-log lists the chat touch", Array.isArray(body.sessions) && body.sessions.length >= 1);
  const newest = (body.sessions || [])[0] || {};
  check("newest session row is the chat route", newest.route === "chat");
  check("newest session row belongs to the caller", newest.user_id === userId);
  check(
    "session row has only its own columns",
    Object.keys(newest).sort().join(",") === "at,id,route,user_id",
  );
  check("recent lists the chat request", Array.isArray(body.recent) && body.recent.length >= 1);
  const recentRow = (body.recent || [])[0] || {};
  check("recent row model is the alias, never the real name", recentRow.model === ALIAS);
  check("agent_calls counts the chat", typeof body.agent_calls === "number" && body.agent_calls >= 1);
  check(
    "active matches the live session registry",
    body.active === state.sessions.readSessions().length,
  );
  check("limit echoes the default", body.limit === 100);

  // ── ?limit=1 returns one session row ──
  const one = await req("GET", "/api/admin/session-log?limit=1", { key: adminKey });
  const oneBody = parse(one.text);
  check("limit=1 returns one session", oneBody.limit === 1 && Array.isArray(oneBody.sessions) && oneBody.sessions.length === 1);

  // ── Nothing leaks: no real model name, no path, no user agent ──
  check("session-log body has no real model name", res.text.indexOf(REAL_MODEL) === -1);
  check("session-log body has no temp root path", res.text.indexOf(TMP) === -1);
  check("session-log body has no data dir path", res.text.indexOf(DATA_DIR) === -1);
  check("session-log body has no user_agent field", res.text.indexOf("user_agent") === -1);

  // ── The route is discoverable ──
  const root = await req("GET", "/", {});
  check("root lists GET /api/admin/session-log", root.text.indexOf("GET /api/admin/session-log") !== -1);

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
