// Tests for Phase Y (provider admin, gap #20). Boots the real server on
// PORT 5050 with a fresh temp DATA_DIR and a canned provider, then
// exercises the admin routes end to end: auth matrix (no key 401, user
// key 403, admin ok), validate/test/save/sync/delete, chat usable by a
// saved provider without a restart, and a real restart keeping it.
// No provider key is set; the canned provider is keyless loopback.
//
// Run: node tests/test-phase-y.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const TEST_PORT = 5050;
const CANNED_PORT = 5157;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-y-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-y-data-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "phase-y-model";
const ANSWER_MARKER = "PHASE-Y-ANSWER";
const ADMIN_KEY_BODY = "phase-y-admin-key";

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.APP_ROOT = TMP;
process.env.DATA_DIR = DATA_DIR;
process.env.DB_SQLITE_PATH = DB_PATH;
process.env.UDS = path.join(TMP, "mcp.sock");
process.env.UDS_OPENAI = "0";
process.env.ZC_MODEL = REAL_MODEL;
process.env.GROQ_BASE = "http://127.0.0.1:9/v1";
process.env.GEMINI_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_CLOUD_BASE = "http://127.0.0.1:9";

const { main, state } = require("../api");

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

async function post(route, key, payload, method) {
  const headers = { "content-type": "application/json" };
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
  const headers = key ? { "x-api-key": key } : {};
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, { headers });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function del(route, key) {
  const headers = key ? { "x-api-key": key } : {};
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, {
    method: "DELETE",
    headers,
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

// The canned provider's live model list (sync test mutates it).
const cannedModels = [REAL_MODEL];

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
      return send(200, {
        object: "list",
        data: cannedModels.map((id) => ({ id, object: "model" })),
      });
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      let parsed = {};
      try { parsed = JSON.parse(raw || "{}"); } catch (_) { parsed = {}; }
      return send(200, {
        id: "chatcmpl-canned",
        object: "chat.completion",
        created: 0,
        model: parsed.model || REAL_MODEL,
        choices: [{
          index: 0,
          message: { role: "assistant", content: ANSWER_MARKER + " ok" },
          finish_reason: "stop",
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    }
    return send(404, { error: { message: "not found" } });
  });
});

async function waitHealth(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await get("/health", "");
    if (res.status === 200 && res.body && res.body.ok) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function chat(adminKey) {
  return post("/v1/chat/completions", adminKey, {
    messages: [{ role: "user", content: "hello, what time is it in Dhaka?" }],
    stream: false,
  });
}

async function mainTest() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const cannedBase = "http://127.0.0.1:" + CANNED_PORT + "/v1";
  let server = await main();
  check("gateway boots", await waitHealth(30000));

  const admin = state.auth.createUser({ name: "phasey-admin", role: "admin" });
  const user = state.auth.createUser({ name: "phasey-user", role: "user" });
  check("test users created", admin.ok && user.ok);
  const adminKey = admin.apiKey;
  const userKey = user.apiKey;

  // ── Auth matrix ──
  check("GET providers without a key is 401", (await get("/api/admin/providers", "")).status === 401);
  check("GET providers with a user key is 403", (await get("/api/admin/providers", userKey)).status === 403);
  const list0 = await get("/api/admin/providers", adminKey);
  check("GET providers with an admin key is 200", list0.status === 200);
  check("admin list holds the env builtins", Array.isArray(list0.body.providers) && list0.body.providers.some((p) => p.id === "groq"));
  check("admin list never holds a key", !JSON.stringify(list0.body).includes("apiKey") && !JSON.stringify(list0.body).includes("enc:v1:"));
  check("POST providers without a key is 401", (await post("/api/admin/providers", "", { action: "validate", id: "custom_90" })).status === 401);
  check("POST providers with a user key is 403", (await post("/api/admin/providers", userKey, { action: "validate", id: "custom_90" })).status === 403);
  check("DELETE providers without a key is 401", (await del("/api/admin/providers/custom_90", "")).status === 401);

  // ── Unknown action + toggle (out of scope) ──
  check("unknown action is 400", (await post("/api/admin/providers", adminKey, { action: "explode" })).status === 400);
  const toggle = await post("/api/admin/providers", adminKey, { action: "toggle", id: "groq", enabled: false });
  check("toggle action is 400 (not implemented in #20)", toggle.status === 400);

  // ── Validate (no live call) ──
  const badValidate = await post("/api/admin/providers", adminKey, {
    action: "validate", id: "x", type: "openai", baseUrl: cannedBase,
  });
  check("validate rejects a bad id", badValidate.status === 400 && Array.isArray(badValidate.body.errors));
  const remoteNoKey = await post("/api/admin/providers", adminKey, {
    action: "validate", id: "custom_90", type: "openai", baseUrl: "https://example.com/v1",
  });
  check("validate requires a key for a remote provider", remoteNoKey.status === 400);
  const loopbackOk = await post("/api/admin/providers", adminKey, {
    action: "validate", id: "custom_90", type: "openai", baseUrl: cannedBase,
  });
  check("validate accepts a keyless loopback provider", loopbackOk.status === 200 && loopbackOk.body.ok === true);

  // ── Test before save (nothing persisted) ──
  const tested = await post("/api/admin/providers", adminKey, {
    action: "test", type: "openai", baseUrl: cannedBase, apiKey: ADMIN_KEY_BODY,
  });
  check("test reads the canned model list", tested.status === 200 && tested.body.ok === true && JSON.stringify(tested.body.models) === JSON.stringify([REAL_MODEL]));
  check("test without persist writes nothing", tested.body.persisted === false);
  const deadTest = await post("/api/admin/providers", adminKey, {
    action: "test", type: "openai", baseUrl: "http://127.0.0.1:9/v1",
  });
  check("test against a dead endpoint is 502", deadTest.status === 502);

  // ── Save (live key validation against the canned provider) ──
  const maxPriority = Math.max(...list0.body.providers.map((p) => p.priority));
  const saved = await post("/api/admin/providers", adminKey, {
    action: "save", id: "custom_90", name: "Phase Y Stub", type: "openai",
    baseUrl: cannedBase, apiKey: ADMIN_KEY_BODY,
  });
  check("save succeeds", saved.status === 200 && saved.body.ok === true);
  check("saved provider takes the next free priority", saved.body.provider && saved.body.provider.priority === maxPriority + 1);
  check("saved provider is source db with the probed models", saved.body.provider && saved.body.provider.source === "db" && JSON.stringify(saved.body.provider.modelList) === JSON.stringify([REAL_MODEL]));
  check("saved summary reports hasKey db and no key value", saved.body.provider && saved.body.provider.hasKey === true && saved.body.provider.keySource === "db" && !JSON.stringify(saved.body).includes(ADMIN_KEY_BODY));
  check("saved summary has no apiKey field", saved.body.provider && !("apiKey" in saved.body.provider));
  {
    const db = new DatabaseSync(DB_PATH, { readOnly: true });
    try {
      const row = db.prepare("SELECT api_key, source FROM providers WHERE id = 'custom_90'").get();
      check("saved key is encrypted at rest", row && String(row.api_key).startsWith("enc:v1:") && !String(row.api_key).includes(ADMIN_KEY_BODY));
      check("saved row is source db", row && row.source === "db");
      const model = db.prepare("SELECT enabled FROM models WHERE provider = 'custom_90' AND name = ?").get(REAL_MODEL);
      check("saved model is mirrored into the models table", model && model.enabled === 1);
    } finally {
      db.close();
    }
  }
  const envDefined = await post("/api/admin/providers", adminKey, {
    action: "save", id: "groq", type: "openai", baseUrl: cannedBase,
  });
  check("save refuses an env-defined provider", envDefined.status === 400);

  // ── Chat usable by the saved provider WITHOUT a restart ──
  const agents = await get("/api/agents", adminKey);
  check("agents list loads", agents.status === 200 && Array.isArray(agents.body.agents) && agents.body.agents.length > 0);
  const chat1 = await chat(adminKey);
  check("chat works through the saved provider without a restart", chat1.status === 200);
  const answer1 = chat1.body.choices && chat1.body.choices[0] && chat1.body.choices[0].message
    ? chat1.body.choices[0].message.content : "";
  check("chat answer carries the canned marker", typeof answer1 === "string" && answer1.includes(ANSWER_MARKER));
  check("chat answer has no real model name (alias only)", typeof answer1 === "string" && !answer1.includes(REAL_MODEL));
  check("chat model field is the alias, not the real name", chat1.body.model && chat1.body.model !== REAL_MODEL);
  const health1 = await get("/health", "");
  check("health counts the saved model as served", health1.status === 200 && health1.body.servedModels >= 1);

  // ── Sync picks up a new upstream model ──
  cannedModels.push("phase-y-model-2");
  const synced = await post("/api/admin/providers", adminKey, { action: "sync", id: "custom_90" });
  check("sync succeeds", synced.status === 200 && synced.body.ok === true);
  check("sync reports the added model", synced.body.results && synced.body.results.custom_90 && JSON.stringify(synced.body.results.custom_90.added) === JSON.stringify(["phase-y-model-2"]));
  {
    const db = new DatabaseSync(DB_PATH, { readOnly: true });
    try {
      const row = db.prepare("SELECT models FROM providers WHERE id = 'custom_90'").get();
      check("sync persists the new model list", row && String(row.models).includes("phase-y-model-2"));
    } finally {
      db.close();
    }
  }

  // ── Real restart keeps the saved provider (boot merge) ──
  server.close();
  await new Promise((r) => setTimeout(r, 500));
  server = await main();
  check("gateway reboots", await waitHealth(30000));
  const listAfterRestart = await get("/api/admin/providers", adminKey);
  const kept = (listAfterRestart.body.providers || []).find((p) => p.id === "custom_90");
  check("restart keeps the saved provider", listAfterRestart.status === 200 && kept && kept.source === "db");
  check("restart keeps its models", kept && kept.modelList.includes(REAL_MODEL) && kept.modelList.includes("phase-y-model-2"));
  const chat2 = await chat(adminKey);
  check("chat still works after the restart", chat2.status === 200);
  const answer2 = chat2.body.choices && chat2.body.choices[0] && chat2.body.choices[0].message
    ? chat2.body.choices[0].message.content : "";
  check("chat answer after restart carries the canned marker", typeof answer2 === "string" && answer2.includes(ANSWER_MARKER));

  // ── Delete refusals + removal ──
  check("delete of a missing provider is 404", (await del("/api/admin/providers/custom_99", adminKey)).status === 404);
  check("delete of a builtin is 400", (await del("/api/admin/providers/groq", adminKey)).status === 400);
  const removed = await del("/api/admin/providers/custom_90", adminKey);
  check("delete succeeds", removed.status === 200 && removed.body.ok === true);
  const listAfterDelete = await get("/api/admin/providers", adminKey);
  check("deleted provider leaves the list", !(listAfterDelete.body.providers || []).some((p) => p.id === "custom_90"));
  {
    const db = new DatabaseSync(DB_PATH, { readOnly: true });
    try {
      check("delete removes the provider models with it", db.prepare("SELECT COUNT(*) c FROM models WHERE provider = 'custom_90'").get().c === 0);
    } finally {
      db.close();
    }
  }
  const chat3 = await chat(adminKey);
  check("chat fails after the delete (model no longer served)", chat3.status === 503);

  server.close();
  canned.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed > 0) {
    console.log("TEST_PHASE_Y_FAILED");
    process.exitCode = 1;
  } else {
    console.log("TEST_PHASE_Y_OK");
  }
}

mainTest().catch((e) => {
  console.error("TEST_PHASE_Y_ERROR", e && e.stack ? e.stack : e);
  process.exit(1);
});
