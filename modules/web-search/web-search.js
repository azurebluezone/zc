// Real web search — Phase S (gap #46).
// DuckDuckGo HTML search over Node 24 global fetch: zero-dependency,
// no API key, no key storage. A search request carries only the query
// to the search engine — never our keys, model names, or server paths.
// Every failure is reported as an honest searchError, never faked.
"use strict";

const DEFAULT_BASE_URL = "https://html.duckduckgo.com/html/";
const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_MAX_RESULTS = 5;
const MAX_RESULTS_LIMIT = 10;
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

// One anchor at a time: the tag attributes are checked for the result
// classes, so the parse does not depend on attribute order in the page.
const ANCHOR_RE = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;

function clampLimit(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(MAX_RESULTS_LIMIT, Math.floor(n)));
}

function decodeEntities(text) {
  return String(text || "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function stripTags(text) {
  return decodeEntities(String(text || "").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

// The result link is a redirect (duckduckgo.com/l/?uddg=<encoded target>);
// the real URL is the uddg parameter. A plain or protocol-relative href
// is used as-is.
function realUrl(href) {
  const raw = decodeEntities(String(href || "").trim());
  if (!raw) return "";
  const uddg = /[?&]uddg=([^&"]+)/i.exec(raw);
  if (uddg) {
    try {
      return decodeURIComponent(uddg[1]);
    } catch (_) {
      return uddg[1];
    }
  }
  return raw.startsWith("//") ? "https:" + raw : raw;
}

// Titles (class result__a) and snippets (class result__snippet) appear in
// the same order, so they pair by index.
function parseResults(html) {
  const titles = [];
  const snippets = [];
  ANCHOR_RE.lastIndex = 0;
  let match;
  while ((match = ANCHOR_RE.exec(html)) !== null) {
    const attrs = match[1] || "";
    const text = stripTags(match[2]);
    if (/\bresult__a\b/.test(attrs)) {
      const href = /href="([^"]*)"/i.exec(attrs);
      titles.push({ title: text, url: href ? realUrl(href[1]) : "" });
    } else if (/\bresult__snippet\b/.test(attrs)) {
      snippets.push(text);
    }
  }
  const results = [];
  for (let i = 0; i < titles.length; i += 1) {
    if (!titles[i].title || !titles[i].url) continue;
    results.push({
      title: titles[i].title.slice(0, 200),
      url: titles[i].url.slice(0, 500),
      snippet: (snippets[i] || "").slice(0, 500),
    });
  }
  return results;
}

function failureReason(error) {
  if (error && error.name === "AbortError") return "search timed out";
  const msg = String((error && error.message) || error || "").replace(/\s+/g, " ").trim();
  return msg ? "search request failed: " + msg.slice(0, 120) : "search request failed";
}

function createWebSearch(opts) {
  const o = opts || {};
  const doFetch = typeof o.fetch === "function" ? o.fetch : globalThis.fetch;
  const base = typeof o.baseUrl === "string" && o.baseUrl ? o.baseUrl : DEFAULT_BASE_URL;
  const timeout = Number.isFinite(o.timeoutMs) && o.timeoutMs > 0 ? o.timeoutMs : DEFAULT_TIMEOUT_MS;
  const cap = clampLimit(o.maxResults, DEFAULT_MAX_RESULTS);

  async function search(query, searchOpts) {
    const q = String(query || "").trim();
    if (!q) return { results: [], searchError: "empty query" };
    const limit = clampLimit(searchOpts && searchOpts.maxResults, cap);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    let res;
    try {
      res = await doFetch(base + "?q=" + encodeURIComponent(q.slice(0, 200)), {
        headers: { "user-agent": USER_AGENT, accept: "text/html" },
        signal: controller.signal,
      });
    } catch (e) {
      clearTimeout(timer);
      return { results: [], searchError: failureReason(e) };
    }
    clearTimeout(timer);
    if (!res || res.status !== 200) {
      return { results: [], searchError: "search engine returned HTTP " + (res ? res.status : "no response") };
    }
    let html = "";
    try {
      html = await res.text();
    } catch (e) {
      return { results: [], searchError: "could not read search response" };
    }
    if (/captcha|anomaly/i.test(html)) {
      return { results: [], searchError: "search engine blocked the request" };
    }
    const results = parseResults(html).slice(0, limit);
    if (results.length > 0) return { results, searchError: "" };
    if (/did not match any documents/i.test(html)) {
      return { results: [], searchError: "no results found" };
    }
    return { results: [], searchError: "could not parse search results" };
  }

  return { search };
}

module.exports = { createWebSearch, DEFAULT_BASE_URL, DEFAULT_TIMEOUT_MS, DEFAULT_MAX_RESULTS, MAX_RESULTS_LIMIT };
