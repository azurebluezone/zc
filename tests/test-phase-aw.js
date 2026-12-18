// Tests for Phase AW (frontend /chat + /admin, registration API,
// Laravel integration doc, MCP user connect). Boots the real server
// on PORT 5074 with a fresh temp DATA_DIR, a canned provider, and a
// LOCAL stub Graph API server — no live Meta call is ever made.
// Proves:
//   a. Registration: register -> 201 pending (no key in the body);
//      duplicate pending contact -> 409; bad name -> 400; non-admin
//      list/approve -> 403; admin approve unknown -> 404; admin
//      approve -> 200 with the key once; the key verifies and chats;
//      approving a decided row -> 409; reject -> 200, then approve
//      after reject -> 409. Rate limits: unit-level (contact 3/day,
//      IP 5/hour via the module directly) + HTTP-level IP limit,
//      5 inserts pass, the 6th attempt is 429.
//   b. Frontend pages: GET /chat 200 with the userId input +
//      ?userId= bootstrap and no personal data; GET /admin 200 with
//      no stale /admin/* route literal and no dead 5010 base; the
//      stale-route guard flags a re-inserted stale path (negative
//      control for the /admin adaptation).
//   c. MCP user connect: user A connects messenger with their own
//      token (200, public status only); user B sees not-connected
//      (never A's connection); B calling with userId=A -> 403;
//      B calling with userId=B and no shared connection -> 501 and
//      the stub never saw A's token; admin connects shared, then B
//      uses the shared token and A still uses their own token;
//      A disconnects -> A falls back to shared, B's disconnect ->
//      404 (shared is not theirs to remove); credentials are
//      encrypted at rest ("enc:v1:") with no plaintext token in DB.
//   d. Approval-gate + user-scoping negative controls are run by
//      reverting the guard and watching these tests fail (recorded
//      in the phase doc); the tests themselves assert the guarded
//      behaviour above.
//
// Run: node tests/test-phase-aw.js
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5074;
const CANNED_PORT = 5188;
const STUB_PORT = 5191;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-aw-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-aw-data-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "minimaxai/minimax-m3.1-flash";
const STUB_BASE = "http://127.0.0.1:" + STUB_PORT;

// Obviously fake test tokens — never real credentials.
const PAGE_TOKEN_A = "AW_TEST_PAGE_TOKEN_USER_A";
const PAGE_TOKEN_SHARED = "AW_TEST_PAGE_TOKEN_SHARED";
const WA_TOKEN_A = "AW_TEST_WA_TOKEN_USER_A";
const VERIFY_TOKEN = "AW_TEST_VERIFY_TOKEN";
const APP_SECRET = "AW_TEST_APP_SECRET";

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
const registration = require("../lib/registration");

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

// The stale-route guard the /admin page must satisfy: no old-gateway
// /admin/* literal may survive (our routes are /api/admin/*).
function hasStaleRoute(html) {
  return /['"]\/admin\//.test(html);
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
      seenRequests.push({ model: body.model || "", user: body.user || "", messages: body.messages || [] });
      const text = (body.messages || []).map((m) => (typeof m.content === "string" ? m.content : "")).join(" ");
      return send(200, {
        id: "chatcmpl-aw-test",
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

// ─── Stub Graph API ─────────────────────────────────────────────
// Records every call; a wrong access_token is a 403 (proves which
// token the gateway really sent for each caller).
const stubSeen = [];
const stub = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => {
    raw += c;
  });
  req.on("end", () => {
    const url = new URL(req.url, "http://127.0.0.1");
    let body = {};
    try {
      body = JSON.parse(raw || "{}");
    } catch (_) {
      body = {};
    }
    const token = url.searchParams.get("access_token");
    stubSeen.push({ method: req.method, path: url.pathname, token, body });
    const send = (status, payload) => {
      const text = JSON.stringify(payload);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    if (req.method === "POST" && url.pathname === "/v21.0/me/messages") {
      if (token !== PAGE_TOKEN_A && token !== PAGE_TOKEN_SHARED) {
        return send(403, { error: { message: "bad token", code: 190 } });
      }
      return send(200, { message_id: "mid.aw." + token.slice(-4) });
    }
    if (req.method === "POST" && url.pathname === "/v21.0/999888/messages") {
      if (token !== WA_TOKEN_A) {
        return send(403, { error: { message: "bad token", code: 190 } });
      }
      return send(200, { messages: [{ id: "wamid.aw.123" }] });
    }
    return send(404, { error: { message: "not found", code: 404 } });
  });
});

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

  const admin = state.auth.createUser({ name: "phaseaw-admin", role: "admin" });
  const userA = state.auth.createUser({ name: "phaseaw-user-a", role: "user" });
  const userB = state.auth.createUser({ name: "phaseaw-user-b", role: "user" });
  check("test users created", admin.ok && userA.ok && userB.ok);
  const adminKey = admin.apiKey;
  const keyA = userA.apiKey;
  const keyB = userB.apiKey;
  const idA = userA.user.id;
  const idB = userB.user.id;

  // ─── a. Registration ─────────────────────────────────────────
  const regA = await req("POST", "/api/auth/register", { body: { name: "New Shop", contact: "shop-a@example.com" } });
  const regABody = parse(regA.text);
  check("register 201 pending", regA.status === 201 && regABody.ok === true && regABody.registration && regABody.registration.status === "pending", regA.status + " " + regA.text.slice(0, 120));
  check("register body carries no key", !/zc_[0-9a-f]{10,}/.test(regA.text) && !/apiKey/.test(regA.text), regA.text.slice(0, 200));
  const regIdA = regABody.registration && regABody.registration.id;

  const dup = await req("POST", "/api/auth/register", { body: { name: "New Shop Again", contact: "shop-a@example.com" } });
  check("duplicate pending contact 409", dup.status === 409 && parse(dup.text).error === "registration-pending", dup.status + " " + dup.text.slice(0, 120));

  const badName = await req("POST", "/api/auth/register", { body: { name: "", contact: "x@example.com" } });
  check("register empty name 400", badName.status === 400, badName.status + " " + badName.text.slice(0, 120));

  const listNonAdmin = await req("GET", "/api/admin/registrations", { key: keyA });
  check("non-admin list registrations 403", listNonAdmin.status === 403, listNonAdmin.status + " " + listNonAdmin.text.slice(0, 120));

  const listAdmin = await req("GET", "/api/admin/registrations", { key: adminKey });
  const listBody = parse(listAdmin.text);
  check("admin list registrations 200", listAdmin.status === 200 && Array.isArray(listBody.registrations) && listBody.registrations.some((r) => r.id === regIdA && r.status === "pending"), listAdmin.status + " " + listAdmin.text.slice(0, 160));

  const approveNonAdmin = await req("POST", "/api/admin/registrations/" + encodeURIComponent(regIdA) + "/approve", { key: keyA, body: {} });
  check("non-admin approve 403", approveNonAdmin.status === 403, approveNonAdmin.status + " " + approveNonAdmin.text.slice(0, 120));

  const approveUnknown = await req("POST", "/api/admin/registrations/reg_doesnotexist/approve", { key: adminKey, body: {} });
  check("approve unknown registration 404", approveUnknown.status === 404, approveUnknown.status + " " + approveUnknown.text.slice(0, 120));

  const approve = await req("POST", "/api/admin/registrations/" + encodeURIComponent(regIdA) + "/approve", { key: adminKey, body: {} });
  const approveBody = parse(approve.text);
  check("admin approve 200 with key once", approve.status === 200 && approveBody.ok === true && typeof approveBody.apiKey === "string" && approveBody.apiKey.startsWith("zc_") && approveBody.user && approveBody.user.role === "user", approve.status + " " + approve.text.slice(0, 160));
  const newKey = approveBody.apiKey;
  const newUserId = approveBody.user && approveBody.user.id;

  const verify = await req("POST", "/api/auth/verify", { body: { api_key: newKey } });
  const verifyBody = parse(verify.text);
  check("approved key verifies to a session", verify.status === 200 && typeof verifyBody.token === "string" && verifyBody.token.length > 10, verify.status + " " + verify.text.slice(0, 160));

  const chat = await req("POST", "/v1/chat/completions", { key: newKey, body: { messages: [{ role: "user", content: "Say hello" }], user: newUserId } });
  const chatBody = parse(chat.text);
  check("approved key chats 200", chat.status === 200 && chatBody.choices && chatBody.choices[0] && /^ECHO:/.test(chatBody.choices[0].message.content) && chatBody.choices[0].message.content.includes("Say hello"), chat.status + " " + chat.text.slice(0, 200));

  const approveAgain = await req("POST", "/api/admin/registrations/" + encodeURIComponent(regIdA) + "/approve", { key: adminKey, body: {} });
  check("approve decided row 409", approveAgain.status === 409 && parse(approveAgain.text).error === "registration-decided", approveAgain.status + " " + approveAgain.text.slice(0, 120));

  const regB = await req("POST", "/api/auth/register", { body: { name: "Second Shop", contact: "shop-b@example.com" } });
  const regIdB = parse(regB.text).registration && parse(regB.text).registration.id;
  check("second register 201", regB.status === 201 && !!regIdB, regB.status + " " + regB.text.slice(0, 120));
  const rejectB = await req("POST", "/api/admin/registrations/" + encodeURIComponent(regIdB) + "/reject", { key: adminKey, body: {} });
  check("admin reject 200", rejectB.status === 200 && parse(rejectB.text).status === "rejected", rejectB.status + " " + rejectB.text.slice(0, 120));
  const approveRejected = await req("POST", "/api/admin/registrations/" + encodeURIComponent(regIdB) + "/approve", { key: adminKey, body: {} });
  check("approve after reject 409", approveRejected.status === 409 && parse(approveRejected.text).error === "registration-decided", approveRejected.status + " " + approveRejected.text.slice(0, 120));

  // Unit-level rate limits (module directly, own in-memory DB, so
  // the HTTP IP budget below is untouched).
  const { DatabaseSync } = require("node:sqlite");
  const memDb = new DatabaseSync(":memory:");
  registration.ensureTables(memDb);
  const stubCreate = (n) => ({ ok: true, user: { id: "u_unit_" + n }, apiKey: "zc_unit_" + n });
  let unitContactOk = true;
  for (let i = 1; i <= 3; i++) {
    const r = registration.register(memDb, { name: "Unit", contact: "unit@example.com", ip: "10.0.0." + i });
    if (!r.ok) unitContactOk = false;
    const a = registration.approve(memDb, r.registration.id, { createUser: stubCreate, adminId: "admin-unit" });
    if (!a.ok) unitContactOk = false;
  }
  const unitContact4th = registration.register(memDb, { name: "Unit", contact: "unit@example.com", ip: "10.0.0.9" });
  check("unit: contact 3/day limit (4th 429)", unitContactOk && !unitContact4th.ok && unitContact4th.reason === "registration-rate-limited", JSON.stringify(unitContact4th));
  let unitIpOk = true;
  for (let i = 1; i <= 5; i++) {
    const r = registration.register(memDb, { name: "Ip" + i, contact: "ip" + i + "@example.com", ip: "10.0.1.1" });
    if (!r.ok) unitIpOk = false;
  }
  const unitIp6th = registration.register(memDb, { name: "Ip6", contact: "ip6@example.com", ip: "10.0.1.1" });
  check("unit: IP 5/hour limit (6th 429)", unitIpOk && !unitIp6th.ok && unitIp6th.reason === "registration-rate-limited", JSON.stringify(unitIp6th));

  // ─── b. Frontend pages ───────────────────────────────────────
  const chatPage = await req("GET", "/chat", {});
  check("GET /chat 200 html", chatPage.status === 200 && /text\/html/.test(chatPage.headers.get("content-type") || ""), chatPage.status + " " + (chatPage.headers.get("content-type") || ""));
  check("chat page wires userId (AX/AY: authUser id + conversation_id)", chatPage.text.includes("requestPayload.user = String(state.authUser.id)") && chatPage.text.includes("requestPayload.conversation_id = thread.id"), "userId wiring missing");
  check("chat page has no personal defaults", !chatPage.text.includes("sahonsrabon03@gmail.com") && !chatPage.text.includes("sahon os"), "personal default leaked");
  const chatPageQ = await req("GET", "/chat?userId=u_test_123", {});
  check("GET /chat?userId= 200", chatPageQ.status === 200, chatPageQ.status + "");

  const adminPage = await req("GET", "/admin", {});
  check("GET /admin 200 html", adminPage.status === 200 && /text\/html/.test(adminPage.headers.get("content-type") || ""), adminPage.status + " " + (adminPage.headers.get("content-type") || ""));
  check("admin page has no stale route literal", !hasStaleRoute(adminPage.text), "stale /admin/ literal present");
  check("admin page has no dead 5010 base", !adminPage.text.includes("127.0.0.1:5010"), "dead base present");
  check("admin page points at our routes", adminPage.text.includes("/api/admin/providers") && adminPage.text.includes("/api/admin/models") && adminPage.text.includes("/api/admin/users"), "our routes missing");
  check("stale-route guard flags a re-inserted stale path", hasStaleRoute(adminPage.text.replace("/api/admin/models", "/admin/models")), "guard did not flag the stale path");

  // ─── c. MCP user connect ─────────────────────────────────────
  const connectBad = await req("POST", "/api/connectors/messenger/connect", { key: keyA, body: { credentials: { pageAccessToken: PAGE_TOKEN_A } } });
  check("user connect missing fields 400", connectBad.status === 400, connectBad.status + " " + connectBad.text.slice(0, 120));
  const connectUnknown = await req("POST", "/api/connectors/nope/connect", { key: keyA, body: { credentials: {} } });
  check("user connect unknown connector 404", connectUnknown.status === 404, connectUnknown.status + " " + connectUnknown.text.slice(0, 120));

  const connectA = await req("POST", "/api/connectors/messenger/connect", { key: keyA, body: { credentials: { pageAccessToken: PAGE_TOKEN_A, pageId: "111", verifyToken: VERIFY_TOKEN, appSecret: APP_SECRET }, apiBase: STUB_BASE } });
  const connectABody = parse(connectA.text);
  check("user A connects messenger 200", connectA.status === 200 && connectABody.ok === true && connectABody.connector && connectABody.connector.connected === true, connectA.status + " " + connectA.text.slice(0, 160));
  check("user connect answer carries no secret", !connectA.text.includes(PAGE_TOKEN_A) && !connectA.text.includes(APP_SECRET), connectA.text.slice(0, 300));

  const statusA = await req("GET", "/api/connectors/messenger", { key: keyA });
  check("user A status connected, no secret", statusA.status === 200 && parse(statusA.text).connector && parse(statusA.text).connector.connected === true && !statusA.text.includes(PAGE_TOKEN_A), statusA.status + " " + statusA.text.slice(0, 160));
  const statusB = await req("GET", "/api/connectors/messenger", { key: keyB });
  check("user B sees not-connected (never A's row)", statusB.status === 200 && parse(statusB.text).connector && parse(statusB.text).connector.connected === false, statusB.status + " " + statusB.text.slice(0, 160));

  const callWrongUser = await req("POST", "/api/connectors/messenger/call", { key: keyB, body: { userId: idA, action: "send_message", params: { to: "555001", text: "hi" } } });
  check("B calling with A's userId 403", callWrongUser.status === 403, callWrongUser.status + " " + callWrongUser.text.slice(0, 120));

  stubSeen.length = 0;
  const callBNoShared = await req("POST", "/api/connectors/messenger/call", { key: keyB, body: { userId: idB, action: "send_message", params: { to: "555001", text: "hi from B" } } });
  check("B with no own/shared connection 501", callBNoShared.status === 501, callBNoShared.status + " " + callBNoShared.text.slice(0, 120));
  check("stub never saw A's token for B's call", !stubSeen.some((s) => s.token === PAGE_TOKEN_A), JSON.stringify(stubSeen));

  const sharedConnect = await req("POST", "/api/admin/connectors/messenger/connect", { key: adminKey, body: { credentials: { pageAccessToken: PAGE_TOKEN_SHARED, pageId: "111", verifyToken: VERIFY_TOKEN, appSecret: APP_SECRET }, apiBase: STUB_BASE } });
  check("admin connects shared messenger 200", sharedConnect.status === 200 && parse(sharedConnect.text).ok === true, sharedConnect.status + " " + sharedConnect.text.slice(0, 160));

  stubSeen.length = 0;
  const callBShared = await req("POST", "/api/connectors/messenger/call", { key: keyB, body: { userId: idB, action: "send_message", params: { to: "555002", text: "hi from B via shared" } } });
  const callBSharedBody = parse(callBShared.text);
  check("B falls back to shared 200", callBShared.status === 200 && callBSharedBody.ok === true, callBShared.status + " " + callBShared.text.slice(0, 160));
  check("B's call used the shared token", stubSeen.some((s) => s.token === PAGE_TOKEN_SHARED && s.path === "/v21.0/me/messages"), JSON.stringify(stubSeen));

  stubSeen.length = 0;
  const callAOwn = await req("POST", "/api/connectors/messenger/call", { key: keyA, body: { userId: idA, action: "send_message", params: { to: "555003", text: "hi from A via own" } } });
  check("A still uses their own token over shared", callAOwn.status === 200 && stubSeen.some((s) => s.token === PAGE_TOKEN_A && s.path === "/v21.0/me/messages"), callAOwn.status + " " + JSON.stringify(stubSeen));

  const discA = await req("DELETE", "/api/connectors/messenger/disconnect", { key: keyA });
  check("A disconnects own 200", discA.status === 200 && parse(discA.text).ok === true, discA.status + " " + discA.text.slice(0, 120));
  stubSeen.length = 0;
  const callAAfterDisc = await req("POST", "/api/connectors/messenger/call", { key: keyA, body: { userId: idA, action: "send_message", params: { to: "555004", text: "hi from A after disconnect" } } });
  check("A falls back to shared after own disconnect", callAAfterDisc.status === 200 && stubSeen.some((s) => s.token === PAGE_TOKEN_SHARED), callAAfterDisc.status + " " + JSON.stringify(stubSeen));
  const statusAAfter = await req("GET", "/api/connectors/messenger", { key: keyA });
  check("A status after disconnect falls back to shared", statusAAfter.status === 200 && parse(statusAAfter.text).connector && parse(statusAAfter.text).connector.connected === true, statusAAfter.status + " " + statusAAfter.text.slice(0, 160));

  const discB = await req("DELETE", "/api/connectors/messenger/disconnect", { key: keyB });
  check("B disconnect with no own row 404", discB.status === 404, discB.status + " " + discB.text.slice(0, 120));
  const statusBShared = await req("GET", "/api/connectors/messenger", { key: keyB });
  check("shared still connected after B's failed disconnect", statusBShared.status === 200 && parse(statusBShared.text).connector && parse(statusBShared.text).connector.connected === true, statusBShared.status + " " + statusBShared.text.slice(0, 160));

  // Encrypted at rest: the DB row must hold enc:v1: and no plaintext.
  const db = new DatabaseSync(DB_PATH, { readOnly: true });
  const rowA = db.prepare("SELECT credentials FROM connector_configs WHERE name = ? AND user_id = ?").get("messenger", idA);
  check("A's row is gone after disconnect", !rowA, rowA ? "row still present" : "");
  const rowShared = db.prepare("SELECT credentials FROM connector_configs WHERE name = ? AND user_id = ?").get("messenger", "");
  let sharedEncOk = false;
  let sharedLeak = false;
  try {
    const parsed = JSON.parse(String(rowShared && rowShared.credentials || "{}"));
    const vals = Object.values(parsed.values || {});
    sharedEncOk = vals.length > 0 && vals.every((v) => typeof v === "string" && v.startsWith("enc:v1:"));
    sharedLeak = String(rowShared.credentials).includes(PAGE_TOKEN_SHARED) || vals.some((v) => String(v).includes(PAGE_TOKEN_SHARED));
  } catch (_) {
    sharedEncOk = false;
  }
  check("shared row values encrypted at rest (enc:v1:, no plaintext)", sharedEncOk && !sharedLeak, rowShared ? String(rowShared.credentials).slice(0, 60) : "no shared row");
  db.close();

  // ─── HTTP-level IP rate limit (LAST: it spends the budget) ───
  // Inserts so far from this IP: shop-a + shop-b = 2. Three more
  // distinct contacts pass (3, 4, 5); the 6th attempt is 429.
  const rateContacts = ["rate-c@example.com", "rate-d@example.com", "rate-e@example.com", "rate-f@example.com"];
  const rateResults = [];
  for (const contact of rateContacts) {
    const r = await req("POST", "/api/auth/register", { body: { name: "Rate", contact } });
    rateResults.push(r.status);
  }
  check("HTTP IP rate limit: 3 pass then 429", rateResults[0] === 201 && rateResults[1] === 201 && rateResults[2] === 201 && rateResults[3] === 429, JSON.stringify(rateResults));

  console.log("PHASE-AW: " + passed + " passed, " + failed + " failed");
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
