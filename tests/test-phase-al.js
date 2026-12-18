// Tests for Phase AL (GET /api/config/origin, gap #111). Boots the real
// server on PORT 5050 with a fresh temp DATA_DIR and a canned
// provider, then proves the origin config end to end: the route is
// admin-only (401 without a key, 403 for a non-admin user), it returns
// the live CORS module's own describe() state (explicit allowlist,
// APP_URL origin, refused entries, the four fixed rules) plus the
// server's own origin identity, the allowlist it reports is the one
// the live gate actually honors (allowed Origin gets the CORS header,
// disallowed gets none), the route is read-only (POST falls through
// to 404), and the body carries no secret, no path, no IP, and no
// real model name. No provider key is set; the canned provider is
// keyless loopback.
//
// Run: node tests/test-phase-al.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5172;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-al-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-al-data-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "phase-al-model";
const APP_URL = "https://gateway.example.com";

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
process.env.ZC_MODEL = REAL_MODEL;
process.env.CUSTOM_PROVIDER_1_URL = "http://127.0.0.1:" + CANNED_PORT + "/v1";
process.env.CUSTOM_PROVIDER_1_MODELS = REAL_MODEL;
process.env.GROQ_BASE = "http://127.0.0.1:9/v1";
process.env.GEMINI_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_BASE = "http://127.0.0.1:9";
process.env.OLLAMA_CLOUD_BASE = "http://127.0.0.1:9";
// The allowlist under test: two good origins, a wildcard and a bad
// entry (both refused at boot, never honored), and a duplicate.
process.env.CORS_ALLOWED_ORIGINS =
  "https://shop.example.com, http://localhost:3000, *, not-a-url, https://shop.example.com";
process.env.APP_URL = APP_URL;

const { main, state } = require("../api");

async function req(method, route, opts) {
  const o = opts || {};
  const headers = { connection: "close" };
  if (o.key) headers["x-api-key"] = o.key;
  if (o.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch("http://127.0.0.1:" + TEST_PORT + route, {
    method,
    headers,
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text };
}

// Raw request with an Origin header (fetch forbids setting Origin).
function reqWithOrigin(origin, key) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: "127.0.0.1",
        port: TEST_PORT,
        path: "/api/config/origin",
        method: "GET",
        headers: { origin, "x-api-key": key || "" },
      },
      (res) => {
        let text = "";
        res.on("data", (c) => {
          text += c.toString("utf8");
        });
        res.on("end", () => resolve({ status: res.statusCode, allowOrigin: res.headers["access-control-allow-origin"] || "", text }));
      },
    );
    request.on("error", reject);
    request.end();
  });
}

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
      return send(200, {
        id: "chatcmpl-canned",
        object: "chat.completion",
        created: 0,
        model: REAL_MODEL,
        choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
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
      if (res.status === 200 && JSON.parse(res.text).ok) return true;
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

  const admin = state.auth.createUser({ name: "phaseal-admin", role: "admin" });
  check("test admin created", admin.ok);
  const adminKey = admin.apiKey;
  const plain = state.auth.createUser({ name: "phaseal-user", role: "user" });
  check("test non-admin created", plain.ok);

  // ── The CORS module is wired at boot, from the env allowlist ──
  check("cors wired at boot", !!state.cors);
  const live = state.cors.describe();
  check(
    "live allowlist is the two good origins",
    JSON.stringify(live.allowed) === JSON.stringify(["https://shop.example.com", "http://localhost:3000"]),
  );
  check("live app_origin is the APP_URL origin", live.app_origin === APP_URL);
  check("live refused lists star and bad entry", JSON.stringify(live.refused) === JSON.stringify(["*", "not-a-url"]));

  // ── Auth gate: admin-only ──
  // The old route was public, but its body never held the allowlist;
  // the allowlist is operator config, so this route is admin-only
  // like /api/transports and /api/pusher-config.
  const noAuth = await req("GET", "/api/config/origin", {});
  check("config/origin without key is 401", noAuth.status === 401);
  const badKey = await req("GET", "/api/config/origin", { key: "zc_wrongkey" });
  check("config/origin with a bad key is 401", badKey.status === 401);
  const nonAdmin = await req("GET", "/api/config/origin", { key: plain.apiKey });
  check("config/origin for a non-admin user is 403", nonAdmin.status === 403);
  let nonAdminBody = {};
  try {
    nonAdminBody = JSON.parse(nonAdmin.text);
  } catch (_) {}
  check("non-admin 403 names the reason", nonAdminBody.reason === "admin-role-required");

  // ── The config itself ──
  const res = await req("GET", "/api/config/origin", { key: adminKey });
  check("config/origin for admin is 200", res.status === 200);
  let body = {};
  try {
    body = JSON.parse(res.text);
  } catch (_) {}
  check("config ok", body.ok === true);
  check("config has generated_at", typeof body.generated_at === "string" && body.generated_at.length > 0);
  check("config server name is ZombieCoder", body.server && body.server.name === "ZombieCoder");
  check("config server version matches package", body.server && body.server.version === require("../package.json").version);
  check("config server url is the app origin", body.server && body.server.url === APP_URL);
  check(
    "config allowed matches the live gate",
    JSON.stringify(body.allowed) === JSON.stringify(live.allowed),
  );
  check("config app_origin matches the live gate", body.app_origin === live.app_origin);
  check(
    "config refused matches the live gate",
    JSON.stringify(body.refused) === JSON.stringify(live.refused),
  );
  check(
    "config rules are the module's fixed rules",
    JSON.stringify(body.rules) ===
      JSON.stringify({ wildcard_never_allowed: true, subdomain_match: false, loopback_self_origin: true, credentials: false }),
  );
  check("config names its source key", body.source_key === "CORS_ALLOWED_ORIGINS");
  check("config is read-only", body.read_only === true);
  // Every field matches describe() exactly — the route reports the
  // live CORS module, it does not keep its own copy of the config.
  const d2 = state.cors.describe();
  check(
    "config matches describe()",
    JSON.stringify(body.allowed) === JSON.stringify(d2.allowed) &&
      body.app_origin === d2.app_origin &&
      JSON.stringify(body.refused) === JSON.stringify(d2.refused) &&
      JSON.stringify(body.rules) === JSON.stringify(d2.rules),
  );

  // ── The reported allowlist is the one the gate honors ──
  const allowedReq = await reqWithOrigin("https://shop.example.com", adminKey);
  check("allowed origin gets the CORS header", allowedReq.status === 200 && allowedReq.allowOrigin === "https://shop.example.com");
  const refusedReq = await reqWithOrigin("https://evil.example.com", adminKey);
  check("disallowed origin gets no CORS header", refusedReq.status === 200 && refusedReq.allowOrigin === "");
  const starReq = await reqWithOrigin("https://shop.example.com.evil.example.com", adminKey);
  check("subdomain of an allowed origin gets no CORS header", starReq.status === 200 && starReq.allowOrigin === "");

  // ── Read-only: no mutation endpoint on this path ──
  const post = await req("POST", "/api/config/origin", { key: adminKey, body: { allowed: ["https://evil.example.com"] } });
  check("POST /api/config/origin is 404", post.status === 404);
  let postBody = {};
  try {
    postBody = JSON.parse(post.text);
  } catch (_) {}
  check("POST 404 names not-found", postBody.error === "not-found");
  check("the allowlist is unchanged after the POST", JSON.stringify(state.cors.describe().allowed) === JSON.stringify(live.allowed));

  // ── Nothing leaks: no path, no IP, no model name, no secret ──
  check("config body has no temp root path", res.text.indexOf(TMP) === -1);
  check("config body has no data dir path", res.text.indexOf(DATA_DIR) === -1);
  check("config body has no real model name", res.text.indexOf(REAL_MODEL) === -1);
  check("config body has no key field", body.key === undefined);
  check("config body has no tools list", body.tools === undefined);

  // ── The route is discoverable ──
  const root = await req("GET", "/", {});
  check("root lists GET /api/config/origin", root.text.indexOf("GET /api/config/origin") !== -1);

  await state.transport.close();
  try {
    server.close();
  } catch (_) {}
  canned.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed) process.exitCode = 1;
}

mainTest().catch((e) => {
  console.error("FATAL", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
