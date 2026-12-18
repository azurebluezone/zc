// Model masking: the agent sees an alias, never a provider/model name.
// Resolution is server-side only, fail-closed. No fallback, no list[0].
"use strict";

function fail(message) {
  throw new Error("model-mask: " + message);
}

function assertUniqueAliases(personas) {
  const seen = new Map();
  for (const p of personas) {
    if (!p || !p.modelId) fail("persona without alias (modelId): " + (p && p.id));
    if (seen.has(p.modelId)) {
      fail("duplicate alias: " + p.modelId + " (" + seen.get(p.modelId) + ", " + p.id + ")");
    }
    seen.set(p.modelId, p.id);
  }
  return true;
}

function resolveAlias({ db, alias }) {
  if (!db) throw new Error("model-mask: no db handle");
  if (!alias) return { ok: false, reason: "no-alias" };
  const agent = db.prepare("SELECT model FROM agents WHERE alias = ?").get(alias);
  if (!agent || !agent.model) return { ok: false, reason: "unknown-alias" };
  const rows = db
    .prepare("SELECT provider, api_model FROM models WHERE name = ?")
    .all(agent.model);
  if (rows.length === 0) return { ok: false, reason: "model-not-seeded" };
  if (rows.length > 1) return { ok: false, reason: "ambiguous-model" };
  return { ok: true, provider: rows[0].provider, name: agent.model, apiModel: rows[0].api_model };
}

function checkLeak(text, realNames) {
  const found = [];
  const lower = String(text || "").toLowerCase();
  for (const name of realNames || []) {
    if (name && lower.includes(String(name).toLowerCase())) found.push(name);
  }
  return found.length === 0 ? { ok: true } : { ok: false, leaked: found };
}

// Replace every real model name in the text with its client-visible alias
// (or "[model]" when no alias is known). A model answer is never sent
// verbatim — a real name in it is a leak (gap: M5). realToAlias maps each
// real name to its alias (or a falsy value for "[model]").
function stripRealNames(text, realToAlias) {
  let out = String(text || "");
  const map = realToAlias || {};
  for (const real of Object.keys(map)) {
    if (!real) continue;
    const alias = map[real] || "[model]";
    const esc = String(real).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(esc, "gi"), alias);
  }
  return out;
}

module.exports = { assertUniqueAliases, resolveAlias, checkLeak, stripRealNames };
