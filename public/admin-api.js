"use strict";
// admin-api.js — the one client for every admin data route.
//
// The HTML pages are API routers only: they never own data or schema.
// Every admin action goes through ZCAdmin, so replacing or removing a
// page cannot break the gateway. Works in the browser (window.ZCAdmin)
// and in Node (require) for tests.
(function (root) {
  const state = { baseUrl: "", token: "", fetchImpl: null };

  function fetchImpl() {
    if (state.fetchImpl) return state.fetchImpl;
    if (typeof fetch === "function") return fetch;
    return null;
  }

  async function request(path, options) {
    const opt = Object.assign({ method: "GET" }, options || {});
    const headers = Object.assign({}, opt.headers || {});
    if (opt.body !== undefined && typeof opt.body !== "string") {
      headers["Content-Type"] = "application/json";
      opt.body = JSON.stringify(opt.body);
    }
    if (state.token) headers.Authorization = "Bearer " + state.token;
    opt.headers = headers;
    const impl = fetchImpl();
    if (!impl) throw new Error("admin-api: fetch unavailable");
    const res = await impl((state.baseUrl || "") + path, opt);
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch (_) { /* non-JSON error page */ }
    return { ok: res.ok, status: res.status, body: body, text: text };
  }

  const api = {
    configure(opts) {
      const o = opts || {};
      if (o.baseUrl !== undefined) state.baseUrl = String(o.baseUrl);
      if (o.token !== undefined) state.token = String(o.token);
      if (o.fetch) state.fetchImpl = o.fetch;
      return api;
    },
    setToken(token) { state.token = token || ""; return api; },
    request: request,
    health() { return request("/health"); },
    async login(email, password) {
      const out = await request("/api/auth/login", { method: "POST", body: { email: email, password: password } });
      if (out.body && out.body.token) state.token = out.body.token;
      return out;
    },
    models: {
      list() { return request("/api/admin/models"); },
      toggle(provider, name, enabled) {
        return request("/api/admin/models", { method: "POST", body: { provider: provider, name: name, enabled: !!enabled } });
      },
      enable(provider, name) { return api.models.toggle(provider, name, true); },
      disable(provider, name) { return api.models.toggle(provider, name, false); },
    },
    providers: {
      list() { return request("/api/admin/providers"); },
      save(payload) { return request("/api/admin/providers", { method: "POST", body: Object.assign({ action: "save" }, payload || {}) }); },
      test(payload) { return request("/api/admin/providers", { method: "POST", body: Object.assign({ action: "test" }, payload || {}) }); },
      sync() { return request("/api/admin/providers", { method: "POST", body: { action: "sync" } }); },
    },
    agents: {
      status() { return request("/api/admin/agents-status"); },
    },
    system() { return request("/api/system"); },
  };

  if (typeof module === "object" && module.exports) module.exports = api;
  else root.ZCAdmin = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
