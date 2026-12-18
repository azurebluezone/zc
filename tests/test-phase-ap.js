// Tests for Phase AP (DB-first P0 + P1 wiring). Boots the real server
// on PORT 5050 with a fresh temp DATA_DIR and a canned provider, then
// proves each audit item from the user's own remote audit (D-01..D-28)
// is fixed — and that legitimate use still works:
//   D-05: the last enabled admin cannot be deleted, demoted or
//         disabled (409 last-admin); a non-last admin still can.
//   D-06: a leaking error body is scrubbed in place — same status,
//         same shape, the internal detail replaced by [redacted];
//         a clean 400 is untouched; a dead provider endpoint still
//         answers 502 (scrubbed), never a generic 500.
//   D-01+D-02: chat reads persona/model from the DB first — an admin
//         POST changes the next chat call; no DB row falls back to
//         agent/*.js; a disabled agent refuses with agent-disabled.
//   D-03: boot repairs persona==expertise corruption (and the seed no
//         longer overwrites admin edits — a direct seed() rerun keeps
//         them); model/priority survive the repair.
//   D-04: lib/admin-routes.js is mounted — GET lists agents WITH
//         persona, POST writes the DB, an expertise-only POST never
//         clobbers persona, create/delete work, non-admin is 403.
//   D-10: GET /api/admin/mcp-connections strips credentials from URLs
//         and drops the free-form error, even for an admin.
//   D-21: a context budget of 0 means the layer is OFF (empty), not
//         "unlimited" — injectContext with ssotBudget 0 drops SSOT.
//   D-27: data/startup-config.json from a real start.js boot carries
//         aliases only — no real model name, no credential URL.
//   D-28: the README never claims a phase is unpushed (no such claim
//         anywhere) — fresh-repo form of the old AO-bullet check: the
//         new README has no per-phase bullets, so the guard is broader
//         (all phases, not just AO).
//
// Run: node tests/test-phase-ap.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawn } = require("node:child_process");

const TEST_PORT = 5050;
const CANNED_PORT = 5174;
const START_PORT = 5055;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ap-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ap-data-"));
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
const PROJECT_DIR = path.join(DATA_DIR, "projects", "ap-proj");
const AP_TMP2 = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ap-start-"));
const AP_DATA2 = path.join(AP_TMP2, "data");
const AP_LOGS2 = path.join(AP_TMP2, "logs");
const ROOT = path.join(__dirname, "..");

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
const { syncAgentPersonas } = require("../modules/agents");
const { loadAgentFiles } = require("../agent/index");
const { seed } = require("../lib/foundation/bootstrap-seed");
const { ensureWorkspacePaths } = require("../modules/workspace");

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

function dbAgent(id) {
  return state.db.prepare("SELECT * FROM agents WHERE id = ?").get(id);
}

// The canned provider echoes the system prompt it was sent, so the test
// can read exactly which persona the gateway used — and records the
// model the gateway asked for, so the test can see which model was used.
let lastChatModel = "";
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
      lastChatModel = body.model || "";
      const sys = (body.messages || []).find((m) => m.role === "system");
      const content = sys && sys.content ? "SYS-ECHO: " + sys.content : "hello";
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

async function chatAs(agentId, key) {
  const r = await req("POST", "/v1/chat/completions", {
    key,
    body: { messages: [{ role: "user", content: "Say hello" }], agentId },
  });
  const b = parse(r.text);
  const content = (b.choices && b.choices[0] && b.choices[0].message && b.choices[0].message.content) || "";
  return { status: r.status, body: b, content, text: r.text };
}

async function mainTest() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  // Capture the boot log: D-03 is wired only if the agents-repair step runs.
  const bootLines = [];
  const origLog = console.log;
  console.log = (...a) => {
    bootLines.push(a.join(" "));
    origLog(...a);
  };
  const server = await main();
  console.log = origLog;
  check("gateway boots", await waitHealth(30000));
  check(
    "boot ran the agents-repair step",
    bootLines.some((l) => l.indexOf("agents-repair") !== -1 && l.indexOf("ok") !== -1),
  );
  fs.mkdirSync(PROJECT_DIR, { recursive: true });

  const adminA = state.auth.createUser({ name: "phaseap-admin-a", role: "admin" });
  const adminB = state.auth.createUser({ name: "phaseap-admin-b", role: "admin" });
  const userA = state.auth.createUser({ name: "phaseap-user-a", role: "user" });
  check("test users created", adminA.ok && adminB.ok && userA.ok);
  const keyA = adminA.apiKey;
  const keyB = adminB.apiKey;
  const keyUser = userA.apiKey;
  const bootAdmin = state.auth.listUsers().find((u) => u.name === "admin" && u.role === "admin");
  check("boot admin exists", !!bootAdmin);

  // ── D-05: last-admin guard (module first, then HTTP status mapping) ──
  check(
    "deleting a non-last admin is ok",
    state.auth.deleteUser(bootAdmin.id).ok === true,
  );
  check(
    "deleting the second-to-last admin is ok",
    state.auth.deleteUser(adminA.user.id).ok === true,
  );
  const delLastDirect = state.auth.deleteUser(adminB.user.id);
  check(
    "deleting the last admin is refused",
    delLastDirect.ok === false && delLastDirect.reason === "last-admin",
  );
  check(
    "demoting the last admin is refused",
    state.auth.updateUser(adminB.user.id, { role: "user" }).reason === "last-admin",
  );
  check(
    "disabling the last admin is refused",
    state.auth.updateUser(adminB.user.id, { enabled: false }).reason === "last-admin",
  );
  check(
    "renaming the last admin still works",
    state.auth.updateUser(adminB.user.id, { name: "phaseap-admin-b2" }).ok === true,
  );
  const adminC = state.auth.createUser({ name: "phaseap-admin-c", role: "admin" });
  check("creating a second admin works", adminC.ok === true);
  check(
    "deleting the last admin works once a second admin exists",
    state.auth.deleteUser(adminB.user.id).ok === true,
  );
  const adminKey = adminC.apiKey;
  const adminCId = adminC.user.id;
  const delLast = await req("DELETE", "/api/admin/users/" + encodeURIComponent(adminCId), { key: adminKey });
  check("HTTP DELETE of the last admin is 409 last-admin", delLast.status === 409 && parse(delLast.text).error === "last-admin");
  const demoteLast = await req("PUT", "/api/admin/users/" + encodeURIComponent(adminCId), { key: adminKey, body: { role: "user" } });
  check("HTTP demote of the last admin is 409 last-admin", demoteLast.status === 409 && parse(demoteLast.text).error === "last-admin");
  const badRole = await req("PUT", "/api/admin/users/" + encodeURIComponent(adminCId), { key: adminKey, body: { role: "bogus" } });
  check("HTTP bad role is 400 bad-role", badRole.status === 400 && parse(badRole.text).error === "bad-role");
  const delMissing = await req("DELETE", "/api/admin/users/no-such-user", { key: adminKey });
  check("HTTP DELETE of a missing user is 404", delMissing.status === 404);
  const mkAdmin = await req("POST", "/api/admin/users", { key: adminKey, body: { name: "phaseap-admin-d", role: "admin" } });
  check("HTTP create admin is 201 with a key shown once", mkAdmin.status === 201 && typeof parse(mkAdmin.text).apiKey === "string");
  const adminDId = parse(mkAdmin.text).user && parse(mkAdmin.text).user.id;
  const delD = await req("DELETE", "/api/admin/users/" + encodeURIComponent(adminDId), { key: adminKey });
  check("HTTP DELETE of a non-last admin is 200", delD.status === 200 && parse(delD.text).ok === true);

  // ── D-06: sendJson leak is scrubbed, status and shape kept ──
  const leak = await req("POST", "/api/admin/providers", { key: adminKey, body: { action: "/home/sahon/secret" } });
  check("leaking error keeps its 400 status", leak.status === 400 && parse(leak.text).error === "unknown-action");
  check("leaking path is scrubbed on the wire", leak.text.indexOf("/home/sahon") === -1 && leak.text.indexOf("[redacted]") !== -1);
  const clean = await req("POST", "/api/admin/providers", { key: adminKey, body: { action: "nope" } });
  check("clean 400 is untouched", clean.status === 400 && parse(clean.text).error === "unknown-action" && parse(clean.text).action === "nope");
  const dead = await req("POST", "/api/admin/providers", { key: adminKey, body: { action: "test", type: "openai", baseUrl: "http://127.0.0.1:9/v1" } });
  check("dead endpoint still answers 502, scrubbed", dead.status === 502 && dead.text.indexOf("127.0.0.1") === -1);

  // ── D-04: admin routes are mounted ──
  const list0 = await req("GET", "/api/admin/agents", { key: adminKey });
  check("GET /api/admin/agents is 200", list0.status === 200);
  const listBody = parse(list0.text);
  const guru0 = (listBody.agents || []).find((a) => a.id === "code-guru") || {};
  check("GET /api/admin/agents returns the persona field", typeof guru0.persona === "string" && guru0.persona.indexOf("Code Guru") !== -1);
  check("GET /api/admin/agents lists all 9 agents", listBody.count >= 9);
  const listUser = await req("GET", "/api/admin/agents", { key: keyUser });
  check("GET /api/admin/agents for a non-admin is 403", listUser.status === 403);
  const listNoAuth = await req("GET", "/api/admin/agents", {});
  check("GET /api/admin/agents without a key is 401", listNoAuth.status === 401);
  const postNoId = await req("POST", "/api/admin/agents", { key: adminKey, body: { persona: "x" } });
  check("POST /api/admin/agents without id is 400", postNoId.status === 400);

  // ── D-01+D-02: chat reads the DB first ──
  const fileModel = dbAgent("code-guru").model;
  const chat0 = await chatAs("code-guru", adminKey);
  check("baseline chat runs", chat0.status === 200);
  check("baseline chat uses the file persona", chat0.content.indexOf("You are Code Guru") !== -1);
  check("baseline chat uses the file model", lastChatModel === fileModel);
  const postPersona = await req("POST", "/api/admin/agents", {
    key: adminKey,
    body: { id: "code-guru", persona: "AP-DB-PERSONA-MARKER You are the DB Code Guru." },
  });
  check("POST persona is 200", postPersona.status === 200 && parse(postPersona.text).ok === true);
  check("POST wrote the DB row", dbAgent("code-guru").persona.indexOf("AP-DB-PERSONA-MARKER") !== -1);
  const chat1 = await chatAs("code-guru", adminKey);
  check("chat after admin POST uses the DB persona", chat1.content.indexOf("AP-DB-PERSONA-MARKER") !== -1);
  check("chat after admin POST no longer uses the file persona", chat1.content.indexOf("You are Code Guru") === -1);
  const otherModel = REAL_NAMES[2];
  const postModel = await req("POST", "/api/admin/agents", { key: adminKey, body: { id: "code-guru", model: otherModel } });
  check("POST model is 200", postModel.status === 200);
  const chat2 = await chatAs("code-guru", adminKey);
  check("chat after admin POST uses the DB model", lastChatModel === otherModel);
  check("DB persona survived the model POST", chat2.content.indexOf("AP-DB-PERSONA-MARKER") !== -1);
  const restoreModel = await req("POST", "/api/admin/agents", { key: adminKey, body: { id: "code-guru", model: fileModel } });
  check("model restore is 200", restoreModel.status === 200);
  const chat2b = await chatAs("code-guru", adminKey);
  check("chat after restore uses the file model again", lastChatModel === fileModel);
  const disable = await req("POST", "/api/admin/agents", { key: adminKey, body: { id: "code-guru", enabled: 0 } });
  check("disable POST is 200", disable.status === 200);
  const chatDisabled = await chatAs("code-guru", adminKey);
  // Phase AS: the /v1 error shape is OpenAI's {error:{message,...}} —
  // the reason is the same, only the envelope changed.
  check("disabled agent refuses with agent-disabled", chatDisabled.status === 503 && chatDisabled.body.error && chatDisabled.body.error.message === "agent-disabled");
  const enable = await req("POST", "/api/admin/agents", { key: adminKey, body: { id: "code-guru", enabled: 1 } });
  check("re-enable POST is 200", enable.status === 200);
  const chatRe = await chatAs("code-guru", adminKey);
  check("re-enabled agent chats again", chatRe.status === 200 && chatRe.content.indexOf("AP-DB-PERSONA-MARKER") !== -1);
  const postExpertise = await req("POST", "/api/admin/agents", { key: adminKey, body: { id: "code-guru", expertise: "AP-EXPERTISE-ONLY" } });
  check("expertise-only POST is 200", postExpertise.status === 200);
  check("expertise-only POST never clobbers persona", dbAgent("code-guru").persona.indexOf("AP-DB-PERSONA-MARKER") !== -1);
  check("expertise-only POST stored the expertise", dbAgent("code-guru").expertise === "AP-EXPERTISE-ONLY");
  const postNew = await req("POST", "/api/admin/agents", {
    key: adminKey,
    body: { id: "ap-new-agent", name: "AP New", persona: "AP-NEW-PERSONA", role: "general", model: fileModel, enabled: 1, priority: 50 },
  });
  check("POST creates a DB-only agent", postNew.status === 200);
  const list1 = parse((await req("GET", "/api/admin/agents", { key: adminKey })).text);
  const created = (list1.agents || []).find((a) => a.id === "ap-new-agent") || {};
  check("created agent is listed with its persona", created.persona === "AP-NEW-PERSONA");
  const delNew = await req("DELETE", "/api/admin/agents/ap-new-agent", { key: adminKey });
  check("DELETE removes the agent row", delNew.status === 200 && dbAgent("ap-new-agent") === undefined);
  const delGuru = await req("DELETE", "/api/admin/agents/code-guru", { key: adminKey });
  check("DELETE removes the code-guru row", delGuru.status === 200 && dbAgent("code-guru") === undefined);
  const chatFallback = await chatAs("code-guru", adminKey);
  check("chat with no DB row falls back to the file persona", chatFallback.status === 200 && chatFallback.content.indexOf("You are Code Guru") !== -1);
  check("chat fallback carries no DB marker", chatFallback.content.indexOf("AP-DB-PERSONA-MARKER") === -1);
  const chatUnknown = await chatAs("no-such-agent", adminKey);
  check("unknown agent is 400 unknown-agent", chatUnknown.status === 400 && chatUnknown.body.error && chatUnknown.body.error.message === "unknown-agent");

  // ── D-03: seed is insert-only; boot repair fixes corruption only ──
  const seedPaths = {
    db: state.db,
    schemaPath: path.join(ROOT, "lib", "foundation", "db-schema.sql"),
    agentsDir: path.join(ROOT, "agent"),
    personasDir: path.join(ROOT, "lib", "foundation", "personas"),
    ethicsPath: path.join(ROOT, "lib", "foundation", "ethics-rules.json"),
  };
  const reseeded = seed(seedPaths);
  check("seed re-inserts the deleted row from files", reseeded.agents >= 1 && dbAgent("code-guru") !== undefined);
  check("reseeded row has the file persona", dbAgent("code-guru").persona.indexOf("You are Code Guru") !== -1);
  // Admin edits, then a seed rerun: the edits must survive.
  state.db.prepare("UPDATE agents SET persona = ?, model = ?, priority = ? WHERE id = ?").run(
    "AP-ADMIN-PERSONA", REAL_NAMES[2], 7, "code-guru",
  );
  seed(seedPaths);
  const kept = dbAgent("code-guru");
  check("seed rerun keeps the admin persona", kept.persona === "AP-ADMIN-PERSONA");
  check("seed rerun keeps the admin model", kept.model === REAL_NAMES[2]);
  check("seed rerun keeps the admin priority", kept.priority === 7);
  // Corrupt the persona (== expertise), then repair: only persona changes.
  const fileExpertise = kept.expertise;
  state.db.prepare("UPDATE agents SET persona = ? WHERE id = ?").run(fileExpertise, "code-guru");
  check("corruption staged (persona == expertise)", dbAgent("code-guru").persona === fileExpertise);
  const repaired = syncAgentPersonas(state.db, loadAgentFiles());
  check("repair reports the corruption fixed", repaired.ok === true && repaired.repaired >= 1);
  const fixed = dbAgent("code-guru");
  check("repair restores the file persona", fixed.persona.indexOf("You are Code Guru") !== -1);
  check("repair never touches the admin model", fixed.model === REAL_NAMES[2]);
  check("repair never touches the admin priority", fixed.priority === 7);
  const keptAgain = syncAgentPersonas(state.db, loadAgentFiles());
  check("a clean row is kept, not rewritten", keptAgain.ok === true && keptAgain.repaired === 0 && dbAgent("code-guru").persona.indexOf("You are Code Guru") !== -1);
  // Restore the file values so later checks see the seeded state.
  const fileGuru = loadAgentFiles().find((a) => a.id === "code-guru") || {};
  state.db.prepare("UPDATE agents SET persona = ?, model = ?, priority = ?, expertise = ? WHERE id = ?").run(
    fileGuru.persona || "You are Code Guru.", fileModel, 1, fileExpertise, "code-guru",
  );

  // ── D-10: mcp-connections strips credentials + error ──
  state.mcp.servers.set("ap-fake", {
    name: "ap-fake",
    url: "https://ap-user:AP-SECRET-TOKEN@example.invalid/mcp",
    transport: "http",
    status: "error",
    tools: [],
    lastSeen: 0,
    error: "AP-INTERNAL-ERROR-DETAIL",
  });
  const conns = await req("GET", "/api/admin/mcp-connections", { key: adminKey });
  check("mcp-connections is 200 for an admin", conns.status === 200);
  const connBody = parse(conns.text);
  const fake = (connBody.clients || []).find((s) => s.name === "ap-fake") || {};
  check("admin entry keeps name/status", fake.name === "ap-fake" && fake.status === "error");
  check("admin entry URL has no userinfo", fake.url === "https://example.invalid/mcp");
  check("admin entry has no error text", !("error" in fake));
  check("mcp-connections carries no credential anywhere", conns.text.indexOf("AP-SECRET-TOKEN") === -1 && conns.text.indexOf("ap-user@") === -1);
  check("mcp-connections carries no internal error text", conns.text.indexOf("AP-INTERNAL-ERROR-DETAIL") === -1);
  const connsUser = await req("GET", "/api/admin/mcp-connections", { key: keyUser });
  check("mcp-connections for a non-admin is 403", connsUser.status === 403);
  const connsNoAuth = await req("GET", "/api/admin/mcp-connections", {});
  check("mcp-connections without a key is 401", connsNoAuth.status === 401);
  state.mcp.servers.delete("ap-fake");

  // ── D-21: budget 0 means the layer is OFF ──
  const ssotPath = ensureWorkspacePaths(PROJECT_DIR).ssot;
  fs.mkdirSync(path.dirname(ssotPath), { recursive: true });
  fs.writeFileSync(ssotPath, "AP-SSOT-MARKER " + "x".repeat(600));
  const pack0 = state.contextPack.injectContext({
    agentId: "code-guru", projectDir: PROJECT_DIR, sessionId: "ap-d21",
    ssotBudget: 0, syllabusBudget: 0, memoryBudget: 0,
  });
  check("ssotBudget 0 drops the SSOT layer", pack0.text.indexOf("AP-SSOT-MARKER") === -1 && pack0.layers.ssot.included === false);
  const packFull = state.contextPack.injectContext({
    agentId: "code-guru", projectDir: PROJECT_DIR, sessionId: "ap-d21",
    ssotBudget: 2500, syllabusBudget: 0, memoryBudget: 0,
  });
  check("ssotBudget 2500 keeps the SSOT layer", packFull.text.indexOf("AP-SSOT-MARKER") !== -1 && packFull.layers.ssot.included === true);

  // ── D-28 (fresh repo): the README never claims a phase is unpushed ──
  // The old README carried one bullet per phase ("phase AO pushed");
  // the new README has no per-phase bullets, so the check is the
  // equivalent guard in its new form: no unpushed claim anywhere. Broader
  // than the old check (covers all phases, not just AO) — it fails if
  // anyone records a phase as unpushed after it was pushed.
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  check("README never claims a phase is unpushed", readme.indexOf("পুশ হয়নি") === -1);

  // ── D-27: a real start.js boot writes aliases only ──
  fs.mkdirSync(AP_DATA2, { recursive: true });
  fs.mkdirSync(AP_LOGS2, { recursive: true });
  const startLogFile = path.join(AP_TMP2, "start.log");
  const startOut = fs.openSync(startLogFile, "a");
  const childEnv = Object.assign({}, process.env, {
    APP_ROOT: ROOT,
    PORT: String(START_PORT),
    BIND_HOST: "127.0.0.1",
    GRPC: "0",
    GRPC_PORT: String(START_PORT + 1),
    HTTPS_PORT: String(START_PORT + 2),
    UDS: path.join(AP_TMP2, "mcp.sock"),
    UDS_PATH: path.join(AP_TMP2, "mcp.sock"),
    UDS_OPENAI: "0",
    DATA_DIR: AP_DATA2,
    LOG_DIR: AP_LOGS2,
    CACHE_DIR: path.join(AP_TMP2, "cache"),
    LOCK_DIR: path.join(AP_TMP2, "locks"),
    MCP_CLIENTS_FILE: path.join(AP_DATA2, "mcp-clients.json"),
    DB_SQLITE_PATH: path.join(AP_DATA2, "models.db"),
    ZC_DIST_DIR: path.join(AP_TMP2, "dist"),
    ZC_SYSTEMD: "0",
    STATUS_INTERVAL_MS: "0",
    EDGE_PROVIDER: "caddy",
    EDGE_APPLY: "0",
    EDGE_OUT_DIR: path.join(AP_TMP2, "edge-out"),
    EDGE_CERT_DIR: path.join(AP_TMP2, "certs"),
    CADDY_HTTP_PORT: "18081",
    CADDY_HTTPS_PORT: "18444",
    MAIN_HOST: "localhost",
    APP_URL: "https://localhost",
    TLS_MODE: "internal",
    CUSTOM_PROVIDER_1_NAME: "ap-custom",
    CUSTOM_PROVIDER_1_URL: "https://ap-user:AP-SECRET-TOKEN@127.0.0.1:9/v1",
    CUSTOM_PROVIDER_1_MODELS: REAL_NAMES.join(","),
    GROQ_MODELS: REAL_NAMES[0],
  });
  const child = spawn(process.execPath, [path.join(ROOT, "start.js"), "--start-all", "-s"], {
    cwd: ROOT, env: childEnv, stdio: ["ignore", startOut, startOut],
  });
  const configPath = path.join(AP_DATA2, "startup-config.json");
  let sawFile = false;
  for (let i = 0; i < 240; i++) {
    if (fs.existsSync(configPath)) {
      sawFile = true;
      break;
    }
    if (child.exitCode !== null) break;
    await sleep(250);
  }
  try {
    child.kill("SIGKILL");
  } catch (_) {}
  await sleep(500);
  check("start.js wrote startup-config.json", sawFile);
  if (sawFile) {
    const raw = fs.readFileSync(configPath, "utf8");
    const snap = parse(raw);
    check("startup-config parses", !!snap && typeof snap === "object");
    check("startup-config carries no real model name", !hasRealName(raw));
    check("startup-config carries no credential", raw.indexOf("AP-SECRET-TOKEN") === -1 && raw.indexOf("ap-user@") === -1);
    const prov = (snap.providers && snap.providers["ap-custom"]) || {};
    check(
      "provider models are aliases only",
      Array.isArray(prov.models) && prov.models.length > 0 && prov.models.every((m) => ALIASES.has(m)),
    );
    check("provider URL has no userinfo", typeof prov.url === "string" && prov.url.indexOf("@") === -1);
    check(
      "envVars model lists are aliases only",
      !snap.envVars || !snap.envVars.GROQ_MODELS || ALIASES.has(snap.envVars.GROQ_MODELS),
    );
    check("startup-config still carries the edge block", !!snap.edge && Array.isArray(snap.edge.adminPaths));
  } else {
    try {
      console.error("--- start.log tail ---\n" + fs.readFileSync(startLogFile, "utf8").slice(-2000));
    } catch (_) {}
  }

  await state.transport.close();
  try {
    server.close();
  } catch (_) {}
  canned.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  fs.rmSync(AP_TMP2, { recursive: true, force: true });
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed) process.exitCode = 1;
}

mainTest().catch((e) => {
  console.error("FATAL", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
