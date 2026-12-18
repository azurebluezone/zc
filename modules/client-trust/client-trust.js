// Client trust — Phase H.
// The trust surface a client sees: response headers, version metadata,
// and the TLS handshake. PLAN-V2 section 6: without proper headers,
// metadata, version, and an SSL/TLS handshake, no client will trust the
// server. The audit found almost none of it: TLS is an internal Caddy
// CA, there is no public certificate, and there is no version or
// capability handshake.
//
// This module defines the contract and verifies it. It does NOT terminate
// TLS, mint certificates, or perform a live handshake: TLS ends at Caddy
// (the KD proxy), ACME belongs to Caddy, and there is no live server
// here. The handshake checklist runs against an injected `probe` — the
// production probe seam (node-tls-probe.js) observes a real connection,
// but its HTTPS success path can only be proven at the live gate. Every
// check this module claims is runnable in the test suite with injected
// seams; anything that needs a live server is listed in LIVE_GATE_ITEMS
// and in the step doc, never claimed as verified here.
//
// The core has no require calls and does no I/O of its own. It takes
// injected dependencies: `probe` (handshake observations) and, for the
// operator-side ACME check, a plain status object the caller supplies.
//
// Two directions, one contract:
//   buildTrustHeaders(versionInfo) — what our server sends.
//   checkHeaders(headers)         — what a client must see.
// What we build must pass what we check (round-trip tested).
//
// Rules enforced here:
// - Fail closed. A missing header, a malformed version, an unknown
//   capability, an expired certificate, an unverified CA, or a probe
//   error is a failure, never a pass and never a silent skip.
// - Version is public; internals are not. A version header is fine.
//   A header value carrying an internal path, the internal bind address,
//   or a database filename is a leak and fails the header check.
// - The server identifies itself as "ZombieCoder" in
//   x-zombiecoder-server. The `Server` header belongs to the proxy
//   (Caddy) and is not policed here beyond the leak rule.
"use strict";

const VERSION_RE = /^\d+\.\d+\.\d+$/;
const API_VERSION_RE = /^v[1-9]\d*$/;
const BUILD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MEDIA_TYPE_RE = /^[^/\s;]+\/[^/\s;]+(\s*;.*)?$/;
const HOSTNAME_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/;

const SERVER_IDENTITY = "ZombieCoder";
const DEFAULT_CONTENT_TYPE = "application/json; charset=utf-8";
const HSTS_MIN_MAX_AGE = 31536000;
const HSTS_VALUE = "max-age=31536000; includeSubDomains";
const CERT_WARN_DAYS = 30;
const CERT_FAIL_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

// Capabilities a server may advertise. Closed vocabulary, defined here:
// chat, stream, tools come from the model interface (PLAN-V2 section 4);
// mission from the shared persona pool (section 8); skills from Phase F.
// An unknown capability is an error, never ignored.
const CAPABILITIES = ["chat", "stream", "tools", "mission", "skills"];

// What only a live server can prove. The module never claims these.
const LIVE_GATE_ITEMS = [
  "real TLS handshake against a public host (probe seam https path)",
  "certificate verified by a public CA, not the internal Caddy CA",
  "Strict-Transport-Security as actually served by the Caddy proxy",
  "ACME renewal state read from the proxy (Caddy admin API)",
];

class ClientTrustError extends Error {
  constructor(detail) {
    super(detail);
    this.name = "ClientTrustError";
    this.code = "ZC_CLIENT_TRUST";
  }
}

function fail(message) {
  throw new ClientTrustError(message);
}

function shortError(error) {
  return String((error && error.message) || error).slice(0, 200);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// One leak rule, used by the header check only. A public response must
// never carry an internal path, the internal bind address, or a database
// filename. The list is the leak rule from PLAN-V2 section 6 ("no
// internal paths or details"), written as patterns, not prose.
const LEAK_PATTERNS = [
  /(^|[\s"'=:\/])(home|root|tmp|var|etc|opt|usr|srv)\//,
  /[a-z]:\\[^\s]*/i,
  /dist\//,
  /\.zombiecoder/,
  /models\.db/,
  /127\.0\.0\.1/,
];

function hasLeak(text) {
  const value = String(text);
  for (const pattern of LEAK_PATTERNS) {
    if (pattern.test(value)) return pattern;
  }
  return null;
}

// Phase AP (audit D-06): the scrub half of the sendJson fail-closed.
// Every match of a leak pattern is replaced by a placeholder, so the
// response stays usable (same status, same shape) while the internal
// detail never reaches the wire. A global copy of each pattern is used
// — replace with a non-global regex would scrub only the first hit.
function scrubLeak(text) {
  let value = String(text);
  for (const pattern of LEAK_PATTERNS) {
    const flags = pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g";
    value = value.replace(new RegExp(pattern.source, flags), "[redacted]");
  }
  return value;
}

// Validates a version-info contract and returns a normalized copy.
// Throws ClientTrustError on the first problem — fail closed, at
// construction time, so a bad contract can never be checked against.
function validateVersionInfo(info) {
  if (!isPlainObject(info)) fail("version info must be an object");
  if (typeof info.server !== "string" || !VERSION_RE.test(info.server)) {
    fail("server version must be strict semver (MAJOR.MINOR.PATCH), got: " + String(info.server));
  }
  if (typeof info.api !== "string" || !API_VERSION_RE.test(info.api)) {
    fail("api version must be vN (e.g. v1), got: " + String(info.api));
  }
  if (typeof info.build !== "string" || !BUILD_ID_RE.test(info.build)) {
    fail("build id must be 1-64 chars of letters, digits, . _ -, got: " + String(info.build));
  }
  const capabilities = info.capabilities === undefined ? [] : info.capabilities;
  if (!Array.isArray(capabilities)) fail("capabilities must be an array");
  const seen = new Set();
  for (const capability of capabilities) {
    if (typeof capability !== "string" || !CAPABILITIES.includes(capability)) {
      fail("unknown capability: " + String(capability));
    }
    if (seen.has(capability)) fail("duplicate capability: " + capability);
    seen.add(capability);
  }
  return {
    server: info.server,
    api: info.api,
    build: info.build,
    capabilities: capabilities.slice(),
  };
}

// Builds the exact header set our server sends. The set is derived
// from REQUIRED_HEADERS below: one definition, builder and checker
// both read it, so they cannot drift apart. Each entry carries a
// `build` function (what the server sends) next to its `check`
// function (what the client must see).
function buildTrustHeaders(info, contentType) {
  const version = validateVersionInfo(info);
  const type = contentType === undefined ? DEFAULT_CONTENT_TYPE : contentType;
  if (typeof type !== "string" || !MEDIA_TYPE_RE.test(type)) {
    fail("content type must be a media type (type/subtype), got: " + String(type));
  }
  const headers = {};
  for (const required of REQUIRED_HEADERS) {
    headers[required.name] = required.build(version, type);
  }
  return headers;
}

// Required headers, in the order they are checked. Each entry names the
// header, the exact rule, and why a client needs it. `build` says what
// the server sends (version and content type come from the caller);
// `check` receives the header's value (already joined when duplicated)
// and returns true when the value is acceptable.
const REQUIRED_HEADERS = [
  {
    name: "content-type",
    why: "a client cannot parse a body without a media type",
    build: (version, contentType) => contentType,
    check: (value) => MEDIA_TYPE_RE.test(value),
    bad: "must be a media type (type/subtype)",
  },
  {
    name: "x-zombiecoder-version",
    why: "PLAN-V2 section 6: the version header is how a client knows what it talks to",
    build: (version) => version.server,
    check: (value) => VERSION_RE.test(value),
    bad: "must be strict semver (MAJOR.MINOR.PATCH)",
  },
  {
    name: "x-zombiecoder-server",
    why: "the server declares itself; the Server header belongs to the proxy",
    build: () => SERVER_IDENTITY,
    check: (value) => value === SERVER_IDENTITY,
    bad: "must be exactly '" + SERVER_IDENTITY + "'",
  },
  {
    name: "x-content-type-options",
    why: "stops browsers from sniffing a body into another type",
    build: () => "nosniff",
    check: (value) => value.toLowerCase() === "nosniff",
    bad: "must be 'nosniff'",
  },
  {
    name: "strict-transport-security",
    why: "a public client must only ever come back over HTTPS; the proxy (Caddy) must be configured to send this",
    build: () => HSTS_VALUE,
    check: (value) => {
      const first = value.split(";")[0].trim().toLowerCase();
      if (!first.startsWith("max-age=")) return false;
      const seconds = parseInt(first.slice("max-age=".length), 10);
      return Number.isFinite(seconds) && seconds >= HSTS_MIN_MAX_AGE;
    },
    bad: "must be max-age=" + HSTS_MIN_MAX_AGE + " or more",
  },
];

// Normalizes raw headers into a lowercase-name object. Accepts a plain
// object (any casing) or an array of [name, value] pairs. Duplicate
// values are joined with ", " the way Node does. Returns null when the
// input is not headers at all.
function normalizeHeaders(headers) {
  if (isPlainObject(headers)) {
    const out = {};
    for (const name of Object.keys(headers)) {
      const value = headers[name];
      if (Array.isArray(value)) {
        out[name.toLowerCase()] = value.map(String).join(", ");
      } else if (typeof value === "string") {
        out[name.toLowerCase()] = value;
      } else {
        return null;
      }
    }
    return out;
  }
  if (Array.isArray(headers)) {
    const out = {};
    for (const pair of headers) {
      if (!Array.isArray(pair) || pair.length !== 2) return null;
      const name = String(pair[0]).toLowerCase();
      const value = String(pair[1]);
      out[name] = out[name] === undefined ? value : out[name] + ", " + value;
    }
    return out;
  }
  return null;
}

function checkEntry(name, ok, severity, message, extra) {
  const entry = { name, ok, severity, message };
  if (extra && typeof extra.code === "string") entry.code = extra.code;
  return entry;
}

function finishReport(checks, extra) {
  const errors = [];
  const warnings = [];
  let blocked = false;
  for (const entry of checks) {
    if (!entry.ok && entry.severity === "error") {
      blocked = true;
      errors.push(entry.message);
    } else if (!entry.ok) {
      warnings.push(entry.message);
    }
  }
  const ok = checks.length > 0 && !blocked;
  const report = { ok, verdict: ok ? "pass" : "fail", checks, errors, warnings };
  if (extra) Object.assign(report, extra);
  return report;
}

// Verifies the response headers a client sees. Fail closed: a missing or
// malformed required header is an error; a leaked internal detail is an
// error; unknown extra headers are ignored (a client tolerates them).
function checkHeaders(headers) {
  const normalized = normalizeHeaders(headers);
  if (normalized === null) {
    return finishReport([checkEntry(
      "headers", false, "error", "headers are not an object or name/value pairs",
    )]);
  }
  const checks = [];
  for (const required of REQUIRED_HEADERS) {
    const value = normalized[required.name];
    if (value === undefined) {
      checks.push(checkEntry(
        "header:" + required.name, false, "error",
        "missing required header: " + required.name + " — " + required.why,
      ));
    } else if (!required.check(value)) {
      checks.push(checkEntry(
        "header:" + required.name, false, "error",
        "invalid header " + required.name + ": " + required.bad,
      ));
    } else {
      checks.push(checkEntry(
        "header:" + required.name, true, "error",
        required.name + " ok",
      ));
    }
  }
  for (const name of Object.keys(normalized)) {
    const leak = hasLeak(name) || hasLeak(normalized[name]);
    if (leak) {
      checks.push(checkEntry(
        "header-leak", false, "error",
        "header leaks an internal detail: " + name + " (matches " + leak + ")",
      ));
      break;
    }
  }
  if (!checks.some((entry) => entry.name === "header-leak")) {
    checks.push(checkEntry("header-leak", true, "error", "no internal detail leaked"));
  }
  return finishReport(checks);
}

// One expiry rule, shared by the ACME status check and the handshake
// cert check: fail when expired or under CERT_FAIL_DAYS away, warn under
// CERT_WARN_DAYS. `expiresAt` accepts an ISO string, a Date, or epoch
// milliseconds. Returns a check entry, or null when there is nothing to
// assess (caller decides whether that is an error).
function expiryCheck(expiresAt, label) {
  let ms;
  if (expiresAt instanceof Date) ms = expiresAt.getTime();
  else if (typeof expiresAt === "number") ms = expiresAt;
  else if (typeof expiresAt === "string") ms = Date.parse(expiresAt);
  else return checkEntry(label, false, "error", label + ": expiry is not a date");
  if (!Number.isFinite(ms)) {
    return checkEntry(label, false, "error", label + ": expiry is not a parseable date");
  }
  const daysLeft = Math.floor((ms - Date.now()) / DAY_MS);
  if (daysLeft < 0) {
    return checkEntry(label, false, "error", label + ": certificate expired " + (-daysLeft) + " day(s) ago", { code: "CERT_EXPIRED" });
  }
  if (daysLeft < CERT_FAIL_DAYS) {
    return checkEntry(label, false, "error", label + ": certificate expires in " + daysLeft + " day(s)", { code: "CERT_EXPIRING_SOON" });
  }
  if (daysLeft < CERT_WARN_DAYS) {
    return checkEntry(label, false, "warning", label + ": certificate expires in " + daysLeft + " day(s)", { code: "CERT_EXPIRING" });
  }
  return checkEntry(label, true, "error", label + ": valid for " + daysLeft + " more day(s)");
}

// The ACME interface: what the server needs from the proxy (Caddy).
// ACME itself is NOT implemented here — Caddy owns provisioning and
// renewal (TLS_MODE=acme in the audit). This checker takes the status
// the proxy reports and judges it: { domain, present, expiresAt,
// autoRenew }. `expectedHost` is the bare host the certificate must
// name. A missing certificate, a domain mismatch, or an expiry under
// CERT_FAIL_DAYS fails; renewal off is a warning, because the current
// certificate may still be valid — but trust will break at expiry.
function checkCertStatus(status, expectedHost) {
  if (typeof expectedHost !== "string" || !HOSTNAME_RE.test(expectedHost)) {
    fail("expected host must be a bare hostname, got: " + String(expectedHost));
  }
  if (!isPlainObject(status)) {
    return finishReport([checkEntry(
      "cert-status", false, "error", "certificate status is not an object",
    )]);
  }
  if (status.present !== true) {
    return finishReport([checkEntry(
      "cert-present", false, "error", "no certificate present for " + expectedHost,
      { code: "CERT_MISSING" },
    )]);
  }
  const checks = [checkEntry("cert-present", true, "error", "certificate present")];
  if (typeof status.domain !== "string" || status.domain.toLowerCase() !== expectedHost.toLowerCase()) {
    checks.push(checkEntry(
      "cert-domain", false, "error",
      "certificate domain '" + String(status.domain) + "' does not match expected host '" + expectedHost + "'",
    ));
    return finishReport(checks);
  }
  checks.push(checkEntry("cert-domain", true, "error", "certificate names " + expectedHost));
  checks.push(expiryCheck(status.expiresAt, "cert-expiry"));
  if (status.autoRenew === false) {
    checks.push(checkEntry(
      "cert-renewal", false, "warning",
      "automatic renewal is off — trust breaks at expiry unless someone renews by hand",
    ));
  } else if (status.autoRenew === true) {
    checks.push(checkEntry("cert-renewal", true, "error", "automatic renewal on"));
  } else {
    checks.push(checkEntry(
      "cert-renewal", false, "warning",
      "automatic renewal state unknown — the proxy did not report it",
    ));
  }
  return finishReport(checks);
}

// Matches a certificate name against an expected host. Exact match wins;
// a "*.example.com" entry matches exactly one label ("a.example.com"
// yes, "a.b.example.com" no). Comparison is case-insensitive (DNS is).
function domainMatches(pattern, host) {
  const want = String(host).toLowerCase();
  const entry = String(pattern).toLowerCase();
  if (entry === want) return true;
  if (entry.startsWith("*.")) {
    const suffix = entry.slice(1);
    if (!want.endsWith(suffix)) return false;
    const head = want.slice(0, want.length - suffix.length);
    return head.length > 0 && !head.includes(".");
  }
  return false;
}

function certNames(cert) {
  const names = [];
  if (typeof cert.subject === "string" && cert.subject) names.push(cert.subject);
  if (Array.isArray(cert.san)) {
    for (const entry of cert.san) {
      if (typeof entry !== "string") continue;
      names.push(entry.startsWith("DNS:") ? entry.slice(4) : entry);
    }
  }
  return names;
}

// The handshake checklist: what the server must present to a client.
// Created with the contract (version info, expected host, what the
// client wants) and an injected `probe` that observes a real connection.
// `check(url)` runs the items in order and returns one report. A probe
// failure, a plain-HTTP connection, a domain mismatch, an expired or
// untrusted certificate, or a missing capability fails the handshake.
// After a probe failure or a missing TLS layer the remaining items do
// not run — there is nothing to check against. The core never performs
// a TLS handshake itself; the probe does the observing.
function createTrustChecker(options) {
  const opts = options || {};
  const probe = opts.probe;
  if (typeof probe !== "function") fail("a probe function is required");
  const version = validateVersionInfo(opts.versionInfo);
  const expectedHost = opts.expectedHost;
  if (typeof expectedHost !== "string" || !HOSTNAME_RE.test(expectedHost)) {
    fail("expected host must be a bare hostname, got: " + String(expectedHost));
  }
  const clientWants = opts.clientWants === undefined ? [] : opts.clientWants;
  if (!Array.isArray(clientWants)) fail("clientWants must be an array");
  for (const want of clientWants) {
    if (typeof want !== "string" || !CAPABILITIES.includes(want)) {
      fail("client wants unknown capability: " + String(want));
    }
  }

  async function check(url) {
    if (typeof url !== "string") fail("url must be a string");
    let parsed;
    try {
      parsed = new URL(url);
    } catch (error) {
      return finishReport([checkEntry(
        "probe", false, "error", "invalid url: " + shortError(error),
      )], { url });
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return finishReport([checkEntry(
        "probe", false, "error", "unsupported protocol: " + parsed.protocol,
      )], { url });
    }
    const checks = [];
    let observation;
    try {
      observation = await probe(url);
    } catch (error) {
      checks.push(checkEntry(
        "probe", false, "error", "probe failed: " + shortError(error),
      ));
      return finishReport(checks, { url });
    }
    if (!isPlainObject(observation)) {
      checks.push(checkEntry(
        "probe", false, "error", "probe returned no observation",
      ));
      return finishReport(checks, { url });
    }
    checks.push(checkEntry("probe", true, "error", "probe observed " + url));
    if (observation.tls !== true) {
      checks.push(checkEntry(
        "tls", false, "error",
        "no TLS — the connection is plain HTTP, nothing here is trustworthy",
        { code: "NO_TLS" },
      ));
      return finishReport(checks, { url });
    }
    checks.push(checkEntry("tls", true, "error", "TLS present"));
    const cert = observation.cert;
    if (!isPlainObject(cert)) {
      checks.push(checkEntry(
        "cert-domain", false, "error", "no certificate observed on a TLS connection",
      ));
      return finishReport(checks, { url });
    }
    const names = certNames(cert);
    if (!names.some((name) => domainMatches(name, expectedHost))) {
      checks.push(checkEntry(
        "cert-domain", false, "error",
        "certificate names " + (names.join(", ") || "(nothing)") + ", not " + expectedHost,
      ));
      return finishReport(checks, { url });
    }
    checks.push(checkEntry("cert-domain", true, "error", "certificate names " + expectedHost));
    checks.push(expiryCheck(cert.validTo, "cert-expiry"));
    if (observation.verifiedBySystemCA !== true) {
      checks.push(checkEntry(
        "cert-trusted", false, "error",
        "certificate is not verified by the system CA store (self-signed or internal CA)",
        { code: "CERT_UNTRUSTED" },
      ));
    } else {
      checks.push(checkEntry("cert-trusted", true, "error", "certificate verified by the system CA store"));
    }
    if (observation.httpVersion === "1.1" || observation.httpVersion === "2") {
      checks.push(checkEntry("http-version", true, "error", "HTTP/" + observation.httpVersion));
    } else {
      checks.push(checkEntry(
        "http-version", false, "error",
        "unexpected HTTP version: " + String(observation.httpVersion),
      ));
    }
    const headerReport = checkHeaders(observation.headers);
    for (const entry of headerReport.checks) checks.push(entry);
    if (headerReport.ok) {
      const normalized = normalizeHeaders(observation.headers);
      const seen = normalized["x-zombiecoder-version"];
      if (seen === version.server) {
        checks.push(checkEntry("version-match", true, "error", "version header matches version info (" + version.server + ")"));
      } else {
        checks.push(checkEntry(
          "version-match", false, "error",
          "version header '" + seen + "' does not match version info '" + version.server + "'",
        ));
      }
    }
    const missing = clientWants.filter((want) => !version.capabilities.includes(want));
    if (missing.length > 0) {
      checks.push(checkEntry(
        "capabilities", false, "error",
        "server does not advertise what the client wants: " + missing.join(", "),
      ));
    } else if (clientWants.length > 0) {
      checks.push(checkEntry(
        "capabilities", true, "error",
        "server advertises all " + clientWants.length + " requested capabilit" + (clientWants.length === 1 ? "y" : "ies"),
      ));
    } else {
      checks.push(checkEntry("capabilities", true, "error", "client requested no capabilities"));
    }
    return finishReport(checks, { url });
  }

  return { check };
}

module.exports = {
  VERSION_RE,
  API_VERSION_RE,
  BUILD_ID_RE,
  HOSTNAME_RE,
  SERVER_IDENTITY,
  DEFAULT_CONTENT_TYPE,
  HSTS_MIN_MAX_AGE,
  HSTS_VALUE,
  CERT_WARN_DAYS,
  CERT_FAIL_DAYS,
  CAPABILITIES,
  LIVE_GATE_ITEMS,
  ClientTrustError,
  validateVersionInfo,
  buildTrustHeaders,
  checkHeaders,
  checkCertStatus,
  domainMatches,
  createTrustChecker,
  hasLeak,
  scrubLeak,
};
