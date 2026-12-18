"use strict";
// ─── provider/index.js ────────────────────────────────────────────────
// Provider registry + single entry point for the API server.
//
// ARCHITECTURE
//   ┌────────────┐   provider-native    ┌──────────────┐   OpenAI shape   ┌──────────┐
//   │ api.js     │ ───────────────────▶ │ provider/*   │ ───────────────▶ │normalizer│
//   │ (agents,   │   chat/chatStream    │ (per-official │                  │→ api.js  │
//   │  tools,    │ ◀─────────────────── │  doc dialect) │                  │          │
//   │  routes)   │   normalized result  └──────────────┘                  └──────────┘
//   └────────────┘
//
// Rules enforced here (per project brief):
//   1. NO hardcoded model names anywhere — capabilities come from the DB.
//   2. NO local/cloud distinction — a provider is a response source, full stop.
//   3. Models are looked up DIRECTLY in the DB, never from an in-memory copy.
//   4. Each adapter implements its own official dialect; api.js never branches
//      on provider type.
//
// Capabilities (supports_tools / supports_stream) are read from the
// `models` table so adding a model never requires a code change.
// Media is different: it is the "image" service mapping
// (lib/service-mapping.js), fed by the supports_media evidence at boot.

const openai = require("./openai");
const groq = require("./groq");
const gemini = require("./gemini");
const ollama = require("./ollama");
const opencode = require("./opencode");
const llamacpp = require("./llamacpp");
const defaults = require("./defaults");
const custom = require("./custom");
const { isModelMapped } = require("../lib/service-mapping");
const validator = require("./validator");
const capabilities = require("./capabilities");
const zclog = require("../lib/zc-log");
const secretStore = require("../lib/secret-store");

// Adapter keyed by WIRE dialect — not by vendor marketing name.
// `openai` covers OpenAI, vLLM, and every custom_N endpoint.
const ADAPTERS = {
  openai: openai,
  "openai-compatible": openai,
  groq: groq,
  gemini: gemini,
  ollama: ollama,
  ollama_cloud: ollama,
  opencode: opencode,
  llamacpp: llamacpp,
  "llama-cpp": llamacpp,
};

// Selection order (evidence: PROVIDER_CONFIG sets type:"openai" for
// OpenCode/Groq/Ollama — selecting on `type` first silently dropped the
// OpenCode headers, the Groq dialect and the Ollama native endpoint):
//   1. explicit cfg.adapter / cfg.dialect  (opt-in, e.g. dialect:"openai")
//   2. dedicated adapter by provider id    (opencode, groq, ollama, gemini)
//   3. wire type                           (gemini, groq, openai, …)
//   4. OpenAI-compatible fallback
function adapterFor(cfg) {
  if (!cfg) return openai;
  const explicit = cfg.adapter || cfg.dialect;
  if (explicit) {
    const e = String(explicit).toLowerCase();
    if (ADAPTERS[e]) return ADAPTERS[e];
  }
  const id = String(cfg.id || "").toLowerCase();
  if (ADAPTERS[id]) return ADAPTERS[id];
  const key = String(cfg.type || "openai").toLowerCase();
  return ADAPTERS[key] || openai;
}

// ─── Capability lookup (DB-direct, no hardcoding) ─────────────────────
// mode: "tools" | "media" | "stream"
// A missing DB handle or a failed query denies: an unproven capability must
// not be granted. Phase AQ (review F13): a stored NULL — or a model with
// no DB row at all — is "unknown ⇒ DENY", the same rule as
// provider/models/model-registry.js supportsCapability. The two places
// used to disagree (NULL meant allow here, deny there); now they agree.
// A capability is granted only by an explicit 1 in the DB, or by the
// caller's explicit capabilities override (api.js forces {tools:true}
// when it offers the dispatcher tool — evidence-based, the live gate
// proved the served model returns tool_calls).
let MODELS_DB = null;
let capabilityWarned = false;
function capabilityUnknown(reason, err) {
  if (capabilityWarned) return;
  capabilityWarned = true;
  console.warn(
    "[PROVIDER] CAPABILITY_UNKNOWN reason=" + reason +
    (err && err.message ? " error=" + err.message : ""),
  );
}
function setDatabase(db) {
  MODELS_DB = db;
  require("./tools").setDatabase(db);   // tool register shares the same DB handle
}

function supports(providerId, modelName, mode) {
  if (!MODELS_DB) {
    capabilityUnknown("db_missing");
    return false;
  }
  const col = mode === "tools" ? "supports_tools"
    : mode === "media" ? "supports_media"
    : mode === "stream" ? "supports_stream"
    : null;
  if (!col) return true;
  try {
    const row = MODELS_DB.prepare(
      "SELECT " + col + " FROM models WHERE provider = ? AND (name = ? OR api_model = ?) LIMIT 1",
    ).get(providerId, modelName, modelName);
    if (!row) return false;                      // not in DB ⇒ unproven ⇒ deny
    const v = row[col];
    if (v === null || v === undefined) return false;
    return v === 1 || v === true || v === "1";
  } catch (e) {
    capabilityUnknown("query_failed", e);
    return false;                                // unproven capability ⇒ deny
  }
}

// Effective capabilities for one provider/model: declared config first, DB
// model flags second. No caller should branch on a provider id or hostname.
// Phase AT: media is the service mapping, not the flag — a model may
// receive image/audio parts only when it is mapped to the "image"
// service (lib/service-mapping.js). The supports_media flag is the
// evidence that feeds the mapping at boot, not a second gate: tools
// and stream still read their flags directly.
function capabilitiesFor(cfg, providerId, modelName) {
  const config = cfg && typeof cfg === "object" ? cfg : resolveConfig(cfg);
  const id = providerId || config.id || "";
  const model = modelName || "";
  const base = capabilities.forConfig(config, id);
  return {
    ...base,
    tools: base.tools && supports(id, model, "tools"),
    media: base.media && isModelMapped(MODELS_DB, "image", id, model),
    stream: base.stream && supports(id, model, "stream"),
  };
}

// ─── Provider config resolution ───────────────────────────────────────
// cfg may be: a config object already resolved by the caller, or a provider
// id string that we expand from environment.
function resolveConfig(cfg) {
  if (cfg && typeof cfg === "object") return cfg;
  return configForId(cfg);
}

function configForId(id) {
  const env = process.env;
  // Admin precedence: a provider the admin saved to the DB (source='db')
  // outranks the env values for the same id. Env is the fallback/seed.
  if (MODELS_DB) {
    try {
      const adminRow = MODELS_DB.prepare(
        "SELECT * FROM providers WHERE id = ? AND source = 'db'",
      ).get(String(id).toLowerCase());
      if (adminRow) {
        return {
          id: adminRow.id,
          name: adminRow.name || adminRow.id,
          type: String(adminRow.type || "openai").toLowerCase(),
          baseUrl: adminRow.base_url || (adminRow.socket_path ? "http://localhost" : ""),
          socketPath: adminRow.socket_path || "",
          key: secretStore.decryptSecret(adminRow.api_key || ""),
          source: "db",
          priority: Number.isFinite(Number(adminRow.priority))
            ? Number(adminRow.priority)
            : 99,
          enabled: adminRow.enabled !== 0,
        };
      }
    } catch (_) {
      /* a DB failure falls back to env resolution below */
    }
  }
  const builtin = defaults.builtinConfig(id, env);
  if (builtin) return builtin;

  // custom_N providers: CUSTOM_PROVIDER_<n>_{URL,KEY,...}. One shared
  // resolver owns the mapping; custom_N is always the OpenAI adapter. A CPU
  // model can spend minutes on prefill, so the per-provider budget travels
  // with the config instead of sharing the cloud 60s default.
  if (custom.isCustomId(id)) {
    const cfg = custom.fromEnv(id, env);
    if (cfg) {
      return {
        id: cfg.id,
        baseUrl: cfg.baseUrl,
        key: cfg.key,
        type: "openai",
        ...(cfg.timeout ? { timeout: cfg.timeout } : {}),
        ...(cfg.streamTimeout ? { streamTimeout: cfg.streamTimeout } : {}),
      };
    }
  }

  // Phase Y (#20): a provider the admin saved to the DB (source='db') is
  // resolvable without a restart. Env always wins — builtins and env
  // custom_N returned above — so this only fires for ids env does not
  // define. The key is decrypted here and never logged; a DB failure
  // falls through to the empty config (fail-closed) instead of throwing.
  if (MODELS_DB) {
    try {
      const row = MODELS_DB.prepare(
        "SELECT * FROM providers WHERE id = ?",
      ).get(String(id).toLowerCase());
      if (row) {
        return {
          id: row.id,
          name: row.name || row.id,
          type: String(row.type || "openai").toLowerCase(),
          baseUrl: row.base_url || (row.socket_path ? "http://localhost" : ""),
          socketPath: row.socket_path || "",
          key: secretStore.decryptSecret(row.api_key || ""),
          source: row.source || "db",
          priority: Number.isFinite(Number(row.priority))
            ? Number(row.priority)
            : 99,
          enabled: row.enabled !== 0,
        };
      }
    } catch (_) {
      /* fall through to the empty config below */
    }
  }
  return { id: id, baseUrl: "", key: "", type: "openai" };
}

// ─── Message content normalization ─────────────────────────────────────
// OpenAI-compatible clients send multipart content as arrays:
//   content: [{ type: "text", text: "hi" }, { type: "image_url", ... }]
// A media-capable provider receives the parts unchanged. A text-only provider
// gets the text parts plus an explicit omission marker, so the model knows an
// attachment existed instead of silently losing it. Messages whose content is
// already a string or null pass through untouched.
function normalizeMessages(messages, mediaEnabled) {
  if (!Array.isArray(messages)) return messages;
  const media = mediaEnabled === true;
  return messages.map(function (m) {
    if (!m || typeof m !== "object") return m;

    // ── Outbound sanitiser ──────────────────────────────────────────────
    // `reasoning_content` / `reasoning` / `thinking` are RESPONSE fields
    // that several upstreams emit. They get stored in the session history
    // and then replayed verbatim on the next turn, at which point strict
    // providers reject the whole request:
    //     'messages.N' : for 'role:assistant' the following must be
    //     satisfied[('messages.N' : property 'reasoning_content' is
    //     unsupported)]
    // Strip them before anything leaves the server. They are never needed
    // upstream, and their absence is harmless everywhere.
    const out = Object.assign({}, m);
    delete out.reasoning_content;
    delete out.reasoning;
    delete out.thinking;

    if (!Array.isArray(out.content)) return out;
    if (media) {
      out.content = out.content
        .filter(function (p) {
          return (
            p &&
            (typeof p === "string" ||
              p.type === "text" ||
              p.type === "image_url" ||
              p.type === "input_audio")
          );
        })
        .map(function (p) {
          return typeof p === "string" ? { type: "text", text: p } : p;
        });
      return out;
    }
    out.content = out.content
      .map(function (p) {
        if (typeof p === "string") return p;
        if (!p) return "";
        if (p.type === "text") return p.text || "";
        return (
          "[attachment omitted: provider has no media support (" +
          (p.type || "unknown") +
          ")]"
        );
      })
      .filter(Boolean)
      .join("\n");
    return out;
  });
}

// ─── Public: non-streaming chat ───────────────────────────────────────
// opts: { providerId|config, model, apiModel, messages, temperature,
//         tools, tool_choice, capabilities:{tools,media,stream} }
// Returns { ok, content, tool_calls, reasoning_content, normalized, raw,
//           provider, model, error, rate_limited }
async function chatImpl(opts) {
  const cfg = resolveConfig(opts.config || opts.providerId);
  const adapter = adapterFor(cfg);
  const providerId = cfg.id || opts.providerId || adapter.id;
  const caps = capabilitiesFor(cfg, providerId, opts.model);
  const messages = normalizeMessages(opts.messages, caps.media);

  let tools = opts.tools;
  const model = opts.apiModel || opts.model;
  if (tools && tools.length) {
    const cap = opts.capabilities || {};
    const allowed = cap.tools != null ? cap.tools
      : supports(providerId, model, "tools");
    if (!allowed) tools = undefined;   // DB says this model can't take tools
  }

  const params = {
    model: opts.model,
    apiModel: opts.apiModel || opts.model,
    messages: messages,
    temperature: opts.temperature,
    tools: tools,
    tool_choice: opts.tool_choice,
    max_tokens: opts.max_tokens,
    top_p: opts.top_p,
    stop: opts.stop,
    user: opts.user,
    response_format: opts.response_format,
    reasoning_effort: opts.reasoning_effort,
    stream: false,
  };

  // Boundary validation — reject malformed requests BEFORE they leave the
  // server (schema: provider/schema.json -> #/$defs/chatRequest).
  const vReq = validator.validateRequest(params);
  if (!vReq.valid) {
    return {
      ok: false,
      error: "boundary_reject request: " + vReq.errors.join("; "),
      boundary: vReq.errors,
      provider: providerId,
      model: opts.model,
    };
  }

  let res;
  try {
    res = await adapter.chat(cfg, params);
  } catch (e) {
    return { ok: false, error: e.message, provider: providerId, model: opts.model };
  }

  // Boundary validation — reject provider output that does not match the
  // normalized contract (schema: provider/schema.json -> #/$defs/chatCompletion).
  // `res.ok` without a normalized payload is unvalidated output, not a pass:
  // it is rejected too, so no provider reply reaches api.js unchecked.
  if (validator.enabled() && res.ok) {
    const vRes = res.normalized == null
      ? {
          valid: false,
          errors: ["$: normalized payload missing — response cannot be validated"],
        }
      : validator.validateResponse(res.normalized);
    if (!vRes.valid) {
      return {
        ok: false,
        statusCode: res.statusCode,
        error: "boundary_reject response: " + vRes.errors.join("; "),
        boundary: vRes.errors,
        raw: res.raw,
        provider: providerId,
        model: opts.model,
      };
    }
  }

  // HTTP 200 + {"error":{…}} body — OpenAI-compatible servers do this for
  // auth/quota failures. Treat it as a failure so the fallback chain runs
  // instead of reporting "empty content".
  if (res.ok && res.raw && res.raw.error && !res.raw.choices) {
    const er = res.raw.error;
    const msg = typeof er === "string" ? er : (er.message || JSON.stringify(er));
    return {
      ok: false,
      statusCode: res.statusCode || 200,
      error: msg,
      rate_limited: res.raw.status === 429 || er.status === 429 ||
        /rate.?limit|quota|too many requests|429/i.test(msg),
      raw: res.raw,
      provider: providerId,
      model: opts.model,
    };
  }

  const normalized = res.normalized;
  const message = (normalized && normalized.choices &&
    normalized.choices[0] && normalized.choices[0].message) || {};

  return {
    ok: !!res.ok,
    statusCode: res.statusCode,
    content: message.content || "",
    tool_calls: message.tool_calls || null,
    reasoning_content: message.reasoning_content || null,
    finish_reason: (normalized && normalized.choices &&
      normalized.choices[0] && normalized.choices[0].finish_reason) || null,
    usage: (normalized && normalized.usage) || null,
    normalized: normalized,
    raw: res.raw,
    upstream: res.upstream,
    error: res.error,
    rate_limited: !!res.rate_limited,
    retriable: !!res.retriable,
    provider: providerId,
    dialect: adapter.dialect,
    model: opts.model,
  };
}

// ─── Public: streaming chat ───────────────────────────────────────────
// onDelta receives OpenAI chat.completion.chunk objects (already normalized).
async function chatStreamImpl(opts, onDelta) {
  const cfg = resolveConfig(opts.config || opts.providerId);
  const adapter = adapterFor(cfg);
  const providerId = cfg.id || opts.providerId || adapter.id;
  const caps = capabilitiesFor(cfg, providerId, opts.model);
  const messages = normalizeMessages(opts.messages, caps.media);

  let tools = opts.tools;
  const model = opts.apiModel || opts.model;
  if (tools && tools.length) {
    const cap = opts.capabilities || {};
    const allowed = cap.tools != null ? cap.tools
      : supports(providerId, model, "tools");
    if (!allowed) tools = undefined;
  }

  let res;
  let deltaFrames = 0;
  let invalidFrames = 0;
  try {
    // Boundary validation — reject malformed requests before they leave the
    // server (same request schema as the non-stream path).
    const vReq = validator.validateRequest({
      model: opts.model,
      apiModel: opts.apiModel || opts.model,
      messages: messages,
      temperature: opts.temperature,
      tools: tools,
      tool_choice: opts.tool_choice,
      max_tokens: opts.max_tokens,
      top_p: opts.top_p,
      stop: opts.stop,
      stream: true,
    });
    if (!vReq.valid) {
      return {
        ok: false,
        error: "boundary_reject request: " + vReq.errors.join("; "),
        boundary: vReq.errors,
        provider: providerId,
        model: opts.model,
      };
    }

    // Boundary validation — every normalized frame is checked against
    // #/$defs/chatCompletionChunk before it reaches api.js. Frames that
    // violate the contract are dropped (never forwarded downstream).
    const boundaryDelta = function (chunk) {
      deltaFrames++;
      const v = validator.validateDelta(chunk);
      if (v.valid) onDelta(chunk);
      else invalidFrames++;
    };

    res = await adapter.chatStream(cfg, {
      model: opts.model,
      apiModel: opts.apiModel || opts.model,
      messages: messages,
      temperature: opts.temperature,
      tools: tools,
      tool_choice: opts.tool_choice,
      max_tokens: opts.max_tokens,
      top_p: opts.top_p,
      stop: opts.stop,
      stream: true,
    }, boundaryDelta);
  } catch (e) {
    return { ok: false, error: e.message, provider: providerId, model: opts.model };
  }

  // ANY frame rejected at the boundary makes the stream untrusted. One bad
  // frame is enough to disown the reply; forwarding the rest would deliver
  // content the contract never approved. Frames already handed to onDelta
  // cannot be recalled, so the terminal result fails instead of passing.
  const boundaryRejected = invalidFrames > 0;

  // Adapter-level tool_calls are flat {index,id,name,arguments}; the API
  // server consumes the OpenAI streaming shape {id,type,function:{…}}.
  const flat = res.tool_calls;
  const toolCalls = Array.isArray(flat) && flat.length
    ? flat.map(function (t, i) {
        if (t && t.function) return t;               // already nested
        return {
          id: t.id || "call_stream_" + i,
          type: "function",
          function: { name: t.name || "", arguments: t.arguments || "" },
        };
      })
    : null;

  return {
    ok: !!res.ok && !boundaryRejected,
    statusCode: res.statusCode,
    content: res.content || "",
    tool_calls: toolCalls,
    reasoning_content: res.reasoning_content || null,
    finish_reason: res.finish_reason || null,
    // Phase AS: the adapter captures the terminal usage frame (openai
    // adapter, stream_options.include_usage); adapters that do not
    // report it leave usage null and api.js counts honestly instead.
    usage: res.usage || null,
    error: res.error || (boundaryRejected
      ? "boundary_reject response: " + invalidFrames + " invalid stream frame(s)"
      : undefined),
    rate_limited: !!res.rate_limited,
    stream_error: !!res.stream_error || boundaryRejected,
    boundary_dropped: invalidFrames,
    provider: providerId,
    upstream: res.upstream || null,
    dialect: adapter.dialect,
    model: opts.model,
  };
}

// ─── Public: embeddings (Phase AS) ─────────────────────────────────────
// Only adapters that implement embeddings() can serve it — today only
// the OpenAI adapter (custom_N / OpenAI / Groq / OpenCode, which all
// delegate to it). Every other adapter fails closed here with
// embeddings-unsupported, never with a fabricated vector. The model
// must be a served row (api.js resolves the client alias first); the
// provider is picked by that row, the same as a chat call.
async function embeddings(opts) {
  const cfg = resolveConfig(opts.config || opts.providerId);
  const adapter = adapterFor(cfg);
  const providerId = cfg.id || opts.providerId || adapter.id;
  if (typeof adapter.embeddings !== "function") {
    return { ok: false, error: "embeddings-unsupported", provider: providerId, model: opts.model };
  }
  const input = opts.input;
  const validInput =
    (typeof input === "string" && input.length > 0) ||
    (Array.isArray(input) && input.length > 0 &&
      input.every((s) => typeof s === "string" && s.length > 0));
  if (!validInput) {
    return { ok: false, error: "input is required", provider: providerId, model: opts.model };
  }
  let res;
  try {
    res = await adapter.embeddings(cfg, {
      model: opts.model,
      apiModel: opts.apiModel || opts.model,
      input,
      dimensions: opts.dimensions,
    });
  } catch (e) {
    return { ok: false, error: e.message, provider: providerId, model: opts.model };
  }
  return {
    ok: !!res.ok,
    statusCode: res.statusCode,
    normalized: res.normalized || null,
    raw: res.raw,
    usage: (res.normalized && res.normalized.usage) || null,
    error: res.error,
    rate_limited: !!res.rate_limited,
    provider: providerId,
    model: opts.model,
  };
}

// ─── Public: model discovery ──────────────────────────────────────────
async function listModels(providerIdOrCfg) {
  const cfg = resolveConfig(providerIdOrCfg);
  const adapter = adapterFor(cfg);
  try {
    return await adapter.listModels(cfg);
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ─── Public: logging wrappers ─────────────────────────────────────────
// The *Impl bodies above own the actual logic and can return from a dozen
// places. Wrapping here means every exit — success, ok:false, or throw —
// passes through exactly one logging point, and no return path is touched.

/** One record per call: which provider/model, ok flag, latency, error text. */
function logChatResult(label, opts, providerId, t0, res, thrown) {
  const ms = Date.now() - t0;
  const base = {
    label,
    provider: providerId || (res && res.provider) || opts.providerId || null,
    model: opts.model,
    ms,
    status_code: res && res.statusCode,
    rate_limited: res && !!res.rate_limited,
  };
  if (thrown) {
    zclog.fail("provider", label, { ...base, ok: false, error: thrown.message || String(thrown) });
    return;
  }
  if (res && res.ok) {
    zclog.info("provider", label, { ...base, ok: true });
  } else {
    zclog.fail("provider", label, {
      ...base,
      ok: false,
      error: (res && res.error) || "unknown provider failure",
      boundary: res && res.boundary,
      stream_error: res && res.stream_error,
    });
  }
}

async function chat(opts) {
  const providerId = opts.providerId || (opts.config && opts.config.id) || null;
  const t0 = Date.now();
  let res;
  try {
    res = await chatImpl(opts);
  } catch (e) {
    logChatResult("CHAT", opts, providerId, t0, null, e);
    throw e;
  }
  logChatResult("CHAT", opts, providerId, t0, res, null);
  return res;
}

async function chatStream(opts, onDelta) {
  const providerId = opts.providerId || (opts.config && opts.config.id) || null;
  const t0 = Date.now();
  let res;
  try {
    res = await chatStreamImpl(opts, onDelta);
  } catch (e) {
    logChatResult("CHAT_STREAM", opts, providerId, t0, null, e);
    throw e;
  }
  logChatResult("CHAT_STREAM", opts, providerId, t0, res, null);
  return res;
}

module.exports = {
  chat,
  chatStream,
  embeddings,
  listModels,
  supports,
  capabilities,
  capabilitiesFor,
  normalizeMessages,
  setDatabase,
  resolveConfig,
  configForId,
  adapterFor,
  ADAPTERS,
  // Adapters are exported individually for tests / direct use.
  adapters: { openai, groq, gemini, ollama, opencode, llamacpp },
};
