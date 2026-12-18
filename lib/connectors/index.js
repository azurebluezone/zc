"use strict";

/**
 * lib/connectors/index.js - barrel + facebook-ads MCP boot wiring.
 *
 * The facebook-ads MCP helper script was removed together with the
 * external MCP layer. The connector store stays (Graph API actions),
 * while the old MCP bridge now reports the removal honestly.
 */

const store = require("./store");

const ADS_MCP_NAME = "facebook-ads";

// The external MCP helper script was removed. These
// two functions keep their call sites stable and report the removal
// honestly instead of spawning a missing file.
async function startAdsMcp() {
  return { ok: false, reason: "mcp-removed" };
}

async function stopAdsMcp() {
  return { ok: false, reason: "mcp-removed" };
}

// Boot step: nothing to restore once the external MCP child is gone.
async function bootConnect(db) {
  const cfg = store.getConfig(db, ADS_MCP_NAME);
  if (!cfg) return "facebook-ads not connected";
  return "facebook-ads MCP removed";
}

module.exports = {
  ADS_MCP_NAME,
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
