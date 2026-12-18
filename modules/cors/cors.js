// CORS + origin allowlist (Phase AD, P2 gap #62).
//
// Narrow by design: an explicit operator allowlist, never "*" and never
// reflect-any-origin. Auth is the boundary, not Origin — an allowed
// origin still needs a key/session; CORS only decides whether a browser
// may read the response.
//
// Old code (read-only reference ~/workspace/zombiebd-copy/api.js):
//   isOriginAllowed (4842) / mcpOriginGate (4919) / getCorsOrigin (12202)
//   + the CORS header block (~12968). Same three names, same shape:
//   no Origin = native client (pass); malformed/non-http(s) = refuse;
//   allowlist + APP_URL + loopback self-origin (BOTH Origin and Host
//   must be loopback literals with the same host:port — DNS-rebinding
//   defense, via lib/net.js isLoopbackHost, no private copy here).
//
// Deliberate deviations from the old code, with reasons:
//   1. No Access-Control-Allow-Credentials. Auth in the thin gateway is
//      header-based (Bearer / x-api-key); no cookie auth is wired, so
//      credentialed mode is unnecessary surface. Revisit if a cookie
//      flow is ever wired.
//   2. Allow-Methods / Allow-Headers / Max-Age are sent on preflight
//      (OPTIONS) responses only, not on every response — they are only
//      meaningful there.
//   3. A refused origin gets NO Access-Control-Allow-Origin header at
//      all (the old code sent an empty one). Vary: Origin is always set.
//   4. The allowlist comes from ONE env key (CORS_ALLOWED_ORIGINS,
//      comma-separated, lib/env.js DEFAULTS). The old code also derived
//      origins from APP_URL + a deploy manifest + hardcoded ports
//      (lib/domain-config.js deriveCorsOrigins) — derivation is not an
//      explicit allowlist, so it is NOT used here. APP_URL's own origin
//      is still allowed (the operator's public name).
//   5. No mcpOriginGate call is wired into the thin handler: the handler
//      sets headers for every response and answers preflight itself.
//      mcpOriginGate stays available (tested) for endpoints that want
//      an origin-only 403 gate.
"use strict";

const { isLoopbackHost } = require("../../lib/net");

const CORS_METHODS = "GET, POST, OPTIONS, PUT, DELETE";
const CORS_HEADERS =
  "Origin, X-Requested-With, Content-Type, Accept, Authorization, X-Session-Id, X-Verify-Token, X-Working-Dir, X-File-Name, X-Admin-Token, X-Api-Key";
const CORS_MAX_AGE = "86400";

function parseAllowedOrigins(raw) {
  const allowed = [];
  const refused = [];
  const seen = new Set();
  const items = Array.isArray(raw) ? raw : String(raw || "").split(",");
  for (const item of items) {
    const value = String(item || "").trim();
    if (!value) continue;
    let origin = "";
    try {
      const parsed = new URL(value);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        origin = parsed.origin;
      }
    } catch (_) {
      origin = "";
    }
    // "*" is never an origin and never honored — it lands in refused so
    // the operator sees the misconfiguration at boot. A duplicate of an
    // already-kept origin is silently dropped (it IS honored).
    if (!origin) {
      refused.push(value);
    } else if (!seen.has(origin)) {
      seen.add(origin);
      allowed.push(origin);
    }
  }
  return { allowed, refused };
}

function createCors(opts) {
  const o = opts || {};
  const parsed = parseAllowedOrigins(o.allowedOrigins || "");
  let appOrigin = "";
  try {
    const app = new URL(String(o.appUrl || "").trim());
    if (app.protocol === "http:" || app.protocol === "https:") appOrigin = app.origin;
  } catch (_) {
    appOrigin = "";
  }
  const allowedSet = new Set(parsed.allowed);

  function isOriginAllowed(origin, req) {
    const value = String(origin == null ? "" : origin).trim();
    if (!value) return true;
    let parsedOrigin;
    try {
      parsedOrigin = new URL(value);
    } catch (_) {
      return false;
    }
    if (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") return false;
    if (allowedSet.has(parsedOrigin.origin)) return true;
    if (appOrigin && parsedOrigin.origin === appOrigin) return true;
    // Loopback self-origin: the local UI/tools reach this server on
    // loopback, but a DNS-rebinding page must never pass. Both the
    // Origin and the Host header must be loopback literals with the
    // same host:port.
    if (isLoopbackHost(parsedOrigin.hostname)) {
      const host = String((req && req.headers && req.headers.host) || "").trim();
      if (host) {
        try {
          const reqUrl = new URL("http://" + host);
          if (isLoopbackHost(reqUrl.hostname) && reqUrl.host === parsedOrigin.host) return true;
        } catch (_) {
          // Malformed Host: fall through to refuse.
        }
      }
    }
    return false;
  }

  function getCorsOrigin(origin, req) {
    if (!origin) return "";
    return isOriginAllowed(origin, req) ? String(origin).trim() : "";
  }

  function logRefused(req, label) {
    const origin = String((req && req.headers && req.headers.origin) || "unknown").slice(0, 120);
    const remote = (req && req.socket && req.socket.remoteAddress) || "";
    console.warn(
      "[CORS] ORIGIN_GATE_DENIED endpoint=" + String(label || "cors") +
      " origin=" + origin + " remote=" + remote,
    );
  }

  function mcpOriginGate(req, res, label) {
    if (isOriginAllowed(req && req.headers ? req.headers.origin : "", req)) return true;
    logRefused(req, label);
    const body = JSON.stringify({ error: "Forbidden: cross-origin request" });
    res.writeHead(403, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
    return false;
  }

  // Phase AL (#111): the read-only projection GET /api/config/origin
  // serves. It reports exactly what the live gate enforces — the
  // explicit allowlist, the APP_URL origin, and the entries refused
  // at boot — plus the four fixed rules of this module (a wildcard is
  // never honored, a subdomain never matches, the loopback
  // self-origin rule, no credentialed mode). Arrays are copies: a
  // caller can never mutate the gate's own lists through this.
  function describe() {
    return {
      allowed: parsed.allowed.slice(),
      app_origin: appOrigin || null,
      refused: parsed.refused.slice(),
      rules: {
        wildcard_never_allowed: true,
        subdomain_match: false,
        loopback_self_origin: true,
        credentials: false,
      },
    };
  }

  return {
    allowed: parsed.allowed,
    refused: parsed.refused,
    appOrigin,
    isOriginAllowed,
    getCorsOrigin,
    mcpOriginGate,
    logRefused,
    describe,
  };
}

module.exports = { createCors, parseAllowedOrigins, CORS_METHODS, CORS_HEADERS, CORS_MAX_AGE };
