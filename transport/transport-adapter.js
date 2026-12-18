// Transport adapter (Phase AE, P2 gap #68) — one place that binds every
// transport the gateway serves and applies the shared gates.
//
// The gateway serves five names but only three listeners:
//   tcp — the HTTP server's TCP listener (PORT/BIND_HOST, env only).
//   ws  — WebSocket upgrade on that same TCP server ("/", "/ws").
//   uds — a Unix-domain socket, optional, off by default (see below).
//   http / sse are modes of a request over tcp (or uds), not listeners:
//   http is the request/response shape, sse is the streaming response
//   shape of POST /v1/chat/completions (stream:true). Nothing binds
//   a separate SSE port; the doc says so plainly instead of pretending.
//
// Shared rules, enforced here (not per transport):
//   - One handler: the httpHandler passed to attach() is the ONLY
//     request handler. TCP and UDS both serve it — no second copy of
//     the routes, and the handler's own auth gate (Phase M) runs on
//     every transport. A transport can never bypass auth.
//   - One origin gate: the CORS allowlist (Phase AD) applies to the
//     WS upgrade through handleUpgrade(). HTTP relies on the browser
//     to enforce CORS headers, but a WebSocket has no browser-side
//     CORS enforcement — so a refused origin is refused HERE, at the
//     upgrade, with 403 + destroy. No Origin means a native client
//     and passes, same as HTTP. Auth still happens inside the WS
//     handler after the gate (an allowed origin without a key still
//     gets 401 there).
//   - UDS is opt-in only (TRANSPORT_UDS_ENABLED, default "0",
//     fail-closed). Today's behavior is preserved: with the flag off,
//     no socket file is created at all. The open decision — bind UDS
//     so the editor works, or remove UDS from mcp-config (asked
//     2026-12-05, still unanswered) — is NOT decided here; the
//     adapter only makes UDS enable-able by config. When enabled and
//     the bind fails, boot fails loudly: a config that says "UDS on"
//     must never silently run without the socket.
//   - UDS paths come from the single resolver
//     collectUdsPaths(env, appRoot) (transport/uds-gateway.js) —
//     relative paths resolve against the checkout root (APP_ROOT),
//     never the shell's cwd. start.js used process.cwd() for the
//     same value (fixed in this phase); lib/env.js and the boot
//     "setup" step already used appRoot.
//   - UDS serves the same HTTP handler (same routes, same auth).
//     Newline-delimited JSON-RPC lines on the socket are NOT served
//     yet: the default onMcpMessage refuses every line with
//     JSON-RPC -32601 "mcp-over-uds-not-enabled" (explicit, never
//     silent). A later phase may inject a real dispatcher through
//     the onMcpMessage option; until then the refusal is the truth.
//
// Deliberate non-copy vs the old TransportAdapter class
// (zombiebd-copy/api.js:17964): the old class framed every reply
// itself (decode/send/stream/close per type). That framing already
// lives in this codebase — sendJson for HTTP, the SSE writer in
// handleChatStream, encodeTextFrame in transport/websocket.js — so
// a second copy would be dead code. The adapter owns binding,
// gating and the connection inventory; framing stays where it is.
// close() closes the listeners; per-socket close is the socket's
// own "close" event, which drops it from the registry.
//
// The connection registry is the inventory GET /api/transports
// (#79, Phase AG) reads through describePublic(): one entry per
// live socket, type = the listener that accepted it. A socket that
// upgrades from tcp to ws is upserted to "ws"; an SSE stream stays
// "tcp" (or "uds") because it is an HTTP response, not a listener.
"use strict";

const { createUdsGateway } = require("./uds-gateway");
const { WS_PATHS } = require("./websocket");

const TRANSPORTS = Object.freeze(["http", "tcp", "ws", "sse", "uds"]);

// "1"/"true"/"yes"/"on" (any case) enable; anything else — including
// "" and garbage — is off. Fail-closed: the flag must say yes.
function parseUdsEnabled(value) {
  const v = String(value == null ? "" : value).trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

// Default UDS line handler: MCP over UDS is not wired yet, so every
// line is refused with a JSON-RPC error that says so. Never silent,
// never a half-open protocol.
function defaultMcpRefusal(socket, message) {
  const id = message && message.id !== undefined ? message.id : null;
  try {
    socket.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "mcp-over-uds-not-enabled" },
      }) + "\n",
    );
  } catch (_) {}
}

function createTransportAdapter(opts) {
  const o = opts || {};
  const cors = o.cors;
  if (!cors || typeof cors.getCorsOrigin !== "function" || typeof cors.logRefused !== "function") {
    throw new Error("cors is required");
  }
  const udsPaths = Array.isArray(o.udsPaths)
    ? o.udsPaths.map((p) => String(p || "").trim()).filter(Boolean)
    : [];
  const udsEnabled = parseUdsEnabled(o.udsEnabled);
  const onMcpMessage =
    typeof o.onMcpMessage === "function" ? o.onMcpMessage : defaultMcpRefusal;

  const connections = new Map();
  let seq = 0;
  let attached = null;
  let udsGateway = null;
  let tcpBound = null;
  let listening = false;

  function note(socket, type) {
    if (!socket || typeof socket.on !== "function") return null;
    const existing = connections.get(socket);
    if (existing) {
      existing.type = type;
      return existing;
    }
    const entry = {
      id: type + "_" + ++seq,
      type,
      createdAt: Date.now(),
      remote: (socket.remoteAddress || "") + "",
    };
    connections.set(socket, entry);
    socket.once("close", () => connections.delete(socket));
    return entry;
  }

  // The WS upgrade gate: same CORS allowlist as HTTP. A refused
  // origin never reaches the upgrade handler (403 + destroy); an
  // allowed origin (or no Origin) is handed over, and the handler
  // still does auth-first — the gate never replaces auth.
  function handleUpgrade(req, socket, head) {
    if (!attached) throw new Error("attach a server before handling upgrades");
    const origin = req && req.headers ? String(req.headers.origin || "") : "";
    if (origin) {
      const allowed = cors.getCorsOrigin(origin, req);
      if (!allowed) {
        cors.logRefused(req, "ws-upgrade");
        try {
          socket.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        } catch (_) {}
        try {
          socket.destroy();
        } catch (_) {}
        return false;
      }
    }
    note(socket, "ws");
    attached.wsUpgradeHandler(req, socket, head);
    return true;
  }

  function attach(server, handlers) {
    if (!server || typeof server.on !== "function") {
      throw new Error("server is required");
    }
    const h = handlers || {};
    if (typeof h.httpHandler !== "function") throw new Error("httpHandler is required");
    if (typeof h.wsUpgradeHandler !== "function") {
      throw new Error("wsUpgradeHandler is required");
    }
    attached = {
      server,
      httpHandler: h.httpHandler,
      wsUpgradeHandler: h.wsUpgradeHandler,
    };
    server.on("connection", (socket) => note(socket, "tcp"));
    server.on("upgrade", (req, socket, head) => handleUpgrade(req, socket, head));
    return attached;
  }

  async function listenUds() {
    if (!udsPaths.length) {
      throw new Error("uds enabled but no UDS path is configured");
    }
    const gateway = createUdsGateway({
      paths: udsPaths,
      handler: attached.httpHandler,
      onMcpMessage,
      onConnection: (socket) => note(socket, "uds"),
    });
    const boundPath = await gateway.listen();
    udsGateway = gateway;
    return boundPath;
  }

  async function listen(server, opts) {
    if (!attached || attached.server !== server) {
      throw new Error("attach a server before listen");
    }
    const lo = opts || {};
    const host = String(lo.host || "127.0.0.1");
    const port = Number(lo.port);
    if (!Number.isFinite(port) || port <= 0) throw new Error("invalid port");
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, resolve);
    });
    tcpBound = { host, port };
    listening = true;
    // UDS is explicit opt-in: when enabled, a failed bind is a boot
    // failure, never a silent run without the socket. The TCP server
    // is closed again on that path, so a failed boot leaves nothing
    // listening behind it.
    let uds = null;
    if (udsEnabled) {
      try {
        uds = await listenUds();
      } catch (e) {
        try {
          await new Promise((resolve) => {
            try {
              server.close(() => resolve());
            } catch (_) {
              resolve();
            }
          });
        } catch (_) {}
        tcpBound = null;
        listening = false;
        throw e;
      }
    }
    return { tcp: { host, port }, uds };
  }

  async function close() {
    const jobs = [];
    if (udsGateway) {
      const gw = udsGateway;
      udsGateway = null;
      jobs.push(gw.close().catch(() => {}));
    }
    if (attached && attached.server) {
      const server = attached.server;
      jobs.push(
        new Promise((resolve) => {
          try {
            server.close(() => resolve());
          } catch (_) {
            resolve();
          }
        }),
      );
    }
    await Promise.all(jobs);
    connections.clear();
    tcpBound = null;
    listening = false;
  }

  function describe() {
    return {
      listeners: {
        tcp: { listening, host: tcpBound ? tcpBound.host : "", port: tcpBound ? tcpBound.port : 0 },
        ws: { paths: WS_PATHS.slice(), originGate: true, authFirst: true },
        uds: {
          enabled: udsEnabled,
          listening: !!(udsGateway && udsGateway.listening),
          boundPath: udsGateway ? udsGateway.boundPath : null,
          paths: udsPaths.slice(),
        },
      },
      modes: {
        http: { handler: "single", routes: "shared" },
        sse: { mode: "http-response", trigger: "POST /v1/chat/completions stream:true" },
      },
      connections: connections.size,
    };
  }

  // Phase AG (#79): the safe projection GET /api/transports
  // returns. describe() is the internal inventory — it carries the
  // UDS bound path and candidate paths, which are absolute server
  // paths and never leave the server (same rule as M4: stripSession
  // drops archive_dir). describePublic() keeps the live state
  // (listening, enabled, host/port, WS paths, modes, connection
  // counts by type) and drops every path. The counts come from the
  // registry, never invented; remote addresses stay out of them.
  function describePublic() {
    const d = describe();
    const byType = { tcp: 0, ws: 0, uds: 0 };
    for (const c of listConnections()) {
      if (Object.prototype.hasOwnProperty.call(byType, c.type)) byType[c.type] += 1;
    }
    return {
      listeners: {
        tcp: { listening: d.listeners.tcp.listening, host: d.listeners.tcp.host, port: d.listeners.tcp.port },
        ws: { paths: d.listeners.ws.paths.slice(), originGate: d.listeners.ws.originGate, authFirst: d.listeners.ws.authFirst },
        uds: { enabled: d.listeners.uds.enabled, listening: d.listeners.uds.listening },
      },
      modes: d.modes,
      connections: { total: d.connections, byType },
    };
  }

  // One line for the boot log: what listens, what does not.
  function describeLine() {
    const parts = ["tcp", "ws"];
    if (udsEnabled) parts.push("uds (" + udsPaths.length + " candidate path" + (udsPaths.length === 1 ? "" : "s") + ")");
    else parts.push("uds off");
    return "transports: " + parts.join(" + ");
  }

  function listConnections() {
    return Array.from(connections.values()).map((e) => ({
      id: e.id,
      type: e.type,
      createdAt: e.createdAt,
      remote: e.remote,
    }));
  }

  return {
    TRANSPORTS,
    udsEnabled,
    udsPaths: udsPaths.slice(),
    get listening() {
      return listening;
    },
    get boundUdsPath() {
      return udsGateway ? udsGateway.boundPath : null;
    },
    attach,
    handleUpgrade,
    listen,
    listenUds,
    close,
    describe,
    describePublic,
    describeLine,
    listConnections,
    connectionCount() {
      return connections.size;
    },
  };
}

module.exports = { createTransportAdapter, parseUdsEnabled, TRANSPORTS };
