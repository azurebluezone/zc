// Provider fallback + health ledger + rate-limit state
// (P1 gaps #14 resolveAllProviders, #15 findNextProvider, #21 health +
// rate-limit, #77/#78 rate-limit endpoints, #127 admin rate-limits view).
//
// The ledger is in-memory (per process); the DB holds the provider/model
// rows, this module holds their LIVE health. Fail-closed: an unknown
// provider is "unknown" (not up, not down) and IS tried; a failed one
// cools down and is skipped until the cooldown passes; a rate-limited
// one (429) is skipped until its limit passes. The clock is injected,
// so tests run with a fake clock. Zero dependencies, no require in core.
"use strict";

const DEFAULT_COOLDOWN_MS = 60 * 1000;
const DEFAULT_RATE_LIMIT_MS = 60 * 1000;

/**
 * All providers that serve one model, in priority order.
 * @param {Array} rows  DB rows {provider, name, api_model|apiModel, priority}
 * @returns {Array} [{provider, name, apiModel, priority}] sorted by priority
 * (stable: ties keep DB order).
 */
function resolveAllProviders(rows) {
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r) => r && typeof r.provider === "string" && r.provider)
    .map((r) => ({
      provider: r.provider,
      name: r.name,
      apiModel: r.api_model || r.apiModel || r.name,
      priority: Number.isFinite(r.priority) ? r.priority : 99,
    }))
    .sort((a, b) => a.priority - b.priority);
}

/**
 * @param {object} opts
 * @param {Function} [opts.now]        () -> ms, default Date.now
 * @param {number} [opts.cooldownMs]   down-cooldown after a failure, default 60s
 */
function createProviderHealth(opts) {
  const options = opts || {};
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const cooldownMs =
    Number.isInteger(options.cooldownMs) && options.cooldownMs > 0
      ? options.cooldownMs
      : DEFAULT_COOLDOWN_MS;
  const ledger = new Map(); // providerId -> {state, failures, lastError, lastOkAt, lastFailAt, cooldownUntil}
  const limits = new Map(); // providerId -> {limitedUntil}

  function isHealthy(providerId) {
    const entry = ledger.get(providerId);
    if (!entry) return true; // unknown: try it
    if (entry.state === "up") return true;
    if (entry.state === "down") return now() >= entry.cooldownUntil;
    return true;
  }

  function isRateLimited(providerId) {
    const entry = limits.get(providerId);
    if (!entry) return false;
    return now() < entry.limitedUntil;
  }

  // The next provider to try: first candidate not tried yet, healthy,
  // and not rate-limited. Returns null when there is none.
  function findNextProvider(candidates, tried) {
    const triedSet =
      tried instanceof Set ? tried : new Set(Array.isArray(tried) ? tried : []);
    for (const c of candidates || []) {
      if (!c || triedSet.has(c.provider)) continue;
      if (!isHealthy(c.provider)) continue;
      if (isRateLimited(c.provider)) continue;
      return c;
    }
    return null;
  }

  function markSuccess(providerId) {
    if (typeof providerId !== "string" || !providerId) return;
    const prev = ledger.get(providerId);
    ledger.set(providerId, {
      state: "up",
      failures: 0,
      lastError: null,
      lastOkAt: now(),
      lastFailAt: prev ? prev.lastFailAt : null,
      cooldownUntil: 0,
    });
  }

  function markFailure(providerId, error) {
    if (typeof providerId !== "string" || !providerId) return;
    const prev = ledger.get(providerId);
    ledger.set(providerId, {
      state: "down",
      failures: (prev ? prev.failures : 0) + 1,
      lastError: error === undefined || error === null ? "provider-failed" : String(error),
      lastOkAt: prev ? prev.lastOkAt : null,
      lastFailAt: now(),
      cooldownUntil: now() + cooldownMs,
    });
  }

  function getHealth(providerId) {
    const entry = ledger.get(providerId);
    if (!entry) {
      return {
        state: "unknown",
        failures: 0,
        lastError: null,
        lastOkAt: null,
        lastFailAt: null,
        cooldownUntil: 0,
      };
    }
    return {
      state: entry.state,
      failures: entry.failures,
      lastError: entry.lastError,
      lastOkAt: entry.lastOkAt,
      lastFailAt: entry.lastFailAt,
      cooldownUntil: entry.cooldownUntil,
    };
  }

  function healthReport() {
    const providers = {};
    for (const id of ledger.keys()) providers[id] = getHealth(id);
    return { at: now(), providers };
  }

  // The public form of the report: the same shape, but without lastError.
  // The error text comes from the provider and can hold a model name, a
  // URL or a path, so it never leaves the server (gap: H3). Admins use
  // healthReport() (full form); /health and /api/rate-limit use this.
  function publicHealthReport() {
    const report = healthReport();
    const providers = {};
    for (const id of Object.keys(report.providers)) {
      const p = report.providers[id];
      providers[id] = {
        state: p.state,
        failures: p.failures,
        lastOkAt: p.lastOkAt,
        lastFailAt: p.lastFailAt,
        cooldownUntil: p.cooldownUntil,
      };
    }
    return { at: report.at, providers };
  }

  function setRateLimited(providerId, retryAfterMs) {
    if (typeof providerId !== "string" || !providerId) return;
    const wait =
      Number.isInteger(retryAfterMs) && retryAfterMs > 0
        ? retryAfterMs
        : DEFAULT_RATE_LIMIT_MS;
    limits.set(providerId, { limitedUntil: now() + wait });
  }

  function getRateLimitState(providerId) {
    const entry = limits.get(providerId);
    if (!entry) return { limited: false, retryAfterMs: 0 };
    const remaining = entry.limitedUntil - now();
    if (remaining <= 0) return { limited: false, retryAfterMs: 0 };
    return { limited: true, retryAfterMs: remaining };
  }

  // Old name for the same check (api.js gap #21 listed both).
  function checkRateLimit(providerId) {
    return getRateLimitState(providerId);
  }

  function clearRateLimit(providerId) {
    limits.delete(providerId);
  }

  function resetRateLimits() {
    limits.clear();
  }

  function rateLimitReport() {
    const out = {};
    for (const id of limits.keys()) out[id] = getRateLimitState(id);
    return out;
  }

  return {
    resolveAllProviders,
    findNextProvider,
    markSuccess,
    markFailure,
    isHealthy,
    getHealth,
    healthReport,
    publicHealthReport,
    setRateLimited,
    isRateLimited,
    getRateLimitState,
    checkRateLimit,
    clearRateLimit,
    resetRateLimits,
    rateLimitReport,
  };
}

module.exports = {
  DEFAULT_COOLDOWN_MS,
  DEFAULT_RATE_LIMIT_MS,
  resolveAllProviders,
  createProviderHealth,
};
