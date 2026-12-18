// Tests for Phase AR (Batch 3, wire-or-doc + drift + retention). Boots
// the real server on PORT 5060 with a fresh temp DATA_DIR and a canned
// provider, then proves each item from the user's audit backlog — and
// that legitimate use still works:
//   D-09: the retention job runs at boot — an expired session, a revoked
//         session, old request_log/session_log rows and an old
//         agent_memory row are gone; recent rows survive; a 12-entry
//         agent_memory row is trimmed to the 10-entry cap (newest kept).
//         The unit pass (temp DB) also proves dryRun deletes nothing
//         and admin data (agents/users) is never touched.
//   D-07: trust headers reach the wire — HSTS + x-zombiecoder-version
//         are present on /health; no response header carries the
//         owner's name.
//   D-08: /api/connect write_file refuses a leaking write the same way
//         read_file does (403 content-refused); a clean write still
//         works and lands on disk.
//   D-22: with SSOT + syllabus + agent memory all full, the system
//         prompt the canned provider receives stays within the 6000
//         budget — persona included — and every layer still arrives.
//   D-24: the boot-wiring module test passes (an admin-arranged
//         priority survives a reboot; only unstored providers take
//         list priority).
//   D-25: buildBootstrapTemplate generates roles from the agent pool
//         (no hardcoded nicknames) and the transport line says HTTP
//         by default, UDS opt-in.
//   D-26: purgeLegacyFiles quarantines a corrupt ctx_*.json instead of
//         deleting it; a parseable archive is deleted.
//   D-11: the CDP pipe buffer is capped (a >16MB chunk fails the
//         session, never grows the process) and _removeProfile deletes
//         the temp profile dir. No Chrome exists on this VM, so the
//         live start/stop cycle is NOT proven here (recorded in the
//         phase doc as UNVERIFIED with reason).
//   D-23: no UDS_OPENAI / R2T_ENABLED reference remains anywhere in
//         lib/env.js, .env.example or start.js; the R2T check passes.
//   storeModels: start.js has no storeModels function left, and a real
//         start.js boot still writes data/startup-config.json with
//         aliases only (D-27 intact).
//   wire-or-doc: all seven dead modules carry a REFERENCE-ONLY note,
//         api.js requires none of them, and the boot log no longer
//         advertises a grpc listener.
//
// Run: node tests/test-phase-ar.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { spawn } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");

const TEST_PORT = 5060;
const CANNED_PORT = 5175;
// The VM sets NODE_USE_ENV_PROXY=1 + an egress proxy that rejects
// non-standard ports — this test talks to localhost only, so it must
// not go through the proxy. (The gateway itself uses http/https
// directly, not fetch, so this changes nothing for the server.)
delete process.env.NODE_USE_ENV_PROXY;
delete process.env.http_proxy;
delete process.env.https_proxy;
delete process.env.HTTP_PROXY;
delete process.env.HTTPS_PROXY;
delete process.env.all_proxy;
delete process.env.ALL_PROXY;
const START_PORT = 5065;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ar-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ar-data-"));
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
const PROJECT_DIR = path.join(DATA_DIR, "projects", "ar-proj");
const AR_TMP2 = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ar-start-"));
const AR_DATA2 = path.join(AR_TMP2, "data");
const AR_LOGS2 = path.join(AR_TMP2, "logs");
const ROOT = path.join(__dirname, "..");
const DAY_MS = 24 * 60 * 60 * 1000;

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

function runNode(args, opts) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, ...(opts || {}) });
    let out = "";
    child.stdout.on("data", (c) => { out += c; });
    child.stderr.on("data", (c) => { out += c; });
    child.on("close", (code) => resolve({ code, out }));
  });
}

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.APP_ROOT = TMP;
process.env.DATA_DIR = DATA_DIR;
process.env.DB_SQLITE_PATH = DB_PATH;
// Phase AR (D-23): UDS_OPENAI is deliberately NOT set — the env loader
// must not need the dead key.
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = REAL_NAMES.join(",");
process.env.GROQ_BASE = "http://127.0.0.1:9/v1";
process.env.GEMINI_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_CLOUD_BASE = "http://127.0.0.1:9";

// ── D-09 live proof: pre-seed the DB before boot ──
// The retention step runs at boot, so rows seeded here are either
// pruned (old) or kept (recent) by the real boot, not by a unit call.
const NOW = Date.now();
const seedDb = new DatabaseSync(DB_PATH);
seedDb.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY, user_id TEXT NOT NULL,
    created_at INTEGER DEFAULT 0, expires_at INTEGER NOT NULL,
    revoked INTEGER DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS request_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL,
    route TEXT NOT NULL DEFAULT '', agent TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '', provider TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT '', ms INTEGER NOT NULL DEFAULT 0,
    user_id TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS session_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL,
    user_id TEXT NOT NULL DEFAULT '', route TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS agent_memory (
    agent_id TEXT NOT NULL, session_id TEXT NOT NULL,
    project_dir TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0, entries TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (agent_id, session_id)
  );
`);
seedDb.prepare("INSERT INTO sessions (token, user_id, expires_at, revoked) VALUES (?, ?, ?, ?)")
  .run("ar-expired", "ar-user", NOW - 60 * 60 * 1000, 0);
seedDb.prepare("INSERT INTO sessions (token, user_id, expires_at, revoked) VALUES (?, ?, ?, ?)")
  .run("ar-revoked", "ar-user", NOW + DAY_MS, 1);
seedDb.prepare("INSERT INTO sessions (token, user_id, expires_at, revoked) VALUES (?, ?, ?, ?)")
  .run("ar-valid", "ar-user", NOW + DAY_MS, 0);
seedDb.prepare("INSERT INTO request_log (at, route) VALUES (?, ?)").run(NOW - 40 * DAY_MS, "ar-old");
seedDb.prepare("INSERT INTO request_log (at, route) VALUES (?, ?)").run(NOW - 60 * 60 * 1000, "ar-recent");
seedDb.prepare("INSERT INTO session_log (at, route) VALUES (?, ?)").run(NOW - 40 * DAY_MS, "ar-old");
seedDb.prepare("INSERT INTO session_log (at, route) VALUES (?, ?)").run(NOW - 60 * 60 * 1000, "ar-recent");
seedDb.prepare("INSERT INTO agent_memory (agent_id, session_id, updated_at, entries) VALUES (?, ?, ?, ?)")
  .run("ar-old-agent", "ar-old-session", NOW - 100 * DAY_MS, JSON.stringify([{ input: "old", answer: "old" }]));
const arEntries = [];
for (let i = 0; i < 12; i++) arEntries.push({ input: "ar-entry-" + i, answer: "ar-answer-" + i });
seedDb.prepare("INSERT INTO agent_memory (agent_id, session_id, updated_at, entries) VALUES (?, ?, ?, ?)")
  .run("ar-agent", "ar-session", NOW - 60 * 60 * 1000, JSON.stringify(arEntries));
seedDb.close();

const { main, state } = require("../api");
const { ensureWorkspacePaths } = require("../modules/workspace");

// Plain http.request, not fetch: the VM sets NODE_USE_ENV_PROXY=1 and
// the egress proxy rejects non-standard localhost ports, so fetch fails
// here with "bad port" even though the server is up.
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
  return new Promise((resolve, reject) => {
    const r = http.request(
      { host: "127.0.0.1", port: TEST_PORT, path: route, method, headers },
      (res) => {
        let text = "";
        res.on("data", (c) => { text += c; });
        res.on("end", () => resolve({ status: res.statusCode, text, headers: res.headers }));
      },
    );
    r.on("error", reject);
    if (body !== undefined) r.write(body);
    r.end();
  });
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

// The canned provider echoes the system prompt it was sent, so the test
// can measure exactly what the gateway sent the model.
let lastSystemPrompt = "";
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
      const sys = (body.messages || []).find((m) => m.role === "system");
      lastSystemPrompt = sys && sys.content ? sys.content : "";
      const content = lastSystemPrompt ? "SYS-ECHO: " + lastSystemPrompt : "hello";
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
  // Capture the boot log: the retention step must run at boot.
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
    "boot ran the retention step",
    bootLines.some((l) => l.indexOf("retention") !== -1 && l.indexOf("ok") !== -1),
  );
  check(
    "retention step reports the 24h interval",
    bootLines.some((l) => l.indexOf("retention") !== -1 && l.indexOf("interval=24h") !== -1),
  );
  fs.mkdirSync(PROJECT_DIR, { recursive: true });

  const admin = state.auth.createUser({ name: "phasear-admin", role: "admin" });
  check("test admin created", admin.ok === true);
  const adminKey = admin.apiKey;

  // ── D-07: trust headers on the wire ──
  const health = await req("GET", "/health", {});
  check("health answers 200", health.status === 200);
  check(
    "HSTS is sent",
    String(health.headers["strict-transport-security"] || "").indexOf("max-age=31536000") !== -1,
  );
  check(
    "x-zombiecoder-version is sent",
    String(health.headers["x-zombiecoder-version"] || "").length > 0,
  );
  let ownerInHeaders = false;
  for (const value of Object.values(health.headers)) {
    const v = Array.isArray(value) ? value.join(" ") : String(value);
    if (v.indexOf("Sahon") !== -1 || v.indexOf("Srabon") !== -1) ownerInHeaders = true;
  }
  check("no response header carries the owner's name", ownerInHeaders === false);

  // ── D-09 live: the boot retention pass pruned the seeded rows ──
  const db = state.db;
  check(
    "expired session pruned at boot",
    !db.prepare("SELECT 1 FROM sessions WHERE token = ?").get("ar-expired"),
  );
  check(
    "revoked session pruned at boot",
    !db.prepare("SELECT 1 FROM sessions WHERE token = ?").get("ar-revoked"),
  );
  check(
    "valid session kept at boot",
    !!db.prepare("SELECT 1 FROM sessions WHERE token = ?").get("ar-valid"),
  );
  check(
    "old request_log pruned at boot",
    !db.prepare("SELECT 1 FROM request_log WHERE route = ?").get("ar-old"),
  );
  check(
    "recent request_log kept at boot",
    !!db.prepare("SELECT 1 FROM request_log WHERE route = ?").get("ar-recent"),
  );
  check(
    "old session_log pruned at boot",
    !db.prepare("SELECT 1 FROM session_log WHERE route = ?").get("ar-old"),
  );
  check(
    "recent session_log kept at boot",
    !!db.prepare("SELECT 1 FROM session_log WHERE route = ?").get("ar-recent"),
  );
  check(
    "old agent_memory row pruned at boot",
    !db.prepare("SELECT 1 FROM agent_memory WHERE agent_id = ?").get("ar-old-agent"),
  );
  const keptRow = db.prepare("SELECT entries FROM agent_memory WHERE agent_id = ? AND session_id = ?")
    .get("ar-agent", "ar-session");
  const keptEntries = keptRow ? JSON.parse(keptRow.entries) : [];
  check("recent agent_memory row kept at boot", keptEntries.length === 10);
  check(
    "agent_memory trim keeps the newest entries",
    keptEntries.length === 10 && keptEntries[0].input === "ar-entry-2" && keptEntries[9].input === "ar-entry-11",
  );
  check(
    "boot did not wipe the seeded agents",
    (db.prepare("SELECT COUNT(*) AS n FROM agents").get().n || 0) >= 9,
  );

  // ── D-08: /api/connect write_file leak check ──
  const wsPaths = ensureWorkspacePaths(PROJECT_DIR);
  fs.mkdirSync(path.dirname(wsPaths.ssot), { recursive: true });
  const handshake = await req("POST", "/api/connect", {
    key: adminKey,
    body: { action: "handshake", project: "ar-proj" },
  });
  check("connect handshake works", handshake.status === 200);
  const sessionId = parse(handshake.text).session_id || "";
  check("handshake returns a session id", sessionId.length > 0);
  const leakWrite = await req("POST", "/api/connect", {
    key: adminKey,
    body: {
      action: "write_file", session_id: sessionId, path: "leak-test.txt",
      content: "the model is " + REAL_MODEL + " do not copy",
    },
  });
  check(
    "write_file with a real model name is refused",
    leakWrite.status === 403 && parse(leakWrite.text).error === "content-refused",
  );
  check(
    "leaking write never lands on disk",
    !fs.existsSync(path.join(PROJECT_DIR, "leak-test.txt")),
  );
  // hasLeak parity: a server path is refused on write exactly as on read.
  const pathWrite = await req("POST", "/api/connect", {
    key: adminKey,
    body: {
      action: "write_file", session_id: sessionId, path: "path-test.txt",
      content: "config lives at /home/sahon/secret",
    },
  });
  check(
    "write_file with a server path is refused too",
    pathWrite.status === 403 && parse(pathWrite.text).error === "content-refused",
  );
  const cleanWrite = await req("POST", "/api/connect", {
    key: adminKey,
    body: {
      action: "write_file", session_id: sessionId, path: "clean-test.txt",
      content: "AR-CLEAN-CONTENT hello world",
    },
  });
  check("clean write_file still works", cleanWrite.status === 200);
  check(
    "clean write lands on disk",
    fs.existsSync(path.join(PROJECT_DIR, "clean-test.txt")) &&
      fs.readFileSync(path.join(PROJECT_DIR, "clean-test.txt"), "utf8").indexOf("AR-CLEAN-CONTENT") !== -1,
  );
  // Read parity: the same leaking content refused on read, through a
  // file placed on disk directly (not through the write route).
  fs.writeFileSync(path.join(PROJECT_DIR, "leak-read.txt"), "model " + REAL_MODEL, "utf8");
  const leakRead = await req("POST", "/api/connect", {
    key: adminKey,
    body: { action: "read_file", session_id: sessionId, path: "leak-read.txt" },
  });
  check(
    "read_file refuses the same leaking content",
    leakRead.status === 403 && parse(leakRead.text).error === "content-refused",
  );
  const cleanRead = await req("POST", "/api/connect", {
    key: adminKey,
    body: { action: "read_file", session_id: sessionId, path: "clean-test.txt" },
  });
  check(
    "read_file of a clean file still works",
    cleanRead.status === 200 && parse(cleanRead.text).content === "AR-CLEAN-CONTENT hello world",
  );

  // ── D-22: all three layers full — the system prompt stays in budget ──
  fs.writeFileSync(wsPaths.ssot, "AR-SSOT-MARKER " + "s".repeat(3000), "utf8");
  fs.writeFileSync(wsPaths.syllabus, "AR-SYLLABUS-MARKER " + "y".repeat(3000), "utf8");
  for (let i = 0; i < 10; i++) {
    state.contextPack.saveAgentMemory("code-guru", sessionId, {
      input: "ar-mem-in-" + i + " " + "i".repeat(240),
      answer: "ar-mem-an-" + i + " " + "a".repeat(240),
      projectDir: PROJECT_DIR,
    });
  }
  const chatRes = await req("POST", "/api/connect", {
    key: adminKey,
    body: {
      action: "chat", session_id: sessionId, agentId: "code-guru",
      messages: [{ role: "user", content: "Say hello" }],
    },
  });
  check("connect chat works with full layers", chatRes.status === 200);
  const chatBody = parse(chatRes.text);
  const echo = (chatBody.choices && chatBody.choices[0] && chatBody.choices[0].message &&
    chatBody.choices[0].message.content) || "";
  check("canned provider received a system prompt", lastSystemPrompt.length > 0);
  check(
    "system prompt stays within the 6000 budget with all layers full",
    lastSystemPrompt.length > 0 && lastSystemPrompt.length <= 6000,
  );
  const personaRow = db.prepare("SELECT persona FROM agents WHERE id = ?").get("code-guru");
  const personaHead = personaRow && personaRow.persona ? String(personaRow.persona).slice(0, 40) : "";
  check(
    "persona is in the system prompt, not dropped by the reserve",
    personaHead.length > 0 && lastSystemPrompt.indexOf(personaHead) !== -1,
  );
  check(
    "SSOT layer still arrives under the reserve",
    lastSystemPrompt.indexOf("AR-SSOT-MARKER") !== -1,
  );
  check(
    "agent memory layer still arrives under the reserve",
    lastSystemPrompt.indexOf("AGENT MEMORY") !== -1,
  );

  // ── D-24: the boot-wiring module test passes ──
  const bootWiring = await runNode(["provider/models/test-boot-wiring.js"]);
  check("boot-wiring module test passes", bootWiring.code === 0);

  // ── D-23: the dead keys are gone ──
  const r2t = await runNode(["tests/r2t-default-off-check.js"]);
  check("r2t-default-off check passes", r2t.code === 0);
  const envJs = fs.readFileSync(path.join(ROOT, "lib", "env.js"), "utf8");
  const envExample = fs.readFileSync(path.join(ROOT, ".env.example"), "utf8");
  const startJs = fs.readFileSync(path.join(ROOT, "start.js"), "utf8");
  check("lib/env.js has no UDS_OPENAI", envJs.indexOf("UDS_OPENAI") === -1);
  check("lib/env.js has no R2T_ENABLED", envJs.indexOf("R2T_ENABLED") === -1);
  check(".env.example has no UDS_OPENAI", envExample.indexOf("UDS_OPENAI") === -1);
  check(".env.example has no R2T_ENABLED", envExample.indexOf("R2T_ENABLED") === -1);
  check("start.js has no UDS_OPENAI", startJs.indexOf("UDS_OPENAI") === -1);
  check("start.js has no R2T_ENABLED", startJs.indexOf("R2T_ENABLED") === -1);

  // ── storeModels: removed, and the live D-27 path is intact ──
  check("storeModels function is gone from start.js", startJs.indexOf("function storeModels") === -1);
  check("no storeModels call remains in start.js", startJs.indexOf("storeModels(") === -1);
  const startCheck = await runNode(["--check", "start.js"]);
  check("node --check passes on start.js", startCheck.code === 0);

  // ── wire-or-doc: the seven dead modules are marked, none is required ──
  const apiJs = fs.readFileSync(path.join(ROOT, "api.js"), "utf8");
  const deadModules = [
    "modules/compiler/compiler.js",
    "modules/planning/planning.js",
    "modules/build/build.js",
    "modules/tool-dispatcher/tool-sanitizer.js",
    "modules/integrations.js",
    "transport/grpc.js",
    "transport/stdio-openai.js",
  ];
  for (const rel of deadModules) {
    const text = fs.readFileSync(path.join(ROOT, rel), "utf8");
    check(rel + " carries a REFERENCE-ONLY note", text.indexOf("REFERENCE-ONLY") !== -1);
  }
  const deadRequires = [
    'require("./modules/compiler/compiler")',
    'require("./modules/planning/planning")',
    'require("./modules/build/build")',
    'require("./modules/tool-dispatcher/tool-sanitizer")',
    'require("./modules/integrations")',
    'require("./transport/grpc")',
    'require("./transport/stdio-openai")',
  ];
  for (const r of deadRequires) {
    check("api.js has no " + r, apiJs.indexOf(r) === -1);
  }
  check(
    "api.js still requires the live dispatcher (not the dead sanitizer)",
    apiJs.indexOf('require("./modules/tool-dispatcher/tool-dispatcher")') !== -1,
  );
  const portsLine = startJs.split("\n").find((l) => l.indexOf("[SYSTEM] ports") !== -1) || "";
  check("boot log line no longer advertises grpc", portsLine.indexOf("grpc=") === -1);

  // ── D-25: the syllabus template generates from the registry ──
  const { buildBootstrapTemplate } = require("../modules/syllabus");
  const fakeAgents = [
    { id: "code-guru", name: "Code Guru - TestNick", role: "System Architecture" },
    { id: "bug-hunter", name: "Bug Hunter - TestNick2", role: "Debugging" },
    { id: "plain-agent", name: "Plain Agent", role: "General" },
  ];
  const template = buildBootstrapTemplate(fakeAgents);
  check("template generates the given roles", template.indexOf("code-guru (TestNick)") !== -1);
  check("template generates a role without a nickname", template.indexOf("**plain-agent:** Plain Agent") !== -1);
  check("template has no hardcoded nickname Monu", template.indexOf("Monu") === -1);
  check("template has no hardcoded nickname Jewel", template.indexOf("Jewel") === -1);
  check("template has no hardcoded nickname Bablu", template.indexOf("Bablu") === -1);
  check("template has no hardcoded nickname Rashed", template.indexOf("Rashed") === -1);
  check("template has no hardcoded nickname Halim", template.indexOf("Halim") === -1);
  check("template has no hardcoded nickname Mojnu", template.indexOf("Mojnu") === -1);
  check(
    "template has no false UDS-first transport claim",
    template.indexOf("Transport priority: UDS") === -1,
  );
  check(
    "template says HTTP by default, UDS opt-in",
    template.indexOf("Transport: HTTP by default; UDS is opt-in") !== -1,
  );
  check(
    "template owner line comes from identity.json",
    template.indexOf("Sahon Srabon") !== -1 && template.indexOf("Barisal, Bangladesh") !== -1,
  );
  check(
    "old hardcoded owner line is gone",
    template.indexOf("Developer Zone") === -1 && template.indexOf("Dhaka, Bangladesh") === -1,
  );
  const emptyTemplate = buildBootstrapTemplate([]);
  check("empty agent pool omits the roles section", emptyTemplate.indexOf("### Agent Roles") === -1);

  // ── D-26: the purge quarantines a corrupt archive ──
  const { createProjectMemory } = require("../modules/project-memory");
  const pmDb = new DatabaseSync(path.join(TMP, "pm.db"));
  const pm = createProjectMemory({ db: pmDb });
  const pmDir = path.join(TMP, "pm-proj");
  const pmSessions = path.join(pmDir, ".zombiecoder", "agents", "sessions");
  const pmAgents = path.join(pmDir, ".zombiecoder", "agents");
  fs.mkdirSync(pmSessions, { recursive: true });
  fs.writeFileSync(path.join(pmSessions, "ctx_good.json"), JSON.stringify({ id: "good", message_count: 1 }), "utf8");
  fs.writeFileSync(path.join(pmSessions, "ctx_bad.json"), "{not json at all", "utf8");
  fs.writeFileSync(path.join(pmSessions, "_index.json"), JSON.stringify({ sessions: [] }), "utf8");
  fs.writeFileSync(path.join(pmAgents, "memory.json"), JSON.stringify({ entries: [] }), "utf8");
  const migrated = pm.migrateFromFiles(pmDir);
  check("migrate imports the good archive", migrated.imported === 1);
  check("migrate reports the purge", typeof migrated.purged === "number");
  check("parseable archive is deleted by the purge", !fs.existsSync(path.join(pmSessions, "ctx_good.json")));
  check("valid _index.json is deleted by the purge", !fs.existsSync(path.join(pmSessions, "_index.json")));
  check("valid memory.json is deleted by the purge", !fs.existsSync(path.join(pmAgents, "memory.json")));
  const quarantinedPath = path.join(pmAgents, "_quarantine", "ctx_bad.json");
  check("corrupt archive survives in quarantine", fs.existsSync(quarantinedPath));
  check(
    "quarantined file keeps its corrupt content",
    fs.existsSync(quarantinedPath) && fs.readFileSync(quarantinedPath, "utf8") === "{not json at all",
  );
  check("corrupt archive is gone from its place", !fs.existsSync(path.join(pmSessions, "ctx_bad.json")));
  pmDb.close();

  // ── D-11: the CDP pipe buffer is capped and profiles are removed ──
  const { CDPipe } = require("../transport/cdp-pipe");
  const pipe = new CDPipe({});
  let stopCalled = false;
  pipe.stop = () => { stopCalled = true; };
  let rejected = false;
  pipe.pending.set(1, { resolve: () => {}, reject: () => { rejected = true; }, timer: setTimeout(() => {}, 60000) });
  clearTimeout(pipe.pending.get(1).timer);
  pipe._onData("x".repeat(17 * 1024 * 1024));
  check("oversize pipe chunk fails the session", stopCalled === true && rejected === true);
  check("oversize pipe chunk drops the buffer", pipe.buf === "");
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "zc-ar-profile-"));
  fs.writeFileSync(path.join(profileDir, "Preferences"), "{}", "utf8");
  pipe.profile = profileDir;
  pipe._removeProfile();
  check("temp profile dir is removed", !fs.existsSync(profileDir));
  const cdpText = fs.readFileSync(path.join(ROOT, "transport", "cdp-pipe.js"), "utf8");
  check("cdp-pipe documents the --no-sandbox decision", cdpText.indexOf("--no-sandbox") !== -1 && cdpText.indexOf("non-root") !== -1);
  check("cdp-pipe has a buffer cap constant", cdpText.indexOf("MAX_BUF_BYTES") !== -1);

  // ── D-09 unit: retention on a temp DB ──
  const { runDbRetention } = require("../modules/db-retention");
  const unitDb = new DatabaseSync(path.join(TMP, "retention.db"));
  unitDb.exec(`
    CREATE TABLE sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER DEFAULT 0, expires_at INTEGER NOT NULL, revoked INTEGER DEFAULT 0);
    CREATE TABLE request_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, route TEXT NOT NULL DEFAULT '');
    CREATE TABLE session_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, user_id TEXT NOT NULL DEFAULT '', route TEXT NOT NULL DEFAULT '');
    CREATE TABLE agent_memory (agent_id TEXT NOT NULL, session_id TEXT NOT NULL, project_dir TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0, entries TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (agent_id, session_id));
    CREATE TABLE agents (id TEXT PRIMARY KEY, persona TEXT NOT NULL DEFAULT '');
    CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '');
  `);
  unitDb.prepare("INSERT INTO sessions (token, user_id, expires_at, revoked) VALUES (?, ?, ?, ?)").run("u-expired", "u1", NOW - 1000, 0);
  unitDb.prepare("INSERT INTO sessions (token, user_id, expires_at, revoked) VALUES (?, ?, ?, ?)").run("u-valid", "u1", NOW + DAY_MS, 0);
  unitDb.prepare("INSERT INTO request_log (at, route) VALUES (?, ?)").run(NOW - 40 * DAY_MS, "u-old");
  unitDb.prepare("INSERT INTO request_log (at, route) VALUES (?, ?)").run(NOW - 1000, "u-recent");
  unitDb.prepare("INSERT INTO session_log (at, route) VALUES (?, ?)").run(NOW - 40 * DAY_MS, "u-old");
  unitDb.prepare("INSERT INTO agents (id, persona) VALUES (?, ?)").run("keep-agent", "keep-persona");
  unitDb.prepare("INSERT INTO users (id, name) VALUES (?, ?)").run("keep-user", "keep-name");
  const uEntries = [];
  for (let i = 0; i < 12; i++) uEntries.push({ input: "u-" + i, answer: "a-" + i });
  unitDb.prepare("INSERT INTO agent_memory (agent_id, session_id, updated_at, entries) VALUES (?, ?, ?, ?)")
    .run("u-agent", "u-session", NOW - 1000, JSON.stringify(uEntries));
  const dry = runDbRetention({ db: unitDb, logDays: 30, memoryDays: 90, maxEntries: 10, dryRun: true, now: NOW });
  check("dryRun reports the expired session", dry.sessions === 1);
  check("dryRun reports the old logs", dry.requestLog === 1 && dry.sessionLog === 1);
  check("dryRun reports the entry trim", dry.agentMemoryEntries === 2);
  check(
    "dryRun deletes nothing",
    !!unitDb.prepare("SELECT 1 FROM sessions WHERE token = ?").get("u-expired") &&
      !!unitDb.prepare("SELECT 1 FROM request_log WHERE route = ?").get("u-old"),
  );
  const pruned = runDbRetention({ db: unitDb, logDays: 30, memoryDays: 90, maxEntries: 10, now: NOW });
  check("retention prunes the expired session", pruned.sessions === 1);
  check("retention prunes the old logs", pruned.requestLog === 1 && pruned.sessionLog === 1);
  check("retention trims 2 entries", pruned.agentMemoryEntries === 2);
  check(
    "retention never touches admin data",
    !!unitDb.prepare("SELECT 1 FROM agents WHERE id = ?").get("keep-agent") &&
      !!unitDb.prepare("SELECT 1 FROM users WHERE id = ?").get("keep-user"),
  );
  const uRow = unitDb.prepare("SELECT entries FROM agent_memory WHERE agent_id = ?").get("u-agent");
  const uKept = uRow ? JSON.parse(uRow.entries) : [];
  check("unit trim keeps the newest 10", uKept.length === 10 && uKept[0].input === "u-2" && uKept[9].input === "u-11");
  check("retention reports no errors", pruned.errors.length === 0);
  const fakeCache = { prune: () => ({ removed: 3, kept: 1 }) };
  const withCache = runDbRetention({ db: unitDb, userCache: fakeCache, now: NOW });
  check("retention calls userCache.prune()", withCache.userCache === 3);
  unitDb.close();

  // ── storeModels removal: a real start.js boot still writes startup-config ──
  fs.mkdirSync(AR_DATA2, { recursive: true });
  fs.mkdirSync(AR_LOGS2, { recursive: true });
  const startLogFile = path.join(AR_TMP2, "start.log");
  const startOut = fs.openSync(startLogFile, "a");
  const childEnv = Object.assign({}, process.env, {
    APP_ROOT: ROOT,
    PORT: String(START_PORT),
    BIND_HOST: "127.0.0.1",
    GRPC: "0",
    GRPC_PORT: String(START_PORT + 1),
    HTTPS_PORT: String(START_PORT + 2),
    UDS: path.join(AR_TMP2, "mcp.sock"),
    UDS_PATH: path.join(AR_TMP2, "mcp.sock"),
    DATA_DIR: AR_DATA2,
    LOG_DIR: AR_LOGS2,
    CACHE_DIR: path.join(AR_TMP2, "cache"),
    LOCK_DIR: path.join(AR_TMP2, "locks"),
    MCP_CLIENTS_FILE: path.join(AR_DATA2, "mcp-clients.json"),
    DB_SQLITE_PATH: path.join(AR_DATA2, "models.db"),
    ZC_DIST_DIR: path.join(AR_TMP2, "dist"),
    ZC_SYSTEMD: "0",
    STATUS_INTERVAL_MS: "0",
    EDGE_PROVIDER: "caddy",
    EDGE_APPLY: "0",
    EDGE_OUT_DIR: path.join(AR_TMP2, "edge-out"),
    EDGE_CERT_DIR: path.join(AR_TMP2, "certs"),
    CADDY_HTTP_PORT: "18081",
    CADDY_HTTPS_PORT: "18444",
    MAIN_HOST: "localhost",
    APP_URL: "https://localhost",
    TLS_MODE: "internal",
    CUSTOM_PROVIDER_1_NAME: "ar-custom",
    CUSTOM_PROVIDER_1_URL: "https://ar-user:AR-SECRET-TOKEN@127.0.0.1:9/v1",
    CUSTOM_PROVIDER_1_MODELS: REAL_NAMES.join(","),
    GROQ_MODELS: REAL_NAMES[0],
  });
  const child = spawn(process.execPath, [path.join(ROOT, "start.js"), "--start-all", "-s"], {
    cwd: ROOT, env: childEnv, stdio: ["ignore", startOut, startOut],
  });
  const configPath = path.join(AR_DATA2, "startup-config.json");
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
    check("startup-config carries no credential", raw.indexOf("AR-SECRET-TOKEN") === -1 && raw.indexOf("ar-user@") === -1);
    const prov = (snap.providers && snap.providers["ar-custom"]) || {};
    check(
      "provider models are aliases only",
      Array.isArray(prov.models) && prov.models.length > 0 && prov.models.every((m) => ALIASES.has(m)),
    );
    check("provider URL has no userinfo", typeof prov.url === "string" && prov.url.indexOf("@") === -1);
  } else {
    try {
      console.error("--- start.log tail ---\n" + fs.readFileSync(startLogFile, "utf8").slice(-2000));
    } catch (_) {}
  }
  try {
    const startLog = fs.readFileSync(startLogFile, "utf8");
    const portsLine = startLog.split("\n").find((l) => l.indexOf("[SYSTEM] ports") !== -1) || "";
    check("real boot log line has no grpc=", portsLine.indexOf("grpc=") === -1);
  } catch (_) {
    check("real boot log line has no grpc=", false);
  }

  await state.transport.close();
  try {
    server.close();
  } catch (_) {}
  canned.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  fs.rmSync(AR_TMP2, { recursive: true, force: true });

  console.log("\nPhase AR: " + passed + " passed, " + failed + " failed");
  process.exit(failed ? 1 : 0);
}

mainTest().catch((err) => {
  console.error(err);
  process.exit(1);
});
