// Tests for Phase AD (CORS + origin allowlist, gap #62). Boots the real
// server on PORT 5050 with a fresh temp DATA_DIR and a canned provider,
// then proves the narrow CORS gate end to end: an allowed origin gets
// the headers, a disallowed origin gets none (never "*"), a preflight
// on an unknown origin is refused (204, no CORS headers), an allowed
// origin WITHOUT auth still gets 401 (auth is the boundary, not Origin),
// the app origin tracks APP_URL and is never a wildcard, the loopback
// self-origin rule passes a matching Host and refuses a rebinding Host, a "*" entry in the config grants nothing, and the SSE
// stream carries the same headers. No provider key is set; the canned
// provider is keyless loopback.
//
// Run: node tests/test-phase-ad.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5050;
const CANNED_PORT = 5160;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ad-root-"));
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-ad-data-"));
const DB_PATH = path.join(DATA_DIR, "models.db");
const REAL_MODEL = "phase-ad-model";
const ALLOWED_ORIGIN = "https://app.example.com";
const EVIL_ORIGIN = "https://evil.example.com";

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
// The "*" entry is deliberate: it must be refused and grant nothing.
process.env.CORS_ALLOWED_ORIGINS = "*," + ALLOWED_ORIGIN + ",http://localhost:3000";

const { main, state } = require("../api");

async function req(method, route, opts) {
  const o = opts || {};
  const headers = { connection: "close" };
  if (o.origin) headers.origin = o.origin;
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

function rawGet(pathname, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port: TEST_PORT, path: pathname, method: "GET", headers },
      (res) => {
        res.on("data", () => {});
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

const canned = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch (_) { body = {}; }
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
    if (req.method === "POST" && req.url === "/v1/chat/completions" && body.stream === true) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const frame = (delta, finish) => "data: " + JSON.stringify({
        id: "chatcmpl-canned", object: "chat.completion.chunk", created: 0, model: REAL_MODEL,
        choices: [{ index: 0, delta, finish_reason: finish }],
      }) + "\n\n";
      res.write(frame({ content: "hello" }, null));
      res.write(frame({}, "stop"));
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      return send(200, {
        id: "chatcmpl-canned", object: "chat.completion", created: 0, model: REAL_MODEL,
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
    } catch (_) { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

async function mainTest() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  const server = await main();
  check("gateway boots", await waitHealth(30000));
  check("cors wired at boot", !!state.cors);
  check("cors allowed list", JSON.stringify(state.cors.allowed) === JSON.stringify([ALLOWED_ORIGIN, "http://localhost:3000"]));
  check("cors refused list holds the star", JSON.stringify(state.cors.refused) === JSON.stringify(["*"]));
  const expectedAppOrigin = (() => {
    try { return new URL(String(process.env.APP_URL || "").trim()).origin; } catch (_) { return ""; }
  })();
  check(
    "cors app origin follows APP_URL (never a wildcard)",
    state.cors.appOrigin === expectedAppOrigin && !/\*/.test(state.cors.appOrigin),
    "appOrigin=" + (state.cors.appOrigin || "<empty>") + " env=" + (expectedAppOrigin || "<unset>"),
  );

  const admin = state.auth.createUser({ name: "phasead-admin", role: "admin" });
  check("test admin created", admin.ok);

  // ── Allowed origin gets the headers ──
  const allowed = await req("GET", "/health", { origin: ALLOWED_ORIGIN });
  check("allowed origin health is 200", allowed.status === 200);
  check("allowed origin echoed", allowed.headers.get("access-control-allow-origin") === ALLOWED_ORIGIN);
  check("allowed origin never star", allowed.headers.get("access-control-allow-origin") !== "*");
  check("vary origin always set", allowed.headers.get("vary") === "Origin");
  check("no credentials header (header auth only)", allowed.headers.get("access-control-allow-credentials") === null);

  // ── Disallowed origin gets none ──
  const denied = await req("GET", "/health", { origin: EVIL_ORIGIN });
  check("disallowed origin health is still 200", denied.status === 200);
  check("disallowed origin gets no allow-origin", denied.headers.get("access-control-allow-origin") === null);
  check("disallowed origin still gets vary", denied.headers.get("vary") === "Origin");

  // ── No Origin: no CORS header ──
  const plain = await req("GET", "/health", {});
  check("no origin health is 200", plain.status === 200);
  check("no origin gets no allow-origin", plain.headers.get("access-control-allow-origin") === null);

  // ── Preflight ──
  const preOk = await req("OPTIONS", "/health", { origin: ALLOWED_ORIGIN });
  check("preflight allowed is 204", preOk.status === 204);
  check("preflight allowed echoes origin", preOk.headers.get("access-control-allow-origin") === ALLOWED_ORIGIN);
  check("preflight allowed lists methods", (preOk.headers.get("access-control-allow-methods") || "").includes("POST"));
  check("preflight allowed lists headers", (preOk.headers.get("access-control-allow-headers") || "").includes("Authorization"));
  check("preflight allowed sets max-age", preOk.headers.get("access-control-max-age") === "86400");
  const preBad = await req("OPTIONS", "/health", { origin: EVIL_ORIGIN });
  check("preflight disallowed is 204", preBad.status === 204);
  check("preflight disallowed gets no allow-origin", preBad.headers.get("access-control-allow-origin") === null);
  check("preflight disallowed gets no methods", preBad.headers.get("access-control-allow-methods") === null);
  const prePlain = await req("OPTIONS", "/health", {});
  check("preflight no origin is 204", prePlain.status === 204);
  check("preflight no origin gets no allow-origin", prePlain.headers.get("access-control-allow-origin") === null);

  // ── Auth is the boundary, not Origin ──
  const noAuth = await req("POST", "/api/set-working-dir", {
    origin: ALLOWED_ORIGIN,
    body: { workingDir: path.join(DATA_DIR, "projects", "shop-a") },
  });
  check("allowed origin without auth is still 401", noAuth.status === 401);
  check("401 still carries the CORS header", noAuth.headers.get("access-control-allow-origin") === ALLOWED_ORIGIN);
  const withAuth = await req("POST", "/api/set-working-dir", {
    origin: ALLOWED_ORIGIN,
    key: admin.apiKey,
    body: { workingDir: path.join(DATA_DIR, "projects", "shop-a") },
  });
  check("allowed origin with auth is 200", withAuth.status === 200);
  check("200 carries the CORS header", withAuth.headers.get("access-control-allow-origin") === ALLOWED_ORIGIN);

  // ── Loopback self-origin: matching Host passes, rebinding fails ──
  const loop = await req("GET", "/health", { origin: "http://127.0.0.1:" + TEST_PORT });
  check("loopback self-origin echoed", loop.headers.get("access-control-allow-origin") === "http://127.0.0.1:" + TEST_PORT);
  const rebind = await rawGet("/health", { Origin: "http://127.0.0.1:" + TEST_PORT, Host: "evil.example.com" });
  check("rebinding Host gets no allow-origin", rebind.headers["access-control-allow-origin"] === undefined);

  // ── Subdomain + star-in-config grant nothing ──
  const sub = await req("GET", "/health", { origin: "https://sub.app.example.com" });
  check("subdomain gets no allow-origin", sub.headers.get("access-control-allow-origin") === null);
  check("star in config grants nothing (evil denied)", denied.headers.get("access-control-allow-origin") === null);

  // ── SSE carries the same headers ──
  const stream = await req("POST", "/v1/chat/completions", {
    origin: ALLOWED_ORIGIN,
    key: admin.apiKey,
    body: { messages: [{ role: "user", content: "Say hello" }], stream: true },
  });
  check("sse is 200", stream.status === 200);
  check("sse content-type is event-stream", (stream.headers.get("content-type") || "").includes("text/event-stream"));
  check("sse carries the CORS header", stream.headers.get("access-control-allow-origin") === ALLOWED_ORIGIN);
  check("sse body has the token", stream.text.includes("hello"));
  check("sse body ends with [DONE]", stream.text.includes("[DONE]"));
  const streamBad = await req("POST", "/v1/chat/completions", {
    origin: EVIL_ORIGIN,
    key: admin.apiKey,
    body: { messages: [{ role: "user", content: "Say hello" }], stream: true },
  });
  check("sse disallowed origin gets no allow-origin", streamBad.headers.get("access-control-allow-origin") === null);

  server.close();
  canned.close();
  fs.rmSync(TMP, { recursive: true, force: true });
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed > 0) {
    console.log("TEST_PHASE_AD_FAILED");
    process.exitCode = 1;
  } else {
    console.log("TEST_PHASE_AD_OK");
  }
}

mainTest().catch((e) => {
  console.error("TEST_PHASE_AD_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
