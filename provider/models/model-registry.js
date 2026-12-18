// Model component: registry, resolution, capabilities. No hardcoded provider
// or model names; the caller supplies the served list and the DB handle.
"use strict";

const { isModelMapped } = require("../../lib/service-mapping");

function resolveModel({ served, preferred, envModel }) {
  const live = new Set(Array.isArray(served) ? served.filter(Boolean) : []);
  const want = String(preferred || "").trim();
  if (want && live.has(want)) return { ok: true, model: want };
  const env = String(envModel || "").trim();
  if (env && live.has(env)) return { ok: true, model: env };
  return { ok: false, reason: "model-not-found" };
}

function resolveUtilityModel({ served, envModel }) {
  const live = Array.isArray(served) ? served.filter(Boolean) : [];
  const env = String(envModel || "").trim();
  if (env && live.includes(env)) return { ok: true, model: env };
  return { ok: false, reason: "model-not-found" };
}

const MODE_COLUMNS = {
  tools: "supports_tools",
  media: "supports_media",
  stream: "supports_stream",
};

function supportsCapability({ db, providerId, modelName, mode }) {
  const col = MODE_COLUMNS[mode];
  if (!db || !col) return false;
  try {
    const row = db
      .prepare(
        "SELECT " + col + " FROM models WHERE provider = ? AND (name = ? OR api_model = ?) LIMIT 1"
      )
      .get(providerId, modelName, modelName);
    if (!row) return false;
    const v = row[col];
    if (v === null || v === undefined) return false;
    return v === 1 || v === true || v === "1";
  } catch (_) {
    return false;
  }
}

function capabilitiesFor({ base, db, providerId, modelName }) {
  const b = base && typeof base === "object" ? base : {};
  // Phase AT: media is the service mapping — a model may receive
  // image/audio parts only when it is mapped to the "image" service
  // (lib/service-mapping.js). The supports_media flag feeds that
  // mapping at boot; it is not a second gate here.
  return {
    tools: b.tools !== false && supportsCapability({ db, providerId, modelName, mode: "tools" }),
    media: b.media === true && isModelMapped(db, "image", providerId, modelName),
    stream: b.stream !== false && supportsCapability({ db, providerId, modelName, mode: "stream" }),
  };
}

module.exports = { resolveModel, resolveUtilityModel, supportsCapability, capabilitiesFor };
