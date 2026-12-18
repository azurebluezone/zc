// Tests for Phase S (real web search, gap #46). Boots the real server
// on a test port with a fresh temp DATA_DIR, a canned provider (a local
// HTTP server that answers like OpenAI) and a canned search server (a
// local HTTP server that answers like html.duckduckgo.com/html/). The
// gateway's search endpoint is pointed at the canned server with
// WEB_SEARCH_URL, so the real internet is never touched. The canned
// search page carries a unique marker result, so the test can prove the
// results travelled from the search engine into /api/input's reply —
// and that a failing search returns an honest error, not fake results.
//
// Run: node tests/test-phase-s.js
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

const TEST_PORT = 5132;
const CANNED_PORT = 5133;
const SEARCH_PORT = 5134;
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "zc-phase-s-"));
const REAL_MODEL = "nvidia/nemotron-3.5-bolt-e4b";
const ALIAS = "code-arch";
const CODE_INPUT = "Review this code for a design pattern issue";
const SEARCH_MARKER = "PHASE-S-SEARCH-MARKER";
const SEARCH_URL = "https://example.com/phase-s-dhaka";

process.env.PORT = String(TEST_PORT);
process.env.BIND_HOST = "127.0.0.1";
process.env.DATA_DIR = DATA_DIR;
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

// The canned search server: DuckDuckGo HTML markup. The result link is a
// uddg redirect, like the real endpoint. Special queries switch the
// behavior so failure paths are tested deterministically.
let lastSearchQuery = "";
const searchServer = http.createServer((req, res) => {
  const q = new URL(req.url || "/", "http://127.0.0.1").searchParams.get("q") || "";
  lastSearchQuery = q;
  if (q.includes("TRIGGER-SEARCH-FAIL")) {
    res.writeHead(500, { "content-type": "text/html" });
    res.end("<html><body>error</body></html>");
    return;
  }
  if (q.includes("TRIGGER-SEARCH-EMPTY")) {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><body>Your search did not match any documents.</body></html>");
    return;
  }
  const page =
    "<html><body>" +
    '<div class="result results_links web-result"><div class="links_main result__body">' +
    '<h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=' +
    encodeURIComponent(SEARCH_URL) + "&rut=abc\">" + SEARCH_MARKER + " Dhaka weather</a></h2>" +
    '<a class="result__snippet" href="//duckduckgo.com/l/?uddg=' +
    encodeURIComponent(SEARCH_URL) + '&rut=abc">sunny and 32C in Dhaka</a>' +
    "</div></div>" +
    '<div class="result results_links web-result"><div class="links_main result__body">' +
    '<h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=' +
    encodeURIComponent("https://example.com/weather-bd") + '">Bangladesh weather today</a></h2>' +
    '<a class="result__snippet" href="//duckduckgo.com/l/?uddg=' +
    encodeURIComponent("https://example.com/weather-bd") + '">forecast for Dhaka</a>' +
    "</div></div>" +
    "</body></html>";
  res.writeHead(200, { "content-type": "text/html" });
  res.end(page);
});

// The canned provider: answers like OpenAI (JSON). The answer names the
// real model, so the test also proves the reply is still sanitized.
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

async function mainTest() {
  await new Promise((resolve) => canned.listen(CANNED_PORT, "127.0.0.1", resolve));
  await new Promise((resolve) => searchServer.listen(SEARCH_PORT, "127.0.0.1", resolve));
  const server = await main();

  const user = state.auth.createUser({ name: "phases-user", role: "user" });
  check("test user created", user.ok);
  const userKey = user.apiKey;

  // ── A search query via /api/input (#46): real canned results come back.
  const searched = await post("/api/input", userKey, { input: "search the web for Dhaka weather" });
  check("search input status 200", searched.status === 200);
  check("search input intent is web_search", searched.body.intent === "web_search");
  check("search returns the canned results", Array.isArray(searched.body.results) && searched.body.results.length === 2);
  check("first result carries the marker", searched.body.results[0] && searched.body.results[0].title.includes(SEARCH_MARKER));
  check("first result url is the decoded target", searched.body.results[0] && searched.body.results[0].url === SEARCH_URL);
  check("search has no error", searched.body.searchError === "");
  check("web context carries the search results", typeof searched.body.webContext === "string" && searched.body.webContext.includes(SEARCH_MARKER));
  check("search reached the canned engine", lastSearchQuery.includes("Dhaka weather"));
  check("search reply is present", typeof searched.body.reply === "string" && searched.body.reply.length > 0);
  check("search reply never carries the real name", !JSON.stringify(searched.body).includes(REAL_MODEL));

  // ── A non-search input still works, with no search at all.
  lastSearchQuery = "";
  const chat = await post("/api/input", userKey, { input: CODE_INPUT });
  check("plain chat status 200", chat.status === 200);
  check("plain chat returns a reply", typeof chat.body.reply === "string" && chat.body.reply.length > 0);
  check("plain chat ran no search", lastSearchQuery === "");
  check("plain chat has empty results", Array.isArray(chat.body.results) && chat.body.results.length === 0);
  check("plain chat has no search error", chat.body.searchError === "");

  // ── A failing search: honest error, no fake results, chat still runs.
  const failedSearch = await post("/api/input", userKey, { input: "search the web for TRIGGER-SEARCH-FAIL" });
  check("failing search status 200", failedSearch.status === 200);
  check("failing search has no results", Array.isArray(failedSearch.body.results) && failedSearch.body.results.length === 0);
  check("failing search reports the honest error", typeof failedSearch.body.searchError === "string" && failedSearch.body.searchError.includes("HTTP 500"));
  check("failing search still returns a reply", typeof failedSearch.body.reply === "string" && failedSearch.body.reply.length > 0);
  check("failing search never fakes a result", !JSON.stringify(failedSearch.body.results).includes("Search Result"));

  // ── A search with no results: honest "no results found".
  const emptySearch = await post("/api/input", userKey, { input: "search the web for TRIGGER-SEARCH-EMPTY" });
  check("empty search status 200", emptySearch.status === 200);
  check("empty search has no results", Array.isArray(emptySearch.body.results) && emptySearch.body.results.length === 0);
  check("empty search reports no results found", emptySearch.body.searchError === "no results found");

  // ── /api/input still needs auth.
  check("input needs auth", (await post("/api/input", "", { input: "search the web for Dhaka weather" })).status === 401);

  server.close();
  canned.close();
  searchServer.close();
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed > 0) {
    console.log("TEST_PHASE_S_FAILED");
    process.exitCode = 1;
  } else {
    console.log("TEST_PHASE_S_OK");
  }
}

mainTest().catch((e) => {
  console.error("TEST_PHASE_S_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
