"use strict";
// ─── provider-timeout.js ──────────────────────────────────────────────
// One resolver for every provider deadline.
//
// Before this file the same decision lived in three places and disagreed:
//   provider/transport.js   60000 request / 300000 stream defaults
//   api.js (ollama)         OLLAMA_TIMEOUT_MS / OLLAMA_STREAM_TIMEOUT_MS
//   api.js (other ids)      no timeout at all → transport's 60s won
//
// Precedence for a provider call:
//   1. <PROVIDER>_TIMEOUT_MS      e.g. OLLAMA_TIMEOUT_MS, OLLAMA_STREAM_TIMEOUT_MS
//   2. PROVIDER_TIMEOUT_MS        global override
//   3. DEFAULT_PROVIDER_TIMEOUT_MS
// Streaming falls back to the resolved request timeout, so a provider can
// never accidentally hold one deadline for JSON and a different one for SSE.

const DEFAULT_PROVIDER_TIMEOUT_MS = 300000;

function positiveInt(value) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Resolve the request and stream deadlines for one provider id.
 * Always returns positive numbers; invalid env values are ignored rather
 * than forwarded to Node (undefined timeout silently became 5s on Node 24).
 */
function resolveProviderTimeouts(providerId, env) {
  const source = env || process.env;
  const id = String(providerId || "").toLowerCase();

  const prefix = id.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  const specificTimeout = prefix
    ? positiveInt(source[prefix + "_TIMEOUT_MS"])
    : undefined;
  const specificStream = prefix
    ? positiveInt(source[prefix + "_STREAM_TIMEOUT_MS"])
    : undefined;

  const timeout =
    specificTimeout ||
    positiveInt(source.PROVIDER_TIMEOUT_MS) ||
    DEFAULT_PROVIDER_TIMEOUT_MS;
  const streamTimeout =
    specificStream ||
    positiveInt(source.PROVIDER_STREAM_TIMEOUT_MS) ||
    timeout;

  return { timeout, streamTimeout };
}

module.exports = {
  DEFAULT_PROVIDER_TIMEOUT_MS,
  resolveProviderTimeouts,
};
