"use strict";

/**
 * external-mcp/protocol.js - the one MCP handshake for every local server and client.
 * Servers speak newline JSON-RPC over stdio or HTTP POST /mcp; both share these rules.
 * Version negotiation follows the MCP spec: a supported date is echoed, an unknown
 * newer date is forward-compatible and answered with our version, an unknown older
 * date is not accepted because required fields may have been removed since.
 */

const PROTOCOL_VERSION = "2025-11-25";
const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);
const PROTOCOL_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const INITIALIZE_METHOD = "initialize";
const INITIALIZED_NOTIFICATION = "notifications/initialized";

function negotiationFor(requested) {
  const version = typeof requested === "string" ? requested.trim() : "";
  if (SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
    return { version, requested: version, supported: true, forward: false };
  }
  if (PROTOCOL_DATE_PATTERN.test(version) && version > PROTOCOL_VERSION) {
    return { version: PROTOCOL_VERSION, requested: version, supported: true, forward: true };
  }
  return { version: PROTOCOL_VERSION, requested: version, supported: false, forward: false };
}

function negotiateProtocolVersion(requested) {
  return negotiationFor(requested).version;
}

function isSupportedProtocolVersion(version) {
  return SUPPORTED_PROTOCOL_VERSIONS.includes(String(version || ""));
}

function buildInitializeResult(params, serverInfo) {
  const negotiated = negotiationFor(params && params.protocolVersion);
  return {
    protocolVersion: negotiated.version,
    capabilities: { tools: {} },
    serverInfo: Object.assign({ name: "mcp-server", version: "1.0.0" }, serverInfo || {}),
  };
}

function requestHeaders(protocolVersion, sessionId) {
  const headers = {
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": protocolVersion || PROTOCOL_VERSION,
  };
  if (sessionId) headers["Mcp-Session-Id"] = sessionId;
  return headers;
}

function responseHeaders(protocolVersion, sessionId) {
  const headers = { "MCP-Protocol-Version": protocolVersion || PROTOCOL_VERSION };
  if (sessionId) headers["Mcp-Session-Id"] = sessionId;
  return headers;
}

function isInitializedNotification(message) {
  return !!message && message.method === INITIALIZED_NOTIFICATION;
}

module.exports = {
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  INITIALIZE_METHOD,
  INITIALIZED_NOTIFICATION,
  negotiationFor,
  negotiateProtocolVersion,
  isSupportedProtocolVersion,
  buildInitializeResult,
  requestHeaders,
  responseHeaders,
  isInitializedNotification,
};
