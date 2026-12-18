// Tests for Phase AX (home page + chat upgrade: dynamic login/register,
// user area + Settings popup + session export + connector options).
// Boots the real server on PORT 5075 with a fresh temp DATA_DIR, a
// canned provider, and a LOCAL stub Graph API server — no live Meta
// call is ever made.
// Proves:
//   a. GET / Accept negotiation: text/html -> the landing page (API-key
//      login form, no fake success text, email+password since AY);
//      application/json -> the existing JSON index (endpoints list);
//      */* and text/plain -> JSON (HTML only for text/html).
//   b. Login/register flow (the calls the home page makes): register
//      -> 201 pending, no key; admin approve -> key once; verify ->
//      24h session token + user; session -> user with the Bearer
//      token; wrong key -> 401; logout -> 200, old token -> 401.
//   c. /chat serves the NEW page (chat.html base): user-area +
//      Settings popup markers present (authUserChip, sessionInfoBox,
//      tabContent-connectors, connectorList, exportMyData); AW userId
//      wiring present (requestPayload.user); upload wiring present
//      (uploadAttachmentToGateway, /api/chat/upload); stale zc-chat
//      markers ABSENT (settingUserIdInput, the old user: expression);
//      no BYOK/dead markers (settingApiKeyInput, groq base, rss2json,
//      /api/auth/login, /api/auth/me, api-key vault, hardcoded name).
//      GET /chat/project/:id serves the same page; bare
//      /chat/project/ is 404.
//   d. Export: GET /api/chat/export returns ONLY the caller's own
//      rows — login sessions (token-free), connect sessions, own
//      agent memory, public connector statuses — no tokens, keys or
//      secrets; another user's export never contains the first
//      user's session rows (ownership guard); no auth -> 401; admin
//      export sees all sessions.
//   e. Connector panel routes (stub Graph): list -> 3 connectors;
//      user A connects messenger (own token, 200, public status
//      only); user B sees not-connected (never A's row); A calls
//      with the own token (stub saw it); B calling with A's userId
//      -> 403; credentials encrypted at rest (enc:v1:, no plaintext);
//      A disconnects -> not-connected again.
//   f. Chat keeps the AW userId wiring (provider saw user=id) and
//      the upload ids resolve (upload -> chat with attachments 200,
//      unknown id 400, video upload 400 — no video kind).
//   g. /api/input answers a web-search input (the gateway search the
//      page's live-search tab uses now).
// Negative controls (Accept guard, export-ownership guard) are run
// by reverting the guard and watching these tests fail (recorded in
// the phase doc); the tests themselves assert the guarded behaviour.
//
// Run: node tests/test-phase-ax.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5075;
const CANNED_PORT = 5189;
const STUB_PORT = 5192;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ax-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ax-data-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "minimaxai/minimax-m3.1-flash";
const STUB_BASE = "http://127.0.0.1:" + STUB_PORT;

// Obviously fake test tokens — never real credentials.
const PAGE_TOKEN_A = "AX_TEST_PAGE_TOKEN_USER_A";
const VERIFY_TOKEN = "AX_TEST_VERIFY_TOKEN";
const APP_SECRET = "AX_TEST_APP_SECRET";

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed += 1;
  } else {
    failed += 1;
    console.error("FAIL: " + name + (detail === undefined ? "" : " — " + detail));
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
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = REAL_MODEL;
process.env.GROQ_BASE = "http://127.0.0.1:9/v1";
process.env.GEMINI_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_CLOUD_BASE = "http://127.0.0.1:9";

const { main, state } = require("../api");

function parse(text) {
  try {
    return JSON.parse(text);
  } catch (_) {
    return {};
  }
}

async function req(method, route, opts) {
  const o = opts || {};
  const headers = { connection: "close" };
  if (o.key) headers["x-api-key"] = o.key;
  if (o.headers) Object.assign(headers, o.headers);
  let body = undefined;
  if (o.body !== undefined) {
    if (Buffer.isBuffer(o.body)) {
      body = o.body;
    } else {
      body = JSON.stringify(o.body);
      headers["content-type"] = "application/json";
    }
    headers["content-length"] = String(Buffer.byteLength(body));
  }
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, { method, headers, body });
  const text = await res.text();
  return { status: res.status, text, headers: res.headers };
}

// ─── Canned provider ────────────────────────────────────────────
const seenRequests = [];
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
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    if (req.method === "GET" && req.url === "/v1/models") {
      return send(200, { object: "list", data: [{ id: REAL_MODEL, object: "model" }] });
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      seenRequests.push({ model: body.model || "", user: body.user || "", messages: body.messages || [], attachments: body.attachments || [] });
      const text = (body.messages || []).map((m) => (typeof m.content === "string" ? m.content : "")).join(" ");
      return send(200, {
        id: "chatcmpl-ax-test",
        object: "chat.completion",
        created: 0,
        model: body.model || REAL_MODEL,
        choices: [{ index: 0, message: { role: "assistant", content: "ECHO: " + text }, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
      });
    }
    return send(404, { error: { message: "not found" } });
  });
});

// ─── Stub Graph API (messenger send only) ───────────────────────
const stubSeen = [];
const stub = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => {
    raw += c;
  });
  req.on("end", () => {
    const url = new URL(req.url, "http://127.0.0.1");
    const token = url.searchParams.get("access_token");
    stubSeen.push({ method: req.method, path: url.pathname, token });
    const send = (status, payload) => {
      const text = JSON.stringify(payload);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    if (req.method === "POST" && url.pathname === "/v21.0/me/messages") {
      if (token !== PAGE_TOKEN_A) return send(403, { error: { message: "bad token", code: 190 } });
      return send(200, { message_id: "mid.ax.123" });
    }
    return send(404, { error: { message: "not found", code: 404 } });
  });
});

function multipart(fieldName, filename, mime, data) {
  const boundary = "----zc-ax-test-" + Date.now();
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return { body: Buffer.concat([head, Buffer.isBuffer(data) ? data : Buffer.from(data), tail]), boundary };
}

async function waitHealth(port, timeoutMs) {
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
  await new Promise((resolve) => stub.listen(STUB_PORT, "127.0.0.1", resolve));
  const server = await main();
  check("gateway boots", await waitHealth(TEST_PORT, 30000));

  const admin = state.auth.createUser({ name: "phaseax-admin", role: "admin" });
  const userA = state.auth.createUser({ name: "phaseax-user-a", role: "user" });
  const userB = state.auth.createUser({ name: "phaseax-user-b", role: "user" });
  check("test users created", admin.ok && userA.ok && userB.ok);
  const adminKey = admin.apiKey;
  const keyA = userA.apiKey;
  const keyB = userB.apiKey;
  const idA = userA.user.id;
  const idB = userB.user.id;

  // ─── a. GET / Accept negotiation ─────────────────────────────
  const homeHtml = await req("GET", "/", { headers: { accept: "text/html,application/xhtml+xml" } });
  check("GET / text/html 200 html", homeHtml.status === 200 && /text\/html/.test(homeHtml.headers.get("content-type") || ""), homeHtml.status + " " + (homeHtml.headers.get("content-type") || ""));
  check("home page is the landing page", homeHtml.text.includes("Zombie Coder Login") && homeHtml.text.includes("Zombie Coder Registration"), "landing markers missing");
  check("home login form takes an API key", homeHtml.text.includes('name="api_key"') && homeHtml.text.includes("/api/auth/verify"), "api-key form missing");
  check("home register form takes name+contact", homeHtml.text.includes("/api/auth/register") && homeHtml.text.includes('name="gmail"'), "register form missing");
  check("home page has no fake success text", !homeHtml.text.includes("Welcome back to Zombie Coder") && !homeHtml.text.includes("Account created for"), "fake text present");
  check("home page has email+password login, no phone fields (Phase AY)", !homeHtml.text.includes('name="phone"') && homeHtml.text.includes('name="email"') && homeHtml.text.includes('name="password"') && homeHtml.text.includes("/api/auth/login") && !homeHtml.text.includes("confirmPassword"), "login fields wrong");
  check("home page wires the session token", homeHtml.text.includes("zc_session_token") && homeHtml.text.includes("zcHomeApplyLoggedIn"), "session wiring missing");

  const homeJson = await req("GET", "/", { headers: { accept: "application/json" } });
  const homeJsonBody = parse(homeJson.text);
  check("GET / application/json 200 json", homeJson.status === 200 && /application\/json/.test(homeJson.headers.get("content-type") || "") && homeJsonBody.ok === true, homeJson.status + " " + homeJson.text.slice(0, 120));
  check("JSON index lists the new routes", Array.isArray(homeJsonBody.endpoints) && homeJsonBody.endpoints.includes("GET /api/chat/export") && homeJsonBody.endpoints.includes("GET /chat/project/:id"), "new endpoints missing from index");
  check("JSON index is not HTML", !homeJson.text.includes("<!doctype") && !homeJson.text.includes("<html"), "html leaked into json");

  const homeStar = await req("GET", "/", { headers: { accept: "*/*" } });
  check("GET / */* (curl default) stays JSON", homeStar.status === 200 && parse(homeStar.text).ok === true && !homeStar.text.includes("<!doctype"), homeStar.status + " " + homeStar.text.slice(0, 80));
  const homePlain = await req("GET", "/", { headers: { accept: "text/plain" } });
  check("GET / text/plain stays JSON (html only for text/html)", homePlain.status === 200 && parse(homePlain.text).ok === true, homePlain.status + " " + homePlain.text.slice(0, 80));

  // ─── b. Login/register flow (the home page's calls) ──────────
  const reg = await req("POST", "/api/auth/register", { body: { name: "AX Shop", contact: "ax-shop@example.com" } });
  const regBody = parse(reg.text);
  check("register 201 pending, no key", reg.status === 201 && regBody.ok === true && regBody.registration && regBody.registration.status === "pending" && !/zc_[0-9a-f]{10,}/.test(reg.text) && !/apiKey/.test(reg.text), reg.status + " " + reg.text.slice(0, 160));
  const regId = regBody.registration && regBody.registration.id;
  const approve = await req("POST", "/api/admin/registrations/" + encodeURIComponent(regId) + "/approve", { key: adminKey, body: {} });
  const approveBody = parse(approve.text);
  check("admin approve 200 with key once", approve.status === 200 && approveBody.ok === true && typeof approveBody.apiKey === "string" && approveBody.apiKey.startsWith("zc_"), approve.status + " " + approve.text.slice(0, 120));
  const newKey = approveBody.apiKey;
  const newUserId = approveBody.user && approveBody.user.id;

  const verifyBad = await req("POST", "/api/auth/verify", { body: { api_key: "zc_00000000000000000000000000000000000000000000000000000000000000" } });
  check("verify wrong key 401", verifyBad.status === 401, verifyBad.status + " " + verifyBad.text.slice(0, 120));
  const verify = await req("POST", "/api/auth/verify", { body: { api_key: newKey } });
  const verifyBody = parse(verify.text);
  check("verify good key 200 with token + user", verify.status === 200 && typeof verifyBody.token === "string" && verifyBody.token.length > 10 && verifyBody.user && verifyBody.user.id === newUserId, verify.status + " " + verify.text.slice(0, 160));
  const tokenNew = verifyBody.token;
  const sess = await req("POST", "/api/auth/session", { headers: { authorization: "Bearer " + tokenNew } });
  check("session with Bearer token returns the user", sess.status === 200 && parse(sess.text).user && parse(sess.text).user.id === newUserId, sess.status + " " + sess.text.slice(0, 120));
  const sessBad = await req("POST", "/api/auth/session", { headers: { authorization: "Bearer ax-bad-token" } });
  check("session with bad token 401", sessBad.status === 401, sessBad.status + " " + sessBad.text.slice(0, 120));
  const logout = await req("POST", "/api/auth/logout", { headers: { authorization: "Bearer " + tokenNew } });
  check("logout 200", logout.status === 200 && parse(logout.text).ok === true, logout.status + " " + logout.text.slice(0, 120));
  const sessAfter = await req("POST", "/api/auth/session", { headers: { authorization: "Bearer " + tokenNew } });
  check("session after logout 401 (token revoked)", sessAfter.status === 401, sessAfter.status + " " + sessAfter.text.slice(0, 120));

  // Tokens for A and B (their verify calls also create session rows
  // the export test below asserts on).
  const verifyA = await req("POST", "/api/auth/verify", { body: { api_key: keyA } });
  const tokenA = parse(verifyA.text).token;
  const verifyB = await req("POST", "/api/auth/verify", { body: { api_key: keyB } });
  const tokenB = parse(verifyB.text).token;
  check("A and B verify to tokens", typeof tokenA === "string" && tokenA.length > 10 && typeof tokenB === "string" && tokenB.length > 10, "tokens missing");

  // ─── c. /chat serves the NEW page ────────────────────────────
  const chatPage = await req("GET", "/chat", {});
  check("GET /chat 200 html", chatPage.status === 200 && /text\/html/.test(chatPage.headers.get("content-type") || ""), chatPage.status + " " + (chatPage.headers.get("content-type") || ""));
  check("chat page has the user area", chatPage.text.includes("authUserChip") && chatPage.text.includes("authUserId"), "user area missing");
  check("chat page has the Settings profile card", chatPage.text.includes("sessionInfoBox") && chatPage.text.includes("Signed in as"), "profile card missing");
  check("chat page has the Connectors tab", chatPage.text.includes("tabContent-connectors") && chatPage.text.includes("connectorList") && chatPage.text.includes("loadConnectorStatuses"), "connectors tab missing");
  check("chat page wires the export button", chatPage.text.includes("exportMyData") && chatPage.text.includes("/api/chat/export"), "export wiring missing");
  check("chat page keeps the AW userId wiring", chatPage.text.includes("requestPayload.user"), "requestPayload.user missing");
  check("chat page wires upload to the gateway", chatPage.text.includes("uploadAttachmentToGateway") && chatPage.text.includes("/api/chat/upload"), "upload wiring missing");
  check("chat page logs in via verify + session", chatPage.text.includes("/api/auth/verify") && chatPage.text.includes("/api/auth/session") && chatPage.text.includes("zc_session_token"), "login wiring missing");
  check("chat page has no stale zc-chat markers", !chatPage.text.includes("settingUserIdInput") && !chatPage.text.includes("user: (state.profile && state.profile.userId)"), "old page markers present");
  check("chat page has no hardcoded profile", !chatPage.text.includes("sahon os") && !chatPage.text.includes("sahonsrabon03@gmail.com"), "hardcoded profile present");
  check("chat page has no BYOK/dead markers", !chatPage.text.includes("settingApiKeyInput") && !chatPage.text.includes("api.groq.com") && !chatPage.text.includes("rss2json") && !chatPage.text.includes("/api/auth/login") && !chatPage.text.includes("/api/auth/me") && !chatPage.text.includes("zc_api_key_vault"), "BYOK/dead markers present");
  check("chat page never calls a search API directly", !chatPage.text.includes("api.duckduckgo.com") && !chatPage.text.includes("wikipedia.org") && !chatPage.text.includes("news.google.com"), "direct search calls present");

  const projPage = await req("GET", "/chat/project/proj_ax_test", {});
  check("GET /chat/project/:id 200 same page", projPage.status === 200 && projPage.text.includes("authUserChip") && projPage.text.includes("tabContent-connectors"), projPage.status + " " + projPage.text.slice(0, 80));
  const projBare = await req("GET", "/chat/project/", { key: keyA });
  check("GET /chat/project/ (no id) 404", projBare.status === 404, projBare.status + " " + projBare.text.slice(0, 80));

  // ─── d. Export (own rows only) ───────────────────────────────
  const expNoAuth = await req("GET", "/api/chat/export", {});
  check("export without auth 401", expNoAuth.status === 401, expNoAuth.status + " " + expNoAuth.text.slice(0, 120));
  const expA = await req("GET", "/api/chat/export", { headers: { authorization: "Bearer " + tokenA } });
  const expABody = parse(expA.text);
  check("A export 200 with own user", expA.status === 200 && expABody.ok === true && expABody.user && expABody.user.id === idA, expA.status + " " + expA.text.slice(0, 160));
  check("A export sessions are all A's", Array.isArray(expABody.sessions) && expABody.sessions.length >= 1 && expABody.sessions.every((s) => s.userId === idA), "sessions: " + JSON.stringify((expABody.sessions || []).map((s) => s.userId)));
  check("A export sessions carry no token material", Array.isArray(expABody.sessions) && expABody.sessions.every((s) => s.token === undefined && Object.keys(s).sort().join(",") === "active,createdAt,expiresAt,revoked,userId"), "session keys: " + JSON.stringify((expABody.sessions || [])[0]));
  check("A export has connectSessions + agentMemory + connectors arrays", Array.isArray(expABody.connectSessions) && Array.isArray(expABody.agentMemory) && Array.isArray(expABody.connectors) && expABody.connectors.length === 3, "arrays missing");
  check("A export carries no token/key/secret", !/token/i.test(expA.text) && !/apiKey/.test(expA.text) && !/enc:v1:/.test(expA.text) && !/zc_[0-9a-f]{10,}/.test(expA.text), expA.text.slice(0, 300));
  const sessionCreatedA = (expABody.sessions || []).map((s) => s.createdAt).filter((v) => v !== undefined);
  check("A has at least one session to guard on", sessionCreatedA.length >= 1, "no sessions");

  const expB = await req("GET", "/api/chat/export", { headers: { authorization: "Bearer " + tokenB } });
  const expBBody = parse(expB.text);
  check("B export 200 with own user", expB.status === 200 && expBBody.ok === true && expBBody.user && expBBody.user.id === idB, expB.status + " " + expB.text.slice(0, 160));
  check("B export sessions are all B's", Array.isArray(expBBody.sessions) && expBBody.sessions.every((s) => s.userId === idB), "sessions: " + JSON.stringify((expBBody.sessions || []).map((s) => s.userId)));
  check("B export never contains A's session rows (ownership guard)", sessionCreatedA.every((ts) => !expB.text.includes(String(ts))), "A session row leaked into B export");

  const expAdmin = await req("GET", "/api/chat/export", { key: adminKey });
  check("admin export sees A's session too", expAdmin.status === 200 && parse(expAdmin.text).sessions && parse(expAdmin.text).sessions.some((s) => s.userId === idA), expAdmin.status + " " + expAdmin.text.slice(0, 120));

  // ─── e. Connector panel routes (stub Graph) ──────────────────
  const listA = await req("GET", "/api/connectors", { key: keyA });
  const listABody = parse(listA.text);
  check("connector list 200 with 3 connectors", listA.status === 200 && Array.isArray(listABody.connectors) && listABody.connectors.length === 3, listA.status + " " + listA.text.slice(0, 160));
  check("connector list shows not-connected, no secrets", Array.isArray(listABody.connectors) && listABody.connectors.every((c) => c.connected === false) && !listA.text.includes(PAGE_TOKEN_A), "list leaked");

  const connA = await req("POST", "/api/connectors/messenger/connect", { key: keyA, body: { credentials: { pageAccessToken: PAGE_TOKEN_A, pageId: "111", verifyToken: VERIFY_TOKEN, appSecret: APP_SECRET }, apiBase: STUB_BASE } });
  const connABody = parse(connA.text);
  check("A connects messenger 200 (own token)", connA.status === 200 && connABody.ok === true && connABody.connector && connABody.connector.connected === true, connA.status + " " + connA.text.slice(0, 160));
  check("connect answer carries no secret", !connA.text.includes(PAGE_TOKEN_A) && !connA.text.includes(APP_SECRET), connA.text.slice(0, 300));

  const statusB = await req("GET", "/api/connectors/messenger", { key: keyB });
  check("B sees not-connected (never A's row)", statusB.status === 200 && parse(statusB.text).connector && parse(statusB.text).connector.connected === false, statusB.status + " " + statusB.text.slice(0, 160));

  stubSeen.length = 0;
  const callA = await req("POST", "/api/connectors/messenger/call", { key: keyA, body: { userId: idA, action: "send_message", params: { to: "555001", text: "hi from A" } } });
  check("A calls with own token (stub saw it)", callA.status === 200 && stubSeen.some((s) => s.token === PAGE_TOKEN_A && s.path === "/v21.0/me/messages"), callA.status + " " + JSON.stringify(stubSeen));
  const callWrong = await req("POST", "/api/connectors/messenger/call", { key: keyB, body: { userId: idA, action: "send_message", params: { to: "555001", text: "hi" } } });
  check("B calling with A's userId 403", callWrong.status === 403, callWrong.status + " " + callWrong.text.slice(0, 120));

  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  const rowA = db.prepare("SELECT credentials FROM connector_configs WHERE name = ? AND user_id = ?").get("messenger", idA);
  let encOk = false;
  let leak = true;
  try {
    const parsedRow = JSON.parse(String((rowA && rowA.credentials) || "{}"));
    const vals = Object.values(parsedRow.values || {});
    encOk = vals.length > 0 && vals.every((v) => typeof v === "string" && v.startsWith("enc:v1:"));
    leak = String(rowA.credentials).includes(PAGE_TOKEN_A);
  } catch (_) {
    encOk = false;
  }
  check("A's credentials encrypted at rest (enc:v1:, no plaintext)", encOk && !leak, rowA ? String(rowA.credentials).slice(0, 60) : "no row");
  db.close();

  const discA = await req("DELETE", "/api/connectors/messenger/disconnect", { key: keyA });
  check("A disconnects own 200", discA.status === 200 && parse(discA.text).ok === true, discA.status + " " + discA.text.slice(0, 120));
  const statusAAfter = await req("GET", "/api/connectors/messenger", { key: keyA });
  check("A status after disconnect not-connected", statusAAfter.status === 200 && parse(statusAAfter.text).connector && parse(statusAAfter.text).connector.connected === false, statusAAfter.status + " " + statusAAfter.text.slice(0, 160));

  // ─── f. Chat user field + upload ids ─────────────────────────
  seenRequests.length = 0;
  const chatUser = await req("POST", "/v1/chat/completions", { key: keyA, body: { messages: [{ role: "user", content: "Say hello" }], user: String(idA) } });
  check("chat with user field 200", chatUser.status === 200 && parse(chatUser.text).choices, chatUser.status + " " + chatUser.text.slice(0, 160));
  check("provider saw user=id (AW wiring kept)", seenRequests.length === 1 && seenRequests[0].user === String(idA), JSON.stringify(seenRequests));
  const chatUserNum = await req("POST", "/v1/chat/completions", { key: keyA, body: { messages: [{ role: "user", content: "Say hello" }], user: 123 } });
  check("chat with non-string user 400", chatUserNum.status === 400, chatUserNum.status + " " + chatUserNum.text.slice(0, 120));
  const chatUserEmpty = await req("POST", "/v1/chat/completions", { key: keyA, body: { messages: [{ role: "user", content: "Say hello" }], user: "   " } });
  check("chat with blank user 400", chatUserEmpty.status === 400, chatUserEmpty.status + " " + chatUserEmpty.text.slice(0, 120));

  const up = multipart("file", "note.txt", "text/plain", "hello ax upload");
  const upload = await req("POST", "/api/chat/upload", { key: keyA, headers: { "content-type": "multipart/form-data; boundary=" + up.boundary }, body: up.body });
  const uploadBody = parse(upload.text);
  check("upload txt 200 with id + sha256", upload.status === 200 && uploadBody.ok === true && typeof uploadBody.id === "string" && typeof uploadBody.sha256 === "string" && !uploadBody.id.includes("/") && !upload.text.includes(TMP), upload.status + " " + upload.text.slice(0, 160));
  const upId = uploadBody.id;
  const chatUp = await req("POST", "/v1/chat/completions", { key: keyA, body: { messages: [{ role: "user", content: "Read the file" }], attachments: [upId] } });
  check("chat with upload id 200", chatUp.status === 200 && parse(chatUp.text).choices, chatUp.status + " " + chatUp.text.slice(0, 160));
  const chatUpBad = await req("POST", "/v1/chat/completions", { key: keyA, body: { messages: [{ role: "user", content: "Read the file" }], attachments: ["nope-not-an-id"] } });
  check("chat with unknown upload id 400", chatUpBad.status === 400, chatUpBad.status + " " + chatUpBad.text.slice(0, 120));
  const upVideo = multipart("file", "clip.mp4", "video/mp4", Buffer.from([0, 0, 0, 1]));
  const uploadVideo = await req("POST", "/api/chat/upload", { key: keyA, headers: { "content-type": "multipart/form-data; boundary=" + upVideo.boundary }, body: upVideo.body });
  check("upload video 415 (no video kind)", uploadVideo.status === 415, uploadVideo.status + " " + uploadVideo.text.slice(0, 120));

  // ─── g. Gateway web search (the page's live-search tab) ──────
  const input = await req("POST", "/api/input", { key: keyA, body: { input: "search the web for earbuds Bangladesh" } });
  check("/api/input search 200 with a reply", input.status === 200 && typeof parse(input.text).reply === "string" && parse(input.text).reply.length > 0, input.status + " " + input.text.slice(0, 160));

  console.log("PHASE-AX: " + passed + " passed, " + failed + " failed");
  console.log("\npassed=" + passed + " failed=" + failed);
  try {
    server.close();
  } catch (_) {
    /* already closed */
  }
  canned.close();
  stub.close();
  process.exit(failed === 0 ? 0 : 1);
}

mainTest().catch((err) => {
  console.error(err);
  process.exit(1);
});
