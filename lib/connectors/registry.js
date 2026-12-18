"use strict";

/**
 * lib/connectors/registry.js - the single source of truth for connectors.
 *
 * One frozen definition per connector: which credential fields an admin
 * must supply, which actions the ONE customer endpoint may run, and
 * which actions stay admin-only. Routes never branch on a connector
 * name; they look it up here. Adding a connector means adding one
 * entry here plus its admin credential shape — no route change.
 *
 * Credential fields marked secret are encrypted at rest (see store.js);
 * every field is secret unless listed in PLAINTEXT_FIELDS.
 */

const CONNECTORS = Object.freeze({
  "facebook-ads": Object.freeze({
    label: "Facebook Ads",
    description: "Meta Ads — campaigns and insights, read through the customer endpoint; writes stay admin-only (external MCP tools).",
    credentialFields: Object.freeze(["accessToken", "adAccountId"]),
    customerActions: Object.freeze(["list_campaigns", "insights"]),
    adminOnlyActions: Object.freeze([
      "create_campaign", "create_ad_set", "create_ad", "update_entity",
      "activate_entity", "create_catalog", "upload_products",
    ]),
    requires: Object.freeze(["accessToken", "adAccountId"]),
  }),
  messenger: Object.freeze({
    label: "Messenger",
    description: "Facebook Page Messenger — send by page token; inbound webhook stored, never auto-replied.",
    credentialFields: Object.freeze(["pageAccessToken", "pageId", "verifyToken", "appSecret"]),
    customerActions: Object.freeze(["send_message"]),
    adminOnlyActions: Object.freeze([]),
    requires: Object.freeze(["pageAccessToken", "pageId", "verifyToken"]),
  }),
  whatsapp: Object.freeze({
    label: "WhatsApp",
    description: "WhatsApp Business Cloud API — send by phone-number id; 24h customer-service window enforced.",
    credentialFields: Object.freeze(["accessToken", "phoneNumberId", "verifyToken", "appSecret"]),
    customerActions: Object.freeze(["send_message"]),
    adminOnlyActions: Object.freeze([]),
    requires: Object.freeze(["accessToken", "phoneNumberId", "verifyToken"]),
  }),
});

// Fields that are identifiers, not secrets — safe to show in a status
// reply. Everything else is a secret and is never returned or logged.
const PLAINTEXT_FIELDS = Object.freeze(new Set(["adAccountId", "pageId", "phoneNumberId"]));

// Meta's customer-service window: a free-form text may only go to a
// user who messaged within the last 24h; outside it a template is
// required. This is a Meta policy value, not operator config.
const WHATSAPP_WINDOW_MS = 24 * 60 * 60 * 1000;

const CONNECTOR_NAMES = Object.freeze(Object.keys(CONNECTORS));

function isConnector(name) {
  return typeof name === "string" && Object.prototype.hasOwnProperty.call(CONNECTORS, name);
}

function getConnector(name) {
  return isConnector(name) ? CONNECTORS[name] : null;
}

function listConnectors() {
  return CONNECTOR_NAMES.map((name) => ({
    name,
    label: CONNECTORS[name].label,
    description: CONNECTORS[name].description,
    credentialFields: [...CONNECTORS[name].credentialFields],
    customerActions: [...CONNECTORS[name].customerActions],
  }));
}

module.exports = {
  CONNECTORS,
  CONNECTOR_NAMES,
  PLAINTEXT_FIELDS,
  WHATSAPP_WINDOW_MS,
  isConnector,
  getConnector,
  listConnectors,
};
