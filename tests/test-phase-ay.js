// Tests for Phase AY (frontend/admin completion + recheck).
// Boots the real server on PORT 5076 with a fresh temp DATA_DIR, a
// canned provider (two custom_N providers serving the same model),
// and a canned DuckDuckGo-shaped search server. Default-account
// credentials are set explicitly via ENV (test-only values).
// Proves:
//   a. Home header Login/Registration/Chat menus; email+password
//      login form; admin page AY sections; chat AY sync markers.
//   b. Email+password login: seeded admin -> role admin + /admin,
//      seeded user -> role user + /chat, mustChangePassword warning
//      flag, generic failure, session verify, API-key auth intact,
//      login rate limiting (429), change-password clears the flag.
//   c. Seed rule: re-seeding with a different password never changes
//      an existing account; last-admin guard (unit DB).
//   d. Admin users CRUD with email+password, duplicate 409, reset,
//      disable/enable, delete; no hash ever returned.
//   e. No-mapping fallback: speech/video/transcription answer honest
//      chat-completion JSON (mapped:false); unknown alias 404;
//      image parts complete with an honest placeholder; mapped
//      audio model -> honest 501 adapter; asked-but-unmapped 400.
//   f. Service mapping multi-select across providers; provider-
//      models catalogue; model test; provider test + sync.
//   g. Agent -> model mapping saved to DB; next chat uses it.
//   h. Per-user conversations: CRUD, ownership 404, auto-persist
//      from chat completion, admin grouped sessions + view/delete.
//   i. Connectors in admin: list/connect/disconnect + who-uses-
//      which usage, no secrets.
//   j. Web search through the gateway (/api/input) with canned
//      search results reaching the reply.
//   k. scripts/setup.sh: bash -n, apt/dnf/pacman branches, dry-run
//      changes nothing.
// Negative controls (seed-overwrite guard, conversation ownership)
// are run by reverting the guard and watching this file fail
// (recorded in the phase doc).
//
// Run: node tests/test-phase-ay.js
"use strict";

const { execFileSync, spawn } = require("child_process");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5076;
const CANNED_PORT = 5193;
const SEARCH_PORT = 5194;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ay-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ay-data-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "minimaxai/minimax-m3.1-flash";
const SECOND_MODEL = "google/gemma-4-31b-it";
const SEARCH_MARKER = "AYSEARCHMARKER";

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
process.env.ADMIN_EMAIL = "ay-admin@example.com";
process.env.ADMIN_PASSWORD = "ay-admin-pass-1";
process.env.DEFAULT_USER_EMAIL = "ay-user@example.com";
process.env.DEFAULT_USER_PASSWORD = "ay-user-pass-1";
process.env.LOGIN_RATE_LIMIT_MAX = "5";
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = REAL_MODEL + "," + SECOND_MODEL;
process.env.CUSTOM_PROVIDER_2_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_2_MODELS = REAL_MODEL;
process.env.GROQ_BASE = "http://127.0.0.1:9/v1";
process.env.GEMINI_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_CLOUD_BASE = "http://127.0.0.1:9";
process.env.WEB_SEARCH_URL = "http://127.0.0.1:" + SEARCH_PORT + "/html/";

const { main, state } = require("../api");
const { createAuth } = require("../modules/auth/auth");
const { DatabaseSync } = require("node:sqlite");

function parse(text) {
  try { return JSON.parse(text); } catch (_) { return {}; }
}

async function req(method, route, opts) {
  const o = opts || {};
  const headers = { connection: "close" };
  if (o.key) headers["x-api-key"] = o.key;
  if (o.token) headers.authorization = "Bearer " + o.token;
  if (o.headers) Object.assign(headers, o.headers);
  let body;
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
  return { status: res.status, text, body: parse(text), headers: res.headers };
}

const seenRequests = [];
const canned = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch (_) { body = {}; }
    const send = (status, payload) => {
      const text = JSON.stringify(payload);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    if (req.method === "GET" && req.url === "/v1/models") {
      return send(200, { object: "list", data: [{ id: REAL_MODEL, object: "model" }, { id: SECOND_MODEL, object: "model" }] });
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      seenRequests.push({ model: body.model || "", messages: body.messages || [] });
      const text = (body.messages || []).map((m) => {
        if (typeof m.content === "string") return m.content;
        if (Array.isArray(m.content)) return m.content.map((p) => (p && p.text) || "").join(" ");
        return "";
      }).join(" ");
      return send(200, {
        id: "chatcmpl-ay-test", object: "chat.completion", created: 0,
        model: body.model || REAL_MODEL,
        choices: [{ index: 0, message: { role: "assistant", content: "ECHO: " + text.slice(0, 8000) }, finish_reason: "stop" }],
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
      });
    }
    return send(404, { error: { message: "not found" } });
  });
});

const searchServer = http.createServer((req, res) => {
  const page = "<html><body>" +
    '<div class="result results_links web-result"><div class="links_main result__body">' +
    '<h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=' +
    encodeURIComponent("https://example.com/ay") + '">' + SEARCH_MARKER + " earbuds Bangladesh</a></h2>" +
    '<a class="result__snippet" href="//duckduckgo.com/l/?uddg=' +
    encodeURIComponent("https://example.com/ay") + '">canned snippet</a>' +
    "</div></div></body></html>";
  res.writeHead(200, { "content-type": "text/html" });
  res.end(page);
});

async function waitHealth(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await req("GET", "/health", {});
      if (res.status === 200 && res.body.ok) return true;
    } catch (_) { /* not up yet */ }
    await sleep(250);
  }
  return false;
}

async function mainTest() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  await new Promise((resolve) => searchServer.listen(SEARCH_PORT, "127.0.0.1", resolve));
  const server = await main();
  check("gateway boots", await waitHealth(30000));

  // ── a. Pages ────────────────────────────────────────────────
  const home = await req("GET", "/", { headers: { accept: "text/html" } });
  check("home has Chat menu", home.text.includes('id="topbar-chat-link"') && home.text.includes('href="/chat"'));
  check("home has Login + Registration menus", home.text.includes("topbar-login-btn") && home.text.includes("Registration"));
  check("home login form email+password", home.text.includes('name="email"') && home.text.includes('name="password"') && home.text.includes("/api/auth/login"));
  check("home keeps API-key login", home.text.includes('name="api_key"') && home.text.includes("/api/auth/verify"));
  check("home redirects by role", home.text.includes("out.data.redirect") && home.text.includes("'/admin'"));
  const homeJson = await req("GET", "/", { headers: { accept: "application/json" } });
  check("JSON index lists AY routes", homeJson.body.endpoints.includes("POST /api/auth/login") &&
    homeJson.body.endpoints.includes("GET /api/chat/conversations") &&
    homeJson.body.endpoints.includes("GET /api/admin/provider-models (admin only)"));
  const adminPage = await req("GET", "/admin", {});
  check("admin has AY sections", ["view-services", "view-agents", "view-connectors", "view-conversations",
    "ayDefaultPwBanner", "loadAyServices", "loadAyAgents", "loadAyConnectors", "loadAyConversations"]
    .every((m) => adminPage.text.includes(m)));
  check("admin model test + playground wired", adminPage.text.includes("/api/admin/models/test") &&
    adminPage.text.includes("data-model-playground") && adminPage.text.includes("/chat?model="));
  const chatPage = await req("GET", "/chat", {});
  check("chat AY sync + preselect markers", chatPage.text.includes("ayChatSync") &&
    chatPage.text.includes("/api/chat/conversations") && chatPage.text.includes("preselectModel"));
  check("chat web search via gateway", chatPage.text.includes("fetchLiveWebSearch") && chatPage.text.includes("/api/input"));

  // ── b. Email+password login ─────────────────────────────────
  const adminLogin = await req("POST", "/api/auth/login", { body: { email: "ay-admin@example.com", password: "ay-admin-pass-1" } });
  check("seeded admin login 200 role admin redirect /admin",
    adminLogin.status === 200 && adminLogin.body.user.role === "admin" && adminLogin.body.redirect === "/admin" &&
    typeof adminLogin.body.token === "string", adminLogin.status + " " + adminLogin.text.slice(0, 160));
  check("seeded admin mustChangePassword warning flag", adminLogin.body.user.mustChangePassword === true);
  check("login response has no hash", !/scrypt\$|password_hash/.test(adminLogin.text));
  const adminToken = adminLogin.body.token;
  const userLogin = await req("POST", "/api/auth/login", { body: { email: "ay-user@example.com", password: "ay-user-pass-1" } });
  check("seeded user login 200 role user redirect /chat",
    userLogin.status === 200 && userLogin.body.user.role === "user" && userLogin.body.redirect === "/chat",
    userLogin.status + " " + userLogin.text.slice(0, 160));
  const userToken = userLogin.body.token;
  const userId = userLogin.body.user.id;
  const wrong = await req("POST", "/api/auth/login", { body: { email: "ay-admin@example.com", password: "wrong-pass" } });
  const unknown = await req("POST", "/api/auth/login", { body: { email: "nobody@example.com", password: "wrong-pass" } });
  check("wrong password generic 401", wrong.status === 401 && wrong.body.reason === "bad-credentials");
  check("unknown email same generic 401", unknown.status === 401 && unknown.body.reason === "bad-credentials");
  const sess = await req("POST", "/api/auth/session", { token: adminToken });
  check("session verify returns role + redirect", sess.status === 200 && sess.body.user.role === "admin" && sess.body.redirect === "/admin");
  const dbAdmin = state.db.prepare("SELECT password_hash FROM users WHERE email = ?").get("ay-admin@example.com");
  check("password stored scrypt-hashed", /^scrypt\$16384\$8\$1\$[0-9a-f]+\$[0-9a-f]+$/.test(dbAdmin.password_hash));

  // API-key auth intact: admin creates a key user, verify works.
  const keyUser = await req("POST", "/api/admin/users", { token: adminToken, body: { name: "ay-key-user", role: "user" } });
  check("admin creates API-key user", keyUser.status === 201 && typeof keyUser.body.apiKey === "string");
  const verify = await req("POST", "/api/auth/verify", { body: { api_key: keyUser.body.apiKey } });
  check("API-key verify still works + redirect", verify.status === 200 && verify.body.redirect === "/chat");

  // Rate limiting: 5 failures lock the 6th, even with right password.
  const victim = await req("POST", "/api/admin/users", {
    token: adminToken,
    body: { name: "ay-victim", email: "ay-victim@example.com", password: "victim-pass-1", role: "user" },
  });
  check("victim user created with email+password", victim.status === 201 && victim.body.user.email === "ay-victim@example.com");
  for (let i = 0; i < 5; i += 1) {
    await req("POST", "/api/auth/login", { body: { email: "ay-victim@example.com", password: "nope-nope" } });
  }
  const locked = await req("POST", "/api/auth/login", { body: { email: "ay-victim@example.com", password: "victim-pass-1" } });
  check("login rate limit 429 after failures", locked.status === 429 && locked.body.error === "too-many-login-attempts",
    locked.status + " " + locked.text.slice(0, 120));

  // ── c. Seed rule + last-admin guard ─────────────────────────
  const reseed = state.auth.seedDefaultAccounts([
    { name: "admin", role: "admin", email: "ay-admin@example.com", password: "totally-different-1" },
    { name: "user", role: "user", email: "ay-user@example.com", password: "totally-different-2" },
  ]);
  check("re-seed creates nothing", reseed.every((a) => a.created === false));
  const stillOld = await req("POST", "/api/auth/login", { body: { email: "ay-admin@example.com", password: "ay-admin-pass-1" } });
  check("existing account password unchanged by re-seed", stillOld.status === 200);
  const notNew = await req("POST", "/api/auth/login", { body: { email: "ay-admin@example.com", password: "totally-different-1" } });
  check("re-seed password does not work", notNew.status === 401);

  const unitDb = new DatabaseSync(":memory:");
  unitDb.exec(fs.readFileSync(path.join(__dirname, "..", "lib", "foundation", "db-schema.sql"), "utf8"));
  const unitAuth = createAuth({ db: unitDb });
  const only = unitAuth.seedDefaultAccounts([{ name: "admin", role: "admin", email: "only@example.com", password: "only-pass-1" }]);
  check("unit seed creates admin", only[0].created === true);
  check("last admin cannot be deleted", unitAuth.deleteUser(only[0].user.id).reason === "last-admin");
  check("last admin cannot be demoted", unitAuth.updateUser(only[0].user.id, { role: "user" }).reason === "last-admin");
  check("last admin cannot be disabled", unitAuth.updateUser(only[0].user.id, { enabled: false }).reason === "last-admin");
  unitDb.close();

  // Change password clears the warning flag; re-seed cannot revert.
  const changed = await req("POST", "/api/auth/change-password", {
    token: userToken, body: { currentPassword: "ay-user-pass-1", newPassword: "ay-user-pass-2" },
  });
  check("change-password 200 clears flag", changed.status === 200 && changed.body.user.mustChangePassword === false,
    changed.status + " " + changed.text.slice(0, 160));
  state.auth.seedDefaultAccounts([{ name: "user", role: "user", email: "ay-user@example.com", password: "ay-user-pass-1" }]);
  const loginNew = await req("POST", "/api/auth/login", { body: { email: "ay-user@example.com", password: "ay-user-pass-2" } });
  check("changed password survives re-seed", loginNew.status === 200);
  const userToken2 = loginNew.body.token;

  // ── d. Admin users CRUD ─────────────────────────────────────
  const list = await req("GET", "/api/admin/users", { token: adminToken });
  check("users list has email, no hash/key material",
    list.status === 200 && list.body.users.some((u) => u.email === "ay-admin@example.com") &&
    !/scrypt\$|password_hash|api_key_hash/.test(list.text));
  const dup = await req("POST", "/api/admin/users", {
    token: adminToken, body: { name: "dup", email: "ay-admin@example.com", password: "dup-pass-1", role: "user" },
  });
  check("duplicate email 409", dup.status === 409 && dup.body.error === "email-taken");
  const crud = await req("POST", "/api/admin/users", {
    token: adminToken, body: { name: "crud", email: "crud@example.com", password: "crud-pass-1", role: "user" },
  });
  const crudId = crud.body.user.id;
  const reset = await req("PUT", "/api/admin/users/" + crudId, { token: adminToken, body: { password: "crud-pass-2" } });
  check("admin reset password", reset.status === 200);
  const crudLogin = await req("POST", "/api/auth/login", { body: { email: "crud@example.com", password: "crud-pass-2" } });
  check("login with reset password", crudLogin.status === 200);
  const disable = await req("PUT", "/api/admin/users/" + crudId, { token: adminToken, body: { enabled: false } });
  check("disable user", disable.status === 200 && disable.body.user.enabled === false);
  const disabledLogin = await req("POST", "/api/auth/login", { body: { email: "crud@example.com", password: "crud-pass-2" } });
  check("disabled user cannot login", disabledLogin.status === 401 && disabledLogin.body.reason === "user-disabled");
  const enable = await req("PUT", "/api/admin/users/" + crudId, { token: adminToken, body: { enabled: true } });
  check("enable user", enable.status === 200 && enable.body.user.enabled === true);
  const del = await req("DELETE", "/api/admin/users/" + crudId, { token: adminToken });
  check("delete user", del.status === 200);
  const nonAdminUsers = await req("GET", "/api/admin/users", { token: userToken2 });
  check("non-admin users list 403", nonAdminUsers.status === 403);

  // ── e. No-mapping fallback (before any audio mapping) ───────
  const speech = await req("POST", "/v1/audio/speech", { token: userToken2, body: { input: "say hello to Barisal" } });
  check("speech no mapping -> honest fallback JSON",
    speech.status === 200 && speech.body.mapped === false && speech.body.fallback === "chat-completion" &&
    speech.body.service === "audio" && typeof speech.body.answer === "string" && speech.body.answer.includes("ECHO"),
    speech.status + " " + speech.text.slice(0, 200));
  const video = await req("POST", "/v1/video/generations", { token: userToken2, body: { prompt: "a boat on the river" } });
  check("video no mapping -> honest fallback JSON",
    video.status === 200 && video.body.mapped === false && video.body.service === "video" &&
    typeof video.body.answer === "string", video.status + " " + video.text.slice(0, 200));
  const trans = await req("POST", "/v1/audio/transcriptions", { token: userToken2, body: { prompt: "transcribe this greeting" } });
  check("transcription no mapping -> honest fallback JSON",
    trans.status === 200 && trans.body.mapped === false && trans.body.service === "audio",
    trans.status + " " + trans.text.slice(0, 200));
  const unknownAlias = await req("POST", "/v1/audio/speech", { token: userToken2, body: { model: "no-such-alias", input: "hi" } });
  check("unknown alias still 404 (no silent substitution)", unknownAlias.status === 404);
  const beforeImg = seenRequests.length;
  const img = await req("POST", "/v1/chat/completions", {
    token: userToken2,
    body: { messages: [{ role: "user", content: [{ type: "text", text: "What is in this image?" }, { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } }] }] },
  });
  check("image chat no mapping completes 200", img.status === 200, img.status + " " + img.text.slice(0, 200));
  const imgReq = seenRequests.slice(beforeImg).find((r) => JSON.stringify(r.messages).includes("no image model is mapped"));
  check("provider got honest placeholder, not the image part",
    !!imgReq && !JSON.stringify(imgReq.messages).includes("image_url"));

  // ── f. Service mapping multi-select + catalogue + tests ─────
  const catalogue = await req("GET", "/api/admin/provider-models", { token: adminToken });
  const catProviders = (catalogue.body.providers || []).map((p) => p.id);
  check("provider-models lists both custom providers",
    catalogue.status === 200 && catProviders.includes("custom_1") && catProviders.includes("custom_2"),
    JSON.stringify(catProviders));
  const catNonAdmin = await req("GET", "/api/admin/provider-models", { token: userToken2 });
  check("provider-models admin-only 403", catNonAdmin.status === 403);
  for (const [provider, model] of [["custom_1", REAL_MODEL], ["custom_2", REAL_MODEL], ["custom_1", SECOND_MODEL]]) {
    const mapped = await req("POST", "/api/admin/services/audio/models", { token: adminToken, body: { provider, model } });
    check("map audio " + provider + "/" + model, mapped.status === 200, mapped.status + " " + mapped.text.slice(0, 120));
  }
  const services = await req("GET", "/api/admin/services", { token: adminToken });
  const audioSvc = (services.body.services || []).find((x) => x.service === "audio");
  check("audio service shows 3 mappings across providers", !!audioSvc && audioSvc.models.length === 3,
    JSON.stringify(audioSvc));
  const mappedSpeech = await req("POST", "/v1/audio/speech", { token: userToken2, body: { input: "hello" } });
  check("mapped audio model -> honest 501 adapter",
    mappedSpeech.status === 501 && mappedSpeech.body.error && mappedSpeech.body.error.code === "not_implemented",
    mappedSpeech.status + " " + mappedSpeech.text.slice(0, 160));
  const unmappedAsk = await req("POST", "/v1/video/generations", { token: userToken2, body: { prompt: "x" } });
  check("video still unmapped -> fallback (mapping is per-service)", unmappedAsk.status === 200 && unmappedAsk.body.mapped === false);
  const unmap = await req("DELETE", "/api/admin/services/audio/models", { token: adminToken, body: { provider: "custom_1", model: SECOND_MODEL } });
  check("unmap one audio model", unmap.status === 200);

  const modelTest = await req("POST", "/api/admin/models/test", { token: adminToken, body: { provider: "custom_1", model: REAL_MODEL } });
  check("model test real call ok alias-safe",
    modelTest.status === 200 && modelTest.body.ok === true && modelTest.body.alias === "cx-care" &&
    typeof modelTest.body.ms === "number" && !modelTest.text.includes(REAL_MODEL),
    modelTest.status + " " + modelTest.text.slice(0, 200));
  const modelTestBad = await req("POST", "/api/admin/models/test", { token: adminToken, body: { provider: "custom_1", model: "nope" } });
  check("model test unknown 404", modelTestBad.status === 404);
  const providerTest = await req("POST", "/api/admin/providers", { token: adminToken, body: { action: "test", id: "custom_1" } });
  check("provider test action ok", providerTest.status === 200 && providerTest.body.ok === true && providerTest.body.count >= 1,
    providerTest.status + " " + providerTest.text.slice(0, 160));
  const sync = await req("POST", "/api/admin/providers", { token: adminToken, body: { action: "sync", id: "custom_1" } });
  check("provider sync ok, env provider probed at its env base URL",
    sync.status === 200 && sync.body.ok === true &&
    sync.body.results && sync.body.results.custom_1 && sync.body.results.custom_1.ok === true &&
    sync.body.results.custom_1.fetched === 2,
    sync.status + " " + sync.text.slice(0, 240));
  const catalogueAfter = await req("GET", "/api/admin/provider-models", { token: adminToken });
  check("catalogue reflects runtime after sync",
    (catalogueAfter.body.providers || []).some((p) => p.id === "custom_1" && p.models.length >= 2));

  // ── g. Agent -> model mapping ───────────────────────────────
  const agentMap = await req("POST", "/api/admin/agents", { token: adminToken, body: { id: "team-heart", model: SECOND_MODEL } });
  check("agent model mapping saved", agentMap.status === 200, agentMap.status + " " + agentMap.text.slice(0, 120));
  const beforeAgent = seenRequests.length;
  const agentChat = await req("POST", "/v1/chat/completions", {
    token: userToken2, body: { messages: [{ role: "user", content: "team coordination please" }] },
  });
  check("chat after agent mapping 200", agentChat.status === 200, agentChat.status + " " + agentChat.text.slice(0, 160));
  check("next chat used the mapped model",
    seenRequests.slice(beforeAgent).some((r) => r.model === SECOND_MODEL),
    JSON.stringify(seenRequests.slice(beforeAgent).map((r) => r.model)));
  await req("POST", "/api/admin/agents", { token: adminToken, body: { id: "team-heart", model: REAL_MODEL } });

  // ── h. Conversations ────────────────────────────────────────
  const conv = await req("POST", "/api/chat/conversations", {
    token: userToken2,
    body: { id: "conv-ay-1", title: "AY thread", messages: [{ role: "user", content: "hello server" }, { role: "assistant", content: "hello user" }] },
  });
  check("create conversation 201", conv.status === 201 && conv.body.conversation.messageCount === 2);
  const convList = await req("GET", "/api/chat/conversations", { token: userToken2 });
  check("list own conversations", convList.status === 200 && convList.body.conversations.some((c) => c.id === "conv-ay-1"));
  const convGet = await req("GET", "/api/chat/conversations/conv-ay-1", { token: userToken2 });
  check("load conversation messages", convGet.status === 200 && convGet.body.messages.length === 2 &&
    convGet.body.messages[0].content === "hello server");
  const otherLogin = await req("POST", "/api/auth/login", { body: { email: "ay-victim@example.com", password: "victim-pass-1" } });
  check("victim login still locked out (limiter holds)", otherLogin.status === 429);
  const other = state.auth.createUser({ name: "ay-other", email: "ay-other@example.com", password: "other-pass-1", role: "user" });
  const otherTokenRes = await req("POST", "/api/auth/login", { body: { email: "ay-other@example.com", password: "other-pass-1" } });
  const otherToken = otherTokenRes.body.token;
  check("other user login", otherTokenRes.status === 200 && other.ok);
  const convOther = await req("GET", "/api/chat/conversations/conv-ay-1", { token: otherToken });
  check("other user conversation 404 (ownership)", convOther.status === 404);
  const convPut = await req("PUT", "/api/chat/conversations/conv-ay-1", {
    token: userToken2,
    body: { title: "AY thread v2", messages: [{ role: "user", content: "updated" }] },
  });
  check("put conversation replaces messages", convPut.status === 200 && convPut.body.conversation.messageCount === 1);
  const convMsg = await req("POST", "/api/chat/conversations/conv-ay-1/messages", {
    token: userToken2, body: { role: "assistant", content: "appended" },
  });
  check("append message 201", convMsg.status === 201);
  const autoChat = await req("POST", "/v1/chat/completions", {
    token: userToken2,
    body: { conversation_id: "conv-ay-auto", messages: [{ role: "user", content: "team hello auto" }] },
  });
  check("chat with conversation_id 200", autoChat.status === 200);
  const autoGet = await req("GET", "/api/chat/conversations/conv-ay-auto", { token: userToken2 });
  check("auto-persisted turn stored server-side",
    autoGet.status === 200 && autoGet.body.messages.length === 2 &&
    autoGet.body.messages[0].content.includes("team hello auto"),
    JSON.stringify(autoGet.body.messages || []));
  const adminSessions = await req("GET", "/api/admin/sessions", { token: adminToken });
  const grouped = (adminSessions.body.users || []).find((g) => g.user.id === userId);
  check("admin sessions grouped by user with conversations",
    adminSessions.status === 200 && !!grouped && grouped.conversations.some((c) => c.id === "conv-ay-1") &&
    grouped.loginSessions.length >= 1 && !/sess_[0-9a-f]{10,}/.test(adminSessions.text));
  const adminConv = await req("GET", "/api/admin/conversations/conv-ay-1", { token: adminToken });
  check("admin views conversation", adminConv.status === 200 && adminConv.body.messages.length === 2);
  const adminConvNonAdmin = await req("GET", "/api/admin/conversations/conv-ay-1", { token: userToken2 });
  check("admin conversation route 403 for user", adminConvNonAdmin.status === 403);
  const adminDel = await req("DELETE", "/api/admin/conversations/conv-ay-auto", { token: adminToken });
  check("admin deletes conversation", adminDel.status === 200);
  const convDel = await req("DELETE", "/api/chat/conversations/conv-ay-1", { token: userToken2 });
  check("user deletes own conversation", convDel.status === 200);

  // ── i. Connectors ───────────────────────────────────────────
  const connList = await req("GET", "/api/admin/connectors", { token: adminToken });
  check("admin connectors list 3", connList.status === 200 && connList.body.connectors.length === 3);
  const connConnect = await req("POST", "/api/admin/connectors/messenger/connect", {
    token: adminToken,
    body: { credentials: { pageAccessToken: "AY_PAGE_TOKEN", pageId: "12345", verifyToken: "AY_VERIFY", appSecret: "AY_SECRET" } },
  });
  check("admin connects messenger", connConnect.status === 200 && connConnect.body.connector.connected === true,
    connConnect.status + " " + connConnect.text.slice(0, 160));
  check("connect response carries no secret", !connConnect.text.includes("AY_PAGE_TOKEN") && !connConnect.text.includes("AY_SECRET"));
  const userConn = await req("POST", "/api/connectors/whatsapp/connect", {
    token: userToken2,
    body: { credentials: { accessToken: "AY_WA_TOKEN", phoneNumberId: "999", verifyToken: "AY_WA_VERIFY" } },
  });
  check("user connects own whatsapp", userConn.status === 200, userConn.status + " " + userConn.text.slice(0, 160));
  const usage = await req("GET", "/api/admin/connector-usage", { token: adminToken });
  check("connector usage shows shared + own scopes",
    usage.status === 200 &&
    usage.body.usage.some((u) => u.connector === "messenger" && u.scope === "shared") &&
    usage.body.usage.some((u) => u.connector === "whatsapp" && u.scope === "own" && u.userId === userId),
    JSON.stringify(usage.body.usage || []));
  check("usage carries no secrets", !/AY_PAGE_TOKEN|AY_WA_TOKEN|AY_SECRET|enc:v1:/.test(usage.text));
  const connDisconnect = await req("DELETE", "/api/admin/connectors/messenger/disconnect", { token: adminToken });
  check("admin disconnects messenger", connDisconnect.status === 200);

  // ── j. Web search through the gateway ───────────────────────
  const search = await req("POST", "/api/input", { token: userToken2, body: { input: "search the web for earbuds Bangladesh" } });
  check("web search reply carries canned result",
    search.status === 200 && typeof search.body.reply === "string" && search.body.reply.includes(SEARCH_MARKER),
    search.status + " " + search.text.slice(0, 200));

  // ── k. setup.sh ─────────────────────────────────────────────
  const setupPath = path.join(__dirname, "..", "scripts", "setup.sh");
  const setupText = fs.readFileSync(setupPath, "utf8");
  execFileSync("bash", ["-n", setupPath]);
  check("setup.sh bash -n ok", true);
  check("setup.sh has apt/dnf/pacman branches",
    setupText.includes("apt-get") && setupText.includes("dnf") && setupText.includes("pacman"));
  check("setup.sh guarded + idempotent markers",
    setupText.includes("--dry-run") && setupText.includes("never overwritten") &&
    setupText.includes("caddy-render.js") && setupText.includes("--start-all"));
  const caddyLocal = path.join(__dirname, "..", "deploy", "Caddyfile.local");
  const caddyLocalBefore = fs.existsSync(caddyLocal);
  const dry = execFileSync("bash", [setupPath, "--dry-run"], { encoding: "utf8" });
  check("setup dry-run ok + plan", dry.includes("SETUP_DRY_RUN_OK") && dry.includes("PLAN"));
  check("setup dry-run changed nothing", fs.existsSync(caddyLocal) === caddyLocalBefore);

  // ── l. Upgrade boot on a pre-AY database ────────────────────
  // A database created before email/password login has a users
  // table with no email column. Boot must migrate it in place
  // (ensureUserColumns) instead of crashing in the schema step,
  // seed the default admin, and preserve existing rows.
  const upRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ay-up-root-"));
  const upData = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ay-up-data-"));
  const upDbPath = path.join(upData, "models.db");
  const preDb = new DatabaseSync(upDbPath);
  preDb.exec("CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL," +
    " api_key_hash TEXT NOT NULL UNIQUE, role TEXT NOT NULL DEFAULT 'user'," +
    " enabled INTEGER DEFAULT 1, created_at INTEGER DEFAULT 0," +
    " last_used_at INTEGER DEFAULT 0)");
  preDb.prepare("INSERT INTO users (id, name, api_key_hash, role) VALUES (?, ?, ?, ?)")
    .run("pre-ay-user", "Pre AY User", "pre-ay-key-hash", "user");
  preDb.close();
  const upPort = 5077;
  const child = spawn(process.execPath, [path.join(__dirname, "..", "api.js")], {
    env: Object.assign({}, process.env, {
      PORT: String(upPort),
      BIND_HOST: "127.0.0.1",
      APP_ROOT: upRoot,
      DATA_DIR: upData,
      DB_SQLITE_PATH: upDbPath,
      ADMIN_EMAIL: "ay-up-admin@example.com",
      ADMIN_PASSWORD: "ay-up-admin-pass",
      DEFAULT_USER_EMAIL: "ay-up-user@example.com",
      DEFAULT_USER_PASSWORD: "ay-up-user-pass",
      CUSTOM_PROVIDER_1_URL: "http://127.0.0.1:9/v1",
      CUSTOM_PROVIDER_1_MODELS: REAL_MODEL,
      CUSTOM_PROVIDER_2_URL: "http://127.0.0.1:9/v1",
      CUSTOM_PROVIDER_2_MODELS: REAL_MODEL,
      GROQ_BASE: "http://127.0.0.1:9/v1",
      GEMINI_BASE: "http://127.0.0.1:9",
      OLLAMA_BASE: "http://127.0.0.1:9",
      OLLAMA_CLOUD_BASE: "http://127.0.0.1:9",
      WEB_SEARCH_URL: "http://127.0.0.1:9/html/",
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let childLog = "";
  child.stdout.on("data", (d) => { childLog += d; });
  child.stderr.on("data", (d) => { childLog += d; });
  let upHealth = 0;
  for (let i = 0; i < 50 && upHealth !== 200; i++) {
    await sleep(200);
    try {
      const r = await fetch("http://127.0.0.1:" + upPort + "/health");
      upHealth = r.status;
      await r.text();
    } catch (_) { /* not up yet */ }
    if (child.exitCode !== null) break;
  }
  check("upgrade boot on pre-AY DB reaches health", upHealth === 200,
    "health=" + upHealth + " exit=" + child.exitCode + " log tail: " + childLog.slice(-300));
  let upLogin = { status: 0, body: {} };
  if (upHealth === 200) {
    const r = await fetch("http://127.0.0.1:" + upPort + "/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "ay-up-admin@example.com", password: "ay-up-admin-pass" }),
    });
    upLogin = { status: r.status, body: parse(await r.text()) };
  }
  check("seeded admin logs in on upgraded DB",
    upLogin.status === 200 && !!upLogin.body.user && upLogin.body.user.role === "admin",
    upLogin.status + " " + JSON.stringify(upLogin.body).slice(0, 200));
  child.kill("SIGTERM");
  await sleep(300);
  const postDb = new DatabaseSync(upDbPath, { readOnly: true });
  const upCols = postDb.prepare("PRAGMA table_info(users)").all().map((c) => c.name);
  const preRow = postDb.prepare("SELECT id, email FROM users WHERE id = ?").get("pre-ay-user");
  postDb.close();
  check("migration added email column in place", upCols.includes("email"), upCols.join(","));
  check("pre-AY user row preserved", !!preRow && preRow.email === "", JSON.stringify(preRow));

  server.close();
  canned.close();
  searchServer.close();
  console.log("passed=" + passed + " failed=" + failed);
  if (failed > 0) process.exit(1);
}

mainTest().catch((e) => {
  console.error("FAIL: uncaught " + (e && e.stack ? e.stack : e));
  console.log("passed=" + passed + " failed=" + (failed + 1));
  process.exit(1);
});
