"use strict";

/**
 * lib/connectors/webhooks.js - Meta webhook verify + receive.
 *
 * GET  /api/connectors/:connector/webhook — hub.mode=subscribe
 *   verification. Meta calls this with no gateway auth (it cannot
 *   have a key), so the only check is the verify_token the admin
 *   stored at connect time. A wrong token is a 403, never the
 *   challenge. A connector that was never connected answers 404.
 *
 * POST /api/connectors/:connector/webhook — inbound events. The
 *   X-Hub-Signature-256 HMAC is verified against the stored
 *   appSecret with a timing-safe compare, over the RAW body (a
 *   parsed body would change the bytes). No appSecret stored means
 *   verification is impossible, so the event is refused (403) —
 *   fail closed, never accept-then-check. Accepted events are
 *   stored minimal (sender id, message id, text) and answered 200
 *   immediately; there is no auto-reply — receiving only.
 */

const crypto = require("crypto");
const { getConnector } = require("./registry");
const { getConfig, storeEvent } = require("./store");

function verifyChallenge(db, connector, query) {
  const def = getConnector(connector);
  if (!def) return { status: 404, body: { error: "unknown-connector" } };
  const cfg = getConfig(db, connector);
  if (!cfg) return { status: 404, body: { error: "connector-not-connected", reason: "connect " + connector + " from the admin route first" } };
  const mode = query["hub.mode"];
  const token = query["hub.verify_token"];
  const challenge = query["hub.challenge"];
  if (mode !== "subscribe" || typeof token !== "string" || token !== String(cfg.credentials.verifyToken || "")) {
    return { status: 403, body: { error: "forbidden", reason: "verify-token-mismatch" } };
  }
  if (typeof challenge !== "string" || challenge === "") {
    return { status: 400, body: { error: "challenge-required" } };
  }
  return { status: 200, challenge };
}

function verifySignature(rawBody, signature, appSecret) {
  if (typeof appSecret !== "string" || appSecret === "") return false;
  if (typeof signature !== "string" || !signature.startsWith("sha256=")) return false;
  const expected = crypto.createHmac("sha256", appSecret).update(rawBody).digest("hex");
  const got = Buffer.from(signature.slice("sha256=".length), "utf8");
  const want = Buffer.from(expected, "utf8");
  if (got.length !== want.length) return false;
  return crypto.timingSafeEqual(got, want);
}

// Normalize one Meta payload into stored events. Returns how many
// message events were stored. Unknown shapes store nothing and fail
// nothing — the webhook still answers 200 so Meta stops retrying.
function handleIncoming(db, connector, payload) {
  if (!payload || typeof payload !== "object") return { stored: 0 };
  let stored = 0;
  if (connector === "messenger") {
    const entries = Array.isArray(payload.entry) ? payload.entry : [];
    for (const entry of entries) {
      const messaging = Array.isArray(entry.messaging) ? entry.messaging : [];
      for (const m of messaging) {
        const sender = m && m.sender && typeof m.sender.id === "string" ? m.sender.id : "";
        const text = m && m.message && typeof m.message.text === "string" ? m.message.text : "";
        const mid = m && m.message && typeof m.message.mid === "string" ? m.message.mid : "";
        if (!sender && !text && !mid) continue;
        storeEvent(db, { connector, direction: "in", eventType: "message", fromId: sender, payload: { senderId: sender, messageId: mid, text: text.slice(0, 2000) } });
        stored += 1;
      }
    }
    return { stored };
  }
  if (connector === "whatsapp") {
    const entries = Array.isArray(payload.entry) ? payload.entry : [];
    for (const entry of entries) {
      const changes = Array.isArray(entry.changes) ? entry.changes : [];
      for (const change of changes) {
        const value = change && change.value ? change.value : {};
        const messages = Array.isArray(value.messages) ? value.messages : [];
        for (const m of messages) {
          const from = typeof m.from === "string" ? m.from : "";
          const text = m && m.text && typeof m.text.body === "string" ? m.text.body : "";
          const mid = typeof m.id === "string" ? m.id : "";
          if (!from && !text && !mid) continue;
          storeEvent(db, { connector, direction: "in", eventType: "message", fromId: from, payload: { from, messageId: mid, text: text.slice(0, 2000), type: m.type || "text" } });
          stored += 1;
        }
      }
    }
    return { stored };
  }
  return { stored: 0 };
}

function receiveWebhook(db, connector, rawBody, signature) {
  const def = getConnector(connector);
  if (!def) return { status: 404, body: { error: "unknown-connector" } };
  const cfg = getConfig(db, connector);
  if (!cfg) return { status: 404, body: { error: "connector-not-connected", reason: "connect " + connector + " from the admin route first" } };
  if (!verifySignature(rawBody, signature, cfg.credentials.appSecret)) {
    return { status: 403, body: { error: "forbidden", reason: "bad-signature" } };
  }
  let payload = null;
  try {
    payload = JSON.parse(rawBody.toString("utf8"));
  } catch (_) {
    return { status: 400, body: { error: "invalid-json" } };
  }
  const r = handleIncoming(db, connector, payload);
  return { status: 200, body: { ok: true, stored: r.stored } };
}

module.exports = { verifyChallenge, verifySignature, handleIncoming, receiveWebhook };
