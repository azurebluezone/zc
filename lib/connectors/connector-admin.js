"use strict";

/**
 * lib/connectors/connector-admin.js - admin-only connector routes.
 *
 * Same ctx contract as lib/admin-routes.js (readBody, jsonResponse,
 * adminAuthorized, db, log) plus two optional hooks the gateway
 * supplies: onConnectorConnected(name) / onConnectorDisconnected(name)
 * — used for the facebook-ads MCP child process (see index.js).
 * The module carries its own admin check, like admin-routes.js.
 *
 * Auth decision: these routes use the gateway's Phase M auth
 * (Bearer / x-api-key, role admin) — NOT the legacy x-admin-token
 * panel mechanism from lib/admin-panel.js. The panel (public/
 * admin.html) is dead code and its token is honored only by the
 * panel's own cookie flow, never by the main gate; the admin.html
 * the user shared calls /api/admin/* with X-Admin-Token, which the
 * live gateway does not accept as admin auth. Connector admin
 * follows the live gate, and the mismatch is recorded in the
 * Phase AV doc instead of being papered over.
 *
 * Routes:
 *   POST   /api/admin/connectors/:name/connect
 *   GET    /api/admin/connectors
 *   GET    /api/admin/connectors/:name
 *   GET    /api/admin/connectors/:name/events   (messenger, whatsapp)
 *   DELETE /api/admin/connectors/:name/disconnect
 *
 * A credential value never appears in any response, log line, or
 * error — connect answers with the public status only.
 */

const { isConnector, listConnectors } = require("./registry");
const store = require("./store");

function isRoutingRoute(url, method) {
  if (url === "/api/admin/connectors" && method === "GET") return true;
  if (!url.startsWith("/api/admin/connectors/")) return false;
  const rest = url.slice("/api/admin/connectors/".length);
  if (rest.includes("/")) {
    if (rest.endsWith("/connect") && method === "POST") return true;
    if (rest.endsWith("/disconnect") && method === "DELETE") return true;
    if (rest.endsWith("/events") && method === "GET") return true;
    return false;
  }
  return method === "GET";
}

function nameOf(url, suffix) {
  const rest = url.slice("/api/admin/connectors/".length);
  const name = suffix ? rest.slice(0, -suffix.length) : rest;
  try {
    return decodeURIComponent(name);
  } catch (_) {
    return name;
  }
}

async function readJson(ctx, req, res) {
  const body = await ctx.readBody(req);
  try {
    return { ok: true, value: JSON.parse(body) };
  } catch (_) {
    ctx.jsonResponse(res, 400, { error: "Invalid JSON" });
    return { ok: false };
  }
}

async function handle(ctx, req, res, url, method) {
  if (!isRoutingRoute(url, method)) return false;

  if (!ctx.adminAuthorized(req)) {
    ctx.jsonResponse(res, 403, { error: "forbidden", reason: "admin-role-required" });
    return true;
  }
  const db = ctx.db;
  if (!db) {
    ctx.jsonResponse(res, 503, { error: "sqlite unavailable" });
    return true;
  }
  store.ensureTables(db);

  // ─── List all connector statuses ────────────────────────────
  if (url === "/api/admin/connectors" && method === "GET") {
    ctx.jsonResponse(res, 200, {
      ok: true,
      connectors: store.listStatuses(db),
      catalog: listConnectors(),
    });
    return true;
  }

  // ─── Connect (admin API-based) ──────────────────────────────
  if (url.endsWith("/connect") && method === "POST") {
    const name = nameOf(url, "/connect");
    if (!isConnector(name)) {
      ctx.jsonResponse(res, 404, { error: "unknown-connector", reason: "no connector named " + name });
      return true;
    }
    const parsed = await readJson(ctx, req, res);
    if (!parsed.ok) return true;
    const saved = store.saveConfig(db, name, parsed.value);
    if (!saved.ok) {
      ctx.jsonResponse(res, 400, { error: saved.reason, missing: saved.missing || undefined, unknown: saved.unknown || undefined });
      return true;
    }
    store.logAudit(db, { userId: "", connector: name, action: "admin-connect", ok: true, reason: "" });
    ctx.log("INFO", "ADMIN_CONNECTOR_CONNECT", { connector: name });
    if (typeof ctx.onConnectorConnected === "function") {
      try {
        await ctx.onConnectorConnected(name);
      } catch (e) {
        ctx.log("WARN", "ADMIN_CONNECTOR_MCP_START_FAILED", { connector: name, error: e && e.message ? e.message : String(e) });
      }
    }
    ctx.jsonResponse(res, 200, { ok: true, connector: store.publicStatus(db, name) });
    return true;
  }

  // ─── Disconnect ─────────────────────────────────────────────
  if (url.endsWith("/disconnect") && method === "DELETE") {
    const name = nameOf(url, "/disconnect");
    if (!isConnector(name)) {
      ctx.jsonResponse(res, 404, { error: "unknown-connector", reason: "no connector named " + name });
      return true;
    }
    const r = store.deleteConfig(db, name);
    if (!r.ok) {
      ctx.jsonResponse(res, 404, { error: "not-connected", reason: name + " is not connected" });
      return true;
    }
    store.logAudit(db, { userId: "", connector: name, action: "admin-disconnect", ok: true, reason: "" });
    ctx.log("INFO", "ADMIN_CONNECTOR_DISCONNECT", { connector: name });
    if (typeof ctx.onConnectorDisconnected === "function") {
      try {
        await ctx.onConnectorDisconnected(name);
      } catch (_) {
        // The credentials are already wiped; a stale MCP child is
        // stopped on the next restart at the latest.
      }
    }
    ctx.jsonResponse(res, 200, { ok: true, name, connected: false });
    return true;
  }

  // ─── Stored inbound events (messenger, whatsapp) ────────────
  if (url.endsWith("/events") && method === "GET") {
    const name = nameOf(url, "/events");
    if (!isConnector(name)) {
      ctx.jsonResponse(res, 404, { error: "unknown-connector", reason: "no connector named " + name });
      return true;
    }
    if (name === "facebook-ads") {
      ctx.jsonResponse(res, 400, { error: "events-not-supported", reason: "facebook-ads stores no inbound events" });
      return true;
    }
    const limit = Number(new URL(req.url || "", "http://127.0.0.1").searchParams.get("limit") || 50);
    ctx.jsonResponse(res, 200, { ok: true, connector: name, events: store.listEvents(db, name, limit) });
    return true;
  }

  // ─── Single connector status ────────────────────────────────
  if (method === "GET") {
    const name = nameOf(url, "");
    if (!isConnector(name)) {
      ctx.jsonResponse(res, 404, { error: "unknown-connector", reason: "no connector named " + name });
      return true;
    }
    ctx.jsonResponse(res, 200, { ok: true, connector: store.publicStatus(db, name) });
    return true;
  }

  return false;
}

module.exports = { handle, isRoutingRoute };
