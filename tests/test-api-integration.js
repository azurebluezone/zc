// Tests for Phase O (API integration) — the read-only GET routes +
// POST /api/normalize wired into the thin api.js. Boots the real server
// on a test port with a fresh temp DATA_DIR and hits it over HTTP.
//
// Run: node tests/test-api-integration.js
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

const TEST_PORT = 5099;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-api-integration-"));
process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.DATA_DIR = DATA_DIR;

const { main, state } = require("../api");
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

async function mainTest() {
  const server = await main();

  const admin = state.auth.createUser({ name: "api-integration-admin", role: "admin" });
  const user = state.auth.createUser({ name: "api-integration-user", role: "user" });
  check("test users created", admin.ok && user.ok);
  const adminKey = admin.apiKey;
  const userKey = user.apiKey;

  // A session + a project, so the session/project routes have real data.
  // Phase AO: the session belongs to the test user — GET
  // /api/sessions/{id} only answers its owner (or an admin).
  const session = state.sessions.createSession(user.user.id, "test-editor", "127.0.0.1");
  check("registry session created", !!session && !!session.id);
  const proj = await state.workingDir.createProject({ name: "api-integration-test" });
  const projDir = proj.workingDir;
  ensureSyllabus(projDir, { agents: [] });
  check("project created", fs.existsSync(projDir));

  // Public routes need no auth.
  const health = await get("/health");
  check("health public", health.status === 200 && health.body.ok === true);
  const root = await get("/");
  check("root lists new routes",
    root.status === 200 && Array.isArray(root.body.endpoints) &&
    root.body.endpoints.includes("GET /api/system") &&
    root.body.endpoints.includes("GET /api/agents") &&
    root.body.endpoints.includes("POST /api/normalize"));

  // Unauthed routes are 401.
  check("system unauthed 401", (await get("/api/system")).status === 401);
  check("agents unauthed 401", (await get("/api/agents")).status === 401);
  check("normalize unauthed 401", (await post("/api/normalize", null, { raw: {} })).status === 401);

  // GET /api/system (admin only).
  const sys = await get("/api/system", adminKey);
  check("system admin 200", sys.status === 200 && sys.body.system &&
    typeof sys.body.system.hostname === "string" && typeof sys.body.system.node === "string");
  check("system compact (no network/mac leak)",
    sys.body.system.network === undefined && sys.body.system.cwd === undefined);
  check("system non-admin 403", (await get("/api/system", userKey)).status === 403);

  // GET /identity.
  const idn = await get("/identity", userKey);
  check("identity 200", idn.status === 200 && idn.body.identity &&
    idn.body.identity.name === "ZombieCoder" && idn.body.identity.version === "3.2.1");

  // GET /api/domain (admin only).
  const dom = await get("/api/domain", adminKey);
  check("domain admin 200", dom.status === 200 && dom.body.domain &&
    typeof dom.body.domain.name === "string");
  check("domain non-admin 403", (await get("/api/domain", userKey)).status === 403);

  // GET /api/agents — persona stripped.
  const agents = await get("/api/agents", userKey);
  check("agents 200", agents.status === 200 && Array.isArray(agents.body.agents) &&
    agents.body.agents.length === 9);
  check("agents have no persona",
    agents.body.agents.every((a) => a.persona === undefined && a.id && a.model));

  // GET /api/admin/agents-status (admin only, full rows).
  const agentsAdmin = await get("/api/admin/agents-status", adminKey);
  check("agents-status admin 200", agentsAdmin.status === 200 &&
    Array.isArray(agentsAdmin.body.agents) && agentsAdmin.body.agents.length === 9 &&
    agentsAdmin.body.agents.every((a) => typeof a.persona === "string" && a.persona.length > 0));
  check("agents-status non-admin 403", (await get("/api/admin/agents-status", userKey)).status === 403);

  // GET /api/tools/manifest.
  const man = await get("/api/tools/manifest", userKey);
  check("tools manifest 200", man.status === 200 && man.body.manifest &&
    man.body.manifest.expected_documented === 36 && man.body.manifest.total_exposed === 2);

  // GET /api/sessions + /api/sessions/{id}.
  const sess = await get("/api/sessions", userKey);
  check("sessions 200", sess.status === 200 && Array.isArray(sess.body.sessions) &&
    sess.body.sessions.some((s) => s.id === session.id) &&
    sess.body.store && typeof sess.body.store.resident === "number");
  const one = await get("/api/sessions/" + session.id, userKey);
  check("session by id 200", one.status === 200 && one.body.session && one.body.session.id === session.id);
  check("session by id 404", (await get("/api/sessions/does-not-exist", userKey)).status === 404);

  // GET /api/clients.
  const clients = await get("/api/clients", userKey);
  check("clients 200", clients.status === 200 && Array.isArray(clients.body.clients) &&
    clients.body.clients.some((c) => c.client_id === user.user.id && c.sessions >= 1));

  // GET /api/syllabus, /api/ssot, /api/memory (project-scoped).
  const syl = await get("/api/syllabus?project=api-integration-test", userKey);
  check("syllabus 200", syl.status === 200 && typeof syl.body.syllabus === "string" &&
    syl.body.syllabus.length > 0);
  check("syllabus no project 404", (await get("/api/syllabus", userKey)).status === 404);
  check("syllabus unknown project 404", (await get("/api/syllabus?project=no-such-project", userKey)).status === 404);
  const ssot = await get("/api/ssot?project=api-integration-test", userKey);
  check("ssot 200", ssot.status === 200 && ssot.body.fingerprint &&
    typeof ssot.body.fingerprint.ssot_chars === "number" && ssot.body.ssot &&
    typeof ssot.body.ssot.text === "string");
  const mem = await get("/api/memory?project=api-integration-test", userKey);
  check("memory 200", mem.status === 200 && mem.body.state && typeof mem.body.state === "object");

  // GET /api/mcp-clients, /api/mcp-remote, /api/mcp-external, /api/admin/mcp-connections.
  const mcpClients = await get("/api/mcp-clients", userKey);
  check("mcp-clients 200", mcpClients.status === 200 &&
    Array.isArray(mcpClients.body.servers) && Array.isArray(mcpClients.body.tools));
  const mcpRemote = await get("/api/mcp-remote", userKey);
  check("mcp-remote 200 (empty, none configured)", mcpRemote.status === 200 &&
    Array.isArray(mcpRemote.body.servers) && mcpRemote.body.servers.length === 0);
  const mcpExt = await get("/api/mcp-external", userKey);
  check("mcp-external 200", mcpExt.status === 200 && Array.isArray(mcpExt.body.servers));
  const mcpConn = await get("/api/admin/mcp-connections", adminKey);
  check("mcp-connections admin 200", mcpConn.status === 200 &&
    Array.isArray(mcpConn.body.external) && Array.isArray(mcpConn.body.clients));
  check("mcp-connections non-admin 403", (await get("/api/admin/mcp-connections", userKey)).status === 403);

  // GET /api/normalize-list.
  const nlist = await get("/api/normalize-list", userKey);
  check("normalize-list 200", nlist.status === 200 &&
    Array.isArray(nlist.body.dialects) && nlist.body.dialects.includes("openai") &&
    nlist.body.dialects.includes("llamacpp") && Array.isArray(nlist.body.models));

  // GET /status.
  const status = await get("/status", userKey);
  check("status 200", status.status === 200 && status.body.server === "ZombieCoder" &&
    status.body.port === TEST_PORT && typeof status.body.uptimeSec === "number" &&
    typeof status.body.startedAt === "string");

  // GET /api/config (admin only) — key lookup + secret redaction + 404.
  state.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run("TEST_SECRET_KEY", "shh-123");
  state.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run("TEST_PLAIN", "hello");
  const cfgKeys = await get("/api/config", adminKey);
  check("config keys 200", cfgKeys.status === 200 && Array.isArray(cfgKeys.body.keys) &&
    cfgKeys.body.keys.includes("TEST_PLAIN"));
  const cfgSecret = await get("/api/config?key=TEST_SECRET_KEY", adminKey);
  check("config secret redacted", cfgSecret.status === 200 && cfgSecret.body.value === "***" &&
    cfgSecret.body.source === "db");
  const cfgPlain = await get("/api/config?key=TEST_PLAIN", adminKey);
  check("config plain value", cfgPlain.status === 200 && cfgPlain.body.value === "hello");
  const cfgEnv = await get("/api/config?key=PORT", adminKey);
  check("config env value", cfgEnv.status === 200 && cfgEnv.body.value === String(TEST_PORT) &&
    cfgEnv.body.source === "env");
  check("config missing 404", (await get("/api/config?key=DOES_NOT_EXIST_XYZ", adminKey)).status === 404);
  check("config non-admin 403", (await get("/api/config", userKey)).status === 403);

  // GET /api/verify-session.
  const issued = state.auth.issueSession(admin.user.id);
  check("session issued", issued.ok && issued.token);
  const verifyOk = await get("/api/verify-session?token=" + issued.token, userKey);
  check("verify-session true", verifyOk.status === 200 && verifyOk.body.verified === true &&
    verifyOk.body.user && verifyOk.body.user.id === admin.user.id);
  const verifyBad = await get("/api/verify-session?token=bogus", userKey);
  check("verify-session false", verifyBad.status === 200 && verifyBad.body.verified === false &&
    typeof verifyBad.body.reason === "string");

  // POST /api/normalize.
  const norm = await post("/api/normalize", userKey, {
    raw: { choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "stop" }], model: "x" },
  });
  check("normalize 200", norm.status === 200 && norm.body.object === "chat.completion" &&
    norm.body.choices[0].message.content === "hi");
  check("normalize no raw 400", (await post("/api/normalize", userKey, {})).status === 400);

  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log("API-INTEGRATION TESTS: " + passed + " passed, " + failed + " failed");
  process.exitCode = failed ? 1 : 0;
}

mainTest().catch((e) => {
  console.error("API-INTEGRATION TESTS crashed: " + (e && e.stack ? e.stack : String(e)));
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch (_) {}
  process.exitCode = 1;
});
