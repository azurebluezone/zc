"use strict";

/**
 * lib/connectors/actions.js - the ONE customer endpoint's dispatcher.
 *
 * POST /api/connectors/:connector/call lands here after the gateway's
 * auth gate and the userId-ownership check. This module owns the
 * per-connector action allowlist: a customer action runs only when
 * the registry lists it for that connector; an admin-only action
 * asked here is a 403, never a silent downgrade. Nothing runs
 * without an admin-connected credential (fail-closed 501 naming the
 * connector). Every call is audit-logged (store.logAudit) with
 * outcome only — no params, no phone numbers, no text, no secrets.
 */

const { getConnector, WHATSAPP_WINDOW_MS } = require("./registry");
const { getEffectiveConfig, logAudit, lastInboundAt } = require("./store");
const { graphCall } = require("./graph");

function fail(status, error, reason) {
  return { status, body: reason ? { error, reason } : { error } };
}

function actId(accountId) {
  const v = String(accountId || "").trim().replace(/^act_/i, "");
  return v ? "act_" + v : "";
}

function isText(v) {
  return typeof v === "string" && v.trim() !== "";
}

async function executeCustomerAction(db, input) {
  const connector = String(input.connector || "");
  const action = String(input.action || "");
  const params = (input.params && typeof input.params === "object" && !Array.isArray(input.params)) ? input.params : {};
  const userId = String(input.userId || "");
  const audit = (ok, reason) => logAudit(db, { userId, connector, action, ok, reason });

  const def = getConnector(connector);
  if (!def) {
    audit(false, "unknown-connector");
    return fail(404, "unknown-connector", "no connector named " + connector);
  }
  if (!action || !def.customerActions.includes(action)) {
    if (def.adminOnlyActions.includes(action)) {
      audit(false, "admin-only-action");
      return fail(403, "admin-only-action", "action " + action + " is admin-only; use the admin route");
    }
    audit(false, "unknown-action");
    return fail(400, "unknown-action", "connector " + connector + " has no customer action " + action);
  }
  const found = getEffectiveConfig(db, connector, userId);
  if (!found) {
    audit(false, "connector-not-connected");
    return fail(501, "connector-not-connected", "connect " + connector + " from the admin route first");
  }
  const cfg = found.config;
  const creds = cfg.credentials || {};
  const apiBase = cfg.apiBase || "";

  // ─── facebook-ads (read-only through the customer endpoint) ───
  if (connector === "facebook-ads") {
    const account = actId(creds.adAccountId);
    if (action === "list_campaigns") {
      const r = await graphCall({
        apiBase, token: creds.accessToken,
        path: "/" + account + "/campaigns",
        params: { fields: "id,name,status,effective_status,objective", limit: 25 },
      });
      if (!r.ok) {
        audit(false, "graph-error");
        return fail(r.status === 504 ? 504 : 502, "graph-error", r.error);
      }
      audit(true, "");
      return { status: 200, body: { ok: true, connector, action, data: r.data.data || [], paging: r.data.paging || null } };
    }
    if (action === "insights") {
      const r = await graphCall({
        apiBase, token: creds.accessToken,
        path: "/" + account + "/insights",
        params: { fields: "impressions,clicks,spend,ctr,cpc", date_preset: "last_7d", level: "account" },
      });
      if (!r.ok) {
        audit(false, "graph-error");
        return fail(r.status === 504 ? 504 : 502, "graph-error", r.error);
      }
      audit(true, "");
      return { status: 200, body: { ok: true, connector, action, data: r.data.data || [] } };
    }
  }

  // ─── messenger ────────────────────────────────────────────────
  if (connector === "messenger") {
    if (!isText(params.to) || !isText(params.text)) {
      audit(false, "to-and-text-required");
      return fail(400, "to-and-text-required", "send_message needs to (PSID) and text");
    }
    const r = await graphCall({
      apiBase, token: creds.pageAccessToken,
      path: "/me/messages", method: "POST",
      body: { recipient: { id: params.to.trim() }, message: { text: params.text.slice(0, 2000) } },
    });
    if (!r.ok) {
      audit(false, "graph-error");
      return fail(r.status === 504 ? 504 : 502, "graph-error", r.error);
    }
    audit(true, "");
    return { status: 200, body: { ok: true, connector, action, messageId: (r.data && r.data.message_id) || null } };
  }

  // ─── whatsapp ─────────────────────────────────────────────────
  if (connector === "whatsapp") {
    if (!isText(params.to)) {
      audit(false, "to-required");
      return fail(400, "to-required", "send_message needs to (phone number)");
    }
    const template = typeof params.template === "string" ? params.template.trim() : "";
    const text = typeof params.text === "string" ? params.text : "";
    if (!template && !isText(text)) {
      audit(false, "text-or-template-required");
      return fail(400, "text-or-template-required", "send_message needs text or a template name");
    }
    // Meta's 24h customer-service window: free-form text may only go
    // to someone who messaged within the last 24h; outside it a
    // template is required. The window is read from stored inbound
    // events, never from a client claim.
    if (!template) {
      const last = lastInboundAt(db, "whatsapp", params.to.trim());
      if (!last || Date.now() - last > WHATSAPP_WINDOW_MS) {
        audit(false, "outside-24h-window");
        return fail(400, "outside-24h-window", "no inbound message from this number in the last 24h; send a template instead");
      }
    }
    const body = template
      ? { messaging_product: "whatsapp", to: params.to.trim(), type: "template", template: { name: template, language: { code: typeof params.templateLanguage === "string" && params.templateLanguage ? params.templateLanguage : "en_US" } } }
      : { messaging_product: "whatsapp", recipient_type: "individual", to: params.to.trim(), type: "text", text: { preview_url: false, body: text.slice(0, 4096) } };
    const r = await graphCall({
      apiBase, token: creds.accessToken,
      path: "/" + String(creds.phoneNumberId).trim() + "/messages", method: "POST",
      body,
    });
    if (!r.ok) {
      audit(false, "graph-error");
      return fail(r.status === 504 ? 504 : 502, "graph-error", r.error);
    }
    audit(true, "");
    return { status: 200, body: { ok: true, connector, action, messageId: (r.data && r.data.messages && r.data.messages[0] && r.data.messages[0].id) || null } };
  }

  audit(false, "unknown-action");
  return fail(400, "unknown-action", "connector " + connector + " has no customer action " + action);
}

module.exports = { executeCustomerAction };
