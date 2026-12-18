"use strict";
// admin-api.js — the one client for every gateway data and admin route.
//
// The HTML page is request/CRUD/view only: every path, header, sample and
// streaming detail lives here. Works in the browser (window.ZCAdmin) and in
// Node (require) for tests.
(function (root) {
  const DEFAULT_TIMEOUT = 15000;
  const state = {
    baseUrl: "",
    token: "",
    authMode: "x-api-key",
    timeout: DEFAULT_TIMEOUT,
    fetchImpl: null,
  };

  function fetchImpl() {
    if (state.fetchImpl) return state.fetchImpl;
    if (typeof fetch === "function") return fetch;
    return null;
  }

  function normalizeMode(mode) {
    const m = String(mode || "").trim().toLowerCase();
    if (!m || m === "none" || m === "no auth (local dev only)") return "none";
    if (m === "x-admin-token") return "x-admin-token";
    if (m === "x-api-key") return "x-api-key";
    if (m.includes("bearer") || m.includes("authorization")) return "bearer";
    return "x-api-key";
  }

  function authHeaders() {
    const h = { accept: "application/json" };
    if (!state.token) return h;
    const mode = normalizeMode(state.authMode);
    if (mode === "x-admin-token") h["x-admin-token"] = state.token;
    else if (mode === "bearer") h.Authorization = "Bearer " + state.token;
    else if (mode === "x-api-key") h["x-api-key"] = state.token;
    return h;
  }

  function resolveUrl(path, baseOverride) {
    const raw = String(path || "");
    if (/^https?:\/\//i.test(raw)) return raw;
    const base = String(baseOverride || state.baseUrl || "").replace(/\/$/, "");
    const suffix = raw.startsWith("/") ? raw : "/" + raw;
    return base + suffix;
  }

  function makeSignal(timeout) {
    const ms = Number(timeout || state.timeout) || DEFAULT_TIMEOUT;
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      return AbortSignal.timeout(ms);
    }
    if (typeof AbortController !== "undefined") {
      const c = new AbortController();
      setTimeout(() => c.abort(), ms);
      return c.signal;
    }
    return undefined;
  }

  async function request(path, options) {
    const opt = Object.assign({ method: "GET" }, options || {});
    const headers = Object.assign({}, authHeaders(), opt.headers || {});
    let body = opt.body;
    if (body !== undefined && body !== null && typeof body !== "string") {
      if (!headers["Content-Type"] && !headers["content-type"]) headers["Content-Type"] = "application/json";
      body = JSON.stringify(body);
    } else if (body !== undefined && body !== null && typeof body === "string" && body && !headers["Content-Type"] && !headers["content-type"]) {
      headers["Content-Type"] = "application/json";
    }
    const impl = fetchImpl();
    if (!impl) throw new Error("admin-api: fetch unavailable");
    const url = resolveUrl(path, opt.baseUrl);
    const res = await impl(url, {
      method: opt.method || "GET",
      headers,
      body: body === undefined || body === null || body === "" ? undefined : body,
      signal: opt.signal || makeSignal(opt.timeout),
    });
    const text = await res.text();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch (_) { parsed = null; }
    return { ok: !!res.ok, status: res.status, body: parsed, text };
  }

  async function call(path, options) {
    const out = await request(path, options);
    if (!out.ok) {
      const errBody = out.body && typeof out.body === "object" ? out.body : null;
      const message =
        (errBody && errBody.error && (errBody.error.message || (typeof errBody.error === "string" ? errBody.error : ""))) ||
        (errBody && errBody.message) ||
        ("HTTP " + out.status);
      const err = new Error(message);
      err.status = out.status;
      err.body = out.body;
      throw err;
    }
    if (out.body !== null) return out.body;
    return out.text ? { raw: out.text } : out.body;
  }

  function post(path, body) {
    return call(path, { method: "POST", body: body === undefined ? {} : body });
  }

  function system() { return call("/api/system"); }
  function routes() { return call("/"); }
  function health() { return request("/health"); }
  function healthTest(baseOverride) {
    return request("/health", { baseUrl: baseOverride || state.baseUrl });
  }
  async function login(email, password) {
    const body = await call("/api/auth/login", {
      method: "POST",
      body: { email: email, password: password },
    });
    if (body && body.token) state.token = body.token;
    return body;
  }
  function memory(project) {
    return call("/api/memory?project=" + encodeURIComponent(project || ""));
  }
  function sessions() { return call("/api/sessions"); }
  function stats() { return call("/api/admin/stats"); }
  function mcpConfig() { return call("/api/config/mcp"); }
  function eventsUrl() {
    const base = String(state.baseUrl || "").replace(/^http/, "ws").replace(/\/$/, "");
    const query = state.token ? "?token=" + encodeURIComponent(state.token) : "";
    return base + "/api/events" + query;
  }
  function chatBaseUrl(baseOverride) {
    const base = String(baseOverride || state.baseUrl || "").replace(/\/$/, "");
    return base + "/v1";
  }
  function isInferenceRoute(path) {
    return /^\/v1\//.test(String(path || ""));
  }

  async function consoleRequest(options) {
    const opt = options || {};
    const method = String(opt.method || "GET").toUpperCase();
    const path = String(opt.path || "");
    const headers = Object.assign({}, authHeaders(), opt.headers || {});
    const body = opt.body === undefined ? "" : opt.body;
    if (body && !headers["content-type"] && !headers["Content-Type"]) headers["content-type"] = "application/json";
    const impl = fetchImpl();
    if (!impl) throw new Error("admin-api: fetch unavailable");
    const url = resolveUrl(path);
    const started = typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
    const res = await impl(url, {
      method: method,
      headers: headers,
      body: body || undefined,
      signal: opt.signal || makeSignal(opt.timeout),
    });
    const requestId = res.headers.get("x-request-id");
    const errorCode = res.headers.get("x-error-code");
    const contentType = res.headers.get("content-type") || "";
    const isEventStream = contentType.includes("text/event-stream");
    let text = "";
    if (isEventStream && res.body && res.body.getReader) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        text += decoder.decode(part.value, { stream: true });
        if (typeof opt.onChunk === "function") opt.onChunk(text);
      }
      text += decoder.decode();
    } else {
      text = await res.text();
    }
    const elapsed = (typeof performance !== "undefined" && performance.now ? performance.now() : Date.now()) - started;
    let parsed;
    try { parsed = isEventStream ? text : JSON.parse(text); } catch (_) { parsed = text; }
    return { ok: !!res.ok, status: res.status, requestId: requestId, errorCode: errorCode, contentType: contentType, isEventStream: isEventStream, text: text, parsed: parsed, elapsed: elapsed };
  }

  async function streamChat(payload, options) {
    const opt = options || {};
    const base = String(opt.base || chatBaseUrl()).replace(/\/$/, "");
    const url = base + "/chat/completions";
    const headers = Object.assign({}, authHeaders(), { "Content-Type": "application/json" }, opt.headers || {});
    const impl = fetchImpl();
    if (!impl) throw new Error("admin-api: fetch unavailable");
    const res = await impl(url, {
      method: "POST",
      headers: headers,
      body: JSON.stringify(payload || {}),
      signal: opt.signal || makeSignal(opt.timeout),
    });
    const requestId = res.headers.get("x-request-id");
    if (!res.ok) {
      const raw = await res.text();
      let data;
      try { data = JSON.parse(raw); } catch (_) { data = { raw: raw }; }
      const detail = (data && data.error && data.error.message) || (data && data.message) || String(raw).slice(0, 500);
      const err = new Error("HTTP " + res.status + ": " + detail);
      err.status = res.status;
      throw err;
    }
    let tokens = null;
    let reasoningTokens = null;
    let content = "";
    if (payload && payload.stream) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let pending = "";
      while (true) {
        const part = await reader.read();
        pending += decoder.decode(part.value || new Uint8Array(), { stream: !part.done });
        const events = pending.split(/\n\n/);
        pending = events.pop() || "";
        for (const event of events) {
          const line = event.split(/\r?\n/).find((x) => x.startsWith("data:"));
          if (!line) continue;
          const raw = line.slice(5).trim();
          if (!raw || raw === "[DONE]") continue;
          let chunk;
          try { chunk = JSON.parse(raw); } catch (_) { continue; }
          const delta = (chunk.choices && chunk.choices[0] && chunk.choices[0].delta) || {};
          content += delta.content || "";
          if (chunk.usage && chunk.usage.total_tokens) tokens = chunk.usage.total_tokens;
          const rt = chunk.usage && chunk.usage.completion_tokens_details && chunk.usage.completion_tokens_details.reasoning_tokens;
          if (Number.isInteger(rt)) reasoningTokens = rt;
          if (typeof opt.onDelta === "function") opt.onDelta(content, chunk);
        }
        if (part.done) break;
      }
    } else {
      const data = await res.json();
      const message = data.choices && data.choices[0] && data.choices[0].message;
      if (!message) throw new Error("Response did not contain choices[0].message");
      content = typeof message.content === "string" ? message.content : "";
      tokens = (data.usage && data.usage.total_tokens) || null;
      const rt = data.usage && data.usage.completion_tokens_details && data.usage.completion_tokens_details.reasoning_tokens;
      reasoningTokens = Number.isInteger(rt) ? rt : null;
    }
    if (!content) throw new Error("Response contained no assistant content");
    return { status: res.status, content: content, tokens: tokens, reasoningTokens: reasoningTokens, requestId: requestId };
  }

  function expandRoute(route, context) {
    const ctx = context || {};
    const path = String(route && route.path || "");
    if (!path.includes(":id")) return [route];
    if (path.startsWith("/api/admin/providers/")) {
      return (ctx.providers || []).map((p) =>
        Object.assign({}, route, { path: path.replace(":id", encodeURIComponent(p.id)) })
      );
    }
    if (path.startsWith("/api/admin/users/")) {
      return (ctx.users || []).map((u) =>
        Object.assign({}, route, { path: path.replace(":id", encodeURIComponent(u.id)) })
      );
    }
    return [route];
  }

  function routeSample(path, method, vars) {
    const v = vars || {};
    const m = String(method || "GET").toUpperCase();
    if (m !== "POST" && m !== "PATCH") return null;
    const p = String(path || "");
    if (p.endsWith("/chat/completions")) {
      return { model: v.selectedModel || "", messages: [{ role: "user", content: "Say ready." }], max_tokens: 256 };
    }
    if (p.endsWith("/embeddings")) return { model: v.embeddingModel || v.selectedModel || "", input: "Text to embed" };
    if (p.endsWith("/audio/transcriptions")) return { model: v.selectedModel || "" };
    if (p.includes("/auth/register")) return { name: "", credential: "" };
    if (p.includes("/auth/verify")) return { api_key: "" };
    if (p.endsWith("/admin/users")) return { name: "", role: "user" };
    if (p === "/api/admin/providers") return { action: "save", id: "", type: "openai", baseUrl: "" };
    if (p === "/api/admin/models") return { provider: "", name: v.selectedModel || "", enabled: true };
    if (p.includes("/connectors/") && p.endsWith("/call")) return { userId: "", action: "", params: {} };
    if (p.includes("/admin/services/") && p.endsWith("/models")) return { provider: "", model: "" };
    if (p.includes("/admin/providers/")) return { notes: "Updated from the console" };
    return null;
  }

  function providerUdsExample(base) {
    const b = String(base || "").replace(/\/$/, "");
    return [
      "# Register any UDS provider through the admin API (stored in SQLite)",
      "curl -X POST " + b + "/api/admin/providers -H 'content-type: application/json' -d '{\"action\":\"save\",\"id\":\"local-uds\",\"name\":\"Local UDS\",\"type\":\"openai\",\"baseUrl\":\"http://localhost\",\"socketPath\":\"/run/provider/provider.sock\",\"enabled\":true}'",
      "curl -X POST " + b + "/api/admin/providers -H 'content-type: application/json' -d '{\"action\":\"sync\",\"id\":\"local-uds\"}'",
    ].join("\n");
  }

  function transportExample(key, target, model) {
    const t = String(target || "").replace(/\/$/, "");
    const m = String(model || "");
    const chat = JSON.stringify({ model: m, messages: [{ role: "user", content: "Say ready." }], max_tokens: 32 });
    if (key === "python") {
      return `from openai import OpenAI\nclient = OpenAI(base_url="${t}/v1", api_key="local")\n\nr = client.chat.completions.create(model="${m}", messages=[{"role":"user","content":"Say ready."}], max_tokens=32)\nprint(r.choices[0].message.content)`;
    }
    if (key === "php") {
      return `<?php\n$base = '${t}/v1/chat/completions';\n$payload = ['model'=>'${m}','messages'=>[['role'=>'user','content'=>'Say ready.']],'max_tokens'=>256];\n$ch = curl_init($base);\ncurl_setopt_array($ch, [CURLOPT_POST=>true, CURLOPT_RETURNTRANSFER=>true, CURLOPT_HTTPHEADER=>['Content-Type: application/json'], CURLOPT_POSTFIELDS=>json_encode($payload)]);\necho curl_exec($ch);\ncurl_close($ch);`;
    }
    if (key === "typescript") {
      return `import { generateText } from 'ai';\nimport { createOpenAICompatible } from '@ai-sdk/openai-compatible';\n\nconst gateway = createOpenAICompatible({name:'gateway', baseURL:'${t}/v1', apiKey:'local'});\nconst result = await generateText({model:gateway('${m}'), prompt:'Say ready.'});\nconsole.log(result.text);`;
    }
    if (key === "uds-curl") {
      return `curl --unix-socket '${t}' http://localhost/v1/models\ncurl --unix-socket '${t}' http://localhost/v1/chat/completions -H 'content-type: application/json' -d '${chat}'`;
    }
    if (key === "uds-python") {
      return `import httpx\nfrom openai import OpenAI\n\nhttp = httpx.Client(transport=httpx.HTTPTransport(uds='${t}'))\nclient = OpenAI(base_url='http://localhost/v1', api_key='local', http_client=http)\nprint(client.chat.completions.create(model='${m}', messages=[{'role':'user','content':'Say ready.'}], max_tokens=32).choices[0].message.content)`;
    }
    if (key === "uds-php") {
      return `<?php\n$ch = curl_init('http://localhost/v1/chat/completions');\ncurl_setopt_array($ch, [CURLOPT_UNIX_SOCKET_PATH=>'${t}', CURLOPT_POST=>true, CURLOPT_RETURNTRANSFER=>true, CURLOPT_HTTPHEADER=>['Content-Type: application/json'], CURLOPT_POSTFIELDS=>json_encode(['model'=>'${m}','messages'=>[['role'=>'user','content'=>'Say ready.']],'max_tokens'=>256])]);\necho curl_exec($ch);\ncurl_close($ch);`;
    }
    if (key === "uds-typescript") {
      return `// Unix socket clients need a UDS-capable dispatcher (not the standard fetch).\n// Socket: ${t}\nconst endpoint = '${t}';`;
    }
    return `curl -fsS ${t}/v1/models\ncurl -fsS ${t}/v1/chat/completions -H 'content-type: application/json' -d '${chat}'`;
  }

  const providers = {
    list() { return call("/api/admin/providers"); },
    save(payload) { return post("/api/admin/providers", Object.assign({ action: "save" }, payload || {})); },
    test(arg) {
      const body = typeof arg === "string" ? { action: "test", id: arg } : Object.assign({ action: "test" }, arg || {});
      return post("/api/admin/providers", body);
    },
    sync(id) { return post("/api/admin/providers", id ? { action: "sync", id: id } : { action: "sync" }); },
    remove(id) { return call("/api/admin/providers/" + encodeURIComponent(id), { method: "DELETE" }); },
    toggle(id, enabled) { return post("/api/admin/providers", { action: "save", id: id, enabled: !!enabled }); },
    validate(payload) { return post("/api/admin/providers", Object.assign({ action: "validate" }, payload || {})); },
    setDefault(id) { return post("/api/admin/providers", { action: "set-default", id: id || "" }); },
    models() { return call("/api/admin/provider-models"); },
  };

  const models = {
    list() { return call("/api/admin/models"); },
    toggle(provider, name, enabled) { return post("/api/admin/models", { provider: provider, name: name, enabled: !!enabled }); },
    test(provider, model) { return post("/api/admin/models/test", { provider: provider, model: model }); },
    providerModels() { return call("/api/admin/provider-models"); },
  };

  const runtime = {
    list() { return call("/api/admin/runtime"); },
  };

  const users = {
    list() { return call("/api/admin/users"); },
    create(body) { return post("/api/admin/users", body || {}); },
    update(id, body) { return call("/api/admin/users/" + encodeURIComponent(id), { method: "PUT", body: body || {} }); },
    remove(id) { return call("/api/admin/users/" + encodeURIComponent(id), { method: "DELETE" }); },
  };

  const agents = {
    list() { return call("/api/admin/agents"); },
    save(body) { return post("/api/admin/agents", body || {}); },
    remove(id) { return call("/api/admin/agents/" + encodeURIComponent(id), { method: "DELETE" }); },
    status() { return call("/api/admin/agents-status"); },
  };

  const services = {
    list() { return call("/api/admin/services"); },
    map(service, provider, model) {
      return post("/api/admin/services/" + encodeURIComponent(service) + "/models", { provider: provider, model: model });
    },
    unmap(service, provider, model) {
      return call("/api/admin/services/" + encodeURIComponent(service) + "/models", {
        method: "DELETE",
        body: { provider: provider, model: model },
      });
    },
  };

  const connectors = {
    list() { return call("/api/admin/connectors"); },
    usage() { return call("/api/admin/connector-usage"); },
    connect(name, credentials) {
      return post("/api/admin/connectors/" + encodeURIComponent(name) + "/connect", { credentials: credentials || {} });
    },
    disconnect(name) {
      return call("/api/admin/connectors/" + encodeURIComponent(name) + "/disconnect", { method: "DELETE" });
    },
  };

  const conversations = {
    sessions() { return call("/api/admin/sessions"); },
    list() { return call("/api/admin/sessions"); },
    get(id) { return call("/api/admin/conversations/" + encodeURIComponent(id)); },
    remove(id) { return call("/api/admin/conversations/" + encodeURIComponent(id), { method: "DELETE" }); },
  };

  const api = {
    configure(opts) {
      const o = opts || {};
      if (o.baseUrl !== undefined) state.baseUrl = String(o.baseUrl || "");
      if (o.token !== undefined) state.token = String(o.token || "");
      if (o.authMode !== undefined) state.authMode = normalizeMode(o.authMode);
      if (o.timeout !== undefined) state.timeout = Number(o.timeout) || DEFAULT_TIMEOUT;
      if (o.fetch) state.fetchImpl = o.fetch;
      return api;
    },
    getConfig() {
      return { baseUrl: state.baseUrl, token: state.token, authMode: state.authMode, timeout: state.timeout };
    },
    setToken(token) { state.token = token || ""; return api; },
    request: request,
    call: call,
    system: system,
    routes: routes,
    health: health,
    healthTest: healthTest,
    login: login,
    memory: memory,
    sessions: sessions,
    stats: stats,
    mcpConfig: mcpConfig,
    consoleRequest: consoleRequest,
    streamChat: streamChat,
    eventsUrl: eventsUrl,
    chatBaseUrl: chatBaseUrl,
    isInferenceRoute: isInferenceRoute,
    expandRoute: expandRoute,
    routeSample: routeSample,
    providerUdsExample: providerUdsExample,
    transportExample: transportExample,
    providers: providers,
    models: models,
    runtime: runtime,
    users: users,
    agents: agents,
    services: services,
    connectors: connectors,
    conversations: conversations,
  };

  if (typeof module === "object" && module.exports) module.exports = api;
  else root.ZCAdmin = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
