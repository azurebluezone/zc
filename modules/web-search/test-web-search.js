// Phase S: real web search (gap #46) — unit tests.
// A canned local HTTP server stands in for DuckDuckGo; the real internet
// is never touched. The canned pages use the html.duckduckgo.com/html/
// markup (result__a links with a uddg redirect, result__snippet anchors).
//
// Run: node modules/web-search/test-web-search.js
"use strict";

const http = require("http");
const { createWebSearch } = require("./web-search");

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

const SEARCH_PORT = 5140;

// Twelve results: enough to prove the default cap (5) and the max (10).
function ddgPage(items) {
  const rows = items.map((it) =>
    '<div class="result results_links web-result"><div class="links_main result__body">' +
    '<h2 class="result__title"><a rel="nofollow" class="result__a" href="' + it.href + '">' + it.title + "</a></h2>" +
    '<a class="result__snippet" href="' + it.href + '">' + it.snippet + "</a>" +
    "</div></div>").join("\n");
  return "<html><body>" + rows + "</body></html>";
}

const MANY = [];
for (let i = 1; i <= 12; i += 1) {
  MANY.push({
    title: "Result " + i,
    href: "//duckduckgo.com/l/?uddg=" + encodeURIComponent("https://example.com/page-" + i) + "&rut=abc",
    snippet: "Snippet " + i,
  });
}
// The first result carries markup + entities in its title and snippet,
// so decoding and tag-stripping are tested on the real path.
MANY[0] = {
  title: "<b>PHASE-S</b> Dhaka &amp; weather",
  href: "//duckduckgo.com/l/?uddg=" + encodeURIComponent("https://example.com/phase-s-dhaka") + "&rut=abc",
  snippet: "sunny &amp; <b>32C</b> in Dhaka",
};

let lastPath = "";
const canned = http.createServer((req, res) => {
  lastPath = req.url || "";
  const q = new URL(req.url || "/", "http://127.0.0.1").searchParams.get("q") || "";
  if (q.includes("TRIGGER-FAIL")) {
    res.writeHead(500, { "content-type": "text/html" });
    res.end("<html><body>error</body></html>");
    return;
  }
  if (q.includes("TRIGGER-BLOCK")) {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><body><form>Please complete the captcha to continue</form></body></html>");
    return;
  }
  if (q.includes("TRIGGER-EMPTY")) {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><body>Your search did not match any documents.</body></html>");
    return;
  }
  if (q.includes("TRIGGER-TIMEOUT")) {
    return; // never answers; the caller's timeout must fire.
  }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(ddgPage(MANY));
});

async function mainTest() {
  await new Promise((resolve) => canned.listen(SEARCH_PORT, "127.0.0.1", resolve));
  const baseUrl = "http://127.0.0.1:" + SEARCH_PORT + "/html/";
  const searcher = createWebSearch({ baseUrl });

  // ── Happy path: parse, decode, cap ──
  const out = await searcher.search("Dhaka weather");
  check("search returns results", out.results.length === 5);
  check("search has no error", out.searchError === "");
  check("first title is decoded and stripped", out.results[0].title === "PHASE-S Dhaka & weather");
  check("first url is decoded from uddg", out.results[0].url === "https://example.com/phase-s-dhaka");
  check("first snippet is decoded and stripped", out.results[0].snippet === "sunny & 32C in Dhaka");
  check("second url is decoded from uddg", out.results[1].url === "https://example.com/page-2");
  check("request carries only the query", lastPath === "/html/?q=Dhaka%20weather");

  // ── Caps ──
  const ten = await searcher.search("Dhaka weather", { maxResults: 10 });
  check("maxResults 10 returns 10", ten.results.length === 10);
  const fifty = await searcher.search("Dhaka weather", { maxResults: 50 });
  check("maxResults 50 clamps to 10", fifty.results.length === 10);
  const two = await searcher.search("Dhaka weather", { maxResults: 2 });
  check("maxResults 2 returns 2", two.results.length === 2);
  const capped = createWebSearch({ baseUrl, maxResults: 3 });
  check("constructor maxResults is honored", (await capped.search("Dhaka weather")).results.length === 3);

  // ── Honest failures: no fake results, ever ──
  const empty = await searcher.search("   ");
  check("empty query is an honest error", empty.results.length === 0 && empty.searchError === "empty query");
  const fail = await searcher.search("TRIGGER-FAIL test");
  check("HTTP 500 is an honest error", fail.results.length === 0 && fail.searchError === "search engine returned HTTP 500");
  const blocked = await searcher.search("TRIGGER-BLOCK test");
  check("block page is an honest error", blocked.results.length === 0 && blocked.searchError === "search engine blocked the request");
  const none = await searcher.search("TRIGGER-EMPTY test");
  check("no-results page is an honest error", none.results.length === 0 && none.searchError === "no results found");
  const slow = createWebSearch({ baseUrl, timeoutMs: 100 });
  const timedOut = await slow.search("TRIGGER-TIMEOUT test");
  check("timeout is an honest error", timedOut.results.length === 0 && timedOut.searchError === "search timed out");
  const dead = createWebSearch({ baseUrl: "http://127.0.0.1:1/html/", timeoutMs: 5000 });
  const refused = await dead.search("Dhaka weather");
  check("connection refused is an honest error", refused.results.length === 0 && refused.searchError.length > 0);

  // ── Injected fetch is used when given (no network at all) ──
  const injected = createWebSearch({
    fetch: async () => ({ status: 200, text: async () => ddgPage([MANY[0]]) }),
  });
  const injectedOut = await injected.search("anything");
  check("injected fetch works", injectedOut.results.length === 1 && injectedOut.results[0].url === "https://example.com/phase-s-dhaka");

  canned.close();
  console.log("\npassed=" + passed + " failed=" + failed);
  if (failed > 0) {
    console.log("TEST_WEB_SEARCH_FAILED");
    process.exitCode = 1;
  } else {
    console.log("TEST_WEB_SEARCH_OK");
  }
}

mainTest().catch((e) => {
  console.error("TEST_WEB_SEARCH_ERROR", e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
