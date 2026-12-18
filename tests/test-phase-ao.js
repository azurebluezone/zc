// Tests for Phase AO (Fix Batch 1 — Security). Boots the real server
// on PORT 5050 with a fresh temp DATA_DIR and a canned provider, then
// proves each of the five holes from the line-by-line review is closed
// — and that legitimate use still works:
//   F-01: a delegated agent answer carrying a real model name must come
//         back aliased in the mission `final` (the mission path used to
//         sanitize BEFORE resolving [CALL:] markers, never after).
//   A-3:  GET /api/sessions/{id} — a non-admin reads only their own
//         sessions; another user's session looks exactly like a
//         missing one (404 session-not-found, never a different error).
//   A-4:  POST /api/set-working-dir — a user cannot rebind another
//         user's session to a new working dir (refused 404, dir
//         unchanged); their own session still binds.
//   A-5:  GET /api/admin/stats — no real model name in the response
//         bytes (models + recentRequests aliased like session-log);
//         totals still reconcile; non-admin still 403.
//   A-6:  GET /api/mcp-clients — a non-admin gets the stripped shape
//         (no raw server URL, no error text); an admin keeps the full
//         shape. No provider key is set; the canned provider is
//         keyless loopback.
//
// Run: node tests/test-phase-ao.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5173;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ao-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ao-data-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "nvidia/nemotron-3.5-bolt-e4b";
const REAL_NAMES = [
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  "nvidia/nemotron-3.5-bolt-e4b",
  "minimaxai/minimax-m3.1-flash",
  "google/gemma-4-31b-it",
  "stepfun-ai/step-5-preview",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
];
const ALIASES = new Set([
  "debug-reasoning", "code-arch", "cx-care", "doc-scribe", "ecom-ops",
  "perf-tune", "qa-gate", "sec-guard", "team-sync",
]);
const ORIG_DIR = path.join(TMP, "ao-orig-dir");
const PROJECT_DIR = path.join(DATA_DIR, "projects", "ao-proj");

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
process.env.CUSTOM_PROVIDER_1_MODELS = REAL_NAMES.join(",");
process.env.GROQ_BASE = "http://127.0.0.1:9/v1";
process.env.GEMINI_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_CLOUD_BASE = "http://127.0.0.1:9";

const { main, state } = require("../api");

async function req(method, route, opts) {
  const o = opts || {};
  const headers = { connection: "close" };
  if (o.key) headers["x-api-key"] = o.key;
  let body = undefined;
  if (o.body !== undefined) {
    body = JSON.stringify(o.body);
    headers["content-type"] = "application/json";
    headers["content-length"] = String(Buffer.byteLength(body));
  }
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, { method, headers, body });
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

function hasRealName(text) {
  return REAL_NAMES.some((n) => text.indexOf(n) !== -1);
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
      const dump = JSON.stringify(body.messages || []);
      let content = "hello";
      if (dump.indexOf("Combine these verified answers") !== -1) {
        // The combiner's final answer carries a [CALL:] marker — the
        // delegated answer (next branch) carries the real model name.
        content = "Verdict ready. [CALL:code-guru] AO-DELEGATED-TASK check the design [/CALL]";
      } else if (dump.indexOf("AO-DELEGATED-TASK") !== -1) {
        content = "Checked the design against " + REAL_MODEL + " — the pattern holds.";
      }
      return send(200, {
        id: "chatcmpl-canned",
        object: "chat.completion",
        created: 0,
        model: REAL_MODEL,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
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
  fs.mkdirSync(PROJECT_DIR, { recursive: true });
  fs.mkdirSync(ORIG_DIR, { recursive: true });

  const admin = state.auth.createUser({ name: "phaseao-admin", role: "admin" });
  const userA = state.auth.createUser({ name: "phaseao-user-a", role: "user" });
  const userB = state.auth.createUser({ name: "phaseao-user-b", role: "user" });
  check("test users created", admin.ok && userA.ok && userB.ok);
  const adminKey = admin.apiKey;
  const keyA = userA.apiKey;
  const keyB = userB.apiKey;
  const idA = userA.user.id;
  const idB = userB.user.id;
  const adminId = admin.user.id;

  // ── Three sessions through the real registry ──
  const sA = state.sessions.createSession(idA, "ao-vscode", "127.0.0.1", "ao-a-1", { working_dir: ORIG_DIR });
  const sB = state.sessions.createSession(idB, "ao-cursor", "127.0.0.1", "ao-b-1", { working_dir: ORIG_DIR });
  const sAdmin = state.sessions.createSession(adminId, "ao-admin", "127.0.0.1", "ao-admin-1", {});
  check("three sessions created", sA && sA.id === "ao-a-1" && sB && sB.id === "ao-b-1" && sAdmin && sAdmin.id === "ao-admin-1");

  // ── A-3: GET /api/sessions/{id} ownership ──
  const own = await req("GET", "/api/sessions/ao-a-1", { key: keyA });
  check("own session is 200 for its owner", own.status === 200 && parse(own.text).session && parse(own.text).session.id === "ao-a-1");
  const others = await req("GET", "/api/sessions/ao-a-1", { key: keyB });
  check("another user's session is 404", others.status === 404 && parse(others.text).error === "session-not-found");
  const missing = await req("GET", "/api/sessions/no-such-session", { key: keyB });
  check("a missing session is 404", missing.status === 404 && parse(missing.text).error === "session-not-found");
  check("other-user 404 is indistinguishable from missing 404", others.status === missing.status && parse(others.text).error === parse(missing.text).error);
  const adminReads = await req("GET", "/api/sessions/ao-a-1", { key: adminKey });
  check("admin reads any session", adminReads.status === 200 && parse(adminReads.text).session.id === "ao-a-1");
  const noAuth = await req("GET", "/api/sessions/ao-a-1", {});
  check("session by id without a key is 401", noAuth.status === 401);
  check("other-user 404 body carries no session data", parse(others.text).session === undefined);

  // ── A-4: POST /api/set-working-dir must not rebind another user ──
  const rebind = await req("POST", "/api/set-working-dir", {
    key: keyA,
    body: { project: "ao-proj", sessionId: "ao-b-1" },
  });
  check("rebinding another user's session is refused 404", rebind.status === 404 && parse(rebind.text).error === "session-not-found");
  const bAfter = state.sessions.readSessions().find((s) => s.id === "ao-b-1");
  check("refused rebind left the victim's working dir unchanged", bAfter && bAfter.metadata && bAfter.metadata.working_dir === ORIG_DIR);
  const ownBind = await req("POST", "/api/set-working-dir", {
    key: keyB,
    body: { project: "ao-proj", sessionId: "ao-b-1" },
  });
  check("binding your own session still works", ownBind.status === 200 && parse(ownBind.text).ok === true);
  const bBound = state.sessions.readSessions().find((s) => s.id === "ao-b-1");
  check("own bind moved the working dir", bBound && bBound.metadata && bBound.metadata.working_dir === PROJECT_DIR);
  const fresh = await req("POST", "/api/set-working-dir", {
    key: keyA,
    body: { project: "ao-proj" },
  });
  check("set-working-dir without a session id still creates one", fresh.status === 200 && parse(fresh.text).session && parse(fresh.text).session.id);

  // ── F-01: mission final must be sanitized AFTER [CALL:] resolution ──
  const mission = await req("POST", "/v1/mission", {
    key: adminKey,
    body: { input: "Say hello" },
  });
  check("mission runs", mission.status === 200);
  const mBody = parse(mission.text);
  check("mission final exists", typeof mBody.final === "string" && mBody.final.length > 0);
  const delegated = (mBody.agentCalls && mBody.agentCalls.calls) || [];
  check("the delegated agent call actually ran", delegated.some((c) => c.targetAgent === "code-guru" && c.ok === true));
  check("delegated answer was spliced into the final", mBody.final.indexOf("Checked the design") !== -1);
  check("mission final carries the alias, not the real name", mBody.final.indexOf("code-arch") !== -1);
  check("mission final carries no real model name", !hasRealName(mBody.final));
  check("mission response carries no real model name anywhere", !hasRealName(mission.text));

  // ── A-5: GET /api/admin/stats aliases model names ──
  // A plain chat call first, so the stats have a real row to alias.
  const chat = await req("POST", "/v1/chat/completions", {
    key: adminKey,
    body: { messages: [{ role: "user", content: "Say hello" }], model: "team-sync" },
  });
  check("chat call runs for usage", chat.status === 200);
  const stats = await req("GET", "/api/admin/stats", { key: adminKey });
  check("admin stats is 200", stats.status === 200);
  const sBody = parse(stats.text);
  check("stats has totals", sBody.totals && typeof sBody.totals.requests === "number" && sBody.totals.requests >= 1);
  check("stats has model rows", Array.isArray(sBody.models) && sBody.models.length >= 1);
  check("every model row is aliased or field-dropped", (sBody.models || []).every((r) => !("model" in r) || ALIASES.has(r.model)));
  check("every recent request is aliased or field-dropped", (sBody.recentRequests || []).every((r) => !("model" in r) || ALIASES.has(r.model)));
  check("stats response carries no real model name anywhere", !hasRealName(stats.text));
  const statsUser = await req("GET", "/api/admin/stats", { key: keyA });
  check("admin stats for a non-admin is 403", statsUser.status === 403);

  // ── A-6: GET /api/mcp-clients strips URLs + errors for non-admins ──
  state.mcp.servers.set("ao-fake", {
    name: "ao-fake",
    url: "https://ao-user:AO-SECRET-TOKEN@example.invalid/mcp",
    transport: "http",
    status: "error",
    tools: [],
    lastSeen: 0,
    error: "AO-INTERNAL-ERROR-DETAIL",
  });
  const clientsUser = await req("GET", "/api/mcp-clients", { key: keyA });
  check("mcp-clients is 200 for a user", clientsUser.status === 200);
  const cuBody = parse(clientsUser.text);
  const fakeUser = (cuBody.servers || []).find((s) => s.name === "ao-fake") || {};
  check("non-admin server entry keeps name/status", fakeUser.name === "ao-fake" && fakeUser.status === "error");
  check("non-admin server entry has no url", !("url" in fakeUser));
  check("non-admin server entry has no error", !("error" in fakeUser));
  check("user response carries no credential URL", clientsUser.text.indexOf("AO-SECRET-TOKEN") === -1 && clientsUser.text.indexOf("example.invalid") === -1);
  check("user response carries no internal error text", clientsUser.text.indexOf("AO-INTERNAL-ERROR-DETAIL") === -1);
  check("user response still lists tools array", Array.isArray(cuBody.tools));
  const clientsAdmin = await req("GET", "/api/mcp-clients", { key: adminKey });
  const fakeAdmin = (parse(clientsAdmin.text).servers || []).find((s) => s.name === "ao-fake") || {};
  check("admin keeps the full server shape", clientsAdmin.status === 200 && fakeAdmin.url === "https://ao-user:AO-SECRET-TOKEN@example.invalid/mcp" && fakeAdmin.error === "AO-INTERNAL-ERROR-DETAIL");
  const clientsNoAuth = await req("GET", "/api/mcp-clients", {});
  check("mcp-clients without a key is 401", clientsNoAuth.status === 401);
  state.mcp.servers.delete("ao-fake");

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
