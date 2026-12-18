"use strict";

/**
 * lib/connectors/connector-user.js - USER connector routes (Phase AW).
 *
 * Phase AV built ADMIN-only connect. This module adds the user option
 * the user asked for: a non-admin may connect THEIR OWN Facebook /
 * Messenger / WhatsApp with their own credentials. The row is scoped
 * to their userId (store.js user_id column); the customer endpoint
 * prefers the caller's own connection and falls back to the
 * admin/shared one (actions.js getEffectiveConfig). A user can never
 * read, use, or delete another user's connection — every lookup is
 * filtered by the authenticated user id, and the admin/shared rows
 * (user_id '') are invisible to these routes except as status-only
 * fallbacks reported by GET.
 *
 * Same ctx contract as connector-admin.js: readBody, jsonResponse,
 * db, log, plus user (the authenticated user object from api.js —
 * the gate already ran, so user is always set when handle runs).
 * No admin check here: any authenticated user may manage ONLY
 * their own connections.
 *
 * Routes:
 *   GET    /api/connectors
 *   POST   /api/connectors/:name/connect
 *   GET    /api/connectors/:name
 *   DELETE /api/connectors/:name/disconnect
 *
 * A credential value never appears in any response, log line, or
 * error — connect answers with the public status only.
 */

const { isConnector } = require("./registry");
const store = require("./store");

function isRoutingRoute(url, method) {
  if (url === "/api/connectors" && method === "GET") return true;
  if (!url.startsWith("/api/connectors/")) return false;
  const rest = url.slice("/api/connectors/".length);
  // Webhooks and the customer endpoint are owned elsewhere.
  if (rest.includes("/")) {
    if (rest.endsWith("/connect") && method === "POST") return true;
    if (rest.endsWith("/disconnect") && method === "DELETE") return true;
    return false;
  }
  return method === "GET";
}

function nameOf(url, suffix) {
  const rest = url.slice("/api/connectors/".length);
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
  const db = ctx.db;
  if (!db) {
    ctx.jsonResponse(res, 503, { error: "sqlite unavailable" });
    return true;
  }
  const userId = ctx.user && ctx.user.id ? ctx.user.id : "";
  if (!userId) {
    ctx.jsonResponse(res, 401, { error: "unauthorized", reason: "no-credentials" });
    return true;
  }
  store.ensureTables(db);

  // ─── List: own statuses + the shared connection's status ──────
  // The shared row is status-only (connected flag + identifier
  // fields); its credentials are never visible here.
  if (url === "/api/connectors" && method === "GET") {
    ctx.jsonResponse(res, 200, {
      ok: true,
      connectors: store.listUserStatuses(db, userId).map((s) => {
        const shared = store.publicStatus(db, s.name, "");
        return { ...s, sharedConnected: !!shared.connected };
      }),
    });
    return true;
  }

  // ─── Connect my own ───────────────────────────────────────────
  if (url.endsWith("/connect") && method === "POST") {
    const name = nameOf(url, "/connect");
    if (!isConnector(name)) {
      ctx.jsonResponse(res, 404, { error: "unknown-connector", reason: "no connector named " + name });
      return true;
    }
    const parsed = await readJson(ctx, req, res);
    if (!parsed.ok) return true;
    const saved = store.saveConfig(db, name, parsed.value, userId);
    if (!saved.ok) {
      ctx.jsonResponse(res, 400, { error: saved.reason, missing: saved.missing || undefined, unknown: saved.unknown || undefined });
      return true;
    }
    store.logAudit(db, { userId, connector: name, action: "user-connect", ok: true, reason: "" });
    ctx.log("INFO", "USER_CONNECTOR_CONNECT", { connector: name, userId });
    ctx.jsonResponse(res, 200, { ok: true, connector: store.publicStatus(db, name, userId) });
    return true;
  }

  // ─── Disconnect my own ────────────────────────────────────────
  // Only the user's own row is deleted. A shared connection the
  // user never owned answers 404 — it is not theirs to remove.
  if (url.endsWith("/disconnect") && method === "DELETE") {
    const name = nameOf(url, "/disconnect");
    if (!isConnector(name)) {
      ctx.jsonResponse(res, 404, { error: "unknown-connector", reason: "no connector named " + name });
      return true;
    }
    const r = store.deleteConfig(db, name, userId);
    if (!r.ok) {
      ctx.jsonResponse(res, 404, { error: "not-connected", reason: "you have no " + name + " connection" });
      return true;
    }
    store.logAudit(db, { userId, connector: name, action: "user-disconnect", ok: true, reason: "" });
    ctx.log("INFO", "USER_CONNECTOR_DISCONNECT", { connector: name, userId });
    ctx.jsonResponse(res, 200, { ok: true, name, connected: false });
    return true;
  }

  // ─── Single status: own row, else the shared row ─────────────
  if (method === "GET") {
    const name = nameOf(url, "");
    if (!isConnector(name)) {
      ctx.jsonResponse(res, 404, { error: "unknown-connector", reason: "no connector named " + name });
      return true;
    }
    const own = store.publicStatus(db, name, userId);
    if (own.connected) {
      ctx.jsonResponse(res, 200, { ok: true, connector: own });
      return true;
    }
    ctx.jsonResponse(res, 200, { ok: true, connector: store.publicStatus(db, name, "") });
    return true;
  }

  return false;
}

module.exports = { handle, isRoutingRoute };
