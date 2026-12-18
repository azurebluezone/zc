"use strict";

/**
 * lib/connectors/graph.js - one minimal Meta Graph API client.
 *
 * Base URL + version come from the env SSOT (GRAPH_API_BASE /
 * GRAPH_API_VERSION); a connector row may override the base (apiBase,
 * admin-set, e.g. a local stub in tests). The token travels as a
 * query param (access_token) because the Graph API accepts it there
 * and the facebook-ads MCP server already does the same; it is never
 * written into an error message, a log line, or a returned body.
 * Every call has a 15s timeout; a timeout is a 504, never a hang.
 */

function graphBase(apiBase) {
  const base = String(apiBase || process.env.GRAPH_API_BASE || "https://graph.facebook.com").replace(/\/+$/, "");
  const version = String(process.env.GRAPH_API_VERSION || "v21.0").replace(/^\/+|\/+$/g, "");
  return base + "/" + version;
}

function scrubErrorText(text) {
  // Meta error bodies sometimes echo the request; cut anything that
  // looks like a token before it leaves the server.
  return String(text || "").replace(/access_token=[^&\s"]+/gi, "access_token=[redacted]").slice(0, 300);
}

async function graphCall(opts) {
  const base = graphBase(opts.apiBase);
  const url = new URL(base + opts.path);
  url.searchParams.append("access_token", opts.token);
  for (const [k, v] of Object.entries(opts.params || {})) {
    if (v === undefined || v === null || v === "") continue;
    url.searchParams.append(k, typeof v === "object" ? JSON.stringify(v) : String(v));
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(url.toString(), {
      method: opts.method || "GET",
      headers: { "Content-Type": "application/json", "User-Agent": "ZombieCoder-gateway/3.2.1" },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (_) {
      json = null;
    }
    if (!res.ok) {
      const msg = json && json.error && json.error.message
        ? String(json.error.message).slice(0, 200)
        : "graph-api-error";
      const code = json && json.error && json.error.code !== undefined ? json.error.code : null;
      return { ok: false, status: res.status, error: msg, code };
    }
    return { ok: true, status: res.status, data: json === null ? { raw: text.slice(0, 1000) } : json };
  } catch (e) {
    if (e && e.name === "AbortError") return { ok: false, status: 504, error: "graph-api-timeout" };
    return { ok: false, status: 502, error: scrubErrorText(e && e.message ? e.message : "graph-api-unreachable") };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { graphBase, graphCall, scrubErrorText };
