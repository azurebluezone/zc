// Tests for Phase AV (dual-route connectors: facebook-ads, messenger,
// whatsapp). Boots the real server on PORT 5073 with a fresh temp
// DATA_DIR, a canned provider, and a LOCAL stub Graph API server —
// no live Meta call is ever made. Proves:
//   a. Admin connect/status/disconnect: unknown connector 404, bad
//      credential shape 400 (missing + unknown field), non-admin 403,
//      connect answers the public status only (no secret anywhere in
//      the body), credentials are encrypted at rest ("enc:v1:").
//   b. Customer endpoint scoping: own userId ok, another user's id
//      403, admin may call for any userId, missing userId 400,
//      unknown connector 404, unknown action 400, admin-only action
//      (facebook-ads create_campaign) 403.
//   c. Reads through the stub: facebook-ads list_campaigns +
//      insights return stub data; the stub proves the right token
//      arrived (a wrong token gets 403 from the stub).
//   d. Messenger send_message through the stub; WhatsApp 24h window:
//      text outside the window is 400, a template passes, and after
//      a signed inbound webhook the text passes.
//   e. Webhooks: GET verify returns the challenge on the right token
//      and 403 on a wrong one; POST with a bad signature is 403;
//      a good signature stores the event (admin events list shows
//      it) and updates the WhatsApp window.
//   f. Fail-closed: disconnect whatsapp, then the customer call is
//      501 connector-not-connected; reconnect restores it.
//   g. Facebook-ads MCP: after admin connect the stdio child runs
//      and /api/config/mcp lists facebook-ads with 29 tools; after
//      disconnect the child is gone.
//   h. Audit: connector_audit_log rows exist for the calls above and
//      no row — and no admin response — contains a test token.
//
// Run: node tests/test-phase-av.js
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5073;
const CANNED_PORT = 5187;
const STUB_PORT = 5190;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-av-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-av-data-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "minimaxai/minimax-m3.1-flash";
const STUB_BASE = "http://127.0.0.1:" + STUB_PORT;

const ADS_TOKEN = "test-fb-token-ads";
const PAGE_TOKEN = "test-page-token";
const WA_TOKEN = "test-wa-token";
const APP_SECRET = "test-app-secret";
const VERIFY_TOKEN = "test-verify-token";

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

// ─── Canned provider (boot seed only) ──────────────────────────
const canned = http.createServer((req, res) => {
  const send = (status, payload) => {
    const text = JSON.stringify(payload);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
    res.end(text);
  };
  if (req.method === "GET" && req.url === "/v1/models") {
    return send(200, { object: "list", data: [{ id: REAL_MODEL, object: "model" }] });
  }
  return send(404, { error: { message: "not found" } });
});

// ─── Stub Graph API ────────────────────────────────────────────
// Records every call; a wrong access_token is a 403 (proves the
// gateway really sends the admin-connected token).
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
    stubSeen.push({ method: req.method, path: url.pathname, token: url.searchParams.get("access_token"), body });
    const send = (status, payload) => {
      const text = JSON.stringify(payload);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    const token = url.searchParams.get("access_token");
    const expect = (t) => {
      if (token !== t) return send(403, { error: { message: "bad token", code: 190 } });
      return null;
    };
    if (req.method === "GET" && url.pathname === "/v21.0/act_123456/campaigns") {
      if (expect(ADS_TOKEN)) return;
      return send(200, { data: [{ id: "camp1", name: "Test Campaign", status: "PAUSED", objective: "OUTCOME_SALES" }] });
    }
    if (req.method === "GET" && url.pathname === "/v21.0/act_123456/insights") {
      if (expect(ADS_TOKEN)) return;
      return send(200, { data: [{ impressions: "100", clicks: "5", spend: "1.20" }] });
    }
    if (req.method === "POST" && url.pathname === "/v21.0/me/messages") {
      if (expect(PAGE_TOKEN)) return;
      return send(200, { message_id: "mid.123" });
    }
    if (req.method === "POST" && url.pathname === "/v21.0/999888/messages") {
      if (expect(WA_TOKEN)) return;
      return send(200, { messages: [{ id: "wamid.123" }] });
    }
    return send(404, { error: { message: "not found", code: 404 } });
  });
});

function sign(rawBody) {
  return "sha256=" + crypto.createHmac("sha256", APP_SECRET).update(rawBody).digest("hex");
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

  const admin = state.auth.createUser({ name: "phaseav-admin", role: "admin" });
  const user = state.auth.createUser({ name: "phaseav-user", role: "user" });
  const user2 = state.auth.createUser({ name: "phaseav-user2", role: "user" });
  check("test users created", admin.ok && user.ok && user2.ok);
  const adminKey = admin.apiKey;
  const userKey = user.apiKey;
  const userId = user.user.id;
  const user2Id = user2.user.id;

  const noSecret = (text) => !text.includes(ADS_TOKEN) && !text.includes(PAGE_TOKEN) && !text.includes(WA_TOKEN) && !text.includes(APP_SECRET);

  // ── a. admin list + validation ───────────────────────────────
  const list = await req("GET", "/api/admin/connectors", { key: adminKey });
  const listBody = parse(list.text);
  check("a: GET /api/admin/connectors answers 200", list.status === 200, "status=" + list.status);
  check("a: three connectors listed, none connected", (listBody.connectors || []).length === 3 && (listBody.connectors || []).every((c) => c.connected === false), list.text.slice(0, 300));
  check("a: list response carries no secret", noSecret(list.text));
  const listUser = await req("GET", "/api/admin/connectors", { key: userKey });
  check("a: non-admin list is 403", listUser.status === 403, "status=" + listUser.status);
  const badName = await req("POST", "/api/admin/connectors/nope/connect", { key: adminKey, body: { credentials: {} } });
  check("a: unknown connector connect is 404", badName.status === 404, "status=" + badName.status);
  const missing = await req("POST", "/api/admin/connectors/messenger/connect", { key: adminKey, body: { credentials: { pageAccessToken: PAGE_TOKEN } } });
  check("a: missing credential fields is 400 with the list", missing.status === 400 && JSON.stringify(parse(missing.text).missing || []) === JSON.stringify(["pageId", "verifyToken"]), missing.text.slice(0, 200));
  const unknownField = await req("POST", "/api/admin/connectors/messenger/connect", { key: adminKey, body: { credentials: { pageAccessToken: PAGE_TOKEN, pageId: "111", verifyToken: VERIFY_TOKEN, password: "x" } } });
  check("a: unknown credential field is 400", unknownField.status === 400 && parse(unknownField.text).error === "unknown-credential-field", unknownField.text.slice(0, 200));

  // ── connect all three (ads connect also spawns the MCP child) ─
  const adsConnect = await req("POST", "/api/admin/connectors/facebook-ads/connect", { key: adminKey, body: { credentials: { accessToken: ADS_TOKEN, adAccountId: "123456" }, apiBase: STUB_BASE } });
  check("a: facebook-ads connect is 200 + connected", adsConnect.status === 200 && parse(adsConnect.text).connector.connected === true, adsConnect.text.slice(0, 300));
  check("a: connect response carries no secret", noSecret(adsConnect.text));
  check("a: connect response shows the plain id field", parse(adsConnect.text).connector.fields.adAccountId === "123456", adsConnect.text.slice(0, 200));
  const msgrConnect = await req("POST", "/api/admin/connectors/messenger/connect", { key: adminKey, body: { credentials: { pageAccessToken: PAGE_TOKEN, pageId: "111", verifyToken: VERIFY_TOKEN, appSecret: APP_SECRET }, apiBase: STUB_BASE } });
  check("a: messenger connect is 200", msgrConnect.status === 200 && parse(msgrConnect.text).connector.connected === true, msgrConnect.text.slice(0, 300));
  const waConnect = await req("POST", "/api/admin/connectors/whatsapp/connect", { key: adminKey, body: { credentials: { accessToken: WA_TOKEN, phoneNumberId: "999888", verifyToken: VERIFY_TOKEN, appSecret: APP_SECRET }, apiBase: STUB_BASE } });
  check("a: whatsapp connect is 200", waConnect.status === 200 && parse(waConnect.text).connector.connected === true, waConnect.text.slice(0, 300));

  // Encrypted at rest: the DB row holds "enc:v1:" and no plaintext.
  const row = state.db.prepare("SELECT credentials FROM connector_configs WHERE name = 'messenger'").get();
  check("a: credentials encrypted at rest", typeof row.credentials === "string" && row.credentials.includes("enc:v1:") && !row.credentials.includes(PAGE_TOKEN), (row.credentials || "").slice(0, 120));

  // ── g. facebook-ads MCP child ────────────────────────────────
  const mcpCfg = parse((await req("GET", "/api/config/mcp", { key: adminKey })).text);
  const adsServer = (mcpCfg.servers || []).find((s) => s.name === "facebook-ads");
  check("g: facebook-ads MCP server listed after connect", !!adsServer, JSON.stringify((mcpCfg.servers || []).map((s) => s.name)));
  check("g: facebook-ads MCP server connected with 29 tools", !!adsServer && adsServer.status === "connected" && adsServer.tools === 29, JSON.stringify(adsServer || null));

  // ── b. customer endpoint scoping ─────────────────────────────
  const noUserId = await req("POST", "/api/connectors/messenger/call", { key: userKey, body: { action: "send_message", params: { to: "555", text: "hi" } } });
  check("b: missing userId is 400", noUserId.status === 400, "status=" + noUserId.status);
  const wrongUser = await req("POST", "/api/connectors/messenger/call", { key: userKey, body: { userId: user2Id, action: "send_message", params: { to: "555", text: "hi" } } });
  check("b: another user's id is 403", wrongUser.status === 403 && parse(wrongUser.text).reason === "userId-mismatch", wrongUser.text.slice(0, 200));
  const noKey = await req("POST", "/api/connectors/messenger/call", { body: { userId, action: "send_message", params: { to: "555", text: "hi" } } });
  check("b: no key is 401", noKey.status === 401, "status=" + noKey.status);
  const badConn = await req("POST", "/api/connectors/nope/call", { key: userKey, body: { userId, action: "send_message", params: {} } });
  check("b: unknown connector call is 404", badConn.status === 404, "status=" + badConn.status);
  const badAction = await req("POST", "/api/connectors/messenger/call", { key: userKey, body: { userId, action: "explode", params: {} } });
  check("b: unknown action is 400", badAction.status === 400, "status=" + badAction.status);
  const adminOnly = await req("POST", "/api/connectors/facebook-ads/call", { key: userKey, body: { userId, action: "create_campaign", params: {} } });
  check("b: admin-only ads action via customer endpoint is 403", adminOnly.status === 403 && parse(adminOnly.text).error === "admin-only-action", adminOnly.text.slice(0, 200));

  // ── c. ads reads through the stub ────────────────────────────
  const camps = await req("POST", "/api/connectors/facebook-ads/call", { key: userKey, body: { userId, action: "list_campaigns", params: {} } });
  check("c: list_campaigns is 200 with stub data", camps.status === 200 && (parse(camps.text).data || [])[0] && parse(camps.text).data[0].id === "camp1", camps.text.slice(0, 300));
  const ins = await req("POST", "/api/connectors/facebook-ads/call", { key: userKey, body: { userId, action: "insights", params: {} } });
  check("c: insights is 200 with stub data", ins.status === 200 && (parse(ins.text).data || [])[0] && parse(ins.text).data[0].impressions === "100", ins.text.slice(0, 300));
  check("c: stub saw the ads token", stubSeen.some((s) => s.path.includes("/act_123456/campaigns") && s.token === ADS_TOKEN));

  // ── messenger send ───────────────────────────────────────────
  const msgr = await req("POST", "/api/connectors/messenger/call", { key: userKey, body: { userId, action: "send_message", params: { to: "555001", text: "hello from the shop" } } });
  check("d: messenger send_message is 200 with message id", msgr.status === 200 && parse(msgr.text).messageId === "mid.123", msgr.text.slice(0, 300));
  check("d: stub saw the page token", stubSeen.some((s) => s.path === "/v21.0/me/messages" && s.token === PAGE_TOKEN));
  const msgrAdmin = await req("POST", "/api/connectors/messenger/call", { key: adminKey, body: { userId, action: "send_message", params: { to: "555002", text: "admin for user" } } });
  check("d: admin may call for any userId", msgrAdmin.status === 200, "status=" + msgrAdmin.status);

  // ── d. whatsapp window rule ──────────────────────────────────
  const waOutside = await req("POST", "/api/connectors/whatsapp/call", { key: userKey, body: { userId, action: "send_message", params: { to: "8801711111111", text: "outside window" } } });
  check("d: whatsapp text outside 24h is 400", waOutside.status === 400 && parse(waOutside.text).error === "outside-24h-window", waOutside.text.slice(0, 300));
  const waTemplate = await req("POST", "/api/connectors/whatsapp/call", { key: userKey, body: { userId, action: "send_message", params: { to: "8801711111111", template: "order_update" } } });
  check("d: whatsapp template outside window passes", waTemplate.status === 200 && parse(waTemplate.text).messageId === "wamid.123", waTemplate.text.slice(0, 300));

  // ── e. webhooks ──────────────────────────────────────────────
  const verifyOk = await req("GET", "/api/connectors/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=" + VERIFY_TOKEN + "&hub.challenge=CHALLENGE-1", {});
  check("e: webhook GET verify returns the challenge", verifyOk.status === 200 && verifyOk.text === "CHALLENGE-1", "status=" + verifyOk.status + " text=" + verifyOk.text.slice(0, 100));
  const verifyBad = await req("GET", "/api/connectors/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=CHALLENGE-1", {});
  check("e: webhook GET verify with wrong token is 403", verifyBad.status === 403, "status=" + verifyBad.status);
  const waPayload = JSON.stringify({ object: "whatsapp_business_account", entry: [{ changes: [{ value: { messages: [{ from: "8801711111111", id: "wamid-in-1", type: "text", text: { body: "my order status?" }, timestamp: "1790000000" }] } }] }] });
  const waBadSig = await req("POST", "/api/connectors/whatsapp/webhook", { headers: { "x-hub-signature-256": "sha256=deadbeef", "content-type": "application/json" }, body: Buffer.from(waPayload) });
  check("e: webhook POST with bad signature is 403", waBadSig.status === 403, "status=" + waBadSig.status);
  const waGood = await req("POST", "/api/connectors/whatsapp/webhook", { headers: { "x-hub-signature-256": sign(waPayload), "content-type": "application/json" }, body: Buffer.from(waPayload) });
  check("e: webhook POST with good signature stores 1 event", waGood.status === 200 && parse(waGood.text).stored === 1, waGood.text.slice(0, 200));
  const waTextNow = await req("POST", "/api/connectors/whatsapp/call", { key: userKey, body: { userId, action: "send_message", params: { to: "8801711111111", text: "your order is on the way" } } });
  check("d: whatsapp text inside 24h passes after inbound", waTextNow.status === 200 && parse(waTextNow.text).messageId === "wamid.123", waTextNow.text.slice(0, 300));

  const msgrPayload = JSON.stringify({ object: "page", entry: [{ messaging: [{ sender: { id: "555001" }, message: { mid: "mid-in-1", text: "hi shop" } }] }] });
  const msgrGood = await req("POST", "/api/connectors/messenger/webhook", { headers: { "x-hub-signature-256": sign(msgrPayload), "content-type": "application/json" }, body: Buffer.from(msgrPayload) });
  check("e: messenger webhook POST stores 1 event", msgrGood.status === 200 && parse(msgrGood.text).stored === 1, msgrGood.text.slice(0, 200));

  const events = await req("GET", "/api/admin/connectors/whatsapp/events", { key: adminKey });
  const evBody = parse(events.text);
  check("e: admin events list shows the inbound message", events.status === 200 && (evBody.events || []).some((e) => e.from_id === "8801711111111" && e.payload.text === "my order status?"), events.text.slice(0, 300));
  const eventsUser = await req("GET", "/api/admin/connectors/whatsapp/events", { key: userKey });
  check("e: non-admin events list is 403", eventsUser.status === 403, "status=" + eventsUser.status);

  // ── f. fail-closed after disconnect ──────────────────────────
  const waDisc = await req("DELETE", "/api/admin/connectors/whatsapp/disconnect", { key: adminKey });
  check("f: whatsapp disconnect is 200", waDisc.status === 200 && parse(waDisc.text).connected === false, waDisc.text.slice(0, 200));
  const waGone = await req("POST", "/api/connectors/whatsapp/call", { key: userKey, body: { userId, action: "send_message", params: { to: "8801711111111", template: "order_update" } } });
  check("f: call after disconnect is 501", waGone.status === 501 && parse(waGone.text).error === "connector-not-connected", waGone.text.slice(0, 200));
  const waBack = await req("POST", "/api/admin/connectors/whatsapp/connect", { key: adminKey, body: { credentials: { accessToken: WA_TOKEN, phoneNumberId: "999888", verifyToken: VERIFY_TOKEN, appSecret: APP_SECRET }, apiBase: STUB_BASE } });
  check("f: reconnect restores whatsapp", waBack.status === 200 && parse(waBack.text).connector.connected === true, waBack.text.slice(0, 200));

  // ── g. ads disconnect stops the MCP child ────────────────────
  const adsDisc = await req("DELETE", "/api/admin/connectors/facebook-ads/disconnect", { key: adminKey });
  check("g: facebook-ads disconnect is 200", adsDisc.status === 200, "status=" + adsDisc.status);
  await sleep(500);
  const mcpAfter = parse((await req("GET", "/api/config/mcp", { key: adminKey })).text);
  check("g: facebook-ads MCP server gone after disconnect", !(mcpAfter.servers || []).some((s) => s.name === "facebook-ads"), JSON.stringify((mcpAfter.servers || []).map((s) => s.name)));

  // ── h. audit log ─────────────────────────────────────────────
  const auditRows = state.db.prepare("SELECT user_id, connector, action, ok, reason FROM connector_audit_log").all();
  check("h: audit log has rows", auditRows.length >= 10, "rows=" + auditRows.length);
  check("h: audit log holds no secret", !JSON.stringify(auditRows).includes(ADS_TOKEN) && !JSON.stringify(auditRows).includes(PAGE_TOKEN) && !JSON.stringify(auditRows).includes(WA_TOKEN));
  check("h: audit log has both ok and failed calls", auditRows.some((r) => r.ok === 1) && auditRows.some((r) => r.ok === 0));

  try {
    server.close();
  } catch (_) {
    /* already closed */
  }
  try {
    stub.close();
  } catch (_) {
    /* already closed */
  }
  try {
    canned.close();
  } catch (_) {
    /* already closed */
  }
  console.log("PHASE-AV: " + passed + " passed, " + failed + " failed");
  process.exit(failed === 0 ? 0 : 1);
}

mainTest().catch((e) => {
  console.error("PHASE-AV ERROR: " + (e && e.stack ? e.stack : String(e)));
  process.exit(1);
});
