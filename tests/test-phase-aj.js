// Tests for Phase AJ (GET /api/locks, gap #96). Boots the real server
// on PORT 5050 with a fresh temp DATA_DIR and a canned provider, then
// proves the lock-log reader end to end: the route is admin-only (401
// without a key, 403 for a non-admin user), it returns the live lock
// entries from the existing lock-log module (never invented) in the old
// route's three shapes — /api/locks (latest + stats), /api/locks/stats,
// /api/locks/YYYY-MM-DD — ?limit= is bounded by the env SSOT (default
// = max = 50) and fail-closed on bad input, the date is validated
// strictly (a bad or impossible date is 400, never a path escape), a
// real model name in an entry or an error string is replaced by its
// alias, and secret details never reach the response — not even from a
// day file written by hand before the write-time filter existed (the
// read-time re-filter). No provider key is set; the canned provider is
// keyless loopback.
//
// Run: node tests/test-phase-aj.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5172;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-aj-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-aj-data-"));
const LOCK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-aj-locks-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "nvidia/nemotron-3.5-bolt-e4b";
const ALIAS = "code-arch";
const SECRET_AT_WRITE = "SECRET-AT-WRITE-VALUE";
const SECRET_RAW_FILE = "RAW-PASSWORD-VALUE";
const TODAY = new Date().toISOString().slice(0, 10);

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
process.env.LOCK_DIR = LOCK_DIR;
process.env.UDS_OPENAI = "0";
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = [
  "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  REAL_MODEL,
  "minimaxai/minimax-m3.1-flash",
  "google/gemma-4-31b-it",
  "stepfun-ai/step-5-preview",
  "nvidia/nemotron-3.5-lightning-30b-a3b",
].join(",");
process.env.GROQ_BASE = "http://127.0.0.1:9/v1";
process.env.GEMINI_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_CLOUD_BASE = "http://127.0.0.1:9";

const { main, state } = require("../api");

async function req(method, route, opts) {
  const o = opts || {};
  const headers = { connection: "close" };
  if (o.key) headers["x-api-key"] = o.key;
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, { method, headers });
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

const canned = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => {
    raw += c;
  });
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
  const server = await main();
  check("gateway boots", await waitHealth(30000));

  const admin = state.auth.createUser({ name: "phaseaj-admin", role: "admin" });
  const plain = state.auth.createUser({ name: "phaseaj-user", role: "user" });
  check("test users created", admin.ok && plain.ok);
  const adminKey = admin.apiKey;
  const userKey = plain.apiKey;

  // ── Empty state: the log starts empty, limit is the env default ──
  const empty = await req("GET", "/api/locks", { key: adminKey });
  const emptyBody = parse(empty.text);
  check("locks for admin is 200", empty.status === 200);
  check("locks ok", emptyBody.ok === true);
  check("locks starts with no entries", emptyBody.total === 0);
  check("locks starts with no latest entries", Array.isArray(emptyBody.latest) && emptyBody.latest.length === 0);
  check("locks stats starts at zero", emptyBody.stats && emptyBody.stats.total === 0);
  check("limit defaults to the env SSOT (50)", emptyBody.limit === 50);
  check("locks carries the old details hint", typeof emptyBody.details === "string" && emptyBody.details.indexOf("/api/locks/stats") !== -1);

  // ── Auth gate: admin-only ──
  // The old route answered anonymously; the thin gateway never
  // restores that — lock entries carry session ids and input
  // previews, so the equivalent here is requireAdmin().
  const noAuth = await req("GET", "/api/locks", {});
  check("locks without key is 401", noAuth.status === 401);
  const badKey = await req("GET", "/api/locks", { key: "zc_wrongkey" });
  check("locks with a bad key is 401", badKey.status === 401);
  const nonAdmin = await req("GET", "/api/locks", { key: userKey });
  check("locks for a non-admin user is 403", nonAdmin.status === 403);
  check("non-admin 403 names the reason", parse(nonAdmin.text).reason === "admin-role-required");
  const noAuthStats = await req("GET", "/api/locks/stats", {});
  check("locks/stats without key is 401", noAuthStats.status === 401);
  const nonAdminDate = await req("GET", "/api/locks/" + TODAY, { key: userKey });
  check("locks/date for a non-admin user is 403", nonAdminDate.status === 403);

  // ── ?limit= is bounded and fail-closed ──
  for (const bad of ["0", "abc", "51", "-1", "1.5"]) {
    const r = await req("GET", "/api/locks?limit=" + encodeURIComponent(bad), { key: adminKey });
    check("locks rejects limit=" + bad, r.status === 400 && parse(r.text).error === "invalid-limit");
  }

  // ── The date is validated strictly ──
  for (const bad of ["2026-13-99", "2026-02-30", "abc", "2026-2-3", "..%2F..", "2026-01-01.json"]) {
    const r = await req("GET", "/api/locks/" + bad, { key: adminKey });
    check("locks rejects date " + bad, r.status === 400 && parse(r.text).error === "invalid-date");
  }

  // ── Two entries through the real module ──
  // One success with a secret detail (write-time filter must drop
  // it), one failure naming the real model in the model field and in
  // the error string (both must come back as the alias).
  const w1 = state.lockLog.writeLockLog({
    lock_id: "aj-1", agent: "system", operation: "session_create",
    status: "success", duration_ms: 5,
    details: { api_key: SECRET_AT_WRITE, note: "kept" }, session_id: "sess-aj-1",
  });
  const w2 = state.lockLog.writeLockLog({
    lock_id: "aj-2", agent: "agent-a", operation: "model_call",
    status: "failure", duration_ms: 20, model: REAL_MODEL,
    error: "provider failed for " + REAL_MODEL,
    details: { note: "failed-call", model_seen: REAL_MODEL },
  });
  check("module writes both entries", w1 && w1.lock_id === "aj-1" && w2 && w2.lock_id === "aj-2");

  // ── A day file written by hand, before the filter existed ──
  // A raw entry in today's file with a secret detail and the real
  // model name, plus a stale pending entry in an old file: the route
  // must re-filter the first at read time and report the second.
  const todayFile = path.join(LOCK_DIR, TODAY + ".json");
  const todayEntries = JSON.parse(fs.readFileSync(todayFile, "utf8"));
  todayEntries.push({
    lock_id: "aj-raw", timestamp: new Date().toISOString(), date: TODAY,
    time: "00:00:00", agent: "system", operation: "hand_written",
    status: "success", duration_ms: 0,
    details: { password: SECRET_RAW_FILE, note: "raw-kept" },
    session_id: "", provider: "", model: REAL_MODEL, error: "",
    request_id: "", input_preview: "",
  });
  fs.writeFileSync(todayFile, JSON.stringify(todayEntries, null, 2));
  fs.writeFileSync(path.join(LOCK_DIR, "2026-01-01.json"), JSON.stringify([{
    lock_id: "aj-stale", timestamp: "2026-01-01T00:00:00.000Z", date: "2026-01-01",
    time: "00:00:00", agent: "system", operation: "old_pending",
    status: "pending", duration_ms: 0, details: {},
    session_id: "", provider: "", model: "", error: "",
    request_id: "", input_preview: "",
  }], null, 2));

  // ── Base route: latest + stats, masked ──
  const res = await req("GET", "/api/locks", { key: adminKey });
  const body = parse(res.text);
  check("locks after writes is 200", res.status === 200);
  check("locks total counts every entry", body.total === 4);
  check("locks latest is newest first", Array.isArray(body.latest) && body.latest.length === 4 && body.latest[0].lock_id === "aj-raw");
  const fail = (body.latest || []).find((e) => e.lock_id === "aj-2") || {};
  check("failure entry model is the alias", fail.model === ALIAS);
  check("failure entry error names the alias, never the real model", fail.error === "provider failed for " + ALIAS);
  check("failure entry detail naming the real model is masked", fail.details && fail.details.model_seen === ALIAS);
  const ok1 = (body.latest || []).find((e) => e.lock_id === "aj-1") || {};
  check("success entry keeps its safe detail", ok1.details && ok1.details.note === "kept");
  check("success entry drops its secret detail", ok1.details && !("api_key" in ok1.details));
  const raw = (body.latest || []).find((e) => e.lock_id === "aj-raw") || {};
  check("hand-written entry model is the alias", raw.model === ALIAS);
  check("hand-written entry drops its secret detail at read time", raw.details && raw.details.note === "raw-kept" && !("password" in raw.details));
  check("stats total matches", body.stats && body.stats.total === 4);
  check("stats by_status counts", body.stats && body.stats.by_status && body.stats.by_status.success === 2 && body.stats.by_status.failure === 1 && body.stats.by_status.pending === 1);
  check("stats error string names the alias, never the real model", body.stats && body.stats.by_agent && body.stats.by_agent["agent-a"] && body.stats.by_agent["agent-a"].errors[0] === "provider failed for " + ALIAS);
  check("stats stale entry is reported", body.stats && body.stats.stale && body.stats.stale.count === 1 && body.stats.stale.lock_ids[0] === "aj-stale");
  check("stats latest is masked too", body.stats && Array.isArray(body.stats.latest) && body.stats.latest.every((e) => e.model !== REAL_MODEL));

  // ── ?limit=1 returns one latest entry ──
  const one = await req("GET", "/api/locks?limit=1", { key: adminKey });
  const oneBody = parse(one.text);
  check("limit=1 returns one latest entry", oneBody.limit === 1 && Array.isArray(oneBody.latest) && oneBody.latest.length === 1);
  check("limit=1 keeps the total", oneBody.total === 4);

  // ── Date route ──
  const day = await req("GET", "/api/locks/" + TODAY, { key: adminKey });
  const dayBody = parse(day.text);
  check("locks/date is 200", day.status === 200);
  check("locks/date echoes the date", dayBody.date === TODAY);
  check("locks/date counts today only", dayBody.count === 3 && Array.isArray(dayBody.locks) && dayBody.locks.length === 3);
  check("locks/date entries are masked", dayBody.locks.every((e) => e.model !== REAL_MODEL));
  const emptyDay = await req("GET", "/api/locks/2026-03-04", { key: adminKey });
  const emptyDayBody = parse(emptyDay.text);
  check("locks/date with no file is empty, not an error", emptyDay.status === 200 && emptyDayBody.count === 0 && emptyDayBody.locks.length === 0);

  // ── Stats route ──
  const st = await req("GET", "/api/locks/stats", { key: adminKey });
  const stBody = parse(st.text);
  check("locks/stats is 200", st.status === 200);
  check("locks/stats total matches", stBody.stats && stBody.stats.total === 4);
  check("locks/stats stale entry is reported", stBody.stats && stBody.stats.stale && stBody.stats.stale.count === 1);

  // ── Nothing leaks: no real model name, no secret, no path, no IP ──
  check("locks body has no real model name", res.text.indexOf(REAL_MODEL) === -1);
  check("locks body has no write-time secret", res.text.indexOf(SECRET_AT_WRITE) === -1);
  check("locks body has no raw-file secret", res.text.indexOf(SECRET_RAW_FILE) === -1);
  check("locks body has no temp root path", res.text.indexOf(TMP) === -1);
  check("locks body has no data dir path", res.text.indexOf(DATA_DIR) === -1);
  check("locks body has no lock dir path", res.text.indexOf(LOCK_DIR) === -1);
  check("locks body has no loopback IP", res.text.indexOf("127.0.0.1") === -1);
  check("locks date body has no real model name", day.text.indexOf(REAL_MODEL) === -1);
  check("locks stats body has no real model name", st.text.indexOf(REAL_MODEL) === -1);

  // ── The route is discoverable ──
  const root = await req("GET", "/", {});
  check("root lists GET /api/locks", root.text.indexOf("GET /api/locks") !== -1);

  await state.transport.close();
  try {
    server.close();
  } catch (_) {}
  canned.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  fs.rmSync(LOCK_DIR, { recursive: true, force: true });
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed) process.exitCode = 1;
}

mainTest().catch((e) => {
  console.error("FATAL", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
