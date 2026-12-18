"use strict";

/**
 * lib/connectors/index.js - barrel + facebook-ads MCP boot wiring.
 *
 * The facebook-ads MCP server (external-mcp/facebook-ads-mcp.js) is
 * a stdio child: it reads FB_ACCESS_TOKEN from its process env. The
 * gateway never writes that token to a file or an env file — when
 * an admin connects facebook-ads, startAdsMcp() spawns the child
 * with the decrypted token in the child's env only (in-memory,
 * inherited by no other process, never logged). Boot re-runs the
 * same step so a restart restores the tools. Disconnect stops the
 * child immediately; the credentials are already wiped from the DB
 * by then, so a stale child cannot survive a disconnect.
 *
 * The servers.json entry for facebook-ads stays disabled: the file
 * is a static operator list and cannot carry a DB-stored token.
 * The live source of truth is the admin-connected store, and this
 * module is the only bridge between the two.
 */

const path = require("path");
const store = require("./store");

const ADS_MCP_NAME = "facebook-ads";
const ADS_MCP_SCRIPT = "facebook-ads-mcp.js";

function adsScriptPath(appRoot) {
  return path.join(appRoot || process.cwd(), "external-mcp", ADS_MCP_SCRIPT);
}

async function startAdsMcp(db, externalMcp, appRoot) {
  const cfg = store.getConfig(db, ADS_MCP_NAME);
  if (!cfg || !cfg.credentials || !cfg.credentials.accessToken) {
    return { ok: false, reason: "not-connected" };
  }
  if (!externalMcp || typeof externalMcp.connectStdioServer !== "function") {
    return { ok: false, reason: "external-mcp-unavailable" };
  }
  return externalMcp.connectStdioServer(ADS_MCP_NAME, adsScriptPath(appRoot), {
    FB_ACCESS_TOKEN: cfg.credentials.accessToken,
  });
}

async function stopAdsMcp(externalMcp) {
  if (!externalMcp || typeof externalMcp.stopStdioServer !== "function") {
    return { ok: false, reason: "external-mcp-unavailable" };
  }
  return externalMcp.stopStdioServer(ADS_MCP_NAME);
}

// Boot step: restore the Ads MCP child when the store says the
// connector is connected. Fail-soft — a bad token or a missing
// script must never break boot; the admin route reports the state.
async function bootConnect(db, externalMcp, appRoot, log) {
  const cfg = store.getConfig(db, ADS_MCP_NAME);
  if (!cfg) return "facebook-ads not connected";
  try {
    const r = await startAdsMcp(db, externalMcp, appRoot);
    if (r && r.success) return "facebook-ads MCP connected (" + (r.tools || 0) + " tools)";
    return "facebook-ads MCP start failed: " + ((r && (r.error || r.reason)) || "unknown");
  } catch (e) {
    if (typeof log === "function") log("facebook-ads MCP start failed: " + (e && e.message ? e.message : String(e)));
    return "facebook-ads MCP start failed";
  }
}

module.exports = {
  ADS_MCP_NAME,
  adsScriptPath,
  startAdsMcp,
  stopAdsMcp,
  bootConnect,
  store,
  registry: require("./registry"),
  mcpTools: require("./mcp-tools"),
  actions: require("./actions"),
  webhooks: require("./webhooks"),
  admin: require("./connector-admin"),
  user: require("./connector-user"),
};
