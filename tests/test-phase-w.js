// Tests for Phase W (cross-session user cache, gap #7). Boots the real
// server on a test port with a fresh temp DATA_DIR and CACHE_DIR, a canned
// provider (a local HTTP server that answers like OpenAI) and a canned
// search server (a local HTTP server that answers like
// html.duckduckgo.com/html/). The gateway's search endpoint is pointed
// at the canned server with WEB_SEARCH_URL, so the real internet is never
// touched. The canned search server counts its hits: a second identical
// search by the same user must not reach it again (cache hit), a
// different user must (per-user isolation), and after a real gateway
// restart the cached answer must still come from disk, not the engine.
//
// Run: node tests/test-phase-w.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5157;
const CANNED_PORT = 5158;
const SEARCH_PORT = 5159;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-w-data-"));
const CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-w-cache-"));
const REAL_MODEL = "nvidia/nemotron-3.5-bolt-e4b";
const SEARCH_MARKER = "PHASE-W-SEARCH-MARKER";
const SEARCH_URL = "https://example.com/phase-w-dhaka";

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.DATA_DIR = DATA_DIR;
process.env.CACHE_DIR = CACHE_DIR;
process.env.WEB_SEARCH_URL = "http://127.0.0.1:" + SEARCH_PORT + "/html/";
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

// The canned search server counts every hit, so a cache hit is proven
// by the count NOT moving.
let searchHits = 0;
const searchServer = http.createServer((req, res) => {
  searchHits += 1;
  const page =
    "<html><body>" +
    '<div class="result results_links web-result"><div class="links_main result__body">' +
    '<h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=' +
    encodeURIComponent(SEARCH_URL) + '&rut=abc">' + SEARCH_MARKER + " Dhaka weather</a></h2>" +
    '<a class="result__snippet" href="//duckduckgo.com/l/?uddg=' +
    encodeURIComponent(SEARCH_URL) + '&rut=abc">sunny and 32C in Dhaka</a>' +
    "</div></div>" +
    "</body></html>";
  res.writeHead(200, { "content-type": "text/html" });
  res.end(page);
});

// The canned provider: answers like OpenAI (JSON).
const canned = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "chatcmpl-canned", object: "chat.completion", created: 0, model: REAL_MODEL,
      choices: [{
        index: 0,
        message: { role: "assistant", content: "Here is the answer, and I am " + REAL_MODEL + "." },
        finish_reason: "stop",
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
});

function countCacheFiles() {
  let n = 0;
  for (const userDir of fs.readdirSync(CACHE_DIR)) {
    const full = path.join(CACHE_DIR, userDir);
    if (!fs.statSync(full).isDirectory()) continue;
    for (const f of fs.readdirSync(full)) {
      if (f.endsWith(".json")) n += 1;
    }
  }
  return n;
}

async function mainTest() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  await new Promise((resolve) => searchServer.listen(SEARCH_PORT, "127.0.0.1", resolve));
  let server = await main();

  const user = state.auth.createUser({ name: "phase-w-user", role: "user" });
  check("test user created", user.ok);
  const userKey = user.apiKey;
  const other = state.auth.createUser({ name: "phase-w-other", role: "user" });
  check("second test user created", other.ok);

  check("user cache wired at boot", !!state.userCache);
  check("cache stats report the temp dir", state.userCache && state.userCache.stats().dir === CACHE_DIR);

  // ── First search: live, hits the engine once. ──
  const first = await post("/api/input", userKey, { input: "search the web for Dhaka weather" });
  check("first search status 200", first.status === 200);
  check("first search returns the canned results", Array.isArray(first.body.results) && first.body.results.length === 1);
  check("first result carries the marker", first.body.results[0] && first.body.results[0].title.includes(SEARCH_MARKER));
  check("first search hit the engine once", searchHits === 1);
  check("cache file written to disk", countCacheFiles() === 1);

  // ── Same user, same query: cache hit, engine not touched. ──
  const second = await post("/api/input", userKey, { input: "search the web for Dhaka weather" });
  check("second search status 200", second.status === 200);
  check("second search returns the same marker", second.body.results[0] && second.body.results[0].title.includes(SEARCH_MARKER));
  check("second search did NOT hit the engine", searchHits === 1);
  check("no extra cache file for the hit", countCacheFiles() === 1);

  // ── Different user, same query: isolation, engine hit again. ──
  const third = await post("/api/input", other.apiKey, { input: "search the web for Dhaka weather" });
  check("other user search status 200", third.status === 200);
  check("other user search hit the engine", searchHits === 2);
  check("other user got its own cache file", countCacheFiles() === 2);

  // ── Different query, same user: miss, engine hit again. ──
  const fourth = await post("/api/input", userKey, { input: "search the web for Dhaka rain" });
  check("different query status 200", fourth.status === 200);
  check("different query hit the engine", searchHits === 3);

  // ── TTL through the live cache: a 1ms entry is gone after a wait. ──
  state.userCache.set(user.user.id, "ttl-probe", "soon-gone", { ttlMs: 1 });
  await new Promise((r) => setTimeout(r, 10));
  check("live cache honours a short ttl", state.userCache.get(user.user.id, "ttl-probe") === null);

  // ── Real restart: same DATA_DIR + CACHE_DIR, same user key. ──
  await new Promise((resolve) => server.close(resolve));
  server = await main();
  check("cache re-wired after restart", !!state.userCache);
  check("restart kept the persisted entries", state.userCache.stats().entries === 3);
  const afterRestart = await post("/api/input", userKey, { input: "search the web for Dhaka weather" });
  check("after restart search status 200", afterRestart.status === 200);
  check("after restart result still carries the marker", afterRestart.body.results[0] && afterRestart.body.results[0].title.includes(SEARCH_MARKER));
  check("after restart the engine was NOT hit again", searchHits === 3);
  const afterRestartOther = await post("/api/input", other.apiKey, { input: "search the web for Dhaka weather" });
  check("other user cache also survived the restart", searchHits === 3 && afterRestartOther.status === 200);

  server.close();
  canned.close();
  searchServer.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  fs.rmSync(CACHE_DIR, { recursive: true, force: true });
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed > 0) {
    console.log("TEST_PHASE_W_FAILED");
    process.exitCode = 1;
  } else {
    console.log("TEST_PHASE_W_OK");
  }
}

mainTest().catch((e) => {
  console.error("TEST_PHASE_W_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
