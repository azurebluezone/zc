"use strict";

// DB-backed MCP registry. One table (`mcp_servers`) holds every server the
// gateway knows; a row names its transport (http | sse | stdio) and the
// fields that transport needs. Nothing is read from files or env at
// runtime: the database is the single source of truth.
//
// Remote calls speak JSON-RPC 2.0. HTTP/SSE use POST (SSE responses parsed
// line by line); stdio uses newline-delimited JSON on stdin/stdout.
const { spawn } = require("node:child_process");
const urlGuard = require("../../lib/url-guard");

const TRANSPORTS = Object.freeze(["http", "sse", "stdio"]);
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const REQUEST_TIMEOUT_MS = 15000;
const PROTOCOL_VERSION = "2025-06-18";

function nowMs() {
  return Date.now();
}

function ensureTable(db) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS mcp_servers (" +
      "name TEXT PRIMARY KEY," +
      "transport TEXT NOT NULL DEFAULT 'http'," +
      "url TEXT NOT NULL DEFAULT ''," +
      "command TEXT NOT NULL DEFAULT ''," +
      "args TEXT NOT NULL DEFAULT '[]'," +
      "headers TEXT NOT NULL DEFAULT '{}'," +
      "env TEXT NOT NULL DEFAULT '{}'," +
      "enabled INTEGER NOT NULL DEFAULT 1," +
      "source TEXT NOT NULL DEFAULT 'admin'," +
      "created_at INTEGER DEFAULT 0," +
      "updated_at INTEGER DEFAULT 0" +
      ")",
  );
}

function parseJson(text, fallback) {
  try {
    const parsed = JSON.parse(text);
    return parsed === undefined ? fallback : parsed;
  } catch (_) {
    return fallback;
  }
}

function rowToServer(row) {
  return {
    name: row.name,
    transport: row.transport,
    url: row.url,
    command: row.command,
    args: parseJson(row.args, []),
    headers: parseJson(row.headers, {}),
    env: parseJson(row.env, {}),
    enabled: row.enabled !== 0,
    source: row.source,
  };
}

// Parse one JSON-RPC response out of a text/event-stream body.
function parseSseBody(text) {
  const messages = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    const parsed = parseJson(payload, null);
    if (parsed) messages.push(parsed);
  }
  return messages;
}

function resultOf(message) {
  if (!message) return null;
  if (message.error) {
    throw new Error(message.error.message || "mcp-error");
  }
  return message.result === undefined ? null : message.result;
}

function createMcpRegistry(db) {
  if (!db) throw new Error("createMcpRegistry needs a db");
  ensureTable(db);
  const sessions = new Map();

  function readRows() {
    return db.prepare("SELECT * FROM mcp_servers ORDER BY name ASC").all().map(rowToServer);
  }

  function rowByName(name) {
    return db.prepare("SELECT * FROM mcp_servers WHERE name = ?").get(String(name || ""));
  }

  function upsertRow(entry) {
    const ts = nowMs();
    db.prepare(
      "INSERT INTO mcp_servers (name, transport, url, command, args, headers, env, enabled, source, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(name) DO UPDATE SET transport = excluded.transport, url = excluded.url, " +
        "command = excluded.command, args = excluded.args, headers = excluded.headers, env = excluded.env, " +
        "enabled = excluded.enabled, source = excluded.source, updated_at = excluded.updated_at",
    ).run(
      entry.name,
      entry.transport,
      entry.url || "",
      entry.command || "",
      JSON.stringify(entry.args || []),
      JSON.stringify(entry.headers || {}),
      JSON.stringify(entry.env || {}),
      entry.enabled === false ? 0 : 1,
      entry.source || "admin",
      ts,
      ts,
    );
  }

  function sessionFor(name) {
    if (!sessions.has(name)) {
      sessions.set(name, { status: "configured", tools: [], lastSeen: 0, error: null });
    }
    return sessions.get(name);
  }

  function listServers() {
    return readRows().map((row) => {
      const sess = sessionFor(row.name);
      return {
        name: row.name,
        transport: row.transport,
        url: urlGuard.scrubRemoteUrl(row.url) || (row.transport === "stdio" ? "stdio" : ""),
        status: row.enabled ? sess.status : "disabled",
        tools: sess.tools.length,
        lastSeen: sess.lastSeen,
        error: sess.error,
      };
    });
  }

  function getStatus() {
    return listServers();
  }

  function getAllTools() {
    const out = [];
    for (const row of readRows()) {
      const sess = sessions.get(row.name);
      if (!sess) continue;
      for (const tool of sess.tools) {
        out.push({
          serverName: row.name,
          name: tool.name,
          fullName: row.name + "__" + tool.name,
          description: tool.description || "",
          inputSchema: tool.inputSchema || { type: "object", properties: {} },
        });
      }
    }
    return out;
  }

  // ─── JSON-RPC transports ────────────────────────────────────────────

  async function httpRpc(row, method, params) {
    const headers = Object.assign(
      {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      row.headers || {},
    );
    const response = await fetch(row.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params || {} }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    if (!response.ok) throw new Error("http-" + response.status);
    const type = response.headers.get("content-type") || "";
    if (type.includes("text/event-stream")) {
      const messages = parseSseBody(text);
      return resultOf(messages.find((m) => m && m.id === 1) || messages[messages.length - 1]);
    }
    return resultOf(parseJson(text, null));
  }

  async function connectRemote(row) {
    const initialized = await httpRpc(row, "initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "zombiecoder", version: "3.2.1" },
    });
    const listed = await httpRpc(row, "tools/list", {});
    const tools = (listed && Array.isArray(listed.tools) ? listed.tools : []).map((t) => ({
      name: t.name,
      description: t.description || "",
      inputSchema: t.inputSchema || { type: "object", properties: {} },
    }));
    return { tools, serverInfo: initialized && initialized.serverInfo ? initialized.serverInfo : null };
  }

  function connectStdioProcess(row) {
    const child = spawn(row.command, Array.isArray(row.args) ? row.args : [], {
      env: Object.assign({}, process.env, row.env || {}),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const pending = new Map();
    let buffer = "";
    let nextId = 1;
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        const message = parseJson(line, null);
        if (message && pending.has(message.id)) {
          const resolve = pending.get(message.id);
          pending.delete(message.id);
          resolve(message);
        }
      }
    });
    function request(method, params) {
      return new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("mcp-timeout"));
        }, REQUEST_TIMEOUT_MS);
        pending.set(id, (message) => {
          clearTimeout(timer);
          resolve(message);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params: params || {} }) + "\n");
      });
    }
    return { child, request };
  }

  async function connect(name) {
    const row = rowByName(name);
    if (!row) throw new Error("server-not-found");
    const sess = sessionFor(row.name);
    if (row.transport === "stdio") {
      if (!row.command) throw new Error("missing-command");
      const handle = connectStdioProcess(row);
      const initMsg = await handle.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "zombiecoder", version: "3.2.1" },
      });
      resultOf(initMsg);
      const listedMsg = await handle.request("tools/list", {});
      const listed = resultOf(listedMsg) || {};
      sess.tools = (Array.isArray(listed.tools) ? listed.tools : []).map((t) => ({
        name: t.name,
        description: t.description || "",
        inputSchema: t.inputSchema || { type: "object", properties: {} },
      }));
      sess.status = "connected";
      sess.lastSeen = nowMs();
      sess.error = null;
      sess.stdio = handle.child;
      sess.request = handle.request;
      return getStatus();
    }
    try {
      const result = await connectRemote(row);
      sess.tools = result.tools;
      sess.status = "connected";
      sess.lastSeen = nowMs();
      sess.error = null;
    } catch (error) {
      sess.status = "error";
      sess.error = String(error && error.message ? error.message : error);
    }
    return getStatus();
  }

  async function call(serverName, toolName, args) {
    const row = rowByName(serverName);
    if (!row) throw new Error("server-not-found");
    const sess = sessionFor(row.name);
    if (row.transport === "stdio") {
      if (!sess.request) throw new Error("not-connected");
      const reply = resultOf(await sess.request("tools/call", { name: toolName, arguments: args || {} }));
      return reply && Array.isArray(reply.content) ? reply : { content: [{ type: "text", text: JSON.stringify(reply) }] };
    }
    const reply = await httpRpc(row, "tools/call", { name: toolName, arguments: args || {} });
    return reply && Array.isArray(reply.content) ? reply : { content: [{ type: "text", text: JSON.stringify(reply) }] };
  }

  // ─── Persistence + public mutations ─────────────────────────────────

  function structuralCheck(rawUrl) {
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
    if (urlGuard.isPrivateIp(parsed.hostname) || parsed.hostname.toLowerCase() === "localhost") {
      return { ok: false, error: "private-url-rejected" };
    }
    return { ok: true, url: parsed.href };
  }

  function importServer(entry) {
    const o = entry || {};
    const name = String(o.name || "").trim().toLowerCase();
    if (!NAME_RE.test(name)) return { ok: false, error: "invalid-name" };
    const transport = String(o.transport || "http").toLowerCase();
    if (!TRANSPORTS.includes(transport)) return { ok: false, error: "invalid-transport" };
    if (transport === "stdio") {
      if (!o.command) return { ok: false, error: "missing-command" };
      upsertRow({
        name,
        transport,
        command: String(o.command),
        args: Array.isArray(o.args) ? o.args : [],
        env: o.env && typeof o.env === "object" ? o.env : {},
        enabled: o.enabled !== false,
        source: o.source || "admin",
      });
      return { ok: true, server: { name, transport } };
    }
    const checked = structuralCheck(o.url);
    if (!checked.ok) return checked;
    upsertRow({
      name,
      transport,
      url: checked.url,
      headers: o.headers && typeof o.headers === "object" ? o.headers : {},
      enabled: o.enabled !== false,
      source: o.source || "admin",
    });
    return { ok: true, server: { name, transport, url: urlGuard.scrubRemoteUrl(checked.url) } };
  }

  async function addRemoteServer(entry, opts) {
    const o = entry || {};
    const name = String(o.name || "").trim().toLowerCase();
    if (!NAME_RE.test(name)) return { ok: false, error: "invalid-name" };
    const validated = await urlGuard.validateRemoteUrl(o.url, opts);
    if (!validated.ok) return { ok: false, error: validated.error };
    const transport = o.transport === "sse" ? "sse" : "http";
    upsertRow({ name, transport, url: validated.url, source: "admin" });
    await connect(name);
    return { ok: true, servers: getStatus() };
  }

  function removeRemoteServer(name) {
    const row = rowByName(name);
    if (!row) return { ok: false, error: "remote-not-found" };
    if (row.transport === "stdio") stopStdioServer(name);
    db.prepare("DELETE FROM mcp_servers WHERE name = ?").run(row.name);
    sessions.delete(row.name);
    return { ok: true, servers: getStatus() };
  }

  function loadAll() {
    const rows = readRows();
    for (const row of rows) sessionFor(row.name);
    return getStatus();
  }

  async function connectStdioServer(name, scriptPath, env) {
    const existing = rowByName(name);
    if (existing) {
      try { await connect(name); return { success: true, tools: sessionFor(name).tools.length }; }
      catch (error) { return { success: false, error: String(error && error.message ? error.message : error) }; }
    }
    upsertRow({
      name,
      transport: "stdio",
      command: process.execPath,
      args: [scriptPath],
      env: env && typeof env === "object" ? env : {},
      source: "connector",
    });
    try {
      await connect(name);
      return { success: true, tools: sessionFor(name).tools.length };
    } catch (error) {
      return { success: false, error: String(error && error.message ? error.message : error) };
    }
  }

  function stopStdioServer(name) {
    const sess = sessions.get(name);
    if (sess && sess.stdio) {
      try { sess.stdio.kill(); } catch (_) { /* already gone */ }
    }
    sessions.delete(name);
    return { ok: true };
  }

  return {
    ensureTable,
    transports: TRANSPORTS.slice(),
    listServers,
    getStatus,
    getAllTools,
    call,
    connect,
    loadAll,
    importServer,
    addRemoteServer,
    removeRemoteServer,
    connectStdioServer,
    stopStdioServer,
    scrubRemoteUrl: urlGuard.scrubRemoteUrl,
    validateRemoteUrl: urlGuard.validateRemoteUrl,
  };
}

module.exports = {
  createMcpRegistry,
  ensureTable,
  TRANSPORTS,
  NAME_RE,
};
