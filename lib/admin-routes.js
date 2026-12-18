"use strict";

/**
 * lib/admin-routes.js - gateway-owned DB mutation routes.
 *
 * Scope: provider registry, model enable/disable and agent-to-model routing.
 * This module owns no socket, opens no polling loop, and loads no UI file.
 * Every route requires an admin API key or session (the gateway's own
 * auth, supplied as ctx.adminAuthorized). api.js mounts the module and
 * supplies auth, response and DB helpers through ctx, so there is one
 * implementation.
 */

const { isService, listServices, mapModel, unmapModel } = require("./service-mapping");
const connectorAdmin = require("./connectors/connector-admin");

function isRoutingRoute(url, method) {
  // Phase AV: connector admin routes are owned by
  // lib/connectors/connector-admin.js; this gate must know them or
  // api.js never mounts the module.
  if (connectorAdmin.isRoutingRoute(url, method)) return true;
  // Provider routes are NOT here: they live directly in api.js (Phase Y),
  // backed by provider/provider-admin/provider-admin.js. This file's old
  // provider blocks called ctx functions no caller ever supplied.
  if (url === "/api/admin/models" && (method === "GET" || method === "POST")) return true;
  if (url === "/api/admin/agents" && (method === "GET" || method === "POST")) {
    return true;
  }
  if (url.startsWith("/api/admin/agents/") && method === "DELETE") return true;
  // Phase AT: service groups (audio / video / image) — list, map, unmap.
  if (url === "/api/admin/services" && method === "GET") return true;
  if (url.startsWith("/api/admin/services/") && url.endsWith("/models") && (method === "POST" || method === "DELETE")) return true;
  return false;
}

async function readJson(ctx, req, res) {
  const body = await ctx.readBody(req);
  try {
    return { ok: true, value: JSON.parse(body) };
  } catch (_) {
    ctx.jsonResponse(res, 400, { error: "Invalid JSON" });
    return { ok: false };
  }
}

async function handle(ctx, req, res, url, method) {
  // Phase AV: connector admin routes live in
  // lib/connectors/connector-admin.js (same ctx contract). Checked
  // before the local routing gate because isRoutingRoute below does
  // not know connector paths. The module runs its own admin check
  // and returns true when it handled the route; the
  // onConnectorConnected / onConnectorDisconnected hooks come from
  // api.js through ctx.
  if (connectorAdmin.isRoutingRoute(url, method)) {
    return connectorAdmin.handle(ctx, req, res, url, method);
  }
  if (!isRoutingRoute(url, method)) return false;

  if (!ctx.adminAuthorized(req)) {
    // Phase AP: the gateway answers a non-admin with 403 + the fixed
    // admin-role-required reason, like every other admin route — the
    // old 401 named an ADMIN_TOKEN / panel session that no longer exist.
    ctx.jsonResponse(res, 403, { error: "forbidden", reason: "admin-role-required" });
    return true;
  }

  // ─── Agents: DB-first routing table ─────────────────────────
  if (url === "/api/admin/agents" && method === "GET") {
    const db = ctx.db;
    if (!db) {
      ctx.jsonResponse(res, 503, { error: "sqlite unavailable" });
      return true;
    }
    const rows = db.prepare(
      "SELECT id, name, role, model, alias, expertise, persona, enabled, priority, provider, updated_at FROM agents ORDER BY priority ASC, name ASC",
    ).all();
    ctx.jsonResponse(res, 200, { count: rows.length, agents: rows });
    return true;
  }

  if (url === "/api/admin/agents" && method === "POST") {
    const db = ctx.db;
    if (!db) {
      ctx.jsonResponse(res, 503, { error: "sqlite unavailable" });
      return true;
    }
    const parsed = await readJson(ctx, req, res);
    if (!parsed.ok) return true;
    const a = parsed.value;
    if (!a || !a.id) {
      ctx.jsonResponse(res, 400, { error: "id is required" });
      return true;
    }
    const existing = db.prepare(
      "SELECT name, role, model, provider, expertise, persona, enabled, priority FROM agents WHERE id = ?",
    ).get(a.id);
    // persona required only when CREATING — updates (model mapping,
    // enable/disable) may omit it and inherit the stored persona.
    if (!a.persona && !existing) {
      ctx.jsonResponse(res, 400, { error: "id and persona are required" });
      return true;
    }
    const now = Date.now();
    const nextProvider =
      a.provider !== undefined
        ? (a.provider || null)
        : (existing && existing.provider !== undefined ? existing.provider : null);
    db.prepare(`
      INSERT INTO agents (id, name, role, model, provider, expertise, persona, enabled, priority, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        role = excluded.role,
        model = excluded.model,
        provider = excluded.provider,
        expertise = excluded.expertise,
        persona = excluded.persona,
        enabled = excluded.enabled,
        priority = excluded.priority,
        updated_at = excluded.updated_at
    `).run(
      a.id,
      a.name || existing?.name || a.id,
      a.role || existing?.role || "general",
      a.model || existing?.model || "",
      nextProvider,
      a.expertise || existing?.expertise || "",
      a.persona || existing?.persona || "Agent",
      a.enabled === undefined
        ? (existing?.enabled === undefined ? 1 : existing.enabled)
        : a.enabled ? 1 : 0,
      a.priority || existing?.priority || 99,
      now,
    );
    await ctx.refreshAgents();
    ctx.jsonResponse(res, 200, { ok: true, id: a.id, totalAgents: ctx.agents.length });
    return true;
  }

  if (url.startsWith("/api/admin/agents/") && method === "DELETE") {
    const db = ctx.db;
    if (!db) {
      ctx.jsonResponse(res, 503, { error: "sqlite unavailable" });
      return true;
    }
    const id = decodeURIComponent(url.slice("/api/admin/agents/".length));
    db.prepare("DELETE FROM agents WHERE id = ?").run(id);
    await ctx.refreshAgents();
    ctx.jsonResponse(res, 200, { ok: true, id, totalAgents: ctx.agents.length });
    return true;
  }

  // ─── Providers: moved to provider/provider-admin/provider-admin.js ──
  // (Phase Y, gap #20). The provider actions — GET list, POST
  // save/test/sync/validate, DELETE — now live directly in api.js as
  // routes (Phase T style), backed by the provider-admin module. The old
  // blocks here called ctx.PROVIDER_CONFIG / ctx.providerSummary /
  // ctx.testProviderFromAdmin / ctx.syncProvidersFromAdmin /
  // ctx.saveProviderFromAdmin / ctx.deleteProviderFromAdmin /
  // ctx.persistProviderDisabled / ctx.normalizeProviderPriorities /
  // ctx.refreshFreeModels, which no thin-gateway caller ever supplied —
  // the 17-field ctx adapter is the wrong shape to wire, so the blocks
  // were dangling. The env-lock principle they carried (an env-disabled
  // provider stays off) lives on in the new module's save path, and the
  // toggle action itself is intentionally not implemented (out of scope
  // for #20 — see document/phase/PHASE-Y-PROVIDER-ADMIN.md).

  // ─── Models: per-model enable/disable ───────────────────────
  // Phase AW: the admin page needs the full model list (provider,
  // real name, api model, enabled) to toggle a model — /v1/models
  // is alias-only by design and never shows disabled models.
  if (url === "/api/admin/models" && method === "GET") {
    const db = ctx.db;
    if (!db) {
      ctx.jsonResponse(res, 503, { error: "sqlite unavailable" });
      return true;
    }
    const rows = db.prepare(
      "SELECT provider, name, api_model, type, priority, enabled FROM models ORDER BY provider ASC, name ASC",
    ).all();
    ctx.jsonResponse(res, 200, { ok: true, models: rows });
    return true;
  }

  if (url === "/api/admin/models" && method === "POST") {
    const db = ctx.db;
    if (!db) {
      ctx.jsonResponse(res, 503, { error: "sqlite unavailable" });
      return true;
    }
    const parsed = await readJson(ctx, req, res);
    if (!parsed.ok) return true;
    const b = parsed.value;
    if (!b || !b.provider || !b.name) {
      ctx.jsonResponse(res, 400, { error: "provider and name are required" });
      return true;
    }
    const r = db.prepare(
      "UPDATE models SET enabled = ? WHERE provider = ? AND name = ?",
    ).run(b.enabled ? 1 : 0, b.provider, b.name);
    if (r.changes === 0) {
      ctx.jsonResponse(res, 404, { error: "Model not found in DB" });
      return true;
    }
    if (b.enabled) ctx.DISABLED_MODELS.delete(b.provider + "::" + b.name);
    else ctx.DISABLED_MODELS.add(b.provider + "::" + b.name);
    // The served catalog is the runtime truth for chat and /v1/models.
    // Recompute it now so a toggle applies without a restart.
    const served = typeof ctx.refreshServed === "function" ? ctx.refreshServed() : null;
    ctx.log("INFO", "ADMIN_MODEL_TOGGLE", {
      provider: b.provider,
      name: b.name,
      enabled: !!b.enabled,
    });
    ctx.jsonResponse(res, 200, {
      ok: true,
      provider: b.provider,
      name: b.name,
      enabled: !!b.enabled,
      disabledCount: ctx.DISABLED_MODELS.size,
      servedModels: served ? served.length : undefined,
    });
    return true;
  }

  // ─── Services: which models serve which non-chat service ────
  // Phase AT (lib/service-mapping.js). GET lists every service with
  // its mapped models; POST maps a model (admin row — the boot sync
  // never removes it); DELETE unmaps it (a seed row whose evidence
  // still holds returns on the next sync). All three are admin-only
  // (the check above already ran).
  if (url === "/api/admin/services" && method === "GET") {
    const db = ctx.db;
    if (!db) {
      ctx.jsonResponse(res, 503, { error: "sqlite unavailable" });
      return true;
    }
    ctx.jsonResponse(res, 200, { ok: true, services: listServices(db) });
    return true;
  }

  if (url.startsWith("/api/admin/services/") && url.endsWith("/models") && (method === "POST" || method === "DELETE")) {
    const db = ctx.db;
    if (!db) {
      ctx.jsonResponse(res, 503, { error: "sqlite unavailable" });
      return true;
    }
    const service = decodeURIComponent(url.slice("/api/admin/services/".length, -"/models".length));
    if (!isService(service)) {
      ctx.jsonResponse(res, 404, { error: "unknown-service", reason: "no service named " + service });
      return true;
    }
    const parsed = await readJson(ctx, req, res);
    if (!parsed.ok) return true;
    const b = parsed.value;
    if (!b || !b.provider || !b.model) {
      ctx.jsonResponse(res, 400, { error: "provider and model are required" });
      return true;
    }
    if (method === "POST") {
      const r = mapModel(db, service, b.provider, b.model);
      if (!r.ok) {
        ctx.jsonResponse(res, r.reason === "model-not-served" ? 404 : 400, { error: r.reason });
        return true;
      }
      ctx.log("INFO", "ADMIN_SERVICE_MAP", { service, provider: b.provider, model: b.model });
      ctx.jsonResponse(res, 200, { ok: true, service: r.service, provider: r.provider, model: r.model, source: r.source, created: r.created });
      return true;
    }
    const r = unmapModel(db, service, b.provider, b.model);
    if (!r.ok) {
      ctx.jsonResponse(res, 404, { error: r.reason });
      return true;
    }
    ctx.log("INFO", "ADMIN_SERVICE_UNMAP", { service, provider: b.provider, model: b.model });
    ctx.jsonResponse(res, 200, { ok: true, service: r.service, provider: r.provider, model: r.model, deleted: r.deleted });
    return true;
  }

  return false;
}

module.exports = { handle, isRoutingRoute };
