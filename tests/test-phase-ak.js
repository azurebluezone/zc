// Tests for Phase AK (GET /api/sessions/search, gap #104). Boots the real
// server on PORT 5050 with a fresh temp DATA_DIR and a canned provider,
// then proves the search end to end: the route searches the live session
// registry (never invented, never a copy), a non-admin user finds only
// their OWN sessions (client_id match, like Phase V /api/connect) while
// an admin finds all, 401 without a key, ?q= is the old param (missing
// or empty matches everything in scope, case-insensitive substring over
// the stripped fields), ?limit= is bounded by the env SSOT (default =
// max = 50) and fail-closed on bad input, an over-long q is 400, the
// model comes back as its alias (or the field is dropped when no alias
// exists) and no IP, metadata, secret, path or real model name ever
// reaches the response. No provider key is set; the canned provider is
// keyless loopback.
//
// Run: node tests/test-phase-ak.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5172;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ak-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ak-data-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "nvidia/nemotron-3.5-bolt-e4b";
const ALIAS = "code-arch";
const UNALIASED_MODEL = "unaliased-model-9";
const SECRET_IP = "203.0.113.7";
const SECRET_DIR = path.join(TMP, "ak-secret-dir");
const SECRET_AGENT = "AK-SECRET-AGENT";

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
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, { method, headers });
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

  const admin = state.auth.createUser({ name: "phaseak-admin", role: "admin" });
  const plain = state.auth.createUser({ name: "phaseak-user", role: "user" });
  check("test users created", admin.ok && plain.ok);
  const adminKey = admin.apiKey;
  const userKey = plain.apiKey;
  const adminId = admin.user.id;
  const userId = plain.user.id;

  // ── Empty state: nothing to find yet ──
  const empty = await req("GET", "/api/sessions/search", { key: adminKey });
  const emptyBody = parse(empty.text);
  check("search for admin is 200", empty.status === 200);
  check("search ok", emptyBody.ok === true);
  check("search echoes the empty query", emptyBody.query === "");
  check("search starts with no results", Array.isArray(emptyBody.results) && emptyBody.results.length === 0);
  check("search count starts at zero", emptyBody.count === 0);
  check("search total starts at zero", emptyBody.total === 0);
  check("limit defaults to the env SSOT (50)", emptyBody.limit === 50);
  const baseline = emptyBody.total;

  // ── Auth gate: a key is required, but search is NOT admin-only ──
  // The old route answered anonymously; the thin gateway never
  // restores that — the handler gate 401s without a key, and a
  // non-admin caller is scoped to their own sessions instead of
  // getting a 403 (unlike the admin-only routes of AG/AH/AI/AJ).
  const noAuth = await req("GET", "/api/sessions/search", {});
  check("search without key is 401", noAuth.status === 401);
  const badKey = await req("GET", "/api/sessions/search?q=ak", { key: "zc_wrongkey" });
  check("search with a bad key is 401", badKey.status === 401);

  // ── Four sessions through the real registry ──
  // Two belong to the plain user (one carries a distinctive IP and
  // server-side metadata that must never leave), one to the admin,
  // one to a client no test user owns. customId bypasses the
  // same-client reuse so each create is a distinct session.
  const s1 = state.sessions.createSession(userId, "ak-vscode", SECRET_IP, "ak-user-alpha", {
    working_dir: SECRET_DIR, user_agent: SECRET_AGENT,
  });
  const s2 = state.sessions.createSession(userId, "ak-cursor", "127.0.0.1", "ak-user-beta", {});
  const s3 = state.sessions.createSession(adminId, "ak-admin-editor", "127.0.0.1", "ak-admin-1", {});
  const s4 = state.sessions.createSession("u_otherclient", "ak-other-editor", "127.0.0.1", "ak-other-1", {});
  check("four sessions created", s1 && s1.id === "ak-user-alpha" && s2 && s2.id === "ak-user-beta" && s3 && s3.id === "ak-admin-1" && s4 && s4.id === "ak-other-1");
  // One session names the real model, one names a model with no alias.
  state.sessions.updateSession("ak-user-alpha", { model: REAL_MODEL });
  state.sessions.updateSession("ak-user-beta", { model: UNALIASED_MODEL });
  state.sessions.flushAllSessions();
  const stored = state.sessions.readSessions();
  check("registry holds all four sessions", stored.length === baseline + 4);

  // ── Admin sees all ──
  const all = await req("GET", "/api/sessions/search", { key: adminKey });
  const allBody = parse(all.text);
  check("admin empty search is 200", all.status === 200);
  check("admin total counts every session", allBody.total === baseline + 4);
  check("admin count matches total under the limit", allBody.count === allBody.total);
  check("admin finds the other client's session", (allBody.results || []).some((s) => s.id === "ak-other-1"));

  // ── A user finds only their own ──
  const mine = await req("GET", "/api/sessions/search", { key: userKey });
  const mineBody = parse(mine.text);
  check("user search is 200, not 403", mine.status === 200);
  check("user total counts only own sessions", mineBody.total === 2);
  check("user results are only own sessions", (mineBody.results || []).every((s) => s.client_id === userId));
  check("user never sees the admin session", !(mineBody.results || []).some((s) => s.id === "ak-admin-1"));
  check("user never sees the other client session", !(mineBody.results || []).some((s) => s.id === "ak-other-1"));

  // ── ?q= keyword search, in scope ──
  const byEditor = await req("GET", "/api/sessions/search?q=ak-vscode", { key: userKey });
  const byEditorBody = parse(byEditor.text);
  check("q=editor finds the one matching own session", byEditor.status === 200 && byEditorBody.total === 1 && byEditorBody.results[0].id === "ak-user-alpha");
  check("q echoes the keyword", byEditorBody.query === "ak-vscode");
  const byEditorUpper = await req("GET", "/api/sessions/search?q=AK-VSCODE", { key: userKey });
  check("q is case-insensitive", parse(byEditorUpper.text).total === 1);
  const byId = await req("GET", "/api/sessions/search?q=beta", { key: userKey });
  check("q matches the session id", parse(byId.text).total === 1 && parse(byId.text).results[0].id === "ak-user-beta");
  const byStatus = await req("GET", "/api/sessions/search?q=active", { key: userKey });
  check("q matches status", parse(byStatus.text).total === 2);
  const noMatch = await req("GET", "/api/sessions/search?q=no-such-keyword", { key: userKey });
  check("q with no match is empty, not an error", noMatch.status === 200 && parse(noMatch.text).total === 0 && parse(noMatch.text).count === 0);
  // A keyword that only matches another user's session finds nothing
  // for the plain user — scoping happens before matching.
  const otherOnly = await req("GET", "/api/sessions/search?q=ak-other", { key: userKey });
  check("user cannot find another user's session by keyword", parse(otherOnly.text).total === 0);
  const otherAdmin = await req("GET", "/api/sessions/search?q=ak-other", { key: adminKey });
  check("admin finds the other client's session by keyword", parse(otherAdmin.text).total === 1);
  // q matches the model ALIAS, never the real name.
  const byAlias = await req("GET", "/api/sessions/search?q=code-arch", { key: userKey });
  check("q matches the model alias", parse(byAlias.text).total === 1 && parse(byAlias.text).results[0].id === "ak-user-alpha");
  const byReal = await req("GET", "/api/sessions/search?q=" + encodeURIComponent(REAL_MODEL), { key: userKey });
  check("q never matches a real model name", parse(byReal.text).total === 0);

  // ── ?limit= is bounded and fail-closed ──
  for (const bad of ["0", "abc", "51", "-1", "1.5"]) {
    const r = await req("GET", "/api/sessions/search?limit=" + encodeURIComponent(bad), { key: adminKey });
    check("search rejects limit=" + bad, r.status === 400 && parse(r.text).error === "invalid-limit");
  }
  const one = await req("GET", "/api/sessions/search?limit=1", { key: adminKey });
  const oneBody = parse(one.text);
  check("limit=1 returns one result", oneBody.limit === 1 && Array.isArray(oneBody.results) && oneBody.results.length === 1 && oneBody.count === 1);
  check("limit=1 keeps the total", oneBody.total === baseline + 4);

  // ── An over-long q is 400, never a silent truncation ──
  const longQ = await req("GET", "/api/sessions/search?q=" + "a".repeat(201), { key: adminKey });
  check("search rejects a 201-char q", longQ.status === 400 && parse(longQ.text).error === "invalid-query");
  const maxQ = await req("GET", "/api/sessions/search?q=" + "a".repeat(200), { key: adminKey });
  check("a 200-char q is accepted", maxQ.status === 200);

  // ── Masking: alias in, real name never out ──
  const aliased = (mineBody.results || []).find((s) => s.id === "ak-user-alpha") || {};
  check("session model is the alias", aliased.model === ALIAS);
  const unaliased = (mineBody.results || []).find((s) => s.id === "ak-user-beta") || {};
  check("session model without an alias drops the field", !("model" in unaliased));
  check("stripped shape has no ip", (mineBody.results || []).every((s) => !("ip" in s)));
  check("stripped shape has no metadata", (mineBody.results || []).every((s) => !("metadata" in s)));

  // ── Nothing leaks in any body ──
  check("user body has no real model name", mine.text.indexOf(REAL_MODEL) === -1);
  check("admin body has no real model name", all.text.indexOf(REAL_MODEL) === -1);
  check("user body has no unaliased model name", mine.text.indexOf(UNALIASED_MODEL) === -1);
  check("user body has no session IP", mine.text.indexOf(SECRET_IP) === -1);
  check("user body has no metadata working dir", mine.text.indexOf(SECRET_DIR) === -1);
  check("user body has no metadata user agent", mine.text.indexOf(SECRET_AGENT) === -1);
  check("user body has no temp root path", mine.text.indexOf(TMP) === -1);
  check("user body has no data dir path", mine.text.indexOf(DATA_DIR) === -1);
  check("user body has no loopback IP", mine.text.indexOf("127.0.0.1") === -1);

  // ── The route is discoverable, and /api/sessions/{id} still works ──
  const root = await req("GET", "/", {});
  check("root lists GET /api/sessions/search", root.text.indexOf("GET /api/sessions/search") !== -1);
  const byIdRoute = await req("GET", "/api/sessions/ak-user-alpha", { key: adminKey });
  check("GET /api/sessions/{id} still answers", byIdRoute.status === 200 && parse(byIdRoute.text).session && parse(byIdRoute.text).session.id === "ak-user-alpha");
  const searchAsId = await req("GET", "/api/sessions/search", { key: adminKey });
  check("search is not swallowed by the {id} route", searchAsId.status === 200 && parse(searchAsId.text).ok === true);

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
