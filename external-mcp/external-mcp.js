// =============================================================================
// Mission Barisal v3 — External MCP Loader
// Loads external MCP servers from TWO sources:
//   1) local files in  ./external-mcp/servers.json   (folder config)
//   2) direct URLs from EXTERNAL_MCP_URLS env         (comma-separated)
// Local entries use stdio child processes; remote entries use MCPClientManager
// (mcp-client.js) over HTTP. No local server needs a TCP port.
// =============================================================================

const path = require("path");
const fs = require("fs");
const dns = require("dns");
const { MCPClientManager } = require("./mcp-client.js");
const { createStdioClient } = require("./mcp-stdio-client.js");
const { expandEnv } = require("../lib/expand-env.js");

const FOLDER_DIR = __dirname;
// EXTERNAL_MCP_CONFIG lets a test or an isolated deployment point at its own
// server list without touching the project's live servers.json.
const CONFIG_FILE = process.env.EXTERNAL_MCP_CONFIG
  ? path.resolve(process.env.EXTERNAL_MCP_CONFIG)
  : path.join(FOLDER_DIR, "servers.json");

let manager = null;
let exitHookInstalled = false;
let httpNames = new Set();

/** name -> { name, script, args, client, tools, status, lastSeen, error } */
const stdioServers = new Map();

function killAllStdio() {
  for (const entry of stdioServers.values()) {
    try {
      entry.client.kill("SIGKILL");
    } catch (_) {
      /* already gone */
    }
  }
}

function ensureExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", killAllStdio);
  // A signal does not fire the 'exit' event; handle both so a systemd stop
  // never leaves stdio children behind.
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => {
      killAllStdio();
      process.exit(0);
    });
  }
}

/**
 * Resolve a servers.json script path against the project root, then the folder.
 * Config values appear in both forms: project-root-relative
 * ("external-mcp/public-api-mcp.js", the servers.example.json style) and
 * folder-relative ("public-api-mcp.js"). Try the project root first so the
 * example form resolves to its real file instead of a doubled
 * "external-mcp/external-mcp/..." path; fall back to the folder. An absent
 * file keeps the folder path so the caller's error names the local candidate.
 */
function resolveScript(script) {
  const value = String(script || "").trim();
  if (!value) return "";
  if (path.isAbsolute(value)) return value;
  const projectRoot = path.resolve(FOLDER_DIR, "..");
  const fromProjectRoot = path.resolve(projectRoot, value);
  if (fs.existsSync(fromProjectRoot)) return fromProjectRoot;
  const fromFolder = path.resolve(FOLDER_DIR, value);
  if (fs.existsSync(fromFolder)) return fromFolder;
  return fromFolder;
}

// ─── Load server definitions from the folder's servers.json ──
function loadFromFolder() {
  const servers = [];
  try {
    if (!fs.existsSync(CONFIG_FILE)) {
      console.warn("[EXTERNAL_MCP] no config at " + CONFIG_FILE);
      return servers;
    }
    const data = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    const list = data.servers || [];
    for (const s of list) {
      if (!s || s.enabled === false) continue;
      const transport = String(s.transport || (s.script && !s.url ? "stdio" : "http")).toLowerCase();
      if (transport === "stdio") {
        const script = resolveScript(s.script);
        if (!script) continue;
        servers.push({
          name: (s.name || "").trim() || path.basename(script, ".js"),
          transport: "stdio",
          script,
          args: Array.isArray(s.args) ? s.args.map(String) : [],
          env: s.env && typeof s.env === "object" ? s.env : {},
          autoConnect: s.autoConnect !== false,
          source: "folder",
        });
        continue;
      }
      if (!s.url) continue;
      servers.push({
        name: (s.name || "").trim() || hostFromUrl(s.url),
        url: expandEnv(s.url).trim(),
        transport,
        token: s.token || "",
        autoConnect: s.autoConnect !== false,
        source: "folder",
      });
    }
    console.log("[EXTERNAL_MCP] folder config: " + servers.length + " server(s)");
  } catch (e) {
    console.warn("[EXTERNAL_MCP] folder config parse failed: " + e.message);
  }
  return servers;
}

// ─── Load server definitions from EXTERNAL_MCP_URLS env ──────
function loadFromUrls() {
  const servers = [];
  const raw = (process.env.EXTERNAL_MCP_URLS || "").trim();
  if (!raw) return servers;
  const urls = raw
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);
  for (const url of urls) {
    servers.push({
      name: hostFromUrl(url),
      url,
      transport: "http",
      token: "",
      autoConnect: true,
      source: "url",
    });
  }
  console.log("[EXTERNAL_MCP] env URLs: " + servers.length + " server(s)");
  return servers;
}

function hostFromUrl(url) {
  try {
    const host = new URL(url).hostname;
    return host.replace(/[^a-z0-9]/gi, "-");
  } catch (e) {
    return "external-" + Math.random().toString(36).slice(2, 8);
  }
}

// ─── Spawn or reuse a stdio child ───────────────────────────
async function connectStdio(def) {
  const existing = stdioServers.get(def.name);
  if (existing && existing.client.running && existing.status === "connected") {
    return { success: true, tools: existing.tools.length, server: def.name, transport: "stdio" };
  }
  if (existing) {
    try {
      existing.client.kill();
    } catch (_) {
      /* already gone */
    }
    stdioServers.delete(def.name);
  }

  ensureExitHook();
  const client = createStdioClient({
    name: def.name,
    args: [def.script, ...(def.args || [])],
    cwd: __dirname,
    env: def.env,
    debug: process.env.MCP_STDIO_DEBUG === "1",
    timeoutMs: Number(process.env.MCP_STDIO_TIMEOUT_MS || 30000),
  });
  const tools = await client.tools();
  stdioServers.set(def.name, {
    name: def.name,
    script: def.script,
    args: def.args,
    client,
    tools,
    status: "connected",
    lastSeen: Date.now(),
    error: null,
  });
  return { success: true, tools: tools.length, server: def.name, transport: "stdio" };
}

// ─── Start one stdio server with caller-supplied env ──────────
// Phase AV: the facebook-ads MCP child reads FB_ACCESS_TOKEN from
// its process env. The token lives encrypted in the gateway DB
// (admin-connected store); the gateway spawns the child with the
// decrypted token in the child's env only — it is never written to
// servers.json, a .env file, or a log line. The static folder config
// cannot carry a DB-stored token, so this is the only bridge.
async function connectStdioServer(name, script, env) {
  const def = {
    name: String(name || "").trim(),
    transport: "stdio",
    script: resolveScript(script),
    env: env && typeof env === "object" ? env : {},
    autoConnect: true,
  };
  if (!def.name || !def.script) return { ok: false, error: "bad-server-def" };
  return connectStdio(def);
}

function stopStdioServer(name) {
  const entry = stdioServers.get(String(name || ""));
  if (!entry) return { ok: false, error: "not-running" };
  try {
    if (entry.client) entry.client.kill();
  } catch (_) {
    // Already gone.
  }
  stdioServers.delete(String(name || ""));
  return { ok: true, name: String(name || "") };
}

// ─── Connect all servers ────────────────────────────────────
async function loadAll() {
  if (!manager) manager = new MCPClientManager(console.log);
  const defs = [...loadFromFolder(), ...loadFromUrls()];
  httpNames = new Set(defs.filter((d) => d.transport !== "stdio").map((d) => d.name));
  const results = [];
  for (const def of defs) {
    if (def.transport === "stdio") {
      if (def.autoConnect === false) {
        results.push({ name: def.name, status: "registered", transport: "stdio", source: def.source });
        continue;
      }
      try {
        const res = await connectStdio(def);
        results.push({ name: def.name, ...res, source: def.source });
      } catch (e) {
        stdioServers.set(def.name, {
          name: def.name,
          script: def.script,
          args: def.args,
          client: null,
          tools: [],
          status: "error",
          lastSeen: null,
          error: e.message,
        });
        results.push({ name: def.name, error: e.message, transport: "stdio", source: def.source });
      }
      continue;
    }

    try {
      const res = await manager.connectServer(def.name, def.url, {
        transport: def.transport,
        token: def.token,
        autoConnect: def.autoConnect,
      });
      results.push({ name: def.name, ...res, source: def.source });
    } catch (e) {
      results.push({ name: def.name, error: e.message, source: def.source });
    }
  }
  return results;
}

// ─── Tools from all connected external servers ───────────────
function getAllTools() {
  const all = manager ? manager.getAllExternalTools() : [];
  for (const [name, entry] of stdioServers) {
    if (entry.status !== "connected" || !entry.tools.length) continue;
    for (const tool of entry.tools) {
      all.push({
        ...tool,
        fullName: name + "__" + tool.name,
        serverName: name,
      });
    }
  }
  return all;
}

// ─── Call an external tool: <server>__<tool> ─────────────────
async function call(name, tool, args) {
  const local = stdioServers.get(name);
  if (local) {
    if (local.status !== "connected" || !local.client || !local.client.running) {
      return {
        content: [
          {
            type: "text",
            text: "MCP stdio server '" + name + "' is not running: " + (local.error || "unknown"),
          },
        ],
      };
    }
    return local.client.call("tools/call", { name: tool, arguments: args || {} });
  }
  return manager ? manager.callExternalTool(name, tool, args || {}) : null;
}

// ─── Parse a full tool name like  server__tool  ──────────────
function parseToolName(fullName) {
  const idx = fullName.indexOf("__");
  if (idx === -1) return null;
  return { server: fullName.slice(0, idx), tool: fullName.slice(idx + 2) };
}

// ─── Read-projection scrubbing (Phase AM, gap #112) ───────────
// getStatus() is served by public routes (/api/mcp-remote,
// /api/mcp-external) as well as admin ones, so a row may never carry
// a credential or a server-side path:
//   - a stdio row reports url "stdio", never "stdio:<script path>";
//   - a stdio error names the server, not its script path;
//   - a remote URL never carries userinfo (loadFromFolder does not
//     validate servers.json URLs the way addRemoteServer does —
//     validateRemoteUrl rejects credentials, the file loader never
//     did). Tokens and stdio env stay inside the module: no row
//     field carries them.
function scrubRemoteUrl(url) {
  const raw = String(url || "");
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
      return parsed.toString();
    }
  } catch (_) {
    // Not a parseable URL: nothing to strip reliably, return as-is.
  }
  return raw;
}

function scrubStdioError(error, script, name) {
  if (!error) return null;
  const out = String(error);
  if (!script) return out;
  return out.split(script).join(name);
}

// ─── Server status list (for /api/mcp-external) ──────────────
function getStatus() {
  const rows = manager
    ? manager
        .listServers()
        .filter((s) => httpNames.has(s.name))
        .map((s) => ({
          name: s.name,
          url: scrubRemoteUrl(s.url),
          transport: s.transport || "http",
          status: s.status,
          // listServers() already returns tools as a COUNT, not an array.
          tools: typeof s.tools === "number" ? s.tools : (s.tools || []).length,
          lastSeen: s.lastSeen,
          error: s.error || null,
        }))
    : [];
  for (const entry of stdioServers.values()) {
    rows.push({
      name: entry.name,
      url: "stdio",
      transport: "stdio",
      status: entry.status,
      tools: entry.tools.length,
      lastSeen: entry.lastSeen,
      error: scrubStdioError(entry.error, entry.script, entry.name),
    });
  }
  return rows;
}

function getManager() {
  return manager;
}

// ─── Phase T: remote MCP mutations (gaps #116/#117) ────────────────
// A remote entry is persisted in the folder servers.json (CONFIG_FILE) —
// the same file loadFromFolder() reads on every loadAll(), so an entry
// added here survives a restart and reconnects. ENV sources
// (EXTERNAL_MCP_URLS, MCP_ADD_N) are read-only seeds and can never be
// removed through the API; the manager's own mirror file
// (external-mcp/data/mcp-clients.json) is written by connectServer /
// removeServer, never directly by this module.

const REMOTE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const DNS_LOOKUP_TIMEOUT_MS = 3000;

// Literal private / loopback / link-local addresses, v4 and v6.
// Hostnames are checked by DNS lookup instead (validateRemoteUrl).
// URL.hostname keeps IPv6 in brackets ("[::1]") — strip them first.
function isPrivateIp(host) {
  const raw = String(host || "").trim();
  const bare = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (v4) {
    const o = v4.slice(1).map(Number);
    if (o.some((n) => n > 255)) return false;
    if (o[0] === 10) return true;
    if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;
    if (o[0] === 192 && o[1] === 168) return true;
    if (o[0] === 127 || o[0] === 0) return true;
    if (o[0] === 169 && o[1] === 254) return true;
    return false;
  }
  const h = bare.split("%")[0].toLowerCase();
  if (h === "::1" || h === "::") return true;
  if (h.startsWith("fe8") || h.startsWith("fe9") || h.startsWith("fea") || h.startsWith("feb")) return true;
  if (h.startsWith("fc") || h.startsWith("fd")) return true;
  const mapped = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (mapped) return isPrivateIp(mapped.slice(1).join("."));
  return false;
}

// True when the host is a literal IP address (v4 or v6). A literal
// public IP needs no DNS lookup; anything else is a hostname.
function isLiteralIp(host) {
  const raw = String(host || "").trim();
  const bare = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  if (/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(bare)) {
    return bare.split(".").every((n) => Number(n) <= 255);
  }
  return bare.includes(":");
}

// SSRF guard for a remote MCP URL. Fail-closed: a scheme other than
// http(s), a missing host, embedded credentials, a private/loopback
// literal address, an unresolvable hostname, or a hostname that resolves
// only to private addresses is refused. opts.allowPrivate (default
// false) exists for tests and local development only — it skips the
// private checks, never the scheme check. opts.dnsLookup is injectable
// for tests; the default is the real resolver.
async function validateRemoteUrl(rawUrl, opts) {
  const o = opts || {};
  const allowPrivate = o.allowPrivate === true;
  const lookup = typeof o.dnsLookup === "function" ? o.dnsLookup : dns.promises.lookup;
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch (_) {
    return { ok: false, error: "invalid-url" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "invalid-url-scheme" };
  }
  if (!parsed.hostname) return { ok: false, error: "invalid-url" };
  if (parsed.username || parsed.password) return { ok: false, error: "invalid-url" };
  const host = parsed.hostname.toLowerCase();
  if (!allowPrivate && host === "localhost") return { ok: false, error: "private-url-rejected" };
  if (!allowPrivate && isPrivateIp(host)) return { ok: false, error: "private-url-rejected" };
  if (!allowPrivate && !isLiteralIp(host)) {
    // A hostname can hide a private address (DNS rebinding), so resolve
    // it: at least one public address must answer. Unresolvable means
    // refused — the gateway never connects to a host it cannot verify.
    let addresses;
    try {
      addresses = await Promise.race([
        lookup(host, { all: true }),
        new Promise((_, reject) => setTimeout(() => reject(new Error("dns timeout")), DNS_LOOKUP_TIMEOUT_MS)),
      ]);
    } catch (_) {
      return { ok: false, error: "unresolvable-host" };
    }
    if (!Array.isArray(addresses) || addresses.length === 0) {
      return { ok: false, error: "unresolvable-host" };
    }
    const anyPublic = addresses.some((a) => a && a.address && !isPrivateIp(String(a.address)));
    if (!anyPublic) return { ok: false, error: "private-url-rejected" };
  }
  return { ok: true, url: parsed.href };
}

// Read the folder servers.json. Returns { ok, data, servers } — data is
// the whole parsed file (kept so a write preserves its other keys).
function readFolderServers() {
  try {
    if (!fs.existsSync(CONFIG_FILE)) return { ok: true, data: { servers: [] }, servers: [] };
    const data = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    const servers = Array.isArray(data.servers) ? data.servers : [];
    return { ok: true, data, servers };
  } catch (e) {
    return { ok: false, error: "config-unreadable" };
  }
}

// Atomic write of the folder servers.json (temp file + rename, same dir).
function writeFolderServers(data) {
  const tmp = CONFIG_FILE + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, CONFIG_FILE);
  return { ok: true };
}

// A folder entry is a remote when it has a URL and is not a stdio entry.
function isRemoteEntry(entry) {
  if (!entry || typeof entry !== "object" || !entry.url) return false;
  return String(entry.transport || "http").toLowerCase() !== "stdio";
}

// Add a remote MCP server (#116): validate, persist to servers.json,
// reload. The returned servers list is getStatus(), the same shape as
// GET /api/mcp-remote. opts.reload === false skips the reload (tests).
async function addRemoteServer(entry, opts) {
  const o = opts || {};
  const name = typeof entry.name === "string" ? entry.name.trim() : "";
  const url = typeof entry.url === "string" ? entry.url.trim() : "";
  if (!REMOTE_NAME_RE.test(name)) return { ok: false, error: "invalid-name" };
  const checked = await validateRemoteUrl(url, {
    allowPrivate: o.allowPrivate === true,
    dnsLookup: o.dnsLookup,
  });
  if (!checked.ok) return checked;
  const read = readFolderServers();
  if (!read.ok) return read;
  if (read.servers.some((s) => s && s.name === name)) {
    return { ok: false, error: "remote-already-exists" };
  }
  const data = read.data;
  data.servers = [...read.servers, { name, url: checked.url, transport: "http", autoConnect: true, source: "api" }];
  try {
    writeFolderServers(data);
  } catch (e) {
    return { ok: false, error: "config-unwritable" };
  }
  if (o.reload !== false) await loadAll();
  return { ok: true, servers: getStatus() };
}

// Remove a remote MCP server (#117): only a folder-managed remote can
// be removed. Stdio entries and ENV-seeded remotes are not remotes of
// this route — a name that is not a folder remote is 404.
async function removeRemoteServer(name, opts) {
  const o = opts || {};
  const clean = typeof name === "string" ? name.trim() : "";
  if (!REMOTE_NAME_RE.test(clean)) return { ok: false, error: "invalid-name" };
  const read = readFolderServers();
  if (!read.ok) return read;
  const idx = read.servers.findIndex((s) => s && s.name === clean && isRemoteEntry(s));
  if (idx === -1) return { ok: false, error: "remote-not-found" };
  const data = read.data;
  data.servers = read.servers.filter((_, i) => i !== idx);
  try {
    writeFolderServers(data);
  } catch (e) {
    return { ok: false, error: "config-unwritable" };
  }
  if (manager) manager.removeServer(clean);
  if (o.reload !== false) await loadAll();
  return { ok: true, servers: getStatus() };
}

module.exports = {
  loadAll,
  getAllTools,
  call,
  parseToolName,
  getStatus,
  getManager,
  CONFIG_FILE,
  validateRemoteUrl,
  isPrivateIp,
  isLiteralIp,
  addRemoteServer,
  removeRemoteServer,
  // Script-path resolution is exported so the release gate can prove both
  // config forms (project-root-relative and folder-relative) resolve.
  resolveScript,
  // Phase AV: start/stop one stdio child with caller env (the
  // facebook-ads token comes from the admin-connected store).
  connectStdioServer,
  stopStdioServer,
  // Phase AP (D-10/D-27): the URL userinfo scrub, shared with api.js
  // (GET /api/admin/mcp-connections) and start.js (startup-config.json)
  // so there is one definition of "a URL without credentials".
  scrubRemoteUrl,
};
