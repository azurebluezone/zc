"use strict";

/**
 * lib/env.js - single source of truth for runtime configuration.
 *
 * Rules:
 *   - Every port and hostname comes from an environment variable.
 *   - Defaults live here and nowhere else.
 *   - Derived values are computed, never stored in .env.
 *   - This module has no dependencies outside the Node standard library.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { collectUdsPaths } = require("../transport/uds-gateway");
const { LOOPBACK_HOSTS } = require("./net");

const DEFAULTS = Object.freeze({
  APP_URL: "",
  MAIN_HOST: "",
  TOOL_BASE_DOMAIN: "",
  TLS_MODE: "internal",
  ACME_EMAIL: "",
  CADDY_HTTP_PORT: "80",
  CADDY_HTTPS_PORT: "443",

  APP_ROOT: "",
  BIND_HOST: "127.0.0.1",
  PORT: "5050",
  UDS_PORT: "5150",
  // Phase AE (#68): the UDS listener is explicit opt-in — "1" binds
  // the socket at boot, anything else (default "0") leaves it off.
  // The open decision (bind UDS so the editor works, or remove UDS
  // from mcp-config) is NOT decided by this flag; it only makes
  // binding possible by config. Read by the transport adapter
  // through the boot "transport" step; never a literal elsewhere.
  TRANSPORT_UDS_ENABLED: "0",
  // Relative on purpose: every dist resolves its socket under its own root,
  // so two projects on one machine never share a /tmp path.
  UDS: path.join("data", "run", "mcp.sock"),
  // Legacy names remain readable so existing test harnesses and installs
  // keep working; new deployments should set UDS_1..N only.
  UDS_PATH: path.join("data", "run", "mcp.sock"),
  GRPC_PORT: "5052",
  HTTPS_PORT: "5444",

  FRONTEND_PORT: "8081",

  // Standalone universal-adapter ports. The gateway spawns the adapter over
  // stdio, so these are only used when it is run as its own HTTP service.
  ADAPTER_HTTP_PORT: "5400",
  ADAPTER_HTTPS_PORT: "5443",

  DB_SQLITE_PATH: path.join("data", "models.db"),

  // Size budgets — one table for every bounded payload. Bytes unless the key
  // says otherwise. Consumers read these; no numeric literal lives elsewhere.
  MAX_BODY_SIZE: "10485760",      // HTTP request body (api.js readBody)
  CONNECT_READ_MAX_BYTES: "1048576",  // one POST /api/connect read_file reply
  CONNECT_WRITE_MAX_BYTES: "1048576", // one POST /api/connect write_file body
  // Phase V (#132): keyless test sessions are opt-in only — the operator
  // sets this false for local testing; default true (fail-closed).
  CONNECT_REQUIRE_API_KEY: "true",
  ATTACHMENT_MAX_BYTES: "10485760", // one chat attachment (.zombie/uploads)
  MAX_HISTORY: "10",              // session history messages
  MAX_HISTORY_CHARS: "6000",      // session history characters
  // Phase AS: client sampling bounds for /v1/chat/completions (and
  // /v1/completions) — a value outside the bound is a 400, never a
  // silent clamp. Read by api.js; never a literal elsewhere.
  CHAT_TEMPERATURE_MAX: "2",      // temperature 0..2 (OpenAI range)
  CHAT_TOP_P_MAX: "1",            // top_p 0..1 (exclusive of 0)
  CHAT_MAX_TOKENS_MAX: "8192",    // max_tokens 1..8192 per completion
  // Phase W (#7): cross-session user cache — TTL in ms, max entries.
  // Read by modules/user-cache/user-cache.js; never a literal elsewhere.
  CACHE_TTL: "86400000",          // cache entry TTL (24h)
  CACHE_MAX_ENTRIES: "1000",      // cache entries before oldest-first eviction
  // Phase AA (#45): git runtime download — the remote content URLs are
  // empty by default (operator opt-in; an admin syncs on demand, boot
  // never downloads). Caps are read by modules/git-runtime/git-runtime.js
  // through lib/size-budget.js; never a literal elsewhere.
  GIT_PERSONAS_URL: "",
  GIT_SKILLS_URL: "",
  GIT_INSTRUCTIONS_URL: "",
  GIT_DOWNLOAD_MAX_BYTES: "1048576", // one downloaded git file (1 MiB)
  GIT_DOWNLOAD_TIMEOUT_MS: "15000",   // one download request (old value)
  // Phase Y (#20): provider admin probe — one live /v1/models probe may
  // not hang the admin call. The adapters hardcode 20s and ignore
  // cfg.timeout, so provider-admin enforces this with Promise.race.
  PROVIDER_ADMIN_PROBE_TIMEOUT_MS: "15000",
  // Phase Z (#39): agent-call markers — a call result may itself hold a
  // marker, so both bounds live here and nowhere else as a literal.
  AGENT_CALL_MAX_PER_TURN: "3", // agent calls resolved in one reply
  AGENT_CALL_MAX_DEPTH: "2",    // nested-marker rounds per reply
  // Phase AC (#60): lock log — a "pending" entry older than the stale
  // threshold is an operation that never finished; max entries per
  // day file and retention days follow the old values (2000 / 30).
  // Read by modules/locks/locks.js; never a literal elsewhere.
  LOCK_STALE_MS: "3600000",      // pending entry age that counts as stale (1h)
  LOCK_MAX_PER_DAY: "2000",      // entries kept per day file
  LOCK_RETAIN_DAYS: "30",        // day files kept before rotation
  // Phase AJ (#96): lock-log reader — latest entries returned by
  // GET /api/locks per call (also the ?limit= max). The old route
  // used a fixed 50; the bound lives here now, read through
  // lib/size-budget.js, never a literal elsewhere.
  LOCK_LOG_LIMIT: "50",          // latest lock entries per call (also the ?limit= max)
  // Phase AD (#62): CORS origin allowlist — comma-separated origins
  // (operator opt-in; empty = deny all non-loopback cross-origin
  // requests). A "*" entry is refused, never honored. Read by
  // modules/cors/cors.js; never a literal elsewhere.
  CORS_ALLOWED_ORIGINS: "",
  // Phase AF (#72): in-house SSE pusher caps — max live subscribers
  // and max pending frames per slow subscriber (past that, the
  // subscriber is dropped, never queued unbounded). Read by
  // modules/pusher/pusher.js through the boot "pusher" step; never a
  // literal elsewhere.
  PUSHER_MAX_SUBSCRIBERS: "100",
  PUSHER_MAX_QUEUE: "50",
  // Phase AV: Meta Graph API — one base + one version for every
  // connector (facebook-ads, messenger, whatsapp). Read through
  // lib/connectors/graph.js; never a literal elsewhere.
  GRAPH_API_BASE: "https://graph.facebook.com",
  GRAPH_API_VERSION: "v21.0",
  // Phase AI (#94): session-log reader — rows returned per call.
  // The old route used fixed LIMIT 100 (sessions) / 50 (recent
  // requests); the bounds live here now, read through
  // lib/size-budget.js, never a literal elsewhere.
  SESSION_LOG_LIMIT: "100",        // session_log rows per call (also the ?limit= max)
  SESSION_LOG_RECENT_LIMIT: "50",  // request_log rows per call (recent)
  // Phase AK (#104): session-search reader — sessions returned per
  // search. The old route had no bound at all (unbounded archive
  // search); the bound lives here now, read through
  // lib/size-budget.js, never a literal elsewhere.
  SESSION_SEARCH_LIMIT: "50",      // sessions returned per search (also the ?limit= max)
  SESSION_MAX_BYTES: "2097152",   // messages sent to one provider call
  WEB_UI_MAX_BYTES: "524288",     // one SSE/WS payload to the web UI
  MAX_FRAME_BYTES: "8388608",     // one provider response body / stream frame
  TOOL_RESULT_MAX_BYTES: "65536", // one tool result fed back to the model
  // Phase AY: human email+password login. Seed defaults live ONLY
  // here (single source of truth); ENV overrides them. The seed is
  // create-if-missing: an existing account is never changed, and a
  // changed password is never overwritten. Seeded accounts carry
  // must_change_password until the password is changed, and boot
  // warns while that flag is on. The default USER values are
  // placeholders until the operator confirms real ones.
  ADMIN_EMAIL: "admin@gmail.com",
  ADMIN_PASSWORD: "105585",
  DEFAULT_USER_EMAIL: "user@example.com",
  DEFAULT_USER_PASSWORD: "change-me-user",
  LOGIN_RATE_LIMIT_MAX: "10",       // failed logins per window per ip+email
  LOGIN_RATE_WINDOW_MS: "900000",   // login rate-limit window (15 min)
  CHAT_CONVERSATION_LIMIT: "100",   // conversations listed per call
  CHAT_MESSAGE_LIMIT: "500",        // messages stored per conversation
});

/** Logical service name -> env key that owns the port. */
const SERVICE_PORTS = Object.freeze({
  api: "PORT",
  uds: "UDS_PORT",
  grpc: "GRPC_PORT",
  https: "HTTPS_PORT",
  frontend: "FRONTEND_PORT",
  adapter_http: "ADAPTER_HTTP_PORT",
  adapter_https: "ADAPTER_HTTPS_PORT",
  caddy_http: "CADDY_HTTP_PORT",
  caddy_https: "CADDY_HTTPS_PORT",
});

const NUMERIC_KEYS = new Set(Object.values(SERVICE_PORTS));

/** Every bounded payload reads one of these keys (bytes unless noted). */
const SIZE_KEYS = Object.freeze([
  "MAX_BODY_SIZE",
  "CONNECT_READ_MAX_BYTES",
  "CONNECT_WRITE_MAX_BYTES",
  "SESSION_MAX_BYTES",
  "WEB_UI_MAX_BYTES",
  "MAX_FRAME_BYTES",
  "TOOL_RESULT_MAX_BYTES",
  "MAX_HISTORY",
  "MAX_HISTORY_CHARS",
]);

/** Cache knobs: TTL in ms, max entries — validated like SIZE_KEYS. */
const CACHE_KEYS = Object.freeze(["CACHE_TTL", "CACHE_MAX_ENTRIES"]);

/** Git download knobs: max body bytes, per-request timeout ms. */
const DOWNLOAD_KEYS = Object.freeze(["GIT_DOWNLOAD_MAX_BYTES", "GIT_DOWNLOAD_TIMEOUT_MS"]);

/** Lock-log knobs: stale threshold ms, max entries per day, retention days. */
const LOCK_KEYS = Object.freeze(["LOCK_STALE_MS", "LOCK_MAX_PER_DAY", "LOCK_RETAIN_DAYS", "LOCK_LOG_LIMIT"]);

function parseEnvFile(text, warnings) {
  const out = Object.create(null);
  const lines = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/);

  for (let index = 0; index < lines.length; index++) {
    const rawLine = lines[index];
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) {
      if (Array.isArray(warnings)) {
        warnings.push("line " + (index + 1) + ": expected KEY=VALUE");
      }
      continue;
    }

    const key = match[1];
    let value = match[2].trim();

    if (value.startsWith('"') || value.startsWith("'")) {
      const quote = value[0];
      let end = -1;
      for (let i = 1; i < value.length; i++) {
        if (value[i] === "\\") {
          i++;
          continue;
        }
        if (value[i] === quote) {
          end = i;
          break;
        }
      }
      const inner = end === -1 ? value.slice(1) : value.slice(1, end);
      value = inner
        .replace(/\\n/g, "\n")
        .replace(/\\r/g, "\r")
        .replace(/\\t/g, "\t")
        .replace(/\\(["'\\])/g, "$1");
    } else {
      const hash = value.search(/\s#/);
      if (hash !== -1) value = value.slice(0, hash).trim();
    }

    value = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) =>
      Object.prototype.hasOwnProperty.call(out, name)
        ? out[name]
        : process.env[name] || "",
    );

    out[key] = value;
  }

  return out;
}

function readEnvFile(file) {
  if (!file || !fs.existsSync(file)) return {};
  return parseEnvFile(fs.readFileSync(file, "utf8"));
}

/**
 * Load one .env file into a target environment object.
 *
 * This is the ONLY place that reads .env for the runtime. Callers get a
 * structured result instead of a silent no-op, so an unreadable file or a
 * malformed line is reported rather than swallowed.
 *
 * Parent values win by default (shell/systemd always overrides the file);
 * pass overwrite:true for tests that need the file values.
 */
function loadProcessEnv(options) {
  const o = options || {};
  const root = path.resolve(o.root || process.cwd());
  const envFile = o.envFile === undefined ? path.join(root, ".env") : o.envFile;
  const env = o.env || process.env;
  const overwrite = o.overwrite === true;
  const warnings = [];

  if (!envFile) {
    return { loaded: false, file: null, count: 0, vars: {}, warnings, missing: true };
  }

  let text;
  try {
    text = fs.readFileSync(envFile, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return { loaded: false, file: envFile, count: 0, vars: {}, warnings, missing: true };
    }
    const detail =
      (error && error.code ? error.code + ": " : "") +
      (error && error.message ? error.message : String(error));
    return { loaded: false, file: envFile, count: 0, vars: {}, warnings, error: detail };
  }

  const fileVars = parseEnvFile(text, warnings);
  let count = 0;
  for (const [key, value] of Object.entries(fileVars)) {
    if (overwrite || !env[key]) {
      env[key] = value;
      count += 1;
    }
  }

  return { loaded: true, file: envFile, count, vars: fileVars, warnings };
}

function pick(source, keys) {
  const out = {};
  for (const key of keys) {
    if (source[key] !== undefined && source[key] !== null && source[key] !== "") {
      out[key] = source[key];
    }
  }
  return out;
}

function toPort(value, key, errors) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    errors.push(key + " must be an integer between 1 and 65535 (got " + JSON.stringify(value) + ")");
    return null;
  }
  return n;
}

function normalizeOrigin(value) {
  if (!value) return "";
  try {
    return new URL(value).origin;
  } catch (_) {
    return "";
  }
}

function resolvePath(root, value) {
  if (!value) return "";
  return path.isAbsolute(value) ? value : path.resolve(root, value);
}

// ─── Runtime paths — one resolver ─────────────────────────────────────
// Every project-owned location (data, logs, cache, DB, config, MCP output)
// is decided here. Consumers never join __dirname/process.cwd() themselves:
// an absolute env value stays absolute, a relative one resolves against
// APP_ROOT, and the same answer reaches api.js, start.js and the
// MCP tools. os.homedir() is called in this file only.

function userHomeDir() {
  return os.homedir();
}

function expandHome(value) {
  const s = String(value || "");
  if (s === "~") return userHomeDir();
  if (s.startsWith("~/") || s.startsWith("~\\")) {
    return path.join(userHomeDir(), s.slice(2));
  }
  return s;
}

function resolveRootPath(appRoot, value) {
  const expanded = expandHome(value);
  if (!expanded) return "";
  return path.isAbsolute(expanded)
    ? path.normalize(expanded)
    : path.resolve(appRoot, expanded);
}

/**
 * Default runtime root. lib/ sits one level below the checkout, but inside a
 * dist/ build it sits one level below dist/. Walk up when the parent is a
 * dist/ tree next to the launcher so the UDS and data/ never resolve to
 * dist/data.
 */
function defaultProjectRoot() {
  const base = path.resolve(__dirname, "..");
  if (
    path.basename(base) === "dist" &&
    fs.existsSync(path.join(base, "..", "start.js"))
  ) {
    return path.resolve(base, "..");
  }
  return base;
}

/**
 * Resolve every runtime location once.
 *
 * options.appRoot wins over env.APP_ROOT; without either, APP_ROOT is the
 * project root (never a dist/ subfolder). Relative values always resolve
 * against APP_ROOT, never the shell's cwd.
 */
function resolveRuntimePaths(env, options) {
  const source = env || process.env;
  const o = options || {};
  const base = path.resolve(o.appRoot || defaultProjectRoot());
  const configuredRoot = String(source.APP_ROOT || "").trim();
  const appRoot = configuredRoot ? resolveRootPath(base, configuredRoot) : base;

  const dataDir =
    resolveRootPath(appRoot, source.DATA_DIR) || path.join(appRoot, "data");
  const logDir =
    resolveRootPath(appRoot, source.LOG_DIR) || path.join(appRoot, "logs");
  const cacheDir =
    resolveRootPath(appRoot, source.CACHE_DIR) || path.join(appRoot, "cache");
  const tmpDir = resolveRootPath(
    appRoot,
    source.TMP_DIR || path.join(os.tmpdir(), "zombiecoder"),
  );
  const dbPath =
    resolveRootPath(appRoot, source.DB_SQLITE_PATH) ||
    path.join(dataDir, "models.db");
  const configDir = resolveRootPath(
    appRoot,
    source.ZOMBIECODER_CONFIG_DIR || path.join(userHomeDir(), ".zombiecoder"),
  );
  const mcpOutputDir =
    resolveRootPath(appRoot, source.MCP_OUTPUT_DIR) ||
    path.join(dataDir, "mcp-output");
  const ttsOutputDir =
    resolveRootPath(appRoot, source.TTS_OUTPUT_DIR) ||
    path.join(dataDir, "tts");
  const screenDir =
    resolveRootPath(appRoot, source.SCREEN_RECORDINGS_DIR) ||
    path.join(dataDir, "recordings");

  return {
    appRoot,
    dataDir,
    logDir,
    cacheDir,
    tmpDir,
    dbPath,
    configDir,
    mcpOutputDir,
    ttsOutputDir,
    screenDir,
    homeDir: userHomeDir(),
  };
}

/** Throw PATH_ESCAPE unless `candidate` is root itself or below it. */
function assertPathInside(root, candidate) {
  const resolvedRoot = path.resolve(root);
  const resolvedCandidate = path.resolve(candidate);
  const rel = path.relative(resolvedRoot, resolvedCandidate);
  const inside =
    rel === "" ||
    (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
  if (inside) return true;
  const error = new Error(
    "PATH_ESCAPE root=" + resolvedRoot + " candidate=" + resolvedCandidate,
  );
  error.code = "PATH_ESCAPE";
  throw error;
}

function loadEnv(options = {}) {
  const root = path.resolve(options.root || process.cwd());
  const envFile = options.envFile === undefined ? path.join(root, ".env") : options.envFile;
  const sourceEnv = options.env || process.env;
  const fileVars = options.fileVars || readEnvFile(envFile);

  const knownKeys = new Set([...Object.keys(DEFAULTS), ...Object.keys(fileVars)]);
  const values = {
    ...DEFAULTS,
    ...pick(fileVars, knownKeys),
    ...pick(sourceEnv, knownKeys),
  };

  const errors = [];
  const warnings = [];

  for (const key of [...SIZE_KEYS, ...CACHE_KEYS, ...DOWNLOAD_KEYS, ...LOCK_KEYS]) {
    const raw = values[key];
    const n = Number(raw);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
      errors.push(
        key + " must be a positive integer (got " + JSON.stringify(raw) + ")",
      );
    }
  }

  const ports = {};
  for (const [service, key] of Object.entries(SERVICE_PORTS)) {
    const parsed = toPort(values[key], key, errors);
    if (parsed !== null) ports[service] = parsed;
  }

  const seen = new Map();
  for (const [service, port] of Object.entries(ports)) {
    if (!seen.has(port)) seen.set(port, []);
    seen.get(port).push(service);
  }
  for (const [port, services] of seen.entries()) {
    if (services.length > 1) {
      errors.push(
        "port " + port + " is assigned to more than one service: " + services.join(", "),
      );
    }
  }

  const appUrl = String(values.APP_URL || "").trim();
  let publicHost = "";
  if (appUrl) {
    try {
      const parsed = new URL(appUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        errors.push("APP_URL must use http: or https:");
      }
      publicHost = parsed.hostname;
    } catch (_) {
      errors.push("APP_URL is not a valid absolute URL: " + appUrl);
    }
  } else {
    warnings.push("APP_URL is empty; public URLs fall back to http://localhost:" + values.PORT);
  }

  const mainHost = String(values.MAIN_HOST || "").trim() || publicHost;
  // TOOL_BASE_DOMAIN is a bare domain. A pasted URL ("https://localhost")
  // must not leak its scheme into the Caddy site address: that renders
  // "https://ocr.https://localhost", which Caddy parses as host "ocr.https"
  // plus a path, so the tool subdomain never matches.
  const toolBaseDomain = String(values.TOOL_BASE_DOMAIN || "")
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .replace(/\/.*$/, "")
    .replace(/^\.+/, "");
  const tlsMode = String(values.TLS_MODE || "internal").trim().toLowerCase();
  if (!["internal", "acme"].includes(tlsMode)) {
    errors.push("TLS_MODE must be internal or acme (got " + tlsMode + ")");
  }

  const acmeEmail = String(values.ACME_EMAIL || "").trim();
  if (tlsMode === "acme" && !acmeEmail) {
    errors.push("ACME_EMAIL is required when TLS_MODE=acme");
  }
  if (tlsMode === "acme" && !mainHost) {
    errors.push("MAIN_HOST (or APP_URL) is required when TLS_MODE=acme");
  }

  const bindHost = String(values.BIND_HOST || "").trim();
  if (!bindHost) errors.push("BIND_HOST is empty");
  if (!LOOPBACK_HOSTS.has(bindHost) && bindHost !== "0.0.0.0" && bindHost !== "::") {
    warnings.push("BIND_HOST " + bindHost + " is not loopback; services will be reachable directly");
  }

  const appRoot = resolvePath(root, values.APP_ROOT) || root;
  const publicOrigin = normalizeOrigin(appUrl) || "http://localhost:" + values.PORT;

  // UDS candidates: UDS_1..UDS_N plus the legacy comma list. Order is
  // fallback order and duplicates are removed once for every consumer.
  const udsCandidates = collectUdsPaths({ ...fileVars, ...sourceEnv }, appRoot);
  const legacyUds = String(values.UDS || values.UDS_PATH || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => resolvePath(appRoot, item));
  const udsPaths = udsCandidates.length
    ? udsCandidates
    : legacyUds.length
      ? legacyUds
      : [resolvePath(appRoot, DEFAULTS.UDS)];

  return {
    root,
    envFile,
    values,
    ports,
    derived: {
      appRoot,
      publicOrigin,
      publicHost,
      mainHost,
      toolBaseDomain,
      tlsMode,
      acmeEmail,
      bindHost,
      isLoopbackBind: LOOPBACK_HOSTS.has(bindHost),
      dbPath: resolvePath(appRoot, values.DB_SQLITE_PATH),
      udsPath: udsPaths[0],
      udsPaths,
      udsPort: ports.uds,
      wsOrigin: publicOrigin.replace(/^http:/, "ws:").replace(/^https:/, "wss:"),
    },
    paths: resolveRuntimePaths(
      {
        ...DEFAULTS,
        ...fileVars,
        ...pick(sourceEnv, knownKeys),
        APP_ROOT: appRoot,
      },
      { appRoot },
    ),
    errors,
    warnings,
  };
}

function formatReport(config) {
  const lines = [];
  lines.push("APP_ROOT=" + config.derived.appRoot);
  lines.push("APP_URL=" + (config.derived.publicOrigin || "(unset)"));
  lines.push("MAIN_HOST=" + (config.derived.mainHost || "(unset)"));
  lines.push("TLS_MODE=" + config.derived.tlsMode);
  for (const [service, key] of Object.entries(SERVICE_PORTS)) {
    lines.push(key + "=" + config.ports[service] + " (" + service + ")");
  }
  return lines.join("\n");
}

module.exports = {
  DEFAULTS,
  SERVICE_PORTS,
  NUMERIC_KEYS,
  SIZE_KEYS,
  CACHE_KEYS,
  DOWNLOAD_KEYS,
  LOCK_KEYS,
  LOOPBACK_HOSTS,
  parseEnvFile,
  readEnvFile,
  loadProcessEnv,
  loadEnv,
  formatReport,
  resolvePath,
  resolveRootPath,
  resolveRuntimePaths,
  assertPathInside,
  userHomeDir,
  expandHome,
};
