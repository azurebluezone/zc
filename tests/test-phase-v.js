// Tests for Phase V (POST /api/connect, gap #132). Boots the real
// server on a test port with a fresh temp DATA_DIR and a canned
// provider, with CONNECT_REQUIRE_API_KEY=false (keyless test sessions
// on). Covers the auth matrix (no auth 401; user read ok / write 403;
// admin ok; bad/expired session 401; path escape 403; .env refused;
// keyless handshake/read ok without a key, keyless write/mission/agent
// 403), the A-to-Z editor flow (editor-like /api/connect agent call ->
// chat -> LLM response -> agent -> persona -> session -> memory -> SSOT,
// canned provider), and the Phase N rate-limit ledger on this route
// (canned 429 -> next connect call 429 -> admin reset clears it).
// The real internet is never touched.
//
// Run: node tests/test-phase-v.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5155;
const CANNED_PORT = 5156;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-v-"));
const REAL_MODEL = "nvidia/nemotron-3.5-bolt-e4b";
const CODE_INPUT = "Review this code for a design pattern issue";
const SSOT_HEAD = "PHASE-V-SSOT-HEAD";
const SSOT_TAIL = "PHASE-V-SSOT-TAIL";
const SYLLABUS_MARKER = "PHASE-V-SYLLABUS-RULE";
const NOTE_MARKER = "PHASE-V-NOTE";
const ANSWER_MARKER = "PHASE-V-ANSWER";

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.DATA_DIR = DATA_DIR;
process.env.CONNECT_REQUIRE_API_KEY = "false";
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = [
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  REAL_MODEL,
  "minimaxai/minimax-m3.1-flash",
  "google/gemma-4-31b-it",
  "stepfun-ai/step-5-preview",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
].join(",");

const { main, state } = require("../api");
const { ensureWorkspacePaths } = require("../modules/workspace");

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

async function get(route, key) {
  const headers = key ? { "x-api-key": key } : {};
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, { headers });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function connect(key, payload) {
  return post("/api/connect", key, payload);
}

// The system prompt the canned provider last saw (messages[0].content).
let lastSystemPrompt = "";
let canned429 = false;

const canned = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch (_) { body = {}; }
    const first = Array.isArray(body.messages) && body.messages[0];
    lastSystemPrompt = first && first.role === "system" ? String(first.content || "") : "";
    if (canned429) {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "rate limited", code: 429 } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "chatcmpl-canned", object: "chat.completion", created: 0, model: REAL_MODEL,
      choices: [{
        index: 0,
        message: { role: "assistant", content: ANSWER_MARKER + " here is the answer, and I am " + REAL_MODEL + "." },
        finish_reason: "stop",
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
});

async function mainTest() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();

  const admin = state.auth.createUser({ name: "phasev-admin", role: "admin" });
  const user = state.auth.createUser({ name: "phasev-user", role: "user" });
  check("test users created", admin.ok && user.ok);
  const adminKey = admin.apiKey;
  const userKey = user.apiKey;

  // ── A project with SSOT + syllabus + files ──
  const proj = await state.workingDir.createProject({ name: "phase-v-shop" });
  check("project created", fs.existsSync(proj.workingDir));
  const wsPaths = ensureWorkspacePaths(proj.workingDir);
  fs.mkdirSync(path.dirname(wsPaths.ssot), { recursive: true });
  fs.writeFileSync(wsPaths.ssot, "# SSOT\n" + SSOT_HEAD + "\n" + "The shop sells shoes for 500 taka. ".repeat(40) + "\n" + SSOT_TAIL + "\n", "utf8");
  fs.writeFileSync(wsPaths.syllabus, "# Syllabus\n" + SYLLABUS_MARKER + "\nRule 1: never invent a price.\n", "utf8");
  fs.writeFileSync(path.join(proj.workingDir, "notes.txt"), NOTE_MARKER + " — remember the shop rules.\n", "utf8");
  fs.writeFileSync(path.join(proj.workingDir, ".env"), "FAKE_KEY=not-a-real-key\n", "utf8");
  fs.writeFileSync(path.join(DATA_DIR, "outside.txt"), "outside the project\n", "utf8");
  fs.symlinkSync(path.join(DATA_DIR, "outside.txt"), path.join(proj.workingDir, "link-out.txt"));

  // ── No auth at all: 401, never a session ──
  check("no auth read_file is 401", (await connect("", { action: "read_file", session_id: "nope", path: "notes.txt" })).status === 401);
  check("bad session_id is 401", (await connect(adminKey, { action: "read_file", session_id: "does-not-exist", path: "notes.txt" })).status === 401);
  check("missing session_id is 401", (await connect(adminKey, { action: "read_file", path: "notes.txt" })).status === 401);
  check("unknown action with a bad session is 401 (session first)", (await connect(adminKey, { action: "explode", session_id: "x" })).status === 401);
  check("handshake unknown project is 404", (await connect(adminKey, { action: "handshake", project: "no-such-shop" })).status === 404);

  // ── Keyless (env false): handshake without a key, read without a key ──
  const keylessHs = await connect("", { action: "handshake", project: "phase-v-shop" });
  check("keyless handshake without key is 200 (env false)", keylessHs.status === 200);
  check("keyless handshake stores keyless:true", keylessHs.body.keyless === true);
  check("keyless handshake returns no absolute path", !JSON.stringify(keylessHs.body).includes(DATA_DIR));
  const keylessId = keylessHs.body.session_id;
  check("keyless handshake returns a session id", typeof keylessId === "string" && keylessId.length > 10);
  const keylessRead = await connect("", { action: "read_file", session_id: keylessId, path: "notes.txt" });
  check("keyless read_file without key is 200", keylessRead.status === 200);
  check("keyless read returns the file content", keylessRead.body.content && keylessRead.body.content.includes(NOTE_MARKER));
  check("keyless read response has no absolute path", !JSON.stringify(keylessRead.body).includes(DATA_DIR));
  check("keyless write_file is 403", (await connect("", { action: "write_file", session_id: keylessId, path: "x.txt", content: "x" })).status === 403);
  check("keyless mission is 403", (await connect("", { action: "mission", session_id: keylessId, input: CODE_INPUT })).status === 403);
  check("keyless agent is 403", (await connect("", { action: "agent", session_id: keylessId, messages: [{ role: "user", content: CODE_INPUT }] })).status === 403);
  const keylessInfo = await connect("", { action: "info", session_id: keylessId });
  check("keyless info without key is 200", keylessInfo.status === 200);
  check("keyless info working_dir is the basename only", keylessInfo.body.working_dir === "phase-v-shop");
  check("keyless read of .env is refused", (await connect("", { action: "read_file", session_id: keylessId, path: ".env" })).status === 403);
  check("keyless read of ../ escape is 403", (await connect("", { action: "read_file", session_id: keylessId, path: "../outside.txt" })).status === 403);
  check("keyless read of absolute path is 403", (await connect("", { action: "read_file", session_id: keylessId, path: "/tmp/x" })).status === 403);
  check("keyless read through a symlink escape is 403", (await connect("", { action: "read_file", session_id: keylessId, path: "link-out.txt" })).status === 403);

  // ── Authed handshakes: admin + user ──
  const adminHs = await connect(adminKey, { action: "handshake", project: "phase-v-shop" });
  check("admin handshake is 200", adminHs.status === 200);
  check("admin handshake stores keyless:true while env is false", adminHs.body.keyless === true);
  const adminId = adminHs.body.session_id;
  const userHs = await connect(userKey, { action: "handshake", project: "phase-v-shop" });
  check("user handshake is 200", userHs.status === 200);
  const userId = userHs.body.session_id;
  check("admin cannot use another user's session (401)", (await connect(adminKey, { action: "read_file", session_id: userId, path: "notes.txt" })).status === 401);
  check("user cannot use the keyless session with a key (401, not theirs)", (await connect(userKey, { action: "read_file", session_id: keylessId, path: "notes.txt" })).status === 401);

  // ── Expired session: 401, never a reset ──
  const expHs = await connect(adminKey, { action: "handshake", project: "phase-v-shop" });
  const expId = expHs.body.session_id;
  const cached = state.sessions.activeSessions.get(expId);
  if (cached) cached.expires_at = new Date(Date.now() - 1000).toISOString();
  const sessionsFile = path.join(DATA_DIR, "sessions.json");
  const stored = JSON.parse(fs.readFileSync(sessionsFile, "utf8"));
  const row = stored.find((s) => s.id === expId);
  if (row) row.expires_at = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(sessionsFile, JSON.stringify(stored, null, 2));
  check("expired session_id is 401", (await connect(adminKey, { action: "read_file", session_id: expId, path: "notes.txt" })).status === 401);

  // ── User role: read ok, write/mission/agent 403 ──
  const userRead = await connect(userKey, { action: "read_file", session_id: userId, path: "notes.txt" });
  check("user read_file is 200", userRead.status === 200);
  check("user read returns content", userRead.body.content && userRead.body.content.includes(NOTE_MARKER));
  check("user write_file is 403", (await connect(userKey, { action: "write_file", session_id: userId, path: "x.txt", content: "x" })).status === 403);
  check("user mission is 403", (await connect(userKey, { action: "mission", session_id: userId, input: CODE_INPUT })).status === 403);
  check("user agent is 403", (await connect(userKey, { action: "agent", session_id: userId, messages: [{ role: "user", content: CODE_INPUT }] })).status === 403);
  const userList = await connect(userKey, { action: "list_directory", session_id: userId, path: "" });
  check("user list_directory is 200", userList.status === 200);
  check("user list has notes.txt", Array.isArray(userList.body.entries) && userList.body.entries.includes("notes.txt"));
  check("user list response has no absolute path", !JSON.stringify(userList.body).includes(DATA_DIR));

  // ── Admin role: file actions ──
  const adminWrite = await connect(adminKey, { action: "write_file", session_id: adminId, path: "hello.txt", content: "PHASE-V-WRITTEN\n" });
  check("admin write_file is 200", adminWrite.status === 200);
  const adminReRead = await connect(adminKey, { action: "read_file", session_id: adminId, path: "hello.txt" });
  check("admin re-reads what it wrote", adminReRead.status === 200 && adminReRead.body.content === "PHASE-V-WRITTEN\n");
  check("admin write of .env is refused", (await connect(adminKey, { action: "write_file", session_id: adminId, path: ".env", content: "x" })).status === 403);
  check("admin read of .env is refused", (await connect(adminKey, { action: "read_file", session_id: adminId, path: ".env" })).status === 403);
  check("admin read of ../ escape is 403", (await connect(adminKey, { action: "read_file", session_id: adminId, path: "../outside.txt" })).status === 403);
  check("admin write through a symlink is 403", (await connect(adminKey, { action: "write_file", session_id: adminId, path: "link-out.txt", content: "x" })).status === 403);
  const adminInfo = await connect(adminKey, { action: "info", session_id: adminId });
  check("admin info is 200", adminInfo.status === 200);
  check("admin info project is the slug", adminInfo.body.project === "phase-v-shop");
  check("unknown action with a valid session is 400", (await connect(adminKey, { action: "explode", session_id: adminId })).status === 400);

  // ── A-to-Z editor flow: /api/connect agent -> chat -> LLM -> agent ->
  // persona -> session -> memory -> SSOT (canned provider) ──
  const agentCall = await connect(adminKey, {
    action: "agent", session_id: adminId,
    messages: [{ role: "user", content: CODE_INPUT }],
  });
  check("connect agent call is 200", agentCall.status === 200);
  const answer = agentCall.body.choices && agentCall.body.choices[0] && agentCall.body.choices[0].message
    ? agentCall.body.choices[0].message.content : "";
  check("agent answer carries the canned marker", typeof answer === "string" && answer.includes(ANSWER_MARKER));
  check("agent answer has no real model name (alias only)", typeof answer === "string" && !answer.includes(REAL_MODEL));
  check("agent model field is the alias, not the real name", agentCall.body.model && agentCall.body.model !== REAL_MODEL);
  check("agent call routed to an agent", typeof agentCall.body.agentId === "string" && agentCall.body.agentId.length > 0);
  const agentId = agentCall.body.agentId;
  let personaText = "";
  try { personaText = require("../agent/" + agentId + ".js").persona || ""; } catch (_) { personaText = ""; }
  check("system prompt carries the persona", lastSystemPrompt.length > 100 && (personaText === "" || lastSystemPrompt.includes(personaText.slice(0, 40))));
  check("system prompt carries the SSOT head", lastSystemPrompt.includes(SSOT_HEAD));
  check("system prompt carries the syllabus rule", lastSystemPrompt.includes(SYLLABUS_MARKER));
  const memRows = state.db.prepare("SELECT COUNT(*) AS n FROM agent_memory WHERE session_id = ?").get(adminId);
  check("the turn is saved in agent memory under the connect session", memRows && memRows.n >= 1);
  // Second call, same input (same agent): the first turn must load back.
  const agentCall2 = await connect(adminKey, {
    action: "agent", session_id: adminId,
    messages: [{ role: "user", content: CODE_INPUT }],
  });
  check("second connect agent call is 200", agentCall2.status === 200);
  check("second system prompt loads the saved turn (memory)", lastSystemPrompt.includes(ANSWER_MARKER));

  // ── Mission through connect (reuses handleMission, admin only) ──
  const missionCall = await connect(adminKey, { action: "mission", session_id: adminId, input: CODE_INPUT });
  check("connect mission is 200", missionCall.status === 200);
  check("connect mission final carries the canned marker", typeof missionCall.body.final === "string" && missionCall.body.final.includes(ANSWER_MARKER));
  check("connect mission final has no real model name", typeof missionCall.body.final === "string" && !missionCall.body.final.includes(REAL_MODEL));

  // ── Phase N ledger on this route (last: it throttles the route) ──
  canned429 = true;
  const limitedCall = await connect(adminKey, {
    action: "agent", session_id: adminId,
    messages: [{ role: "user", content: CODE_INPUT }],
  });
  check("canned 429 makes the agent call 503", limitedCall.status === 503);
  const throttled = await connect(adminKey, { action: "info", session_id: adminId });
  check("a rate-limited provider throttles the next connect call (429)", throttled.status === 429);
  check("429 carries retryAfterMs", throttled.body.retryAfterMs > 0);
  const reset = await post("/api/rate-limit/reset", adminKey, {});
  check("admin rate-limit reset is 200", reset.status === 200);
  const afterReset = await connect(adminKey, { action: "info", session_id: adminId });
  check("connect works again after the reset", afterReset.status === 200);
  canned429 = false;

  server.close();
  canned.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed > 0) {
    console.log("TEST_PHASE_V_FAILED");
    process.exitCode = 1;
  } else {
    console.log("TEST_PHASE_V_OK");
  }
}

mainTest().catch((e) => {
  console.error("TEST_PHASE_V_ERROR", e && e.stack ? e.stack : e);
  process.exit(1);
});
