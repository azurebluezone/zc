// Tests for Step 3 (leak fixes) — every route that leaked a real model name,
// a provider error, an IP, a working dir or a personal email now returns a
// safe value. Boots the real server on a test port with a fresh temp
// DATA_DIR, a canned provider (a local HTTP server that answers like
// OpenAI) and a served model whose real name is
// "nvidia/nemotron-3.5-bolt-e4b" (alias "code-arch", persona code-guru).
//
// Run: node tests/test-leak-fixes.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5100;
const CANNED_PORT = 5101;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-leak-fixes-"));
const REAL_MODEL = "nvidia/nemotron-3.5-bolt-e4b";
const ALIAS = "code-arch";
const SECRET = "sk-secret-123-should-never-leave";

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.DATA_DIR = DATA_DIR;
// The canned provider serves the real model (alias code-arch).
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = REAL_MODEL;

const { main, state, callModel } = require("../api");
const { ensureSyllabus } = require("../modules/syllabus");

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
function noRealName(name, body) {
  // The real model name (and the secret) must not appear anywhere in a
  // response body, in any field, at any depth.
  const text = JSON.stringify(body);
  return !text.includes(REAL_MODEL) && !text.includes(SECRET);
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

// The canned provider: answers like OpenAI. When the messages contain the
// marker, it returns a provider error carrying a secret (for M1); otherwise
// it returns an answer that names the real model (for M5/L4).
const canned = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch (_) { body = {}; }
    const text = JSON.stringify(body);
    if (text.includes("TRIGGER-PROVIDER-ERROR")) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid API key " + SECRET, type: "auth" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "chatcmpl-test", object: "chat.completion", created: 0, model: REAL_MODEL,
      choices: [{
        index: 0,
        message: { role: "assistant", content: "I am " + REAL_MODEL + ", the model that answered." },
        finish_reason: "stop",
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
});

async function mainTest() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();

  const admin = state.auth.createUser({ name: "leak-admin", role: "admin" });
  const user = state.auth.createUser({ name: "leak-user", role: "user" });
  check("test users created", admin.ok && user.ok);
  const adminKey = admin.apiKey;
  const userKey = user.apiKey;

  // A session carrying identifying data (H4), and a project (M3).
  // Phase AO: the session belongs to the test user — GET
  // /api/sessions/{id} only answers its owner (or an admin).
  const session = state.sessions.createSession(user.user.id, "test-editor", "203.0.113.7", null, {
    working_dir: "/home/someone/secret-shop",
    user_agent: "TestAgent/1.0",
    device_info: "Pixel 8",
    os_platform: "android",
    editor_version: "9.9",
  });
  check("registry session created", !!session && !!session.id);
  const proj = await state.workingDir.createProject({ name: "leak-test" });
  ensureSyllabus(proj.workingDir, { agents: [] });
  check("project created", fs.existsSync(proj.workingDir));

  // H1: /v1/models returns aliases, never a real name, no api_model field.
  const models = await get("/v1/models", userKey);
  check("H1 models 200", models.status === 200 && Array.isArray(models.body.data));
  check("H1 models alias only",
    models.body.data.length > 0 &&
    models.body.data.every((m) => m.id === ALIAS && !("api_model" in m)));
  check("H1 models no real name", noRealName("H1", models.body));
  // The same rule on the alias list route.
  const normList = await get("/api/normalize-list", userKey);
  check("H1 normalize-list aliases",
    normList.status === 200 && Array.isArray(normList.body.models) &&
    normList.body.models.includes(ALIAS));
  check("H1 normalize-list no real name", noRealName("H1-list", normList.body));

  // H2: /api/agents returns the alias per agent, never a real model name.
  const agents = await get("/api/agents", userKey);
  check("H2 agents 200", agents.status === 200 && Array.isArray(agents.body.agents));
  const guru = (agents.body.agents || []).find((a) => a.id === "code-guru");
  check("H2 code-guru model is alias", !!guru && guru.model === ALIAS);
  check("H2 agents no real name", noRealName("H2", agents.body));

  // H3: public /health carries no provider lastError (even after a failure).
  state.health.markFailure("custom_1", "Invalid API key " + SECRET);
  const health = await get("/health");
  check("H3 health public", health.status === 200 && health.body.ok === true);
  const prov = (health.body.providers || {}).custom_1 || {};
  check("H3 health no lastError", !("lastError" in prov));
  check("H3 health no real name/secret", noRealName("H3", health.body));
  // The same on /api/rate-limit (authed); the admin route keeps lastError.
  const rl = await get("/api/rate-limit", userKey);
  check("H3 rate-limit no lastError",
    rl.status === 200 && !("lastError" in ((rl.body.providers || {}).custom_1 || {})));
  const adminRl = await get("/api/admin/rate-limits", adminKey);
  check("H3 admin rate-limits keeps lastError",
    adminRl.status === 200 &&
    ((adminRl.body.providers || {}).custom_1 || {}).lastError === "Invalid API key " + SECRET);

  // H4 + M4: /api/sessions strips IP + metadata; store stats drop archive_dir.
  const sessions = await get("/api/sessions", userKey);
  check("H4 sessions 200", sessions.status === 200 && Array.isArray(sessions.body.sessions));
  const listed = (sessions.body.sessions || []).find((s) => s.id === session.id);
  check("H4 session stripped", !!listed && !("ip" in listed) && !("metadata" in listed));
  check("H4 sessions no real data", noRealName("H4", sessions.body) &&
    !JSON.stringify(sessions.body).includes("203.0.113.7") &&
    !JSON.stringify(sessions.body).includes("/home/someone/secret-shop") &&
    !JSON.stringify(sessions.body).includes("Pixel 8"));
  check("M4 store stats no archive_dir",
    sessions.body.store && !("archive_dir" in sessions.body.store));
  const one = await get("/api/sessions/" + session.id, userKey);
  check("H4 single session stripped",
    one.status === 200 && !("ip" in one.body.session) && !("metadata" in one.body.session));

  // M3: /api/ssot returns the slug, not the absolute project path.
  const ssot = await get("/api/ssot?project=leak-test", userKey);
  check("M3 ssot 200", ssot.status === 200 && ssot.body.fingerprint);
  check("M3 fingerprint dir is slug", ssot.body.fingerprint.dir === "leak-test");
  check("M3 ssot no absolute path",
    !JSON.stringify(ssot.body).includes(DATA_DIR));

  // M6: /identity hides the owner's email from non-admins, shows it to admins.
  const idUser = await get("/identity", userKey);
  check("M6 identity user 200", idUser.status === 200 && idUser.body.identity);
  check("M6 identity user no email",
    !idUser.body.identity.contact || !idUser.body.identity.contact.email);
  const idAdmin = await get("/identity", adminKey);
  check("M6 identity admin keeps email",
    idAdmin.status === 200 && idAdmin.body.identity.contact &&
    typeof idAdmin.body.identity.contact.email === "string");

  // M1: a provider error becomes a fixed code, never the provider's text.
  // (Reset the provider first: the H3 test above marked it down, and a
  // down provider answers "no-healthy-provider" instead of calling.)
  state.health.markSuccess("custom_1");
  const bad = await post("/v1/chat/completions", userKey, {
    agentId: "code-guru",
    messages: [{ role: "user", content: "TRIGGER-PROVIDER-ERROR please" }],
  });
  check("M1 chat 503", bad.status === 503);
  check("M1 chat fixed code", bad.body.error && bad.body.error.message === "provider-failed");
  check("M1 chat no secret", noRealName("M1", bad.body));
  // The same mapping at the callModel level (this is what phase2.stopped
  // in a mission also reads, so M2 rides on it).
  state.health.markSuccess("custom_1");
  const direct = await callModel("code-guru",
    [{ role: "user", content: "TRIGGER-PROVIDER-ERROR please" }],
    { callsUsed: 0, maxCalls: 6 });
  check("M1 callModel mapped", !direct.ok && direct.reason === "provider-failed");

  // M5 + L4: the model answer is stripped, and the model field is the alias.
  state.health.markSuccess("custom_1");
  const good = await post("/v1/chat/completions", userKey, {
    agentId: "code-guru",
    messages: [{ role: "user", content: "hello, who are you?" }],
  });
  check("M5 chat 200", good.status === 200);
  const content = (good.body.choices && good.body.choices[0] &&
    good.body.choices[0].message && good.body.choices[0].message.content) || "";
  check("M5 answer stripped to alias", content.includes(ALIAS) && !content.includes(REAL_MODEL));
  check("L4 model field is alias", good.body.model === ALIAS);
  check("M5 chat no real name", noRealName("M5", good.body));

  // Cleanup.
  server.close();
  canned.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log("LEAK-FIXES TESTS: " + passed + " passed, " + failed + " failed");
  process.exit(failed === 0 ? 0 : 1);
}

mainTest().catch((e) => {
  console.error("LEAK-FIXES TESTS crashed: " + (e && e.stack ? e.stack : String(e)));
  try { canned.close(); } catch (_) {}
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exit(1);
});
