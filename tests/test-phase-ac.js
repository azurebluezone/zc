// Tests for Phase AC (lock log, gap #60). Boots the real server on
// PORT 5050 with a fresh temp DATA_DIR and a canned provider, then
// proves the lock log end to end: the session registry finally gets a
// real writeLockLog (no longer the no-op), so creating a session writes
// a session_create entry to the daily lock file; a refused call writes
// nothing; and a second holder for the same pending lock_id is refused
// on the live-wired instance. No provider key is set; the canned
// provider is keyless loopback. Gap #96 (GET /api/locks) stays open —
// this phase is the log itself, not the route.
//
// Run: node tests/test-phase-ac.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5159;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ac-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ac-data-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "phase-ac-model";
const LOCK_DIR = path.join(DATA_DIR, "locks");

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

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.APP_ROOT = TMP;
process.env.DATA_DIR = DATA_DIR;
process.env.DB_SQLITE_PATH = DB_PATH;
process.env.UDS = path.join(TMP, "mcp.sock");
process.env.UDS_OPENAI = "0";
process.env.ZC_MODEL = REAL_MODEL;
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = REAL_MODEL;
process.env.GROQ_BASE = "http://127.0.0.1:9/v1";
process.env.GEMINI_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_CLOUD_BASE = "http://127.0.0.1:9";

const { main, state } = require("../api");

async function post(route, key, payload, method) {
  const headers = { "content-type": "application/json", connection: "close" };
  if (key) headers["x-api-key"] = key;
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, {
    method: method || "POST",
    headers,
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function get(route, key) {
  const headers = { connection: "close" };
  if (key) headers["x-api-key"] = key;
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, { headers });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

const canned = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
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
    let res = null;
    try {
      res = await get("/health", "");
    } catch (_) {
      res = null;
    }
    if (res && res.status === 200 && res.body && res.body.ok) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function readTodayEntries() {
  const today = new Date().toISOString().slice(0, 10);
  const file = path.join(LOCK_DIR, today + ".json");
  if (!fs.existsSync(file)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(data) ? data : [];
  } catch (_) {
    return [];
  }
}

async function mainTest() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();
  check("gateway boots", await waitHealth(30000));
  check("lock log wired at boot", !!state.lockLog);
  check("lock dir created at boot", fs.existsSync(LOCK_DIR));
  check("log starts empty", state.lockLog.readLockLogs().length === 0);

  const admin1 = state.auth.createUser({ name: "phaseac-admin-1", role: "admin" });
  check("test admin 1 created", admin1.ok);
  const admin2 = state.auth.createUser({ name: "phaseac-admin-2", role: "admin" });
  check("test admin 2 created", admin2.ok);

  const shopDir = path.join(DATA_DIR, "projects", "shop-a");

  // ── A refused call writes nothing ──
  const noAuth = await post("/api/set-working-dir", "", { workingDir: shopDir });
  check("no auth is 401", noAuth.status === 401);
  check("refused call wrote no lock entry", readTodayEntries().length === 0);

  // ── Two sessions, two entries, in order ──
  const first = await post("/api/set-working-dir", admin1.apiKey, { workingDir: shopDir });
  check("first set-working-dir is 200", first.status === 200);
  const second = await post("/api/set-working-dir", admin2.apiKey, { workingDir: shopDir });
  check("second set-working-dir is 200", second.status === 200);

  const entries = readTodayEntries();
  check("two lock entries recorded", entries.length === 2);
  check("both are session_create", entries.every((e) => e.operation === "session_create"));
  check("both succeeded", entries.every((e) => e.status === "success"));
  check("both owned by system", entries.every((e) => e.agent === "system"));
  check("lock_ids look like sess-<id>", entries.every((e) => typeof e.lock_id === "string" && e.lock_id.startsWith("sess-")));
  check("session_ids are set and distinct", entries[0].session_id && entries[1].session_id && entries[0].session_id !== entries[1].session_id);
  check("entries are in timestamp order", entries[0].timestamp <= entries[1].timestamp);
  check("entries carry no absolute paths", !JSON.stringify(entries).includes(TMP) && !JSON.stringify(entries).includes("/tmp/"));
  check("entries carry no secrets", !JSON.stringify(entries).includes("apiKey") && !JSON.stringify(entries).includes(admin1.apiKey.slice(0, 8)));

  // ── Stats on the live instance ──
  const stats = state.lockLog.getLockStats();
  check("stats total is 2", stats.total === 2);
  check("stats counts session_create", stats.by_operation.session_create === 2);
  check("stats stale count is 0", stats.stale.count === 0);

  // ── Second holder refused on the live-wired instance ──
  const held = state.lockLog.writeLockLog({ lock_id: "e2e-dup", agent: "agent-a", operation: "lock_acquire", status: "pending" });
  check("first pending write accepted", !!held);
  const refused = state.lockLog.writeLockLog({ lock_id: "e2e-dup", agent: "agent-b", operation: "lock_acquire", status: "pending" });
  check("second pending write refused", refused === null);
  const after = readTodayEntries();
  check("log holds exactly 3 entries", after.length === 3);
  check("duplicate lock_id appears once", after.filter((e) => e.lock_id === "e2e-dup").length === 1);
  check("kept entry is the first holder", after.find((e) => e.lock_id === "e2e-dup").agent === "agent-a");
  check("fresh pending is not stale", state.lockLog.findStaleLocks().length === 0);

  server.close();
  canned.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed > 0) {
    console.log("TEST_PHASE_AC_FAILED");
    process.exitCode = 1;
  } else {
    console.log("TEST_PHASE_AC_OK");
  }
}

mainTest().catch((e) => {
  console.error("TEST_PHASE_AC_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
